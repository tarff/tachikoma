// The store of file copies for the window's lead session (release 9 plan, step 11; design, "How files are kept and put
// back"). It is told the session's own folder at each call, as the window switches sessions, so nothing is remembered
// across a switch; its place (the real folder, the box's live mode, or which copy) is the launch's, so it is given
// once. The copies and their list are in the folder's `checkpoints`; the marker file saying copies are incomplete up to
// a prompt sits beside it (Q20 (a)), as that folder may be what is broken. Copies are taken through the session's
// workspace, so the box's files are never opened on the host (release 7 design).

import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { LocalWorkspace, type Skipped } from "../exec/local.js";
import type { Workspace } from "../exec/workspace.js";
import { REWIND_WORDS } from "./rewindWords.js";
import { CHECKPOINTS, INCOMPLETE } from "./sessions.js";
import type { Cause, Read } from "./transcript.js";
import { errorText } from "./types.js";

// Claude Code's figure: copies are kept for a session's 100 most recent prompts (release 9 design, "Where").
const KEPT = 100;

// The list of copies, an append-only file in the checkpoints folder; each copy there is named by a random id instead.
export const LIST = "list.jsonl";
const COPY_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A file's first change under a prompt holds its copy, or notes that it did not exist, or that its copy failed.
type Copy = { name: string; sha256: string; mode: number } | "absent" | "failed";
// The rows, each about one file (`path`, its key: its real place, before) in one place: a change announced before the
// write (`abs`: the path the file tool gave), its fingerprint after it, a write that never began (which takes the
// announcement back), and a restore's result (`sha256` null: no file is there). A merge's "after" (release 12b plan,
// step 22) also holds the file's executable bit (`exec`), or `sha256` null for a file it deleted; the lead's own never
// does, and rows written before 12b hold neither.
type Row =
  | { t: "about"; id: string; n: number; place: string; path: string; abs: string; copy?: Copy }
  | { t: "ended"; id: string; place: string; path: string; sha256: string | null; exec?: boolean }
  | { t: "never"; id: string; place: string; path: string }
  | { t: "restored"; place: string; path: string; sha256: string | null };
type About = Extract<Row, { t: "about" }>;

// How a write announced ended, for its row (Checkpoints.endedMany; session.ts, Recording): the fingerprint written, with
// a merge's executable bit or `sha256` null for a file it deleted; "never", a write that never began; "threw", no row.
export type Ending = { sha256: string | null; exec?: boolean } | "threw" | "never";

// One announced change, for its ended or never row; `copy`: the copy it took, by name.
export interface Change {
  id: string;
  path: string;
  copy?: string;
}

// One announced change with the session's folder and the store's place it was announced in: all a never row needs, so a
// later launch's undo of a merge a crash cut off can take it back with no store of its own (release 12b plan, step 31;
// answers 110 and 111; mergeLog.ts, LogRecord).
export interface Recorded extends Change {
  folder: string;
  place: string;
}

// The announcement of `r` taken back, as Checkpoints.never takes it back: its never row, then the copy it took deleted
// by its exact name once the row says so. Answers the error, or null.
export function takeBack(r: Recorded): string | null {
  const dir = path.join(r.folder, CHECKPOINTS);
  const failed = append(dir, { t: "never", id: r.id, place: r.place, path: r.path });
  if (failed === null) drop(dir, r.copy);
  return failed;
}

// A launch's take-back of `r` (writerCopy.ts, takeBackRecords): nothing when the list already holds its never row, as a
// never row written again after a later change of the file would set the file's last-known state back to before the
// merge; nothing either when the list cannot be read, which leaves the record not known, as Restore code asks about. Else
// as takeBack. Answers the error, or null (answer 113).
export function takeBackOnce(r: Recorded): string | null {
  const { rows, unread } = rowsOf(path.join(r.folder, CHECKPOINTS));
  if (unread !== undefined) return unread;
  return rows.some((row) => row.t === "never" && row.id === r.id) ? null : takeBack(r);
}

// `failed`: the first change's copy could not be kept (the system's error, or why the workspace refused it);
// `unwritten`: the row could not be written, which the session records elsewhere (Q12 (a), Q20 (a)).
export interface Announced {
  change: Change;
  failed?: { error: string } | Skipped;
  unwritten?: string;
}

// The fingerprint the lead, or a restore, last left on a file: none known after a change announced with no row after it
// (assumption 16), "absent" after a restore deleted it. A merge's leaves the executable bit too (`exec`), or "absent"
// for a file it deleted (release 12b plan, step 22).
export type Last = { sha256: string; exec?: boolean } | "absent" | "unknown";

// A file changed from a prompt on, and what to put back: the copy from the lowest-numbered prompt at or above it (as
// swapIn takes it), "delete" (the lead made it), or "cannot" (that copy failed; no later one stands in for it). `exec`,
// the copy's executable bit, which the swap sets, only when a merge changed the file from the prompt on, as a merge can
// change the bit and the lead's own edits never do (release 12b plan, step 22).
export interface PutBack {
  path: string;
  put: { from: string; sha256: string; mode: number; exec?: boolean } | "delete" | "cannot";
  last: Last;
}

// Why code cannot be restored to a prompt here: older than the 100 most recent; some prompt from it on was typed in
// another place (`places`, in file order), or with no copies taken; or a copies-incomplete marker after it (`branch`
// only when every such marker is a branch's line: step 8's review, the user's choice), or a list of copies that cannot
// be read. `reason`: why the list could not be written, or read, from the latest such marker that is not a branch's
// (step 11's review, the user's choice); none when that marker holds none. `cause`: "unsaved" when that marker was
// written because the conversation could not be saved, which has its own line (step 12's review, the user's choice);
// "damaged" when the marker file that applies is not whole, with no reason (rounds 3 and 4); none when the list of
// copies is the cause.
export type Refusal =
  | { why: "old" }
  | { why: "place"; places: string[] }
  | { why: "gaps" }
  | { why: "incomplete"; branch: boolean; reason?: string; cause?: "unsaved" | "damaged" };

// The list as it stood when it was read, judged against the conversation file's prompts and marker lines.
export interface Kept {
  refused(n: number): Refusal | undefined;
  count(n: number): number;
  list(n: number): PutBack[];
}

export class Checkpoints {
  constructor(
    private readonly workspace: Workspace,
    readonly place: string,
  ) {}

  // Before the lead writes `given` under prompt `n`: a row saying so. The file's first change under the prompt also
  // takes its copy, first removing the copies of prompts no longer among the 100 most recent, by exact name. A copy no
  // row names is removed again. Never throws: a failed copy or row is said in the answer, and the edit goes ahead. The
  // path is kept as the file tool gave it; only a host path is tidied, as the box's are not the host's (on Windows
  // path.resolve makes /work/a.txt C:\work\a.txt: step 11's review).
  //
  // Each file is keyed by its real place as the workspace finds it, each part named as its folder lists it, so a file
  // reached by two spellings (another letter case, a short name) is one file with one first copy under a prompt (step
  // 11's review, round 2, the user's choice). A spelling seen already under the prompt names its key at once; any other
  // is keyed by what the copy found, or, when the copy found no file, by a look; failing both, by the path given.
  async before(folder: string, n: number, given: string): Promise<Announced> {
    const abs = this.workspace instanceof LocalWorkspace ? path.resolve(given) : given;
    const dir = path.join(folder, CHECKPOINTS);
    const { rows } = rowsOf(dir);
    const id = randomUUID();
    const firsts = counted(rows).filter((r) => r.copy !== undefined && r.n === n && r.place === this.place);
    let file = firsts.find((r) => r.abs === abs || r.path === abs)?.path;
    let copy: Copy | undefined;
    let name: string | undefined;
    let failed: Announced["failed"];
    if (file === undefined) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        prune(dir, rows, n);
        name = randomUUID();
        const seen = await this.workspace.copyOut(abs, path.join(dir, name));
        if (seen.kind === "file") {
          file = seen.real;
          copy = { name, sha256: seen.sha256, mode: seen.mode };
        } else {
          name = undefined;
          if (seen.kind === "absent") file = seen.real;
          copy = seen.kind === "absent" ? "absent" : "failed";
          if (seen.kind === "skipped") failed = seen;
        }
      } catch (err) {
        name = undefined;
        copy = "failed";
        failed = { error: errorText(err) };
      }
      file ??= await this.workspace.look(abs).then(
        (l) => (l.kind === "file" || l.kind === "absent" ? l.real : abs),
        () => abs,
      );
      // Another spelling of a file already changed under this prompt: not its first change.
      if (firsts.some((r) => r.path === file)) {
        drop(dir, name);
        [name, copy, failed] = [undefined, undefined, undefined];
      }
    }
    const unwritten = append(dir, { t: "about", id, n, place: this.place, path: file, abs, ...(copy !== undefined && { copy }) });
    if (unwritten !== null) {
      drop(dir, name);
      return { change: { id, path: file }, unwritten, ...(failed && { failed }) };
    }
    return { change: { id, path: file, ...(name !== undefined && { copy: name }) }, ...(failed && { failed }) };
  }

  // The fast-merge plan, step 8: `before` for a merge's list of files, each announced in the list's order and told to
  // `each`, which answers whether to go on. Through a workspace with the batched look and take, the box calls do not
  // grow with the list: a spelling already among the prompt's first changes is known with no call; every other path
  // is looked at in one call, and every file found is taken in one more, expected by its look's parent folder and file
  // identity, and kept only when the take gave that file with the look's hash, its record then the look's moment: the
  // bytes, hash, mode and real place. Another spelling of a file already changed, or of an earlier path in the list,
  // gets a row and no copy; a path not there is "absent" by its look. Any other path (a link, something else, a failed
  // look, a take that skipped it or gave other bytes) has the batch's copy removed and goes through `before`, as does
  // every path when either call fails, and every path through a workspace without them. Once `each` answers no, no row
  // is written for any later path, and the copies taken for them are removed by their exact names.
  // Step 10c: on the batched route the rows go through one open and one close of the list (holdList), closed however
  // the loop ends; a path sent to `before` writes its own row by append meanwhile, at the list's end, in order. Answers
  // that close's error apart from the rows' answers, or null; null on the one-file route.
  async beforeMany(folder: string, n: number, given: string[], each: (a: Announced, k: number) => boolean): Promise<string | null> {
    const ws = this.workspace;
    const one = async () => {
      for (const [k, g] of given.entries()) if (!each(await this.before(folder, n, g), k)) break;
      return null;
    };
    if (!batching(ws)) return one();
    const abs = given.map((g) => (ws instanceof LocalWorkspace ? path.resolve(g) : g));
    const dir = path.join(folder, CHECKPOINTS);
    const { rows } = rowsOf(dir);
    const firsts = counted(rows).filter((r) => r.copy !== undefined && r.n === n && r.place === this.place);
    // Each path's row, or undefined for the one-file route: its key, and its copy (none for another spelling).
    const planned: ({ file: string; copy?: Copy; name?: string } | undefined)[] = abs.map((a) => {
      const file = firsts.find((r) => r.abs === a || r.path === a)?.path;
      return file === undefined ? undefined : { file };
    });
    const asked = abs.flatMap((_, k) => (planned[k] === undefined ? [k] : []));
    const taken: { k: number; name: string; look: { real: string; folder: string; file: string; sha256: string; mode: number } }[] = [];
    try {
      // As `before` does for each file not already a first change, whether a copy is then taken or not.
      if (asked.length) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        prune(dir, rows, n);
      }
      const looks = asked.length ? await ws.lookMany(asked.map((k) => abs[k]!)) : [];
      const keys = new Set(firsts.map((r) => r.path));
      for (const [i, k] of asked.entries()) {
        const l = looks[i]!;
        if (l.kind !== "file" && l.kind !== "absent") continue;
        if (keys.has(l.real)) planned[k] = { file: l.real };
        else if (l.kind === "absent") planned[k] = { file: l.real, copy: "absent" };
        else taken.push({ k, name: randomUUID(), look: l });
        keys.add(l.real);
      }
      if (taken.length) {
        const got = await ws.takeMany(
          taken.map((t) => abs[t.k]!),
          taken.map((t) => path.join(dir, t.name)),
          undefined,
          taken.map((t) => ({ folder: t.look.folder, file: t.look.file })),
        );
        for (const [i, t] of taken.entries()) {
          const g = got[i]!;
          if (g.kind === "file" && g.file === t.look.file && g.sha256 === t.look.sha256) {
            planned[t.k] = { file: t.look.real, copy: { name: t.name, sha256: t.look.sha256, mode: t.look.mode }, name: t.name };
          } else drop(dir, t.name);
        }
      }
    } catch {
      for (const t of taken) drop(dir, t.name);
      return one();
    }
    const list = holdList(dir);
    let closed: string | null;
    try {
      for (const [k, p] of planned.entries()) {
        let a: Announced;
        if (p === undefined) a = await this.before(folder, n, given[k]!);
        else {
          const id = randomUUID();
          const unwritten = list.add({ t: "about", id, n, place: this.place, path: p.file, abs: abs[k]!, ...(p.copy !== undefined && { copy: p.copy }) });
          if (unwritten !== null) drop(dir, p.name);
          a = unwritten !== null ? { change: { id, path: p.file }, unwritten } : { change: { id, path: p.file, ...(p.name !== undefined && { copy: p.name }) } };
        }
        if (!each(a, k)) {
          for (const later of planned.slice(k + 1)) drop(dir, later?.name);
          break;
        }
      }
    } finally {
      closed = list.close();
    }
    return closed;
  }

  // Whether this store batches a merge's records: through a workspace with the batched look and take (the fast-merge
  // plan, step 10c), the one answer beforeMany's route and the session's offer to end many records at once go by.
  batches(): boolean {
    return batching(this.workspace);
  }

  // After a write that worked: the fingerprint of the bytes written, which makes the file trusted again. A write that
  // threw gets no row. A merge's (release 12b plan, step 22) gives the executable bit it wrote too, or null for a file it
  // deleted. Answers the error, or null.
  ended(folder: string, change: Change, sha256: string | null, exec?: boolean): string | null {
    const row: Row = { t: "ended", id: change.id, place: this.place, path: change.path, sha256, ...(exec !== undefined && { exec }) };
    return append(path.join(folder, CHECKPOINTS), row);
  }

  // A write that never began (the stop came while the copy was being taken, release 9 plan, rev 3): the announcement
  // taken back, the earlier fingerprint trusted again, and the copy just taken deleted by its exact name once the row
  // says so, so the next real change under that prompt takes a fresh one. Answers the error, or null.
  never(folder: string, change: Change): string | null {
    return takeBack({ folder, place: this.place, ...change });
  }

  // The fast-merge plan, step 10c: many records ended at once, in the list's order, through one open and one close of
  // the list: each "ended" row as `ended` writes it, each "never" row as `never` writes it and then that record's copy
  // deleted by its exact name, nothing for "threw". A row that fails does not stop the rest: its error is given to
  // `failed` at once, before the next row is tried. Answers the one close's error, or null.
  endedMany(folder: string, ends: { change: Change; how: Ending }[], failed: (error: string) => void): string | null {
    const dir = path.join(folder, CHECKPOINTS);
    const list = holdList(dir);
    let closed: string | null;
    try {
      for (const { change, how } of ends) {
        if (how === "threw") continue;
        const row: Row =
          how === "never"
            ? { t: "never", id: change.id, place: this.place, path: change.path }
            : { t: "ended", id: change.id, place: this.place, path: change.path, sha256: how.sha256, ...(how.exec !== undefined && { exec: how.exec }) };
        const error = list.add(row);
        if (error !== null) failed(error);
        else if (how === "never") drop(dir, change.copy);
      }
    } finally {
      closed = list.close();
    }
    return closed;
  }

  // Each file's state after a restore: its new fingerprint, or null where none is there now. Answers the first error,
  // or null.
  restored(folder: string, files: { path: string; sha256: string | null }[]): string | null {
    let failed: string | null = null;
    for (const f of files) {
      failed ??= append(path.join(folder, CHECKPOINTS), { t: "restored", place: this.place, path: f.path, sha256: f.sha256 });
    }
    return failed;
  }

  // The marker file (Q20 (a)): copies are incomplete for prompt `n` and every one before it, for `reason`, as the list
  // could not be written, or the conversation could not be saved (`cause`). Written afresh at each call, its number
  // then a line break, then the reason and the cause as JSON, each on a line of its own (step 11's review; step 12's),
  // so an earlier failure does not stop a later try and a file cut short before its number's line break reads as one
  // that names every prompt. Answers the error, or null. Its number never goes down (Codex round 1, point 1, the user's
  // choice): one naming a later prompt, or one cut before its number's line break, is kept as it is, with its own
  // reason and cause; only one that cannot be read is written afresh, as it holds no number.
  mark(folder: string, n: number, reason: string, cause: Cause): string | null {
    const was = markOf(folder);
    if (was !== undefined && !was.unread && was.n > n) return null;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(folder, INCOMPLETE), `${n}\n${JSON.stringify(reason)}\n${JSON.stringify(cause)}\n`, { mode: 0o600 });
      return null;
    } catch (err) {
      return errorText(err);
    }
  }

  // The list read once, judged against the conversation file's prompts: every prompt typed, with its place mark, and
  // its copies-incomplete lines (steps 3, 4 and 8).
  open(folder: string, read: Pick<Read, "accepted" | "incomplete">): Kept {
    const { rows, unread } = rowsOf(path.join(folder, CHECKPOINTS));
    const changes = counted(rows);
    const marked = markOf(folder);
    let newest = 0;
    for (const p of read.accepted) if (p.n > newest) newest = p.n; // a loop, as a spread can pass Node's limit
    const old = (n: number) => n <= newest - KEPT;
    // The newest prompt whose line comes before a marker line's place.
    const newestBefore = (at: number) => {
      let n = 0;
      for (const p of read.accepted) if (p.at < at && p.n > n) n = p.n;
      return n;
    };
    // What a restore or the lead last left on a file in this place.
    const last = (file: string): Last => {
      let state: Last = "unknown";
      const before = new Map<string, Last>();
      for (const r of rows) {
        if (r.place !== this.place || r.path !== file) continue;
        if (r.t === "about") {
          before.set(r.id, state);
          state = "unknown";
        } else if (r.t === "ended") state = r.sha256 === null ? "absent" : { sha256: r.sha256, ...(r.exec !== undefined && { exec: r.exec }) };
        else if (r.t === "never") state = before.get(r.id) ?? state;
        else state = r.sha256 === null ? "absent" : { sha256: r.sha256 };
      }
      return state;
    };
    return {
      // Release 9 plan, step 11's three rules: the prompt is among the 100 most recent now; every prompt from it on, in
      // file order and those a rewind took away too, was typed with copies taken in this place (Q13 (a)); no marker
      // line after its line, and the marker file names an older one.
      refused: (n) => {
        const k = read.accepted.findIndex((p) => p.n === n);
        if (k < 0) return { why: "gaps" };
        if (old(n)) return { why: "old" };
        const from = read.accepted.slice(k);
        const places = [...new Set(from.flatMap((p) => (p.copies !== undefined && p.copies !== this.place ? [p.copies] : [])))];
        if (places.length) return { why: "place", places };
        if (from.some((p) => p.copies === undefined)) return { why: "gaps" };
        const lines = read.incomplete.filter((e) => e.at > read.accepted[k]!.at);
        const file = marked !== undefined && marked.n >= n;
        // A marker file that applies and is not whole: damaged, with no reason, over every other marker's (step 12's
        // review, round 4, the user's one rule).
        if (file && marked.damaged) return { why: "incomplete", branch: false, cause: "damaged" };
        if (unread === undefined && !lines.length && !file) return undefined;
        const branch = unread === undefined && !file && lines.every((e) => e.branch);
        // The reason is the latest plain marker's: a list that cannot be read now; else the marker file, written only
        // once a marker line could not be, unless a later line came after a newer prompt than it names; else the last
        // plain line. One of these with no reason, or a blank one, gives way to the next that applies (step 11's
        // review, round 2, the user's choice); with none, the line without brackets is said.
        // The cause comes with the reason, from the marker that gives it, or with none from the one that applies first
        // (step 12's review, the user's choice): "unsaved" when that marker was written as saving had stopped.
        const plain = lines.filter((e) => !e.branch).at(-1);
        const fileFirst = file && (plain === undefined || newestBefore(plain.at) <= marked.n);
        const fromFile = file ? marked : undefined;
        type Marker = { reason?: string; cause?: Cause } | undefined;
        const markers = ([unread === undefined ? undefined : { reason: unread }, ...(fileFirst ? [fromFile, plain] : [plain, fromFile])] as Marker[])
          .filter((m) => m !== undefined);
        const given = markers.find((m) => m.reason !== undefined && m.reason !== "");
        const cause = (given ?? markers[0])?.cause;
        return { why: "incomplete", branch, ...(given?.reason !== undefined && { reason: given.reason }), ...(cause === "unsaved" && { cause }) };
      },
      // The different files changed from the prompt on, in any place; none for a prompt not among the 100 most recent.
      count: (n) => (old(n) ? 0 : new Set(changes.filter((r) => r.n >= n).map((r) => JSON.stringify([r.place, r.path]))).size),
      list: (n) => {
        const firsts = new Map<string, About & { copy: Copy }>();
        for (const r of changes) {
          if (r.place !== this.place || r.copy === undefined || r.n < n) continue;
          const was = firsts.get(r.path);
          if (was === undefined || r.n < was.n) firsts.set(r.path, r as About & { copy: Copy });
        }
        // The files a merge changed from the prompt on: its "after" holds a bit, or no file (step 22).
        const at = new Map(changes.map((r) => [r.id, r]));
        const merged = new Set(
          rows.flatMap((r) => {
            const about = r.t === "ended" && (r.exec !== undefined || r.sha256 === null) ? at.get(r.id) : undefined;
            return about !== undefined && about.place === this.place && about.n >= n ? [about.path] : [];
          }),
        );
        return [...firsts.values()].map(({ path: file, copy }) => ({
          path: file,
          put:
            copy === "absent"
              ? "delete"
              : copy === "failed"
                ? "cannot"
                : {
                    from: path.join(folder, CHECKPOINTS, copy.name),
                    sha256: copy.sha256,
                    mode: copy.mode,
                    ...(merged.has(file) && { exec: (copy.mode & 0o100) !== 0 }),
                  },
          last: last(file),
        }));
      },
    };
  }
}

// The announcements no never row took back.
function counted(rows: Row[]): About[] {
  const never = new Set(rows.flatMap((r) => (r.t === "never" ? [r.id] : [])));
  return rows.filter((r): r is About => r.t === "about" && !never.has(r.id));
}

// The list's rows, a torn or damaged line skipped; none when there is no list. One that is there but cannot be read
// gives none too, and `unread`, why, which refuses Restore code to every prompt (step 11's review, the user's choice).
function rowsOf(dir: string): { rows: Row[]; unread?: string } {
  let text: string;
  try {
    text = readFileSync(path.join(dir, LIST), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { rows: [] } : { rows: [], unread: errorText(err) };
  }
  const rows = text.split("\n").flatMap((line) => {
    try {
      const r: unknown = JSON.parse(line);
      return valid(r) ? [r] : [];
    } catch {
      return [];
    }
  });
  return { rows };
}

function valid(r: unknown): r is Row {
  const o = r as Record<string, unknown> | null;
  if (typeof o !== "object" || o === null || typeof o.place !== "string" || typeof o.path !== "string") return false;
  const sha = (v: unknown) => typeof v === "string";
  if (o.t === "restored") return o.sha256 === null || sha(o.sha256);
  if (typeof o.id !== "string") return false;
  if (o.t === "ended") return (o.sha256 === null || sha(o.sha256)) && (o.exec === undefined || typeof o.exec === "boolean");
  if (o.t === "never") return true;
  if (o.t !== "about" || !Number.isSafeInteger(o.n) || typeof o.abs !== "string") return false;
  const c = o.copy as Record<string, unknown> | string | undefined | null;
  if (c === undefined || c === "absent" || c === "failed") return true;
  return typeof c === "object" && c !== null && typeof c.name === "string" && COPY_NAME.test(c.name) && sha(c.sha256) && Number.isSafeInteger(c.mode);
}

// One row appended, a tail that does not end in a line break given one first, as the conversation file's mend does
// (transcript.ts), so a torn row stays one skipped line. A write the system takes only part of is carried on until the
// row is whole; one that cannot go on throws, and its error is the answer (Codex round 1, point 3, the user's choice).
// Answers the error, or null.
function append(dir: string, row: Row): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(path.join(dir, LIST), "a+", 0o600);
    try {
      rowAt(fd, row);
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (err) {
    return errorText(err);
  }
}

// What append does between its open and its close (the fast-merge plan, step 10c): the list's last byte looked at, and
// the row written whole at its end, a line break first when the list does not end in one. Throws what was refused.
function rowAt(fd: number, row: Row): void {
  const { size } = fstatSync(fd);
  const last = Buffer.alloc(1);
  if (size) readSync(fd, last, 0, 1, size - 1);
  const text = Buffer.from(`${size && last[0] !== 0x0a ? "\n" : ""}${JSON.stringify(row)}\n`);
  for (let done = 0; done < text.length; ) {
    const wrote = writeSync(fd, text, done);
    // A write that makes no progress would never end (Codex round 1's re-check, point A, the user's choice).
    if (wrote === 0) throw new Error(REWIND_WORDS.wroteNothing);
    done += wrote;
  }
}

// The list held open for one batch's rows (the fast-merge plan, step 10c): opened, for appending as append opens it, at
// its first row; each row then written as append writes it, with no close of its own and no flush, as today; closed
// once by `close`, which answers that close's error, or null. When it cannot be opened, that row and every later one go
// by append. A row that fails is answered with its error, not written again, and the list closed, any error from that
// close dropped; every later row goes by append.
function holdList(dir: string): { add(row: Row): string | null; close(): string | null } {
  let fd: number | undefined;
  let off = false;
  return {
    add(row) {
      if (off) return append(dir, row);
      if (fd === undefined) {
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          fd = openSync(path.join(dir, LIST), "a+", 0o600);
        } catch {
          off = true;
          return append(dir, row);
        }
      }
      try {
        rowAt(fd, row);
        return null;
      } catch (err) {
        off = true;
        try {
          closeSync(fd);
        } catch {}
        fd = undefined;
        return errorText(err);
      }
    },
    close() {
      if (fd === undefined) return null;
      const was = fd;
      fd = undefined;
      try {
        closeSync(was);
        return null;
      } catch (err) {
        return errorText(err);
      }
    },
  };
}

// A workspace with the batched look and take (the box's), for Checkpoints.batches and beforeMany's route.
function batching(ws: Workspace): ws is Workspace & Required<Pick<Workspace, "lookMany" | "takeMany">> {
  return ws.lookMany !== undefined && ws.takeMany !== undefined;
}

// A copy of this store's own, by its exact name; one that cannot be removed sits unused, never named by a row that
// counts.
function drop(dir: string, name: string | undefined): void {
  if (name === undefined) return;
  try {
    unlinkSync(path.join(dir, name));
  } catch {}
}

// The copies of prompts no longer among the 100 most recent, `n` being the newest (the prompt a copy is now taken
// under), removed by the exact names their rows give: only plain files the folder lists by one of those names.
function prune(dir: string, rows: Row[], n: number): void {
  const old = new Set(rows.flatMap((r) => (r.t === "about" && typeof r.copy === "object" && r.n <= n - KEPT ? [r.copy.name] : [])));
  if (!old.size) return;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile() && old.has(e.name)) drop(dir, e.name);
  } catch {}
}

// The prompt the marker file names, its reason and its cause; undefined when there is none. One that is not whole is
// `damaged`, with no reason (step 12's review, round 4, the user's one rule): one that cannot be read, or is cut before
// its number's line break, names every prompt, as digits may be lost; one cut inside its reason line, or whose reason
// line is not JSON text, or whose cause line is cut short or neither cause, names its prompt. A whole one with no cause
// line (the older form) has no cause, which is the list's; a file cut at the line break after its reason line looks the
// same, a known limit. `unread`: it could not be read at all.
function markOf(folder: string): { n: number; reason?: string; cause?: Cause; damaged?: true; unread?: true } | undefined {
  let text: string;
  try {
    text = readFileSync(path.join(folder, INCOMPLETE), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? undefined : { n: Number.POSITIVE_INFINITY, damaged: true, unread: true };
  }
  const m = /^(\d+)\n(?:(.*)\n([\s\S]*))?/.exec(text);
  if (!m) return { n: Number.POSITIVE_INFINITY, damaged: true };
  const json = (s: string | undefined): unknown => {
    try {
      return s === undefined ? undefined : JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const n = Number(m[1]);
  const reason = json(m[2]);
  if (typeof reason !== "string") return { n, damaged: true };
  // What follows the reason line: nothing in the older form, the list's; else the cause line.
  const rest = m[3] ?? "";
  const line = /^(.*)\n$/.exec(rest);
  const cause = line ? json(line[1]) : undefined;
  if (rest === "") return { n, reason };
  return cause === "list" || cause === "unsaved" ? { n, reason, cause } : { n, damaged: true };
}
