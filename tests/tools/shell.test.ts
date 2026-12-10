import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget } from "../../src/core/budget.js";
import { type GateOptions, type Mode, PermissionGate } from "../../src/core/permissions.js";
import { Session } from "../../src/core/session.js";
import { type CommandTask, Tasks } from "../../src/core/tasks.js";
import type { ExecResult, Running } from "../../src/exec/executor.js";
import { shellFor } from "../../src/exec/local.js";
import { CommandLog } from "../../src/exec/log.js";
import { HEADLESS_LIMIT, MOST_TIMEOUT, shellTools } from "../../src/tools/commands.js";
import type { ToolContext } from "../../src/tools/tool.js";
import { Bus, callTool, FakeProvider, reply, standInRun, tempContext } from "../helpers.js";

// The shell tool as cli.tsx makes it, over a task list of its own for each call (background commands plan, Task 5).
const shellToolOf = (shell: string, ctx: ToolContext) =>
  shellTools(new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx }), { shell, headless: false })[0]!;
const shellTool = { run: (input: unknown, ctx: ToolContext) => shellToolOf(shellFor().name, ctx).run(input, ctx) as Promise<string> };

// `echo` and `exit` behave the same in sh and PowerShell.
describe("shell tool", () => {
  // In the box commands run in bash, whatever the host (Task 16), and the model is told so.
  it("names the shell it is made for", async () => {
    expect(shellToolOf("bash", await tempContext()).spec.description).toMatch(/^Run a command with bash in the project root and return its output\. /);
  });

  it("returns the output of a command", async () => {
    const ctx = await tempContext();
    const out = await shellTool.run({ command: "echo hi" }, ctx);
    expect(out).toContain("exit code: 0");
    expect(out).toContain("hi");
  });

  it("treats a non-zero exit as an error", async () => {
    const ctx = await tempContext();
    await expect(shellTool.run({ command: "exit 3" }, ctx)).rejects.toThrow("exit code: 3");
  });

  it("puts stderr before stdout, so a long stdout cannot push the errors out of the cut", async () => {
    const ctx = await tempContext();
    const out = await shellTool.run({ command: "echo hi" }, ctx);
    expect(out.indexOf("--- stderr ---")).toBeLessThan(out.indexOf("--- stdout ---"));
    expect(out.indexOf("exit code: 0")).toBe(0);
  });

  it("says which signal killed a command instead of a null exit code", async () => {
    const ctx = await tempContext();
    const executor = { ...ctx.executor, start: () => standInRun(Promise.resolve({ code: null, signal: "SIGKILL" as const, stdout: "", stderr: "" })) };
    const run = shellTool.run({ command: "sleep 100" }, { ...ctx, executor });
    await expect(run).rejects.toThrow("killed by SIGKILL");
    await expect(run).rejects.not.toThrow("exit code");
  });

  it("always asks in project mode", async () => {
    const ctx = await tempContext("project", [true]);
    await shellTool.run({ command: "echo hi" }, ctx);
    expect(ctx.asked).toEqual(["run: echo hi"]);
  });
});

// Release 12a plan, step 26: the three tools' whole descriptions for the host's shell and the box's bash, copied from
// what the code gave before the -p sentence was added, so a change anywhere else in them shows.
describe("the shell tools' whole descriptions (release 12a plan, step 26)", () => {
  const described = (shell: string) =>
    `Run a command with ${shell} in the project root and return its output. A command still running after "timeout" ` +
    "milliseconds (120000 when not given, at most 600000) moves to the background, unless it starts with sleep. With " +
    '"background": true it starts in the background at once, for a dev server, a watch build or a long test run; ' +
    "read its output with shell_output and stop it with stop_task. You are told when a background command ends.";
  const OUTPUT =
    "Read what a background command has printed since you last read it, and whether it has ended. Give its id, such " +
    "as t4.";
  const STOP = "Stop a background command or a background subagent by its id, such as t4.";
  const tasksOf = (ctx: ToolContext) =>
    new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx });

  it.each([shellFor("win32").name, shellFor("linux").name, "bash"])("with %s, in a window", async (shell) => {
    const specs = shellTools(tasksOf(await tempContext()), { shell, headless: false }).map((t) => t.spec);
    expect(specs.map((s) => [s.name, s.description])).toEqual([
      ["shell", described(shell)],
      ["shell_output", OUTPUT],
      ["stop_task", STOP],
    ]);
  });

  // W59 (release 12a plan, section 3.16; answers.md item 21, the user's wording), word for word, its figures
  // HEADLESS_LIMIT and MOST_TIMEOUT as they are today; and built from the two constants, so a changed one changes it.
  const W59 =
    'In this run a command in the background is stopped 600000 milliseconds after it went there, or, if it was ' +
    'started with "background": true and a "timeout", after that timeout (up to 7200000).';
  const fromConstants =
    `In this run a command in the background is stopped ${HEADLESS_LIMIT} milliseconds after it went there, or, if ` +
    `it was started with "background": true and a "timeout", after that timeout (up to ${MOST_TIMEOUT}).`;

  it.each([shellFor("win32").name, shellFor("linux").name, "bash"])("with %s, under -p, adds W59 to the shell " +
    "tool's description alone", async (shell) => {
    expect(fromConstants).toBe(W59);
    const specs = shellTools(tasksOf(await tempContext()), { shell, headless: true }).map((t) => t.spec);
    expect(specs.map((s) => [s.name, s.description])).toEqual([
      ["shell", `${described(shell)} ${fromConstants}`],
      ["shell_output", OUTPUT],
      ["stop_task", STOP],
    ]);
  });
});

// Release 12a plan, step 26: W59's figures, through the tool itself, with the -p limits cli.tsx gives the task list.
// The executor is a stand-in whose run ends only when it is stopped, so no command here runs; the clock is a fake one.
describe("the shell tool's background time limits under -p (release 12a plan, step 26)", () => {
  async function withLimits() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const ctx = await tempContext();
    let end!: (r: ExecResult) => void;
    const done = new Promise<ExecResult>((r) => (end = r));
    const stop = vi.fn(() => end({ code: null, signal: "SIGKILL", stdout: "", stderr: "" }));
    const run: Running = { log: new CommandLog(), done, stop };
    const limits = { started: HEADLESS_LIMIT, moved: HEADLESS_LIMIT, most: MOST_TIMEOUT };
    const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [],
      ctx, limits });
    const [shell] = shellTools(tasks, { shell: "bash", headless: true });
    return { tasks, shell: shell!, stop, ctx: { ...ctx, executor: { ...ctx.executor, start: () => run } } };
  }

  // A timeout longer than HEADLESS_LIMIT, so the timeout is seen to be the limit (a test value).
  it('stops a command started with "background": true and a "timeout" when that timeout has passed, not ' +
    "before", async () => {
    const { tasks, shell, stop, ctx } = await withLimits();
    const timeout = 3_600_000;
    const started = await shell.run({ command: "npm test", background: true, timeout }, ctx);
    expect(started).toBe("Started t1 in the background.");
    vi.advanceTimersByTime(timeout - 1);
    expect(stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await (tasks.get("t1") as CommandTask).done;
    expect((tasks.get("t1") as CommandTask).stoppedBy).toBe("limit");
  });

  // A foreground timeout of 1 s (a test value): the command moves at it, and its limit counts from the move.
  it("stops a foreground command moved to the background at its timeout HEADLESS_LIMIT after the move, not " +
    "before", async () => {
    const { tasks, shell, stop, ctx } = await withLimits();
    const call = shell.run({ command: "npm run dev", timeout: 1000 }, ctx);
    while (!tasks.holding) await new Promise((r) => setImmediate(r)); // its timer is set once the wait starts
    vi.advanceTimersByTime(1000);
    expect(await call).toBe("Command did not complete within its 1s timeout and was moved to the background as t1.");
    vi.advanceTimersByTime(HEADLESS_LIMIT - 1);
    expect(stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await (tasks.get("t1") as CommandTask).done;
    expect((tasks.get("t1") as CommandTask).stoppedBy).toBe("limit");
  });
});

// Release 7 plan, Task 8: the tool gives the gate its command, which the dangerous-command check reads. The executor is a
// stand-in that records what it was given, so no command here runs.
describe("shell tool and the dangerous-command check", () => {
  const push = "git push --force";
  const danger = "rewriting or deleting git history";
  async function withFake(mode: Mode, answer: boolean, refusal?: string, options?: GateOptions) {
    const ctx = await tempContext();
    const ran: string[] = [];
    const warned: (string[] | undefined)[] = [];
    const ask = async (_summary: string, _detail?: string, _owner?: unknown, _plain?: boolean, warnings?: string[]) => (warned.push(warnings), answer);
    const gate = new PermissionGate(mode, ask, refusal, { root: ctx.root, ...options });
    const ok = { code: 0, signal: null, stdout: "", stderr: "" };
    const executor = { ...ctx.executor, start: (command: string) => (ran.push(command), standInRun(Promise.resolve(ok))) };
    return { ctx: { ...ctx, gate, executor }, ran, warned };
  }

  it.each(["ask", "project"] as const)("in %s, asks with the danger's red line, and runs the command only once allowed", async (mode) => {
    const yes = await withFake(mode, true);
    await shellTool.run({ command: push }, yes.ctx);
    expect(yes.warned).toEqual([[`Danger: ${danger}: ${push}`]]);
    expect(yes.ran).toEqual([push]);
    const no = await withFake(mode, false);
    await expect(shellTool.run({ command: push }, no.ctx)).rejects.toThrow(`The user declined: run: ${push}`);
    expect(no.ran).toEqual([]);
  });

  it("refuses a dangerous command in never, and runs nothing", async () => {
    const { ctx, ran, warned } = await withFake("never", true);
    await expect(shellTool.run({ command: push }, ctx)).rejects.toThrow(`Not allowed: this command matches the dangerous-command check (${danger}: ${push}).`);
    expect(ran).toEqual([]);
    expect(warned).toEqual([]);
  });

  it("refuses a dangerous command in -p mode, and runs nothing", async () => {
    const { ctx, ran } = await withFake("project", false, "Not allowed in -p mode, where nobody can approve it", { headless: true });
    await expect(shellTool.run({ command: push }, ctx)).rejects.toThrow(`Not allowed: this command matches the dangerous-command check (${danger}: ${push}).`);
    expect(ran).toEqual([]);
  });
});

// Release 12a plan, step 17: a command asks the budget controller just before it starts, after its permission, and one
// handed to the task list while a hard stop is in force is stopped there at once. The executor is a stand-in, so no
// command here runs.
describe("shell tool and the budget (release 12a plan, step 17)", () => {
  const ok: ExecResult = { code: 0, signal: null, stdout: "", stderr: "" };
  const UNKNOWN = "a request's charge was not reported, and the cost limit cannot be counted on alone";
  const tasksOf = (ctx: ToolContext, budget: Budget) =>
    new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx, budget });

  // The session is given no controller of its own here, so its gate does not ask again at the yes (step 15): the shell
  // tool's own ask is the one that refuses, and the session's catch makes it W28.
  it.each([false, true])("starts nothing when the run went onto the unknown path while the permission question was " +
    "open (background: %s), the call's result W28", async (background) => {
    const budget = new Budget({ limits: { cost: 1_000_000 }, setTimer: () => 0, clearTimer: () => {} });
    const ctx = await tempContext();
    const started: string[] = [];
    const executor = { ...ctx.executor, start: (command: string) => (started.push(command), standInRun(Promise.resolve(ok))) };
    const gate = new PermissionGate("ask", async () => (budget.settle("unknown"), true));
    const [shell] = shellTools(tasksOf(ctx, budget), { shell: "bash", headless: false });
    const lead = new FakeProvider("a", [callTool("c1", "shell", { command: "npm test", background }), reply("done")]);
    const session = new Session({ lead, tools: [shell!], system: "t", ctx: { ...ctx, gate, executor }, bus: new Bus() });
    await session.send("go");
    const outputs = session.messages[2]!.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
    expect([outputs, started]).toEqual([[`Not run: ${UNKNOWN}.`], []]);
  });

  it("stops a foreground command moved to the background in the same moment a hard stop fires, recording W32 and " +
    "starting no turn", async () => {
    const budget = new Budget({ limits: { cost: 100 }, setTimer: () => 0, clearTimer: () => {} });
    const ctx = await tempContext();
    const tasks = tasksOf(ctx, budget);
    budget.addStopper(() => tasks.budgetStop(budget.snapshot().blocked!));
    let end!: (r: ExecResult) => void;
    const done = new Promise<ExecResult>((r) => (end = r));
    const stop = vi.fn(() => end({ code: null, signal: "SIGKILL", stdout: "", stderr: "" }));
    const run: Running = { log: new CommandLog(), done, stop };
    const executor = { ...ctx.executor, start: () => run };
    const [shell] = shellTools(tasks, { shell: "bash", headless: false });
    // The turn's signal carries the budget's stop, as the session's does (step 15).
    const call = shell!.run({ command: "npm run dev" }, { ...ctx, executor, signal: budget.signal });
    await vi.waitFor(() => expect(tasks.holding).toBeDefined());
    tasks.moveForeground();
    budget.settle({ units: 100 });
    expect(await call).toBe("Moved to the background as t1 by the user.");
    const t = tasks.get("t1") as CommandTask;
    expect([stop.mock.calls.length, t.state, tasks.running, tasks.wakes()]).toEqual([1, "stopped", 0, false]);
    await t.done;
    expect(tasks.take()).toEqual(["Background command t1 (npm run dev) was stopped: the cost limit ran out."]);
  });
});
