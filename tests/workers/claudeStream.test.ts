import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { killTree } from "../../src/exec/local.js";
import { runArgs, TOOLS } from "../../src/workers/claudeArgs.js";
import { type ClaudeEvent, type ClaudeResult, claudeStream } from "../../src/workers/claudeStream.js";
import { tempDir } from "../helpers.js";

// Release 12c plan, step 4: the reader of Claude Code's ordinary output, on the fixtures (shapes from the design's
// checks, made-up values) and on the stand-in `claude`'s real output in each of its modes.

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const STANDIN = path.resolve("tests/standin/claude.mjs");
// The stand-in's made-up key (FAKE_KEY in tests/standin/claude.mjs).
const FAKE_KEY = "made-up-key-for-the-claude-stand-in";

// Reads text given in chunks; the events in order, and what end() gave.
function read(chunks: string[]) {
  const events: ClaudeEvent[] = [];
  const stream = claudeStream((e) => events.push(e));
  for (const chunk of chunks) stream.add(chunk);
  return { events, end: stream.end() };
}
const fixture = (name: string) => readFileSync(path.join(FIXTURES, name), "utf8");
const kinds = (events: ClaudeEvent[]) => events.map((e) => e.kind);
const start = (events: ClaudeEvent[]) => events.find((e) => e.kind === "start");
const resultOf = (end: ClaudeResult | "no result") => {
  if (end === "no result") throw new Error("expected a result");
  return end;
};

describe("claudeStream on the fixtures", () => {
  it("reads a whole run: start-up, messages, a tool call and its result, the rate-limit figures and the result", () => {
    const { events, end } = read([fixture("stream-success.txt")]);
    expect(kinds(events)).toEqual(["start", "message", "message", "rateLimit", "toolResult", "message", "result"]);
    expect(events[0]).toEqual({ kind: "start", tools: ["Glob", "Grep", "Read"], mcpServers: [] });
    expect(events[1]).toEqual({ kind: "message", text: ["I will read hello.txt."], toolCalls: [] });
    expect(events[2]).toEqual({
      kind: "message",
      text: [],
      toolCalls: [{ id: "toolu_made_up", name: "Read", input: { file_path: "hello.txt" } }],
    });
    expect(events[3]).toEqual({ kind: "rateLimit", fiveHour: 0.125, sevenDay: 0.75 });
    expect(events[4]).toEqual({ kind: "toolResult", id: "toolu_made_up", isError: false, text: "1\thello world\n2\t" });
    expect(events[5]).toEqual({ kind: "message", text: ["hello"], toolCalls: [] });
    expect(end).toEqual({
      kind: "result",
      answer: "hello",
      isError: false,
      errors: [],
      cost: 0.0012,
      turns: 2,
      tokens: { input: 4, output: 20, cacheRead: 9000, cacheWrite: 300 },
    });
    expect(events[6]).toEqual(end);
  });

  it("reads the money-cap stop as an error that still carries its cost", () => {
    const { end } = read([fixture("stream-budget.txt")]);
    expect(end).toEqual({
      kind: "result",
      isError: true,
      errors: ["Reached maximum budget ($0.0001)"],
      cost: 0.0006,
      turns: 1,
      tokens: { input: 2, output: 3, cacheRead: 100, cacheWrite: 0 },
    });
  });

  it("reads the MCP servers by name", () => {
    const { events } = read([fixture("stream-mcp.txt")]);
    expect(events).toEqual([
      {
        kind: "start",
        tools: ["Glob", "Grep", "Read"],
        mcpServers: ["made-up connector one", "made-up connector two"],
      },
    ]);
  });

  it("passes over junk, other kinds and a line cut short, never as a start-up event, and gives no result", () => {
    const { events, end } = read([fixture("stream-junk.txt")]);
    expect(events).toEqual([]);
    expect(end).toBe("no result");
  });

  it("reads a line split across two chunks once, at every place it can be split", () => {
    const text = fixture("stream-success.txt");
    const whole = read([text]);
    for (let at = 1; at < text.length; at++) {
      expect(read([text.slice(0, at), text.slice(at)])).toEqual(whole);
    }
    expect(read([...text])).toEqual(whole);
  });

  it("reads a last line with no line ending once the output ends", () => {
    const line = fixture("stream-budget.txt").trimEnd().split(/\r?\n/).at(-1)!;
    expect(resultOf(read([line]).end).cost).toBe(0.0006);
  });
});

describe("claudeStream on single lines", () => {
  const init = (over: Record<string, unknown>) =>
    JSON.stringify({ type: "system", subtype: "init", tools: ["Read"], mcp_servers: [], ...over });
  const startOf = (line: string) => read([`${line}\n`]).events;
  const costOf = (cost: string) =>
    resultOf(read([`{"type":"result","subtype":"success","is_error":false,"total_cost_usd":${cost}}\n`]).end).cost;

  it("marks a missing tool list, one not a list and one holding a name that is not text as not well-formed", () => {
    for (const tools of [undefined, "Read,Glob,Grep", { Read: true }, null, ["Read", 1]]) {
      expect(startOf(init({ tools }))).toEqual([{ kind: "start", tools: "malformed", mcpServers: [] }]);
    }
  });

  it("marks a missing MCP list and one not a list as not well-formed", () => {
    for (const mcp_servers of [undefined, {}, "none", null]) {
      expect(startOf(init({ mcp_servers }))).toEqual([{ kind: "start", tools: ["Read"], mcpServers: "malformed" }]);
    }
  });

  // An entry's shape was never measured (answers.md, 20 and 25): any list is read as one, each entry by its text name,
  // or null when it has none; an empty name is none (answers.md, 26).
  it("reads an MCP list whatever its entries hold, null for an entry with no text name", () => {
    const mcp_servers = [{ status: "connected" }, "made-up", { name: "made-up one" }, { name: 7 }, null, { name: "" }];
    const mcpServers = [null, null, "made-up one", null, null, null];
    expect(startOf(init({ mcp_servers }))).toEqual([{ kind: "start", tools: ["Read"], mcpServers }]);
  });

  it("reads a cost only when it is a finite number of zero or more", () => {
    expect(costOf("0")).toBe(0);
    expect(costOf("0.5")).toBe(0.5);
    for (const bad of ["-0.0012", '"0.0012"', "1e999", "-1e999", "null", "true", "[0.1]"]) {
      expect(costOf(bad)).toBe("not reported");
    }
    expect(resultOf(read(['{"type":"result","is_error":false}\n']).end).cost).toBe("not reported");
  });

  it("counts a result as an error unless is_error is false", () => {
    const flag = (isError: string) =>
      resultOf(read([`{"type":"result","is_error":${isError},"result":"x"}\n`]).end).isError;
    expect(flag("false")).toBe(false);
    for (const other of ["true", "null", '"false"', "0"]) expect(flag(other)).toBe(true);
    expect(resultOf(read(['{"type":"result","result":"x"}\n']).end).isError).toBe(true);
  });

  it("keeps only text answers and error messages", () => {
    const { end } = read(['{"type":"result","is_error":true,"result":7,"errors":["one",2,"two"]}\n']);
    expect(end).toEqual({ kind: "result", isError: true, errors: ["one", "two"], cost: "not reported" });
  });

  it("gives the last result when there is more than one", () => {
    const line = (answer: string) => `{"type":"result","is_error":false,"result":"${answer}"}\n`;
    expect(resultOf(read([line("first"), line("second")]).end).answer).toBe("second");
  });

  it("reads model output whatever its content, so it is never missed", () => {
    expect(read(['{"type":"assistant"}\n', '{"type":"assistant","message":{"content":"text"}}\n']).events).toEqual([
      { kind: "message", text: [], toolCalls: [] },
      { kind: "message", text: [], toolCalls: [] },
    ]);
  });

  it("reads a rate-limit event's figures only when they are finite numbers", () => {
    const event = (windows: unknown) =>
      read([`${JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: windows } })}\n`]).events;
    expect(event({ five_hour: { utilization: 0 }, seven_day: { utilization: 1 } })).toEqual([
      { kind: "rateLimit", fiveHour: 0, sevenDay: 1 },
    ]);
    expect(event({ five_hour: { utilization: "0.5" } })).toEqual([{ kind: "rateLimit" }]);
    expect(event(undefined)).toEqual([{ kind: "rateLimit" }]);
  });

  it("reads a tool result given as a list of text parts, and its error flag", () => {
    const parts = [{ type: "text", text: "a" }, { type: "text", text: "b" }];
    const done = { type: "tool_result", tool_use_id: "t1", is_error: true, content: parts };
    const user = { type: "user", message: { content: [done] } };
    expect(read([`${JSON.stringify(user)}\n`]).events).toEqual([
      { kind: "toolResult", id: "t1", isError: true, text: "a\nb" },
    ]);
  });

  it("reads each tool result of one message", () => {
    const part = (id: string) => ({ type: "tool_result", tool_use_id: id, content: id });
    const user = { type: "user", message: { content: [part("t1"), { type: "text", text: "x" }, part("t2")] } };
    expect(read([`${JSON.stringify(user)}\n`]).events).toEqual([
      { kind: "toolResult", id: "t1", isError: false, text: "t1" },
      { kind: "toolResult", id: "t2", isError: false, text: "t2" },
    ]);
  });
});

// Starts the stand-in as a whole run starts it: its own process group off Windows, as src/exec/local.ts starts
// commands, no input. Whatever is still running when the test ends is killed then.
function standIn(args: string[], env: Record<string, string | undefined>, cwd: string) {
  const theirs = /^(anthropic_api_key|tachi_test_standin_claude.*)$/i;
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !theirs.test(k)));
  const child = spawn(process.execPath, [STANDIN, ...args], {
    cwd,
    env: { ...own, ...env },
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) killTree(child);
  });
  const events: ClaudeEvent[] = [];
  let onEvent: ((e: ClaudeEvent) => void) | undefined;
  const stream = claudeStream((e) => {
    events.push(e);
    onEvent?.(e);
  });
  let err = "";
  let raw = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => {
    raw += d;
    stream.add(d);
  });
  child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
  const done = new Promise<{ code: number | null; end: ClaudeResult | "no result" }>((resolve) =>
    child.on("close", (code) => resolve({ code, end: stream.end() })),
  );
  const on = (f: (e: ClaudeEvent) => void) => (onEvent = f);
  return { child: child as ChildProcess, events, done, err: () => err, raw: () => raw, on };
}

const reader = runArgs({ kind: "reader", task: "Read hello.txt" });
const AUTH_ARGS = ["auth", "status", "--json"];
const READER_TOOLS = [...TOOLS.reader].sort();
async function runMode(mode: string, args = reader) {
  const dir = tempDir("tachi-claude-");
  const s = standIn(args, { TACHI_TEST_STANDIN_CLAUDE: mode }, dir);
  return { ...s, ...(await s.done) };
}

describe("claudeStream on the stand-in's output", () => {
  it("a plain success: the tool list it was given, no MCP servers, the answer and a cost", async () => {
    const r = await runMode("");
    expect(r.code).toBe(0);
    expect(kinds(r.events)).toEqual(["start", "message", "result"]);
    expect(start(r.events)).toEqual({ kind: "start", tools: READER_TOOLS, mcpServers: [] });
    expect(resultOf(r.end)).toMatchObject({ answer: "hello", isError: false, cost: 0.0012 });
  });

  it("talk: its own text, a tool call and its result, then the answer", async () => {
    const r = await runMode("talk");
    expect(kinds(r.events)).toEqual(["start", "message", "message", "toolResult", "message", "result"]);
    expect(r.events[2]).toMatchObject({ toolCalls: [{ name: "Read", input: { file_path: "hello.txt" } }] });
    expect(resultOf(r.end)).toMatchObject({ answer: "hello", turns: 2 });
  });

  it("extra-tool, mcp-server and mcp-tool: read exactly as given", async () => {
    const extra = [...READER_TOOLS, "WebFetch"].sort();
    expect(start((await runMode("extra-tool")).events)).toEqual({ kind: "start", tools: extra, mcpServers: [] });
    const server = { kind: "start", tools: READER_TOOLS, mcpServers: ["made-up server"] };
    expect(start((await runMode("mcp-server")).events)).toEqual(server);
    const mcp = [...READER_TOOLS, "mcp__made_up__lookup"];
    expect(start((await runMode("mcp-tool")).events)).toEqual({ kind: "start", tools: mcp, mcpServers: [] });
  });

  it("no-tools, tools-not-list and mcp-not-list: not well-formed", async () => {
    expect(start((await runMode("no-tools")).events)).toEqual({ kind: "start", tools: "malformed", mcpServers: [] });
    const notList = { kind: "start", tools: "malformed", mcpServers: [] };
    expect(start((await runMode("tools-not-list")).events)).toEqual(notList);
    const mcpNotList = { kind: "start", tools: READER_TOOLS, mcpServers: "malformed" };
    expect(start((await runMode("mcp-not-list")).events)).toEqual(mcpNotList);
  });

  it("output-first: the model's message comes before the start-up event", async () => {
    expect(kinds((await runMode("output-first")).events)).toEqual(["message", "start", "result"]);
  });

  it("no-start: a result with no start-up event", async () => {
    const r = await runMode("no-start");
    expect(kinds(r.events)).toEqual(["result"]);
  });

  it("error: an error result and exit 1", async () => {
    const r = await runMode("error");
    expect(r.code).toBe(1);
    expect(resultOf(r.end)).toMatchObject({ answer: "Made-up API error", isError: true, cost: 0 });
  });

  it("budget: the money-cap stop names the cap it was given and carries its cost", async () => {
    const r = await runMode("budget", runArgs({ kind: "reader", task: "t", cap: UNITS_PER_DOLLAR / 20 }));
    expect(r.code).toBe(1);
    expect(resultOf(r.end)).toEqual({
      kind: "result",
      isError: true,
      errors: ["Reached maximum budget ($0.05)"],
      cost: 0.0006,
      turns: 1,
      tokens: { input: 4, output: 20, cacheRead: 9000, cacheWrite: 300 },
    });
  });

  it("no-result: no result line gives no result", async () => {
    const r = await runMode("no-result");
    expect(r.code).toBe(1);
    expect(r.end).toBe("no result");
  });

  it("each bad cost is not reported", async () => {
    for (const mode of ["cost-negative", "cost-not-number", "cost-not-finite"]) {
      expect(resultOf((await runMode(mode)).end).cost).toBe("not reported");
    }
  });

  it("flood: more error output than the cut, none of it read, and no result", async () => {
    const r = await runMode("flood");
    expect(r.code).toBe(1);
    expect(r.err().length).toBeGreaterThan(MAX_TOOL_OUTPUT);
    expect(kinds(r.events)).toEqual(["start"]);
    expect(r.end).toBe("no result");
  });

  it("split-line: error output in the middle of a JSON line does not spoil the line", async () => {
    const r = await runMode("split-line");
    expect(r.err()).toBe("made-up error output\n");
    expect(kinds(r.events)).toEqual(["start", "message", "result"]);
    expect(start(r.events)).toEqual({ kind: "start", tools: READER_TOOLS, mcpServers: [] });
  });

  it("rate-limit: the 5-hour and 7-day figures", async () => {
    const r = await runMode("rate-limit");
    expect(r.events.find((e) => e.kind === "rateLimit")).toEqual({ kind: "rateLimit", fiveHour: 0.25, sevenDay: 0.5 });
  });

  it("writer: writes the named file in its working folder before answering", async () => {
    const dir = tempDir("tachi-claude-");
    const env = { TACHI_TEST_STANDIN_CLAUDE: "writer", TACHI_TEST_STANDIN_CLAUDE_FILE: "note.txt" };
    const s = standIn(runArgs({ kind: "hostWriter", task: "t" }), env, dir);
    const r = await s.done;
    expect(readFileSync(path.join(dir, "note.txt"), "utf8")).toBe("made-up text\n");
    expect(resultOf(r.end).answer).toBe("done");
    // The tool call and its result name the file by its full path, as the real program's do (check-d-out.txt, D1 P2).
    const call = s.events.flatMap((e) => (e.kind === "message" ? e.toolCalls : []))[0]!;
    const written = (call.input as { file_path: string }).file_path;
    expect(path.isAbsolute(written)).toBe(true);
    expect(realpathSync(written)).toBe(realpathSync(path.join(dir, "note.txt")));
    const done = s.events.find((e) => e.kind === "toolResult");
    expect(done).toMatchObject({ text: `File created successfully at: ${written} ` +
      "(file state is current in your context \u2014 no need to Read it back)" });
  });

  it("wait-file: writes its own text, then answers only once the named file appears", async () => {
    const dir = tempDir("tachi-claude-");
    const release = path.join(dir, "release");
    const s = standIn(reader, { TACHI_TEST_STANDIN_CLAUDE: "wait-file", TACHI_TEST_STANDIN_CLAUDE_FILE: release }, dir);
    s.on((e) => {
      if (e.kind === "message" && !existsSync(release)) {
        expect(kinds(s.events)).toEqual(["start", "message"]);
        writeFileSync(release, "");
      }
    });
    const r = await s.done;
    expect(r.code).toBe(0);
    expect(kinds(s.events)).toEqual(["start", "message", "message", "result"]);
  });

  it("child: writes its child's process id, then runs until its tree is killed", async () => {
    const dir = tempDir("tachi-claude-");
    const pidFile = path.join(dir, "pid");
    const s = standIn(reader, { TACHI_TEST_STANDIN_CLAUDE: "child", TACHI_TEST_STANDIN_CLAUDE_FILE: pidFile }, dir);
    const told = new Promise<void>((resolve) => s.on((e) => e.kind === "message" && resolve()));
    await told;
    const pid = Number(readFileSync(pidFile, "utf8"));
    // Running: off Windows a process that has ended but is not yet collected (state Z in /proc) is not running.
    const alive = () => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      if (process.platform !== "linux") return true;
      try {
        return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] !== "Z";
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    onTestFinished(() => {
      if (alive()) process.kill(pid);
    });
    killTree(s.child);
    // The child holds the stand-in's error output open, so its close comes only once the child has ended too.
    const r = await s.done;
    expect(alive()).toBe(false);
    expect(r.end).toBe("no result");
    expect(kinds(s.events)).toEqual(["start", "message"]);
  });

  it("a mode that needs the named file, with none named, says so and exits 2", async () => {
    const modes = [["child", reader], ["wait-file", reader], ["writer", reader], ["auth-held", AUTH_ARGS]] as const;
    for (const [mode, args] of modes) {
      const r = await runMode(mode, args);
      expect(r.code).toBe(2);
      expect(r.err()).toBe(`the stand-in claude's mode "${mode}" needs TACHI_TEST_STANDIN_CLAUDE_FILE\n`);
      expect(r.raw()).toBe("");
    }
  });

  it("an unknown mode is refused, so a test's typo cannot pass as a success", async () => {
    const r = await runMode("made-up-mode");
    expect(r.code).toBe(2);
    expect(r.events).toEqual([]);
  });
});

describe("the stand-in's log", () => {
  type Line = { args: string[]; cwd: string; env: string[]; fakeKey: string };
  async function logged(key: string | undefined) {
    const dir = tempDir("tachi-claude-");
    const log = path.join(dir, "log.jsonl");
    const r = await standIn(reader, { TACHI_TEST_STANDIN_CLAUDE_LOG: log, ANTHROPIC_API_KEY: key }, dir).done;
    expect(r.code).toBe(0);
    const text = readFileSync(log, "utf8");
    // Checked as true or false, so a failure can never print a value.
    expect(key !== undefined && text.includes(key)).toBe(false);
    const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l) as Line);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.args).toEqual(reader);
    expect(realpathSync(lines[0]!.cwd)).toBe(realpathSync(dir));
    expect(lines[0]!.env).toContain("TACHI_TEST_STANDIN_CLAUDE_LOG");
    return lines[0]!;
  }

  it("says yes for the made-up key, by name only", async () => {
    const line = await logged(FAKE_KEY);
    expect(line.fakeKey).toBe("yes");
    expect(line.env).toContain("ANTHROPIC_API_KEY");
  });

  it("says no for another key, and no with none", async () => {
    expect((await logged("another-made-up-key")).fakeKey).toBe("no");
    const none = await logged(undefined);
    expect(none.fakeKey).toBe("no");
    expect(none.env.some((n) => n.toUpperCase() === "ANTHROPIC_API_KEY")).toBe(false);
  });
});

describe("the stand-in's auth status --json", () => {
  const auth = (mode: string) => runMode(mode, AUTH_ARGS);
  const answer = async (mode: string) => {
    const r = await auth(mode);
    expect(r.code).toBe(0);
    return JSON.parse(r.raw());
  };

  it("answers each of Part D's sign-ins", async () => {
    const plan = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" };
    const madeUp = { email: "made-up-user@example.com", orgName: "Made-up Organisation" };
    expect(await answer("")).toMatchObject({ ...plan, ...madeUp });
    expect(await answer("auth-plan")).toMatchObject({ ...plan, ...madeUp });
    // Only the fields the design's checks show (check-d-out.txt, D2 A2a), and the made-up email and organisation.
    const fields = ["loggedIn", "authMethod", "apiProvider", "subscriptionType", "planTier", "email", "orgName"];
    expect(Object.keys(await answer("auth-plan")).sort()).toEqual(fields.sort());
    const key = { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" };
    expect(await answer("auth-api-key")).toEqual(key);
    const token = { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" };
    expect(await answer("auth-oauth-token")).toEqual(token);
    expect(await answer("auth-bedrock")).toEqual({ loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" });
    // Signed out, exit code 1, as the real program answered in release 12c step 26.
    const out = await auth("auth-logged-out");
    expect(out.code).toBe(1);
    expect(JSON.parse(out.raw())).toMatchObject({ loggedIn: false });
    expect(await answer("auth-no-logged-in")).not.toHaveProperty("loggedIn");
    expect(await answer("auth-no-method")).not.toHaveProperty("authMethod");
    expect(await answer("talk")).toMatchObject({ authMethod: "claude.ai" });
  });

  it("not JSON: a first line with the made-up email and organisation, then text that is not JSON", async () => {
    const r = await auth("auth-not-json");
    expect(r.code).toBe(0);
    expect(() => JSON.parse(r.raw())).toThrow();
    expect(r.raw().split("\n")[0]).toContain("made-up-user@example.com");
    expect(r.raw().split("\n")[0]).toContain("Made-up Organisation");
  });

  it("a failed run: exit 1 and nothing printed", async () => {
    const r = await auth("auth-fail");
    expect(r.code).toBe(1);
    expect(r.raw()).toBe("");
  });

  it("held: answers only once the named file appears", async () => {
    const dir = tempDir("tachi-claude-");
    const release = path.join(dir, "release");
    const env = { TACHI_TEST_STANDIN_CLAUDE: "auth-held", TACHI_TEST_STANDIN_CLAUDE_FILE: release };
    const s = standIn(AUTH_ARGS, env, dir);
    s.child.stderr!.once("data", () => {
      expect(s.raw()).toBe("");
      writeFileSync(release, "");
    });
    const r = await s.done;
    expect(r.code).toBe(0);
    expect(JSON.parse(s.raw())).toMatchObject({ authMethod: "claude.ai" });
  });

  it("a run in an auth mode is a plain success", async () => {
    const r = await runMode("auth-api-key");
    expect(r.code).toBe(0);
    expect(kinds(r.events)).toEqual(["start", "message", "result"]);
  });

  // Release 12c plan, step 18's review (answers.md, answer 45): TACHI_TEST_STANDIN_CLAUDE_AUTH picks the sign-in answer
  // apart from the run's mode; a value that is no sign-in mode is the test's mistake, at any start, so a typo cannot
  // pass as the plan's answer.
  it("answers in the sign-in mode TACHI_TEST_STANDIN_CLAUDE_AUTH names, and refuses a value that is none", async () => {
    const dir = tempDir("tachi-claude-");
    const key = standIn(AUTH_ARGS, { TACHI_TEST_STANDIN_CLAUDE: "no-result", TACHI_TEST_STANDIN_CLAUDE_AUTH: "auth-api-key" }, dir);
    expect([(await key.done).code, JSON.parse(key.raw()).authMethod]).toEqual([0, "api_key"]);
    for (const [value, args] of [["auth-made-up", AUTH_ARGS], ["no-result", AUTH_ARGS], ["auth-made-up", reader]] as const) {
      const s = standIn(args, { TACHI_TEST_STANDIN_CLAUDE_AUTH: value }, dir);
      const r = await s.done;
      expect([r.code, s.err(), s.raw()]).toEqual([2, `the stand-in claude has no sign-in mode "${value}"\n`, ""]);
    }
  });
});
