import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { errorText } from "../core/types.js";
import { programEnvironment, resolveIn } from "../tools/files.js";
import { filesIn, shownPath } from "../tools/search.js";

// Which files a build or refresh may read (release 11 plan, step 8; the design, "Which files"): what the Glob tool's
// lister gives, passed through the checks Grep makes before it reads a file, less the data kinds.

// Data files, left out by kind whatever their size, in any letter case (the design, "Which files": measurement 5 found
// no size that separates data from code; the user's choice).
const DATA_KIND = /\.(csv|tsv|json|jsonl|log|txt|lock)$/i;
const dataKind = (name: string) => DATA_KIND.test(name) || name.toLowerCase() === "pnpm-lock.yaml";

// A list, which may be empty; a root that may not be read, with the reason (2b item 24); or the folders and .gitignore
// files that could not be read (Q13 (i) (a)), a .gitignore the path check refuses among them (step 8's review), in
// which case nothing is listed; or "stopped" when `signal` fired during the listing, which is never a list.
export type Listed =
  | { is: "files"; files: { abs: string; shown: string }[] }
  | { is: "refused"; reason: string }
  | { is: "unread"; paths: string[] }
  | { is: "stopped" };

// `walk` and `check` are filesIn and resolveIn, given by a test to reach what cannot be made on this system. `signal`
// is the refresh's stop (Ctrl-C or a close: Codex review, point 4): the walk checks it at each folder, and this loop at
// each file.
export async function indexable(
  root: string,
  walk: typeof filesIn = filesIn,
  check: (root: string, p: string) => { shown: string; real?: string } = resolveIn,
  signal?: AbortSignal,
): Promise<Listed> {
  // filesIn takes its start as checked (Grep checks it first, in allowed()), so the root is checked here as read_file
  // checks a path. One whose real place cannot be told is refused too, never taken as an empty project (2b item 24).
  try {
    const { shown, real } = check(root, root);
    if (real === undefined) return { is: "refused", reason: shown };
  } catch (err) {
    return { is: "refused", reason: errorText(err) };
  }
  const unread: string[] = [];
  const files: { abs: string; shown: string }[] = [];
  let base: string;
  let walked: AsyncIterator<string>;
  let next: IteratorResult<string>;
  // A failure before the first file (filesIn finds the root's real place itself) refuses the root too.
  try {
    base = await realpath(root);
    walked = walk(root, root, false, signal, (p) => unread.push(p))[Symbol.asyncIterator]();
    next = await walked.next();
  } catch (err) {
    if (signal?.aborted) return { is: "stopped" };
    return { is: "refused", reason: errorText(err) };
  }
  try {
    for (; !next.done && !signal?.aborted; next = await walked.next()) {
      const f = next.value;
      if (unread.length || programEnvironment(f) || dataKind(path.basename(f))) continue;
      // Grep's check of a file with more than one name, which may be a hard link to a protected file (searchIn).
      if (((await stat(f, { bigint: true }).catch(() => null))?.nlink ?? 0n) > 1n) {
        try {
          check(root, f);
        } catch {
          continue;
        }
      }
      files.push({ abs: f, shown: shownPath(base, f) });
    }
  } catch (err) {
    if (!signal?.aborted) throw err; // the walk's own stop, at a folder, once the signal has fired
  }
  if (signal?.aborted) return { is: "stopped" };
  return unread.length ? { is: "unread", paths: unread } : { is: "files", files };
}
