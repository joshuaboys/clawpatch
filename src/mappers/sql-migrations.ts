import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { TrustBoundary } from "../types.js";
import { isSampleProjectPath, shouldSkip, walk } from "./shared.js";
import { FeatureSeed, SeedFileRef, SeedTestRef } from "./types.js";

const maxPriorMigrations = 3;
const maxQueryContextFiles = 6;
const maxTestRefs = 4;
// A test naming more migrations than this is a shared harness: linking it says nothing about any
// one migration, and each new migration it lists would requeue every older one.
const maxMigrationsNamedByLinkedTest = 3;
const maxScannedFiles = 4000;
const maxScannedFileBytes = 256_000;
const maxMigrationBytes = 2_000_000;
const maxTablesInSummary = 6;

const naturalOrder = new Intl.Collator("en", { numeric: true });

const manifestNames = [
  "package.json",
  "pyproject.toml",
  "go.mod",
  "Cargo.toml",
  "composer.json",
  "Gemfile",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "mix.exs",
];
const schemaNames = new Set(["schema.sql", "structure.sql"]);
const runnerNamePattern = /^(?:migrate|migrator|migrations?|run-migrations)\.[a-z]+$/u;
const codePattern = /\.(?:[cm]?[jt]sx?|py|go|rs|rb|php|java|kt|cs|ex|exs)$/u;
const testPattern =
  /(?:\.(?:test|spec)\.[a-z]+$|_test\.[a-z]+$|(?:^|\/)(?:tests?|__tests__|spec)\/)/u;

// Vendored and agent-tooling copies are not this project's code or schema history.
const foreignDirectoryPattern = /(?:^|\/)(?:vendor|third_party|\.claude|\.agents)(?:\/|$)/u;
// Migrations under test directories are test data, though the tests themselves are still linked.
const testDataDirectoryPattern = /(?:^|\/)(?:__tests__|tests?|spec|examples?)(?:\/|$)/u;

const identifier = String.raw`(?:["\x60\[]?\w+["\x60\]]?\.)?["\x60\[]?(\w+)["\x60\]]?`;
const tableStatementPatterns = [
  String.raw`create\s+(?:(?:global|local)\s+)?(?:temp(?:orary)?\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?`,
  String.raw`alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?`,
  String.raw`drop\s+table\s+(?:if\s+exists\s+)?`,
  String.raw`truncate\s+(?:table\s+)?(?:only\s+)?`,
  String.raw`delete\s+from\s+(?:only\s+)?`,
  String.raw`insert\s+into\s+`,
  String.raw`(?<!\bon\s)(?<!\bdo\s)(?<!\bfor\s)update\s+(?:only\s+)?`,
  String.raw`create\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(?:\S+\s+)?on\s+(?:only\s+)?`,
];
const tableStatementPattern = new RegExp(
  String.raw`\b(?:${tableStatementPatterns.join("|")})${identifier}`,
  "giu",
);
// Trigger clauses such as AFTER UPDATE ON t would otherwise read as an update of a table "on".
const sqlKeywords = new Set(["on", "of", "set", "only", "select", "values", "cascade", "restrict"]);
// Relaxing a constraint or default changes rules but loses no data, so it is not destructive here.
const destructivePattern =
  /\b(?:drop\s+(?:table|schema|database|type|view|materialized\s+view|function)|alter\s+table\b[^;]*\bdrop\s+(?!constraint\b|not\s+null\b|default\b|identity\b|expression\b)|truncate\b|delete\s+from\b)/iu;
const permissionPattern =
  /\b(?:grant|revoke|create\s+policy|alter\s+policy|row\s+level\s+security|create\s+role|alter\s+role)\b/iu;
const authPattern =
  /(?:session|credential|password|oidc|oauth|saml|scim|principal|entitlement|licen[cs]e|otp|auth)/iu;
const secretPattern = /(?:secret|api_?key|private_?key|token|signing_?key|encrypted)/iu;

// A table reference in code must look like SQL, so a bare string or an import does not count.
const codeTablePattern = new RegExp(
  String.raw`\b(?:from|join|into|update|table)\s+${identifier}`,
  "giu",
);
const importLinePattern =
  /^\s*(?:(?:import|export|\})[^=\n]*\bfrom\s+["\x27][^"\x27\n]+["\x27];?|from\s+\S+\s+import\b.*)\s*$/gmu;

export async function sqlMigrationSeeds(root: string): Promise<FeatureSeed[]> {
  const files = await walk(root, [""], skipSqlPath);
  const migrationPaths = files.filter(isMigrationPath);
  if (migrationPaths.length === 0) {
    return [];
  }
  const migrations = await Promise.all(migrationPaths.map((path) => readMigration(root, path)));
  const sets = migrationSets(migrations);
  const codeIndex = new CodeIndex(
    root,
    files,
    migrationPaths.map((path) => posix.basename(path)),
  );
  const schemas = new Map<string, MigrationSchema>();
  const seeds: FeatureSeed[] = [];
  for (const [dir, set] of [...sets.entries()].toSorted(([left], [right]) =>
    naturalOrder.compare(left, right),
  )) {
    const context = setContext(dir, files);
    if (context.schema !== null) {
      schemas.set(context.schema, { path: context.schema, runner: context.runner });
    }
    for (const [index, migration] of set.entries()) {
      seeds.push(await migrationSeed(migration, set.slice(0, index), dir, context, codeIndex));
    }
  }
  for (const schema of [...schemas.values()].toSorted((left, right) =>
    naturalOrder.compare(left.path, right.path),
  )) {
    seeds.push(schemaSeed(schema));
  }
  return seeds;
}

type Migration = {
  path: string;
  tables: string[];
  destructive: boolean;
  boundaries: TrustBoundary[];
};

type SetContext = {
  schema: string | null;
  runner: string | null;
};

type MigrationSchema = {
  path: string;
  runner: string | null;
};

function skipSqlPath(path: string): boolean {
  return shouldSkip(path) || isSampleProjectPath(path) || foreignDirectoryPattern.test(path);
}

function isMigrationPath(path: string): boolean {
  if (
    !path.endsWith(".sql") ||
    schemaNames.has(posix.basename(path)) ||
    testDataDirectoryPattern.test(path)
  ) {
    return false;
  }
  return (
    /(?:^|\/)(?:migrations?|migrate)\//u.test(path) ||
    /(?:^|\/)drizzle\/\d+_[^/]+\.sql$/u.test(path) ||
    /(?:^|\/)(?:V\d[\w.]*|R)__[^/]+\.sql$/u.test(path)
  );
}

async function readMigration(root: string, path: string): Promise<Migration> {
  const info = await stat(join(root, path)).catch(() => null);
  const raw =
    info === null || info.size > maxMigrationBytes
      ? ""
      : await readFile(join(root, path), "utf8").catch(() => "");
  const sql = stripSqlComments(raw);
  const tables = migrationTables(sql);
  return {
    path,
    tables,
    destructive: destructivePattern.test(sql),
    boundaries: migrationBoundaries(sql),
  };
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/--[^\n]*/gu, " ");
}

function migrationTables(sql: string): string[] {
  const tables = new Set<string>();
  for (const match of sql.matchAll(tableStatementPattern)) {
    const name = match[1]?.toLowerCase();
    if (name !== undefined && !sqlKeywords.has(name)) {
      tables.add(name);
    }
  }
  return [...tables].toSorted();
}

function migrationBoundaries(sql: string): TrustBoundary[] {
  const boundaries: TrustBoundary[] = ["database"];
  if (permissionPattern.test(sql)) {
    boundaries.push("permissions");
  }
  if (authPattern.test(sql)) {
    boundaries.push("auth");
  }
  if (secretPattern.test(sql)) {
    boundaries.push("secrets");
  }
  return boundaries;
}

// One set per migrations directory, so a Prisma folder per migration still forms one history.
function migrationSets(migrations: Migration[]): Map<string, Migration[]> {
  const sets = new Map<string, Migration[]>();
  for (const migration of migrations) {
    const dir = migrationSetDir(migration.path);
    const set = sets.get(dir);
    if (set === undefined) {
      sets.set(dir, [migration]);
    } else {
      set.push(migration);
    }
  }
  for (const set of sets.values()) {
    set.sort((left, right) => naturalOrder.compare(left.path, right.path));
  }
  return sets;
}

function migrationSetDir(path: string): string {
  const match = /^(.*?(?:^|\/)(?:migrations?|migrate))\//u.exec(path);
  return match?.[1] ?? posix.dirname(path);
}

function setContext(dir: string, files: string[]): SetContext {
  const parent = posix.dirname(dir);
  const candidateDirs = new Set([dir, parent]);
  const inCandidateDir = files.filter((file) => candidateDirs.has(posix.dirname(file)));
  return {
    schema: inCandidateDir.find((file) => schemaNames.has(posix.basename(file))) ?? null,
    runner:
      inCandidateDir.find(
        (file) => codePattern.test(file) && runnerNamePattern.test(posix.basename(file)),
      ) ?? null,
  };
}

async function migrationSeed(
  migration: Migration,
  earlier: Migration[],
  setDir: string,
  context: SetContext,
  codeIndex: CodeIndex,
): Promise<FeatureSeed> {
  const scope = await projectRoot(codeIndex.root, setDir);
  const contextFiles: SeedFileRef[] = [];
  if (context.schema !== null) {
    contextFiles.push({ path: context.schema, reason: "schema snapshot" });
  }
  if (context.runner !== null) {
    contextFiles.push({ path: context.runner, reason: "migration runner" });
  }
  contextFiles.push(...priorMigrations(migration, earlier));
  contextFiles.push(...(await codeIndex.queriesFor(migration.tables, scope)));
  const tests: SeedTestRef[] = (await codeIndex.testsNaming(migration.path, scope)).map((path) => ({
    path,
    command: null,
  }));
  return {
    title: `SQL migration ${migration.path}`,
    summary: migrationSummary(migration),
    kind: "infra",
    source: "sql-migration",
    confidence: "high",
    entryPath: migration.path,
    symbol: null,
    route: null,
    command: null,
    tags: ["sql", "migration", ...(migration.destructive ? ["destructive"] : [])],
    trustBoundaries: migration.boundaries,
    contextFiles,
    tests,
    testCommand: null,
    skipNearbyTests: true,
  };
}

function migrationSummary(migration: Migration): string {
  const shown = migration.tables.slice(0, maxTablesInSummary).join(", ");
  const more = migration.tables.length - maxTablesInSummary;
  const tables =
    migration.tables.length === 0
      ? "no table statements recognised"
      : `tables: ${shown}${more > 0 ? ` and ${more} more` : ""}`;
  return `Database migration ${migration.path}; ${tables}.${migration.destructive ? " Contains destructive statements." : ""}`;
}

function priorMigrations(migration: Migration, earlier: Migration[]): SeedFileRef[] {
  const tables = new Set(migration.tables);
  return earlier
    .filter((candidate) => candidate.tables.some((table) => tables.has(table)))
    .slice(-maxPriorMigrations)
    .toReversed()
    .map((candidate) => ({ path: candidate.path, reason: "earlier migration on the same tables" }));
}

function schemaSeed(schema: MigrationSchema): FeatureSeed {
  return {
    title: `SQL schema ${schema.path}`,
    summary: `Database schema snapshot ${schema.path}, kept beside its migrations.`,
    kind: "infra",
    source: "sql-schema",
    confidence: "high",
    entryPath: schema.path,
    symbol: null,
    route: null,
    command: null,
    tags: ["sql", "schema"],
    trustBoundaries: ["database"],
    contextFiles:
      schema.runner === null ? [] : [{ path: schema.runner, reason: "migration runner" }],
    testCommand: null,
    skipNearbyTests: true,
  };
}

async function projectRoot(root: string, dir: string): Promise<string> {
  let current = dir;
  for (;;) {
    for (const name of manifestNames) {
      const info = await stat(join(root, current, name)).catch(() => null);
      if (info?.isFile() === true) {
        return current === "." ? "" : current;
      }
    }
    if (current === "." || current === "") {
      return "";
    }
    current = posix.dirname(current);
  }
}

type ScannedFile = {
  path: string;
  isTest: boolean;
  contents: string;
  tables: Set<string>;
};

// Reads each project's code at most once and stays bounded and deterministic.
class CodeIndex {
  private readonly scans = new Map<string, Promise<ScannedFile[]>>();
  readonly root: string;
  private readonly files: string[];
  private readonly migrationNames: string[];

  constructor(root: string, files: string[], migrationNames: string[]) {
    this.root = root;
    this.files = files;
    this.migrationNames = [...new Set(migrationNames)];
  }

  async queriesFor(tables: string[], scope: string): Promise<SeedFileRef[]> {
    if (tables.length === 0) {
      return [];
    }
    const scanned = await this.scan(scope);
    return scanned
      .filter((file) => !file.isTest && tables.some((table) => file.tables.has(table)))
      .slice(0, maxQueryContextFiles)
      .map((file) => ({ path: file.path, reason: "queries a table this migration changes" }));
  }

  async testsNaming(migrationPath: string, scope: string): Promise<string[]> {
    const name = posix.basename(migrationPath);
    const scanned = await this.scan(scope);
    return scanned
      .filter((file) => file.isTest && file.contents.includes(name))
      .filter(
        (file) =>
          this.migrationNames.filter((other) => file.contents.includes(other)).length <=
          maxMigrationsNamedByLinkedTest,
      )
      .slice(0, maxTestRefs)
      .map((file) => file.path);
  }

  private scan(scope: string): Promise<ScannedFile[]> {
    let pending = this.scans.get(scope);
    if (pending === undefined) {
      pending = this.readScope(scope);
      this.scans.set(scope, pending);
    }
    return pending;
  }

  private async readScope(scope: string): Promise<ScannedFile[]> {
    const prefix = scope === "" ? "" : `${scope}/`;
    const paths = this.files
      .filter((file) => file.startsWith(prefix) && codePattern.test(file))
      .toSorted((left, right) => naturalOrder.compare(left, right))
      .slice(0, maxScannedFiles);
    const scanned: ScannedFile[] = [];
    for (const path of paths) {
      const info = await stat(join(this.root, path)).catch(() => null);
      if (info === null || info.size > maxScannedFileBytes) {
        continue;
      }
      const contents = await readFile(join(this.root, path), "utf8").catch(() => "");
      scanned.push({
        path,
        isTest: testPattern.test(path),
        contents,
        tables: codeTables(contents),
      });
    }
    return scanned;
  }
}

function codeTables(contents: string): Set<string> {
  const tables = new Set<string>();
  for (const match of contents.replace(importLinePattern, "").matchAll(codeTablePattern)) {
    const name = match[1]?.toLowerCase();
    if (name !== undefined) {
      tables.add(name);
    }
  }
  return tables;
}
