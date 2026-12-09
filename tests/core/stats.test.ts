import { afterEach, describe, expect, it, vi } from "vitest";
import { Stats } from "../../src/core/stats.js";
import type { Provider } from "../../src/core/types.js";
import { OpenAIProvider } from "../../src/providers/openai.js";
import { judge } from "../../src/safety/judge.js";
import { Bus, reply } from "../helpers.js";

describe("Stats", () => {
  it("adds the judge's usage to the tokens and cost, and leaves the lead's context alone", async () => {
    const bus = new Bus();
    const stats = new Stats(bus);
    bus.emit("usage", { provider: "anthropic:claude-opus-5-5", usage: { input: 2000, output: 500, cacheRead: 0, cacheWrite: 0 } });
    expect(stats.context).toBe(2500);

    // A priced id, so the cost is checked: 1,000 input and 100 output tokens at 4 and 20 USD a million (pricing.ts).
    const j: Provider = {
      id: "anthropic:claude-opus-5-5",
      complete: async () => ({ ...reply('{"allow": true}'), usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } }),
    };
    const action = { kind: "read", outside: true, summary: "read /made/up/file" } as const;
    expect(await judge(j, { prompts: ["go"], calls: [], action, instructions: "" }, new AbortController().signal, bus)).toEqual({ allow: true });
    expect(stats.input).toBe(3000);
    expect(stats.output).toBe(600);
    expect(stats.cost).toBeCloseTo((2000 * 4 + 500 * 20 + 1000 * 4 + 100 * 20) / 1_000_000, 12);
    expect(stats.context).toBe(2500);
  });

  // Release 8a plan, Task 12: a shortening's summary request is not the conversation's.
  it("adds a summary request's usage to the tokens and cost, and leaves the lead's context alone", () => {
    const bus = new Bus();
    const stats = new Stats(bus);
    bus.emit("usage", { provider: "anthropic:claude-opus-5-5", usage: { input: 2000, output: 500, cacheRead: 0, cacheWrite: 0 } });
    bus.emit("usage", { provider: "anthropic:claude-opus-5-5", usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, summary: true });
    expect([stats.input, stats.output, stats.context]).toEqual([3000, 600, 2500]);
    // 4 and 20 USD a million input and output tokens (pricing.ts), as above.
    expect(stats.cost).toBeCloseTo((3000 * 4 + 600 * 20) / 1_000_000, 12);
  });

  // 8d plan, step 26: the lesson ask's request is apart from the conversation, as the judge's is.
  it("adds the lesson ask's usage to the tokens and cost, and leaves the lead's context alone", () => {
    const bus = new Bus();
    const stats = new Stats(bus);
    const provider = "anthropic:claude-opus-5-5";
    bus.emit("usage", { provider, usage: { input: 2000, output: 500, cacheRead: 0, cacheWrite: 0 } });
    bus.emit("usage", { provider, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, lesson: true });
    expect([stats.input, stats.output, stats.context]).toEqual([3000, 600, 2500]);
    // 4 and 20 USD a million input and output tokens (pricing.ts), as above.
    expect(stats.cost).toBeCloseTo((3000 * 4 + 600 * 20) / 1_000_000, 12);
  });
});

// Release 12a plan, step 11 (A5): a reply's reported cost (OpenRouter's) is the dollars the status line shows, the same
// figure the budget counts. The judge's request goes through the real OpenAI-format adapter, its fetch stubbed before
// the provider is made; the reply is the one the checks file's section 3b records (29 and 5 tokens, usage.cost
// 0.0000054 dollars).
describe("Stats with a reported cost", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const action = { kind: "read", outside: true, summary: "read /made/up/file" } as const;
  const judged = async (cost: number) => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    const body = {
      id: "c1",
      object: "chat.completion",
      created: 0,
      model: "anthropic/claude-haiku-5.5",
      choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", refusal: null, content: '{"allow": true}' } }],
      usage: { prompt_tokens: 29, completion_tokens: 5, total_tokens: 34, cost },
    };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    const bus = new Bus();
    const stats = new Stats(bus);
    const j = new OpenAIProvider("openrouter", "anthropic/claude-haiku-5.5");
    expect(await judge(j, { prompts: ["go"], calls: [], action, instructions: "" }, new AbortController().signal, bus)).toEqual({ allow: true });
    return stats;
  };

  it("counts the judge's reported OpenRouter cost, and its reported zero, as known dollars", async () => {
    const reported = await judged(0.0000054);
    expect([reported.cost, reported.unpriced, reported.input, reported.output]).toEqual([0.0000054, 0, 29, 5]);
    const zero = await judged(0);
    expect([zero.cost, zero.unpriced]).toEqual([0, 0]);
  });

  it("counts a reported cost that is not a valid figure as unknown, as the budget does", () => {
    const bus = new Bus();
    const stats = new Stats(bus);
    for (const cost of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      bus.emit("usage", { provider: "anthropic:claude-opus-5-5", usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, cost });
    }
    expect([stats.cost, stats.unpriced]).toEqual([0, 3]);
  });
});
