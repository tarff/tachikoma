import type { Effort } from "../providers/anthropic.js";
import type { Cache } from "../providers/pictures.js";

// The conversation format Tachikoma stores. No provider owns it; each adapter converts to and from it.

// Where the lead's commands run, as its system prompt and the setup note tell the model (system prompt plan, Task 1;
// design, "Git" and "Another setup"): the sandbox setting, the box's network, and which git line holds (prompt.ts,
// gitLine), as setupOf (clilib.ts) finds them.
export type Git = "repo" | "none" | "outside" | "copy";
// The network "sites" is the allowed sites' (8c-2b plan, Step 10); the list is not part of the setup (decision 16).
export type Setup =
  | { sandbox: "off"; git: Git }
  | { sandbox: "live" | "copy"; network: "on" | "off" | "sites"; git: Git };

export type Part =
  // `from: "tasks"`: text the session added for the lead, such as a background subagent's answer, not
  // something the user typed. `from: "hooks"`: text a hook handed the model, headed `<Event> hook:` (release 8b plan,
  // choice 6). `from: "server"`: text an MCP server supplied, a picked resource's or a prompt command's, sent after the
  // typed words and never part of them (release 8c plan, choice 34). `from: "note"`: a note the session added for the
  // model when the date or the setup changed since it was last told, never drawn, with `note`, what it told (system
  // prompt plan, Task 3; design, "Notes to the model"); and, with no `note`, the prompt of an until-done loop's later
  // round, which starts a turn on its own and holds the check's output, so it never counts as the user's words (release
  // 13a plan, step 12). `from: "memory"`: the close matches from long-term memory put
  // in front of a conversation's first message, not the user's words, never drawn and left out of /export (8d plan,
  // step 24; Q10). `from: "skill"`: a typed skill's text, sent after the typed `/name args` and never part of it, as a
  // prompt command's (release 10 plan, step 15; Q32 (a)); and the using-superpowers text at session start (step 20).
  // `from: "limits"`: the model's limits line (W55, W56) the session put last in a message a request of the turn then
  // reads, with the figures of that moment, saved with its message, never edited after, never drawn and left out of
  // /export (release 12a plan, step 25; A19).
  | {
      type: "text";
      text: string;
      from?: "tasks" | "hooks" | "server" | "note" | "memory" | "skill" | "limits";
      note?: { date: string } | { setup: Setup };
    }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; callId: string; output: string; isError: boolean }
  // A picture the user added, the original as read, kept in memory for the session (release 6 plan, choice 9); `id` is
  // its number, the N of its marker `[Image #N]` (release 6 design, "Pictures"). `from: "server"`: one an MCP server
  // supplied, such as a tool answer's, never part of the user's own words (release 8c plan, choice 34).
  | { type: "image"; id: number; mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: Buffer; from?: "server" };

export type ToolCall = Extract<Part, { type: "tool_call" }>;
export type ToolResult = Extract<Part, { type: "tool_result" }>;
export type Image = Extract<Part, { type: "image" }>;
export type Picture = Pick<Image, "mediaType" | "data">;

// A picture's marker, in the prompt and before the picture in each request (release 6 design, "Pictures").
export const marker = (id: number) => `[Image #${id}]`;

// The pictures of one request, by number, as that request sends them: shrunk to its provider's limits, or a note's
// text in a left-out picture's place (release 6 design, "What is sent, request by request"). A picture not in the map
// goes as it was read.
export type Prepared = ReadonlyMap<number, Picture | string>;

export interface Message {
  role: "user" | "assistant";
  parts: Part[];
  // The provider's own content for this turn, replayed unchanged when the same kind of provider leads
  // again. Anthropic needs this: thinking blocks must come back byte-identical.
  native?: { provider: string; content: unknown };
  // A reply's: the id of the lead that answered it, for /export, and saved with it (release 8a plan, choice 27). The
  // session never sends it to a provider.
  lead?: string;
}

// A message as a request carries it: without the reply's lead, which is the session's own (release 8a plan, choice 27),
// so no provider can send it on.
export function sent(m: Message): Message {
  if (m.lead === undefined) return m;
  const { lead: _, ...rest } = m;
  return rest;
}

// A history as a request carries it: each message as sent() makes it, a user message right after another joining it as
// more parts, so user and assistant messages alternate, every provider gets the same shape, and a resumed session joins
// them the same way. A prompt after a shortening between turns follows the new history's message so (release 8a plan,
// Task 12).
export function sentAll(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages.map(sent)) {
    const last = out.at(-1);
    if (m.role === "user" && last?.role === "user") out[out.length - 1] = { ...last, parts: [...last.parts, ...m.parts] };
    else out.push(m);
  }
  return out;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// What a reply was made under, for keepThinking: the system prompt and the tools as a set, sorted by name, as Anthropic
// binds them, so a new order is the same set and any change to a spec is another (claude-api skill, model-migration.md,
// "Breaking change 3").
export function madeUnder(system: string, tools: ToolSpec[]): string {
  return JSON.stringify([system, [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))]);
}

// Anthropic binds each thinking block to the system prompt, the set of tools and every message before it, and lets
// thinking be left out only as a leading run, oldest first. So a reply keeps its own content only in the trailing run of
// replies made under `now`: every reply at or before the last one made under anything else is sent without it, its
// words, calls and results kept, so nothing is ever left out from the middle (release 8c plan, Task 6b's quality review:
// the user's choice, "Drop older thinking"; release 8a design, "Before the build", check 2). `under` gives what a reply
// was made under. Only Anthropic's is left out: other providers' own content is not bound so, and some of
// them want a tool call's reasoning sent back with it. The live session and a resume both ask here, so they send the
// same (release 8c plan, choice 70: the outside review of PR #17, finding 1).
export function keepThinking(messages: Message[], under: (m: Message) => string | undefined, now: string): Message[] {
  const last = messages.findLastIndex((m) => m.role === "assistant" && under(m) !== now);
  return messages.map((m, i) => {
    if (i > last || m.native?.provider !== "anthropic") return m;
    const { native: _, ...rest } = m;
    return rest;
  });
}

// Token counts for one request. `input` excludes tokens read from or written to the prompt cache.
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Turn {
  parts: Part[];
  native?: Message["native"];
  usage: Usage;
  // Set when the model stopped before finishing: output limit, context limit or refusal. "window": the reply filled
  // Anthropic's context window (release 8a plan, choice 21). `limit`: it was a true output limit, not another early stop
  // the provider gives the same kind, for StopFailure's max_output_tokens (release 8e plan, step 10; "Early stop").
  cutOff?: { kind: "max_tokens" | "window" | "refusal"; detail: string; limit?: true };
  // Set when the provider itself handed the request to another model (Anthropic's fallback).
  fallbacks?: { from: string; to: string }[];
  servedBy?: string; // "<provider>:<model>" that actually answered, when not the one asked
  // Attempts by models that declined before this reply, each with its own usage; `usage` above covers
  // only the attempt that answered. `priceKnown` is false when whether it was billed is not known.
  declined?: { provider: string; usage: Usage; priceKnown: boolean }[];
  // The charge the provider reported for this reply, in US dollars (OpenRouter's), which the budget counts in place of
  // the list price (release 12a plan, step 9).
  cost?: number;
}

export interface CompletionRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  // The session's shrunk copies of its pictures, shared by every request it makes (providers/pictures.ts); a request
  // without one shrinks for itself alone.
  shrunk?: Cache;
  // Told when the request left out pictures to fit its provider's limit, `over` naming it: "Anthropic's 32 MB".
  leftOut?: (count: number, over: string) => void;
  // This provider's id, when it refused a request with pictures and the user said to send again without them: every
  // picture then goes as a note naming it, and none is shrunk (release 6 plan, Task 18).
  refusedBy?: string;
  // Anthropic's prompt cache (release 12b plan, step 5; design, section 6). Unset: the whole request is cached, as a
  // conversation's is. False: nothing is, for a request whose one message differs every time, so a cache of it would
  // never be read and would only add its write price (the lesson question, the skill offer and draft). `after`: one
  // mark after this text part of a user message and nowhere else, for the judge's request, whose instruction files'
  // part is the same on every check in a session while what follows it changes. Other providers send the same parts
  // with no mark.
  cache?: boolean | { after: Extract<Part, { type: "text" }> };
  // An optional request (the lesson question, the skill offer): the budget's refusal of it is not reported as hitting
  // the limit (release 12a plan, step 9; A10).
  optional?: boolean;
  // The session made the provider's server ready for this request right before its size lookup (Provider.ready), so
  // the provider does not ask again within it; a server gone since is then found by the next request (Codex review,
  // answers.md item 95 (1)). Every other caller leaves it out and keeps the provider's own check.
  madeReady?: boolean;
}

export interface Provider {
  readonly id: string; // "<provider>:<model>", e.g. "anthropic:claude-opus-5-5"
  complete(req: CompletionRequest): Promise<Turn>;
  contextWindow?(signal?: AbortSignal): Promise<number | null>; // the signal stops the lookup (review fixes plan, fix 5)
  // Gets a local server ready for a request: started when stopped, refused when it is another (release 12c plan, step
  // 23, QC answer 2). The session calls it right before a request's size lookup; llamacpp's and a set ollama's only.
  readonly ready?: (signal?: AbortSignal) => Promise<void>;
  setEffort?(effort: Effort | undefined): void; // Anthropic's only, as --effort is
  readonly effort?: Effort | undefined; // the effort in force, which hooks are sent (release 8b plan, Task 6); Anthropic's only
  // Whether `err`, as complete() threw it, says the request was too long for the model (release 8a plan, choice 20).
  tooLong?(err: unknown): boolean;
  // The provider's own count of the request's input tokens (release 8a plan, choice 19): Anthropic's only.
  countTokens?(req: CompletionRequest): Promise<number>;
}

// A provider's failure with the HTTP status it came with, so the session can tell a refused request (400) apart without
// reading the provider's words (release 6 plan, choice 10). The SDKs' own `APIError` carries `status` the same way.
// `code` is the provider's own code for it, kept so chatgpt.ts can tell a too-long request (release 8a plan, choice 20).
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Why a connection failed, for both SDKs. Their message is only "Connection error."; Node's fetch
// error ("fetch failed") holds the real reason, such as ECONNREFUSED or ENOTFOUND, further down its
// causes. For "localhost" that is an AggregateError with an empty message (one try per address), so
// its first try is used.
export function connectReason(err: Error): string {
  let found = err.message;
  const seen = new Set<unknown>([err]); // a chain that loops back on itself would never end
  for (let e: unknown = err.cause; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e instanceof AggregateError && e.errors[0] instanceof Error) found = e.errors[0].message;
    else if (e.message) found = e.message;
  }
  return found;
}
