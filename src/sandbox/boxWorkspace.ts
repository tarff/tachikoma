// The box's Workspace (release 7 design, "Nothing on the host opens a path in the box's folder while the box runs"; plan,
// Task 13): each operation is one `docker exec -i <box> node -e <loader>`, with the helper's code and the request on
// stdin, so the image need not change with each Tachikoma version. Docker is reached only through a DockerRun (choice
// 69).
import { createHash, type Hash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { MAX_TOOL_OUTPUT } from "../exec/executor.js";
import type { Looked, Seen, Skipped } from "../exec/local.js";
import type { Flight, Known, Left, LookFailed, Made, ManyFile, ManyKnown, ManyOutcome, ManyPoints, Match, Staged, Taken, TreeEntry, Unknown, Workspace } from "../exec/workspace.js";
import { BINARY_TEST_BYTES, LINE_CUT } from "../tools/search.js";
import { docker, type DockerRun, HostFileError } from "./docker.js";
import { BoxState, inGroup, NO_DOCKER, rawInGroup, talkInGroup } from "./executor.js";
import { helper, type Opened, type Read, type Request, type Started } from "./helper.js";

// What `node -e` runs in the box: it reads the call's JSON from stdin, {code, request}, runs the code with the request
// and Node's require, and writes one JSON answer, {ok} or {error, code}.
export const LOADER =
  'let s="";process.stdin.setEncoding("utf8").on("data",(d)=>{s+=d}).on("end",async()=>{let a;try{const{code,request}=JSON.parse(s);' +
  'a={ok:await new Function("request","require",code)(request,require)}}catch(e){a={error:String(e&&e.message||e),code:e&&e.code}}' +
  "process.stdout.write(JSON.stringify(a))})";

// The raw-byte program (release 9 plan, step 10, Q19 (a)), what `node -e` runs in the box for the bytes of a copy out or
// a swap: `node -e RAW out <file>` streams the file's bytes to stdout; `node -e RAW in <file> <bits>` makes the new file
// (never one already there) with those bits asked for, as local.ts's swapIn makes it, but with the owner's read and write
// added, so the helper's finish can open it to check it whatever the bits are (step 10's review: 0o200 or 0o000 would
// refuse that open, where the host checks through the handle it wrote with); the finish then sets the bits outright, on
// the handle it opened, before it reads. It writes stdin's bytes into it, flushed to disk. Its instructions are its
// arguments alone, and its pipes carry the bytes alone. It opens the one file
// with no link followed and checks nothing else: the walk and every check are the helper's. Its result is one JSON line on
// stderr, the identity of the file it opened and the SHA-256 of the bytes, {file, sha256}, or its error, {error, code},
// with exit code 1.
export const RAW =
  'const fs=require("node:fs"),k=fs.constants,[way,file,mode]=process.argv.slice(1),h=require("node:crypto").createHash("sha256");let bad=false;' +
  'const say=(a)=>process.stderr.write(JSON.stringify(a)+"\\n"),no=(e)=>{bad=true;process.exitCode=1;say({error:String(e&&e.message||e),code:e&&e.code})};' +
  'const id=(fd)=>{const s=fs.fstatSync(fd,{bigint:true});return s.dev+":"+s.ino};' +
  'try{if(way==="out"){const fd=fs.openSync(file,k.O_RDONLY|(k.O_NOFOLLOW||0)),at=id(fd);' +
  'fs.createReadStream("",{fd}).on("error",no).on("data",(d)=>h.update(d)).on("end",()=>bad||say({file:at,sha256:h.digest("hex")})).pipe(process.stdout)}' +
  'else{const fd=fs.openSync(file,k.O_WRONLY|k.O_CREAT|k.O_EXCL|(k.O_NOFOLLOW||0),process.platform==="win32"?undefined:Number(mode)|k.S_IRUSR|k.S_IWUSR);' +
  'process.stdin.on("data",(d)=>{if(bad)return;try{h.update(d);for(let o=0;o<d.length;)o+=fs.writeSync(fd,d,o)}catch(e){no(e);process.stdin.destroy()}})' +
  '.on("end",()=>{if(bad)return;try{fs.fsyncSync(fd);const at=id(fd);fs.closeSync(fd);say({file:at,sha256:h.digest("hex")})}catch(e){no(e)}})}}catch(e){no(e)}';

// The batched take's program (release 12b plan, step 25b): it runs the helper as LOADER does, but its stdout carries
// only the helper's stream (helper.ts, takeMany), so its answer is one JSON line on stderr, as the raw program's is:
// {done: true} with exit code 0, or {error, code} with exit code 1.
export const TAKE =
  'let s="";process.stdin.setEncoding("utf8").on("data",(d)=>{s+=d}).on("end",async()=>{let a;try{const{code,request}=JSON.parse(s);' +
  'await new Function("request","require",code)(request,require);a={done:true}}catch(e){process.exitCode=1;a={error:String(e&&e.message||e),code:e&&e.code}}' +
  'process.stderr.write(JSON.stringify(a)+"\\n")})';

// The batched swap's finish's program (the fast-merge plan, step 4): its input starts with a header, the header's length
// in four bytes, high byte first, then the call's JSON, {code, request}, read without waiting for the input to end; it
// runs the code as LOADER does, the rest of its input left for the helper's finish to read its "go" messages from. Its
// stdout carries only the finish's answers, so its own answer is one JSON line on stderr, as TAKE's is: {done: true}
// with exit code 0, or {error, code} with exit code 1.
export const TALK =
  'const s=process.stdin;let h=Buffer.alloc(0);const on=(d)=>{h=Buffer.concat([h,d]);if(h.length<4)return;const n=h.readUInt32BE(0);if(h.length<4+n)return;' +
  's.off("data",on);s.pause();const rest=h.subarray(4+n);if(rest.length)s.unshift(rest);(async()=>{let a;try{const{code,request}=JSON.parse(h.subarray(4,4+n).toString("utf8"));' +
  'await new Function("request","require",code)(request,require);a={done:true}}catch(e){process.exitCode=1;a={error:String(e&&e.message||e),code:e&&e.code}}' +
  's.destroy();process.stderr.write(JSON.stringify(a)+"\\n")})()};s.on("data",on)';

// What the raw program said: the file it opened and the bytes' fingerprint, or its error.
type RawAnswer = { file: string; sha256: string } | { error: string; code?: string };
// Its error as an error, as #call makes the helper's.
const failure = (a: { error: string; code?: string }) => Object.assign(new Error(a.error), a.code ? { code: a.code } : {});
// An error the helper answered with, and a call that never reached the box (inGroup's unreached: no Docker program, or
// it could not be started; or the box already stopped, round 3), each told apart from a call that ran and gave no
// answer (swapIn's finish; step 13's review, round 2).
class Answered extends Error {}
class Unreached extends Error {}
// A copy out's file gone, or turned into a link, before the raw program opened it, which the host's copy out finds when
// it opens the file and calls "replaced" (local.ts, opened): ELOOP is a link at the file, with O_NOFOLLOW.
const REPLACED = ["ENOENT", "ENOTDIR", "ELOOP"];
// A copy out whose bytes arrived, but not the ones the raw program sent (release 9 plan, step 10).
const NOT_WHOLE = "the copy did not arrive whole";

// The code a call sends: the `ignore` library, then the helper's own source, as this process was given it. `ignore`'s
// index.js is found as Node finds the package from here: in a global install, in the node_modules of Tachikoma's own
// package folder (or one above it, where the package manager hoisted it). `__name` is tsx's (helper.ts).
export function helperCode(source = String(helper)): string {
  const lib = readFileSync(createRequire(import.meta.url).resolve("ignore"), "utf8");
  return [
    "const __name = (f) => f;",
    "const module = { exports: {} };",
    `(function (module, exports) {\n${lib}\n})(module, module.exports);`,
    `return (${source})(request, module.exports, require);`,
  ].join("\n");
}

let code: string | undefined;

export class BoxWorkspace implements Workspace {
  #branch: string | null = null;

  // `root` is the box's folder for the project; a test gives a host folder, with the host's Node standing in for Docker.
  // `state` is the box's, shared with its DockerExecutor (Task 16), so once either finds Docker failing both are off.
  constructor(
    readonly id: string,
    private readonly run: DockerRun = docker,
    readonly root = "/work",
    private readonly state = new BoxState(id, run),
  ) {}

  // Whether the box is known to have stopped: its state broken, as every call then throws the stopped error (release 9
  // plan, step 14, the user's choice).
  get stopped(): boolean {
    return this.state.broken !== undefined;
  }

  // `trusted` is the host's, for instruction files, which are read before the box starts.
  async resolve(p: string, _opts?: { trusted?: boolean }) {
    return (await this.#call({ op: "resolve", path: p })) as { abs: string; outside: boolean; shown: string; real: string; linked: boolean };
  }

  async readText(abs: string): Promise<string> {
    return (await this.#call({ op: "readText", path: abs })) as string;
  }

  async writeText(abs: string, content: string): Promise<void> {
    await this.#call({ op: "writeText", path: abs, content });
  }

  async find(start: string, pattern: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.#call({ op: "find", path: start, pattern }, signal)) as string[];
  }

  async search(start: string, pattern: string, glob: string | undefined, signal?: AbortSignal): Promise<{ matches: Match[]; beyond: number }> {
    const request = { op: "search", path: start, pattern, glob, cap: MAX_TOOL_OUTPUT, binaryBytes: BINARY_TEST_BYTES, lineCut: LINE_CUT } as const;
    return (await this.#call(request, signal)) as { matches: Match[]; beyond: number };
  }

  // Read after every turn (queue.ts), so while the tools are off it is the branch last read, with no Docker call and no
  // red line after each turn (Task 14's review).
  async branch(): Promise<string | null> {
    if (this.state.broken) return this.#branch;
    this.#branch = (await this.#call({ op: "branch" })) as string | null;
    return this.#branch;
  }

  // Release 9 plan, step 10: LocalWorkspace's three exact-byte jobs (local.ts), in the box, with the same answers. The
  // walk and every check are ordinary helper calls; the bytes alone go through the raw program (RAW). `signal` is a stop,
  // which only the box's jobs take.
  async look(abs: string, signal?: AbortSignal): Promise<Looked> {
    return (await this.#call({ op: "look", path: abs }, signal)) as Looked;
  }

  // The helper's check, then the raw program streaming the file out into `to`. The copy counts only when whole: that
  // program ended with exit code 0 and opened the very file the check saw, `to` was written and closed, and the
  // fingerprint it worked out is the one the host worked out while writing `to`; otherwise `to` is removed, and the job
  // skips ("replaced", as the host's does for another file) or fails.
  async copyOut(abs: string, to: string, expect?: { folder: string; file: string }, signal?: AbortSignal): Promise<Seen | Skipped> {
    const seen = (await this.#call({ op: "copyOut", path: abs, expect }, signal)) as Seen | Skipped | Opened;
    if (seen.kind !== "open") return seen;
    const got = await this.#raw(["out", seen.abs], { to, signal });
    if ("error" in got.answer || got.answer.file !== seen.file || got.answer.sha256 !== got.sha256) await unlink(to);
    if ("error" in got.answer) {
      if (REPLACED.includes(got.answer.code ?? "")) return { kind: "skipped", why: "replaced" };
      throw failure(got.answer);
    }
    if (got.answer.file !== seen.file) return { kind: "skipped", why: "replaced" };
    if (got.answer.sha256 !== got.sha256) throw new Error(NOT_WHOLE);
    return { kind: "file", real: seen.real, folder: seen.folder, file: seen.file, names: seen.names, sha256: got.answer.sha256, mode: seen.mode };
  }

  // local.ts's swapIn, split at its bytes: the helper's start (the walk, missing folders made, the check before staging,
  // the new file named), the raw program writing the bytes into the new file, then the helper's finish in two requests
  // (release 12b plan, step 13): the first sets the bits outright and checks the new file's fingerprint, and gives it
  // back; the second checks the new file is still that one, makes the last check with `expect`'s identities, and
  // renames or deletes. The caller is given two points for its log (workspace.ts): `named`, once the start has answered
  // and before any byte is sent; `read`, with the fingerprint the first request gave, before the second is sent. A raw
  // write that fails or is stopped, a point that fails, a stop at a point, or a first request that fails, has the
  // helper remove the new file and the folders the start made, as a skip does. Once sent, the second request runs to
  // its end, so a stop cannot fall between its rename and its answer. `step` is a test's, called between the raw write
  // and the finish. `flight` is told what the swap may leave once the start has answered, the new file's identity once
  // the raw program has, and that it ended only once the helper's finish or clean-up has answered, so Docker stopping
  // part way leaves a record of what is left (release 9 plan, step 13; step 10's proposal (a), the user's choice).
  // `known` is told what is known of the new file at each change after `named` (Known; the fast-merge plan, step 2b),
  // and the swap's own clean-up names that file by the same: through unstage's rules, by its identity once the raw
  // program's answer gave it, a skip's among them, or by its name when that answer was lost; else it names no file.
  async swapIn(
    abs: string,
    bytes: { from: string; sha256: string; mode: number; exec?: boolean } | undefined,
    expect: { folder?: string; file?: { id: string; sha256: string; exec?: boolean } },
    opts: {
      step?: (at: "staged") => void | Promise<void>;
      signal?: AbortSignal;
      flight?: Flight;
      named?: (staged: string | undefined, made: Made[]) => void | Promise<void>;
      read?: (staged: Staged | undefined) => void | Promise<void>;
      known?: (what: Known) => void;
    } = {},
  ): Promise<{ kind: "done" } | Skipped | Unknown> {
    const { signal } = opts;
    const sent = bytes && { mode: bytes.mode, ...(bytes.exec !== undefined && { exec: bytes.exec }) };
    const start = (await this.#call({ op: "swapStart", path: abs, bytes: sent, expect }, signal)) as Started | Skipped;
    if (start.kind === "skipped") return start;
    const flight = start.staged !== undefined || start.made.length ? opts.flight : undefined;
    flight?.started(start.staged, start.made);
    let staged: { path: string; file: string; sha256: string; mode: number } | undefined;
    let known = { kind: "unsent" } as Known;
    const know = (what: Known) => {
      known = what;
      opts.known?.(what);
    };
    try {
      await opts.named?.(start.staged, start.made);
      if (signal?.aborted) throw new Error("Cancelled");
      let wrote: { path: string; file: string; sha256: string } | undefined;
      if (start.staged) {
        know({ kind: "lost" });
        const got = await this.#raw(["in", start.staged, String(start.mode)], { from: bytes!.from, signal });
        if ("error" in got.answer) {
          if (got.answer.code === "EEXIST") know({ kind: "taken" });
          throw failure(got.answer);
        }
        know({ kind: "file", file: got.answer.file });
        flight?.wrote(got.answer.file);
        wrote = { path: start.staged, file: got.answer.file, sha256: bytes!.sha256 };
      }
      await opts.step?.("staged");
      if (signal?.aborted) throw new Error("Cancelled");
      if (wrote) {
        const check = { op: "swapCheck", path: start.abs, expect, folder: start.folder, staged: wrote, mode: start.mode, made: start.made } as const;
        const read = (await this.#call(check)) as Read | Skipped;
        // A skip: the helper has removed the new file and the folders the start made.
        if (read.kind === "skipped") {
          flight?.ended();
          return read;
        }
        staged = { path: wrote.path, file: read.file, sha256: read.sha256, mode: read.mode };
      }
      await opts.read?.(staged && { file: staged.file, sha256: staged.sha256, mode: staged.mode });
      if (signal?.aborted) throw new Error("Cancelled");
    } catch (err) {
      // A box that has stopped can remove neither; its failure must not hide the one that got here, and keeps the
      // swap's record open. Once the raw program's answer has given the new file's identity, only that file is removed
      // (step 13's review; the fast-merge plan, step 2b).
      const file = known.kind === "file" ? { staged: start.staged, file: known.file } : known.kind === "lost" ? { staged: start.staged } : {};
      await this.unstage({ ...file, made: start.made }).then(() => flight?.ended(), () => undefined);
      throw err;
    }
    const end = { op: "swapEnd", path: start.abs, expect, folder: start.folder, staged, made: start.made } as const;
    let answer: { kind: "done" } | Skipped;
    try {
      answer = (await this.#call(end)) as { kind: "done" } | Skipped;
    } catch (err) {
      // An error the helper answered with comes only before its rename (helper.ts, swapEnd), and a call that never
      // reached the box ran nothing; a call that ran with no answer of its own leaves whether the rename was done not
      // known, and the swap's record open (step 13's review, round 2).
      if (err instanceof Answered || err instanceof Unreached) throw err;
      return { kind: "unknown", error: err instanceof Error ? err.message : String(err) };
    }
    flight?.ended();
    return answer;
  }

  // local.ts's unstage, in the box: what a record of a swap in flight holds removed by the helper's own checks.
  // `signal`: the user's stop, which ends a call that hangs (release 9 plan, step 15's re-check, the user's choice
  // (a)).
  async unstage(left: Left, signal?: AbortSignal): Promise<void> {
    await this.#call({ op: "unstage", ...left }, signal);
  }

  // Release 12b plan, step 8: LocalWorkspace's tree, in the box, by the helper's walk: one call, its answer whole, as
  // find's is. `signal`: a stop, as find's.
  async tree(signal?: AbortSignal): Promise<TreeEntry[]> {
    return (await this.#call({ op: "tree" }, signal)) as TreeEntry[];
  }

  // Release 12b plan, step 25b: the files at `abs` taken out in one call, the helper's stream (helper.ts, takeMany)
  // read as it comes by a TakeReader into the new host files in `to`, by position. The outcome, the first that fits:
  // a stop (Cancelled, or the stop's words when its kill could not reach the box, which turns the sandbox off); Docker
  // not reached (the sandbox off); the host's own file failing (its error, the box left on); a broken stream (the
  // not-whole words, the box left on), each of the last two with the stop's sentence added when the kill after it could
  // not reach the box; the program's own error; no proper answer (#noAnswer); a "done" with the stream short or a
  // record left out (the not-whole words); else each file's identity and fingerprint, or its skip. Every outcome but the
  // last removes the files this call made, by their exact paths, once the one being written is closed.
  // `expect`, per path when given (the fast-merge plan, step 4): the parent folder's and the file's identity, checked in
  // the box as copyOut checks them.
  async takeMany(abs: string[], to: string[], signal?: AbortSignal, expect?: ({ folder: string; file: string } | undefined)[]): Promise<Taken[]> {
    const { state } = this;
    if (state.broken) throw state.broken;
    if (signal?.aborted) throw new Error("Cancelled");
    const before = state.oomKills;
    const limit = takeLimit();
    const request = { op: "takeMany", paths: abs, limit, ...(expect && { expect: expect.map((e) => e ?? null) }), root: this.root };
    const input = Buffer.from(JSON.stringify({ code: (code ??= helperCode()), request }), "utf8");
    const reader = new TakeReader(to, limit);
    const got = await rawInGroup(this.run, this.id, TAKE, [], { input, read: (piece) => reader.add(piece), signal });
    const found = await reader.end();
    try {
      if ("cancelled" in got) throw new Error("Cancelled");
      if ("unreached" in got) throw state.fail(got.unreached);
      if (signal?.aborted) throw new Error("Cancelled");
      if ("host" in got) throw got.host;
      if ("broken" in got || found.kind === "broken") {
        const said = NOT_WHOLE;
        throw new Error("broken" in got && got.stop ? `${said}${said.endsWith(".") ? "" : "."} ${got.stop}` : said);
      }
      const answer = takeAnswer(got);
      if (answer && "error" in answer) throw failure(answer);
      if (!answer) return await this.#noAnswer(got, before);
      if (found.kind !== "whole") throw new Error(NOT_WHOLE);
      return found.taken;
    } catch (err) {
      await reader.remove();
      throw err;
    }
  }

  // The batched look: each path's look in one call, or the error its look failed with. The whole reply is checked
  // first (lookReply): one that does not hold is no answer at all, as one that is not JSON.
  async lookMany(abs: string[], signal?: AbortSignal): Promise<(Looked | LookFailed)[]> {
    const answers = (await this.#call({ op: "lookMany", paths: abs }, signal, (ok) => lookReply(ok, abs.length))) as { position: number }[];
    return answers.map(({ position: _, ...seen }) => seen as Looked | LookFailed);
  }

  // The fast-merge plan, step 4: a list through the swap, swapIn's steps for every file at once. One call starts every
  // file (helper.ts, startMany), the caller then given every new file's name and the folders made (`named`); every new
  // file's bytes go in by one call held open (TALK; release 12d plan, step 7: helper.ts, putMany, PutSender and
  // PutReader), the caller told what is known of each as that changes (`known`): sent, as its record starts, then the
  // box's answer, each awaited before the next file's record is sent; one call checks every new file, each against the
  // hash the caller planned for it, never the hash of what arrived; then the finish, one call held open (TALK): per
  // file, the caller is given its fingerprint (`read`), then that file's "go" is sent and its answer waited for, then
  // the caller is told it moved (`moved`). A batch with no bytes sends no bytes call and no check. Every reply is
  // checked whole before any of it is used; one that is not is no answer at all. Each of these calls ends with its
  // program's own exit after its whole answer, or has its kill sent and waited for
  // (talkInGroup): a kill that could not reach the box turns the sandbox off, and that is thrown; "start lost" and "not
  // known" are given only once the kill ran, "not known" only when the caller's `unknown` does not say that file moved
  // (if it does, one more finish call writes the files after it; the fast-merge plan, answer 18). A point that fails
  // ends the open call so, then its failure is thrown. The method removes nothing itself: the helper's own functions
  // try to remove the one file they refuse, and the start that stops its own folders, as the one-file ones do; every
  // other new file and folder is left, with what is known of it, to the caller.
  async swapMany(files: ManyFile[], points: ManyPoints, opts: { open?: (from: string) => Promise<PutSource> } = {}): Promise<ManyOutcome> {
    if (this.state.broken) throw new Unreached(this.state.broken.message);
    if (files.length === 0) return { kind: "done" };
    const sent = (f: ManyFile) => f.bytes && { mode: f.bytes.mode, ...(f.bytes.exec !== undefined && { exec: f.bytes.exec }) };
    const begun = await this.#many({ op: "startMany", files: files.map((f) => ({ path: f.abs, bytes: sent(f), expect: f.expect })) }, (ok) => startReply(ok, files));
    if ("lost" in begun) return { kind: "startLost", error: begun.lost };
    if ("error" in begun) return { kind: "failed", error: begun.error.message };
    const starts = begun.ok as ListAnswer<Started>[];
    const started = starts.filter((s): s is Started & { position: number } => s.kind === "started");
    await points.named?.(started.map((s) => ({ ...(s.staged !== undefined && { staged: s.staged }), made: s.made })));
    const stopped = stoppedAt(starts.at(-1)!);
    if (stopped) return stopped;
    const wrote = new Map<number, string>();
    const put = await this.#putMany(files, started, wrote, points, opts.open);
    if (put) return put;
    const reads = new Map<number, Read>();
    const checked = [...wrote.keys()];
    if (checked.length) {
      const asked = await this.#many(
        {
          op: "checkMany",
          files: checked.map((k) => {
            const s = started[k]!;
            return { path: s.abs, expect: files[k]!.expect, folder: s.folder, staged: { path: s.staged!, file: wrote.get(k)!, sha256: files[k]!.bytes!.sha256 }, mode: s.mode };
          }),
        },
        (ok) => checkReply(ok, checked.length),
      );
      if ("lost" in asked) return { kind: "failed", error: asked.lost };
      if ("error" in asked) return { kind: "failed", error: asked.error.message };
      const answers = asked.ok as ListAnswer<Read>[];
      for (const a of answers) if (a.kind === "read") reads.set(checked[a.position]!, a);
      const last = answers.at(-1)!;
      const out = stoppedAt({ ...last, position: checked[last.position]! });
      if (out) return out;
    }
    return this.#finish(files, started, reads, points);
  }

  // The bytes call (swapMany; release 12d plan, step 7): every new file with bytes, by its position on the wire, in one
  // call, each file's new file noted in `wrote` once the box has made it with the planned hash. Undefined once every
  // file is made and the program said done; else the outcome. Each file is told sent as its record starts, then its
  // answer: made, with its identity and hash (failed when the hash is not the planned one); taken; failed, by its
  // identity when the box gave one, else still sent; a "not made" tells nothing more. A point that fails ends the call,
  // its program ended first, and is thrown. An answer other than a made one with the planned hash ends the call: a hash
  // not the planned one is today's skip at that file, the others its failure with the box's own error. A source that
  // fails is the failure of the file it was for, with the system's error, once the program's kill ran; any other end
  // is the no-answer words at the file not yet answered, the program's message and exit code both kept (`#lost`). The
  // sender is stopped and its source closed before this returns, however the call ended.
  async #putMany(files: ManyFile[], started: Started[], wrote: Map<number, string>, points: ManyPoints, open?: (from: string) => Promise<PutSource>): Promise<ManyOutcome | undefined> {
    const { state } = this;
    const positions = [...files.keys()].filter((k) => files[k]!.bytes && started[k]!.staged !== undefined);
    if (positions.length === 0) return undefined;
    const before = state.oomKills;
    const limit = takeLimit();
    const planned = positions.map((k) => files[k]!.bytes!.sha256);
    const wire = positions.map((k) => ({ path: started[k]!.staged!, mode: started[k]!.mode }));
    const body = Buffer.from(JSON.stringify({ code: (code ??= helperCode()), request: { op: "putMany", files: wire, limit, root: this.root } }), "utf8");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    const stop = new AbortController();
    let failure: { error: unknown } | undefined;
    // The caller's point, awaited; one that fails ends the call, and nothing more is told.
    const tell = async (k: number, what: ManyKnown) => {
      if (failure) return;
      try {
        await points.known?.(k, what);
      } catch (error) {
        failure ??= { error };
        stop.abort();
        sender.stop();
      }
    };
    let telling = Promise.resolve();
    let made = 0;
    const sender = new PutSender(
      Buffer.concat([size, body]),
      positions.map((k) => files[k]!.bytes!.from),
      limit,
      { sent: (w) => void (telling = tell(positions[w]!, { kind: "lost" })), ...(open && { open }) },
    );
    const reader = new PutReader(sender, planned, limit, async (answer) => {
      await telling;
      const k = positions[answer.position]!;
      if (answer.kind === "made") {
        if (answer.sha256 !== planned[answer.position]) return tell(k, { kind: "file", file: answer.file, sha256: answer.sha256, failed: true });
        made++;
        wrote.set(k, answer.file);
        return tell(k, { kind: "file", file: answer.file, sha256: answer.sha256 });
      }
      if (answer.kind === "taken") return tell(k, { kind: "taken" });
      if (answer.kind === "failed") return tell(k, answer.file === undefined ? { kind: "lost", failed: true } : { kind: "file", file: answer.file, failed: true });
    });
    // An answer that is no answer ends the call by its kill: docker.ts's own stop for it gives words never shown.
    const read = async (piece: Buffer) => {
      if ((await reader.add(piece)) === "stop") {
        stop.abort();
        sender.stop();
      }
      return "more" as const;
    };
    const done = (ran: { code: number; err: string }) => "done" in (takeAnswer(ran) ?? {});
    let got: Awaited<ReturnType<typeof talkInGroup>>;
    try {
      got = await talkInGroup(this.run, this.id, TALK, [], { feed: sender, read, stop: stop.signal, whole: (ran) => reader.found(done(ran)).kind === "whole" });
    } finally {
      sender.stop();
      await sender.closed;
    }
    await telling;
    if ("unreached" in got) throw state.fail(got.unreached);
    if (failure) throw failure.error;
    if (!("ended" in got)) return undefined;
    const found = reader.found(got.got !== undefined && done(got.got));
    if (found.kind === "ended") {
      const { answer } = found;
      const k = positions[answer.position]!;
      if (answer.kind === "made") return { kind: "skipped", position: k, why: "staged" };
      return { kind: "failed", position: k, error: answer.error };
    }
    const position = made < positions.length ? { position: positions[made]! } : {};
    if (got.error instanceof HostFileError) return { kind: "failed", ...position, error: got.error.error.message };
    return { kind: "failed", ...position, error: await this.#lost(got, before, true) };
  }

  // The finish's conversation (swapMany). A file's answer must be for the file last sent its "go"; one out of place, or
  // the call ending with a "go" unanswered, leaves that file not known, the files answered before it done and those after
  // it untouched. After a skip or an error the program answers nothing more and ends. `from`: the first file this call
  // finishes, the files before it done; its "go" lines and answers count from it (the fast-merge plan, answer 18: with
  // a file's answer lost and its program known ended, the caller's `unknown` says whether that file moved, and if it
  // did, one more call finishes the files after it, their names, bytes and read-backs as they were).
  async #finish(files: ManyFile[], started: Started[], reads: Map<number, Read>, points: ManyPoints, from = 0): Promise<ManyOutcome> {
    const { state } = this;
    const before = state.oomKills;
    const ends = files.slice(from).map((f, j) => {
      const s = started[from + j]!;
      const r = reads.get(from + j);
      return { path: s.abs, expect: f.expect, folder: s.folder, ...(r && { staged: { path: s.staged!, file: r.file, sha256: r.sha256, mode: r.mode } }) };
    });
    const header = Buffer.from(JSON.stringify({ code: (code ??= helperCode()), request: { op: "finishMany", files: ends, root: this.root } }), "utf8");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(header.length);
    const feed = new Queue<Buffer>();
    feed.send(Buffer.concat([size, header]));
    const answers = new Queue<FinishAnswer>();
    const heard: FinishAnswer[] = [];
    let goes = 0;
    let held = Buffer.alloc(0);
    let bad = false;
    const stop = new AbortController();
    const read = async (piece: Buffer) => {
      held = Buffer.concat([held, piece]);
      for (let nl = held.indexOf(0x0a); nl >= 0 && !bad; nl = held.indexOf(0x0a)) {
        const answer = finishAnswer(held.subarray(0, nl).toString("utf8"), heard.length, goes);
        held = held.subarray(nl + 1);
        if (!answer) {
          bad = true;
          answers.end();
          stop.abort();
        } else {
          heard.push(answer);
          answers.send(answer);
        }
      }
      return "more" as const;
    };
    const whole = (got: { code: number; err: string }) =>
      !bad && heard.length === goes && (heard.length === ends.length || (heard.length > 0 && heard.at(-1)!.kind !== "done")) && "done" in (takeAnswer(got) ?? {});
    const over = talkInGroup(this.run, this.id, TALK, [], { feed, read, stop: stop.signal, whole }).finally(() => {
      feed.end();
      answers.end();
    });
    const ended = async () => {
      feed.end();
      const got = await over;
      if ("unreached" in got) throw state.fail(got.unreached);
      return got;
    };
    const abandon = async (err: unknown): Promise<never> => {
      stop.abort();
      await ended();
      throw err;
    };
    for (const [j] of ends.entries()) {
      const k = from + j;
      const r = reads.get(k);
      try {
        await points.read?.(k, r && { file: r.file, sha256: r.sha256, mode: r.mode });
      } catch (err) {
        return abandon(err);
      }
      goes++;
      feed.send(Buffer.from(`${JSON.stringify({ go: j })}\n`, "utf8"));
      const answer = await answers.next();
      if (answer === undefined) {
        // Asked only now, the program known ended (its kill ran), or the sandbox turned off and that thrown.
        const error = await this.#lost(await ended(), before);
        if (!(await points.unknown?.(k, error))) return { kind: "unknown", position: k, error };
        await points.moved?.(k);
        return k + 1 < files.length ? this.#finish(files, started, reads, points, k + 1) : { kind: "done" };
      }
      if (answer.kind === "done") {
        try {
          await points.moved?.(k);
        } catch (err) {
          return abandon(err);
        }
        continue;
      }
      await ended();
      return answer.kind === "skipped"
        ? { kind: "skipped", position: k, why: answer.why, ...(answer.at !== undefined && { at: answer.at }) }
        : { kind: "failed", position: k, error: answer.error };
    }
    await ended();
    return { kind: "done" };
  }

  // The fast-merge plan, step 4: the removal of folders by path (helper.ts, unmakeMany), for a batched start whose
  // answer was lost, through the batched swap's route: its error, or, once its kill ran, the no-answer words, thrown.
  async unmakeMany(files: { path: string; missing: string }[]): Promise<void> {
    const got = await this.#many({ op: "unmakeMany", files }, (ok) => ok === null);
    if ("lost" in got) throw new Error(got.lost);
    if ("error" in got) throw got.error;
  }

  // One batched job through talkInGroup, by the loader: its whole answer (`ok`), or the helper's own error; or, once the
  // kill after an answer not whole ran, the no-answer words (`lost`). A kill that could not run turns the sandbox off.
  async #many(request: DistributiveOmit<Request, "root">, check: (ok: unknown) => boolean): Promise<{ ok: unknown } | { error: Error } | { lost: string }> {
    const { state } = this;
    if (state.broken) throw new Unreached(state.broken.message);
    const before = state.oomKills;
    const input = Buffer.from(JSON.stringify({ code: (code ??= helperCode()), request: { ...request, root: this.root } }), "utf8");
    let answer: { ok?: unknown; error?: string; code?: string } | undefined;
    const got = await talkInGroup(this.run, this.id, LOADER, [], { input, whole: (ran) => (answer = loaderAnswer(ran.out, check)) !== undefined });
    if ("unreached" in got) throw state.fail(got.unreached);
    if ("ended" in got) return { lost: await this.#lost(got, before) };
    if (answer!.error !== undefined) return { error: Object.assign(new Answered(answer!.error), answer!.code ? { code: answer!.code } : {}) };
    return { ok: answer!.ok };
  }

  // The words for a batched call that gave no whole answer, its program known ended: #noAnswer's, from its exit code and
  // error output, or from the run's own error when it gave none. `kept`, for the bytes call (release 12d plan, step 7):
  // a program that gave a result keeps its exit code with its own message or other error output.
  async #lost(
    got: { code: number; out: string; err: string } | { ended: true; got?: { code: number; err: string }; error?: Error },
    before: number | null | undefined,
    kept = false,
  ): Promise<string> {
    const ran = "code" in got ? got : (got.got ?? { code: 1, err: got.error?.message ?? "" });
    return this.#noAnswer(ran, before, kept && ("code" in got || got.got !== undefined)).then(
      () => "",
      (err: Error) => {
        if (this.state.broken) throw err;
        return err.message;
      },
    );
  }

  // One call, in a process group of its own, as DockerExecutor.exec runs a command (executor.ts, inGroup), so an abort
  // kills the whole group in the box. Docker failing stops the box's shell and file tools, as the executor's does. An
  // answer that is not JSON asks first whether the box still runs (choice 106): while it does, only this call fails,
  // naming the memory limit when the box's memory-kill count rose, as the executor's out-of-memory line does. `check`,
  // when given, must hold for the answer, or it is taken as none (release 12b plan, step 25b).
  async #call(request: DistributiveOmit<Request, "root">, signal?: AbortSignal, check?: (ok: unknown) => boolean): Promise<unknown> {
    const { state } = this;
    // A box already stopped: the call is never sent (step 13's review, round 3).
    if (state.broken) throw new Unreached(state.broken.message);
    if (signal?.aborted) throw new Error("Cancelled");
    const before = state.oomKills;
    const input = Buffer.from(JSON.stringify({ code: (code ??= helperCode()), request: { ...request, root: this.root } }), "utf8");
    const got = await inGroup(this.run, this.id, ["-i"], "node -e", LOADER, { input, signal });
    if ("cancelled" in got) throw new Error("Cancelled");
    if ("unreached" in got) throw new Unreached(state.fail(got.unreached).message);
    let answer: { ok?: unknown; error?: string; code?: string };
    try {
      answer = JSON.parse(got.out);
    } catch {
      return this.#noAnswer(got, before);
    }
    if (answer.error !== undefined) throw Object.assign(new Answered(answer.error), answer.code ? { code: answer.code } : {});
    if (check && !check(answer.ok)) return this.#noAnswer(got, before);
    return answer.ok ?? null;
  }

  // One run of the raw program, as #call runs the helper (release 9 plan, step 10): the four ways it can end kept apart.
  // The host's file failing (reading `from`, writing `to`) fails only this job, with the system's error, and the box
  // stays on; the program's own error is its answer; the user's stop is Cancelled; Docker failing stops the box, as
  // #call's. An answer that is not its one JSON line is what #call does for one. `to` is left only when this returns.
  async #raw(args: string[], opts: { from?: string; to?: string; signal?: AbortSignal }): Promise<{ answer: RawAnswer; sha256?: string }> {
    const { state } = this;
    if (state.broken) throw state.broken;
    if (opts.signal?.aborted) throw new Error("Cancelled");
    const before = state.oomKills;
    // No reader is given here, so the run never gives a broken stream (executor.ts, rawInGroup).
    const got = (await rawInGroup(this.run, this.id, RAW, args, opts)) as Exclude<Awaited<ReturnType<typeof rawInGroup>>, { broken: true }>;
    if ("cancelled" in got) throw new Error("Cancelled");
    if ("unreached" in got) throw state.fail(got.unreached);
    if ("host" in got) throw got.host;
    const answer = rawAnswer(got);
    // A stop after the program's end still says Cancelled, as the shell's exec does.
    if (answer && !opts.signal?.aborted) return { answer, sha256: got.sha256 };
    if (opts.to !== undefined) await unlink(opts.to);
    if (opts.signal?.aborted) throw new Error("Cancelled");
    return this.#noAnswer(got, before);
  }

  // A call into the box that gave no answer asks first whether the box still runs (choice 106): while it does, only this
  // call fails, naming the memory limit when the box's memory-kill count rose since `before`. `kept` (#lost): its own
  // error answer is its message and exit code (P8), other error output today's words with the exit code (P9).
  async #noAnswer(got: { code: number; err: string }, before: number | null | undefined, kept = false): Promise<never> {
    const { state } = this;
    const gone = await state.gone();
    if (gone === NO_DOCKER) throw state.fail(NO_DOCKER);
    if (gone !== undefined) throw state.fail(got.err.trim() || gone);
    const memory = await state.outOfMemory(before, got.code);
    if (kept && !memory && got.err.trim()) {
      const answer = takeAnswer(got);
      if (answer && "error" in answer) throw new Error(`${answer.error} (exit code ${got.code})`);
      throw new Error(`The file tool stopped in the box before it answered: ${got.err.trim()} (exit code ${got.code}).`);
    }
    const words = memory ? `it used more than ${state.memoryLine()}` : got.err.trim() || `exit code ${got.code}`;
    throw new Error(`The file tool stopped in the box before it answered: ${words}${words.endsWith(".") ? "" : "."}`);
  }
}

// The raw program's last line on stderr, when it is its answer: {file, sha256} with exit code 0, or {error} without.
function rawAnswer(got: { code: number; err: string }): RawAnswer | undefined {
  let a: { file?: unknown; sha256?: unknown; error?: unknown; code?: unknown };
  try {
    a = JSON.parse(got.err.trimEnd().split("\n").at(-1)!);
  } catch {
    return undefined;
  }
  if (typeof a !== "object" || a === null) return undefined;
  if (got.code === 0 && typeof a.file === "string" && typeof a.sha256 === "string") return { file: a.file, sha256: a.sha256 };
  if (got.code !== 0 && typeof a.error === "string") return { error: a.error, ...(typeof a.code === "string" ? { code: a.code } : {}) };
  return undefined;
}

// Release 12b plan, step 25b: the batched take's program's answer, its last line on stderr: {done: true} with exit code
// 0, or {error} without.
function takeAnswer(got: { code: number; err: string }): { done: true } | { error: string; code?: string } | undefined {
  let a: { done?: unknown; error?: unknown; code?: unknown };
  try {
    a = JSON.parse(got.err.trimEnd().split("\n").at(-1)!);
  } catch {
    return undefined;
  }
  if (typeof a !== "object" || a === null) return undefined;
  if (got.code === 0 && a.done === true) return { done: true };
  if (got.code !== 0 && typeof a.error === "string") return { error: a.error, ...(typeof a.code === "string" ? { code: a.code } : {}) };
  return undefined;
}

// The size limit the batched take's stream keeps to: the size of the pieces this Node reads a file in by default, as a
// file read stream opened with no size option has it, read once from a stream on this module's own file.
let limitRead: number | undefined;
function takeLimit(): number {
  if (limitRead === undefined) {
    const probe = createReadStream(fileURLToPath(import.meta.url));
    limitRead = probe.readableHighWaterMark;
    probe.destroy();
  }
  return limitRead;
}

const IDENTITY = /^\d+:\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const isText = (v: unknown) => typeof v === "string";

// Whether the batched look's reply holds: a list of exactly `count` answers, each with its own position, and each
// whole for its kind (helper.ts, look): a file with its places, identity, number of names, fingerprint and permission
// bits; nothing there with its place; a link or something else with where; an error with its message and a code that
// is absent or text.
function lookReply(ok: unknown, count: number): boolean {
  if (!Array.isArray(ok) || ok.length !== count) return false;
  return ok.every((a: Record<string, unknown> | null, i) => {
    if (typeof a !== "object" || a === null || a.position !== i) return false;
    switch (a.kind) {
      case "file":
        return (
          isText(a.real) &&
          isText(a.folder) &&
          isText(a.file) &&
          IDENTITY.test(a.file as string) &&
          Number.isInteger(a.names) &&
          (a.names as number) >= 0 &&
          isText(a.sha256) &&
          SHA256.test(a.sha256 as string) &&
          Number.isInteger(a.mode) &&
          (a.mode as number) >= 0 &&
          (a.mode as number) <= 0o777
        );
      case "absent":
        return isText(a.real) && (a.folder === undefined || isText(a.folder));
      case "link":
      case "other":
        return isText(a.at);
      case "error":
        return isText(a.error) && (a.code === undefined || isText(a.code));
      default:
        return false;
    }
  });
}

// The fast-merge plan, step 4: the batched swap's replies, each checked whole before any of it is used. A list job's
// answer: one answer per position from the first, each whole for its kind, all but the last of the kind that goes on,
// the last a skip or an error unless the list is answered to its end; a shorter run of those that go on is no answer.
type ListAnswer<T> = (T & { position: number }) | (Skipped & { position: number }) | { kind: "error"; position: number; error: string; code?: string };
type FinishAnswer = { kind: "done" } | Skipped | { kind: "error"; error: string; code?: string };
const WHYS = new Set(["link", "other", "folder", "replaced", "names", "changed", "staged"]);
const isMode = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0o777;
const isSkip = (a: Record<string, unknown>) => a.kind === "skipped" && WHYS.has(a.why as string) && (a.at === undefined || isText(a.at));
const isError = (a: Record<string, unknown>) => a.kind === "error" && isText(a.error) && (a.code === undefined || isText(a.code));
function listReply(ok: unknown, count: number, going: string, fits: (a: Record<string, unknown>, i: number) => boolean): boolean {
  if (!Array.isArray(ok) || ok.length === 0 || ok.length > count) return false;
  return ok.every((a: Record<string, unknown> | null, i) => {
    if (typeof a !== "object" || a === null || a.position !== i) return false;
    if (a.kind === going) return fits(a, i) && (i < ok.length - 1 || ok.length === count);
    return i === ok.length - 1 && (isSkip(a) || isError(a));
  });
}
// Start many's: each started file's tidied path, its folder's identity when there, its new file's name and bits exactly
// when it has bytes, and the folders made, each with its identity.
function startReply(ok: unknown, files: ManyFile[]): boolean {
  return listReply(ok, files.length, "started", (a, i) => {
    const made = Array.isArray(a.made) && a.made.every((m: Record<string, unknown> | null) => typeof m === "object" && m !== null && isText(m.folder) && isText(m.id) && IDENTITY.test(m.id as string));
    const folder = a.folder === undefined || (isText(a.folder) && IDENTITY.test(a.folder as string));
    const staged = files[i]!.bytes ? isText(a.staged) && isMode(a.mode) : a.staged === undefined && a.mode === undefined;
    return isText(a.abs) && folder && staged && made;
  });
}
// Check many's: each new file's identity, fingerprint and bits as read back.
function checkReply(ok: unknown, count: number): boolean {
  return listReply(ok, count, "read", (a) => isText(a.file) && IDENTITY.test(a.file as string) && isText(a.sha256) && SHA256.test(a.sha256 as string) && isMode(a.mode));
}
// One answer line of the finish: whole for its kind, and for `position`, the file next to answer, which must have been
// sent its "go" (`goes` so far); else undefined.
function finishAnswer(line: string, position: number, goes: number): FinishAnswer | undefined {
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof a !== "object" || a === null || a.position !== position || position >= goes) return undefined;
  if (a.kind === "done") return { kind: "done" };
  if (isSkip(a)) return { kind: "skipped", why: a.why as Skipped["why"], ...(a.at !== undefined && { at: a.at as string }) };
  if (isError(a)) return { kind: "error", error: a.error as string, ...(a.code !== undefined && { code: a.code as string }) };
  return undefined;
}
// The loader's answer when it holds: the helper's own error, or `ok` passing `check`.
function loaderAnswer(out: string, check: (ok: unknown) => boolean): { ok?: unknown; error?: string; code?: string } | undefined {
  let a: { ok?: unknown; error?: unknown; code?: unknown };
  try {
    a = JSON.parse(out);
  } catch {
    return undefined;
  }
  if (typeof a !== "object" || a === null) return undefined;
  if (typeof a.error === "string") return { error: a.error, ...(typeof a.code === "string" ? { code: a.code } : {}) };
  return "ok" in a && check(a.ok) ? { ok: a.ok } : undefined;
}
// A list job's last answer as the batch's outcome, when it stopped there.
function stoppedAt(a: ListAnswer<{ kind: "started" | "read" }>): ManyOutcome | undefined {
  if (a.kind === "skipped") return { kind: "skipped", position: a.position, why: a.why, ...(a.at !== undefined && { at: a.at }) };
  if (a.kind === "error") return { kind: "failed", position: a.position, error: a.error };
  return undefined;
}
// Things handed on one at a time as they come, in order: the finish's input pieces (an async iterable, docker.ts's
// `feed`, whose runner's return ends it) and its answers (`next`, undefined once ended and empty).
class Queue<T> implements AsyncIterable<T> {
  #queue: T[] = [];
  #waiting: ((r: IteratorResult<T, undefined>) => void) | undefined;
  #ended = false;
  send(item: T): void {
    if (this.#ended) return;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    if (waiting) waiting({ value: item, done: false });
    else this.#queue.push(item);
  }
  end(): void {
    this.#ended = true;
    const waiting = this.#waiting;
    this.#waiting = undefined;
    waiting?.({ value: undefined, done: true });
  }
  async next(): Promise<T | undefined> {
    const got = await this.#take();
    return got.done ? undefined : got.value;
  }
  #take(): Promise<IteratorResult<T, undefined>> {
    if (this.#queue.length) return Promise.resolve({ value: this.#queue.shift()!, done: false });
    if (this.#ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => (this.#waiting = resolve));
  }
  [Symbol.asyncIterator](): AsyncIterator<T, undefined> {
    return {
      next: () => this.#take(),
      return: async () => {
        this.end();
        return { value: undefined, done: true };
      },
    };
  }
}

// Release 12b plan, step 25b: the host's reader of the batched take's stream (helper.ts, takeMany), handed it piece by
// piece as it arrives (docker.ts, `read`). File number N goes to `to[N]`, never to a name from the stream: made new,
// never over one already there, hashed as it is written, flushed to disk and closed before the next record starts,
// its hash compared with its footer. Three findings are kept apart: the host's own file failing (`add` rejects with
// the system's error), a broken stream (`add` says "stop": a position missing, twice or out of place, a length over
// `limit`, a footer not of its form, a hash that differs from its footer, a byte after the end marker or after an
// error record), and a short stream (it stopped before the end marker; only noted, at `end`). A part-written file whose
// record ends in an error footer is removed at once. `end`, once the run is over, closes what is being written and,
// unless the stream was whole, removes every file the reader made; `remove` does that too, for a whole stream the
// caller does not keep.
export type TakeFound = { kind: "whole"; taken: Taken[] } | { kind: "broken" } | { kind: "short" } | { kind: "failed" };
export class TakeReader {
  #held: Buffer = Buffer.alloc(0);
  #next = 0;
  #part: "record" | "body" | "pieces" | "footer" | "end" | "error" = "record";
  #taken: Taken[] = [];
  #made: string[] = [];
  #file: { handle: FileHandle; path: string; hash: Hash } | undefined;
  #broken = false;
  #failed = false;

  constructor(
    private readonly to: string[],
    private readonly limit: number,
  ) {}

  async add(piece: Buffer): Promise<"more" | "stop"> {
    if (this.#broken) return "stop";
    this.#held =this.#held.length ? Buffer.concat([this.#held, piece]) : piece;
    try {
      if (!(await this.#read())) {
        this.#broken = true;
        return "stop";
      }
      return "more";
    } catch (err) {
      this.#failed = true;
      throw err;
    }
  }

  async end(): Promise<TakeFound> {
    if (this.#file) await this.#file.handle.close().catch(() => undefined);
    this.#file = undefined;
    const found: TakeFound = this.#failed
      ? { kind: "failed" }
      : this.#broken
        ? { kind: "broken" }
        : this.#part === "end" && this.#held.length === 0
          ? { kind: "whole", taken: this.#taken }
          : { kind: "short" };
    if (found.kind !== "whole") await this.remove();
    return found;
  }

  async remove(): Promise<void> {
    for (const made of this.#made) await unlink(made).catch(() => undefined);
    this.#made = [];
  }

  // Reads as far as the bytes held go: false when the stream is broken.
  async #read(): Promise<boolean> {
    for (;;) {
      if (this.#held.length === 0) return true;
      const mark = String.fromCharCode(this.#held[0]!);
      if (this.#part === "end" || this.#part === "error") return false;
      if (this.#part === "record") {
        if (mark === "Q") {
          if (this.#next !== this.to.length) return false;
          this.#held = this.#held.subarray(1);
          this.#part = "end";
          continue;
        }
        if (mark !== "R") return false;
        if (this.#held.length < 5) return true;
        if (this.#held.readUInt32BE(1) !== this.#next || this.#next >= this.to.length) return false;
        this.#held = this.#held.subarray(5);
        this.#part = "body";
        continue;
      }
      if (this.#part === "body") {
        if (mark === "S") {
          this.#held = this.#held.subarray(1);
          this.#taken.push({ kind: "skipped" });
          this.#next++;
          this.#part = "record";
          continue;
        }
        if (mark === "E") {
          const said = this.#footer();
          if (said === undefined) return true;
          if (said === false || !failedFooter(said)) return false;
          this.#part = "error";
          continue;
        }
        if (mark !== "P" && mark !== "Z") return false;
        const at = this.to[this.#next]!;
        const handle = await open(at, "wx");
        this.#made.push(at);
        this.#file = { handle, path: at, hash: createHash("sha256") };
        this.#part = "pieces";
        continue;
      }
      if (this.#part === "pieces") {
        if (mark === "Z") {
          this.#held = this.#held.subarray(1);
          this.#part = "footer";
          continue;
        }
        if (mark !== "P") return false;
        if (this.#held.length < 5) return true;
        const size = this.#held.readUInt32BE(1);
        if (size > this.limit) return false;
        if (this.#held.length < 5 + size) return true;
        const bytes = this.#held.subarray(5, 5 + size);
        this.#held = this.#held.subarray(5 + size);
        const file = this.#file!;
        file.hash.update(bytes);
        for (let o = 0; o < bytes.length; ) o += (await file.handle.write(bytes, o)).bytesWritten;
        continue;
      }
      // The footer after the pieces.
      if (mark !== "F" && mark !== "X") return false;
      const said = this.#footer();
      if (said === undefined) return true;
      if (said === false) return false;
      const file = this.#file!;
      if (mark === "X") {
        if (!failedFooter(said)) return false;
        this.#file = undefined;
        await file.handle.close();
        await unlink(file.path);
        this.#made = this.#made.filter((m) => m !== file.path);
        this.#part = "error";
        continue;
      }
      const sha256 = file.hash.digest("hex");
      if (!isText(said.file) || !IDENTITY.test(said.file as string) || !isText(said.sha256) || !SHA256.test(said.sha256 as string) || said.sha256 !== sha256) return false;
      // Closed even when the flush fails, so `end` can remove it (step 25b's review).
      this.#file = undefined;
      try {
        await file.handle.sync();
      } finally {
        await file.handle.close();
      }
      this.#taken.push({ kind: "file", file: said.file as string, sha256 });
      this.#next++;
      this.#part = "record";
    }
  }

  // A footer at the head of what is held, its mark and length first: undefined while not all of it has come, false
  // when its length is over the limit or it is not a JSON object.
  #footer(): Record<string, unknown> | false | undefined {
    if (this.#held.length < 5) return undefined;
    const size = this.#held.readUInt32BE(1);
    if (size > this.limit) return false;
    if (this.#held.length < 5 + size) return undefined;
    const text = this.#held.subarray(5, 5 + size).toString("utf8");
    this.#held = this.#held.subarray(5 + size);
    try {
      const value: unknown = JSON.parse(text);
      return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : false;
    } catch {
      return false;
    }
  }
}

// An error footer's form: a message, and a code that is absent or text.
const failedFooter = (said: Record<string, unknown>) => isText(said.error) && (said.code === undefined || isText(said.code));

// Release 12d plan, step 6: the host's two halves of the bytes stream (helper.ts, putMany). A source the sender reads a
// file's bytes from: a file handle's read and close, which a test may give in its place.
export interface PutSource {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}
// One answer of putMany's, by the file's position on the wire: made, with its identity and the hash of what was written;
// taken and not made, each with the create's error; failed, with the error, and the identity when the box could read it.
export type PutAnswer =
  | { position: number; kind: "made"; file: string; sha256: string }
  | { position: number; kind: "taken"; error: string; code?: string }
  | { position: number; kind: "notMade"; error: string; code?: string }
  | { position: number; kind: "failed"; error: string; code?: string; file?: string };
// Where the sender is, as the answer reader needs it: how many files' positions it has handed on, and how many end
// marks; `go`, the made answer to the file being sent, which lets the next one go; `stop`.
export interface PutPlace {
  readonly handed: number;
  readonly finished: number;
  go(): void;
  stop(): void;
}

const STOPPED = Symbol("stopped");
const NO_MORE = { value: undefined, done: true } as const;

// The call's input, piece by piece, each made only when it is asked for (docker.ts's `feed` asks for the next once the
// one before is taken), so it never holds more than the piece it is making: the header first, alone; then for each
// source, by its wire position, the record: "R" and the position, its bytes in pieces of at most `limit`, each "P" and
// its length first, then "Z", with the take's marks and number form. A source is opened only when its record is due,
// read in pieces, never whole, and closed before its "Z" is given; one that cannot be opened, or fails a read, ends the
// input with its error. `sent` is told a file's position just before that position is handed on; from then on that file
// is sent, whatever happens next. The next file goes only after `go`, the made answer to the one before; after the last,
// the input ends. `stop` ends it at once, whatever it is waiting for (an answer, a read, an open), as does its
// iterator's return, which waits for nothing; `closed` holds once it is stopped or ended and the open source, if any, is
// closed.
export class PutSender implements AsyncIterable<Buffer>, PutPlace {
  handed = 0;
  finished = 0;
  readonly closed: Promise<void>;
  #headed = false;
  #made = 0;
  #stopped = false;
  #source: { opened: Promise<PutSource | undefined>; at: number; closing?: Promise<void> } | undefined;
  #interrupt: (() => void) | undefined;
  #wake: (() => void) | undefined;
  #close!: () => void;

  constructor(
    private readonly header: Buffer,
    private readonly sources: string[],
    private readonly limit: number,
    private readonly opts: { sent?: (position: number) => void; open?: (from: string) => Promise<PutSource> } = {},
  ) {
    this.closed = new Promise((resolve) => (this.#close = resolve));
  }

  go(): void {
    this.#made++;
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#interrupt?.();
    void this.#shut().then(this.#close);
  }

  async next(): Promise<IteratorResult<Buffer, undefined>> {
    if (this.#stopped) return NO_MORE;
    let piece: { bytes: Buffer; record?: number; end?: true } | undefined;
    try {
      piece = await this.#piece();
    } catch (err) {
      this.stop();
      throw err;
    }
    if (piece === undefined || this.#stopped) {
      this.stop();
      return NO_MORE;
    }
    if (piece.record !== undefined) {
      this.opts.sent?.(piece.record);
      this.handed++;
    }
    if (piece.end) this.finished++;
    return { value: piece.bytes, done: false };
  }

  [Symbol.asyncIterator](): AsyncIterator<Buffer, undefined> {
    return {
      next: () => this.next(),
      return: async () => {
        this.stop();
        return NO_MORE;
      },
    };
  }

  // The next piece to give, or undefined once there is none: every file sent and answered, or stopped.
  async #piece(): Promise<{ bytes: Buffer; record?: number; end?: true } | undefined> {
    if (!this.#headed) {
      this.#headed = true;
      return { bytes: this.header };
    }
    const source = this.#source;
    if (source === undefined) {
      const k = this.handed;
      while (this.#made < k) if ((await this.#race(new Promise<void>((resolve) => (this.#wake = resolve)))) === STOPPED) return undefined;
      if (k === this.sources.length) return undefined;
      const opened = (this.opts.open ?? ((from: string) => open(from, "r")))(this.sources[k]!);
      this.#source = { opened: opened.catch(() => undefined), at: 0 };
      if ((await this.#race(opened)) === STOPPED) return undefined;
      const head = Buffer.alloc(5);
      head.write("R", 0, "latin1");
      head.writeUInt32BE(k, 1);
      return { bytes: head, record: k };
    }
    const handle = (await source.opened)!;
    const piece = Buffer.allocUnsafe(5 + this.limit);
    const got = await this.#race(handle.read(piece, 5, this.limit, source.at));
    if (got === STOPPED) return undefined;
    if (got.bytesRead > 0) {
      source.at += got.bytesRead;
      piece.write("P", 0, "latin1");
      piece.writeUInt32BE(got.bytesRead, 1);
      return { bytes: piece.subarray(0, 5 + got.bytesRead) };
    }
    if ((await this.#race(this.#shut())) === STOPPED) return undefined;
    this.#source = undefined;
    return { bytes: Buffer.from("Z", "latin1"), end: true };
  }

  // `p`, or STOPPED as soon as the sender is stopped, whichever comes first. A `p` that fails after the stop is let go,
  // never left with no handler (step 6's review: a read begun just after a stop).
  #race<T>(p: Promise<T>): Promise<T | typeof STOPPED> {
    return new Promise((resolve, reject) => {
      if (this.#stopped) {
        p.catch(() => undefined);
        return resolve(STOPPED);
      }
      this.#interrupt = () => resolve(STOPPED);
      p.then(
        (value) => {
          this.#interrupt = undefined;
          resolve(value);
        },
        (err: unknown) => {
          this.#interrupt = undefined;
          reject(err);
        },
      );
    });
  }

  // The open source closed, once, when its open has settled; a source that cannot be closed is let go, as only its
  // reading counts.
  #shut(): Promise<void> {
    const source = this.#source;
    if (source === undefined) return Promise.resolve();
    return (source.closing ??= source.opened.then((handle) => handle?.close()).catch(() => undefined));
  }
}

// The program's answers, piece by piece as they come (docker.ts's `read`), one JSON line each, a line with its newline
// no longer than `limit`, so at most one unfinished line, shorter than that, is held. Each answer is checked by where
// the sender is (`place`): it must be for the file being sent, its position handed on and not yet answered; a made
// answer only after that file's end mark, its identity and hash of their form; taken, not made and failed (with an
// identity of its form or none) at any point once its position was handed on, in the middle of its bytes included. An
// answer that holds is told to `heard`, which is awaited; then a made answer with the file's planned hash lets the
// sender go on, and any other ends the stream (the sender is stopped). An answer that does not hold, an unfinished line
// over the bound, and anything after the stream ended, are no answer at all (`add` says "stop"). `found`, once the call
// is over and told whether the program said it was done: whole only when every planned file has its made answer with
// its planned hash and the program said done; ended, at the answer that ended the stream; else lost.
export type PutFound = { kind: "whole" } | { kind: "ended"; answer: PutAnswer } | { kind: "lost" };
export class PutReader {
  #held: Buffer = Buffer.alloc(0);
  #heard: PutAnswer[] = [];
  #bad = false;
  #ended = false;

  constructor(
    private readonly place: PutPlace,
    private readonly planned: string[],
    private readonly limit: number,
    private readonly heard?: (answer: PutAnswer) => void | Promise<void>,
  ) {}

  async add(piece: Buffer): Promise<"more" | "stop"> {
    if (this.#bad) return "stop";
    this.#held = this.#held.length ? Buffer.concat([this.#held, piece]) : piece;
    for (let nl = this.#held.indexOf(0x0a); nl >= 0; nl = this.#held.indexOf(0x0a)) {
      const answer = nl < this.limit ? this.#answer(this.#held.subarray(0, nl).toString("utf8")) : undefined;
      this.#held = this.#held.subarray(nl + 1);
      if (!answer) {
        this.#bad = true;
        return "stop";
      }
      this.#heard.push(answer);
      await this.heard?.(answer);
      if (answer.kind === "made" && answer.sha256 === this.planned[answer.position]) this.place.go();
      else {
        this.#ended = true;
        this.place.stop();
      }
    }
    if (this.#held.length >= this.limit) {
      this.#bad = true;
      return "stop";
    }
    return "more";
  }

  found(done: boolean): PutFound {
    if (this.#bad || this.#held.length > 0) return { kind: "lost" };
    if (this.#ended) return { kind: "ended", answer: this.#heard.at(-1)! };
    return done && this.#heard.length === this.planned.length ? { kind: "whole" } : { kind: "lost" };
  }

  // One line as an answer, when it holds where the sender is; else undefined.
  #answer(line: string): PutAnswer | undefined {
    let a: Record<string, unknown>;
    try {
      a = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (typeof a !== "object" || a === null) return undefined;
    // The file being sent and not yet answered: after an answer that ended the stream, the sender handed on no other.
    const position = this.#heard.length;
    if (a.position !== position || position >= this.place.handed || position >= this.planned.length) return undefined;
    const code = a.code === undefined || isText(a.code) ? (a.code as string | undefined) : false;
    switch (a.kind) {
      case "made":
        if (this.place.finished <= position || !isText(a.file) || !IDENTITY.test(a.file as string) || !isText(a.sha256) || !SHA256.test(a.sha256 as string)) return undefined;
        return { position, kind: "made", file: a.file as string, sha256: a.sha256 as string };
      case "taken":
      case "notMade":
        if (!isText(a.error) || code === false) return undefined;
        return { position, kind: a.kind as "taken" | "notMade", error: a.error as string, ...(code !== undefined && { code }) };
      case "failed":
        if (!isText(a.error) || code === false || (a.file !== undefined && (!isText(a.file) || !IDENTITY.test(a.file as string)))) return undefined;
        return { position, kind: "failed", error: a.error as string, ...(code !== undefined && { code }), ...(a.file !== undefined && { file: a.file as string }) };
      default:
        return undefined;
    }
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
