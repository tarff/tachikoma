import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { running } from "../../src/exec/local.js";
import { runArgs, type TaskKind } from "../../src/workers/claudeArgs.js";
import { workerEnv } from "../../src/workers/claudeEnv.js";
import { claudeProgram } from "../../src/workers/claudeProgram.js";
import { type ClaudeRunEnd, claudeRun } from "../../src/workers/claudeRun.js";
import type { ClaudeEvent } from "../../src/workers/claudeStream.js";
import { tempDir } from "../helpers.js";

// Release 12c plan, step 6: one Claude Code task run on the host, on the stand-in `claude` (tests/standin/claude.mjs)
// started by Node, in each of the stand-in's run modes.

const STANDIN = path.resolve("tests/standin/claude.mjs");
const PROGRAM = { file: process.execPath, args: [STANDIN] };
// The stand-in's made-up key (FAKE_KEY in tests/standin/claude.mjs).
const FAKE_KEY = "made-up-key-for-the-claude-stand-in";
const TASK = "Read hello.txt";

// The test's own environment without the stand-in's variables or a key, so only what a test gives reaches it.
const theirs = /^(anthropic_api_key|tachi_test_standin_claude.*)$/i;
const own = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !theirs.test(k)));
function planEnv(env: Record<string, string>) {
  const made = workerEnv("plan", { ...own(), ...env });
  if (!("env" in made)) throw new Error("the plan form always has an environment");
  return made.env;
}

// Running: off Windows a process that has ended but is not yet collected (state Z in /proc) is not running.
function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] !== "Z";
  } catch {
    return false;
  }
}

// Starts a run of the stand-in in `mode` and finds its process in the running set, which the run joins as it starts.
// Whatever is still running when the test ends is killed then.
function start(
  mode: string,
  o: { kind?: TaskKind; task?: string; cap?: number; env?: Record<string, string>; signal?: AbortSignal } = {},
) {
  const dir = tempDir("tachi-claude-");
  const events: ClaudeEvent[] = [];
  let onEvent: ((e: ClaudeEvent) => void) | undefined;
  const before = new Set(running);
  const done = claudeRun({
    program: PROGRAM,
    cwd: dir,
    env: planEnv({ TACHI_TEST_STANDIN_CLAUDE: mode, ...o.env }),
    run: { kind: o.kind ?? "reader", task: o.task ?? TASK, cap: o.cap },
    signal: o.signal,
    onEvent: (e) => {
      events.push(e);
      onEvent?.(e);
    },
  });
  const child = [...running].find((c) => !before.has(c) && c.spawnargs.includes(STANDIN));
  if (child?.pid !== undefined) {
    const pid = child.pid;
    onTestFinished(() => {
      if (alive(pid)) process.kill(pid);
    });
  }
  return { dir, done, events, child, on: (f: (e: ClaudeEvent) => void) => (onEvent = f) };
}

// Ends with the stand-in's process gone and out of the running set.
async function ended(s: { done: Promise<ClaudeRunEnd>; child?: ChildProcess }) {
  const end = await s.done;
  expect(s.child?.pid).toBeTypeOf("number");
  expect(alive(s.child!.pid!)).toBe(false);
  expect(running.has(s.child!)).toBe(false);
  return end;
}
const failed = (end: ClaudeRunEnd) => (end.kind === "failed" ? end.why : `not a failure: ${end.kind}`);

describe("claudeRun, a run that ends by itself", () => {
  it("gives a success's answer and cost, having started", async () => {
    const end = await ended(start(""));
    expect(end).toEqual({ kind: "answer", answer: "hello", cost: 0.0012, started: true, allowance: {} });
  });

  it("hands on each event in order", async () => {
    const s = start("talk");
    await ended(s);
    expect(s.events.map((e) => e.kind)).toEqual(["start", "message", "message", "toolResult", "message", "result"]);
  });

  it("gives the allowance figures last seen", async () => {
    const end = await ended(start("rate-limit"));
    expect(end).toMatchObject({ kind: "answer", allowance: { fiveHour: 0.25, sevenDay: 0.5 } });
  });

  it("starts it in the given folder with step 3's arguments, and the plan run's environment has no key", async () => {
    const log = path.join(tempDir("tachi-claude-log-"), "log.jsonl");
    const s = start("", { env: { TACHI_TEST_STANDIN_CLAUDE_LOG: log, ANTHROPIC_API_KEY: FAKE_KEY } });
    await ended(s);
    const text = readFileSync(log, "utf8");
    // Checked as true or false, so a failure can never print a value.
    expect(text.includes(FAKE_KEY)).toBe(false);
    type Line = { args: string[]; cwd: string; env: string[]; fakeKey: string };
    const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l) as Line);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.args).toEqual(runArgs({ kind: "reader", task: TASK }));
    expect(realpathSync(lines[0]!.cwd)).toBe(realpathSync(s.dir));
    expect(lines[0]!.fakeKey).toBe("no");
    expect(lines[0]!.env.some((n) => n.toUpperCase() === "ANTHROPIC_API_KEY")).toBe(false);
  });

  it("starts it with the environment given, a key form's key included", async () => {
    const log = path.join(tempDir("tachi-claude-log-"), "log.jsonl");
    const made = workerEnv("key", { ...own(), TACHI_TEST_STANDIN_CLAUDE_LOG: log, ANTHROPIC_API_KEY: FAKE_KEY });
    if (!("env" in made)) throw new Error("the key was given");
    const end = await claudeRun({
      program: PROGRAM,
      cwd: tempDir("tachi-claude-"),
      env: made.env,
      run: { kind: "hostWriter", task: TASK },
    });
    expect(end.kind).toBe("answer");
    const line = JSON.parse(readFileSync(log, "utf8")) as { args: string[]; fakeKey: string };
    expect(line.fakeKey).toBe("yes");
    expect(line.args).toEqual(runArgs({ kind: "hostWriter", task: TASK }));
  });

  it("reads an event whole when error output was written in the middle of its line", async () => {
    const end = await ended(start("split-line"));
    expect(end).toMatchObject({ kind: "answer", answer: "hello" });
  });

  it("gives W100d for an error result, with its cost", async () => {
    const end = await ended(start("error"));
    expect(failed(end)).toBe("Claude Code reported an error: Made-up API error");
    expect(end).toMatchObject({ cost: 0, started: true });
  });

  it("gives the money-cap stop as a failure that still carries its cost", async () => {
    const end = await ended(start("budget", { cap: UNITS_PER_DOLLAR / 20 }));
    expect(failed(end)).toBe("Claude Code reported an error: Reached maximum budget ($0.05)");
    expect(end.cost).toBe(0.0006);
  });

  it("gives W100e with no result and no error output, and the cost not reported", async () => {
    const end = await ended(start("no-result"));
    expect(failed(end)).toBe("Claude Code ended without an answer (exit code 1)");
    expect(end).toMatchObject({ cost: "not reported", started: true });
  });

  it("gives W100e with the last error lines of an output longer than the limit, never the first", async () => {
    const end = await ended(start("flood"));
    const why = failed(end);
    const head = "Claude Code ended without an answer (exit code 1): ";
    expect(why.startsWith(head)).toBe(true);
    const lines = why.slice(head.length).split("\n");
    expect(lines.every((l) => /^made-up error line \d+$/.test(l))).toBe(true);
    const numbers = lines.map((l) => Number(l.slice("made-up error line ".length)));
    expect(numbers).toEqual(numbers.map((_, i) => numbers[0]! + i));
    expect(numbers[0]).toBeGreaterThan(1);
    // The stand-in wrote lines until it had passed the limit: the last one is the newest it wrote.
    const written = numbers.at(-1)!;
    const all = Array.from({ length: written }, (_, n) => `made-up error line ${n + 1}\n`).join("");
    expect(all.length).toBeGreaterThan(MAX_TOOL_OUTPUT);
    expect(all.length - `made-up error line ${written}\n`.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(`${lines.join("\n")}\n`.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(end.cost).toBe("not reported");
  });
});

describe("claudeRun's start-up check", () => {
  it("stops a run started with a tool it was not given (W100a), leaving no process", async () => {
    const end = await ended(start("extra-tool"));
    expect(failed(end)).toBe("Claude Code started with tools it was not given (WebFetch), so it was stopped");
    expect(end).toMatchObject({ started: true, cost: "not reported" });
  });

  it("stops a run started with an MCP server (W100b), leaving no process", async () => {
    const end = await ended(start("mcp-server"));
    expect(failed(end)).toBe("Claude Code started with MCP servers or tools (made-up server), so it was stopped");
  });

  it("stops a run started with an mcp__ tool (W100b), leaving no process", async () => {
    const end = await ended(start("mcp-tool"));
    expect(failed(end)).toBe("Claude Code started with MCP servers or tools (mcp__made_up__lookup), so it was stopped");
  });

  // The stand-in has no server without a name, so a script the test writes prints the start-up event (answers.md, 25).
  async function withServers(mcp_servers: unknown, tools = ["Glob", "Grep", "Read"]) {
    const dir = tempDir("tachi-claude-");
    const script = path.join(dir, "servers.mjs");
    const init = { type: "system", subtype: "init", tools, mcp_servers };
    const result = { type: "result", is_error: false, result: "hello", total_cost_usd: 0.0012 };
    writeFileSync(script, `for (const e of ${JSON.stringify([init, result])}) console.log(JSON.stringify(e));\n`);
    const run = { kind: "reader", task: TASK } as const;
    const end = await claudeRun({ program: { file: process.execPath, args: [script] }, cwd: dir, env: own(), run });
    expect(end.started).toBe(true);
    return failed(end);
  }

  it("names only the MCP servers that have a name (W100b), and stops a run with none named (W100c)", async () => {
    const both = [{ status: "connected" }, { name: "made-up one" }, "made-up"];
    const named = "Claude Code started with MCP servers or tools (made-up one), so it was stopped";
    expect(await withServers(both)).toBe(named);
    const none = "Claude Code did not report its tools before it began, so it was stopped";
    for (const nameless of [[{ status: "connected" }], ["made-up"], [null, { name: 7 }], [{ name: "" }]]) {
      expect(await withServers(nameless)).toBe(none);
    }
  });

  // An mcp__ tool was reported, so W100c's "did not report its tools" would be false (answers.md, 26).
  it("names the mcp__ tools (W100b) when no MCP server has a name", async () => {
    const tools = ["Glob", "Grep", "Read", "mcp__made_up__lookup"];
    const named = "Claude Code started with MCP servers or tools (mcp__made_up__lookup), so it was stopped";
    expect(await withServers([{ status: "connected" }], tools)).toBe(named);
    expect(await withServers([{ status: "connected" }, { name: "" }], tools)).toBe(named);
  });

  it("gives W100c, never a success, for a malformed start-up event, output before it, or none", async () => {
    for (const mode of ["no-tools", "tools-not-list", "mcp-not-list", "output-first", "no-start"]) {
      const s = start(mode);
      const end = await ended(s);
      const why = "Claude Code did not report its tools before it began, so it was stopped";
      expect([mode, failed(end)]).toEqual([mode, why]);
      expect(s.events.some((e) => e.kind === "result")).toBe(false);
    }
  });
});

describe("claudeRun, a start the system refuses", () => {
  it("gives W100f and never started for a program path that does not exist", async () => {
    const file = path.join(tempDir("tachi-claude-"), "not-there.exe");
    const before = new Set(running);
    const run = { kind: "reader", task: TASK } as const;
    const end = await claudeRun({ program: { file, args: [] }, cwd: tempDir("tachi-claude-"), env: own(), run });
    expect(end).toEqual({
      kind: "failed",
      why: `Claude Code could not be started (spawn ${file} ENOENT)`,
      cost: "not reported",
      started: false,
      allowance: {},
    });
    expect([...running].filter((c) => !before.has(c))).toEqual([]);
  });

  it("gives W100f and never started when the arguments cannot be passed at all", async () => {
    const run = { kind: "reader", task: "a\0b" } as const;
    const end = await claudeRun({ program: PROGRAM, cwd: tempDir("tachi-claude-"), env: own(), run });
    expect(end).toMatchObject({ kind: "failed", started: false, cost: "not reported" });
    expect(failed(end).startsWith("Claude Code could not be started (")).toBe(true);
  });
});

describe("claudeRun's stop", () => {
  it("kills the stand-in and the child it started, and ends as stopped", async () => {
    const stop = new AbortController();
    const pidFile = path.join(tempDir("tachi-claude-pid-"), "pid");
    const s = start("child", { env: { TACHI_TEST_STANDIN_CLAUDE_FILE: pidFile }, signal: stop.signal });
    let grandchild = 0;
    s.on((e) => {
      if (e.kind !== "message") return;
      grandchild = Number(readFileSync(pidFile, "utf8"));
      expect(alive(grandchild)).toBe(true);
      onTestFinished(() => {
        if (alive(grandchild)) process.kill(grandchild);
      });
      stop.abort();
    });
    const end = await ended(s);
    expect(end).toEqual({ kind: "stopped", cost: "not reported", started: true, allowance: {} });
    expect(grandchild).toBeGreaterThan(0);
    expect(alive(grandchild)).toBe(false);
  });

  it("starts nothing when stopped before it began", async () => {
    const stop = new AbortController();
    stop.abort();
    const s = start("", { signal: stop.signal });
    expect(s.child).toBeUndefined();
    expect(await s.done).toEqual({ kind: "stopped", cost: "not reported", started: false, allowance: {} });
  });
});

describe("claudeProgram", () => {
  const windows = process.platform === "win32";
  it("gives claude by its full path from PATH, with no arguments of its own", () => {
    const dir = path.join(tempDir("tachi-claude-path-"), "bin");
    mkdirSync(dir);
    writeFileSync(path.join(dir, windows ? "claude.exe" : "claude"), "");
    expect(claudeProgram({ PATH: dir })).toEqual({ file: path.join(dir, windows ? "claude.exe" : "claude"), args: [] });
  });

  it("gives nothing when it is not on PATH, and on Windows for a claude.cmd alone", () => {
    const dir = tempDir("tachi-claude-path-");
    if (windows) writeFileSync(path.join(dir, "claude.cmd"), "");
    expect(claudeProgram({ PATH: dir })).toBeUndefined();
    expect(claudeProgram({})).toBeUndefined();
  });
});

// Step 7: a whole launch with the stand-ins registered (tests/standin/register.mjs) gets the stand-in program finder.
describe("the stand-ins' resolve hook", () => {
  it("swaps the build's claudeProgram module for the stand-in's, and leaves any other module alone", async () => {
    const before = process.env.TACHI_TEST_BUILD;
    onTestFinished(() => {
      if (before === undefined) delete process.env.TACHI_TEST_BUILD;
      else process.env.TACHI_TEST_BUILD = before;
    });
    const build = `${pathToFileURL(path.resolve("made-up-build")).href}/`;
    process.env.TACHI_TEST_BUILD = build;
    const { resolve } = await import(pathToFileURL(path.resolve("tests/standin/hooks.mjs")).href);
    const from = (url: string) =>
      resolve("./x.js", { parentURL: new URL("cli.js", build).href }, async () => ({ url, format: "module" }));
    expect(await from(new URL("workers/claudeProgram.js", build).href)).toEqual({
      url: pathToFileURL(path.resolve("tests/standin/claudeProgram.mjs")).href,
      format: "module",
      shortCircuit: true,
    });
    for (const other of ["workers/claudeRun.js", "workers/claudeProgram.ts", "cli.js"]) {
      const url = new URL(other, build).href;
      expect(await from(url)).toEqual({ url, format: "module" });
    }
    const elsewhere = pathToFileURL(path.resolve("other-build/workers/claudeProgram.js")).href;
    expect(await from(elsewhere)).toEqual({ url: elsewhere, format: "module" });
  });
});
