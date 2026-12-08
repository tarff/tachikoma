import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { envPython, type Ready } from "../../src/search/install.js";
import { refreshOnce } from "../../src/search/once.js";
import { ENCODER, indexFolder, searchPaths } from "../../src/search/paths.js";
import type { Proc } from "../../src/search/search.js";
import type { ProcessOptions, RefreshCall, Refreshed, StatusRead } from "../../src/search/process.js";
import { SEARCH_WORDS } from "../../src/search/words.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 17: `tachi review`'s one refresh after a review that applied something, where no window and
// no search service exist. It reads the settings itself, and refreshes the project's index only with search on,
// installed and a published index that matches; otherwise it starts no process and says nothing. The process is a
// stand-in in this file; every folder is one the test made.

// A home with its settings file holding `settings` (a string as it is, an object as JSON; none for no file), a data
// folder, installed unless told not, and a project holding one file, its index published by `encoder` unless none.
function world(o: { settings?: string | object; installed?: boolean; encoder?: typeof ENCODER | null } = {}) {
  const top = tempDir("tachi-search-once-");
  const home = path.join(top, "home");
  const data = path.join(top, "data");
  const project = path.join(top, "project");
  mkdirSync(path.join(home, ".tachikoma"), { recursive: true });
  mkdirSync(project);
  writeFileSync(path.join(project, "a.ts"), "export const a = 1;\n");
  if (o.settings !== undefined) {
    const text = typeof o.settings === "string" ? o.settings : JSON.stringify(o.settings);
    writeFileSync(path.join(home, ".tachikoma", "settings.json"), text);
  }
  if (o.installed ?? true) installReady(data);
  if (o.encoder !== null) publish(indexFolder(project, data), o.encoder ?? ENCODER);
  return { home, data, project };
}

// A ready install as step 10's installer leaves it (as tests/search/search.test.ts lays one out).
function installReady(data: string) {
  const paths = searchPaths(data);
  const env = path.join(paths.envParent.nvidia, "abc123", "env");
  const model = path.join(paths.modelParent, "def456");
  mkdirSync(path.dirname(envPython(env)), { recursive: true });
  writeFileSync(envPython(env), "a stand-in for the environment's Python\n");
  mkdirSync(model, { recursive: true });
  writeFileSync(path.join(model, "config.json"), "{}\n");
  for (const dir of [paths.home, paths.tmp]) mkdirSync(dir, { recursive: true });
  const ready: Ready = { set: "nvidia", revision: ENCODER.revision, env, model, files: { "config.json": 3 },
    machine: { device: "cuda", bfloat16: true } };
  writeFileSync(paths.ready, JSON.stringify(ready));
}

// A published version with its record, CURRENT switched to it, as step 3's writer leaves one.
function publish(index: string, encoder: typeof ENCODER) {
  const name = "gen-20261207T000000000001Z";
  mkdirSync(path.join(index, name), { recursive: true });
  writeFileSync(path.join(index, name, "record.json"),
    JSON.stringify({ encoder: { ...encoder, precision: "bfloat16" }, fallback: false }));
  writeFileSync(path.join(index, name, "done"), "");
  writeFileSync(path.join(index, "CURRENT"), name);
  writeFileSync(path.join(index, "PUBLISHED"), "");
}

const STATUS: StatusRead = { is: "status", status: {
  current: "gen-20261207T000000000001Z", record: { state: "matches", precision: "bfloat16" },
  searchable: { state: "yes" }, "saved work": false, machine: { device: "cuda", bfloat16: true },
  model: { state: "loaded", device: "cuda", precision: "bfloat16" } } };

// The stand-in process: its status says the index matches; each refresh is recorded with the files it was sent and
// whether it may encode the whole project, and publishes once the test lets it, or answers `answer` when given.
function standIn(answer?: Refreshed) {
  const made: ProcessOptions[] = [];
  const refreshes: { files: string[]; whole: boolean }[] = [];
  let stops = 0;
  let open!: () => void;
  const held = new Promise<void>((resolve) => (open = resolve));
  const process = (o: ProcessOptions): Proc => {
    made.push(o);
    return {
      status: async () => STATUS,
      refresh: async (c: RefreshCall) => {
        refreshes.push({ files: c.files.map(([, shown]) => shown), whole: c.whole });
        await held;
        if (answer) return answer;
        return { is: "published", version: "gen-2", precision: "bfloat16", device: "cuda", fallback: null, pieces: 1,
          encoded: 1, skipped: {}, notes: [] };
      },
      ask: async () => ({ is: "no index" }),
      stop: async () => void stops++,
    };
  };
  return { process, made, refreshes, stops: () => stops, open };
}

describe("refreshOnce", () => {
  it("refreshes a matching index once, saying it waits, never encoding the whole project, and stops its process",
    async () => {
      const w = world({ settings: {} });
      const s = standIn();
      const said: string[] = [];
      const errs: string[] = [];
      const done = refreshOnce(w.project, { say: (line) => said.push(line), err: (line) => errs.push(line),
        home: w.home, data: w.data, process: s.process });
      await expect.poll(() => s.refreshes.length).toBe(1);
      expect(said).toEqual([SEARCH_WORDS.exitWait]);
      s.open();
      await done;
      expect(s.refreshes).toEqual([{ files: ["a.ts"], whole: false }]);
      expect(s.made).toHaveLength(1);
      expect(s.stops()).toBe(1);
      expect(errs).toEqual([]);
    });

  it("refreshes with no settings file, search being on by default", async () => {
    const w = world();
    const s = standIn();
    s.open();
    await refreshOnce(w.project, { say: () => {}, err: () => {}, home: w.home, data: w.data, process: s.process });
    expect(s.refreshes).toHaveLength(1);
  });

  // The step 17 review (the user's choice): the service's rows are printed as -p prints them, each its approved line,
  // a failed refresh's among them.
  it.each([
    ["a failed refresh", { is: "failed", outcome: "failed", why: "made-up reason" },
      SEARCH_WORDS.printNotRefreshed("made-up reason")],
    ["a process that could not be started", { is: "off", again: false, reason: "made-up reason" },
      SEARCH_WORDS.notStarted("made-up reason")],
  ] as [string, Refreshed, string][])("prints the service's line after %s, and stops its process", async (_how, answer,
    line) => {
    const w = world({ settings: {} });
    const s = standIn(answer);
    s.open();
    const said: string[] = [];
    const errs: string[] = [];
    await refreshOnce(w.project, { say: (l) => said.push(l), err: (l) => errs.push(l), home: w.home, data: w.data,
      process: s.process });
    expect(s.refreshes).toHaveLength(1);
    expect(errs).toEqual([line]);
    expect(said).toEqual([SEARCH_WORDS.exitWait]);
    expect(s.stops()).toBe(1);
  });

  it.each([
    ["search is off in the settings", { settings: { search: false } }],
    ["the settings file cannot be read", { settings: "{ not json" }],
    ["search is not installed", { installed: false }],
    ["the index is another encoder's", { encoder: { ...ENCODER, revision: "0".repeat(40) } }],
    ["nothing is published", { encoder: null }],
  ] as [string, Parameters<typeof world>[0]][])("starts no process and says nothing when %s", async (_why, o) => {
    const w = world(o);
    const s = standIn();
    s.open();
    const said: string[] = [];
    await refreshOnce(w.project, { say: (line) => said.push(line), err: (line) => said.push(line), home: w.home,
      data: w.data, process: s.process });
    expect(s.made).toEqual([]);
    expect(said).toEqual([]);
  });
});
