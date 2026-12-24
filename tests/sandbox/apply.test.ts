import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { onPath } from "../../src/exec/env.js";
import { appliedSoFar, applyChange, type Outcome, toReview } from "../../src/sandbox/apply.js";
import { type Change, changes } from "../../src/sandbox/changes.js";
import { dropIfNothing, type ReviewIo, reviewCommand } from "../../src/sandbox/copies.js";
import type { Manifest } from "../../src/sandbox/snapshot.js";
import { keep, writerCopy } from "../../src/sandbox/writerCopy.js";
import { shortName, tempDir, ZERO } from "../helpers.js";

const windows = process.platform === "win32";
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

const CHANGED_SINCE = "changed in your folder since the copy was made";
const NEVER_APPLIED = "Tachikoma's own and git's folders are never applied";
const BY_HAND = "links are applied by hand";

// The variables a test sets itself, so the user's own never reach git: as in tests/safety/gitconfig.test.ts.
const OWN = /^(path|home|homedrive|homepath|userprofile|xdg_config_home|git_.*)$/i;

// A test's own folder, holding a project with `tree` in it, a copy of it as the snapshot leaves one (base/, work/ and
// manifest.json in a data folder), a folder outside the project for links to reach, and a home with empty git settings
// files for every git run. The copy is made here by hand, not by snapshot(), which would make the data folder private
// (icacls on Windows); its manifest is the one snapshot() writes for the same tree. The test then changes work/ as the
// box would, and the project as the user would.
function world(tree: Record<string, string | Buffer>) {
  const dir = realpathSync.native(tempDir("tachi-apply-"));
  const root = path.join(dir, "project");
  const data = path.join(dir, "data");
  const copies = path.join(data, "copies", "s1");
  const base = path.join(copies, "base");
  const work = path.join(copies, "work");
  const outside = path.join(dir, "elsewhere");
  const home = path.join(dir, "home");
  for (const folder of [root, base, work, outside, home]) mkdirSync(folder, { recursive: true });
  const manifest: Manifest = { session: "s1", pid: process.pid, root, at: new Date().toISOString(), entries: Object.create(null), leftOut: [] };
  const write = (file: string, text: string | Buffer) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  for (const [rel, text] of Object.entries(tree)) {
    for (const copy of [root, base, work]) write(path.join(copy, rel), text);
    const st = lstatSync(path.join(work, rel));
    manifest.entries[rel] = { type: "file", sha256: sha(text), exec: false, size: st.size, mtimeMs: st.mtimeMs };
    for (let i = rel.indexOf("/"); i !== -1; i = rel.indexOf("/", i + 1)) manifest.entries[rel.slice(0, i)] = { type: "folder" };
  }
  writeFileSync(path.join(copies, "manifest.json"), JSON.stringify(manifest));
  const system = path.join(dir, "system.cfg");
  const global = path.join(dir, "global.cfg");
  writeFileSync(system, "");
  writeFileSync(global, "");
  const drive = path.parse(home).root.replace(/[\\/]$/, ""); // "C:" on Windows, "" elsewhere
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !OWN.test(name))),
    PATH: process.env.PATH,
    HOME: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length),
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GIT_CONFIG_SYSTEM: system,
    GIT_CONFIG_GLOBAL: global,
  };
  const at = (rel: string) => path.join(root, rel);
  const ctx = { root, base, work, manifest, session: "s1" };
  return {
    dir,
    root,
    data,
    copies,
    outside,
    env,
    at,
    ctx,
    read: (rel: string) => readFileSync(at(rel), "utf8"),
    // As the box would change its copy, and the user the project.
    box: (rel: string, text: string | Buffer) => write(path.join(work, rel), text),
    user: (rel: string, text: string | Buffer) => write(at(rel), text),
    // The change at `rel`, as Task 18 lists it.
    change: async (rel: string): Promise<Change> => {
      const found = (await changes(manifest, work)).changes.find((c) => c.path === rel);
      if (!found) throw new Error(`no change at ${rel}`);
      return found;
    },
    log: (): Record<string, string>[] => {
      const file = path.join(copies, "applied.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    },
    backup: (rel: string) => path.join(root, ".tachikoma", "backups", "s1", rel),
  };
}
type World = ReturnType<typeof world>;

// A merge needs a git that runs; a test is skipped, with the reason, where there is none. On macOS, /usr/bin/git is
// there even without Apple's developer tools, and only fails when run, so git is run once (`git --version`), from the
// test's own folder with its own home and settings files, and the answer kept for the other tests.
let gitRuns: string | undefined;
function needGit(t: TestContext, w: World) {
  if (gitRuns === undefined) {
    const exe = onPath("git", w.env);
    gitRuns = "";
    if (!exe) gitRuns = "no git on PATH";
    else {
      try {
        execFileSync(exe, ["--version"], { cwd: w.dir, env: w.env, stdio: "pipe", windowsHide: true });
      } catch {
        gitRuns = `git on PATH (${exe}) does not run`;
      }
    }
  }
  if (gitRuns) t.skip(gitRuns);
}

// Everything in a folder, at any depth, without following links, so a test can tell nothing was written there.
function listing(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true }).map((d) => path.relative(folder, path.join(d.parentPath, d.name)));
}

describe("applyChange", () => {
  it("applies a changed file: the old one backed up, the change logged pending then done", async () => {
    const w = world({ "src/edit.txt": "old\n" });
    w.box("src/edit.txt", "new\n");
    expect(await applyChange(await w.change("src/edit.txt"), w.ctx)).toEqual({ path: "src/edit.txt", result: "applied" });
    expect(w.read("src/edit.txt")).toBe("new\n");
    expect(readFileSync(w.backup("src/edit.txt"), "utf8")).toBe("old\n");
    expect(w.log()).toEqual([
      { path: "src/edit.txt", state: "pending", before: sha("old\n"), after: sha("new\n"), copy: sha("new\n") },
      { path: "src/edit.txt", state: "done" },
    ]);
    // No temporary file is left beside it.
    expect(readdirSync(w.at("src"))).toEqual(["edit.txt"]);
  });

  it("applies an added file, making its folders, with nothing to back up and `before` empty", async () => {
    const w = world({ "a.txt": "a\n" });
    w.box("new/deep/added.txt", "hello\n");
    expect(await applyChange(await w.change("new/deep/added.txt"), w.ctx)).toEqual({ path: "new/deep/added.txt", result: "applied" });
    expect(w.read("new/deep/added.txt")).toBe("hello\n");
    expect(existsSync(w.at(".tachikoma"))).toBe(false);
    expect(w.log()).toEqual([
      { path: "new/deep/added.txt", state: "pending", before: "", after: sha("hello\n"), copy: sha("hello\n") },
      { path: "new/deep/added.txt", state: "done" },
    ]);
  });

  it("applies a delete when the file still matches, backed up first, with `after` empty", async () => {
    const w = world({ "gone.txt": "bye\n", "keep.txt": "k\n" });
    unlinkSync(path.join(w.ctx.work, "gone.txt"));
    expect(await applyChange(await w.change("gone.txt"), w.ctx)).toEqual({ path: "gone.txt", result: "applied" });
    expect(existsSync(w.at("gone.txt"))).toBe(false);
    expect(readFileSync(w.backup("gone.txt"), "utf8")).toBe("bye\n");
    expect(w.log()).toEqual([
      { path: "gone.txt", state: "pending", before: sha("bye\n"), after: "", copy: "" },
      { path: "gone.txt", state: "done" },
    ]);
  });

  it("gives a conflict, writing nothing, when the real file was edited since the copy", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    w.user("edit.txt", "the user's\n");
    expect(await applyChange(await w.change("edit.txt"), w.ctx)).toEqual({ path: "edit.txt", result: "conflict", why: CHANGED_SINCE });
    expect(w.read("edit.txt")).toBe("the user's\n");
    expect(existsSync(w.at(".tachikoma"))).toBe(false);
    expect(w.log()).toEqual([]);
  });

  it("gives a conflict when an added file's path was made in the real folder since", async () => {
    const w = world({ "a.txt": "a\n" });
    w.box("new.txt", "the box's\n");
    w.user("new.txt", "the user's\n");
    expect(await applyChange(await w.change("new.txt"), w.ctx)).toMatchObject({ result: "conflict", why: CHANGED_SINCE });
    expect(w.read("new.txt")).toBe("the user's\n");
  });

  it("gives a conflict, deleting nothing, when a file to delete was edited or deleted since", async () => {
    const w = world({ "edited.txt": "e\n", "deleted.txt": "d\n" });
    unlinkSync(path.join(w.ctx.work, "edited.txt"));
    unlinkSync(path.join(w.ctx.work, "deleted.txt"));
    w.user("edited.txt", "the user's\n");
    unlinkSync(w.at("deleted.txt"));
    expect(await applyChange(await w.change("edited.txt"), w.ctx)).toMatchObject({ result: "conflict", why: CHANGED_SINCE });
    expect(await applyChange(await w.change("deleted.txt"), w.ctx)).toMatchObject({ result: "conflict", why: CHANGED_SINCE });
    expect(w.read("edited.txt")).toBe("the user's\n");
  });

  it("gives a conflict when the real file is no longer a plain file, or its executable flag differs from the snapshot's", async () => {
    const w = world({ "was-file": "f\n", "flag.sh": "echo made-up\n" });
    w.box("was-file", "new\n");
    w.box("flag.sh", "echo changed\n");
    unlinkSync(w.at("was-file"));
    mkdirSync(w.at("was-file"));
    // As if the user had changed the flag: the snapshot says it was set, and the real file has none.
    const entry = w.ctx.manifest.entries["flag.sh"];
    if (entry?.type === "file") entry.exec = true;
    const flag = await w.change("flag.sh");
    expect(await applyChange(await w.change("was-file"), w.ctx)).toMatchObject({ result: "conflict", why: CHANGED_SINCE });
    expect(await applyChange(flag, w.ctx)).toMatchObject({ result: "conflict", why: CHANGED_SINCE });
    expect(w.read("flag.sh")).toBe("echo made-up\n");
  });

  it.skipIf(windows)("gives an applied file the box's executable flag (not on Windows, which has none)", async () => {
    const w = world({ "run.sh": "echo old\n", "plain.sh": "echo plain\n" });
    // Made anew with the flag set, as the box would; no file's permissions are changed.
    unlinkSync(path.join(w.ctx.work, "run.sh"));
    writeFileSync(path.join(w.ctx.work, "run.sh"), "echo new\n", { mode: 0o755 });
    writeFileSync(path.join(w.ctx.work, "added.sh"), "echo added\n", { mode: 0o755 });
    w.box("plain.sh", "echo still plain\n");
    for (const rel of ["run.sh", "added.sh", "plain.sh"]) expect(await applyChange(await w.change(rel), w.ctx)).toMatchObject({ result: "applied" });
    expect(lstatSync(w.at("run.sh")).mode & 0o100).toBe(0o100);
    expect(lstatSync(w.at("added.sh")).mode & 0o100).toBe(0o100);
    expect(lstatSync(w.at("plain.sh")).mode & 0o100).toBe(0);
  });

  it("gives a conflict when the real file changes after the first check, leaving no temporary file", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    const out = await applyChange(await w.change("edit.txt"), w.ctx, false, {
      step: (at) => {
        if (at === "written") w.user("edit.txt", "typed meanwhile\n");
      },
    });
    expect(out).toEqual({ path: "edit.txt", result: "conflict", why: CHANGED_SINCE });
    expect(w.read("edit.txt")).toBe("typed meanwhile\n");
    expect(readdirSync(w.root).sort()).toEqual([".tachikoma", "edit.txt"]);
    // The backup this apply made is removed, so a merge of the file later is not refused over it.
    expect(existsSync(w.backup("edit.txt"))).toBe(false);
  });

  it("keeps a backup an earlier apply made when a later one gives a conflict at the last check", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    const c = await w.change("edit.txt");
    await expect(applyChange(c, w.ctx, false, { step: crashAt("rename") })).rejects.toThrow("crash");
    const out = await applyChange(c, w.ctx, false, {
      step: (at) => {
        if (at === "written") w.user("edit.txt", "typed meanwhile\n");
      },
    });
    expect(out).toEqual({ path: "edit.txt", result: "conflict", why: CHANGED_SINCE });
    expect(readFileSync(w.backup("edit.txt"), "utf8")).toBe("old\n");
  });

  it("gives a conflict, keeping no backup, when the real file changes as it is backed up", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    const out = await applyChange(await w.change("edit.txt"), w.ctx, false, {
      step: (at) => {
        if (at === "checked") w.user("edit.txt", "typed meanwhile\n");
      },
    });
    expect(out).toEqual({ path: "edit.txt", result: "conflict", why: CHANGED_SINCE });
    expect(w.read("edit.txt")).toBe("typed meanwhile\n");
    expect(existsSync(w.backup("edit.txt"))).toBe(false);
    expect(w.log()).toEqual([]);
  });

  it("refuses a path that reaches .git by its short name (Windows)", async (t) => {
    const w = world({ "a.txt": "a\n" });
    mkdirSync(w.at(".git"));
    const short = shortName(w.root, ".git");
    if (!short) t.skip("no short (8.3) names here: only Windows makes them, and not on every volume");
    // A file in it, and one under folders it does not have yet, which are never made there.
    for (const rel of [`${short}/config`, `${short}/hooks/new/x`]) {
      const c: Change = { kind: "added", path: rel, binary: false, execAfter: false, ignored: false };
      w.box(c.path, "made-up\n");
      expect(await applyChange(c, w.ctx)).toEqual({ path: c.path, result: "refused", why: NEVER_APPLIED });
    }
    expect(listing(w.at(".git"))).toEqual([]);
    expect(w.log()).toEqual([]);
  });

  it("refuses a .tachikoma path and a nested .git path, whatever their spelling reaches", async () => {
    const w = world({ "a.txt": "a\n" });
    const handed: Change[] = [
      { kind: "added", path: ".tachikoma/settings.json", binary: false, execAfter: false, ignored: false },
      { kind: "changed", path: "vendor/lib/.git/config", binary: false, execBefore: false, execAfter: false, ignored: false },
      // Another spelling, which reaches `.git` on Windows and macOS (choice 104), where it is refused. On Linux it is
      // only a name, which `fold` keeps as it is, so it is left out there.
      ...(windows || process.platform === "darwin"
        ? [{ kind: "added" as const, path: "sub/.GIT/hooks/pre-commit", binary: false, execAfter: false, ignored: false }]
        : []),
    ];
    for (const c of handed) expect(await applyChange(c, w.ctx)).toEqual({ path: c.path, result: "refused", why: NEVER_APPLIED });
    expect(listing(w.root)).toEqual(["a.txt"]);
  });

  it("refuses another spelling of .git on any system when the snapshot found the project's folder ignores letter case", async () => {
    const w = world({ "a.txt": "a\n" });
    w.ctx.manifest.ignoresCase = true; // as on WSL's /mnt/c
    for (const rel of [".GIT/hooks/pre-commit", "sub/.Git/config"]) {
      const c: Change = { kind: "added", path: rel, binary: false, execAfter: false, ignored: false };
      w.box(c.path, "made-up\n");
      expect(await applyChange(c, w.ctx)).toEqual({ path: c.path, result: "refused", why: NEVER_APPLIED });
    }
    expect(listing(w.root)).toEqual(["a.txt"]);
    expect(w.log()).toEqual([]);
  });

  it("refuses links and paths whose type changed: they are applied by hand", async () => {
    const w = world({ "a.txt": "a\n" });
    const handed: Change[] = [
      { kind: "link", path: "j", after: "a.txt", ignored: false },
      { kind: "type", path: "a.txt", before: "file", after: "folder", ignored: false },
    ];
    for (const c of handed) expect(await applyChange(c, w.ctx)).toEqual({ path: c.path, result: "refused", why: BY_HAND });
    expect(listing(w.root)).toEqual(["a.txt"]);
  });

  it("refuses a change in a path git ignores (choice 109)", async () => {
    const w = world({ "a.txt": "a\n" });
    const c: Change = { kind: "added", path: "build/out.js", binary: false, execAfter: false, ignored: true };
    w.box("build/out.js", "built\n");
    const why = "git ignores this path; its changes are counted, never applied";
    expect(await applyChange(c, w.ctx)).toEqual({ path: "build/out.js", result: "refused", why });
    expect(listing(w.root)).toEqual(["a.txt"]);
  });

  it("refuses a change whose parent folder was replaced by a junction, writing nothing through it", async () => {
    const w = world({ "src/a.ts": "old\n" });
    w.box("src/a.ts", "new\n");
    const c = await w.change("src/a.ts");
    // The same file outside, so through the junction it would match its snapshot.
    writeFileSync(path.join(w.outside, "a.ts"), "old\n");
    renameSync(w.at("src"), w.at("src-was"));
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    symlinkSync(w.outside, w.at("src"), "junction");
    expect(await applyChange(c, w.ctx)).toEqual({ path: "src/a.ts", result: "refused", why: "src is a link, and apply never writes through one" });
    expect(listing(w.outside)).toEqual(["a.ts"]);
    expect(readFileSync(path.join(w.outside, "a.ts"), "utf8")).toBe("old\n");
    expect(existsSync(w.at(".tachikoma"))).toBe(false);
  });

  it("refuses a change when .tachikoma, or .tachikoma/backups, is a junction to a folder outside", async () => {
    for (const link of [".tachikoma", ".tachikoma/backups"]) {
      const w = world({ "edit.txt": "old\n" });
      w.box("edit.txt", "new\n");
      mkdirSync(path.dirname(w.at(link)), { recursive: true });
      symlinkSync(w.outside, w.at(link), "junction");
      expect(await applyChange(await w.change("edit.txt"), w.ctx)).toEqual({
        path: "edit.txt",
        result: "refused",
        why: `${link} is a link, and apply never writes through one`,
      });
      expect(listing(w.outside)).toEqual([]);
      expect(w.read("edit.txt")).toBe("old\n");
      expect(w.log()).toEqual([]);
    }
  });

  it("refuses a delete whose parent folder is a junction, deleting nothing", async () => {
    const w = world({ "lib/gone.txt": "bye\n" });
    rmTree(path.join(w.ctx.work, "lib"));
    const c = await w.change("lib/gone.txt");
    writeFileSync(path.join(w.outside, "gone.txt"), "bye\n");
    renameSync(w.at("lib"), w.at("lib-was"));
    symlinkSync(w.outside, w.at("lib"), "junction");
    expect(await applyChange(c, w.ctx)).toMatchObject({ result: "refused", why: "lib is a link, and apply never writes through one" });
    expect(readFileSync(path.join(w.outside, "gone.txt"), "utf8")).toBe("bye\n");
  });

  it("refuses a file with another name (a hard link), changing neither", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    linkSync(w.at("edit.txt"), path.join(w.outside, "same-file.txt"));
    expect(await applyChange(await w.change("edit.txt"), w.ctx)).toEqual({
      path: "edit.txt",
      result: "refused",
      why: "edit.txt has other names (hard links), so it was not replaced",
    });
    expect(w.read("edit.txt")).toBe("old\n");
    expect(readFileSync(path.join(w.outside, "same-file.txt"), "utf8")).toBe("old\n");
  });

  it("writes the backup and the pending row before the swap", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    let seen = false;
    await applyChange(await w.change("edit.txt"), w.ctx, false, {
      step: (at) => {
        if (at !== "rename") return;
        seen = true;
        expect(readFileSync(w.backup("edit.txt"), "utf8")).toBe("old\n");
        expect(w.log()).toEqual([{ path: "edit.txt", state: "pending", before: sha("old\n"), after: sha("new\n"), copy: sha("new\n") }]);
        expect(w.read("edit.txt")).toBe("old\n");
      },
    });
    expect(seen).toBe(true);
  });

  it("applies again after a crash before the rename, keeping the backup already made", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    const c = await w.change("edit.txt");
    await expect(applyChange(c, w.ctx, false, { step: crashAt("rename") })).rejects.toThrow("crash");
    expect(await applyChange(c, w.ctx)).toEqual({ path: "edit.txt", result: "applied" });
    expect(w.read("edit.txt")).toBe("new\n");
    expect(readFileSync(w.backup("edit.txt"), "utf8")).toBe("old\n");
  });

  it("refuses a change whose backup's name holds something else", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    mkdirSync(path.dirname(w.backup("edit.txt")), { recursive: true });
    writeFileSync(w.backup("edit.txt"), "not this file's\n");
    expect(await applyChange(await w.change("edit.txt"), w.ctx)).toEqual({
      path: "edit.txt",
      result: "refused",
      why: ".tachikoma/backups/s1/edit.txt is already there and is not this file's backup; move it, then apply again",
    });
    expect(w.read("edit.txt")).toBe("old\n");
    expect(readFileSync(w.backup("edit.txt"), "utf8")).toBe("not this file's\n");
  });
});

describe("applyChange's merge", () => {
  it("applies a clean merge of the box's change and the user's, backed up and logged", async (t) => {
    const w = world({ "x.txt": "one\ntwo\nthree\n" });
    needGit(t, w);
    w.box("x.txt", "ONE\ntwo\nthree\n");
    w.user("x.txt", "one\ntwo\nTHREE\n");
    const c = await w.change("x.txt");
    expect(await applyChange(c, w.ctx)).toMatchObject({ result: "conflict", why: CHANGED_SINCE });
    expect(await applyChange(c, w.ctx, true, { env: w.env })).toEqual({ path: "x.txt", result: "applied" });
    expect(w.read("x.txt")).toBe("ONE\ntwo\nTHREE\n");
    expect(readFileSync(w.backup("x.txt"), "utf8")).toBe("one\ntwo\nTHREE\n");
    expect(w.log()).toEqual([
      { path: "x.txt", state: "pending", before: sha("one\ntwo\nTHREE\n"), after: sha("ONE\ntwo\nTHREE\n"), copy: sha("ONE\ntwo\nthree\n") },
      { path: "x.txt", state: "done" },
    ]);
    // The merge's own folder, in the copy's folder, is gone.
    expect(readdirSync(w.copies).sort()).toEqual(["applied.jsonl", "base", "manifest.json", "work"]);
  });

  it("stays applied when the merge's own folder cannot be removed after", async (t) => {
    const w = world({ "x.txt": "one\ntwo\nthree\n" });
    needGit(t, w);
    w.box("x.txt", "ONE\ntwo\nthree\n");
    w.user("x.txt", "one\ntwo\nTHREE\n");
    // A file the merge did not make, put in its folder once the file is swapped in, so the folder cannot be removed,
    // as when another program briefly holds a file there on Windows.
    const step = (at: string) => {
      if (at !== "done") return;
      const folder = readdirSync(w.copies).find((name) => name.startsWith("merge-"))!;
      writeFileSync(path.join(w.copies, folder, "held"), "");
    };
    expect(await applyChange(await w.change("x.txt"), w.ctx, true, { env: w.env, step })).toEqual({ path: "x.txt", result: "applied" });
    expect(w.read("x.txt")).toBe("ONE\ntwo\nTHREE\n");
  });

  it("merges an added file the user also made, from an empty start", async (t) => {
    const w = world({ "a.txt": "a\n" });
    needGit(t, w);
    w.box("new.txt", "same\n");
    w.user("new.txt", "same\n");
    expect(await applyChange(await w.change("new.txt"), w.ctx, true, { env: w.env })).toEqual({ path: "new.txt", result: "applied" });
    expect(w.read("new.txt")).toBe("same\n");
  });

  it("writes a conflicting merge's markers beside the file, which is left as it was", async (t) => {
    const w = world({ "x.txt": "one\ntwo\n" });
    needGit(t, w);
    w.box("x.txt", "box\ntwo\n");
    w.user("x.txt", "user\ntwo\n");
    expect(await applyChange(await w.change("x.txt"), w.ctx, true, { env: w.env })).toEqual({
      path: "x.txt",
      result: "conflict",
      mergedTo: "x.txt.tachikoma-merge",
    });
    expect(w.read("x.txt")).toBe("user\ntwo\n");
    const markers = w.read("x.txt.tachikoma-merge");
    expect(markers).toMatch(/^<<<<<<< your folder\nuser\n=======\nbox\n>>>>>>> the box's copy\ntwo\n$/);
    expect(w.log()).toEqual([]);
  });

  it("writes nothing when the markers file's name is taken", async (t) => {
    const w = world({ "x.txt": "one\n" });
    needGit(t, w);
    w.box("x.txt", "box\n");
    w.user("x.txt", "user\n");
    w.user("x.txt.tachikoma-merge", "the user's own\n");
    expect(await applyChange(await w.change("x.txt"), w.ctx, true, { env: w.env })).toEqual({
      path: "x.txt",
      result: "conflict",
      why: "x.txt.tachikoma-merge already exists; move it, then merge again",
    });
    expect(w.read("x.txt.tachikoma-merge")).toBe("the user's own\n");
    expect(w.read("x.txt")).toBe("user\n");
    // A link under that name is taken too, and nothing is written through it.
    unlinkSync(w.at("x.txt.tachikoma-merge"));
    symlinkSync(w.outside, w.at("x.txt.tachikoma-merge"), "junction");
    const again = await applyChange(await w.change("x.txt"), w.ctx, true, { env: w.env });
    expect(again).toMatchObject({ result: "conflict", why: "x.txt.tachikoma-merge already exists; move it, then merge again" });
    expect(listing(w.outside)).toEqual([]);
  });

  it("never merges a binary file", async () => {
    const w = world({ "pic.bin": `p${ZERO}1` });
    w.box("pic.bin", `p${ZERO}2`);
    w.user("pic.bin", `p${ZERO}3`);
    const c = await w.change("pic.bin");
    for (const merge of [false, true]) {
      expect(await applyChange(c, w.ctx, merge, { env: w.env })).toEqual({ path: "pic.bin", result: "conflict", why: "a binary file; resolve it by hand" });
    }
    expect(readFileSync(w.at("pic.bin"))).toEqual(Buffer.from(`p${ZERO}3`));
  });

  it("cannot merge a file deleted on one side", async () => {
    const w = world({ "x.txt": "one\n", "y.txt": "y\n" });
    unlinkSync(path.join(w.ctx.work, "x.txt"));
    w.user("x.txt", "user\n");
    w.box("y.txt", "box\n");
    unlinkSync(w.at("y.txt"));
    for (const rel of ["x.txt", "y.txt"]) {
      expect(await applyChange(await w.change(rel), w.ctx, true, { env: w.env })).toEqual({
        path: rel,
        result: "conflict",
        why: "deleted on one side, or no longer a file; resolve it by hand",
      });
    }
    expect(w.read("x.txt")).toBe("user\n");
  });

  it("reads a git that fails without merging as failed, not as a conflict, and writes no markers", async () => {
    const w = world({ "x.txt": "one\n" });
    w.box("x.txt", "box\n");
    w.user("x.txt", "user\n");
    // As macOS's /usr/bin/git does without Apple's developer tools: it prints an error and exits 1, leaving the files.
    // A stand-in for the git run, as no fake program is planted.
    const run = async () => ({ code: 1, err: "xcrun: error: made-up missing developer tools\n" });
    expect(await applyChange(await w.change("x.txt"), w.ctx, true, { env: w.env, git: run })).toEqual({
      path: "x.txt",
      result: "conflict",
      why: "git merge-file failed: xcrun: error: made-up missing developer tools",
    });
    expect(existsSync(w.at("x.txt.tachikoma-merge"))).toBe(false);
    expect(w.read("x.txt")).toBe("user\n");
  });

  it("says so plainly when git is not installed", async () => {
    const w = world({ "x.txt": "one\n" });
    w.box("x.txt", "box\n");
    w.user("x.txt", "user\n");
    const empty = path.join(w.dir, "no-programs");
    mkdirSync(empty);
    expect(await applyChange(await w.change("x.txt"), w.ctx, true, { env: { ...w.env, PATH: empty } })).toEqual({
      path: "x.txt",
      result: "conflict",
      why: "git was not found, so it cannot be merged; resolve it by hand",
    });
  });
});

describe("appliedSoFar", () => {
  it("is empty before anything is applied", () => {
    const w = world({ "a.txt": "a\n" });
    return expect(appliedSoFar("s1", w.data)).resolves.toEqual([]);
  });

  it("reports a crash right before the rename as not applied", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    await expect(applyChange(await w.change("edit.txt"), w.ctx, false, { step: crashAt("rename") })).rejects.toThrow("crash");
    expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "edit.txt", result: "skipped", why: "not applied" }]);
  });

  it("reports a crash right after the rename, before the done row, as applied", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    await expect(applyChange(await w.change("edit.txt"), w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
    expect(w.log().map((r) => r.state)).toEqual(["pending"]);
    expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "edit.txt", result: "applied" }]);
  });

  it("reports a crash between two files: the first two applied, the third never started", async () => {
    const w = world({ "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "g\n" });
    w.box("a.txt", "A\n");
    w.box("b.txt", "B\n");
    unlinkSync(path.join(w.ctx.work, "gone.txt"));
    await applyChange(await w.change("a.txt"), w.ctx);
    await expect(applyChange(await w.change("gone.txt"), w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
    expect(await appliedSoFar("s1", w.data)).toEqual([
      { path: "a.txt", result: "applied" },
      { path: "gone.txt", result: "applied" },
    ]);
  });

  it("reports a pending file the user edited since as changed since, and leaves it alone", async () => {
    const w = world({ "edit.txt": "old\n" });
    w.box("edit.txt", "new\n");
    await expect(applyChange(await w.change("edit.txt"), w.ctx, false, { step: crashAt("rename") })).rejects.toThrow("crash");
    w.user("edit.txt", "the user's\n");
    expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "edit.txt", result: "conflict", why: "changed since" }]);
    expect(w.read("edit.txt")).toBe("the user's\n");
  });

  it("passes over a half-written last line", async () => {
    const w = world({ "a.txt": "a\n" });
    w.box("a.txt", "A\n");
    await applyChange(await w.change("a.txt"), w.ctx);
    writeFileSync(path.join(w.copies, "applied.jsonl"), `${readFileSync(path.join(w.copies, "applied.jsonl"), "utf8")}{"path":"b.t`);
    expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "a.txt", result: "applied" }]);
  });
});

// Release 13a, piece 2b-35: a file applied once is listed again when the copy's file is no longer what was applied from
// it, as after a writer's changes were merged into the copy, and is applied over what the first apply put there, but
// never over an edit the user made since.
describe("a copy's file that changed after it was applied", () => {
  const review = (w: World) => toReview(w.ctx.manifest, w.copies, "s1");
  const paths = async (w: World) => (await review(w)).changes.map((c) => `${c.kind} ${c.path}`);
  // Everything the review lists applied, deletes first, as the review applies it.
  async function applyAll(w: World, merge = false) {
    const listed = (await review(w)).changes;
    const outs: Outcome[] = [];
    for (const c of [...listed.filter((c) => c.kind === "deleted"), ...listed.filter((c) => c.kind !== "deleted")]) outs.push(await applyChange(c, w.ctx, merge, { env: w.env }));
    return outs;
  }
  const gone = (w: World, rel: string) => unlinkSync(path.join(w.ctx.work, rel));
  const text = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

  // `first`: what the copy did before the first apply, `then` after it; `listed`: the row the review then gives; `after`:
  // the project's file once that is applied, undefined for none.
  const cases: { name: string; first: (w: World) => void; then: (w: World) => void; listed: string; after?: string; backup?: string }[] = [
    { name: "changed, and changed again", first: (w) => w.box("a.txt", "one\n"), then: (w) => w.box("a.txt", "two\n"), listed: "changed a.txt", after: "two\n", backup: "a\n" },
    { name: "changed, then deleted", first: (w) => w.box("a.txt", "one\n"), then: (w) => gone(w, "a.txt"), listed: "deleted a.txt", backup: "a\n" },
    { name: "changed, then as the snapshot had it", first: (w) => w.box("a.txt", "one\n"), then: (w) => w.box("a.txt", "a\n"), listed: "changed a.txt", after: "a\n", backup: "a\n" },
    { name: "deleted, then made again with other text", first: (w) => gone(w, "a.txt"), then: (w) => w.box("a.txt", "two\n"), listed: "changed a.txt", after: "two\n", backup: "a\n" },
    { name: "deleted, then made again as it was", first: (w) => gone(w, "a.txt"), then: (w) => w.box("a.txt", "a\n"), listed: "added a.txt", after: "a\n", backup: "a\n" },
    { name: "added, then changed", first: (w) => w.box("a.txt.new", "one\n"), then: (w) => w.box("a.txt.new", "two\n"), listed: "added a.txt.new", after: "two\n", backup: "one\n" },
    { name: "added, then deleted", first: (w) => w.box("a.txt.new", "one\n"), then: (w) => gone(w, "a.txt.new"), listed: "deleted a.txt.new", backup: "one\n" },
  ];
  it.each(cases)("is listed again and applied: $name", async ({ first, then, listed, after, backup }) => {
    const w = world({ "a.txt": "a\n", "z.txt": "z\n" });
    const rel = listed.split(" ")[1]!;
    first(w);
    expect(await applyAll(w)).toEqual([{ path: rel, result: "applied" }]);
    expect(await paths(w)).toEqual([]);
    then(w);
    w.box("z.txt", "Z\n"); // another change, never applied, which sorts after it
    expect(await paths(w)).toEqual([listed, "changed z.txt"]);
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "applied"]);
    expect(text(w.at(rel))).toBe(after);
    expect(text(w.backup(rel))).toBe(backup); // the first one made is kept
    expect(await paths(w)).toEqual([]);
    expect(await appliedSoFar("s1", w.data)).toEqual([
      { path: rel, result: "applied" },
      { path: "z.txt", result: "applied" },
    ]);
  });

  it("is listed again, to be applied by hand, once it is a link or a folder", async () => {
    const w = world({ "a.txt": "a\n", "b.txt": "b\n" });
    w.box("a.txt", "one\n");
    w.box("b.txt", "one\n");
    w.box("n/c.txt", "one\n");
    await applyAll(w);
    gone(w, "a.txt");
    symlinkSync(w.outside, path.join(w.ctx.work, "a.txt"), "junction");
    gone(w, "b.txt");
    mkdirSync(path.join(w.ctx.work, "b.txt"));
    // A folder the copy made, now a link: what is under it is not looked at.
    rmTree(path.join(w.ctx.work, "n"));
    symlinkSync(w.outside, path.join(w.ctx.work, "n"), "junction");
    expect(await paths(w)).toEqual(["type a.txt", "type b.txt", "link n"]);
    expect((await applyAll(w)).map((o) => o.why)).toEqual([BY_HAND, BY_HAND, BY_HAND]);
    expect([w.read("a.txt"), w.read("b.txt"), w.read("n/c.txt")]).toEqual(["one\n", "one\n", "one\n"]);
  });

  it.skipIf(windows)("is listed again when only its executable flag changed (not on Windows, which has none)", async () => {
    const w = world({ "run.sh": "echo old\n" });
    const file = path.join(w.ctx.work, "run.sh");
    // Made anew with or without the flag, as the box would; no file's permissions are changed.
    const make = (mode: number) => (unlinkSync(file), writeFileSync(file, "echo new\n", { mode }));
    make(0o755);
    await applyAll(w);
    expect(await paths(w)).toEqual([]);
    make(0o644);
    expect(await paths(w)).toEqual(["changed run.sh"]);
    expect(await applyAll(w)).toEqual([{ path: "run.sh", result: "applied" }]);
    expect(lstatSync(w.at("run.sh")).mode & 0o100).toBe(0);
    expect(await paths(w)).toEqual([]);
  });

  it("is not listed again after a merge by git, until it changes; then the user's side is never written over", async (t) => {
    const w = world({ "x.txt": "one\ntwo\nthree\n" });
    needGit(t, w);
    w.box("x.txt", "ONE\ntwo\nthree\n");
    w.user("x.txt", "one\ntwo\nTHREE\n");
    expect(await applyAll(w, true)).toEqual([{ path: "x.txt", result: "applied" }]);
    expect(await paths(w)).toEqual([]);
    w.box("x.txt", "ONE\nTWO\nthree\n");
    expect(await paths(w)).toEqual(["changed x.txt"]);
    expect(await applyAll(w)).toEqual([{ path: "x.txt", result: "conflict", why: CHANGED_SINCE }]);
    expect(await applyAll(w, true)).toEqual([{ path: "x.txt", result: "conflict", mergedTo: "x.txt.tachikoma-merge" }]);
    expect(w.read("x.txt")).toBe("ONE\ntwo\nTHREE\n");
  });

  it("is a conflict when the user edited it since the first apply, put it back as it was, or deleted it", async () => {
    const w = world({ "edited.txt": "a\n", "back.txt": "a\n", "deleted.txt": "a\n", "gone.txt": "a\n" });
    for (const rel of ["edited.txt", "back.txt", "deleted.txt", "gone.txt"]) w.box(rel, "one\n");
    await applyAll(w);
    for (const rel of ["edited.txt", "back.txt", "deleted.txt"]) w.box(rel, "two\n");
    gone(w, "gone.txt");
    w.user("edited.txt", "one, and the user's\n");
    w.user("back.txt", "a\n");
    unlinkSync(w.at("deleted.txt"));
    w.user("gone.txt", "one, and the user's\n");
    const logged = w.log().length;
    expect(await applyAll(w)).toEqual(["gone.txt", "back.txt", "deleted.txt", "edited.txt"].map((rel) => ({ path: rel, result: "conflict", why: CHANGED_SINCE })));
    expect([text(w.at("edited.txt")), text(w.at("back.txt")), text(w.at("deleted.txt")), text(w.at("gone.txt"))]).toEqual(["one, and the user's\n", "a\n", undefined, "one, and the user's\n"]);
    expect(w.log().length).toBe(logged);
  });

  // The snapshot's file is no base for this merge: git would take a line the copy has put back since as one the project
  // alone changed, and say it was merged.
  it("is merged with markers wherever the user's file and the copy's differ, a line the copy put back among them", async (t) => {
    const w = world({ "x.txt": "1\n2\n3\n4\n5\n" });
    needGit(t, w);
    w.box("x.txt", "one\n2\n3\n4\n5\n");
    await applyAll(w);
    w.box("x.txt", "1\n2\n3\n4\n5\n");
    w.user("x.txt", "one\n2\n3\n4\nfive\n");
    expect(await applyAll(w, true)).toEqual([{ path: "x.txt", result: "conflict", mergedTo: "x.txt.tachikoma-merge" }]);
    expect(w.read("x.txt")).toBe("one\n2\n3\n4\nfive\n");
    const markers = w.read("x.txt.tachikoma-merge");
    for (const line of ["one", "1", "five", "5"]) expect(markers.split("\n")).toContain(line);
  });

  it("is listed again after a crash in its second apply before the swap, and not after one past it", async () => {
    for (const [step, listed] of [["rename", ["changed a.txt"]], ["done", []]] as const) {
      const w = world({ "a.txt": "a\n" });
      w.box("a.txt", "one\n");
      await applyAll(w);
      w.box("a.txt", "two\n");
      const [c] = (await review(w)).changes;
      await expect(applyChange(c!, w.ctx, false, { step: crashAt(step) })).rejects.toThrow("crash");
      expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "a.txt", result: "applied" }]); // the first apply's, or both
      expect(await paths(w)).toEqual(listed);
      w.box("a.txt", "three\n");
      expect(await applyAll(w)).toEqual([{ path: "a.txt", result: "applied" }]);
      expect(w.read("a.txt")).toBe("three\n");
      expect(await paths(w)).toEqual([]);
    }
  });

  it("is applied after two crashes, the first past its first apply's swap, the second before its second's", async () => {
    const w = world({ "a.txt": "a\n" });
    for (const [text, step] of [["one\n", "done"], ["two\n", "rename"]] as const) {
      w.box("a.txt", text);
      const [c] = (await review(w)).changes;
      await expect(applyChange(c!, w.ctx, false, { step: crashAt(step) })).rejects.toThrow("crash");
    }
    expect(w.read("a.txt")).toBe("one\n");
    expect(await applyAll(w)).toEqual([{ path: "a.txt", result: "applied" }]);
    expect(w.read("a.txt")).toBe("two\n");
  });

  it("is listed, and never written over the user's, when a crash and the user's edit leave untold what its second apply did", async () => {
    const w = world({ "a.txt": "a\n" });
    w.box("a.txt", "one\n");
    await applyAll(w);
    w.box("a.txt", "two\n");
    const [c] = (await review(w)).changes;
    await expect(applyChange(c!, w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
    w.user("a.txt", "the user's\n");
    w.box("a.txt", "one\n"); // what the first apply applied
    expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "a.txt", result: "conflict", why: "changed since" }]);
    expect(await paths(w)).toEqual(["changed a.txt"]);
    w.user("a.txt", "a\n");
    expect(await applyAll(w)).toEqual([{ path: "a.txt", result: "conflict", why: CHANGED_SINCE }]);
  });

  it("stays left out when the log is an earlier version's, which does not say what the copy held", async () => {
    const w = world({ "a.txt": "a\n", "b.txt": "b\n" });
    w.box("a.txt", "one\n");
    w.box("n.txt", "one\n");
    w.user("a.txt", "one\n");
    w.user("n.txt", "one\n");
    const rows = [
      { path: "a.txt", state: "pending", before: sha("a\n"), after: sha("one\n") },
      { path: "a.txt", state: "done" },
      { path: "n.txt", state: "pending", before: "", after: sha("one\n") },
    ];
    writeFileSync(path.join(w.copies, "applied.jsonl"), `${rows.map((r) => JSON.stringify(r)).join("\n")}\n{"path":"b.t`);
    w.box("b.txt", "B\n");
    expect(await paths(w)).toEqual(["changed b.txt"]);
    w.box("a.txt", "two\n");
    gone(w, "n.txt");
    expect(await paths(w)).toEqual(["changed b.txt"]);
  });

  // Where names differ only in letter case, a disk that ignores it finds the new file under the old name too; where both
  // names can be there, the same rows are right, as only one is.
  const rename = (w: World, from: string, to: string) => renameSync(path.join(w.ctx.work, from), path.join(w.ctx.work, to));
  const names = (w: World) => readdirSync(w.root).filter((name) => name !== ".tachikoma");

  it("keeps the project's file when one renamed only in letter case changes after it was applied", async () => {
    const w = world({ "Readme.md": "a\n" });
    rename(w, "Readme.md", "README.md");
    expect(await paths(w)).toEqual(["added README.md", "deleted Readme.md"]);
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "applied"]);
    expect(await paths(w)).toEqual([]);
    w.box("README.md", "two\n");
    expect(await paths(w)).toEqual(["added README.md"]);
    expect(await applyAll(w)).toEqual([{ path: "README.md", result: "applied" }]);
    expect(names(w)).toEqual(["README.md"]);
    expect(w.read("README.md")).toBe("two\n");
    expect(await paths(w)).toEqual([]);
  });

  it("keeps the project's files when a folder renamed only in letter case has one change after it was applied", async () => {
    const w = world({ "src/a.txt": "a\n", "src/b.txt": "b\n" });
    rename(w, "src", "Src");
    await applyAll(w);
    expect(await paths(w)).toEqual([]);
    w.box("Src/a.txt", "two\n");
    expect(await paths(w)).toEqual(["added Src/a.txt"]);
    expect(await applyAll(w)).toEqual([{ path: "Src/a.txt", result: "applied" }]);
    expect([w.read("Src/a.txt"), w.read("Src/b.txt")]).toEqual(["two\n", "b\n"]);
    expect(await paths(w)).toEqual([]);
  });

  it("is renamed in the project when an added file applied before is renamed only in letter case, its text changed or not", async () => {
    for (const text of ["one\n", "two\n"]) {
      const w = world({});
      w.box("new.txt", "one\n");
      await applyAll(w);
      rename(w, "new.txt", "New.txt");
      w.box("New.txt", text);
      expect(await paths(w)).toEqual(["added New.txt", "deleted new.txt"]);
      expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "applied"]);
      expect(names(w)).toEqual(["New.txt"]);
      expect(w.read("New.txt")).toBe(text);
      expect(await paths(w)).toEqual([]);
    }
  });

  it("is renamed back in the project when the copy takes back a rename in letter case that was applied", async () => {
    for (const text of ["a\n", "two\n"]) {
      const w = world({ "Readme.md": "a\n" });
      rename(w, "Readme.md", "README.md");
      await applyAll(w);
      rename(w, "README.md", "Readme.md");
      w.box("Readme.md", text);
      expect(await paths(w)).toEqual(["deleted README.md", `${text === "a\n" ? "added" : "changed"} Readme.md`]);
      expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "applied"]);
      expect(names(w)).toEqual(["Readme.md"]);
      expect(w.read("Readme.md")).toBe(text);
      expect(await paths(w)).toEqual([]);
    }
  });

  // Whether the test's disk ignores letter case, as Windows' and macOS's do: the project then holds one file for both names.
  const oneName = (w: World) => existsSync(path.join(w.copies, "WORK"));

  it("is not deleted under its old name once a rename in letter case was applied without the delete", async (t) => {
    for (const had of [true, false]) {
      const w = world(had ? { "new.txt": "a\n" } : {});
      needGit(t, w);
      w.box("new.txt", "one\n");
      await applyAll(w);
      rename(w, "new.txt", "New.txt");
      expect(await paths(w)).toEqual(["added New.txt", "deleted new.txt"]);
      if (existsSync(w.backup("new.txt"))) unlinkSync(w.backup("new.txt")); // moved, as a refusal over it asks
      const [added] = (await review(w)).changes; // the delete skipped, or failed as another program held the file
      expect(await applyChange(added!, w.ctx, true, { env: w.env })).toEqual({ path: "New.txt", result: "applied" });
      expect(await paths(w)).toEqual(oneName(w) ? [] : ["deleted new.txt"]);
      await applyAll(w);
      expect(w.read("New.txt")).toBe("one\n");
      // Gone from the copy too, it is a delete again.
      gone(w, "New.txt");
      expect(await paths(w)).toContain("deleted New.txt");
      await applyAll(w);
      expect(names(w)).toEqual([]);
    }
  });

  // Release 13a, piece 2b-36: the same for a delete never applied before, the file's text unchanged by the rename.
  it("is not deleted under its old name after a crash right after the delete half of a rename in letter case", async () => {
    const w = world({ "Readme.md": "a\n", "z.txt": "z\n" });
    rename(w, "Readme.md", "README.md");
    w.box("z.txt", "Z\n");
    w.user("z.txt", "the user's\n"); // a conflict, which keeps the copy open
    await expect(applyChange(await w.change("Readme.md"), w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
    expect(await paths(w)).toEqual(["added README.md", "changed z.txt"]);
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "conflict"]);
    expect(await paths(w)).toEqual(["changed z.txt"]);
    await applyAll(w);
    expect(names(w)).toEqual(["README.md", "z.txt"]);
    expect(w.read("README.md")).toBe("a\n");
  });

  it("is not deleted under its old name when that delete was skipped and the new name merged in", async (t) => {
    const w = world({ "Readme.md": "a\n" });
    needGit(t, w);
    rename(w, "Readme.md", "README.md");
    expect(await applyChange(await w.change("README.md"), w.ctx, true, { env: w.env })).toEqual({ path: "README.md", result: "applied" });
    expect(await paths(w)).toEqual(oneName(w) ? [] : ["deleted Readme.md"]);
    await applyAll(w);
    expect(w.read("README.md")).toBe("a\n");
    expect(names(w).length).toBe(1);
  });

  it("is not deleted under its old name when a second apply was cut, of the old name or the new, and the user put the file back since", async () => {
    for (const cut of ["old", "new"]) {
      const w = world({ "new.txt": "a\n" });
      if (cut === "old") {
        w.box("new.txt", "one\n");
        await applyAll(w);
      }
      rename(w, "new.txt", "New.txt");
      w.box("New.txt", "one\n");
      const [added, deleted] = (await review(w)).changes;
      await expect(applyChange(deleted!, w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
      expect(await applyChange(added!, w.ctx)).toEqual({ path: "New.txt", result: "applied" });
      if (cut === "new") {
        w.box("New.txt", "two\n");
        const again = (await review(w)).changes.find((c) => c.path === "New.txt");
        await expect(applyChange(again!, w.ctx, false, { step: crashAt("rename") })).rejects.toThrow("crash");
      }
      w.user("New.txt", "a\n"); // as the snapshot had it, which a delete of the old name takes
      expect(await paths(w)).toEqual(cut === "new" ? ["added New.txt"] : []);
      await applyAll(w);
      expect(w.read("New.txt")).toBe("a\n");
    }
  });

  it("is still deleted under its old name when the copy has the new name no more and an earlier version's log says nothing of it", async (t) => {
    const w = world({ "Readme.md": "a\n" });
    needGit(t, w);
    w.ctx.manifest.ignoresCase = oneName(w);
    rename(w, "Readme.md", "README.md");
    expect(await applyChange(await w.change("README.md"), w.ctx, true, { env: w.env })).toEqual({ path: "README.md", result: "applied" });
    writeFileSync(path.join(w.copies, "applied.jsonl"), w.log().map(({ copy, ...row }) => `${JSON.stringify(row)}\n`).join(""));
    gone(w, "README.md");
    expect(await paths(w)).toEqual(["deleted Readme.md"]);
    await applyAll(w);
    expect(names(w)).toEqual(oneName(w) ? [] : ["README.md"]);
  });

  it("is kept when the copy takes back a rename in letter case whose delete was never made, skipped or the file deleted by the user", async (t) => {
    for (const [by, from, to] of [["skip", "Readme.md", "README.md"], ["user", "Readme.md", "README.md"], ["skip", "src/a.md", "Src/a.md"]] as const) {
      const w = world({ [from]: "a\n" });
      needGit(t, w);
      const [old, now] = [from.split("/")[0]!, to.split("/")[0]!];
      rename(w, old, now);
      if (by === "user") unlinkSync(w.at(from));
      expect(await applyChange(await w.change(to), w.ctx, true, { env: w.env })).toEqual({ path: to, result: "applied" });
      rename(w, now, old);
      expect(await paths(w)).toEqual(oneName(w) ? [] : [`deleted ${to}`]);
      // A change of the copy's after it is applied as any other.
      w.box(from, "two\n");
      expect(await paths(w)).toEqual(oneName(w) ? [`changed ${from}`] : [`deleted ${to}`, `changed ${from}`]);
      await applyAll(w);
      if (oneName(w) || by === "skip") expect(w.read(from)).toBe("two\n");
      if (!oneName(w)) expect(existsSync(w.at(to))).toBe(false);
    }
  });

  it("is not deleted when its name, or its folder's, in other letter case is a path to be applied by hand", async () => {
    for (const rel of ["A.TXT", "A.TXT/in.txt"])
      for (const ignoresCase of [true, false]) {
        const w = world({ "a.txt": "a\n" });
        w.ctx.manifest.ignoresCase = ignoresCase;
        gone(w, "a.txt");
        unlinkSync(w.at("a.txt")); // by the user, so its delete is a conflict and never begun
        w.box(rel, "one\n");
        expect(await applyChange(await w.change(rel), w.ctx)).toEqual({ path: rel, result: "applied" });
        if (rel === "A.TXT") gone(w, rel);
        else rmTree(path.join(w.ctx.work, "A.TXT"));
        w.box("a.txt/in.txt", "one\n");
        expect(await paths(w)).toEqual(ignoresCase ? ["type a.txt"] : [`deleted ${rel}`, "type a.txt"]);
        if (!ignoresCase) continue; // the test's own disk may not tell the two apart
        await applyAll(w);
        expect(w.read(rel)).toBe("one\n");
      }
  });

  it("is listed as deleted again when its second apply, a delete, was cut before the swap, and is a conflict once the user edits it", async () => {
    for (const [step, mine, listed, outcome] of [
      ["rename", undefined, ["deleted a.txt"], "applied"],
      ["rename", "the user's\n", ["deleted a.txt"], "conflict"],
      ["done", undefined, [], undefined],
      ["done", "a\n", ["deleted a.txt"], "conflict"], // as the snapshot had it
    ] as const) {
      const w = world({ "a.txt": "a\n" });
      w.box("a.txt", "one\n");
      await applyAll(w);
      gone(w, "a.txt");
      const [c] = (await review(w)).changes;
      await expect(applyChange(c!, w.ctx, false, { step: crashAt(step) })).rejects.toThrow("crash");
      if (mine !== undefined) w.user("a.txt", mine);
      expect(await paths(w)).toEqual(listed);
      expect((await applyAll(w)).map((o) => o.result)).toEqual(outcome === undefined ? [] : [outcome]);
      expect(text(w.at("a.txt"))).toBe(mine);
      expect(text(w.backup("a.txt"))).toBe("a\n");
    }
  });

  // The project and the copy can be on two kinds of disk, as with WSL and a project on /mnt/c: the project's is the one
  // that counts, as the snapshot recorded it.
  it("is listed as deleted under its old name only where the project's folder tells letter case apart, whatever the copy's does", async (t) => {
    for (const [ignoresCase, listed] of [[true, []], [false, ["deleted Readme.md"]]] as const) {
      const w = world({ "Readme.md": "a\n" });
      needGit(t, w);
      w.ctx.manifest.ignoresCase = ignoresCase;
      rename(w, "Readme.md", "README.md");
      expect(await applyChange(await w.change("README.md"), w.ctx, true, { env: w.env })).toEqual({ path: "README.md", result: "applied" });
      expect(await paths(w)).toEqual(listed);
      rename(w, "README.md", "Readme.md"); // taken back
      expect(await paths(w)).toEqual(ignoresCase ? [] : ["deleted README.md"]);
    }
  });

  it("is deleted beside a file whose name differs only in letter case, where both can be there", async (t) => {
    if (oneName(world({}))) t.skip("this test's folder ignores letter case");
    const w = world({ "a.txt": "a\n", "A.txt": "A\n" });
    w.box("A.txt", "one\n");
    expect(await applyAll(w)).toEqual([{ path: "A.txt", result: "applied" }]);
    gone(w, "a.txt");
    expect(await paths(w)).toEqual(["deleted a.txt"]);
    expect(await applyAll(w)).toEqual([{ path: "a.txt", result: "applied" }]);
    expect(names(w)).toEqual(["A.txt"]);
  });

  // As when the project is on WSL's /mnt/c and one folder in it tells letter case apart. The Kelvin sign is a K in lower
  // case only, so that most folders which ignore letter case hold both names too.
  it("is deleted beside another file of the snapshot whose name is the same in lower case", async (t) => {
    const both = ["k.txt", "\u212a.txt"];
    for (const [rel, other] of [both, [...both].reverse()] as [string, string][]) {
      const w = world({ [rel]: "one\n", [other]: "two\n" });
      if (names(w).length !== 2) t.skip("this test's folder holds one file for both names");
      w.ctx.manifest.ignoresCase = true;
      gone(w, rel);
      expect(await paths(w)).toEqual([`deleted ${rel}`]);
      expect(await applyAll(w)).toEqual([{ path: rel, result: "applied" }]);
      expect(names(w)).toEqual([other]);
      expect(w.read(other)).toBe("two\n");
    }
  });

  it("is listed as deleted once, not for ever, when a folder is at its path", async () => {
    const w = world({});
    w.box("new", "one\n");
    await applyAll(w);
    gone(w, "new");
    w.box("new/in.txt", "in\n");
    expect(await paths(w)).toEqual(["deleted new", "added new/in.txt"]);
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "applied"]);
    expect(w.read("new/in.txt")).toBe("in\n");
    expect(await paths(w)).toEqual([]);
  });

  it("is not listed for ever when a crash cut its delete and a folder was put at its path since", async () => {
    const w = world({});
    w.box("new", "one\n");
    await applyAll(w);
    gone(w, "new");
    w.box("new/in.txt", "in\n");
    const [deleted] = (await review(w)).changes;
    await expect(applyChange(deleted!, w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
    await applyAll(w);
    expect(w.read("new/in.txt")).toBe("in\n");
    expect(await paths(w)).toEqual([]);
  });

  it("is taken as deleted while the user's own folder is at its path, its first delete never made, and is listed once the file is back", async () => {
    const w = world({ "a.txt": "a\n" });
    gone(w, "a.txt");
    await expect(applyChange(await w.change("a.txt"), w.ctx, false, { step: crashAt("rename") })).rejects.toThrow("crash");
    expect(await paths(w)).toEqual(["deleted a.txt"]);
    unlinkSync(w.at("a.txt"));
    w.user("a.txt/mine.txt", "the user's\n");
    expect(await paths(w)).toEqual([]);
    expect(await applyAll(w)).toEqual([]);
    expect(w.read("a.txt/mine.txt")).toBe("the user's\n");
    rmTree(w.at("a.txt"));
    w.user("a.txt", "a\n");
    expect(await paths(w)).toEqual(["deleted a.txt"]);
  });

  it("is still listed, and nothing done through it, when a link to a folder is where a delete was begun", async () => {
    const w = world({ "a.txt": "a\n" });
    gone(w, "a.txt");
    await expect(applyChange(await w.change("a.txt"), w.ctx, false, { step: crashAt("done") })).rejects.toThrow("crash");
    writeFileSync(path.join(w.outside, "kept.txt"), "outside\n");
    symlinkSync(w.outside, w.at("a.txt"), "junction");
    expect(await appliedSoFar("s1", w.data)).toEqual([{ path: "a.txt", result: "conflict", why: "changed since" }]);
    expect(await paths(w)).toEqual(["deleted a.txt"]);
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["refused"]);
    expect(lstatSync(w.at("a.txt")).isSymbolicLink()).toBe(true);
    expect(readdirSync(w.outside)).toEqual(["kept.txt"]);
  });

  it("is not looked for through a link whose name differs from its folder's only in letter case", async () => {
    const w = world({});
    w.box("new/x.txt", "one\n");
    await applyAll(w);
    rmTree(path.join(w.ctx.work, "new"));
    writeFileSync(path.join(w.outside, "x.txt"), "outside\n"); // other text, so read through the link it would be a change
    symlinkSync(w.outside, path.join(w.ctx.work, "New"), "junction");
    expect(await paths(w)).toEqual(["link New", "deleted new/x.txt"]);
  });

  // The review of this piece's finding, by the real merge: the reviewer's own trial.
  it("is listed, counted and applied when a writer's newer file was merged into a copy kept for a conflict", async () => {
    const w = world({ "a.txt": "a\n", "b.txt": "b\n" });
    w.box("a.txt", "one\n");
    w.box("b.txt", "the box's\n");
    const t1 = await writerCopy(w.ctx.work, { session: "s1", id: "t1", description: "more", copy: "s1" }, w.data, { free: async () => Number.MAX_SAFE_INTEGER });
    if ("refused" in t1) throw new Error(t1.refused);
    writeFileSync(path.join(t1.work, "a.txt"), "the writer's\n");
    await keep(t1.folder);
    w.user("b.txt", "the user's\n");
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "conflict"]);
    const out: string[] = [];
    const io: ReviewIo = {
      data: w.data,
      run: async () => ({ code: 0, out: "", err: "" }),
      out: (line) => out.push(line),
      err: (line) => out.push(line),
      ask: async () => true,
      open: async () => ({ how: "later", outcomes: [], removed: false, lines: [] }),
      gitSettings: async () => undefined,
    };
    expect(await reviewCommand(["s1/t1"], io)).toBe(0);
    expect(readFileSync(path.join(w.ctx.work, "a.txt"), "utf8")).toBe("the writer's\n");
    expect(await paths(w)).toEqual(["changed a.txt", "changed b.txt"]);
    out.length = 0;
    await reviewCommand([], io);
    expect(out[1]).toMatch(/ 2 changes$/);
    expect((await applyAll(w)).map((o) => o.result)).toEqual(["applied", "conflict"]);
    expect([w.read("a.txt"), w.read("b.txt")]).toEqual(["the writer's\n", "the user's\n"]);
  });

  it("keeps the copy at a session's end, which goes once it is applied", async () => {
    const w = world({ "a.txt": "a\n" });
    w.box("a.txt", "one\n");
    await applyAll(w);
    w.box("a.txt", "two\n");
    const removed: string[] = [];
    const drop = () => dropIfNothing({ session: "s1", folder: w.copies, manifest: w.ctx.manifest }, () => {}, async (folder) => void removed.push(folder));
    expect(await drop()).toEqual(await review(w));
    expect(removed).toEqual([]);
    await applyAll(w);
    expect(typeof (await drop())).toBe("string");
    expect(removed).toEqual([w.copies]);
  });
});

// A test hook that stops the apply at `step`, as a crash would.
function crashAt(step: string) {
  return (at: string) => {
    if (at === step) throw new Error("crash");
  };
}

// Removes a folder of work/ the test made, holding only files, as the box would delete it.
function rmTree(folder: string) {
  for (const name of readdirSync(folder)) unlinkSync(path.join(folder, name));
  rmdirSync(folder);
}
