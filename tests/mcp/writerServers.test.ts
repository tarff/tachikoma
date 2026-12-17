import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget } from "../../src/core/budget.js";
import type { ErrorEvent } from "../../src/core/bus.js";
import { type Mode, PermissionGate } from "../../src/core/permissions.js";
import { type SubagentTask, Tasks } from "../../src/core/tasks.js";
import { NOT_MERGED, nothingMerged } from "../../src/core/writerText.js";
import type { CompletionRequest, Provider, Turn } from "../../src/core/types.js";
import type { Kit, WriterBox } from "../../src/core/writer.js";
import type { Executor } from "../../src/exec/executor.js";
import { LocalWorkspace, running } from "../../src/exec/local.js";
import type { Workspace } from "../../src/exec/workspace.js";
import type { Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import { pathsFor } from "../../src/hooks/tools.js";
import { notFoundLine } from "../../src/mcp/box.js";
import type { ServerConfig } from "../../src/mcp/config.js";
import { Servers } from "../../src/mcp/servers.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { Bus, callTool, Held, reply, tempDir } from "../helpers.js";
import { type FakeOptions, fakeServer, httpFake, readLog, standinBox } from "./fake.js";

// Release 12b plan, step 29 (choices 6 and 21; the design, section 3; answers.md, answers 95-98): a writer's own MCP
// servers. With the sandbox on, each box server the launch started in the lead's box starts again in the writer's
// container, working in its copy, and the writer gets all of its tools, its calls under the lead's rules; from host and
// remote servers, and with the sandbox off, it gets the trusted read-only tools only, as a reader does. Docker is a
// stand-in: the lead's box a BoxWorkspace whose helper runs with the host's Node over a test folder, as
// tests/sandbox/writerBox.test.ts's, and each box's servers started by tests/standin/dockerExec.mjs (fake.ts, standinBox),
// so they run on this machine. Nothing of the user's is started or read.

// A wait on another process: a few seconds for a busy machine, well inside the test's limit.
const WAIT = { timeout: 10_000 };
const P = "Not allowed in -p mode, where nobody can approve it";
const PAUSED = "Auto mode paused after 3 refusals; approving this resumes it.";

// A stand-in model: its turns in order, each request's tool names kept.
class Model implements Provider {
  readonly requests: string[][] = [];
  readonly at: number[] = []; // when each request came
  constructor(
    readonly id: string,
    private readonly turns: Turn[],
  ) {}
  async complete(req: CompletionRequest): Promise<Turn> {
    this.requests.push(req.tools.map((t) => t.name));
    this.at.push(Date.now());
    const next = this.turns.shift();
    if (!next) throw new Error("the stand-in model ran out of turns");
    return next;
  }
}

// The lead's box, as writerBox.test.ts stands it in: a BoxWorkspace over `folder`, its helper run with the host's Node.
function leadBox(folder: string) {
  const run: DockerRun = async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    return launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], o);
  };
  return new BoxWorkspace("lead", run, folder);
}

// A writer's box's workspace as writerBox.test.ts stands it in: the copy's work/ on the host, seen as /work.
function mapped(work: string): Workspace {
  const local = new LocalWorkspace(work, [{ path: work, write: true }]);
  const toHost = (s: string) => (s === "/work" || s.startsWith("/work/") ? path.join(work, ...s.slice("/work".length).split("/")) : s);
  const toBox = (v: unknown): unknown => {
    if (typeof v === "string") {
      const rel = path.relative(work, v);
      return path.isAbsolute(v) && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.posix.join("/work", ...rel.split(path.sep)) : v;
    }
    if (Array.isArray(v)) return v.map(toBox);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toBox(x)]));
    return v;
  };
  return new Proxy(local, {
    get(target, key) {
      if (key === "root") return "/work";
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => toBox(await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args.map((a) => (typeof a === "string" ? toHost(a) : a))));
    },
  }) as unknown as Workspace;
}

// No command runs in these tests.
const executor = {
  exec: () => Promise.reject(new Error("not used")),
  start: () => {
    throw new Error("not used");
  },
} as unknown as Executor;

type Entry = { name: string; host?: true; url?: string; trustedTools?: string[]; command?: string; fake?: FakeOptions };

// A launch as the kit sees it, the sandbox on (`boxed`, the default) with the box's `network`, or off: the lead's gate
// in `mode` (headless as -p makes it with `headless`; auto paused by three refusals with `paused`), its asker and judge
// recording and saying no; the lead's servers, `entries`, started and ready, the box ones in the lead's stand-in box
// ("b0x"); and Tasks with a kit whose writers' boxes are stand-ins of their own ("w-<tN>"), each recording its servers'
// starts. Each local fake logs to its own file, kept by name; a remote one is an HTTP fake at its `url`.
// The step's review fixes (answer 99): `startMs`, the servers' start limit; `budget`, Tasks' own; `fits`, whether one more
// box fits beside those running; `gone: false`, a box stop that cannot confirm the box gone; `stopFails`, each writer's
// servers' stop failing once it has stopped them; `readyFails`, each writer's wait for its servers failing, as an
// unforeseen failure between its box's start and its end would.
async function world(o: {
  worker: Provider | ((n: number) => Provider);
  entries: Entry[];
  mode?: Mode;
  headless?: true;
  paused?: true;
  network?: "on" | "off";
  boxed?: false;
  hooks?: Hook[];
  startMs?: number;
  budget?: Budget;
  fits?: (running: number) => boolean;
  gone?: false;
  stopFails?: true;
  readyFails?: true;
}) {
  const dir = realpathSync.native(tempDir("tachi-writer-mcp-"));
  const lead = path.join(dir, "lead");
  const data = path.join(dir, "data");
  mkdirSync(lead);
  writeFileSync(path.join(lead, "a.txt"), "old\n");
  const mode = o.mode ?? "ask";
  const questions: { summary: string; owner?: string; note?: string }[] = [];
  const judged: string[] = [];
  const gate = new PermissionGate(
    mode,
    async (summary, _d, owner, _p, _w, note) => (questions.push({ summary, ...(owner ? { owner: owner.name } : {}), ...(note ? { note } : {}) }), false),
    o.headless ? P : undefined,
    { root: lead, headless: o.headless ?? false, judge: async (action) => (judged.push(action.summary), { allow: false, reason: "no" }) },
  );
  if (o.paused) {
    for (let i = 0; i < 3; i++) await gate.require({ kind: "read", outside: true, summary: "read outside" }).catch(() => {});
    questions.length = 0;
    judged.length = 0;
  }
  const boxed = o.boxed ?? true;
  const leadMcp = standinBox(dir, { kind: "copy" });
  const boxes = new Map<string, ReturnType<typeof standinBox>>();
  const logs = new Map<string, string>();
  const configs: ServerConfig[] = [];
  const user = { where: "user" as const, trusted: null, alwaysLoad: true, written: "" };
  for (const e of o.entries) {
    const log = path.join(dir, `${e.name}.jsonl`);
    logs.set(e.name, log);
    const trust = { name: e.name, safe: e.name, trustedTools: e.trustedTools ?? [], ...(e.host && { host: e.host }) };
    if (e.url) {
      configs.push({ ...user, ...trust, entry: { kind: "http", url: e.url, headers: {} }, asWritten: { url: e.url, headers: {} } });
      continue;
    }
    const entry = { kind: "stdio" as const, command: e.command ?? process.execPath, args: [await fakeServer(dir, { log, ...e.fake })], env: {} };
    configs.push({ ...user, ...trust, entry, asWritten: entry });
  }
  const bus = new Bus();
  const errors: ErrorEvent[] = [];
  bus.on("error", (e) => void errors.push(e));
  const notes: string[] = [];
  bus.on("mcp-note", (line) => void notes.push(line));
  const answers = () => {
    throw new Error("no project server here, so no answers are read");
  };
  const servers = new Servers(configs, {
    root: dir, env: process.env, bus, answers, network: boxed ? (o.network ?? "on") : "none", lead: () => "fake:lead",
    ...(boxed && { box: leadMcp.box }), ...(o.startMs !== undefined && { startMs: o.startMs }),
  });
  if (o.stopFails || o.readyFails) {
    const writer = servers.writer.bind(servers);
    servers.writer = (box, own) => {
      const made = writer(box, own);
      const stopAll = made.stopAll.bind(made);
      if (o.stopFails) made.stopAll = async () => {
        await stopAll();
        throw new Error("made-up failure of the servers' stop");
      };
      if (o.readyFails) made.ready = () => Promise.reject(new Error("made-up failure of the wait"));
      return made;
    };
  }
  // The servers are stopped before the stand-ins are killed, then the folder is removed (tempDir's, registered first).
  onTestFinished(async () => {
    await servers.stopAll();
    await leadMcp.killAll();
    for (const box of boxes.values()) await box.killAll();
  });
  servers.startAll();
  await servers.ready();
  const order: string[] = [];
  // What was still running of a writer's servers when its box was stopped: each stand-in Docker not yet killed.
  const runningAtStop = new Map<string, number>();
  const startedAt = new Map<string, number>(); // when each writer's box was started
  const start = async (_copy: { work: string }, id: string): Promise<WriterBox> => {
    startedAt.set(id, Date.now());
    const box = standinBox(dir, { kind: "copy", id: `w-${id}` });
    boxes.set(id, box);
    const { kind: _, ...mcp } = box.box;
    const stop = async () => {
      const live = box.started().filter((s) => [...running].some((c) => c.pid === s.self && !c.killed && c.exitCode === null && c.signalCode === null));
      runningAtStop.set(id, live.length);
      order.push(`box ${id}`);
      return o.gone ?? true;
    };
    return { executor, workspace: mapped(_copy.work), stop, mcp };
  };
  // The box kit's Claude Code box (release 12c plan, step 16), which no task here asks for.
  const notClaude = async (): Promise<never> => {
    throw new Error("not used");
  };
  const workspace = boxed ? leadBox(lead) : new LocalWorkspace(lead);
  const kit: Kit = {
    folder: lead,
    data,
    session: () => "s1",
    tools: WRITER_TOOLS,
    instructions: "",
    ...(boxed && { box: { lead: workspace, shell: "bash", start, fits: o.fits ?? (() => true), claude: notClaude } }),
    merge: async (_copy, answer, writer) => (order.push(`merge ${writer.id}`), { text: answer, keep: false }),
  };
  const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: dir, mode: () => mode, effort: () => undefined, lead: () => "fake:lead" };
  const hooks = o.hooks && new Hooks({ hooks: o.hooks, off: false, leftOut: [] }, where, bus);
  hooks?.useServers(servers);
  let made = 0;
  const tasks = new Tasks({
    bus,
    max: 8,
    worker: () => (typeof o.worker === "function" ? o.worker(made++) : o.worker),
    system: "sub",
    tools: SUBAGENT_TOOLS,
    ctx: { root: lead, executor, workspace, gate },
    kit,
    mcp: servers,
    ...(o.budget && { budget: o.budget }),
    ...(hooks && { hooks, paths: pathsFor(dir, boxed ? { mode: "copy" } : null) }),
  });
  const write = (task = "change things") => tasks.start(task, { description: "edit", background: false, writes: true });
  const read = () => tasks.start("look", { description: "look", background: false });
  const results = (t: SubagentTask) =>
    t.messages!.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [{ output: p.output, isError: p.isError ?? false }] : [])));
  // The messages a fake was sent, over stdio or HTTP, as tests/mcp/tools.test.ts reads them.
  const sent = (name: string) => readLog(logs.get(name)!).flatMap((e) => (e.http ? (e.body ? [e.body] : []) : e.method ? [e] : []));
  const calls = (name: string, tool: string) => sent(name).filter((m) => m.method === "tools/call" && m.params.name === tool).map((m) => m.params.arguments);
  const initialized = (name: string) => sent(name).filter((m) => m.method === "initialize").length;
  return { dir, gate, questions, judged, servers, leadMcp, boxes, errors, notes, order, runningAtStop, startedAt, tasks, write, read, results, calls, initialized };
}

const hi = (name = "mcp__s__echo") => [callTool("c1", name, { text: "hi" }), reply("done")];
// The lead's copy of `name` ended, so only a writer's own copy can answer (and, by answer 97, it starts all the same).
async function endLeads(servers: Servers, name = "s") {
  await servers.server(name)!.callTool("exit", { code: 0 }, {}).catch(() => {});
  await vi.waitFor(() => expect(servers.server(name)!.state.is).toBe("stopped"), WAIT);
}

describe("a writer's own MCP servers (release 12b plan, step 29)", { timeout: 30_000 }, () => {
  it("starts a box server again per writer, in that writer's box at /work, offering it all of that server's tools", async () => {
    const models = [new Model("w1", [reply("done")]), new Model("w2", [reply("done")])];
    const w = await world({ worker: (n) => models[n]!, entries: [{ name: "s" }] });
    const [a, b] = [w.write(), w.write()];
    expect((await a.done).state).toBe("done");
    expect((await b.done).state).toBe("done");
    expect(w.leadMcp.started()).toHaveLength(1);
    for (const id of ["t1", "t2"]) {
      const started = w.boxes.get(id)!.started();
      expect(started).toHaveLength(1);
      expect(started[0]!.args.slice(0, 5)).toEqual(["exec", "-i", "-w", "/work", `w-${id}`]);
    }
    for (const m of models) expect(m.requests[0]).toEqual(expect.arrayContaining(["mcp__s__echo", "mcp__s__whoami", "mcp__s__write"]));
  });

  it("runs a trusted tool unasked in its own copy, started though the lead's copy has stopped", async () => {
    const w = await world({ worker: new Model("w", hi()), entries: [{ name: "s", trustedTools: ["echo"] }] });
    await endLeads(w.servers);
    const t = w.write();
    await t.done;
    expect(w.results(t)).toEqual([{ output: "hi", isError: false }]);
    expect([w.questions, w.judged]).toEqual([[], []]);
    expect(w.boxes.get("t1")!.started()).toHaveLength(1);
  });

  // Its grey note is the tool's own description, or the pause's line while auto mode is paused.
  const asked = (note = "Says it back") => [{ summary: 's: echo {"text":"hi"}', owner: "t1 (edit)", note }];
  const declined = { output: 'The user declined: s: echo {"text":"hi"}', isError: true };
  it.each([
    ["ask", {}, asked(), [], declined],
    ["project", {}, asked(), [], declined],
    ["auto", {}, [], ['s: echo {"text":"hi"}'], { output: "The judge refused: no", isError: true }],
    ["auto", { paused: true }, asked(PAUSED), [], declined],
    ["ask", { headless: true }, asked(), [], { output: `${P}: s: echo {"text":"hi"}`, isError: true }],
    ["never", { network: "off" }, [], [], { output: "hi", isError: false }],
  ] as const)("puts an untrusted call through its gate in %s mode %j", async (mode, more, questions, judged, result) => {
    const w = await world({ worker: new Model("w", hi()), entries: [{ name: "s" }], mode, ...more });
    await endLeads(w.servers);
    const t = w.write();
    await t.done;
    expect([w.questions, w.judged, w.results(t)]).toEqual([questions, judged, [result]]);
    expect(w.calls("s", "echo")).toEqual(result.isError ? [] : [{ text: "hi" }]);
  });

  it("gets only the trusted read-only tools of a host and a remote server, through the lead's, starting no second copy", async () => {
    const dir = tempDir("tachi-writer-mcp-remote-");
    const log = path.join(dir, "r.jsonl");
    const remote = await httpFake(dir, { log });
    const model = new Model("w", hi("mcp__h__echo"));
    const w = await world({
      worker: model,
      entries: [{ name: "s" }, { name: "h", host: true, trustedTools: ["echo"] }, { name: "r", url: remote.url, trustedTools: ["echo"] }],
    });
    const t = w.write();
    await t.done;
    const tools = model.requests[0]!;
    expect(tools).toEqual(expect.arrayContaining(["mcp__s__whoami", "mcp__h__echo", "mcp__r__echo"]));
    expect(tools.filter((n) => n.startsWith("mcp__h__") || n.startsWith("mcp__r__"))).toEqual(["mcp__h__echo", "mcp__r__echo"]);
    expect([w.results(t), w.questions]).toEqual([[{ output: "hi", isError: false }], []]);
    expect(w.initialized("h")).toBe(1);
    const remoteInits = readLog(log).filter((e) => e.http && e.body?.method === "initialize").length;
    expect(remoteInits).toBe(1);
    expect(w.boxes.get("t1")!.started()).toHaveLength(1); // its own copy of s alone
  });

  it("with the sandbox off gets the trusted read-only tools only", async () => {
    const model = new Model("w", [reply("done")]);
    const w = await world({ worker: model, boxed: false, entries: [{ name: "s", trustedTools: ["echo"] }] });
    expect((await w.write().done).state).toBe("done");
    expect(model.requests[0]!.filter((n) => n.startsWith("mcp__"))).toEqual(["mcp__s__echo"]);
    expect(w.boxes.size).toBe(0);
  });

  it("stops its servers before its box, which is stopped before the merge reads its copy", async () => {
    const w = await world({ worker: new Model("w", [reply("done")]), entries: [{ name: "s" }] });
    expect((await w.write().done).state).toBe("done");
    expect(w.boxes.get("t1")!.started()).toHaveLength(1);
    expect(w.runningAtStop.get("t1")).toBe(0);
    expect(w.order).toEqual(["box t1", "merge t1"]);
  });

  it("has an mcp_tool hook on its call reach its own box server, and a host one through the lead's", async () => {
    const hook = (server: string): Hook => ({
      event: "PreToolUse", matcher: { all: true }, command: "", mcp: { server, tool: "echo", input: { text: `hook ${server}` } },
      async: false, where: '"PreToolUse"',
    });
    const w = await world({
      worker: new Model("w", [callTool("c1", "read_file", { path: "a.txt" }), reply("done")]),
      entries: [{ name: "s" }, { name: "h", host: true }],
      mode: "never",
      hooks: [hook("s"), hook("h")],
    });
    await endLeads(w.servers);
    const t = w.write();
    await t.done;
    expect(w.calls("s", "echo")).toEqual([{ text: "hook s" }]);
    expect(w.calls("h", "echo")).toEqual([{ text: "hook h" }]);
    expect(w.errors.filter((e) => e.kind === "hook")).toEqual([]);
  });

  it("leaves a reader's tools as before: the trusted ones, on the lead's servers, no box started", async () => {
    const model = new Model("r", hi());
    const w = await world({ worker: model, entries: [{ name: "s", trustedTools: ["echo"] }] });
    const t = w.read();
    await t.done;
    expect(model.requests[0]!.filter((n) => n.startsWith("mcp__"))).toEqual(["mcp__s__echo"]);
    expect(w.results(t)).toEqual([{ output: "hi", isError: false }]);
    expect(w.boxes.size).toBe(0);
  });

  it("says a server that fails to start in its box named with the subagent, and goes on without it", async () => {
    const w = await world({ worker: new Model("w", [reply("done")]), entries: [{ name: "x", command: "tachi-no-such-server" }] });
    const line = `MCP server x failed to start: ${notFoundLine("tachi-no-such-server")}`;
    expect(w.errors.map((e) => e.message)).toEqual([line]);
    const r = await w.write().done;
    expect(r).toEqual({ state: "done", text: "done" });
    expect(w.errors.map((e) => e.message)).toEqual([line, `t1: ${line}`]);
    expect(w.errors[1]!.attempted).toBe("t1: MCP server x");
  });

  it("passes on none of its own servers' grey lines, which the lead's said at its start", async () => {
    const bad = { name: "bad", description: "bad", inputSchema: { type: "object", properties: { "a b": { type: "string" } } } };
    const w = await world({ worker: new Model("w", [reply("done")]), entries: [{ name: "s", fake: { tools: [bad] } }] });
    expect(w.notes).toHaveLength(1);
    expect((await w.write().done).state).toBe("done");
    expect(w.boxes.get("t1")!.started()).toHaveLength(1);
    expect(w.notes).toHaveLength(1);
  });

  it("says its own copy's stop, and tells the model, without the /mcp clause (answer 95)", async () => {
    const worker = new Held();
    const w = await world({ worker, entries: [{ name: "s", trustedTools: ["echo"] }] });
    const t = w.write();
    await vi.waitFor(() => expect(worker.asked.length).toBe(1), WAIT);
    // Its copy's process ends while the request that offered echo waits, as a server that crashes would.
    process.kill(w.boxes.get("t1")!.started()[0]!.child!, "SIGKILL");
    const stopLine = () => w.errors.find((e) => e.message.startsWith("t1: MCP server s stopped: "))?.message;
    await vi.waitFor(() => expect(stopLine()).toBeDefined(), WAIT);
    worker.answer(callTool("c1", "mcp__s__echo", { text: "hi" }));
    await vi.waitFor(() => expect(worker.asked.length).toBe(2), WAIT);
    worker.answer("done");
    await t.done;
    expect(stopLine()).toMatch(/^t1: MCP server s stopped: [^;]+\.$/);
    expect(stopLine()).not.toContain("/mcp");
    expect(w.results(t)).toEqual([{ output: "The MCP server s has stopped.", isError: true }]);
    expect(w.servers.server("s")!.state.is).toBe("ready");
  });
});

// The step's review fixes (answer 99): a failure of its servers' stop still stops its box, with its room as that stop
// leaves it (step 27; answer 92); and its wait for its servers ends at their start limit or at a stop, counted as
// working time.
describe("a writer's own MCP servers: their stop and its wait for them", { timeout: 30_000 }, () => {
  // A fake that answers nothing once `gate` exists, made after the lead's copy is ready, so only a writer's copy is quiet.
  const quietOnce = (gate: string): FakeOptions => ({ start: `if (require("node:fs").existsSync(${JSON.stringify(gate)})) process.stdout.write = () => true;` });
  const quietWorld = async (o: Omit<Parameters<typeof world>[0], "entries">) => {
    const gate = path.join(tempDir("tachi-writer-mcp-gate-"), "quiet");
    const w = await world({ ...o, entries: [{ name: "s", fake: quietOnce(gate) }] });
    writeFileSync(gate, "");
    return w;
  };
  const inItsWait = async (w: Awaited<ReturnType<typeof world>>, t: SubagentTask) => {
    await vi.waitFor(() => expect(w.boxes.get(t.id)?.started()).toHaveLength(1), WAIT);
    expect(t.stage).toBe("starting");
  };

  it("stops its box though its servers' stop fails, merges, and gives its room back to the writer waiting for it", async () => {
    const models = [new Model("w1", [reply("done")]), new Model("w2", [reply("done")])];
    const w = await world({ worker: (n) => models[n]!, entries: [{ name: "s" }], stopFails: true, fits: (running) => running < 1 });
    const [a, b] = [w.write(), w.write()];
    expect(await a.done).toEqual({ state: "done", text: "done" });
    expect(await b.done).toEqual({ state: "done", text: "done" });
    for (const id of ["t1", "t2"]) expect(w.order.filter((e) => e.endsWith(id))).toEqual([`box ${id}`, `merge ${id}`]);
    expect(w.runningAtStop.get("t1")).toBe(0);
  });

  it("keeps the room of a writer whose servers' stop fails and whose box is not confirmed gone", async () => {
    const w = await world({ worker: () => new Model("w", [reply("done")]), entries: [{ name: "s" }], stopFails: true, gone: false, fits: (running) => running < 1 });
    const [a, b] = [w.write(), w.write()];
    expect(await a.done).toEqual({ state: "done", text: `done\n\n${nothingMerged("t1", NOT_MERGED.unconfirmed, false)}` });
    expect(w.order).toEqual(["box t1"]);
    expect([...w.boxes.keys()]).toEqual(["t1"]);
    w.tasks.stop(b.id);
    expect((await b.done).state).toBe("stopped");
    expect([...w.boxes.keys()]).toEqual(["t1"]);
  });

  it("stops its box when a failure on the way leaves its servers to its end, whose stop fails too", async () => {
    const models = [new Model("w1", []), new Model("w2", [reply("done")])];
    const w = await world({ worker: (n) => models[n]!, entries: [{ name: "s" }], stopFails: true, readyFails: true, fits: (running) => running < 1 });
    const [a, b] = [w.write(), w.write()];
    expect(await a.done).toMatchObject({ state: "failed" });
    expect(w.order.filter((e) => e.endsWith("t1"))).toEqual(["box t1"]);
    expect(w.runningAtStop.get("t1")).toBe(0);
    expect(models[0]!.requests).toEqual([]);
    expect((await b.done).state).toBe("failed"); // its room given back, it started, and its own wait failed the same
    expect(w.order.filter((e) => e.endsWith("t2"))).toEqual(["box t2"]);
  });

  it("waits for its servers no longer than their start limit, then goes on without the one that did not answer", async () => {
    const model = new Model("w", [reply("done")]);
    const w = await quietWorld({ worker: model, startMs: 1_000 });
    const t = w.write();
    await inItsWait(w, t);
    expect(model.requests).toEqual([]);
    expect(await t.done).toEqual({ state: "done", text: "done" });
    expect(model.at[0]! - w.startedAt.get("t1")!).toBeGreaterThanOrEqual(950);
    expect(w.errors.map((e) => e.message)).toEqual(["t1: MCP server s failed to start: it did not answer within 1 s"]);
  });

  it("ends its wait for its servers at a stop, long before their start limit, and stops its box", async () => {
    const model = new Model("w", [reply("done")]);
    const w = await quietWorld({ worker: model });
    const t = w.write();
    await inItsWait(w, t);
    const stopped = Date.now();
    w.tasks.stop(t.id);
    expect((await t.done).state).toBe("stopped");
    expect(Date.now() - stopped).toBeLessThan(10_000); // the limit is 30 s
    expect(model.requests).toEqual([]);
    expect(w.order).toEqual(["box t1"]);
    expect(w.runningAtStop.get("t1")).toBe(0);
  });

  it("counts its wait for its servers as working time", async () => {
    const budget = new Budget();
    const w = await quietWorld({ worker: new Model("w", [reply("done")]), budget });
    expect(budget.clockRunning).toBe(false);
    const t = w.write();
    await inItsWait(w, t);
    expect(budget.clockRunning).toBe(true);
    w.tasks.stop(t.id);
    await t.done;
    expect(budget.clockRunning).toBe(false);
  });
});
