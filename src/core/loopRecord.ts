import {
  closeSync, type Dirent, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import path from "node:path";
import { privateDir } from "../auth/private.js";
import type { Network, Sandbox } from "../clilib.js";
import type { OsLock } from "../memory/oslock.js";
import type { Effort } from "../providers/anthropic.js";
import { type Kind, KINDS, type UserRules } from "../safety/rules.js";
import type { Site } from "../sandbox/sites.js";
import type { SandboxLimits } from "../settings.js";
import { type BudgetUsed, keyEndUnits, type LimitKind, type TimeCounts } from "./budget.js";
import { dataDir, listed } from "./datadir.js";
import { recordFolder, roundFolder } from "./loopLock.js";
import { chargeUncounted } from "./loopRules.js";
import { type CheckFailed, HOW, type LoopLimit } from "./loopText.js";
import type { Mode } from "./permissions.js";

// A loop's record and a timer round's (release 13a plan, step 4; its R2, R3 and R9): record.jsonl in a folder of its own
// (src/core/loopLock.ts), its first row saying what was started, each later row flushed to disk before the step it names
// goes on. What was spent, which rounds are used and whether the loop is finished are worked out from the rows, never
// kept beside them. A row that lacks a field, holds one of the wrong kind or holds one not known here is never written,
// and a record holding one cannot be read: nothing is filled in from defaults, and no key, environment value or MCP
// server's entry can get in, but for what a failed check itself printed. "None" is written as null. Errors name a field,
// never what it holds.

// The options the launch resolved, saved whole so a resume uses them as they were (R9). Null where nothing was chosen.
export interface LoopOptions {
  lead: string;
  fallback: string | null;
  worker: string | null;
  judge: string | null;
  workers: string[];
  effort: Effort | null;
  mode: Mode;
  sandbox: Sandbox;
  network: Network;
  allowedSites: Site[];
  // As the settings gave them; each part is always written, null for one they left out.
  sandboxLimits: { [K in keyof SandboxLimits]-?: NonNullable<SandboxLimits[K]> | null } | null;
  dangerousCommands: UserRules | null;
  maxTasks: number;
  memory: "off" | "own" | { use: string };
  search: boolean;
  timeCounts: TimeCounts;
}
// The ones fixed for every round of a timer loop (R5, R9).
export type SafetyOptions = Pick<
  LoopOptions,
  "mode" | "sandbox" | "network" | "allowedSites" | "sandboxLimits" | "dangerousCommands" | "timeCounts"
>;
// The ones a timer loop's rounds read afresh, unless they were typed as a flag (R9). Search is saved but not one of them.
export type ReadAfresh = Exclude<keyof LoopOptions, keyof SafetyOptions | "search">;

// Each limit in the budget's units (BudgetOptions), rounds as a count; null where there is none.
export type LoopLimits = Record<LoopLimit, number | null>;

// How a loop last ended, by W28's names; "cutOff" is one that wrote no ending, so no row holds it.
export type LoopHow = Exclude<keyof typeof HOW, "cutOff">;
// How a timer round ended (R5): by itself (finished, failed, stuck), or by a limit (which one, or the unknown-charge rule),
// a free request, the local-model rule, no request sent, Ctrl-C, its loop's process going away, or a row not written.
export type RoundHow =
  | "finished" | "failed" | "stuck" | LimitKind | "unknown" | "free" | "local" | "noRequest" | "stopped" | "loopGone" | "notWritten";

// `name`: the -n name. `repeat`: the kind of loop, with its check command, or its interval (`longest` null) or range
// and the read-afresh options typed as a flag, whose values are in `options`; an empty list when none was.
export interface StartRow {
  row: "start";
  id: string;
  name: string | null;
  prompt: string;
  repeat: { until: string } | { every: { shortest: number; longest: number | null }; typed: ReadAfresh[] };
  limits: LoopLimits;
  options: LoopOptions;
}
// What a round is handed (R5): the range when the model may choose the wait, whether the loop has a rounds limit, the
// limits that are left, what the loop had used before the round, the moment the loop's time limit ends, and the note of the
// round before. `before` is only for the lines the user reads: the round spends against `limits`, and each of the loop's own
// limits is the two together (answers.md item 178 (b)). `deadline` is a clock reading, only ever there with a time limit
// counted in real clock time.
export interface HandedRow {
  row: "handed";
  id: string;
  prompt: string;
  range: { shortest: number; longest: number } | null;
  rounds: boolean;
  limits: Record<LimitKind, number | null>;
  before: BudgetUsed;
  deadline: number | null;
  note: string | null;
  options: SafetyOptions;
}
// A round counted (R3): what it spent, how it ended ("notStarted", or "noResult" with no ending row of its own), and the
// wait and note its model chose. `time` is the loop's, as in every row; the round's own is in `used`.
export interface TotalsRow {
  row: "totals";
  id: string;
  used: BudgetUsed;
  how: RoundHow | "notStarted" | "noResult";
  wait: number | null;
  note: string | null;
  time: number;
}

// `time`: the time used so far, in milliseconds.
export type Row =
  // Spending, in a loop's record or a round's. A request, under an id of its own; `free`: it counts no unknown charge if
  // it never settles (a local model, or the ChatGPT plan). Its charges as the budget counts them (chargeUnits), an empty
  // list when it has none. A key task's start, `id` the start's own and `task` the task's, which can repeat, and its
  // outcome (keyEndUnits).
  | { row: "sent"; id: string; free: boolean; time: number }
  | { row: "settled"; id: string; charges: (number | "unknown")[]; time: number }
  | { row: "aside"; id: string; task: string; cap: number | null; time: number }
  | { row: "outcome"; id: string; end: { units: number; counted: boolean } | "unknown" | "never started"; time: number }
  // A loop's own. "round": one begun, `id` null in an until-done loop.
  | StartRow
  | { row: "running"; time: number }
  | { row: "round"; n: number; id: string | null; time: number }
  | { row: "check begun"; time: number }
  | { row: "check interrupted"; how: "stopped" | "failed" | "unknown" | LimitKind; time: number }
  | { row: "check ended"; result: { code: number } | { signal: string }; time: number }
  // What a check that failed printed, as a round's prompt gives it: written only when no round follows it.
  | { row: "check output"; output: string; time: number }
  | TotalsRow
  | { row: "time"; time: number }
  | { row: "ended"; how: LoopHow; time: number }
  | { row: "running again"; limits: LoopLimits; time: number }
  // A round's own. `reason`: the model's, when it was stuck. "closed" is written by the loop's process (R3).
  | HandedRow
  | { row: "began"; pid: number; time: number }
  | { row: "wait"; wait: number; note: string | null; time: number }
  | { row: "round ended"; how: RoundHow; reason: string | null; time: number }
  | { row: "closed" };

// What is wrong with a value: undefined when nothing is, else its place in the row and why.
type Check = (v: unknown) => string | undefined;
type Checks<T> = { [K in keyof T]-?: Check };
const is = (ok: (v: unknown) => boolean): Check => (v) => (ok(v) ? undefined : " is not valid");
const text = is((v) => typeof v === "string");
const named = is((v) => typeof v === "string" && v !== "");
const flag = is((v) => typeof v === "boolean");
const whole = is((v) => Number.isSafeInteger(v));
const count = is((v) => Number.isSafeInteger(v) && (v as number) >= 0);
const positive = is((v) => Number.isSafeInteger(v) && (v as number) > 0);
// One of a type's names, all of them given, so a name added to the type is missed by the typecheck, not by a reader.
const among = <T extends string>(names: Record<T, unknown>): Check => is((v) => typeof v === "string" && Object.hasOwn(names, v));
const orNone = (check: Check): Check => (v) => (v === null ? undefined : check(v));
const list = (check: Check): Check => (v) => {
  if (!Array.isArray(v)) return " is not valid";
  for (const [i, entry] of v.entries()) {
    const wrong = check(entry);
    if (wrong) return `[${i}]${wrong}`;
  }
  return undefined;
};
// Exactly these fields.
const object = (fields: Record<string, Check>): Check => (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return " is not valid";
  for (const key of Object.keys(fields)) if (!Object.hasOwn(v, key)) return `.${key} is missing`;
  for (const [key, value] of Object.entries(v)) {
    const wrong = Object.hasOwn(fields, key) ? fields[key]!(value) : " is not known";
    if (wrong) return `.${key}${wrong}`;
  }
  return undefined;
};
// The first shape for a value that has the field, else the second.
const either = (field: string, a: Check, b: Check): Check => (v) => (typeof v === "object" && v !== null && Object.hasOwn(v, field) ? a(v) : b(v));

const SAFETY: Checks<SafetyOptions> = {
  mode: among<Mode>({ ask: 1, project: 1, auto: 1, never: 1 }),
  sandbox: among<Sandbox>({ off: 1, live: 1, copy: 1 }),
  network: among<Network>({ off: 1, on: 1, sites: 1 }),
  allowedSites: list(object({ name: named, port: positive } satisfies Checks<Site>)),
  sandboxLimits: orNone(
    object({
      memory: orNone(named),
      cpus: orNone(is((v) => Number.isFinite(v) && (v as number) > 0)),
      pids: orNone(positive),
    } satisfies Checks<SandboxLimits>),
  ),
  dangerousCommands: orNone(object({ add: list(named), off: list(is((v) => KINDS.includes(v as Kind))) } satisfies Checks<UserRules>)),
  timeCounts: among<TimeCounts>({ working: 1, wall: 1 }),
};
const OPTIONS: Checks<LoopOptions> = {
  ...SAFETY,
  lead: named,
  fallback: orNone(named),
  worker: orNone(named),
  judge: orNone(named),
  workers: list(named),
  effort: orNone(among<Effort>({ low: 1, medium: 1, high: 1, xhigh: 1, max: 1 })),
  maxTasks: positive,
  memory: either("use", object({ use: named }), among<"off" | "own">({ off: 1, own: 1 })),
  search: flag,
};

const TYPED = among<ReadAfresh>({ lead: 1, fallback: 1, worker: 1, judge: 1, workers: 1, effort: 1, maxTasks: 1, memory: 1 });

const BUDGET_LIMITS: Checks<Record<LimitKind, number>> = { time: orNone(positive), requests: orNone(positive), cost: orNone(positive) };
const LIMITS = object({ rounds: orNone(positive), ...BUDGET_LIMITS });
const COUNTED = object({ id: text, units: count });
const USED = object({ requests: count, units: count, unknown: count, time: count, counted: list(COUNTED) } satisfies Checks<BudgetUsed>);
const CUT = { stopped: 1, failed: 1, unknown: 1, time: 1, requests: 1, cost: 1 } as const;
const ROUND_HOW: Record<RoundHow, 1> = { ...CUT, finished: 1, stuck: 1, free: 1, local: 1, noRequest: 1, loopGone: 1, notWritten: 1 };
const { cutOff: _neverWritten, ...LOOP_HOW } = HOW;

// Every field of every row.
const ROWS: { [K in Row["row"]]: Checks<Omit<Extract<Row, { row: K }>, "row">> } = {
  sent: { id: named, free: flag, time: count },
  settled: { id: named, charges: list((v) => (v === "unknown" ? undefined : count(v))), time: count },
  aside: { id: named, task: named, cap: orNone(count), time: count },
  outcome: {
    id: named,
    end: either("units", object({ units: count, counted: flag }), among({ unknown: 1, "never started": 1 })),
    time: count,
  },
  start: {
    id: named,
    name: orNone(text),
    prompt: text,
    repeat: either(
      "until",
      object({ until: text }),
      object({ every: object({ shortest: positive, longest: orNone(positive) }), typed: list(TYPED) }),
    ),
    limits: LIMITS,
    options: object(OPTIONS),
  },
  running: { time: count },
  round: { n: positive, id: orNone(named), time: count },
  "check begun": { time: count },
  "check interrupted": { how: among(CUT), time: count },
  "check ended": { result: either("code", object({ code: whole }), object({ signal: named })), time: count },
  "check output": { output: text, time: count },
  totals: {
    id: named,
    used: USED,
    how: among({ ...ROUND_HOW, notStarted: 1, noResult: 1 }),
    wait: orNone(positive),
    note: orNone(text),
    time: count,
  },
  time: { time: count },
  ended: { how: among(LOOP_HOW), time: count },
  "running again": { limits: LIMITS, time: count },
  handed: {
    id: named,
    prompt: text,
    range: orNone(object({ shortest: positive, longest: positive })),
    rounds: flag,
    limits: object(BUDGET_LIMITS),
    before: USED,
    deadline: orNone(count),
    note: orNone(text),
    options: object(SAFETY),
  },
  began: { pid: positive, time: count },
  wait: { wait: positive, note: orNone(text), time: count },
  "round ended": { how: among(ROUND_HOW), reason: orNone(text), time: count },
  closed: {},
};

// A deadline is only for a time limit in real clock time: working time does not run between a loop's rounds.
const deadlineFits = ({ deadline, limits, options }: HandedRow) =>
  deadline === null || (limits.time !== null && options.timeCounts === "wall");

// What keeps a value from being a row, or undefined when it is one.
function wrongWith(value: unknown): string | undefined {
  const kind = (value as Partial<Row> | null | undefined)?.row;
  if (typeof kind !== "string" || !Object.hasOwn(ROWS, kind)) return "not a row of this record";
  const wrong = object({ row: named, ...ROWS[kind] })(value)?.slice(1);
  return wrong ?? (kind === "handed" && !deadlineFits(value as HandedRow) ? "deadline is not valid" : undefined);
}

export const recordFile = (folder: string) => path.join(folder, "record.jsonl");
const NL = "\n".charCodeAt(0);
const noFirstRow = (file: string) => new Error(`${file} has no first row saying what was started`);

// For tests: `write` in place of the system's write, with its arguments and answer; `written`, told of each row once it
// is flushed and the file closed.
export interface RecordHooks {
  write?: (fd: number, bytes: Buffer, from: number, length: number, at: number) => number;
  written?: (row: Row) => void;
}

// A row as its line, refused when it could not be read back.
function lineOf(file: string, row: Row): Buffer {
  const wrong = wrongWith(row);
  if (wrong) throw new Error(`a row of ${file} cannot be written: ${wrong}`);
  return Buffer.from(`${JSON.stringify(row)}\n`, "utf8");
}

// The bytes written whole at `at`, and flushed.
function flushAt(fd: number, bytes: Buffer, at: number, write: NonNullable<RecordHooks["write"]> = writeSync): void {
  for (let done = 0; done < bytes.length; ) done += write(fd, bytes, done, bytes.length - done, at + done);
  fsyncSync(fd);
}

// Starts a loop's record, or with a round's first row that round's inside it, in the project's folder of loops (loopsDir),
// making its folder if it is not there. The first row is written and flushed under another name and then
// renamed into place, so a record is never there without it; one that is there already is refused. The caller holds the
// loop's lock, so no two start one at once.
export function createRecord(loops: string, id: string, first: StartRow | HandedRow, hooks: RecordHooks = {}): void {
  const folder = first.row === "start" ? recordFolder(loops, id) : roundFolder(loops, id, first.id);
  const file = recordFile(folder);
  const bytes = lineOf(file, first);
  privateDir(loops); // the record holds the prompt; everything inside, a lock made there before included, inherits this
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (statSync(file, { throwIfNoEntry: false })) throw new Error(`${file} is already there`);
  const temp = `${file}.tmp`;
  const fd = openSync(temp, "w", 0o600);
  try {
    flushAt(fd, bytes, 0, hooks.write);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  hooks.written?.(first);
}

// Adds one row and flushes it. The file is opened anew for each row, and never made here (R1). A torn last line a crash
// left is cut off first, and that cut flushed, as src/sandbox/mergeLog.ts does (rowAt), so the row starts a line of its
// own; a record with no whole row is refused, never cut to nothing. A record has one writer at a time, its lock's holder.
export function addRow(folder: string, row: Exclude<Row, StartRow | HandedRow>, hooks: RecordHooks = {}): void {
  const file = recordFile(folder);
  const bytes = lineOf(file, row);
  const fd = openSync(file, "r+");
  try {
    const { end, size } = wholeEnd(fd, file);
    if (end === 0) throw noFirstRow(file);
    if (end < size) {
      ftruncateSync(fd, end);
      fsyncSync(fd);
    }
    flushAt(fd, bytes, end, hooks.write);
  } finally {
    closeSync(fd);
  }
  hooks.written?.(row);
}

// Where the whole lines end, as rowsOf counts them, read back from the end a block at a time until two line breaks are
// read or the start is reached (mergeLog.ts, wholeEnd). A last whole line that is not a row is refused, as rowsOf does.
function wholeEnd(fd: number, file: string): { end: number; size: number } {
  const { size, blksize } = fstatSync(fd);
  const block = blksize > 0 ? blksize : size; // a file system that gives no block size has the rest read at once
  let from = size;
  let tail = Buffer.alloc(0);
  while (from > 0 && tail.indexOf(NL) === tail.lastIndexOf(NL)) {
    const start = Math.max(0, from - block);
    const chunk = Buffer.alloc(from - start);
    let got = 0;
    for (let n = -1; n !== 0 && got < chunk.length; got += n) n = readSync(fd, chunk, got, chunk.length - got, start + got);
    tail = Buffer.concat([chunk.subarray(0, got), tail]);
    from = start;
  }
  const last = tail.lastIndexOf(NL);
  if (last < 0) return { end: 0, size };
  const before = last > 0 ? tail.lastIndexOf(NL, last - 1) : -1;
  const line = tail.subarray(before + 1, last).toString("utf8");
  const torn = last === tail.length - 1 && tornWhole(line);
  if (!torn && wrongWith(parsed(line))) rowsOf(file); // throws, naming the line
  return { end: from + (torn ? before : last) + 1, size };
}

// Whether a last line with its line break, and nothing after it, is a torn one all the same. When the power goes before
// a row is flushed, a disk may have kept its end and not a block before that, which then reads as zeros; no row is ever
// written with a zero byte in it. Nothing else in a whole line can be a torn write.
const tornWhole = (line: string) => line.includes("\0");

function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

// A record's rows, or "missing" when there is no such file. A torn last line counts as not written: what follows the last
// line break, or, with nothing there, a last line tornWhole knows. Any other line that is not a row is refused.
function rowsOf(file: string): Row[] | "missing" {
  let lines: string[];
  try {
    lines = readFileSync(file, "utf8").split("\n");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw err;
  }
  if (lines.pop() === "" && lines.length > 0 && tornWhole(lines.at(-1)!)) lines.pop();
  const rows = lines.map(parsed);
  for (const [i, row] of rows.entries()) {
    const wrong = wrongWith(row);
    if (wrong) throw new Error(`${file}, line ${i + 1}: ${wrong}`);
  }
  return rows as Row[];
}

// Adds up what requests and key tasks spent. `add` gives false for a row that is not one of theirs, or that cannot follow
// the rows before it: a settled row or an outcome with nothing open under its id, or an id used twice. `used` settles
// what is still open as a process that died leaves it (R2).
function spending() {
  const spent: BudgetUsed = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };
  const open = new Map<string, Extract<Row, { row: "sent" | "aside" }>>();
  const seen = new Set<string>();
  const start = (row: Extract<Row, { row: "sent" | "aside" }>) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    open.set(row.id, row);
    return true;
  };
  const end = (into: BudgetUsed, task: string, how: ReturnType<typeof keyEndUnits>) => {
    if (how === "unknown") into.unknown++;
    else if (how) {
      into.units += how.units;
      if (how.counted) into.counted.push({ id: task, units: how.units });
    }
  };
  return {
    spent,
    add(row: Row): boolean {
      if (row.row === "sent" || row.row === "aside") return start(row);
      if (row.row !== "settled" && row.row !== "outcome") return false;
      const begun = open.get(row.id);
      open.delete(row.id);
      if (row.row === "settled" && begun?.row === "sent") {
        spent.requests++;
        for (const c of row.charges) {
          if (c === "unknown") spent.unknown++;
          else spent.units += c;
        }
        return true;
      }
      if (row.row !== "outcome" || begun?.row !== "aside") return false;
      end(spent, begun.task, row.end === "never started" ? undefined : row.end);
      return true;
    },
    used(): BudgetUsed {
      const used = { ...spent, counted: [...spent.counted] };
      for (const row of open.values()) {
        if (row.row === "aside") end(used, row.task, keyEndUnits("lost", row.cap ?? undefined));
        else {
          used.requests++;
          if (!row.free) used.unknown++;
        }
      }
      return used;
    },
  };
}

const cannotFollow = (file: string, i: number) => new Error(`${file}, line ${i + 1}: a row that cannot follow the rows before it`);

// What a loop's record says (R2).
export interface LoopState {
  start: StartRow;
  // "starting": never ran, and spent nothing. "finished" is judged against the limits in force here, before any limit
  // typed for a resume is looked at.
  state: "starting" | "unfinished" | "finished";
  limits: LoopLimits; // in force: the last resume's, else the start's
  used: BudgetUsed; // as the budget counted it, and as a budget starts from
  left: LoopLimits; // of each limit, from 0; null where there is none
  roundsUsed: number;
  nextRound: number; // the number of the round to run next
  uncounted: string[]; // the ids of the timer rounds begun with no totals row
  totals: TotalsRow[]; // the timer rounds counted, in order, each once
  ended: LoopHow | "cutOff"; // since it last ran
  onHold: boolean; // the cost limit cannot be counted on alone, as a charge was not reported (R7 rule 3)
  // How the last check failed, and what it printed when that was kept; null once a round is begun after it, as that
  // round's prompt tells the model.
  lastCheck: { check: CheckFailed; output?: string } | null;
}

// The endings that use a timer round up (R5).
const BY_ITSELF: TotalsRow["how"][] = ["finished", "failed", "stuck"];

// A loop's record, read; "missing" when there is none. One that cannot be read throws, saying why.
export function readLoop(folder: string): LoopState | "missing" {
  const file = recordFile(folder);
  const rows = rowsOf(file);
  if (rows === "missing") return rows;
  const [start, ...rest] = rows;
  if (start?.row !== "start") throw noFirstRow(file);
  const until = "until" in start.repeat;
  const { spent, add, used: settle } = spending();
  const begun = new Set<string>();
  const totals: TotalsRow[] = [];
  const counted = new Set<string>(); // the ids in `totals`, as a long loop has thousands
  let limits = start.limits;
  let ran = false;
  let open = false; // a round was begun and its check has not ended
  let checking = false;
  let passed = false;
  let checks = 0;
  let ended: LoopState["ended"] = "cutOff";
  let lastCheck: LoopState["lastCheck"] = null;
  // Takes one row in; false when it cannot follow the ones before it.
  const follow = (row: Row): boolean => {
    if (!ran) return (ran = row.row === "running");
    switch (row.row) {
      case "running":
      case "time":
        return true;
      case "round":
        if ((row.id === null) !== until || (row.id !== null && begun.has(row.id))) return false;
        if (row.id !== null) begun.add(row.id);
        open = until;
        checking = false;
        lastCheck = null;
        return true;
      case "check begun":
        checking = open;
        return open;
      case "check interrupted":
        checking = false;
        return until;
      case "check ended":
        if (!checking) return false;
        open = checking = false;
        checks++;
        if ("code" in row.result && row.result.code === 0) passed = true;
        else lastCheck = { check: row.result };
        return true;
      case "check output":
        // Passed over with no failed check before it: a round's row can be there though its write said otherwise.
        if (lastCheck) lastCheck.output = row.output;
        return until;
      case "totals":
        if (!begun.has(row.id)) return false;
        if (counted.has(row.id)) return true;
        counted.add(row.id);
        totals.push(row);
        spent.requests += row.used.requests;
        spent.units += row.used.units;
        spent.unknown += row.used.unknown;
        spent.counted.push(...row.used.counted);
        return true;
      case "ended":
        ended = row.how;
        return true;
      case "running again":
        limits = row.limits;
        ended = "cutOff";
        return true;
      default:
        return add(row);
    }
  };
  for (const [i, row] of rest.entries()) {
    if (!follow(row)) throw cannotFollow(file, i + 1);
    if ("time" in row) spent.time = row.time;
  }
  const used = settle();
  const itself = (t: TotalsRow | undefined) => t !== undefined && BY_ITSELF.includes(t.how);
  const roundsUsed = until ? checks : totals.filter(itself).length;
  const left = (limit: number | null, amount: number) => (limit === null ? null : Math.max(0, limit - amount));
  const budgets = {
    time: left(limits.time, used.time),
    requests: left(limits.requests, used.requests),
    cost: left(limits.cost, used.units),
  };
  const rounds = left(limits.rounds, roundsUsed);
  const uncounted = [...begun].filter((id) => !counted.has(id));
  const finished = until
    ? passed
    : uncounted.length === 0 && (rounds === 0 || (Object.values(budgets).includes(0) && itself(totals.at(-1))));
  return {
    start,
    state: finished ? "finished" : ran ? "unfinished" : "starting",
    limits,
    used,
    left: { rounds, ...budgets },
    roundsUsed,
    nextRound: roundsUsed + 1,
    uncounted,
    totals,
    ended,
    onHold: chargeUncounted(limits, used.unknown),
    lastCheck,
  };
}

// What a timer round's record says (R3): `pid`, the round's process, null until it began; the wait and note its model
// last chose; how it ended, null with no ending row; and whether the loop's process closed it, so it can never run again.
export interface RoundState {
  handed: HandedRow;
  pid: number | null;
  used: BudgetUsed;
  wait: { wait: number; note: string | null } | null;
  ended: { how: RoundHow; reason: string | null } | null;
  closed: boolean;
}

// A round's record, read, as readLoop reads a loop's.
export function readRound(folder: string): RoundState | "missing" {
  const file = recordFile(folder);
  const rows = rowsOf(file);
  if (rows === "missing") return rows;
  const [handed, ...rest] = rows;
  if (handed?.row !== "handed") throw noFirstRow(file);
  const { spent, add, used } = spending();
  const state: Omit<RoundState, "used"> = { handed, pid: null, wait: null, ended: null, closed: false };
  for (const [i, row] of rest.entries()) {
    if (row.row === "began") state.pid = row.pid;
    else if (row.row === "wait") state.wait = { wait: row.wait, note: row.note };
    else if (row.row === "round ended") state.ended = { how: row.how, reason: row.reason };
    else if (row.row === "closed") state.closed = true;
    else if (!add(row)) throw cannotFollow(file, i + 1);
    if ("time" in row) spent.time = row.time;
  }
  return { ...state, used: used() };
}

// Removes a record's folder, only for a caller holding its loop's lock, which it gives to say so (R1); one that is gone
// already is fine. The rounds go first, so a removal cut short leaves the loop's own record to be found again.
export function removeRecord(folder: string, _held: OsLock): void {
  rmSync(path.join(folder, "rounds"), { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
}

// Whether the project's folder of loops `loops`, in the data folder `top`, holds a record with this id, whatever it says. The
// listing alone says "no" (datadir.ts, listed): with either folder of loops out of reach, a link whose place is away, the
// error comes out, as a loop's conversation or copy taken for one of no loop could be removed or changed.
export function hasRecord(loops: string, id: string, top: string): boolean {
  const file = recordFile(recordFolder(loops, id));
  return statSync(file, { throwIfNoEntry: false }) !== undefined || listed(path.dirname(file), top).some((e) => e.name === path.basename(file));
}

// The project's folder of loops (loopsDir) that holds a loop's record with this id, looked for across the projects', for
// the paths that know only a copy's name; undefined when none does, and thrown as hasRecord does. A project's folder may be
// a link. The id is compared with the folders' names before it is joined into a path, as it may be a name the user typed.
// `locks` holds the loops' locks and is no loop.
export function findRecord(id: string, data = dataDir()): string | undefined {
  if (id === "locks") return undefined;
  const all = path.join(data, "loops");
  const top = path.dirname(all); // the data folder, spelled as in the paths below it
  return listed(all, top)
    .filter((project) => project.isDirectory() || project.isSymbolicLink())
    .map((project) => path.join(all, project.name))
    .find((loops) => listed(loops, top).some((e) => e.isDirectory() && e.name === id) && hasRecord(loops, id, top));
}

// The names of the folders in this one, links left out.
export function foldersIn(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}
