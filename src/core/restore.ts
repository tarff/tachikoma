// Restore code (release 9 design, "How files are kept and put back"; plan, step 13): the files the lead changed from a
// prompt on put back as they were just before it, from the store of copies (checkpoints.ts), through the session's
// workspace, so the box's files are never opened on the host (release 7 design). First the check: each file is looked
// at, following no link, and one question lists those not as the lead last left them. Then each file in the design's
// order (review point 9): its bytes copied once into the restore's own folder, the copy told the file and folder the
// question saw (rev 3), the copy's fingerprint the question's; then the swap, told the same, which stages, checks last
// and writes. The answer is data, its reasons section 3's words; the window says the lines (step 19).
//
// Each swap tells a record in the restore's folder what it may leave if Docker stops, or the process is killed, before
// its own clean-up runs; the next Restore code in the same place removes exactly what such a record holds, through that
// place's workspace (step 10's proposal (a), the user's choice). A session never restored again in that place keeps
// its leftovers, a known limit.

import { randomUUID } from "node:crypto";
import { closeSync, type Dirent, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import type { Looked, Seen, Skipped } from "../exec/local.js";
import type { Flight, Left, Made, Workspace } from "../exec/workspace.js";
import type { ToolContext } from "../tools/tool.js";
import type { Checkpoints, Last, PutBack, Refusal } from "./checkpoints.js";
import { REWIND_WORDS } from "./rewindWords.js";
import { RESTORES } from "./sessions.js";
import type { Read } from "./transcript.js";
import { errorText } from "./types.js";

// In a restore's folder, `restores\<id>`: beside each safety copy (named 1, 2, ... in the restore's order) its file's
// path, one JSON row each, so a restore picked by mistake can be undone by hand (design, "A safety copy"); and the
// record of each swap in flight.
export const INDEX = "files.jsonl";
export const IN_FLIGHT = "in-flight.jsonl";

const R = REWIND_WORDS.reasons;
// The merge lock of the folder files are put back in (release 12b plan, step 14): the file tools' own call.
type Locked = NonNullable<ToolContext["locked"]>;

// A file not put back, with section 3's reason; `at`, for a link, the link's place, which the line names: a link on the
// way and a link at the file both say "it is a link" (step 9's review, the user's choice).
export type NotPut = { path: string; reason: string; at?: string };
// A file to put back, with what to put there and what the look at the question saw. `bit`: the fingerprint last left on
// it holds an executable bit, as a merge's does (release 12b plan, step 22), so the bit the question's look saw is
// checked again at its safety copy and expected by its swap.
interface Target {
  path: string;
  put: Exclude<PutBack["put"], "cannot">;
  seen: Seen;
  bit?: true;
}
// The check before the question: the files to put back; those of them not as the lead last left them, for the
// question; those set aside at the look; and those whose first copy could not be kept, which nothing stands in for.
export interface Checked {
  files: Target[];
  changed: string[];
  notPut: NotPut[];
  cannot: string[];
}
// The restore's id and its own folder, made before any file is touched; `failed`, why the folder could not be made,
// which leaves each file that needs a safety copy untouched.
export interface Begun {
  id: string;
  folder: string;
  failed?: string;
}
// Tests' hooks: after the folder is made and before the first safety copy; after a file's safety copy and before its
// swap; between one file and the next.
export interface RestoreHooks {
  begun?(): unknown;
  copied?(file: string): unknown;
  between?(file: string): unknown;
}
// How many files were put back, each not put back with its reason, those that cannot be, and the safety folder;
// `stopped`, only after a stop, the files the stop left untouched, in order: the one it cut off and those not reached;
// `unknown`, only when there are some, the files whose box finish lost its answer, so whether they were put back cannot
// be known, each with why (step 13's review, round 2, the user's choice); the store is told nothing of them.
export interface Restored {
  id: string;
  folder: string;
  put: number;
  notPut: NotPut[];
  cannot: string[];
  stopped?: string[];
  unknown?: { path: string; error: string }[];
}
// `boxStopped`: live mode's box is known to have stopped before any file was touched, so nothing was done (release 9
// plan, step 14, the user's choice); the window says REWIND_WORDS.boxStopped.
export type Outcome = { kind: "refused"; refusal: Refusal } | { kind: "boxStopped" } | { kind: "declined" } | ({ kind: "done" } & Restored);

// The whole of Restore code to before prompt `n` (plan, step 13): the store's refusal, if any, and nothing done; the
// check, and its question when a file is not as the lead left it, a no changing nothing; then the restore's folder and
// the files. `signal` is the user's stop (Esc; step 13's review, the user's choice). `locked`: the merge lock of the
// folder the files are put back in, which putBack holds (release 12b plan, step 14).
export async function restoreCode(o: {
  store: Checkpoints;
  workspace: Workspace;
  folder: string;
  read: Pick<Read, "accepted" | "incomplete">;
  n: number;
  ask: (names: [string, ...string[]]) => Promise<boolean>;
  hooks?: RestoreHooks;
  signal?: AbortSignal;
  locked?: Locked;
}): Promise<Outcome> {
  const checked = await check(o.store, o.workspace, o.folder, o.read, o.n);
  if ("refused" in checked) return { kind: "refused", refusal: checked.refused };
  if ("boxStopped" in checked) return { kind: "boxStopped" };
  const [first, ...rest] = checked.changed;
  if (first !== undefined && !(await o.ask([first, ...rest]))) return { kind: "declined" };
  // Looked at again after the yes, as the box can stop while the question is open (step 14's review, the user's
  // choice).
  if (liveBoxStopped(o.store, o.workspace)) return { kind: "boxStopped" };
  return { kind: "done", ...(await putBack(o.store, o.workspace, o.folder, checked, begin(o.folder), o.hooks, o.signal, o.locked)) };
}

// Whether live mode's box is known to have stopped (release 9 plan, step 14, the user's choice); copy mode's never
// counts, as each file there keeps its own line. Step 15's combined choice asks it after its question too.
export const liveBoxStopped = (store: Checkpoints, workspace: Workspace) => store.place === "live" && workspace.stopped === true;

// The check first (plan, step 13, parts 1 to 3): the store's refusal; else the restore list, each file looked at and
// what the look saw kept for the rest of the restore. A link, something not a plain file and a file with another name
// are set aside here, as is one the look fails on; those whose fingerprint is not the one the lead left, or not known,
// are the question's. In live mode a box known to have stopped, after the store's refusal and again once the files
// are looked at (a look can be the call that finds Docker gone), gives `boxStopped`, nothing touched; in copy mode each
// file keeps its own line, as starting Tachikoma again makes a new copy, another place (release 9 plan, step 14, the
// user's choice).
export async function check(
  store: Checkpoints,
  workspace: Workspace,
  folder: string,
  read: Pick<Read, "accepted" | "incomplete">,
  n: number,
): Promise<{ refused: Refusal } | { boxStopped: true } | Checked> {
  const kept = store.open(folder, read);
  const refused = kept.refused(n);
  if (refused) return { refused };
  const stopped = () => liveBoxStopped(store, workspace);
  if (stopped()) return { boxStopped: true };
  const checked: Checked = { files: [], changed: [], notPut: [], cannot: [] };
  for (const f of kept.list(n)) {
    if (f.put === "cannot") {
      checked.cannot.push(f.path);
      continue;
    }
    let seen: Looked;
    try {
      seen = await workspace.look(f.path);
    } catch (err) {
      checked.notPut.push({ path: f.path, reason: errorText(err) });
      continue;
    }
    if (seen.kind !== "file" && seen.kind !== "absent") {
      checked.notPut.push(skipped(f.path, { kind: "skipped", why: seen.kind, at: seen.at }));
      continue;
    }
    if (seen.kind === "file" && seen.names > 1) {
      checked.notPut.push({ path: f.path, reason: R.hardLink });
      continue;
    }
    const bit = typeof f.last === "object" && f.last.exec !== undefined;
    checked.files.push({ path: f.path, put: f.put, seen, ...(bit && { bit }) });
    if (!asLeft(f.last, seen)) checked.changed.push(f.path);
  }
  return stopped() ? { boxStopped: true } : checked;
}

// Part 4: the restore's id and folder.
export function begin(folder: string): Begun {
  const id = randomUUID();
  const dir = path.join(folder, RESTORES, id);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { id, folder: dir };
  } catch (err) {
    return { id, folder: dir, failed: errorText(err) };
  }
}

// Parts 5 to 7: first the leftovers of earlier swaps in this place removed, only now that the user has said yes (step
// 13's review, the user's choice), the stop given to it too (step 15's re-check); then each file in turn, one that
// fails not stopping the others; then the store told the new state of each put back, so the next check compares
// against it. A state that cannot be recorded leaves the
// lead's: the next restore then asks about those files, which is the safe side. A stop is looked for before each
// file, and passed to the workspace's jobs, the box's taking it (step 10): a file is put back whole, or left whole, and
// a box swap the stop cuts off removes its new file, or leaves its record for the next clean-up. All of it inside
// `locked`, the merge lock of the folder written, when given (release 12b plan, step 14; A6), so no merge or file tool
// writes there meanwhile. The stop ends its wait too (step 14's review): nothing touched, every file named as stopped.
export async function putBack(
  store: Checkpoints,
  workspace: Workspace,
  folder: string,
  checked: Checked,
  begun: Begun,
  hooks: RestoreHooks = {},
  signal?: AbortSignal,
  locked?: Locked,
): Promise<Restored> {
  if (locked) {
    try {
      return await locked(() => putBack(store, workspace, folder, checked, begun, hooks, signal), signal);
    } catch (err) {
      if (signal?.aborted !== true || err !== signal.reason) throw err;
      return { id: begun.id, folder: begun.folder, put: 0, notPut: [...checked.notPut], cannot: checked.cannot, stopped: checked.files.map((f) => f.path) };
    }
  }
  await clearLeftovers(folder, store.place, workspace, signal);
  const notPut = [...checked.notPut];
  const now: { path: string; sha256: string | null }[] = [];
  const unknown: { path: string; error: string }[] = [];
  let stopped: string[] | undefined;
  await hooks.begun?.();
  for (const [k, f] of checked.files.entries()) {
    if (k > 0) await hooks.between?.(f.path);
    const failed = signal?.aborted ? "stopped" : await one(workspace, begun, k + 1, f, store.place, hooks, signal);
    if (failed === "stopped") {
      stopped = checked.files.slice(k).map((x) => x.path);
      break;
    }
    if (failed === undefined) now.push({ path: f.path, sha256: f.put === "delete" ? null : f.put.sha256 });
    else if ("unknown" in failed) unknown.push({ path: f.path, error: failed.unknown });
    else notPut.push(failed);
  }
  store.restored(folder, now);
  return {
    id: begun.id,
    folder: begun.folder,
    put: now.length,
    notPut,
    cannot: checked.cannot,
    ...(stopped && { stopped }),
    ...(unknown.length > 0 && { unknown }),
  };
}

// One file (review point 9): a file there has its bytes copied once into the restore's folder as `k`, told to expect
// the file and folder the question saw, and kept only if its fingerprint is the question's, its path then noted beside
// it; then the swap, told the same, stages, checks last and writes, or deletes. A file absent at the question needs no
// safety copy, and is put back only while still absent; with no restore folder it is not touched either (step 13's
// review, the user's choice). Undefined when put back; "stopped" when the user's stop cut a job off; `unknown` when the
// swap's answer was lost after its last step was sent, with why. For a file last left by a merge (`bit`), the
// fingerprint the safety copy must have and the swap expects holds the executable bit the question's look saw, so a bit
// changed while the question was open stops that file's restore and is not overwritten (release 12b plan, step 22).
async function one(
  workspace: Workspace,
  begun: Begun,
  k: number,
  f: Target,
  place: string,
  hooks: RestoreHooks,
  signal?: AbortSignal,
): Promise<NotPut | "stopped" | { unknown: string } | undefined> {
  const { seen } = f;
  if (begun.failed !== undefined) return { path: f.path, reason: R.safetyCopy(begun.failed) };
  if (seen.kind === "file") {
    const copy = path.join(begun.folder, String(k));
    let got: Seen | Skipped;
    try {
      got = await workspace.copyOut(f.path, copy, { folder: seen.folder, file: seen.file }, signal);
    } catch (err) {
      return stopping(err, signal) ? "stopped" : { path: f.path, reason: R.safetyCopy(errorText(err)) };
    }
    if (got.kind === "skipped") return skipped(f.path, got);
    if (got.kind === "absent" || got.sha256 !== seen.sha256 || (f.bit && execOf(got.mode) !== execOf(seen.mode))) {
      drop(copy);
      return { path: f.path, reason: R.changedWhileAsked };
    }
    const noted = append(path.join(begun.folder, INDEX), { copy: String(k), path: f.path, sha256: got.sha256 });
    if (noted !== null) {
      drop(copy);
      return { path: f.path, reason: R.safetyCopy(noted) };
    }
    await hooks.copied?.(f.path);
  }
  // Looked for again here, as the host's swap reads no stop (step 13's review, round 2).
  if (signal?.aborted) return "stopped";
  // The copy's executable bit, when a merge changed the file, is the put's own (checkpoints.ts), so the swap sets it.
  const bytes = f.put === "delete" ? undefined : f.put;
  const expect =
    seen.kind === "file"
      ? { folder: seen.folder, file: { id: seen.file, sha256: seen.sha256, ...(f.bit && { exec: execOf(seen.mode) }) } }
      : { ...(seen.folder !== undefined && { folder: seen.folder }) };
  try {
    const done = await workspace.swapIn(f.path, bytes, expect, { flight: flight(path.join(begun.folder, IN_FLIGHT), k, place), signal });
    if (done.kind === "unknown") return { unknown: done.error };
    return done.kind === "done" ? undefined : skipped(f.path, done);
  } catch (err) {
    return stopping(err, signal) ? "stopped" : { path: f.path, reason: errorText(err) };
  }
}

// Whether a job failed because of the user's stop: the box's jobs then give their Cancelled error (boxWorkspace.ts).
// Any other failure is the job's own, the stop set or not: the box's finish, which is never given the stop, can fail
// once its rename is done, and must not read as stopped and untouched (step 13's review, round 2).
const stopping = (err: unknown, signal: AbortSignal | undefined) => signal?.aborted === true && errorText(err) === "Cancelled";

// Whether a file is as the lead, or a restore, last left it (assumption 16: a fingerprint not known never is). A merge's
// fingerprint holds the executable bit too, compared with the bit the look gives (release 12b plan, step 22); on a
// system without the bit (Windows' host) both sides read none, as a merge there records the bit as not set
// (merge.ts, checkMerge) and the look reads no execute bit.
const asLeft = (last: Last, seen: Seen) =>
  seen.kind === "file"
    ? typeof last === "object" && last.sha256 === seen.sha256 && (last.exec === undefined || last.exec === execOf(seen.mode))
    : last === "absent";
// A mode's owner execute bit, as the merge's fingerprints read it (mergeLog.ts, fromLook).
const execOf = (mode: number) => (mode & 0o100) !== 0;

// Section 3's reason for a file a job skipped: another file at the path, found by the safety copy or the swap's checks,
// "replaced"; the same file with new contents "changed while it was being restored" (step 13's review, the user's
// choice).
function skipped(file: string, s: Skipped): NotPut {
  const reason = {
    link: R.link,
    other: R.notPlain,
    names: R.hardLink,
    folder: R.folderReplaced,
    replaced: R.replaced,
    changed: R.changedWhileRestored,
    // The new file's bytes not those its copy was recorded with: the copy damaged, or a box transfer cut short.
    staged: R.notWholeNoError,
  }[s.why];
  return { path: file, reason, ...(s.why === "link" && s.at !== undefined && { at: s.at }) };
}

// The record of swap `key` in flight, in `place`: its start, the new file's identity, and its end (workspace.ts,
// Flight), a row each; one that cannot be written leaves no record, and the gap is as it was before the record.
function flight(file: string, key: number, place: string): Flight {
  return {
    started: (staged, made) => void append(file, { t: "start", key, place, ...(staged !== undefined && { staged }), made }),
    wrote: (id) => void append(file, { t: "wrote", key, file: id }),
    ended: () => void append(file, { t: "end", key }),
  };
}

// The leftovers of the session's swaps still in flight in `place` removed, through that place's workspace, each record
// then closed; one the workspace cannot reach now (the box stopped) stays for a later run, as does another place's.
// Step 15's opening of an interrupted restore calls this too. `signal`: the user's stop, given to the box's calls,
// which leaves the records not yet closed for a later run (step 15's re-check, the user's choice (a)).
export async function clearLeftovers(folder: string, place: string, workspace: Workspace, signal?: AbortSignal): Promise<void> {
  const top = path.join(folder, RESTORES);
  let found: Dirent[];
  try {
    found = readdirSync(top, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of found) {
    if (!d.isDirectory()) continue;
    const file = path.join(top, d.name, IN_FLIGHT);
    for (const [key, left] of inFlight(file, place)) {
      if (signal?.aborted) return;
      try {
        await workspace.unstage(left, signal);
      } catch {
        continue;
      }
      append(file, { t: "end", key });
    }
  }
}

// The swaps a record holds as started in `place` with no end after, each with what it may have left; a torn or
// damaged row skipped.
function inFlight(file: string, place: string): Map<number, Left> {
  const open = new Map<number, Left>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return open;
  }
  const made = (v: unknown): v is Made[] =>
    Array.isArray(v) && v.every((m: Record<string, unknown> | null) => typeof m === "object" && m !== null && typeof m.folder === "string" && typeof m.id === "string");
  for (const line of text.split("\n")) {
    let r: Record<string, unknown> | null;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof r !== "object" || r === null || !Number.isSafeInteger(r.key)) continue;
    const key = r.key as number;
    if (r.t === "start" && r.place === place && (r.staged === undefined || typeof r.staged === "string") && made(r.made)) {
      open.set(key, { ...(typeof r.staged === "string" && { staged: r.staged }), made: r.made });
    } else if (r.t === "wrote" && typeof r.file === "string" && open.has(key)) open.get(key)!.file = r.file;
    else if (r.t === "end") open.delete(key);
  }
  return open;
}

// One row appended, a tail that does not end in a line break given one first, as the list of copies' rows are
// (checkpoints.ts), so a torn row stays one skipped line, and, as there, a write the system takes only part of carried
// on until the row is whole (Codex round 1, point 3, the user's choice). Answers the error, or null.
function append(file: string, row: object): string | null {
  try {
    const fd = openSync(file, "a+", 0o600);
    try {
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      if (size) readSync(fd, last, 0, 1, size - 1);
      const text = Buffer.from(`${size && last[0] !== 0x0a ? "\n" : ""}${JSON.stringify(row)}\n`);
      for (let done = 0; done < text.length; ) {
        const wrote = writeSync(fd, text, done);
        // A write that makes no progress would never end (Codex round 1's re-check, point A, the user's choice).
        if (wrote === 0) throw new Error(REWIND_WORDS.wroteNothing);
        done += wrote;
      }
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (err) {
    return errorText(err);
  }
}

// A safety copy of this restore's own, by its exact name.
function drop(file: string): void {
  try {
    unlinkSync(file);
  } catch {}
}
