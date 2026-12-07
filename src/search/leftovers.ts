import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { lstat, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { dataDir } from "../core/datadir.js";
import { type LockName, type OsLock, tryLock } from "../memory/oslock.js";
import { lockFolderNamed } from "./paths.js";

// The indexes whose project folder no longer exists (release 11 plan, step 19; the design, "Where the index lives"):
// listed for /index, and removed after the user's yes. Only a real folder directly under <data>/index/, named by a
// 64-character hash, holding the project-path file as a plain file, is ever considered. "No longer exists" is 2b item
// 37's rule, every other answer on the way being "cannot tell", which is never listed. The locks are the ones the
// folder's own name gives, never the recorded path hashed again. Nothing is followed through a link or junction, and
// nothing outside <data>/index/ is removed.

// The file holding the project's real path, as search's Python and asked.ts write it (search/code_search.py, PROJECT).
const PROJECT = "project";
const HASH = /^[0-9a-f]{64}$/;

// How the project's path is looked at, as node:fs answers (fs/promises' lstat and readdir): a test gives another, so
// that a path that cannot be reached needs nothing unplugged and no permission changed.
export interface Look {
  lstat(p: string): Promise<unknown>;
  readdir(p: string): Promise<unknown>;
}
const DISK: Look = { lstat: (p) => lstat(p), readdir: (p) => readdir(p) };

// An index folder's name under <data>/index/, and the project path it records.
export interface Leftover {
  name: string;
  project: string;
}

type Where = "there" | "gone" | "cannot tell";
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

// The usual mount trees (step 19's review and its follow-up, the user's choice): /Volumes (macOS); /media, /run/media
// and /mnt (Linux). A drive unplugged takes its folder away, and /run/media/<user> can go with its last drive, /run's
// whole tree at each boot; so for a project in one, a walk that first finds the tree's mount folder, a user's folder
// in /media or /run/media, or a folder above the mount folder (/run, /) is "cannot tell", never gone. Below a drive
// that is there, a missing folder is gone as anywhere else. A Windows path is never in one.
const MOUNTS = ["/Volumes", "/media", "/run/media", "/mnt"];
const MOUNTS_BY_USER = ["/media", "/run/media"];
function unplugged(project: string, found: string): boolean {
  const mount = MOUNTS.find((m) => project.startsWith(`${m}/`));
  if (!mount) return false;
  const above = found === "/" || mount.startsWith(`${found}/`);
  return found === mount || above || (MOUNTS_BY_USER.includes(mount) && path.posix.dirname(found) === mount);
}

// 2b item 37: gone when, walking up from the recorded path, every missing part answers "no such file or folder" and a
// folder above is found and can be listed. Any other answer on the way (permission refused, a drive or share that does
// not answer), or no folder above at all, as for a drive that is not there, is "cannot tell".
async function whereIs(project: string, look: Look): Promise<Where> {
  try {
    await look.lstat(project);
    return "there";
  } catch (err) {
    if (!missing(err)) return "cannot tell";
  }
  for (let at = project, up = path.dirname(at); up !== at; at = up, up = path.dirname(at)) {
    try {
      await look.lstat(up);
    } catch (err) {
      if (missing(err)) continue;
      return "cannot tell";
    }
    if (unplugged(project, up)) return "cannot tell";
    try {
      await look.readdir(up);
      return "gone";
    } catch {
      return "cannot tell";
    }
  }
  return "cannot tell";
}

// The real folders under <data>/index/ named by a hash, by the listing's entry types, a link or junction never being
// one.
async function indexFolders(data: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(data, "index"), { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() && HASH.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

// The path an index folder records, read only when its listing shows the project-path file as a plain file; null when
// there is none, or it is not an absolute path.
async function recorded(folder: string): Promise<string | null> {
  try {
    const file = (await readdir(folder, { withFileTypes: true })).find((e) => e.name === PROJECT);
    if (!file?.isFile()) return null;
    const project = await readFile(path.join(folder, PROJECT), "utf8");
    return path.isAbsolute(project) ? project : null;
  } catch {
    return null;
  }
}

// The indexes whose project folder no longer exists. Read without blocking, as a share that does not answer can take
// long to say so.
export async function leftovers(data = dataDir(), look: Look = DISK): Promise<Leftover[]> {
  const found: Leftover[] = [];
  for (const name of await indexFolders(data)) {
    const project = await recorded(path.join(data, "index", name));
    if (project !== null && (await whereIs(project, look)) === "gone") found.push({ name, project });
  }
  return found;
}

// What became of each: removed; kept as a writer or an answer being saved holds one of its locks, or as Windows refused
// to move a folder a program holds a file of; kept as its project folder is there again; kept as, looking again, it
// cannot be told.
export interface Outcome {
  leftover: Leftover;
  is: "removed" | "in use" | "back" | "cannot tell";
}

export interface RemoveOptions {
  data?: string;
  look?: Look;
  // How a lock is taken: tryLock (src/memory/oslock.ts); a test gives one that acts as it takes.
  take?: (folder: string, name: Extract<LockName, "build" | "answers">) => OsLock | null;
}

// Each one, in turn: its build lock, refused while a writer holds it; then its answers lock, refused while an answer is
// being saved; then, with both held, whether its project is back, looked at from scratch; only then the whole folder is
// removed, and both locks let go. The lock files are never deleted, so a window waiting for one takes it afterwards
// and starts from an empty folder, and an answer being saved lands wholly before the removal or wholly after it.
export async function removeLeftovers(list: Leftover[], o: RemoveOptions = {}): Promise<Outcome[]> {
  const data = o.data ?? dataDir();
  const take = o.take ?? tryLock;
  const outcomes: Outcome[] = [];
  for (const leftover of list) {
    outcomes.push({ leftover, is: await removeOne(leftover, data, o.look ?? DISK, take) });
  }
  return outcomes;
}

async function removeOne(l: Leftover, data: string, look: Look, take: NonNullable<RemoveOptions["take"]>) {
  const locks = lockFolderNamed(l.name, data);
  if (!locks) return "in use" as const; // never: a name not of the hash's form is never listed
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const build = take(locks, "build");
  if (!build) return "in use" as const;
  try {
    const answers = take(locks, "answers");
    if (!answers) return "in use" as const;
    try {
      const where = await whereIs(l.project, look);
      if (where !== "gone") return where === "there" ? ("back" as const) : ("cannot tell" as const);
      return await removeFolder(path.join(data, "index"), l.name);
    } finally {
      answers.release();
    }
  } finally {
    build.release();
  }
}

// The folder is first moved aside, under a name no index has, then removed: Windows refuses the move while a program
// holds a file in it, as search's Python does while it reads the index, so such an index is kept whole rather than
// half removed, as the installer's clean-up keeps a folder in use (src/search/install.ts, setAside). What cannot be
// removed after the move is left under its new name, which is never taken for an index.
async function removeFolder(parent: string, name: string): Promise<"removed" | "in use"> {
  const aside = `${name}.${randomBytes(3).toString("hex")}.removing`;
  try {
    await rename(path.join(parent, name), path.join(parent, aside));
  } catch (err) {
    return missing(err) ? "removed" : "in use";
  }
  const entry = (await readdir(parent, { withFileTypes: true }).catch(() => [])).find((e) => e.name === aside);
  try {
    if (entry?.isDirectory()) await removeTree(path.join(parent, aside));
    else if (entry) await removeEntry(path.join(parent, aside), entry.isSymbolicLink());
  } catch {
    // left under its new name
  }
  return "removed";
}

// A folder and what it holds, by the listing's entry types: a link or junction is removed as the entry it is, never
// entered (the listing marks every one as a link, where lstat follows a junction that names its drive by id).
async function removeTree(dir: string): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) await removeTree(at);
    else await removeEntry(at, e.isSymbolicLink());
  }
  await rmdir(dir);
}

// A junction is removed as a folder is; a link to a file, and a file, as a file is.
const removeEntry = (at: string, link: boolean) => (link ? unlink(at).catch(() => rmdir(at)) : unlink(at));
