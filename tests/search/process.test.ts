import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { API_KEYS } from "../../src/exec/env.js";
import type { Program } from "../../src/memory/install.js";
import { running } from "../../src/exec/local.js";
import { MAX_TIMER_MS } from "../../src/hooks/config.js";
import { envPython, type Ready } from "../../src/search/install.js";
import { ENCODER, searchPaths } from "../../src/search/paths.js";
import { type Progress, type Refreshed, SearchProcess } from "../../src/search/process.js";
import { SHIPPED } from "../../src/search/shipped.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 11: the window's search process, against a stand-in for search's Python process
// (tests/search/standin.mjs), and, where TACHI_TEST_SEARCH_PYTHON names a Python with numpy and the MCP package,
// against the real search/code_search.py with the stand-in model (tests/search/py/fake_server.py). No test loads
// PyTorch or a model, and every folder is one the test made.

const STANDIN = path.resolve("tests/search/standin.mjs");
const FAKE_SERVER = path.resolve("tests/search/py/fake_server.py");
const python = process.env.TACHI_TEST_SEARCH_PYTHON;
// The tests' own limit for something that should happen: long enough never to be reached by one that does.
const LIMIT = 10_000;
// The library's own default limit for a request, which Tachikoma must never leave in force (plan Q7 (a);
// node_modules/@modelcontextprotocol/client/dist/src-CeKsbNLO.mjs:5547), and its two waits when it closes a process
// (dist/stdio.mjs, close()); the fake clock is moved just past them.
const LIBRARY_LIMIT = 60_000;
const LIBRARY_CLOSE = 2 * 2_000;
// How often a second window tries again after "busy": the figure already in the code (src/memory/hub.ts:44; plan 2b
// item 5).
const RETRY = 500;

// The real setTimeout, kept before any test fakes the clock, for the tests' own waits.
const realTimeout = globalThis.setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => realTimeout(resolve, ms));
async function until(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > LIMIT) throw new Error(`waited too long for ${what}`);
    await pause(20);
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const made: SearchProcess[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(made.splice(0).map((p) => p.stop()));
});

// A data folder holding a ready install as step 10's installer leaves it (the environment's Python, one model file of
// its recorded size, and the ready file naming both), a project's index folder and build lock, and the stand-in's
// control folder, all in a folder the test made. The environment holds settings of the user's that the search process
// must never see.
function setup() {
  const top = tempDir("tachi-search-process-");
  const data = path.join(top, "data");
  const paths = searchPaths(data);
  const env = path.join(paths.envParent.cpu, "abc123", "env");
  const model = path.join(paths.modelParent, "def456");
  mkdirSync(path.dirname(envPython(env)), { recursive: true });
  writeFileSync(envPython(env), "a stand-in for the environment's Python\n");
  mkdirSync(model, { recursive: true });
  writeFileSync(path.join(model, "config.json"), "{}\n");
  for (const dir of [paths.home, paths.tmp]) mkdirSync(dir, { recursive: true });
  const ready: Ready = { set: "cpu", revision: ENCODER.revision, env, model, files: { "config.json": 3 },
    machine: { device: "cpu", bfloat16: false } };
  writeFileSync(paths.ready, JSON.stringify(ready));
  const control = path.join(top, "control");
  mkdirSync(control);
  const project = path.join(top, "project");
  mkdirSync(project);
  return {
    top,
    data,
    paths,
    ready,
    control,
    project,
    index: path.join(data, "index", "h"),
    lock: path.join(data, "index-locks", "h", "build.lock"),
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: "a made-up key",
      OPENAI_API_KEY: "a made-up key",
      UV_INDEX_URL: "https://index.invalid/simple",
      PYTHONPATH: path.join(top, "users-python"),
      PYTHONHOME: path.join(top, "users-python-home"),
      HF_HUB_CACHE: path.join(top, "users-hf-cache"),
    } as NodeJS.ProcessEnv,
  };
}
type Setup = ReturnType<typeof setup>;

// The stand-in started as the environment's Python: each start's Python and arguments are kept, and Node runs the
// stand-in with them.
function standin(s: Setup, more: { kill?: (child: ChildProcess) => void; launch?: (file: string) => Program } = {}) {
  const launched: { python: string; args: string[] }[] = [];
  const p = new SearchProcess({
    paths: s.paths,
    index: s.index,
    lock: s.lock,
    env: s.env,
    launch: (file, args) => {
      launched.push({ python: file, args });
      return more.launch?.(file) ?? { command: process.execPath, args: [STANDIN, "--control", s.control, ...args] };
    },
    ...(more.kill && { kill: more.kill }),
  });
  made.push(p);
  return { p, launched };
}

const settle = (s: Setup, settings: Record<string, unknown>) =>
  writeFileSync(path.join(s.control, "settings.json"), JSON.stringify(settings));
const go = (s: Setup, name: string) => writeFileSync(path.join(s.control, `go-${name}`), "");

interface Entry {
  start?: { argv: string[]; env: Record<string, string>; cwd: string; pid: number };
  request?: string;
  call?: { id: number; name: string; arguments: Record<string, unknown>; token?: number };
  cancelled?: number;
}
const records = (s: Setup): Entry[] => {
  const file = path.join(s.control, "record.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Entry) : [];
};
const starts = (s: Setup) => records(s).flatMap((e) => (e.start ? [e.start] : []));
const calls = (s: Setup, name: string) => records(s).flatMap((e) => (e.call?.name === name ? [e.call] : []));
const childOf = (pid: number) => [...running].find((c) => c.pid === pid);

// Every holder's own folder under the in-use marks of the install's environment and model folders (src/search/
// install.ts, markInUse): one each while a process runs.
const holders = (s: Setup) =>
  [path.dirname(s.ready.env), s.ready.model].flatMap((folder) => {
    const place = path.join(s.paths.root, "in-use", path.relative(s.paths.root, folder));
    return existsSync(place) ? readdirSync(place) : [];
  });

// Whether a promise has settled, looked at without waiting for it.
function watch<T>(promise: Promise<T>) {
  const w = { settled: false, value: undefined as T | undefined };
  void promise.then((v) => {
    w.settled = true;
    w.value = v;
  });
  return w;
}

const REFRESH = (s: Setup) => ({ root: s.project, files: [] as [string, string][], seen: null, whole: true });

describe("the window's search process, against the stand-in", () => {
  it("starts the environment's Python with -I on the shipped program, the index, the lock and the model", async () => {
    const s = setup();
    const { p, launched } = standin(s);
    expect(await p.ask("where are the settings read?")).toEqual({ is: "found", text: "src/a.ts:1-9  0.5000" });
    expect(launched).toEqual([{ python: envPython(s.ready.env), args: ["-I", SHIPPED.code, s.index, s.lock,
      s.ready.model] }]);
    expect(p.installed).toEqual(s.ready); // the install it was started from (Codex fourth review, point 2)
    expect(calls(s, "search_code")[0]!.arguments).toEqual({ question: "where are the settings read?" });
    // In search's home, so it holds no folder of the project open, and with the lock's folder made for Python.
    expect(path.resolve(starts(s)[0]!.cwd)).toBe(path.resolve(s.paths.home));
    expect(existsSync(path.dirname(s.lock))).toBe(true);
  });

  it("gives the child none of the user's uv, Python, Hugging Face or API-key settings", async () => {
    const s = setup();
    const { p } = standin(s);
    expect((await p.status()).is).toBe("status");
    const env = starts(s)[0]!.env;
    const names = Object.keys(env).map((n) => n.toUpperCase());
    expect(names.filter((n) => n.startsWith("UV_") || n.startsWith("PYTHON"))).toEqual([]);
    for (const key of [...API_KEYS, "HF_HUB_CACHE"]) expect(names).not.toContain(key);
    expect(env.HF_HUB_OFFLINE).toBe("1");
    const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
    expect(path.resolve(home!)).toBe(path.resolve(s.paths.home));
    expect(path.resolve(env.TEMP!)).toBe(path.resolve(s.paths.tmp));
  });

  it("tells each of a question's named outcomes apart, both model failures among them", async () => {
    const s = setup();
    const { p } = standin(s);
    const cases: [Record<string, unknown>, unknown][] = [
      [{ outcome: "found", text: "a.ts:1-2  0.9000\nb.ts:3-4  0.8000" },
        { is: "found", text: "a.ts:1-2  0.9000\nb.ts:3-4  0.8000" }],
      [{ outcome: "no index" }, { is: "no index" }],
      [{ outcome: "no files match" }, { is: "no files match" }],
      [{ outcome: "another encoder", why: "another model" }, { is: "another encoder", why: "another model" }],
      [{ outcome: "damaged", why: "gen-2's vectors failed their check" },
        { is: "damaged", why: "gen-2's vectors failed their check" }],
      [{ outcome: "no room", why: "no room for this question" }, { is: "no room", why: "no room for this question" }],
      [{ outcome: "could not be loaded", why: "the weights could not be read" },
        { is: "could not be loaded", why: "the weights could not be read" }],
      [{ outcome: "closed" }, { is: "no answer", ours: true, reason: "search's process was closing" }],
      [{ outcome: "something new" }, { is: "no answer", ours: false, reason: "the answer could not be read" }],
    ];
    for (const [answer, expected] of cases) {
      settle(s, { search_code: answer });
      expect(await p.ask("x")).toEqual(expected);
    }
    expect(starts(s)).toHaveLength(1);
  });

  it("tells the refresh's five outcomes apart, and passes the root, the list, the version seen and whole", async () => {
    const s = setup();
    const { p } = standin(s);
    const files: [string, string][] = [[path.join(s.project, "a.ts"), "a.ts"]];
    const published = { outcome: "published", version: "gen-2", precision: "float32", device: "cpu",
      fallback: "out of memory", pieces: 4, encoded: 1, skipped: { "too long a title": 1 }, notes: ["a note"] };
    const cases: [Record<string, unknown>, Refreshed][] = [
      [published, { is: "published", version: "gen-2", precision: "float32", device: "cpu", fallback: "out of memory",
        pieces: 4, encoded: 1, skipped: { "too long a title": 1 }, notes: ["a note"] }],
      [{ outcome: "busy" }, { is: "busy" }],
      [{ outcome: "moved", current: "gen-3" }, { is: "moved", current: "gen-3" }],
      [{ outcome: "failed", why: "CURRENT could not be replaced" },
        { is: "failed", outcome: "failed", why: "CURRENT could not be replaced" }],
      [{ outcome: "not allowed", why: "a refresh here may not encode the whole project" },
        { is: "failed", outcome: "not allowed", why: "a refresh here may not encode the whole project" }],
      [{ outcome: "could not be loaded", why: "the weights could not be read" },
        { is: "failed", outcome: "could not be loaded", why: "the weights could not be read" }],
      [{ outcome: "stopped" }, { is: "not known", ours: true, reason: "the refresh was stopped" }],
      [{ outcome: "closed" }, { is: "not known", ours: true, reason: "search's process was closing" }],
      [{ outcome: "something new" }, { is: "not known", ours: false, reason: "the answer could not be read" }],
    ];
    for (const [answer, expected] of cases) {
      settle(s, { refresh: answer });
      expect(await p.refresh({ root: s.project, files, seen: "gen-1", whole: false })).toEqual(expected);
    }
    expect(calls(s, "refresh")[0]!.arguments).toEqual({ root: s.project, files, seen: "gen-1", whole: false });
  });

  it("gives 'not known' for a cancel (Tachikoma's own), a broken protocol and a process dying mid-call", async () => {
    const s = setup();
    const { p } = standin(s);
    settle(s, { hold: ["refresh"] });
    const cut = new AbortController();
    const cancelled = p.refresh({ ...REFRESH(s), signal: cut.signal });
    await until(() => calls(s, "refresh").length === 1, "the refresh to reach the stand-in");
    cut.abort();
    expect(await cancelled).toEqual({ is: "not known", ours: true, reason: "the refresh was cancelled" });
    await until(() => records(s).some((e) => e.cancelled !== undefined), "the cancel to reach the stand-in");
    expect(starts(s)).toHaveLength(1); // a cancel does not end the process

    settle(s, { garble: "refresh" });
    const broken = await p.refresh(REFRESH(s));
    expect(broken).toMatchObject({ is: "not known", ours: false });
    expect(starts(s)).toHaveLength(1);

    settle(s, { die: "refresh" });
    const died = await p.refresh(REFRESH(s));
    expect(died).toMatchObject({ is: "not known", ours: false });
  });

  it("passes progress on while a refresh runs", async () => {
    const s = setup();
    const { p } = standin(s);
    settle(s, { progress: 3, hold: ["refresh"] });
    const seen: Progress[] = [];
    const refreshing = watch(p.refresh({ ...REFRESH(s), onProgress: (x) => seen.push(x) }));
    await until(() => seen.length === 3, "three progress messages");
    expect(refreshing.settled).toBe(false);
    expect(seen).toEqual([{ done: 1, total: 3, seconds: 0.5 }, { done: 2, total: 3, seconds: 1 },
      { done: 3, total: 3, seconds: 1.5 }]);
    go(s, "refresh");
    await until(() => refreshing.settled, "the refresh's answer");
    expect(refreshing.value).toMatchObject({ is: "published" });
  });

  it("ends a waiting question at once on a cancel, and leaves the process running", async () => {
    const s = setup();
    const { p } = standin(s);
    settle(s, { hold: ["search_code"] });
    const cut = new AbortController();
    const asking = p.ask("x", cut.signal);
    await until(() => calls(s, "search_code").length === 1, "the question to reach the stand-in");
    cut.abort();
    expect(await asking).toEqual({ is: "cancelled" });
    await until(() => records(s).some((e) => e.cancelled === calls(s, "search_code")[0]!.id), "the cancel");
    const pid = starts(s)[0]!.pid;
    expect(alive(pid)).toBe(true);
    expect((await p.status()).is).toBe("status");
    expect(starts(s)).toHaveLength(1);
    // A signal that has already fired ends the question before it is sent.
    expect(await p.ask("x", AbortSignal.abort())).toEqual({ is: "cancelled" });
    expect(calls(s, "search_code")).toHaveLength(1);
  });

  it("starts the process again for the next question after it was killed mid-session", async () => {
    const s = setup();
    const { p } = standin(s);
    expect((await p.ask("x")).is).toBe("found");
    const first = starts(s)[0]!.pid;
    process.kill(first, "SIGKILL");
    await until(() => !alive(first) && !childOf(first), "the first process to be gone");
    expect(await p.ask("x")).toEqual({ is: "found", text: "src/a.ts:1-9  0.5000" });
    expect(starts(s)).toHaveLength(2);
    expect(starts(s)[1]!.pid).not.toBe(first);
  });

  it("reports search off, with the reason, when a start fails, and never starts again", async () => {
    const s = setup();
    const { p } = standin(s);
    expect((await p.ask("x")).is).toBe("found");
    settle(s, { startFail: "ModuleNotFoundError: No module named 'mcp'" });
    const first = starts(s)[0]!.pid;
    process.kill(first, "SIGKILL");
    await until(() => !alive(first) && !childOf(first), "the first process to be gone");
    const off = { is: "off", again: true, reason: "ModuleNotFoundError: No module named 'mcp'" };
    expect(await p.ask("x")).toEqual(off);
    expect(await p.status()).toEqual(off);
    expect(await p.refresh(REFRESH(s))).toEqual(off);
    expect(starts(s)).toHaveLength(2);

    // A first start that fails is off too, not "again"; so is a Python that cannot be started at all.
    const t = setup();
    settle(t, { startFail: "SyntaxError: invalid syntax" });
    expect(await standin(t).p.ask("x")).toEqual({ is: "off", again: false, reason: "SyntaxError: invalid syntax" });
    const u = setup();
    const missing = envPython(path.join(u.top, "no such env"));
    const none = await standin(u, { launch: () => ({ command: missing, args: [] }) }).p.ask("x");
    expect(none).toMatchObject({ is: "off", again: false });
    expect((none as { reason: string }).reason).toMatch(/ENOENT/);
  });

  it("reports off, and starts nothing, when search is not installed", async () => {
    const s = setup();
    writeFileSync(s.paths.ready, "not a ready file");
    const { p, launched } = standin(s);
    expect(await p.ask("x")).toEqual({ is: "off", again: false, reason: "search is not installed" });
    expect(launched).toEqual([]);
  });

  it("holds the install's in-use marks while its process runs, and lets go once a dead process has ended", async () => {
    const s = setup();
    const { p } = standin(s);
    expect(holders(s)).toEqual([]);
    expect((await p.ask("x")).is).toBe("found");
    expect(holders(s)).toHaveLength(2);
    const pid = starts(s)[0]!.pid;
    process.kill(pid, "SIGKILL");
    await until(() => holders(s).length === 0, "the marks to be let go");
    expect(alive(pid)).toBe(false);
  });

  it("stops a process that ignores its input closing: it returns only once the child's exit is seen", async () => {
    const s = setup();
    const killed: ChildProcess[] = [];
    const { p } = standin(s, { kill: (child) => killed.push(child) });
    settle(s, { ignoreInputClose: true });
    expect((await p.ask("x")).is).toBe("found");
    const pid = starts(s)[0]!.pid;
    const child = childOf(pid)!;
    // The library's own signals do not end it here, as SIGTERM ignored and a SIGKILL not yet seen do elsewhere than
    // Windows (where its SIGTERM would end it at once).
    const kill = child.kill.bind(child);
    child.kill = () => true;
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const stopping = watch(p.stop());
      await vi.advanceTimersByTimeAsync(LIBRARY_CLOSE + 1);
      await until(() => killed.length === 1, "stop to end the child itself");
      expect(killed[0]).toBe(child);
      await pause(100); // test-only: a moment in which a stop that did not wait for the exit would have returned
      expect(stopping.settled).toBe(false);
      expect(alive(pid)).toBe(true);
      expect(holders(s)).toHaveLength(2); // the marks are held while the child runs
      vi.useRealTimers();
      process.kill(pid, "SIGKILL");
      await until(() => stopping.settled, "stop to return");
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(holders(s)).toEqual([]);
    } finally {
      // However the test ends, the stand-in, which nothing else would end, is ended here, so afterEach's stop returns
      // and no process outlives the run.
      vi.useRealTimers();
      child.kill = kill;
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("passes its own limit on the start, a search and a refresh: none ends at the library's 60 seconds", async () => {
    const s = setup();
    const { p } = standin(s);
    settle(s, { holdStart: true, hold: ["search_code", "refresh"] });
    const connects = vi.spyOn(Client.prototype, "connect");
    const toolCalls = vi.spyOn(Client.prototype, "callTool");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const asking = watch(p.ask("x"));
    await until(() => records(s).some((e) => e.request === "initialize"), "the start to reach the stand-in");
    await vi.advanceTimersByTimeAsync(LIBRARY_LIMIT + 1);
    await pause(100); // test-only: a moment in which a call the library had ended would have answered
    expect(asking.settled).toBe(false);
    go(s, "start");
    await until(() => calls(s, "search_code").length === 1, "the question to reach the stand-in");
    await vi.advanceTimersByTimeAsync(LIBRARY_LIMIT + 1);
    await pause(100);
    expect(asking.settled).toBe(false);
    go(s, "search_code");
    await until(() => asking.settled, "the answer");
    expect(asking.value).toEqual({ is: "found", text: "src/a.ts:1-9  0.5000" });

    const refreshing = watch(p.refresh(REFRESH(s)));
    await until(() => calls(s, "refresh").length === 1, "the refresh to reach the stand-in");
    await vi.advanceTimersByTimeAsync(LIBRARY_LIMIT + 1);
    await pause(100);
    expect(refreshing.settled).toBe(false);
    go(s, "refresh");
    await until(() => refreshing.settled, "the refresh's answer");
    expect(refreshing.value).toMatchObject({ is: "published" });
    expect(records(s).some((e) => e.cancelled !== undefined)).toBe(false);
    // The limit passed is the longest Node's timer allows (Q7 (a)), on the start and on each call.
    expect(connects.mock.calls.map((c) => c[1])).toEqual([{ timeout: MAX_TIMER_MS }]);
    expect(toolCalls.mock.calls.map((c) => c[0].name)).toEqual(["search_code", "refresh"]);
    for (const c of toolCalls.mock.calls) expect(c[1]).toMatchObject({ timeout: MAX_TIMER_MS });
  });
});

// The real server, with the stand-in model (tests/search/py/fake_server.py). Run where TACHI_TEST_SEARCH_PYTHON names a
// Python with numpy and the MCP package (the local test env, or CI's); skipped elsewhere, unless
// TACHI_TEST_SEARCH_REQUIRED is set, which makes a missing Python a failure.
describe.skipIf(!python && !process.env.TACHI_TEST_SEARCH_REQUIRED)("the window's search process, real server", () => {
  beforeAll(() => {
    if (!python) throw new Error("TACHI_TEST_SEARCH_REQUIRED is set, but TACHI_TEST_SEARCH_PYTHON names no Python");
  });

  // A real server on the setup's index and lock: its own control folder and settings (fake_server.py's), started with
  // the arguments the process gives the shipped program, past its first two (-I and the program).
  function real(s: Setup, settings: Record<string, unknown> = {}) {
    const control = path.join(s.top, `control-${readdirSync(s.top).length}`);
    mkdirSync(control);
    const file = path.join(control, "settings.json");
    writeFileSync(file, JSON.stringify({ device: "cuda", bfloat16: true, control, ...settings }));
    const p = new SearchProcess({
      paths: s.paths,
      index: s.index,
      lock: s.lock,
      env: s.env,
      launch: (_file, args) => ({ command: python!, args: ["-I", "-B", FAKE_SERVER, file, ...args.slice(2)] }),
    });
    made.push(p);
    return { p, control };
  }
  const write = (s: Setup, count: number) => {
    const files: [string, string][] = [];
    for (let i = 0; i < count; i++) {
      writeFileSync(path.join(s.project, `f${i}.ts`), `content ${i}\n`);
      files.push([path.join(s.project, `f${i}.ts`), `f${i}.ts`]);
    }
    return files;
  };
  // The search processes still running: each test's are the only ones, as every earlier test's were stopped.
  const runningNow = () => [...running].filter((c) => c.exitCode === null && c.signalCode === null);

  it("answers a question, with progress from the refresh reaching this client", async () => {
    const s = setup();
    const files = write(s, 3);
    const { p } = real(s);
    const seen: Progress[] = [];
    const got = await p.refresh({ root: s.project, files, seen: null, whole: true, onProgress: (x) => seen.push(x) });
    expect(got).toMatchObject({ is: "published", encoded: 3 });
    expect(seen.map((x) => [x.done, x.total])).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(seen.every((x) => typeof x.seconds === "number" && x.seconds >= 0)).toBe(true);
    const answer = await p.ask("content");
    expect(answer.is).toBe("found");
    expect((answer as { text: string }).text.split("\n")).toHaveLength(3);
  });

  it("ends a waiting search on a cancel, and the server goes on answering", async () => {
    const s = setup();
    write(s, 1);
    const { p, control } = real(s, { hold_load: true });
    // A refresh that may not encode the whole project answers before the model is loaded: the server is up.
    expect(await p.refresh({ ...REFRESH(s), whole: false })).toMatchObject({ is: "failed", outcome: "not allowed" });
    const [child] = runningNow();
    const cut = new AbortController();
    const asking = p.ask("x", cut.signal); // waits for the model's first load, which is held
    cut.abort();
    expect(await asking).toEqual({ is: "cancelled" });
    expect(await p.refresh({ ...REFRESH(s), whole: false })).toMatchObject({ is: "failed", outcome: "not allowed" });
    writeFileSync(path.join(control, "load-go"), "");
    expect(await p.ask("x")).toEqual({ is: "no index" });
    expect(runningNow()).toEqual([child]); // one process throughout
  });

  it("gets 'busy' from a refresh while another real server holds the lock", async () => {
    const s = setup();
    const files = write(s, 3);
    const a = real(s);
    writeFileSync(path.join(a.control, "hold"), "");
    const first = watch(a.p.refresh({ root: s.project, files, seen: null, whole: true }));
    await until(() => existsSync(path.join(a.control, "at")), "the first server's pause between two pieces");
    const b = real(s);
    expect(await b.p.refresh({ root: s.project, files, seen: null, whole: true })).toEqual({ is: "busy" });
    for (const name of ["hold", "at"]) rmSync(path.join(a.control, name)); // the first server goes on
    await until(() => first.settled, "the first refresh's answer");
    expect(first.value).toMatchObject({ is: "published" });
  });

  it("stops a real server paused mid-build; another's refresh is busy until its interpreter has let go of the lock",
    async () => {
      const s = setup();
      const files = write(s, 3);
      const a = real(s);
      writeFileSync(path.join(a.control, "hold"), "");
      const first = watch(a.p.refresh({ root: s.project, files, seen: null, whole: true }));
      await until(() => existsSync(path.join(a.control, "at")), "the first server's pause between two pieces");
      // The first server's process as Node sees it: on Windows the environment's python.exe launcher, whose child is
      // the interpreter that holds the lock and ends just after it (release 11 step 11's report). The lock is the
      // proof the interpreter has stopped: the second server gets it only once the interpreter has let it go.
      const [launcher] = runningNow();
      const b = real(s);
      const stopping = watch(a.p.stop());
      const tries: { got: Refreshed; launcherAlive: boolean; stopped: boolean }[] = [];
      for (;;) {
        const got = await b.p.refresh({ root: s.project, files, seen: null, whole: true });
        tries.push({ got, launcherAlive: alive(launcher!.pid!), stopped: stopping.settled });
        if (got.is !== "busy") break;
        await pause(RETRY);
      }
      expect(tries[0]!.got).toEqual({ is: "busy" });
      const last = tries.at(-1)!;
      expect(last.got).toMatchObject({ is: "published" });
      expect(last.launcherAlive).toBe(false); // the lock was had only once the first server's process had ended
      await until(() => stopping.settled, "the first server's stop");
      expect(launcher!.exitCode !== null || launcher!.signalCode !== null).toBe(true);
      await until(() => first.settled, "the first refresh's end");
      expect(first.value).toMatchObject({ is: "not known", ours: true });
    });
});
