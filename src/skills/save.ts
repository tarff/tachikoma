import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalWorkspace } from "../exec/local.js";
import { savable } from "./draft.js";
import { readFrontmatter } from "./frontmatter.js";
import type { Kept } from "./registry.js";
import { type Passed, walk } from "./walk.js";

// Where a save can write (release 10 plan, step 24; Q5 part 3, Q20, Q22 as made exact): Tachikoma's own write, done
// only on the user's answer, in two calls. The look, made when the user picks a folder, writes nothing. The write,
// handed the look's report, compares again before it makes anything, makes only the folders still missing, each with a
// make that fails if the name is there, and hands the file to src/exec/local.ts's swapIn, always with the skill
// folder's identity, so swapIn never makes a folder. Both start from the skills folder's state kept at launch
// (registry.ts) and go down only by step 5's walk, which never follows a link or junction and makes nothing.

const FILE = "SKILL.md";

// What a look found, and what the write must find again. `below`: the parts from the kept place down to SKILL.md.
// `passed`: the kept place and each folder below it that is there, with its identity. `missing`: the folders to make,
// top down. `file`: the SKILL.md that is there, its identity and the fingerprint of its content.
export interface Report {
  state: "no skills folder" | "new" | "new file" | "taken";
  name: string;
  text: string;
  below: string[];
  passed: Passed[];
  missing: string[];
  file?: { path: string; id: string; sha256: string };
}

// Why a look found no place to write: the draft's name breaks the rules for saving (Q20 (a)); the skills folder was
// refused at launch, or its kept place is not the one found then; a link or junction on the way (Q22 (a)); something
// that is not a folder on the way, or a SKILL.md that is not a plain file.
export type Looked = Report | { refused: "name" | "launch" | "link" | "other" };

export type Written = { kind: "done" } | { kind: "changed" };
const CHANGED: Written = { kind: "changed" };

// The plain file at `file` opened, checked to be the very one there, as src/exec/local.ts's `opened` checks it, and its
// identity and fingerprint; none when it is gone or another.
async function seen(file: string): Promise<{ id: string; sha256: string } | undefined> {
  const was = await lstat(file, { bigint: true }).catch(gone);
  if (!was?.isFile()) return undefined;
  const handle = await open(file, "r").catch(gone);
  if (!handle) return undefined;
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.dev !== was.dev || st.ino !== was.ino) return undefined;
    const hash = createHash("sha256");
    const chunks = handle.createReadStream({ autoClose: false, start: 0 }) as AsyncIterable<Buffer>;
    for await (const chunk of chunks) hash.update(chunk);
    return { id: `${st.dev}:${st.ino}`, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

// The look: the name read from the draft and checked, then the walk from the kept place, whose identity is compared
// with the kept one before anything else. One of the four states, or why none.
export async function look(kept: Kept, draft: string): Promise<Looked> {
  const name = readFrontmatter(draft).fields.name;
  if (name === undefined || !savable(name)) return { refused: "name" };
  if ("refused" in kept) return { refused: "launch" };
  const below = [...kept.missing, name, FILE];
  const w = await walk(kept.real, below.join("/"));
  if (w.passed[0]!.id !== kept.id) return { refused: "launch" };
  if (w.entry === "link") return { refused: "link" };
  const found = { name, text: draft, below, passed: w.passed };
  // The part the walk stopped at, as a place in `below`.
  const at = w.passed.length - 1;
  if (w.entry === "missing") {
    const state = at < kept.missing.length ? "no skills folder" : at === kept.missing.length ? "new" : "new file";
    return { ...found, state, missing: below.slice(at, -1) };
  }
  if (w.entry !== "file" || w.rest.length > 0) return { refused: "other" };
  const file = await seen(w.at);
  return file ? { ...found, state: "taken", missing: [], file: { path: w.at, ...file } } : { refused: "other" };
}

export interface Hooks {
  making?: (folder: string) => void | Promise<void>;
  madeFolder?: (folder: string) => void | Promise<void>;
  step?: (at: "staged" | "checked") => void | Promise<void>;
}

// The write, handed the look's report, in the plan's order: (A) the walk again and the comparison, before anything is
// made; (B) the missing folders made, top down, each only inside a folder (A) confirmed or this write made; (C) the
// file handed to swapIn; (D) anything but "done" undoes only what this write made, and says "changed". `making`: a
// test's, called before each folder is made; `madeFolder`: a test's, called only after a folder is made and recorded,
// before its check; `step`: swapIn's, passed through. An error that is not a change (one that cannot be read or made)
// is thrown, after the same undoing.
export async function write(r: Report, hooks: Hooks = {}): Promise<Written> {
  const made: Passed[] = [];
  let temp: string | undefined;
  let done = false;
  try {
    // (A) Every folder the report says is there, with its identity, and nothing more: the first missing part still not
    // listed at all, or the file the very one reported, with the same fingerprint.
    const w = await walk(r.passed[0]!.path, r.below.join("/"));
    const same = w.passed.length === r.passed.length && w.passed.every((p, i) => p.id === r.passed[i]!.id);
    if (!same || w.entry !== (r.file ? "file" : "missing")) return CHANGED;
    if (r.file) {
      const now = await seen(w.at);
      if (now?.id !== r.file.id || now.sha256 !== r.file.sha256) return CHANGED;
    }
    // (B) A make that fails if the name is there (EEXIST): another process made it since (A), and it is not gone into.
    let folder = w.passed.at(-1)!.path;
    for (const name of r.missing) {
      const at = path.join(folder, name);
      await hooks.making?.(at);
      const ours = await mkdir(at).then(
        () => true,
        (err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
          return false;
        },
      );
      if (!ours) return CHANGED;
      // Recorded as made at once, with the identity lstat gives the new folder (step 24's review), so (D) weighs it
      // whatever comes next; something that is no folder by then is not this write's to remove.
      const st = await lstat(at, { bigint: true }).catch(gone);
      if (!st?.isDirectory()) return CHANGED;
      const mine = { path: at, id: `${st.dev}:${st.ino}` };
      made.push(mine);
      await hooks.madeFolder?.(at);
      // Its folder must list it as a folder, the very one made, or it is another's and not gone into.
      const m = await walk(folder, name);
      if (m.entry !== "folder" || m.passed.at(-1)!.id !== mine.id) return CHANGED;
      folder = m.passed.at(-1)!.path;
    }
    // (C) The new text in a private temp folder of the write's own (as src/tui/external.ts's editText makes one), with
    // the bits the system gave it; the skill folder's identity always named, and for a replace the file's too.
    const skill = made.at(-1) ?? w.passed.at(-1)!;
    temp = await mkdtemp(path.join(os.tmpdir(), "tachi-skill-save-"));
    const from = path.join(temp, FILE);
    await writeFile(from, r.text, { flag: "wx" });
    const mode = (await stat(from)).mode & 0o777;
    const sha256 = createHash("sha256").update(r.text).digest("hex");
    const target = r.file ? w.at : path.join(skill.path, FILE);
    const expect = { folder: skill.id, ...(r.file && { file: { id: r.file.id, sha256: r.file.sha256 } }) };
    const workspace = new LocalWorkspace(r.passed[0]!.path);
    const swapped = await workspace.swapIn(target, { from, sha256, mode }, expect, { step: hooks.step });
    done = swapped.kind === "done";
    return done ? { kind: "done" } : CHANGED;
  } finally {
    // (D) swapIn has removed its own staged file; the folders made here go, then the temp source, by exact path.
    if (!done) await unmake(made);
    if (temp) {
      await unlink(path.join(temp, FILE)).catch(() => {});
      await rmdir(temp).catch(() => {});
    }
  }
}

// The folders the write made, removed newest first, each only while its folder lists it as a folder, it has the
// identity it was made with, and it is empty (rmdir removes nothing else). One that cannot be removed stays, and so do
// the ones above it, which hold it.
async function unmake(made: Passed[]): Promise<void> {
  for (const m of [...made].reverse()) {
    try {
      const w = await walk(path.dirname(m.path), path.basename(m.path));
      if (w.entry !== "folder" || w.passed.at(-1)!.id !== m.id) return;
      await rmdir(m.path);
    } catch {
      return;
    }
  }
}

// A path that is not there, or whose folder is a file, reads as nothing there.
function gone(err: NodeJS.ErrnoException): undefined {
  if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
  throw err;
}
