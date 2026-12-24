import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, onTestFinished } from "vitest";
import { Bus, type ErrorEvent } from "../src/core/bus.js";
import { type Mode, PermissionGate } from "../src/core/permissions.js";
import type { CompletionRequest, Message, Part, Provider, Turn, Usage } from "../src/core/types.js";
import { commandEnv, system32 } from "../src/exec/env.js";
import type { ExecResult, Running } from "../src/exec/executor.js";
import { LocalExecutor, LocalWorkspace } from "../src/exec/local.js";
import { CommandLog } from "../src/exec/log.js";
import type { Workspace } from "../src/exec/workspace.js";
import type { ToolContext } from "../src/tools/tool.js";
import { type Left, tryRemoveTree } from "./removeTree.mjs";

// An animated GIF of two frames, white then black, made in memory: two frames the same would be stored as one. sharp is
// loaded only here, so the test files that never make a picture do not pay for it.
export async function twoFrameGif(width = 4, height = 4): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const frames = Buffer.alloc(width * height * 2 * 3);
  frames.fill(255, 0, width * height * 3);
  return sharp(frames, { raw: { width, height: height * 2, channels: 3, pageHeight: height } }).gif().toBuffer();
}

export const usage: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
export const reply = (text: string): Turn => ({ parts: [{ type: "text", text }], usage });
export const callTool = (id: string, name: string, input: unknown): Turn => ({ parts: [{ type: "tool_call", id, name, input }], usage });

// Replays scripted turns and records what it was sent.
export class FakeProvider implements Provider {
  readonly id: string;
  readonly seen: Message[][] = [];
  constructor(
    name: string,
    private readonly turns: (Turn | Error)[],
  ) {
    this.id = `fake:${name}`;
  }
  async complete(req: CompletionRequest): Promise<Turn> {
    this.seen.push(structuredClone(req.messages));
    const next = this.turns.shift();
    if (!next) throw new Error("FakeProvider ran out of turns");
    if (next instanceof Error) throw next;
    return next;
  }
}

// A provider whose every request waits until the test answers it, or until it is stopped.
export class Held implements Provider {
  readonly asked: CompletionRequest[] = [];
  #pending: ((t: Turn) => void)[] = [];
  constructor(readonly id = "fake:held") {}
  complete(req: CompletionRequest): Promise<Turn> {
    this.asked.push(structuredClone({ ...req, signal: undefined, shrunk: undefined, leftOut: undefined })); // neither can be cloned
    return new Promise((resolve, reject) => {
      this.#pending.push(resolve);
      req.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }
  // Answers the oldest request still waiting.
  answer(turn: Turn | string) {
    this.#pending.shift()!(typeof turn === "string" ? reply(turn) : turn);
  }
}

export function collectErrors(bus: Bus): ErrorEvent[] {
  const errors: ErrorEvent[] = [];
  bus.on("error", (e) => errors.push(e));
  return errors;
}

export async function tempContext(mode: Mode = "never", answers: boolean[] = []): Promise<ToolContext & { asked: string[]; details: (string | undefined)[] }> {
  const root = tempDir("tachi-");
  const asked: string[] = [];
  const details: (string | undefined)[] = [];
  const gate = new PermissionGate(mode, async (summary, detail) => {
    asked.push(summary);
    details.push(detail);
    return answers.shift() ?? false;
  });
  return { root, executor: new LocalExecutor(), workspace: new LocalWorkspace(root), gate, asked, details };
}

// A Workspace that keeps each call, as its name and what it was given, and answers from `files`, a made-up project's
// files by absolute path, so a caller given it is seen reaching the Workspace and never the disk (release 7 plan, Task
// 14). A path leaving `root` is outside; find and search give one canned answer each.
export function fakeWorkspace(root: string, files: Record<string, string> = {}) {
  const calls: string[] = [];
  const file = (abs: string) => {
    const f = files[abs];
    if (f === undefined) throw new Error(`${abs} is not in the fake workspace`);
    return f;
  };
  const workspace: Workspace = {
    root,
    resolve: async (p) => {
      calls.push(`resolve ${p}`);
      const abs = path.resolve(root, p);
      return { abs, outside: path.relative(root, abs).startsWith(".."), shown: abs };
    },
    readText: async (abs) => (calls.push(`readText ${abs}`), file(abs)),
    writeText: async (abs, content) => void (calls.push(`writeText ${abs}`), (files[abs] = content)),
    find: async (start, pattern) => (calls.push(`find ${start} ${pattern}`), ["made/up.ts"]),
    search: async (start, pattern, glob) => {
      calls.push(`search ${start} ${pattern} ${glob}`);
      return { matches: [{ file: "made/up.ts", line: 1, text: "made up" }], beyond: 0 };
    },
    branch: async () => (calls.push("branch"), "made-up-branch"),
    // The exact-byte jobs (release 9 plan, step 10), in memory: a file's identity is its path and its folder's the
    // folder's, with no bits; a copy out puts the file's text in `files` under `to`, and a swap puts `bytes.from`'s
    // under `abs`, or deletes it. Neither checks `expect`.
    look: async (abs) => (calls.push(`look ${abs}`), seen(abs)),
    copyOut: async (abs, to) => {
      calls.push(`copyOut ${abs} ${to}`);
      const s = seen(abs);
      if (s.kind === "file") files[to] = file(abs);
      return s;
    },
    swapIn: async (abs, bytes) => {
      calls.push(`swapIn ${abs}${bytes ? ` ${bytes.from}` : ""}`);
      if (bytes) files[abs] = file(bytes.from);
      else delete files[abs];
      return { kind: "done" };
    },
    // The clean-up of a swap in flight (release 9 plan, step 13): only its call is kept.
    unstage: async (left) => void calls.push(`unstage${left.staged ? ` ${left.staged}` : ""}`),
    // The tree walk (release 12b plan, step 8): only its call is kept, and it finds nothing.
    tree: async () => (calls.push("tree"), []),
  };
  const seen = (abs: string) => {
    const f = files[abs];
    if (f === undefined) return { kind: "absent", real: abs, folder: path.dirname(abs) } as const;
    return { kind: "file", real: abs, folder: path.dirname(abs), file: abs, names: 1, sha256: createHash("sha256").update(f).digest("hex"), mode: 0 } as const;
  };
  return { workspace, calls, files };
}

// What a stand-in executor's start gives, since the shell tool runs every command through start (background commands
// plan, Task 5): it ends as `done` does, and a stop ends it at once as killed, as the executors' stop does (choice 1).
export function standInRun(done: Promise<ExecResult>): Running {
  let stop = () => {};
  const killed = new Promise<ExecResult>((resolve) => (stop = () => resolve({ code: null, signal: "SIGKILL", stdout: "", stderr: "" })));
  return { log: new CommandLog(), done: Promise.race([done, killed]), stop };
}

export const texts = (m: Message) => m.parts.flatMap((p: Part) => (p.type === "text" ? [p.text] : []));
export { Bus };

// The short (8.3) name Windows gave `name` in `folder`, such as SETTIN~1.JSO, as `dir /x` lists it.
// Undefined on other systems, and on a volume that makes none.
export function shortName(folder: string, name: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const listing = execFileSync("cmd", ["/c", "dir", "/x", "/a", folder], { encoding: "utf8" });
  return new RegExp(`(\\S+~\\d+\\S*) +${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "im").exec(listing)?.[1];
}

// A stand-in editor (release 6 plan, Task 12): a small Node script, so no test ever opens a real editor. It is
// written in a fresh temporary folder whose name has a space, as the path to this repo has, so the shell's quoting is
// tried, and the folder is removed when the test finishes. `command(mode)` is the editor's command; the file comes
// after it. Each run records the file it was given and that file's text in given.json, then, by mode: `keep` writes
// next.txt into the file when there is one; `wait` does the same, marks `started`, and waits until `go` is written or
// its folder is gone; `fail` exits 1; `line` writes the first line it reads from its own stdin into the file.
export function standInEditor() {
  const dir = tempDir("tachi editor ");
  const at = (name: string) => path.join(dir, name);
  writeFileSync(at("editor.cjs"), STAND_IN);
  return {
    dir,
    command: (mode: "keep" | "wait" | "fail" | "line") => `"${process.execPath}" "${at("editor.cjs")}" ${mode}`,
    next: (text: string) => writeFileSync(at("next.txt"), text),
    given: (): { file: string; text: string } | null => (existsSync(at("given.json")) ? JSON.parse(readFileSync(at("given.json"), "utf8")) : null),
    started: () => existsSync(at("started")),
    go: () => writeFileSync(at("go"), ""),
  };
}
const STAND_IN = String.raw`const fs = require("node:fs");
const path = require("node:path");
const [mode, file] = process.argv.slice(2);
const at = (name) => path.join(__dirname, name);
fs.writeFileSync(at("given.json"), JSON.stringify({ file, text: fs.readFileSync(file, "utf8") }));
if (mode === "fail") process.exit(1);
if (mode === "line") {
  let read = "";
  process.stdin.setEncoding("utf8").on("data", (d) => {
    read += d;
    if (!read.includes("\n")) return;
    fs.writeFileSync(file, read.slice(0, read.indexOf("\n")));
    process.exit(0);
  });
} else {
  if (fs.existsSync(at("next.txt"))) fs.writeFileSync(file, fs.readFileSync(at("next.txt"), "utf8"));
  if (mode === "wait") {
    fs.writeFileSync(at("started"), "");
    const poll = () => !fs.existsSync(at("go")) && fs.existsSync(__dirname) && setTimeout(poll, 20);
    poll();
  }
}
`;

// The remover's retry (cleanup plan, step 4): every 50 ms, for up to 2 s. The user's choice at step 3 (2026-11-25); the
// values the tests' own retry loops already use (tests/hooks/run.test.ts); about 12 times the 170 ms measured on the
// user's PC on 2026-10-31, and more than 100 times CI's longest, 17.5 ms in 150 rounds with at most 7 refused tries in a
// row (run 45467602109, 2026-11-25). CI's figure does not cap the user's PC: the user's PC gave 170 ms on 2026-10-31 and
// 2.8 to 8.1 ms on 2026-11-22.
export const RETRY_PAUSE_MS = 50;
export const RETRY_LIMIT_MS = 2_000;

// The number of a process that is gone, as one that crashed leaves it in a lock, a record or a box's label. Not that of a
// process which ran and ended in the test: Windows gives such a number to a new process, at times within seconds, and
// Tachikoma then rightly takes its owner for running (release 13a, pieces 2b-38 and 2b-41: tests failed so now and then).
// This one is far above any a system gives out (Linux's highest is 4,194,304).
export const NO_PID = 2_147_000_000;

// Removes a folder the test made, through the tests' remover (tests/removeTree.mjs, which says what it does and does not
// hold): a link or junction is removed itself, never followed. It is for tidying up only: it does not throw, and for
// anything it could not remove it writes one warning line on stderr. A test that deletes something as part of what it
// tests keeps its own call.
export async function removeTree(folder: string): Promise<void> {
  warnLeft(await tryRemoveTree(folder, { pause: RETRY_PAUSE_MS, limit: RETRY_LIMIT_MS }));
}

// One stderr line for each thing a removal left, naming it and the reason.
export function warnLeft(left: Left[]): void {
  for (const l of left) process.stderr.write(`${l.path} was not removed: ${l.reason}\n`);
}

// A folder in Temp, named by the prefix, removed when the current test ends.
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  onTestFinished(() => removeTree(dir));
  return dir;
}

// A folder in Temp, named by the prefix, removed when the file's tests end: made at the top of a file, in a describe's
// body or inside a beforeAll. A hook cannot register another from inside a beforeAll (Vitest 5.0.3 puts an afterAll
// called while the tests run on a list it never runs again), so the removal is one afterAll, registered here when this
// module is loaded, which is while a test file is collected: Vitest loads this module afresh for each test file
// (isolate, its default). It runs after the file's own afterAll hooks, the newest of which run first.
const fileFolders: string[] = [];
afterAll(async () => {
  for (const dir of fileFolders.splice(0)) await removeTree(dir);
});
export function fileTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  fileFolders.push(dir);
  return dir;
}

// Of `pids`, those running now whose command line holds one of `marks` (`ours`), and the others running now, with their
// command lines (`others`). The stand-in tests' clean-ups end only `ours`, as an id recorded earlier may since belong
// to another program, which is never ended (answers.md item 73), and warn of `others` (warnUnmarked). One listing for
// all of them: on Windows, Windows PowerShell's process list, by its full path, with the environment commands get;
// elsewhere ps, which ends with code 1 when none of them runs.
export function marked(pids: number[], marks: string[]): { ours: number[]; others: { pid: number; line: string }[] } {
  if (!pids.length) return { ours: [], others: [] };
  let lines: { pid: number; line: string }[];
  if (process.platform === "win32") {
    const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
    const list = `Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
    const shell = system32("WindowsPowerShell/v1.0/powershell.exe");
    const out = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", list], { encoding: "utf8", env: commandEnv(), windowsHide: true });
    const read = out.trim() ? ([JSON.parse(out)].flat() as { ProcessId: number; CommandLine: string | null }[]) : [];
    lines = read.map((p) => ({ pid: Number(p.ProcessId), line: p.CommandLine ?? "" }));
  } else {
    let out = "";
    try {
      out = execFileSync("ps", ["-o", "pid=,args=", "-p", pids.join(",")], { encoding: "utf8" });
    } catch {
      // none of them runs
    }
    lines = out.split("\n").flatMap((row) => {
      const m = /^\s*(\d+)\s+(.*)$/.exec(row);
      return m ? [{ pid: Number(m[1]), line: m[2]! }] : [];
    });
  }
  const running = lines.filter((p) => pids.includes(p.pid));
  const isOurs = (p: { line: string }) => marks.some((mark) => p.line.includes(mark));
  return { ours: running.filter(isOurs).map((p) => p.pid), others: running.filter((p) => !isOurs(p)) };
}

// Says, as a warning in the test output, each process a stand-in test's clean-up found running on a recorded id but
// not marked as one the file started, with its command line. It is never killed and never fails the file: the system
// may have given an ended process's id to another program (answers.md item 75).
export function warnUnmarked(others: { pid: number; line: string }[]): void {
  for (const p of others) {
    const what = "was running on a recorded id but is not marked as started here, so it was not killed";
    console.warn(`WARNING: ${p.pid} ${what}: ${p.line}`);
  }
}

// What a tachi child started by a test (tests/cli.test.ts's launch(), tests/skills/packed.test.ts's run) is not given of
// the test's own variables (the test-env fix before release 12b plan step 30): the user's Tachikoma settings, their
// provider keys and the providers' other variables, which the providers' libraries read on their own, and their AppData
// folders, which the tests name inside the pretend home instead. A case still gives any of them on purpose. Git Bash is
// still found, by git.exe's folder on PATH and Program Files (src/exec/env.ts, gitBash).
export const USERS = /^(tachi_|anthropic_|openai_|openrouter_|moonshot_|appdata$|localappdata$)/i;

export const ZERO = String.fromCharCode(0);
// The sandbox's test project (tests/sandbox): .gitignore files at two levels (one bringing back with "!"), CRLF and
// non-ASCII text, a binary file and a repository's HEAD.
export const TREE: Record<string, string> = {
  ".gitignore": "build/\n*.log\n!keep.log\n",
  "src/a.ts": "const a = 1;\nexport { a };\n",
  "src/b.ts": "line one\r\nmatch here\r\n",
  "src/core/c.ts": "match again\n",
  "src/.gitignore": "secret.ts\n",
  "src/secret.ts": "match hidden\n",
  "build/out.js": "match built\n",
  "x.log": "match log\n",
  "keep.log": "match kept\n",
  "notes/caf\u00e9.txt": "caf\u00e9 match\n",
  "bin.dat": `match${ZERO}binary\n`,
  ".git/HEAD": "ref: refs/heads/feature/x\n",
  ".git/config": "match in git\n",
};
