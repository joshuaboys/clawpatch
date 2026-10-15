import { describe, expect, it } from "vitest";
import { detectProject } from "../detect.js";
import { mapFeatures } from "../mapper.js";
import { fixtureRoot, writeFixture } from "../test-helpers.js";

describe("terraform mapper", () => {
  it("maps Terraform modules with templates, tests, and local module context", async () => {
    const root = await fixtureRoot("clawpatch-terraform-");
    await writeFixture(
      root,
      "modules/network/main.tf",
      [
        'resource "azurerm_virtual_network" "this" {}',
        'resource "azurerm_role_assignment" "reader" {}',
        'module "child" {',
        '  source = "./modules/child"',
        "}",
        "",
      ].join("\n"),
    );
    await writeFixture(root, "modules/network/variables.tf", 'variable "name" {}\n');
    await writeFixture(
      root,
      "modules/network/outputs.tf",
      'output "id" {\n  value     = 1\n  sensitive = true\n}\n',
    );
    await writeFixture(root, "modules/network/templates/policy.json.tftpl", "{}\n");
    await writeFixture(root, "modules/network/tests/basic.tftest.hcl", 'run "plan" {}\n');
    await writeFixture(root, "modules/network/README.md", "# network\n");
    await writeFixture(root, "modules/network/modules/child/main.tf", "locals { a = 1 }\n");
    await writeFixture(root, "modules/network/modules/child/variables.tf", 'variable "x" {}\n');
    await writeFixture(root, "modules/network/modules/child/helpers.tf", "locals { b = 2 }\n");
    await writeFixture(root, "modules/network/.terraform/modules/cached.tf", "locals {}\n");

    const project = await detectProject(root);
    const result = await mapFeatures(root, project, []);
    const network = result.features.find(
      (feature) => feature.title === "Terraform module modules/network",
    );
    const child = result.features.find(
      (feature) => feature.title === "Terraform module modules/network/modules/child",
    );

    expect(project.detected.languages).toContain("terraform");
    expect(network?.kind).toBe("infra");
    expect(network?.source).toBe("terraform-module");
    expect(network?.ownedFiles.map((file) => file.path)).toEqual([
      "modules/network/main.tf",
      "modules/network/variables.tf",
      "modules/network/outputs.tf",
      "modules/network/templates/policy.json.tftpl",
    ]);
    expect(network?.tests).toEqual([
      {
        path: "modules/network/tests/basic.tftest.hcl",
        command: "terraform -chdir=modules/network test",
      },
    ]);
    expect(network?.contextFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "modules/network/README.md",
        "modules/network/modules/child/variables.tf",
      ]),
    );
    expect(network?.contextFiles.map((file) => file.path)).not.toContain(
      "modules/network/modules/child/helpers.tf",
    );
    expect(network?.tags).toContain("provider:azurerm");
    expect(network?.trustBoundaries).toEqual(
      expect.arrayContaining(["network", "permissions", "secrets"]),
    );
    expect(child?.ownedFiles.map((file) => file.path)).toEqual([
      "modules/network/modules/child/main.tf",
      "modules/network/modules/child/variables.tf",
      "modules/network/modules/child/helpers.tf",
    ]);
    expect(
      result.features.some((feature) =>
        feature.ownedFiles.some((file) => file.path.includes(".terraform/")),
      ),
    ).toBe(false);
  });

  it("classifies root configurations and examples", async () => {
    const root = await fixtureRoot("clawpatch-terraform-roots-");
    await writeFixture(
      root,
      "apps/platform/main.tf",
      'terraform {\n  backend "azurerm" {}\n}\nmodule "net" {\n  source = "../../modules/net"\n}\n',
    );
    await writeFixture(root, "apps/platform/vars/dev.tfvars", 'name = "dev"\n');
    await writeFixture(root, "apps/platform/.tflint.hcl", "config {}\n");
    await writeFixture(root, "modules/net/main.tf", 'resource "aws_vpc" "this" {}\n');
    await writeFixture(root, "modules/net/outputs.tf", 'output "id" { value = 1 }\n');
    await writeFixture(
      root,
      "modules/net/examples/basic/main.tf",
      'module "net" {\n  source = "../.."\n}\n',
    );

    const project = await detectProject(root);
    const result = await mapFeatures(root, project, []);
    const platform = result.features.find((feature) => feature.source === "terraform-root");
    const example = result.features.find((feature) => feature.source === "terraform-example");

    expect(platform?.title).toBe("Terraform root configuration apps/platform");
    expect(platform?.contextFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "apps/platform/vars/dev.tfvars",
        "apps/platform/.tflint.hcl",
        "modules/net/outputs.tf",
      ]),
    );
    expect(platform?.tests).toEqual([]);
    expect(example?.title).toBe("Terraform example modules/net/examples/basic");
    expect(example?.contextFiles.map((file) => file.path)).toContain("modules/net/outputs.tf");
    expect(
      result.features.find((feature) => feature.title === "Terraform module modules/net")
        ?.trustBoundaries,
    ).toContain("network");
  });

  it("derives trust boundaries from azapi types and skips fixtures", async () => {
    const root = await fixtureRoot("clawpatch-terraform-azapi-");
    await writeFixture(
      root,
      "modules/hub/main.tf",
      'resource "azapi_resource" "vnet" {\n  type = "Microsoft.Network/virtualNetworks@2024-05-01"\n}\n',
    );
    await writeFixture(root, "test/fixtures/sample/main.tf", 'resource "null_resource" "x" {}\n');

    const project = await detectProject(root);
    const result = await mapFeatures(root, project, []);
    const hub = result.features.find((feature) => feature.title === "Terraform module modules/hub");

    expect(hub?.trustBoundaries).toContain("network");
    expect(hub?.tags).toContain("provider:azapi");
    expect(result.features.some((feature) => feature.title.includes("fixtures"))).toBe(false);
  });

  it("does nothing without Terraform sources", async () => {
    const root = await fixtureRoot("clawpatch-terraform-none-");
    await writeFixture(root, "vars/dev.tfvars", 'name = "dev"\n');

    const project = await detectProject(root);
    const result = await mapFeatures(root, project, []);

    expect(project.detected.languages).not.toContain("terraform");
    expect(result.features.filter((feature) => feature.source.startsWith("terraform"))).toEqual([]);
  });
});
