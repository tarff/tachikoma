import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writePrivate } from "../auth/private.js";
import { dataDir } from "../core/datadir.js";
import { tryLock } from "../memory/oslock.js";
import { ENCODER, indexFolder, lockFolder } from "./paths.js";

// The saved answers to the question whether to build (release 11 plan, step 12): one small private file per encoder
// that was ever asked about, in the project's index folder (2b item 1), so two windows saving answers for different
// encoders never overwrite each other and an older Tachikoma finds its own. The encoder is the model, its revision and
// the splitting rules, not the precision, so a move to float32 never asks again (2b item 2). No file is ever read,
// changed and written back: a save writes the whole file. Saves and clears take the project's "answers" lock for the
// moment they write, which removing a leftover index takes too (2b item 36), so a save never makes a folder again that
// is being removed.

export type Encoder = typeof ENCODER;
export type Answer = "yes" | "no";

// A refused try for the lock is tried again every 500 ms, the figure already in the code (src/memory/hub.ts:44; plan
// 2b item 5).
const LOCK_RETRY = 500;
// The file holding the project's real path, which search's Python writes too (search/code_search.py, PROJECT), so an
// index folder holding only an answer can still be found as a leftover (2b item 36).
const PROJECT = "project";

const key = (e: Encoder) => createHash("sha256").update(JSON.stringify([e.model, e.revision, e.rules])).digest("hex");

// An encoder's answer file in an index folder, named by the hash of the encoder, since a model's name holds a "/".
export const answerFile = (index: string, encoder: Encoder) => path.join(index, `answer-${key(encoder)}.json`);

// The project's real path, as projectFile (src/core/datadir.ts) names the index folder by it.
function realPath(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

// The saved answer for the encoder, or null. A file that cannot be read or parsed, or that records another encoder, is
// no answer.
export function answerFor(root: string, encoder: Encoder = ENCODER, data = dataDir()): Answer | null {
  try {
    const saved = JSON.parse(readFileSync(answerFile(indexFolder(root, data), encoder), "utf8"));
    const used = saved?.encoder;
    const same = used?.model === encoder.model && used?.revision === encoder.revision && used?.rules === encoder.rules;
    return same && (saved.answer === "yes" || saved.answer === "no") ? saved.answer : null;
  } catch {
    return null;
  }
}

// Under the project's answers lock, tried again every LOCK_RETRY while another holds it. False, with nothing done,
// when the signal fires during a wait.
async function underLock(root: string, data: string, act: () => void, signal?: AbortSignal): Promise<boolean> {
  const folder = lockFolder(root, data);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (;;) {
    const lock = tryLock(folder, "answers");
    if (lock) {
      try {
        act();
        return true;
      } finally {
        lock.release();
      }
    }
    try {
      await sleep(LOCK_RETRY, undefined, { signal });
    } catch {
      return false;
    }
  }
}

// Saves the answer for the encoder; with the first answer for the project, the file holding its real path too.
export function saveAnswer(
  root: string,
  answer: Answer,
  encoder: Encoder = ENCODER,
  data = dataDir(),
  signal?: AbortSignal,
): Promise<boolean> {
  return underLock(root, data, () => {
    const index = indexFolder(root, data);
    if (!existsSync(path.join(index, PROJECT))) writePrivate(path.join(index, PROJECT), realPath(root));
    const { model, revision, rules } = encoder;
    writePrivate(answerFile(index, encoder), JSON.stringify({ encoder: { model, revision, rules }, answer }));
  }, signal);
}

export function clearAnswer(root: string, encoder: Encoder = ENCODER, data = dataDir(), signal?: AbortSignal) {
  return underLock(root, data, () => rmSync(answerFile(indexFolder(root, data), encoder), { force: true }), signal);
}
