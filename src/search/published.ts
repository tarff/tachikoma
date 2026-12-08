import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Ready } from "./install.js";
import { ENCODER } from "./paths.js";
import type { OtherWhy } from "./words.js";

// What is published in a project's index folder (release 11 plan, step 12), read quickly and without Python: the first
// of 2b item 29's three decisions. Nothing; a record that matches what is installed, with its precision; one from
// another encoder; or one that cannot be read. Also the name CURRENT holds, which a refresh carries as the version it
// saw (2b item 35). Whether the vectors can be searched is not looked at: that is Python's to find. It follows step 3's
// rule for "published" exactly as search/code_search.py's read_current does (2b item 15), and reads only CURRENT, the
// note, and the named version's marker and record. A CURRENT or a note that is a link is never opened, and the version
// and its files count only as the listing of the folder holding them shows them: a real folder and plain files, never
// a link or junction (2b item 36).

// The names step 3 writes (search/code_search.py): CURRENT, the "published" note, a version's record and its marker,
// and the exact form of a version's name; nothing else is ever used as a path.
const CURRENT = "CURRENT";
const NOTE = "PUBLISHED";
const RECORD = "record.json";
const MARKER = "done";
const VERSION = /^gen-[0-9]{8}T[0-9]{12}Z$/;
// Measurement 7 (the design, "Measured" 7): Windows refused CURRENT for at most 278 ms while another process replaced
// it, and saw it missing too. A published index's CURRENT is retried for five times that, about 1.4 s, every 1 ms, the
// pace measurement 7 tried at, as search/code_search.py's CURRENT_LIMIT and CURRENT_RETRY.
const CURRENT_LIMIT = 5 * 278;
const CURRENT_RETRY = 1;
// Missing, or refused: what Python's FileNotFoundError and PermissionError cover (EBUSY is how Node names Windows'
// refusal of a file another process has open, as src/auth/private.ts reads it).
const RETRIED = ["ENOENT", "EPERM", "EACCES", "EBUSY"];

export type IndexRecord =
  | { state: "nothing" }
  | { state: "matches"; precision: string }
  | { state: "another encoder"; precision: string; why: OtherWhy }
  | { state: "unreadable" };

export interface Publication {
  // The name CURRENT holds, as Python's read_current gives it: null when nothing is published, or when CURRENT cannot
  // be read.
  current: string | null;
  record: IndexRecord;
}

const entry = (folder: string, name: string): Dirent | undefined =>
  readdirSync(folder, { withFileTypes: true }).find((e) => e.name === name);
const realFolder = (e: Dirent | undefined) => !!e && !e.isSymbolicLink() && e.isDirectory();
const plainFile = (e: Dirent | undefined) => !!e && !e.isSymbolicLink() && e.isFile();

// Whether `name` is a real folder in the index folder holding its marker as a plain file.
function finished(index: string, name: string): boolean {
  try {
    return realFolder(entry(index, name)) && plainFile(entry(path.join(index, name), MARKER));
  } catch {
    return false;
  }
}

// Whether `name` in the index folder is a link of any kind, as the folder's own listing shows it.
function linked(index: string, name: string): boolean {
  try {
    return !!entry(index, name)?.isSymbolicLink();
  } catch {
    return false;
  }
}

const DAMAGED = Symbol("CURRENT cannot be read");

// The name CURRENT holds, null when nothing has been published, or DAMAGED (2b item 15). Published means CURRENT can be
// read and names a finished version, or the note is there; not published is answered at once. Published, a CURRENT
// that is missing or refused is retried for CURRENT_LIMIT, and is then DAMAGED, as is a name not of the exact form. A
// CURRENT or a note that is a link is DAMAGED, published or not, and is never opened (the user's choice at step 12's
// review), as search/code_search.py's read_current reads them.
async function readCurrent(index: string): Promise<string | null | typeof DAMAGED> {
  const noted = () => existsSync(path.join(index, NOTE));
  let deadline: number | undefined;
  let name: string;
  for (;;) {
    if ([NOTE, CURRENT].some((file) => linked(index, file))) return DAMAGED;
    try {
      name = readFileSync(path.join(index, CURRENT), "utf8").trim();
      break;
    } catch (err) {
      if (!noted()) return null;
      if (!RETRIED.includes((err as NodeJS.ErrnoException).code ?? "")) return DAMAGED; // a folder named CURRENT
      const now = performance.now();
      if (deadline === undefined) deadline = now + CURRENT_LIMIT;
      else if (now >= deadline) return DAMAGED;
      await sleep(CURRENT_RETRY);
    }
  }
  if (VERSION.test(name) && (noted() || finished(index, name))) return name;
  return noted() ? DAMAGED : null;
}

type Used = { model: string; revision: string; rules: string; precision: string };

// The encoder a version's record names, or null when the version is not a real folder holding its marker and record
// as plain files, or the record is not of step 3's form: the encoder's four strings exactly, and whether the build is
// a fallback (search/code_search.py, _checked_record). Bytes that are not UTF-8 are not read, as Python's json reads
// them.
function versionRecord(index: string, name: string): Used | null {
  try {
    if (!realFolder(entry(index, name))) return null;
    const folder = path.join(index, name);
    const files = readdirSync(folder, { withFileTypes: true });
    if (!plainFile(files.find((e) => e.name === MARKER)) || !plainFile(files.find((e) => e.name === RECORD))) {
      return null;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path.join(folder, RECORD)));
    const record = JSON.parse(text);
    const used = record?.encoder;
    const keys = ["model", "precision", "revision", "rules"];
    if (
      typeof record !== "object" || Array.isArray(record) ||
      typeof used !== "object" || used === null || Array.isArray(used) ||
      Object.keys(used).sort().join() !== keys.join() || !keys.every((k) => typeof used[k] === "string") ||
      typeof record.fallback !== "boolean"
    ) {
      return null;
    }
    return used as Used;
  } catch {
    return null;
  }
}

// What is published in the index folder. `ready` is the install's record (isInstalled): a bfloat16 index on a machine
// it says cannot run bfloat16 is taken as another encoder's (2b items 14 and 31), whichever set is installed; with no
// record, nothing says the machine cannot, and the running process's own answer decides later (2b item 31). An index
// folder that is itself a link, as its parent's listing shows it, cannot be read and nothing in it is opened, as
// Python's reader refuses it (Codex third review, point 3).
export async function published(index: string, ready: Ready | null): Promise<Publication> {
  if (linked(path.dirname(index), path.basename(index))) return { current: null, record: { state: "unreadable" } };
  const current = await readCurrent(index);
  if (current === null) return { current: null, record: { state: "nothing" } };
  if (current === DAMAGED) return { current: null, record: { state: "unreadable" } };
  const used = versionRecord(index, current);
  if (!used) return { current, record: { state: "unreadable" } };
  const { precision } = used;
  if (used.model !== ENCODER.model || used.revision !== ENCODER.revision || used.rules !== ENCODER.rules) {
    return { current, record: { state: "another encoder", precision, why: "version" } };
  }
  if (precision === "float32" || (precision === "bfloat16" && ready?.machine.bfloat16 !== false)) {
    return { current, record: { state: "matches", precision } };
  }
  return { current, record: { state: "another encoder", precision, why: "machine" } };
}
