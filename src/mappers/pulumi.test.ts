import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";
import { pulumiSeeds } from "./pulumi.js";

const program = "export const endpoint = 'example';\n";
const manifest = (name: string): string => `name: ${name}\nruntime: nodejs\n`;

describe("Pulumi mapping", () => {
  it("maps projects in a shared Node package without crossing nested project boundaries", async () => {
    const root = await fixtureRoot("clawpatch-pulumi-");
    await writeFixture(root, "infra/package.json", '{"name":"infra","main":"deploy.ts"}');
    await writeFixture(root, "infra/Pulumi.yaml", manifest("shared"));
    await writeFixture(root, "infra/deploy.ts", program);
    await writeFixture(root, "infra/network.ts", program);
    await writeFixture(root, "infra/Pulumi.prod.yaml", "config: {}\n");
    await writeFixture(root, "infra/.pulumi/program.ts", program);
    await writeFixture(
      root,
      "infra/docs/Pulumi.yaml",
      'name: docs\nmain: "program" # local program directory\nruntime:\n  name: nodejs\n  options:\n    typescript: true\n',
    );
    await writeFixture(root, "infra/docs/program/index.ts", program);
    await writeFixture(root, "infra/docs/program/worker.ts", program);
    await writeFixture(root, "infra/docs/program/worker.test.ts", program);
    await writeFixture(root, "infra/docs/other.ts", program);
    await writeFixture(root, "infra/another/Pulumi.yaml", "name: another\nruntime: python\n");
    await writeFixture(root, "infra/another/unrelated.ts", program);

    const project = await detectProject(root);
    const first = await mapFeatures(root, project, []);
    const features = first.features.filter((feature) => feature.source === "pulumi-project");
    expect(features).toHaveLength(2);
    const shared = features.find((feature) => feature.title === "Pulumi project shared");
    const docs = features.find((feature) => feature.title === "Pulumi project docs");
    expect(shared?.entrypoints[0]?.path).toBe("infra/deploy.ts");
    expect(shared?.ownedFiles.map((file) => file.path)).toEqual([
      "infra/Pulumi.yaml",
      "infra/deploy.ts",
      "infra/network.ts",
    ]);
    expect(shared?.contextFiles.map((file) => file.path)).toEqual(["infra/package.json"]);
    expect(docs?.entrypoints[0]?.path).toBe("infra/docs/program/index.ts");
    expect(docs?.ownedFiles.map((file) => file.path)).toEqual([
      "infra/docs/Pulumi.yaml",
      "infra/docs/program/index.ts",
      "infra/docs/program/worker.ts",
    ]);
    expect((await mapFeatures(root, project, first.features)).changed).toBe(0);
  });

  it("prefers the declared main over package metadata and supports the root default", async () => {
    const root = await fixtureRoot("clawpatch-pulumi-");
    await writeFixture(root, "Pulumi.yml", manifest("root"));
    await writeFixture(root, "index.ts", program);
    await writeFixture(root, "child/Pulumi.yaml", `${manifest("child")}main: start.ts\n`);
    await writeFixture(root, "child/package.json", '{"main":"index.js"}');
    await writeFixture(root, "child/index.js", program);
    await writeFixture(root, "child/start.ts", program);

    const features = await pulumiSeeds(root);
    expect(features.map((feature) => feature.entryPath)).toEqual(["index.ts", "child/start.ts"]);
  });

  it("keeps invalid and symlink entrypoints unresolved and ignores stack-only directories", async () => {
    const root = await fixtureRoot("clawpatch-pulumi-");
    await writeFixture(root, "outside.ts", program);
    await writeFixture(root, "escape/Pulumi.yaml", `${manifest("escape")}main: ../outside.ts\n`);
    await writeFixture(root, "escape/index.ts", program);
    await writeFixture(root, "linked/Pulumi.yaml", `${manifest("linked")}main: link.ts\n`);
    await symlink(join(root, "outside.ts"), join(root, "linked", "link.ts"), "file");
    await writeFixture(root, "stacks/Pulumi.dev.yaml", "config: {}\n");
    await writeFixture(root, "fixtures/Pulumi.yaml", manifest("fixture"));

    const features = await pulumiSeeds(root);
    expect(features.map((feature) => feature.entryPath)).toEqual([
      "escape/Pulumi.yaml",
      "linked/Pulumi.yaml",
    ]);
    for (const feature of features) {
      expect(feature.ownedFiles?.map((file) => file.path)).toEqual([feature.entryPath]);
      expect(feature.command).toBeNull();
    }
  });
});
