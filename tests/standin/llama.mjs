// The stand-in llama.cpp server (release 12c plan, step 21), started as `node tests/standin/llama.mjs <port>`. It
// listens on 127.0.0.1 at that port and answers as Part C2 of the design's checks recorded the real llama-server
// (checks-a-results.md, C2): every reply has the header `server: llama.cpp`; `/health` answers 503 with the "Loading
// model" body until the file the test names as ready exists, then 200 `{"status":"ok"}`; `/v1/models` lists one model,
// `owned_by` "llamacpp", with `meta.n_ctx`; `/v1/chat/completions` gives a minimal reply. While loading, every other
// path answers as `/health` does (not recorded: only `/health` was asked while loading).
//
// tests/standin/ollama.mjs is this same program, told apart by the name of the file Node was started with: it answers
// `/` with "Ollama is running" (the plan's Q9, from Ollama's documentation, not measured) and has no "loading" answer,
// so its port stays closed until the ready file exists. That is UNMEASURED, an assumption: Ollama is not installed on
// this PC, so how it answers while loading was never seen (answers.md item 60). Its model list and chat reply are
// invented, never measured, and its replies carry no `server` header.
//
// TACHI_TEST_STANDIN_LLAMA (TACHI_TEST_STANDIN_OLLAMA for ollama.mjs) picks the mode:
//   (unset)     as above
//   late-open   opens its port only once the open file exists ("nothing answers yet")
//   fail        while loading, writes a few lines on its error output and exits with code 1 (llama.cpp with its port
//               open, answering "loading"; Ollama with none)
//   flood       the same with more than MAX_TOOL_OUTPUT characters on its error output
//   child       starts a child of its own, which waits until killed, and records both process ids
//   launcher    starts this program again as a detached child in the plain mode, records both process ids and opens no
//               port itself; it exits when the exit file appears, which the test makes while the child still loads or
//               after it answers ready. The child is given neither the exit file nor the pid file, and no output.
//   silent      accepts a connection and never answers; for each request it says `made-up: holding <method> <path>`
//   redirect    answers every path with a redirect (307, as tests/mcp/fake.ts's redirect does) to /elsewhere
//   status      answers every path with 404, the status the tests' stand-ins give a path they do not serve
//               (tests/mcp/fake.ts, tests/memory/standin.mjs), with no identity: no `server` header, no body
//   error       answers every path with 500 and its mark (llama.cpp), no body: a status that is neither ready nor
//               loading (500 from the step 22 review, answers.md item 62)
//   quiet       prints nothing of its own and opens no port; each whole line the test appends to the say file it says
//               on ordinary output, once (release 12d plan, step 2: a command that prints nothing until told)
// Files the test names, by the same name with these endings (none is made here, and no timer runs: only these files and
// a kill move it on):
//   _READY  ready once it exists (needed by the plain mode, late-open, child and launcher)
//   _OPEN   late-open's file (needed by late-open)
//   _EXIT   in every mode, the program exits with code 0 once it exists (needed by launcher)
//   _PIDS   each start appends one line to it: its own process id, then its child's in child and launcher modes; so its
//           lines count the starts (needed by child and launcher)
//   _OUT    each line said on ordinary output is also appended to it, the file opened and closed for each, so a watch
//           on its folder sees it on Windows too (an append through a handle held open was not seen there); for the
//           launcher's child, which has no output (needed by launcher, and kept for its child)
//   _LOG    each request, once its body is read and before it is answered, appends one JSON line to it: its method,
//           path and body (the launcher's child keeps it)
//   _SAY    the lines quiet mode says, appended by the test (needed by quiet)
// On ordinary output it says `made-up: started` once its ids are written and its exit file watched (not in quiet
// mode), and `made-up: listening on http://127.0.0.1:<port>` once its port is open. An unknown mode, no port, or a
// needed file not named is the test's mistake: said on error output, exit 2.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, watch } from "node:fs";
import http from "node:http";
import path from "node:path";

const kind = path.basename(process.argv[1]) === "ollama.mjs" ? "ollama" : "llama";
const NAME = `TACHI_TEST_STANDIN_${kind.toUpperCase()}`;
const mode = process.env[NAME] ?? "";
const named = (ending) => process.env[`${NAME}_${ending}`] || undefined;
const ENDINGS = ["READY", "OPEN", "EXIT", "PIDS", "OUT", "LOG", "SAY"];
const files = Object.fromEntries(ENDINGS.map((ending) => [ending, named(ending)]));
const port = process.argv[2] ?? "";
// The cut for program output (MAX_TOOL_OUTPUT in src/exec/executor.ts); a test checks the flood passes it.
const MAX_TOOL_OUTPUT = 30_000;

const NEEDS = {
  "": ["READY"],
  "late-open": ["READY", "OPEN"],
  fail: [],
  flood: [],
  child: ["READY", "PIDS"],
  launcher: ["READY", "PIDS", "EXIT", "OUT"],
  silent: [],
  redirect: [],
  status: [],
  error: [],
  quiet: ["SAY"],
};

const write = (stream, text) => new Promise((resolve) => stream.write(text, resolve));
async function say(text) {
  if (files.OUT) appendFileSync(files.OUT, `${text}\n`);
  await write(process.stdout, `${text}\n`);
}
// Blocks for good: only a kill ends it.
const FOREVER = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)";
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
// Says each whole line appended to `name` once, as it appears, told by a watch on its folder, looked at once more after
// the watch starts; the watch keeps the program running.
function heed(name) {
  let done = 0;
  const look = () => {
    let lines = [];
    try {
      lines = readFileSync(name, "utf8").split("\n").slice(0, -1);
    } catch {}
    for (const line of lines.slice(done)) void say(line);
    done = Math.max(done, lines.length);
  };
  watch(path.dirname(name), look);
  look();
}

// Part C2's recorded answers, with a made-up model name in place of the model's file path.
const LLAMA_MODEL = "made-up-model.gguf";
const LOADING = { error: { message: "Loading model", type: "unavailable_error", code: 503 } };
const LLAMA_MODELS = {
  models: [{ name: LLAMA_MODEL, model: LLAMA_MODEL, capabilities: ["completion"], details: { format: "gguf" } }],
  object: "list",
  data: [
    {
      id: LLAMA_MODEL,
      aliases: [LLAMA_MODEL],
      object: "model",
      owned_by: "llamacpp",
      meta: { n_ctx: 32768, n_ctx_train: 1048576 },
    },
  ],
};
// Invented, never measured: Ollama's model list in the OpenAI format.
const OLLAMA_MODEL = "made-up-model:latest";
const OLLAMA_MODELS = { object: "list", data: [{ id: OLLAMA_MODEL, object: "model" }] };
const model = kind === "llama" ? LLAMA_MODEL : OLLAMA_MODEL;
// Invented, never measured: the least of an OpenAI-format chat reply that src/providers/openai.ts reads.
const CHAT = {
  id: "chatcmpl-made-up",
  object: "chat.completion",
  model,
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
};

function answer(req, res) {
  let body = "";
  req.setEncoding("utf8").on("data", (d) => (body += d));
  req.on("end", () => {
    if (files.LOG) appendFileSync(files.LOG, `${JSON.stringify({ method: req.method, path: req.url, body })}\n`);
    reply(req, res);
  });
}

function reply(req, res) {
  const mark = kind === "llama" ? { server: "llama.cpp" } : {};
  const json = (status, body) =>
    res.writeHead(status, { ...mark, "content-type": "application/json" }).end(JSON.stringify(body));
  if (mode === "silent") return void say(`made-up: holding ${req.method} ${req.url}`);
  if (mode === "status") return void res.writeHead(404).end();
  if (mode === "error") return void res.writeHead(500, mark).end();
  if (mode === "redirect") return void res.writeHead(307, { ...mark, location: "/elsewhere" }).end();
  // Ollama's port opens only once it is ready (UNMEASURED, an assumption: see the header).
  if (kind === "llama" && !existsSync(files.READY)) return void json(503, LOADING);
  const at = new URL(req.url, "http://127.0.0.1").pathname;
  if (kind === "llama" && at === "/health") return void json(200, { status: "ok" });
  if (kind === "ollama" && at === "/") {
    return void res.writeHead(200, { "content-type": "text/plain" }).end("Ollama is running");
  }
  if (at === "/v1/models") return void json(200, kind === "llama" ? LLAMA_MODELS : OLLAMA_MODELS);
  if (at === "/v1/chat/completions") return void json(200, CHAT);
  res.writeHead(404, mark).end();
}

async function listen() {
  const server = http.createServer(answer);
  await new Promise((resolve) => server.listen(Number(port), "127.0.0.1", resolve));
  await say(`made-up: listening on http://127.0.0.1:${port}`);
}

async function main() {
  const ids = [process.pid];
  if (mode === "child") {
    // On Windows Node puts each child it starts in a job that ends it with its parent; detached keeps it out, so only a
    // kill of its own id or a tree kill ends it (as tests/standin/claude.mjs's child mode). Elsewhere it stays in this
    // program's process group.
    const detached = process.platform === "win32";
    ids.push(spawn(process.execPath, ["-e", FOREVER], { stdio: "ignore", detached, windowsHide: true }).pid);
  }
  if (mode === "launcher") {
    const env = { ...process.env, [NAME]: "" };
    for (const ending of ["OPEN", "EXIT", "PIDS"]) delete env[`${NAME}_${ending}`];
    // Detached with no output of its own, so it outlives this launcher and holds none of its output open.
    const options = { env, stdio: "ignore", detached: true, windowsHide: true };
    ids.push(spawn(process.execPath, [process.argv[1], port], options).pid);
  }
  if (files.PIDS) appendFileSync(files.PIDS, `${ids.join(" ")}\n`);
  if (files.EXIT) void appears(files.EXIT).then(() => process.exit(0));
  if (mode === "quiet") return heed(files.SAY);
  await say("made-up: started");
  if (mode === "launcher") return;
  if (mode === "late-open") await appears(files.OPEN);
  if (kind === "ollama" && NEEDS[mode].includes("READY")) await appears(files.READY);
  if (kind === "llama" || (mode !== "fail" && mode !== "flood")) await listen();
  if (mode === "fail") {
    const lines = ["made-up: loading the model", "made-up: the model could not be loaded", "made-up: exiting"];
    await write(process.stderr, `${lines.join("\n")}\n`);
    process.exit(1);
  }
  if (mode === "flood") {
    let written = 0;
    for (let n = 1; written <= MAX_TOOL_OUTPUT; n++) {
      const line = `made-up error line ${n}\n`;
      await write(process.stderr, line);
      written += line.length;
    }
    process.exit(1);
  }
}

const missing = Object.hasOwn(NEEDS, mode) ? NEEDS[mode].filter((ending) => !files[ending]) : [];
if (!Object.hasOwn(NEEDS, mode)) {
  await write(process.stderr, `the stand-in ${kind} server has no mode "${mode}"\n`);
  process.exitCode = 2;
} else if (!/^\d+$/.test(port)) {
  await write(process.stderr, `the stand-in ${kind} server needs a port\n`);
  process.exitCode = 2;
} else if (missing.length) {
  const names = missing.map((ending) => `${NAME}_${ending}`).join(", ");
  await write(process.stderr, `the stand-in ${kind} server's mode "${mode}" needs ${names}\n`);
  process.exitCode = 2;
} else {
  await main();
}
