import Anthropic from "@anthropic-ai/sdk";
import { type BetaMessage, Messages } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { Models } from "@anthropic-ai/sdk/resources/models";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Budget, BudgetRefusal, UNITS_PER_DOLLAR, usageUnits } from "../../src/core/budget.js";
import { limitsText } from "../../src/core/budgetText.js";
import { Session } from "../../src/core/session.js";
import { readTranscript, Transcript } from "../../src/core/transcript.js";
import { type CompletionRequest, type Message, type Picture, type Prepared, type Provider, sentAll, type Turn } from "../../src/core/types.js";
import { askLesson, LESSON_REQUEST } from "../../src/memory/lessons.js";
import { AnthropicProvider, fromAnthropic, toAnthropic } from "../../src/providers/anthropic.js";
import { PRICES } from "../../src/providers/pricing.js";
import { judge, judgeOf, SYSTEM } from "../../src/safety/judge.js";
import { draftAfterOffer } from "../../src/skills/draft.js";
import { askOffer, OFFER_REQUEST } from "../../src/skills/offer.js";
import { defineTool } from "../../src/tools/tool.js";
import { Bus, callTool, collectErrors, FakeProvider, reply, tempContext, tempDir } from "../helpers.js";

// Shaped like a real response; only the fields the adapter reads are filled in.
function message(fields: Partial<BetaMessage>): BetaMessage {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content: [],
    stop_reason: "end_turn",
    stop_details: null,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
    ...fields,
  } as unknown as BetaMessage;
}

describe("toAnthropic", () => {
  it("converts text, tool calls and tool results", () => {
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "assistant", parts: [{ type: "tool_call", id: "call:1", name: "read_file", input: { path: "a" } }] },
      { role: "user", parts: [{ type: "tool_result", callId: "call:1", output: "boom", isError: true }] },
    ];
    expect(toAnthropic(history)).toEqual([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "boom", is_error: true }] },
    ]);
  });

  // The shape is the base64 source on Anthropic's vision page (platform.claude.com/docs/en/build-with-claude/vision).
  const png = { type: "image", id: 1, mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) } as const;
  const jpeg = { type: "image", id: 2, mediaType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]) } as const;
  const tool = { type: "tool_result", callId: "c1", output: "ok", isError: false } as const;
  const parts: Message["parts"] = [tool, { type: "text", text: "compare " }, png, { type: "text", text: " with " }, jpeg];

  it("sends each picture as an image block with its data inline, in its place after its label", () => {
    expect(toAnthropic([{ role: "user", parts }])).toEqual([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: "ok", is_error: false },
          { type: "text", text: "compare " },
          { type: "text", text: "[Image #1]" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
          { type: "text", text: " with " },
          { type: "text", text: "[Image #2]" },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/" } },
        ],
      },
    ]);
  });

  it("sends each picture as the request prepared it, and a note in a left-out picture's place as text with no label", () => {
    const prepared: Prepared = new Map<number, string | { mediaType: "image/png"; data: Buffer }>([
      [1, "[Image #1 left out: the request was over Anthropic's 32 MB]"],
      [2, { mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
    ]);
    expect(toAnthropic([{ role: "user", parts: [png, jpeg] }], prepared)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "[Image #1 left out: the request was over Anthropic's 32 MB]" },
          { type: "text", text: "[Image #2]" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
        ],
      },
    ]);
  });

  it("replays Anthropic's own content unchanged, thinking blocks included", () => {
    const native = [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "hi" }];
    const history: Message[] = [{ role: "assistant", parts: [{ type: "text", text: "hi" }], native: { provider: "anthropic", content: native } }];
    expect(toAnthropic(history)[0]!.content).toBe(native);
  });

  it("leaves out an assistant message with nothing in it, which the API would reject", () => {
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "assistant", parts: [], native: { provider: "anthropic", content: [] } },
      { role: "assistant", parts: [] },
      // Only the fallback marker survived (the fallback model stopped before writing anything); the
      // API ignores the marker, so this message is empty too.
      { role: "assistant", parts: [], native: { provider: "anthropic", content: [{ type: "fallback", from: { model: "a" }, to: { model: "b" } }] } },
      { role: "user", parts: [{ type: "text", text: "again" }] },
    ];
    expect(toAnthropic(history).map((m) => m.role)).toEqual(["user", "user"]);
  });
});

describe("fromAnthropic", () => {
  it("keeps text and tool calls, and counts cached tokens apart", () => {
    const turn = fromAnthropic(
      message({
        content: [
          { type: "thinking", thinking: "", signature: "s" },
          { type: "text", text: "reading", citations: null },
          { type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a" } },
        ] as BetaMessage["content"],
        stop_reason: "tool_use",
      }),
    );
    expect(turn.parts).toEqual([
      { type: "text", text: "reading" },
      { type: "tool_call", id: "tu_1", name: "read_file", input: { path: "a" } },
    ]);
    expect(turn.usage).toEqual({ input: 100, output: 20, cacheRead: 50, cacheWrite: 10 });
    expect(turn.native?.provider).toBe("anthropic");
    expect(turn.cutOff).toBeUndefined();
  });

  it("records when Anthropic's fallback model answered", () => {
    const turn = fromAnthropic(
      message({
        model: "claude-opus-4-8",
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          iterations: [
            { type: "message", model: "claude-opus-5-5", input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
            { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
          ],
        } as unknown as BetaMessage["usage"],
        content: [
          { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal" } },
          { type: "text", text: "hi", citations: null },
        ] as unknown as BetaMessage["content"],
      }),
    );
    expect(turn.fallbacks).toEqual([{ from: "claude-opus-5-5", to: "claude-opus-4-8" }]);
    expect(turn.servedBy).toBe("anthropic:claude-opus-4-8");
    expect(turn.parts).toEqual([{ type: "text", text: "hi" }]);
    // Declined before any output: billed only in some refusal categories, which the entry does not name.
    expect(turn.declined).toEqual([{ provider: "anthropic:claude-opus-5-5", usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }, priceKnown: false }]);
  });

  it("counts a model that declined part way through its reply at that model's price", () => {
    const turn = fromAnthropic(
      message({
        model: "claude-opus-4-8",
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          iterations: [
            { type: "message", model: "claude-opus-5-5", input_tokens: 90, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, cache_creation: null },
            { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
          ],
        } as unknown as BetaMessage["usage"],
        content: [
          { type: "text", text: "let me", citations: null },
          { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal" } },
          { type: "text", text: "hi", citations: null },
        ] as unknown as BetaMessage["content"],
      }),
    );
    expect(turn.declined).toEqual([{ provider: "anthropic:claude-opus-5-5", usage: { input: 90, output: 30, cacheRead: 10, cacheWrite: 5 }, priceKnown: true }]);
    expect(turn.usage).toEqual({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }); // the answering attempt only
  });

  it("counts each model that declined, in order, even one the entry does not name", () => {
    const hop = (model: string | null, output: number) => ({ type: "message", model, input_tokens: 50, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null });
    const turn = fromAnthropic(
      message({
        model: "claude-opus-4-8",
        usage: {
          input_tokens: 50,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          iterations: [hop(null, 0), hop("claude-opus-5", 5), { ...hop("claude-opus-4-8", 5), type: "fallback_message" }],
        } as unknown as BetaMessage["usage"],
        content: [{ type: "text", text: "hi", citations: null }] as BetaMessage["content"],
      }),
    );
    const usage = (output: number) => ({ input: 50, output, cacheRead: 0, cacheWrite: 0 });
    expect(turn.declined).toEqual([
      { provider: "anthropic:unknown", usage: usage(0), priceKnown: false },
      { provider: "anthropic:claude-opus-5", usage: usage(5), priceKnown: true },
    ]);
  });

  it("names the fallback model on a sticky turn, which carries no fallback block", () => {
    const turn = fromAnthropic(
      message({
        model: "claude-opus-4-8",
        content: [{ type: "text", text: "hi", citations: null }] as BetaMessage["content"],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          iterations: [{ type: "fallback_message", model: "claude-opus-4-8", input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null }],
        } as unknown as BetaMessage["usage"],
      }),
    );
    expect(turn.servedBy).toBe("anthropic:claude-opus-4-8");
    expect(turn.fallbacks).toBeUndefined();
    expect(turn.declined).toBeUndefined(); // nothing declined on this turn
  });

  it("drops the declined model's unfinished tool calls and thinking, keeping its text", () => {
    const turn = fromAnthropic(
      message({
        model: "claude-opus-4-8",
        content: [
          { type: "thinking", thinking: "", signature: "s" },
          { type: "text", text: "let me look", citations: null },
          { type: "tool_use", id: "tu_1", name: "shell", input: { command: "rm" } },
          { type: "fallback", from: { model: "claude-opus-5-5" }, to: { model: "claude-opus-4-8" }, trigger: { type: "refusal" } },
          { type: "tool_use", id: "tu_2", name: "read_file", input: { path: "a" } },
        ] as unknown as BetaMessage["content"],
        stop_reason: "tool_use",
      }),
    );
    expect(turn.parts).toEqual([
      { type: "text", text: "let me look" },
      { type: "tool_call", id: "tu_2", name: "read_file", input: { path: "a" } },
    ]);
    expect((turn.native!.content as { type: string }[]).map((b) => b.type)).toEqual(["text", "fallback", "tool_use"]);
    expect(JSON.stringify(turn.native!.content)).not.toContain("tu_1");
  });

  it("reports refusals and hitting a limit", () => {
    const refused = fromAnthropic(message({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } as BetaMessage["stop_details"] }));
    expect(refused.cutOff).toEqual({ kind: "refusal", detail: "The model declined (category: cyber)" });
    expect(fromAnthropic(message({ stop_reason: "max_tokens" })).cutOff?.kind).toBe("max_tokens");
  });

  // Release 8a plan, choice 21: a reply cut off at the window is told apart from one that hit the output limit.
  it("marks a reply that filled the context window as cut off at the window", () => {
    const turn = fromAnthropic(message({ stop_reason: "model_context_window_exceeded" }));
    expect(turn.cutOff).toEqual({ kind: "window", detail: "The conversation filled the context window" });
  });

  // Release 8e plan, step 10: the output limit is marked as a true one, for StopFailure's max_output_tokens; the window
  // and a refusal are not.
  it("marks a reply that hit the output limit as a true output limit, and nothing else", () => {
    expect(fromAnthropic(message({ stop_reason: "max_tokens" })).cutOff).toStrictEqual({ kind: "max_tokens", detail: "The response hit the output limit", limit: true });
    expect(fromAnthropic(message({ stop_reason: "model_context_window_exceeded" })).cutOff).toStrictEqual({ kind: "window", detail: "The conversation filled the context window" });
    const refused = fromAnthropic(message({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } as BetaMessage["stop_details"] }));
    expect(refused.cutOff).toStrictEqual({ kind: "refusal", detail: "The model declined (category: cyber)" });
  });
});

describe("AnthropicProvider", () => {
  beforeEach(() => vi.stubEnv("ANTHROPIC_API_KEY", "test-key"));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("needs ANTHROPIC_API_KEY, and takes no other kind of sign-in", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "a-bearer-token");
    expect(() => new AnthropicProvider("claude-opus-5-5")).toThrow("Set ANTHROPIC_API_KEY to use anthropic");
  });

  // Read by the hooks' `effort` field at each event, so a live change is what they are sent (release 8b plan, Task 6; the
  // user's choice, 2026-11-09).
  it("tells the effort in force, the launch's and then a live change's", () => {
    const provider = new AnthropicProvider("claude-opus-5-5", "high");
    expect(provider.effort).toBe("high");
    provider.setEffort("low");
    expect(provider.effort).toBe("low");
    provider.setEffort(undefined);
    expect(provider.effort).toBeUndefined();
  });

  it("sends only the API key, even when a bearer token is set", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "a-bearer-token");
    const sent: Headers[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      sent.push(new Headers(init.headers));
      return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "stop here" } }), { status: 400, headers: { "content-type": "application/json" } });
    });
    await expect(new AnthropicProvider("claude-opus-5-5").complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("stop here");
    expect(sent[0]!.get("x-api-key")).toBe("test-key");
    expect(sent[0]!.has("authorization")).toBe(false);
  });

  it("keeps a refused request's HTTP status on the session's error event", async () => {
    const body = { type: "error", error: { type: "invalid_request_error", message: "Could not process image" } };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } }));
    const bus = new Bus();
    const errors = collectErrors(bus);
    await new Session({ lead: new AnthropicProvider("claude-opus-5-5"), tools: [], system: "s", ctx: await tempContext(), bus }).send("look");
    expect(errors).toEqual([expect.objectContaining({ kind: "provider", status: 400, message: expect.stringContaining("Could not process image") })]);
  });

  // Release 7 plan, Task 9: the judge's request has no tools, and the key is left out then, as openai.ts and chatgpt.ts do.
  it("leaves out tools when there are none, and sends them when there are", async () => {
    const stream = vi.spyOn(Messages.prototype, "stream").mockReturnValue({ finalMessage: async () => message({ content: [] }) } as never);
    const p = new AnthropicProvider("claude-opus-5-5");
    await p.complete({ system: "s", messages: [], tools: [] });
    await p.complete({ system: "s", messages: [], tools: [{ name: "echo", description: "Echo text back", inputSchema: { type: "object" } }] });
    expect(stream.mock.calls[0]![0]).not.toHaveProperty("tools");
    expect(stream.mock.calls[1]![0]).toHaveProperty("tools", [{ name: "echo", description: "Echo text back", input_schema: { type: "object" } }]);
  });

  // Release 12b plan, step 5 (design, section 6): the judge's request asks for no cache of the whole request, only one
  // mark after the instruction files; an ordinary request still asks for the whole request's.
  it("marks only the instruction files on a judge request, and still caches an ordinary one whole", async () => {
    const answer = message({ content: [{ type: "text", text: '{"allow": true}', citations: null }] });
    const stream = vi.spyOn(Messages.prototype, "stream").mockReturnValue({ finalMessage: async () => answer } as never);
    const p = new AnthropicProvider("claude-opus-5-5");
    const action = { kind: "shell", outside: false, summary: "run: npm test", command: "npm test" } as const;
    expect(await judge(p, { prompts: ["go"], calls: [], action, instructions: "" }, new AbortController().signal, new Bus())).toEqual({ allow: true });
    await p.complete({ system: "s", messages: [], tools: [] });
    expect(stream.mock.calls[0]![0]).not.toHaveProperty("cache_control");
    expect(stream.mock.calls[0]![0].messages[0]!.content).toMatchObject([{ cache_control: { type: "ephemeral" } }, { type: "text" }]);
    expect(stream.mock.calls[0]![0].messages[0]!.content[1]).not.toHaveProperty("cache_control");
    expect(stream.mock.calls[1]![0]).toHaveProperty("cache_control", { type: "ephemeral" });
  });

  it("names the underlying reason a connection failed", async () => {
    const fetchErr = new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.anthropic.com") });
    vi.spyOn(Messages.prototype, "stream").mockReturnValue({ finalMessage: () => Promise.reject(new Anthropic.APIConnectionError({ cause: fetchErr })) } as never);
    const p = new AnthropicProvider("claude-opus-5-5");
    await expect(p.complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("Could not reach https://api.anthropic.com (getaddrinfo ENOTFOUND api.anthropic.com)");
  });

  it("reports a timeout as a timeout", async () => {
    vi.spyOn(Messages.prototype, "stream").mockReturnValue({ finalMessage: () => Promise.reject(new Anthropic.APIConnectionTimeoutError()) } as never);
    const p = new AnthropicProvider("claude-opus-5-5");
    await expect(p.complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("https://api.anthropic.com did not answer in time");
  });

  // Release 8a plan, choice 20, with the error Task 1 recorded: "refused: status 400, type invalid_request_error, code none
  // (BadRequestError): prompt is too long: 1000050 tokens > 1000000 maximum".
  it("knows a request too long for the window from the error complete() throws, and no other 400", async () => {
    const refusal = (message: string, type: string, status: number) => async () =>
      new Response(JSON.stringify({ type: "error", error: { type, message } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    // The SDK takes `fetch` when the provider is made, so each is made after its stand-in.
    const tooLong = async (message: string, type = "invalid_request_error", status = 400) => {
      vi.stubGlobal("fetch", refusal(message, type, status));
      const p = new AnthropicProvider("claude-opus-5-5");
      return p.tooLong(await p.complete({ system: "s", messages: [], tools: [] }).catch((e: unknown) => e));
    };
    expect(await tooLong("prompt is too long: 1000050 tokens > 1000000 maximum")).toBe(true);
    expect(await tooLong("Could not process image")).toBe(false);
    expect(await tooLong("prompt is too long: 1000050 tokens > 1000000 maximum", "api_error")).toBe(false);
    // 413, as the SDK retries only 408, 409, 429 and 5xx, so the test does not wait.
    expect(await tooLong("prompt is too long: 1000050 tokens > 1000000 maximum", "invalid_request_error", 413)).toBe(false);
  });

  // Release 8a plan, choice 19: Task 1 found the count refuses `fallbacks` ("fallbacks: Extra inputs are not permitted").
  it("counts the request complete() sends, without max_tokens, betas and fallbacks, and sends no reply's lead", async () => {
    const stream = vi.spyOn(Messages.prototype, "stream").mockReturnValue({ finalMessage: async () => message({ content: [] }) } as never);
    const count = vi.spyOn(Messages.prototype, "countTokens").mockResolvedValue({ input_tokens: 428 } as never);
    const p = new AnthropicProvider("claude-opus-5-5", "high");
    const signal = new AbortController().signal;
    const req = {
      system: "be brief",
      messages: [
        { role: "user", parts: [{ type: "text", text: "hi" }] },
        { role: "assistant", parts: [{ type: "text", text: "hello" }], lead: "anthropic:claude-opus-5-5" },
        { role: "user", parts: [{ type: "text", text: "add 1 and 2" }] },
      ] satisfies Message[],
      tools: [{ name: "echo", description: "Echo text back", inputSchema: { type: "object" } }],
      signal,
    };
    expect(await p.countTokens(req)).toBe(428);
    await p.complete(req);
    const { max_tokens, betas, fallbacks, ...sent } = stream.mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect([max_tokens, betas, fallbacks]).toEqual([64_000, ["server-side-fallback-2026-07-01"], "default"]);
    expect(count.mock.calls[0]![0]).toEqual(sent);
    expect(sent).toMatchObject({ system: "be brief", tools: [{ name: "echo", description: "Echo text back", input_schema: { type: "object" } }] });
    expect(sent.messages).toEqual(toAnthropic(req.messages));
    expect(JSON.stringify(count.mock.calls[0]![0])).not.toContain("lead");
    expect(count.mock.calls[0]![1]?.signal).toBe(signal);
  });

  // Release 8a plan, Task 12's review: the session asks before every request, so a failure is not tried again each time.
  it("remembers a context-window lookup, a failed one as not known, and asks once", async () => {
    const retrieve = vi
      .spyOn(Models.prototype, "retrieve")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ max_input_tokens: 1_000 } as never);
    const offline = new AnthropicProvider("claude-opus-5-5");
    expect(await offline.contextWindow()).toBeNull();
    expect(await offline.contextWindow()).toBeNull();
    const online = new AnthropicProvider("claude-opus-5-5");
    expect(await online.contextWindow()).toBe(1_000);
    expect(await online.contextWindow()).toBe(1_000);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  // Review fixes plan, fix 5: the lookup for a request with over 100 pictures takes the turn's signal, so Esc stops it.
  it("stops the context-window lookup with the turn, keeping nothing", async () => {
    const retrieve = vi
      .spyOn(Models.prototype, "retrieve")
      .mockImplementationOnce(
        (_model, _params, options) =>
          new Promise((_, reject) => {
            // Waits for good without a signal, as a lookup that never answers would.
            options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
          }) as never,
      )
      .mockResolvedValue({ max_input_tokens: 1_000_000 } as never);
    vi.stubGlobal("fetch", async () => {
      throw new Error("no network in this test");
    });
    const pictures: Message["parts"] = Array.from({ length: 101 }, (_, i) => ({ type: "image", id: i + 1, mediaType: "image/png", data: Buffer.from([0x89, 0x50]) }));
    const provider = new AnthropicProvider("claude-opus-5-5");
    const turn = new AbortController();
    const asked = provider.complete({ system: "s", messages: [{ role: "user", parts: pictures }], tools: [], signal: turn.signal });
    await vi.waitFor(() => expect(retrieve).toHaveBeenCalledTimes(1));
    turn.abort();
    await expect(asked).rejects.toThrow("This operation was aborted");
    expect(retrieve.mock.calls[0]![2]?.signal).toBe(turn.signal);
    expect(await provider.contextWindow()).toBe(1_000_000);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });
});

// Release 12a plan, step 10: with a budget, each attempt the SDK makes for complete() goes through the request meter
// (src/providers/metered.ts), and the model lookup and the token count stay outside it. The global fetch is stubbed
// before each provider is made, as the SDK takes it then; no request leaves the machine.
describe("AnthropicProvider with a budget", () => {
  beforeEach(() => vi.stubEnv("ANTHROPIC_API_KEY", "test-key"));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const req = { system: "s", messages: [] as Message[], tools: [] };
  const used = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 };
  type Used = typeof used;
  // A usage at a listed model's rates, in the budget's units.
  const units = (model: string, u: Used = used) =>
    usageUnits(PRICES[`anthropic:${model}`]!, { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens })!;
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  // A retryable error status (529, overloaded). The SDK waits as long as `retry-after-ms` says when it is above zero
  // (node_modules/@anthropic-ai/sdk/client.js, retryRequest), so 1 ms, the least it takes, makes its retry come at once.
  const overloaded = () => json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529, { "retry-after-ms": "1" });
  // A streamed reply as server-sent events: the whole message in message_start, then message_stop. `cut` ends the body
  // before message_stop; `error` sends an error event in its place, as a stream that fails after it began does.
  const streamed = (fields: Partial<BetaMessage> = {}, end: "stop" | "cut" | "error" = "stop") => {
    const events: [string, unknown][] = [["message_start", { type: "message_start", message: message({ usage: used, ...fields } as Partial<BetaMessage>) }]];
    if (end === "stop") events.push(["message_stop", { type: "message_stop" }]);
    if (end === "error") events.push(["error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]);
    const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  // Answers each request with the next of `replies`, and records each one's method and path.
  const stubFetch = (...replies: (() => Response)[]) => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      const next = replies.shift();
      if (!next) throw new Error("no more replies in this test");
      return next();
    });
    return sent;
  };
  const fallback = (model: string, iterations: object[]) =>
    ({ model, usage: { ...used, iterations: [...iterations, { type: "fallback_message", model, ...used, cache_creation: null }] } }) as unknown as Partial<BetaMessage>;

  it("does not retry a retryable error status with one request allowed, and ends with the refusal", async () => {
    const sent = stubFetch(overloaded, () => streamed());
    const budget = new Budget({ limits: { requests: 1 } });
    const err = await new AnthropicProvider("claude-opus-5-5", undefined, budget).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "requests", refused: "request" });
    expect(sent).toEqual(["POST /v1/messages"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  it("makes the SDK's retry with three requests allowed, and counts two", async () => {
    const sent = stubFetch(overloaded, () => streamed());
    const budget = new Budget({ limits: { requests: 3 } });
    await new AnthropicProvider("claude-opus-5-5", undefined, budget).complete(req);
    expect(sent).toEqual(["POST /v1/messages", "POST /v1/messages"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 2 }, unknown: 1, cost: { used: units("claude-opus-5-5") } });
  });

  it("settles a full streamed reply's usage as confirmed dollars", async () => {
    stubFetch(() => streamed());
    const budget = new Budget({ limits: { requests: 1 } });
    await new AnthropicProvider("claude-opus-5-5", undefined, budget).complete(req);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0, cost: { used: units("claude-opus-5-5") } });
  });

  it("prices a reply Anthropic's fallback served at the serving model's rates, and one served by a model not in the list as unknown", async () => {
    expect(units("claude-sonnet-5-5")).not.toBe(units("claude-opus-5-5"));
    stubFetch(() => streamed(fallback("claude-sonnet-5-5", [])));
    const listed = new Budget({ limits: { requests: 1 } });
    await new AnthropicProvider("claude-opus-5-5", undefined, listed).complete(req);
    expect(listed.snapshot()).toMatchObject({ unknown: 0, cost: { used: units("claude-sonnet-5-5") } });

    stubFetch(() => streamed(fallback("claude-not-in-the-list", [])));
    const unlisted = new Budget({ limits: { requests: 1 } });
    await new AnthropicProvider("claude-opus-5-5", undefined, unlisted).complete(req);
    expect(unlisted.snapshot()).toMatchObject({ unknown: 1, cost: { used: 0 } });
  });

  it("prices a declined fallback attempt with output at its own model's rates, and one with none as unknown", async () => {
    const declined = { input_tokens: 90, output_tokens: 30, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 };
    const hop = (output_tokens: number) => ({ type: "message", model: "claude-opus-5-5", ...declined, output_tokens, cache_creation: null });
    stubFetch(() => streamed(fallback("claude-sonnet-5-5", [hop(30)])));
    const withOutput = new Budget({ limits: { requests: 1 } });
    await new AnthropicProvider("claude-opus-5-5", undefined, withOutput).complete(req);
    expect(withOutput.snapshot()).toMatchObject({ unknown: 0, cost: { used: units("claude-opus-5-5", declined) + units("claude-sonnet-5-5") } });

    stubFetch(() => streamed(fallback("claude-sonnet-5-5", [hop(0)])));
    const without = new Budget({ limits: { requests: 1 } });
    await new AnthropicProvider("claude-opus-5-5", undefined, without).complete(req);
    expect(without.snapshot()).toMatchObject({ unknown: 1, cost: { used: units("claude-sonnet-5-5") } });
  });

  it.each(["error", "cut"] as const)("settles a stream that began with a success status and then ended by %s once, as unknown", async (end) => {
    const sent = stubFetch(() => streamed({}, end));
    const budget = new Budget({ limits: { requests: 3 } });
    const err = await new AnthropicProvider("claude-opus-5-5", undefined, budget).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BudgetRefusal);
    expect(sent).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1, cost: { used: 0 } });
  });

  it("counts no request for a token count", async () => {
    const sent = stubFetch(() => json({ input_tokens: 7 }));
    const budget = new Budget({ limits: { requests: 1 } });
    expect(await new AnthropicProvider("claude-opus-5-5", undefined, budget).countTokens(req)).toBe(7);
    expect(sent).toEqual(["POST /v1/messages/count_tokens"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 0 }, unknown: 0 });
  });

  it("does not retry a reply lost after the attempt was sent, in a run whose only limit is dollars", async () => {
    const sent = stubFetch(() => {
      throw new TypeError("fetch failed");
    }, () => streamed());
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const err = await new AnthropicProvider("claude-opus-5-5", undefined, budget).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "unknown", refused: "request" });
    expect(sent).toEqual(["POST /v1/messages"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  // Step 9's review (answers.md item 30 (1)): a request with over 100 pictures looks up the model's window first; that
  // lookup is not a model request, so with one request allowed the reply is still asked for and settled from its usage.
  it("counts no request for the window lookup of a request with over 100 pictures", async () => {
    const sent = stubFetch(() => json({ type: "model", id: "claude-opus-5-5", max_input_tokens: 1_000_000 }), () => streamed());
    const budget = new Budget({ limits: { requests: 1 } });
    const pictures: Message["parts"] = Array.from({ length: 101 }, (_, i) => ({ type: "image", id: i + 1, mediaType: "image/png", data: Buffer.from([0x89, 0x50]) }));
    await new AnthropicProvider("claude-opus-5-5", undefined, budget).complete({ ...req, messages: [{ role: "user", parts: pictures }] });
    expect(sent).toEqual(["GET /v1/models/claude-opus-5-5", "POST /v1/messages"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0, cost: { used: units("claude-opus-5-5") } });
  });
});

// Release 9 plan, step 7 (Q16 (a); assumption 17): replies kept after a Summarize choice that no longer follow what they
// were made after go to Anthropic without their thinking. A stand-in leads, so no request leaves the machine; the payload
// is what toAnthropic makes of what the session sends.
describe("after a Summarize choice", () => {
  // A saved session whose file reads back as a resume reads it, for the session's Summarize choices.
  async function summarizing(lead: FakeProvider) {
    const dir = tempDir("tachi-summarize-");
    const t = new Transcript(path.join(dir, "s.jsonl"), path.join(dir, "s", "pictures"), { inherits: true });
    t.write({ t: "start", v: 1, id: "s", project: dir, lead: lead.id, version: "0.9.0", print: false, system: "s", tools: [] });
    const reread = (tt: Transcript) => {
      const r = readTranscript(tt.file, tt.pictures);
      if ("problem" in r) return { reason: r.problem };
      return { id: "s", messages: r.withTools(r.tools, r.system).messages, system: r.system, transcript: tt, prompts: r.prompts,
        numbers: r.numbers, calls: r.calls, nextPicture: r.nextPicture, nextTask: r.nextTask, tools: r.tools, told: r.told };
    };
    return new Session({ lead, tools: [], system: "s", ctx: await tempContext(), bus: new Bus(), transcript: t,
      rewinding: { rewindPrompt: () => undefined, reread } });
  }
  const thought = (text: string): Turn => ({
    ...reply(text),
    native: { provider: "anthropic", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text }] },
  });
  const blocks = (messages: Message[]) => toAnthropic(messages).flatMap((m) => (typeof m.content === "string" ? [] : m.content.map((b) => b.type)));
  const replies = (messages: Message[]) => toAnthropic(messages).flatMap((m) => (m.role === "assistant" ? [m.content] : []));

  it("sends the replies kept after Summarize up to here without their thinking", async () => {
    const lead = new FakeProvider("a", [thought("One."), thought("Two."), thought("Three."), reply("Summary."), reply("Next.")]);
    const session = await summarizing(lead);
    for (const words of ["one", "two", "three"]) await session.send(words);
    expect(blocks(lead.seen[2]!)).toContain("thinking"); // sent with it until then
    expect(await session.summarize(2, "up to")).toEqual({ summary: "Summary." });
    await session.send("next");
    expect(blocks(lead.seen.at(-1)!)).not.toContain("thinking");
    expect(replies(lead.seen.at(-1)!)).toEqual([[{ type: "text", text: "Two." }], [{ type: "text", text: "Three." }]]);
  });

  it("sends the replies of the part rebuilt after Summarize from here, split through an earlier /compact, without their thinking", async () => {
    const turns = [thought("One."), thought("Two."), thought("Three."), reply("Compacted."), thought("Four."), reply("Summary."), reply("Next.")];
    const lead = new FakeProvider("a", turns);
    const session = await summarizing(lead);
    for (const words of ["one", "two", "three"]) await session.send(words);
    expect(blocks(lead.seen[2]!)).toContain("thinking");
    expect(await session.compact("")).toBeUndefined();
    await session.send("four");
    expect(await session.summarize(2, "from")).toEqual({ summary: "Summary." });
    await session.send("next");
    expect(blocks(lead.seen.at(-1)!)).not.toContain("thinking");
    expect(replies(lead.seen.at(-1)!)).toEqual([[{ type: "text", text: "One." }]]);
  });
});

// Release 12a plan, step 25 (A19): what reaches Anthropic of the model's limits. The requests are ones a session with
// limits set built, recorded by a stand-in lead that counts each request with the budget (so each part's figures
// differ), then sent through the real adapter, made after the stand-in for the network is in place, each body kept as
// the bytes sent. None of these tests claims a cache hit.
describe("the model's limits in the request body (release 12a plan, step 25)", () => {
  class TooLong extends Error {
    status = 400;
  }
  class Refused extends Error {
    status = 400;
  }
  type Sent = Omit<CompletionRequest, "signal" | "shrunk" | "leftOut">;
  class Recorder implements Provider {
    readonly id = "fake:a";
    readonly seen: Sent[] = [];
    constructor(private readonly turns: (Turn | Error)[], private readonly budget: Budget) {}
    async complete(req: CompletionRequest): Promise<Turn> {
      this.budget.takeRequest();
      const { signal: _signal, shrunk: _shrunk, leftOut: _leftOut, ...rest } = req;
      this.seen.push(structuredClone(rest));
      const next = this.turns.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }
    tooLong(err: unknown): boolean {
      return err instanceof TooLong;
    }
  }
  const echo = defineTool("echo", "Echo text back", z.object({ text: z.string() }), async ({ text }) => text);
  // The requests a session with a request limit of 99 sent its lead while `go` ran, and the session.
  async function recorded(turns: (Turn | Error)[], go: (s: Session) => Promise<unknown>, transcript?: Transcript) {
    const budget = new Budget({ limits: { requests: 99 } });
    const lead = new Recorder(turns, budget);
    const session = new Session({
      lead, tools: [echo], system: "s", ctx: await tempContext(), bus: new Bus(), budget, ask: async () => true, ...(transcript && { transcript }),
    });
    await go(session);
    return { seen: lead.seen, session };
  }
  // The part's text with `used` of the 99 requests used, as budgetText words it.
  const told = (used: number) =>
    limitsText({ time: { used: 0, max: undefined }, requests: { used, max: 99 }, cost: { used: 0, max: undefined }, unknown: 0, blocked: undefined }, "working")!;
  const W55 = "Tachikoma's note, not the user's words.";
  const occurrences = (body: unknown) => JSON.stringify(body).split(W55).length - 1;
  const round = () => recorded([callTool("c1", "echo", { text: "ping" }), reply("done")], (s) => s.send("hi"));
  // A prompt after a request that failed: the failed prompt's message stays, so the next request has two user
  // messages in a row, which sentAll joins.
  const afterFailure = () =>
    recorded([new Error("the network went away"), reply("ok")], async (s) => {
      await s.send("one");
      await s.send("two");
    });
  // A picture the lead refuses with a 400; the session's question is answered yes, so it asks again without it.
  const picture = { type: "image", id: 1, mediaType: "image/png", data: Buffer.from("png") } as const;
  const refusedPicture = () => recorded([new Refused("Could not process image"), reply("ok")], (s) => s.send([{ type: "text", text: "see " }, picture]));
  // A session's file, its start line written; a session only shortens what it saves.
  function saved() {
    const dir = tempDir("tachi-limits-");
    const t = new Transcript(path.join(dir, "s.jsonl"), path.join(dir, "s", "pictures"), { inherits: true });
    t.write({ t: "start", v: 1, id: "s", project: dir, lead: "fake:a", version: "0.12.0", print: false, system: "s", tools: [echo.spec] });
    return t;
  }
  // A shortening inside the second turn, after its round of calls.
  const shortened = () =>
    recorded([reply("noted"), callTool("c1", "echo", { text: "ping" }), new TooLong("prompt is too long"), reply("S."), reply("done")], async (s) => {
      await s.send("first");
      await s.send("do it");
    }, saved());
  // A session saved to its file and read back.
  async function savedAndRead() {
    const t = saved();
    const { session } = await recorded([callTool("c1", "echo", { text: "ping" }), reply("done")], (s) => s.send("hi"), t);
    const r = readTranscript(t.file, t.pictures);
    if ("problem" in r) throw new Error(r.problem);
    return { live: session.messages, read: r.messages };
  }

  beforeEach(() => vi.stubEnv("ANTHROPIC_API_KEY", "test-key"));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  // The body the adapter sends for `req`; a request the lead's pictures were refused by is refused by this one.
  async function body(req: Sent): Promise<{ messages: { role: string; content: { type: string; text?: string }[] }[] }> {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      bodies.push(String(init?.body));
      const start = { type: "message_start", message: message({ content: [{ type: "text", text: "ok", citations: null }] } as Partial<BetaMessage>) };
      const events = [["message_start", start], ["message_stop", { type: "message_stop" }]];
      const text = events.map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`).join("");
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const provider = new AnthropicProvider("claude-opus-5-5");
    await provider.complete({ ...req, ...(req.refusedBy !== undefined && { refusedBy: provider.id }) });
    return JSON.parse(bodies[0]!);
  }
  const block = (text: string) => ({ type: "text", text });

  it("sends the part as a text block of its own, last in its message, the earlier messages unchanged after a tool round", async () => {
    const { seen } = await round();
    const first = await body(seen[0]!);
    const second = await body(seen[1]!);
    expect(first.messages).toEqual([{ role: "user", content: [block("hi"), block(told(0))] }]);
    expect(second.messages.slice(0, 1)).toEqual(first.messages);
    const results = second.messages[2]!;
    expect([results.role, results.content.map((b) => b.type), results.content.at(-1)]).toEqual(["user", ["tool_result", "text"], block(told(1))]);
  });

  it("joins a prompt after a failed request to it as sentAll does, the earlier user message the one entry changed", async () => {
    const { seen } = await afterFailure();
    const first = await body(seen[0]!);
    const second = await body(seen[1]!);
    expect(first.messages).toEqual([{ role: "user", content: [block("one"), block(told(0))] }]);
    // Changed: the one user message grew by the new prompt and its part, both parts there in order.
    expect(second.messages).toEqual([{ role: "user", content: [block("one"), block(told(0)), block("two"), block(told(1))] }]);
  });

  it("keeps the part last and its text unchanged in the request sent again without the pictures", async () => {
    const { seen } = await refusedPicture();
    expect(seen[1]!.refusedBy).toBe("fake:a");
    const again = await body(seen[1]!);
    const content = again.messages[0]!.content;
    expect(content.map((b) => b.type)).toEqual(["text", "text", "text"]);
    expect(content.at(-1)).toEqual(block(told(0)));
    expect(seen[0]!.messages[0]!.parts.at(-1)).toMatchObject({ text: told(0), from: "limits" });
  });

  it("sends exactly one part in the one message after a shortening inside a turn", async () => {
    const { seen } = await shortened();
    const after = await body(seen.at(-1)!);
    expect(after.messages).toHaveLength(1);
    expect(occurrences(after)).toBe(1);
    expect(after.messages[0]!.content.at(-1)!.text!.startsWith(W55)).toBe(true);
  });

  it("sends the same body for a conversation saved and read back as for the live one", async () => {
    const { live, read } = await savedAndRead();
    expect(occurrences(live)).toBe(2);
    expect(await body({ system: "s", messages: sentAll(read), tools: [] })).toEqual(await body({ system: "s", messages: sentAll(live), tools: [] }));
  });
});

// Release 12b plan, step 5 (design, section 6): the judge's request as the Anthropic adapter sends it, compared on the
// body's own bytes. The global fetch is stubbed before each provider is made, as the SDK takes it then; no request
// leaves the machine.
describe("the judge's request body (release 12b plan, step 5)", () => {
  const MARK = '"cache_control"';
  const marks = (raw: string) => raw.split(MARK).length - 1;
  const action = { kind: "shell", outside: false, summary: "run: npm test", command: "npm test" } as const;
  const instructions = '<file path="/made/up/project/AGENTS.md">\nrun the tests first\n</file>';
  // Each request body as sent, raw; every reply is the judge's yes.
  function bodies(): string[] {
    const raw: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      raw.push(String(init?.body));
      const start = { type: "message_start", message: message({ content: [{ type: "text", text: '{"allow": true}', citations: null }] } as Partial<BetaMessage>) };
      const events = [["message_start", start], ["message_stop", { type: "message_stop" }]];
      const text = events.map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`).join("");
      return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    return raw;
  }
  type Body = { cache_control?: unknown; system: string; messages: { role: string; content: { type: string; text: string; cache_control?: unknown }[] }[] };

  beforeEach(() => vi.stubEnv("ANTHROPIC_API_KEY", "test-key"));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("has exactly one cache mark, after the instruction files, and none on the whole request", async () => {
    const raw = bodies();
    const p = new AnthropicProvider("claude-opus-5-5");
    for (const text of [instructions, ""]) {
      expect(await judge(p, { prompts: ["go"], calls: [], action, instructions: text }, new AbortController().signal, new Bus())).toEqual({ allow: true });
    }
    for (const [i, text] of [instructions, ""].entries()) {
      expect(marks(raw[i]!)).toBe(1);
      const sent = JSON.parse(raw[i]!) as Body;
      expect(sent.cache_control).toBeUndefined();
      expect(sent.system).toBe(SYSTEM);
      const [first, rest, ...more] = sent.messages[0]!.content;
      expect([sent.messages.length, more]).toEqual([1, []]);
      expect(first).toEqual({ type: "text", text: `The instruction files' text, as read at launch, as a JSON string:\n${JSON.stringify(text)}`, cache_control: { type: "ephemeral" } });
      expect(rest).toEqual({ type: "text", text: expect.stringMatching(/^The user's own messages, in order, each a JSON string:\n[\s\S]*\nThe action to judge, as JSON:\n.*$/) });
    }
  });

  it("sends the same bytes up to the mark on the next check, with more calls and a subagent's calls added", async () => {
    const raw = bodies();
    const p = new AnthropicProvider("claude-opus-5-5");
    const lead = { prompts: ["make the tests pass"], calls: [{ name: "read_file", input: { path: "src/app.ts" } }] as { name: string; input: unknown }[], lead: p };
    const judging = judgeOf(undefined, () => lead, instructions, new Bus());
    await judging(action, new AbortController().signal);
    lead.calls = [...lead.calls, { name: "delegate", input: { prompt: "fix the tests", write: true } }];
    const own = { calls: () => [{ name: "shell", input: { command: "npm test" } }], bus: new Bus() };
    await judging({ ...action, summary: "run: npm test -- --run", command: "npm test -- --run" }, new AbortController().signal, own);
    expect(raw).toHaveLength(2);
    expect(raw.map(marks)).toEqual([1, 1]);
    const before = raw.map((r) => r.slice(0, r.indexOf(MARK)));
    expect(before[1]).toBe(before[0]);
    expect(before[0]).toContain(JSON.stringify(SYSTEM));
    expect(before[0]).toContain(JSON.stringify(`The instruction files' text, as read at launch, as a JSON string:\n${JSON.stringify(instructions)}`).slice(0, -1));
    // After the mark they differ: the calls, the subagent's last, and the action.
    expect(raw[1]).not.toBe(raw[0]);
    const calls = (r: string) => JSON.parse((JSON.parse(r) as Body).messages[0]!.content[1]!.text.split("\n")[4]!) as { name: string }[];
    expect(calls(raw[1]!).map((c) => c.name)).toEqual(["read_file", "delegate", "shell"]);
  });

  // The other requests sent with `cache: false` (the lesson question, the skill offer, the skill draft) are sent as before
  // this step: no cache mark anywhere, each message one text block of its own.
  it("leaves the other cache: false requests' bodies unchanged, with no cache mark", async () => {
    const raw = bodies();
    const p = new AnthropicProvider("claude-opus-5-5");
    const signal = new AbortController().signal;
    await askLesson(p, "the lesson's text", signal, new Bus());
    await askOffer(p, "the offer's text", signal, new Bus());
    const kept = { failed: { name: "shell", input: { command: "npm tset" } }, error: "not found", lessons: [] };
    const drafting = { lead: p, skillLessons: async () => [] } as unknown as Parameters<typeof draftAfterOffer>[0];
    await draftAfterOffer(drafting, { reason: "a typo", kept, live: () => true }, new Bus(), signal);
    expect(raw).toHaveLength(3);
    for (const r of raw) {
      expect(marks(r)).toBe(0);
      const sent = JSON.parse(r) as Body;
      expect(sent.messages).toHaveLength(1);
      expect(sent.messages[0]!.content.map((b) => Object.keys(b))).toEqual([["type", "text"]]);
    }
    expect([(JSON.parse(raw[0]!) as Body).system, (JSON.parse(raw[1]!) as Body).system]).toEqual([LESSON_REQUEST, OFFER_REQUEST]);
  });
});
