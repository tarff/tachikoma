import Anthropic from "@anthropic-ai/sdk";
import type { BetaContentBlock, BetaContentBlockParam, BetaMessage, BetaMessageParam, BetaTool } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Budget } from "../core/budget.js";
import { type CompletionRequest, connectReason, type Message, marker, type Part, type Prepared, type Provider, type Turn } from "../core/types.js";
import { Meter } from "./metered.js";
import { fitted, LIMITS } from "./pictures.js";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

// From the claude-api skill (2026-10-22): these models accept the server-side `fallbacks: "default"`
// option, which re-runs a refused request on Anthropic's recommended fallback model.
const FALLBACK_MODELS = new Set(["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]);
// The claude-api skill's default max_tokens for streamed requests.
const MAX_TOKENS = 64_000;
// Pictures a request for a model with a 200k-token window (platform.claude.com/docs/en/build-with-claude/vision,
// "Request limits"); other models take LIMITS.anthropic.maxCount.
const SMALL_WINDOW_PICTURES = 100;

// Tool-call ids from other providers may hold characters Anthropic rejects.
const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_");

// `mark`: the one text part the request's cache mark goes after (release 12b plan, step 5; CompletionRequest's `cache`).
function toBlock(p: Part, prepared: Prepared, mark?: Part): BetaContentBlockParam | BetaContentBlockParam[] {
  switch (p.type) {
    case "text":
      return { type: "text", text: p.text, ...(p === mark ? { cache_control: { type: "ephemeral" as const } } : {}) };
    case "tool_call":
      return { type: "tool_use", id: safeId(p.id), name: p.name, input: p.input };
    case "tool_result":
      return { type: "tool_result", tool_use_id: safeId(p.callId), content: p.output, is_error: p.isError };
    case "image": {
      // The base64 source on Anthropic's vision page (platform.claude.com/docs/en/build-with-claude/vision), after its
      // marker, so a later message can point the model at it by its number (release 6 design, "Which pictures a message
      // carries"). A note in a left-out picture's place names the picture itself.
      const sent = prepared.get(p.id) ?? p;
      if (typeof sent === "string") return { type: "text", text: sent };
      return [
        { type: "text", text: marker(p.id) },
        { type: "image", source: { type: "base64", media_type: sent.mediaType, data: sent.data.toString("base64") } },
      ];
    }
  }
}

export function toAnthropic(messages: Message[], prepared: Prepared = new Map(), mark?: Part): BetaMessageParam[] {
  return (
    messages
      .map((m): BetaMessageParam =>
        m.role === "assistant" && m.native?.provider === "anthropic"
          ? { role: "assistant", content: m.native.content as BetaContentBlockParam[] }
          : { role: m.role, content: m.parts.flatMap((p) => toBlock(p, prepared, mark)) },
      )
      // A reply can come back empty (context full before any output), but the API rejects an empty
      // message anywhere but last, and the history is append-only, so it would fail every later request.
      // A `fallback` block alone counts as empty: it is an ignored audit marker.
      .filter((m) => m.role === "user" || (m.content as { type: string }[]).some((b) => b.type !== "fallback"))
  );
}

// After a mid-output fallback, the declined model's unfinished work before the last `fallback` block must
// not be run or echoed back: keep only its text, server-tool calls that got their result, and the markers.
function withoutDeclinedPartial(content: BetaContentBlock[]): BetaContentBlock[] {
  const boundary = content.findLastIndex((b) => b.type === "fallback");
  if (boundary < 0) return content;
  const answered = new Set(content.flatMap((b) => ("tool_use_id" in b ? [b.tool_use_id] : [])));
  return content.filter(
    (b, i) =>
      i >= boundary ||
      b.type === "text" ||
      b.type === "fallback" || // kept: the server uses it to tell thinking runs apart on replay
      "tool_use_id" in b ||
      ((b.type === "server_tool_use" || b.type === "mcp_tool_use") && answered.has(b.id)),
  );
}

export function fromAnthropic(msg: BetaMessage): Turn {
  const content = withoutDeclinedPartial(msg.content);
  const parts: Part[] = [];
  const fallbacks: { from: string; to: string }[] = [];
  for (const b of content) {
    if (b.type === "text") parts.push({ type: "text", text: b.text });
    else if (b.type === "tool_use") parts.push({ type: "tool_call", id: b.id, name: b.name, input: b.input });
    else if (b.type === "fallback") fallbacks.push({ from: b.from.model, to: b.to.model });
  }
  // Covers only the attempt that produced this message; each declined attempt is counted below.
  const u = msg.usage;
  const turn: Turn = {
    parts,
    native: { provider: "anthropic", content },
    usage: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
  };
  // Blocks mark where this turn switched models (for the notice); sticky turns, served by the fallback
  // model with no switch, carry none, so who answered comes from usage.iterations and `model`.
  if (fallbacks.length) turn.fallbacks = fallbacks;
  const iterations = u.iterations ?? [];
  if (iterations.some((it) => it.type === "fallback_message")) {
    turn.servedBy = `anthropic:${msg.model}`;
    // Each model that declined first has a `message` entry (we use no server tools, which add more). From
    // platform.claude.com/docs/en/build-with-claude/refusals-and-fallback, "Billing and rate limits"
    // (2026-10-22): a decline after some output is billed at that model's rates; one before any output
    // only in some refusal categories, which the entry does not name, so its price is unknown.
    const declined = iterations.flatMap((it) =>
      it.type === "message"
        ? [
            {
              provider: `anthropic:${it.model ?? "unknown"}`,
              usage: { input: it.input_tokens, output: it.output_tokens, cacheRead: it.cache_read_input_tokens, cacheWrite: it.cache_creation_input_tokens },
              priceKnown: it.output_tokens > 0,
            },
          ]
        : [],
    );
    if (declined.length) turn.declined = declined;
  }
  if (msg.stop_reason === "max_tokens") turn.cutOff = { kind: "max_tokens", detail: "The response hit the output limit", limit: true };
  if (msg.stop_reason === "model_context_window_exceeded") turn.cutOff = { kind: "window", detail: "The conversation filled the context window" };
  if (msg.stop_reason === "refusal") turn.cutOff = { kind: "refusal", detail: `The model declined (category: ${msg.stop_details?.category ?? "none given"})` };
  return turn;
}

export class AnthropicProvider implements Provider {
  readonly id: string;
  #client: Anthropic;
  #window?: number | null;
  #effort: Effort | undefined;
  #meter?: Meter;

  // With a budget (release 12a plan, step 10), every attempt the SDK makes for complete() goes through the request
  // meter: its client sends through the meter's fetch, with the SDK's own retries as installed. Without one, nothing
  // is counted.
  constructor(
    readonly model: string,
    effort?: Effort,
    budget?: Budget,
  ) {
    this.#effort = effort;
    // An API key only. Left to itself the SDK also signs in with ANTHROPIC_AUTH_TOKEN or a stored login
    // profile, either of which can carry a subscription token, which the design rules out.
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("Set ANTHROPIC_API_KEY to use anthropic");
    if (budget) this.#meter = new Meter(budget, `anthropic:${model}`);
    this.#client = new Anthropic({ apiKey, authToken: null, ...(this.#meter ? { fetch: this.#meter.fetch } : {}) });
    this.id = `anthropic:${model}`;
  }

  // Read by each request, so a change made while a turn runs its tools is sent from that turn's next request (release 6
  // design, "When a live change applies": "from the lead's next request").
  setEffort(effort: Effort | undefined): void {
    this.#effort = effort;
  }

  // The effort in force, launch's or a live change's, for the hooks' `effort` field (release 8b plan, Task 6).
  get effort(): Effort | undefined {
    return this.#effort;
  }

  async complete(req: CompletionRequest): Promise<Turn> {
    try {
      return await this.#complete(req);
    } catch (err) {
      // The timeout error is a subclass of the connection error, so it is checked first.
      if (err instanceof Anthropic.APIConnectionTimeoutError) {
        throw new Error(`${this.#client.baseURL} did not answer in time (${err.message}). Check your network.`, { cause: err });
      }
      if (err instanceof Anthropic.APIConnectionError) {
        throw new Error(`Could not reach ${this.#client.baseURL} (${connectReason(err)}). Check your network.`, { cause: err });
      }
      throw err;
    }
  }

  // Anthropic's answer to a request over the window (release 8a plan, choice 20), as Task 1 recorded it: "status 400, type
  // invalid_request_error, code none (BadRequestError): prompt is too long: 1000050 tokens > 1000000 maximum". complete()
  // throws the SDK's error as it came; its own message is the status and the body's JSON, so the body's message is read.
  tooLong(err: unknown): boolean {
    if (!(err instanceof Anthropic.APIError) || err.status !== 400 || err.type !== "invalid_request_error") return false;
    const message: unknown = (err.error as { error?: { message?: unknown } } | undefined)?.error?.message;
    return typeof message === "string" && message.startsWith("prompt is too long");
  }

  // Anthropic's count of the request complete() would send (release 8a plan, choice 19), without `max_tokens` and
  // streaming, which are the reply's, and without `betas` and `fallbacks`: Task 1 found the count refuses the fallback
  // setting ("fallbacks: Extra inputs are not permitted"). The count is Anthropic's estimate; Task 1 measured it 49
  // tokens short of the real request at 1M.
  async countTokens(req: CompletionRequest): Promise<number> {
    const { max_tokens: _, betas: __, fallbacks: ___, ...count } = await this.#request(req);
    return (await this.#client.beta.messages.countTokens(count, { signal: req.signal })).input_tokens;
  }

  // The request is fitted before the meter's run, so the model lookup it may make (a request with over 100 pictures)
  // is not counted, as the token count is not (release 12a plan, step 10; step 9's review, answers.md item 30).
  async #complete(req: CompletionRequest): Promise<Turn> {
    const params = await this.#request(req);
    const send = async (r: CompletionRequest) => fromAnthropic(await this.#client.beta.messages.stream(params, { signal: r.signal }).finalMessage());
    return this.#meter ? this.#meter.run(req, send) : send(req);
  }

  // The request as complete() sends it, its pictures fitted to Anthropic's limits; countTokens() counts the same one.
  async #request(req: CompletionRequest) {
    const { system, messages, tools, signal } = req;
    const effort = this.#effort; // read once, so the request measured is the request sent
    const list = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as BetaTool["input_schema"] }));
    // The judge's one mark (release 12b plan, step 5): set on its part's block, and then none for the whole request.
    const mark = typeof req.cache === "object" ? req.cache.after : undefined;
    const params = (prepared: Prepared) => ({
      model: this.model,
      max_tokens: MAX_TOKENS,
      system,
      // No eager_input_streaming: only finalMessage() is read, so streaming tool input early gains
      // nothing here, and it would move input validation from the API to us (claude-api skill, tool-use-concepts.md).
      // Left out when there are none, as the judge's request has (release 7 plan, Task 9), as openai.ts and chatgpt.ts do.
      ...(list.length ? { tools: list } : {}),
      messages: toAnthropic(messages, prepared, mark),
      ...(req.cache === false || mark ? {} : { cache_control: { type: "ephemeral" as const } }),
      ...(effort ? { output_config: { effort } } : {}),
      ...(FALLBACK_MODELS.has(this.model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    });
    const limits = { ...LIMITS.anthropic, maxCount: await this.#maxPictures(messages, signal) };
    return fitted(req, limits, params);
  }

  // Anthropic's vision page, "Request limits": 100 pictures a request "for models with a 200k-token context window",
  // 600 for all others. The window is looked up only when the request holds more than 100; one that cannot be found
  // counts as 200k, since leaving a picture out costs less than a refused request. The lookup stops with the turn
  // (review fixes plan, fix 5).
  async #maxPictures(messages: Message[], signal?: AbortSignal): Promise<number> {
    const count = messages.reduce((n, m) => n + m.parts.filter((p) => p.type === "image").length, 0);
    if (count <= SMALL_WINDOW_PICTURES) return LIMITS.anthropic.maxCount!;
    const window = await this.contextWindow(signal);
    return window !== null && window > 200_000 ? LIMITS.anthropic.maxCount! : SMALL_WINDOW_PICTURES;
  }

  // The lookup's outcome is kept for the provider's life, a failed one (offline, or a proxy without /v1/models) as not
  // known, since the session asks before every request and the SDK's retries would wait each time (release 8a plan, Task
  // 12's review). One stopped by `signal` is not kept: it rejects, so the turn ends as cancelled.
  async contextWindow(signal?: AbortSignal): Promise<number | null> {
    if (this.#window === undefined) {
      try {
        this.#window = (await this.#client.models.retrieve(this.model, {}, { signal })).max_input_tokens;
      } catch (err) {
        if (signal?.aborted) throw err;
        this.#window = null;
      }
    }
    return this.#window;
  }
}
