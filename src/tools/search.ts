import type { BigIntStats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import ignore from "ignore";
import { z } from "zod";
import { dataDir, settingsDir } from "../core/datadir.js";
import { errorText } from "../core/types.js";
import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import type { Match } from "../exec/workspace.js";
import { leaves, type Place, placesIn, programEnvironment, resolveIn, settingsName } from "./files.js";
import { defineTool, type ToolContext } from "./tool.js";

export type Rules = { base: string; rules: ReturnType<typeof ignore> }[];

const posix = (p: string) => p.split(path.sep).join("/");

// The .gitignore in `folder`, read with the `ignore` library, which skips a line that does not parse
// as git does. No git is run: a repository's own settings can make git run programs. One that is a
// link is not followed, as git does not (gitignore(5), git 2.41), and one with more than one name is
// checked as read_file checks a path, since it may be a hard link to a file in the data folder. `unread`, when given,
// is told of one that is there but cannot be looked up or read, or that the check refuses (release 11 plan, step 8,
// and its review, the user's choice); Glob and Grep give none. `places` as for resolveIn (release 12b plan, step 6).
export async function rulesIn(folder: string, unread?: (p: string) => void, places: readonly Place[] = []): Promise<Rules> {
  const file = path.join(folder, ".gitignore");
  const kind = await lstat(file, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") unread?.(file);
    return null;
  });
  if (!kind?.isFile()) return [];
  if (kind.nlink > 1n) {
    try {
      resolveIn(folder, file, { places });
    } catch {
      unread?.(file);
      return [];
    }
  }
  const text = await readFile(file, "utf8").catch(() => {
    unread?.(file);
    return null;
  });
  return text === null ? [] : [{ base: folder, rules: ignore().add(text) }];
}

// A folder's own rules come after its parents', so its "!" can bring back what theirs left out.
export function ignored(rules: Rules, abs: string, folder: boolean): boolean {
  let out = false;
  for (const r of rules) {
    const t = r.rules.test(posix(path.relative(r.base, abs)) + (folder ? "/" : ""));
    if (t.ignored) out = true;
    else if (t.unignored) out = false;
  }
  return out;
}

const same = (a: BigIntStats | null, b: BigIntStats | null) => a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
const id = (p: string) => stat(p, { bigint: true }).catch(() => null);

type Places = { given: readonly Place[]; real: string[] };
const NO_PLACES: Places = { given: [], real: [] };

// Every file under `folder`, as git would list them: no `.git`, nothing the .gitignore files leave
// out (a folder they leave out is not looked inside, since git cannot bring back what is in it), and
// Tachikoma's data folder and settings files skipped. No link or junction is followed, so the walk
// cannot loop or be led out of the folder. A folder that cannot be read is skipped, and `unread`, when
// given, told of it, as rulesIn tells it. `settings` is what the settings folder is; a folder is
// compared with it only when it holds a file with one of the settings files' names. `places`: the data folder's places
// the file tools may use (files.ts, Place), as given and by their real paths; the walk goes into the data folder only on
// the way to one, and takes rules and files there only inside one (release 12b plan, step 6). `toward`: the walk is in
// the data folder.
async function* walk(
  folder: string,
  rules: Rules,
  data: BigIntStats | null,
  settings: BigIntStats | null,
  signal?: AbortSignal,
  unread?: (p: string) => void,
  places: Places = NO_PLACES,
  toward = false,
): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const open = !toward || places.real.some((p) => !leaves(path.relative(p, folder)));
  const here = open ? [...rules, ...(await rulesIn(folder, unread, places.given))] : rules;
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => {
    unread?.(folder);
    return [];
  });
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const abs = path.join(folder, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (e.name === ".git" || ignored(here, abs, true)) continue;
      const inData = toward || same(await id(abs), data);
      // A place below it, or the place it is in.
      if (inData && !places.real.some((p) => !leaves(path.relative(abs, p)) || !leaves(path.relative(p, abs)))) continue;
      yield* walk(abs, here, data, settings, signal, unread, places, inData);
    } else if (open && e.isFile() && !ignored(here, abs, false) && !(settingsName(e.name) && same(await id(folder), settings))) yield abs;
  }
}

// The search tools' start, checked as read_file checks a path: refused in the data folder, and outside the project
// only once the user allows it. The Workspace's find and search take it after this (release 7 plan, Task 14).
async function allowed(start: string, ctx: ToolContext, verb: string): Promise<void> {
  const { outside, shown, readOnly } = await ctx.workspace.resolve(start);
  // A kept copy's folder, a place for reading only, with no question, as read_file reads it (release 12b plan, step 20's
  // review, F1).
  await ctx.gate.require({ kind: "read", outside: outside && !readOnly, summary: `${verb} ${shown}` }, ctx.signal);
}

// The files under `abs`, a folder or one file, once checked, with the project's .gitignore rules from the root down
// when it is inside the project: LocalWorkspace's walk (exec/local.ts). `unread` as for walk. `places` as for resolveIn:
// a folder on the way down that is in the data folder and in none of them gives no rules (release 12b plan, step 6).
export async function* filesIn(
  root: string,
  abs: string,
  outside: boolean,
  signal?: AbortSignal,
  unread?: (p: string) => void,
  places: readonly Place[] = [],
): AsyncGenerator<string> {
  const real = await realpath(abs);
  // Only the places that count (files.ts, placesIn): one that is the data folder or holds it opens nothing (step 6's review).
  const open: Places = { given: places, real: placesIn(places).map((p) => p.real) };
  const data = open.real.length ? await realpath(dataDir()).catch(() => undefined) : undefined;
  const shut = (folder: string) => data !== undefined && !leaves(path.relative(data, folder)) && !open.real.some((p) => !leaves(path.relative(p, folder)));
  // The rules of each folder above the start, from the project root down; the walk reads the start's own.
  const rules: Rules = [];
  if (!outside) {
    let folder = await realpath(root);
    for (const part of path.relative(folder, real).split(path.sep).filter(Boolean)) {
      if (!shut(folder)) rules.push(...(await rulesIn(folder, unread, places)));
      folder = path.join(folder, part);
    }
  }
  if ((await stat(real)).isFile()) {
    if (!ignored(rules, real, false)) yield real;
    return;
  }
  yield* walk(real, rules, await id(dataDir()), await id(settingsDir()), signal, unread, open);
}

// Lines up to the size every tool's output is cut at, leaving room for the note of how many more;
// `beyond` counts more that were never collected.
function capped(lines: string[], noun: string, beyond = 0): string {
  const note = (n: number) => `(${n} more ${noun} not shown)`;
  const room = MAX_TOOL_OUTPUT - note(lines.length + beyond).length - 1;
  let size = 0;
  let n = 0;
  while (n < lines.length && size + lines[n]!.length + 1 <= room) size += lines[n++]!.length + 1;
  return n === lines.length && !beyond ? lines.join("\n") : [...lines.slice(0, n), note(lines.length - n + beyond)].join("\n");
}

// Paths inside the project are shown relative to it, with forward slashes, as the model gives them to
// read_file; others in full. The window names an edit's or a write's file so too (describe.ts, fileShown; TUI design
// pass, Task 8), by `paths`' rules, as the sandbox's folder is a Linux path on any host.
export const shownPath = (base: string, real: string, paths: path.PlatformPath = path) => {
  const rel = paths.relative(base, real);
  return rel === ".." || rel.startsWith(`..${paths.sep}`) || paths.isAbsolute(rel) ? real : rel.split(paths.sep).join("/");
};

// The files `walked` gives whose path matches `pattern`, as shown, sorted: LocalWorkspace's find.
export async function findIn(root: string, walked: AsyncIterable<string>, pattern: string): Promise<string[]> {
  const glob = pattern.replaceAll("\\", "/"); // the model may write Windows paths
  const base = await realpath(root);
  const found: string[] = [];
  for await (const f of walked) {
    const rel = shownPath(base, f);
    if (path.posix.matchesGlob(rel, glob)) found.push(rel);
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const findFilesTool = defineTool(
  "find_files",
  "Find files by path, with a pattern such as src/**/*.ts (** for any depth of folders, * for any part of a name). Paths are relative to the project root. As in a shell, a name starting with a dot matches only a pattern that names the dot, such as .github/**. Skips .git and what the .gitignore files list. Sorted by path.",
  z.object({ pattern: z.string().min(1) }),
  async ({ pattern }, ctx) => {
    await allowed(".", ctx, "list");
    const found = await ctx.workspace.find(".", pattern, ctx.signal);
    if (!found.length) return `No files match ${pattern}`;
    return capped(found, "files");
  },
);

// git's test for a binary file: a zero byte in the first 8,000 (`buffer_is_binary`, xdiff-interface.c).
export const BINARY_TEST_BYTES = 8000;
// A matching line is cut at 1,000 characters, so one minified line cannot fill the output. Measured
// 2026-10-26: 0.13% of the lines in this project's installed packages and 0.015% of Python's library
// are longer, most of them source maps; this project's own longest is 404.
export const LINE_CUT = 1000;

// The search itself, in a worker thread: a regular expression can take practically forever on some
// text, and only a thread can be stopped in the middle of one. Plain JavaScript, so it works the same
// from the built files and in the tests; it takes Node's modules with process.getBuiltinModule, which
// works whether Node runs it as a script or as a module. It collects lines, each cut at `lineCut`
// characters, up to the output cap as search_files shows them, and counts the rest.
const GREP = String.raw`
const { parentPort, workerData } = process.getBuiltinModule("node:worker_threads");
const { readFileSync } = process.getBuiltinModule("node:fs");
const { pattern, files, cap, binaryBytes, lineCut } = workerData;
const regex = new RegExp(pattern);
const matches = [];
let size = 0;
let beyond = 0;
for (const f of files) {
  let buf;
  try {
    buf = readFileSync(f.abs);
  } catch {
    continue;
  }
  if (buf.subarray(0, binaryBytes).includes(0)) continue;
  buf.toString("utf8").split(/\r?\n/).forEach((text, i) => {
    if (!regex.test(text)) return;
    const shown = text.length > lineCut ? text.slice(0, lineCut) + " [cut: " + (text.length - lineCut) + " more characters]" : text;
    const line = f.shown + ":" + (i + 1) + ": " + shown;
    if (!beyond && size + line.length + 1 <= cap) {
      matches.push({ file: f.shown, line: i + 1, text: shown });
      size += line.length + 1;
    } else beyond++;
  });
}
parentPort.postMessage({ matches, beyond });
`;

function grep(pattern: string, files: { abs: string; shown: string }[], signal?: AbortSignal): Promise<{ matches: Match[]; beyond: number }> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(GREP, { eval: true, workerData: { pattern, files, cap: MAX_TOOL_OUTPUT, binaryBytes: BINARY_TEST_BYTES, lineCut: LINE_CUT } });
    const stop = () => {
      void worker.terminate();
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
    worker.once("message", (found) => {
      signal?.removeEventListener("abort", stop);
      resolve(found);
    });
    worker.once("error", (err) => {
      signal?.removeEventListener("abort", stop);
      reject(err);
    });
  });
}

// The lines matching `pattern` in the files `walked` gives, narrowed by `glob`: LocalWorkspace's search. `places` as for
// resolveIn (release 12b plan, step 6).
export async function searchIn(
  root: string,
  walked: AsyncIterable<string>,
  pattern: string,
  glob: string | undefined,
  signal?: AbortSignal,
  places: readonly Place[] = [],
): Promise<{ matches: Match[]; beyond: number }> {
  const name = glob?.replaceAll("\\", "/");
  const base = await realpath(root);
  const found: { abs: string; shown: string }[] = [];
  for await (const f of walked) {
    const shown = shownPath(base, f);
    if (name && !path.posix.matchesGlob(name.includes("/") ? shown : path.basename(f), name)) continue;
    if (programEnvironment(f)) continue;
    // A hard link can be another name for a file in the data folder, which the walk, going by folders,
    // cannot see. So a file with more than one name is checked as read_file checks a path. Only those:
    // the check took about 1.5 ms a file on Windows (measured 2026-10-26).
    if (((await id(f))?.nlink ?? 0n) > 1n) {
      try {
        resolveIn(root, f, { places });
      } catch {
        continue;
      }
    }
    found.push({ abs: f, shown });
  }
  return grep(pattern, found, signal);
}

export const searchFilesTool = defineTool(
  "search_files",
  "Search file contents with a regular expression (JavaScript syntax), giving path:line: text for each matching line. path narrows the search to a folder or one file (the project by default); glob narrows it by name, as in *.ts, or by path when it has a slash. Skips binary files, .git and what the .gitignore files list.",
  z.object({ pattern: z.string().min(1), path: z.string().optional(), glob: z.string().optional() }),
  async ({ pattern, path: start = ".", glob }, ctx) => {
    try {
      new RegExp(pattern);
    } catch (err) {
      // The models' commonest slip in the live run: a flag inside the pattern, as other engines allow.
      const flag = /^\(\?[a-z]+\)/i.exec(pattern);
      const hint = flag ? `. JavaScript has no flags inside a pattern, such as ${flag[0]}; search_files matches case exactly, so give both cases where it matters, as in [Mm]ax` : "";
      throw new Error(`${pattern} is not a regular expression: ${errorText(err)}${hint}`);
    }
    await allowed(start, ctx, "search");
    const { matches, beyond } = await ctx.workspace.search(start, pattern, glob, ctx.signal);
    if (!matches.length) return `No lines match ${pattern}`;
    return capped(matches.map((m) => `${m.file}:${m.line}: ${m.text}`), "matching lines", beyond);
  },
);
