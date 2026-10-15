import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { TrustBoundary } from "../types.js";
import { shellQuotePath } from "../shell.js";
import { isSampleProjectPath, normalize, shouldSkip, walk } from "./shared.js";
import { FeatureSeed, SeedFileRef, SeedTestRef } from "./types.js";

const maxModuleContextFiles = 24;

export async function terraformSeeds(root: string): Promise<FeatureSeed[]> {
  const files = await walk(root, [""], skipTerraformPath);
  const sources = files.filter(isTerraformSource);
  if (sources.length === 0) {
    return [];
  }
  const modules = new Map<string, TerraformModule>();
  for (const file of sources) {
    moduleFor(modules, posix.dirname(file)).sources.push(file);
  }
  for (const file of files) {
    if (isTerraformSource(file)) {
      continue;
    }
    const role = terraformSupportRole(file);
    if (role === null) {
      continue;
    }
    const dir = owningModuleDir(modules, posix.dirname(file));
    if (dir === null) {
      continue;
    }
    modules.get(dir)?.[role].push(file);
  }
  const contents = new Map<string, string>();
  for (const module of modules.values()) {
    for (const file of module.sources) {
      contents.set(file, await readFile(join(root, file), "utf8").catch(() => ""));
    }
  }
  return [...modules.values()]
    .toSorted((left, right) => left.dir.localeCompare(right.dir))
    .map((module) => terraformModuleSeed(module, modules, contents));
}

type TerraformModule = {
  dir: string;
  sources: string[];
  templates: string[];
  tests: string[];
  variables: string[];
  config: string[];
  docs: string[];
};

type SupportRole = "templates" | "tests" | "variables" | "config" | "docs";

function moduleFor(modules: Map<string, TerraformModule>, dir: string): TerraformModule {
  const key = dir === "." ? "" : dir;
  const existing = modules.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const created: TerraformModule = {
    dir: key,
    sources: [],
    templates: [],
    tests: [],
    variables: [],
    config: [],
    docs: [],
  };
  modules.set(key, created);
  return created;
}

function skipTerraformPath(path: string): boolean {
  return (
    shouldSkip(path) ||
    isSampleProjectPath(path) ||
    /(^|\/)(\.terraform|\.terragrunt-cache)(\/|$)/u.test(path)
  );
}

function isTerraformSource(path: string): boolean {
  return path.endsWith(".tf") || path.endsWith(".tf.json");
}

function terraformSupportRole(path: string): SupportRole | null {
  const name = posix.basename(path);
  if (name.endsWith(".tftest.hcl") || name.endsWith(".tftest.json")) {
    return "tests";
  }
  if (name.endsWith(".tftpl")) {
    return "templates";
  }
  if (name.endsWith(".tfvars") || name.endsWith(".tfvars.json")) {
    return "variables";
  }
  if (
    name.endsWith(".tfbackend") ||
    name === ".terraform.lock.hcl" ||
    name === ".tflint.hcl" ||
    name === "terraform.rc" ||
    name === ".terraformrc"
  ) {
    return "config";
  }
  if (name.toLowerCase() === "readme.md") {
    return "docs";
  }
  return null;
}

function owningModuleDir(modules: Map<string, TerraformModule>, dir: string): string | null {
  let current = dir === "." ? "" : dir;
  for (;;) {
    if (modules.has(current)) {
      return current;
    }
    if (current === "") {
      return null;
    }
    const parent = posix.dirname(current);
    current = parent === "." ? "" : parent;
  }
}

function terraformModuleSeed(
  module: TerraformModule,
  modules: Map<string, TerraformModule>,
  contents: Map<string, string>,
): FeatureSeed {
  const source = module.sources.map((file) => contents.get(file) ?? "").join("\n");
  const role = moduleRole(module, source);
  const name = module.dir === "" ? "root" : module.dir;
  const sources = orderedSources(module.sources);
  const entryPath = sources[0] ?? module.dir;
  const tests: SeedTestRef[] = module.tests.toSorted().map((path) => ({
    path,
    command: terraformTestCommand(module.dir),
  }));
  const providers = terraformProviders(source);
  return {
    title: `Terraform ${role.label} ${name}`,
    summary: `Terraform ${role.label} ${module.dir === "" ? "at the repository root" : module.dir} with ${module.sources.length} configuration file(s)${providers.length > 0 ? ` using ${providers.join(", ")}` : ""}.`,
    kind: "infra",
    source: role.source,
    confidence: "medium",
    entryPath,
    symbol: null,
    route: null,
    command: null,
    tags: [
      "terraform",
      "infra",
      role.source,
      ...providers.map((provider) => `provider:${provider}`),
    ],
    trustBoundaries: terraformTrustBoundaries(source),
    ownedFiles: [
      ...sources.map((path) => ({ path, reason: "terraform configuration" })),
      ...module.templates.toSorted().map((path) => ({ path, reason: "terraform template" })),
    ],
    contextFiles: [
      ...tests.map((test) => ({ path: test.path, reason: "terraform test" })),
      ...module.variables.toSorted().map((path) => ({ path, reason: "terraform variable values" })),
      ...module.config.toSorted().map((path) => ({ path, reason: "terraform tooling config" })),
      ...module.docs.map((path) => ({ path, reason: "module documentation" })),
      ...localModuleContext(module.dir, source, modules),
    ].slice(0, maxModuleContextFiles),
    tests,
    testCommand: tests.length > 0 ? terraformTestCommand(module.dir) : null,
    skipNearbyTests: true,
  };
}

type ModuleRole = {
  label: string;
  source: string;
};

function moduleRole(module: TerraformModule, source: string): ModuleRole {
  if (/(^|\/)examples?\//u.test(module.dir)) {
    return { label: "example", source: "terraform-example" };
  }
  if (
    /^\s*backend\s+"[^"]+"/mu.test(source) ||
    /^\s*cloud\s*\{/mu.test(source) ||
    module.config.some((file) => file.endsWith(".tfbackend"))
  ) {
    return { label: "root configuration", source: "terraform-root" };
  }
  return { label: "module", source: "terraform-module" };
}

function orderedSources(files: string[]): string[] {
  const priority = ["main.tf", "variables.tf", "outputs.tf"];
  return files.toSorted((left, right) => {
    const leftRank = priority.indexOf(posix.basename(left));
    const rightRank = priority.indexOf(posix.basename(right));
    const leftKey = leftRank === -1 ? priority.length : leftRank;
    const rightKey = rightRank === -1 ? priority.length : rightRank;
    return leftKey === rightKey ? left.localeCompare(right) : leftKey - rightKey;
  });
}

function terraformTestCommand(dir: string): string {
  return dir === "" ? "terraform test" : `terraform -chdir=${shellQuotePath(dir)} test`;
}

function terraformProviders(source: string): string[] {
  const providers = new Set<string>();
  for (const match of source.matchAll(/^\s*(?:resource|data)\s+"([a-z0-9]+)_[^"]*"/gmu)) {
    if (match[1] !== undefined) {
      providers.add(match[1]);
    }
  }
  for (const match of source.matchAll(/^\s*provider\s+"([^"]+)"/gmu)) {
    if (match[1] !== undefined) {
      providers.add(match[1]);
    }
  }
  providers.delete("terraform");
  return [...providers].toSorted();
}

function terraformTrustBoundaries(source: string): TrustBoundary[] {
  const types = terraformResourceTypes(source);
  const boundaries: TrustBoundary[] = ["external-api"];
  if (
    /role_assignment|role_definition|policy|iam_|_iam|permission|access_policy|rbac|microsoft\.authorization\//u.test(
      types,
    )
  ) {
    boundaries.push("permissions");
  }
  if (/azuread_|service_principal|_identity|oidc|microsoft\.managedidentity\//u.test(types)) {
    boundaries.push("auth");
  }
  if (
    /key_vault|secret|_key\b|certificate|password|kms|microsoft\.keyvault\//u.test(types) ||
    /^\s*sensitive\s*=\s*true/mu.test(source)
  ) {
    boundaries.push("secrets");
  }
  if (
    /virtual_network|subnet|firewall|network_security|security_group|private_endpoint|private_dns|dns_|public_ip|application_gateway|load_balancer|_lb\b|route_table|vpc|nat_gateway|peering|microsoft\.network\//u.test(
      types,
    )
  ) {
    boundaries.push("network");
  }
  if (
    /sql|cosmos|postgres|mysql|redis|dynamodb|aws_db_|aws_rds|database|storage_table|microsoft\.documentdb\//u.test(
      types,
    )
  ) {
    boundaries.push("database");
  }
  if (
    /provisioner\s+"(local|remote)-exec"/u.test(source) ||
    /^\s*data\s+"external"/mu.test(source)
  ) {
    boundaries.push("process-exec");
  }
  if (
    /\b(local_file|local_sensitive_file)\b/u.test(types) ||
    /\b(file|templatefile)\(/u.test(source)
  ) {
    boundaries.push("filesystem");
  }
  return boundaries;
}

// Resource and data types, plus azapi ARM types and registry module sources, which carry the
// same signal when a module wraps resources instead of declaring them directly.
function terraformResourceTypes(source: string): string {
  const patterns = [
    /^\s*(?:resource|data)\s+"([^"]+)"/gmu,
    /^\s*type\s*=\s*"([A-Za-z]+\.[A-Za-z]+\/[^"@]+)/gmu,
    /^\s*source\s*=\s*"([^".][^"]*)"/gmu,
  ];
  return patterns
    .flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1] ?? ""))
    .join("\n")
    .toLowerCase();
}

function localModuleContext(
  dir: string,
  source: string,
  modules: Map<string, TerraformModule>,
): SeedFileRef[] {
  const refs: SeedFileRef[] = [];
  const seen = new Set<string>();
  for (const match of source.matchAll(/^\s*source\s*=\s*"(\.{1,2}\/[^"]*|\.{1,2})"/gmu)) {
    const target = normalize(posix.normalize(posix.join(dir === "" ? "." : dir, match[1] ?? "")));
    const key = target === "." ? "" : target.replace(/\/$/u, "");
    if (key === dir || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const module = modules.get(key);
    if (module === undefined) {
      continue;
    }
    const interfaceFiles = module.sources.filter((file) =>
      ["variables.tf", "outputs.tf", "versions.tf"].includes(posix.basename(file)),
    );
    for (const path of interfaceFiles.length > 0 ? interfaceFiles : module.sources) {
      refs.push({ path, reason: `local module ${match[1]}` });
    }
  }
  return refs;
}
