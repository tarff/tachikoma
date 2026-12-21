import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, watch, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { fromOpenAI } from "../../src/providers/openai.js";
import { fileTempDir, marked, RETRY_LIMIT_MS, RETRY_PAUSE_MS, warnUnmarked } from "../helpers.js";

// Release 12c plan, step 21: the stand-in servers (tests/standin/llama.mjs and tests/standin/ollama.mjs), each started
// on a port free at the time and ended by the test at its end by its recorded process ids, leaving no process.

const LLAMA = { kind: "llama", file: path.resolve("tests/standin/llama.mjs"), name: "TACHI_TEST_STANDIN_LLAMA" };
const OLLAMA = { kind: "ollama", file: path.resolve("tests/standin/ollama.mjs"), name: "TACHI_TEST_STANDIN_OLLAMA" };
type Kind = typeof LLAMA;

// The stand-ins' own lines on ordinary output, which the tests wait on.
const STARTED = "made-up: started";
const listening = (port: number) => `made-up: listening on http://127.0.0.1:${port}`;
// Part C2's recorded answers (checks-a-results.md, C2).
const LOADING = '{"error":{"message":"Loading model","type":"unavailable_error","code":503}}';
const OK = '{"status":"ok"}';
// Q9's answer (plan, section 3).
const RUNNING = "Ollama is running";
const PATHS = ["/", "/health", "/v1/models", "/v1/chat/completions"];

// Every start's files live here until the file's tests end, so its pid file can still be read after a test fails.
const FILES = fileTempDir("tachi-server-");
const startDir = () => mkdtempSync(path.join(FILES, "start-"));
// Every process id a test has started or read from a pid file and not yet seen gone.
const recorded = new Set<number>();
// Every start's pid file, with how many of its lines were read, read again by each clean-up, so ids no test has read
// are ended too.
const pidFiles = new Map<string, number>();

// A file's text, or nothing if it is not there yet.
function text(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
const idsIn = (file: string) => text(file).split(/\s+/).filter(Boolean).map(Number);

// Records the ids on each start's pid file's whole lines not read before. Each line is read once, so an id already
// ended is never recorded again, as it may since belong to another program, while a later start the system gives the
// same id is still recorded (tests/providers/localServers.test.ts, answers.md item 72).
function collect() {
  for (const [file, read] of pidFiles) {
    const lines = text(file).split("\n").slice(0, -1);
    for (const line of lines.slice(read)) for (const id of line.split(/\s+/).filter(Boolean)) recorded.add(Number(id));
    pidFiles.set(file, lines.length);
  }
}

// Running: off Windows a process that has ended but is not yet collected (state Z in /proc) is not running
// (tests/workers/claudeRun.test.ts).
function alive(pid: number) {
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
}

// The tests' retry (tests/helpers.ts): every 50 ms, for up to 2 s.
const RETRY = { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS };

// What the processes started here show on their command lines: a stand-in's file (its children in launcher mode too)
// and a stand-in's child in child mode (tests/standin/llama.mjs, FOREVER).
const OURS = [path.resolve("tests/standin"), "SharedArrayBuffer"];

// Kills every recorded process and every one in the pid files by its id, if its command line shows it is one started
// here (answers.md item 73; any other is let go, never ended), and waits until each is gone, checking again after each
// pause of the retry (the one clock wait here: it waits on the system to end a killed process). The files are read
// again after each round, as a launcher killed while starting may have written its child's id meanwhile. `ended` gives
// the ids it killed. An id found running but not marked is never killed, only warned of (warnUnmarked).
async function ended() {
  const killed: number[] = [];
  collect();
  while (recorded.size) {
    const ids = [...recorded];
    const found = marked(ids.filter(alive), OURS);
    for (const pid of found.ours) process.kill(pid);
    killed.push(...found.ours);
    warnUnmarked(found.others);
    await vi.waitFor(() => expect(found.ours.filter(alive)).toEqual([]), RETRY);
    for (const pid of ids) recorded.delete(pid);
    collect();
  }
  return killed;
}
const endAll = async () => void (await ended());

afterAll(async () => {
  expect(await ended()).toEqual([]);
});

// A port free now: the system picks one for a listener that is then closed.
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

type Started = Awaited<ReturnType<typeof start>>;

// Starts a stand-in in `mode` with its six files named in `dir` (none made), and only PATH and SystemRoot of the
// test's own environment (answers.md item 31).
async function start(k: Kind, mode: string, o: { dir?: string; env?: Record<string, string> } = {}) {
  const dir = o.dir ?? startDir();
  const at = (name: string) => path.join(dir, name);
  const files = { ready: at("ready"), open: at("open"), exit: at("exit"), out: at("out"), log: at("log") };
  const pids = at("pids");
  pidFiles.set(pids, 0);
  const port = await freePort();
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: path.dirname(process.execPath),
    [k.name]: mode,
    [`${k.name}_READY`]: files.ready,
    [`${k.name}_OPEN`]: files.open,
    [`${k.name}_EXIT`]: files.exit,
    [`${k.name}_PIDS`]: pids,
    [`${k.name}_OUT`]: files.out,
    [`${k.name}_LOG`]: files.log,
    ...o.env,
  };
  const child = spawn(process.execPath, [k.file, String(port)], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const pid = child.pid!;
  recorded.add(pid);
  onTestFinished(endAll);
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d));
  // Its code once it has ended and its output is closed.
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  // Its own pid file line, written before it could exit, is read first, so its id is not recorded again.
  child.on("exit", () => {
    collect();
    recorded.delete(pid);
  });
  // The ids its starts wrote (each clean-up reads them itself); the requests it logged.
  const ids = () => idsIn(pids);
  const log = () => text(files.log).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { child, port, dir, files, closed, ids, log, out: () => out, err: () => err, pids };
}

// Resolves once the stand-in has said `text` on ordinary output; fails if it ends first.
function says(s: Started, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const look = () => s.out().includes(text) && (s.child.stdout!.off("data", look), resolve());
    s.child.stdout!.on("data", look);
    void s.closed.then((code) => reject(new Error(`ended (${code}) before saying ${text}: ${s.out()}${s.err()}`)));
    look();
  });
}

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };
function ask(port: number, at: string, method = "GET", body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: at, method, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d: string) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const refused = (port: number, at: string) => expect(ask(port, at)).rejects.toMatchObject({ code: "ECONNREFUSED" });
const CHAT = JSON.stringify({ model: "made-up", messages: [{ role: "user", content: "hi" }] });
// Resolves once `file` holds `text` (a launcher's child's out file), told by a watch on its folder, as the stand-ins
// wait on files, and looked at once more after the watch starts.
function written(file: string, said: string): Promise<void> {
  return new Promise((resolve) => {
    const watcher = watch(path.dirname(file), () => look());
    onTestFinished(() => watcher.close());
    const look = () => {
      if (!text(file).includes(said)) return;
      watcher.close();
      resolve();
    };
    look();
  });
}

describe("the llama.cpp stand-in", () => {
  it("answers as Part C2 recorded: loading, then ready, every reply marked llama.cpp", async () => {
    const s = await start(LLAMA, "");
    await says(s, listening(s.port));
    for (const at of PATHS) {
      const a = await ask(s.port, at);
      expect([a.status, a.headers.server, a.body]).toEqual([503, "llama.cpp", LOADING]);
    }
    writeFileSync(s.files.ready, "");
    const health = await ask(s.port, "/health");
    expect([health.status, health.headers.server, health.body]).toEqual([200, "llama.cpp", OK]);
    const models = await ask(s.port, "/v1/models");
    expect([models.status, models.headers.server]).toEqual([200, "llama.cpp"]);
    const listed = JSON.parse(models.body);
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({ owned_by: "llamacpp", meta: { n_ctx: 32768 } });
    const chat = await ask(s.port, "/v1/chat/completions", "POST", CHAT);
    expect([chat.status, chat.headers.server]).toEqual([200, "llama.cpp"]);
    expect(fromOpenAI(JSON.parse(chat.body), "llamacpp").parts).toEqual([{ type: "text", text: "hello" }]);
    const other = await ask(s.port, "/made-up");
    expect([other.status, other.headers.server]).toEqual([404, "llama.cpp"]);
    const logged = s.log();
    expect(logged).toHaveLength(PATHS.length + 4);
    expect(logged[0]).toEqual({ method: "GET", path: "/", body: "" });
    expect(logged.at(-2)).toEqual({ method: "POST", path: "/v1/chat/completions", body: CHAT });
    expect(s.ids()).toEqual([s.child.pid]);
    await endAll();
  });
});

describe("the Ollama stand-in", () => {
  it("answers nothing until ready, then / with Q9's answer, the model list and the chat reply, unmarked", async () => {
    const s = await start(OLLAMA, "");
    await says(s, STARTED);
    await refused(s.port, "/");
    writeFileSync(s.files.ready, "");
    await says(s, listening(s.port));
    const root = await ask(s.port, "/");
    expect([root.status, root.headers.server, root.body]).toEqual([200, undefined, RUNNING]);
    const models = await ask(s.port, "/v1/models");
    expect(models.status).toBe(200);
    expect(JSON.parse(models.body).data).toHaveLength(1);
    const chat = await ask(s.port, "/v1/chat/completions", "POST", CHAT);
    expect([chat.status, chat.headers.server]).toEqual([200, undefined]);
    expect(fromOpenAI(JSON.parse(chat.body), "ollama").parts).toEqual([{ type: "text", text: "hello" }]);
    expect(s.log()).toEqual([
      { method: "GET", path: "/", body: "" },
      { method: "GET", path: "/v1/models", body: "" },
      { method: "POST", path: "/v1/chat/completions", body: CHAT },
    ]);
    expect(s.ids()).toEqual([s.child.pid]);
    await endAll();
  });
});

// The answer each kind gives once ready, and whether it answers while loading at all.
const readyAnswer = (k: Kind) => (k === LLAMA ? { at: "/health", body: OK } : { at: "/", body: RUNNING });

describe.each([LLAMA, OLLAMA])("both stand-ins' modes: $kind", (k) => {
  const r = readyAnswer(k);

  it("late-open: nothing answers until the second file appears", async () => {
    const s = await start(k, "late-open");
    await says(s, STARTED);
    await refused(s.port, r.at);
    writeFileSync(s.files.open, "");
    if (k === OLLAMA) writeFileSync(s.files.ready, "");
    await says(s, listening(s.port));
    const a = await ask(s.port, r.at);
    expect([a.status, a.body]).toEqual(k === LLAMA ? [503, LOADING] : [200, RUNNING]);
    await endAll();
  });

  it("fail: exits with code 1 and a few lines on its error output while loading", async () => {
    const s = await start(k, "fail");
    expect(await s.closed).toBe(1);
    expect(s.err().split("\n").filter(Boolean).length).toBeGreaterThan(1);
    expect(s.err()).toMatch(/^(made-up: .*\n)+$/);
    // llama.cpp had its port open, answering "loading"; Ollama never opens one before it is ready.
    expect(s.out().includes(listening(s.port))).toBe(k === LLAMA);
  });

  it("flood: prints more than MAX_TOOL_OUTPUT characters on its error output, then exits", async () => {
    const s = await start(k, "flood");
    expect(await s.closed).toBe(1);
    expect(s.err().length).toBeGreaterThan(MAX_TOOL_OUTPUT);
    const lines = s.err().split("\n").filter(Boolean);
    expect(lines.at(-1)).toBe(`made-up error line ${lines.length}`);
  });

  it("child: starts a child and records both ids; the test's kill by those ids leaves neither", async () => {
    const s = await start(k, "child");
    await says(s, STARTED);
    const ids = s.ids();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(s.child.pid);
    expect(ids.every(alive)).toBe(true);
    await endAll();
    expect(ids.filter(alive)).toEqual([]);
  });

  it("launcher, exiting while its child loads: the child goes on and becomes ready", async () => {
    const s = await start(k, "launcher");
    await says(s, STARTED);
    const ids = s.ids();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(s.child.pid);
    if (k === LLAMA) {
      await written(s.files.out, listening(s.port));
      expect((await ask(s.port, "/health")).status).toBe(503);
    }
    writeFileSync(s.files.exit, "");
    expect(await s.closed).toBe(0);
    expect(alive(ids[1]!)).toBe(true);
    if (k === LLAMA) expect((await ask(s.port, "/health")).body).toBe(LOADING);
    else await refused(s.port, "/");
    writeFileSync(s.files.ready, "");
    if (k === OLLAMA) await written(s.files.out, listening(s.port));
    const a = await ask(s.port, r.at);
    expect([a.status, a.body]).toEqual([200, r.body]);
    // The child's requests are logged too.
    expect(s.log().at(-1)).toEqual({ method: "GET", path: r.at, body: "" });
    // Its child counts no start of its own.
    expect(readFileSync(s.pids, "utf8").trim().split("\n")).toHaveLength(1);
    await endAll();
    expect(ids.filter(alive)).toEqual([]);
  });

  it("launcher, exiting only after its child answers ready: the child keeps answering", async () => {
    const s = await start(k, "launcher");
    await says(s, STARTED);
    const ids = s.ids();
    writeFileSync(s.files.ready, "");
    await written(s.files.out, listening(s.port));
    expect((await ask(s.port, r.at)).status).toBe(200);
    writeFileSync(s.files.exit, "");
    expect(await s.closed).toBe(0);
    const a = await ask(s.port, r.at);
    expect([a.status, a.body]).toEqual([200, r.body]);
    await endAll();
    expect(ids.filter(alive)).toEqual([]);
  });

  it("silent: accepts a connection and never answers", async () => {
    const s = await start(k, "silent");
    await says(s, listening(s.port));
    const pending = ask(s.port, r.at);
    void pending.catch(() => {});
    await says(s, `made-up: holding GET ${r.at}`);
    await endAll();
    await expect(pending).rejects.toThrow();
  });

  it("quiet: opens no port and prints nothing until a line is appended to its say file, then says that line", async () => {
    const dir = startDir();
    const say = path.join(dir, "say");
    const s = await start(k, "quiet", { dir, env: { [`${k.name}_SAY`]: say } });
    // Its id is written just before it starts watching the say file.
    await written(s.pids, `${s.child.pid}`);
    await refused(s.port, r.at);
    appendFileSync(say, "made-up: first\n");
    await says(s, "made-up: first");
    appendFileSync(say, "made-up: second\n");
    await says(s, "made-up: second");
    // Its ordinary output is in order, so nothing came before the first line, and each line came once.
    expect(s.out()).toBe("made-up: first\nmade-up: second\n");
    expect(text(s.files.out)).toBe("made-up: first\nmade-up: second\n");
    expect(s.err()).toBe("");
    await refused(s.port, r.at);
    await endAll();
  });

  it("redirect: answers every path with a redirect", async () => {
    const s = await start(k, "redirect");
    await says(s, listening(s.port));
    for (const at of PATHS) {
      const a = await ask(s.port, at);
      expect([a.status, a.headers.location]).toEqual([307, "/elsewhere"]);
      expect(a.headers.server).toBe(k === LLAMA ? "llama.cpp" : undefined);
    }
    await endAll();
  });

  it("status: answers every path with an unexpected status and no identity", async () => {
    const s = await start(k, "status");
    await says(s, listening(s.port));
    for (const at of PATHS) {
      const a = await ask(s.port, at);
      expect([a.status, a.headers.server, a.body]).toEqual([404, undefined, ""]);
    }
    await endAll();
  });

  it("exits when the third file appears, after having been ready", async () => {
    const s = await start(k, "");
    writeFileSync(s.files.ready, "");
    await says(s, listening(s.port));
    expect((await ask(s.port, r.at)).status).toBe(200);
    writeFileSync(s.files.exit, "");
    expect(await s.closed).toBe(0);
  });

  it("exits when that file appears while still loading", async () => {
    const s = await start(k, "");
    await says(s, k === LLAMA ? listening(s.port) : STARTED);
    writeFileSync(s.files.exit, "");
    expect(await s.closed).toBe(0);
    expect(s.out().includes(listening(s.port))).toBe(k === LLAMA);
  });

  it("counts its starts in the file the test names, one line each", async () => {
    const dir = startDir();
    const first = await start(k, "", { dir });
    await says(first, STARTED);
    await endAll();
    const second = await start(k, "", { dir });
    await says(second, STARTED);
    expect(second.ids()).toEqual([first.child.pid, second.child.pid]);
    expect(text(second.pids).trim().split("\n")).toHaveLength(2);
    await endAll();
  });

  it("says a test's mistake on its error output and exits with code 2", async () => {
    const unknown = await start(k, "made-up-mode");
    expect(await unknown.closed).toBe(2);
    expect(unknown.err()).toContain('no mode "made-up-mode"');
    const child = await start(k, "child", { env: { [`${k.name}_PIDS`]: "" } });
    expect(await child.closed).toBe(2);
    expect(child.err()).toContain(`${k.name}_PIDS`);
  });
});
