import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

// The one walk down into a skills folder (release 10 plan, step 5): the only way anything under src/skills/ goes below
// a skills folder. The same kind of walk as the private one in src/exec/local.ts, without its "make": one part at a
// time, each judged by its folder's listing, never by lstat, which on Windows follows a junction to another volume
// (sessions.ts, entries). A link or junction is reported, never followed, and nothing is ever made.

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

const kindOf = (e: Dirent): Entry => (e.isSymbolicLink() ? "link" : e.isDirectory() ? "folder" : e.isFile() ? "file" : "other");

// `start` is a folder the caller has resolved; `below` a path under it, with either slash. `.` and `..` are judged
// "other", so the walk never goes up.
export async function walk(start: string, below: string): Promise<Walked> {
  const parts = below.split(/[\\/]/).filter(Boolean);
  const passed: Passed[] = [{ path: start, id: await idOf(start) }];
  let folder = start;
  for (const [i, name] of parts.entries()) {
    const at = path.join(folder, name);
    const rest = parts.slice(i + 1);
    const up = name === "." || name === "..";
    const listed = up ? undefined : (await readdir(folder, { withFileTypes: true })).find((d) => d.name === name);
    const entry: Entry | "missing" = up ? "other" : listed ? kindOf(listed) : "missing";
    if (entry === "folder") passed.push({ path: at, id: await idOf(at) });
    if (entry !== "folder" || rest.length === 0) return { passed, at, entry, rest };
    folder = at;
  }
  return { passed, at: start, entry: "folder", rest: [] };
}
