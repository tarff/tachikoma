// The helper: what the box's Workspace (boxWorkspace.ts) runs in the box, by the box's own Node, to resolve, read, write,
// find and search there (release 7 design, "Nothing on the host opens a path in the box's folder while the box
// runs"; plan, Task 13). Its function's own source is sent with each call, so it stands alone: it uses nothing from
// outside the function but its arguments, takes Node's modules from the `require` it is given, and gets the `ignore`
// library as given. Only types are imported, which go. tsx adds a `__name(...)` call for each named function in it,
// which the call's code defines (boxWorkspace.ts, helperCode).
//
// Each answer is what the same code on the host gives (files.ts, search.ts, git.ts), but that every path
// whose real place leaves the root is refused, as in the box there is no question to allow it (design, "A path outside
// it is refused"). Tachikoma's data folder, its settings files and other programs' environments are not in the box, so
// they are not checked for.

type Fs = typeof import("node:fs");
type Path = typeof import("node:path");
type Rules = { base: string; rules: { test(p: string): { ignored: boolean; unignored: boolean } } }[];
// The `ignore` library's factory, as its index.js exports it.
export type Ignore = () => { add(text: string): Rules[number]["rules"] };

// Release 9 plan, step 10: local.ts's answers (Seen, Looked, Skipped), written out again here, as this file imports
// nothing of the project's (the helper's text test builds it alone); what a swap expects (local.ts's swapIn); and a
// folder a swap's walk made, with its identity.
type Seen =
  | { kind: "file"; real: string; folder: string; file: string; names: number; sha256: string; mode: number }
  | { kind: "absent"; real: string; folder?: string };
type Looked = Seen | { kind: "link" | "other"; at: string };
type Skipped = { kind: "skipped"; why: "link" | "other" | "folder" | "replaced" | "names" | "changed" | "staged"; at?: string };
// `exec`: the executable bit expected of the target (release 12b plan, step 13).
type Expect = { folder?: string; file?: { id: string; sha256: string; exec?: boolean } };
export type Made = { folder: string; id: string };

// Release 12b plan, step 13: the swap's finish is two requests. `swapCheck` sets the new file's bits, checks its bytes
// and gives back its fingerprint (`Read`); `swapEnd`, sent after the caller has had that, checks the target and that the
// new file is still the one given back (its `staged`), then renames. `swapStart`'s `bytes.exec`: the bit to set.
export type Request = { root: string } & (
  | { op: "resolve" | "readText"; path: string }
  | { op: "writeText"; path: string; content: string }
  | { op: "find"; path: string; pattern: string }
  | { op: "search"; path: string; pattern: string; glob?: string; cap: number; binaryBytes: number; lineCut: number }
  | { op: "branch" }
  | { op: "look"; path: string }
  | { op: "copyOut"; path: string; expect?: { folder: string; file: string } }
  | { op: "swapStart"; path: string; bytes?: { mode: number; exec?: boolean }; expect: Expect }
  | { op: "swapCheck"; path: string; expect: Expect; folder?: string; staged: { path: string; file: string; sha256: string }; mode?: number; made: Made[] }
  | { op: "swapEnd"; path: string; expect: Expect; folder?: string; staged?: { path: string; file: string; sha256: string; mode: number }; made: Made[] }
  | { op: "swapDrop"; staged?: string; file?: string; made: Made[] }
  | { op: "unstage"; staged?: string; file?: string; made: Made[] }
  | { op: "tree" }
  | { op: "takeMany"; paths: string[]; limit: number; expect?: ({ folder: string; file: string } | null)[] }
  | { op: "lookMany"; paths: string[] }
  | { op: "startMany"; files: { path: string; bytes?: { mode: number; exec?: boolean }; expect: Expect }[] }
  | { op: "checkMany"; files: Omit<Check, "made">[] }
  | { op: "finishMany"; files: Omit<End, "made">[] }
  | { op: "unmakeMany"; files: { path: string; missing: string }[] }
  | { op: "putMany"; files: { path: string; mode: number }[]; limit: number }
);
// The one-file finish's two requests, as the batched jobs give them (the fast-merge plan, step 4).
type Check = { path: string; expect: Expect; folder?: string; staged: { path: string; file: string; sha256: string }; mode?: number; made: Made[] };
type End = { path: string; expect: Expect; folder?: string; staged?: { path: string; file: string; sha256: string; mode: number }; made: Made[] };
// Release 12b plan, step 8: workspace.ts's TreeEntry, written out again here, as above.
export type TreeEntry =
  | { path: string; kind: "folder" | "other" }
  | { path: string; kind: "file"; size: number; exec: boolean }
  | { path: string; kind: "link"; target: string };

// What a copy out's check gives when the file is there to copy: the host's answer (local.ts's Seen) but for the
// fingerprint, which comes with the raw program's bytes, and `abs`, the tidied path that program is to open.
export type Opened = { kind: "open"; abs: string; real: string; folder: string; file: string; names: number; mode: number };
// What a swap's start gives when the swap goes on: `abs`, the tidied path; `folder`, its folder's identity as the check
// before staging saw it; `staged`, the new file for the raw program to make, and `mode`, the bits it is to have; `made`,
// the folders the walk made.
export type Started = { kind: "started"; abs: string; folder?: string; staged?: string; mode?: number; made: Made[] };
// What the finish's first request gives when the swap goes on: the new file's identity, the SHA-256 of its bytes and
// its permission bits, read back once the bits are set (workspace.ts, Staged).
export type Read = { kind: "read"; file: string; sha256: string; mode: number };

// `out`: where the batched take writes its stream (release 12b plan, step 25b), the program's own output in the box; a
// test gives its own. `input`: where the batched swap's finish reads its "go" messages (the fast-merge plan, step 4),
// the program's own input in the box; a test gives its own.
export function helper(request: Request, ignore: Ignore, require: NodeJS.Require, out: NodeJS.WritableStream = process.stdout, input: NodeJS.ReadableStream = process.stdin): unknown {
  const fs: Fs = require("node:fs");
  const path: Path = require("node:path");
  const crypto: typeof import("node:crypto") = require("node:crypto");
  const { root } = request;
  const base = fs.realpathSync.native(root);
  const posix = (p: string) => p.split(path.sep).join("/");
  const leaves = (rel: string) => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  // Where `p` really leads, as files.ts's realTarget works it out: parts not made yet are added back onto the deepest
  // part that is. Refused when that leaves the root, or when a link on the way leads nowhere, as writing through it could
  // make its missing target, wherever that is.
  const place = (p: string): { abs: string; real: string } => {
    const abs = path.resolve(root, p);
    let existing = abs;
    const rest: string[] = [];
    while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
      if (fs.lstatSync(existing, { throwIfNoEntry: false })) throw new Error(`${abs} goes through a link that leads nowhere, which the sandbox never opens`);
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    const real = path.join(fs.realpathSync.native(existing), ...rest);
    if (leaves(path.relative(base, real))) throw new Error(`${abs} is outside the project, which the sandbox never opens`);
    return { abs, real };
  };

  // search.ts's rulesIn, ignored and walk.
  const rulesIn = (folder: string): Rules => {
    const file = path.join(folder, ".gitignore");
    try {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
      return [{ base: folder, rules: ignore().add(fs.readFileSync(file, "utf8")) }];
    } catch {
      return [];
    }
  };
  const ignored = (rules: Rules, abs: string, folder: boolean) => {
    let out = false;
    for (const r of rules) {
      const t = r.rules.test(posix(path.relative(r.base, abs)) + (folder ? "/" : ""));
      if (t.ignored) out = true;
      else if (t.unignored) out = false;
    }
    return out;
  };
  const walk = (folder: string, rules: Rules, out: string[]): void => {
    const here = [...rules, ...rulesIn(folder)];
    let entries: import("node:fs").Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => byName(a.name, b.name))) {
      const abs = path.join(folder, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (e.name !== ".git" && !ignored(here, abs, true)) walk(abs, here, out);
      } else if (e.isFile() && !ignored(here, abs, false)) out.push(abs);
    }
  };
  // search.ts's filesIn: the files under `start`, with the .gitignore rules from the root down.
  const files = (start: string): string[] => {
    const { real } = place(start);
    const rules: Rules = [];
    let folder = base;
    for (const part of path.relative(base, real).split(path.sep).filter(Boolean)) {
      rules.push(...rulesIn(folder));
      folder = path.join(folder, part);
    }
    if (fs.statSync(real).isFile()) return ignored(rules, real, false) ? [] : [real];
    const out: string[] = [];
    walk(real, rules, out);
    return out;
  };
  const shown = (real: string) => posix(path.relative(base, real));

  // Release 9 plan, step 10: local.ts's exact-byte jobs, the same code giving the same answers, but that a path leaving
  // the root is refused, as above, and that the bytes a copy out or a swap moves are the raw program's
  // (boxWorkspace.ts, RAW): the walk and every check are here. Each tidies its path once, as local.ts's do.
  const fsp = fs.promises;
  type Entry = "file" | "folder" | "link" | "other";
  type Walked = { kind: "link"; at: string } | { kind: "other"; at: string } | { kind: "missing"; folder: string; path: string } | { kind: "here"; folder: string; name: string; entry?: Entry };
  const id = (st: import("node:fs").BigIntStats) => `${st.dev}:${st.ino}`;
  const idOf = async (p: string) => id(await fsp.stat(p, { bigint: true }));
  const realOf = (folder: string, abs: string) => path.join(fs.realpathSync.native(folder), path.relative(folder, abs));
  const gone = (err: NodeJS.ErrnoException): undefined => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
    throw err;
  };
  const leftover = (name: string) => `${name}.tachikoma-restore.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const LEFTOVER = /^.+\.tachikoma-restore\.\d+\.[0-9a-f]{8}\.tmp$/; // a name leftover gives, for unstage
  // local.ts's entryOf: a name not listed exactly, where something is there, is the one listed entry that is that same
  // thing, by lstat's identity, named as the folder lists it (step 11's review, round 2); else "other", never nothing.
  const entryOf = async (folder: string, name: string): Promise<{ entry: Entry; name: string } | undefined> => {
    const listed = await fsp.readdir(folder, { withFileTypes: true });
    const typeOf = (e: import("node:fs").Dirent): Entry => (e.isSymbolicLink() ? "link" : e.isDirectory() ? "folder" : e.isFile() ? "file" : "other");
    const e = listed.find((d) => d.name === name);
    if (e) return { entry: typeOf(e), name };
    const there = await fsp.lstat(path.join(folder, name), { bigint: true }).catch(gone);
    if (!there) return undefined;
    const same: import("node:fs").Dirent[] = [];
    for (const d of listed) {
      // Any entry that cannot be read could be another name of the same file: "other", never a throw, as local.ts's
      // (step 11's review, rounds 3 and 4).
      const st = await fsp.lstat(path.join(folder, d.name), { bigint: true }).catch(() => undefined);
      if (!st) return { entry: "other", name };
      if (id(st) === id(there)) same.push(d);
    }
    return same.length === 1 ? { entry: typeOf(same[0]!), name: same[0]!.name } : { entry: "other", name };
  };
  // local.ts's walk, from the root only.
  const walkTo = async (abs: string, make?: Made[]): Promise<Walked> => {
    const parts = path.relative(root, abs).split(path.sep).filter(Boolean);
    if (leaves(path.relative(root, abs))) throw new Error(`${abs} is outside the project, which the sandbox never opens`);
    if (parts.length === 0) return { kind: "other", at: abs };
    let folder = root;
    for (const [i, name] of parts.entries()) {
      let found = await entryOf(folder, name);
      if (i === parts.length - 1) return { kind: "here", folder, name: found?.name ?? name, entry: found?.entry };
      let ours = false;
      if (found === undefined) {
        const at = path.join(folder, name);
        if (!make) return { kind: "missing", folder: at, path: path.join(at, ...parts.slice(i + 1)) };
        ours = await fsp.mkdir(at).then(
          () => true,
          (err: NodeJS.ErrnoException) => {
            if (err.code !== "EEXIST") throw err;
            return false;
          },
        );
        found = await entryOf(folder, name);
      }
      const entry = found?.entry;
      const at = path.join(folder, found?.name ?? name);
      if (entry === "link") return { kind: "link", at };
      if (entry !== "folder") return { kind: "other", at };
      if (ours) make!.push({ folder: at, id: await idOf(at) });
      folder = at;
    }
    return { kind: "other", at: abs };
  };
  const unmake = async (made: Made[]): Promise<void> => {
    for (const m of [...made].reverse()) {
      try {
        if ((await entryOf(path.dirname(m.folder), path.basename(m.folder)))?.entry !== "folder" || (await idOf(m.folder)) !== m.id) return;
        await fsp.rmdir(m.folder);
      } catch {
        return;
      }
    }
  };
  // `flags`: how the file is opened; the batched take's open adds the no-follow flag (step 25b).
  const opened = async (file: string, flags: string | number = "r"): Promise<{ handle: import("node:fs/promises").FileHandle; st: import("node:fs").BigIntStats } | undefined> => {
    const was = await fsp.lstat(file, { bigint: true }).catch(gone);
    if (!was?.isFile()) return undefined;
    const handle = await fsp.open(file, flags).catch(gone);
    if (!handle) return undefined;
    const st = await handle.stat({ bigint: true });
    if (st.dev === was.dev && st.ino === was.ino) return { handle, st };
    await handle.close();
    return undefined;
  };
  const streamed = async (from: import("node:fs/promises").FileHandle): Promise<string> => {
    const hash = crypto.createHash("sha256");
    for await (const chunk of from.createReadStream({ autoClose: false, start: 0 }) as AsyncIterable<Buffer>) hash.update(chunk);
    return hash.digest("hex");
  };
  const seenFile = (real: string, folder: string, st: import("node:fs").BigIntStats, sha256: string): Seen => ({
    kind: "file",
    real,
    folder,
    file: id(st),
    names: Number(st.nlink),
    sha256,
    mode: Number(st.mode & 0o777n),
  });
  const judge = async (w: Walked, expect: Expect, staged: string | undefined, hash: boolean): Promise<Skipped | { kind: "ok"; folder?: string; present: boolean; mode?: number }> => {
    if (w.kind === "link" || w.kind === "other") return { kind: "skipped", why: w.kind, at: w.at };
    if (w.kind === "missing") {
      if (expect.folder !== undefined || staged !== undefined) return { kind: "skipped", why: "folder" };
      return expect.file ? { kind: "skipped", why: "changed" } : { kind: "ok", present: false };
    }
    const folder = await idOf(w.folder);
    if ((expect.folder !== undefined && folder !== expect.folder) || (staged !== undefined && folder !== staged)) return { kind: "skipped", why: "folder" };
    const abs = path.join(w.folder, w.name);
    if (w.entry === undefined) return expect.file ? { kind: "skipped", why: "changed" } : { kind: "ok", folder, present: false };
    if (w.entry !== "file") return { kind: "skipped", why: w.entry === "link" ? "link" : "other", at: abs };
    // A file where none was expected is another file (the final review, the user's choice).
    if (!expect.file) return { kind: "skipped", why: "replaced" };
    const st = await fsp.lstat(abs, { bigint: true }).catch(gone);
    if (!st?.isFile()) return { kind: "skipped", why: "changed" };
    if (id(st) !== expect.file.id) return { kind: "skipped", why: "replaced" };
    if (st.nlink > 1n) return { kind: "skipped", why: "names" };
    const mode = Number(st.mode & 0o777n);
    // The executable bit expected, when given, where the system has the bit (local.ts's judge; release 12b plan, step 13).
    if (expect.file.exec !== undefined && process.platform !== "win32" && ((mode & 0o100) !== 0) !== expect.file.exec) return { kind: "skipped", why: "changed" };
    if (!hash) return { kind: "ok", folder, present: true, mode };
    const seen = await opened(abs);
    if (!seen) return { kind: "skipped", why: "replaced" };
    try {
      if (id(seen.st) !== expect.file.id) return { kind: "skipped", why: "replaced" };
      if ((await streamed(seen.handle)) !== expect.file.sha256) return { kind: "skipped", why: "changed" };
    } finally {
      await seen.handle.close();
    }
    return { kind: "ok", folder, present: true, mode };
  };

  // local.ts's look.
  const look = async (given: string): Promise<Looked> => {
    const abs = path.resolve(given);
    const w = await walkTo(abs);
    if (w.kind === "link" || w.kind === "other") return w;
    if (w.kind === "missing") return { kind: "absent", real: realOf(path.dirname(w.folder), w.path) };
    const folder = await idOf(w.folder);
    const file = path.join(w.folder, w.name); // as its folder lists it, from here on
    const real = realOf(w.folder, file);
    if (w.entry === undefined) return { kind: "absent", real, folder };
    if (w.entry !== "file") return { kind: w.entry === "link" ? "link" : "other", at: file };
    const seen = await opened(file);
    if (!seen) return { kind: "other", at: file };
    try {
      return seenFile(real, folder, seen.st, await streamed(seen.handle));
    } finally {
      await seen.handle.close();
    }
  };
  // local.ts's copyOut up to its copy: the walk and the checks, the file opened and found the one walked to (and the one
  // `expect` names), then closed; the raw program opens it again, and the host keeps its bytes only if that program
  // opened this same file.
  const copyOut = async (given: string, expect?: { folder: string; file: string }): Promise<Seen | Skipped | Opened> => {
    const abs = path.resolve(given);
    const w = await walkTo(abs);
    if (w.kind === "link" || w.kind === "other") return { kind: "skipped", why: w.kind, at: w.at };
    if (w.kind === "missing") return expect ? { kind: "skipped", why: "folder" } : { kind: "absent", real: realOf(path.dirname(w.folder), w.path) };
    const folder = await idOf(w.folder);
    if (expect && folder !== expect.folder) return { kind: "skipped", why: "folder" };
    // As its folder lists it, which the raw program then opens.
    const listed = path.join(w.folder, w.name);
    const real = realOf(w.folder, listed);
    if (w.entry === undefined) return { kind: "absent", real, folder };
    if (w.entry !== "file") return { kind: "skipped", why: w.entry === "link" ? "link" : "other", at: listed };
    const seen = await opened(listed);
    if (!seen) return { kind: "skipped", why: "replaced" };
    try {
      if (expect && id(seen.st) !== expect.file) return { kind: "skipped", why: "replaced" };
      const { file, names, mode } = seenFile(real, folder, seen.st, "") as Extract<Seen, { kind: "file" }>;
      return { kind: "open", abs: listed, real, folder, file, names, mode };
    } finally {
      await seen.handle.close();
    }
  };
  // local.ts's withExec: `mode` with the executable bit set or cleared as Tachikoma's merge does, or as it is.
  const withExec = (mode: number, exec: boolean | undefined): number => {
    if (exec === undefined) return mode;
    const plain = mode & ~0o111;
    return exec ? plain | 0o100 | ((plain & 0o044) >> 2) : plain;
  };
  // local.ts's swapIn up to its staging: the walk (making missing folders, as there), the check before staging, and the
  // new file's name and bits; the raw program then makes and writes it. A skip removes the folders this walk made.
  // `free`: the batched start's (the fast-merge plan, step 4), a name at which something already is refused and
  // another picked.
  const swapStart = async (given: string, bytes: { mode: number; exec?: boolean } | undefined, expect: Expect, free = false): Promise<Started | Skipped> => {
    const abs = path.resolve(given);
    const made: Made[] = [];
    let done = false;
    try {
      const first = await walkTo(abs, bytes !== undefined && expect.folder === undefined ? made : undefined);
      const was = await judge(first, expect, undefined, false);
      if (was.kind === "skipped") return was;
      let staged = bytes && first.kind === "here" ? path.join(first.folder, leftover(first.name)) : undefined;
      while (free && staged && first.kind === "here" && (await fsp.lstat(staged).catch(gone))) staged = path.join(first.folder, leftover(first.name));
      done = true;
      return { kind: "started", abs, folder: was.folder, staged, mode: staged ? withExec(was.mode ?? bytes!.mode, bytes!.exec) : undefined, made };
    } finally {
      if (!done) await unmake(made);
    }
  };
  // The rest of local.ts's swapIn, after the raw program's write, in two requests (release 12b plan, step 13), so the
  // caller can log the new file's fingerprint before anything is moved. Each first makes sure the new file is still the
  // very file that program made (`reopened`). Any failed check, in either, removes the new file and the folders the
  // start made, as there (`dropped`).
  //
  // The new file opened again when it is still the very file the raw program made; else why the swap skips: gone, or
  // another, its folder may have been swapped away with it, which the last check names, as the host's swap, which holds
  // no handle on it, does.
  const reopened = async (r: { path: string; expect: Expect; folder?: string; staged: { path: string; file: string } }) => {
    const seen = await opened(r.staged.path);
    if (seen && id(seen.st) === r.staged.file) return seen;
    await seen?.handle.close();
    const why = await judge(await walkTo(r.path), r.expect, r.folder, true);
    return why.kind === "skipped" ? why : ({ kind: "skipped", why: "staged" } as const);
  };
  // Only the new file, by its name, and only while it is still the very file the raw program made (Codex round 1,
  // point 6, the user's choice): another put at its name is left. A failure to remove it must not hide the one that got
  // here. Then the folders the start made.
  const dropped = async (staged: { path: string; file: string } | undefined, made: Made[]): Promise<void> => {
    if (staged) {
      const st = await fsp.lstat(staged.path, { bigint: true }).catch(() => undefined);
      if (st?.isFile() && id(st) === staged.file) await fsp.unlink(staged.path).catch(() => undefined);
    }
    await unmake(made);
  };
  // The first: the new file's bits set outright (not on Windows), its fingerprint checked against the one expected of
  // the bytes sent, and given back with its identity and bits as read back. The raw program made it readable by its
  // owner, so it opens whatever the bits; they are set on that open handle before it is read, which they no longer bar
  // (release 9 plan, step 10's review).
  const swapCheck = async (r: Check): Promise<Read | Skipped> => {
    let done = false;
    try {
      const seen = await reopened(r);
      if ("kind" in seen) return seen;
      try {
        if (process.platform !== "win32") {
          await seen.handle.chmod(r.mode!);
          await seen.handle.sync();
        }
        const sha256 = await streamed(seen.handle);
        if (sha256 !== r.staged.sha256) return { kind: "skipped", why: "staged" };
        const st = await seen.handle.stat({ bigint: true });
        done = true;
        return { kind: "read", file: id(st), sha256, mode: Number(st.mode & 0o777n) };
      } finally {
        await seen.handle.close();
      }
    } finally {
      if (!done) await dropped(r.staged, r.made);
    }
  };
  // The second: the new file still the one the first gave back, its bytes and bits as read then; then the last check,
  // with the folder the check before staging saw; then the rename, or the delete.
  const swapEnd = async (r: End): Promise<{ kind: "done" } | Skipped> => {
    let done = false;
    try {
      if (r.staged) {
        const seen = await reopened({ ...r, staged: r.staged });
        if ("kind" in seen) return seen;
        try {
          if (Number(seen.st.mode & 0o777n) !== r.staged.mode || (await streamed(seen.handle)) !== r.staged.sha256) return { kind: "skipped", why: "staged" };
        } finally {
          await seen.handle.close();
        }
      }
      const again = await walkTo(r.path);
      const last = await judge(again, r.expect, r.folder, true);
      if (last.kind === "skipped") return last;
      // The target as its folder lists it, so the rename keeps the listed name (step 11's review, round 2).
      const target = again.kind === "here" ? path.join(again.folder, again.name) : r.path;
      if (r.staged) await fsp.rename(r.staged.path, target);
      else if (last.present) await fsp.unlink(target);
      done = true;
      return { kind: "done" };
    } finally {
      if (!done) await dropped(r.staged, r.made);
    }
  };

  // Release 12b plan, step 8: local.ts's tree, from the root as given, so paths come back as /work paths. Each answer
  // is one reply, whole, as find's is.
  const tree = (): TreeEntry[] => {
    const out: TreeEntry[] = [];
    const targetOf = (at: string): string | undefined => {
      try {
        return fs.readlinkSync(at);
      } catch {
        return undefined;
      }
    };
    // An entry listed as a link that is none, and that lstat cannot read either (snapshot.ts, unreadable).
    const lstatOf = (at: string): import("node:fs").Stats | undefined => {
      try {
        return fs.lstatSync(at);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EACCES") return undefined;
        throw err;
      }
    };
    const into = (folder: string): void => {
      for (const d of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => byName(a.name, b.name))) {
        const at = path.join(folder, d.name);
        const target = d.isSymbolicLink() ? targetOf(at) : undefined;
        if (target !== undefined) {
          out.push({ path: at, kind: "link", target });
          continue;
        }
        const kind = d.isSymbolicLink() ? lstatOf(at) : d;
        if (kind?.isDirectory()) {
          out.push({ path: at, kind: "folder" });
          into(at);
        } else if (kind?.isFile()) {
          const st = fs.lstatSync(at);
          out.push({ path: at, kind: "file", size: st.size, exec: (st.mode & 0o100) !== 0 });
        } else out.push({ path: at, kind: "other" });
      }
    };
    into(root);
    return out;
  };

  // Release 12b plan, step 25b: the batched take. Each listed file is one record on `out`, in the list's order: "R" and
  // its position; then "S", skipped; or "E" and an error footer, the file not opened or read for another reason; or its
  // bytes, each piece "P" and its length first, then "Z", then "F" and a footer with the file's identity and the SHA-256
  // of the bytes sent, or "X" and an error footer when a read failed after some bytes. Every length is four bytes, high
  // byte first. After an error record nothing more is sent, and the job fails with that error; after the last record
  // comes "Q". A file is walked to as copyOut walks to it, then opened with no link followed at its name and found the
  // file walked to (opened), and its bytes come from that one handle. A link or something else on its way or at its
  // name, and the path found gone at any point before its bytes start ("not there", "not a folder", or a link at the
  // open), skip that file alone. No piece or footer is longer than `limit`, the host's own size for a file read stream's
  // pieces, nor a piece longer than this Node's; an error message too long is cut to fit. Each write is waited for, so
  // a file is read no faster than the host takes its bytes. `expect`, per path when given (the fast-merge plan, step
  // 4): the parent folder's and the file's identity, a file skipped whose folder after its walk, or whose opened file,
  // is not the one expected, as copyOut skips it.
  const takeMany = async (paths: string[], limit: unknown, expect?: ({ folder: string; file: string } | null)[]): Promise<null> => {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) throw new Error("takeMany needs a size limit that is a whole number above zero");
    const send = (b: Buffer) => new Promise<void>((done, fail) => out.write(b, (err) => (err ? fail(err) : done())));
    const sized = (m: string, n: number) => {
      const b = Buffer.alloc(5);
      b.write(m, 0, "latin1");
      b.writeUInt32BE(n, 1);
      return b;
    };
    const footer = (m: string, value: object) => {
      const text = Buffer.from(JSON.stringify(value), "utf8");
      return Buffer.concat([sized(m, text.length), text]);
    };
    const failed = (m: string, err: NodeJS.ErrnoException) => {
      const code = typeof err?.code === "string" ? { code: err.code } : {};
      let error = String(err?.message ?? err);
      let text = footer(m, { error, ...code });
      while (text.length - 5 > limit && error.length > 0) {
        error = error.slice(0, Math.max(0, error.length - Math.max(1, text.length - 5 - limit)));
        text = footer(m, { error, ...code });
      }
      return text;
    };
    const noFollow = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    for (const [at, given] of paths.entries()) {
      await send(sized("R", at));
      let seen: Awaited<ReturnType<typeof opened>>;
      const want = expect?.[at];
      try {
        const w = await walkTo(path.resolve(given));
        const placed = w.kind === "here" && w.entry === "file" && (!want || (await idOf(w.folder)) === want.folder);
        seen = placed ? await opened(path.join(w.folder, w.name), noFollow) : undefined;
        if (seen && want && id(seen.st) !== want.file) {
          await seen.handle.close();
          seen = undefined;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP") {
          await send(failed("E", err as NodeJS.ErrnoException));
          throw err;
        }
      }
      if (!seen) {
        await send(Buffer.from("S", "latin1"));
        continue;
      }
      const { handle, st } = seen;
      try {
        const hash = crypto.createHash("sha256");
        try {
          for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 }) as AsyncIterable<Buffer>) {
            hash.update(chunk);
            for (let o = 0; o < chunk.length; o += limit) {
              const piece = chunk.subarray(o, o + limit);
              await send(Buffer.concat([sized("P", piece.length), piece]));
            }
          }
        } catch (err) {
          await send(Buffer.concat([Buffer.from("Z", "latin1"), failed("X", err as NodeJS.ErrnoException)]));
          throw err;
        }
        await send(Buffer.concat([Buffer.from("Z", "latin1"), footer("F", { file: id(st), sha256: hash.digest("hex") })]));
      } finally {
        await handle.close();
      }
    }
    await send(Buffer.from("Q", "latin1"));
    return null;
  };
  // The batched look: each path's look, with its position (`position`, as a look's own `at` is a path); a look that
  // fails gives that path its error and code.
  const lookMany = async (paths: string[]): Promise<object[]> => {
    const answers: object[] = [];
    for (const [position, given] of paths.entries()) {
      try {
        answers.push({ position, ...(await look(given)) });
      } catch (err) {
        const { message, code } = err as NodeJS.ErrnoException;
        answers.push({ position, kind: "error", error: String(message ?? err), ...(typeof code === "string" ? { code } : {}) });
      }
    }
    return answers;
  };

  // The fast-merge plan, step 4: the batched swap, built from the one-file start, check and finish, which in a batch
  // are given no folders to remove, so one file's failure never removes a folder another's new file is in. Start many
  // and check many answer a list, each answer with its position, and stop at the first file skipped or failed; a file's
  // own failure is its answer, with its error and code. Start many's answer holds every started file's new file's name
  // and the folders its start made; the start that skips or fails removes its own, as the one-file start does.
  const failure = (err: unknown) => {
    const { message, code } = err as NodeJS.ErrnoException;
    return { kind: "error", error: String(message ?? err), ...(typeof code === "string" ? { code } : {}) };
  };
  const listed = async <T extends { path: string }>(files: T[], one: (f: T) => Promise<{ kind: string }>, going: string): Promise<object[]> => {
    const answers: object[] = [];
    for (const [position, f] of files.entries()) {
      let answer: { kind: string };
      try {
        answer = await one(f);
      } catch (err) {
        answer = failure(err);
      }
      answers.push({ position, ...answer });
      if (answer.kind !== going) break;
    }
    return answers;
  };
  // The finish, a conversation: its files come with the request, and each "go" on `input`, one JSON line naming the
  // next file's position, has that file's one-file finish run and answered on `out`, one JSON line with its position:
  // done, skipped with why, or its error. No file is run without its "go"; it ends when its input ends, and after a skip
  // or an error it answers nothing more and ends. A "go" out of place fails the job.
  const finishMany = async (files: Omit<End, "made">[]): Promise<null> => {
    const send = (line: string) => new Promise<void>((done, fail) => out.write(`${line}\n`, (err) => (err ? fail(err) : done())));
    let next = 0;
    let held = "";
    for await (const chunk of input as AsyncIterable<Buffer | string>) {
      held += String(chunk);
      for (let nl = held.indexOf("\n"); nl >= 0; nl = held.indexOf("\n")) {
        const line = held.slice(0, nl);
        held = held.slice(nl + 1);
        const go = (JSON.parse(line) as { go?: unknown }).go;
        if (go !== next || next >= files.length) throw new Error(`the finish was sent a go out of place: ${line}`);
        let answer: { kind: string };
        try {
          answer = await swapEnd({ ...files[next]!, made: [] });
        } catch (err) {
          answer = failure(err);
        }
        await send(JSON.stringify({ position: next, ...answer }));
        next++;
        if (answer.kind !== "done") return null;
      }
    }
    return null;
  };
  // The removal of folders by path, for a batched start whose answer was lost: per file, from its own folder up to the
  // topmost one found missing, each only while a real, empty folder with no link on the way; one not there is passed
  // over, and the first that cannot be removed ends that file's climb, as the host's recovery climbs (merge.ts).
  const unmakeMany = async (files: { path: string; missing: string }[]): Promise<null> => {
    for (const f of files) {
      const parts = path.relative(root, path.resolve(f.path)).split(path.sep);
      const top = path.relative(root, path.resolve(f.missing)).split(path.sep).length;
      for (let i = parts.length - 1; i >= top; i--) {
        const w = await walkTo(path.join(root, ...parts.slice(0, i)));
        if (w.kind === "missing") continue;
        if (w.kind !== "here") break;
        if (w.entry === undefined) continue;
        if (w.entry !== "folder") break;
        if (!(await fsp.rmdir(path.join(w.folder, w.name)).then(() => true, () => false))) break;
      }
    }
    return null;
  };
  // Release 12d plan, step 5: the bytes stream, a merge's new files' bytes in one call. Its files come with the request,
  // each a new file's name and bits, by position; its input is one record per file, in order, with the take's marks and
  // number form: "R" and the file's position, each piece "P" and its length first, then "Z". A file is made only when
  // its record starts, as the raw program makes it (boxWorkspace.ts, RAW): never over a name already there, no link
  // followed at its name, the bits asked for plus the owner's read and write. Each file is answered on `out`, one JSON
  // line with its position, no longer than `limit` with its newline (an error message too long is cut to fit, as the
  // take's is): made, with its identity and the SHA-256 of the bytes written, only after its "Z", once flushed and
  // closed; taken, when something was at the name at the create, and not made, when the create failed for another
  // reason, each with the create's error and its code; failed, when a write, flush or close failed once the file was
  // made, with the error and its code and the file's identity when it can be read. The last three come at once, and
  // after them it makes nothing more, reads nothing more, and ends. It ends when its input ends between records.
  // A position out of place, a piece over the limit, bytes after the last file, a mark it does not know and input that
  // ends inside a record fail the job; a file being written then is answered failed first. The file's handle is closed
  // on every way out.
  const putMany = async (files: { path: string; mode: number }[], limit: unknown): Promise<null> => {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) throw new Error("putMany needs a size limit that is a whole number above zero");
    const answer = (value: { position: number; kind: string; file?: string; sha256?: string }, err?: unknown) => {
      const { message, code } = (err ?? {}) as NodeJS.ErrnoException;
      let error = err === undefined ? undefined : String(message ?? err);
      const line = () => Buffer.from(`${JSON.stringify(error === undefined ? value : { ...value, error, ...(typeof code === "string" ? { code } : {}) })}\n`, "utf8");
      let text = line();
      while (text.length > limit && error) {
        error = error.slice(0, Math.max(0, error.length - Math.max(1, text.length - limit)));
        text = line();
      }
      return new Promise<void>((done, fail) => out.write(text, (e) => (e ? fail(e) : done())));
    };
    const k = fs.constants;
    const flags = k.O_WRONLY | k.O_CREAT | k.O_EXCL | (k.O_NOFOLLOW ?? 0);
    const [R, P, Z] = [0x52, 0x50, 0x5a]; // "R", "P" and "Z"
    type Open = { position: number; handle: import("node:fs/promises").FileHandle; hash: import("node:crypto").Hash; closing?: Promise<void> };
    let file: Open | undefined;
    const shut = (f: Open) => (f.closing ??= f.handle.close());
    // A file made, then failed: its identity read when it can be (`known`, read before a close that failed), the file
    // closed, then answered.
    const failed = async (f: Open, err: unknown, known?: string) => {
      const at = known ?? (await f.handle.stat({ bigint: true }).then(id, () => undefined));
      await shut(f).catch(() => undefined);
      file = undefined;
      await answer({ position: f.position, kind: "failed", ...(at === undefined ? {} : { file: at }) }, err);
    };
    // Garbled input inside a file's record: the file answered failed first, then the error the job is refused with.
    const refused = async (f: Open, message: string) => {
      const err = new Error(message);
      await failed(f, err);
      return err;
    };
    // A file's "Z": flushed, its identity read, closed, then answered made; else failed. Whether the stream goes on.
    const ended = async (f: Open): Promise<boolean> => {
      let at: string | undefined;
      try {
        await f.handle.sync();
        at = id(await f.handle.stat({ bigint: true }));
        await shut(f);
      } catch (err) {
        await failed(f, err, at);
        return false;
      }
      file = undefined;
      await answer({ position: f.position, kind: "made", file: at, sha256: f.hash.digest("hex") });
      return true;
    };
    let next = 0;
    let held: Buffer = Buffer.alloc(0);
    try {
      for await (const chunk of input as AsyncIterable<Buffer>) {
        held = held.length > 0 ? Buffer.concat([held, chunk]) : chunk;
        while (held.length > 0) {
          if (!file) {
            if (next >= files.length) throw new Error("putMany was sent bytes after its last file");
            if (held[0] !== R) throw new Error("putMany was sent something that is not a record");
            if (held.length < 5) break;
            const position = held.readUInt32BE(1);
            if (position !== next) throw new Error(`putMany was sent a file out of place: position ${position}, expected ${next}`);
            held = held.subarray(5);
            const { path: at, mode } = files[position]!;
            let handle: import("node:fs/promises").FileHandle;
            try {
              handle = await fsp.open(at, flags, process.platform === "win32" ? undefined : mode | k.S_IRUSR | k.S_IWUSR);
            } catch (err) {
              const taken = (err as NodeJS.ErrnoException).code === "EEXIST";
              await answer({ position, kind: taken ? "taken" : "notMade" }, err);
              return null;
            }
            file = { position, handle, hash: crypto.createHash("sha256") };
          } else if (held[0] === Z) {
            held = held.subarray(1);
            if (!(await ended(file))) return null;
            next++;
          } else {
            if (held[0] !== P) throw await refused(file, "putMany was sent something that is not a record");
            if (held.length < 5) break;
            const size = held.readUInt32BE(1);
            if (size > limit) throw await refused(file, `putMany was sent a piece longer than its limit: ${size} bytes`);
            if (held.length < 5 + size) break;
            const piece = held.subarray(5, 5 + size);
            held = held.subarray(5 + size);
            try {
              // Every byte, however few a write takes; a write that takes none fails the file.
              for (let o = 0; o < piece.length; ) {
                const { bytesWritten } = await file.handle.write(piece, o, piece.length - o);
                if (!(bytesWritten > 0)) throw new Error("putMany could not write any more of a file");
                o += bytesWritten;
              }
            } catch (err) {
              await failed(file, err);
              return null;
            }
            file.hash.update(piece);
          }
        }
      }
      if (file || held.length > 0) {
        const err = new Error("putMany's input ended inside a file's record");
        if (file) await failed(file, err);
        throw err;
      }
      return null;
    } finally {
      if (file) await shut(file).catch(() => undefined);
    }
  };

  switch (request.op) {
    case "resolve": {
      const { abs, real } = place(request.path);
      const typed = path.relative(root, abs);
      const rel = path.relative(base, real);
      const asTyped = process.platform === "win32" ? rel.toLowerCase() === typed.toLowerCase() : rel === typed;
      // files.ts's protectedOf: an existing file with more than one name (Task 16).
      const file = fs.statSync(real, { throwIfNoEntry: false });
      return { abs, outside: false, shown: asTyped ? abs : `${abs} (really ${real})`, real, linked: !!file?.isFile() && file.nlink >= 2 };
    }
    case "readText":
      return fs.readFileSync(place(request.path).abs, "utf8");
    case "writeText": {
      const { abs } = place(request.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, request.content, "utf8");
      return null;
    }
    case "find": {
      const glob = request.pattern.replaceAll("\\", "/");
      return files(request.path)
        .map(shown)
        .filter((rel) => path.posix.matchesGlob(rel, glob))
        .sort(byName);
    }
    // search.ts's searchIn and its worker's grep, with the same cap and cut, given by the host.
    case "search": {
      const { pattern, cap, binaryBytes, lineCut } = request;
      const name = request.glob?.replaceAll("\\", "/");
      const regex = new RegExp(pattern);
      const matches: { file: string; line: number; text: string }[] = [];
      let size = 0;
      let beyond = 0;
      for (const f of files(request.path)) {
        const file = shown(f);
        if (name && !path.posix.matchesGlob(name.includes("/") ? file : path.basename(f), name)) continue;
        let buf: Buffer;
        try {
          buf = fs.readFileSync(f);
        } catch {
          continue;
        }
        if (buf.subarray(0, binaryBytes).includes(0)) continue;
        buf
          .toString("utf8")
          .split(/\r?\n/)
          .forEach((text, i) => {
            if (!regex.test(text)) return;
            const cut = text.length > lineCut ? `${text.slice(0, lineCut)} [cut: ${text.length - lineCut} more characters]` : text;
            const line = `${file}:${i + 1}: ${cut}`;
            if (!beyond && size + line.length + 1 <= cap) {
              matches.push({ file, line: i + 1, text: cut });
              size += line.length + 1;
            } else beyond++;
          });
      }
      return { matches, beyond };
    }
    // git.ts's gitBranch, but only in the root itself, whose folders above are not in the box, and only where the
    // repository's files are in the root.
    case "branch": {
      try {
        const dotGit = place(".git").real;
        const kind = fs.statSync(dotGit, { throwIfNoEntry: false });
        if (!kind) return null;
        const gitDir = kind.isDirectory() ? dotGit : place(path.resolve(root, fs.readFileSync(dotGit, "utf8").replace(/^gitdir: /, "").trim())).real;
        const head = fs.readFileSync(place(path.join(gitDir, "HEAD")).real, "utf8").trim();
        return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : "HEAD";
      } catch {
        return null;
      }
    }
    case "look":
      return look(request.path);
    case "copyOut":
      return copyOut(request.path, request.expect);
    case "swapStart":
      return swapStart(request.path, request.bytes, request.expect);
    case "swapCheck":
      return swapCheck(request);
    case "swapEnd":
      return swapEnd(request);
    // A swap that went no further than its start, or whose raw write failed: the new file, when the raw program may
    // have made it, and the folders the start made, removed as a skip removes them. Once the finish's first request
    // has given back the new file's identity (`file`), that file only, as `dropped` removes it: another put at its
    // name is left (step 13's review).
    case "swapDrop":
      return (async () => {
        const { staged, file } = request;
        if (staged !== undefined && file !== undefined) await dropped({ path: staged, file }, request.made);
        else {
          if (staged) await fsp.unlink(staged).catch(() => undefined);
          await unmake(request.made);
        }
        return null;
      })();
    // local.ts's unstage: what a record of a swap in flight holds removed, the new file only by its exact name as its
    // folder lists it, a leftover's, with no link on the way, and the very file recorded when an identity is; then the
    // folders made (release 9 plan, step 13; step 10's proposal (a)).
    case "unstage": {
      const { staged, file } = request;
      return (async () => {
        if (staged !== undefined) {
          const abs = path.resolve(staged);
          const name = path.basename(abs);
          const w = await walkTo(abs);
          if (LEFTOVER.test(name) && w.kind === "here" && w.entry === "file" && w.name === name) {
            const at = path.join(w.folder, w.name);
            const st = await fsp.lstat(at, { bigint: true }).catch(gone);
            if (st?.isFile() && (file === undefined || id(st) === file)) await fsp.unlink(at).catch(gone);
          }
        }
        await unmake(request.made);
        return null;
      })();
    }
    case "tree":
      return tree();
    case "takeMany":
      return takeMany(request.paths, request.limit, request.expect);
    case "lookMany":
      return lookMany(request.paths);
    case "startMany":
      return listed(request.files, (f) => swapStart(f.path, f.bytes, f.expect, true), "started");
    case "checkMany":
      return listed(request.files, (f) => swapCheck({ ...f, made: [] }), "read");
    case "finishMany":
      return finishMany(request.files);
    case "unmakeMany":
      return unmakeMany(request.files);
    case "putMany":
      return putMany(request.files, request.limit);
  }
}
