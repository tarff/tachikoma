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
// deleted, after the last check. local.ts says what each answers; the box's give the same.
export interface Workspace {
  root: string;
  resolve(p: string, opts?: { trusted?: boolean }): Promise<{ abs: string; outside: boolean; shown: string; real?: string; linked?: boolean }>;
  readText(abs: string): Promise<string>;
  writeText(abs: string, content: string): Promise<void>;
  find(start: string, pattern: string, signal?: AbortSignal): Promise<string[]>;
  search(start: string, pattern: string, glob: string | undefined, signal?: AbortSignal): Promise<{ matches: Match[]; beyond: number }>;
  branch(): Promise<string | null>;
  look(abs: string): Promise<Looked>;
  copyOut(abs: string, to: string, expect?: { folder: string; file: string }): Promise<Seen | Skipped>;
  swapIn(
    abs: string,
    bytes: { from: string; sha256: string; mode: number } | undefined,
    expect: { folder?: string; file?: { id: string; sha256: string } },
  ): Promise<{ kind: "done" } | Skipped>;
}
