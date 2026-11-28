import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import type { FeatureSeed } from "./types.js";

const scriptExtension = /\.[cm]?[jt]sx?$/u;
const maxDeclarationBytes = 256_000;

export const declaredEntrySources = new Set(["html-script-entry", "oxlint-plugin-entry"]);

export async function declaredEntrySeeds(root: string, files: string[]): Promise<FeatureSeed[]> {
  const inventory = new Set(files);
  const seeds = new Map<string, FeatureSeed>();
  for (const file of files) {
    const name = posix.basename(file);
    if (name !== "index.html" && name !== ".oxlintrc.json" && name !== "oxlint.json") {
      continue;
    }
    const contents = await readDeclaration(root, file);
    const html = name === "index.html";
    const entries = html ? htmlScriptPaths(contents) : oxlintPluginPaths(contents);
    for (const entry of entries) {
      const path = resolveEntry(file, entry, html, inventory);
      if (path === undefined) continue;
      const source = html ? "html-script-entry" : "oxlint-plugin-entry";
      const key = `${source}:${path}`;
      const ref = {
        path: file,
        reason: html ? "declaring HTML document" : "declaring Oxlint config",
      };
      const existing = seeds.get(key);
      if (existing !== undefined) {
        if (!existing.contextFiles?.some((item) => item.path === file))
          existing.contextFiles?.push(ref);
        continue;
      }
      const label = html ? "Browser script" : "Oxlint plugin";
      seeds.set(key, {
        title: `${label} ${path}`,
        summary: `${label} explicitly declared by ${file}.`,
        kind: html ? "ui-flow" : "config",
        source,
        confidence: "high",
        entryPath: path,
        symbol: null,
        route: null,
        command: null,
        contextFiles: [ref],
        tags: html ? ["browser", "script"] : ["lint", "plugin"],
        trustBoundaries: html ? ["user-input"] : ["process-exec"],
        skipNearbyTests: true,
      });
    }
  }
  return [...seeds.values()];
}

async function readDeclaration(root: string, file: string): Promise<string> {
  const path = join(root, file);
  const info = await stat(path).catch(() => null);
  return info !== null && info.size <= maxDeclarationBytes
    ? readFile(path, "utf8").catch(() => "")
    : "";
}

function htmlScriptPaths(contents: string): string[] {
  const paths: string[] = [];
  const html = contents.replace(/<!--[\s\S]*?(?:-->|$)/gu, "");
  for (const script of html.matchAll(
    /<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>[\s\S]*?<\/script\s*>/giu,
  )) {
    const attributes = script[1] ?? "";
    for (const attribute of attributes.matchAll(
      /\s+([^\s=/'"<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu,
    )) {
      if (attribute[1]?.toLowerCase() === "src") {
        const value = attribute[2] ?? attribute[3] ?? attribute[4];
        if (value !== undefined) paths.push(value);
        break;
      }
    }
  }
  return paths;
}

function oxlintPluginPaths(contents: string): string[] {
  try {
    const config = JSON.parse(contents) as { jsPlugins?: unknown; overrides?: unknown } | null;
    const overrides: unknown[] = Array.isArray(config?.overrides) ? config.overrides : [];
    return [
      config?.jsPlugins,
      ...overrides.map((override) =>
        typeof override === "object" && override !== null && "jsPlugins" in override
          ? override.jsPlugins
          : undefined,
      ),
    ].flatMap((plugins) =>
      Array.isArray(plugins)
        ? plugins.filter(
            (plugin): plugin is string => typeof plugin === "string" && plugin.startsWith("./"),
          )
        : [],
    );
  } catch {
    return [];
  }
}

function resolveEntry(
  file: string,
  raw: string,
  html: boolean,
  inventory: Set<string>,
): string | undefined {
  const entry = html ? (raw.split(/[?#]/u, 1)[0]?.trim() ?? "") : raw;
  if (
    !scriptExtension.test(entry) ||
    /[:\\%\p{Cc}]/u.test(entry) ||
    entry.startsWith("//") ||
    entry.split("/").includes("..")
  ) {
    return undefined;
  }
  const base = posix.dirname(file);
  const local = entry.replace(/^\//u, "");
  const candidates =
    html && entry.startsWith("/")
      ? [posix.join(base, "public", local), posix.join(base, local)]
      : [posix.join(base, local)];
  return candidates.find((path) => inventory.has(path));
}
