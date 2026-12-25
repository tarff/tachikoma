import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Budget, type Charge, chargeUnits, type ClaudeEnd, keyEndUnits, UNITS_PER_DOLLAR } from "../../src/core/budget.js";
import { loopsDir, lockFolder, makeAndTake, recordFolder, roundFolder } from "../../src/core/loopLock.js";
import {
  addRow,
  createRecord,
  findRecord,
  type HandedRow,
  type LoopLimits,
  type LoopOptions,
  type LoopState,
  type ReadAfresh,
  readLoop,
  readRound,
  recordFile,
  removeRecord,
  type RoundHow,
  type Row,
  type StartRow,
  type TotalsRow,
} from "../../src/core/loopRecord.js";
import { commandEnv, system32 } from "../../src/exec/env.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { fileTempDir, tempDir } from "../helpers.js";

// The real file calls, each one kept, so the test of flushing sees their order.
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const kept = Object.fromEntries((["writeSync", "ftruncateSync", "fsyncSync", "closeSync", "renameSync"] as const).map((n) => [n, vi.fn(real[n] as () => void)]));
  return { ...real, ...kept };
});

// Release 13a plan, step 4 (R2, R3, R7 and R9). Every limit, count, duration and charge below is a test fixture, not a
// product setting.
const D = UNITS_PER_DOLLAR;

// R9's sixteen fields, every one set.
const FULL: LoopOptions = {
  lead: "openai:a",
  fallback: "openai:b",
  worker: "openai:c",
  judge: "openai:d",
  workers: ["claude-code", "claude-code-api:opus"],
  effort: "high",
  mode: "never",
  sandbox: "copy",
  network: "sites",
  allowedSites: [{ name: "example.com", port: 443 }],
  sandboxLimits: { memory: "4g", cpus: 2, pids: 100 },
  dangerousCommands: { add: ["terraform destroy"], off: ["installing software"] },
  maxTasks: 3,
  memory: { use: "/opt/mempalace" },
  search: false,
  timeCounts: "wall",
};
// The same with nothing chosen where "none" is allowed.
const BARE: LoopOptions = {
  ...FULL,
  fallback: null,
  worker: null,
  judge: null,
  workers: [],
  effort: null,
  allowedSites: [],
  sandboxLimits: null,
  dangerousCommands: null,
  memory: "own",
};
const NO_LIMITS: LoopLimits = { rounds: null, time: null, requests: null, cost: null };

const start = (limits: Partial<LoopLimits> = {}, more: Partial<StartRow> = {}): StartRow => ({
  row: "start",
  id: "loop-1",
  name: null,
  prompt: "fix the tests",
  repeat: { until: "npm test" },
  limits: { ...NO_LIMITS, ...limits },
  options: BARE,
  ...more,
});
const timer = (limits: Partial<LoopLimits> = {}) => start(limits, { repeat: { every: { shortest: 60_000, longest: null }, typed: [] } });
const handed = (more: Partial<HandedRow> = {}): HandedRow => {
  const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = FULL;
  return {
    row: "handed",
    id: "r1",
    prompt: "look for issues",
    range: { shortest: 600_000, longest: 7_200_000 },
    rounds: true,
    limits: { time: 1000, requests: 2, cost: D },
    before: { requests: 3, units: 4, unknown: 1, time: 5, counted: [{ id: "t1", units: 2 }] },
    deadline: null,
    note: "start with the oldest",
    options: { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts },
    ...more,
  };
};

type Later = Exclude<Row, StartRow | HandedRow>;
const RUNNING: Later = { row: "running", time: 0 };
const begun = (n: number, id: string | null = null): Later => ({ row: "round", n, id, time: 0 });
const CHECK: Later = { row: "check begun", time: 0 };
const checked = (code: number, time = 0): Later => ({ row: "check ended", result: { code }, time });
const printed = (output: string, time = 0): Later => ({ row: "check output", output, time });
const sent = (id: string, free = false): Later => ({ row: "sent", id, free, time: 0 });
const settled = (id: string, ...charges: (number | "unknown")[]): Later => ({ row: "settled", id, charges, time: 0 });
const NOTHING = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };
const totals = (id: string, how: TotalsRow["how"], more: Partial<TotalsRow> = {}): Later => ({
  row: "totals", id, how, used: NOTHING, wait: null, note: null, time: 0, ...more,
});

// One folder of loops for every record that needs no project of its own, as making one private starts PowerShell on
// Windows. Each record has its own loop's id. createRecord changes this folder's permissions, never those above it.
const LOOPS = fileTempDir("tachi-loops-");
let made = 0;
const place = (first: StartRow | HandedRow, id = `loop-${++made}`) => ({ id, folder: first.row === "start" ? recordFolder(LOOPS, id) : roundFolder(LOOPS, id, first.id) });

// A record of these rows, in a folder of its own.
function record(first: StartRow | HandedRow, ...rows: Later[]): string {
  const { id, folder } = place(first);
  createRecord(LOOPS, id, first);
  for (const row of rows) addRow(folder, row);
  return folder;
}
const text = (folder: string) => readFileSync(recordFile(folder), "utf8");
const put = (folder: string, value: string) => writeFileSync(recordFile(folder), value);

function loop(folder: string): LoopState {
  const got = readLoop(folder);
  if (got === "missing") throw new Error("the record is missing");
  return got;
}
function round(folder: string) {
  const got = readRound(folder);
  if (got === "missing") throw new Error("the record is missing");
  return got;
}
const folded = (first: StartRow, ...rows: Later[]) => loop(record(first, ...rows));

describe("a loop's record: its rows", () => {
  it("writes each row as a line of its own that reads back as it was given", () => {
    const both: Later[] = [
      sent("a"), settled("a", 5, "unknown"), sent("b", true), settled("b"),
      { row: "aside", id: "s1", task: "t1", cap: 7, time: 1 }, { row: "outcome", id: "s1", end: { units: 7, counted: true }, time: 2 },
      { row: "aside", id: "s2", task: "t1", cap: null, time: 3 }, { row: "outcome", id: "s2", end: "unknown", time: 4 },
      { row: "aside", id: "s3", task: "t2", cap: 7, time: 5 }, { row: "outcome", id: "s3", end: "never started", time: 6 },
    ];
    const until: Row[] = [
      start({ rounds: 5, time: 1000, requests: 9, cost: D }, { name: "tests", options: FULL }), RUNNING, begun(1), ...both,
      CHECK, { row: "check interrupted", how: "time", time: 7 }, CHECK, { row: "check ended", result: { signal: "SIGTERM" }, time: 8 },
      { row: "time", time: 9 }, { row: "ended", how: "rounds", time: 9 },
      { row: "running again", limits: { ...NO_LIMITS, rounds: 8 }, time: 9 }, begun(2), CHECK, checked(1), printed("2 failed\n"),
    ];
    const every: Row[] = [
      start({}, { repeat: { every: { shortest: 600_000, longest: 7_200_000 }, typed: ["lead", "memory"] } }), RUNNING, begun(1, "r1"),
      totals("r1", "finished", { used: { requests: 2, units: 3, unknown: 1, time: 4, counted: [{ id: "t1", units: 3 }] }, wait: 700_000, note: "n" }),
    ];
    const ofRound: Row[] = [
      handed(), { row: "began", pid: 12, time: 0 }, ...both, { row: "wait", wait: 700_000, note: null, time: 7 },
      { row: "round ended", how: "stuck", reason: "no access", time: 8 }, { row: "closed" },
    ];
    for (const [rows, read] of [[until, loop], [every, loop], [ofRound, round]] as const) {
      const folder = record(rows[0] as StartRow, ...(rows.slice(1) as Later[]));
      expect(text(folder).split("\n").slice(0, -1).map((l) => JSON.parse(l))).toEqual(rows);
      read(folder); // and the whole of it is accepted
    }
  });

  it("tells a record that is not there from one that cannot be read", () => {
    const folder = record(start());
    expect([readLoop(path.join(folder, "gone")), readRound(path.join(folder, "gone"))]).toEqual(["missing", "missing"]);
    put(folder, "");
    expect(() => readLoop(folder)).toThrow("has no first row");
    expect(() => readRound(folder)).toThrow("has no first row");
  });

  it("does not take a loop's record for a round's, nor a round's for a loop's", () => {
    expect(() => readRound(record(start()))).toThrow("has no first row");
    expect(() => readLoop(record(handed()))).toThrow("has no first row");
  });

  it("never starts a record over one that is there, and leaves no other file", () => {
    const folder = record(start(), RUNNING);
    const before = text(folder);
    expect(() => createRecord(LOOPS, path.basename(folder), start())).toThrow("already there");
    expect([text(folder), readdirSync(folder)]).toEqual([before, ["record.jsonl"]]);
  });

  it("adds no row to a record that is not there, and makes none", () => {
    const folder = tempDir("tachi-loop-");
    expect(() => addRow(folder, RUNNING)).toThrow("ENOENT");
    expect(readdirSync(folder)).toEqual([]);
  });

  it("ignores a torn last line and cuts it off before the next row, however long the lines are", () => {
    const long = start({}, { prompt: "x".repeat(200_000) });
    for (const torn of ['{"row":"check en', JSON.stringify(checked(0)), "\0\0\0\n", `{"row":"${"y".repeat(100_000)}`]) {
      const folder = record(long, RUNNING, begun(1), CHECK);
      const whole = text(folder);
      put(folder, whole + torn);
      expect(loop(folder)).toMatchObject({ state: "unfinished", roundsUsed: 0 });
      expect(text(folder)).toBe(whole + torn); // reading writes nothing
      addRow(folder, checked(1));
      expect(text(folder)).toBe(`${whole}${JSON.stringify(checked(1))}\n`);
    }
  });

  // As much as a check's output can be, of characters that each take six bytes in the row, and others that need care: a zero
  // byte, which in the file would read as a torn row, line breaks, and half of a character that is two.
  const ODD = `\0\u001b[31m2 failed\r\n\u2028\ud83d${"\u0001".repeat(MAX_TOOL_OUTPUT)}`;
  it("keeps what a failed check printed whole, whatever is in it, on one line", () => {
    const folder = record(start(), RUNNING, begun(1), CHECK, checked(1), printed(ODD));
    expect([text(folder).split("\n").length, text(folder).includes("\0")]).toEqual([7, false]);
    expect(loop(folder).lastCheck).toEqual({ check: { code: 1 }, output: ODD });
    addRow(folder, begun(2)); // which reads that row back first
    expect(loop(folder)).toMatchObject({ roundsUsed: 1, nextRound: 2, lastCheck: null });
  });

  it("loses only the output when its row was cut anywhere: the round is used, and nothing spent is lost", () => {
    const folder = record(start({ rounds: 5 }), RUNNING, begun(1), sent("a"), settled("a", 7), CHECK, checked(1, 40));
    const before = loop(folder);
    expect(before).toMatchObject({ roundsUsed: 1, used: { requests: 1, units: 7, time: 40 }, lastCheck: { check: { code: 1 } } });
    const whole = text(folder);
    const row = JSON.stringify(printed(ODD));
    const at = [1, 20, row.indexOf('"output"') + 12, 4096, 90_000, row.length - 1, row.length];
    // Cut short, or whole but for a block of zeros where the disk had not yet kept it.
    for (const torn of [...at.map((n) => row.slice(0, n)), ...at.map((n) => `${row.slice(0, n - 1)}\0\0\0${row.slice(n + 2)}\n`)]) {
      put(folder, whole + torn);
      expect(loop(folder)).toEqual(before);
      addRow(folder, begun(2));
      expect(text(folder)).toBe(`${whole}${JSON.stringify(begun(2))}\n`);
    }
  });

  it("refuses to add to a record whose first row is torn, and leaves it as it is", () => {
    const folder = record(start());
    put(folder, '{"row":"start"');
    expect(() => addRow(folder, RUNNING)).toThrow("has no first row");
    expect(text(folder)).toBe('{"row":"start"');
  });

  it("refuses a damaged line that is not the last, naming its line and nothing it holds", () => {
    for (const bad of ["secret-text", "", "7", '{"row":"secret-text"}', '{"time":1}']) {
      const folder = record(start(), RUNNING, begun(1));
      const lines = text(folder).split("\n");
      put(folder, [lines[0], bad, ...lines.slice(2)].join("\n"));
      const read = () => readLoop(folder);
      expect(read, bad).toThrow("line 2: not a row of this record");
      expect(read, bad).not.toThrow("secret-text");
    }
  });

  it("refuses a whole line that is damaged, last or before a torn one, on reading and on adding a row, and keeps it", () => {
    for (const [bad, after] of [
      ['{"row":"sent","id":"a","fr', ""], ['{"row":"sent","id":"a","fr', '{"row":"set'], ["", ""], ['{"row":"sent","id":"a","time":0}', ""],
      ['{"row":"sent",\0\0\0}', '{"row":"set'], // zeros are a torn write's only in the last line, with nothing after it
    ] as const) {
      const folder = record(start(), RUNNING, begun(1));
      const damaged = `${text(folder)}${bad}\n${after}`;
      put(folder, damaged);
      expect(() => readLoop(folder), damaged).toThrow("line 4: ");
      expect(() => addRow(folder, CHECK), damaged).toThrow("line 4: ");
      expect(text(folder)).toBe(damaged);
    }
  });

  it('refuses an "expiring" row, once planned and never written, as any row it does not know, and keeps it', () => {
    const folder = record(start(), RUNNING);
    const damaged = `${text(folder)}{"row":"expiring"}\n`;
    put(folder, damaged);
    expect(() => readLoop(folder)).toThrow("line 3: not a row of this record");
    expect(() => addRow(folder, begun(1))).toThrow("line 3: not a row of this record");
    expect(text(folder)).toBe(damaged);
  });

  it("takes a last line with zeros in it for a torn one, as a power cut can leave a row that crosses a block", () => {
    const folder = record(start(), RUNNING, begun(1));
    const whole = text(folder);
    put(folder, `${whole}\0\0\0\0"id":"a","free":false,"time":0}\n`);
    expect(loop(folder).used.requests).toBe(0);
    addRow(folder, CHECK);
    expect(text(folder)).toBe(`${whole}${JSON.stringify(CHECK)}\n`);
  });

  it("refuses a last line that is whole but lacks a field", () => {
    const folder = record(start(), RUNNING, begun(1));
    put(folder, `${text(folder)}{"row":"sent","id":"a","time":1}\n`);
    expect(() => readLoop(folder)).toThrow("line 4: free is missing");
  });

  it("refuses rows that cannot follow the ones before them, as they would hide or invent spending", () => {
    for (const [rows, line] of [
      [[RUNNING, settled("a", 1)], 3], // never sent
      [[RUNNING, sent("a"), settled("a", 1), settled("a", 1)], 5],
      [[RUNNING, sent("a"), sent("a")], 4], // two requests under one id would count as one
      [[RUNNING, { row: "outcome", id: "s", end: "unknown", time: 0 }], 3],
      [[RUNNING, { row: "aside", id: "s", task: "t", cap: 1, time: 0 }, { row: "aside", id: "s", task: "t", cap: 1, time: 0 }], 4],
      [[RUNNING, totals("r9", "finished")], 3], // a round no row names
      [[RUNNING, begun(1), checked(0)], 4], // no check was begun
      [[RUNNING, CHECK], 3], // no round was begun, so none can be used up
      [[RUNNING, begun(1), CHECK, checked(1), CHECK], 6], // its round's check has ended
      [[RUNNING, begun(1, "r1")], 3], // a round's id in an until-done loop
      [[begun(1)], 2], // spending is allowed only after "running"
      [[sent("a")], 2],
      [[RUNNING, { row: "closed" }], 3], // a round's row
    ] as [Later[], number][]) {
      expect(() => folded(start(), ...rows), JSON.stringify(rows)).toThrow(`line ${line}: a row that cannot follow`);
    }
    expect(() => folded(timer(), RUNNING, begun(1))).toThrow("line 3: a row that cannot follow"); // it could never be counted
    expect(() => folded(timer(), RUNNING, begun(1, "r1"), CHECK)).toThrow("line 4: a row that cannot follow");
    expect(() => folded(timer(), RUNNING, begun(1, "r1"), printed(""))).toThrow("line 4: a row that cannot follow");
    expect(() => round(record(handed(), RUNNING))).toThrow("line 2: a row that cannot follow");
  });

  // As when round 2's row reached the file though its write said otherwise. It says nothing of what was spent or used.
  it("passes over a check's output with no failed check before it, and never gives it as a later check's", () => {
    for (const rows of [
      [RUNNING], [RUNNING, begun(1), CHECK, checked(0)],
      [RUNNING, sent("a"), settled("a", 7), begun(1), CHECK, checked(1, 40), begun(2)],
    ]) {
      const folder = record(start({ rounds: 5 }), ...rows);
      const before = loop(folder);
      addRow(folder, printed("round 1's", before.used.time));
      expect(loop(folder)).toEqual(before);
      expect(before.lastCheck).toBeNull();
    }
    const folder = record(start({ rounds: 5 }), RUNNING, begun(1), CHECK, checked(1), begun(2), printed("round 1's"), begun(2), CHECK, checked(3));
    expect(loop(folder)).toMatchObject({ roundsUsed: 2, nextRound: 3 });
    expect(loop(folder).lastCheck).toStrictEqual({ check: { code: 3 } });
  });

  it("keeps the earlier rows readable when a write fails, wholly or partway, and says nothing was written", () => {
    for (const some of [0, 9]) {
      const folder = record(start(), RUNNING, sent("a"));
      const told: Row[] = [];
      const write = (fd: number, bytes: Buffer, from: number, _length: number, at: number) => {
        writeSync(fd, bytes, from, some, at);
        throw new Error("disk full");
      };
      expect(() => addRow(folder, settled("a", 5), { write, written: (row) => told.push(row) })).toThrow("disk full");
      expect(told).toEqual([]);
      expect(loop(folder).used).toMatchObject({ requests: 1, units: 0, unknown: 1 });
      addRow(folder, settled("a", 5));
      expect(loop(folder).used).toMatchObject({ requests: 1, units: 5, unknown: 0 });
    }
  });

  it("leaves no record when the first row cannot be written", () => {
    const { id, folder } = place(start());
    const write = () => {
      throw new Error("disk full");
    };
    expect(() => createRecord(LOOPS, id, start(), { write })).toThrow("disk full");
    expect(readLoop(folder)).toBe("missing");
    createRecord(LOOPS, id, start());
    expect(loop(folder).state).toBe("starting");
  });

  it("flushes the first row before it has its name, a cut before the next row, and each row before the file is closed", () => {
    const names = ["writeSync", "ftruncateSync", "fsyncSync", "closeSync", "renameSync"] as const;
    const order = (act: () => void) => {
      for (const n of names) vi.mocked(fs[n] as () => void).mockClear();
      act();
      const calls = names.flatMap((n) => vi.mocked(fs[n] as () => void).mock.invocationCallOrder.map((at) => [at, n] as const));
      return calls.sort((a, b) => a[0] - b[0]).map(([, n]) => n);
    };
    const { id, folder } = place(start());
    expect(order(() => createRecord(LOOPS, id, start()))).toEqual(["writeSync", "fsyncSync", "closeSync", "renameSync"]);
    expect(order(() => addRow(folder, RUNNING))).toEqual(["writeSync", "fsyncSync", "closeSync"]);
    put(folder, `${text(folder)}{"row"`);
    expect(order(() => addRow(folder, begun(1)))).toEqual(["ftruncateSync", "fsyncSync", "writeSync", "fsyncSync", "closeSync"]);
  });

  it("tells of each row once it can be read back", () => {
    const { id, folder } = place(start());
    const seen: [string, string][] = [];
    const written = (row: Row) => seen.push([row.row, loop(folder).state]);
    createRecord(LOOPS, id, start(), { written });
    addRow(folder, RUNNING, { written });
    expect(seen).toEqual([["start", "starting"], ["running", "unfinished"]]);
  });
});

describe("a loop's record: the saved options", () => {
  it("holds sixteen fields, and gives back each one set, and each one with nothing chosen as none", () => {
    expect(Object.keys(FULL)).toHaveLength(16);
    const some = { ...FULL, sandboxLimits: { memory: null, cpus: 1.5, pids: null } };
    for (const options of [FULL, BARE, some]) expect(loop(record(start({}, { options }))).start.options).toEqual(options);
    const { fallback, worker, judge, effort, sandboxLimits, dangerousCommands } = loop(record(start())).start.options;
    expect([fallback, worker, judge, effort, sandboxLimits, dangerousCommands]).toEqual([null, null, null, null, null, null]);
  });

  // A start row as the file holds it, changed by `change`, read back.
  const changed = (change: (row: any) => void) => () => {
    const folder = record(start({ rounds: 5 }, { options: FULL }), RUNNING);
    const [first, ...rest] = text(folder).split("\n");
    const row = JSON.parse(first!);
    change(row);
    put(folder, [JSON.stringify(row), ...rest].join("\n"));
    return readLoop(folder);
  };

  it("fails to read with any one field taken out, naming it", () => {
    for (const field of Object.keys(FULL)) {
      expect(changed((row) => delete row.options[field]), field).toThrow(`line 1: options.${field} is missing`);
    }
    for (const field of ["id", "name", "prompt", "repeat", "limits", "options"]) {
      expect(changed((row) => delete row[field]), field).toThrow(`line 1: ${field} is missing`);
    }
    for (const field of ["rounds", "time", "requests", "cost"]) {
      expect(changed((row) => delete row.limits[field]), field).toThrow(`line 1: limits.${field} is missing`);
    }
  });

  it("fails to read with a field of the wrong kind, naming it and not its value", () => {
    for (const [field, value] of [
      ["lead", null], ["lead", ""], ["fallback", 7], ["worker", ""], ["judge", ["secret-text"]], ["workers", "secret-text"],
      ["workers", null], ["effort", "secret-text"], ["mode", null], ["mode", "toString"], ["sandbox", "secret-text"], ["network", true],
      ["allowedSites", null], ["maxTasks", 0], ["maxTasks", null], ["memory", null], ["memory", "secret-text"], ["search", null],
      ["search", "secret-text"], ["timeCounts", null], ["sandboxLimits", "secret-text"], ["dangerousCommands", []],
    ] as const) {
      const read = changed((row) => (row.options[field] = value));
      expect(read, `${field} ${value}`).toThrow(`options.${field} is not valid`);
      expect(read).not.toThrow("secret-text");
    }
    expect(changed((row) => delete row.options.allowedSites[0].port)).toThrow("options.allowedSites[0].port is missing");
    expect(changed((row) => (row.options.dangerousCommands.off = ["secret-text"]))).toThrow("options.dangerousCommands.off[0] is not valid");
    for (const part of ["memory", "cpus", "pids"]) {
      expect(changed((row) => delete row.options.sandboxLimits[part])).toThrow(`options.sandboxLimits.${part} is missing`);
    }
    expect(changed((row) => (row.repeat = { every: { shortest: 5 }, typed: [] }))).toThrow("repeat.every.longest is missing");
    expect(changed((row) => (row.options.sandboxLimits.cpus = "2"))).toThrow("options.sandboxLimits.cpus is not valid");
    for (const value of [0, -1, 1.5, "5"]) expect(changed((row) => (row.limits.rounds = value))).toThrow("limits.rounds is not valid");
  });

  it("writes nothing it could not read back, and nothing it does not know: no key, environment value or server entry", () => {
    const secret = "secret-text";
    for (const [bad, why] of [
      [{ options: { ...FULL, mcpServers: [{ headers: { Authorization: secret } }] } }, "options.mcpServers is not known"],
      [{ options: { ...FULL, memory: { use: "/opt/m", env: secret } } }, "options.memory.env is not known"],
      [{ options: { ...FULL, sandboxLimits: { memory: "4g", cpus: null } } }, "options.sandboxLimits.pids is missing"],
      [{ options: { ...FULL, sandboxLimits: { memory: undefined, cpus: null, pids: null } } }, "options.sandboxLimits.memory is not valid"],
      [{ repeat: { every: { shortest: 5 }, typed: [] } }, "repeat.every.longest is missing"],
      [{ options: { ...FULL, sandboxLimits: { memory: "4g", cpus: null, pids: null, token: secret } } }, "options.sandboxLimits.token is not known"],
      [{ options: { ...FULL, allowedSites: [{ name: "a.example", port: 443, key: secret }] } }, "options.allowedSites[0].key is not known"],
      [{ apiKey: secret }, "apiKey is not known"],
      [{ options: { ...FULL, worker: undefined } }, "options.worker is not valid"],
      [{ limits: { ...NO_LIMITS, cost: Number.NaN } }, "limits.cost is not valid"], // JSON would write it as none
    ] as [object, string][]) {
      const { id, folder } = place(start());
      const make = () => createRecord(LOOPS, id, { ...start(), ...bad } as StartRow);
      expect(make, why).toThrow(why);
      expect(make, why).not.toThrow(secret);
      expect(existsSync(folder)).toBe(false);
    }
    const folder = record(start());
    const before = text(folder);
    for (const row of [{ ...RUNNING, env: secret }, { row: "running", time: 1.5 }, { row: "running" }, { row: secret, time: 1 }]) {
      const add = () => addRow(folder, row as Later);
      expect(add).toThrow("cannot be written");
      expect(add).not.toThrow(secret);
    }
    expect(text(folder)).toBe(before);
  });

  // Release 13a, part 2a: a timer loop's start row also names the read-afresh options that were typed as a flag.
  it("gives back which options were typed for a timer loop: all eight, one, and none", () => {
    for (const typed of [["lead", "fallback", "worker", "judge", "workers", "effort", "maxTasks", "memory"], ["fallback"], []] as ReadAfresh[][]) {
      const first = start({}, { repeat: { every: { shortest: 60_000, longest: null }, typed } });
      expect(loop(record(first)).start).toEqual(first);
    }
  });

  it("fails to read a timer loop's start row without that list, or with a name in it that is none of the eight", () => {
    const every = { shortest: 60_000, longest: null };
    expect(changed((row) => (row.repeat = { every }))).toThrow("line 1: repeat.typed is missing");
    expect(changed((row) => (row.repeat = { every, typed: null }))).toThrow("line 1: repeat.typed is not valid");
    for (const name of ["search", "mode", "json", "toString", "", 7]) {
      const read = changed((row) => (row.repeat = { every, typed: ["lead", name] }));
      expect(read, `${name}`).toThrow("line 1: repeat.typed[1] is not valid");
    }
  });

  it("writes and reads an until-done loop's start row as stage 1 did, and refuses one that holds the list", () => {
    // Written by the code of commit 9780afcb.
    const line =
      '{"row":"start","id":"loop-1","name":null,"prompt":"fix the tests","repeat":{"until":"npm test"},' +
      '"limits":{"rounds":null,"time":null,"requests":null,"cost":null},"options":{"lead":"openai:a","fallback":null,"worker":null,"judge":null,"workers":[],"effort":null,"mode":"never","sandbox":"copy","network":"sites",' +
      '"allowedSites":[],"sandboxLimits":null,"dangerousCommands":null,"maxTasks":3,"memory":"own","search":false,"timeCounts":"wall"}}';
    const { id, folder } = place(start());
    createRecord(LOOPS, id, start());
    expect(text(folder)).toBe(`${line}\n`);
    expect(loop(folder).start).toEqual(JSON.parse(line));
    expect(changed((row) => (row.repeat.typed = []))).toThrow("line 1: repeat.typed is not known");
  });

  it("holds a server entry added to the file by hand to be a record that cannot be read", () => {
    expect(changed((row) => (row.options.mcpServers = []))).toThrow("options.mcpServers is not known");
  });
});

describe("a loop's record: what it adds up to", () => {
  // R7: the figures are the budget's own. Each case is done on a live budget and written as rows.
  it("gives the same figures as a live budget that did the same things, with and without a dollar limit", () => {
    for (const cost of [100 * D, undefined]) {
      const budget = new Budget({ limits: { time: 1000, ...(cost && { cost }) }, now: () => 0, setTimer: () => 0, clearTimer: () => {} });
      const folder = record(start(), RUNNING);
      let id = 0;
      const request = (...charges: Charge[]) => {
        budget.takeRequest();
        addRow(folder, sent(`q${++id}`));
        addRow(folder, settled(`q${id}`, ...charges.map(chargeUnits)));
        for (const c of charges) budget.settle(c);
      };
      const key = (how: ClaudeEnd, written = true) => {
        const s = budget.startClaude("t1", "key");
        if ("refused" in s) throw new Error(`refused: ${s.refused}`);
        addRow(folder, { row: "aside", id: `s${++id}`, task: "t1", cap: s.cap ?? null, time: 0 });
        if (written) addRow(folder, { row: "outcome", id: `s${id}`, end: keyEndUnits(how, s.cap) ?? "never started", time: 0 });
        s.end(how);
        if (cost) budget.set("cost", budget.snapshot().cost.used + 100 * D); // room for the next one
      };
      request({ usd: 1.5e-9 }); // a fraction of a unit
      request({ usd: "1" }); // a malformed cost
      request({ units: 7 }, { usd: 0.25 }); // a declined fallback with its own charge
      request();
      key({ usd: 2 });
      key("never started");
      key("lost");
      key({ usd: -1 });
      key("lost", false); // the process died before its outcome
      const { requests, cost: money, unknown, counted } = budget.snapshot();
      const { used } = loop(folder);
      expect(used).toEqual({ requests: requests.used, units: money.used, unknown, time: 0, counted });
      expect(unknown).toBe(cost ? 1 : 4);
      expect(new Budget({ used }).snapshot()).toMatchObject({ requests, unknown, counted, cost: { used: money.used } });
    }
  });

  it("counts a request with no settled row as one unknown charge, or as none when it could cost nothing", () => {
    expect(folded(start(), RUNNING, sent("a")).used).toMatchObject({ requests: 1, units: 0, unknown: 1 });
    expect(folded(start(), RUNNING, sent("a", true)).used).toMatchObject({ requests: 1, units: 0, unknown: 0 });
  });

  it("counts a key task with no outcome row as its whole sum, under the task's own id, or as one unknown charge", () => {
    const aside = (cap: number | null): Later => ({ row: "aside", id: "s1", task: "t4", cap, time: 0 });
    expect(folded(start(), RUNNING, aside(6)).used).toMatchObject({ units: 6, unknown: 0, counted: [{ id: "t4", units: 6 }] });
    expect(folded(start(), RUNNING, aside(null)).used).toMatchObject({ units: 0, unknown: 1, counted: [] });
  });

  it("takes the time of the last row that gives one", () => {
    expect(folded(start(), RUNNING, { row: "time", time: 40 }, { row: "ended", how: "stopped", time: 50 }).used.time).toBe(50);
  });

  it("adds a round's totals once, though a second row names the round", () => {
    const used = { requests: 2, units: 3, unknown: 1, time: 4, counted: [{ id: "t1", units: 3 }] };
    const row = totals("r1", "finished", { used, time: 10 });
    const got = folded(timer({ rounds: 5 }), RUNNING, begun(1, "r1"), row, row);
    expect(got).toMatchObject({ used: { ...used, time: 10 }, roundsUsed: 1, nextRound: 2 });
    expect(got.totals).toHaveLength(1);
  });

  it("gives what is left of each limit, never below zero, and none where there is no limit", () => {
    const rows = [RUNNING, begun(1), sent("a"), settled("a", 5), CHECK, checked(1, 30)];
    expect(folded(start({ rounds: 3, time: 100, requests: 4, cost: 25 }), ...rows).left).toEqual({ rounds: 2, time: 70, requests: 3, cost: 20 });
    expect(folded(start({ rounds: 1, time: 30, requests: 1, cost: 5 }), ...rows).left).toEqual({ rounds: 0, time: 0, requests: 0, cost: 0 });
    expect(folded(start({ time: 20, cost: 4 }), ...rows).left).toEqual({ rounds: null, time: 0, requests: null, cost: 0 });
  });

  it("goes by the limits a resume put in force", () => {
    const again: Later = { row: "running again", limits: { ...NO_LIMITS, rounds: 4, requests: 9 }, time: 0 };
    const got = folded(start({ rounds: 1 }), RUNNING, begun(1), CHECK, checked(1), again);
    expect(got).toMatchObject({ limits: again.limits, left: { rounds: 3, time: null, requests: 9, cost: null } });
  });

  it("is on hold with a cost limit and an unknown charge, whatever the rounds limit, until time or requests are limited", () => {
    const rows = [RUNNING, sent("a"), settled("a", "unknown")];
    const hold = (limits: Partial<LoopLimits>) => folded(start(limits), ...rows).onHold;
    expect([hold({ cost: D }), hold({ cost: D, rounds: 5 })]).toEqual([true, true]);
    expect([hold({ cost: D, requests: 5 }), hold({ cost: D, time: 5 }), hold({ rounds: 5 })]).toEqual([false, false, false]);
    expect(folded(start({ cost: D }), RUNNING, sent("a"), settled("a", 1)).onHold).toBe(false);
    const again: Later = { row: "running again", limits: { ...NO_LIMITS, cost: D, requests: 5 }, time: 0 };
    expect(folded(start({ cost: D }), ...rows, again).onHold).toBe(false);
  });
});

describe("a loop's record: its state after each row", () => {
  it("follows an until-done loop, cut after each row", () => {
    const folder = record(start({ rounds: 5 }));
    const now = () => {
      const { state, roundsUsed, nextRound, ended } = loop(folder);
      return [state, roundsUsed, nextRound, ended];
    };
    expect(now()).toEqual(["starting", 0, 1, "cutOff"]);
    for (const [row, want] of [
      [RUNNING, ["unfinished", 0, 1, "cutOff"]],
      [begun(1), ["unfinished", 0, 1, "cutOff"]],
      [sent("a"), ["unfinished", 0, 1, "cutOff"]],
      [settled("a", 1), ["unfinished", 0, 1, "cutOff"]],
      [CHECK, ["unfinished", 0, 1, "cutOff"]],
      [{ row: "check interrupted", how: "stopped", time: 1 }, ["unfinished", 0, 1, "cutOff"]],
      [{ row: "ended", how: "stopped", time: 1 }, ["unfinished", 0, 1, "stopped"]],
      [{ row: "running again", limits: { ...NO_LIMITS, rounds: 5 }, time: 1 }, ["unfinished", 0, 1, "cutOff"]],
      [begun(1), ["unfinished", 0, 1, "cutOff"]], // again under its number
      [CHECK, ["unfinished", 0, 1, "cutOff"]],
      [checked(2), ["unfinished", 1, 2, "cutOff"]],
      [begun(2), ["unfinished", 1, 2, "cutOff"]],
      [CHECK, ["unfinished", 1, 2, "cutOff"]],
      [checked(0), ["finished", 2, 3, "cutOff"]],
      [{ row: "time", time: 2 }, ["finished", 2, 3, "cutOff"]], // whatever follows
    ] as [Later, unknown[]][]) {
      addRow(folder, row);
      expect([row.row, now()]).toEqual([row.row, want]);
    }
  });

  // For the first prompt of a loop carried on, which tells of it only while the model has not been told: a round's prompt
  // tells it, and may have been sent once the round is begun (answers.md item 301).
  it("says how the last check failed and what it printed, until the next round is begun", () => {
    const folder = record(start({ rounds: 5 }));
    const said = { check: { code: 1 }, output: "2 failed\n" };
    const again: Later = { row: "running again", limits: { ...NO_LIMITS, rounds: 6 }, time: 1 };
    for (const [row, want] of [
      [RUNNING, null],
      [begun(1), null],
      [CHECK, null],
      [checked(1), { check: { code: 1 } }],
      [printed("2 failed\n"), said],
      [{ row: "ended", how: "rounds", time: 1 }, said],
      [again, said], // and cut off before a round
      [again, said],
      [begun(2), null],
      [CHECK, null],
      [{ row: "check interrupted", how: "stopped", time: 1 }, null], // nor told of round 1's again
      [begun(2), null],
      [CHECK, null],
      [{ row: "check ended", result: { signal: "SIGTERM" }, time: 1 }, { check: { signal: "SIGTERM" } }],
      [printed(""), { check: { signal: "SIGTERM" }, output: "" }],
      [begun(3), null],
      [CHECK, null],
      [checked(0), null],
    ] as [Later, LoopState["lastCheck"]][]) {
      addRow(folder, row);
      expect([row, loop(folder).lastCheck]).toStrictEqual([row, want]);
    }
  });

  it("uses a round whose check a signal ended, and takes a check that never began and was cut by a limit", () => {
    expect(folded(start(), RUNNING, begun(1), CHECK, { row: "check ended", result: { signal: "SIGKILL" }, time: 0 })).toMatchObject({ state: "unfinished", roundsUsed: 1 });
    expect(folded(start(), RUNNING, begun(1), { row: "check interrupted", how: "cost", time: 0 })).toMatchObject({ state: "unfinished", roundsUsed: 0 });
  });

  it("leaves an until-done loop that ran out of rounds, or of any limit, unfinished", () => {
    const got = folded(start({ rounds: 1, requests: 1 }), RUNNING, begun(1), sent("a"), settled("a"), CHECK, checked(1), { row: "ended", how: "rounds", time: 0 });
    expect(got).toMatchObject({ state: "unfinished", ended: "rounds", left: { rounds: 0, requests: 0 } });
  });

  it("finishes a timer loop when its rounds are used up, also when the last failed or was stuck", () => {
    for (const how of ["finished", "failed", "stuck"] as const) {
      const got = folded(timer({ rounds: 2 }), RUNNING, begun(1, "r1"), totals("r1", "finished"), begun(2, "r2"), totals("r2", how));
      expect([how, got.state, got.roundsUsed]).toEqual([how, "finished", 2]);
    }
    const cut = folded(timer({ rounds: 2 }), RUNNING, begun(1, "r1"), totals("r1", "finished"), begun(2, "r2"), totals("r2", "time"));
    expect([cut.state, cut.roundsUsed, cut.nextRound]).toEqual(["unfinished", 1, 2]);
  });

  it("uses a timer round only when it ended by itself", () => {
    const all: Record<RoundHow | "notStarted" | "noResult", number> = {
      finished: 1, failed: 1, stuck: 1, time: 0, requests: 0, cost: 0, unknown: 0, free: 0, local: 0, noRequest: 0, stopped: 0,
      loopGone: 0, notWritten: 0, notStarted: 0, noResult: 0,
    };
    for (const [how, want] of Object.entries(all)) {
      const got = folded(timer({ rounds: 5 }), RUNNING, begun(1, "r1"), totals("r1", how as TotalsRow["how"]));
      expect([how, got.roundsUsed, got.nextRound, got.totals[0]!.how]).toEqual([how, want, want + 1, how]);
    }
  });

  it("names a timer round with no totals row, and is not finished while there is one", () => {
    const got = folded(timer({ rounds: 1 }), RUNNING, begun(1, "r1"), totals("r1", "stopped"), begun(1, "r2"), totals("r2", "finished"), begun(2, "r3"));
    expect([got.state, got.roundsUsed, got.uncounted]).toEqual(["unfinished", 1, ["r3"]]);
    expect(folded(timer(), RUNNING, begun(1, "r1"), begun(1, "r2"), totals("r2", "finished")).uncounted).toEqual(["r1"]);
  });

  it("counts each of many rounds once, in order, whatever came between a totals row and its repeat, and names each with none", () => {
    const row = (id: string, requests: number) => totals(id, "finished", { used: { ...NOTHING, requests } });
    const got = folded(timer({ rounds: 9 }), RUNNING, begun(1, "r1"), begun(1, "r2"), row("r2", 2), begun(2, "r3"), row("r3", 4), row("r2", 50), begun(3, "r4"),
      begun(3, "r5"), row("r5", 8), row("r3", 50), row("r2", 50));
    expect(got.totals.map((t) => [t.id, t.used.requests])).toEqual([["r2", 2], ["r3", 4], ["r5", 8]]);
    expect([got.uncounted, got.roundsUsed, got.used.requests]).toEqual([["r1", "r4"], 3, 14]);
  });

  it("finishes a timer loop whose limit is used up after a round that ended by itself, not after one cut short", () => {
    for (const [limits, used] of [
      [{ requests: 2 }, { ...NOTHING, requests: 2 }],
      [{ cost: 5 }, { ...NOTHING, units: 6 }],
    ] as const) {
      const after = (how: TotalsRow["how"]) => folded(timer(limits), RUNNING, begun(1, "r1"), totals("r1", how, { used })).state;
      expect([after("finished"), after("failed"), after("stuck"), after("requests"), after("noResult")]).toEqual([
        "finished", "finished", "finished", "unfinished", "unfinished",
      ]);
    }
  });

  it("finishes a timer loop by a time row at or past its limit, when its last round ended by itself", () => {
    const rows = (how: TotalsRow["how"]) => [RUNNING, begun(1, "r1"), totals("r1", how, { time: 40 })] as const;
    for (const time of [100, 101]) {
      const at: Later = { row: "time", time };
      expect(folded(timer({ time: 100 }), ...rows("finished"), at).state).toBe("finished");
      expect(folded(timer({ time: 100 }), ...rows("time"), at).state).toBe("unfinished");
    }
    expect(folded(timer({ time: 100 }), ...rows("finished"), { row: "time", time: 99 }).state).toBe("unfinished");
    expect(folded(timer({ time: 100 }), ...rows("finished")).state).toBe("unfinished");
    expect(folded(timer({ time: 100 }), ...rows("time")).state).toBe("unfinished");
    expect(folded(timer({ time: 100 }), RUNNING, { row: "time", time: 100 }).state).toBe("unfinished"); // no round ran
  });
});

describe("a round's record", () => {
  it("gives what the round was handed, spent, chose and said, row by row", () => {
    const first = handed();
    const folder = record(first);
    const want = { handed: first, pid: null as number | null, used: NOTHING as object, wait: null as object | null, ended: null as object | null, closed: false };
    expect(readRound(folder)).toEqual(want);
    for (const [row, change] of [
      [{ row: "began", pid: 12, time: 0 }, { pid: 12 }],
      [{ row: "sent", id: "a", free: false, time: 5 }, { used: { ...NOTHING, requests: 1, unknown: 1, time: 5 } }],
      [{ row: "settled", id: "a", charges: [4, 3], time: 6 }, { used: { ...NOTHING, requests: 1, units: 7, time: 6 } }],
      [{ row: "wait", wait: 700_000, note: "first", time: 6 }, { wait: { wait: 700_000, note: "first" } }],
      [{ row: "wait", wait: 800_000, note: null, time: 6 }, { wait: { wait: 800_000, note: null } }], // a later one replaces it
      [{ row: "round ended", how: "stuck", reason: "no access", time: 6 }, { ended: { how: "stuck", reason: "no access" } }],
      [{ row: "closed" }, { closed: true }],
    ] as [Later, object][]) {
      addRow(folder, row);
      Object.assign(want, change);
      expect([row.row, readRound(folder)]).toEqual([row.row, want]);
    }
  });

  it("is never handed a limit with nothing left, nor its options in part", () => {
    const made = (more: object) => () => record(handed(more));
    expect(made({ limits: { time: null, requests: 0, cost: null } })).toThrow("limits.requests is not valid");
    const { network: _, ...rest } = handed().options;
    expect(made({ options: rest })).toThrow("options.network is missing");
    expect(made({ range: null, note: null, limits: { time: null, requests: null, cost: null } })).not.toThrow();
  });

  it("cannot be read without what the loop had used before the round, nor with part of it", () => {
    const { before, ...rest } = handed();
    const { unknown: _, ...part } = before;
    const folder = record(handed());
    for (const [bad, why] of [[rest, "before is missing"], [{ ...rest, before: part }, "before.unknown is missing"]] as const) {
      put(folder, `${JSON.stringify(bad)}\n`);
      expect(() => readRound(folder)).toThrow(`line 1: ${why}`);
      expect(() => record(bad as HandedRow)).toThrow(`cannot be written: ${why}`);
    }
  });
});

// Release 13a, part 2a: the moment the loop's time limit ends, a clock reading, handed over with real clock time.
describe("a round's record: the deadline it is handed", () => {
  const WORKING = { ...handed().options, timeCounts: "working" as const };
  const NO_TIME = { time: null, requests: 2, cost: null };

  it("reads back, and as none, also beside a time limit in real clock time", () => {
    for (const more of [
      { deadline: 1_800_000_000_000 }, { deadline: null }, { deadline: null, options: WORKING }, { deadline: null, limits: NO_TIME },
    ]) {
      const first = handed(more);
      expect(round(record(first)).handed).toEqual(first);
    }
  });

  it.each<[string, object, string]>([
    ["left out", { deadline: undefined }, "missing"],
    ["no clock reading", { deadline: 1.5 }, "not valid"],
    ["there with no time limit", { deadline: 1_800_000_000_000, limits: NO_TIME }, "not valid"],
    ["there with time counted as working time", { deadline: 1_800_000_000_000, options: WORKING }, "not valid"],
  ])("cannot be read when it is %s, nor be written", (_, more, why) => {
    const folder = record(handed());
    const bad = { ...handed(), ...more } as HandedRow;
    put(folder, `${JSON.stringify(bad)}\n`); // which leaves out an undefined field
    expect(() => readRound(folder)).toThrow(`line 1: deadline is ${why}`);
    expect(() => record(bad)).toThrow("cannot be written: deadline is not valid");
  });
});

describe("a loop's record: who can read it", () => {
  // Whether an account other than this user has an entry in a path's permissions (Windows), or any right to it.
  const others = (p: string): boolean => {
    if (process.platform !== "win32") return (statSync(p).mode & 0o077) !== 0;
    const script =
      "$ErrorActionPreference = 'Stop'; $sid = [System.Security.Principal.SecurityIdentifier]; $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
      "@((Get-Acl -LiteralPath $env:P).GetAccessRules($true, $true, $sid) | Where-Object { $_.IdentityReference.Value -ne $me }).Count";
    const env = { ...commandEnv(), P: p };
    return execFileSync(system32("WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", env }).trim() !== "0";
  };

  // Its own limit: 3.4 times, the rule in vitest.config.ts, of the 8,319 ms it took on CI's Windows machine (release
  // 13a's first CI run).
  it("keeps the project's loops private to the user, though a lock was made there first, and a round made by another process", () => {
    const loops = loopsDir(tempDir("tachi-a-"), tempDir("tachi-data-"));
    const locks = lockFolder(loops, "loop-1");
    const lock = makeAndTake(locks);
    if (lock === "busy") throw new Error("busy");
    try {
      if (process.platform !== "win32") chmodSync(loops, 0o755);
      expect(others(loops)).toBe(true); // as Temp gives it
      createRecord(loops, "loop-1", start());
      createRecord(loops, "loop-1", handed());
      const round2 = roundFolder(loops, "loop-1", "r2");
      const make = "const fs = require('node:fs'); fs.mkdirSync(process.argv[1]); fs.writeFileSync(process.argv[1] + '/record.jsonl', '', { mode: 0o600 })";
      execFileSync(process.execPath, ["-e", make, round2]);
      const all = [loops, recordFile(recordFolder(loops, "loop-1")), recordFile(roundFolder(loops, "loop-1", "r1")), recordFile(round2)];
      // The mode bits of what was made in the open folder stay, but nobody else can go through it to them.
      if (process.platform === "win32") all.push(locks, path.join(locks, "use.lock"));
      expect(all.filter(others)).toEqual([]);
    } finally {
      lock.release();
    }
  }, 29_000);
});

describe("a loop's record: finding and removing", () => {
  // Its own limit: 3.4 times, the rule in vitest.config.ts, of the 5,299 ms it took on CI's Windows machine (release
  // 13a's first CI run).
  it("finds the record of an id in the project that holds it, damaged or not", () => {
    const data = tempDir("tachi-data-");
    const [one, two] = [loopsDir(tempDir("tachi-a-"), data), loopsDir(tempDir("tachi-b-"), data)];
    expect(findRecord("loop-1", data)).toBeUndefined(); // no loops at all
    createRecord(one, "loop-1", start());
    createRecord(two, "loop-2", start());
    expect([findRecord("loop-1", data), findRecord("loop-2", data)]).toEqual([one, two]);
    put(recordFolder(two, "loop-2"), "damaged");
    expect(findRecord("loop-2", data)).toBe(two);
  }, 19_000);

  it("finds none for an unknown id, a folder without a record, the locks' folder, or a name that is a path", () => {
    const data = tempDir("tachi-data-");
    const loops = loopsDir(tempDir("tachi-a-"), data);
    createRecord(loops, "loop-1", start());
    createRecord(loops, "loop-1", handed());
    mkdirSync(recordFolder(loops, "empty"));
    mkdirSync(lockFolder(loops, "loop-1"), { recursive: true });
    writeFileSync(path.join(loops, "locks", "record.jsonl"), "");
    for (const id of ["loop-2", "empty", "locks", "", ".", "..", "./loop-1", "loop-1/rounds/r1", "loop-1\\rounds\\r1"]) {
      expect(findRecord(id, data), id).toBeUndefined();
    }
  });

  // Release 13a, piece 34 of the plan of its part 2b. Tachikoma's own folders may be links, to another disk for one.
  it.each([
    ["the folder of loops", (_: string, data: string) => path.join(data, "loops")],
    ["the project's folder of loops", (loops: string) => loops],
  ])("finds the record while %s is a link, and throws, never saying there is none, while the link's place is away", (_, at) => {
    const data = tempDir("tachi-data-");
    const loops = loopsDir(tempDir("tachi-a-"), data);
    createRecord(loops, "loop-1", start());
    const [link, there, away] = [at(loops, data), path.join(data, "there"), path.join(data, "away")];
    renameSync(link, there);
    symlinkSync(there, link, "junction");
    expect([findRecord("loop-1", data), findRecord("loop-2", data)]).toEqual([loops, undefined]);
    renameSync(there, away);
    for (const id of ["loop-1", "loop-2"]) expect(() => findRecord(id, data)).toThrow(`ENOENT: no such file or directory, scandir '${link}'`);
    renameSync(away, there);
    expect(findRecord("loop-1", data)).toBe(loops);
  });

  it("throws when the folder of loops is there but cannot be listed, and takes a file in it for no project's", () => {
    const data = tempDir("tachi-data-");
    writeFileSync(path.join(data, "loops"), "not a folder");
    expect(() => findRecord("loop-1", data)).toThrow("ENOTDIR");
    const other = tempDir("tachi-data-");
    const loops = loopsDir(tempDir("tachi-a-"), other);
    createRecord(loops, "loop-1", start());
    writeFileSync(path.join(other, "loops", "0"), "a stray file");
    expect([findRecord("loop-1", other), findRecord("loop-2", other)]).toEqual([loops, undefined]);
  });

  it("leaves out a loop's own folder that is a link, though a record is there", () => {
    const data = tempDir("tachi-data-");
    const loops = loopsDir(tempDir("tachi-a-"), data);
    createRecord(loops, "loop-1", start());
    renameSync(recordFolder(loops, "loop-1"), path.join(data, "elsewhere"));
    symlinkSync(path.join(data, "elsewhere"), recordFolder(loops, "loop-1"), "junction");
    expect(existsSync(recordFile(recordFolder(loops, "loop-1")))).toBe(true);
    expect(findRecord("loop-1", data)).toBeUndefined();
  });

  it("removes a record's folder with its rounds, given the held lock, and leaves the locks", () => {
    const loops = loopsDir(tempDir("tachi-a-"), tempDir("tachi-data-"));
    const lock = makeAndTake(lockFolder(loops, "loop-1"));
    if (lock === "busy") throw new Error("busy");
    try {
      createRecord(loops, "loop-1", start());
      createRecord(loops, "loop-1", handed());
      createRecord(loops, "loop-1", handed({ id: "r2" }));
      removeRecord(roundFolder(loops, "loop-1", "r1"), lock);
      expect(readdirSync(path.join(recordFolder(loops, "loop-1"), "rounds"))).toEqual(["r2"]);
      removeRecord(recordFolder(loops, "loop-1"), lock);
      removeRecord(recordFolder(loops, "loop-1"), lock); // gone already: nothing to do
      expect([readdirSync(loops), existsSync(lockFolder(loops, "loop-1"))]).toEqual([["locks"], true]);
    } finally {
      lock.release();
    }
  });
});
