import { expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";

it("owns local browser and Oxlint entrypoints only where an existing mapper has no owner", async () => {
  const root = await fixtureRoot("clawpatch-declared-entry-");
  const files = {
    "package.json": '{"name":"repo","workspaces":["apps/*"]}',
    "apps/site/package.json": '{"name":"site"}',
    "apps/site/index.html": [
      '<script type="module" src="/src/main.ts"></script>',
      '<script defer src="/boot.js?v=1"></script>',
      '<SCRIPT SRC="./local.js"></SCRIPT>',
      '<script data-src="./decoy.js"></script>',
      '<!-- <script src="./decoy.js"></script> -->',
      '<script src="../other.js"></script>',
      '<script src="//example.invalid/x.js"></script>',
    ].join("\n"),
    "apps/site/src/main.ts": "export {};",
    "apps/site/public/boot.js": "export {};",
    "apps/site/local.js": "export {};",
    "apps/site/decoy.js": "export {};",
    "apps/other.js": "export {};",
    ".oxlintrc.json": JSON.stringify({
      jsPlugins: ["external-plugin"],
      overrides: [{ jsPlugins: ["./plugin/index.js"] }],
    }),
    "plugin/index.js": "export default {};",
    ".github/winget/installer.yaml": "PackageIdentifier: example\n",
    "api-specs/foundation-openapi.yaml": "openapi: 3.1.0\n",
    "fixtures/openapi.yaml": "openapi: 3.1.0\n",
  };
  for (const [path, value] of Object.entries(files)) await writeFixture(root, path, value);
  const project = await detectProject(root);
  const { features } = await mapFeatures(root, project, []);
  const sources = new Set([
    "html-script-entry",
    "oxlint-plugin-entry",
    "winget-manifest",
    "openapi-contract",
  ]);
  const mapped = new Map(
    features
      .filter(({ source }) => sources.has(source))
      .map((feature) => [feature.entrypoints[0]?.path, feature.source]),
  );
  expect(mapped).toEqual(
    new Map([
      ["apps/site/local.js", "html-script-entry"],
      ["apps/site/public/boot.js", "html-script-entry"],
      ["plugin/index.js", "oxlint-plugin-entry"],
      [".github/winget/installer.yaml", "winget-manifest"],
      ["api-specs/foundation-openapi.yaml", "openapi-contract"],
    ]),
  );
  expect(
    features.filter((feature) =>
      feature.ownedFiles.some(({ path }) => path === "apps/site/src/main.ts"),
    ),
  ).toHaveLength(1);
});
