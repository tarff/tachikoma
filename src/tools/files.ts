import { createHash } from "node:crypto";
import { type BigIntStats, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { dataDir, KEYBINDINGS, SETTINGS, settingsDir } from "../core/datadir.js";
import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import { protectedPart } from "../safety/protected.js";
import { defineTool, type ToolContext } from "./tool.js";

// Where a path really leads, following symlinks and Windows junctions. Parts that don't exist yet
// (a new file in a new folder) are added back onto the deepest part that does. Null for a link that
// leads nowhere: writing through it could create its missing target, wherever that is. Undefined when
// the system's lookup (Windows' own on Windows) cannot say where it leads (review fixes plan, fix 15).
function realTarget(abs: string): string | null | undefined {
  let existing = abs;
  const rest: string[] = [];
  while (!existsSync(existing) && path.dirname(existing) !== existing) {
    if (lstatSync(existing, { throwIfNoEntry: false })) return null;
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  const place = realPlace(existing);
  return place === undefined ? undefined : path.join(place, ...rest);
}

// Where an existing path really is, as Windows says (realpathSync.native): Node's lstat does not see a junction to a
// drive named by its ID (\\?\Volume{...}\) as a link and follows it, so the JavaScript realpath, which goes part by
// part, gave such a junction's target as the junction's own place (review fixes plan, fix 12). Undefined when the
// lookup throws, as Windows' does (ENOENT) for a junction to a volume with no drive letter, where the JavaScript one
// gave the junction's own place too, and (EPERM) for a folder the user is denied (fix 15, the user's choice, "always
// ask"). On other systems it is the system's own realpath, which rarely throws for a path that exists.
function realPlace(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

// Whether `rel`, a path relative to some folder, leads out of it. On Windows a path on another drive
// comes back absolute.
export const leaves = (rel: string) => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

const same = (a: BigIntStats | undefined, b: BigIntStats) => a !== undefined && a.dev === b.dev && a.ino === b.ino;

// What a folder on the way up is, or nothing. Windows cannot stat a drive's root spelled \\?\C:\ (EISDIR, though
// C:\ works), and a drive's root is never the data or settings folder.
function folderOf(p: string): BigIntStats | undefined {
  try {
    return statSync(p, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EISDIR" && path.dirname(p) === p) return undefined;
    throw err;
  }
}

// Whether `real` is the data folder or in it. The path is compared first, which also covers a data
// folder not made yet. Then each folder on the way up is compared by what it is (its volume and file
// number), since Windows reaches one folder by its short name, by \\?\ and by \\localhost\C$, and
// macOS ignores case. A hard link is another name for a file in an ordinary folder, so a file with
// more than one name is compared with each file directly in the data folder. `platform` is the system's, which a test
// gives as another's, with that system's path rules (samePath). `placed`: `real` is in one of the places the file tools
// were given (Place), so only that last comparison is made (release 12b plan, step 6).
export function inData(data: string, real: string, platform: NodeJS.Platform = process.platform, placed = false): boolean {
  if (!placed && withinPath(data, real, platform)) return true;
  const id = statSync(data, { bigint: true, throwIfNoEntry: false });
  if (!id) return false;
  for (let p = real; !placed; p = path.dirname(p)) {
    if (same(folderOf(p), id)) return true;
    if (path.dirname(p) === p) break;
  }
  const file = statSync(real, { bigint: true, throwIfNoEntry: false });
  if (!file || !file.isFile() || file.nlink < 2n) return false;
  return readdirSync(data).some((name) => same(statSync(path.join(data, name), { bigint: true, throwIfNoEntry: false }), file));
}

// Whether `name`, in the settings folder, is the settings file, the keys file, or a companion of either
// whose name starts with the file's and a dot, such as what an editor saving one leaves there (Tachikoma
// itself saves neither, release 6 plan, choice 26). Compared as Windows reads a
// name, so another spelling cannot make one: ignoring case (as macOS does), the dots and spaces it drops
// from the end, and a ":stream" after it.
export function settingsName(name: string): boolean {
  const n = name.replace(/:.*/s, "").replace(/[. ]+$/, "").toLowerCase();
  return [SETTINGS, KEYBINDINGS].some((file) => n === file || n.startsWith(`${file}.`));
}

// Whether two paths are one folder's by their spelling on a system whose disks ignore case, Windows and
// macOS: by path alone, before ~/.tachikoma is made, path.relative ignores case only on Windows, so on
// macOS .TACHIKOMA/settings.json passed (release 6 plan, choice 30, the security review's finding 5).
export const sameIgnoringCase = (a: string, b: string, platform: NodeJS.Platform = process.platform) =>
  (platform === "win32" || platform === "darwin") && a.toLowerCase() === b.toLowerCase();

// Whether two paths are one folder's by path alone: by the system's own rules, Windows' ignoring case, and by the case
// rule above. The rules are the platform's, so a test of macOS's on Windows reaches the case rule (found at the
// combined review).
const rules = (platform: NodeJS.Platform) => (platform === "win32" ? path.win32 : path.posix);
const samePath = (a: string, b: string, platform: NodeJS.Platform) => rules(platform).relative(a, b) === "" || sameIgnoringCase(a, b, platform);

// Whether `p` is `folder`, or inside it, by path alone: for the data folder, which may not be made yet (choice 30).
function withinPath(folder: string, p: string, platform: NodeJS.Platform): boolean {
  const { dirname } = rules(platform);
  for (let q = p; ; q = dirname(q)) {
    if (samePath(folder, q, platform)) return true;
    if (dirname(q) === q) return false;
  }
}

// Whether `real` is one of the settings folder's protected files, or a path inside one (which would
// make it a folder). As for the data folder: the folder by path, which covers one not made yet, or by
// what it is. An existing file is also compared by what it is with each protected file: one in the
// folder, since Windows gives each a short name (SETTIN~1.JSO) that the real path keeps, and one
// anywhere with more than one name, since a hard link is another name for it. `platform` as for inData.
export function inSettings(folder: string, real: string, platform: NodeJS.Platform = process.platform): boolean {
  const id = statSync(folder, { bigint: true, throwIfNoEntry: false });
  const isFolder = (p: string) => samePath(folder, p, platform) || (id !== undefined && same(folderOf(p), id));
  for (let p = real; path.dirname(p) !== p; p = path.dirname(p)) {
    if (settingsName(path.basename(p)) && isFolder(path.dirname(p))) return true;
  }
  const file = statSync(real, { bigint: true, throwIfNoEntry: false });
  if (!id || !file || !file.isFile() || (file.nlink < 2n && !isFolder(path.dirname(real)))) return false;
  return readdirSync(folder).some((name) => settingsName(name) && same(statSync(path.join(folder, name), { bigint: true, throwIfNoEntry: false }), file));
}

// On Linux, /proc/<process>/environ is a program's starting environment, API keys included, and
// /proc/self leads to Tachikoma's own.
export const programEnvironment = (real: string) => /^\/proc\/[^/]+\/(task\/[^/]+\/)?environ$/.test(real);

// A network or device path (review fixes plan, fix 2): on Windows, one starting with \\ or // once resolved, a share,
// \\?\UNC\, a named pipe or a device, but not \\?\ or \\.\ before a drive letter, Windows' long-path spelling of an
// ordinary local file (the user's choice at the build, "Count as local"). Touching one can make Windows sign in to a
// server, so the file tools refuse one outside the project before anything opens it.
const networkPath = (p: string) => process.platform === "win32" && /^[\\/]{2}/.test(p) && !/^[\\/]{2}[?.][\\/][a-z]:\\/i.test(p);
// The share a path is on, \\server\share in lower case, whether written \\server\share or \\?\UNC\server\share; none
// for a device path (\\?\ or \\.\ before anything else, \\.\UNC\ included) or a local one (review fixes plan, fix 13).
function shareOf(p: string): string | undefined {
  const m = /^\\\\(?:\?\\unc\\)?([^\\]+)\\([^\\]+)/i.exec(p);
  return m && m[1] !== "?" && m[1] !== "." ? `${m[1]}\\${m[2]}`.toLowerCase() : undefined;
}
const NEVER_OPENED = "which the file tools never open; a shell command can reach it, after asking";
const leadsThrough = (start: string, link: string, target: string) =>
  `${start} leads through ${link} to a network or device path outside the project (${target}), ${NEVER_OPENED}`;

// A link whose stored target begins with one \ or / (not two, and not a drive letter): on Windows, the internal forms
// such as \??\GLOBALROOT\Device\Mup\server\share and \Device\Mup\server\share, which path.resolve would make a local
// path (C:\Device\...) though the link leads to the network, and the rare link written as \folder (review fixes plan,
// fix 9, the user's choice, "Any single-slash start"). Where it leads cannot be told without following it.
type Unchecked = { link: string; target: string };

// Where a walk starts: the path's drive, or for a share its root, \\server\share\ or \\?\UNC\server\share\; path.parse
// gives \\?\UNC\ alone for the second, which would make the server on its own the walk's first part (review fixes plan,
// fix 13, found at the spec review).
const walkRoot = (p: string) => /^\\\\\?\\unc\\[^\\]+\\[^\\]+/i.exec(p)?.[0].concat("\\") ?? path.parse(p).root;

// Walks `start` one part at a time from walkRoot, its drive or its share's root, or from `from` with the parts in
// `after`, as realpath would, but looks before it follows (the plan, fix 2):
// lstat does not follow the part it is given, and the parts above it are already plain folders or links whose targets
// were checked; a link's target is read without opening it. A target that is a network or device path for which
// `allowed` is false is refused; any other takes the place of the parts walked so far. The walk ends at the first part
// that does not exist. A link can rightly be passed twice, so a loop is ended by counting: past 63 links the walk
// stops, the most reparse points Windows allows on one path ("Reparse Points", learn.microsoft.com; review fixes
// plan, fix 7, the user's choice; 64 junctions gave ELOOP when probed, 2026-10-30). Returns where it ended, the first
// link whose stored target is Unchecked, which is not followed (fix 9), or null past 63 links, so the root's walk
// can say it in its own words (fix 14).
function linkHops(start: string, allowed: (target: string) => boolean, from = walkRoot(start), after = start.slice(from.length)): string | Unchecked | null {
  let done = from;
  const rest = after.split(path.sep).filter(Boolean);
  let links = 0;
  while (rest.length) {
    const next = path.join(done, rest[0]!);
    const kind = lstatSync(next, { throwIfNoEntry: false });
    if (!kind) break;
    rest.shift();
    if (!kind.isSymbolicLink()) {
      done = next;
      continue;
    }
    if (++links > 63) return null;
    const stored = readlinkSync(next);
    if (/^[\\/](?![\\/])/.test(stored)) return { link: next, target: stored };
    const target = path.resolve(path.dirname(next), stored);
    // Named without the backslash Node adds at the end of a share's root (review fixes plan, fix 11).
    if (networkPath(target) && !allowed(target)) throw new Error(leadsThrough(start, next, target.replace(/\\$/, "")));
    done = walkRoot(target);
    rest.unshift(...target.slice(done.length).split(path.sep).filter(Boolean));
  }
  return path.join(done, ...rest);
}

// Each project root's real place, from its walk at the first resolveIn for it. A network target there is allowed: the
// user started Tachikoma in that folder. One that met an Unchecked link is kept as that link: where the project really
// is cannot be told, so every path in it is refused (fix 9, the user's choice at the build, "Refuse, own message"), and
// so is every path for one past 63 links (null). rulesIn (search.ts) passes the folder of a .gitignore with more than
// one name as the root, so such folders get their own entry. The project's own folder, as well as the folders above
// it, is taken once a session: one replaced by a link during the session (only a shell command, which asks, can do
// that) is not seen (fix 14).
const rootPlaces = new Map<string, string | Unchecked | null>();

// The three notes `shown` can carry after the path (below): a link that leads nowhere, a real place that cannot be told,
// and "(really <real place>)", which the sandbox's helper adds too; and whether a path carries one, for the window, which
// names such a path in full (TUI design pass, Task 8).
const NOWHERE = " (through a link that leads nowhere)";
const UNTOLD = " (where it really leads cannot be told)";
export const noted = (shown: string): boolean => shown.endsWith(NOWHERE) || shown.endsWith(UNTOLD) || / \(really .+\)$/.test(shown);

// A folder inside the data folder that the file tools may use, for reading and writing or for reading only (release 12b
// plan, step 6; the design's choice 12): a writing subagent's own work/ folder, and a kept copy's work/ and conflicts/.
// Which folders is the business of whoever makes the workspace; every other path in the data folder stays refused.
export type Place = { path: string; write: boolean };

// Whether `p` is the folder `id` is, or inside it: each folder on the way up compared by what it is (its volume and file
// number), as inData compares the data folder.
function under(p: string, id: BigIntStats): boolean {
  for (let q = p; ; q = path.dirname(q)) {
    if (same(folderOf(q), id)) return true;
    if (path.dirname(q) === q) return false;
  }
}

// The places that count, each with its real folder and what that folder is: only those whose folder is inside the data
// folder, below it, compared by what the folders are. One that is the data folder or holds it, one outside it, and one
// not there or whose place cannot be told are left out, so they open nothing (step 6's review).
export function placesIn(places: readonly Place[]): { write: boolean; real: string; id: BigIntStats }[] {
  const data = realTarget(path.resolve(dataDir()));
  const top = data ? statSync(data, { bigint: true, throwIfNoEntry: false }) : undefined;
  if (!top) return [];
  return places.flatMap((place) => {
    const real = realTarget(path.resolve(place.path));
    const id = real ? statSync(real, { bigint: true, throwIfNoEntry: false }) : undefined;
    return real && id?.isDirectory() && under(path.dirname(real), top) ? [{ write: place.write, real, id }] : [];
  });
}

// Whether `real` is in one of the places that count, and whether it may be written there: not when any place it is in is
// for reading only, whatever the order the places were given in (step 6's review).
function placeOf(places: readonly Place[], real: string): { write: boolean } | undefined {
  const holding = placesIn(places).filter((p) => under(real, p.id));
  return holding.length ? { write: holding.every((p) => p.write) } : undefined;
}

// `shown` is what the approval prompt names: the path, plus where it really leads when a link, or Windows' own
// spelling of the real place (a path typed as \\?\C:\... or with a short name), differs from what was typed (review
// fixes plan, fix 12, the user's choice, "Show the real place"). `real` is that real place, when it can be told, for the
// protected paths (release 7 plan, Task 8). `places` are the data folder's places these file tools may use (Place);
// `readOnly`, a path in one for reading only, which the write tools refuse with W65 before anyone is asked (release 12b
// plan, step 6; the user's choice, "Refuse first").
export function resolveIn(
  root: string,
  p: string,
  { trusted = false, places = [] }: { trusted?: boolean; places?: readonly Place[] } = {},
): { abs: string; outside: boolean; shown: string; real?: string; readOnly?: boolean } {
  const abs = path.resolve(root, p);
  // `trusted` skips the root's walk, the text check and the link check, with its 63-link count, so network and device
  // paths go through: for the user's own instruction files and what they import, read before the check was made
  // (review fixes plan, fix 10, the user's choice, "Allow your own files"; fix 14). The checks below still apply. Only
  // on Windows, as networkPath is false elsewhere: the walks double the cost of each path check, and the @ menu checks
  // every entry of a folder on each keystroke (fix 11).
  if (!trusted && process.platform === "win32") {
    if (!rootPlaces.has(root)) rootPlaces.set(root, linkHops(path.resolve(root), () => true));
    const place = rootPlaces.get(root) as string | Unchecked | null;
    const fromRoot = path.relative(root, abs);
    if (typeof place !== "string") {
      // "In a project" only of a path in it by its text (fix 14).
      const why =
        place === null
          ? `passes through more than 63 links, ${NEVER_OPENED}`
          : `leads through ${place.link} to ${place.target}, a link the file tools cannot check, so they never open it; a shell command can reach it, after asking`;
      throw new Error(leaves(fromRoot) ? `${abs} cannot be checked, as the project's own folder ${why}` : `${abs} is in a project whose own folder ${why}`);
    }
    // Inside the root by its text, or inside the root's real place, or on the share that place is on: Windows has
    // already signed in there for the project (fix 13, the user's choice, "Same share is fine"). One outside the
    // project still asks, as any path outside it does.
    const share = shareOf(place);
    const inRoot = (q: string) => !leaves(path.relative(root, q)) || !leaves(path.relative(place, q)) || (share !== undefined && shareOf(q) === share);
    // By its text, so \\localhost\C$\<project> is refused though it is the project (fix 11, the words).
    if (networkPath(abs) && !inRoot(abs)) {
      throw new Error(`${abs} is a network or device path not written as a path in the project, so the file tools do not open it; a shell command can reach it, after asking`);
    }
    // A path in the root by its text is walked from the root's real place, as the root's own parts were walked
    // already, so a link on the way to a root on a share is not checked again as if it led out (review fixes plan,
    // fix 8). Any other path is walked from its drive.
    // From the root's real place (`from`), with the path from the root to abs (`after`).
    const walked = leaves(fromRoot) ? linkHops(abs, inRoot) : linkHops(abs, inRoot, place, fromRoot);
    if (walked === null) throw new Error(`${abs} passes through more than 63 links, ${NEVER_OPENED}`);
    if (typeof walked !== "string") throw new Error(leadsThrough(abs, walked.link, walked.target));
  }
  const real = realTarget(abs);
  if (real === null) return { abs, outside: true, shown: `${abs}${NOWHERE}` };
  if (real === undefined) return { abs, outside: true, shown: `${abs}${UNTOLD}` };
  // The saved login lives there. Refused in every mode, `never` included, and after following links,
  // so a link cannot get round it. Inside one of `places` only another name of one of its files is (step 6).
  const data = realTarget(path.resolve(dataDir()));
  const place = data ? placeOf(places, real) : undefined;
  if (!data || inData(data, real, process.platform, place !== undefined)) throw new Error(`${abs} is in Tachikoma's data folder, which the file tools never touch`);
  // The settings and keys files, the same way: when the project is the home folder they are inside it,
  // where `project` mode would let the model rewrite them unasked.
  const settings = realTarget(settingsDir());
  if (!settings || inSettings(settings, real)) {
    throw new Error(`${abs} is one of Tachikoma's settings files, which the file tools never touch; edit it with /settings or /keybindings`);
  }
  if (programEnvironment(real)) throw new Error(`${abs} is a program's environment, which can hold API keys, so the file tools never read it`);
  // The project's own place only after those refusals, so one that cannot be told still refuses them (from the outside
  // review of PR #8).
  const base = realTarget(root);
  if (base === null) return { abs, outside: true, shown: `${abs}${NOWHERE}` };
  if (base === undefined) return { abs, outside: true, shown: `${abs}${UNTOLD}` };
  const rel = path.relative(base, real);
  // Case ignored on Windows, where A.TXT and a.txt are one file (fix 16, the user's choice, "Hide case-only").
  const typed = path.relative(root, abs);
  const asTyped = process.platform === "win32" ? rel.toLowerCase() === typed.toLowerCase() : rel === typed;
  return { abs, outside: leaves(rel), shown: asTyped ? abs : `${abs} (really ${real})`, real, ...(place?.write === false ? { readOnly: true } : {}) };
}

// What makes a write protected (release 7 plan, Task 8), or undefined: the protected part of its real place, with the
// hooks folders, git folders and settings files git's settings name, which the gate holds (safety/protected.ts); or else
// an existing file with more than one name, read as inData reads one, since a hard link to a protected file is another
// name for it that its path cannot show (choice 61). pnpm's node_modules files are hard links, so writes there ask too.
// In the box `real` is a /work path, so the box says (`linked`, Task 16) and the host's disk is not asked.
function protectedOf(ctx: ToolContext, real: string | undefined, linked: boolean | undefined): string | undefined {
  if (real === undefined) return undefined;
  const { hooks, files, ignoresCase } = ctx.gate.protection;
  const part = protectedPart(ctx.root, real, hooks, files, process.platform, ignoresCase);
  if (part !== undefined) return part;
  const file = linked === undefined ? statSync(real, { bigint: true, throwIfNoEntry: false }) : undefined;
  return (linked ?? (file?.isFile() && file.nlink >= 2n)) ? "a file with another name" : undefined;
}

// W65, a write into a place for reading only, refused before the gate, so nobody is asked and no judge called (release
// 12b plan, step 6; the user's choice, "Refuse first"). The words are writerText.ts's, imported when needed: writerText
// imports sandbox/changes.ts, which imports search.ts and so this file, and a load that starts at changes.ts would read
// writerText's LEFT_OUT before changes.ts had made NEVER_APPLIED.
async function keptCopy(abs: string): Promise<Error> {
  const { inKeptCopy } = await import("../core/writerText.js");
  return new Error(inKeptCopy(abs));
}

// Read the way Claude Code's own Read tool does (its tool description, 2026-10-22): up to 2,000 lines
// unless `limit` says otherwise, from line `offset` (counted from 1), each after its number in
// `cat -n` style.
const READ_LINES = 2000;

export const readFileTool = defineTool(
  "read_file",
  `Read a text file. Paths are relative to the project root. Shows up to ${READ_LINES} lines, each after its line number and a tab; offset (the first line, from 1) and limit read other parts. The numbers are not part of the file.`,
  z.object({ path: z.string(), offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).optional() }),
  async ({ path: p, offset = 1, limit = READ_LINES }, ctx) => {
    const { abs, outside, shown, readOnly } = await ctx.workspace.resolve(p);
    // A place for reading only, a session's kept copy, is read with no question in any mode, as a place of the lead's; it
    // stays outside the project for all else, the `paths` skills included (release 12b plan, step 20's review, F1).
    await ctx.gate.require({ kind: "read", outside: outside && !readOnly, summary: `read ${shown}` }, ctx.signal);
    const text = await ctx.workspace.readText(abs);
    ctx.touched?.(abs, outside); // for the `paths` skills (release 10 plan, step 14)
    if (!text) return `(${p} is empty)`;
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
    if (offset > lines.length) return `(${p} has ${lines.length} lines)`;
    const row = (n: number) => `${String(n).padStart(6)}\t${lines[n - 1]}`;
    if (offset === 1 && limit >= lines.length) {
      const whole = lines.map((_, i) => row(i + 1)).join("\n");
      if (whole.length <= MAX_TOOL_OUTPUT) return whole; // the whole file needs no note
    }
    const note = (last: number) => `(showing lines ${offset}-${last} of ${lines.length}; use offset and limit to read the rest)`;
    // Stops before the session's cut at MAX_TOOL_OUTPUT, leaving room for the longest note, so the note
    // names the last line really shown. One line too long for the room on its own is still shown, and
    // the session cuts it.
    const room = MAX_TOOL_OUTPUT - note(lines.length).length - 1;
    const rows: string[] = [];
    let size = 0;
    for (let n = offset; n < offset + limit && n <= lines.length; n++) {
      if (rows.length && size + row(n).length + 1 > room) break;
      rows.push(row(n));
      size += row(n).length + 1;
    }
    return `${note(offset + rows.length - 1)}\n${rows.join("\n")}`; // first, not last: the session cuts from the end
  },
);

export const writeFileTool = defineTool(
  "write_file",
  "Create or overwrite a text file. Paths are relative to the project root.",
  z.object({ path: z.string(), content: z.string() }),
  async ({ path: p, content }, ctx) => {
    for (;;) {
      const looked = await ctx.workspace.resolve(p);
      const { abs, outside, shown, real, linked, readOnly } = looked;
      if (readOnly) throw await keptCopy(abs);
      const part = protectedOf(ctx, real, linked);
      await ctx.gate.require({ kind: "write", outside, summary: `write ${shown}`, detail: content, ...(part ? { protectedPart: part, path: shown } : {}) }, ctx.signal);
      const created = await lastPart(ctx, p, looked, part, async () => {
        // Whether the file is new, for a hook's Write result (release 8b plan, choice 11), looked for only when a hook may
        // be sent it, and through the workspace, as the box's files are never opened on the host (release 7 design).
        const created = ctx.report && (await ctx.workspace.readText(abs).then(() => false, (err) => (err as NodeJS.ErrnoException).code === "ENOENT"));
        ctx.signal?.throwIfAborted(); // a stop during the read, such as a hook's continue: false, writes nothing (Task 7's re-check)
        await written(ctx, abs, content, outside);
        return created;
      });
      if (created === AGAIN) continue;
      ctx.touched?.(abs, outside);
      ctx.report?.({ path: abs, created });
      return `Wrote ${content.length} characters to ${p}`;
    }
  },
);

export const editFileTool = defineTool(
  "edit_file",
  "Replace one exact, unique piece of text in a file. Read the file first; old_text leaves out the line numbers read_file shows.",
  z.object({ path: z.string(), old_text: z.string().min(1), new_text: z.string() }),
  async ({ path: p, old_text, new_text }, ctx) => {
    for (;;) {
      const looked = await ctx.workspace.resolve(p);
      const { abs, outside, shown, real, linked, readOnly } = looked;
      if (readOnly) throw await keptCopy(abs);
      const part = protectedOf(ctx, real, linked);
      const marked = (sign: string, s: string) => s.split("\n").map((l) => `${sign} ${l}`);
      const detail = [...marked("-", old_text), ...(new_text ? marked("+", new_text) : [])].join("\n");
      // Inside the project a read needs no approval, so an edit that cannot work fails before the user is
      // asked. It is checked again after, inside the lock: the file may change while the question waits.
      if (!outside) edited(await ctx.workspace.readText(abs), p, old_text, new_text);
      await ctx.gate.require({ kind: "write", outside, summary: `edit ${shown}`, detail, ...(part ? { protectedPart: part, path: shown } : {}) }, ctx.signal);
      const done = await lastPart(ctx, p, looked, part, async () => {
        const text = edited(await ctx.workspace.readText(abs), p, old_text, new_text);
        ctx.signal?.throwIfAborted(); // as write_file's
        await written(ctx, abs, text, outside);
      });
      if (done === AGAIN) continue;
      ctx.touched?.(abs, outside);
      return `Edited ${p}`;
    }
  },
);

// What a write's last part gives when, inside the lock, its path was found leading somewhere else or protected now: the
// call goes through its approval again, with the lock let go.
const AGAIN = Symbol("again");

// A write's last part (release 12b plan, step 14; A6): inside the folder's merge lock when the context gives one, the
// path looked up again first. If it now leads somewhere else (its real place, whether it is outside, or whether it is in
// a place for reading only, differ), or is protected when the approval saw it was not, `fn` is not run and AGAIN is
// given, so no question is ever asked while the lock is held. Without a lock, `fn` runs at once, as before.
async function lastPart<T>(
  ctx: ToolContext,
  p: string,
  looked: { real?: string; outside: boolean; readOnly?: boolean },
  part: string | undefined,
  fn: () => Promise<T>,
): Promise<T | typeof AGAIN> {
  if (!ctx.locked) return fn();
  return ctx.locked(async () => {
    const now = await ctx.workspace.resolve(p);
    const moved = now.real !== looked.real || now.outside !== looked.outside || (now.readOnly ?? false) !== (looked.readOnly ?? false);
    if (moved || (part === undefined && protectedOf(ctx, now.real, now.linked) !== undefined)) return AGAIN;
    return fn();
  }, ctx.signal);
}

// The write, between the lead's file copies' two calls when the session takes copies (release 9 plan, step 12): the
// first may refuse it (Q20 (a)); taking the copy can take long enough for a stop to come, so the stop is checked again
// after it, and a stop then writes nothing and says the write never began (rev 3); the second is told the fingerprint
// of the bytes written, as the workspace writes the text as UTF-8, or that the write threw. A write made inside the
// project, `outside` as the workspace's resolve gave it, then says files may have changed (release 11 plan, step 15).
async function written(ctx: ToolContext, abs: string, text: string, outside: boolean): Promise<void> {
  const c = await ctx.changing?.(abs);
  if (c?.refused !== undefined) throw new Error(c.refused);
  if (ctx.signal?.aborted) {
    c?.ended("never");
    ctx.signal.throwIfAborted();
  }
  try {
    await ctx.workspace.writeText(abs, text);
  } catch (err) {
    c?.ended("threw");
    throw err;
  }
  c?.ended({ sha256: createHash("sha256").update(text, "utf8").digest("hex") });
  if (!outside) ctx.mayHaveChanged?.();
}

// The file with the edit made, or why it cannot be. read_file hides \r, so when the text as sent is not
// found in a file with Windows line endings, its \n is tried as \r\n.
function edited(text: string, p: string, old_text: string, new_text: string): string {
  // Bytes that are not UTF-8 read back as U+FFFD, and writing the text back would destroy them.
  if (text.includes("�")) throw new Error(`${p} is not UTF-8 text, so edit_file would damage it`);
  // The text as sent first: a file can mix both endings, and its \n part must stay editable.
  const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
  const times = (s: string) => text.split(s).length - 1;
  const exact = times(old_text) > 0 || !text.includes("\r\n");
  const [from, to] = exact ? [old_text, new_text] : [crlf(old_text), crlf(new_text)];
  const count = times(from);
  if (count === 0) throw new Error(`old_text was not found in ${p}${text.includes("\r\n") ? " (the file uses CRLF line endings in places)" : ""}`);
  if (count > 1) throw new Error(`old_text appears ${count} times in ${p}; include more surrounding text so it is unique`);
  return text.replace(from, () => to);
}
