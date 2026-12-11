// A writer's merge (release 12b plan, section 5; design, section 2, "Merging back"). Release 12b plan, step 12: one
// file's write into a host folder, in the logged steps the design's "Writing" orders, each row appended to the
// attempt's log (mergeLog.ts) and flushed before the step it names. The file system's part, and the place found as
// apply finds its own, is apply's stagedWrite; this gives it the rows and the fingerprints.
import { constants, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { type Conflict, LEFT_OUT, MARKER_LABELS } from "../core/writerText.js";
import type { Workspace } from "../exec/workspace.js";
import { fold } from "../safety/protected.js";
import { type ApplyOptions, gitRun, hardLinked, MERGE_FILES, type Outcome, placeOf, type StagedStep, stagedWrite, threeWay } from "./apply.js";
import { type Change, changes, NEVER_APPLIED } from "./changes.js";
import { addRow, type Fingerprint, fingerprintOf, fromLook, sameFingerprint } from "./mergeLog.js";
import { hashFile, type Manifest, reserved } from "./snapshot.js";

// One file a merge writes: its path from the target, with "/"; the target's fingerprint the check saw; and the exact
// file to write with the executable bit it must have, or none for a delete.
export interface HostFile {
  path: string;
  expected: Fingerprint;
  source?: { file: string; exec: boolean };
}

// Writes `file` into the host folder `target`, logging to `log` (an attempt's, begun by startLog): the file's row, with
// the check's fingerprint as its "before" and the topmost folder that is missing; the staged file's name (none for a
// delete); the staged file's fingerprint as read back, the "after" (none for a delete). Just before the move, the target
// must still have the fingerprint the check saw, its executable bit included, and the staged file the one just logged,
// a plain file. `folds`: the copy's manifest's ignoresCase. `step`: a test's hook between the steps.
export async function writeHostFile(log: string, target: string, file: HostFile, folds: boolean, step?: (at: StagedStep) => void | Promise<void>): Promise<Outcome> {
  const rel = file.path;
  const read = async (at: string | undefined): Promise<Fingerprint> => (at === undefined ? { kind: "none" } : fingerprintOf(at));
  let after: Fingerprint = { kind: "none" };
  return stagedWrite(target, rel, file.source, folds, {
    announce: (missing) => addRow(log, { row: "file", path: rel, before: file.expected, ...(missing === undefined ? {} : { missing }) }),
    name: (staged) => addRow(log, { row: "staged", path: rel, staged }),
    readBack: async (staged) => {
      after = await read(staged);
      await addRow(log, { row: "after", path: rel, after });
    },
    asChecked: async (at) => sameFingerprint(await read(at), file.expected),
    asRead: async (staged) => after.kind === "file" && sameFingerprint(await fingerprintOf(staged), after),
    ...(step ? { step } : {}),
  });
}

const windows = process.platform === "win32";
const NONE: Fingerprint = { kind: "none" };

// Where a merge goes (release 12b plan, section 5): a host folder, or the folder a box runs over (that box's workspace's
// root), reached only through the box's workspace.
export type Target = { host: string } | { box: Workspace };

// One file a checked merge writes (release 12b plan, step 15): its path from the target, with "/"; what the writer did
// to it; the target's fingerprint it was checked against, which its write expects; the exact file to write, that file's
// hash and the executable bit it must have (none for a delete); its protected part, when it is protected; and, for the
// add of a case-only rename on a target that ignores letter case, the spelling whose delete is written first, so an undo
// puts that spelling back.
export interface Planned {
  path: string;
  how: "added" | "changed" | "deleted";
  expected: Fingerprint;
  source?: { file: string; sha256: string; exec: boolean };
  part?: string;
  pair?: string;
}

// What a check gives: what to write, deletes first; what is left out and why (W67's reasons); what conflicts, with W69's
// mark when it is not a text conflict, and a text conflict's file of markers in the writer's conflicts/ folder; and the
// plan's stamp, which a later check of the same copy gives again only while the plan holds the same files, each checked
// against the same fingerprint, written from the same bytes with the same executable bit, and marked protected the same.
export interface MergePlan {
  write: Planned[];
  leftOut: { path: string; why: string }[];
  conflicts: (Conflict & { markers?: string })[];
  stamp: string;
}

// What a target path holds as the check reads it: nothing or a plain file (with the host's path to it, read on the
// host), or a conflict's mark, or why it is left out.
type Now = { fp: Fingerprint; file?: string } | { mark: NonNullable<Conflict["mark"]> } | { why: string };

// Release 12b plan, step 15 (design, section 2, "Merging back", step 3): a writer's copy (`folder`, with its base/ and
// work/, and its manifest) checked against `target` as it is now, nothing written there. Each change (changes.ts) is
// sorted: a file the target still holds as the copy found it is to be written; one changed on both sides goes through
// git's three-way merge in a scratch folder under the writer's conflicts/ folder, a clean result kept there, at the
// file's own path, as the exact file to write, and anything else a conflict, a text conflict's markers kept there the
// same way; a binary file changed on both sides, a delete against a change, and with no git every two-sided change are
// conflicts, as in apply.ts. Git-ignored files, links and type changes are left out with their reasons, as is what
// work/ holds that is never applied (changes.ts). Deletes come first, as they are written, so on a target that ignores
// letter case the add of a case-only rename is checked as if its delete were made, as the window's review applies them
// (Review.tsx). A target path that is not an ordinary file or is reached through a link, and a target file with more
// than one name, are conflicts (A21), found by the reads the writers refuse them by: placeOf on the host, the box's look.
// A host folder is read on the host; a folder under a box only through its workspace, a file copied out into the
// writer's own folder. `protectedOf` gives a path's protected part; `env` and `git` are as apply takes them.
export async function checkMerge(
  copy: { folder: string; manifest: Manifest },
  target: Target,
  opts: Pick<ApplyOptions, "env" | "git"> & { protectedOf: (rel: string) => string | undefined },
): Promise<MergePlan> {
  const { folder, manifest } = copy;
  const work = path.join(folder, "work");
  const base = path.join(folder, "base");
  const kept = path.join(folder, "conflicts");
  const folds = manifest.ignoresCase ?? false;
  const at = (copyOf: string, rel: string) => path.join(copyOf, ...rel.split("/"));
  const reads = "host" in target ? onHost(target.host, folds) : inBox(target.box);
  const found = await changes(manifest, work);
  const write: Planned[] = [];
  const leftOut = [...found.leftOut];
  const conflicts: MergePlan["conflicts"] = [];
  const ordinary: Extract<Change, { binary: boolean }>[] = [];
  for (const c of found.changes) {
    if (!("binary" in c)) leftOut.push({ path: c.path, why: c.kind === "link" ? LEFT_OUT.link : LEFT_OUT.retyped });
    else if (c.ignored) leftOut.push({ path: c.path, why: LEFT_OUT.ignored });
    else ordinary.push(c);
  }
  // Deletes first; within each, still by path.
  ordinary.sort((a, b) => Number(b.kind === "deleted") - Number(a.kind === "deleted"));
  // A path as a target that ignores letter case reads it, for the two halves of a case-only rename; a box's is Linux's.
  const key = (rel: string) => rel.split("/").map((part) => fold(part, "box" in target ? "linux" : process.platform, true)).join("/");
  const deleting = new Map<string, string>();
  const run = gitRun(opts);

  // A file to write: `expected`, the target's fingerprint; `exec`, the target's bit, when known; `from`, a merged file.
  const plan = async (c: Extract<Change, { binary: boolean }>, expected: Fingerprint, exec: boolean | undefined, from?: string, pair?: string): Promise<Planned> => {
    const part = opts.protectedOf(c.path);
    const marks = { ...(part === undefined ? {} : { part }), ...(pair === undefined ? {} : { pair }) };
    if (c.kind === "deleted") return { path: c.path, how: c.kind, expected, ...marks };
    const file = from ?? at(work, c.path);
    const fp = await fingerprintOf(file);
    if (fp.kind !== "file") throw new Error(`${file} is no longer a file in the copy`);
    // The copy's executable bit when the writer changed it, otherwise the target's, as apply's merge has it.
    const bit = c.execBefore !== c.execAfter ? (c.execAfter ?? false) : (exec ?? false);
    return { path: c.path, how: c.kind, expected, source: { file, sha256: fp.sha256, exec: bit }, ...marks };
  };

  for (const c of ordinary) {
    const pair = folds && c.kind === "added" ? deleting.get(key(c.path)) : undefined;
    if (pair !== undefined) {
      write.push(await plan(c, NONE, undefined, undefined, pair));
      continue;
    }
    const now = await reads.look(c.path);
    if ("why" in now) {
      leftOut.push({ path: c.path, why: now.why });
      continue;
    }
    if ("mark" in now) {
      conflicts.push({ path: c.path, mark: now.mark });
      continue;
    }
    const exec = now.fp.kind === "file" ? now.fp.exec : undefined;
    if (sameFingerprint(taken(manifest, c.path), now.fp)) {
      if (folds && c.kind === "deleted") deleting.set(key(c.path), c.path);
      write.push(await plan(c, now.fp, exec));
      continue;
    }
    // Deleted on both sides: nothing to write.
    if (c.kind === "deleted" && now.fp.kind === "none") continue;
    if (c.kind === "deleted" || now.fp.kind === "none") conflicts.push({ path: c.path, mark: "deleted" });
    else if (c.binary) conflicts.push({ path: c.path, mark: "binary" });
    else if (!run) conflicts.push({ path: c.path });
    else {
      await mkdir(kept, { recursive: true, mode: 0o700 });
      const scratch = await mkdtemp(path.join(kept, ".merge-"));
      const [yours, snap, theirs] = MERGE_FILES.map((name) => path.join(scratch, name)) as [string, string, string];
      try {
        const got = await reads.take(c.path, now, yours);
        if ("mark" in got) {
          conflicts.push({ path: c.path, mark: got.mark });
          continue;
        }
        if (c.kind === "changed") await copyPlain(at(base, c.path), snap);
        else await (await open(snap, "wx")).close();
        await copyPlain(at(work, c.path), theirs);
        const ran = await threeWay(run, scratch, got.fp.sha256, MARKER_LABELS);
        if (typeof ran === "object") {
          conflicts.push({ path: c.path });
          continue;
        }
        // Kept at the file's own path, in place of what an earlier check of the copy kept there.
        const keep = at(kept, c.path);
        await mkdir(path.dirname(keep), { recursive: true });
        await rename(yours, keep);
        if (ran === "clean") write.push(await plan(c, got.fp, got.fp.exec, keep));
        else conflicts.push({ path: c.path, markers: keep });
      } finally {
        // Only the files made here, by name; a failure to remove one must not hide the outcome.
        for (const file of [yours, snap, theirs]) await unlink(file).catch(() => undefined);
        await rmdir(scratch).catch(() => undefined);
      }
    }
  }

  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const stamp = JSON.stringify(write.map((f) => ({ path: f.path, how: f.how, expected: f.expected, sha256: f.source?.sha256, exec: f.source?.exec, part: f.part, pair: f.pair })));
  return { write, leftOut: leftOut.sort(byPath), conflicts: conflicts.sort(byPath), stamp };
}

// The fingerprint the copy found at `rel`, from its manifest: the bit only where this system has one, as the manifest
// records it (the plan's A25).
function taken(manifest: Manifest, rel: string): Fingerprint {
  const was = Object.hasOwn(manifest.entries, rel) ? manifest.entries[rel] : undefined;
  if (was?.type !== "file") return NONE;
  return windows ? { kind: "file", sha256: was.sha256 } : { kind: "file", sha256: was.sha256, exec: was.exec };
}

// A file of the writer's copy, copied for git, read again first, as copyFile follows links.
async function copyPlain(file: string, to: string): Promise<void> {
  if (!(await lstat(file)).isFile()) throw new Error(`${file} is no longer a file in the copy`);
  await copyFile(file, to, constants.COPYFILE_EXCL);
}

// What a check reads of a target: a path's state (`look`), and a file's bytes copied to `to` in the writer's own folder
// for git (`take`), with the fingerprint of the bytes taken, or a conflict's mark when it is no longer such a file.
interface Reads {
  look(rel: string): Promise<Now>;
  take(rel: string, now: { fp: Fingerprint; file?: string }, to: string): Promise<{ fp: Extract<Fingerprint, { kind: "file" }> } | { mark: NonNullable<Conflict["mark"]> }>;
}

// A host folder, read on the host by apply's own finder, so the check refuses what the host's write refuses: a link on
// the way or at the file, or a file with more than one name; a path into .git or .tachikoma under another name is left
// out, as copy mode leaves it.
function onHost(folder: string, folds: boolean): Reads {
  const root = realpathSync.native(folder);
  return {
    look: async (rel) => {
      const place = await placeOf(root, rel, false, folds);
      if ("why" in place) return place.why === NEVER_APPLIED ? { why: LEFT_OUT.own } : { mark: place.why === hardLinked(rel) ? "otherName" : "notFile" };
      if (place.blocked) return { mark: "notFile" };
      if (!place.file) return { fp: NONE };
      const fp = await fingerprintOf(place.file);
      return fp.kind === "other" ? { mark: "notFile" } : { fp, file: place.file };
    },
    take: async (_rel, now, to) => {
      await copyFile(now.file!, to, constants.COPYFILE_EXCL);
      return { fp: { ...(now.fp as Extract<Fingerprint, { kind: "file" }>), sha256: await hashFile(to) } };
    },
  };
}

// A folder a box runs over, read only through that box's workspace: its look, which says what the box's swap refuses
// (a link, anything but a plain file, a file with more than one name), and its copy out. A path into .git or .tachikoma
// in any spelling, letter case ignored, is left out before the box is asked, as the host's finder leaves it out there
// (step 15's review; answers.md, answer 28): the box's look has no such refusal.
function inBox(ws: Workspace): Reads {
  // The box's path rules, Linux's, where its root is a Linux path; else this system's, as a test's stand-in runs here.
  const p = path.posix.isAbsolute(ws.root) ? path.posix : path.win32;
  const abs = (rel: string) => p.join(ws.root, ...rel.split("/"));
  const sorted = (seen: Awaited<ReturnType<Workspace["look"]>>): Now => {
    if (seen.kind === "link" || seen.kind === "other") return { mark: "notFile" };
    if (seen.kind === "file" && seen.names > 1) return { mark: "otherName" };
    return { fp: fromLook(seen) };
  };
  return {
    look: async (rel) => (rel.split("/").some((part) => reserved(part, true)) ? { why: LEFT_OUT.own } : sorted(await ws.look(abs(rel)))),
    take: async (rel, _now, to) => {
      const seen = await ws.copyOut(abs(rel), to);
      const now: Now = seen.kind === "skipped" ? { mark: "notFile" } : sorted(seen);
      if ("fp" in now && now.fp.kind === "file") return { fp: now.fp };
      await unlink(to).catch(() => undefined);
      return "mark" in now ? now : { mark: "deleted" };
    },
  };
}
