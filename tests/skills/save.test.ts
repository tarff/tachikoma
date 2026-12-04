import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { LocalWorkspace } from "../../src/exec/local.js";
import { Registry } from "../../src/skills/registry.js";
import { look, type Report, write } from "../../src/skills/save.js";
import { tempDir } from "../helpers.js";

// Where a save can write (release 10 plan, step 24; Q5 part 3, Q20, Q22 as made exact): a look, then a write handed the
// look's report, both walked down from the skills folder's state kept at launch, never through a link or junction; the
// write compares before it makes anything, makes only folders that are not there, and hands the file to swapIn with the
// skill folder's identity.

const DRAFT = "---\nname: alpha\ndescription: does alpha\n---\nDo alpha.\n";
const OLD = "---\nname: alpha\ndescription: the old alpha\n---\nOld.\n";

// A home and a project folder, each in a temp folder of the test's own, and the registry's kept state for both.
async function places(made: { home?: string[]; root?: string[] } = {}) {
  const home = realpathSync.native(tempDir("tachi-save-home-"));
  const root = realpathSync.native(tempDir("tachi-save-root-"));
  for (const f of made.home ?? []) await mkdir(path.join(home, f), { recursive: true });
  for (const f of made.root ?? []) await mkdir(path.join(root, f), { recursive: true });
  const registry = await Registry.open({ home, root, commands: [], builtIn: [] });
  return { home, root, registry };
}

// The source files' temp folders in the system's Temp, which a write removes again.
const sources = async () => (await readdir(os.tmpdir())).filter((n) => n.startsWith("tachi-skill-save-")).sort();
// What swapIn stages beside its target.
const staged = async (folder: string) => (await readdir(folder)).filter((n) => n.includes(".tachikoma-restore."));

const reportOf = (looked: Awaited<ReturnType<typeof look>>): Report => {
  if ("refused" in looked) throw new Error(`refused: ${looked.refused}`);
  return looked;
};

// Hooks that record whether a write went past (A): to a folder's make, to swapIn at all, or to its staging.
function reached() {
  const seen: string[] = [];
  const swapIn = vi.spyOn(LocalWorkspace.prototype, "swapIn");
  onTestFinished(() => swapIn.mockRestore());
  const calls = () => [...seen, ...swapIn.mock.calls.map(() => "swapIn")];
  return { calls, hooks: { making: (f: string) => void seen.push(f), step: (at: string) => void seen.push(at) } };
}

describe("look and write", () => {
  it("saves a new skill when the user's skills folder and its parent were not there at launch", async () => {
    const p = await places();
    expect(p.registry.kept.user).toMatchObject({ real: p.home, missing: [".tachikoma", "skills"] });
    const before = await sources();
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    expect(r).toMatchObject({ state: "no skills folder", name: "alpha", missing: [".tachikoma", "skills", "alpha"] });
    expect(r.passed.map((f) => f.path)).toEqual([p.home]);
    // Nothing is written by the look.
    expect(await readdir(p.home)).toEqual([]);
    expect(await write(r)).toEqual({ kind: "done" });
    const file = path.join(p.home, ".tachikoma", "skills", "alpha", "SKILL.md");
    expect(await readFile(file, "utf8")).toBe(DRAFT);
    expect(await readdir(path.dirname(file))).toEqual(["SKILL.md"]);
    expect(await sources()).toEqual(before);
    await p.registry.read();
    expect(p.registry.lookup("alpha")).toMatchObject({ source: "userSettings", description: "does alpha" });
  });

  it("saves a new skill when the project's skills folder was not there at launch, its .tachikoma there", async () => {
    const p = await places({ root: [".tachikoma"] });
    expect(p.registry.kept.project).toMatchObject({ missing: ["skills"] });
    const r = reportOf(await look(p.registry.kept.project, DRAFT));
    expect(r).toMatchObject({ state: "no skills folder", missing: ["skills", "alpha"] });
    expect(await write(r)).toEqual({ kind: "done" });
    expect(await readFile(path.join(p.root, ".tachikoma", "skills", "alpha", "SKILL.md"), "utf8")).toBe(DRAFT);
  });

  it("saves a new skill into a skills folder that is there", async () => {
    const p = await places({ home: [".tachikoma/skills/other"] });
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    expect(r).toMatchObject({ state: "new", missing: ["alpha"] });
    expect(r.passed.map((f) => f.path)).toEqual([path.join(p.home, ".tachikoma", "skills")]);
    expect(await write(r)).toEqual({ kind: "done" });
    expect(await readFile(path.join(p.home, ".tachikoma", "skills", "alpha", "SKILL.md"), "utf8")).toBe(DRAFT);
  });

  it("saves a new SKILL.md into a skill folder that has none, leaving its other files", async () => {
    const p = await places({ home: [".tachikoma/skills/alpha/references"] });
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    await writeFile(path.join(alpha, "beside.md"), "beside");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    expect(r).toMatchObject({ state: "new file", missing: [] });
    expect(await write(r)).toEqual({ kind: "done" });
    expect(await readFile(path.join(alpha, "SKILL.md"), "utf8")).toBe(DRAFT);
    expect(await readFile(path.join(alpha, "beside.md"), "utf8")).toBe("beside");
    expect((await readdir(alpha)).sort()).toEqual(["SKILL.md", "beside.md", "references"]);
  });

  it("reports a skill that is there with its file; a replace leaves the files beside SKILL.md", async () => {
    const p = await places({ home: [".tachikoma/skills/alpha/references"] });
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    await writeFile(path.join(alpha, "SKILL.md"), OLD);
    await writeFile(path.join(alpha, "beside.md"), "beside");
    await writeFile(path.join(alpha, "references", "notes.md"), "notes");
    const before = await sources();
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    expect(r).toMatchObject({ state: "taken", missing: [], file: { path: path.join(alpha, "SKILL.md") } });
    expect(r.file?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(path.join(alpha, "SKILL.md"), "utf8")).toBe(OLD);
    expect(await write(r)).toEqual({ kind: "done" });
    expect(await readFile(path.join(alpha, "SKILL.md"), "utf8")).toBe(DRAFT);
    expect(await readFile(path.join(alpha, "beside.md"), "utf8")).toBe("beside");
    expect(await readFile(path.join(alpha, "references", "notes.md"), "utf8")).toBe("notes");
    expect((await readdir(alpha)).sort()).toEqual(["SKILL.md", "beside.md", "references"]);
    expect(await sources()).toEqual(before);
  });

  it("refuses a name that breaks the rules for saving, making nothing", async () => {
    const p = await places();
    const names = ["Alpha", "a--b", "-a", "a-", "a b", "a/b", "x".repeat(65), String.fromCharCode(0xe9, 0x74, 0xe9)];
    for (const name of names) {
      const draft = `---\nname: ${JSON.stringify(name)}\ndescription: d\n---\nx\n`;
      expect(await look(p.registry.kept.user, draft)).toEqual({ refused: "name" });
    }
    expect(await look(p.registry.kept.user, "---\ndescription: d\n---\nx\n")).toEqual({ refused: "name" });
    expect(await look(p.registry.kept.user, "---\nname: 42\ndescription: d\n---\nx\n")).toEqual({ refused: "name" });
    expect(await look(p.registry.kept.user, "no frontmatter")).toEqual({ refused: "name" });
    expect(await readdir(p.home)).toEqual([]);
  });

  it("refuses a junction at the skill's folder and at SKILL.md, writing nothing through it", async () => {
    const p = await places({ home: [".tachikoma/skills", "away"] });
    const skills = path.join(p.home, ".tachikoma", "skills");
    const away = path.join(p.home, "away");
    await symlink(away, path.join(skills, "alpha"), "junction");
    expect(await look(p.registry.kept.user, DRAFT)).toEqual({ refused: "link" });
    await mkdir(path.join(skills, "beta"));
    await symlink(away, path.join(skills, "beta", "SKILL.md"), "junction");
    expect(await look(p.registry.kept.user, DRAFT.replace("alpha", "beta"))).toEqual({ refused: "link" });
    expect(await readdir(away)).toEqual([]);
  });

  // Step 33 (the design's tests: "a save through a link or junction refused"): a symbolic link, file or folder.
  it("refuses a link at the skill's folder and at SKILL.md, writing nothing through it", async (ctx) => {
    const p = await places({ home: [".tachikoma/skills/beta", "away"] });
    const skills = path.join(p.home, ".tachikoma", "skills");
    const away = path.join(p.home, "away");
    await writeFile(path.join(away, "SKILL.md"), OLD);
    try {
      await symlink(away, path.join(skills, "alpha"), "dir");
      await symlink(path.join(away, "SKILL.md"), path.join(skills, "beta", "SKILL.md"), "file");
    } catch (e) {
      // Windows refuses a symbolic link (EPERM) without Developer Mode or an administrator's rights
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      return ctx.skip();
    }
    expect(await look(p.registry.kept.user, DRAFT)).toEqual({ refused: "link" });
    expect(await look(p.registry.kept.user, DRAFT.replace("alpha", "beta"))).toEqual({ refused: "link" });
    expect(await readdir(away)).toEqual(["SKILL.md"]);
    expect(await readFile(path.join(away, "SKILL.md"), "utf8")).toBe(OLD);
  });

  it("refuses a skills folder that appears as a junction after launch", async () => {
    const p = await places({ home: [".tachikoma", "away"] });
    expect(p.registry.kept.user).toMatchObject({ missing: ["skills"] });
    const away = path.join(p.home, "away");
    await symlink(away, path.join(p.home, ".tachikoma", "skills"), "junction");
    expect(await look(p.registry.kept.user, DRAFT)).toEqual({ refused: "link" });
    expect(await readdir(away)).toEqual([]);
  });

  it("refuses a skills folder refused at launch, and a kept place that is not the one found at launch", async () => {
    const p = await places({ home: [".tachikoma", "away"] });
    const dot = path.join(p.home, ".tachikoma");
    const kept = p.registry.kept.user;
    // The kept .tachikoma moved away and another made in its place.
    await rename(dot, path.join(p.home, "moved"));
    await mkdir(dot);
    expect(await look(kept, DRAFT)).toEqual({ refused: "launch" });
    await symlink(path.join(p.home, "away"), path.join(dot, "skills"), "junction");
    const again = await Registry.open({ home: p.home, root: p.root, commands: [], builtIn: [] });
    expect(again.kept.user).toHaveProperty("refused");
    expect(await look(again.kept.user, DRAFT)).toEqual({ refused: "launch" });
  });

  it("refuses a skill folder that is a file, and a SKILL.md that is a folder", async () => {
    const p = await places({ home: [".tachikoma/skills/beta/SKILL.md"] });
    await writeFile(path.join(p.home, ".tachikoma", "skills", "alpha"), "a file");
    expect(await look(p.registry.kept.user, DRAFT)).toEqual({ refused: "other" });
    expect(await look(p.registry.kept.user, DRAFT.replace("alpha", "beta"))).toEqual({ refused: "other" });
  });
});

describe("a change between the look and the write, caught before anything is made", () => {
  it("the file swapped for another", async () => {
    const p = await places({ home: [".tachikoma/skills/alpha"] });
    const file = path.join(p.home, ".tachikoma", "skills", "alpha", "SKILL.md");
    await writeFile(file, OLD);
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    await writeFile(`${file}.new`, OLD);
    await rename(`${file}.new`, file);
    const { calls, hooks } = reached();
    expect(await write(r, hooks)).toEqual({ kind: "changed" });
    expect(calls()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(OLD);
    expect(await readdir(path.dirname(file))).toEqual(["SKILL.md"]);
  });

  it("the file edited in place", async () => {
    const p = await places({ home: [".tachikoma/skills/alpha"] });
    const file = path.join(p.home, ".tachikoma", "skills", "alpha", "SKILL.md");
    await writeFile(file, OLD);
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    await writeFile(file, "edited");
    const { calls, hooks } = reached();
    expect(await write(r, hooks)).toEqual({ kind: "changed" });
    expect(calls()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("edited");
    expect(await readdir(path.dirname(file))).toEqual(["SKILL.md"]);
  });

  it("a skill folder of that name made by something else, as a folder and as a file", async () => {
    const p = await places({ home: [".tachikoma/skills"] });
    const skills = path.join(p.home, ".tachikoma", "skills");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    expect(r.state).toBe("new");
    await mkdir(path.join(skills, "alpha"));
    const first = reached();
    expect(await write(r, first.hooks)).toEqual({ kind: "changed" });
    expect(first.calls()).toEqual([]);
    expect(await readdir(path.join(skills, "alpha"))).toEqual([]);
    const q = await places({ home: [".tachikoma/skills"] });
    const theirs = path.join(q.home, ".tachikoma", "skills", "alpha");
    const s = reportOf(await look(q.registry.kept.user, DRAFT));
    await writeFile(theirs, "theirs");
    const second = reached();
    expect(await write(s, second.hooks)).toEqual({ kind: "changed" });
    expect(second.calls()).toEqual([]);
    expect(await readFile(theirs, "utf8")).toBe("theirs");
  });

  it("a skills folder made by something else after a look that found none", async () => {
    const p = await places({ home: [".tachikoma"] });
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    expect(r.state).toBe("no skills folder");
    const before = await sources();
    await mkdir(path.join(p.home, ".tachikoma", "skills"));
    const { calls, hooks } = reached();
    expect(await write(r, hooks)).toEqual({ kind: "changed" });
    expect(calls()).toEqual([]);
    expect(await readdir(path.join(p.home, ".tachikoma", "skills"))).toEqual([]);
    expect(await readdir(p.home)).toEqual([".tachikoma"]);
    expect(await sources()).toEqual(before);
  });
});

describe("a folder made by something else between the comparison and the make", () => {
  it("for a new skill, its folder: not gone into, nothing put in it", async () => {
    const p = await places({ home: [".tachikoma/skills"] });
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const making: string[] = [];
    const hook = async (folder: string) => {
      making.push(folder);
      await mkdir(folder);
    };
    expect(await write(r, { making: hook })).toEqual({ kind: "changed" });
    expect(making).toEqual([alpha]);
    expect(await readdir(alpha)).toEqual([]);
  });

  it.each([0, 1, 2])("with no skills folder yet, missing folder %i: not gone into, the others kept", async (k) => {
    const p = await places();
    const names = [".tachikoma", "skills", "alpha"];
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const theirs = path.join(p.home, ...names.slice(0, k + 1));
    let calls = 0;
    const result = await write(r, {
      making: async (folder) => {
        if (calls++ === k) {
          expect(folder).toBe(theirs);
          await mkdir(folder);
        }
      },
    });
    expect(result).toEqual({ kind: "changed" });
    expect(calls).toBe(k + 1);
    // The other's folder is there, empty; the folders this write made above it hold it, so they stay.
    expect(await readdir(theirs)).toEqual([]);
    expect(await readdir(p.home)).toEqual([".tachikoma"]);
  });
});

describe("a folder this write made, changed or stopped before its check (step 24's review)", () => {
  it("replaced by another folder: not gone into, the other's and the moved one left as they are", async () => {
    const p = await places({ home: [".tachikoma/skills"] });
    const skills = path.join(p.home, ".tachikoma", "skills");
    const alpha = path.join(skills, "alpha");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const madeFolder = async (folder: string) => {
      await rename(folder, path.join(skills, "moved"));
      await mkdir(folder);
    };
    const { calls, hooks } = reached();
    expect(await write(r, { ...hooks, madeFolder })).toEqual({ kind: "changed" });
    // Stopped at its own check, before swapIn.
    expect(calls()).toEqual([alpha]);
    expect(await readdir(alpha)).toEqual([]);
    expect(await readdir(path.join(skills, "moved"))).toEqual([]);
    expect((await readdir(skills)).sort()).toEqual(["alpha", "moved"]);
  });

  it("a stop between the make and the check: every folder this write made is removed", async () => {
    const p = await places();
    await writeFile(path.join(p.home, "mine.txt"), "mine");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const madeFolder = (folder: string) => {
      if (path.basename(folder) === "alpha") throw new Error("stopped");
    };
    await expect(write(r, { madeFolder })).rejects.toThrow("stopped");
    expect(await readdir(p.home)).toEqual(["mine.txt"]);
  });
});

describe("a change between staging and the move, caught by swapIn's last check", () => {
  it("the target swapped", async () => {
    const p = await places({ home: [".tachikoma/skills/alpha"] });
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    const file = path.join(alpha, "SKILL.md");
    await writeFile(file, OLD);
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const step = async (at: string) => {
      if (at !== "staged") return;
      await writeFile(path.join(p.home, "other"), "theirs");
      await rename(path.join(p.home, "other"), file);
    };
    expect(await write(r, { step })).toEqual({ kind: "changed" });
    expect(await readFile(file, "utf8")).toBe("theirs");
    expect(await staged(alpha)).toEqual([]);
  });

  it("the target edited in place", async () => {
    const p = await places({ home: [".tachikoma/skills/alpha"] });
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    const file = path.join(alpha, "SKILL.md");
    await writeFile(file, OLD);
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const step = async (at: string) => {
      if (at === "staged") await writeFile(file, "edited");
    };
    expect(await write(r, { step })).toEqual({ kind: "changed" });
    expect(await readFile(file, "utf8")).toBe("edited");
    expect(await staged(alpha)).toEqual([]);
  });

  it("for a new skill, a SKILL.md made by something else: the folders holding it stay", async () => {
    const p = await places();
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const step = async (at: string) => {
      if (at === "staged") await writeFile(path.join(alpha, "SKILL.md"), "theirs");
    };
    expect(await write(r, { step })).toEqual({ kind: "changed" });
    expect(await readFile(path.join(alpha, "SKILL.md"), "utf8")).toBe("theirs");
    expect(await readdir(alpha)).toEqual(["SKILL.md"]);
  });

  it("the staged file changed: the folders this write made go, the kept parent's listing as found", async () => {
    const p = await places();
    await writeFile(path.join(p.home, "mine.txt"), "mine");
    const alpha = path.join(p.home, ".tachikoma", "skills", "alpha");
    const r = reportOf(await look(p.registry.kept.user, DRAFT));
    const before = await sources();
    const step = async (at: string) => {
      if (at !== "staged") return;
      const [name] = await staged(alpha);
      await writeFile(path.join(alpha, name!), "changed");
    };
    expect(await write(r, { step })).toEqual({ kind: "changed" });
    expect(await readdir(p.home)).toEqual(["mine.txt"]);
    expect(await sources()).toEqual(before);
  });
});
