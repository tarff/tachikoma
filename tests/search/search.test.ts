import {
  mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bus, type ErrorEvent } from "../../src/core/bus.js";
import { answerFile, answerFor, saveAnswer } from "../../src/search/asked.js";
import { envPython, type Installed, type InstallOptions, isInstalled, type Ready } from "../../src/search/install.js";
import { indexable, type Listed } from "../../src/search/files.js";
import { ENCODER, indexFolder, lockFolder, searchPaths } from "../../src/search/paths.js";
import {
  type Asked,
  type ProcessOptions,
  type Progress,
  type Published,
  type RefreshCall,
  type Refreshed,
  SearchProcess,
  type Status,
  type StatusRead,
} from "../../src/search/process.js";
import { Search, type SearchOptions, type SearchState } from "../../src/search/search.js";
import { SEARCH_WORDS } from "../../src/search/words.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 13: the search service, the one object the rest of Tachikoma talks to. Against stand-ins: a
// process in this file (the SearchProcess's four calls, scripted per test, with a build lock shared between the
// stand-ins of two windows) and an installer that lays out a ready install as step 10's leaves it; and once against the
// real SearchProcess with tests/search/standin.mjs. Every folder is one the test made.

const STANDIN = path.resolve("tests/search/standin.mjs");
// How often the service tries again after "busy" and while another window installs: the figure already in the code
// (src/memory/hub.ts:44; plan 2b item 5).
const RETRY = 500;
// The tests' own limit for something that should happen: long enough never to be reached by one that does.
const LIMIT = 10_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > LIMIT) throw new Error(`waited too long for ${what}`);
    await pause(20);
  }
}
// A promise the test lets go of.
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

interface Setup {
  top: string;
  data: string;
  project: string;
  index: string;
}

// A data folder and a project folder holding one file, all in a folder the test made; installed unless told not. By
// their real paths, as projectFile's native call gives them, so a project that is gone hashes as the one that was there
// (Temp may be an 8.3 short name, as C:\Users\RUNNER~1 on GitHub's Windows runner, or reached through a link).
function setup(o: { installed?: boolean; bfloat16?: boolean } = {}): Setup {
  const top = realpathSync.native(tempDir("tachi-search-service-"));
  const data = path.join(top, "data");
  const project = path.join(top, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.ts"), "export const a = 1;\n");
  const s = { top, data, project, index: indexFolder(project, data) };
  if (o.installed ?? true) installReady(s, o.bfloat16 ?? true);
  return s;
}

// A ready install as step 10's installer leaves it: the environment's Python, one model file of its recorded size, and
// the ready file naming both, with what the probe said this machine runs.
function installReady(s: Setup, bfloat16 = true): Ready {
  const paths = searchPaths(s.data);
  const env = path.join(paths.envParent.nvidia, "abc123", "env");
  const model = path.join(paths.modelParent, "def456");
  mkdirSync(path.dirname(envPython(env)), { recursive: true });
  writeFileSync(envPython(env), "a stand-in for the environment's Python\n");
  mkdirSync(model, { recursive: true });
  writeFileSync(path.join(model, "config.json"), "{}\n");
  for (const dir of [paths.home, paths.tmp]) mkdirSync(dir, { recursive: true });
  const ready: Ready = { set: "nvidia", revision: ENCODER.revision, env, model, files: { "config.json": 3 },
    machine: { device: "cuda", bfloat16 } };
  writeFileSync(paths.ready, JSON.stringify(ready));
  return ready;
}

// A published version, as step 3's writer leaves one, with its record; CURRENT switched to it.
let serial = 0;
function publishVersion(index: string, precision = "bfloat16", encoder = ENCODER): string {
  const name = `gen-20261207T${String(++serial).padStart(12, "0")}Z`;
  mkdirSync(path.join(index, name), { recursive: true });
  writeFileSync(path.join(index, name, "record.json"),
    JSON.stringify({ encoder: { ...encoder, precision }, fallback: false }));
  writeFileSync(path.join(index, name, "done"), "");
  writeFileSync(path.join(index, "CURRENT"), name);
  writeFileSync(path.join(index, "PUBLISHED"), "");
  return name;
}
const currentOf = (index: string) => readFileSync(path.join(index, "CURRENT"), "utf8");
const OLDER = { ...ENCODER, revision: "0".repeat(40) };

const published = (version: string, precision = "bfloat16"): Published => ({ is: "published", version, precision,
  device: "cuda", fallback: null, pieces: 1, encoded: 1, skipped: {}, notes: [] });
const FOUND: Asked = { is: "found", text: "src/a.ts:1-9  0.5000" };
const status = (more: Partial<Status> = {}): StatusRead => ({ is: "status", status: {
  current: null, record: { state: "matches", precision: "bfloat16" }, searchable: { state: "yes" }, "saved work": false,
  machine: { device: "cuda", bfloat16: true }, model: { state: "loaded", device: "cuda", precision: "bfloat16" },
  ...more } });

// What a stand-in process does, call by call; each left out does what a healthy process does: a refresh publishes a new
// version on disk, a status says the index matches and can be searched, a question is answered.
interface Script {
  refresh?: (c: RefreshCall, f: Fake) => Promise<Refreshed> | Refreshed;
  status?: (f: Fake) => Promise<StatusRead> | StatusRead;
  ask?: (question: string, f: Fake) => Promise<Asked> | Asked;
  stop?: (f: Fake) => Promise<void> | void;
}
// What a refresh call carried.
interface Sent {
  root: string;
  files: string[];
  seen: string | null;
  whole: boolean;
}
class Fake {
  readonly refreshes: Sent[] = [];
  readonly asks: string[] = [];
  stops = 0;
  // The install record it was started from, as SearchProcess keeps it; none unless a test gives one.
  installed?: Ready | null;
  constructor(readonly o: ProcessOptions, readonly script: Script) {}
  async ask(question: string): Promise<Asked> {
    this.asks.push(question);
    return this.script.ask ? this.script.ask(question, this) : FOUND;
  }
  async refresh(c: RefreshCall): Promise<Refreshed> {
    this.refreshes.push({ root: c.root, files: c.files.map(([, shown]) => shown), seen: c.seen, whole: c.whole });
    return this.script.refresh ? this.script.refresh(c, this) : this.publish();
  }
  async status(): Promise<StatusRead> {
    return this.script.status ? this.script.status(this) : status();
  }
  async stop(): Promise<void> {
    this.stops++;
    await this.script.stop?.(this);
  }
  publish(precision = "bfloat16"): Published {
    return published(publishVersion(this.o.index, precision), precision);
  }
}
// A refresh held until the gate opens, which ends as a cancelled one does when the service's signal fires.
const held = async (c: RefreshCall, g: Promise<void>, then: () => Refreshed): Promise<Refreshed> => {
  const cut = new Promise<"cut">((resolve) =>
    c.signal?.addEventListener("abort", () => resolve("cut"), { once: true }));
  return (await Promise.race([g, cut])) === "cut" ? { is: "not known", ours: true, reason: "cancelled" } : then();
};

const made: Search[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((m) => m.close()));
});

interface Made {
  search: Search;
  states: SearchState[];
  errors: ErrorEvent[];
  notes: string[];
  fakes: Fake[];
  installs: InstallOptions[];
}
// The service, with the stand-in process and an installer that lays out a ready install, unless the test gives its own.
function service(s: Setup, script: Script = {}, more: Partial<SearchOptions> = {}): Made {
  const bus = new Bus();
  const states: SearchState[] = [];
  const errors: ErrorEvent[] = [];
  const notes: string[] = [];
  bus.on("search", (state) => states.push(state));
  bus.on("error", (e) => errors.push(e));
  bus.on("note", (line) => notes.push(line));
  const fakes: Fake[] = [];
  const installs: InstallOptions[] = [];
  const search = new Search({
    search: true,
    root: s.project,
    bus,
    lead: () => "fake:lead",
    building: true,
    data: s.data,
    process: (o) => {
      const f = new Fake(o, script);
      fakes.push(f);
      return f;
    },
    install: async (o): Promise<Installed> => {
      installs.push(o);
      return { is: "ready", ready: installReady(s) };
    },
    ...more,
  });
  made.push(search);
  return { search, states, errors, notes, fakes, installs };
}
const last = (m: Made) => m.search.state;
const refreshes = (m: Made) => m.fakes.flatMap((f) => f.refreshes);
const offWith = (reason: string): SearchState => ({ is: "off", reason });

describe("starting", () => {
  it("refreshes a matching index at once, with the project's files and the version CURRENT names", async () => {
    const s = setup();
    const v = publishVersion(s.index);
    const m = service(s);
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toEqual([{ root: expect.any(String), files: ["a.ts"], seen: v, whole: true }]);
    expect(last(m)).toEqual({ is: "ready" });
    expect(m.search.offered()).toBe(true);
    expect(m.errors).toEqual([]);
  });

  // The step 16 review (the user's choice): a refresh asked for while the start is still deciding, as a quick -p
  // run's end can ask, is kept and run once the service serves, and a settle waits for it; with nothing to serve it
  // is dropped then.
  it("keeps a refresh asked for before the start has decided, and settles after it, in -p", async () => {
    const s = setup();
    const v = publishVersion(s.index);
    const m = service(s, {}, { building: false });
    const starting = m.search.start();
    m.search.refresh();
    await m.search.settle();
    expect(refreshes(m)).toEqual([{ root: expect.any(String), files: ["a.ts"], seen: v, whole: false }]);
    await starting;
    const none = service(setup(), {}, { building: false });
    const deciding = none.search.start();
    none.search.refresh();
    await none.search.settle();
    await deciding;
    expect(none.fakes).toEqual([]);
    expect(none.search.state).toEqual({ is: "no index" });
  });

  it("is switched off by the setting: nothing starts and the tool is never offered", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, {}, { search: false });
    await m.search.start();
    expect(last(m)).toEqual({ is: "switched off" });
    expect(m.fakes).toEqual([]);
    expect(m.search.offered()).toBe(false);
    expect(m.search.approve()).toBe("switched off");
  });

  it("with no answer and nothing published waits for a yes, offering nothing", async () => {
    const s = setup();
    const m = service(s);
    await m.search.start();
    expect(last(m)).toEqual({ is: "waiting for a yes" });
    expect(m.search.offered()).toBe(false);
    expect(m.fakes).toEqual([]);
    expect(m.installs).toEqual([]);
  });

  it("with a saved yes and no finished index starts the build again, installing first if needed", async () => {
    const s = setup({ installed: false });
    expect(await saveAnswer(s.project, "yes", ENCODER, s.data)).toBe(true);
    const m = service(s);
    await m.search.start();
    expect(m.search.offered()).toBe(true);
    await m.search.settle();
    expect(m.installs).toHaveLength(1);
    expect(refreshes(m)).toEqual([{ root: expect.any(String), files: ["a.ts"], seen: null, whole: true }]);
    expect(m.states.map((st) => st.is)).toEqual(["installing", "starting", "ready"]);
  });

  it("with a saved yes and the old encoder's index still published carries on building, and asks nothing", async () => {
    const s = setup();
    const old = publishVersion(s.index, "bfloat16", OLDER);
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()),
      ask: () => ({ is: "another encoder", why: "another model" }) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the build");
    expect(m.states.some((st) => st.is === "waiting for a yes")).toBe(false);
    expect(refreshes(m)[0]).toMatchObject({ seen: old, whole: true });
    // Until it is done the tool says the index is being rebuilt (the design, "An index from an older version").
    expect(await m.search.ask("where?")).toEqual({ is: "rebuilding" });
    g.open();
    await m.search.settle();
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("never starts a build with the newer encoder on a yes given for an older one", async () => {
    const s = setup();
    await saveAnswer(s.project, "yes", OLDER, s.data);
    const m = service(s);
    await m.search.start();
    expect(last(m)).toEqual({ is: "waiting for a yes" });
    expect(m.installs).toEqual([]);
    expect(m.fakes).toEqual([]);
  });

  it("with another encoder's index and a saved no stays off with the reason, as the launch says it", async () => {
    const s = setup();
    publishVersion(s.index, "bfloat16", OLDER);
    await saveAnswer(s.project, "no", ENCODER, s.data);
    const m = service(s);
    await m.search.start();
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.offSaidNo("version")));
    expect(m.fakes).toEqual([]);
    expect(m.errors).toEqual([]);
  });
});

describe("no building (-p)", () => {
  it("installs nothing and builds nothing, with a saved yes and nothing published", async () => {
    const s = setup({ installed: false });
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    const m = service(s, {}, { building: false });
    await m.search.start();
    await m.search.settle();
    expect(m.installs).toEqual([]);
    expect(m.fakes).toEqual([]);
    expect(m.search.offered()).toBe(false);
  });

  it("refreshes a matching index without an answer file, and with one, never encoding the whole project", async () => {
    for (const answer of [undefined, "yes", "no"] as const) {
      const s = setup();
      const v = publishVersion(s.index);
      if (answer) await saveAnswer(s.project, answer, ENCODER, s.data);
      const m = service(s, {}, { building: false });
      await m.search.start();
      await m.search.settle();
      expect(refreshes(m), String(answer)).toEqual([{ root: expect.any(String), files: ["a.ts"], seen: v,
        whole: false }]);
      expect(m.installs).toEqual([]);
      expect(m.search.offered()).toBe(true);
    }
  });

  it("says why a refresh the writer would not run here was not done, and goes on serving the index", async () => {
    const s = setup();
    publishVersion(s.index);
    const why = "the card ran out of memory, and moving to float32 would encode the whole project again";
    const m = service(s, { refresh: () => ({ is: "failed", outcome: "not allowed", why }) }, { building: false });
    await m.search.start();
    await m.search.settle();
    expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", SEARCH_WORDS.printNotRefreshed(why)]]);
    expect(last(m)).toEqual({ is: "ready" });
    expect(m.search.offered()).toBe(true);
  });

  it("gives another encoder's index the reason and builds nothing", async () => {
    const s = setup();
    publishVersion(s.index, "bfloat16", OLDER);
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    const m = service(s, {}, { building: false });
    await m.search.start();
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.offIndex("version")));
    expect(m.fakes).toEqual([]);
    expect(m.installs).toEqual([]);
  });
});

describe("approving", () => {
  it("records the yes for the installed encoder, installs if needed and builds", async () => {
    const s = setup({ installed: false });
    const m = service(s);
    await m.search.start();
    expect(m.search.approve()).toBe("started");
    expect(m.search.offered()).toBe(true);
    await m.search.settle();
    expect(answerFor(s.project, ENCODER, s.data)).toBe("yes");
    expect(m.installs).toHaveLength(1);
    expect(refreshes(m)).toHaveLength(1);
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("says a build is already running", async () => {
    const s = setup();
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    expect(m.search.approve()).toBe("started");
    await until(() => refreshes(m).length === 1, "the build");
    expect(m.search.approve()).toBe("already");
    g.open();
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(1);
  });

  it("two services approving at once give one install, and both reach building", async () => {
    const s = setup({ installed: false });
    let installing = false;
    let real = 0;
    // One installer for both windows: another's install is refused while one runs, and the ready one is answered.
    const install = async (o: InstallOptions): Promise<Installed> => {
      const ready = isInstalled(o.paths);
      if (ready) return { is: "ready", ready };
      if (installing) return { is: "another window is installing" };
      installing = true;
      real++;
      await pause(100);
      installing = false;
      return { is: "ready", ready: installReady(s) };
    };
    const progressing: Script = { refresh: (c, f) => {
      c.onProgress?.({ done: 1, total: 1, seconds: 1 });
      return f.publish();
    } };
    const a = service(s, progressing, { install });
    const b = service(s, progressing, { install });
    await Promise.all([a.search.start(), b.search.start()]);
    expect([a.search.approve(), b.search.approve()]).toEqual(["started", "started"]);
    await Promise.all([a.search.settle(), b.search.settle()]);
    expect(real).toBe(1);
    for (const m of [a, b]) {
      expect(m.states.some((st) => st.is === "building")).toBe(true);
      expect(last(m)).toEqual({ is: "ready" });
    }
  });
});

describe("refreshing", () => {
  it("makes a fresh list before every try, each with the version CURRENT named just before it", async () => {
    const s = setup();
    const first = publishVersion(s.index);
    let other = "";
    const answers: ((f: Fake) => Refreshed)[] = [
      () => {
        writeFileSync(path.join(s.project, "b.ts"), "export const b = 2;\n");
        return { is: "busy" };
      },
      () => {
        // Another window publishes meanwhile, and a file is added.
        other = publishVersion(s.index);
        writeFileSync(path.join(s.project, "c.ts"), "export const c = 3;\n");
        return { is: "moved", current: other };
      },
      (f) => f.publish(),
    ];
    const m = service(s, { refresh: (_c, f) => answers.shift()!(f) });
    await m.search.start();
    // settle ends while a refresh waits after "busy" (Q9 (ii)), so the test waits for the third try.
    await until(() => refreshes(m).length === 3, "the third try");
    await m.search.settle();
    expect(refreshes(m).map((r) => [r.files, r.seen])).toEqual([
      [["a.ts"], first],
      [["a.ts", "b.ts"], first],
      [["a.ts", "b.ts", "c.ts"], other],
    ]);
  });

  it("still sends the list when the last indexable file was deleted", async () => {
    const s = setup();
    publishVersion(s.index);
    unlinkSync(path.join(s.project, "a.ts"));
    const m = service(s);
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m).map((r) => r.files)).toEqual([[]]);
  });

  it("sends nothing for a project folder that may not be read, and is off with the reason", async () => {
    const s = setup();
    publishVersion(s.index);
    rmSync(s.project, { recursive: true });
    const m = service(s);
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toEqual([]);
    // The whole line, with the lister's own reason for this folder (release 11 step 8).
    const listed = await indexable(s.project);
    expect(listed.is).toBe("refused");
    const reason = SEARCH_WORDS.projectRefused((listed as { reason: string }).reason);
    expect(last(m)).toEqual(offWith(reason));
    expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", reason]]);
    expect(m.search.offered()).toBe(false);
  });

  it("fails a refresh meeting a folder or .gitignore it cannot read, sending nothing, keeping the index", async () => {
    for (const unread of ["src", ".gitignore"]) {
      const s = setup();
      const v = publishVersion(s.index);
      // The lister's own report (release 11 step 8), given here as no permission is ever changed.
      const paths = [path.join(s.project, unread)];
      const m = service(s, {}, { list: async () => ({ is: "unread", paths }) });
      await m.search.start();
      await m.search.settle();
      expect(refreshes(m), unread).toEqual([]);
      expect(currentOf(s.index)).toBe(v);
      expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", SEARCH_WORDS.unread(paths as [string])]]);
      expect(last(m)).toEqual({ is: "ready" });
    }
  });

  it("restarts the process after one refresh with no answer and tries again with a fresh list", async () => {
    const s = setup();
    publishVersion(s.index);
    let tries = 0;
    const m = service(s, { refresh: (_c, f) =>
      ++tries === 1 ? { is: "not known", ours: false, reason: "the process ended" } : f.publish() });
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(2);
    expect(m.fakes[0]!.stops).toBe(1);
    expect(last(m)).toEqual({ is: "ready" });
    expect(m.errors).toEqual([]);
  });

  it("turns search off after two refreshes in a row with no answer, with one error row, and settles", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { refresh: () => ({ is: "not known", ours: false, reason: "the process ended" }) });
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(2);
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.noAnswerTwice));
    expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", SEARCH_WORDS.noAnswerTwice]]);
    expect(m.search.offered()).toBe(false);
  });

  it("does not try again after a refresh it ended itself by closing", async () => {
    const s = setup();
    publishVersion(s.index);
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the refresh");
    await m.search.close();
    expect(refreshes(m)).toHaveLength(1);
    expect(m.errors).toEqual([]);
    expect(last(m)).toEqual({ is: "closed" });
  });

  it("does not try again after a refresh cut by its own stop, a search having found the model unloadable", async () => {
    const s = setup();
    publishVersion(s.index);
    let cut: (() => void) | undefined;
    const m = service(s, {
      // Held until the process is stopped, which ends the call as Tachikoma's own (release 11 step 11).
      refresh: () => new Promise<Refreshed>((resolve) =>
        (cut = () => resolve({ is: "not known", ours: true, reason: "search's process was stopped" }))),
      stop: () => cut?.(),
      ask: () => ({ is: "could not be loaded", why: "a file was damaged" }),
    });
    await m.search.start();
    await until(() => cut !== undefined, "the refresh");
    await m.search.ask("where?");
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(1);
    expect(m.fakes).toHaveLength(1);
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.notLoaded("a file was damaged")));
  });

  it("in -p says what could not be read in -p's own words, sending nothing", async () => {
    const s = setup();
    publishVersion(s.index);
    const paths = [path.join(s.project, "src"), path.join(s.project, ".gitignore")] as [string, string];
    const m = service(s, {}, { building: false, list: async () => ({ is: "unread", paths }) });
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toEqual([]);
    expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", SEARCH_WORDS.printUnread(paths)]]);
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("turns search off for the session, with one error row, when its own work throws", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, {}, { list: async () => {
      throw new Error("the lister broke");
    } });
    await m.search.start();
    await m.search.settle();
    const reason = SEARCH_WORDS.wentWrong("the lister broke");
    expect(last(m)).toEqual(offWith(reason));
    expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", reason]]);
    expect(m.search.offered()).toBe(false);
  });

  it("says each failed refresh in the window in one error row, and goes on serving the index", async () => {
    const s = setup();
    publishVersion(s.index);
    const why = "the disk is full.";
    const m = service(s, { refresh: () => ({ is: "failed", outcome: "failed", why }) });
    await m.search.start();
    await m.search.settle();
    m.search.refresh();
    await m.search.settle();
    expect(m.errors.map((e) => [e.kind, e.attempted, e.message])).toEqual([
      ["search", "search", SEARCH_WORDS.notRefreshed(why)],
      ["search", "search", SEARCH_WORDS.notRefreshed(why)],
    ]);
    expect(last(m)).toEqual({ is: "ready" });
    expect(m.search.offered()).toBe(true);
  });

  it("says each distinct note of a published refresh once in the session, as a grey note", async () => {
    const s = setup();
    publishVersion(s.index);
    const results: Partial<Published>[] = [
      { fallback: "the card ran out of memory", notes: ["the priority could not be lowered"],
        skipped: { "could not be opened": 2, binary: 1 } },
      { fallback: "the card ran out of memory", notes: ["the priority could not be lowered"],
        skipped: { "could not be opened": 2 } },
      { notes: ["the priority could not be lowered"], skipped: { "could not be opened": 3 } },
      { skipped: { "could not be opened": 0 } },
    ];
    const m = service(s, { refresh: (_c, f) => ({ ...f.publish(), ...results.shift() }) });
    await m.search.start();
    await m.search.settle();
    for (let i = 0; i < 3; i++) {
      m.search.refresh();
      await m.search.settle();
    }
    expect(refreshes(m)).toHaveLength(4);
    expect(m.notes).toEqual([
      SEARCH_WORDS.fallback("the card ran out of memory"),
      SEARCH_WORDS.note("the priority could not be lowered"),
      SEARCH_WORDS.leftOut(2),
      SEARCH_WORDS.leftOut(3),
    ]);
    expect(m.errors).toEqual([]);
  });

  it("runs exactly once more for any number of requests made during a running refresh", async () => {
    const s = setup();
    publishVersion(s.index);
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the refresh");
    m.search.refresh();
    m.search.refresh();
    g.open();
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(2);
  });

  it("carries pieces done, total and the time left while building, and no time before the first piece", async () => {
    const s = setup();
    publishVersion(s.index);
    const steps: Progress[] = [{ done: 0, total: 4 }, { done: 1, total: 4, seconds: 2 }, { done: 2, total: 4,
      seconds: 3 }];
    const m = service(s, { refresh: (c, f) => {
      for (const p of steps) c.onProgress?.(p);
      return f.publish();
    } });
    await m.search.start();
    await m.search.settle();
    expect(m.states.filter((st) => st.is === "building")).toEqual([
      { is: "building", done: 0, total: 4 },
      { is: "building", done: 1, total: 4, secondsLeft: 6 },
      { is: "building", done: 2, total: 4, secondsLeft: 3 },
    ]);
    expect(m.search.offered()).toBe(true);
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("serves and refreshes a float32 index another window published, with no question, running or fresh", async () => {
    const s = setup();
    publishVersion(s.index);
    const running = service(s);
    await running.search.start();
    await running.search.settle();
    const float32 = publishVersion(s.index, "float32");
    running.search.refresh();
    await running.search.settle();
    expect(refreshes(running).at(-1)).toMatchObject({ seen: float32 });
    expect(await running.search.ask("where?")).toEqual(FOUND);
    const fresh = service(s);
    const now = publishVersion(s.index, "float32");
    await fresh.search.start();
    await fresh.search.settle();
    expect(refreshes(fresh)).toEqual([expect.objectContaining({ seen: now })]);
    for (const m of [running, fresh]) expect(m.states.some((st) => st.is === "waiting for a yes")).toBe(false);
  });
});

describe("two windows on one project", () => {
  it("the second gets busy and refreshes after the first, not instead of it", async () => {
    const s = setup();
    publishVersion(s.index);
    const lock: { writer: Fake | null } = { writer: null };
    const g = gate();
    let firstDone = 0;
    let secondDone = 0;
    const first = service(s, { refresh: async (c, f) => {
      lock.writer = f;
      const r = await held(c, g.opened, () => f.publish());
      lock.writer = null;
      firstDone = Date.now();
      return r;
    } });
    const busy: number[] = [];
    const second = service(s, { refresh: (_c, f) => {
      if (lock.writer) {
        busy.push(Date.now());
        return { is: "busy" };
      }
      secondDone = Date.now();
      return f.publish();
    } });
    await first.search.start();
    await until(() => lock.writer !== null, "the first window's writer");
    await second.search.start();
    await until(() => busy.length >= 2, "the second window trying again");
    expect(second.search.offered()).toBe(true);
    g.open();
    await until(() => secondDone > 0, "the second window's refresh");
    await Promise.all([first.search.settle(), second.search.settle()]);
    expect(firstDone).toBeGreaterThan(0);
    expect(secondDone).toBeGreaterThanOrEqual(firstDone);
    expect(refreshes(second).length).toBe(busy.length + 1);
  });

  it("the first closed mid-write: the second goes on getting busy until that writer has ended", async () => {
    const s = setup();
    publishVersion(s.index);
    const lock: { writer: Fake | null } = { writer: null };
    let ended = 0;
    const first = service(s, {
      refresh: (c, f) => {
        lock.writer = f;
        // The call is cut when the service closes, and the writer goes on until the process is stopped.
        return held(c, new Promise(() => {}), () => f.publish());
      },
      stop: async (f) => {
        if (lock.writer !== f) return;
        await pause(200);
        lock.writer = null;
        ended = Date.now();
      },
    });
    const busy: number[] = [];
    let through = 0;
    const second = service(s, { refresh: (_c, f) => {
      if (lock.writer) {
        busy.push(Date.now());
        return { is: "busy" };
      }
      through = Date.now();
      return f.publish();
    } });
    await first.search.start();
    await until(() => lock.writer !== null, "the first window's writer");
    await second.search.start();
    await until(() => busy.length >= 1, "the second window queued");
    await first.search.close();
    const closed = Date.now();
    expect(ended).toBeGreaterThan(0);
    expect(closed).toBeGreaterThanOrEqual(ended);
    await until(() => through > 0, "the second window's refresh");
    await second.search.settle();
    expect(busy.every((at) => at <= ended)).toBe(true);
    expect(through).toBeGreaterThanOrEqual(ended);
    expect(last(second)).toEqual({ is: "ready" });
  });
});

describe("what the process reports", () => {
  it("repairs a matching index with damaged vectors: the tool errs until the fresh version is published", async () => {
    const s = setup();
    publishVersion(s.index);
    const g = gate();
    let fixed = false;
    const m = service(s, {
      status: () => status({ searchable: { state: "no", why: "its vectors failed their checks" } }),
      refresh: (c, f) => held(c, g.opened, () => {
        fixed = true;
        return f.publish();
      }),
      ask: () => (fixed ? FOUND : { is: "damaged", why: "its vectors failed their checks" }),
    });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the repair");
    expect(m.search.offered()).toBe(true);
    expect(await m.search.ask("where?")).toEqual({ is: "unreadable", why: "its vectors failed their checks" });
    g.open();
    await m.search.settle();
    expect(await m.search.ask("where?")).toEqual(FOUND);
  });

  it("in -p leaves a damaged index unwritten and turns search off with the reason", async () => {
    const s = setup();
    const v = publishVersion(s.index);
    const m = service(s, { status: () => status({ searchable: { state: "no", why: "damaged" } }) },
      { building: false });
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toEqual([]);
    expect(currentOf(s.index)).toBe(v);
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.printDamaged));
    expect(m.errors.map((e) => e.message)).toEqual([SEARCH_WORDS.printDamaged]);
  });

  it("is off, scheduling nothing, when the process says this machine cannot run the index's bfloat16", async () => {
    for (const building of [true, false]) {
      const s = setup({ bfloat16: true });
      publishVersion(s.index);
      const m = service(s, { status: () => status({
        record: { state: "another encoder", precision: "bfloat16", why: "in bfloat16, which this machine cannot run" },
        machine: { device: "cpu", bfloat16: false } }) }, { building });
      await m.search.start();
      await m.search.settle();
      expect(refreshes(m), String(building)).toEqual([]);
      expect(last(m)).toEqual(offWith(SEARCH_WORDS.offIndex("machine")));
      expect(m.errors.map((e) => e.message)).toEqual([SEARCH_WORDS.offIndex("machine")]);
      expect(m.search.offered()).toBe(false);
    }
  });

  it("goes off when the model cannot be loaded, marks the install not ready, and approve installs again", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { status: (f) => (f === m.fakes[0]
      ? status({ model: { state: "could not be loaded", why: "a file was damaged" } })
      : status()) });
    await m.search.start();
    await m.search.settle();
    const reason = SEARCH_WORDS.notLoaded("a file was damaged");
    expect(last(m)).toEqual(offWith(reason));
    expect(m.errors.map((e) => e.message)).toEqual([reason]);
    expect(m.search.offered()).toBe(false);
    expect(isInstalled(searchPaths(s.data))).toBe(null);
    expect(m.fakes[0]!.stops).toBe(1);
    expect(m.search.approve()).toBe("started");
    await m.search.settle();
    expect(m.installs).toHaveLength(1);
    expect(m.fakes).toHaveLength(2);
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("leaves out empty brackets when the process gives no reason the model could not be loaded", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { status: () => status({ model: { state: "could not be loaded" } }) });
    await m.search.start();
    await m.search.settle();
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.notLoaded("")));
    expect(SEARCH_WORDS.notLoaded("")).not.toContain("()");
  });

  // Search set up again after the launch found the model could not be loaded, its install held until `g` opens or
  // the service closes.
  async function reinstalling(s: Setup) {
    const g = gate();
    const m = service(s, { status: (f) => (f === m.fakes[0]
      ? status({ model: { state: "could not be loaded", why: "a file was damaged" } })
      : status()) }, { install: async (o) => {
      await Promise.race([g.opened, new Promise((resolve) => o.signal?.addEventListener("abort", resolve))]);
      return o.signal?.aborted ? { is: "stopped" } : { is: "ready", ready: installReady(s) };
    } });
    await m.search.start();
    await m.search.settle();
    expect(isInstalled(searchPaths(s.data))).toBe(null);
    expect(m.search.approve()).toBe("started");
    await until(() => last(m).is === "installing", "the install");
    return { m, g };
  }

  it("while set up again over an existing index, says the index cannot be searched until that is done", async () => {
    const s = setup();
    publishVersion(s.index);
    const { m, g } = await reinstalling(s);
    expect(await m.search.ask("where?")).toEqual({ is: "setting up again" });
    g.open();
    await m.search.settle();
    expect(await m.search.ask("where?")).toEqual(FOUND);
  });

  it("says the same over an index that cannot be read or is another encoder's (the user's choice)", async () => {
    for (const kind of ["unreadable", "another encoder"]) {
      const s = setup();
      const v = publishVersion(s.index);
      const { m } = await reinstalling(s);
      // Published meanwhile, as another window or a damaged disk would leave it.
      if (kind === "unreadable") writeFileSync(path.join(s.index, v, "record.json"), "not a record");
      else publishVersion(s.index, "bfloat16", OLDER);
      expect(await m.search.ask("where?"), kind).toEqual({ is: "setting up again" });
      await m.search.close();
    }
  });

  it("ends a question's read of the index at once when the turn is cancelled", async () => {
    const s = setup();
    publishVersion(s.index);
    const { m } = await reinstalling(s);
    const before = new AbortController();
    before.abort();
    expect(await m.search.ask("where?", before.signal)).toEqual({ is: "cancelled" });
    const during = new AbortController();
    const asked = m.search.ask("where?", during.signal);
    during.abort();
    expect(await asked).toEqual({ is: "cancelled" });
  });

  it("closes without an error when the process's stop fails, after that stop has ended", async () => {
    const s = setup();
    publishVersion(s.index);
    let ended = false;
    const m = service(s, { stop: async () => {
      await pause(50);
      ended = true;
      throw new Error("the stop broke");
    } });
    await m.search.start();
    await m.search.settle();
    await expect(m.search.close()).resolves.toBeUndefined();
    expect(ended).toBe(true);
    expect(m.errors).toEqual([]);
    expect(last(m)).toEqual({ is: "closed" });
  });

  it("keeps the one row and its reason when stopping the process whose model was lost fails", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, {
      status: () => status({ model: { state: "could not be loaded", why: "a file was damaged" } }),
      stop: (f) => (f.stops === 1 ? Promise.reject(new Error("the stop broke")) : undefined), // the close's stops
    });
    await m.search.start();
    await m.search.settle();
    await until(() => m.fakes[0]?.stops === 1, "the stop");
    await pause(20); // the failed stop's own handling
    const reason = SEARCH_WORDS.notLoaded("a file was damaged");
    expect(last(m)).toEqual(offWith(reason));
    expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", reason]]);
  });

  it("goes off the same way when a search finds the model cannot be loaded", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { ask: () => ({ is: "could not be loaded", why: "a file was damaged" }) });
    await m.search.start();
    await m.search.settle();
    const reason = SEARCH_WORDS.notLoaded("a file was damaged");
    expect(await m.search.ask("where?")).toEqual({ is: "off", reason });
    expect(m.search.offered()).toBe(false);
    expect(await m.search.ask("again?")).toEqual({ is: "withheld" });
    expect(isInstalled(searchPaths(s.data))).toBe(null);
    expect(m.errors).toHaveLength(1);
  });

  it("goes off the same way when a refresh finds the model cannot be loaded", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s,
      { refresh: () => ({ is: "failed", outcome: "could not be loaded", why: "a file was damaged" }) });
    await m.search.start();
    await m.search.settle();
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.notLoaded("a file was damaged")));
    expect(m.errors).toHaveLength(1);
    expect(isInstalled(searchPaths(s.data))).toBe(null);
    expect(m.fakes[0]!.stops).toBe(1);
  });

  // Codex fourth review, point 2: another window set search up again while this window's process still ran.
  it("leaves a newer install in place when a process started from an older one cannot load the model", async () => {
    const s = setup();
    publishVersion(s.index);
    const now = isInstalled(searchPaths(s.data))!;
    const m = service(s, { ask: (_q, f): Asked =>
      (f === m.fakes[0] ? { is: "could not be loaded", why: "a file was damaged" } : FOUND) });
    await m.search.start();
    await m.search.settle();
    m.fakes[0]!.installed = { ...now, model: path.join(path.dirname(now.model), "an older install") };
    const reason = SEARCH_WORDS.notLoaded("a file was damaged");
    expect(await m.search.ask("where?")).toEqual({ is: "off", reason });
    expect(isInstalled(searchPaths(s.data))).toEqual(now);
    // /index then starts a process from the newer install, with nothing to set up.
    expect(m.search.approve()).toBe("started");
    await m.search.settle();
    expect(m.installs).toEqual([]);
    expect(m.fakes).toHaveLength(2);
    expect(last(m)).toEqual({ is: "ready" });
    expect(await m.search.ask("where?")).toEqual(FOUND);
  });

  it("stays ready and offered when the card has no room for a search", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { ask: () => ({ is: "no room", why: "the card is full" }) });
    await m.search.start();
    await m.search.settle();
    expect(await m.search.ask("where?")).toEqual({ is: "no room", why: "the card is full" });
    expect(last(m)).toEqual({ is: "ready" });
    expect(m.search.offered()).toBe(true);
    expect(m.errors).toEqual([]);
  });
});

// The design's "Other machines" (the step 20 review, the user's choice): a set-up on a machine whose only graphics card
// is AMD's says the approved line, once, when an install really runs; the launch's own yes and saved yes have said it
// in the launch's lines already.
describe("the AMD line", () => {
  const AMD_ONLY = { nvidia: false, amd: true };
  // An installer that, as the real one does once it installs, reports the cards it set up for, then lays out a ready
  // install.
  const installingWith = (s: Setup, card: { nvidia: boolean; amd: boolean }) => async (o: InstallOptions) => {
    o.onCard?.(card);
    return { is: "ready", ready: installReady(s) } as Installed;
  };

  it("is said once when /index sets search up on a machine whose only card is AMD's", async () => {
    const s = setup({ installed: false });
    const m = service(s, {}, { install: installingWith(s, AMD_ONLY) });
    expect(m.search.approve()).toBe("started");
    await m.search.settle();
    expect(last(m)).toEqual({ is: "ready" });
    expect(m.notes.filter((n) => n === SEARCH_WORDS.amd)).toHaveLength(1);
    // Installed now: a second /index installs nothing, and says nothing about the card.
    expect(m.search.approve()).toBe("started");
    await m.search.settle();
    expect(m.notes.filter((n) => n === SEARCH_WORDS.amd)).toHaveLength(1);
  });

  it("is not said with an NVIDIA card beside the AMD one, nor with no card", async () => {
    for (const card of [{ nvidia: true, amd: true }, { nvidia: false, amd: false }]) {
      const s = setup({ installed: false });
      const m = service(s, {}, { install: installingWith(s, card) });
      m.search.approve();
      await m.search.settle();
      expect(last(m)).toEqual({ is: "ready" });
      expect(m.notes).not.toContain(SEARCH_WORDS.amd);
    }
  });

  it("is not said again for the launch's yes or a saved yes, whose launch lines said it", async () => {
    const s = setup({ installed: false });
    const m = service(s, {}, { install: installingWith(s, AMD_ONLY) });
    m.search.approve({ launch: true });
    await m.search.settle();
    expect(last(m)).toEqual({ is: "ready" });
    const t = setup({ installed: false });
    await saveAnswer(t.project, "yes", ENCODER, t.data);
    const n = service(t, {}, { install: installingWith(t, AMD_ONLY) });
    await n.search.start();
    await n.search.settle();
    expect(last(n)).toEqual({ is: "ready" });
    expect([...m.notes, ...n.notes]).not.toContain(SEARCH_WORDS.amd);
  });
});

describe("offered, and why not", () => {
  const failingInstall = (r: Installed) => async () => r;
  for (const [what, r, reason] of [
    ["a failed install", { is: "failed", reason: "uv said no" }, SEARCH_WORDS.setUpFailed("uv said no")],
    ["a wrong model hash", { is: "model hash" }, SEARCH_WORDS.modelHash],
  ] as [string, Installed, string][]) {
    it(`is withdrawn after ${what}, with its reason and one error row`, async () => {
      const s = setup({ installed: false });
      const m = service(s, {}, { install: failingInstall(r) });
      await m.search.start();
      m.search.approve();
      await m.search.settle();
      expect(last(m)).toEqual(offWith(reason));
      expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", reason]]);
      expect(m.search.offered()).toBe(false);
    });
  }

  it("is off with the no-uv line and no error row when uv is missing, as memory is (the launch says it)", async () => {
    const s = setup({ installed: false });
    const m = service(s, {}, { install: async () => ({ is: "no uv" }) });
    await m.search.start();
    m.search.approve();
    await m.search.settle();
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.noUv));
    expect(m.errors).toEqual([]);
    expect(m.search.offered()).toBe(false);
  });

  for (const [what, again, reason] of [
    ["a process that will not start", false, SEARCH_WORDS.notStarted("exit code: 1")],
    ["a process that will not start again", true, SEARCH_WORDS.notRestarted("exit code: 1")],
  ] as [string, boolean, string][]) {
    it(`is withdrawn after ${what}, with its reason and one error row`, async () => {
      const s = setup();
      publishVersion(s.index);
      const off = { is: "off", again, reason: "exit code: 1" } as const;
      const m = service(s, { status: () => off, refresh: () => off });
      await m.search.start();
      await m.search.settle();
      expect(last(m)).toEqual(offWith(reason));
      expect(m.errors.map((e) => [e.kind, e.message])).toEqual([["search", reason]]);
      expect(m.search.offered()).toBe(false);
      expect(await m.search.ask("where?")).toEqual({ is: "withheld" });
    });
  }

  it("is offered while an approved install runs, and answers that there is no index yet", async () => {
    const s = setup({ installed: false });
    const g = gate();
    const m = service(s, {}, { install: async () => {
      await g.opened;
      return { is: "ready", ready: installReady(s) };
    } });
    await m.search.start();
    expect(m.search.offered()).toBe(false);
    m.search.approve();
    expect(last(m)).toEqual({ is: "installing" });
    expect(m.search.offered()).toBe(true);
    expect(await m.search.ask("where?")).toEqual({ is: "no index" });
    g.open();
    await m.search.settle();
    expect(m.search.offered()).toBe(true);
  });
});

describe("settling and closing", () => {
  it("settles when the refresh ends", async () => {
    const s = setup();
    publishVersion(s.index);
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the refresh");
    let settled = false;
    const done = m.search.settle().then(() => (settled = true));
    await pause(100);
    expect(settled).toBe(false);
    g.open();
    await done;
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("settles at once when cut, or when its signal had already fired, the refresh going on", async () => {
    const s = setup();
    publishVersion(s.index);
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the refresh");
    const v = currentOf(s.index);
    const cut = new AbortController();
    const done = m.search.settle(cut.signal);
    cut.abort();
    await done;
    await m.search.settle(AbortSignal.abort());
    expect(currentOf(s.index)).toBe(v); // the refresh is still held
    g.open();
    await m.search.settle();
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("does not wait for another window's build lock (Q9 (ii)): settles while a refresh waits after busy", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { refresh: () => ({ is: "busy" }) });
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m).length).toBeGreaterThanOrEqual(1);
  });

  // The step 17 review (the user's choice): a window left during its own build does not wait for it, so the service
  // says when that build runs, from the yes to its end; a refresh of a matching index is not one.
  it("says this window's own build is running from the yes to the build's end", async () => {
    const s = setup({ installed: false });
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    expect(m.search.buildRunning()).toBe(false);
    m.search.approve();
    expect(m.search.buildRunning()).toBe(true);
    await until(() => refreshes(m).length === 1, "the build");
    expect(m.search.buildRunning()).toBe(true);
    g.open();
    await m.search.settle();
    expect(m.search.buildRunning()).toBe(false);
  });

  it("does not call a refresh of a matching index this window's own build", async () => {
    const s = setup();
    publishVersion(s.index);
    const g = gate();
    const m = service(s, { refresh: (c, f) => held(c, g.opened, () => f.publish()) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the refresh");
    expect(m.search.buildRunning()).toBe(false);
    g.open();
    await m.search.settle();
  });

  it("closes at once during a wait, stopping the process", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s, { refresh: () => ({ is: "busy" }) });
    await m.search.start();
    await until(() => refreshes(m).length === 1, "the first try");
    const before = Date.now();
    await m.search.close();
    // Well inside the wait it cut, which had most of its RETRY still to run (a test-only bound).
    expect(Date.now() - before).toBeLessThan(RETRY / 2);
    expect(m.fakes[0]!.stops).toBe(1);
    expect(last(m)).toEqual({ is: "closed" });
    await pause(RETRY + 100);
    expect(refreshes(m)).toHaveLength(1);
  });

  // Codex review, point 4: a close during the refresh's listing does not wait for the whole walk, and the listing it
  // cut is never sent. The stand-in walk ends when its signal fires, giving the real lister's answer then, or after
  // RETRY * 4 as a slow walk that was never told.
  it("ends the refresh's listing on a close, sending and publishing nothing", async () => {
    const s = setup();
    const v = publishVersion(s.index);
    let listing = false;
    const list = (root: string, signal?: AbortSignal) =>
      new Promise<Listed>((resolve) => {
        listing = true;
        const end = () => {
          clearTimeout(slow);
          void indexable(root, undefined, undefined, signal).then(resolve);
        };
        const slow = setTimeout(end, RETRY * 4);
        if (signal?.aborted) end();
        else signal?.addEventListener("abort", end, { once: true });
      });
    const m = service(s, {}, { list });
    await m.search.start();
    await until(() => listing, "the listing");
    const closed = m.search.close().then(() => "closed");
    expect(await Promise.race([closed, pause(RETRY * 2).then(() => "still listing")])).toBe("closed");
    expect(refreshes(m)).toEqual([]);
    expect(currentOf(s.index)).toBe(v);
  });
});

// Codex second review, point 1: "An index that does not match never starts a build on its own" (the design, "An index
// from an older version"). A window serving a matching index, whose refresh then finds another encoder's index (another
// window, another version, published it), rebuilds over it only with the user's yes.
describe("another encoder's index published during the session", () => {
  it("is not rebuilt by a window with no yes: nothing is sent, and search goes off saying why", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s);
    await m.search.start();
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(1);
    const other = publishVersion(s.index, "bfloat16", OLDER);
    m.search.refresh();
    await m.search.settle();
    expect(refreshes(m)).toHaveLength(1);
    expect(currentOf(s.index)).toBe(other);
    expect(last(m)).toEqual(offWith(SEARCH_WORDS.offIndex("version")));
    expect(m.errors.map((e) => e.message)).toEqual([SEARCH_WORDS.offIndex("version")]);
  });

  it("is rebuilt by a window with the saved yes for the installed encoder", async () => {
    const s = setup();
    publishVersion(s.index);
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    const m = service(s);
    await m.search.start();
    await m.search.settle();
    const other = publishVersion(s.index, "bfloat16", OLDER);
    m.search.refresh();
    await m.search.settle();
    expect(refreshes(m).map((r) => [r.seen, r.whole])).toEqual([[expect.any(String), true], [other, true]]);
    expect(last(m)).toEqual({ is: "ready" });
  });

  it("is rebuilt by a window whose user said yes in this session (/index)", async () => {
    const s = setup();
    publishVersion(s.index);
    const m = service(s);
    await m.search.start();
    await m.search.settle();
    expect(m.search.approve()).toBe("started");
    await m.search.settle();
    rmSync(answerFile(s.index, ENCODER)); // the yes is this session's, whether or not it was saved
    const other = publishVersion(s.index, "bfloat16", OLDER);
    m.search.refresh();
    await m.search.settle();
    expect(refreshes(m).at(-1)).toMatchObject({ seen: other, whole: true });
    expect(last(m)).toEqual({ is: "ready" });
  });
});

// The user's choice after the CI failures (build-ci-fix.md): a project folder written another way than its real path
// hashes for the whole session as it did when the session started, once the folder is gone too, so its saved yes is
// found and its answers are kept in its own index folder.
describe("a project folder written another way, gone during the session", () => {
  // The project's folder as Temp gives the test's folder: its 8.3 short name when Temp is written so, as
  // C:\Users\RUNNER~1 on GitHub's Windows runner, otherwise its real path; or through a link to it (a junction on
  // Windows).
  const WAYS = ["Temp", "link"] as const;
  function writtenAs(s: Setup, way: (typeof WAYS)[number]): string {
    if (way === "Temp") return path.join(tmpdir(), path.basename(s.top), "project");
    const link = path.join(s.top, "link");
    symlinkSync(s.project, link, "junction");
    return link;
  }

  it("finds the saved yes over another encoder's index, and is off saying the folder may not be read", async () => {
    for (const way of WAYS) {
      const s = setup();
      const root = writtenAs(s, way);
      publishVersion(s.index);
      await saveAnswer(root, "yes", ENCODER, s.data);
      const m = service(s, {}, { root });
      await m.search.start();
      await m.search.settle();
      expect(last(m), way).toEqual({ is: "ready" });
      rmSync(s.project, { recursive: true });
      publishVersion(s.index, "bfloat16", OLDER);
      m.search.refresh();
      await m.search.settle();
      const listed = await indexable(root);
      expect(listed.is, way).toBe("refused");
      expect(last(m), way).toEqual(offWith(SEARCH_WORDS.projectRefused((listed as { reason: string }).reason)));
    }
  });

  it("keeps /index's yes in the session's own index folder", async () => {
    for (const way of WAYS) {
      const s = setup();
      const root = writtenAs(s, way);
      publishVersion(s.index);
      const m = service(s, {}, { root });
      await m.search.start();
      await m.search.settle();
      rmSync(s.project, { recursive: true });
      expect(m.search.approve(), way).toBe("started");
      await m.search.settle();
      expect(readdirSync(path.join(s.data, "index")), way).toEqual([path.basename(s.index)]);
      expect(answerFor(s.project, ENCODER, s.data), way).toBe("yes");
    }
  });
});

describe("with the real process", () => {
  it("starts the installed Python on the project's index and build lock, and refreshes through it", async () => {
    const s = setup();
    const v = publishVersion(s.index);
    const control = path.join(s.top, "control");
    mkdirSync(control);
    const matching = (status() as { status: Status }).status;
    writeFileSync(path.join(control, "settings.json"), JSON.stringify({ status: { ...matching, current: v } }));
    const m = service(s, {}, { process: (o) => new SearchProcess({ ...o,
      launch: (_file, args) => ({ command: process.execPath, args: [STANDIN, "--control", control, ...args] }) }) });
    await m.search.start();
    await m.search.settle();
    const record = readFileSync(path.join(control, "record.jsonl"), "utf8").trim().split("\n")
      .map((l) => JSON.parse(l) as { start?: { argv: string[] }; call?: { name: string; arguments: Sent } });
    const argv = record.find((e) => e.start)!.start!.argv;
    expect(argv.slice(-3, -1)).toEqual([s.index, path.join(lockFolder(s.project, s.data), "build.lock")]);
    const call = record.find((e) => e.call?.name === "refresh")!.call!.arguments;
    expect(call).toMatchObject({ seen: v, whole: true });
    expect((call.files as unknown as [string, string][]).map(([, shown]) => shown)).toEqual(["a.ts"]);
    expect(last(m)).toEqual({ is: "ready" });
    await m.search.close();
    expect(readdirSync(control)).toContain("record.jsonl");
  });
});
