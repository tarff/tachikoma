import { accessSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FIGURES } from "../memory/hub.js";
import { type OsLock, tryLock } from "../memory/oslock.js";
import { alive } from "../sandbox/executor.js";
import { projectFile } from "./datadir.js";
import type { Holder } from "./loopText.js";

// Where a loop's record and its locks are, and how a loop's or a round's lock is taken (release 13a plan, step 3; R1).
// The locks are the operating system's (src/memory/oslock.ts), each in a folder of its own beside the records, never
// inside one. A lock's file and its folder are never removed: one deleted while another process is about to take it
// would let two processes each hold "the" lock. So nothing here deletes, and nothing may be added that does.

// The project's folder of loops, <data>/loops/<project>/, named as its sessions folder is.
export function loopsDir(root: string, data?: string): string {
  const file = projectFile("loops", root, data);
  return path.join(path.dirname(file), path.basename(file, ".jsonl"));
}

// The folders of a loop's record and of one round's, and of their locks, in a project's folder of loops.
export const recordFolder = (loops: string, id: string) => path.join(loops, id);
export const roundFolder = (loops: string, id: string, round: string) => path.join(recordFolder(loops, id), "rounds", round);
export const lockFolder = (loops: string, id: string) => path.join(loops, "locks", id);
export const roundLockFolder = (loops: string, id: string, round: string) => path.join(lockFolder(loops, id), "rounds", round);

// One try. SQLite opens a read-only file for reading only, and two processes would then each be given the lock, so a lock
// whose file cannot be written is let go and that error thrown. The file is only asked about, never opened: a close() of
// it would cancel the lock on Linux and macOS (src/memory/oslock.ts).
function tryUse(folder: string): OsLock | "busy" {
  const lock = tryLock(folder, "use");
  if (!lock) return "busy";
  try {
    accessSync(path.join(folder, "use.lock"), constants.W_OK);
  } catch (err) {
    lock.release();
    throw err;
  }
  return lock;
}

// Tries the lock in `folder` once: the lock, "busy" when another holds it, or "missing" when the folder is not there,
// which tells a round it must not run. Any other error is thrown as it is. Two processes never both take a lock, but two
// that try a free one at the same instant are now and then both told "busy", so nothing may rely on one of them winning.
export function take(folder: string): OsLock | "busy" | "missing" {
  try {
    return tryUse(folder);
  } catch (err) {
    if (!statSync(folder, { throwIfNoEntry: false })) return "missing";
    throw err;
  }
}

// The same for everyone but a round, making the folder first, which is safe because nothing removes one.
export function makeAndTake(folder: string): OsLock | "busy" {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return tryUse(folder);
}

// Waits for a round's lock, as the loop's process does before it closes the round's record; "stopped" once the signal
// fires. Nobody waits for a loop's own lock (R4).
export async function waitForRound(folder: string, signal: AbortSignal): Promise<OsLock | "stopped"> {
  while (!signal.aborted) {
    const got = makeAndTake(folder);
    if (got !== "busy") return got;
    try {
      await sleep(FIGURES.lockRetry, undefined, { signal });
    } catch {
      break; // the signal fired
    }
  }
  return "stopped";
}

// The holder's note (Q6): the process that holds the lock and what it is, beside the lock's file.
const NOTE = "holder.json";
const KINDS: Holder["what"][] = ["a running loop", "an open session", "a review"];

// Written by the process that holds the lock, once it has it, under a temporary name and renamed, so no reader sees half
// of it. A holder that lets go and stays running empties its note first, by giving no kind, while it still holds the lock:
// a later holder may write none. A note only makes a refusal clearer, so one that cannot be written stops nobody.
export function writeHolder(folder: string, what?: Holder["what"]): void {
  const file = path.join(folder, NOTE);
  try {
    writeFileSync(`${file}.tmp`, JSON.stringify(what ? ({ pid: process.pid, what } satisfies Holder) : {}), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch {
    // the refusal then says "another Tachikoma process", or names the last holder that left a note and still runs
  }
}

// Who holds a lock that was busy, when its note says so and that process is alive. A holder that ended leaves
// its note behind, and one that stays running does too unless it emptied it.
export function readHolder(folder: string): Holder | undefined {
  let note: Partial<Holder> | null;
  try {
    note = JSON.parse(readFileSync(path.join(folder, NOTE), "utf8"));
  } catch {
    return undefined;
  }
  const { pid, what } = note ?? {};
  if (!Number.isSafeInteger(pid) || pid! <= 0 || !KINDS.includes(what!)) return undefined;
  return alive(pid!) ? { pid: pid!, what: what! } : undefined;
}
