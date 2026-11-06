import { describe, expect, it } from "vitest";
import { fixtureRoot, writeFixture } from "../test-helpers.js";
import { rustSeeds } from "./rust.js";

const manifest = (name: string, extra = ""): string =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\n${extra}`;

async function workspaceRoot(prefix: string, members: string[]): Promise<string> {
  const root = await fixtureRoot(prefix);
  const list = members.map((member) => `"${member}"`).join(", ");
  await writeFixture(root, "Cargo.toml", `[workspace]\nmembers = [${list}]\n`);
  return root;
}

describe("rust build scripts", () => {
  it("maps a member's build script with its manifest as context", async () => {
    const root = await workspaceRoot("clawpatch-rust-build-", ["crates/app"]);
    await writeFixture(root, "crates/app/Cargo.toml", manifest("app"));
    await writeFixture(root, "crates/app/src/lib.rs", "");
    await writeFixture(root, "crates/app/build.rs", 'fn main() { println!("x"); }\n');

    const seeds = await rustSeeds(root);
    const script = seeds.find((seed) => seed.source === "rust-build-script");

    expect(script?.title).toBe("Rust build script app");
    expect(script?.kind).toBe("release");
    expect(script?.entryPath).toBe("crates/app/build.rs");
    expect(script?.ownedFiles?.map((file) => file.path)).toEqual(["crates/app/build.rs"]);
    expect(script?.contextFiles?.map((file) => file.path)).toEqual(["crates/app/Cargo.toml"]);
    expect(script?.trustBoundaries).toEqual(expect.arrayContaining(["filesystem", "process-exec"]));
  });

  it("maps the root package's build script", async () => {
    const root = await fixtureRoot("clawpatch-rust-build-root-");
    await writeFixture(root, "Cargo.toml", manifest("solo"));
    await writeFixture(root, "src/lib.rs", "");
    await writeFixture(root, "build.rs", "fn main() { compile(); }\n");

    const seeds = await rustSeeds(root);

    expect(
      seeds.filter((seed) => seed.source === "rust-build-script").map((seed) => seed.entryPath),
    ).toEqual(["build.rs"]);
  });

  it("owns the support modules a build script pulls in", async () => {
    const root = await workspaceRoot("clawpatch-rust-build-support-", ["crates/app"]);
    await writeFixture(root, "crates/app/Cargo.toml", manifest("app"));
    await writeFixture(root, "crates/app/src/lib.rs", "");
    await writeFixture(
      root,
      "crates/app/build.rs",
      [
        '#[path = "build_support/gate.rs"]',
        "mod gate;",
        "mod sibling;",
        "mod nested;",
        '#[path = "build_support/missing.rs"]',
        "mod missing;",
        "// mod commented;",
        "fn main() { gate::run(); }",
        "",
      ].join("\n"),
    );
    await writeFixture(root, "crates/app/build_support/gate.rs", "pub fn run() {}\n");
    await writeFixture(root, "crates/app/sibling.rs", "");
    await writeFixture(root, "crates/app/nested/mod.rs", "");
    await writeFixture(root, "crates/app/commented.rs", "");

    const seeds = await rustSeeds(root);
    const script = seeds.find((seed) => seed.source === "rust-build-script");

    expect(script?.ownedFiles?.map((file) => file.path)).toEqual([
      "crates/app/build.rs",
      "crates/app/build_support/gate.rs",
      "crates/app/sibling.rs",
      "crates/app/nested/mod.rs",
    ]);
  });

  it("honours a custom build path and build = false", async () => {
    const root = await workspaceRoot("clawpatch-rust-build-custom-", ["crates/a", "crates/b"]);
    await writeFixture(root, "crates/a/Cargo.toml", manifest("a", 'build = "tools/gen.rs"\n'));
    await writeFixture(root, "crates/a/src/lib.rs", "");
    await writeFixture(root, "crates/a/tools/gen.rs", "fn main() { generate(); }\n");
    await writeFixture(root, "crates/a/build.rs", "fn main() { ignored(); }\n");
    await writeFixture(root, "crates/b/Cargo.toml", manifest("b", "build = false\n"));
    await writeFixture(root, "crates/b/src/lib.rs", "");
    await writeFixture(root, "crates/b/build.rs", "fn main() { ignored(); }\n");

    const seeds = await rustSeeds(root);

    expect(
      seeds.filter((seed) => seed.source === "rust-build-script").map((seed) => seed.entryPath),
    ).toEqual(["crates/a/tools/gen.rs"]);
  });

  it("skips an empty build script, which runs nothing", async () => {
    const root = await workspaceRoot("clawpatch-rust-build-empty-", ["crates/hack"]);
    await writeFixture(root, "crates/hack/Cargo.toml", manifest("hack"));
    await writeFixture(root, "crates/hack/src/lib.rs", "");
    await writeFixture(root, "crates/hack/build.rs", "// Required by hakari.\nfn main() {}\n");

    const seeds = await rustSeeds(root);

    expect(seeds.some((seed) => seed.source === "rust-build-script")).toBe(false);
  });
});

async function implicitFixture(prefix: string): Promise<string> {
  const root = await workspaceRoot(prefix, ["crates/app"]);
  await writeFixture(
    root,
    "crates/app/Cargo.toml",
    manifest("app", '\n[dependencies]\nmodel = { path = "../model", package = "my-model" }\n'),
  );
  await writeFixture(root, "crates/app/src/lib.rs", "");
  return root;
}

describe("rust implicit workspace members", () => {
  it("maps a path dependency inside the workspace, as cargo treats it as a member", async () => {
    const root = await implicitFixture("clawpatch-rust-implicit-");
    await writeFixture(root, "crates/model/Cargo.toml", manifest("my-model"));
    await writeFixture(root, "crates/model/src/lib.rs", "");

    const seeds = await rustSeeds(root);
    const library = seeds.find((seed) => seed.entryPath === "crates/model/src/lib.rs");

    expect(library?.source).toBe("rust-library");
    expect(library?.testCommand).toBe("cargo test --workspace");
  });

  it("follows path dependencies transitively and in every dependency table", async () => {
    const root = await implicitFixture("clawpatch-rust-implicit-deep-");
    await writeFixture(
      root,
      "crates/model/Cargo.toml",
      manifest(
        "my-model",
        [
          "",
          "[dev-dependencies]",
          'testkit = { path = "../testkit" }',
          "[target.'cfg(unix)'.build-dependencies]",
          'unixy = { path = "../unixy" }',
          "[dependencies.tabled]",
          'path = "../tabled"',
          "",
        ].join("\n"),
      ),
    );
    await writeFixture(root, "crates/model/src/lib.rs", "");
    for (const name of ["testkit", "unixy", "tabled"]) {
      await writeFixture(root, `crates/${name}/Cargo.toml`, manifest(name));
      await writeFixture(root, `crates/${name}/src/lib.rs`, "");
    }

    const seeds = await rustSeeds(root);

    expect(
      seeds.filter((seed) => seed.source === "rust-library").map((seed) => seed.entryPath),
    ).toEqual([
      "crates/app/src/lib.rs",
      "crates/model/src/lib.rs",
      "crates/tabled/src/lib.rs",
      "crates/testkit/src/lib.rs",
      "crates/unixy/src/lib.rs",
    ]);
  });

  it("ignores path dependencies outside the workspace, excluded, or vendored", async () => {
    const root = await fixtureRoot("clawpatch-rust-implicit-ignored-");
    await writeFixture(
      root,
      "Cargo.toml",
      '[workspace]\nmembers = ["crates/app"]\nexclude = ["crates/skipped"]\n',
    );
    await writeFixture(
      root,
      "crates/app/Cargo.toml",
      manifest(
        "app",
        [
          "",
          "[dependencies]",
          'outside = { path = "../../../outside" }',
          'skipped = { path = "../skipped" }',
          'vendored = { path = "../../vendor/vendored" }',
          'gone = { path = "../gone" }',
          "",
        ].join("\n"),
      ),
    );
    await writeFixture(root, "crates/app/src/lib.rs", "");
    await writeFixture(root, "crates/skipped/Cargo.toml", manifest("skipped"));
    await writeFixture(root, "crates/skipped/src/lib.rs", "");
    await writeFixture(root, "vendor/vendored/Cargo.toml", manifest("vendored"));
    await writeFixture(root, "vendor/vendored/src/lib.rs", "");

    const seeds = await rustSeeds(root);

    expect(
      seeds.filter((seed) => seed.source === "rust-library").map((seed) => seed.entryPath),
    ).toEqual(["crates/app/src/lib.rs"]);
  });

  it("does not follow path dependencies when the root has no workspace", async () => {
    const root = await fixtureRoot("clawpatch-rust-implicit-none-");
    await writeFixture(
      root,
      "Cargo.toml",
      manifest("solo", '\n[dependencies]\nhelper = { path = "libs/helper" }\n'),
    );
    await writeFixture(root, "src/lib.rs", "");
    await writeFixture(root, "libs/helper/Cargo.toml", manifest("helper"));
    await writeFixture(root, "libs/helper/src/lib.rs", "");

    const seeds = await rustSeeds(root);

    expect(seeds.some((seed) => seed.entryPath === "libs/helper/src/lib.rs")).toBe(false);
  });
});
