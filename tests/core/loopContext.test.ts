import { setImmediate as turn } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget } from "../../src/core/budget.js";
import { inLoop, type LoopContext, loopNow, outsideLoop } from "../../src/core/loopContext.js";
import { Ledger } from "../../src/core/loopLedger.js";
import { Tasks } from "../../src/core/tasks.js";
import type { CompletionRequest, Provider } from "../../src/core/types.js";
import { Meter } from "../../src/providers/metered.js";
import { OpenAIProvider } from "../../src/providers/openai.js";
import { Bus, reply, tempContext } from "../helpers.js";

// Release 13a plan, part 2c, piece 1 (its D4 and D17): which work is a loop's, with the real budget, ledger, request meter
// and task manager; the network is a stand-in function. Every limit and count below is a test fixture, not a setting.
const req: CompletionRequest = { system: "s", messages: [], tools: [] };

// A loop's context on a budget of its own, and `rows`, the kinds of row its ledger wrote.
function loop() {
  const budget = new Budget();
  const rows: string[] = [];
  const ledger = new Ledger({ add: (row) => rows.push(row.row), time: () => 0, stop: () => {}, limits: () => ({}) });
  ledger.ready();
  const context: LoopContext = { kind: "until", ledger, budget };
  return { budget, rows, context };
}

// A model whose every request is sent through a real meter and waits there until `answer()` lets the oldest one go.
function held(budget: Budget) {
  const waiting: (() => void)[] = [];
  const send = () => new Promise<Response>((r) => waiting.push(() => r(new Response("{}"))));
  const meter = new Meter(budget, "openrouter:some/model", send as typeof fetch);
  const model: Provider = {
    id: meter.provider,
    complete: (r) => meter.run(r, async ({ signal }) => (await meter.fetch("https://api.test/v1", { signal: signal! }), reply("found it"))),
  };
  const asked = (n: number) => vi.waitFor(() => expect(waiting).toHaveLength(n));
  return { model, asked, answer: () => waiting.shift()!() };
}

async function manager(worker: Provider, budget: Budget) {
  const bus = new Bus();
  const tasks = new Tasks({ bus, max: 1, worker: () => worker, system: "sub", tools: [], ctx: await tempContext(), budget });
  return { bus, tasks };
}

describe("a loop's context", () => {
  it("is the one its work was run with, and none before, beside or after it", async () => {
    const { context } = loop();
    const seen: unknown[] = [loopNow()];
    let go!: () => void;
    const work = inLoop(context, async () => {
      seen.push(loopNow());
      await new Promise<void>((r) => (go = r));
      return loopNow();
    });
    seen.push(loopNow());
    go();
    expect([...seen, await work, loopNow()]).toEqual([undefined, context, undefined, context, undefined]);
  });

  it("gives back what the work gives, and lets what it throws out, the context ended", () => {
    const { context } = loop();
    const broken = new Error("broken");
    const breaks = () => {
      throw broken;
    };
    expect([inLoop(context, () => 1), outsideLoop(() => 2)]).toEqual([1, 2]);
    expect(() => inLoop(context, breaks)).toThrow(broken);
    expect(loopNow()).toBeUndefined();
    inLoop(context, () => {
      expect(() => outsideLoop(breaks)).toThrow(broken);
      expect(loopNow()).toBe(context);
    });
  });

  it("is the inner loop's in work run inside another's, and none in work run outside", () => {
    const [a, b] = [loop().context, loop().context];
    inLoop(a, () => {
      expect(inLoop(b, loopNow)).toBe(b);
      expect(outsideLoop(loopNow)).toBeUndefined();
      expect(loopNow()).toBe(a);
      expect(outsideLoop(() => inLoop(b, loopNow))).toBe(b);
    });
  });
});

describe("a loop's requests", () => {
  it("are its own when its work started them and went on after the function returned", async () => {
    const { budget, rows, context } = loop();
    const m = held(budget);
    let sent!: Promise<unknown>;
    const returned = inLoop(context, () => {
      sent = turn().then(() => m.model.complete(req));
      return "returned";
    });
    expect([returned, rows]).toEqual(["returned", []]);
    await m.asked(1);
    expect(rows).toEqual(["sent"]);
    m.answer();
    await sent;
    expect(rows).toEqual(["sent", "settled"]);
  });

  it("are not its own when they were started outside from inside it, nor is anything those start", async () => {
    const { budget, rows, context } = loop();
    const m = held(budget);
    const both = inLoop(context, () =>
      outsideLoop(async () => {
        await m.model.complete(req);
        await turn();
        await m.model.complete(req);
      }),
    );
    for (const _ of [1, 2]) {
      await m.asked(1);
      m.answer();
    }
    await both;
    expect([rows, budget.snapshot().requests.used]).toEqual([[], 2]);
  });

  // The window's listener starts what waits on the task manager's own stack (plan part 2c, D17).
  it("are not its own when a listener of its task's change started them outside", async () => {
    const { budget, rows, context } = loop();
    const m = held(budget);
    const { bus, tasks } = await manager({ ...m.model, complete: async () => reply("done") }, budget);
    const typed: Promise<unknown>[] = [];
    const seen: unknown[] = [];
    bus.on("tasks", () => {
      if (typed.length > 0) return;
      seen.push(loopNow());
      typed.push(outsideLoop(() => m.model.complete(req)));
    });
    const task = inLoop(context, () => tasks.start("a round", { background: true }));
    await m.asked(1);
    m.answer();
    await Promise.all([task.done, ...typed]);
    expect([seen, rows, budget.snapshot().requests.used]).toEqual([[context], [], 1]);
  });

  it("are its own from a subagent that waited for the only place and got it as an outside task ended", async () => {
    const { budget, rows, context } = loop();
    const m = held(budget);
    const { tasks } = await manager(m.model, budget);
    const first = tasks.start("the user's", { background: true });
    await m.asked(1);
    const round = inLoop(context, () => tasks.start("the loop's", { background: true }));
    expect([first.state, round.state]).toEqual(["running", "waiting"]);
    m.answer();
    await first.done;
    await m.asked(1);
    expect(rows).toEqual(["sent"]);
    m.answer();
    expect(await round.done).toEqual({ state: "done", text: "found it" });
    expect([rows, budget.snapshot().requests.used]).toEqual([["sent", "settled"], 2]);
  });

  it("are not its own from an outside subagent that got its place as the loop's task ended", async () => {
    const { budget, rows, context } = loop();
    const m = held(budget);
    const { tasks } = await manager(m.model, budget);
    const round = inLoop(context, () => tasks.start("the loop's", { background: true }));
    await m.asked(1);
    const other = tasks.start("the user's", { background: true });
    expect(other.state).toBe("waiting");
    m.answer();
    await round.done;
    await m.asked(1);
    m.answer();
    expect((await other.done).state).toBe("done");
    expect([rows, budget.snapshot().requests.used]).toEqual([["sent", "settled"], 2]);
  });

  // The real SDK, which waits as long as `retry-after-ms` says before it tries again (node_modules/openai/client.js).
  it("are its own when the SDK sends them again after a first attempt that failed", async () => {
    const { budget, rows, context } = loop();
    const answered = {
      id: "c1", object: "chat.completion", created: 0, model: "m",
      choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", refusal: null, content: "hi" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    const replies = [
      new Response("{}", { status: 500, headers: { "retry-after-ms": "1" } }),
      new Response(JSON.stringify(answered), { headers: { "content-type": "application/json" } }),
    ];
    vi.stubGlobal("fetch", async () => replies.shift()!);
    onTestFinished(() => void vi.unstubAllGlobals());
    const model = new OpenAIProvider("ollama", "m", budget);
    await inLoop(context, () => model.complete(req));
    expect([rows, replies]).toEqual([["sent", "settled", "sent", "settled"], []]);
  });
});
