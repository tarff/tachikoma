import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { setImmediate as turn, setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loopIds } from "../../src/core/loopCommand.js";
import { type CopyStep, copyStep, expireLoops, removeOld, type Removals } from "../../src/core/loopExpiry.js";
import { lockFolder, loopsDir, makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import {
  type HandedRow, type LoopLimits, type LoopOptions, recordFile, removeRecord, type Row, type StartRow,
} from "../../src/core/loopRecord.js";
import { load, type OsLock } from "../../src/memory/oslock.js";
import { reviewCommand, when } from "../../src/sandbox/copies.js";
import { type DockerRun, launch } from "../../src/sandbox/docker.js";
import { alive, SETUP_LIMIT_MS } from "../../src/sandbox/executor.js";
import { mergeUndone } from "../../src/core/writerText.js";
import { checkMerge, writeMerge } from "../../src/sandbox/merge.js";
import { mergeLockFile } from "../../src/sandbox/mergeLock.js";
import { copyLock, removeCopy } from "../../src/sandbox/snapshot.js";
import { keptCopies, recoverWriters, writerCopy, writerLock } from "../../src/sandbox/writerCopy.js";
import { NO_PID, tempDir } from "../helpers.js";

// Release 13a plan of part 2b, piece 29. The records are written here by hand, each test's in a data folder of its own, which is
// all the clean-up is ever given. The days, dates and limits below are test fixtures, not product settings.

const CHILD = path.resolve("tests/core/loopOwner-child.ts");
const DAY = 24 * 60 * 60 * 1000;
const DAYS = 30;
const [OLD, YOUNG] = [31, 29]; // days
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000); // a whole second, which a file's date holds exactly

const OPTIONS: LoopOptions = {
  lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "off",
  network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
  timeCounts: "working",
};
const NO_LIMITS: LoopLimits = { rounds: null, time: null, requests: null, cost: null };
const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
const HANDED: Omit<HandedRow, "id"> = {
  row: "handed", prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: 100 },
  before: { requests: 0, units: 0, unknown: 0, time: 0, counted: [] }, deadline: null, note: null,
  options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
};
const TIMER: Partial<StartRow> = { repeat: { every: { shortest: 60_000, longest: null }, typed: [] } };
const COPY: Partial<StartRow> = { options: { ...OPTIONS, sandbox: "copy" } };

const start = (id: string, more: Partial<StartRow> = {}): StartRow => ({
  row: "start", id, name: null, prompt: "fix the tests", repeat: { until: "npm test" }, limits: NO_LIMITS, options: OPTIONS, ...more,
});
const RUNNING: Row = { row: "running", time: 0 };
const PASSED: Row[] = [
  RUNNING, { row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 0 },
];
const named = (round: string): Row => ({ row: "round", n: 1, id: round, time: 0 });
const counted = (round: string): Row => ({
  row: "totals", id: round, used: { requests: 0, units: 0, unknown: 0, time: 0, counted: [] }, how: "finished", wait: null, note: null, time: 0,
});

const children: ChildProcess[] = [];
const locks: OsLock[] = [];
afterEach(async () => {
  for (const lock of locks.splice(0)) lock.release();
  await Promise.all(children.splice(0).map(end));
});
async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolve) => child.on("close", resolve));
  child.kill("SIGKILL");
  await closed;
}

// A data folder with a project's folder of loops and its folder of sessions in it.
function project(data = tempDir("tachi-loopexpiry-"), name = "project"): { data: string; loops: string; sessions: string } {
  const [loops, sessions] = [path.join(data, "loops", name), path.join(data, "sessions", name)];
  mkdirSync(loops, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  return { data, loops, sessions };
}
// Last changed this many days before NOW.
const age = (file: string, days: number) => utimesSync(file, new Date(NOW.getTime() - days * DAY), new Date(NOW.getTime() - days * DAY));
function put(file: string, text: string, days = OLD): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  age(file, days);
  return file;
}
const lines = (rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
// A loop's record of these rows, after its start row; its id.
function loop(loops: string, more: Partial<StartRow> = {}, rows: Row[] = [RUNNING], days = OLD): string {
  const id = randomUUID();
  put(recordFile(recordFolder(loops, id)), lines([start(id, more), ...rows]), days);
  return id;
}
// A timer loop that ran these rounds and counted none; its id and theirs.
function timer(loops: string, rounds = 1): { id: string; rounds: string[] } {
  const ids = Array.from({ length: rounds }, () => randomUUID());
  const id = loop(loops, TIMER, [RUNNING, ...ids.map(named)]);
  for (const one of ids) round(loops, id, one);
  return { id, rounds: ids };
}
// A round's record, holding `text`, with its lock's folder.
function round(loops: string, id: string, one: string, text = lines([{ ...HANDED, id: one }]), days = OLD): string {
  mkdirSync(roundLockFolder(loops, id, one), { recursive: true });
  return put(recordFile(roundFolder(loops, id, one)), text, days);
}
const session = (sessions: string, id: string, days = OLD) => put(path.join(sessions, `${id}.jsonl`), "the conversation\n", days);

// Everything under this folder but the locks, links not followed, with what each file holds and its date.
const under = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => [e, path.join(e.parentPath, e.name)] as const)
    .filter(([, at]) => !path.relative(dir, at).split(path.sep).includes("locks"))
    .map(([e, at]) => [at, e.isFile() ? `${statSync(at).mtimeMs} ${readFileSync(at, "utf8")}` : "no file"])
    .sort();
const there = (loops: string, id: string) => existsSync(recordFolder(loops, id));

function hold(folder: string): OsLock {
  const lock = makeAndTake(folder);
  if (lock === "busy") throw new Error("the lock is held");
  locks.push(lock);
  return lock;
}
function lockIs(folder: string): string {
  const got = take(folder);
  if (typeof got === "string") return got;
  got.release();
  return "free";
}

// Runs this, which must say nothing: neither through the console nor on the two outputs themselves.
async function silently(fn: () => Promise<void>): Promise<void> {
  const said = [
    ...(["log", "info", "warn", "error", "debug"] as const).map((how) => vi.spyOn(console, how)),
    vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write"),
  ];
  try {
    await fn();
    expect(said.flatMap((one) => one.mock.calls as unknown[][])).toEqual([]);
  } finally {
    for (const one of said) one.mockRestore();
  }
}
// Runs the clean-up; the ids of the loops it handed to the step for one with a copy.
async function clean(data: string, removals?: Removals, step: CopyStep = async () => {}): Promise<string[]> {
  const handed: string[] = [];
  const given: CopyStep = (loops, id, held) => {
    handed.push(id);
    return step(loops, id, held);
  };
  await silently(() => expireLoops(data, DAYS, NOW, given, removals));
  return handed;
}
// The same, on a data folder it must leave as it is.
async function leaves(data: string, removals?: Removals): Promise<void> {
  const before = under(data);
  expect(await clean(data, removals)).toEqual([]);
  expect(under(data)).toEqual(before);
}
const throws = () => {
  throw new Error("cut");
};

describe("the clean-up of old loops", () => {
  describe("the age of a loop", () => {
    it("is old at the number of days, not before", async () => {
      const { data, loops } = project();
      const old = loop(loops, {}, [RUNNING], DAYS);
      const young = loop(loops, {}, [RUNNING], DAYS - 1 / (24 * 60 * 60));
      expect(await clean(data)).toEqual([]);
      expect([there(loops, old), there(loops, young)]).toEqual([false, true]);
    });

    it("goes by the latest change among its record and its conversation", async () => {
      const { data, loops, sessions } = project();
      session(sessions, loop(loops), YOUNG);
      session(sessions, loop(loops, {}, [RUNNING], YOUNG));
      session(sessions, loop(loops, COPY), YOUNG);
      await leaves(data);
    });

    it.each([
      ["not counted yet", []],
      ["counted already, its folder still there", ["counted"]],
    ])("goes by a round's record too, of a round %s", async (_, how) => {
      const { data, loops } = project();
      const one = randomUUID();
      const id = loop(loops, TIMER, [RUNNING, named(one), ...how.map(() => counted(one))]);
      const file = round(loops, id, one, undefined, YOUNG);
      await leaves(data);
      age(file, OLD);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    it("goes by every round's record, whichever is the young one", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops, 3);
      for (const one of rounds) {
        const file = recordFile(roundFolder(loops, id, one));
        age(file, YOUNG);
        await leaves(data);
        age(file, OLD);
      }
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    it("allows for a round that has no record, and for a loop that has no conversation", async () => {
      const { data, loops } = project();
      const [bare, half] = [randomUUID(), randomUUID()];
      const id = loop(loops, TIMER, [RUNNING, named(bare), named(half), named(randomUUID())]);
      mkdirSync(roundFolder(loops, id, bare), { recursive: true });
      put(`${recordFile(roundFolder(loops, id, half))}.tmp`, "never put in place");
      const until = loop(loops);
      expect(await clean(data)).toEqual([]);
      expect([there(loops, id), there(loops, until)]).toEqual([false, false]);
    });

    // As when the folder was moved to another disk by a link, and that disk is not connected for now.
    it.each([
      ["the folder of sessions", (data: string) => path.join(data, "sessions")],
      ["the project's folder of sessions", (data: string) => path.join(data, "sessions", "project")],
    ])("is not known while %s is a link whose place is away, and the loop is left", async (_, at) => {
      const { data, loops, sessions } = project();
      const id = loop(loops);
      const file = session(sessions, id, YOUNG);
      const place = path.join(tempDir("tachi-loopexpiry-away-"), "place");
      renameSync(at(data), place);
      symlinkSync(place, at(data), "junction");
      renameSync(place, `${place}-gone`);
      await leaves(data);
      expect(lockIs(lockFolder(loops, id))).toBe("free");
      renameSync(`${place}-gone`, place);
      await leaves(data); // the conversation is young
      age(file, OLD);
      expect(await clean(data)).toEqual([]);
      expect([there(loops, id), existsSync(file)]).toEqual([false, true]);
    });

    // A lock's folder is made when it is first tried.
    it("is told without its lock when its record alone is young, and under it when that is old", async () => {
      const { data, loops, sessions } = project();
      const young = [loop(loops, {}, [RUNNING], YOUNG), loop(loops, COPY, [RUNNING], YOUNG), loop(loops, TIMER, [RUNNING], YOUNG)];
      session(sessions, young[0]!);
      const old = loop(loops);
      session(sessions, old, YOUNG);
      await leaves(data);
      expect([...young, old].map((id) => lockIs(lockFolder(loops, id)))).toEqual(["missing", "missing", "missing", "free"]);
    });

    it("is told again under its lock, for one that changed since it was first looked at", async () => {
      const { data, loops } = project();
      const id = loop(loops);
      const now = new Date(NOW);
      now.getTime = () => {
        if (lockIs(lockFolder(loops, id)) === "missing") age(recordFile(recordFolder(loops, id)), YOUNG);
        return NOW.getTime();
      };
      await silently(() => expireLoops(data, DAYS, now, async () => {}));
      expect([there(loops, id), lockIs(lockFolder(loops, id))]).toEqual([true, "free"]);
    });

    it.each(["sessions", path.join("sessions", "project")])("allows for there being no %s folder", async (name) => {
      const { data, loops } = project();
      const id = loop(loops);
      renameSync(path.join(data, name), path.join(data, "other"));
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
      expect(existsSync(path.join(data, name))).toBe(false);
    });

    it("does not go by a link in the conversation's place, and leaves what is behind it alone", async () => {
      const { data, loops, sessions } = project();
      const id = loop(loops);
      const away = path.join(data, "away");
      put(path.join(away, "keep"), "kept", 0);
      symlinkSync(away, path.join(sessions, `${id}.jsonl`), "junction");
      const before = [under(away), under(sessions)];
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
      expect([under(away), under(sessions)]).toEqual(before);
    });
  });

  describe("an old loop", () => {
    it("with a timer goes whole, a round not counted included, and its locks' folders stay", async () => {
      const { data, loops, sessions } = project();
      const { id, rounds } = timer(loops, 2);
      const others = under(sessions);
      expect(await clean(data)).toEqual([]);
      expect(readdirSync(loops)).toEqual(["locks"]);
      expect(under(sessions)).toEqual(others);
      expect([lockFolder(loops, id), ...rounds.map((one) => roundLockFolder(loops, id, one))].map(lockIs)).toEqual(["free", "free", "free"]);
    });

    it.each(["off", "live"] as const)("saved with the sandbox %s goes, its conversation and that one's lock as they were", async (how) => {
      const { data, loops, sessions } = project();
      const id = loop(loops, { options: { ...OPTIONS, sandbox: how } });
      session(sessions, id);
      put(path.join(sessions, `${id}.lock`), "4242");
      put(path.join(sessions, id, "pictures", "1.png"), "a picture");
      const before = under(sessions);
      expect(before.length).toBe(5);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
      expect(under(sessions)).toEqual(before);
    });

    it("with a timer is removed here also when its rounds run on copies", async () => {
      const { data, loops } = project();
      const id = loop(loops, { ...TIMER, ...COPY });
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    it("goes in every project", async () => {
      const { data, loops } = project();
      const other = project(data, "project2").loops;
      loop(loops);
      loop(other);
      const kept = loop(other, {}, [RUNNING], YOUNG);
      expect(await clean(data)).toEqual([]);
      expect([readdirSync(loops), readdirSync(other).sort()]).toEqual([["locks"], [kept, "locks"].sort()]);
    });

    it("goes through a folder of loops that is a link, as Tachikoma follows its own folders", async () => {
      const { data, loops } = project();
      const id = loop(loops);
      const away = path.join(tempDir("tachi-loopexpiry-away-"), "loops");
      renameSync(path.join(data, "loops"), away);
      symlinkSync(away, path.join(data, "loops"), "junction");
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    it("goes without what its links lead to", async () => {
      const { data, loops } = project();
      const away = path.join(data, "away");
      put(path.join(away, "keep"), "kept");
      const { id, rounds } = timer(loops);
      symlinkSync(away, path.join(roundFolder(loops, id, rounds[0]!), "link"), "junction");
      symlinkSync(away, path.join(recordFolder(loops, id), "link"), "junction");
      const until = loop(loops);
      symlinkSync(away, path.join(recordFolder(loops, until), "rounds"), "junction");
      const before = under(away);
      expect(await clean(data)).toEqual([]);
      expect([there(loops, id), there(loops, until)]).toEqual([false, false]);
      expect(under(away)).toEqual(before);
    });

    it("that has a copy is handed on with its lock held to the end, nothing of it removed here", async () => {
      const { data, loops, sessions } = project();
      const id = loop(loops, COPY);
      session(sessions, id);
      const before = under(data);
      const seen: unknown[] = [];
      const step: CopyStep = async (...given) => {
        seen.push(given.slice(0, 2), typeof given[2].release);
        await turn();
        seen.push(lockIs(lockFolder(loops, id)));
      };
      expect(await clean(data, { record: throws, rest: throws }, step)).toEqual([id]);
      expect(seen).toEqual([[loops, id], "function", "busy"]);
      expect(under(data)).toEqual(before);
      expect(lockIs(lockFolder(loops, id))).toBe("free");
    });
  });

  describe("the removal of a loop", () => {
    it("takes the loop's own record first and then the rest, every lock held", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops, 2);
      const held = () => [lockFolder(loops, id), ...rounds.map((one) => roundLockFolder(loops, id, one))].map(lockIs);
      const seen: unknown[] = [];
      await clean(data, {
        record: (file) => {
          seen.push(file, held());
          unlinkSync(file);
        },
        rest: (folder, lock) => {
          seen.push(folder, held(), readdirSync(folder));
          removeRecord(folder, lock);
        },
      });
      const folder = recordFolder(loops, id);
      const busy = ["busy", "busy", "busy"];
      expect(seen).toEqual([recordFile(folder), busy, folder, busy, ["rounds"]]);
      expect(there(loops, id)).toBe(false);
      expect(held()).toEqual(["free", "free", "free"]);
    });

    it("touches nothing else when the record's own fails, lets every lock go, and is done by a later run", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops, 2);
      let rest = 0;
      await leaves(data, { record: throws, rest: () => void rest++ });
      expect(rest).toBe(0);
      expect([lockFolder(loops, id), ...rounds.map((one) => roundLockFolder(loops, id, one))].map(lockIs)).toEqual(["free", "free", "free"]);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    it("cut after the record leaves the rounds and no record, which every later run leaves as they are", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops);
      const before = under(roundFolder(loops, id, rounds[0]!));
      expect(await clean(data, { record: unlinkSync, rest: throws })).toEqual([]);
      expect(readdirSync(recordFolder(loops, id))).toEqual(["rounds"]);
      expect(under(roundFolder(loops, id, rounds[0]!))).toEqual(before);
      await leaves(data);
    });

    it("does the same called by itself", () => {
      const { loops } = project();
      const { id } = timer(loops);
      const [folder, held] = [recordFolder(loops, id), hold(lockFolder(loops, id))];
      const before = under(folder);
      expect(() => removeOld(folder, held, { record: throws, rest: removeRecord })).toThrow("cut");
      expect(under(folder)).toEqual(before);
      removeOld(folder, held);
      expect(existsSync(folder)).toBe(false);
    });

    // SQLite opens a file without letting others delete it, as many Windows programs do.
    it.runIf(process.platform === "win32")("touches nothing while another program holds the record open", async () => {
      const { data, loops } = project();
      const { id } = timer(loops);
      const { DatabaseSync } = load();
      const open = new DatabaseSync(recordFile(recordFolder(loops, id)));
      try {
        await leaves(data);
      } finally {
        open.close();
      }
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    it("takes a record that is read-only", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops);
      for (const folder of [recordFolder(loops, id), roundFolder(loops, id, rounds[0]!)]) chmodSync(recordFile(folder), 0o444);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });
  });

  describe("leaves", () => {
    it("a loop whose lock is held, whatever it says, and takes it once the lock is free", async () => {
      const { data, loops } = project();
      const ids = [loop(loops), loop(loops, {}, PASSED), loop(loops, COPY), timer(loops).id];
      const held = ids.map((id) => hold(lockFolder(loops, id)));
      await leaves(data);
      for (const lock of held) lock.release();
      expect(await clean(data)).toEqual([ids[2]]);
      expect(ids.map((id) => there(loops, id))).toEqual([false, false, true, false]);
    });

    it("a loop with a round still running, and lets the other rounds' locks go", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops, 3);
      const child = spawn(
        process.execPath,
        ["--import", "tsx", CHILD, "round", loops, id, rounds[1]!, "make", `wait=${path.join(data, "go")}`],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      children.push(child);
      let out = "";
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on("data", (d) => /^waiting/m.test((out += d)) && resolve());
        child.on("close", () => reject(new Error(`the round ended: ${out}`)));
      });
      age(recordFile(roundFolder(loops, id, rounds[1]!)), OLD); // it wrote that it began
      await leaves(data);
      expect(rounds.map((one) => lockIs(roundLockFolder(loops, id, one)))).toEqual(["free", "busy", "free"]);
      await end(child);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
    });

    // Each makes an old loop that would go, or be tidied, but for the one thing wrong with it.
    it.each<[string, (loops: string, data: string) => void]>([
      ["with a damaged row", (loops) => {
        const file = recordFile(recordFolder(loops, loop(loops)));
        put(file, `${readFileSync(file, "utf8")}not a row\n${lines([RUNNING])}`);
      }],
      ["whose first row names another loop", (loops) => void put(recordFile(recordFolder(loops, randomUUID())), lines([start(randomUUID()), RUNNING]))],
      ["finished, whose first row names another loop", (loops) =>
        void put(recordFile(recordFolder(loops, randomUUID())), lines([start(randomUUID()), ...PASSED]))],
      ["that never ran, whose first row names another loop", (loops) =>
        void put(recordFile(recordFolder(loops, randomUUID())), lines([start(randomUUID())]))],
      ["with a folder in its record's place", (loops) => void mkdirSync(recordFile(recordFolder(loops, randomUUID())), { recursive: true })],
      ["with a link in its record's place", (loops, data) => {
        const [id, away] = [randomUUID(), path.join(data, "away")];
        put(recordFile(away), lines([start(id), RUNNING]));
        mkdirSync(recordFolder(loops, id));
        symlinkSync(away, recordFile(recordFolder(loops, id)), "junction");
      }],
      ["with a stray file among its rounds", (loops) => void put(path.join(recordFolder(loops, timer(loops).id), "rounds", "stray"), "mine")],
      ["finished, with a stray file among its rounds", (loops) => {
        const one = randomUUID();
        const id = loop(loops, { ...TIMER, limits: { ...NO_LIMITS, rounds: 1 } }, [RUNNING, named(one), counted(one)]);
        put(path.join(recordFolder(loops, id), "rounds", "stray"), "mine");
      }],
      ["with a round nobody named", (loops) => void round(loops, timer(loops).id, randomUUID())],
      ["with a round handed without what was used before it", (loops) => {
        const { id, rounds } = timer(loops);
        const { before: _, ...old } = HANDED;
        round(loops, id, rounds[0]!, lines([{ ...old, id: rounds[0] }]));
      }],
      ["with a round handed to another", (loops) => {
        const { id, rounds } = timer(loops);
        round(loops, id, rounds[0]!, lines([{ ...HANDED, id: randomUUID() }]));
      }],
    ])("for good a loop %s", async (_, make) => {
      const { data, loops } = project();
      make(loops, data);
      await leaves(data);
    });

    it("a loop whose round's lock cannot be tried", async () => {
      const { data, loops } = project();
      const { id, rounds } = timer(loops, 2);
      mkdirSync(path.join(roundLockFolder(loops, id, rounds[1]!), "use.lock"));
      await leaves(data);
      expect([lockFolder(loops, id), roundLockFolder(loops, id, rounds[0]!)].map(lockIs)).toEqual(["free", "free"]);
    });

    it("a folder with no record that holds rounds", async () => {
      const { data, loops } = project();
      const id = randomUUID();
      round(loops, id, randomUUID());
      await leaves(data);
    });

    it("what is not a loop's folder, and makes nothing from its name", async () => {
      const { data, loops } = project();
      const id = randomUUID();
      const names = ["l1", id.toUpperCase(), `${id}.old`, `x${id}`, `${id.slice(0, 14)}1${id.slice(15)}`];
      for (const name of names) put(recordFile(recordFolder(loops, name)), lines([start(name), RUNNING]));
      put(path.join(loops, randomUUID()), "a file");
      const away = project(path.join(data, "away")).loops;
      const elsewhere = loop(away);
      symlinkSync(recordFolder(away, elsewhere), path.join(loops, elsewhere), "junction"); // a link in a loop's place
      symlinkSync(away, path.join(data, "loops", "project2"), "junction"); // and one in a project's
      await leaves(data);
      expect([loops, away].map((dir) => existsSync(path.join(dir, "locks")))).toEqual([false, false]);
    });

    it("no folder made for a round's name that is a path", async () => {
      const { data, loops } = project();
      const id = loop(loops, TIMER, [RUNNING, ...["..", "../../out", "../../../../../out"].map(named)]);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, id)).toBe(false);
      expect(readdirSync(path.join(loops, "locks"), { recursive: true }).sort()).toEqual([id, path.join(id, "use.lock")]);
      expect([readdirSync(data).sort(), readdirSync(loops)]).toEqual([["loops", "sessions"], ["locks"]]);
    });
  });

  it("tidies a loop that never ran, one that finished, and what a launch cut short left, of any age", async () => {
    const { data, loops } = project();
    loop(loops, {}, [], 0);
    loop(loops, COPY, PASSED, 0);
    const one = randomUUID();
    const id = loop(loops, { ...TIMER, limits: { ...NO_LIMITS, rounds: 1 } }, [RUNNING, named(one), counted(one)], 0);
    round(loops, id, one, undefined, 0);
    mkdirSync(recordFolder(loops, randomUUID()));
    put(`${recordFile(recordFolder(loops, randomUUID()))}.tmp`, "the prompt", 0);
    expect(await clean(data)).toEqual([]);
    expect(readdirSync(loops)).toEqual(["locks"]);
  });

  describe("goes on, saying nothing,", () => {
    it("with the next loop after one that failed", async () => {
      const { data, loops } = project();
      const ids = [loop(loops, COPY), loop(loops, COPY)];
      const failing = timer(loops, 2);
      loop(loops);
      mkdirSync(path.join(lockFolder(loops, failing.id), "use.lock")); // its own lock cannot be tried
      const handed = await clean(data, undefined, async () => throws());
      expect(handed.sort()).toEqual([...ids].sort());
      expect(readdirSync(loops).sort()).toEqual([...ids, failing.id, "locks"].sort());
      expect(ids.map((id) => lockIs(lockFolder(loops, id)))).toEqual(["free", "free"]);
    });

    it("with the next loop after one that failed before its lock was tried", async () => {
      const { data, loops } = project();
      const ids = [loop(loops), loop(loops), loop(loops)];
      const now = new Date(NOW);
      now.getTime = vi.fn(() => NOW.getTime()).mockImplementationOnce(throws);
      await silently(() => expireLoops(data, DAYS, now, async () => {}));
      const left = ids.filter((id) => there(loops, id));
      expect(left.map((id) => lockIs(lockFolder(loops, id)))).toEqual(["missing"]);
      expect(await clean(data)).toEqual([]);
      expect(there(loops, left[0]!)).toBe(false);
    });

    it("with the next project after one that cannot be listed", async () => {
      const { data } = project();
      const names = ["project", "project2", "project3"];
      const ids = names.map((name) => loop(project(data, name).loops, COPY));
      let gone = "";
      // While the first project is worked on, whichever that is, another becomes a file.
      const step: CopyStep = async (loops) => {
        if (gone) return;
        gone = names.find((name) => name !== path.basename(loops))!;
        renameSync(path.join(data, "loops", gone), path.join(data, "away"));
        writeFileSync(path.join(data, "loops", gone), "a file");
      };
      const handed = await clean(data, undefined, step);
      expect(handed.sort()).toEqual(ids.filter((_, i) => names[i] !== gone).sort());
    });

    // As when a project's folder was moved to a disk that is not there now.
    it.each([
      ["from the start", true],
      ["from when the first project is worked on", false],
    ])("with the other projects while one's folder is a link whose place is away %s, and touches nothing of that one", async (_, first) => {
      const { data } = project();
      const names = ["project", "project2", "project3"];
      const ids = names.map((name) => loop(project(data, name).loops, COPY));
      const disk = path.join(tempDir("tachi-loopexpiry-disk-"), "loops");
      let gone = "";
      let before: unknown;
      const leave = (name: string) => {
        gone = name;
        const link = path.join(data, "loops", name);
        renameSync(link, disk);
        before = under(disk);
        symlinkSync(`${disk}-away`, link, "junction");
      };
      if (first) leave("project2");
      const handed = await clean(data, undefined, async (loops) => {
        if (!gone) leave(names.find((name) => name !== path.basename(loops))!);
      });
      expect(handed.sort()).toEqual(ids.filter((_, i) => names[i] !== gone).sort());
      expect(under(disk)).toEqual(before);
      expect(existsSync(`${disk}-away`)).toBe(false);
    });

    it("when the folder of loops is a link whose place is away, removing and making nothing", async () => {
      const { data, loops, sessions } = project();
      session(sessions, loop(loops));
      const disk = path.join(data, "disk");
      renameSync(path.join(data, "loops"), disk);
      symlinkSync(`${disk}-away`, path.join(data, "loops"), "junction");
      await leaves(data);
      expect(existsSync(`${disk}-away`)).toBe(false);
    });

    it("when there are no loops, or a file is in their place, making nothing", async () => {
      const data = tempDir("tachi-loopexpiry-");
      await leaves(data);
      writeFileSync(path.join(data, "loops"), "a file");
      await leaves(data);
    });
  });

  // Piece 31. The Docker given is a stand-in, and no limit but the one test's that says so is the product's own.
  describe("an old loop with a copy", () => {
    const ok = (out = "") => ({ code: 0, out, err: "" });
    const yes: DockerRun = async () => ok();
    const removal = (id: string) => ["rm", "-f", `tachikoma-loop-${id}`];

    // A project's folder, its folders in a data folder, and in the folder of copies one that is no copy, with an edit in it.
    const world = () => {
      const dir = realpathSync.native(tempDir("tachi-loopexpiry-"));
      const [root, data] = [path.join(dir, "project"), path.join(dir, "data")];
      mkdirSync(root);
      const stray = path.join(data, "copies", randomUUID());
      put(path.join(stray, "work", "a.txt"), "an edit\n");
      return { dir, root, stray, ...project(data, path.basename(loopsDir(root, data))) };
    };
    type World = ReturnType<typeof world>;
    const copyOf = (w: World, id: string) => path.join(w.data, "copies", id);
    // An old until-done loop with its conversation and its copy of the project, in which a.txt holds `text`; its id.
    const withCopy = (w: World, text = "a\n", more: object = {}): string => {
      const id = loop(w.loops, COPY);
      session(w.sessions, id);
      put(path.join(w.sessions, `${id}.lock`), "4242");
      const file = put(path.join(copyOf(w, id), "work", "a.txt"), "a\n");
      put(path.join(copyOf(w, id), "base", "a.txt"), "a\n");
      const { size, mtimeMs } = statSync(file);
      const entries = { "a.txt": { type: "file", sha256: createHash("sha256").update("a\n").digest("hex"), exec: false, size, mtimeMs } };
      put(path.join(copyOf(w, id), "manifest.json"), JSON.stringify({ session: id, pid: 0, root: w.root, at: NOW.toISOString(), entries, leftOut: [], ...more }));
      if (text !== "a\n") writeFileSync(file, text);
      return id;
    };
    const has = (w: World, id: string) => ({ record: there(w.loops, id), copy: existsSync(copyOf(w, id)) });
    const [WHOLE, GONE, REVIEW] = [{ record: true, copy: true }, { record: false, copy: false }, { record: false, copy: true }];

    // Runs the clean-up with the step for a copy, which must leave the conversations and the folder that is no copy as they
    // are; the Docker commands it gave, each answered by `docker`.
    const run = async (w: World, o: { docker?: DockerRun; limit?: number; removals?: Parameters<typeof copyStep>[3] } = {}): Promise<string[][]> => {
      const asked: string[][] = [];
      const docker: DockerRun = (args, opts) => (asked.push(args), (o.docker ?? yes)(args, opts));
      const kept = [under(w.sessions), under(w.stray)];
      await clean(w.data, undefined, copyStep(w.data, docker, o.limit, o.removals));
      expect([under(w.sessions), under(w.stray)]).toEqual(kept);
      return asked;
    };
    // The same, which must leave everything as it is; a lock's folder may be made, but no lock may stay.
    const files = (w: World) => under(w.data).filter(([at]) => path.basename(at!) !== "merge-locks");
    const untouched = async (w: World, o: Parameters<typeof run>[1] = {}): Promise<string[][]> => {
      const before = files(w);
      const asked = await run(w, o);
      expect(files(w)).toEqual(before);
      return asked;
    };

    // A subagent's copy of the loop's copy, or of `from`, its process gone, with a.txt changed in it; its folder.
    const writer = async (w: World, id: string, from = path.join(copyOf(w, id), "work"), more: { id?: string; parent?: string } = {}) => {
      const got = await writerCopy(from, { session: id, id: "t1", description: "does it", ...more }, w.data, { free: async () => Infinity });
      if ("refused" in got) throw new Error(got.refused);
      writeFileSync(path.join(got.folder, "record.json"), JSON.stringify({ ...got.record, pid: NO_PID }));
      writeFileSync(path.join(got.work, "a.txt"), "the subagent's\n");
      return got;
    };
    // And its merge into the loop's copy, or into `into`, cut for good once a.txt was moved into place, as a crash cuts it.
    const cutShort = async (w: World, id: string, into = path.join(copyOf(w, id), "work"), given?: Awaited<ReturnType<typeof writer>>) => {
      const c = given ?? (await writer(w, id));
      const plan = await checkMerge(c, { host: into }, { protectedOf: () => undefined });
      await new Promise<void>((resolve, reject) => {
        const step = (stage: string) => (stage === "moved" ? (resolve(), new Promise<void>(() => {})) : undefined);
        writeMerge(c, { host: into }, into, plan, { backups: { root: w.dir, rel: `backups/${id}/${path.basename(c.folder)}` }, step }).then(() => reject(new Error("the merge ended")), reject);
      });
      expect(readFileSync(path.join(into, "a.txt"), "utf8")).toBe("the subagent's\n");
      return c;
    };

    it("goes with it when nothing in the copy is to be reviewed, its conversation as it was", async () => {
      const w = world();
      const id = withCopy(w);
      expect(await run(w)).toEqual([removal(id)]);
      expect(has(w, id)).toEqual(GONE);
      expect(readdirSync(w.loops)).toEqual(["locks"]);
      expect(lockIs(lockFolder(w.loops, id))).toBe("free");
    });

    it("goes without it when the copy has a change, and tachi review then lists that copy", async () => {
      const w = world();
      const id = withCopy(w, "edited\n");
      const before = under(copyOf(w, id));
      expect(await run(w)).toEqual([removal(id)]);
      expect(has(w, id)).toEqual(REVIEW);
      expect(under(copyOf(w, id))).toEqual(before);
      const out: string[] = [];
      expect(await reviewCommand([], { out: (line) => void out.push(line), err: (line) => void out.push(line), data: w.data, run: yes })).toBe(0);
      expect(out.slice(1)).toEqual([`  ${id}  ${w.root}  ${when(NOW.toISOString())}  1 change`]);
    });

    it("loses its container first, then the copy, then its own record, then the rest, its lock held throughout", async () => {
      const w = world();
      const id = withCopy(w);
      const seen: unknown[] = [];
      const see = (what: string) => seen.push([what, has(w, id), lockIs(lockFolder(w.loops, id))]);
      await run(w, {
        docker: async () => (see("container"), ok()),
        removals: {
          copy: async (folder) => (see("copy"), removeCopy(folder)),
          old: {
            record: (file) => (see("record"), unlinkSync(file)),
            rest: (folder, held) => (see("rest"), removeRecord(folder, held)),
          },
        },
      });
      const late = { record: true, copy: false };
      expect(seen).toEqual([["container", WHOLE, "busy"], ["copy", WHOLE, "busy"], ["record", late, "busy"], ["rest", late, "busy"]]);
      expect(has(w, id)).toEqual(GONE);
    });

    it.each<[string, DockerRun]>([
      ["answers with an error", async () => ({ code: 1, out: "", err: "made-up failure" })],
      ["is not installed", async () => "missing"],
      ["cannot be started", async () => throws()],
    ])("is left whole when Docker %s, and goes once it works", async (_, docker) => {
      const w = world();
      const id = withCopy(w);
      expect(await untouched(w, { docker })).toEqual([removal(id)]);
      expect(lockIs(lockFolder(w.loops, id))).toBe("free");
      await run(w);
      expect(has(w, id)).toEqual(GONE);
    });

    it("keeps its record when the copy's removal fails, and a later run finishes", async () => {
      const w = world();
      const id = withCopy(w);
      await untouched(w, { removals: { copy: async () => throws() } });
      await run(w);
      expect(has(w, id)).toEqual(GONE);
    });

    // What a removal cut at each place leaves, made here by hand. The files a cut removal of a copy left stay for good.
    it.each<[string, (w: World, id: string) => void, boolean]>([
      ["after the container went", () => {}, true],
      ["after the copy's manifest went", (w, id) => unlinkSync(path.join(copyOf(w, id), "manifest.json")), false],
      ["with half the copy gone", (w, id) => {
        unlinkSync(path.join(copyOf(w, id), "manifest.json"));
        rmSync(path.join(copyOf(w, id), "base"), { recursive: true });
      }, false],
      ["after the copy went", (w, id) => rmSync(copyOf(w, id), { recursive: true }), false],
    ])("is finished by the next run when a clean-up was cut %s, nothing else touched", async (_, cut, asks) => {
      const w = world();
      const [id, other] = [withCopy(w), withCopy(w, "edited\n")];
      age(recordFile(recordFolder(w.loops, other)), YOUNG);
      cut(w, id);
      const its = (at: string) => at.startsWith(recordFolder(w.loops, id)) || (asks && at.startsWith(copyOf(w, id)));
      const rest = files(w).filter(([at]) => !its(at!));
      expect(await run(w)).toEqual(asks ? [removal(id)] : []);
      expect(files(w)).toEqual(rest);
      await untouched(w);
    });

    it("is finished when it was cut after a copy was kept", async () => {
      const w = world();
      const id = withCopy(w, "edited\n");
      await run(w, { removals: { old: { record: throws, rest: throws } } });
      expect(has(w, id)).toEqual(WHOLE);
      await run(w);
      expect(has(w, id)).toEqual(REVIEW);
    });

    it("is judged on its own after one whose copy is gone", async () => {
      const w = world();
      withCopy(w, "edited\n");
      withCopy(w, "edited\n");
      const [first, second] = loopIds(w.loops) as [string, string]; // in the order the clean-up takes them
      rmSync(copyOf(w, first), { recursive: true });
      expect(await run(w, { docker: async () => "missing" })).toEqual([removal(second)]);
      expect([has(w, first), has(w, second)]).toEqual([GONE, WHOLE]);
      expect(await run(w)).toEqual([removal(second)]);
      expect(has(w, second)).toEqual(REVIEW);
    });

    it.each<[string, (w: World) => object]>([
      ["project", (w) => ({ root: path.join(w.dir, "another project") })],
      ["session", () => ({ session: randomUUID() })],
    ])("is left whole when the copy names another %s: no repair, and Docker is not asked", async (_, more) => {
      const w = world();
      const id = withCopy(w, "a\n", more(w));
      await cutShort(w, id); // which a repair would undo
      expect(await untouched(w)).toEqual([]);
    });

    // As a virus scanner or a backup may hold it for a moment.
    it.runIf(process.platform === "win32")("is left whole while another program holds the copy's manifest open", async () => {
      const w = world();
      const id = withCopy(w);
      const { DatabaseSync } = load();
      const open = new DatabaseSync(path.join(copyOf(w, id), "manifest.json"));
      const before = [recordFolder(w.loops, id), path.join(copyOf(w, id), "work")].map(under);
      await clean(w.data, undefined, copyStep(w.data, async () => throws())).finally(() => open.close());
      expect([recordFolder(w.loops, id), path.join(copyOf(w, id), "work")].map(under)).toEqual(before);
      await run(w);
      expect(has(w, id)).toEqual(GONE);
    });

    it("is left whole while the folder of copies is out of reach", async () => {
      const w = world();
      const id = withCopy(w);
      const [copies, disk] = [path.join(w.data, "copies"), path.join(w.dir, "disk")];
      renameSync(copies, disk);
      symlinkSync(`${disk}-away`, copies, "junction");
      const before = under(w.loops);
      await clean(w.data, undefined, copyStep(w.data, async () => throws()));
      expect(under(w.loops)).toEqual(before);
      renameSync(disk, `${disk}-away`);
      await run(w);
      expect(has(w, id)).toEqual(GONE);
    });

    describe("into which a subagent's merge was cut short", () => {
      it("has the merge undone, and then goes with its copy", async () => {
        const w = world();
        const id = withCopy(w);
        const { folder } = await cutShort(w, id);
        const seen: unknown[] = [];
        const docker: DockerRun = async (args) => {
          if (args[0] === "rm") seen.push(args, readFileSync(path.join(copyOf(w, id), "work", "a.txt"), "utf8"));
          return ok();
        };
        await run(w, { docker });
        expect(seen).toEqual([removal(id), "a\n"]);
        expect(has(w, id)).toEqual(GONE);
        expect(readFileSync(path.join(folder, "work", "a.txt"), "utf8")).toBe("the subagent's\n"); // kept for review
      });

      it("is left whole while the merge is still to be undone, as with a box over the copy", async () => {
        const w = world();
        await cutShort(w, withCopy(w));
        const asked = await untouched(w, { docker: async (args) => ok(args[1] === "-q" ? "b0x\n" : "") });
        expect(asked.filter(([what]) => what === "rm")).toEqual([]);
      });

      it("is left whole when it cannot be told, as with an unreadable record", async () => {
        const w = world();
        const { folder } = await cutShort(w, withCopy(w));
        writeFileSync(path.join(folder, "record.json"), "{");
        expect(await untouched(w)).toEqual([]);
      });

      it("is left whole, at once, while another process holds the copy's merge lock", async () => {
        const w = world();
        const id = withCopy(w);
        await cutShort(w, id);
        const lock = mergeLockFile(path.join(copyOf(w, id), "work"), w.data);
        mkdirSync(path.dirname(lock), { recursive: true });
        writeFileSync(lock, String(living()));
        const asked = await untouched(w);
        expect(asked.filter(([what]) => what === "rm")).toEqual([]);
      });
    });

    // Piece 37 (the user's decision, answers.md item 297): the launch's own repair, a moment later, does the rest and says so.
    describe("beside a merge cut short that is not one into its copy", () => {
      // An ordinary session's subagent's merge into the project folder, cut short; the subagent's folder.
      const ordinary = async (w: World) => {
        const id = randomUUID();
        put(path.join(w.root, "a.txt"), "a\n");
        return (await cutShort(w, id, w.root, await writer(w, id, w.root))).folder;
      };
      const launchRepair = (w: World) => recoverWriters({ data: w.data, run: yes }); // as src/cli.tsx calls it
      const text = (folder: string) => readFileSync(path.join(folder, "a.txt"), "utf8");
      const all = (dirs: string[]) => dirs.map(under);

      // Its own limit: 3.4 times, the rule in vitest.config.ts, of the 5,421 ms it took on CI's Windows machine (release
      // 13a's first CI run).
      it("has its own undone and goes, while another session's into the project and a younger loop's into its copy stay as they are", async () => {
        const w = world();
        const [id, young] = [withCopy(w), withCopy(w)];
        age(recordFile(recordFolder(w.loops, young)), YOUNG);
        const its = (await cutShort(w, id)).folder;
        const others = [w.root, await ordinary(w), copyOf(w, young), (await cutShort(w, young)).folder];
        const before = all(others);
        const seen: string[] = [];
        await run(w, { docker: async (args) => (args[0] === "rm" && seen.push(text(path.join(copyOf(w, id), "work"))), ok()) });
        expect(seen).toEqual(["a\n"]);
        expect(has(w, id)).toEqual(GONE);
        expect(existsSync(path.join(its, "manifest.json"))).toBe(true); // the subagent's copy, kept for review
        expect(all(others)).toEqual(before);
        expect([text(w.root), text(path.join(copyOf(w, young), "work"))]).toEqual(["the subagent's\n", "the subagent's\n"]);
      }, 19_000);

      it("leaves another session's for the launch's own repair, which undoes it and says so", async () => {
        const w = world();
        const id = withCopy(w);
        const other = await ordinary(w);
        expect(await run(w)).toEqual([removal(id)]); // so nothing was asked for the other session's sake
        expect([has(w, id), text(w.root)]).toEqual([GONE, "the subagent's\n"]);
        expect(await launchRepair(w)).toEqual({ lines: [mergeUndone("t1", w.root)] });
        expect(text(w.root)).toBe("a\n");
        expect(existsSync(path.join(other, "manifest.json"))).toBe(true);
      });

      it.each<[string, (w: World, folder: string) => string]>([
        ["lock", (_, folder) => writerLock(folder)],
        ["project's merge lock", (w) => mergeLockFile(w.root, w.data)],
      ])("goes while another process holds that session's subagent's %s", async (_, at) => {
        const w = world();
        const id = withCopy(w);
        const lock = at(w, await ordinary(w));
        mkdirSync(path.dirname(lock), { recursive: true });
        writeFileSync(lock, String(living()));
        await run(w);
        expect([has(w, id), text(w.root), existsSync(lock)]).toEqual([GONE, "the subagent's\n", true]);
      });

      // Of the loop's own subagents, whose records name its copy, so the loop waits for the launch's repair.
      it.each<[string, (w: World, id: string) => Promise<{ into: string; by: string }>]>([
        ["the project folder", async (w, id) => {
          put(path.join(w.root, "a.txt"), "a\n");
          await cutShort(w, id, w.root);
          return { into: w.root, by: "t1" };
        }],
        ["the copy of the subagent that started it", async (w, id) => {
          const from = (await writer(w, id)).work;
          writeFileSync(path.join(from, "a.txt"), "the first one's\n");
          await cutShort(w, id, from, await writer(w, id, from, { id: "t2", parent: "t1" }));
          return { into: from, by: "t2" };
        }],
      ])("is left whole while its own subagent's merge into %s is still to be undone, and goes once a launch's repair has said so", async (_, made) => {
        const w = world();
        const id = withCopy(w);
        const { into, by } = await made(w, id);
        const kept = [recordFolder(w.loops, id), copyOf(w, id), into];
        const before = all(kept);
        expect((await run(w)).filter(([what]) => what === "rm")).toEqual([]);
        expect(all(kept)).toEqual(before);
        expect(await launchRepair(w)).toEqual({ lines: [mergeUndone(by, into)] });
        await run(w);
        expect(has(w, id)).toEqual(GONE);
      });

      it("has another session's merge into its own copy undone, and goes", async () => {
        const w = world();
        const [id, other] = [withCopy(w), randomUUID()];
        const into = path.join(copyOf(w, id), "work");
        const { folder } = await cutShort(w, other, into, await writer(w, other, into));
        expect(path.basename(path.dirname(folder))).toBe(other);
        const seen: string[] = [];
        await run(w, { docker: async (args) => (args[0] === "rm" && seen.push(text(into)), ok()) });
        expect(seen).toEqual(["a\n"]);
        expect([has(w, id), text(path.join(folder, "work"))]).toEqual([GONE, "the subagent's\n"]);
      });

      // Review of piece 37, finding 1: a copy with half a merge in it must not be offered for review. `named`: whether the
      // records name the loop's copy; a nested one's does not when its parent's could not say, and the loop then goes at once.
      it.each([
        ["with no change of its own", "a\n", true, []],
        ["with a change of its own", "the first one's\n", true, ["t1"]],
        ["whose nested one's record does not name the loop's copy", "the first one's\n", false, ["t1"]],
      ] as const)("does not offer for review its subagent's copy %s while a nested one's merge into it is half done", async (_, own, named, kept) => {
        const w = world();
        const id = withCopy(w);
        const t1 = await writer(w, id);
        writeFileSync(path.join(t1.work, "a.txt"), own);
        const t2 = await writer(w, id, t1.work, { id: "t2", parent: "t1" });
        if (!named) {
          const { copy, project, ...record } = JSON.parse(readFileSync(path.join(t2.folder, "record.json"), "utf8"));
          expect([copy, project]).toEqual([id, w.root]);
          writeFileSync(path.join(t2.folder, "record.json"), JSON.stringify(record));
        }
        await cutShort(w, id, t1.work, t2);
        const listed = async () => (await keptCopies(id, w.data)).map((k) => k.record.id).sort();

        await run(w);
        expect([has(w, id), text(t1.work), await listed()]).toEqual([named ? WHOLE : GONE, "the subagent's\n", []]);
        const [err, never] = [[] as string[], async () => throws()];
        expect(await reviewCommand([`${id}/t1`], { out: () => {}, err: (line) => void err.push(line), data: w.data, run: yes, ask: never, open: never })).toBe(1);
        expect(err).toEqual([`No copy named ${id}/t1 is waiting; tachi review lists them.`]);

        expect(await launchRepair(w)).toEqual({ lines: [mergeUndone("t2", t1.work)] });
        await run(w);
        expect([has(w, id), existsSync(t1.folder), await listed()]).toEqual([GONE, kept.length > 0, [...kept, "t2"]]);
        if (kept.length) expect(text(t1.work)).toBe(own);
      });

      it("goes when its own subagent's merge into the copy of the one that started it had ended", async () => {
        const w = world();
        const id = withCopy(w);
        const into = (await writer(w, id)).work;
        writeFileSync(path.join(into, "a.txt"), "the first one's\n");
        const nested = await writer(w, id, into, { id: "t2", parent: "t1" });
        const plan = await checkMerge(nested, { host: into }, { protectedOf: () => undefined });
        expect((await writeMerge(nested, { host: into }, into, plan, { backups: { root: w.dir, rel: "backups" } })).kind).toBe("done");
        await run(w);
        expect([has(w, id), existsSync(nested.folder), readFileSync(path.join(into, "a.txt"), "utf8")]).toEqual([GONE, false, "the subagent's\n"]);
      });
    });

    // Another program's process id, until the test ends.
    const living = (): number => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
      children.push(child);
      return child.pid!;
    };

    it.each<[string, (w: World, id: string) => string | Promise<string>]>([
      ["the copy's own lock", (w, id) => copyLock(copyOf(w, id))],
      ["the lock of its own subagent's copy", async (w, id) => writerLock((await writer(w, id)).folder)],
      ["the merge lock of its work folder", (w, id) => mergeLockFile(path.join(copyOf(w, id), "work"), w.data)],
    ])("is left whole while another process holds %s, not waited for, and goes once it is free; the next loop is not kept back", async (_, at) => {
      const w = world();
      withCopy(w);
      withCopy(w);
      const [id, next] = loopIds(w.loops) as [string, string]; // in the order the clean-up takes them
      const lock = await at(w, id);
      mkdirSync(path.dirname(lock), { recursive: true });
      writeFileSync(lock, String(living()));
      const removals = async () => (await run(w)).filter(([what]) => what === "rm");
      const its = () => [recordFolder(w.loops, id), copyOf(w, id)].map(under);
      const before = its();
      expect(await removals()).toEqual([removal(next)]);
      expect(its()).toEqual(before);
      expect(has(w, next)).toEqual(GONE);
      expect(lockIs(lockFolder(w.loops, id))).toBe("free");
      unlinkSync(lock);
      expect(await removals()).toEqual([removal(id)]);
      expect(has(w, id)).toEqual(GONE);
    });

    // Each answer comes well inside the limit, also on a machine 3.4 times slower (vitest.config.ts), and all together after it.
    it("goes when Docker is slow but answers each time, however long that takes in all", async () => {
      const [slow, limit] = [300, 1_100]; // ms
      const w = world();
      const ids = [withCopy(w), withCopy(w), withCopy(w)];
      await cutShort(w, ids[0]!);
      const asked = await run(w, { docker: (_, opts) => sleep(slow, ok(), { signal: opts?.signal }), limit });
      expect(asked.length * slow).toBeGreaterThan(limit);
      expect(ids.map((id) => has(w, id))).toEqual([GONE, GONE, GONE]);
    });

    describe("while Docker does not answer", () => {
      // A stand-in that never answers a command `hangs` says so of, until it is stopped, as the real one's run is.
      const hanging = (hangs: (args: string[]) => boolean = () => true): DockerRun => (args, opts) =>
        !hangs(args) ? yes(args) : new Promise((_, reject) => opts?.signal?.addEventListener("abort", () => reject(new Error("stopped"))));

      it("is left whole after one wait for them all, and loops without a copy still go", async () => {
        const w = world();
        const ids = [withCopy(w), withCopy(w)];
        const others = [loop(w.loops), withCopy(w), timer(w.loops).id];
        rmSync(copyOf(w, others[1]!), { recursive: true });
        const before = ids.map((id) => [under(recordFolder(w.loops, id)), under(copyOf(w, id))]);
        const asked = await run(w, { docker: hanging(), limit: 50 });
        expect(asked).toHaveLength(1);
        expect(ids.map(removal)).toContainEqual(asked[0]);
        expect(ids.map((id) => [under(recordFolder(w.loops, id)), under(copyOf(w, id))])).toEqual(before);
        expect(others.map((id) => has(w, id))).toEqual([GONE, GONE, GONE]);
        expect(ids.map((id) => lockIs(lockFolder(w.loops, id)))).toEqual(["free", "free"]);
        await run(w); // the next launch, Docker well again
        expect(ids.map((id) => has(w, id))).toEqual([GONE, GONE]);
      });

      // The merge repair's own questions: the sweep's of boxes, the sweep's of networks, and whether a box runs over the copy.
      // Their own limit: 3.4 times, the rule in vitest.config.ts, of the 5,897 ms the slowest took on CI's Windows
      // machine (release 13a's first CI run).
      it.each<[string, (args: string[]) => boolean, number]>([
        ["the boxes left behind", (args) => args[0] === "ps" && args[1] === "-a", 1],
        ["the networks left behind", (args) => args[0] === "network", 2],
        ["a box over the copy", (args) => args[0] === "ps" && args[1] === "-q", 3],
      ])("is left whole when the merge repair waits for its answer about %s, and nothing more is asked", async (_, hangs, count) => {
        const w = world();
        const ids = [withCopy(w), withCopy(w)];
        for (const id of ids) await cutShort(w, id);
        expect(await untouched(w, { docker: hanging(hangs), limit: 50 })).toHaveLength(count);
        await run(w);
        expect(ids.map((id) => has(w, id))).toEqual([GONE, GONE]);
      }, 21_000);

      it("is asked nothing more either when the repair's own limit on a command ran out first", async () => {
        const w = world();
        await cutShort(w, withCopy(w));
        const own = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
          const stop = new AbortController();
          setTimeout(() => stop.abort(), 50);
          return stop.signal;
        });
        onTestFinished(() => own.mockRestore());
        expect(await untouched(w, { docker: hanging((args) => args[0] === "network") })).toHaveLength(2);
      });

      it("is given the launch's own time for a set-up, 30 seconds, when no other is given", async () => {
        const w = world();
        const id = withCopy(w);
        const [set, cleared] = [vi.spyOn(globalThis, "setTimeout"), vi.spyOn(globalThis, "clearTimeout")];
        onTestFinished(() => [set, cleared].forEach((one) => one.mockRestore()));
        await run(w);
        expect(has(w, id)).toEqual(GONE);
        const limit = set.mock.calls.findIndex(([, ms]) => ms === SETUP_LIMIT_MS);
        expect(limit).toBeGreaterThanOrEqual(0);
        expect(cleared.mock.calls.map(([timer]) => timer)).toContain(set.mock.results[limit]!.value); // none is left running
      });

      // A real process that never answers, started and stopped as the real docker is (docker.ts, launch).
      it("leaves no process of ours running once the time is up", async () => {
        const w = world();
        const id = withCopy(w);
        let pid = 0;
        const docker: DockerRun = (_, opts) =>
          launch(process.execPath, ["-e", "console.log(process.pid); setInterval(() => {}, 1 << 30)"], { ...opts, data: (text) => void (pid ||= Number(text)) });
        expect(await untouched(w, { docker, limit: 2_000 })).toEqual([removal(id)]);
        expect(pid).toBeGreaterThan(0);
        await vi.waitFor(() => expect(alive(pid)).toBe(false));
      });
    });

    // Piece 33. Other Tachikoma processes (loopExpiry-child.ts), each held at a known point until a file is there.
    describe("and another process", () => {
      const HELPER = path.resolve("tests/core/loopExpiry-child.ts");
      const workOf = (w: World, id: string) => path.join(copyOf(w, id), "work");
      const lockOf = (w: World, id: string) => mergeLockFile(workOf(w, id), w.data);
      const goOf = (w: World) => path.join(w.dir, "go");
      const text = (folder: string) => readFileSync(path.join(folder, "a.txt"), "utf8");

      // `first`: the helper's first line, or why there was none. `closed`: all it printed, once it has ended.
      const helper = (what: "repair" | "expiry" | "lock", w: World, id: string) => {
        const args = [what, w.data, workOf(w, id), goOf(w), String(DAYS), String(NOW.getTime())];
        const child = spawn(process.execPath, ["--import", "tsx", HELPER, ...args], { stdio: "pipe" });
        children.push(child);
        let [out, err] = ["", ""];
        const line = new Promise<string>((resolve) => child.stdout.on("data", (d) => (out += d).includes("\n") && resolve(out.split("\n")[0]!)));
        child.stderr.on("data", (d) => (err += d));
        const closed = new Promise<{ code: number | null; out: string[]; err: string }>((resolve) => {
          child.on("close", (code) => resolve({ code, out: out.split("\n").slice(0, -1), err }));
        });
        return { pid: child.pid!, first: Promise.race([line, closed.then((got) => `ended: ${got.err}`)]), closed };
      };
      const report = (said: string[], asked: readonly string[]) => JSON.stringify({ said, asked });
      // What the merge repair asks Docker before it takes any lock: the boxes and the networks left behind.
      const SWEEP = ["ps -a", "network ls"];

      // A merge into the loop's copy cut short, a.txt changed, by a subagent whose process is gone; the subagent's folder.
      const cut = async (w: World, id: string) => {
        const c = await writer(w, id);
        writeFileSync(path.join(c.folder, "record.json"), JSON.stringify({ ...c.record, pid: NO_PID }));
        return (await cutShort(w, id, workOf(w, id), c)).folder;
      };

      // Each once the holder of the loop's lock. It is held at the merge repair's question about the copy, every lock taken
      // and nothing changed yet, while the other one runs from beginning to end.
      // Their own limit: 3.4 times, the rule in vitest.config.ts, of the 6,962 ms the slower one took on CI's
      // Windows machine (release 13a's first CI run).
      it.each<["repair" | "expiry", "repair" | "expiry", string[]]>([
        ["repair", "expiry", []],
        ["expiry", "repair", SWEEP],
      ])("expiry: a killed merge-lock holder, repair and expiry together, the %s first", async (one, other, asks) => {
        const w = world();
        const id = withCopy(w);
        const its = await cut(w, id);
        mkdirSync(path.dirname(lockOf(w, id)), { recursive: true });
        writeFileSync(lockOf(w, id), String(NO_PID)); // left by the killed one

        const winner = helper(one, w, id);
        expect(await winner.first).toBe("held");
        expect(lockIs(lockFolder(w.loops, id))).toBe("busy");
        expect(readFileSync(lockOf(w, id), "utf8")).toBe(String(winner.pid));
        const before = under(w.dir);
        const loser = helper(other, w, id);
        expect(await loser.first).toBe(report([], asks));
        expect(await loser.closed).toEqual({ code: 0, out: [report([], asks)], err: "" });
        expect(under(w.dir)).toEqual(before);
        expect(text(workOf(w, id))).toBe("the subagent's\n");

        writeFileSync(goOf(w), "");
        // The last question is about the subagent's own copy, which is kept; the clean-up then removes the loop's container.
        const all = [...SWEEP, "ps -q", "ps -q"];
        const did = one === "repair" ? report([mergeUndone("t1", workOf(w, id))], all) : report([], [...all, "rm -f"]);
        expect(await winner.closed).toEqual({ code: 0, out: ["held", did], err: "" });
        // Undone either way: a copy that still held the subagent's change would have been kept for review.
        expect(has(w, id)).toEqual(one === "repair" ? WHOLE : GONE);
        if (one === "repair") expect(text(workOf(w, id))).toBe("a\n");
        expect([existsSync(path.join(its, "manifest.json")), text(path.join(its, "work"))]).toEqual([true, "the subagent's\n"]);
        expect([lockIs(lockFolder(w.loops, id)), existsSync(lockOf(w, id))]).toEqual(["free", false]);
        await run(w); // the next launch
        expect(has(w, id)).toEqual(GONE);
      }, 24_000);

      it.each<[string, boolean, string[]]>([
        ["its own repair does not wait", true, SWEEP],
        ["the clean-up does not wait for a merge lock", false, []],
      ])("expiry: %s", async (_, outstanding, asks) => {
        const w = world();
        const id = withCopy(w);
        if (outstanding) await cut(w, id);
        const holder = helper("lock", w, id);
        expect(await holder.first).toBe("held");
        const asked = await untouched(w); // would never come back if it waited: only then is the holder let go
        expect(asked.map((args) => args.slice(0, 2).join(" "))).toEqual(asks);
        expect([readFileSync(lockOf(w, id), "utf8"), alive(holder.pid)]).toEqual([String(holder.pid), true]);
        expect(lockIs(lockFolder(w.loops, id))).toBe("free");
        writeFileSync(goOf(w), "");
        expect(await holder.closed).toEqual({ code: 0, out: ["held", report([], [])], err: "" });
        await run(w);
        expect(has(w, id)).toEqual(GONE);
      });
    });
  });
});
