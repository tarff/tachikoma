import { type ChildProcess, spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { commandEnv } from "../exec/env.js";
import { killTree, running, shellFor } from "../exec/local.js";
import { tail } from "../exec/tail.js";
import { FIGURES } from "../memory/hub.js";
import { type LocalServer, LOOPBACK, OLLAMA_ADDRESS, shownFile } from "../settings.js";
import { lines } from "../workers/claudeRun.js";
import {
  lastLine,
  nothingAnswers,
  notThatServer,
  ready as readyLine,
  type ServerKind,
  startEnded,
  starting,
  stillNotReady,
  stoppedServer,
  stoppedWaiting,
} from "./localText.js";

// Finding, starting and stopping the local model servers (release 12c plan, step 22): one object per launch, made from
// the two settings, with a way to say grey lines and a record of what it started.

// What one ask of a server's address found: ready; there but still loading (llama.cpp's 503 "Loading model");
// something else, a redirect included, never followed; no connection could be made ("nothing answers"); a connection
// made that ended with no answer; or the ask was stopped.
type Seen = "ready" | "loading" | "other" | "nothing" | "lost" | "stopped";

// Q9's answer (answers.md item 61): Ollama answers `GET <address>/` with 200 and this text when it runs, which serves
// as both "ready" and "this is Ollama". Taken from Ollama's documentation, unchecked on a real install.
const OLLAMA_RUNNING = "Ollama is running";

// Asks the address once, with no time limit of its own: it ends when `signal` fires (QH answer 1). llama.cpp is asked
// at /health and known by the header `server: llama.cpp` (the design's checks, Part C2): 200 is ready, 503 is loading,
// and any other status is not the expected server (answers.md item 62); Ollama is asked at /.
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
        if (res.headers.server !== "llama.cpp") return resolve("other");
        return resolve(status === 200 ? "ready" : status === 503 ? "loading" : "other");
      }
      if (status !== 200) {
        res.destroy();
        return resolve("other");
      }
      // Refused once the text runs past Q9's or stops matching it, so an answer that never ends is not kept whole
      // (Codex review, answers.md item 95 (3)).
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        body += d;
        if (OLLAMA_RUNNING.startsWith(body)) return;
        resolve("other");
        res.destroy();
      });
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

// The still-not-ready note's minute: the first note 60 s after the wait began, then one each minute (release 12d
// design, section 2).
const NOTE_MINUTE = 60_000;

// A still-not-ready note's clock (release 12d plan, steps 2 and 3): when its wait began, how many requests wait, the
// minutes the last note said, the note's timer while a request waits, whether the note is over for good, and the kept
// output its last line comes from, when Tachikoma has one.
interface Clock {
  kind: ServerKind;
  begun: number;
  waiting: number;
  said: number;
  timer?: NodeJS.Timeout;
  over: boolean;
  kept?: () => string;
}

// One start of a server's command: its program, aborted `ended` once the program has ended, and the outcome the
// requests that wait for it share; its note's clock, with its kept output.
interface Start extends Clock {
  child: ChildProcess;
  ended: AbortController;
  outcome: Promise<void>;
  kept: () => string;
}

// What the program left behind: its exit code (or signal), its kept output, and whether both its output streams
// have closed.
interface Left {
  code: Promise<number | string>;
  kept: () => string;
  closed: Promise<unknown>;
}

export interface LocalServersOptions {
  llamaServer?: LocalServer & { address: string };
  ollamaServer?: LocalServer;
  // Says a grey line (W120, W121, W126, W127a, W127b).
  grey: (line: string) => void;
  // The workspace folder: a start command runs there, as other commands do (src/exec/local.ts).
  cwd: string;
  // What the environment commands get is made from (commandEnv); Tachikoma's own when left out.
  env?: NodeJS.ProcessEnv;
  // The length of the note's minute in milliseconds, the design's 60 s when left out: a test hook, not a setting
  // (release 12d plan, A5); src/cli.tsx never sets it.
  noteMinute?: number;
}

export class LocalServers {
  readonly #o: LocalServersOptions;
  // What Tachikoma started and is still running: what the session's end stops. A program leaves it when it ends.
  readonly #record = new Set<Start>();
  // Each kind's start that its requests share until it is ready, refused or ended.
  readonly #starting = new Map<ServerKind, Start>();
  // Each kind's note on a loading server Tachikoma did not start, shared by the requests waiting on it (release 12d
  // plan, step 3) until it ends.
  readonly #loadingNotes = new Map<ServerKind, Clock>();
  // Fired at the session's end.
  readonly #closed = new AbortController();

  constructor(o: LocalServersOptions) {
    this.#o = o;
  }

  // The process ids on the record.
  get started(): number[] {
    return [...this.#record].flatMap((s) => s.child.pid ?? []);
  }

  // A kind's setting, with Ollama's default address when its setting gives none; llama.cpp's always has one.
  #server(kind: ServerKind): { address: string; command?: string } | undefined {
    if (kind === "llamacpp") return this.#o.llamaServer;
    const s = this.#o.ollamaServer;
    return s && { address: s.address ?? OLLAMA_ADDRESS, command: s.command };
  }

  // A kind's address when its setting is there, Ollama's default when its setting gives none; undefined with no
  // setting. The provider sends to it (release 12c plan, step 23).
  address(kind: ServerKind): string | undefined {
    return this.#server(kind)?.address;
  }

  // "Is it ready now?", for the model list and the context size: one ask; it never starts anything, never waits for a
  // loading server and never says a line. With no setting there is nothing to check, and the caller goes on as today.
  async look(kind: ServerKind, signal: AbortSignal): Promise<boolean> {
    const server = this.#server(kind);
    if (!server) return true;
    return (await ask(kind, server.address, AbortSignal.any([signal, this.#closed.signal]))) === "ready";
  }

  // "Make it ready", before a request. Resolves when the request may go on: the server is ready, or the request is to
  // fail with today's connection error (nothing at an address not on this PC; a server Tachikoma did not start that
  // went away while it loaded, A22). Rejects with W122 to W125, or as a stopped request when the caller or the session
  // ends the first ask. With no setting it does nothing, as today (A13).
  async ready(kind: ServerKind, signal: AbortSignal): Promise<void> {
    const server = this.#server(kind);
    if (!server) return;
    const shared = this.#starting.get(kind);
    if (shared) return this.#join(shared, signal);
    const { address, command } = server;
    const until = AbortSignal.any([signal, this.#closed.signal]);
    const seen = await ask(kind, address, until);
    if (seen === "stopped") return until.throwIfAborted();
    // Ready ends a note on a loading server, as a waiting request's check does; the requests still waiting keep their
    // own checks. Another server, or the server gone, is left to those checks, as it may answer loading again (second
    // Codex pass, answers.md items 54 and 55).
    const note = this.#loadingNotes.get(kind);
    if (note && seen === "ready") this.#endNote(kind, note);
    if (seen === "ready" || seen === "lost") return;
    if (seen === "other") throw new Error(notThatServer(kind, address, shownFile()));
    // Nothing there or loading: a start another request made while this check was out is joined, not waited for alone
    // (release 12d plan, step 3).
    const meanwhile = this.#starting.get(kind);
    if (meanwhile) return this.#join(meanwhile, signal);
    if (seen === "loading") return this.#loading(kind, address, signal);
    if (!LOOPBACK.includes(new URL(address).hostname)) return;
    // An empty command is no command (answers.md item 62).
    if (!command) throw new Error(nothingAnswers(kind, address, shownFile()));
    return this.#join(this.#starting.get(kind) ?? this.#start(kind, address, command), signal);
  }

  // The session's end: every server on the record, ready or still starting, is killed by its whole process tree, W126
  // said for each, and every wait still open ends. Servers not on the record are never touched.
  stop(): void {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort();
    for (const start of this.#record) {
      this.#hush(start);
      killTree(start.child);
      this.#o.grey(stoppedServer(start.kind));
    }
  }

  // A server Tachikoma did not start that answers "loading" is waited for, checking again after each pause, and W121
  // said once it is ready; if it stops answering, the wait ends and nothing is started in its place (A22). Each request
  // keeps its own checks and its own stop; the note is shared by kind (release 12d plan, step 3): its clock begins when
  // the first waiting request enters, has no last line, and ends and is forgotten when the last request leaves or any
  // of them sees ready, another server or the server gone, or a new request's first check (ready) sees ready, so the
  // next request starts a new clock. A start another request makes ends it too, and each waiting request joins that
  // start at its next check.
  async #loading(kind: ServerKind, address: string, signal: AbortSignal): Promise<void> {
    const until = AbortSignal.any([signal, this.#closed.signal]);
    let note = this.#joinNote(kind);
    let stopped = false;
    try {
      for (;;) {
        const seen = (await rest(until)) ? await ask(kind, address, until) : "stopped";
        stopped = seen === "stopped";
        if (seen === "stopped") throw new Error(stoppedWaiting(kind));
        if (seen === "other") throw new Error(notThatServer(kind, address, shownFile()));
        if (seen === "lost") return;
        // A start another request made once that server was gone takes the wait over, with its note (PR #39 review,
        // P3), after the same checks as a new request's first check (answers.md item 68).
        const meanwhile = this.#starting.get(kind);
        if (meanwhile) return this.#join(meanwhile, signal);
        if (seen === "ready") return this.#o.grey(readyLine(kind));
        if (seen !== "loading") return;
        // Loading again after its note was ended (a new request's first check saw ready): the note is joined, or begun,
        // again, as on entering (answers.md item 57).
        if (note.over) {
          note.waiting--;
          note = this.#joinNote(kind);
        }
      }
    } finally {
      if (--note.waiting === 0 || !stopped) this.#endNote(kind, note);
    }
  }

  // A waiting request's note on a loading server: the kind's note, or a new clock when there is none, its timer started
  // by its first waiting request.
  #joinNote(kind: ServerKind): Clock {
    let note = this.#loadingNotes.get(kind);
    if (!note) {
      note = { kind, begun: performance.now(), waiting: 0, said: 0, over: false };
      this.#loadingNotes.set(kind, note);
    }
    if (note.waiting++ === 0) this.#tick(note);
    return note;
  }

  // Ends a note on a loading server for good and forgets it, so the next request starts a new clock.
  #endNote(kind: ServerKind, note: Clock): void {
    this.#hush(note);
    if (this.#loadingNotes.get(kind) === note) this.#loadingNotes.delete(kind);
  }

  // Starts the command, unchanged, in the workspace folder, through the shell commands run in, with the environment
  // commands get, in its own process group and the running set as src/exec/local.ts starts commands, so Tachikoma's
  // exit kills its tree. Its output, both streams as they arrive, goes to step 6's keeper, whose last characters W124
  // shows (Q7). The output is read until it closes on its own and is never cut off: a program the command started may
  // still write to it (answers.md item 62).
  #start(kind: ServerKind, address: string, command: string): Start {
    const [file, ...args] = shellFor().argv(command);
    const child = spawn(file!, args, {
      cwd: this.#o.cwd,
      env: commandEnv(this.#o.env),
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    const streams = [child.stdout!, child.stderr!];
    const output = new PassThrough();
    const kept = tail(output);
    for (const stream of streams) stream.setEncoding("utf8").on("data", (d: string) => output.write(d));
    const closed = Promise.all(streams.map((stream) => new Promise((resolve) => stream.once("close", resolve))));
    const ended = new AbortController();
    const start: Start = {
      kind,
      child,
      ended,
      outcome: Promise.resolve(),
      kept,
      begun: performance.now(),
      waiting: 0,
      said: 0,
      over: false,
    };
    this.#record.add(start);
    // Its exit code (or signal) once it has ended; a start the system refuses gives its code. Ended at its exit, not
    // once its output closes: a program the command started may hold that open for good (a launcher's server on
    // Windows, seen at this step). From then on its output no longer keeps Tachikoma running.
    const code = new Promise<number | string>((resolve) => {
      const end = (how: number | string) => {
        this.#hush(start); // before the last check and the output wait
        running.delete(child);
        this.#record.delete(start);
        for (const stream of streams) (stream as Socket).unref();
        resolve(how);
        ended.abort();
      };
      child.on("exit", (exit, sig) => end(exit ?? sig ?? ""));
      child.on("error", (e: NodeJS.ErrnoException) => child.pid === undefined && end(e.code ?? e.message));
    });
    // A note on a loading server Tachikoma did not start ends here: its waiting requests move onto this start's note at
    // their next check (PR #39 review, P3).
    const note = this.#loadingNotes.get(kind);
    if (note) this.#endNote(kind, note);
    this.#o.grey(starting(kind, address));
    // Ready, another server, or any error ends the note too.
    start.outcome = this.#wait(start, address, { code, kept, closed }).finally(() => {
      this.#hush(start);
      if (this.#starting.get(kind) === start) this.#starting.delete(kind);
    });
    start.outcome.catch(() => {}); // every waiter may have stopped
    this.#starting.set(kind, start);
    return start;
  }

  // The wait while the program runs, with no time limit: "nothing answers yet" and "loading" both mean keep waiting,
  // checking again after each pause; ready says W121. Each check ends at once when the program ends or the session
  // does. Another server answering is refused with W122 and the program is stopped at once.
  async #wait(start: Start, address: string, left: Left): Promise<void> {
    const { kind } = start;
    const until = AbortSignal.any([start.ended.signal, this.#closed.signal]);
    for (;;) {
      const seen = await ask(kind, address, until);
      if (seen === "ready") return this.#o.grey(readyLine(kind));
      if (seen === "other") {
        killTree(start.child);
        throw new Error(notThatServer(kind, address, shownFile()));
      }
      if (seen === "stopped" || !(await rest(until))) break;
    }
    if (this.#closed.signal.aborted) throw new Error(stoppedWaiting(kind));
    // The command has ended: one last ask, so a server it left ready is used (A20; answers.md item 62). No check
    // outlives the program, so it gets at most one pause (Q6), and the session's end stops it too (answers.md item 63).
    const bound = new AbortController();
    const last = AbortSignal.any([this.#closed.signal, bound.signal]);
    const seen = await Promise.race([ask(kind, address, last), rest(last).then(() => "stopped" as const)]);
    bound.abort();
    if (seen === "ready") return this.#o.grey(readyLine(kind));
    if (seen === "other") throw new Error(notThatServer(kind, address, shownFile()));
    if (this.#closed.signal.aborted) throw new Error(stoppedWaiting(kind));
    // What it sent last may still be on its way: its output is given until both streams close, for at most one pause
    // (Q6; answers.md item 62).
    await Promise.race([left.closed, rest(this.#closed.signal)]);
    if (this.#closed.signal.aborted) throw new Error(stoppedWaiting(kind));
    throw new Error(startEnded(kind, await left.code, lines(left.kept())));
  }

  // One request's wait for a shared start: its own stop ends only its own wait, with W125 (A12). While it waits it
  // counts towards the start's note (release 12d plan, step 2): the first to wait sets the note's timer, and the last to
  // leave, whichever way, clears it; stopping never stops the server.
  #join(start: Start, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error(stoppedWaiting(start.kind)));
      if (start.waiting++ === 0 && !start.over) this.#tick(start);
      let left = false;
      const leave = () => {
        if (left) return;
        left = true;
        if (--start.waiting === 0) clearTimeout(start.timer);
      };
      const onStop = () => {
        leave();
        reject(new Error(stoppedWaiting(start.kind)));
      };
      signal.addEventListener("abort", onStop, { once: true });
      void start.outcome.then(resolve, reject).finally(() => {
        signal.removeEventListener("abort", onStop);
        leave();
      });
    });
  }

  // Sets the note's timer for the next whole minute from the clock's begin time, after the minutes already said. When
  // it fires it sets the next one first, then says one note for the whole minutes passed by then, the last line taken
  // afresh from the kept output when there is one: a late firing says one note and skips the minutes missed. Never less
  // than the minute it was set for, as a timer can fire a millisecond early.
  #tick(clock: Clock): void {
    const minute = this.#o.noteMinute ?? NOTE_MINUTE;
    const next = Math.max(clock.said, Math.floor((performance.now() - clock.begun) / minute)) + 1;
    clock.timer = setTimeout(
      () => {
        clock.said = Math.max(next, Math.floor((performance.now() - clock.begun) / minute));
        this.#tick(clock);
        this.#o.grey(stillNotReady(clock.kind, clock.said, clock.kept && lastLine(clock.kept())));
      },
      clock.begun + next * minute - performance.now(),
    );
  }

  // Ends a note for good: the server answered, the command ended, the wait failed, the last request left a server
  // Tachikoma did not start, or the session ended.
  #hush(clock: Clock): void {
    clock.over = true;
    clearTimeout(clock.timer);
  }
}
