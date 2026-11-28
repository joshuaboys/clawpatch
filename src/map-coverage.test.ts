import { execFileSync } from "node:child_process";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { initCommand, mapCommand } from "./app.js";
import { defaultConfig } from "./config.js";
import { fixtureRoot, writeFixture } from "./test-helpers.js";

it("reports a reason or feature for every path in the opt-in Git inventory", async () => {
  const root = await fixtureRoot("clawpatch-map-coverage-");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  const fixtures: Record<string, string> = {
    "index.html": '<script src="/start.js"></script>',
    "public/start.js": "export {};",
    "standalone.mjs": "export {};",
    "loose.sql": "SELECT 1;",
    "loose.rego": "package example",
    "loose.jsonc": "{}",
    "vendor/copy.js": "export {};",
    "fixtures/example.ts": "export {};",
    "Pulumi.dev.yaml": "config: {}",
    ".agents/skills/a/script.sh": "#!/bin/sh\n",
    ".claude/skills/a/script.sh": "#!/bin/sh\n",
    ".agents/skills/a/another.sh": "a",
    ".claude/skills/a/another.sh": "b",
    "scope-excluded.ts": "export {};",
    "README.md": "# Example",
    "target/generated.ts": "export {};",
    ".gitignore": ".clawpatch/\n",
  };
  for (const [path, contents] of Object.entries(fixtures)) await writeFixture(root, path, contents);
  await symlink(join(root, "absent.js"), join(root, "link.js"), "file");
  // Explicit fixtures must survive any user-wide Git ignore rules.
  execFileSync(
    "git",
    [
      "add",
      "-f",
      "--",
      ...Object.keys(fixtures).filter((path) => path !== "standalone.mjs"),
      "link.js",
    ],
    { cwd: root },
  );
  const options = {
    json: true,
    plain: false,
    quiet: true,
    verbose: false,
    debug: false,
    noColor: true,
    noInput: true,
  };
  const context = { root, options };
  await initCommand(context, {});
  const config = defaultConfig();
  config.exclude.push("scope-excluded.ts");
  await writeFixture(root, ".clawpatch/config.json", JSON.stringify(config));

  expect(await mapCommand(context, { dryRun: true })).not.toHaveProperty("coverage");
  const output = await mapCommand(context, { dryRun: true, coverage: true });
  expect(output).toMatchObject({ dryRun: true, coverage: { schemaVersion: 1, inventory: "git" } });
  const { coverage } = output as {
    coverage: { entries: { path: string; status: string }[]; counts: Record<string, number> };
  };
  const rows = new Map(coverage.entries.map(({ path, ...row }) => [path, row]));
  expect(rows.size).toBe(Object.keys(fixtures).length + 1);
  expect(Object.values(coverage.counts).reduce((a, b) => a + b, 0)).toBe(rows.size);
  expect(rows.get("public/start.js")).toMatchObject({
    status: "owned",
    featureIds: [expect.any(String)],
  });
  expect(rows.get("index.html")).toMatchObject({
    status: "context-only",
    featureIds: [expect.any(String)],
  });
  expect(rows.get(".claude/skills/a/script.sh")).toEqual({
    status: "excluded",
    reason: "identical-skill-copy",
    canonicalPath: ".agents/skills/a/script.sh",
  });
  for (const path of [
    "standalone.mjs",
    "loose.sql",
    "loose.jsonc",
    ".claude/skills/a/another.sh",
    ".agents/skills/a/script.sh",
  ]) {
    expect(rows.get(path), path).toEqual({ status: "unmapped" });
  }
  expect(rows.get("loose.rego")).toMatchObject({
    status: "owned",
    featureIds: [expect.any(String)],
  });
  expect(rows.get("scope-excluded.ts")).toMatchObject({
    status: "excluded",
    reason: "configured-scope",
  });
  expect(rows.get("link.js")).toMatchObject({ status: "excluded", reason: "symlink" });
  expect(rows.get("vendor/copy.js")).toMatchObject({ status: "excluded", reason: "vendored" });
  expect(rows.get("fixtures/example.ts")).toMatchObject({ status: "excluded", reason: "fixture" });
  expect(rows.get("Pulumi.dev.yaml")).toMatchObject({
    status: "excluded",
    reason: "pulumi-stack-settings-or-state",
  });
});
