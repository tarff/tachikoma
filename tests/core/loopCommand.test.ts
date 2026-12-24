import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findLoop, listLoops, loopIds, readById } from "../../src/core/loopCommand.js";
import { lockFolder, makeAndTake, recordFolder, roundFolder, roundLockFolder, take } from "../../src/core/loopLock.js";
import {
  type HandedRow, type LoopLimits, type LoopOptions, readLoop, recordFile, type Row, type StartRow, type TotalsRow,
} from "../../src/core/loopRecord.js";
import type { OsLock } from "../../src/memory/oslock.js";
import { when } from "../../src/sandbox/copies.js";
import { tempDir } from "../helpers.js";

// Release 13a plan of part 2b, pieces 2 and 4. The records are written here by hand, each test's in a data folder of its own.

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
