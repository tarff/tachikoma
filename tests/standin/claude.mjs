// The stand-in `claude` (release 12c plan, step 4), started as `node tests/standin/claude.mjs <arguments>`. It prints,
// line by line, the shapes the real program printed in the design's checks (check-a2-out.txt, check-a3-out.txt and
// check-d-out.txt in the design notes): the same field names and structure, with made-up values only.
//
// TACHI_TEST_STANDIN_CLAUDE picks what a run (`-p ...`) does:
//   (unset)          a plain success
//   talk             writes some text of its own, calls a tool, reads its result, then answers
//   extra-tool       a start-up event with a tool it was not given
//   mcp-server       a start-up event with an MCP server
//   mcp-tool         a start-up event with an `mcp__` tool
//   no-tools         a start-up event with no tool list
//   tools-not-list   a start-up event whose tool list is not a list
//   mcp-not-list     a start-up event whose MCP list is not a list
//   output-first     model output before any start-up event
//   no-start         a result with no start-up event at all
//   error            an error result (`is_error` true), exit 1
//   budget           the money-cap stop (`error_max_budget_usd`, "Reached maximum budget"), exit 1
//   no-result        an exit with no result line
//   cost-negative, cost-not-number, cost-not-finite   a result whose cost is one of those
//   flood            more error output than MAX_TOOL_OUTPUT characters, then an exit with no result
//   split-line       a line of error output written in the middle of a JSON line of ordinary output
//   child            starts a child of its own, writes the child's process id to the file the test names, and waits
//                    until killed
//   wait-file        writes its own text, then waits until the file the test names appears, then answers
//   writer           writes the file the test names in its working folder, then answers
//   rate-limit       a rate-limit event with the 5-hour and 7-day figures
// and what `auth status --json` answers, each answer of Part D's table (a run mode answers as `auth-plan`):
//   auth-plan (also unset)  the plan's sign-in, with a made-up email and organisation
//   auth-api-key, auth-oauth-token, auth-bedrock, auth-logged-out
//                       a key, a token, Bedrock, not logged in (exit 1, as the real program answered when signed out
//                       in release 12c step 26)
//   auth-not-json       a first line holding the made-up email and organisation, then text that is not JSON
//   auth-no-logged-in   JSON with `loggedIn` missing
//   auth-no-method      JSON with `authMethod` missing
//   auth-fail           exit code 1 with nothing printed
//   auth-held           a line of error output, then held open until the file the test names appears, then the plan's
//                       answer
// A run in an auth mode is a plain success. Any other mode is the test's mistake: said on error output, exit 2.
// TACHI_TEST_STANDIN_CLAUDE_AUTH, when set, is the mode `auth status` answers in, the run keeping
// TACHI_TEST_STANDIN_CLAUDE's, so a run mode can follow a sign-in other than the plan's (release 12c plan, step 18). A
// value that is no auth mode is the test's mistake, at any start: said on error output, exit 2.
//
// TACHI_TEST_STANDIN_CLAUDE_FILE names the file of the "child", "wait-file", "writer" and "auth-held" modes; with none
// named, those modes say so on error output and exit 2. "writer" writes that file (a relative name in its working
// folder) and names it by its full path, as the real program does. Waits end only on that file or a kill: no timer of
// its own.
// When TACHI_TEST_STANDIN_CLAUDE_LOG names a file, each start appends one JSON line to it: its arguments, its working
// folder, the names of its environment variables, and whether ANTHROPIC_API_KEY equals FAKE_KEY ("yes" or "no"), never
// a value. Its own variable: the Docker stand-in writes to TACHI_TEST_STANDIN_LOG (tests/standin/docker.mjs).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, watch, writeFileSync } from "node:fs";
import path from "node:path";

// The tests' made-up key, the same text in each test that gives it.
const FAKE_KEY = "made-up-key-for-the-claude-stand-in";
// The cut for program output (MAX_TOOL_OUTPUT in src/exec/executor.ts); a test checks the flood passes it.
const MAX_TOOL_OUTPUT = 30_000;

const mode = process.env.TACHI_TEST_STANDIN_CLAUDE ?? "";
const authMode = process.env.TACHI_TEST_STANDIN_CLAUDE_AUTH || mode;
const file = process.env.TACHI_TEST_STANDIN_CLAUDE_FILE;
const args = process.argv.slice(2);
const log = process.env.TACHI_TEST_STANDIN_CLAUDE_LOG;
if (log) {
  const fakeKey = process.env.ANTHROPIC_API_KEY === FAKE_KEY ? "yes" : "no";
  const env = Object.keys(process.env).sort();
  appendFileSync(log, `${JSON.stringify({ args, cwd: process.cwd(), env, fakeKey })}\n`);
}

const write = (stream, text) => new Promise((resolve) => stream.write(text, resolve));
// One line of ordinary output: an event, or a line already written as JSON.
const out = (event) => write(process.stdout, `${typeof event === "string" ? event : JSON.stringify(event)}\n`);
const err = (text) => write(process.stderr, text);
// Blocks for good: only a kill ends it.
const FOREVER = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)";
const forever = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
// Resolves once `name` is there, told by a watch on its folder, looked at once more after the watch starts.
function appears(name) {
  return new Promise((resolve) => {
    const watcher = watch(path.dirname(name), () => look());
    const look = () => {
      if (!existsSync(name)) return;
      watcher.close();
      resolve();
    };
    look();
  });
}

const AUTH = {
  // The fields the design's checks kept (check-d-out.txt, D2 A2a), and two made-up extras, an email and an
  // organisation, for the tests that show the answer's own text is never shown (release 12c plan, step 5). The real
  // answer has both names (check-a1-out.txt lists its field names); their values here are invented.
  "auth-plan": {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    subscriptionType: "made-up-subscription",
    planTier: "made-up-tier",
    email: "made-up-user@example.com",
    orgName: "Made-up Organisation",
  },
  "auth-api-key": {
    loggedIn: true,
    authMethod: "api_key",
    apiProvider: "firstParty",
    apiKeySource: "ANTHROPIC_API_KEY",
  },
  "auth-oauth-token": { loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" },
  "auth-bedrock": { loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" },
  // The real signed-out answer's fields, measured in release 12c step 26 (the host's `claude auth status --json`
  // with an empty CLAUDE_CONFIG_DIR): these three, besides fields Tachikoma does not read; its exit code, 1, is
  // given in auth().
  "auth-logged-out": { loggedIn: false, authMethod: "none", apiProvider: "firstParty" },
  "auth-no-logged-in": { authMethod: "claude.ai", apiProvider: "firstParty" },
  "auth-no-method": { loggedIn: true, apiProvider: "firstParty" },
};
const OTHER_AUTH = ["auth-not-json", "auth-fail", "auth-held"];

async function auth(mode) {
  const answer = (name) => out(JSON.stringify(AUTH[name], null, 2));
  if (mode === "auth-fail") return 1;
  if (mode === "auth-not-json") {
    await out(`Signed in as ${AUTH["auth-plan"].email} (${AUTH["auth-plan"].orgName})`);
    await out("{ this is not JSON");
    return 0;
  }
  if (mode === "auth-held") {
    await err("made-up: holding\n");
    await appears(file);
  }
  await answer(AUTH[mode] ? mode : "auth-plan");
  return mode === "auth-logged-out" ? 1 : 0;
}

// The options before `--`; the task after it is never read as one.
const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
const option = (name) => (options.includes(name) ? options[options.indexOf(name) + 1] : undefined);
const tools = (option("--tools") ?? "").split(",").filter(Boolean).sort();
const model = option("--model") ?? "made-up-model";
const cap = option("--max-budget-usd");
const session_id = "made-up-session";
const uuid = "made-up-uuid";
const ID = "toolu_made_up";

const init = (over = {}) => ({
  type: "system",
  subtype: "init",
  cwd: process.cwd(),
  session_id,
  tools,
  mcp_servers: [],
  model,
  permissionMode: "default",
  slash_commands: [],
  apiKeySource: process.env.ANTHROPIC_API_KEY ? "ANTHROPIC_API_KEY" : "none",
  claude_code_version: "0.0.0-made-up",
  output_style: "default",
  agents: [],
  skills: [],
  plugins: [],
  uuid,
  ...over,
});
const assistant = (content) => ({
  type: "assistant",
  message: {
    model,
    id: "msg_made_up",
    type: "message",
    role: "assistant",
    content,
    stop_reason: null,
    usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 3 },
  },
  parent_tool_use_id: null,
  session_id,
  uuid,
});
const text = (t) => assistant([{ type: "text", text: t }]);
const toolUse = (name, input) => assistant([{ type: "tool_use", id: ID, name, input }]);
const toolResult = (content) => ({
  type: "user",
  message: { role: "user", content: [{ tool_use_id: ID, type: "tool_result", content }] },
  parent_tool_use_id: null,
  session_id,
  uuid,
});
const RATE_LIMIT = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    resetsAt: 1000,
    rateLimitType: "five_hour",
    utilization: 0.25,
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.25, resetsAt: 1000, status: "allowed" },
      seven_day: { utilization: 0.5, resetsAt: 2000, status: "allowed" },
    },
  },
  uuid,
  session_id,
};
const result = (over = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 3000,
  duration_api_ms: 2500,
  num_turns: 1,
  result: "hello",
  stop_reason: "end_turn",
  session_id,
  total_cost_usd: 0.0012,
  usage: { input_tokens: 4, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 20 },
  modelUsage: { [model]: { inputTokens: 4, outputTokens: 20, costUSD: 0.0012 } },
  permission_denials: [],
  terminal_reason: "completed",
  api_error_status: null,
  uuid,
  ...over,
});

async function run(mode) {
  switch (mode) {
    case "":
    case "rate-limit":
    case "extra-tool":
    case "mcp-server":
    case "mcp-tool":
    case "no-tools":
    case "tools-not-list":
    case "mcp-not-list": {
      const start = {
        "extra-tool": { tools: [...tools, "WebFetch"].sort() },
        // Invented, never measured: a start-up event with an MCP server under these options. The entry's fields are
        // those of check-d-out.txt's hand-added note, from an earlier run; step 26 measures one (answers.md item 20).
        "mcp-server": { mcp_servers: [{ name: "made-up server", status: "connected", source: "made-up" }] },
        "mcp-tool": { tools: [...tools, "mcp__made_up__lookup"] },
        "no-tools": { tools: undefined },
        "tools-not-list": { tools: tools.join(",") },
        "mcp-not-list": { mcp_servers: {} },
      }[mode];
      await out(init(start));
      if (mode === "rate-limit") await out(RATE_LIMIT);
      await out(text("hello"));
      await out(result());
      return 0;
    }
    case "talk":
      await out(init());
      await out(text("I will read hello.txt."));
      await out(toolUse("Read", { file_path: "hello.txt" }));
      await out(toolResult("1\thello world\n2\t"));
      await out(text("hello"));
      await out(result({ num_turns: 2 }));
      return 0;
    case "output-first":
      await out(text("hello"));
      await out(init());
      await out(result());
      return 0;
    case "no-start":
      await out(result());
      return 0;
    case "error":
      await out(init());
      await out(text("Made-up API error"));
      await out(
        result({
          is_error: true,
          result: "Made-up API error",
          total_cost_usd: 0,
          terminal_reason: "api_error",
          api_error_status: 401,
        }),
      );
      return 1;
    case "budget":
      await out(init());
      await out(toolUse("Read", { file_path: "hello.txt" }));
      await out(
        result({
          subtype: "error_max_budget_usd",
          is_error: true,
          result: undefined,
          total_cost_usd: 0.0006,
          stop_reason: undefined,
          terminal_reason: "budget_exhausted",
          errors: [`Reached maximum budget ($${cap ?? 0})`],
        }),
      );
      return 1;
    case "no-result":
      await out(init());
      await out(text("hello"));
      return 1;
    case "cost-negative":
    case "cost-not-number":
      await out(init());
      await out(result({ total_cost_usd: mode === "cost-negative" ? -0.0012 : "0.0012" }));
      return 0;
    case "cost-not-finite":
      await out(init());
      // JSON cannot write Infinity, but a number too big for a double reads back as one.
      await out(JSON.stringify(result()).replace('"total_cost_usd":0.0012', '"total_cost_usd":1e999'));
      return 0;
    case "flood": {
      await out(init());
      let written = 0;
      for (let n = 1; written <= MAX_TOOL_OUTPUT; n++) {
        const line = `made-up error line ${n}\n`;
        await err(line);
        written += line.length;
      }
      return 1;
    }
    case "split-line": {
      const line = JSON.stringify(init());
      await write(process.stdout, line.slice(0, line.length / 2));
      await err("made-up error output\n");
      await out(line.slice(line.length / 2));
      await out(text("hello"));
      await out(result());
      return 0;
    }
    case "child": {
      // It holds this program's error output open, so a reader's close of that output comes only once it has ended too.
      // On Windows Node puts each child it starts in a job that ends it with its parent; detached keeps it out, so only
      // a tree kill (taskkill /T, which goes by parent) ends it. Elsewhere it stays in this program's process group.
      const stdio = ["ignore", "ignore", "inherit"];
      const detached = process.platform === "win32";
      const child = spawn(process.execPath, ["-e", FOREVER], { stdio, detached, windowsHide: true });
      writeFileSync(file, String(child.pid));
      await out(init());
      await out(text("made-up work"));
      forever();
      return 0;
    }
    case "wait-file":
      await out(init());
      await out(text("made-up work"));
      await appears(file);
      await out(text("hello"));
      await out(result());
      return 0;
    case "writer": {
      await out(init());
      const full = path.resolve(file);
      writeFileSync(full, "made-up text\n");
      await out(toolUse("Write", { file_path: full, content: "made-up text\n" }));
      // The real program's words (check-d-out.txt, D1 P2).
      const note = "(file state is current in your context \u2014 no need to Read it back)";
      await out(toolResult(`File created successfully at: ${full} ${note}`));
      await out(text("done"));
      await out(result({ result: "done", num_turns: 2 }));
      return 0;
    }
  }
}

const RUN = ["", "talk", "extra-tool", "mcp-server", "mcp-tool", "no-tools", "tools-not-list", "mcp-not-list"]
  .concat(["output-first", "no-start", "error", "budget", "no-result", "cost-negative", "cost-not-number"])
  .concat(["cost-not-finite", "flood", "split-line", "child", "wait-file", "writer", "rate-limit"]);
const isAuth = mode in AUTH || OTHER_AUTH.includes(mode);
if (!isAuth && !RUN.includes(mode)) {
  await err(`the stand-in claude has no mode "${mode}"\n`);
  process.exitCode = 2;
} else if (process.env.TACHI_TEST_STANDIN_CLAUDE_AUTH && !(authMode in AUTH || OTHER_AUTH.includes(authMode))) {
  await err(`the stand-in claude has no sign-in mode "${authMode}"\n`);
  process.exitCode = 2;
} else if (!file && (args[0] === "auth" ? authMode === "auth-held" : ["child", "wait-file", "writer"].includes(mode))) {
  await err(`the stand-in claude's mode "${args[0] === "auth" ? authMode : mode}" needs TACHI_TEST_STANDIN_CLAUDE_FILE\n`);
  process.exitCode = 2;
} else if (args[0] === "auth") {
  process.exitCode = await auth(authMode);
} else {
  process.exitCode = await run(isAuth ? "" : mode);
}
