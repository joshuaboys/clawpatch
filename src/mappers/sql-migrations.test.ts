import { describe, expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";
import type { FeatureRecord } from "../types.js";

async function sqlFeatures(root: string): Promise<Map<string, FeatureRecord>> {
  const project = await detectProject(root);
  const result = await mapFeatures(root, project, []);
  return new Map(
    result.features
      .filter((feature) => feature.source.startsWith("sql-"))
      .map((feature) => [feature.entrypoints[0]?.path ?? "", feature]),
  );
}

function contextPaths(feature: FeatureRecord | undefined): string[] {
  return feature?.contextFiles.map((file) => file.path) ?? [];
}

describe("sql migration mapper", () => {
  it("maps each migration to its own database feature", async () => {
    const root = await fixtureRoot("clawpatch-sql-basic-");
    await writeFixture(root, "db/migrations/001-init.sql", "CREATE TABLE users (id int);\n");
    await writeFixture(root, "db/migrations/002-posts.sql", "CREATE TABLE posts (id int);\n");

    const features = await sqlFeatures(root);
    const first = features.get("db/migrations/001-init.sql");

    expect([...features.keys()].toSorted()).toEqual([
      "db/migrations/001-init.sql",
      "db/migrations/002-posts.sql",
    ]);
    expect(first?.title).toBe("SQL migration db/migrations/001-init.sql");
    expect(first?.kind).toBe("infra");
    expect(first?.source).toBe("sql-migration");
    expect(first?.ownedFiles.map((file) => file.path)).toEqual(["db/migrations/001-init.sql"]);
    expect(first?.trustBoundaries).toContain("database");
    expect(first?.tags).toEqual(expect.arrayContaining(["sql", "migration"]));
    expect(first?.summary).toContain("users");
  });

  it("recognises Prisma, Flyway, and Drizzle layouts", async () => {
    const root = await fixtureRoot("clawpatch-sql-layouts-");
    await writeFixture(root, "prisma/migrations/20260101_init/migration.sql", "SELECT 1;\n");
    await writeFixture(root, "db/sql/V2__add_users.sql", "SELECT 1;\n");
    await writeFixture(root, "drizzle/0001_add_users.sql", "SELECT 1;\n");

    const features = await sqlFeatures(root);

    expect([...features.keys()].toSorted()).toEqual([
      "db/sql/V2__add_users.sql",
      "drizzle/0001_add_users.sql",
      "prisma/migrations/20260101_init/migration.sql",
    ]);
  });

  it("ignores SQL that is not a migration, and fixtures or vendored copies", async () => {
    const root = await fixtureRoot("clawpatch-sql-ignored-");
    await writeFixture(root, "queries/report.sql", "SELECT 1;\n");
    await writeFixture(root, "fixtures/migrations/001.sql", "SELECT 1;\n");
    await writeFixture(root, "src/__tests__/migrations/001.sql", "SELECT 1;\n");
    await writeFixture(root, "vendor/lib/migrations/001.sql", "SELECT 1;\n");
    await writeFixture(root, "node_modules/pkg/migrations/001.sql", "SELECT 1;\n");

    expect((await sqlFeatures(root)).size).toBe(0);
  });

  it("maps a schema snapshot beside the migrations and gives it to each migration", async () => {
    const root = await fixtureRoot("clawpatch-sql-schema-");
    await writeFixture(root, "src/db/schema.sql", "CREATE TABLE users (id int);\n");
    await writeFixture(root, "src/db/migrate.ts", "export const run = () => 1;\n");
    await writeFixture(root, "src/db/migrations/001-init.sql", "CREATE TABLE users (id int);\n");

    const features = await sqlFeatures(root);
    const schema = features.get("src/db/schema.sql");

    expect(schema?.source).toBe("sql-schema");
    expect(schema?.title).toBe("SQL schema src/db/schema.sql");
    expect(contextPaths(features.get("src/db/migrations/001-init.sql"))).toEqual(
      expect.arrayContaining(["src/db/schema.sql", "src/db/migrate.ts"]),
    );
  });

  it("gives a migration the earlier migrations on the same tables, nearest first", async () => {
    const root = await fixtureRoot("clawpatch-sql-prior-");
    const dir = "db/migrations";
    await writeFixture(root, `${dir}/2-a.sql`, "CREATE TABLE a (id int);\n");
    await writeFixture(root, `${dir}/3-b.sql`, "CREATE TABLE b (id int);\n");
    await writeFixture(root, `${dir}/10-a.sql`, "ALTER TABLE a ADD COLUMN x int;\n");
    await writeFixture(root, `${dir}/11-a.sql`, "ALTER TABLE a ADD COLUMN y int;\n");
    await writeFixture(root, `${dir}/12-a.sql`, "ALTER TABLE a ADD COLUMN z int;\n");
    await writeFixture(root, `${dir}/13-a.sql`, "ALTER TABLE a DROP COLUMN x;\n");
    await writeFixture(root, `${dir}/14-later.sql`, "ALTER TABLE a ADD COLUMN later int;\n");

    const features = await sqlFeatures(root);

    expect(contextPaths(features.get(`${dir}/13-a.sql`))).toEqual([
      `${dir}/12-a.sql`,
      `${dir}/11-a.sql`,
      `${dir}/10-a.sql`,
    ]);
    expect(contextPaths(features.get(`${dir}/2-a.sql`))).toEqual([]);
  });

  it("gives a migration the code that queries its tables, not code that merely names them", async () => {
    const root = await fixtureRoot("clawpatch-sql-code-");
    await writeFixture(
      root,
      "apps/api/package.json",
      JSON.stringify({ name: "api", version: "1.0.0" }),
    );
    await writeFixture(
      root,
      "apps/api/src/db/migrations/001-grants.sql",
      "CREATE TABLE support_grants (id int);\n",
    );
    await writeFixture(
      root,
      "apps/api/src/store.ts",
      "export const q = `SELECT * FROM support_grants WHERE id = $1`;\n",
    );
    await writeFixture(
      root,
      "apps/api/src/writer.ts",
      'export const q = `INSERT INTO "support_grants" (id) VALUES ($1)`;\n',
    );
    await writeFixture(
      root,
      "apps/api/src/name-only.ts",
      'export const name = "support_grants";\n',
    );
    await writeFixture(
      root,
      "apps/api/src/imports.ts",
      'import grants from "support_grants";\nexport { grants };\n',
    );
    await writeFixture(
      root,
      "apps/other/src/store.ts",
      "export const q = `SELECT * FROM support_grants`;\n",
    );

    const features = await sqlFeatures(root);
    const context = contextPaths(features.get("apps/api/src/db/migrations/001-grants.sql"));

    expect(context).toEqual(["apps/api/src/store.ts", "apps/api/src/writer.ts"]);
  });

  it("does not read Python or multi-line imports as table queries", async () => {
    const root = await fixtureRoot("clawpatch-sql-imports-");
    await writeFixture(root, "db/migrations/001.sql", "CREATE TABLE users (id int);\n");
    await writeFixture(root, "src/models.py", "from users import User\n");
    await writeFixture(root, "src/multi.ts", 'import {\n  a,\n} from "users";\nexport { a };\n');

    const features = await sqlFeatures(root);

    expect(contextPaths(features.get("db/migrations/001.sql"))).toEqual([]);
  });

  it("links tests that name the migration file", async () => {
    const root = await fixtureRoot("clawpatch-sql-tests-");
    await writeFixture(root, "db/migrations/007-plan-activity.sql", "CREATE TABLE p (id int);\n");
    await writeFixture(
      root,
      "src/plan-activity-migration.test.ts",
      'const file = "007-plan-activity.sql";\nexport { file };\n',
    );
    await writeFixture(
      root,
      "src/__tests__/migrate.test.ts",
      'const file = "007-plan-activity.sql";\nexport { file };\n',
    );
    await writeFixture(root, "src/unrelated.test.ts", "export const a = 1;\n");

    const features = await sqlFeatures(root);

    expect(
      features.get("db/migrations/007-plan-activity.sql")?.tests.map((test) => test.path),
    ).toEqual(["src/__tests__/migrate.test.ts", "src/plan-activity-migration.test.ts"]);
  });

  it("does not link a shared test harness that names many migrations", async () => {
    const root = await fixtureRoot("clawpatch-sql-harness-");
    const names = ["001-a.sql", "002-b.sql", "003-c.sql", "004-d.sql"];
    for (const name of names) {
      await writeFixture(root, `db/migrations/${name}`, "SELECT 1;\n");
    }
    await writeFixture(root, "src/all.test.ts", `export const files = ${JSON.stringify(names)};\n`);

    const features = await sqlFeatures(root);

    expect(features.get("db/migrations/001-a.sql")?.tests).toEqual([]);
  });

  it("flags destructive statements and ignores them in comments", async () => {
    const root = await fixtureRoot("clawpatch-sql-destructive-");
    await writeFixture(root, "db/migrations/001.sql", "ALTER TABLE a DROP COLUMN b;\n");
    await writeFixture(root, "db/migrations/002.sql", "DELETE FROM a WHERE b = 1;\n");
    await writeFixture(root, "db/migrations/003.sql", "TRUNCATE TABLE a;\n");
    await writeFixture(
      root,
      "db/migrations/004.sql",
      "-- DROP TABLE a;\n/* TRUNCATE a; */\nCREATE TABLE c (id int);\n",
    );

    const features = await sqlFeatures(root);

    for (const name of ["001", "002", "003"]) {
      expect(features.get(`db/migrations/${name}.sql`)?.tags).toContain("destructive");
    }
    expect(features.get("db/migrations/004.sql")?.tags).not.toContain("destructive");
    expect(features.get("db/migrations/004.sql")?.summary).not.toContain(" a");
  });

  it("does not call relaxing a constraint or default destructive", async () => {
    const root = await fixtureRoot("clawpatch-sql-relax-");
    await writeFixture(root, "db/migrations/001.sql", "ALTER TABLE a DROP CONSTRAINT a_check;\n");
    await writeFixture(
      root,
      "db/migrations/002.sql",
      "ALTER TABLE a ALTER COLUMN b DROP NOT NULL;\n",
    );
    await writeFixture(
      root,
      "db/migrations/003.sql",
      "ALTER TABLE a ALTER COLUMN b DROP DEFAULT;\n",
    );
    await writeFixture(root, "db/migrations/004.sql", "DROP TRIGGER IF EXISTS t ON a;\n");

    const features = await sqlFeatures(root);

    for (const name of ["001", "002", "003", "004"]) {
      expect(features.get(`db/migrations/${name}.sql`)?.tags).not.toContain("destructive");
    }
  });

  it("does not mistake upsert or foreign-key clauses for tables", async () => {
    const root = await fixtureRoot("clawpatch-sql-keywords-");
    await writeFixture(
      root,
      "db/migrations/001.sql",
      [
        "CREATE TABLE a (id int REFERENCES b(id) ON UPDATE CASCADE);",
        "INSERT INTO a (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2;",
        "CREATE TRIGGER t AFTER UPDATE ON a FOR EACH ROW EXECUTE FUNCTION f();",
        "",
      ].join("\n"),
    );

    const features = await sqlFeatures(root);
    const summary = features.get("db/migrations/001.sql")?.summary ?? "";

    expect(summary).toContain("tables: a.");
  });

  it("derives permission, auth, and secret boundaries from the SQL", async () => {
    const root = await fixtureRoot("clawpatch-sql-boundaries-");
    await writeFixture(root, "db/migrations/001.sql", "GRANT SELECT ON a TO reader;\n");
    await writeFixture(root, "db/migrations/002.sql", "CREATE TABLE browser_sessions (id int);\n");
    await writeFixture(root, "db/migrations/003.sql", "ALTER TABLE a ADD COLUMN api_key text;\n");
    await writeFixture(root, "db/migrations/004.sql", "CREATE TABLE plain (id int);\n");

    const features = await sqlFeatures(root);

    expect(features.get("db/migrations/001.sql")?.trustBoundaries).toContain("permissions");
    expect(features.get("db/migrations/002.sql")?.trustBoundaries).toContain("auth");
    expect(features.get("db/migrations/003.sql")?.trustBoundaries).toContain("secrets");
    expect(features.get("db/migrations/004.sql")?.trustBoundaries).toEqual(["database"]);
  });

  it("does not requeue a reviewed migration when its context is unchanged", async () => {
    const root = await fixtureRoot("clawpatch-sql-remap-");
    await writeFixture(root, "db/migrations/001.sql", "CREATE TABLE a (id int);\n");
    await writeFixture(root, "src/store.ts", "export const q = `SELECT * FROM a`;\n");

    const project = await detectProject(root);
    const first = await mapFeatures(root, project, []);
    const second = await mapFeatures(root, project, first.features);

    expect(second.created).toBe(0);
    expect(second.changed).toBe(0);
  });
});
