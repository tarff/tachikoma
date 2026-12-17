import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, BudgetRefusal, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { noSubagent } from "../../src/core/budgetText.js";
import { type Judge, PermissionGate } from "../../src/core/permissions.js";
import { Session } from "../../src/core/session.js";
import { Tasks } from "../../src/core/tasks.js";
import type { Provider, Turn } from "../../src/core/types.js";
import { type BoxKit, type Kit, mergeCopy } from "../../src/core/writer.js";
import { DELEGATE_DESCRIPTION, NOT_MERGED, nothingMerged, WHERE } from "../../src/core/writerText.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import type { Event, Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import { type ClaudeBoxInfo, startClaudeBox } from "../../src/sandbox/claudeBox.js";
import type { DockerRun } from "../../src/sandbox/docker.js";
import type { SitesNet } from "../../src/sandbox/executor.js";
import type { Site } from "../../src/sandbox/sites.js";
import { delegateTool, type HandOffs } from "../../src/tools/delegate.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import type { Program } from "../../src/workers/claudeProgram.js";
import { DELEGATE_WORKER_READ, DELEGATE_WORKER_WRITE, notHandedTo, planList, workerChoice } from "../../src/workers/claudeText.js";
import { Bus, callTool, FakeProvider, fileTempDir, reply, tempDir } from "../helpers.js";

// Release 12c plan, step 17: the hand-off itself. The lead's delegate tool given the user's list of Claude Code workers
// (cli.tsx), on Tasks whose Claude Code tasks start the stand-in `claude` (tests/standin/claude.mjs) through Node, with
// an environment of a short allowlist (PATH, SystemRoot) and made-up values only (answers.md, answer 31). Its log
// (TACHI_TEST_STANDIN_CLAUDE_LOG) says whether anything was started. Docker is a stand-in in this process, recording
// its calls, which runs nothing; no image is built or pulled. Section 0's answers: QA 1, QD 1, Q2 1, Q3 1, Q4 1, QB 1.

afterEach(() => vi.unstubAllEnvs());

const STANDIN = path.resolve("tests/standin/claude.mjs");
const PROGRAM: Program = { file: process.execPath, args: [STANDIN] };
const FAKE_KEY = "made-up-key-for-the-claude-stand-in";
const HOUR = 3_600_000;
const U = UNITS_PER_DOLLAR;
const P = "Not allowed in -p mode, where nobody can approve it"; // cli.tsx's refusal in -p

// A program for a long answer: the sign-in check goes to the stand-in, a run answers with TACHI_TEST_DELEGATE_LONG
// characters after a well-formed start-up event.
let LONG: Program;
beforeAll(() => {
  const file = path.join(fileTempDir("tachi-delegate-worker-long-"), "claude.mjs");
  writeFileSync(
    file,
    `const args = process.argv.slice(2);
if (args[0] === "auth") await import(${JSON.stringify(pathToFileURL(STANDIN).href)});
else {
  const tools = args[args.indexOf("--tools") + 1].split(",");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools, mcp_servers: [] }) + "\\n");
  const result = "x".repeat(Number(process.env.TACHI_TEST_DELEGATE_LONG));
  process.stdout.write(JSON.stringify({ type: "result", is_error: false, result, total_cost_usd: 0.0012 }) + "\\n");
}
`,
  );
  LONG = { file: process.execPath, args: [file] };
});

// The allowlist a child is given of this process's own variables (answer 31).
const allowed = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot)$/i.test(k)));

const INFO: ClaudeBoxInfo = {
  image: "tachikoma-sandbox:0123456789ab",
  limits: { memory: 4 * 2 ** 30, cpus: 4, pids: 1024 },
  room: { cpus: 8, memory: 16 * 2 ** 30, unlimited: [], rootless: false },
  user: "1000:1000",
  env: {},
  network: "on",
  project: false,
  mounts: [],
};
const SITES_NET: SitesNet = { network: "made-up-net", proxy: "made-up-proxy", address: "made-up-address", port: 1, folder: "made-up", check: "made-up" };

// The stand-in Docker for the box's look: `built` false, the Claude Code image is not there; `down`, Docker is gone
// from PATH ("missing"), does not answer ("stopped"), or its runner fails ("rejects", as the real one does when docker
// cannot be started). It records every call.
type Answer = Awaited<ReturnType<DockerRun>>;
function standInDocker(o: { built?: boolean; down?: "missing" | "stopped" | "rejects" }) {
  const calls: string[][] = [];
  const run: DockerRun = async (args) => {
    calls.push(args);
    if (o.down === "missing") return "missing";
    if (o.down === "rejects") throw new Error("made-up: docker could not be run.");
    if (args[0] === "version") {
      return o.down === "stopped" ? { code: 1, out: "", err: "made-up: the engine does not answer.\n" } : ({ code: 0, out: "linux\n", err: "" } as Answer);
    }
    if (args[0] === "image") return o.built === false || o.down ? { code: 1, out: "", err: "made-up: no such image\n" } : { code: 0, out: "sha256:0\n", err: "" };
    return { code: 1, out: "", err: "made-up: not used here\n" };
  };
  return { run, calls };
}

type Mode = "ask" | "project" | "auto" | "never";
interface WorldOptions {
  mode?: Mode;
  headless?: boolean;
  workers?: string[];
  standin?: string; // TACHI_TEST_STANDIN_CLAUDE
  noKey?: boolean;
  noProgram?: boolean;
  program?: Program;
  env?: Record<string, string>;
  budget?: Budget;
  where?: "project" | "copy";
  // In a box, over the stand-in Docker: the box's information, the sites in force, and the login file left out.
  box?: { info?: Partial<ClaudeBoxInfo>; sites?: Site[]; built?: boolean; down?: "missing" | "stopped" | "rejects"; noLogin?: boolean };
  judge?: Judge;
  answers?: boolean[];
  subagents?: Provider; // Tachikoma's own subagents' model
  noKit?: boolean;
  hooks?: Hooks;
}

// A project with a.txt, Tasks whose Claude Code tasks start the program above, and the lead's delegate tool given the
// list (claude-code and claude-code-api unless given). With the sandbox off, its writers merge for real; in a box, the
// box kit's Claude Code box is a stand-in that is never to be reached by a refused or declined hand-off.
function world(o: WorldOptions = {}) {
  const top = tempDir("tachi-delegate-worker-");
  const project = path.join(top, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "one\ntwo\nthree\n");
  const data = path.join(top, "data");
  vi.stubEnv("TACHI_DATA_DIR", data);
  const log = path.join(top, "log.jsonl");
  const env: NodeJS.ProcessEnv = {
    ...allowed(),
    ...(o.noKey ? {} : { ANTHROPIC_API_KEY: FAKE_KEY }),
    TACHI_TEST_STANDIN_CLAUDE: o.standin ?? "",
    TACHI_TEST_STANDIN_CLAUDE_LOG: log,
    ...o.env,
  };
  const asked: { summary: string; detail?: string; note?: string }[] = [];
  const judged: { summary: string; detail?: string }[] = [];
  const answers = [...(o.answers ?? [])];
  const gate = new PermissionGate(
    o.mode ?? "ask",
    async (summary, detail, _owner, _plain, _warnings, note) => {
      asked.push({ summary, ...(detail === undefined ? {} : { detail }), ...(note ? { note } : {}) });
      return answers.shift() ?? false;
    },
    o.headless ? P : undefined,
    {
      root: project,
      headless: o.headless ?? false,
      judge: async (action, signal, own) => {
        judged.push({ summary: action.summary, ...(action.detail === undefined ? {} : { detail: action.detail }) });
        return o.judge ? o.judge(action, signal, own) : { allow: false, reason: "made-up: no" };
      },
    },
  );
  const docker = o.box ? standInDocker(o.box) : undefined;
  const boxAsked: string[] = []; // the kit's Claude Code box asked for
  let box: HandOffs["box"];
  const real: Kit["merge"] = (copy, answer, w) =>
    mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {} });
  const kit: Kit = { folder: project, data, session: () => "s1", tools: WRITER_TOOLS, instructions: "", merge: real };
  if (o.box) {
    const home = path.join(top, "home");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    if (!o.box.noLogin) writeFileSync(path.join(home, ".claude", ".credentials.json"), "made-up");
    const boxKit: BoxKit = {
      lead: new LocalWorkspace(project),
      shell: "bash",
      fits: () => true,
      start: async () => ({ refused: "made-up: not a Claude Code task's box", gone: true }),
      claude: async (_task, id) => (boxAsked.push(id), { refused: "made-up: not used here", gone: true }),
    };
    kit.box = boxKit;
    box = { info: { ...INFO, ...o.box.info }, sites: o.box.sites ?? [], run: docker!.run, home };
  }
  const bus = new Bus();
  const ctx = { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate };
  const program = () => (o.noProgram ? undefined : (o.program ?? PROGRAM));
  const tasks = new Tasks({
    bus,
    max: 8,
    worker: () => o.subagents ?? new FakeProvider("w", [reply("a subagent's answer")]),
    system: "sub",
    tools: SUBAGENT_TOOLS,
    ctx,
    ...(o.noKit ? {} : { kit }),
    env,
    claudeProgram: program,
    ...(o.budget ? { budget: o.budget } : {}),
    ...(o.hooks ? { hooks: o.hooks } : {}),
  });
  onTestFinished(async () => {
    tasks.close();
    await tasks.finishing();
  });
  const handOffs: HandOffs = {
    workers: o.workers ?? ["claude-code", "claude-code-api"],
    program,
    env,
    ...(o.budget ? { budget: o.budget } : {}),
    where: o.where ?? "project",
    ...(box ? { box } : {}),
  };
  const tool = delegateTool(tasks, { headless: o.headless ?? false, handOffs });
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as { args: string[] }) : []);
  // Nothing was started: no Claude Code program, no task, no box asked for, and Docker asked only to look.
  const nothing = () => ({
    log: lines(),
    tasks: tasks.all.length,
    boxes: boxAsked,
    docker: (docker?.calls ?? []).filter((c) => c[0] !== "image" && c[0] !== "version"),
  });
  const NOTHING = { log: [], tasks: 0, boxes: [], docker: [] };
  return { top, project, data, env, gate, asked, judged, tasks, tool, ctx, bus, lines, nothing, NOTHING, docker, boxAsked };
}
type World = ReturnType<typeof world>;

const message = (p: Promise<unknown>) => p.then((r) => ({ resolved: r }), (e: unknown) => (e as Error).message);
const run = (w: World, input: Record<string, unknown>) => w.tool.run({ description: "look", task: "Read a.txt", ...input }, w.ctx);

// W101 after an answer, its time as written in the line (under a second, or whole seconds).
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const W101 = (worker: string, cost: string) => `\\n${esc(`[${worker} · `)}(<1s|\\d+s) · ${esc(`${cost}]`)}`;
const PLAN_COST = planList(Math.round(0.0012 * U)); // the stand-in's reported cost

// The words, as section 5 has them.
const W98 = {
  c: "Not handed to Claude Code: the claude program was not found on PATH.",
  d: "Not handed to Claude Code on the API key: ANTHROPIC_API_KEY is not set.",
  e:
    "Not handed to Claude Code: a limit is set but no time limit, and time is the only limit Tachikoma can enforce on " +
    "Claude Code; the user can set one with --max-time or /budget time.",
  f: "Not handed to Claude Code: the sandbox's network is off, and Claude Code must reach Anthropic.",
  g: "Not handed to Claude Code: the sandbox's allowed sites do not include api.anthropic.com, which Claude Code must reach.",
  h: "Not handed to Claude Code: the image its container needs is not built; the user can run tachi sandbox build claude-code.",
  i:
    "Not handed to Claude Code: the Claude login file, .credentials.json, was not found on this computer, so its container " +
    "cannot be given it.",
  k:
    "Not handed to Claude Code: this project builds the sandbox from its own .tachikoma/sandbox.Dockerfile, and Claude " +
    "Code's container is built only on Tachikoma's own sandbox image.",
};
const HOST_READER =
  "Task: Read a.txt\nFolder: your project, read-only\nIt may: read files; it runs no commands\n" +
  "Runs: on this computer, outside any sandbox";
const HOST_WRITER =
  "Task: Change a.txt\nFolder: its own copy of your project\nIt may: read and write files in its copy; it runs no commands\n" +
  "Runs: on this computer, outside any sandbox";
const BOX_READER = (where: string, login: string) =>
  `Task: Read a.txt\nFolder: ${where}, read-only\nIt may: read files; it runs no commands\nRuns: in a container of its own\n${login}`;
const BOX_WRITER = (where: string, login: string) =>
  `Task: Change a.txt\nFolder: its own copy of ${where}\nIt may: read and write files and run commands in its copy\n` +
  `Runs: in a container of its own\n${login}`;
const PLAN_LOGIN = "In its container it can read your Claude login file, .credentials.json.";
const KEY_LOGIN = "Your Anthropic API key goes into its container.";

describe("delegate's worker: what the lead is offered", () => {
  const properties = (tool: { spec: { inputSchema: Record<string, unknown> } }) => tool.spec.inputSchema.properties as Record<string, unknown>;

  it("with an empty list, offers the tool byte for byte as without one, and says no call hands off", () => {
    for (const noKit of [false, true]) {
      const w = world({ workers: [], noKit });
      const today = delegateTool(w.tasks, { headless: false });
      expect(JSON.stringify(w.tool.spec)).toBe(JSON.stringify(today.spec));
      expect(w.tool.handsOff?.({ description: "look", task: "x", worker: "claude-code" }) ?? false).toBe(false);
    }
  });

  it("with a list, adds W92 (write offered) or W93 to the description, and worker as plain text under W94", () => {
    const writes = world({ workers: ["claude-code", "claude-code-api:opus"] });
    expect(writes.tool.spec.description).toBe(`${DELEGATE_DESCRIPTION} ${DELEGATE_WORKER_WRITE}`);
    expect(Object.keys(properties(writes.tool))).toEqual(["description", "task", "background", "write", "worker"]);
    expect(properties(writes.tool).worker).toEqual({ type: "string", description: workerChoice(["claude-code", "claude-code-api:opus"]) });
    expect(writes.tool.spec.inputSchema.required).toEqual(["description", "task"]);
    const reads = world({ noKit: true });
    expect(reads.tool.spec.description).toMatch(new RegExp(`^Hand a search or reading task to a subagent.* ${esc(DELEGATE_WORKER_READ)}$`));
    expect(Object.keys(properties(reads.tool))).toEqual(["description", "task", "background", "worker"]);
    expect(workerChoice(["claude-code"])).toBe(
      "Hand the task to Claude Code: one of claude-code. claude-code runs on the user's Claude plan; claude-code-api runs on " +
        "the user's Anthropic API key, where its cost counts against any cost limit; a name after the colon is the model. " +
        "Leave worker out for a subagent.",
    );
  });

  it("says a call hands off exactly when its worker is one of the list's names", () => {
    const w = world({ workers: ["claude-code", "claude-code-api:opus"] });
    const call = (worker: unknown) => w.tool.handsOff!({ description: "look", task: "x", ...(worker === undefined ? {} : { worker }) });
    expect([call("claude-code"), call("claude-code-api:opus")]).toEqual([true, true]);
    expect([call(undefined), call("claude-code-api"), call("codex"), call(5), call(null)]).toEqual([false, false, false, false, false]);
  });

  it("refuses a worker not on the list with W98a, not with the schema's words, starting nothing", async () => {
    const w = world({ workers: ["claude-code", "claude-code:opus"] });
    expect(await message(run(w, { worker: "codex" }))).toBe(
      "Not handed to Claude Code: codex is not on the user's list of workers (claude-code, claude-code:opus).",
    );
    expect(await message(run(w, { worker: "claude-code-api" }))).toBe(
      "Not handed to Claude Code on the API key: claude-code-api is not on the user's list of workers (claude-code, claude-code:opus).",
    );
    expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
  });

  it("drops a worker with an empty list, the task going to a Tachikoma subagent and no Claude Code started (A18)", async () => {
    const w = world({ workers: [] });
    expect(await run(w, { worker: "claude-code" })).toBe("a subagent's answer");
    expect([w.tasks.all[0]!.kind === "subagent" && w.tasks.all[0]!.claude, w.tasks.all[0]!.kind === "subagent" && w.tasks.all[0]!.model]).toEqual([
      undefined,
      "fake:w",
    ]);
    expect([w.lines(), w.asked]).toEqual([[], []]);
  });

  // Step 17's review (answer 42): an empty name is no worker given, so the default worker answers.
  it("takes an empty worker as none given, the task going to a Tachikoma subagent, nothing asked and no Claude Code started", async () => {
    const w = world();
    expect(w.tool.handsOff?.({ description: "look", task: "x", worker: "" })).toBe(false);
    expect(await run(w, { worker: "" })).toBe("a subagent's answer");
    expect([w.tasks.all[0]!.kind === "subagent" && w.tasks.all[0]!.claude, w.tasks.all[0]!.kind === "subagent" && w.tasks.all[0]!.model]).toEqual([
      undefined,
      "fake:w",
    ]);
    expect([w.lines(), w.asked]).toEqual([[], []]);
  });

  // A writer's own delegate (tasks.ts, ownDelegate) is given no list: its subagent's worker is dropped.
  it("drops a worker in a writer's own delegate, its subagent a Tachikoma one and no Claude Code started (A18)", async () => {
    const turns: Turn[] = [callTool("c1", "delegate", { description: "look", task: "Find x.", worker: "claude-code" }), reply("found"), reply("done")];
    const w = world({ mode: "project", subagents: new FakeProvider("w", turns) });
    const t = w.tasks.start("Change a.txt", { description: "edit", background: false, writes: true });
    expect((await t.done).state).toBe("done");
    const child = w.tasks.all[1]!;
    expect([child.kind === "subagent" && child.parent, child.kind === "subagent" && child.claude, child.kind === "subagent" && child.model]).toEqual([
      "t1",
      undefined,
      "fake:w",
    ]);
    expect(w.lines()).toEqual([]);
  });
});

describe("delegate's worker: the refusals before the task is made", () => {
  it("refuses on the host when the claude program is not found (W98c), and never in a box", async () => {
    const w = world({ noProgram: true });
    expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.c);
    expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
    const boxed = world({ noProgram: true, box: {} });
    expect(await message(run(boxed, { worker: "claude-code" }))).toBe("The user declined: hand a task to Claude Code: look");
  });

  it("refuses the key form with no key (W98d)", async () => {
    const w = world({ noKey: true });
    expect(await message(run(w, { worker: "claude-code-api" }))).toBe(W98.d);
    expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
  });

  it("refuses either form when a limit is set but no time limit (W98e)", async () => {
    for (const limits of [{ requests: 5 }, { cost: 10 * U }]) {
      const w = world({ budget: new Budget({ limits }) });
      expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.e);
      expect(await message(run(w, { worker: "claude-code-api" }))).toBe(W98.e.replace("Claude Code:", "Claude Code on the API key:"));
      expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
    }
  });

  it("in a box, refuses with the network off (W98f), asking Docker nothing", async () => {
    const w = world({ box: { info: { network: "off" } } });
    expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.f);
    expect([w.nothing(), w.asked, w.docker!.calls]).toEqual([w.NOTHING, [], []]);
  });

  it("in a box under allowed sites, refuses unless api.anthropic.com on port 443 is listed (W98g), the right name on another port included", async () => {
    for (const sites of [[], [{ name: "example.com", port: 443 }], [{ name: "api.anthropic.com", port: 8443 }]]) {
      const w = world({ box: { info: { network: SITES_NET }, sites } });
      expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.g);
      expect([w.nothing(), w.asked, w.docker!.calls]).toEqual([w.NOTHING, [], []]);
    }
    const listed = world({ box: { info: { network: SITES_NET }, sites: [{ name: "api.anthropic.com", port: 443 }] } });
    expect(await message(run(listed, { worker: "claude-code" }))).toBe("The user declined: hand a task to Claude Code: look");
  });

  it("in a box, refuses when the launch chose a project's own image (W98k), asking Docker nothing", async () => {
    const w = world({ box: { info: { project: true } } });
    expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.k);
    expect([w.nothing(), w.asked, w.docker!.calls]).toEqual([w.NOTHING, [], []]);
  });

  it("in a box, refuses when the Claude Code image is not built (W98h), building nothing", async () => {
    const w = world({ box: { built: false } });
    expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.h);
    expect([w.nothing(), w.asked, w.docker!.calls.map((c) => c[0])]).toEqual([w.NOTHING, [], ["image", "version"]]);
  });

  // Step 15's review (answer 40): Docker gone from PATH or not answering is said in W72's words, never as an image to
  // build.
  it("in a box, says Docker gone or not answering in W72's words, never W98h", async () => {
    const missing = world({ box: { down: "missing" } });
    expect(await message(run(missing, { worker: "claude-code" }))).toBe(
      "Not handed to Claude Code: its container could not start: no docker program is on PATH any more.",
    );
    const stopped = world({ box: { down: "stopped" } });
    expect(await message(run(stopped, { worker: "claude-code" }))).toBe(
      "Not handed to Claude Code: its container could not start: made-up: the engine does not answer.",
    );
    expect([missing.nothing(), stopped.nothing(), missing.asked, stopped.asked]).toEqual([missing.NOTHING, stopped.NOTHING, [], []]);
  });

  // Step 17's review (answer 42): Docker's runner failing while the image is looked at is said in W97's frame with
  // W72's words and Docker's own, never as a raw error; nothing is started.
  it("in a box, says Docker's runner failing at the image's look in W72's words, starting nothing", async () => {
    const w = world({ box: { down: "rejects" } });
    expect(await message(run(w, { worker: "claude-code" }))).toBe("Not handed to Claude Code: its container could not start: made-up: docker could not be run.");
    expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
  });

  // Step 17's review (answer 42): the hand-off's look in a box is startClaudeBox's own, so the two refuse alike, in the
  // same words, for every reason the look has.
  it("refuses in a box exactly as the Claude Code box's own start does", async () => {
    const anthropic = [{ name: "api.anthropic.com", port: 443 }];
    const cases: [string, NonNullable<WorldOptions["box"]>, "plan" | "key"][] = [
      ["network off", { info: { network: "off" } }, "plan"],
      ["site missing", { info: { network: SITES_NET }, sites: [] }, "plan"],
      ["site on another port", { info: { network: SITES_NET }, sites: [{ name: "api.anthropic.com", port: 8443 }] }, "key"],
      ["project's image", { info: { network: SITES_NET, project: true }, sites: anthropic }, "plan"],
      ["not built", { built: false }, "key"],
      ["Docker gone", { down: "missing" }, "plan"],
      ["Docker not answering", { down: "stopped" }, "key"],
      ["Docker's runner failing", { down: "rejects" }, "plan"],
      ["no login file", { noLogin: true }, "plan"],
    ];
    for (const [name, box, form] of cases) {
      const w = world({ box });
      const said = await message(run(w, { worker: form === "plan" ? "claude-code" : "claude-code-api" }));
      const task = { worker: form === "plan" ? { form } : { form, key: FAKE_KEY }, folder: w.project, writes: false } as const;
      const own = await startClaudeBox({ ...INFO, ...box.info }, box.sites ?? [], task, "t9", "s1", w.docker!.run, path.join(w.top, "home"));
      if (!("refused" in own)) throw new Error(`${name}: the box's own start did not refuse`);
      expect([name, said, own.gone]).toEqual([name, notHandedTo(form === "plan" ? "Claude Code" : "Claude Code on the API key", own.refused), true]);
      expect([name, w.nothing(), w.asked]).toEqual([name, w.NOTHING, []]);
    }
  });

  it("in a box, refuses the plan form when the login file is absent (W98i), but not the key form", async () => {
    const w = world({ box: { noLogin: true } });
    expect(await message(run(w, { worker: "claude-code" }))).toBe(W98.i);
    expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
    expect(await message(run(w, { worker: "claude-code-api" }))).toBe("The user declined: hand a task to Claude Code on the API key: look");
  });

  it("refuses the key form when nothing is left of the cost limit (W98j), naming the task the rest is set aside for", async () => {
    const budget = new Budget({ limits: { cost: 10 * U, time: HOUR } });
    budget.settle({ usd: 4 });
    const held = budget.startClaude("t9", "key");
    expect(held).toMatchObject({ cap: 6 * U });
    const w = world({ budget });
    expect(await message(run(w, { worker: "claude-code-api" }))).toBe(
      "Not handed to Claude Code on the API key: nothing is left of the cost limit to give it: $4.00 is spent and $6.00 is set aside for t9.",
    );
    expect([w.nothing(), w.asked]).toEqual([w.NOTHING, []]);
    // The plan form is not refused for it.
    expect(await message(run(w, { worker: "claude-code" }))).toBe("The user declined: hand a task to Claude Code: look");
  });

  // Step 8's review (carry-forward): with spending alone at the limit, the look's list of tasks is empty; the cost stop
  // is given, as 12a's subagent refusal, never W98j with nothing after "set aside for". Step 17's review (answer 42):
  // like a reached time or request limit, it is refused after the question, by the task's start (A21).
  it("gives the cost limit's own refusal after the question, never an empty W98j, when spending alone has reached the limit", async () => {
    const budget = new Budget({ limits: { cost: 10 * U, time: HOUR } });
    budget.settle({ usd: 10 });
    const w = world({ budget, answers: [true] });
    const got = await run(w, { worker: "claude-code-api" }).catch((e: unknown) => e);
    expect(got).toBeInstanceOf(BudgetRefusal);
    expect([(got as BudgetRefusal).reason, (got as BudgetRefusal).refused]).toEqual(["cost", "subagent"]);
    expect([w.nothing(), w.asked.map((a) => a.summary)]).toEqual([w.NOTHING, ["hand a task to Claude Code on the API key: look"]]);
    // A no comes first, and is the call's answer.
    const no = world({ budget });
    expect(await message(run(no, { worker: "claude-code-api" }))).toBe("The user declined: hand a task to Claude Code on the API key: look");
    expect(no.nothing()).toEqual(no.NOTHING);
  });

  it("gives the first refusal in the plan's order when two apply", async () => {
    // a before c
    expect(await message(run(world({ noProgram: true }), { worker: "codex" }))).toMatch(/^Not handed to Claude Code: codex is not on/);
    // c before d
    expect(await message(run(world({ noProgram: true, noKey: true }), { worker: "claude-code-api" }))).toBe(
      W98.c.replace("Claude Code:", "Claude Code on the API key:"),
    );
    // d before e
    expect(await message(run(world({ noKey: true, budget: new Budget({ limits: { requests: 5 } }) }), { worker: "claude-code-api" }))).toBe(W98.d);
    // e before f
    const ef = world({ budget: new Budget({ limits: { requests: 5 } }), box: { info: { network: "off" } } });
    expect(await message(run(ef, { worker: "claude-code" }))).toBe(W98.e);
    // g before k
    expect(await message(run(world({ box: { info: { network: SITES_NET, project: true } } }), { worker: "claude-code" }))).toBe(W98.g);
    // k before h
    expect(await message(run(world({ box: { info: { project: true }, built: false } }), { worker: "claude-code" }))).toBe(W98.k);
    // h before i
    expect(await message(run(world({ box: { built: false, noLogin: true } }), { worker: "claude-code" }))).toBe(W98.h);
    // e before j
    const budget = new Budget({ limits: { cost: 10 * U } });
    budget.settle({ usd: 10 });
    expect(await message(run(world({ budget }), { worker: "claude-code-api" }))).toBe(W98.e.replace("Claude Code:", "Claude Code on the API key:"));
  });
});

describe("delegate's worker: the question", () => {
  const cases = [
    ["host reader, plan", {}, { worker: "claude-code" }, "hand a task to Claude Code: look", HOST_READER],
    ["host reader, key", {}, { worker: "claude-code-api:opus" }, "hand a task to Claude Code on the API key (opus): look", HOST_READER],
    ["host writer, plan", {}, { worker: "claude-code", write: true, task: "Change a.txt" }, "hand a task to Claude Code: look", HOST_WRITER],
    ["host writer, key", {}, { worker: "claude-code-api", write: true, task: "Change a.txt" }, "hand a task to Claude Code on the API key: look", HOST_WRITER],
    ["boxed reader, plan", { box: {} }, { worker: "claude-code" }, "hand a task to Claude Code: look", BOX_READER("your project", PLAN_LOGIN)],
    ["boxed reader, key, copy mode", { box: {}, where: "copy" }, { worker: "claude-code-api" }, "hand a task to Claude Code on the API key: look",
      BOX_READER("this session's copy of your project", KEY_LOGIN)],
    ["boxed writer, plan, copy mode", { box: {}, where: "copy" }, { worker: "claude-code", write: true, task: "Change a.txt" }, "hand a task to Claude Code: look",
      BOX_WRITER("this session's copy of your project", PLAN_LOGIN)],
    ["boxed writer, key", { box: {} }, { worker: "claude-code-api", write: true, task: "Change a.txt" }, "hand a task to Claude Code on the API key: look",
      BOX_WRITER("your project", KEY_LOGIN)],
  ] as const;
  const workers = ["claude-code", "claude-code-api", "claude-code-api:opus"];

  it.each(cases)("in ask and project modes, asks one question with W95 and W96 (%s); a no starts nothing", async (_, o, input, summary, detail) => {
    for (const mode of ["ask", "project"] as const) {
      const w = world({ mode, workers, ...o });
      expect(await message(run(w, input))).toBe(`The user declined: ${summary}`);
      expect([w.asked, w.nothing()]).toEqual([[{ summary, detail }], w.NOTHING]);
    }
  });

  it.each(cases)("in auto mode, hands the judge the same summary and detail (%s); its no starts nothing", async (_, o, input, summary, detail) => {
    const w = world({ mode: "auto", workers, ...o });
    expect(await message(run(w, input))).toMatch(/made-up: no/);
    expect([w.judged, w.asked, w.nothing()]).toEqual([[{ summary, detail }], [], w.NOTHING]);
  });

  it.each(["ask", "project"] as const)("headless in %s mode, refuses with the gate's existing -p words and starts nothing", async (mode) => {
    const w = world({ mode, headless: true });
    expect(await message(run(w, { worker: "claude-code" }))).toBe(`${P}: hand a task to Claude Code: look`);
    expect(w.nothing()).toEqual(w.NOTHING);
  });

  it("in never mode, asks nothing and hands the task to Claude Code, its answer then W101", async () => {
    const w = world({ mode: "never" });
    const answer = (await run(w, { worker: "claude-code" })) as string;
    expect(answer).toMatch(new RegExp(`^hello${W101("Claude Code", PLAN_COST)}$`));
    expect([w.asked, w.judged, w.lines().map((l) => l.args[0])]).toEqual([[], [], ["auth", "-p"]]);
  });

  it("after a yes, hands the task to Claude Code with the worker's model, in the background too", async () => {
    const w = world({ mode: "ask", answers: [true], workers: ["claude-code:opus"] });
    expect(await run(w, { worker: "claude-code:opus", background: true })).toBe("Started t1 in the background; its answer will come in a later message.");
    await w.tasks.all[0]!.done;
    const [line] = w.tasks.take();
    expect(line).toMatch(new RegExp(`^Background task t1 \\(look\\) finished:\\nhello${W101("Claude Code (opus)", PLAN_COST)}$`));
    const run1 = w.lines().find((l) => l.args[0] === "-p")!;
    expect(run1.args[run1.args.indexOf("--model") + 1]).toBe("opus");
  });

  it("without worker, sends the task to the default worker as before", async () => {
    const w = world({ mode: "ask" });
    expect(await run(w, {})).toBe("a subagent's answer");
    expect([w.asked, w.lines()]).toEqual([[], []]);
  });
});

describe("delegate's worker: the result", () => {
  it("throws a failed reader as the call's failure, `{id} failed: ` then W100d", async () => {
    const w = world({ mode: "never", standin: "error" });
    expect(await message(run(w, { worker: "claude-code" }))).toBe("t1 failed: Claude Code reported an error: Made-up API error");
  });

  it("throws a reader not started as the frame alone, never `{id} failed: ` before it", async () => {
    const w = world({ mode: "never", standin: "auth-api-key" });
    expect(await message(run(w, { worker: "claude-code" }))).toBe("t1 was not started: Claude Code would sign in with api_key, not the Claude plan.");
  });

  it("throws a failed and a not-started writer the same, 12b's not-merged words after an empty line", async () => {
    const failed = world({ mode: "never", standin: "error" });
    expect(await message(run(failed, { worker: "claude-code", write: true, task: "Change a.txt" }))).toBe(
      `t1 failed: Claude Code reported an error: Made-up API error\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`,
    );
    const unstarted = world({ mode: "never", standin: "auth-api-key" });
    expect(await message(run(unstarted, { worker: "claude-code", write: true, task: "Change a.txt" }))).toBe(
      `t1 was not started: Claude Code would sign in with api_key, not the Claude plan.\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`,
    );
  });

  it("keeps a Tachikoma subagent's failure as text, as today", async () => {
    const w = world({ mode: "never", subagents: new FakeProvider("w", [new Error("rate limited")]) });
    expect(await run(w, {})).toBe("t1 failed: rate limited");
  });

  it("cuts a long answer so W101 and -p's note survive, within the output limit", async () => {
    const w = world({ mode: "never", headless: true, program: LONG, env: { TACHI_TEST_DELEGATE_LONG: String(MAX_TOOL_OUTPUT + 500) } });
    const answer = (await run(w, { worker: "claude-code", background: true })) as string;
    expect(answer.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(answer).toMatch(
      new RegExp(`^t1 ran in the foreground, since -p has no later turn to read a background answer in\\.\\n\\nx+\\n\\[cut: \\d+ more characters\\]${W101("Claude Code", PLAN_COST)}$`),
    );
  });

  it("cuts a long answer so W101 and a writer's merge text survive, within the output limit", async () => {
    const w = world({ mode: "never", headless: true, program: LONG, env: { TACHI_TEST_DELEGATE_LONG: String(MAX_TOOL_OUTPUT + 500) } });
    const answer = (await run(w, { worker: "claude-code", background: true, write: true, task: "Change a.txt" })) as string;
    expect(answer.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    const m = new RegExp(`^t1 ran in the foreground[^\\n]*\\n\\nx+\\n\\[cut: \\d+ more characters\\]${W101("Claude Code", PLAN_COST)}\\n\\n(.+)$`, "s").exec(answer);
    expect(m).not.toBeNull();
    expect(m![2]).not.toBe("");
  });
});

// QA answer 1 and QD answer 1, through a lead session with the user's hooks and the real delegate tool. Each hook is a
// Node script in the test's own folder, appending its input to a file and printing its answer, as in
// tests/core/session.test.ts.
describe("delegate's worker: hooks, through a session", { timeout: 20_000 }, () => {
  const SCRIPT = `const fs = require("fs");
const [out, stdout, code] = process.argv.slice(2);
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => {
  fs.appendFileSync(out, text + "\\n");
  process.stdout.write(stdout);
  process.exit(Number(code));
});`;
  type Says = { stdout: string; event?: Event };
  const pre = (fields: object) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });
  const decide = (decision: string, reason?: string) => pre({ permissionDecision: decision, ...(reason === undefined ? {} : { permissionDecisionReason: reason }) });
  const permission = (decision: object) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
  const agent = (more: object = {}) => ({ description: "look", prompt: "Read a.txt", subagent_type: "Explore", ...more });

  // The world's gate, Tasks and tool under a lead session whose model makes one delegate call with `input`, then
  // answers.
  function lead(o: WorldOptions & { says: Says[]; input: Record<string, unknown> }) {
    const own = tempDir("tachi-delegate-worker-hooks-");
    const script = path.join(own, "hook.cjs");
    writeFileSync(script, SCRIPT);
    const out = path.join(own, "inputs.jsonl");
    const hookList: Hook[] = o.says.map((s) => ({
      event: s.event ?? "PreToolUse",
      matcher: { all: true },
      command: process.execPath,
      args: [script, out, s.stdout, "0"],
      async: false,
      where: `"${s.event ?? "PreToolUse"}"`,
    }));
    const w = world(o);
    const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: w.project, mode: () => w.gate.mode, effort: () => undefined, lead: () => "fake:a" };
    const hooks = new Hooks({ hooks: hookList, off: false, leftOut: [] }, where, w.bus);
    const notes: string[] = [];
    w.bus.on("hook-note", (line) => notes.push(line));
    const turns = [callTool("c1", "delegate", { description: "look", task: "Read a.txt", ...o.input }), reply("ok")];
    const session = new Session({
      lead: new FakeProvider("a", turns), tools: [w.tool], system: "t", ctx: w.ctx, bus: w.bus, hooks, tasks: w.tasks, inbox: () => w.tasks.take(),
    });
    const inputs = () => (existsSync(out) ? readFileSync(out, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    const results = () => session.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [{ output: p.output, isError: p.isError }] : [])));
    const command = (h: Hook) => [h.command, ...(h.args ?? [])].join(" ");
    return { ...w, session, inputs, results, notes, hookList, command };
  }
  const SUMMARY = "hand a task to Claude Code: look";

  it.each([
    ["a PreToolUse allow", [{ stdout: decide("allow") }]],
    ["a PermissionRequest allow", [{ event: "PermissionRequest" as Event, stdout: permission({ behavior: "allow" }) }]],
  ] as const)("with %s, still asks the question, and -p still refuses (QA 1)", async (_, says) => {
    const asking = lead({ mode: "ask", says: [...says], input: { worker: "claude-code" } });
    await asking.session.send("go");
    expect([asking.asked, asking.results(), asking.nothing()]).toEqual([
      [{ summary: SUMMARY, detail: HOST_READER }], [{ output: `The user declined: ${SUMMARY}`, isError: true }], asking.NOTHING,
    ]);
    const headless = lead({ mode: "project", headless: true, says: [...says], input: { worker: "claude-code" } });
    await headless.session.send("go");
    expect([headless.asked, headless.results(), headless.nothing()]).toEqual([
      [{ summary: SUMMARY, detail: HOST_READER }], [{ output: `${P}: ${SUMMARY}`, isError: true }], headless.NOTHING,
    ]);
  });

  it.each([
    ["a PreToolUse deny", [{ stdout: decide("deny", "no hand-offs") }]],
    ["a PermissionRequest deny", [{ event: "PermissionRequest" as Event, stdout: permission({ behavior: "deny", message: "no hand-offs" }) }]],
  ] as const)("with %s, refuses it, asking nothing and starting nothing", async (_, says) => {
    const s = lead({ mode: "ask", says: [...says], input: { worker: "claude-code" } });
    await s.session.send("go");
    expect([s.asked, s.results().map((r) => r.isError), s.nothing()]).toEqual([[], [true], s.NOTHING]);
    expect(s.results()[0]!.output).toMatch(/no hand-offs/);
  });

  it.each(["ask", "project", "auto"] as const)("in %s mode, a PreToolUse ask gives one question, W95 and W96 with the hook's reason as its note (QD 1)", async (mode) => {
    const s = lead({ mode, says: [{ stdout: decide("ask", "Check the worker") }], input: { worker: "claude-code" } });
    await s.session.send("go");
    expect([s.asked, s.judged, s.nothing()]).toEqual([[{ summary: SUMMARY, detail: HOST_READER, note: "A hook asks: Check the worker" }], [], s.NOTHING]);
  });

  it("asks nothing for a hand-off a W98 refusal ends, even when a hook asked", async () => {
    const s = lead({ mode: "ask", noProgram: true, says: [{ stdout: decide("ask", "Check the worker") }], input: { worker: "claude-code" } });
    await s.session.send("go");
    expect([s.asked, s.results(), s.nothing()]).toEqual([[], [{ output: W98.c, isError: true }], s.NOTHING]);
  });

  // Step 11's binding note: a worker the tool drops is no hand-off, so a hook's ask on it puts the hook's own question.
  it("puts the hook's own question for a worker dropped with an empty list, and the subagent answers", async () => {
    const s = lead({ mode: "project", workers: [], says: [{ stdout: decide("ask", "Sure?") }], input: { worker: "claude-code" }, answers: [true] });
    await s.session.send("go");
    const summary = 'delegate {"description":"look","task":"Read a.txt","worker":"claude-code"}';
    expect([s.asked, s.results(), s.lines()]).toEqual([[{ summary, note: "A hook asks: Sure?" }], [{ output: "a subagent's answer", isError: false }], []]);
  });

  it("puts the hook's own question for a worker dropped in a writer's own delegate, and its subagent answers", async () => {
    const own = tempDir("tachi-delegate-worker-hooks-");
    const script = path.join(own, "hook.cjs");
    writeFileSync(script, SCRIPT);
    const out = path.join(own, "inputs.jsonl");
    const ask: Hook = { event: "PreToolUse", matcher: { all: true }, command: process.execPath, args: [script, out, decide("ask", "Sure?"), "0"], async: false, where: '"PreToolUse"' };
    const turns: Turn[] = [callTool("c1", "delegate", { description: "look", task: "Find x.", worker: "claude-code" }), reply("found"), reply("done")];
    const bus = new Bus();
    const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: own, mode: () => "project", effort: () => undefined, lead: () => "fake:a" };
    const hooks = new Hooks({ hooks: [ask], off: false, leftOut: [] }, where, bus);
    const w = world({ mode: "project", subagents: new FakeProvider("w", turns), hooks, answers: [true] });
    const t = w.tasks.start("Change a.txt", { description: "edit", background: false, writes: true });
    expect((await t.done).state).toBe("done");
    expect(w.asked.map((a) => [a.summary, a.note])).toEqual([['delegate {"description":"look","task":"Find x.","worker":"claude-code"}', "A hook asks: Sure?"]]);
    expect([w.tasks.all[1]!.kind === "subagent" && w.tasks.all[1]!.claude, w.lines()]).toEqual([undefined, []]);
  });

  it("sends a hook the call's worker", async () => {
    const s = lead({ mode: "ask", says: [{ stdout: "" }], input: { worker: "claude-code" } });
    await s.session.send("go");
    expect(s.inputs().map((i) => i.tool_input)).toEqual([agent({ worker: "claude-code" })]);
  });

  it("shows a hook's rewrite of the task's text in the question and keeps the worker", async () => {
    const s = lead({ mode: "ask", says: [{ stdout: pre({ updatedInput: agent({ prompt: "Read b.txt", worker: "claude-code" }) }) }], input: { worker: "claude-code" } });
    await s.session.send("go");
    expect(s.asked).toEqual([{ summary: SUMMARY, detail: HOST_READER.replace("Read a.txt", "Read b.txt") }]);
  });

  it("refuses a hook's rewrite that changes the worker with W127a", async () => {
    const s = lead({ mode: "ask", says: [{ stdout: pre({ updatedInput: agent({ worker: "claude-code-api" }) }) }], input: { worker: "claude-code" } });
    await s.session.send("go");
    const why = '"worker" must be "claude-code", as a hook cannot change which worker a task goes to';
    const line = `A PreToolUse hook's rewrite of delegate could not be used (${why}): ${s.command(s.hookList[0]!)}`;
    expect([s.asked, s.results(), s.nothing()]).toEqual([[], [{ output: line, isError: true }], s.NOTHING]);
  });

  it("marks a failed reader's result as an error, `{id} failed: ` then W100d, and runs the PostToolUseFailure hooks", async () => {
    const s = lead({ mode: "never", standin: "error", says: [{ event: "PostToolUseFailure", stdout: "" }], input: { worker: "claude-code" } });
    await s.session.send("go");
    const text = "t1 failed: Claude Code reported an error: Made-up API error";
    expect(s.results()).toEqual([{ output: text, isError: true }]);
    expect(s.inputs().map((i) => [i.hook_event_name, i.error])).toEqual([["PostToolUseFailure", text]]);
  });

  it("marks a reader not started as an error with the frame alone", async () => {
    const s = lead({ mode: "never", standin: "auth-api-key", says: [], input: { worker: "claude-code" } });
    await s.session.send("go");
    expect(s.results()).toEqual([{ output: "t1 was not started: Claude Code would sign in with api_key, not the Claude plan.", isError: true }]);
  });

  it("refuses a key hand-off with 12a's subagent refusal when the request limit is reached", async () => {
    const budget = new Budget({ limits: { requests: 1, time: HOUR } });
    budget.takeRequest();
    const s = lead({ mode: "ask", budget, says: [], input: { worker: "claude-code-api" }, answers: [true] });
    await s.session.send("go");
    expect(s.results()).toEqual([{ output: noSubagent("requests"), isError: true }]);
    expect([s.asked.map((a) => a.summary), s.lines(), s.tasks.all.length]).toEqual([["hand a task to Claude Code on the API key: look"], [], 0]);
  });
});
