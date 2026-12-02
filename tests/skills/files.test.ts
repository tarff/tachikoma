import { realpathSync } from "node:fs";
import { link, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { skillFile } from "../../src/skills/files.js";
import { tempDir } from "../helpers.js";

// One of a skill's own files, read by Tachikoma for the `skill` tool (release 10 plan, step 13; Q5 part 1 (a)): walked
// down from the skills folder with step 5's walk, never through a link or junction (Q22 (a)), and read only from a
// handle that is the very file the walk found.

// A change made on disk just before a file is opened, so a test can swap the file between the walk and the open.
const swaps = vi.hoisted(() => new Map<string, () => Promise<void>>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (file: string, ...rest: unknown[]) => {
    const swap = swaps.get(String(file));
    swaps.delete(String(file));
    await swap?.();
    return (real.open as (...a: unknown[]) => unknown)(file, ...rest);
  };
  return { ...real, open };
});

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
  return { root, skills, alpha, away, skill: { name: "alpha", folder: alpha } };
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
    const beta = { name: "beta", folder: path.join(p.skills, "beta") };
    expect(await skillFile(beta, "private.txt")).toEqual({ refused: `beta ${NO_LINKS}` });
  });

  it("refuses a file link, naming it", async (ctx) => {
    const p = await place();
    try {
      await symlink(path.join(p.away, "private.txt"), path.join(p.alpha, "linked.md"), "file");
    } catch {
      return ctx.skip(); // Windows allows file symlinks only with Developer Mode or as an administrator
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

  it("returns only the first MAX_TOOL_OUTPUT bytes of a larger file, never half a character", async () => {
    const p = await place();
    await writeFile(path.join(p.alpha, "big.md"), `${"a".repeat(MAX_TOOL_OUTPUT)}${"b".repeat(100)}`);
    expect(await skillFile(p.skill, "big.md")).toEqual({ text: "a".repeat(MAX_TOOL_OUTPUT) });
    // A two-byte character across the cut is left out whole.
    await writeFile(path.join(p.alpha, "wide.md"), `${"a".repeat(MAX_TOOL_OUTPUT - 1)}\u00e9tc`);
    expect(await skillFile(p.skill, "wide.md")).toEqual({ text: "a".repeat(MAX_TOOL_OUTPUT - 1) });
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
    } catch {
      return ctx.skip(); // Windows allows file symlinks only with Developer Mode or as an administrator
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
