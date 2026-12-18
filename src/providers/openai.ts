import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type { Budget } from "../core/budget.js";
import {
  type CompletionRequest,
  connectReason,
  type Message,
  marker,
  type Part,
  type Picture,
  type Prepared,
  type Provider,
  type Turn,
} from "../core/types.js";
import { shownFile } from "../settings.js";
import type { LocalServers } from "./localServers.js";
import { noModelName, noServerSetting } from "./localText.js";
import { Meter } from "./metered.js";
import { modelEntries, reason } from "./models.js";
import { fitted, LIMITS } from "./pictures.js";
import { openaiWindow } from "./windows.js";

// Providers that accept OpenAI's chat-completions format. Base URLs checked 2026-10-22 against each
// provider's docs: OpenRouter (openrouter.ai/docs), Moonshot/Kimi global platform (platform.kimi.ai),
// Ollama's OpenAI-compatible endpoint (ollama.com blog). llamacpp has no address of its own: it is always its
// "llamaServer" setting's, plus /v1 (release 12c plan, step 23), and an ollama setting's address replaces Ollama's
// (A13).
export const PRESETS: Record<string, { baseURL?: string; keyEnv?: string }> = {
  openai: { keyEnv: "OPENAI_API_KEY" },
  openrouter: { baseURL: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  kimi: { baseURL: "https://api.moonshot.ai/v1", keyEnv: "MOONSHOT_API_KEY" },
  ollama: { baseURL: "http://localhost:11434/v1" }, // local; needs no key
  llamacpp: {}, // local; needs no key
};

// Reasoning fields some providers return and need back on later turns: Kimi's `reasoning_content`
// (platform.kimi.ai/docs/guide/use-thinking-models.md, 2026-10-22: tool-call loops fail without it) and
// OpenRouter's `reasoning` / `reasoning_details`. Only these are kept, as OpenAI rejects unknown fields.
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_details"];

// A picture's data inline, as a data URL (OpenAI's images-vision guide,
// developers.openai.com/api/docs/guides/images-vision).
export const dataUrl = (p: Picture) => `data:${p.mediaType};base64,${p.data.toString("base64")}`;

// A message's text and pictures in order, for this adapter and chatgpt.ts. A picture sent goes after its marker, so a
// later message can point the model at it by its number (release 6 design, "Which pictures a message carries"); a note
// in a left-out picture's place is text, naming the picture itself.
export function inOrder(m: Message, prepared: Prepared): (string | Picture)[] {
  return m.parts.flatMap((p) => {
    if (p.type === "text") return [p.text];
    if (p.type !== "image") return [];
    const sent = prepared.get(p.id) ?? p;
    return typeof sent === "string" ? [sent] : [marker(p.id), sent];
  });
}

export function toOpenAI(system: string, messages: Message[], kind: string, prepared: Prepared = new Map()): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [{ role: "system", content: system }];
  for (const m of messages) {
    const pieces = inOrder(m, prepared);
    const texts = pieces.filter((s) => typeof s === "string");
    const text = texts.join("\n");
    if (m.role === "assistant") {
      const calls = m.parts.flatMap((p) => (p.type === "tool_call" ? [p] : []));
      // The SDK requires content unless there are tool calls; an empty reply (all output spent on
      // reasoning) stays in the append-only history, so sending it would fail every later request.
      if (!text && !calls.length) continue;
      out.push({
        role: "assistant",
        content: text || null,
        ...(m.native?.provider === kind ? (m.native.content as Record<string, unknown>) : {}),
        ...(calls.length
          ? { tool_calls: calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.input) } })) }
          : {}),
      });
      continue;
    }
    // Tool results must directly follow the assistant message that asked for them.
    for (const p of m.parts) {
      if (p.type === "tool_result") out.push({ role: "tool", tool_call_id: p.callId, content: p.isError ? `Error: ${p.output}` : p.output });
    }
    // With a picture to send, the content is a list of parts in order, each picture an `image_url` (the openai
    // package's ChatCompletionContentPartImage, 7.30.0). Without one it stays one string, so a request whose pictures
    // were all left out is sent as before them.
    if (texts.length < pieces.length) {
      out.push({
        role: "user",
        content: pieces.map((s) => (typeof s === "string" ? { type: "text", text: s } : { type: "image_url", image_url: { url: dataUrl(s) } })),
      });
    } else if (text) out.push({ role: "user", content: text });
  }
  return out;
}

// Anything but a JSON object is wrapped: it fails the tool's schema check, so the model is told, and
// Anthropic rejects tool input that is not an object if the history is later sent there.
export function parseArgs(raw: string): unknown {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v;
  } catch {
    // broken JSON, wrapped below
  }
  return { invalid_json: raw };
}

export function fromOpenAI(res: ChatCompletion, kind: string): Turn {
  const choice = res.choices[0];
  if (!choice) throw new Error("The provider returned no reply");
  const parts: Part[] = [];
  // Local and Kimi models often send "\n\n" next to tool calls; Anthropic rejects whitespace-only text.
  if (choice.message.content?.trim()) parts.push({ type: "text", text: choice.message.content });
  for (const c of choice.message.tool_calls ?? []) {
    if (c.type === "function") parts.push({ type: "tool_call", id: c.id, name: c.function.name, input: parseArgs(c.function.arguments) });
  }
  const cached = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const turn: Turn = {
    parts,
    usage: { input: (res.usage?.prompt_tokens ?? 0) - cached, output: res.usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 },
  };
  // OpenRouter reports each reply's cost in dollars as usage.cost, unasked (release 12a plan, step 11; the checks file,
  // sections 3a and 3b). Not in the SDK's type, so read from the raw usage; zero is a cost too.
  const reported: unknown = (res.usage as unknown as Record<string, unknown> | undefined)?.cost;
  if (kind === "openrouter" && typeof reported === "number") turn.cost = reported;
  // Not in the SDK's type, so read from the raw message; null carries nothing to send back.
  const raw = choice.message as unknown as Record<string, unknown>;
  const reasoning = Object.fromEntries(REASONING_FIELDS.flatMap((f) => (raw[f] != null ? [[f, raw[f]]] : [])));
  if (Object.keys(reasoning).length) turn.native = { provider: kind, content: reasoning };
  if (choice.finish_reason === "length") turn.cutOff = { kind: "max_tokens", detail: "The response hit the output limit", limit: true };
  if (choice.finish_reason === "content_filter") turn.cutOff = { kind: "refusal", detail: "The provider's content filter stopped the response" };
  // OpenAI can decline with the reason in `refusal`, empty content and finish_reason "stop".
  const refusal: unknown = choice.message.refusal;
  if (typeof refusal === "string" && refusal) turn.cutOff = { kind: "refusal", detail: refusal };
  return turn;
}

export class OpenAIProvider implements Provider {
  readonly id: string;
  // Release 12c plan, step 23 (QC answer 2): llamacpp's, and ollama's when its setting is there (A13).
  readonly ready?: (signal?: AbortSignal) => Promise<void>;
  #client: OpenAI;
  #meter?: Meter;
  #servers?: LocalServers;

  // With a budget (release 12a plan, step 11, as step 10 did for Anthropic), every attempt the SDK makes for complete()
  // goes through the request meter: its client sends through the meter's fetch, with the SDK's own retries as
  // installed. Without one, nothing is counted. `servers`, the launch's server object (release 12c plan, step 23),
  // gives llamacpp its address, needed (W119), and ollama its own when its setting is there, each plus /v1; then each
  // request first gets the server ready. An empty `model` is llamacpp alone, the one name with no colon, its id as
  // written.
  constructor(
    readonly kind: string,
    readonly model: string,
    budget?: Budget,
    servers?: LocalServers,
  ) {
    // hasOwn, so inherited names such as "constructor" are not taken for presets.
    const preset = Object.hasOwn(PRESETS, kind) ? PRESETS[kind] : undefined;
    if (!preset) throw new Error(`Unknown OpenAI-format provider "${kind}"`);
    const local = kind === "llamacpp" || kind === "ollama" ? kind : undefined;
    const address = local && servers?.address(local);
    if (local === "llamacpp" && !address) throw new Error(noServerSetting(shownFile()));
    // The SDK needs some key; Ollama and llama.cpp ignore it.
    const apiKey = preset.keyEnv ? process.env[preset.keyEnv] : "ollama";
    if (!apiKey) throw new Error(`Set ${preset.keyEnv} to use ${kind}`);
    this.id = model ? `${kind}:${model}` : kind;
    if (budget) this.#meter = new Meter(budget, this.id);
    const baseURL = address ? `${address}/v1` : preset.baseURL;
    this.#client = new OpenAI({ apiKey, baseURL, ...(this.#meter ? { fetch: this.#meter.fetch } : {}) });
    if (local && address) {
      this.#servers = servers;
      this.ready = (signal) => servers!.ready(local, signal ?? new AbortController().signal);
    }
  }

  // The request is fitted before the meter's run, as Anthropic's is (release 12a plan, step 10), so only the sending is
  // inside it. A local server is made ready first, unless the session just did for this request (madeReady), and
  // llamacpp alone's model name read then, before every request (answers.md item 65): neither is a request the budget
  // counts.
  async complete(req: CompletionRequest): Promise<Turn> {
    if (!req.madeReady) await this.ready?.(req.signal);
    const model = this.model || (await this.#served(req.signal));
    const { system, messages, tools } = req;
    const specs: ChatCompletionTool[] = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    const body = (prepared: Prepared) => ({
      model,
      messages: toOpenAI(system, messages, this.kind, prepared),
      ...(specs.length ? { tools: specs } : {}),
    });
    // The constructor took only PRESETS' names, each of which has its limits (a test checks every one).
    const sent = await fitted(req, LIMITS[this.kind as keyof typeof LIMITS], body);
    const send = (r: CompletionRequest) => this.#send(sent, r.signal);
    return this.#meter ? this.#meter.run(req, send) : send(req);
  }

  async #send(sent: ChatCompletionCreateParamsNonStreaming, signal: AbortSignal | undefined): Promise<Turn> {
    try {
      const res = await this.#client.chat.completions.create(sent, { signal });
      return fromOpenAI(res, this.kind);
    } catch (err) {
      // The timeout error is a subclass of the connection error, so it is checked first.
      if (err instanceof OpenAI.APIConnectionTimeoutError) {
        throw new Error(`${this.#client.baseURL} did not answer in time (${err.message}). Check your network, or that the server is running.`, { cause: err });
      }
      if (err instanceof OpenAI.APIConnectionError) {
        throw new Error(`Could not reach ${this.#client.baseURL} (${connectReason(err)}). Check the address, your network, or that the server is running.`, {
          cause: err,
        });
      }
      throw err;
    }
  }

  // OpenRouter's answer to a request over the window (release 8a plan, choice 20), as Task 1 recorded it: "status 400,
  // type none, code 400 (BadRequestError): This endpoint's maximum context length is 1050000 tokens. ...". Its code is
  // only the status again, so the message tells it apart. complete() throws the SDK's error as it came. The other kinds
  // never answer: no page names the OpenAI API's, Kimi's or Ollama's too-long error and no live test has seen one.
  tooLong(err: unknown): boolean {
    if (this.kind !== "openrouter" || !(err instanceof OpenAI.APIError) || err.status !== 400) return false;
    const message: unknown = (err.error as { message?: unknown } | undefined)?.message;
    return typeof message === "string" && message.startsWith("This endpoint's maximum context length is");
  }

  // The table is OpenAI's, so it answers only for openai leads at OpenAI's own address. Another address, set by
  // OPENAI_BASE_URL, may serve other models under the same names, as OpenRouter, Kimi and Ollama do. Null shows the tokens
  // in use. llamacpp's is its server's (release 12c plan, step 23).
  async contextWindow(signal?: AbortSignal): Promise<number | null> {
    if (this.kind === "llamacpp") return this.#size(signal ?? new AbortController().signal);
    if (this.kind !== "openai" || !/^https:\/\/api\.openai\.com\/v1\/?$/.test(this.#client.baseURL)) return null;
    return openaiWindow(this.model);
  }

  // The server's model list, at the client's address, with no key and outside the meter.
  #listed(signal?: AbortSignal) {
    return modelEntries(this.#client.baseURL, undefined, signal);
  }

  // llamacpp alone's model name: the first the server lists (answers.md item 65); with none, the request fails with
  // why: a list with no model in it says so (answers.md item 66), any other failure in the model list's words, and a
  // stop as it came.
  async #served(signal?: AbortSignal): Promise<string> {
    try {
      const first = (await this.#listed(signal))[0];
      if (first) return first.id;
      throw new Error("the server lists no model");
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(noModelName(reason(err)), { cause: err });
    }
  }

  // The listed `meta.n_ctx` of the entry named as the requests are (llamacpp alone: the first), asked only while the
  // server answers ready, so asking never starts it (step 22's look); unknown otherwise (answers.md item 65).
  async #size(signal: AbortSignal): Promise<number | null> {
    if (!(await this.#servers!.look("llamacpp", signal))) return null;
    try {
      const entries = await this.#listed(signal);
      const name = this.model || entries[0]?.id;
      const n: unknown = (entries.find((m) => m.id === name)?.meta as { n_ctx?: unknown } | undefined)?.n_ctx;
      return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
    } catch (err) {
      if (signal.aborted) throw err;
      return null;
    }
  }
}
