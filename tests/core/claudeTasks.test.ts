import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, BudgetRefusal, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { PermissionGate } from "../../src/core/permissions.js";
import { Stats } from "../../src/core/stats.js";
import { type Result, type SubagentTask, Tasks } from "../../src/core/tasks.js";
import { readTranscript, Transcript } from "../../src/core/transcript.js";
import type { Provider } from "../../src/core/types.js";
import { type Kit, mergeCopy } from "../../src/core/writer.js";
import { conflictOff, NOT_MERGED, nothingMerged, WHERE } from "../../src/core/writerText.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace, running } from "../../src/exec/local.js";
import type { Servers } from "../../src/mcp/servers.js";
import { keptCopies } from "../../src/sandbox/writerCopy.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { AUTH_STATUS_ARGS, runArgs } from "../../src/workers/claudeArgs.js";
import type { Program } from "../../src/workers/claudeProgram.js";
import { asideCounted, keyCost, NOT_HANDED, nothingLeft, planList, RUN_COST, workerName } from "../../src/workers/claudeText.js";
import { Bus, FakeProvider, fileTempDir, reply, tempDir, ZERO } from "../helpers.js";

// Release 12c plan, step 9: Claude Code tasks on the host, through Tasks, on the stand-in `claude`
// (tests/standin/claude.mjs) and a real Budget. The program each task starts is Node and a small script of this file's,
// which answers the sign-in check as the real program would for the environment it was given (api_key when it holds
// ANTHROPIC_API_KEY, the plan otherwise) and then hands everything else to the stand-in unchanged. Its own variables:
// TACHI_TEST_TASKS_AUTH, another sign-in answer (a stand-in auth mode); TACHI_TEST_TASKS_HOLD, a file the sign-in check
// waits for, after writing a file of that name with ".seen" added; TACHI_TEST_TASKS_FIRST, a file a run writes in its
// working folder before the stand-in starts; TACHI_TEST_TASKS_LONG, a run that answers with that many characters.

afterEach(() => vi.unstubAllEnvs());

const STANDIN = path.resolve("tests/standin/claude.mjs");
// The stand-in's made-up key (FAKE_KEY in tests/standin/claude.mjs).
const FAKE_KEY = "made-up-key-for-the-claude-stand-in";
const U = UNITS_PER_DOLLAR;
// A time limit far beyond any test's run, for the cases that need one set beside another limit (W98e).
const HOUR = 3_600_000;
const TASK = "Read a.txt";

const script = (standin: string) => `
import { existsSync, watch, writeFileSync } from "node:fs";
import path from "node:path";
const env = process.env;
const auth = process.argv[2] === "auth";
const appears = (name) =>
  new Promise((resolve) => {
    const watcher = watch(path.dirname(name), () => look());
    const look = () => {
      if (!existsSync(name)) return;
      watcher.close();
      resolve();
    };
    look();
  });
if (auth) {
  if (env.TACHI_TEST_TASKS_HOLD) {
    writeFileSync(env.TACHI_TEST_TASKS_HOLD + ".seen", "");
    await appears(env.TACHI_TEST_TASKS_HOLD);
  }
  env.TACHI_TEST_STANDIN_CLAUDE = env.TACHI_TEST_TASKS_AUTH ?? (env.ANTHROPIC_API_KEY ? "auth-api-key" : "auth-plan");
} else if (env.TACHI_TEST_TASKS_FIRST) writeFileSync(env.TACHI_TEST_TASKS_FIRST, "made-up first\\n");
if (!auth && env.TACHI_TEST_TASKS_LONG) {
  const args = process.argv.slice(2);
  const tools = args[args.indexOf("--tools") + 1].split(",");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools, mcp_servers: [] }) + "\\n");
  const result = "x".repeat(Number(env.TACHI_TEST_TASKS_LONG));
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result, total_cost_usd: 0.0012 }) + "\\n");
} else await import(${JSON.stringify(standin)});
`;

let PROGRAM: Program;
beforeAll(() => {
  const file = path.join(fileTempDir("tachi-claude-tasks-program-"), "claude.mjs");
  writeFileSync(file, script(pathToFileURL(STANDIN).href));
  PROGRAM = { file: process.execPath, args: [file] };
});

// The test's own environment without a key or the stand-in's and this file's variables, so only what a test gives
// reaches the program.
const theirs = /^(anthropic_api_key|tachi_test_standin_claude.*|tachi_test_tasks_.*)$/i;
const own = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !theirs.test(k)));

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

// Resolves once `cond` holds, looked at now and at each change of the task list; the test's own time limit bounds it.
const until = (bus: Bus, cond: () => boolean) =>
  new Promise<void>((resolve) => {
    const look = () => {
      if (!cond()) return;
      bus.off("tasks", look);
      resolve();
    };
    bus.on("tasks", look);
    look();
  });
// Resolves once `name` is there, told by a watch on its folder.
const appears = (name: string) =>
  new Promise<void>((resolve) => {
    const watcher = watch(path.dirname(name), () => look());
    const look = () => {
      if (!existsSync(name)) return;
      watcher.close();
      resolve();
    };
    look();
  });

type LogLine = { args: string[]; cwd: string; env: string[]; fakeKey: string };

// A project with a.txt, and Tasks whose Claude Code tasks start the program above with the environment `env`, read at
// each task's start, so a test may change it between tasks. Its writers merge for real (mergeCopy, in project mode,
// asking nobody), `merge` wrapping it when given. `file`: the stand-in's file (the "wait-file" mode's, the "child"
// mode's pid). Everything still running when the test ends is stopped, and waited for.
function world(o: {
  mode?: string;
  env?: Record<string, string>;
  budget?: Budget;
  max?: number;
  fallback?: Provider;
  transcript?: () => Transcript | undefined;
  mcp?: Servers;
  merge?: (merge: Kit["merge"], project: string) => Kit["merge"];
  noProgram?: true;
} = {}) {
  const top = tempDir("tachi-claude-tasks-");
  const project = path.join(top, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "one\ntwo\nthree\n");
  const data = path.join(top, "data");
  vi.stubEnv("TACHI_DATA_DIR", data);
  const log = path.join(top, "log.jsonl");
  const file = path.join(top, "go");
  const env: NodeJS.ProcessEnv = {
    ...own(),
    ANTHROPIC_API_KEY: FAKE_KEY,
    TACHI_TEST_STANDIN_CLAUDE: o.mode ?? "",
    TACHI_TEST_STANDIN_CLAUDE_LOG: log,
    TACHI_TEST_STANDIN_CLAUDE_FILE: file,
    ...o.env,
  };
  const bus = new Bus();
  const stats = new Stats(bus);
  const usage: unknown[] = [];
  bus.on("usage", (u) => void usage.push(u));
  const gate = new PermissionGate("project", async () => true, undefined, { root: project });
  const real: Kit["merge"] = (copy, answer, w) =>
    mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {} });
  const kit: Kit = { folder: project, data, session: () => "s1", tools: WRITER_TOOLS, instructions: "", merge: o.merge ? o.merge(real, project) : real };
  const tasks = new Tasks({
    bus,
    max: o.max ?? 8,
    worker: () => new FakeProvider("w", [reply("a subagent's answer")]),
    system: "sub",
    tools: SUBAGENT_TOOLS,
    ctx: { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate },
    kit,
    env,
    claudeProgram: () => (o.noProgram ? undefined : PROGRAM),
    ...(o.budget ? { budget: o.budget } : {}),
    ...(o.fallback ? { fallback: o.fallback } : {}),
    ...(o.transcript ? { transcript: o.transcript } : {}),
    ...(o.mcp ? { mcp: o.mcp } : {}),
  });
  onTestFinished(async () => {
    tasks.close();
    await tasks.finishing();
  });
  const lines = (): LogLine[] => (existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as LogLine) : []);
  const runs = () => lines().filter((l) => l.args[0] !== "auth");
  // The stand-in run of a task now running, by its arguments: the sign-in check's process has none of a run's.
  const process_ = () => [...running].find((c) => c.spawnargs.includes(PROGRAM.args[0]!) && c.spawnargs.includes("-p"));
  return { top, project, data, log, file, env, bus, stats, usage, tasks, lines, runs, runProcess: process_, copyOf: (id = "t1") => path.join(data, "writers", "s1", id) };
}
type World = ReturnType<typeof world>;

const plan = { form: "plan" as const };
const key = { form: "key" as const };
type Worker = typeof plan | typeof key;
const reader = (w: World, worker: Worker = plan, o: { background?: boolean; signal?: AbortSignal; task?: string } = {}) =>
  w.tasks.start(o.task ?? TASK, { description: "look", background: o.background ?? false, worker, ...(o.signal ? { signal: o.signal } : {}) });
const writer = (w: World, worker: Worker = plan, o: { background?: boolean } = {}) =>
  w.tasks.start("Change a.txt", { description: "edit", background: o.background ?? false, worker, writes: true });

// W101 after the answer, its time as written in the line (under a second, or whole seconds).
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const after = (worker: string, cost: string) => new RegExp(`\\n${esc(`[${worker} · `)}(<1s|\\d+s) · ${esc(`${cost}]`)}$`);
// The stand-in's reported cost, 0.0012 dollars, in units, and its usage.
const COST = 1_200_000;
const TOKENS = { input: 4, output: 20, cacheRead: 9000, cacheWrite: 300 };

describe("a Claude Code reader on the host", () => {
  it("gives its answer and W101a, the plan's figure on the task, the budget's spending unchanged and no usage event", async () => {
    const budget = new Budget();
    const w = world({ budget });
    const t = reader(w);
    expect([t.model, t.claude]).toEqual(["claude-code", "plan"]);
    const r = await t.done;
    expect(r.state).toBe("done");
    expect(r.text).toMatch(/^hello\n/);
    expect(r.text).toMatch(after(workerName("plan"), planList(COST)));
    expect([t.cost, t.costUnknown, t.output]).toEqual([0.0012, false, 20]);
    expect(budget.snapshot().cost.used).toBe(0);
    expect(w.usage).toEqual([]);
  });

  it("runs the sign-in check and then the reader's run in the project folder, with the plan's environment", async () => {
    const w = world();
    await reader(w).done;
    const lines = w.lines();
    expect(lines.map((l) => l.args)).toEqual([[...AUTH_STATUS_ARGS], runArgs({ kind: "reader", task: TASK })]);
    for (const l of lines) {
      expect(realpathSync(l.cwd)).toBe(realpathSync(w.project));
      expect(l.fakeKey).toBe("no");
    }
  });

  it("gives a named model to the run and names it in W101", async () => {
    const w = world();
    const t = w.tasks.start(TASK, { description: "look", background: false, worker: { form: "plan", model: "opus" } });
    expect(t.model).toBe("claude-code:opus");
    const r = await t.done;
    expect(w.runs()[0]!.args).toEqual(runArgs({ kind: "reader", task: TASK, model: "opus" }));
    expect(r.text).toMatch(after(workerName("plan", "opus"), planList(COST)));
  });

  it("ends an answer longer than the output limit with W101, in the result and in the background inbox", async () => {
    const w = world({ env: { TACHI_TEST_TASKS_LONG: String(MAX_TOOL_OUTPUT + 1000) } });
    const fore = await reader(w).done;
    expect(fore.text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(fore.text).toContain("\n[cut: ");
    expect(fore.text).toMatch(after(workerName("plan"), planList(COST)));
    const back = reader(w, plan, { background: true });
    await back.done;
    const [line] = w.tasks.take();
    expect(line).toBe(`Background task ${back.id} (look) finished:\n${back.answer}`);
    expect(line).toMatch(after(workerName("plan"), planList(COST)));
  });

  it("keeps its text, calls and results as its messages, in order, its latest call, tokens and allowance", async () => {
    const w = world({ mode: "talk" });
    const t = reader(w);
    await t.done;
    const call = { type: "tool_call", id: "toolu_made_up", name: "Read", input: { file_path: "hello.txt" } };
    expect(t.messages).toEqual([
      { role: "assistant", parts: [{ type: "text", text: "I will read hello.txt." }] },
      { role: "assistant", parts: [call] },
      { role: "user", parts: [{ type: "tool_result", callId: "toolu_made_up", output: "1\thello world\n2\t", isError: false }] },
      { role: "assistant", parts: [{ type: "text", text: "hello" }] },
    ]);
    expect(t.lastTool).toEqual({ name: "Read", input: { file_path: "hello.txt" } });
    expect(t.output).toBe(20);
    w.env.TACHI_TEST_STANDIN_CLAUDE = "rate-limit";
    const u = reader(w);
    await u.done;
    expect(u.allowance).toEqual({ fiveHour: 0.25, sevenDay: 0.5 });
  });

  it("records no fallback for it, though the session has one", async () => {
    const w = world({ mode: "wait-file", fallback: new FakeProvider("fb", []) });
    const t = reader(w);
    await until(w.bus, () => t.messages.length > 0);
    expect(w.tasks.takingPart()).toEqual(["claude-code"]);
    writeFileSync(w.file, "");
    await t.done;
  });

  it("runs two started together within --max-tasks", async () => {
    const w = world({ mode: "wait-file", max: 2 });
    const [a, b] = [reader(w), reader(w)];
    await until(w.bus, () => a.messages.length > 0 && b.messages.length > 0);
    expect([a.state, b.state, w.runs().length]).toEqual(["running", "running", 2]);
    writeFileSync(w.file, "");
    expect([(await a.done).state, (await b.done).state]).toEqual(["done", "done"]);
  });
});

// Section 5, "How a failed or not-started task reads": the whole text, through the task's real end, in the foreground
// (the result) and in the background (the inbox's line).
describe("how a failed or not-started Claude Code task reads", () => {
  const ending = async (w: World, start: (w: World, background: boolean) => SubagentTask, background: boolean) => {
    const t = start(w, background);
    const r = await t.done;
    return { r, inbox: w.tasks.take(), id: t.id };
  };
  const failedWhy = "Claude Code reported an error: Made-up API error";
  const signIn = "Claude Code would sign in with api_key, not the Claude plan";
  const cases = [
    ["a failed reader", "error", {}, (w: World, b: boolean) => reader(w, plan, { background: b }), failedWhy, "look", false],
    ["a not-started reader", "", { TACHI_TEST_TASKS_AUTH: "auth-api-key" }, (w: World, b: boolean) => reader(w, plan, { background: b }), `t1 was not started: ${signIn}.`, "look", true],
    ["a failed writer", "error", {}, (w: World, b: boolean) => writer(w, plan, { background: b }), `${failedWhy}\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`, "edit", false],
    ["a not-started writer", "", { TACHI_TEST_TASKS_AUTH: "auth-api-key" }, (w: World, b: boolean) => writer(w, plan, { background: b }), `t1 was not started: ${signIn}.\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`, "edit", true],
  ] as const;
  it.each(cases)("%s, in the foreground", async (_name, mode, env, start, text, _description, notStarted) => {
    const w = world({ mode, env });
    const { r, inbox } = await ending(w, start, false);
    expect(r).toEqual({ state: "failed", text, ...(notStarted ? { notStarted: true } : {}) });
    expect(inbox).toEqual([]);
  });
  it.each(cases)("%s, in the background", async (_name, mode, env, start, text, description) => {
    const w = world({ mode, env });
    const { inbox } = await ending(w, start, true);
    expect(inbox).toEqual([`Background task t1 (${description}) failed: ${text}`]);
  });

  // Step 9's review fixes (answers.md 29 (a)): the program not found, or the key not set, inside Tasks ends the task as
  // not started with W98c or W98d's text, holding nothing, a reader's and a writer's.
  it.each([
    ["a reader", (w: World) => reader(w, key), ""],
    ["a writer", (w: World) => writer(w, key), `\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`],
  ] as const)("ends %s as not started when the program is not found or the key is not set", async (_name, start, after_) => {
    const budget = new Budget({ limits: { cost: 10 * U, time: HOUR } });
    const lost = world({ budget, noProgram: true });
    expect(await start(lost).done).toEqual({ state: "failed", text: `t1 was not started: ${NOT_HANDED.noProgram}.${after_}`, notStarted: true });
    const keyless = world({ budget });
    delete keyless.env.ANTHROPIC_API_KEY;
    expect(await start(keyless).done).toEqual({ state: "failed", text: `t1 was not started: ${NOT_HANDED.noKey}.${after_}`, notStarted: true });
    expect([lost.lines(), keyless.lines()]).toEqual([[], []]);
    expect(budget.snapshot()).toMatchObject({ aside: [], counted: [], keyRunning: false, cost: { used: 0 } });
  });

  it("starts no run after a wrong sign-in, and sees a sign-in changed between two tasks", async () => {
    const w = world();
    expect((await reader(w).done).state).toBe("done");
    w.env.TACHI_TEST_TASKS_AUTH = "auth-oauth-token";
    expect(await reader(w).done).toEqual({
      state: "failed",
      text: "t2 was not started: Claude Code would sign in with oauth_token, not the Claude plan.",
      notStarted: true,
    });
    expect(w.runs()).toHaveLength(1);
  });

  it("refuses the key form on the plan's sign-in with W99c", async () => {
    const w = world({ env: { TACHI_TEST_TASKS_AUTH: "auth-plan" } });
    expect((await reader(w, key).done).text).toBe("t1 was not started: Claude Code would sign in with claude.ai, not the API key.");
    expect(w.runs()).toEqual([]);
  });
});

describe("a Claude Code writer on the host", () => {
  it("works in its copy's work/ with the host writer's options, and its file merges through 12b's path", async () => {
    const w = world({ mode: "writer", env: { TACHI_TEST_STANDIN_CLAUDE_FILE: "new.txt" } });
    const t = writer(w);
    const r = await t.done;
    expect(r.state).toBe("done");
    expect(r.text).toMatch(new RegExp(`^done${after(workerName("plan"), planList(COST)).source.replace(/\$$/, "")}\\n\\nMerged 1 file from t1: new\\.txt \\(added\\)\\.$`));
    expect(readFileSync(path.join(w.project, "new.txt"), "utf8")).toBe("made-up text\n");
    const run = w.runs()[0]!;
    expect(run.args).toEqual(runArgs({ kind: "hostWriter", task: "Change a.txt" }));
    expect(path.basename(run.cwd)).toBe("work");
    expect(path.basename(path.dirname(run.cwd))).toBe("t1");
    expect(existsSync(w.copyOf())).toBe(false);
  });

  it("keeps a conflict with a file the lead changed too, never overwriting the lead's", async () => {
    const w = world({
      mode: "writer",
      env: { TACHI_TEST_STANDIN_CLAUDE_FILE: "a.txt" },
      // The lead changes a.txt after the copy was taken, as the merge begins.
      merge: (merge, project) => (copy, answer, m) => (writeFileSync(path.join(project, "a.txt"), "the lead's\n"), merge(copy, answer, m)),
    });
    const r = await writer(w).done;
    const work = path.join(w.copyOf(), "work");
    const conflicts = path.join(w.copyOf(), "conflicts");
    expect(r.text.endsWith(`\n\n${conflictOff("t1", [{ path: "a.txt" }], work, conflicts, true)}`)).toBe(true);
    expect(readFileSync(path.join(w.project, "a.txt"), "utf8")).toBe("the lead's\n");
    expect(readFileSync(path.join(work, "a.txt"), "utf8")).toBe("made-up text\n");
  });

  it("keeps a stopped writer's copy and merges nothing", async () => {
    const w = world({ mode: "wait-file", env: { TACHI_TEST_TASKS_FIRST: "first.txt" } });
    const t = writer(w);
    await until(w.bus, () => t.messages.length > 0);
    w.tasks.stop(t.id);
    expect(await t.done).toEqual({ state: "stopped", text: `t1 was stopped by the user before it finished.\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}` });
    expect(existsSync(path.join(w.project, "first.txt"))).toBe(false);
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
  });

  // Step 9's second review fixes (answers.md 30 (b)): the copy made before the sign-in check and the budget's start
  // is removed when the writer ends as not started, whatever refused it.
  it.each([
    ["a sign-in refusal", (w: World): void => void (w.env.TACHI_TEST_TASKS_AUTH = "auth-api-key"), plan],
    ["the program not found", (_: World): void => {}, plan],
    ["the key not set", (w: World): void => void delete w.env.ANTHROPIC_API_KEY, key],
    ["the budget's refusal", (_: World): void => {}, key],
  ] as const)("removes the copy of a writer not started for %s", async (name, set, worker) => {
    const budget = new Budget({ limits: { requests: 1, cost: 10 * U, time: HOUR } });
    const w = world({ budget, ...(name === "the program not found" ? { noProgram: true as const } : {}) });
    set(w);
    const hold = path.join(w.top, "hold");
    if (name === "the budget's refusal") w.env.TACHI_TEST_TASKS_HOLD = hold;
    const t = writer(w, worker);
    if (name === "the budget's refusal") {
      await appears(`${hold}.seen`);
      expect(existsSync(path.join(w.copyOf(), "work"))).toBe(true);
      budget.takeRequest();
      writeFileSync(hold, "");
    }
    const r = await t.done;
    expect([r.state, r.notStarted]).toEqual(["failed", true]);
    expect(r.text.endsWith(`\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`)).toBe(true);
    expect(existsSync(w.copyOf())).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect(w.runs()).toEqual([]);
  });

  it("starts no MCP server, with servers configured", async () => {
    const touched: string[] = [];
    const mcp = new Proxy({}, { get: (_, name) => void touched.push(String(name)) }) as unknown as Servers;
    const w = world({ mode: "writer", env: { TACHI_TEST_STANDIN_CLAUDE_FILE: "new.txt" }, mcp });
    expect((await writer(w).done).state).toBe("done");
    expect(touched).toEqual([]);
  });
});

describe("a Claude Code task's money", () => {
  const limited = () => {
    const budget = new Budget({ limits: { cost: 10 * U, time: HOUR } });
    budget.settle({ usd: 4 });
    return budget;
  };

  it("gives a key task under a $10 limit with $4 spent a cap of 6, refuses the lead meanwhile, then takes its cost", async () => {
    const budget = limited();
    const w = world({ mode: "wait-file", budget });
    const t = reader(w, key);
    expect([t.model, t.claude]).toEqual(["claude-code-api", "key"]);
    await until(w.bus, () => t.messages.length > 0);
    expect(w.runs().map((l) => [l.args, l.fakeKey])).toEqual([[runArgs({ kind: "reader", task: TASK, cap: 6 * U }), "yes"]]);
    expect(budget.snapshot().aside).toEqual([{ id: "t1", units: 6 * U }]);
    let refused: unknown;
    try {
      budget.takeRequest();
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(BudgetRefusal);
    expect((refused as BudgetRefusal).reason).toBe("aside");
    writeFileSync(w.file, "");
    const r = await t.done;
    expect(r.text).toMatch(after(workerName("key"), keyCost(COST)));
    expect(budget.snapshot()).toMatchObject({ cost: { used: 4 * U + COST }, aside: [], counted: [], keyRunning: false });
    expect(w.usage).toEqual([{ provider: "claude-code-api", usage: TOKENS, cost: 0.0012, task: "t1" }]);
    expect(t.cost).toBe(0.0012);
  });

  it("gives the money to only one of two key tasks started at once, the other not started with W98j", async () => {
    const budget = limited();
    const w = world({ mode: "wait-file", budget });
    const both = [reader(w, key), reader(w, key)];
    await until(w.bus, () => both.some((t) => t.messages.length > 0) && both.some((t) => t.state === "failed"));
    const ran = both.find((t) => t.messages.length > 0)!;
    const other = both.find((t) => t !== ran)!;
    expect(await other.done).toEqual({ state: "failed", text: `${other.id} was not started: ${nothingLeft(4 * U, 6 * U, [ran.id])}.`, notStarted: true });
    expect(w.runs()).toHaveLength(1);
    writeFileSync(w.file, "");
    expect((await ran.done).state).toBe("done");
  });

  it("refuses a key task and a plan task at creation with the request limit reached, and one waiting when its place comes", async () => {
    const budget = new Budget({ limits: { requests: 1, time: HOUR } });
    const w = world({ mode: "wait-file", budget, max: 1 });
    const first = reader(w);
    await until(w.bus, () => first.messages.length > 0);
    const waiting = reader(w, key);
    expect(waiting.state).toBe("waiting");
    budget.takeRequest();
    for (const worker of [key, plan]) {
      let refused: unknown;
      try {
        reader(w, worker);
      } catch (err) {
        refused = err;
      }
      expect(refused).toBeInstanceOf(BudgetRefusal);
      expect([(refused as BudgetRefusal).reason, (refused as BudgetRefusal).refused]).toEqual(["requests", "subagent"]);
    }
    writeFileSync(w.file, "");
    expect((await first.done).state).toBe("done");
    expect(await waiting.done).toEqual({ state: "failed", text: "t2 was not started: the request limit ran out.", notStarted: true });
    expect(w.lines()).toHaveLength(2); // the first task's sign-in check and run only
  });

  // The budget's start throws the admission's refusal when a limit ran out meanwhile (step 8's review, answers.md
  // 28 (a)).
  it.each([
    ["a key task", key],
    ["a plan task", plan],
  ] as const)("ends %s as not started, holding nothing, when the request limit ran out during its sign-in check", async (_name, worker) => {
    const budget = new Budget({ limits: { requests: 1, cost: 10 * U, time: HOUR } });
    const hold = path.join(tempDir("tachi-claude-hold-"), "hold");
    const w = world({ budget, env: { TACHI_TEST_TASKS_HOLD: hold } });
    const t = reader(w, worker);
    await appears(`${hold}.seen`);
    budget.takeRequest();
    writeFileSync(hold, "");
    expect(await t.done).toEqual({ state: "failed", text: "t1 was not started: the request limit ran out.", notStarted: true });
    expect(w.runs()).toEqual([]);
    expect(budget.snapshot()).toMatchObject({ aside: [], keyRunning: false, cost: { used: 0 } });
  });

  it("counts the whole sum of a key task killed before its cost arrived, marked as not reported", async () => {
    const budget = limited();
    const w = world({ mode: "wait-file", budget });
    const t = reader(w, key);
    await until(w.bus, () => t.messages.length > 0);
    w.tasks.stop(t.id);
    expect((await t.done).text).toBe("t1 was stopped by the user before it finished.");
    expect(budget.snapshot()).toMatchObject({ cost: { used: 10 * U }, aside: [], counted: [{ id: "t1", units: 6 * U }] });
    expect(w.usage).toEqual([{ provider: "claude-code-api", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 6, task: "t1" }]);
    expect(t.cost).toBe(6);
  });

  // Step 9's review fixes (answers.md 29 (c)): a usage listener that throws gets the one event, and the budget counts
  // the run once.
  it("sends a key task's usage event once, and counts its cost once, when a usage listener throws", async () => {
    const budget = limited();
    const w = world({ budget });
    w.bus.on("usage", () => {
      throw new Error("made-up listener failure");
    });
    const r = await reader(w, key).done;
    expect(r).toEqual({ state: "failed", text: "made-up listener failure" });
    expect(w.usage).toEqual([{ provider: "claude-code-api", usage: TOKENS, cost: 0.0012, task: "t1" }]);
    expect(budget.snapshot()).toMatchObject({ cost: { used: 4 * U + COST }, aside: [], counted: [], keyRunning: false });
  });

  // Step 9's second review fixes (answers.md 30 (a)): an end of the hold that throws is tried again, so the money set
  // aside is let go and the lead's next request admitted, and the usage event still goes out once.
  it("lets go of a key task's hold, sending one usage event, when ending the hold throws once", async () => {
    const budget = limited();
    const start = budget.startClaude.bind(budget);
    let failures = 0;
    budget.startClaude = (id, form): ReturnType<Budget["startClaude"]> => {
      const s = start(id, form);
      if ("refused" in s) return s;
      return {
        cap: s.cap,
        end: (how): void => {
          if (failures++ === 0) throw new Error("made-up end failure");
          s.end(how);
        },
      };
    };
    const w = world({ budget });
    const r = await reader(w, key).done;
    expect(r).toEqual({ state: "failed", text: "made-up end failure" });
    expect(failures).toBe(2);
    expect(budget.snapshot()).toMatchObject({ cost: { used: 4 * U + COST }, aside: [], counted: [], keyRunning: false });
    expect(() => budget.takeRequest()).not.toThrow();
    expect(w.usage).toEqual([{ provider: "claude-code-api", usage: TOKENS, cost: 0.0012, task: "t1" }]);
  });

  it("gives W101d when a key task answers with a cost that cannot be read", async () => {
    const budget = limited();
    const w = world({ mode: "cost-negative", budget });
    const t = reader(w, key);
    const r = await t.done;
    expect(r.text).toMatch(after(workerName("key"), asideCounted(6 * U)));
    expect(budget.snapshot().counted).toEqual([{ id: "t1", units: 6 * U }]);
  });

  it("counts nothing for a key task whose program could not be started (W100f)", async () => {
    const budget = limited();
    const w = world({ budget });
    const t = reader(w, key, { task: `Read${ZERO}a.txt` });
    const r = await t.done;
    expect(r.state).toBe("failed");
    expect(r.text).toMatch(/^Claude Code could not be started \(/);
    expect(r).not.toHaveProperty("notStarted");
    expect(budget.snapshot()).toMatchObject({ cost: { used: 4 * U }, aside: [], counted: [], keyRunning: false });
    expect(w.usage).toEqual([]);
  });

  it("counts an uncapped key task's lost cost as unknown, setting the totals' unknown mark", async () => {
    const budget = new Budget();
    const w = world({ mode: "wait-file", budget });
    const t = reader(w, key);
    await until(w.bus, () => t.messages.length > 0);
    expect(w.runs()[0]!.args).toEqual(runArgs({ kind: "reader", task: TASK }));
    w.tasks.stop(t.id);
    await t.done;
    expect(budget.snapshot()).toMatchObject({ unknown: 1, cost: { used: 0 }, keyRunning: false });
    expect(w.stats.costUnknown).toBe(true);
    expect(w.usage).toEqual([{ provider: "claude-code-api", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, priceKnown: false, task: "t1" }]);
    expect(t.costUnknown).toBe(true);
  });

  it("gives a plan task's answer with no figure W101b", async () => {
    const w = world({ mode: "cost-not-number" });
    const t = reader(w);
    expect((await t.done).text).toMatch(after(workerName("plan"), RUN_COST.plan));
    expect(t.cost).toBe(0);
  });
});

// Choice 18: the time limit removed while a task waits for a place, or while its sign-in check runs, ends it "was not
// started" with W98e's text, and no run starts; a plan task already running goes on.
describe("the time limit removed before a Claude Code task's run", () => {
  it.each([
    ["a plan task", "for a place", plan],
    ["a key task", "for a place", key],
    ["a plan task", "in its sign-in check", plan],
    ["a key task", "in its sign-in check", key],
  ] as const)("ends %s waiting %s as not started with W98e", async (_name, when, worker) => {
    const budget = new Budget({ limits: { cost: 10 * U, time: HOUR } });
    const w = world({ mode: "wait-file", budget, max: when === "for a place" ? 1 : 2 });
    const goingOn = reader(w);
    await until(w.bus, () => goingOn.messages.length > 0);
    const hold = path.join(w.top, "hold");
    if (when !== "for a place") w.env.TACHI_TEST_TASKS_HOLD = hold;
    const t = reader(w, worker);
    if (when === "for a place") expect(t.state).toBe("waiting");
    else await appears(`${hold}.seen`);
    budget.set("time", undefined);
    if (when === "for a place") writeFileSync(w.file, "");
    else writeFileSync(hold, "");
    expect(await t.done).toEqual({ state: "failed", text: `t2 was not started: ${NOT_HANDED.timeNeeded}.`, notStarted: true });
    writeFileSync(w.file, "");
    expect((await goingOn.done).state).toBe("done");
    expect(w.runs()).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({ aside: [], keyRunning: false });
  });
});

// Step 9's review fixes (answers.md 29 (b)): W101's time counts from the task's making, its wait in the sign-in check
// included. Only the clock's date is made up, moved on while the check is held.
describe("W101's time", () => {
  it("counts the time a task spent before its run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const w = world();
    const hold = path.join(w.top, "hold");
    w.env.TACHI_TEST_TASKS_HOLD = hold;
    const t = reader(w);
    await appears(`${hold}.seen`);
    vi.setSystemTime(t.started + 5000);
    writeFileSync(hold, "");
    expect((await t.done).text).toMatch(new RegExp(`\\n${esc(`[${workerName("plan")} · 5s · ${planList(COST)}]`)}$`));
  });
});

// Every stop kills the run's whole tree: the stand-in and the child it started (its "child" mode).
describe("stopping a Claude Code task", () => {
  async function started(w: World, signal?: AbortSignal) {
    const t = reader(w, plan, signal ? { signal } : {});
    await until(w.bus, () => t.messages.length > 0);
    const pids = [w.runProcess()!.pid!, Number(readFileSync(w.file, "utf8"))];
    expect(pids.map(alive)).toEqual([true, true]);
    return { t, pids };
  }

  it("leaves neither the stand-in nor its child running after Esc, the lead's turn's stop", async () => {
    const w = world({ mode: "child" });
    const turn = new AbortController();
    const { t, pids } = await started(w, turn.signal);
    turn.abort();
    expect(await t.done).toEqual({ state: "stopped", text: "t1 was stopped." });
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it("leaves neither running after the budget's time limit", async () => {
    let now = 0;
    let fire = () => {};
    const budget = new Budget({ limits: { time: 1000 }, counts: "wall", now: () => now, setTimer: (fn) => ((fire = fn), 1), clearTimer: () => {} });
    const w = world({ mode: "child", budget });
    budget.addStopper(() => w.tasks.budgetStop(budget.snapshot().blocked!));
    const { t, pids } = await started(w);
    now = 1000;
    fire();
    expect(await t.done).toEqual({ state: "failed", text: "t1 was stopped: the time limit ran out." });
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it("leaves neither running after close()", async () => {
    const w = world({ mode: "child" });
    const { t, pids } = await started(w);
    w.tasks.close();
    expect((await t.done).state).toBe("stopped");
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it("holds finishing() until a stopped key reader's process is gone and its money settled", async () => {
    const budget = new Budget({ limits: { cost: 10 * U, time: HOUR } });
    const w = world({ mode: "wait-file", budget });
    const t = reader(w, key);
    await until(w.bus, () => t.messages.length > 0);
    const pid = w.runProcess()!.pid!;
    w.tasks.close();
    let resolved = false;
    const finished = w.tasks.finishing().then(() => (resolved = true));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(resolved).toBe(false);
    expect(budget.snapshot().keyRunning).toBe(true);
    await finished;
    expect(alive(pid)).toBe(false);
    expect(budget.snapshot()).toMatchObject({ keyRunning: false, counted: [{ id: "t1", units: 10 * U }] });
  });
});

// Its own file: an opening line saying it is a Claude Code task, its steps, and an end line for every ending, read back
// through the real transcript reader.
describe("a Claude Code task's saved file", () => {
  function saved(w: World) {
    const sessions = path.join(w.top, "sessions");
    const file = path.join(sessions, "s1.jsonl");
    const lead = new Transcript(file, path.join(sessions, "s1", "pictures"));
    lead.write({ t: "start", v: 1, id: "s1", project: w.project, lead: "fake:lead", version: "0.0.0", print: false, system: "t", tools: [] });
    return { lead, file, pictures: path.join(sessions, "s1", "pictures"), subagents: path.join(sessions, "s1", "subagents") };
  }
  const unfinished = (file: string, pictures: string) => {
    const r = readTranscript(file, pictures);
    if ("problem" in r) throw new Error(r.problem);
    return r.unfinished;
  };

  it("reads a finished, a failed and a stopped task's file as finished, and a Tachikoma subagent's as before", async () => {
    let lead: Transcript | undefined;
    const w = world({ transcript: () => lead });
    const s = saved(w);
    lead = s.lead;
    const ran: Result[] = [await reader(w).done];
    w.env.TACHI_TEST_STANDIN_CLAUDE = "error";
    ran.push(await reader(w).done);
    w.env.TACHI_TEST_STANDIN_CLAUDE = "wait-file";
    const t3 = reader(w);
    await until(w.bus, () => t3.messages.length > 0);
    w.tasks.stop(t3.id);
    ran.push(await t3.done);
    ran.push(await w.tasks.start("find it", { description: "subagent", background: false }).done);
    expect(ran.map((r) => r.state)).toEqual(["done", "failed", "stopped", "done"]);
    const lines = (id: string) => readFileSync(path.join(s.subagents, `${id}.jsonl`), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as { t: string; worker?: string; state?: string });
    for (const [id, state] of [["t1", "done"], ["t2", "failed"], ["t3", "stopped"]]) {
      const l = lines(id!);
      expect([l[0]!.t, l[0]!.worker]).toEqual(["worker", "claude-code"]);
      expect([l.at(-1)!.t, l.at(-1)!.state]).toEqual(["ended", state]);
    }
    expect(lines("t4").map((l) => l.t)).not.toContain("ended");
    expect(lines("t4").map((l) => l.t)).not.toContain("worker");
    expect(unfinished(s.file, s.pictures)).toEqual([]);
  });

  it("reads a file cut off right after Claude Code's own text as not finished", async () => {
    let lead: Transcript | undefined;
    const w = world({ mode: "wait-file", transcript: () => lead });
    const s = saved(w);
    lead = s.lead;
    const t = reader(w);
    await until(w.bus, () => t.messages.length > 0);
    // The files as they are at that moment, copied: the lead's, and the task's with its own text last.
    const copy = path.join(w.top, "copy");
    mkdirSync(path.join(copy, "s1", "subagents"), { recursive: true });
    copyFileSync(s.file, path.join(copy, "s1.jsonl"));
    copyFileSync(path.join(s.subagents, "t1.jsonl"), path.join(copy, "s1", "subagents", "t1.jsonl"));
    expect(readFileSync(path.join(copy, "s1", "subagents", "t1.jsonl"), "utf8")).toContain("made-up work");
    writeFileSync(w.file, "");
    await t.done;
    expect(unfinished(path.join(copy, "s1.jsonl"), path.join(copy, "s1", "pictures"))).toEqual([{ id: "t1", description: "look" }]);
    expect(unfinished(s.file, s.pictures)).toEqual([]);
  });
});
