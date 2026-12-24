import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findLoop, loopIds, readById } from "../../src/core/loopCommand.js";
import { recordFolder, roundFolder } from "../../src/core/loopLock.js";
import { type LoopLimits, type LoopOptions, readLoop, recordFile, type Row, type StartRow } from "../../src/core/loopRecord.js";
import { tempDir } from "../helpers.js";

// Release 13a plan of part 2b, piece 2. The records are written here by hand, each test's in a data folder of its own.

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
