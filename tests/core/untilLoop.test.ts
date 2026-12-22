import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, type LimitKind } from "../../src/core/budget.js";
import { type BlockedFor, Ledger, LedgerBlocked } from "../../src/core/loopLedger.js";
import { recordFolder } from "../../src/core/loopLock.js";
import { addRow, createRecord, readLoop, recordFile, type StartRow } from "../../src/core/loopRecord.js";
import { runCheck } from "../../src/core/untilLoop.js";
import { type ExecResult, MAX_TOOL_OUTPUT, type Running } from "../../src/exec/executor.js";
import { LocalExecutor } from "../../src/exec/local.js";
import { CommandLog, droppedNote } from "../../src/exec/log.js";
import { fileTempDir } from "../helpers.js";

// Release 13a plan, step 10: the user's check, on real records and with the real budget and ledger; the executor is
// scripted, with the real log, except in the tests of real output, which run node. Every limit, count and time below is a test fixture, not a product setting.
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
const KILLED = ended({ code: null, signal: "SIGKILL" }); // what both executors' `done` gives once a stop has worked

// A loop in round 1, its record on disk, and one check of it, started by run(). `clock` is the budget's; tick() moves it
// on and fires the budget's timer when it is due. The check's command stays open until end() or fail(); a stop, counted
// in `stopped`, leaves it open too, as a box's kill takes a while, unless `onStop` is what it then ends with, or its
// error, at once. `fail`: the kinds of row whose write fails.
function loop(o: { limits?: Partial<Record<LimitKind, number>>; onStop?: ExecResult | Error; starting?: () => void } = {}) {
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
  const execs: { command: string; cwd: string; log: CommandLog; stopped: number; end: (r: ExecResult) => void; fail: (e: Error) => void }[] = [];
  const executor = {
    start: (command: string, cwd: string) => {
      o.starting?.();
      const log = new CommandLog();
      let ran!: (typeof execs)[number];
      const done = new Promise<ExecResult>((end, fail) => execs.push((ran = { command, cwd, log, stopped: 0, end, fail })));
      const stop = () => {
        ran.stopped++;
        if (o.onStop instanceof Error) ran.fail(o.onStop);
        else if (o.onStop) ran.end(o.onStop);
      };
      return { log, done, stop };
    },
  };
  const run = (command = "npm test", by: Parameters<typeof runCheck>[0]["executor"] = executor) =>
    runCheck({ executor: by, cwd: by === executor ? "/project" : process.cwd(), command, budget, ledger, add, signal: stop.signal });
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

describe("the user's check: how it ends", () => {
  it("passes with exit code 0, and the record then reads as finished", async () => {
    const l = loop();
    const check = l.run();
    l.execs[0]!.log.add("all good");
    l.execs[0]!.end(ended({}));
    expect(await check).toEqual({ check: "passed", output: "all good" });
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 0 }]);
    expect(l.state().state).toBe("finished");
  });

  it("gives a failed one's exit code and its output, which is not told to be cut, and uses the round", async () => {
    const l = loop();
    const check = l.run();
    l.execs[0]!.log.add("2 failed\n");
    l.execs[0]!.end(ended({ code: 2, stdout: "not read from here" }));
    expect(await check).toEqual({ check: { code: 2 }, output: "2 failed\n" });
    expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { code: 2 }, time: 0 });
    expect(l.state()).toMatchObject({ state: "unfinished", roundsUsed: 1 });
  });

  it("does not pass when a signal ended it, whatever the code", async () => {
    for (const [code, signal] of [[null, "SIGTERM"], [0, "SIGTERM"], [null, "SIGKILL"]] as const) {
      const l = loop();
      const check = l.run();
      l.execs[0]!.end(ended({ code, signal }));
      expect(await check).toEqual({ check: { signal }, output: "" });
      expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { signal }, time: 0 });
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

  it("closes its row when the command cannot even be started", async () => {
    const l = loop({ starting: () => { throw new Error("it holds a NUL character"); } });
    await expect(l.run()).rejects.toThrow("it holds a NUL character");
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check interrupted", how: "failed", time: 0 }]);
    expect(l.budget.clockRunning).toBe(false);
  });
});

describe("the user's check: its output", () => {
  // What the check gives back for a command that printed these pieces in this order and failed.
  async function outputOf(...pieces: string[]) {
    const l = loop();
    const check = l.run();
    for (const piece of pieces) l.execs[0]!.log.add(piece);
    l.execs[0]!.end(ended({ code: 1 }));
    const got = await check;
    if (!("output" in got)) throw new Error("the check did not end");
    return got.output;
  }
  // The number in the note, and what follows the note's line.
  const parts = (output: string) => {
    const [, n, text] = /^\[(\d+) earlier characters were dropped\]\n([^]*)$/.exec(output)!;
    return { dropped: Number(n), text };
  };
  const LAST = "\nFAIL: the last one\n";

  it("keeps its end, saying first how much was dropped", async () => {
    const { dropped, text } = parts(await outputOf("x".repeat(100_000) + LAST));
    expect(dropped).toBe(100_000 + LAST.length - MAX_TOOL_OUTPUT);
    expect(text).toBe("x".repeat(MAX_TOOL_OUTPUT - LAST.length) + LAST);
  });

  it("keeps the end of many pieces, in the order they came, with one count for them all", async () => {
    const pieces = Array.from({ length: 5000 }, (_, i) => `line ${i}\n`);
    const whole = pieces.join("");
    const { dropped, text } = parts(await outputOf(...pieces));
    expect(dropped).toBe(whole.length - MAX_TOOL_OUTPUT);
    expect(text).toBe(whole.slice(-MAX_TOOL_OUTPUT));
  });

  it("gives exactly the limit whole, with no note, and one more with a note of 1", async () => {
    const full = `a${"b".repeat(MAX_TOOL_OUTPUT - 1)}`;
    expect(await outputOf(full)).toBe(full);
    expect(await outputOf(full, "c")).toBe(`${droppedNote(1)}\n${full.slice(1)}c`);
    expect(await outputOf()).toBe("");
  });

  // Real commands, node alone, so that what a real executor's log holds is covered.
  const node = (code: string, arg = "") => `${process.platform === "win32" ? "& " : ""}'${process.execPath}' -e '${code}' '${arg}'`;
  // The real local executor, with what it started. The command is stopped as the test finishes, however that goes, so a
  // stop that does not work leaves no program running.
  function real() {
    const local = new LocalExecutor();
    const got: { run?: Running } = {};
    onTestFinished(() => got.run?.stop());
    return { got, start: (command: string, cwd: string) => (got.run = local.start(command, cwd)) };
  }

  it("keeps a real command's last line after 40,000 characters of errors", async () => {
    const l = loop();
    const go = path.join(LOOPS, "errors-are-in-the-log"); // the last line waits for this file
    const code =
      "process.stderr.write(String.fromCharCode(119).repeat(40000)); const t = setInterval(() => { if (!require(`fs`).existsSync(process.argv[1])) return; " +
      "clearInterval(t); process.stdout.write(`FAIL`); process.exitCode = 3 }, 20)";
    const by = real();
    const check = l.run(node(code, go), by);
    await vi.waitFor(() => expect(by.got.run!.log.total).toBe(40_000), { timeout: 10_000 });
    writeFileSync(go, "");
    const got = await check;
    if (!("output" in got)) throw new Error("the check did not end");
    expect(got.check).toEqual({ code: 3 });
    expect(parts(got.output)).toEqual({ dropped: 10_004, text: `${"w".repeat(MAX_TOOL_OUTPUT - 4)}FAIL` });
  });

  it("stops a real command, which is then not taken for one that a signal ended", async () => {
    const l = loop();
    const check = l.run(node("setInterval(() => {}, 1000)"), real());
    l.stop.abort();
    expect(await check).toEqual({ interrupted: "stopped" });
    expect(l.rows().map((r) => r.row)).toEqual(["check begun", "check interrupted"]);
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
    const l = loop({ onStop: KILLED });
    const check = l.run();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000);
    expect(l.execs[0]!.stopped).toBe(0);
    l.stop.abort();
    expect(await check).toEqual({ interrupted: "stopped" });
  });

  it("counts its time as working time, once, and leaves none running", async () => {
    const l = loop();
    const check = l.run();
    l.tick(400);
    expect(l.budget.clockRunning).toBe(true);
    l.execs[0]!.end(ended({ code: 1 }));
    await check;
    expect(l.rows().map((r) => r.time)).toEqual([0, 400]);
    expect(l.budget.clockRunning).toBe(false);
    l.tick(1000);
    expect(l.budget.snapshot().time.used).toBe(400);
  });

  it("stops nothing once it has ended, as the process id may be another program's by then", async () => {
    const l = loop({ limits: { cost: 100 } });
    const check = l.run();
    l.execs[0]!.end(ended({ code: 1 }));
    await check;
    l.budget.settle({ units: 100 });
    l.stop.abort();
    expect(l.execs[0]!.stopped).toBe(0);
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
    const l = loop({ limits: { time: 100 }, onStop: KILLED });
    const check = l.run();
    l.tick(100);
    expect(l.execs[0]!.stopped).toBe(1);
    expect(await check).toEqual({ interrupted: "time" });
    expect(l.rows()).toEqual([{ row: "check begun", time: 0 }, { row: "check interrupted", how: "time", time: 100 }]);
    expect(l.budget.clockRunning).toBe(false);
  });

  it("names the limit that stopped it, not a request limit that ran out before", async () => {
    const l = loop({ limits: { requests: 1, cost: 100 }, onStop: KILLED });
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
    l.execs[0]!.end(KILLED);
    expect(await check).toEqual({ interrupted: "cost" });
    expect(l.rows().at(-1)).toEqual({ row: "check interrupted", how: "cost", time: 100 });

    const raised = loop({ limits: { cost: 100 } });
    const again = raised.run();
    raised.budget.settle({ units: 100 });
    raised.budget.set("cost", 500);
    raised.execs[0]!.end(KILLED);
    expect(await again).toEqual({ interrupted: "cost" });

    const late = loop({ limits: { time: 100, cost: 100 }, onStop: KILLED });
    late.budget.addStopper(() => (late.clock.now = 100)); // the time runs out while the cost's stop is carried out
    const last = late.run();
    late.budget.settle({ units: 100 });
    expect(await last).toEqual({ interrupted: "cost" });
  });
});

describe("the user's check: the caller's stop", () => {
  it("does not come back before the command is gone, and stops it once", async () => {
    const l = loop({ limits: { time: 100 } });
    let back = false;
    const check = l.run().finally(() => (back = true));
    l.stop.abort();
    l.tick(100);
    await new Promise((r) => setImmediate(r));
    expect([back, l.execs[0]!.stopped, l.rows().length]).toEqual([false, 1, 1]);
    l.execs[0]!.end(KILLED);
    expect(await check).toEqual({ interrupted: "stopped" });
    expect(l.rows().map((r) => r.row)).toEqual(["check begun", "check interrupted"]);
  });

  it("stops the command too when it comes while that is being started", async () => {
    const l = loop({ onStop: KILLED, starting: () => l.stop.abort() });
    expect(await l.run()).toEqual({ interrupted: "stopped" });
    expect(l.execs[0]!.stopped).toBe(1);
  });

  it("cuts it short as stopped, its row holding the time at that moment", async () => {
    const l = loop({ limits: { time: 100 }, onStop: KILLED });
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
      l.execs[0]!.end(KILLED);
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
      const l = loop({ limits: { time: 100 }, onStop: KILLED });
      const check = l.run();
      l.execs[0]!.end(ended({ code }));
      l.tick(100);
      l.stop.abort();
      expect(await check).toEqual({ check: code === 0 ? "passed" : { code }, output: "" });
      expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { code }, time: 100 });
      expect(l.state().state).toBe(code === 0 ? "finished" : "unfinished");
    }
  });

  it("counts the command's own end though the box gives it only after the stop", async () => {
    for (const code of [0, 1]) {
      const l = loop();
      const check = l.run();
      l.stop.abort();
      l.execs[0]!.end(ended({ code }));
      expect(await check).toMatchObject({ check: code === 0 ? "passed" : { code } });
      expect(l.rows().at(-1)).toEqual({ row: "check ended", result: { code }, time: 0 });
    }
  });

  it("gives the error too when the command could not be stopped", async () => {
    const unreached = new Error("The stop could not reach the box (no answer)");
    const l = loop({ onStop: unreached });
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
    const l = loop({ limits: { time: 100 }, onStop: KILLED });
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
