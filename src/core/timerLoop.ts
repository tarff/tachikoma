import { randomUUID } from "node:crypto";
import { type Dirent, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { OsLock } from "../memory/oslock.js";
import type { BudgetOptions, LimitKind, TimeCounts } from "./budget.js";
import { limitLine } from "./budgetText.js";
import { recordFolder, roundFolder, roundLockFolder, waitForRound } from "./loopLock.js";
import type { RoundMessage } from "./loopOwner.js";
import {
  addRow, createRecord, type HandedRow, type LoopHow, type LoopState, readLoop, readRound, recordFile, type RecordHooks,
  type RoundState, type StartRow, type TotalsRow,
} from "./loopRecord.js";
import { localUnderCostAlone, usedUp } from "./loopRules.js";
import { costAlone, loopFinished } from "./loopText.js";
import { errorText } from "./types.js";

// The rounds of a timer loop, made, closed and counted by the loop's process (release 13a plan, part 2a; its R3 and C3). Everything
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

// What counting a round came to. `counted` is its totals row as the loop's record holds it, `reason` the model's when it
// was stuck, and `loop` that record as read back, from which alone the caller takes the loop's time (C2). `notWritten`: the
// row is not in the record, with the write's error, and the loop's time is unchanged. `unreadable`: why the loop's record
// cannot be read. With either of these nothing is removed.
export type Counted =
  | { counted: TotalsRow; reason: string | null; loop: LoopState } | { notWritten: string } | { unreadable: string };

// Counts a round the loop's record names, once however often it is called: its totals row, unless there already, and only
// once a read of the record shows that row, its folder removed. `closed` is closeRound's answer, whose lock is let go here.
// `message`: what the round sent when its record could not be written. `time`: the loop's time now in real clock time;
// "working" adds the round's own to the record's. On its way out it does nothing but let the lock go.
export function countRound(
  loops: string, id: string, round: string, closed: Exclude<Closed, "stopped" | { unreadable: string }>,
  { time, message }: { time: number | "working"; message?: RoundMessage }, hooks: RecordHooks = {},
): Counted {
  const folder = recordFolder(loops, id);
  const own = closed === "notThere" || closed.state === "missing" ? undefined : closed.state;
  const inRecord = (loop: LoopState) => loop.totals.find((row) => row.id === round);
  try {
    let loop = readCounting(folder);
    if ("unreadable" in loop) return loop;
    if (!inRecord(loop)) {
      const used = own?.used ?? { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };
      const now = time === "working" ? loop.used.time + used.time : Math.max(loop.used.time, time);
      const row: TotalsRow = {
        row: "totals", id: round, used, how: howEnded(own, message),
        wait: own?.wait?.wait ?? null, note: own?.wait?.note ?? null, time: now,
      };
      let error: unknown;
      try {
        addRow(folder, row, { write: hooks.write });
      } catch (err) {
        error = err; // the row can be there all the same, as when only its flush failed
      }
      if (error === undefined) hooks.written?.(row); // outside the try, so a test's cut is not taken for a failed write
      loop = readCounting(folder);
      if ("unreadable" in loop) return loop;
      if (!inRecord(loop)) return { notWritten: errorText(error) };
    }
    const counted = inRecord(loop)!;
    if (closed !== "notThere") removeRound(roundFolder(loops, id, round));
    return { counted, reason: counted.how === "stuck" ? own?.ended?.reason ?? null : null, loop };
  } finally {
    if (closed !== "notThere") closed.lock.release();
  }
}

// How a round ended, for its totals row (C3's table). A message goes first: the round has then said why itself.
function howEnded(own: RoundState | undefined, message: RoundMessage | undefined): TotalsRow["how"] {
  if (message) return "notWritten";
  if (!own || own.pid === null) return "notStarted";
  if (!own.ended) return "noResult";
  const { how } = own.ended;
  const sentNothing = own.used.requests === 0 && (how === "finished" || how === "failed" || how === "stuck" || how === "stopped");
  return sentNothing ? "noRequest" : how;
}

// The loop's record, or why it cannot be read; one that is not there cannot be either.
function readCounting(folder: string): LoopState | { unreadable: string } {
  try {
    const loop = readLoop(folder);
    if (loop === "missing") statSync(recordFile(folder)); // throws, as it is not there
    return loop as LoopState;
  } catch (err) {
    return { unreadable: errorText(err) };
  }
}

// Removes a counted round's folder. One that cannot be removed is tried again by the next countLeft, and goes with the loop's
// record at the latest: the round is counted already.
function removeRound(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    // nothing is lost
  }
}

// What counting every round left behind came to. `loop` is the loop's record as last read, from which alone the caller takes
// the loop's time, also when it was cut short: `cut` is "stopped" when the wait for a round's lock was, or why something
// was not written. `unreadable`: why the loop cannot go on.
export type Left = { loop: LoopState; cut?: "stopped" | { notWritten: string } } | { unreadable: string };

// Closes and counts every round the loop's record names without a totals row, in its order, up to the first that cannot be
// read or written. The rounds' folder is looked over first: with anything unexpected in it nothing is written or removed.
// Then the folders still there of rounds counted already are removed (R3).
// `time` gives countRound's time as each round is counted; `signal` is closeRound's, so never the run's own stop signal.
export async function countLeft(
  loops: string, id: string, time: () => number | "working", signal: AbortSignal, hooks: RecordHooks = {},
): Promise<Left> {
  let loop = readCounting(recordFolder(loops, id));
  if ("unreadable" in loop) return loop;
  let found: string[];
  try {
    found = lookOver(recordFolder(loops, id), [...loop.uncounted, ...loop.totals.map((row) => row.id)]);
  } catch (err) {
    return { unreadable: errorText(err) };
  }
  for (const { id: round } of loop.totals) if (found.includes(round)) removeRound(roundFolder(loops, id, round));
  for (const round of loop.uncounted) {
    let closed: Closed;
    try {
      closed = await closeRound(loops, id, round, signal, hooks);
    } catch (err) {
      return { loop, cut: { notWritten: errorText(err) } };
    }
    if (closed === "stopped") return { loop, cut: closed };
    if (closed !== "notThere" && "unreadable" in closed) return closed;
    const got = countRound(loops, id, round, closed, { time: time() }, hooks);
    if ("unreadable" in got) return got;
    if ("notWritten" in got) return { loop, cut: got };
    loop = got.loop;
  }
  return { loop };
}

// The names of the round folders found. Throws unless `rounds` in this loop's folder is a real folder, or not there, and holds
// nothing but real folders with the names of rounds its record names; one counted already can still be there (removeRound).
// `rounds` in any letter case is looked at, as on Windows each leads there. Kinds are read from the listing of the folder
// above: lstat follows a junction that names its drive by ID (src/core/sessions.ts).
function lookOver(folder: string, named: string[]): string[] {
  const found: string[] = [];
  for (const rounds of readdirSync(folder, { withFileTypes: true })) {
    if (rounds.name.toLowerCase() !== "rounds") continue;
    const dir = path.join(folder, rounds.name);
    realFolder(rounds, dir);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name);
      realFolder(e, at);
      if (!named.includes(e.name)) throw new Error(`${at} is not a round of this loop`);
      found.push(e.name);
    }
  }
  return found;
}

function realFolder(e: Dirent, at: string): void {
  if (e.isSymbolicLink()) throw new Error(`${at} is a link`);
  if (!e.isDirectory()) throw new Error(`${at} is not a folder`);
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

// What ended a wait for the next round: its start time, the deadline, which wins at the same moment, or the stop signal.
export type Waited = "start" | "deadline" | "stopped";

// A wait looks at the clock at least this often, in milliseconds. Timers on Windows and Linux do not count the time the
// computer sleeps, so this is about the longest a round due during a sleep comes after waking. The user chose it.
const LOOK_EVERY = 60_000;

// When a timer loop's rounds start, by the clock given (part 2a, piece 6). With one interval (`longest` null): at the first
// round's start plus whole intervals, one that passes while a round runs being skipped. With a range: at the last round's
// start plus the wait its model chose, or the longest. One that has passed already is taken at once.
// The default timer keeps the process alive, unlike the budget's: between rounds nothing else does.
export function timerSchedule(
  every: { shortest: number; longest: number | null },
  {
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  }: Pick<BudgetOptions, "now" | "setTimer" | "clearTimer"> = {},
) {
  let first: number | undefined;
  let last = 0;
  // The start time the last wait ended at, once a round has begun: later than `last` if the clock was set back before the next.
  let taken = 0;
  const next = (chosen: number | null) => {
    if (first === undefined) return now();
    if (every.longest !== null) return last + (chosen ?? every.longest);
    const passed = Math.floor((Math.max(last, taken) - first) / every.shortest); // so never the same start time again
    return first + Math.max(Math.ceil((now() - first) / every.shortest), passed + 1) * every.shortest;
  };
  return {
    // Says that a round starts now.
    begin(): void {
      last = now();
      first ??= last;
    },
    // Waits for the next round's start; with no round begun yet that is now. `chosen`: the wait the last round's model
    // chose, null for none; `deadline`: a reading of the clock, null for none. The clock is read again at least every
    // LOOK_EVERY, so one set forward or back, or gone on while the computer slept, is gone by as it then stands.
    wait(chosen: number | null, deadline: number | null, signal: AbortSignal): Promise<Waited> {
      const start = next(chosen);
      return new Promise((resolve) => {
        let timer: unknown;
        const end = (how: Waited) => {
          signal.removeEventListener("abort", stop);
          resolve(how);
        };
        const stop = () => {
          clearTimer(timer);
          end("stopped");
        };
        const look = () => {
          const time = now();
          if (deadline !== null && time >= deadline) return end("deadline");
          if (time >= start) {
            if (first !== undefined) taken = start;
            return end("start");
          }
          timer = setTimer(look, Math.min(start - time, (deadline ?? Infinity) - time, LOOK_EVERY));
        };
        if (signal.aborted) return resolve("stopped");
        signal.addEventListener("abort", stop);
        look();
      });
    },
  };
}

// A timer loop's time used, in milliseconds (part 2a, C2), kept by the loop's process; nothing here throws. In real clock
// time: what the record held when this process took the loop over, and the time since its launch. In working time: what
// the loop's record says as last read, so it has nothing that adds.
export interface LoopClock {
  time(): number;
  // Hands it the loop's record as read back after a count.
  read(loop: Pick<LoopState, "used">): void;
  // The moment the time limit ends, as a reading of the clock, the same for every round; null with no time limit, in
  // working time, or when that moment is no safe whole number.
  deadline: number | null;
}

// `held`: the time the record held, 0 at a first launch; `limit`: the time limit in force; `launched`: when this process was.
export function loopClock(
  o: { counts: TimeCounts; held: number; limit: number | null; launched: number; now?: () => number },
): LoopClock {
  const { counts, held, limit, launched, now = () => Date.now() } = o;
  if (counts === "working") {
    let time = held;
    return { time: () => time, read: ({ used }) => void (time = used.time), deadline: null };
  }
  const end = limit === null ? null : launched + (limit - held);
  return {
    time: () => held + Math.max(0, now() - launched), // never less than the record's, though the clock was set back
    read: () => {},
    deadline: Number.isSafeInteger(end) ? end : null,
  };
}

// Why a timer loop ends between two rounds: the line to say, not escaped, and how.
export interface EndsNow {
  line: string;
  how: "finished" | LoopHow;
}

// Whether a timer loop ends here, asked after each count and before each round (C9), with its record as just read and the
// clock's time: undefined when it goes on. Only the first of what applies is named, so one line alone is said. A record that
// says finished names what finished it, even if the time has run out since.
export function endsNow(loop: LoopState, time: number): EndsNow | undefined {
  const { limits, used, roundsUsed: rounds } = loop;
  const finished = loop.state === "finished";
  const out = finished && loop.left.rounds === 0 ? "rounds" : usedUp(limits, { ...used, rounds, ...(finished ? {} : { time }) });
  const why = out ?? (loop.onHold ? "unknown" : undefined);
  if (why === undefined) return undefined;
  const max = (kind: LimitKind) => limits[kind] ?? undefined;
  const line = why === "rounds"
    ? loopFinished(rounds, limits.rounds!)
    : limitLine(why, {
        time: { used: time, max: max("time") }, requests: { used: used.requests, max: max("requests") },
        cost: { used: used.units, max: max("cost") }, unknown: used.unknown, blocked: why,
      }, loop.start.options.timeCounts, true);
  return { line, how: finished ? "finished" : why };
}

// The same question before a round, with the models it will use (the lead, fallback, worker and judge) for R7's rule 2; and
// when the loop goes on, what the round is handed (R5): each limit's rest, never zero, as the time is read only once.
export function beforeRound(
  loop: LoopState, clock: LoopClock, models: readonly (string | null | undefined)[],
): EndsNow | { handed: Omit<HandedRow, "row" | "id"> } {
  const { start, limits, left } = loop;
  const time = clock.time();
  const ends = endsNow(loop, time);
  if (ends) return ends;
  const model = localUnderCostAlone(limits, models);
  if (model !== undefined) return { line: costAlone("--max-cost", model), how: "local" };
  const { shortest, longest } = (start.repeat as Extract<StartRow["repeat"], { every: unknown }>).every;
  const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = start.options;
  return {
    handed: {
      prompt: start.prompt,
      range: longest === null ? null : { shortest, longest },
      rounds: limits.rounds !== null,
      limits: { time: limits.time === null ? null : limits.time - time, requests: left.requests, cost: left.cost },
      deadline: clock.deadline,
      note: loop.totals.at(-1)?.note ?? null,
      options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
    },
  };
}

// Whether any round counted failed or was stuck, earlier launches' too: a finished loop's exit code goes by it (C6).
export const anyFailed = (totals: TotalsRow[]) => totals.some(({ how }) => how === "failed" || how === "stuck");
