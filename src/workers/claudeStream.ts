import type { Usage } from "../core/types.js";
import { lineSplitter } from "../sandbox/docker.js";

// The reader of a Claude Code run's ordinary output (release 12c plan, step 4): `--output-format stream-json
// --verbose` gives one JSON event a line, in the shapes the design's checks recorded (check-a2-out.txt,
// check-a3-out.txt, check-d-out.txt in the design notes). Its error output never comes here.

// The start-up event's tool list and MCP servers, each as read, or "malformed" when missing or not a list (the tools:
// not a list of names): missing or malformed evidence is never read as permission (release 12c plan, A6). An MCP
// server's shape was never measured, so any list is read as one, each entry by its text name, or null when it has none
// or an empty one (answers.md, 20, 25 and 26).
export type ClaudeEvent =
  | { kind: "start"; tools: string[] | "malformed"; mcpServers: (string | null)[] | "malformed" }
  | { kind: "message"; text: string[]; toolCalls: { id: string; name: string; input: unknown }[] }
  | { kind: "toolResult"; id: string; isError: boolean; text: string }
  | { kind: "rateLimit"; fiveHour?: number; sevenDay?: number }
  | ClaudeResult;

// The run's result. Anything but `is_error` false is an error; the cost only when it is a finite number of zero or
// more.
export interface ClaudeResult {
  kind: "result";
  answer?: string;
  isError: boolean;
  errors: string[];
  cost: number | "not reported";
  turns?: number;
  tokens?: Usage;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const count = (v: unknown): number | undefined => (finite(v) && v >= 0 ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const texts = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");
const text = (v: unknown): string => (typeof v === "string" ? v : "");

function names(v: unknown, name: (x: unknown) => unknown): string[] | "malformed" {
  if (!Array.isArray(v)) return "malformed";
  const got = v.map(name);
  return got.every((x): x is string => typeof x === "string") ? got : "malformed";
}

function tokens(v: unknown): Usage | undefined {
  if (!isObject(v)) return undefined;
  return {
    input: count(v.input_tokens) ?? 0,
    output: count(v.output_tokens) ?? 0,
    cacheRead: count(v.cache_read_input_tokens) ?? 0,
    cacheWrite: count(v.cache_creation_input_tokens) ?? 0,
  };
}

function result(e: Json): ClaudeResult {
  const r: ClaudeResult = {
    kind: "result",
    isError: e.is_error !== false,
    errors: texts(e.errors),
    cost: count(e.total_cost_usd) ?? "not reported",
  };
  if (typeof e.result === "string") r.answer = e.result;
  const turns = count(e.num_turns);
  if (turns !== undefined) r.turns = turns;
  const used = tokens(e.usage);
  if (used) r.tokens = used;
  return r;
}

// One line's events: none for a line that is not JSON or of a kind not read here, one for each tool result.
function events(line: string): ClaudeEvent[] {
  let e: unknown;
  try {
    e = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(e)) return [];
  if (e.type === "system" && e.subtype === "init") {
    return [
      {
        kind: "start",
        tools: names(e.tools, (t) => t),
        mcpServers: Array.isArray(e.mcp_servers)
          ? e.mcp_servers.map((s) => (isObject(s) && typeof s.name === "string" && s.name !== "" ? s.name : null))
          : "malformed",
      },
    ];
  }
  // Model output whatever its content, so none is missed.
  if (e.type === "assistant") {
    const content = list(isObject(e.message) ? e.message.content : undefined).filter(isObject);
    return [
      {
        kind: "message",
        text: content.flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : [])),
        toolCalls: content
          .filter((c) => c.type === "tool_use")
          .map((c) => ({ id: text(c.id), name: text(c.name), input: c.input })),
      },
    ];
  }
  if (e.type === "user") {
    const content = list(isObject(e.message) ? e.message.content : undefined).filter(isObject);
    return content
      .filter((c) => c.type === "tool_result")
      .map((done) => {
        const parts = list(done.content).filter(isObject).flatMap((c) => texts([c.text]));
        const output = typeof done.content === "string" ? done.content : parts.join("\n");
        return { kind: "toolResult", id: text(done.tool_use_id), isError: done.is_error === true, text: output };
      });
  }
  if (e.type === "rate_limit_event") {
    const info = isObject(e.rate_limit_info) ? e.rate_limit_info : {};
    const windows = isObject(info.unifiedWindows) ? info.unifiedWindows : {};
    const figure = (w: unknown) => (isObject(w) && finite(w.utilization) ? w.utilization : undefined);
    const r: ClaudeEvent = { kind: "rateLimit" };
    const fiveHour = figure(windows.five_hour);
    const sevenDay = figure(windows.seven_day);
    if (fiveHour !== undefined) r.fiveHour = fiveHour;
    if (sevenDay !== undefined) r.sevenDay = sevenDay;
    return [r];
  }
  if (e.type === "result") return [result(e)];
  return [];
}

// Ordinary output given as it comes, in any chunks; each event is handed on in order. `end` reads a last line with no
// line ending and gives the last result read, or "no result".
export function claudeStream(onEvent: (event: ClaudeEvent) => void) {
  let last: ClaudeResult | undefined;
  const lines = lineSplitter((line) => {
    for (const e of events(line)) {
      if (e.kind === "result") last = e;
      onEvent(e);
    }
  });
  return {
    add: (text: string) => lines.add(text),
    end(): ClaudeResult | "no result" {
      lines.end();
      return last ?? "no result";
    },
  };
}
