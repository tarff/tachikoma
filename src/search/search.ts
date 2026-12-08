import { realpathSync } from "node:fs";
import path from "node:path";
import type { Bus } from "../core/bus.js";
import { dataDir } from "../core/datadir.js";
import { errorText } from "../core/types.js";
import { answerFor, saveAnswer } from "./asked.js";
import { indexable, type Listed } from "./files.js";
import { type Card, type Installed, type InstallOptions, install, isInstalled, markNotReady } from "./install.js";
import { ENCODER, indexFolder, lockFolder, type SearchPaths, searchPaths } from "./paths.js";
import { type Off, type ProcessOptions, type Progress, type Published, SearchProcess } from "./process.js";
import { published } from "./published.js";
import { type OffWhy, SEARCH_WORDS as W } from "./words.js";

// Search by meaning's service (release 11 plan, step 13), modelled on memory's (src/memory/memory.ts): the one object
// the rest of Tachikoma talks to. It starts from the saved answer and what is published (2b item 14), installs and
// builds on a yes, refreshes the index with a fresh file list for every try (2b item 35), waits and tries again while
// another window writes (the design, "Two windows on one project"), answers "is SearchCode offered now?" (2b item 12),
// sends each change of state once as an event and each failure once as an error row under the kind `search` (2b item
// 19), and closes by stopping its process. Every line it says is search's own (words.ts). Nothing here throws into a
// turn.

// A refused try, of the build lock (a "busy" answer) or of another window's install, is tried again every 500 ms, the
// figure already in the code (src/memory/hub.ts:44; plan 2b item 5).
const LOCK_RETRY = 500;
const ATTEMPTED = "search";

// Its states. "waiting for a yes": no answer for the installed encoder, and nothing usable published; the launch asks
// (step 16). "no index": nothing to serve and nothing said, as after a saved no with nothing published, or in -p with
// no usable index. "building": a build or refresh encoding pieces, with the time left once one piece has been encoded
// in this run (plan 2b item 18). "off" with a reason the launch says (a saved no, another encoder's index in -p, no uv)
// writes no error row; every other "off" is a failure and writes one.
export type SearchState =
  | { is: "switched off" }
  | { is: "waiting for a yes" }
  | { is: "installing" }
  | { is: "starting" }
  | { is: "no index" }
  | { is: "building"; done: number; total: number; secondsLeft?: number }
  | { is: "ready" }
  | { is: "off"; reason: string }
  | { is: "closed" };

// What a question gets, for the tool to word (step 14): the process's answer, or "rebuilding" while this window's
// approved build replaces an index that does not match (the design, "An index from an older version"), "setting up
// again" while search is set up again over an index that is there, "unreadable" for an index that cannot be read or
// failed its checks, "withheld" when the tool is not offered now, or "off" with the reason when this question turned
// search off.
export type Searched =
  | { is: "found"; text: string }
  | { is: "no index" | "rebuilding" | "setting up again" | "no files match" | "cancelled" | "withheld" }
  | { is: "another encoder" | "unreadable" | "no room"; why: string }
  | { is: "no answer"; reason: string }
  | { is: "off"; reason: string };

// The process's four calls (src/search/process.ts), and the install it was started from where it keeps one.
export type Proc = Pick<SearchProcess, "ask" | "refresh" | "status" | "stop"> &
  Partial<Pick<SearchProcess, "installed">>;

export interface SearchOptions {
  // The "search" setting (step 16): false switches search off everywhere.
  search: boolean;
  // The project.
  root: string;
  bus: Bus;
  // The lead's id, for the error rows.
  lead: () => string;
  // False for -p ("no building", plan 2b item 13): never installs, never builds a first index, never rebuilds for a
  // new encoder, and a refresh may not encode the whole project again (the user's Q14 (b)).
  building: boolean;
  // Tachikoma's data folder; dataDir() when not given.
  data?: string;
  // The environment the installer's and the process's are built from.
  env?: NodeJS.ProcessEnv;
  // The cards, when the launch has already looked (step 10's findCard), so the install picks the set its question
  // named.
  card?: Card;
  // How the process is made (a SearchProcess), the installer (install) and the lister (indexable): a test gives
  // stand-ins.
  process?: (o: ProcessOptions) => Proc;
  install?: (o: InstallOptions) => Promise<Installed>;
  list?: (root: string, signal?: AbortSignal) => Promise<Listed>;
}

// Waits `ms`, or less when the signal fires.
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

// What `work` gives, or null at once when the signal fires or had fired (then `work` is not begun).
const unlessCut = <T>(work: () => Promise<T>, signal?: AbortSignal) =>
  new Promise<T | null>((resolve, reject) => {
    if (signal?.aborted) return resolve(null);
    const cut = () => resolve(null);
    signal?.addEventListener("abort", cut, { once: true });
    work().then(resolve, reject).finally(() => signal?.removeEventListener("abort", cut));
  });

// The project's real path, which the writer names the index's titles and project file by (release 11 step 6). Read once,
// as the service is made, and every later look-up of the project's answers goes by it, so a folder written another way
// (an 8.3 short name, a link) and gone during the session still finds its own (the user's choice after the CI
// failures).
function realPath(root: string): string {
  try {
    return realpathSync.native(root);
  } catch {
    return path.resolve(root);
  }
}

const SERVED: SearchState["is"][] = ["installing", "starting", "building", "ready"];

export class Search {
  readonly #o: SearchOptions;
  readonly #data: string;
  readonly #paths: SearchPaths;
  readonly #index: string;
  readonly #lock: string;
  readonly #root: string;
  #state: SearchState;
  #proc: Proc | undefined;
  #started = false;
  // The start is reading what it decides from; a settle waits for the decision (the step 16 review, the user's choice).
  #deciding = false;
  // This window may build or refresh: a matching index, a saved yes, or an approve; never once off.
  #serving = false;
  // This window's approved build replaces an index that does not match.
  #rebuilding = false;
  // The user said yes in this session (the launch's question, /index) or the saved yes started the build (#begin).
  #yes = false;
  // This window's own build runs: a first build or a rebuild, with the install before it (buildRunning, below).
  #building = false;
  // A build or refresh is running or queued; another was asked for meanwhile; the running one waits after "busy".
  #working = false;
  #again = false;
  #busy = false;
  #closed = false;
  #closing: Promise<void> | undefined;
  // Ends every wait, a running install and a refresh call.
  readonly #stop = new AbortController();
  readonly #tasks = new Set<Promise<void>>();
  readonly #waiters = new Set<() => void>();
  // The notes of published refreshes said so far: each once in the session (the user's answer at step 13).
  readonly #said = new Set<string>();

  constructor(o: SearchOptions) {
    this.#o = o;
    this.#data = o.data ?? dataDir();
    this.#paths = searchPaths(this.#data);
    this.#index = indexFolder(o.root, this.#data);
    this.#lock = path.join(lockFolder(o.root, this.#data), "build.lock");
    this.#root = realPath(o.root);
    this.#state = o.search ? { is: "no index" } : { is: "switched off" };
  }

  get state(): SearchState {
    return this.#state;
  }

  // The project's index folder, named as the service was made: /index reads what is published there.
  get index(): string {
    return this.#index;
  }

  // "Is SearchCode offered now?" (2b item 12): while an approved install or build runs, and once an index is ready.
  offered(): boolean {
    return SERVED.includes(this.#state.is);
  }

  // At launch: decided from the saved answer for the installed encoder and what is published (2b item 14) before it
  // returns; the work goes on in the background. A matching index is refreshed; a saved yes with anything else installs
  // if needed and builds or carries on building; an index from another encoder with no yes starts nothing (the design,
  // "A yes is for one encoder" and "An index from an older version").
  async start(): Promise<void> {
    if (this.#started || this.#closed || this.#state.is === "switched off") return;
    this.#started = true;
    const answer = answerFor(this.#root, ENCODER, this.#data);
    const ready = isInstalled(this.#paths);
    this.#deciding = true;
    try {
      const { record } = await published(this.#index, ready);
      if (this.#closed || this.#serving) return; // an approve came meanwhile
      const why: OffWhy | undefined =
        record.state === "unreadable" ? "unreadable" : record.state === "another encoder" ? record.why : undefined;
      if (record.state === "matches" && ready) {
        this.#serving = true;
        this.#change({ is: "starting" });
        return this.#run(() => this.#serve());
      }
      if (!this.#o.building) return this.#change(why ? { is: "off", reason: W.offIndex(why) } : { is: "no index" });
      if (answer === "yes") return this.#begin(false, false);
      if (answer === "no") return this.#change(why ? { is: "off", reason: W.offSaidNo(why) } : { is: "no index" });
      this.#change({ is: "waiting for a yes" });
    } finally {
      // A refresh asked for meanwhile, as a quick -p run's end can ask, is the serving work's own first refresh, which
      // lists the files after it; with nothing to serve there is nothing to refresh.
      this.#deciding = false;
      this.#notify();
    }
  }

  // The launch's yes, or /index: records the yes for the installed encoder, installs if needed and builds, or refreshes
  // a matching index (the user's Q8). After search went off it starts again with a new process, since a process that is
  // off stays off (release 11 step 11). `launch`: the launch's yes, whose lines already said the AMD line (launch.ts);
  // otherwise an install on a machine whose only card is AMD's says it (the step 20 review, the user's choice).
  approve(o: { launch?: boolean } = {}): "started" | "already" | "switched off" | "closed" {
    if (this.#state.is === "switched off") return "switched off";
    if (this.#closed) return "closed";
    this.#started = true;
    if (this.#working) {
      this.#track(this.#saveYes());
      return "already";
    }
    this.#begin(true, !o.launch);
    return "started";
  }

  // Whether this window's own build is running, from the yes until it ends: a first build or a rebuild, and the
  // install before it, or the install before a matching index's refresh. Leaving does not wait for it (the step 17
  // review, the user's choice): close stops it, and it indexes the changes when it next runs.
  buildRunning(): boolean {
    return this.#building;
  }

  // A refresh, after a turn that edited files and the like: run now, or once more after the one running; requests do
  // not stack.
  refresh(): void {
    if (this.#closed || !this.#serving) return;
    if (this.#working) this.#again = true;
    else this.#run(() => this.#refreshing());
  }

  // A question, for SearchCode. The turn's cancel ends the wait.
  async ask(question: string, signal?: AbortSignal): Promise<Searched> {
    if (!this.offered()) return { is: "withheld" };
    const proc = this.#proc;
    // Before the process is started, during an install: nothing can be searched yet. Any index that is there, whether
    // it matches, cannot be read or is another encoder's, is being set up again, after the model could not be loaded;
    // the turn's cancel ends the read (the step 13 reviews, the user's choices).
    if (!proc) {
      if (this.#rebuilding) return { is: "rebuilding" };
      const read = await unlessCut(() => published(this.#index, isInstalled(this.#paths)), signal);
      if (!read) return { is: "cancelled" };
      return read.record.state === "nothing" ? { is: "no index" } : { is: "setting up again" };
    }
    const r = await proc.ask(question, signal);
    switch (r.is) {
      case "found":
        return { is: "found", text: r.text };
      case "no index":
      case "no files match":
      case "cancelled":
        return { is: r.is };
      case "another encoder":
        return this.#rebuilding ? { is: "rebuilding" } : { is: "another encoder", why: r.why };
      case "damaged":
        return this.#rebuilding ? { is: "rebuilding" } : { is: "unreadable", why: r.why };
      case "no room":
        return { is: "no room", why: r.why };
      case "could not be loaded":
        this.#lost(r.why);
        return { is: "off", reason: W.notLoaded(r.why) };
      case "off":
        return { is: "off", reason: this.#offProcess(r) };
      case "no answer":
        return { is: "no answer", reason: r.reason };
    }
  }

  // Done when this window has no build or refresh running or queued, or when the one running waits for another
  // window's build lock (the user's Q9 (ii)); at once when `signal` fires or had fired. Two refreshes in a row with no
  // answer turn search off (2b item 34), so it always ends.
  settle(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if ((this.#deciding || (this.#working && !this.#busy)) && !signal?.aborted) return;
        this.#waiters.delete(check);
        signal?.removeEventListener("abort", check);
        resolve();
      };
      this.#waiters.add(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
  }

  // Closing, safe to call twice (the design, "Quitting"): every wait ends at once, a running install and refresh call
  // are stopped, and it returns once the process has been stopped, its exit seen (step 11), so through the build lock
  // the writer has stopped.
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#emit({ is: "closed" });
    this.#closed = true;
    this.#stop.abort();
    while (this.#tasks.size) await Promise.all([...this.#tasks]);
    // Waits for the stop to end; a stop that fails is not the close's failure (the step 13 re-check, the user's
    // choice).
    await this.#proc?.stop().catch(() => {});
  }

  // Records the yes (unless the launch's saved one starts it), installs if needed, and builds. A process that went off
  // is replaced. `sayCard`: an install says the AMD line, as the launch's lines do for its own set-ups.
  #begin(save: boolean, sayCard: boolean): void {
    const old = this.#state.is === "off" ? this.#proc : undefined;
    if (old) this.#proc = undefined;
    this.#serving = true;
    this.#yes = true;
    this.#building = true;
    this.#change({ is: isInstalled(this.#paths) ? "starting" : "installing" });
    this.#run(async () => {
      try {
        if (save) await this.#saveYes();
        await old?.stop();
        if (this.#closed) return;
        const { record } = await published(this.#index, isInstalled(this.#paths));
        this.#rebuilding = record.state === "another encoder" || record.state === "unreadable";
        if (!isInstalled(this.#paths) && !(await this.#install(sayCard))) return;
        if (this.#closed) return;
        this.#building = record.state !== "matches"; // a matching index is refreshed, which may be waited for
        this.#change({ is: "starting" });
        await this.#refreshing();
      } finally {
        this.#building = false;
      }
    });
  }

  // A save cut by closing writes nothing; one that fails leaves this session's build going, its yes unsaved.
  async #saveYes(): Promise<void> {
    try {
      await saveAnswer(this.#root, "yes", ENCODER, this.#data, this.#stop.signal);
    } catch {
      // the build's own failure, if the data folder cannot be written, is said by the build
    }
  }

  // Runs the installer, trying again every LOCK_RETRY while another window installs, and then looking at the ready file
  // again, as memory does (src/memory/memory.ts, #install), so two windows answering yes together end with one install.
  // An install on a machine whose only card is AMD's says so, as a grey note, when `sayCard` (the design, "Other
  // machines"); the installer tells the cards only when it really installs, once.
  async #install(sayCard: boolean): Promise<boolean> {
    this.#change({ is: "installing" });
    const onCard = (card: Card) => {
      if (sayCard && card.amd && !card.nvidia && !this.#closed) this.#o.bus.emit("note", W.amd);
    };
    for (;;) {
      const r = await (this.#o.install ?? install)({ paths: this.#paths, ...(this.#o.env && { env: this.#o.env }),
        ...(this.#o.card && { card: this.#o.card }), onCard, signal: this.#stop.signal });
      if (this.#closed) return false;
      if (r.is === "ready") return true;
      if (r.is === "another window is installing") {
        await wait(LOCK_RETRY, this.#stop.signal);
        if (this.#closed) return false;
        continue;
      }
      if (r.is === "no uv") {
        this.#serving = false;
        this.#change({ is: "off", reason: W.noUv });
      } else if (r.is === "model hash") this.#fail(W.modelHash);
      else if (r.is === "failed") this.#fail(W.setUpFailed(r.reason));
      return false; // "stopped": only by closing
    }
  }

  // A matching index at launch: once the process is up, its status is acted on, the three decisions of 2b item 29 kept
  // apart. A model that could not be loaded turns search off (2b item 33); an index the live answer says this machine
  // cannot run turns it off and schedules nothing (2b item 31); damaged vectors are repaired by the refresh, except in
  // -p, where search goes off and nothing is written (the user's Q14 (b)).
  async #serve(): Promise<void> {
    const s = await this.#process().status(this.#stop.signal);
    if (this.#closed) return;
    if (s.is === "off") return void this.#offProcess(s);
    if (s.is === "status") {
      const { record, searchable, machine, model } = s.status;
      if (model.state === "could not be loaded") return this.#lost(model.why ?? "");
      if (record.state === "another encoder") {
        return this.#fail(W.offIndex(record.precision === "bfloat16" && !machine.bfloat16 ? "machine" : "version"));
      }
      if (record.state === "nothing") {
        this.#serving = false;
        return this.#change({ is: "no index" });
      }
      const damaged = record.state === "unreadable" || searchable.state === "no";
      if (damaged && !this.#o.building) return this.#fail(W.printDamaged);
    }
    this.#change({ is: "ready" });
    await this.#refreshing();
  }

  async #refreshing(): Promise<void> {
    this.#again = false;
    await this.#refreshOnce();
  }

  // One refresh, tried until the writer answers (2b items 34 and 35): a fresh list, and the name CURRENT holds read
  // just before it, for every try. "busy": wait and try again; "moved": at once; "not known" from the process (not from
  // Tachikoma itself): the process is stopped and started again and the refresh tried once more, and a second in a row
  // turns search off.
  async #refreshOnce(): Promise<void> {
    const proc = this.#process();
    const signal = this.#stop.signal;
    let unknown = false;
    for (;;) {
      if (this.#closed) return;
      const { current: seen, record } = await published(this.#index, isInstalled(this.#paths));
      // An index made with another encoder is rebuilt only with the user's yes, from this session or saved for the
      // installed encoder (Codex second review, point 1; the design, "An index that does not match never starts a
      // build on its own"). The writer publishes only over the version read here (2b item 35). -p never rebuilds.
      if (this.#o.building && record.state === "another encoder" && !this.#yes &&
        answerFor(this.#root, ENCODER, this.#data) !== "yes") {
        return this.#fail(W.offIndex(record.why));
      }
      // The close's signal ends the walk (Codex review, point 4); a listing it cut is never sent.
      const listed = await (this.#o.list
        ? this.#o.list(this.#o.root, signal)
        : indexable(this.#o.root, undefined, undefined, signal));
      if (this.#closed || listed.is === "stopped") return;
      if (listed.is === "refused") return this.#fail(W.projectRefused(listed.reason));
      if (listed.is === "unread") {
        const paths = listed.paths as [string, ...string[]];
        this.#row(this.#o.building ? W.unread(paths) : W.printUnread(paths));
        return this.#after();
      }
      const r = await proc.refresh({ root: this.#root, files: listed.files.map((f) => [f.abs, f.shown]), seen,
        whole: this.#o.building, onProgress: (p) => this.#progress(p), signal });
      if (this.#closed) return;
      if (r.is === "published") {
        this.#rebuilding = false;
        this.#change({ is: "ready" });
        return this.#notes(r);
      }
      if (r.is === "busy" || r.is === "moved") {
        unknown = false;
        if (r.is === "busy") await this.#waitBusy();
        continue;
      }
      if (r.is === "off") return void this.#offProcess(r);
      if (r.is === "failed") {
        if (r.outcome === "could not be loaded") return this.#lost(r.why);
        this.#row(this.#o.building ? W.notRefreshed(r.why) : W.printNotRefreshed(r.why));
        return this.#after();
      }
      if (r.ours) return; // a cut or stop of Tachikoma's own: never tried again
      if (unknown) return this.#fail(W.noAnswerTwice);
      unknown = true;
      await proc.stop();
    }
  }

  async #waitBusy(): Promise<void> {
    this.#busy = true;
    this.#notify();
    await wait(LOCK_RETRY, this.#stop.signal);
    this.#busy = false;
  }

  // After a build or refresh that did not publish: a matching index is still served; with none, nothing is offered.
  async #after(): Promise<void> {
    if (this.#state.is !== "starting" && this.#state.is !== "building") return;
    const { record } = await published(this.#index, isInstalled(this.#paths));
    this.#change(record.state === "matches" ? { is: "ready" } : { is: "no index" });
  }

  // What a published refresh reports beyond its version (release 11 step 5): a move to the processor, the writer's
  // notes, and the files that could not be opened (Q13 (ii) (a)), each distinct line once in the session as a grey note
  // (the user's answer at step 13), so a file that stays locked is not said after every edit.
  #notes(r: Published): void {
    const opened = r.skipped["could not be opened"] ?? 0;
    const lines = [
      ...(r.fallback ? [W.fallback(r.fallback)] : []),
      ...r.notes.map((text) => W.note(text)),
      ...(opened > 0 ? [W.leftOut(opened)] : []),
    ];
    for (const line of lines) {
      if (this.#said.has(line)) continue;
      this.#said.add(line);
      this.#o.bus.emit("note", line);
    }
  }

  // The pieces done and in all, and the time left at the speed so far in this run (the design, "What the user sees").
  #progress(p: Progress): void {
    if (this.#closed || this.#state.is === "off" || p.total === undefined) return;
    const timed = p.done > 0 && p.seconds !== undefined && Number.isFinite(p.seconds);
    this.#change({ is: "building", done: p.done, total: p.total,
      ...(timed && { secondsLeft: (p.seconds! / p.done) * (p.total - p.done) }) });
  }

  // The model could not be loaded (2b item 33): off for the session, the process stopped, and the install marked not
  // ready, so that /index or the next interactive start sets it up again; an install that replaced the one the process
  // was started from is kept, and /index starts a process from it (Codex fourth review, point 2).
  #lost(why: string): void {
    if (this.#closed) return;
    this.#fail(W.notLoaded(why));
    try {
      markNotReady(this.#paths, this.#proc?.installed);
    } catch {
      // the ready file could not be removed: the next install checks it as it does any
    }
    // A stop that fails leaves the one row and its reason as they are (the step 13 review, the user's choice).
    const proc = this.#proc;
    if (proc) this.#track(proc.stop().catch(() => {}));
  }

  // A process that would not start, or start again (the design, "The process dies mid-session"); the reason.
  #offProcess(off: Off): string {
    const reason = off.again ? W.notRestarted(off.reason) : W.notStarted(off.reason);
    this.#fail(reason);
    return reason;
  }

  #process(): Proc {
    this.#proc ??= (this.#o.process ?? ((o) => new SearchProcess(o)))({ paths: this.#paths, index: this.#index,
      lock: this.#lock, ...(this.#o.env && { env: this.#o.env }) });
    return this.#proc;
  }

  // Work in the background, one at a time, then once more while another refresh was asked for meanwhile.
  #run(work: () => Promise<void>): void {
    this.#working = true;
    this.#track(
      (async () => {
        try {
          await work();
          while (this.#again && this.#serving && !this.#closed) await this.#refreshing();
        } catch (err) {
          this.#broke(err); // before the work counts as done, so a settle sees it
        } finally {
          this.#working = false;
          this.#notify();
        }
      })(),
    );
  }

  #track(p: Promise<void>): void {
    const t = p.catch((err) => this.#broke(err)).finally(() => this.#tasks.delete(t));
    this.#tasks.add(t);
  }

  // Background work that throws turns search off for the session with what was thrown (the step 13 review, the
  // user's choice); nothing of it reaches a turn.
  #broke(err: unknown): void {
    this.#fail(W.wentWrong(errorText(err)));
  }

  #notify(): void {
    for (const check of [...this.#waiters]) check();
  }

  // A failure: off, with its one error row.
  #fail(reason: string): void {
    if (this.#closed) return;
    this.#serving = false;
    this.#change({ is: "off", reason });
    this.#row(reason);
  }

  #row(message: string): void {
    if (this.#closed) return;
    this.#o.bus.emit("error", { kind: "search", attempted: ATTEMPTED, message, lead: this.#o.lead() });
  }

  // A change of state, sent once; none once closed.
  #change(state: SearchState): void {
    if (this.#closed || JSON.stringify(state) === JSON.stringify(this.#state)) return;
    this.#emit(state);
  }

  #emit(state: SearchState): void {
    this.#state = state;
    this.#o.bus.emit("search", state);
  }
}
