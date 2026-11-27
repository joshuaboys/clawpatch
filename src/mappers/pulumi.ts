import { readFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { readPackageJson } from "../detect.js";
import {
  foreignDirectoryPattern,
  isSampleProjectPath,
  pathMatchesPrefix,
  shouldSkip,
  testPathPattern,
  walk,
} from "./shared.js";
import { FeatureSeed } from "./types.js";

const projectManifest = /^Pulumi\.ya?ml$/u;
const programSource = /\.[cm]?[jt]sx?$/u;

export async function pulumiSeeds(root: string): Promise<FeatureSeed[]> {
  const files = (await walk(root, [""], skipPulumiPath)).toSorted();
  const manifests = new Map<string, string>();
  for (const file of files.filter((path) => projectManifest.test(posix.basename(path)))) {
    const dir = directoryOf(file);
    // Pulumi.yaml takes precedence when both spellings are present.
    if (!manifests.has(dir) || file.endsWith(".yaml")) {
      manifests.set(dir, file);
    }
  }
  if (manifests.size === 0) {
    return [];
  }

  const sources = new Map<string, string[]>();
  for (const file of files.filter(isProgramSource)) {
    let dir = directoryOf(file);
    while (dir !== "" && !manifests.has(dir)) {
      dir = directoryOf(dir);
    }
    if (!manifests.has(dir)) {
      continue;
    }
    const owned = sources.get(dir) ?? [];
    owned.push(file);
    sources.set(dir, owned);
  }

  const inventory = new Set(files);
  const seeds: FeatureSeed[] = [];
  for (const [dir, manifest] of manifests) {
    const contents = await readFile(join(root, manifest), "utf8");
    const runtime = projectValue(contents, "runtime");
    const runtimeBlock = /^runtime:[ \t]*(?:#[^\r\n]*)?((?:\r?\n[ \t]+[^\r\n]*)*)/mu.exec(
      contents,
    )?.[1];
    const runtimeIndent = /^\r?\n([ \t]+)\S/u.exec(runtimeBlock ?? "")?.[1];
    const runtimeName = runtimeBlock
      ?.split(/\r?\n/u)
      .find((line) => runtimeIndent !== undefined && line.startsWith(`${runtimeIndent}name:`));
    if ((runtime ?? scalar(runtimeName?.slice(runtimeName.indexOf(":") + 1))) !== "nodejs") {
      continue;
    }

    const packagePath = posix.join(dir, "package.json");
    const pkg = inventory.has(packagePath)
      ? await readPackageJson(join(root, dir)).catch(() => null)
      : null;
    const main = projectValue(contents, "main");
    const configured = /^main:/mu.test(contents) ? main : pkg?.main;
    const owned = sources.get(dir) ?? [];
    const program = resolveProgram(dir, configured, owned);
    const name = projectValue(contents, "name") ?? (dir || "root");
    seeds.push({
      title: `Pulumi project ${name}`,
      summary: `Pulumi Node.js infrastructure declared in ${manifest}.${program.entry ? ` Program entrypoint: ${program.entry}.` : " Program entrypoint could not be resolved statically."}`,
      kind: "infra",
      source: "pulumi-project",
      confidence: program.entry ? "high" : "medium",
      entryPath: program.entry ?? manifest,
      symbol: null,
      route: null,
      command: null,
      tags: ["pulumi", "infra", "runtime:nodejs"],
      trustBoundaries: ["permissions"],
      ownedFiles: [
        { path: manifest, reason: "Pulumi project manifest" },
        ...program.files.map((path) => ({
          path,
          reason: path === program.entry ? "Pulumi program entrypoint" : "Pulumi program source",
        })),
      ],
      contextFiles: inventory.has(packagePath)
        ? [{ path: packagePath, reason: "Pulumi program package metadata" }]
        : [],
      skipNearbyTests: true,
    });
  }
  return seeds;
}

function resolveProgram(
  dir: string,
  configured: unknown,
  files: string[],
): { entry: string | undefined; files: string[] } {
  if (configured === null || (configured !== undefined && typeof configured !== "string")) {
    return { entry: undefined, files: [] };
  }
  const main = configured ?? ".";
  const target = posix.join(dir, main);
  if (
    main.includes("\\") ||
    win32.isAbsolute(main) ||
    posix.isAbsolute(main) ||
    target === ".." ||
    target.startsWith("../") ||
    !pathMatchesPrefix(target, dir)
  ) {
    return { entry: undefined, files: [] };
  }
  if (files.includes(target)) {
    return { entry: target, files };
  }
  const scope = target === "." ? "" : target;
  const scoped = files.filter((path) => pathMatchesPrefix(path, scope));
  const entry = ["index.ts", "index.js"]
    .map((name) => posix.join(scope, name))
    .find((path) => scoped.includes(path));
  return { entry, files: scoped };
}

function projectValue(contents: string, key: "name" | "main" | "runtime"): string | null {
  return scalar(new RegExp(`^${key}:[ \\t]*([^\\r\\n]*)`, "mu").exec(contents)?.[1]);
}

function scalar(input: string | undefined): string | null {
  // Support common literal scalars without interpreting YAML tags, aliases or templates.
  const match = /^(?:"([^"]+)"|'([^']+)'|([\w./@-]+))[ \t]*(?:#.*)?$/u.exec(input?.trim() ?? "");
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function directoryOf(path: string): string {
  const dir = posix.dirname(path);
  return dir === "." ? "" : dir;
}

function isProgramSource(path: string): boolean {
  return programSource.test(path) && !/\.d\.[cm]?ts$/u.test(path) && !testPathPattern.test(path);
}

function skipPulumiPath(path: string): boolean {
  return (
    shouldSkip(path) ||
    isSampleProjectPath(path) ||
    foreignDirectoryPattern.test(path) ||
    /(?:^|\/)(?:\.pulumi|Pulumi\.[^/]+\.ya?ml|generated)(?:\/|$)/u.test(path)
  );
}
