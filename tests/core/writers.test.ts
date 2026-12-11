import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { privateDir } from "../../src/auth/private.js";
import { type Mode, PermissionGate } from "../../src/core/permissions.js";
import { type SubagentTask, Tasks } from "../../src/core/tasks.js";
import { type Line, readTranscript, Transcript } from "../../src/core/transcript.js";
import type { Message, Provider, Turn } from "../../src/core/types.js";
import type { Kit, WriterCopy } from "../../src/core/writer.js";
import { outsideCopy, writerPrompt } from "../../src/core/writerText.js";
import { LocalExecutor, LocalWorkspace } from "../../src/exec/local.js";
import type { Hook } from "../../src/hooks/config.js";
import { Hooks, type Where } from "../../src/hooks/hooks.js";
import { inMergeLock } from "../../src/sandbox/mergeLock.js";
import { heldCopies, keptCopies } from "../../src/sandbox/writerCopy.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { defineTool, type Tool } from "../../src/tools/tool.js";
import { Bus, callTool, FakeProvider, fileTempDir, Held, reply, tempDir } from "../helpers.js";

// Release 12b plan, step 18: a writer runs in its copy. Fake models drive every writer; the project, the data folder and
// the copies are real temporary folders, the data folder moved there with TACHI_DATA_DIR, so the file tools' narrow way
// into it (step 6) is the real one. The kit's merge is a stand-in (step 20 builds the real one).

afterEach(() => vi.unstubAllEnvs());

const DATA_WORDS = "is in Tachikoma's data folder, which the file tools never touch";
const NAMES = ["read_file", "find_files", "search_files", "write_file", "edit_file"];

// The tool results a request's last message carries, in order.
const results = (messages: Message[]) => messages.at(-1)!.parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
const turns = (...t: Turn[]) => t;

// A project with two files, a data folder not made yet (the writer makes it, step 10's note), and Tasks with a kit whose
// merge is a stand-in recording what it saw. `mode` is the lead's gate's; its asker and judge record and say no.
async function world(o: {
  worker: Provider;
  mode?: Mode;
  merge?: Kit["merge"];
  tools?: Tool[];
  instructions?: string;
  folder?: string;
  hooks?: Hook[];
  transcript?: () => Transcript | undefined;
}) {
  const top = tempDir("tachi-writers-");
  const data = path.join(top, "data");
  vi.stubEnv("TACHI_DATA_DIR", data);
  const project = path.join(top, "project");
  mkdirSync(path.join(project, "sub"), { recursive: true });
  writeFileSync(path.join(project, "a.txt"), "old\n");
  writeFileSync(path.join(project, "sub", "b.txt"), "b\n");
  const asked: string[] = [];
  const judged: string[] = [];
  const mode = o.mode ?? "ask";
  const gate = new PermissionGate(mode, async (summary) => (asked.push(summary), false), undefined, {
    root: project,
    judge: async (action) => (judged.push(action.summary), { allow: false, reason: "no" }),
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
  };
  const bus = new Bus();
  const where: Where = { sessionId: () => "s1", transcript: () => undefined, root: top, mode: () => mode, effort: () => undefined, lead: () => "fake:lead" };
  // A second one is the same launch's Tasks made again, as a resumed session's are, with its own worker when given.
  const made = (worker = o.worker) =>
    new Tasks({
      bus,
      max: 8,
      worker: () => worker,
      system: "sub",
      tools: SUBAGENT_TOOLS,
      ctx: { root: project, executor: new LocalExecutor(), workspace: new LocalWorkspace(project), gate },
      kit,
      ...(o.hooks ? { hooks: new Hooks({ hooks: o.hooks, off: false, leftOut: [] }, where, bus) } : {}),
      ...(o.transcript ? { transcript: o.transcript } : {}),
    });
  const tasks = made();
  const write = (task = "change things", on = tasks) => on.start(task, { description: "edit", background: false, writes: true });
  return { top, data, project, asked, judged, merges, tasks, made, bus, copyOf, work: (id = "t1") => path.join(copyOf(id), "work"), write };
}

// Waits until the held worker has had `n` requests.
const asked = (worker: Held, n: number) => vi.waitFor(() => expect(worker.asked.length).toBe(n));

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
      const names = memory ? [...NAMES, "memory_search"] : NAMES;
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
    const steps: [Turn, string][] = [
      [callTool("c1", "read_file", { path: up }), outsideCopy(path.resolve(w.work(), up))],
      [callTool("c2", "write_file", { path: up, content: "x" }), outsideCopy(path.resolve(w.work(), up))],
      [callTool("c3", "read_file", { path: "out/a.txt" }), outsideCopy(`${path.join(w.work(), "out", "a.txt")} (really ${path.join(w.project, "a.txt")})`)],
      [callTool("c4", "write_file", { path: "out/a.txt", content: "x" }), outsideCopy(`${path.join(w.work(), "out", "a.txt")} (really ${path.join(w.project, "a.txt")})`)],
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
    expect(await t.done).toEqual({ state: "stopped", text: "t1 was stopped by the user before it finished." });
    expect(w.merges).toEqual([]);
    expect((await keptCopies("s1", w.data)).map((k) => k.folder)).toEqual([w.copyOf()]);
  });

  it("never merges a stopped writer, removing its copy when it holds no change", async () => {
    const worker = new Held();
    const w = await world({ worker });
    const t = w.write();
    await asked(worker, 1);
    w.tasks.stop("t1");
    expect((await t.done).state).toBe("stopped");
    expect(w.merges).toEqual([]);
    expect(existsSync(w.copyOf())).toBe(false);
    expect(await keptCopies("s1", w.data)).toEqual([]);
  });

  it("never merges a failed writer, keeping its copy only when it holds changes", async () => {
    const changed = await world({ worker: new FakeProvider("w", [callTool("c1", "write_file", { path: "new.txt", content: "hi" }), new Error("rate limited")]) });
    expect(await changed.write().done).toEqual({ state: "failed", text: "rate limited" });
    expect(changed.merges).toEqual([]);
    expect((await keptCopies("s1", changed.data)).map((k) => k.folder)).toEqual([changed.copyOf()]);
    const unchanged = await world({ worker: new FakeProvider("w", [new Error("rate limited")]) });
    expect((await unchanged.write().done).state).toBe("failed");
    expect(unchanged.merges).toEqual([]);
    expect(existsSync(unchanged.copyOf())).toBe(false);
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
