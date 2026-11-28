import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathExists } from "../fs.js";
import { declaredEntrySeeds } from "./declared-entries.js";
import {
  foreignDirectoryPattern,
  isSampleProjectPath,
  shouldSkip,
  testPathPattern,
  walk,
} from "./shared.js";
import { FeatureSeed } from "./types.js";

export async function configSeeds(root: string): Promise<FeatureSeed[]> {
  const candidates = [
    "package.json",
    "tsconfig.json",
    "turbo.json",
    "oxlint.json",
    "vitest.config.ts",
    "go.mod",
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "Package.swift",
    "global.json",
    "Directory.Build.props",
    "Directory.Build.targets",
    "Directory.Packages.props",
    "Directory.Packages.targets",
    "composer.json",
    "composer.lock",
    "phpunit.xml",
    "Makefile",
    "CMakeLists.txt",
    "CMakePresets.json",
    "configure.ac",
  ];
  const seeds: FeatureSeed[] = [];
  for (const file of candidates) {
    if (await pathExists(join(root, file))) {
      seeds.push({
        title: `Project config ${file}`,
        summary: `Build, release, or quality configuration in ${file}.`,
        kind: "config",
        source: "shared-infra-heuristic",
        confidence: "medium",
        entryPath: file,
        symbol: null,
        route: null,
        command: null,
        tags: ["config"],
        trustBoundaries: ["process-exec", "filesystem"],
        skipNearbyTests: true,
      });
    }
  }
  const automationFiles = new Map<string, FeatureSeed>();
  const addAutomation = (seed: FeatureSeed): void => {
    automationFiles.set(seed.entryPath, seed);
  };
  for (const file of await rootAutomationFiles(root)) {
    addAutomation(automationSeed(file));
  }
  for (const file of await walk(root, automationDirectories, shouldSkip)) {
    if (await isAutomationFile(root, file)) {
      addAutomation(automationSeed(file));
    }
  }
  const files = await walk(root, [""], (path) => shouldSkip(path) || isSampleProjectPath(path));
  for (const file of files) {
    if (isWorkflowTemplatePath(file) && (await looksLikeWorkflow(join(root, file)))) {
      addAutomation(automationSeed(file));
    }
    if (isHarnessProgram(file)) {
      addAutomation(reviewToolingSeed(file, "Harness automation", "harness-automation"));
    }
    if (!foreignDirectoryPattern.test(file)) {
      if (/^wrangler\.(?:toml|jsonc?)$/u.test(basename(file))) {
        addAutomation(workerDeploymentSeed(file));
      } else if (isReleaseAutomation(file)) {
        addAutomation(automationSeed(file));
      } else if (isDeepSecProgram(file)) {
        addAutomation(reviewToolingSeed(file, "DeepSec review tooling", "deepsec-tooling"));
      } else if (isReviewPolicy(file)) {
        addAutomation(reviewToolingSeed(file, "Review policy", "review-policy-config"));
      } else if (/^\.github\/winget\/(?:defaultLocale|installer|version)\.ya?ml$/u.test(file)) {
        addAutomation(reviewToolingSeed(file, "WinGet release manifest", "winget-manifest"));
      } else if (/^(?:[\w.-]+-)?openapi\.(?:ya?ml|json)$/iu.test(basename(file))) {
        addAutomation(reviewToolingSeed(file, "OpenAPI contract", "openapi-contract"));
      } else if (/^docusaurus\.config\.[cm]?[jt]s$/u.test(basename(file))) {
        addAutomation(reviewToolingSeed(file, "Docusaurus config", "docusaurus-config"));
      }
    }
  }
  return [
    ...seeds,
    ...[...automationFiles.values()].toSorted((left, right) =>
      left.entryPath < right.entryPath ? -1 : 1,
    ),
    ...(await declaredEntrySeeds(
      root,
      files.filter(
        (file) => !foreignDirectoryPattern.test(file) && !file.startsWith("tools/experiments/"),
      ),
    )),
  ];
}

const automationDirectories = [".github/workflows", ".github/actions", "scripts", "bin"];
const maxWorkflowTemplateBytes = 256_000;

const reviewPolicyFiles = new Set([
  ".anvil.yaml",
  ".anvil.yml",
  ".oxlintrc.json",
  ".regal/config.yaml",
  ".regal/config.yml",
  ".semgrep.yaml",
  ".semgrep.yml",
  ".trivyignore.yaml",
  "dev-loop.policy.yaml",
]);

function isReviewPolicy(file: string): boolean {
  return reviewPolicyFiles.has(file) || /^\.(?:semgrep|github\/codeql)\/.+\.ya?ml$/u.test(file);
}

function isReleaseAutomation(file: string): boolean {
  return (
    (/^(?:infra|infrastructure|tools\/(?:scripts|test-harness)|crates\/[^/]+\/shell)\//u.test(
      file,
    ) &&
      isScriptPath(file)) ||
    /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/u.test(file)
  );
}

function isDeepSecProgram(file: string): boolean {
  return (
    /^\.deepsec\/(?:deepsec\.config|matchers\/.+)\.[cm]?[jt]s$/u.test(file) &&
    isMaintainedToolSource(file)
  );
}

function isHarnessProgram(file: string): boolean {
  return (
    /^\.claude\/(?:hooks|workflows|council)\//u.test(file) &&
    !foreignDirectoryPattern.test(file.slice(".claude/".length)) &&
    isMaintainedToolSource(file) &&
    (isScriptPath(file) || /\.(?:[cm]?[jt]s|py)$/u.test(file))
  );
}

function isMaintainedToolSource(file: string): boolean {
  return (
    !testPathPattern.test(file) &&
    !/\.d\.[cm]?ts$|(?:^|\/)(?:generated|__generated__)(?:\/|$)|(?:^|\/)generated-[^/]+$|(?:^|\/)[^/]*(?:generated|\.gen)\.[^.]+$/iu.test(
      file,
    )
  );
}

function reviewToolingSeed(file: string, label: string, source: string): FeatureSeed {
  return {
    title: `${label} ${file}`,
    summary: `${label} in ${file}.`,
    kind: "config",
    source,
    confidence: "high",
    entryPath: file,
    symbol: null,
    route: null,
    command: null,
    tags: ["config", source],
    trustBoundaries: ["filesystem", "process-exec"],
    skipNearbyTests: true,
  };
}

function workerDeploymentSeed(file: string): FeatureSeed {
  return {
    title: `Cloudflare Worker deployment ${file}`,
    summary: `Cloudflare Worker deployment configuration and bindings in ${file}.`,
    kind: "infra",
    source: "wrangler-config",
    confidence: "high",
    entryPath: file,
    symbol: null,
    route: null,
    command: null,
    tags: ["config", "cloudflare", "deployment"],
    trustBoundaries: ["network", "permissions"],
    skipNearbyTests: true,
  };
}

function automationSeed(file: string): FeatureSeed {
  const base = {
    kind: "config",
    source: "shell-workflow-heuristic",
    confidence: "medium",
    entryPath: file,
    symbol: null,
    route: null,
    command: null,
    trustBoundaries: ["process-exec", "filesystem", "network"],
    skipNearbyTests: true,
  } satisfies Partial<FeatureSeed>;
  if (isActionDefinition(file)) {
    const name = file.includes("/") ? dirname(file) : file;
    return {
      ...base,
      title: `GitHub action ${name}`,
      summary: `GitHub action defined in ${file}, including its inputs and any shell steps that interpolate them.`,
      tags: ["config", "workflow", "github-action"],
    };
  }
  if (isWorkflowTemplatePath(file)) {
    return {
      ...base,
      title: `Workflow template ${basename(file)}`,
      summary: `GitHub Actions workflow template in ${file}, written into other repositories rather than run here.`,
      tags: ["config", "workflow", "template"],
    };
  }
  return {
    ...base,
    title: `Shell/workflow config ${basename(file)}`,
    summary: `Shell or workflow automation in ${file}, including command substitutions and machine-readable command output.`,
    tags: isPowerShellPath(file)
      ? ["config", "shell", "powershell"]
      : ["config", "shell", "workflow"],
  };
}

async function rootAutomationFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => isScriptPath(name) || isActionDefinition(name));
}

async function looksLikeWorkflow(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  if (info === null || info.size > maxWorkflowTemplateBytes) {
    return false;
  }
  const contents = await readFile(path, "utf8").catch(() => "");
  return /^["']?on["']?\s*:/mu.test(contents) && /^jobs\s*:/mu.test(contents);
}

function isScriptPath(path: string): boolean {
  return /\.(?:sh|bash)$/u.test(path) || isPowerShellPath(path);
}

function isPowerShellPath(path: string): boolean {
  return /\.(?:ps1|psm1)$/u.test(path);
}

function isActionDefinition(path: string): boolean {
  return /^(?:\.github\/actions\/(?:.+\/)?)?action\.ya?ml$/u.test(path);
}

function isWorkflowTemplatePath(path: string): boolean {
  return /(?:^|\/)(?:templates?|workflow-templates)\/[^/]+\.ya?ml$/u.test(path);
}

async function isAutomationFile(root: string, path: string): Promise<boolean> {
  if (isScriptPath(path) || isActionDefinition(path)) {
    return true;
  }
  if (path.startsWith(".github/workflows/") && /\.(?:ya?ml)$/u.test(path)) {
    return true;
  }
  if (!path.startsWith("scripts/") && !path.startsWith("bin/")) {
    return false;
  }
  return hasShellShebang(join(root, path));
}

async function hasShellShebang(path: string): Promise<boolean> {
  const handle = await open(path, "r").catch(() => null);
  if (handle === null) {
    return false;
  }
  try {
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/u, 1)[0] ?? "";
    return /^#!.*(?:[/\s](?:ba|z|k)?sh)(?:\s|$)/u.test(firstLine);
  } finally {
    await handle.close();
  }
}
