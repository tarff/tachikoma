import { describe, expect, it } from "vitest";
import { Budget, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { cost, hasPrice } from "../../src/providers/pricing.js";
import { isClaudeCode } from "../../src/workers/names.js";

// Release 12a plan, step 4: the price list. Every price below is copied from
// docs/plans/2026-12-09-tachikoma-release-12a-checks.md, section 1 (USD per million tokens).
const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cacheRead, cacheWrite });

describe("cost", () => {
  it("prices Claude Fable 5.2 at 8 input, 40 output, 0.20 cache read, 10 cache write (section 1.1)", () => {
    const u = usage(1000, 200, 3000, 400);
    expect(cost("anthropic:claude-fable-5-2", u)).toBeCloseTo((1000 * 8 + 200 * 40 + 3000 * 0.2 + 400 * 10) / 1_000_000, 12);
  });

  it("prices Claude Sonnet 5.5's cache reads at 0.10, as the user chose on 2026-12-09 (section 1.4)", () => {
    const u = usage(1000, 200, 3000, 400);
    expect(cost("anthropic:claude-sonnet-5-5", u)).toBeCloseTo((1000 * 2 + 200 * 10 + 3000 * 0.1 + 400 * 2.5) / 1_000_000, 12);
  });

  // Section 1.2's lower card: 0.10 input, 0.50 output, 0.01 cache read, 0.125 cache write.
  const low = (u: ReturnType<typeof usage>) => (u.input * 0.1 + u.output * 0.5 + u.cacheRead * 0.01 + u.cacheWrite * 0.125) / 1_000_000;
  // Section 1.2's higher card: 0.50 input, 2.50 output, 0.05 cache read, 0.625 cache write.
  const high = (u: ReturnType<typeof usage>) => (u.input * 0.5 + u.output * 2.5 + u.cacheRead * 0.05 + u.cacheWrite * 0.625) / 1_000_000;

  // Section 1.3: the prompt is input + cache reads + cache writes; exactly 100,000 is on the lower card.
  it("prices a Claude Haiku 5.5 request whose prompt is just under 100,000 tokens on the lower card", () => {
    const u = usage(40_000, 5_000, 50_000, 9_999);
    expect(cost("anthropic:claude-haiku-5-5", u)).toBeCloseTo(low(u), 12);
  });

  it("prices a Claude Haiku 5.5 request whose prompt is exactly 100,000 tokens on the lower card", () => {
    const u = usage(40_000, 5_000, 50_000, 10_000);
    expect(cost("anthropic:claude-haiku-5-5", u)).toBeCloseTo(low(u), 12);
  });

  it("prices a Claude Haiku 5.5 request whose prompt is over 100,000 tokens on the higher card, cache counts included", () => {
    // Its input alone is under the point; the cache reads and writes take the prompt over it.
    const u = usage(40_001, 5_000, 50_000, 10_000);
    expect(cost("anthropic:claude-haiku-5-5", u)).toBeCloseTo(high(u), 12);
  });

  it("prices each request by its own prompt only: the reply's tokens do not count toward the point", () => {
    const u = usage(100_000, 50_000, 0, 0);
    expect(cost("anthropic:claude-haiku-5-5", u)).toBeCloseTo(low(u), 12);
  });

  it("still gives 0 for a ChatGPT-plan model and null for a model not in the list", () => {
    const u = usage(1000, 200, 3000, 400);
    expect(cost("chatgpt:gpt-6.1-sol", u)).toBe(0);
    expect(cost("ollama:qwen3:8b", u)).toBe(0);
    expect(cost("anthropic:claude-haiku-4-5", u)).toBeNull();
    expect(cost("openai:gpt-5.5", u)).toBeNull();
  });
});

describe("hasPrice", () => {
  it("says yes for a model in the list and for any Ollama model", () => {
    expect(hasPrice("anthropic:claude-opus-5-5")).toBe(true);
    expect(hasPrice("anthropic:claude-fable-5-2")).toBe(true);
    expect(hasPrice("anthropic:claude-haiku-5-5")).toBe(true);
    expect(hasPrice("ollama:qwen3:8b")).toBe(true);
  });

  // Release 12a plan, step 11: OpenRouter's replies carry their cost (the checks file, section 3b).
  it("says yes for any OpenRouter model, whose replies report their cost", () => {
    expect(hasPrice("openrouter:anthropic/claude-haiku-5.5")).toBe(true);
    expect(hasPrice("openrouter:some/model")).toBe(true);
  });

  // Release 12c plan, step 8 (A15): a Claude Code worker counts as priced, its four names as src/workers/names.ts reads
  // them; a name with nothing after the colon is not one of them.
  it("says yes for each of the Claude Code workers' four names, and no for a name that is not one", () => {
    for (const name of ["claude-code", "claude-code:opus", "claude-code-api", "claude-code-api:claude-sonnet-5-5"]) {
      expect([name, hasPrice(name)]).toEqual([name, true]);
      expect(isClaudeCode(name)).toBe(true);
    }
    for (const name of ["claude-code:", "claude-code-api:", "claude-codex", "claude-code-apis"]) {
      expect([name, hasPrice(name)]).toEqual([name, false]);
      expect(isClaudeCode(name)).toBe(false);
    }
  });

  // Release 12c plan, step 23: llamacpp is priced at $0 wherever ollama is, alone (the one name with no colon) or with
  // a model, so a dollar limit alone is allowed with it; a name that only begins with it is not it.
  it("says yes for llamacpp alone and llamacpp:<model>, costs each $0, and allows a dollar limit alone with them", () => {
    const u = usage(1000, 200, 3000, 400);
    for (const name of ["llamacpp", "llamacpp:qwen3.gguf"]) {
      expect([name, hasPrice(name), cost(name, u)]).toEqual([name, true, 0]);
    }
    expect([hasPrice("llamacppx"), cost("llamacppx", u)]).toEqual([false, null]);
    const b = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    expect(b.unpriced(["llamacpp", "llamacpp:qwen3.gguf"])).toBeUndefined();
    expect(b.unpriced(["llamacpp", "openai:gpt-5.5"])).toBe("openai:gpt-5.5");
  });

  it("says no for a ChatGPT-plan model, an Anthropic model not in the list, and every other provider's model", () => {
    expect(hasPrice("chatgpt:gpt-6.1-sol")).toBe(false);
    expect(hasPrice("anthropic:claude-haiku-4-5")).toBe(false);
    expect(hasPrice("openai:gpt-5.5")).toBe(false);
    expect(hasPrice("kimi:kimi-k3")).toBe(false);
  });
});
