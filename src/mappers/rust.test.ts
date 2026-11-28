import { describe, expect, it } from "vitest";
import { rustSeeds } from "./rust.js";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { writeFixture } from "../test-helpers.js";

async function createTempDir() {
  return await mkdtemp(join(tmpdir(), "clawpatch-rust-test-"));
}

describe("Rust Mapper", () => {
  it("maps bounded benchmark and example source groups for root and workspace crates", async () => {
    const root = await createTempDir();
    await writeFixture(
      root,
      "Cargo.toml",
      '[package]\nname = "root"\n[workspace]\nmembers = ["crates/member"]\n',
    );
    await writeFixture(root, "src/lib.rs", "pub fn root() {}\n");
    await writeFixture(root, "benches/support/helpers.rs", "pub fn helper() {}\n");
    await writeFixture(root, "benches/fixtures/sample.rs", "fn main() {}\n");
    await writeFixture(root, "examples/show/main.rs", "fn main() {}\n");
    await writeFixture(root, "examples/show/view.rs", "pub fn view() {}\n");
    await writeFixture(root, "crates/member/Cargo.toml", '[package]\nname = "member"\n');
    await writeFixture(root, "crates/member/src/lib.rs", "pub fn member() {}\n");
    const memberBenchFiles = Array.from(
      { length: 13 },
      (_, index) => `crates/member/benches/group/sample${index}.rs`,
    );
    for (const path of memberBenchFiles) await writeFixture(root, path, "fn main() {}\n");

    const seeds = await rustSeeds(root);
    const benches = seeds.filter((seed) => seed.source === "rust-benchmark-group");
    const examples = seeds.filter((seed) => seed.source === "rust-example-group");
    expect(
      benches.flatMap((seed) => seed.ownedFiles?.map(({ path }) => path) ?? []).toSorted(),
    ).toEqual(["benches/support/helpers.rs", ...memberBenchFiles].toSorted());
    expect(examples.flatMap((seed) => seed.ownedFiles?.map(({ path }) => path) ?? [])).toEqual([
      "examples/show/main.rs",
      "examples/show/view.rs",
    ]);
    for (const seed of [...benches, ...examples]) {
      expect(seed.ownedFiles?.length).toBeLessThanOrEqual(12);
      expect(seed.contextFiles?.map(({ path }) => path)).toEqual([seed.entryPath]);
      expect(seed.testCommand).toBeNull();
    }
    expect(seeds.filter((seed) => seed.source === "rust-library")).toHaveLength(2);
  });

  it("populates contextFiles for a basic binary crate", async () => {
    const root = await createTempDir();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(
      join(root, "Cargo.toml"),
      `
[package]
name = "my_bin"
version = "0.1.0"
`,
    );
    await writeFile(
      join(root, "src/main.rs"),
      `
mod api;
pub mod utils;
fn main() {}
`,
    );
    await writeFile(join(root, "src/api.rs"), "fn api() {}");
    await mkdir(join(root, "src/utils"), { recursive: true });
    await writeFile(join(root, "src/utils/mod.rs"), "fn utils() {}");

    const seeds = await rustSeeds(root);
    expect(seeds).toHaveLength(2);

    const command = seeds.find((seed) => seed.source === "rust-command");
    const contextPaths = command?.contextFiles?.map((f) => f.path);
    expect(contextPaths).toEqual(["Cargo.toml", "src/api.rs", "src/utils/mod.rs"]);

    const sourceGroup = seeds.find((seed) => seed.source === "rust-source-group");
    expect(sourceGroup).toMatchObject({
      entryPath: "Cargo.toml",
      identityKey: "src",
      ownedFiles: [
        { path: "src/api.rs", reason: "source group src" },
        { path: "src/utils/mod.rs", reason: "source group src" },
      ],
    });
  });

  it("cross-links lib.rs and main.rs", async () => {
    const root = await createTempDir();
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(
      join(root, "Cargo.toml"),
      `
[package]
name = "dual_crate"
`,
    );
    await writeFile(join(root, "src/main.rs"), "fn main() {}");
    await writeFile(join(root, "src/lib.rs"), "pub fn lib() {}");

    const seeds = await rustSeeds(root);
    expect(seeds).toHaveLength(2);

    const mainSeed = seeds.find((s) => s.entryPath === "src/main.rs")!;
    const libSeed = seeds.find((s) => s.entryPath === "src/lib.rs")!;

    expect(mainSeed.contextFiles?.map((f) => f.path)).toContain("src/lib.rs");
    expect(mainSeed.contextFiles?.map((f) => f.path)).toContain("Cargo.toml");

    expect(libSeed.contextFiles?.map((f) => f.path)).toContain("src/main.rs");
    expect(libSeed.contextFiles?.map((f) => f.path)).toContain("Cargo.toml");
  });

  it("resolves modules beside a nested binary entrypoint", async () => {
    const root = await createTempDir();
    await mkdir(join(root, "src/bin/worker"), { recursive: true });
    await writeFile(join(root, "Cargo.toml"), `[package]\nname="nested_bin"`);
    await writeFile(join(root, "src/bin/worker/main.rs"), "mod protocol;");
    await writeFile(join(root, "src/bin/worker/protocol.rs"), "pub fn run() {}");

    const seeds = await rustSeeds(root);
    const worker = seeds.find((seed) => seed.entryPath === "src/bin/worker/main.rs");

    expect(worker?.contextFiles?.map((file) => file.path)).toEqual([
      "Cargo.toml",
      "src/bin/worker/protocol.rs",
    ]);
  });

  it("resolves modules from a flat binary entrypoint stem", async () => {
    const root = await createTempDir();
    await mkdir(join(root, "src/bin/audit"), { recursive: true });
    await writeFile(join(root, "Cargo.toml"), `[package]\nname="flat_bin"`);
    await writeFile(join(root, "src/bin/audit.rs"), "mod output;");
    await writeFile(join(root, "src/bin/audit/output.rs"), "pub fn write() {}");

    const seeds = await rustSeeds(root);
    const audit = seeds.find((seed) => seed.entryPath === "src/bin/audit.rs");

    expect(audit?.contextFiles?.map((file) => file.path)).toEqual([
      "Cargo.toml",
      "src/bin/audit/output.rs",
    ]);
  });

  it("resolves contextFiles for workspace members", async () => {
    const root = await createTempDir();
    await writeFile(
      join(root, "Cargo.toml"),
      `
[workspace]
members = ["crates/web", "crates/db"]
`,
    );

    await mkdir(join(root, "crates/web/src"), { recursive: true });
    await writeFile(join(root, "crates/web/Cargo.toml"), `[package]\nname="web"`);
    await writeFile(join(root, "crates/web/src/main.rs"), "mod routes;");
    await writeFile(join(root, "crates/web/src/routes.rs"), "");

    await mkdir(join(root, "crates/db/src"), { recursive: true });
    await writeFile(join(root, "crates/db/Cargo.toml"), `[package]\nname="db"`);
    await writeFile(join(root, "crates/db/src/lib.rs"), "mod models;");
    await writeFile(join(root, "crates/db/src/models.rs"), "");

    const seeds = await rustSeeds(root);
    expect(seeds).toHaveLength(4);

    const webSeed = seeds.find((seed) => seed.source === "rust-command")!;
    expect(webSeed.contextFiles?.map((f) => f.path)).toEqual([
      "crates/web/Cargo.toml",
      "crates/web/src/routes.rs",
    ]);

    const dbSeed = seeds.find((seed) => seed.source === "rust-library")!;
    expect(dbSeed.contextFiles?.map((f) => f.path)).toEqual([
      "crates/db/Cargo.toml",
      "crates/db/src/models.rs",
    ]);

    const sourceGroups = seeds.filter((seed) => seed.source === "rust-source-group");
    expect(sourceGroups).toHaveLength(2);
    expect(sourceGroups.map((seed) => seed.entryPath).toSorted()).toEqual([
      "crates/db/Cargo.toml",
      "crates/web/Cargo.toml",
    ]);
  });
});
