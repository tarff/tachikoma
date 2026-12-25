import { realpathSync } from "node:fs";
import { type FileHandle, link, mkdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { skillFile } from "../../src/skills/files.js";
import { Registry } from "../../src/skills/registry.js";
import { tempDir } from "../helpers.js";

// One of a skill's own files, read by Tachikoma for the `skill` tool (release 10 plan, step 13; Q5 part 1 (a)): walked
// down from the skills folder with step 5's walk, never through a link or junction (Q22 (a)), and read only from a
// handle that is the very file the walk found.

// A change made on disk just before a file is opened, so a test can swap the file between the walk and the open.
const swaps = vi.hoisted(() => new Map<string, () => Promise<void>>());
// What was opened, how often anything was read from it, whether the next listing of a folder fails, and a change made
// just after a file is opened or just before the opened file itself is looked at.
const fresh = vi.hoisted(() => () => ({
  opened: [] as FileHandle[], reads: 0, listingFails: false, afterOpen: async () => {}, beforeStat: async () => {},
}));
const disk = vi.hoisted(() => fresh());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (file: string, ...rest: unknown[]) => {
    const swap = swaps.get(String(file));
    swaps.delete(String(file));
    await swap?.();
    const handle = await (real.open as (...a: unknown[]) => Promise<FileHandle>)(file, ...rest);
    const read = handle.read.bind(handle) as (...a: unknown[]) => unknown;
    handle.read = ((...a: unknown[]) => (disk.reads++, read(...a))) as typeof handle.read;
    const look = handle.stat.bind(handle) as (...a: unknown[]) => unknown;
    handle.stat = (async (...a: unknown[]) => (await disk.beforeStat(), look(...a))) as typeof handle.stat;
    disk.opened.push(handle);
    await disk.afterOpen();
    return handle;
  };
  const readdir = (...a: unknown[]) => {
    if (!disk.listingFails) return (real.readdir as (...a: unknown[]) => unknown)(...a);
    disk.listingFails = false;
    return Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
  };
  return { ...real, open, readdir };
});

// Whatever a read ends in, the file opened for it is closed.
afterEach(() => {
  const left = disk.opened.filter((h) => h.fd !== -1).length;
  Object.assign(disk, fresh());
  expect(left).toBe(0);
});

const idOf = async (folder: string) => {
  const st = await stat(folder, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

// A skills folder holding the skill `alpha`, and a private file outside it.
async function place() {
  const root = realpathSync.native(tempDir("tachi-files-"));
  const skills = path.join(root, "skills");
  const alpha = path.join(skills, "alpha");
  await mkdir(path.join(alpha, "references"), { recursive: true });
  await writeFile(path.join(alpha, "SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\nalpha\n");
  await writeFile(path.join(alpha, "beside.md"), "beside");
  await writeFile(path.join(alpha, "references", "notes.md"), "notes");
  const away = path.join(root, "away");
  await mkdir(away);
  await writeFile(path.join(away, "private.txt"), "private");
  return { root, skills, alpha, away, skill: { name: "alpha", folder: alpha, folderId: await idOf(alpha) } };
}

const NO_LINKS = "is a link, and Tachikoma does not follow links in skills folders.";

describe("skillFile", () => {
  it("returns a file beside SKILL.md, and one in a folder of the skill's, by either slash or after ./", async () => {
    const p = await place();
    expect(await skillFile(p.skill, "beside.md")).toEqual({ text: "beside" });
    expect(await skillFile(p.skill, "references/notes.md")).toEqual({ text: "notes" });
    expect(await skillFile(p.skill, "references\\notes.md")).toEqual({ text: "notes" });
    expect(await skillFile(p.skill, "./references/notes.md")).toEqual({ text: "notes" });
  });

  it("refuses .. and an absolute path with one line", async () => {
    const p = await place();
    const outside = path.join(p.away, "private.txt");
    const files = ["../../away/private.txt", "references/../beside.md", "..", outside, "/etc/passwd", "C:\\x.md"];
    for (const file of files) {
      const refused = `${file} is not inside the folder of the skill alpha.`;
      expect(await skillFile(p.skill, file)).toEqual({ refused });
    }
  });

  it("refuses a file that is not there, and a path that goes on past a file", async () => {
    const p = await place();
    expect(await skillFile(p.skill, "nope.md")).toEqual({ refused: "The skill alpha has no file nope.md." });
    expect(await skillFile(p.skill, "none/nope.md")).toEqual({ refused: "The skill alpha has no file none/nope.md." });
    expect(await skillFile(p.skill, "beside.md/x")).toEqual({ refused: "The skill alpha has no file beside.md/x." });
  });

  it("refuses a junction on the way, and the skill's folder made a junction, naming the junction", async () => {
    const p = await place();
    await symlink(p.away, path.join(p.alpha, "refs"), "junction");
    expect(await skillFile(p.skill, "refs/private.txt")).toEqual({ refused: `alpha/refs ${NO_LINKS}` });
    expect(await skillFile(p.skill, "refs")).toEqual({ refused: `alpha/refs ${NO_LINKS}` });
    // A skill's folder that is a junction now, though it was not when the skill was read.
    await symlink(p.away, path.join(p.skills, "beta"), "junction");
    const beta = { name: "beta", folder: path.join(p.skills, "beta"), folderId: p.skill.folderId };
    expect(await skillFile(beta, "private.txt")).toEqual({ refused: `beta ${NO_LINKS}` });
  });

  it("refuses a file link, naming it", async (ctx) => {
    const p = await place();
    try {
      await symlink(path.join(p.away, "private.txt"), path.join(p.alpha, "linked.md"), "file");
    } catch (e) {
      // Windows refuses a file symlink (EPERM) without Developer Mode or an administrator's rights
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      return ctx.skip();
    }
    expect(await skillFile(p.skill, "linked.md")).toEqual({ refused: `alpha/linked.md ${NO_LINKS}` });
  });

  it("refuses a folder", async () => {
    const p = await place();
    expect(await skillFile(p.skill, "references")).toEqual({ refused: "alpha/references is not a file." });
    expect(await skillFile(p.skill, ".")).toEqual({ refused: "alpha is not a file." });
  });

  it("refuses an entry that is not a plain file", async (ctx) => {
    // A socket in a folder is made only where Unix sockets are files.
    if (process.platform === "win32") return ctx.skip();
    const p = await place();
    const server = createServer();
    await new Promise<void>((done) => server.listen(path.join(p.alpha, "sock"), done));
    try {
      expect(await skillFile(p.skill, "sock")).toEqual({ refused: "alpha/sock is not a file." });
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("returns a file of MAX_TOOL_OUTPUT bytes whole, with no end line", async () => {
    const p = await place();
    await writeFile(path.join(p.alpha, "full.md"), "a".repeat(MAX_TOOL_OUTPUT));
    expect(await skillFile(p.skill, "full.md")).toEqual({ text: "a".repeat(MAX_TOOL_OUTPUT) });
  });

  // Review round 1: a cut file ends with a line saying how much more there is, the two within the session's cut.
  it("cuts a larger file, ending it with a line of the bytes left, all within MAX_TOOL_OUTPUT", async () => {
    const p = await place();
    const size = MAX_TOOL_OUTPUT + 100;
    await writeFile(path.join(p.alpha, "big.md"), `${"a".repeat(MAX_TOOL_OUTPUT)}${"b".repeat(100)}`);
    const r = await skillFile(p.skill, "big.md");
    const text = "text" in r ? r.text : "";
    const m = /^(a+)\n\[Cut here: the file has (\d+) more bytes\.\]$/.exec(text);
    expect(m).not.toBeNull();
    expect(Number(m![2])).toBe(size - m![1]!.length);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(text.length).toBeGreaterThan(MAX_TOOL_OUTPUT - 60);
  });

  it("never cuts a character in half, counting the bytes left from the last whole one", async () => {
    const p = await place();
    // Two bytes each, so the cut falls inside one whenever the room for text is odd.
    const wide = "\u00e9".repeat(MAX_TOOL_OUTPUT);
    await writeFile(path.join(p.alpha, "wide.md"), wide);
    const r = await skillFile(p.skill, "wide.md");
    const text = "text" in r ? r.text : "";
    const m = /^(\u00e9+)\n\[Cut here: the file has (\d+) more bytes\.\]$/.exec(text);
    expect(m).not.toBeNull();
    expect(Number(m![2])).toBe(2 * MAX_TOOL_OUTPUT - 2 * m![1]!.length);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
  });

  // Review round 1: the model sees the error's code only, never Node's message, which names the host path.
  it("gives only the error's code when a read fails, or the word unknown, never the path", async () => {
    const p = await place();
    const file = path.join(p.alpha, "beside.md");
    swaps.set(file, async () => {
      throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES" });
    });
    const failed = (why: string) => ({ refused: `Could not read beside.md in the skill alpha (${why}).` });
    expect(await skillFile(p.skill, "beside.md")).toEqual(failed("EACCES"));
    swaps.set(file, async () => {
      throw new Error(`broken at ${file}`);
    });
    expect(await skillFile(p.skill, "beside.md")).toEqual(failed("unknown"));
  });

  // Review round 1 (Q22, made exact): a user or project skill's file is reached from the skills folder kept at launch.
  it("reads from the skills folder kept at launch, and refuses once a junction stands in its place", async () => {
    const home = realpathSync.native(tempDir("tachi-files-home-"));
    const skills = path.join(home, ".tachikoma", "skills");
    await mkdir(path.join(skills, "alpha"), { recursive: true });
    await writeFile(path.join(skills, "alpha", "SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\nalpha\n");
    await writeFile(path.join(skills, "alpha", "ref.md"), "ref");
    const root = realpathSync.native(tempDir("tachi-files-proj-"));
    const registry = await Registry.open({ home, root, commands: [], builtIn: [] });
    const alpha = registry.lookup("alpha")!;
    expect(await skillFile(alpha, "ref.md", registry.kept.user)).toEqual({ text: "ref" });
    // Another skills folder, holding the same names, put in place as a junction.
    const away = path.join(home, "away");
    await mkdir(path.join(away, "alpha"), { recursive: true });
    await writeFile(path.join(away, "alpha", "ref.md"), "private");
    await rename(skills, path.join(home, ".tachikoma", "skills-was"));
    await symlink(away, skills, "junction");
    expect(await skillFile(alpha, "ref.md", registry.kept.user)).toEqual({
      refused: "ref.md was not read: the skills folder of the skill alpha is not the one found at launch.",
    });
  });

  it("reads from a skills folder made after launch, walking down from its kept parent", async () => {
    const home = realpathSync.native(tempDir("tachi-files-home-"));
    const root = realpathSync.native(tempDir("tachi-files-proj-"));
    const registry = await Registry.open({ home, root, commands: [], builtIn: [] });
    expect(registry.kept.user).toMatchObject({ missing: [".tachikoma", "skills"] });
    const folder = path.join(home, ".tachikoma", "skills", "alpha");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\nalpha\n");
    await writeFile(path.join(folder, "ref.md"), "ref");
    await registry.read();
    expect(await skillFile(registry.lookup("alpha")!, "ref.md", registry.kept.user)).toEqual({ text: "ref" });
  });

  it("refuses a file swapped for a hard link or a junction between the walk and the open, reading none", async () => {
    const p = await place();
    const file = path.join(p.alpha, "beside.md");
    // A hard link to the private file, which needs no rights anywhere.
    swaps.set(file, async () => {
      await rename(file, path.join(p.root, "was-hard.md"));
      await link(path.join(p.away, "private.txt"), file);
    });
    expect(await skillFile(p.skill, "beside.md")).toEqual({
      refused: "alpha/beside.md changed as it was opened, so it was not read.",
    });
    // A junction to the folder holding it.
    const again = path.join(p.alpha, "references", "notes.md");
    swaps.set(again, async () => {
      await rename(again, path.join(p.root, "was-junction.md"));
      await symlink(p.away, again, "junction");
    });
    expect(await skillFile(p.skill, "references/notes.md")).toEqual({
      refused: "alpha/references/notes.md changed as it was opened, so it was not read.",
    });
  });

  it("refuses a file replaced by a file link between the walk and the open, reading nothing", async (ctx) => {
    const p = await place();
    await writeFile(path.join(p.alpha, "third.md"), "third");
    const third = path.join(p.alpha, "third.md");
    try {
      await symlink(path.join(p.away, "private.txt"), path.join(p.root, "probe.md"), "file");
    } catch (e) {
      // Windows refuses a file symlink (EPERM) without Developer Mode or an administrator's rights
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      return ctx.skip();
    }
    swaps.set(third, async () => {
      await rename(third, path.join(p.root, "was-link.md"));
      await symlink(path.join(p.away, "private.txt"), third, "file");
    });
    expect(await skillFile(p.skill, "third.md")).toEqual({
      refused: "alpha/third.md changed as it was opened, so it was not read.",
    });
  });
});

// Release 13a, piece 15a-0a: a file known to have a second name is never read, and a skill's files are read only from
// the very folder the skill was loaded from.
describe("skillFile, a second name and the skill's own folder", () => {
  const CHANGED = { refused: "alpha/beside.md changed as it was opened, so it was not read." };
  const replaced = (file: string) => ({
    refused: `${file} was not read: the folder of the skill alpha is not the one the skill was loaded from.`,
    replaced: true,
  });

  // A home with no skills folder at launch, then one holding `alpha` with a ref.md, read by the registry.
  async function madeLater() {
    const home = realpathSync.native(tempDir("tachi-files-home-"));
    const root = realpathSync.native(tempDir("tachi-files-proj-"));
    const registry = await Registry.open({ home, root, commands: [], builtIn: [] });
    const skills = path.join(home, ".tachikoma", "skills");
    await putAlpha(skills, "ref");
    await registry.read();
    return { home, skills, registry, alpha: registry.lookup("alpha")! };
  }
  async function putAlpha(skills: string, ref: string) {
    await mkdir(path.join(skills, "alpha"), { recursive: true });
    await writeFile(path.join(skills, "alpha", "SKILL.md"), "---\nname: alpha\ndescription: does alpha\n---\nalpha\n");
    await writeFile(path.join(skills, "alpha", "ref.md"), ref);
  }

  it("refuses a file that is a second name of a file outside the skill's folder, opening nothing", async () => {
    const p = await place();
    await link(path.join(p.away, "private.txt"), path.join(p.alpha, "references", "hard.md"));
    expect(await skillFile(p.skill, "references/hard.md")).toEqual({
      refused: "alpha/references/hard.md has other names (hard links), so it was not read.",
    });
    expect(disk.opened).toHaveLength(0);
  });

  it("refuses a file given a second name between the first look and the open, reading nothing", async () => {
    const p = await place();
    const file = path.join(p.alpha, "beside.md");
    swaps.set(file, () => link(file, path.join(p.root, "second.md")));
    expect(await skillFile(p.skill, "beside.md")).toEqual(CHANGED);
    expect([disk.opened.length, disk.reads]).toEqual([1, 0]);
  });

  it("refuses a file given a second name after the second look, going by the opened file's own count", async () => {
    const p = await place();
    disk.beforeStat = () => link(path.join(p.alpha, "beside.md"), path.join(p.root, "second.md"));
    expect(await skillFile(p.skill, "beside.md")).toEqual(CHANGED);
    expect([disk.opened.length, disk.reads]).toEqual([1, 0]);
  });

  it("refuses a file saved anew between the first look and the open, and reads it the next time", async () => {
    const p = await place();
    const file = path.join(p.alpha, "beside.md");
    swaps.set(file, async () => {
      await writeFile(`${file}.tmp`, "saved again");
      await rename(file, path.join(p.root, "beside-was.md"));
      await rename(`${file}.tmp`, file);
    });
    expect(await skillFile(p.skill, "beside.md")).toEqual(CHANGED);
    expect(await skillFile(p.skill, "beside.md")).toEqual({ text: "saved again" });
  });

  it("refuses a file replaced between the open and the second look, reading nothing", async () => {
    const p = await place();
    const file = path.join(p.alpha, "beside.md");
    await writeFile(`${file}.tmp`, "saved again");
    disk.afterOpen = async () => {
      await rename(file, path.join(p.root, "beside-was.md"));
      await rename(`${file}.tmp`, file);
    };
    expect(await skillFile(p.skill, "beside.md")).toEqual(CHANGED);
    expect([disk.opened.length, disk.reads]).toEqual([1, 0]);
  });

  it("refuses a file in another folder put in the skill's folder's place, marked, opening nothing", async () => {
    // With no kept skills folder, as for a built-in skill, and with one.
    const p = await place();
    await rename(p.alpha, path.join(p.root, "alpha-was"));
    await mkdir(p.alpha);
    await writeFile(path.join(p.alpha, "beside.md"), "another's");
    expect(await skillFile(p.skill, "beside.md")).toEqual(replaced("beside.md"));
    // Said of the folder, whatever is or is not in it.
    expect(await skillFile(p.skill, "nope.md")).toEqual(replaced("nope.md"));
    const kept = { real: p.skills, id: await idOf(p.skills), missing: [] };
    expect(await skillFile(p.skill, "beside.md", kept)).toEqual(replaced("beside.md"));
    expect(disk.opened).toHaveLength(0);
  });

  it("refuses when the folder is replaced before the open, the very same file moved into the new one", async () => {
    const p = await place();
    const file = path.join(p.alpha, "beside.md");
    swaps.set(file, async () => {
      await rename(p.alpha, path.join(p.root, "alpha-was"));
      await mkdir(p.alpha);
      await rename(path.join(p.root, "alpha-was", "beside.md"), file);
    });
    expect(await skillFile(p.skill, "beside.md")).toEqual(CHANGED);
    expect([disk.opened.length, disk.reads]).toEqual([1, 0]);
  });

  it("refuses when the look after the open fails, reading nothing", async () => {
    const p = await place();
    swaps.set(path.join(p.alpha, "beside.md"), async () => void (disk.listingFails = true));
    expect(await skillFile(p.skill, "beside.md")).toEqual(CHANGED);
    expect([disk.opened.length, disk.reads]).toEqual([1, 0]);
  });

  it("has no file to give when a plain file stands where the skill's folder was", async () => {
    const p = await place();
    await rename(p.alpha, path.join(p.root, "alpha-was"));
    await writeFile(p.alpha, "not a folder");
    for (const file of ["beside.md", "."])
      expect(await skillFile(p.skill, file)).toEqual({ refused: `The skill alpha has no file ${file}.` });
  });

  it("goes by the skill's own folder when a skills folder made after launch is swapped for another", async () => {
    const m = await madeLater();
    expect(await skillFile(m.alpha, "ref.md", m.registry.kept.user)).toEqual({ text: "ref" });
    const was = path.join(m.home, "skills-was");
    await rename(m.skills, was);
    await putAlpha(m.skills, "another's");
    expect(await skillFile(m.alpha, "ref.md", m.registry.kept.user)).toEqual(replaced("ref.md"));
    // Another skills folder again, the skill's very own folder moved into it: its own files.
    await rename(m.skills, path.join(m.home, "skills-other"));
    await mkdir(m.skills);
    await rename(path.join(was, "alpha"), path.join(m.skills, "alpha"));
    expect(await skillFile(m.alpha, "ref.md", m.registry.kept.user)).toEqual({ text: "ref" });
  });

  it("reads a replaced folder's file once the skills are read again, and not for the skill as it was", async () => {
    const m = await madeLater();
    await rename(path.join(m.skills, "alpha"), path.join(m.home, "alpha-was"));
    await putAlpha(m.skills, "the new one");
    await m.registry.read();
    const now = m.registry.lookup("alpha")!;
    expect(await skillFile(now, "ref.md", m.registry.kept.user)).toEqual({ text: "the new one" });
    expect(await skillFile(m.alpha, "ref.md", m.registry.kept.user)).toEqual(replaced("ref.md"));
  });

  // Elsewhere these are ordinary file names.
  it.runIf(process.platform === "win32")("gets no Windows spelling of a name outside the skill's folder", async () => {
    const p = await place();
    await writeFile(path.join(p.alpha, "beside.md:x"), "a stream"); // a second stream of beside.md
    const files = [
      "beside.md:x", "beside.md:none", "beside.md::$DATA", "references::$INDEX_ALLOCATION/notes.md",
      "beside.md.", "beside.md ", "references./notes.md", "references /notes.md",
      ".. /.. /away/private.txt", "... /... /away/private.txt", "references/.. /beside.md",
      ".\\references/.//notes.md", "NUL", "CON", "nul.md", "references/NUL",
      "beside.md\0", "\0", "references\0/../../away/private.txt",
    ];
    for (const file of files) {
      const r = await skillFile(p.skill, file);
      if ("text" in r) expect(["beside", "a stream", "notes"], file).toContain(r.text);
      else expect(r.refused, file).not.toContain(p.root);
    }
  });

  it("reads a file edited in place, and one replaced by a new file of the same name", async () => {
    const m = await madeLater();
    const ref = path.join(m.skills, "alpha", "ref.md");
    await writeFile(ref, "edited");
    expect(await skillFile(m.alpha, "ref.md", m.registry.kept.user)).toEqual({ text: "edited" });
    await writeFile(`${ref}.tmp`, "saved again");
    await rename(`${ref}.tmp`, ref);
    expect(await skillFile(m.alpha, "ref.md", m.registry.kept.user)).toEqual({ text: "saved again" });
  });
});
