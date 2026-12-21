import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, watch, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { FIGURES } from "../../src/memory/hub.js";
import { LocalServers } from "../../src/providers/localServers.js";
import * as T from "../../src/providers/localText.js";
import { shownFile } from "../../src/settings.js";
import { fileTempDir, marked, RETRY_LIMIT_MS, RETRY_PAUSE_MS, warnUnmarked } from "../helpers.js";

// Release 12c plan, step 22: finding, starting and stopping a local server, with step 21's stand-ins
// (tests/standin/llama.mjs, tests/standin/ollama.mjs) on 127.0.0.1 at ports free at the time. Every process started
// here is ended by its recorded process id at the test's end, and the file fails if one is left.
//
// Ollama has no "loading" answer: its stand-in keeps its port closed until ready (answers.md item 60, UNMEASURED, as
// Ollama is not installed here), so for Ollama "loading" is "nothing answers yet". The two cases built on a loading
// answer, a loading server Tachikoma did not start that goes away and the look against a loading server, run for
// llama.cpp only.

const LLAMA = {
  kind: "llamacpp",
  file: path.resolve("tests/standin/llama.mjs"),
  name: "TACHI_TEST_STANDIN_LLAMA",
  entry: "llamaServer",
  at: "/health",
} as const;
const OLLAMA = {
  kind: "ollama",
  file: path.resolve("tests/standin/ollama.mjs"),
  name: "TACHI_TEST_STANDIN_OLLAMA",
  entry: "ollamaServer",
  at: "/",
} as const;
type Kind = typeof LLAMA | typeof OLLAMA;
const otherKind = (k: Kind) => (k === LLAMA ? OLLAMA : LLAMA);

// The stand-ins' own lines (tests/standin/llama.mjs).
const STARTED = "made-up: started";
const listening = (port: number) => `made-up: listening on http://127.0.0.1:${port}`;
const FAIL_LINES = ["made-up: loading the model", "made-up: the model could not be loaded", "made-up: exiting"];

// Every start's files live here until the file's tests end, so a pid file can still be read after a test fails.
const FILES = fileTempDir("tachi-server-");
// Every process id read from a pid file or started here and not yet seen gone; every pid file, with how many of its
// lines were read.
const recorded = new Set<number>();
const pidFiles = new Map<string, number>();

function text(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
const idsIn = (file: string) => text(file).split(/\s+/).filter(Boolean).map(Number);

// Records the ids on each pid file's whole lines not read before. Each line is read once, so an id already ended is
// never recorded again, as it may since belong to another program, while a later start the system gives the same id
// is still recorded: the system gives ids again within one run of this file, and a launcher's child left out that way
// was left running (answers.md item 72).
function collect() {
  for (const [file, read] of pidFiles) {
    const lines = text(file).split("\n").slice(0, -1);
    for (const line of lines.slice(read)) for (const id of line.split(/\s+/).filter(Boolean)) recorded.add(Number(id));
    pidFiles.set(file, lines.length);
  }
}

// Running: off Windows a process that has ended but is not yet collected (state Z in /proc) is not running
// (tests/providers/standinServers.test.ts).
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

// The tests' retry (tests/helpers.ts): every 50 ms, for up to 2 s; it waits on the system to end a process.
const RETRY = { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS };

// What the processes started here show on their command lines: a stand-in's file (its children in launcher mode too),
// a stand-in's child in child mode (tests/standin/llama.mjs, FOREVER), this file's launcher and its child (CHILD), and
// the second Tachikoma process (SESSION).
const OURS = () => [path.resolve("tests/standin"), "SharedArrayBuffer", LAUNCHER, "made-up: after the launcher", SESSION];

// Kills every recorded process and every one in the pid files by its id, if its command line shows it is one started
// here (answers.md item 73), and waits until each is gone; any other is let go, never ended, with a warning.
// The files are read again after each round (tests/providers/standinServers.test.ts). `ended` gives the ids it killed
// and the others it found running.
async function ended() {
  const killed: number[] = [];
  const others: { pid: number; line: string }[] = [];
  collect();
  while (recorded.size) {
    const ids = [...recorded];
    const found = marked(ids.filter(alive), OURS());
    for (const pid of found.ours) process.kill(pid);
    killed.push(...found.ours);
    others.push(...found.others);
    warnUnmarked(found.others);
    await vi.waitFor(() => expect(found.ours.filter(alive)).toEqual([]), RETRY);
    for (const pid of ids) recorded.delete(pid);
    collect();
  }
  return { killed, unmarked: others };
}
const endAll = async () => void (await ended());

afterAll(async () => {
  expect((await ended()).killed).toEqual([]);
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Resolves once `file` holds `said`, told by a watch on its folder, looked at once more after the watch starts.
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

type Place = Awaited<ReturnType<typeof place>>;

// One stand-in's place: a port (free now unless given), its files in a folder of its own (none made), its environment,
// only PATH, SystemRoot and PATHEXT of the test's own plus the stand-in's switches (answers.md item 31; Windows
// PowerShell starts no program at all without PATHEXT, seen at this step), and the command that starts it there, as a
// user's command would be written for the shell commands run in.
async function place(k: Kind, mode: string, port?: number) {
  const dir = mkdtempSync(path.join(FILES, "start-"));
  const at = (name: string) => path.join(dir, name);
  const files = {
    ready: at("ready"),
    open: at("open"),
    exit: at("exit"),
    pids: at("pids"),
    out: at("out"),
    log: at("log"),
    say: at("say"),
  };
  pidFiles.set(files.pids, 0);
  const p = port ?? (await freePort());
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    PATH: path.dirname(process.execPath),
    PATHEXT: process.env.PATHEXT,
    [k.name]: mode,
    [`${k.name}_READY`]: files.ready,
    [`${k.name}_OPEN`]: files.open,
    [`${k.name}_EXIT`]: files.exit,
    [`${k.name}_PIDS`]: files.pids,
    [`${k.name}_OUT`]: files.out,
    [`${k.name}_LOG`]: files.log,
    [`${k.name}_SAY`]: files.say,
  };
  const program = `"${process.execPath}" "${k.file}" ${p}`;
  const command = process.platform === "win32" ? `& ${program}` : program;
  // Its starts, one line each in its pid file; its requests, one JSON line each.
  const starts = () => text(files.pids).split("\n").filter(Boolean).length;
  const log = () => text(files.log).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { path: string });
  return { k, dir, files, port: p, env, command, address: `http://127.0.0.1:${p}`, starts, log };
}

// Starts a stand-in at its place as the test itself, not through Tachikoma, and waits until its port is open (Ollama
// opens it only once ready).
async function own(p: Place) {
  const child = spawn(process.execPath, [p.k.file, String(p.port)], { env: p.env, stdio: "ignore", windowsHide: true });
  const pid = child.pid!;
  recorded.add(pid);
  // Its own pid file line, written before it could exit, is read first, so its id is not recorded again.
  child.on("exit", () => {
    collect();
    recorded.delete(pid);
  });
  onTestFinished(endAll);
  await written(p.files.out, listening(p.port));
  return child;
}

// The server object for one kind's setting, with its grey lines kept. At the test's end it is stopped, every program it
// started has ended (its record is empty), and every stand-in in a pid file is ended. `minute` shortens the note's
// minute (release 12d plan, step 2, A5).
function servers(
  k: Kind,
  setting?: { address: string; command?: string },
  env?: NodeJS.ProcessEnv,
  cwd = FILES,
  minute?: number,
) {
  const lines: string[] = [];
  // How many programs were on the record as each line was said, and when it was said (performance.now()).
  const running: number[] = [];
  const times: number[] = [];
  const waits = new Set<() => void>();
  const s = new LocalServers({
    ...(setting && { [k.entry]: setting }),
    grey: (line) => {
      lines.push(line);
      running.push(s.started.length);
      times.push(performance.now());
      for (const look of waits) look();
    },
    env,
    cwd,
    noteMinute: minute,
  });
  onTestFinished(async () => {
    s.stop();
    await vi.waitFor(() => expect(s.started).toEqual([]), RETRY);
    await endAll();
  });
  // Resolves once the object has said `line`.
  const said = (line: string) =>
    new Promise<void>((resolve) => {
      const look = () => lines.includes(line) && (waits.delete(look), resolve());
      waits.add(look);
      look();
    });
  // Resolves once `test` holds, looked at now and as each line is said, inside the call that says it.
  const when = (test: () => boolean) =>
    new Promise<void>((resolve) => {
      const look = () => test() && (waits.delete(look), resolve());
      waits.add(look);
      look();
    });
  // The notes said for this kind so far, in order.
  const notes = () => lines.flatMap((line) => noteOf(k, line) ?? []);
  return { s, lines, said, running, times, when, notes };
}
// The server object for a place's setting, with its command and its environment.
const serversAt = (p: Place, minute?: number) =>
  servers(p.k, { address: p.address, command: p.command }, p.env, FILES, minute);

// A line as the note for `k` (W127a, W127b): its minutes and its last line, checked against the words themselves; none
// for any other line.
interface Note {
  minutes: number;
  last?: string;
}
const LAST = " Its last line: ";
function noteOf(k: Kind, line: string): Note | undefined {
  const time = / is still not ready after (?:60 s|(\d+) min)\./.exec(line);
  if (!time) return undefined;
  const minutes = time[1] ? Number(time[1]) : 1;
  const at = line.indexOf(LAST);
  const last = at < 0 ? undefined : line.slice(at + LAST.length);
  return T.stillNotReady(k.kind, minutes, last) === line ? { minutes, last } : undefined;
}

const live = () => new AbortController().signal;
const file = shownFile();
// The error a refused promise gives.
const failure = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(e instanceof Error)) throw new Error("expected a failure");
  return e.message;
};
// W124's last lines, after its first line.
const shownLines = (message: string, k: Kind, code: number) => {
  const head = `${T.startEnded(k.kind, code, [])} Its last lines:\n`;
  expect(message.startsWith(head)).toBe(true);
  return message.slice(head.length);
};

describe.each([LLAMA, OLLAMA])("a local server: $kind", (k) => {
  it("starts with the command, says W120 then W121, is used; the stop kills it and its child and says W126", async () => {
    const p = await place(k, "child");
    writeFileSync(p.files.ready, "");
    const { s, lines } = serversAt(p);
    await s.ready(k.kind, live());
    expect(lines).toEqual([T.starting(k.kind, p.address), T.ready(k.kind)]);
    expect(await s.look(k.kind, live())).toBe(true);
    const ids = idsIn(p.files.pids);
    expect(ids).toHaveLength(2);
    expect(ids.every(alive)).toBe(true);
    s.stop();
    expect(lines.at(-1)).toBe(T.stoppedServer(k.kind));
    await vi.waitFor(() => expect(ids.filter(alive)).toEqual([]), RETRY);
    await vi.waitFor(() => expect(s.started).toEqual([]), RETRY);
  });

  it("uses a server already running and leaves it running after the stop", async () => {
    const theirs = await place(k, "");
    writeFileSync(theirs.files.ready, "");
    const child = await own(theirs);
    const mine = await place(k, "", theirs.port);
    const { s, lines } = serversAt(mine);
    await s.ready(k.kind, live());
    s.stop();
    expect(lines).toEqual([]);
    expect(mine.starts()).toBe(0);
    expect(alive(child.pid!)).toBe(true);
    expect(s.started).toEqual([]);
  });

  it.each([
    ["a different server", "other"],
    ["a redirect", "redirect"],
    ["an unexpected status with no identity", "status"],
  ])("refuses %s with W122 and starts nothing", async (_, what) => {
    const theirs = what === "other" ? await place(otherKind(k), "") : await place(k, what);
    writeFileSync(theirs.files.ready, "");
    await own(theirs);
    const mine = await place(k, "", theirs.port);
    const { s, lines } = serversAt(mine);
    expect(await failure(s.ready(k.kind, live()))).toBe(T.notThatServer(k.kind, mine.address, file));
    expect(lines).toEqual([]);
    expect(mine.starts()).toBe(0);
  });

  it("gives W124 with the program's lines when it exits while loading, and a later request starts it again", async () => {
    const p = await place(k, "fail");
    const { s, lines } = serversAt(p);
    const shown = shownLines(await failure(s.ready(k.kind, live())), k, 1);
    expect(shown.split("\n")).toContain(STARTED);
    expect(shown.endsWith(FAIL_LINES.join("\n"))).toBe(true);
    expect(lines).toEqual([T.starting(k.kind, p.address)]);
    p.env[k.name] = "";
    writeFileSync(p.files.ready, "");
    await s.ready(k.kind, live());
    expect(p.starts()).toBe(2);
    expect(lines).toEqual([T.starting(k.kind, p.address), T.starting(k.kind, p.address), T.ready(k.kind)]);
  });

  it("shows the last lines of an output longer than the limit in W124, from a line start", async () => {
    const p = await place(k, "flood");
    const { s } = serversAt(p);
    const shown = shownLines(await failure(s.ready(k.kind, live())), k, 1);
    expect(shown.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    const numbers = shown.split("\n").map((line) => Number(/^made-up error line (\d+)$/.exec(line)?.[1]));
    expect(numbers.every(Number.isInteger)).toBe(true);
    expect(numbers[0]).toBeGreaterThan(1);
    expect(numbers).toEqual(numbers.map((_, i) => numbers[0]! + i));
  });

  it("starts once for five requests at once against a stopped server, and all five go on", async () => {
    const p = await place(k, "");
    const { s, lines, said } = serversAt(p);
    const requests = Array.from({ length: 5 }, () => s.ready(k.kind, live()));
    await said(T.starting(k.kind, p.address));
    await written(p.files.out, STARTED);
    writeFileSync(p.files.ready, "");
    await Promise.all(requests);
    expect(p.starts()).toBe(1);
    expect(lines).toEqual([T.starting(k.kind, p.address), T.ready(k.kind)]);
  });

  it("of two waiters, the one that stops gets W125 and the other gets the server", async () => {
    const p = await place(k, "");
    const { s, said } = serversAt(p);
    const first = new AbortController();
    const stopped = s.ready(k.kind, first.signal);
    const other = s.ready(k.kind, live());
    await said(T.starting(k.kind, p.address));
    first.abort();
    expect(await failure(stopped)).toBe(T.stoppedWaiting(k.kind));
    writeFileSync(p.files.ready, "");
    await other;
    expect(p.starts()).toBe(1);
  });

  it("the stop called while the port is not yet open kills the program and ends the wait", async () => {
    const p = await place(k, "late-open");
    const { s, lines, said } = serversAt(p);
    const request = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, p.address));
    await written(p.files.out, STARTED);
    const ids = idsIn(p.files.pids);
    s.stop();
    expect(await request).toBe(T.stoppedWaiting(k.kind));
    expect(lines.at(-1)).toBe(T.stoppedServer(k.kind));
    await vi.waitFor(() => expect(ids.filter(alive)).toEqual([]), RETRY);
  });

  it("ends a wait on a connection that never answers with W124 when the program ends", async () => {
    const p = await place(k, "silent");
    const { s } = serversAt(p);
    const request = failure(s.ready(k.kind, live()));
    await written(p.files.out, `made-up: holding GET ${k.at}`);
    writeFileSync(p.files.exit, "");
    expect(shownLines(await request, k, 0).split("\n")).toContain(`made-up: holding GET ${k.at}`);
  });

  it("ends a wait on a connection that never answers with W125 when the caller stops", async () => {
    const p = await place(k, "silent");
    const { s } = serversAt(p);
    const caller = new AbortController();
    const request = failure(s.ready(k.kind, caller.signal));
    await written(p.files.out, `made-up: holding GET ${k.at}`);
    caller.abort();
    expect(await request).toBe(T.stoppedWaiting(k.kind));
  });

  it("starts a server again that was ready and then exited", async () => {
    const p = await place(k, "");
    writeFileSync(p.files.ready, "");
    const { s, lines } = serversAt(p);
    await s.ready(k.kind, live());
    const [first] = idsIn(p.files.pids);
    writeFileSync(p.files.exit, "");
    await vi.waitFor(() => expect(alive(first!)).toBe(false), RETRY);
    await vi.waitFor(() => expect(s.started).toEqual([]), RETRY);
    unlinkSync(p.files.exit);
    await s.ready(k.kind, live());
    expect(p.starts()).toBe(2);
    const twice = [T.starting(k.kind, p.address), T.ready(k.kind)];
    expect(lines).toEqual([...twice, ...twice]);
  });

  it("gives W124 when a launcher exits while its child loads", async () => {
    const p = await place(k, "launcher");
    const { s, said } = serversAt(p);
    const request = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, p.address));
    await written(p.files.out, STARTED);
    if (k === LLAMA) await written(p.files.out, listening(p.port));
    writeFileSync(p.files.exit, "");
    shownLines(await request, k, 0);
    // Its child goes on; the test ends it by its recorded id.
    expect(alive(idsIn(p.files.pids)[1]!)).toBe(true);
  });

  it("uses a server whose launcher exits after its child is ready: no W124, and no W126 at the stop", async () => {
    const p = await place(k, "launcher");
    const { s, lines, said } = serversAt(p);
    const request = s.ready(k.kind, live());
    await said(T.starting(k.kind, p.address));
    writeFileSync(p.files.ready, "");
    await request;
    writeFileSync(p.files.exit, "");
    await vi.waitFor(() => expect(s.started).toEqual([]), RETRY);
    expect(await s.look(k.kind, live())).toBe(true);
    s.stop();
    expect(lines).toEqual([T.starting(k.kind, p.address), T.ready(k.kind)]);
    // The launcher's child goes on; the test ends it by its recorded id.
    expect(alive(idsIn(p.files.pids)[1]!)).toBe(true);
  });

  it("with no setting, starts and says nothing", async () => {
    const { s, lines } = servers(k);
    await s.ready(k.kind, live());
    expect(await s.look(k.kind, live())).toBe(true);
    expect(lines).toEqual([]);
  });

  it("with no command, starts nothing and says W123", async () => {
    const address = `http://127.0.0.1:${await freePort()}`;
    const { s, lines } = servers(k, { address });
    expect(await failure(s.ready(k.kind, live()))).toBe(T.nothingAnswers(k.kind, address, file));
    expect(lines).toEqual([]);
  });

  it("never starts a server at an address not on this PC", async () => {
    const p = await place(k, "");
    const address = `http://127.0.0.2:${p.port}`;
    const { s, lines } = servers(k, { address, command: p.command }, p.env);
    await s.ready(k.kind, live());
    expect(lines).toEqual([]);
    expect(p.starts()).toBe(0);
  });

  it("counts [::1] as this PC", async () => {
    const address = `http://[::1]:${await freePort()}`;
    const { s } = servers(k, { address });
    expect(await failure(s.ready(k.kind, live()))).toBe(T.nothingAnswers(k.kind, address, file));
  });

  it("the look against a stopped server answers no and starts nothing", async () => {
    const p = await place(k, "");
    const { s, lines } = serversAt(p);
    expect(await s.look(k.kind, live())).toBe(false);
    expect(lines).toEqual([]);
    expect(p.starts()).toBe(0);
  });

  it("the look against a connection that never answers ends when its caller stops", async () => {
    const theirs = await place(k, "silent");
    await own(theirs);
    const { s } = servers(k, { address: theirs.address });
    const caller = new AbortController();
    const look = s.look(k.kind, caller.signal);
    await written(theirs.files.out, `made-up: holding GET ${k.at}`);
    caller.abort();
    expect(await look).toBe(false);
  });
});

// Q9's text is what tells Ollama apart: a server answering / with 200 and any other text is refused. A server in this
// test's own process stands in for it, as no stand-in mode answers so.
describe("an Ollama address answering 200 with other text", () => {
  it("is refused with W122 and starts nothing", async () => {
    const server = http.createServer((_, res) => res.writeHead(200).end("made-up"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const mine = await place(OLLAMA, "", (server.address() as net.AddressInfo).port);
    const { s, lines } = serversAt(mine);
    expect(await failure(s.ready("ollama", live()))).toBe(T.notThatServer("ollama", mine.address, file));
    expect(lines).toEqual([]);
    expect(mine.starts()).toBe(0);
  });

  // Codex review fix (answers.md item 95 (3)): the answer is refused as soon as its text stops matching Q9's text or
  // runs past it, never read to its end, so an answer that never ends is not kept whole. Each answer here never ends.
  it("is refused while its answer still comes, once the text stops matching or runs past Q9's text", async () => {
    for (const first of ["made-up", "Ollama is running and more"]) {
      const server = http.createServer((_, res) => void res.writeHead(200).write(first));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
      const mine = await place(OLLAMA, "", (server.address() as net.AddressInfo).port);
      const { s } = serversAt(mine);
      expect(await s.look("ollama", live())).toBe(false);
    }
  });
});

// llama.cpp only: Ollama's stand-in has no loading answer (answers.md item 60).
describe("a loading llama.cpp server Tachikoma did not start", () => {
  const k = LLAMA;

  it("going away ends the wait with no start, and a later request then starts the command", async () => {
    const theirs = await place(k, "");
    const child = await own(theirs);
    const mine = await place(k, "", theirs.port);
    writeFileSync(mine.files.ready, "");
    const { s, lines } = serversAt(mine);
    const request = s.ready(k.kind, live());
    await written(theirs.files.log, '"path":"/health"');
    writeFileSync(theirs.files.exit, "");
    await request;
    await vi.waitFor(() => expect(alive(child.pid!)).toBe(false), RETRY);
    expect(lines).toEqual([]);
    expect(mine.starts()).toBe(0);
    await s.ready(k.kind, live());
    expect(mine.starts()).toBe(1);
    expect(lines).toEqual([T.starting(k.kind, mine.address), T.ready(k.kind)]);
  });

  it("the look against it answers no without waiting", async () => {
    const theirs = await place(k, "");
    await own(theirs);
    const { s } = servers(k, { address: theirs.address });
    expect(await s.look(k.kind, live())).toBe(false);
    expect(theirs.log().map((r) => r.path)).toEqual(["/health"]);
  });
});

// Review fixes (answers.md item 62).

// Only what starts a program on this system: PATH, SystemRoot and PATHEXT of the test's own (answers.md item 31).
const BASE_ENV: NodeJS.ProcessEnv = {
  SystemRoot: process.env.SystemRoot,
  PATH: path.dirname(process.execPath),
  PATHEXT: process.env.PATHEXT,
};
// A command line for the shell commands run in: the program and its arguments, each in double quotes.
const commandOf = (...parts: string[]) => {
  const line = parts.map((part) => `"${part}"`).join(" ");
  return process.platform === "win32" ? `& ${line}` : line;
};

// A server in this test's own process, on 127.0.0.1 at `port` (free now unless given). `answer` takes each request and
// its number, from 1;
// `asked(n)` resolves once n requests have come. Its connections are cut and it is closed at the test's end.
async function inProcess(answer: (req: http.IncomingMessage, res: http.ServerResponse, n: number) => void, port = 0) {
  let count = 0;
  const waits = new Set<() => void>();
  const server = http.createServer((req, res) => {
    count++;
    for (const look of waits) look();
    answer(req, res, count);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const asked = (n: number) =>
    new Promise<void>((resolve) => {
      const look = () => count >= n && (waits.delete(look), resolve());
      waits.add(look);
      look();
    });
  return { address: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, asked, count: () => count };
}
// Each kind's ready answer, as its stand-in gives it.
const answerReady = (k: Kind, res: http.ServerResponse) =>
  k === LLAMA ? res.writeHead(200, { server: "llama.cpp" }).end('{"status":"ok"}') : res.writeHead(200).end(OLLAMA_TEXT);
const OLLAMA_TEXT = "Ollama is running";
// llama.cpp's loading answer (Part C2's status and mark).
const answerLoading = (res: http.ServerResponse) => res.writeHead(503, { server: "llama.cpp" }).end();
// A connection that opens and then ends with no answer.
const drop = (req: http.IncomingMessage) => req.socket.destroy();

// A launcher in A20's form, written for these tests: it starts a child that inherits its output, records both ids,
// says its last line and exits, at once or, given a fourth argument, once that file appears. The child, once its go
// file appears, writes one line on that output and records
// whether the write went through; it then stays until killed (its watch keeps it).
const CHILD = [
  'const fs = require("node:fs"), path = require("node:path");',
  "const [go, result] = process.argv.slice(1);",
  "process.stdout.on('error', () => {});",
  "let wrote = false;",
  "const look = () => {",
  "  if (wrote || !fs.existsSync(go)) return;",
  "  wrote = true;",
  "  process.stdout.write('made-up: after the launcher\\n', (e) => fs.appendFileSync(result, 'done: ' + (e ? 'error ' + e.code : 'ok')));",
  "};",
  "fs.watch(path.dirname(go), look);",
  "look();",
].join("\n");
const LAUNCHER = path.join(FILES, "launcher.mjs");
writeFileSync(
  LAUNCHER,
  [
    'import { spawn } from "node:child_process";',
    'import { appendFileSync, existsSync, watch } from "node:fs";',
    'import { dirname } from "node:path";',
    "const [pids, go, result, hold] = process.argv.slice(2);",
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(CHILD)}, go, result], { stdio: "inherit", detached: true, windowsHide: true });`,
    "appendFileSync(pids, `${process.pid} ${child.pid}\\n`);",
    "const leave = () => process.exit(0);",
    "const held = () => { const look = () => existsSync(hold) && leave(); watch(dirname(hold), look); look(); };",
    'process.stdout.write("made-up: launched\\n", () => (hold ? held() : leave()));',
  ].join("\n"),
);

// A second Tachikoma process that makes one setting's address ready, prints what that gave and ends its session
// (tests/providers/localServers-child.ts).
const SESSION = path.resolve("tests/providers/localServers-child.ts");

describe.each([LLAMA, OLLAMA])("review fixes: $kind", (k) => {
  it("uses the server when the program ends while a check is in flight and the server is ready (A20)", async () => {
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    const program = await place(k, "");
    const { s, lines, said } = servers(k, { address, command: program.command }, program.env);
    const request = s.ready(k.kind, live());
    await said(T.starting(k.kind, address));
    let held = false;
    const server = await inProcess((_, res) => {
      if (held) return void answerReady(k, res);
      held = true; // the first check is held with no answer
    }, port);
    await server.asked(1);
    writeFileSync(program.files.exit, "");
    await request;
    expect(lines).toEqual([T.starting(k.kind, address), T.ready(k.kind)]);
    expect(server.count()).toBe(2);
  });

  it("keeps reading a launcher's output: its last line is in W124, and its child can still write", async () => {
    const p = await place(k, "");
    const go = path.join(p.dir, "go");
    const result = path.join(p.dir, "result");
    const command = commandOf(process.execPath, LAUNCHER, p.files.pids, go, result);
    const { s } = servers(k, { address: p.address, command }, BASE_ENV);
    const shown = shownLines(await failure(s.ready(k.kind, live())), k, 0);
    expect(shown.split("\n")).toContain("made-up: launched");
    const child = idsIn(p.files.pids)[1]!;
    writeFileSync(go, "");
    await written(result, "done: ");
    expect(text(result)).toBe("done: ok");
    expect(alive(child)).toBe(true);
  });

  it("lets the session's process end though a launcher's child still holds the start command's output", async () => {
    const p = await place(k, "");
    const command = commandOf(process.execPath, LAUNCHER, p.files.pids, path.join(p.dir, "go"), path.join(p.dir, "result"));
    const args = ["--import", "tsx", SESSION, k.kind, p.address, command, FILES];
    const session = spawn(process.execPath, args, { env: BASE_ENV, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const pid = session.pid!;
    recorded.add(pid);
    onTestFinished(endAll);
    let out = "";
    session.stdout!.setEncoding("utf8").on("data", (d: string) => (out += d));
    session.stderr!.setEncoding("utf8").on("data", (d: string) => (out += d));
    // It ends by itself, or the test runs out of its time.
    const code = await new Promise((resolve) => session.on("exit", resolve));
    recorded.delete(pid);
    expect(out).toContain(T.startEnded(k.kind, 0, []));
    expect(code).toBe(0);
    expect(alive(idsIn(p.files.pids)[1]!)).toBe(true);
  });

  it("refuses another server answering during its own start with W122, and stops the program at once", async () => {
    const program = await place(otherKind(k), "");
    writeFileSync(program.files.ready, "");
    const { s, lines } = servers(k, { address: program.address, command: program.command }, program.env);
    expect(await failure(s.ready(k.kind, live()))).toBe(T.notThatServer(k.kind, program.address, file));
    expect(lines).toEqual([T.starting(k.kind, program.address)]);
    const ids = idsIn(program.files.pids);
    expect(ids).toHaveLength(1);
    await vi.waitFor(() => expect(ids.filter(alive)).toEqual([]), RETRY);
    await vi.waitFor(() => expect(s.started).toEqual([]), RETRY);
  });

  it('counts "command": "" as no command: W123, nothing started', async () => {
    const address = `http://127.0.0.1:${await freePort()}`;
    const { s, lines } = servers(k, { address, command: "" }, BASE_ENV);
    expect(await failure(s.ready(k.kind, live()))).toBe(T.nothingAnswers(k.kind, address, file));
    expect(lines).toEqual([]);
    expect(s.started).toEqual([]);
  });

  it("runs the command in the folder it is given", async () => {
    const where = mkdtempSync(path.join(FILES, "cwd-"));
    const out = path.join(mkdtempSync(path.join(FILES, "out-")), "cwd").replaceAll("\\", "/");
    const command = commandOf(process.execPath, "-e", `require('fs').writeFileSync('${out}', process.cwd())`);
    const address = `http://127.0.0.1:${await freePort()}`;
    const { s } = servers(k, { address, command }, BASE_ENV, where);
    expect(await failure(s.ready(k.kind, live()))).toBe(T.startEnded(k.kind, 0, []));
    expect(realpathSync.native(text(out))).toBe(realpathSync.native(where));
  });

  it("goes on with no start when the first ask's connection ends with no answer", async () => {
    const server = await inProcess(drop);
    const program = await place(k, "");
    const { s, lines } = servers(k, { address: server.address, command: program.command }, program.env);
    await s.ready(k.kind, live());
    expect(lines).toEqual([]);
    expect(program.starts()).toBe(0);
  });

  it("keeps waiting on its own start when a check's connection ends with no answer", async () => {
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    const program = await place(k, "");
    const { s, lines, said } = servers(k, { address, command: program.command }, program.env);
    const request = s.ready(k.kind, live());
    await said(T.starting(k.kind, address));
    const server = await inProcess((req, res, n) => (n === 1 ? drop(req) : answerReady(k, res)), port);
    await request;
    expect(server.count()).toBe(2);
    expect(lines).toEqual([T.starting(k.kind, address), T.ready(k.kind)]);
  });

  it("the session's end during the first check stops the request, starting nothing", async () => {
    const server = await inProcess(() => {});
    const program = await place(k, "");
    const { s, lines } = servers(k, { address: server.address, command: program.command }, program.env);
    const request = s.ready(k.kind, live());
    await server.asked(1);
    s.stop();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(lines).toEqual([]);
    expect(program.starts()).toBe(0);
  });
});

// llama.cpp only: Ollama has no loading answer (answers.md item 60), and its check is not by status.
describe("review fixes: llama.cpp", () => {
  const k = LLAMA;

  it("refuses a 500 with the llama.cpp mark with W122; only 503 is loading", async () => {
    const theirs = await place(k, "error");
    await own(theirs);
    const health = await new Promise<http.IncomingMessage>((resolve, reject) =>
      http.get(`${theirs.address}/health`, { agent: false }, (res) => (res.resume(), resolve(res))).on("error", reject),
    );
    expect([health.statusCode, health.headers.server]).toEqual([500, "llama.cpp"]);
    const mine = await place(k, "", theirs.port);
    const { s, lines } = serversAt(mine);
    expect(await failure(s.ready(k.kind, live()))).toBe(T.notThatServer(k.kind, mine.address, file));
    expect(lines).toEqual([]);
    expect(mine.starts()).toBe(0);
  });

  it("says W121 when a loading server it did not start becomes ready after a wait", async () => {
    const theirs = await place(k, "");
    await own(theirs);
    const mine = await place(k, "", theirs.port);
    const { s, lines } = serversAt(mine);
    const request = s.ready(k.kind, live());
    await written(theirs.files.log, '"path":"/health"');
    writeFileSync(theirs.files.ready, "");
    await request;
    expect(lines).toEqual([T.ready(k.kind)]);
    expect(mine.starts()).toBe(0);
  });

  it("ends the wait on a loading server it did not start when a check's connection ends with no answer", async () => {
    const server = await inProcess((req, res, n) => (n === 1 ? answerLoading(res) : drop(req)));
    const program = await place(k, "");
    const { s, lines } = servers(k, { address: server.address, command: program.command }, program.env);
    await s.ready(k.kind, live());
    expect(server.count()).toBe(2);
    expect(lines).toEqual([]);
    expect(program.starts()).toBe(0);
  });

  it("the session's end during a wait on a loading server it did not start gives W125", async () => {
    const server = await inProcess((_, res) => answerLoading(res));
    const { s } = servers(k, { address: server.address });
    const request = failure(s.ready(k.kind, live()));
    await server.asked(2);
    s.stop();
    expect(await request).toBe(T.stoppedWaiting(k.kind));
  });
});

// Review fixes (answers.md item 63).

describe.each([LLAMA, OLLAMA])("re-check fixes: $kind", (k) => {
  it("ends the last check after the command ends within one pause: W124, and the shared start is cleared", async () => {
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    const program = await place(k, "");
    const { s, said } = servers(k, { address, command: program.command }, program.env);
    const request = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, address));
    // Something that holds the port open and never answers, as a launcher's silent child would.
    const server = await inProcess(() => {}, port);
    await server.asked(1);
    writeFileSync(program.files.exit, "");
    shownLines(await request, k, 0);
    expect(server.count()).toBe(2);
    // A later request asks again rather than joining the old start: its own stop ends its first ask as a stopped
    // request, where a joined wait would give W125.
    const caller = new AbortController();
    const later = s.ready(k.kind, caller.signal);
    await server.asked(3);
    caller.abort();
    await expect(later).rejects.toMatchObject({ name: "AbortError" });
  });

  it("W124 holds the last line of a program that printed well over the limit and then ended", async () => {
    // Ten times the limit: the reviewer's "several hundred KB" (answers.md item 63). On this PC it passes with W124's
    // wait for the output removed too (the last check takes long enough for the output to arrive), so it pins the
    // last line shown, not that wait.
    const code = `process.stdout.write('x'.repeat(${10 * MAX_TOOL_OUTPUT}) + '\\nmade-up: the last line\\n')`;
    const command = commandOf(process.execPath, "-e", code);
    const address = `http://127.0.0.1:${await freePort()}`;
    const { s } = servers(k, { address, command }, BASE_ENV);
    expect(await failure(s.ready(k.kind, live()))).toBe(T.startEnded(k.kind, 0, ["made-up: the last line"]));
  });
});

// llama.cpp only: the last check's "loading" answer, after which the pause begins, is llama.cpp's.
describe("re-check fixes: llama.cpp", () => {
  const k = LLAMA;

  it("the session's end during the W124 pause gives W125", async () => {
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    const p = await place(k, "");
    const hold = path.join(p.dir, "hold");
    const command = commandOf(process.execPath, LAUNCHER, p.files.pids, path.join(p.dir, "go"), path.join(p.dir, "result"), hold);
    const { s, said } = servers(k, { address, command }, BASE_ENV);
    const request = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, address));
    // Every check is answered "loading". The last one, the only one that comes once the program has left the record, is
    // read and its connection let go before the pause starts; when that connection closes here, the session ends. The
    // launcher's child holds the output open, so the pause is not cut short by it closing.
    await inProcess((req, res) => {
      if (s.started.length === 0) req.socket.once("close", () => s.stop());
      answerLoading(res);
    }, port);
    writeFileSync(hold, "");
    expect(await request).toBe(T.stoppedWaiting(k.kind));
  });
});

// Release 12d plan, step 2: the note while a start Tachikoma made is waited for. The note's minute here is
// RETRY_PAUSE_MS (tests/helpers.ts, 50 ms), shorter than the pause between two checks (FIGURES.startCheck, 100 ms,
// src/memory/hub.ts), as the gap test needs. Nothing here rests on how fast the PC is: notes are waited for, never
// timed; the minutes said are checked as rising, and as numbers only where the test holds the clock or counts pauses
// it can see (the stand-in's logged checks, each one pause after the one before); and "no note" is checked after
// three minutes by the clock, which a note timer left running would fire within, as Node runs timers in the order
// they fall due.
const MINUTE = RETRY_PAUSE_MS;
const minutesPass = () => pause(3 * MINUTE);
const minutesOf = (notes: Note[]) => notes.map((n) => n.minutes);
const expectRising = (minutes: number[]) =>
  expect(minutes.every((m, i) => i === 0 || m > minutes[i - 1]!), `minutes said: ${minutes.join(", ")}`).toBe(true);
// The checks the stand-in at `p` has logged; `checked` resolves once there are `n`, told by a watch on its folder.
const checks = (p: Place) => text(p.files.log).split("\n").length - 1;
function checked(p: Place, n: number): Promise<void> {
  return new Promise((resolve) => {
    const watcher = watch(p.dir, () => look());
    onTestFinished(() => watcher.close());
    const look = () => {
      if (checks(p) < n) return;
      watcher.close();
      resolve();
    };
    look();
  });
}

describe("the still-not-ready note (release 12d plan, step 2)", () => {
  const k = LLAMA;

  it("says a note each minute while a started llama.cpp keeps answering Loading model, the minutes rising, a note after its line was printed carrying that line", async () => {
    const p = await place(k, "");
    const { s, lines, when, notes } = serversAt(p, MINUTE);
    const request = s.ready(k.kind, live());
    await written(p.files.out, listening(p.port));
    const from = notes().length;
    await when(() => notes().slice(from).some((n) => n.last === listening(p.port)));
    // A check answered "Loading model" (the stand-in logs each before answering), and the notes go on after it.
    await checked(p, 1);
    const answered = notes().length;
    await when(() => notes().length >= answered + 2);
    writeFileSync(p.files.ready, "");
    await request;
    expect(lines[0]).toBe(T.starting(k.kind, p.address));
    expect(lines.at(-1)).toBe(T.ready(k.kind));
    expect(lines.slice(1, -1)).toHaveLength(notes().length);
    expectRising(minutesOf(notes()));
  });

  it("says the note for a server that takes the connection and never answers", async () => {
    const p = await place(k, "silent");
    const { s, when, notes } = serversAt(p, MINUTE);
    const request = failure(s.ready(k.kind, live()));
    await written(p.files.out, `made-up: holding GET ${k.at}`);
    // Notes go on while that one check is held unanswered: the clock is the note's own. (The quick checks before the
    // port opened are not counted on.)
    const held = notes().length;
    await when(() => notes().length >= held + 3);
    expect(text(p.files.out).split("made-up: holding").length - 1).toBe(1);
    expectRising(minutesOf(notes()));
    writeFileSync(p.files.exit, "");
    shownLines(await request, k, 0);
  });

  it("says the note for an Ollama whose port stays closed, with Ollama's name", async () => {
    const p = await place(OLLAMA, "");
    const { s, lines, when, notes } = serversAt(p, MINUTE);
    const request = s.ready("ollama", live());
    await written(p.files.out, STARTED);
    const from = notes().length;
    await when(() => notes().slice(from).some((n) => n.last === STARTED));
    writeFileSync(p.files.ready, "");
    await request;
    expect(lines[0]).toBe(T.starting("ollama", p.address));
    expect(lines.at(-1)).toBe(T.ready("ollama"));
    expect(lines.slice(1, -1).every((line) => noteOf(OLLAMA, line))).toBe(true);
    expect(lines.slice(1, -1).length).toBeGreaterThan(0);
    expectRising(minutesOf(notes()));
  });

  it("leaves the last line off while the command has printed nothing", async () => {
    const p = await place(k, "quiet");
    const { s, when, notes } = serversAt(p, MINUTE);
    const request = failure(s.ready(k.kind, live()));
    await when(() => notes().length >= 3);
    expect(text(p.files.out)).toBe("");
    expect(notes().map((n) => n.last)).toEqual([undefined, undefined, undefined]);
    s.stop();
    expect(await request).toBe(T.stoppedWaiting(k.kind));
  });

  it("takes the last line afresh at each note", async () => {
    const p = await place(k, "quiet");
    const { s, when, notes } = serversAt(p, MINUTE);
    const request = failure(s.ready(k.kind, live()));
    for (const line of ["made-up: first", "made-up: second"]) {
      appendFileSync(p.files.say, `${line}\n`);
      await written(p.files.out, line);
      const from = notes().length;
      await when(() => notes().slice(from).some((n) => n.last === line));
    }
    // In order: none while nothing was printed, then the first line, then the second, never the first again.
    const lasts = notes().map((n) => n.last);
    const changes = lasts.filter((last, i) => i === 0 || last !== lasts[i - 1]);
    expect(changes.filter((last) => last !== undefined)).toEqual(["made-up: first", "made-up: second"]);
    expect(changes.indexOf(undefined)).toBeLessThanOrEqual(0);
    expectRising(minutesOf(notes()));
    s.stop();
    expect(await request).toBe(T.stoppedWaiting(k.kind));
  });

  it("five requests sharing one start get one note per minute, not five", async () => {
    const p = await place(k, "");
    const { s, when, notes, said } = serversAt(p, MINUTE);
    const requests = Array.from({ length: 5 }, () => s.ready(k.kind, live()));
    await said(T.starting(k.kind, p.address));
    await when(() => notes().length >= 3);
    expectRising(minutesOf(notes()));
    writeFileSync(p.files.ready, "");
    await Promise.all(requests);
    expect(p.starts()).toBe(1);
  });

  it("goes quiet when the last waiting request stops, and the server goes on starting", async () => {
    const p = await place(k, "");
    const { s, lines, when, notes, said } = serversAt(p, MINUTE);
    const callers = [new AbortController(), new AbortController()];
    const requests = callers.map((c) => failure(s.ready(k.kind, c.signal)));
    await when(() => notes().length >= 1);
    callers[0]!.abort();
    expect(await requests[0]).toBe(T.stoppedWaiting(k.kind));
    // One request still waits, so the notes go on.
    const one = notes().length;
    await when(() => notes().length > one);
    callers[1]!.abort();
    expect(await requests[1]).toBe(T.stoppedWaiting(k.kind));
    const quiet = lines.length;
    // Four more checks: at least three pauses of FIGURES.startCheck, six of the note's minutes.
    await checked(p, checks(p) + 4);
    expect(lines.length).toBe(quiet);
    writeFileSync(p.files.ready, "");
    await said(T.ready(k.kind));
    expect(lines.slice(quiet)).toEqual([T.ready(k.kind)]);
    expect(p.starts()).toBe(1);
  });

  it("a request that joins again gets the next note at the next whole minute from the start, with the time from the start", async () => {
    const p = await place(k, "");
    const { s, lines, times, when, notes } = serversAt(p, MINUTE);
    const caller = new AbortController();
    const first = failure(s.ready(k.kind, caller.signal));
    await when(() => notes().length >= 2);
    caller.abort();
    expect(await first).toBe(T.stoppedWaiting(k.kind));
    const last = notes().at(-1)!.minutes;
    const before = notes().length;
    const quiet = lines.length;
    // Four more checks: at least three pauses of FIGURES.startCheck after the last note, so at least `last` + 6 minutes
    // from the start by the time the request joins again.
    await checked(p, checks(p) + 4);
    expect(lines.length).toBe(quiet);
    // The join is made in the middle of a minute counted from the start's begin time, which is when W120 was said (the
    // begin time is set in the same synchronous step). This process is held there by a wait (not work), again if it
    // woke too far from the middle. The note must then come at the next whole minute from the begin time, about half a
    // minute after the join, not one minute after the join. A timer of the test's own, set halfway between those two
    // moments, tells which came: Node runs timers in the order they fall due, however slow the PC is.
    const begun = times[lines.indexOf(T.starting(k.kind, p.address))]!;
    const phase = () => ((performance.now() - begun) % MINUTE) / MINUTE;
    do {
      let middle = begun + (Math.floor((performance.now() - begun) / MINUTE) + 0.5) * MINUTE;
      if (middle < performance.now()) middle += MINUTE;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, middle - performance.now());
    } while (Math.abs(phase() - 0.5) > 0.15);
    const join = performance.now();
    const minute = Math.floor((join - begun) / MINUTE) + 1; // the next whole minute from the start
    const again = s.ready(k.kind, live());
    const halfway = pause((begun + minute * MINUTE + join + MINUTE) / 2 - performance.now()).then(() => notes().length);
    expect(lines.length).toBe(quiet); // no note at the join itself
    expect(await halfway).toBeGreaterThan(before);
    expect(notes()[before]!.minutes).toBeGreaterThanOrEqual(minute);
    // One minute's margin below `last` + 6 for timers that fire a millisecond early.
    expect(notes()[before]!.minutes).toBeGreaterThanOrEqual(last + (3 * FIGURES.startCheck) / MINUTE - 1);
    expectRising(minutesOf(notes()));
    writeFileSync(p.files.ready, "");
    await again;
  });

  it("a late firing says one note with the minutes passed by then, skipping the ones missed", async () => {
    const p = await place(k, "");
    const { s, when, notes } = serversAt(p, MINUTE);
    const request = s.ready(k.kind, live());
    // Inside the call that says the first note, this process is held for four minutes (a wait, not work), so the next
    // firing comes late: by then at least the first note's minutes + 3 have passed.
    let held = 0;
    await when(() => {
      const note = notes()[0];
      if (!note) return false;
      held = note.minutes;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4 * MINUTE);
      return true;
    });
    await when(() => notes().length >= 3);
    expect(notes()[1]!.minutes).toBeGreaterThanOrEqual(held + 3);
    expectRising(minutesOf(notes()));
    writeFileSync(p.files.ready, "");
    await request;
  });

  it("says no note after the server is ready", async () => {
    const p = await place(k, "");
    const { s, lines, when, notes } = serversAt(p, MINUTE);
    const request = s.ready(k.kind, live());
    await when(() => notes().length >= 1);
    writeFileSync(p.files.ready, "");
    await request;
    const ready = lines.length;
    expect(lines.at(-1)).toBe(T.ready(k.kind));
    await minutesPass();
    expect(lines.length).toBe(ready);
  });

  it("says no note between the command's end and W124", async () => {
    // The gap: the launcher exits while its child holds the output open, so the output wait lasts its whole pause.
    expect(MINUTE).toBeLessThan(FIGURES.startCheck);
    const address = `http://127.0.0.1:${await freePort()}`;
    const p = await place(k, "");
    const hold = path.join(p.dir, "hold");
    const command = commandOf(process.execPath, LAUNCHER, p.files.pids, path.join(p.dir, "go"), path.join(p.dir, "result"), hold);
    const { s, lines, running, when, notes } = servers(k, { address, command }, BASE_ENV, FILES, MINUTE);
    const request = failure(s.ready(k.kind, live()));
    await when(() => notes().length >= 1);
    writeFileSync(hold, "");
    expect(shownLines(await request, k, 0).split("\n")).toContain("made-up: launched");
    // Every note was said while the program was still on the record.
    const onRecord = lines.flatMap((line, i) => (noteOf(k, line) ? [running[i]] : []));
    expect(onRecord.length).toBeGreaterThan(0);
    expect(onRecord.every((n) => n! > 0)).toBe(true);
  });

  it("says no note after another server answers", async () => {
    const port = await freePort();
    const p = await place(k, "quiet", port);
    const { s, lines, when, notes } = serversAt(p, MINUTE);
    const request = failure(s.ready(k.kind, live()));
    await when(() => notes().length >= 1);
    await inProcess((_, res) => void res.writeHead(404).end(), port);
    expect(await request).toBe(T.notThatServer(k.kind, p.address, file));
    const refused = lines.length;
    await minutesPass();
    expect(lines.length).toBe(refused);
  });

  it("says no note after the session's end", async () => {
    const p = await place(k, "");
    const { s, lines, when, notes } = serversAt(p, MINUTE);
    const request = failure(s.ready(k.kind, live()));
    await when(() => notes().length >= 1);
    s.stop();
    const stopped = lines.length;
    expect(lines.at(-1)).toBe(T.stoppedServer(k.kind));
    expect(await request).toBe(T.stoppedWaiting(k.kind));
    await minutesPass();
    expect(lines.length).toBe(stopped);
  });
});

// Release 12d plan, step 3: the note while a server Tachikoma did not start is loading, and the second look. llama.cpp
// only: the loading answer is llama.cpp's (answers.md item 60). The server here is one in the test's own process, so
// the test decides each check's answer; the minute and the "no note" checks are step 2's.
describe("the note on a loading server Tachikoma did not start (release 12d plan, step 3)", () => {
  const k = LLAMA;

  it("two requests waiting on a loading server Tachikoma did not start get one note per minute, without a last line", async () => {
    let ready = false;
    const server = await inProcess((_, res) => (ready ? answerReady(k, res) : answerLoading(res)));
    const { s, lines, when, notes } = servers(k, { address: server.address }, undefined, FILES, MINUTE);
    const requests = [s.ready(k.kind, live()), s.ready(k.kind, live())];
    await server.asked(2);
    // One clock says rising minutes; a clock for each request would say each minute twice.
    await when(() => notes().length >= 3);
    ready = true;
    await Promise.all(requests);
    expectRising(minutesOf(notes()));
    expect(notes().every((n) => n.last === undefined)).toBe(true);
    expect(lines.every((line) => noteOf(k, line) || line === T.ready(k.kind))).toBe(true);
  });

  it("the note ends when the last of them stops, and a later request starts a new clock", async () => {
    const server = await inProcess((_, res) => answerLoading(res));
    const { s, lines, times, when, notes } = servers(k, { address: server.address }, undefined, FILES, MINUTE);
    const callers = [new AbortController(), new AbortController()];
    const requests = callers.map((c) => failure(s.ready(k.kind, c.signal)));
    await server.asked(2);
    // At least four minutes from the clock's begin time once a note says 4 (a timer fires at most about a millisecond
    // early, and the minutes said are never fewer than the minute it was set for).
    await when(() => notes().some((n) => n.minutes >= 4));
    callers[0]!.abort();
    expect(await requests[0]).toBe(T.stoppedWaiting(k.kind));
    // One request still waits, so the notes go on.
    const one = notes().length;
    await when(() => notes().length > one);
    callers[1]!.abort();
    expect(await requests[1]).toBe(T.stoppedWaiting(k.kind));
    const quiet = lines.length;
    await minutesPass();
    expect(lines.length).toBe(quiet);
    // A later request, told apart from the old clock by the old clock's begin time, not by how long anything took. The
    // old clock's last note, saying `m` at `t`, puts that begin time at or before `t` less `m` minutes, plus a
    // millisecond for a timer that fires early (`oldBegun`). Kept, the old clock would make the later request's first
    // note say at least the minutes from `oldBegun` to when it is said (`fromOld`), less 2 for rounding. A new clock
    // begins after `join`, which is at least `m` (5 or more here) + 3 minutes of quiet after `oldBegun`, so its note
    // says at most `fromOld` less 7, or 60 s; `fromOld` is at least 7, so either is at most `fromOld` less 4.
    const last = lines.findLastIndex((line, i) => i < quiet && noteOf(k, line));
    const oldBegun = times[last]! - noteOf(k, lines[last]!)!.minutes * MINUTE + 1;
    const caller = new AbortController();
    const before = notes().length;
    const later = failure(s.ready(k.kind, caller.signal));
    await when(() => notes().length > before);
    const at = lines.findIndex((line, i) => i >= quiet && noteOf(k, line));
    const fromOld = (times[at]! - oldBegun) / MINUTE;
    const minutes = noteOf(k, lines[at]!)!.minutes;
    expect(minutes, `minutes from the old begin time: ${fromOld}`).toBeLessThanOrEqual(fromOld - 4);
    caller.abort();
    expect(await later).toBe(T.stoppedWaiting(k.kind));
  });

  it("says no note after that server is ready, and none after it goes away", async () => {
    // Two requests wait. Once the test turns the server, the first check to come is answered (ready, or its connection
    // dropped: gone) and every later one is held, so the other request still waits while the test listens for notes.
    for (const turn of ["ready", "gone"] as const) {
      let turned = false;
      let answered = false;
      let hold!: (answer: () => void) => void;
      const held = new Promise<() => void>((resolve) => (hold = resolve));
      const server = await inProcess((req, res) => {
        if (!turned) return answerLoading(res);
        const answer = () => (turn === "ready" ? answerReady(k, res) : drop(req));
        if (answered) return hold(answer);
        answered = true;
        answer();
      });
      const { s, lines, when, notes } = servers(k, { address: server.address }, undefined, FILES, MINUTE);
      const requests = [s.ready(k.kind, live()), s.ready(k.kind, live())];
      await server.asked(2);
      await when(() => notes().length >= 1);
      turned = true;
      // The request that saw it goes on (with W121 when ready, no line when gone); the other still waits.
      await Promise.race(requests);
      const after = lines.length;
      await minutesPass();
      expect(lines.length, turn).toBe(after);
      (await held)();
      await Promise.all(requests);
      if (turn === "ready") expect(lines[after - 1]).toBe(T.ready(k.kind));
      expect(lines.slice(after).every((line) => !noteOf(k, line)), turn).toBe(true);
    }
  });

  // Second Codex pass (answers.md items 54 and 55): a new request's first check that finds the server ready ends the note,
  // as a waiting request's check does; one that finds it gone, another server or nothing there leaves the note to the
  // waiting requests' own checks, as the server may answer loading again. The waiting request keeps its own check.
  const finds = { ready: "that server ready", gone: "that server gone", other: "another server there", nothing: "nothing there" };
  type Turn = keyof typeof finds;
  // A server of the test's own answering loading while a request waits on it, until the test holds the next check (the
  // waiting request's); then each check as `turn` says, or as the phase the test sets. With nothing there, it is closed
  // once that check is held (new connections refused, the held one open); `reopen` listens again on its port. Then the
  // new request's first check, its outcome checked.
  async function heldCheck(turn: Turn) {
    let phase: "loading" | "hold" | "turn" | "ready" = "loading";
    let held!: http.ServerResponse;
    let came!: () => void;
    const arrived = new Promise<void>((resolve) => (came = resolve));
    const answer = (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (phase === "loading") return answerLoading(res);
      if (phase === "hold") {
        phase = "turn";
        held = res;
        return came();
      }
      if (phase === "ready" || turn === "ready") return answerReady(k, res);
      if (turn === "gone") return drop(req);
      res.writeHead(404).end();
    };
    const listen = async (port = 0) => {
      const server = http.createServer(answer);
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      });
      return server;
    };
    const server = await listen();
    const port = (server.address() as net.AddressInfo).port;
    const address = `http://127.0.0.1:${port}`;
    const { s, lines, when, notes } = servers(k, { address }, undefined, FILES, MINUTE);
    const waiting = s.ready(k.kind, live());
    waiting.catch(() => {}); // stopped at the test's end when an expectation below fails
    await when(() => notes().length >= 1);
    phase = "hold";
    await arrived;
    if (turn === "nothing") server.close();
    const got = await s.ready(k.kind, live()).then(
      () => "went on",
      (err: Error) => err.message,
    );
    const expected = { ready: "went on", gone: "went on", other: T.notThatServer(k.kind, address, file), nothing: T.nothingAnswers(k.kind, address, file) };
    expect(got, turn).toBe(expected[turn]);
    return { address, lines, notes, waiting, held: () => held, set: (p: typeof phase) => (phase = p), reopen: () => listen(port) };
  }

  it(`says no note after a new request's first check finds ${finds.ready}, while a request's check on that server is held`, async () => {
    const w = await heldCheck("ready");
    const after = w.lines.length;
    await minutesPass();
    expect(w.lines.length).toBe(after);
    // The waiting request's own check goes on: answered ready, it says W121 and goes on.
    answerReady(k, w.held());
    await w.waiting;
    expect(w.lines.slice(after)).toEqual([T.ready(k.kind)]);
  });

  for (const turn of ["gone", "other", "nothing"] as const) {
    it(`keeps the note after a new request's first check finds ${finds[turn]}, and ends it at the waiting request's own check finding the same`, async () => {
      const w = await heldCheck(turn);
      const from = w.notes().length;
      await minutesPass();
      expect(w.notes().length, turn).toBeGreaterThan(from);
      // The held check finds the same: its connection dropped, a 404, or loading and then nothing there at the next.
      if (turn === "gone") w.held().socket!.destroy();
      else if (turn === "other") w.held().writeHead(404).end();
      else answerLoading(w.held());
      const ended = await w.waiting.then(
        () => "went on",
        (err: Error) => err.message,
      );
      expect(ended, turn).toBe(turn === "other" ? T.notThatServer(k.kind, w.address, file) : "went on");
      const after = w.lines.length;
      await minutesPass();
      expect(w.lines.length, turn).toBe(after);
    });

    it(`keeps the note after a new request's first check finds ${finds[turn]}, while the server goes back to loading, until W121`, async () => {
      const w = await heldCheck(turn);
      if (turn === "nothing") await w.reopen();
      w.set("loading");
      answerLoading(w.held());
      const from = w.notes().length;
      await minutesPass();
      expect(w.notes().length, turn).toBeGreaterThan(from);
      w.set("ready");
      await w.waiting;
      expect(w.lines.at(-1), turn).toBe(T.ready(k.kind));
      expectRising(minutesOf(w.notes()));
    });
  }

  // Answers.md item 57: the note a new request's ready ended comes back, one shared note, when the requests still
  // waiting find the server loading again.
  it("brings the note back, one note per minute, when the waiting requests find the server loading again after a new request's first check found it ready, until W121", async () => {
    // Loading; then the two waiting requests' checks held and the next check, the new request's first, answered ready;
    // then loading again, the held checks among them; then ready.
    let phase: "loading" | "hold" | "ready" = "loading";
    const held: http.ServerResponse[] = [];
    const server = await inProcess((_, res) => {
      if (phase === "hold" && held.length < 2) return void held.push(res);
      if (phase === "loading") return answerLoading(res);
      answerReady(k, res);
    });
    const { s, lines, when, notes } = servers(k, { address: server.address }, undefined, FILES, MINUTE);
    const waiting = [s.ready(k.kind, live()), s.ready(k.kind, live())];
    for (const request of waiting) request.catch(() => {}); // stopped at the test's end when an expectation below fails
    await when(() => notes().length >= 1);
    phase = "hold";
    await vi.waitFor(() => expect(held).toHaveLength(2), RETRY);
    await s.ready(k.kind, live());
    const from = notes().length;
    await minutesPass();
    expect(notes().length).toBe(from); // ended by the new request's ready
    phase = "loading";
    for (const res of held) answerLoading(res);
    await minutesPass();
    expect(notes().length).toBeGreaterThan(from);
    // One clock for both: two would say each minute twice.
    expectRising(minutesOf(notes().slice(from)));
    phase = "ready";
    await Promise.all(waiting);
    expect(lines.at(-1)).toBe(T.ready(k.kind));
    const after = lines.length;
    await minutesPass();
    expect(lines.length).toBe(after);
  });

  it("a request whose first check comes back after another request began a start joins that start", async () => {
    // The later request's first check is held by a server of the test's own on the start's port; that server then stops
    // listening, so the next request's first check finds nothing there and starts the command (quiet: it prints nothing
    // and opens no port). Only then is the held check answered "loading".
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    let held!: http.ServerResponse;
    let came!: () => void;
    const arrived = new Promise<void>((resolve) => (came = resolve));
    const hold = http.createServer((_, res) => {
      held = res;
      came();
    });
    await new Promise<void>((resolve) => hold.listen(port, "127.0.0.1", resolve));
    onTestFinished(() => {
      hold.closeAllConnections();
      return new Promise<void>((resolve) => hold.close(() => resolve()));
    });
    const p = await place(k, "quiet", port);
    const { s, said, when, notes } = servers(k, { address, command: p.command }, p.env, FILES, MINUTE);
    const late = failure(s.ready(k.kind, live()));
    await arrived;
    hold.close();
    const first = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, address));
    // The held check's connection closes here only after the request has read the answer and acted on it.
    const read = new Promise((resolve) => held.socket!.once("close", resolve));
    answerLoading(held);
    await read;
    const from = notes().length;
    await when(() => notes().length >= from + 3);
    writeFileSync(p.files.exit, "");
    // Both end with the start's W124: the later request waits on that start, not on a wait of its own.
    const ended = T.startEnded(k.kind, 0, []);
    expect(await first).toBe(ended);
    expect(await late).toBe(ended);
    expect(p.starts()).toBe(1);
    expectRising(minutesOf(notes()));
  });

  // PR #39 review, P3 (answers.md item 67): a request waiting on a loading server Tachikoma did not start moves onto
  // the note of a start another request makes once that server is gone, so one clock says the note, not two.
  it("a request waiting on a loading server Tachikoma did not start moves onto the note of a start made after that " +
    "server went away: one note per minute, until W121", async () => {
    // A server of the test's own answers loading until a note is said; then the waiting request's next check is held
    // and that server stops listening, so a new request's first check finds nothing there and starts the command (the
    // stand-in, loading until its ready file). Once the stand-in listens on the same port, the held check is answered
    // loading.
    let hold = false;
    let held!: http.ServerResponse;
    let came!: () => void;
    const arrived = new Promise<void>((resolve) => (came = resolve));
    const server = http.createServer((_, res) => {
      if (!hold) return answerLoading(res);
      held = res;
      came();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const p = await place(k, "", (server.address() as net.AddressInfo).port);
    const { s, lines, said, when } = serversAt(p, MINUTE);
    const waiting = s.ready(k.kind, live());
    waiting.catch(() => {}); // stopped at the test's end when an expectation below fails
    await when(() => lines.some((line) => noteOf(k, line)));
    hold = true;
    await arrived;
    server.close();
    const first = s.ready(k.kind, live());
    first.catch(() => {});
    await said(T.starting(k.kind, p.address));
    const from = lines.indexOf(T.starting(k.kind, p.address)) + 1;
    const since = () => lines.slice(from).flatMap((line) => noteOf(k, line) ?? []);
    await written(p.files.out, listening(p.port));
    answerLoading(held);
    await when(() => since().length >= 3);
    writeFileSync(p.files.ready, "");
    await Promise.all([waiting, first]);
    // One clock from the start on: two would say the minutes out of order, and each request's check would say W121.
    expectRising(minutesOf(since()));
    expect(lines.slice(from).filter((line) => !noteOf(k, line))).toEqual([T.ready(k.kind)]);
    const after = lines.length;
    await minutesPass();
    expect(lines.length).toBe(after);
  });

  // Answers.md item 68: a waiting request's check that comes back while a start is under way is taken as a new
  // request's first check takes it: another server is refused and a connection that ends with no answer goes on, before
  // a start is joined. A server of the test's own answers the waiting request's first check loading and holds its next;
  // then it stops listening, so a new request's first check finds nothing there and starts the command (quiet: it
  // prints nothing and opens no port).
  async function heldWhileStarting() {
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    let checks = 0;
    let held!: http.ServerResponse;
    let came!: () => void;
    const arrived = new Promise<void>((resolve) => (came = resolve));
    const hold = http.createServer((_, res) => {
      if (++checks === 1) return answerLoading(res);
      held = res;
      came();
    });
    await new Promise<void>((resolve) => hold.listen(port, "127.0.0.1", resolve));
    onTestFinished(() => {
      hold.closeAllConnections();
      return new Promise<void>((resolve) => hold.close(() => resolve()));
    });
    const p = await place(k, "quiet", port);
    const { s, lines, said } = servers(k, { address, command: p.command }, p.env);
    const waiting = s.ready(k.kind, live());
    waiting.catch(() => {}); // stopped at the test's end when an expectation below fails
    await arrived;
    hold.close();
    const first = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, address));
    return { s, lines, address, p, waiting, first, held: () => held };
  }

  it("a waiting request whose check finds another server while a start is under way gives W122, as a new request " +
    "does", async () => {
    const w = await heldWhileStarting();
    // The held check's connection closes here only after the request has read the answer and acted on it; only then
    // does the start end, so a request that joined it would get its W124.
    const read = new Promise((resolve) => w.held().socket!.once("close", resolve));
    w.held().writeHead(404).end();
    await read;
    writeFileSync(w.p.files.exit, "");
    expect(await failure(w.waiting)).toBe(T.notThatServer(k.kind, w.address, file));
    expect(await w.first).toBe(T.startEnded(k.kind, 0, []));
  });

  it("a waiting request whose check's connection ends with no answer while a start is under way goes on, as a new " +
    "request does", async () => {
    // The start (quiet) never ends: a request that joined it would never go on, and the test would fail by its time
    // limit, however fast the PC is.
    const w = await heldWhileStarting();
    w.held().socket!.destroy();
    await w.waiting;
    expect(w.lines).toEqual([T.starting(k.kind, w.address)]);
    expect(w.s.started).toHaveLength(1);
    w.s.stop();
    expect(await w.first).toBe(T.stoppedWaiting(k.kind));
  });

  it("a request whose first check saw ready goes on at once, though a start made meanwhile still waits", async () => {
    // As above, but the held check is answered ready, and the start (quiet) never ends: a request that waited on that
    // start would never go on, and the test would fail by its time limit, however fast the PC is.
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    let held!: http.ServerResponse;
    let came!: () => void;
    const arrived = new Promise<void>((resolve) => (came = resolve));
    const hold = http.createServer((_, res) => {
      held = res;
      came();
    });
    await new Promise<void>((resolve) => hold.listen(port, "127.0.0.1", resolve));
    onTestFinished(() => {
      hold.closeAllConnections();
      return new Promise<void>((resolve) => hold.close(() => resolve()));
    });
    const p = await place(k, "quiet", port);
    const { s, lines, said } = servers(k, { address, command: p.command }, p.env);
    const late = s.ready(k.kind, live());
    await arrived;
    hold.close();
    const first = failure(s.ready(k.kind, live()));
    await said(T.starting(k.kind, address));
    answerReady(k, held);
    await late;
    // It went on with no line of its own, as before step 3; the start still waits.
    expect(lines).toEqual([T.starting(k.kind, address)]);
    expect(s.started).toHaveLength(1);
    s.stop();
    expect(await first).toBe(T.stoppedWaiting(k.kind));
  });

  it("says no note after the session's end", async () => {
    const server = await inProcess((_, res) => answerLoading(res));
    const { s, lines, when, notes } = servers(k, { address: server.address }, undefined, FILES, MINUTE);
    const requests = [failure(s.ready(k.kind, live())), failure(s.ready(k.kind, live()))];
    await server.asked(2);
    await when(() => notes().length >= 1);
    s.stop();
    const stopped = lines.length;
    for (const request of requests) expect(await request).toBe(T.stoppedWaiting(k.kind));
    await minutesPass();
    expect(lines.length).toBe(stopped);
  });
});

// The clean-up itself (answers.md item 73): an id left recorded may since belong to another program, which is never
// ended.
describe("the clean-up", () => {
  it("leaves running a process on a pid file line whose command line shows no stand-in", async () => {
    // Another program, started here so nothing outside the test is touched: it waits on its input until that closes.
    const other = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const exited = new Promise((resolve) => other.once("exit", resolve));
    onTestFinished(async () => {
      other.kill();
      await exited;
    });
    const pids = path.join(mkdtempSync(path.join(FILES, "start-")), "pids");
    writeFileSync(pids, `${other.pid}\n`);
    pidFiles.set(pids, 0);
    // It is reported, with a warning naming it and its command line, and not killed (answers.md item 75).
    const warn = vi.spyOn(console, "warn");
    onTestFinished(() => warn.mockRestore());
    expect((await ended()).unmarked.map((p) => p.pid)).toEqual([other.pid]);
    expect(warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes(`${other.pid}`))).toEqual([
      expect.stringMatching(/^WARNING: .*process\.stdin\.resume\(\)/s),
    ]);
    expect(alive(other.pid!)).toBe(true);
  });

  it("kills a stand-in and its child on a pid file line, each marked as started here", async () => {
    const p = await place(LLAMA, "child");
    spawn(process.execPath, [LLAMA.file, String(p.port)], { env: p.env, stdio: "ignore", windowsHide: true });
    await written(p.files.out, STARTED);
    const ids = idsIn(p.files.pids);
    expect(ids).toHaveLength(2);
    const { killed } = await ended();
    expect(killed.sort((x, y) => x - y)).toEqual(ids.sort((x, y) => x - y));
    expect(ids.filter(alive)).toEqual([]);
  });
});
