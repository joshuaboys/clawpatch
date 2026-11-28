import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { gitInventoryPaths, isSourceFile, isTestFile } from "./agent-mapper.js";
import {
  isSampleProjectPath,
  pathMatchesFilters,
  shouldSkip,
  walk,
  type PathFilters,
} from "./mappers/shared.js";
import type { FeatureRecord } from "./types.js";

type CoverageRow = { path: string } & (
  | { status: "owned" | "context-only"; featureIds: string[] }
  | { status: "excluded"; reason: string; canonicalPath?: string }
  | { status: "unmapped" }
);

export async function mapCoverage(root: string, features: FeatureRecord[], filters: PathFilters) {
  const gitPaths = await gitInventoryPaths(root);
  const paths = (gitPaths ?? (await walk(root, [""], shouldSkip))).toSorted();
  const allPaths = new Set(paths);
  const owned = new Map<string, Set<string>>();
  const context = new Map<string, Set<string>>();
  for (const feature of features) {
    for (const { path } of feature.ownedFiles) addFeature(owned, path, feature.featureId);
    for (const { path } of [...feature.entrypoints, ...feature.contextFiles, ...feature.tests]) {
      addFeature(context, path, feature.featureId);
    }
  }

  const canonicalRoot = await realpath(root);
  const counts = { owned: 0, "context-only": 0, excluded: 0, unmapped: 0 };
  const entries: CoverageRow[] = [];
  for (const path of paths) {
    const row = await classify(canonicalRoot, path, allPaths, filters, owned, context);
    counts[row.status]++;
    entries.push(row);
  }
  return { schemaVersion: 1, inventory: gitPaths === null ? "filesystem" : "git", counts, entries };
}

async function classify(
  root: string,
  path: string,
  allPaths: Set<string>,
  filters: PathFilters,
  owned: Map<string, Set<string>>,
  context: Map<string, Set<string>>,
): Promise<CoverageRow> {
  if (!pathMatchesFilters(path, filters))
    return { path, status: "excluded", reason: "configured-scope" };
  if (shouldSkip(path)) return { path, status: "excluded", reason: "standard-skip" };
  const full = join(root, path);
  const info = await lstat(full).catch(() => null);
  if (info === null) return { path, status: "excluded", reason: "unavailable-path" };
  if (info.isSymbolicLink()) return { path, status: "excluded", reason: "symlink" };
  if (!info.isFile()) return { path, status: "excluded", reason: "not-a-regular-file" };

  const owners = owned.get(path);
  if (owners !== undefined) return { path, status: "owned", featureIds: [...owners].toSorted() };
  const references = context.get(path);
  if (references !== undefined)
    return { path, status: "context-only", featureIds: [...references].toSorted() };

  const reason = unmappedExclusion(path);
  if (reason !== undefined) return { path, status: "excluded", reason };
  const canonicalPath = await identicalSkill(root, path, allPaths, info.size);
  return canonicalPath === undefined
    ? { path, status: "unmapped" }
    : { path, status: "excluded", reason: "identical-skill-copy", canonicalPath };
}

function unmappedExclusion(path: string): string | undefined {
  if (/(?:^|\/)(?:vendor|third_party)(?:\/|$)/u.test(path)) return "vendored";
  if (isSampleProjectPath(path)) return "fixture";
  if (path.startsWith("tools/experiments/")) return "experiment";
  if (/(?:^|\/)(?:Pulumi\.[^/]+\.ya?ml|\.pulumi)(?:\/|$)/u.test(path))
    return "pulumi-stack-settings-or-state";
  if (
    /(?:^|\/)(?:generated|__generated__)(?:\/|$)|[.-]generated\.[^.]+$|\.gen\.[^.]+$/iu.test(path)
  )
    return "generated";
  if (isTestFile(path)) return "test-path";
  return isSourceFile(path) || /\.(?:[cm][jt]s|html|jsonc?|toml|sql|rego|tf|ps[1m])$/iu.test(path)
    ? undefined
    : "outside-review-formats";
}

async function identicalSkill(
  root: string,
  path: string,
  paths: Set<string>,
  size: number,
): Promise<string | undefined> {
  if (!path.startsWith(".claude/skills/") || size > 256_000) return undefined;
  const canonical = `.agents/${path.slice(".claude/".length)}`;
  if (!paths.has(canonical)) return undefined;
  const left = join(root, path);
  const right = join(root, canonical);
  try {
    const [leftReal, rightReal, rightInfo] = await Promise.all([
      realpath(left),
      realpath(right),
      lstat(right),
    ]);
    if (leftReal !== left || rightReal !== right || !rightInfo.isFile() || rightInfo.size !== size)
      return undefined;
    const [copy, original] = await Promise.all([readFile(left), readFile(right)]);
    return copy.equals(original) ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function addFeature(index: Map<string, Set<string>>, path: string, featureId: string): void {
  const ids = index.get(path) ?? new Set<string>();
  ids.add(featureId);
  index.set(path, ids);
}
