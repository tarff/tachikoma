import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../helpers.js";

// The script that brings in superpowers (scripts/update-superpowers.mjs), run on a small git repo the test makes, never
// on a download. It is plain JavaScript outside the type-checked folders, so it is loaded by a path the type checker
// does not follow.
interface Manifest {
  tag: string;
  commit: string;
  files: { path: string; sha256: string; executable: boolean }[];
  addedByTachikoma: string[];
}
interface Script {
  checkTag(tag: string): void;
  insideCopy(root: string, rel: string): string;
  writeCopy(clone: string, tag: string, dest: string, ops?: Ops): Manifest;
}
// The file-system calls the swap makes, which a test can replace to make one of them fail.
interface Ops {
  rename?: (from: string, to: string) => void;
  remove?: (folder: string) => void;
  warn?: (line: string) => void;
}
// A rename that fails, as a file held open on Windows makes it, when `when` matches its source.
const renameFailing = (when: (from: string) => boolean) => (from: string, to: string) => {
  if (when(from)) throw new Error(`EPERM: locked: ${from}`);
  renameSync(from, to);
};
const startsAs = (prefix: string) => (p: string) => path.basename(p).startsWith(prefix);
const SCRIPT = new URL("../../scripts/update-superpowers.mjs", import.meta.url).href;
const { checkTag, insideCopy, writeCopy } = (await import(SCRIPT)) as Script;

// A repo standing in for the tag: `skills/one/SKILL.md`, an executable `skills/one/run`, and `LICENSE`, tagged `v1`.
function upstream(): string {
  const dir = tempDir("tachi-superpowers-up-");
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  mkdirSync(path.join(dir, "skills", "one"), { recursive: true });
  writeFileSync(path.join(dir, "skills", "one", "SKILL.md"), "---\nname: one\n---\nbody\n");
  writeFileSync(path.join(dir, "skills", "one", "run"), "#!/usr/bin/env bash\necho hi\n");
  writeFileSync(path.join(dir, "LICENSE"), "licence\n");
  git("init", "-q");
  git("-c", "core.autocrlf=false", "add", ".");
  git("update-index", "--chmod=+x", "skills/one/run");
  git("-c", "user.name=Tachikoma", "-c", "user.email=tachikoma@localhost", "commit", "-q", "-m", "v1");
  git("tag", "v1");
  return dir;
}

// A copy as an earlier run left it: one upstream file and one file added by Tachikoma, both listed.
function oldCopy(added: string[]): string {
  const dest = path.join(tempDir("tachi-superpowers-dest-"), "superpowers");
  mkdirSync(path.join(dest, "old"), { recursive: true });
  writeFileSync(path.join(dest, "old", "SKILL.md"), "old\n");
  mkdirSync(path.join(dest, "one", "references"), { recursive: true });
  writeFileSync(path.join(dest, "one", "references", "ours.md"), "ours\n");
  const manifest = {
    tag: "v0", commit: "0", files: [{ path: "old/SKILL.md", sha256: "x", executable: false }], addedByTachikoma: added,
  };
  writeFileSync(path.join(dest, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dest;
}

describe("update-superpowers", () => {
  it("refuses a path that could leave the copy", () => {
    const root = tempDir("tachi-superpowers-root-");
    for (const bad of ["", "../x", "a/../../x", "a/./b", "a//b", "/x", "C:/x", "a\\b", "a/"]) {
      expect(() => insideCopy(root, bad), JSON.stringify(bad)).toThrow(/Not a path inside the copy/);
    }
    expect(insideCopy(root, "one/SKILL.md")).toBe(path.join(root, "one", "SKILL.md"));
  });

  it("refuses a tag that git could read as an option, before running git", () => {
    expect(() => checkTag("-x")).toThrow(/Not a tag name/);
    expect(() => writeCopy(
      tempDir("tachi-superpowers-none-"), "--output=x", path.join(tempDir("tachi-superpowers-d-"), "s")))
      .toThrow(/Not a tag name/);
    expect(() => checkTag("v7.0.2")).not.toThrow();
  });

  it("replaces the old copy, keeping the files added by Tachikoma", () => {
    const dest = oldCopy(["one/references/ours.md"]);
    const manifest = writeCopy(upstream(), "v1", dest);
    expect(manifest.files.map((f) => [f.path, f.executable]))
      .toEqual([["LICENSE", false], ["one/SKILL.md", false], ["one/run", true]]);
    expect(manifest.addedByTachikoma).toEqual(["one/references/ours.md"]);
    expect(existsSync(path.join(dest, "old"))).toBe(false);
    expect(readFileSync(path.join(dest, "one", "references", "ours.md"), "utf8")).toBe("ours\n");
    expect(JSON.parse(readFileSync(path.join(dest, "MANIFEST.json"), "utf8"))).toEqual(manifest);
    expect(readdirSync(path.dirname(dest))).toEqual(["superpowers"]);
  });

  // Codex's fourth final review, the user's choice: on macOS and Linux an executable upstream file is executable on
  // disk too, not only in git's index; Windows has no such bit.
  it.skipIf(process.platform === "win32")("gives an executable file its mode on disk, and no other (macOS and Linux)",
    () => {
      const dest = path.join(tempDir("tachi-superpowers-mode-"), "superpowers");
      writeCopy(upstream(), "v1", dest);
      const mode = (rel: string) => statSync(path.join(dest, rel)).mode & 0o777;
      expect([mode("one/run"), mode("one/SKILL.md") & 0o111]).toEqual([0o755, 0]);
    });

  it("leaves the old copy and its manifest as they were when it fails part-way", () => {
    const dest = oldCopy(["one/references/ours.md", "one/references/missing.md"]);
    const before = readFileSync(path.join(dest, "MANIFEST.json"), "utf8");
    expect(() => writeCopy(upstream(), "v1", dest)).toThrow(/missing\.md/);
    expect(readFileSync(path.join(dest, "MANIFEST.json"), "utf8")).toBe(before);
    expect(readFileSync(path.join(dest, "old", "SKILL.md"), "utf8")).toBe("old\n");
    expect(existsSync(path.join(dest, "LICENSE"))).toBe(false);
    expect(readdirSync(path.dirname(dest))).toEqual(["superpowers"]);
  });

  it("leaves the old copy and no folder beside it when the old copy cannot be moved aside", () => {
    const dest = oldCopy([]);
    const before = readFileSync(path.join(dest, "MANIFEST.json"), "utf8");
    expect(() => writeCopy(upstream(), "v1", dest, { rename: renameFailing((from) => from === dest) }))
      .toThrow(/locked/);
    expect(readFileSync(path.join(dest, "MANIFEST.json"), "utf8")).toBe(before);
    expect(readFileSync(path.join(dest, "old", "SKILL.md"), "utf8")).toBe("old\n");
    expect(readdirSync(path.dirname(dest))).toEqual(["superpowers"]);
  });

  it("puts the old copy back, with no folder beside it, when the new copy cannot be moved in", () => {
    const dest = oldCopy([]);
    const before = readFileSync(path.join(dest, "MANIFEST.json"), "utf8");
    expect(() => writeCopy(upstream(), "v1", dest, { rename: renameFailing(startsAs("superpowers-new-")) }))
      .toThrow(/locked/);
    expect(readFileSync(path.join(dest, "MANIFEST.json"), "utf8")).toBe(before);
    expect(readFileSync(path.join(dest, "old", "SKILL.md"), "utf8")).toBe("old\n");
    expect(readdirSync(path.dirname(dest))).toEqual(["superpowers"]);
  });

  it("keeps the new copy and names the leftover folder when the old copy cannot be removed", () => {
    const dest = oldCopy([]);
    const warnings: string[] = [];
    const remove = (folder: string) => {
      if (startsAs("superpowers-old-")(folder)) throw new Error("EPERM: locked");
      rmSync(folder, { recursive: true, force: true });
    };
    // It returns, so copyFromClone goes on to stage the new copy.
    const manifest = writeCopy(upstream(), "v1", dest, { remove, warn: (line) => warnings.push(line) });
    expect(JSON.parse(readFileSync(path.join(dest, "MANIFEST.json"), "utf8"))).toEqual(manifest);
    expect(existsSync(path.join(dest, "old"))).toBe(false);
    const left = readdirSync(path.dirname(dest)).filter(startsAs("superpowers-old-"));
    expect(left).toHaveLength(1);
    const leftover = path.join(path.dirname(dest), left[0] ?? "");
    expect(readFileSync(path.join(leftover, "copy", "old", "SKILL.md"), "utf8")).toBe("old\n");
    expect(warnings).toEqual([expect.stringContaining(leftover)]);
  });
});
