import { type ChildProcess, spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { PassThrough } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { commandEnv } from "../exec/env.js";
import { killTree, running, shellFor } from "../exec/local.js";
import { tail } from "../exec/tail.js";
import { FIGURES } from "../memory/hub.js";
import { type LocalServer, LOOPBACK, OLLAMA_ADDRESS, shownFile } from "../settings.js";
import { lines } from "../workers/claudeRun.js";
import {
  nothingAnswers,
  notThatServer,
  ready as readyLine,
  SERVERS,
  type ServerKind,
  startEnded,
  starting,
  stoppedServer,
  stoppedWaiting,
} from "./localText.js";

// Finding, starting and stopping the local model servers (release 12c plan, step 22): one object per launch, made from
// the two settings, with a way to say grey lines and a record of what it started.

// What one ask of a server's address found: ready; there but still loading (llama.cpp's 503 "Loading model", or any
// other answer with its mark that is not ready); something else, a redirect included, never followed; no connection
// could be made ("nothing answers"); a connection made that ended with no answer; or the ask was stopped.
type Seen = "ready" | "loading" | "other" | "nothing" | "lost" | "stopped";

// Q9's answer (answers.md item 61): Ollama answers `GET <address>/` with 200 and this text when it runs, which serves
// as both "ready" and "this is Ollama". Taken from Ollama's documentation, unchecked on a real install.
const OLLAMA_RUNNING = "Ollama is running";

// Asks the address once, with no time limit of its own: it ends when `signal` fires (QH answer 1). llama.cpp is asked
// at /health and known by the header `server: llama.cpp` on any answer (the design's checks, Part C2); Ollama at /.
function ask(kind: ServerKind, address: string, signal: AbortSignal): Promise<Seen> {
  if (signal.aborted) return Promise.resolve("stopped");
  return new Promise((resolve) => {
    let connected = false;
    const failed = () => resolve(signal.aborted ? "stopped" : connected ? "lost" : "nothing");
    const url = new URL(`${address}${kind === "llamacpp" ? "/health" : "/"}`);
    const req = (url.protocol === "https:" ? https : http).get(url, { agent: false, signal }, (res) => {
      res.on("error", failed);
      res.on("close", failed); // after "end" when the answer was read whole, so it changes nothing then
      const status = res.statusCode ?? 0;
      if (kind === "llamacpp") {
        res.destroy();
        if (res.headers.server !== "llama.cpp" || (status >= 300 && status < 400)) return resolve("other");
        return resolve(status === 200 ? "ready" : "loading");
      }
      if (status !== 200) {
        res.destroy();
        return resolve("other");
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (body += d));
      res.on("end", () => resolve(body === OLLAMA_RUNNING ? "ready" : "other"));
    });
    req.on("socket", (socket) => socket.once("connect", () => (connected = true)));
    req.on("error", failed);
  });
}

// The pause between two checks of a starting server: the memory hub's (Q6, answers.md item 61). False when `signal`
// ended it.
const rest = (signal: AbortSignal) =>
  pause(FIGURES.startCheck, undefined, { signal }).then(
    () => true,
    () => false,
  );

// One start of a server's command: its program, aborted `ended` once the program has ended, and the outcome the
// requests that wait for it share.
interface Start {
  kind: ServerKind;
  child: ChildProcess;
  ended: AbortController;
  outcome: Promise<void>;
}

export interface LocalServersOptions {
  llamaServer?: LocalServer;
  ollamaServer?: LocalServer;
  // Says a grey line (W120, W121, W126).
  grey: (line: string) => void;
  // What the environment commands get is made from (commandEnv); Tachikoma's own when left out.
  env?: NodeJS.ProcessEnv;
}

export class LocalServers {
  readonly #o: LocalServersOptions;
  // What Tachikoma started and is still running: what the session's end stops. A program leaves it when it ends.
  readonly #record = new Set<Start>();
  // Each kind's start that its requests share until it is ready, refused or ended.
  readonly #starting = new Map<ServerKind, Start>();
  // Fired at the session's end.
  readonly #closed = new AbortController();

  constructor(o: LocalServersOptions) {
    this.#o = o;
  }

  // The process ids on the record.
  get started(): number[] {
    return [...this.#record].flatMap((s) => s.child.pid ?? []);
  }

  #setting(kind: ServerKind): LocalServer | undefined {
    return this.#o[SERVERS[kind].entry];
  }

  // "Is it ready now?", for the model list and the context size: one ask; it never starts anything, never waits for a
  // loading server and never says a line. With no setting there is nothing to check, and the caller goes on as today.
  async look(kind: ServerKind, signal: AbortSignal): Promise<boolean> {
    const setting = this.#setting(kind);
    if (!setting) return true;
    return (await ask(kind, setting.address ?? OLLAMA_ADDRESS, AbortSignal.any([signal, this.#closed.signal]))) === "ready";
  }

  // "Make it ready", before a request. Resolves when the request may go on: the server is ready, or the request is to
  // fail with today's connection error (nothing at an address not on this PC; a server Tachikoma did not start that
  // went away while it loaded, A22). Rejects with W122 to W125. With no setting it does nothing, as today (A13).
  async ready(kind: ServerKind, signal: AbortSignal): Promise<void> {
    const setting = this.#setting(kind);
    if (!setting) return;
    const shared = this.#starting.get(kind);
    if (shared) return this.#join(shared, signal);
    const address = setting.address ?? OLLAMA_ADDRESS;
    const seen = await ask(kind, address, AbortSignal.any([signal, this.#closed.signal]));
    if (seen === "stopped") return signal.throwIfAborted();
    if (seen === "ready" || seen === "lost") return;
    if (seen === "other") throw new Error(notThatServer(kind, address, shownFile()));
    if (seen === "loading") return this.#loading(kind, address, signal);
    if (!LOOPBACK.includes(new URL(address).hostname)) return;
    if (setting.command === undefined) throw new Error(nothingAnswers(kind, address, shownFile()));
    return this.#join(this.#starting.get(kind) ?? this.#start(kind, address, setting.command), signal);
  }

  // The session's end: every server on the record, ready or still starting, is killed by its whole process tree, W126
  // said for each, and every wait still open ends. Servers not on the record are never touched.
  stop(): void {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort();
    for (const start of this.#record) {
      killTree(start.child);
      this.#o.grey(stoppedServer(start.kind));
    }
  }

  // A server Tachikoma did not start that answers "loading" is waited for, checking again after each pause; if it stops
  // answering, the wait ends and nothing is started in its place (A22).
  async #loading(kind: ServerKind, address: string, signal: AbortSignal): Promise<void> {
    const until = AbortSignal.any([signal, this.#closed.signal]);
    for (;;) {
      const seen = (await rest(until)) ? await ask(kind, address, until) : "stopped";
      if (seen === "stopped") throw new Error(stoppedWaiting(kind));
      if (seen === "other") throw new Error(notThatServer(kind, address, shownFile()));
      if (seen !== "loading") return;
    }
  }

  // Starts the command, unchanged, through the shell commands run in, with the environment commands get, in its own
  // process group and the running set as src/exec/local.ts starts commands, so Tachikoma's exit kills its tree. Its
  // output, both streams as they arrive, goes to step 6's keeper, whose last characters W124 shows (Q7).
  #start(kind: ServerKind, address: string, command: string): Start {
    const [file, ...args] = shellFor().argv(command);
    const child = spawn(file!, args, {
      env: commandEnv(this.#o.env),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    const output = new PassThrough();
    const kept = tail(output);
    for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding("utf8").on("data", (d: string) => output.write(d));
    const ended = new AbortController();
    const start: Start = { kind, child, ended, outcome: Promise.resolve() };
    this.#record.add(start);
    // Its exit code (or signal) once it has ended; a start the system refuses gives its code. Ended at its exit, not
    // once its output closes: a program the command started may hold that open for good (a launcher's server on
    // Windows, seen at this step). What it had sent is read first, in the turn of the event loop after its exit, and
    // then its output is let go.
    const code = new Promise<number | string>((resolve) => {
      const end = (how: number | string) => {
        running.delete(child);
        this.#record.delete(start);
        ended.abort();
        setImmediate(() => {
          child.stdout!.destroy();
          child.stderr!.destroy();
          resolve(how);
        });
      };
      child.on("exit", (exit, sig) => end(exit ?? sig ?? ""));
      child.on("error", (e: NodeJS.ErrnoException) => child.pid === undefined && end(e.code ?? e.message));
    });
    this.#o.grey(starting(kind, address));
    start.outcome = this.#wait(start, address, code, kept).finally(() => {
      if (this.#starting.get(kind) === start) this.#starting.delete(kind);
    });
    start.outcome.catch(() => {}); // every waiter may have stopped
    this.#starting.set(kind, start);
    return start;
  }

  // The wait while the program runs, with no time limit: "nothing answers yet" and "loading" both mean keep waiting,
  // checking again after each pause; ready says W121. Each check ends at once when the program ends or the session
  // does.
  async #wait(start: Start, address: string, code: Promise<number | string>, kept: () => string): Promise<void> {
    const { kind } = start;
    const until = AbortSignal.any([start.ended.signal, this.#closed.signal]);
    for (;;) {
      const seen = await ask(kind, address, until);
      if (seen === "ready") return this.#o.grey(readyLine(kind));
      if (seen === "other") throw new Error(notThatServer(kind, address, shownFile()));
      if (seen === "stopped" || !(await rest(until))) break;
    }
    if (this.#closed.signal.aborted) throw new Error(stoppedWaiting(kind));
    throw new Error(startEnded(kind, await code, lines(kept())));
  }

  // One request's wait for a shared start: its own stop ends only its own wait, with W125 (A12).
  #join(start: Start, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const onStop = () => reject(new Error(stoppedWaiting(start.kind)));
      if (signal.aborted) return onStop();
      signal.addEventListener("abort", onStop, { once: true });
      void start.outcome.then(resolve, reject).finally(() => signal.removeEventListener("abort", onStop));
    });
  }
}
