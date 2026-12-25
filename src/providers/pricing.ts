import type { Usage } from "../core/types.js";

export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// USD per million tokens, cache writes for the 5-minute cache. Copied 2026-12-09 into
// docs/plans/2026-12-09-tachikoma-release-12a-checks.md, section 1 (release 12a plan, step 4), from the claude-api
// skill and Anthropic's pricing and prompt-caching pages; that file names each source and quotes each price. The
// first three were copied 2026-10-22 from the claude-api skill and checked again there: Sonnet 5.5's cache read is
// 0.10 since that check (the user's decision, 2026-12-09).
// A model missing here shows its cost as "?"; we never guess a price.
export const PRICES: Record<string, Rates> = {
  "anthropic:claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
  "anthropic:claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "anthropic:claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "anthropic:claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};

// Models priced by prompt length (the checks file, sections 1.2 and 1.3): a prompt of up to `upTo` tokens takes
// `low`, a longer one `high`.
export const PRICES_BY_PROMPT: Record<string, { upTo: number; low: Rates; high: Rates }> = {
  "anthropic:claude-haiku-5-5": {
    upTo: 100_000,
    low: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    high: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
};

// A model's prices for a prompt of `prompt` tokens; undefined when the lists have none.
export function ratesFor(provider: string, prompt: number): Rates | undefined {
  if (Object.hasOwn(PRICES_BY_PROMPT, provider)) {
    const p = PRICES_BY_PROMPT[provider]!;
    return prompt > p.upTo ? p.high : p.low;
  }
  return Object.hasOwn(PRICES, provider) ? PRICES[provider] : undefined;
}

// Whether the dollar limit can count this `provider:model` (release 12a plan, step 4, A1 and A2): a model in either
// list, any Ollama model ($0, local), and any OpenRouter model, whose replies report their cost (step 11; the checks
// file, section 3b). A ChatGPT-plan model has none, though cost() gives it 0. A Claude Code worker counts as priced
// (release 12c plan, step 8, A15): its four names as src/workers/names.ts reads them, matched here because that module's
// words lead back to this one through the budget. A llama.cpp model is priced as Ollama's (release 12c plan, step 23).
const CLAUDE_CODE = /^claude-code(-api)?(:[^]+)?$/;
export function hasPrice(provider: string): boolean {
  const listed = ratesFor(provider, 0) !== undefined;
  return local(provider) || provider.startsWith("openrouter:") || listed || CLAUDE_CODE.test(provider);
}

// A model run locally, at $0: any Ollama model, and llama.cpp's, alone (the one name with no colon) or named (release
// 12c plan, step 23).
export const local = (provider: string) => provider.startsWith("ollama:") || provider === "llamacpp" || provider.startsWith("llamacpp:");

// What a request cost in dollars for the status line and the task panel: the cost its reply reported when it has one
// (OpenRouter's), unknown when that is not a finite figure of zero or more, as the budget counts it (release 12a plan,
// step 11, A5); else its usage at list prices, unknown where its price is.
export function charged(u: { provider: string; usage: Usage; priceKnown?: boolean; cost?: number }): number | null {
  if (u.cost !== undefined) return Number.isFinite(u.cost) && u.cost >= 0 ? u.cost : null;
  return u.priceKnown === false ? null : cost(u.provider, u.usage);
}

export function cost(provider: string, u: Usage): number | null {
  if (local(provider)) return 0; // runs locally
  if (provider.startsWith("chatgpt:")) return 0; // billed to the ChatGPT plan, not per token
  // A request's prompt is all of its input, cache reads and writes included (the checks file, section 1.3).
  const r = ratesFor(provider, u.input + u.cacheRead + u.cacheWrite);
  if (!r) return null;
  return (u.input * r.input + u.output * r.output + u.cacheRead * r.cacheRead + u.cacheWrite * r.cacheWrite) / 1_000_000;
}
