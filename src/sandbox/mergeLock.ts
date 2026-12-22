// One writer into a folder at a time (release 12b plan, step 14; A6). The lock is a file in the data folder,
// merge-locks/<hash>.lock, the hash taken from the folder's real path as the sessions folder takes a project's
// (datadir.ts, projectFile), so two processes, and two spellings of one folder (letter case, a short name), agree; never a
// file inside the folder itself. It is taken with withLock (auth/lock.ts), which holds it until the work handed to it
// returns. A merge's check and write, each write_file and edit_file call's last part, Restore code's putting back and copy
// mode's review's apply each run inside the lock of the folder they write. No question is ever asked inside it.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { withLock, withLockOnce } from "../auth/lock.js";
import { dataDir, projectFile } from "../core/datadir.js";
import { mergeUnderWay } from "../core/writerText.js";

export const MERGE_LOCKS = "merge-locks";

// The lock file of `folder`, in the data folder `data`.
export function mergeLockFile(folder: string, data: string = dataDir()): string {
  const named = projectFile(MERGE_LOCKS, folder, data);
  return path.join(path.dirname(named), `${path.basename(named, ".jsonl")}.lock`);
}

// `fn` run inside `folder`'s lock, which is let go when it returns or throws. `say` is told W78 once, when another
// process holds the lock and this one waits; `signal` ends the wait (withLock). `data`: a test's data folder. Async, so a
// lock folder that cannot be made is a rejection the caller's catch sees, never a throw (step 14's review). `once`: a lock
// that is held is not waited for, LockHeld (auth/lock.ts).
export async function inMergeLock<T>(
  folder: string,
  fn: () => Promise<T>,
  o: { data?: string; say?: (line: string) => void; signal?: AbortSignal; once?: boolean } = {},
): Promise<T> {
  const file = mergeLockFile(folder, o.data);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (o.once) {
    o.signal?.throwIfAborted();
    return withLockOnce(file, fn);
  }
  return withLock(file, fn, () => o.say?.(mergeUnderWay(folder)), o.signal);
}
