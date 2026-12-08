// A stand-in for search's Python process for the tests (release 11 plan, step 11): one Node program speaking MCP's
// JSON-RPC over stdio by hand, as tests/memory/standin.mjs does, with the three tools of search/code_search.py's server
// (release 11 step 6) and their answers as JSON text. Started as
//
//     node standin.mjs --control <folder> <the process's own arguments>
//
// What it does is read, at the moment it is needed, from <control>/settings.json (none: the defaults below), so a
// test can change it between calls and between starts:
// - startFail: <text>     at its start it writes the text to its error output and exits with code 1, before reading
//                         anything;
// - holdStart: true       `initialize` is answered only once <control>/go-start exists, as a slow start;
// - hold: [<tool>, ...]   a call of that tool is answered only once <control>/go-<tool> exists;
// - search_code, status:  the answer to that tool (the defaults below);
// - refresh: <answer> or [<answer>, ...]   the answer, or the answers in turn, the last one again after that;
// - progress: <n>         a refresh carrying a progress token gets n progress messages, as the real one sends them
//                         ({ progress, total, message: '{"seconds": s}' }), before it is held or answered;
// - die: <tool>           a call of that tool makes it exit with code 1, unanswered, as a process that dies mid-call;
// - garble: <tool>        a call of that tool is answered with a result MCP does not allow (its content is not a list),
//                         as a process that breaks the protocol;
// - ignoreInputClose: true   it keeps running when its input closes, and elsewhere than Windows ignores SIGTERM.
// A call that the client cancels (notifications/cancelled) is dropped, unanswered. Everything it was started with and
// every message it receives are added to <control>/record.jsonl, one JSON line each:
// { start: { argv, env, cwd, pid } }, { request: <method> }, { call: { id, name, arguments, token } } and
// { cancelled: <id> }.
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const control = argv[argv.indexOf("--control") + 1];
const settings = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(control, "settings.json"), "utf8"));
  } catch {
    return {};
  }
};
const record = (entry) => fs.appendFileSync(path.join(control, "record.jsonl"), JSON.stringify(entry) + "\n");
const gate = (name) => fs.existsSync(path.join(control, `go-${name}`));

const DEFAULTS = {
  search_code: { outcome: "found", text: "src/a.ts:1-9  0.5000" },
  refresh: { outcome: "published", version: "gen-1", precision: "bfloat16", device: "cuda", fallback: null, pieces: 3,
    encoded: 3, skipped: {}, notes: [] },
  status: { current: null, record: { state: "nothing" }, searchable: { state: "not checked" }, "saved work": false,
    machine: { device: "cuda", bfloat16: true }, model: { state: "loaded", device: "cuda", precision: "bfloat16" } },
};
let refreshes = 0;

function serve() {
  const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const cancelled = new Set();
  // Held answers, each sent once its gate exists; looked for every 20 ms, a figure of the tests' own.
  const held = [];
  setInterval(() => {
    for (const h of held.splice(0)) {
      if (cancelled.has(h.id)) continue;
      if (gate(h.name)) h.send();
      else held.push(h);
    }
  }, 20);
  const later = (id, name, send) => held.push({ id, name, send });

  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const m = JSON.parse(line);
    if (m.method === "notifications/cancelled") {
      cancelled.add(m.params.requestId);
      return record({ cancelled: m.params.requestId });
    }
    if (m.id === undefined) return;
    record({ request: m.method });
    const reply = (r) => write({ id: m.id, ...r });
    if (m.method === "initialize") {
      const answer = () => reply({ result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "tachikoma-search", version: "0" } } });
      return settings().holdStart ? later(m.id, "start", answer) : answer();
    }
    if (m.method !== "tools/call") return reply({ error: { code: -32601, message: `Method not found: ${m.method}` } });
    const { name } = m.params;
    const token = m.params._meta?.progressToken;
    record({ call: { id: m.id, name, arguments: m.params.arguments, token } });
    const now = settings();
    if (now.die === name) process.exit(1);
    if (now.garble === name) return reply({ result: { content: "not a list" } });
    if (name === "refresh" && token !== undefined) {
      for (let i = 1; i <= (now.progress ?? 0); i++) {
        write({ method: "notifications/progress", params: { progressToken: token, progress: i, total: now.progress,
          message: JSON.stringify({ seconds: i / 2 }) } });
      }
    }
    let answer = now[name] ?? DEFAULTS[name];
    if (name === "refresh" && Array.isArray(answer)) answer = answer[Math.min(refreshes++, answer.length - 1)];
    const send = () => reply({ result: { content: [{ type: "text", text: JSON.stringify(answer) }] } });
    if ((now.hold ?? []).includes(name)) return later(m.id, name, send);
    send();
  });
  rl.on("close", () => {
    if (!settings().ignoreInputClose) process.exit(0);
  });
  if (settings().ignoreInputClose && process.platform !== "win32") process.on("SIGTERM", () => {});
}

record({ start: { argv, env: process.env, cwd: process.cwd(), pid: process.pid } });
const s = settings();
if (s.startFail !== undefined) {
  process.stderr.write(`${s.startFail}\n`, () => process.exit(1));
} else {
  serve();
}
