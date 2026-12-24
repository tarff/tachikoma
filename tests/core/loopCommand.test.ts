import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import {
  countRounds, diskRefusal, findLoop, listLoops, loopArgs, loopIds, readById, repairRefusal, resumeLimits, takeOver,
} from "../../src/core/loopCommand.js";
import { lockFolder, loopsDir, makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import {
  addRow, type HandedRow, type LoopLimits, type LoopOptions, type LoopState, readLoop, recordFile, type Row, type StartRow, type TotalsRow,
} from "../../src/core/loopRecord.js";
import { limitFigures, notFinished, nothingLeft } from "../../src/core/loopText.js";
import { sessionsDir } from "../../src/core/sessions.js";
import { beforeRound, type LoopClock } from "../../src/core/timerLoop.js";
import { Transcript } from "../../src/core/transcript.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { when } from "../../src/sandbox/copies.js";
import { recoverWriters, type Repaired } from "../../src/sandbox/writerCopy.js";
import { tempDir } from "../helpers.js";

// What a test does just before a folder is listed, a file is read or its date is asked, as another process could at that moment.
type Told = "readdirSync" | "lstatSync" | "readFileSync";
const fs = vi.hoisted(() => ({ before: undefined as ((call: Told, at: string, how: unknown) => void) | undefined }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const told = (call: Told) => (at: string, ...rest: unknown[]) => {
    fs.before?.(call, at, rest[0]);
    return (real[call] as (...args: unknown[]) => unknown)(at, ...rest);
  };
  return { ...real, readdirSync: told("readdirSync"), lstatSync: told("lstatSync"), readFileSync: told("readFileSync") };
});
// The locks taken, for a test to let go of those nothing else does; and what a test does, once, just before the next is tried.
const lock = vi.hoisted(() => ({ taken: [] as OsLock[], before: undefined as (() => void) | undefined }));
vi.mock("../../src/memory/oslock.js", async (original) => {
  const real = await original<typeof import("../../src/memory/oslock.js")>();
  const tryLock: typeof real.tryLock = (...args) => {
    const { before } = lock;
    lock.before = undefined;
    before?.();
    const got = real.tryLock(...args);
    if (got) lock.taken.push(got);
    return got;
  };
  return { ...real, tryLock };
});

// Release 13a plan of part 2b, pieces 2, 4, 5, 7, 13 to 15 and 23. The records are written here by hand, each test's in a data folder of its own.

const OPTIONS: LoopOptions = {
  lead: "openai:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "never", sandbox: "copy",
  network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 1, memory: "off", search: false,
  timeCounts: "working",
};
const NO_LIMITS: LoopLimits = { rounds: null, time: null, requests: null, cost: null };
const TIMER: StartRow["repeat"] = { every: { shortest: 60_000, longest: null }, typed: [] };

const start = (id: string, more: Partial<StartRow> = {}): StartRow => ({
  row: "start", id, name: null, prompt: "fix the tests", repeat: { until: "npm test" }, limits: NO_LIMITS, options: OPTIONS, ...more,
});
const RUNNING: Row = { row: "running", time: 0 };
const PASSED: Row[] = [
  RUNNING, { row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 0 },
];

// A data folder with a project's folder of loops in it.
function project(): { data: string; loops: string } {
  const data = tempDir("tachi-loopcommand-");
  const loops = path.join(data, "loops", "project");
  mkdirSync(loops, { recursive: true });
  return { data, loops };
}
function write(folder: string, rows: Row[]): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(recordFile(folder), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}
// A loop's record of these rows, after its start row; its id.
function loop(loops: string, more: Partial<StartRow> = {}, rows: Row[] = [RUNNING]): string {
  const id = randomUUID();
  write(recordFolder(loops, id), [start(id, more), ...rows]);
  return id;
}
// Every file and folder under this one, links not followed, with what each file holds.
const under = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => [path.join(e.parentPath, e.name), e.isFile() ? readFileSync(path.join(e.parentPath, e.name), "utf8") : ""])
    .sort();

const NONE = (name: string) => `No unfinished loop named ${name} in this folder; tachi loop lists them.`; // W30

describe("the project's loop ids", () => {
  it("are the real folders with a name randomUUID() gives, and no other thing", () => {
    const { data, loops } = project();
    expect(loopIds(loops)).toEqual([]);
    const ids = [loop(loops), loop(loops)];
    const away = path.join(data, "away");
    mkdirSync(away);
    symlinkSync(away, path.join(loops, randomUUID()), "junction");
    writeFileSync(path.join(loops, randomUUID()), "a file");
    const id = randomUUID();
    for (const name of ["locks", "l1", randomUUID().toUpperCase(), `${id}.old`, `x${id}`, `${id.slice(0, 14)}1${id.slice(15)}`])
      mkdirSync(path.join(loops, name));
    expect(loopIds(loops).sort()).toEqual(ids.sort());
  });

  it("are none when the project has no folder of loops", () => {
    const { data } = project();
    expect(loopIds(path.join(data, "loops", "other"))).toEqual([]);
    expect(existsSync(path.join(data, "loops", "other"))).toBe(false);
  });

  it.each<[string, (data: string) => void]>([
    ["the project has no folder in it", (data) => rmSync(path.join(data, "loops", "project"), { recursive: true })],
    ["there is no folder of loops", (data) => rmSync(path.join(data, "loops"), { recursive: true })],
    ["there is no data folder", (data) => rmSync(data, { recursive: true })],
  ])("are none, for the list and for a typed name too, when %s, and none is made", (_, remove) => {
    const { data, loops } = project();
    remove(data);
    expect(loopIds(loops)).toEqual([]);
    expect(listLoops(loops)).toEqual(["No unfinished loops in this folder."]); // W27
    expect(findLoop(loops, "nightly")).toEqual({ refused: NONE("nightly") });
    expect(existsSync(loops)).toBe(false);
  });

  // As when the folder was moved to a disk that is not there now.
  it.each([
    ["the folder of loops", "loops"],
    ["the project's folder of loops", path.join("loops", "project")],
  ])("are not taken for none while %s is a link whose place is away: the list and a typed name give the system's error", (_, moved) => {
    const { data, loops } = project();
    const id = loop(loops, { name: "nightly" });
    const [link, disk] = [path.join(data, moved), path.join(data, "disk")];
    renameSync(link, disk);
    symlinkSync(disk, link, "junction");
    expect(findLoop(loops, "nightly")).toEqual({ id });
    renameSync(disk, `${disk}-away`);
    const before = under(data);
    expect(() => listLoops(loops)).toThrow(/^ENOENT: .*scandir/);
    for (const typed of ["nightly", id]) expect(() => findLoop(loops, typed)).toThrow(/^ENOENT: .*scandir/);
    expect(under(data)).toEqual(before);
    renameSync(`${disk}-away`, disk);
    expect(listLoops(loops)).toHaveLength(2);
  });

  it("are the same through a data folder, or a folder of loops, that is a link", () => {
    const { data, loops } = project();
    const ids = [loop(loops), loop(loops)].sort();
    const links = tempDir("tachi-loopcommand-links-");
    symlinkSync(data, path.join(links, "data"), "junction");
    symlinkSync(loops, path.join(links, "loops"), "junction");
    for (const there of [path.join(links, "data", "loops", "project"), path.join(links, "loops")]) {
      expect(loopIds(there).sort()).toEqual(ids);
      expect(readById(there, ids[0]!)).toEqual(readLoop(recordFolder(loops, ids[0]!)));
      expect(findLoop(there, ids[0]!)).toEqual({ id: ids[0] });
    }
  });
});

describe("one loop read without its lock", () => {
  it("is given as its record reads, with nothing changed", () => {
    const { data, loops } = project();
    const id = loop(loops, { name: "nightly" });
    const before = under(data);
    expect(readById(loops, id)).toEqual(readLoop(recordFolder(loops, id)));
    expect(readById(loops, id)).toMatchObject({ state: "unfinished", start: { id, name: "nightly" } });
    expect(under(data)).toEqual(before);
  });

  it("cannot be read when its first row names another loop, which is told apart from any error", () => {
    const { data, loops } = project();
    const [id, other] = [randomUUID(), loop(loops)];
    write(recordFolder(loops, id), [start(other), RUNNING]);
    const before = under(data);
    expect(readById(loops, id)).toEqual({ unreadable: "anotherLoop" });
    expect(under(data)).toEqual(before);
  });

  it("cannot be read when a row is damaged, with the reader's own words", () => {
    const { data, loops } = project();
    const id = loop(loops);
    const file = recordFile(recordFolder(loops, id));
    writeFileSync(file, `${readFileSync(file, "utf8")}not a row\n${JSON.stringify(RUNNING)}\n`);
    const before = under(data);
    expect(readById(loops, id)).toEqual({ unreadable: { error: `${file}, line 3: not a row of this record` } });
    expect(under(data)).toEqual(before);
  });

  it("cannot be read when a folder is in its record's place", () => {
    const { loops } = project();
    const id = randomUUID();
    mkdirSync(recordFile(recordFolder(loops, id)), { recursive: true });
    expect(readById(loops, id)).toEqual({ unreadable: { error: expect.stringContaining("EISDIR") } });
  });

  // `name`: the link's, in the loop's folder.
  function linked(name: string, kind: "junction" | "file") {
    const { data, loops } = project();
    const id = randomUUID();
    const away = path.join(data, "away");
    write(away, [start(id), RUNNING]); // a record of this very loop, which following the link would read
    const at = path.join(recordFolder(loops, id), name);
    mkdirSync(recordFolder(loops, id));
    symlinkSync(kind === "file" ? recordFile(away) : away, at, kind);
    return { data, loops, id, at, away };
  }

  it("cannot be read when its record is a link to a folder, with what it leads to as before", () => {
    const { data, loops, id, at } = linked("record.jsonl", "junction");
    const before = under(data);
    expect(readById(loops, id)).toEqual({ unreadable: { error: `${at} is a link` } });
    expect(under(data)).toEqual(before);
  });

  it("cannot be read when its record is a link that leads nowhere", () => {
    const { loops, id, at, away } = linked("record.jsonl", "junction");
    renameSync(away, `${away}-gone`);
    expect(readById(loops, id)).toEqual({ unreadable: { error: `${at} is a link` } });
  });

  it("cannot be read when its record is a link in other letters, as on Windows both names lead there", () => {
    const { loops, id, at } = linked("Record.jsonl", "junction");
    expect(readById(loops, id)).toEqual({ unreadable: { error: `${at} is a link` } });
  });

  it("cannot be read when its record is a link to a file, with that file as before", (ctx) => {
    let made: ReturnType<typeof linked>;
    try {
      made = linked("record.jsonl", "file");
    } catch {
      return ctx.skip("this machine cannot make a link to a file without more rights");
    }
    const { data, loops, id, at } = made;
    const before = under(data);
    expect(readById(loops, id)).toEqual({ unreadable: { error: `${at} is a link` } });
    expect(under(data)).toEqual(before);
  });

  it("is missing when its folder is not there, and is not made", () => {
    const { data, loops } = project();
    const before = under(data);
    expect(readById(loops, randomUUID())).toBe("missing");
    expect(under(data)).toEqual(before);
  });

  it.each<[string, (folder: string) => void]>([
    ["is empty", (folder) => mkdirSync(folder)],
    ["holds only the first row never put in place", (folder) => {
      mkdirSync(folder);
      writeFileSync(`${recordFile(folder)}.tmp`, "the prompt");
    }],
    ["holds a round", (folder) =>
      write(roundFolder(path.dirname(folder), path.basename(folder), randomUUID()), [{ row: "closed" }])],
  ])("is missing when its folder %s, which stays as it is", (_, make) => {
    const { data, loops } = project();
    const id = randomUUID();
    make(recordFolder(loops, id));
    const before = under(data);
    expect(readById(loops, id)).toBe("missing");
    expect(under(data)).toEqual(before);
  });
});

describe("a typed name matched to a loop", () => {
  // The answer, with nothing in the data folder changed or made.
  function found(data: string, loops: string, typed: string) {
    const before = under(data);
    const got = findLoop(loops, typed);
    expect(under(data)).toEqual(before);
    return got;
  }

  it("finds a loop of either kind by its id and by its -n name", () => {
    const { data, loops } = project();
    const until = loop(loops, { name: "nightly" });
    const timer = loop(loops, { name: "every hour", repeat: TIMER });
    loop(loops);
    for (const typed of [until, "nightly"]) expect(found(data, loops, typed)).toEqual({ id: until });
    for (const typed of [timer, "every hour"]) expect(found(data, loops, typed)).toEqual({ id: timer });
  });

  it("asks for an id when two loops have the name, naming both", () => {
    const { data, loops } = project();
    const [a, b] = [loop(loops, { name: "nightly" }), loop(loops, { name: "nightly", repeat: TIMER })];
    loop(loops, { name: "other" });
    const got = found(data, loops, "nightly");
    const line = (one: string, two: string) => `2 unfinished loops are named nightly; give one's id instead: ${one}, ${two}.`; // W73
    expect([{ refused: line(a, b) }, { refused: line(b, a) }]).toContainEqual(got);
    expect(found(data, loops, b)).toEqual({ id: b });
  });

  it("goes by an id before a name", () => {
    const { data, loops } = project();
    const id = loop(loops);
    loop(loops, { name: id });
    expect(found(data, loops, id)).toEqual({ id });
  });

  // Left for whoever takes the loop's lock to judge.
  it("finds by its id, never by its name, a loop that is finished, never ran, cannot be read or has no record", () => {
    const { data, loops } = project();
    const finished = loop(loops, { name: "nightly" }, PASSED);
    const starting = loop(loops, { name: "nightly" }, []);
    const [damaged, bare] = [randomUUID(), randomUUID()];
    write(recordFolder(loops, damaged), [start(finished, { name: "nightly" }), RUNNING]);
    mkdirSync(path.join(recordFolder(loops, bare), "rounds"), { recursive: true });
    for (const id of [finished, starting, damaged, bare]) expect(found(data, loops, id)).toEqual({ id });
    expect(found(data, loops, "nightly")).toEqual({ refused: NONE("nightly") });
    const left = loop(loops, { name: "nightly" });
    expect(found(data, loops, "nightly")).toEqual({ id: left });
  });

  it("finds nothing for a name that is none of this project's loops, whatever is at that place, and makes nothing", () => {
    const { data, loops } = project();
    const id = loop(loops, { name: "nightly" });
    const elsewhere = loop(path.join(data, "loops", "project2"));
    const link = randomUUID();
    symlinkSync(recordFolder(loops, id), path.join(loops, link), "junction");
    mkdirSync(path.join(loops, "locks", id), { recursive: true });
    write(path.join(loops, "locks"), [start("locks"), RUNNING]);
    write(path.join(loops, "l1"), [start("l1", { name: "named" }), RUNNING]);
    write(loops, [start("."), RUNNING]);
    const names = [
      "..", ".", "", "locks", "LOCKS", `locks/${id}`, `../project/${id}`, `./${id}`, `${id}/`, `${id}/rounds`, recordFolder(loops, id),
      `../project2/${elsewhere}`, elsewhere, "l1", "named", link, id.toUpperCase(), randomUUID(), "null", "new",
      id.slice(0, 8), "night", "Nightly", " nightly", "nightly ",
    ];
    for (const typed of names) expect(found(data, loops, typed), typed).toEqual({ refused: NONE(typed) });
  });

  it("finds nothing, and makes nothing, when the project has no folder of loops", () => {
    const { data } = project();
    expect(found(data, path.join(data, "loops", "other"), "nightly")).toEqual({ refused: NONE("nightly") });
  });
});

describe("the list of the project's loops", () => {
  const CHILD = path.resolve("tests/core/loopCommand-child.ts");
  const NO_LOOPS = "No unfinished loops in this folder."; // W27
  const HEADING = "Unfinished loops:"; // W28
  const NOT_READ = "its record could not be read";
  const NOTHING = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };

  // Everything a test started or took, stopped or let go after it, whether it passed or not.
  const children: ChildProcess[] = [];
  const locks: OsLock[] = [];
  const stop = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.kill("SIGKILL");
    await closed;
  };
  afterEach(async () => {
    fs.before = undefined;
    for (const lock of locks.splice(0)) lock.release();
    await Promise.all(children.splice(0).map(stop));
  });
  function hold(folder: string): void {
    const lock = makeAndTake(folder);
    if (lock === "busy") throw new Error("the lock is held");
    locks.push(lock);
  }
  const free = (folder: string) => {
    const got = take(folder);
    if (typeof got === "object") got.release();
    return typeof got === "object";
  };
  // The helper process that has this loop in use, once it has.
  async function user(loops: string, id: string): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, lockFolder(loops, id), "a running loop"], { stdio: "pipe" });
    children.push(child);
    let errors = "";
    child.stderr.on("data", (d) => (errors += d));
    const said = await new Promise<string>((resolve) => {
      child.stdout.once("data", (d) => resolve(`${d}`.trim()));
      child.on("close", () => resolve(`ended: ${errors}`));
    });
    expect(said).toBe("holds");
    return child;
  }

  // Sets when a loop's record last changed, in local time, and gives that as a row shows it. Rows come oldest first.
  function dated(loops: string, id: string, minute: number): string {
    const at = new Date(2026, 1, 3, 4, minute);
    utimesSync(recordFile(recordFolder(loops, id)), at, at);
    return `2026-02-03 04:${String(minute).padStart(2, "0")}`;
  }
  // Every file and folder of the loops with its bytes and its date, all but the locks'.
  const records = (loops: string) =>
    under(loops)
      .filter(([file]) => !path.relative(loops, file!).startsWith("locks"))
      .map(([file, text]) => [file, text, lstatSync(file!).mtimeMs]);

  const failed: Row = { row: "check ended", result: { code: 1 }, time: 0 };
  // The rows of an until-done loop's rounds, each one's check failed.
  const rounds = (count: number): Row[] =>
    Array.from({ length: count }, (_, i) => i + 1)
      .flatMap((n): Row[] => [{ row: "round", n, id: null, time: 0 }, { row: "check begun", time: 0 }, failed]);
  const begun = (id: string, n = 1): Row => ({ row: "round", n, id, time: 0 });
  const totals = (id: string, how: TotalsRow["how"]): Row => ({ row: "totals", id, used: NOTHING, how, wait: null, note: null, time: 0 });
  const max = (count: number): LoopLimits => ({ ...NO_LIMITS, rounds: count });
  const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
  const handed = (id: string): HandedRow => ({
    row: "handed", id, prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: null }, before: NOTHING,
    deadline: null, note: null, options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
  });

  it("has a row for each, the one changed longest ago first, with nothing in any record changed", () => {
    const { loops } = project();
    const [r1, r2] = [randomUUID(), randomUUID()];
    const stopped = loop(loops, { name: "nightly" }, [RUNNING, { row: "ended", how: "stopped", time: 0 }]);
    const cutOff = loop(loops, { limits: max(5) }, [RUNNING, ...rounds(1), { row: "round", n: 2, id: null, time: 0 }]);
    const out = loop(loops, { limits: max(5) }, [RUNNING, ...rounds(5), { row: "ended", how: "rounds", time: 0 }]);
    const range: StartRow["repeat"] = { every: { shortest: 300_000, longest: 3_600_000 }, typed: [] };
    const noResult = loop(loops, { name: "every hour", repeat: range, limits: max(3) }, [
      RUNNING, begun(r1), totals(r1, "finished"), begun(r2, 2), totals(r2, "noResult"), { row: "ended", how: "noResult", time: 0 },
    ]);
    const timer = loop(loops, { repeat: TIMER });
    const [a, b, c] = [dated(loops, timer, 1), dated(loops, noResult, 2), dated(loops, out, 3)];
    const [d, e] = [dated(loops, cutOff, 4), dated(loops, stopped, 5)];
    const before = records(loops);
    expect(listLoops(loops)).toEqual([
      HEADING,
      `  ${timer}  every 1m  round 1  cut off  ${a}`,
      `  ${noResult} (every hour)  every 5m-1h  round 2 of 3  a round gave no result  ${b}`,
      `  ${out}  until "npm test"  round 5 of 5  out of rounds  ${c}`,
      `  ${cutOff}  until "npm test"  round 2 of 5  cut off  ${d}`,
      `  ${stopped} (nightly)  until "npm test"  round 1  stopped  ${e}`,
    ]);
    expect(records(loops)).toEqual(before);
    for (const id of [stopped, cutOff, out, noResult, timer]) {
      expect(free(lockFolder(loops, id))).toBe(true);
      expect(readdirSync(lockFolder(loops, id))).toEqual(["use.lock"]); // and no note
    }
  });

  it("goes by the limits and the ending of the last resume", () => {
    const { loops } = project();
    const id = loop(loops, { limits: max(5) }, [
      RUNNING, ...rounds(5), { row: "ended", how: "rounds", time: 0 }, { row: "running again", limits: max(8), time: 0 },
    ]);
    const at = dated(loops, id, 1);
    expect(listLoops(loops)).toEqual([HEADING, `  ${id}  until "npm test"  round 6 of 8  cut off  ${at}`]);
  });

  it("says that there are none, and makes no folder", () => {
    const { data, loops } = project();
    const before = under(data);
    expect(listLoops(loops)).toEqual([NO_LOOPS]);
    expect(listLoops(path.join(data, "loops", "other"))).toEqual([NO_LOOPS]);
    expect(under(data)).toEqual(before);
  });

  it("says which process has a loop in use while its note names one that lives, and leaves the note", async () => {
    const { loops } = project();
    const id = loop(loops, { limits: max(5) }, [RUNNING, ...rounds(1), { row: "ended", how: "stopped", time: 0 }]);
    const other = loop(loops);
    const at = dated(loops, id, 1);
    const row = (how: string) => `  ${id}  until "npm test"  round 2 of 5  ${how}  ${at}`;
    const rest = `  ${other}  until "npm test"  round 1  cut off  ${dated(loops, other, 2)}`;
    const note = path.join(lockFolder(loops, id), "holder.json");

    const child = await user(loops, id);
    const live = readFileSync(note, "utf8");
    expect(listLoops(loops)).toEqual([HEADING, row(`in use by process ${child.pid} (a running loop)`), rest]);
    await stop(child);
    expect(listLoops(loops)).toEqual([HEADING, row("stopped"), rest]);

    hold(lockFolder(loops, id)); // with the note of the process that ended
    expect(listLoops(loops)).toEqual([HEADING, row("in use by another Tachikoma process"), rest]);
    expect(readFileSync(note, "utf8")).toBe(live);
    writeFileSync(note, "{");
    expect(listLoops(loops)).toEqual([HEADING, row("in use by another Tachikoma process"), rest]);
  });

  it("lists a loop in use that left no note, whatever its state, and tidies nothing of it", () => {
    const { loops } = project();
    const [starting, finished] = [loop(loops, {}, []), loop(loops, {}, PASSED)];
    const damaged = loop(loops);
    writeFileSync(recordFile(recordFolder(loops, damaged)), "not a row\n");
    const making = randomUUID();
    mkdirSync(recordFolder(loops, making));
    writeFileSync(`${recordFile(recordFolder(loops, making))}.tmp`, "the prompt");
    for (const id of [starting, finished, damaged, making]) hold(lockFolder(loops, id));
    const [a, b, c] = [dated(loops, starting, 1), dated(loops, finished, 2), dated(loops, damaged, 3)];
    const before = records(loops);
    expect(listLoops(loops)).toEqual([
      HEADING,
      `  ${starting}  until "npm test"  round 1  in use by another Tachikoma process  ${a}`,
      `  ${finished}  until "npm test"  round 2  in use by another Tachikoma process  ${b}`,
      `  ${damaged}  ${NOT_READ}  ${c}`,
    ]);
    expect(records(loops)).toEqual(before);
  });

  const round = randomUUID();
  it("looks into no round of a timer loop in use, and tries no round's lock", () => {
    const { loops } = project();
    const id = loop(loops, { repeat: TIMER }, [RUNNING, begun(round)]);
    write(roundFolder(loops, id, round), [handed(randomUUID())]); // damaged: it names another round
    mkdirSync(roundLockFolder(loops, id, round), { recursive: true });
    hold(lockFolder(loops, id));
    const at = dated(loops, id, 1);
    const before = records(loops);
    expect(listLoops(loops)).toEqual([HEADING, `  ${id}  every 1m  round 1  in use by another Tachikoma process  ${at}`]);
    expect(records(loops)).toEqual(before);
    expect(readdirSync(roundLockFolder(loops, id, round))).toEqual([]); // a lock tried leaves its file
  });

  it("has the ordinary row for a loop in use whose record is put in place just before it is read", () => {
    const { loops } = project();
    const id = loop(loops, {}, []);
    const at = dated(loops, id, 1);
    const [folder, file] = [recordFolder(loops, id), recordFile(recordFolder(loops, id))];
    renameSync(file, `${file}.tmp`);
    hold(lockFolder(loops, id));
    fs.before = (call, where) => {
      if (call === "readdirSync" && where === folder && !existsSync(file)) renameSync(`${file}.tmp`, file);
    };
    expect(listLoops(loops)).toEqual([HEADING, `  ${id}  until "npm test"  round 1  in use by another Tachikoma process  ${at}`]);
  });

  it("leaves out a loop in use whose record goes just after it was read", () => {
    const { loops } = project();
    const [id, other] = [loop(loops), loop(loops)];
    const at = dated(loops, other, 1);
    hold(lockFolder(loops, id));
    const folder = recordFolder(loops, id);
    fs.before = (call, where) => {
      if (call === "lstatSync" && where === recordFile(folder)) rmSync(folder, { recursive: true });
    };
    expect(listLoops(loops)).toEqual([HEADING, `  ${other}  until "npm test"  round 1  cut off  ${at}`]);
    expect(existsSync(folder)).toBe(false); // so its date was asked
  });

  it("lists first, without a date, a loop whose record's date cannot be read", () => {
    const { loops } = project();
    const [id, other] = [loop(loops), loop(loops)];
    const at = dated(loops, other, 1);
    fs.before = (call, where) => {
      if (call === "lstatSync" && where === recordFile(recordFolder(loops, id))) throw new Error("EIO: i/o error, lstat");
    };
    expect(listLoops(loops)).toEqual([HEADING, `  ${id}  ${NOT_READ}`, `  ${other}  until "npm test"  round 1  cut off  ${at}`]);
    expect(free(lockFolder(loops, id))).toBe(true);
  });

  it.each<[string, (folder: string, id: string) => void]>([
    ["never ran", (folder, id) => write(folder, [start(id)])],
    ["never had its record put in place", (folder) => {
      mkdirSync(folder);
      writeFileSync(`${recordFile(folder)}.tmp`, "the prompt");
    }],
    ["has an empty folder left", (folder) => mkdirSync(folder)],
    ["passed its check", (folder, id) => write(folder, [start(id), ...PASSED])],
    ["finished its rounds, a round counted still there", (folder, id) => {
      write(folder, [start(id, { repeat: TIMER, limits: max(1) }), RUNNING, begun(round), totals(round, "finished")]);
      write(path.join(folder, "rounds", round), [handed(round)]);
    }],
  ])("leaves out a loop that %s, and removes what is left of it", (_, make) => {
    const { loops } = project();
    const id = randomUUID();
    make(recordFolder(loops, id), id);
    expect(listLoops(loops)).toEqual([NO_LOOPS]);
    expect(readdirSync(loops)).toEqual(["locks"]);
    expect(free(lockFolder(loops, id))).toBe(true);
  });

  it("leaves out a folder with rounds and no record, which stays as it is", () => {
    const { loops } = project();
    write(roundFolder(loops, randomUUID(), round), [handed(round)]);
    const before = records(loops);
    expect(listLoops(loops)).toEqual([NO_LOOPS]);
    expect(records(loops)).toEqual(before);
  });

  it("leaves out a finished loop that cannot be removed, and lists the others", () => {
    const { loops } = project();
    const [finished, other] = [loop(loops, {}, PASSED), loop(loops)];
    hold(path.join(recordFolder(loops, finished), "open")); // an open file, which Windows does not remove
    const at = dated(loops, other, 1);
    expect(listLoops(loops)).toEqual([HEADING, `  ${other}  until "npm test"  round 1  cut off  ${at}`]);
  });

  // Each is given the loop's id and its folder, and leaves a loop whose record, or a round's, is not as Tachikoma leaves it.
  // But for that, those that say so would be removed as finished.
  const done = (id: string): Row[] => [start(id, { repeat: TIMER, limits: max(1) }), RUNNING, begun(round), totals(round, "finished")];
  it.each<[string, (folder: string, id: string) => void]>([
    ["has a damaged row", (folder, id) => {
      write(folder, [start(id)]);
      writeFileSync(recordFile(folder), `${readFileSync(recordFile(folder), "utf8")}not a row\n${JSON.stringify(RUNNING)}\n`);
    }],
    ["is finished and names another loop", (folder) => write(folder, [start(randomUUID()), ...PASSED])],
    ["is finished and is a link", (folder, id) => {
      const away = path.join(path.dirname(folder), "away");
      write(away, [start(id), ...PASSED]);
      utimesSync(away, new Date(2026, 0, 1), new Date(2026, 0, 1)); // so that its date and the link's are told apart
      mkdirSync(folder);
      symlinkSync(away, recordFile(folder), "junction");
    }],
    ["is a folder", (folder) => mkdirSync(recordFile(folder), { recursive: true })],
    ["is a finished timer loop's with a file among its rounds", (folder, id) => {
      write(folder, done(id));
      mkdirSync(path.join(folder, "rounds"));
      writeFileSync(path.join(folder, "rounds", "notes.txt"), "mine");
    }],
    ["is a timer loop's that never ran, with a round's folder", (folder, id) => {
      write(folder, [start(id, { repeat: TIMER })]);
      write(path.join(folder, "rounds", round), [handed(round)]);
    }],
    ["has all its rounds counted but one, which is damaged", (folder, id) => {
      const last = randomUUID();
      write(folder, [...done(id), begun(last, 2)]);
      write(path.join(folder, "rounds", last), [handed(randomUUID())]);
    }],
  ])("says that a record could not be read when it %s, and removes nothing", (_, make) => {
    const { loops } = project();
    const [id, other] = [randomUUID(), loop(loops)];
    make(recordFolder(loops, id), id);
    const file = recordFile(recordFolder(loops, id));
    const row = `  ${other}  until "npm test"  round 1  cut off  ${dated(loops, other, 1)}`;
    const before = records(loops);
    const lines = listLoops(loops);
    expect(lines).toHaveLength(3);
    expect(lines).toContain(`  ${id}  ${NOT_READ}  ${when(lstatSync(file).mtime.toISOString())}`); // a link's own date
    expect(lines).toContain(row);
    expect(records(loops)).toEqual(before);
    expect(free(lockFolder(loops, id))).toBe(true);
  });

  it("lists a stopped timer loop with a round not counted, running or not, and counts nothing", () => {
    const { loops } = project();
    const id = loop(loops, { repeat: TIMER, limits: max(3) }, [RUNNING, begun(round), { row: "ended", how: "stopped", time: 0 }]);
    write(roundFolder(loops, id, round), [handed(round), { row: "began", pid: 1, time: 0 }]);
    mkdirSync(roundLockFolder(loops, id, round), { recursive: true });
    const line = `  ${id}  every 1m  round 1 of 3  stopped  ${dated(loops, id, 1)}`;
    const before = records(loops);
    expect(listLoops(loops)).toEqual([HEADING, line]);
    expect(free(roundLockFolder(loops, id, round))).toBe(true);
    hold(roundLockFolder(loops, id, round));
    expect(listLoops(loops)).toEqual([HEADING, line]);
    expect(records(loops)).toEqual(before);
  });

  // `make` leaves a folder where a lock's file belongs, so that lock cannot be taken, though nobody holds it.
  it.each<[string, (loops: string, id: string) => string]>([
    ["its own lock", (loops, id) => lockFolder(loops, id)],
    ["a round's lock", (loops, id) => roundLockFolder(loops, id, round)],
  ])("says that a record could not be read when %s cannot be taken, and lists the others", (_, at) => {
    const { loops } = project();
    const id = loop(loops, { repeat: TIMER }, [RUNNING, begun(round)]);
    write(roundFolder(loops, id, round), [handed(round)]);
    const [other, never] = [loop(loops), loop(loops, {}, [])];
    mkdirSync(path.join(at(loops, id), "use.lock"), { recursive: true });
    const rows = [`  ${id}  ${NOT_READ}  ${dated(loops, id, 1)}`, `  ${other}  until "npm test"  round 1  cut off  ${dated(loops, other, 2)}`];
    const before = records(loops).filter(([file]) => !`${file}`.includes(never) && file !== loops);
    expect(listLoops(loops)).toEqual([HEADING, ...rows]);
    expect(records(loops)).toEqual(before); // but for the one that never ran, which goes
  });

  it("leaves out a folder with no record whose lock cannot be taken", () => {
    const { loops } = project();
    const id = randomUUID();
    mkdirSync(recordFolder(loops, id));
    mkdirSync(path.join(lockFolder(loops, id), "use.lock"), { recursive: true });
    expect(listLoops(loops)).toEqual([NO_LOOPS]);
    expect(loopIds(loops)).toEqual([id]);
  });

  it("leaves out a loop that went after the folders were listed", () => {
    const { loops } = project();
    const [gone, id] = [randomUUID(), loop(loops)];
    const at = dated(loops, id, 1);
    expect(listLoops(loops, [gone, id])).toEqual([HEADING, `  ${id}  until "npm test"  round 1  cut off  ${at}`]);
    expect(listLoops(loops, [gone])).toEqual([NO_LOOPS]);
    expect(existsSync(recordFolder(loops, gone))).toBe(false);
  });

  it("shows control codes in a name or a command escaped", () => {
    const { loops } = project();
    const id = loop(loops, { name: "a\u001b[2Jb", repeat: { until: "one\ntwo" } });
    const at = dated(loops, id, 1);
    expect(listLoops(loops)).toEqual([HEADING, `  ${id} (a\\u001b[2Jb)  until "one⏎two"  round 1  cut off  ${at}`]);
  });
});

describe("the arguments of tachi loop", () => {
  const USAGE =
    "Usage: tachi loop, tachi loop resume <name> [--max-rounds <n>] [--max-time <time>] [--max-requests <n>] [--max-cost <dollars>]"; // W29

  it("are the list's when there are none", () => {
    expect(loopArgs([])).toBe("list");
  });

  it("are a loop to carry on, its name as typed, whatever it is but a flag", () => {
    for (const typed of [randomUUID(), "nightly", "every hour", "resume", "constructor", "a=b", ""])
      expect(loopArgs(["resume", typed])).toEqual({ typed, limits: {} });
  });

  it("take each of the four limits, its value joined or apart, in any order, as its flag's parser gives it", () => {
    const limits = { rounds: 8, time: 5_400_000, requests: 40, cost: 2.5 * UNITS_PER_DOLLAR };
    expect(loopArgs(["resume", "x", "--max-rounds", "8", "--max-time=1h30m", "--max-requests", "40", "--max-cost=2.50"]))
      .toEqual({ typed: "x", limits });
    expect(loopArgs(["resume", "x", "--max-cost", "2.50", "--max-requests=40", "--max-time", "1h30m", "--max-rounds=8"]))
      .toEqual({ typed: "x", limits });
    expect(loopArgs(["resume", "x", "--max-requests=40"])).toEqual({ typed: "x", limits: { requests: 40 } });
  });

  it.each([
    [["list"]], [["nightly"]], [["Resume", "x"]], [["--help"]], [["--max-rounds=3"]], [[""]],
    [["resume"]], [["resume", "--max-rounds", "3"]], [["resume", "--max-rounds=3"]], [["resume", "--max-rounds=3", "x"]], [["resume", "-x"]],
    [["resume", "x", "y"]], [["resume", "x", ""]], [["resume", "x", "--max-rounds=3", "y"]], [["resume", "x", "constructor"]],
    [["resume", "x", "--max-rounds"]], [["resume", "x", "--max-time=1h", "--max-cost"]], [["resume", "x", "--max-rounds", "--max-time", "1h"]],
    [["resume", "x", "--max-rounds=3", "--max-rounds", "4"]], [["resume", "x", "--max-time=1h", "--max-time=1h"]],
    [["resume", "x", "--max-requests", "3", "--max-requests=4"]], [["resume", "x", "--max-cost", "3", "--max-cost", "4"]],
    [["resume", "x", "--json"]], [["resume", "x", "--every", "5m"]], [["resume", "x", "--MAX-ROUNDS=3"]], [["resume", "x", "-max-rounds=3"]],
    [["resume", "x", "max-rounds=3"]], [["resume", "x", "--max-round=3"]], [["resume", "x", "--"]],
    [["resume", "x", "--max-rounds=0", "y"]], [["resume", "x", "--max-rounds=0", "--max-rounds=3"]], // before the bad value
  ])("are refused with the usage line: %j", (args) => {
    expect(loopArgs(args)).toEqual({ refused: USAGE });
  });

  it.each([
    [["--max-rounds", "0"], '--max-rounds must be a whole number from 1 (got "0")'], // W14
    [["--max-rounds="], '--max-rounds must be a whole number from 1 (got "")'],
    [["--max-rounds", "-3"], '--max-rounds must be a whole number from 1 (got "-3")'],
    [["--max-rounds=3\n"], '--max-rounds must be a whole number from 1 (got "3\n")'],
    [["--max-rounds", "--max-time=1h"], '--max-rounds must be a whole number from 1 (got "--max-time=1h")'],
    [["--max-time", "30"], '--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "30")'],
    [["--max-time=1h=2"], '--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "1h=2")'],
    [["--max-requests=1.5"], '--max-requests must be a whole number from 1 (got "1.5")'],
    [["--max-cost", "$5"], '--max-cost must be a number of US dollars above 0, such as 2 or 0.50 (got "$5")'],
    [["--max-cost=0", "--max-rounds=0"], '--max-cost must be a number of US dollars above 0, such as 2 or 0.50 (got "0")'],
  ])("are refused with the flag's own line for a bad value: %j", (flags, refused) => {
    expect(loopArgs(["resume", "x", ...flags])).toEqual({ refused });
  });
});

// What `tachi loop` makes of the command a line ends in, copied from after its last ": " to the end of the line.
function copied(line: string): ReturnType<typeof loopArgs> {
  const [tachi, loop, ...args] = line.slice(line.lastIndexOf(": ") + 2).split(" ");
  expect([tachi, loop]).toEqual(["tachi", "loop"]);
  return loopArgs(args);
}

describe("the command a line ends in, copied to the end of the line,", () => {
  const LIMITS = ["rounds", "time", "requests", "cost"] as const;

  it("carries on the loop that did not finish, whatever limit ran out", () => {
    const id = randomUUID();
    for (const ranOut of [undefined, ...LIMITS]) expect(copied(notFinished(id, ranOut))).toEqual({ typed: id, limits: {} });
  });

  it("raises the limit that has nothing left above what was used", () => {
    const id = randomUUID();
    for (const limit of LIMITS) for (const [used, max] of [[3, 3], [90_000, 90_000], [2_030_000, 2_000_000]] as const) {
      const { used: shown, max: most, example } = limitFigures(limit, used, max);
      const got = copied(nothingLeft(id, limit, shown, most, example)) as { typed: string; limits: Partial<LoopLimits> };
      expect(got).toEqual({ typed: id, limits: { [limit]: expect.any(Number) as number } });
      expect(got.limits[limit]).toBeGreaterThan(used);
    }
  });
});

describe("the limits a loop is carried on with", () => {
  const MIN = 60_000;
  const CLOUD = ["openai:a", null, undefined];
  const failed: Row[] = [{ row: "check begun", time: 0 }, { row: "check ended", result: { code: 1 }, time: 0 }];
  const begin = (n: number): Row => ({ row: "round", n, id: null, time: 0 });
  // An until-done loop's rows after this many rounds, each one's check failed.
  const rounds = (count: number): Row[] => [RUNNING, ...Array.from({ length: count }, (_, i) => [begin(i + 1), ...failed]).flat()];
  // One request, charged this much.
  const request = (charge: number | "unknown"): Row[] => {
    const id = randomUUID();
    return [{ row: "sent", id, free: false, time: 0 }, { row: "settled", id, charges: [charge], time: 0 }];
  };
  const again = (limits: Partial<LoopLimits>): Row => ({ row: "running again", limits: { ...NO_LIMITS, ...limits }, time: 0 });

  // A loop with these limits and rows as its record reads, and what is said when it is carried on.
  function saved(limits: Partial<LoopLimits>, rows: Row[] = [RUNNING], more: Partial<StartRow> = {}) {
    const { loops } = project();
    const id = loop(loops, { limits: { ...NO_LIMITS, ...limits }, ...more }, rows);
    const state = readById(loops, id) as LoopState;
    expect(state.state).toBe("unfinished");
    const resume = (typed: Partial<LoopLimits> = {}, time = state.used.time, models: (string | null | undefined)[] = CLOUD) =>
      resumeLimits(state, typed, time, models);
    return { id, state, resume };
  }
  const left = (id: string, what: string, flag: string) => ({
    refused: `Loop ${id} has no ${what}; raise the limit to carry it on, such as: tachi loop resume ${id} ${flag}`, // W35
  });
  const on = (id: string, limits: Partial<LoopLimits>, round: number, words: string) => ({
    limits: { ...NO_LIMITS, ...limits }, round, line: `Carrying on loop ${id}: round ${words}.`, // W36
  });

  it("are the saved ones, with the round to run, and nothing of what was read is changed", () => {
    const some = { rounds: 5, time: 30 * MIN, requests: 10, cost: UNITS_PER_DOLLAR };
    const { id, state, resume } = saved(some, [...rounds(2), ...request(7), { row: "ended", how: "stopped", time: 0 }], { name: "nightly" });
    const before = structuredClone(state);
    expect(resume()).toEqual(on(id, some, 3, "3 of 5"));
    expect(resume({ rounds: 9 })).toEqual(on(id, { ...some, rounds: 9 }, 3, "3 of 9"));
    expect(state).toEqual(before);
    const timed = saved({ time: MIN }, [RUNNING], { repeat: TIMER });
    expect(timed.resume()).toEqual(on(timed.id, { time: MIN }, 1, "1"));
  });

  it("are the last resume's, not those the loop was started with", () => {
    const { id, resume } = saved({ rounds: 5, time: MIN }, [...rounds(5), again({ rounds: 8, requests: 9 }), begin(6), ...failed]);
    expect(resume()).toEqual(on(id, { rounds: 8, requests: 9 }, 7, "7 of 8"));
    expect(resume({ cost: 4 })).toEqual(on(id, { rounds: 8, requests: 9, cost: 4 }, 7, "7 of 8"));
  });

  it("let a loop cut short in its last round go on as they are", () => {
    const cuts: Row[][] = [
      [], [failed[0]!], [failed[0]!, { row: "check interrupted", how: "stopped", time: 0 }, { row: "ended", how: "stopped", time: 0 }],
    ];
    for (const cut of cuts) {
      const { id, resume } = saved({ rounds: 5 }, [...rounds(4), begin(5), ...cut]);
      expect(resume()).toEqual(on(id, { rounds: 5 }, 5, "5 of 5"));
    }
    const round = randomUUID();
    const used = { requests: 1, units: 0, unknown: 0, time: 0, counted: [] };
    const timer = saved({ rounds: 1 }, [
      RUNNING, { row: "round", n: 1, id: round, time: 0 }, { row: "totals", id: round, used, how: "noResult", wait: null, note: null, time: 0 },
    ], { repeat: TIMER });
    expect(timer.resume()).toEqual(on(timer.id, { rounds: 1 }, 1, "1 of 1"));
  });

  it("are refused when one is used up, with what was used, the limit and one that would do", () => {
    const r = saved({ rounds: 5 }, [...rounds(5), { row: "ended", how: "rounds", time: 0 }], { name: "nightly" });
    expect(r.resume()).toEqual(left(r.id, "rounds left (5 of 5)", "--max-rounds 10"));
    const q = saved({ requests: 2 }, [RUNNING, ...request(1), ...request(1)]);
    expect(q.resume()).toEqual(left(q.id, "requests left (2 of 2)", "--max-requests 4"));
    const c = saved({ cost: 5 * UNITS_PER_DOLLAR }, [RUNNING, ...request(5 * UNITS_PER_DOLLAR + 1)]);
    expect(c.resume()).toEqual(left(c.id, "money left ($5.00 of $5.00)", "--max-cost 10"));
    const t = saved({ time: 30 * MIN }, [RUNNING, { row: "time", time: 30 * MIN + 200 }]);
    expect(t.resume()).toEqual(left(t.id, "time left (30m of 30m)", "--max-time 1h"));
  });

  it("go by the time given, not by the record's", () => {
    const { id, resume } = saved({ time: 10 * MIN }, [RUNNING, { row: "time", time: MIN }]);
    expect(resume({}, 10 * MIN - 1)).toEqual(on(id, { time: 10 * MIN }, 1, "1"));
    expect(resume({}, 12 * MIN)).toEqual(left(id, "time left (12m of 10m)", "--max-time 22m"));
  });

  it("are refused when a typed one is at or below what is used, and not just above it", () => {
    const all = saved({ rounds: 9 }, [...rounds(3), ...request(3), ...request(4)]);
    const { id, resume } = all;
    for (const [typed, what, flag] of [
      [{ rounds: 3 }, "rounds left (3 of 3)", "--max-rounds 6"],
      [{ rounds: 2 }, "rounds left (3 of 2)", "--max-rounds 5"],
      [{ requests: 2 }, "requests left (2 of 2)", "--max-requests 4"],
      [{ requests: 1 }, "requests left (2 of 1)", "--max-requests 3"],
      [{ time: MIN }, "time left (1m of 1m)", "--max-time 2m"],
      [{ time: 30_000 }, "time left (1m of 30s)", "--max-time 1m30s"],
      [{ cost: 7 }, "money left ($0.00 of $0.00)", "--max-cost 0.01"],
    ] as const) expect(resume(typed, MIN)).toEqual(left(id, what, flag));
    expect(resume({ rounds: 4, requests: 3, time: MIN + 1, cost: 8 }, MIN)).toEqual(
      on(id, { rounds: 4, requests: 3, time: MIN + 1, cost: 8 }, 4, "4 of 4"),
    );
  });

  it("are accepted once the limit is raised as the refusal says, one after the other when more are used up", () => {
    const { id, resume } = saved({ rounds: 1, time: 90_000, requests: 1, cost: 40 }, [...rounds(1), ...request(50), { row: "time", time: 91_000 }]);
    let typed: Partial<LoopLimits> = {};
    const said: string[] = [];
    for (let answer = resume(); "refused" in answer && said.length < 5; answer = resume(typed)) {
      said.push(/has no (\w+)/.exec(answer.refused)![1]!);
      const args = copied(answer.refused) as { typed: string; limits: Partial<LoopLimits> };
      expect(args.typed).toBe(id);
      expect(Object.keys(args.limits)).toHaveLength(1);
      typed = { ...typed, ...args.limits };
    }
    expect(said).toEqual(["time", "money", "requests", "rounds"]);
    expect(resume(typed)).toEqual(on(id, { rounds: 2, time: 181_000, requests: 2, cost: UNITS_PER_DOLLAR / 100 }, 2, "2 of 2"));
  });

  it("are refused when a charge was not reported and neither time nor requests are limited", () => {
    const { id, resume } = saved({ cost: 100, rounds: 5 }, [...rounds(1), ...request("unknown")]);
    // W34
    const refused = `Loop ${id} has a request whose charge was not reported, so the cost limit cannot be counted on alone: add --max-time or --max-requests to carry it on.`;
    expect(resume()).toEqual({ refused });
    expect(resume({ rounds: 9, cost: 900 })).toEqual({ refused });
    expect(resume({}, 0, ["ollama:a"])).toEqual({ refused });
    expect(resume({ requests: 3 })).toEqual(on(id, { cost: 100, rounds: 5, requests: 3 }, 2, "2 of 5"));
    expect(resume({ time: MIN })).toEqual(on(id, { cost: 100, rounds: 5, time: MIN }, 2, "2 of 5"));
    expect(resume({ rounds: 1 })).toEqual(left(id, "rounds left (1 of 1)", "--max-rounds 2"));
    const alone = saved({ cost: 100 }, [RUNNING, ...request("unknown")]);
    expect(alone.resume({}, 0, ["ollama:a"])).toEqual({ refused: refused.replace(id, alone.id) });
  });

  it("are refused when there are none at all, and accepted with one typed", () => {
    const { id, resume } = saved({}, rounds(2));
    expect(resume()).toEqual({ refused: "A loop needs a limit: add --max-rounds, --max-time, --max-requests or --max-cost." }); // W9
    expect(resume({ rounds: 3 })).toEqual(on(id, { rounds: 3 }, 3, "3 of 3"));
  });

  it("are refused when the cost limit is the only one and a model runs on this computer", () => {
    const { id, resume } = saved({ cost: 100 });
    // W16
    const refused = "--max-cost alone is no limit for a loop: ollama:a runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.";
    for (const models of [["ollama:a"], ["openai:a", undefined, null, "ollama:a", "ollama:b"]]) {
      expect(resume({}, 0, models)).toEqual({ refused });
      for (const more of [{ rounds: 3 }, { time: MIN }, { requests: 4 }])
        expect(resume(more, 0, models)).toMatchObject({ limits: { ...NO_LIMITS, cost: 100, ...more } });
    }
    expect(resume()).toEqual(on(id, { cost: 100 }, 1, "1"));
  });
});

describe("what an until-done loop needs on disk", () => {
  const OTHER = "a1b2c3d4-0000-4000-8000-00000000abcd";
  const GONE = (id: string) => ({ refused: `Loop ${id} cannot be carried on: its saved session is gone.` }); // W37
  const DISCARDED = (id: string) => ({ refused: `Loop ${id} cannot be carried on: its copy was discarded.` }); // W32
  // W33
  const APPLIED = (id: string) => ({
    refused: `Loop ${id} cannot be carried on: a review began to apply its copy, so later edits to those files might never be shown. The copy stays for tachi review ${id}.`,
  });
  const link = (to: string, at: string) => symlinkSync(to, at, "junction");
  const cut = (at: string) => rmSync(at, { recursive: true });

  // A session's file as Tachikoma writes one, with one prompt.
  function conversation(file: string, id: string, project: string): void {
    const saved = new Transcript(file, path.join(path.dirname(file), id, "pictures"), { inherits: true });
    saved.write({ t: "start", v: 1, id, project, lead: "openai:a", version: "0.13.0", print: true, system: "Be brief.", tools: [] });
    saved.write({ t: "message", message: { role: "user", parts: [{ type: "text", text: "fix the tests" }] } });
    expect(saved.failed).toBeNull();
  }
  // An unfinished loop with all it needs: its record, its conversation and, in copy mode, its copy. Beside them a folder that
  // is not the loop's, for links to lead to, with a marker and what would pass for the loop's copy.
  function made(sandbox: LoopOptions["sandbox"] = "copy", root?: string) {
    const dir = realpathSync.native(tempDir("tachi-loopdisk-"));
    const project = root ?? path.join(dir, "project");
    if (!root) mkdirSync(project);
    const data = path.join(dir, "data");
    const loops = loopsDir(project, data);
    const id = loop(loops, { options: { ...OPTIONS, sandbox } });
    const sessions = sessionsDir(project, data);
    const file = path.join(sessions, `${id}.jsonl`);
    conversation(file, id, project);
    const copy = path.join(data, "copies", id);
    const manifest = { session: id, pid: 0, root: project, at: "2026-12-24T00:00:00.000Z", entries: {}, leftOut: [] };
    const aside = path.join(dir, "aside");
    for (const folder of sandbox === "copy" ? [copy, aside] : [aside]) {
      for (const part of ["base", "work"]) mkdirSync(path.join(folder, part), { recursive: true });
      writeFileSync(path.join(folder, "work", "a.txt"), "edited\n");
      writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    }
    writeFileSync(path.join(aside, "marker"), "not the loop's\n");
    return { dir, project, data, loops, id, sessions, file, copy, manifest, aside, at: (name: string) => path.join(copy, name) };
  }
  type Made = ReturnType<typeof made>;
  // The answer, with everything in the test's folder as before.
  function asked(m: Made, loops = m.loops) {
    const state = readById(loops, m.id) as LoopState;
    expect(state.state).toBe("unfinished");
    const before = under(m.dir);
    const answer = diskRefusal(loops, state);
    expect(under(m.dir)).toEqual(before);
    return answer;
  }
  // The folder moved away and a link in its place, which leads nowhere until `back` puts the folder where it leads.
  function linkedAway(m: Made, folder: string): { back: () => void } {
    const [away, elsewhere] = [path.join(m.dir, "away"), path.join(m.dir, "elsewhere")];
    renameSync(folder, elsewhere);
    link(away, folder);
    return { back: () => renameSync(elsewhere, away) };
  }
  // The first line of the loop's session's file, changed.
  function first(m: Made, over: object): void {
    const [line, ...rest] = readFileSync(m.file, "utf8").split("\n");
    writeFileSync(m.file, [JSON.stringify({ ...JSON.parse(line!), ...over }), ...rest].join("\n"));
  }
  afterEach(() => {
    fs.before = undefined;
  });

  it.each(["copy", "live", "off"] as const)("is all there for a loop with the sandbox set to %s", (sandbox) => {
    const m = made(sandbox);
    expect(existsSync(m.copy)).toBe(sandbox === "copy");
    expect(asked(m)).toBeUndefined();
  });

  it("is all there through a data folder, or a folder of Tachikoma's own in it, that is a link", () => {
    for (const folder of [(m: Made) => path.join(m.data, "sessions"), (m: Made) => m.sessions, (m: Made) => path.join(m.data, "copies")]) {
      const m = made();
      linkedAway(m, folder(m)).back();
      expect(asked(m)).toBeUndefined();
    }
    const m = made();
    const data = path.join(m.dir, "data link");
    link(m.data, data);
    expect(asked(m, loopsDir(m.project, data))).toBeUndefined();
  });

  it("is all there when the conversation names the project folder by another route, and when a later line of it is damaged", () => {
    const m = made();
    const route = path.join(m.dir, "route");
    link(m.project, route);
    first(m, { project: route });
    writeFileSync(m.file, `${readFileSync(m.file, "utf8")}not a line\n{"t":"mess`);
    expect(asked(m)).toBeUndefined();
  });

  describe.each(["copy", "off"] as const)("the conversation, with the sandbox set to %s", (sandbox) => {
    it.each<[string, (m: Made) => void]>([
      ["there is no folder of sessions", (m) => cut(path.join(m.data, "sessions"))],
      ["the project has none", (m) => cut(m.sessions)],
      ["its file is not there", (m) => rmSync(m.file)],
      ["its file has another session's name", (m) => renameSync(m.file, path.join(m.sessions, `${OTHER}.jsonl`))],
      ["a folder is in its file's place", (m) => {
        rmSync(m.file);
        mkdirSync(m.file);
      }],
      ["its file is a link to a folder", (m) => {
        rmSync(m.file);
        link(m.aside, m.file);
      }],
      ["its file is a link that leads nowhere", (m) => {
        rmSync(m.file);
        link(path.join(m.dir, "nowhere"), m.file);
      }],
      ["its file is empty", (m) => writeFileSync(m.file, "")],
      ["its first line is damaged", (m) => writeFileSync(m.file, readFileSync(m.file, "utf8").slice(1))],
      ["its first line is missing", (m) => writeFileSync(m.file, readFileSync(m.file, "utf8").split("\n").slice(1).join("\n"))],
      ["its file is another session's, copied under the loop's id", (m) => {
        rmSync(m.file);
        conversation(m.file, OTHER, m.project);
      }],
      ["its first line names the loop in other letters", (m) => first(m, { id: m.id.toUpperCase() })],
      ["its first line names another project folder", (m) => first(m, { project: m.aside })],
      ["its first line names a project folder that is not there", (m) => first(m, { project: path.join(m.dir, "nowhere") })],
    ])("is gone when %s", (_, change) => {
      const m = made(sandbox);
      change(m);
      expect(asked(m)).toEqual(GONE(m.id));
    });
  });

  it("is a conversation that is gone when its file is a link to a file", (ctx) => {
    const m = made();
    renameSync(m.file, path.join(m.aside, "session.jsonl"));
    try {
      symlinkSync(path.join(m.aside, "session.jsonl"), m.file, "file");
    } catch {
      return ctx.skip("this machine cannot make a link to a file without more rights");
    }
    expect(asked(m)).toEqual(GONE(m.id));
  });

  // Such a path leads to whatever folder Tachikoma runs in, so it says nothing of whose conversation this is.
  it.each(["", "."])("is a conversation that is gone when its project folder is %j, though Tachikoma runs in that project", (project) => {
    const m = made("off", process.cwd());
    expect(asked(m)).toBeUndefined();
    first(m, { project });
    expect(asked(m)).toEqual(GONE(m.id));
  });

  // What copyOfLoop (tests/sandbox/copies.test.ts) says "none" or "notThisLoops" of.
  const says = (m: Made, over: object) => writeFileSync(m.at("manifest.json"), JSON.stringify({ ...m.manifest, ...over }));
  const inPlaceOf = (name: string, put: (m: Made, at: string) => void) => (m: Made) => {
    cut(m.at(name));
    put(m, m.at(name));
  };
  it.each<[string, (m: Made) => void]>([
    ["there is no folder of copies", (m) => cut(path.join(m.data, "copies"))],
    ["there is no copy of its name", (m) => cut(m.copy)],
    ["its copy has no manifest", (m) => rmSync(m.at("manifest.json"))],
    ["its copy's manifest names another session", (m) => says(m, { session: OTHER })],
    ["its copy's manifest names another project folder", (m) => says(m, { root: m.aside })],
    ["its copy's manifest names no full path", (m) => says(m, { root: "." })],
    ["its copy's manifest lacks what the review needs", (m) => says(m, { entries: null })],
    ["its copy's manifest is damaged", (m) => writeFileSync(m.at("manifest.json"), '{"session":')],
    ["its copy's manifest is a link", inPlaceOf("manifest.json", (m, at) => link(m.aside, at))],
    ["its copy's manifest is a folder", inPlaceOf("manifest.json", (_, at) => mkdirSync(at))],
    ["its copy's work folder is a link", inPlaceOf("work", (m, at) => link(path.join(m.aside, "work"), at))],
    ["its copy's work folder is a link that leads nowhere", inPlaceOf("work", (m, at) => link(path.join(m.dir, "nowhere"), at))],
    ["its copy's work folder is a file", inPlaceOf("work", (_, at) => writeFileSync(at, "a file"))],
    ["its copy has no work folder", (m) => cut(m.at("work"))],
    ["its copy's work folder has other letters", (m) => renameSync(m.at("work"), m.at("Work"))],
    ["its copy is a link", inPlaceOf(".", (m) => link(m.aside, m.copy))],
    ["its copy is a link that leads nowhere", inPlaceOf(".", (m) => link(path.join(m.dir, "nowhere"), m.copy))],
    ["its copy is a file", inPlaceOf(".", (m) => writeFileSync(m.copy, "a file"))],
  ])("is a copy that was discarded when %s", (_, change) => {
    const m = made();
    change(m);
    expect(asked(m)).toEqual(DISCARDED(m.id));
  });

  it.each<[string, (m: Made) => void]>([
    ["has one row", (m) => writeFileSync(m.at("applied.jsonl"), '{"path":"a.txt","state":"pending","before":"1","after":"2"}\n')],
    ["is empty", (m) => writeFileSync(m.at("applied.jsonl"), "")],
    ["is torn", (m) => writeFileSync(m.at("applied.jsonl"), '{"path":"a.t')],
    ["is a link that leads nowhere", (m) => link(path.join(m.dir, "nowhere"), m.at("applied.jsonl"))],
    ["has other letters", (m) => writeFileSync(m.at("Applied.jsonl"), "")],
  ])("is a copy that a review began to apply when the file of what was applied %s", (_, change) => {
    const m = made();
    change(m);
    expect(asked(m)).toEqual(APPLIED(m.id));
  });

  it("is looked at in order: the conversation, the copy, then a begun review", () => {
    const m = made();
    writeFileSync(m.at("applied.jsonl"), "");
    says(m, { session: OTHER });
    const text = readFileSync(m.file, "utf8");
    rmSync(m.file);
    expect(asked(m)).toEqual(GONE(m.id));
    writeFileSync(m.file, text);
    expect(asked(m)).toEqual(DISCARDED(m.id));
    says(m, {});
    expect(asked(m)).toEqual(APPLIED(m.id));
  });

  it.each(["live", "off"] as const)("is the conversation alone with the sandbox set to %s, whatever is among the copies", (sandbox) => {
    const m = made(sandbox);
    mkdirSync(m.copy, { recursive: true });
    writeFileSync(m.at("applied.jsonl"), "");
    expect(asked(m)).toBeUndefined();
    linkedAway(m, path.join(m.data, "copies"));
    expect(asked(m)).toBeUndefined();
  });

  // The system's own line, which names the folder that could not be listed.
  const outOfReach = (folder: string) => ({ refused: `ENOENT: no such file or directory, scandir '${folder}'` });

  it.each<[string, (m: Made) => string]>([
    ["the folder of sessions", (m) => path.join(m.data, "sessions")],
    ["the project's folder of sessions", (m) => m.sessions],
  ])("is not said to be gone while %s is a link whose place is away: the system's line is given", (_, folder) => {
    for (const sandbox of ["copy", "off"] as const) {
      const m = made(sandbox);
      const { back } = linkedAway(m, folder(m));
      expect(asked(m)).toEqual(outOfReach(folder(m)));
      back();
      expect(asked(m)).toBeUndefined();
    }
  });

  it("is not said to be discarded while the folder of copies is a link whose place is away: the system's line is given", () => {
    const m = made();
    const { back } = linkedAway(m, path.join(m.data, "copies"));
    expect(asked(m)).toEqual(outOfReach(path.join(m.data, "copies")));
    back();
    expect(asked(m)).toBeUndefined();
  });

  // `nth`: which look at that path fails, or every one.
  it.each<[string, "readdirSync" | "readFileSync", (m: Made) => string, number?]>([
    ["the folder of sessions cannot be listed", "readdirSync", (m) => m.sessions],
    ["the conversation cannot be read", "readFileSync", (m) => m.file],
    ["the copy's folder cannot be listed", "readdirSync", (m) => m.copy],
    ["the copy's manifest cannot be read", "readFileSync", (m) => m.at("manifest.json")],
    ["the copy's folder can no longer be listed for a begun review", "readdirSync", (m) => m.copy, 2],
  ])("gives the system's line when %s", (_, call, where, nth) => {
    const m = made();
    const state = readById(m.loops, m.id) as LoopState;
    let looks = 0;
    fs.before = (now, at) => {
      if (now !== call || at !== where(m) || (++looks !== nth && nth)) return;
      throw Object.assign(new Error("EPERM: made-up refusal"), { code: "EPERM" });
    };
    expect(diskRefusal(m.loops, state)).toEqual({ refused: "EPERM: made-up refusal" });
    fs.before = undefined;
    expect(asked(m)).toBeUndefined();
  });

  it("gives the system's line for a conversation that can be read, but is too large to be read as text", () => {
    const m = made();
    const refused = "Cannot create a string longer than 0x1fffffe8 characters"; // Node's
    fs.before = (call, at, how) => {
      if (call === "readFileSync" && at === m.file && how === "utf8") throw Object.assign(new Error(refused), { code: "ERR_STRING_TOO_LONG" });
    };
    expect(diskRefusal(m.loops, readById(m.loops, m.id) as LoopState)).toEqual({ refused });
  });
});

describe("what the merge repair's answer means for a loop to be carried on", () => {
  const LOCK = "C:/data/writers/lp1/t1.lock";
  const SAID = ["A merge of t2's changes into C:/copy/work was cut short and has been undone.", "a second line of the repair's"];
  const OUTSTANDING =
    "Loop lp1 cannot be carried on yet: a subagent's merge into its copy was cut short and has not been undone. Try again.";
  const UNCHECKED = (why: string) =>
    `Loop lp1 cannot be carried on yet: it could not be checked whether a subagent's merge into its copy was cut short (${why}). Try again.`;

  it("lets it go on when its copy is clear, whatever the repair did or said for that", () => {
    for (const lines of [[], SAID]) expect(repairRefusal("lp1", { lines, loop: { kind: "clear" } })).toBeUndefined();
  });

  it("refuses it while a merge into its copy is not undone, after the repair's own lines", () => {
    expect(repairRefusal("lp1", { lines: SAID, loop: { kind: "outstanding" } })).toEqual([...SAID, OUTSTANDING]);
    expect(repairRefusal("lp1", { lines: [], loop: { kind: "outstanding" } })).toEqual([OUTSTANDING]);
  });

  it("refuses it when that could not be checked, with the error as it is, after the repair's own lines", () => {
    const error = "EACCES: permission denied, scandir 'C:/data/writers/lp1'";
    expect(repairRefusal("lp1", { lines: [], loop: { kind: "unknown", error } })).toEqual([UNCHECKED(error)]);
    expect(repairRefusal("lp1", { lines: SAID, loop: { kind: "unknown", error } })).toEqual([...SAID, UNCHECKED(error)]);
  });

  it("says that a lock is in use only when the repair says so, never because the error is a lock file's path", () => {
    expect(repairRefusal("lp1", { lines: [], loop: { kind: "unknown", error: LOCK } })).toEqual([UNCHECKED(LOCK)]);
    const why = `its lock ${LOCK} is in use, by another Tachikoma or by a program that was given the same process number; it is free once that program ends`;
    expect(repairRefusal("lp1", { lines: [], loop: { kind: "unknown", error: LOCK, held: true } })).toEqual([UNCHECKED(why)]);
    expect(repairRefusal("lp1", { lines: SAID, loop: { kind: "unknown", error: LOCK, held: true } })).toEqual([...SAID, UNCHECKED(why)]);
  });

  // Piece 23: with what the repair itself finds on disk, the parts above being written by hand.
  it("refuses it when a merge log cannot be read, and when the writers' folders cannot be listed", async () => {
    const data = tempDir("tachi-loopcommand-");
    const refusal = async () =>
      repairRefusal("lp1", (await recoverWriters({ data, run: async () => "missing", owns: "lp1" })) as Required<Repaired>);
    expect(await refusal()).toBeUndefined(); // no writer was ever there
    const [writers, mine] = [path.join(data, "writers"), path.join(data, "writers", "lp1")];
    const log = path.join(mine, "t1", "merge-1.jsonl");
    mkdirSync(path.dirname(log), { recursive: true });
    const record = { id: "t1", description: "helps", pid: process.pid, to: path.join(data, "copies", "lp1", "work"), copy: "lp1" };
    writeFileSync(path.join(mine, "t1", "record.json"), JSON.stringify(record));
    writeFileSync(log, "not a row\n{}\n");
    const unread = `${log} has a line that is not a merge log row`;
    expect(await refusal()).toEqual([unread, UNCHECKED(unread)]);
    for (const folder of [mine, writers]) {
      rmSync(folder, { recursive: true });
      writeFileSync(folder, "a file");
      expect(await refusal()).toEqual([UNCHECKED(`ENOTDIR: not a directory, scandir '${folder}'`)]);
    }
  });
});

describe("a loop taken over to be carried on", () => {
  const CHILD = path.resolve("tests/core/loopCommand-child.ts");
  const NOTHING = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };
  const ONE = { ...NO_LIMITS, rounds: 1 };
  const round = randomUUID();
  const begun = (id: string): Row => ({ row: "round", n: 1, id, time: 0 });
  const totals = (id: string, how: TotalsRow["how"], used: Partial<TotalsRow["used"]> = {}): Row =>
    ({ row: "totals", id, used: { ...NOTHING, ...used }, how, wait: null, note: null, time: used.time ?? 0 });
  const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = OPTIONS;
  const handed = (id: string): HandedRow => ({
    row: "handed", id, prompt: "look", range: null, rounds: true, limits: { time: null, requests: null, cost: null }, before: NOTHING,
    deadline: null, note: null, options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
  });
  const OFF: LoopOptions = { ...OPTIONS, sandbox: "off" };
  const [W31, W35, W36, W37, W79] = [
    (id: string, who: string) => `Loop ${id} is in use by ${who}.`,
    (id: string, what: string, flag: string) =>
      `Loop ${id} has no ${what}; raise the limit to carry it on, such as: tachi loop resume ${id} ${flag}`,
    (id: string, words: string) => `Carrying on loop ${id}: round ${words}.`,
    (id: string) => `Loop ${id} cannot be carried on: its saved session is gone.`,
    (id: string, why: string) => `Loop ${id} cannot go on: its record could not be read (${why}). Its record was kept.`,
  ];

  // An owner keeps its lock, and its finalizer in the exit handler, until the process ends. Here `exits` ends what a test took
  // over, running the finalizers first, as an exit does.
  const children: ChildProcess[] = [];
  let before: unknown[] = [];
  beforeEach(() => void (before = process.listeners("exit")));
  function exits(): void {
    for (const end of process.listeners("exit")) if (!before.includes(end)) (end as (code: number) => void)(1);
    for (const one of lock.taken.splice(0)) one.release();
  }
  afterEach(async () => {
    fs.before = undefined;
    lock.before = undefined;
    exits();
    for (const child of children.splice(0)) {
      const closed = once(child, "close");
      if (child.kill("SIGKILL")) await closed;
    }
  });
  const inUse = (loops: string, id: string) => makeAndTake(lockFolder(loops, id)) === "busy";

  // A loop of a project that is there, in its own folder of loops, with its conversation when it is an until-done one.
  function made(more: Partial<StartRow> = {}, rows: Row[] = [RUNNING]) {
    const dir = realpathSync.native(tempDir("tachi-looptaken-"));
    const [root, data] = [path.join(dir, "project"), path.join(dir, "data")];
    mkdirSync(root);
    const loops = loopsDir(root, data);
    const id = loop(loops, { options: OFF, limits: { ...NO_LIMITS, rounds: 5 }, ...more }, rows);
    const file = path.join(sessionsDir(root, data), `${id}.jsonl`);
    if (!("every" in (more.repeat ?? {}))) {
      const saved = new Transcript(file, path.join(path.dirname(file), id, "pictures"), { inherits: true });
      saved.write({ t: "start", v: 1, id, project: root, lead: "openai:a", version: "0.13.0", print: true, system: "Be brief.", tools: [] });
    }
    return { dir, data, loops, id, folder: recordFolder(loops, id), file };
  }
  type Count = Parameters<typeof takeOver>[2]["count"];
  const clockAt = (time: number): LoopClock => ({ time: () => time, read: () => {}, deadline: null });
  // What the launch hands in. The count, which a test that needs one gives, and the models are only for a timer loop.
  const launch = (more: Partial<Parameters<typeof takeOver>[2]> = {}) => ({
    owner: { time: () => 0, stop: () => {}, say: () => {} },
    count: vi.fn<Count>(async () => ({ clock: clockAt(0) })),
    models: vi.fn(() => ["openai:a"]),
    ...more,
  });
  const over = (loops: string, typed: string, limits: Partial<LoopLimits> = {}, more?: Parameters<typeof launch>[0]) =>
    takeOver(loops, { typed, limits }, launch(more));
  const taken = async (...args: Parameters<typeof over>) => {
    const got = await over(...args);
    if ("refused" in got) throw new Error(`refused: ${got.refused.join()}`);
    return got;
  };
  // Every file and folder but those of the locks, with its text and its date, but for the date of the folder those are made in.
  const all = (dir: string) =>
    under(dir)
      .filter(([file]) => !file!.split(path.sep).includes("locks"))
      .map(([file, text]) => [file, text, path.basename(path.dirname(file!)) === "loops" ? 0 : lstatSync(file!).mtimeMs]);
  // Takes it over, which is refused with these lines and changes nothing, nor does the end of the process; `code`: the exit code.
  async function refused(m: { dir: string; loops: string }, typed: string, lines: string[], more: Parameters<typeof launch>[0] = {}, code = 1) {
    const was = all(m.dir);
    expect(await over(m.loops, typed, {}, more)).toEqual({ refused: lines, code });
    exits();
    expect(all(m.dir)).toEqual(was);
  }
  // Refused, its lock is still held until the process ends.
  async function staysHeld(loops: string, id: string) {
    expect(await over(loops, id)).toHaveProperty("refused");
    expect(inUse(loops, id)).toBe(true);
    exits();
  }

  it("has its lock held, its limits, its round and the line to say, and nothing written before it runs again", async () => {
    const m = made({ name: "nightly" }, [RUNNING, { row: "time", time: 4000 }]);
    const was = all(m.dir);
    const now = { time: 4000 };
    const l = launch({ owner: { time: () => now.time, stop: () => {}, say: () => {} } });
    const got = await takeOver(m.loops, { typed: "nightly", limits: { requests: 3 } }, l);
    const limits = { ...NO_LIMITS, rounds: 5, requests: 3 };
    expect(got).toEqual({ owner: expect.anything(), loop: readLoop(m.folder), clock: undefined, limits, round: 1, line: W36(m.id, "1 of 5") });
    expect(all(m.dir)).toEqual(was);
    expect(l.count).not.toHaveBeenCalled();
    expect(l.models).not.toHaveBeenCalled();
    expect(inUse(m.loops, m.id)).toBe(true);
    expect(await over(m.loops, m.id)).toEqual({ refused: [W31(m.id, `process ${process.pid} (a running loop)`)], code: 1 });
    now.time = 9000; // the launch fills the owner's calls in later
    if ("owner" in got) got.owner.runningAgain(got.limits);
    expect(readLoop(m.folder)).toMatchObject({ limits, used: { time: 9000 } });
  });

  it("is refused while another process has it, whose number is said, by its id or its name", async () => {
    const m = made({ name: "nightly" });
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, lockFolder(m.loops, m.id), "a running loop"], { stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    expect(`${(await once(child.stdout!, "data"))[0]}`.trim()).toBe("holds");
    for (const typed of [m.id, "nightly"]) await refused(m, typed, [W31(m.id, `process ${child.pid} (a running loop)`)]);
    const other = loop(m.loops);
    makeAndTake(lockFolder(m.loops, other)); // held, with no note
    expect(await over(m.loops, other)).toEqual({ refused: [W31(other, "another Tachikoma process")], code: 1 });
  });

  it("is refused when no loop has the name, or more than one, and no lock is made for it", async () => {
    const m = made({ name: "nightly" });
    const other = loop(m.loops, { name: "nightly" });
    await refused(m, "weekly", [NONE("weekly")]);
    const got = await over(m.loops, "nightly");
    expect(got).toEqual({ refused: [expect.stringMatching(/^2 unfinished loops are named nightly; give one's id instead: /)], code: 1 });
    expect(readdirSync(m.loops).sort()).toEqual([m.id, other].sort());
  });

  // Each leaves in the loop's folder a record that cannot be gone on with, and gives why.
  it.each<[string, (folder: string, id: string) => string]>([
    ["has a torn first row", (folder, id) => {
      writeFileSync(recordFile(folder), JSON.stringify(start(id)).slice(0, 40));
      return `${recordFile(folder)} has no first row saying what was started`;
    }],
    ["has a damaged row before a whole last one", (folder, id) => {
      write(folder, [start(id), { row: "no such row" } as unknown as Row, RUNNING]);
      return `${recordFile(folder)}, line 2: not a row of this record`;
    }],
    ["is finished and names another loop", (folder) => {
      write(folder, [start(randomUUID()), ...PASSED]);
      return "its first row names another loop";
    }],
    ["is a link", (folder, id) => {
      const away = path.join(path.dirname(folder), "away");
      write(away, [start(id), ...PASSED]);
      rmSync(recordFile(folder));
      symlinkSync(away, recordFile(folder), "junction");
      return `${recordFile(folder)} is a link`;
    }],
    ["is a finished timer loop's with a file among its rounds", (folder, id) => {
      write(folder, [start(id, { repeat: TIMER, limits: ONE }), RUNNING, begun(round), totals(round, "finished")]);
      mkdirSync(path.join(folder, "rounds"));
      writeFileSync(path.join(folder, "rounds", "notes.txt"), "mine");
      return `${path.join(folder, "rounds", "notes.txt")} is not a folder`;
    }],
  ])("is refused, and kept, when its record %s", async (_, damage) => {
    const m = made();
    const why = damage(m.folder, m.id);
    const count = vi.fn<Count>();
    await refused(m, m.id, [W79(m.id, why)], { count });
    expect(count).not.toHaveBeenCalled();
    await staysHeld(m.loops, m.id);
  });

  it.each<[string, (folder: string, id: string) => void]>([
    ["passed its check", (folder, id) => write(folder, [start(id), ...PASSED])],
    ["never ran", (folder, id) => write(folder, [start(id)])],
    ["never had its record put in place", (folder) => renameSync(recordFile(folder), `${recordFile(folder)}.tmp`)],
    ["has an empty folder left", (folder) => rmSync(recordFile(folder))],
    ["finished its rounds, one counted still there", (folder, id) => {
      write(folder, [start(id, { repeat: TIMER, limits: ONE }), RUNNING, begun(round), totals(round, "finished")]);
      write(path.join(folder, "rounds", round), [handed(round)]);
    }],
  ])("is no unfinished loop when it %s, and what is left of it is removed", async (_, change) => {
    const m = made();
    change(m.folder, m.id);
    const count = vi.fn<Count>();
    expect(await over(m.loops, m.id, {}, { count })).toEqual({ refused: [NONE(m.id)], code: 1 });
    expect(count).not.toHaveBeenCalled();
    expect(readdirSync(m.loops)).toEqual(["locks"]);
  });

  it("is no unfinished loop when it is finished and cannot be removed", async () => {
    const m = made({}, PASSED);
    makeAndTake(path.join(m.folder, "open")); // an open file, which Windows does not remove
    expect(await over(m.loops, m.id)).toEqual({ refused: [NONE(m.id)], code: 1 });
  });

  it("is no unfinished loop when its record goes between the match and the lock", async () => {
    for (const gone of ["folder", "record"] as const) {
      const m = made({ name: "nightly" });
      lock.before = () => rmSync(gone === "folder" ? m.folder : recordFile(m.folder), { recursive: true });
      expect(await over(m.loops, "nightly")).toEqual({ refused: [NONE("nightly")], code: 1 });
      expect(readdirSync(m.loops)).toEqual(["locks"]);
    }
  });

  it("is no unfinished loop when its folder is a link by the time its lock is held, and what that leads to is not touched", async () => {
    const m = made();
    const away = path.join(m.dir, "away");
    lock.before = () => {
      renameSync(m.folder, away);
      symlinkSync(away, m.folder, "junction");
    };
    const was = readFileSync(recordFile(m.folder), "utf8");
    expect(await over(m.loops, m.id)).toEqual({ refused: [NONE(m.id)], code: 1 });
    expect(under(away)).toEqual([[recordFile(away), was]]);
  });

  // What a clean-up cut short leaves.
  it("is no unfinished loop when its folder holds a round and no record, which stays as it is", async () => {
    const m = made({ repeat: TIMER });
    write(roundFolder(m.loops, m.id, round), [handed(round)]);
    rmSync(recordFile(m.folder));
    const count = vi.fn<Count>();
    await refused(m, m.id, [NONE(m.id)], { count });
    expect(count).not.toHaveBeenCalled();
  });

  it("is refused for what is not on disk before its limits are looked at, and goes on once both are mended", async () => {
    const m = made({ limits: ONE }, [
      RUNNING, { row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 }, { row: "check ended", result: { code: 1 }, time: 0 },
      { row: "ended", how: "rounds", time: 0 },
    ]);
    renameSync(m.file, `${m.file}.away`);
    await refused(m, m.id, [W37(m.id)]);
    await staysHeld(m.loops, m.id);
    renameSync(`${m.file}.away`, m.file);
    await refused(m, m.id, [W35(m.id, "rounds left (1 of 1)", "--max-rounds 2")]);
    await staysHeld(m.loops, m.id);
    expect(await taken(m.loops, m.id, { rounds: 2 })).toMatchObject({ limits: { rounds: 2 }, round: 2, line: W36(m.id, "2 of 2") });
  });

  it("goes by its saved models when it is an until-done one, and by those of now when it is a timer loop", async () => {
    const LOCAL = "--max-cost alone is no limit for a loop: ollama:a runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit."; // W16
    const cost = { ...NO_LIMITS, cost: 100 };
    for (const one of ["lead", "fallback", "worker", "judge"]) {
      const until = made({ limits: cost, options: { ...OFF, [one]: "ollama:a" } });
      await refused(until, until.id, [LOCAL]);
    }
    const timer = made({ limits: cost, repeat: TIMER, options: { ...OFF, lead: "ollama:b" } });
    const models = vi.fn(() => [undefined, "ollama:a"]);
    await refused(timer, timer.id, [LOCAL], { models });
    expect(models.mock.calls).toEqual([[(readLoop(timer.folder) as LoopState).start]]);
    await taken(timer.loops, timer.id); // on the models of now, whatever was saved
  });

  // What an owner told of a failed write can leave all the same.
  it("goes by the limits and the time of a whole last row that said it runs again", async () => {
    const again: Row = { row: "running again", limits: { ...NO_LIMITS, time: 60_000 }, time: 60_000 };
    const m = made({ limits: ONE }, [RUNNING, again]);
    await refused(m, m.id, [W35(m.id, "time left (1m of 1m)", "--max-time 2m")]);
    expect(await taken(m.loops, m.id, { time: 60_001 })).toMatchObject({ limits: { ...NO_LIMITS, time: 60_001 }, loop: { used: { time: 60_000 } } });
  });

  // As its launch makes it (piece 20a), started 2 s before. One charge was never reported, and one task's sum counts whole.
  it.each<[LoopOptions["timeCounts"], number]>([["working", 4000], ["wall", 6000]])(
    "has a budget made from what its record says was used, each amount once, with time counted as %s",
    async (counts, time) => {
      const m = made({}, [
        RUNNING, { row: "sent", id: "a", free: false, time: 0 }, { row: "settled", id: "a", charges: [7], time: 0 },
        { row: "sent", id: "b", free: false, time: 0 }, { row: "aside", id: "c", task: "t1", cap: 100, time: 0 }, { row: "time", time: 4000 },
      ]);
      const { loop: { used } } = await taken(m.loops, m.id);
      const budget = new Budget({ limits: { time: 60_000, requests: 5 }, counts, used, start: 1000, now: () => 3000, setTimer: () => undefined });
      expect(budget.snapshot()).toMatchObject({
        time: { used: time, max: 60_000 }, requests: { used: 2, max: 5 }, cost: { used: 107 }, unknown: 1, counted: [{ id: "t1", units: 100 }],
      });
    },
  );

  it("has a timer loop's rounds counted first, with the time limit there will be, and needs no conversation", async () => {
    for (const [saved, typed, limit] of [[null, {}, null], [5000, {}, 5000], [5000, { time: 7000 }, 7000]] as const) {
      const m = made({ repeat: TIMER, limits: { ...ONE, time: 1 } }, [RUNNING, { row: "running again", limits: { ...ONE, time: saved }, time: 0 }]);
      const clock = clockAt(4999);
      const count = vi.fn<Count>(async () => ({ clock }));
      const got = await taken(m.loops, m.id, typed, { count });
      expect(count.mock.calls).toEqual([[readLoop(m.folder), limit]]);
      expect(got.clock).toBe(clock);
      expect(got).toMatchObject({ limits: { rounds: 1, time: limit }, round: 1, line: W36(m.id, "1 of 1") });
    }
  });

  it("leaves a timer loop's rounds that are not counted to the count, also when one is damaged", async () => {
    const m = made({ repeat: TIMER }, [RUNNING, begun(round)]);
    write(roundFolder(m.loops, m.id, round), [handed(randomUUID())]);
    const count = vi.fn<Count>(async () => ({ unreadable: "why it could not" }));
    await refused(m, m.id, [W79(m.id, "why it could not")], { count });
    expect(count).toHaveBeenCalledOnce();
  });

  it("goes by a timer loop's record as the count left it, and by the clock's time", async () => {
    const m = made({ repeat: TIMER, limits: { ...NO_LIMITS, time: 9000, requests: 1 } }, [RUNNING, begun(round)]);
    const count: Count = async () => {
      addRow(m.folder, totals(round, "requests", { requests: 1, time: 700 }) as TotalsRow);
      return { clock: clockAt(9000) };
    };
    expect(await over(m.loops, m.id, { time: 9001 }, { count })).toEqual({ refused: [W35(m.id, "requests left (1 of 1)", "--max-requests 2")], code: 1 });
    exits();
    const more = { count: async () => ({ clock: clockAt(9000) }) };
    await refused(m, m.id, [W35(m.id, "time left (9s of 9s)", "--max-time 18s")], more);
    expect(await taken(m.loops, m.id, { time: 9001, requests: 3 }, more)).toMatchObject({ loop: { used: { requests: 1 }, uncounted: [] }, round: 1 });
  });

  it("is no unfinished loop when the count finishes it, and is then removed", async () => {
    const m = made({ repeat: TIMER, limits: ONE }, [RUNNING, begun(round)]);
    const count: Count = async () => {
      addRow(m.folder, totals(round, "finished") as TotalsRow);
      return { clock: clockAt(0) };
    };
    expect(await over(m.loops, m.id, {}, { count })).toEqual({ refused: [NONE(m.id)], code: 1 });
    expect(readdirSync(m.loops)).toEqual(["locks"]);
  });

  it("gives what the count refuses, with its own exit code", async () => {
    const m = made({ repeat: TIMER });
    await refused(m, m.id, [], { count: async () => ({ refused: [], code: 130 }) }, 130);
    await refused(m, m.id, ["one", "two"], { count: async () => ({ refused: ["one", "two"], code: 1 }) });
  });

  it("is not said to be gone while the folder of loops is a link whose place is away: the system's line is given", async () => {
    for (const whole of [true, false]) {
      const m = made({ name: "nightly" });
      const folder = whole ? path.join(m.data, "loops") : m.loops;
      renameSync(folder, path.join(m.dir, "elsewhere"));
      symlinkSync(path.join(m.dir, "away"), folder, "junction");
      for (const typed of [m.id, "nightly"]) await refused(m, typed, [`ENOENT: no such file or directory, scandir '${folder}'`]);
    }
  });

  it("is refused with the system's line when its lock cannot be taken, for a reason other than being held", async () => {
    const m = made();
    writeFileSync(path.join(m.loops, "locks"), "a file");
    await refused(m, m.id, [expect.stringMatching(/^(EEXIST|ENOTDIR): .*mkdir/)]);
  });

  it("has every line escaped, whichever part of the take-over it is from", async () => {
    const m = made({ repeat: TIMER, limits: { ...NO_LIMITS, cost: 100 } });
    await refused(m, "a\u001b[2Jb", [NONE("a\\u001b[2Jb")]);
    await refused(m, m.id, [W79(m.id, "a\\u001bb")], { count: async () => ({ unreadable: "a\u001bb" }) });
    await refused(m, m.id, ["a\\u001bb"], { count: async () => ({ refused: ["a\u001bb"], code: 1 }) });
    await refused(m, m.id, [expect.stringContaining("ollama:a\\u001bb runs on this computer")], { models: () => ["ollama:a\u001bb"] });
    const models = () => {
      throw new Error("a\u001bb");
    };
    await refused(m, m.id, ["a\\u001bb"], { models });
  });

  // Taken over with the real count, countRounds.
  describe("with the rounds a timer loop's process left behind counted", () => {
    const BEGAN: Row = { row: "began", pid: 1, time: 0 };
    const ONE_REQUEST: Row[] = [{ row: "sent", id: "r1", free: false, time: 1 }, { row: "settled", id: "r1", charges: [7], time: 2 }];
    const ended = (how: "finished" | "stopped", time = 3): Row => ({ row: "round ended", how, reason: null, time });
    const second = randomUUID();
    const [W21, STOPPED] = ["The loop stopped: its record could not be written", { refused: [], code: 130 }];

    // However a take-over ends, a Ctrl-C is then left to what listened for it before, as `other` does here.
    const other = () => {};
    let listening: unknown[] = [];
    beforeEach(() => {
      process.on("SIGINT", other);
      listening = process.listeners("SIGINT");
    });
    afterEach(() => {
      const now = process.listeners("SIGINT");
      process.off("SIGINT", other);
      expect(now).toEqual(listening);
    });

    const taking = (loops: string, typed: string, limits: Partial<LoopLimits> = {}, launched = Date.now()) =>
      over(loops, typed, limits, { count: (one, limit) => countRounds(loops, one, limit, launched) });
    const goesOn = async (...args: Parameters<typeof taking>) => {
      const got = await taking(...args);
      if ("refused" in got) throw new Error(`refused: ${got.refused.join()}`);
      return got;
    };
    // What the loop's record holds for each round counted, in order.
    const counted = (folder: string) =>
      readFileSync(recordFile(folder), "utf8")
        .split("\n")
        .filter((one) => one.startsWith('{"row":"totals"'))
        .map((one) => JSON.parse(one) as TotalsRow);
    // The lock of a round whose process still runs. Tried twice from now on, it is waited for.
    const holds = (loops: string, id: string, one: string) => makeAndTake(roundLockFolder(loops, id, one)) as OsLock;
    const triedTwice = async () => {
      for (let i = 0; i < 2; i++) await new Promise<void>((resolve) => (lock.before = resolve));
    };

    it.each<[string, Row[], Row[] | undefined, Partial<TotalsRow>]>([
      ["was cut off, its last row half written", [], [BEGAN, ...ONE_REQUEST, { row: "sent", id: "r2", free: false, time: 4 }],
        { how: "noResult", used: { requests: 2, units: 7, unknown: 1, time: 4, counted: [] } }],
      ["was stopped, as its loop was", [{ row: "ended", how: "stopped", time: 0 }], [BEGAN, ...ONE_REQUEST, ended("stopped")],
        { how: "stopped", used: { requests: 1, units: 7, unknown: 0, time: 3, counted: [] } }],
      ["was closed already", [], [BEGAN, ...ONE_REQUEST, { row: "closed" }],
        { how: "noResult", used: { requests: 1, units: 7, unknown: 0, time: 2, counted: [] } }],
      ["was counted already, its folder still there", [totals(round, "stopped", { requests: 1 })], [BEGAN, ...ONE_REQUEST],
        { how: "stopped", used: { ...NOTHING, requests: 1 } }],
      ["has no folder", [], undefined, { how: "notStarted", used: NOTHING }],
    ])("counts a round once that %s, and runs its number again", async (_, more, own, row) => {
      const m = made({ repeat: TIMER }, [RUNNING, begun(round), ...more]);
      const folder = roundFolder(m.loops, m.id, round);
      if (own) {
        write(folder, [handed(round), ...own]);
        writeFileSync(recordFile(folder), '{"row":"set', { flag: "a" });
      }
      const got = await goesOn(m.loops, m.id);
      const { requests, unknown } = row.used!;
      expect(got).toMatchObject({ round: 1, line: W36(m.id, "1 of 5"), loop: { uncounted: [], used: { requests, unknown } } });
      expect(counted(m.folder)).toEqual([{ row: "totals", id: round, wait: null, note: null, time: row.used!.time, ...row }]);
      expect(existsSync(folder)).toBe(false);
      exits();
      const was = all(m.dir);
      expect((await goesOn(m.loops, m.id)).loop).toEqual(got.loop);
      expect(all(m.dir)).toEqual(was);
    });

    it("is refused when the round that was cut off used a limit up, and goes on once that is raised, the round counted once", async () => {
      const m = made({ repeat: TIMER, limits: { ...NO_LIMITS, requests: 1 } }, [RUNNING, begun(round)]);
      write(roundFolder(m.loops, m.id, round), [handed(round), BEGAN, ...ONE_REQUEST]);
      expect(await taking(m.loops, m.id)).toEqual({ refused: [W35(m.id, "requests left (1 of 1)", "--max-requests 2")], code: 1 });
      exits();
      expect(await goesOn(m.loops, m.id, { requests: 3 })).toMatchObject({ round: 1, loop: { used: { requests: 1, units: 7 } } });
      expect(counted(m.folder)).toHaveLength(1);
    });

    it("is no unfinished loop when that round was its last and had finished, and is then removed", async () => {
      const m = made({ repeat: TIMER, limits: ONE }, [RUNNING, begun(round)]);
      write(roundFolder(m.loops, m.id, round), [handed(round), BEGAN, ...ONE_REQUEST, ended("finished")]);
      expect(await taking(m.loops, m.id)).toEqual({ refused: [NONE(m.id)], code: 1 });
      expect(readdirSync(m.loops)).toEqual(["locks"]);
    });

    it.each<[string, (rounds: string) => string]>([
      ["a file among them", (rounds) => {
        writeFileSync(path.join(rounds, "notes.txt"), "mine");
        return `${path.join(rounds, "notes.txt")} is not a folder`;
      }],
      ["a record of an earlier build's, without what the loop had used", (rounds) => {
        const { before: _, ...old } = handed(round);
        write(path.join(rounds, round), [old as unknown as Row, BEGAN]);
        return `${recordFile(path.join(rounds, round))}, line 1: before is missing`;
      }],
    ])("is refused, and kept with nothing written, when its rounds hold %s", async (_, damage) => {
      const m = made({ repeat: TIMER }, [RUNNING, begun(round)]);
      write(roundFolder(m.loops, m.id, round), [handed(round), BEGAN, ...ONE_REQUEST]);
      const why = damage(path.join(m.folder, "rounds"));
      await refused(m, m.id, [W79(m.id, why)], { count: (one, limit) => countRounds(m.loops, one, limit, Date.now()) });
    });

    it("is refused at a round that is damaged, the one before it counted once however often it is tried", async () => {
      const m = made({ repeat: TIMER }, [RUNNING, begun(round), { ...begun(second), n: 2 } as Row]);
      write(roundFolder(m.loops, m.id, round), [handed(round), BEGAN, ...ONE_REQUEST]);
      const damaged = roundFolder(m.loops, m.id, second);
      write(damaged, [handed(second), { row: "no such row" } as unknown as Row, BEGAN]);
      const was = under(damaged);
      for (let i = 0; i < 2; i++) {
        const why = `${recordFile(damaged)}, line 2: not a row of this record`;
        expect(await taking(m.loops, m.id)).toEqual({ refused: [W79(m.id, why)], code: 1 });
        exits();
        expect(counted(m.folder)).toMatchObject([{ id: round, used: { requests: 1, units: 7 } }]);
        expect(readdirSync(path.join(m.folder, "rounds"))).toEqual([second]);
        expect(under(damaged)).toEqual(was);
      }
    });

    it.each(["loop", "round"])("is refused when a round's count cannot be written in the %s's record, and counts it once that can be", async (whose) => {
      const m = made({ repeat: TIMER }, [RUNNING, begun(round)]);
      const folder = roundFolder(m.loops, m.id, round);
      write(folder, [handed(round), BEGAN, ...ONE_REQUEST]);
      const file = recordFile(whose === "loop" ? m.folder : folder);
      chmodSync(file, 0o444);
      onTestFinished(() => void (existsSync(file) && chmodSync(file, 0o666)));
      const got = await taking(m.loops, m.id);
      expect(got).toEqual({ refused: [expect.stringMatching(/ \((EPERM|EACCES): .*\)\. Nothing more is spent\.$/)], code: 1 });
      expect("refused" in got && got.refused[0]).toContain(W21);
      expect(counted(m.folder)).toEqual([]);
      exits();
      chmodSync(file, 0o666);
      expect(await goesOn(m.loops, m.id)).toMatchObject({ round: 1, loop: { used: { requests: 1, units: 7 } } });
      expect(counted(m.folder)).toHaveLength(1);
    });

    it("waits for a round that is still stopping, holding the loop, and counts all it wrote by its end, that wait too in clock time", async () => {
      const launched = 1_000_000;
      let now = launched + 1000;
      const clocks = vi.spyOn(Date, "now").mockImplementation(() => now);
      onTestFinished(() => clocks.mockRestore());
      const m = made({ repeat: TIMER, options: { ...OFF, timeCounts: "wall" } }, [RUNNING, begun(round)]);
      const folder = roundFolder(m.loops, m.id, round);
      write(folder, [handed(round), BEGAN, ONE_REQUEST[0]!]);
      const held = holds(m.loops, m.id, round);
      const got = goesOn(m.loops, m.id, {}, launched);
      await triedTwice();
      now = launched + 4000;
      expect(counted(m.folder)).toEqual([]);
      expect(inUse(m.loops, m.id)).toBe(true);
      for (const row of [ONE_REQUEST[1]!, ended("stopped")]) addRow(folder, row as Extract<Row, { row: "settled" | "round ended" }>);
      held.release();
      expect(await got).toMatchObject({ round: 1, loop: { used: { requests: 1, units: 7, unknown: 0 } } });
      expect(counted(m.folder)).toMatchObject([{ id: round, how: "stopped", time: 4000 }]);
    });

    it("ends at a Ctrl-C while it waits for a round, with nothing said, the one before it counted and that one left for the next time", async () => {
      const m = made({ repeat: TIMER }, [RUNNING, begun(round), { ...begun(second), n: 2 } as Row]);
      for (const one of [round, second]) write(roundFolder(m.loops, m.id, one), [handed(one), BEGAN, ...ONE_REQUEST]);
      const held = holds(m.loops, m.id, second);
      const was = under(roundFolder(m.loops, m.id, second));
      const got = taking(m.loops, m.id);
      await triedTwice();
      const own = process.listeners("SIGINT").filter((one) => !listening.includes(one));
      expect(own).toHaveLength(1);
      own[0]!("SIGINT");
      expect(await got).toEqual(STOPPED);
      expect(process.listeners("SIGINT")).toEqual(listening);
      expect(counted(m.folder)).toMatchObject([{ id: round }]);
      expect(under(roundFolder(m.loops, m.id, second))).toEqual(was);
      held.release();
      exits();
      expect((await goesOn(m.loops, m.id)).loop.used).toMatchObject({ requests: 2, units: 14 });
      expect(counted(m.folder)).toMatchObject([{ id: round }, { id: second }]);
    });

    // Codex's example: 20 s used before, a round left that worked 7 s, 3 s of taking over before the count and 2 s after it.
    it.each<[LoopOptions["timeCounts"], number, number, number | null]>([
      ["working", 27_000, 27_000, null],
      ["wall", 23_000, 25_000, 40_000],
    ])("has a clock that goes on from what is counted, with time counted as %s", async (timeCounts, atCount, atRun, deadline) => {
      const launched = 1_000_000;
      let now = launched + 3000;
      const clocks = vi.spyOn(Date, "now").mockImplementation(() => now);
      onTestFinished(() => clocks.mockRestore());
      const m = made({ repeat: TIMER, limits: { ...NO_LIMITS, time: 21_000 }, options: { ...OFF, timeCounts } }, [
        RUNNING, { row: "time", time: 20_000 }, { ...begun(round), time: 20_000 } as Row,
      ]);
      write(roundFolder(m.loops, m.id, round), [handed(round), BEGAN, ...ONE_REQUEST, ended("stopped", 7000)]);
      let time = () => 0;
      const count: Count = (one, limit) => countRounds(m.loops, one, limit, launched);
      const got = await taken(m.loops, m.id, { time: 60_000 }, { count, owner: { time: () => time(), stop: () => {}, say: () => {} } });
      expect(counted(m.folder)).toMatchObject([{ id: round, time: atCount, used: { time: 7000 } }]);
      expect(got.clock!.time()).toBe(atCount);
      time = got.clock!.time;
      now = launched + 5000;
      got.owner.runningAgain(got.limits);
      const loop = readLoop(m.folder) as LoopState;
      expect(loop).toMatchObject({ limits: { time: 60_000 }, used: { time: atRun } });
      expect(beforeRound(loop, got.clock!, ["openai:a"])).toMatchObject({
        handed: { before: { time: atRun, requests: 1 }, limits: { time: 60_000 - atRun }, deadline: deadline && launched + deadline },
      });
      // Its process killed there: the next one, an hour later, goes on from that time.
      for (const one of lock.taken.splice(0)) one.release();
      now += 3_600_000;
      const next = await goesOn(m.loops, m.id, {}, now);
      expect(next.loop.used.time).toBe(atRun);
      expect(next.clock!.time()).toBe(atRun);
      expect(next.limits.time).toBe(60_000);
    });
  });
});
