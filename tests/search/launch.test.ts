import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { answerFor, saveAnswer } from "../../src/search/asked.js";
import { envPython, isInstalled, type Ready } from "../../src/search/install.js";
import { type Launch, type LaunchFacts, launch, needsCard } from "../../src/search/launch.js";
import { ENCODER, indexFolder, searchPaths } from "../../src/search/paths.js";
import { type IndexRecord, published } from "../../src/search/published.js";
import { SEARCH_WORDS as W } from "../../src/search/words.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 16: what the launch does about search, from the setting, the mode, whether search is installed,
// the saved answer for the installed encoder, what is published and whether uv is found. One named case for each
// pairing of answer and what is published, in the window and in -p; then no uv, the cards, and two read from folders
// the test made, through step 10's and step 12's own readers.

const NOTHING: IndexRecord = { state: "nothing" };
const MATCHES: IndexRecord = { state: "matches", precision: "bfloat16" };
const VERSION: IndexRecord = { state: "another encoder", precision: "bfloat16", why: "version" };
const UNREADABLE: IndexRecord = { state: "unreadable" };

// Installed, uv found, an NVIDIA card, no answer and nothing published, in the window, on Windows x64.
const facts = (more: Partial<LaunchFacts> = {}): LaunchFacts => ({
  search: true, interactive: true, installed: true, answer: null, record: NOTHING, uv: true,
  card: { nvidia: true, amd: false }, system: "win32", arch: "x64", ...more });
const print = (more: Partial<LaunchFacts> = {}) => launch(facts({ interactive: false, ...more }));
const NVIDIA_WINDOWS = { set: "nvidia", system: "win32", arch: "x64" } as const;
const quiet = (offered: boolean): Launch => ({ start: true, offered, say: [] });

describe("the launch, in the window", () => {
  it("does nothing with search switched off", () => {
    for (const answer of [null, "yes", "no"] as const) {
      for (const record of [NOTHING, MATCHES, VERSION, UNREADABLE]) {
        expect(launch(facts({ search: false, answer, record }))).toEqual({ start: false, offered: false, say: [] });
      }
    }
  });

  it("no answer, nothing published: asks the first-build question", () => {
    expect(launch(facts())).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.firstBuild(), yes: [W.started("build", false)], no: W.saidNo } });
  });

  it("no answer, nothing published, not installed: the question names the download", () => {
    expect(launch(facts({ installed: false }))).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.firstBuild(NVIDIA_WINDOWS), yes: [W.started("build", true)], no: W.saidNo } });
  });

  it("no answer, a matching index: used and refreshed, nothing asked", () => {
    expect(launch(facts({ record: MATCHES }))).toEqual(quiet(true));
  });

  it("no answer, a matching index but search not installed: asks, and a yes sets up and refreshes", () => {
    expect(launch(facts({ record: MATCHES, installed: false }))).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.firstBuild(NVIDIA_WINDOWS), yes: [W.started("refresh", true)], no: W.saidNo } });
  });

  it("no answer, another encoder's index: asks the rebuild question", () => {
    expect(launch(facts({ record: VERSION }))).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.rebuild("version"), yes: [W.started("rebuild", false)], no: W.saidNoRebuild } });
  });

  it("no answer, a record that cannot be read: asks the first-build question", () => {
    expect(launch(facts({ record: UNREADABLE }))).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.firstBuild(), yes: [W.started("build", false)], no: W.saidNo } });
  });

  it("a yes, nothing published: carries on, offered, nothing asked", () => {
    expect(launch(facts({ answer: "yes" }))).toEqual({ start: true, offered: true, say: [W.carryingOn(false)] });
    expect(launch(facts({ answer: "yes", installed: false })))
      .toEqual({ start: true, offered: true, say: [W.carryingOn(true)] });
  });

  it("a yes, a matching index: used and refreshed, nothing said", () => {
    expect(launch(facts({ answer: "yes", record: MATCHES }))).toEqual(quiet(true));
  });

  it("a yes, the old encoder's index: carries on building without asking", () => {
    expect(launch(facts({ answer: "yes", record: VERSION }))).toEqual({ start: true, offered: true,
      say: [W.carryingOn(false)] });
  });

  it("a yes, a record that cannot be read: builds", () => {
    expect(launch(facts({ answer: "yes", record: UNREADABLE }))).toEqual({ start: true, offered: true,
      say: [W.carryingOn(false)] });
  });

  it("a no, nothing published: nothing said, nothing asked again", () => {
    expect(launch(facts({ answer: "no" }))).toEqual(quiet(false));
    expect(launch(facts({ answer: "no", installed: false }))).toEqual(quiet(false));
  });

  it("a no, a matching index: still used and refreshed", () => {
    expect(launch(facts({ answer: "no", record: MATCHES }))).toEqual(quiet(true));
  });

  it("a no, another encoder's index or one that cannot be read: off with the reason, not asked again", () => {
    expect(launch(facts({ answer: "no", record: VERSION }))).toEqual({ start: true, offered: false,
      say: [W.offSaidNo("version")] });
    expect(launch(facts({ answer: "no", record: UNREADABLE }))).toEqual({ start: true, offered: false,
      say: [W.offSaidNo("unreadable")] });
  });
});

describe("the launch, in -p", () => {
  it("never asks, whatever the answer and the index", () => {
    for (const answer of [null, "yes", "no"] as const) {
      for (const record of [NOTHING, MATCHES, VERSION, UNREADABLE]) {
        for (const installed of [true, false]) expect(print({ answer, record, installed }).ask).toBeUndefined();
      }
    }
  });

  it("nothing published: says nothing and builds nothing, whatever the answer", () => {
    for (const answer of [null, "yes", "no"] as const) expect(print({ answer })).toEqual(quiet(false));
  });

  it("a matching index: used and refreshed, whatever the answer", () => {
    for (const answer of [null, "yes", "no"] as const) expect(print({ answer, record: MATCHES })).toEqual(quiet(true));
  });

  it("a matching index with search not installed: nothing said, nothing offered", () => {
    expect(print({ record: MATCHES, installed: false })).toEqual(quiet(false));
  });

  it("another encoder's index: gives the reason and builds nothing, whatever the answer", () => {
    for (const answer of [null, "yes", "no"] as const) {
      expect(print({ answer, record: VERSION })).toEqual({ start: true, offered: false, say: [W.offIndex("version")] });
    }
  });

  it("a record that cannot be read: gives the reason and builds nothing, whatever the answer", () => {
    for (const answer of [null, "yes", "no"] as const) {
      expect(print({ answer, record: UNREADABLE }))
        .toEqual({ start: true, offered: false, say: [W.offIndex("unreadable")] });
    }
  });

  it("does not care about uv", () => {
    expect(print({ uv: false, installed: false })).toEqual(quiet(false));
    expect(print({ uv: false, record: MATCHES })).toEqual(quiet(true));
  });
});

describe("the launch without uv, and the cards", () => {
  it("says uv is needed and asks nothing where it would set search up, starting nothing", () => {
    const off = { start: false, offered: false, say: [W.noUv] };
    expect(launch(facts({ uv: false, installed: false }))).toEqual(off);
    expect(launch(facts({ uv: false, installed: false, answer: "yes" }))).toEqual(off);
    expect(launch(facts({ uv: false, installed: false, record: VERSION }))).toEqual(off);
  });

  it("needs no uv once installed, and says nothing of it after a no", () => {
    expect(launch(facts({ uv: false })).ask?.question).toBe(W.firstBuild());
    expect(launch(facts({ uv: false, installed: false, answer: "no" }))).toEqual(quiet(false));
  });

  it("says AMD cards are not used yet when it sets up on a machine with only AMD's card, and names the CPU set", () => {
    const amd = { nvidia: false, amd: true };
    expect(launch(facts({ installed: false, answer: "yes", card: amd })).say).toEqual([W.carryingOn(true), W.amd]);
    expect(launch(facts({ installed: false, card: amd })).ask).toEqual({
      question: W.firstBuild({ ...NVIDIA_WINDOWS, set: "cpu" }), yes: [W.started("build", true), W.amd],
      no: W.saidNo });
    const both = { nvidia: true, amd: true };
    expect(launch(facts({ installed: false, answer: "yes", card: both })).say).toEqual([W.carryingOn(true)]);
    expect(launch(facts({ installed: false, card: both })).ask?.question).toBe(W.firstBuild(NVIDIA_WINDOWS));
  });

  it("looks for the cards only where the window may set search up", () => {
    expect(needsCard(facts({ installed: false }))).toBe(true);
    expect(needsCard(facts({ installed: false, answer: "yes" }))).toBe(true);
    expect(needsCard(facts())).toBe(false);
    expect(needsCard(facts({ installed: false, answer: "no" }))).toBe(false);
    expect(needsCard(facts({ installed: false, uv: false }))).toBe(false);
    expect(needsCard(facts({ installed: false, interactive: false }))).toBe(false);
    expect(needsCard(facts({ installed: false, search: false }))).toBe(false);
  });
});

// The facts read from folders as the launch reads them: step 10's quick "is it installed?", step 12's published, the
// saved answer.
describe("the launch, read from folders", () => {
  const setup = () => {
    const top = tempDir("tachi-search-launch-");
    const data = path.join(top, "data");
    const project = path.join(top, "project");
    mkdirSync(project);
    return { top, data, project, index: indexFolder(project, data) };
  };
  // A ready install as step 10's installer leaves it, as tests/search/search.test.ts lays one out.
  const installReady = (data: string, bfloat16: boolean): Ready => {
    const paths = searchPaths(data);
    const env = path.join(paths.envParent.nvidia, "abc123", "env");
    const model = path.join(paths.modelParent, "def456");
    mkdirSync(path.dirname(envPython(env)), { recursive: true });
    writeFileSync(envPython(env), "a stand-in for the environment's Python\n");
    mkdirSync(model, { recursive: true });
    writeFileSync(path.join(model, "config.json"), "{}\n");
    const ready: Ready = { set: "nvidia", revision: ENCODER.revision, env, model, files: { "config.json": 3 },
      machine: { device: "cuda", bfloat16 } };
    writeFileSync(paths.ready, JSON.stringify(ready));
    return ready;
  };
  const publish = (index: string, precision: string) => {
    const name = "gen-20261207T000000000001Z";
    mkdirSync(path.join(index, name), { recursive: true });
    writeFileSync(path.join(index, name, "record.json"),
      JSON.stringify({ encoder: { ...ENCODER, precision }, fallback: false }));
    writeFileSync(path.join(index, name, "done"), "");
    writeFileSync(path.join(index, "CURRENT"), name);
    writeFileSync(path.join(index, "PUBLISHED"), "");
  };
  const read = async (s: ReturnType<typeof setup>, interactive: boolean) => {
    const ready = isInstalled(searchPaths(s.data));
    const { record } = await published(s.index, ready);
    return launch(facts({ interactive, installed: !!ready, answer: answerFor(s.project, ENCODER, s.data), record }));
  };

  it("takes a ready file with a model file missing as not installed", async () => {
    const s = setup();
    const ready = installReady(s.data, true);
    publish(s.index, "bfloat16");
    expect(await read(s, true)).toEqual(quiet(true));
    rmSync(path.join(ready.model, "config.json"));
    expect(await read(s, true)).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.firstBuild(NVIDIA_WINDOWS), yes: [W.started("refresh", true)], no: W.saidNo } });
    expect(await read(s, false)).toEqual(quiet(false));
  });

  it("takes a bfloat16 index on a machine the ready file says cannot run it, the NVIDIA set installed, as another " +
    "encoder's", async () => {
    const s = setup();
    installReady(s.data, false);
    publish(s.index, "bfloat16");
    expect(await read(s, true)).toEqual({ start: true, offered: false, say: [],
      ask: { question: W.rebuild("machine"), yes: [W.started("rebuild", false)], no: W.saidNoRebuild } });
    expect(await read(s, false)).toEqual({ start: true, offered: false, say: [W.offIndex("machine")] });
    await saveAnswer(s.project, "no", ENCODER, s.data);
    expect(await read(s, true)).toEqual({ start: true, offered: false, say: [W.offSaidNo("machine")] });
  });
});
