import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionGate } from "../../src/core/permissions.js";
import { Tasks } from "../../src/core/tasks.js";
import type { Provider } from "../../src/core/types.js";
import type { Kit } from "../../src/core/writer.js";
import { DELEGATE_DESCRIPTION } from "../../src/core/writerText.js";
import { delegateTool } from "../../src/tools/delegate.js";
import { SUBAGENT_TOOLS, WRITER_TOOLS } from "../../src/tools/index.js";
import { Bus, FakeProvider, reply, tempContext, tempDir } from "../helpers.js";

async function setup(worker: Provider, headless = false) {
  const ctx = await tempContext();
  const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => worker, system: "sub", tools: SUBAGENT_TOOLS, ctx: { ...ctx, gate: new PermissionGate("project", async () => false) } });
  return { tasks, ctx, tool: delegateTool(tasks, { headless }) };
}

// Today's description, for a lead given no writer's kit (the sandbox on, until step 26).
const READER_DESCRIPTION =
  "Hand a search or reading task to a subagent, which has read_file, find_files and search_files and reports what it found with file paths and line numbers. Write the task for someone who has not seen this conversation, and give a description of a few words naming it, which is shown on screen. Several delegate calls in one reply run at the same time. With background: true the call returns at once and the answer comes in a later message; otherwise it waits for the answer.";

// A worker that answers only when stopped: it never finishes on its own.
const hanging = (): Provider => ({
  id: "fake:hang",
  complete: ({ signal }) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")))),
});

describe("delegate", () => {
  it("names the subagent by its description, and hands it the task", async () => {
    const { tool, ctx, tasks } = await setup(new FakeProvider("w", [reply("found")]));
    await tool.run({ description: "find x", task: "In the project, find where x is set." }, ctx);
    expect(tasks.all[0]).toMatchObject({ description: "find x", task: "In the project, find where x is set." });
    await expect(tool.run({ task: "find y" }, ctx)).rejects.toThrow("Invalid input for delegate");
  });

  // Release 12c plan, step 11's review (answers.md, answer 32): fail closed. A gate that carries a PreToolUse hook's ask
  // no marked action put puts the hook's own question before any task starts, in the foreground and the background; a no
  // starts nothing.
  it("puts a hook's ask left open on its gate as the hook's own question before starting the task, and starts nothing on a no", async () => {
    const call = 'delegate {"description":"find x","task":"find x","worker":"claude-code"}';
    for (const background of [false, true]) {
      for (const answer of [true, false]) {
        const { tool, ctx, tasks } = await setup(new FakeProvider("w", [reply("found")]));
        const asked: [string, string | undefined][] = [];
        const gate = new PermissionGate("ask", async (summary, _detail, _owner, _plain, _warnings, note) => (asked.push([summary, note]), answer));
        const run = tool.run({ description: "find x", task: "find x", background }, { ...ctx, gate: gate.withHook({ asks: "Sure?", summary: call }) });
        if (answer) await run;
        else await expect(run).rejects.toThrow(`The user declined: ${call}`);
        expect([background, answer, asked, tasks.all.length]).toEqual([background, answer, [[call, "A hook asks: Sure?"]], answer ? 1 : 0]);
        await Promise.all(tasks.all.map((t) => t.done));
      }
    }
  });

  it("waits for the subagent and returns its answer", async () => {
    const { tool, ctx } = await setup(new FakeProvider("w", [reply("It is in src/auth.ts:12")]));
    expect(await tool.run({ description: "find the login code", task: "find the login code" }, ctx)).toBe("It is in src/auth.ts:12");
  });

  it("with background, returns at once, the answer coming in a later message", async () => {
    const { tool, ctx, tasks } = await setup(new FakeProvider("w", [reply("found")]));
    expect(await tool.run({ description: "find x", task: "find x", background: true }, ctx)).toBe("Started t1 in the background; its answer will come in a later message.");
    await tasks.all[0]!.done;
    expect(tasks.take()).toEqual(["Background task t1 (find x) finished:\nfound"]);
  });

  it("with -p, runs a background task in the foreground and says why", async () => {
    const { tool, ctx, tasks } = await setup(new FakeProvider("w", [reply("found")]), true);
    expect(await tool.run({ description: "find x", task: "find x", background: true }, ctx)).toBe("t1 ran in the foreground, since -p has no later turn to read a background answer in.\n\nfound");
    expect(tasks.take()).toEqual([]);
  });

  it("gives a failure, with its reason, as the answer, so the lead knows", async () => {
    const { tool, ctx } = await setup(new FakeProvider("w", [new Error("rate limited")]));
    expect(await tool.run({ description: "find x", task: "find x" }, ctx)).toBe("t1 failed: rate limited");
  });

  it("says when the user stopped the subagent", async () => {
    const { tool, ctx, tasks } = await setup(hanging());
    const answer = tool.run({ description: "find x", task: "find x" }, ctx);
    await new Promise((r) => setTimeout(r, 20));
    tasks.stop("t1");
    expect(await answer).toBe("t1 was stopped by the user before it finished.");
  });

  it("stops the subagent when the turn waiting for it stops", async () => {
    const { tool, ctx, tasks } = await setup(hanging());
    const turn = new AbortController();
    const answer = tool.run({ description: "find x", task: "find x" }, { ...ctx, signal: turn.signal });
    await new Promise((r) => setTimeout(r, 20));
    turn.abort();
    await answer;
    expect(tasks.all[0]!.state).toBe("stopped");
  });

  // Release 12a plan, step 15 (A14): the lead is only waiting while a delegate call waits for its subagent's answer.
  it("says it only waits while it waits for a subagent's answer, and says nothing for a background start", async () => {
    const said: string[] = [];
    const waiting = () => (said.push("waiting"), () => void said.push("done"));
    const held = await setup(hanging());
    const answer = held.tool.run({ description: "find x", task: "find x" }, { ...held.ctx, waiting });
    await new Promise((r) => setTimeout(r, 20));
    expect(said).toEqual(["waiting"]);
    held.tasks.stop("t1");
    await answer;
    expect(said).toEqual(["waiting", "done"]);
    const { tool, ctx, tasks } = await setup(new FakeProvider("w", [reply("found")]));
    await tool.run({ description: "find y", task: "find y", background: true }, { ...ctx, waiting });
    await tasks.all[0]!.done;
    expect(said).toEqual(["waiting", "done"]);
    // With -p a background task runs in the foreground, so the lead waits for it.
    const p = await setup(new FakeProvider("w", [reply("found")]), true);
    await p.tool.run({ description: "find z", task: "find z", background: true }, { ...p.ctx, waiting });
    expect(said).toEqual(["waiting", "done", "waiting", "done"]);
  });

  // Release 12c plan, step 17 (A18): given an empty list of Claude Code workers, or as a writer's own delegate, the
  // tool is today's, byte for byte, and no call hands off.
  it("is today's tool with an empty list of workers, and as a writer's own delegate with any list", async () => {
    const { tasks } = await setup(hanging());
    const today = JSON.stringify(delegateTool(tasks, { headless: false }).spec);
    expect(JSON.parse(today)).toMatchObject({ name: "delegate", description: READER_DESCRIPTION });
    const handOffs = (workers: string[]) => ({ workers, program: () => undefined, env: {}, where: "project" as const });
    for (const tool of [delegateTool(tasks, { headless: false, handOffs: handOffs([]) }), delegateTool(tasks, { headless: false, parent: "t1", handOffs: handOffs(["claude-code"]) })]) {
      expect(JSON.stringify(tool.spec)).toBe(today);
      expect(tool.handsOff).toBeUndefined();
    }
  });

  it("runs beside the reply's other delegate calls, and gives subagents only the reading tools", async () => {
    const { tool } = await setup(hanging());
    expect(tool.parallel).toBe(true);
    expect(SUBAGENT_TOOLS.map((t) => t.spec.name)).toEqual(["read_file", "find_files", "search_files"]);
  });
});

// Release 12b plan, step 20: with a writer's kit, as cli.tsx gives one with the sandbox off, delegate offers `write`
// under W62's description and passes it to Tasks, in the foreground, the background and under -p; without one, as before.
describe("delegate with write", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function writing(worker: Provider, headless = false) {
    const ctx = await tempContext();
    const data = path.join(tempDir("tachi-delegate-data-"), "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const kit: Kit = {
      folder: ctx.root,
      data,
      session: () => "s1",
      tools: WRITER_TOOLS,
      instructions: "",
      merge: async (_copy, answer) => ({ text: `merged: ${answer}`, keep: false }),
    };
    const gate = new PermissionGate("project", async () => false);
    const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => worker, system: "sub", tools: SUBAGENT_TOOLS, ctx: { ...ctx, gate }, kit });
    return { tasks, ctx, tool: delegateTool(tasks, { headless }) };
  }
  const properties = (tool: { spec: { inputSchema: Record<string, unknown> } }) => Object.keys(tool.spec.inputSchema.properties as object);

  it("offers write under W62's description when the launch gives a writer's kit, and passes it through in the foreground", async () => {
    const { tool, ctx, tasks } = await writing(new FakeProvider("w", [reply("done")]));
    expect(tool.spec.description).toBe(DELEGATE_DESCRIPTION);
    expect(properties(tool)).toEqual(["description", "task", "background", "write"]);
    expect(await tool.run({ description: "edit x", task: "change x", write: true }, ctx)).toBe("merged: done");
    expect(tasks.all[0]).toMatchObject({ writes: true, description: "edit x" });
  });

  it("passes write through for a background start, its answer the merge's text in a later message", async () => {
    const { tool, ctx, tasks } = await writing(new FakeProvider("w", [reply("done")]));
    expect(await tool.run({ description: "edit x", task: "change x", background: true, write: true }, ctx)).toBe(
      "Started t1 in the background; its answer will come in a later message.",
    );
    expect(tasks.all[0]!.kind === "subagent" && tasks.all[0]!.writes).toBe(true);
    await tasks.all[0]!.done;
    expect(tasks.take()).toEqual(["Background task t1 (edit x) finished:\nmerged: done"]);
  });

  it("passes write through with -p, which waits for it as today", async () => {
    const { tool, ctx, tasks } = await writing(new FakeProvider("w", [reply("done")]), true);
    expect(await tool.run({ description: "edit x", task: "change x", background: true, write: true }, ctx)).toBe(
      "t1 ran in the foreground, since -p has no later turn to read a background answer in.\n\nmerged: done",
    );
    expect(tasks.all[0]!.kind === "subagent" && tasks.all[0]!.writes).toBe(true);
  });

  it("starts a reader as before without write, even with a kit", async () => {
    const { tool, ctx, tasks } = await writing(new FakeProvider("w", [reply("found")]));
    expect(await tool.run({ description: "find x", task: "find x" }, ctx)).toBe("found");
    expect(tasks.all[0]!.kind === "subagent" && tasks.all[0]!.writes).toBeUndefined();
  });

  it("offers no write and keeps its description without a kit, starting a reader whatever it is given", async () => {
    const { tool, ctx, tasks } = await setup(new FakeProvider("w", [reply("found")]));
    expect(tool.spec.description).toBe(READER_DESCRIPTION);
    expect(properties(tool)).toEqual(["description", "task", "background"]);
    expect(await tool.run({ description: "find x", task: "find x", write: true }, ctx)).toBe("found");
    expect(tasks.all[0]!.kind === "subagent" && tasks.all[0]!.writes).toBeUndefined();
  });
});
