import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, type LimitKind } from "../../src/core/budget.js";
import { type BlockedFor, Ledger, LedgerBlocked } from "../../src/core/loopLedger.js";
import { recordFolder } from "../../src/core/loopLock.js";
import { addRow, createRecord, readLoop, recordFile, type StartRow } from "../../src/core/loopRecord.js";
import { runCheck } from "../../src/core/untilLoop.js";
import { type ExecResult, MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { fileTempDir } from "../helpers.js";

// Release 13a plan, step 10: the user's check, on real records and with the real budget and ledger; the executor is
// scripted, so no command runs. Every limit, count and time below is a test fixture, not a product setting.
const START: Omit<StartRow, "id"> = {
  row: "start",
  name: null,
  prompt: "fix the tests",
  repeat: { until: "npm test" },
  limits: { rounds: 5, time: null, requests: null, cost: null },
  options: {
    lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
    network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
    timeCounts: "working",
  },
};
const LOOPS = fileTempDir("tachi-check-");
let made = 0;
const ended = (r: Partial<ExecResult>): ExecResult => ({ code: 0, signal: null, stdout: "", stderr: "", ...r });

// A loop in round 1, its record on disk, and one check of it, started by run(). `clock` is the budget's; tick() moves it
// on and fires the budget's timer when it is due. The check's command stays open until end() or fail(); an abort leaves
// it open too, as a box's kill takes a while, unless `killed` gives what it then rejects with, at once. `fail`: the kinds
// of row whose write fails.
function loop(o: { limits?: Partial<Record<LimitKind, number>>; killed?: Error } = {}) {
  const id = `loop-${++made}`;
  const folder = recordFolder(LOOPS, id);
  createRecord(LOOPS, id, { ...START, id });
  addRow(folder, { row: "running", time: 0 });
  addRow(folder, { row: "round", n: 1, id: null, time: 0 });
  const clock = { now: 0 };
  let timer: { fn: () => void; at: number } | undefined;
  const budget = new Budget({
    limits: o.limits ?? {},
    now: () => clock.now,
    setTimer: (fn, ms) => (timer = { fn, at: clock.now + ms }),
    clearTimer: () => (timer = undefined),
  });
  const hits: string[] = [];
  budget.onHit((reason) => hits.push(reason));
  const stops: BlockedFor[] = [];
  const fail = new Set<string>();
  const add = (row: Parameters<typeof addRow>[1]) => {
    if (fail.has(row.row)) throw new Error("disk full");
    addRow(folder, row);
  };
  const stop = new AbortController();
  const ledger = new Ledger({
    add,
    time: () => budget.snapshot().time.used,
    stop: (reason) => (stops.push(reason), stop.abort()),
    limits: () => ({ rounds: 5, ...o.limits }),
  });
  ledger.ready();
  const execs: { command: string; cwd: string; signal: AbortSignal | undefined; end: (r: ExecResult) => void; fail: (e: Error) => void }[] = [];
  const executor = {
    exec: (command: string, cwd: string, signal?: AbortSignal) =>
      new Promise<ExecResult>((end, reject) => {
        execs.push({ command, cwd, signal, end, fail: reject });
        const { killed } = o;
        if (killed) signal?.addEventListener("abort", () => reject(killed));
      }),
    start: () => {
      throw new Error("the check goes through exec alone");
    },
  };
  const run = (command = "npm test") => runCheck({ executor, cwd: "/project", command, budget, ledger, add, signal: stop.signal });
  const tick = (ms: number) => {
    clock.now += ms;
    if (timer && clock.now >= timer.at) {
      const { fn } = timer;
      timer = undefined;
      fn();
    }
  };
  const rows = () => readFileSync(recordFile(folder), "utf8").split("\n").slice(3, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
  const state = () => {
    const got = readLoop(folder);
    if (got === "missing") throw new Error("the record is missing");
    return got;
  };
  return { clock, budget, ledger, stop, stops, hits, fail, execs, run, tick, rows, state };
}

const CANCELLED = new Error("Cancelled"); // what both executors reject with once a stop has worked

describe("the user's check: how it ends", () => {
  it("passes with exit code 0, and the record then reads as finished", async () => {
    const l = loop();
    const check = l.run();
    l.execs[0]!.end(ended({ stdout: "all good" }));
    expect(await check).toEqual({ check: "passed", output: "all good" });
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 0 }]);
    expect(l.state().state).toBe("finished");
  });

  it("gives a failed one's exit code and output, the error output first and on lines of its own", async () => {
    for (const stderr of ["2 failed", "2 failed\n"]) {
      const l = loop();
      const check = l.run();
      l.execs[0]!.end(ended({ code: 2, stdout: "1 passed\n", stderr }));
      expect(await check).toEqual({ check: { code: 2 }, output: "2 failed\n1 passed\n" });
      expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { code: 2 }, time: 0 });
      expect(l.state()).toMatchObject({ state: "unfinished", roundsUsed: 1 });
    }
  });

  it("cuts a long output as a shell command's is", async () => {
    const l = loop();
    const check = l.run();
    l.execs[0]!.end(ended({ code: 1, stdout: "x".repeat(MAX_TOOL_OUTPUT + 7) }));
    expect(await check).toEqual({ check: { code: 1 }, output: `${"x".repeat(MAX_TOOL_OUTPUT)}\n[cut: 7 more characters]` });
  });

  it("does not pass when a signal ended it, whatever the code", async () => {
    for (const code of [null, 0]) {
      const l = loop();
      const check = l.run();
      l.execs[0]!.end(ended({ code, signal: "SIGTERM" }));
      expect(await check).toEqual({ check: { signal: "SIGTERM" }, output: "" });
      expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { signal: "SIGTERM" }, time: 0 });
      expect(l.state().state).toBe("unfinished");
    }
  });

  it("does not pass with neither an exit code nor a signal: it counts as failed to run, and the round is not used", async () => {
    const l = loop();
    const check = l.run();
    l.execs[0]!.end(ended({ code: null }));
    expect(await check).toEqual({ interrupted: "failed" });
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check interrupted", how: "failed", time: 0 }]);
    expect(l.state()).toMatchObject({ state: "unfinished", roundsUsed: 0 });
  });

  it("lets an executor's own error out, after its closing row", async () => {
    const l = loop();
    const check = l.run();
    l.execs[0]!.fail(new Error("the box is gone"));
    await expect(check).rejects.toThrow("the box is gone");
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check interrupted", how: "failed", time: 0 }]);
    expect(l.ledger.blocked).toBeUndefined();
  });
});

describe("the user's check: how it is run", () => {
  it("gives the executor the command exactly as typed, in the folder given, once", async () => {
    const l = loop();
    const command = '  npm test -- --grep "a  b" && echo `x` $Y; \n';
    const check = l.run(command);
    l.execs[0]!.end(ended({}));
    await check;
    expect(l.execs.map(({ command, cwd }) => ({ command, cwd }))).toEqual([{ command, cwd: "/project" }]);
  });

  it("has no timer of its own: a check that hangs goes on until something else stops it", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const l = loop({ killed: CANCELLED });
    const check = l.run();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000);
    expect(l.execs[0]!.signal!.aborted).toBe(false);
    l.stop.abort();
    expect(await check).toEqual({ interrupted: "stopped" });
  });

  it("counts its time as working time, once, and leaves neither it nor a listener on the budget behind", async () => {
    const l = loop();
    const check = l.run();
    l.tick(400);
    expect(l.budget.clockRunning).toBe(true);
    l.execs[0]!.end(ended({ code: 1 }));
    await check;
    expect(l.rows().map((r) => r.time)).toEqual([0, 400]);
    expect(l.budget.clockRunning).toBe(false);
    expect(getEventListeners(l.budget.signal, "abort")).toEqual([]);
    l.tick(1000);
    expect(l.budget.snapshot().time.used).toBe(400);
  });
});

describe("the user's check: the limits", () => {
  it("runs when the last allowed request has been used", async () => {
    const l = loop({ limits: { requests: 1 } });
    l.budget.takeRequest();
    const check = l.run();
    l.execs[0]!.end(ended({}));
    expect(await check).toMatchObject({ check: "passed" });
  });

  it("is not started once the time or the cost limit has run out, or on the unknown-charge rule, and names it", async () => {
    const time = loop({ limits: { time: 100 } });
    const working = time.budget.work();
    time.tick(100);
    working();
    const cost = loop({ limits: { cost: 100, requests: 1 } });
    cost.budget.takeRequest();
    cost.budget.settle({ units: 100 });
    const unknown = loop({ limits: { cost: 100 } });
    unknown.budget.settle("unknown");
    for (const [how, l] of Object.entries({ time, cost, unknown })) {
      expect(await l.run()).toEqual({ interrupted: how });
      expect(l.execs).toEqual([]);
      expect(l.rows()).toEqual([{ row: "check interrupted", how, time: l.budget.snapshot().time.used }]);
      expect(l.state().roundsUsed).toBe(0);
      expect(l.hits).toEqual([how]); // its line is said once
    }
  });

  it("is cut short when the time runs out, its row holding the time at that moment", async () => {
    const l = loop({ limits: { time: 100 }, killed: CANCELLED });
    const check = l.run();
    l.tick(100);
    expect(l.execs[0]!.signal!.aborted).toBe(true);
    expect(await check).toEqual({ interrupted: "time" });
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check interrupted", how: "time", time: 100 }]);
    expect(l.budget.clockRunning).toBe(false);
  });

  it("names the limit that stopped it, not a request limit that ran out before", async () => {
    const l = loop({ limits: { requests: 1, cost: 100 }, killed: CANCELLED });
    l.budget.takeRequest();
    expect(() => l.budget.takeRequest()).toThrow(); // the budget names the requests from here on
    const check = l.run();
    l.budget.settle({ units: 100 }); // a background subagent's request
    expect(await check).toEqual({ interrupted: "cost" });
  });

  it("names the limit that stopped it, though another runs out, or it is raised, before the command is gone", async () => {
    const l = loop({ limits: { requests: 1, time: 100, cost: 100 } });
    l.budget.takeRequest();
    expect(() => l.budget.takeRequest()).toThrow();
    const check = l.run();
    l.budget.settle({ units: 100 });
    l.tick(100);
    l.execs[0]!.fail(CANCELLED);
    expect(await check).toEqual({ interrupted: "cost" });
    expect(l.rows().at(-1)).toEqual({ row: "check interrupted", how: "cost", time: 100 });

    const raised = loop({ limits: { cost: 100 } });
    const again = raised.run();
    raised.budget.settle({ units: 100 });
    raised.budget.set("cost", 500);
    raised.execs[0]!.fail(CANCELLED);
    expect(await again).toEqual({ interrupted: "cost" });

    const late = loop({ limits: { time: 100, cost: 100 }, killed: CANCELLED });
    late.budget.addStopper(() => (late.clock.now = 100)); // the time runs out while the cost's stop is carried out
    const last = late.run();
    late.budget.settle({ units: 100 });
    expect(await last).toEqual({ interrupted: "cost" });
  });
});

describe("the user's check: the caller's stop", () => {
  it("cuts it short as stopped, its row holding the time at that moment", async () => {
    const l = loop({ limits: { time: 100 }, killed: CANCELLED });
    const check = l.run();
    l.tick(60);
    l.stop.abort();
    expect(await check).toEqual({ interrupted: "stopped" });
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check interrupted", how: "stopped", time: 60 }]);
    expect(l.budget.clockRunning).toBe(false);
    expect(l.hits).toEqual([]);
  });

  it("is stopped, whichever came first, when a limit runs out too", async () => {
    for (const stopFirst of [true, false]) {
      const l = loop({ limits: { time: 100 } });
      const check = l.run();
      if (stopFirst) l.stop.abort();
      l.tick(100);
      l.stop.abort();
      l.execs[0]!.fail(CANCELLED);
      expect(await check).toEqual({ interrupted: "stopped" });
    }
  });

  it("starts nothing, and asks the budget nothing, when it came before", async () => {
    const l = loop({ limits: { cost: 100 } });
    l.budget.settle("unknown");
    l.stop.abort();
    expect(await l.run()).toEqual({ interrupted: "stopped" });
    expect(l.execs).toEqual([]);
    expect(l.rows()).toEqual([{ row: "check interrupted", how: "stopped", time: 0 }]);
    expect(l.hits).toEqual([]);
  });

  it("does not undo a check that had ended: its own result counts, a pass or not", async () => {
    for (const code of [0, 1]) {
      const l = loop({ limits: { time: 100 }, killed: CANCELLED });
      const check = l.run();
      l.execs[0]!.end(ended({ code }));
      l.tick(100);
      l.stop.abort();
      expect(await check).toEqual({ check: code === 0 ? "passed" : { code }, output: "" });
      expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { code }, time: 100 });
      expect(l.state().state).toBe(code === 0 ? "finished" : "unfinished");
    }
  });

  it("gives the error too when the command could not be stopped", async () => {
    const unreached = new Error("The stop could not reach the box (no answer)");
    const l = loop({ killed: unreached });
    const check = l.run();
    l.stop.abort();
    expect(await check).toEqual({ interrupted: "stopped", error: unreached });
    expect(l.rows().at(-1)).toMatchObject({ row: "check interrupted", how: "stopped" });
  });
});

describe("the user's check: a row that cannot be written", () => {
  // What a check rejects with, and that the loop is stopped for its record, once, with no working time left running.
  async function blocks(l: ReturnType<typeof loop>, check: Promise<unknown>) {
    const err = await check.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(LedgerBlocked);
    expect(err).toMatchObject({ reason: "notWritten", message: "The loop stopped: its record could not be written (disk full). Nothing more is spent." });
    expect(l.ledger.blocked).toBe("notWritten");
    expect(l.stops).toEqual(["notWritten"]);
    expect(l.budget.clockRunning).toBe(false);
  }

  it("does not start the command when it is the first", async () => {
    const l = loop();
    l.fail.add("check begun");
    await blocks(l, l.run());
    expect(l.execs).toEqual([]);
    expect(l.rows()).toEqual([]);
  });

  it("stops the loop when it is a passed check's, which then does not count, and no other row is written in its place", async () => {
    const l = loop();
    l.fail.add("check ended");
    const check = l.run();
    l.execs[0]!.end(ended({}));
    await blocks(l, check);
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }]);
    expect(l.state()).toMatchObject({ state: "unfinished", roundsUsed: 0 });
  });

  it("stops the loop when it is an interrupted check's", async () => {
    const l = loop({ limits: { time: 100 }, killed: CANCELLED });
    l.fail.add("check interrupted");
    const check = l.run();
    l.tick(100);
    await blocks(l, check);
    const refused = loop({ limits: { cost: 100 } });
    refused.budget.settle({ units: 100 });
    refused.fail.add("check interrupted");
    await blocks(refused, refused.run());
  });
});
