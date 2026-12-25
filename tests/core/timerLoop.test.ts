import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loopEnd, loopLines } from "../../src/clilib.js";
import { type LimitKind, type TimeCounts, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { parseTime } from "../../src/core/budgetText.js";
import { Ledger } from "../../src/core/loopLedger.js";
import { makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import { type LoopOwner, ownLoop, ownNewLoop } from "../../src/core/loopOwner.js";
import {
  addRow, createRecord, type HandedRow, type LoopHow, type LoopLimits, type LoopOptions, type LoopState, readLoop, readRound,
  recordFile, type RecordHooks, type RoundHow, type RoundState, type Row, type SafetyOptions, type StartRow, type TotalsRow,
} from "../../src/core/loopRecord.js";
import { costAlone, noRequest, noResult, notFinished, recordNotRead, recordNotWritten } from "../../src/core/loopText.js";
import {
  anyFailed, beforeRound, type Closed, closeRound, countLeft, countRound, type Counted, endsNow, lookInto, loopClock,
  makeRound, type RoundProcess, runTimer, timerSchedule, type Waited,
} from "../../src/core/timerLoop.js";
import { errorText } from "../../src/core/types.js";
import { system32 } from "../../src/exec/env.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { when } from "../../src/sandbox/copies.js";
import { fileTempDir, tempDir } from "../helpers.js";

// Release 13a plan, part 2a, pieces 3 to 6, 8 and 9 (R3, C2 and C3). Every limit, time and charge below is a test fixture, not a
// product setting.

const CHILD = path.resolve("tests/core/loopOwner-child.ts");

const OPTIONS: LoopOptions = {
  lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
  network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
  timeCounts: "working",
};
const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
const HANDED: Omit<HandedRow, "row" | "id"> = {
  prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: 100 },
  before: { requests: 0, units: 0, unknown: 0, time: 0, counted: [] }, deadline: null, note: null,
  options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
};

// Everything a test started or took, stopped or let go after it, whether it passed or not.
const children: ChildProcess[] = [];
const locks: OsLock[] = [];

afterEach(async () => {
  for (const lock of locks.splice(0)) lock.release();
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise((resolve) => child.on("close", resolve));
      child.kill("SIGKILL");
      await closed;
    }),
  );
});

// One folder of loops for every test, as making one private starts PowerShell on Windows; each loop has its own id.
const LOOPS = fileTempDir("tachi-timerloop-");
let made = 0;

const start = (id: string): StartRow => ({
  row: "start", id, name: null, prompt: "look", repeat: { every: { shortest: 60_000, longest: null }, typed: [] },
  limits: { rounds: 3, time: null, requests: null, cost: 100 }, options: OPTIONS,
});
// The id of a timer loop that is about to start rounds.
function loop(): string {
  const id = `loop-${++made}`;
  createRecord(LOOPS, id, start(id));
  addRow(recordFolder(LOOPS, id), { row: "running", time: 0 });
  return id;
}
const make = (id: string, hooks?: RecordHooks) => makeRound(LOOPS, id, { n: 1, time: 5 }, HANDED, hooks);

// A round's folder as a crash or damage could leave it, made without makeRound: `text` in its record, none with undefined.
function found(id: string, text?: string): string {
  const folder = roundFolder(LOOPS, id, "r1");
  mkdirSync(folder, { recursive: true });
  if (text !== undefined) writeFileSync(recordFile(folder), text);
  return folder;
}
const line = (row: object) => `${JSON.stringify(row)}\n`;

const text = (folder: string) => readFileSync(recordFile(folder), "utf8");
const rows = (folder: string) => text(folder).trimEnd().split("\n").map((one) => (JSON.parse(one) as Row).row);
// A folder's files and what they hold.
const files = (folder: string) => readdirSync(folder).map((name) => [name, readFileSync(path.join(folder, name), "utf8")]);

// Closes a round with a signal of its own unless one is given. A lock in the answer is let go after the test.
async function close(id: string, round: string, signal = new AbortController().signal, hooks?: RecordHooks) {
  const got = await closeRound(LOOPS, id, round, signal, hooks);
  if (typeof got === "object" && "lock" in got) locks.push(got.lock);
  return got;
}
// The same for a round that can be closed: its record as the answer gives it.
async function closed(id: string, round: string) {
  const got = await close(id, round);
  if (typeof got !== "object" || !("lock" in got) || got.state === "missing") throw new Error(`not closed: ${JSON.stringify(got)}`);
  return got.state;
}
// Whether a round's lock is held, tried once.
function lockIs(id: string, round: string): string {
  const got = take(roundLockFolder(LOOPS, id, round));
  if (typeof got === "string") return got;
  got.release();
  return "free";
}

// The helper process that owns this round, doing these steps. `said` waits until it has printed this line.
function owner(id: string, round: string, ...steps: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, "round", LOOPS, id, round, ...steps], { stdio: "pipe" });
  children.push(child);
  let out = "";
  let errors = "";
  const look = new Set<() => void>();
  child.stdout.on("data", (d) => {
    out += d;
    for (const one of look) one();
  });
  child.stderr.on("data", (d) => (errors += d));
  const lines = () => out.split(/\r?\n/).slice(0, -1);
  const ended = new Promise<string[]>((resolve) => child.on("close", () => resolve(lines())));
  return {
    ended,
    said: (wanted: string) =>
      new Promise<void>((resolve, reject) => {
        const check = () => lines().includes(wanted) && resolve();
        look.add(check);
        check();
        void ended.then((all) => reject(new Error(`ended without "${wanted}": ${all.join(", ")}; stderr: ${errors}`)));
      }),
  };
}
const goFile = () => path.join(tempDir("tachi-timerloop-go-"), "go");

describe("making a timer loop's round", () => {
  it("names it in the loop's record, then makes its lock's folder, then its record", () => {
    const id = loop();
    const seen: unknown[] = [];
    const round = make(id, {
      written: (row) => {
        const name = existsSync(path.join(recordFolder(LOOPS, id), "rounds")) ? "record" : "no record";
        seen.push([row.row, existsSync(path.join(LOOPS, "locks", id, "rounds")) ? "lock's folder" : "no lock's folder", name]);
      },
    });
    expect(seen).toEqual([["round", "no lock's folder", "no record"], ["handed", "lock's folder", "record"]]);
    expect(rows(recordFolder(LOOPS, id))).toEqual(["start", "running", "round"]);
    expect(text(recordFolder(LOOPS, id))).toContain(line({ row: "round", n: 1, id: round, time: 5 }));
    expect(text(roundFolder(LOOPS, id, round))).toBe(line({ row: "handed", id: round, ...HANDED }));
    expect(lockIs(id, round)).toBe("free"); // its folder is there, and nothing holds it
  });

  it("gives each round an id of its own", () => {
    const id = loop();
    const both = [make(id), make(id)];
    expect(new Set(both).size).toBe(2);
    expect(readLoop(recordFolder(LOOPS, id))).toMatchObject({ uncounted: both });
  });

  it("leaves it named, with no first row, when its record cannot be put in place", async () => {
    const id = loop();
    const write: RecordHooks["write"] = (fd, bytes, from, length, at) => {
      if (bytes.includes('{"row":"handed"')) throw new Error("disk full");
      return writeSync(fd, bytes, from, length, at);
    };
    expect(() => make(id, { write })).toThrow("disk full");
    const state = readLoop(recordFolder(LOOPS, id));
    const [round] = state === "missing" ? [] : state.uncounted;
    expect(readdirSync(roundFolder(LOOPS, id, round!))).toEqual(["record.jsonl.tmp"]);
    expect(await close(id, round!)).toMatchObject({ state: "missing" });
  });
});

describe("closing a timer loop's round", () => {
  it("answers that nothing is there without waiting for its lock, or making one", async () => {
    const id = loop();
    const gone = AbortSignal.abort();
    expect(await close(id, "r1", gone)).toBe("notThere"); // no `rounds` folder
    make(id);
    expect(await close(id, "r1", gone)).toBe("notThere");
    expect(await close(id, "..", gone)).toBe("notThere");
    expect(existsSync(roundLockFolder(LOOPS, id, "r1"))).toBe(false);
  });

  it("throws when the rounds cannot be listed, making no lock's folder", async () => {
    const id = loop();
    writeFileSync(path.join(recordFolder(LOOPS, id), "rounds"), "a file");
    await expect(close(id, "r1")).rejects.toThrow("ENOTDIR");
    expect(existsSync(roundLockFolder(LOOPS, id, "r1"))).toBe(false);
  });

  it.each([
    ["an empty folder", false],
    ["only the temporary file", true],
  ])("takes %s for a round that was never published, and writes nothing", async (_, temp) => {
    const id = loop();
    const folder = found(id);
    if (temp) writeFileSync(`${recordFile(folder)}.tmp`, line({ row: "handed" }));
    const before = files(folder);
    expect(await close(id, "r1")).toEqual({ lock: expect.anything(), state: "missing" });
    expect(files(folder)).toEqual(before);
    expect(lockIs(id, "r1")).toBe("busy");
  });

  const handed = line({ row: "handed", id: "r1", ...HANDED });
  it.each([
    ["with no rows", "", "record.jsonl has no first row saying what was started"],
    ["with a damaged middle line", `${handed}{"row":"began"\n${line({ row: "closed" })}`, "record.jsonl, line 2: not a row of this record"],
    ["whose first row names another id", line({ row: "handed", id: "r2", ...HANDED }), "record.jsonl, line 1: id is not valid"],
  ])("cannot read a record %s, changes nothing and lets the lock go", async (_, inside, error) => {
    const id = loop();
    const folder = found(id, inside);
    expect(await close(id, "r1")).toEqual({ unreadable: expect.stringContaining(error) });
    expect(files(folder)).toEqual([["record.jsonl", inside]]);
    expect(lockIs(id, "r1")).toBe("free");
  });

  it("cannot read a folder that holds something else and no record", async () => {
    const id = loop();
    const folder = found(id);
    writeFileSync(path.join(folder, "other.txt"), "mine");
    expect(await close(id, "r1")).toEqual({ unreadable: expect.stringContaining("ENOENT") });
    expect(files(folder)).toEqual([["other.txt", "mine"]]);
    expect(lockIs(id, "r1")).toBe("free");
  });

  it("closes a round that never began, and keeps its lock", async () => {
    const id = loop();
    const round = make(id);
    expect(await closed(id, round)).toMatchObject({ handed: { id: round }, pid: null, ended: null, closed: true });
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "closed"]);
    expect(lockIs(id, round)).toBe("busy");
  });

  it("writes nothing more in one that is closed already", async () => {
    const id = loop();
    const round = make(id);
    const folder = roundFolder(LOOPS, id, round);
    addRow(folder, { row: "closed" });
    expect(await closed(id, round)).toEqual(readRound(folder));
    expect(rows(folder)).toEqual(["handed", "closed"]);
  });

  it("waits for a round that still holds its lock, and reads its record only then", async () => {
    const id = loop();
    const round = make(id);
    const go = goFile();
    const running = owner(id, round, "make", `wait=${go}`, "spend=7", "ended=finished", "finish");
    await running.said("waiting");
    const closing = closed(id, round); // tries the lock once before it gives the promise
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "began"]);
    writeFileSync(go, "");
    expect(await closing).toMatchObject({ used: { requests: 1, units: 7 }, ended: { how: "finished" }, closed: true });
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "began", "sent", "settled", "round ended", "closed"]);
  });

  it("keeps a round that starts late from running", async () => {
    const id = loop();
    const round = make(id);
    const go = goFile();
    const late = owner(id, round, `wait=${go}`, "make");
    await late.said("waiting");
    const got = await close(id, round);
    if (typeof got !== "object" || !("lock" in got)) throw new Error("not closed");
    got.lock.release(); // as piece 4 does; held, it would keep the round out by itself
    writeFileSync(go, "");
    expect(await late.ended).toEqual(["waiting", "closed"]);
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "closed"]);
  });

  it("stops waiting on the signal it is given, and on no other", async () => {
    const id = loop();
    const round = make(id);
    const run = new AbortController();
    run.abort(); // Ctrl-C has stopped the run
    expect(await close(id, round, run.signal)).toBe("stopped");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed"]);

    const lock = makeAndTake(roundLockFolder(LOOPS, id, round));
    if (lock === "busy") throw new Error("the lock is held");
    locks.push(lock);
    const own = new AbortController();
    const closing = close(id, round, own.signal);
    own.abort();
    expect(await closing).toBe("stopped");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed"]);

    lock.release();
    expect(await closed(id, round)).toMatchObject({ closed: true }); // with a signal of its own
  });

  it("lets its error out, and the lock go, when it cannot be written that the round is closed", async () => {
    const id = loop();
    const round = make(id);
    const write = () => {
      throw new Error("disk full");
    };
    await expect(close(id, round, undefined, { write })).rejects.toThrow("disk full");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed"]);
    expect(lockIs(id, round)).toBe("free");
  });
});

describe("counting a timer loop's round", () => {
  type RoundRow = Exclude<Row, StartRow | HandedRow>;
  const BEGAN: RoundRow = { row: "began", pid: 1, time: 0 };
  const SENT: RoundRow = { row: "sent", id: "q1", free: false, time: 1 };
  const ONE: RoundRow[] = [SENT, { row: "settled", id: "q1", charges: [7], time: 4 }]; // one request, settled
  const ASIDE: RoundRow = { row: "aside", id: "k1", task: "t1", cap: 30, time: 2 };
  const end = (how: RoundHow, time = 10, reason: string | null = null): RoundRow => ({ row: "round ended", how, reason, time });
  const NOTHING = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };

  // A round whose own record holds these rows, its process gone.
  function ran(id: string, ...own: RoundRow[]): string {
    const round = make(id);
    for (const row of own) addRow(roundFolder(LOOPS, id, round), row);
    return round;
  }
  // Closes a round, for the count to let its lock go.
  async function ready(id: string, round: string, hooks?: RecordHooks): Promise<Exclude<Closed, "stopped" | { unreadable: string }>> {
    const got = await close(id, round, undefined, hooks);
    if (got === "stopped" || (typeof got === "object" && "unreadable" in got)) throw new Error(`not closed: ${JSON.stringify(got)}`);
    return got;
  }
  type Given = Parameters<typeof countRound>[4];
  const count = async (id: string, round: string, given: Given = { time: "working" }, hooks?: RecordHooks) =>
    countRound(LOOPS, id, round, await ready(id, round), given, hooks);
  // The same for a round that is counted: its totals row, the model's reason, and the loop's record as read back.
  async function counted(id: string, round: string, given?: Given, hooks?: RecordHooks) {
    const got: Counted = await count(id, round, given, hooks);
    if (!("counted" in got)) throw new Error(`not counted: ${JSON.stringify(got)}`);
    return got;
  }
  const state = (id: string) => readLoop(recordFolder(LOOPS, id)) as LoopState;
  // Every totals row in the loop's record, one written twice too.
  const totals = (id: string) =>
    text(recordFolder(LOOPS, id)).trimEnd().split("\n").map((one) => JSON.parse(one) as Row)
      .filter((row): row is TotalsRow => row.row === "totals");
  const there = (id: string, round: string) => existsSync(roundFolder(LOOPS, id, round));
  // Cuts what runs right after this row is on disk, as a kill there would (C8).
  const cutAfter = (kind: Row["row"]): RecordHooks => ({
    written: (row) => {
      if (row.row === kind) throw new Error("cut");
    },
  });
  const failing: RecordHooks = {
    write: () => {
      throw new Error("disk full");
    },
  };

  it("counts what it spent once, gives its wait, note and the loop's record, and removes it", async () => {
    const id = loop();
    const round = ran(id, BEGAN, ...ONE, { row: "wait", wait: 90_000, note: "look again", time: 5 }, end("finished"));
    const got = await counted(id, round);
    const row: TotalsRow = {
      row: "totals", id: round, used: { ...NOTHING, requests: 1, units: 7, time: 10 }, how: "finished",
      wait: 90_000, note: "look again", time: 15,
    };
    expect(got).toEqual({ counted: row, reason: null, loop: state(id) });
    expect(totals(id)).toEqual([row]);
    expect(got.loop).toMatchObject({ uncounted: [], roundsUsed: 1, used: { requests: 1, units: 7, time: 15 } }); // named at 5
    expect(there(id, round)).toBe(false);
    expect(lockIs(id, round)).toBe("free"); // its folder stays
  });

  it("gives the model's reason when it was stuck, read before the round is removed", async () => {
    const id = loop();
    const got = await counted(id, ran(id, BEGAN, ...ONE, end("stuck", 10, "no access")));
    expect(got).toMatchObject({ counted: { how: "stuck" }, reason: "no access" });
  });

  it("cut after closed, before totals: counts the round once when called again", async () => {
    const id = loop();
    const round = ran(id, BEGAN, ...ONE, end("finished"));
    await expect(ready(id, round, cutAfter("closed"))).rejects.toThrow("cut");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "began", "sent", "settled", "round ended", "closed"]);
    expect(totals(id)).toEqual([]);
    expect(await counted(id, round)).toMatchObject({ loop: { used: { requests: 1, units: 7, time: 15 } } });
    expect(totals(id)).toHaveLength(1);
    expect(there(id, round)).toBe(false);
  });

  it("cut after totals, before removal: adds nothing when called again, and removes the round", async () => {
    const id = loop();
    const round = ran(id, BEGAN, ...ONE, end("finished"));
    await expect(count(id, round, undefined, cutAfter("totals"))).rejects.toThrow("cut");
    expect(there(id, round)).toBe(true);
    expect(lockIs(id, round)).toBe("free");
    const before = text(recordFolder(LOOPS, id));
    expect(await counted(id, round)).toMatchObject({ counted: { how: "finished" }, loop: { used: { requests: 1, time: 15 } } });
    expect(text(recordFolder(LOOPS, id))).toBe(before);
    expect(there(id, round)).toBe(false);
  });

  it("counts as not started a round that is only named, and one that was never published", async () => {
    const id = loop();
    for (const round of ["r1", "r2"]) addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: round, time: 5 });
    writeFileSync(`${recordFile(found(id))}.tmp`, "half");
    const notStarted = { used: NOTHING, how: "notStarted", wait: null, note: null, time: 5 };
    expect(await counted(id, "r1")).toMatchObject({ counted: notStarted, reason: null });
    expect(await counted(id, "r2")).toMatchObject({ counted: notStarted, reason: null, loop: { uncounted: [], roundsUsed: 0 } });
    expect(there(id, "r1")).toBe(false);
    expect(existsSync(roundLockFolder(LOOPS, id, "r2"))).toBe(false); // nothing is there, so no lock was made for it
  });

  const ALONE = { ...NOTHING, time: 10 };
  const REQUEST = { ...ALONE, requests: 1, units: 7 };
  const SPENT: RoundRow = { row: "outcome", id: "k1", end: { units: 20, counted: false }, time: 9 };
  const FAILED = { notWritten: "disk full" };
  it.each<[string, RoundRow[], TotalsRow["how"], TotalsRow["used"], { notWritten: string }?]>([
    ["only handed over", [], "notStarted", NOTHING],
    ["began, no ending, no request", [BEGAN], "noResult", NOTHING],
    ["began, no ending, a request", [BEGAN, ...ONE], "noResult", { ...REQUEST, time: 4 }],
    ["cut off with a request open", [BEGAN, SENT], "noResult", { ...NOTHING, requests: 1, unknown: 1, time: 1 }],
    ["finished, no request", [BEGAN, end("finished")], "noRequest", ALONE],
    ["failed, no request", [BEGAN, end("failed")], "noRequest", ALONE],
    ["stuck, no request", [BEGAN, end("stuck", 10, "no access")], "noRequest", ALONE],
    ["stopped, no request", [BEGAN, end("stopped")], "noRequest", ALONE],
    ["stopped, a request", [BEGAN, ...ONE, end("stopped")], "stopped", REQUEST],
    ["stopped, a request open", [BEGAN, SENT, end("stopped")], "stopped", { ...ALONE, requests: 1, unknown: 1 }],
    ["a time limit, no request", [BEGAN, end("time")], "time", ALONE],
    ["a cost limit, no request", [BEGAN, end("cost")], "cost", ALONE],
    ["a request limit, no request", [BEGAN, end("requests")], "requests", ALONE],
    ["a cost limit, a request", [BEGAN, ...ONE, end("cost")], "cost", REQUEST],
    ["an unreported charge, no request", [BEGAN, end("unknown")], "unknown", ALONE],
    ["a free request, no request", [BEGAN, end("free")], "free", ALONE],
    ["the local-model rule, no request", [BEGAN, end("local")], "local", ALONE],
    ["its loop gone, no request", [BEGAN, end("loopGone")], "loopGone", ALONE],
    ["no request, a task's money spent", [BEGAN, ASIDE, SPENT, end("finished")], "noRequest", { ...ALONE, units: 20 }],
    ["no request, a task's money still set aside", [BEGAN, ASIDE, end("finished")], "noRequest",
      { ...ALONE, units: 30, counted: [{ id: "t1", units: 30 }] }],
    ["a failure message, no ending", [BEGAN, ...ONE], "notWritten", { ...REQUEST, time: 4 }, FAILED],
    ["a failure message, not even begun", [], "notWritten", NOTHING, FAILED],
    ["a failure message, an ending and no request", [BEGAN, end("finished")], "notWritten", ALONE, FAILED],
    ["its own ending not written, a request", [BEGAN, ...ONE, end("notWritten")], "notWritten", REQUEST],
    ["its own ending not written, no request", [BEGAN, end("notWritten")], "notWritten", ALONE],
  ])("says how it ended and what it spent: %s", async (_, own, how, used, message) => {
    const id = loop();
    const got = await counted(id, ran(id, ...own), { time: "working", message });
    expect(got).toMatchObject({ counted: { how, used }, reason: null });
    expect(got.loop.used).toEqual({ ...used, time: 5 + used.time }); // the loop's record says 5 when a round is named
  });

  it("adds up the rounds' own times in working time, one counted again after a cut only once", async () => {
    const id = loop();
    const first = ran(id, BEGAN, ...ONE, end("finished", 100));
    await expect(count(id, first, undefined, cutAfter("totals"))).rejects.toThrow("cut");
    expect((await counted(id, first)).loop.used.time).toBe(105);
    const second = makeRound(LOOPS, id, { n: 2, time: 105 }, HANDED);
    for (const row of [BEGAN, SENT, end("finished", 30)]) addRow(roundFolder(LOOPS, id, second), row);
    await counted(id, second);
    expect(totals(id).map((row) => row.time)).toEqual([105, 135]);
  });

  it.each([
    ["the time given", 900, 900],
    ["the record's when that is later", 3, 5],
  ])("in real clock time writes %s, never adding the round's own", async (_, time, written) => {
    const id = loop();
    const got = await counted(id, ran(id, BEGAN, ...ONE, end("finished", 100)), { time });
    expect(got).toMatchObject({ counted: { time: written, used: { time: 100 } }, loop: { used: { time: written } } });
  });

  // A loop with its real owner, whose time is what the last read back of the record gave (C2).
  async function owned() {
    const id = `loop-${++made}`;
    let time = 0;
    const own = ownNewLoop(LOOPS, start(id), { time: () => time, stop: () => {}, say: () => {} });
    locks.push(own.lock);
    own.running();
    const before = makeRound(LOOPS, id, { n: 1, time }, HANDED);
    addRow(roundFolder(LOOPS, id, before), BEGAN);
    addRow(roundFolder(LOOPS, id, before), end("failed", 50));
    time = (await counted(id, before)).loop.used.time;
    const round = makeRound(LOOPS, id, { n: 2, time }, HANDED);
    for (const row of [BEGAN, ...ONE, end("finished", 100)]) addRow(roundFolder(LOOPS, id, round), row);
    return {
      id,
      round,
      async count(hooks?: RecordHooks) {
        const got = await count(id, round, undefined, hooks);
        if ("counted" in got) time = got.loop.used.time;
        return got;
      },
      // The owner's last row, and its lock let go, as when its process ends.
      last() {
        own.ended("stopped");
        expect(own.finish()).toBe("unfinished");
        own.lock.release();
        return JSON.parse(text(recordFolder(LOOPS, id)).trimEnd().split("\n").at(-1)!) as Row;
      },
    };
  }

  it("leaves the loop's time alone when the totals row is not written but the owner's last row is", async () => {
    const { id, round, count: first, last } = await owned();
    expect(await first(failing)).toEqual({ notWritten: "disk full" });
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "began", "sent", "settled", "round ended", "closed"]);
    expect(lockIs(id, round)).toBe("free");
    expect(last()).toEqual({ row: "ended", how: "stopped", time: 50 });
    expect(state(id)).toMatchObject({ uncounted: [round], used: { requests: 0, time: 50 } });
    expect(await counted(id, round)).toMatchObject({ loop: { uncounted: [], used: { requests: 1, time: 150 } } });
    expect(totals(id).map((row) => row.time)).toEqual([50, 150]);
  });

  it("takes the totals row as written when it is in the record though the write failed", async () => {
    const { id, round, count: first, last } = await owned();
    const write: RecordHooks["write"] = (fd, bytes, from, length, at) => {
      writeSync(fd, bytes, from, length, at);
      throw new Error("not flushed");
    };
    expect(await first({ write })).toMatchObject({ counted: { id: round, time: 150 }, loop: { used: { requests: 1, time: 150 } } });
    expect(there(id, round)).toBe(false);
    expect(last()).toEqual({ row: "ended", how: "stopped", time: 150 });
    expect(state(id).used).toMatchObject({ requests: 1, time: 150 });
  });

  it("changes neither the time nor the spending when a round is counted a second time", async () => {
    const { id, round, count: first, last } = await owned();
    await first();
    last();
    const before = text(recordFolder(LOOPS, id));
    const got = await counted(id, round);
    expect(got).toMatchObject({ counted: { how: "finished", time: 150 }, loop: { used: { requests: 1, time: 150 } } });
    expect(text(recordFolder(LOOPS, id))).toBe(before);
  });

  it("removes nothing when the loop's record cannot be read back", async () => {
    const id = loop();
    const round = ran(id, BEGAN, ...ONE, end("finished"));
    const write: RecordHooks["write"] = (fd, _bytes, _from, length, at) => {
      writeSync(fd, "damaged\n", at);
      return length;
    };
    expect(await count(id, round, undefined, { write })).toEqual({
      unreadable: expect.stringContaining("record.jsonl, line 4: not a row of this record"),
    });
    expect(readRound(roundFolder(LOOPS, id, round))).toMatchObject({ used: { requests: 1 }, closed: true });
    expect(lockIs(id, round)).toBe("free");
  });

  it.each([
    ["damaged", "damaged\n", "record.jsonl, line 1: not a row of this record"],
    ["gone", undefined, "ENOENT"],
  ])("writes and removes nothing when the loop's record is %s before the count", async (_, inside, error) => {
    const id = loop();
    const round = ran(id, BEGAN, ...ONE, end("finished"));
    const file = recordFile(recordFolder(LOOPS, id));
    if (inside === undefined) unlinkSync(file);
    else writeFileSync(file, inside);
    expect(await count(id, round)).toEqual({ unreadable: expect.stringContaining(error) });
    expect(existsSync(file) ? readFileSync(file, "utf8") : undefined).toBe(inside);
    expect(there(id, round)).toBe(true);
    expect(lockIs(id, round)).toBe("free");
  });

  // Windows keeps a folder that is some process's current one; elsewhere it goes.
  it.runIf(process.platform === "win32")("still counts a round whose folder cannot be removed", async () => {
    const id = loop();
    const round = ran(id, BEGAN, ...ONE, end("finished"));
    const got = await ready(id, round);
    const cwd = process.cwd();
    process.chdir(roundFolder(LOOPS, id, round));
    try {
      const answer = countRound(LOOPS, id, round, got, { time: "working" });
      expect(answer).toMatchObject({ counted: { how: "finished" }, loop: { uncounted: [] } });
      expect(there(id, round)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
    expect(lockIs(id, round)).toBe("free");
    await counted(id, round);
    expect(there(id, round)).toBe(false);
  });

  describe("counting every round left behind", () => {
    const left = (
      id: string, time: () => number | "working" = () => "working", hooks?: RecordHooks, signal = new AbortController().signal,
    ) => countLeft(LOOPS, id, time, signal, hooks);
    const roundsOf = (id: string) => path.join(recordFolder(LOOPS, id), "rounds");
    // Every file and folder under this one, links not followed, with what each file holds.
    const under = (dir: string) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((e) => [path.join(e.parentPath, e.name), e.isFile() ? readFileSync(path.join(e.parentPath, e.name), "utf8") : ""])
        .sort();
    // A link at `at` to `to`, both in folders of the test's own; the link itself is removed after the test.
    function link(to: string, at: string, kind: "junction" | "file" = "junction") {
      symlinkSync(to, at, kind);
      onTestFinished(() => unlinkSync(at));
    }
    // What a round that ran leaves, in a folder outside the loop's, for a link to lead to.
    function outside(round: string): string {
      const folder = path.join(tempDir("tachi-timerloop-out-"), round);
      mkdirSync(folder);
      const own = [{ row: "handed", id: round, ...HANDED }, BEGAN, ...ONE, end("finished")];
      writeFileSync(recordFile(folder), own.map(line).join(""));
      return folder;
    }
    // Asked to count, reports this fault, with nothing in the loop's folder or in its locks' changed.
    async function refused(id: string, fault: string) {
      const before = [under(recordFolder(LOOPS, id)), existsSync(path.join(LOOPS, "locks", id))];
      expect(await left(id)).toEqual({ unreadable: fault });
      expect([under(recordFolder(LOOPS, id)), existsSync(path.join(LOOPS, "locks", id))]).toEqual(before);
    }

    // The folders made for this loop's locks.
    const lockFolders = (id: string) => {
      const dir = path.join(LOOPS, "locks", id);
      if (!existsSync(dir)) return [];
      const inside = readdirSync(dir, { recursive: true, withFileTypes: true });
      return inside.filter((e) => e.isDirectory()).map((e) => path.join(e.parentPath, e.name)).sort();
    };
    // Looks into the loop's rounds, with nothing in its folder changed and no folder made for a lock.
    function look(id: string, keep?: boolean) {
      const before = [under(recordFolder(LOOPS, id)), lockFolders(id)];
      try {
        return lookInto(LOOPS, id, state(id), keep);
      } finally {
        expect([under(recordFolder(LOOPS, id)), lockFolders(id)]).toEqual(before);
      }
    }
    // Names a round in the loop's record and nowhere else.
    const name = (id: string, round: string) => addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: round, time: 5 });

    it("counts one that was closed and one that was only named, both once, in the record's order", async () => {
      const id = loop();
      const first = ran(id, BEGAN, ...ONE, end("finished"), { row: "closed" });
      addRow(recordFolder(LOOPS, id), { row: "round", n: 2, id: "a-round", time: 5 });
      const got = await left(id);
      expect(got).toEqual({ loop: state(id) });
      expect(got).toMatchObject({ loop: { uncounted: [], roundsUsed: 1, used: { requests: 1, units: 7, time: 15 } } });
      expect(totals(id).map((row) => [row.id, row.how])).toEqual([[first, "finished"], ["a-round", "notStarted"]]);
      expect(readdirSync(roundsOf(id))).toEqual([]);
    });

    it("changes nothing when it is run again", async () => {
      const id = loop();
      ran(id, BEGAN, ...ONE, end("finished"));
      const first = await left(id);
      const before = under(recordFolder(LOOPS, id));
      expect(await left(id)).toEqual(first);
      expect(under(recordFolder(LOOPS, id))).toEqual(before);
    });

    it("gives the loop's record of a loop with no round yet", async () => {
      const id = loop();
      expect(await left(id)).toEqual({ loop: state(id) });
    });

    it("reads the loop's time anew for each round in real clock time", async () => {
      const id = loop();
      ran(id, BEGAN, ...ONE, end("finished"));
      ran(id, BEGAN, end("failed"));
      let now = 100;
      await left(id, () => (now += 10));
      expect(totals(id).map((row) => row.time)).toEqual([110, 120]);
    });

    // A round whose totals row is there and whose folder is too, as a cut before its removal leaves it.
    async function countedOnly(id: string): Promise<string> {
      const round = ran(id, BEGAN, ...ONE, end("finished"));
      await expect(count(id, round, undefined, cutAfter("totals"))).rejects.toThrow("cut");
      return round;
    }

    it("removes the folder of a round that is counted already, adding nothing for it", async () => {
      const id = loop();
      const counted = await countedOnly(id);
      const next = ran(id, BEGAN, ...ONE, end("finished"));
      expect(there(id, counted)).toBe(true);
      const first = await left(id);
      expect(first).toMatchObject({ loop: { uncounted: [], used: { requests: 2 } } });
      expect(totals(id).map((row) => row.id)).toEqual([counted, next]);
      expect(readdirSync(roundsOf(id))).toEqual([]);
      const before = under(recordFolder(LOOPS, id));
      expect(await left(id)).toEqual(first);
      expect(under(recordFolder(LOOPS, id))).toEqual(before);
    });

    it("keeps the folder of a round that is counted already when there is a fault", async () => {
      const id = loop();
      await countedOnly(id);
      const stray = path.join(roundsOf(id), "stray"); // listed after the round where a listing goes by name
      mkdirSync(stray);
      await refused(id, `${stray} is not a round of this loop`);
    });

    // Windows keeps a folder that is some process's current one; elsewhere it goes.
    it.runIf(process.platform === "win32")("goes on when the folder of a round counted already cannot be removed", async () => {
      const id = loop();
      const counted = await countedOnly(id);
      const cwd = process.cwd();
      process.chdir(roundFolder(LOOPS, id, counted));
      try {
        expect(await left(id)).toEqual({ loop: state(id) });
        expect(there(id, counted)).toBe(true);
      } finally {
        process.chdir(cwd);
      }
      await left(id);
      expect(there(id, counted)).toBe(false);
    });

    it("reports a folder nobody named, and counts no named round beside it either", async () => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      const stray = path.join(roundsOf(id), "stray");
      mkdirSync(stray, { recursive: true });
      await refused(id, `${stray} is not a round of this loop`);
    });

    it("counts no real round that is listed before a folder nobody named", async () => {
      const id = loop();
      const round = ran(id, BEGAN, ...ONE, end("finished"));
      const stray = path.join(roundsOf(id), "stray"); // after any round's id where a listing goes by name, as on Windows
      mkdirSync(stray);
      await refused(id, `${stray} is not a round of this loop`);
      expect(state(id).uncounted).toEqual([round]);
    });

    it("reports a link in a named round's place, without following it", async () => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      addRow(recordFolder(LOOPS, id), { row: "round", n: 2, id: "b-round", time: 5 });
      const target = outside("b-round");
      const before = under(target);
      mkdirSync(roundsOf(id));
      const at = path.join(roundsOf(id), "b-round");
      link(target, at);
      await refused(id, `${at} is a link`);
      expect(under(target)).toEqual(before);
    });

    it("reports a link to a file in a named round's place", async (ctx) => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      mkdirSync(roundsOf(id));
      const at = path.join(roundsOf(id), "a-round");
      try {
        link(recordFile(outside("a-round")), at, "file");
      } catch {
        return ctx.skip("this machine cannot make a link to a file without more rights");
      }
      await refused(id, `${at} is a link`);
    });

    it("reports a file in a named round's place", async () => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      mkdirSync(roundsOf(id));
      const at = path.join(roundsOf(id), "a-round");
      writeFileSync(at, "mine");
      await refused(id, `${at} is not a folder`);
    });

    it("reports a link in place of the rounds, with nothing behind it read or changed", async () => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      const target = path.dirname(outside("a-round"));
      writeFileSync(path.join(target, "stray"), "mine"); // what a look behind the link would report instead
      const before = under(target);
      link(target, roundsOf(id));
      await refused(id, `${roundsOf(id)} is a link`);
      expect(under(target)).toEqual(before);
    });

    // lstat does not see such a junction as a link, and follows it; made as tests/tools/files.test.ts makes one.
    it.runIf(process.platform === "win32")("reports a junction that names its drive by ID in place of the rounds", async () => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      const target = realpathSync.native(path.dirname(outside("a-round")));
      const before = under(target);
      const volume = execFileSync(system32("mountvol.exe"), [target.slice(0, 2), "/L"], { encoding: "utf8" }).trim();
      execFileSync(system32("cmd.exe"), ["/c", "mklink", "/J", roundsOf(id), volume + target.slice(3)]);
      onTestFinished(() => void execFileSync(system32("cmd.exe"), ["/c", "rmdir", roundsOf(id)]));
      await refused(id, `${roundsOf(id)} is a link`);
      expect(under(target)).toEqual(before);
    });

    it("reports a file in place of the rounds", async () => {
      const id = loop();
      addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
      writeFileSync(roundsOf(id), "mine");
      await refused(id, `${roundsOf(id)} is not a folder`);
    });

    describe("with `rounds` in another letter case", () => {
      // A loop with one round named, and `Rounds` in its folder, which the test makes.
      function other(ctx: { skip: (note: string) => void }) {
        const id = loop();
        addRow(recordFolder(LOOPS, id), { row: "round", n: 1, id: "a-round", time: 5 });
        if (!existsSync(path.join(LOOPS, id.toUpperCase()))) ctx.skip("letter case counts in this machine's temporary folder");
        return { id, at: path.join(recordFolder(LOOPS, id), "Rounds") };
      }

      it("reports a link, with nothing behind it read or changed", async (ctx) => {
        const { id, at } = other(ctx);
        const target = path.dirname(outside("a-round"));
        const before = under(target);
        link(target, at);
        await refused(id, `${at} is a link`);
        expect(under(target)).toEqual(before);
      });

      it("reports a file", async (ctx) => {
        const { id, at } = other(ctx);
        writeFileSync(at, "mine");
        await refused(id, `${at} is not a folder`);
      });

      it("reports a folder nobody named inside", async (ctx) => {
        const { id, at } = other(ctx);
        const stray = path.join(at, "stray");
        mkdirSync(stray, { recursive: true });
        await refused(id, `${stray} is not a round of this loop`);
      });
    });

    it("reports a loop's record that cannot be read", async () => {
      const id = loop();
      const file = recordFile(recordFolder(LOOPS, id));
      writeFileSync(file, "damaged\n");
      await refused(id, `${file}, line 1: not a row of this record`);
    });

    it("never looks at the locks beside the records", async () => {
      const id = loop();
      ran(id, BEGAN, ...ONE, end("finished"));
      const target = outside("a-round");
      const locksOf = path.join(LOOPS, "locks", id, "rounds");
      mkdirSync(path.join(locksOf, "stray"));
      link(target, path.join(locksOf, "a-link"));
      expect(await left(id)).toMatchObject({ loop: { uncounted: [] } });
      expect(readdirSync(locksOf)).toEqual(expect.arrayContaining(["stray", "a-link"]));
    });

    it("stops at the first round that cannot be read, those before it counted and it left as it was", async () => {
      const id = loop();
      const first = ran(id, BEGAN, ...ONE, end("finished"));
      const damaged = make(id);
      const last = ran(id, BEGAN, ...ONE, end("finished"));
      const file = recordFile(roundFolder(LOOPS, id, damaged));
      writeFileSync(file, "damaged\n");
      expect(await left(id)).toEqual({ unreadable: `${file}, line 1: not a row of this record` });
      expect(totals(id).map((row) => row.id)).toEqual([first]);
      expect(readFileSync(file, "utf8")).toBe("damaged\n");
      expect(rows(roundFolder(LOOPS, id, last)).at(-1)).toBe("round ended"); // not closed
    });

    it.each(["closed", "totals"])("stops when a round's %s row cannot be written", async (kind) => {
      const id = loop();
      const both = [ran(id, BEGAN, ...ONE, end("finished")), ran(id, BEGAN, ...ONE, end("finished"))];
      const write: RecordHooks["write"] = (fd, bytes, from, length, at) => {
        if (bytes.includes(`{"row":"${kind}"`)) throw new Error("disk full");
        return writeSync(fd, bytes, from, length, at);
      };
      expect(await left(id, undefined, { write })).toEqual({ loop: state(id), cut: { notWritten: "disk full" } });
      expect(state(id)).toMatchObject({ uncounted: both, used: { requests: 0 } });
      expect(rows(roundFolder(LOOPS, id, both[1]!)).at(-1)).toBe("round ended"); // not closed
      expect(await left(id)).toMatchObject({ loop: { uncounted: [], used: { requests: 2, units: 14 } } });
    });

    // The loop's owner saves this time in its last row (C2), so an older one would lose the round counted here.
    it.each(["closed", "totals"])("gives the loop's record with the rounds counted before one whose %s row fails", async (kind) => {
      const id = loop();
      const first = ran(id, BEGAN, ...ONE, end("finished"));
      const second = ran(id, BEGAN, ...ONE, end("finished"));
      let seen = 0;
      const write: RecordHooks["write"] = (fd, bytes, from, length, at) => {
        if (bytes.includes(`{"row":"${kind}"`) && ++seen === 2) throw new Error("disk full");
        return writeSync(fd, bytes, from, length, at);
      };
      const got = await left(id, undefined, { write });
      expect(got).toEqual({ loop: state(id), cut: { notWritten: "disk full" } });
      expect(got).toMatchObject({ loop: { uncounted: [second], used: { requests: 1, time: 15 } } });
      expect(totals(id).map((row) => row.id)).toEqual([first]);
    });

    it("stops when the loop's record cannot be read back after a count, the next round left as it was", async () => {
      const id = loop();
      const both = [ran(id, BEGAN, ...ONE, end("finished")), ran(id, BEGAN, ...ONE, end("finished"))];
      const write: RecordHooks["write"] = (fd, bytes, from, length, at) => {
        if (!bytes.includes('{"row":"totals"')) return writeSync(fd, bytes, from, length, at);
        writeSync(fd, "damaged\n", at);
        return length;
      };
      expect(await left(id, undefined, { write })).toEqual({
        unreadable: expect.stringContaining("record.jsonl, line 5: not a row of this record"),
      });
      expect(both.map((round) => rows(roundFolder(LOOPS, id, round)).at(-1))).toEqual(["closed", "round ended"]);
    });

    it("says it was stopped when the signal it is given fires, nothing counted", async () => {
      const id = loop();
      const round = ran(id, BEGAN, ...ONE, end("finished"));
      expect(await left(id, undefined, undefined, AbortSignal.abort())).toEqual({ loop: state(id), cut: "stopped" });
      expect(state(id).uncounted).toEqual([round]);
    });

    it("gives the loop's record with a round counted before the wait for the next one's lock was stopped", async () => {
      const id = loop();
      ran(id, BEGAN, ...ONE, end("finished"));
      const second = ran(id, BEGAN, ...ONE, end("finished"));
      const lock = makeAndTake(roundLockFolder(LOOPS, id, second));
      if (lock === "busy") throw new Error("the lock is held");
      locks.push(lock);
      const own = new AbortController();
      const written: RecordHooks["written"] = (row) => {
        if (row.row === "totals") setImmediate(() => own.abort()); // by then the second round's lock is waited for
      };
      const got = await left(id, undefined, { written }, own.signal);
      expect(got).toEqual({ loop: state(id), cut: "stopped" });
      expect(got).toMatchObject({ loop: { uncounted: [second], used: { requests: 1, time: 15 } } });
    });

    it("gives the system's error when the next round's lock cannot be taken, the one before it counted", async () => {
      const id = loop();
      ran(id, BEGAN, ...ONE, end("finished"));
      const second = ran(id, BEGAN, ...ONE, end("finished"));
      mkdirSync(path.join(roundLockFolder(LOOPS, id, second), "use.lock"));
      let error = "";
      try {
        lockIs(id, second);
      } catch (err) {
        error = errorText(err);
      }
      expect(error).not.toBe("");
      const got = await left(id);
      expect(got).toEqual({ loop: state(id), cut: { notWritten: error } });
      expect(got).toMatchObject({ loop: { uncounted: [second], used: { requests: 1, time: 15 } } });
      expect(rows(roundFolder(LOOPS, id, second)).at(-1)).toBe("round ended"); // not closed
    });

    describe("with a round's record that is a link", () => {
      // A loop with one round, whose record is a link to what a round with the same id left outside the loop's folder. Its
      // name there is `name`; the test is skipped where a link to a file cannot be made.
      function linked(ctx: { skip: (note: string) => void }, kind: "junction" | "file", name = "record.jsonl") {
        const id = loop();
        const round = make(id);
        const target = outside(round);
        writeFileSync(path.join(target, "marker"), "mine");
        unlinkSync(recordFile(roundFolder(LOOPS, id, round)));
        const at = path.join(roundFolder(LOOPS, id, round), name);
        try {
          link(kind === "file" ? recordFile(target) : target, at, kind);
        } catch (err) {
          if (kind === "junction") throw err;
          ctx.skip("this machine cannot make a link to a file without more rights");
        }
        return { id, round, target, at, before: under(target) };
      }

      it.for(["junction", "file"] as const)("closes and counts nothing, and leaves what is behind it alone: a %s", async (kind, ctx) => {
        const { id, round, target, at, before } = linked(ctx, kind);
        expect(await close(id, round)).toEqual({ unreadable: `${at} is a link` });
        expect(lockIs(id, round)).toBe("free");
        await refused(id, `${at} is a link`);
        expect(look(id)).toEqual({ unreadable: `${at} is a link` });
        expect(under(target)).toEqual(before);
      });

      it("sees the link in another letter case, where that leads there too", async (ctx) => {
        const { id, round, target, at, before } = linked(ctx, "junction", "Record.JSONL");
        if (!existsSync(recordFile(roundFolder(LOOPS, id, round)))) ctx.skip("letter case counts in this machine's temporary folder");
        expect(await close(id, round)).toEqual({ unreadable: `${at} is a link` });
        expect(under(target)).toEqual(before);
      });
    });

    describe("looked into, reading only", () => {
      it("gives the names found, none alive, and lets each lock go", () => {
        const id = loop();
        const both = [make(id), ran(id, BEGAN, ...ONE, end("finished"))];
        expect(look(id)).toEqual({ found: expect.arrayContaining(both), alive: [], locks: [] });
        expect(both.map((round) => lockIs(id, round))).toEqual(["free", "free"]);
      });

      it("finds nothing in a loop with no round yet", () => {
        expect(look(loop())).toEqual({ found: [], alive: [], locks: [] });
      });

      it("makes no lock's folder for a round that is only named, whatever its name", () => {
        const id = loop();
        for (const round of ["a-round", "../../out", ".."]) name(id, round);
        expect(look(id)).toEqual({ found: [], alive: [], locks: [] });
        expect(existsSync(path.join(LOOPS, "locks", id))).toBe(false);
        expect(existsSync(path.join(LOOPS, "locks", "out"))).toBe(false);
      });

      it.each([
        ["an empty folder", false],
        ["only the temporary file", true],
      ])("has nothing against %s, a round that was never published", (_, temp) => {
        const id = loop();
        name(id, "r1");
        const folder = found(id);
        if (temp) writeFileSync(`${recordFile(folder)}.tmp`, "half");
        expect(look(id)).toEqual({ found: ["r1"], alive: [], locks: [] });
      });

      const { before: _, ...old } = HANDED;
      const first = (given: object, id = "r1") => line({ row: "handed", id, ...given });
      it.each([
        ["handed over without what the loop had used", first(old), "line 1: before is missing"],
        ["handed to another round", first(HANDED, "r2"), "line 1: id is not valid"],
        ["with a damaged middle line", `${first(HANDED)}{"row":"began"\n${line({ row: "closed" })}`, "line 2: not a row of this record"],
      ])("cannot read a round's record %s, whether or not its lock has a folder", (_, inside, error) => {
        const id = loop();
        const good = make(id);
        name(id, "r1");
        const fault = { unreadable: `${recordFile(found(id, inside))}, ${error}` };
        expect(look(id)).toEqual(fault);
        mkdirSync(roundLockFolder(LOOPS, id, "r1"));
        for (const keep of [false, true]) {
          expect(look(id, keep)).toEqual(fault);
          expect([good, "r1"].map((round) => lockIs(id, round))).toEqual(["free", "free"]);
        }
      });

      it("reports a file nobody named among the rounds", () => {
        const id = loop();
        make(id);
        const stray = path.join(roundsOf(id), "stray");
        writeFileSync(stray, "mine");
        expect(look(id)).toEqual({ unreadable: `${stray} is not a folder` });
      });

      it("reports a link in a named round's place, without following it", () => {
        const id = loop();
        name(id, "b-round");
        const target = outside("b-round");
        const before = under(target);
        mkdirSync(roundsOf(id));
        const at = path.join(roundsOf(id), "b-round");
        link(target, at);
        expect(look(id)).toEqual({ unreadable: `${at} is a link` });
        expect(under(target)).toEqual(before);
      });

      it("names a round that still holds its lock as alive, and does not read it", async () => {
        const id = loop();
        const [round, other] = [make(id), make(id)];
        const go = goFile();
        const running = owner(id, round, "make", `wait=${go}`);
        await running.said("waiting");
        writeFileSync(recordFile(roundFolder(LOOPS, id, round)), "damaged\n");
        expect(look(id)).toEqual({ found: expect.arrayContaining([round, other]), alive: [round], locks: [] });
        expect(lockIs(id, other)).toBe("free");
        writeFileSync(go, "");
        await running.ended;
        expect(look(id)).toEqual({ unreadable: expect.stringContaining("line 1: not a row of this record") });
      });

      it("goes on past a round that is alive, keeping the other locks when asked to, but none on a fault", () => {
        const id = loop();
        const [running, second, last] = [make(id), make(id), make(id)];
        const lock = makeAndTake(roundLockFolder(LOOPS, id, running));
        if (lock === "busy") throw new Error("the lock is held");
        locks.push(lock);
        const got = look(id, true);
        if ("unreadable" in got) throw new Error(got.unreadable);
        locks.push(...got.locks);
        expect(got).toMatchObject({ alive: [running], locks: [expect.anything(), expect.anything()] });
        expect([running, second, last].map((round) => lockIs(id, round))).toEqual(["busy", "busy", "busy"]);
        for (const one of got.locks) one.release();

        const file = recordFile(roundFolder(LOOPS, id, last));
        writeFileSync(file, "damaged\n");
        expect(look(id, true)).toEqual({ unreadable: `${file}, line 1: not a row of this record` });
        expect([running, second, last].map((round) => lockIs(id, round))).toEqual(["busy", "free", "free"]);
      });

      it("neither reads a round counted already nor tries its lock", async () => {
        const id = loop();
        const round = await countedOnly(id);
        writeFileSync(recordFile(roundFolder(LOOPS, id, round)), "damaged\n");
        const lock = makeAndTake(roundLockFolder(LOOPS, id, round));
        if (lock === "busy") throw new Error("the lock is held");
        locks.push(lock);
        expect(look(id)).toEqual({ found: [round], alive: [], locks: [] });
      });

      it("keeps the locks it took when asked to, for the caller to let go", () => {
        const id = loop();
        const both = [make(id), make(id)];
        name(id, "r1");
        found(id, first(HANDED)); // its lock has no folder, so there is none to take
        const got = look(id, true);
        if ("unreadable" in got) throw new Error(got.unreadable);
        locks.push(...got.locks);
        expect(got).toEqual({ found: expect.arrayContaining([...both, "r1"]), alive: [], locks: [expect.anything(), expect.anything()] });
        expect(both.map((round) => lockIs(id, round))).toEqual(["busy", "busy"]);
        for (const lock of got.locks) lock.release();
        expect(both.map((round) => lockIs(id, round))).toEqual(["free", "free"]);
      });

      it.each([false, true])("lets every lock go when the next one cannot be taken, asked to keep them: %s", (keep) => {
        const id = loop();
        const [taken, failing, last] = [make(id), make(id), make(id)];
        mkdirSync(path.join(roundLockFolder(LOOPS, id, failing!), "use.lock"));
        expect(() => look(id, keep)).toThrow("unable to open database file");
        expect([taken!, last!].map((round) => lockIs(id, round))).toEqual(["free", "free"]);
      });
    });
  });
});

// Piece 6. Times are in minutes on a clock that moves only when a test says so; no test waits real time.
describe("a timer loop's schedule", () => {
  const MIN = 60_000;
  const EVERY_30 = { shortest: 30 * MIN, longest: null };
  const RANGE = { shortest: 10 * MIN, longest: 120 * MIN };

  // A clock with the one timer a schedule can have armed. `armed`: every delay asked for, in milliseconds.
  class FakeClock {
    time = 0;
    armed: number[] = [];
    pending: { fn: () => void; at: number } | undefined;
    now = () => this.time;
    setTimer = (fn: () => void, ms: number) => {
      expect(this.pending).toBeUndefined();
      this.armed.push(ms);
      return (this.pending = { fn, at: this.time + ms });
    };
    clearTimer = (timer: unknown) => {
      expect(timer).toBe(this.pending);
      this.pending = undefined;
    };
    // The timer fires with the clock at `time`, or at the moment it was armed for.
    fire(time = this.pending!.at) {
      const { fn } = this.pending!;
      this.pending = undefined;
      this.time = time;
      fn();
    }
    // Every timer armed fires in its turn until none is. The number only ends a test whose wait never would.
    finish() {
      for (let n = 0; this.pending && n < 1000; n++) this.fire();
    }
    // The computer sleeps: the clock goes on, but the timer, as on Windows and Linux, does not count that time.
    sleep(ms: number) {
      this.time += ms;
      this.pending!.at += ms;
    }
  }

  // What a wait came to, or "waiting" when it has not ended.
  const now = (wait: Promise<Waited>) =>
    Promise.race([wait, new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting")))]);
  const never = () => new AbortController().signal;

  // The start of each round and of the one after the last, where each ran for its minutes and chose its wait, if any.
  async function starts(every: Parameters<typeof timerSchedule>[0], ...rounds: { runs: number; chose?: number }[]) {
    const clock = new FakeClock();
    const schedule = timerSchedule(every, clock);
    expect(await now(schedule.wait(null, null, never()))).toBe("start");
    const at = [clock.time / MIN];
    for (const { runs, chose } of rounds) {
      schedule.begin();
      clock.time += runs * MIN;
      const wait = schedule.wait(chose === undefined ? null : chose * MIN, null, never());
      clock.finish();
      expect(await now(wait)).toBe("start");
      at.push(clock.time / MIN);
    }
    return at;
  }

  // A schedule whose first round began at 0 and ended at 5.
  function after5(every: Parameters<typeof timerSchedule>[0] = EVERY_30) {
    const clock = new FakeClock();
    const schedule = timerSchedule(every, clock);
    schedule.begin();
    clock.time = 5 * MIN;
    return { clock, schedule };
  }

  it("starts the first round at time zero, with no timer", async () => {
    const clock = new FakeClock();
    expect(await now(timerSchedule(EVERY_30, clock).wait(null, null, never()))).toBe("start");
    expect(clock).toMatchObject({ time: 0, armed: [] });
  });

  it.each([
    ["5-minute rounds start at whole intervals", [{ runs: 5 }, { runs: 5 }], [0, 30, 60]],
    ["a start that passes while a round runs is skipped", [{ runs: 70 }, { runs: 5 }], [0, 90, 120]],
    ["a start met exactly when a round ends is taken at once", [{ runs: 60 }, { runs: 5 }], [0, 60, 90]],
    ["a round that takes no time is not followed by another at the same moment", [{ runs: 0 }, { runs: 0 }], [0, 30, 60]],
    ["a wait chosen by the model changes nothing", [{ runs: 5, chose: 10 }], [0, 30]],
  ])("with one interval, %s", async (_, rounds, at) => {
    expect(await starts(EVERY_30, ...rounds)).toEqual(at);
  });

  it.each([
    ["at the chosen wait, from the last round's start", [{ runs: 5, chose: 45 }, { runs: 5, chose: 20 }], [0, 45, 65]],
    ["at the longest wait with none chosen", [{ runs: 5 }, { runs: 5 }], [0, 120, 240]],
    ["at once when the chosen wait has passed already", [{ runs: 25, chose: 10 }], [0, 25]],
  ])("with a range, starts the next round %s", async (_, rounds, at) => {
    expect(await starts(RANGE, ...rounds)).toEqual(at);
  });

  it("starts one round within a minute of waking from a sleep, and keeps to the first round's times", async () => {
    const { clock, schedule } = after5();
    const late = schedule.wait(null, null, never());
    clock.sleep(195 * MIN);
    expect(clock.time).toBe(200 * MIN);
    clock.fire();
    expect(await now(late)).toBe("start");
    expect(clock).toMatchObject({ time: 201 * MIN, pending: undefined });
    schedule.begin();
    clock.time = 205 * MIN;
    const next = schedule.wait(null, null, never());
    expect(await now(next)).toBe("waiting");
    clock.finish();
    expect(await now(next)).toBe("start");
    expect(clock.time).toBe(210 * MIN);
  });

  it("finds a deadline that passed during a sleep within a minute of waking", async () => {
    const { clock, schedule } = after5(RANGE);
    const wait = schedule.wait(null, 100 * MIN, never());
    clock.sleep(105 * MIN); // the next start is still ahead, at 120
    clock.fire();
    expect(await now(wait)).toBe("deadline");
    expect(clock.time).toBe(111 * MIN);
  });

  it("counts a chosen wait from when a late round really began", async () => {
    const { clock, schedule } = after5(RANGE);
    const late = schedule.wait(45 * MIN, null, never());
    clock.sleep(194 * MIN);
    clock.fire();
    expect(await now(late)).toBe("start");
    schedule.begin();
    const next = schedule.wait(45 * MIN, null, never());
    clock.finish();
    expect(await now(next)).toBe("start");
    expect(clock.time).toBe(245 * MIN);
  });

  it("arms a long wait a minute at a time", async () => {
    const clock = new FakeClock();
    const schedule = timerSchedule({ shortest: 2.5 * MIN, longest: null }, clock);
    schedule.begin();
    const wait = schedule.wait(null, null, never());
    clock.finish();
    expect(await now(wait)).toBe("start");
    expect(clock.armed).toEqual([60_000, 60_000, 30_000]);
  });

  it("ends at once at a stop during the wait, its timer cancelled", async () => {
    const { clock, schedule } = after5();
    const stop = new AbortController();
    const wait = schedule.wait(null, null, stop.signal);
    expect(await now(wait)).toBe("waiting");
    stop.abort();
    expect(await now(wait)).toBe("stopped");
    expect(clock).toMatchObject({ time: 5 * MIN, pending: undefined });
  });

  it.each([5, 40])("ends at once at a stop that had fired before, with no timer, the round having ended at %i", async (ended) => {
    const { clock, schedule } = after5(RANGE);
    clock.time = ended * MIN;
    expect(await now(schedule.wait(30 * MIN, 35 * MIN, AbortSignal.abort()))).toBe("stopped");
    expect(clock.armed).toEqual([]);
  });

  it.each([
    ["start", null],
    ["deadline", 20 * MIN],
  ])("leaves nothing listening to the stop signal once a wait has ended at its %s", async (how, deadline) => {
    const { clock, schedule } = after5();
    const { signal } = new AbortController();
    const wait = schedule.wait(null, deadline, signal);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    clock.finish();
    expect(await now(wait)).toBe(how);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it.each([
    ["before the next start", 20.5, 20.5, "deadline"],
    ["at the same moment as the next start", 30, 30, "deadline"],
    ["after the next start", 31, 30, "start"],
    ["passed already", 4, 5, "deadline"],
  ])("with a deadline %s, says what ended the wait", async (_, deadline, at, how) => {
    const { clock, schedule } = after5();
    const wait = schedule.wait(null, deadline * MIN, never());
    clock.finish();
    expect(await now(wait)).toBe(how);
    expect(clock.time).toBe(at * MIN);
  });

  it("says the deadline when it and the start both passed during a sleep", async () => {
    const { clock, schedule } = after5();
    const wait = schedule.wait(null, 100 * MIN, never());
    clock.sleep(195 * MIN);
    clock.fire();
    expect(await now(wait)).toBe("deadline");
  });

  it("goes by the clock when it was set forward during the wait", async () => {
    const { clock, schedule } = after5();
    const wait = schedule.wait(null, null, never());
    clock.fire(26 * MIN); // set forward by 20 minutes
    expect(await now(wait)).toBe("waiting");
    clock.finish();
    expect(await now(wait)).toBe("start");
    expect(clock.time).toBe(30 * MIN);
    expect(clock.armed).toHaveLength(5);
  });

  it("arms again when the clock was set back during the wait and the start is still ahead", async () => {
    const { clock, schedule } = after5();
    const wait = schedule.wait(null, null, never());
    clock.fire(2 * MIN); // set back by 4 minutes
    expect(await now(wait)).toBe("waiting");
    clock.finish();
    expect(await now(wait)).toBe("start");
    expect(clock.time).toBe(30 * MIN);
    expect(clock.armed).toHaveLength(29);
  });

  it("does not take a start time again when the clock was set back between the wait's end and the round", async () => {
    const { clock, schedule } = after5();
    const wait = schedule.wait(null, null, never());
    clock.finish();
    expect(await now(wait)).toBe("start");
    clock.time -= 2000;
    schedule.begin();
    clock.time += 1000;
    const next = schedule.wait(null, null, never());
    clock.finish();
    expect(await now(next)).toBe("start");
    expect(clock.time).toBe(60 * MIN);
  });

  it("does not hold up the second round when the clock was set back just before the first", async () => {
    const clock = new FakeClock();
    clock.time = 5 * MIN;
    const schedule = timerSchedule({ shortest: 1000, longest: null }, clock);
    expect(await now(schedule.wait(null, null, never()))).toBe("start");
    clock.time -= 5000;
    schedule.begin();
    const wait = schedule.wait(null, null, never());
    clock.finish();
    expect(await now(wait)).toBe("start");
    expect(clock.time).toBe(5 * MIN - 4000);
  });

  it("counts a chosen wait from the round's own start when the clock was set back between the wait's end and the round", async () => {
    const { clock, schedule } = after5(RANGE);
    const wait = schedule.wait(45 * MIN, null, never());
    clock.finish();
    expect(await now(wait)).toBe("start");
    clock.time = 40 * MIN;
    schedule.begin();
    const next = schedule.wait(10 * MIN, null, never());
    clock.finish();
    expect(await now(next)).toBe("start");
    expect(clock.time).toBe(50 * MIN);
  });

  it("does not take a start time again when the clock was set back during the round", async () => {
    const clock = new FakeClock();
    clock.time = 60 * MIN;
    const schedule = timerSchedule(EVERY_30, clock);
    schedule.begin();
    clock.time = 55 * MIN;
    const wait = schedule.wait(null, null, never());
    clock.finish();
    expect(await now(wait)).toBe("start");
    expect(clock.time).toBe(90 * MIN);
  });

  type Told = ["start" | "deadline", number];
  it.each<[string, typeof RANGE | typeof EVERY_30, number, number | null, number | null, Told[]]>([
    ["one interval", EVERY_30, 5, null, null, [["start", 30]]],
    ["one interval, a start skipped while the round ran", EVERY_30, 70, null, null, [["start", 90]]],
    ["the wait the model chose", RANGE, 5, 45, null, [["start", 45]]],
    ["the longest wait with none chosen", RANGE, 5, null, null, [["start", 120]]],
    ["a deadline after the start", EVERY_30, 5, null, 31, [["start", 30]]],
    ["the deadline at the same moment", EVERY_30, 5, null, 30, [["deadline", 30]]],
    ["the deadline before the start", EVERY_30, 5, null, 20, [["deadline", 20]]],
    ["the deadline before the start the model chose", RANGE, 5, 45, 40, [["deadline", 40]]],
    ["a deadline after the start the model chose", RANGE, 5, 35, 40, [["start", 35]]],
    ["the deadline after many looks at the clock", RANGE, 5, null, 100, [["deadline", 100]]],
    ["nothing with a deadline that passed", EVERY_30, 5, null, 4, []],
    ["nothing when the start is met as the round ends", EVERY_30, 60, null, null, []],
    ["nothing when the chosen wait has passed", RANGE, 25, 10, null, []],
  ])("tells once, as the wait begins, what it waits for: %s", async (_, every, ended, chose, deadline, at) => {
    const { clock, schedule } = after5(every);
    clock.time = ended * MIN;
    const told: Told[] = [];
    const wait = schedule.wait(chose && chose * MIN, deadline && deadline * MIN, never(), (what, time) => void told.push([what, time / MIN]));
    expect(told).toEqual(at);
    clock.finish();
    await wait;
    expect(told).toEqual(at);
  });

  it("tells nothing before the first round, nor after a stop", async () => {
    const told: unknown[] = [];
    const tell = (...what: unknown[]) => void told.push(what);
    await timerSchedule(EVERY_30, new FakeClock()).wait(null, null, never(), tell);
    await after5().schedule.wait(null, null, AbortSignal.abort(), tell);
    expect(told).toEqual([]);
  });

  it.each<[string, (clock: FakeClock) => void, number]>([
    ["set forward", (clock) => clock.fire(26 * MIN), 30],
    ["set back", (clock) => clock.fire(2 * MIN), 30],
    ["asleep past the start", (clock) => clock.sleep(195 * MIN), 201],
  ])("tells the start once though the clock is then %s", async (_, change, at) => {
    const { clock, schedule } = after5();
    const told: Told[] = [];
    const wait = schedule.wait(null, null, never(), (what, time) => void told.push([what, time / MIN]));
    change(clock);
    clock.finish();
    expect(await now(wait)).toBe("start");
    expect([told, clock.time / MIN]).toEqual([[["start", 30]], at]);
  });

  // Between rounds nothing else keeps the loop's process alive, so this timer must (the budget's does not).
  it("by default uses the system's clock and a timer that keeps the process alive", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const set = vi.spyOn(globalThis, "setTimeout");
    onTestFinished(() => set.mockRestore());
    const schedule = timerSchedule(EVERY_30);
    schedule.begin();
    const wait = schedule.wait(null, null, never());
    expect((set.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(true);
    vi.advanceTimersByTime(30 * MIN - 1);
    expect(await now(wait)).toBe("waiting");
    vi.advanceTimersByTime(1);
    expect(await now(wait)).toBe("start");
    schedule.begin();
    const stop = new AbortController();
    const stopped = schedule.wait(null, null, stop.signal);
    stop.abort();
    expect(await now(stopped)).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Piece 8 (C2, C7 and C9): real records, read as the loop's process reads them, on a clock that moves only when a test says so.
describe("whether a timer loop goes on, and what its next round is handed", () => {
  const MIN = 60_000;
  const LAUNCHED = 1000 * MIN; // the clock's reading at the launch
  const NONE = { rounds: null, time: null, requests: null, cost: null };
  const PAID = ["openai:a", null, undefined, "anthropic:b"];
  const LOCAL = ["openai:a", null, "ollama:x", undefined];

  interface Given {
    limits: Partial<LoopLimits>;
    counts?: TimeCounts;
    longest?: number;
    safety?: Omit<SafetyOptions, "timeCounts">; // the test loop's usual ones unless given
    saved?: number; // the time in its last row before the rounds
  }
  type Ran = Partial<Pick<TotalsRow, "how" | "note">> & Partial<TotalsRow["used"]>;
  // A timer loop's record with these rounds counted, as read. Each adds its own time to the loop's.
  function record({ limits, counts = "working", longest, safety, saved = 0 }: Given, ...rounds: Ran[]): LoopState {
    const id = `loop-${++made}`;
    const folder = recordFolder(LOOPS, id);
    createRecord(LOOPS, id, {
      ...start(id), repeat: { every: { shortest: 10 * MIN, longest: longest ?? null }, typed: [] },
      limits: { ...NONE, ...limits }, options: { ...OPTIONS, ...safety, timeCounts: counts },
    });
    let time = saved;
    addRow(folder, { row: "running", time });
    for (const [i, { how = "finished", note = null, ...used }] of rounds.entries()) {
      addRow(folder, { row: "round", n: i + 1, id: `r${i}`, time });
      const own = { requests: 1, units: 0, unknown: 0, time: 0, counted: [], ...used };
      time += own.time;
      addRow(folder, { row: "totals", id: `r${i}`, used: own, how, wait: null, note, time });
    }
    return readLoop(folder) as LoopState;
  }
  // The loop's clock for a process launched with this record, `since` the launch on the system's clock.
  function clockOf(loop: LoopState, since = 0, launched = LAUNCHED) {
    const { limits, used, start: { options } } = loop;
    let now = launched + since;
    const clock = loopClock({ counts: options.timeCounts, held: used.time, limit: limits.time, launched, now: () => now });
    return { clock, at: (after: number) => void (now = launched + after) };
  }
  // The hand-over of a loop that goes on. Making the round shows that its record takes it.
  function handed(loop: LoopState, clock = clockOf(loop).clock) {
    const got = beforeRound(loop, clock, PAID);
    if (!("handed" in got)) throw new Error(`no round: ${got.line}`);
    makeRound(LOOPS, loop.start.id, { n: loop.nextRound, time: loop.used.time }, got.handed);
    return got.handed;
  }

  describe("the loop's clock", () => {
    it("adds the time since the launch to the time the record held, in real clock time", () => {
      const { clock, at } = clockOf(record({ limits: { time: 60 * MIN }, counts: "wall", saved: 40 * MIN }), 5 * MIN);
      expect(clock.time()).toBe(45 * MIN);
      at(6 * MIN);
      expect(clock.time()).toBe(46 * MIN);
    });

    it("gives the time the record held when the clock is set back before the launch", () => {
      const { clock } = clockOf(record({ limits: { time: 60 * MIN }, counts: "wall", saved: 40 * MIN }), -5 * MIN);
      expect(clock.time()).toBe(40 * MIN);
    });

    it("does not add a round's own time to real clock time", () => {
      const { clock } = clockOf(record({ limits: { time: 60 * MIN }, counts: "wall" }), 5 * MIN);
      clock.read(record({ limits: { time: 60 * MIN }, counts: "wall" }, { time: 20 * MIN }));
      expect(clock.time()).toBe(5 * MIN);
    });

    it("gives the record's time in working time until it is handed a new read, and then that", () => {
      const { clock, at } = clockOf(record({ limits: { time: 60 * MIN }, saved: 10 * MIN }));
      at(30 * MIN);
      expect(clock.time()).toBe(10 * MIN);
      clock.read(record({ limits: { time: 60 * MIN }, saved: 10 * MIN }, { time: 7 * MIN }));
      expect(clock.time()).toBe(17 * MIN);
    });

    it.each<[string, Given, number | null]>([
      ["a first launch", { limits: { time: 60 * MIN }, counts: "wall" }, LAUNCHED + 60 * MIN],
      ["a record with 40 minutes saved", { limits: { time: 60 * MIN }, counts: "wall", saved: 40 * MIN }, LAUNCHED + 20 * MIN],
      ["working time", { limits: { time: 60 * MIN } }, null],
      ["no time limit", { limits: { rounds: 3 }, counts: "wall" }, null],
      ["a moment that is no safe whole number", { limits: { time: Number.MAX_SAFE_INTEGER }, counts: "wall" }, null],
    ])("ends the time limit at the right moment: %s", (_name, given, deadline) => {
      expect(clockOf(record(given), 5 * MIN).clock.deadline).toBe(deadline);
    });

    it("by default reads the system's clock", () => {
      vi.useFakeTimers({ toFake: ["Date"], now: LAUNCHED + 3 * MIN });
      onTestFinished(() => void vi.useRealTimers());
      expect(loopClock({ counts: "wall", held: 0, limit: null, launched: LAUNCHED }).time()).toBe(3 * MIN);
    });
  });

  describe("what a round is handed", () => {
    it("hands the first round the whole limits, the prompt and the safety options", () => {
      const options = { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts };
      expect(handed(record({ limits: { rounds: 3, time: 60 * MIN, requests: 5, cost: 100 } }))).toEqual({
        prompt: "look", range: null, rounds: true, limits: { time: 60 * MIN, requests: 5, cost: 100 },
        before: { requests: 0, units: 0, unknown: 0, time: 0, counted: [] }, deadline: null, note: null, options,
      });
    });

    // Neither has a value the test loop has; the first has no launch's default either.
    it.each<Omit<SafetyOptions, "timeCounts">>([
      {
        mode: "project", sandbox: "live", network: "sites", allowedSites: [{ name: "a.test", port: 8443 }],
        sandboxLimits: { memory: "3g", cpus: 1.5, pids: 70 },
        dangerousCommands: { add: ["deploy"], off: ["deleting whole folders"] },
      },
      {
        mode: "auto", sandbox: "off", network: "on", allowedSites: [{ name: "b.test", port: 444 }, { name: "c.test", port: 80 }],
        sandboxLimits: { memory: null, cpus: 2, pids: null }, dangerousCommands: { add: [], off: ["wiping or formatting disks"] },
      },
    ])("hands on each safety option as the loop has it: $mode, $sandbox", (safety) => {
      const got = handed(record({ limits: { rounds: 3 }, counts: "wall", safety }));
      expect(got.options).toEqual({ ...safety, timeCounts: "wall" });
    });

    it("hands the second round what the first left, and what was used before it", () => {
      const loop = record({ limits: { time: 60 * MIN, requests: 5, cost: 100 } }, { requests: 2, units: 30, time: 20 * MIN });
      const got = handed(loop);
      expect(got.limits).toEqual({ time: 40 * MIN, requests: 3, cost: 70 });
      expect(got.rounds).toBe(false);
      expect(got.before).toEqual({ requests: 2, units: 30, unknown: 0, time: 20 * MIN, counted: [] });
      expect(Object.keys(got).sort()).toEqual(["before", "deadline", "limits", "note", "options", "prompt", "range", "rounds"]);
    });

    it("hands on all that every round before it used, with the time the loop's clock gives", () => {
      const counted = (units: number) => [{ id: "t1", units }];
      const rounds: Ran[] = [
        { requests: 2, units: 30, unknown: 1, time: 3 * MIN, counted: counted(10) },
        { requests: 3, units: 40, unknown: 2, time: 4 * MIN, counted: counted(20) },
      ];
      const spent = { requests: 5, units: 70, unknown: 3, counted: [...counted(10), ...counted(20)] };
      const limits = { time: 60 * MIN, requests: 9, cost: 100 };
      const wall = record({ limits, counts: "wall" }, ...rounds);
      expect(handed(wall, clockOf(record({ limits, counts: "wall" }), 30 * MIN).clock).before).toEqual({ ...spent, time: 30 * MIN });
      expect(handed(record({ limits }, ...rounds)).before).toEqual({ ...spent, time: 7 * MIN });
    });

    it("hands on the limits in force after a resume, not the first launch's", () => {
      const { start: { id } } = record({ limits: { requests: 5 } }, { requests: 5, how: "requests" });
      addRow(recordFolder(LOOPS, id), { row: "running again", limits: { ...NONE, rounds: 4, requests: 8 }, time: 0 });
      const got = handed(readLoop(recordFolder(LOOPS, id)) as LoopState);
      expect(got).toMatchObject({ rounds: true, limits: { time: null, requests: 3, cost: null } });
    });

    it("hands on the limit less the rounds' own times, and no deadline, in working time", () => {
      const loop = record({ limits: { time: 60 * MIN } }, { time: 10 * MIN }, { time: 15 * MIN });
      expect(handed(loop, clockOf(loop, 50 * MIN).clock)).toMatchObject({ limits: { time: 35 * MIN }, deadline: null });
    });

    it("hands every round the same deadline in real clock time, with the time left until it", () => {
      const given: Given = { limits: { time: 60 * MIN }, counts: "wall" };
      const { clock, at } = clockOf(record(given));
      at(MIN);
      const deadline = LAUNCHED + 60 * MIN;
      expect(handed(record(given), clock)).toMatchObject({ limits: { time: 59 * MIN }, deadline });
      at(30 * MIN);
      const next = record(given, { time: 3 * MIN });
      clock.read(next);
      expect(handed(next, clock)).toMatchObject({ limits: { time: 30 * MIN }, deadline });
    });

    it("hands on what is left when the record already held 40 minutes", () => {
      const loop = record({ limits: { time: 60 * MIN }, counts: "wall", saved: 40 * MIN });
      expect(handed(loop, clockOf(loop, 5 * MIN).clock)).toMatchObject({ limits: { time: 15 * MIN }, deadline: LAUNCHED + 20 * MIN });
    });

    it("hands on no deadline but the time left with the longest time limit there is", () => {
      const time = parseTime(`${Math.floor(Number.MAX_SAFE_INTEGER / 1000)}s`, "--max-time");
      const loop = record({ limits: { time }, counts: "wall" });
      expect(handed(loop, clockOf(loop, 5 * MIN).clock)).toMatchObject({ limits: { time: time - 5 * MIN }, deadline: null });
    });

    it("works out the time left at the moment it found that some was left", () => {
      const loop = record({ limits: { time: 60 * MIN }, counts: "wall" });
      let reading = LAUNCHED + 60 * MIN - 2;
      const now = () => ++reading; // a clock that goes on at each look: 1 ms left, then none
      const clock = loopClock({ counts: "wall", held: 0, limit: 60 * MIN, launched: LAUNCHED, now });
      expect(handed(loop, clock).limits.time).toBe(1);
    });

    it("hands on the range when the model may choose the wait", () => {
      expect(handed(record({ limits: { rounds: 3 }, longest: 120 * MIN })).range).toEqual({ shortest: 10 * MIN, longest: 120 * MIN });
    });

    it("hands on the last counted round's note, and none after a round that left none", () => {
      const limits = { rounds: 5 };
      expect(handed(record({ limits }, { note: "one" }, { note: "two" })).note).toBe("two");
      expect(handed(record({ limits }, { note: "one" }, {})).note).toBeNull();
    });
  });

  // Resumed with the request limit raised from 3 to 8, after one round that finished and one that gave no result.
  describe("a loop resumed after a round that gave no result", () => {
    function resumed(note: string | null) {
      const limits = { rounds: 2, requests: 3 };
      const { start: { id } } = record({ limits }, { note: "one" }, { how: "noResult", requests: 2, note });
      const folder = recordFolder(LOOPS, id);
      addRow(folder, { row: "running again", limits: { ...NONE, rounds: 2, requests: 8 }, time: 0 });
      return { folder, loop: readLoop(folder) as LoopState };
    }

    it.each(["two", null])("goes on, as that round is not used, and hands on that round's note: %s", (note) => {
      const { loop } = resumed(note);
      expect(endsNow(loop, 0)).toBeUndefined();
      expect(handed(loop)).toMatchObject({ limits: { requests: 5 }, note });
    });

    it("names the raised limit when that runs out", () => {
      const { folder } = resumed(null);
      const used = { requests: 5, units: 0, unknown: 0, time: 0, counted: [] };
      addRow(folder, { row: "round", n: 2, id: "last", time: 0 });
      addRow(folder, { row: "totals", id: "last", used, how: "requests", wait: null, note: null, time: 0 });
      const loop = readLoop(folder) as LoopState;
      expect(endsNow(loop, 0)).toEqual({ line: "The request limit ran out: 8 of 8 requests.", how: "requests" });
    });
  });

  describe("whether it goes on", () => {
    const DOLLAR = UNITS_PER_DOLLAR;
    it.each<[string, Given, Ran[], string]>([
      ["the rounds are used up", { limits: { rounds: 2 } }, [{ how: "failed" }, {}], "The loop finished: 2 of 2 rounds."],
      ["the rounds, one more having given no result", { limits: { rounds: 2 } }, [{}, { how: "noResult" }, {}],
        "The loop finished: 2 of 2 rounds."],
      ["the rounds and the requests both", { limits: { rounds: 1, requests: 1 } }, [{}], "The loop finished: 1 of 1 rounds."],
      ["the requests ran out", { limits: { rounds: 3, requests: 2 } }, [{ requests: 2 }], "The request limit ran out: 2 of 2 requests."],
      ["the money", { limits: { cost: 2 * DOLLAR } }, [{ units: 2.5 * DOLLAR }], "The cost limit ran out: $2.50 of $2.00."],
      ["the working time", { limits: { time: 30 * MIN } }, [{ time: 30 * MIN }], "The time limit ran out: 30m of 30m (working time)."],
    ])("is finished when the record says so: %s", (_name, given, rounds, line) => {
      const loop = record(given, ...rounds);
      expect(loop.state).toBe("finished");
      expect(endsNow(loop, loop.used.time)).toEqual({ line, how: "finished" });
      expect(beforeRound(loop, clockOf(loop).clock, PAID)).toEqual({ line, how: "finished" });
    });

    it("names the limit that finished the record though the time has run out since", () => {
      const loop = record({ limits: { time: 60 * MIN, requests: 1 }, counts: "wall" }, {});
      expect(endsNow(loop, 60 * MIN)).toEqual({ line: "The request limit ran out: 1 of 1 requests.", how: "finished" });
    });

    it.each<[string, Given, Ran[], number, string, string]>([
      ["the time, by the clock", { limits: { time: 60 * MIN, rounds: 3 }, counts: "wall" }, [{}], 60 * MIN,
        "The time limit ran out: 1h of 1h (wall-clock time).", "time"],
      ["the time before the others", { limits: { time: 60 * MIN, requests: 1 }, counts: "wall" }, [{ how: "requests" }], 61 * MIN,
        "The time limit ran out: 1h1m of 1h (wall-clock time).", "time"],
      ["the requests", { limits: { requests: 2 } }, [{ requests: 2, how: "requests" }], 0,
        "The request limit ran out: 2 of 2 requests.", "requests"],
      ["the money", { limits: { cost: 2 * DOLLAR } }, [{ units: 2 * DOLLAR, how: "cost" }], 0,
        "The cost limit ran out: $2.00 of $2.00.", "cost"],
      ["the money before a charge that was not reported", { limits: { cost: DOLLAR } }, [{ units: DOLLAR, unknown: 1, how: "cost" }], 0,
        "The cost limit ran out: $1.00 of $1.00.", "cost"],
      ["a charge that was not reported, with the rounds limited too", { limits: { cost: 2 * DOLLAR, rounds: 3 } },
        [{ units: DOLLAR / 2, unknown: 1 }], 0,
        "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.50 of $2.00 confirmed, 1 request unknown. Run again with --max-time or --max-requests as well.",
        "unknown"],
      ["two charges that were not reported", { limits: { cost: 2 * DOLLAR } }, [{ unknown: 1 }, { unknown: 1 }], 0,
        "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.00 of $2.00 confirmed, 2 requests unknown. Run again with --max-time or --max-requests as well.",
        "unknown"],
    ])("stops unfinished: %s", (_name, given, rounds, time, line, how) => {
      const loop = record(given, ...rounds);
      expect(loop.state).toBe("unfinished");
      expect(endsNow(loop, time)).toEqual({ line, how });
      expect(beforeRound(loop, clockOf(loop, time).clock, LOCAL)).toEqual({ line, how }); // before the models are looked at
    });

    it("goes on with a millisecond of its time left, and not with none", () => {
      const loop = record({ limits: { time: 60 * MIN }, counts: "wall" });
      expect(endsNow(loop, 60 * MIN - 1)).toBeUndefined();
      expect(endsNow(loop, 60 * MIN)).toMatchObject({ how: "time" });
    });

    it("stops before a round for a model that costs nothing under the cost limit alone, and is not asked after a count", () => {
      const loop = record({ limits: { cost: 100 } }, { units: 10 });
      expect(beforeRound(loop, clockOf(loop).clock, LOCAL)).toEqual({
        line: "--max-cost alone is no limit for a loop: ollama:x runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.",
        how: "local",
      });
      expect(endsNow(loop, 0)).toBeUndefined();
    });

    it("runs a model that costs nothing when there is a rounds limit too", () => {
      const loop = record({ limits: { cost: 100, rounds: 3 } });
      expect(beforeRound(loop, clockOf(loop).clock, LOCAL)).toHaveProperty("handed");
    });
  });

  it.each<[TotalsRow["how"][], boolean]>([
    [[], false],
    [["finished", "finished"], false],
    [["failed", "finished"], true],
    [["finished", "stuck"], true],
    [["noResult", "stopped", "cost"], false],
  ])("says whether a counted round failed or was stuck: %j", (hows, failed) => {
    expect(anyFailed(record({ limits: { rounds: 9 } }, ...hows.map((how) => ({ how }))).totals)).toBe(failed);
  });
});

// Piece 9: the rounds run as the loop's process runs them, on real records. A round is a stand-in: it writes what a real one
// would into the record it is handed, and says that its process has exited. The clock moves only when a round or a wait does.
describe("a timer loop's rounds", () => {
  const MIN = 60_000;
  const LAUNCHED = 1000 * MIN; // the clock's reading at the launch
  const NONE = { rounds: null, time: null, requests: null, cost: null };
  const PAID = ["openai:a", null, undefined, null];

  type RoundRow = Exclude<Row, StartRow | HandedRow>;
  type Charge = number | "unknown";
  const BEGAN: RoundRow = { row: "began", pid: 1, time: 0 };
  // One settled request for each of these charges.
  const requests = (...charges: Charge[]) =>
    charges.flatMap((charge, i): RoundRow[] => [
      { row: "sent", id: `q${i}`, free: false, time: 0 }, { row: "settled", id: `q${i}`, charges: [charge], time: 0 },
    ]);
  // A whole round, one request of 7 unless given, ended so after 5 minutes of its own time.
  const ran = (how: RoundHow, { charges = [7] as Charge[], time = 5 * MIN, reason = null as string | null } = {}): RoundRow[] =>
    [BEGAN, ...requests(...charges), { row: "round ended", how, reason, time }];
  const GOOD = ran("finished");

  // What one round does. `takes`: how far the clock goes meanwhile; `act`: done with the round's folder once its rows are
  // written; `held`: it exits only when its channel is let go, and then writes these rows.
  interface Step {
    rows?: RoundRow[];
    takes?: number;
    act?: (folder: string) => void;
    held?: RoundRow[];
    message?: string;
    error?: unknown;
  }
  const good: Step = { rows: GOOD };

  interface Given {
    limits?: Partial<LoopLimits>;
    counts?: TimeCounts;
    every?: { shortest: number; longest: number | null };
    owned?: boolean; // a real owner, else the lists `told` and `trail` alone
    on?: string; // a record there already, whose limits and options go before these
    models?: () => (string | null | undefined)[];
    waiting?: () => void; // done as each wait begins
    waited?: () => void; // done as each wait has ended, before the loop hears of it
    hooks?: RecordHooks; // the loop's process's own writes
    ownerHooks?: RecordHooks;
  }
  function timer(given: Given, ...steps: Step[]) {
    const { limits = { rounds: 3 }, counts = "working", every = { shortest: 30 * MIN, longest: null }, hooks } = given;
    const id = given.on ?? `loop-${++made}`;
    const folder = recordFolder(LOOPS, id);
    let time = LAUNCHED;
    const now = () => time;
    const said: string[] = [];
    const events: unknown[] = [];
    const told: string[] = [];
    const trail: string[] = []; // what the loop did, in order
    const handed: HandedRow[] = [];
    const begun: number[] = []; // when each round started, in minutes since the launch
    const chosen: (number | null)[] = []; // the wait asked for each time
    const say = (one: string) => void (said.push(one), trail.push(`say ${one}`));
    const stop = new AbortController();

    const first: StartRow = {
      ...start(id), repeat: { every, typed: [] }, limits: { ...NONE, ...limits }, options: { ...OPTIONS, timeCounts: counts },
    };
    const there = given.on === undefined ? undefined : (readLoop(folder) as LoopState);
    const force = there?.limits ?? first.limits;
    const clock = loopClock({ counts, held: there?.used.time ?? 0, limit: force.time, launched: LAUNCHED, now });
    const o = { time: clock.time, stop: () => stop.abort(), say, hooks: given.ownerHooks };
    let owner: LoopOwner | undefined;
    if (given.owned && there) {
      const own = ownLoop(LOOPS, id, o);
      if (own === "busy") throw new Error("the loop's lock is held");
      own.runningAgain(force);
      owner = own;
    } else if (given.owned) {
      const own = ownNewLoop(LOOPS, first, o);
      own.running();
      owner = own;
    } else if (!there) {
      createRecord(LOOPS, id, first);
      addRow(folder, { row: "running", time: 0 });
    }
    if (owner) locks.push(owner.lock);
    const ledger = owner?.ledger ?? new Ledger({ add: () => {}, time: clock.time, stop: o.stop, limits: () => force });
    ledger.ready();

    const schedule = timerSchedule(every, {
      now,
      setTimer: (fn, ms) => setImmediate(() => {
        time += ms;
        fn();
      }),
      clearTimer: (t) => clearImmediate(t as NodeJS.Immediate),
    });
    const startRound = (at: string): RoundProcess => {
      const step = steps[begun.length];
      if (!step) throw new Error("a round too many was started");
      begun.push((time - LAUNCHED) / MIN);
      handed.push((readRound(at) as RoundState).handed);
      const write = (rows: RoundRow[]) => rows.forEach((row) => addRow(at, row));
      write(step.rows ?? []);
      time += step.takes ?? 5 * MIN;
      const end = { message: step.message === undefined ? undefined : { notWritten: step.message }, error: step.error };
      let exit = () => {};
      const exited = new Promise<typeof end>((resolve) => {
        exit = () => resolve(end);
        if (!step.held) exit();
      });
      step.act?.(at);
      return {
        exited,
        letGo() {
          trail.push("let go");
          setImmediate(() => { // a real round takes a moment to end
            write(step.held ?? []);
            trail.push("exited");
            exit();
          });
        },
      };
    };
    const run = () =>
      runTimer({
        loops: LOOPS, id, clock, ledger, counts, hooks, say, signal: stop.signal, start: startRound,
        schedule: {
          begin: schedule.begin,
          async wait(chose, deadline, signal, tell) {
            chosen.push(chose);
            const wait = schedule.wait(chose, deadline, signal, tell);
            given.waiting?.();
            const how = await wait;
            given.waited?.();
            return how;
          },
        },
        models: given.models ?? (() => PAID),
        emit: (data) => void events.push(data),
        ended: (how) => {
          told.push(how);
          trail.push(`told ${how}`);
          owner?.ended(how);
        },
        keep: () => {
          trail.push("keep");
          owner?.keep();
        },
      });
    const state = () => readLoop(folder) as LoopState;
    const uncountedRows = () => state().uncounted.map((round) => rows(roundFolder(LOOPS, id, round)));
    const minutes = () => (time - LAUNCHED) / MIN; // on the clock, since the launch
    const pass = (ms: number) => void (time += ms); // the clock goes on
    return { id, folder, said, events, told, trail, handed, begun, chosen, stop, ledger, owner, run, state, uncountedRows, minutes, pass };
  }

  const failsOn = (kind: Row["row"], error = "disk full"): RecordHooks => ({
    write(fd, bytes, from, length, at) {
      if (bytes.includes(`{"row":"${kind}"`)) throw new Error(error);
      return writeSync(fd, bytes, from, length, at);
    },
  });
  const damage = (folder: string) => writeFileSync(recordFile(folder), "damaged\n");
  // Every file and folder under this one, links not followed, with what each file holds.
  const tree = (dir: string) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((e) => [path.join(e.parentPath, e.name), e.isFile() ? readFileSync(path.join(e.parentPath, e.name), "utf8") : ""])
      .sort();
  // The line as round `n`'s wait begins, which starts so many minutes after the launch.
  const waits = (n: number, minutes: number) => `Waiting: round ${n} starts at ${when(new Date(LAUNCHED + minutes * MIN).toISOString())}.`;
  // The line as a wait begins that the time limit ends, so many minutes after the launch.
  const limitFirst = (n: number, minutes: number) =>
    `Waiting: the time limit runs out at ${when(new Date(LAUNCHED + minutes * MIN).toISOString())}, before round ${n} would start.`;
  const limit = (kind: LimitKind, used: string, max: string) => `The ${kind === "requests" ? "request" : kind} limit ran out: ${used} of ${max}.`;

  it("timer: ten rounds, each at its time, and no wait after the last", async () => {
    const t = timer({ limits: { rounds: 10 } }, ...Array<Step>(10).fill(good));
    expect(await t.run()).toEqual({ how: "finished", failed: false });
    const lines = Array.from({ length: 10 }, (_, i) => [`Round ${i + 1} of 10: finished.`, waits(i + 2, 30 * (i + 1))]).flat();
    expect(t.said).toEqual([...lines.slice(0, -1), "The loop finished: 10 of 10 rounds."]);
    expect(t.events).toEqual(Array.from({ length: 10 }, (_, i) => ({ round: i + 1, of: 10, ended: "finished" })));
    expect(t.begun).toEqual([0, 30, 60, 90, 120, 150, 180, 210, 240, 270]);
    expect(t.chosen).toHaveLength(9);
    expect(t.state()).toMatchObject({ state: "finished", roundsUsed: 10 });
    expect(t.told).toEqual([]); // the record's rows say it; there is no ending to give the owner
  });

  it("timer: cut right after the last round's totals row, the record reads finished", async () => {
    let totals = 0;
    const written: RecordHooks["written"] = (row) => {
      if (row.row === "totals" && ++totals === 2) throw new Error("cut");
    };
    const t = timer({ limits: { rounds: 2 }, hooks: { written } }, good, good);
    await expect(t.run()).rejects.toThrow("cut");
    expect(t.state().state).toBe("finished");
    expect(t.told).toEqual([]);
    expect(getEventListeners(t.stop.signal, "abort")).toEqual([]);
  });

  it("timer: a failed round and then two good ones finish the loop, marked as failed", async () => {
    const t = timer({}, { rows: ran("failed") }, good, good);
    expect(await t.run()).toEqual({ how: "finished", failed: true });
    expect(t.said[0]).toBe("Round 1 of 3: a request failed.");
    expect(t.events[0]).toEqual({ round: 1, of: 3, ended: "failed" });
    expect(t.state().roundsUsed).toBe(3);
  });

  it("timer: without a rounds limit neither the line nor the event has one", async () => {
    const t = timer({ limits: { requests: 1 } }, good);
    expect(await t.run()).toEqual({ how: "finished", failed: false });
    expect(t.said).toEqual(["Round 1: finished.", limit("requests", "1", "1 requests")]);
    expect(t.events).toEqual([{ round: 1, of: undefined, ended: "finished" }]);
  });

  it("timer: the time limit ends the loop in the wait, at its moment", async () => {
    const t = timer({ limits: { time: 60 * MIN }, counts: "wall", every: { shortest: 40 * MIN, longest: null } }, good, good);
    expect(await t.run()).toEqual({ how: "time", failed: false });
    expect(t.said).toEqual(["Round 1: finished.", waits(2, 40), "Round 2: finished.", limitFirst(3, 60), "The time limit ran out: 1h of 1h (wall-clock time)."]);
    expect(t.begun).toEqual([0, 40]);
    expect(t.handed.map((h) => [h.limits.time, h.deadline])).toEqual([[60 * MIN, LAUNCHED + 60 * MIN], [20 * MIN, LAUNCHED + 60 * MIN]]);
    expect(t.told).toEqual(["time"]);
  });

  it("timer: the same limit running out in a round ends the loop with the round not used, and no line but the round's", async () => {
    const t = timer({ limits: { time: 60 * MIN }, counts: "wall" }, { rows: ran("time"), takes: 60 * MIN });
    expect(await t.run()).toEqual({ how: "time", failed: false });
    expect(t.said).toEqual(["Round 1: stopped by a limit."]);
    expect(t.state()).toMatchObject({ roundsUsed: 0, used: { time: 60 * MIN } });
  });

  const NO_RESULT = noResult(1);
  it.each<[string, Step, LoopHow, string[], string | undefined]>([
    ["a request limit", { rows: ran("requests") }, "requests", ["Round 1 of 3: stopped by a limit."], "limit"],
    ["the cost limit", { rows: ran("cost") }, "cost", ["Round 1 of 3: stopped by a limit."], "limit"],
    ["a charge that was not reported", { rows: ran("unknown") }, "unknown", ["Round 1 of 3: stopped by a limit."], "limit"],
    ["a request that cost nothing", { rows: ran("free") }, "free", [], "limit"],
    ["a model that costs nothing", { rows: ran("local", { charges: [] }) }, "local", [], "limit"],
    ["its own stop, with a request sent", { rows: ran("stopped") }, "stopped", ["Round 1 of 3: stopped."], "stopped"],
    ["no ending, with a request settled", { rows: [BEGAN, ...requests(7)] }, "noResult", [NO_RESULT], "no result"],
    ["nothing written at all", {}, "noResult", [NO_RESULT], "no result"],
    ["no ending, and an error of its process after it began", { rows: [BEGAN, ...requests(7)], error: new Error("late") }, "noResult",
      [NO_RESULT], "no result"],
    ["its loop's process taken as gone", { rows: ran("loopGone") }, "noResult", [NO_RESULT], "no result"],
    ["a row it could not write", { rows: ran("notWritten") }, "notWritten", [], undefined],
    ["a failure message and no ending", { rows: [BEGAN, ...requests(7)], message: "disk full" }, "notWritten", [], undefined],
  ])("timer: a round ending with %s is the last", async (_name, step, how, said, event) => {
    const t = timer({}, step);
    expect(await t.run()).toEqual({ how, failed: false });
    expect([t.said, t.begun, t.chosen, t.told]).toEqual([said, [0], [], [how]]);
    expect(t.events).toEqual(event === undefined ? [] : [{ round: 1, of: 3, ended: event }]);
    const sent = (step.rows ?? []).filter((row) => row.row === "sent").length;
    expect(t.state()).toMatchObject({ uncounted: [], roundsUsed: 0, used: { requests: sent, units: 7 * sent } });
    expect(t.ledger.blocked).toBeUndefined(); // never for a round's own failed record
  });

  it("timer: a round that sent no request ends the loop with W24, naming the loop", async () => {
    const t = timer({}, { rows: ran("finished", { charges: [] }) });
    expect(await t.run()).toEqual({ how: "noRequest", failed: false });
    expect(t.said).toEqual([noRequest(1, t.id)]);
    expect(t.events).toEqual([{ round: 1, of: 3, ended: "no request" }]);
    expect([t.begun, t.told]).toEqual([[0], ["noRequest"]]);
  });

  it("timer: a failure message in round 2 stops the loop before round 3, with nothing said of it", async () => {
    const t = timer({}, good, { rows: [BEGAN], message: "disk full" });
    expect(await t.run()).toEqual({ how: "notWritten", failed: false });
    expect(t.said).toEqual(["Round 1 of 3: finished.", waits(2, 30)]);
    expect(t.events).toHaveLength(1);
  });

  it("timer: a round that could not be started gives the system's error, then W24", async () => {
    const t = timer({}, { error: new Error("spawn EACCES\nx"), takes: 0 });
    expect(await t.run()).toEqual({ how: "noRequest", failed: false });
    expect(t.said).toEqual(["spawn EACCES\u23cex", noRequest(1, t.id)]);
    expect(t.events).toEqual([{ round: 1, of: 3, ended: "no request" }]);
    expect(t.state()).toMatchObject({ uncounted: [], roundsUsed: 0 });
  });

  it("timer: a stuck round's reason is shown escaped", async () => {
    const t = timer({ limits: { rounds: 1 } }, { rows: ran("stuck", { reason: "no\naccess" }) });
    expect(await t.run()).toEqual({ how: "finished", failed: true });
    expect(t.said[0]).toBe("Round 1 of 1: the model reported it was stuck: no\u23ceaccess");
    expect(t.events).toEqual([{ round: 1, of: 1, ended: "stuck" }]);
  });

  it("timer: the models are asked for before each round, and one that costs nothing now stops the loop", async () => {
    let asked = 0;
    const models = () => (++asked === 2 ? ["openai:a", null, "ollama:x", null] : PAID);
    const t = timer({ limits: { cost: 100 }, models }, good);
    expect(await t.run()).toEqual({ how: "local", failed: false });
    expect(t.said).toEqual(["Round 1: finished.", waits(2, 30), costAlone("--max-cost", "ollama:x")]);
    expect([t.begun, t.chosen.length, asked, t.told]).toEqual([[0], 1, 2, ["local"]]);
  });

  it("timer: the wait and note a round's model chose go to the next, the wait counted from that round's start", async () => {
    const chose = { row: "wait", wait: 45 * MIN, note: "look again", time: 0 } as const;
    const every = { shortest: 10 * MIN, longest: 120 * MIN };
    const t = timer({ every }, { rows: [BEGAN, chose, ...GOOD.slice(1)] }, good, good);
    await t.run();
    expect(t.begun).toEqual([0, 45, 165]);
    expect(t.chosen).toEqual([45 * MIN, null]);
    expect(t.handed.map((h) => h.note)).toEqual([null, "look again", null]);
  });

  it("timer: each wait is said with the start it ends at, chosen or the longest, and none for a round that is due", async () => {
    const chose = (wait: number): RoundRow => ({ row: "wait", wait: wait * MIN, note: null, time: 0 });
    const every = { shortest: 10 * MIN, longest: 120 * MIN };
    const t = timer({ limits: { rounds: 4 }, every },
      { rows: [BEGAN, chose(45), ...GOOD.slice(1)] }, good, { rows: [BEGAN, chose(10), ...GOOD.slice(1)], takes: 25 * MIN }, good);
    await t.run();
    expect(t.begun).toEqual([0, 45, 165, 190]);
    expect(t.said).toEqual([
      "Round 1 of 4: finished.", waits(2, 45), "Round 2 of 4: finished.", waits(3, 165),
      "Round 3 of 4: finished.", "Round 4 of 4: finished.", "The loop finished: 4 of 4 rounds.",
    ]);
  });

  it("timer: the wait is said after a failed and a stuck round too, and in a loop resumed", async () => {
    const before = timer({ limits: { rounds: 1 } }, good);
    await before.run();
    addRow(before.folder, { row: "running again", limits: { ...NONE, rounds: 4 }, time: 5 * MIN });
    const t = timer({ on: before.id }, { rows: ran("failed") }, { rows: ran("stuck", { reason: "x" }) }, good);
    await t.run();
    expect(t.said).toEqual([
      "Round 2 of 4: a request failed.", waits(3, 30), "Round 3 of 4: the model reported it was stuck: x", waits(4, 60),
      "Round 4 of 4: finished.", "The loop finished: 4 of 4 rounds.",
    ]);
  });

  it.each([[45, limitFirst(2, 40)], [40, limitFirst(2, 40)], [39, waits(2, 39)]])(
    "timer: a wait of %i minutes the model chose, with a time limit of 40", async (wait, line) => {
      const rows: RoundRow[] = [BEGAN, { row: "wait", wait: wait * MIN, note: null, time: 0 }, ...GOOD.slice(1)];
      const t = timer({ limits: { time: 40 * MIN }, counts: "wall", every: { shortest: 10 * MIN, longest: 120 * MIN } }, { rows }, { rows: ran("time"), takes: MIN });
      expect((await t.run()).how).toBe("time");
      expect(t.said.slice(0, 2)).toEqual(["Round 1: finished.", line]);
      expect(t.begun).toHaveLength(wait < 40 ? 2 : 1);
    },
  );

  it("timer: in a loop resumed, the time limit said is what its time used has left", async () => {
    const before = timer({ limits: { rounds: 1, time: 60 * MIN }, counts: "wall" }, good);
    await before.run();
    addRow(before.folder, { row: "running again", limits: { ...NONE, rounds: 9, time: 60 * MIN }, time: 5 * MIN });
    const t = timer({ on: before.id, counts: "wall" }, good, good);
    expect(await t.run()).toEqual({ how: "time", failed: false });
    expect(t.said).toEqual([
      "Round 2 of 9: finished.", waits(3, 30), "Round 3 of 9: finished.", limitFirst(4, 55),
      "The time limit ran out: 1h of 1h (wall-clock time).",
    ]);
  });

  it("timer: a wait too long for a date to be written is not said", async () => {
    const every = { shortest: parseTime("2400000000h", "--every"), longest: null };
    const t = timer({ every, waiting: () => t.stop.abort() }, good);
    expect(await t.run()).toEqual({ how: "stopped", failed: false });
    expect(t.said).toEqual(["Round 1 of 3: finished."]);
  });

  it("timer: in working time each totals row has the sum of the rounds' own times, whatever the clock says", async () => {
    const own = [2, 3, 4].map((n) => ({ rows: ran("finished", { time: n * MIN }), takes: 20 * MIN }));
    const t = timer({ limits: { rounds: 3, time: 60 * MIN } }, ...own);
    await t.run();
    expect(t.state().totals.map((row) => row.time / MIN)).toEqual([2, 5, 9]);
    expect(t.handed.map((h) => [h.limits.time! / MIN, h.deadline])).toEqual([[60, null], [58, null], [55, null]]);
  });

  it("timer: in real clock time each totals row has the time since the launch", async () => {
    const t = timer({ limits: { rounds: 2 }, counts: "wall" }, good, good);
    await t.run();
    expect(t.state().totals.map((row) => row.time / MIN)).toEqual([5, 35]);
  });

  it("timer: that time is read once the round's lock is held, so the wait for it is in it", async () => {
    const act = (folder: string) => {
      const lock = makeAndTake(roundLockFolder(LOOPS, t.id, path.basename(folder)));
      if (lock === "busy") throw new Error("the lock is held");
      locks.push(lock);
      setImmediate(() => { // by then the lock is waited for
        t.pass(3 * MIN);
        lock.release();
      });
    };
    const t = timer({ limits: { rounds: 1 }, counts: "wall" }, { ...good, act });
    expect(await t.run()).toEqual({ how: "finished", failed: false });
    expect(t.state().totals.map((row) => row.time / MIN)).toEqual([8]);
  });

  it("timer: a loop resumed with a raised rounds limit names that one", async () => {
    const before = timer({ limits: { rounds: 1 } }, good);
    await before.run();
    addRow(before.folder, { row: "running again", limits: { ...NONE, rounds: 2 }, time: 5 * MIN });
    const t = timer({ on: before.id }, good);
    expect(await t.run()).toEqual({ how: "finished", failed: false });
    expect(t.said).toEqual(["Round 2 of 2: finished.", "The loop finished: 2 of 2 rounds."]);
    expect(t.events).toEqual([{ round: 2, of: 2, ended: "finished" }]);
  });

  it("timer: started with a round left behind, counts it before the first hand-over, and runs its number again", async () => {
    const before = timer({ limits: { rounds: 2, requests: 5, time: 60 * MIN } });
    const left = makeRound(LOOPS, before.id, { n: 1, time: 0 }, HANDED);
    for (const row of [BEGAN, ...requests(7, 7)]) addRow(roundFolder(LOOPS, before.id, left), row);
    addRow(roundFolder(LOOPS, before.id, left), { row: "aside", id: "k", task: "t", cap: 1, time: 10 * MIN });
    const t = timer({ on: before.id }, good, good);
    expect(await t.run()).toEqual({ how: "finished", failed: false });
    expect(t.handed[0]!.limits).toEqual({ time: 50 * MIN, requests: 3, cost: null });
    expect(t.said).toEqual(["Round 1 of 2: finished.", waits(2, 30), "Round 2 of 2: finished.", "The loop finished: 2 of 2 rounds."]);
    expect(t.state().totals.map((row) => row.how)).toEqual(["noResult", "finished", "finished"]);
  });

  it("timer: nothing left after a round left behind is counted: no round is made", async () => {
    const before = timer({ limits: { requests: 2 } });
    const left = makeRound(LOOPS, before.id, { n: 1, time: 0 }, HANDED);
    for (const row of [BEGAN, ...requests(7, 7)]) addRow(roundFolder(LOOPS, before.id, left), row);
    const t = timer({ on: before.id });
    expect(await t.run()).toEqual({ how: "requests", failed: false });
    expect([t.said, t.begun, t.told]).toEqual([[limit("requests", "2", "2 requests")], [], ["requests"]]);
  });

  it.each<[string, Given, Step, string, string, boolean]>([
    ["one round allowed", { limits: { rounds: 1 } }, good, "finished", "The loop finished: 1 of 1 rounds.", false],
    ["the last request used", { limits: { requests: 1, rounds: 9 } }, good, "finished", limit("requests", "1", "1 requests"), false],
    ["a failed last round", { limits: { rounds: 1 } }, { rows: ran("failed") }, "finished",
      "The loop finished: 1 of 1 rounds.", true],
    ["a stuck last round", { limits: { rounds: 1 } }, { rows: ran("stuck", { reason: "x" }) }, "finished",
      "The loop finished: 1 of 1 rounds.", true],
    ["the working time used up", { limits: { time: 5 * MIN } }, good, "finished",
      "The time limit ran out: 5m of 5m (working time).", false],
    ["the time by the clock used up", { limits: { time: 5 * MIN }, counts: "wall" }, good, "finished",
      "The time limit ran out: 5m of 5m (wall-clock time).", false],
    ["a charge that was not reported", { limits: { cost: UNITS_PER_DOLLAR, rounds: 9 } },
      { rows: ran("finished", { charges: ["unknown"] }) }, "unknown",
      "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.00 of $1.00 confirmed, 1 request unknown. Run again with --max-time or --max-requests as well.", false],
  ])("timer: no wait after the last round, a day being the interval: %s", async (_name, given, step, how, last, failed) => {
    const t = timer({ ...given, every: { shortest: 1440 * MIN, longest: null } }, step);
    expect(await t.run()).toEqual({ how, failed });
    expect(t.said).toHaveLength(2);
    expect(t.said[1]).toBe(last);
    expect([t.begun, t.chosen]).toEqual([[0], []]);
  });

  describe("a write of the loop's own that fails", () => {
    it.each<[Row["row"], number, string[][]]>([
      ["round", 0, []],
      ["handed", 0, []],
      ["closed", 1, [["handed", "began", "sent", "settled", "round ended"]]],
      ["totals", 1, [["handed", "began", "sent", "settled", "round ended", "closed"]]],
    ])("timer: its %s row: W21, the loop not stopped by the user, nothing removed", async (kind, started, left) => {
      const t = timer({ hooks: failsOn(kind) }, good);
      expect(await t.run()).toEqual({ how: "notWritten", failed: false });
      expect(t.said).toEqual([recordNotWritten("disk full")]);
      expect(t.events).toEqual([]);
      expect(t.begun).toHaveLength(started);
      expect(new Set(t.told)).toEqual(new Set(["notWritten"]));
      expect(t.ledger.blocked).toBe("notWritten");
      if (kind === "handed") expect(t.state().uncounted).toHaveLength(1);
      else expect(t.uncountedRows()).toEqual(left);
      expect(t.state().used).toMatchObject({ requests: 0, time: 0 });
    });

    it("timer: the row of a round left behind: W21, and no round is made", async () => {
      const before = timer({});
      makeRound(LOOPS, before.id, { n: 1, time: 0 }, HANDED);
      const t = timer({ on: before.id, hooks: failsOn("totals") });
      expect(await t.run()).toEqual({ how: "notWritten", failed: false });
      expect([t.said, t.begun, t.ledger.blocked]).toEqual([[recordNotWritten("disk full")], [], "notWritten"]);
    });

    it("timer: W21 is said once, with the first error, though the owner's last row then fails with another", async () => {
      const printed: string[] = [];
      const lines = loopLines((one) => void printed.push(one));
      const t = timer({ owned: true, hooks: failsOn("totals", "first error"), ownerHooks: failsOn("ended", "second error") }, good);
      const { how, failed } = await t.run();
      const exitCode = process.exitCode;
      onTestFinished(() => void (process.exitCode = exitCode)); // the owner sets one
      for (const one of t.said.splice(0)) lines.say(one);
      const owner = {
        ended: t.owner!.ended,
        finish() {
          const end = t.owner!.finish();
          for (const one of t.said.splice(0)) lines.say(one); // the owner's `say` goes through the same lines
          return end;
        },
      };
      const code = loopEnd({
        candidate: how, pressed: false, ledger: t.ledger, limit: undefined, owner, id: t.id, lines, timer: { failed }, emit: () => {},
      });
      expect(code).toBe(1);
      expect(printed).toEqual([recordNotWritten("first error"), notFinished(t.id)]);
    });
  });

  describe("the user's stop", () => {
    // The channel is let go, the exit waited for, the round counted, and only then is the loop over.
    const inARound = (...held: RoundRow[]): Step => ({ held, act: () => setImmediate(() => stopping.abort()) });
    let stopping: AbortController;

    it.each<[string, RoundRow[], string[], string]>([
      ["stopped", ran("stopped"), ["Round 1 of 3: stopped."], "stopped"],
      ["with no request sent", ran("stopped", { charges: [] }), ["Round 1 of 3: stopped."], "stopped"],
      ["as its loop having gone", ran("loopGone"), ["Round 1 of 3: stopped."], "stopped"],
      ["without a result", [BEGAN, ...requests(7)], ["Round 1 of 3: stopped."], "stopped"],
      ["finished all the same", GOOD, ["Round 1 of 3: finished."], "finished"],
    ])("timer: in a round, which then ends %s: it is counted, and the loop is stopped", async (_name, held, said, event) => {
      const t = timer({}, inARound(...held));
      stopping = t.stop;
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect(t.trail.slice(0, 3)).toEqual(["told stopped", "let go", "exited"]);
      expect(t.said).toEqual(said);
      expect(t.events).toEqual([{ round: 1, of: 3, ended: event }]);
      expect(t.begun).toEqual([0]);
      const sent = held.filter((row) => row.row === "sent").length;
      expect(t.state()).toMatchObject({ uncounted: [], used: { requests: sent } });
      expect(t.told.at(-1)).toBe("stopped");
    });

    it("timer: in the last round, which finishes: only its own line, and stopped", async () => {
      const t = timer({ limits: { rounds: 1 } }, inARound(...GOOD));
      stopping = t.stop;
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect(t.said).toEqual(["Round 1 of 1: finished."]);
    });

    it("timer: in a round whose totals row then fails: W21, and stopped", async () => {
      const t = timer({ hooks: failsOn("totals") }, inARound(...GOOD));
      stopping = t.stop;
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect([t.said, t.told.at(-1)]).toEqual([[recordNotWritten("disk full")], "stopped"]);
    });

    it("timer: in a round that says its record could not be written: nothing more said of it, and stopped", async () => {
      const t = timer({}, { ...inARound(BEGAN, ...requests(7)), message: "disk full" });
      stopping = t.stop;
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect([t.said, t.events]).toEqual([[], []]);
      expect(t.state().totals.map((row) => row.how)).toEqual(["notWritten"]);
    });

    it.each(["round", "loop"])("timer: in a round, the %s's record then damaged: it is kept, W79 said, and stopped", async (whose) => {
      let damaged = "";
      const act = (folder: string) =>
        void setImmediate(() => {
          t.stop.abort();
          damaged = whose === "round" ? folder : t.folder;
          damage(damaged);
        });
      const t = timer({ owned: true }, { rows: GOOD, held: [], act });
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      const line79 = recordNotRead(t.id, `${recordFile(damaged)}, line 1: not a row of this record`);
      expect(t.trail.slice(-3)).toEqual(["keep", `say ${line79}`, "told stopped"]);
      const after = tree(t.folder);
      expect(after).toContainEqual([recordFile(damaged), "damaged\n"]);
      expect(t.owner!.finish()).toBe("unfinished");
      expect(tree(t.folder)).toEqual(after);
      expect([t.said, t.events]).toEqual([[line79], []]);
    });

    it("timer: in the wait: the owner is told at once, and no round follows", async () => {
      const during: string[][] = [];
      const t = timer({
        waiting: () => {
          t.stop.abort();
          during.push([...t.told]);
        },
      }, good);
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect(during).toEqual([["stopped"]]);
      expect([t.said, t.begun]).toEqual([["Round 1 of 3: finished.", waits(2, 30)], [0]]);
      expect(t.minutes()).toBe(5); // the wait was not sat out
    });

    it("timer: just after the wait ended for the next round: no round follows", async () => {
      const t = timer({ waited: () => t.stop.abort() }, good);
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect(t.begun).toEqual([0]);
      expect(t.state().uncounted).toEqual([]);
    });

    it("timer: before the first round: nothing is made, and a round left behind is left for the next process", async () => {
      const before = timer({});
      makeRound(LOOPS, before.id, { n: 1, time: 0 }, HANDED);
      const t = timer({ on: before.id });
      t.stop.abort();
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect([t.said, t.told, rows(t.folder)]).toEqual([[], ["stopped"], ["start", "running", "round"]]);
      expect(t.uncountedRows()).toEqual([["handed"]]);
    });

    it("timer: while a round left behind still holds its lock: stopped at once, that round left for the next process", async () => {
      const before = timer({});
      const left = makeRound(LOOPS, before.id, { n: 1, time: 0 }, HANDED);
      const lock = makeAndTake(roundLockFolder(LOOPS, before.id, left));
      if (lock === "busy") throw new Error("the lock is held");
      locks.push(lock);
      const t = timer({ on: before.id });
      setImmediate(() => t.stop.abort());
      expect(await t.run()).toEqual({ how: "stopped", failed: false });
      expect([t.said, t.begun, t.state().uncounted]).toEqual([[], [], [left]]);
    });
  });

  describe("a record that cannot be read", () => {
    it("timer: a round's: the owner keeps the record before W79 is said, and nothing is removed", async () => {
      const t = timer({}, { rows: GOOD, act: damage });
      expect(await t.run()).toEqual({ how: "notRead", failed: false });
      const [round] = t.state().uncounted;
      const file = recordFile(roundFolder(LOOPS, t.id, round!));
      const line79 = recordNotRead(t.id, `${file}, line 1: not a row of this record`);
      expect(t.trail).toEqual(["keep", `say ${line79}`, "told notRead"]);
      expect(readFileSync(file, "utf8")).toBe("damaged\n");
      expect([t.events, t.begun]).toEqual([[], [0]]);
    });

    it.each<[string, (folder: string) => Given, number]>([
      ["in a round", () => ({}), 1],
      ["in the wait", (folder) => ({ waited: () => damage(folder) }), 1],
    ])("timer: the loop's own, damaged %s: the same", async (when, given, started) => {
      const folder = recordFolder(LOOPS, `loop-${made + 1}`); // the next one's
      const t = timer(given(folder), { rows: GOOD, act: when === "in a round" ? () => damage(folder) : undefined });
      expect(t.folder).toBe(folder);
      expect(await t.run()).toEqual({ how: "notRead", failed: false });
      expect(t.trail.slice(-3)).toEqual(
        ["keep", `say ${recordNotRead(t.id, `${recordFile(folder)}, line 1: not a row of this record`)}`, "told notRead"],
      );
      expect(readFileSync(recordFile(folder), "utf8")).toBe("damaged\n");
      expect([t.begun.length, t.events.length]).toEqual([started, when === "in a round" ? 0 : 1]);
    });
  });

  describe("with the loop's real owner", () => {
    // The loop stops for its record at this path, and after the owner's end everything in its folder is as it was.
    async function kept(t: ReturnType<typeof timer>, fault: string) {
      const before = tree(t.folder);
      expect(await t.run()).toEqual({ how: "notRead", failed: false });
      expect(t.owner!.finish()).toBe("unfinished");
      expect(t.said).toEqual([recordNotRead(t.id, fault)]);
      expect(tree(t.folder)).toEqual(before);
    }

    it("timer: a round's folder nobody named, beside a record that reads finished, is kept with it", async () => {
      const t = timer({ owned: true, limits: { rounds: 1 } });
      addRow(t.folder, { row: "round", n: 1, id: "r1", time: 0 });
      const used = { requests: 1, units: 7, unknown: 0, time: 0, counted: [] };
      addRow(t.folder, { row: "totals", id: "r1", used, how: "finished", wait: null, note: null, time: 0 });
      expect(t.state().state).toBe("finished");
      const stray = roundFolder(LOOPS, t.id, "stray");
      mkdirSync(stray, { recursive: true });
      writeFileSync(path.join(stray, "mine.txt"), "mine");
      await kept(t, `${stray} is not a round of this loop`);
    });

    it.each(["a named round", "rounds"])("timer: a link in place of %s is kept, and not followed", async (which) => {
      const t = timer({ owned: true });
      addRow(t.folder, { row: "round", n: 1, id: "r1", time: 0 });
      const out = tempDir("tachi-timerloop-out-");
      writeFileSync(path.join(out, "mine.txt"), "mine");
      const at = which === "rounds" ? path.join(t.folder, "rounds") : roundFolder(LOOPS, t.id, "r1");
      mkdirSync(path.dirname(at), { recursive: true });
      symlinkSync(out, at, "junction");
      onTestFinished(() => unlinkSync(at));
      await kept(t, `${at} is a link`);
      expect(readFileSync(path.join(out, "mine.txt"), "utf8")).toBe("mine");
    });

    it("timer: the time limit ran out in the wait: the owner writes the time, and the loop is finished and gone", async () => {
      const written: Row[] = [];
      const t = timer({
        owned: true, limits: { time: 20 * MIN }, counts: "wall", ownerHooks: { written: (row) => void written.push(row) },
      }, good);
      expect(await t.run()).toEqual({ how: "time", failed: false });
      expect(t.owner!.finish()).toBe("finished");
      expect(written.at(-1)).toEqual({ row: "time", time: 20 * MIN });
      expect(existsSync(t.folder)).toBe(false);
      expect(t.said).toEqual(["Round 1: finished.", limitFirst(2, 20), "The time limit ran out: 20m of 20m (wall-clock time)."]);
    });

    it("timer: a round whose totals row failed is in the totals once after the loop is started again", async () => {
      const t = timer({ owned: true, limits: { rounds: 2, requests: 9 }, hooks: failsOn("totals") }, good);
      expect((await t.run()).how).toBe("notWritten");
      expect(t.owner!.finish()).toBe("unfinished");
      t.owner!.lock.release();
      expect(t.state().used).toMatchObject({ requests: 0, time: 0 });
      const again = timer({ owned: true, on: t.id }, good);
      expect((await again.run()).how).toBe("finished");
      expect(again.begun).toHaveLength(1);
      expect(again.handed[0]!.limits.requests).toBe(8);
      expect(again.state()).toMatchObject({ roundsUsed: 2, used: { requests: 2, units: 14, time: 10 * MIN } });
      expect(again.state().totals).toHaveLength(2);
      expect(again.owner!.finish()).toBe("finished");
    });
  });
});
