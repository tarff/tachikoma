import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { type CopyStep, expireLoops, removeOld, type Removals } from "../../src/core/loopExpiry.js";
import { lockFolder, makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import {
  type HandedRow, type LoopLimits, type LoopOptions, recordFile, removeRecord, type Row, type StartRow,
} from "../../src/core/loopRecord.js";
import { load, type OsLock } from "../../src/memory/oslock.js";
import { tempDir } from "../helpers.js";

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

// Runs the clean-up; the ids of the loops it handed to the step for one with a copy.
async function clean(data: string, removals?: Removals, step: CopyStep = async () => {}): Promise<string[]> {
  const handed: string[] = [];
  await expireLoops(
    data, DAYS, NOW,
    (loops, id, held) => {
      handed.push(id);
      return step(loops, id, held);
    },
    removals,
  );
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
});
