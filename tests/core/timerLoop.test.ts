import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import {
  addRow, createRecord, type HandedRow, type LoopOptions, readLoop, readRound, recordFile, type RecordHooks, type Row, type StartRow,
} from "../../src/core/loopRecord.js";
import { closeRound, makeRound } from "../../src/core/timerLoop.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { fileTempDir, tempDir } from "../helpers.js";

// Release 13a plan, part 2a, piece 3 (R3 and C3). Every limit, time and charge below is a test fixture, not a product
// setting.

const CHILD = path.resolve("tests/core/loopOwner-child.ts");

const OPTIONS: LoopOptions = {
  lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
  network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
  timeCounts: "working",
};
const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
const HANDED: Omit<HandedRow, "row" | "id"> = {
  prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: 100 }, deadline: null, note: null,
  options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
};

// Everything a test started or took, stopped or let go after it, whether it passed or not.
const children: ChildProcess[] = [];
const locks: OsLock[] = [];

afterEach(async () => {
  for (const lock of locks.splice(0)) lock.release();
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise((resolve) => child.on("close", resolve));
      child.kill("SIGKILL");
      await closed;
    }),
  );
});

// One folder of loops for every test, as making one private starts PowerShell on Windows; each loop has its own id.
const LOOPS = fileTempDir("tachi-timerloop-");
let made = 0;

// The id of a timer loop that is about to start rounds.
function loop(): string {
  const id = `loop-${++made}`;
  const start: StartRow = {
    row: "start", id, name: null, prompt: "look", repeat: { every: { shortest: 60_000, longest: null }, typed: [] },
    limits: { rounds: 3, time: null, requests: null, cost: 100 }, options: OPTIONS,
  };
  createRecord(LOOPS, id, start);
  addRow(recordFolder(LOOPS, id), { row: "running", time: 0 });
  return id;
}
const make = (id: string, hooks?: RecordHooks) => makeRound(LOOPS, id, { n: 1, time: 5 }, HANDED, hooks);

// A round's folder as a crash or damage could leave it, made without makeRound: `text` in its record, none with undefined.
function found(id: string, text?: string): string {
  const folder = roundFolder(LOOPS, id, "r1");
  mkdirSync(folder, { recursive: true });
  if (text !== undefined) writeFileSync(recordFile(folder), text);
  return folder;
}
const line = (row: object) => `${JSON.stringify(row)}\n`;

const text = (folder: string) => readFileSync(recordFile(folder), "utf8");
const rows = (folder: string) => text(folder).trimEnd().split("\n").map((one) => (JSON.parse(one) as Row).row);
// A folder's files and what they hold.
const files = (folder: string) => readdirSync(folder).map((name) => [name, readFileSync(path.join(folder, name), "utf8")]);

// Closes a round with a signal of its own unless one is given. A lock in the answer is let go after the test.
async function close(id: string, round: string, signal = new AbortController().signal, hooks?: RecordHooks) {
  const got = await closeRound(LOOPS, id, round, signal, hooks);
  if (typeof got === "object" && "lock" in got) locks.push(got.lock);
  return got;
}
// The same for a round that can be closed: its record as the answer gives it.
async function closed(id: string, round: string) {
  const got = await close(id, round);
  if (typeof got !== "object" || !("lock" in got) || got.state === "missing") throw new Error(`not closed: ${JSON.stringify(got)}`);
  return got.state;
}
// Whether a round's lock is held, tried once.
function lockIs(id: string, round: string): string {
  const got = take(roundLockFolder(LOOPS, id, round));
  if (typeof got === "string") return got;
  got.release();
  return "free";
}

// The helper process that owns this round, doing these steps. `said` waits until it has printed this line.
function owner(id: string, round: string, ...steps: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, "round", LOOPS, id, round, ...steps], { stdio: "pipe" });
  children.push(child);
  let out = "";
  let errors = "";
  const look = new Set<() => void>();
  child.stdout.on("data", (d) => {
    out += d;
    for (const one of look) one();
  });
  child.stderr.on("data", (d) => (errors += d));
  const lines = () => out.split(/\r?\n/).slice(0, -1);
  const ended = new Promise<string[]>((resolve) => child.on("close", () => resolve(lines())));
  return {
    ended,
    said: (wanted: string) =>
      new Promise<void>((resolve, reject) => {
        const check = () => lines().includes(wanted) && resolve();
        look.add(check);
        check();
        void ended.then((all) => reject(new Error(`ended without "${wanted}": ${all.join(", ")}; stderr: ${errors}`)));
      }),
  };
}
const goFile = () => path.join(tempDir("tachi-timerloop-go-"), "go");

describe("making a timer loop's round", () => {
  it("names it in the loop's record, then makes its lock's folder, then its record", () => {
    const id = loop();
    const seen: unknown[] = [];
    const round = make(id, {
      written: (row) => {
        const name = existsSync(path.join(recordFolder(LOOPS, id), "rounds")) ? "record" : "no record";
        seen.push([row.row, existsSync(path.join(LOOPS, "locks", id, "rounds")) ? "lock's folder" : "no lock's folder", name]);
      },
    });
    expect(seen).toEqual([["round", "no lock's folder", "no record"], ["handed", "lock's folder", "record"]]);
    expect(rows(recordFolder(LOOPS, id))).toEqual(["start", "running", "round"]);
    expect(text(recordFolder(LOOPS, id))).toContain(line({ row: "round", n: 1, id: round, time: 5 }));
    expect(text(roundFolder(LOOPS, id, round))).toBe(line({ row: "handed", id: round, ...HANDED }));
    expect(lockIs(id, round)).toBe("free"); // its folder is there, and nothing holds it
  });

  it("gives each round an id of its own", () => {
    const id = loop();
    const both = [make(id), make(id)];
    expect(new Set(both).size).toBe(2);
    expect(readLoop(recordFolder(LOOPS, id))).toMatchObject({ uncounted: both });
  });

  it("leaves it named, with no first row, when its record cannot be put in place", async () => {
    const id = loop();
    const write: RecordHooks["write"] = (fd, bytes, from, length, at) => {
      if (bytes.includes('{"row":"handed"')) throw new Error("disk full");
      return writeSync(fd, bytes, from, length, at);
    };
    expect(() => make(id, { write })).toThrow("disk full");
    const state = readLoop(recordFolder(LOOPS, id));
    const [round] = state === "missing" ? [] : state.uncounted;
    expect(readdirSync(roundFolder(LOOPS, id, round!))).toEqual(["record.jsonl.tmp"]);
    expect(await close(id, round!)).toMatchObject({ state: "missing" });
  });
});

describe("closing a timer loop's round", () => {
  it("answers that nothing is there without waiting for its lock, or making one", async () => {
    const id = loop();
    const gone = AbortSignal.abort();
    expect(await close(id, "r1", gone)).toBe("notThere"); // no `rounds` folder
    make(id);
    expect(await close(id, "r1", gone)).toBe("notThere");
    expect(await close(id, "..", gone)).toBe("notThere");
    expect(existsSync(roundLockFolder(LOOPS, id, "r1"))).toBe(false);
  });

  it("throws when the rounds cannot be listed, making no lock's folder", async () => {
    const id = loop();
    writeFileSync(path.join(recordFolder(LOOPS, id), "rounds"), "a file");
    await expect(close(id, "r1")).rejects.toThrow("ENOTDIR");
    expect(existsSync(roundLockFolder(LOOPS, id, "r1"))).toBe(false);
  });

  it.each([
    ["an empty folder", false],
    ["only the temporary file", true],
  ])("takes %s for a round that was never published, and writes nothing", async (_, temp) => {
    const id = loop();
    const folder = found(id);
    if (temp) writeFileSync(`${recordFile(folder)}.tmp`, line({ row: "handed" }));
    const before = files(folder);
    expect(await close(id, "r1")).toEqual({ lock: expect.anything(), state: "missing" });
    expect(files(folder)).toEqual(before);
    expect(lockIs(id, "r1")).toBe("busy");
  });

  const handed = line({ row: "handed", id: "r1", ...HANDED });
  it.each([
    ["with no rows", "", "record.jsonl has no first row saying what was started"],
    ["with a damaged middle line", `${handed}{"row":"began"\n${line({ row: "closed" })}`, "record.jsonl, line 2: not a row of this record"],
    ["whose first row names another id", line({ row: "handed", id: "r2", ...HANDED }), "record.jsonl, line 1: id is not valid"],
  ])("cannot read a record %s, changes nothing and lets the lock go", async (_, inside, error) => {
    const id = loop();
    const folder = found(id, inside);
    expect(await close(id, "r1")).toEqual({ unreadable: expect.stringContaining(error) });
    expect(files(folder)).toEqual([["record.jsonl", inside]]);
    expect(lockIs(id, "r1")).toBe("free");
  });

  it("cannot read a folder that holds something else and no record", async () => {
    const id = loop();
    const folder = found(id);
    writeFileSync(path.join(folder, "other.txt"), "mine");
    expect(await close(id, "r1")).toEqual({ unreadable: expect.stringContaining("ENOENT") });
    expect(files(folder)).toEqual([["other.txt", "mine"]]);
    expect(lockIs(id, "r1")).toBe("free");
  });

  it("closes a round that never began, and keeps its lock", async () => {
    const id = loop();
    const round = make(id);
    expect(await closed(id, round)).toMatchObject({ handed: { id: round }, pid: null, ended: null, closed: true });
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "closed"]);
    expect(lockIs(id, round)).toBe("busy");
  });

  it("writes nothing more in one that is closed already", async () => {
    const id = loop();
    const round = make(id);
    const folder = roundFolder(LOOPS, id, round);
    addRow(folder, { row: "closed" });
    expect(await closed(id, round)).toEqual(readRound(folder));
    expect(rows(folder)).toEqual(["handed", "closed"]);
  });

  it("waits for a round that still holds its lock, and reads its record only then", async () => {
    const id = loop();
    const round = make(id);
    const go = goFile();
    const running = owner(id, round, "make", `wait=${go}`, "spend=7", "ended=finished", "finish");
    await running.said("waiting");
    const closing = closed(id, round); // tries the lock once before it gives the promise
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "began"]);
    writeFileSync(go, "");
    expect(await closing).toMatchObject({ used: { requests: 1, units: 7 }, ended: { how: "finished" }, closed: true });
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "began", "sent", "settled", "round ended", "closed"]);
  });

  it("keeps a round that starts late from running", async () => {
    const id = loop();
    const round = make(id);
    const go = goFile();
    const late = owner(id, round, `wait=${go}`, "make");
    await late.said("waiting");
    const got = await close(id, round);
    if (typeof got !== "object" || !("lock" in got)) throw new Error("not closed");
    got.lock.release(); // as piece 4 does; held, it would keep the round out by itself
    writeFileSync(go, "");
    expect(await late.ended).toEqual(["waiting", "closed"]);
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed", "closed"]);
  });

  it("stops waiting on the signal it is given, and on no other", async () => {
    const id = loop();
    const round = make(id);
    const run = new AbortController();
    run.abort(); // Ctrl-C has stopped the run
    expect(await close(id, round, run.signal)).toBe("stopped");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed"]);

    const lock = makeAndTake(roundLockFolder(LOOPS, id, round));
    if (lock === "busy") throw new Error("the lock is held");
    locks.push(lock);
    const own = new AbortController();
    const closing = close(id, round, own.signal);
    own.abort();
    expect(await closing).toBe("stopped");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed"]);

    lock.release();
    expect(await closed(id, round)).toMatchObject({ closed: true }); // with a signal of its own
  });

  it("lets its error out, and the lock go, when it cannot be written that the round is closed", async () => {
    const id = loop();
    const round = make(id);
    const write = () => {
      throw new Error("disk full");
    };
    await expect(close(id, round, undefined, { write })).rejects.toThrow("disk full");
    expect(rows(roundFolder(LOOPS, id, round))).toEqual(["handed"]);
    expect(lockIs(id, round)).toBe("free");
  });
});
