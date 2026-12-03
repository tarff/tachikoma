import type { Dirent } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

// The one walk down into a skills folder (release 10 plan, step 5): the only way anything under src/skills/ goes below
// a skills folder. The same kind of walk as the private one in src/exec/local.ts, without its "make": one part at a
// time, each judged by the type its folder's listing gives it, never by lstat's, which on Windows follows a junction to
// another volume (sessions.ts, entries); a part in another letter case is the listed entry, named as listed. A link or
// junction is reported, never followed, and nothing is ever made.

export type Entry = "folder" | "file" | "link" | "other";

// A folder the walk went into, and its identity on disk.
export interface Passed {
  path: string;
  id: string;
}

// `passed`: the start and each folder gone into, the last part too when it is a folder. `at`: the part the walk stopped
// at, which is the last part, or the first one that is not listed (`missing`, so everything after it is missing too),
// or one on the way that is not a folder (a link, a file or something else). `rest`: the parts after `at`.
export interface Walked {
  passed: Passed[];
  at: string;
  entry: Entry | "missing";
  rest: string[];
}

const idOf = async (p: string) => {
  const st = await stat(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

const kindOf = (e: Dirent): Entry =>
  (e.isSymbolicLink() ? "link" : e.isDirectory() ? "folder" : e.isFile() ? "file" : "other");
const lstatId = async (p: string) => {
  const st = await lstat(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

// The folder's entry for `name`, and its name as listed, as src/exec/local.ts's entryOf judges it (step 5's review):
// one listed exactly is that one. None is listed but something is there (another letter case, a short name): the one
// listed entry that is that same thing, by lstat's identity, named as the folder lists it; only the listed entry's type
// says what it is. Something no one entry is, or an entry that cannot be read, is "other", never nothing there.
async function entryOf(folder: string, name: string): Promise<{ entry: Entry; name: string } | undefined> {
  const listed = await readdir(folder, { withFileTypes: true });
  const e = listed.find((d) => d.name === name);
  if (e) return { entry: kindOf(e), name };
  const there = await lstatId(path.join(folder, name)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
    throw err;
  });
  if (!there) return undefined;
  const same: Dirent[] = [];
  for (const d of listed) {
    const id = await lstatId(path.join(folder, d.name)).catch(() => undefined);
    if (id === undefined) return { entry: "other", name };
    if (id === there) same.push(d);
  }
  return same.length === 1 ? { entry: kindOf(same[0]!), name: same[0]!.name } : { entry: "other", name };
}

// `start` is a folder the caller has resolved; `below` a path under it, with either slash. `.` and `..` are judged
// "other", so the walk never goes up.
export async function walk(start: string, below: string): Promise<Walked> {
  const parts = below.split(/[\\/]/).filter(Boolean);
  const passed: Passed[] = [{ path: start, id: await idOf(start) }];
  let folder = start;
  for (const [i, name] of parts.entries()) {
    const rest = parts.slice(i + 1);
    const up = name === "." || name === "..";
    const found = up ? undefined : await entryOf(folder, name);
    const at = path.join(folder, found?.name ?? name);
    const entry: Entry | "missing" = up ? "other" : (found?.entry ?? "missing");
    if (entry === "folder") passed.push({ path: at, id: await idOf(at) });
    if (entry !== "folder" || rest.length === 0) return { passed, at, entry, rest };
    folder = at;
  }
  return { passed, at: start, entry: "folder", rest: [] };
}
