import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathExists } from "../fs.js";
import { shellQuotePath } from "../shell.js";
import { partitionFileGroups } from "./grouping.js";
import {
  isSampleProjectPath,
  packageKind,
  packageTrustBoundaries,
  pathMatchesPrefix,
  shouldSkip,
  walk,
} from "./shared.js";
import { FeatureSeed, SeedFileRef, SeedTestRef } from "./types.js";

const dartSourceGroupMaxOwnedFiles = 12;
const dartTestGroupMaxOwnedFiles = 12;
const dartGroupMaxTests = 8;
const dartPackageDiscoveryDepth = 5;
const dartPlatformDirectories = new Set(["android", "ios", "linux", "macos", "web", "windows"]);
const dartTestRoots = ["test", "integration_test", "test_driver"] as const;

type DartPackage = {
  root: string;
  name: string;
  flutter: boolean;
  pubspecPath: string;
  testCommand: string;
};

export async function dartSeeds(root: string): Promise<FeatureSeed[]> {
  const seeds: FeatureSeed[] = [];
  for (const packageRoot of await discoverDartPackageRoots(root)) {
    const pkg = await readDartPackage(root, packageRoot);
    if (pkg === null) {
      continue;
    }
    seeds.push(...(await dartPackageSeeds(root, pkg)));
  }
  return seeds;
}

async function discoverDartPackageRoots(root: string): Promise<string[]> {
  const roots: string[] = [];
  await discoverDartPackageRootsInto(root, ".", dartPackageDiscoveryDepth, roots);
  return roots.toSorted((left, right) => {
    if (left === ".") {
      return -1;
    }
    if (right === ".") {
      return 1;
    }
    return left.localeCompare(right);
  });
}

async function discoverDartPackageRootsInto(
  root: string,
  dir: string,
  remainingDepth: number,
  roots: string[],
): Promise<void> {
  if (remainingDepth < 0 || (dir !== "." && isSkippedDartPath(dir))) {
    return;
  }
  const full = dir === "." ? root : join(root, dir);
  if (!(await pathExists(full))) {
    return;
  }
  const info = await lstat(full);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    return;
  }
  const isPackage = await pathExists(join(full, "pubspec.yaml"));
  if (isPackage) {
    roots.push(dir);
  }
  for (const entry of await readdir(full)) {
    if (isPackage && dartPlatformDirectories.has(entry)) {
      continue;
    }
    const child = dir === "." ? entry : `${dir}/${entry}`;
    if (isSkippedDartPath(child)) {
      continue;
    }
    const childInfo = await lstat(join(full, entry)).catch(() => null);
    if (childInfo !== null && childInfo.isDirectory() && !childInfo.isSymbolicLink()) {
      await discoverDartPackageRootsInto(root, child, remainingDepth - 1, roots);
    }
  }
}

function isSkippedDartPath(path: string): boolean {
  return (
    shouldSkip(path) ||
    isSampleProjectPath(path) ||
    path.split("/").some((part) => part.startsWith(".") || part === "Pods")
  );
}

async function readDartPackage(root: string, packageRoot: string): Promise<DartPackage | null> {
  const pubspecPath = packagePath(packageRoot, "pubspec.yaml");
  const source = await readFile(join(root, pubspecPath), "utf8").catch(() => null);
  if (source === null) {
    return null;
  }
  const name =
    /^name:\s*["']?([A-Za-z0-9_.-]+)["']?\s*$/mu.exec(source)?.[1] ??
    basename(packageRoot === "." ? root : packageRoot);
  const flutter =
    /^\s+sdk:\s*["']?flutter["']?\s*$/mu.test(source) || /^flutter:\s*$/mu.test(source);
  const baseCommand = flutter ? "flutter test" : "dart test";
  const testCommand =
    packageRoot === "." ? baseCommand : `cd ${shellQuotePath(packageRoot)} && ${baseCommand}`;
  return { root: packageRoot, name, flutter, pubspecPath, testCommand };
}

function packagePath(packageRoot: string, path: string): string {
  return packageRoot === "." ? path : `${packageRoot}/${path}`;
}

async function dartPackageSeeds(root: string, pkg: DartPackage): Promise<FeatureSeed[]> {
  const seeds: FeatureSeed[] = [];
  const libRoot = packagePath(pkg.root, "lib");
  const binRoot = packagePath(pkg.root, "bin");
  const testRoots = dartTestRoots.map((dir) => packagePath(pkg.root, dir));
  const testFiles = (await walk(root, testRoots)).filter((file) => file.endsWith(".dart"));
  const libFiles = (await walk(root, [libRoot])).filter(isReviewableDartSourceFile);
  const mainPath = `${libRoot}/main.dart`;
  const mainFile = libFiles.find((file) => file === mainPath);
  const runtimeLabel = pkg.flutter ? "Flutter" : "Dart";
  const manifestRef: SeedFileRef = { path: pkg.pubspecPath, reason: "pub package manifest" };
  const languageTags = pkg.flutter ? ["dart", "flutter"] : ["dart"];

  if (mainFile !== undefined) {
    const tests = associatedDartTests([mainFile], libRoot, testFiles, testRoots, pkg.testCommand);
    seeds.push({
      title: `${runtimeLabel} app ${pkg.name}`,
      summary: `${runtimeLabel} application entrypoint at ${mainFile}.`,
      kind: pkg.flutter ? "ui-flow" : "cli-command",
      source: pkg.flutter ? "flutter-app" : "dart-app",
      confidence: "high",
      entryPath: mainFile,
      symbol: "main",
      route: null,
      command: pkg.flutter ? null : pkg.name,
      ownedFiles: [{ path: mainFile, reason: "application entrypoint" }],
      contextFiles: uniqueFileRefs([
        manifestRef,
        ...tests.map((test) => ({ path: test.path, reason: "associated test" })),
      ]),
      tests,
      tags: [...languageTags, "app"],
      trustBoundaries: pkg.flutter
        ? ["user-input", "network", "serialization"]
        : ["user-input", "filesystem", "process-exec"],
      testCommand: pkg.testCommand,
      skipNearbyTests: true,
    });
  }

  for (const file of (await walk(root, [binRoot])).filter(isReviewableDartSourceFile)) {
    const command = basename(file, ".dart");
    seeds.push({
      title: `Dart command ${command}`,
      summary: `Dart executable entrypoint at ${file}.`,
      kind: "cli-command",
      source: "dart-command",
      confidence: "high",
      entryPath: file,
      symbol: "main",
      route: null,
      command,
      ownedFiles: [{ path: file, reason: "command entrypoint" }],
      contextFiles: [manifestRef],
      tests: [],
      tags: [...languageTags, "cli"],
      trustBoundaries: ["user-input", "filesystem", "process-exec", "network"],
      testCommand: pkg.testCommand,
      skipNearbyTests: true,
    });
  }

  const groupFiles = libFiles.filter((file) => file !== mainFile);
  for (const group of partitionFileGroups(libRoot, groupFiles, dartSourceGroupMaxOwnedFiles)) {
    const tests = associatedDartTests(group.files, libRoot, testFiles, testRoots, pkg.testCommand);
    seeds.push({
      title: `Dart source ${group.label}`,
      summary:
        group.files.length === 1
          ? `Dart source file ${group.files[0]}.`
          : `Dart source group ${group.label} with ${group.files.length} files.`,
      kind: packageKind(`${pkg.name} ${group.label}`),
      source: "dart-source-group",
      confidence: "medium",
      entryPath: pkg.pubspecPath,
      symbol: group.label,
      route: null,
      command: null,
      ownedFiles: group.files.map((path) => ({ path, reason: `source group ${group.label}` })),
      contextFiles: uniqueFileRefs([
        manifestRef,
        ...tests.map((test) => ({ path: test.path, reason: "associated test" })),
      ]),
      tests,
      tags: [...languageTags, "source-group"],
      trustBoundaries: packageTrustBoundaries(`${pkg.name} ${group.label}`),
      testCommand: pkg.testCommand,
      skipNearbyTests: true,
    });
  }

  for (const testRoot of testRoots) {
    const files = testFiles.filter((file) => pathMatchesPrefix(file, testRoot));
    for (const group of partitionFileGroups(testRoot, files, dartTestGroupMaxOwnedFiles)) {
      seeds.push({
        title: `Dart test suite ${group.label}`,
        summary: `Dart test group ${group.label} with ${group.files.length} files.`,
        kind: "test-suite",
        source: "dart-test-suite",
        confidence: "medium",
        entryPath: group.files[0] ?? testRoot,
        symbol: group.label,
        route: null,
        command: null,
        ownedFiles: group.files.map((path) => ({ path, reason: `test group ${group.label}` })),
        contextFiles: [manifestRef],
        tests: group.files
          .slice(0, dartGroupMaxTests)
          .map((path) => ({ path, command: pkg.testCommand })),
        tags: [...languageTags, "test"],
        trustBoundaries: [],
        testCommand: pkg.testCommand,
        skipNearbyTests: true,
      });
    }
  }

  return seeds;
}

function isReviewableDartSourceFile(path: string): boolean {
  return (
    path.endsWith(".dart") &&
    !path.endsWith("_test.dart") &&
    !/\.(?:g|freezed|gr|config|pb|pbenum|pbjson|pbserver|pbgrpc|mocks|gen|chopper|graphql|reflectable|swagger)\.dart$/u.test(
      path,
    ) &&
    !/(^|\/)(generated|gen|__fixtures__|fixtures|testdata)(\/|$)/u.test(path)
  );
}

function associatedDartTests(
  files: string[],
  libRoot: string,
  tests: string[],
  testRoots: string[],
  command: string,
): SeedTestRef[] {
  const exact = tests.filter((test) => files.some((file) => isExactDartTestForFile(file, test)));
  if (exact.length > 0) {
    return exact.slice(0, dartGroupMaxTests).map((path) => ({ path, command }));
  }
  const relativeDirs = new Set(files.map((file) => relativeDirectory(file, libRoot)));
  const nearby = tests.filter((test) => {
    const testRoot = testRoots.find((candidate) => pathMatchesPrefix(test, candidate));
    return testRoot !== undefined && relativeDirs.has(relativeDirectory(test, testRoot));
  });
  return nearby.slice(0, dartGroupMaxTests).map((path) => ({ path, command }));
}

function relativeDirectory(file: string, rootPrefix: string): string {
  const relative = file.startsWith(`${rootPrefix}/`) ? file.slice(rootPrefix.length + 1) : file;
  const dir = dirname(relative);
  return dir === "." ? "" : dir;
}

function isExactDartTestForFile(file: string, test: string): boolean {
  if (!test.endsWith("_test.dart")) {
    return false;
  }
  return basename(file, ".dart") === basename(test, ".dart").replace(/_test$/u, "");
}

function uniqueFileRefs(refs: SeedFileRef[]): SeedFileRef[] {
  const seen = new Set<string>();
  const output: SeedFileRef[] = [];
  for (const ref of refs) {
    if (seen.has(ref.path)) {
      continue;
    }
    seen.add(ref.path);
    output.push(ref);
  }
  return output;
}
