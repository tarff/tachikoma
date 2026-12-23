import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type TimeCounts, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { parseTime } from "../../src/core/budgetText.js";
import { makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import { ownNewLoop } from "../../src/core/loopOwner.js";
import {
  addRow, createRecord, type HandedRow, type LoopLimits, type LoopOptions, type LoopState, readLoop, readRound, recordFile,
  type RecordHooks, type RoundHow, type Row, type SafetyOptions, type StartRow, type TotalsRow,
} from "../../src/core/loopRecord.js";
import {
  anyFailed, beforeRound, type Closed, closeRound, countLeft, countRound, type Counted, endsNow, loopClock, makeRound,
  timerSchedule, type Waited,
} from "../../src/core/timerLoop.js";
import { errorText } from "../../src/core/types.js";
import { system32 } from "../../src/exec/env.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { fileTempDir, tempDir } from "../helpers.js";

// Release 13a plan, part 2a, pieces 3 to 6 and 8 (R3, C2 and C3). Every limit, time and charge below is a test fixture, not a
// product setting.

const CHILD = path.resolve("tests/core/loopOwner-child.ts");

const OPTIONS: LoopOptions = {
  lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
  network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
  timeCounts: "working",
};
const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
const HANDED: Omit<HandedRow, "row" | "id"> = {
  prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: 100 }, deadline: null, note: null,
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
        prompt: "look", range: null, rounds: true, limits: { time: 60 * MIN, requests: 5, cost: 100 }, deadline: null, note: null,
        options,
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

    it("hands the second round what the first left, and nothing used", () => {
      const loop = record({ limits: { time: 60 * MIN, requests: 5, cost: 100 } }, { requests: 2, units: 30, time: 20 * MIN });
      const got = handed(loop);
      expect(got.limits).toEqual({ time: 40 * MIN, requests: 3, cost: 70 });
      expect(got.rounds).toBe(false);
      expect(Object.keys(got).sort()).toEqual(["deadline", "limits", "note", "options", "prompt", "range", "rounds"]);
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
