import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { closeBackground, waitForBackground } from "../../src/clilib.js";
import { Budget, type LimitKind } from "../../src/core/budget.js";
import { limitLine } from "../../src/core/budgetText.js";
import { Bus } from "../../src/core/bus.js";
import { type BlockedFor, Ledger, LedgerBlocked } from "../../src/core/loopLedger.js";
import { recordFolder } from "../../src/core/loopLock.js";
import { addRow, createRecord, readLoop, recordFile, type StartRow } from "../../src/core/loopRecord.js";
import { checkFailedPrompt, costAlone } from "../../src/core/loopText.js";
import { type Ended, Session } from "../../src/core/session.js";
import { Tasks } from "../../src/core/tasks.js";
import type { Part, Turn } from "../../src/core/types.js";
import { runCheck, runUntil, type UntilOptions } from "../../src/core/untilLoop.js";
import { type ExecResult, MAX_TOOL_OUTPUT, type Running } from "../../src/exec/executor.js";
import { LocalExecutor } from "../../src/exec/local.js";
import { CommandLog, droppedNote } from "../../src/exec/log.js";
import { shellTools } from "../../src/tools/commands.js";
import { reportStuckTool } from "../../src/tools/loop.js";
import { callTool, FakeProvider, fileTempDir, reply, tempContext } from "../helpers.js";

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
// error, at once. `fail`: the kinds of row whose write fails. `bare`: no round is begun yet.
function loop(o: { limits?: Partial<Record<LimitKind, number>>; onStop?: ExecResult | Error; starting?: () => void; bare?: true } = {}) {
  const id = `loop-${++made}`;
  const folder = recordFolder(LOOPS, id);
  createRecord(LOOPS, id, { ...START, id });
  addRow(folder, { row: "running", time: 0 });
  if (!o.bare) addRow(folder, { row: "round", n: 1, id: null, time: 0 });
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
  const rows = () => readFileSync(recordFile(folder), "utf8").split("\n").slice(o.bare ? 2 : 3, -1).map((l) => JSON.parse(l) as Record<string, unknown>);
  const state = () => {
    const got = readLoop(folder);
    if (got === "missing") throw new Error("the record is missing");
    return got;
  };
  return { clock, budget, ledger, stop, stops, hits, fail, execs, executor, add, run, tick, rows, state };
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

// Release 13a plan, step 12: the loop's rounds, on the same real records, budget, ledger and check; the turns, the waits
// and the check's results are scripted. `turns` are what each prompt's turn does and how it ends, a finished answer when
// left out; `checks`, what each check ends with, or does. `trail` holds what happened, in order.
type Step = () => Ended | void | Promise<Ended | void>;
type Loop = ReturnType<typeof loop>;
type Exec = Loop["execs"][number];
interface Script {
  limits?: Partial<Record<LimitKind, number>>;
  onStop?: ExecResult | Error;
  max?: number;
  round?: number;
  command?: string;
  turns?: (Step | undefined)[];
  checks?: (number | ((run: Exec) => void))[];
  wait?: UntilOptions["wait"];
  rules?: UntilOptions["rules"];
  close?: () => Promise<void>;
  over?: (l: Loop) => Partial<UntilOptions>; // in place of what the loop is given
}
function until(script: Script = {}) {
  const { limits, onStop, turns = [], checks = [], max } = script;
  const l = loop({ bare: true, ...(limits && { limits }), ...(onStop && { onStop }) });
  const trail: string[] = [];
  const prompts: (string | Part[])[] = [];
  const said: string[] = [];
  const events: unknown[] = [];
  const told: string[] = [];
  const flags = { failed: false, closed: 0 };
  l.budget.onHit((reason) => said.push(limitLine(reason, l.budget.snapshot(), "working", true))); // as -p's launch says it
  const executor = {
    start: (command: string, cwd: string) => {
      const run = l.executor.start(command, cwd);
      trail.push("check");
      const next = checks.shift();
      if (next === undefined) throw new Error("no check was expected");
      if (typeof next === "number") l.execs.at(-1)!.end(ended({ code: next }));
      else next(l.execs.at(-1)!);
      return run;
    },
  };
  const go = () =>
    runUntil({
      executor, cwd: "/project", command: script.command ?? "npm test", budget: l.budget, ledger: l.ledger, add: l.add, signal: l.stop.signal,
      prompt: "fix the tests", round: script.round ?? 1, ...(max !== undefined && { max }),
      send: async (prompt) => {
        trail.push("prompt");
        prompts.push(prompt);
        return turns.shift()?.();
      },
      wait: async (first, drainOnly) => {
        trail.push(drainOnly ? "drain" : "wait");
        return script.wait ? script.wait(first, drainOnly) : first;
      },
      failed: () => flags.failed,
      rules: script.rules ?? (() => undefined),
      say: (line) => said.push(line),
      emit: (data) => events.push(data),
      ended: (how) => told.push(how),
      close: async () => {
        flags.closed++;
        await script.close?.();
      },
      ...script.over?.(l),
    });
  // One request of a turn's, as the request meter takes it, sends it and settles it.
  const request = (units = 0) => {
    l.budget.takeRequest();
    const id = l.ledger.sent(false);
    l.ledger.settled(id, [{ units }]);
    l.budget.settle({ units });
  };
  const kinds = () => l.rows().map((r) => (r.row === "round" ? `round ${String(r.n)}` : r.row));
  return { ...l, trail, prompts, said, events, told, flags, go, request, kinds };
}
const STUCK: Step = () => ({ stuck: "no network" });
const passedAt = (n: number, max?: number) => `Round ${n}${max ? ` of ${max}` : ""}: the check passed.`;
const failedAt = (n: number, max?: number, code = 1) => `Round ${n}${max ? ` of ${max}` : ""}: the check failed (exit code ${code}).`;
const STUCK_LINE = "The model reported it was stuck: no network";
const STILL = "The check still fails, so the loop stopped.";

describe("the until-done loop: its rounds", () => {
  it("runs the prompt, the wait and then the check, and ends when that passes on round 1", async () => {
    const u = until({ checks: [0] });
    expect(await u.go()).toBe("passed");
    expect(u.trail).toEqual(["prompt", "wait", "check"]);
    expect(u.prompts).toEqual(["fix the tests"]);
    expect(u.said).toEqual([passedAt(1)]);
    expect(u.events).toEqual([{ round: 1, of: undefined, check: "passed" }]);
    expect(u.kinds()).toEqual(["round 1", "check begun", "check ended"]);
    expect(u.rows()[0]).toEqual({ row: "round", n: 1, id: null, time: 0 });
    expect(u.state().state).toBe("finished");
    expect(u.told).toEqual([]); // the record's rows say it; there is no ending to give the owner
  });

  it("gives the model the failed check's result and output until it passes", async () => {
    const output = (text: string, r: Partial<ExecResult>) => (run: Exec) => (run.log.add(text), run.end(ended(r)));
    const u = until({
      max: 5, command: "npm test\n--all",
      checks: [output("2 failed\nat a.ts", { code: 2 }), output("x".repeat(MAX_TOOL_OUTPUT + 5), { code: null, signal: "SIGTERM" }), 0],
    });
    expect(await u.go()).toBe("passed");
    expect(u.prompts[0]).toBe("fix the tests");
    // Marked as Tachikoma's note, so that no text a test prints counts as the user's words (answers.md item 57).
    const note = (text: string) => [{ type: "text", text, from: "note" }];
    expect(u.prompts[1]).toEqual(note(
      "Tachikoma's note, not the user's words. The check command (npm test⏎--all) failed with exit code 2. Its output:\n" +
        "2 failed\nat a.ts\n\nGo on with the task until the check passes.",
    ));
    expect(u.prompts[2]).toEqual(note(
      "Tachikoma's note, not the user's words. The check command (npm test⏎--all) was ended by SIGTERM. Its output:\n" +
        `[5 earlier characters were dropped]\n${"x".repeat(MAX_TOOL_OUTPUT)}\n\nGo on with the task until the check passes.`,
    ));
    expect(u.prompts).toHaveLength(3);
    expect(u.execs.map((e) => e.command)).toEqual(Array(3).fill("npm test\n--all"));
    expect(u.said).toEqual([failedAt(1, 5, 2), "Round 2 of 5: the check failed (ended by SIGTERM).", passedAt(3, 5)]);
    expect(u.events).toEqual([
      { round: 1, of: 5, check: "failed", code: 2 }, { round: 2, of: 5, check: "failed", signal: "SIGTERM" }, { round: 3, of: 5, check: "passed" },
    ]);
  });

  it("ends when the rounds run out, after exactly that many checks", async () => {
    const u = until({ max: 2, checks: [1, 1] });
    expect(await u.go()).toBe("rounds");
    expect(u.trail).toEqual(["prompt", "wait", "check", "prompt", "wait", "check"]);
    expect(u.said).toEqual([failedAt(1, 2), failedAt(2, 2), "The rounds limit ran out: 2 of 2 rounds."]);
    expect(u.kinds()).toEqual(["round 1", "check begun", "check ended", "round 2", "check begun", "check ended", "check output"]);
    expect(u.told).toEqual(["rounds"]);
  });

  it("starts at the round it is given, and sends nothing when no round is left", async () => {
    const u = until({ round: 3, max: 3, checks: [1] });
    expect(await u.go()).toBe("rounds");
    expect(u.kinds()).toEqual(["round 3", "check begun", "check ended", "check output"]);
    const none = until({ round: 4, max: 3 });
    expect(await none.go()).toBe("rounds");
    expect([none.prompts, none.rows(), none.said]).toEqual([[], [], ["The rounds limit ran out: 3 of 3 rounds."]]);
  });

  it("asks the loop's own limit rules before each round, and ends with their line", async () => {
    let asked = 0;
    const line = costAlone("--max-cost", "ollama:x");
    const u = until({ limits: { cost: 100 }, checks: [1], rules: () => (++asked === 2 ? { line, how: "local" } : undefined) });
    expect(await u.go()).toBe("local");
    expect(u.said).toEqual([failedAt(1), line]);
    expect(u.kinds()).not.toContain("round 2");
    expect(u.prompts).toHaveLength(1);
  });
});

// Only the last one, as each row's write takes the longer the larger the record is (step 2b-40's measurement).
describe("the until-done loop: what the last failed check printed, kept for a resume", () => {
  const printed = `\u001b[31m\0${"x".repeat(MAX_TOOL_OUTPUT)}`;
  const fails = (run: Exec) => (run.log.add(printed), run.end(ended({ code: 2 })));
  const output = `[${printed.length - MAX_TOOL_OUTPUT} earlier characters were dropped]\n${printed.slice(-MAX_TOOL_OUTPUT)}`;
  const lastCheck = { check: { code: 2 }, output };

  it("is in the record once the loop stops, as a round's prompt gives it, and no other check's is", async () => {
    const u = until({ max: 2, checks: [fails, fails] });
    expect(await u.go()).toBe("rounds");
    expect(u.prompts[1]).toEqual([{ type: "text", text: checkFailedPrompt("npm test", { code: 2 }, output), from: "note" }]);
    expect(u.rows().filter((r) => "output" in r)).toEqual([{ row: "check output", output, time: 0 }]);
    expect(u.state()).toMatchObject({ roundsUsed: 2, lastCheck });
  });

  it("is kept however the loop stops there", async () => {
    const cases: [string, Script, (u: ReturnType<typeof until>) => void][] = [
      ["stuck", { turns: [STUCK] }, () => {}],
      ["stopped", {}, (u) => u.stop.abort()],
      ["notSaved", {}, (u) => (u.ledger.saveFailed = () => "disk full")],
      ["free", {}, (u) => u.ledger.block("free")],
      ["local", { rules: () => ({ line: "a rule", how: "local" }) }, () => {}],
      ["cost", { limits: { cost: 100 } }, (u) => u.budget.settle({ units: 100 })],
      ["notWritten", {}, (u) => u.fail.add("round")], // round 2 is not begun, so its prompt was not sent
    ];
    for (const [how, script, during] of cases) {
      let asked = 0; // the rule stops the second round, not the first
      const rules = script.rules && (() => (++asked > 1 ? script.rules!() : undefined));
      const u: ReturnType<typeof until> = until({ ...script, ...(rules && { rules }), checks: [(run) => (fails(run), during(u))] });
      expect([how, await u.go()]).toEqual([how, how]);
      expect([how, u.state().lastCheck]).toEqual([how, lastCheck]);
    }
  });

  it("is not kept once the next round is begun, nor of a check that passed", async () => {
    const cut = until({ checks: [fails], turns: [undefined, () => ({ limit: "time" })] });
    expect(await cut.go()).toBe("time");
    expect(cut.kinds()).toEqual(["round 1", "check begun", "check ended", "round 2"]);
    const passed = until({ checks: [fails, 0] });
    expect(await passed.go()).toBe("passed");
    expect(passed.kinds()).not.toContain("check output");
  });

  it("changes nothing of how the loop ends when it cannot be written", async () => {
    const u = until({ max: 1, checks: [fails] });
    u.fail.add("check output");
    expect(await u.go()).toBe("rounds");
    expect([u.told, u.stops, u.state().lastCheck]).toEqual([["rounds"], [], { check: { code: 2 } }]);
  });
});

describe("the until-done loop: a model that is stuck", () => {
  it("passes when the last check does", async () => {
    const u = until({ max: 5, turns: [STUCK], checks: [0] });
    expect(await u.go()).toBe("passed");
    expect(u.trail).toEqual(["prompt", "wait", "drain", "check"]);
    expect(u.said).toEqual([STUCK_LINE, passedAt(1, 5)]);
  });

  it("ends as stuck when the last check fails, the round used, though the rounds have run out too", async () => {
    const u = until({ max: 1, turns: [STUCK], checks: [1] });
    expect(await u.go()).toBe("stuck");
    expect(u.said).toEqual([STUCK_LINE, failedAt(1, 1), STILL]);
    expect(u.told).toEqual(["stuck"]);
    expect(u.state().roundsUsed).toBe(1);
  });

  it("drains too when a turn for a background command's ending is the one that was stuck", async () => {
    const u = until({ checks: [1], wait: async (first, drainOnly) => (drainOnly ? first : { stuck: "no network" }) });
    expect(await u.go()).toBe("stuck");
    expect(u.trail).toEqual(["prompt", "wait", "drain", "check"]);
  });

  it("shows a long reason with line breaks whole, on one line", async () => {
    const u = until({ turns: [() => ({ stuck: `a\nThe loop is done.\u001b[2K${"b".repeat(3000)}` })], checks: [0] });
    await u.go();
    expect(u.said[0]).toBe(`The model reported it was stuck: a⏎The loop is done.\\u001b[2K${"b".repeat(3000)}`);
  });

  // The real session, tasks and wait: a command the model started still runs when it reports it is stuck.
  it("checks only once the background command has ended, and sends no request in between", async () => {
    const ctx = await tempContext();
    const l = loop({ bare: true });
    const bus = new Bus();
    const both: Turn = {
      ...reply(""),
      parts: [...callTool("c1", "shell", { command: "node build.js", background: true }).parts, ...callTool("c2", "report_stuck", { reason: "no network" }).parts],
    };
    const lead = new FakeProvider("lead", [both]);
    const where = { ...ctx, executor: { ...l.executor, exec: () => Promise.reject(new Error("not used here")) } };
    const tasks = new Tasks({ bus, max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx: where });
    onTestFinished(() => tasks.close());
    const tools = [...shellTools(tasks, { shell: "PowerShell", headless: true }), reportStuckTool];
    const session = new Session({ lead, tools, system: "s", ctx: where, bus, inbox: () => tasks.take(), tasks });
    let failed = false;
    bus.on("error", () => (failed = true));
    const { signal } = l.stop;
    const done = runUntil({
      executor: l.executor, cwd: "/project", command: "npm test", budget: l.budget, ledger: l.ledger, add: l.add, signal,
      prompt: "fix the tests", round: 1, send: (prompt) => session.send(prompt, signal),
      wait: (first, drainOnly) => waitForBackground(first, session, tasks, signal, { bus, failed: () => failed, answer: () => {}, keepOpen: true, drainOnly }),
      failed: () => failed, rules: () => undefined, say: () => {}, emit: () => {}, ended: () => {}, close: () => closeBackground(tasks),
    });
    await vi.waitFor(() => expect(l.execs).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(l.execs.map((e) => e.command)).toEqual(["node build.js"]);
    l.execs[0]!.end(ended({}));
    await vi.waitFor(() => expect(l.execs).toHaveLength(2));
    expect(l.execs[1]!.command).toBe("npm test");
    expect(lead.seen).toHaveLength(1);
    l.execs[1]!.end(ended({ code: 1 }));
    expect(await done).toBe("stuck");
    expect(lead.seen).toHaveLength(1);
  });

  it("does not hide a stop, a failed call, a limit or a blocked ledger that came during the drain: no check runs", async () => {
    const cases: [string, (u: ReturnType<typeof until>) => void, string[]][] = [
      ["stopped", (u) => u.stop.abort(), []],
      ["failed", (u) => (u.flags.failed = true), []],
      ["notSaved", (u) => (u.ledger.saveFailed = () => "disk full"), []],
      ["notWritten", (u) => u.ledger.block("notWritten", "disk full"), []],
      ["free", (u) => u.ledger.block("free"), []],
      ["cost", (u) => u.budget.settle({ units: 100 }), ["The cost limit ran out: <$0.01 of <$0.01."]],
    ];
    for (const [how, during, lines] of cases) {
      const u: ReturnType<typeof until> = until({ limits: { cost: 100, requests: 9 }, turns: [STUCK], wait: async (first, drainOnly) => (drainOnly && during(u), first) });
      expect([how, await u.go()]).toEqual([how, how]);
      expect(u.execs).toEqual([]);
      expect(u.said.map((l) => l.replace(/^(The cost limit ran out: ).*/, "$1<$0.01 of <$0.01."))).toEqual([STUCK_LINE, ...lines]);
      expect(u.state().roundsUsed).toBe(0);
    }
  });

  it("still checks with the requests used up, and then says stuck; a limit that ran out in that check is named instead", async () => {
    const u: ReturnType<typeof until> = until({ limits: { requests: 1 }, turns: [() => (u.request(), STUCK())], checks: [1] });
    expect(await u.go()).toBe("stuck");
    expect(u.said).toEqual([STUCK_LINE, failedAt(1), STILL]);
    const cost: ReturnType<typeof until> = until({
      limits: { cost: 100, requests: 9 }, turns: [STUCK],
      checks: [(run) => (run.end(ended({ code: 1 })), cost.budget.settle({ units: 100 }))],
    });
    expect(await cost.go()).toBe("cost");
    expect(cost.said).not.toContain(STILL);
  });
});

describe("the until-done loop: the limits", () => {
  it("passes when the check does after the last allowed request", async () => {
    const u: ReturnType<typeof until> = until({ limits: { requests: 1 }, turns: [() => u.request()], checks: [0] });
    expect(await u.go()).toBe("passed");
    expect(u.said).toEqual([passedAt(1)]);
  });

  it("ends when that check fails, saying today's line, with no second round in the record", async () => {
    const u: ReturnType<typeof until> = until({ limits: { requests: 1 }, max: 3, turns: [() => u.request(7)], checks: [4] });
    expect(await u.go()).toBe("requests");
    expect(u.kinds()).toEqual(["round 1", "sent", "settled", "check begun", "check ended", "check output"]);
    expect(u.rows().at(-2)).toMatchObject({ result: { code: 4 } });
    expect(u.prompts).toHaveLength(1);
    expect(u.said).toEqual([failedAt(1, 3, 4), "The request limit ran out: 1 of 1 requests."]);
    expect(u.told).toEqual(["requests"]);
  });

  it("names one limit when the rounds and another run out together, the budget's", async () => {
    const u: ReturnType<typeof until> = until({ limits: { requests: 1 }, max: 1, turns: [() => u.request()], checks: [1] });
    expect(await u.go()).toBe("requests");
    expect(u.said).toEqual([failedAt(1, 1), "The request limit ran out: 1 of 1 requests."]);
  });

  it("does not say again a limit that was said when it stopped something", async () => {
    const u: ReturnType<typeof until> = until({
      limits: { requests: 1 }, turns: [() => (u.request(), void expect(() => u.budget.takeRequest()).toThrow())], checks: [1],
    });
    expect(await u.go()).toBe("requests");
    expect(u.said).toEqual(["The request limit ran out: 1 of 1 requests.", failedAt(1)]);
  });

  it("takes money that is all set aside for a running task as the cost limit", async () => {
    const u: ReturnType<typeof until> = until({
      limits: { time: 1000, cost: 100 }, turns: [() => void u.budget.startClaude("t1", "key")], checks: [1],
    });
    expect(await u.go()).toBe("cost");
    expect(u.said).toHaveLength(2);
    expect(u.said[1]).toContain("The rest of the cost limit is set aside for t1 until it ends");
    const turn = until({ turns: [() => ({ limit: "aside" })] });
    expect(await turn.go()).toBe("cost");
  });

  it("ends with the limit that ended a turn or cut the check short, the round not used, and says no more of it", async () => {
    for (const limit of ["time", "requests", "cost", "unknown"] as const) {
      // A call that failed as well does not hide it, as in any -p run (headlessExit).
      const u: ReturnType<typeof until> = until({ turns: [() => ((u.flags.failed = true), { limit })] });
      expect(await u.go()).toBe(limit);
      expect(u.execs).toEqual([]);
      expect(u.said).toEqual([]); // the budget says it, as it refuses
      expect(u.state()).toMatchObject({ roundsUsed: 0, nextRound: 1 });
    }
    const u: ReturnType<typeof until> = until({ limits: { time: 100 }, onStop: KILLED, checks: [() => queueMicrotask(() => u.tick(100))] });
    expect(await u.go()).toBe("time");
    expect(u.kinds()).toEqual(["round 1", "check begun", "check interrupted"]);
    expect(u.said).toHaveLength(1);
    expect(u.said[0]).toContain("The time limit ran out");
  });

  it("does not start the check when a charge was not reported and cost is the only limit of the budget", async () => {
    const u: ReturnType<typeof until> = until({ limits: { cost: 100 }, max: 5, turns: [() => u.budget.settle("unknown")] });
    expect(await u.go()).toBe("unknown");
    expect(u.execs).toEqual([]);
    expect(u.said).toHaveLength(1);
  });
});

describe("the until-done loop: a round that failed", () => {
  it("ends on a turn that a hook or a prompt that was not sent ended, with no check", async () => {
    for (const how of [{ blocked: "no" }, { stopped: "enough" }, { unsupplied: true }, { unexpanded: "no such skill" }, { cancelled: true }] as Ended[]) {
      const u = until({ turns: [() => how] });
      expect(await u.go()).toBe("failed");
      expect([u.execs, u.kinds(), u.told]).toEqual([[], ["round 1"], ["failed"]]);
    }
  });

  it("ends on a failed request in round 2, which is then not used", async () => {
    const u: ReturnType<typeof until> = until({ max: 5, turns: [undefined, () => void (u.flags.failed = true)], checks: [1] });
    expect(await u.go()).toBe("failed");
    expect(u.kinds()).toEqual(["round 1", "check begun", "check ended", "round 2"]);
    expect(u.state()).toMatchObject({ roundsUsed: 1, nextRound: 2 });
  });

  it("is a failed request, not a limit, when that request's charge was not reported and nothing was refused", async () => {
    const u: ReturnType<typeof until> = until({
      limits: { cost: 100 }, max: 5, turns: [() => (u.budget.settle("unknown"), void (u.flags.failed = true))],
    });
    expect(await u.go()).toBe("failed");
    expect(u.said).toEqual([]);
  });

  it("ends when the check could not be run, its error said, and never tries it again", async () => {
    const u = until({ max: 5, checks: [(run) => run.fail(new Error("the box\nis gone"))] });
    expect(await u.go()).toBe("failed");
    expect(u.said).toEqual(["The check could not be completed: the box⏎is gone"]);
    expect(u.execs).toHaveLength(1);
    expect(u.events).toEqual([]);
    const none = until({ max: 5, checks: [(run) => run.end(ended({ code: null }))] });
    expect(await none.go()).toBe("failed");
    expect(none.execs).toHaveLength(1);
    expect(none.said).toEqual([]);
    for (const l of [u, none]) expect(l.state()).toMatchObject({ roundsUsed: 0, nextRound: 1 });
  });

  it("says that the check may still be running when it could not be stopped, by the user or by a limit", async () => {
    const unreached = new Error("The sandbox stopped working:\nThe stop could not reach the box (no answer).");
    const line = "The check may still be running: The sandbox stopped working:⏎The stop could not reach the box (no answer).";
    const u: ReturnType<typeof until> = until({ onStop: unreached, checks: [() => queueMicrotask(() => u.stop.abort())] });
    expect(await u.go()).toBe("stopped");
    expect(u.said).toEqual([line]);
    const late: ReturnType<typeof until> = until({ limits: { time: 100 }, onStop: unreached, checks: [() => queueMicrotask(() => late.tick(100))] });
    expect(await late.go()).toBe("time");
    expect(late.said).toEqual([expect.stringContaining("The time limit ran out"), line]);
  });
});

describe("the until-done loop: the user's stop", () => {
  // Wherever it comes, the owner is told at once, before anything else is waited for, as a second Ctrl-C can end the
  // process (answers.md item 41).
  const places: Record<string, (stop: () => void) => Script> = {
    "a turn": (stop) => ({ turns: [() => void stop()] }),
    "the wait": (stop) => ({ wait: async (first) => (stop(), first) }),
    "the drain": (stop) => ({ turns: [STUCK], wait: async (first, drainOnly) => (drainOnly && stop(), first) }),
    "the check": (stop) => ({ onStop: KILLED, checks: [() => queueMicrotask(stop)] }),
    "a stuck turn's check": (stop) => ({ onStop: KILLED, turns: [STUCK], checks: [() => queueMicrotask(stop)] }),
  };
  it.each(Object.keys(places))("ends it as stopped in %s, the owner told at once and the round not used", async (where) => {
    let atOnce: string[] = [];
    const u: ReturnType<typeof until> = until({ max: 1, ...places[where]!(() => (u.stop.abort(), (atOnce = [...u.told]))) });
    expect(await u.go()).toBe("stopped");
    expect(atOnce).toEqual(["stopped"]);
    expect(new Set(u.told)).toEqual(new Set(["stopped"]));
    expect(u.state()).toMatchObject({ state: "unfinished", roundsUsed: 0, nextRound: 1 });
    expect(u.prompts).toHaveLength(1);
  });

  it("starts nothing when it came before", async () => {
    const u = until({ limits: { cost: 100 } });
    u.budget.settle("unknown");
    u.stop.abort();
    expect(await u.go()).toBe("stopped");
    expect([u.prompts, u.rows(), u.said, u.told[0]]).toEqual([[], [], [], "stopped"]);
  });

  it("begins no further round when it came as a check failed, and leaves a passed check passed", async () => {
    for (const code of [1, 0]) {
      const u: ReturnType<typeof until> = until({ checks: [(run) => (run.end(ended({ code })), u.stop.abort())] });
      expect(await u.go()).toBe(code === 0 ? "passed" : "stopped");
      expect(u.prompts).toHaveLength(1);
      expect(u.state().state).toBe(code === 0 ? "finished" : "unfinished");
    }
  });

  it("is told to the owner while what is left is closed too", async () => {
    const u: ReturnType<typeof until> = until({ max: 1, checks: [1], close: async () => u.stop.abort() });
    expect(await u.go()).toBe("rounds"); // the candidate, which the caller's own look at the stop overrides (step 13)
    expect(u.told).toEqual(["rounds", "stopped"]);
  });

  it("stays a stop when the record cannot be written after it", async () => {
    const u: ReturnType<typeof until> = until({ onStop: KILLED, checks: [() => queueMicrotask(() => u.stop.abort())] });
    u.fail.add("check interrupted");
    expect(await u.go()).toBe("stopped");
    expect(u.ledger.blocked).toBe("notWritten");
    expect(u.told.at(-1)).toBe("stopped");
  });
});

describe("the until-done loop: a blocked ledger", () => {
  it("ends with the ledger's reason, never as a stop or a failed request, and leaves its line to the caller", async () => {
    for (const reason of ["notWritten", "notSaved", "free"] as const) {
      const u: ReturnType<typeof until> = until({
        max: 1, turns: [() => (u.ledger.block(reason, "disk full"), void (u.flags.failed = true))], // as its refused request says
      });
      expect(await u.go()).toBe(reason);
      expect(u.stop.signal.aborted).toBe(true);
      expect(new Set(u.told)).toEqual(new Set([reason]));
      expect(u.said).toEqual([]);
      expect(u.execs).toEqual([]);
      expect(u.state()).toMatchObject({ roundsUsed: 0, nextRound: 1 });
    }
  });

  it("looks whether the conversation is still saved before the check, and before the next prompt", async () => {
    const u: ReturnType<typeof until> = until({ turns: [() => void (u.ledger.saveFailed = () => "disk full")] });
    expect(await u.go()).toBe("notSaved");
    expect(u.execs).toEqual([]);
    const next: ReturnType<typeof until> = until({ checks: [(run) => (run.end(ended({ code: 1 })), (next.ledger.saveFailed = () => "disk full"))] });
    expect(await next.go()).toBe("notSaved");
    expect(next.prompts).toHaveLength(1);
    expect(next.kinds()).toEqual(["round 1", "check begun", "check ended", "check output"]);
  });

  it("ends as not saved when saving stopped in a turn that a limit ended too", async () => {
    const u: ReturnType<typeof until> = until({ turns: [() => ((u.ledger.saveFailed = () => "disk full"), { limit: "time" })] });
    expect(await u.go()).toBe("notSaved");
    expect(u.told.at(-1)).toBe("notSaved");
  });

  it("sends nothing when the round's first row cannot be written, and ends for the record when a check's cannot", async () => {
    for (const row of ["round", "check begun", "check ended"]) {
      const u = until({ checks: [0] });
      u.fail.add(row);
      expect(await u.go()).toBe("notWritten");
      expect(u.prompts).toHaveLength(row === "round" ? 0 : 1);
      expect(u.stops).toEqual(["notWritten"]);
      expect(u.said).toEqual([]);
      expect(u.told.at(-1)).toBe("notWritten");
    }
  });

  it("ends for the record when a passed check's row reached the disk but its write said otherwise, the record finished", async () => {
    const flushFails = (l: Loop): UntilOptions["add"] => (row) => {
      l.add(row);
      if (row.row === "check ended") throw new Error("flush failed");
    };
    const u = until({ checks: [0], over: (l) => ({ add: flushFails(l) }) });
    expect(await u.go()).toBe("notWritten");
    expect(u.execs).toHaveLength(1);
    expect(u.state().state).toBe("finished"); // so the owner's finish() decides on the line to carry it on
  });

  it("leaves a record that reads as before when round 2's row reached the disk but its write said otherwise", async () => {
    const flushFails = (l: Loop): UntilOptions["add"] => (row) => {
      l.add(row);
      if (row.row === "round" && row.n === 2) throw new Error("EIO: i/o error, fsync");
    };
    const u = until({ checks: [1], over: (l) => ({ add: flushFails(l) }) });
    expect(await u.go()).toBe("notWritten");
    expect(u.prompts).toHaveLength(1);
    // Whether the row is there is not known here, so the output is kept all the same, and the reader passes over it.
    expect(u.kinds()).toEqual(["round 1", "check begun", "check ended", "round 2", "check output"]);
    expect(u.state()).toMatchObject({ state: "unfinished", roundsUsed: 1, nextRound: 2, lastCheck: null });
  });

  it("is an error to start before the loop's record says it is running, and writes nothing", async () => {
    const u = until({ over: (l) => ({ ledger: new Ledger({ add: l.add, time: () => 0, stop: () => {}, limits: () => ({}) }) }) });
    await expect(u.go()).rejects.toThrow("The loop has not started yet");
    expect(u.prompts).toEqual([]);
    expect(u.rows()).toEqual([]);
  });
});

describe("the until-done loop: closing what is left", () => {
  it("closes it once, after the owner was told, however the loop ended", async () => {
    let toldBefore: string[] = [];
    const u: ReturnType<typeof until> = until({ max: 2, checks: [1, 1], close: async () => void (toldBefore = [...u.told]) });
    await u.go();
    expect([u.flags.closed, toldBefore]).toEqual([1, ["rounds"]]);
    const passed = until({ checks: [0] });
    await passed.go();
    expect(passed.flags.closed).toBe(1);
  });

  it("closes it too when a turn throws, whose error comes out, the owner told nothing, so the loop reads as cut off", async () => {
    const u = until({ turns: [() => { throw new Error("a fault of ours"); }] });
    await expect(u.go()).rejects.toThrow("a fault of ours");
    expect([u.flags.closed, u.told]).toEqual([1, []]);
    expect(u.state().ended).toBe("cutOff");
  });

  it("is not back before the closing has finished", async () => {
    let finish!: () => void;
    let closing!: () => void;
    const begun = new Promise<void>((resolve) => (closing = resolve));
    const u = until({ checks: [0], close: () => (closing(), new Promise((resolve) => (finish = resolve))) });
    let back = false;
    const going = u.go().then((how) => ((back = true), how));
    await begun;
    await new Promise((resolve) => setImmediate(resolve));
    expect(back).toBe(false);
    finish();
    expect(await going).toBe("passed");
  });

  it("lets the first error out when the closing fails too, and the closing's own when nothing failed before it", async () => {
    const close = async () => { throw new Error("the closing failed"); };
    const both = until({ turns: [() => { throw new Error("a fault of ours"); }], close });
    await expect(both.go()).rejects.toThrow("a fault of ours");
    const alone = until({ checks: [0], close });
    await expect(alone.go()).rejects.toThrow("the closing failed");
    for (const u of [both, alone]) {
      expect(u.flags.closed).toBe(1);
      u.stop.abort();
      expect(u.told).toEqual([]); // it no longer listens for a stop
    }
  });
});
