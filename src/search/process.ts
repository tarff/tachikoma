import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { collect, killTree, running } from "../exec/local.js";
import { MAX_TIMER_MS } from "../hooks/config.js";
import { VERSION } from "../memory/client.js";
import type { Program } from "../memory/install.js";
import { envPython, type InUse, isInstalled, type Machine, markInUse, type Ready, searchEnv } from "./install.js";
import type { SearchPaths } from "./paths.js";
import { SHIPPED } from "./shipped.js";

// The window's search process (release 11 plan, step 11): the installed environment's own Python running the shipped
// search/code_search.py, an MCP server over stdio (release 11 step 6), reached through the MCP library as memory's
// palace is (src/memory/client.ts). It answers a question, runs a refresh with its progress, reads the status, and
// stops. Every call is given the longest wait Node's timer allows, so none ends at the library's own 60 seconds (the
// user's Q7 (a)): a call ends when it answers, when its caller cancels it, or when the process ends. What it answers is
// for its caller, which words it (src/search/words.ts); none of it is shown as it is, and nothing here throws.

// Why there is no answer, and whether Tachikoma itself ended the call: a stop, a cancel, or a process that was
// closing, which happens only when Tachikoma has closed its input.
type NoAnswer = { is: "no answer"; ours: boolean; reason: string };
// The process could not be started, the first time or again after it ended: search is off (the design, "The process
// dies mid-session"), and no call starts it again.
export type Off = { is: "off"; again: boolean; reason: string };

export type Asked =
  | { is: "found"; text: string }
  | { is: "no index" | "no files match" }
  | { is: "another encoder" | "damaged" | "no room" | "could not be loaded"; why: string }
  | { is: "cancelled" }
  | NoAnswer
  | Off;

// What the writer published (code_search.py, build()).
export interface Published {
  is: "published";
  version: string;
  precision: string;
  device: string;
  fallback: string | null;
  pieces: number;
  encoded: number;
  skipped: Record<string, number>;
  notes: string[];
}

// A refresh's five outcomes (plan, step 11): published; busy (another window holds the build lock); moved (another
// window published since the list was made, plan 2b item 35); failed, with the writer's outcome and its own reason;
// and "not known", when the call ended with no answer from the writer, which says whether Tachikoma ended it (a
// cancel, a stop, its own closing: never retried, plan 2b item 34). Or search is off.
export type Refreshed =
  | Published
  | { is: "busy" }
  | { is: "moved"; current: string | null }
  | { is: "failed"; outcome: "failed" | "not allowed" | "could not be loaded"; why: string }
  | { is: "not known"; ours: boolean; reason: string }
  | Off;

export interface Progress {
  done: number;
  total?: number;
  // The seconds spent encoding in this run.
  seconds?: number;
}

export interface RefreshCall {
  root: string;
  // [absolute path, path to show], as Tachikoma checked them.
  files: [string, string][];
  // The name CURRENT held when the list was started, or null.
  seen: string | null;
  // False forbids encoding the whole project again (-p, the user's Q14 (b)).
  whole: boolean;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
}

// Where the index and the model stand (code_search.py, Searcher.status()).
export interface Status {
  current: string | null;
  record: { state: "nothing" | "matches" | "another encoder" | "unreadable"; precision?: string; why?: string };
  searchable: { state: "yes" | "no" | "not checked"; why?: string };
  "saved work": boolean;
  machine: Machine;
  model: {
    state: "loading" | "loaded" | "no room" | "could not be loaded" | "not loaded";
    device?: string;
    precision?: string;
    why?: string;
  };
}

export type StatusRead = { is: "status"; status: Status } | { is: "cancelled" } | NoAnswer | Off;

export interface ProcessOptions {
  paths: SearchPaths;
  // The project's index folder, and its build lock's file, which Python takes while it writes (plan 2b item 5).
  index: string;
  lock: string;
  // The environment the child's is built from (searchEnv).
  env?: NodeJS.ProcessEnv;
  // How the Python is started, with its arguments: as it is. A test starts a stand-in with Node.
  launch?: (python: string, args: string[]) => Program;
  // How a child that outlives the library's close is ended: killTree. A test ends it a moment later, to show stop
  // waits for its end.
  kill?: (child: ChildProcess) => void;
}

const UNREADABLE = "the answer could not be read";
const CLOSING = "search's process was closing";
const STOPPED = "search's process was stopped";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
const lastLine = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);

// The stdio transport, keeping its child, which is added to `running` so it dies with a window that exits normally
// (src/exec/local.ts), as memory's Program does (src/memory/client.ts). The child is taken from the library's private
// _process at the moment it is spawned: the library forgets it once it has closed. A transport closed before its start
// never spawns, so a stop that comes first leaves no child behind.
class Spawned extends StdioClientTransport {
  child?: ChildProcess;
  private shut = false;

  override async start(): Promise<void> {
    if (this.shut) throw new Error(STOPPED);
    const started = super.start();
    const child = (this as unknown as { _process?: ChildProcess })._process;
    if (!child) throw new Error("the MCP library's stdio transport no longer keeps its process as _process");
    this.child = child;
    running.add(child);
    void ended(child).then(() => running.delete(child));
    return started;
  }

  override async close(): Promise<void> {
    this.shut = true;
    await super.close();
  }
}

// Once a child's exit has been seen: at once for one that never started. Its 'close' and 'error' are watched too,
// since cross-spawn reports a missing program on Windows as an error in place of the exit.
function ended(child: ChildProcess | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (!child || child.pid === undefined || exited(child)) return resolve();
    const seen = () => {
      if (child.pid === undefined || exited(child)) resolve();
    };
    for (const event of ["exit", "close", "error"]) child.on(event, seen);
  });
}

interface Run {
  client: Client;
  child?: ChildProcess;
  // Tachikoma is ending it.
  ending: boolean;
  // Its exit has been seen.
  dead: boolean;
  // Its exit has been seen, and its marks let go.
  gone: Promise<void>;
}

export class SearchProcess {
  private run?: Run;
  private starting?: Promise<Run | Off | "stopped">;
  private stopping?: Promise<void>;
  private cut?: AbortController;
  private off?: Off;
  // A process was started before, so a failed start is a failed restart.
  private started = false;
  // The install record the process was last started from (Codex fourth review, point 2).
  installed: Ready | null = null;

  constructor(private readonly o: ProcessOptions) {}

  // The 10 best-matching files for a question, or why not. The turn's cancel ends the wait at once and leaves the
  // process running.
  async ask(question: string, signal?: AbortSignal): Promise<Asked> {
    const r = await this.call("search_code", { question }, signal);
    if (r.is !== "answer") return r;
    const { outcome, text, why } = r.json;
    if (outcome === "found" && typeof text === "string") return { is: "found", text };
    if (outcome === "no index" || outcome === "no files match") return { is: outcome };
    if (
      (outcome === "another encoder" || outcome === "damaged" || outcome === "no room" ||
        outcome === "could not be loaded") &&
      typeof why === "string"
    ) {
      return { is: outcome, why };
    }
    return { is: "no answer", ours: false, reason: UNREADABLE };
  }

  // Builds or refreshes the index from the caller's list, passing each progress message on. A cancel ends the wait,
  // and the writer stops before its next file or piece (release 11 step 6).
  async refresh(c: RefreshCall): Promise<Refreshed> {
    const onProgress = c.onProgress;
    const r = await this.call(
      "refresh",
      { root: c.root, files: c.files, seen: c.seen, whole: c.whole },
      c.signal,
      onProgress &&
        ((p: { progress: number; total?: number; message?: string }) =>
          onProgress({ done: p.progress, total: p.total, seconds: secondsIn(p.message) })),
    );
    if (r.is === "cancelled") return { is: "not known", ours: true, reason: "the refresh was cancelled" };
    if (r.is === "no answer") return { is: "not known", ours: r.ours, reason: r.reason };
    if (r.is === "off") return r;
    const { outcome, ...rest } = r.json;
    if (outcome === "published" && typeof rest.version === "string") return { is: "published", ...rest } as Published;
    if (outcome === "busy") return { is: "busy" };
    if (outcome === "moved") return { is: "moved", current: typeof rest.current === "string" ? rest.current : null };
    if (
      (outcome === "failed" || outcome === "not allowed" || outcome === "could not be loaded") &&
      typeof rest.why === "string"
    ) {
      return { is: "failed", outcome, why: rest.why };
    }
    // Only Tachikoma stops a build: by a cancel, or by closing the process's input.
    if (outcome === "stopped") return { is: "not known", ours: true, reason: "the refresh was stopped" };
    return { is: "not known", ours: false, reason: UNREADABLE };
  }

  async status(signal?: AbortSignal): Promise<StatusRead> {
    const r = await this.call("status", {}, signal);
    if (r.is !== "answer") return r;
    const s = r.json;
    if (typeof s.record !== "object" || typeof s.searchable !== "object" || typeof s.machine !== "object" ||
      typeof s.model !== "object") {
      return { is: "no answer", ours: false, reason: UNREADABLE };
    }
    return { is: "status", status: s as unknown as Status };
  }

  // Ends the process (the design, "Quitting"): the library's close ends its input, waits 2 s, asks it to end, waits 2 s
  // more and sends a kill without waiting for the exit (node_modules/@modelcontextprotocol/client/dist/stdio.mjs,
  // close()); a child whose exit has still not been seen is then killed with everything it started (killTree). It
  // returns once the child's exit has been seen and its marks let go, so through the build lock the writer has stopped.
  // On Windows the child whose exit is seen is the environment's python.exe launcher, and the interpreter it started
  // ends just after it (release 11 step 11's report). Letting the marks go then is safe: Windows refuses the
  // clean-up's rename while the interpreter has files open, and the build lock is had by another only once the
  // interpreter has ended. It does not promise the refresh finished. A later call starts the process again.
  stop(): Promise<void> {
    this.stopping ??= this.halt().finally(() => (this.stopping = undefined));
    return this.stopping;
  }

  private async halt(): Promise<void> {
    this.cut?.abort(); // a start still waiting for its marks gives up
    const run = this.run;
    if (run) await this.end(run);
    await this.starting;
    if (this.run === run) this.run = undefined;
  }

  private async end(run: Run): Promise<void> {
    run.ending = true;
    await run.client.close().catch(() => {});
    if (run.child && !exited(run.child)) (this.o.kill ?? killTree)(run.child);
    await run.gone;
  }

  // The running process, started if there is none or it has ended (the design: "the next search starts it again").
  private async ensure(): Promise<Run | Off | "stopped"> {
    if (this.stopping) await this.stopping;
    if (this.off) return this.off;
    if (this.starting) return this.starting;
    if (this.run && !this.run.dead) return this.run;
    this.starting = this.begin().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async begin(): Promise<Run | Off | "stopped"> {
    const { paths } = this.o;
    const again = this.started;
    const cut = new AbortController();
    this.cut = cut;
    const off = (reason: string): Off => (this.off = { is: "off", again, reason });

    // The install's environment and model folders are marked in use while the process runs, so no clean-up removes
    // them (release 11 step 10). Null means a clean-up took them, or the ready file changed: it is read again once
    // only, since a ready file spelling search's folders in other letters would give null every time (step 10).
    let ready = isInstalled(paths);
    let mark: InUse | null = null;
    try {
      if (ready) mark = await markInUse(paths, ready, cut.signal);
      if (ready && !mark && !cut.signal.aborted) {
        ready = isInstalled(paths);
        if (ready) mark = await markInUse(paths, ready, cut.signal);
      }
    } catch (err) {
      return off(message(err));
    }
    if (cut.signal.aborted) {
      mark?.release();
      return "stopped";
    }
    if (!ready) return off("search is not installed");
    if (!mark) return off("its environment and model folders could not be marked in use");
    const held = mark;
    this.installed = ready;

    const launch = this.o.launch ?? ((file: string, args: string[]) => ({ command: file, args }));
    const p = launch(envPython(ready.env), ["-I", SHIPPED.code, this.o.index, this.o.lock, ready.model]);
    let transport: Spawned;
    try {
      mkdirSync(path.dirname(this.o.lock), { recursive: true }); // the lock's folder is the caller's to make
      // In search's home, so it holds no folder of the project open, as the installer's question runs (step 10).
      transport = new Spawned({ command: p.command, args: p.args,
        env: searchEnv(paths, this.o.env ?? process.env) as Record<string, string>, stderr: "pipe", cwd: paths.home });
    } catch (err) {
      held.release();
      return off(message(err));
    }
    // What it says on its error output, read (and past the commands' limit dropped) so the pipe never fills: a start
    // that fails is said by its own last line, as a failed install is (src/memory/install.ts, said).
    const said = collect(transport.stderr as Readable); // a PassThrough, made with the transport
    // A program that cannot be started: the library reports Node's own error to onerror, as memory's palace found
    // (src/memory/client.ts, connect).
    let unstarted: Error | undefined;
    transport.onerror = (err) => {
      if ((err as NodeJS.ErrnoException).syscall?.startsWith("spawn")) unstarted ??= err;
    };
    const client = new Client({ name: "tachikoma", version: VERSION });
    const connecting = client.connect(transport, { timeout: MAX_TIMER_MS }); // spawns the child before it returns
    const run: Run = { client, child: transport.child, ending: false, dead: false, gone: Promise.resolve() };
    run.gone = ended(run.child).then(() => {
      run.dead = true;
      try {
        held.release();
      } catch {
        // the marks' own folder could not be removed: a later clean-up finds them free
      }
    });
    this.run = run;
    try {
      await connecting;
    } catch (err) {
      if (run.ending) {
        await run.gone;
        return "stopped";
      }
      const before = run.child !== undefined && exited(run.child);
      await this.end(run);
      if (this.run === run) this.run = undefined;
      const code = run.child?.exitCode;
      return off(
        unstarted?.message ??
          lastLine(said()) ??
          (before && code !== null && code !== undefined ? `exit code: ${code}` : message(err)),
      );
    }
    this.started = true;
    return run;
  }

  // One tool call, answered as code_search.py answers: JSON as its text.
  private async call(
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    onprogress?: (p: { progress: number; total?: number; message?: string }) => void,
  ): Promise<{ is: "answer"; json: Record<string, unknown> } | { is: "cancelled" } | NoAnswer | Off> {
    if (signal?.aborted) return { is: "cancelled" };
    const got = await cancellable(this.ensure(), signal);
    if (got === undefined) return { is: "cancelled" };
    if (got === "stopped") return { is: "no answer", ours: true, reason: STOPPED };
    if ("is" in got) return got;
    const run = got;
    try {
      const r = await run.client.callTool(
        { name: tool, arguments: args },
        { timeout: MAX_TIMER_MS, ...(signal && { signal }), ...(onprogress && { onprogress }) },
      );
      const content = Array.isArray(r.content) ? r.content : [];
      const text = content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      if (r.isError) return { is: "no answer", ours: false, reason: text };
      const json = objectIn(text);
      if (!json) return { is: "no answer", ours: false, reason: UNREADABLE };
      if (json.outcome === "closed") return { is: "no answer", ours: true, reason: CLOSING };
      return { is: "answer", json };
    } catch (err) {
      if (signal?.aborted) return { is: "cancelled" };
      return { is: "no answer", ours: run.ending, reason: message(err) };
    }
  }
}

// The promise's value, or undefined as soon as `signal` fires; the promise itself goes on.
function cancellable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// A progress message's seconds (code_search.py: {"seconds": n}).
function secondsIn(text: string | undefined): number | undefined {
  try {
    const seconds = (JSON.parse(text ?? "") as { seconds?: unknown }).seconds;
    return typeof seconds === "number" ? seconds : undefined;
  } catch {
    return undefined;
  }
}

function objectIn(text: string): Record<string, unknown> | undefined {
  try {
    const json: unknown = JSON.parse(text);
    return typeof json === "object" && json !== null ? (json as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
