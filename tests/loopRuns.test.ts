// `tachi -p "<prompt>" --until "<command>"` as a user runs it (release 13a plan, step 17), through tests/loopHarness.ts: the
// real command, a stand-in model, and either the sandbox off with a check command of the test's own, or the stand-in Docker's
// scripted check.
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { constants } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { tryLock } from "../src/auth/lock.js";
import { checkOffLine, exitSignals, NEW_SKILL_IN_PRINT } from "../src/clilib.js";
import { type BudgetSnapshot, UNITS_PER_DOLLAR } from "../src/core/budget.js";
import { limitLine, noPriceAtLaunch } from "../src/core/budgetText.js";
import { SETTINGS, settingsDir } from "../src/core/datadir.js";
import { LedgerBlocked } from "../src/core/loopLedger.js";
import { lockFolder, loopsDir, readHolder, recordFolder, roundFolder, roundLockFolder, take } from "../src/core/loopLock.js";
import { type RoundMessage, tidyLoop } from "../src/core/loopOwner.js";
import { addRow, createRecord, type HandedRow, readLoop, readRound, recordFile, type SafetyOptions } from "../src/core/loopRecord.js";
import {
  carriedOnPrompt, carryingOn, checkFailedPrompt, checkLine, conversationNotSaved, COPY_IN_USE, copyInUse, costAlone, FREE_REQUEST, keptCopyNotUsed, keptCopyOf, type LastCheck, LOOP_IN_PRINT,
  containerStays, lockInUse, LOOP_USAGE, loopFinished, loopInUse, loopNotStarted, mergeOutstanding, mergeUnchecked, NEEDS_COMMAND,
  NEEDS_LIMIT, NO_LOOPS, noRequest, noResult, noSuchLoop, noLeadNow, noteBefore, nothingLeft, notFinished, ONLY_WITH_PRINT, recordNotRead, recordNotWritten, roundLine, roundsRanOut, sandboxStays, savedModelGone, sessionInUse, sessionOpen, STARTS_NEW,
  STILL_FAILS, stuckLine, UNTIL_AND_EVERY, waitSet,
} from "../src/core/loopText.js";
import { visible } from "../src/core/permissions.js";
import { openSession, sessionPaths, sessionsDir } from "../src/core/sessions.js";
import { closeRound, countRound, makeRound } from "../src/core/timerLoop.js";
import { mergeUnderWay, mergeUndone } from "../src/core/writerText.js";
import { onPath } from "../src/exec/env.js";
import { FIGURES } from "../src/memory/hub.js";
import type { OsLock } from "../src/memory/oslock.js";
import { when } from "../src/sandbox/copies.js";
import { alive } from "../src/sandbox/executor.js";
import { NOT_INSTALLED, NOT_RUNNING } from "../src/sandbox/image.js";
import { backupsPlace, checkMerge, writeMerge } from "../src/sandbox/merge.js";
import { inMergeLock } from "../src/sandbox/mergeLock.js";
import { startLog } from "../src/sandbox/mergeLog.js";
import { CASE_REFUSED } from "../src/sandbox/mounts.js";
import { holdLine } from "../src/sandbox/sitesNet.js";
import { MANIFEST } from "../src/sandbox/snapshot.js";
import { writerCopy, writerLock } from "../src/sandbox/writerCopy.js";
import { workerAsModel } from "../src/workers/claudeText.js";
import { NO_PID } from "./helpers.js";
import { harness, LEAD, type Reply, type Request, type Run } from "./loopHarness.js";

const OFF = [...LEAD, "--sandbox", "off", "-p", "fix it"];
const CTRL_C = 128 + constants.signals.SIGINT;
type Harness = Awaited<ReturnType<typeof harness>>;

const inFolder = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
const loops = (h: Harness) => loopsDir(h.proj, h.data);
const records = (h: Harness) => inFolder(loops(h)).filter((name) => name !== "locks");
const locks = (h: Harness) => inFolder(path.join(loops(h), "locks"));
const copies = (h: Harness) => inFolder(path.join(h.data, "copies")).filter((name) => !name.endsWith(".lock"));
// The one loop a run left, as its record reads.
const left = (h: Harness) => {
  expect(records(h)).toHaveLength(1);
  const id = records(h)[0]!;
  const state = readLoop(recordFolder(loops(h), id));
  if (state === "missing") throw new Error("no record");
  return { id, state };
};
const lines = (text: string) => text.split("\n").filter(Boolean);
const failed = (n: number, max: number, code: number) => checkLine(n, max, { code });
// The line as the wait for a timer loop's round `n` begins, whatever its time.
const waitLine = (n: number) => expect.stringMatching(`^Waiting: round ${n} starts at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\\.$`) as string;
// A loop's lines without those of its waits, where the interval is so short that a round can be due just as its wait would
// begin, which is then not said. Each must come right after the line of the round before.
const unwaited = (said: string[]) =>
  said.filter((line, i) => {
    const n = Number(/^Waiting: round (\d+) starts at \d{4}-\d\d-\d\d \d\d:\d\d\.$/.exec(line)?.[1] ?? 0);
    if (n) expect(said[i - 1]).toMatch(new RegExp(`^Round ${n - 1}( of \\d+)?: `));
    return !n;
  });

// A check command of this computer's own, for the sandbox off: its Nth run prints its number and ends with the Nth of these
// codes. Node is named by its full path, as the harness gives an empty PATH.
function hostCheck(h: Harness, ...codes: number[]): string {
  const [script, ran] = [path.join(h.top, "check.mjs"), path.join(h.top, "check-runs")];
  writeFileSync(script, `import { appendFileSync, statSync } from "node:fs";
    appendFileSync(${JSON.stringify(ran)}, ".");
    const n = statSync(${JSON.stringify(ran)}).size;
    console.log("check " + n + " has run");
    process.exitCode = ${JSON.stringify(codes)}[n - 1];`);
  const words = `"${process.execPath}" "${script}"`;
  return process.platform === "win32" ? `& ${words}` : words; // PowerShell's way to run a quoted program
}
const boxCheck = (h: Harness, ...codes: number[]) =>
  h.box("check.json", JSON.stringify({ marker: "CHECK", answers: codes.map((code, i) => ({ code, out: `check ${i + 1} has run\n` })) }));

// The pretend user's settings file.
const settings = (h: Harness, given: object) => {
  mkdirSync(settingsDir(h.home));
  writeFileSync(path.join(settingsDir(h.home), SETTINGS), JSON.stringify(given));
};
// The files anywhere under this folder that hold these words.
const holding = (folder: string, words: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(path.join(e.parentPath, e.name)).includes(words)).map((e) => e.name);

// A module loaded before the program, from its text.
const imported = (text: string) => `data:text/javascript,${encodeURIComponent(text)}`;
// Writes down each time search is told that files may have changed.
const refreshes = (h: Harness) => {
  const file = path.join(h.top, "refreshes");
  const module = imported(`import { appendFileSync } from "node:fs";
    const { Search } = await import(process.env.TACHI_TEST_BUILD + "search/search.js");
    Search.prototype.refresh = () => appendFileSync(${JSON.stringify(file)}, ".");`);
  return { module, count: () => (existsSync(file) ? readFileSync(file, "utf8").length : 0) };
};
// Gives the process this signal's event once, when `send` is called, as hold.mjs gives Ctrl-C's: Windows cannot send a child
// Ctrl+Break or a closed window, and its kill would run no handler. With SIGINT it is a press beside the harness's one.
// `outlived`: the signal's handlers have all run, and none ended the process.
const signal = (h: Harness, sig: NodeJS.Signals) => {
  const [file, after] = [path.join(h.top, "signal"), path.join(h.top, "signal-outlived")];
  const module = imported(`import { existsSync, writeFileSync } from "node:fs";
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(file)})) return;
      clearInterval(timer);
      process.emit(${JSON.stringify(sig)}, ${JSON.stringify(sig)});
      writeFileSync(${JSON.stringify(after)}, "");
    }, 20);
    timer.unref();`);
  return { module, send: () => writeFileSync(file, ""), outlived: () => existsSync(after) };
};
// A file where this folder should be, so nothing can be made in it.
const blocked = (folder: string) => {
  mkdirSync(path.dirname(folder), { recursive: true });
  writeFileSync(folder, "in the way");
};
// The error an approved line gives, once the rest of the text is found to be that line.
const errorIn = (text: string | undefined, line: (error: string) => string) => {
  const [before, after] = line("|").split("|") as [string, string];
  const error = text?.slice(before.length, -after.length) ?? "";
  expect(text).toBe(line(error));
  return error;
};
// How often stderr has this line, which holds an error, by the words before the error.
const said = (r: Run, line: (error: string) => string) => r.stderr().split(line("|").split("|")[0]!).length - 1;
const requestsRanOut = (n: number) => limitLine("requests", { requests: { used: n, max: n } } as BudgetSnapshot, "working", true);
const TOTALS = ["Time: ", "Requests: ", "Cost: "].map((start) => expect.stringMatching(`^${start}`) as string); // said after a limit
// A SubagentStart hook that lets one subagent go on at once and holds every other back until `go` is called. It ends by itself
// once the test's folder is gone. `hooks`: more of the test's own.
const holdSubagents = (h: Harness, hooks: object = {}) => {
  const [script, first, go] = ["hold-subagents.mjs", "first-subagent", "go"].map((name) => path.join(h.top, name)) as [string, string, string];
  writeFileSync(script, `import { existsSync, writeFileSync } from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    const [first, go, top] = ${JSON.stringify([first, go, h.top])};
    let held = false;
    try { writeFileSync(first, "", { flag: "wx" }); } catch { held = true; }
    while (held && !existsSync(go) && existsSync(top)) await sleep(20);`);
  settings(h, { hooks: { ...hooks, SubagentStart: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] } });
  return () => writeFileSync(go, "");
};
const helper = (task: string) => ({ name: "delegate", args: { description: task, task } });
const checksRun = (h: Harness) => (existsSync(path.join(h.top, "check-runs")) ? readFileSync(path.join(h.top, "check-runs"), "utf8").length : 0);
// The model reads a file, so its turn goes on to another request.
const READS: Reply = { tools: [{ name: "read_file", args: { path: "notes.txt" } }] };
// The words of a request's last message.
const lastText = (request: Request) => {
  const { content } = request.messages.at(-1)!;
  return typeof content === "string" ? content : (content as { text?: string }[]).map((p) => p.text ?? "").join("\n");
};

describe("a -p loop", { timeout: 60_000 }, () => {
  it("until: the check passes after the second round", async () => {
    const h = await harness();
    const check = hostCheck(h, 3, 0);
    const told = refreshes(h);
    const r = h.tachi([...OFF, "--until", check, "--max-rounds", "5"], { imports: [told.module] });
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([0, "done\ndone\n", [failed(1, 5, 3), checkLine(2, 5, "passed")]]);
    expect(h.sent).toHaveLength(2);
    expect(lastText(h.sent[0]!)).toContain("fix it");
    expect(lastText(h.sent[1]!).replaceAll("\r\n", "\n")).toContain(checkFailedPrompt(visible(check), { code: 3 }, "check 1 has run\n"));
    expect([records(h), locks(h).length]).toEqual([[], 1]);
    expect(told.count()).toBe(2); // the check is a command, and may have changed files
  });

  it("until: no limit", async () => {
    const h = await harness();
    const r = h.tachi([...LEAD, "--until", "CHECK it", "-p", "fix it"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${NEEDS_LIMIT}\n`]);
    expect([h.sent.length, inFolder(loops(h)), copies(h)]).toEqual([0, [], []]);
  });

  it("until: without -p", async () => {
    const h = await harness();
    const r = h.tachi([...LEAD, "--until", "CHECK it", "--max-rounds", "1"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${ONLY_WITH_PRINT}\n`]);
  });

  // The session's last line is torn: opening it would lock it, and mend it with a line of its own.
  it("until: with -r", async () => {
    const h = await harness();
    const folder = sessionsDir(h.proj, h.data);
    const file = path.join(folder, "held.jsonl");
    const start = { t: "start", at: "2026-12-22T00:00:00.000Z", v: 1, id: "held", project: "p", lead: "openai:lead", version: "0.8.0", print: true, system: "Saved.", tools: [] };
    const text = `${JSON.stringify(start)}\n{"t":"message"`;
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, text);
    const r = h.tachi([...OFF, "-r", "held", "--until", hostCheck(h, 0), "--max-rounds", "1"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${STARTS_NEW}\n`]);
    expect([readFileSync(file, "utf8"), readdirSync(folder), h.sent.length]).toEqual([text, ["held.jsonl"], 0]);
  });

  it("until: a blank check command", async () => {
    const h = await harness();
    const r = h.tachi([...OFF, "--until", "  ", "--max-rounds", "1"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${NEEDS_COMMAND}\n`]);
    expect([h.sent.length, inFolder(loops(h))]).toEqual([0, []]); // no loop's lock either, which a passed loop leaves
  });

  it("until: /new-skill as the prompt", async () => {
    const h = await harness();
    const r = h.tachi([...LEAD, "-p", "/new-skill a skill for deploys", "--until", "CHECK it", "--max-rounds", "1"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${NEW_SKILL_IN_PRINT}\n`]);
    expect([h.sent.length, inFolder(loops(h)), copies(h), inFolder(sessionsDir(h.proj, h.data))]).toEqual([0, [], [], []]);
  });

  // Whether a skill has the name is read from the real folders by the launch, whatever kind of run it is.
  const loopSkill = (h: Harness, more = "") => {
    const skill = path.join(settingsDir(h.home), "skills", "loop");
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), `---\nname: loop\ndescription: Loop\n${more}---\nCount the red kites over $ARGUMENTS.\n`);
  };
  it("-p: /loop is refused", async () => {
    const h = await harness();
    for (const args of [
      ["-p", "/loop --every 30m check it"],
      ["-p", " /LOOP check it", "--until", "CHECK it", "--max-rounds", "1"],
      ["-p", "/loop", "--every", "1s", "--max-rounds", "1"],
    ]) {
      const r = h.tachi([...LEAD, ...args]);
      expect([await r.closed, r.stdout(), r.stderr()], args.join(" ")).toEqual([1, "", `${LOOP_IN_PRINT}\n`]);
      expect([h.sent.length, inFolder(h.data)], args.join(" ")).toEqual([0, []]); // so no loop's record or lock, copy or session
    }
    loopSkill(h, "user-invocable: false\n"); // one the user may not type
    const r = h.tachi([...LEAD, "-p", "/loop the hill"]);
    expect([await r.closed, r.stdout(), r.stderr(), h.sent.length]).toEqual([1, "", `${LOOP_IN_PRINT}\n`, 0]);
  });

  it("-p: /loop with a skill of that name runs the skill", async () => {
    const h = await harness();
    loopSkill(h);
    const r = h.tachi([...LEAD, "-p", "/loop the hill"]);
    expect([await r.closed, r.stdout(), r.stderr(), h.sent.length]).toEqual([0, "done\n", "", 1]);
    expect(lastText(h.sent[0]!)).toContain("Count the red kites over the hill.");
  });

  // Ollama's address is a server of the test's own, so a launch that asked for it would be seen, and no real one is reached.
  it("until: a cost limit alone with a local model", async () => {
    const h = await harness();
    const asked: string[] = [];
    const ollama = http.createServer((req, res) => {
      asked.push(req.url!);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => ollama.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void ollama.close());
    settings(h, { ollamaServer: { address: `http://127.0.0.1:${(ollama.address() as AddressInfo).port}` } });
    const r = h.tachi(["--lead", "ollama:x", "--no-memory", "--sandbox", "off", "-p", "fix it", "--until", hostCheck(h, 0), "--max-cost", "1"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${costAlone("--max-cost", "ollama:x")}\n`]);
    expect([asked, inFolder(loops(h))]).toEqual([[], []]); // nor a loop's lock, which a late refusal leaves
  });

  // The model asks for a command, which `ask` and `project` would have put to the user, and `auto` to its judge.
  it("until: nothing named", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [{ name: "shell", args: { command: "echo hi" } }] } : { text: "done" }));
    boxCheck(h, 1);
    const r = h.tachi([...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"]);
    expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([
      `Copying ${h.proj} for the sandbox...`, "Starting the sandbox...", expect.stringContaining(`Sandbox: copy of ${h.proj} (1 file, `),
      failed(1, 1, 1), roundsRanOut(1), `Changes kept for review: tachi review ${id}`, notFinished(id, "rounds"),
    ]);
    expect(h.calls().filter((c) => c[0] === "exec" && c.at(-1) === "echo hi")).toHaveLength(1);
    expect([copies(h), state.start.options]).toEqual([[id], expect.objectContaining({ sandbox: "copy", mode: "never" })]);
  });

  // The model asks to write a file, which `ask` puts to the user: with -p nobody is there, so it is declined, and said.
  it("until: --sandbox off", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [{ name: "write_file", args: { path: "new.txt", content: "new" } }] } : { text: "done" }));
    const r = h.tachi([...OFF, "--until", hostCheck(h, 1), "--max-rounds", "1"]);
    expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([
      expect.stringContaining("declined, nobody to ask in -p mode"), failed(1, 1, 1), roundsRanOut(1), notFinished(id, "rounds"),
    ]);
    expect(readdirSync(h.proj)).toEqual(["notes.txt"]);
    expect([copies(h), h.calls(), state.start.options]).toEqual([[], [], expect.objectContaining({ sandbox: "off", mode: "ask" })]);
  });

  // Of the settings, only the options a loop is carried on with are saved, never a key or a server's entry (R9).
  it("until: the saved options", async () => {
    const h = await harness();
    settings(h, {
      worker: "openai:helper", allowedSites: ["example.com", "example.org:8443"], sandboxLimits: { memory: "2g", cpus: 2 },
      dangerousCommands: { add: ["made-up destroy"], off: ["installing software"] }, memory: false,
      mcpServers: { far: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { "X-Key": "header-marker" } } },
    });
    boxCheck(h, 1);
    const r = h.tachi(["--lead", "openai:lead", "-p", "prompt-marker", "--until", "CHECK it", "--max-rounds", "1"], { env: { OPENAI_API_KEY: "key-marker" } });
    expect(await r.closed).toBe(3);
    expect(left(h).state.start.options).toMatchObject({
      worker: "openai:helper", allowedSites: [{ name: "example.com", port: 443 }, { name: "example.org", port: 8443 }],
      sandboxLimits: { memory: "2g", cpus: 2, pids: null },
      dangerousCommands: { add: ["made-up destroy"], off: ["installing software"] }, memory: "off", fallback: null,
    });
    const found = ["prompt-marker", "key-marker", "header-marker"].map((marker) => holding(loops(h), marker));
    expect(found).toEqual([["record.jsonl"], [], []]); // the first shows that a marker there is found
  });

  it("until: the rounds limit", async () => {
    const h = await harness();
    boxCheck(h, 1, 1);
    const told = refreshes(h);
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-n", " mine ", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "2"], { imports: [told.module] });
    expect([await r.closed, r.stdout()]).toEqual([3, "done\ndone\n"]);
    const { id, state } = left(h);
    expect(lines(r.stderr()).slice(-5)).toEqual([
      failed(1, 2, 1), failed(2, 2, 1), roundsRanOut(2), `Changes kept for review: tachi review ${id}`, notFinished(id, "rounds"),
    ]);
    expect(copies(h)).toEqual([id]); // though nothing changed in it
    expect(state).toMatchObject({ state: "unfinished", ended: "rounds", roundsUsed: 2, used: { requests: 2 } });
    expect(state.start).toMatchObject({
      name: "mine", prompt: "fix it", repeat: { until: "CHECK it" }, limits: { rounds: 2, time: null, requests: null, cost: null },
      options: { lead: "openai:lead", mode: "never", sandbox: "copy", memory: "off" },
    });
    const starts = h.calls().filter((c) => c[0] === "run");
    expect(starts).toHaveLength(1);
    expect(starts[0]![starts[0]!.indexOf("--name") + 1]).toBe(`tachikoma-loop-${id}`);
    const checks = h.calls().filter((c) => c[0] === "exec" && c.at(-1) === "CHECK it");
    expect(checks.map((c) => c[c.indexOf("-w") + 1])).toEqual(["/work", "/work"]); // in the box's folder, the copy
    expect(told.count()).toBe(0); // the index never follows the copy
  });

  it("until: the model reports it is stuck and the check still fails", async () => {
    const h = await harness(() => ({ tools: [{ name: "report_stuck", args: { reason: "no way in" } }] }));
    const r = h.tachi([...OFF, "--until", hostCheck(h, 1), "--max-rounds", "3"]);
    expect(await r.closed).toBe(4);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([stuckLine("no way in"), failed(1, 3, 1), STILL_FAILS, notFinished(id)]);
    expect([h.sent.length, state.ended]).toEqual([1, "stuck"]);
  });

  it("until: a request fails", async () => {
    const h = await harness(() => ({ status: 400 }));
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "3"]);
    expect(await r.closed).toBe(1);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([expect.stringContaining("the stand-in refused"), notFinished(id)]);
    expect([h.sent.length, state.ended, existsSync(path.join(h.top, "check-runs"))]).toEqual([1, "failed", false]);
  });

  // As in the window (tests/tui/loop.test.ts): the model is told that its subagent failed, and its turn goes on.
  it("until: a subagent's failed request does not end the loop", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [helper("look here")] } : n === 2 ? { status: 400 } : { text: "done" }));
    const r = h.tachi([...OFF, "--until", hostCheck(h, 1, 0), "--max-rounds", "3"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\ndone\n"]);
    expect(lines(r.stderr())).toEqual([expect.stringMatching(/^provider: .*the stand-in refused/), failed(1, 3, 1), checkLine(2, 3, "passed")]);
    expect(lastText(h.sent[2]!)).toContain("t1 failed: ");
    expect([h.sent.length, records(h)]).toEqual([4, []]);
  });

  it("an ordinary run fails when a subagent's request did", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [helper("look here")] } : n === 2 ? { status: 400 } : { text: "done" }));
    const r = h.tachi(OFF);
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([1, "done\n", 3]);
    expect(lines(r.stderr())).toEqual([expect.stringMatching(/^provider: .*the stand-in refused/)]);
  });

  // A step of the shutdown fails after the check passed (answers.md item 57: it must not undo the pass).
  it("until: an error at the closing leaves a passed check passed", async () => {
    const h = await harness();
    const fails = imported(`const { Tasks } = await import(process.env.TACHI_TEST_BUILD + "core/tasks.js");
      Tasks.prototype.finishing = () => Promise.reject(new Error("the closing failed"));`);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "3"], { imports: [fails] });
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([0, "done\n", [checkLine(1, 3, "passed"), "the closing failed"]]);
    expect(records(h)).toEqual([]);
  });

  it("until: --json", async () => {
    const h = await harness();
    const r = h.tachi([...OFF, "--json", "--until", hostCheck(h, 1, 2), "--max-rounds", "2"]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    const events = lines(r.stdout()).map((line) => JSON.parse(line) as { event: string; data: unknown });
    expect(events.filter((e) => e.event === "loop").map((e) => e.data)).toEqual([
      { round: 1, of: 2, check: "failed", code: 1 },
      { round: 2, of: 2, check: "failed", code: 2 },
      { ended: "rounds", resume: id },
    ]);
    expect(events.at(-1)!.event).toBe("loop");
    expect(lines(r.stderr())).toEqual([failed(1, 2, 1), failed(2, 2, 2), roundsRanOut(2), notFinished(id, "rounds")]);
  });

  it("until: Ctrl-C while the model answers", async () => {
    let answer!: (reply: Reply) => void;
    const held = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness(() => held);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "3"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    h.ctrlC();
    expect([await r.closed, r.stdout()]).toEqual([CTRL_C, ""]);
    answer({ text: "late" });
    const { id, state } = left(h);
    expect([state.ended, state.roundsUsed, lines(r.stderr())]).toEqual(["stopped", 0, [notFinished(id)]]);
  });

  // Any deliberate stop is recorded as one; "cut off" is for a crash (answers.md item 41).
  it.each(exitSignals(process.platform))("until: %s while the model answers", async (sig) => {
    const h = await harness(() => new Promise<Reply>(() => {}));
    const { module, send } = signal(h, sig);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "3"], { imports: [module] });
    await h.until(() => expect(h.sent).toHaveLength(1));
    send();
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([128 + constants.signals[sig], "", ""]);
    expect([left(h).state.ended, h.sent.length]).toEqual(["stopped", 1]);
  });

  // The signal's exit waits for search's close, held here until the loop's own end has come and set its exit code, and a
  // Ctrl-C after it, which is a first one: nothing more is sent, and the record, the last event and the exit code all have
  // the signal's stop. The rounds are held at a reply, or have ended for the request limit, the background work then still
  // closing, or the hooks still waited for; a timer keeps the process going, as that work would.
  it.each([
    ["a reply", "", []],
    ["the closing", `const { Tasks } = await built("core/tasks.js");
      Tasks.prototype.finishing = () => new Promise((resolve) => { process.once(sig, resolve); reached(); });`, ["--max-requests", "1"]],
    ["the wait for hooks", `const { Hooks } = await built("hooks/hooks.js");
      Hooks.prototype.asyncEnded = () => new Promise(reached);`, ["--max-requests", "1"]],
  ])("until: a signal in %s stops the loop while its exit waits", async (_, hold, limit) => {
    let answer!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness((n) => (hold || n > 1 ? { text: "done" } : first));
    const sig = exitSignals(process.platform).at(-1)!;
    const { module, send } = signal(h, sig);
    const reached = path.join(h.top, "reached");
    const held = imported(`import { writeFileSync } from "node:fs";
      const built = (name) => import(process.env.TACHI_TEST_BUILD + name);
      const sig = ${JSON.stringify(sig)};
      const reached = () => writeFileSync(${JSON.stringify(reached)}, "");
      const { Search } = await built("search/search.js");
      const { close } = Search.prototype;
      let signals = false; // the next close is the signal's
      process.once(sig, () => (signals = true));
      Search.prototype.close = function () {
        if (!signals) return close.call(this);
        signals = false;
        return new Promise((resolve) => process.once("SIGINT", resolve));
      };
      setInterval(() => {}, 1000);
      ${hold}`);
    const r = h.tachi([...OFF, "--json", "--until", hostCheck(h, 1, 1, 1), "--max-rounds", "3", ...limit], { imports: [module, held] });
    await h.until(() => (hold ? expect(existsSync(reached)).toBe(true) : expect(h.sent).toHaveLength(1)));
    send();
    answer({ text: "late" });
    const last = () => JSON.parse(lines(r.stdout()).at(-1)!) as unknown;
    await h.until(() => expect(last()).toMatchObject({ event: "loop", data: { ended: expect.any(String) } }));
    h.ctrlC();
    const code = await r.closed;
    const { id, state } = left(h);
    expect([code, state.ended, h.sent.length, last()]).toEqual([128 + constants.signals[sig], "stopped", 1, { event: "loop", data: { ended: "stopped", resume: id } }]);
  });

  // Here the signal's exit comes first, the loop's own end being held at the servers' stop, which the exit waits for only
  // so long.
  it("until: a signal in the wait for hooks is recorded as a stop at once", async () => {
    const h = await harness();
    const sig = exitSignals(process.platform).at(-1)!;
    const { module, send } = signal(h, sig);
    const reached = path.join(h.top, "reached");
    const held = imported(`import { writeFileSync } from "node:fs";
      const built = (name) => import(process.env.TACHI_TEST_BUILD + name);
      const [{ Hooks }, { Servers }] = [await built("hooks/hooks.js"), await built("mcp/servers.js")];
      Hooks.prototype.asyncEnded = () => new Promise(() => writeFileSync(${JSON.stringify(reached)}, ""));
      Servers.prototype.stopAll = () => new Promise(() => {});
      setInterval(() => {}, 1000);`);
    const loop = ["--until", hostCheck(h, 1), "--max-rounds", "3", "--max-requests", "1"];
    const r = h.tachi([...OFF, ...loop], { imports: [module, held] });
    await h.until(() => expect(existsSync(reached)).toBe(true));
    send();
    expect([await r.closed, left(h).state.ended]).toEqual([128 + constants.signals[sig], "stopped"]);
  });

  it("until: a signal after the loop's end keeps what ended it", async () => {
    const h = await harness();
    boxCheck(h, 1);
    h.box("hold-stop");
    const sig = exitSignals(process.platform).at(-1)!;
    const { module, send } = signal(h, sig);
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"], { imports: [module] });
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    send();
    expect(await r.closed).toBe(128 + constants.signals[sig]);
    expect(left(h).state.ended).toBe("rounds");
  });

  // Ctrl-C comes the moment the loop's record is made, before anything of the launch listens for it with the sandbox off.
  it("until: Ctrl-C before the loop runs", async () => {
    const h = await harness();
    const press = imported(`import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
      const { renameSync } = fs;
      fs.renameSync = (from, to) => {
        renameSync(from, to);
        if (String(to).endsWith("record.jsonl")) setImmediate(() => process.emit("SIGINT", "SIGINT"));
      };
      syncBuiltinESMExports();`);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "3"], { imports: [press] });
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([CTRL_C, "", ""]);
    expect([h.sent.length, records(h), locks(h).length]).toEqual([0, [], 1]);
  });

  // The merge repair's first step, the listing of the writers' copies, is held for good (R4: the loop's lock and record
  // come before it).
  it("until: the record is there when the merge repair begins", async () => {
    const h = await harness();
    const reached = path.join(h.top, "reached");
    const held = imported(`import { writeFileSync } from "node:fs"; import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";
      const { readdir } = fs;
      fs.readdir = (folder, ...rest) => {
        if (folder !== ${JSON.stringify(path.join(h.data, "writers"))}) return readdir(folder, ...rest);
        writeFileSync(${JSON.stringify(reached)}, "");
        return new Promise(() => setInterval(() => {}, 1000));
      };
      syncBuiltinESMExports();`);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "1"], { imports: [held] });
    await h.until(() => expect(existsSync(reached)).toBe(true));
    expect(left(h).state.state).toBe("starting");
    h.ctrlC();
    expect([await r.closed, records(h)]).toEqual([CTRL_C, []]);
  });

  // Seen while the box's start is held, which then fails.
  it("until: the record comes before the session's file", async () => {
    const h = await harness();
    h.box("hold-start");
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"]);
    await h.until(() => expect(h.calls()).toContainEqual(["start begun"]));
    const { id } = left(h);
    const rows = lines(readFileSync(recordFile(recordFolder(loops(h), id)), "utf8")).map((line) => (JSON.parse(line) as { row: string }).row);
    expect([rows, inFolder(sessionsDir(h.proj, h.data)), copies(h)]).toEqual([["start"], [], [id]]);
    const lock = take(lockFolder(loops(h), id)); // tried by this process, which is not the loop's
    if (typeof lock !== "string") lock.release();
    expect([lock, readHolder(lockFolder(loops(h), id))]).toEqual(["busy", { pid: r.child.pid, what: "a running loop" }]);
    h.box("start", "fail");
    expect(await r.closed).toBe(1);
    expect(r.stderr()).toContain("The sandbox could not start: docker: Error response from daemon: made-up failure.");
    expect([h.sent.length, records(h), locks(h), copies(h)]).toEqual([0, [], [id], []]);
  });

  it("until: the sessions folder cannot be written", async () => {
    const h = await harness();
    const sessions = sessionsDir(h.proj, h.data);
    blocked(sessions);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "1"]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    expect(errorIn(r.stderr().trimEnd(), loopNotStarted)).toContain(sessions);
    expect([h.sent.length, records(h), locks(h).length]).toEqual([0, [], 1]);
  });

  // The session's id is new at each launch, so its lock's place is taken, by a folder, the moment the loop's record is made.
  it("until: the session's lock cannot be taken", async () => {
    const h = await harness();
    const sessions = sessionsDir(h.proj, h.data);
    const taken = imported(`import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import path from "node:path";
      const { renameSync } = fs;
      fs.renameSync = (from, to) => {
        renameSync(from, to);
        if (String(to).endsWith("record.jsonl"))
          fs.mkdirSync(path.join(${JSON.stringify(sessions)}, path.basename(path.dirname(to)) + ".lock"), { recursive: true });
      };
      syncBuiltinESMExports();`);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "1"], { imports: [taken] });
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    expect(errorIn(r.stderr().trimEnd(), loopNotStarted)).toContain("EISDIR");
    expect([h.sent.length, records(h), locks(h).length]).toEqual([0, [], 1]);
  });

  it("until: the record cannot be made", async () => {
    const h = await harness();
    boxCheck(h, 0);
    blocked(loops(h));
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    expect(errorIn(r.stderr().trimEnd(), recordNotWritten)).toContain(loops(h));
    expect([h.sent.length, copies(h), inFolder(sessionsDir(h.proj, h.data)), h.calls()]).toEqual([0, [], [], []]);
    expect(readFileSync(loops(h), "utf8")).toBe("in the way");
  });

  it("until: the running row cannot be written", async () => {
    const h = await harness();
    boxCheck(h, 0);
    h.box("hold-start");
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"]);
    await h.until(() => expect(h.calls()).toContainEqual(["start begun"]));
    const file = recordFile(recordFolder(loops(h), left(h).id));
    chmodSync(file, 0o444);
    onTestFinished(() => void (existsSync(file) && chmodSync(file, 0o666)));
    h.box("start");
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    expect(errorIn(lines(r.stderr()).at(-1), recordNotWritten)).toContain(file);
    expect([h.sent.length, records(h)]).toEqual([0, []]);
  });

  // The ledger's own stop is not Ctrl-C, so the exit code is a limit's (answers.md item 59).
  it("until: a request that costs nothing", async () => {
    const h = await harness(() => ({ ...READS, cost: 0 }));
    const r = h.tachi(["--lead", "openrouter:lead", "--no-memory", "--sandbox", "off", "-p", "fix it", "--until", hostCheck(h, 0), "--max-cost", "1"]);
    expect([await r.closed, r.stdout()]).toEqual([3, ""]);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([FREE_REQUEST, notFinished(id)]);
    expect([h.sent.length, checksRun(h), state.ended]).toEqual([1, 0, "free"]);
  });

  // The command never ends by itself: a stop that does not reach it leaves the launch running, seen here by the wait's
  // own limit.
  it("until: a loop stopped by its ledger ends its background command", async () => {
    const running = () => h.calls().some((c) => c[0] === "exec" && c.at(-1) === "sleep 600");
    const h: Harness = await harness(async (n) => {
      if (n === 1) return { tools: [{ name: "shell", args: { command: "sleep 600", background: true } }], cost: 0.01 };
      await h.until(() => expect(running()).toBe(true));
      return { text: "started", cost: 0 };
    });
    const release = path.join(h.top, "release"); // there from the start, so the kill in the box is not held
    writeFileSync(release, "");
    const args = ["--lead", "openrouter:lead", "--no-memory", "-p", "fix it", "--until", "CHECK it", "--max-cost", "1"];
    const r = h.tachi(args, { env: { TACHI_TEST_STANDIN_DOCKER: "held-kill", TACHI_TEST_STANDIN_RELEASE: release } });
    await h.until(() => expect(running()).toBe(true));
    await h.until(() => expect(r.child.exitCode, "the exit code of a launch still running").not.toBeNull());
    const code = await r.closed;
    const { id, state } = left(h);
    expect([code, state.ended, h.sent.length]).toEqual([3, "free", 2]);
    expect(lines(r.stderr()).slice(3)).toEqual([`Changes kept for review: tachi review ${id}`, FREE_REQUEST, notFinished(id)]); // after the launch's three
    expect(h.calls()).toContainEqual(["released"]); // the command's kill ran
  });

  it("until: the conversation stops being saved", async () => {
    let answer!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness((n) => (n === 1 ? first : { text: "done" }));
    const r = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "3"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id } = left(h);
    const file = path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`);
    rmSync(file);
    mkdirSync(file);
    answer(READS);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    const [saving, stopped, ...rest] = lines(r.stderr());
    expect(saving).toContain(`Saving this session stopped: ${file}`); // today's line
    expect(errorIn(stopped, conversationNotSaved)).toContain("EISDIR");
    expect([rest, said(r, conversationNotSaved)]).toEqual([[notFinished(id)], 1]);
    expect([h.sent.length, checksRun(h), left(h).state.ended]).toEqual([1, 0, "notSaved"]);
  });

  it("until: the record stops being written", async () => {
    let answer!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness((n) => (n === 1 ? first : { text: "done" }));
    const r = h.tachi([...OFF, "--json", "--until", hostCheck(h, 0), "--max-rounds", "3"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id } = left(h);
    const file = recordFile(recordFolder(loops(h), id));
    chmodSync(file, 0o444);
    onTestFinished(() => void (existsSync(file) && chmodSync(file, 0o666)));
    answer(READS);
    expect(await r.closed).toBe(1);
    const [stopped, ...rest] = lines(r.stderr());
    expect(errorIn(stopped, recordNotWritten)).toContain(file);
    expect([rest, said(r, recordNotWritten)]).toEqual([[notFinished(id)], 1]);
    expect(JSON.parse(lines(r.stdout()).at(-1)!)).toEqual({ event: "loop", data: { ended: "record", resume: id } });
    expect([h.sent.length, checksRun(h)]).toEqual([1, 0]);
  });

  it("until: the request limit runs out with a failing check", async () => {
    const h = await harness();
    const r = h.tachi([...OFF, "--until", hostCheck(h, 1), "--max-rounds", "3", "--max-requests", "1"]);
    expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([failed(1, 3, 1), requestsRanOut(1), ...TOTALS, notFinished(id, "requests")]);
    const rows = lines(readFileSync(recordFile(recordFolder(loops(h), id)), "utf8")).map((line) => JSON.parse(line) as { row: string; n?: number });
    expect(rows.filter((row) => row.row === "round").map((row) => row.n)).toEqual([1]);
    expect([h.sent.length, checksRun(h), state.ended]).toEqual([1, 1, "requests"]);
  });

  // The lead's reply is cut off, a failed request of its own, and what it cost is the last of the money, so the limit is
  // announced before that error. A limit refuses the lead as it does a subagent, so none can be announced by a refusal and a
  // request of the lead's then fail.
  it("until: a limit already announced wins over a failed request", async () => {
    const h = await harness(() => ({ text: "half a", cut: true, cost: 1 }));
    const args = ["--lead", "openrouter:lead", "--no-memory", "--sandbox", "off", "-p", "fix it"];
    const r = h.tachi([...args, "--json", "--until", hostCheck(h, 0), "--max-rounds", "3", "--max-cost", "1"]);
    expect(await r.closed).toBe(3);
    const { id, state } = left(h);
    const events = lines(r.stdout()).map((line) => JSON.parse(line) as { event: string; data: { kind?: string } });
    expect(events.filter((e) => e.event === "limit" || e.event === "error").map((e) => e.data.kind ?? e.event)).toEqual(["limit", "max_tokens"]);
    expect(events.at(-1)).toEqual({ event: "loop", data: { ended: "limit", resume: id } });
    expect(lines(r.stderr()).slice(1)).toEqual([...TOTALS, notFinished(id, "cost")]);
    expect([h.sent.length, checksRun(h), state.ended]).toEqual([1, 0, "cost"]);
  });

  // The second subagent's turn begins only once the last request is used, so it is refused as it begins (answers.md item 95).
  // A hook then ends the lead's turn with no request to refuse, which would be a failed round but for the limit.
  it("until: a limit that refuses a subagent as its turn begins wins over a hook that ends the turn", async () => {
    let go!: () => void;
    const h = await harness((n) => {
      if (n === 1) return { tools: [helper("look here"), helper("look there")] };
      go();
      return { text: "found" };
    });
    const ends = path.join(h.top, "ends.mjs");
    writeFileSync(ends, 'console.log(JSON.stringify({ continue: false, stopReason: "enough" }));');
    go = holdSubagents(h, { PostToolBatch: [{ hooks: [{ type: "command", command: process.execPath, args: [ends] }] }] });
    const r = h.tachi([...OFF, "--json", "--until", hostCheck(h, 0), "--max-rounds", "3", "--max-requests", "2"]);
    expect(await r.closed).toBe(3);
    const { id, state } = left(h);
    const events = lines(r.stdout()).map((line) => JSON.parse(line) as { event: string });
    expect(events.filter((e) => e.event === "limit")).toEqual([{ event: "limit", data: { limit: "requests", used: 2, max: 2 } }]);
    expect(events.at(-1)).toEqual({ event: "loop", data: { ended: "limit", resume: id } });
    expect(lines(r.stderr())).toEqual([requestsRanOut(2), ...TOTALS, notFinished(id, "requests")]);
    expect([h.sent.length, checksRun(h), state.ended]).toEqual([2, 0, "requests"]);
  });

  // The same refusal in a run without --until: the lead's own next request is refused after it, and the line is said once.
  it("an ordinary run says the limit once when subagents are refused as their turns begin, and then the lead", async () => {
    let go!: () => void;
    const h = await harness((n) => {
      if (n === 1) return { tools: [helper("look here"), helper("look there"), helper("look everywhere")] };
      go();
      return { text: "found" };
    });
    go = holdSubagents(h);
    const r = h.tachi([...OFF, "--json", "--max-requests", "2"]);
    expect(await r.closed).toBe(3);
    const events = lines(r.stdout()).map((line) => JSON.parse(line) as { event: string });
    expect(events.filter((e) => e.event === "limit" || e.event === "error")).toEqual([{ event: "limit", data: { limit: "requests", used: 2, max: 2 } }]);
    expect(lines(r.stderr())).toEqual([requestsRanOut(2), ...TOTALS]);
    expect(h.sent).toHaveLength(2);
  });

  // No subagent's copy can be looked at here, which stops only a loop carried on in its kept copy.
  it("an ordinary run in copy mode goes on, saying nothing, when the merge repair fails", async () => {
    const h = await harness();
    blocked(path.join(h.data, "writers"));
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-p", "hi"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
    expect(lines(r.stderr())).toEqual([
      `Copying ${h.proj} for the sandbox...`, "Starting the sandbox...", expect.stringContaining(`Sandbox: copy of ${h.proj} (1 file, `),
      "Removing the copy (1 file)...", "Nothing changed in the copy, so it was removed.",
    ]);
  });

  // A later round's prompt is Tachikoma's note (answers.md item 57), so the hook for the user's prompts never gets it.
  it("until: a later round is not the user's words", async () => {
    const h = await harness();
    const [script, prompts] = [path.join(h.top, "hook.mjs"), path.join(h.top, "prompts")];
    writeFileSync(script, `import { appendFileSync, readFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(JSON.parse(readFileSync(0, "utf8")).prompt) + "\\n");`);
    settings(h, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] } });
    const check = hostCheck(h, 3, 0);
    const r = h.tachi([...OFF, "--until", check, "--max-rounds", "2"]);
    expect([await r.closed, lines(r.stderr())]).toEqual([0, [failed(1, 2, 3), checkLine(2, 2, "passed")]]);
    expect(lines(readFileSync(prompts, "utf8")).map((line) => JSON.parse(line) as string)).toEqual(["fix it"]);
    expect(h.sent).toHaveLength(2);
    expect(lastText(h.sent[1]!).replaceAll("\r\n", "\n")).toContain(checkFailedPrompt(visible(check), { code: 3 }, "check 1 has run\n"));
  });

  // The command never ends by itself; the turn that started it is over once its answer is printed, and only the wait is left.
  it("until: Ctrl-C in the wait for a background command", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [{ name: "shell", args: { command: "sleep 600", background: true } }] } : { text: "started" }));
    boxCheck(h, 0);
    const release = path.join(h.top, "release"); // there from the start, so the kill in the box is not held
    writeFileSync(release, "");
    const r = h.tachi([...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "3"],
      { env: { TACHI_TEST_STANDIN_DOCKER: "held-kill", TACHI_TEST_STANDIN_RELEASE: release } });
    await h.until(() => expect(r.stdout()).toBe("started\n"));
    h.ctrlC();
    expect(await r.closed).toBe(CTRL_C);
    const { id, state } = left(h);
    expect(lines(r.stderr()).slice(3)).toEqual([`Changes kept for review: tachi review ${id}`, notFinished(id)]); // after the launch's three
    expect([h.sent.length, state.ended, state.roundsUsed]).toEqual([2, "stopped", 0]);
    expect(h.calls()).toContainEqual(["released"]); // the command's kill ran
  });

  // The ledger's stop is no press (answers.md item 55): the first Ctrl-C, in the shutdown, is not taken for a second one,
  // and changes nothing; a second ends the process at once, and the record still says what ended the loop.
  it.each([["once", 3], ["twice", CTRL_C]])("until: Ctrl-C after the loop was stopped for another reason, %s", async (times, code) => {
    const h = await harness(() => ({ text: "done", cost: 0 }));
    h.box("hold-stop");
    const { module, send, outlived } = signal(h, "SIGINT");
    const args = ["--lead", "openrouter:lead", "--no-memory", "-p", "fix it", "--until", "CHECK it", "--max-cost", "1"];
    const r = h.tachi(args, { imports: [module] });
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    send();
    await h.until(() => expect(outlived()).toBe(true));
    if (times === "twice") h.ctrlC();
    else h.box("stop");
    expect(await r.closed).toBe(code);
    const { id, state } = left(h);
    expect([state.ended, copies(h)]).toEqual(["free", [id]]);
    const end = [`Changes kept for review: tachi review ${id}`, FREE_REQUEST, notFinished(id)];
    expect(lines(r.stderr()).slice(3)).toEqual(times === "twice" ? [] : end);
  });

  it("until: Ctrl-C twice after the check passed", async () => {
    const h = await harness();
    boxCheck(h, 0);
    h.box("hold-stop");
    const { module, send, outlived } = signal(h, "SIGINT");
    const r = h.tachi([...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "3"], { imports: [module] });
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    send();
    await h.until(() => expect(outlived()).toBe(true));
    h.ctrlC();
    expect([await r.closed, lines(r.stderr()).slice(3)]).toEqual([CTRL_C, [checkLine(1, 3, "passed")]]);
    expect([records(h), locks(h).length]).toEqual([[], 1]);
  });

  // The hook runs until it is killed, or its script is gone with the test's folder. The press comes once the hooks are
  // waited for.
  it("until: Ctrl-C in the wait for hooks after a limit", async () => {
    const h = await harness();
    const [script, reached] = [path.join(h.top, "hook.mjs"), path.join(h.top, "reached")];
    writeFileSync(script, `import { existsSync } from "node:fs";
      setInterval(() => existsSync(${JSON.stringify(script)}) || process.exit(), 20);`);
    settings(h, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: [script], async: true }] }] } });
    const waited = imported(`import { writeFileSync } from "node:fs";
      const { Hooks } = await import(process.env.TACHI_TEST_BUILD + "hooks/hooks.js");
      const { asyncEnded } = Hooks.prototype;
      Hooks.prototype.asyncEnded = function () {
        writeFileSync(${JSON.stringify(reached)}, "");
        return asyncEnded.call(this);
      };`);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 1), "--max-rounds", "3", "--max-requests", "1"], { imports: [waited] });
    await h.until(() => expect(existsSync(reached)).toBe(true));
    h.ctrlC();
    expect(await r.closed).toBe(CTRL_C);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([failed(1, 3, 1), requestsRanOut(1), ...TOTALS, notFinished(id)]);
    expect([h.sent.length, state.ended]).toEqual([1, "stopped"]);
  });

  it("until: a passed loop with nothing to review", async () => {
    const h = await harness();
    boxCheck(h, 0);
    const r = h.tachi([...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "3"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
    expect(lines(r.stderr()).slice(3)).toEqual([
      checkLine(1, 3, "passed"), "Removing the copy (1 file)...", "Nothing changed in the copy, so it was removed.",
    ]);
    expect([copies(h), records(h)]).toEqual([[], []]);
  });

  // The test writes the file in the model's place, as the stand-in Docker keeps none. The one press comes in the shutdown,
  // after the check passed, and changes nothing: the loop stays passed.
  it("until: a passed loop with changes, and one Ctrl-C after the check passed", async () => {
    const work = (id: string) => path.join(h.data, "copies", id, "work", "new.txt");
    const h: Harness = await harness(() => {
      for (const id of copies(h)) writeFileSync(work(id), "made-up\n");
      return { text: "done" };
    });
    boxCheck(h, 0);
    h.box("hold-stop");
    const { module, send, outlived } = signal(h, "SIGINT");
    const r = h.tachi([...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "3"], { imports: [module] });
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    send();
    await h.until(() => expect(outlived()).toBe(true));
    h.box("stop");
    expect([await r.closed, r.stdout(), copies(h).length]).toEqual([0, "done\n", 1]);
    const id = copies(h)[0]!;
    expect(lines(r.stderr()).slice(3)).toEqual([checkLine(1, 3, "passed"), `Changes kept for review: tachi review ${id}`]);
    expect([readFileSync(work(id), "utf8"), readdirSync(h.proj), records(h)]).toEqual(["made-up\n", ["notes.txt"], []]);
  });
});

// Copy mode, as nothing named gives it, with the stand-in Docker's scripted check.
const COPY = [...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "3"];
const heldCheck = (h: Harness) => h.box("check.json", JSON.stringify({ marker: "CHECK", answers: [{ code: 0, wait: "let-go" }] }));
const rowsOf = (h: Harness, id: string) =>
  lines(readFileSync(recordFile(recordFolder(loops(h), id)), "utf8")).map((line) => JSON.parse(line) as { row: string; time: number });
// Ends the launch itself, by its own process id, with none of its exit work. In copy mode with these stand-ins nothing it
// started runs outside it at the held points: the check, the box's start and its stop are waits inside it.
const kill = async (r: Run) => {
  r.child.kill("SIGKILL");
  expect([await r.closed, r.child.signalCode]).toEqual([null, "SIGKILL"]);
};
// The same for a loop that is then resumed: the lock of its conversation, which it left behind with its number in it, is
// given that of a process that is gone, as Windows may have given the loop's to a new one before the resume asks (NO_PID).
const killToResume = async (h: Harness, r: Run) => {
  await kill(r);
  const lock = path.join(sessionsDir(h.proj, h.data), `${left(h).id}.lock`);
  expect(readFileSync(lock, "utf8")).toBe(String(r.child.pid));
  writeFileSync(lock, String(NO_PID));
};
// `fn` under the loop's lock, or why it cannot be taken: tried by this process, which is not the loop's.
const underLock = <T>(h: Harness, id: string, fn: (lock: OsLock) => T) => {
  const lock = take(lockFolder(loops(h), id));
  if (typeof lock === "string") return lock;
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
};
// `tachi loop` with these words after it: its code and what it printed.
const loopCommand = async (h: Harness, ...args: string[]) => {
  const r = h.tachi(["loop", ...args]);
  return [await r.closed, r.stdout(), r.stderr()];
};
const tidied = (h: Harness, id: string) => underLock(h, id, (lock) => tidyLoop(loops(h), id, lock));
// Makes the loop's session older than a launch's sweep keeps one, and another beside it that no loop has, which shows that
// a sweep ran by being gone after it. `kept`: the sessions there now.
const oldSessions = (h: Harness, id: string) => {
  const folder = sessionsDir(h.proj, h.data);
  const long = new Date("2020-01-01");
  writeFileSync(path.join(folder, "no-loops.jsonl"), "");
  for (const name of [id, "no-loops"]) utimesSync(path.join(folder, `${name}.jsonl`), long, long);
  return { kept: () => readdirSync(folder).filter((name) => name.endsWith(".jsonl")) };
};

describe("a -p loop cut off, or met by other commands", { timeout: 60_000 }, () => {
  it("killed: in a request", async () => {
    const h = await harness(() => new Promise<Reply>(() => {}));
    const r = h.tachi(COPY);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id } = left(h);
    expect(underLock(h, id, () => "taken")).toBe("busy");
    await kill(r);
    expect(left(h).state).toMatchObject({ state: "unfinished", ended: "cutOff", roundsUsed: 0, nextRound: 1, used: { requests: 1, units: 0, unknown: 1 } });
    expect(underLock(h, id, () => "taken")).toBe("taken");
    const copy = path.join(h.data, "copies", id);
    expect([copies(h), existsSync(path.join(copy, MANIFEST)), readdirSync(path.join(copy, "work"))]).toEqual([[id], true, ["notes.txt"]]);
    // A new launch sweeps the old sessions before it looks for the one it is asked for, which ends this one there.
    const sessions = oldSessions(h, id);
    const next = h.tachi([...LEAD, "-p", "hi", "-r", "none-such"]);
    expect([await next.closed, next.stderr()]).toEqual([1, "No session named or numbered none-such in this folder; tachi --resume lists them.\n"]);
    expect([sessions.kept(), records(h)]).toEqual([[`${id}.jsonl`], [id]]);
  });

  it("killed: in the check", async () => {
    const h = await harness();
    heldCheck(h);
    const r = h.tachi(COPY);
    await h.until(() => expect(h.calls()).toContainEqual(["check held", "let-go"]));
    await kill(r);
    const { id, state } = left(h);
    const rows = rowsOf(h, id);
    const last = rows.at(-1)!;
    expect([last.row, state.used.time]).toEqual(["check begun", last.time]);
    expect(last.time).toBeGreaterThan(0);
    // At or after the reply's row, as both can fall in one millisecond.
    expect(last.time).toBeGreaterThanOrEqual(rows.find((row) => row.row === "settled")!.time);
    expect(state).toMatchObject({ state: "unfinished", ended: "cutOff", roundsUsed: 0, nextRound: 1 });
    expect(underLock(h, id, () => "taken")).toBe("taken");
  });

  it("killed: after the check passed", async () => {
    const h = await harness();
    boxCheck(h, 0);
    h.box("hold-stop");
    const r = h.tachi(COPY);
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    await kill(r);
    const { id, state } = left(h);
    expect(state.state).toBe("finished");
    expect([tidied(h, id), records(h), copies(h)]).toEqual(["removed", [], [id]]);
  });

  it("killed: after the check passed is not listed", async () => {
    const h = await harness();
    boxCheck(h, 0);
    h.box("hold-stop");
    const r = h.tachi(COPY);
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    await kill(r);
    const { id, state } = left(h);
    expect(state.state).toBe("finished");
    expect(await loopCommand(h)).toEqual([0, `${NO_LOOPS}\n`, ""]);
    expect([records(h), copies(h)]).toEqual([[], [id]]);
  });

  it("killed: before running", async () => {
    const h = await harness();
    h.box("hold-start");
    const r = h.tachi(COPY);
    await h.until(() => expect(h.calls()).toContainEqual(["start begun"]));
    await kill(r);
    const { id, state } = left(h);
    expect([rowsOf(h, id).map((row) => row.row), state.state, h.sent.length]).toEqual([["start"], "starting", 0]);
    expect([tidied(h, id), records(h), copies(h)]).toEqual(["removed", [], [id]]);
  });

  // The clock is moved two hours on while the check is held, as tests/cli.test.ts moves it.
  it("killed: Ctrl-C keeps the time", async () => {
    const h = await harness();
    heldCheck(h);
    const [later, MOVED] = [path.join(h.top, "later"), 7_200_000];
    const clock = imported(`import { existsSync } from "node:fs";
      const real = Date.now;
      let on = false;
      Date.now = () => real() + ((on ||= existsSync(${JSON.stringify(later)})) ? ${MOVED} : 0);`);
    const r = h.tachi(COPY, { imports: [clock] });
    await h.until(() => expect(h.calls()).toContainEqual(["check held", "let-go"]));
    writeFileSync(later, "");
    h.ctrlC();
    expect(await r.closed).toBe(CTRL_C);
    const { id, state } = left(h);
    expect(lines(r.stderr()).slice(3)).toEqual([`Changes kept for review: tachi review ${id}`, notFinished(id)]); // after the launch's three
    expect(state).toMatchObject({ ended: "stopped", roundsUsed: 0 });
    const rows = rowsOf(h, id);
    expect(rows.find((row) => row.row === "check begun")!.time).toBeLessThan(MOVED);
    expect(rows.at(-1)!.row).toBe("ended");
    expect(rows.at(-1)!.time).toBeGreaterThanOrEqual(MOVED);
  });

  it("killed: Ctrl-C during the box's start", async () => {
    const h = await harness();
    h.box("hold-start");
    const r = h.tachi(COPY);
    await h.until(() => expect(h.calls()).toContainEqual(["start begun"]));
    h.ctrlC();
    expect([await r.closed, r.stdout()]).toEqual([CTRL_C, ""]);
    expect(lines(r.stderr())).toEqual([`Copying ${h.proj} for the sandbox...`, "Starting the sandbox...", "Removing the copy (1 file)..."]);
    expect([h.sent.length, records(h), copies(h), locks(h).length]).toEqual([0, [], [], 1]);
  });

  // The loop is finished by its record, but its process still has its files (R4).
  it("shutdown: other commands wait their turn", async () => {
    const h = await harness();
    boxCheck(h, 0);
    h.box("hold-stop");
    const r = h.tachi(COPY);
    await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
    const { id } = left(h);
    const holder = { pid: r.child.pid!, what: "a running loop" } as const;
    const calls = h.calls();
    const told = async (args: string[]) => {
      const other = h.tachi(args);
      return [await other.closed, other.stdout(), other.stderr()];
    };
    expect(await told(["review", id])).toEqual([1, "", `${copyInUse(id, holder)}\n`]);
    const list = h.tachi(["review"]);
    expect([await list.closed, list.stderr()]).toEqual([0, ""]);
    const rows = lines(list.stdout()).slice(1).map((line) => line.split("  ")); // after the heading
    expect(rows).toEqual([["", id, h.proj, expect.any(String), COPY_IN_USE]]);
    const sessions = oldSessions(h, id);
    // With -p, as without it a launch with no terminal is refused before the session is opened.
    expect(await told([...LEAD, "-p", "hi", "-r", id])).toEqual([1, "", `${sessionInUse(holder)}\n`]);
    expect([sessions.kept(), records(h), copies(h)]).toEqual([[`${id}.jsonl`], [id], [id]]);
    expect(h.calls()).toEqual(calls); // none of them asked Docker anything
    h.box("stop");
    expect([await r.closed, records(h)]).toEqual([0, []]);
  });
});

// A round of a timer loop as its launch runs it (part 2a). The test stands in the place of the loop's process: it makes the
// record of a loop with one round, in this project's folder of loops unless `at` names another, starts the round and holds the
// other end of its channel. Every limit and time is made up.
const ROUND = [...LEAD, "--print=look"];
const SAFE: SafetyOptions = {
  mode: "ask", sandbox: "off", network: "off", allowedSites: [], sandboxLimits: null, dangerousCommands: null, timeCounts: "wall",
};
const ONE_MINUTE = 60_000;
const LOOP_GONE = new LedgerBlocked("loopGone", "").message;
interface Given extends Partial<Pick<HandedRow, "range" | "note" | "before">> { deadline?: number; rounds?: boolean; limits?: Partial<HandedRow["limits"]>; options?: Partial<SafetyOptions> }
function madeRound(h: Harness, given: Given, at = loops(h), id = "loop") {
  const options = { ...SAFE, ...given.options };
  const limits = { time: null, requests: null, cost: null, ...given.limits };
  createRecord(at, id, {
    row: "start", id, name: null, prompt: "look", repeat: { every: { shortest: ONE_MINUTE, longest: null }, typed: [] },
    limits: { rounds: 3, ...limits },
    options: {
      ...options, lead: "openai:lead", fallback: null, worker: null, judge: null, workers: [], effort: null, maxTasks: 1, memory: "off", search: false,
    },
  });
  addRow(recordFolder(at, id), { row: "running", time: 0 });
  const before = { requests: 0, units: 0, unknown: 0, time: 0, counted: [] };
  const handed = { prompt: "look", range: null, rounds: false, before, deadline: null, note: null, ...given, limits, options };
  const round = makeRound(at, id, { n: 1, time: 0 }, handed);
  const folder = roundFolder(at, id, round);
  const state = () => {
    const read = readRound(folder);
    if (read === "missing") throw new Error("no record of the round");
    return read;
  };
  return { id, round, folder, state };
}

describe("a timer loop's round", { timeout: 60_000 }, () => {
  it.each([
    "no channel", "a channel closed before it starts", "a closed record", "a record handed to another round",
    "a folder outside the data folder", "another project's folder",
  ])("round: must not run: %s", async (why) => {
    const h = await harness();
    const elsewhere = {
      "a folder outside the data folder": path.join(h.top, "elsewhere"), "another project's folder": loopsDir(h.home, h.data),
    }[why];
    const { id, round, folder } = madeRound(h, {}, elsewhere);
    const record = readFileSync(recordFile(folder), "utf8");
    let [at, kept] = [folder, record];
    const hold = path.join(h.top, "hold");
    if (why === "a closed record") {
      const got = await closeRound(loops(h), id, round, new AbortController().signal);
      if (typeof got !== "object" || !("lock" in got)) throw new Error("not closed");
      got.lock.release();
      kept = `${record}${JSON.stringify({ row: "closed" })}\n`;
    } else if (why === "a record handed to another round") {
      at = roundFolder(loops(h), id, "other");
      renameSync(folder, at);
      mkdirSync(roundLockFolder(loops(h), id, "other"));
    }
    // This project has the same round, ready to run, so only the folder's place is wrong.
    const own = why === "a folder outside the data folder" ? roundFolder(loops(h), id, round) : undefined;
    if (own) cpSync(elsewhere!, loops(h), { recursive: true });
    const files = () => readdirSync(elsewhere ?? h.proj, { recursive: true }).sort();
    const before = files();
    let r: Run;
    if (why === "no channel") r = h.tachi(ROUND, { env: { TACHI_LOOP_ROUND: folder } });
    else if (why === "a channel closed before it starts") {
      const held = h.round(folder, ROUND, { env: { TACHI_TEST_HOLD: hold } });
      await h.until(() => expect(existsSync(`${hold}.waiting`)).toBe(true));
      held.letGo();
      writeFileSync(hold, "");
      r = held;
    } else r = h.round(at, ROUND);
    expect([await r.closed, r.stdout(), r.stderr(), h.sent.length]).toEqual([0, "", "", 0]);
    expect([readFileSync(recordFile(at), "utf8"), files()]).toEqual([kept, before]); // elsewhere, nor a lock's file
    if (own) expect(readFileSync(recordFile(own), "utf8")).toBe(record);
    expect(inFolder(h.data)).toEqual(["loops"]); // nor a session or a copy
  });

  it("round: runs with what it was handed, and ends by itself", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [{ name: "shell", args: { command: "echo hi" } }] } : { text: "done" }));
    settings(h, { mode: "ask", sandbox: "off", network: "on", allowedSites: ["file.example"], sandboxLimits: { memory: "2g", cpus: 3, pids: 77 } });
    const { folder, state } = madeRound(h, {
      limits: { requests: 1 },
      before: { requests: 4, units: UNITS_PER_DOLLAR, unknown: 1, time: 5 * ONE_MINUTE, counted: [] },
      options: {
        mode: "never", sandbox: "copy", network: "sites", allowedSites: [{ name: "loop.example", port: 443 }],
        sandboxLimits: { memory: "1g", cpus: null, pids: null },
      },
    });
    const r = h.round(folder, [...ROUND, "--json"]);
    expect(await r.exited).toBe(3); // with the test never letting go of the channel
    await r.closed;
    expect([r.messages, h.sent.length]).toEqual([[], 1]);
    const box = h.calls().find((c) => c[0] === "run" && c.some((a) => a.endsWith(":/work")))!;
    const value = (flag: string) => box[box.indexOf(flag) + 1];
    // The memory handed over; the other two as with no limits set, for the Docker the stand-in describes (executor.ts, BASE).
    expect([value("--memory"), value("--cpus"), value("--pids-limit")]).toEqual([String(1024 ** 3), "4", "1024"]);
    const system = JSON.stringify(h.sent[0]!.messages[0]);
    expect([system.includes("loop.example"), system.includes("file.example")]).toEqual([true, false]);
    expect(h.calls().filter((c) => c[0] === "exec" && c.at(-1) === "echo hi")).toHaveLength(1);
    expect(r.stderr()).not.toContain("declined");
    // The whole loop's figures, though the round stopped at its share, one request.
    expect(lines(r.stderr()).filter((line) => /^(The request limit|Time:|Requests:|Cost:) /.test(line))).toEqual([
      requestsRanOut(5), "Time: 5m, no limit (wall-clock time)", "Requests: 5 of 5, 0 left",
      "Cost: $1.00 confirmed, no limit, and 2 requests whose charge was not reported",
    ]);
    const events = lines(r.stdout()).map((line) => JSON.parse(line) as { event: string; data: unknown });
    expect(events.filter((e) => e.event === "limit")).toEqual([{ event: "limit", data: { limit: "requests", used: 5, max: 5 } }]);
    expect(state()).toMatchObject({ pid: r.child.pid, ended: { how: "requests" }, used: { requests: 1, unknown: 1 }, closed: false });
    expect(state().used.time).toBeLessThan(5 * ONE_MINUTE); // its own alone, without the loop's before it
  });

  // Held before its program starts until the deadline has passed, though most of the time it was handed is still left.
  it.each([["already behind", false], ["passed while it starts", true]])("round: the deadline, %s", async (_when, held) => {
    const h = await harness();
    const hold = path.join(h.top, "hold");
    const deadline = Date.now() + (held ? 1000 : -1);
    const { folder, state } = madeRound(h, { limits: { time: ONE_MINUTE }, deadline });
    const r = h.round(folder, ROUND, held ? { env: { TACHI_TEST_HOLD: hold } } : {});
    if (held) {
      await h.until(() => expect(existsSync(`${hold}.waiting`)).toBe(true));
      await h.until(() => expect(Date.now()).toBeGreaterThan(deadline));
      writeFileSync(hold, "");
    }
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([3, "", 0]);
    expect(state()).toMatchObject({ ended: { how: "time" }, used: { requests: 0 } });
    expect(state().used.time).toBeGreaterThan(ONE_MINUTE);
  });

  it("round: refused for a local model", async () => {
    const h = await harness();
    settings(h, { worker: "ollama:x" });
    const { folder, state } = madeRound(h, { limits: { cost: 100 } });
    const r = h.round(folder, ["--lead", "openrouter:lead", "--no-memory", "--print=look"]);
    expect([await r.closed, r.stdout(), r.stderr(), h.sent.length]).toEqual([1, "", `${costAlone("--max-cost", "ollama:x")}\n`, 0]);
    expect(state()).toMatchObject({ ended: { how: "local" }, used: { requests: 0 } });
  });

  // The dollars alone are handed over, but the loop's rounds end it too.
  it("round: a local model beside a rounds limit, and ends finished", async () => {
    const h = await harness();
    settings(h, { worker: "ollama:x" });
    const { folder, state } = madeRound(h, { rounds: true, limits: { cost: 100 } });
    const r = h.round(folder, ["--lead", "openrouter:lead", "--no-memory", "--print=look"]);
    expect([await r.closed, r.stdout(), r.stderr(), r.messages]).toEqual([0, "done\n", "", []]);
    expect(state()).toMatchObject({ ended: { how: "finished", reason: null }, used: { requests: 1, unknown: 1 } });
  });

  it("round: a request fails", async () => {
    const h = await harness(() => ({ status: 400 }));
    const { folder, state } = madeRound(h, {});
    const r = h.round(folder, ROUND);
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([1, "", [expect.stringContaining("the stand-in refused")]]);
    expect([h.sent.length, state().ended]).toEqual([1, { how: "failed", reason: null }]);
  });

  it("round: a subagent's request fails, and so the round", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [helper("look here")] } : n === 2 ? { status: 400 } : { text: "done" }));
    const { folder, state } = madeRound(h, {});
    const r = h.round(folder, ROUND);
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([1, "done\n", [expect.stringContaining("the stand-in refused")]]);
    expect([h.sent.length, state().ended]).toEqual([3, { how: "failed", reason: null }]);
  });

  it("round: Ctrl-C while the model answers", async () => {
    let answer!: (reply: Reply) => void;
    const held = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness(() => held);
    const { folder, state } = madeRound(h, {});
    const r = h.round(folder, ROUND);
    await h.until(() => expect(h.sent).toHaveLength(1));
    h.ctrlC();
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([CTRL_C, "", ""]);
    answer({ text: "late" });
    expect([h.sent.length, state().ended]).toEqual([1, { how: "stopped", reason: null }]);
  });

  it("round: its loop goes away during the sandbox's start", async () => {
    const h = await harness();
    h.box("hold-start");
    const { folder, state } = madeRound(h, { options: { mode: "never", sandbox: "copy" } });
    const r = h.round(folder, ROUND);
    await h.until(() => expect(h.calls()).toContainEqual(["start begun"]));
    expect(copies(h)).toHaveLength(1);
    r.letGo();
    await r.closed;
    expect(lines(r.stderr())).toEqual([`Copying ${h.proj} for the sandbox...`, "Starting the sandbox...", "Removing the copy (1 file)..."]);
    expect([state().ended, h.sent.length, copies(h)]).toEqual([{ how: "loopGone", reason: null }, 0, []]);
  });

  it("round: its first row cannot be written", async () => {
    const h = await harness();
    const { folder, state } = madeRound(h, {});
    const file = recordFile(folder);
    chmodSync(file, 0o444);
    onTestFinished(() => void (existsSync(file) && chmodSync(file, 0o666)));
    const r = h.round(folder, ROUND);
    expect([await r.closed, r.stdout(), h.sent.length, readdirSync(h.data)]).toEqual([1, "", 0, ["loops"]]);
    const error = errorIn(r.stderr().trimEnd(), recordNotWritten);
    expect(error).toContain(file);
    expect([r.messages, state().pid]).toEqual([[{ notWritten: error }], null]);
  });

  // Between the launch's own listeners no other one is there: before the sandbox is made ready, on or off, and once its box has
  // started, until the session. A press that nothing hears changes nothing here, and the round would go on to its request.
  it.each([
    ["with the sandbox off", "off", "repair"], ["before the sandbox is made ready", "copy", "repair"], ["after the box's start", "copy", "box"],
  ] as const)("round: Ctrl-C before its session, %s", async (_when, sandbox, at) => {
    const h = await harness();
    const press = imported(`import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";
      const press = () => process.emit("SIGINT", "SIGINT");
      const { readdir } = fs;
      const { off } = process;
      if (${JSON.stringify(at)} === "repair") fs.readdir = async (folder, ...rest) => {
        if (folder === ${JSON.stringify(path.join(h.data, "writers"))}) press(); // the merge repair's first step
        return readdir(folder, ...rest);
      };
      else process.off = (name, fn) => {
        off.call(process, name, fn);
        if (name === "SIGINT" && fn.name === "quit") press();
        return process;
      };
      syncBuiltinESMExports();`);
    const { folder, state } = madeRound(h, { options: { mode: sandbox === "copy" ? "never" : "ask", sandbox } });
    const r = h.round(folder, ROUND, { imports: [press] });
    expect([await r.closed, r.stdout(), h.sent.length, copies(h)]).toEqual([CTRL_C, "", 0, []]);
    expect(state().ended).toEqual({ how: "stopped", reason: null });
    expect(h.calls().some((c) => c[0] === "run")).toBe(at === "box"); // the exit handlers, which end it, ran: the row, the copy
  });

  // The signal's exit waits for search's close, held here until a Ctrl-C, so the round's own end comes first. The reply that
  // comes meanwhile would lead to another request.
  it("round: a signal in a reply stops it while its exit waits", async () => {
    let answer!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness((n) => (n === 1 ? first : { text: "done" }));
    const sig = exitSignals(process.platform).at(-1)!;
    const { module, send, outlived } = signal(h, sig);
    const held = imported(`const { Search } = await import(process.env.TACHI_TEST_BUILD + "search/search.js");
      const { close } = Search.prototype;
      let signals = false; // the next close is the signal's
      process.once(${JSON.stringify(sig)}, () => (signals = true));
      Search.prototype.close = function () {
        if (!signals) return close.call(this);
        signals = false;
        return new Promise((resolve) => process.once("SIGINT", resolve));
      };
      setInterval(() => {}, 1000);`);
    const { folder, state } = madeRound(h, {});
    const r = h.round(folder, ROUND, { imports: [module, held] });
    await h.until(() => expect(h.sent).toHaveLength(1));
    send();
    await h.until(() => expect(outlived()).toBe(true));
    answer(READS);
    await h.until(() => expect(state().ended).not.toBeNull());
    h.ctrlC();
    expect([await r.closed, r.stdout(), h.sent.length, state().ended]).toEqual([128 + constants.signals[sig], "", 1, { how: "stopped", reason: null }]);
  });

  it("round: the note and the wait", async () => {
    const h = await harness((n) => (n === 1 ? { tools: [{ name: "next_wait", args: { wait: "2m", note: "look at b" } }] } : { text: "done" }));
    const [script, seen] = [path.join(h.top, "prompts.mjs"), path.join(h.top, "prompts")];
    writeFileSync(script, `import { appendFileSync, readFileSync } from "node:fs";
      const { prompt } = JSON.parse(readFileSync(0, "utf8"));
      appendFileSync(${JSON.stringify(seen)}, JSON.stringify([prompt, "TACHI_LOOP_ROUND" in process.env]) + "\\n");`);
    settings(h, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] } });
    const skill = path.join(settingsDir(h.home), "skills", "alpha");
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), "---\nname: alpha\ndescription: Alpha\n---\nLook at $ARGUMENTS.\n");
    const note = "/new-skill is what the last round tried";
    const { folder, state } = madeRound(h, { range: { shortest: ONE_MINUTE, longest: 10 * ONE_MINUTE }, note });
    const r = h.round(folder, [...LEAD, "--print=/alpha the plan"]);
    expect([await r.closed, r.stdout(), r.stderr(), h.sent.length]).toEqual([0, "done\n", "", 2]);
    const asked = lastText(h.sent[0]!);
    for (const text of ["/alpha the plan", "Look at the plan.", noteBefore(note)]) expect(asked.split(text), text).toHaveLength(2);
    expect(asked.indexOf(noteBefore(note))).toBeGreaterThan(asked.indexOf("Look at the plan.")); // after the skill's own text
    expect(lines(readFileSync(seen, "utf8")).map((l) => JSON.parse(l) as unknown)).toEqual([["/alpha the plan", false]]);
    expect(h.sent[0]!.tools!.map((t) => t.function.name)).toEqual(expect.arrayContaining(["report_stuck", "next_wait"]));
    expect(lastText(h.sent[1]!)).toContain(waitSet(2 * ONE_MINUTE));
    expect(state()).toMatchObject({ wait: { wait: 2 * ONE_MINUTE, note: "look at b" }, ended: { how: "finished", reason: null } });
  });

  // The hook ends the run without a word of a failed request, and the round failed all the same (answers.md item 153).
  it("round: a hook blocks its prompt", async () => {
    const h = await harness();
    writeFileSync(path.join(h.top, "block.mjs"), 'console.log(JSON.stringify({ decision: "block", reason: "not today" }));');
    settings(h, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: [path.join(h.top, "block.mjs")] }] }] } });
    const { folder, state } = madeRound(h, {});
    const r = h.round(folder, ROUND);
    expect([await r.closed, r.stdout(), h.sent.length, state().ended]).toEqual([1, "", 0, { how: "failed", reason: null }]);
    expect(r.stderr()).toContain("not today");
  });

  it("round: its model says it is stuck", async () => {
    const reason = "no way \x07 in";
    const h = await harness(() => ({ tools: [{ name: "report_stuck", args: { reason } }] }));
    const { folder, state } = madeRound(h, {});
    const r = h.round(folder, ROUND);
    await r.exited; // with the test never letting go of the channel
    await r.closed;
    expect([r.stdout(), r.stderr(), r.messages, h.sent.length]).toEqual(["", "", [], 1]);
    expect(h.sent[0]!.tools!.map((t) => t.function.name)).not.toContain("next_wait"); // no range was handed over
    expect(state().ended).toEqual({ how: "stuck", reason });
  });

  // The reply comes once the round knows that its loop has gone.
  it("round: its loop goes away during a request", async () => {
    let answer!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness((n) => (n === 1 ? first : { text: "done" }));
    const gone = path.join(h.top, "gone");
    const told = imported(`import { writeFileSync } from "node:fs";
      process.on("disconnect", () => setImmediate(() => writeFileSync(${JSON.stringify(gone)}, "")));`);
    const { folder, state } = madeRound(h, { options: { mode: "project" } });
    const r = h.round(folder, ROUND, { imports: [told] });
    await h.until(() => expect(h.sent).toHaveLength(1));
    r.letGo();
    await h.until(() => expect(existsSync(gone)).toBe(true));
    answer({ tools: [{ name: "write_file", args: { path: "late.txt", content: "late" } }] });
    await r.closed;
    expect([r.stdout(), r.stderr()]).toEqual(["", `${LOOP_GONE}\n`]);
    expect([h.sent.length, readdirSync(h.proj)]).toEqual([1, ["notes.txt"]]);
    expect(state()).toMatchObject({ ended: { how: "loopGone", reason: null }, used: { requests: 1, unknown: 1 } });
  });

  it("round: its record cannot be written", async () => {
    let answer!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (answer = resolve));
    const h = await harness((n) => (n === 1 ? first : { text: "done" }));
    const { id, round, folder } = madeRound(h, {});
    const r = h.round(folder, ROUND);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const file = recordFile(folder);
    chmodSync(file, 0o444);
    onTestFinished(() => void (existsSync(file) && chmodSync(file, 0o666)));
    answer(READS);
    await r.closed;
    const error = errorIn(r.stderr().trimEnd(), recordNotWritten);
    expect(error).toContain(file);
    expect([r.stdout(), h.sent.length, r.messages]).toEqual(["", 1, [{ notWritten: error }]]);
    chmodSync(file, 0o666);
    const closed = await closeRound(loops(h), id, round, new AbortController().signal);
    if (typeof closed !== "object" || !("lock" in closed)) throw new Error("not closed");
    const counted = countRound(loops(h), id, round, closed, { time: 0, message: r.messages[0] as RoundMessage });
    expect(counted).toMatchObject({ counted: { how: "notWritten", used: { requests: 1, unknown: 1 } } });
  });

  it("round: a cost of nothing", async () => {
    const h = await harness(() => ({ ...READS, cost: 0 }));
    const { folder, state } = madeRound(h, { limits: { cost: 100 } });
    const r = h.round(folder, ["--lead", "openrouter:lead", "--no-memory", "--print=look"]);
    await r.closed;
    expect([r.stdout(), r.stderr(), h.sent.length]).toEqual(["", `${FREE_REQUEST}\n`, 1]);
    expect(state()).toMatchObject({ ended: { how: "free", reason: null }, used: { requests: 1, units: 0, unknown: 0 } });
  });
});

// `tachi -p "<prompt>" --every <time>` as a user runs it (part 2a): the loop's own process, and its rounds as it starts them,
// each a process of its own. The intervals are short, as no made-up clock reaches either. Every loop has a rounds limit.
describe("a -p timer loop", { timeout: 60_000 }, () => {
  const EVERY = ["--every", "1s", "--max-rounds", "2"];
  const loopEvents = (r: Run) =>
    lines(r.stdout()).map((line) => JSON.parse(line) as { event: string; data: unknown }).flatMap((e) => (e.event === "loop" ? [e.data] : []));

  // The settings file's fallback would end each round's launch, as it names a worker: only the empty one typed, read back by
  // the round, lets it run.
  it("every: two rounds and the loop finishes", async () => {
    const h = await harness();
    settings(h, { lead: "openai:other", fallback: "claude-code" });
    const prompt = "-r look at it";
    const r = h.tachi([...LEAD, `--print=${prompt}`, "--fallback", "", ...EVERY, "--json"]);
    expect(await r.closed).toBe(0);
    expect(h.sent.map((request) => [(request as Request & { model: string }).model, lastText(request).includes(prompt)])).toEqual([["lead", true], ["lead", true]]);
    expect(r.stdout().split('"done"')).toHaveLength(3);
    expect(loopEvents(r)).toEqual([{ round: 1, of: 2, ended: "finished" }, { round: 2, of: 2, ended: "finished" }, { ended: "finished" }]);
    expect(unwaited(lines(r.stderr()).filter((line) => /^(The loop |Round |Waiting: )/.test(line)))).toEqual([roundLine(1, 2, "finished"), roundLine(2, 2, "finished"), loopFinished(2, 2)]);
    expect(h.calls().filter((c) => c[0] === "run" && c.some((a) => a.endsWith(":/work")))).toHaveLength(2);
    const [id] = locks(h);
    expect([records(h), locks(h).length, inFolder(roundLockFolder(loops(h), id!, "")).length]).toEqual([[], 1, 2]);
  });

  it.each([
    ["with --until", [...LEAD, ...EVERY, "--until", "CHECK it"], {}, UNTIL_AND_EVERY],
    ["with no limit", [...LEAD, "--every", "1s"], {}, NEEDS_LIMIT],
    [
      "dollars alone and a local worker", ["--lead", "openrouter:lead", "--no-memory", "--every", "1s", "--max-cost", "1"],
      { worker: "ollama:x" }, costAlone("--max-cost", "ollama:x"),
    ],
    ["dollars alone and a lead with no price", [...LEAD, "--every", "1s", "--max-cost", "1"], {}, noPriceAtLaunch("openai:lead")],
  ])("every: refused %s", async (_why, args, given, line) => {
    const h = await harness();
    settings(h, given);
    const r = h.tachi([...args, "-p", "look"]);
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${line}\n`]);
    expect([h.sent.length, inFolder(loops(h)), copies(h)]).toEqual([0, [], []]); // nor a loop's lock
  });

  it("every: its record cannot be made", async () => {
    const h = await harness();
    blocked(loops(h));
    const r = h.tachi([...LEAD, ...EVERY, "-p", "look"]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    errorIn(r.stderr().trimEnd(), recordNotWritten);
    expect(h.sent).toHaveLength(0);
  });

  it("every: a round that sent no request", async () => {
    const h = await harness();
    h.box("hold-start");
    h.box("start", "fail");
    const r = h.tachi([...LEAD, ...EVERY, "-p", "look", "--json"]);
    expect(await r.closed).toBe(1);
    const { id, state } = left(h);
    expect(r.stderr()).toContain("The sandbox could not start: docker: Error response from daemon: made-up failure.");
    expect(lines(r.stderr()).slice(-1)).toEqual([noRequest(1, id)]);
    expect(r.stderr().split("tachi loop resume")).toHaveLength(2); // the advice, once
    expect(loopEvents(r)).toEqual([{ round: 1, of: 2, ended: "no request" }, { ended: "no request", resume: id }]);
    expect([h.sent.length, state.state, state.ended, state.roundsUsed]).toEqual([0, "unfinished", "noRequest", 0]);
  });

  it("every: a finished loop fails when one of its rounds did", async () => {
    const h = await harness(() => ({ status: 400 }));
    const r = h.tachi([...LEAD, "--sandbox", "off", "--every", "1s", "--max-rounds", "1", "-p", "look"]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    expect(lines(r.stderr())).toEqual([expect.stringContaining("the stand-in refused"), roundLine(1, 1, "failed"), loopFinished(1, 1)]);
    expect([h.sent.length, records(h)]).toEqual([1, []]);
  });

  it("every: a round that cannot be started", async () => {
    const h = await harness();
    const missing = path.join(h.top, "no-such-node");
    const r = h.tachi([...LEAD, ...EVERY, "-p", "look"], { imports: [imported(`process.execPath = ${JSON.stringify(missing)};`)] });
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([1, "", 0]);
    expect(lines(r.stderr())).toEqual([expect.stringMatching(/^spawn .*ENOENT$/), noRequest(1, left(h).id)]);
  });

  // The loop's process learns it over the channel, as the round's record cannot say it.
  it("every: a round whose record cannot be written", async () => {
    let answer!: (reply: Reply) => void;
    const h = await harness(() => new Promise<Reply>((resolve) => (answer = resolve)));
    const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look", "--json"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id, state } = left(h);
    const file = recordFile(roundFolder(loops(h), id, state.uncounted[0]!));
    chmodSync(file, 0o444);
    r.child.stderr!.once("data", () => existsSync(file) && chmodSync(file, 0o666)); // W21, so that the round can be closed
    onTestFinished(() => void (existsSync(file) && chmodSync(file, 0o666)));
    answer(READS);
    expect([await r.closed, h.sent.length, said(r, recordNotWritten)]).toEqual([1, 1, 1]);
    expect(loopEvents(r)).toEqual([{ ended: "record", resume: id }]);
    expect(left(h).state).toMatchObject({ ended: "notWritten", totals: [{ how: "notWritten", used: { requests: 1, unknown: 1 } }] });
  });

  // The line says that the record was kept, so nothing may be written to it after that.
  it("every: the loop's record is damaged in a round, and kept as it is", async () => {
    let answer!: (reply: Reply) => void;
    const h = await harness(() => new Promise<Reply>((resolve) => (answer = resolve)));
    const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id } = left(h);
    const file = recordFile(recordFolder(loops(h), id));
    const damaged = `damaged\n${readFileSync(file, "utf8")}`;
    writeFileSync(file, damaged);
    answer({ text: "done" });
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([1, "done\n", 1]);
    const [line, ...more] = lines(r.stderr());
    errorIn(line, (error) => recordNotRead(id, error));
    expect(more).toEqual([notFinished(id)]);
    expect(readFileSync(file, "utf8")).toBe(damaged);
  });

  // Each reaches the loop's process alone, so its round only loses the channel, and the loop's process waits until it has ended.
  // After Ctrl-C the round is counted; SIGTERM ends the loop's process as soon as its round has, leaving that to the next one.
  it.each([["SIGINT", "loopGone"], ["SIGTERM", undefined]] as const)("every: %s to the loop's process stops its round too", async (sig, counted) => {
    const h = await harness(() => new Promise<Reply>(() => {}));
    const go = path.join(h.top, "go");
    const module = imported(`import { existsSync } from "node:fs";
      const timer = !process.env.TACHI_LOOP_ROUND && setInterval(() => {
        if (!existsSync(${JSON.stringify(go)})) return;
        clearInterval(timer);
        process.emit("${sig}", "${sig}");
      }, 20).unref();`);
    const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look"], { imports: [module] });
    await h.until(() => expect(h.sent).toHaveLength(1));
    writeFileSync(go, "");
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([128 + constants.signals[sig], "", 1]);
    const { id, state } = left(h);
    expect([state.ended, state.totals.map((row) => row.how), state.uncounted.length]).toEqual(["stopped", counted ? [counted] : [], counted ? 0 : 1]);
    if (counted) expect(lines(r.stderr())).toEqual([LOOP_GONE, roundLine(1, 2, "stopped"), notFinished(id)]);
    else expect(readRound(roundFolder(loops(h), id, state.uncounted[0]!))).toMatchObject({ ended: { how: "loopGone" }, used: { requests: 1 } });
  });

  // As a console gives them, both processes get each. The command is the hook's own child, on Windows started so that it does not
  // end with the hook, as one a shell runs does not: Windows ends a round left without its loop's process, and with it only
  // what the round itself started. It ends by itself too, once the test's folder is gone or after 20 s.
  const [, , KEYS] = exitSignals(process.platform);
  it.each([["a closed window", "SIGHUP", 1], ["Ctrl+Break", KEYS!, 1], ["two quick Ctrl-Cs", "SIGINT", 2]] as const)(
    "every: %s leaves no command of its round running", async (_what, sig, times) => {
      const h = await harness();
      const [hook, command, ran, go] = ["hook.mjs", "command.mjs", "ran", "go"].map((name) => path.join(h.top, name)) as [string, string, string, string];
      writeFileSync(hook, `import { spawn } from "node:child_process";
        spawn(process.execPath, [${JSON.stringify(command)}], { stdio: "ignore", windowsHide: true, detached: process.platform === "win32" });`);
      writeFileSync(command, `import { existsSync, writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(ran)}, String(process.pid));
        setInterval(() => existsSync(${JSON.stringify(h.top)}) || process.exit(), 20);
        setTimeout(() => process.exit(), 20_000);`);
      settings(h, { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: [hook] }] }] } });
      const module = imported(`import { existsSync } from "node:fs";
        const timer = setInterval(() => {
          if (!existsSync(${JSON.stringify(go)})) return;
          clearInterval(timer);
          for (let n = 0; n < ${times}; n++) setTimeout(() => process.emit("${sig}", "${sig}"), n * 30);
        }, 20);
        timer.unref();`);
      const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look"], { imports: [module] });
      const exited = new Promise((resolve) => r.child.on("exit", resolve));
      await h.until(() => expect(existsSync(ran) && readFileSync(ran, "utf8")).toBeTruthy());
      const pid = Number(readFileSync(ran, "utf8"));
      onTestFinished(() => void (alive(pid) && process.kill(pid, "SIGKILL")));
      const { id, state } = left(h);
      const round = readRound(roundFolder(loops(h), id, state.uncounted[0]!)) as Exclude<ReturnType<typeof readRound>, "missing">;
      writeFileSync(go, "");
      expect(await exited).toBe(128 + constants.signals[sig]);
      expect({ command: alive(pid), round: alive(round.pid!) }).toEqual({ command: false, round: false });
      expect([left(h).state.ended, h.sent.length]).toEqual(["stopped", 0]);
    },
  );

  // Its round is held before the program is loaded, so losing the channel does not end it.
  it("every: one more Ctrl-C ends the wait for a round that does not stop", async () => {
    const h = await harness();
    const [hold, go] = [path.join(h.top, "hold"), path.join(h.top, "go")];
    const module = imported(`import { existsSync, writeFileSync } from "node:fs";
      const timer = !process.env.TACHI_LOOP_ROUND && setInterval(() => {
        if (!existsSync(${JSON.stringify(go)})) return;
        clearInterval(timer);
        process.emit("SIGTERM", "SIGTERM");
        setTimeout(() => writeFileSync(${JSON.stringify(`${go}.waits`)}, ""), 1000);
      }, 20).unref();`);
    const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look"], { imports: [module], env: { TACHI_TEST_HOLD: hold } });
    const exited = new Promise((resolve) => r.child.on("exit", resolve));
    await h.until(() => expect(existsSync(`${hold}.waiting`)).toBe(true));
    writeFileSync(go, "");
    await h.until(() => expect(existsSync(`${go}.waits`)).toBe(true));
    expect(r.child.exitCode).toBeNull();
    h.ctrlC();
    expect(await exited).toBe(128 + constants.signals.SIGTERM);
    expect(left(h).state).toMatchObject({ ended: "stopped", totals: [] });
  });

  // The one round begun and not counted yet, and what its record says.
  const running = (h: Harness) => {
    const { id, state } = left(h);
    expect(state.uncounted).toHaveLength(1);
    const round = state.uncounted[0]!;
    const { pid, ended } = readRound(roundFolder(loops(h), id, round)) as Exclude<ReturnType<typeof readRound>, "missing">;
    return { id, round, pid: pid!, ended };
  };
  const roundsLeft = (h: Harness, id: string) => inFolder(path.join(recordFolder(loops(h), id), "rounds"));

  // Both processes get the press, as from a terminal. The round may see that its loop's process let go of it before it sees the
  // press; then it says so, and its record has that ending.
  it("every: Ctrl-C in a round", async () => {
    const h = await harness(() => new Promise<Reply>(() => {}));
    const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { round } = running(h);
    h.ctrlC();
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([CTRL_C, "", 1]);
    const { id, state } = left(h);
    expect(lines(r.stderr()).filter((line) => line !== LOOP_GONE)).toEqual([roundLine(1, 2, "stopped"), notFinished(id)]);
    expect(state).toMatchObject({ state: "unfinished", ended: "stopped", uncounted: [], totals: [{ id: round, used: { requests: 1, unknown: 1 } }] });
    expect(["stopped", "loopGone"]).toContain(state.totals[0]!.how);
    const last = rowsOf(h, id).at(-1)!;
    expect([last.row, last.time >= state.totals[0]!.used.time, last.time > 0]).toEqual(["ended", true, true]);
    expect(roundsLeft(h, id)).toEqual([]);
  });

  // The loop's own process looks at the clock each minute of its wait (LOOK_EVERY), here each 20 ms, and its hour passes once "go" is
  // there.
  it("every: a wait is said as it begins, with when the next round starts", async () => {
    const h = await harness();
    const go = path.join(h.top, "go");
    const module = imported(`import { existsSync } from "node:fs";
      const [now, set] = [Date.now, setTimeout];
      if (!process.env.TACHI_LOOP_ROUND) {
        Date.now = () => now() + (existsSync(${JSON.stringify(go)}) ? 3_600_000 : 0);
        globalThis.setTimeout = (fn, ms, ...more) => set(fn, ms === 60_000 ? 20 : ms, ...more);
      }`);
    const anHourOn = () => `Waiting: round 2 starts at ${when(new Date(Date.now() + 3_600_000).toISOString())}.`;
    const earliest = anHourOn();
    const r = h.tachi([...LEAD, "--sandbox", "off", "--every", "1h", "--max-rounds", "2", "-p", "look"], { imports: [module] });
    await h.until(() => expect(lines(r.stderr())).toEqual([roundLine(1, 2, "finished"), waitLine(2)]));
    const waiting = lines(r.stderr())[1]!;
    expect([earliest, anHourOn()]).toContain(waiting); // the minute can turn meanwhile
    expect([r.child.exitCode, h.sent.length]).toEqual([null, 1]);
    writeFileSync(go, "");
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([0, "done\ndone\n", 2]);
    expect(lines(r.stderr())).toEqual([roundLine(1, 2, "finished"), waiting, roundLine(2, 2, "finished"), loopFinished(2, 2)]);
  });

  // The time limit must outlast the first round, which took 5 s here; GitHub's machines have been 3.4 times slower: 17 s.
  it("every: a wait that the time limit ends is said with when that is", async () => {
    const h = await harness();
    const runsOut = () => `Waiting: the time limit runs out at ${when(new Date(Date.now() + 30_000).toISOString())}, before round 2 would start.`;
    const earliest = runsOut();
    const r = h.tachi([...LEAD, "--sandbox", "off", "--every", "1h", "--max-time", "30s", "--max-rounds", "3", "-p", "look"]);
    await h.until(() => expect(lines(r.stderr())).toEqual([roundLine(1, 3, "finished"), expect.stringMatching(/^Waiting: /)]));
    const waiting = lines(r.stderr())[1]!;
    expect([earliest, runsOut()]).toContain(waiting); // the minute can turn meanwhile
    expect([await r.closed, r.stdout(), h.sent.length, records(h)]).toEqual([0, "done\n", 1, []]);
    expect(lines(r.stderr())).toEqual([roundLine(1, 3, "finished"), waiting, "The time limit ran out: 30s of 30s (wall-clock time)."]);
  });

  // Nothing but the wait's timer keeps the loop's process alive then: without it the process would end by itself, not with 130.
  it("every: Ctrl-C in the wait", async () => {
    const h = await harness();
    const r = h.tachi([...LEAD, "--sandbox", "off", "--every", "1h", "--max-rounds", "2", "-p", "look"]);
    const finished = roundLine(1, 2, "finished");
    await h.until(() => expect([lines(r.stderr()), left(h).state.totals.length]).toEqual([[finished, waitLine(2)], 1]));
    expect(r.child.exitCode).toBeNull();
    h.ctrlC();
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([CTRL_C, "done\n", 1]);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([finished, waitLine(2), notFinished(id)]);
    expect(state).toMatchObject({ state: "unfinished", ended: "stopped", roundsUsed: 1, uncounted: [], totals: [{ how: "finished" }] });
  });

  it("every: a round is killed", async () => {
    const h = await harness(() => new Promise<Reply>(() => {}));
    const r = h.tachi([...LEAD, "--sandbox", "off", "--every", "1s", "--max-rounds", "3", "-p", "look", "--json"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id, round, pid } = running(h);
    process.kill(pid, "SIGKILL");
    expect([await r.closed, h.sent.length]).toEqual([1, 1]);
    expect(lines(r.stderr())).toEqual([noResult(1), notFinished(id)]);
    expect(loopEvents(r)).toEqual([{ round: 1, of: 3, ended: "no result" }, { ended: "no result", resume: id }]);
    expect(left(h).state).toMatchObject({
      state: "unfinished", ended: "noResult", uncounted: [], totals: [{ id: round, how: "noResult", used: { requests: 1, units: 0, unknown: 1 } }],
    });
    expect(roundsLeft(h, id)).toEqual([]);
  });

  // The round must see by itself that its loop has gone. Windows would end it with the loop's process (answers.md item 40), so here
  // it is started detached, which keeps it from that. One that goes on is ended by the harness, by the id it wrote down.
  it("every: the loop's process is killed in a round", async () => {
    const h = await harness(() => new Promise<Reply>(() => {}));
    const module = imported(`import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const { spawn } = child;
      child.spawn = (file, args, o) => spawn(file, args, o?.env?.TACHI_LOOP_ROUND ? { ...o, detached: true } : o);
      syncBuiltinESMExports();`);
    const r = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "-p", "look"], { imports: [module] });
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id, round, pid } = running(h);
    const exited = new Promise((resolve) => r.child.on("exit", (_code, sig) => resolve(sig)));
    r.child.kill("SIGKILL");
    expect(await exited).toBe("SIGKILL");
    await h.until(() => expect(alive(pid)).toBe(false));
    expect([h.sent.length, underLock(h, id, () => "taken")]).toEqual([1, "taken"]);
    expect(left(h).state).toMatchObject({ state: "unfinished", ended: "cutOff", uncounted: [round], totals: [] });
    expect(running(h).ended).toEqual({ how: "loopGone", reason: null });
  });
});

// `tachi loop`, which lists the loops that did not finish (release 13a, part 2b, piece 17).
describe("tachi loop", { timeout: 60_000 }, () => {
  // The list of this one row, with the date of the loop's record.
  const one = (h: Harness, id: string, row: string) => {
    const changed = when(statSync(recordFile(recordFolder(loops(h), id))).mtime.toISOString());
    return [0, `Unfinished loops:\n  ${id}${row}  ${changed}\n`, ""];
  };

  it("list: no loops, and nothing made", async () => {
    const h = await harness();
    expect(await loopCommand(h)).toEqual([0, `${NO_LOOPS}\n`, ""]);
    expect([inFolder(h.data), inFolder(h.home)]).toEqual([[], []]);
  });

  it("list: an out-of-rounds loop", async () => {
    const h = await harness();
    boxCheck(h, 1, 1);
    const r = h.tachi([...LEAD, "--sandbox", "copy", "-n", "nightly", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "2"]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    const file = recordFile(recordFolder(loops(h), id));
    const [before, calls] = [readFileSync(file, "utf8"), h.calls()];
    // A launch would stop at these settings, or remove the old conversation that no loop has; the list does neither.
    const sessions = oldSessions(h, id);
    mkdirSync(settingsDir(h.home));
    writeFileSync(path.join(settingsDir(h.home), SETTINGS), "{");
    expect(await loopCommand(h)).toEqual(one(h, id, ' (nightly)  until "CHECK it"  round 2 of 2  out of rounds'));
    expect([readFileSync(file, "utf8"), h.calls(), copies(h), h.sent.length]).toEqual([before, calls, [id], 2]);
    expect(sessions.kept().sort()).toEqual([`${id}.jsonl`, "no-loops.jsonl"].sort());
  });

  it("list: a timer loop stopped by Ctrl-C in its wait", async () => {
    const h = await harness();
    const r = h.tachi([...LEAD, "--sandbox", "off", "--every", "1h", "--max-rounds", "3", "-p", "look"]);
    await h.until(() => expect([lines(r.stderr()), left(h).state.totals.length]).toEqual([[roundLine(1, 3, "finished"), waitLine(2)], 1]));
    const { id } = left(h);
    expect(await loopCommand(h)).toEqual(one(h, id, `  every 1h  round 2 of 3  in use by process ${r.child.pid} (a running loop)`));
    h.ctrlC();
    expect(await r.closed).toBe(CTRL_C);
    expect(await loopCommand(h)).toEqual(one(h, id, "  every 1h  round 2 of 3  stopped"));
    expect(left(h).state).toMatchObject({ state: "unfinished", ended: "stopped", roundsUsed: 1 });
  });

  // As when the folder was moved to a disk that is not there now. The data folder's name has control characters.
  it("list: the folder of loops out of reach", async () => {
    const h = await harness();
    const data = path.join(h.top, "da\u202eta\u009b31m");
    const [link, disk] = [path.join(data, "loops"), path.join(h.top, "disk")];
    for (const folder of [data, disk]) mkdirSync(folder);
    symlinkSync(disk, link, "junction");
    rmdirSync(disk);
    const r = h.tachi(["loop"], { env: { TACHI_DATA_DIR: data } });
    const shown = path.join(h.top, String.raw`da\u202eta\u009b31m`, "loops");
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `ENOENT: no such file or directory, scandir '${shown}'\n`]);
    expect([inFolder(data), existsSync(disk)]).toEqual([["loops"], false]);
  });

  it.each([[["resume"]], [["--all"]]])("list: %j after it is not taken", async (args) => {
    const h = await harness();
    expect(await loopCommand(h, ...args)).toEqual([1, "", `${LOOP_USAGE}\n`]);
    expect(inFolder(h.data)).toEqual([]);
  });
});

// `tachi loop resume <name>` (release 13a, part 2b, pieces 18 to 21). An until-done loop with the sandbox off, or in copy mode, runs
// again from its own round, its first prompt with the approved sentences around it.
describe("tachi loop resume", { timeout: 60_000 }, () => {
  const answer = async (r: Run) => [await r.closed, r.stdout(), r.stderr()];
  // An until-done loop with its one round used up, and all it left: its record, its conversation and its check, which failed.
  // `codes`: the check's, those of a resume's rounds after the first; `more`: more words for its launch.
  const outOfRounds = async (h: Harness, codes = [1], ...more: string[]) => {
    const check = hostCheck(h, ...codes);
    const r = h.tachi([...OFF, "--until", check, "--max-rounds", "1", ...more]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    const [record, conversation] = [recordFile(recordFolder(loops(h), id)), path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`)];
    return { id, record, conversation, last: failedCheck(check, 1), files: () => [record, conversation].map((file) => readFileSync(file, "utf8")) };
  };
  // A check that failed with exit code 1 at its nth run, as the model is told of it.
  const failedCheck = (command: string, n: number): LastCheck => ({ command: visible(command), check: { code: 1 }, output: `check ${n} has run\n` });
  const lastSaid = (last: LastCheck) => (carriedOnPrompt("", "copy", last).at(-1) as { text: string }).text.trim();
  // The loop's record with these of its saved options changed.
  const savedAs = (record: string, options: object) => {
    const [start, ...rest] = readFileSync(record, "utf8").split("\n");
    const row = JSON.parse(start!) as { options: object };
    writeFileSync(record, [JSON.stringify({ ...row, options: { ...row.options, ...options } }), ...rest].join("\n"));
  };
  // What a resume that goes on says first, on stderr: the approved line, then the opened conversation's own.
  const goesOn = (id: string, max: number) => [carryingOn(id, 2, max), "Resumed: fix it."];
  // The first prompt of a loop carried on, in what the model was sent: the approved sentences around the task, each once and in their
  // order, `more` right after the task and at the end how the last check failed, or not a word of it with `last` undefined. Between
  // two parts the sender here puts a line break of its own.
  const carriedOn = (request: Request, task: string, last: LastCheck | undefined, ...more: string[]) => {
    const [note, line, changed] = carriedOnPrompt(task, "off").map((part) => (part as { text: string }).text.trim()) as [string, string, string];
    const said = lastText(request);
    expect(said.split(note), note).toHaveLength(2);
    const asked = said.slice(said.indexOf(note)).replaceAll("\r\n", "\n"); // a prompt nothing answered stands before it in the same message
    if (!last) expect(asked).not.toContain("The last check");
    if (last?.output === undefined) expect(asked).not.toContain("Its output:");
    const places = [note, line, ...more, changed, ...(last ? [lastSaid(last)] : [])].map((words) => {
      expect(asked.split(words), words).toHaveLength(2);
      return asked.indexOf(words);
    });
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  };
  // In this conversation as saved, the task is the user's own words twice, at the loop's first launch and as it is carried on, with
  // no mark and nothing of Tachikoma's in it; the sentences are marked, the one on the last check too.
  const savedAsTyped = (conversation: string, task: string) => {
    const parts = lines(readFileSync(conversation, "utf8")).flatMap((line) => (JSON.parse(line) as { message?: { parts: { text?: string }[] } }).message?.parts ?? []);
    expect(parts.filter((part) => part.text?.trim() === task)).toEqual([{ type: "text", text: task }, { type: "text", text: task }]);
    expect(parts).toEqual(expect.arrayContaining(carriedOnPrompt(task, "off")));
    expect(parts.filter((part) => part.text?.includes("The last check"))).toEqual([{ type: "text", text: expect.any(String), from: "note" }]);
  };
  // The rows a resume added to a loop's record, of which one says that it runs again, and none that it runs a first time.
  const added = (h: Harness, id: string, before: { row: string }[]) => {
    const rows = rowsOf(h, id);
    expect(rows.slice(0, before.length)).toEqual(before);
    const now = rows.slice(before.length);
    expect(now.map((row) => row.row).filter((row) => row.startsWith("running"))).toEqual(["running again"]);
    return now;
  };
  // Tears the last line of this file, as a crash can. `mended`: what a launch then added to it, the mend first and by itself.
  const tear = (file: string) => {
    const torn = `${readFileSync(file, "utf8")}{"t":"mess`;
    writeFileSync(file, torn);
    return {
      mended: () => {
        const now = readFileSync(file, "utf8");
        expect(now.startsWith(torn)).toBe(true);
        const [end, mend, ...rest] = now.slice(torn.length).split("\n");
        expect([end, mend]).toEqual(["", expect.stringMatching(/^\{"t":"cut-short",[^\n]*\}$/)]);
        return rest;
      },
    };
  };

  it("resume: no such loop", async () => {
    const h = await harness();
    expect(await answer(h.resume(["nightly"]))).toEqual([1, "", `${noSuchLoop("nightly")}\n`]);
    expect([inFolder(h.data), h.sent]).toEqual([[], []]);
  });

  it("resume: a value its flag does not take", async () => {
    const h = await harness();
    const [code, stdout, stderr] = await answer(h.resume(["nightly", "--max-rounds", "3\u202e"]));
    expect([code, stdout, stderr]).toEqual([1, "", expect.stringMatching(/^--max-rounds .*3\\u202e.*\n$/)]);
  });

  it("resume: nothing left", async () => {
    const h = await harness();
    const { id, files } = await outOfRounds(h, [1, 1], "--max-requests", "20");
    const [before, rows] = [files(), rowsOf(h, id)];
    expect(await answer(h.resume([id]))).toEqual([1, "", `${nothingLeft(id, "rounds", "1", "1", "2")}\n`]);
    expect([files(), underLock(h, id, () => "taken")]).toEqual([before, "taken"]);
    // Once raised it goes on, by the limits typed now and not those it was started with: what was used counts once, so one request
    // of the two is left, and no time went by in between.
    const r = h.resume([id, "--max-rounds", "3", "--max-requests", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
    expect(lines(r.stderr())).toEqual([...goesOn(id, 3), failed(2, 3, 1), requestsRanOut(2), ...TOTALS, notFinished(id, "requests")]);
    const now = added(h, id, rows);
    const limits = { rounds: 3, time: null, requests: 2, cost: null };
    expect([now[0], now.at(-1)]).toEqual([{ row: "running again", limits, time: rows.at(-1)!.time }, expect.objectContaining({ row: "ended", how: "requests" })]);
    expect([h.sent.length, left(h).state.used.requests, checksRun(h), underLock(h, id, () => "taken")]).toEqual([2, 2, 2, "taken"]);
    expect(files()[1]!.startsWith(before[1]!)).toBe(true); // in its own conversation
  });

  // A file is edited while nobody runs the loop, which is what the last sentence is there for.
  it("resume: sandbox off", async () => {
    const h = await harness();
    const { id, conversation, last } = await outOfRounds(h, [1, 1, 0]);
    writeFileSync(path.join(h.proj, "notes.txt"), "edited meanwhile\n");
    blocked(path.join(h.data, "writers")); // the merge repair fails, which is no matter without a copy
    const r = h.resume([id, "--max-rounds", "3"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\ndone\n"]);
    expect(lines(r.stderr())).toEqual([...goesOn(id, 3), failed(2, 3, 1), checkLine(3, 3, "passed")]);
    expect([h.sent.length, checksRun(h), records(h)]).toEqual([3, 3, []]);
    const [first, second, third] = h.sent as [Request, Request, Request];
    carriedOn(second, "fix it", last);
    expect(lastText(third)).toContain("check 2 has run"); // a later round's prompt, as in a first launch
    for (const other of [first, third]) for (const words of ["carried on", "The last check"]) expect(lastText(other)).not.toContain(words);
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages); // one conversation
    expect(third.messages.slice(0, second.messages.length)).toEqual(second.messages);
    savedAsTyped(conversation, "fix it");
  });

  // The rounds used before count against the limit.
  it("resume: no more rounds than its limit", async () => {
    const h = await harness();
    const { id } = await outOfRounds(h, [1, 1, 1]);
    const before = rowsOf(h, id);
    const r = h.resume([id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
    expect(lines(r.stderr())).toEqual([...goesOn(id, 2), failed(2, 2, 1), roundsRanOut(2), notFinished(id, "rounds")]);
    const now = added(h, id, before);
    expect(now.filter((row) => row.row === "round")).toEqual([expect.objectContaining({ n: 2 })]);
    expect([h.sent.length, checksRun(h), left(h).state.roundsUsed]).toEqual([2, 2, 2]);
  });

  it("resume: a typed skill", async () => {
    const h = await harness();
    const skill = path.join(settingsDir(h.home), "skills", "alpha");
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), "---\nname: alpha\ndescription: Alpha\n---\nLook at $ARGUMENTS.\n");
    const check = hostCheck(h, 1, 0);
    const r = h.tachi([...LEAD, "--sandbox", "off", "-p", " /alpha the plan ", "--until", check, "--max-rounds", "1"]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    const again = h.resume([id, "--max-rounds", "2"]);
    expect([await again.closed, again.stdout(), lines(again.stderr())])
      .toEqual([0, "done\n", [carryingOn(id, 2, 2), "Resumed: /alpha the plan.", checkLine(2, 2, "passed")]]);
    expect(h.sent).toHaveLength(2);
    carriedOn(h.sent[1]!, "/alpha the plan", failedCheck(check, 1), "Look at the plan.");
    savedAsTyped(path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`), "/alpha the plan"); // the line trimmed both times
  });

  // Cut off in its only round, which was not used, so no limit has to be raised.
  it("resume: one round, cut short", async () => {
    const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : { text: "done" }));
    const first = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-rounds", "1"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    await killToResume(h, first);
    const { id } = left(h);
    const r = h.resume([id]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
    expect(lines(r.stderr())).toEqual([carryingOn(id, 1, 1), "Resumed: fix it.", checkLine(1, 1, "passed")]);
    expect([h.sent.length, checksRun(h), records(h)]).toEqual([2, 1, []]);
    carriedOn(h.sent[1]!, "fix it", undefined);
  });

  // Cut off in round 2, whose prompt told the model of round 1's check, so that is not said again. Then carried on once more, from a
  // record as it was before it kept what a check printed: only how the check failed is said.
  it("resume: the last check, told once, and without an output that was not kept", async () => {
    const h = await harness((n) => (n === 2 ? new Promise<Reply>(() => {}) : { text: "done" }));
    const check = `${hostCheck(h, 1, 1, 0)}\n`; // the line break is shown as a sign
    const first = h.tachi([...OFF, "--until", check, "--max-rounds", "2"]);
    await h.until(() => expect(h.sent).toHaveLength(2));
    await killToResume(h, first);
    const { id } = left(h);
    const again = h.resume([id]);
    expect([await again.closed, lines(again.stderr())]).toEqual([3, [...goesOn(id, 2), failed(2, 2, 1), roundsRanOut(2), notFinished(id, "rounds")]]);
    carriedOn(h.sent[2]!, "fix it", undefined);
    expect(JSON.stringify(h.sent[2]!.messages).split("check 1 has run")).toHaveLength(2); // in this conversation all the same, once
    const record = recordFile(recordFolder(loops(h), id));
    const rows = lines(readFileSync(record, "utf8"));
    const kept = rows.filter((row) => row.startsWith('{"row":"check output"'));
    expect(kept).toEqual([expect.stringContaining("check 2 has run")]);
    writeFileSync(record, rows.filter((row) => !kept.includes(row)).map((row) => `${row}\n`).join(""));
    const last = h.resume([id, "--max-rounds", "3"]);
    expect([await last.closed, lines(last.stderr())]).toEqual([0, [carryingOn(id, 3, 3), "Resumed: fix it.", checkLine(3, 3, "passed")]]);
    carriedOn(h.sent[3]!, "fix it", { command: visible(check), check: { code: 1 } });
    expect([h.sent.length, checksRun(h), records(h)]).toEqual([4, 3, []]);
  });

  // The row of round 2 reaches the file, but the disk reports an error once as it is flushed. What the check printed is then kept
  // after that row, which keeps nobody from reading the record.
  it("resume: a round's row was written though its flush failed", async () => {
    const h = await harness();
    const fails = imported(`import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
      const { writeSync, fsyncSync } = fs;
      let next = 0; // 1: that row was just written; 2: its flush has failed
      fs.writeSync = (fd, bytes, ...rest) => {
        if (next === 0 && String(bytes).startsWith('{"row":"round","n":2,')) next = 1;
        return writeSync(fd, bytes, ...rest);
      };
      fs.fsyncSync = (fd) => {
        fsyncSync(fd);
        if (next === 1) throw (next = 2, new Error("EIO: i/o error, fsync"));
      };
      syncBuiltinESMExports();`);
    const r = h.tachi([...OFF, "--until", hostCheck(h, 1, 0), "--max-rounds", "3"], { imports: [fails] });
    expect(await r.closed).toBe(1);
    const { id, state } = left(h);
    expect(lines(r.stderr())).toEqual([failed(1, 3, 1), recordNotWritten("EIO: i/o error, fsync"), notFinished(id)]);
    expect(rowsOf(h, id).slice(-4).map((row) => row.row)).toEqual(["check ended", "round", "check output", "ended"]);
    expect(state).toMatchObject({ roundsUsed: 1, nextRound: 2, ended: "notWritten", used: { requests: 1 } });
    const list = h.tachi(["loop"]);
    expect([await list.closed, list.stderr()]).toEqual([0, ""]);
    expect(list.stdout()).toMatch(new RegExp(`  ${id}  .*  round 2 of 3  its record could not be written  `));
    const again = h.resume([id]);
    expect([await again.closed, lines(again.stderr())]).toEqual([0, [...goesOn(id, 3), checkLine(2, 3, "passed")]]);
    carriedOn(h.sent[1]!, "fix it", undefined);
    expect([h.sent.length, checksRun(h), records(h)]).toEqual([2, 2, []]);
  });

  // The conversation alone is held here, as by an earlier Tachikoma, which knew of no loops.
  it("resume: the session is open elsewhere", async () => {
    const h = await harness();
    const { id, files } = await outOfRounds(h, [1, 0]);
    const folder = sessionsDir(h.proj, h.data);
    const open = openSession(folder, id)!;
    onTestFinished(() => open.release()); // also when it fails
    const before = [files(), inFolder(folder)];
    expect(await answer(h.resume([id, "--max-rounds", "2"]))).toEqual([1, "", `${sessionOpen(id)}\n`]);
    expect([files(), inFolder(folder)]).toEqual(before); // no copy of it either
    expect([h.sent.length, underLock(h, id, () => "taken")]).toEqual([1, "taken"]);
    open.release();
    const r = h.resume([id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([0, "done\n", [...goesOn(id, 2), checkLine(2, 2, "passed")]]);
    expect([inFolder(folder), records(h)]).toEqual([[`${id}.jsonl`], []]);
  });

  // The file of now names no lead, a mode that is refused with the sandbox off, and no kind of dangerous command to leave unchecked,
  // as the file of the loop's start did. That the loop's own conversation is opened shows in the mend of its last line, torn here.
  it("resume: no lead is set up now", async () => {
    const h = await harness();
    const off = ["installing software" as const];
    settings(h, { lead: "openai:lead", dangerousCommands: { off } });
    const r = h.tachi(["--no-memory", "--sandbox", "off", "-p", "fix it", "--until", hostCheck(h, 1, 0), "--max-rounds", "1"]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    rmSync(settingsDir(h.home), { recursive: true });
    settings(h, { mode: "never" });
    const { mended } = tear(path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`));
    const again = h.resume([id, "--max-rounds", "2"]);
    expect([await again.closed, again.stdout()]).toEqual([0, "done\n"]);
    expect(lines(again.stderr())).toEqual([
      checkOffLine({ add: [], off }), carryingOn(id, 2, 2), "Resumed: fix it.", "1 damaged lines of this session were skipped.", checkLine(2, 2, "passed"),
    ]);
    expect(mended().filter((line) => line.startsWith('{"t":"lead"'))).toEqual([]);
    expect([h.sent.map((request) => (request as { model?: string }).model), records(h)]).toEqual([["lead", "lead"], []]);
  });

  // Its key is not set any more. Neither the settings file nor a flag named the model, so neither is blamed: the line names the loop
  // and which of its models it is. A loop whose record names a model that no launch would take stands for one whose provider is gone.
  it("resume: a saved model that is not set up now", async () => {
    const h = await harness();
    const { id, record, files } = await outOfRounds(h, [1], "--fallback", "openrouter:spare");
    const before = files();
    const gone = (which: string, model: string, reason: string) =>
      `Loop ${id} cannot be carried on: its saved ${which}, ${model}, cannot be used (${reason}).\n`;
    const r = h.resume([id, "--max-rounds", "2"], { env: { OPENROUTER_API_KEY: "" } });
    expect(await answer(r)).toEqual([1, "", gone("fallback", "openrouter:spare", "Set OPENROUTER_API_KEY to use openrouter")]);
    expect([files(), h.sent.length]).toEqual([before, 1]);
    const cases = [
      ["lead", "gone:a\u001b[2Jb", expect.stringMatching(/^Loop \S+ cannot be carried on: its saved lead, gone:a\\u001b\[2Jb, cannot be used \(Unknown provider "gone"\. Known: anthropic, [^\u001b]*\)\.\n$/)],
      // Signed out of ChatGPT: a resume takes no other lead, so that advice is left out.
      ["fallback", "chatgpt:x", gone("fallback", "chatgpt:x", "Not signed in to ChatGPT. Sign in with `tachi login chatgpt` (or /login chatgpt in a session)")],
      ["worker", "claude-code:opus", gone("worker", "claude-code:opus", workerAsModel("", "claude-code:opus"))],
      ["judge", "judge", gone("judge", "judge", 'Expected <provider>:<model>, e.g. anthropic:claude-opus-5-5 (got "judge")')],
    ] as const;
    for (const [which, model, line] of cases) {
      savedAs(record, { lead: "openai:lead", fallback: null, worker: null, judge: null, [which]: model });
      expect(await answer(h.resume([id, "--max-rounds", "2"]))).toEqual([1, "", line]);
    }
    expect(h.sent).toHaveLength(1);
  });

  // An until-done loop in copy mode with its one round used up, and an edit of the user's in the copy it left. `left`: everything
  // of the copy, each file with its bytes and its time, and the loop's record and conversation.
  const copyOutOfRounds = async (h: Harness, ...codes: number[]) => {
    boxCheck(h, 1, ...codes);
    expect(await h.tachi([...LEAD, "--sandbox", "copy", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"]).closed).toBe(3);
    const { id } = left(h);
    const copy = path.join(h.data, "copies", id);
    writeFileSync(path.join(copy, "work", "mine.txt"), "an edit\n");
    const tree = () => [copy, ...readdirSync(copy, { recursive: true }).map((name) => path.join(copy, name as string))].map((file) => {
      const { ino, mtimeMs } = statSync(file);
      return statSync(file).isFile() ? [file, ino, mtimeMs, readFileSync(file, "latin1")] : [file, ino];
    });
    const texts = () => [recordFile(recordFolder(loops(h), id)), path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`)].map((file) => readFileSync(file, "utf8"));
    const asked = h.calls().length;
    return { id, copy, tree, left: () => [tree(), ...texts()], calls: () => h.calls().slice(asked) };
  };
  // A writer's folder of this loop's, with this record. The repair of the loop's own resume looks at it whatever process the record
  // names, also one that is still running.
  const writerOf = (h: Harness, id: string, name: string, record: string) => {
    const folder = path.join(h.data, "writers", id, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "record.json"), record);
    return folder;
  };

  it("resume: copy mode", async () => {
    const h = await harness();
    const { id, tree, calls } = await copyOutOfRounds(h, 1, 0);
    const [before, box] = [tree(), `tachikoma-loop-${id}`];
    const r = h.resume([id, "--max-rounds", "5"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\ndone\n"]);
    expect(lines(r.stderr())).toEqual([
      "Starting the sandbox...", expect.stringContaining(`${keptCopyOf(h.proj)}, network `), ...goesOn(id, 5),
      failed(2, 5, 1), checkLine(3, 5, "passed"), `Changes kept for review: tachi review ${id}`,
    ]);
    // The container an earlier run may have left goes first, by the name the new one then has; the copy has its repository already.
    const [rm, run] = [calls().findIndex((c) => c[0] === "rm" && c.includes(box)), calls().findIndex((c) => c[0] === "run")];
    expect([calls()[rm], calls()[run]!.slice(calls()[run]!.indexOf("--name")).slice(0, 2)]).toEqual([["rm", "-f", box], ["--name", box]]);
    expect(rm).toBeLessThan(run);
    expect(calls().filter((c) => c[0] === "run" || c.includes("git"))).toHaveLength(1);
    expect([tree(), copies(h), records(h), readdirSync(h.proj)]).toEqual([before, [id], [], ["notes.txt"]]); // the same folder, with the edit
    // Nothing but the loop changes the copy, so the model is not told that files may have changed.
    const [, second, third] = h.sent as [Request, Request, Request];
    const parts = (sandbox: "off" | "copy") => carriedOnPrompt("fix it", sandbox).map((part) => (part as { text: string }).text.trim());
    for (const words of [...parts("copy"), lastSaid(failedCheck("CHECK it", 1))]) expect(lastText(second).split(words), words).toHaveLength(2);
    expect(lastText(second)).not.toContain(parts("off")[2]);
    expect(lastText(third)).not.toContain("The last check");
    expect([lastText(third).includes("check 2 has run"), h.sent.length]).toEqual([true, 3]);
  });

  // A launch that ends before its session removes the copy it made; the kept one is the only place of the loop's work and the user's
  // edits (answers.md item 234).
  it("resume: copy mode, Docker fails and the kept copy stays", async () => {
    const h = await harness();
    const loop = await copyOutOfRounds(h);
    const before = loop.left();
    h.box("hold-start");
    h.box("start", "fail");
    const r = h.resume([loop.id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    expect(lines(r.stderr())).toEqual(["Starting the sandbox...", expect.stringContaining("made-up failure.")]);
    expect([loop.left(), copies(h), h.sent.length]).toEqual([before, [loop.id], 1]);
    expect(loop.calls()).toContainEqual(["start begun"]);
  });

  // A resume takes neither --sandbox nor --network, so it says so after each line that advises one of them (piece 39).
  const STAYS = "A loop goes on with the sandbox and network it was started with, so --sandbox and --network cannot be changed here.";
  it("resume: copy mode, Docker's lines that advise another sandbox or network", async () => {
    const h = await harness();
    settings(h, { network: "sites", allowedSites: ["example.com"] });
    const loop = await copyOutOfRounds(h);
    const before = loop.left();
    const go = async (env = {}) => {
      const r = h.resume([loop.id, "--max-rounds", "2"], { env });
      expect([await r.closed, r.stdout()]).toEqual([1, ""]);
      expect([loop.left(), h.sent.length]).toEqual([before, 1]); // so it is true that the copy is kept
      return lines(r.stderr());
    };
    h.box("missing");
    expect(await go()).toEqual([NOT_INSTALLED, `${STAYS} Its copy is kept.`]);
    rmSync(path.join(h.top, "box", "missing"));
    expect(await go({ TACHI_TEST_STANDIN_DOCKER: "sites-leak" })).toEqual([
      "Starting the sandbox...", holdLine("the box connected straight to an outside address"), `${STAYS} Its copy is kept.`,
    ]);
  });

  // A loop made in a live link that is now refused: where folders ignore letter case for that, and elsewhere for want of git.
  it("resume: live link is refused", async () => {
    const h = await harness();
    const { id, record, files } = await outOfRounds(h);
    savedAs(record, { sandbox: "live" });
    const before = files();
    const line = process.platform === "linux" ? "Live link needs git on this PC to read git's settings; use --sandbox copy, or install git." : CASE_REFUSED;
    expect(await answer(h.resume([id, "--max-rounds", "2"]))).toEqual([1, "", `${line}\n${STAYS}\n`]);
    expect([files(), h.sent.length]).toEqual([before, 1]);
  });

  // The loop goes on without that server. Its copy goes at the end, as the check then passes with nothing to review.
  it("resume: copy mode, an MCP server that the network keeps off", async () => {
    const h = await harness();
    settings(h, { mcpServers: { far: { type: "http", url: "https://example.invalid/mcp" } } });
    boxCheck(h, 1, 0);
    const words = [...LEAD, "--sandbox", "copy", "-p", "fix it"];
    const off = expect.stringMatching(/^note: MCP servers marked "host" and remote servers are off: .* Start with --network on to use them\.$/);
    const first = h.tachi([...words, "--until", "CHECK it", "--max-rounds", "1"]);
    expect(await first.closed).toBe(3);
    expect(lines(first.stderr())).toContainEqual(off);
    expect(first.stderr()).not.toContain(STAYS);
    const r = h.resume([left(h).id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
    const said = lines(r.stderr());
    expect(said.filter((line) => line.includes("MCP") || line.includes(STAYS))).toEqual([off, `note: ${STAYS}`]);
    expect(copies(h)).toEqual([]);
  });

  // Release 13a, part 2b, piece 22: a launch that ends before the loop runs again leaves the copy, the user's edit in it, the record
  // and the conversation as they were, so the loop can be carried on once the cause is gone.
  describe("a resume in copy mode that fails", () => {
    const STARTING = "Starting the sandbox...";
    const without = (h: Harness, name: string) => rmSync(path.join(h.top, "box", name)); // Docker no longer does this
    const kinds = (texts: string[]) => texts.filter(Boolean).map((line) => (JSON.parse(line) as { t: string }).t);

    // The conversation was opened meanwhile by another model with the sandbox off, so a loop that goes on writes in it that its own
    // model and sandbox are back. A crash then tore its last line, which is mended at each opening.
    it("resume: Docker fails on a torn session, and nothing is kept", async () => {
      const h = await harness();
      const { id, tree, left: all, calls } = await copyOutOfRounds(h, 0);
      const conversation = path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`);
      const at = new Date().toISOString();
      const other = [{ t: "lead", at, lead: "openai:other" }, { t: "system", at, system: "another", box: false, setup: { sandbox: "off", git: "none" } }];
      appendFileSync(conversation, other.map((line) => `${JSON.stringify(line)}\n`).join(""));
      const { mended } = tear(conversation);
      const [copy, record] = all();
      h.box("name-taken");
      const r = h.resume([id, "--max-rounds", "2"]);
      expect([await r.closed, r.stdout()]).toEqual([1, ""]);
      expect(lines(r.stderr())).toEqual([STARTING, expect.stringContaining("is already in use by container")]);
      expect([tree(), all()[1], mended(), h.sent.length]).toEqual([copy, record, [""], 1]);
      without(h, "name-taken");
      // The raised limit was not kept, so the loop has none left until it is typed again.
      const [before, asked] = [all(), calls().length];
      expect(await answer(h.resume([id]))).toEqual([1, "", `${nothingLeft(id, "rounds", "1", "1", "2")}\n`]);
      expect([all(), calls().length]).toEqual([before, asked]);
      const on = h.resume([id, "--max-rounds", "2"]);
      expect([await on.closed, on.stdout()]).toEqual([0, "done\n"]);
      expect(lines(on.stderr())).toEqual(expect.arrayContaining([carryingOn(id, 2, 2), checkLine(2, 2, "passed")]));
      expect([tree(), kinds(mended()).slice(0, 3), h.sent.length]).toEqual([copy, ["lead", "system", "message"], 2]);
    });

    // First the line and code of any launch (tests/cli.test.ts has them), with Docker asked only whether it runs; then the container an
    // earlier run may have left still has the copy, so no other starts over it.
    it("resume: Docker is not running, then the removal fails", async () => {
      const h = await harness();
      const loop = await copyOutOfRounds(h);
      const before = loop.left();
      h.box("down");
      expect(await answer(h.resume([loop.id, "--max-rounds", "2"]))).toEqual([1, "", `${NOT_RUNNING}\n`]);
      expect([loop.left(), loop.calls().map(([verb]) => verb)]).toEqual([before, ["version"]]);
      without(h, "down");
      h.box("rm-fails");
      const line = containerStays(loop.id, "docker: Error response from daemon: made-up failure to remove.");
      expect(await answer(h.resume([loop.id, "--max-rounds", "2"]))).toEqual([1, "", `${STARTING}\n${line}\n`]);
      expect([loop.left(), h.sent.length]).toEqual([before, 1]);
      expect(loop.calls().filter(([verb]) => verb === "rm" || verb === "run")).toEqual([["rm", "-f", `tachikoma-loop-${loop.id}`]]);
    });

    it("resume: Ctrl-C while the box starts", async () => {
      const h = await harness();
      const loop = await copyOutOfRounds(h, 0);
      const before = loop.left();
      h.box("hold-start");
      const r = h.resume([loop.id, "--max-rounds", "2"]);
      await h.until(() => expect(loop.calls()).toContainEqual(["start begun"]));
      h.ctrlC();
      expect(await answer(r)).toEqual([CTRL_C, "", `${STARTING}\n`]);
      expect([loop.left(), h.sent.length]).toEqual([before, 1]);
      rmSync(path.join(h.top, "ctrl-c")); // or the next launch would be pressed too
      without(h, "hold-start");
      const on = h.resume([loop.id, "--max-rounds", "2"]);
      expect([await on.closed, on.stdout()]).toEqual([0, "done\n"]);
      expect(lines(on.stderr())).toEqual(expect.arrayContaining([carryingOn(loop.id, 2, 2), checkLine(2, 2, "passed")]));
      expect([loop.tree(), records(h), h.sent.length]).toEqual([before[0], [], 2]);
      // Docker may have made the container whose start was cut off, so it is removed by its name before the next start.
      const box = `tachikoma-loop-${loop.id}`;
      expect(loop.calls().flatMap((c) => (c[0] === "rm" ? [c.at(-1)] : c[0] === "run" ? ["run"] : []))).toEqual([box, "run", box, "run", "b0x"]);
    });
  });

  it("resume: copy mode, a merge cut short is undone first, and said", async () => {
    const h = await harness();
    const { id, copy } = await copyOutOfRounds(h, 0);
    const work = path.join(copy, "work");
    const writer = writerOf(h, id, "t1", JSON.stringify({ id: "t1", description: "helps", pid: process.pid, to: work, copy: id }));
    await startLog(writer, 1, { target: work, backups: path.join(h.top, "backups") });
    const r = h.resume([id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
    expect(lines(r.stderr()).slice(0, 2)).toEqual([mergeUndone("t1", work), "Starting the sandbox..."]);
  });

  // The loop does not go on unless the repair says that its copy is clear, and Docker is then not asked for a box.
  it("resume: copy mode, the merge repair cannot tell", async () => {
    const h = await harness();
    const loop = await copyOutOfRounds(h);
    const writer = writerOf(h, loop.id, "t1\u202e", "{");
    const before = loop.left();
    const error = `${path.join(writer, "record.json")} is not valid JSON: line 1, column 2`;
    expect(await answer(h.resume([loop.id, "--max-rounds", "2"]))).toEqual([1, "", `${visible(mergeUnchecked(loop.id, error))}\n`]);
    expect([loop.left(), loop.calls(), h.sent.length]).toEqual([before, [], 1]);
  });

  // The repair itself made to fail, as nothing here can from outside.
  it.each([
    ["throws", 'throw new Error("made-up failure")', (id: string) => mergeUnchecked(id, "made-up failure")],
    ["gives no answer", "return { lines: [] }", mergeOutstanding],
  ])("resume: copy mode, the merge repair %s", async (_what, body, line) => {
    const h = await harness();
    const loop = await copyOutOfRounds(h);
    const before = loop.left();
    const [real, broken] = ["export async function recoverWriters(", `export async function recoverWriters() { ${body}; }\nasync function real(`];
    const hooks = `export async function load(url, context, next) {
      const got = await next(url, context);
      if (!url.endsWith("/sandbox/writerCopy.js")) return got;
      return { ...got, source: String(got.source).replace(${JSON.stringify(real)}, ${JSON.stringify(broken)}) };
    }`;
    const module = imported(`import { register } from "node:module"; register(${JSON.stringify(imported(hooks))});`);
    expect(await answer(h.resume([loop.id, "--max-rounds", "2"], { imports: [module] }))).toEqual([1, "", `${line(loop.id)}\n`]);
    expect([loop.left(), loop.calls(), h.sent.length]).toEqual([before, [], 1]);
  });

  // Part 2b's piece 23: a loop carried on is one process's at a time, and a merge that had changed files of its copy is put back whole.
  describe("met by other commands, or over a merge cut short", () => {
    // Every file and folder in this one, each file with its bytes.
    const inside = (folder: string) =>
      readdirSync(folder, { recursive: true }).map(String).sort().map((name) => {
        const file = path.join(folder, name);
        return statSync(file).isFile() ? [name, readFileSync(file, "latin1")] : [name];
      });
    // A subagent's merge into the loop's copy, cut for good once its last file was in place, as a crash cuts it: the user's edit
    // changed, a file removed, and one added in a new folder. The subagent's folder.
    const halfMerged = async (h: Harness, { id, copy }: { id: string; copy: string }) => {
      const work = path.join(copy, "work");
      const writer = await writerCopy(work, { session: id, id: "t1", description: "helps", copy: id }, h.data);
      if ("refused" in writer) throw new Error(writer.refused);
      writeFileSync(path.join(writer.work, "mine.txt"), "the subagent's\n");
      rmSync(path.join(writer.work, "notes.txt"));
      mkdirSync(path.join(writer.work, "new"));
      writeFileSync(path.join(writer.work, "new", "file.txt"), "the subagent's\n");
      const plan = await checkMerge(writer, { host: work }, { protectedOf: () => undefined });
      const backups = backupsPlace({ kind: "session", data: h.data, copy: id }, id, "t1");
      await new Promise<void>((resolve, reject) => {
        const step = (at: string, rel: string) => (at === "moved" && rel === "new/file.txt" ? (resolve(), new Promise<void>(() => {})) : undefined);
        writeMerge(writer, { host: work }, work, plan, { backups, step }).then((got) => reject(new Error(`the merge ended: ${got.kind}`)), reject);
      });
      return writer.folder;
    };

    it("resume: two terminals, and tachi review meanwhile", async () => {
      let reply!: (reply: Reply) => void;
      const held = new Promise<Reply>((resolve) => (reply = resolve));
      const h = await harness((n) => (n === 2 ? held : { text: "done" }));
      const loop = await copyOutOfRounds(h, 0);
      const first = h.resume([loop.id, "--max-rounds", "2"]);
      await h.until(() => expect(h.sent).toHaveLength(2));
      const holder = { pid: first.child.pid!, what: "a running loop" } as const;
      const before = [loop.left(), loop.calls()];
      expect(await answer(h.resume([loop.id, "--max-rounds", "9"]))).toEqual([1, "", `${loopInUse(loop.id, holder)}\n`]);
      expect(await answer(h.tachi(["review", loop.id]))).toEqual([1, "", `${copyInUse(loop.id, holder)}\n`]);
      expect([first.child.exitCode, h.sent.length]).toEqual([null, 2]); // still held, so both were refused while it ran
      expect([loop.left(), loop.calls()]).toEqual(before);
      reply({ text: "done" });
      expect([await first.closed, first.stdout(), records(h)]).toEqual([0, "done\n", []]);
      expect(first.stderr()).toContain(checkLine(2, 2, "passed"));
    });

    // One merge, met three times: while the subagent's folder is in use, while a box runs over the copy, and with neither.
    it("resume: a writer's lock is held, then the repair is put off, then the half-done merge is undone first", async () => {
      const h = await harness();
      const loop = await copyOutOfRounds(h, 0);
      const work = path.join(loop.copy, "work");
      const was = inside(work);
      const writer = await halfMerged(h, loop);
      expect(inside(work)).toEqual([["mine.txt", "the subagent's\n"], ["new"], [path.join("new", "file.txt"), "the subagent's\n"]]);
      const half = [loop.left(), inside(writer)];
      const refused = async (line: string, asked: string[], env: Record<string, string> = {}) => {
        const calls = loop.calls().length;
        expect(await answer(h.resume([loop.id, "--max-rounds", "2"], { env }))).toEqual([1, "", `${line}\n`]);
        expect(loop.calls().slice(calls).map(([verb]) => verb)).toEqual(asked); // what runs, and no box started or removed
        expect([[loop.left(), inside(writer)], h.sent.length]).toEqual([half, 1]);
      };

      const letGo = tryLock(writerLock(writer))!; // by this process, which is not the resume's
      onTestFinished(letGo); // also when it fails
      await refused(mergeUnchecked(loop.id, lockInUse(writerLock(writer))), ["ps", "network"]);
      letGo();
      await refused(mergeOutstanding(loop.id), ["ps", "network", "ps"], { TACHI_TEST_STANDIN_DOCKER: "stuck" });

      h.box("hold-start");
      const r = h.resume([loop.id, "--max-rounds", "2"]);
      await h.until(() => expect(loop.calls()).toContainEqual(["start begun"]));
      expect([inside(work), h.sent.length]).toEqual([was, 1]); // before a box is there, and before the model is asked anything
      h.box("start");
      expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
      expect(lines(r.stderr()).slice(0, 2)).toEqual([mergeUndone("t1", work), "Starting the sandbox..."]);
      expect(inside(work)).toEqual(was);
    });
  });

  // Another model led the conversation last, so the launch would say in it that the loop's own leads again.
  it("resume: the record cannot be written", async () => {
    const h = await harness();
    const { id, record, conversation } = await outOfRounds(h);
    appendFileSync(conversation, `${JSON.stringify({ t: "lead", at: new Date().toISOString(), lead: "openai:other" })}\n`);
    const [before, { mended }] = [readFileSync(record, "utf8"), tear(conversation)];
    chmodSync(record, 0o444);
    onTestFinished(() => chmodSync(record, 0o666));
    const r = h.resume([id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    const shown = lines(r.stderr());
    expect(shown).toHaveLength(1); // that line alone
    expect(errorIn(shown[0], recordNotWritten)).toContain(record);
    expect([readFileSync(record, "utf8"), mended(), h.sent.length, checksRun(h)]).toEqual([before, [""], 1, 1]);
  });

  // The conversation can be read, and not added to, from the start; or it goes while the first reply is waited for, as in "until:
  // the conversation stops being saved", whose lines and ending these are.
  it.each([["before the first request", 1], ["between requests", 2]])("resume: the session stops saving %s", async (_when, sent) => {
    let reply!: (reply: Reply) => void;
    const first = new Promise<Reply>((resolve) => (reply = resolve));
    const h = await harness((n) => (n === 2 ? first : { text: "done" }));
    const { id, conversation } = await outOfRounds(h, [1, 0]);
    const before = rowsOf(h, id);
    if (sent === 1) {
      chmodSync(conversation, 0o444);
      onTestFinished(() => chmodSync(conversation, 0o666));
      reply(READS); // for a request there should not be
    }
    const r = h.resume([id, "--max-rounds", "2"]);
    if (sent === 2) {
      await h.until(() => expect(h.sent).toHaveLength(2));
      rmSync(conversation);
      mkdirSync(conversation);
      reply(READS);
    }
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    const shown = lines(r.stderr());
    expect(shown.slice(0, 2)).toEqual(goesOn(id, 2));
    expect(shown[2]).toContain(`Saving this session stopped: ${conversation}`);
    errorIn(shown[3], conversationNotSaved);
    expect(shown.slice(4)).toEqual([notFinished(id)]);
    expect(added(h, id, before).at(-1)).toMatchObject({ row: "ended", how: "notSaved" });
    expect([h.sent.length, checksRun(h)]).toEqual([sent, 1]);
  });

  // The loop has half an hour behind it, and the clock goes two hours on as its conversation is opened, so the budget is made with
  // its limit run out: its own stop comes before anything is asked of it.
  it("resume: the time runs out during the set-up", async () => {
    const h = await harness();
    const { id } = await outOfRounds(h, [1, 0], "--max-time", "1h", "--time-counts", "wall");
    const [USED, MOVED] = [1_800_000, 7_200_000];
    addRow(recordFolder(loops(h), id), { row: "time", time: USED });
    const before = rowsOf(h, id);
    const clock = imported(`const { Transcript } = await import(process.env.TACHI_TEST_BUILD + "core/transcript.js");
      const [real, { mend }] = [Date.now, Transcript.prototype];
      let moved = 0;
      Date.now = () => real() + moved;
      Transcript.prototype.mend = function () {
        moved = ${MOVED};
        return mend.call(this);
      };`);
    const r = h.resume([id, "--max-rounds", "2"], { imports: [clock] });
    expect([await r.closed, r.stdout()]).toEqual([3, ""]);
    expect(lines(r.stderr())).toEqual([...goesOn(id, 2), expect.stringMatching(/^The time limit ran out: 2h30m of 1h /), ...TOTALS, notFinished(id, "time")]);
    const now = added(h, id, before);
    expect(now).toEqual([expect.objectContaining({ row: "running again" }), expect.objectContaining({ row: "ended", how: "time" })]);
    expect(now[0]!.time).toBeGreaterThanOrEqual(USED + MOVED);
    expect([h.sent.length, checksRun(h)]).toEqual([1, 1]);
  });

  // Ctrl-C before the run's own listener is on. The loop has run by then, so its record says how it ended: a stop, not a crash
  // (answers.md item 41).
  it("resume: Ctrl-C just after the loop runs again", async () => {
    const h = await harness();
    const { id } = await outOfRounds(h);
    const before = rowsOf(h, id);
    const press = imported(`const { Session } = await import(process.env.TACHI_TEST_BUILD + "core/session.js");
      const { load } = Session.prototype;
      Session.prototype.load = function (...given) {
        process.emit("SIGINT", "SIGINT");
        return load.apply(this, given);
      };`);
    const r = h.resume([id, "--max-rounds", "2"], { imports: [press] });
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([CTRL_C, "", goesOn(id, 2)]);
    expect(added(h, id, before).at(-1)).toMatchObject({ row: "ended", how: "stopped" });
    expect([left(h).state.ended, h.sent.length]).toEqual(["stopped", 1]);
  });

  // The signal's exit waits for search's close, held here until the loop's own end has come, as in "until: a signal in a reply stops
  // the loop while its exit waits": the listener that ends a take-over's wait does not end the launch then.
  it("resume: a signal while the model answers", async () => {
    let reply!: (reply: Reply) => void;
    const second = new Promise<Reply>((resolve) => (reply = resolve));
    const h = await harness((n) => (n === 2 ? second : { text: "done" }));
    const { id } = await outOfRounds(h, [1, 0]);
    const before = rowsOf(h, id);
    const sig = exitSignals(process.platform).at(-1)!;
    const { module, send, outlived } = signal(h, sig);
    const held = imported(`const { Search } = await import(process.env.TACHI_TEST_BUILD + "search/search.js");
      const { close } = Search.prototype;
      let signals = false; // the next close is the signal's
      process.once(${JSON.stringify(sig)}, () => (signals = true));
      Search.prototype.close = function () {
        if (!signals) return close.call(this);
        signals = false;
        return new Promise((resolve) => process.once("SIGINT", resolve));
      };
      setInterval(() => {}, 1000);`);
    const r = h.resume([id, "--max-rounds", "2"], { imports: [module, held] });
    await h.until(() => expect(h.sent).toHaveLength(2));
    send();
    await h.until(() => expect(outlived()).toBe(true));
    reply({ text: "late" });
    await h.until(() => expect(lines(r.stderr()).at(-1)).toBe(notFinished(id)));
    h.ctrlC();
    expect(await r.closed).toBe(128 + constants.signals[sig]);
    expect(added(h, id, before).at(-1)).toMatchObject({ row: "ended", how: "stopped" });
    expect([h.sent.length, checksRun(h)]).toEqual([2, 1]);
  });

  // The wait for the skills, which a prompt of /loop has, comes between the take-over and the launch's own listeners.
  it("resume: a signal before the loop runs again", async () => {
    const h = await harness();
    const skill = path.join(settingsDir(h.home), "skills", "loop");
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), "---\nname: loop\ndescription: Loop\n---\nCount the red kites.\n");
    const { id, files } = await outOfRounds(h, [1], "-p", "/loop");
    const before = files();
    for (const sig of [...exitSignals(process.platform), "SIGINT"] as const) {
      const module = imported(`const { Registry } = await import(process.env.TACHI_TEST_BUILD + "skills/registry.js");
        const { open } = Registry;
        Registry.open = async (...given) => {
          const opened = await open.apply(Registry, given);
          process.emit("${sig}", "${sig}");
          return opened;
        };`);
      expect(await answer(h.resume([id, "--max-rounds", "2"], { imports: [module] })), sig).toEqual([128 + constants.signals[sig], "", ""]);
      expect([files(), h.sent.length], sig).toEqual([before, 1]);
    }
  });

  // A window's Restore code in the loop's conversation was cut off by a crash. Its clean-up waits here for the project's merge lock,
  // which this test holds, and Ctrl-C comes once the launch waits for the clean-up.
  it("resume: Ctrl-C while an interrupted restore is cleaned up", async () => {
    const h = await harness();
    const { id, conversation } = await outOfRounds(h);
    const folder = path.join(path.dirname(sessionPaths(sessionsDir(h.proj, h.data), id).pictures), "restores", "r1");
    const restoring = { t: "restoring", at: new Date().toISOString(), id: "r1", n: 1, files: [path.join(h.proj, "notes.txt")], folder };
    appendFileSync(conversation, `${JSON.stringify(restoring)}\n`);
    const before = rowsOf(h, id);
    let letGo!: () => void;
    const holding = inMergeLock(h.proj, () => new Promise<void>((resolve) => (letGo = resolve)), { data: h.data });
    await h.until(() => expect(letGo).toBeDefined());
    onTestFinished(() => letGo()); // also when it fails
    const press = imported(`const { Servers } = await import(process.env.TACHI_TEST_BUILD + "mcp/servers.js");
      const { startAll } = Servers.prototype;
      Servers.prototype.startAll = function () {
        setImmediate(() => process.emit("SIGINT", "SIGINT")); // no wait comes before the clean-up's
        return startAll.call(this);
      };`);
    const r = h.resume([id, "--max-rounds", "2"], { imports: [press] });
    expect([await r.closed, r.stdout()]).toEqual([CTRL_C, ""]);
    expect(r.stderr()).toContain(mergeUnderWay(h.proj));
    expect(added(h, id, before).at(-1)).toMatchObject({ row: "ended", how: "stopped" });
    expect([left(h).state.ended, h.sent.length]).toEqual(["stopped", 1]);
    letGo();
    await holding;
  });

  it("resume: a saved /loop whose skill is gone", async () => {
    const h = await harness();
    const skill = path.join(settingsDir(h.home), "skills", "loop");
    mkdirSync(skill, { recursive: true });
    writeFileSync(path.join(skill, "SKILL.md"), "---\nname: loop\ndescription: Loop\n---\nCount the red kites.\n");
    const r = h.tachi([...LEAD, "--sandbox", "off", "-p", "/loop", "--until", hostCheck(h, 1), "--max-rounds", "1"]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    const before = rowsOf(h, id);
    rmSync(skill, { recursive: true });
    expect(await answer(h.resume([id, "--max-rounds", "2"]))).toEqual([1, "", `${LOOP_IN_PRINT}\n`]);
    expect([rowsOf(h, id), h.sent.length]).toEqual([before, 1]);
  });

  // Release 13a, part 2b, piece 24: what a loop used before it was carried on still counts, and what it was started with comes back,
  // whatever was changed or opened in between.
  describe("what a resume counts and brings back", () => {
    const modelsOf = (h: Harness) => h.sent.map((request) => (request as { model?: string }).model);
    const [MINUTE, DAY] = [60_000, 86_400_000];
    // The program's clock, `days` ahead of this computer's from the start, and `minutes` more once `move` is called.
    const clock = (h: Harness, name: string, minutes: number, days = 0) => {
      const file = path.join(h.top, name);
      const module = imported(`import { existsSync } from "node:fs";
        const real = Date.now;
        let on = false;
        Date.now = () => real() + ${days * DAY} + ((on ||= existsSync(${JSON.stringify(file)})) ? ${minutes * MINUTE} : 0);`);
      return { module, move: () => writeFileSync(file, "") };
    };

    // The request the crash cut off may have been paid for, so it counts: one of the two is left, where two rounds would have fitted.
    // It comes in round 1 again, in the copy in which nothing was changed yet. Unfinished again, the loop keeps that copy, though there
    // is nothing to review in it.
    it("resume: killed in a request, cut before its first edit", async () => {
      const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : { text: "done" }));
      boxCheck(h, 1, 1);
      const first = h.tachi([...COPY, "--max-requests", "2"]);
      await h.until(() => expect(h.sent).toHaveLength(1));
      await killToResume(h, first);
      const { id } = left(h);
      const r = h.resume([id]);
      expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
      expect(lines(r.stderr()).slice(2)).toEqual([
        carryingOn(id, 1, 3), "Resumed: fix it.", failed(1, 3, 1), requestsRanOut(2), `Changes kept for review: tachi review ${id}`, ...TOTALS, notFinished(id, "requests"),
      ]);
      const parts = carriedOnPrompt("fix it", "copy").map((part) => (part as { text: string }).text.trim());
      for (const words of parts) expect(lastText(h.sent[1]!)).toContain(words);
      expect(lastText(h.sent[1]!)).not.toContain("The last check"); // none was run
      expect([h.sent.length, left(h).state.used.requests, copies(h), h.calls().filter((c) => c[0] === "run").length]).toEqual([2, 2, [id], 2]);
      const copy = path.join(h.data, "copies", id);
      expect([existsSync(path.join(copy, MANIFEST)), readdirSync(path.join(copy, "work"))]).toEqual([true, ["notes.txt"]]);
    });

    // 40 minutes of the hour were used in a request, then a day went by. The model is told what is left, and 30 minutes more are too many.
    it("resume: the time goes on", async () => {
      let reply!: (reply: Reply) => void;
      const second = new Promise<Reply>((resolve) => (reply = resolve));
      const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : second));
      const [before, later] = [clock(h, "moved", 40), clock(h, "moved-again", 30, 1)];
      const first = h.tachi([...OFF, "--until", hostCheck(h, 0), "--max-time", "1h"], { imports: [before.module] });
      await h.until(() => expect(h.sent).toHaveLength(1));
      before.move();
      h.ctrlC();
      expect(await first.closed).toBe(CTRL_C);
      rmSync(path.join(h.top, "ctrl-c")); // or the resume would be pressed too
      const { id } = left(h);
      const r = h.resume([id], { imports: [later.module] });
      await h.until(() => expect(h.sent).toHaveLength(2));
      const asked = lastText(h.sent[1]!);
      expect(asked.slice(asked.indexOf("carried on"))).toContain("time 40m used of 1h, 20m left (only time spent working counts)");
      later.move();
      reply({ text: "done" });
      expect(await r.closed).toBe(3);
      expect(lines(r.stderr())).toEqual([
        carryingOn(id, 1), "Resumed: fix it.", expect.stringMatching(/^The time limit ran out: 1h10m of 1h \(working time\)/), ...TOTALS, notFinished(id, "time"),
      ]);
      const { time } = left(h).state.used;
      expect([time >= 70 * MINUTE, time < 75 * MINUTE, checksRun(h)]).toEqual([true, true, 0]);
    });

    it("resume: the lead, and the conversation opened with -p -r says it does not use the copy", async () => {
      const h = await harness();
      const loop = await copyOutOfRounds(h, 0);
      const [copy, record] = loop.left();
      const other = h.tachi(["--lead", "openai:other", "--no-memory", "-p", "and you?", "-r", loop.id]);
      expect([await other.closed, other.stdout()]).toEqual([0, "done\n"]);
      expect(lines(other.stderr())).toEqual(["Resumed: fix it.", keptCopyNotUsed(loop.id), expect.stringMatching(/^The sandbox setting has changed /)]);
      expect([loop.left().slice(0, 2), loop.calls()]).toEqual([[copy, record], []]);
      const r = h.resume([loop.id, "--max-rounds", "2"]);
      expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
      expect(r.stderr()).not.toContain(keptCopyNotUsed(loop.id));
      expect(modelsOf(h)).toEqual(["lead", "other", "lead"]);
      expect(h.sent[2]!.messages.slice(1, h.sent[1]!.messages.length)).toEqual(h.sent[1]!.messages.slice(1)); // one conversation, but for its first words
    });

    // What the file says at the resume would refuse the launch (its models), let the first command run and refuse the second, and allow
    // another site. The sites are read where the sandbox's proxy has them, in the folder it is given, while the model is asked.
    it("resume: the settings changed since", async () => {
      const reached: unknown[] = [];
      const h: Harness = await harness((n) => {
        const folder = h.calls().flat().findLast((arg) => arg.endsWith(":/proxy:ro"))!.slice(0, -":/proxy:ro".length);
        reached.push((JSON.parse(readFileSync(path.join(folder, "settings.json"), "utf8")) as { sites: unknown }).sites);
        return n === 2 ? { tools: ["made-up destroy it", "made-up paint it"].map((command) => ({ name: "shell", args: { command } })) } : { text: "done" };
      });
      boxCheck(h, 1, 0);
      settings(h, { network: "sites", allowedSites: ["example.com"], dangerousCommands: { add: ["made-up destroy"] } });
      expect(await h.tachi([...LEAD, "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"]).closed).toBe(3);
      const { id } = left(h);
      rmSync(settingsDir(h.home), { recursive: true });
      settings(h, {
        network: "sites", allowedSites: ["example.net"], dangerousCommands: { add: ["made-up paint"] }, fallback: "gone:spare", worker: "gone:helper",
      });
      const r = h.resume([id, "--max-rounds", "2"]);
      expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
      const allowed = [{ name: "example.com", port: 443 }];
      expect(reached).toEqual([allowed, allowed, allowed]);
      const results = h.sent[2]!.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
      expect(results).toEqual([expect.stringContaining("Not allowed: this command matches the dangerous-command check"), expect.not.stringContaining("Not allowed")]);
      expect(h.calls().filter((c) => c[0] === "exec" && c.at(-1)!.startsWith("made-up")).map((c) => c.at(-1))).toEqual(["made-up paint it"]);
    });

    // Raised at the first resume, which a crash ends after its first request; no limit is typed at the second.
    it("resume: a raised limit is kept", async () => {
      const h = await harness((n) => (n === 2 ? READS : n === 3 ? new Promise<Reply>(() => {}) : { text: "done" }));
      const { id } = await outOfRounds(h, [1, 1, 0]);
      const first = h.resume([id, "--max-rounds", "3"]);
      await h.until(() => expect(h.sent).toHaveLength(3));
      await killToResume(h, first);
      const r = h.resume([id]);
      expect([await r.closed, r.stdout()]).toEqual([0, "done\ndone\n"]);
      expect(lines(r.stderr())).toEqual([...goesOn(id, 3), failed(2, 3, 1), checkLine(3, 3, "passed")]);
      expect([h.sent.length, records(h)]).toEqual([5, []]);
    });

    // Live link is refused where folders ignore letter case, as on Windows and macOS. It needs git, which reads its own settings first.
    it.runIf(process.platform === "linux")("resume: live", async () => {
      const h = await harness();
      const env = { PATH: path.dirname(onPath("git")!) };
      boxCheck(h, 1, 0);
      expect(await h.tachi([...LEAD, "--sandbox", "live", "-p", "fix it", "--until", "CHECK it", "--max-rounds", "1"], { env }).closed).toBe(3);
      const { id } = left(h);
      const asked = h.calls().length;
      writeFileSync(path.join(h.proj, "notes.txt"), "edited meanwhile\n");
      const r = h.resume([id, "--max-rounds", "2"], { env });
      expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
      expect(lines(r.stderr())).toEqual([
        "Starting the sandbox...", expect.stringContaining(`Sandbox: live link on ${h.proj}, `), ...goesOn(id, 2), checkLine(2, 2, "passed"),
      ]);
      carriedOn(h.sent[1]!, "fix it", failedCheck("CHECK it", 1)); // also that files may have changed, as in any folder others can edit
      const start = h.calls().slice(asked).find((c) => c[0] === "run")!;
      expect(start).toContain(`${h.proj}:/work`);
      expect([h.sent.length, copies(h), records(h), readFileSync(path.join(h.proj, "notes.txt"), "utf8")]).toEqual([2, [], [], "edited meanwhile\n"]);
    });
  });

  // As a user types it, with the variables every run here is given and no other.
  it("resume: a resume needs nothing set", async () => {
    const h = await harness();
    const { id } = await outOfRounds(h, [1, 0]);
    const r = h.tachi(["loop", "resume", id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([0, "done\n", [...goesOn(id, 2), checkLine(2, 2, "passed")]]);
    expect([h.sent.length, checksRun(h), records(h)]).toEqual([2, 2, []]);
  });

  it("resume: timer, the models of now under a cost limit alone", async () => {
    const h = await harness(() => ({ text: "done", cost: 0.01 }));
    const r = h.tachi(["--lead", "openrouter:lead", "--no-memory", "--sandbox", "off", "--every", "1h", "--max-cost", "1", "-p", "look"]);
    await h.until(() => expect([lines(r.stderr()), left(h).state.totals.length]).toEqual([[roundLine(1, undefined, "finished"), waitLine(2)], 1]));
    h.ctrlC();
    expect(await r.closed).toBe(CTRL_C);
    rmSync(path.join(h.top, "ctrl-c")); // or the resume would be pressed too
    const { id } = left(h);
    const before = rowsOf(h, id);
    expect(await answer(h.resume([id], { env: { TACHI_WORKER: "ollama:x" } }))).toEqual([1, "", `${costAlone("--max-cost", "ollama:x")}\n`]);
    settings(h, { worker: "ollama:x" });
    expect(await answer(h.resume([id]))).toEqual([1, "", `${costAlone("--max-cost", "ollama:x")}\n`]);
    expect([rowsOf(h, id), h.sent.length]).toEqual([before, 1]);
    // With a limit that does run out it goes on, and has finished once that has.
    const again = h.resume([id, "--max-requests", "2"]);
    expect([await again.closed, again.stdout()]).toEqual([0, "done\n"]);
    expect(lines(again.stderr()).slice(0, 2)).toEqual([carryingOn(id, 2), roundLine(2, undefined, "finished")]);
    expect([records(h), h.sent.length]).toEqual([[], 2]);
  });

  // The round's lock is held here, as by a round still stopping.
  it.each(["SIGINT", ...exitSignals(process.platform)] as const)("resume: timer, %s in the wait for a round", async (sig) => {
    let reply!: (reply: Reply) => void;
    const h = await harness(() => new Promise<Reply>((resolve) => (reply = resolve)));
    settings(h, { lead: "openai:lead", memory: false }); // for the round: this loop has no option typed
    const { id, round } = madeRound(h, {}, loops(h), randomUUID());
    const before = rowsOf(h, id);
    const lock = take(roundLockFolder(loops(h), id, round)) as OsLock;
    onTestFinished(() => lock.release()); // also when it fails, or the test's folder could not be removed
    const { module, send } = signal(h, sig);
    const r = h.resume([id], { imports: [module] });
    await h.until(() => expect(readHolder(lockFolder(loops(h), id))).toEqual({ pid: r.child.pid, what: "a running loop" }));
    send();
    expect(await answer(r)).toEqual([128 + constants.signals[sig], "", ""]);
    lock.release();
    expect([rowsOf(h, id), underLock(h, id, () => "taken")]).toEqual([before, "taken"]);
    const again = h.resume([id, "--max-rounds", "1"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const now = added(h, id, before);
    expect(now[0]).toMatchObject({ row: "totals", id: round, how: "notStarted" });
    expect(now.map((row) => row.row)).toEqual(["totals", "running again", "round"]);
    reply({ text: "done" });
    expect([await again.closed, again.stdout(), lines(again.stderr())[0]]).toEqual([0, "done\n", carryingOn(id, 1, 1)]);
  });
});

// `tachi loop resume` of a timer loop, which goes on with its next round at once (release 13a, part 2b, piece 25).
describe("tachi loop resume, a timer loop", { timeout: 60_000 }, () => {
  const EVERY = ["--every", "1s", "--max-rounds"];
  // The one round begun and not counted yet: its record's folder, and what that says.
  const running = (h: Harness) => {
    const { id, state } = left(h);
    expect(state.uncounted).toHaveLength(1);
    const folder = roundFolder(loops(h), id, state.uncounted[0]!);
    return { id, round: state.uncounted[0]!, folder, ...(readRound(folder) as Exclude<ReturnType<typeof readRound>, "missing">) };
  };
  const roundsLeft = (h: Harness, id: string) => inFolder(path.join(recordFolder(loops(h), id), "rounds"));
  // The loop's own lines on stderr, without a round's.
  const own = (r: Run) => lines(r.stderr()).filter((line) => /^(Carrying on |The loop |Round |Waiting: )/.test(line));

  it("resume: timer, after a round with no result", async () => {
    const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : { text: "done" }));
    const first = h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "2", "-p", "look", "--json"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id, pid } = running(h);
    process.kill(pid!, "SIGKILL");
    expect([await first.closed, lines(first.stderr())]).toEqual([1, [noResult(1), notFinished(id)]]);
    const r = h.resume([id]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\ndone\n"]); // --json is not brought back
    expect(unwaited(lines(r.stderr()))).toEqual([carryingOn(id, 1, 2), roundLine(1, 2, "finished"), roundLine(2, 2, "finished"), loopFinished(2, 2)]);
    expect([h.sent.length, h.sent.map((request) => lastText(request).includes("look"))]).toEqual([3, [true, true, true]]);
    const again = h.resume([id]);
    expect([await again.closed, again.stdout(), again.stderr()]).toEqual([1, "", `${noSuchLoop(id)}\n`]);
  });

  // Ended by a round that sent no request, whose cause is then mended. The lead was not typed, so it is the one set now; the sandbox
  // stays the loop's own, the default when it was started.
  it("resume: timer, defaults kept after the settings changed", async () => {
    const h = await harness();
    settings(h, { lead: "openai:one", fallback: "openai:gone" });
    h.box("hold-start");
    h.box("start", "fail");
    const first = h.tachi(["--no-memory", ...EVERY, "1", "-p", "look"]);
    expect(await first.closed).toBe(1);
    const { id, state } = left(h);
    expect([state.ended, h.sent.length]).toEqual(["noRequest", 0]);
    h.box("start");
    writeFileSync(path.join(settingsDir(h.home), SETTINGS), JSON.stringify({ lead: "openai:two", sandbox: "off" }));
    const boxes = () => h.calls().filter((c) => c[0] === "run" && c.some((a) => a.endsWith(":/work"))).length;
    const before = boxes();
    const r = h.resume([id]);
    expect([await r.closed, r.stdout(), own(r)]).toEqual([0, "done\n", [carryingOn(id, 1, 1), roundLine(1, 1, "finished"), loopFinished(1, 1)]]);
    expect(h.sent.map((request) => (request as Request & { model: string }).model)).toEqual(["two"]);
    expect(boxes()).toBe(before + 1);
  });

  // The loop's process is ended while its round runs, by two quick Ctrl-Cs and by a signal that ends it, at its first launch and as it
  // is carried on. It exits only once its round has (answers.md item 178), whose record then has its ending, and counts nothing:
  // each round is counted by the next launch, once. The round only loses its channel, as the events reach the loop's process alone.
  // It took 17 s here, and GitHub's machines have been 3.4 times slower: 58 s.
  it("resume: timer, ended in a round", { timeout: 90_000 }, async () => {
    let reply!: (reply: Reply) => void;
    const h = await harness((n) => new Promise<Reply>((resolve) => n === 4 && (reply = resolve)));
    const rounds: string[] = [];
    const endedBy = async (launch: (o: { imports: string[] }) => Run, ...sigs: NodeJS.Signals[]) => {
      const asked = h.sent.length + 1;
      const go = path.join(h.top, "box", `go-${asked}`);
      const r = launch({ imports: [imported(`import { copyFileSync, existsSync, readFileSync } from "node:fs";
        const timer = !process.env.TACHI_LOOP_ROUND && setInterval(() => {
          if (!existsSync(${JSON.stringify(go)})) return;
          clearInterval(timer);
          const record = readFileSync(${JSON.stringify(go)}, "utf8");
          process.on("exit", () => copyFileSync(record, ${JSON.stringify(`${go}.at-exit`)}));
          for (const sig of ${JSON.stringify(sigs)}) process.emit(sig, sig);
        }, 20).unref();`)] });
      await h.until(() => expect(h.sent).toHaveLength(asked));
      const { round, folder, handed } = running(h);
      rounds.push(round);
      expect(handed.before.requests).toBe(asked - 1);
      h.box(`go-${asked}`, recordFile(folder));
      expect([await r.closed, r.stdout(), h.sent.length]).toEqual([128 + constants.signals[sigs[0]!], "", asked]);
      expect(JSON.parse(lines(readFileSync(`${go}.at-exit`, "utf8")).at(-1)!)).toMatchObject({ row: "round ended", how: "loopGone" });
      expect(left(h).state).toMatchObject({ ended: "stopped", uncounted: [round] });
      return lines(r.stderr());
    };
    expect(await endedBy((o) => h.tachi([...LEAD, "--sandbox", "off", ...EVERY, "1", "--time-counts", "working", "-p", "look"], o), "SIGINT", "SIGINT")).toEqual([LOOP_GONE]);
    const { id } = left(h);
    expect(await endedBy((o) => h.resume([id], o), "SIGINT", "SIGINT")).toEqual([carryingOn(id, 1, 1), LOOP_GONE]);
    expect(await endedBy((o) => h.resume([id], o), "SIGTERM")).toEqual([carryingOn(id, 1, 1), LOOP_GONE]);
    const r = h.resume([id]);
    await h.until(() => expect(h.sent).toHaveLength(4));
    const { handed } = running(h);
    const rows = rowsOf(h, id) as { row: string; id?: string; time: number; limits?: object }[];
    expect(rows.flatMap((row) => (row.row === "totals" ? [row.id] : []))).toEqual(rounds);
    expect(left(h).state.used).toMatchObject({ requests: 3, unknown: 3 });
    // In working time the loop goes on from what the rounds before it had used, to the millisecond.
    const [counted, again] = [rows.at(-3)!, rows.at(-2)!];
    expect([counted.row, again]).toEqual(["totals", { row: "running again", limits: { rounds: 1, time: null, requests: null, cost: null }, time: counted.time }]);
    expect(counted.time).toBeGreaterThan(0);
    expect(handed.before).toMatchObject({ requests: 3, unknown: 3, time: counted.time });
    reply({ text: "done" });
    expect([await r.closed, r.stdout(), records(h)]).toEqual([0, "done\n", []]);
    expect(lines(r.stderr())).toEqual([carryingOn(id, 1, 1), roundLine(1, 1, "finished"), loopFinished(1, 1)]);
  });

  // In wall-clock time the launch's own time counts from its start: the clock goes two hours on as the settings are read, just before
  // the loop is taken over. The loop has half an hour behind it, and a round that never started.
  it("resume: timer, the clock goes on from the launch, to the limit typed", async () => {
    let reply!: (reply: Reply) => void;
    const h = await harness(() => new Promise<Reply>((resolve) => (reply = resolve)));
    settings(h, { lead: "openai:lead", memory: false });
    const [USED, MOVED, LIMIT] = [1_800_000, 7_200_000, 10_800_000];
    const { id, round } = madeRound(h, { limits: { time: 3_600_000 } }, loops(h), randomUUID());
    addRow(recordFolder(loops(h), id), { row: "time", time: USED });
    const before = rowsOf(h, id);
    const clock = imported(`import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const [real, { readFileSync }] = [Date.now, fs];
      let moved = process.env.TACHI_LOOP_ROUND ? ${MOVED} : 0;
      Date.now = () => real() + moved;
      fs.readFileSync = (file, ...more) => {
        if (String(file).endsWith(${JSON.stringify(SETTINGS)})) moved = ${MOVED};
        return readFileSync(file, ...more);
      };
      syncBuiltinESMExports();`);
    const from = Date.now();
    const r = h.resume([id, "--max-time", "3h", "--max-rounds", "1"], { imports: [clock] });
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { handed } = running(h);
    const [counted, again] = [rowsOf(h, id)[before.length]!, rowsOf(h, id)[before.length + 1]!];
    expect(counted).toMatchObject({ row: "totals", id: round, how: "notStarted" });
    expect(again).toMatchObject({ row: "running again", limits: { rounds: 1, time: LIMIT, requests: null, cost: null } });
    for (const { time } of [counted, again, handed.before]) expect(time).toBeGreaterThanOrEqual(USED + MOVED);
    expect(handed.limits.time).toBe(LIMIT - handed.before.time);
    expect(handed.deadline).toBeGreaterThanOrEqual(from + LIMIT - USED);
    expect(handed.deadline).toBeLessThanOrEqual(Date.now() + LIMIT - USED);
    reply({ text: "done" });
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([0, "done\n", [carryingOn(id, 1, 1), roundLine(1, 1, "finished"), loopFinished(1, 1)]]);
  });

  // Neither the lead nor a worker was typed, so they are those set now: first a worker without a price, then no lead.
  it("resume: timer, a start check refuses", async () => {
    const h = await harness(() => ({ text: "done", cost: 0.01 }));
    settings(h, { lead: "openrouter:lead" });
    const first = h.tachi(["--no-memory", "--sandbox", "off", "--every", "1h", "--max-cost", "1", "-p", "look"]);
    await h.until(() => expect([lines(first.stderr()), left(h).state.totals.length]).toEqual([[roundLine(1, undefined, "finished"), waitLine(2)], 1]));
    h.ctrlC();
    expect(await first.closed).toBe(CTRL_C);
    rmSync(path.join(h.top, "ctrl-c")); // or the resume would be pressed too
    const { id, state } = left(h);
    const limits = { time: null, requests: null, cost: UNITS_PER_DOLLAR };
    const round = makeRound(loops(h), id, { n: 2, time: state.used.time }, { prompt: "look", range: null, rounds: false, limits, before: state.used, deadline: null, note: null, options: SAFE });
    const before = rowsOf(h, id);
    const counted = [...before, expect.objectContaining({ row: "totals", id: round, how: "notStarted" })];
    const r = h.resume([id], { env: { TACHI_WORKER: "openai:helper" } });
    expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${noPriceAtLaunch("openai:helper")}\n`]);
    expect([rowsOf(h, id), roundsLeft(h, id)]).toEqual([counted, []]);
    writeFileSync(path.join(settingsDir(h.home), SETTINGS), "{}");
    const none = h.resume([id]);
    expect([await none.closed, none.stdout(), none.stderr()]).toEqual([1, "", `${noLeadNow(path.join("~", ".tachikoma", SETTINGS))}\n`]); // no help after it
    expect([rowsOf(h, id), roundsLeft(h, id), h.sent.length, underLock(h, id, () => "taken")]).toEqual([counted, [], 1, "taken"]);
  });

  // Appends to `seen` who ran it and which of a round's two variables it was given, as the project's hook, and as its MCP server.
  const seesRound = (h: Harness) => {
    const [script, seen] = [path.join(h.top, "sees.mjs"), path.join(h.top, "seen")];
    writeFileSync(script, `import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(seen)}, process.argv[2] + Object.keys(process.env).filter((name) => name.startsWith("TACHI_LOOP")) + "\\n");`);
    const run = (who: string) => ({ command: process.execPath, args: [script, who] });
    return { run, hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", ...run("hook") }] }] }, seen: () => lines(readFileSync(seen, "utf8")).sort() };
  };

  // A round of a loop carried on is a launch of its own, and says the same after the same lines, but nothing of a copy, as each round
  // has its own. The first launch's rounds say nothing of it, also when the variable was set for that launch.
  it("resume: timer, a round's lines that advise another sandbox or network", async () => {
    const h = await harness();
    const { hooks, seen } = seesRound(h);
    settings(h, { hooks, mcpServers: { far: { type: "http", url: "https://example.invalid/mcp" } } });
    const first = h.tachi([...LEAD, "--sandbox", "copy", "--every", "1h", "--max-rounds", "2", "-p", "look"], { env: { TACHI_LOOP_RESUMED: "1" } });
    await h.until(() => expect(own(first)).toEqual([roundLine(1, 2, "finished"), waitLine(2)]));
    h.ctrlC();
    expect(await first.closed).toBe(CTRL_C);
    rmSync(path.join(h.top, "ctrl-c")); // or the resume would be pressed too
    const off = expect.stringMatching(/^note: MCP servers marked "host" and remote servers are off: .* Start with --network on to use them\.$/);
    expect(lines(first.stderr())).toContainEqual(off);
    expect(first.stderr()).not.toContain(sandboxStays(false));
    const { id } = left(h);
    h.box("missing");
    const refused = h.resume([id]);
    expect([await refused.closed, refused.stdout()]).toEqual([1, ""]);
    expect(lines(refused.stderr())).toEqual([carryingOn(id, 2, 2), NOT_INSTALLED, sandboxStays(false), noRequest(2, id)]);
    rmSync(path.join(h.top, "box", "missing"));
    const r = h.resume([id]);
    expect([await r.closed, r.stdout()]).toEqual([0, "done\n"]);
    expect(lines(r.stderr()).filter((line) => line.includes("MCP") || line.includes(sandboxStays(false)))).toEqual([off, `note: ${sandboxStays(false)}`]);
    expect([h.sent.length, seen()]).toEqual([2, ["hook", "hook"]]);
    expect(JSON.stringify(h.calls())).not.toContain("TACHI_LOOP"); // nor the box
  });

  // The fallback was typed when the loop was started, so it is saved with it; the worker is the settings file's, read afresh.
  it("resume: timer, a round's model that is not set up now", async () => {
    const h = await harness();
    const { run, hooks, seen } = seesRound(h);
    const env = { OPENROUTER_API_KEY: "" };
    const first = h.tachi([...LEAD, "--fallback", "openrouter:spare", "--sandbox", "off", ...EVERY, "1", "-p", "look"], { env });
    expect(await first.closed).toBe(1);
    const { id } = left(h);
    const reason = "Set OPENROUTER_API_KEY to use openrouter";
    expect(lines(first.stderr())).toEqual([`--fallback: ${reason}`, noRequest(1, id)]);
    const go = async (line: string, how = {}) => {
      const r = h.resume([id], how);
      expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([1, "", [carryingOn(id, 1, 1), line, noRequest(1, id)]]);
    };
    await go(savedModelGone(id, "fallback", "openrouter:spare", reason), { env });
    settings(h, { worker: "nocolon" });
    await go('settings.json: "worker": Expected <provider>:<model>, e.g. anthropic:claude-opus-5-5 (got "nocolon")');
    writeFileSync(path.join(settingsDir(h.home), SETTINGS), JSON.stringify({ hooks, mcpServers: { sees: run("server") } }));
    const r = h.resume([id]);
    expect([await r.closed, r.stdout(), h.sent.length, seen()]).toEqual([0, "done\n", 1, ["hook", "server"]]);
  });

  // The lead is the settings file's, and gone from it before the model answers in a round, so the next round has none: in the first
  // launch, then in a resume. Only the resume leaves out --lead, which it does not take, and the help.
  it("resume: timer, a round finds no lead", async () => {
    const lead = (o: object) => writeFileSync(path.join(settingsDir(h.home), SETTINGS), JSON.stringify({ memory: false, ...o }));
    const h: Harness = await harness(() => (lead({}), { text: "done" }));
    settings(h, { lead: "openai:lead", memory: false });
    const first = h.tachi(["--sandbox", "off", ...EVERY, "3", "-p", "look"]);
    expect(await first.closed).toBe(1);
    const { id } = left(h);
    const said = unwaited(lines(first.stderr()));
    expect([said[0], said[1], said.at(-1)]).toEqual([roundLine(1, 3, "finished"), expect.stringMatching(/^No lead model given\. Pass --lead, /), noRequest(2, id)]);
    expect(first.stderr()).toContain("Usage:");
    lead({ lead: "openai:lead" });
    const r = h.resume([id]);
    expect([await r.closed, r.stdout(), h.sent.length]).toEqual([1, "done\n", 2]);
    expect(unwaited(lines(r.stderr()))).toEqual([
      carryingOn(id, 2, 3), roundLine(2, 3, "finished"), noLeadNow(path.join("~", ".tachikoma", SETTINGS)), noRequest(3, id),
    ]);
  });

  it("resume: timer, the record cannot be written", async () => {
    const h = await harness();
    settings(h, { lead: "openai:lead", memory: false });
    const { id, round } = madeRound(h, {}, loops(h), randomUUID());
    const closed = await closeRound(loops(h), id, round, new AbortController().signal);
    if (closed === "stopped" || (closed !== "notThere" && "unreadable" in closed)) throw new Error("not closed");
    countRound(loops(h), id, round, closed, { time: 0 });
    const record = recordFile(recordFolder(loops(h), id));
    const before = readFileSync(record, "utf8");
    chmodSync(record, 0o444);
    onTestFinished(() => chmodSync(record, 0o666));
    const r = h.resume([id]);
    expect([await r.closed, r.stdout()]).toEqual([1, ""]);
    const shown = lines(r.stderr());
    expect(shown).toHaveLength(1);
    expect(errorIn(shown[0], recordNotWritten)).toContain(record);
    expect([readFileSync(record, "utf8"), roundsLeft(h, id), h.sent.length]).toEqual([before, [], 0]);
  });

  // A minute between its rounds, which its record alone says. The loop's own process writes down each wait it sets a timer for: the
  // one for its next round is what the round just run left of that minute. A longer wait is cut to a minute (LOOK_EVERY).
  it("resume: timer, one Ctrl-C in the wait for the next round", async () => {
    const h = await harness();
    settings(h, { lead: "openai:lead", memory: false });
    const { id } = madeRound(h, {}, loops(h), randomUUID());
    const waits = path.join(h.top, "waits");
    const spy = imported(`import { appendFileSync } from "node:fs";
      const { setTimeout: real } = globalThis;
      if (!process.env.TACHI_LOOP_ROUND) globalThis.setTimeout = (fn, ms, ...more) => {
        appendFileSync(${JSON.stringify(waits)}, ms + "\\n");
        return real(fn, ms, ...more);
      };`);
    const r = h.resume([id], { imports: [spy] });
    await h.until(() => expect(left(h).state.totals).toHaveLength(2)); // the round left behind, and the first of this launch
    const wait = () => Number(lines(readFileSync(waits, "utf8")).at(-1));
    await h.until(() => expect(wait()).toBeGreaterThan(ONE_MINUTE / 2));
    expect(wait()).toBeLessThan(ONE_MINUTE);
    h.ctrlC();
    expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([CTRL_C, "done\n", [carryingOn(id, 1, 3), roundLine(1, 3, "finished"), waitLine(2), notFinished(id)]]);
    expect([left(h).state.ended, h.sent.length]).toEqual(["stopped", 1]);
  });

  // A round that outlives its loop's process (piece 26). Windows ends one with that process, unless it was started detached
  // (answers.md item 40), as it is here. The harness ends each one still running at the test's end, by the id it wrote down.
  // The slowest test took 17 s here, and GitHub's machines have been 3.4 times slower: 58 s.
  describe("with a round still alive", { timeout: 90_000 }, () => {
    const detached = imported(`import child from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      const { spawn } = child;
      child.spawn = (file, args, o) => spawn(file, args, o?.env?.TACHI_LOOP_ROUND ? { ...o, detached: true } : o);
      syncBuiltinESMExports();`);
    // Starts a loop with these words, and kills its process alone while its first round's request is held. `lock`: whether that
    // round's lock is held, tried from here.
    const cutOff = async (h: Harness, ...words: string[]) => {
      const r = h.tachi([...LEAD, ...words, "-p", "look"], { imports: [detached] });
      await h.until(() => expect(h.sent).toHaveLength(1));
      const { id, round, folder } = running(h);
      const exited = new Promise((resolve) => r.child.on("exit", (_code, sig) => resolve(sig)));
      r.child.kill("SIGKILL");
      expect(await exited).toBe("SIGKILL");
      const lock = () => {
        const got = take(roundLockFolder(loops(h), id, round));
        if (typeof got === "string") return got;
        got.release();
        return "taken";
      };
      return { id, round, folder, lock };
    };
    // The same with the round held as it stops its box, until the file "stop" is there, and seen to hold its lock then.
    const stopping = async (h: Harness) => {
      h.box("hold-stop");
      const cut = await cutOff(h, "--every", "1h", "--max-rounds", "2");
      await h.until(() => expect(h.calls()).toContainEqual(["stop begun"]));
      expect(cut.lock()).toBe("busy");
      return cut;
    };
    // Counts how often a resume found a round's lock held and waits to try again. `goesOn`: it has done so once more from now on;
    // two more are waited for, as the first can belong to a try made before.
    const waits = (h: Harness) => {
      const file = path.join(h.top, "waits");
      const module = imported(`import { appendFileSync } from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import timers from "node:timers/promises";
        const { setTimeout: sleep } = timers;
        timers.setTimeout = (ms, ...more) => {
          if (ms === ${FIGURES.lockRetry}) appendFileSync(${JSON.stringify(file)}, ".");
          return sleep(ms, ...more);
        };
        syncBuiltinESMExports();`);
      const count = () => (existsSync(file) ? readFileSync(file, "utf8").length : 0);
      const goesOn = async () => {
        const before = count();
        await h.until(() => expect(count()).toBeGreaterThan(before + 1));
      };
      return { module, goesOn };
    };
    const totalsOf = (h: Harness, id: string) => rowsOf(h, id).filter((row) => row.row === "totals");

    it("resume: timer, the round is still stopping", async () => {
      const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : { text: "done" }));
      const { id, round, lock } = await stopping(h);
      const before = rowsOf(h, id);
      const { module, goesOn } = waits(h);
      const r = h.resume([id], { imports: [module] });
      await goesOn();
      const holder = { pid: r.child.pid!, what: "a running loop" } as const;
      expect(readHolder(lockFolder(loops(h), id))).toEqual(holder);
      const other = h.resume([id]);
      expect([await other.closed, other.stdout(), other.stderr()]).toEqual([1, "", `${loopInUse(id, holder)}\n`]);
      await goesOn();
      expect([r.stdout(), r.stderr(), rowsOf(h, id), roundsLeft(h, id), lock(), h.sent.length]).toEqual(["", "", before, [round], "busy", 1]);
      h.box("stop");
      // Then it waits an hour for its second round, with everything counted.
      await h.until(() => expect([own(r), totalsOf(h, id).length]).toEqual([[carryingOn(id, 1, 2), roundLine(1, 2, "finished"), waitLine(2)], 2]));
      const [first, second] = totalsOf(h, id);
      expect(first).toMatchObject({ id: round, how: "loopGone", used: { requests: 1, unknown: 1 } });
      expect(second).toMatchObject({ how: "finished", used: { requests: 1 } });
      expect([left(h).state.used.requests, h.sent.length]).toEqual([2, 2]);
      h.ctrlC();
      expect([await r.closed, r.stdout()]).toEqual([CTRL_C, "done\n"]);
    });

    it("resume: timer, Ctrl-C while waiting for the round", async () => {
      let reply!: (reply: Reply) => void;
      const h = await harness((n) => new Promise<Reply>((resolve) => n === 2 && (reply = resolve)));
      const { id, round, folder, lock } = await stopping(h);
      const [before, record] = [rowsOf(h, id), readFileSync(recordFile(folder), "utf8")];
      const [wait, press] = [waits(h), signal(h, "SIGINT")];
      const r = h.resume([id], { imports: [wait.module, press.module] });
      await wait.goesOn();
      press.send();
      expect([await r.closed, r.stdout(), r.stderr()]).toEqual([CTRL_C, "", ""]);
      expect([rowsOf(h, id), readFileSync(recordFile(folder), "utf8")]).toEqual([before, record]);
      expect([lock(), underLock(h, id, () => "taken")]).toEqual(["busy", "taken"]); // the round is still stopping
      h.box("stop");
      const again = h.resume([id, "--max-rounds", "1"]);
      await h.until(() => expect(h.sent).toHaveLength(2));
      const now = rowsOf(h, id).slice(before.length);
      expect(now.map((row) => row.row)).toEqual(["totals", "running again", "round"]);
      expect(now[0]).toMatchObject({ id: round, how: "loopGone", used: { requests: 1, unknown: 1 } });
      expect(running(h).handed.before).toMatchObject({ requests: 1, unknown: 1 });
      reply({ text: "done" });
      expect([await again.closed, again.stdout(), own(again)]).toEqual([0, "done\n", [carryingOn(id, 1, 1), roundLine(1, 1, "finished"), loopFinished(1, 1)]]);
      expect([records(h), h.sent.length]).toEqual([[], 2]);
    });

    // The resume can come before the round has seen that its loop has gone, and then waits for it.
    it("resume: timer, the cut-off round used the last request", async () => {
      const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : { text: "done" }));
      const { id, round } = await cutOff(h, "--sandbox", "off", "--every", "1h", "--max-rounds", "1", "--max-requests", "1");
      const before = rowsOf(h, id);
      const r = h.resume([id]);
      expect([await r.closed, r.stdout(), r.stderr()]).toEqual([1, "", `${nothingLeft(id, "requests", "1", "1", "2")}\n`]);
      const counted = [...before, expect.objectContaining({ row: "totals", id: round, how: "loopGone" })];
      expect([rowsOf(h, id), roundsLeft(h, id), h.sent.length]).toEqual([counted, [], 1]);
      const again = h.resume([id, "--max-requests", "2"]); // as that line advises
      expect([await again.closed, again.stdout()]).toEqual([0, "done\n"]);
      expect(lines(again.stderr())).toEqual([carryingOn(id, 1, 1), roundLine(1, 1, "finished"), loopFinished(1, 1)]);
      expect([records(h), h.sent.length]).toEqual([[], 2]);
    });

    it("resume: timer, two terminals", async () => {
      let reply!: (reply: Reply) => void;
      const h = await harness(() => new Promise<Reply>((resolve) => (reply = resolve)));
      settings(h, { lead: "openai:lead", memory: false });
      const { id } = madeRound(h, {}, loops(h), randomUUID());
      const r = h.resume([id, "--max-rounds", "1"]);
      await h.until(() => expect(h.sent).toHaveLength(1));
      const [before, { round }] = [rowsOf(h, id), running(h)];
      const other = h.resume([id, "--max-rounds", "2"]);
      expect([await other.closed, other.stdout(), other.stderr()]).toEqual([1, "", `${loopInUse(id, { pid: r.child.pid!, what: "a running loop" })}\n`]);
      expect([rowsOf(h, id), roundsLeft(h, id), h.sent.length]).toEqual([before, [round], 1]);
      reply({ text: "done" });
      expect([await r.closed, r.stdout(), lines(r.stderr())]).toEqual([0, "done\n", [carryingOn(id, 1, 1), roundLine(1, 1, "finished"), loopFinished(1, 1)]]);
      expect([records(h), h.sent.length]).toEqual([[], 1]);
    });
  });
});

// A loop nobody has touched for the days a saved session is kept goes at a launch, just before the launch's sweep of old
// sessions, which then takes its conversation (release 13a, part 2b, piece 32).
describe("old loops at a launch", { timeout: 60_000 }, () => {
  const HI = [...LEAD, "-p", "hi"];
  const answer = async (r: Run) => [await r.closed, r.stdout(), r.stderr()];
  const recordOf = (h: Harness, id: string) => recordFile(recordFolder(loops(h), id));
  const conversationOf = (h: Harness, id: string) => path.join(sessionsDir(h.proj, h.data), `${id}.jsonl`);
  const there = (h: Harness, id: string) => [recordOf(h, id), conversationOf(h, id)].map((file) => existsSync(file));
  // The last change of these files, made 31 days before now: a day more than is kept when nothing is set.
  const aged = (files: string[]) => {
    const then = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    for (const file of files) utimesSync(file, then, then);
  };
  // An old until-done loop out of rounds, with the sandbox off unless the words given say otherwise.
  const oldLoop = async (h: Harness, ...words: string[]) => {
    const r = h.tachi([...LEAD, "-p", "fix it", "--max-rounds", "1", ...(words.length ? words : ["--sandbox", "off", "--until", hostCheck(h, 1, 1)])]);
    expect(await r.closed).toBe(3);
    const { id } = left(h);
    aged([recordOf(h, id), conversationOf(h, id)]);
    return id;
  };
  // Every file under this folder, with its bytes and its time.
  const tree = (folder: string) =>
    readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name))
      .map((file) => [file, statSync(file).mtimeMs, readFileSync(file, "latin1")]);

  // The days are the settings file's when it gives them, for both: a conversation of no loop, as old, goes with them. Swept first,
  // the loop's own would stay, as it still had its loop.
  it("expiry: an old loop and its conversation go at the next launch", async () => {
    const h = await harness();
    const id = await oldLoop(h);
    const other = conversationOf(h, "no-loops");
    writeFileSync(other, "");
    aged([other]);
    settings(h, { cleanupPeriodDays: 32 });
    expect([await answer(h.tachi(HI)), there(h, id), existsSync(other)]).toEqual([[0, "done\n", ""], [true, true], true]);
    writeFileSync(path.join(settingsDir(h.home), SETTINGS), "{}");
    expect([await answer(h.tachi(HI)), there(h, id), existsSync(other), records(h)]).toEqual([[0, "done\n", ""], [false, false], false, []]);
  });

  it("expiry: an old loop being resumed is not removed by its own launch", async () => {
    const h = await harness();
    const id = await oldLoop(h);
    const sessions = oldSessions(h, id);
    const r = h.resume([id, "--max-rounds", "2"]);
    expect([await r.closed, r.stdout()]).toEqual([3, "done\n"]);
    expect([there(h, id), left(h).state.roundsUsed, sessions.kept()]).toEqual([[true, true], 2, [`${id}.jsonl`]]); // so the sweep ran
  });

  // The copy goes too when it has nothing to review, which takes Docker: without it the loop is left whole for a later launch.
  it("expiry: an old loop with a copy", async () => {
    const h = await harness();
    boxCheck(h, 1);
    const id = await oldLoop(h, "--sandbox", "copy", "--until", "CHECK it");
    const rm = ["rm", "-f", `tachikoma-loop-${id}`];
    const asked = h.calls().length;
    h.box("missing");
    expect([await answer(h.tachi(HI)), there(h, id), copies(h)]).toEqual([[0, "done\n", ""], [true, true], [id]]);
    rmSync(path.join(h.top, "box", "missing"));
    expect([await answer(h.tachi(HI)), there(h, id), copies(h)]).toEqual([[0, "done\n", ""], [false, false], []]);
    expect(h.calls().slice(asked).filter((c) => c[0] === "rm")).toEqual([rm, rm]);
  });

  it("expiry: a launch goes on when the clean-up cannot work", async () => {
    const h = await harness();
    blocked(path.join(h.data, "loops"));
    expect(await answer(h.tachi(HI))).toEqual([0, "done\n", ""]);
    expect(readFileSync(path.join(h.data, "loops"), "utf8")).toBe("in the way");
  });

  // Those that end before the sweep of old sessions, as they do before the clean-up: one whose words are not good among them.
  it("expiry: a command that sweeps no sessions cleans up no loops", async () => {
    const h = await harness();
    const id = await oldLoop(h);
    const before = [tree(recordFolder(loops(h), id)), tree(sessionsDir(h.proj, h.data))];
    for (const [code, ...words] of [
      [0, "--help"], [0, "loop"], [1, "loop", "resume", "none-such"], [0, "review"], [1, "--no-such-flag"], [1, ...HI, "--mode", "none-such"],
      [1, ...HI, "--until", "CHECK it"], [1, "-p", "hi", "--no-memory"],
    ] as [number, ...string[]][]) {
      const r = h.tachi(words);
      expect([await r.closed, tree(recordFolder(loops(h), id)), tree(sessionsDir(h.proj, h.data))], words.join(" ")).toEqual([code, ...before]);
    }
  });

  // What a clean-up cut off between its two removals leaves: a round that spent the loop's one request, and no record that
  // says so. The files are old, so it is not their age that keeps them.
  it("expiry: a clean-up cut after the record went gives no fresh allowance", async () => {
    const h = await harness((n) => (n === 1 ? new Promise<Reply>(() => {}) : { text: "done" }));
    const first = h.tachi([...LEAD, "--sandbox", "off", "--every", "1h", "--max-requests", "1", "-p", "look"]);
    await h.until(() => expect(h.sent).toHaveLength(1));
    const { id, state } = left(h);
    const round = readRound(roundFolder(loops(h), id, state.uncounted[0]!));
    await kill(first);
    await h.until(() => expect(alive((round as { pid: number }).pid)).toBe(false));
    rmSync(recordOf(h, id));
    const folder = recordFolder(loops(h), id);
    aged(tree(folder).map(([file]) => file as string));
    const before = tree(folder);
    expect(before.map(([file]) => path.basename(file as string))).toEqual(["record.jsonl"]); // the round's
    expect(await answer(h.resume([id]))).toEqual([1, "", `${noSuchLoop(id)}\n`]);
    expect([tree(folder), h.sent.length]).toEqual([before, 1]);
    expect(await loopCommand(h)).toEqual([0, `${NO_LOOPS}\n`, ""]);
    expect([await answer(h.tachi(HI)), tree(folder), h.sent.length]).toEqual([[0, "done\n", ""], before, 2]);
  });
});
