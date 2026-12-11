import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, type Dirent, realpathSync } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, readFile, readlink, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Shell } from "../safety/split.js";
import { leaves, type Place, resolveIn } from "../tools/files.js";
import { filesIn, findIn, searchIn } from "../tools/search.js";
import { gitBranch } from "../tui/git.js";
import { commandEnv, gitBash, onPath, system32 } from "./env.js";
import { type ExecResult, type Executor, MAX_TOOL_OUTPUT, type Running } from "./executor.js";
import { CommandLog } from "./log.js";
import type { Flight, Left, Made, Match, TreeEntry, Workspace } from "./workspace.js";

export function shellFor(platform: NodeJS.Platform = process.platform): { name: string; argv: (command: string) => string[] } {
  if (platform === "win32") {
    return {
      name: "PowerShell",
      // By its full path: Windows looks for a bare "powershell.exe" in the project folder before PATH (review fixes plan,
      // fix 1). Without the encoding line PowerShell writes the console code page, which garbles anything outside ASCII.
      // Windows PowerShell exits 1 for any program that failed, which lost a hook's exit code 2, a block, and told the
      // model 1 for every failure (PR #14's review, seen 2026-11-10). So when the command failed, the last line exits
      // with the program's code instead, or 1 when a PowerShell command failed; on a line of its own, so a note at the
      // end of the command cannot hide it.
      argv: (c) => [
        system32("WindowsPowerShell/v1.0/powershell.exe"),
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${c}\nif (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }`,
      ],
    };
  }
  return { name: "sh", argv: (c) => ["/bin/sh", "-c", c] };
}

// A skill's command line in the shell it asks for (release 10 plan, step 10; Q2):
// bash, which on Windows is Git Bash, found
// as hooks find it, never a bare `bash` that can be WSL's; PowerShell on Windows as the shell tool starts it.
// A shell this
// system cannot give throws, as a command that cannot be spawned does.
function argvIn(shell: Shell, command: string): string[] {
  if (process.platform === "win32") {
    if (shell === "powershell") return shellFor("win32").argv(command);
    const bash = gitBash();
    if (!bash) throw new Error("Git Bash was not found");
    return [bash, "-c", command];
  }
  if (shell === "powershell") throw new Error("PowerShell is used only on Windows");
  const bash = onPath("bash");
  if (!bash) throw new Error("bash was not found on PATH");
  return [bash, "-c", command];
}

// Stops the shell and everything it started. Killing only the shell would leave its children running.
// Runs even after the shell has exited: what it started may still be going.
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    // taskkill cannot find a tree whose root has exited, and Windows may already have given that pid
    // to an unrelated program, so it is only run while the shell is alive.
    if (child.exitCode === null && child.signalCode === null) spawnSync(system32("taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, env: commandEnv() });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL"); // the shell leads its own process group (detached below)
    } catch {
      // ESRCH: the group is gone. Throwing here would crash Node from inside an abort listener. Or the child never led a
      // group: an MCP server, which the library starts in Tachikoma's own, is killed alone, its children a known limit
      // (release 8c plan, choice 3). Node sends nothing to a child it has seen exit, so a reused pid is never hit.
      child.kill("SIGKILL");
    }
  }
}

// Detached commands are cut off from the terminal and would outlive us, so we stop them on exit. Hooks join it too
// (release 8b plan, choice 5).
export const running = new Set<ChildProcess>();
process.on("exit", () => running.forEach(killTree));

// Keeps the first MAX_TOOL_OUTPUT characters and reads (and drops) the rest, so the command never
// blocks on a full pipe and a flood of output cannot exhaust memory. The box's commands are cut the same (docker.ts).
// A hook's stdout passes `Infinity` and is read whole (run.ts).
export function collect(stream: Readable, limit = MAX_TOOL_OUTPUT): () => string {
  let text = "";
  let dropped = 0;
  stream.setEncoding("utf8"); // decodes characters split across chunks
  stream.on("data", (d: string) => {
    const room = limit - text.length;
    text += d.slice(0, room);
    dropped += Math.max(0, d.length - room);
  });
  return () => (dropped ? `${text}\n[cut: ${dropped} more characters]` : text);
}

export class LocalExecutor implements Executor {
  // `start` plus the signal, so exec's callers see what they always have: an abort stops the command and rejects
  // `Cancelled` at once (background commands plan, choice 1).
  exec(command: string, cwd: string, signal?: AbortSignal): Promise<ExecResult> {
    if (signal?.aborted) return Promise.reject(new Error("Cancelled"));
    const run = this.start(command, cwd);
    if (!signal) return run.done;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        run.stop();
        reject(new Error("Cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      run.done.then(
        (r) => {
          signal.removeEventListener("abort", onAbort);
          resolve(r);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }

  // A command that cannot be spawned at all (a NUL character in it: Node's spawn throws ERR_INVALID_ARG_VALUE at once)
  // makes start throw, and the caller catches that; a spawn error reported later rejects `done` (choice 23).
  start(command: string, cwd: string, shell?: Shell): Running {
    const [file, ...args] = shell === undefined ? shellFor().argv(command) : argvIn(shell, command);
    // No stdin: a command waiting for input would otherwise wait forever.
    const child = spawn(file!, args, { cwd, env: commandEnv(), windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    // Two records (background commands plan, choice 2): the log has both streams in the order they arrive, for a
    // background command; `done` has each stream's head apart, as exec always gave. collect decodes each stream.
    const log = new CommandLog();
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    child.stdout.on("data", (d: string) => log.add(d));
    child.stderr.on("data", (d: string) => log.add(d));
    let stop = () => {};
    const done = new Promise<ExecResult>((resolve, reject) => {
      const end = () => {
        running.delete(child);
        child.off("close", onClose);
      };
      // Settles at once: "close" waits for every holder of the pipes, and a program the shell
      // started may hold them for good.
      stop = () => {
        killTree(child);
        end();
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ code: null, signal: "SIGKILL", stdout: stdout(), stderr: stderr() });
      };
      const onClose = (code: number | null, sig: NodeJS.Signals | null) => {
        end();
        resolve({ code, signal: sig, stdout: stdout(), stderr: stderr() });
      };
      child.on("error", (e) => {
        end();
        reject(e);
      });
      child.on("close", onClose);
    });
    let stopped = false;
    return {
      log,
      done,
      stop: () => {
        if (stopped) return;
        stopped = true;
        stop();
      },
    };
  }
}

// The project's files on the host (workspace.ts): today's code for each, unchanged (plan, Task 13). The checks a path
// needs before it is read (the gate's question) are the caller's; find and search take `start` as resolve does.
// `places`: the folders inside the data folder its file tools may use (files.ts, Place), as its maker gives them;
// resolve, find and search each honour them (release 12b plan, step 6).
export class LocalWorkspace implements Workspace {
  constructor(
    readonly root: string,
    readonly places: readonly Place[] = [],
  ) {}

  async resolve(p: string, opts?: { trusted?: boolean }) {
    return resolveIn(this.root, p, { ...opts, places: this.places });
  }

  readText(abs: string): Promise<string> {
    return readFile(abs, "utf8");
  }

  // Makes the parent folders first, as write_file always has.
  async writeText(abs: string, content: string): Promise<void> {
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  find(start: string, pattern: string, signal?: AbortSignal): Promise<string[]> {
    const { abs, outside } = resolveIn(this.root, start, { places: this.places });
    return findIn(this.root, filesIn(this.root, abs, outside, signal, undefined, this.places), pattern);
  }

  search(start: string, pattern: string, glob: string | undefined, signal?: AbortSignal): Promise<{ matches: Match[]; beyond: number }> {
    const { abs, outside } = resolveIn(this.root, start, { places: this.places });
    return searchIn(this.root, filesIn(this.root, abs, outside, signal, undefined, this.places), pattern, glob, signal, this.places);
  }

  async branch(): Promise<string | null> {
    return gitBranch(this.root);
  }

  // Release 9 plan, step 9, job 1: what is at `abs`, following no link (`walk`). A file's fingerprint is streamed from
  // an open handle that is the file looked at (`opened`). Each job tidies its path once (`..` taken off by the text),
  // and walks, opens and answers with that one: on Linux and macOS the system would take `link/..` through the link,
  // to another file than the one walked (step 9's review).
  async look(given: string): Promise<Looked> {
    const abs = path.resolve(given);
    const w = await walk(this.root, abs);
    if (w.kind === "link" || w.kind === "other") return w;
    if (w.kind === "missing") return { kind: "absent", real: realOf(path.dirname(w.folder), w.path) };
    const folder = await idOf(w.folder);
    // The file as its folder lists it (walk), from here on.
    const file = path.join(w.folder, w.name);
    const real = realOf(w.folder, file);
    if (w.entry === undefined) return { kind: "absent", real, folder };
    if (w.entry !== "file") return { kind: w.entry === "link" ? "link" : "other", at: file };
    const seen = await opened(file);
    // Replaced by something else between the walk and the open.
    if (!seen) return { kind: "other", at: file };
    try {
      return seenFile(real, folder, seen.st, await streamed(seen.handle));
    } finally {
      await seen.handle.close();
    }
  }

  // Job 2: the file at `abs` copied to `to`, a new file on the host, exact bytes, streamed, from an open handle, its
  // fingerprint worked out on the way. `expect` is an earlier look's identities: another folder or file at the path is
  // skipped, nothing copied. A copy that cannot be made, or fails part way, rejects, leaving nothing it made.
  async copyOut(given: string, to: string, expect?: { folder: string; file: string }): Promise<Seen | Skipped> {
    const abs = path.resolve(given);
    const w = await walk(this.root, abs);
    if (w.kind === "link" || w.kind === "other") return { kind: "skipped", why: w.kind, at: w.at };
    if (w.kind === "missing") return expect ? { kind: "skipped", why: "folder" } : { kind: "absent", real: realOf(path.dirname(w.folder), w.path) };
    const folder = await idOf(w.folder);
    if (expect && folder !== expect.folder) return { kind: "skipped", why: "folder" };
    const file = path.join(w.folder, w.name);
    const real = realOf(w.folder, file);
    if (w.entry === undefined) return { kind: "absent", real, folder };
    if (w.entry !== "file") return { kind: "skipped", why: w.entry === "link" ? "link" : "other", at: file };
    const seen = await opened(file);
    if (!seen) return { kind: "skipped", why: "replaced" };
    try {
      if (expect && id(seen.st) !== expect.file) return { kind: "skipped", why: "replaced" };
      const out = await open(to, "wx");
      let sha256: string;
      try {
        try {
          sha256 = await streamed(seen.handle, out);
          await out.sync();
        } finally {
          await out.close();
        }
      } catch (err) {
        await unlink(to);
        throw err;
      }
      return seenFile(real, folder, seen.st, sha256);
    } finally {
      await seen.handle.close();
    }
  }

  // Job 3: `bytes` swapped in at `abs`, or, without them, the file there deleted, in apply.ts's order (replace): the
  // bytes written to a new file beside the target, missing folders made (each checked as it is made); its permission
  // bits set outright, as the system's mask can take bits away from a file as it is made (Q11 (a): the replaced file's
  // own, as they are now, or the copy's recorded ones where none is; not on Windows); its fingerprint checked against
  // the one expected of the bytes; only then the last check, the walk again and the folder and target the very ones
  // `expect` names (an earlier look's), the target with one name and the expected fingerprint, or still absent when
  // `expect` names no file; then the rename over the target in one step, or the delete. `expect.folder` left out: the
  // look found no folder there, so the one there now is taken, still walked. Any failed check removes the new file and
  // skips; the target is left whole, and the folders this job made are removed again, newest first, each only while it
  // is still the one made and empty (step 9's review). A source that cannot be read rejects, nothing made. `step` is a
  // test's, called after staging and after the last check, as apply.ts's is. `flight` is told what the swap may leave
  // (workspace.ts), so a process killed part way leaves a record of it (release 9 plan, step 13). Release 12b plan, step
  // 13: `bytes.exec`, when given, is set over those bits (withExec), and `expect.file.exec`, when given, is checked at
  // both checks, on a system that has the bit; the box's `named` and `read` points are not this one's.
  async swapIn(
    given: string,
    bytes: { from: string; sha256: string; mode: number; exec?: boolean } | undefined,
    expect: { folder?: string; file?: { id: string; sha256: string; exec?: boolean } },
    opts: { step?: (at: "staged" | "checked") => void | Promise<void>; flight?: Flight } = {},
  ): Promise<{ kind: "done" } | Skipped> {
    const { step } = opts;
    const abs = path.resolve(given);
    const source = bytes ? await open(bytes.from, "r") : undefined;
    let staged: string | undefined;
    const made: Made[] = [];
    // The new file's identity once written, so only that file is renamed into place or removed again.
    let mine: string | undefined;
    let done = false;
    let flight: Flight | undefined;
    try {
      const first = await walk(this.root, abs, bytes !== undefined && expect.folder === undefined ? made : undefined);
      const was = await judge(first, expect, undefined, false);
      if (was.kind === "skipped") return was;
      if (bytes && first.kind === "here") {
        const mode = withExec(was.mode ?? bytes.mode, bytes.exec);
        const name = path.join(first.folder, leftover(first.name));
        flight = opts.flight;
        flight?.started(name, made);
        const out = await open(name, "wx", windows ? undefined : mode);
        staged = name;
        let sha256: string;
        try {
          sha256 = await streamed(source!, out);
          if (!windows) await out.chmod(mode);
          await out.sync();
          mine = id(await out.stat({ bigint: true }));
          flight?.wrote(mine);
        } finally {
          await out.close();
        }
        if (sha256 !== bytes.sha256) return { kind: "skipped", why: "staged" };
      }
      await step?.("staged");
      // The new file looked at again before the last check, as the box's finish does (helper.ts, swapEnd): still the
      // very file written, with the bytes expected (Codex round 1, point 5, the user's choice).
      if (staged) {
        const seen = await opened(staged);
        if (!seen || id(seen.st) !== mine) {
          await seen?.handle.close();
          // Gone, or another: its folder may have been swapped away with it, which the last check names.
          const why = await judge(await walk(this.root, abs), expect, was.folder, true);
          return why.kind === "skipped" ? why : { kind: "skipped", why: "staged" };
        }
        try {
          if ((await streamed(seen.handle)) !== bytes!.sha256) return { kind: "skipped", why: "staged" };
        } finally {
          await seen.handle.close();
        }
      }
      const again = await walk(this.root, abs);
      const last = await judge(again, expect, was.folder, true);
      if (last.kind === "skipped") return last;
      await step?.("checked");
      // The target as its folder lists it, so the rename keeps the listed name (step 11's review, round 2).
      const target = again.kind === "here" ? path.join(again.folder, again.name) : abs;
      if (staged) {
        await rename(staged, target);
        staged = undefined;
      } else if (last.present) await unlink(target);
      done = true;
      return { kind: "done" };
    } finally {
      // Only the new file made above, by its name, and only while it is still that file, as unstage checks (Codex round
      // 1, point 6, the user's choice): another put at its name is left. A failure to remove it must not hide the one
      // that got here, and keeps the swap's record open.
      const left = staged !== undefined && (await dropMine(staged, mine));
      if (!done) await unmake(made);
      await source?.close();
      if (!left) flight?.ended();
    }
  }

  // What a record of a swap in flight holds removed (workspace.ts, Left): the new file only by its exact name as its
  // folder lists it, a restore leftover's, walked to with no link on the way, and the very file recorded when an
  // identity is; then the folders made, by unmake's rule (release 9 plan, step 13; step 10's proposal (a)).
  async unstage(left: Left): Promise<void> {
    if (left.staged !== undefined) {
      const abs = path.resolve(left.staged);
      const name = path.basename(abs);
      const w = await walk(this.root, abs);
      if (LEFTOVER.test(name) && w.kind === "here" && w.entry === "file" && w.name === name) {
        const file = path.join(w.folder, w.name);
        const st = await lstat(file, { bigint: true }).catch(gone);
        if (st?.isFile() && (left.file === undefined || id(st) === left.file)) await unlink(file).catch(gone);
      }
    }
    await unmake(left.made);
  }

  // Release 12b plan, step 8: every entry under the root, following no link (workspace.ts, TreeEntry), as the box's
  // helper gives it (helper.ts, tree). A link is known by its folder's entry and a target readlink gives, as the
  // snapshot knows one (snapshot.ts, walk). A folder that cannot be read fails the walk, as it fails the snapshot's.
  // `signal` is checked at each folder, as search's walk checks it.
  async tree(signal?: AbortSignal): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    // An entry listed as a link that is none, and that lstat cannot read either (snapshot.ts, unreadable).
    const unreadable = (err: NodeJS.ErrnoException): undefined => {
      if (err.code === "EACCES") return undefined;
      throw err;
    };
    const into = async (folder: string): Promise<void> => {
      signal?.throwIfAborted();
      const listed = await readdir(folder, { withFileTypes: true });
      for (const d of listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const at = path.join(folder, d.name);
        const target = d.isSymbolicLink() ? await readlink(at).catch(() => undefined) : undefined;
        if (target !== undefined) {
          out.push({ path: at, kind: "link", target });
          continue;
        }
        const kind = d.isSymbolicLink() ? await lstat(at).catch(unreadable) : d;
        if (kind?.isDirectory()) {
          out.push({ path: at, kind: "folder" });
          await into(at);
        } else if (kind?.isFile()) {
          const st = await lstat(at);
          out.push({ path: at, kind: "file", size: st.size, exec: (st.mode & 0o100) !== 0 });
        } else out.push({ path: at, kind: "other" });
      }
    };
    await into(this.root);
    return out;
  }
}

// What a look at a path finds (release 9 plan, step 9). Identities are `<device>:<file number>`, from the exact
// numbers. `real`: where the path really leads. `folder`: the identity of the file's own folder, none when that folder
// is not there. `names`: how many names the file has (more than one: a hard link). `mode`: its permission bits. `at`:
// the part of the path that is a link (a junction included), or that is not a plain file or a folder.
export type Seen =
  | { kind: "file"; real: string; folder: string; file: string; names: number; sha256: string; mode: number }
  | { kind: "absent"; real: string; folder?: string };
export type Looked = Seen | { kind: "link" | "other"; at: string };
// Why a copy out or a swap did nothing: a link on the way or at the file; something not a plain file or folder; the
// folder, or the file, is not the one expected; the file has another name; it is not as expected (its fingerprint, or
// there when none was expected, or gone); the new file's bytes are not the ones expected of what was sent.
export type Skipped = { kind: "skipped"; why: "link" | "other" | "folder" | "replaced" | "names" | "changed" | "staged"; at?: string };

const windows = process.platform === "win32";

// The new file a swap stages beside its target, named as apply.ts names its own, marked as Tachikoma's restore
// leftover (step 9, the user's choice of name).
const leftover = (name: string) => `${name}.tachikoma-restore.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
// A name `leftover` gives, and only such a one, for the clean-up (unstage).
const LEFTOVER = /^.+\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/;

const id = (st: BigIntStats) => `${st.dev}:${st.ino}`;
const idOf = async (p: string) => id(await stat(p, { bigint: true }));

// Where `abs` really leads, `folder` being a folder on its way that is there and has no link on its way.
const realOf = (folder: string, abs: string) => path.join(realpathSync.native(folder), path.relative(folder, abs));

type Entry = "file" | "folder" | "link" | "other";
// What a walk finds. `missing`: a folder on the way is not there, `folder` the first one, whose own folder is, and
// `path` the whole path with each part found named as its folder lists it. `here`: the file's own folder, with no link
// on its way, the file's name as that folder lists it, and what its entry for the file is, none when there is none.
type Walked =
  | { kind: "link"; at: string }
  | { kind: "other"; at: string }
  | { kind: "missing"; folder: string; path: string }
  | { kind: "here"; folder: string; name: string; entry?: Entry };

// The path walked one part at a time from the root, or from the drive's root for a path outside it, each part judged by
// its folder's entry for it, never by lstat, which on Windows follows a junction to another volume (sessions.ts,
// entries). A link anywhere is reported, never followed. With `make`, a missing folder is made, then judged as any, and
// each folder this walk made is added to `make`, with its identity.
async function walk(root: string, abs: string, make?: Made[]): Promise<Walked> {
  const start = leaves(path.relative(root, abs)) ? path.parse(abs).root : root;
  const parts = path.relative(start, abs).split(path.sep).filter(Boolean);
  if (parts.length === 0) return { kind: "other", at: abs };
  let folder = start;
  for (const [i, name] of parts.entries()) {
    let found = await entryOf(folder, name);
    if (i === parts.length - 1) return { kind: "here", folder, name: found?.name ?? name, entry: found?.entry };
    let ours = false;
    if (found === undefined) {
      const at = path.join(folder, name);
      if (!make) return { kind: "missing", folder: at, path: path.join(at, ...parts.slice(i + 1)) };
      ours = await mkdir(at).then(
        () => true,
        (err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
          return false;
        },
      );
      found = await entryOf(folder, name);
    }
    const entry = found?.entry;
    const at = path.join(folder, found?.name ?? name);
    if (entry === "link") return { kind: "link", at };
    if (entry !== "folder") return { kind: "other", at };
    if (ours) make!.push({ folder: at, id: await idOf(at) });
    folder = at;
  }
  return { kind: "other", at: abs };
}

// The folders a swap's walk made, removed newest first, each only while its folder lists it as a folder, it is the one
// made (its identity), and it is empty (rmdir removes nothing else). One that cannot be removed stays, and so do the
// ones above it, which still hold it; a failure here must not hide the swap's own answer.
async function unmake(made: Made[]): Promise<void> {
  for (const m of [...made].reverse()) {
    try {
      if ((await entryOf(path.dirname(m.folder), path.basename(m.folder)))?.entry !== "folder" || (await idOf(m.folder)) !== m.id) return;
      await rmdir(m.folder);
    } catch {
      return;
    }
  }
}

// The folder's entry for `name`, judged by its type as the folder lists it, and its name there. One listed exactly is
// that one. None is listed but something is there (another letter case, a short name): the one listed entry that is
// that same thing, by identity, named as the folder lists it, so a file is known by one name whatever spelling reached
// it (step 11's review, round 2, the user's choice). The identities are lstat's, which reads an entry itself (on
// Windows it follows a junction to a drive named by its ID, sessions.ts, for the name given and the listed one alike);
// only the type, the listed entry's, says what it is. Something no one entry is (two listed names of one file) is
// "other", never nothing there.
async function entryOf(folder: string, name: string): Promise<{ entry: Entry; name: string } | undefined> {
  const listed = await readdir(folder, { withFileTypes: true });
  const typeOf = (e: Dirent): Entry => (e.isSymbolicLink() ? "link" : e.isDirectory() ? "folder" : e.isFile() ? "file" : "other");
  const e = listed.find((d) => d.name === name);
  if (e) return { entry: typeOf(e), name };
  const there = await lstat(path.join(folder, name), { bigint: true }).catch(gone);
  if (!there) return undefined;
  const same: Dirent[] = [];
  for (const d of listed) {
    // Any entry that cannot be read could be another name of the same file, so no one match is sure: "other", never a
    // throw (step 11's review, rounds 3 and 4).
    const st = await lstat(path.join(folder, d.name), { bigint: true }).catch(() => undefined);
    if (!st) return { entry: "other", name };
    if (id(st) === id(there)) same.push(d);
  }
  return same.length === 1 ? { entry: typeOf(same[0]!), name: same[0]!.name } : { entry: "other", name };
}

// The file at `file`, which a walk found plain, opened, and its stats, the handle's own; none when what was opened is
// not what was there, or it is gone (snapshot.ts, copyOnce, checks the same).
async function opened(file: string): Promise<{ handle: FileHandle; st: BigIntStats } | undefined> {
  const was = await lstat(file, { bigint: true }).catch(gone);
  if (!was?.isFile()) return undefined;
  const handle = await open(file, "r").catch(gone);
  if (!handle) return undefined;
  const st = await handle.stat({ bigint: true });
  if (st.dev === was.dev && st.ino === was.ino) return { handle, st };
  await handle.close();
  return undefined;
}

// The handle's bytes from the start, streamed, each chunk also written to `out`; their SHA-256.
async function streamed(from: FileHandle, out?: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of from.createReadStream({ autoClose: false, start: 0 }) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    if (out) for (let done = 0; done < chunk.length; ) done += (await out.write(chunk, done)).bytesWritten;
  }
  return hash.digest("hex");
}

const seenFile = (real: string, folder: string, st: BigIntStats, sha256: string): Seen => ({
  kind: "file",
  real,
  folder,
  file: id(st),
  names: Number(st.nlink),
  sha256,
  mode: Number(st.mode & 0o777n),
});

// Release 12b plan, step 13: `mode` with the executable bit `exec` set as Tachikoma's merge sets it (apply.ts, modeFor):
// with it, the owner's, and the group's and others' where they may read; without it, every execute bit cleared. Left
// out, `mode` as it is.
const withExec = (mode: number, exec: boolean | undefined): number => {
  if (exec === undefined) return mode;
  const plain = mode & ~0o111;
  return exec ? plain | 0o100 | ((plain & 0o044) >> 2) : plain;
};

// A swap's check of what a walk found against `expect`, and against `staged`, the folder the new file was staged in.
// Without `hash`, the target's fingerprint is not read: the check before staging, which also gives the target's
// permission bits as they are now. `present`: a file is there, to be replaced or deleted. The executable bit expected,
// when given, is part of the fingerprint, checked where the system has the bit (release 12b plan, step 13).
async function judge(
  w: Walked,
  expect: { folder?: string; file?: { id: string; sha256: string; exec?: boolean } },
  staged: string | undefined,
  hash: boolean,
): Promise<Skipped | { kind: "ok"; folder?: string; present: boolean; mode?: number }> {
  if (w.kind === "link" || w.kind === "other") return { kind: "skipped", why: w.kind, at: w.at };
  if (w.kind === "missing") {
    if (expect.folder !== undefined || staged !== undefined) return { kind: "skipped", why: "folder" };
    return expect.file ? { kind: "skipped", why: "changed" } : { kind: "ok", present: false };
  }
  const folder = await idOf(w.folder);
  if ((expect.folder !== undefined && folder !== expect.folder) || (staged !== undefined && folder !== staged)) return { kind: "skipped", why: "folder" };
  const abs = path.join(w.folder, w.name);
  if (w.entry === undefined) return expect.file ? { kind: "skipped", why: "changed" } : { kind: "ok", folder, present: false };
  if (w.entry !== "file") return { kind: "skipped", why: w.entry === "link" ? "link" : "other", at: abs };
  // A file where none was expected is another file (the final review, the user's choice).
  if (!expect.file) return { kind: "skipped", why: "replaced" };
  const st = await lstat(abs, { bigint: true }).catch(gone);
  if (!st?.isFile()) return { kind: "skipped", why: "changed" };
  if (id(st) !== expect.file.id) return { kind: "skipped", why: "replaced" };
  if (st.nlink > 1n) return { kind: "skipped", why: "names" };
  const mode = Number(st.mode & 0o777n);
  if (expect.file.exec !== undefined && !windows && ((mode & 0o100) !== 0) !== expect.file.exec) return { kind: "skipped", why: "changed" };
  if (!hash) return { kind: "ok", folder, present: true, mode };
  const seen = await opened(abs);
  if (!seen) return { kind: "skipped", why: "replaced" };
  try {
    if (id(seen.st) !== expect.file.id) return { kind: "skipped", why: "replaced" };
    if ((await streamed(seen.handle)) !== expect.file.sha256) return { kind: "skipped", why: "changed" };
  } finally {
    await seen.handle.close();
  }
  return { kind: "ok", folder, present: true, mode };
}

// A swap's new file at `file` removed when it is still the plain file `mine` names (any plain file there when no
// identity was taken, as unstage takes it); another file there is left. Whether the new file may still be there.
async function dropMine(file: string, mine: string | undefined): Promise<boolean> {
  try {
    const st = await lstat(file, { bigint: true }).catch(gone);
    if (!st?.isFile() || (mine !== undefined && id(st) !== mine)) return false;
    await unlink(file);
    return false;
  } catch {
    return true;
  }
}

// A path that is not there, or whose folder is a file, reads as nothing there.
function gone(err: NodeJS.ErrnoException): undefined {
  if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
  throw err;
}
