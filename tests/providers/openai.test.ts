import OpenAI from "openai";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { Completions } from "openai/resources/chat/completions";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Session } from "../../src/core/session.js";
import { readTranscript, Transcript } from "../../src/core/transcript.js";
import type { Message, Picture, Prepared, Turn } from "../../src/core/types.js";
import { toAnthropic } from "../../src/providers/anthropic.js";
import { fromOpenAI, OpenAIProvider, PRESETS, toOpenAI } from "../../src/providers/openai.js";
import { LIMITS } from "../../src/providers/pictures.js";
import { Bus, collectErrors, FakeProvider, reply, tempContext, tempDir } from "../helpers.js";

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
