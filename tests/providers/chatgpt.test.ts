import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import type { ChatGPTAuth } from "../../src/auth/access.js";
import { Budget, BudgetRefusal } from "../../src/core/budget.js";
import { limitsText } from "../../src/core/budgetText.js";
import { Session } from "../../src/core/session.js";
import { readTranscript, Transcript } from "../../src/core/transcript.js";
import { type CompletionRequest, type Message, type Picture, type Prepared, type Provider, ProviderError, sentAll, type ToolSpec, type Turn } from "../../src/core/types.js";
import { ChatGPTProvider, fromStream, toolsFor, toResponses, USAGE_LIMIT } from "../../src/providers/chatgpt.js";
import { defineTool } from "../../src/tools/tool.js";
import { Bus, callTool, collectErrors, FakeProvider, reply, tempContext, tempDir, twoFrameGif } from "../helpers.js";

const tools: ToolSpec[] = [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }];
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 120 };
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", namespace: "tachikoma", arguments: '{"path":"a.txt"}', status: "completed" };
const text = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] };

const done = (item: unknown) => ({ type: "response.output_item.done", item }) as unknown as ResponseStreamEvent;
const completed = { type: "response.completed", response: { usage } } as unknown as ResponseStreamEvent;
async function* events(...list: ResponseStreamEvent[]) {
  yield* list;
}

describe("toResponses", () => {
  it("converts the conversation, tool calls and results included", () => {
    const history: Message[] = [
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      { role: "assistant", parts: [{ type: "text", text: "looking" }, { type: "tool_call", id: "toolu_1", name: "read_file", input: { path: "a" } }], native: { provider: "anthropic", content: [] } },
      { role: "user", parts: [{ type: "tool_result", callId: "toolu_1", output: "nope", isError: true }] },
    ];
    expect(toResponses(history)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "looking" },
      { type: "function_call", call_id: "toolu_1", name: "read_file", namespace: "tachikoma", arguments: '{"path":"a"}' },
      { type: "function_call_output", call_id: "toolu_1", output: "Error: nope" },
    ]);
  });

  // The shape is the Responses API's `input_text` and `input_image` with the data inline (the openai package's
  // ResponseInputImage, 7.30.0): the ChatGPT plan's route documents none of its own (release 6 design, "Picture
  // limits").
  const png = { type: "image", id: 1, mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) } as const;
  const jpeg = { type: "image", id: 2, mediaType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]) } as const;
  const tool = { type: "tool_result", callId: "c1", output: "ok", isError: false } as const;
  const parts: Message["parts"] = [tool, { type: "text", text: "compare " }, png, { type: "text", text: " with " }, jpeg];
  const note = (id: number) => `[Image #${id} left out: fake:x refused pictures]`;

  it("sends a message with pictures as one user item of parts in order, each picture's data inline after its label", () => {
    expect(toResponses([{ role: "user", parts }])).toEqual([
      { type: "function_call_output", call_id: "c1", output: "ok" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "compare " },
          { type: "input_text", text: "[Image #1]" },
          { type: "input_image", image_url: "data:image/png;base64,iVBORw==" },
          { type: "input_text", text: " with " },
          { type: "input_text", text: "[Image #2]" },
          { type: "input_image", image_url: "data:image/jpeg;base64,/9j/" },
        ],
      },
    ]);
  });

  it("sends a note in a left-out picture's place as text with no label, and items as before when no picture is left to send", () => {
    const one: Prepared = new Map<number, Picture | string>([
      [1, note(1)],
      [2, { mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
    ]);
    expect(toResponses([{ role: "user", parts }], one)[1]).toEqual({
      role: "user",
      content: [
        { type: "input_text", text: "compare " },
        { type: "input_text", text: note(1) },
        { type: "input_text", text: " with " },
        { type: "input_text", text: "[Image #2]" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw==" },
      ],
    });
    const both: Prepared = new Map([[1, note(1)], [2, note(2)]]);
    expect(toResponses([{ role: "user", parts }], both)).toEqual([
      { type: "function_call_output", call_id: "c1", output: "ok" },
      { role: "user", content: "compare " },
      { role: "user", content: note(1) },
      { role: "user", content: " with " },
      { role: "user", content: note(2) },
    ]);
  });

  it("sends a ChatGPT turn back exactly as it came, encrypted reasoning included", () => {
    const history: Message[] = [{ role: "assistant", parts: [], native: { provider: "chatgpt", content: [reasoning, call] } }];
    expect(toResponses(history)).toEqual([reasoning, call]);
  });
});

describe("toolsFor", () => {
  it("groups the tools in one namespace, as the plan's route requires", () => {
    expect(toolsFor(tools)).toEqual([
      {
        type: "namespace",
        name: "tachikoma",
        description: "Tachikoma's tools, which act on the user's project.",
        tools: [{ type: "function", name: "read_file", description: "Read a file", parameters: tools[0]!.inputSchema }],
      },
    ]);
    expect(toolsFor([])).toEqual([]);
  });
});

describe("fromStream", () => {
  it("reads the finished items, keeps them in order to send back, and splits the cached tokens", async () => {
    const turn = await fromStream(events(done(reasoning), done(text), done(call), completed), tools);
    expect(turn.parts).toEqual([
      { type: "text", text: "Done." },
      { type: "tool_call", id: "call_1", name: "read_file", input: { path: "a.txt" } },
    ]);
    expect(turn.native).toEqual({ provider: "chatgpt", content: [reasoning, text, call] });
    expect(turn.usage).toEqual({ input: 60, output: 20, cacheRead: 30, cacheWrite: 10 });
    expect(turn.cutOff).toBeUndefined();
  });

  it("gives a tool name that is not Tachikoma's its full name, so the session refuses it", async () => {
    const other = { ...call, namespace: "web", name: "search" };
    const turn = await fromStream(events(done(other), completed), tools);
    expect(turn.parts[0]).toMatchObject({ name: "web__search" });
  });

  it("maps a call with no namespace back to Tachikoma's tool, and leaves an unknown one as it is", async () => {
    const { namespace: _, ...bare } = call;
    const turn = await fromStream(events(done(bare), done({ ...bare, call_id: "call_2", name: "nope" }), done({ ...call, call_id: "call_3", name: "nope" }), completed), tools);
    expect(turn.parts.map((p) => p.type === "tool_call" && p.name)).toEqual(["read_file", "nope", "tachikoma__nope"]);
  });

  it("treats a stream that ends without response.completed as an error", async () => {
    await expect(fromStream(events(done(text)), tools)).rejects.toThrow(new Error("OpenAI's reply stopped before it finished. Try again."));
    await expect(fromStream(events(done(text)), tools, "req_1")).rejects.toThrow(new Error("OpenAI's reply stopped before it finished. Try again. OpenAI's request ID: req_1."));
  });

  it("stops on the usage limit, even part way through a stream", async () => {
    const failed = { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } } as unknown as ResponseStreamEvent;
    const limit = new ProviderError(USAGE_LIMIT, undefined, "subscription_sharing_usage_limit_exceeded");
    await expect(fromStream(events(done(text), failed), tools)).rejects.toThrow(limit);
    const error = { type: "error", code: "subscription_sharing_usage_unavailable", message: "busy", param: null } as unknown as ResponseStreamEvent;
    const busy = "ChatGPT plan use is unavailable right now (subscription_sharing_usage_unavailable). busy. Your sign-in is kept; try again later.";
    await expect(fromStream(events(error), tools)).rejects.toThrow(new ProviderError(busy, undefined, "subscription_sharing_usage_unavailable"));
  });

  it("says what each of the plan's errors means, in OpenAI's words, with the request ID", async () => {
    const error = (code: string, message: string, param: string | null = null) => ({ type: "error", code, message, param }) as unknown as ResponseStreamEvent;
    // The last column is the code planError keeps (release 8a plan, choice 20).
    const cases: [ResponseStreamEvent, string, string][] = [
      [
        error("subscription_sharing_user_not_eligible", "Not for this workspace."),
        "This ChatGPT account cannot use its plan here (subscription_sharing_user_not_eligible). Not for this workspace. " +
          "Use openai:<model> with an API key instead.",
        "subscription_sharing_user_not_eligible",
      ],
      ...["chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"].map((code): [ResponseStreamEvent, string, string] => [
        error(code, "Not granted"),
        `OpenAI says this ChatGPT sign-in's permissions do not cover the request (${code}). Not granted. Sign out with \`tachi logout chatgpt\`, then sign in again with \`tachi login chatgpt\` (or /logout chatgpt and /login chatgpt in a session) and allow plan use.`,
        code,
      ]),
      [
        error("subscription_sharing_invalid_user", "Unknown user"),
        "OpenAI did not accept the ChatGPT sign-in (subscription_sharing_invalid_user). Unknown user. " +
          "Sign out with `tachi logout chatgpt`, then sign in again with `tachi login chatgpt` (or /logout chatgpt and /login chatgpt in a session).",
        "subscription_sharing_invalid_user",
      ],
      [
        error("subscription_sharing_user_unavailable", "Try later!"),
        "ChatGPT plan use is unavailable right now (subscription_sharing_user_unavailable). Try later! Your sign-in is kept; try again later.",
        "subscription_sharing_user_unavailable",
      ],
      [
        error("subscription_sharing_unsupported_capability", "Not on this route", "tools"),
        "OpenAI could not complete the request (subscription_sharing_unsupported_capability, about tools). Not on this route.",
        "subscription_sharing_unsupported_capability",
      ],
      [
        { type: "response.failed", response: { error: { code: "server_error", message: "" } } } as unknown as ResponseStreamEvent,
        "OpenAI could not complete the request (server_error). The reply failed.",
        "server_error",
      ],
    ];
    for (const [event, message, code] of cases) {
      await expect(fromStream(events(event), tools, "req_1")).rejects.toThrow(new ProviderError(`${message} OpenAI's request ID: req_1.`, undefined, code));
    }
  });

  it("marks a reply cut short, by the length limit or OpenAI's content filter, and a refusal", async () => {
    const short = (reason: string) => ({ type: "response.incomplete", response: { usage, incomplete_details: { reason } } }) as unknown as ResponseStreamEvent;
    expect((await fromStream(events(done(text), short("max_output_tokens")), tools)).cutOff).toEqual({ kind: "max_tokens", detail: "The response reached its length limit", limit: true });
    expect((await fromStream(events(short("max_messages")), tools)).cutOff).toEqual({ kind: "max_tokens", detail: 'The response stopped early, for a reason OpenAI gives as "max_messages"' });
    expect((await fromStream(events(short("content_filter")), tools)).cutOff).toEqual({ kind: "refusal", detail: "OpenAI's content filter stopped the response" });
    const refused = { ...text, content: [{ type: "refusal", refusal: "No." }] };
    expect((await fromStream(events(done(refused), completed), tools)).cutOff).toEqual({ kind: "refusal", detail: "No." });
  });

  // Release 8e plan, step 10 (Codex round 3, point 8; the user's decision "Early stop"): only a reply cut short at the
  // output limit carries the mark that StopFailure's max_output_tokens is keyed on; one stopped early for any other reason
  // does not. Both keep today's kind and words.
  it("marks only a reply cut short at the output limit as a true output limit, keeping both kinds and words", async () => {
    const short = (reason: string) => ({ type: "response.incomplete", response: { usage, incomplete_details: { reason } } }) as unknown as ResponseStreamEvent;
    expect((await fromStream(events(done(text), short("max_output_tokens")), tools)).cutOff).toStrictEqual({
      kind: "max_tokens", detail: "The response reached its length limit", limit: true,
    });
    expect((await fromStream(events(short("max_messages")), tools)).cutOff).toStrictEqual({
      kind: "max_tokens", detail: 'The response stopped early, for a reason OpenAI gives as "max_messages"',
    });
    const unnamed = { type: "response.incomplete", response: { usage } } as unknown as ResponseStreamEvent;
    expect((await fromStream(events(unnamed), tools)).cutOff).toStrictEqual({
      kind: "max_tokens", detail: 'The response stopped early, for a reason OpenAI gives as "unknown"',
    });
    expect((await fromStream(events(short("content_filter")), tools)).cutOff).toStrictEqual({
      kind: "refusal", detail: "OpenAI's content filter stopped the response",
    });
  });
});

// A stand-in for api.openai.com: the account's model list and a streamed Responses reply.
const planList = [{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" }, { slug: "hidden", display_name: "Hidden", visibility: "hide", context_window: 9 }];
const json = (res: http.ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { "content-type": "application/json", "x-request-id": "req_9" }).end(JSON.stringify(body));

async function fakeApi(respond: (body: Record<string, unknown>, res: http.ServerResponse) => void, list: (res: http.ServerResponse) => void = (res) => json(res, 200, { models: planList })) {
  const seen: { auth?: string; body: Record<string, unknown> }[] = [];
  let lists = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      lists++;
      return list(res);
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as Record<string, unknown>;
    seen.push({ auth: req.headers.authorization, body });
    respond(body, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, lists: () => lists };
}

const sse = (res: http.ServerResponse, list: unknown[]) => {
  res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req_9" });
  for (const e of list) res.write(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const auth = { check: () => {}, token: async () => ({ token: "tok-1", account: "app user-1" }) } as unknown as ChatGPTAuth;
const request = { system: "be brief", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }], tools };

describe("ChatGPTProvider", () => {
  it("streams an unstored request with the login, the instructions and the grouped tools, and nothing the route refuses", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const turn = await new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request);
    expect(turn.parts).toEqual([{ type: "text", text: "Done." }]);
    const { auth: header, body } = api.seen[0]!;
    expect(header).toBe("Bearer tok-1");
    expect(body).toMatchObject({ model: "gpt-6.1-sol", instructions: "be brief", stream: true, store: false, input: [{ role: "user", content: "hi" }], tools: [{ type: "namespace" }] });
    for (const refused of ["temperature", "max_output_tokens", "previous_response_id", "metadata", "user", "prompt"]) expect(body).not.toHaveProperty(refused);
  });

  it("sends an animated GIF as its first frame in PNG", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const gif = await twoFrameGif();
    const messages: Message[] = [{ role: "user", parts: [{ type: "image", id: 1, mediaType: "image/gif", data: gif }] }];
    await new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete({ ...request, messages });
    const input = api.seen[0]!.body.input as { content: { type: string; image_url?: string }[] }[];
    const url = input[0]!.content.find((c) => c.type === "input_image")!.image_url!;
    expect(url.startsWith("data:image/png;base64,")).toBe(true);
    expect(await sharp(Buffer.from(url.slice("data:image/png;base64,".length), "base64")).metadata()).toMatchObject({ format: "png", width: 4, height: 4 });
  });

  it("reads the login again after fetching the model list, so a logout in the meantime stops the request", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const left = ["tok-1"]; // one token, then signed out
    const once = {
      check: () => {},
      token: async () => {
        const token = left.shift();
        if (!token) throw new Error("Not signed in to ChatGPT.");
        return { token, account: "app user-1" };
      },
    } as unknown as ChatGPTAuth;
    await expect(new ChatGPTProvider("gpt-6.1-sol", once, api.base).complete(request)).rejects.toThrow("Not signed in to ChatGPT.");
    expect(api.seen).toHaveLength(0);
  });

  it("fetches the model list again after a switch to another account", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    let account = "app user-1";
    const switching = { check: () => {}, token: async () => ({ token: "tok-1", account }) } as unknown as ChatGPTAuth;
    const provider = new ChatGPTProvider("gpt-6.1-sol", switching, api.base);
    await provider.complete(request);
    await provider.complete(request);
    expect(api.lists()).toBe(1);
    account = "app user-2";
    await provider.complete(request);
    expect(api.lists()).toBe(2);
  });

  it("checks the model again when the account changes while its list is fetched", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const first = [{ token: "tok-1", account: "app user-1" }];
    const switching = { check: () => {}, token: async () => first.shift() ?? { token: "tok-2", account: "app user-2" } } as unknown as ChatGPTAuth;
    await new ChatGPTProvider("gpt-6.1-sol", switching, api.base).complete(request);
    expect(api.lists()).toBe(2);
    expect(api.seen[0]!.auth).toBe("Bearer tok-2");
  });

  it("stops on the usage limit at once, with no retry", async () => {
    const api = await fakeApi((_, res) => json(res, 429, { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit", type: "x", param: null } }));
    // A full stop goes after the address, before the request ID.
    const limit = new ProviderError(`${USAGE_LIMIT}. OpenAI's request ID: req_9.`, 429, "subscription_sharing_usage_limit_exceeded");
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request)).rejects.toThrow(limit);
    expect(api.seen).toHaveLength(1);
  });

  it("says what a refused request means, in OpenAI's words, with the request ID", async () => {
    // The last column is the code planError keeps, when the body has one (release 8a plan, choice 20).
    const cases: [(res: http.ServerResponse) => void, string, number, string?][] = [
      [
        (res) => json(res, 401, { error: { code: "invalid_token", message: "Bad token", type: "x", param: null } }),
        "OpenAI did not accept the ChatGPT sign-in (HTTP 401, invalid_token). Bad token. Sign out with `tachi logout chatgpt`, " +
          "then sign in again with `tachi login chatgpt` (or /logout chatgpt and /login chatgpt in a session). OpenAI's request ID: req_9.",
        401,
        "invalid_token",
      ],
      [(res) => json(res, 503, { detail: "Direct routing is off" }), "ChatGPT plan use is unavailable right now (HTTP 503). Direct routing is off. Your sign-in is kept; try again later. OpenAI's request ID: req_9.", 503],
      [
        (res) => json(res, 503, { error: { code: "server_overloaded", message: "Busy", type: "x", param: null } }),
        "ChatGPT plan use is unavailable right now (HTTP 503, server_overloaded). Busy. Your sign-in is kept; try again later. OpenAI's request ID: req_9.",
        503,
        "server_overloaded",
      ],
      [
        (res) => json(res, 429, { error: { code: "rate_limit_exceeded", message: "Slow down", type: "x", param: null } }),
        "OpenAI refused the request (HTTP 429, rate_limit_exceeded). Slow down. Try again later. OpenAI's request ID: req_9.",
        429,
        "rate_limit_exceeded",
      ],
      [
        (res) => json(res, 403, { detail: "Region not supported" }),
        "OpenAI refused the request (HTTP 403). Region not supported. OpenAI's request ID: req_9.",
        403,
      ],
      [
        (res) => json(res, 400, { error: { code: "too_long", message: "Your input is too long.", type: "x", param: "input" } }),
        "OpenAI refused the request (HTTP 400, too_long, about input). Your input is too long. OpenAI's request ID: req_9.",
        400,
        "too_long",
      ],
      [(res) => res.writeHead(502, { "content-type": "text/html" }).end("<html>Bad gateway</html>"), "OpenAI could not complete the request (HTTP 502).", 502],
    ];
    for (const [answer, message, status, code] of cases) {
      const api = await fakeApi((_, res) => answer(res));
      await expect(new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request)).rejects.toThrow(new ProviderError(message, status, code));
    }
  });

  it("keeps a refused request's HTTP status on the session's error event, its message unchanged", async () => {
    const api = await fakeApi((_, res) => json(res, 400, { error: { code: "too_long", message: "Your input is too long.", type: "x", param: "input" } }));
    const bus = new Bus();
    const errors = collectErrors(bus);
    await new Session({ lead: new ChatGPTProvider("gpt-6.1-sol", auth, api.base), tools: [], system: "s", ctx: await tempContext(), bus }).send("look");
    const message = "OpenAI refused the request (HTTP 400, too_long, about input). Your input is too long. OpenAI's request ID: req_9.";
    expect(errors).toEqual([expect.objectContaining({ kind: "provider", status: 400, message })]);
  });

  it("keeps the request ID of a reply that fails part way through", async () => {
    const failed = { type: "response.failed", response: { error: { code: "server_error", message: "Something broke" } } };
    const api = await fakeApi((_, res) => sse(res, [done(text), failed]));
    const broke = new ProviderError(
      "OpenAI could not complete the request (server_error). Something broke. OpenAI's request ID: req_9.",
      undefined,
      "server_error",
    );
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request)).rejects.toThrow(broke);
    // A named `event: error`, which the SDK throws itself.
    const limit = { type: "error", code: "subscription_sharing_usage_limit_exceeded", message: "limit", param: null };
    const limited = await fakeApi((_, res) => sse(res, [done(text), limit]));
    const limitError = new ProviderError(`${USAGE_LIMIT}. OpenAI's request ID: req_9.`, undefined, "subscription_sharing_usage_limit_exceeded");
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, limited.base).complete(request)).rejects.toThrow(limitError);
  });

  // Release 8a plan, choice 20: Codex's code and message for a request over the window (codex-rs/codex-api/src/sse/
  // responses_error.rs, as the release 8a design quotes it), whether it comes as an HTTP refusal or in a reply that failed.
  it("knows a request too long for the window by its code, from the error complete() throws, and no other code", async () => {
    const tooLong = async (answer: (res: http.ServerResponse) => void) => {
      const api = await fakeApi((_, res) => answer(res));
      const p = new ChatGPTProvider("gpt-6.1-sol", auth, api.base);
      return p.tooLong(await p.complete(request).catch((e: unknown) => e));
    };
    const message = "Your input exceeds the context window of this model. Please adjust your input and try again.";
    const error = (code: string) => ({ code, message, type: "x", param: null });
    expect(await tooLong((res) => json(res, 400, { error: error("context_length_exceeded") }))).toBe(true);
    expect(await tooLong((res) => sse(res, [{ type: "response.failed", response: { error: error("context_length_exceeded") } }]))).toBe(true);
    expect(await tooLong((res) => json(res, 400, { error: error("too_long") }))).toBe(false);
  });

  it("says a connection that drops part way through a reply dropped", async () => {
    const api = await fakeApi((_, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "req_9" });
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify(done(text))}\n\n`, () => res.socket?.destroy());
    });
    const err = (await new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/^The connection to OpenAI dropped before the reply finished \(.+\)\. Check your network and try again\. OpenAI's request ID: req_9\.$/);
  });

  it("says a reply that could not be fetched could not reach OpenAI", async () => {
    const api = await fakeApi((_, res) => res.socket?.destroy());
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request)).rejects.toThrow(`Could not reach ${api.base} (`);
  });

  it("says why the account's model list could not be fetched", async () => {
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, `http://127.0.0.1:${port}/v1`).complete(request)).rejects.toThrow(`Could not reach http://127.0.0.1:${port}/v1 (connect ECONNREFUSED`);

    // A list that came back but could not be read has no status to keep.
    const cases: [(res: http.ServerResponse) => void, string, number?, string?][] = [
      [(res) => res.writeHead(200, { "content-type": "text/html" }).end("<html>wifi</html>"), "OpenAI's model list could not be read. Check your network and try again."],
      [(res) => json(res, 200, { data: [] }), "OpenAI's model list could not be read. Check your network and try again. OpenAI's request ID: req_9."],
      [
        (res) => json(res, 403, { error: { code: "subscription_sharing_user_not_eligible", message: "Not for this workspace", type: "x", param: null } }),
        "This ChatGPT account cannot use its plan here (subscription_sharing_user_not_eligible). Not for this workspace. Use openai:<model> with an API key instead. OpenAI's request ID: req_9.",
        403,
        "subscription_sharing_user_not_eligible",
      ],
      [
        (res) => json(res, 403, { detail: "Region not supported" }),
        "OpenAI refused the request (HTTP 403). Region not supported. OpenAI's request ID: req_9.",
        403,
      ],
      [(res) => res.writeHead(500).end(), "OpenAI could not complete the request (HTTP 500).", 500],
    ];
    for (const [list, message, status, code] of cases) {
      const api = await fakeApi(() => {}, list);
      const error = status ? new ProviderError(message, status, code) : new Error(message);
      await expect(new ChatGPTProvider("gpt-6.1-sol", auth, api.base).complete(request)).rejects.toThrow(error);
    }
  });

  it("stops at once on Ctrl-C while the model list is fetched or the reply is awaited, and every login read can be stopped", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const watched = { check: () => {}, token: async (signal?: AbortSignal) => (signals.push(signal), { token: "tok-1", account: "app user-1" }) } as unknown as ChatGPTAuth;
    for (const wait of ["list", "reply"]) {
      signals.length = 0;
      let arrived!: () => void;
      const asked = new Promise<void>((r) => (arrived = r));
      const api = await fakeApi(() => arrived(), wait === "list" ? () => arrived() : undefined); // never answered
      const stop = new AbortController();
      const turn = new ChatGPTProvider("gpt-6.1-sol", watched, api.base).complete({ ...request, signal: stop.signal });
      await asked;
      stop.abort();
      const err = await turn.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toMatch(/Could not reach|OpenAI refused|could not complete/); // passed on, not explained
      expect(signals.length).toBeGreaterThan(0);
      for (const signal of signals) expect(signal).toBe(stop.signal);
    }
  });

  it("refuses a model the account does not offer, listing the ones it does", async () => {
    const api = await fakeApi(() => {});
    await expect(new ChatGPTProvider("gpt-9", auth, api.base).complete(request)).rejects.toThrow(new Error("Your ChatGPT account does not offer gpt-9. It offers: chatgpt:gpt-6.1-sol."));
    expect(api.seen).toHaveLength(0);
    const none = await fakeApi(() => {}, (res) => json(res, 200, { models: [planList[1]] }));
    await expect(new ChatGPTProvider("gpt-9", auth, none.base).complete(request)).rejects.toThrow(new Error("Your ChatGPT account does not offer gpt-9. It offers no models."));
  });

  it("takes the context window from the model list a reply fetched, without reading the login", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    let reads = 0;
    const counted = { check: () => {}, token: async () => (reads++, { token: "tok-1", account: "app user-1" }) } as unknown as ChatGPTAuth;
    const hidden = new ChatGPTProvider("hidden", counted, api.base);
    expect(await hidden.contextWindow()).toBeNull(); // no reply yet
    expect(reads).toBe(0);
    await hidden.complete(request);
    reads = 0;
    expect(await hidden.contextWindow()).toBe(9);
    expect(reads).toBe(0);
    const unlisted = new ChatGPTProvider("gpt-6.1-sol", counted, api.base);
    await unlisted.complete(request);
    expect(await unlisted.contextWindow()).toBeNull(); // the list gives none, so the tokens in use are shown
  });

  it("is refused at once when signed out", () => {
    const out = { check: () => { throw new Error("Not signed in to ChatGPT."); } } as unknown as ChatGPTAuth;
    expect(() => new ChatGPTProvider("gpt-6.1-sol", out)).toThrow("Not signed in to ChatGPT.");
  });
});

// Release 12a plan, step 12: with a budget, the request complete() sends goes through the request meter
// (src/providers/metered.ts) and takes one request; a ChatGPT-plan request adds no dollars and no unknown charge, whatever
// its outcome (A1). The model-list lookup is not counted. Every request goes to the local stand-in above.
describe("ChatGPTProvider with a budget", () => {
  const none = { requests: { used: 1 }, unknown: 0, cost: { used: 0 } };

  it("counts one request for each complete(), and none for the model-list lookup", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const budget = new Budget({ limits: { requests: 3 } });
    const provider = new ChatGPTProvider("gpt-6.1-sol", auth, api.base, budget);
    await provider.complete(request);
    expect(api.lists()).toBe(1);
    expect(budget.snapshot()).toMatchObject(none);
    await provider.complete(request);
    expect(api.seen).toHaveLength(2);
    expect(budget.snapshot()).toMatchObject({ requests: { used: 2 }, unknown: 0, cost: { used: 0 } });
  });

  it("is refused with nothing sent when no request is left", async () => {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const budget = new Budget({ limits: { requests: 1 } });
    const provider = new ChatGPTProvider("gpt-6.1-sol", auth, api.base, budget);
    await provider.complete(request);
    const err = await provider.complete(request).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetRefusal);
    expect(err).toMatchObject({ reason: "requests", refused: "request" });
    expect(api.seen).toHaveLength(1);
    expect(budget.snapshot()).toMatchObject(none);
  });

  it("adds no dollars and no unknown charge for a reply, an error status, a cancelled request or a stream that ends without usage", async () => {
    const replied = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const reply = new Budget({ limits: { requests: 1 } });
    await new ChatGPTProvider("gpt-6.1-sol", auth, replied.base, reply).complete(request);
    expect(reply.snapshot()).toMatchObject(none);

    const limited = await fakeApi((_, res) => json(res, 429, { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit", type: "x", param: null } }));
    const status = new Budget({ limits: { requests: 1 } });
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, limited.base, status).complete(request)).rejects.toBeInstanceOf(ProviderError);
    expect(status.snapshot()).toMatchObject(none);

    let arrived!: () => void;
    const asked = new Promise<void>((r) => (arrived = r));
    const silent = await fakeApi(() => arrived()); // never answered
    const stop = new AbortController();
    const cancelled = new Budget({ limits: { requests: 1 } });
    const turn = new ChatGPTProvider("gpt-6.1-sol", auth, silent.base, cancelled).complete({ ...request, signal: stop.signal });
    await asked;
    stop.abort();
    const err = await turn.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BudgetRefusal);
    expect(cancelled.snapshot()).toMatchObject(none);

    const short = await fakeApi((_, res) => sse(res, [done(text)])); // no response.completed, so no usage
    const unfinished = new Budget({ limits: { requests: 1 } });
    await expect(new ChatGPTProvider("gpt-6.1-sol", auth, short.base, unfinished).complete(request)).rejects.toThrow("OpenAI's reply stopped before it finished.");
    expect(unfinished.snapshot()).toMatchObject(none);
  });
});

// Release 9 plan, step 7 (Q16 (a); assumption 17): replies kept after a Summarize choice that no longer follow what they
// were made after go to ChatGPT rebuilt from their text and calls, without the items it gave back. A stand-in leads, so
// no request leaves the machine; the items are what toResponses makes of what the session sends.
describe("after a Summarize choice", () => {
  const echo = defineTool("echo", "Echo text back", z.object({ text: z.string() }), async ({ text }) => text);
  // A saved session whose file reads back as a resume reads it, for the session's Summarize choices.
  async function summarizing(lead: FakeProvider) {
    const dir = tempDir("tachi-summarize-");
    const t = new Transcript(path.join(dir, "s.jsonl"), path.join(dir, "s", "pictures"), { inherits: true });
    t.write({ t: "start", v: 1, id: "s", project: dir, lead: lead.id, version: "0.9.0", print: false, system: "s", tools: [echo.spec] });
    const reread = (tt: Transcript) => {
      const r = readTranscript(tt.file, tt.pictures);
      if ("problem" in r) return { reason: r.problem };
      return { id: "s", messages: r.withTools(r.tools, r.system).messages, system: r.system, transcript: tt, prompts: r.prompts,
        numbers: r.numbers, calls: r.calls, nextPicture: r.nextPicture, nextTask: r.nextTask, tools: r.tools, told: r.told };
    };
    return new Session({ lead, tools: [echo], system: "s", ctx: await tempContext(), bus: new Bus(), transcript: t,
      rewinding: { rewindPrompt: () => undefined, reread } });
  }
  const own = (...items: unknown[]) => ({ provider: "chatgpt", content: items });
  const said = (words: string): Turn => ({ ...reply(words), native: own(reasoning, { ...text, content: [{ type: "output_text", text: words, annotations: [] }] }) });
  // The items of the model's own turns: its words and its calls.
  const replies = (messages: Message[]) =>
    (toResponses(messages) as unknown as Record<string, unknown>[]).filter((i) => i.role === "assistant" || i.type === "function_call" || i.type === "reasoning");

  it("sends the replies kept after Summarize up to here rebuilt from their text and calls, without their saved items", async () => {
    const calls = { ...callTool("call_2", "echo", { text: "x" }), native: own(reasoning, call) };
    const lead = new FakeProvider("a", [said("One."), calls, said("Two."), said("Three."), reply("Summary."), reply("Next.")]);
    const session = await summarizing(lead);
    for (const words of ["one", "two", "three"]) await session.send(words);
    expect(toResponses(lead.seen[3]!)).toContainEqual(reasoning); // sent with them until then
    expect(await session.summarize(2, "up to")).toEqual({ summary: "Summary." });
    await session.send("next");
    expect(replies(lead.seen.at(-1)!)).toEqual([
      { type: "function_call", call_id: "call_2", name: "echo", namespace: "tachikoma", arguments: '{"text":"x"}' },
      { role: "assistant", content: "Two." },
      { role: "assistant", content: "Three." },
    ]);
  });

  it("sends the replies of the part rebuilt after Summarize from here, split through an earlier /compact, without their saved items", async () => {
    const lead = new FakeProvider("a", [said("One."), said("Two."), said("Three."), reply("Compacted."), said("Four."), reply("Summary."), reply("Next.")]);
    const session = await summarizing(lead);
    for (const words of ["one", "two", "three"]) await session.send(words);
    expect(toResponses(lead.seen[2]!)).toContainEqual(reasoning);
    expect(await session.compact("")).toBeUndefined();
    await session.send("four");
    expect(await session.summarize(2, "from")).toEqual({ summary: "Summary." });
    await session.send("next");
    expect(replies(lead.seen.at(-1)!)).toEqual([{ role: "assistant", content: "One." }]);
  });
});

// Release 12a plan, step 25 (A19): what reaches ChatGPT of the model's limits. The requests are ones a session with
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

  type Item = { role?: string; content?: unknown; type?: string };
  // The body the adapter sends for `req`, as the stand-in API took it in; a request the lead's pictures were refused by
  // is refused by this one.
  async function body(req: Sent): Promise<{ input: Item[] }> {
    const api = await fakeApi((_, res) => sse(res, [done(text), completed]));
    const provider = new ChatGPTProvider("gpt-6.1-sol", auth, api.base);
    await provider.complete({ ...req, ...(req.refusedBy !== undefined && { refusedBy: provider.id }) });
    return api.seen[0]!.body as { input: Item[] };
  }
  const said = (content: string) => ({ role: "user", content });

  it("sends the part as an item of its own after the results' items, the earlier items unchanged", async () => {
    const { seen } = await round();
    const first = await body(seen[0]!);
    const second = await body(seen[1]!);
    expect(first.input).toEqual([said("hi"), said(told(0))]);
    expect(second.input.slice(0, 2)).toEqual(first.input);
    expect(second.input.slice(2).map((i) => i.type ?? i.role)).toEqual(["function_call", "function_call_output", "user"]);
    expect(second.input.at(-1)).toEqual(said(told(1)));
  });

  it("sends a prompt after a failed request as sentAll joins it, each text its own item, no earlier item changed", async () => {
    const { seen } = await afterFailure();
    const first = await body(seen[0]!);
    const second = await body(seen[1]!);
    expect(first.input).toEqual([said("one"), said(told(0))]);
    // Unchanged: each text of the joined message is its own item, so the first request's items lead the second's.
    expect(second.input).toEqual([said("one"), said(told(0)), said("two"), said(told(1))]);
  });

  it("keeps the part last and its text unchanged in the request sent again without the pictures", async () => {
    const { seen } = await refusedPicture();
    expect(seen[1]!.refusedBy).toBe("fake:a");
    const again = await body(seen[1]!);
    expect(JSON.stringify(again.input)).not.toContain("input_image");
    expect(again.input.at(-1)).toEqual(said(told(0)));
    expect(seen[0]!.messages[0]!.parts.at(-1)).toMatchObject({ text: told(0), from: "limits" });
  });

  it("sends exactly one part in the one message after a shortening inside a turn", async () => {
    const { seen } = await shortened();
    const after = await body(seen.at(-1)!);
    expect(occurrences(after)).toBe(1);
    expect((after.input.at(-1)!.content as string).startsWith(W55)).toBe(true);
  });

  it("sends the same body for a conversation saved and read back as for the live one", async () => {
    const { live, read } = await savedAndRead();
    expect(occurrences(live)).toBe(2);
    expect(await body({ system: "s", messages: sentAll(read), tools: [] })).toEqual(await body({ system: "s", messages: sentAll(live), tools: [] }));
  });
});
