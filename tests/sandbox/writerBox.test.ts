import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type Mode, PermissionGate } from "../../src/core/permissions.js";
import { type SubagentTask, Tasks } from "../../src/core/tasks.js";
import type { Message, Provider, Turn } from "../../src/core/types.js";
import { type Kit, mergeCopy, type WriterBox, type WriterCopy } from "../../src/core/writer.js";
import { containerWhy, NOT_MERGED, nothingMerged, outsideCopy, WHERE, writerNotStarted } from "../../src/core/writerText.js";
import { type ExecResult, type Executor, MAX_TOOL_OUTPUT, type Running } from "../../src/exec/executor.js";
import { LocalWorkspace } from "../../src/exec/local.js";
import { CommandLog } from "../../src/exec/log.js";
import type { Workspace } from "../../src/exec/workspace.js";
import type { Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import { pathsFor } from "../../src/hooks/tools.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import type { Room } from "../../src/sandbox/executor.js";
import { heldCopies, keptCopies } from "../../src/sandbox/writerCopy.js";
import { startWriterBox, type WriterBoxInfo, WriterWorkspace } from "../../src/sandbox/writerBox.js";
import { WRITER_TOOLS } from "../../src/tools/index.js";
import { Bus, callTool, FakeProvider, Held, reply, tempDir } from "../helpers.js";

// Release 12b plan, step 26: a writer's container. With the sandbox live or copy, a writer's copy is taken through the
// lead's box (step 9, in step 25b's batched form), its session runs in a container of its own over its copy's work/,
// and its merge goes into the lead's folder through the lead's box (step 16's box target). Docker is a stand-in here:
// the lead's box is a BoxWorkspace whose helper runs with the host's Node over a test folder (as writerCopy.test.ts's
// stand-in), and a writer's box is the kit's to start, a stand-in of the test's own over the copy's work/. What these
// cannot show (Docker's own paths, a real box's /work) is shown with real Docker in tests/sandbox/boxWorkspace.test.ts.

// Every path this process hands node:fs while `spy.state.on`, as writerCopy.test.ts's spy records them (step 9), for
// the tests that nothing on the host opens a path in a folder a box runs over. Each call is the real one.
const spy = vi.hoisted(() => {
  const state = { on: false, paths: [] as string[] };
  const wrap = (fn: (...a: unknown[]) => unknown) => {
    const watched = function (this: unknown, ...args: unknown[]) {
      if (state.on) for (const a of args.slice(0, 2)) if (typeof a === "string") state.paths.push(a);
      return fn.apply(this, args);
    };
    for (const [key, own] of Object.entries(fn)) (watched as unknown as Record<string, unknown>)[key] = typeof own === "function" ? wrap(own as (...a: unknown[]) => unknown) : own;
    return watched;
  };
  const watch = (mod: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...mod };
    for (const [name, fn] of Object.entries(mod)) if (typeof fn === "function" && /^[a-z]/.test(name)) out[name] = wrap(fn as (...a: unknown[]) => unknown);
    return out;
  };
  return { state, watch };
});
vi.mock("node:fs", async (original) => spy.watch(await original()));
vi.mock("node:fs/promises", async (original) => spy.watch(await original()));

// The paths the spy saw under `folder`, letter case aside. The folder's own real path is taken on the host for its
// merge lock's name (A6; datadir.ts, projectFile), as for the lead's own writes in a box: no path in it is opened.
const under = (folder: string) => spy.state.paths.filter((p) => path.resolve(p).toLowerCase().startsWith(`${path.resolve(folder).toLowerCase()}${path.sep}`));

type Asked = { op: string };
// The lead's box: a BoxWorkspace over `folder`, its helper run with the host's Node (writerCopy.test.ts's stand-in,
// choice 69); each call's request recorded. Anything else docker is asked is answered with exit 0, the box said to run.
function leadBox(folder: string) {
  const asked: Asked[] = [];
  const run: DockerRun = async (args, o = {}) => {
    if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
    if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
    const rest = args.slice(args.indexOf("_") + 1);
    asked.push(o.input ? (JSON.parse(o.input.toString("utf8")) as { request: Asked }).request : { op: "raw" });
    return launch(process.execPath, ["-e", ...rest], o);
  };
  return { workspace: new BoxWorkspace("lead", run, folder), asked };
}

// A writer's box as the tests here stand it in: its workspace the copy's work/ on the host, seen as /work (each path
// given as /work/... taken to work/, each path work/ gives back named in /work), and its commands a stand-in's: "serve"
// runs until stopped, anything else ends at once with exit code 0. `order` gets each stop, a command's and the box's.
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
function shellOf(order: string[]) {
  const ran: string[] = [];
  const executor: Executor = {
    exec: async () => {
      throw new Error("not used");
    },
    start(command): Running {
      ran.push(command);
      const log = new CommandLog();
      if (command !== "serve") return { log, done: Promise.resolve<ExecResult>({ code: 0, signal: null, stdout: `ran ${command}\n`, stderr: "" }), stop() {} };
      let end!: (r: ExecResult) => void;
      const done = new Promise<ExecResult>((resolve) => (end = resolve));
      return { log, done, stop: () => (order.push(`stopped ${command}`), end({ code: null, signal: "SIGKILL", stdout: "", stderr: "" })) };
    },
  };
  return { executor, ran };
}

const results = (messages: Message[]) => messages.at(-1)!.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
const turns = (...t: Turn[]) => t;
// Each copy through the stand-in starts a few Node processes, so the wait is longer than vi.waitFor's own second.
const asked = (worker: Held, n: number) => vi.waitFor(() => expect(worker.asked.length).toBe(n), { timeout: 10_000 });

// A launch with the sandbox on, as the kit sees it: the user's folder (`project`, where hooks run), the folder the
// lead's box runs over (`lead`, holding `tree`), a data folder, the lead's gate in `mode` (its asker and judge record
// and say no), and Tasks with a kit whose writers' boxes are `boxes`' stand-ins, each stop saying `gone`.
async function world(o: { worker: Provider | ((n: number) => Provider); mode?: Mode; tree?: Record<string, string>; gone?: boolean; refused?: string; hooks?: Hook[] }) {
  const dir = realpathSync.native(tempDir("tachi-writerbox-"));
  const project = path.join(dir, "project");
  const lead = path.join(dir, "lead");
  const data = path.join(dir, "data");
  mkdirSync(project);
  for (const [rel, text] of Object.entries(o.tree ?? { "a.txt": "old\n", "sub/b.txt": "b\n" })) {
    mkdirSync(path.dirname(path.join(lead, rel)), { recursive: true });
    writeFileSync(path.join(lead, rel), text);
  }
  const mode = o.mode ?? "ask";
  const questions: { summary: string; owner?: string }[] = [];
  const judged: string[] = [];
  const gate = new PermissionGate(mode, async (summary, _d, owner) => (questions.push({ summary, ...(owner ? { owner: owner.name } : {}) }), false), undefined, {
    root: lead,
    judge: async (action) => (judged.push(action.summary), { allow: false, reason: "no" }),
  });
  const box = leadBox(lead);
  const order: string[] = [];
  const shells = new Map<string, ReturnType<typeof shellOf>>();
  const started: { id: string; work: string }[] = [];
  const start = async (copy: WriterCopy, id: string): Promise<WriterBox | { refused: string; gone: boolean }> => {
    started.push({ id, work: copy.work });
    if (o.refused !== undefined) return { refused: o.refused, gone: true };
    const shell = shellOf(order);
    shells.set(id, shell);
    return { executor: shell.executor, workspace: mapped(copy.work), stop: async () => (order.push(`box ${id}`), o.gone ?? true) };
  };
  const kit: Kit = {
    folder: lead,
    data,
    session: () => "s1",
    tools: WRITER_TOOLS,
    instructions: "",
    box: { lead: box.workspace, shell: "bash", start },
    merge: (copy, answer, writer) => {
      order.push(`merge ${writer.id}`);
      return mergeCopy(copy, answer, writer, { gate, folder: lead, box: box.workspace, data, where: WHERE.copy, filesChanged: () => {}, say: () => {}, backups: { kind: "session", data } });
    },
  };
  const bus = new Bus();
  const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: project, mode: () => mode, effort: () => undefined, lead: () => "fake:lead" };
  let made = 0;
  const tasks = new Tasks({
    bus,
    max: 8,
    worker: () => (typeof o.worker === "function" ? o.worker(made++) : o.worker),
    system: "sub",
    tools: WRITER_TOOLS,
    ctx: { root: lead, executor: shellOf(order).executor, workspace: box.workspace, gate },
    kit,
    ...(o.hooks ? { hooks: new Hooks({ hooks: o.hooks, off: false, leftOut: [] }, where, bus), paths: pathsFor(project, { mode: "copy" }) } : {}),
  });
  const write = (task = "change things") => tasks.start(task, { description: "edit", background: false, writes: true });
  const copyOf = (id = "t1") => path.join(data, "writers", "s1", id);
  return { dir, project, lead, data, questions, judged, box, order, shells, started, tasks, bus, write, copyOf, work: (id = "t1") => path.join(copyOf(id), "work") };
}

describe("a writer's container (stand-in Docker)", { timeout: 15_000 }, () => {
  it("takes its copy and merges through the lead's box, opening nothing on the host in the folder that box runs over", async () => {
    const worker = new Held();
    const w = await world({ mode: "project", worker });
    spy.state.paths = [];
    spy.state.on = true;
    try {
      const t = w.write();
      await asked(worker, 1);
      expect(w.started).toEqual([{ id: "t1", work: w.work() }]);
      worker.answer(callTool("c1", "write_file", { path: "a.txt", content: "new\n" }));
      await asked(worker, 2);
      worker.answer("done");
      await t.done;
    } finally {
      spy.state.on = false;
    }
    expect(under(w.lead)).toEqual([]);
    expect(w.box.asked.map((r) => r.op)).toContain("takeMany");
    expect(w.box.asked.map((r) => r.op)).toEqual(expect.arrayContaining(["look", "copyOut"]));
    expect(readFileSync(path.join(w.lead, "a.txt"), "utf8")).toBe("new\n");
    expect(w.questions).toEqual([]);
  });

  it("in never mode merges into the session's copy through the lead's box with no question, nothing opened on the host there", async () => {
    const w = await world({ mode: "never", worker: new FakeProvider("w", turns(callTool("c1", "write_file", { path: "a.txt", content: "new\n" }), reply("done"))) });
    spy.state.paths = [];
    spy.state.on = true;
    let r;
    try {
      r = await w.write().done;
    } finally {
      spy.state.on = false;
    }
    expect(under(w.lead)).toEqual([]);
    expect(r.state).toBe("done");
    expect(readFileSync(path.join(w.lead, "a.txt"), "utf8")).toBe("new\n");
    expect([w.questions, w.judged]).toEqual([[], []]);
  });

  // fastcopy plan, 3.4: counting only the calls the copy itself makes into the lead's box, a copy of a folder nothing is
  // writing to makes as many for a small tree as for a larger one.
  it("copies a small tree and a larger one, nothing writing to either, in the same number of calls into the lead's box", async () => {
    const counts: number[] = [];
    for (const n of [2, 40]) {
      const worker = new Held();
      const tree = Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.txt`, `file ${i}\n`]));
      const w = await world({ worker, tree });
      const t = w.write();
      await asked(worker, 1);
      counts.push(w.box.asked.length);
      worker.answer("done");
      await t.done;
    }
    expect(counts[0]).toBe(counts[1]);
  });

  it("is shown starting its container once copied, and runs its session in it: the shell tool beside the file tools, rooted at /work", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const stages: (string | undefined)[] = [];
    w.bus.on("tasks", () => void stages.push((w.tasks.all[0] as SubagentTask | undefined)?.stage));
    const t = w.write();
    await asked(worker, 1);
    expect(stages.filter((s, i) => i === 0 || s !== stages[i - 1])).toEqual([undefined, "copying", "starting", undefined]);
    expect(worker.asked[0]!.tools.map((s) => s.name)).toEqual(["read_file", "find_files", "search_files", "write_file", "edit_file", "shell", "shell_output", "stop_task", "delegate"]);
    expect(worker.asked[0]!.system).toContain("You work in your own copy of the user's project, at /work.");
    worker.answer("done");
    await t.done;
  });

  it("stops its background command, then its box, which must be gone, before its copy is read for the merge", async () => {
    const w = await world({ mode: "never", worker: new FakeProvider("w", turns(callTool("c1", "shell", { command: "serve", background: true }), reply("done"))) });
    const r = await w.write().done;
    expect(r.state).toBe("done");
    expect(w.order).toEqual(["stopped serve", "box t1", "merge t1"]);
  });

  it("when its box cannot be confirmed gone, reads nothing of its copy: W71's last reason, the copy under its holding name and unlisted, also after the session's end", async () => {
    const worker = new Held();
    const w = await world({ mode: "never", worker, gone: false });
    const t = w.write();
    await asked(worker, 1);
    worker.answer(callTool("c1", "write_file", { path: "a.txt", content: "new\n" }));
    await asked(worker, 2);
    spy.state.paths = [];
    spy.state.on = true;
    let r;
    try {
      worker.answer("done");
      r = await t.done;
      w.tasks.close();
      await w.tasks.finishing();
    } finally {
      spy.state.on = false;
    }
    expect(r).toEqual({ state: "done", text: `done\n\n${nothingMerged("t1", NOT_MERGED.unconfirmed, true)}` });
    expect(r.text).not.toContain("tachi review");
    expect(under(w.work())).toEqual([]);
    expect(w.order).toEqual(["box t1"]);
    expect(readFileSync(path.join(w.lead, "a.txt"), "utf8")).toBe("old\n");
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect((await heldCopies("s1", w.data)).map((h) => h.folder)).toEqual([w.copyOf()]);
  });

  it("whose container cannot start fails with W72, its copy removed", async () => {
    const w = await world({ worker: new FakeProvider("w", turns(reply("done"))), refused: containerWhy("made-up words") });
    expect(await w.write().done).toEqual({ state: "failed", text: writerNotStarted("t1", containerWhy("made-up words")) });
    expect(existsSync(w.copyOf())).toBe(false);
  });

  it.each([
    ["ask", { asked: ["run: echo hi"], judged: [], ran: [] }],
    ["auto", { asked: [], judged: ["run: echo hi"], ran: [] }],
    ["never", { asked: [], judged: [], ran: ["echo hi"] }],
  ] as const)("puts a command in its box through its gate: %s mode", async (mode, want) => {
    const w = await world({ mode, worker: new FakeProvider("w", turns(callTool("c1", "shell", { command: "echo hi" }), reply("done"))) });
    await w.write().done;
    expect(w.questions.filter((q) => q.summary.startsWith("run")).map((q) => q.summary)).toEqual(want.asked);
    if (want.asked.length) expect(w.questions[0]!.owner).toBe("t1 (edit)");
    expect(w.judged.filter((s) => s.startsWith("run"))).toEqual(want.judged);
    expect(w.shells.get("t1")!.ran).toEqual(want.ran);
  });

  // Answer 89 (A16, "Route + own only"): a writer's background commands are its own: their endings go to it, never the
  // lead, and its shell_output and stop_task see only its own; the lead's command and another writer's get today's
  // "No task" line.
  it("owns its background commands: their endings reach it, and it can neither read nor stop the lead's or another writer's", async () => {
    const first = new Held();
    const second = new Held();
    const w = await world({ mode: "never", worker: (n) => (n === 0 ? first : second) });
    // The lead's own background command, as its shell tool adopts one.
    const leadRun = shellOf([]).executor.start("serve", w.lead);
    const leadCommand = w.tasks.adopt(leadRun, { command: "serve" });
    expect(leadCommand.id).toBe("t1");
    const a = w.write();
    await asked(first, 1);
    first.answer(callTool("c1", "shell", { command: "serve", background: true }));
    await asked(first, 2);
    expect(results(first.asked[1]!.messages)).toEqual(["Started t3 in the background."]);
    first.answer(callTool("c2", "shell", { command: "quick", background: true }));
    await asked(first, 3);
    const b = w.write();
    await asked(second, 1);
    const tries = [["shell_output", "t1"], ["stop_task", "t1"], ["shell_output", "t3"], ["stop_task", "t3"]] as const;
    for (const [i, [name, id]] of tries.entries()) {
      second.answer(callTool(`d${i}`, name, { id }));
      await asked(second, i + 2);
    }
    expect(second.asked.slice(1).map((r) => results(r.messages))).toEqual([["No task t1."], ["No task t1."], ["No task t3."], ["No task t3."]]);
    second.answer("done");
    await b.done;
    // Its own: read, and its quick command's ending in its next request, never the lead's.
    first.answer(callTool("c3", "shell_output", { id: "t3" }));
    await asked(first, 4);
    expect(results(first.asked[3]!.messages)).toEqual(["t3 is still running.\nNo new output."]);
    expect(JSON.stringify(first.asked.slice(2).map((r) => r.messages.at(-1)))).toContain("Background command t4 (quick) ended with exit code 0");
    expect(w.tasks.take().join("\n")).not.toContain("t4");
    first.answer("done");
    await a.done;
    expect(w.tasks.get("t3")!.state).toBe("stopped");
    expect(leadCommand.state).toBe("running");
    leadRun.stop();
  });

  // W70: a conflict with the sandbox on gives each text conflict's markers in the lead's answer, within the tool output
  // limit, as the lead cannot read the copy's folders in the data folder through its box.
  it("gives W70 on a conflict, its markers within the tool output limit", async () => {
    const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
    const worker = new Held();
    const w = await world({ mode: "never", worker, tree: { "a.txt": `${big}\n` } });
    const t = w.write();
    await asked(worker, 1);
    worker.answer(callTool("c1", "write_file", { path: "a.txt", content: `writer\n${big}\n` }));
    await asked(worker, 2);
    writeFileSync(path.join(w.lead, "a.txt"), `lead\n${big}\n`);
    worker.answer("done");
    const r = await t.done;
    const w70 = r.text.slice("done\n\n".length);
    expect(w70).toMatch(/^Nothing was merged from t1: these files were also changed in the folder since its copy was taken and could not be merged: a\.txt\.\na\.txt, with both versions marked:\n {5}1\t<<<<<<< /);
    expect(w70).toContain("[cut: ");
    expect(w70.endsWith("The copy is kept for the user's tachi review.")).toBe(true);
    expect(w70.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
  });

  // Answer 90 ("The writer's copy"): a boxed writer's hooks are sent its box's /work paths and start in the user's own
  // folder, as copy mode's do; a rewrite naming the copy's own file by its Windows path is taken to /work, and one
  // naming the user's real project is refused with W64.
  const SCRIPT = `const fs = require("fs");
const [out, to] = process.argv.slice(2);
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => {
  const input = JSON.parse(text);
  fs.appendFileSync(out, JSON.stringify({ input, cwd: process.cwd() }) + "\\n");
  if (to) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input.tool_input, file_path: to } } }));
});`;
  function recorder() {
    const own = tempDir("tachi-writerbox-hooks-");
    const script = path.join(own, "hook.cjs");
    writeFileSync(script, SCRIPT);
    const out = path.join(own, "pre.jsonl");
    const hook: Hook = { event: "PreToolUse", matcher: { names: ["Write"] }, command: process.execPath, args: [script, out, ""], async: false, where: "" };
    const seen = () => readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { input: Record<string, any>; cwd: string });
    return { hook, seen };
  }

  it("sends a hook on its call the box's /work path, run in the user's folder", async () => {
    const r = recorder();
    const w = await world({ mode: "never", hooks: [r.hook], worker: new FakeProvider("w", turns(callTool("c1", "write_file", { path: "a.txt", content: "new\n" }), reply("done"))) });
    await w.write().done;
    const [seen] = r.seen();
    expect(seen!.input.tool_input.file_path).toBe("/work/a.txt");
    expect([seen!.input.cwd, seen!.cwd]).toEqual([w.project, w.project]);
  });

  it("refuses with W64 a hook's rewrite naming the user's real project", async () => {
    const r = recorder();
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "a.txt", content: "new\n" }), reply("done")));
    const w = await world({ mode: "never", hooks: [r.hook], worker });
    const target = path.join(w.project, "a.txt");
    r.hook.args![2] = target;
    await w.write().done;
    expect(results(worker.seen[1]!)).toEqual([outsideCopy(target)]);
    expect(existsSync(target)).toBe(false);
  });

  it.runIf(process.platform === "win32")("takes a hook's rewrite naming the copy's own file by its Windows path to /work", async () => {
    const r = recorder();
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "x.txt", content: "new\n" }), reply("done")));
    const w = await world({ mode: "never", hooks: [r.hook], worker });
    r.hook.args![2] = path.join(w.work(), "a.txt");
    expect((await w.write().done).state).toBe("done");
    expect(readFileSync(path.join(w.lead, "a.txt"), "utf8")).toBe("new\n");
  });

  it("takes a nested writer's copy through its parent's box and merges it there", async () => {
    const parent = new Held();
    const child = new FakeProvider("c", turns(callTool("c1", "write_file", { path: "sub/b.txt", content: "child\n" }), reply("child done")));
    const w = await world({ mode: "never", worker: (n) => (n === 0 ? parent : child) });
    const t = w.write();
    await asked(parent, 1);
    parent.answer(callTool("p1", "delegate", { description: "deeper", task: "change b", write: true }));
    await vi.waitFor(() => expect(w.started.map((s) => s.id)).toEqual(["t1", "t2"]));
    await asked(parent, 2);
    expect(readFileSync(path.join(w.work("t1"), "sub", "b.txt"), "utf8")).toBe("child\n");
    parent.answer("done");
    expect((await t.done).state).toBe("done");
    expect(w.order).toEqual(["box t2", "box t1", "merge t1"]);
    expect(readFileSync(path.join(w.lead, "sub", "b.txt"), "utf8")).toBe("child\n");
  });
});

// startWriterBox, with a stand-in Docker recording each call.
describe("startWriterBox", () => {
  const ROOM: Room = { cpus: 8, memory: 16 * 2 ** 30, unlimited: [], rootless: false };
  const INFO: WriterBoxInfo = {
    image: "tachikoma-sandbox:0123456789ab",
    limits: { memory: 4 * 2 ** 30, cpus: 4, pids: 1024 },
    room: ROOM,
    user: "1000:1000",
    env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "/work" },
    network: "off",
  };
  const fake = (fail?: (args: string[]) => string | undefined) => {
    const calls: string[][] = [];
    const run: DockerRun = async (args) => {
      calls.push(args);
      const err = fail?.(args);
      if (err !== undefined) return { code: 1, out: "", err: `${err}\n` };
      if (args[0] === "run") return { code: 0, out: "w0x\n", err: "" };
      if (args[0] === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return { code: 0, out: "oom_kill 0\n", err: "" };
      return { code: 0, out: "", err: "" };
    };
    return { run, calls };
  };

  it("starts the box from the lead's image with its limits, mounting only the copy's work/, labelled, then makes it a git repository", async () => {
    const work = path.join(tempDir("tachi-writerbox-start-"), "work");
    const d = fake();
    const got = await startWriterBox(INFO, { work }, "t3", "s1", d.run);
    if ("refused" in got) throw new Error(got.refused);
    const run = d.calls[0]!;
    expect(run.filter((a, i) => run[i - 1] === "-v")).toEqual([`${work}:/work`]);
    expect(run.slice(run.indexOf("--network"), run.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(run).toEqual(expect.arrayContaining(["--memory", String(4 * 2 ** 30), "--cpus", "4", "--pids-limit", "1024", "GIT_CONFIG_VALUE_0=/work", "tachikoma.session=s1", "tachikoma.subagent=t3", INFO.image]));
    expect(d.calls.filter((c) => c[0] === "exec" && c.includes("git")).map((c) => c.slice(c.indexOf("git") + 1, c.indexOf("git") + 2))).toEqual([["init"], ["add"], ["-c"]]);
    expect(got.workspace).toBeInstanceOf(WriterWorkspace);
    expect(got.workspace.root).toBe("/work");
    await expect(got.stop()).resolves.toBe(true);
    expect(d.calls.at(-1)).toEqual(["rm", "-f", "w0x"]);
  });

  it("gives W72's words when the container cannot start, and when its git repository cannot be made, removing the box", async () => {
    const work = path.join(tempDir("tachi-writerbox-start-"), "work");
    const noStart = await startWriterBox(INFO, { work }, "t3", "s1", fake((a) => (a[0] === "run" ? "docker: made-up refusal." : undefined)).run);
    expect(noStart).toEqual({ refused: containerWhy("docker: made-up refusal"), gone: true });
    const d = fake((a) => (a.includes("init") ? "fatal: made-up git failure" : undefined));
    expect(await startWriterBox(INFO, { work }, "t3", "s1", d.run)).toEqual({ refused: containerWhy("fatal: made-up git failure"), gone: true });
    expect(d.calls.at(-1)).toEqual(["rm", "-f", "w0x"]);
  });

  it("takes a path that leaves /work by its text as outside, for the gate's W64, before the box is asked", async () => {
    const calls: string[][] = [];
    const ws = new WriterWorkspace("w0x", async (args) => (calls.push(args), { code: 0, out: "", err: "" }));
    for (const p of ["/etc/hostname", "../x.txt", "/work/../etc/passwd"]) {
      const abs = path.posix.resolve("/work", p);
      expect(await ws.resolve(p)).toEqual({ abs, outside: true, shown: abs, real: abs, linked: false });
    }
    expect(calls).toEqual([]);
  });

  // Step 26's review (answer 91, fix 1): on Windows a whole host path (a drive letter, or \\server) is not a name in
  // /work: one outside the writer's copy goes to the gate as outside, for W64, before the box is asked, and one inside
  // it is taken to its /work path.
  it.runIf(process.platform === "win32")("takes a Windows path outside the writer's copy as outside, and one inside it to its /work path", async () => {
    const host = "C:\\data\\writers\\s1\\t1\\work";
    const sent: string[] = [];
    const answer = { abs: "/work/sub/a.txt", outside: false, shown: "/work/sub/a.txt", real: "/work/sub/a.txt", linked: false };
    const run: DockerRun = async (_args, o = {}) => {
      if (o.input) sent.push((JSON.parse(o.input.toString("utf8")) as { request: { path: string } }).request.path);
      return { code: 0, out: JSON.stringify({ ok: answer }), err: "" };
    };
    const ws = new WriterWorkspace("w0x", run, "/work", undefined, host);
    for (const p of ["C:\\project\\a.txt", "\\\\server\\share\\a.txt", "C:\\data\\writers\\s1\\t10\\work\\a.txt", "D:\\a.txt"]) {
      expect(await ws.resolve(p)).toEqual({ abs: p, outside: true, shown: p, real: p, linked: false });
    }
    expect(sent).toEqual([]);
    expect(await ws.resolve("c:\\DATA\\writers\\s1\\t1\\work\\sub\\a.txt")).toEqual(answer);
    expect(sent).toEqual(["/work/sub/a.txt"]);
  });
});

// Answer 90: a boxed writer's paths are mapped against its copy's work/ (pathsFor's "writer" form): a hook is sent
// /work paths, as copy mode's are; a Windows path into the copy is taken to /work; any other whole host path is left as
// it is, for the tool's own refusal outside the copy (W64), where copy mode refuses it in its own words.
describe("pathsFor a writer's box", () => {
  const work = "C:\\data\\writers\\s1\\t1\\work";
  const paths = pathsFor(work, { mode: "writer" }, "win32");
  it("sends /work paths, and takes the copy's Windows paths to /work, leaving others for W64", () => {
    expect(paths.toHost("a.txt")).toBe("/work/a.txt");
    expect(paths.toHost("/work/sub/b.txt")).toBe("/work/sub/b.txt");
    expect(paths.fromHost(`${work}\\sub\\b.txt`)).toBe("/work/sub/b.txt");
    expect(paths.fromHost("C:\\project\\a.txt")).toBe("C:\\project\\a.txt");
    expect(paths.fromHost("/work/a.txt")).toBe("/work/a.txt");
    expect(paths.fromHost("a.txt")).toBe("a.txt");
  });
});
