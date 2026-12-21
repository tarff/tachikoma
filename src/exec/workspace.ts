// The project's files, for the file tools, search and the branch (release 7 design, "Nothing on the host opens a path in
// the box's folder while the box runs"; plan, Tasks 13 and 14). The @ menu and pasted paths stay on the host (choices 98
// and 99). LocalWorkspace (local.ts) is today's code on the host; BoxWorkspace (sandbox/boxWorkspace.ts) does each in
// the box, through the helper.

import type { Looked, Seen, Skipped } from "./local.js";

// A matching line, its text cut as search_files cuts it.
export interface Match { file: string; line: number; text: string }

// `root` is "/work" in the box (choice 19). `real` is resolveIn's: unknown where a link leads nowhere or the place cannot
// be told. `linked`, the box's alone, says whether the file there has another name (a hard link), as its `real` is a
// /work path the host cannot look at (Task 16); on the host the write tools look at `real` themselves. `search` gives the
// lines up to search_files' output cap and counts the rest in `beyond`.
// `look`, `copyOut` and `swapIn` are the exact-byte jobs for file copies and Restore code (release 9 plan, steps 9 and
// 10): what is at a path, following no link; a file copied out to a new host file; bytes swapped in, or the file
// deleted, after the last check. local.ts says what each answers; the box's give the same. A swap tells `flight` what
// it may leave behind, for Restore code's record of it, and `unstage` removes what such a record holds, through the
// place's own workspace (release 9 plan, step 13; step 10's proposal (a), the user's choice).
export interface Workspace {
  root: string;
  // True once the box is known to have stopped, for Restore code's answer in live mode; the host's has none (release 9
  // plan, step 14, the user's choice).
  readonly stopped?: boolean;
  resolve(p: string, opts?: { trusted?: boolean }): Promise<{ abs: string; outside: boolean; shown: string; real?: string; linked?: boolean; readOnly?: boolean }>;
  readText(abs: string): Promise<string>;
  writeText(abs: string, content: string): Promise<void>;
  find(start: string, pattern: string, signal?: AbortSignal): Promise<string[]>;
  search(start: string, pattern: string, glob: string | undefined, signal?: AbortSignal): Promise<{ matches: Match[]; beyond: number }>;
  branch(): Promise<string | null>;
  // `signal`: a stop, which the box's takes (release 12b plan, step 25b); the host's runs to its end.
  look(abs: string, signal?: AbortSignal): Promise<Looked>;
  // `signal`: a stop, which the box's jobs take (step 10); the host's run each to its end.
  copyOut(abs: string, to: string, expect?: { folder: string; file: string }, signal?: AbortSignal): Promise<Seen | Skipped>;
  // Release 12b plan, step 13: `bytes.exec`, the executable bit the new file must have, set over the replaced file's
  // mode (left out: that mode is kept, as before); `expect.file.exec`, the bit the target must still have, checked on a
  // system that has the bit (left out: not checked, as before). `named` and `read` are the box's alone, as `signal` is:
  // the points a merge writes its log's rows at, once the new file is named and the folders made (no byte sent yet),
  // and once the new file's fingerprint is read back (nothing moved yet). A delete is given both, with no new file.
  // `known`, the box's alone too, is told each change in what is known of the new file after `named`, where it is
  // "unsent" (the fast-merge plan, step 2b).
  swapIn(
    abs: string,
    bytes: { from: string; sha256: string; mode: number; exec?: boolean } | undefined,
    expect: { folder?: string; file?: { id: string; sha256: string; exec?: boolean } },
    opts?: {
      flight?: Flight;
      signal?: AbortSignal;
      named?: (staged: string | undefined, made: Made[]) => void | Promise<void>;
      read?: (staged: Staged | undefined) => void | Promise<void>;
      known?: (what: Known) => void;
    },
  ): Promise<{ kind: "done" } | Skipped | Unknown>;
  // `signal`: the box's takes it, as copyOut's (release 9 plan, step 15's re-check).
  unstage(left: Left, signal?: AbortSignal): Promise<void>;
  // Every entry under the root, following no link (release 12b plan, step 8; design, "No host access to a running box's
  // folder"), for a writer's copy taken from a folder a box runs over. `signal`: a stop.
  tree(signal?: AbortSignal): Promise<TreeEntry[]>;
  // The box's alone (release 12b plan, step 25b), for a writer's copy taken through it: `takeMany` takes the files at
  // `abs` out in one call, each into the new host file at the same place in `to`, giving each its identity and the
  // SHA-256 of its bytes, or "skipped" (a link or something else on its way or at its name, or the path found gone
  // before its bytes started); `lookMany` gives each path what `look` gives it, or the error its look failed with. A
  // workspace without either is copied from file by file.
  // `expect`, per path when given (the fast-merge plan, step 4): the parent folder's and the file's identity a file
  // must still have to be taken, as copyOut's.
  takeMany?(abs: string[], to: string[], signal?: AbortSignal, expect?: ({ folder: string; file: string } | undefined)[]): Promise<Taken[]>;
  lookMany?(abs: string[], signal?: AbortSignal): Promise<(Looked | LookFailed)[]>;
  // The box's alone (the fast-merge plan, step 4), for a merge's write: `swapMany` runs a list through the swap, each
  // file's start, bytes, check and finish as `swapIn`'s, its points per file (ManyPoints), removing nothing itself;
  // `unmakeMany` removes, per file, the folders from its own up to the topmost one found missing, each only while a
  // real, empty folder, for a batched start whose answer was lost. A workspace without them is written file by file.
  swapMany?(files: ManyFile[], points: ManyPoints): Promise<ManyOutcome>;
  unmakeMany?(files: { path: string; missing: string }[]): Promise<void>;
}

// The fast-merge plan, step 4: one file of a batched swap, as swapIn takes it.
export type ManyFile = {
  abs: string;
  bytes?: { from: string; sha256: string; mode: number; exec?: boolean };
  expect: { folder?: string; file?: { id: string; sha256: string; exec?: boolean } };
};
// The caller's points in a batched swap, by each file's position in the list: `named`, once, with every started file's
// new file (none for a delete) and the folders its start made, before any byte is sent, also when the start stopped at
// a later file; `known`, each change in what is known of a file's new file (ManyKnown; nothing told is "unsent"), each
// box's answer from the bytes stream awaited before the next file's bytes are sent (release 12d plan, step 7); `read`,
// immediately before that file's "go", its new file's fingerprint as read back (none for a delete); `moved`, once the
// box has answered that file done. A point that fails ends the batch, its program ended first, with that failure.
// `unknown` (the fast-merge plan, answer 18), only once the finish's program is known ended with a file's answer lost:
// whether that file moved, by the caller's own look; if so, it is told `moved` and one more finish call writes the
// files after it, else the batch ends with that file not known.
export interface ManyPoints {
  named?: (started: { staged?: string; made: Made[] }[]) => void | Promise<void>;
  known?: (position: number, what: ManyKnown) => void | Promise<void>;
  read?: (position: number, staged: Staged | undefined) => void | Promise<void>;
  moved?: (position: number) => void | Promise<void>;
  unknown?: (position: number, error: string) => Promise<boolean>;
}
// How a batched swap ended: every file done; skipped at a position, with why; failed, at a position when one file's
// own failure ended it; its start's answer lost, nothing named; or a file sent its "go" with no answer, so whether it
// moved is not known, the files before it done and those after it untouched. The last two only once the call's program
// is known to have ended.
export type ManyOutcome =
  | { kind: "done" }
  | { kind: "skipped"; position: number; why: Skipped["why"]; at?: string }
  | { kind: "failed"; position?: number; error: string }
  | { kind: "startLost"; error: string }
  | { kind: "unknown"; position: number; error: string };

// What the batched take gives for one file, and a path whose look failed in the batched look (release 12b plan, step
// 25b).
export type Taken = { kind: "file"; file: string; sha256: string } | { kind: "skipped" };
export type LookFailed = { kind: "error"; error: string; code?: string };

// One entry a tree walk gives (release 12b plan, step 8): its path, from the root as given (/work in the box); its
// kind; a file's size and the owner's executable bit, as lstat gives them; a link's target as written, never followed.
// A link listed with no target (on Windows, a reparse point that is none) is what lstat says it is; one lstat cannot
// read either is "other", as the snapshot reads both (snapshot.ts, unreadable). Each folder's entries come by name, each
// folder's own just after it. `.git` and ignored folders are listed like any other: what is left out is the caller's
// to say.
export type TreeEntry =
  | { path: string; kind: "folder" | "other" }
  | { path: string; kind: "file"; size: number; exec: boolean }
  | { path: string; kind: "link"; target: string };

// A swap whose last step was sent but whose answer was lost, so whether it was done cannot be known: the box's, when
// its finish gives no answer of its own (release 9 plan, step 13's review, round 2); `error` is why it gave none.
export type Unknown = { kind: "unknown"; error: string };
// A folder a swap's walk made, and its identity.
export type Made = { folder: string; id: string };
// A swap's new file as read back once its bits are set and before it is moved in (release 12b plan, step 13): its
// identity, the SHA-256 of its bytes and its permission bits.
export type Staged = { file: string; sha256: string; mode: number };
// What a box's swap knows of its new file, for whoever may remove it later (the fast-merge plan, step 2b, its section
// 3.2's table): no byte sent, or the name found taken, so nothing of the swap's is there; the raw program's file, by the
// identity its answer gave, still that after a skip, as a skip's removal is not proof the file is gone; or sent with no
// usable answer, so a plain file at the name may be the swap's.
export type Known = { kind: "unsent" } | { kind: "taken" } | { kind: "file"; file: string } | { kind: "lost" };
// What a batched swap tells of a file's new file (release 12d plan, step 7): Known, with the box's answer from the bytes
// stream. Sent, its answer not yet come ("lost"); taken; made, by its identity, with the hash of the bytes written, and
// `failed` when that hash is not the planned one; failed after it was made (a write, flush or close), by its identity
// when the box gave one, else still "lost", as nothing tells which file is there. Each is a Known as it stands.
export type ManyKnown =
  | { kind: "lost"; failed?: true }
  | { kind: "taken" }
  | { kind: "file"; file: string; sha256: string; failed?: true }
  | { kind: "file"; file: string; failed: true };
// A swap in flight, told what it may leave if it is cut off before its own clean-up runs (Docker stopping, or the
// process killed): `started` once it is about to leave something, the new file it names (none for a delete) and the
// folders it made; `wrote` once the new file is written, with its identity; `ended` once nothing it made is left but
// what it meant to leave. Only after `started` do the others come.
export interface Flight {
  started(staged: string | undefined, made: Made[]): void;
  wrote(file: string): void;
  ended(): void;
}
// What a record of a swap in flight holds, for its clean-up: the new file (with its identity, once written) and the
// folders made. `unstage` removes the new file only when its name is a restore leftover's, its folder lists it by that
// exact name, no link is on the way, and it is the file recorded when an identity is; then the folders, by step 9's
// rule (newest first, each only while still the one made and empty). Nothing else is touched.
export type Left = { staged?: string; file?: string; made: Made[] };
