import { existsSync } from "node:fs";
import { mkdir, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { walk } from "../../src/skills/walk.js";
import { tempDir } from "../helpers.js";

// The one walk down into a skills folder (release 10 plan, step 5): one part at a time, each judged by its folder's
// listing, never following a link and never making anything.
const idOf = async (p: string) => {
  const st = await stat(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

// Every entry under a folder, as paths from it, links listed and not entered.
const everything = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();

async function tree() {
  const root = tempDir("tachi-walk-");
  await mkdir(path.join(root, "a", "b"), { recursive: true });
  await writeFile(path.join(root, "a", "b", "SKILL.md"), "x");
  await mkdir(path.join(root, "elsewhere"));
  return root;
}

describe("walk", () => {
  it("gives every folder passed, with its identity, and the last part's entry", async () => {
    const root = await tree();
    const w = await walk(root, "a/b/SKILL.md");
    expect(w.passed).toEqual([
      { path: root, id: await idOf(root) },
      { path: path.join(root, "a"), id: await idOf(path.join(root, "a")) },
      { path: path.join(root, "a", "b"), id: await idOf(path.join(root, "a", "b")) },
    ]);
    expect(w).toMatchObject({ at: path.join(root, "a", "b", "SKILL.md"), entry: "file", rest: [] });
  });

  it("gives a folder as the last part among the folders passed", async () => {
    const root = await tree();
    const w = await walk(root, "a");
    expect(w.entry).toBe("folder");
    expect(w.passed.map((p) => p.path)).toEqual([root, path.join(root, "a")]);
  });

  it("gives the start alone for an empty path", async () => {
    const root = await tree();
    expect(await walk(root, "")).toEqual({
      passed: [{ path: root, id: await idOf(root) }], at: root, entry: "folder", rest: [],
    });
  });

  it("names the first part that is not there, and the parts after it", async () => {
    const root = await tree();
    const w = await walk(root, "a/x/y/SKILL.md");
    expect(w).toMatchObject({ at: path.join(root, "a", "x"), entry: "missing", rest: ["y", "SKILL.md"] });
    expect(w.passed.map((p) => p.path)).toEqual([root, path.join(root, "a")]);
  });

  it("reports a junction on the way and does not go into it", async () => {
    const root = await tree();
    await writeFile(path.join(root, "elsewhere", "SKILL.md"), "far");
    await symlink(path.join(root, "elsewhere"), path.join(root, "a", "j"), "junction");
    const w = await walk(root, "a/j/SKILL.md");
    expect(w).toMatchObject({ at: path.join(root, "a", "j"), entry: "link", rest: ["SKILL.md"] });
    expect(w.passed.map((p) => p.path)).toEqual([root, path.join(root, "a")]);
  });

  it("reports a link on the way and does not go into it", async (ctx) => {
    const root = await tree();
    try {
      await symlink(path.join(root, "elsewhere"), path.join(root, "a", "l"), "dir");
    } catch (e) {
      // Windows refuses a symbolic link (EPERM) without Developer Mode or an administrator's rights
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      return ctx.skip();
    }
    const w = await walk(root, "a/l/SKILL.md");
    expect(w).toMatchObject({ at: path.join(root, "a", "l"), entry: "link", rest: ["SKILL.md"] });
  });

  it("reports a link as the last part", async () => {
    const root = await tree();
    await symlink(path.join(root, "elsewhere"), path.join(root, "a", "j"), "junction");
    expect(await walk(root, "a/j")).toMatchObject({ at: path.join(root, "a", "j"), entry: "link", rest: [] });
  });

  it("stops at a file on the way", async () => {
    const root = await tree();
    expect(await walk(root, "a/b/SKILL.md/more")).toMatchObject({
      at: path.join(root, "a", "b", "SKILL.md"), entry: "file", rest: ["more"],
    });
  });

  it("never goes up", async () => {
    const root = await tree();
    expect(await walk(path.join(root, "a"), "../elsewhere")).toMatchObject({
      at: path.join(root, "a", ".."), entry: "other", rest: ["elsewhere"],
    });
  });

  // On a file system that ignores letter case (Windows, macOS by default), a part in another case is the listed entry,
  // named as listed; where case counts, it is another name, not there.
  const caseless = async (root: string) => {
    await mkdir(path.join(root, "Probe"));
    return existsSync(path.join(root, "probe"));
  };

  it("finds a folder whose listed name differs only in letter case, named as listed", async () => {
    const root = await tree();
    await mkdir(path.join(root, "Skills", "One"), { recursive: true });
    const w = await walk(root, "skills/one");
    if (!(await caseless(root))) return expect(w).toMatchObject({ at: path.join(root, "skills"), entry: "missing" });
    expect(w).toMatchObject({ at: path.join(root, "Skills", "One"), entry: "folder", rest: [] });
    expect(w.passed.map((p) => p.path)).toEqual([root, path.join(root, "Skills"), path.join(root, "Skills", "One")]);
  });

  it("reports a junction whose listed name differs only in letter case, named as listed, and does not go into " +
    "it", async () => {
    const root = await tree();
    await writeFile(path.join(root, "elsewhere", "SKILL.md"), "far");
    await symlink(path.join(root, "elsewhere"), path.join(root, "a", "J"), "junction");
    const w = await walk(root, "a/j/SKILL.md");
    if (!(await caseless(root))) return expect(w).toMatchObject({ at: path.join(root, "a", "j"), entry: "missing" });
    expect(w).toMatchObject({ at: path.join(root, "a", "J"), entry: "link", rest: ["SKILL.md"] });
    expect(w.passed.map((p) => p.path)).toEqual([root, path.join(root, "a")]);
  });

  it("makes nothing on disk", async () => {
    const root = await tree();
    await symlink(path.join(root, "elsewhere"), path.join(root, "a", "j"), "junction");
    const before = await everything(root);
    for (const p of [
      "a/b/SKILL.md", "a/x/y/SKILL.md", "a/j/SKILL.md", "A/J/skill.md", "new/skills", "a/b/SKILL.md/more", "",
    ]) await walk(root, p);
    expect(await everything(root)).toEqual(before);
  });
});
