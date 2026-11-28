import { describe, expect, it } from "vitest";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";

const workflowTemplate = [
  "name: Governance",
  "on:",
  "  pull_request:",
  "jobs:",
  "  check:",
  "    runs-on: ubuntu-latest",
  "",
].join("\n");

async function mappedEntries(
  root: string,
): Promise<Map<string, { title: string; tags: string[] }>> {
  const project = await detectProject(root);
  const result = await mapFeatures(root, project, []);
  return new Map(
    result.features
      .filter((feature) => feature.source === "shell-workflow-heuristic")
      .map((feature) => [
        feature.entrypoints[0]?.path ?? "",
        { title: feature.title, tags: feature.tags },
      ]),
  );
}

describe("config mapper automation coverage", () => {
  it("maps maintained review policies, scanner sources, and release and harness tooling", async () => {
    const root = await fixtureRoot("clawpatch-config-review-tooling-");
    const expected = new Map([
      [".anvil.yaml", "review-policy-config"],
      [".semgrep/rules.yml", "review-policy-config"],
      [".github/codeql/config.yaml", "review-policy-config"],
      [".deepsec/deepsec.config.ts", "deepsec-tooling"],
      [".deepsec/matchers/custom.ts", "deepsec-tooling"],
      [".claude/hooks/session-start.sh", "harness-automation"],
      [".claude/workflows/check.js", "harness-automation"],
      [".claude/council/check.sh", "harness-automation"],
      ["tools/scripts/release.sh", "shell-workflow-heuristic"],
      ["tools/test-harness/smoke/run.sh", "shell-workflow-heuristic"],
      ["crates/runner/shell/runner.sh", "shell-workflow-heuristic"],
      ["crates/runner/.github/workflows/release.yml", "shell-workflow-heuristic"],
      ["apps/docs/docusaurus.config.ts", "docusaurus-config"],
    ]);
    const excluded = [
      ".deepsec/.env",
      ".deepsec/data/exports/output.js",
      ".deepsec/matchers/generated-matchers.ts",
      ".deepsec/matchers/fixtures/synthetic.ts",
      ".deepsec/matchers/custom.test.ts",
      ".claude/hooks/vendor/tool.sh",
      ".claude/skills/example/scripts/mirror.sh",
      ".agents/skills/example/scripts/mirror.sh",
      "tools/experiments/release.sh",
      "tools/scripts/fixtures/release.sh",
      "vendor/docs/docusaurus.config.ts",
    ];
    for (const path of [...expected.keys(), ...excluded]) await writeFixture(root, path, "");
    const external = await fixtureRoot("clawpatch-config-external-tooling-");
    await writeFixture(external, "hook.sh", "#!/bin/sh\n");
    await symlink(join(external, "hook.sh"), join(root, ".claude/hooks/external.sh"), "file");

    const project = await detectProject(root);
    const { features } = await mapFeatures(root, project, []);
    expect(
      new Map(features.map((feature) => [feature.entrypoints[0]?.path, feature.source])),
    ).toEqual(expected);
    expect(features.every((feature) => feature.entrypoints[0]?.command === null)).toBe(true);
    expect(features.every((feature) => feature.tests.length === 0)).toBe(true);
  });

  it("maps composite actions alongside workflows", async () => {
    const root = await fixtureRoot("clawpatch-config-actions-");
    await writeFixture(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
    await writeFixture(root, ".github/actions/publish/action.yml", "name: publish\nruns: {}\n");
    await writeFixture(root, ".github/actions/setup/action.yaml", "name: setup\nruns: {}\n");
    await writeFixture(root, ".github/actions/setup/run.sh", "#!/bin/sh\n");
    await writeFixture(root, ".github/actions/setup/README.md", "# setup\n");
    await writeFixture(root, ".github/actions/setup/inputs.yml", "unrelated: true\n");

    const entries = await mappedEntries(root);

    expect(entries.get(".github/actions/publish/action.yml")?.title).toBe(
      "GitHub action .github/actions/publish",
    );
    expect(entries.get(".github/actions/publish/action.yml")?.tags).toContain("github-action");
    expect(entries.has(".github/actions/setup/action.yaml")).toBe(true);
    expect(entries.has(".github/actions/setup/run.sh")).toBe(true);
    expect(entries.has(".github/workflows/ci.yml")).toBe(true);
    expect(entries.has(".github/actions/setup/README.md")).toBe(false);
    expect(entries.has(".github/actions/setup/inputs.yml")).toBe(false);
  });

  it("maps a repository-root action definition", async () => {
    const root = await fixtureRoot("clawpatch-config-root-action-");
    await writeFixture(root, "action.yml", "name: root\nruns: {}\n");

    const entries = await mappedEntries(root);

    expect(entries.get("action.yml")?.title).toBe("GitHub action action.yml");
  });

  it("maps installers and other scripts at the repository root", async () => {
    const root = await fixtureRoot("clawpatch-config-root-scripts-");
    await writeFixture(root, "install.sh", "#!/bin/sh\n");
    await writeFixture(root, "setup.bash", "#!/bin/bash\n");
    await writeFixture(root, "install.ps1", "Write-Host hi\n");
    await writeFixture(root, "gradlew", "#!/bin/sh\n");
    await writeFixture(root, "notes.txt", "not a script\n");

    const entries = await mappedEntries(root);

    expect([...entries.keys()].toSorted()).toEqual(["install.ps1", "install.sh", "setup.bash"]);
  });

  it("maps PowerShell scripts in automation directories only", async () => {
    const root = await fixtureRoot("clawpatch-config-powershell-");
    await writeFixture(root, "scripts/install/install.ps1", "Write-Host hi\n");
    await writeFixture(root, "scripts/install/helpers.psm1", "function Get-Thing {}\n");
    await writeFixture(root, "tools/experiments/spike.ps1", "Write-Host spike\n");

    const entries = await mappedEntries(root);

    expect(entries.get("scripts/install/install.ps1")?.tags).toContain("powershell");
    expect(entries.has("scripts/install/helpers.psm1")).toBe(true);
    expect(entries.has("tools/experiments/spike.ps1")).toBe(false);
  });

  it("maps shipped workflow templates and ignores other template YAML", async () => {
    const root = await fixtureRoot("clawpatch-config-templates-");
    await writeFixture(root, "crates/cli/src/templates/governance.yml", workflowTemplate);
    await writeFixture(root, ".github/workflow-templates/ci.yaml", workflowTemplate);
    await writeFixture(root, "crates/cli/src/templates/config.yml", "name: not a workflow\n");
    await writeFixture(root, "crates/cli/src/other/governance.yml", workflowTemplate);
    await writeFixture(root, "crates/cli/fixtures/templates/sample.yml", workflowTemplate);

    const entries = await mappedEntries(root);

    expect(entries.get("crates/cli/src/templates/governance.yml")?.title).toBe(
      "Workflow template governance.yml",
    );
    expect(entries.get("crates/cli/src/templates/governance.yml")?.tags).toContain("template");
    expect(entries.has(".github/workflow-templates/ci.yaml")).toBe(true);
    expect(entries.has("crates/cli/src/templates/config.yml")).toBe(false);
    expect(entries.has("crates/cli/src/other/governance.yml")).toBe(false);
    expect(entries.has("crates/cli/fixtures/templates/sample.yml")).toBe(false);
  });

  it("keeps existing workflow and script feature identities stable", async () => {
    const root = await fixtureRoot("clawpatch-config-stable-");
    await writeFixture(root, ".github/workflows/ci.yml", "on: push\njobs: {}\n");
    await writeFixture(root, "scripts/release.sh", "#!/bin/sh\n");

    const entries = await mappedEntries(root);

    expect(entries.get(".github/workflows/ci.yml")?.title).toBe("Shell/workflow config ci.yml");
    expect(entries.get("scripts/release.sh")?.title).toBe("Shell/workflow config release.sh");
  });

  it("maps infrastructure scripts and Wrangler configs while skipping fixtures and vendored copies", async () => {
    const root = await fixtureRoot("clawpatch-config-deployment-");
    await writeFixture(root, "infra/jobs/active-version.sh", "#!/bin/sh\n");
    await writeFixture(root, "infrastructure/scripts/deploy.ps1", "Write-Host deploy\n");
    await writeFixture(root, "infra/fixtures/example.sh", "#!/bin/sh\n");
    await writeFixture(root, "infra/vendor/install.sh", "#!/bin/sh\n");
    await writeFixture(root, "infra/team/wrangler.jsonc", '{ "name": "team" }');
    await writeFixture(root, "apps/web/wrangler.toml", 'name = "web"\n');
    await writeFixture(root, "wrangler.json", '{ "name": "root" }');
    await writeFixture(root, "vendor/tool/wrangler.toml", 'name = "vendor"\n');
    await writeFixture(root, "fixtures/wrangler.jsonc", "{}");

    const project = await detectProject(root);
    const { features } = await mapFeatures(root, project, []);
    const deployment = features.filter((feature) => feature.source === "wrangler-config");
    expect(deployment.flatMap((feature) => feature.ownedFiles.map(({ path }) => path))).toEqual([
      "apps/web/wrangler.toml",
      "infra/team/wrangler.jsonc",
      "wrangler.json",
    ]);
    for (const feature of deployment) {
      expect(feature).toMatchObject({ kind: "infra", tests: [], entrypoints: [{ command: null }] });
    }
    const automation = features.filter((feature) => feature.source === "shell-workflow-heuristic");
    expect(automation.flatMap((feature) => feature.ownedFiles.map(({ path }) => path))).toEqual([
      "infra/jobs/active-version.sh",
      "infrastructure/scripts/deploy.ps1",
    ]);
  });
});
