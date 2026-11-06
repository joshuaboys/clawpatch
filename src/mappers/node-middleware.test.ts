import { describe, expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";
import type { FeatureRecord } from "../types.js";

async function middlewareFeatures(root: string): Promise<FeatureRecord[]> {
  const project = await detectProject(root);
  const result = await mapFeatures(root, project, []);
  return result.features.filter((feature) => feature.source === "node-request-middleware");
}

const handler = "export default function middleware() {}\n";

async function workspace(prefix: string): Promise<string> {
  const root = await fixtureRoot(prefix);
  await writeFixture(
    root,
    "package.json",
    JSON.stringify({ name: "repo", private: true, workspaces: ["apps/*"] }),
  );
  await writeFixture(
    root,
    "apps/docs/package.json",
    JSON.stringify({ name: "docs", scripts: { test: "vitest" } }),
  );
  await writeFixture(root, "apps/docs/src/index.ts", "export const a = 1;\n");
  return root;
}

describe("node request middleware", () => {
  it("maps middleware at a package root, with its manifest and deployment config", async () => {
    const root = await workspace("clawpatch-middleware-");
    await writeFixture(root, "apps/docs/middleware.ts", handler);
    await writeFixture(root, "apps/docs/vercel.json", "{}\n");

    const [feature, ...rest] = await middlewareFeatures(root);

    expect(rest).toEqual([]);
    expect(feature?.title).toBe("Request middleware apps/docs/middleware.ts");
    expect(feature?.kind).toBe("service");
    expect(feature?.ownedFiles.map((file) => file.path)).toEqual(["apps/docs/middleware.ts"]);
    expect(feature?.contextFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining(["apps/docs/package.json", "apps/docs/vercel.json"]),
    );
    expect(feature?.trustBoundaries).toEqual(
      expect.arrayContaining(["network", "user-input", "auth"]),
    );
  });

  it("maps the proxy file name and a middleware at the repository root", async () => {
    const root = await fixtureRoot("clawpatch-middleware-root-");
    await writeFixture(root, "package.json", JSON.stringify({ name: "solo" }));
    await writeFixture(root, "proxy.ts", handler);

    const features = await middlewareFeatures(root);

    expect(features.map((feature) => feature.entrypoints[0]?.path)).toEqual(["proxy.ts"]);
  });

  it("links only the middleware's own test, not every test in the package", async () => {
    const root = await workspace("clawpatch-middleware-test-");
    await writeFixture(root, "apps/docs/middleware.ts", handler);
    await writeFixture(root, "apps/docs/middleware.test.ts", "it('x', () => {});\n");
    await writeFixture(root, "apps/docs/src/index.test.ts", "it('y', () => {});\n");

    const [feature] = await middlewareFeatures(root);

    expect(feature?.tests.map((test) => test.path)).toEqual(["apps/docs/middleware.test.ts"]);
  });

  it("leaves middleware under a source root to its source group", async () => {
    const root = await workspace("clawpatch-middleware-src-");
    await writeFixture(root, "apps/docs/src/middleware.ts", handler);

    expect(await middlewareFeatures(root)).toEqual([]);
  });

  it("ignores declaration files and other root files", async () => {
    const root = await workspace("clawpatch-middleware-other-");
    await writeFixture(root, "apps/docs/middleware.d.ts", "export {};\n");
    await writeFixture(root, "apps/docs/server.ts", handler);

    expect(await middlewareFeatures(root)).toEqual([]);
  });

  it("does not requeue when nothing changed", async () => {
    const root = await workspace("clawpatch-middleware-remap-");
    await writeFixture(root, "apps/docs/middleware.ts", handler);

    const project = await detectProject(root);
    const first = await mapFeatures(root, project, []);
    const second = await mapFeatures(root, project, first.features);

    expect(second.created).toBe(0);
    expect(second.changed).toBe(0);
  });
});
