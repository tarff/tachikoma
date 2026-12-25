import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lockFolder, makeAndTake, readHolder, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import { tidyLoop } from "../../src/core/loopOwner.js";
import {
  addRow, createRecord, type HandedRow, type LoopLimits, type LoopOptions, readLoop, readRound, recordFile, type Row, type StartRow,
} from "../../src/core/loopRecord.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { fileTempDir, tempDir } from "../helpers.js";

// Release 13a plan, step 8 (R1, R2, R5 and R6). An owner holds its lock until its process exits, so each one here is a
// helper process's (loopOwner-child.ts). Every limit, time and charge below is a test fixture, not a product setting.

const CHILD = path.resolve("tests/core/loopOwner-child.ts");
const W21 = "The loop stopped: its record could not be written (disk full). Nothing more is spent.\n";

const OPTIONS: LoopOptions = {
  lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
  network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
  timeCounts: "working",
};
const NO_LIMITS: LoopLimits = { rounds: null, time: null, requests: null, cost: null };
const TIMER: StartRow["repeat"] = { every: { shortest: 60_000, longest: null }, typed: [] };
const NOTHING = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };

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

function word(got: OsLock | string): string {
  if (typeof got === "string") return got;
  locks.push(got);
  return "took";
}
function held(folder: string): OsLock {
  const lock = makeAndTake(folder);
  if (lock === "busy") throw new Error("the lock is held");
  locks.push(lock);
  return lock;
}

// One folder of loops for every test, as making one private starts PowerShell on Windows; each loop has its own id.
const LOOPS = fileTempDir("tachi-loopowner-");
let made = 0;
const newId = () => `loop-${++made}`;

const start = (id: string, limits: Partial<LoopLimits> = {}, repeat: StartRow["repeat"] = { until: "npm test" }): StartRow => ({
  row: "start", id, name: null, prompt: "fix the tests", repeat, limits: { ...NO_LIMITS, ...limits }, options: OPTIONS,
});
type Later = Exclude<Row, StartRow | HandedRow>;
const text = (folder: string) => readFileSync(recordFile(folder), "utf8");
const rows = (folder: string) => text(folder).trimEnd().split("\n").map((line) => JSON.parse(line) as Row);
const row = (value: Later) => `row=${JSON.stringify(value)}`;

// A record an earlier process left.
function left(first: StartRow, ...later: Later[]): string {
  createRecord(LOOPS, first.id, first);
  const folder = recordFolder(LOOPS, first.id);
  for (const one of later) addRow(folder, one);
  return folder;
}

// A round made as the loop's process makes one: its lock's folder, then its record.
function round(id: string, more: Partial<HandedRow> = {}, withLock = true): string {
  const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
  if (withLock) mkdirSync(roundLockFolder(LOOPS, id, "r1"), { recursive: true });
  createRecord(LOOPS, id, {
    row: "handed", id: "r1", prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: 100 },
    before: { requests: 0, units: 0, unknown: 0, time: 0, counted: [] }, deadline: null, note: null,
    options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts }, ...more,
  });
  return roundFolder(LOOPS, id, "r1");
}

// The helper process doing these steps. `said` gives what it printed up to and with this line, once it has.
function run(args: string[], channel = false) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, ...args], { stdio: ["pipe", "pipe", "pipe", ...(channel ? ["ipc" as const] : [])] });
  children.push(child);
  let out = "";
  let errors = "";
  const messages: unknown[] = [];
  const look = new Set<() => void>();
  child.stdout!.on("data", (d) => {
    out += d;
    for (const one of look) one();
  });
  child.stderr!.on("data", (d) => (errors += d));
  child.on("message", (m) => messages.push(m));
  const lines = () => out.split(/\r?\n/).slice(0, -1);
  const ended = new Promise<{ code: number | null; lines: string[]; errors: string; messages: unknown[] }>((resolve) =>
    child.on("close", (code) => resolve({ code, lines: lines(), errors, messages })),
  );
  return {
    child,
    ended,
    said: (line: string) =>
      new Promise<void>((resolve, reject) => {
        const check = () => lines().includes(line) && resolve();
        look.add(check);
        check();
        void ended.then((e) => reject(new Error(`exited ${e.code} without "${line}": ${e.lines.join(", ")}; stderr: ${e.errors}`)));
      }),
  };
}
const first = (given: StartRow, ...steps: string[]) => run(["first", LOOPS, given.id, JSON.stringify(given), ...steps]);
const resume = (id: string, ...steps: string[]) => run(["resume", LOOPS, id, "-", ...steps]);
const startRound = (id: string, ...steps: string[]) => run(["round", LOOPS, id, "r1", ...steps], true);
const goFile = () => path.join(tempDir("tachi-loopowner-go-"), "go");

describe("a first launch's owner", () => {
  it("holds the lock, named in its note, with only the start row written, and removes the record when it exits before running", async () => {
    const [given, go] = [start(newId(), { rounds: 3 }), goFile()];
    const folder = recordFolder(LOOPS, given.id);
    const locked = lockFolder(LOOPS, given.id);
    const owner = first(given, "make", "spend=1", `wait=${go}`, "exit=1");
    await owner.said("waiting");
    expect(word(take(locked))).toBe("busy");
    expect(readHolder(locked)).toEqual({ pid: owner.child.pid, what: "a running loop" });
    expect(rows(folder)).toEqual([given]);
    writeFileSync(go, "");
    expect(await owner.ended).toEqual({
      code: 1, errors: "", messages: [], lines: ["wrote start", "made", "refused The loop has not started yet, so nothing was sent.", "waiting"],
    });
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(locked)).toContain("use.lock");
    expect(word(take(locked))).toBe("took");
  });

  it("killed before running leaves a start-only record, which tidying removes", async () => {
    const given = start(newId());
    const folder = recordFolder(LOOPS, given.id);
    const owner = first(given, "make", `wait=${goFile()}`);
    await owner.said("waiting");
    owner.child.kill("SIGKILL");
    await owner.ended;
    expect(rows(folder)).toEqual([given]);
    expect(tidyLoop(LOOPS, given.id, held(lockFolder(LOOPS, given.id)))).toBe("removed");
    expect(existsSync(folder)).toBe(false);
  });

  it("gives the error when its record cannot be made, and leaves none behind", async () => {
    const given = start(newId());
    const owner = await first(given, "fail=start", "make").ended;
    expect(owner).toEqual({ code: 0, lines: ["threw disk full"], errors: "", messages: [] });
    expect(existsSync(recordFolder(LOOPS, given.id))).toBe(false);
  });

  it("gives the error, and leaves the record alone, when one with its id is there already", async () => {
    const given = start(newId());
    const folder = left(given, { row: "running", time: 5 });
    const before = text(folder);
    const owner = await first(given, "make").ended;
    expect(owner.lines).toEqual([`threw ${recordFile(folder)} is already there`]);
    expect(text(folder)).toBe(before);
  });

  it("does not run when its clock cannot be read, and leaves no record as it exits", async () => {
    const given = start(newId());
    const owner = await first(given, "make", "time=throws", "running", "spend=1").ended;
    expect(owner.lines).toEqual(["wrote start", "made", "threw no clock", "refused The loop has not started yet, so nothing was sent."]);
    expect(existsSync(recordFolder(LOOPS, given.id))).toBe(false);
  });

  it("says who has the lock when another process holds it, making no record", async () => {
    const given = start(newId());
    held(lockFolder(LOOPS, given.id));
    const owner = await first(given, "make").ended;
    expect(owner.lines).toEqual(["threw in use by another Tachikoma process"]);
    expect(existsSync(recordFolder(LOOPS, given.id))).toBe(false);
  });
});

describe("how a loop's owner ends", () => {
  it("writes one ending row with the time as the process ends, though it is asked twice", async () => {
    const given = start(newId(), { rounds: 3 });
    const owner = await first(given, "make", "running", "spend=7", "ended=stuck", "time=1500", "finish", "finish").ended;
    expect(owner).toEqual({
      code: 0, errors: "", messages: [],
      lines: ["wrote start", "made", "wrote running", "wrote sent", "wrote settled", "blocked undefined", "wrote ended", "unfinished", "unfinished"],
    });
    expect(rows(recordFolder(LOOPS, given.id)).at(-1)).toEqual({ row: "ended", how: "stuck", time: 1500 });
  });

  it("writes it once from the exit handler when the process exits early", async () => {
    const given = start(newId());
    const owner = await first(given, "make", "running", "time=40", "ended=stopped", "exit=130").ended;
    expect(owner).toEqual({ code: 130, lines: ["wrote start", "made", "wrote running", "wrote ended"], errors: "", messages: [] });
    expect(readLoop(recordFolder(LOOPS, given.id))).toMatchObject({ state: "unfinished", ended: "stopped", used: { time: 40 } });
  });

  it.each([["exits early", "exit=1"], ["ends by an error nothing catches", "crash"]])(
    "saves only the time, once, when the process %s with no result given, so the loop reads as cut off",
    async (_, step) => {
      const given = start(newId());
      const owner = await first(given, "make", "running", "time=40", step).ended;
      expect([owner.code, owner.lines]).toEqual([1, ["wrote start", "made", "wrote running", "wrote time"]]);
      expect(readLoop(recordFolder(LOOPS, given.id))).toMatchObject({ state: "unfinished", ended: "cutOff", used: { time: 40 } });
    },
  );

  it("owner: the result may change before the end", async () => {
    const given = start(newId());
    await first(given, "make", "running", "ended=rounds", "ended=notWritten", "finish", "ended=stopped").ended;
    const written = rows(recordFolder(LOOPS, given.id)).filter((r) => r.row === "ended");
    expect(written).toEqual([{ row: "ended", how: "notWritten", time: 0 }]);
  });

  it("removes a finished loop's record, still holding the lock until then, and writes no ending row", async () => {
    const [given, go] = [start(newId()), goFile()];
    const folder = recordFolder(LOOPS, given.id);
    const locked = lockFolder(LOOPS, given.id);
    const passed = [{ row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 1 }] as const;
    const owner = first(given, "make", "running", ...passed.map(row), "ended=stopped", `wait=${go}`, "finish", "wait=" + `${go}2`);
    await owner.said("waiting");
    expect(word(take(locked))).toBe("busy");
    expect((readLoop(folder) as { state: string }).state).toBe("finished");
    writeFileSync(go, "");
    await owner.said("finished");
    expect(existsSync(folder)).toBe(false);
    expect(word(take(locked))).toBe("busy"); // its record gone, the process still has the lock
    writeFileSync(`${go}2`, "");
    const { code, lines } = await owner.ended;
    expect([code, lines]).toEqual([0, ["wrote start", "made", "wrote running", "waiting", "finished", "waiting"]]);
    expect(readdirSync(locked)).toContain("use.lock");
  });

  it("removes a finished loop's record when no result was given either, with no row more", async () => {
    const given = start(newId());
    const passed = [{ row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 1 }] as const;
    const owner = await first(given, "make", "running", ...passed.map(row), "exit=0").ended;
    expect([owner.code, owner.lines]).toEqual([0, ["wrote start", "made", "wrote running"]]);
    expect(existsSync(recordFolder(LOOPS, given.id))).toBe(false);
  });

  // R2: a limit used up after a round that ended by itself finishes a timer loop. The clock can pass it after the last row.
  describe("with a time limit that has run out by its last moment", () => {
    const counted = (how: "finished" | "stopped") => [
      row({ row: "round", n: 1, id: "r1", time: 0 }),
      row({ row: "totals", id: "r1", used: NOTHING, how, wait: null, note: null, time: 500 }),
    ];

    it("is finished when its last round ended by itself: the time is saved first, then the record is removed", async () => {
      const given = start(newId(), { time: 1000 }, TIMER);
      const owner = await first(given, "make", "running", ...counted("finished"), "ended=stopped", "time=1000", "finish").ended;
      expect(owner.lines).toEqual(["wrote start", "made", "wrote running", "wrote time", "finished"]);
      expect(existsSync(recordFolder(LOOPS, given.id))).toBe(false);
    });

    it("is not finished when its last round was cut short", async () => {
      const given = start(newId(), { time: 1000 }, TIMER);
      const owner = await first(given, "make", "running", ...counted("stopped"), "ended=time", "time=1000", "finish").ended;
      expect(owner.lines.at(-1)).toBe("unfinished");
      expect(rows(recordFolder(LOOPS, given.id)).at(-1)).toEqual({ row: "ended", how: "time", time: 1000 });
    });

    it("has its time saved once when no result was given either", async () => {
      const given = start(newId(), { time: 1000 }, TIMER);
      const owner = await first(given, "make", "running", ...counted("stopped"), "time=1000", "exit=1").ended;
      expect(owner.lines).toEqual(["wrote start", "made", "wrote running", "wrote time"]);
    });

    it("is not finished with time left", async () => {
      const given = start(newId(), { time: 1000 }, TIMER);
      const owner = await first(given, "make", "running", ...counted("finished"), "ended=stopped", "time=999", "finish").ended;
      expect(owner.lines).toEqual(["wrote start", "made", "wrote running", "wrote ended", "unfinished"]);
    });
  });

  it("is not finished by its time limit when it runs until a check passes", async () => {
    const owner = await first(start(newId(), { time: 1000 }), "make", "running", "ended=time", "time=1000", "finish").ended;
    expect(owner.lines).toEqual(["wrote start", "made", "wrote running", "wrote ended", "unfinished"]);
  });

  it("owner: the ending row cannot be written", async () => {
    const given = start(newId());
    const owner = await first(given, "make", "running", "fail=ended", "ended=stuck", "code=4", "finish").ended;
    expect(owner).toEqual({ code: 1, lines: ["wrote start", "made", "wrote running", "notWritten"], errors: W21, messages: [] });
    expect(rows(recordFolder(LOOPS, given.id)).map((r) => r.row)).toEqual(["start", "running"]);
    expect(readLoop(recordFolder(LOOPS, given.id))).toMatchObject({ state: "unfinished", ended: "cutOff" });
  });

  it("owner: the ending row cannot be written after Ctrl-C", async () => {
    const owner = await first(start(newId()), "make", "running", "fail=ended", "ended=stopped", "code=130", "finish").ended;
    expect([owner.code, owner.errors]).toEqual([130, W21]);
  });

  it.each([[0, 1, "ended"], [130, 130, "ended"], [0, 1, "time"], [130, 130, "time"]])("says so from the exit handler too: exit code %i becomes %i, the row being %s", async (code, now, last) => {
    const owner = await first(start(newId()), "make", "running", `fail=${last}`, ...(last === "ended" ? ["ended=stuck"] : []), `exit=${code}`).ended;
    expect([owner.code, owner.errors]).toEqual([now, W21]);
  });
});

// Release 13a, part 2a (C3): what the loop's process asks for once it has found a record it cannot read or go on with.
describe("a loop's owner told to keep the record as it is", () => {
  const counted: Later[] = [
    { row: "round", n: 1, id: "r1", time: 0 }, { row: "totals", id: "r1", used: NOTHING, how: "finished", wait: null, note: null, time: 500 },
  ];
  const all = (folder: string) =>
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .map((e) => [path.join(e.parentPath, e.name), e.isFile() && readFileSync(path.join(e.parentPath, e.name), "utf8")])
      .sort();
  const FAULTS: Record<string, (folder: string) => void> = {
    "a record that reads finished, with a folder nobody named under rounds": (folder) => {
      mkdirSync(path.join(folder, "rounds", "other"), { recursive: true });
      writeFileSync(path.join(folder, "rounds", "other", "kept"), "kept");
      expect(readLoop(folder)).toMatchObject({ state: "finished" });
    },
    "a record whose middle line is damaged": (folder) => {
      const lines = text(folder).split("\n");
      writeFileSync(recordFile(folder), [lines[0], "damaged", ...lines.slice(2)].join("\n"));
      expect(() => readLoop(folder)).toThrow("line 2: not a row of this record");
    },
  };

  it.each(Object.keys(FAULTS).flatMap((fault) => [[fault, "at finish()", "finish"], [fault, "only as the process exits", "exit=0"]]))(
    "leaves %s, with every file as it was, %s",
    async (fault, _, last) => {
      const [given, go] = [start(newId(), { rounds: 1, time: 1000 }, TIMER), goFile()];
      const folder = recordFolder(LOOPS, given.id);
      const owner = first(given, "make", "running", ...counted.map(row), `wait=${go}`, "keep", "ended=failed", "time=1000", last!);
      await owner.said("waiting");
      FAULTS[fault!]!(folder);
      const before = all(folder);
      writeFileSync(go, "");
      expect(await owner.ended).toEqual({
        code: 0, errors: "", messages: [], lines: ["wrote start", "made", "wrote running", "waiting", ...(last === "finish" ? ["unfinished"] : [])],
      });
      expect(all(folder)).toEqual(before);
    },
  );

  it("leaves a first launch's record too when told so before it ran", async () => {
    const given = start(newId());
    expect((await first(given, "make", "keep", "finish").ended).lines).toEqual(["wrote start", "made", "unfinished"]);
    expect(rows(recordFolder(LOOPS, given.id))).toEqual([given]);
  });
});

describe("a resume's owner", () => {
  it("leaves the record byte for byte as it was when it exits before running again", async () => {
    const [id, go] = [newId(), goFile()];
    const folder = left(start(id, { rounds: 1 }), { row: "running", time: 5 }, { row: "ended", how: "rounds", time: 9 });
    const before = text(folder);
    const owner = resume(id, "make", `wait=${go}`, "time=50", "ended=stopped", "finish", "exit=1");
    await owner.said("waiting");
    expect(readHolder(lockFolder(LOOPS, id))).toEqual({ pid: owner.child.pid, what: "a running loop" });
    writeFileSync(go, "");
    expect(await owner.ended).toEqual({ code: 1, lines: ["made", "waiting", "neverRan"], errors: "", messages: [] });
    expect(text(folder)).toBe(before);
  });

  it("is refused when its clock cannot be read, and leaves the record byte for byte as it was", async () => {
    const id = newId();
    const folder = left(start(id), { row: "running", time: 5 }, { row: "ended", how: "stopped", time: 90_000 });
    const before = text(folder);
    const owner = await resume(id, "make", "time=throws", `again=${JSON.stringify(NO_LIMITS)}`, "spend=1", "finish").ended;
    expect(owner.lines).toEqual(["made", "threw no clock", "refused The loop has not started yet, so nothing was sent.", "neverRan"]);
    expect(text(folder)).toBe(before);
  });

  it("writes running again with the limits, which the ledger then goes by, and its own ending", async () => {
    const id = newId();
    const folder = left(start(id, { cost: 100, requests: 1 }), { row: "running", time: 5 }, { row: "ended", how: "stopped", time: 9 });
    const limits: LoopLimits = { ...NO_LIMITS, cost: 100 }; // alone now, so a request that cost nothing ends the loop
    const owner = await resume(id, "make", "time=9", `again=${JSON.stringify(limits)}`, "spend=0", "ended=failed", "time=12", "finish").ended;
    expect(owner.lines).toEqual(["made", "wrote running again", "wrote sent", "wrote settled", "stop free", "blocked free", "wrote ended", "unfinished"]);
    expect(rows(folder)[3]).toEqual({ row: "running again", limits, time: 9 });
    expect(readLoop(folder)).toMatchObject({ limits, ended: "failed", used: { time: 12, requests: 1 } });
  });

  it("is told busy while another process holds the lock, whose note stays", async () => {
    const [given, go] = [start(newId()), goFile()];
    const owner = first(given, "make", "running", `wait=${go}`, "finish");
    await owner.said("waiting");
    expect((await resume(given.id, "make").ended).lines).toEqual(["busy"]);
    expect(readHolder(lockFolder(LOOPS, given.id))?.pid).toBe(owner.child.pid);
  });
});

describe("the ledger an owner gives", () => {
  it("ends a loop with the cost limit alone on a request that cost nothing, and goes on refusing when the loop's stop throws", async () => {
    const owner = await first(start(newId(), { cost: 100 }), "make", "running", "stop=throws", "spend=0", "spend=1", "ended=free", "finish").ended;
    expect(owner.lines.slice(3)).toEqual([
      "wrote sent", "wrote settled", "stop free", "blocked free",
      expect.stringMatching(/^refused The loop ended: a request cost \$0\.00/), "wrote ended", "unfinished",
    ]);
  });

  it("goes on with the last time read when the clock throws", async () => {
    const given = start(newId());
    await first(given, "make", "running", "time=30", "spend=1", "time=throws", "spend=2", "ended=stopped", "finish").ended;
    const written = rows(recordFolder(LOOPS, given.id)).slice(2);
    expect(written.map((r) => [r.row, "time" in r && r.time])).toEqual([["sent", 30], ["settled", 30], ["sent", 30], ["settled", 30], ["ended", 30]]);
  });
});

describe("a round's owner", () => {
  it("owner: a round lets go of the channel", async () => {
    const folder = round(newId());
    const owner = startRound(path.basename(path.resolve(folder, "../..")), "make", "spend=0", "ended=finished", "time=8", "finish");
    // The test keeps its own end of the channel open, so the helper ends only by letting go of its own.
    expect(await owner.ended).toEqual({
      code: 0, errors: "", messages: [], lines: ["wrote began", "made", "wrote sent", "wrote settled", "blocked undefined", "wrote round ended", "written"],
    });
    expect(readRound(folder)).toMatchObject({ pid: owner.child.pid, ended: { how: "finished", reason: null }, used: { time: 8, requests: 1 } });
  });

  it("holds its lock while it runs, and writes its ending from the exit handler", async () => {
    const [id, go] = [newId(), goFile()];
    const folder = round(id);
    const owner = startRound(id, "make", "ended=stuck,no way on", `wait=${go}`, "exit=1");
    await owner.said("waiting");
    expect(word(take(roundLockFolder(LOOPS, id, "r1")))).toBe("busy");
    writeFileSync(go, "");
    expect((await owner.ended).code).toBe(1);
    expect(readRound(folder)).toMatchObject({ ended: { how: "stuck", reason: "no way on" } });
  });

  it("begins at 0 when its clock cannot be read yet, as a round has used no time before it", async () => {
    const id = newId();
    const folder = round(id);
    expect((await startRound(id, "time=throws", "make", "exit=1").ended).lines).toEqual(["wrote began", "made", "wrote round ended"]);
    expect(rows(folder)[1]).toMatchObject({ row: "began", time: 0 });
  });

  it("tells its loop's process first when its ending cannot be written, gives the error, and still ends by itself", async () => {
    const id = newId();
    const folder = round(id);
    const owner = await startRound(id, "make", "fail=round ended", "ended=finished", "finish").ended;
    expect(owner).toEqual({ code: 0, lines: ["wrote began", "made", '{"notWritten":"disk full"}'], errors: "", messages: [{ notWritten: "disk full" }] });
    expect(readRound(folder)).toMatchObject({ pid: expect.any(Number), ended: null });
  });

  it("says nothing when that happens in the exit handler: the missing ending says it", async () => {
    const id = newId();
    round(id);
    const owner = await startRound(id, "make", "fail=round ended", "exit=0").ended;
    expect(owner).toEqual({ code: 0, lines: ["wrote began", "made"], errors: "", messages: [] });
  });

  it("ends a round whose loop has the cost limit alone on a request that cost nothing", async () => {
    const id = newId();
    round(id, { rounds: false });
    expect((await startRound(id, "make", "spend=0", "finish").ended).lines).toContain("blocked free");
  });

  it("does not run, and writes nothing, when its lock's folder or record is missing, or its record is closed", async () => {
    const [noLock, noRecord, closed] = [newId(), newId(), newId()];
    const folders = [round(noLock, {}, false), round(closed)];
    mkdirSync(roundLockFolder(LOOPS, noRecord, "r1"), { recursive: true });
    addRow(folders[1]!, { row: "closed" });
    const before = folders.map(text);
    const said = await Promise.all([noLock, noRecord, closed].map(async (id) => (await run(["round", LOOPS, id, "r1", "make"]).ended).lines));
    expect(said).toEqual([["missing"], ["missing"], ["closed"]]);
    expect(folders.map(text)).toEqual(before);
    expect(existsSync(roundLockFolder(LOOPS, noLock, "r1"))).toBe(false);
  });

  it("does not run, and writes nothing, when its record was handed to a round with another id", async () => {
    const id = newId();
    const folder = round(id);
    writeFileSync(recordFile(folder), text(folder).replace('"id":"r1"', '"id":"r2"'));
    const before = text(folder);
    expect(readRound(folder)).toMatchObject({ handed: { id: "r2" } });
    expect((await startRound(id, "make", "exit=0").ended).lines).toEqual(["missing"]);
    expect(text(folder)).toBe(before);
  });

  it("does not run while another process holds its lock", async () => {
    const id = newId();
    const folder = round(id);
    held(roundLockFolder(LOOPS, id, "r1"));
    expect((await startRound(id, "make", "exit=0").ended).lines).toEqual(["busy"]);
    expect(rows(folder)).toHaveLength(1);
  });
});

describe("tidying a loop found", () => {
  it("removes a finished record, by its own folder only, following no link in it", () => {
    const id = newId();
    const folder = left(
      start(id), { row: "running", time: 0 }, { row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 },
      { row: "check ended", result: { code: 0 }, time: 0 },
    );
    const outside = tempDir("tachi-loopowner-out-");
    writeFileSync(path.join(outside, "kept"), "");
    symlinkSync(outside, path.join(folder, "rounds"), "junction");
    const other = left(start(newId()));
    expect(tidyLoop(LOOPS, id, held(lockFolder(LOOPS, id)))).toBe("removed");
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(lockFolder(LOOPS, id))).toBe(true);
    expect([existsSync(other), readdirSync(outside)]).toEqual([true, ["kept"]]);
  });

  it.each([["whose first row was never put in place", ["record.jsonl.tmp"]], ["emptied by a removal cut short", []]])(
    "removes a folder with no record, %s",
    (_, files: string[]) => {
      const id = newId();
      const folder = recordFolder(LOOPS, id);
      mkdirSync(folder, { recursive: true });
      for (const file of files) writeFileSync(path.join(folder, file), "the prompt");
      expect(tidyLoop(LOOPS, id, held(lockFolder(LOOPS, id)))).toBe("removed");
      expect(existsSync(folder)).toBe(false);
      expect(existsSync(lockFolder(LOOPS, id))).toBe(true);
    },
  );

  it("leaves a link in a record folder's place alone, with what it leads to", () => {
    const id = newId();
    const outside = tempDir("tachi-loopowner-out-");
    mkdirSync(path.join(outside, "rounds"));
    symlinkSync(outside, recordFolder(LOOPS, id), "junction");
    expect(tidyLoop(LOOPS, id, held(lockFolder(LOOPS, id)))).toBe("missing");
    expect([existsSync(recordFolder(LOOPS, id)), readdirSync(outside)]).toEqual([true, ["rounds"]]);
  });

  // Every path that leads to no loop, and every folder with no record that holds more than a launch killed while making
  // its record leaves. A name ending in / is a folder.
  const FIRST = `${JSON.stringify(start("l1"))}\n`; // a record that never ran, which tidying removes
  it.each<[string, string, Record<string, string>]>([
    ["the locks' folder", "locks", { "locks/l1/use.lock": "", "l1/record.jsonl": FIRST }],
    ["the locks' folder, empty", "locks", { "locks/": "" }],
    ["the locks' folder with a record in it", "locks", { "locks/record.jsonl": FIRST, "locks/l1/use.lock": "" }],
    ["the locks' folder by another spelling", "LOCKS", { "locks/": "" }],
    ["the locks' folder by a longer way", "l1/../locks", { "locks/": "", "l1/record.jsonl": FIRST }],
    ["one loop's lock's folder", "locks/l1", { "locks/l1/": "" }],
    ["an empty name, with loops there", "", { "l1/record.jsonl": FIRST, "locks/l1/use.lock": "" }],
    ["an empty name, with no loops there", "", {}],
    ["an empty name, with a record in the loops' folder", "", { "record.jsonl": FIRST, "locks/l1/use.lock": "" }],
    ["the loops' folder itself", ".", { "record.jsonl": FIRST }],
    ["the folder above", "..", { "l1/record.jsonl": FIRST }],
    ["a folder with only a round's record", "l1", { "l1/rounds/r1/record.jsonl": "spent" }],
    ["a folder with something beside the unfinished record", "l1", { "l1/record.jsonl.tmp": "the prompt", "l1/other": "kept" }],
    ["a folder with a folder in the unfinished record's place", "l1", { "l1/record.jsonl.tmp/": "" }],
  ])("removes nothing for %s", (_, name, files) => {
    const top = tempDir("tachi-loopowner-tidy-");
    const loops = path.join(top, "loops", "project");
    mkdirSync(loops, { recursive: true });
    for (const [file, value] of Object.entries(files)) {
      mkdirSync(path.join(loops, file.endsWith("/") ? file : path.dirname(file)), { recursive: true });
      if (!file.endsWith("/")) writeFileSync(path.join(loops, file), value);
    }
    const all = () =>
      readdirSync(top, { recursive: true, withFileTypes: true })
        .map((e) => [path.join(e.parentPath, e.name), e.isFile() && readFileSync(path.join(e.parentPath, e.name), "utf8")])
        .sort();
    const before = all();
    expect(tidyLoop(loops, name, held(lockFolder(LOOPS, newId())))).toBe("missing");
    expect(all()).toEqual(before);
  });

  it("gives back what any other record says, unchanged, and missing where there is none", () => {
    const id = newId();
    const folder = left(start(id), { row: "running", time: 3 });
    const before = text(folder);
    const lock = held(lockFolder(LOOPS, id));
    expect(tidyLoop(LOOPS, id, lock)).toEqual(readLoop(folder));
    expect(text(folder)).toBe(before);
    expect(tidyLoop(LOOPS, newId(), lock)).toBe("missing");
  });

  it('throws for a record with a row it does not know, such as "expiring", and leaves it as it was', () => {
    const id = newId();
    const folder = left(start(id), { row: "running", time: 3 });
    const damaged = `${text(folder)}{"row":"expiring"}\n`;
    writeFileSync(recordFile(folder), damaged);
    expect(() => tidyLoop(LOOPS, id, held(lockFolder(LOOPS, id)))).toThrow("line 3: not a row of this record");
    expect(text(folder)).toBe(damaged);
  });
});
