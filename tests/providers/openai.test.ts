import OpenAI from "openai";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { Completions } from "openai/resources/chat/completions";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { Budget, BudgetRefusal, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { limitsText } from "../../src/core/budgetText.js";
import { Session } from "../../src/core/session.js";
import { readTranscript, Transcript } from "../../src/core/transcript.js";
import { type CompletionRequest, type Message, type Picture, type Prepared, type Provider, sentAll, type Turn } from "../../src/core/types.js";
import { toAnthropic } from "../../src/providers/anthropic.js";
import { LocalServers } from "../../src/providers/localServers.js";
import * as L from "../../src/providers/localText.js";
import { fromOpenAI, OpenAIProvider, PRESETS, toOpenAI } from "../../src/providers/openai.js";
import { LIMITS } from "../../src/providers/pictures.js";
import { createProvider } from "../../src/providers/registry.js";
import { shownFile } from "../../src/settings.js";
import { defineTool } from "../../src/tools/tool.js";
import { Bus, callTool, collectErrors, FakeProvider, fileTempDir, marked, RETRY_LIMIT_MS, RETRY_PAUSE_MS, reply, tempContext, tempDir, warnUnmarked } from "../helpers.js";

function completion(message: Record<string, unknown>, finish_reason = "stop", usage?: Record<string, unknown>): ChatCompletion {
  return {
    id: "c1",
    object: "chat.completion",
    created: 0,
    model: "m",
    choices: [{ index: 0, finish_reason, logprobs: null, message: { role: "assistant", refusal: null, ...message } }],
    usage: usage ?? { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  } as unknown as ChatCompletion;
}

describe("toOpenAI", () => {
  it("puts the system prompt first and tool results right after the call", () => {
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "assistant", parts: [{ type: "text", text: "looking" }, { type: "tool_call", id: "c1", name: "read_file", input: { path: "a" } }] },
      { role: "user", parts: [{ type: "tool_result", callId: "c1", output: "nope", isError: true }, { type: "text", text: "and?" }] },
    ];
    expect(toOpenAI("sys", history, "openai")).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "looking", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "Error: nope" },
      { role: "user", content: "and?" },
    ]);
  });

  // The shape is `image_url` with the data inline (the openai package's ChatCompletionContentPartImage, 7.30.0).
  const png = { type: "image", id: 1, mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) } as const;
  const jpeg = { type: "image", id: 2, mediaType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]) } as const;
  const tool = { type: "tool_result", callId: "c1", output: "ok", isError: false } as const;
  const parts: Message["parts"] = [tool, { type: "text", text: "compare " }, png, { type: "text", text: " with " }, jpeg];
  const note = (id: number) => `[Image #${id} left out: fake:x refused pictures]`;

  it("sends a message with pictures as a list of parts in order, each picture's data inline after its label", () => {
    expect(toOpenAI("s", [{ role: "user", parts }], "openai")).toEqual([
      { role: "system", content: "s" },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      {
        role: "user",
        content: [
          { type: "text", text: "compare " },
          { type: "text", text: "[Image #1]" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
          { type: "text", text: " with " },
          { type: "text", text: "[Image #2]" },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/" } },
        ],
      },
    ]);
  });

  it("sends a note in a left-out picture's place as text with no label, and one string when no picture is left to send", () => {
    const one: Prepared = new Map<number, Picture | string>([
      [1, note(1)],
      [2, { mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
    ]);
    expect(toOpenAI("s", [{ role: "user", parts }], "openai", one)[2]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "compare " },
        { type: "text", text: note(1) },
        { type: "text", text: " with " },
        { type: "text", text: "[Image #2]" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
      ],
    });
    const both: Prepared = new Map([[1, note(1)], [2, note(2)]]);
    expect(toOpenAI("s", [{ role: "user", parts }], "openai", both)[2]).toEqual({ role: "user", content: `compare \n${note(1)}\n with \n${note(2)}` });
  });

  it("converts Anthropic turns too, ignoring their native content", () => {
    const history: Message[] = [{ role: "assistant", parts: [{ type: "text", text: "hi" }], native: { provider: "anthropic", content: [] } }];
    expect(toOpenAI("s", history, "openai")[1]).toEqual({ role: "assistant", content: "hi" });
  });

  it("leaves out assistant messages with neither text nor tool calls", () => {
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "assistant", parts: [] },
      { role: "user", parts: [{ type: "text", text: "again" }] },
    ];
    expect(toOpenAI("s", history, "openai")).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "hi" },
      { role: "user", content: "again" },
    ]);
  });
});

describe("fromOpenAI", () => {
  it("parses tool calls and splits out cached tokens", () => {
    const turn = fromOpenAI(
      completion(
        { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] },
        "tool_calls",
        { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } },
      ),
      "openai",
    );
    expect(turn.parts).toEqual([{ type: "tool_call", id: "c1", name: "read_file", input: { path: "a" } }]);
    expect(turn.usage).toEqual({ input: 60, output: 20, cacheRead: 40, cacheWrite: 0 });
    expect(turn.native).toBeUndefined();
  });

  // Release 12a plan, step 11: OpenRouter's reply carries its cost in usage.cost without being asked (the checks file,
  // section 3b, whose figures these are); it is the reply's reported cost, zero included. No other kind's is read.
  it("reads OpenRouter's usage.cost as the reply's reported cost, zero included, and no other kind's", () => {
    const usage = (cost?: number) => ({ prompt_tokens: 29, completion_tokens: 5, total_tokens: 34, ...(cost === undefined ? {} : { cost }) });
    expect(fromOpenAI(completion({ content: "hello" }, "stop", usage(0.0000054)), "openrouter").cost).toBe(0.0000054);
    expect(fromOpenAI(completion({ content: "hello" }, "stop", usage(0)), "openrouter").cost).toBe(0);
    expect(fromOpenAI(completion({ content: "hello" }, "stop", usage()), "openrouter").cost).toBeUndefined();
    expect(fromOpenAI(completion({ content: "hello" }, "stop", usage(0.0000054)), "openai").cost).toBeUndefined();
  });

  it("passes broken tool arguments on so the schema check rejects them", () => {
    const turn = fromOpenAI(completion({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "x", arguments: "{oops" } }] }), "openai");
    expect(turn.parts[0]).toMatchObject({ input: { invalid_json: "{oops" } });
  });

  it("passes on tool arguments that are JSON but not an object the same way", () => {
    for (const args of ["null", "[]", "3"]) {
      const turn = fromOpenAI(completion({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "x", arguments: args } }] }), "openai");
      expect(turn.parts[0]).toMatchObject({ input: { invalid_json: args } });
    }
  });

  it("drops text that is only whitespace, sent by some models next to tool calls", () => {
    const turn = fromOpenAI(completion({ content: "\n\n", tool_calls: [{ id: "c1", type: "function", function: { name: "x", arguments: "{}" } }] }, "tool_calls"), "ollama");
    expect(turn.parts).toEqual([{ type: "tool_call", id: "c1", name: "x", input: {} }]);
  });

  it("reports hitting the output limit and content filtering", () => {
    expect(fromOpenAI(completion({ content: "par" }, "length"), "openai").cutOff?.kind).toBe("max_tokens");
    expect(fromOpenAI(completion({ content: "" }, "content_filter"), "openai").cutOff?.kind).toBe("refusal");
  });

  it("reports a refusal given in message.refusal", () => {
    const turn = fromOpenAI(completion({ content: null, refusal: "I can't help with that." }), "openai");
    expect(turn.cutOff).toEqual({ kind: "refusal", detail: "I can't help with that." });
  });

  // Release 8e plan, step 10: the output limit is marked as a true one, for StopFailure's max_output_tokens; a refusal is
  // not.
  it("marks a reply that hit the output limit as a true output limit, and a filtered one not", () => {
    expect(fromOpenAI(completion({ content: "par" }, "length"), "openai").cutOff).toStrictEqual({ kind: "max_tokens", detail: "The response hit the output limit", limit: true });
    expect(fromOpenAI(completion({ content: "" }, "content_filter"), "openai").cutOff).toStrictEqual({ kind: "refusal", detail: "The provider's content filter stopped the response" });
  });
});

describe("after /lead to Anthropic", () => {
  // Anthropic rejects whitespace-only text blocks and tool input that is not an object, and the history
  // is append-only, so one such reply stored would fail every later Anthropic request.
  it("sends Anthropic a valid copy of an OpenAI-format tool-call turn", () => {
    const turn = fromOpenAI(completion({ content: " \n", tool_calls: [{ id: "call:1", type: "function", function: { name: "x", arguments: "null" } }] }, "tool_calls"), "kimi");
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "go" }] },
      { role: "assistant", parts: turn.parts, native: turn.native },
      { role: "user", parts: [{ type: "tool_result", callId: "call:1", output: "bad input", isError: true }] },
    ];
    expect(toAnthropic(history)).toEqual([
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "x", input: { invalid_json: "null" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "bad input", is_error: true }] },
    ]);
  });
});

describe("reasoning fields", () => {
  const call = { id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } };

  it("keeps Kimi's reasoning_content and replays it only to Kimi", () => {
    const turn = fromOpenAI(completion({ content: null, reasoning_content: "think first", tool_calls: [call] }, "tool_calls"), "kimi");
    expect(turn.native).toEqual({ provider: "kimi", content: { reasoning_content: "think first" } });

    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "assistant", parts: turn.parts, ...(turn.native ? { native: turn.native } : {}) },
      { role: "user", parts: [{ type: "tool_result", callId: "c1", output: "ok", isError: false }] },
    ];
    expect(toOpenAI("s", history, "kimi")[2]).toEqual({
      role: "assistant",
      content: null,
      reasoning_content: "think first",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
    });
    expect(toOpenAI("s", history, "openai")[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
    });
  });

  it("keeps OpenRouter's reasoning and reasoning_details and nothing else from the raw message", () => {
    const details = [{ type: "reasoning.encrypted", data: "abc" }];
    const turn = fromOpenAI(
      completion({ content: "hi", reasoning: "hmm", reasoning_details: details, annotations: [], audio: null }),
      "openrouter",
    );
    expect(turn.native).toEqual({ provider: "openrouter", content: { reasoning: "hmm", reasoning_details: details } });
  });
});

describe("OpenAIProvider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("rejects names every object inherits", () => {
    expect(() => new OpenAIProvider("constructor", "m")).toThrow('Unknown OpenAI-format provider "constructor"');
    expect(() => new OpenAIProvider("toString", "m")).toThrow('Unknown OpenAI-format provider "toString"');
  });

  it("has picture limits for every provider it can lead", () => {
    for (const kind of Object.keys(PRESETS)) expect(Object.hasOwn(LIMITS, kind), kind).toBe(true);
  });

  it("keeps a refused request's HTTP status on the session's error event", async () => {
    const body = { error: { message: "Invalid image", type: "invalid_request_error", param: null, code: null } };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } }));
    const bus = new Bus();
    const errors = collectErrors(bus);
    await new Session({ lead: new OpenAIProvider("ollama", "m"), tools: [], system: "s", ctx: await tempContext(), bus }).send("look");
    expect(errors).toEqual([expect.objectContaining({ kind: "provider", status: 400, message: expect.stringContaining("Invalid image") })]);
  });

  // Release 8a plan, choice 20, with the error Task 1 recorded from OpenRouter: "refused: status 400, type none, code 400
  // (BadRequestError): This endpoint's maximum context length is 1050000 tokens. ...", its message cut at 200 characters.
  it("knows OpenRouter's request too long for the window from the error complete() throws, and no other kind's or 400", async () => {
    const recorded =
      "This endpoint's maximum context length is 1050000 tokens. However, you requested about 1050018 tokens (1050018 of text input). " +
      "Please reduce the length of either one, or use the context-compression pl";
    // The SDK takes `fetch` when the provider is made, so each is made after its stand-in.
    const tooLong = async (kind: string, message: string) => {
      const body = JSON.stringify({ error: { message, code: 400 } });
      vi.stubGlobal("fetch", async () => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
      vi.stubEnv("OPENROUTER_API_KEY", "test-key");
      vi.stubEnv("OPENAI_API_KEY", "test-key");
      const p = new OpenAIProvider(kind, "m");
      return p.tooLong(await p.complete({ system: "s", messages: [], tools: [] }).catch((e: unknown) => e));
    };
    expect(await tooLong("openrouter", recorded)).toBe(true);
    expect(await tooLong("openrouter", "Invalid image")).toBe(false);
    expect(await tooLong("openai", recorded)).toBe(false);
  });

  it("reports a timeout as a timeout", async () => {
    vi.spyOn(Completions.prototype, "create").mockRejectedValue(new OpenAI.APIConnectionTimeoutError());
    const p = new OpenAIProvider("ollama", "m");
    await expect(p.complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("http://localhost:11434/v1 did not answer in time");
  });

  it("names the underlying reason a connection failed", async () => {
    // Node's fetch throws "fetch failed" and puts the real reason in its own cause.
    const fetchErr = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:11434") });
    vi.spyOn(Completions.prototype, "create").mockRejectedValue(new OpenAI.APIConnectionError({ cause: fetchErr }));
    const p = new OpenAIProvider("ollama", "m");
    await expect(p.complete({ system: "s", messages: [], tools: [] })).rejects.toThrow(
      "Could not reach http://localhost:11434/v1 (connect ECONNREFUSED 127.0.0.1:11434)",
    );
  });

  it("stops walking a chain of causes that loops back on itself", async () => {
    const a = new Error("connect ECONNREFUSED 127.0.0.1:11434");
    const b = new TypeError("fetch failed", { cause: a });
    a.cause = b;
    vi.spyOn(Completions.prototype, "create").mockRejectedValue(new OpenAI.APIConnectionError({ cause: b }));
    const p = new OpenAIProvider("ollama", "m");
    await expect(p.complete({ system: "s", messages: [], tools: [] })).rejects.toThrow("Could not reach http://localhost:11434/v1");
  }, 5_000);

  it("names the reason when it is wrapped in an AggregateError with no message", async () => {
    // What Node 24 throws on Windows for "localhost": one try per address, grouped, with an empty message.
    const tries = [new Error("connect ECONNREFUSED ::1:11434"), new Error("connect ECONNREFUSED 127.0.0.1:11434")];
    const fetchErr = new TypeError("fetch failed", { cause: new AggregateError(tries, "") });
    vi.spyOn(Completions.prototype, "create").mockRejectedValue(new OpenAI.APIConnectionError({ cause: fetchErr }));
    const p = new OpenAIProvider("ollama", "m");
    await expect(p.complete({ system: "s", messages: [], tools: [] })).rejects.toThrow(
      "Could not reach http://localhost:11434/v1 (connect ECONNREFUSED ::1:11434)",
    );
  });
});

// Release 12a plan, step 11: with a budget, each attempt the SDK makes for complete() goes through the request meter
// (src/providers/metered.ts), and an OpenRouter reply's reported cost is its charge. The global fetch is stubbed before
// each provider is made, as the SDK takes it then; no request leaves the machine.
describe("OpenAIProvider with a budget", () => {
  beforeEach(() => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    vi.stubEnv("OPENAI_API_KEY", "test-key");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const req = { system: "s", messages: [] as Message[], tools: [] };
  // The one reply the checks file's section 3b records: 29 prompt and 5 reply tokens, usage.cost 0.0000054 dollars.
  const recorded = { prompt_tokens: 29, completion_tokens: 5, total_tokens: 34 };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const replied = (usage: Record<string, unknown> = { ...recorded, cost: 0.0000054 }) => () => json(completion({ content: "hello" }, "stop", usage));
  // A retryable error status. The SDK waits as long as `retry-after-ms` says (node_modules/openai/client.js,
  // retryRequest), so 1 ms makes its retry come at once, as the Anthropic adapter's tests do.
  const overloaded = () => json({ error: { message: "Overloaded", code: 529 } }, 529, { "retry-after-ms": "1" });
  // A success status whose body is cut short: part of the JSON, then the connection drops.
  const cut = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"id":"c1","object":"chat.'));
          c.error(new TypeError("terminated"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const dropped = () => {
    throw new TypeError("fetch failed");
  };
  // Dollars in the budget's units, as a budget of its own counts them.
  const units = (usd: number) => {
    const b = new Budget({ limits: { requests: 1 } });
    b.settle({ usd });
    return b.snapshot().cost.used;
  };
  // Answers each request with the next of `replies`, and counts the requests sent.
  const stubFetch = (...replies: ((init?: RequestInit) => Response | Promise<Response>)[]) => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      const next = replies.shift();
      if (!next) throw new Error("no more replies in this test");
      return next(init);
    });
    return sent;
  };

  it("does not retry a retryable error status with one request allowed, and ends with the refusal", async () => {
    const sent = stubFetch(overloaded, replied());
    const budget = new Budget({ limits: { requests: 1 } });
    const err = await new OpenAIProvider("openrouter", "m", budget).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "requests", refused: "request" });
    expect(sent).toEqual(["POST /api/v1/chat/completions"]);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  it("makes the SDK's retry with three requests allowed, and counts two", async () => {
    const sent = stubFetch(overloaded, replied());
    const budget = new Budget({ limits: { requests: 3 } });
    await new OpenAIProvider("openrouter", "m", budget).complete(req);
    expect(sent).toHaveLength(2);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 2 }, unknown: 1, cost: { used: units(0.0000054) } });
  });

  it("does not retry a reply lost after the attempt was sent, in a run whose only limit is dollars", async () => {
    const sent = stubFetch(dropped, replied());
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const err = await new OpenAIProvider("openrouter", "m", budget).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "unknown", refused: "request" });
    expect(sent).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1 });
  });

  it("settles a reply whose body is cut short after a success status once, as unknown", async () => {
    const sent = stubFetch(cut);
    const budget = new Budget({ limits: { requests: 3 } });
    const err = await new OpenAIProvider("openrouter", "m", budget).complete(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BudgetRefusal);
    expect(sent).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1, cost: { used: 0 } });
  });

  it("settles an Ollama reply, error status, dropped connection and cancelled request each at $0, with no unknown", async () => {
    stubFetch(replied(recorded));
    const reply = new Budget({ limits: { requests: 1 } });
    await new OpenAIProvider("ollama", "m", reply).complete(req);
    expect(reply.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0, cost: { used: 0 } });

    stubFetch(() => json({ error: { message: "bad request" } }, 400));
    const status = new Budget({ limits: { requests: 1 } });
    await expect(new OpenAIProvider("ollama", "m", status).complete(req)).rejects.toThrow("bad request");
    expect(status.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0, cost: { used: 0 } });

    // The SDK retries a dropped connection after its own wait; with one request allowed, that retry is refused.
    stubFetch(dropped, replied(recorded));
    const lost = new Budget({ limits: { requests: 1 } });
    await expect(new OpenAIProvider("ollama", "m", lost).complete(req)).rejects.toBeInstanceOf(BudgetRefusal);
    expect(lost.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0, cost: { used: 0 } });

    const stop = new AbortController();
    stubFetch(
      (init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          stop.abort();
        }),
    );
    const cancelled = new Budget({ limits: { requests: 1 } });
    await expect(new OpenAIProvider("ollama", "m", cancelled).complete({ ...req, signal: stop.signal })).rejects.toThrow();
    expect(cancelled.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 0, cost: { used: 0 } });
  });

  it("counts an openai: reply, which has no price, as one unknown charge", async () => {
    stubFetch(replied(recorded));
    const budget = new Budget({ limits: { requests: 1 } });
    await new OpenAIProvider("openai", "m", budget).complete(req);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 1 }, unknown: 1, cost: { used: 0 } });
  });

  it("counts an OpenRouter reply's reported cost as its charge, a cost of zero as $0, and a reply with no cost as unknown", async () => {
    stubFetch(replied());
    const reported = new Budget({ limits: { requests: 1 } });
    await new OpenAIProvider("openrouter", "m", reported).complete(req);
    expect(units(0.0000054)).toBeGreaterThan(0);
    expect(reported.snapshot()).toMatchObject({ unknown: 0, cost: { used: units(0.0000054) } });

    stubFetch(replied({ ...recorded, cost: 0 }));
    const zero = new Budget({ limits: { requests: 1 } });
    await new OpenAIProvider("openrouter", "m", zero).complete(req);
    expect(zero.snapshot()).toMatchObject({ unknown: 0, cost: { used: 0 } });

    stubFetch(replied(recorded));
    const none = new Budget({ limits: { requests: 1 } });
    await new OpenAIProvider("openrouter", "m", none).complete(req);
    expect(none.snapshot()).toMatchObject({ unknown: 1, cost: { used: 0 } });
  });
});

// Release 9 plan, step 7 (Q16 (a); assumption 17): replies kept after a Summarize choice that no longer follow what they
// were made after go without their reasoning fields. A stand-in leads, so no request leaves the machine; the messages are
// what toOpenAI makes of what the session sends.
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
  const thought = (words: string): Turn => ({ ...reply(words), native: { provider: "kimi", content: { reasoning_content: `thinking about ${words}` } } });
  const replies = (messages: Message[]) => toOpenAI("s", messages, "kimi").filter((m) => m.role === "assistant");

  it("sends Kimi the replies kept after Summarize up to here without their reasoning_content", async () => {
    const lead = new FakeProvider("a", [thought("One."), thought("Two."), thought("Three."), reply("Summary."), reply("Next.")]);
    const session = await summarizing(lead);
    for (const words of ["one", "two", "three"]) await session.send(words);
    expect(replies(lead.seen[2]!)).toContainEqual({ role: "assistant", content: "Two.", reasoning_content: "thinking about Two." });
    expect(await session.summarize(2, "up to")).toEqual({ summary: "Summary." });
    await session.send("next");
    expect(replies(lead.seen.at(-1)!)).toEqual([
      { role: "assistant", content: "Two." },
      { role: "assistant", content: "Three." },
    ]);
  });
});

// Release 12a plan, step 25 (A19): what reaches an OpenAI-format provider of the model's limits. The requests are ones a session with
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

  afterEach(() => void vi.unstubAllGlobals());
  type Entry = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: unknown };
  // The body the adapter sends for `req`; a request the lead's pictures were refused by is refused by this one.
  async function body(req: Sent): Promise<{ messages: Entry[] }> {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify(completion({ content: "ok" })), { status: 200, headers: { "content-type": "application/json" } });
    });
    const provider = new OpenAIProvider("ollama", "m");
    await provider.complete({ ...req, ...(req.refusedBy !== undefined && { refusedBy: provider.id }) });
    return JSON.parse(bodies[0]!);
  }

  it("keeps each result its own entry and ends the user entry after them with the part's two lines, earlier entries unchanged", async () => {
    const { seen } = await round();
    const first = await body(seen[0]!);
    const second = await body(seen[1]!);
    expect(first.messages).toEqual([{ role: "system", content: "s" }, { role: "user", content: `hi\n${told(0)}` }]);
    expect(second.messages.slice(0, 2)).toEqual(first.messages);
    expect(second.messages.slice(3)).toEqual([{ role: "tool", tool_call_id: "c1", content: "ping" }, { role: "user", content: told(1) }]);
    expect(told(1).split("\n")).toHaveLength(2);
  });

  it("joins a prompt after a failed request to it as sentAll does, the earlier user entry the one changed", async () => {
    const { seen } = await afterFailure();
    const first = await body(seen[0]!);
    const second = await body(seen[1]!);
    expect(first.messages).toEqual([{ role: "system", content: "s" }, { role: "user", content: `one\n${told(0)}` }]);
    // Changed: the one user entry, its string now the new prompt and its part after the first's, in order.
    expect(second.messages).toEqual([{ role: "system", content: "s" }, { role: "user", content: `one\n${told(0)}\ntwo\n${told(1)}` }]);
  });

  it("keeps the part last and its text unchanged in the request sent again without the pictures", async () => {
    const { seen } = await refusedPicture();
    expect(seen[1]!.refusedBy).toBe("fake:a");
    const again = await body(seen[1]!);
    const user = again.messages.at(-1)!;
    expect(typeof user.content).toBe("string");
    expect((user.content as string).endsWith(`\n${told(0)}`)).toBe(true);
    expect(seen[0]!.messages[0]!.parts.at(-1)).toMatchObject({ text: told(0), from: "limits" });
  });

  it("sends exactly one part in the one message after a shortening inside a turn", async () => {
    const { seen } = await shortened();
    const after = await body(seen.at(-1)!);
    expect(after.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(occurrences(after)).toBe(1);
  });

  it("sends the same body for a conversation saved and read back as for the live one", async () => {
    const { live, read } = await savedAndRead();
    expect(occurrences(live)).toBe(2);
    expect(await body({ system: "s", messages: sentAll(read), tools: [] })).toEqual(await body({ system: "s", messages: sentAll(live), tools: [] }));
  });
});

// Release 12c plan, step 23: the llamacpp provider, and ollama through its setting (A13), with step 21's stand-ins
// (tests/standin/llama.mjs, tests/standin/ollama.mjs) on 127.0.0.1 at ports free at the time, started through step 22's
// server object, or a small server inside this process. Every process started here is ended by its recorded process id
// at the test's end, and the file fails if one is left (as tests/providers/localServers.test.ts does).
describe("the llamacpp provider, and ollama through its setting", () => {
  const LLAMA = { kind: "llamacpp", file: path.resolve("tests/standin/llama.mjs"), name: "TACHI_TEST_STANDIN_LLAMA" } as const;
  const OLLAMA = { kind: "ollama", file: path.resolve("tests/standin/ollama.mjs"), name: "TACHI_TEST_STANDIN_OLLAMA" } as const;
  // The stand-in's one listed model and its size (tests/standin/llama.mjs).
  const LISTED = "made-up-model.gguf";
  const N_CTX = 32768;
  const FILES = fileTempDir("tachi-server-");
  const recorded = new Set<number>();
  // Every pid file, with how many of its lines were read: each line once, so an ended id is never recorded again while
  // a later start given the same id still is (tests/providers/localServers.test.ts, answers.md item 72).
  const pidFiles = new Map<string, number>();
  const text = (file: string) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  const collect = () => {
    for (const [file, read] of pidFiles) {
      const lines = text(file).split("\n").slice(0, -1);
      for (const line of lines.slice(read)) for (const id of line.split(/\s+/).filter(Boolean)) recorded.add(Number(id));
      pidFiles.set(file, lines.length);
    }
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Kills every process in the pid files by its id, if its command line shows a stand-in or a stand-in's child in child
  // mode (tests/standin/llama.mjs, FOREVER) (answers.md items 73 and 75; any other is let go, never ended, only warned
  // of), and waits until each is gone, with the tests' retry (tests/helpers.ts), reading the files again after each
  // round. `ended` gives the ids it killed.
  async function ended() {
    const killed: number[] = [];
    collect();
    while (recorded.size) {
      const ids = [...recorded];
      const found = marked(ids.filter(alive), [path.resolve("tests/standin"), "SharedArrayBuffer"]);
      for (const pid of found.ours) process.kill(pid);
      killed.push(...found.ours);
      warnUnmarked(found.others);
      await vi.waitFor(() => expect(found.ours.filter(alive)).toEqual([]), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
      for (const pid of ids) recorded.delete(pid);
      collect();
    }
    return killed;
  }
  const endAll = async () => void (await ended());
  afterAll(async () => {
    expect(await ended()).toEqual([]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function freePort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  // A stand-in's place, ready from its start: a free port, its files in a folder of its own, its environment (only
  // PATH, SystemRoot and PATHEXT of the test's own plus its switches; answers.md item 31) and its start command. The
  // server object made from it has its address and command, is stopped at the test's end, and every stand-in is then
  // ended.
  async function standIn(k: typeof LLAMA | typeof OLLAMA) {
    const dir = mkdtempSync(path.join(FILES, "start-"));
    const files = { ready: path.join(dir, "ready"), pids: path.join(dir, "pids"), log: path.join(dir, "log") };
    writeFileSync(files.ready, "");
    pidFiles.set(files.pids, 0);
    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      PATH: path.dirname(process.execPath),
      PATHEXT: process.env.PATHEXT,
      [k.name]: "",
      [`${k.name}_READY`]: files.ready,
      [`${k.name}_PIDS`]: files.pids,
      [`${k.name}_LOG`]: files.log,
    };
    const program = `"${process.execPath}" "${k.file}" ${port}`;
    const setting = { address: `http://127.0.0.1:${port}`, command: process.platform === "win32" ? `& ${program}` : program };
    const lines: string[] = [];
    const servers = new LocalServers({ [k === LLAMA ? "llamaServer" : "ollamaServer"]: setting, grey: (l) => lines.push(l), env, cwd: dir });
    onTestFinished(async () => {
      servers.stop();
      await vi.waitFor(() => expect(servers.started).toEqual([]), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
      await endAll();
    });
    const starts = () => text(files.pids).split("\n").filter(Boolean).length;
    // The requests it was sent, but the server object's checks of /health and /.
    const asked = () =>
      text(files.log)
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method: string; path: string; body: string })
        .filter((r) => r.path !== "/health" && r.path !== "/");
    return { servers, lines, starts, asked, address: setting.address };
  }

  // A llama.cpp server in this process, ready, its model list answered by `models`; no command, so nothing is started.
  async function inProcess(models: (res: http.ServerResponse) => void) {
    const paths: string[] = [];
    const server = http.createServer((req, res) => {
      paths.push(req.url ?? "");
      res.setHeader("server", "llama.cpp");
      if (req.url === "/health") return void res.end('{"status":"ok"}');
      if (req.url === "/v1/models") return models(res);
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const servers = new LocalServers({ llamaServer: { address }, grey: () => {}, cwd: FILES });
    onTestFinished(() => servers.stop());
    return { servers, paths };
  }

  const req = { system: "s", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] as Message[], tools: [] };
  const said = (turn: Turn) => turn.parts.flatMap((p) => (p.type === "text" ? [p.text] : []));
  const modelOf = (r: { body: string }) => (JSON.parse(r.body) as { model: string }).model;

  it("starts a stopped llama.cpp server for a request and gets the reply, the model sent as written", async () => {
    const s = await standIn(LLAMA);
    const provider = createProvider("llamacpp:my-model", { servers: s.servers });
    expect(said(await provider.complete(req))).toEqual(["hello"]);
    expect([s.starts(), s.lines]).toEqual([1, [L.starting("llamacpp", s.address), L.ready("llamacpp")]]);
    expect(s.asked().map((r) => [r.method, r.path, modelOf(r)])).toEqual([["POST", "/v1/chat/completions", "my-model"]]);
    expect(provider.id).toBe("llamacpp:my-model");
  });

  // Codex review fix (answers.md item 95 (1)): a request the session has made ready already (madeReady, set right after
  // its own readiness step) is sent with no second readiness check, so a server that has gone since is not started
  // during that request: the request fails as one to a server not there, and only a next request may start it.
  it("starts nothing for a request the session made ready already, failing as nothing answers", async () => {
    const s = await standIn(LLAMA);
    const provider = createProvider("llamacpp:my-model", { servers: s.servers });
    await expect(provider.complete({ ...req, madeReady: true })).rejects.toThrow(`Could not reach ${s.address}/v1 (`);
    expect([s.starts(), s.lines]).toEqual([0, []]);
  });

  // Answers.md item 65 (Q23-2, Q23-3): the first listed id, read after the server is made ready, before every request;
  // the listing is not a request the budget counts, and each reply settles at $0 under the id as written.
  it("sends llamacpp alone the listed model name, read before every request, its id kept as written", async () => {
    const s = await standIn(LLAMA);
    const budget = new Budget({ limits: { cost: UNITS_PER_DOLLAR } });
    const provider = createProvider("llamacpp", { servers: s.servers, budget });
    expect(provider.id).toBe("llamacpp");
    await provider.complete(req);
    await provider.complete(req);
    const asked = s.asked();
    expect(asked.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/models", "POST /v1/chat/completions", "GET /v1/models", "POST /v1/chat/completions"]);
    expect([modelOf(asked[1]!), modelOf(asked[3]!)]).toEqual([LISTED, LISTED]);
    expect(s.starts()).toBe(1);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 2 }, unknown: 0, cost: { used: 0 } });
  });

  // QC answer 2 and answers.md item 65 (Q23-4): the size is read only through the server object's look, so asking never
  // starts a server; it is the meta.n_ctx of the entry whose id is the model's name, the first entry's for llamacpp
  // alone.
  it("gives the context size as unknown while the server is stopped, starting nothing, and the listed size after a request", async () => {
    const s = await standIn(LLAMA);
    const bare = createProvider("llamacpp", { servers: s.servers });
    const named = createProvider(`llamacpp:${LISTED}`, { servers: s.servers });
    const other = createProvider("llamacpp:another-model", { servers: s.servers });
    expect(await bare.contextWindow!()).toBeNull();
    expect(await named.contextWindow!()).toBeNull();
    expect(s.starts()).toBe(0);
    await bare.complete(req);
    expect([await bare.contextWindow!(), await named.contextWindow!(), await other.contextWindow!()]).toEqual([N_CTX, N_CTX, null]);
    expect(s.starts()).toBe(1);
  });

  // Answers.md items 65 and 66 (Q23-2): with no name to read, the request fails with the approved line, and nothing is
  // sent. A list with no model in it says so; the other reasons are the model list's own words
  // (src/providers/models.ts).
  it.each([
    ["an empty list", (res: http.ServerResponse) => res.end('{"object":"list","data":[]}'), "the server lists no model"],
    ["an error status", (res: http.ServerResponse) => ((res.statusCode = 500), res.end("{}")), "HTTP 500"],
    ["an answer that is not JSON", (res: http.ServerResponse) => res.end("<html>wifi</html>"), "the answer was not a model list"],
    ["a list with no ids", (res: http.ServerResponse) => res.end('{"data":[{"name":"x"}]}'), "the server lists no model"],
  ])("fails a request to llamacpp alone when the model list gives no name: %s", async (_, models, reason) => {
    const { servers, paths } = await inProcess(models);
    const provider = createProvider("llamacpp", { servers });
    await expect(provider.complete(req)).rejects.toThrow(new Error(L.noModelName(reason)));
    expect(L.noModelName(reason)).toBe(`llamacpp: could not read the name of the model the server is serving (${reason})`);
    expect(paths.filter((p) => p !== "/health")).toEqual(["/v1/models"]);
    expect(await provider.contextWindow!()).toBeNull();
  });

  it("sends ollama with no ollamaServer setting to today's address with no extra call, and gives it no get-ready step", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(JSON.stringify(completion({ content: "hello" })), { status: 200, headers: { "content-type": "application/json" } });
    });
    const servers = new LocalServers({ grey: () => {}, cwd: FILES });
    const provider = createProvider("ollama:qwen3:8b", { servers });
    expect(provider.ready).toBeUndefined();
    expect(said(await provider.complete(req))).toEqual(["hello"]);
    expect(sent).toEqual(["POST http://localhost:11434/v1/chat/completions"]);
  });

  it("sends ollama with an ollamaServer setting to the set address, starting the server there", async () => {
    const s = await standIn(OLLAMA);
    const provider = createProvider("ollama:made-up-model:latest", { servers: s.servers });
    expect(provider.ready).toBeTypeOf("function");
    expect(said(await provider.complete(req))).toEqual(["hello"]);
    expect([s.starts(), s.lines]).toEqual([1, [L.starting("ollama", s.address), L.ready("ollama")]]);
    expect(s.asked().map((r) => [r.method, r.path, modelOf(r)])).toEqual([["POST", "/v1/chat/completions", "made-up-model:latest"]]);
    expect(await provider.contextWindow!()).toBeNull();
  });

  it("gives llamacpp a get-ready step that starts the server, and refuses another server at the address (W122)", async () => {
    const s = await standIn(LLAMA);
    const provider = createProvider("llamacpp", { servers: s.servers });
    await provider.ready!(new AbortController().signal);
    expect([s.starts(), s.asked()]).toEqual([1, []]);
    const o = await standIn(OLLAMA);
    await o.servers.ready("ollama", new AbortController().signal);
    const wrong = new LocalServers({ llamaServer: { address: o.address }, grey: () => {}, cwd: FILES });
    onTestFinished(() => wrong.stop());
    await expect(createProvider("llamacpp", { servers: wrong }).complete(req)).rejects.toThrow(new Error(L.notThatServer("llamacpp", o.address, shownFile())));
    expect(o.asked()).toEqual([]);
  });
});
