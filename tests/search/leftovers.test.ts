import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answerFile, answerFor, saveAnswer } from "../../src/search/asked.js";
import { type Leftover, leftovers, type Look, removeLeftovers } from "../../src/search/leftovers.js";
import { tryLock, type OsLock } from "../../src/memory/oslock.js";
import { ENCODER, indexFolder, lockFolder, lockFolderNamed } from "../../src/search/paths.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 19: the indexes whose project folder no longer exists, listed and removed after the user's yes
// (the design, "Where the index lives"; 2b items 36 and 37). Every folder is one the test made; a project that cannot
// be reached is an injected look-up, so nothing is unplugged and no permission is changed.

const NODE_HOLDER = path.resolve("tests/memory/oslock-child.ts");
// The tests' own limit for something that should happen: long enough never to be reached by one that does.
const LIMIT = 10_000;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > LIMIT) throw new Error(`waited too long for ${what}`);
    await pause(20);
  }
}

// A data folder and a folder for projects, all in a folder the test made, by their real paths, so a project that is
// gone hashes as the one that was there. The native call, as projectFile's: it also gives the long name of an 8.3 short
// one in Temp (GitHub's Windows runner has C:\Users\RUNNER~1), which the plain call keeps.
function setup() {
  const top = realpathSync.native(tempDir("tachi-search-leftovers-"));
  const data = path.join(top, "data");
  const projects = path.join(top, "projects");
  mkdirSync(projects);
  return { top, data, projects };
}

// An index as a build leaves it: the project-path file holding `recorded`, a published version and CURRENT naming it.
// Named by the hash of `named`, the project's real path, unless told.
function makeIndex(data: string, named: string, recorded = named): string {
  const index = indexFolder(named, data);
  mkdirSync(path.join(index, "gen-1"), { recursive: true });
  writeFileSync(path.join(index, "project"), recorded);
  writeFileSync(path.join(index, "gen-1", "record.json"), "{}");
  writeFileSync(path.join(index, "gen-1", "done"), "");
  writeFileSync(path.join(index, "CURRENT"), "gen-1");
  return index;
}
const names = (list: Leftover[]) => list.map((l) => l.project).sort();
// A link to a folder: a junction on Windows, which needs no special rights, a symbolic link elsewhere.
const link = (target: string, at: string) => symlinkSync(target, at, "junction");
// An error as node:fs gives one.
const failing = (code: string) => Object.assign(new Error(`${code}: made up by the test`), { code });

const holders: { kill: () => void }[] = [];
const held: OsLock[] = [];
afterEach(() => {
  for (const h of holders.splice(0)) h.kill();
  for (const l of held.splice(0)) l.release();
});

// Another process holding one of a project's locks, as tests/memory/oslock.test.ts starts one.
async function holdLock(folder: string, name: "build" | "answers") {
  mkdirSync(folder, { recursive: true });
  const child = spawn(process.execPath, ["--import", "tsx", NODE_HOLDER, "hold", folder, name], { stdio: "pipe" });
  holders.push({ kill: () => child.kill("SIGKILL") });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await until(() => out.includes("\n"), "the holder's answer");
  expect(out.trim()).toBe("took");
}

describe("listing the indexes whose project is gone", () => {
  it("lists an index whose project folder was deleted, and not one whose project is there", async () => {
    const s = setup();
    const gone = path.join(s.projects, "gone");
    const there = path.join(s.projects, "there");
    mkdirSync(there);
    const index = makeIndex(s.data, gone);
    makeIndex(s.data, there);
    expect(await leftovers(s.data)).toEqual([{ name: path.basename(index), project: gone }]);
  });

  it("lists one whose project was inside a tree that was deleted whole", async () => {
    const s = setup();
    const deep = path.join(s.top, "deleted-tree", "a", "b", "project");
    makeIndex(s.data, deep);
    expect(names(await leftovers(s.data))).toEqual([deep]);
  });

  it("does not list one whose path cannot be reached: permission refused, or an absent drive", async () => {
    const s = setup();
    const gone = path.join(s.projects, "gone");
    makeIndex(s.data, gone);
    expect(names(await leftovers(s.data))).toEqual([gone]); // with the disk's own look-up
    const disk: Look = { lstat: (p) => lstat(p), readdir: (p) => readdir(p) };
    // Permission refused on the way up, for the project itself and for its folder.
    for (const refused of [gone, s.projects]) {
      const look: Look = {
        lstat: async (p) => (p === refused ? Promise.reject(failing("EACCES")) : disk.lstat(p)),
        readdir: disk.readdir,
      };
      expect(await leftovers(s.data, look)).toEqual([]);
    }
    // A folder above that is there but cannot be listed.
    const unlisted: Look = {
      lstat: disk.lstat,
      readdir: async (p) => (p === s.projects ? Promise.reject(failing("EPERM")) : disk.readdir(p)),
    };
    expect(await leftovers(s.data, unlisted)).toEqual([]);
    // An absent drive answers "no such file or folder" for every part, its root too: no folder above is ever found.
    const absent: Look = { lstat: async () => Promise.reject(failing("ENOENT")), readdir: disk.readdir };
    expect(await leftovers(s.data, absent)).toEqual([]);
  });

  // Step 19's review (the user's choice): an unplugged drive on macOS or Linux takes its folder under a mount folder
  // away while the mount folder stays, so a missing part directly under one is "cannot tell", never gone. The paths are
  // macOS's and Linux's, answered by a look-up that knows only the folders listed, so this runs on any system.
  it("does not list one on an unplugged drive under a mount folder, but lists one in a deleted tree", async () => {
    const s = setup();
    const folders = new Set(["/", "/Volumes", "/media", "/media/ann", "/run", "/run/media", "/run/media/ann", "/mnt",
      "/home", "/home/ann"]);
    const look: Look = {
      lstat: async (p) => (folders.has(p.replaceAll("\\", "/")) ? {} : Promise.reject(failing("ENOENT"))),
      readdir: async (p) => (folders.has(p.replaceAll("\\", "/")) ? [] : Promise.reject(failing("ENOENT"))),
    };
    const unplugged = ["/Volumes/Backup/code/proj", "/media/ann/USB/proj", "/media/USB/proj",
      "/run/media/ann/USB/proj", "/mnt/usb/proj"];
    for (const project of unplugged) makeIndex(s.data, project);
    const deleted = "/home/ann/gone/proj";
    makeIndex(s.data, deleted);
    expect(names(await leftovers(s.data, look))).toEqual([deleted]);
  });

  // The review's follow-up: /run is emptied at each boot and /run/media/<user> can go with its last drive, so the walk
  // from a project in a mount tree can stop at the mount folder, a user's folder in it, or a folder above it, / too:
  // each is "cannot tell". Below a drive that is there, a missing folder is gone as anywhere else.
  it("does not list one in a mount tree whose walk stops at or above the mount folder", async () => {
    const knowing = (...folders: string[]): Look => ({
      lstat: async (p) => (folders.includes(p.replaceAll("\\", "/")) ? {} : Promise.reject(failing("ENOENT"))),
      readdir: async (p) => (folders.includes(p.replaceAll("\\", "/")) ? [] : Promise.reject(failing("ENOENT"))),
    });
    const listed = async (project: string, look: Look) => {
      const s = setup();
      makeIndex(s.data, project);
      return names(await leftovers(s.data, look));
    };
    const usb = "/run/media/ann/USB/proj";
    expect(await listed(usb, knowing("/", "/run"))).toEqual([]);
    expect(await listed(usb, knowing("/"))).toEqual([]);
    expect(await listed(usb, knowing("/", "/run", "/run/media"))).toEqual([]);
    const old = "/Volumes/Drive/old/proj";
    expect(await listed(old, knowing("/", "/Volumes", "/Volumes/Drive"))).toEqual([old]);
    const deleted = "/home/ann/gone/proj";
    expect(await listed(deleted, knowing("/", "/home", "/home/ann"))).toEqual([deleted]);
  });

  it("does not list a folder without the project-path file, or whose path file is not a plain file", async () => {
    const s = setup();
    const index = makeIndex(s.data, path.join(s.projects, "gone"));
    rmSync(path.join(index, "project"));
    expect(await leftovers(s.data)).toEqual([]);
    mkdirSync(path.join(index, "project"));
    expect(await leftovers(s.data)).toEqual([]);
    rmSync(path.join(index, "project"), { recursive: true });
    const elsewhere = path.join(s.top, "elsewhere");
    mkdirSync(elsewhere);
    link(elsewhere, path.join(index, "project"));
    expect(await leftovers(s.data)).toEqual([]);
  });

  it("does not list a folder not named by a hash, or a recorded path that is not absolute", async () => {
    const s = setup();
    const gone = path.join(s.projects, "gone");
    const index = makeIndex(s.data, gone);
    const other = path.join(s.data, "index", "not-a-hash");
    mkdirSync(other);
    writeFileSync(path.join(other, "project"), gone);
    writeFileSync(path.join(index, "project"), "relative/gone");
    expect(await leftovers(s.data)).toEqual([]);
  });

  it("lists an index folder holding only a saved no and the path file, once its project is gone", async () => {
    const s = setup();
    const project = path.join(s.projects, "said-no");
    mkdirSync(project);
    await saveAnswer(project, "no", ENCODER, s.data);
    rmSync(project, { recursive: true });
    const answer = path.basename(answerFile("", ENCODER));
    expect(readdirSync(indexFolder(project, s.data)).sort()).toEqual([answer, "project"]);
    expect(names(await leftovers(s.data))).toEqual([project]);
  });

  it("does not follow a junction under index/, named as an index folder", async () => {
    const s = setup();
    const target = path.join(s.top, "target");
    mkdirSync(target);
    writeFileSync(path.join(target, "project"), path.join(s.projects, "gone"));
    mkdirSync(path.join(s.data, "index"), { recursive: true });
    link(target, path.join(s.data, "index", "a".repeat(64)));
    expect(await leftovers(s.data)).toEqual([]);
    // Handed one all the same, the removal takes the junction away as the entry it is, never entering it.
    const junction = { name: "a".repeat(64), project: path.join(s.projects, "gone") };
    expect(await removeLeftovers([junction], { data: s.data })).toEqual([{ leftover: junction, is: "removed" }]);
    expect(readdirSync(path.join(s.data, "index"))).toEqual([]);
    expect(readFileSync(path.join(target, "project"), "utf8")).toBe(path.join(s.projects, "gone"));
  });
});

describe("removing them, after the user's yes", () => {
  it("removes only the listed folders, the whole of each, and nothing outside index/", async () => {
    const s = setup();
    const gone = makeIndex(s.data, path.join(s.projects, "gone"));
    const there = path.join(s.projects, "there");
    mkdirSync(there);
    const kept = makeIndex(s.data, there);
    const unlisted = makeIndex(s.data, path.join(s.projects, "gone too")); // gone, but not in the list given
    // Beside the indexes: search's own folder, a session, and a folder a junction inside the index points at.
    for (const f of ["search/ready.json", "sessions/a.jsonl"]) {
      mkdirSync(path.dirname(path.join(s.data, f)), { recursive: true });
      writeFileSync(path.join(s.data, f), "kept");
    }
    const target = path.join(s.top, "outside");
    mkdirSync(target);
    writeFileSync(path.join(target, "precious.txt"), "kept");
    link(target, path.join(gone, "gen-2"));
    const list = (await leftovers(s.data)).filter((l) => l.name === path.basename(gone));
    const outcomes = await removeLeftovers(list, { data: s.data });
    expect(outcomes).toEqual([{ leftover: list[0], is: "removed" }]);
    expect(existsSync(gone)).toBe(false);
    const left = [path.basename(kept), path.basename(unlisted)].sort();
    expect(readdirSync(path.join(s.data, "index")).sort()).toEqual(left);
    expect(readFileSync(path.join(target, "precious.txt"), "utf8")).toBe("kept");
    expect(readFileSync(path.join(s.data, "search", "ready.json"), "utf8")).toBe("kept");
    expect(readFileSync(path.join(s.data, "sessions", "a.jsonl"), "utf8")).toBe("kept");
    // The lock files are never deleted, so a window that was waiting takes them afterwards.
    expect(readdirSync(lockFolderNamed(path.basename(gone), s.data)!).sort()).toEqual(["answers.lock", "build.lock"]);
  });

  it("skips a project that reappeared between the list and the yes, saying so", async () => {
    const s = setup();
    const project = path.join(s.projects, "back");
    const index = makeIndex(s.data, project);
    const list = await leftovers(s.data);
    mkdirSync(project);
    expect(await removeLeftovers(list, { data: s.data })).toEqual([{ leftover: list[0], is: "back" }]);
    expect(existsSync(path.join(index, "CURRENT"))).toBe(true);
  });

  it("skips one that reappears while the removal takes its locks: it looks again with both held", async () => {
    const s = setup();
    const project = path.join(s.projects, "back");
    const index = makeIndex(s.data, project);
    const list = await leftovers(s.data);
    const take = (folder: string, name: "build" | "answers") => {
      const lock = tryLock(folder, name);
      if (name === "answers") mkdirSync(project); // after both are held, before the look again
      return lock;
    };
    expect(await removeLeftovers(list, { data: s.data, take })).toEqual([{ leftover: list[0], is: "back" }]);
    expect(existsSync(path.join(index, "CURRENT"))).toBe(true);
  });

  it("keeps one that cannot be told about when it looks again, removing nothing", async () => {
    const s = setup();
    const index = makeIndex(s.data, path.join(s.projects, "gone"));
    const list = await leftovers(s.data);
    const refused: Look = { lstat: async () => Promise.reject(failing("EACCES")), readdir: async () => [] };
    expect(await removeLeftovers(list, { data: s.data, look: refused }))
      .toEqual([{ leftover: list[0], is: "cannot tell" }]);
    expect(existsSync(path.join(index, "CURRENT"))).toBe(true);
  });

  it("takes the locks named by the folder's own hash, never by the recorded path hashed again", async () => {
    const s = setup();
    const project = path.join(s.projects, "gone");
    // Recorded in capitals, a spelling whose hash names another folder.
    const recorded = project.toUpperCase();
    const index = makeIndex(s.data, project, recorded);
    expect(path.basename(indexFolder(recorded, s.data))).not.toBe(path.basename(index));
    const list = await leftovers(s.data);
    expect(list).toEqual([{ name: path.basename(index), project: recorded }]);
    const own = lockFolderNamed(path.basename(index), s.data)!;
    mkdirSync(own, { recursive: true });
    held.push(tryLock(own, "build")!);
    expect(await removeLeftovers(list, { data: s.data })).toEqual([{ leftover: list[0], is: "in use" }]);
    expect(existsSync(path.join(index, "CURRENT"))).toBe(true);
    expect(existsSync(lockFolder(recorded, s.data))).toBe(false);
  });

  it("skips an index whose build lock a writer holds, or whose answers lock is held", async () => {
    const s = setup();
    for (const name of ["build", "answers"] as const) {
      const index = makeIndex(s.data, path.join(s.projects, `gone-${name}`));
      await holdLock(lockFolderNamed(path.basename(index), s.data)!, name);
      const list = (await leftovers(s.data)).filter((l) => l.name === path.basename(index));
      expect(await removeLeftovers(list, { data: s.data })).toEqual([{ leftover: list[0], is: "in use" }]);
      expect(existsSync(path.join(index, "CURRENT"))).toBe(true);
    }
  });

  it("lets an answer saved during the removal land wholly after it: the answer and path files only", async () => {
    const s = setup();
    const project = path.join(s.projects, "gone");
    const index = makeIndex(s.data, project);
    const list = await leftovers(s.data);
    let saving: Promise<boolean> | undefined;
    const take = (folder: string, name: "build" | "answers") => {
      const lock = tryLock(folder, name);
      if (name === "answers") saving = saveAnswer(project, "yes", ENCODER, s.data); // refused now: it waits
      return lock;
    };
    expect(await removeLeftovers(list, { data: s.data, take })).toEqual([{ leftover: list[0], is: "removed" }]);
    expect(await saving).toBe(true);
    expect(readdirSync(index).sort()).toEqual([path.basename(answerFile(index, ENCODER)), "project"]);
    expect(answerFor(project, ENCODER, s.data)).toBe("yes");
    expect(readFileSync(path.join(index, "project"), "utf8")).toBe(project);
  });

  it("lets a waiter for the build lock in only once the folder is wholly gone, finding no index", async () => {
    const s = setup();
    const index = makeIndex(s.data, path.join(s.projects, "gone"));
    // Enough files that removing them takes more than one turn of the event loop.
    for (let i = 0; i < 200; i++) writeFileSync(path.join(index, "gen-1", `part-${i}.bin`), "x");
    const list = await leftovers(s.data);
    const locks = lockFolderNamed(path.basename(index), s.data)!;
    const tries: boolean[] = [];
    let found: boolean | undefined;
    let timer: NodeJS.Timeout | undefined;
    const take = (folder: string, name: "build" | "answers") => {
      const lock = tryLock(folder, name);
      if (name === "answers") {
        timer = setInterval(() => {
          const got = tryLock(locks, "build");
          tries.push(got !== null);
          if (!got) return;
          found = existsSync(index);
          got.release();
          clearInterval(timer);
        }, 1);
      }
      return lock;
    };
    try {
      expect(await removeLeftovers(list, { data: s.data, take })).toEqual([{ leftover: list[0], is: "removed" }]);
      await until(() => found !== undefined, "the waiter's lock");
    } finally {
      clearInterval(timer);
    }
    expect(found).toBe(false);
  });

  // Windows refuses to rename a folder while a program holds a file in it, as search's Python does: the index is kept
  // whole, not half removed. Run where the test env's Python is named (TACHI_TEST_SEARCH_PYTHON), on Windows; there,
  // TACHI_TEST_SEARCH_REQUIRED makes a missing Python a failure.
  const python = process.env.TACHI_TEST_SEARCH_PYTHON;
  const wanted = python || process.env.TACHI_TEST_SEARCH_REQUIRED;
  it.runIf(process.platform === "win32" && wanted)("keeps whole an index a program holds a file of", async () => {
    if (!python) throw new Error("TACHI_TEST_SEARCH_REQUIRED is set, but TACHI_TEST_SEARCH_PYTHON names no Python");
    const s = setup();
    const index = makeIndex(s.data, path.join(s.projects, "gone"));
    const list = await leftovers(s.data);
    const held = path.join(index, "gen-1", "record.json");
    const program = "import sys; f = open(sys.argv[1]); print('open', flush=True); input()";
    const child = spawn(python!, ["-I", "-c", program, held], { stdio: "pipe" });
    holders.push({ kill: () => child.kill("SIGKILL") });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    await until(() => out.includes("open"), "the file held open");
    expect(await removeLeftovers(list, { data: s.data })).toEqual([{ leftover: list[0], is: "in use" }]);
    expect(readdirSync(index).sort()).toEqual(["CURRENT", "gen-1", "project"]);
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.stdin.end();
    await closed;
  });
});
