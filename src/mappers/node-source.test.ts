import { expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";

it("owns email components and Worker sources under a workspace package", async () => {
  const root = await fixtureRoot("clawpatch-node-source-roots-");
  await writeFixture(root, "package.json", '{"name":"repo","workspaces":["apps/*"]}');
  await writeFixture(root, "apps/web/package.json", '{"name":"web","scripts":{"test":"vitest"}}');
  await writeFixture(root, "apps/web/src/index.ts", "export {};\n");
  await writeFixture(root, "apps/web/emails/invite.tsx", "export const Invite = () => null;\n");
  await writeFixture(root, "apps/web/emails/__tests__/invite.test.tsx", "export {};\n");
  await writeFixture(root, "apps/web/worker/worker.js", "export default {};\n");
  await writeFixture(root, "apps/web/workers/jobs.ts", "export default {};\n");
  await writeFixture(root, "apps/web/workers/dist/generated.ts", "export {};\n");
  await writeFixture(root, "apps/web/sidebars/user-guide.ts", "export {};\n");
  await writeFixture(root, "apps/web/rules/imports.js", "export default {};\n");
  await writeFixture(root, "apps/web/rules/fixtures/sample.js", "export {};\n");

  const project = await detectProject(root);
  const { features } = await mapFeatures(root, project, []);
  const groups = features.filter((feature) => feature.source === "node-source-group");
  const owned = groups.flatMap((group) => group.ownedFiles.map(({ path }) => path));
  expect(owned.toSorted()).toEqual([
    "apps/web/emails/invite.tsx",
    "apps/web/rules/imports.js",
    "apps/web/sidebars/user-guide.ts",
    "apps/web/src/index.ts",
    "apps/web/worker/worker.js",
    "apps/web/workers/jobs.ts",
  ]);
  const emails = groups.find((group) => group.title === "Node source apps/web/emails");
  expect(emails?.tests.map(({ path }) => path)).toEqual([
    "apps/web/emails/__tests__/invite.test.tsx",
  ]);
});
