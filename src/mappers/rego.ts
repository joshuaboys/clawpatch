import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { shellQuotePath } from "../shell.js";
import { TrustBoundary } from "../types.js";
import {
  foreignDirectoryPattern,
  isSampleProjectPath,
  shouldSkip,
  sourceCodePathPattern,
  testPathPattern,
  walk,
} from "./shared.js";
import { FeatureSeed, SeedFileRef, SeedTestRef } from "./types.js";

const maxEmbeddingFiles = 3;
const maxPackContextFiles = 24;
const maxManifestDepth = 3;
const maxScannedFiles = 4000;
const maxScannedFileBytes = 256_000;
const maxPolicyBytes = 2_000_000;

const naturalOrder = new Intl.Collator("en", { numeric: true });
const decisionRulePattern =
  /^(allow|deny|violation|warning|warn|advisory|block|enforce|finding|findings)\b/gmu;

export async function regoSeeds(root: string): Promise<FeatureSeed[]> {
  const files = await walk(root, [""], skipRegoPath);
  const regoPaths = files.filter((file) => file.endsWith(".rego"));
  if (regoPaths.length === 0) {
    return [];
  }
  const modules = await Promise.all(regoPaths.map((path) => readModule(root, path)));
  const policies = modules
    .filter((module) => !module.isTest)
    .toSorted((left, right) => naturalOrder.compare(left.path, right.path));
  const tests = modules.filter((module) => module.isTest);
  const packages = new Map(policies.map((policy) => [policy.packageName, policy.path]));
  const manifests = await readManifests(root, files, regoPaths);
  const embedding = await embeddingFiles(
    root,
    files,
    policies.map((policy) => posix.basename(policy.path)),
  );

  const linkedTests = new Set<string>();
  const seeds = policies.map((policy) => {
    const policyTests = testsFor(policy, tests);
    for (const test of policyTests) {
      linkedTests.add(test.path);
    }
    return policySeed(policy, policyTests, files, packages, manifests, embedding);
  });
  for (const test of tests) {
    if (!linkedTests.has(test.path)) {
      seeds.push(orphanTestSeed(test));
    }
  }
  for (const manifest of [...manifests.values()].toSorted((left, right) =>
    naturalOrder.compare(left.path, right.path),
  )) {
    seeds.push(packSeed(manifest, policies));
  }
  return seeds;
}

type RegoModule = {
  path: string;
  packageName: string;
  imports: string[];
  isTest: boolean;
  decisionRules: string[];
  boundaries: TrustBoundary[];
};

type PackManifest = {
  path: string;
  dir: string;
  name: string;
};

function skipRegoPath(path: string): boolean {
  return shouldSkip(path) || isSampleProjectPath(path) || foreignDirectoryPattern.test(path);
}

async function readModule(root: string, path: string): Promise<RegoModule> {
  const info = await stat(join(root, path)).catch(() => null);
  const raw =
    info === null || info.size > maxPolicyBytes
      ? ""
      : await readFile(join(root, path), "utf8").catch(() => "");
  const source = stripRegoComments(raw);
  return {
    path,
    packageName: /^package\s+([\w.]+)/mu.exec(source)?.[1] ?? "",
    imports: [...source.matchAll(/^import\s+data\.([\w.]+)/gmu)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    ),
    isTest: path.endsWith("_test.rego"),
    decisionRules: [
      ...new Set([...source.matchAll(decisionRulePattern)].map((match) => match[1] ?? "")),
    ].toSorted(),
    boundaries: regoBoundaries(source),
  };
}

function stripRegoComments(source: string): string {
  return source.replace(/(^|\s)#[^\n]*/gu, "$1");
}

function regoBoundaries(source: string): TrustBoundary[] {
  const boundaries: TrustBoundary[] = ["permissions"];
  if (/\binput\./u.test(source)) {
    boundaries.push("user-input");
  }
  if (/\bhttp\.send\b/u.test(source)) {
    boundaries.push("network", "external-api");
  }
  if (/\bio\.jwt\.|\b(?:oauth|oidc|session|credential)/iu.test(source)) {
    boundaries.push("auth");
  }
  if (/secret|credential|api_?key|private_?key/iu.test(source)) {
    boundaries.push("secrets");
  }
  return boundaries;
}

function testsFor(policy: RegoModule, tests: RegoModule[]): RegoModule[] {
  const stem = policy.path.replace(/\.rego$/u, "");
  return tests
    .filter(
      (test) =>
        test.path === `${stem}_test.rego` ||
        (policy.packageName !== "" &&
          (test.imports.includes(policy.packageName) ||
            test.packageName === policy.packageName ||
            test.packageName === `${policy.packageName}_test`)),
    )
    .toSorted((left, right) => naturalOrder.compare(left.path, right.path));
}

function opaTestCommand(path: string): string {
  const dir = posix.dirname(path);
  return `opa test ${dir === "." ? "." : shellQuotePath(dir)}`;
}

function policySeed(
  policy: RegoModule,
  tests: RegoModule[],
  files: string[],
  packages: Map<string, string>,
  manifests: Map<string, PackManifest>,
  embedding: Map<string, string[]>,
): FeatureSeed {
  const contextFiles: SeedFileRef[] = [];
  const manifest = nearestManifest(policy.path, manifests);
  if (manifest !== null) {
    contextFiles.push({ path: manifest.path, reason: "policy pack manifest" });
  }
  contextFiles.push(...siblingDataFiles(policy.path, files));
  contextFiles.push(...importedPolicies(policy, packages));
  for (const path of embedding.get(posix.basename(policy.path)) ?? []) {
    contextFiles.push({ path, reason: "code that names this policy file" });
  }
  const testRefs: SeedTestRef[] = tests.map((test) => ({
    path: test.path,
    command: opaTestCommand(test.path),
  }));
  return {
    title: `Rego policy ${policy.path}`,
    summary: policySummary(policy),
    kind: "library",
    source: "rego-policy",
    confidence: "high",
    entryPath: policy.path,
    symbol: null,
    route: null,
    command: null,
    tags: ["rego", "policy"],
    trustBoundaries: policy.boundaries,
    contextFiles,
    tests: testRefs,
    testCommand: testRefs.length > 0 ? opaTestCommand(policy.path) : null,
    skipNearbyTests: true,
  };
}

function policySummary(policy: RegoModule): string {
  const name = policy.packageName === "" ? "with no package declaration" : policy.packageName;
  const rules =
    policy.decisionRules.length === 0 ? "" : ` Decision rules: ${policy.decisionRules.join(", ")}.`;
  return `Rego policy ${policy.path}, package ${name}.${rules}`;
}

function siblingDataFiles(path: string, files: string[]): SeedFileRef[] {
  const dir = posix.dirname(path);
  const stem = posix.basename(path, ".rego");
  return files
    .filter((file) => posix.dirname(file) === dir)
    .filter((file) => {
      const name = posix.basename(file);
      return (
        /^data\.(?:json|ya?ml)$/u.test(name) ||
        (name.startsWith(`${stem}.`) && /\.(?:json|ya?ml)$/u.test(name))
      );
    })
    .toSorted((left, right) => naturalOrder.compare(left, right))
    .map((file) => ({ path: file, reason: "policy input or data" }));
}

function importedPolicies(policy: RegoModule, packages: Map<string, string>): SeedFileRef[] {
  const refs: SeedFileRef[] = [];
  for (const name of policy.imports) {
    const path = packages.get(name);
    if (path !== undefined && path !== policy.path) {
      refs.push({ path, reason: `imported package ${name}` });
    }
  }
  return refs;
}

async function readManifests(
  root: string,
  files: string[],
  regoPaths: string[],
): Promise<Map<string, PackManifest>> {
  const manifests = new Map<string, PackManifest>();
  const dirs = new Set<string>();
  for (const path of regoPaths) {
    let current = posix.dirname(path);
    for (let depth = 0; depth < maxManifestDepth; depth += 1) {
      dirs.add(current);
      if (current === ".") {
        break;
      }
      current = posix.dirname(current);
    }
  }
  const known = new Set(files);
  for (const dir of dirs) {
    for (const name of [".manifest", "pack.yaml", "pack.yml"]) {
      const path = dir === "." ? name : `${dir}/${name}`;
      if (!known.has(path)) {
        continue;
      }
      const manifest = await readManifest(root, path, dir);
      if (manifest !== null) {
        manifests.set(dir, manifest);
        break;
      }
    }
  }
  return manifests;
}

async function readManifest(root: string, path: string, dir: string): Promise<PackManifest | null> {
  const contents = await readFile(join(root, path), "utf8").catch(() => "");
  const fallback = dir === "." ? "root" : posix.basename(dir);
  if (posix.basename(path) === ".manifest") {
    return { path, dir, name: fallback };
  }
  if (!/^policies\s*:/mu.test(contents)) {
    return null;
  }
  const name = /^id\s*:\s*["']?([^"'\s]+)/mu.exec(contents)?.[1] ?? fallback;
  return { path, dir, name };
}

function nearestManifest(path: string, manifests: Map<string, PackManifest>): PackManifest | null {
  let current = posix.dirname(path);
  for (let depth = 0; depth < maxManifestDepth; depth += 1) {
    const manifest = manifests.get(current);
    if (manifest !== undefined) {
      return manifest;
    }
    if (current === ".") {
      return null;
    }
    current = posix.dirname(current);
  }
  return null;
}

function packSeed(manifest: PackManifest, policies: RegoModule[]): FeatureSeed {
  const prefix = manifest.dir === "." ? "" : `${manifest.dir}/`;
  return {
    title: `Policy pack ${manifest.name}`,
    summary: `Policy pack manifest ${manifest.path}, which declares and versions the policies beside it.`,
    kind: "config",
    source: "rego-pack",
    confidence: "high",
    entryPath: manifest.path,
    symbol: null,
    route: null,
    command: null,
    tags: ["rego", "policy-pack"],
    trustBoundaries: ["permissions"],
    contextFiles: policies
      .filter((policy) => policy.path.startsWith(prefix))
      .slice(0, maxPackContextFiles)
      .map((policy) => ({ path: policy.path, reason: "policy in this pack" })),
    testCommand: null,
    skipNearbyTests: true,
  };
}

function orphanTestSeed(test: RegoModule): FeatureSeed {
  return {
    title: `Rego test ${test.path}`,
    summary: `Rego test ${test.path}, with no policy matched to it by name, package, or import.`,
    kind: "test-suite",
    source: "rego-test",
    confidence: "medium",
    entryPath: test.path,
    symbol: null,
    route: null,
    command: null,
    tags: ["rego", "test"],
    trustBoundaries: ["permissions"],
    tests: [{ path: test.path, command: opaTestCommand(test.path) }],
    testCommand: opaTestCommand(test.path),
    skipNearbyTests: true,
  };
}

// Finds the loader or embedder of each policy, such as a Rust include_str!, by file name.
// Tests are left out, because they come and go and would requeue the policy each time.
async function embeddingFiles(
  root: string,
  files: string[],
  names: string[],
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const paths = files
    .filter((file) => sourceCodePathPattern.test(file) && !testPathPattern.test(file))
    .toSorted((left, right) => naturalOrder.compare(left, right))
    .slice(0, maxScannedFiles);
  for (const path of paths) {
    const info = await stat(join(root, path)).catch(() => null);
    if (info === null || info.size > maxScannedFileBytes) {
      continue;
    }
    const contents = await readFile(join(root, path), "utf8").catch(() => "");
    for (const name of names) {
      if (!contents.includes(name)) {
        continue;
      }
      const list = found.get(name) ?? [];
      if (list.length < maxEmbeddingFiles) {
        list.push(path);
      }
      found.set(name, list);
    }
  }
  return found;
}
