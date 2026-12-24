// A writer's merge (release 12b plan, section 5; design, section 2, "Merging back"). Release 12b plan, step 12: one
// file's write into a host folder, in the logged steps the design's "Writing" orders, each row appended to the
// attempt's log (mergeLog.ts) and flushed before the step it names. The file system's part, and the place found as
// apply finds its own, is apply's stagedWrite; this gives it the rows and the fingerprints.
import { constants, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { errorText } from "../core/types.js";
import { type Conflict, LEFT_OUT, MARKER_LABELS } from "../core/writerText.js";
import type { Looked } from "../exec/local.js";
import type { Known, LookFailed, Made, ManyFile, Staged, Taken, Workspace } from "../exec/workspace.js";
import { fold } from "../safety/protected.js";
import { type ApplyOptions, gitRun, hardLinked, MERGE_FILES, type Outcome, placeOf, type StagedStep, stagedWrite, threeWay } from "./apply.js";
import { type Change, changes, NEVER_APPLIED } from "./changes.js";
import type { DockerRun } from "./docker.js";
import { boxOver } from "./executor.js";
import { addRow, type FileStep, type Fingerprint, fingerprintOf, fromLook, holdLog, type LogRecord, type MergeLog, newestLog, nextAttempt, readLog, sameFingerprint, startLog } from "./mergeLog.js";
import { inMergeLock } from "./mergeLock.js";
import { ignoresCase } from "./mounts.js";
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
// writer's own folder. `protectedOf` gives a path's protected part; `env` and `git` are as apply takes them. `signal`:
// the merge's stop (release 12b plan, step 21's review), looked at before each look at the target, each copy and each
// write under conflicts/, so a check stopped there throws with nothing more written into a copy that may be kept by
// then, its scratch removed as ever, and what an earlier check kept there left as it was.
export async function checkMerge(
  copy: { folder: string; manifest: Manifest },
  target: Target,
  opts: Pick<ApplyOptions, "env" | "git"> & { protectedOf: (rel: string) => string | undefined; signal?: AbortSignal },
): Promise<MergePlan> {
  const stopped = () => opts.signal?.throwIfAborted();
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
  // What work/ holds that is left out (a box's socket or pipe, as changes() lists it) is never written, nor anything under
  // it, though changes() counts what the snapshot had there as deleted (Codex's review, answers.md, answer 130).
  const outside = (rel: string) => found.leftOut.some((l) => rel === l.path || rel.startsWith(`${l.path}/`));
  const conflicts: MergePlan["conflicts"] = [];
  const ordinary: Extract<Change, { binary: boolean }>[] = [];
  for (const c of found.changes) {
    if (outside(c.path)) continue;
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
  // What this check keeps in conflicts/, so what an earlier one left there is removed after (step 16).
  const fresh = new Set<string>();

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

  // A box's batched look, once, before the loop, for every path the loop may look at (the fast-merge plan, step 3). Its
  // answers are one moment's state, taken before the loop; the write's own look checks each file's fingerprint again
  // before any file is moved.
  stopped();
  await reads.lookAll?.(ordinary.map((c) => c.path), opts.signal);
  for (const c of ordinary) {
    const pair = folds && c.kind === "added" ? deleting.get(key(c.path)) : undefined;
    if (pair !== undefined) {
      write.push(await plan(c, NONE, undefined, undefined, pair));
      continue;
    }
    stopped();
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
      stopped();
      await mkdir(kept, { recursive: true, mode: 0o700 });
      const scratch = await mkdtemp(path.join(kept, ".merge-"));
      const [yours, snap, theirs] = MERGE_FILES.map((name) => path.join(scratch, name)) as [string, string, string];
      try {
        stopped();
        const got = await reads.take(c.path, now, yours);
        if ("mark" in got) {
          conflicts.push({ path: c.path, mark: got.mark });
          continue;
        }
        stopped();
        if (c.kind === "changed") await copyPlain(at(base, c.path), snap);
        else await (await open(snap, "wx")).close();
        stopped();
        await copyPlain(at(work, c.path), theirs);
        stopped();
        const ran = await threeWay(run, scratch, got.fp.sha256, MARKER_LABELS);
        if (typeof ran === "object") {
          conflicts.push({ path: c.path });
          continue;
        }
        // Kept at the file's own path, in place of what an earlier check of the copy kept there.
        stopped();
        const keep = at(kept, c.path);
        await mkdir(path.dirname(keep), { recursive: true });
        await rename(yours, keep);
        fresh.add(keep);
        if (ran === "clean") write.push(await plan(c, got.fp, got.fp.exec, keep));
        else conflicts.push({ path: c.path, markers: keep });
      } finally {
        // Only the files made here, by name; a failure to remove one must not hide the outcome.
        for (const file of [yours, snap, theirs]) await unlink(file).catch(() => undefined);
        await rmdir(scratch).catch(() => undefined);
      }
    }
  }

  stopped();
  await clearStale(kept, fresh);
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const stamp = JSON.stringify(write.map((f) => ({ path: f.path, how: f.how, expected: f.expected, sha256: f.source?.sha256, exec: f.source?.exec, part: f.part, pair: f.pair })));
  return { write, leftOut: leftOut.sort(byPath), conflicts: conflicts.sort(byPath), stamp };
}

// What an earlier check of the copy left in its conflicts/ folder and this one did not keep again, removed by name, so
// W69 never points the lead at a stale file (release 12b plan, step 16; step 15's review): each entry as its folder
// lists it, a folder once emptied, nothing followed. None there is nothing to do.
async function clearStale(folder: string, fresh: Set<string>): Promise<void> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  for (const d of entries) {
    const p = path.join(folder, d.name);
    if (d.isDirectory()) {
      await clearStale(p, fresh);
      // Only an empty one goes; one holding what this check kept stays.
      await rmdir(p).catch(() => undefined);
    } else if (!fresh.has(p)) await unlink(p);
  }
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
// A box whose workspace has the batched look also has `lookAll`: the paths given looked at in one call, with the stop,
// each answer kept for `look` to give in place of a look of its own (the fast-merge plan, step 3).
interface Reads {
  look(rel: string): Promise<Now>;
  take(rel: string, now: { fp: Fingerprint; file?: string }, to: string): Promise<{ fp: Extract<Fingerprint, { kind: "file" }> } | { mark: NonNullable<Conflict["mark"]> }>;
  lookAll?(rels: string[], signal?: AbortSignal): Promise<void>;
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
// (step 15's review; answers.md, answer 28): the box's look has no such refusal. A workspace with the batched look is
// asked once for every path the check may look at but those left out (lookAll), and a path's answer, an error's
// included, counts only when the check looks at that path (the fast-merge plan, step 3).
function inBox(ws: Workspace): Reads {
  // The box's path rules, Linux's, where its root is a Linux path; else this system's, as a test's stand-in runs here.
  const p = path.posix.isAbsolute(ws.root) ? path.posix : path.win32;
  const abs = (rel: string) => p.join(ws.root, ...rel.split("/"));
  const sorted = (seen: Awaited<ReturnType<Workspace["look"]>>): Now => {
    if (seen.kind === "link" || seen.kind === "other") return { mark: "notFile" };
    if (seen.kind === "file" && seen.names > 1) return { mark: "otherName" };
    return { fp: fromLook(seen) };
  };
  const leftOut = (rel: string) => rel.split("/").some((part) => reserved(part, true));
  const answers = new Map<string, Awaited<ReturnType<Workspace["look"]>> | LookFailed>();
  const lookAll = async (rels: string[], signal?: AbortSignal) => {
    const asked = rels.filter((rel) => !leftOut(rel));
    if (asked.length === 0) return;
    const got = await ws.lookMany!(asked.map(abs), signal);
    for (const [i, rel] of asked.entries()) answers.set(rel, got[i]!);
  };
  return {
    ...(ws.lookMany ? { lookAll } : {}),
    look: async (rel) => {
      if (leftOut(rel)) return { why: LEFT_OUT.own };
      const seen = answers.get(rel) ?? (await ws.look(abs(rel)));
      if (seen.kind === "error") throw Object.assign(new Error(seen.error), seen.code === undefined ? {} : { code: seen.code });
      return sorted(seen);
    },
    take: async (rel, _now, to) => {
      const seen = await ws.copyOut(abs(rel), to);
      const now: Now = seen.kind === "skipped" ? { mark: "notFile" } : sorted(seen);
      if ("fp" in now && now.fp.kind === "file") return { fp: now.fp };
      await unlink(to).catch(() => undefined);
      return "mark" in now ? now : { mark: "deleted" };
    },
  };
}

// Release 12b plan, step 16 (the plan's A4): where a writer's merge keeps its backups, by what it writes into: the real
// project, in its `.tachikoma/backups/<session>/<tN>/`; copy mode's session copy, `copies/<session>/backups/<tN>/` in the
// data folder; a parent writer's copy, `writers/<session>/<parent>/backups/<tN>/` there. Each outside the target's
// work/. A root folder and a path from it with "/", so the place is checked folder by folder from the root (placeOf).
// The session copy's `copy`: its name, the launch's id, which a resumed conversation's `session` is not (Codex's review,
// answer 130); `session` when none is given.
export type BackupsFor = { kind: "project"; project: string } | { kind: "session"; data: string; copy?: string } | { kind: "writer"; data: string; parent: string };
export function backupsPlace(into: BackupsFor, session: string, id: string): { root: string; rel: string } {
  if (into.kind === "project") return { root: into.project, rel: `.tachikoma/backups/${session}/${id}` };
  if (into.kind === "session") return { root: into.data, rel: `copies/${into.copy ?? session}/backups/${id}` };
  return { root: into.data, rel: `writers/${session}/${into.parent}/backups/${id}` };
}

// How writing a merge ended. `refused`: nothing written and no log started (a plan holding a conflict, or a backups'
// place refused, with why); `done`: every file written, the log's done row last; `undone`: a write failed (`error`) and
// every step begun was undone, but for `changed`, files someone changed since, left as they are; `notUndone`: the undo
// itself failed (`undoError`) and stopped there, `notPut` naming the files not put back, each with its backup when it has
// one. `backups`: the attempt's backups folder.
export type Written =
  | { kind: "refused"; why: string }
  | { kind: "done"; log: string; backups: string }
  | { kind: "undone"; log: string; backups: string; error: string; changed: string[] }
  | { kind: "notUndone"; log: string; backups: string; error: string; undoError: string; changed: string[]; notPut: { path: string; backup?: string; unread?: true }[] };

// A test's hook, given each file's step (step 12's, StagedStep) and its path.
type MergeStep = (at: StagedStep, rel: string) => void | Promise<void>;

// Internal reasons, which W71 gives as its `<error>`.
const HOLDS_CONFLICTS = "the merge holds a conflict, so none of it is written";
const CHANGED = "changed in the folder since the merge was checked";
const OTHER: Fingerprint = { kind: "other" };

// Release 12b plan, step 16 (design, section 2, "Writing", "The log" and "Undoing"): a checked plan (checkMerge) written
// in one go, as a new attempt (the plan's A20). A plan that holds a conflict is never written. The backups' place
// (`backups`, from backupsPlace) is found and checked first, as apply finds its own (placeOf: no part of it a link, each
// missing folder made one at a time and read again), and the merge stops with nothing written if it is refused; then the
// log's first row, naming `folder` (the target's folder on the host, which recovery opens once no box runs over it), the
// attempt's backups folder, which is made next, and the records for Restore code it is given (`records`; release 12b
// plan, step 31, answers 110 and 111); then each file in the plan's order, deletes first: backed up before it
// is touched, by the host, the bytes taken out through the box's workspace when a box runs over the target (A4); written
// in step 12's logged steps on the host, or through step 13's split swap, with the merge's executable bit passed and the
// check's fingerprint as what the target must still hold; the done row last. A write that fails is undone (undo). A
// backups' root or a writer's folder that cannot be read is a refusal too, with its error, as nothing is written then
// (step 16's review). The caller holds the target folder's merge lock (inMergeLock, mergeLock.ts; the plan's A6) around
// this call, its check under the lock, and so its undo: nothing here takes it.
export async function writeMerge(
  copy: { folder: string; manifest: Manifest },
  target: Target,
  folder: string,
  plan: MergePlan,
  opts: { backups: { root: string; rel: string }; step?: MergeStep; records?: LogRecord[] },
): Promise<Written> {
  if (plan.conflicts.length > 0) return { kind: "refused", why: HOLDS_CONFLICTS };
  const folds = copy.manifest.ignoresCase ?? false;
  let root: string;
  let rel: string;
  let backups: string;
  let log: string;
  try {
    root = realpathSync.native(opts.backups.root);
    const attempt = await nextAttempt(copy.folder);
    rel = `${opts.backups.rel}/${attempt}`;
    const place = await placeOf(root, rel, true, folds, true);
    if ("why" in place) return { kind: "refused", why: place.why };
    backups = place.file!; // with `make`, every folder on the way is there
    log = await startLog(copy.folder, attempt, { target: folder, backups, ...(opts.records?.length && { records: opts.records }) });
  } catch (err) {
    return { kind: "refused", why: errorText(err) };
  }
  const sides = "host" in target ? onHostSide(target.host, folds) : inBoxSide(target.box);
  const step: MergeStep = async (at, file) => opts.step?.(at, file);
  try {
    // Never into one already there: a later try's backups are its own.
    await mkdir(backups, { mode: 0o700 });
    if (!(await lstat(backups)).isDirectory()) throw new Error(`${backups} is not a folder`);
    const backupOf = async (f: Planned) => {
      if (f.expected.kind !== "file") return undefined;
      const at = await placeOf(root, `${rel}/${f.path}`, true, folds, true);
      if ("why" in at) throw new Error(at.why);
      return at.file!;
    };
    // The fast-merge plan, step 5: a box with the batched jobs writes the whole plan batched, every backup's place found
    // first; a plan holding a case-only rename is written one file at a time, as any is with no batched jobs.
    if (sides.writeAll && !plan.write.some((f) => f.pair !== undefined)) {
      const all: { f: Planned; backup?: string }[] = [];
      for (const f of plan.write) {
        const backup = await backupOf(f);
        all.push({ f, ...(backup !== undefined && { backup }) });
      }
      await sides.writeAll(log, all, step);
    } else for (const f of plan.write) await sides.write(log, f, await backupOf(f), step);
    await addRow(log, { row: "done" });
    return { kind: "done", log, backups };
  } catch (err) {
    return undo(sides, log, backups, errorText(err), { root, rel, folds });
  }
}

// What writing a merge does in its target, on the host or through a box. `write`: one file, backed up first to `backup`
// when it has one (a file the check saw there), its rows logged; `now`: what the target holds at a path, read as the
// writers read it, a second name not counted; `undo`: a path given back a backup's bytes with its executable bit, or
// removed (none), only while it still holds `was`, its undo rows logged first; `drop`: a staged file named by a row and
// never moved in, removed, or as `by` says when given (Drop); `unmake`: the folders the attempt made, each removed only
// while empty. `writeAll`, a box's alone with the batched jobs (the fast-merge plan, step 5): every file of a plan at
// once, each with its backup.
interface Sides {
  write(log: string, f: Planned, backup: string | undefined, step: MergeStep): Promise<void>;
  writeAll?(log: string, files: { f: Planned; backup?: string }[], step: MergeStep): Promise<void>;
  now(rel: string): Promise<Fingerprint>;
  undo(log: string, rel: string, was: Fingerprint, from?: { file: string; sha256: string; exec: boolean }): Promise<void>;
  drop(staged: string, by?: Drop): Promise<void>;
  unmake(files: FileStep[]): Promise<void>;
}

// What a streamed log's answers say of a staged name (release 12d plan, step 10): "left", never touched; a hash, removed
// only while the plain file there has it. A name with none is removed by its name, as every name of a log with no marker.
type Drop = "left" | { sha256: string };

// Each staged name of a streamed log, by its file's path, decided in the order the names were staged (`streamed`; the
// undo walks the files back): a made file by its hash, and on; a taken name left, a failed one by its hash when its
// answer has one, else by its name, and the first name with no answer by its name; every name after these three left,
// as never sent. Step 9's reader has refused a log whose answers are not an unbroken run from the first name. None for a
// log with no marker.
function dropsOf(log: MergeLog): Map<string, Drop | undefined> {
  const drops = new Map<string, Drop | undefined>();
  let ended = false;
  for (const rel of log.streamed ?? []) {
    const f = log.files.find((g) => g.path === rel)!;
    if (ended || f.answer === "taken") drops.set(rel, "left");
    else drops.set(rel, f.sha256 === undefined ? undefined : { sha256: f.sha256 });
    ended ||= f.answer !== "made";
  }
  return drops;
}

// Undoing (design, section 2, "Undoing"): the steps begun, from the log, in reverse order, each file judged by what the
// target holds now (never by its stage alone, which says "moved" only once a later row follows: step 11's review): the
// merge's "after" means put back, a replaced or deleted file from its backup with its executable bit, under its own
// spelling, an added file removed; the "before" means never written, and a staged file named by a row is removed;
// anything else was changed by someone since, and is left alone and reported. Then the folders the attempt made, now
// empty, are removed, and the log ends with its undone row. An undo that fails stops there and names the files not put
// back with their backups, the log left without its undone row for recovery (step 17). Each backup is found again as the
// write found its place, from the backups' root (`place`: placeOf, no part of the way a link), so one whose folder was
// made a link since is never read; that refusal fails the undo, naming the file and its backup (step 16's review).
// Release 12b plan, step 17: an undo a crash cut short is finished the same way, the files staged by its own rows and
// never moved in removed first; and a staged file a row names and never moved in is removed whatever the target now
// holds, as a file changed since was not that staged file. Release 12d plan, step 10: in a streamed log, as its answers
// say (dropsOf), decided before the walk back; a name of the undo's own rows is still removed by its name.
async function undo(sides: Sides, log: string, backups: string, error: string, place: { root: string; rel: string; folds: boolean }): Promise<Extract<Written, { kind: "undone" | "notUndone" }>> {
  const changed: string[] = [];
  let files: FileStep[] = [];
  let begun: string[] = [];
  let drops = new Map<string, Drop | undefined>();
  try {
    const read = await readLog(log);
    files = [...read.files].reverse();
    begun = read.undo.flatMap((u) => (u.staged === undefined ? [] : [u.staged]));
    drops = dropsOf(read);
  } catch (err) {
    return { kind: "notUndone", log, backups, error, undoError: errorText(err), changed, notPut: [] };
  }
  const backupOf = (f: FileStep) => (f.before.kind === "file" ? path.join(backups, ...f.path.split("/")) : undefined);
  try {
    for (const staged of begun) await sides.drop(staged);
  } catch (err) {
    // Nothing put back yet: every file that may have been written.
    const notPut = files.filter((g) => g.after !== undefined);
    return { kind: "notUndone", log, backups, error, undoError: errorText(err), changed, notPut: notPut.map((g) => ({ path: g.path, ...(backupOf(g) !== undefined && { backup: backupOf(g) }) })) };
  }
  for (const [i, f] of files.entries()) {
    try {
      const now = await sides.now(f.path);
      if (f.after !== undefined && sameFingerprint(now, f.after)) {
        const before = f.before;
        let from: { file: string; sha256: string; exec: boolean } | undefined;
        if (before.kind === "file") {
          const at = await placeOf(place.root, `${place.rel}/${f.path}`, false, place.folds, true);
          if ("why" in at) throw new Error(at.why);
          // A folder on the way gone: the put-back fails on the missing file with the system's own error.
          from = { file: at.file ?? backupOf(f)!, sha256: before.sha256, exec: before.exec ?? false };
        }
        await sides.undo(log, f.path, f.after, from);
      } else {
        if (f.staged !== undefined) {
          await addRow(log, { row: "undo", path: f.path });
          await sides.drop(f.staged, drops.get(f.path));
        }
        // Logged, so a launch that finishes taking back the merge's records after its undone row knows the files whose
        // records stay (release 12b plan, step 31; answer 112).
        if (!sameFingerprint(now, f.before)) {
          await addRow(log, { row: "left", path: f.path });
          changed.push(f.path);
        }
      }
    } catch (err) {
      // This file, and those still to undo that may have been written; for a staged file whose contents could not be
      // read (drop), that file in its place, as this one was never written (answers.md item 27).
      const unread = (err as { unread?: string }).unread;
      const notPut = files.slice(i).filter((g) => (g === f ? unread === undefined : g.after !== undefined));
      return {
        kind: "notUndone",
        log,
        backups,
        error,
        undoError: errorText(err),
        changed,
        notPut: [
          ...(unread === undefined ? [] : [{ path: unread, unread: true as const }]),
          ...notPut.map((g) => ({ path: g.path, ...(backupOf(g) !== undefined && { backup: backupOf(g) }) })),
        ],
      };
    }
  }
  try {
    await sides.unmake(files);
    await addRow(log, { row: "undone" });
  } catch (err) {
    return { kind: "notUndone", log, backups, error, undoError: errorText(err), changed, notPut: [] };
  }
  return { kind: "undone", log, backups, error, changed };
}

// What recovery of a writer's newest log found and did. `none`: no log, or the newest ended with its undone row, so
// nothing is left to do; `done`: it ended with its done row, so only the copy's removal is left; `later`: a box runs over
// the folder the log names, or that cannot be told, so the log is left as it is, for a later launch; `undone`: every
// step begun undone, but for `changed`, files someone changed since, left as they are (W79's facts); `notUndone`: the
// undo failed (`error`) and stopped there, `notPut` naming the files not put back, each with its backup when it has one
// (W80's facts); `unread`: the newest log, or the writer's folder, could not be read, `error` the reader's own words,
// which name the file, and nothing is done (step 17's review, answer 37). `target`: the folder the log's first row names.
export type Recovered =
  | { kind: "none" }
  | { kind: "unread"; error: string }
  | { kind: "done"; target: string }
  | { kind: "later"; target: string }
  | { kind: "undone"; target: string; changed: string[] }
  | { kind: "notUndone"; target: string; error: string; changed: string[]; notPut: { path: string; backup?: string; unread?: true }[] };

// Release 12b plan, step 17 (design, section 2, "After a crash"): recovery of the newest log of the writer's folder
// `folder`, as a later launch or `tachi review` runs it, with the writer's own lock held by the caller. A log that ended
// is read only: its target is not opened. Otherwise the merge lock of the folder its first row names is taken and held
// throughout (`data`, `say`, `signal` and `once` as inMergeLock takes them), and, with it held and before the host first opens
// that folder, Docker is asked whether a box runs over it (boxOver; `run`); the log is left for later if one does or it
// cannot be told. Then the steps begun are undone as a failed write's are (undo), on the host, in the folder and from the
// backups the first row names, never the manifest's: each file judged by what the folder holds now, not by its stage; a
// staged file a row names and never moved in removed, in a streamed log as its answers say (release 12d plan, step 10);
// the folders the attempt may have made (each file's row names the
// topmost one missing, as a box's swap's own list lived only in the process that crashed) removed while empty; an undo
// already begun finished. A deleted file a box's merge put back is given what the host's write gives a file it makes
// (stagedWrite), as the bits the box's look saw lived only in that process too. Each backup is found from the root of
// its file system, so no part of its way may have become a link since the write found it.
export async function recoverMerge(folder: string, opts: { data?: string; run?: DockerRun; say?: (line: string) => void; signal?: AbortSignal; once?: boolean } = {}): Promise<Recovered> {
  let log: MergeLog | undefined;
  try {
    log = await newestLog(folder);
  } catch (err) {
    return { kind: "unread", error: errorText(err) };
  }
  if (!log || log.ended === "undone") return { kind: "none" };
  const { target, backups } = log;
  if (log.ended === "done") return { kind: "done", target };
  const lock = { ...(opts.data !== undefined && { data: opts.data }), ...(opts.say && { say: opts.say }), ...(opts.signal && { signal: opts.signal }), ...(opts.once && { once: true }) };
  return inMergeLock(
    target,
    async (): Promise<Recovered> => {
      if ((await boxOver(target, opts.run)) !== "none") return { kind: "later", target };
      let sides: Sides;
      let folds: boolean;
      try {
        folds = ignoresCase(target);
        sides = onHostSide(target, folds);
      } catch (err) {
        const notPut = [...log.files].reverse().filter((f) => f.after !== undefined);
        return { kind: "notUndone", target, error: errorText(err), changed: [], notPut: notPut.map((f) => ({ path: f.path, ...(f.before.kind === "file" && { backup: path.join(backups, ...f.path.split("/")) }) })) };
      }
      const root = path.parse(backups).root;
      const rel = path.relative(root, backups).split(path.sep).join("/");
      const got = await undo(sides, log.file, backups, "", { root, rel, folds });
      if (got.kind === "notUndone") return { kind: "notUndone", target, error: got.undoError, changed: got.changed, notPut: got.notPut };
      return { kind: "undone", target, changed: got.changed };
    },
    lock,
  );
}

// A host folder, written in step 12's logged steps (writeHostFile, stagedWrite), each path found by apply's own finder.
function onHostSide(folder: string, folds: boolean): Sides {
  const root = realpathSync.native(folder);
  const fail = (got: Outcome) => {
    if (got.result !== "applied") throw new Error(got.why ?? got.result);
  };
  return {
    write: async (log, f, backup, step) => {
      if (backup !== undefined) {
        const at = await placeOf(root, f.path, false, folds);
        if ("why" in at) throw new Error(at.why);
        if (at.blocked || !at.file || f.expected.kind !== "file") throw new Error(CHANGED);
        await copyFile(at.file, backup, constants.COPYFILE_EXCL);
        await flushed(backup);
        if ((await hashFile(backup)) !== f.expected.sha256) throw new Error(CHANGED);
      }
      const source = f.source && { file: f.source.file, exec: f.source.exec };
      fail(await writeHostFile(log, root, { path: f.path, expected: f.expected, ...(source && { source }) }, folds, (at) => step(at, f.path)));
    },
    now: async (rel) => {
      const place = await placeOf(root, rel, false, folds);
      // A second name changes nothing in what the path holds.
      if ("why" in place) return place.why === hardLinked(rel) ? fingerprintOf(path.join(root, ...rel.split("/"))) : OTHER;
      if (place.blocked) return OTHER;
      return place.file ? fingerprintOf(place.file) : NONE;
    },
    undo: async (log, rel, was, from) => {
      let read: Fingerprint = NONE;
      const got = await stagedWrite(root, rel, from && { file: from.file, exec: from.exec }, folds, {
        announce: () => addRow(log, { row: "undo", path: rel }),
        name: (staged) => addRow(log, { row: "undo", path: rel, staged }),
        readBack: async (staged) => {
          read = staged === undefined ? NONE : await fingerprintOf(staged);
        },
        asChecked: async (at) => sameFingerprint(at === undefined ? NONE : await fingerprintOf(at), was),
        // The backup's bytes, as the merge took them, and still the staged file read back.
        asRead: async (staged) => read.kind === "file" && read.sha256 === from?.sha256 && sameFingerprint(await fingerprintOf(staged), read),
      });
      fail(got);
    },
    drop: async (staged, by) => {
      if (by === "left") return;
      // Found as any path is, so no link on the way is followed; only a plain file is removed.
      const place = await placeOf(root, staged, false, folds);
      if ("why" in place || !place.file) return;
      if (!(await lstat(place.file).catch(() => undefined))?.isFile()) return;
      // Its hash read at its own turn, just before the removal. A file put at the name between the read and the removal
      // would still be removed (release 12d plan, step 10). A file that cannot be read is left, and the undo fails on it,
      // so the log is kept for the next launch to try it again, the file named (`unread`; answers.md item 27).
      if (by !== undefined) {
        const sha256 = await hashFile(place.file).catch((err: unknown) => {
          // Gone since it was looked at: as a name already gone, nothing to remove (answers.md item 28).
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw Object.assign(err as Error, { unread: staged });
        });
        if (sha256 !== by.sha256) return;
      }
      await unlink(place.file);
    },
    unmake: async (files) => {
      for (const f of files) {
        if (f.missing === undefined) continue;
        // From the file's own folder up to the topmost one the attempt found missing, each only while a real, empty folder;
        // one never made, as a crash while they were made leaves it (release 12b plan, step 17), is passed over.
        const parts = f.path.split("/");
        for (let i = parts.length - 1; i >= f.missing.split("/").length; i--) {
          const place = await placeOf(root, parts.slice(0, i).join("/"), false, folds);
          if ("why" in place) break;
          if (!place.file) continue;
          const st = await lstat(place.file).catch(() => undefined);
          if (!st) continue;
          if (!st.isDirectory()) break;
          if (!(await rmdir(place.file).then(() => true, () => false))) break;
        }
      }
    },
  };
}

// A folder a box runs over, written only through that box's workspace (look, copyOut, swapIn, unstage), the host
// writing only the backups, into its own place. Each file: a look, which must find what the check saw, a plain file
// with one name or nothing; its backup copied out, checked to be that file; for an added file whose folder is missing, a
// look for the topmost missing one, for its row; then step 13's split swap, its rows written at the points it gives. A
// swap whose answer was lost is settled by looking again: with the logged "after" the move was made; with the "before"
// it was not, and the staged file and the folders the swap made are removed, and the write has failed; a box that cannot
// be reached to look fails the write, what is left being recovery's (step 17). An added file is given the writer's copy's
// own permission bits, as this machine reads them, with the merge's executable bit set (answers.md, answer 32), as
// Restore code gives a swap a file's own bits; a deleted file put back, the bits the box's look saw before the delete.
function inBoxSide(ws: Workspace): Sides {
  // As inBox has them: the box's path rules, or this system's where a test's stand-in runs here.
  const p = path.posix.isAbsolute(ws.root) ? path.posix : path.win32;
  const abs = (rel: string) => p.join(ws.root, ...rel.split("/"));
  const relOf = (at: string) => p.relative(ws.root, at).split(p.sep).join("/");
  // What only this process knows, for its own undo: the folders each file's swap made, a backed-up file's bits, and
  // what is known of each logged temporary name (Known, by the name as its row has it; the fast-merge plan, step 2b).
  const made = new Map<string, Made[]>();
  const modes = new Map<string, number>();
  const owns = new Map<string, Known>();
  const ownBits = async (file: string) => (await lstat(file)).mode & 0o777;
  const expectOf = (seen: Awaited<ReturnType<Workspace["look"]>>) =>
    seen.kind === "file"
      ? { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256, exec: (seen.mode & 0o100) !== 0 } }
      : seen.kind === "absent" && seen.folder !== undefined
        ? { folder: seen.folder }
        : {};
  const skipped = (why: string) => new Error(`the box's swap skipped it (${why})`);
  // Set when a batched write's start gave no whole answer, its program known ended: the folders it made are not known,
  // so the undo's last act removes, through the box, those the log names missing (the fast-merge plan, step 5; Q8).
  let startLost = false;
  // A batched look's answer, or its look's error thrown.
  const looked = (got: Looked | LookFailed): Looked => {
    if (got.kind === "error") throw Object.assign(new Error(got.error), got.code ? { code: got.code } : {});
    return got;
  };
  const { swapMany, lookMany, takeMany, unmakeMany } = ws;
  // The fast-merge plan, step 5 (its section 3.2): the whole plan through the box's batched jobs, in the one-file
  // write's order of checks. One look: every file what the check saw, or nothing is written. One take of the backups,
  // each expected by the look's folder and file, and kept only with the look's hash. One look at the folders above the
  // added files whose folder is missing, for each one's row. Every file's row, then the batched swap: every name logged
  // once start many has answered, after the stream's marker, each file's answer from the bytes stream logged as it comes
  // (release 12d plan, step 9), each file's "after" logged just before its own "go", what is known of each name kept
  // for the undo. A file whose finish gave no answer is looked at once its program is known ended: moved, the files
  // after it go on in one more finish call; else the write fails. Every other way it ends fails the write, so the undo,
  // which this leaves the bits, the folder lists and what is known of each name it needs, runs as after the one-file
  // write.
  const writeAll =
    swapMany &&
    lookMany &&
    takeMany &&
    unmakeMany &&
    (async (log: string, list: { f: Planned; backup?: string }[], step: MergeStep) => {
      if (list.length === 0) return;
      const paths = list.map(({ f }) => abs(f.path));
      const seen = (await lookMany.call(ws, paths)).map(looked);
      for (const [i, s] of seen.entries()) {
        if ((s.kind !== "file" && s.kind !== "absent") || (s.kind === "file" && s.names > 1) || !sameFingerprint(fromLook(s), list[i]!.f.expected)) throw new Error(CHANGED);
      }
      const backed = list.flatMap(({ backup }, i) => (backup !== undefined && seen[i]!.kind === "file" ? [i] : []));
      if (backed.length) {
        const files = backed.map((i) => seen[i] as Extract<Looked, { kind: "file" }>);
        const got = await takeMany.call(
          ws,
          backed.map((i) => paths[i]!),
          backed.map((i) => list[i]!.backup!),
          undefined,
          files.map((s) => ({ folder: s.folder, file: s.file })),
        );
        const bad = backed.flatMap((_i, j) => (got[j]!.kind !== "file" || (got[j] as Extract<Taken, { kind: "file" }>).sha256 !== files[j]!.sha256 ? [j] : []));
        if (bad.length) {
          // Only the backups the take made: a skipped file's was never written (Codex's review).
          for (const j of bad) if (got[j]!.kind === "file") await unlink(list[backed[j]!]!.backup!).catch(() => undefined);
          throw new Error(CHANGED);
        }
        for (const [j, i] of backed.entries()) modes.set(list[i]!.f.path, files[j]!.mode);
      }
      // The folders on the way to each added file whose folder is missing, asked once each.
      const ways = list.map(({ f }, i) => {
        const s = seen[i]!;
        if (!f.source || s.kind !== "absent" || s.folder !== undefined) return [];
        const parts = f.path.split("/");
        return parts.slice(1).map((_p, n) => parts.slice(0, n + 1).join("/"));
      });
      const prefixes = [...new Set(ways.flat())];
      const answers = new Map<string, Looked | LookFailed>();
      if (prefixes.length) for (const [n, got] of (await lookMany.call(ws, prefixes.map(abs))).entries()) answers.set(prefixes[n]!, got);
      const missing = ways.map((way) => way.find((prefix) => looked(answers.get(prefix)!).kind === "absent"));
      // The fast-merge plan, step 10b: the log held open from the first row to the last file's answer, each row still
      // flushed before its step, and closed once, whichever way the write ends. A close refused after a clean write fails
      // the write, every file moved by then (limit L10); one refused after another failure leaves that failure's error.
      const held = await holdLog(log);
      let failed = true;
      try {
        for (const [i, { f }] of list.entries()) {
          await held.add({ row: "file", path: f.path, before: f.expected, ...(missing[i] === undefined ? {} : { missing: missing[i] }) });
          await step("announced", f.path);
        }
        const many: ManyFile[] = [];
        for (const [i, { f }] of list.entries()) {
          const bytes = f.source && { from: f.source.file, sha256: f.source.sha256, mode: await ownBits(f.source.file), exec: f.source.exec };
          many.push({ abs: paths[i]!, ...(bytes && { bytes }), expect: expectOf(seen[i]!) });
        }
        const names: (string | undefined)[] = [];
        const afters: Fingerprint[] = [];
        const done = await swapMany.call(ws, many, {
          named: async (started) => {
            for (const [i, s] of started.entries()) {
              names[i] = s.staged;
              made.set(list[i]!.f.path, s.made);
            }
            // The stream's marker, before the first name; none for a batch with no name, deletes only (release 12d
            // plan, step 9).
            if (started.some((s) => s.staged !== undefined)) await held.add({ row: "stream" });
            for (const [i, s] of started.entries()) {
              if (s.staged === undefined) continue;
              owns.set(relOf(s.staged), { kind: "unsent" });
              await held.add({ row: "staged", path: list[i]!.f.path, staged: relOf(s.staged) });
              await step("named", list[i]!.f.path);
            }
          },
          // What is known of the name kept first, then the box's answer logged and flushed before the next file is sent
          // (release 12d plan, step 9): made, with its hash; taken; failed, with the written hash only when it was not
          // the planned one. Told sent, or not made, logs nothing (Q6).
          known: async (k, what) => {
            owns.set(relOf(names[k]!), what);
            if (what.kind === "lost" && !what.failed) return;
            const hash = what.kind === "file" && "sha256" in what ? what.sha256 : undefined;
            const answer = what.kind === "taken" ? "taken" : what.failed ? "failed" : "made";
            await held.add({ row: "answer", path: list[k]!.f.path, answer, ...(hash !== undefined && { sha256: hash }) });
          },
          read: async (k, got) => {
            afters[k] = got ? { kind: "file", sha256: got.sha256, exec: (got.mode & 0o100) !== 0 } : NONE;
            await held.add({ row: "after", path: list[k]!.f.path, after: afters[k]! });
            await step("read", list[k]!.f.path);
          },
          moved: (k) => step("moved", list[k]!.f.path),
          // Asked only once the finish's program is known ended: today's rule for the one file in doubt.
          unknown: async (k) => sameFingerprint(fromLook(await ws.look(paths[k]!)), afters[k]!),
        });
        if (done.kind === "skipped") throw skipped(done.why);
        if (done.kind === "startLost") startLost = true;
        if (done.kind !== "done") throw new Error(done.error);
        failed = false;
      } finally {
        const closed = held.close();
        if (failed) await closed.catch(() => undefined);
        else await closed;
      }
    });
  return {
    ...(writeAll && { writeAll }),
    write: async (log, f, backup, step) => {
      const at = abs(f.path);
      const seen = await ws.look(at);
      if ((seen.kind !== "file" && seen.kind !== "absent") || (seen.kind === "file" && seen.names > 1) || !sameFingerprint(fromLook(seen), f.expected)) throw new Error(CHANGED);
      if (backup !== undefined && seen.kind === "file") {
        const got = await ws.copyOut(at, backup, { folder: seen.folder, file: seen.file });
        if (got.kind !== "file" || got.sha256 !== seen.sha256) {
          // Only the backup the copy made: a skipped file's was never written (Codex's review).
          if (got.kind === "file") await unlink(backup).catch(() => undefined);
          throw new Error(CHANGED);
        }
        modes.set(f.path, seen.mode);
      }
      let missing: string | undefined;
      if (f.source && seen.kind === "absent" && seen.folder === undefined) {
        const parts = f.path.split("/");
        for (let i = 1; i < parts.length && missing === undefined; i++) {
          const prefix = parts.slice(0, i).join("/");
          if ((await ws.look(abs(prefix))).kind === "absent") missing = prefix;
        }
      }
      await addRow(log, { row: "file", path: f.path, before: f.expected, ...(missing === undefined ? {} : { missing }) });
      await step("announced", f.path);
      const bytes = f.source && { from: f.source.file, sha256: f.source.sha256, mode: await ownBits(f.source.file), exec: f.source.exec };
      let staged: string | undefined;
      let swapMade: Made[] = [];
      let read: Staged | undefined;
      let after: Fingerprint = NONE;
      const done = await ws.swapIn(at, bytes, expectOf(seen), {
        named: async (name, folders) => {
          staged = name;
          swapMade = folders;
          made.set(f.path, folders);
          if (name === undefined) return;
          owns.set(relOf(name), { kind: "unsent" });
          await addRow(log, { row: "staged", path: f.path, staged: relOf(name) });
          await step("named", f.path);
        },
        read: async (got) => {
          read = got;
          after = got ? { kind: "file", sha256: got.sha256, exec: (got.mode & 0o100) !== 0 } : NONE;
          await addRow(log, { row: "after", path: f.path, after });
          await step("read", f.path);
        },
        known: (what) => void owns.set(relOf(staged!), what),
      });
      if (done.kind === "skipped") throw skipped(done.why);
      if (done.kind === "unknown") {
        const now = fromLook(await ws.look(at));
        if (!sameFingerprint(now, after)) {
          if (sameFingerprint(now, f.expected)) await ws.unstage({ ...(staged !== undefined && { staged }), ...(read && { file: read.file }), made: swapMade });
          throw new Error(done.error);
        }
      }
      await step("moved", f.path);
    },
    now: async (rel) => fromLook(await ws.look(abs(rel))),
    undo: async (log, rel, was, from) => {
      const at = abs(rel);
      const seen = await ws.look(at);
      if (!sameFingerprint(fromLook(seen), was)) throw new Error(CHANGED);
      await addRow(log, { row: "undo", path: rel });
      const bytes = from && { from: from.file, sha256: from.sha256, mode: modes.get(rel) ?? (await ownBits(from.file)), exec: from.exec };
      const done = await ws.swapIn(at, bytes, expectOf(seen), {
        named: async (name) => {
          if (name !== undefined) await addRow(log, { row: "undo", path: rel, staged: relOf(name) });
        },
      });
      if (done.kind === "skipped") throw skipped(done.why);
      // Settled by the whole fingerprint put back, the executable bit with the bytes (the fast-merge plan, step 2b).
      if (done.kind === "unknown") {
        const now = fromLook(await ws.look(at));
        if (!sameFingerprint(now, from ? { kind: "file", sha256: from.sha256, exec: from.exec } : NONE)) throw new Error(done.error);
      }
    },
    // By what this process knows of the name: left when nothing of the swap's can be there; the swap's own file only
    // while it is that very file; else by its exact name, a name from an earlier process's undo among them.
    drop: async (staged) => {
      const known = owns.get(staged);
      if (known?.kind === "unsent" || known?.kind === "taken") return;
      await ws.unstage({ staged: abs(staged), ...(known?.kind === "file" && { file: known.file }), made: [] });
    },
    unmake: async (files) => {
      // A batched start whose answer was lost: the folders the log names missing, removed through the box while real and
      // empty, deepest first (the fast-merge plan, step 5; Q8 (a)).
      const climbs = startLost ? files.flatMap((f) => (f.missing === undefined ? [] : [{ path: abs(f.path), missing: abs(f.missing) }])) : [];
      if (climbs.length) await unmakeMany!.call(ws, climbs.sort((a, b) => b.path.split(p.sep).length - a.path.split(p.sep).length));
      for (const f of files) {
        const folders = made.get(f.path);
        if (folders?.length) await ws.unstage({ made: folders });
      }
    },
  };
}

// A file just written, flushed to disk before the step it is kept for goes on.
async function flushed(file: string): Promise<void> {
  const out = await open(file, "r+");
  try {
    await out.sync();
  } finally {
    await out.close();
  }
}
