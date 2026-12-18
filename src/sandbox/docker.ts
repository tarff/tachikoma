// Docker itself, for the sandbox (release 7 design, "The sandbox"; plan, Task 11). Every Docker command goes through a
// DockerRun, which tests replace with a stand-in that records its calls and gives set answers (choice 69), so no test
// writes or runs a fake docker program, or changes PATH.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { commandEnv, onPath } from "../exec/env.js";
import { collect, killTree } from "../exec/local.js";

// One docker run: its exit code and output, or "missing" when no docker program is on PATH. `line` gets each line of
// stdout and stderr as it comes, for a build's progress; `data` gets each piece of either as it arrives, decoded per
// stream, for a background command's log (background commands plan, choice 3); `input` goes to its stdin. With `cut`,
// each stream keeps only what a tool's output keeps (local.ts, collect), so a command in the box cannot fill the host's
// memory with output.
// With `tree`, on Windows a stop ends docker's whole process tree (local.ts, killTree), not docker alone: `docker
// build` runs the buildx plugin as a child program, and neither gets the terminal's Ctrl-C, as both start without a
// console window; when docker alone was ended, buildx went on to finish the build and save the image (measured
// 2026-11-06; ending the tree made Docker cancel the build). Only the build asks for it, as taskkill took 2-4 s where it
// was measured, which would slow every stop of a command in the box (choice 125).
// `from` and `to` are the raw-byte route (release 9 plan, step 10, Q1 (a)): `from` a host file whose bytes go to stdin as
// they are, `to` a new host file (never one already there) that stdout's bytes are written to as they are, its SHA-256
// given as `sha256` and `out` then empty; both streamed, so neither file is held whole in memory, and `to` flushed to
// disk. A failure reading `from` or writing `to` stops the program and rejects with a HostFileError, which says the
// host's file failed and not Docker. `to` is there only once the run has resolved: every rejection removes it.
// `read` is the batched take's route (release 12b plan, step 25b): stdout's bytes handed as they come, piece by piece,
// to the caller's reader, the program held back until the reader has finished with each piece; `out` is then empty.
// The reader rejecting says its own file failed, and the run rejects with a HostFileError; the reader saying "stop"
// says it has seen enough to judge the stream, and the run stops the program and rejects with ReaderStopped, not a
// host failure. A stream that just ends is neither: the run resolves as it always does.
// `feed` is the batched swap's finish's route (the fast-merge plan, step 4): the program's input, the caller's pieces as
// it gives them over time, each written only once the program has taken the one before, so the caller is held back
// while the program does not read; stdin is ended when the pieces end. Once the program has ended, the caller's pieces
// are stopped (its iterator's return), and the run gives the program's own exit code and error output. The caller's
// pieces failing stops the program, as the host's file failing does.
// `env` is variables for the docker program itself, on top of the environment commands get, so a caller can pass
// `-e NAME` with no value in its arguments and docker takes the value from its own environment (release 12c plan, step
// 12; A4). `stdout` and `stderr` get each piece of that stream alone as it arrives, decoded, beside `data`, which gets
// both; on the `to` and `read` routes stdout's bytes go there instead.
// A variable given in `env` replaces the one of the same name, on Windows also one spelled in another letter case, as
// Windows takes them as one variable (answer 35; mergedEnv).
export interface RunOptions {
  line?: (line: string) => void;
  data?: (text: string) => void;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: Record<string, string>;
  input?: Buffer;
  from?: string;
  to?: string;
  read?: (piece: Buffer) => Promise<"more" | "stop">;
  feed?: AsyncIterable<Buffer>;
  signal?: AbortSignal;
  cut?: boolean;
  tree?: boolean;
}
export type DockerRun = (args: string[], opts?: RunOptions) => Promise<{ code: number; out: string; err: string; sha256?: string } | "missing">;

// The host's own file failing on the raw-byte route, with the system's error. `started`: whether the program had been
// started by then; a host file that cannot even be opened starts none (step 10's review, round 3).
export class HostFileError extends Error {
  constructor(
    readonly error: NodeJS.ErrnoException,
    readonly started = true,
  ) {
    super(error.message);
  }
}

// The reader on the `read` route asked for the program to be stopped (step 25b). Never shown: the caller gives its own
// words for what the reader found.
export class ReaderStopped extends Error {
  constructor() {
    super("the reader stopped the program");
  }
}

// The real docker, by its full path (onPath), never by its bare name, with the environment commands get, without the API
// keys. It rejects when docker cannot be started, is stopped by the signal, or is ended by a signal. With `tree` on
// Windows, the signal's stop is a killTree of docker's tree instead of spawn's own, and still rejects.
export const docker: DockerRun = (args, opts = {}) => {
  const exe = onPath("docker");
  if (!exe) return Promise.resolve("missing");
  return launch(exe, args, opts);
};

// docker's start of its program and the wiring of its pipes, for any program by its full path (release 9 plan, step 10):
// a test gives Node's own. The host's files are opened before the program starts, so one that cannot be opened starts
// nothing; without them the program starts at once, within this call, as it always has.
export async function launch(exe: string, args: string[], opts: RunOptions = {}): Promise<{ code: number; out: string; err: string; sha256?: string }> {
  const tree = opts.tree === true && process.platform === "win32";
  if (tree && opts.signal?.aborted) throw new Error("docker was stopped");
  const hostFile = (e: unknown, started = true) => new HostFileError(e as NodeJS.ErrnoException, started);
  const from = opts.from === undefined ? undefined : await open(opts.from, "r").catch((e) => Promise.reject(hostFile(e, false)));
  let to: FileHandle | undefined;
  try {
    to = opts.to === undefined ? undefined : await open(opts.to, "wx");
  } catch (e) {
    await from?.close();
    throw hostFile(e, false);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      env: mergedEnv(commandEnv(), opts.env),
      windowsHide: true,
      signal: tree ? undefined : opts.signal,
      stdio: [opts.input === undefined && !from && !opts.feed ? "ignore" : "pipe", "pipe", "pipe"],
    });
    // docker itself too, should taskkill fail; a kill of a docker that has exited does nothing.
    const stop = () => {
      killTree(child);
      child.kill();
    };
    if (tree) opts.signal?.addEventListener("abort", stop, { once: true });
    let out = "";
    let err = "";
    const outLines = opts.line && lineSplitter(opts.line);
    const errLines = opts.line && lineSplitter(opts.line);
    const outCut = opts.cut && collect(child.stdout!);
    const errCut = opts.cut && collect(child.stderr!);
    // On the `read` route, once the run is failing or stopped, the rest of stdout is let through and dropped, unread, so
    // its stream can close.
    let dropping = false;
    const drop = () => {
      if (!opts.read || dropping) return;
      dropping = true;
      child.stdout!.resume();
    };
    // The host's file failing: the first failure is kept and the program stopped; once the program has ended, nothing
    // more counts as one.
    let failed: Error | undefined;
    let ended = false;
    const fail = (e: Error) => {
      if (ended) return;
      failed ??= e;
      drop();
      child.kill();
    };
    let stopped = false;
    const hash = to && createHash("sha256");
    // The streams close the host's files themselves: a file handle waits for its streams before it closes. `to` is
    // flushed to disk first (`flush`), as copy mode's files are.
    const sink = to?.createWriteStream({ flush: true });
    // On the `read` route: the reader's latest piece, which the run waits for once stdout has closed.
    let reading = Promise.resolve();
    const written = opts.read
      ? new Promise<void>((done) => child.stdout!.on("close", done)).then(() => reading)
      : new Promise<void>((done) => (sink ? sink.on("close", done).on("error", fail) : done()));
    if (sink) {
      child.stdout!.on("data", (d: Buffer) => hash!.update(d)).pipe(sink);
    } else if (opts.read) {
      // Each piece is handed on only once the reader has finished with the one before, in order; stdout is paused
      // while any is waiting, and goes on only when none is. A paused stream can still give one more piece (measured
      // on this machine, Node 24, step 25b), which waits its turn.
      const read = opts.read;
      let waiting = 0;
      child.stdout!.on("data", (d: Buffer) => {
        if (dropping) return;
        child.stdout!.pause();
        waiting++;
        reading = reading
          .then(async () => {
            if (dropping) return;
            if ((await read(d)) === "stop" && !ended) {
              stopped = true;
              drop();
              child.kill();
            }
          })
          .catch((e: Error) => fail(e))
          .finally(() => {
            if (--waiting === 0 && !dropping) child.stdout!.resume();
          });
      });
    } else {
      child.stdout!.setEncoding("utf8").on("data", (d: string) => {
        if (!outCut) out += d;
        outLines?.add(d);
        opts.stdout?.(d);
        opts.data?.(d);
      });
    }
    child.stderr!.setEncoding("utf8").on("data", (d: string) => {
      if (!errCut) err += d;
      errLines?.add(d);
      opts.stderr?.(d);
      opts.data?.(d);
    });
    // A docker that exits before reading all its stdin makes the write fail; its exit code says what went wrong.
    child.stdin?.on("error", () => {});
    const source = from?.createReadStream({ start: 0 }).on("error", fail);
    if (source) source.pipe(child.stdin!);
    else if (opts.feed) void fed(opts.feed[Symbol.asyncIterator]());
    else child.stdin?.end(opts.input);
    // The caller's pieces: each written once the one before has been taken (drained), or the pipe has closed; stopped
    // once the program has exited, a piece being waited for included.
    async function fed(pieces: AsyncIterator<Buffer>): Promise<void> {
      const sink = child.stdin!;
      let exited = false;
      const halt = () => {
        exited = true;
        void Promise.resolve(pieces.return?.()).catch(() => undefined);
      };
      child.once("exit", halt);
      const open = () => !exited && !sink.destroyed && !sink.writableEnded;
      try {
        for (;;) {
          const next = await pieces.next();
          if (next.done || !open()) break;
          if (!sink.write(next.value)) {
            await new Promise<void>((done) => {
              const go = () => {
                sink.off("drain", go).off("close", go);
                done();
              };
              sink.on("drain", go).on("close", go);
            });
          }
        }
        if (open()) sink.end();
      } catch (e) {
        fail(e as Error);
      } finally {
        child.off("exit", halt);
        if (!exited) await Promise.resolve(pieces.return?.()).catch(() => undefined);
      }
    }
    // Once: the host's files closed, and `to` removed unless the run resolves.
    let settled = false;
    const settle = async (error: Error | undefined, result?: { code: number; out: string; err: string; sha256?: string }) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", stop);
      if (error) {
        sink?.destroy();
        drop();
      }
      await written;
      if (!error && failed) error = hostFile(failed);
      ended = true;
      source?.destroy();
      if (error && opts.to !== undefined) await unlink(opts.to).catch(() => undefined);
      if (error) reject(error);
      else resolve({ ...result!, ...(hash ? { sha256: hash.digest("hex") } : {}) });
    };
    child.on("error", (error) => void settle(error));
    child.on("close", (code, signal) => {
      outLines?.end();
      errLines?.end();
      if (failed) void settle(hostFile(failed));
      else if (stopped) void settle(new ReaderStopped());
      else if (tree && opts.signal?.aborted) void settle(new Error("docker was stopped"));
      else if (code === null) void settle(new Error(`docker was ended by ${signal}`));
      else void settle(undefined, { code, out: outCut ? outCut() : out, err: errCut ? errCut() : err });
    });
  });
}

// `base` with the variables of `extra`, each replacing one of the same name: on Windows, whose variable names are the
// same whatever their letter case, also one spelled otherwise, so the program never gets both `Path` and `PATH`
// (answer 35). Without `extra`, `base` as it is.
export function mergedEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> | undefined, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (!extra) return base;
  const fold = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const given = new Set(Object.keys(extra).map(fold));
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !given.has(fold(name)))), ...extra };
}

export type DockerState = "ready" | "missing" | "stopped" | "denied" | "windows";

// Whether Docker can be used (Task 16's launch order: Docker's state comes before the image). The client asks the server for
// its OS, and fails when the server is not running, or says `permission denied` when this user may not reach it (Linux).
// Only a Linux server runs the box; Docker Desktop set to Windows containers answers `windows` (choice 78).
export async function dockerState(run: DockerRun = docker, signal?: AbortSignal): Promise<DockerState> {
  const got = await run(["version", "--format", "{{.Server.Os}}"], { signal });
  if (got === "missing") return "missing";
  if (got.code !== 0) return /permission denied/i.test(got.err) ? "denied" : "stopped";
  return got.out.trim() === "linux" ? "ready" : "windows";
}

// Output cut into lines as it comes: each whole line is given without its line ending, and `end` gives what is left
// when the output did not end with one.
export function lineSplitter(line: (line: string) => void) {
  let held = "";
  return {
    add(text: string) {
      const parts = (held + text).split(/\r?\n/);
      held = parts.pop()!;
      for (const part of parts) line(part);
    },
    end() {
      if (held) line(held);
      held = "";
    },
  };
}
