import { describe, expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";
import type { FeatureRecord } from "../types.js";

async function regoFeatures(root: string): Promise<Map<string, FeatureRecord>> {
  const project = await detectProject(root);
  const result = await mapFeatures(root, project, []);
  return new Map(
    result.features
      .filter((feature) => feature.source.startsWith("rego-"))
      .map((feature) => [feature.entrypoints[0]?.path ?? "", feature]),
  );
}

function contextPaths(feature: FeatureRecord | undefined): string[] {
  return feature?.contextFiles.map((file) => file.path) ?? [];
}

const policy = (name: string, body = ""): string =>
  `package app.${name}\n\nimport rego.v1\n\n${body}\n`;

describe("rego mapper", () => {
  it("maps a policy to its own feature and links its sibling test", async () => {
    const root = await fixtureRoot("clawpatch-rego-basic-");
    await writeFixture(root, "policies/scope.rego", policy("scope", "warning contains 1 if true"));
    await writeFixture(
      root,
      "policies/scope_test.rego",
      "package app.scope_test\n\nimport data.app.scope\n",
    );

    const features = await regoFeatures(root);
    const scope = features.get("policies/scope.rego");

    expect([...features.keys()]).toEqual(["policies/scope.rego"]);
    expect(scope?.title).toBe("Rego policy policies/scope.rego");
    expect(scope?.kind).toBe("library");
    expect(scope?.source).toBe("rego-policy");
    expect(scope?.ownedFiles.map((file) => file.path)).toEqual(["policies/scope.rego"]);
    expect(scope?.tests).toEqual([
      { path: "policies/scope_test.rego", command: "opa test policies" },
    ]);
    expect(scope?.tags).toEqual(expect.arrayContaining(["rego", "policy"]));
    expect(scope?.summary).toContain("app.scope");
    expect(scope?.summary).toContain("warning");
  });

  it("links a differently named test through the package it imports", async () => {
    const root = await fixtureRoot("clawpatch-rego-import-test-");
    await writeFixture(root, "policies/scope.rego", policy("scope"));
    await writeFixture(
      root,
      "policies/checks_test.rego",
      "package app.checks_test\n\nimport data.app.scope\n",
    );

    const features = await regoFeatures(root);

    expect(features.get("policies/scope.rego")?.tests.map((test) => test.path)).toEqual([
      "policies/checks_test.rego",
    ]);
  });

  it("gives a test with no matching policy its own feature", async () => {
    const root = await fixtureRoot("clawpatch-rego-orphan-");
    await writeFixture(root, "policies/orphan_test.rego", "package app.orphan_test\n");

    const features = await regoFeatures(root);
    const orphan = features.get("policies/orphan_test.rego");

    expect(orphan?.source).toBe("rego-test");
    expect(orphan?.kind).toBe("test-suite");
    expect(orphan?.title).toBe("Rego test policies/orphan_test.rego");
  });

  it("maps a pack manifest and gives it to each of its policies", async () => {
    const root = await fixtureRoot("clawpatch-rego-pack-");
    await writeFixture(
      root,
      "packs/base/pack.yaml",
      "id: base\nname: Base Guardrails\npolicies:\n  - path: policies/scope.rego\n",
    );
    await writeFixture(root, "packs/base/policies/scope.rego", policy("scope"));
    await writeFixture(root, "packs/base/policies/paths.rego", policy("paths"));
    await writeFixture(root, "packs/base/policies/paths_test.rego", "package app.paths_test\n");

    const features = await regoFeatures(root);
    const pack = features.get("packs/base/pack.yaml");

    expect(pack?.source).toBe("rego-pack");
    expect(pack?.kind).toBe("config");
    expect(pack?.title).toBe("Policy pack base");
    expect(contextPaths(pack)).toEqual([
      "packs/base/policies/paths.rego",
      "packs/base/policies/scope.rego",
    ]);
    expect(contextPaths(features.get("packs/base/policies/scope.rego"))).toContain(
      "packs/base/pack.yaml",
    );
  });

  it("recognises an OPA bundle manifest and ignores unrelated pack files", async () => {
    const root = await fixtureRoot("clawpatch-rego-bundle-");
    await writeFixture(root, "bundle/.manifest", '{"roots":["app"]}\n');
    await writeFixture(root, "bundle/scope.rego", policy("scope"));
    await writeFixture(root, "other/pack.yaml", "name: not a policy pack\n");
    await writeFixture(root, "other/scope.rego", policy("other"));

    const features = await regoFeatures(root);

    expect(features.get("bundle/.manifest")?.title).toBe("Policy pack bundle");
    expect(contextPaths(features.get("bundle/scope.rego"))).toContain("bundle/.manifest");
    expect(features.has("other/pack.yaml")).toBe(false);
    expect(contextPaths(features.get("other/scope.rego"))).toEqual([]);
  });

  it("gives a policy the local packages it imports, and sibling inputs and data", async () => {
    const root = await fixtureRoot("clawpatch-rego-context-");
    await writeFixture(root, "policies/lib/util.rego", policy("lib.util"));
    await writeFixture(
      root,
      "policies/scope.rego",
      "package app.scope\n\nimport rego.v1\n\nimport data.app.lib.util\nimport data.missing.pkg\n",
    );
    await writeFixture(root, "policies/scope.input.json", "{}\n");
    await writeFixture(root, "policies/data.yaml", "a: 1\n");
    await writeFixture(root, "policies/scopes.json", "{}\n");

    const features = await regoFeatures(root);

    expect(contextPaths(features.get("policies/scope.rego"))).toEqual([
      "policies/data.yaml",
      "policies/scope.input.json",
      "policies/lib/util.rego",
    ]);
  });

  it("gives a policy the code that embeds it, but not tests that name it", async () => {
    const root = await fixtureRoot("clawpatch-rego-embed-");
    await writeFixture(root, "src/policies/scope.rego", policy("scope"));
    await writeFixture(
      root,
      "src/install.rs",
      'const SCOPE: &str = include_str!("policies/scope.rego");\n',
    );
    await writeFixture(root, "src/install_test.rs", 'const A: &str = "scope.rego";\n');
    await writeFixture(root, "tests/install.rs", 'const A: &str = "scope.rego";\n');
    await writeFixture(root, "src/other.rs", "const A: u8 = 1;\n");

    const features = await regoFeatures(root);

    expect(contextPaths(features.get("src/policies/scope.rego"))).toEqual(["src/install.rs"]);
  });

  it("ignores fixtures and vendored policies", async () => {
    const root = await fixtureRoot("clawpatch-rego-ignored-");
    await writeFixture(root, "benches/fixtures/scope.rego", policy("a"));
    await writeFixture(root, "vendor/lib/scope.rego", policy("b"));
    await writeFixture(root, ".claude/skills/scope.rego", policy("c"));
    await writeFixture(root, "node_modules/pkg/scope.rego", policy("d"));

    expect((await regoFeatures(root)).size).toBe(0);
  });

  it("derives trust boundaries from the policy, not its comments", async () => {
    const root = await fixtureRoot("clawpatch-rego-boundaries-");
    await writeFixture(root, "p/net.rego", policy("net", 'r := http.send({"url": "x"})'));
    await writeFixture(root, "p/auth.rego", policy("auth", "r := io.jwt.decode(input.token)"));
    await writeFixture(root, "p/secret.rego", policy("secret", 'r if contains(input.p, "secret")'));
    await writeFixture(root, "p/plain.rego", policy("plain", "# http.send secret jwt\nr := 1"));

    const features = await regoFeatures(root);

    expect(features.get("p/net.rego")?.trustBoundaries).toEqual(
      expect.arrayContaining(["permissions", "network", "external-api"]),
    );
    expect(features.get("p/auth.rego")?.trustBoundaries).toEqual(
      expect.arrayContaining(["permissions", "auth", "user-input"]),
    );
    expect(features.get("p/secret.rego")?.trustBoundaries).toContain("secrets");
    expect(features.get("p/plain.rego")?.trustBoundaries).toEqual(["permissions"]);
  });

  it("uses a runnable test command for a policy at the repository root", async () => {
    const root = await fixtureRoot("clawpatch-rego-root-");
    await writeFixture(root, "scope.rego", policy("scope"));
    await writeFixture(root, "scope_test.rego", "package app.scope_test\n");

    const features = await regoFeatures(root);

    expect(features.get("scope.rego")?.tests).toEqual([
      { path: "scope_test.rego", command: "opa test ." },
    ]);
  });

  it("does not requeue a reviewed policy when nothing changed", async () => {
    const root = await fixtureRoot("clawpatch-rego-remap-");
    await writeFixture(root, "policies/pack.yaml", "id: a\npolicies: []\n");
    await writeFixture(root, "policies/scope.rego", policy("scope"));

    const project = await detectProject(root);
    const first = await mapFeatures(root, project, []);
    const second = await mapFeatures(root, project, first.features);

    expect(second.created).toBe(0);
    expect(second.changed).toBe(0);
  });
});
