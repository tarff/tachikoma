import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { OsLock } from "../memory/oslock.js";
import { recordFolder, roundFolder, roundLockFolder, waitForRound } from "./loopLock.js";
import { addRow, createRecord, type HandedRow, readRound, recordFile, type RecordHooks, type RoundState } from "./loopRecord.js";
import { errorText } from "./types.js";

// The rounds of a timer loop, made and closed by the loop's process (release 13a plan, part 2a; its R3 and C3). Everything
// here is for the holder of the loop's lock. `loops` is the project's folder of loops (loopsDir), `id` the loop's.

// Makes the next round and gives its id: named in the loop's record, then its lock's folder, then its own record with what
// it is handed. Its process may be started only after that. An error leaves it made in part, which closeRound knows.
export function makeRound(
  loops: string, id: string, begun: { n: number; time: number }, handed: Omit<HandedRow, "row" | "id">, hooks: RecordHooks = {},
): string {
  const round = randomUUID();
  addRow(recordFolder(loops, id), { row: "round", n: begun.n, id: round, time: begun.time }, hooks);
  mkdirSync(roundLockFolder(loops, id, round), { recursive: true, mode: 0o700 });
  createRecord(loops, id, { row: "handed", id: round, ...handed }, hooks);
  return round;
}

// What closing a round found. "notThere": nothing has its name; "stopped": the wait for its lock was; `unreadable`: why
// its record cannot be read. Else the round can never run again, its lock is held for the caller to let go once the round
// is counted, and `state` is its record, or "missing" when it was never published, so that no process was started for it.
export type Closed = "notThere" | "stopped" | { unreadable: string } | { lock: OsLock; state: RoundState | "missing" };

// Closes a round whose process has exited or was never started, waiting for its lock until `signal` fires. That is never
// the run's own stop signal: one that has fired already would leave the round uncounted. The id is compared with the names
// of what is there, never joined into a path unmatched. Throws when `rounds` cannot be listed, when the lock cannot be
// taken for a reason other than being held, and, the lock let go, when "closed" cannot be written.
export async function closeRound(
  loops: string, id: string, round: string, signal: AbortSignal, hooks: RecordHooks = {},
): Promise<Closed> {
  if (!namesIn(path.join(recordFolder(loops, id), "rounds")).includes(round)) return "notThere";
  const lock = await waitForRound(roundLockFolder(loops, id, round), signal);
  if (lock === "stopped") return lock;
  let keep = false;
  try {
    const folder = roundFolder(loops, id, round);
    let state: RoundState | "missing";
    try {
      state = readClosing(folder, round);
    } catch (err) {
      return { unreadable: errorText(err) };
    }
    if (state !== "missing" && !state.closed) {
      addRow(folder, { row: "closed" }, hooks);
      state = { ...state, closed: true };
    }
    keep = true;
    return { lock, state };
  } finally {
    if (!keep) lock.release();
  }
}

// A round's record, read under its lock; "missing" only for a folder createRecord never finished: empty, or holding just
// its temporary file. Throws when it cannot be read, or was handed to a round with another id.
function readClosing(folder: string, round: string): RoundState | "missing" {
  const file = recordFile(folder);
  const state = readRound(folder);
  if (state === "missing") {
    const temp = `${path.basename(file)}.tmp`; // createRecord's
    const inside = readdirSync(folder, { withFileTypes: true });
    if (inside.some((e) => e.name !== temp || !e.isFile())) statSync(file); // throws, as it is not there
  } else if (state.handed.id !== round) throw new Error(`${file}, line 1: id is not valid`);
  return state;
}

// The names of everything in this folder, of any kind; none when it is not there.
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}
