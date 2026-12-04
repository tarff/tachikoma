import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The copy of superpowers that ships with Tachikoma (skills/superpowers), checked against its MANIFEST.json: the tag's
// 15 skill folders and its LICENSE, unchanged. scripts/update-superpowers.mjs writes both.
const ROOT = fileURLToPath(new URL("../../skills/superpowers/", import.meta.url));
const MANIFEST = path.join(ROOT, "MANIFEST.json");

interface Manifest {
  tag: string;
  commit: string;
  files: { path: string; sha256: string; executable: boolean }[];
  addedByTachikoma: string[];
}
const readManifest = () => JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;

// Every file under the copy, as a path from its root with forward slashes.
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"));

describe("the superpowers copy", () => {
  it("has a manifest", () => {
    expect(existsSync(MANIFEST)).toBe(true);
  });

  it("has exactly 15 skill folders, each with a SKILL.md", () => {
    const folders = existsSync(ROOT) ? readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory()) : [];
    expect(folders).toHaveLength(15);
    for (const f of folders) expect(existsSync(path.join(ROOT, f.name, "SKILL.md")), f.name).toBe(true);
  });

  it("has the LICENSE", () => {
    expect(existsSync(path.join(ROOT, "LICENSE"))).toBe(true);
  });

  it("has every listed file with the SHA-256 the manifest gives", () => {
    const { files } = readManifest();
    for (const f of files) {
      const hash = createHash("sha256").update(readFileSync(path.join(ROOT, f.path))).digest("hex");
      expect(hash, f.path).toBe(f.sha256);
    }
  });

  // Tachikoma's tool map beside the other harnesses' (release 10 plan, steps 19 and 20; Q26), and nothing else.
  it("lists exactly one file added by Tachikoma, its tool map, which is there", () => {
    const { addedByTachikoma } = readManifest();
    expect(addedByTachikoma).toEqual(["using-superpowers/references/tachikoma-tools.md"]);
    expect(existsSync(path.join(ROOT, addedByTachikoma[0]!))).toBe(true);
  });

  it("has no file the manifest does not list", () => {
    const { files, addedByTachikoma } = readManifest();
    const listed = new Set(["MANIFEST.json", ...files.map((f) => f.path), ...addedByTachikoma]);
    expect(filesUnder(ROOT).filter((p) => !listed.has(p))).toEqual([]);
  });
});
