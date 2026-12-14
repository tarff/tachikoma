import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { tryLock, withLock } from "../../src/auth/lock.js";
import { Budget } from "../../src/core/budget.js";
import { limitsText } from "../../src/core/budgetText.js";
import { type Ask, type Judge, type Mode, type Owner, PermissionGate } from "../../src/core/permissions.js";
import { subagentPrompt } from "../../src/core/prompt.js";
import { type SubagentTask, Tasks } from "../../src/core/tasks.js";
import type { CompletionRequest, Message, Provider, Turn } from "../../src/core/types.js";
import { finish, keptPlaces, type Kit, mergeCopy } from "../../src/core/writer.js";
import { inKeptCopy, outsideCopy, WHERE, writerPrompt } from "../../src/core/writerText.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import type { Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import { pathsFor } from "../../src/hooks/tools.js";
import { judgeOf } from "../../src/safety/judge.js";
import { inMergeLock } from "../../src/sandbox/mergeLock.js";
import { endWriters, keptCopies, writerCopy, writerLock } from "../../src/sandbox/writerCopy.js";
import type { Place } from "../../src/tools/files.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { defineTool, type Tool } from "../../src/tools/tool.js";
import { taskRow } from "../../src/tui/TaskPanel.js";
import { Bus, callTool, reply, tempDir } from "../helpers.js";

// Release 12b plan, step 24: a writer's own subagents (choices 5, 16 and 19; A8, A16). A writer the lead started gets
// delegate, and a subagent it starts gets none; a nested reader reads its parent's copy; a nested writer copies from its
// parent's copy and merges into it with the same steps, through the lead's gate; each task records who started it, and
// a writer's subagents' answers reach that writer; a writer lends its one place while it waits for its own subagents and
// waits for them at its finish. Fake models drive every subagent; the project, the data folder and the copies are real
// temporary folders, the data folder moved there with TACHI_DATA_DIR.

afterEach(() => vi.unstubAllEnvs());

const WRITER_NAMES = WRITER_TOOLS.map((t) => t.spec.name);
const READER_NAMES = SUBAGENT_TOOLS.map((t) => t.spec.name);

// Several tool calls in one reply, run at the same time (delegate is parallel).
const both = (...turns: Turn[]): Turn => ({ parts: turns.flatMap((t) => t.parts), usage: turns[0]!.usage });
const delegate = (id: string, task: string, o: { write?: boolean; background?: boolean; description?: string } = {}) =>
  callTool(id, "delegate", { description: o.description ?? task.toLowerCase(), task, ...(o.write ? { write: true } : {}), ...(o.background ? { background: true } : {}) });

// Waits for `check` to pass, long enough for two copies of the project to be taken first.
const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });

// A promise the test settles.
function later<T = Turn>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle };
}

// One model for every subagent, which answers each by its task: the first user message's text names one of the
// scripts' keys, and that script's next turn is its answer, a function's when the test holds it (a stop rejects it, as a
// stopped request does). Requests of one subagent come one after another, so each script is that subagent's own.
class Router implements Provider {
  readonly id = "fake:router";
  readonly seen = new Map<string, CompletionRequest[]>();
  constructor(readonly scripts: Record<string, (Turn | (() => Promise<Turn>))[]>) {}
  async complete(req: CompletionRequest): Promise<Turn> {
    const first = req.messages[0]!.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    const key = Object.keys(this.scripts).find((k) => first.includes(k));
    if (key === undefined) throw new Error(`no script for ${first}`);
    const seen = this.seen.get(key) ?? [];
    seen.push(structuredClone({ ...req, signal: undefined, shrunk: undefined, leftOut: undefined }));
    this.seen.set(key, seen);
    const next = this.scripts[key]!.shift();
    if (!next) throw new Error(`${key} ran out of turns`);
    if (typeof next !== "function") return next;
    return new Promise((resolve, reject) => {
      req.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      next().then(resolve, reject);
    });
  }
  asked(key: string): CompletionRequest[] {
    return this.seen.get(key) ?? [];
  }
}

// The tool results a request's last message carries, and its other text, in order.
const results = (messages: Message[]) => messages.at(-1)!.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
const texts = (messages: Message[]) => messages.at(-1)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : []));

type Question = { summary: string; owner?: Owner };

// A project with a.txt, and a writer's kit that merges into it for real through the lead's gate in `mode`, as cli.tsx
// gives it with the sandbox off. `onAsk` answers each question (yes when not given). `budget`: the run's controller.
async function nest(o: {
  router: Router;
  mode?: Mode;
  max?: number;
  onAsk?: (q: Question) => boolean | Promise<boolean>;
  judge?: Judge;
  hooks?: Hook[];
  budget?: Budget;
  tools?: Tool[];
}) {
  const top = tempDir("tachi-nested-");
  const data = path.join(top, "data");
  vi.stubEnv("TACHI_DATA_DIR", data);
  const project = path.join(top, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "orig\n");
  const asked: Question[] = [];
  const ask: Ask = async (summary, _detail, owner) => {
    const q = { summary, ...(owner ? { owner } : {}) };
    asked.push(q);
    return o.onAsk ? o.onAsk(q) : true;
  };
  const gate = new PermissionGate(o.mode ?? "project", ask, undefined, { root: project, ...(o.judge ? { judge: o.judge } : {}) });
  const places: Place[] = [];
  const bus = new Bus();
  const merge: Kit["merge"] = (copy, answer, w) =>
    mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: (line) => bus.emit("note", line) });
  const kit: Kit = { folder: project, data, session: () => "s1", tools: [...WRITER_TOOLS, ...(o.tools ?? [])], instructions: "", merge, kept: (copy) => void places.push(...keptPlaces(copy)) };
  const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: project, mode: () => o.mode ?? "project", effort: () => undefined, lead: () => "fake:lead" };
  const tasks = new Tasks({
    bus,
    max: o.max ?? 8,
    worker: () => o.router,
    system: "sub",
    tools: SUBAGENT_TOOLS,
    ctx: { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project, places), gate },
    kit,
    ...(o.hooks ? { hooks: new Hooks({ hooks: o.hooks, off: false, leftOut: [] }, where, bus), paths: pathsFor(project, null) } : {}),
    ...(o.budget ? { budget: o.budget } : {}),
  });
  const stages = new Map<string, (string | undefined)[]>();
  bus.on("tasks", () => {
    for (const t of tasks.all) {
      if (t.kind !== "subagent") continue;
      const seen = stages.get(t.id) ?? [];
      if (seen.length === 0 || seen.at(-1) !== t.stage) seen.push(t.stage);
      stages.set(t.id, seen);
    }
  });
  const write = (task: string, background = false) => tasks.start(task, { description: task.toLowerCase(), background, writes: true });
  const copyOf = (id: string) => path.join(data, "writers", "s1", id);
  const sub = (id: string) => tasks.get(id) as SubagentTask;
  return { top, data, project, gate, asked, tasks, stages, write, copyOf, work: (id: string) => path.join(copyOf(id), "work"), sub, bus };
}

const file = (root: string, rel: string) => readFileSync(path.join(root, ...rel.split("/")), "utf8");

describe("a writer's own subagents", { timeout: 30_000 }, () => {
  it("starts a writer whose change merges into the parent's copy and then, with the parent's, into the project", async () => {
    const router = new Router({
      PARENT: [callTool("p1", "write_file", { path: "p.txt", content: "p\n" }), delegate("p2", "CHILD", { write: true }), reply("parent done")],
      CHILD: [callTool("c1", "read_file", { path: "p.txt" }), callTool("c2", "write_file", { path: "c.txt", content: "c\n" }), reply("child done")],
    });
    const w = await nest({ router });
    const r = await w.write("PARENT").done;
    expect(r).toEqual({ state: "done", text: "parent done\n\nMerged 2 files from t1: c.txt (added), p.txt (added)." });
    // The child's copy was taken from the parent's: it read the parent's p.txt there.
    expect(results(router.asked("CHILD")[1]!.messages)[0]).toMatch(/^\s*1\tp$/);
    // The parent got the child's answer, then what merged into its copy, named as the parent's copy.
    expect(results(router.asked("PARENT")[2]!.messages)).toEqual(["child done\n\nMerged 1 file from t2: c.txt (added)."]);
    expect([file(w.project, "p.txt"), file(w.project, "c.txt")]).toEqual(["p\n", "c\n"]);
    expect(w.sub("t2").parent).toBe("t1");
    expect(w.sub("t1").parent).toBeUndefined();
    expect([existsSync(w.copyOf("t1")), existsSync(w.copyOf("t2"))]).toEqual([false, false]);
  });

  // Answer 71 (3) and answer 72: a nested writer whose parent's record or copy is missing fails with W72, and is never
  // copied from the project in its parent's place.
  it("fails a nested writer whose parent's copy is missing with W72, making no copy of the project", async () => {
    const router = new Router({ LOST: [callTool("l1", "write_file", { path: "l.txt", content: "l\n" }), reply("lost done")] });
    const w = await nest({ router });
    const r = await w.tasks.start("LOST", { description: "lost", background: true, writes: true, parent: "t9" }).done;
    expect(r).toEqual({ state: "failed", text: "t1 was not started: t9's copy is gone." });
    expect(router.asked("LOST")).toEqual([]);
    expect([existsSync(w.copyOf("t1")), existsSync(path.join(w.project, "l.txt"))]).toEqual([false, false]);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect(w.tasks.free).toBe(8);
  });

  it("gives delegate to a writer the lead started and none to a subagent a writer started, reader or writer", async () => {
    const router = new Router({
      PARENT: [both(delegate("p1", "CHILD-W", { write: true }), delegate("p2", "CHILD-R")), reply("parent done")],
      "CHILD-W": [reply("w done")],
      "CHILD-R": [reply("r done")],
    });
    const w = await nest({ router });
    await w.write("PARENT").done;
    const parent = router.asked("PARENT")[0]!;
    expect(parent.tools.map((s) => s.name)).toEqual([...WRITER_NAMES, "delegate"]);
    expect(parent.system).toBe(writerPrompt(w.work("t1"), [...WRITER_NAMES, "delegate"]));
    expect(parent.system).toContain("You can hand parts of the task to subagents of your own with delegate");
    expect(router.asked("CHILD-W")[0]!.tools.map((s) => s.name)).toEqual(WRITER_NAMES);
    expect(router.asked("CHILD-W")[0]!.system).not.toContain("delegate");
    expect(router.asked("CHILD-R")[0]!.tools.map((s) => s.name)).toEqual(READER_NAMES);
  });

  it("has a nested reader read its parent's copy, with W64 outside it, under today's prompt rooted at that copy", async () => {
    const router = new Router({
      PARENT: [callTool("p1", "write_file", { path: "a.txt", content: "parent\n" }), delegate("p2", "LOOK"), reply("parent done")],
      LOOK: [],
    });
    const w = await nest({ router });
    const outside = path.join(w.project, "a.txt");
    router.scripts.LOOK!.push(callTool("l1", "read_file", { path: "a.txt" }), callTool("l2", "read_file", { path: outside }), reply("found"));
    await w.write("PARENT").done;
    const look = router.asked("LOOK");
    expect(look[0]!.system).toBe(subagentPrompt(w.work("t1")));
    expect(results(look[1]!.messages)[0]).toMatch(/^\s*1\tparent$/);
    expect(results(look[2]!.messages)).toEqual([outsideCopy(outside)]);
    expect(w.asked).toEqual([]);
  });

  it("names the child in a question it puts, and stopping the child from that question leaves its parent running", async () => {
    const own = tempDir("tachi-nested-hook-");
    const script = path.join(own, "ask.cjs");
    const answer = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "check it" } });
    writeFileSync(script, `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(answer)}));`);
    const hooks: Hook[] = [{ event: "PreToolUse", matcher: { names: ["Write"] }, command: process.execPath, args: [script], async: false, where: "" }];
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), reply("parent done")],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), reply("child done")],
    });
    // The child's question is answered by stopping its owner, as the window's Ctrl-C at a question does.
    const w = await nest({ router, mode: "ask", hooks, onAsk: (q) => (q.owner?.stop(), false) });
    const r = await w.write("PARENT").done;
    expect(w.asked.map((q) => q.owner?.name)).toEqual(["t2 (child)"]);
    expect([w.sub("t2").state, w.sub("t1").state]).toEqual(["stopped", "done"]);
    expect(results(router.asked("PARENT")[1]!.messages)[0]).toMatch(/^t2 was stopped by the user before it finished\./);
    expect(r.text).toBe("parent done\n\nt1 changed no file, so there was nothing to merge.");
  });
});

describe("a writer's place, lent while it waits for its own subagents", { timeout: 30_000 }, () => {
  it("finishes with --max-tasks 1 and a parent waiting for its child, every place back at the end", async () => {
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), reply("parent done")],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), reply("child done")],
    });
    const w = await nest({ router, max: 1 });
    expect(w.tasks.free).toBe(1);
    expect((await w.write("PARENT").done).text).toBe("parent done\n\nMerged 1 file from t1: c.txt (added).");
    expect(w.tasks.free).toBe(1);
  });

  it("finishes with --max-tasks 1 and one parent making several delegate calls in one reply, the free places right at every point", async () => {
    const one = later();
    const two = later();
    const last = later();
    const router = new Router({
      PARENT: [both(delegate("p1", "ONE"), delegate("p2", "TWO")), () => last.promise],
      ONE: [() => one.promise],
      TWO: [() => two.promise],
    });
    const w = await nest({ router, max: 1 });
    const done = w.write("PARENT").done;
    // The parent lent its place once, for both calls: the first child has it, the second waits for it.
    await until(() =>expect(router.asked("ONE")).toHaveLength(1));
    expect([w.tasks.free, w.sub("t3").state]).toEqual([0, "waiting"]);
    one.settle(reply("one"));
    await until(() =>expect(router.asked("TWO")).toHaveLength(1));
    expect(w.tasks.free).toBe(0);
    two.settle(reply("two"));
    // Both waits over, the parent took a place back.
    await until(() =>expect(router.asked("PARENT")).toHaveLength(2));
    expect(w.tasks.free).toBe(0);
    expect(results(router.asked("PARENT")[1]!.messages)).toEqual(["one", "two"]);
    last.settle(reply("parent done"));
    await done;
    expect(w.tasks.free).toBe(1);
  });

  it("leaves the count right when a parent is stopped while it holds no place", async () => {
    const child = later();
    const other = later();
    const router = new Router({ PARENT: [delegate("p1", "CHILD"), reply("parent done")], CHILD: [() => child.promise], OTHER: [() => other.promise] });
    const w = await nest({ router, max: 1 });
    const parent = w.write("PARENT");
    await until(() =>expect(router.asked("CHILD")).toHaveLength(1));
    // A reader the lead starts waits in line for the place the child holds.
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    expect(reader.state).toBe("waiting");
    expect(w.tasks.stop("t1")).toBe(true);
    await parent.done;
    expect([w.sub("t1").state, w.sub("t2").state]).toEqual(["stopped", "stopped"]);
    // The child's place went to the reader in line, so the parent ended with none, and gave none back.
    await until(() =>expect(router.asked("OTHER")).toHaveLength(1));
    expect(w.tasks.free).toBe(0);
    other.settle(reply("other done"));
    await reader.done;
    expect(w.tasks.free).toBe(1);
  });

  // Answer 70: the limit always holds. A writer whose lent place went to a task in line waits in line for one before
  // its next request, rather than going on without one.
  it("waits in line for a place before its next request when none was free as its wait for its child ended", async () => {
    const child = later();
    const other = later();
    const router = new Router({
      PARENT: [callTool("p1", "write_file", { path: "p.txt", content: "p\n" }), delegate("p2", "CHILD"), reply("parent done")],
      CHILD: [() => child.promise],
      OTHER: [() => other.promise],
    });
    const w = await nest({ router, max: 1 });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    child.settle(reply("found"));
    // The child's place went to the reader in line, so the parent waits for one before asking its model again.
    await until(() => expect(router.asked("OTHER")).toHaveLength(1));
    await until(() => expect(w.sub("t1").state).toBe("waiting"));
    expect([router.asked("PARENT").length, w.tasks.free]).toEqual([2, 0]);
    other.settle(reply("other done"));
    await reader.done;
    expect((await parent.done).text).toBe("parent done\n\nMerged 1 file from t1: p.txt (added).");
    expect(router.asked("PARENT")).toHaveLength(3);
    expect(w.tasks.free).toBe(1);
  });

  // Answer 70: with one place, a task the lead started in line, and a writer with a background and a foreground helper,
  // everything finishes: the writer never blocks its own helpers, and none waits for ever.
  it("never stalls with --max-tasks 1, a task in line, a writer and its background and foreground helpers", async () => {
    const other = later();
    const router = new Router({
      PARENT: [delegate("p1", "BACK", { write: true, background: true }), delegate("p2", "FORE"), reply("parent done")],
      BACK: [callTool("b1", "write_file", { path: "b.txt", content: "b\n" }), reply("back done")],
      FORE: [reply("fore done")],
      OTHER: [() => other.promise],
    });
    const w = await nest({ router, max: 1 });
    const parent = w.write("PARENT");
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    expect(reader.state).toBe("waiting");
    await until(() => expect(router.asked("OTHER")).toHaveLength(1));
    // The parent's foreground call lent its place, which went to the reader first in line; both helpers wait behind it.
    expect([w.sub("t3").state, w.sub("t4").state, w.tasks.free]).toEqual(["waiting", "waiting", 0]);
    other.settle(reply("other done"));
    expect((await parent.done).text).toBe("parent done\n\nMerged 1 file from t1: b.txt (added).");
    await reader.done;
    expect(w.tasks.free).toBe(1);
    expect(texts(router.asked("PARENT")[2]!.messages)).toEqual(["Background task t3 (back) finished:\nback done\n\nMerged 1 file from t3: b.txt (added)."]);
  });

  it("finishes a full set of parents each waiting for a child", async () => {
    const router = new Router({
      "PARENT-1": [delegate("p1", "CHILD-1", { write: true }), reply("one done")],
      "PARENT-2": [delegate("p2", "CHILD-2", { write: true }), reply("two done")],
      "CHILD-1": [callTool("c1", "write_file", { path: "one.txt", content: "1\n" }), reply("child one")],
      "CHILD-2": [callTool("c2", "write_file", { path: "two.txt", content: "2\n" }), reply("child two")],
    });
    const w = await nest({ router, max: 2 });
    const all = await Promise.all([w.write("PARENT-1", true).done, w.write("PARENT-2", true).done]);
    expect(all.map((r) => r.state)).toEqual(["done", "done"]);
    expect([file(w.project, "one.txt"), file(w.project, "two.txt")]).toEqual(["1\n", "2\n"]);
    expect(w.tasks.free).toBe(2);
  });
});

describe("a writer's finish, children first", { timeout: 30_000 }, () => {
  it("waits for a background child still running before its own merge, shown waiting for its subagents", async () => {
    const child = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true, background: true }), reply("parent done"), reply("parent read it")],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), () => child.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    let ended = false;
    void parent.done.then(() => (ended = true));
    await until(() =>expect(w.sub("t1").stage).toBe("subagents"));
    expect([ended, w.sub("t1").state]).toEqual([false, "running"]);
    child.settle(reply("child done"));
    expect((await parent.done).text).toBe("parent read it\n\nMerged 1 file from t1: c.txt (added).");
    expect(w.stages.get("t1")).toEqual([undefined, "copying", undefined, "subagents", undefined, "toMerge", "checking", "writing", undefined]);
    expect(file(w.project, "c.txt")).toBe("c\n");
    // The child's answer came after the parent's last request, so the parent had one more turn to read it (answer 67),
    // and nothing of it is left waiting.
    expect(texts(router.asked("PARENT")[2]!.messages)[0]).toBe("Background task t2 (child) finished:\nchild done\n\nMerged 1 file from t2: c.txt (added).");
    expect([w.tasks.take("t1"), w.tasks.take()]).toEqual([[], []]);
  });

  // Answer 67: the late answer reaches the parent's one more turn, whose changes are part of its merge.
  it("gives a writer one more turn for a helper's answer that came after its last request, merging that turn's changes", async () => {
    const child = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true, background: true }), reply("parent done"), callTool("p2", "write_file", { path: "p.txt", content: "p\n" }), reply("parent read it")],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), () => child.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() => expect(w.sub("t1").stage).toBe("subagents"));
    child.settle(reply("child done"));
    expect((await parent.done).text).toBe("parent read it\n\nMerged 2 files from t1: c.txt (added), p.txt (added).");
    expect(texts(router.asked("PARENT")[2]!.messages)[0]).toBe("Background task t2 (child) finished:\nchild done\n\nMerged 1 file from t2: c.txt (added).");
    expect(router.asked("PARENT")).toHaveLength(4);
    expect([file(w.project, "c.txt"), file(w.project, "p.txt")]).toEqual(["c\n", "p\n"]);
  });

  // Answer 71 (4): a late answer is not dropped after an empty last reply either: it gets the one more turn.
  it("gives a writer one more turn for a late answer after an empty last reply", async () => {
    const child = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { background: true }), reply(""), reply("parent read it")],
      CHILD: [() => child.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() => expect(w.sub("t1").stage).toBe("subagents"));
    child.settle(reply("found"));
    expect(await parent.done).toEqual({ state: "done", text: "parent read it\n\nt1 changed no file, so there was nothing to merge." });
    expect(texts(router.asked("PARENT")[2]!.messages)[0]).toBe("Background task t2 (child) finished:\nfound");
  });

  // Answer 68: one more turn, ever. A helper started in it is waited for and its change merges, but its answer is
  // cleared unread, so the writer always ends.
  it("waits for a helper started in that one more turn and merges its change, its answer cleared unread", async () => {
    const one = later();
    const two = later();
    const router = new Router({
      PARENT: [delegate("p1", "ONE", { write: true, background: true }), reply("first"), delegate("p2", "TWO", { write: true, background: true }), reply("second")],
      ONE: [callTool("o1", "write_file", { path: "one.txt", content: "1\n" }), () => one.promise],
      TWO: [callTool("t1", "write_file", { path: "two.txt", content: "2\n" }), () => two.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() => expect(w.sub("t1").stage).toBe("subagents"));
    one.settle(reply("one done"));
    await until(() => expect(router.asked("TWO")).toHaveLength(2));
    await until(() => expect(w.sub("t1").stage).toBe("subagents"));
    two.settle(reply("two done"));
    expect((await parent.done).text).toBe("second\n\nMerged 2 files from t1: one.txt (added), two.txt (added).");
    expect(router.asked("PARENT")).toHaveLength(4);
    expect([w.tasks.take("t1"), w.tasks.take()]).toEqual([[], []]);
  });

  // Answer 69: the turn is held open for the late answer, so SubagentStop fires once, at the writer's real end.
  it("fires SubagentStop once for a writer that gets one more turn", async () => {
    const own = tempDir("tachi-nested-stop-");
    const log = path.join(own, "stops.txt");
    const script = path.join(own, "stop.cjs");
    writeFileSync(script, `let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => require("fs").appendFileSync(${JSON.stringify(log)}, JSON.parse(s).agent_id + "\\n"));`);
    const hooks: Hook[] = [{ event: "SubagentStop", matcher: { all: true }, command: process.execPath, args: [script], async: false, where: "" }];
    const child = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { background: true }), reply("parent done"), reply("parent read it")],
      CHILD: [() => child.promise],
    });
    const w = await nest({ router, hooks });
    const parent = w.write("PARENT");
    await until(() => expect(w.sub("t1").stage).toBe("subagents"));
    child.settle(reply("found"));
    expect((await parent.done).text).toBe("parent read it\n\nt1 changed no file, so there was nothing to merge.");
    expect(readFileSync(log, "utf8").split("\n").filter((id) => id === "t1")).toEqual(["t1"]);
  });

  it("puts the backups of a merge into the parent's copy beside that copy, never inside its work folder", async () => {
    const held = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), () => held.promise],
      CHILD: [callTool("c1", "write_file", { path: "a.txt", content: "child\n" }), reply("child done")],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("PARENT")).toHaveLength(2));
    expect(file(w.work("t1"), "a.txt")).toBe("child\n");
    expect(existsSync(path.join(w.copyOf("t1"), "backups", "t2"))).toBe(true);
    expect(existsSync(path.join(w.work("t1"), ".tachikoma"))).toBe(false);
    held.settle(reply("parent done"));
    expect((await parent.done).text).toBe("parent done\n\nMerged 1 file from t1: a.txt.");
  });

  it("keeps or removes a nested writer's copy under its parent's lock, taken first", async () => {
    const child = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true, background: true }), reply("parent done")],
      CHILD: [() => child.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    // The test holds the child's own lock, so the child's removal (it has nothing to merge) waits for it there.
    let free!: () => void;
    const held = withLock(writerLock(w.copyOf("t2")), () => new Promise<void>((resolve) => (free = resolve)));
    await until(() => expect(free).toBeTypeOf("function"));
    child.settle(reply("child done"));
    // The order itself (answer 73): by then the child holds its parent's lock, which cannot be taken, and its copy is
    // there; let go of its own, and the removal follows, the parent's lock let go after it.
    const parentLock = writerLock(w.copyOf("t1"));
    await until(() => {
      const release = tryLock(parentLock);
      release?.();
      expect(release).toBeNull();
    });
    expect([w.sub("t2").state, existsSync(w.copyOf("t2"))]).toEqual(["running", true]);
    free();
    await held;
    await w.sub("t2").done;
    expect([w.sub("t2").state, existsSync(w.copyOf("t2"))]).toEqual(["done", false]);
    await parent.done;
  });

  // Codex's review of release 12b (answers.md, answer 130): a child whose box was not confirmed gone is left held, its
  // parent's record then read by its keep; the parent's copy is left held too, as settle leaves it (writerCopy.ts), and
  // the session's end keeps the child, then removes the parent.
  it("leaves a parent's copy that is not kept while a child's copy is held, so the child's keep reads its record", async () => {
    const root = realpathSync.native(tempDir("tachikoma-nested-held-"));
    const data = realpathSync.native(tempDir("tachikoma-nested-held-data-"));
    writeFileSync(path.join(root, "a.txt"), "a\n");
    const free = async () => Number.MAX_SAFE_INTEGER;
    const parent = await writerCopy(root, { session: "s1", id: "t1", description: "parent" }, data, { free });
    if ("refused" in parent) throw new Error(parent.refused);
    const child = await writerCopy(parent.work, { session: "s1", id: "t2", description: "child", parent: "t1" }, data, { free });
    if ("refused" in child) throw new Error(child.refused);
    writeFileSync(path.join(child.work, "a.txt"), "a, the child's\n");
    const kit: Kit = { folder: root, data, session: () => "s1", tools: [], instructions: "", merge: async () => ({ text: "merged", keep: false }) };
    expect(await finish(kit, parent, "parent done", { id: "t1", description: "parent", stage: () => {} })).toBe("merged");
    expect(existsSync(path.join(parent.folder, "record.json"))).toBe(true);
    expect(await endWriters({ data, boxes: false })).toBe(1);
    expect(JSON.parse(readFileSync(path.join(child.folder, "parent.json"), "utf8"))).toEqual({ copy: parent.folder, to: root });
    expect(existsSync(parent.folder)).toBe(false);
  });

  it("stops a writer's background child when the lead's turn that waits for the writer is stopped", async () => {
    const turn = new AbortController();
    const router = new Router({
      PARENT: [callTool("p1", "write_file", { path: "p.txt", content: "p\n" }), delegate("p2", "CHILD", { write: true, background: true }), () => new Promise<Turn>(() => {})],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), () => new Promise<Turn>(() => {})],
    });
    const w = await nest({ router });
    const parent = w.tasks.start("PARENT", { description: "parent", background: false, writes: true, signal: turn.signal });
    await until(() => expect(router.asked("CHILD")).toHaveLength(2));
    turn.abort();
    await parent.done;
    expect([w.sub("t1").state, w.sub("t2").state]).toEqual(["stopped", "stopped"]);
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id).sort()).toEqual(["t1", "t2"]);
  });

  it.each([
    ["with", "parent\n", "parent done\n\nMerged 1 file from t1: a.txt."],
    ["without", "orig\n", "parent done\n\nt1 changed no file, so there was nothing to merge."],
  ])("keeps a nested writer after a conflict, its parent then merging %s changes of its own, the child's record naming the parent's copy and destination", async (_, last, text) => {
    const wrote = later<void>();
    const child = later();
    const router = new Router({
      PARENT: [
        callTool("p1", "write_file", { path: "a.txt", content: "base\n" }),
        delegate("p2", "CHILD", { write: true, background: true }),
        async () => (await wrote.promise, callTool("p3", "write_file", { path: "a.txt", content: last })),
        reply("parent first"),
        // Its one more turn, which reads the child's W69 (answer 67).
        reply("parent done"),
      ],
      CHILD: [async () => (wrote.settle(), callTool("c1", "write_file", { path: "a.txt", content: "child\n" })), () => child.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() =>expect(w.sub("t1").stage).toBe("subagents"));
    child.settle(reply("child done"));
    expect((await parent.done).text).toBe(text);
    expect(file(w.project, "a.txt")).toBe(last);
    const kept = await keptCopies("s1", w.data);
    expect(kept.map((k) => [k.record.id, k.record.parent, k.parent])).toEqual([["t2", "t1", { copy: w.copyOf("t1"), to: realpathSync.native(w.project) }]]);
    expect(existsSync(w.copyOf("t1"))).toBe(false);
  });

  // Answer 66: a parent writer reads its kept child's work/ and conflicts/ with no question, as the lead does (answer 56),
  // so W69's "you can read both" holds for it; a write there is still refused (W65), and every other path in the data
  // folder, another writer's copy and the rest of the child's among them, stays refused.
  it("lets a parent read its kept child's folders with no question, never write them, and nothing else in the data folder", async () => {
    const wrote = later<void>();
    const router = new Router({
      PARENT: [
        callTool("p1", "write_file", { path: "a.txt", content: "base\n" }),
        delegate("p2", "CHILD", { write: true, background: true }),
        async () => (await wrote.promise, callTool("p3", "write_file", { path: "a.txt", content: "parent\n" })),
      ],
      CHILD: [async () => (wrote.settle(), callTool("c1", "write_file", { path: "a.txt", content: "child\n" }))],
    });
    const w = await nest({ router, mode: "ask" });
    const work = path.join(w.copyOf("t2"), "work");
    const conflicts = path.join(w.copyOf("t2"), "conflicts");
    const other = path.join(w.copyOf("t9"), "work");
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, "a.txt"), "other\n");
    // The child answers once the parent's change is in its copy, so the child's merge into it conflicts.
    router.scripts.CHILD!.push(async () => (await until(() => expect(file(w.work("t1"), "a.txt")).toBe("parent\n")), reply("child done")));
    router.scripts.PARENT!.push(
      async () => (await until(() => expect(w.sub("t2").state).toBe("done")), both(callTool("p4", "read_file", { path: path.join(work, "a.txt") }), callTool("p5", "read_file", { path: path.join(conflicts, "a.txt") }))),
      both(
        callTool("p6", "write_file", { path: path.join(work, "a.txt"), content: "x\n" }),
        callTool("p7", "read_file", { path: path.join(w.copyOf("t2"), "record.json") }),
        callTool("p8", "read_file", { path: path.join(other, "a.txt") }),
      ),
      reply("parent done"),
    );
    await w.write("PARENT").done;
    const [read, marked] = results(router.asked("PARENT")[4]!.messages);
    expect(read).toMatch(/^\s*1\tchild$/m);
    expect(marked).toContain("<<<<<<< your folder");
    const [written, record, others] = results(router.asked("PARENT")[5]!.messages);
    expect(written).toContain(inKeptCopy(path.join(work, "a.txt")));
    expect(record).toContain("is in Tachikoma's data folder, which the file tools never touch");
    expect(others).toContain("is in Tachikoma's data folder, which the file tools never touch");
    expect(file(work, "a.txt")).toBe("child\n");
    // The one question is the parent's own merge into the project.
    expect(w.asked.map((q) => q.summary.split(":")[0])).toEqual(["merge t1 (parent)'s changes into your project"]);
  });

  it("hands a background child's answer to its parent and never to the lead", async () => {
    const found = later<void>();
    const look = later();
    const router = new Router({
      PARENT: [delegate("p1", "LOOK", { background: true }), async () => (await found.promise, callTool("p2", "read_file", { path: "a.txt" })), reply("parent done")],
      LOOK: [() => look.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    // The parent's second request is out before the child answers, so its third is the first to take the answer.
    await until(() =>expect(router.asked("PARENT")).toHaveLength(2));
    look.settle(reply("found it"));
    await until(() =>expect(w.sub("t2").state).toBe("done"));
    expect([w.tasks.take(), w.tasks.wakes(), w.tasks.answering()]).toEqual([[], false, []]);
    found.settle();
    await parent.done;
    expect(texts(router.asked("PARENT")[2]!.messages)).toEqual(["Background task t2 (look) finished:\nfound it"]);
    expect(w.tasks.take()).toEqual([]);
  });

  it("stops the child when the parent is stopped, keeping the child's copy that holds changes", async () => {
    const held = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), reply("parent done")],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), () => held.promise],
    });
    const w = await nest({ router });
    const parent = w.write("PARENT");
    await until(() =>expect(router.asked("CHILD")).toHaveLength(2));
    w.tasks.stop("t1");
    await parent.done;
    expect([w.sub("t1").state, w.sub("t2").state]).toEqual(["stopped", "stopped"]);
    // Stopped first, by that stop, so its words name who stopped it.
    expect(w.sub("t2").answer).toMatch(/^t2 was stopped by the user before it finished\./);
    const kept = await keptCopies("s1", w.data);
    expect(kept.map((k) => [k.record.id, k.parent])).toEqual([["t2", { copy: w.copyOf("t1"), to: realpathSync.native(w.project) }]]);
    expect(file(w.work("t2"), "c.txt")).toBe("c\n");
    expect(existsSync(path.join(w.project, "c.txt"))).toBe(false);
  });
});

describe("a nested writer's merge through the lead's gate", { timeout: 30_000 }, () => {
  it("asks in ask mode naming the child and the parent's copy", async () => {
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), reply("parent done")],
      CHILD: [callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), reply("child done")],
    });
    const w = await nest({ router, mode: "ask" });
    await w.write("PARENT").done;
    expect(w.asked.map((q) => q.summary)).toEqual(["merge t2 (child)'s changes into t1's copy: 1 file", "merge t1 (parent)'s changes into your project: 1 file"]);
  });

  it("hands the judge the lead's, the parent's and the child's calls, in that order", async () => {
    const requests: CompletionRequest[] = [];
    const judgeModel: Provider = { id: "fake:judge", complete: async (req) => (requests.push(req), reply('{"allow": true}')) };
    const lead = [{ name: "delegate", input: { description: "parent", task: "PARENT", write: true } }];
    const judge = judgeOf(judgeModel, () => ({ prompts: [], calls: lead, lead: judgeModel }), "", new Bus());
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), reply("parent done")],
      CHILD: [callTool("c1", "write_file", { path: ".npmrc", content: "x=1\n" }), reply("child done")],
    });
    const w = await nest({ router, mode: "auto", judge });
    await w.write("PARENT").done;
    const calls = (req: CompletionRequest) => {
      const part = req.messages[0]!.parts[1]!;
      const lines = (part.type === "text" ? part.text : "").split("\n");
      return JSON.parse(lines[lines.indexOf("The agent's tool calls so far, in order, each its tool's name and input, as JSON:") + 1]!) as { name: string; input: Record<string, unknown> }[];
    };
    expect(calls(requests[0]!).map((c) => [c.name, c.input.task ?? c.input.path])).toEqual([["delegate", "PARENT"], ["delegate", "CHILD"], ["write_file", ".npmrc"]]);
    expect(file(w.project, ".npmrc")).toBe("x=1\n");
  });

  it("counts the judge's refusals of a nested writer's merge on the lead's gate", async () => {
    const judge: Judge = async () => ({ allow: false, reason: "no" });
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { write: true }), reply("parent done")],
      CHILD: [
        both(
          callTool("c1", "write_file", { path: ".npmrc", content: "1\n" }),
          callTool("c2", "write_file", { path: ".yarnrc", content: "2\n" }),
          callTool("c3", "write_file", { path: "bunfig.toml", content: "3\n" }),
        ),
        reply("child done"),
      ],
    });
    const w = await nest({ router, mode: "auto", judge });
    expect(w.gate.paused).toBe(false);
    await w.write("PARENT").done;
    expect(w.gate.paused).toBe(true);
  });
});

// Release 12b plan, step 25 (the design, section 6): a writer's working time runs from when it has its place until its
// merge has ended, except while it waits for a place or has a question open, and while it only waits for its own
// subagents, who count as any subagent does. A fake clock: `tick` moves it on a second and says how much of that second
// the controller counted.
function timed(limits?: { cost: number }) {
  let now = 0;
  const budget = new Budget({ ...(limits ? { limits } : {}), now: () => now, setTimer: () => 0, clearTimer: () => {} });
  const tick = () => {
    const before = budget.snapshot().time.used;
    now += 1000;
    return budget.snapshot().time.used - before;
  };
  return { budget, tick };
}

// A turn whose reply reported its cost, in dollars.
const priced = (turn: Turn, cost: number): Turn => ({ ...turn, cost });

// Each working-time span the controller is told of, `start <id>` and `end <id>` in order, each end said once.
function spans(budget: Budget): string[] {
  const said: string[] = [];
  const subagent = budget.subagent.bind(budget);
  budget.subagent = (id) => {
    said.push(`start ${id}`);
    const end = subagent(id);
    let open = true;
    return () => {
      if (open) said.push(`end ${id}`);
      open = false;
      end();
    };
  };
  return said;
}
const of = (said: string[], id: string) => said.filter((s) => s.endsWith(` ${id}`));

describe("a writer's working time and cost (release 12b plan, step 25)", { timeout: 30_000 }, () => {
  it("counts a background writer with the lead idle, from taking its copy through its session to checking and " +
    "writing its merge, and nothing after", async () => {
    const held = later();
    const router = new Router({ WORK: [callTool("w1", "write_file", { path: "w.txt", content: "w\n" }), () => held.promise] });
    const { budget, tick } = timed();
    const w = await nest({ router, budget });
    const seen: Record<string, number> = {};
    w.bus.on("tasks", () => {
      const stage = (w.tasks.get("t1") as SubagentTask | undefined)?.stage;
      if (stage !== undefined && !(stage in seen)) seen[stage] = tick();
    });
    const writer = w.write("WORK", true);
    await until(() => expect(router.asked("WORK")).toHaveLength(2));
    seen.session = tick();
    held.settle(reply("written"));
    expect((await writer.done).text).toBe("written\n\nMerged 1 file from t1: w.txt (added).");
    expect(seen).toEqual({ copying: 1000, session: 1000, toMerge: 1000, checking: 1000, writing: 1000 });
    expect(tick()).toBe(0);
    expect(budget.snapshot().time.used).toBe(5000);
  });

  it("does not count a writer waiting in line for a place to start", async () => {
    const held = later();
    const router = new Router({ OTHER: [() => held.promise], WRITE: [reply("nothing to do")] });
    const { budget, tick } = timed();
    const w = await nest({ router, max: 1, budget });
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    await until(() => expect(router.asked("OTHER")).toHaveLength(1));
    const writer = w.write("WRITE", true);
    expect(writer.state).toBe("waiting");
    const answered = budget.question("t1"); // the reader holding the place waits for the user
    expect(tick()).toBe(0);
    answered();
    expect(tick()).toBe(1000);
    held.settle(reply("x"));
    await reader.done;
    expect((await writer.done).state).toBe("done");
  });

  // Answer 70's wait: a writer whose lent place went to a task in line waits in line before its next request.
  it("does not count a writer waiting in line for a place before its next request", async () => {
    const child = later();
    const other = later();
    const router = new Router({ PARENT: [delegate("p1", "CHILD"), reply("parent done")], CHILD: [() => child.promise], OTHER: [() => other.promise] });
    const { budget, tick } = timed();
    const w = await nest({ router, max: 1, budget });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    child.settle(reply("found"));
    await until(() => expect(router.asked("OTHER")).toHaveLength(1));
    await until(() => expect(w.sub("t1").state).toBe("waiting"));
    const answered = budget.question("t3"); // the reader that took the place waits for the user
    expect(tick()).toBe(0);
    answered();
    expect(tick()).toBe(1000);
    other.settle(reply("other done"));
    await reader.done;
    expect((await parent.done).state).toBe("done");
  });

  it("does not count a writer waiting in line for a place before its merge", async () => {
    const child = later();
    const other = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { background: true }), reply("parent done")],
      CHILD: [() => child.promise],
      OTHER: [() => other.promise],
    });
    const { budget, tick } = timed();
    const w = await nest({ router, max: 1, budget });
    const parent = w.write("PARENT");
    // The parent's wait for its child at its finish lent its place to the child.
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    // Stopped, the child leaves its parent nothing that wakes it, so no more turn: its place went to the reader in line.
    w.tasks.stop("t2");
    await until(() => expect(router.asked("OTHER")).toHaveLength(1));
    await until(() => expect(w.sub("t1").state).toBe("waiting"));
    expect(router.asked("PARENT")).toHaveLength(2);
    const answered = budget.question("t3");
    expect(tick()).toBe(0);
    answered();
    other.settle(reply("other done"));
    await reader.done;
    expect((await parent.done).state).toBe("done");
  });

  it("does not count a writer's merge question while it is open, also after a spending stop ended its model work, " +
    "and counts its merge after it", async () => {
    const router = new Router({ WRITE: [callTool("w1", "write_file", { path: "w.txt", content: "w\n" }), reply("written")] });
    const { budget, tick } = timed({ cost: 100 });
    const open: number[] = [];
    let stopping: Promise<void> | undefined;
    const w = await nest({
      router,
      mode: "ask",
      budget,
      onAsk: async (q) => {
        const answered = budget.question(q.owner?.id); // as the window opens it (App.tsx)
        open.push(tick());
        budget.settle({ units: 100 }); // the cost limit runs out while the question is open
        open.push(tick());
        answered();
        return true;
      },
    });
    budget.addStopper(() => (stopping = w.tasks.budgetStop(budget.snapshot().blocked!)));
    let checking: number | undefined;
    w.bus.on("tasks", () => {
      if (checking === undefined && w.tasks.get("t1") && w.sub("t1").stage === "checking") checking = tick();
    });
    const writer = w.write("WRITE", true);
    expect((await writer.done).text).toBe("written\n\nMerged 1 file from t1: w.txt (added).");
    await stopping;
    expect(open).toEqual([0, 0]);
    expect(checking).toBe(1000);
    expect(tick()).toBe(0);
  });

  it("does not count a parent waiting for a child that waits for the user, and counts again once it is answered", async () => {
    const child = later();
    const router = new Router({ PARENT: [delegate("p1", "CHILD"), reply("parent done")], CHILD: [() => child.promise] });
    const { budget, tick } = timed();
    const w = await nest({ router, budget });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    expect(tick()).toBe(1000); // the child works
    const answered = budget.question("t2");
    expect(tick()).toBe(0);
    answered();
    expect(tick()).toBe(1000);
    child.settle(reply("found"));
    expect((await parent.done).state).toBe("done");
    expect(tick()).toBe(0);
  });

  it("does not count a parent waiting at its finish for a background child that waits for the user", async () => {
    const child = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { background: true }), reply("parent done"), reply("parent read it")],
      CHILD: [() => child.promise],
    });
    const { budget, tick } = timed();
    const w = await nest({ router, budget });
    const parent = w.write("PARENT");
    await until(() => expect(w.sub("t1").stage).toBe("subagents"));
    const answered = budget.question("t2");
    expect(tick()).toBe(0);
    answered();
    expect(tick()).toBe(1000);
    child.settle(reply("found"));
    expect((await parent.done).state).toBe("done");
  });

  it("counts overlapping writers and the lead's turn once", async () => {
    const one = later();
    const two = later();
    const router = new Router({ ONE: [() => one.promise], TWO: [() => two.promise] });
    const { budget, tick } = timed();
    const w = await nest({ router, budget });
    const endTurn = budget.turn();
    const a = w.write("ONE", true);
    const b = w.write("TWO", true);
    await until(() => expect([router.asked("ONE").length, router.asked("TWO").length]).toEqual([1, 1]));
    expect(tick()).toBe(1000);
    endTurn();
    expect(tick()).toBe(1000);
    one.settle(reply("one"));
    two.settle(reply("two"));
    await Promise.all([a.done, b.done]);
    expect(tick()).toBe(0);
  });

  it("shows a parent's cost as its own and its subagents' together, and each subagent's as its own", async () => {
    const router = new Router({
      PARENT: [priced(delegate("p1", "CHILD", { write: true }), 0.25), priced(reply("parent done"), 0.5)],
      CHILD: [priced(callTool("c1", "write_file", { path: "c.txt", content: "c\n" }), 0.125), priced(reply("child done"), 0.125)],
    });
    const w = await nest({ router });
    await w.write("PARENT").done;
    expect([w.sub("t1").cost, w.sub("t1").costUnknown, w.sub("t2").cost]).toEqual([1, false, 0.25]);
    expect(taskRow(w.sub("t1"), 0)[1]!.text).toMatch(/ \$1\.00$/);
    expect(taskRow(w.sub("t2"), 0)[1]!.text).toMatch(/ \$0\.25$/);
    // A subagent's cost not known leaves its parent's not known in full either.
    const unpriced = new Router({ PARENT: [priced(delegate("p1", "CHILD"), 0.25), priced(reply("parent done"), 0.5)], CHILD: [reply("found")] });
    const v = await nest({ router: unpriced });
    await v.write("PARENT").done;
    expect([v.sub("t1").cost, v.sub("t1").costUnknown]).toEqual([0.75, true]);
    expect(taskRow(v.sub("t1"), 0)[1]!.text).toMatch(/ \$0\.75\+$/);
  });

  it("tells a writer's requests the run's limits as a reader's are told", async () => {
    // Each request counted with the controller, as a metered model's is.
    class Metered extends Router {
      constructor(scripts: Router["scripts"], private readonly budget: Budget) {
        super(scripts);
      }
      override async complete(req: CompletionRequest): Promise<Turn> {
        this.budget.takeRequest();
        return super.complete(req);
      }
    }
    const budget = new Budget({ limits: { requests: 9 } });
    budget.takeRequest(); // the lead's
    const told = (used: number) => ({
      type: "text",
      text: limitsText({ time: { used: 0, max: undefined }, requests: { used, max: 9 }, cost: { used: 0, max: undefined }, unknown: 0, blocked: undefined }, "working")!,
      from: "limits",
    });
    const look = () => [callTool("l1", "read_file", { path: "a.txt" }), reply("found it")];
    const router = new Metered({ WRITE: look(), READ: look() }, budget);
    const w = await nest({ router, budget });
    await w.write("WRITE").done;
    await w.tasks.start("READ", { description: "read", background: false }).done;
    const last = (key: string, n: number) => router.asked(key)[n]!.messages.at(-1)!.parts.at(-1);
    expect([last("WRITE", 0), last("WRITE", 1)]).toEqual([told(1), told(2)]);
    expect([last("READ", 0), last("READ", 1)]).toEqual([told(3), told(4)]);
  });

  // Answer 75: only while every call a writer has in flight only waits does it not count itself.
  it("keeps counting a writer's own call beside its delegate call while its child waits for the user", async () => {
    const child = later();
    const hold = later<string>();
    const holding = defineTool("hold", "Holds until the test lets go.", z.object({}), () => hold.promise);
    const router = new Router({ PARENT: [both(delegate("p1", "CHILD"), callTool("h1", "hold", {})), reply("parent done")], CHILD: [() => child.promise] });
    const { budget, tick } = timed();
    const w = await nest({ router, budget, tools: [holding] });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    const answered = budget.question("t2");
    expect(tick()).toBe(1000); // its own call still runs
    hold.settle("held");
    await until(() => expect(budget.clockRunning).toBe(false)); // only its delegate call is left, waiting
    expect(tick()).toBe(0);
    answered();
    expect(tick()).toBe(1000);
    child.settle(reply("found"));
    expect((await parent.done).state).toBe("done");
    expect(results(router.asked("PARENT")[1]!.messages)).toEqual(["found", "held"]);
  });

  // Answer 77: a writer stopped while it waits in line has no place, and its span stays closed for its clean-up.
  it("does not open a writer's span again when it is stopped while it waits in line before its next request", async () => {
    const child = later();
    const other = later();
    const router = new Router({ PARENT: [delegate("p1", "CHILD"), reply("parent done")], CHILD: [() => child.promise], OTHER: [() => other.promise] });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, max: 1, budget });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    child.settle(reply("found"));
    await until(() => expect(w.sub("t1").state).toBe("waiting"));
    w.tasks.stop("t1");
    expect((await parent.done).state).toBe("stopped");
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    const answered = budget.question("t3");
    expect(tick()).toBe(0);
    answered();
    other.settle(reply("other done"));
    await reader.done;
  });

  it("does not open a writer's span again when it is stopped while it waits in line before its merge", async () => {
    const child = later();
    const other = later();
    const router = new Router({
      PARENT: [delegate("p1", "CHILD", { background: true }), reply("parent done")],
      CHILD: [() => child.promise],
      OTHER: [() => other.promise],
    });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, max: 1, budget });
    const parent = w.write("PARENT");
    await until(() => expect(router.asked("CHILD")).toHaveLength(1));
    const reader = w.tasks.start("OTHER", { description: "other", background: true });
    w.tasks.stop("t2");
    await until(() => expect(w.sub("t1").state).toBe("waiting"));
    expect(router.asked("PARENT")).toHaveLength(2);
    w.tasks.stop("t1");
    await parent.done;
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    const answered = budget.question("t3");
    expect(tick()).toBe(0);
    answered();
    other.settle(reply("other done"));
    await reader.done;
  });

  // Answer 78: a guard, as nothing asks with a merge lock held today. The test holds the project's merge lock as a writer
  // t9 would, with a question open.
  it("does not count a writer waiting for the merge lock while the writer holding it has a question open", async () => {
    const router = new Router({ WRITE: [callTool("w1", "write_file", { path: "w.txt", content: "w\n" }), reply("written")] });
    const { budget, tick } = timed();
    const w = await nest({ router, budget });
    const free = later<void>();
    let taken = false;
    const holding = inMergeLock(w.project, async () => {
      const letGo = budget.holdsLock(w.project, "t9");
      taken = true;
      await free.promise;
      letGo();
    }, { data: w.data });
    await until(() => expect(taken).toBe(true));
    const writer = w.write("WRITE", true);
    await until(() => expect(w.sub("t1").stage).toBe("toMerge"));
    const answered = budget.question("t9");
    expect(tick()).toBe(0);
    answered();
    expect(tick()).toBe(1000);
    const again = budget.question("t9");
    expect(tick()).toBe(0);
    free.settle(); // the holder lets go, its question still open
    await holding;
    expect((await writer.done).text).toBe("written\n\nMerged 1 file from t1: w.txt (added).");
    expect(tick()).toBe(0);
    again();
  });

  it("counts a writer waiting for the merge lock behind a working holder once", async () => {
    const router = new Router({ WRITE: [callTool("w1", "write_file", { path: "w.txt", content: "w\n" }), reply("written")] });
    const { budget, tick } = timed();
    const w = await nest({ router, budget });
    const free = later<void>();
    let taken = false;
    const holding = inMergeLock(w.project, async () => {
      const letGo = budget.holdsLock(w.project, "t9");
      taken = true;
      await free.promise;
      letGo();
    }, { data: w.data });
    await until(() => expect(taken).toBe(true));
    const working = budget.subagent("t9"); // the holder works, as every holder does today
    const writer = w.write("WRITE", true);
    await until(() => expect(w.sub("t1").stage).toBe("toMerge"));
    expect(tick()).toBe(1000);
    working();
    expect(tick()).toBe(1000); // the waiter alone
    free.settle();
    await holding;
    expect((await writer.done).state).toBe("done");
  });

  it("names a writer its copy's lock holder while it writes there, and the project's while it checks and writes its merge", async () => {
    const router = new Router({ WRITE: [callTool("w1", "write_file", { path: "w.txt", content: "w\n" }), reply("written")] });
    const { budget } = timed();
    const held: string[] = [];
    const holdsLock = budget.holdsLock.bind(budget);
    budget.holdsLock = (folder, id) => {
      held.push(`${id} ${folder === w.project ? "project" : folder === w.work("t1") ? "copy" : folder}`);
      return holdsLock(folder, id);
    };
    const w = await nest({ router, budget });
    await w.write("WRITE", true).done;
    expect(held).toEqual(["t1 copy", "t1 project"]);
  });

  // Answer 77: however a writer ends, its span closes with it, and the clock does not move after.
  it("closes a writer's span when it fails", async () => {
    const router = new Router({ FAIL: [() => Promise.reject(new Error("the model broke"))] });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, budget });
    expect((await w.write("FAIL", true).done).state).toBe("failed");
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    expect(tick()).toBe(0);
  });

  it("closes a writer's span when its copy is refused with W72", async () => {
    const router = new Router({ WRITE: [reply("never asked")] });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, budget });
    writeFileSync(w.data, ""); // the data folder cannot be made
    const r = await w.write("WRITE", true).done;
    expect([r.state, r.text.startsWith("t1 was not started: the project could not be copied: ")]).toEqual(["failed", true]);
    expect(router.asked("WRITE")).toEqual([]);
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    expect(tick()).toBe(0);
  });

  it("closes a writer's span when its parent's copy is gone (answer 72)", async () => {
    const router = new Router({ LOST: [reply("never asked")] });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, budget });
    const r = await w.tasks.start("LOST", { description: "lost", background: true, writes: true, parent: "t9" }).done;
    expect(r).toEqual({ state: "failed", text: "t1 was not started: t9's copy is gone." });
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    expect(tick()).toBe(0);
  });

  it("closes a writer's span when it is stopped", async () => {
    const held = later();
    const router = new Router({ WRITE: [callTool("w1", "write_file", { path: "w.txt", content: "w\n" }), () => held.promise] });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, budget });
    const writer = w.write("WRITE", true);
    await until(() => expect(router.asked("WRITE")).toHaveLength(2));
    w.tasks.stop("t1");
    expect((await writer.done).state).toBe("stopped");
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    expect(tick()).toBe(0);
  });

  it("closes a writer's span when its merge conflicts", async () => {
    const held = later();
    const router = new Router({ WRITE: [callTool("w1", "write_file", { path: "a.txt", content: "copy\n" }), () => held.promise] });
    const { budget, tick } = timed();
    const said = spans(budget);
    const w = await nest({ router, budget });
    const writer = w.write("WRITE", true);
    await until(() => expect(router.asked("WRITE")).toHaveLength(2));
    writeFileSync(path.join(w.project, "a.txt"), "project\n");
    held.settle(reply("written"));
    expect((await writer.done).state).toBe("done");
    expect(await keptCopies("s1", w.data)).toHaveLength(1);
    expect(file(w.project, "a.txt")).toBe("project\n");
    expect(of(said, "t1")).toEqual(["start t1", "end t1"]);
    expect(tick()).toBe(0);
  });
});
