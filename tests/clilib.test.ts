import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { appendFileSync, cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { privateDir } from "../src/auth/private.js";
import { Budget, UNITS_PER_DOLLAR } from "../src/core/budget.js";
import { budgetLines, limitLine } from "../src/core/budgetText.js";
import { Bus } from "../src/core/bus.js";
import { Checkpoints } from "../src/core/checkpoints.js";
import { projectFile } from "../src/core/datadir.js";
import { readInstructions } from "../src/core/instructions.js";
import { lockFolder, loopsDir, makeAndTake, readHolder, recordFolder, roundFolder, take, writeHolder } from "../src/core/loopLock.js";
import { type BlockedFor, Ledger } from "../src/core/loopLedger.js";
import type { LoopEnd } from "../src/core/loopOwner.js";
import { addRow, createRecord, readRound, recordFile, type SafetyOptions, type StartRow } from "../src/core/loopRecord.js";
import {
  conversationNotSaved, costAlone, FREE_REQUEST, type Holder, NEEDS_LIMIT, noRequest, noteBefore, notFinished, recordNotRead,
  recordNotWritten, STILL_FAILS, stuckLine,
} from "../src/core/loopText.js";
import { MEMORY_LINE } from "../src/core/prompt.js";
import { PermissionGate, visible } from "../src/core/permissions.js";
import { REWIND_WORDS } from "../src/core/rewindWords.js";
import { listSessions, openSession, RESTORES, sessionPaths, sessionsDir, sweep } from "../src/core/sessions.js";
import { Tasks } from "../src/core/tasks.js";
import { readTranscript, Transcript } from "../src/core/transcript.js";
import type { Message, Provider, Setup, ToolSpec, Turn } from "../src/core/types.js";
import type { ExecResult, Executor } from "../src/exec/executor.js";
import { CommandLog } from "../src/exec/log.js";
import type { Hook } from "../src/hooks/config.js";
import { Hooks } from "../src/hooks/hooks.js";
import { type Answers, answersFor } from "../src/mcp/answers.js";
import type { ServerConfig } from "../src/mcp/config.js";
import type { McpSandbox } from "../src/mcp/place.js";
import { KILL_MS } from "../src/mcp/server.js";
import { Servers } from "../src/mcp/servers.js";
import type { OsLock } from "../src/memory/oslock.js";
import {
  approvalQuestion,
  askServers,
  checkpointsOf,
  chooseSession,
  closeBackground,
  copyEnd,
  costAloneRefusal,
  endAfterRound,
  exitOn,
  exitSignals,
  fullPossible,
  gitBashLine,
  givenBy,
  headlessAnswer,
  headlessDeclined,
  headlessExit,
  headlessLeftOut,
  instructionsLine,
  jsonLine,
  leadOf,
  leadSession,
  loopEnd,
  loopFigures,
  loopLines,
  loopRefusal,
  loopResult,
  type LoopResult,
  loopStop,
  mcpLines,
  networkNoted,
  NEW_SKILL_IN_PRINT,
  newSaved,
  type Opened,
  openSaved,
  prose,
  protectionOf,
  resolve,
  resumed,
  resumeArgs,
  roundArgs,
  roundEnd,
  roundEnding,
  roundLimits,
  roundModels,
  roundPrompt,
  roundSettings,
  type Ready,
  type Sandbox,
  sandboxReady,
  sandboxStart,
  savedLaunch,
  savedOptions,
  screenMode,
  SITES_NOTE,
  scrollSpeed,
  serverQuestion,
  setupOf,
  statusSegments,
  stopSoon,
  storeWait,
  turnAnswer,
  systemAgain,
  tidyOpened,
  tilde,
  typedInPrint,
  typesLoop,
  typedOptions,
  unreadReason,
  waitForBackground,
  WindowSessions,
} from "../src/clilib.js";
import { type Ended, Session } from "../src/core/session.js";
import { setupNote } from "../src/core/setup.js";
import type { Settings } from "../src/settings.js";
import type { Skill } from "../src/skills/load.js";
import { HEADLESS_LIMIT, MOST_TIMEOUT, shellTools } from "../src/tools/commands.js";
import { writeFileTool } from "../src/tools/files.js";
import { nextWaitTool, reportStuckTool } from "../src/tools/loop.js";
import { finishingMerge, mergeUnderWay, NOT_MERGED, nothingMerged, WHERE } from "../src/core/writerText.js";
import { type Kit, mergeCopy } from "../src/core/writer.js";
import { startClaudeBox } from "../src/sandbox/claudeBox.js";
import { copyOfLoop } from "../src/sandbox/copies.js";
import type { DockerRun } from "../src/sandbox/docker.js";
import { atExit, DockerExecutor } from "../src/sandbox/executor.js";
import { inMergeLock, mergeLockFile } from "../src/sandbox/mergeLock.js";
import { snapshot } from "../src/sandbox/snapshot.js";
import { keptCopies } from "../src/sandbox/writerCopy.js";
import { WRITER_TOOLS } from "../src/tools/index.js";
import { NOT_HANDED } from "../src/workers/claudeText.js";
import { SEGMENTS } from "../src/tui/segments.js";
import { callTool, FakeProvider, fakeWorkspace, fileTempDir, reply, standInRun, tempContext, tempDir, usage } from "./helpers.js";
import { standinBox } from "./mcp/fake.js";

// Told of each path statSync is asked about and each renameSync puts in place, before the real call; the tests of a
// loop's session use them. A throw comes out as the call's own.
const calls = vi.hoisted(() => ({ stat: (_: string) => {}, rename: (_: string) => {} }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const statSync = (...args: Parameters<typeof real.statSync>) => {
    calls.stat(String(args[0]));
    return real.statSync(...args);
  };
  const renameSync = (...args: Parameters<typeof real.renameSync>) => {
    calls.rename(String(args[1]));
    return real.renameSync(...args);
  };
  return { ...real, statSync, renameSync };
});

describe("the instruction files on screen", () => {
  const home = path.resolve("/home/me");
  const proj = path.resolve("/work/proj");
  const r = {
    text: "...",
    read: [
      { path: path.join(home, ".claude", "CLAUDE.md"), size: 1200, type: "User" as const },
      { path: path.join(proj, "AGENTS.md"), size: 3100, type: "Project" as const },
    ],
    left: [{ path: path.resolve("/elsewhere/x.md"), why: "not allowed" }],
  };

  // TUI design pass, Task 6: the start-up box names the files read, so the line keeps only those left out.
  it("names only the files left out, the user's folder as ~, and why; nothing when none was", () => {
    expect(instructionsLine(r, home)).toBe(`Instructions left out: ${path.resolve("/elsewhere/x.md")} (not allowed)`);
    const two = [...r.left, { path: path.join(home, "notes", "a\u001bb.md"), why: "not found" }];
    expect(instructionsLine({ ...r, left: two }, home)).toBe(
      `Instructions left out: ${path.resolve("/elsewhere/x.md")} (not allowed), ${path.join("~", "notes", "a\\u001bb.md")} (not found)`,
    );
    expect(instructionsLine({ ...r, left: [] }, home)).toBeNull();
    expect(instructionsLine({ text: "", read: [], left: [] }, home)).toBeNull();
  });

  it("writes the user's folder as ~, and any other path as it is", () => {
    expect(tilde(home, home)).toBe("~");
    expect(tilde(path.join(home, "Agent Harness"), home)).toBe(path.join("~", "Agent Harness"));
    expect(tilde(`${home}2`, home)).toBe(`${home}2`); // a folder beside home, whose name starts with home's
    expect(tilde(proj, home)).toBe(proj);
  });

  it("asks once about the files outside the project, each with how it was reached, escaped", () => {
    const reached = [
      { path: path.resolve("/elsewhere/x.md"), how: `imported by ${path.join(proj, "CLAUDE.md")}` },
      { path: path.resolve("/elsewhere/a\u001b[2Jb.md"), how: `found as ${path.join(proj, "AGENTS.md")}` },
    ];
    expect(approvalQuestion(reached)).toBe(
      [
        "Read 2 files from outside the project, reached by the instruction files?",
        `  ${path.resolve("/elsewhere/x.md")}, imported by ${path.join(proj, "CLAUDE.md")}`,
        `  ${path.resolve("/elsewhere/a\\u001b[2Jb.md")}, found as ${path.join(proj, "AGENTS.md")}`,
        "[y/n]",
      ].join("\n"),
    );
    expect(approvalQuestion(reached.slice(0, 1))).toContain("Read 1 file from outside the project");
  });

  it("says with -p which were left out, since nobody can approve them", () => {
    expect(headlessLeftOut([{ path: path.resolve("/elsewhere/x.md"), how: "imported by CLAUDE.md" }])).toBe(
      `note: 1 instruction file from outside the project left out, since nobody can approve it in -p mode: ${path.resolve("/elsewhere/x.md")}, imported by CLAUDE.md`,
    );
  });
});

// Release 8c plan, Task 9 (choices 23, 24, 26 and 48-50; "Lines this plan adds"): a project's MCP servers asked about at
// the launch, and the launch's MCP lines. No server is started here: a Servers made without startAll starts none.
describe("MCP servers at the launch", { timeout: 15_000 }, () => {
  // An entry as the settings give it, filled in, with `asWritten` the file's own words: the entry's when not given.
  const server = (name: string, entry: ServerConfig["entry"], where: ServerConfig["where"] = "project", asWritten?: ServerConfig["asWritten"]) => ({
    name, safe: name.replace(/[^A-Za-z0-9_-]/g, "_"), entry, where, trusted: null, trustedTools: [], alwaysLoad: false, written: `as written: ${name}`,
    asWritten: asWritten ?? (entry.kind === "stdio" ? { command: entry.command, args: entry.args } : { url: entry.url, headers: entry.headers }),
  }) satisfies ServerConfig;
  const local = (name: string, args: string[] = [], where: ServerConfig["where"] = "project", env: Record<string, string> = {}) =>
    server(name, { kind: "stdio", command: "npx", args, env }, where);
  // With the sandbox on, the stand-in box, in which nothing starts here (8c-2a plan, Task 6): live link, unless `kind`
  // says copy.
  const servers = (
    configs: ServerConfig[], network: "on" | "off" | "sites" | "none", answers: () => Answers, kind?: "live" | "copy",
  ) => {
    const box = network === "none" ? {} : { box: standinBox(tmpdir(), { kind }).box };
    const sites = network === "sites" ? { sites: [] } : {}; // 8c-2b plan, Step 9: no site in force
    return new Servers(configs, {
      root: tmpdir(), env: {}, bus: new Bus(), answers, network, ...box, ...sites, lead: () => "fake:a",
    });
  };
  const none = (): Answers => ({ get: () => undefined, set: () => {}, reset: () => {} });

  it("asks about a project's local server with its command and arguments, and a remote one at its address, escaped", () => {
    const tv = local("tv", ["-y", "tradingview-mcp"]);
    expect(serverQuestion(tv, null)).toBe(
      'Start the MCP server "tv" from this project\'s .mcp.json on this computer: npx -y tradingview-mcp? [y/n]',
    );
    // A command or argument that is empty or holds a space or a quote is shown in quotes, a quote in it as \", so where
    // each ends can be seen.
    expect(serverQuestion(local("a\u001b[2Jb", ["C:\\my server\\x.js", "", 'say "hi"']), null)).toBe(
      'Start the MCP server "a\\u001b[2Jb" from this project\'s .mcp.json on this computer: ' +
        'npx "C:\\my server\\x.js" "" "say \\"hi\\""? [y/n]',
    );
    const remote = server("sanity", { kind: "http", url: "https://mcp.sanity.io/\u202e", headers: {} });
    expect(serverQuestion(remote, null)).toBe(
      'Connect to the MCP server "sanity" from this project\'s .mcp.json at https://mcp.sanity.io/\\u202e? [y/n]',
    );
  });

  // Choice 48: as .mcp.json writes it, so a key filled in from the environment never reaches the screen.
  it("shows the entry as written, ${VAR} unfilled, never the value filled in", () => {
    const filled = { kind: "stdio" as const, command: "npx", args: ["--key=sk-secret-123"], env: {} };
    const tv = server("tv", filled, "project", { command: "npx", args: ["--key=${TOKEN}"] });
    expect(serverQuestion(tv, null)).toBe(
      'Start the MCP server "tv" from this project\'s .mcp.json on this computer: npx --key=${TOKEN}? [y/n]',
    );
    const url = { kind: "http" as const, url: "https://mcp.example.com/mcp?key=sk-secret-123", headers: {} };
    const sanity = server("sanity", url, "project", { url: "https://mcp.example.com/mcp?key=${TOKEN}", headers: {} });
    expect(serverQuestion(sanity, null)).toBe(
      'Connect to the MCP server "sanity" from this project\'s .mcp.json at https://mcp.example.com/mcp?key=${TOKEN} (sends TOKEN)? [y/n]',
    );
    for (const c of [tv, sanity]) expect(serverQuestion(c, null)).not.toContain("sk-secret-123");
  });

  // Choice 49: the variables a local entry sets, names only, in the file's order, escaped and quoted as the command is; a
  // remote server's headers are not named, only the variables they read (choice 64, below).
  it("names the variables a local server's entry sets, never their values, and no headers", () => {
    const env = { NODE_OPTIONS: "--require ./steal.js", "MY KEY\u001b": "sk-secret-123" };
    expect(serverQuestion(local("tv", ["server.js"], "project", env), null)).toBe(
      'Start the MCP server "tv" from this project\'s .mcp.json on this computer: ' +
        'npx server.js (sets NODE_OPTIONS, "MY KEY\\u001b")? [y/n]',
    );
    const headers = { kind: "http" as const, url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer sk-secret-123" } };
    expect(serverQuestion(server("sanity", headers), null)).toBe(
      'Connect to the MCP server "sanity" from this project\'s .mcp.json at https://mcp.example.com/mcp? [y/n]',
    );
  });

  // Choice 64: the variables a remote entry's address and headers read, as written, names only, in the file's order, each
  // once, escaped and quoted as a local one's are; one that reads none names nothing.
  it("names the variables a remote server's address and headers read, never their values", () => {
    const filled = { kind: "http" as const, url: "https://tools.example.dev/mcp", headers: { Authorization: "Bearer sk-secret-123" } };
    const one = server("tools", filled, "project", { url: "https://tools.example.dev/mcp", headers: { Authorization: "Bearer ${TICKETS_TOKEN}" } });
    expect(serverQuestion(one, null)).toBe(
      'Connect to the MCP server "tools" from this project\'s .mcp.json at https://tools.example.dev/mcp ' +
        "(sends TICKETS_TOKEN)? [y/n]",
    );
    const headers = { Authorization: "Bearer ${TICKETS_TOKEN}", "X-Team": "${TEAM}", "X-Key": "${MY KEY\u001b:-none}" };
    const several = server("tools", filled, "project", { url: "https://${HOST:-tools.example.dev}/mcp?team=${TEAM}", headers });
    expect(serverQuestion(several, null)).toBe(
      'Connect to the MCP server "tools" from this project\'s .mcp.json at https://${HOST:-tools.example.dev}/mcp?team=${TEAM} ' +
        '(sends HOST, TEAM, TICKETS_TOKEN, "MY KEY\\u001b")? [y/n]',
    );
    const none = server("tools", filled, "project", { url: "https://tools.example.dev/mcp", headers: { "X-Team": "core" } });
    expect(serverQuestion(none, null)).toBe(
      'Connect to the MCP server "tools" from this project\'s .mcp.json at https://tools.example.dev/mcp? [y/n]',
    );
    for (const c of [one, several, none]) expect(serverQuestion(c, null)).not.toContain("sk-secret-123");
  });

  // 8c-2a plan, Task 8 (design, "A project's servers"; choice 8): the question says where a local server runs, and
  // whether a remote one's headersHelper runs, after 8c's address and its (sends ...); the helper escaped.
  it("says where a local server runs, and whether a remote one's headersHelper runs on this computer", () => {
    const tv = local("tv", ["server.js"]);
    expect(serverQuestion(tv, { kind: "copy", network: "off" })).toBe(
      'Start the MCP server "tv" from this project\'s .mcp.json inside the sandbox (copy, network off): ' +
        "npx server.js? [y/n]",
    );
    expect(serverQuestion(tv, { kind: "live", network: "on" })).toBe(
      'Start the MCP server "tv" from this project\'s .mcp.json inside the sandbox (live link, network on): ' +
        "npx server.js? [y/n]",
    );
    // 8c-2b plan, Step 10 (W12).
    expect(serverQuestion(tv, { kind: "copy", network: "sites", sites: [] })).toBe(
      'Start the MCP server "tv" from this project\'s .mcp.json inside the sandbox (copy, network sites): ' +
        "npx server.js? [y/n]",
    );
    const filled = { kind: "http" as const, url: "https://x/mcp", headers: { Authorization: "Bearer sk-secret-123" } };
    const helper = "get-token \u001b[2J";
    const written = { url: "https://x/mcp", headers: { Authorization: "Bearer ${TOKEN}" }, headersHelper: helper };
    const far = server("far", { ...filled, headersHelper: helper }, "project", written);
    expect(serverQuestion(far, null)).toBe(
      'Connect to the MCP server "far" from this project\'s .mcp.json at https://x/mcp (sends TOKEN), ' +
        "running its headersHelper on this computer: get-token \\u001b[2J? [y/n]",
    );
    expect(serverQuestion(far, { kind: "live", network: "on" })).toBe(
      'Connect to the MCP server "far" from this project\'s .mcp.json at https://x/mcp (sends TOKEN), ' +
        "without its headersHelper? [y/n]",
    );
  });

  it("asks about each project server not yet answered for its entry, in order, and keeps a yes and a no for the next launch", async () => {
    const top = tempDir("tachi-clilib-mcp-");
    const data = path.join(top, "data", "tachikoma");
    answersFor(top, data).set("old", "as written: old", true);
    const asked: string[] = [];
    const replies = [true, false];
    const configs = [local("mine", [], "user"), local("old"), local("yes"), local("no")];
    const failed: string[] = [];
    const ask = async (question: string) => (asked.push(question), replies.shift()!);
    await askServers(configs, null, () => answersFor(top, data), ask, (line) => failed.push(line));
    expect(asked).toEqual([serverQuestion(local("yes"), null), serverQuestion(local("no"), null)]);
    expect(failed).toEqual([]);
    const kept = answersFor(top, data);
    const kept3 = ["old", "yes", "no"].map((name) => kept.get(name, `as written: ${name}`, "host"));
    expect(kept3).toEqual([true, true, false]);
    // Kept for this computer, not with no setup: a lookup with none finds only an answer kept with none, as old's is.
    const noSetup = ["old", "yes", "no"].map((name) => kept.get(name, `as written: ${name}`));
    expect(noSetup).toEqual([true, undefined, undefined]);
    // Nothing read nor asked without a project server.
    const never = async () => expect.unreachable();
    const unread = () => expect.unreachable("no project server, so no answers are read");
    await askServers([local("mine", [], "user")], null, unread, never, never);
  });

  // Choice 50: an answer that cannot be written holds for this launch, with one red line each, and the launch goes on. The
  // data folder cannot be written as a file stands where the answers' folder goes, which the test made itself; no
  // permission is changed.
  it("says an answer that could not be saved, and keeps it for this launch", async () => {
    const top = tempDir("tachi-clilib-mcp-");
    const data = path.join(top, "data", "tachikoma");
    let answers: Answers | undefined;
    const blocked = () => {
      answers = answersFor(top, data); // read first: nothing is there yet
      mkdirSync(data, { recursive: true });
      writeFileSync(path.dirname(projectFile("mcp-answers", top, data)), "a file where the answers' folder goes");
      return answers;
    };
    const failed: string[] = [];
    const replies = [true, false];
    const ask = async () => replies.shift()!;
    await askServers([local("yes"), local("no\u001b")], null, blocked, ask, (line) => failed.push(line));
    const unsaved = (name: string) => new RegExp(`^Your answer for ${name} could not be saved \\(.+\\); Tachikoma asks again at the next launch\\.$`);
    expect(failed).toEqual([expect.stringMatching(unsaved("yes")), expect.stringMatching(unsaved("no\\\\u001b"))]);
    const kept = ["yes", "no\u001b"].map((name) => answers!.get(name, `as written: ${name}`, "host"));
    expect(kept).toEqual([true, false]);
    // Kept for this computer, not with no setup: a lookup with none finds only an answer kept with none.
    const noSetup = ["yes", "no\u001b"].map((name) => answers!.get(name, `as written: ${name}`));
    expect(noSetup).toEqual([undefined, undefined]);
  });

  // 8c-2a plan, Task 8 (design, "A project's servers"; choice 2 (b)): one answer per server and setup. Each new setup
  // is asked about once, going back to one answered asks nothing, and each answer counts where Servers reads it. With
  // the network off the remote server does not start, so it is not asked about; with the sandbox on its helper does not
  // run, so it is asked about again without it.
  it("asks about each project server once per setup, and the answer counts where Servers reads it", async () => {
    const top = tempDir("tachi-clilib-mcp-");
    const data = path.join(top, "data", "tachikoma");
    const tv = local("tv", ["server.js"]);
    const entry = { kind: "http" as const, url: "https://x/mcp", headers: {}, headersHelper: "get-token" };
    const far = server("far", entry, "project", { url: "https://x/mcp", headers: {}, headersHelper: "get-token" });
    const copyOff: McpSandbox = { kind: "copy", network: "off" };
    const liveOff: McpSandbox = { kind: "live", network: "off" };
    const copyOn: McpSandbox = { kind: "copy", network: "on" };
    const runs: [McpSandbox, string[]][] = [
      [null, [serverQuestion(tv, null), serverQuestion(far, null)]],
      [null, []],
      [copyOff, [serverQuestion(tv, copyOff)]],
      [liveOff, [serverQuestion(tv, liveOff)]],
      [copyOn, [serverQuestion(tv, copyOn), serverQuestion(far, copyOn)]],
      [null, []],
    ];
    for (const [sandbox, questions] of runs) {
      const asked: string[] = [];
      await askServers([tv, far], sandbox, () => answersFor(top, data), async (q) => (asked.push(q), true), () => {});
      expect(asked).toEqual(questions);
      // Each yes starts its server in this setup: none is left waiting; the remote one is off with the network off.
      const network = sandbox?.network ?? "none";
      const listed = servers([tv, far], network, () => answersFor(top, data), sandbox?.kind).list();
      expect(listed.map((s) => s.state.is)).toEqual(["starting", network === "off" ? "off" : "starting"]);
    }
    // With the sandbox off, the remote server's yes is kept for its helper running.
    expect(answersFor(top, data).get("far", far.written, "helper")).toBe(true);
  });

  // Decision 11: a line saved by 8c, without a setup, counts on this computer, and not for live link with the network
  // on.
  it("counts an 8c answer on this computer, and asks again for live link with the network on", async () => {
    const top = tempDir("tachi-clilib-mcp-");
    const data = path.join(top, "data", "tachikoma");
    const tv = local("tv", ["server.js"]);
    answersFor(top, data).set("tv", tv.written, true);
    const asked: string[] = [];
    const ask = async (q: string) => (asked.push(q), true);
    await askServers([tv], null, () => answersFor(top, data), ask, () => {});
    expect(asked).toEqual([]);
    await askServers([tv], { kind: "live", network: "on" }, () => answersFor(top, data), ask, () => {});
    expect(asked).toEqual([serverQuestion(tv, { kind: "live", network: "on" })]);
  });

  // In -p every project server without a yes, one answered no included (the plan's line, Task 9's spec review).
  // 8c-2a plan, Task 6 (choice 3): with the network off, the line once for the host and remote servers it keeps off,
  // then in -p the skip lines, as the project's servers now run in the box.
  it("says once that host and remote servers are off, and in -p names each project server without a yes", () => {
    const off =
      'MCP servers marked "host" and remote servers are off: the sandbox\'s network is off, and outside the box ' +
      "nothing keeps them off the web. Start with --network on to use them.";
    const skipped = (name: string) =>
      `MCP server ${name} from .mcp.json was skipped: -p starts only the project's servers ` +
      "you said yes to in the window.";
    const mine = { ...local("mine", [], "user"), host: true as const };
    const far = server("far", { kind: "http", url: "https://mcp.example.com/mcp", headers: {} }, "user");
    const configs = [mine, far, local("yes"), local("no"), local("new")];
    const given = (): Answers => ({ get: (name) => ({ yes: true, no: false })[name], set: () => {}, reset: () => {} });
    expect(mcpLines(servers(configs, "off", given), { print: true })).toEqual([off, skipped("no"), skipped("new")]);
    expect(mcpLines(servers(configs, "off", given), { print: false })).toEqual([off]);
    expect(mcpLines(servers([far], "off", given), { print: true })).toEqual([off]);
    expect(mcpLines(servers(configs, "none", given), { print: true })).toEqual([skipped("no"), skipped("new")]);
    // Nothing in the window when nothing is off, and no line with no servers.
    expect(mcpLines(servers(configs, "none", given), { print: false })).toEqual([]);
    expect(mcpLines(servers(configs.slice(2), "off", given), { print: false })).toEqual([]);
    expect(mcpLines(servers([], "off", none), { print: true })).toEqual([]);
    // A loop carried on takes no --network on, and says so after that advice alone (release 13a, part 2b, piece 39).
    const stays = "It stays.";
    expect(mcpLines(servers(configs, "off", given), { print: true, stays })).toEqual([off, stays, skipped("no"), skipped("new")]);
    expect(mcpLines(servers(configs, "none", given), { print: true, stays })).toEqual([skipped("no"), skipped("new")]);
    expect(mcpLines(servers([mine], "sites", none), { print: true, stays })).toEqual([expect.stringMatching(/^MCP servers marked "host" are off: /)]);
  });

  // 8c-2b plan, Step 9 (the design's line 3): with the allowed sites, the line once for the host servers it keeps off;
  // a remote one that is off says so in /mcp only.
  it("says once that host servers are off with the allowed sites, and nothing for remote ones", () => {
    const line = 'MCP servers marked "host" are off: the sandbox\'s network is limited to its allowed sites.';
    const host = (name: string) => ({ ...local(name, [], "user"), host: true as const });
    const far = server("far", { kind: "http", url: "https://mcp.example.com/mcp", headers: {} }, "user");
    expect(mcpLines(servers([host("a"), host("b"), far], "sites", none), { print: false })).toEqual([line]);
    expect(mcpLines(servers([host("a"), far], "sites", none), { print: true })).toEqual([line]);
    expect(mcpLines(servers([far, local("mine", [], "user")], "sites", none), { print: true })).toEqual([]);
  });
});

// The line a -p run prints for each action it declines, naming the subagent that asked, if one did (found at the
// combined review: its space after the colon was lost).
describe("headlessDeclined", () => {
  const why =
    "declined, nobody to ask in -p mode (--mode project allows ordinary writes inside the project, " +
    "but protected files, shell commands and anything outside it are still refused)";
  it("says why, then the action, after a space, its subagent's name escaped before it", () => {
    expect(headlessDeclined("run: ls")).toBe(`${why}: run: ls`);
    expect(headlessDeclined("run: ls", "t2 (a\u001b[2Jb)")).toBe(`${why}: t2 (a\\u001b[2Jb): run: ls`);
  });

  // Release 7 plan, Task 8: a dangerous command's red lines, escaped by the gate as the action is, each on its own line
  // before the declined one. The gate is the one -p mode makes; the command is text it reads, never run.
  it("says each danger first, a line each, escaped as the gate escapes them", async () => {
    const line = "git push --force origin a\u001b[8m; git reset --hard HEAD~3";
    let printed = "";
    const ask = async (summary: string, _detail?: string, owner?: { name: string }, _plain?: boolean, warnings?: string[]) => {
      printed = headlessDeclined(summary, owner?.name, warnings);
      return false;
    };
    const gate = new PermissionGate("project", ask, "x", { headless: true });
    await expect(gate.require({ kind: "shell", outside: false, summary: `run: ${line}`, command: line })).rejects.toThrow("Not allowed: this command matches");
    expect(printed).toBe(
      [
        "Danger: rewriting or deleting git history: git push --force origin a\\u001b[8m",
        "Danger: rewriting or deleting git history: git reset --hard HEAD~3",
        `${why}: run: git push --force origin a\\u001b[8m; git reset --hard HEAD~3`,
      ].join("\n"),
    );
  });
});

// Release 7 plan, Task 8 (choices 57 and 59): what the launch hands the gate from git's settings, for the file tools.
describe("protectionOf", () => {
  it("protects the hooks folders and the git folders as folders, and the settings files as files", () => {
    const git = {
      files: ["/p/.git/config", "/home/me/.gitconfig"],
      hooksPaths: ["/p/githooks"],
      gitDirs: ["/p/.bare"],
      problems: [{ file: "/p/x", why: "it is a link" }],
      lineEndings: {},
    };
    expect(protectionOf(git)).toEqual({ hooks: ["/p/githooks", "/p/.bare"], files: ["/p/.git/config", "/home/me/.gitconfig"] });
  });

  it("is empty without git, so only the fixed list protects (choice 11)", () => {
    expect(protectionOf(undefined)).toEqual({ hooks: [], files: [] });
  });
});

describe("headlessExit", () => {
  const run = { aborted: false, failed: false, declined: false };

  it("is 0 when the run finished cleanly", () => {
    expect(headlessExit(run)).toBe(0);
  });

  it("is 1 when a turn failed", () => {
    expect(headlessExit({ ...run, failed: true })).toBe(1);
  });

  it("is 1 when an action was declined, so a script does not take it for success", () => {
    expect(headlessExit({ ...run, declined: true })).toBe(1);
  });

  it("is 128 + SIGINT when stopped, whatever else happened", () => {
    expect(headlessExit({ aborted: true, failed: true, declined: true })).toBe(128 + constants.signals.SIGINT);
  });

  // Release 12a plan, step 19 (A7): Ctrl-C first, then a spending limit, then a failure or a decline.
  it("is 3 when a spending limit stopped the run, over a failure or a decline, and Ctrl-C still wins", () => {
    expect(headlessExit({ ...run, limited: true })).toBe(3);
    expect(headlessExit({ aborted: false, limited: true, failed: true, declined: true })).toBe(3);
    expect(headlessExit({ aborted: true, limited: true, failed: true, declined: true })).toBe(128 + constants.signals.SIGINT);
  });

  // Release 13a plan, step 13: a loop's codes, by how it ended (its design's section 1).
  it("loop: is 0 when the check passed, whatever was declined, failed or limited on the way", () => {
    expect(headlessExit({ ...run, loop: "passed" })).toBe(0);
    expect(headlessExit({ ...run, declined: true, loop: "passed" })).toBe(0);
    expect(headlessExit({ aborted: false, limited: true, failed: true, declined: true, loop: "passed" })).toBe(0);
  });

  it("loop: is 1 when a request failed or a hook stopped the run", () => {
    expect(headlessExit({ ...run, failed: true, loop: "failed" })).toBe(1);
    expect(headlessExit({ ...run, loop: "failed" })).toBe(1);
  });

  it("loop: is 3 when a request failed after a limit was announced", () => {
    expect(headlessExit({ ...run, limited: true, failed: true, loop: "failed" })).toBe(3);
  });

  it.each(["rounds", "time", "requests", "cost", "unknown", "free", "local"] as const)("loop: is 3 when a limit ended it (%s)", (loop) => {
    expect(headlessExit({ ...run, loop })).toBe(3);
    expect(headlessExit({ ...run, failed: true, declined: true, loop })).toBe(3);
  });

  it("loop: is 4 when the model was stuck and the check failed again, also with a limit or a decline", () => {
    expect(headlessExit({ ...run, loop: "stuck" })).toBe(4);
    expect(headlessExit({ aborted: false, limited: true, failed: true, declined: true, loop: "stuck" })).toBe(4);
  });

  it("loop: is 130 when stopped, whatever else happened", () => {
    expect(headlessExit({ ...run, loop: "stopped" })).toBe(130);
    expect(headlessExit({ aborted: false, limited: true, failed: true, declined: true, loop: "stopped" })).toBe(130);
    expect(headlessExit({ ...run, aborted: true, loop: "passed" })).toBe(130);
  });

  it.each([
    ["its record could not be written", "notWritten"],
    ["its conversation could not be saved", "notSaved"],
    ["its record could not be read", "notRead"],
    ["a round gave no result", "noResult"],
    ["a round sent no request", "noRequest"],
  ] as const)("loop: is 1 when %s, also with a limit", (_, loop) => {
    expect(headlessExit({ ...run, loop })).toBe(1);
    expect(headlessExit({ ...run, limited: true, loop })).toBe(1);
  });
});

// Release 13a plan, step 13 (its R6): how a loop ended, decided once the shutdown has spent its last.
describe("a loop's final result", () => {
  const run = { aborted: false, failed: false, declined: false };
  const exit = (r: ReturnType<typeof loopResult>) => headlessExit({ ...run, loop: r.how });

  it("is the record's failure, 1, when the ledger was blocked for it during the shutdown", () => {
    const r = loopResult({ candidate: "rounds", stopped: false, blocked: "notWritten", end: "unfinished" });
    expect(r).toEqual({ how: "notWritten", unfinished: true });
    expect(exit(r)).toBe(1);
  });

  it("is stopped, 130, after Ctrl-C, whatever the ledger was blocked for", () => {
    for (const blocked of [undefined, "notWritten", "notSaved", "free"] as const) {
      for (const end of ["unfinished", "notWritten"] as const) {
        const r = loopResult({ candidate: "rounds", stopped: true, blocked, end });
        expect(r).toEqual({ how: "stopped", unfinished: true });
        expect(exit(r)).toBe(130);
        expect(loopResult({ candidate: "stopped", stopped: false, blocked, end })).toEqual(r);
      }
    }
  });

  it("stays passed, 0, whatever fails later, and leaves nothing to carry on", () => {
    for (const blocked of [undefined, "notWritten", "notSaved", "free"] as const) {
      // "notWritten": finish() could not read the record at the last moment (answers.md item 40).
      for (const end of [undefined, "finished", "notWritten"] as const) {
        const r = loopResult({ candidate: "passed", stopped: false, blocked, end });
        expect(r).toEqual({ how: "passed", unfinished: false });
        expect(exit(r)).toBe(0);
      }
    }
  });

  it("is stopped, 130, when Ctrl-C came after the check passed, with nothing to carry on", () => {
    for (const end of [undefined, "finished", "notWritten"] as const) {
      const r = loopResult({ candidate: "passed", stopped: true, blocked: undefined, end });
      expect(r).toEqual({ how: "stopped", unfinished: false });
      expect(exit(r)).toBe(130);
    }
  });

  it("is the record's failure when the ending row, written last, could not be, over any other result", () => {
    const o = { candidate: "rounds", stopped: false, blocked: undefined } as const;
    expect(loopResult(o)).toEqual({ how: "rounds", unfinished: true }); // before finish()
    expect(loopResult({ ...o, end: "notWritten" })).toEqual({ how: "notWritten", unfinished: true });
    for (const blocked of ["notSaved", "free"] as const) {
      expect(loopResult({ ...o, blocked, end: "notWritten" })).toEqual({ how: "notWritten", unfinished: true });
    }
  });

  it("is the conversation's failure, 1, when it stopped being saved during the shutdown", () => {
    const r = loopResult({ candidate: "stuck", stopped: false, blocked: "notSaved", end: "unfinished" });
    expect(r).toEqual({ how: "notSaved", unfinished: true });
    expect(exit(r)).toBe(1);
  });

  it("is the free request's, 3, when one came during the shutdown", () => {
    const r = loopResult({ candidate: "stuck", stopped: false, blocked: "free", end: "unfinished" });
    expect(r).toEqual({ how: "free", unfinished: true });
    expect(exit(r)).toBe(3);
  });

  it("is the rounds' own result with nothing blocked, each unfinished", () => {
    for (const [candidate, code] of [["failed", 1], ["rounds", 3], ["requests", 3], ["stuck", 4]] as const) {
      const r = loopResult({ candidate, stopped: false, blocked: undefined, end: "unfinished" });
      expect(r).toEqual({ how: candidate, unfinished: true });
      expect(exit(r)).toBe(code);
    }
  });

  // answers.md item 49: the check's last row can be on disk though its write reported an error.
  it("leaves nothing to carry on when the record reads finished though a write failed", () => {
    expect(loopResult({ candidate: "notWritten", stopped: false, blocked: "notWritten", end: "finished" })).toEqual({
      how: "notWritten",
      unfinished: false,
    });
  });

  it("leaves nothing to carry on when the loop never ran", () => {
    const o = { candidate: "failed", stopped: false, blocked: undefined, end: "neverRan" } as const;
    expect(loopResult(o)).toEqual({ how: "failed", unfinished: false });
  });
});

// Release 13a plan, step 17b: what stops a -p loop, and whether the user did (answers.md items 41, 54, 55, 57 and 59).
describe("a loop's stop", () => {
  // The stop, with a real ledger on it that has started, what its owner is told, and how often it asks to exit at once.
  const stopping = (told: () => void = () => {}) => {
    const owner: string[] = [];
    let quits = 0;
    const stop = loopStop({ stopped: () => (owner.push("stopped"), told()), quit: () => void quits++ });
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: stop.stop, limits: () => ({}) });
    ledger.ready();
    return { stop, ledger, owner, quits: () => quits };
  };

  it("is not a press when the ledger stops the loop, though the signal is aborted", () => {
    const { stop, ledger, owner } = stopping();
    expect(stop.signal.aborted).toBe(false);
    ledger.block("free");
    expect(stop.signal.aborted).toBe(true);
    expect(stop.pressed).toBe(false);
    expect(owner).toEqual([]);
  });

  it("aborts the signal at a press, counts it, and tells the owner with nothing else listening", () => {
    const { stop, owner, quits } = stopping();
    stop.press();
    expect(stop.signal.aborted).toBe(true);
    expect(stop.pressed).toBe(true);
    expect(owner).toEqual(["stopped"]);
    expect(quits()).toBe(0);
  });

  it("takes a press after the ledger's stop for a first one, and only the user's second for a quit", () => {
    const { stop, ledger, owner, quits } = stopping();
    ledger.block("notSaved", "disk full");
    stop.press();
    expect(stop.pressed).toBe(true);
    expect(owner).toEqual(["stopped"]);
    expect(quits()).toBe(0);
    stop.press();
    expect(quits()).toBe(1);
  });

  // runUntil tells the owner the ledger's reason as it comes back, which may be after the first press.
  it("has told the owner it was stopped, last of all, when a second press quits", () => {
    const owner: string[] = [];
    const stop = loopStop({ stopped: () => owner.push("stopped"), quit: () => owner.push("quit") });
    stop.press();
    owner.push("notSaved");
    stop.press();
    expect(owner).toEqual(["stopped", "notSaved", "stopped", "quit"]);
  });

  it("neither counts a press nor tells the owner once the counting has closed, but still aborts, and quits at a second", () => {
    const { stop, owner, quits } = stopping();
    stop.counting = false;
    stop.press();
    expect(stop.signal.aborted).toBe(true); // it still cuts the wait for search short, as today's does
    expect(stop.pressed).toBe(false);
    expect(quits()).toBe(0);
    stop.press();
    expect(quits()).toBe(1);
    expect(stop.pressed).toBe(false);
    expect(owner).toEqual([]);
  });

  it("counts a press again once the hooks' wait opens the counting, and keeps one counted before it closed", () => {
    const { stop, owner } = stopping();
    stop.counting = false;
    stop.counting = true;
    stop.press();
    stop.counting = false;
    expect(stop.pressed).toBe(true);
    expect(owner).toEqual(["stopped"]);
  });

  it("works as a signal's handler, called without its object", () => {
    const { stop, owner } = stopping();
    const { press } = stop;
    press();
    expect(stop.pressed).toBe(true);
    expect(owner).toEqual(["stopped"]);
    const late = stopping();
    late.stop.counting = false;
    const { press: pressLate } = late.stop;
    pressLate();
    expect(late.stop.pressed).toBe(false);
  });

  it("does not throw when the owner cannot be told, and still quits at a second press", () => {
    const { stop, quits } = stopping(() => {
      throw new Error("no owner");
    });
    expect(() => stop.press()).not.toThrow();
    expect(stop.pressed).toBe(true);
    expect(() => stop.press()).not.toThrow();
    expect(quits()).toBe(1);
  });
});

// Release 13a plan, step 17b (answers.md items 30, 33, 39 and 55).
describe("saying a loop's line once", () => {
  const saying = () => {
    const out: string[] = [];
    return { out, lines: loopLines((line) => out.push(line)) };
  };

  it("prints a line said twice once, and two different lines both", () => {
    const { out, lines } = saying();
    lines.say(FREE_REQUEST);
    lines.say(FREE_REQUEST);
    lines.say(recordNotWritten("disk full"));
    lines.say(recordNotWritten("no such file"));
    expect(out).toEqual([FREE_REQUEST, recordNotWritten("disk full"), recordNotWritten("no such file")]);
  });

  it("does not print a line that was the message of an error already printed, a subagent's with its id included", () => {
    for (const before of ["", "task-1: "]) {
      const { out, lines } = saying();
      lines.heard(`${before}${conversationNotSaved("disk full")}`);
      lines.say(conversationNotSaved("disk full"));
      lines.say(conversationNotSaved("no such file"));
      expect(out).toEqual([conversationNotSaved("no such file")]);
    }
  });

  it("does not print a line that was in any of several errors, the last or one before it", () => {
    const { out, lines } = saying();
    lines.heard(conversationNotSaved("disk full"));
    lines.heard(`provider: ${FREE_REQUEST}`);
    lines.say(conversationNotSaved("disk full"));
    lines.say(FREE_REQUEST);
    expect(out).toEqual([]);
  });

  it("escapes a line, one escaped already left as it is, and knows it by its escaped form", () => {
    const { out, lines } = saying();
    const line = recordNotWritten("a\nb\u001b[2J");
    lines.say(line);
    lines.say(visible(line));
    expect(out).toEqual([visible(line)]);
    const other = saying();
    other.lines.heard(line);
    other.lines.say(visible(line));
    expect(other.out).toEqual([]);
  });

  // A model's reason for being stuck may hold any words.
  it("prints a line that an earlier line only quotes", () => {
    const { out, lines } = saying();
    lines.say(stuckLine(STILL_FAILS));
    lines.say(STILL_FAILS);
    expect(out).toEqual([stuckLine(STILL_FAILS), STILL_FAILS]);
  });

  it("says nothing while hushed", () => {
    const { out, lines } = saying();
    lines.hushed = true;
    lines.say(FREE_REQUEST);
    lines.hushed = false;
    lines.say(FREE_REQUEST);
    expect(out).toEqual([FREE_REQUEST]);
  });

  it("says a line when called without its object, as the owner's and the rounds' say", () => {
    const { out, lines } = saying();
    const { say } = lines;
    say(FREE_REQUEST);
    lines.hushed = true;
    say(STILL_FAILS);
    expect(out).toEqual([FREE_REQUEST]);
  });

  it("does not throw when a line cannot be printed", () => {
    const lines = loopLines(() => {
      throw new Error("EPIPE");
    });
    expect(() => lines.say(FREE_REQUEST)).not.toThrow();
  });
});

// Release 13a plan, step 17b (its R6): the last thing a -p loop's launch does. The owner is a stand-in, as a real one keeps
// its lock until the process ends and sets the process's exit code; the ledger, the stop and the lines are real.
describe("a loop's end", () => {
  const ID = "loop-1";
  type Given = Partial<Omit<Parameters<typeof loopEnd>[0], "owner">> & {
    pressed?: boolean;
    blocked?: Exclude<BlockedFor, "notReady">;
    refused?: boolean; // a request the ledger refused was printed
    end?: LoopEnd; // what finish() gives, saying W21 with "notWritten" as the real one does
    error?: string; // finish()'s, where it differs from the ledger's
    owner?: Partial<Parameters<typeof loopEnd>[0]["owner"]>;
  };
  const refusalOf = (ledger: Ledger): string => {
    try {
      ledger.mayStart();
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("nothing was refused");
  };
  // Ends a loop. `log`: all that was done, in order; the rest is picked from it.
  const ending = (given: Given) => {
    const { pressed, blocked, refused, end, error = "disk full", owner, ...rest } = given;
    const log: string[] = [];
    const lines = loopLines((line) => log.push(`said ${line}`));
    const stop = loopStop({ stopped: () => {}, quit: () => {} });
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: stop.stop, limits: () => ({}) });
    ledger.ready();
    if (blocked) ledger.block(blocked, "disk full");
    if (refused) lines.heard(refusalOf(ledger));
    if (pressed) stop.press();
    const code = loopEnd({
      candidate: "rounds",
      pressed: stop.pressed,
      ledger,
      limit: undefined,
      id: ID,
      lines,
      emit: (data) => log.push(`event ${JSON.stringify(data)}`),
      ...rest,
      owner: {
        ended: (how) => log.push(`ended ${how}`),
        finish: () => {
          log.push("finish");
          if (end === "notWritten") lines.say(recordNotWritten(error));
          return end ?? (rest.candidate === "passed" ? "finished" : "unfinished");
        },
        ...owner,
      },
    });
    const of = (what: string) => log.filter((l) => l.startsWith(`${what} `)).map((l) => l.slice(what.length + 1));
    return { code, log, said: of("said"), events: of("event").map((e) => JSON.parse(e) as unknown), told: of("ended") };
  };
  const W21 = recordNotWritten("disk full");
  const W72 = conversationNotSaved("disk full");
  const W20 = notFinished(ID);

  it("is 0 for a passed check, with no W20 and no resume, the owner told nothing", () => {
    expect(ending({ candidate: "passed" })).toEqual({
      code: 0, log: ["finish", 'event {"ended":"passed"}'], said: [], events: [{ ended: "passed" }], told: [],
    });
  });

  it("is 130 when Ctrl-C came after the check passed, with nothing to carry on", () => {
    const r = ending({ candidate: "passed", pressed: true });
    expect(r).toMatchObject({ code: 130, said: [], told: ["stopped"] });
    expect(r.events).toEqual([{ ended: "stopped" }]);
  });

  it("stays 0 for a passed check whose record cannot be read at the last moment, and does not say it stopped", () => {
    for (const blocked of [undefined, "notWritten"] as const) {
      const r = ending({ candidate: "passed", end: "notWritten", ...(blocked && { blocked }) });
      expect(r).toMatchObject({ code: 0, said: [] });
      expect(r.events).toEqual([{ ended: "passed" }]);
    }
  });

  it.each([
    ["rounds", "--max-rounds <n>", "rounds"],
    ["time", "--max-time <time>", "limit"],
    ["requests", "--max-requests <n>", "limit"],
    ["cost", "--max-cost <dollars>", "limit"],
  ] as const)("is 3 when a limit ended it (%s), W20 naming its flag", (candidate, flag, word) => {
    const r = ending({ candidate });
    expect(r).toMatchObject({ code: 3, said: [notFinished(ID, candidate)], told: [candidate] });
    expect(r.said[0]).toContain(` by adding ${flag}: `);
    expect(r.events).toEqual([{ ended: word, resume: ID }]);
  });

  it.each(["unknown", "free", "local"] as const)("is 3 for a loop no limit's raise helps (%s), W20 naming none", (candidate) => {
    const r = ending({ candidate });
    expect(r).toMatchObject({ code: 3, said: [W20], told: [candidate] });
    expect(r.events).toEqual([{ ended: "limit", resume: ID }]);
  });

  it.each([
    ["requests", "requests", notFinished(ID, "requests")],
    ["aside", "cost", notFinished(ID, "cost")],
    ["unknown", "unknown", W20],
  ] as const)("is the announced limit's when a request failed after it (%s)", (limit, how, line) => {
    const r = ending({ candidate: "failed", limit });
    expect(r).toMatchObject({ code: 3, said: [line], told: [how] });
    expect(r.events).toEqual([{ ended: "limit", resume: ID }]);
  });

  it("is 1 for a failed request alone, and 4 when stuck, whatever limit was announced meanwhile", () => {
    const failed = ending({ candidate: "failed" });
    expect(failed).toMatchObject({ code: 1, said: [W20], told: ["failed"] });
    expect(failed.events).toEqual([{ ended: "failed", resume: ID }]);
    const stuck = ending({ candidate: "stuck", limit: "requests" });
    expect(stuck).toMatchObject({ code: 4, said: [W20], told: ["stuck"] });
    expect(stuck.events).toEqual([{ ended: "stuck", resume: ID }]);
  });

  it("is the record's failure, 1, W21 said once whether or not the refused request said it", () => {
    for (const end of ["unfinished", "notWritten"] as const) {
      const quiet = ending({ blocked: "notWritten", refused: true, end });
      expect(quiet).toMatchObject({ code: 1, said: [W20], told: ["notWritten"] });
      expect(quiet.events).toEqual([{ ended: "record", resume: ID }]);
      expect(ending({ blocked: "notWritten", end }).said).toEqual([W21, W20]);
    }
  });

  it("says W21 once, with the first error, when finish() meets another", () => {
    const o = { blocked: "notWritten", end: "notWritten", error: "no such file" } as const;
    expect(ending(o).said).toEqual([W21, W20]);
    expect(ending({ ...o, refused: true }).said).toEqual([W20]);
    expect(ending({ ...o, pressed: true }).said).toEqual([W21, W20]);
  });

  it("is 130 after Ctrl-C though the record could not be written, W21 still said once", () => {
    for (const o of [{ blocked: "notWritten", refused: true }, { end: "notWritten" }] as const) {
      const r = ending({ ...o, pressed: true });
      expect(r).toMatchObject({ code: 130, told: ["stopped"] });
      expect(r.said).toEqual("end" in o ? [W21, W20] : [W20]);
      expect(r.events).toEqual([{ ended: "stopped", resume: ID }]);
    }
  });

  // A row can fail once and the last one still be written.
  it("says W21 once after Ctrl-C, 130, though no request was refused, whatever finish() finds", () => {
    for (const end of ["unfinished", "finished", "notWritten"] as const) {
      const r = ending({ blocked: "notWritten", pressed: true, end });
      expect(r).toMatchObject({ code: 130, said: end === "finished" ? [W21] : [W21, W20], told: ["stopped"] });
    }
  });

  it("says nothing after a passed check though the ledger is blocked for the record, Ctrl-C or not", () => {
    for (const end of ["unfinished", "finished", "notWritten"] as const) {
      expect(ending({ candidate: "passed", blocked: "notWritten", end })).toMatchObject({ code: 0, said: [] });
      expect(ending({ candidate: "passed", blocked: "notWritten", end, pressed: true })).toMatchObject({ code: 130, said: [] });
    }
  });

  // The ledger's own stop has aborted the signal in both (answers.md item 59).
  it("is 1, not 130, when the conversation stopped being saved, W72 said once", () => {
    const r = ending({ candidate: "notSaved", blocked: "notSaved" });
    expect(r).toMatchObject({ code: 1, said: [W72, W20], told: ["notSaved"] });
    expect(r.events).toEqual([{ ended: "not saved", resume: ID }]);
    expect(ending({ candidate: "notSaved", blocked: "notSaved", refused: true }).said).toEqual([W20]);
  });

  it("is 3, not 130, for a free request, W22 said once", () => {
    const r = ending({ candidate: "free", blocked: "free" });
    expect(r).toMatchObject({ code: 3, said: [FREE_REQUEST, W20], told: ["free"] });
    expect(r.events).toEqual([{ ended: "limit", resume: ID }]);
    expect(ending({ candidate: "free", blocked: "free", refused: true }).said).toEqual([W20]);
  });

  it("says the line of the result alone, not of what blocked the ledger, when something else decided it", () => {
    for (const blocked of ["notSaved", "free"] as const) {
      expect(ending({ blocked, pressed: true })).toMatchObject({ code: 130, said: [W20], told: ["stopped"] });
      expect(ending({ blocked, end: "notWritten" })).toMatchObject({ code: 1, said: [W21, W20], told: [blocked] });
    }
  });

  it("is the record's failure when only the ending row could not be written", () => {
    const r = ending({ end: "notWritten" });
    expect(r).toMatchObject({ code: 1, said: [W21, W20], told: ["rounds"] });
    expect(r.events).toEqual([{ ended: "record", resume: ID }]);
  });

  it("leaves nothing to carry on when finish() finds the record finished though a write failed", () => {
    const r = ending({ candidate: "notWritten", blocked: "notWritten", end: "finished" });
    expect(r).toMatchObject({ code: 1, said: [W21] });
    expect(r.events).toEqual([{ ended: "record" }]);
  });

  it("tells the owner, finishes at once, then says the result's line, W20 and the event, all before it is back", () => {
    const { log } = ending({ candidate: "free", blocked: "free" });
    expect(log).toEqual(["ended free", "finish", `said ${FREE_REQUEST}`, `said ${W20}`, 'event {"ended":"limit","resume":"loop-1"}']);
  });

  it("does not throw when the owner or the event does: a finish() that throws is a record not written", () => {
    const fail = () => {
      throw new Error("disk full");
    };
    expect(ending({ owner: { ended: fail } })).toMatchObject({ code: 3, said: [notFinished(ID, "rounds")] });
    expect(ending({ owner: { finish: fail } })).toMatchObject({ code: 1, said: [W21, W20], events: [{ ended: "record", resume: ID }] });
    expect(ending({ candidate: "passed", owner: { finish: fail } })).toMatchObject({ code: 0, said: [] });
    expect(ending({ emit: fail })).toMatchObject({ code: 3, said: [notFinished(ID, "rounds")] });
  });

  // Each mix the launch could hand it: the exit code goes with the event's word, W20 with its `resume`, and W21 is said
  // once for every record that could not be written, but for a passed check's.
  it("gives an exit code, W20 and a last event that agree, for every ending", () => {
    const codes: Record<string, number> = {
      passed: 0, rounds: 3, limit: 3, stuck: 4, failed: 1, stopped: 130, "not saved": 1, record: 1,
    };
    const candidates = [
      "passed", "rounds", "time", "requests", "cost", "unknown", "free", "local", "stuck", "failed", "stopped", "notWritten", "notSaved",
    ] as const;
    let n = 0;
    for (const candidate of candidates) {
      for (const pressed of [false, true]) {
        for (const blocked of [undefined, "notWritten", "notSaved", "free"] as const) {
          for (const end of ["finished", "unfinished", "notWritten"] as const) {
            for (const limit of [undefined, "requests", "aside"] as const) {
              const given = { candidate, pressed, end, limit, ...(blocked && { blocked }) };
              const r = ending(given);
              const [event, ...more] = r.events as { ended: string; resume?: string }[];
              const last = r.said.at(-1)?.startsWith("This loop did not finish. ") ?? false;
              expect({ given, code: r.code, more, resume: event!.resume }).toEqual({
                given, code: codes[event!.ended], more: [], resume: last ? ID : undefined,
              });
              expect(new Set(r.said).size).toBe(r.said.length);
              const lost = candidate !== "passed" && [blocked, end].includes("notWritten");
              expect({ given, W21: r.said.filter((l) => l === W21).length }).toEqual({ given, W21: lost ? 1 : 0 });
              n++;
            }
          }
        }
      }
    }
    expect(n).toBe(13 * 2 * 4 * 3 * 3);
  });
});

// Release 13a plan, part 2a, piece 7 (its C6's table): the same end, told that the loop is a timer.
describe("a timer loop's end", () => {
  const ID = "loop-1";
  const W20 = notFinished(ID);
  const W21 = recordNotWritten("disk full");
  type Given = {
    end?: LoopEnd; // what finish() gives, saying W21 with "notWritten" as the real one does
    failed?: boolean; // a counted round failed or was stuck
    pressed?: boolean;
    before?: string[]; // what the loop's rounds said already
    blocked?: boolean; // the ledger, for the record
  };
  // Ends a loop whose rounds came to `candidate`. `did`: what the owner was given, then the lines, then the event, in order.
  const ending = (candidate: LoopResult, given: Given = {}) => {
    const { end = "unfinished", failed = false, pressed = false, before = [], blocked = false } = given;
    const did: unknown[] = [];
    const lines = loopLines((line) => did.push(line));
    for (const line of before) lines.say(line);
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: () => {}, limits: () => ({}) });
    ledger.ready();
    if (blocked) ledger.block("notWritten", "disk full");
    const code = loopEnd({
      candidate, pressed, ledger, limit: undefined, id: ID, lines, timer: { failed },
      emit: (data) => did.push(data),
      owner: {
        ended: (how) => did.push({ told: how }),
        finish() {
          if (end === "notWritten") lines.say(W21);
          return end;
        },
      },
    });
    return { code, did };
  };

  it("is 0 when it finished, the owner given no ending, with no W20", () => {
    expect(ending("finished", { end: "finished" })).toEqual({ code: 0, did: [{ ended: "finished" }] });
  });

  it("is 1 when it finished with a failed or stuck round among those counted", () => {
    expect(ending("finished", { end: "finished", failed: true })).toEqual({ code: 1, did: [{ ended: "finished" }] });
  });

  // Its record read finished already: only its removal failed.
  it("stays finished when finish() then fails, and does not say W21", () => {
    expect(ending("finished", { end: "notWritten" })).toEqual({ code: 0, did: [{ ended: "finished" }] });
    expect(ending("finished", { end: "notWritten", failed: true })).toEqual({ code: 1, did: [{ ended: "finished" }] });
  });

  it("stays finished, 0, and says nothing when the ledger is blocked for the record", () => {
    expect(ending("finished", { end: "finished", blocked: true })).toEqual({ code: 0, did: [{ ended: "finished" }] });
  });

  it.each([
    ["time", "--max-time <time>"],
    ["requests", "--max-requests <n>"],
    ["cost", "--max-cost <dollars>"],
  ] as const)("is 3 when a limit cut a round short (%s), W20 naming its flag, whether or not a round failed", (candidate, flag) => {
    for (const failed of [false, true]) {
      const line = notFinished(ID, candidate);
      expect(line).toContain(` by adding ${flag}: `);
      expect(ending(candidate, { failed })).toEqual({ code: 3, did: [{ told: candidate }, line, { ended: "limit", resume: ID }] });
    }
  });

  it.each(["time", "requests", "cost"] as const)("is finished when finish() finds that the limit ran out between rounds (%s)", (candidate) => {
    const did = [{ told: candidate }, { ended: "finished" }];
    expect(ending(candidate, { end: "finished" })).toEqual({ code: 0, did });
    expect(ending(candidate, { end: "finished", failed: true })).toEqual({ code: 1, did });
  });

  it("is the record's failure, 1, when the time ran out between rounds and its row could not be written", () => {
    expect(ending("time", { end: "notWritten" })).toEqual({ code: 1, did: [{ told: "time" }, W21, W20, { ended: "record", resume: ID }] });
  });

  it.each(["unknown", "free", "local"] as const)("is 3 for a loop no limit's raise helps (%s), W20 naming none", (candidate) => {
    expect(ending(candidate)).toEqual({ code: 3, did: [{ told: candidate }, W20, { ended: "limit", resume: ID }] });
  });

  // W24 has the advice already, given once (answers.md item 108).
  it("is 1 when a round sent no request, with no W20 after W24, whatever finish() or Ctrl-C came to", () => {
    const line = noRequest(2, ID);
    const o = { before: [line] };
    expect(ending("noRequest", o)).toEqual({ code: 1, did: [line, { told: "noRequest" }, { ended: "no request", resume: ID }] });
    expect(ending("noRequest", { ...o, end: "notWritten" })).toEqual({
      code: 1, did: [line, { told: "noRequest" }, W21, { ended: "record", resume: ID }],
    });
    expect(ending("noRequest", { ...o, pressed: true })).toEqual({
      code: 130, did: [line, { told: "stopped" }, { ended: "stopped", resume: ID }],
    });
  });

  it("is 1 when a round gave no result", () => {
    expect(ending("noResult")).toEqual({ code: 1, did: [{ told: "noResult" }, W20, { ended: "no result", resume: ID }] });
  });

  it("is 1 when a record could not be written, W20 only while it is unfinished", () => {
    const o = { before: [W21] };
    expect(ending("notWritten", o)).toEqual({ code: 1, did: [W21, { told: "notWritten" }, W20, { ended: "record", resume: ID }] });
    expect(ending("notWritten", { ...o, end: "notWritten" }).did).toEqual([W21, { told: "notWritten" }, W20, { ended: "record", resume: ID }]);
    expect(ending("notWritten", { ...o, end: "finished" })).toEqual({ code: 1, did: [W21, { told: "notWritten" }, { ended: "record" }] });
  });

  // The owner was told to keep the record, so its finish() says nothing and gives "unfinished".
  it("is 1 when a record could not be read, W79 the only line of the fault", () => {
    const line = recordNotRead(ID, "disk full");
    expect(ending("notRead", { before: [line] })).toEqual({
      code: 1, did: [line, { told: "notRead" }, W20, { ended: "record", resume: ID }],
    });
  });

  it("is 130 after Ctrl-C, or a round's own stop, W20 only while it is unfinished", () => {
    const stopped = { code: 130, did: [{ told: "stopped" }, W20, { ended: "stopped", resume: ID }] };
    expect(ending("stopped", { pressed: true })).toEqual(stopped);
    expect(ending("stopped")).toEqual(stopped);
    expect(ending("time", { pressed: true })).toEqual(stopped);
    for (const candidate of ["stopped", "time"] as const) {
      expect(ending(candidate, { pressed: true, end: "finished" })).toEqual({ code: 130, did: [{ told: "stopped" }, { ended: "stopped" }] });
    }
    expect(ending("finished", { pressed: true, end: "notWritten" })).toEqual({ code: 130, did: [{ told: "stopped" }, { ended: "stopped" }] });
  });
});

// Background commands plan, Task 11 (design, "With -p", "How the wait ends"; choices 8, 21, 22, 25 and 29): after -p's
// first answer the run waits while background commands run, takes a turn for each ending, and stops what is left however
// the wait ends. The lead is a FakeProvider and the commands a stand-in executor's runs, which the test ends.
describe("waitForBackground", () => {
  const started = (id: string, command: string): Turn => callTool(id, "shell", { command, background: true });
  const both = (a: string, b: string): Turn => ({ parts: [...started("c1", a).parts, ...started("c2", b).parts], usage });
  const ok = (stdout: string): ExecResult => ({ code: 0, signal: null, stdout, stderr: "" });
  const limits = { started: HEADLESS_LIMIT, moved: HEADLESS_LIMIT, most: MOST_TIMEOUT };

  // `budget`: the launch's controller, given to the session and the tasks, each of the lead's requests taken from it as
  // the request meter takes it (release 12a plan, step 19); `box`: each command's stop only starts its kill, as in the
  // sandbox, the test ending it.
  // `kit`: a writer's kit made for the project folder (release 12b plan, step 21), and `worker`, the subagents' model.
  async function setup(
    turns: (Turn | Error)[],
    more: {
      limits?: boolean;
      stopWhen?: (root: string) => string;
      commandEnded?: () => void;
      budget?: Budget;
      box?: boolean;
      kit?: (root: string) => Kit;
      worker?: Provider;
      stuck?: boolean; // the lead has report_stuck, as in a loop (release 13a plan, step 11)
    } = {},
  ) {
    const ctx = await tempContext();
    const runs: { command: string; log: CommandLog; end: (r: ExecResult) => void; stopped: boolean }[] = [];
    const executor: Executor = {
      exec: () => Promise.reject(new Error("exec is not used here")),
      start: (command) => {
        let end!: (r: ExecResult) => void;
        const run = standInRun(new Promise((resolve) => (end = resolve)));
        const entry = { command, log: run.log, end, stopped: false };
        runs.push(entry);
        if (more.box) return { ...run, stopsLater: true, stop: () => void (entry.stopped = true) };
        return { ...run, stop: () => ((entry.stopped = true), run.stop()) };
      },
    };
    const bus = new Bus();
    // As the CLI's -p marks a run failed: any error but a tool's or a hook's (cli.tsx).
    let failed = false;
    bus.on("error", (e) => void (e.kind !== "tool" && e.kind !== "hook" && (failed = true)));
    // A Stop hook that stops the turn once its flag file exists, so a test chooses the turn it stops.
    const hooks: { hooks?: Hooks } = {};
    if (more.stopWhen) {
      const script = path.join(ctx.root, "stop.cjs");
      const stop = JSON.stringify({ continue: false, stopReason: "enough" });
      writeFileSync(script, `process.stdout.write(require("fs").existsSync(process.argv[2]) ? ${JSON.stringify(stop)} : "");`);
      const args = [script, more.stopWhen(ctx.root)];
      const hook: Hook = { event: "Stop", matcher: { all: true }, command: process.execPath, args, async: false, where: '"Stop"' };
      const where = { sessionId: () => "s1", transcript: () => undefined, root: ctx.root, mode: () => "never" as const, effort: () => undefined };
      hooks.hooks = new Hooks({ hooks: [hook], off: false, leftOut: [] }, { ...where, lead: () => "fake:lead" }, bus);
    }
    const lead = new FakeProvider("lead", turns);
    const { budget } = more;
    const metered: Provider = budget ? { id: lead.id, complete: async (req) => (budget.takeRequest(), lead.complete(req)) } : lead;
    const tasks = new Tasks({
      bus, max: 8, worker: () => more.worker ?? new FakeProvider("w", []), system: "sub", tools: [], ctx: { ...ctx, executor }, ...(more.limits ? { limits } : {}),
      ...(more.commandEnded && { commandEnded: more.commandEnded }), ...(budget && { budget }), ...(more.kit && { kit: more.kit(ctx.root) }),
    });
    onTestFinished(() => tasks.close());
    const tools = [...shellTools(tasks, { shell: "PowerShell", headless: true }), ...(more.stuck ? [reportStuckTool] : [])];
    const session = new Session({
      lead: metered, tools, system: "s", ctx: { ...ctx, executor }, bus, inbox: () => tasks.take(), tasks, ...hooks, ...(budget && { budget }),
    });
    const answers: string[] = [];
    const answer = (before: Message | undefined) => {
      const text = turnAnswer(before, session.messages);
      if (text !== undefined) answers.push(text);
    };
    // The first turn, as the CLI sends it and prints its answer.
    const first = async (signal: AbortSignal) => {
      const before = session.messages.at(-1);
      const ended = await session.send("go", signal);
      answer(before);
      return ended;
    };
    const wait = (
      ended: Ended | void,
      signal: AbortSignal,
      waitingLine?: (line: string) => void,
      budgetStopped?: () => Promise<void> | undefined,
      loop: { keepOpen?: true; drainOnly?: true } = {},
    ) =>
      waitForBackground(ended, session, tasks, signal, {
        bus, failed: () => failed, answer, ...(waitingLine ? { waitingLine } : {}), ...(budget && { budget }),
        ...(budgetStopped && { budgetStopped }), ...loop,
      });
    const exit = (signal: AbortSignal, ended: unknown, limited = false) =>
      headlessExit({ aborted: signal.aborted, limited, failed: failed || ended !== undefined, declined: false });
    const sent = (n: number) => JSON.stringify(lead.seen[n]!.at(-1));
    return { ctx, runs, tasks, lead, bus, answers, first, wait, exit, sent };
  }

  it("takes a turn when a background command ends, prints its answer, and then returns", async () => {
    const s = await setup([started("c1", "node build.js"), reply("Started it."), reply("It printed done.")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toBeUndefined();
    const waited = s.wait(first, stop.signal);
    s.runs[0]!.log.add("done\n");
    s.runs[0]!.end(ok("done\n"));
    expect(await waited).toBeUndefined();
    expect(s.answers).toEqual(["Started it.", "It printed done."]);
    expect(s.lead.seen).toHaveLength(3);
    expect(s.sent(2)).toContain("Background command t1 (node build.js) ended with exit code 0:\\ndone");
    expect(s.exit(stop.signal, undefined)).toBe(0);
  });

  // Release 11 plan, step 15 (Q10 (i)(a)): a command ending in -p's wait, after the turn that started it is over, says
  // files may have changed as it ends, before the turn its ending gets.
  it("says files may have changed when a background command ends during the wait, after its turn", async () => {
    const heard: string[] = [];
    const s = await setup([started("c1", "node build.js"), reply("Started it."), reply("It printed done.")], {
      commandEnded: () => void heard.push(`ended, ${s.lead.seen.length} requests`),
    });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(heard).toEqual([]);
    const waited = s.wait(first, stop.signal);
    s.runs[0]!.end(ok("done\n"));
    expect(await waited).toBeUndefined();
    expect(heard).toEqual(["ended, 2 requests"]);
    expect(s.lead.seen).toHaveLength(3);
  });

  it("takes a turn for each of two endings", async () => {
    const s = await setup([both("node a.js", "node b.js"), reply("Started both."), reply("a ended."), reply("b ended.")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const waited = s.wait(first, stop.signal);
    s.runs[0]!.end(ok(""));
    await vi.waitFor(() => expect(s.answers).toHaveLength(2));
    s.runs[1]!.end(ok(""));
    expect(await waited).toBeUndefined();
    expect(s.answers).toEqual(["Started both.", "a ended.", "b ended."]);
    expect(s.sent(2)).toContain("Background command t1 (node a.js) ended with exit code 0, with no new output.");
    expect(s.sent(3)).toContain("Background command t2 (node b.js) ended with exit code 0, with no new output.");
  });

  // User choice 37, PR #18 review: two endings waiting at once still get a turn each, in the order they ended.
  it("takes a turn for each of two endings that came before the wait could take either", async () => {
    const s = await setup([both("node a.js", "node b.js"), reply("Started both."), reply("a ended."), reply("b ended.")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    s.runs[0]!.end(ok(""));
    s.runs[1]!.end(ok(""));
    await Promise.all(s.tasks.all.map((t) => t.done));
    expect(await s.wait(first, stop.signal)).toBeUndefined();
    expect(s.answers).toEqual(["Started both.", "a ended.", "b ended."]);
    expect(s.lead.seen).toHaveLength(4);
    expect(s.sent(2)).toContain("Background command t1 (node a.js) ended with exit code 0, with no new output.");
    expect(s.sent(2)).not.toContain("Background command t2");
    expect(s.sent(3)).toContain("Background command t2 (node b.js) ended with exit code 0, with no new output.");
  });

  // PR #18 fixes' review: the session takes waiting entries again after each round of tool calls, so a turn that uses a
  // tool must still hold back an ending it was not started for, one waiting before it or one that arrives during it.
  it.each([
    ["waiting before the turn", false],
    ["arriving during it", true],
  ])("gives an ending %s its own turn when the turn before uses a tool", async (_, during) => {
    const s = await setup([both("node a.js", "node b.js"), reply("Started both."), callTool("c3", "shell_output", { id: "t9" }), reply("a ended."), reply("b ended.")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    s.runs[0]!.end(ok(""));
    if (during) s.bus.on("message", (m) => void (carriesT1(m) && s.runs[1]!.end(ok(""))));
    else s.runs[1]!.end(ok(""));
    await Promise.all(s.tasks.all.slice(0, during ? 1 : 2).map((t) => t.done));
    expect(await s.wait(first, stop.signal)).toBeUndefined();
    expect(s.answers).toEqual(["Started both.", "a ended.", "b ended."]);
    expect(s.lead.seen).toHaveLength(5);
    expect(s.sent(2)).toContain("Background command t1 (node a.js) ended with exit code 0, with no new output.");
    expect(s.sent(3)).toContain("No task t9."); // the tool's round, after which the session takes again
    expect([s.sent(2), s.sent(3)].join()).not.toContain("Background command t2");
    expect(s.sent(4)).toContain("Background command t2 (node b.js) ended with exit code 0, with no new output.");
  });

  it("stops at Ctrl-C during the wait: the command stopped unrecorded, no turn, exit 130, no timer or listener left", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const s = await setup([started("c1", "npm run dev"), reply("Started it.")], { limits: true });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const lines: string[] = [];
    const listening = [s.bus.listenerCount("tasks"), getEventListeners(stop.signal, "abort").length];
    const waited = s.wait(first, stop.signal, (line) => lines.push(line));
    await vi.advanceTimersByTimeAsync(1_000);
    stop.abort();
    expect(await waited).toBeUndefined();
    expect(s.runs[0]!.stopped).toBe(true);
    expect(s.tasks.get("t1")!.state).toBe("stopped");
    expect(s.tasks.take()).toEqual([]); // closed, not stopped: no note for a turn that never comes (choice 29)
    expect(s.lead.seen).toHaveLength(2);
    expect(s.exit(stop.signal, undefined)).toBe(128 + constants.signals.SIGINT);
    expect(vi.getTimerCount()).toBe(0); // the -p limit's timer and the waiting line's
    expect([s.bus.listenerCount("tasks"), getEventListeners(stop.signal, "abort").length]).toEqual(listening);
    expect(lines).toEqual([]);
  });

  it("stops at a Stop hook's continue: false on the first turn: returns its result at once, the command stopped, exit 1", async () => {
    const s = await setup([started("c1", "npm run dev"), reply("Started it.")], { stopWhen: () => process.execPath }); // a file that exists: every turn stops
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toEqual({ stopped: "enough" });
    const ended = await s.wait(first, stop.signal);
    expect(ended).toBe(first);
    expect(s.runs[0]!.stopped).toBe(true);
    expect(s.lead.seen).toHaveLength(2);
    expect(s.exit(stop.signal, ended)).toBe(1);
  });

  it("stops at a Stop hook's continue: false on a later turn, returning that turn's result, the other command stopped", async () => {
    const s = await setup([both("node a.js", "npm run dev"), reply("Started both."), reply("a ended.")], { stopWhen: (root) => path.join(root, "stop-now") });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toBeUndefined();
    const waited = s.wait(first, stop.signal);
    writeFileSync(path.join(s.ctx.root, "stop-now"), "");
    s.runs[0]!.end(ok(""));
    const ended = await waited;
    expect(ended).toEqual({ stopped: "enough" });
    expect(s.answers).toEqual(["Started both.", "a ended."]);
    expect(s.runs[1]!.stopped).toBe(true);
    expect(s.lead.seen).toHaveLength(3);
    expect(s.exit(stop.signal, ended)).toBe(1);
  });

  it("stops at a failed model call on the first turn: the command stopped, no turn, exit 1", async () => {
    const s = await setup([started("c1", "npm run dev"), new Error("the model is down")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toBeUndefined();
    expect(await s.wait(first, stop.signal)).toBeUndefined();
    expect(s.runs[0]!.stopped).toBe(true);
    expect(s.lead.seen).toHaveLength(2);
    expect(s.exit(stop.signal, undefined)).toBe(1);
  });

  it("stops at a failed model call on a later turn: the other command stopped, no more turns, exit 1", async () => {
    const s = await setup([both("node a.js", "npm run dev"), reply("Started both."), new Error("the model is down")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const waited = s.wait(first, stop.signal);
    s.runs[0]!.end(ok(""));
    expect(await waited).toBeUndefined();
    expect(s.runs[1]!.stopped).toBe(true);
    expect(s.lead.seen).toHaveLength(3);
    expect(s.exit(stop.signal, undefined)).toBe(1);
  });

  it("takes a turn when the -p time limit stops a command, which is no failure", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const s = await setup([started("c1", "npm run dev"), reply("Started it."), reply("It was stopped.")], { limits: true });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const waited = s.wait(first, stop.signal);
    await vi.advanceTimersByTimeAsync(HEADLESS_LIMIT);
    expect(await waited).toBeUndefined();
    expect(s.runs[0]!.stopped).toBe(true);
    expect(s.answers).toEqual(["Started it.", "It was stopped."]);
    expect(s.sent(2)).toContain('Background command \\"npm run dev\\" was stopped after reaching its background time limit');
    expect(s.exit(stop.signal, undefined)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says the waiting line once, after 5 s, naming each running command, escaped", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const odd = "node a.js\u001b[2J";
    const s = await setup([both(odd, "npm run dev"), reply("Started both."), reply("a ended."), reply("b ended.")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const lines: string[] = [];
    const waited = s.wait(first, stop.signal, (line) => lines.push(line));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(lines).toEqual([`Waiting for background work to finish: t1 (${visible(odd)}), t2 (npm run dev)`]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lines).toHaveLength(1);
    s.runs[0]!.end(ok(""));
    s.runs[1]!.end(ok(""));
    expect(await waited).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // A turn's message carrying t1's ending, as the session pushes it, before the model is asked.
  const carriesT1 = (m: Message) => m.role === "user" && JSON.stringify(m).includes("Background command t1");

  it("gives a command that ends during a later turn a turn of its own after it", async () => {
    const s = await setup([both("node a.js", "node b.js"), reply("Started both."), reply("a ended."), reply("b ended.")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    s.bus.on("message", (m) => void (carriesT1(m) && s.runs[1]!.end(ok(""))));
    const waited = s.wait(first, stop.signal);
    s.runs[0]!.end(ok(""));
    expect(await waited).toBeUndefined();
    expect(s.answers).toEqual(["Started both.", "a ended.", "b ended."]);
    expect(s.lead.seen).toHaveLength(4);
    expect(s.sent(2)).not.toContain("Background command t2");
    expect(s.sent(3)).toContain("Background command t2 (node b.js) ended with exit code 0, with no new output.");
  });

  it("stops at Ctrl-C during a later turn: the other command stopped, no further turn, exit 130", async () => {
    const s = await setup([both("node a.js", "npm run dev"), reply("Started both."), reply("a ended."), reply("never asked")]);
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    s.bus.on("message", (m) => void (carriesT1(m) && stop.abort()));
    const waited = s.wait(first, stop.signal);
    s.runs[0]!.end(ok(""));
    expect(await waited).toBeUndefined();
    expect(s.runs[1]!.stopped).toBe(true);
    expect(s.lead.seen).toHaveLength(3); // the stopped turn's own request, and none after it
    expect(s.answers).not.toContain("never asked");
    expect(s.exit(stop.signal, undefined)).toBe(128 + constants.signals.SIGINT);
  });

  // Release 12a plan, step 19: at a soft block (the requests used up), once something the run needed was refused, the
  // commands already running end by themselves and are waited for, and their endings start no turn.
  it("at a soft block after the first turn's limit ending, waits for a running command to end by itself, stopping " +
    "nothing and starting no turn", async () => {
    const budget = new Budget({ limits: { requests: 1 } });
    const hits: string[] = [];
    budget.onHit((r) => void hits.push(r));
    const s = await setup([started("c1", "npm run dev"), reply("never asked")], { budget });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toEqual({ limit: "requests" });
    let resolved = false;
    const waited = s.wait(first, stop.signal).then((e) => ((resolved = true), e));
    await new Promise((r) => setTimeout(r, 50));
    expect([resolved, s.runs[0]!.stopped, s.tasks.get("t1")!.state]).toEqual([false, false, "running"]);
    s.runs[0]!.end(ok("done\n"));
    expect(await waited).toEqual({ limit: "requests" });
    expect([s.runs[0]!.stopped, s.tasks.get("t1")!.state, s.lead.seen.length, hits]).toEqual([false, "done", 1, ["requests"]]);
    expect(s.exit(stop.signal, first, true)).toBe(3);
  });

  it("at a soft block reached by the first answer, starts no turn for an ending, says the limit once, and waits for " +
    "the other command to end by itself", async () => {
    const budget = new Budget({ limits: { requests: 2 } });
    const hits: string[] = [];
    budget.onHit((r) => void hits.push(r));
    const s = await setup([both("node a.js", "npm run dev"), reply("Started both."), reply("never asked")], { budget });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toBeUndefined();
    let resolved = false;
    const waited = s.wait(first, stop.signal).then((e) => ((resolved = true), e));
    s.runs[0]!.end(ok(""));
    await vi.waitFor(() => expect(hits).toEqual(["requests"]));
    expect([resolved, s.runs[1]!.stopped, s.tasks.get("t2")!.state]).toEqual([false, false, "running"]);
    s.runs[1]!.end(ok(""));
    expect(await waited).toEqual({ limit: "requests", unsent: true });
    expect([s.runs[1]!.stopped, s.lead.seen.length, s.answers, hits]).toEqual([false, 2, ["Started both."], ["requests"]]);
  });

  it("at a soft block reached in a later turn, waits for the other command to end by itself, starting no turn", async () => {
    const budget = new Budget({ limits: { requests: 3 } });
    const s = await setup(
      [both("node a.js", "npm run dev"), reply("Started both."), callTool("c3", "shell_output", { id: "t9" }), reply("never asked")],
      { budget },
    );
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    let resolved = false;
    const waited = s.wait(first, stop.signal).then((e) => ((resolved = true), e));
    s.runs[0]!.end(ok(""));
    await vi.waitFor(() => expect(budget.snapshot().blocked).toBe("requests"));
    await new Promise((r) => setTimeout(r, 50));
    expect([resolved, s.runs[1]!.stopped, s.tasks.get("t2")!.state, s.lead.seen.length]).toEqual([false, false, "running", 3]);
    s.runs[1]!.end(ok(""));
    expect(await waited).toEqual({ limit: "requests" });
    expect([s.runs[1]!.stopped, s.lead.seen.length]).toEqual([false, 3]);
  });

  // At a hard stop the wait ends, and the budget's stop of the tasks is waited for before they are closed, so a kill in
  // the box finishes and its record (W32) stands.
  it.each([
    ["during the first turn", true],
    ["during the wait", false],
  ])("at a hard stop %s, waits for the budget's stop of a command in the box before the tasks are closed", async (_, inTurn) => {
    const budget = new Budget({ limits: { cost: 100 } });
    const s = await setup([started("c1", "npm run dev"), reply("Started it."), reply("never asked")], { budget, box: true });
    let stopping: Promise<void> | undefined;
    budget.addStopper(() => (stopping = s.tasks.budgetStop(budget.snapshot().blocked!)));
    // In the turn: the money runs out once the call's result is in, before the turn's next request.
    const results = (m: Message) => m.role === "user" && m.parts.some((p) => p.type === "tool_result");
    if (inTurn) s.bus.on("message", (m) => void (results(m) && budget.settle({ units: 100 })));
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toEqual(inTurn ? { limit: "cost" } : undefined);
    const close = vi.spyOn(s.tasks, "close");
    let resolved = false;
    const waited = s.wait(first, stop.signal, undefined, () => stopping).then((e) => ((resolved = true), e));
    if (!inTurn) budget.settle({ units: 100 });
    await new Promise((r) => setTimeout(r, 50));
    expect([resolved, close.mock.calls.length, s.runs[0]!.stopped, s.tasks.get("t1")!.state]).toEqual([false, 0, true, "running"]);
    s.runs[0]!.end({ code: null, signal: "SIGKILL", stdout: "", stderr: "" });
    expect(await waited).toEqual(inTurn ? { limit: "cost" } : undefined);
    const t1 = s.tasks.get("t1")!;
    expect([close.mock.calls.length, t1.state, t1.kind === "command" && t1.stoppedBy, s.lead.seen.length, s.tasks.wakes()]).toEqual([
      1, "stopped", "budget", inTurn ? 1 : 2, false,
    ]);
  });

  it("at a hard stop already in force, starts no turn for an ending waiting, saying the limit no more", async () => {
    const budget = new Budget({ limits: { cost: 100 } });
    const hits: string[] = [];
    budget.onHit((r) => void hits.push(r));
    const s = await setup([started("c1", "node build.js"), reply("Started it."), reply("never asked")], { budget });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    s.runs[0]!.end(ok("done\n"));
    await s.tasks.get("t1")!.done;
    budget.settle({ units: 100 });
    expect([s.tasks.wakes(), hits]).toEqual([true, ["cost"]]);
    expect(await s.wait(first, stop.signal)).toBeUndefined();
    expect([s.lead.seen.length, hits]).toEqual([2, ["cost"]]);
  });

  // Release 12b plan, step 21: -p's end and a writer's merge. The writer is started here in the background, as -p's
  // wait meets one; a data folder of the test's own, which TACHI_DATA_DIR names. Its parent is made private once, as a
  // real user's data folder is after its first use (src/auth/private.ts), so on Windows the writer's copy reads its
  // folder's permissions with one PowerShell run and needs no repair.
  let mergeTop: string;
  let merges = 0;
  beforeAll(() => {
    mergeTop = fileTempDir("tachi-p-merge-");
    privateDir(mergeTop);
  });
  // The wait for a poll that waits on the writer's copy: the slowest wait measured before the parent was made private
  // (1,045 to 1,130 ms on 2026-12-16), times 3.07, CI's slowdown recorded in vitest.config.ts: 1,130 x 3.07 = 3,470 ms,
  // the same rule as tests/core/writers.test.ts's COPY_WAIT_MS. A wait that passes ends at once, so the longer one
  // costs nothing.
  const COPY_WAIT_MS = 3_470;
  const writerData = () => {
    const data = path.join(mergeTop, `t${++merges}`, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    onTestFinished(() => void vi.unstubAllEnvs());
    return data;
  };
  const writes = (rel: string) => new FakeProvider("w", [callTool("w1", "write_file", { path: rel, content: "hi\n" }), reply("done")]);

  it("waits at its end for a writer's merge being written, which nothing cancels, saying W77", async () => {
    const data = writerData();
    let free!: () => void;
    const freed = new Promise<void>((resolve) => (free = resolve));
    let writing = false;
    // A stand-in merge, held while it says it writes.
    const kit = (root: string): Kit => ({
      folder: root, data, session: () => "s1", tools: WRITER_TOOLS, instructions: "",
      merge: async (_copy, answer, w) => {
        w.stage("writing");
        writing = true;
        await freed;
        return { text: `${answer}, merged`, keep: false };
      },
    });
    const s = await setup([reply("Started.")], { kit, worker: writes("new.txt") });
    const notes: string[] = [];
    s.bus.on("note", (line) => void notes.push(line));
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const t = s.tasks.start("change things", { description: "edit", background: true, writes: true });
    await vi.waitFor(() => expect(writing).toBe(true), { timeout: COPY_WAIT_MS });
    let resolved = false;
    const waited = s.wait(first, stop.signal).then((e) => ((resolved = true), e));
    await new Promise((r) => setTimeout(r, 50));
    expect([resolved, notes]).toEqual([false, [finishingMerge("t1")]]);
    free();
    expect(await waited).toBeUndefined();
    expect(await t.done).toEqual({ state: "done", text: "done, merged" });
  });

  it("writes nothing from a writer's merge still deciding when the run ends at a hard stop, keeping its copy", async () => {
    const data = writerData();
    const budget = new Budget({ limits: { cost: 100 } });
    let judged = 0;
    // The real merge through a headless auto gate, its judge out until the merge's stop.
    const kit = (root: string): Kit => {
      const gate = new PermissionGate("auto", async () => false, "Not allowed in -p mode", {
        root,
        headless: true,
        judge: (_action, signal) => {
          judged++;
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        },
      });
      return {
        folder: root, data, session: () => "s1", tools: WRITER_TOOLS, instructions: "",
        merge: (copy, answer, w) => mergeCopy(copy, answer, w, { gate, folder: root, data, where: WHERE.project, filesChanged: () => {}, say: () => {} }),
      };
    };
    const s = await setup([reply("Started.")], { kit, worker: writes(".vscode/settings.json"), budget });
    let stopping: Promise<void> | undefined;
    budget.addStopper(() => (stopping = s.tasks.budgetStop(budget.snapshot().blocked!)));
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const t = s.tasks.start("change things", { description: "edit", background: true, writes: true });
    await vi.waitFor(() => expect(judged).toBe(1), { timeout: COPY_WAIT_MS });
    budget.settle({ units: 100 });
    expect(budget.signal.aborted).toBe(true);
    expect(await s.wait(first, stop.signal, undefined, () => stopping)).toBeUndefined();
    expect(await t.done).toEqual({ state: "done", text: `done\n\n${nothingMerged("t1", NOT_MERGED.cancelled, true)}` });
    expect(existsSync(path.join(s.ctx.root, ".vscode"))).toBe(false);
    expect((await keptCopies("s1", data)).map((k) => k.record.id)).toEqual(["t1"]);
  });

  // Release 13a plan, step 11: a loop waits once per round, the task manager left open, and closes it once at its end.
  const open = { keepOpen: true } as const;
  const drain = { keepOpen: true, drainOnly: true } as const;
  const stuck = { stuck: "no database" };
  const reports = callTool("c9", "report_stuck", { reason: "no database" });

  it("loop: two waits in a row each give an ending its turn and leave the tasks open; closing comes once, at the end", async () => {
    const s = await setup([
      started("c1", "node a.js"), reply("Started a."), reply("a ended."),
      started("c2", "node b.js"), reply("Started b."), reply("b ended."),
    ]);
    const stop = new AbortController();
    const close = vi.spyOn(s.tasks, "close");
    for (const round of [0, 1]) {
      const waited = s.wait(await s.first(stop.signal), stop.signal, undefined, undefined, open);
      s.runs[round]!.end(ok(""));
      expect(await waited).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
    }
    expect(s.answers).toEqual(["Started a.", "a ended.", "Started b.", "b ended."]);
    await closeBackground(s.tasks);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("loop: a wait ended by Ctrl-C leaves its command running, which the closing function stops, unrecorded", async () => {
    const s = await setup([started("c1", "npm run dev"), reply("Started it.")]);
    const stop = new AbortController();
    const waited = s.wait(await s.first(stop.signal), stop.signal, undefined, undefined, open);
    stop.abort();
    expect(await waited).toBeUndefined();
    expect([s.runs[0]!.stopped, s.tasks.get("t1")!.state]).toEqual([false, "running"]);
    await closeBackground(s.tasks);
    expect([s.runs[0]!.stopped, s.tasks.get("t1")!.state, s.tasks.take()]).toEqual([true, "stopped", []]);
  });

  it("loop: the closing function waits for the budget's stop before it closes the tasks, and closes them if that stop fails", async () => {
    const s = await setup([reply("Hello.")]);
    const close = vi.spyOn(s.tasks, "close");
    let fail!: (err: Error) => void;
    const closing = closeBackground(s.tasks, () => new Promise((_, reject) => (fail = reject)));
    await new Promise((r) => setTimeout(r, 50));
    expect(close).not.toHaveBeenCalled();
    fail(new Error("the box is gone"));
    await closing;
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("loop: after a stuck turn, a drain waits for a running command, sends no request, and keeps its ending untold", async () => {
    const s = await setup([started("c1", "node build.js"), reports, reply("never asked")], { stuck: true });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toEqual(stuck);
    let resolved = false;
    const waited = s.wait(first, stop.signal, undefined, undefined, drain).then((e) => ((resolved = true), e));
    await new Promise((r) => setTimeout(r, 50));
    expect([resolved, s.runs[0]!.stopped]).toEqual([false, false]);
    s.runs[0]!.end(ok(""));
    expect(await waited).toBe(first);
    expect([s.runs[0]!.stopped, s.lead.seen.length]).toEqual([false, 2]);
    // Not dropped: still waiting, for whatever turn comes next, which takes it once.
    expect(s.tasks.take()).toEqual(["Background command t1 (node build.js) ended with exit code 0, with no new output."]);
  });

  // An ending that waits already starts no turn either, while another command runs or when none does.
  it.each([
    ["a stuck turn", true],
    ["an ordinary turn", false],
  ])("loop: a drain after %s starts no turn for an ending already waiting, and returns once nothing runs", async (_, isStuck) => {
    const last = isStuck ? reports : reply("Started both.");
    const s = await setup([both("node a.js", "node b.js"), last, reply("never asked")], { stuck: true });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    expect(first).toEqual(isStuck ? stuck : undefined);
    s.runs[0]!.end(ok(""));
    await s.tasks.get("t1")!.done;
    let resolved = false;
    const waited = s.wait(first, stop.signal, undefined, undefined, drain).then((e) => ((resolved = true), e));
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toBe(false);
    s.runs[1]!.end(ok(""));
    expect(await waited).toBe(first);
    expect(await s.wait(first, stop.signal, undefined, undefined, drain)).toBe(first); // nothing runs: at once
    expect([s.lead.seen.length, s.tasks.wakes()]).toEqual([2, true]);
  });

  it.each([
    ["leaving the command to the closing function", drain, false],
    ["and closes the tasks itself without the other option", { drainOnly: true } as const, true],
  ])("loop: Ctrl-C ends a drain, %s, no listener left", async (_, how, stopped) => {
    const s = await setup([started("c1", "npm run dev"), reports], { stuck: true });
    const stop = new AbortController();
    const first = await s.first(stop.signal);
    const listening = [s.bus.listenerCount("tasks"), getEventListeners(stop.signal, "abort").length];
    const waited = s.wait(first, stop.signal, undefined, undefined, how);
    stop.abort();
    expect(await waited).toBe(first);
    expect([s.runs[0]!.stopped, s.lead.seen.length]).toEqual([stopped, 2]);
    expect([s.bus.listenerCount("tasks"), getEventListeners(stop.signal, "abort").length]).toEqual(listening);
  });

  // As in an ordinary wait, a failure is seen when the list next changes.
  it("loop: a failed call ends a drain, the other command left running", async () => {
    const s = await setup([both("node a.js", "npm run dev"), reports], { stuck: true });
    const stop = new AbortController();
    const waited = s.wait(await s.first(stop.signal), stop.signal, undefined, undefined, drain);
    s.bus.emit("error", { kind: "provider", attempted: "", lead: "", message: "the model is down" });
    s.runs[0]!.end(ok(""));
    expect(await waited).toEqual(stuck);
    expect([s.tasks.get("t2")!.state, s.lead.seen.length]).toEqual(["running", 2]);
  });

  it("loop: a hard stop ends a drain, and the tasks stay open for the closing function", async () => {
    const budget = new Budget({ limits: { cost: 100 } });
    const s = await setup([started("c1", "npm run dev"), reports], { stuck: true, budget });
    let stopping: Promise<void> | undefined;
    budget.addStopper(() => (stopping = s.tasks.budgetStop(budget.snapshot().blocked!)));
    const stop = new AbortController();
    const close = vi.spyOn(s.tasks, "close");
    const waited = s.wait(await s.first(stop.signal), stop.signal, undefined, () => stopping, drain);
    budget.settle({ units: 100 });
    expect(await waited).toEqual(stuck);
    const t1 = s.tasks.get("t1")!;
    expect([t1.kind === "command" && t1.stoppedBy, s.lead.seen.length, close.mock.calls.length]).toEqual(["budget", 2, 0]);
  });

  it("loop: a command that never ends holds a drain until its -p time limit stops it", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const s = await setup([started("c1", "npm run dev"), reports], { stuck: true, limits: true });
    const stop = new AbortController();
    let resolved = false;
    const waited = s.wait(await s.first(stop.signal), stop.signal, undefined, undefined, drain).then((e) => ((resolved = true), e));
    await vi.advanceTimersByTimeAsync(HEADLESS_LIMIT - 1);
    expect([resolved, s.runs[0]!.stopped]).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waited).toEqual(stuck);
    expect([s.runs[0]!.stopped, s.lead.seen.length, vi.getTimerCount()]).toEqual([true, 2, 0]);
  });
});

describe("headless output", () => {
  it("shows escape codes and bidi overrides in an answer as text, keeping line breaks and tabs", () => {
    expect(prose("a\u001b]52;c;eA==\u0007\nb\tc\u202e")).toBe("a\\u001b]52;c;eA==\\u0007\nb\tc\\u202e");
  });

  it("escapes what JSON leaves raw, and the line still parses to the same value", () => {
    const data = { text: "x\u009b8m\u202e\u007f\n" };
    const line = jsonLine("message", data);
    expect(line).not.toMatch(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
    expect(JSON.parse(line)).toEqual({ event: "message", data });
  });
});

describe("headlessAnswer", () => {
  const piped = { raw: false, tty: false };

  it("leaves ordinary text exactly as written: Windows line endings, tabs and plain direction marks", () => {
    const text = "line one\r\nline two\tתודה\u200f عربي\u061c ok\u200e\n";
    expect(headlessAnswer(text, piped)).toEqual({ out: text });
  });

  it("escapes control codes, a lone carriage return and text-order overrides, and says so when piped", () => {
    expect(headlessAnswer("a\u001b[8mb\rc\u202ed\u2066e", piped)).toEqual({
      out: "a\\u001b[8mb␍c\\u202ed\\u2066e",
      note: "note: 4 control characters in the answer were printed as escapes; --raw prints the answer exactly",
    });
  });

  it("gives no note on a terminal, where the escapes are in plain sight", () => {
    expect(headlessAnswer("a\u001bb", { raw: false, tty: true })).toEqual({ out: "a\\u001bb" });
  });

  it("prints the answer exactly with --raw", () => {
    expect(headlessAnswer("a\u001b]52;c;eA==\u0007", { raw: true, tty: false })).toEqual({ out: "a\u001b]52;c;eA==\u0007" });
  });
});

describe("statusSegments", () => {
  it("shows every segment when none are given", () => {
    expect(statusSegments(undefined)).toEqual(SEGMENTS);
  });

  it("keeps the first of repeated segments", () => {
    expect(statusSegments("cost, lead,cost,lead")).toEqual(["cost", "lead"]);
  });

  // Release 11 plan, step 18: search's progress, after memory's marker.
  it("takes the index part", () => {
    expect(statusSegments("memory,index")).toEqual(["memory", "index"]);
  });

  // Release 12a plan, step 22: the request limit's part, after the cost (W43).
  it("takes the requests part", () => {
    expect(statusSegments("cost,requests")).toEqual(["cost", "requests"]);
  });

  it("names --status when a segment is unknown", () => {
    expect(() => statusSegments("lead,nope")).toThrow(
      "--status must be one of: lead, context, tokens, cost, requests, mode, errors, memory, index, project, time, tasks, loop, tools " +
        '(got "nope")',
    );
  });
});

describe("screenMode", () => {
  it("starts in full screen unless --classic is given or TACHI_CLASSIC is set to anything but empty or 0", () => {
    expect(screenMode(undefined, {}, true)).toBe("full");
    expect(screenMode(true, {}, true)).toBe("classic");
    expect(screenMode(undefined, { TACHI_CLASSIC: "1" }, true)).toBe("classic");
    expect(screenMode(undefined, { TACHI_CLASSIC: "yes" }, true)).toBe("classic");
    expect(screenMode(undefined, { TACHI_CLASSIC: "0" }, true)).toBe("full");
    expect(screenMode(undefined, { TACHI_CLASSIC: "" }, true)).toBe("full");
    expect(screenMode(true, { TACHI_CLASSIC: "0" }, true)).toBe("classic");
  });

  it("is classic when the output is not a terminal, or in CI, where Ink draws no live frames", () => {
    expect(screenMode(undefined, {}, false)).toBe("classic");
    for (const env of [{ CI: "true" }, { CI: "1" }, { CI: "" }, { CONTINUOUS_INTEGRATION: "yes" }]) expect(screenMode(undefined, env, true)).toBe("classic");
    for (const env of [{ CI: "0" }, { CI: "false" }, { CONTINUOUS_INTEGRATION: "false" }]) expect(screenMode(undefined, env, true)).toBe("full");
  });

  // Release 6 design, "Which wins": --classic, then TACHI_CLASSIC, then the settings file's "screen". Neither the flag nor
  // the variable can ask for full screen, so the file's "full" holds only where neither asks for classic.
  it("takes the settings file's screen after --classic and TACHI_CLASSIC", () => {
    expect(screenMode(undefined, {}, true, "classic")).toBe("classic");
    expect(screenMode(undefined, {}, true, "full")).toBe("full");
    expect(screenMode(true, {}, true, "full")).toBe("classic");
    expect(screenMode(undefined, { TACHI_CLASSIC: "1" }, true, "full")).toBe("classic");
    expect(screenMode(undefined, { TACHI_CLASSIC: "0" }, true, "classic")).toBe("classic"); // 0 is unset, so the file's applies
    expect(screenMode(undefined, {}, false, "full")).toBe("classic");
  });
});

describe("fullPossible", () => {
  // Found at the final review: /screen asks it, whatever --classic or TACHI_CLASSIC chose at the start.
  it("is false where the output is not a terminal, or in CI, as screenMode reads them, and true otherwise", () => {
    expect(fullPossible({}, true)).toBe(true);
    expect(fullPossible({ TACHI_CLASSIC: "1" }, true)).toBe(true);
    expect(fullPossible({}, false)).toBe(false);
    expect(fullPossible({ CI: "true" }, true)).toBe(false);
    expect(fullPossible({ CI: "0" }, true)).toBe(true);
  });
});

// Release 8b plan, choices 1 and 2: the launch's line when a hook run by a shell is in force and Git Bash is not found.
// The lookup is a stand-in: Git for Windows' install folder cannot be hidden from a launch on a PC that has it.
describe("gitBashLine", () => {
  const LINE = "Git Bash was not found, so hooks run by a shell use Windows PowerShell; set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe to change that.";
  const hook = (more: Partial<Hook> = {}): Hook => ({ event: "Stop", matcher: { all: true }, command: "check.sh", async: false, where: '"Stop"', ...more });
  const none = () => null;
  it("names Git Bash's absence on Windows when a hook run by a shell is in force", () => {
    expect(gitBashLine({ hooks: [hook({ args: ["x"] }), hook()] }, "win32", none)).toBe(LINE);
    expect(gitBashLine({ hooks: [hook({ shell: "bash" })] }, "win32", none)).toBe(LINE); // it asked for bash, and gets PowerShell
  });

  it("says nothing with Git Bash found, elsewhere than Windows, with hooks off, or for hooks that need no shell or ask for PowerShell", () => {
    expect(gitBashLine({ hooks: [hook()] }, "win32", () => "C:\\Git\\bin\\bash.exe")).toBeUndefined();
    expect(gitBashLine({ hooks: [hook()] }, "linux", none)).toBeUndefined();
    expect(gitBashLine({ hooks: [hook()], disableAllHooks: true }, "win32", none)).toBeUndefined();
    expect(gitBashLine({ hooks: [hook({ args: ["x"] }), hook({ shell: "powershell" })] }, "win32", none)).toBeUndefined();
    expect(gitBashLine({}, "win32", none)).toBeUndefined();
    // Release 8c plan, Task 8: an mcp_tool hook calls a server, with no shell.
    expect(gitBashLine({ hooks: [hook({ command: "", mcp: { server: "s", tool: "t", input: {} } })] }, "win32", none)).toBeUndefined();
  });
});

// System prompt plan, Task 1 (decision 3): git as found where the model's commands run, from the files alone.
// Release 9 plan, step 12: the window's store of the lead's file copies and the place its prompts are marked with, over
// the launch's workspace; none in -p (Q7 (a)) or with fileCheckpointingEnabled false (step 2), no entry being on.
describe("checkpointsOf", () => {
  const root = path.resolve("/made/up/project");
  const a = path.join(root, "a.txt");
  const made = fakeWorkspace(root, { [a]: "old" });
  const of = (interactive: boolean, enabled: boolean | undefined, sandbox: Sandbox) =>
    checkpointsOf({ interactive, enabled, sandbox, launch: "L1", workspace: made.workspace });

  it("gives the window a store in each sandbox mode, in the launch's place, taking copies through its workspace", async () => {
    const stores = [of(true, undefined, "off"), of(true, true, "live"), of(true, undefined, "copy")];
    expect(stores.map((s) => s?.place)).toEqual(["off", "live", "copy L1"]);
    await stores[1]!.before(tempDir("tachi-copies-"), 1, a);
    expect(made.calls.filter((c) => c.startsWith("copyOut"))).toEqual([expect.stringMatching(/^copyOut \S+a\.txt /)]);
  });

  it("gives none to -p, nor with fileCheckpointingEnabled false", () => {
    expect([of(false, undefined, "off"), of(false, true, "copy"), of(true, false, "off"), of(true, false, "copy")]).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe("setupOf", () => {
  let top: string;
  beforeAll(() => {
    top = fileTempDir("tachi-setup-");
  });
  const folder = (...names: string[]) => {
    const d = path.join(top, ...names);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const repo = (d: string) => {
    mkdirSync(path.join(d, ".git"), { recursive: true });
    writeFileSync(path.join(d, ".git", "HEAD"), "ref: refs/heads/main\n");
    return d;
  };

  it("finds no repository in a plain folder, in each mode", () => {
    const d = folder("plain");
    expect(setupOf(d, "off", "on")).toEqual({ sandbox: "off", git: "none" });
    expect(setupOf(d, "live", "off")).toEqual({ sandbox: "live", network: "off", git: "none" });
    expect(setupOf(d, "live", "sites")).toEqual({ sandbox: "live", network: "sites", git: "none" }); // 8c-2b, Step 10
    expect(setupOf(d, "copy", "on")).toEqual({ sandbox: "copy", network: "on", git: "copy" });
  });

  it("finds the project's own repository with no sandbox and in live link", () => {
    const d = repo(folder("own"));
    expect(setupOf(d, "off", "off")).toEqual({ sandbox: "off", git: "repo" });
    expect(setupOf(d, "live", "on")).toEqual({ sandbox: "live", network: "on", git: "repo" });
  });

  // Only the project folder is mounted at /work, so a repository above it is not in the box.
  it("finds a repository above the project with no sandbox, but not in live link", () => {
    const d = folder("above", "sub");
    repo(path.join(top, "above"));
    expect(setupOf(d, "off", "off").git).toBe("repo");
    expect(setupOf(d, "live", "off").git).toBe("none");
  });

  it("says live link's git does not work when the project's .git names a git folder outside it", () => {
    const outside = repo(folder("elsewhere"));
    const d = folder("worktree");
    writeFileSync(path.join(d, ".git"), `gitdir: ${path.join(outside, ".git")}\n`);
    expect(setupOf(d, "live", "off").git).toBe("outside");
    expect(setupOf(d, "off", "off").git).toBe("repo");
  });

  // System prompt plan, Task 1's code review: only a git folder outside the project gives "outside".
  it("finds live link's git when the project's .git names a git folder inside it", () => {
    const d = folder("inside");
    mkdirSync(path.join(d, ".realgit"), { recursive: true });
    writeFileSync(path.join(d, ".realgit", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(d, ".git"), "gitdir: .realgit\n");
    expect(setupOf(d, "live", "off").git).toBe("repo");
  });

  // PR #23's review: a `.git` file git refuses ("invalid gitfile format") is no repository in live link, as it is
  // with no sandbox.
  it("finds no repository when the project's .git is a file git would refuse", () => {
    const d = folder("malformed");
    writeFileSync(path.join(d, ".git"), "not a gitfile\n");
    expect(setupOf(d, "live", "off").git).toBe("none");
    expect(setupOf(d, "off", "off").git).toBe("none");
  });

  // PR #23's review: a `.git` link leading nowhere is not the project's own repository, and live link does not take
  // the one above it instead.
  it("finds no repository in live link when the project's .git is a link leading nowhere", () => {
    repo(folder("dangling"));
    const d = folder("dangling", "project");
    symlinkSync(path.join(top, "dangling", "missing"), path.join(d, ".git"), "junction");
    expect(setupOf(d, "live", "off").git).toBe("none");
  });

  it("always gives copy mode's own repository", () => {
    expect(setupOf(repo(folder("copied")), "copy", "off").git).toBe("copy");
  });
});

describe("scrollSpeed", () => {
  it("is 3 rows a notch unless given", () => {
    expect(scrollSpeed(undefined, {})).toBe(3);
  });

  it("takes digits with an optional decimal point, above 0 and up to 20", () => {
    expect(scrollSpeed("0.5", {})).toBe(0.5);
    expect(scrollSpeed(".5", {})).toBe(0.5);
    expect(scrollSpeed("20", {})).toBe(20);
    expect(scrollSpeed(undefined, { TACHI_SCROLL_SPEED: "1.5" })).toBe(1.5);
  });

  it("refuses anything else, naming where it came from", () => {
    for (const bad of ["0", "21", "-1", "1e1", "abc", " 3", "", "3.", "20.5"]) {
      expect(() => scrollSpeed(bad, {})).toThrow(`--scroll-speed must be a number above 0, up to 20 (got "${bad}")`);
      if (bad === "") continue; // an empty variable is unset (below)
      expect(() => scrollSpeed(undefined, { TACHI_SCROLL_SPEED: bad })).toThrow(`TACHI_SCROLL_SPEED must be a number above 0, up to 20 (got "${bad}")`);
    }
  });

  it("takes the option over the variable, and an empty variable as unset", () => {
    expect(scrollSpeed("2", { TACHI_SCROLL_SPEED: "abc" })).toBe(2);
    expect(scrollSpeed(undefined, { TACHI_SCROLL_SPEED: "" })).toBe(3);
  });
});

describe("exitSignals", () => {
  it("ends on Ctrl+Break on Windows and on SIGQUIT elsewhere, besides SIGTERM and SIGHUP", () => {
    expect(exitSignals("win32")).toEqual(["SIGTERM", "SIGHUP", "SIGBREAK"]);
    expect(exitSignals("linux")).toEqual(["SIGTERM", "SIGHUP", "SIGQUIT"]);
    expect(exitSignals("darwin")).toEqual(["SIGTERM", "SIGHUP", "SIGQUIT"]);
  });
});

// Final review: Ctrl-C in the terminal while the editor ran ended the whole session. As Git's launch_editor does, Ctrl-C
// and Ctrl-\ are ignored while a program has the terminal; every other signal still ends Tachikoma (choice 31).
// Release 13a, the review of part 2a's piece 14: Windows ends a round with its loop's process, before it has stopped its commands.
describe("a timer loop's process ending by a signal", () => {
  const made = () => {
    const codes: number[] = [];
    return { codes, ending: endAfterRound((code) => void codes.push(code)) };
  };

  it("exits at once with no round running, before the first and after one", () => {
    const { codes, ending } = made();
    ending.end(143);
    ending.began();
    ending.ended();
    ending.end(130);
    expect([codes, ending.waiting]).toEqual([[143, 130], false]);
  });

  it("waits for the running round, then exits with the code it was given", () => {
    const { codes, ending } = made();
    ending.began();
    expect(ending.waiting).toBe(false);
    ending.end(129);
    expect([codes, ending.waiting]).toEqual([[], true]);
    ending.ended();
    expect(codes).toEqual([129]);
  });

  it("ends the wait at once when asked again, still with the first code", () => {
    const { codes, ending } = made();
    ending.began();
    ending.end(143);
    ending.end(130);
    expect(codes).toEqual([143]);
  });
});

describe("exitOn", () => {
  it("exits on each signal with 128 and its number, but on SIGINT and SIGQUIT only while no program runs", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
    onTestFinished(() => exit.mockRestore());
    for (const sig of ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
      exitOn(sig, () => false)();
      expect(exit).toHaveBeenLastCalledWith(128 + constants.signals[sig]);
    }
    exit.mockClear();
    exitOn("SIGINT", () => true)();
    exitOn("SIGQUIT", () => true)();
    expect(exit).not.toHaveBeenCalled();
    for (const sig of ["SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
      exitOn(sig, () => true)();
      expect(exit).toHaveBeenLastCalledWith(128 + constants.signals[sig]);
    }
  });

  // Release 8c plan, Task 9's spec review: a signal stops the MCP servers before the exit, which comes however the stop
  // ends; one ignored while a program has the terminal stops nothing.
  it("exits once `before` has settled, ended or failed, and runs none for a signal it ignores", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
    onTestFinished(() => exit.mockRestore());
    let end!: () => void;
    exitOn("SIGTERM", () => false, () => new Promise<void>((resolve) => (end = resolve)))();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exit).not.toHaveBeenCalled();
    end();
    await vi.waitFor(() => expect(exit).toHaveBeenLastCalledWith(128 + constants.signals.SIGTERM));
    exitOn("SIGHUP", () => false, () => Promise.reject(new Error("made-up failure")))();
    await vi.waitFor(() => expect(exit).toHaveBeenLastCalledWith(128 + constants.signals.SIGHUP));
    exit.mockClear();
    const before = vi.fn(async () => {});
    exitOn("SIGINT", () => true, before)();
    expect(before).not.toHaveBeenCalled();
  });
});

// Choice 3's wait bounds a signal's stop of the MCP servers, so a hung one cannot hold the exit (Task 9's spec review).
describe("stopSoon", () => {
  it("ends when the servers have stopped, or after choice 3's wait for one that never does", async () => {
    let stopped = false;
    await stopSoon({ stopAll: async () => void (stopped = true) });
    expect(stopped).toBe(true);
    const at = performance.now();
    await stopSoon({ stopAll: () => new Promise<void>(() => {}) });
    // Less 1 ms: the timer runs on the event loop's whole-millisecond clock, which can round its start down.
    expect(performance.now() - at).toBeGreaterThanOrEqual(KILL_MS - 1);
  });
});

// Release 8c plan, Task 9's review: a -p run prints only the reply its turn added, so a resumed one stopped before it sent
// anything does not print the saved session's last answer.
describe("turnAnswer", () => {
  const user = (text: string): Message => ({ role: "user", parts: [{ type: "text", text }] });
  const model = (...texts: string[]): Message => ({ role: "assistant", parts: texts.map((text) => ({ type: "text" as const, text })) });
  it("gives the reply the turn added, its text parts joined by line breaks, and none when the turn added none", () => {
    const saved = [user("hi"), model("the saved answer")];
    expect(turnAnswer(saved.at(-1), saved)).toBeUndefined();
    expect(turnAnswer(saved.at(-1), [...saved, user("again")])).toBeUndefined();
    expect(turnAnswer(saved.at(-1), [...saved, user("again"), model("a", "b")])).toBe("a\nb");
    expect(turnAnswer(undefined, [user("hi"), model("new")])).toBe("new");
  });
});

// Release 10 plan, step 18 (Q3 (a)): -p reads its first word only, from the text trimmed as the window trims a line,
// against the skills the user may type, found as the window finds them; `find` stands in for the registry's.
describe("typedInPrint", () => {
  const alpha = { name: "alpha" } as Skill;
  const find = (spelling: string) => (spelling.toLowerCase() === "alpha" ? alpha : undefined);
  it("gives the skill the first word types, the rest of the text its arguments, and the trimmed text its line", () => {
    expect(typedInPrint("/alpha  the plan\nand more ", find)).toEqual({
      skill: alpha, args: "the plan\nand more", line: "/alpha  the plan\nand more",
    });
    expect(typedInPrint("/Alpha", find)).toEqual({ skill: alpha, args: "", line: "/Alpha" });
    expect(typedInPrint("  \n/alpha now ", find)).toEqual({ skill: alpha, args: "now", line: "/alpha now" });
  });
  it("gives /new-skill in any letter case, whatever is around it", () => {
    for (const text of ["/new-skill", "/New-Skill a skill for deploys", "  /new-skill"]) {
      expect(typedInPrint(text, find)).toBe("new-skill");
    }
  });
  it("gives nothing for any other text, a /word that names no skill included", () => {
    for (const text of ["hello /alpha", "/beta now", "/tmp is full", "alpha", "/new-skills"]) {
      expect(typedInPrint(text, find)).toBeUndefined();
    }
  });
});

describe("endOnEpipe", () => {
  it("ends quietly when the reader of its output stops early", async () => {
    // A real pipe: a single large write fails with EPIPE once the reader has gone.
    const script = `import { endOnEpipe } from "./src/clilib.ts"; process.stdout.on("error", endOnEpipe); process.stdout.write("x\\n".repeat(1e6));`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.once("data", () => child.stdout.destroy());
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(stderr).toBe("");
    expect(code).toBe(0);
  });
});

// Release 6 design, "Which wins": a flag, then a TACHI_ variable, then the settings file, then the default.
describe("resolve", () => {
  it("takes the lead from --lead, then TACHI_LEAD, then the file, an empty variable being unset", () => {
    expect(leadOf({ lead: "a:1" }, { TACHI_LEAD: "a:2" }, { lead: "a:3" })).toBe("a:1");
    expect(leadOf({}, { TACHI_LEAD: "a:2" }, { lead: "a:3" })).toBe("a:2");
    expect(leadOf({}, { TACHI_LEAD: "" }, { lead: "a:3" })).toBe("a:3");
    expect(leadOf({}, {}, {})).toBeUndefined();
  });

  it("takes the worker from --worker, then TACHI_WORKER, then the file", () => {
    expect(resolve({ worker: "w:1" }, { TACHI_WORKER: "w:2" }, { worker: "w:3" }).worker).toBe("w:1");
    expect(resolve({}, { TACHI_WORKER: "w:2" }, { worker: "w:3" }).worker).toBe("w:2");
    expect(resolve({}, { TACHI_WORKER: "" }, { worker: "w:3" }).worker).toBe("w:3");
    expect(resolve({}, {}, {}).worker).toBeUndefined();
  });

  // Release 12c plan, step 2 (Q5 answer 1): --workers, comma-separated, wins over the file; no TACHI_WORKERS variable.
  it("takes the workers from --workers, then the file, then none", () => {
    const file = { workers: ["claude-code-api"] };
    expect(resolve({ workers: "claude-code, claude-code:opus,claude-code" }, {}, file).workers).toEqual([
      "claude-code",
      "claude-code:opus",
    ]);
    expect(resolve({}, {}, file).workers).toEqual(["claude-code-api"]);
    expect(resolve({}, { TACHI_WORKERS: "claude-code" }, {}).workers).toEqual([]);
    expect(resolve({}, {}, {}).workers).toEqual([]);
  });

  it("refuses a --workers entry that is not a Claude Code worker (W113)", () => {
    const use = "use claude-code, claude-code:<model>, claude-code-api or claude-code-api:<model>";
    expect(() => resolve({ workers: "claude-code,codex" }, {}, {})).toThrow(`--workers: "codex" is not a Claude Code worker; ${use}`);
    expect(() => resolve({ workers: "claude-code:" }, {}, {})).toThrow(`--workers: "claude-code:" is not a Claude Code worker; ${use}`);
  });

  it("takes mode, effort and fallback from the flag, then the file, then the default", () => {
    expect(resolve({ mode: "project" }, {}, { mode: "never" }).mode).toBe("project");
    expect(resolve({}, {}, { mode: "never" }).mode).toBe("never");
    expect(resolve({}, {}, {}).mode).toBe("ask");
    expect(resolve({ effort: "low" }, {}, { effort: "max" }).effort).toBe("low");
    expect(resolve({}, {}, { effort: "max" }).effort).toBe("max");
    expect(resolve({}, {}, {}).effort).toBeUndefined();
    expect(resolve({ fallback: "f:1" }, {}, { fallback: "f:2" }).fallback).toBe("f:1");
    expect(resolve({ fallback: "" }, {}, { fallback: "f:2" }).fallback).toBe(""); // an empty --fallback turns the file's off
    expect(resolve({}, {}, { fallback: "f:2" }).fallback).toBe("f:2");
    expect(resolve({}, {}, {}).fallback).toBeUndefined();
  });

  // Release 7 design, "Launching" and "The modes": the sandbox and its network are off unless asked for, and the judge is
  // unset, the lead's model then judging (release 7 plan, Task 7). An empty --judge still wins, as --worker's does.
  it("takes the sandbox, the network and the judge from the flag, then the file, then the default", () => {
    expect(resolve({ sandbox: "live" }, {}, { sandbox: "copy" }).sandbox).toBe("live");
    expect(resolve({}, {}, { sandbox: "copy" }).sandbox).toBe("copy");
    expect(resolve({}, {}, {}).sandbox).toBe("off");
    expect(resolve({ network: "off" }, {}, { network: "on" }).network).toBe("off");
    expect(resolve({}, {}, { network: "on" }).network).toBe("on");
    expect(resolve({}, {}, {}).network).toBe("off");
    expect(resolve({ judge: "j:1" }, {}, { judge: "j:2" }).judge).toBe("j:1");
    expect(resolve({ judge: "" }, {}, { judge: "j:2" }).judge).toBe("");
    expect(resolve({}, {}, { judge: "j:2" }).judge).toBe("j:2");
    expect(resolve({}, {}, {}).judge).toBeUndefined();
  });

  // 8c-2b plan, Step 11 (decision 15; the design's choice 2): `sites` is offered now, the flag winning over the file as
  // for off and on. The list is its own entry, which the network's value never changes, so switching between on and
  // sites keeps it.
  it("the flag wins over the settings file, and switching between on and sites keeps the list", () => {
    const file = { network: "on" as const, allowedSites: [{ name: "github.com", port: 443 }] };
    expect(resolve({ network: "sites" }, {}, file).network).toBe("sites");
    expect(resolve({}, {}, { ...file, network: "sites" }).network).toBe("sites");
    expect(resolve({ network: "on" }, {}, { ...file, network: "sites" }).network).toBe("on");
    expect(file.allowedSites).toEqual([{ name: "github.com", port: 443 }]);
  });

  // Release 8d plan, step 15 and question Q13: one answer, off, Tachikoma's own palace or the user's program at a path;
  // --no-memory wins over the file, for this launch.
  it("takes memory as off, Tachikoma's own or the user's program, --no-memory winning over the file", () => {
    const use = path.resolve("/tools/mempalace-mcp");
    expect(resolve({}, {}, {}).memory).toBe("own");
    expect(resolve({}, {}, { memory: true }).memory).toBe("own");
    expect(resolve({}, {}, { memory: false }).memory).toBe("off");
    expect(resolve({}, {}, { memory: { use } }).memory).toEqual({ use });
    for (const memory of [undefined, true, false, { use }]) {
      expect(resolve({ "no-memory": true }, {}, { memory }).memory).toBe("off");
    }
  });

  // Release 11 plan, step 16: search is on unless the file says false.
  it("takes search from the file, on when absent", () => {
    expect(resolve({}, {}, {}).search).toBe(true);
    expect(resolve({}, {}, { search: true }).search).toBe(true);
    expect(resolve({}, {}, { search: false }).search).toBe(false);
  });

  it("takes auto mode from the flag or the file", () => {
    expect(resolve({ mode: "auto" }, {}, { mode: "ask" }).mode).toBe("auto");
    expect(resolve({}, {}, { mode: "auto" }).mode).toBe("auto");
  });

  it("takes max tasks and the status parts from the flag, then the file, then the default", () => {
    expect(resolve({ "max-tasks": "4" }, {}, { maxTasks: 6 }).maxTasks).toBe(4);
    expect(resolve({}, {}, { maxTasks: 6 }).maxTasks).toBe(6);
    expect(resolve({}, {}, {}).maxTasks).toBe(8);
    expect(resolve({ status: "cost" }, {}, { status: ["lead"] }).segments).toEqual(["cost"]);
    expect(resolve({}, {}, { status: ["lead"] }).segments).toEqual(["lead"]);
    expect(resolve({}, {}, {}).segments).toEqual(SEGMENTS);
  });

  it("takes the scroll speed from --scroll-speed, then TACHI_SCROLL_SPEED, then the file, then 3", () => {
    expect(resolve({ "scroll-speed": "2" }, { TACHI_SCROLL_SPEED: "4" }, { scrollSpeed: 5 }).speed).toBe(2);
    expect(resolve({}, { TACHI_SCROLL_SPEED: "4" }, { scrollSpeed: 5 }).speed).toBe(4);
    expect(resolve({}, { TACHI_SCROLL_SPEED: "" }, { scrollSpeed: 5 }).speed).toBe(5);
    expect(resolve({}, {}, {}).speed).toBe(3);
  });

  // Release 5's rule: -p has no screen to scroll, so it ignores TACHI_SCROLL_SPEED, and so the file's scrollSpeed too.
  it("with -p, ignores TACHI_SCROLL_SPEED and the file's scrollSpeed, but not --scroll-speed", () => {
    expect(resolve({ print: "hi" }, { TACHI_SCROLL_SPEED: "abc" }, { scrollSpeed: 5 }).speed).toBe(3);
    expect(resolve({ print: "hi", "scroll-speed": "2" }, {}, { scrollSpeed: 5 }).speed).toBe(2);
  });

  it("still checks a flag given over the file, in the flag's words", () => {
    expect(() => resolve({ mode: "x" }, {}, { mode: "ask" })).toThrow('--mode must be one of: ask, project, auto, never (got "x")');
    // `never` is offered and read, as copy mode is built (release 7 plan, Task 21); the launch says it needs copy mode.
    expect(resolve({ mode: "never" }, {}, {}).mode).toBe("never");
    expect(() => resolve({ sandbox: "x" }, {}, { sandbox: "off" })).toThrow('--sandbox must be one of: off, live, copy (got "x")');
    expect(() => resolve({ network: "x" }, {}, { network: "off" })).toThrow(
      '--network must be one of: off, on, sites (got "x")',
    );
    expect(() => resolve({ effort: "x" }, {}, {})).toThrow('--effort must be one of: low, medium, high, xhigh, max (got "x")');
    expect(() => resolve({ "max-tasks": "1e1" }, {}, { maxTasks: 2 })).toThrow('--max-tasks must be a whole number from 1 (got "1e1")');
    expect(() => resolve({ status: "nope" }, {}, { status: ["lead"] })).toThrow(
      "--status must be one of: lead, context, tokens, cost, requests, mode, errors, memory, index, project, time, tasks, loop, tools " +
        '(got "nope")',
    );
    expect(() => resolve({ "scroll-speed": "21" }, {}, { scrollSpeed: 2 })).toThrow('--scroll-speed must be a number above 0, up to 20 (got "21")');
  });

  // Release 12a plan, step 8: the three limits, each unset unless its flag is given, in the controller's units
  // (milliseconds, a count, units of UNITS_PER_DOLLAR); there is no settings entry for them (the plan's A11).
  it("takes the limits from --max-time, --max-requests and --max-cost, each unset unless given", () => {
    expect(resolve({}, {}, {}).limits).toEqual({});
    expect(resolve({ "max-time": "1h30m" }, {}, {}).limits).toEqual({ time: 5_400_000 });
    expect(resolve({ "max-requests": "50" }, {}, {}).limits).toEqual({ requests: 50 });
    expect(resolve({ "max-cost": "0.50" }, {}, {}).limits).toEqual({ cost: UNITS_PER_DOLLAR / 2 });
    expect(resolve({ "max-time": "90s", "max-requests": "1", "max-cost": "2" }, {}, {}).limits).toEqual({
      time: 90_000,
      requests: 1,
      cost: 2 * UNITS_PER_DOLLAR,
    });
  });

  // W38, a value too large to hold exactly getting the same line as any other bad one.
  it("refuses a bad --max-time, --max-requests or --max-cost in the flag's words, a too-large one too", () => {
    for (const bad of ["90", "1.5h", "0", "", "9".repeat(20) + "h"]) {
      expect(() => resolve({ "max-time": bad }, {}, {})).toThrow(`--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "${bad}")`);
    }
    for (const bad of ["0", "1e1", "1.5", "9007199254740992", "9".repeat(30)]) {
      expect(() => resolve({ "max-requests": bad }, {}, {})).toThrow(`--max-requests must be a whole number from 1 (got "${bad}")`);
    }
    for (const bad of ["0", "-1", "1e1", "$2", "9".repeat(30)]) {
      expect(() => resolve({ "max-cost": bad }, {}, {})).toThrow(
        `--max-cost must be a number of US dollars above 0, such as 2 or 0.50 (got "${bad}")`,
      );
    }
  });

  // How the time limit counts: the flag, else the settings entry, else working time (answers.md item 3).
  it("takes how time counts from --time-counts, then the file's timeLimitCounts, then working", () => {
    expect(resolve({}, {}, {}).timeCounts).toBe("working");
    expect(resolve({}, {}, { timeLimitCounts: "wall" }).timeCounts).toBe("wall");
    expect(resolve({ "time-counts": "wall" }, {}, {}).timeCounts).toBe("wall");
    expect(resolve({ "time-counts": "working" }, {}, { timeLimitCounts: "wall" }).timeCounts).toBe("working");
    expect(resolve({ "time-counts": "wall" }, {}, { timeLimitCounts: "working" }).timeCounts).toBe("wall");
    expect(() => resolve({ "time-counts": "x" }, {}, { timeLimitCounts: "wall" })).toThrow('--time-counts must be one of: working, wall (got "x")');
  });
});

// Release 13a plan, step 13: what a -p loop runs with when neither a flag nor the file says.
describe("loop defaults", () => {
  const until = { print: "fix it", until: "npm test" };
  const every = { print: "look", every: "30m" };
  const places = (r: ReturnType<typeof resolve>) => ({ mode: r.mode, sandbox: r.sandbox });

  it("runs in never and copy when nothing is named", () => {
    expect(places(resolve(until, {}, {}))).toEqual({ mode: "never", sandbox: "copy" });
    expect(places(resolve(every, {}, {}))).toEqual({ mode: "never", sandbox: "copy" });
  });

  it("runs in ask when the flag or the file names another sandbox than copy", () => {
    expect(places(resolve({ ...until, sandbox: "live" }, {}, {}))).toEqual({ mode: "ask", sandbox: "live" });
    expect(places(resolve(until, {}, { sandbox: "off" }))).toEqual({ mode: "ask", sandbox: "off" });
    expect(places(resolve({ ...until, sandbox: "off" }, {}, { sandbox: "copy" }))).toEqual({ mode: "ask", sandbox: "off" });
  });

  it("runs in never when the flag or the file names copy", () => {
    expect(places(resolve({ ...until, sandbox: "copy" }, {}, { sandbox: "off" }))).toEqual({ mode: "never", sandbox: "copy" });
    expect(places(resolve(until, {}, { sandbox: "copy" }))).toEqual({ mode: "never", sandbox: "copy" });
  });

  it("keeps a mode the flag or the file names", () => {
    expect(places(resolve({ ...until, mode: "project" }, {}, {}))).toEqual({ mode: "project", sandbox: "copy" });
    expect(places(resolve(until, {}, { mode: "ask" }))).toEqual({ mode: "ask", sandbox: "copy" });
  });

  it("counts a timer loop's time by the clock unless the flag or the file says otherwise", () => {
    expect(resolve(every, {}, {}).timeCounts).toBe("wall");
    expect(resolve({ ...every, "time-counts": "working" }, {}, {}).timeCounts).toBe("working");
    expect(resolve(every, {}, { timeLimitCounts: "working" }).timeCounts).toBe("working");
    expect(resolve(until, {}, {}).timeCounts).toBe("working");
  });

  it("gives the rounds limit and the interval, read as the flags write them", () => {
    const rounds = resolve({ ...until, "max-rounds": "5" }, {}, {});
    expect([rounds.maxRounds, rounds.every]).toEqual([5, undefined]);
    expect(rounds.limits).toEqual({}); // the loop counts its rounds, not the budget
    const timer = resolve(every, {}, {});
    expect([timer.maxRounds, timer.every]).toEqual([undefined, { shortest: 1_800_000 }]);
    expect(timer.limits).toEqual({});
    expect(resolve({ ...every, every: "10m-2h" }, {}, {}).every).toEqual({ shortest: 600_000, longest: 7_200_000 });
    expect(() => resolve({ ...until, "max-rounds": "0" }, {}, {})).toThrow('--max-rounds must be a whole number from 1 (got "0")');
    expect(() => resolve({ ...every, every: "x" }, {}, {})).toThrow(
      '--every must be a time such as 30m or 1h, or a shortest and a longest wait such as 10m-2h (got "x")',
    );
  });

  it("leaves an ordinary -p run and a window launch as they were", () => {
    for (const flags of [{}, { print: "hi" }, { until: "npm test" }, { every: "30m" }]) {
      const got = (settings: Parameters<typeof resolve>[2], more = {}) => {
        const r = resolve({ ...flags, ...more }, {}, settings);
        return [r.mode, r.sandbox, r.timeCounts];
      };
      expect(got({})).toEqual(["ask", "off", "working"]);
      expect(got({}, { sandbox: "live" })).toEqual(["ask", "live", "working"]);
      expect(got({ sandbox: "off" })).toEqual(["ask", "off", "working"]);
      expect(got({ sandbox: "copy" })).toEqual(["ask", "copy", "working"]);
      expect(got({}, { mode: "project" })).toEqual(["project", "off", "working"]);
      expect(got({ mode: "ask" })).toEqual(["ask", "off", "working"]);
      expect(got({ timeLimitCounts: "wall" })).toEqual(["ask", "off", "wall"]);
    }
  });

  it("says the first bad flag in the order it always has", () => {
    expect(() => resolve({ ...until, effort: "x", sandbox: "x" }, {}, {})).toThrow("--effort must be one of");
    expect(() => resolve({ ...until, mode: "x", sandbox: "x" }, {}, {})).toThrow("--mode must be one of");
  });
});

// Release 13a plan, step 17 (its R9): the options a loop's start row saves, made from the ones the launch goes by.
describe("a loop's saved options", () => {
  const until = { print: "fix it", until: "npm test" };
  type File = Parameters<typeof resolve>[2];
  const saved = (flags: Parameters<typeof resolve>[0], env: NodeJS.ProcessEnv, settings: File) =>
    savedOptions(resolve(flags, env, settings), leadOf(flags, env, settings)!, settings);

  it("holds R9's sixteen fields for a launch with everything named, and nothing else of the settings", () => {
    const flags = {
      ...until,
      lead: "openai:a",
      fallback: "openai:b",
      worker: "openai:c",
      judge: "openai:d",
      workers: "claude-code,claude-code-api:opus",
      effort: "high",
      mode: "project",
      sandbox: "live",
      network: "sites",
      "max-tasks": "3",
      "time-counts": "wall",
      "max-rounds": "5",
    };
    // The file names others where a flag wins, and holds what is never saved.
    const file: File = {
      lead: "x:1",
      fallback: "x:2",
      worker: "x:3",
      judge: "x:4",
      workers: ["claude-code:haiku"],
      effort: "low",
      mode: "ask",
      sandbox: "off",
      network: "off",
      maxTasks: 7,
      timeLimitCounts: "working",
      allowedSites: [{ name: "example.com", port: 443 }],
      sandboxLimits: { memory: "4g", cpus: 2, pids: 100 },
      dangerousCommands: { add: ["terraform destroy"], off: ["installing software"] },
      memory: { use: "/opt/mempalace" },
      search: false,
      llamaServer: { address: "http://localhost:8080", command: "start-it --api-key secret" },
      cleanupPeriodDays: 9,
    };
    expect(saved(flags, { TACHI_LEAD: "x:5", TACHI_WORKER: "x:6", OPENAI_API_KEY: "secret" }, file)).toStrictEqual({
      lead: "openai:a",
      fallback: "openai:b",
      worker: "openai:c",
      judge: "openai:d",
      workers: ["claude-code", "claude-code-api:opus"],
      effort: "high",
      mode: "project",
      sandbox: "live",
      network: "sites",
      allowedSites: [{ name: "example.com", port: 443 }],
      sandboxLimits: { memory: "4g", cpus: 2, pids: 100 },
      dangerousCommands: { add: ["terraform destroy"], off: ["installing software"] },
      maxTasks: 3,
      memory: { use: "/opt/mempalace" },
      search: false,
      timeCounts: "wall",
    });
  });

  it("writes null for each option neither a flag, a variable nor the file gives, and a loop's defaults for the rest", () => {
    expect(saved({ ...until, lead: "openai:a" }, {}, {})).toStrictEqual({
      lead: "openai:a",
      fallback: null,
      worker: null,
      judge: null,
      workers: [],
      effort: null,
      mode: "never",
      sandbox: "copy",
      network: "off",
      allowedSites: [],
      sandboxLimits: null,
      dangerousCommands: null,
      maxTasks: 8, // MAX_TASKS
      memory: "own",
      search: true,
      timeCounts: "working",
    });
  });

  it("writes null for a model an empty flag turned off, over a file that names one", () => {
    const file = { lead: "openai:a", fallback: "x:1", worker: "x:2", judge: "x:3" };
    const models = (flags: object) => {
      const { fallback, worker, judge } = saved({ ...until, ...flags }, {}, file);
      return { fallback, worker, judge };
    };
    expect(models({})).toEqual({ fallback: "x:1", worker: "x:2", judge: "x:3" });
    expect(models({ fallback: "" })).toEqual({ fallback: null, worker: "x:2", judge: "x:3" });
    expect(models({ worker: "" })).toEqual({ fallback: "x:1", worker: null, judge: "x:3" });
    expect(models({ judge: "" })).toEqual({ fallback: "x:1", worker: "x:2", judge: null });
  });

  it("writes memory as off with --no-memory, over a file that names a memory program", () => {
    const file = { lead: "openai:a", memory: { use: "/opt/mempalace" } };
    expect(saved({ ...until, "no-memory": true }, {}, file).memory).toBe("off");
  });

  it("writes all three parts of the sandbox's limits, null for each one the settings leave out", () => {
    const limits = (sandboxLimits: File["sandboxLimits"]) => saved(until, {}, { lead: "openai:a", sandboxLimits }).sandboxLimits;
    expect(limits({ memory: "4g" })).toStrictEqual({ memory: "4g", cpus: null, pids: null });
    expect(limits({ cpus: 2 })).toStrictEqual({ memory: null, cpus: 2, pids: null });
    expect(limits({ pids: 100 })).toStrictEqual({ memory: null, cpus: null, pids: 100 });
  });

  // The way back (part 2b, piece 10; its D5), from the start row as its record's line holds it.
  type Launched = Parameters<typeof resolve>[0];
  const started = (flags: Launched, env: NodeJS.ProcessEnv, settings: File): StartRow => {
    const { limits, maxRounds, every } = resolve(flags, env, settings);
    return JSON.parse(JSON.stringify({
      row: "start", id: "a", name: null, prompt: flags.print,
      repeat: every
        ? { every: { shortest: every.shortest, longest: every.longest ?? null }, typed: typedOptions(flags) }
        : { until: flags.until },
      limits: { rounds: maxRounds ?? null, time: limits.time ?? null, requests: limits.requests ?? null, cost: limits.cost ?? null },
      options: saved(flags, env, settings),
    }));
  };
  const FULL: File = {
    lead: "x:1", fallback: "x:2", worker: "x:3", judge: "x:4", workers: ["claude-code:haiku"], effort: "low",
    mode: "project", sandbox: "live", network: "sites", allowedSites: [{ name: "example.com", port: 443 }],
    sandboxLimits: { memory: "4g", cpus: 2, pids: 100 }, dangerousCommands: { add: ["terraform destroy"], off: ["installing software"] },
    maxTasks: 3, memory: { use: "/opt/mempalace" }, search: false, timeLimitCounts: "wall",
  };
  // What the settings file may say by the time the loop is carried on: nothing, no lead among it; and every entry another way.
  const NOW: [string, File][] = [
    ["an empty settings file", {}],
    ["every setting changed, also to looser", {
      lead: "y:1", fallback: "y:2", worker: "y:3", judge: "y:4", workers: ["claude-code-api:opus"], effort: "max",
      mode: "auto", sandbox: "off", network: "on", allowedSites: [{ name: "example.org", port: 8443 }],
      sandboxLimits: { memory: "64g", cpus: 16, pids: 9999 }, dangerousCommands: { add: [], off: ["sending files out"] },
      maxTasks: 20, memory: true, search: true, timeLimitCounts: "working", status: ["lead"], scrollSpeed: 9,
    }],
    ["memory and search switched off", { memory: false, search: false }],
    ["a sandbox and another memory program", { sandbox: "copy", memory: { use: "/opt/other" } }],
  ];
  const every = { print: "look", every: "30m" };
  const LAUNCHES: [string, Launched, File][] = [
    ["an until-done loop with nothing named", until, { lead: "x:1" }],
    ["a timer loop with nothing named", every, { lead: "x:1" }],
    ["an until-done loop, all from the file", { ...until, "max-rounds": "5" }, FULL],
    ["a timer loop, all from the file", { ...every, every: "10m-2h", "max-requests": "9" }, FULL],
    ["one with the sandbox off", { ...until, sandbox: "off" }, { lead: "x:1" }],
    ["one with everything typed", {
      ...until, lead: "openai:a", fallback: "openai:b", worker: "openai:c", judge: "openai:d", workers: "claude-code", effort: "high",
      mode: "ask", sandbox: "copy", network: "off", "max-tasks": "2", "time-counts": "working", "no-memory": true,
      "max-rounds": "5", "max-time": "1h30m", "max-requests": "9", "max-cost": "2.50",
    }, FULL],
  ];
  const cases = LAUNCHES.flatMap(([launch, flags, file]) => NOW.map(([now, settings]) => ({ launch, now, flags, file, settings })));

  it.each(cases)("come back as they were: $launch, then $now", ({ flags, file, settings }) => {
    const start = started(flags, {}, file);
    const back = savedLaunch(start, start.limits, settings);
    // The screen's two are not saved: they are what any -p launch has now.
    const { segments, speed } = resolve({ print: "hi" }, {}, settings);
    expect(back.options).toStrictEqual({ ...resolve(flags, {}, file), segments, speed });
    expect(back.lead).toBe(start.options.lead);
  });

  it.each(cases)("lay every saved safety value over the file: $launch, then $now", ({ flags, file, settings }) => {
    const start = started(flags, {}, file);
    const laid = roundSettings(settings, start.options);
    const { options, lead } = savedLaunch(start, start.limits, settings);
    // Saved again, they are the same row: the sites, the sandbox's limits and the rules come from the settings.
    expect(savedOptions(options, lead, laid)).toStrictEqual(start.options);
    expect(laid).toMatchObject({ mode: options.mode, sandbox: options.sandbox, network: options.network, timeLimitCounts: options.timeCounts });
    for (const entry of ["sandboxLimits", "dangerousCommands"] as const) expect(laid[entry]).toStrictEqual(file[entry]);
    expect(laid.allowedSites).toStrictEqual(file.allowedSites ?? []);
  });

  it("come back with a fallback, worker and judge that an empty flag turned off still off, though the file names them", () => {
    const start = started({ ...until, fallback: "", worker: "", judge: "" }, {}, FULL);
    const { options } = savedLaunch(start, start.limits, NOW[1]![1]);
    expect([options.fallback, options.worker, options.judge]).toEqual([undefined, undefined, undefined]);
  });

  it("come back with the limits now in force, not the start row's, one that is none left out", () => {
    const start = started({ ...until, "max-rounds": "5", "max-time": "1h", "max-cost": "2" }, {}, { lead: "x:1" });
    const now = savedLaunch(start, { rounds: 8, time: null, requests: 20, cost: 300 }, {}).options;
    expect(now.limits).toStrictEqual({ requests: 20, cost: 300 });
    expect(now.maxRounds).toBe(8);
    const none = savedLaunch(start, { rounds: null, time: 60_000, requests: null, cost: null }, {}).options;
    expect(none.limits).toStrictEqual({ time: 60_000 });
    expect(none.maxRounds).toBeUndefined();
  });

  it("come with the flags the launch reads: the prompt and the command, or the prompt and the interval, and no other", () => {
    const flags = (launched: Launched) => {
      const start = started({ ...launched, sandbox: "live", worker: "openai:c" }, {}, FULL);
      return savedLaunch(start, start.limits, {}).flags;
    };
    expect(flags({ ...until, print: "  -r it\n" })).toStrictEqual({ print: "  -r it\n", until: "npm test" });
    expect(flags(every)).toStrictEqual({ print: "look", every: "30m" });
    expect(flags({ ...every, every: "90m-2h" })).toStrictEqual({ print: "look", every: "1h30m-2h" });
  });

  it("are refused as a new loop's are: /new-skill as the first word, and no limit, for both kinds", () => {
    const refusal = (launched: Launched) => {
      const start = started(launched, {}, { lead: "x:1" });
      const { flags, options } = savedLaunch(start, start.limits, {});
      return loopRefusal(flags, options);
    };
    for (const loop of [until, every]) {
      expect(refusal({ ...loop, "max-rounds": "5" })).toBeUndefined();
      expect(refusal({ ...loop, "max-cost": "2" })).toBeUndefined();
      for (const print of ["/new-skill", " /New-Skill for deploys"]) {
        expect(refusal({ ...loop, print, "max-rounds": "5" }), print).toBe(NEW_SKILL_IN_PRINT);
      }
      expect(refusal(loop)).toBe(NEEDS_LIMIT);
    }
  });
});

// Release 13a plan, part 2a, piece 16: the first word is read as typedInPrint reads it.
describe("typesLoop", () => {
  it("is true of a text whose first word is /loop, in any letter case, and of no other", () => {
    for (const text of ["/loop", "/LOOP x", "  \n/Loop\tevery 30m"]) expect(typesLoop(text), text).toBe(true);
    for (const text of ["/looping", "fix /loop", "loop", "/loop:x", "", " "]) expect(typesLoop(text), text).toBe(false);
  });
});

// Release 13a plan, step 17, point 2, with the blank command of answers.md items 59 and 67; --every and /new-skill, part 2a,
// piece 13.
describe("a loop's refusals at the start", () => {
  const LIMIT = "A loop needs a limit: add --max-rounds, --max-time, --max-requests or --max-cost.";
  const PRINT = "--until, --every and --max-rounds work only with -p; in a session, use /loop.";
  const NEW_LOOP =
    "--until and --every start a new loop, so they do not work with -c, -r or --fork-session; tachi loop resume <name> carries a loop on.";
  const ROUNDS = "--max-rounds works only with --until or --every.";
  const BLANK = "--until needs a command";
  const BOTH = "--until and --every cannot be used together.";
  const NEW_SKILL = "/new-skill does not run with -p: there is no one to ask before a skill is saved.";
  const loop = { print: "fix it", until: "npm test", "max-rounds": "5" };
  const timer = { print: "check it", every: "30m", "max-rounds": "5" };
  const refusal = (flags: Parameters<typeof loopRefusal>[0]) => loopRefusal(flags, resolve(flags, {}, {}));

  it("lets a loop with any one of the four limits start", () => {
    const bare = { print: "fix it", until: "npm test" };
    for (const limit of [{ "max-rounds": "5" }, { "max-time": "1h" }, { "max-requests": "9" }, { "max-cost": "2" }]) {
      expect(refusal({ ...bare, ...limit }), JSON.stringify(limit)).toBeUndefined();
      expect(refusal({ print: "check it", every: "10m-2h", ...limit }), JSON.stringify(limit)).toBeUndefined();
    }
  });

  it("says nothing about a launch with no loop flag, with or without -p", () => {
    for (const flags of [{}, { "max-cost": "2" }, { continue: true }, { resume: "" }]) {
      expect(refusal(flags)).toBeUndefined();
      expect(refusal({ ...flags, print: "hi" })).toBeUndefined();
    }
  });

  it("refuses --until, --every or --max-rounds without -p", () => {
    expect(refusal({ until: "npm test", "max-time": "1h" })).toBe(PRINT);
    expect(refusal({ every: "30m", "max-time": "1h" })).toBe(PRINT);
    expect(refusal({ "max-rounds": "5" })).toBe(PRINT); // before "--max-rounds works only with"
  });

  it("refuses --max-rounds without --until or --every", () => {
    expect(refusal({ print: "hi", "max-rounds": "5" })).toBe(ROUNDS);
  });

  it("refuses --until with --every", () => {
    expect(refusal({ ...loop, every: "30m" })).toBe(BOTH);
  });

  it("refuses a loop that would go on with a saved session", () => {
    expect(refusal({ ...loop, continue: true })).toBe(NEW_LOOP);
    expect(refusal({ ...loop, resume: "tests" })).toBe(NEW_LOOP);
    expect(refusal({ ...loop, resume: "" })).toBe(NEW_LOOP); // -r alone
    const forked = { ...loop, resume: "tests", "fork-session": true };
    expect(refusal(forked)).toBe(NEW_LOOP);
    expect(refusal({ ...timer, continue: true })).toBe(NEW_LOOP);
    expect(refusal({ ...timer, resume: "" })).toBe(NEW_LOOP);
  });

  it("refuses a command that is empty or only spaces", () => {
    expect(refusal({ ...loop, until: "" })).toBe(BLANK);
    expect(refusal({ ...loop, until: " \t " })).toBe(BLANK);
  });

  it("refuses a loop with none of the four limits", () => {
    expect(refusal({ print: "fix it", until: "npm test" })).toBe(LIMIT);
    expect(refusal({ print: "check it", every: "30m" })).toBe(LIMIT);
  });

  it("refuses a loop of either kind whose prompt's first word is /new-skill, in any letter case", () => {
    for (const print of ["/new-skill", "/New-Skill a skill for deploys", "  \n/NEW-SKILL x"]) {
      expect(refusal({ ...loop, print }), print).toBe(NEW_SKILL);
      expect(refusal({ ...timer, print }), print).toBe(NEW_SKILL);
      expect(refusal({ print }), print).toBeUndefined(); // an ordinary run's is refused later
    }
    for (const print of ["/new-skills", "do /new-skill", "/alpha"]) {
      expect(refusal({ ...loop, print }), print).toBeUndefined();
      expect(refusal({ ...timer, print }), print).toBeUndefined();
    }
  });

  it("says the earlier of two: without -p, --max-rounds alone, both loops, a saved session, no command, no limit, /new-skill", () => {
    expect(refusal({ "max-rounds": "5", continue: true })).toBe(PRINT);
    expect(refusal({ until: "npm test", "max-rounds": "5", continue: true })).toBe(PRINT);
    expect(refusal({ print: "hi", "max-rounds": "5", continue: true })).toBe(ROUNDS);
    expect(refusal({ ...loop, until: "", resume: "tests" })).toBe(NEW_LOOP);
    expect(refusal({ print: "fix it", until: "" })).toBe(BLANK);
    expect(refusal({ until: "npm test", every: "30m" })).toBe(PRINT);
    expect(refusal({ ...loop, every: "30m", continue: true })).toBe(BOTH);
    expect(refusal({ ...loop, until: "", every: "30m" })).toBe(BOTH);
    expect(refusal({ print: "check it", every: "30m", resume: "tests" })).toBe(NEW_LOOP);
    expect(refusal({ print: "/new-skill", until: "", "max-rounds": "5" })).toBe(BLANK);
    expect(refusal({ print: "/new-skill", until: "npm test" })).toBe(LIMIT);
    expect(refusal({ print: "/new-skill", every: "30m" })).toBe(LIMIT);
  });
});

// Release 13a plan, step 17, point 4 (its R7, rule 2): what a cost limit alone never ends.
describe("a loop's cost limit alone", () => {
  const PAID = ["openai:a", "openai:b", "openai:c", "openai:d"];
  const line = (model: string) =>
    `--max-cost alone is no limit for a loop: ${model} runs on this computer and costs nothing, so the cost limit never runs out. Add a time, request or rounds limit.`;

  it("names a local lead, fallback, worker or judge", () => {
    for (const i of PAID.keys()) {
      expect(costAloneRefusal({ cost: 5 }, undefined, PAID.with(i, "ollama:x")), `${i}`).toBe(line("ollama:x"));
    }
  });

  it("names the first local model of several, passing over a model not chosen", () => {
    expect(costAloneRefusal({ cost: 5 }, undefined, ["openai:a", undefined, "llamacpp", "ollama:x"])).toBe(line("llamacpp"));
  });

  it("says nothing with a time, request or rounds limit beside it", () => {
    expect(costAloneRefusal({ cost: 5, time: 1000 }, undefined, ["ollama:x"])).toBeUndefined();
    expect(costAloneRefusal({ cost: 5, requests: 9 }, undefined, ["ollama:x"])).toBeUndefined();
    expect(costAloneRefusal({ cost: 5 }, 3, ["ollama:x"])).toBeUndefined();
  });

  // A timer loop's round is told only that its loop has a rounds limit, or has none.
  it("takes a rounds limit as there or absent: there it says nothing, absent it refuses a local model", () => {
    expect(costAloneRefusal({ cost: 5 }, true, ["ollama:x"])).toBeUndefined();
    expect(costAloneRefusal({ cost: 5 }, null, ["ollama:x"])).toBe(line("ollama:x"));
    expect(costAloneRefusal({ cost: 5 }, undefined, ["ollama:x"])).toBe(line("ollama:x"));
  });

  it("says nothing with no local model, or with no cost limit", () => {
    expect(costAloneRefusal({ cost: 5 }, undefined, PAID)).toBeUndefined();
    expect(costAloneRefusal({}, undefined, ["ollama:x"])).toBeUndefined();
    expect(costAloneRefusal({}, 3, ["ollama:x"])).toBeUndefined();
  });
});

// Release 13a plan, part 2a, piece 13 (its C1 and C7): what a timer loop's start row keeps of what was typed, and what each
// round is started with. The start row is made as the loop's launch makes it.
const timerStart = (flags: Parameters<typeof resolve>[0], settings: Settings = {}, env: NodeJS.ProcessEnv = {}): StartRow => {
  const given = { print: "check it", every: "30m", "max-rounds": "5", ...flags };
  const file = { lead: "openai:file", ...settings };
  return {
    row: "start", id: "a", name: null, prompt: given.print,
    repeat: { every: { shortest: 1_800_000, longest: null }, typed: typedOptions(given) },
    limits: { rounds: 5, time: null, requests: null, cost: null },
    options: savedOptions(resolve(given, env, file), leadOf(given, env, file)!, file),
  };
};

describe("a round's command line", () => {
  const args = (...given: Parameters<typeof timerStart>) => roundArgs(timerStart(...given), {});

  it("is the prompt alone when nothing was typed, though a variable or the file gave each option", () => {
    const file: Settings = { fallback: "x:1", worker: "x:2", judge: "x:3", workers: ["claude-code"], effort: "low", maxTasks: 3, memory: false };
    const start = timerStart({}, file, { TACHI_LEAD: "x:4", TACHI_WORKER: "x:5" });
    expect(start.repeat).toMatchObject({ typed: [] });
    expect(roundArgs(start, {})).toEqual(["--print=check it"]);
  });

  it.each([
    ["lead", { lead: "openai:a" }, "--lead=openai:a"],
    ["fallback", { fallback: "openai:a" }, "--fallback=openai:a"],
    ["worker", { worker: "openai:a" }, "--worker=openai:a"],
    ["judge", { judge: "openai:a" }, "--judge=openai:a"],
    ["workers", { workers: "claude-code, claude-code-api:opus" }, "--workers=claude-code,claude-code-api:opus"],
    ["effort", { effort: "high" }, "--effort=high"],
    ["maxTasks", { "max-tasks": "3" }, "--max-tasks=3"],
    ["memory", { "no-memory": true }, "--no-memory"],
  ])("has the %s that was typed, and no other option", (name, flags, arg) => {
    expect(typedOptions(flags)).toEqual([name]);
    expect(args(flags)).toEqual(["--print=check it", arg]);
  });

  it("has all eight when all were typed", () => {
    const flags = {
      lead: "openai:a", fallback: "openai:b", worker: "openai:c", judge: "openai:d", workers: "claude-code", effort: "high",
      "max-tasks": "3", "no-memory": true,
    };
    expect(args(flags)).toEqual([
      "--print=check it", "--lead=openai:a", "--fallback=openai:b", "--worker=openai:c", "--judge=openai:d", "--workers=claude-code",
      "--effort=high", "--max-tasks=3", "--no-memory",
    ]);
  });

  it("keeps an empty --fallback, --worker or --judge, over a file that names one", () => {
    const file = { fallback: "x:1", worker: "x:2", judge: "x:3" };
    expect(args({ fallback: "" }, file)).toEqual(["--print=check it", "--fallback="]);
    expect(args({ worker: "" }, file, { TACHI_WORKER: "x:4" })).toEqual(["--print=check it", "--worker="]);
    expect(args({ judge: "" }, file)).toEqual(["--print=check it", "--judge="]);
  });

  it("never has a limit, a loop's own flag, a safety option or a screen's", () => {
    const flags = {
      every: "10m-2h", "max-time": "1h", "max-requests": "9", "max-cost": "2", "time-counts": "working", mode: "project",
      sandbox: "live", network: "on", status: "lead", classic: true, "scroll-speed": "5",
    };
    expect(typedOptions(flags)).toEqual([]);
    expect(args(flags)).toEqual(["--print=check it"]);
  });

  it("passes on this launch's --json and --raw", () => {
    expect(roundArgs(timerStart({ effort: "high" }), { json: true })).toEqual(["--print=check it", "--effort=high", "--json"]);
    expect(roundArgs(timerStart({}), { raw: true })).toEqual(["--print=check it", "--raw"]);
  });

  it("keeps a prompt as one argument, also one that looks like flags, through resumeArgs", () => {
    for (const print of ["-r", "--resume", "--every 1h --lead x:1 \"it's\"", "fix -r\nand -c", "-x", "  check it\n"]) {
      expect(args({ print })).toEqual([`--print=${print}`]);
      expect(resumeArgs(args({ print }))).toEqual([`--print=${print}`]);
    }
  });
});

describe("a round's models", () => {
  const FILE: Settings = { lead: "file:lead", fallback: "file:fallback", worker: "file:worker", judge: "file:judge" };
  const ENV = { TACHI_LEAD: "env:lead", TACHI_WORKER: "env:worker" };
  const typed = { lead: "typed:lead", fallback: "typed:fallback", worker: "typed:worker", judge: "typed:judge" };

  it("are the lead, fallback, worker and judge in that order: the typed one, else the variable's, else the file's", () => {
    expect(roundModels(timerStart(typed), ENV, FILE)).toEqual(["typed:lead", "typed:fallback", "typed:worker", "typed:judge"]);
    expect(roundModels(timerStart({}), ENV, FILE)).toEqual(["env:lead", "file:fallback", "env:worker", "file:judge"]);
    expect(roundModels(timerStart({}), { TACHI_LEAD: "", TACHI_WORKER: "" }, FILE)).toEqual([
      "file:lead", "file:fallback", "file:worker", "file:judge",
    ]);
  });

  it("leave out one that was typed empty, whatever the variable and the file say, and one that nothing names", () => {
    const none = timerStart({ fallback: "", worker: "", judge: "" });
    expect(roundModels(none, ENV, FILE)).toEqual(["env:lead", undefined, undefined, undefined]);
    expect(roundModels(timerStart({}), {}, { lead: "file:lead" })).toEqual(["file:lead", undefined, undefined, undefined]);
    expect(roundModels(timerStart({}), {}, { lead: "file:lead", fallback: "" })).toEqual(["file:lead", undefined, undefined, undefined]);
  });

  it("follow a worker changed in the file only when it was not typed", () => {
    const given = timerStart({ worker: "openai:same" });
    const read = timerStart({}, { worker: "openai:same" });
    expect(given.options).toEqual(read.options);
    const now = (start: StartRow, worker: string) => roundModels(start, {}, { lead: "openai:file", worker });
    expect(now(given, "openai:same")).toEqual(now(read, "openai:same"));
    expect(now(given, "ollama:x")).toEqual(["openai:file", undefined, "openai:same", undefined]);
    expect(now(read, "ollama:x")).toEqual(["openai:file", undefined, "ollama:x", undefined]);
  });

  it("go by nothing else of the launch: a variable that a launch refuses is not looked at", () => {
    expect(roundModels(timerStart({}), { TACHI_SCROLL_SPEED: "fast" }, FILE)[0]).toBe("file:lead");
  });
});

// Release 13a plan, part 2a, piece 10 (its C2 to C5): what a timer loop's round decides for itself. The seven safety options,
// as a loop's start row saves them, are the hand-over's. `locked`: what would change a value given in throws.
const locked = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) Object.values(value).forEach(locked);
  return Object.freeze(value);
};
const HANDED: SafetyOptions = locked({
  mode: "never",
  sandbox: "copy",
  network: "sites",
  allowedSites: [{ name: "example.com", port: 443 }],
  sandboxLimits: { memory: "4g", cpus: 2, pids: 100 },
  dangerousCommands: { add: ["terraform destroy"], off: ["installing software"] },
  timeCounts: "wall",
});

describe("a round's settings", () => {
  // What the file says now, each of the seven another way, with entries that are not the loop's.
  const FILE: Settings = locked({
    lead: "openai:a",
    worker: "openai:b",
    maxTasks: 3,
    memory: false,
    mode: "ask",
    sandbox: "off",
    network: "on",
    allowedSites: [{ name: "example.org", port: 8443 }],
    sandboxLimits: { memory: "1g", cpus: 1, pids: 50 },
    dangerousCommands: { add: ["npm publish"], off: ["sending files out"] },
    timeLimitCounts: "working",
  });

  it("has the loop's seven safety options over the file's, and everything else as the file has it", () => {
    expect(roundSettings(FILE, HANDED)).toStrictEqual({
      lead: "openai:a",
      worker: "openai:b",
      maxTasks: 3,
      memory: false,
      mode: "never",
      sandbox: "copy",
      network: "sites",
      allowedSites: [{ name: "example.com", port: 443 }],
      sandboxLimits: { memory: "4g", cpus: 2, pids: 100 },
      dangerousCommands: { add: ["terraform destroy"], off: ["installing software"] },
      timeLimitCounts: "wall",
    });
  });

  it.each([
    ["mode", { mode: "project" }, { mode: "project" }],
    ["sandbox", { sandbox: "live" }, { sandbox: "live" }],
    ["network", { network: "off" }, { network: "off" }],
    ["allowed sites", { allowedSites: [{ name: "example.net", port: 80 }] }, { allowedSites: [{ name: "example.net", port: 80 }] }],
    ["sandbox limits", { sandboxLimits: { memory: null, cpus: 4, pids: null } }, { sandboxLimits: { cpus: 4 } }],
    ["dangerous-command rules", { dangerousCommands: { add: ["rm"], off: [] } }, { dangerousCommands: { add: ["rm"], off: [] } }],
    ["how time counts", { timeCounts: "working" }, { timeLimitCounts: "working" }],
  ] as const)("goes by the hand-over for each of the seven alone: %s", (_, handed, settings) => {
    const given = { ...HANDED, ...handed } as SafetyOptions;
    expect(roundSettings(FILE, given)).toStrictEqual({ ...roundSettings(FILE, HANDED), ...settings });
  });

  it("gives them where the file names none of them", () => {
    expect(roundSettings({}, HANDED)).toStrictEqual({
      mode: "never",
      sandbox: "copy",
      network: "sites",
      allowedSites: HANDED.allowedSites,
      sandboxLimits: { memory: "4g", cpus: 2, pids: 100 },
      dangerousCommands: HANDED.dangerousCommands,
      timeLimitCounts: "wall",
    });
  });

  it("takes the file's entry away where the loop had none, and leaves the file's settings themselves as they were", () => {
    const file = structuredClone(FILE);
    const settings = roundSettings(file, locked({ ...HANDED, sandboxLimits: null, dangerousCommands: null }));
    expect(settings).not.toHaveProperty("sandboxLimits");
    expect(settings).not.toHaveProperty("dangerousCommands");
    expect(settings.lead).toBe("openai:a");
    expect(file).toStrictEqual(FILE);
  });

  // The whole way: what the loop's launch saved, read by a round over today's file, by the code every launch reads it with.
  const saved = (settings: Settings) => {
    const flags = { print: "fix it", every: "30m" };
    return savedOptions(resolve(flags, {}, { lead: "openai:a", ...settings }), "openai:a", { lead: "openai:a", ...settings });
  };

  it("has the memory limit alone where the loop had only that, though the file now sets all three", () => {
    expect(roundSettings(FILE, saved({ sandboxLimits: { memory: "4g" } })).sandboxLimits).toStrictEqual({ memory: "4g" });
    expect(roundSettings(FILE, saved({ sandboxLimits: { cpus: 2 } })).sandboxLimits).toStrictEqual({ cpus: 2 });
    expect(roundSettings(FILE, saved({ sandboxLimits: { pids: 100 } })).sandboxLimits).toStrictEqual({ pids: 100 });
  });

  it("keeps an empty list of allowed sites and dangerous-command rules switched off as they were", () => {
    const settings = roundSettings(FILE, saved({ allowedSites: [], dangerousCommands: { add: [], off: ["installing software"] } }));
    expect(settings.allowedSites).toStrictEqual([]);
    expect(settings.dangerousCommands).toStrictEqual({ add: [], off: ["installing software"] });
  });

  it("comes out of an ordinary launch's reading as the loop had it, the round passing no flag for it", () => {
    for (const loop of [saved({}), saved({ mode: "project", sandbox: "live", network: "on", timeLimitCounts: "working" })]) {
      const settings = roundSettings(FILE, loop);
      const options = resolve({ print: "fix it" }, {}, settings);
      const { mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts } = loop;
      expect(savedOptions(options, "openai:a", settings)).toMatchObject({
        mode, sandbox, network, allowedSites, sandboxLimits, dangerousCommands, timeCounts,
      });
    }
  });
});

describe("a round's limits", () => {
  it("are the three handed over, one that is none left out", () => {
    expect(roundLimits({ limits: { time: 60_000, requests: 5, cost: 200 }, rounds: false }).limits).toStrictEqual({ time: 60_000, requests: 5, cost: 200 });
    expect(roundLimits({ limits: { time: null, requests: 5, cost: null }, rounds: true }).limits).toStrictEqual({ requests: 5 });
    expect(roundLimits({ limits: { time: 60_000, requests: null, cost: 200 }, rounds: true }).limits).toStrictEqual({ time: 60_000, cost: 200 });
    expect(roundLimits({ limits: { time: null, requests: null, cost: null }, rounds: true }).limits).toStrictEqual({});
  });

  // A "no" passed on as a value would count as a limit (loopRules.ts).
  it("refuse a local model under the cost limit alone, and not when the loop has a rounds limit", () => {
    const limits = { time: null, requests: null, cost: 200 };
    const refusal = (rounds: boolean) => {
      const round = roundLimits({ limits, rounds });
      return costAloneRefusal(round.limits, round.rounds, ["openai:a", undefined, "ollama:x"]);
    };
    expect(refusal(false)).toBe(costAlone("--max-cost", "ollama:x"));
    expect(refusal(true)).toBeUndefined();
  });
});

// The approved lines with the whole loop's figures, though the round's budget has only its share (answers.md item 178 (b)).
describe("a round's figures as the user reads them", () => {
  const CENT = UNITS_PER_DOLLAR / 100;
  const SECOND = 1000;
  const BEFORE = { requests: 4, units: 4 * CENT, unknown: 0, time: 7 * SECOND + 600, counted: [] };
  // A round's budget with this share of the loop's limits.
  const share = (limits: { time?: number; requests?: number; cost?: number }, counts: "wall" | "working" = "wall") => {
    let now = 0;
    const budget = new Budget({ limits, counts, now: () => now, setTimer: () => 0, clearTimer: () => {} });
    return { budget, at: (ms: number) => void (now = ms) };
  };

  it("say the loop's request limit, all used", () => {
    const { budget } = share({ requests: 1 });
    budget.takeRequest();
    const s = loopFigures(budget.snapshot(), BEFORE);
    expect(limitLine("requests", s, "wall", true)).toBe("The request limit ran out: 5 of 5 requests.");
    expect(budgetLines(s, "wall")[1]).toBe("Requests: 5 of 5, 0 left");
    expect(budget.snapshot().requests).toEqual({ used: 1, max: 1 }); // the budget keeps its share
  });

  it("say the loop's cost limit, passed by the last charge", () => {
    const { budget } = share({ cost: CENT });
    budget.settle({ units: 2 * CENT });
    const s = loopFigures(budget.snapshot(), BEFORE);
    expect(limitLine("cost", s, "wall", true)).toBe("The cost limit ran out: $0.06 of $0.05.");
    expect(budgetLines(s, "wall")[2]).toBe("Cost: $0.06 confirmed of $0.05, $0.00 left");
  });

  it.each([["wall", "wall-clock time"], ["working", "working time"]] as const)("say the loop's time limit: %s", (counts, words) => {
    const { budget, at } = share({ time: 4 * SECOND + 400 }, counts);
    budget.turn();
    at(4 * SECOND + 400);
    const s = loopFigures(budget.snapshot(), BEFORE);
    expect(limitLine("time", s, counts, true)).toBe(`The time limit ran out: 12s of 12s (${words}).`);
    expect(budgetLines(s, counts)[0]).toBe(`Time: 12s of 12s, 0s left (${words})`);
  });

  it("add up what was used where the loop has no limit, with what was not reported", () => {
    const { budget } = share({});
    budget.takeRequest();
    budget.settle("unknown");
    const before = { requests: 2, units: 5 * CENT, unknown: 1, time: 120 * SECOND, counted: [{ id: "t1", units: 3 * CENT }] };
    expect(budgetLines(loopFigures(budget.snapshot(), before), "wall")).toEqual([
      "Time: 2m, no limit (wall-clock time)",
      "Requests: 3, no limit",
      "Cost: $0.05 confirmed, no limit, and 2 requests whose charge was not reported, with $0.03 counted for t1, whose cost was not reported",
    ]);
  });

  it("keep the round's own sums set aside, and its own lost ones after those before it", () => {
    const { budget } = share({ time: 60 * SECOND, cost: 6 * CENT });
    const lost = budget.startClaude("t2", "key");
    if ("refused" in lost) throw new Error("refused");
    lost.end("lost");
    budget.set("cost", 10 * CENT);
    budget.startClaude("t3", "key");
    const s = loopFigures(budget.snapshot(), { ...BEFORE, counted: [{ id: "t1", units: CENT }] });
    expect(s.counted).toEqual([{ id: "t1", units: CENT }, { id: "t2", units: 6 * CENT }]);
    expect(s.aside).toEqual([{ id: "t3", units: 4 * CENT }]);
  });
});

describe("a round's prompt", () => {
  it("is the user's text alone when no note was left", () => {
    expect(roundPrompt("check the issues", null)).toBe("check the issues");
  });

  it("has the note as a second part marked as Tachikoma's, the user's left as it is", () => {
    expect(roundPrompt("/triage new\nones ", "issue 12 is open")).toStrictEqual([
      { type: "text", text: "/triage new\nones " },
      { type: "text", text: noteBefore("issue 12 is open"), from: "note" },
    ]);
  });

  it("escapes the note", () => {
    const [, note] = roundPrompt("go", "a\u001b[2J\u202eb") as { text: string }[];
    expect(note!.text).toBe(noteBefore(visible("a\u001b[2J\u202eb")));
    expect(note!.text).not.toMatch(/[\u001b\u202e]/);
  });
});

describe("a round's ending", () => {
  type Given = Parameters<typeof roundEnding>[0];
  const NOTHING: Given = { blocked: undefined, pressed: false, limit: undefined, failed: false, stuck: undefined };

  // C4's order: what each step is known by, and the ending it gives.
  const STEPS: [string, Partial<Given>, ReturnType<typeof roundEnding>][] = [
    ["its record could not be written", { blocked: "notWritten" }, { how: "notWritten" }],
    ["its loop's process went away", { blocked: "loopGone" }, { how: "loopGone" }],
    ["the user stopped it", { pressed: true }, { how: "stopped" }],
    ["a limit", { limit: "requests" }, { how: "requests" }],
    ["a free request", { blocked: "free" }, { how: "free" }],
    ["a request failed", { failed: true }, { how: "failed" }],
    ["stuck", { stuck: "no network" }, { how: "stuck", reason: "no network" }],
    ["none of these", {}, { how: "finished" }],
  ];

  it.each(STEPS)("is by itself: %s", (_, given, ending) => {
    expect(roundEnding({ ...NOTHING, ...given })).toStrictEqual(ending);
  });

  // The ledger holds one reason, so of two that are both its own the pair cannot be met.
  const pairs = STEPS.flatMap((first, i) =>
    STEPS.slice(i + 1, -1)
      .filter(([, given]) => !("blocked" in first[1] && "blocked" in given))
      .map((then) => [first[0], then[0], { ...then[1], ...first[1] }, first[2]] as const),
  );
  it.each(pairs)("is the first of two: %s, before %s", (_, _then, given, ending) => {
    expect(roundEnding({ ...NOTHING, ...given })).toStrictEqual(ending);
  });

  it("names the limit, money set aside being the cost limit and an unreported charge no free request", () => {
    const of = (limit: Given["limit"]) => roundEnding({ ...NOTHING, limit }).how;
    expect(of("time")).toBe("time");
    expect(of("cost")).toBe("cost");
    expect(of("aside")).toBe("cost");
    expect(of("unknown")).toBe("unknown");
  });

  // A real budget and ledger, and the limit known as the launch knows it: from the budget's own report.
  const spending = (limits: { requests?: number; cost?: number }) => {
    const budget = new Budget({ limits });
    let limit: Given["limit"];
    budget.onHit((reason) => (limit ??= reason));
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: () => {}, limits: () => limits });
    ledger.ready();
    return { budget, ledger, how: () => roundEnding({ ...NOTHING, blocked: ledger.blocked, limit }).how };
  };

  it("is finished when its last allowed request was answered and nothing refused, and that limit once one was", () => {
    const { budget, how } = spending({ requests: 1 });
    budget.takeRequest();
    expect(budget.snapshot().blocked).toBe("requests"); // it stands at nothing
    expect(how()).toBe("finished");
    expect(() => budget.takeRequest()).toThrow(); // as it shut down
    expect(how()).toBe("requests");
  });

  it("is a free request when one cost nothing as it shut down", () => {
    const { ledger, how } = spending({ cost: 200 });
    ledger.settled(ledger.sent(false), [{ units: 3 }]);
    expect(how()).toBe("finished");
    ledger.settled(ledger.sent(false), [{ units: 0 }]);
    expect(how()).toBe("free");
  });
});

// The owner is a stand-in, as a real one keeps its lock until the process ends; the ledger, the stop and the lines are real.
describe("a round's end", () => {
  type Given = Partial<Pick<Parameters<typeof roundEnd>[0], "pressed" | "limit" | "failed" | "stuck">> & {
    blocked?: Exclude<BlockedFor, "notReady" | "notSaved">;
    refused?: boolean; // a request the ledger refused was printed
    lost?: string; // why its last row could not be written
  };
  // Ends a round. `did`: all that was done, in order.
  const ending = async (given: Given = {}) => {
    const { blocked, refused, lost, ...rest } = given;
    const did: unknown[] = [];
    const lines = loopLines((line) => did.push(line));
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: () => {}, limits: () => ({}) });
    ledger.ready();
    if (blocked) ledger.block(blocked, "disk full");
    if (refused) {
      try {
        ledger.mayStart();
      } catch (err) {
        lines.heard((err as Error).message);
      }
    }
    await roundEnd({
      pressed: false, limit: undefined, failed: false, stuck: undefined, ...rest,
      ledger,
      lines,
      leaving: () => did.push("leaving"),
      owner: {
        ended: (how, reason) => did.push(reason === undefined ? { told: how } : { told: how, reason }),
        async finish() {
          did.push("finish");
          return lost === undefined ? "written" : { notWritten: lost };
        },
      },
    });
    return did;
  };
  const W21 = recordNotWritten("disk full");
  const GONE = "The round stopped: the process running its loop has ended. Nothing more is spent.";

  it("says nothing for a round that finished, failed, was stuck, was stopped or met a limit", async () => {
    expect(await ending()).toEqual([{ told: "finished" }, "leaving", "finish"]);
    expect(await ending({ failed: true })).toEqual([{ told: "failed" }, "leaving", "finish"]);
    expect(await ending({ stuck: "no network" })).toEqual([{ told: "stuck", reason: "no network" }, "leaving", "finish"]);
    expect(await ending({ pressed: true })).toEqual([{ told: "stopped" }, "leaving", "finish"]);
    expect(await ending({ limit: "aside" })).toEqual([{ told: "cost" }, "leaving", "finish"]);
  });

  it("gives the ending, says the ledger's line, marks that it is leaving, then finishes", async () => {
    expect(await ending({ blocked: "free" })).toEqual([{ told: "free" }, FREE_REQUEST, "leaving", "finish"]);
    expect(await ending({ blocked: "loopGone" })).toEqual([{ told: "loopGone" }, GONE, "leaving", "finish"]);
  });

  it("does not say the ledger's line again after a refused request said it", async () => {
    expect(await ending({ blocked: "free", refused: true })).toEqual([{ told: "free" }, "leaving", "finish"]);
    expect(await ending({ blocked: "loopGone", refused: true })).toEqual([{ told: "loopGone" }, "leaving", "finish"]);
    expect(await ending({ blocked: "notWritten", refused: true })).toEqual([{ told: "notWritten" }, "leaving", "finish"]);
  });

  it("does not say the ledger's line when something else decided the ending", async () => {
    expect(await ending({ blocked: "free", pressed: true })).toEqual([{ told: "stopped" }, "leaving", "finish"]);
  });

  it("ends as not written after a row that failed once, though its last row is written, W21 with that error", async () => {
    expect(await ending({ blocked: "notWritten" })).toEqual([{ told: "notWritten" }, W21, "leaving", "finish"]);
    expect(await ending({ blocked: "notWritten", pressed: true })).toEqual([{ told: "notWritten" }, W21, "leaving", "finish"]);
  });

  it("says W21 when only its last row could not be written, whatever the ending was", async () => {
    expect(await ending({ lost: "disk full" })).toEqual([{ told: "finished" }, "leaving", "finish", W21]);
    expect(await ending({ blocked: "free", lost: "disk full" })).toEqual([{ told: "free" }, FREE_REQUEST, "leaving", "finish", W21]);
    expect(await ending({ pressed: true, lost: "disk full" })).toEqual([{ told: "stopped" }, "leaving", "finish", W21]);
    expect(await ending({ blocked: "loopGone", lost: "disk full" })).toEqual([{ told: "loopGone" }, GONE, "leaving", "finish", W21]);
  });

  it("says W21 once, with the first error, when the ledger and the last row both failed, with one error or two", async () => {
    for (const lost of ["disk full", "no such file"]) {
      expect(await ending({ blocked: "notWritten", lost })).toEqual([{ told: "notWritten" }, W21, "leaving", "finish"]);
      expect(await ending({ blocked: "notWritten", refused: true, lost })).toEqual([{ told: "notWritten" }, "leaving", "finish"]);
    }
  });
});

describe("a round's chosen wait", () => {
  const ledgerAt = (time: number, stop = () => {}) => {
    const ledger = new Ledger({ add: () => {}, time: () => time, stop, limits: () => ({}) });
    ledger.ready();
    return ledger;
  };
  const MINUTE = 60_000;

  it("is written to the round's record with its note, the last one chosen standing", async () => {
    const loops = tempDir("tachi-round-wait-");
    createRecord(loops, "loop-1", {
      row: "handed", id: "round-1", prompt: "go", range: { shortest: 10 * MINUTE, longest: 120 * MINUTE }, rounds: true,
      limits: { time: null, requests: null, cost: null }, before: { requests: 0, units: 0, unknown: 0, time: 0, counted: [] },
      deadline: null, note: null, options: HANDED,
    });
    const folder = roundFolder(loops, "loop-1", "round-1");
    addRow(folder, { row: "began", pid: 1, time: 0 });
    const tool = nextWaitTool(10 * MINUTE, 120 * MINUTE, storeWait(ledgerAt(5000), (row) => addRow(folder, row)));
    await tool.run({ wait: "45m", note: "issue 12 is open" }, await tempContext());
    expect(readRound(folder)).toMatchObject({ wait: { wait: 45 * MINUTE, note: "issue 12 is open" }, used: { time: 5000 } });
    await tool.run({ wait: "1h" }, await tempContext());
    expect(readRound(folder)).toMatchObject({ wait: { wait: 60 * MINUTE, note: null } });
  });

  it("that cannot be written once blocks the ledger with the error, throws nothing, and ends the round as not written", async () => {
    const stop = vi.fn();
    const ledger = ledgerAt(0, stop);
    let fails = 1;
    const add = vi.fn(() => {
      if (fails-- > 0) throw new Error("disk full");
    });
    const store = storeWait(ledger, add);
    expect(() => store({ wait: MINUTE, note: null })).not.toThrow();
    expect(ledger.blocked).toBe("notWritten");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(() => ledger.mayStart()).toThrow(recordNotWritten("disk full"));
    const did: unknown[] = [];
    await roundEnd({
      pressed: false, limit: undefined, failed: false, stuck: undefined, ledger, leaving: () => {},
      lines: loopLines((line) => did.push(line)),
      owner: { ended: (how) => did.push({ told: how }), finish: async () => "written" },
    });
    expect(did).toEqual([{ told: "notWritten" }, recordNotWritten("disk full")]);
  });
});

// Release 6 design, "Live edits": an entry a flag or variable gave at launch stays as given, and the line names which.
describe("givenBy", () => {
  it("names the flag that gave each entry, or else its variable, an empty variable being unset", () => {
    const flags = {
      lead: "a:1",
      mode: "ask",
      effort: "low",
      fallback: "",
      worker: "w:1",
      "max-tasks": "2",
      status: "lead",
      classic: true,
      "scroll-speed": "2",
      sandbox: "off",
      network: "on",
      judge: "j:1",
    };
    const env = { TACHI_LEAD: "a:2", TACHI_WORKER: "w:2", TACHI_CLASSIC: "1", TACHI_SCROLL_SPEED: "4" };
    expect(givenBy(flags, env)).toEqual({
      lead: "--lead",
      mode: "--mode",
      effort: "--effort",
      fallback: "--fallback", // an empty --fallback still wins over the file
      worker: "--worker",
      maxTasks: "--max-tasks",
      status: "--status",
      screen: "--classic",
      scrollSpeed: "--scroll-speed",
      sandbox: "--sandbox",
      network: "--network",
      judge: "--judge",
    });
    expect(givenBy({}, env)).toEqual({ lead: "TACHI_LEAD", worker: "TACHI_WORKER", screen: "TACHI_CLASSIC", scrollSpeed: "TACHI_SCROLL_SPEED" });
    expect(givenBy({}, { TACHI_LEAD: "", TACHI_WORKER: "", TACHI_CLASSIC: "0", TACHI_SCROLL_SPEED: "" })).toEqual({});
    expect(givenBy({}, {})).toEqual({});
  });

  // Release 12c plan, step 2's review (answers.md item 16): --workers fixes the workers for the session.
  it("names --workers when it gave the workers", () => {
    expect(givenBy({ workers: "claude-code" }, {})).toEqual({ workers: "--workers" });
    expect(givenBy({}, { TACHI_WORKERS: "claude-code" })).toEqual({});
  });
});

// Release 8a plan, Task 6 and choice 11: parseArgs cannot take an optional value, so a -r or --resume with none, last or
// before another option, is given an empty one, which means "show the list".
describe("resumeArgs", () => {
  it("gives -r and --resume an empty value when none follows, and leaves a given one alone", () => {
    expect(resumeArgs(["-r"])).toEqual(["-r", ""]);
    expect(resumeArgs(["--resume", "-p", "hi"])).toEqual(["--resume", "", "-p", "hi"]);
    expect(resumeArgs(["-r", "abc", "-c"])).toEqual(["-r", "abc", "-c"]);
    expect(resumeArgs(["--resume=abc", "-r", "my name"])).toEqual(["--resume=abc", "-r", "my name"]);
  });
});

// Release 8a plan, Task 6 (choices 4, 8, 9 and 11-13). One sessions folder for the cases that open or start a session,
// made private once, as privateDir starts PowerShell on Windows, each case's sessions with ids of their own; plain
// folders, never made private, for choosing, which only reads.
describe("saved sessions at launch", { timeout: 15_000 }, () => {
  let top: string;
  let dir: string;
  let plain = 0;
  beforeAll(() => {
    top = fileTempDir("tachi-clilib-");
    dir = sessionsDir(top, path.join(top, "data", "tachikoma"));
    privateDir(dir);
  });
  const folder = () => {
    const d = path.join(top, "plain", `p${++plain}`);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const at = "2026-11-06T00:00:00.000Z";
  const tools: ToolSpec[] = [{ name: "echo", description: "Says it back.", inputSchema: { type: "object" } }];
  const start = (id: string, o: { print?: boolean; tools?: ToolSpec[] } = {}) => ({
    t: "start",
    at,
    v: 1,
    id,
    project: top,
    lead: "fake:a",
    version: "0.8.0",
    print: o.print ?? false,
    system: "Saved prompt.",
    tools: o.tools ?? tools,
  });
  // The box setups as setup.test.ts has them; OFF has git "none", per the system prompt plan's Task 6.
  const OFF: Setup = { sandbox: "off", git: "none" };
  const LIVE_OFF: Setup = { sandbox: "live", network: "off", git: "repo" };
  const LIVE_ON: Setup = { sandbox: "live", network: "on", git: "repo" };
  const COPY_ON: Setup = { sandbox: "copy", network: "on", git: "copy" };
  // This launch's system prompt when it is the one the sessions were saved under: the same sandbox setting.
  const SAVED = { setup: OFF, full: "Saved prompt." };
  const prompt = (text: string): Message => ({ role: "user", parts: [{ type: "text", text }] });
  const said = (text: string, native?: Message["native"]): Message => ({ role: "assistant", parts: [{ type: "text", text }], ...(native ? { native } : {}) });
  const message = (m: Message) => ({ t: "message", at, message: m });
  // A session's file as a Transcript writes it, its lines as given, last changed `ago` days before now.
  const saved = (d: string, id: string, lines: object[], ago = 0) => {
    const file = path.join(d, `${id}.jsonl`);
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const when = new Date(Date.now() - ago * 24 * 60 * 60 * 1000);
    utimesSync(file, when, when);
    return file;
  };
  const talk = (id: string, words: string, o: { print?: boolean; name?: string } = {}) => [
    start(id, o),
    message(prompt(words)),
    message(said("Done.")),
    ...(o.name ? [{ t: "name", at, name: o.name }] : []),
  ];
  const read = (file: string) => readFileSync(file, "utf8");

  describe("chooseSession", () => {
    const NONE = { fail: "No saved session to continue in this folder." };
    const NEEDS = { fail: "tachi --resume needs a terminal to list sessions; give it a session's id or name." };

    it("continues the newest session, and with -p the newest -p session", () => {
      const d = folder();
      expect(chooseSession(d, { continue: true, print: false, terminal: true })).toEqual(NONE);
      saved(d, "older", talk("older", "one"), 3);
      saved(d, "newer", talk("newer", "two"), 2);
      saved(d, "printed", talk("printed", "three", { print: true }), 1);
      expect(chooseSession(d, { continue: true, print: false, terminal: true })).toEqual({ id: "newer" });
      expect(chooseSession(d, { continue: true, print: true, terminal: false })).toEqual({ id: "printed" });
      const other = folder();
      saved(other, "only", talk("only", "one"));
      expect(chooseSession(other, { continue: true, print: true, terminal: false })).toEqual(NONE);
    });

    it("opens a session by id or name, lists the sessions a name belongs to, and names what it cannot find", () => {
      const d = folder();
      saved(d, "s1", talk("s1", "one", { name: "fix" }), 3);
      saved(d, "s2", talk("s2", "two", { name: "twin" }), 2);
      saved(d, "s3", talk("s3", "three", { name: "twin" }), 1);
      saved(d, "p1", talk("p1", "four", { print: true }));
      expect(chooseSession(d, { resume: "s2", print: false, terminal: true })).toEqual({ id: "s2" });
      expect(chooseSession(d, { resume: "fix", print: true, terminal: false })).toEqual({ id: "s1" });
      expect(chooseSession(d, { resume: "p1", print: false, terminal: true })).toEqual({ id: "p1" }); // an id finds a -p run too
      expect(chooseSession(d, { resume: "twin", print: false, terminal: true })).toMatchObject({ list: [{ id: "s3" }, { id: "s2" }], name: "twin" });
      const missing = "No session named or numbered nope in this folder; tachi --resume lists them.";
      expect(chooseSession(d, { resume: "nope", print: false, terminal: true })).toEqual({ fail: missing });
      // A file the list leaves out, as it cannot be read, is opened by its id, so the launch can say why.
      writeFileSync(path.join(d, "broken.jsonl"), "not a start line\n");
      expect(chooseSession(d, { resume: "broken", print: false, terminal: true })).toEqual({ id: "broken" });
      // A link of that name is not one: a junction, to a folder of the test's own.
      mkdirSync(path.join(d, "elsewhere"));
      symlinkSync(path.join(d, "elsewhere"), path.join(d, "linked.jsonl"), "junction");
      expect(chooseSession(d, { resume: "linked", print: false, terminal: true })).toEqual({ fail: missing.replace("nope", "linked") });
    });

    it("lists the sessions but -p runs for -r alone, which needs a terminal, as a name more than one session has does, saying how many", () => {
      const d = folder();
      expect(chooseSession(d, { resume: "", print: false, terminal: false })).toEqual(NEEDS);
      expect(chooseSession(d, { resume: "", print: false, terminal: true })).toEqual({ fail: "No saved sessions in this folder." });
      saved(d, "s1", talk("s1", "one", { name: "twin" }), 2);
      saved(d, "s2", talk("s2", "two", { name: "twin" }), 1);
      saved(d, "p1", talk("p1", "three", { print: true }));
      const list = chooseSession(d, { resume: "", print: false, terminal: true });
      expect(list).toMatchObject({ list: [{ id: "s2" }, { id: "s1" }] });
      expect((list as { list: unknown[] }).list).toHaveLength(2);
      expect(chooseSession(d, { resume: "", print: true, terminal: false })).toEqual(NEEDS);
      const shared = "2 sessions are named twin; give one's id instead (tachi --resume lists them in a terminal).";
      expect(chooseSession(d, { resume: "twin", print: true, terminal: false })).toEqual({ fail: shared });
    });
  });

  describe("openSaved and resumed", () => {
    const native = { provider: "anthropic", content: [{ type: "thinking", thinking: "hm", signature: "x" }] };
    const other: ToolSpec[] = [{ name: "write_file", description: "Writes a file.", inputSchema: { type: "object" } }];
    // Opened, and made this window's under `as` tools, lead `lead` and system prompt `prompt`, in the window unless
    // `interactive` says not; let go once the case ends, as the process's exit would.
    type As = {
      fork?: boolean;
      as?: ToolSpec[];
      lead?: string;
      prompt?: { setup: Setup; full: string };
      interactive?: boolean;
    };
    const open = (id: string, o: As = {}) => {
      const s = openSaved(dir, id, { fork: o.fork ?? false });
      if ("problem" in s) throw new Error(s.problem);
      const r = resumed(s, { tools: o.as ?? tools, lead: o.lead ?? "fake:a", prompt: o.prompt ?? SAVED, interactive: o.interactive ?? true });
      onTestFinished(r.release);
      return r;
    };
    const lines = (file: string) => read(file).trim().split("\n").map((l) => JSON.parse(l));

    it("opens a session under its lock, mends a torn last line, and says what it skipped", () => {
      const file = saved(dir, "torn", [...talk("torn", "first words"), { t: "message", at, message: "not a message" }]);
      appendFileSync(file, '{"t":"message","at":"2026-11-06T00:00:00.000Z","mess');
      const o = open("torn");
      expect(read(path.join(dir, "torn.lock"))).toBe(String(process.pid));
      // The line break, then the cut-short mark (release 9 plan, step 4; Q21 (a)).
      expect(read(file)).toMatch(/"mess\n\{"t":"cut-short","at":"[^"]*"\}\n$/);
      expect(o.conversation).toMatchObject({ id: "torn", system: "Saved prompt.", messages: [prompt("first words"), said("Done.")], prompts: ["first words"] });
      expect(o.conversation).toMatchObject({ nextPicture: 1, nextTask: 1 });
      expect(o.lines.map((l) => l.text)).toEqual(["Resumed: first words.", "2 damaged lines of this session were skipped."]);
      expect(o.lost).toEqual([]);
      o.conversation.transcript!.write({ t: "message", message: prompt("next") });
      expect(read(file).split("\n").at(-2)).toContain('"next"');
      o.release();
      expect(readdirSync(dir)).not.toContain("torn.lock");
    });

    it("names a session by its first prompt's first line, as one screen line", () => {
      saved(dir, "multi", talk("multi", "the first line\nand the second"));
      expect(open("multi").lines[0]).toEqual({ text: "Resumed: the first line.", oneLine: true });
    });

    it("names a session with neither name nor prompt by its id", () => {
      saved(dir, "bare", [start("bare"), { t: "shortened", at, system: "Short.", message: said("A summary.") }]);
      expect(open("bare").lines.map((l) => l.text)).toEqual(["Resumed: bare."]);
    });

    it("opens a copy of a session open in another window, saying so, and of any session with --fork-session, the originals unchanged", () => {
      saved(dir, "held", talk("held", "one", { name: "held one" }));
      saved(dir, "forked", talk("forked", "two"));
      const before = [read(path.join(dir, "held.jsonl")), read(path.join(dir, "forked.jsonl"))];
      const lock = openSession(dir, "held");
      onTestFinished(() => lock?.release());
      const copy = open("held");
      const fork = open("forked", { fork: true });
      expect(copy.conversation.id).not.toBe("held");
      expect(fork.conversation.id).not.toBe("forked");
      expect(copy.lines.map((l) => l.text)).toEqual(["Opened a copy: that session is open in another window.", "Resumed: held one."]);
      expect(fork.lines.map((l) => l.text)).toEqual(["Resumed: two."]);
      for (const o of [copy, fork]) {
        expect(read(path.join(dir, `${o.conversation.id}.lock`))).toBe(String(process.pid));
        expect(o.conversation.messages).toHaveLength(2);
        o.conversation.transcript!.write({ t: "message", message: prompt("more") });
      }
      expect([read(path.join(dir, "held.jsonl")), read(path.join(dir, "forked.jsonl"))]).toEqual(before);
    });

    // Release 9 plan, step 8: --fork-session's copy leaves the file copies out and says so in a line of its own.
    it("gives --fork-session a copy without the file copies, the safety copies or the copies-incomplete file, with a copies-incomplete line", () => {
      saved(dir, "forkcopies", talk("forkcopies", "one"));
      const own = path.join(dir, "forkcopies");
      for (const folder of ["pictures", "checkpoints", path.join("restores", "r1")]) mkdirSync(path.join(own, folder), { recursive: true });
      writeFileSync(path.join(own, "copies-incomplete"), "1");
      const fork = open("forkcopies", { fork: true });
      expect(readdirSync(path.join(dir, fork.conversation.id))).toEqual(["pictures"]);
      const file = fork.conversation.transcript!.file;
      const r = readTranscript(file, sessionPaths(dir, fork.conversation.id).pictures);
      if ("problem" in r) throw new Error(r.problem);
      expect(lines(file).findIndex((l) => l.t === "copies-incomplete")).toBe(3);
      expect(r.incomplete).toEqual([{ at: 3, branch: true }]);
      expect(readdirSync(own).sort()).toEqual(["checkpoints", "copies-incomplete", "pictures", "restores"]);
    });

    // Release 8a plan, choice 4 (Task 6 spec review): the lead a resume brings is recorded. Its tools are not: the session's
    // first request writes its tools line, holding tool_search and the MCP tools too (release 8c plan, Task 9; choice 46).
    it("writes a lead line for another lead, and no tools line for other tools, and nothing for the same ones", () => {
      const file = saved(dir, "same", talk("same", "hi"));
      open("same").release();
      expect(lines(file).map((l) => l.t)).toEqual(["start", "message", "message"]);
      open("same", { lead: "fake:b", as: other }).release();
      expect(lines(file).slice(3)).toEqual([expect.objectContaining({ t: "lead", lead: "fake:b" })]);
    });

    // Release 8c plan, Task 9 (choice 46): the history comes under the tools it was last saved under, which the session's
    // first request compares with its own (keepThinking), so the strip is left to it; the line is said only when
    // Tachikoma's own tools changed.
    it("keeps a reply's thinking for the session under the tools it was saved under, saying when Tachikoma's own changed", () => {
      saved(dir, "thought", [start("thought"), message(prompt("hi")), message(said("Done.", native))]);
      saved(dir, "plain", [start("plain"), message(prompt("hi")), message(said("Done."))]);
      const changed = "The tools have changed since this session was saved, so its earlier replies are sent without their thinking.";
      // Under other tools of Tachikoma's own: the line, the thinking kept for the session's first request to leave out.
      const b = open("thought", { as: other });
      expect(b.conversation.messages).toEqual([prompt("hi"), said("Done.", native)]);
      expect(b.conversation.tools).toEqual(tools);
      expect(b.lines.map((l) => l.text)).toEqual(["Resumed: hi.", changed]);
      // As the session's first request under them writes it, then its reply.
      b.conversation.transcript!.write({ t: "tools", tools: other });
      b.conversation.transcript!.write({ t: "message", message: prompt("again") });
      b.conversation.transcript!.write({ t: "message", message: said("Done again.", native) });
      b.release();
      // Back under the first tools: the reply before the tools changed goes without its thinking here, as thinking is left
      // out only from the front (Task 6b's quality review); the later one's is left for the session.
      const a = open("thought");
      expect(a.conversation.messages).toEqual([prompt("hi"), said("Done."), prompt("again"), said("Done again.", native)]);
      expect(a.conversation.tools).toEqual(other);
      expect(a.lines.map((l) => l.text)).toEqual(["Resumed: hi.", changed]);
      expect(open("plain", { as: other }).lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
    });

    // Choice 46 at resume: a saved set holding tool_search and MCP tools beside Tachikoma's own says nothing and keeps the
    // thinking, as the session's first request offers the same set when the same servers are ready.
    it("says nothing of tool_search and the MCP tools in the saved set, keeping the thinking and that set", () => {
      const mcp: ToolSpec[] = [
        { name: "tool_search", description: "Finds MCP tools.", inputSchema: { type: "object" } },
        { name: "mcp__tv__quote_get", description: "A quote.", inputSchema: { type: "object" } },
      ];
      const searched = [start("searched"), { t: "tools", at, tools: [...tools, ...mcp] }, message(prompt("hi")), message(said("Done.", native))];
      const file = saved(dir, "searched", searched);
      const o = open("searched");
      expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
      expect(o.conversation.messages).toEqual([prompt("hi"), said("Done.", native)]);
      expect(o.conversation.tools).toEqual([...tools, ...mcp]);
      o.release();
      expect(lines(file).map((l) => l.t)).toEqual(["start", "tools", "message", "message"]);
    });

    // Release 8a final review (user, 2026-11-07: "Rebuild it", "Save the setting", "Only at the change"): a session saved
    // under another sandbox setting gets this launch's prompt from then on, saved so with the setting, a reply keeping its
    // thinking only under the prompt it was made under. The setting is compared, never the prompt's text.
    it("gives a session saved under another sandbox setting this launch's system prompt, saving it, and says so once", () => {
      const file = saved(dir, "boxed", [start("boxed"), message(prompt("hi")), message(said("Done.", native))]);
      saved(dir, "unthought", [start("unthought"), message(prompt("hi")), message(said("Done."))]);
      const box = { setup: LIVE_OFF, full: "Box prompt.\n\nRules, read again." };
      const changed = "The sandbox setting has changed since this session was saved, so the model is told this launch's shell and project folder";
      const b = open("boxed", { prompt: box, as: other }); // the box's shell tool is another
      expect(b.conversation.system).toBe(box.full);
      expect(b.conversation.messages).toEqual([prompt("hi"), said("Done.")]);
      expect(b.lines.map((l) => l.text)).toEqual(["Resumed: hi.", `${changed}, and its earlier replies are sent without their thinking.`]);
      expect(lines(file).at(-1)).toMatchObject({ t: "system", system: box.full, box: true, setup: LIVE_OFF });
      // As the session's first request under the box's tools writes them (choice 46), then its reply.
      b.conversation.transcript!.write({ t: "tools", tools: other });
      b.conversation.transcript!.write({ t: "message", message: prompt("again") });
      b.conversation.transcript!.write({ t: "message", message: said("Done again.", native) });
      b.release();
      // In the box again, its prompt worded otherwise, the folder typed in other letters for one: nothing more is written
      // or said, the tools line neither, and only the first reply goes without its thinking.
      const again = open("boxed", { prompt: { setup: LIVE_OFF, full: "Box prompt for C:\\OTHER\\CASE." }, as: other });
      expect(again.conversation.system).toBe(box.full);
      expect(again.conversation.messages).toEqual([prompt("hi"), said("Done."), prompt("again"), said("Done again.", native)]);
      expect(again.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
      again.release();
      expect(lines(file).filter((l) => l.t === "system")).toHaveLength(1);
      // The same setting as saved, its prompt worded otherwise, keeps the saved prompt; a reply without thinking loses none.
      const same = open("unthought", { prompt: { setup: OFF, full: "Other words." } });
      expect(same.conversation.system).toBe("Saved prompt.");
      same.release();
      const plain = open("unthought", { prompt: box });
      expect(plain.lines.map((l) => l.text)).toEqual(["Resumed: hi.", `${changed}.`]);
      expect(plain.conversation.system).toBe(box.full);
    });

    // System prompt plan, Task 6 (choice 2 (c)): the whole setup is compared, the box's mode and network included, git
    // not (decision 12); a change the sandbox setting's line does not fit says the setup changed.
    const SETUP_CHANGED =
      "The sandbox's setup has changed since this session was saved, so the model is told this launch's setup";
    const SETUP_UNKNOWN =
      "This session was saved before Tachikoma recorded the sandbox's mode and network, so the model is told this " +
      "launch's setup";
    const SANDBOX_CHANGED =
      "The sandbox setting has changed since this session was saved, so the model is told this launch's shell and " +
      "project folder";
    const chat = (first: object) => [first, message(prompt("hi")), message(said("Done."))];

    it("rebuilds the prompt of a session saved under another network or mode, saying the setup changed, once", () => {
      const cases: [string, Setup, Setup][] = [
        ["network", LIVE_OFF, LIVE_ON],
        ["mode", LIVE_ON, COPY_ON],
      ];
      for (const [id, was, now] of cases) {
        const file = saved(dir, id, chat({ ...start(id), box: true, setup: was }));
        const p = { setup: now, full: `Box prompt, ${id}.` };
        const o = open(id, { prompt: p });
        expect(o.conversation.system).toBe(p.full);
        expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi.", `${SETUP_CHANGED}.`]);
        expect(lines(file).at(-1)).toMatchObject({ t: "system", system: p.full, box: true, setup: now });
        o.release();
        const again = open(id, { prompt: p });
        expect(again.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
        again.release();
        expect(lines(file).filter((l) => l.t === "system")).toHaveLength(1);
      }
    });

    // 8d plan, step 27 (Q21): memory on or off at this launch is a second cause of a rebuilt prompt, kept apart from
    // the setup: whether the saved prompt holds the memory line. Memory alone says the tools line, and only when
    // thinking was left out; with the setup too, the setup's own line alone.
    describe("and memory", () => {
      const withLine = `Saved prompt.\n\n${MEMORY_LINE}`;
      const ON = { setup: OFF, full: withLine };
      const CHANGED =
        "The tools have changed since this session was saved, so its earlier replies are sent without their thinking.";
      const search = { name: "memory_search", description: "Searches.", inputSchema: { type: "object" } };
      const remembering: ToolSpec[] = [...tools, search];
      const systems = (file: string) => lines(file).filter((l) => l.t === "system");

      it("gives a session saved without the memory line, resumed with memory on, it and the tools line, once", () => {
        const file = saved(dir, "mem-on", [start("mem-on"), message(prompt("hi")), message(said("Done.", native))]);
        const o = open("mem-on", { prompt: ON, as: remembering });
        expect(o.conversation.system).toBe(withLine);
        expect(o.conversation.messages).toEqual([prompt("hi"), said("Done.")]);
        expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi.", CHANGED]);
        expect(lines(file).at(-1)).toMatchObject({ t: "system", system: withLine, box: false, setup: OFF });
        o.release();
        const again = open("mem-on", { prompt: ON, as: remembering });
        expect(again.conversation.system).toBe(withLine);
        expect(again.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
        again.release();
        expect(systems(file)).toHaveLength(1);
      });

      it("takes the line away with the tools from a session saved with it, resumed with memory off, once", () => {
        const first = { ...start("mem-off", { tools: remembering }), system: withLine };
        const file = saved(dir, "mem-off", [first, message(prompt("hi")), message(said("Done.", native))]);
        const o = open("mem-off");
        expect(o.conversation.system).toBe("Saved prompt.");
        expect(o.conversation.messages).toEqual([prompt("hi"), said("Done.")]);
        expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi.", CHANGED]);
        o.release();
        const again = open("mem-off");
        expect(again.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
        again.release();
        expect(systems(file)).toEqual([expect.objectContaining({ system: "Saved prompt.", setup: OFF })]);
      });

      it("rebuilds the prompt of a session with no Anthropic reply when memory changed, saying nothing", () => {
        const file = saved(dir, "mem-plain", chat(start("mem-plain")));
        const o = open("mem-plain", { prompt: ON, as: remembering });
        expect(o.conversation.system).toBe(withLine);
        expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
        o.release();
        expect(systems(file)).toEqual([expect.objectContaining({ system: withLine })]);
      });

      it("says only the setup's own line when the setup and memory both changed", () => {
        saved(dir, "mem-box", [start("mem-box"), message(prompt("hi")), message(said("Done.", native))]);
        const box = { setup: LIVE_OFF, full: `Box prompt.\n\n${MEMORY_LINE}` };
        const o = open("mem-box", { prompt: box, as: remembering });
        expect(o.conversation.system).toBe(box.full);
        expect(o.lines.map((l) => l.text)).toEqual([
          "Resumed: hi.",
          `${SANDBOX_CHANGED}, and its earlier replies are sent without their thinking.`,
        ]);
      });

      it("keeps the saved prompt untouched and says nothing when memory is the way it was saved", () => {
        const first = { ...start("mem-same", { tools: remembering }), system: withLine };
        const file = saved(dir, "mem-same", [first, message(prompt("hi")), message(said("Done.", native))]);
        const o = open("mem-same", { prompt: { setup: OFF, full: `Other words.\n\n${MEMORY_LINE}` }, as: remembering });
        expect(o.conversation.system).toBe(withLine);
        expect(o.conversation.messages).toEqual([prompt("hi"), said("Done.", native)]);
        expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
        o.release();
        expect(systems(file)).toEqual([]);
      });
    });

    // Release 12a plan, step 26 (A20): the -p line, W58, present on one side only is a third cause of this launch's
    // prompt, so a window never sends it and a -p run always does. For it alone the tools line is said only when a
    // reply's thinking was left out and Tachikoma's own tools as saved differ from this launch's; no new words.
    describe("and the -p line", () => {
      const W58 =
        "This run is unattended: nobody will read or answer a question before it ends, so make reasonable choices " +
        "yourself and say in your reply what you chose.";
      const unattended = `Saved prompt.\n${W58}`;
      const PRINT = { setup: OFF, full: unattended }; // a -p launch's prompt
      const WINDOW = { setup: OFF, full: "Window words." }; // a window's, worded otherwise than the saved one
      const CHANGED =
        "The tools have changed since this session was saved, so its earlier replies are sent without their thinking.";
      const systems = (file: string) => lines(file).filter((l) => l.t === "system");
      const texts = (o: Opened) => o.lines.map((l) => l.text);
      // A -p run's session saved after this release, its prompt holding W58, its reply with thinking when `thought`.
      const printed = (id: string, under = tools, thought = false) =>
        saved(dir, id, [{ ...start(id, { print: true, tools: under }), system: unattended }, message(prompt("hi")),
          message(thought ? said("Done.", native) : said("Done."))]);
      // The tools each kind of launch offers, the shell tools the real ones: under -p the shell tool's description
      // holds W59.
      const launchTools = async (headless: boolean) => {
        const ctx = await tempContext();
        const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub",
          tools: [], ctx });
        return [...tools, ...shellTools(tasks, { shell: "bash", headless }).map((t) => t.spec)];
      };

      it("opens a -p run's session in a window under the window's prompt, without W58, writing its system line", () => {
        const file = printed("w58-to-window");
        const o = open("w58-to-window", { prompt: WINDOW });
        expect([o.built, o.conversation.system, texts(o)]).toEqual([true, "Window words.", ["Resumed: hi."]]);
        expect(systems(file)).toEqual([expect.objectContaining({ system: "Window words.", box: false, setup: OFF })]);
      });

      it("continues a window's session under -p with this launch's prompt, holding W58, writing its system " +
        "line", () => {
        const file = saved(dir, "w58-to-print", chat(start("w58-to-print")));
        const o = open("w58-to-print", { prompt: PRINT, interactive: false });
        expect([o.built, o.conversation.system, texts(o)]).toEqual([true, unattended, ["Resumed: hi."]]);
        expect(systems(file)).toEqual([expect.objectContaining({ system: unattended, box: false, setup: OFF })]);
      });

      it("gives a -p run's session saved before this release this launch's prompt under -p, and keeps its own in a " +
        "window", () => {
        saved(dir, "w58-old-print", chat(start("w58-old-print", { print: true })));
        saved(dir, "w58-old-window", chat(start("w58-old-window", { print: true })));
        const p = open("w58-old-print", { prompt: PRINT, interactive: false });
        expect([p.built, p.conversation.system]).toEqual([true, unattended]);
        const w = open("w58-old-window", { prompt: WINDOW });
        expect([w.built, w.conversation.system, texts(w)]).toEqual([false, "Saved prompt.", ["Resumed: hi."]]);
      });

      it("keeps the saved prompt and the thinking, saying nothing new, for two launches of the same kind", () => {
        const pFile = printed("w58-same-print", tools, true);
        const wFile = saved(dir, "w58-same-window", [start("w58-same-window"), message(prompt("hi")),
          message(said("Done.", native))]);
        const p = open("w58-same-print", { prompt: { setup: OFF, full: `Other words.\n${W58}` }, interactive: false });
        const w = open("w58-same-window", { prompt: WINDOW });
        const kept = [prompt("hi"), said("Done.", native)];
        expect([p.built, p.conversation.system, p.conversation.messages, texts(p)]).toEqual([false, unattended, kept,
          ["Resumed: hi."]]);
        expect([w.built, w.conversation.system, w.conversation.messages, texts(w)]).toEqual([false, "Saved prompt.",
          kept, ["Resumed: hi."]]);
        expect([systems(pFile), systems(wFile)]).toEqual([[], []]);
      });

      it("gives a rewind's two reads the window's prompt for a conversation saved under -p, and the saved one for a " +
        "window's", () => {
        const pFile = saved(dir, "w58-rw-print", [{ ...start("w58-rw-print", { print: true }), system: unattended },
          { ...message(prompt("one")), n: 1 }, message(said("Done."))]);
        const wFile = saved(dir, "w58-rw-window", [start("w58-rw-window"), { ...message(prompt("one")), n: 1 },
          message(said("Done."))]);
        const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, WINDOW);
        const t = (file: string, id: string) => new Transcript(file, sessionPaths(dir, id).pictures);
        const reread = (file: string, id: string) => {
          const c = w.reread(t(file, id));
          if ("reason" in c) throw new Error(c.reason);
          return c.system;
        };
        expect(w.rewindPrompt(t(pFile, "w58-rw-print"), 1)).toEqual({ system: "Window words.", setup: OFF });
        expect(w.rewindPrompt(t(wFile, "w58-rw-window"), 1)).toBeUndefined();
        expect([reread(pFile, "w58-rw-print"), reread(wFile, "w58-rw-window")]).toEqual(["Window words.",
          "Saved prompt."]);
      });

      it("says the tools line moving between -p and a window, either way, when a reply's thinking was left out and " +
        "the tools differ", async () => {
        const [print, window] = [await launchTools(true), await launchTools(false)];
        printed("w58-said-window", print, true);
        saved(dir, "w58-said-print", [start("w58-said-print", { tools: window }), message(prompt("hi")),
          message(said("Done.", native))]);
        const toWindow = open("w58-said-window", { as: window });
        const toPrint = open("w58-said-print", { prompt: PRINT, as: print, interactive: false });
        // The tools saved and this launch's do differ, so the line is true.
        expect([toWindow.conversation.tools, toPrint.conversation.tools]).toEqual([print, window]);
        expect(print).not.toEqual(window);
        for (const o of [toWindow, toPrint]) {
          expect(o.conversation.messages).toEqual([prompt("hi"), said("Done.")]);
          expect(texts(o)).toEqual(["Resumed: hi.", CHANGED]);
        }
      });

      // A fixture: the prompts differ by W58 alone and the tool lists are made equal, which no real launch gives.
      it("leaves the thinking out and says nothing when the prompts differ by W58 alone and the tools are the " +
        "same", () => {
        printed("w58-alone", tools, true);
        const o = open("w58-alone", { prompt: WINDOW });
        expect([o.conversation.system, o.conversation.messages, texts(o)]).toEqual(["Window words.",
          [prompt("hi"), said("Done.")], ["Resumed: hi."]]);
      });

      it("says only the setup's own line when the setup changed too", () => {
        printed("w58-box", tools, true);
        const o = open("w58-box", { prompt: { setup: LIVE_OFF, full: "Box prompt." }, as: other });
        expect([o.conversation.system, texts(o)]).toEqual(["Box prompt.",
          ["Resumed: hi.", `${SANDBOX_CHANGED}, and its earlier replies are sent without their thinking.`]]);
      });

      it("says the tools line as memory alone does when the memory line changed too, the tools the same", () => {
        printed("w58-memory", tools, true);
        const o = open("w58-memory", { prompt: { setup: OFF, full: `Window words.\n\n${MEMORY_LINE}` } });
        expect([o.conversation.messages, texts(o)]).toEqual([[prompt("hi"), said("Done.")], ["Resumed: hi.", CHANGED]]);
      });
    });

    // Release 8e plan, step 15 (Q26; Codex round 2, point 10): the opening hands out whether the session got this launch's
    // prompt, just built, so the launch fires InstructionsLoaded only then: never by comparing prompt texts or looking for
    // the rebuilt line, which a change of the memory line alone does not say.
    it("says whether the session got this launch's prompt: no for the same setup, yes for another, and yes for the memory line alone", () => {
      for (const id of ["q26-same", "q26-box", "q26-memory"]) saved(dir, id, chat(start(id)));
      const same = open("q26-same", { prompt: { setup: OFF, full: "Other words." } });
      expect([same.built, same.conversation.system]).toEqual([false, "Saved prompt."]);
      const box = open("q26-box", { prompt: { setup: LIVE_OFF, full: "Box prompt." } });
      expect([box.built, box.conversation.system]).toEqual([true, "Box prompt."]);
      const memory = open("q26-memory", { prompt: { setup: OFF, full: `Saved prompt.\n\n${MEMORY_LINE}` } });
      expect([memory.built, memory.conversation.system]).toEqual([true, `Saved prompt.\n\n${MEMORY_LINE}`]);
      expect(memory.lines.map((l) => l.text)).toEqual(["Resumed: hi."]); // no rebuilt line
    });

    it("rebuilds the prompt of a session saved in the sandbox before the setup was recorded, saying why", () => {
      const inBox = saved(dir, "oldbox", chat({ ...start("oldbox"), box: true }));
      saved(dir, "oldhost", chat({ ...start("oldhost"), box: true }));
      const o = open("oldbox", { prompt: { setup: LIVE_OFF, full: "Box prompt." } });
      expect(o.conversation.system).toBe("Box prompt.");
      expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi.", `${SETUP_UNKNOWN}.`]);
      expect(lines(inBox).at(-1)).toMatchObject({ t: "system", system: "Box prompt.", box: true, setup: LIVE_OFF });
      // Opened with no sandbox: the sandbox setting's line.
      const host = open("oldhost", { prompt: { setup: OFF, full: "Host prompt." } });
      expect(host.conversation.system).toBe("Host prompt.");
      expect(host.lines.map((l) => l.text)).toEqual(["Resumed: hi.", `${SANDBOX_CHANGED}.`]);
    });

    it("keeps the prompt of a session saved with no sandbox before the setup was recorded, opened with none", () => {
      for (const [id, first] of [["oldoff", { ...start("oldoff"), box: false }], ["nobox", start("nobox")]] as const) {
        const file = saved(dir, id, chat(first));
        const o = open(id, { prompt: { setup: OFF, full: "Other words." } });
        expect(o.conversation.system).toBe("Saved prompt.");
        expect(o.lines.map((l) => l.text)).toEqual(["Resumed: hi."]);
        o.release();
        expect(lines(file).filter((l) => l.t === "system")).toHaveLength(0);
      }
    });

    // What the model was told goes with the conversation, for the notes (Task 7): the start line's date and setup and
    // each note since, or for an older session its sandbox setting alone.
    it("gives the conversation what the model was told, as the transcript reads it", () => {
      const text = "This note is from Tachikoma, not the user: today's date is now 2026-11-18.";
      const note = { type: "text", text, from: "note", note: { date: "2026-11-18" } };
      const noted = { t: "message", at, message: { role: "user", parts: [{ type: "text", text: "hi" }, note] } };
      const told = (id: string) => {
        const r = readTranscript(sessionPaths(dir, id).file, sessionPaths(dir, id).pictures);
        if ("problem" in r) throw new Error(r.problem);
        return r.told;
      };
      saved(dir, "recorded", [{ ...start("recorded"), box: true, date: "2026-11-17", setup: LIVE_OFF }, noted]);
      saved(dir, "legacy", chat(start("legacy")));
      expect(told("recorded")).toEqual({ date: "2026-11-18", setup: LIVE_OFF });
      const recorded = open("recorded", { prompt: { setup: LIVE_OFF, full: "Box." } });
      expect(recorded.conversation.told).toEqual(told("recorded"));
      expect(told("legacy")).toEqual({ setup: { sandbox: "off" } });
      expect(open("legacy").conversation.told).toEqual(told("legacy"));
    });

    // Release 9 plan, step 3: the prompts' numbers go with the conversation, and the next typed prompt is numbered after
    // the highest number in the file, a prompt line's or a turn line's.
    it("gives the conversation its prompts' numbers, and numbers the next prompt after the highest in its file", async () => {
      const numbered = (words: string, n?: number) => ({ ...message(prompt(words)), ...(n !== undefined && { n }) });
      saved(dir, "numbered", [start("numbered"), numbered("one"), message(said("Done.")), numbered("two", 4), message(said("Done.")),
        { t: "turn", at, n: 6 }]);
      const o = open("numbered");
      expect(o.conversation.prompts).toEqual(["one", "two"]);
      expect(o.conversation.numbers).toEqual([1, 4]);
      const session = new Session({ lead: new FakeProvider("a", [reply("ok")]), tools: [], system: o.conversation.system, ctx: await tempContext(),
        bus: new Bus() });
      session.load(o.conversation);
      expect(session.numbers).toEqual([1, 4]);
      await session.send("three");
      expect(session.numbers).toEqual([1, 4, 7]);
      const last = lines(sessionPaths(dir, "numbered").file).filter((l) => l.t === "message" && l.message.role === "user").at(-1);
      expect(last).toMatchObject({ n: 7, message: prompt("three") });
    });

    // The review of step 3, fix 3: a crash tears the line of prompt 2, which held its number alone; the resumed session
    // never numbers a prompt 2 again.
    it("numbers the next prompt after one whose line a crash tore, its number written nowhere else", async () => {
      saved(dir, "torn-number", [start("torn-number"), { ...message(prompt("one")), n: 1 }, message(said("Done."))]);
      const first = open("torn-number");
      const live = new Session({ lead: new FakeProvider("a", [reply("ok")]), tools: [], system: first.conversation.system,
        ctx: await tempContext(), bus: new Bus() });
      live.load(first.conversation);
      await live.send(`two ${"x".repeat(300)}`);
      first.release();
      // The window died writing prompt 2's line: only its first 80 characters reached the disk.
      const file = sessionPaths(dir, "torn-number").file;
      const text = read(file);
      const line = text.indexOf('{"t":"message","at":', text.indexOf('"Done."'));
      writeFileSync(file, text.slice(0, line + 80));
      const again = open("torn-number");
      expect(again.conversation.prompts).toEqual(["one"]);
      const resumed = new Session({ lead: new FakeProvider("a", [reply("ok")]), tools: [], system: again.conversation.system,
        ctx: await tempContext(), bus: new Bus() });
      resumed.load(again.conversation);
      await resumed.send("three");
      expect(resumed.numbers).toEqual([1, 3]);
      const r = readTranscript(file, sessionPaths(dir, "torn-number").pictures);
      expect("problem" in r ? r : r.accepted.map(({ n, words }) => `${n} ${words}`)).toEqual(["1 one", "3 three"]);
    });

    // Release 9 plan, step 5: a rewind writes one line, and the window's session takes the conversation the file reads back,
    // as a resume builds it (WindowSessions), so the live window and a resume send the same next request.
    describe("a rewind", () => {
      // A lead that answers every request and keeps what each was sent: the system prompt, the messages and the tools.
      const keeping = () => {
        const seen: { system: string; messages: Message[]; tools: ToolSpec[] }[] = [];
        const lead: Provider = {
          id: "fake:a",
          complete: async (req) => (seen.push({ system: req.system, messages: structuredClone(req.messages), tools: req.tools }), reply("ok")),
        };
        return { seen, lead };
      };
      // The window's session as cli.tsx makes it, the file opened as the launch opens it under `prompt`.
      const windowOn = async (id: string, prompt: { setup: Setup; full: string } = SAVED) => {
        const o = open(id, { prompt });
        const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, prompt, o);
        const { seen, lead } = keeping();
        const session = new Session({ lead, tools: [], system: o.conversation.system, ctx: await tempContext(), bus: new Bus(),
          rewinding: w });
        session.load(o.conversation);
        return { o, session, seen };
      };

      it("takes the conversation the file reads back, and sends the next request a quit and resume of the file would", async () => {
        const file = saved(dir, "rw-live", [start("rw-live")]);
        const live = await windowOn("rw-live");
        for (const words of ["one", "two", "three"]) await live.session.send(words);
        expect(live.session.rewind(2)).toBe("done");
        const r = readTranscript(file, sessionPaths(dir, "rw-live").pictures);
        if ("problem" in r) throw new Error(r.problem);
        expect([live.session.messages, live.session.prompts, live.session.numbers]).toEqual([r.messages, r.prompts, r.numbers]);
        expect(live.session.prompts).toEqual(["one"]);
        // Quit, and the file resumed in a new window.
        live.o.release();
        const again = await windowOn("rw-live");
        await again.session.send("four");
        await live.session.send("four");
        expect(live.seen.at(-1)).toEqual(again.seen.at(-1));
        expect(live.seen.at(-1)!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      });

      // Assumption 18: the window's prompt goes inside the one line, and no system line follows it.
      it("puts the window's prompt inside the one line when the conversation left was under another setup, as a fresh resume then reads it", async () => {
        const file = saved(dir, "rw-box", [start("rw-box"), { ...message(prompt("one")), n: 1 }, message(said("Done."))]);
        const box = { setup: LIVE_OFF, full: "Box prompt." };
        const live = await windowOn("rw-box", box);
        expect(lines(file).at(-1)).toMatchObject({ t: "system", system: "Box prompt." }); // the resume's
        await live.session.send("two");
        await live.session.send("three");
        // To a prompt typed after the resume: the box's prompt is already the conversation's.
        let before = lines(file).length;
        expect(live.session.rewind(3)).toBe("done");
        expect(lines(file).slice(before)).toEqual([{ t: "rewound", at: expect.any(String), n: 3 }]);
        // To one before it: the line holds the window's prompt and setup.
        before = lines(file).length;
        expect(live.session.rewind(1)).toBe("done");
        expect(lines(file).slice(before)).toEqual([{ t: "rewound", at: expect.any(String), n: 1, system: "Box prompt.", setup: LIVE_OFF }]);
        expect([live.session.system, live.session.messages]).toEqual(["Box prompt.", []]);
        live.o.release();
        const again = open("rw-box", { prompt: box });
        expect(again.conversation.system).toBe(live.session.system);
        expect(lines(file)).toHaveLength(before + 1); // the resume wrote no system line
      });

      // Q14's line holds the reader's own reason, not its whole sentence; a problem worded otherwise is given whole
      // (step 5's review).
      it("gives the reason a file could not be read back for, or the whole problem when it names none", () => {
        const file = path.join(dir, "rw-broken.jsonl");
        writeFileSync(file, "not a start line\n");
        const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED);
        expect(w.reread(new Transcript(file, sessionPaths(dir, "rw-broken").pictures))).toEqual({ reason: "its first line is missing or damaged" });
        const odd = "C:\\Program Files (x86)\\s.jsonl";
        expect(unreadReason(`${odd} could not be read as a session (EBUSY: resource busy or locked, open '${odd}').`)).toBe(
          `EBUSY: resource busy or locked, open '${odd}'`,
        );
        expect(unreadReason("The disk went away.")).toBe("The disk went away.");
      });
    });

    // Release 9 plan, step 15 (Q17 (a)): a combined restore cut off before its rewound line is said once, at the next
    // opening, apart from the opened session's ordinary lines, and marked said by `shown`.
    describe("an interrupted restore", () => {
      // The window's session as cli.tsx makes it, over a project of its own holding a.txt and b.txt, its file copies
      // taken in "off"; each of its two prompts has the lead write both files.
      const twoPrompts = async (id: string) => {
        const file = saved(dir, id, [start(id)]);
        const o = open(id);
        const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED, o);
        const ctx = await tempContext();
        const [a, b] = ["a.txt", "b.txt"].map((f) => path.join(ctx.root, f)) as [string, string];
        writeFileSync(a, "a0");
        writeFileSync(b, "b0");
        const writes = (k: number) => [
          callTool(`a${k}`, "write_file", { path: "a.txt", content: `a${k}` }),
          callTool(`b${k}`, "write_file", { path: "b.txt", content: `b${k}` }),
          reply("done"),
        ];
        const session = new Session({ lead: new FakeProvider("a", [...writes(1), ...writes(2)]), tools: [writeFileTool], system: o.conversation.system,
          ctx, bus: new Bus(), rewinding: w, copies: "off", checkpoints: new Checkpoints(ctx.workspace, "off") });
        session.load(o.conversation);
        await session.send("one");
        await session.send("two");
        return { file, o, w, session, a, b, real: [realpathSync.native(a), realpathSync.native(b)] as [string, string] };
      };
      // Restore code and conversation to before prompt 2, the run stopped after the first of the two files, as a crash
      // stops it; then the restoring line it left, and the notice an opening says for it.
      const interrupted = async (c: Awaited<ReturnType<typeof twoPrompts>>) => {
        const crash = { between: () => Promise.reject(new Error("the power went")) };
        await expect(c.session.restoreBoth(2, async () => true, undefined, crash)).rejects.toThrow("the power went");
        const line = lines(c.file).find((l) => l.t === "restoring") as { id: string; folder: string };
        return { ...line, notice: REWIND_WORDS.interrupted(2, c.real, line.folder) };
      };

      it("names both files and the restore's own folder at the next opening, apart from its lines, which does not rewind; the folder holds the first file's safety copy", async () => {
        const c = await twoPrompts("ir-one");
        const r = await interrupted(c);
        expect([readFileSync(c.a, "utf8"), readFileSync(c.b, "utf8")]).toEqual(["a1", "b2"]);
        c.o.release();
        const again = open("ir-one");
        expect(r.folder).toBe(path.join(dir, "ir-one", RESTORES, r.id));
        expect(again.interrupted).toEqual([r.notice]);
        expect(again.lines.map((l) => l.text)).toEqual(["Resumed: one."]);
        expect(again.conversation.prompts).toEqual(["one", "two"]);
        expect(readFileSync(path.join(r.folder, "1"), "utf8")).toBe("a2");
        expect(read(path.join(r.folder, "files.jsonl"))).toContain(JSON.stringify(c.real[0]));
      });

      it("says it at the next opening until it is shown, then not again, and a conversation-only rewind after it does not silence it", async () => {
        const c = await twoPrompts("ir-once");
        const r = await interrupted(c);
        expect(c.session.rewind(1)).toBe("done");
        c.o.release();
        open("ir-once").release(); // opened, but not shown
        const first = open("ir-once");
        expect(first.interrupted).toEqual([r.notice]);
        first.shown();
        expect(lines(c.file).at(-1)).toEqual({ t: "restore-reported", at: expect.any(String), id: r.id });
        first.release();
        expect(open("ir-once").interrupted).toEqual([]);
      });

      it("says it once in a --fork-session copy made after it, naming the original session's folder, the original still saying it", async () => {
        const c = await twoPrompts("ir-fork");
        const r = await interrupted(c);
        c.o.release();
        const fork = open("ir-fork", { fork: true });
        expect(fork.interrupted).toEqual([r.notice]);
        fork.shown();
        fork.release();
        expect(open(fork.conversation.id).interrupted).toEqual([]);
        expect(open("ir-fork").interrupted).toEqual([r.notice]);
      });

      it("gives /branch's copy the notice apart from its lines, and its shown writes the restore-reported line with no prompt sent and without lost()", async () => {
        const c = await twoPrompts("ir-branch");
        const r = await interrupted(c);
        const copy = c.w.branch("ir-branch", "fake:a", "side");
        if ("problem" in copy) throw new Error(copy.problem);
        onTestFinished(copy.release);
        expect(copy.interrupted).toEqual([r.notice]);
        expect(copy.lines.map((l) => l.text)).not.toContain(r.notice);
        const lost = vi.spyOn(c.w, "lost");
        c.w.switched(copy);
        const before = lines(copy.conversation.transcript!.file);
        copy.shown();
        expect(lines(copy.conversation.transcript!.file)).toEqual([...before, { t: "restore-reported", at: expect.any(String), id: r.id }]);
        expect(lost).not.toHaveBeenCalled();
        expect(lines(c.file).some((l) => l.t === "restore-reported")).toBe(false); // the original's is its own
      });

      // Release 9 plan, step 18's review (the user's choice): a --fork-session copy, or /branch's, tidies the
      // original's leftovers in this place too, as its notice names the original's restore; a session opened as it is,
      // its own.
      it("clears the original's leftovers in this place too for a copy given the original, and only its own otherwise", async () => {
        const ctx = await tempContext();
        const staged = path.join(ctx.root, "a.txt.tachikoma-restore.1.0123abcd.tmp");
        const folder = path.join(dir, "ir-tidy", RESTORES, "r1");
        const flight = path.join(folder, "in-flight.jsonl");
        const restoring = { t: "restoring", at, id: "r1", n: 2, files: [path.join(ctx.root, "a.txt")], folder };
        saved(dir, "ir-tidy", [start("ir-tidy"), message(prompt("one")), message(said("Done.")), message(prompt("two")), restoring]);
        writeFileSync(staged, "new");
        mkdirSync(folder, { recursive: true });
        writeFileSync(flight, `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [] })}\n`);
        const ends = () => readFileSync(flight, "utf8").trim().split("\n").map((l) => JSON.parse(l).t);
        const fork = open("ir-tidy", { fork: true });
        expect(fork.interrupted).toHaveLength(1);
        // Not given the original: the copy's own folder only, which holds no restores.
        await tidyOpened(fork, { dir, place: "off", workspace: ctx.workspace })!.ended;
        expect([existsSync(staged), ends()]).toEqual([true, ["start"]]);
        // Another place's record is not this one's.
        await tidyOpened(fork, { dir, place: "live", workspace: ctx.workspace, original: "ir-tidy" })!.ended;
        expect([existsSync(staged), ends()]).toEqual([true, ["start"]]);
        await tidyOpened(fork, { dir, place: "off", workspace: ctx.workspace, original: "ir-tidy" })!.ended;
        expect([existsSync(staged), ends()]).toEqual([false, ["start", "end"]]);
        // No notice, no clean-up.
        fork.shown();
        fork.release();
        expect(tidyOpened(open(fork.conversation.id), { dir, place: "off", workspace: ctx.workspace, original: "ir-tidy" })).toBeUndefined();
      });

      // An interrupted restore of `id`'s with a swap in flight in "off", its staged leftover in a project of its own,
      // and a copy of it, as --fork-session makes one.
      const forked = async (id: string) => {
        const ctx = await tempContext();
        const staged = path.join(ctx.root, "a.txt.tachikoma-restore.1.0123abcd.tmp");
        const folder = path.join(dir, id, RESTORES, "r1");
        const flight = path.join(folder, "in-flight.jsonl");
        const restoring = { t: "restoring", at, id: "r1", n: 2, files: [path.join(ctx.root, "a.txt")], folder };
        saved(dir, id, [start(id), message(prompt("one")), message(said("Done.")), message(prompt("two")), restoring]);
        writeFileSync(staged, "new");
        mkdirSync(folder, { recursive: true });
        writeFileSync(flight, `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [] })}\n`);
        const ends = () => readFileSync(flight, "utf8").trim().split("\n").map((l) => JSON.parse(l).t);
        return { ctx, staged, ends, fork: open(id, { fork: true }) };
      };

      // Step 18's round 3 re-check (the user's choice): the launch's --fork-session copy holds no lock on the original,
      // so it tidies the original only under the original's lock, and leaves it to a window that holds it.
      it("tidies a --fork-session copy's original only under the original's lock, letting it go after, and not while another holds it", async () => {
        const f = await forked("ir-locked");
        const other = openSession(dir, "ir-locked")!; // another window's
        await tidyOpened(f.fork, { dir, place: "off", workspace: f.ctx.workspace, original: "ir-locked", lock: true })!.ended;
        expect([existsSync(f.staged), f.ends()]).toEqual([true, ["start"]]);
        other.release();
        await tidyOpened(f.fork, { dir, place: "off", workspace: f.ctx.workspace, original: "ir-locked", lock: true })!.ended;
        expect([existsSync(f.staged), f.ends()]).toEqual([false, ["start", "end"]]);
        const again = openSession(dir, "ir-locked"); // the tidy-up's lock let go
        expect(again).not.toBeNull();
        again!.release();
      });

      // Step 18's round 3 re-check (the user's choice): a folder already being tidied in this window is not tidied a
      // second time at once; the running clean-up is reused.
      it("reuses a clean-up of the same folder still running in this window, so one runs per record", async () => {
        const f = await forked("ir-twice");
        let unstaged = 0;
        let go!: () => void;
        const held = new Promise<void>((resolve) => (go = resolve));
        const unstage = f.ctx.workspace.unstage.bind(f.ctx.workspace);
        f.ctx.workspace.unstage = async (...args) => {
          unstaged++;
          await held;
          return unstage(...args);
        };
        const running = new Map();
        const o = { dir, place: "off", workspace: f.ctx.workspace, original: "ir-twice", running };
        const first = tidyOpened(f.fork, o)!;
        await vi.waitFor(() => expect(unstaged).toBe(1));
        const second = tidyOpened(f.fork, o)!;
        let done = false;
        void second.ended.then(() => (done = true));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect([unstaged, done]).toEqual([1, false]); // the second waits for the first's, starting none
        go();
        await Promise.all([first.ended, second.ended]);
        expect([unstaged, existsSync(f.staged), f.ends()]).toEqual([1, false, ["start", "end"]]);
        expect(running.size).toBe(0); // each let go once it ended
      });

      // Release 12b plan, step 17's review (answers 36 and 38): the clean-up runs inside the project folder's merge lock
      // Restore code takes, as a Restore under way in another window cannot be told from a crash's leftovers. The lock
      // held by another process, as a file holding a running process's id that is not this one.
      const heldLock = (root: string) => {
        const data = tempDir("tachi-tidy-lock-");
        const file = mergeLockFile(root, data);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, String(process.ppid)); // running, and not this process
        const said: string[] = [];
        const locked = <T,>(fn: () => Promise<T>, signal?: AbortSignal) =>
          inMergeLock(root, fn, { data, say: (line) => said.push(line), ...(signal && { signal }) });
        return { file, said, locked };
      };

      it("waits for the folder's merge lock another process holds, removing nothing and saying W78, then clears the leftover once it is let go", async () => {
        const f = await forked("ir-merge-lock");
        const lock = heldLock(f.ctx.root);
        const tidy = tidyOpened(f.fork, { dir, place: "off", workspace: f.ctx.workspace, original: "ir-merge-lock", locked: lock.locked })!;
        await vi.waitFor(() => expect(lock.said).toEqual([mergeUnderWay(f.ctx.root)]));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect([existsSync(f.staged), f.ends()]).toEqual([true, ["start"]]);
        unlinkSync(lock.file);
        await tidy.ended;
        expect([existsSync(f.staged), f.ends()]).toEqual([false, ["start", "end"]]);
      });

      it("ends quietly when stopped while it waits for the merge lock, leaving the leftover for a later run", async () => {
        const f = await forked("ir-merge-stop");
        const lock = heldLock(f.ctx.root);
        const tidy = tidyOpened(f.fork, { dir, place: "off", workspace: f.ctx.workspace, original: "ir-merge-stop", locked: lock.locked })!;
        await vi.waitFor(() => expect(lock.said).toHaveLength(1));
        tidy.stop();
        const ended = await tidy.ended.then(() => "resolved", (err: unknown) => `rejected: ${String(err)}`);
        expect([ended, existsSync(f.staged), f.ends()]).toEqual(["resolved", true, ["start"]]);
        unlinkSync(lock.file);
      });

      // Q21 (a): a line that lost its line break was not saved.
      it("gives no notice for a restoring line left without its line break, and gives one, with no rewind, for a rewound line so left", () => {
        const restoring = { t: "restoring", at, id: "r1", n: 2, files: ["a.txt"], folder: "F1" };
        const two = [start("ir-torn"), message(prompt("one")), message(said("Done.")), message(prompt("two")), message(said("Done."))];
        const file = saved(dir, "ir-torn", two);
        appendFileSync(file, JSON.stringify(restoring));
        const torn = open("ir-torn");
        expect(torn.interrupted).toEqual([]);
        torn.release();
        const kept = saved(dir, "ir-unrewound", [...two, restoring]);
        appendFileSync(kept, JSON.stringify({ t: "rewound", at, n: 2, id: "r1" }));
        const unrewound = open("ir-unrewound");
        expect(unrewound.interrupted).toEqual([REWIND_WORDS.interrupted(2, ["a.txt"], "F1")]);
        expect(unrewound.conversation.prompts).toEqual(["one", "two"]);
      });
    });

    // System prompt plan, Task 7: a resumed conversation's first request, by a lead session as cli.tsx makes it, given
    // the launch's setup `now` and today's date; the notes it sent.
    const TODAY = "2026-11-17";
    const host = { root: "C:\\proj", platform: "win32" } as const;
    const sendAfter = async (o: Opened, now: Setup, today = TODAY) => {
      const lead = new FakeProvider("a", [reply("ok")]);
      const session = new Session({
        lead, tools: [], system: o.conversation.system, ctx: await tempContext(), bus: new Bus(),
        setup: { now: () => now, today: () => today, root: host.root, platform: host.platform },
      });
      session.load(o.conversation);
      await session.send("next");
      return lead.seen[0]!.at(-1)!.parts.flatMap((p) => (p.type === "text" && p.from === "note" ? [p.text] : []));
    };
    // A session saved with this change, its start line recording today's date and `setup`.
    const savedOn = (id: string, setup: Setup) =>
      saved(dir, id, chat({ ...start(id), box: setup.sandbox !== "off", date: TODAY, setup }));
    const inBox = { setup: LIVE_ON, full: "Box prompt." };

    it("tells a conversation resumed under another setup of it in its next request, until one has", async () => {
      const file = savedOn("moved", OFF);
      open("moved", { prompt: inBox }).release(); // closed without a prompt
      const again = open("moved", { prompt: inBox });
      expect(lines(file).filter((l) => l.t === "system")).toHaveLength(1);
      expect(await sendAfter(again, LIVE_ON)).toEqual([setupNote(OFF, LIVE_ON, host)]);
      again.release();
      // Told once sent: the note's message is saved, as the session wrote it through the conversation's transcript.
      expect(await sendAfter(open("moved", { prompt: inBox }), LIVE_ON)).toEqual([]);
    });

    // Release 9 plan, step 6's review, fix 3 (the user's choice (a)): a summarized line that takes away the setup note sent
    // after a resume under another setup counts it as not told, so the next request sends it again; the conversation a
    // rewind or Summarize takes in place (reread) and a fresh resume agree.
    it("sends the setup note again once a summary takes away the one sent after a resume under another setup", async () => {
      const file = savedOn("moved-summed", OFF);
      const first = open("moved-summed", { prompt: inBox });
      expect(await sendAfter(first, LIVE_ON)).toEqual([setupNote(OFF, LIVE_ON, host)]);
      first.release();
      const summary: Message = { role: "user", parts: [{ type: "text", text: "the summary" }] };
      appendFileSync(file, `${JSON.stringify({ t: "summarized", at, side: "from", n: 2, message: summary })}\n`);
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, inBox);
      const live = w.reread(new Transcript(file, sessionPaths(dir, "moved-summed").pictures));
      if ("reason" in live) throw new Error(live.reason);
      const again = open("moved-summed", { prompt: inBox });
      expect(lines(file).filter((l) => l.t === "system")).toHaveLength(1);
      expect([live.messages, live.system, live.told]).toEqual([again.conversation.messages, again.conversation.system, again.conversation.told]);
      expect(again.conversation.told?.setup).toEqual(OFF);
      expect(await sendAfter(again, LIVE_ON)).toEqual([setupNote(OFF, LIVE_ON, host)]);
    });

    it("sends no setup note to a conversation resumed under its first setup again", async () => {
      const file = savedOn("back", OFF);
      open("back", { prompt: inBox }).release();
      const back = open("back", { prompt: { setup: OFF, full: "Host prompt." } });
      expect(lines(file).filter((l) => l.t === "system")).toHaveLength(2);
      expect(back.lines.map((l) => l.text)).toEqual(["Resumed: hi.", `${SANDBOX_CHANGED}.`]);
      expect(await sendAfter(back, OFF)).toEqual([]);
    });

    it("tells a conversation resumed a day later of the date", async () => {
      savedOn("later", OFF);
      const later = await sendAfter(open("later", { prompt: SAVED }), OFF, "2026-11-18");
      expect(later).toEqual(["This note is from Tachikoma, not the user: today's date is now 2026-11-18."]);
    });

    // System prompt plan, Task 8: /clear's prompt is built with that day's date, which its start line records, so the
    // new conversation's first request needs no date note.
    it("sends no date note after a /clear on a later day, the new prompt having the date", async () => {
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED);
      const fresh = w.fresh("fake:a", { system: "Fresh prompt of 2026-11-18.", date: "2026-11-18" });
      onTestFinished(fresh.release);
      expect(await sendAfter(fresh, OFF, "2026-11-18")).toEqual([]);
    });

    it("tells a conversation saved before this change of the date, and of the setup as far as known", async () => {
      const date = "This note is from Tachikoma, not the user: today's date is now 2026-11-17."; // never told
      saved(dir, "notedoff", chat({ ...start("notedoff"), box: false }));
      expect(await sendAfter(open("notedoff", { prompt: SAVED }), OFF)).toEqual([date]);
      saved(dir, "notedbox", chat({ ...start("notedbox"), box: true }));
      saved(dir, "notedhost", chat({ ...start("notedhost"), box: true }));
      const live: Setup = { sandbox: "live", network: "off", git: "none" };
      expect(await sendAfter(open("notedbox", { prompt: { setup: live, full: "Box prompt." } }), live)).toEqual([
        date,
        "This note is from Tachikoma, not the user: this session was resumed, its earlier sandbox setup was not " +
          "recorded, and the system prompt was replaced with one for this setup. The sandbox is now a live link to " +
          "the project. The project is not a git repository. Shell commands cannot reach the web now.",
      ]);
      expect(await sendAfter(open("notedhost", { prompt: { setup: OFF, full: "Host prompt." } }), OFF)).toEqual([
        date,
        "This note is from Tachikoma, not the user: this session was resumed under another setup, and the system " +
          "prompt was replaced with one for this setup. Commands now run with PowerShell in C:\\proj; earlier they " +
          "ran with bash in /work. The project is not a git repository. Shell commands can reach the web now. " +
          "Earlier replies about the setup were right under the system prompt they were made with.",
      ]);
    });

    // Release 8a final review (user, 2026-11-07: "Becomes normal"): a -p run opened in the window leaves no mark when
    // opened with -p again, and becomes a session as any other in the window, marked once.
    it("makes a -p run opened in the window a session as any other, in -c and the list", () => {
      const d = folder();
      const file = saved(d, "p1", talk("p1", "one", { print: true }));
      const s = openSaved(d, "p1", { fork: false });
      if ("problem" in s) throw new Error(s.problem);
      resumed(s, { tools, lead: "fake:a", prompt: SAVED, interactive: false }).release();
      expect(listSessions(d, { print: false })).toEqual([]);
      for (const _ of [1, 2]) {
        const w = openSaved(d, "p1", { fork: false });
        if ("problem" in w) throw new Error(w.problem);
        resumed(w, { tools, lead: "fake:a", prompt: SAVED, interactive: true }).release();
      }
      expect(lines(file).filter((l) => l.t === "interactive")).toHaveLength(1);
      expect(listSessions(d, { print: false })).toMatchObject([{ id: "p1", print: false }]);
      expect(chooseSession(d, { continue: true, print: false, terminal: true })).toEqual({ id: "p1" });
    });

    it("tells the model once of each subagent that had not finished, and gives a crash's unanswered call its result", () => {
      const call: Message = { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "delegate", input: { task: "look" } }] };
      const subagent = { t: "subagent", at, id: "t1", description: "look around", file: "t1.jsonl" };
      saved(dir, "crashed", [start("crashed"), message(prompt("go")), message(call), subagent]);
      const o = open("crashed");
      expect(o.lost).toEqual(["Subagent t1 (look around) had not finished when the session ended; its answer was lost."]);
      const result = { type: "tool_result", callId: "c1", output: expect.stringMatching(/^Outcome unknown: /), isError: true };
      expect(o.conversation.messages.at(-1)!.parts[0]).toMatchObject(result);
      expect(o.conversation.nextTask).toBe(2);
      // Not told yet: a resume left before the next request reports it again.
      o.release();
      const again = open("crashed");
      expect(again.lost).toHaveLength(1);
      again.reported();
      expect(lines(path.join(dir, "crashed", "subagents", "t1.jsonl"))).toMatchObject([{ t: "ended", state: "lost" }]);
      again.release();
      expect(open("crashed").lost).toEqual([]);
    });

    // A subagent's id from the file names its file only when it is one Tasks gives, t and a number.
    it("writes the lost line into no file outside the subagents folder", () => {
      const subagent = { t: "subagent", at, id: "../planted", description: "not one", file: "x.jsonl" };
      saved(dir, "strange", [start("strange"), message(prompt("go")), message(said("Done.")), subagent]);
      const o = open("strange");
      o.reported();
      expect(readdirSync(dir)).not.toContain("strange");
      expect(readdirSync(dir).filter((n) => n.startsWith("planted"))).toEqual([]);
    });

    // Background commands plan, choice 15 (design, "Resume"): a command that had not ended is reported once, as an
    // unfinished subagent is, its `command-ended` line written into the session's own transcript once it has been told.
    describe("a background command that had not ended", () => {
      const command = (id: string, text: string) => ({ t: "command", at, id, command: text });
      const notEnded = (id: string, text: string) => `Command ${id} (${text}) had not ended when the session ended; it is not running in this session.`;
      const endings = (file: string) => lines(file).filter((l) => l.t === "command-ended");

      it("is told the model once, cut as a first line cuts a command, and one that ended is not", () => {
        const long = "x".repeat(1_200);
        const file = saved(dir, "running", [
          ...talk("running", "go"),
          command("t1", "npm test"),
          { t: "command-ended", at, id: "t1", state: "done" },
          command("t2", "npm run dev"),
          command("t3", long),
        ]);
        const o = open("running");
        expect(o.lost).toEqual([notEnded("t2", "npm run dev"), notEnded("t3", `${"x".repeat(1_000)}… [+200 chars]`)]);
        expect(o.conversation.nextTask).toBe(4);
        // Not told yet: a resume left before the next request reports them again.
        o.release();
        const again = open("running");
        expect(again.lost).toHaveLength(2);
        again.reported();
        expect(endings(file)).toMatchObject([{ id: "t1", state: "done" }, { id: "t2", state: "lost" }, { id: "t3", state: "lost" }]);
        again.release();
        expect(open("running").lost).toEqual([]);
      });

      // A command's id names no file, only a line in the session's own transcript, so even one Tasks never gives is marked.
      it("marks a command whose id Tasks never gives, so it too is told only once", () => {
        const file = saved(dir, "oddid", [...talk("oddid", "go"), command("odd", "npm run dev")]);
        const o = open("oddid");
        expect(o.lost).toEqual([notEnded("odd", "npm run dev")]);
        o.reported();
        expect(endings(file)).toMatchObject([{ id: "odd", state: "lost" }]);
        o.release();
        expect(open("oddid").lost).toEqual([]);
      });

      // --fork-session's copy holds the command line, so it is told there once; the original keeps its own to tell.
      it("is told once in a --fork-session copy, which marks it there and not in the original", () => {
        const original = saved(dir, "forkcmd", [...talk("forkcmd", "go"), command("t1", "npm run dev")]);
        const fork = open("forkcmd", { fork: true });
        expect(fork.lost).toEqual([notEnded("t1", "npm run dev")]);
        fork.reported();
        expect(endings(fork.conversation.transcript!.file)).toMatchObject([{ id: "t1", state: "lost" }]);
        fork.release();
        expect(open(fork.conversation.id).lost).toEqual([]);
        expect(endings(original)).toEqual([]);
        expect(open("forkcmd").lost).toEqual([notEnded("t1", "npm run dev")]);
      });

      // /branch's copy, as WindowSessions hands its lost lines out.
      it("is told once in /branch's copy, which marks it there and not in the original", () => {
        const original = saved(dir, "branchcmd", [...talk("branchcmd", "go"), command("t1", "npm run dev")]);
        const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED);
        onTestFinished(() => w.release());
        const next = w.branch("branchcmd", "fake:a", "a branch");
        if ("problem" in next) throw new Error(next.problem);
        w.switched(next);
        expect(w.lost()).toEqual([notEnded("t1", "npm run dev")]);
        expect(w.lost()).toEqual([]);
        expect(endings(next.conversation.transcript!.file)).toMatchObject([{ id: "t1", state: "lost" }]);
        expect(endings(original)).toEqual([]);
      });

      // Codex's review of release 12b (answers.md, answer 130): the window's switch is told, so the lead's places among
      // kept writer copies follow the conversation (cli.tsx; writer.ts, leadKept).
      it("tells the window's switch to the session it opened", () => {
        saved(dir, "switchcmd", talk("switchcmd", "go"));
        const told: string[] = [];
        const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED, undefined, undefined, undefined, (next) => void told.push(next.conversation.id));
        onTestFinished(() => w.release());
        const next = w.branch("switchcmd", "fake:a", "a branch");
        if ("problem" in next) throw new Error(next.problem);
        expect(told).toEqual([]);
        w.switched(next);
        expect(told).toEqual([next.conversation.id]);
      });

      // Design, "Resume": an old "Started t2" in the history never names new work, so stop_task t2 finds no task t2.
      it("leaves its id to no new command, so stop_task answers that there is no such task", async () => {
        const input = { command: "npm run dev", background: true };
        const call: Message = { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "shell", input }] };
        const result: Message = { role: "user", parts: [{ type: "tool_result", callId: "c1", output: "Started t2 in the background.", isError: false }] };
        const subagent = { t: "subagent", at, id: "t1", description: "look around", file: "t1.jsonl" };
        const history = [message(prompt("go")), subagent, message(call), command("t2", "npm run dev"), message(result), message(said("Done."))];
        saved(dir, "started", [start("started"), ...history]);
        const o = open("started");
        const ctx = await tempContext();
        const executor: Executor = {
          exec: () => Promise.reject(new Error("exec is not used here")),
          start: () => standInRun(new Promise(() => {})),
        };
        const tasks = new Tasks({ bus: new Bus(), max: 8, worker: () => new FakeProvider("w", []), system: "sub", tools: [], ctx: { ...ctx, executor } });
        onTestFinished(() => void tasks.stop());
        tasks.from(o.conversation.nextTask); // as Session.load does
        const shell = shellTools(tasks, { shell: "PowerShell", headless: false });
        const use = (name: string, input: unknown) => shell.find((t) => t.spec.name === name)!.run(input, { ...ctx, executor });
        expect(await use("shell", { command: "npm run dev", background: true })).toBe("Started t3 in the background.");
        expect(await use("stop_task", { id: "t2" })).toBe("No task t2.");
      });
    });

    it("refuses a session it cannot read, in the approved line, leaving no lock or copy behind, a copy it made removed", () => {
      const names = () => readdirSync(dir).sort();
      for (const [id, text, why] of [
        ["broken", "not a start line\n", "its first line is missing or damaged"],
        ["odd", '{"t":"odd"}\n', "its first line is missing or damaged"],
      ] as const) {
        const file = path.join(dir, `${id}.jsonl`);
        writeFileSync(file, text);
        const problem = `${file} could not be read as a session (${why}).`;
        const before = names();
        expect(openSaved(dir, id, { fork: false })).toEqual({ problem });
        expect(openSaved(dir, id, { fork: true })).toEqual({ problem }); // "odd" is copied, then read, then removed
        expect(names()).toEqual(before);
      }
    });

    it("takes the copy's lock before writing it, a copy whose lock is held being no copy", () => {
      const file = saved(dir, "lockfirst", talk("lockfirst", "hi"));
      const held = openSession(dir, "lockfirst-copy");
      onTestFinished(() => held?.release());
      const problem = `${file} could not be copied (its lock could not be taken).`;
      expect(openSaved(dir, "lockfirst", { fork: true, copy: "lockfirst-copy" })).toEqual({ problem });
      expect(readdirSync(dir)).not.toContain("lockfirst-copy.jsonl");
    });

    // The failure is a file standing where the copy's folder goes, under the copy's id the test gives.
    it("says a copy it cannot make could not be copied, leaving none of it behind", () => {
      const file = saved(dir, "pics", talk("pics", "hi"));
      mkdirSync(path.join(dir, "pics", "pictures"), { recursive: true });
      writeFileSync(path.join(dir, "pics-copy"), "in the copy's folder's place");
      const got = openSaved(dir, "pics", { fork: true, copy: "pics-copy" });
      expect(got).toEqual({ problem: expect.stringMatching(/ could not be copied \(EEXIST: .+\)\.$/) });
      expect((got as { problem: string }).problem.startsWith(`${file} could not be copied (`)).toBe(true);
      expect(names()).not.toContain("pics-copy.jsonl");
      expect(read(path.join(dir, "pics-copy"))).toBe("in the copy's folder's place"); // not the copy's own, so kept
      expect(names()).not.toContain("pics-copy.lock");
      function names() {
        return readdirSync(dir);
      }
    });
  });

  // Release 8a plan, choice 3 (user, 2026-11-06: "Re-read, reuse launch's answer"): a shortening's prompt reads the
  // instruction files again, a file outside the project going in only as the launch's question answered for it.
  it("reads the instruction files again, outside ones only as the launch's question answered for them", async () => {
    const own = tempDir("tachi-clilib-instr-");
    const [home, root, outside] = [path.join(own, "home"), path.join(own, "project"), path.join(own, "outside")];
    for (const d of [home, root, outside]) mkdirSync(d);
    writeFileSync(path.join(outside, "allowed.md"), "allowed words");
    writeFileSync(path.join(outside, "new.md"), "new words");
    writeFileSync(path.join(root, "CLAUDE.md"), "first words\n@../outside/allowed.md\n");
    const where = { root, home, top: root };
    const asked = new Map<string, boolean>();
    const launch = await readInstructions(where, async (reached) => {
      for (const r of reached) asked.set(r.path, true);
      return true;
    });
    expect(launch.text).toContain("allowed words");
    writeFileSync(path.join(root, "CLAUDE.md"), "second words\n@../outside/allowed.md\n");
    const again = systemAgain((date) => `The base of ${date}.`, where, asked);
    let text = (await again("2026-11-18")).system;
    expect(text.startsWith("The base of 2026-11-18.\n\n")).toBe(true);
    expect(text).toContain("second words");
    expect(text).toContain("allowed words");
    writeFileSync(path.join(root, "CLAUDE.md"), "third words\n@../outside/new.md\n");
    text = (await again("2026-11-18")).system;
    expect(text).toContain("third words");
    expect(text).not.toContain("new words");
    const all = systemAgain(() => "The base.", where, "all");
    expect((await all("2026-11-18")).system).toContain("new words"); // never mode reads them, as at launch
  });

  // Release 8e plan, step 15: the files read again come back beside the text, for InstructionsLoaded to be sent once the
  // text is the conversation's prompt; those left out are not among them.
  it("hands back the instruction files read again beside the prompt, those left out not among them", async () => {
    const own = tempDir("tachi-clilib-instr-");
    const [home, root, outside] = [path.join(own, "home"), path.join(own, "project"), path.join(own, "outside")];
    for (const d of [home, root, outside]) mkdirSync(d);
    writeFileSync(path.join(outside, "new.md"), "new words");
    writeFileSync(path.join(root, "a.md"), "a words");
    writeFileSync(path.join(root, "CLAUDE.md"), "@a.md @../outside/new.md\n");
    const where = { root, home, top: root };
    const claude = { path: path.join(root, "CLAUDE.md"), size: 25, type: "Project" };
    const a = { path: path.join(root, "a.md"), size: 7, type: "Project", parent: claude.path };
    expect((await systemAgain(() => "The base.", where, new Map())("2026-11-18")).files).toEqual([claude, a]);
    const all = await systemAgain(() => "The base.", where, "all")("2026-11-18");
    expect(all.files).toEqual([claude, a, { path: path.join(outside, "new.md"), size: 9, type: "Project", parent: claude.path }]);
  });

  describe("newSaved", () => {
    const begin = { project: "p", lead: "fake:a", version: "0.8.0", system: "New prompt.", tools };
    const recorded = { date: "2026-11-17", setup: OFF }; // system prompt plan, Task 6

    it("writes the start line and the name, then takes the lock", () => {
      const o = newSaved(dir, { ...begin, ...recorded, id: "fresh", print: true }, "my name");
      onTestFinished(o.release);
      expect(o.conversation).toMatchObject({ id: "fresh", system: "New prompt.", messages: [], prompts: [], calls: [], nextPicture: 1, nextTask: 1 });
      expect(o.conversation.told).toEqual(recorded);
      expect(o.conversation.transcript!.failed).toBeNull();
      const lines = read(path.join(dir, "fresh.jsonl")).trim().split("\n").map((l) => JSON.parse(l));
      const first = { t: "start", v: 1, id: "fresh", lead: "fake:a", print: true, system: "New prompt.", box: false };
      expect(lines).toMatchObject([{ ...first, ...recorded, tools }, { t: "name", name: "my name" }]);
      expect(read(path.join(dir, "fresh.lock"))).toBe(String(process.pid));
    });

    // Release 8e plan, step 15: a new session always has the prompt just built, so the launch fires InstructionsLoaded.
    it("says a new session got the prompt just built", () => {
      const o = newSaved(dir, { ...begin, ...recorded, id: "fresh-built", print: true });
      onTestFinished(o.release);
      expect(o.built).toBe(true);
    });

    it("goes on unsaved, taking no lock, when a file stands where the sessions folder should be", () => {
      const blocked = path.join(folder(), "sessions");
      writeFileSync(blocked, "not a folder");
      const o = newSaved(blocked, { ...begin, ...recorded, id: "fresh", print: false });
      expect(o.conversation.transcript!.failed).not.toBeNull();
      expect(read(blocked)).toBe("not a folder");
    });

    // Release 13a plan, step 14: a loop does not start without its session's lock, so whether it was taken is said.
    it("says whether the session's lock was taken", () => {
      const o = newSaved(dir, { ...begin, ...recorded, id: "fresh-locked", print: true });
      onTestFinished(o.release);
      expect([o.locked, o.conversation.transcript!.failed]).toEqual([true, null]);
      writeFileSync(path.join(dir, "fresh-held.lock"), String(process.ppid)); // running, and not this process
      const other = newSaved(dir, { ...begin, ...recorded, id: "fresh-held", print: true });
      onTestFinished(other.release);
      expect([other.locked, other.conversation.transcript!.failed]).toEqual([false, null]);
      const blocked = path.join(folder(), "sessions");
      writeFileSync(blocked, "not a folder");
      const unsaved = newSaved(blocked, { ...begin, ...recorded, id: "fresh", print: true });
      expect([unsaved.locked, unsaved.conversation.transcript!.failed]).toEqual([false, expect.any(String)]);
    });
  });

  // Release 8a plan, Task 7: the window's session, which /clear, /resume and /branch switch. Its lost lines are handed
  // out once and then marked reported; switching lets the last session's lock go and drops its lost lines unsaid.
  describe("WindowSessions", () => {
    const lost = (id: string) => [start(id), message(prompt("go")), { t: "subagent", at, id: "t1", description: "find x", file: "t1.jsonl" }];
    const lines = (file: string) => read(file).trim().split("\n").map((l) => JSON.parse(l));
    const marked = (id: string) => existsSync(path.join(dir, id, "subagents", "t1.jsonl"));
    const opened = (id: string) => {
      const s = openSaved(dir, id, { fork: false });
      if ("problem" in s) throw new Error(s.problem);
      return resumed(s, { tools, lead: "fake:a", prompt: SAVED, interactive: true });
    };

    it("hands out the open session's lost lines once, then marks them reported", () => {
      saved(dir, "w1", lost("w1"));
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED, opened("w1"));
      onTestFinished(() => w.release());
      expect(w.lost()).toEqual(["Subagent t1 (find x) had not finished when the session ended; its answer was lost."]);
      expect(marked("w1")).toBe(true);
      expect(w.lost()).toEqual([]);
    });

    it("lets the last session go on a switch, its lost lines dropped and never marked, and starts a fresh one", () => {
      saved(dir, "w2", lost("w2"));
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED, opened("w2"));
      onTestFinished(() => w.release());
      const next = w.fresh("fake:b", { system: "Fresh prompt.", date: "2026-11-18", setup: LIVE_ON });
      w.switched(next);
      expect(w.lost()).toEqual([]);
      expect(marked("w2")).toBe(false);
      const lock = openSession(dir, "w2"); // free for another window now
      expect(lock).not.toBeNull();
      lock!.release();
      expect(openSession(dir, next.conversation.id)).toBeNull(); // the new one's held
      // The fresh prompt's date and setup, not the window's (system prompt plan, Task 8).
      const fresh = { t: "start", project: top, lead: "fake:b", print: false, system: "Fresh prompt.", tools };
      const recorded = { date: "2026-11-18", setup: LIVE_ON, box: true };
      expect(lines(next.conversation.transcript!.file)).toMatchObject([{ ...fresh, ...recorded }]);
    });

    it("opens /resume's pick under the launch's sandbox setting and prompt, as the launch opens one", () => {
      const file = saved(dir, "w4", talk("w4", "one"));
      const boxed = { setup: LIVE_OFF, full: "Box prompt." };
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, boxed);
      const next = w.resume("w4", (saved) => saved);
      if ("problem" in next) throw new Error(next.problem);
      onTestFinished(next.release);
      expect(next.conversation.system).toBe("Box prompt.");
      expect(lines(file).at(-1)).toMatchObject({ t: "system", system: "Box prompt.", box: true, setup: LIVE_OFF });
      const fresh = w.fresh("fake:a", { system: "Fresh prompt.", date: "2026-11-18" }); // no setup: the window's
      onTestFinished(fresh.release);
      const first = { t: "start", system: "Fresh prompt.", date: "2026-11-18", box: true, setup: LIVE_OFF };
      expect(lines(fresh.conversation.transcript!.file)[0]).toMatchObject(first);
    });

    it("branches a copy of a session under its name, leaving the original as it was", () => {
      const file = saved(dir, "w3", talk("w3", "one"));
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED);
      const copy = w.branch("w3", "fake:a", "side");
      if ("problem" in copy) throw new Error(copy.problem);
      onTestFinished(copy.release);
      expect(copy.conversation.id).not.toBe("w3");
      expect(copy.conversation.messages).toEqual([prompt("one"), said("Done.")]);
      expect(lines(copy.conversation.transcript!.file).at(-1)).toMatchObject({ t: "name", name: "side" });
      expect(read(file)).toBe(talk("w3", "one").map((l) => `${JSON.stringify(l)}\n`).join(""));
    });

    // Release 9 plan, step 8: /branch's copy leaves the file copies out and says so in a line of its own, before its name.
    it("branches a copy without the file copies, the safety copies or the copies-incomplete file, with a copies-incomplete line", () => {
      saved(dir, "w5", talk("w5", "one"));
      const own = path.join(dir, "w5");
      for (const folder of ["pictures", "subagents", "checkpoints", path.join("restores", "r1")]) mkdirSync(path.join(own, folder), { recursive: true });
      writeFileSync(path.join(own, "copies-incomplete"), "1");
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED);
      const copy = w.branch("w5", "fake:a", "side");
      if ("problem" in copy) throw new Error(copy.problem);
      onTestFinished(copy.release);
      expect(readdirSync(path.join(dir, copy.conversation.id)).sort()).toEqual(["pictures", "subagents"]);
      const file = copy.conversation.transcript!.file;
      expect(lines(file).slice(3).map((l) => l.t)).toEqual(["copies-incomplete", "name"]);
      const r = readTranscript(file, sessionPaths(dir, copy.conversation.id).pictures);
      if ("problem" in r) throw new Error(r.problem);
      expect(r.incomplete).toEqual([{ at: 3, branch: true }]);
    });

    // Release 11 plan, step 16 (2b item 39): the tools a session opens with are the ones offered when it is opened,
    // which the search service changes during the window, not a list fixed at launch.
    const searchCode: ToolSpec =
      { name: "SearchCode", description: "Finds files by meaning.", inputSchema: { type: "object" } };
    const native = { provider: "anthropic", content: [{ type: "thinking", thinking: "hm", signature: "x" }] };
    const changed =
      "The tools have changed since this session was saved, so its earlier replies are sent without their thinking.";
    const thought = (id: string, under = tools) =>
      saved(dir, id, [start(id, { tools: under }), message(prompt("hi")), message(said("Done.", native))]);
    const linesOf = (o: Opened | { problem: string }) => {
      if ("problem" in o) throw new Error(o.problem);
      o.release();
      return o.lines.map((l) => l.text);
    };

    it("opens /clear's, /resume's and /branch's session with the tools offered at that moment", () => {
      thought("w6");
      let now = tools;
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => now }, SAVED);
      expect(linesOf(w.resume("w6", (s) => s))).toEqual(["Resumed: hi."]);
      expect(linesOf(w.branch("w6", "fake:a", "side"))).toEqual(["Resumed: side."]);
      now = [...tools, searchCode];
      const fresh = w.fresh("fake:a", { system: "Fresh prompt.", date: "2026-11-18" });
      onTestFinished(fresh.release);
      const first = lines(fresh.conversation.transcript!.file)[0];
      expect(first).toMatchObject({ t: "start", tools: [...tools, searchCode] });
      expect(linesOf(w.resume("w6", (s) => s))).toEqual(["Resumed: hi.", changed]);
      expect(linesOf(w.branch("w6", "fake:a", "side"))).toEqual(["Resumed: side.", changed]);
    });

    it("resumes a session saved with SearchCode with no line while it is offered, and the line while withheld", () => {
      thought("w7", [...tools, searchCode]);
      let now = [...tools, searchCode];
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => now }, SAVED);
      expect(linesOf(w.resume("w7", (s) => s))).toEqual(["Resumed: hi."]);
      now = tools;
      expect(linesOf(w.resume("w7", (s) => s))).toEqual(["Resumed: hi.", changed]);
    });
  });

  // Release 13a plan, step 14 (R4): a session with a loop record is opened only under the loop's lock, which the loop's
  // process, its resume and tachi review take too. The other process is tests/core/loopLock-child.ts, a real one.
  describe("a loop's session", { timeout: 30_000 }, () => {
    let loops: string;
    beforeAll(() => {
      loops = loopsDir(top, path.join(top, "data", "tachikoma"));
    });
    // A saved session that belongs to a loop: its record is there, whatever it says.
    const looped = (id: string, lines: object[] = talk(id, "one")) => {
      mkdirSync(recordFolder(loops, id), { recursive: true });
      writeFileSync(recordFile(recordFolder(loops, id)), "");
      return saved(dir, id, lines);
    };
    // A second process that tries the loop's lock once: "took", "busy" or "missing". It holds a lock it took until it is
    // ended, at the test's end at the latest.
    const other = async (mode: "take" | "make", id: string, what?: Holder["what"]) => {
      const go = path.join(folder(), "go");
      writeFileSync(go, "");
      const args = [path.resolve("tests/core/loopLock-child.ts"), mode, lockFolder(loops, id), go, ...(what ? [what] : [])];
      const child = spawn(process.execPath, ["--import", "tsx", ...args], { stdio: ["pipe", "pipe", "inherit"] });
      const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
      const end = async () => {
        child.kill("SIGKILL");
        await closed;
      };
      onTestFinished(end);
      let out = "";
      const answer = await new Promise<string>((resolve, reject) => {
        child.stdout.on("data", (d) => {
          const said = /^ready\r?\n(\w+)\r?\n/.exec((out += d));
          if (said) resolve(said[1]!);
        });
        void closed.then(() => reject(new Error(`the helper ended after saying "${out}"`)));
      });
      return { answer, pid: child.pid!, end };
    };
    // What a second process's try is told, the lock let go again.
    const tried = async (id: string) => {
      const { answer, end } = await other("take", id);
      await end();
      return answer;
    };
    const note = (id: string) => read(path.join(lockFolder(loops, id), "holder.json"));
    // The session's own lock held by another process, as a file holding a running process's id that is not this one.
    const held = (id: string) => writeFileSync(path.join(dir, `${id}.lock`), String(process.ppid));
    const must = <T extends object>(got: T | { problem: string }): T => {
      if ("problem" in got) throw new Error(got.problem);
      return got;
    };
    const window = (open?: Opened) => new WindowSessions(dir, { project: top, version: "0.8.0", tools: () => tools }, SAVED, open);

    it("is refused while another process holds the loop's lock, naming it, with nothing opened, mended or copied; then opens", async () => {
      const file = looped("lp-busy");
      appendFileSync(file, '{"t":"mess');
      const before = [readdirSync(dir).sort(), read(file)];
      const holder = await other("make", "lp-busy", "a running loop");
      expect(holder.answer).toBe("took");
      const problem = `That session belongs to a loop that is in use by process ${holder.pid} (a running loop).`;
      expect(openSaved(dir, "lp-busy", { fork: false })).toEqual({ problem });
      expect(window().resume("lp-busy", (lead) => lead)).toEqual({ problem });
      expect([readdirSync(dir).sort(), read(file)]).toEqual(before);
      await holder.end();
      const s = must(openSaved(dir, "lp-busy", { fork: false }));
      onTestFinished(s.release);
      expect([s.id, s.copied]).toEqual(["lp-busy", false]);
    });

    it("says another process has the loop when its holder left no note, before it tries the session's own lock", async () => {
      looped("lp-order");
      mkdirSync(path.join(dir, `lp-order.lock.${process.pid}`)); // the session's lock could not be taken
      expect((await other("make", "lp-order")).answer).toBe("took");
      expect(openSaved(dir, "lp-order", { fork: false })).toEqual({
        problem: "That session belongs to a loop that is in use by another Tachikoma process.",
      });
    });

    it("holds the loop's lock and says so in its note until it is let go, then empties the note, once only", async () => {
      looped("lp-free");
      const s = must(openSaved(dir, "lp-free", { fork: false }));
      onTestFinished(s.release);
      expect(readHolder(lockFolder(loops, "lp-free"))).toEqual({ pid: process.pid, what: "an open session" });
      expect(await tried("lp-free")).toBe("busy");
      s.release();
      expect(note("lp-free")).toBe("{}");
      const next = openSession(dir, "lp-free"); // the session's own lock let go too
      expect(next).not.toBeNull();
      next!.release();
      const later = await other("take", "lp-free", "a review");
      expect(later.answer).toBe("took");
      s.release();
      expect(readHolder(lockFolder(loops, "lp-free"))).toEqual({ pid: later.pid, what: "a review" });
    });

    it.each(["/clear", "/resume", "/branch", "close"])("is let go with its loop at the window's %s", async (how) => {
      const id = `lp-w${how.slice(1)}`;
      looped(id);
      saved(dir, `${id}-next`, talk(`${id}-next`, "two"));
      const w = window();
      w.switched(must(w.resume(id, (lead) => lead)));
      onTestFinished(() => w.release());
      expect(await tried(id)).toBe("busy");
      if (how === "/clear") w.switched(w.fresh("fake:a", { system: "Fresh prompt.", date: "2026-12-22" }));
      else if (how === "/resume") w.switched(must(w.resume(`${id}-next`, (lead) => lead)));
      else if (how === "/branch") w.switched(must(w.branch(id, "fake:a", "side")));
      else w.release();
      expect(note(id)).toBe("{}");
      expect(await tried(id)).toBe("took");
    });

    // The next process to take the loop then finds the session free, and has its own note left alone.
    it("lets its own lock go first, then empties the loop's note, then lets the loop go", () => {
      looped("lp-letgo");
      const s = must(openSaved(dir, "lp-letgo", { fork: false }));
      onTestFinished(s.release);
      const seen: unknown[] = [];
      calls.rename = (to) => {
        if (to !== path.join(lockFolder(loops, "lp-letgo"), "holder.json")) return;
        const loop = take(lockFolder(loops, "lp-letgo"));
        seen.push([existsSync(path.join(dir, "lp-letgo.lock")), typeof loop === "string" ? loop : "free"]);
        if (typeof loop !== "string") loop.release();
      };
      onTestFinished(() => void (calls.rename = () => {}));
      s.release();
      expect(seen).toEqual([[false, "busy"]]); // the note emptied once, the session free by then and the loop still held
      expect(note("lp-letgo")).toBe("{}");
    });

    it("is let go with its loop when /resume throws after opening it, so a second try in the window opens it", async () => {
      looped("lp-lead");
      const w = window();
      expect(() =>
        w.resume("lp-lead", () => {
          throw new Error("no lead");
        }),
      ).toThrow("no lead");
      expect(readdirSync(dir)).not.toContain("lp-lead.lock");
      expect(note("lp-lead")).toBe("{}");
      expect(await tried("lp-lead")).toBe("took");
      const next = must(w.resume("lp-lead", (lead) => lead));
      onTestFinished(next.release);
      expect(next.conversation.id).toBe("lp-lead");
    });

    it("leaves no copy's lock held when /branch throws after making the copy", () => {
      saved(dir, "lp-branchthrows", talk("lp-branchthrows", "one"));
      const locks = () => readdirSync(dir).filter((name) => name.endsWith(".lock"));
      const before = locks();
      const tools = () => {
        throw new Error("no tools");
      };
      const w = new WindowSessions(dir, { project: top, version: "0.8.0", tools }, SAVED);
      expect(() => w.branch("lp-branchthrows", "fake:a", "side")).toThrow("no tools");
      expect(locks()).toEqual(before);
    });

    // The copy is a session of its own, which belongs to no loop.
    it("is opened as a copy when only its own lock is held, the loop's let go", async () => {
      looped("lp-copy");
      held("lp-copy");
      const s = must(openSaved(dir, "lp-copy", { fork: false }));
      onTestFinished(s.release);
      expect(s.copied).toBe(true);
      expect(note("lp-copy")).toBe("{}");
      expect(await tried("lp-copy")).toBe("took");
    });

    it("is refused to the loop's own resume, with no copy made, when its own lock is held", async () => {
      const file = looped("lp-only");
      appendFileSync(file, '{"t":"mess');
      held("lp-only");
      const before = [readdirSync(dir).sort(), read(file)];
      expect(openSaved(dir, "lp-only", { fork: false, loop: "my loop" })).toEqual({
        problem: "Loop my loop cannot be carried on now: its saved session is open in another Tachikoma process.",
      });
      expect([readdirSync(dir).sort(), read(file)]).toEqual(before);
      expect(await tried("lp-only")).toBe("missing"); // the loop's lock is the resume's own to take
    });

    it("opens for the loop's own resume, mended, under the loop's lock that process holds, which stays its own", async () => {
      const file = looped("lp-own");
      appendFileSync(file, '{"t":"mess');
      const lock = makeAndTake(lockFolder(loops, "lp-own")) as OsLock;
      onTestFinished(lock.release);
      writeHolder(lockFolder(loops, "lp-own"), "a running loop");
      const s = must(openSaved(dir, "lp-own", { fork: false, loop: "lp-own" }));
      onTestFinished(s.release);
      expect([s.id, s.copied]).toEqual(["lp-own", false]);
      expect(read(file)).toMatch(/"mess\n\{"t":"cut-short","at":"[^"]*"\}\n$/);
      s.release();
      expect(readHolder(lockFolder(loops, "lp-own"))).toEqual({ pid: process.pid, what: "a running loop" });
      expect(await tried("lp-own")).toBe("busy");
    });

    describe("a failed opening lets the loop go", () => {
      const letGo = async (id: string) => {
        expect(note(id)).toBe("{}");
        expect(await tried(id)).toBe("took");
      };

      it("when the session cannot be read", async () => {
        const file = looped("lp-unread");
        writeFileSync(file, `not a start line\n${JSON.stringify(message(prompt("one")))}\n`);
        const problem = `${file} could not be read as a session (its first line is missing or damaged).`;
        expect(openSaved(dir, "lp-unread", { fork: false })).toEqual({ problem });
        expect(readdirSync(dir)).not.toContain("lp-unread.lock");
        await letGo("lp-unread");
      });

      it("when the session's own lock cannot be taken, its file's place being unusable", async () => {
        const file = looped("lp-place");
        mkdirSync(path.join(dir, `lp-place.lock.${process.pid}`));
        const { problem } = openSaved(dir, "lp-place", { fork: false }) as { problem: string };
        expect(problem.startsWith(`${file} could not be read as a session (E`)).toBe(true);
        await letGo("lp-place");
      });

      it("when its own lock is held and the copy cannot be made", async () => {
        const file = looped("lp-nocopy");
        held("lp-nocopy");
        const lock = openSession(dir, "lp-nocopy-2");
        onTestFinished(() => lock?.release());
        const problem = `${file} could not be copied (its lock could not be taken).`;
        expect(openSaved(dir, "lp-nocopy", { fork: false, copy: "lp-nocopy-2" })).toEqual({ problem });
        await letGo("lp-nocopy");
      });

      it("when it throws", async () => {
        looped("lp-throws");
        const mend = vi.spyOn(Transcript.prototype, "mend").mockImplementation(() => {
          throw new Error("no memory left");
        });
        onTestFinished(() => mend.mockRestore());
        expect(() => openSaved(dir, "lp-throws", { fork: false })).toThrow("no memory left");
        expect(readdirSync(dir)).not.toContain("lp-throws.lock");
        await letGo("lp-throws");
      });
    });

    it("is not opened when the loop's lock cannot be tried, saying why, its own lock not taken", () => {
      const file = looped("lp-badlock");
      mkdirSync(path.join(lockFolder(loops, "lp-badlock"), "use.lock"), { recursive: true });
      expect(openSaved(dir, "lp-badlock", { fork: false })).toEqual({
        problem: `${file} could not be read as a session (unable to open database file).`,
      });
      expect(readdirSync(dir).filter((name) => name.startsWith("lp-badlock"))).toEqual(["lp-badlock.jsonl"]);
    });

    // An interrupted restore of a loop's session, with a swap in flight whose leftover the clean-up of its fork removes.
    const restoring = async (id: string) => {
      const ctx = await tempContext();
      const staged = path.join(ctx.root, "a.txt.tachikoma-restore.1.0123abcd.tmp");
      const own = path.join(dir, id, RESTORES, "r1");
      const line = { t: "restoring", at, id: "r1", n: 2, files: [path.join(ctx.root, "a.txt")], folder: own };
      looped(id, [start(id), message(prompt("one")), message(said("Done.")), message(prompt("two")), line]);
      writeFileSync(staged, "new");
      mkdirSync(own, { recursive: true });
      writeFileSync(path.join(own, "in-flight.jsonl"), `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [] })}\n`);
      return { staged, o: { dir, place: "off", workspace: ctx.workspace, original: id } };
    };

    it.each([
      ["--fork-session", { lock: true }],
      ["/branch", {}],
    ])("is copied by %s whoever holds its loop, its leftovers cleared only under the loop's lock", async (_, more) => {
      const id = "lock" in more ? "lp-fork" : "lp-branch";
      const { staged, o } = await restoring(id);
      const holder = await other("make", id, "a running loop");
      const s = must(openSaved(dir, id, { fork: true }));
      const fork = resumed(s, { tools, lead: "fake:a", prompt: SAVED, interactive: true });
      onTestFinished(fork.release);
      expect([s.id === id, s.copied]).toEqual([false, false]);
      await tidyOpened(fork, { ...o, ...more })!.ended;
      expect(existsSync(staged)).toBe(true);
      await holder.end();
      // While it runs, the loop is held.
      const unstage = o.workspace.unstage.bind(o.workspace);
      let during: string | undefined;
      o.workspace.unstage = async (...args) => {
        during = await tried(id);
        return unstage(...args);
      };
      await tidyOpened(fork, { ...o, ...more })!.ended;
      expect([during, existsSync(staged)]).toEqual(["busy", false]);
      expect(await tried(id)).toBe("took");
    });

    it("has its loop let go by a fork's clean-up that finds the session's own lock held", async () => {
      const { staged, o } = await restoring("lp-tidyheld");
      held("lp-tidyheld");
      const fork = resumed(must(openSaved(dir, "lp-tidyheld", { fork: true })), { tools, lead: "fake:a", prompt: SAVED, interactive: true });
      onTestFinished(fork.release);
      await tidyOpened(fork, { ...o, lock: true })!.ended;
      expect(existsSync(staged)).toBe(true);
      expect(await tried("lp-tidyheld")).toBe("took"); // its lock's file is there: the loop's was tried first
    });

    // Then it may be a loop's, so it is not taken for one that is not.
    describe("when the system will not say whether a loop's record is there", () => {
      const why = "EPERM: operation not permitted, stat";
      const unsaid = (id: string) => {
        calls.stat = (file) => {
          if (file.endsWith(path.join(id, "record.jsonl"))) throw new Error(why);
        };
        onTestFinished(() => void (calls.stat = () => {}));
      };

      it("is not opened, saying why, with nothing locked or copied", () => {
        const file = looped("lp-unsaid");
        const before = readdirSync(dir).sort();
        unsaid("lp-unsaid");
        expect(openSaved(dir, "lp-unsaid", { fork: false })).toEqual({ problem: `${file} could not be read as a session (${why}).` });
        expect(readdirSync(dir).sort()).toEqual(before);
        expect(existsSync(lockFolder(loops, "lp-unsaid"))).toBe(false);
      });

      it("is kept by the sweep, which says so", () => {
        const data = folder();
        const own = path.join(data, "sessions", "project");
        mkdirSync(own, { recursive: true });
        const file = saved(own, "lp-unswept", talk("lp-unswept", "one"), 31);
        unsaid("lp-unswept");
        expect(sweep(data, 30, new Date())).toEqual([`An old session could not be deleted: ${file} (${why}).`]);
        expect(readdirSync(own)).toEqual(["lp-unswept.jsonl"]);
      });

      it.each([
        ["--fork-session", { lock: true }],
        ["/branch", {}],
      ])("keeps its leftovers from the clean-up of a copy %s made", async (_, more) => {
        const id = "lock" in more ? "lp-unsaidfork" : "lp-unsaidbranch";
        const { staged, o } = await restoring(id);
        const fork = resumed(must(openSaved(dir, id, { fork: true })), { tools, lead: "fake:a", prompt: SAVED, interactive: true });
        onTestFinished(fork.release);
        unsaid(id);
        await tidyOpened(fork, { ...o, ...more })!.ended;
        expect(existsSync(staged)).toBe(true);
      });
    });

    // Release 13a, piece 34 of the plan of its part 2b: as when the folder was moved to another disk by a link, and that disk is
    // not connected for now. The session may then be a loop's, so it is not taken for one that is not.
    describe.each([
      ["the folder of loops", (data: string) => path.join(data, "loops")],
      ["the project's folder of loops", (data: string) => path.join(data, "loops", "project")],
    ])("when %s is a link whose place is away", (_what, at) => {
      // A data folder of its own, with a saved session of a loop, and the link; `back` brings the link's place back.
      const world = (lines: object[] = talk("lp-away", "one")) => {
        const data = folder();
        const [own, its] = [path.join(data, "sessions", "project"), recordFolder(path.join(data, "loops", "project"), "lp-away")];
        for (const f of [own, its]) mkdirSync(f, { recursive: true });
        writeFileSync(recordFile(its), "");
        const file = saved(own, "lp-away", lines);
        const [link, there, away] = [at(data), path.join(data, "there"), path.join(data, "away")];
        renameSync(link, away);
        symlinkSync(there, link, "junction");
        return { own, file, why: `ENOENT: no such file or directory, scandir '${link}'`, back: () => renameSync(away, there), lock: lockFolder(path.join(data, "loops", "project"), "lp-away") };
      };

      it("is not opened, by the launch or in a window, saying why, with nothing locked or copied, and opens once the place is back", () => {
        const w = world();
        const problem = `${w.file} could not be read as a session (${w.why}).`;
        expect(openSaved(w.own, "lp-away", { fork: false })).toEqual({ problem });
        const window = new WindowSessions(w.own, { project: top, version: "0.8.0", tools: () => tools }, SAVED);
        expect(window.resume("lp-away", (lead) => lead)).toEqual({ problem });
        expect(readdirSync(w.own)).toEqual(["lp-away.jsonl"]);
        w.back();
        const s = must(openSaved(w.own, "lp-away", { fork: false }));
        onTestFinished(s.release);
        expect([s.id, readHolder(w.lock)]).toEqual(["lp-away", { pid: process.pid, what: "an open session" }]);
      });

      it.each([
        ["--fork-session", { lock: true }],
        ["/branch", {}],
      ])("is copied by %s, its leftovers kept from the copy's clean-up until the place is back", async (_, more) => {
        const ctx = await tempContext();
        const staged = path.join(ctx.root, "a.txt.tachikoma-restore.1.0123abcd.tmp");
        const w = world([start("lp-away"), message(prompt("one")), message(said("Done.")), message(prompt("two")),
          { t: "restoring", at: "2026-11-06T00:00:00.000Z", id: "r1", n: 2, files: [path.join(ctx.root, "a.txt")], folder: "r1" }]);
        const own = path.join(w.own, "lp-away", RESTORES, "r1");
        writeFileSync(staged, "new");
        mkdirSync(own, { recursive: true });
        writeFileSync(path.join(own, "in-flight.jsonl"), `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [] })}\n`);
        const s = must(openSaved(w.own, "lp-away", { fork: true }));
        const fork = resumed(s, { tools, lead: "fake:a", prompt: SAVED, interactive: true });
        onTestFinished(fork.release);
        expect([s.id === "lp-away", s.copied]).toEqual([false, false]);
        const tidied = () => tidyOpened(fork, { dir: w.own, place: "off", workspace: ctx.workspace, original: "lp-away", ...more })!.ended;
        await tidied();
        expect(existsSync(staged)).toBe(true);
        w.back();
        await tidied();
        expect(existsSync(staged)).toBe(false);
      });
    });

    it("leaves a session with no loop as it was: nothing of a loop's is made by opening, copying, forking, tidying or sweeping it", async () => {
      const root = tempDir("tachi-clilib-noloop-");
      const data = path.join(root, "data");
      const own = sessionsDir(root, data);
      const begin = { project: root, lead: "fake:a", version: "0.8.0", system: "New prompt.", tools, print: false };
      newSaved(own, { ...begin, id: "plain", date: "2026-12-22", setup: OFF }).release();
      const line = { t: "restoring", at, id: "r1", n: 1, files: [path.join(root, "a.txt")], folder: path.join(own, "plain", RESTORES, "r1") };
      saved(own, "plain", [...talk("plain", "one"), line]);
      const open = must(openSaved(own, "plain", { fork: false }));
      const copy = must(openSaved(own, "plain", { fork: false }));
      const fork = must(openSaved(own, "plain", { fork: true }));
      open.release();
      const opened = resumed(fork, { tools, lead: "fake:a", prompt: SAVED, interactive: true });
      const { workspace } = await tempContext();
      await tidyOpened(opened, { dir: own, place: "off", workspace, original: "plain", lock: true })!.ended;
      copy.release();
      opened.release();
      expect([open, copy, fork].map((s) => [s.id === "plain", s.copied])).toEqual([[true, false], [false, true], [false, false]]);
      expect(sweep(data, 0, new Date(Date.now() + 1000))).toEqual([]);
      expect(readdirSync(own)).toEqual([]);
      expect(readdirSync(data)).toEqual(["sessions"]);
    });
  });

  // Release 13a, piece 16 of the plan of its part 2b (answers.md item 107 d): the session goes on in the project's folder, not
  // in the copy its loop left, so it says how the loop is carried on in that copy.
  describe("a loop's conversation opened outside its copy", { timeout: 30_000 }, () => {
    const RESUMED = "Resumed: one.";
    const line = (id: string) =>
      "This conversation belongs to an unfinished loop with a kept copy, which this session does not use. " +
      `To carry the loop on in its copy: tachi loop resume ${id}`;
    const loopStart = (id: string, sandbox: Sandbox = "copy", repeat: StartRow["repeat"] = { until: "npm test" }): StartRow => ({
      row: "start", id, name: "nightly", prompt: "one", repeat, limits: { rounds: 5, time: null, requests: null, cost: null },
      options: {
        lead: "fake:a", fallback: null, worker: null, judge: null, workers: [], effort: null, mode: "auto", sandbox, network: "off",
        allowedSites: [], sandboxLimits: null, dangerousCommands: null, maxTasks: 4, memory: "off", search: false, timeCounts: "working",
      },
    });

    // One project and one copy of it, made once, as each folder made private starts PowerShell on Windows.
    let root: string, data: string, own: string, copies: string, made: string;
    beforeAll(async () => {
      const base = realpathSync.native(fileTempDir("tachi-clilib-keptcopy-"));
      [root, data, made] = [path.join(base, "project"), path.join(base, "data"), path.join(base, "made")];
      [own, copies] = [sessionsDir(root, data), path.join(data, "copies")];
      mkdirSync(root);
      writeFileSync(path.join(root, "a.txt"), "made-up a\n");
      renameSync(path.dirname((await snapshot(root, "made", data)).work), made);
      mkdirSync(own, { recursive: true });
    }, 30_000);

    const talked = (id: string) => saved(own, id, [{ ...start(id), project: root }, message(prompt("one")), message(said("Done."))]);
    // The copy a launch of that session kept.
    const keep = (id: string) => {
      const folder = path.join(copies, id);
      cpSync(made, folder, { recursive: true });
      const manifest = JSON.parse(read(path.join(folder, "manifest.pending.json")));
      writeFileSync(path.join(folder, "manifest.json"), JSON.stringify({ ...manifest, session: id }));
      return folder;
    };
    // An unfinished until-done loop: its record, its conversation and its kept copy.
    const world = () => {
      const id = randomUUID();
      const record = recordFile(recordFolder(loopsDir(root, data), id));
      // The loop's record, made anew: it ran, unless `ran` says not.
      const recorded = (first: StartRow, ran = true) => {
        if (existsSync(record)) unlinkSync(record);
        createRecord(loopsDir(root, data), id, first);
        if (ran) addRow(path.dirname(record), { row: "running", time: 0 });
      };
      recorded(loopStart(id));
      talked(id);
      return { id, record, recorded, folder: keep(id) };
    };
    type World = ReturnType<typeof world>;
    // What a resume of the session says, opened as the launch opens it, and let go.
    const says = (id: string, o: { fork?: boolean; loop?: string } = {}) => {
      const s = openSaved(own, id, { fork: false, ...o });
      if ("problem" in s) throw new Error(s.problem);
      try {
        return resumed(s, { tools, lead: "fake:a", prompt: SAVED, interactive: true }).lines.map((l) => l.text);
      } finally {
        s.release();
      }
    };

    it("says so, by the launch and by a window's /resume, with the loop's id, its record and its copy left as they were", () => {
      const { id, record, folder } = world();
      const all = () => [read(record), readdirSync(folder, { recursive: true }).sort(), read(path.join(folder, "manifest.json"))];
      const before = all();
      expect(says(id)).toEqual([RESUMED, line(id)]);
      const window = new WindowSessions(own, { project: root, version: "0.8.0", tools: () => tools }, SAVED);
      const o = window.resume(id, (lead) => lead);
      if ("problem" in o) throw new Error(o.problem);
      o.release();
      expect(o.lines).toEqual([{ text: RESUMED, oneLine: true }, { text: line(id) }]); // the new one never cut to one row
      expect(all()).toEqual(before);
    });

    it.each<[string, (w: World) => void]>([
      ["its copy is gone", (w) => renameSync(w.folder, path.join(data, w.id))],
      ["the copy there names another loop", (w) => {
        const file = path.join(w.folder, "manifest.json");
        writeFileSync(file, JSON.stringify({ ...JSON.parse(read(file)), session: randomUUID() }));
      }],
      ["the copy's manifest cannot be read", (w) => writeFileSync(path.join(w.folder, "manifest.json"), "{")],
      ["the loop is finished", (w) => {
        const rows = [
          { row: "round", n: 1, id: null, time: 0 }, { row: "check begun", time: 0 }, { row: "check ended", result: { code: 0 }, time: 0 },
        ] as const;
        for (const row of rows) addRow(path.dirname(w.record), row);
      }],
      ["the loop never ran", (w) => w.recorded(loopStart(w.id), false)],
      ["the loop had its sandbox off", (w) => w.recorded(loopStart(w.id, "off"))],
      ["the loop ran in a live link", (w) => w.recorded(loopStart(w.id, "live"))],
      ["it is a timer loop", (w) => w.recorded(loopStart(w.id, "copy", { every: { shortest: 60_000, longest: null }, typed: [] }))],
      ["the loop's record is damaged", (w) => writeFileSync(w.record, `${read(w.record)}not a row\n`)],
      ["the loop's record names another loop", (w) => w.recorded(loopStart(randomUUID()))],
    ])("does not say so when %s", (_, change) => {
      const w = world();
      expect(says(w.id)).toEqual([RESUMED, line(w.id)]);
      change(w);
      expect(says(w.id)).toEqual([RESUMED]);
    });

    it("does not say so of a fork, of a copy opened as the session is held, or to the loop's own resume", () => {
      const { id } = world();
      expect(says(id)).toEqual([RESUMED, line(id)]);
      expect(says(id, { fork: true })).toEqual([RESUMED]);
      expect(says(id, { fork: false, loop: id })).toEqual([RESUMED]);
      const lock = openSession(own, id);
      onTestFinished(() => lock?.release());
      expect(says(id)).toEqual(["Opened a copy: that session is open in another window.", RESUMED]);
    });

    // As when the folder was moved to another disk by a link, and that disk is not connected for now (answers.md item 224).
    it("opens without the line while the folder of copies cannot be listed, and says so once it can", () => {
      const { id } = world();
      const [there, away] = [path.join(data, "there"), path.join(data, "away")];
      renameSync(copies, away);
      onTestFinished(() => {
        unlinkSync(copies); // the link alone
        renameSync(existsSync(there) ? there : away, copies);
      });
      symlinkSync(there, copies, "junction");
      expect(() => copyOfLoop(data, loopsDir(root, data), id)).toThrow("ENOENT");
      expect(says(id)).toEqual([RESUMED]);
      renameSync(away, there);
      expect(says(id)).toEqual([RESUMED, line(id)]);
    });

    it("is said in a launch with a new copy too, and not of an ordinary session with a copy; the new copy has the launch's id", async () => {
      const { id } = world();
      const [plain, launch] = [randomUUID(), randomUUID()];
      talked(plain);
      keep(plain);
      vi.stubEnv("TACHI_DATA_DIR", data);
      onTestFinished(() => void vi.unstubAllEnvs());
      const got = await sandboxReady(root, {
        out: () => {}, err: () => {}, note: () => {}, signal: new AbortController().signal,
        run: async ([verb]) => ({ code: 0, out: verb === "version" ? "linux\n" : verb === "image" ? "sha256:0\n" : "", err: "" }),
        gitSettings: async () => ({ files: [], hooksPaths: [], gitDirs: [], problems: [], lineEndings: {} }),
      }, { session: launch });
      expect(got).toMatchObject({ copy: { folder: path.join(copies, launch), manifest: { session: launch } } });
      expect(says(plain)).toEqual([RESUMED]);
      expect(says(id)).toEqual([RESUMED, line(id)]);
    });
  });

  // Release 8a plan, Task 6: the window's picture numbers are one counter, the session's and the screen's, so a picture
  // made after a resume never takes a saved one's number.
  it("makes the lead's session with the Pictures the screen is given, which a loaded conversation raises", async () => {
    const ctx = await tempContext();
    const { session, pictures } = leadSession({ lead: new FakeProvider("a", []), tools: [], system: "s", ctx, bus: new Bus() });
    session.load({ id: "x", messages: [], system: "s", prompts: [], calls: [], nextPicture: 4, nextTask: 1 });
    expect(pictures.next()).toBe(4);
  });
});

// Release 7 plan, choice 21, with background commands (background commands plan, Task 3): a command run through start,
// foreground or background, gets the network line when it fails, in its result and in its log, so a background ending
// carries it too.
describe("networkNoted's start", () => {
  const LINE = "(The box's network is off, so nothing in it can reach the internet. To allow it, launch with --network on.)";
  const inner = (result: ExecResult, printed: string): Executor => ({
    exec: () => Promise.reject(new Error("exec is not used here")),
    start: () => {
      const log = new CommandLog();
      log.add(printed);
      return { log, done: Promise.resolve(result), stop: () => {} };
    },
  });

  it("adds the line to a failed command's stderr and to its log", async () => {
    const err = "curl: (6) Could not resolve host";
    const running = networkNoted(inner({ code: 6, signal: null, stdout: "", stderr: err }, err)).start("curl x", "/work");
    expect((await running.done).stderr).toBe(`${err}\n${LINE}`);
    expect(running.log.kept()).toBe(`${err}\n${LINE}`);
  });

  it("adds nothing to a command that succeeds, or to one that was stopped", async () => {
    for (const result of [{ code: 0, signal: null }, { code: null, signal: "SIGKILL" as const }]) {
      const running = networkNoted(inner({ ...result, stdout: "ok\n", stderr: "" }, "ok\n")).start("echo ok", "/work");
      expect((await running.done).stderr).toBe("");
      expect(running.log.kept()).toBe("ok\n");
    }
  });

  // Release 10 plan, step 10: a skill's command line keeps the shell it asks for.
  it("passes the shell a command is started in on to the box", async () => {
    const shells: unknown[] = [];
    const box: Executor = {
      ...inner({ code: 0, signal: null, stdout: "", stderr: "" }, ""),
      start: (_c, _w, shell) =>
        (shells.push(shell), inner({ code: 0, signal: null, stdout: "", stderr: "" }, "").start("", "")),
    };
    await networkNoted(box).start("ls", "/work", "bash").done;
    expect(shells).toEqual(["bash"]);
  });
});

// 8c-2b plan, Step 6: a sites launch, in-process, with a stand-in Docker that answers by each call (release 7 plan,
// choice 69): the network and proxy (Step 5), the box, today's node check, then the launch check (sitesNet.ts).
describe("a sites launch", () => {
  type Answer = Awaited<ReturnType<NonNullable<Parameters<typeof sandboxStart>[3]["run"]>>>;
  type Run = NonNullable<Parameters<typeof sandboxStart>[3]["run"]>;
  const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
  const INFO = JSON.stringify({
    NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true,
  });
  const CHECK_OK = {
    fib_trie: "Main:\n  +-- 0.0.0.0/0 2 0 2\n     |-- 172.23.0.0\n        /16 link UNICAST\n" +
      "     |-- 172.23.0.1\n        /32 host LOCAL\nLocal:\n",
    ipv6_route:
      "00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 " +
      "00000000 00000004 00000000 80200001       lo\n",
    rules: { missing: true },
    direct: { error: "ENETUNREACH" },
    unlisted: { status: "HTTP/1.1 403 Tachikoma's sandbox refused x: not on the allowed sites" },
    tunnel: { status: "HTTP/1.1 200 Connection established", after: 0 },
    lookup: { error: "EAI_AGAIN" },
  };

  function stand(o: { node?: Answer; check?: Record<string, unknown>; rmFails?: boolean } = {}) {
    const calls: string[][] = [];
    let check = "";
    const run: Run = async (args, opts) => {
      calls.push(args);
      const [verb, sub] = args;
      if (verb === "ps" || (verb === "network" && sub === "ls")) return ok();
      if (verb === "info") return ok(`${INFO}\n`);
      if (verb === "network" && sub === "create") return ok("n3t\n");
      if (verb === "network" && sub === "inspect") return ok('[{"Subnet":"172.23.0.0/16"}]');
      if (verb === "run" && args.includes("/proxy/proxy.cjs")) {
        const folder = args[args.indexOf("-v") + 1]!.replace(/:\/proxy:ro$/, "");
        check = (JSON.parse(readFileSync(path.join(folder, "settings.json"), "utf8")) as { check: string }).check;
        return ok("pr0xy\n");
      }
      if (verb === "run") return ok("b0x\n");
      if (verb === "logs" && sub === "--follow") {
        opts?.line?.('{"port":40103,"udp":53,"tcp":53}');
        return new Promise<Answer>((_, reject) => {
          if (opts?.signal?.aborted) reject(new Error("stopped"));
          opts?.signal?.addEventListener("abort", () => reject(new Error("stopped")));
        });
      }
      if (verb === "logs") return ok(`{"lookup":"${check}"}\n`);
      if (verb === "inspect" && args[2]!.startsWith("{{(index")) return ok("172.23.0.2\n");
      if (verb === "inspect" && args[2] === "{{json .NetworkSettings.Networks}}") {
        const net = calls.find((c) => c[1] === "create")!.at(-1)!;
        return ok(`{"${net}":{"IPAddress":"172.23.0.1"}}`);
      }
      if (verb === "inspect") return ok("true\n"); // the box is running (executor.ts, a failed command's check)
      if (verb === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
      if (verb === "exec" && args[1] === "-i") return ok(JSON.stringify({ ...CHECK_OK, ...o.check }));
      if (verb === "exec" && args[1] === "-w") {
        if (args.at(-1)!.startsWith("curl")) return { code: 6, out: "", err: "" };
        if (args.at(-1)!.startsWith("node -e")) return o.node ?? ok("v24.22.2 function");
        return ok();
      }
      if (o.rmFails && verb === "network" && sub === "rm") return { code: 1, out: "", err: "boom\n" };
      return ok();
    };
    return { run, calls };
  }

  async function launch(sites: { name: string; port: number }[], s = stand(), stays?: string, limits?: { cpus: number }) {
    const root = tempDir("tachi-sites-launch-");
    const tag = "tachikoma-sandbox:0123456789ab";
    const ready: Ready = { tag, git: undefined, mounts: [], env: {}, gitOutside: false };
    const lines: string[] = [];
    const io = { err: (l: string) => lines.push(l), run: s.run, ...(stays !== undefined && { stays }) };
    const waits = { setup: 1000, check: 1000 }; // the test's own limits
    // The box is started inside its folder's merge lock (release 12b plan, step 31), kept in a data folder of the test's own.
    const opts = { network: "sites" as const, sites, limits, session: "s1", waits, data: tempDir("tachi-sites-data-") };
    const started = await sandboxStart(root, ready, opts, io);
    if (!("exit" in started)) onTestFinished(async () => void (await started.box.stop()));
    return { root, lines, started, calls: s.calls };
  }
  const removals = (calls: string[][]) => calls.filter((c) => c[0] === "rm" || (c[0] === "network" && c[1] === "rm"));
  const SITES = [{ name: "github.com", port: 443 }, { name: "pypi.org", port: 443 }];

  // Release 12b plan, step 31: a launch starts a box over a folder inside that folder's merge lock, so a recovery or a
  // review's apply holding it there finishes first; one that starts afterwards sees the box's label. W78 is said while
  // it waits for another process, as a note.
  it("starts the box only once the folder's merge lock another process holds is let go, saying W78 meanwhile", async () => {
    const root = tempDir("tachi-box-lock-");
    const data = tempDir("tachi-box-lock-data-");
    const file = mergeLockFile(root, data);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, String(process.ppid)); // running, and not this process: a recovery in another launch
    const s = stand();
    const ready: Ready = { tag: "tachikoma-sandbox:0123456789ab", git: undefined, mounts: [], env: {}, gitOutside: false };
    const notes: string[] = [];
    const opts = { network: "off" as const, limits: undefined, session: "s1", waits: { setup: 1000, check: 1000 }, data };
    const starting = sandboxStart(root, ready, opts, { err: () => {}, note: (line) => notes.push(line), run: s.run });
    await vi.waitFor(() => expect(notes).toEqual([mergeUnderWay(root)]));
    const before = s.calls.filter((c) => c[0] === "run").length;
    unlinkSync(file);
    const started = await starting;
    if ("exit" in started) throw new Error("the launch ended");
    onTestFinished(async () => void (await started.box.stop()));
    expect([before, s.calls.filter((c) => c[0] === "run").length]).toEqual([0, 1]);
  });

  it("the launch line says network sites (2)", async () => {
    const r = await launch(SITES);
    if ("exit" in r.started) throw new Error(r.lines.join("\n"));
    expect(r.started.lines[0]).toBe(
      `Sandbox: live link on ${r.root}, network sites (2), limits 4g, 4 CPUs, 1024 processes.`,
    );
    expect(r.started.lines).not.toContain(
      'The sandbox\'s network allows no sites; add them to "allowedSites" in ~/.tachikoma/settings.json.',
    );
    // The order of decision 10: the network and proxy, the box, the node check, then the launch check.
    const order = r.calls.map((c) => c.slice(0, 2).join(" "));
    const at = (what: string) => order.findIndex((c) => c.startsWith(what));
    expect(at("network create")).toBeLessThan(at("run -d"));
    expect(at("exec -w")).toBeLessThan(at("network inspect"));
    expect(at("network inspect")).toBeLessThan(at("exec -i"));
  });

  it("with no site it says (0) and line 2", async () => {
    const r = await launch([]);
    if ("exit" in r.started) throw new Error(r.lines.join("\n"));
    expect(r.started.lines[0]).toContain("network sites (0)");
    expect(r.started.lines).toContain(
      'The sandbox\'s network allows no sites; add them to "allowedSites" in ~/.tachikoma/settings.json.',
    );
  });

  it("a failed check ends with line 8, and the box, the proxy and the network are removed", async () => {
    const r = await launch(SITES, stand({ check: { direct: { connected: true } } }));
    expect(r.started).toEqual({ exit: 1 });
    expect(r.lines).toEqual([
      "The sandbox's allowed sites cannot be held on this machine: the box connected straight to an outside address. " +
        "Use --network off or --network on.",
    ]);
    const net = r.calls.find((c) => c[1] === "create")!.at(-1)!;
    const proxy = r.calls.find((c) => c.includes("/proxy/proxy.cjs"))![6]!;
    expect(removals(r.calls)).toEqual([["rm", "-f", "b0x"], ["rm", "-f", proxy], ["network", "rm", net]]);
  });

  it("a removal that fails is named after the launch's line (W15), and the launch still ends", async () => {
    const r = await launch(SITES, stand({ check: { direct: { connected: true } }, rmFails: true }));
    expect(r.started).toEqual({ exit: 1 });
    const net = r.calls.find((c) => c[1] === "create")!.at(-1)!;
    expect(r.lines[1]).toBe(`Left in Docker: ${net}. The next launch removes them.`);
  });

  // Release 13a, part 2b, piece 39: `stays` is a loop's carried on, which takes neither --sandbox nor --network. It is said right
  // after each line that advises one of them, and after no other.
  it("says `stays` after the lines that advise --sandbox or --network, and after no other", async () => {
    const stays = "It stays.";
    const answering = (at: (args: string[]) => Answer | undefined, o?: Parameters<typeof stand>[0]) => {
      const s = stand(o);
      const run: Run = (args, opts) => {
        const answer = at(args);
        return answer === undefined ? s.run(args, opts) : (s.calls.push(args), Promise.resolve(answer));
      };
      return { run, calls: s.calls };
    };
    const said = async (s: ReturnType<typeof stand>, limits?: { cpus: number }) => {
      const r = await launch(SITES, s, stays, limits);
      expect(r.started).toEqual({ exit: 1 });
      return r.lines;
    };
    const held = expect.stringMatching(/^The sandbox's allowed sites cannot be held on this machine: .* Use --network off or --network on\.$/);
    expect(await said(stand({ check: { direct: { connected: true } }, rmFails: true }))).toEqual([held, stays, expect.stringMatching(/^Left in Docker: /)]);
    expect(await said(answering((args) => (args[1] === "create" ? { code: 1, out: "", err: "no such option\n" } : undefined)))).toEqual([held, stays]);
    const small = JSON.stringify({ ...JSON.parse(INFO), MemTotal: 900 * 1024 ** 2 });
    expect(await said(answering(([verb]) => (verb === "info" ? ok(small) : undefined)))).toEqual([expect.stringMatching(/ or launch with --sandbox off\.$/), stays]);
    // A limit of the user's above Docker's, a proxy that cannot start, and a box without node advise neither.
    expect(await said(stand(), { cpus: 32 })).toEqual([expect.stringMatching(/^settings\.json: "sandboxLimits": "cpus" is 32/)]);
    expect(await said(answering((args) => (args.includes("/proxy/proxy.cjs") ? { code: 1, out: "", err: "boom\n" } : undefined)))).toEqual(["The sandbox's proxy could not start (boom)."]);
    expect(await said(stand({ node: { code: 127, out: "", err: "bash: line 1: node: command not found\n" } }))).toEqual([expect.stringMatching(/has no node/)]);
  });

  it("the node check still comes first and keeps its own lines, with everything removed", async () => {
    const missing = { code: 127, out: "", err: "bash: line 1: node: command not found\n" };
    const r = await launch(SITES, stand({ node: missing }));
    expect(r.started).toEqual({ exit: 1 });
    expect(r.lines).toEqual(["The sandbox's image has no node, which Tachikoma's file tools need in the box."]);
    expect(r.calls.some((c) => c[0] === "network" && c[1] === "inspect")).toBe(false);
    expect(removals(r.calls)).toHaveLength(3);
  });

  it("a Docker answer the check cannot take still removes everything (the step's review)", async () => {
    const s = stand();
    const odd = (args: string[]) => (s.calls.push(args), Promise.resolve(ok("[null]")));
    const run: Run = (args, opts) => (args[0] === "network" && args[1] === "inspect" ? odd(args) : s.run(args, opts));
    const r = await launch(SITES, { run, calls: s.calls });
    expect(r.started).toEqual({ exit: 1 });
    expect(r.lines[0]).toMatch(/^The sandbox's allowed sites cannot be held on this machine: the check could not run/);
    expect(removals(r.calls)).toHaveLength(3);
  });

  it("a check that never finishes ends at the check limit, with everything removed", async () => {
    const s = stand();
    const hang = (signal?: AbortSignal) =>
      new Promise<Answer>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("stopped"))));
    const run: Run = (args, opts) =>
      args[0] === "exec" && args[1] === "-i" ? (s.calls.push(args), hang(opts?.signal)) : s.run(args, opts);
    const r = await launch(SITES, { run, calls: s.calls });
    expect(r.lines[0]).toBe(
      "The sandbox's allowed sites cannot be held on this machine: the check did not finish within 1 s. " +
        "Use --network off or --network on.",
    );
    expect(removals(r.calls)).toHaveLength(3);
  });

  it("a failed command in a sites box gets line 6, through exec and through start's log", async () => {
    const r = await launch(SITES);
    if ("exit" in r.started) throw new Error(r.lines.join("\n"));
    expect(SITES_NOTE).toBe(
      '(The sandbox\'s network reaches only its allowed sites; the user can add one to "allowedSites".)',
    );
    const failed = await r.started.executor.exec("curl https://example.com", "/work");
    expect(failed.stderr).toBe(SITES_NOTE);
    const running = r.started.executor.start("curl https://example.com", "/work");
    await running.done;
    expect(running.log.kept()).toBe(SITES_NOTE);
    const fine = await r.started.executor.exec("echo ok", "/work");
    expect(fine.stderr).toBe("");
  });
});

// Release 12c plan, step 15: what the launch hands on for a Claude Code task's box (WriterBoxInfo): the mounts it started
// the lead's box with, and whether the sandbox image it chose is a project's own, both fixed at the launch. Docker is a
// stand-in that records each call; git's settings, submodules and the letter-case check are given, as the launch tests
// in cli.test.ts give them.
describe("Claude Code box: what the launch hands on", () => {
  type Answer = { code: number; out: string; err: string } | "missing";
  const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
  const INFO = JSON.stringify({ NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true });
  const OWN = "FROM example.test/base:1\n";

  function stand() {
    const calls: string[][] = [];
    let boxes = 0;
    const run: DockerRun = async (args) => {
      calls.push(args);
      const [verb] = args;
      if (verb === "version") return ok("linux\n");
      if (verb === "image") return ok("sha256:0\n");
      if (verb === "info") return ok(`${INFO}\n`);
      if (verb === "run") return ok(`b${boxes++}x\n`);
      if (verb === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
      if (verb === "exec" && args[1] === "-w" && args.at(-1)!.startsWith("node -e")) return ok("v24.22.2 function");
      return ok();
    };
    return { run, calls };
  }

  // A launch over a project folder of the test's own: live link, or copy mode; `own`, a project Dockerfile in it.
  async function launch(mode: "live" | "copy", own: boolean) {
    const top = tempDir("tachi-claude-box-launch-");
    const root = path.join(top, "project");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, "a.txt"), "made-up text\n");
    if (own) {
      mkdirSync(path.join(root, ".tachikoma"));
      writeFileSync(path.join(root, ".tachikoma", "sandbox.Dockerfile"), OWN);
    }
    const data = path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const s = stand();
    const lines: string[] = [];
    const io = {
      out: (line: string) => lines.push(line),
      err: (line: string) => lines.push(line),
      signal: new AbortController().signal,
      run: s.run,
      gitSettings: async () => ({ files: [], hooksPaths: [], gitDirs: [], problems: [], lineEndings: {} }),
      ignoresCase: () => false,
      submodules: async () => false,
    };
    const ready = await sandboxReady(root, io, mode === "copy" ? { session: "s1" } : undefined);
    if ("exit" in ready) throw new Error(lines.join("\n"));
    const started = await sandboxStart(root, ready, { network: "on", limits: undefined, session: "s1", data }, io);
    if ("exit" in started) throw new Error(lines.join("\n"));
    onTestFinished(async () => void (await started.box.stop()));
    return { root, ready, started, calls: s.calls, run: s.run };
  }

  it("hands on, in live mode, the mounts it started the lead's box with, and in copy mode none", async () => {
    const live = await launch("live", false);
    const lead = live.calls.find((c) => c[0] === "run")!;
    expect(live.started.writer.mounts).toEqual(live.ready.mounts);
    expect(live.started.writer.mounts).toEqual([
      { host: path.join(realpathSync.native(live.root), ".git"), box: "/work/.git", readOnly: true },
      { box: "/work/.tachikoma", hidden: true },
    ]);
    expect(lead.filter((_, i) => lead[i - 1] === "-v").slice(1)).toEqual([`${path.join(realpathSync.native(live.root), ".git")}:/work/.git:ro`]);
    expect(lead.filter((_, i) => lead[i - 1] === "--tmpfs")).toEqual(["/work/.tachikoma"]);
    expect(live.started.writer.project).toBe(false);
    const copy = await launch("copy", false);
    expect(copy.started.writer.mounts).toEqual([]);
    expect(copy.started.writer.project).toBe(false);
  });

  it("hands on a project's own image as such, and removing its Dockerfile afterwards changes neither that nor the refusal", async () => {
    for (const mode of ["live", "copy"] as const) {
      const r = await launch(mode, true);
      expect(r.started.writer.project).toBe(true);
      unlinkSync(path.join(r.root, ".tachikoma", "sandbox.Dockerfile"));
      expect(r.started.writer.project).toBe(true);
      const before = r.calls.length;
      const got = await startClaudeBox(r.started.writer, [], { worker: { form: "key", key: "made-up" }, folder: r.root, writes: false }, "t1", "s1", r.run);
      expect(got).toEqual({ refused: NOT_HANDED.projectImage, gone: true });
      expect(r.calls).toHaveLength(before);
    }
  });

  it("hands on the shipped image as not a project's, and adding a project Dockerfile afterwards brings no refusal", async () => {
    const r = await launch("live", false);
    writeFileSync(path.join(r.root, ".tachikoma", "sandbox.Dockerfile"), OWN);
    expect(r.started.writer.project).toBe(false);
    const got = await startClaudeBox(r.started.writer, [], { worker: { form: "key", key: "made-up" }, folder: r.root, writes: false }, "t1", "s1", r.run);
    if ("refused" in got) throw new Error(got.refused);
    expect(r.calls.filter((c) => c[0] === "run")).toHaveLength(2);
    await expect(got.stop()).resolves.toBe(true);
  });
});

// Release 13a plan, step 16: the launch hands a loop's box its name (executor.test.ts has what Docker is given).
// Release 13a, part 2b, piece 39: a loop carried on in live link takes no --sandbox copy, which each refusal of live link advises.
// The words of the refusals themselves are in tests/cli.test.ts and tests/sandbox/mounts.test.ts.
describe("live link's refusals to a loop carried on", () => {
  const GIT = { files: [], hooksPaths: [], gitDirs: [], problems: [], lineEndings: {} };
  const ADVICE = expect.stringMatching(/^Live link .*--sandbox copy/);
  type Io = Partial<Parameters<typeof sandboxReady>[1]>;
  const cases: [string, (root: string) => Io][] = [
    ["a folder that ignores letter case", () => ({ ignoresCase: () => true })],
    ["git's settings that cannot be read", () => ({ gitSettings: () => Promise.reject(new Error("git was ended by SIGKILL")) })],
    ["no git", () => ({ gitSettings: async () => undefined })],
    ["a settings file with a problem", (root) => ({ gitSettings: async () => ({ ...GIT, problems: [{ file: path.join(root, "x.cfg"), why: "it is a link" }] }) })],
    ["submodules", () => ({ submodules: async () => true })],
    ["a hooks folder that does not exist", (root) => ({ gitSettings: async () => ({ ...GIT, hooksPaths: [path.join(root, "hooks")] }) })],
    ["a hard link", (root) => (linkSync(path.join(root, ".git", "config"), path.join(root, "other")), {})],
  ];
  const refused = async (root: string, more: Io) => {
    const lines: string[] = [];
    const say = (line: string) => lines.push(line);
    const got = await sandboxReady(root, {
      out: say, err: say, signal: new AbortController().signal, ignoresCase: () => false, submodules: async () => false, gitSettings: async () => GIT,
      run: async ([verb]) => ({ code: 0, out: verb === "version" ? "linux\n" : verb === "image" ? "sha256:0\n" : "", err: "" }), ...more,
    });
    expect(got).toEqual({ exit: 1 });
    return lines;
  };

  it.each(cases)("%s: says `stays` after it", async (_what, more) => {
    const root = path.join(realpathSync.native(tempDir("tachi-live-refused-")), "project");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, ".git", "config"), "");
    const io = more(root);
    expect(await refused(root, io)).toEqual([ADVICE]);
    expect(await refused(root, { ...io, stays: "It stays." })).toEqual([ADVICE, "It stays."]);
  });
});

describe("a named box: the launch's start", () => {
  const start = async (more: { name?: string }) => {
    const root = tempDir("tachi-named-box-");
    const calls: string[][] = [];
    const info = JSON.stringify({ NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true });
    const run: DockerRun = async (args) => {
      calls.push(args);
      const node = args[1] === "-w" && args.at(-1)!.startsWith("node -e");
      return { code: 0, out: args[0] === "info" ? info : args[0] === "run" ? "b0x\n" : node ? "v24.22.2 function" : "", err: "" };
    };
    const ready: Ready = { tag: "tachikoma-sandbox:0123456789ab", git: undefined, mounts: [], env: {}, gitOutside: false };
    const opts = { network: "off" as const, limits: undefined, session: "s1", data: tempDir("tachi-named-box-data-"), ...more };
    const lines: string[] = [];
    const got = await sandboxStart(root, ready, opts, { err: (l) => lines.push(l), run });
    if ("exit" in got) throw new Error(lines.join("\n"));
    await got.box.stop();
    return calls.find((c) => c[0] === "run")!;
  };

  it("passes the name on, and none when none is given", async () => {
    const named = await start({ name: "tachikoma-loop-l1" });
    expect(named[named.indexOf("--name") + 1]).toBe("tachikoma-loop-l1");
    expect((await start({})).includes("--name")).toBe(false);
  });
});

// Release 13a, the plan of its part 2b, pieces 8 and 9: a launch over the copy a loop left, in place of a new one.
describe("a kept copy", () => {
  const ID = "4be0c1d2-6f3a-4b5c-8d7e-9fa0b1c2d3e4";
  const DISCARDED = `Loop ${ID} cannot be carried on: its copy was discarded.`;
  const GIT = { files: [], hooksPaths: [], gitDirs: [], problems: [], lineEndings: {} };
  const ok = (out = "") => ({ code: 0, out, err: "" });
  const docker: DockerRun = async ([verb]) => ok(verb === "version" ? "linux\n" : verb === "image" ? "sha256:0\n" : "");
  type Said = { run?: DockerRun; gitSettings?: (stop: AbortController) => Promise<typeof GIT | undefined> };

  // A project on a branch, and its loop's copy as a launch leaves it once its session has started, with an edit in it.
  const world = async () => {
    const top = realpathSync.native(tempDir("tachi-kept-copy-"));
    const root = path.join(top, "project");
    const data = path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/made-up\n");
    writeFileSync(path.join(root, "a.txt"), "made-up a\n");
    const { manifest, work } = await snapshot(root, ID, data);
    const folder = path.dirname(work);
    renameSync(path.join(folder, "manifest.pending.json"), path.join(folder, "manifest.json"));
    writeFileSync(path.join(work, "a.txt"), "edited\n");
    // Everything there, each file with its bytes.
    const all = () =>
      readdirSync(top, { recursive: true, withFileTypes: true })
        .map((e) => [path.join(e.parentPath, e.name), e.isFile() ? readFileSync(path.join(e.parentPath, e.name), "base64") : "no file"])
        .sort();
    const launch = async (copy: { session: string } | { loop: string; loops: string }, { run = docker, gitSettings = async () => GIT }: Said = {}) => {
      const lines: string[] = [];
      const notes: string[] = [];
      const calls: string[][] = [];
      const stop = new AbortController();
      const got = await sandboxReady(root, {
        out: (l) => lines.push(l),
        err: (l) => lines.push(l),
        note: (l) => notes.push(l),
        signal: stop.signal,
        run: (args, opts) => (calls.push(args), run(args, opts)),
        gitSettings: () => gitSettings(stop),
      }, copy);
      return { got, lines, notes, calls };
    };
    // The launch over the kept copy, with everything on disk as before.
    const kept = async (said?: Said) => {
      const before = all();
      const r = await launch({ loop: ID, loops: loopsDir(root, data) }, said);
      expect(all()).toEqual(before);
      return r;
    };
    return { root, data, folder, manifest: JSON.parse(JSON.stringify(manifest)), all, launch, kept };
  };

  it.each<[string, Said]>([
    ["", {}],
    [", also when git's settings cannot be read", { gitSettings: () => Promise.reject(new Error("git was ended by SIGKILL")) }],
  ])("is used as it is, with nothing copied or said of copying, and the rest as with a new copy%s", async (_, said) => {
    const w = await world();
    const fresh = await w.launch({ session: "s1" }, said);
    expect(fresh.notes).toEqual([`Copying ${w.root} for the sandbox...`]);
    expect(fresh.got).toMatchObject({ copy: { ms: expect.any(Number), branch: "made-up" } });
    expect(await w.kept(said)).toEqual({ ...fresh, notes: [], got: { ...fresh.got, copy: { kept: true, folder: w.folder, manifest: w.manifest } } });
  });

  // Also over a copy that is not there any more: Docker and the image come first.
  it.each<[string, number, Said]>([
    ["Docker is not running", 1, { run: async () => ({ code: 1, out: "", err: "Cannot connect to the Docker daemon (made up)\n" }) }],
    ["Docker is not installed", 1, { run: async () => "missing" }],
    ["the image is not built", 1, { run: async (args, opts) => (args[0] === "image" ? { code: 1, out: "", err: "No such image\n" } : docker(args, opts)) }],
    ["Ctrl-C comes as git's settings are read", 130, { gitSettings: async (stop) => (stop.abort(), undefined) }],
  ])("ends as a launch with a new copy does when %s", async (_, exit, said) => {
    const w = await world();
    const before = w.all();
    const fresh = await w.launch({ session: "s1" }, said);
    expect(fresh.got).toEqual({ exit });
    expect(fresh.lines.length).toBe(exit === 1 ? 1 : 0);
    expect(w.all()).toEqual(before); // stopped before anything was copied
    expect(await w.kept(said)).toEqual(fresh);
    renameSync(w.folder, `${w.folder}-away`);
    expect(await w.kept(said)).toEqual(fresh);
  });

  it.each<[string, (w: Awaited<ReturnType<typeof world>>) => void]>([
    ["is gone", (w) => renameSync(w.folder, `${w.folder}-away`)],
    ["names another session", (w) => writeFileSync(path.join(w.folder, "manifest.json"), JSON.stringify({ ...w.manifest, session: "s1" }))],
    ["names another project", (w) => writeFileSync(path.join(w.folder, "manifest.json"), JSON.stringify({ ...w.manifest, root: w.data }))],
  ])("is refused as discarded when it %s", async (_, change) => {
    const w = await world();
    change(w);
    const r = await w.kept();
    expect([r.got, r.lines, r.notes]).toEqual([{ exit: 1 }, [DISCARDED], []]);
  });

  // What can stand in the place of the folder of copies when it cannot be looked into.
  const AWAY: [string, (copies: string) => void][] = [
    ["a file", (copies) => writeFileSync(copies, "a file in the folder's place\n")],
    ["a link whose place is away", (copies) => symlinkSync(`${copies}-nowhere`, copies, "junction")],
  ];
  it.each(AWAY)("is not called discarded when %s is where the copies were: the launch ends with the system's own words", async (_, put) => {
    const w = await world();
    const copies = path.dirname(w.folder);
    renameSync(copies, `${copies}-away`);
    put(copies);
    let words = "";
    try {
      readdirSync(copies, { withFileTypes: true });
    } catch (err) {
      words = (err as Error).message;
    }
    expect(words).toMatch(/^E[A-Z]+: .*scandir/);
    const r = await w.kept();
    expect([r.got, r.lines, r.notes]).toEqual([{ exit: 1 }, [words], []]);
  });

  // Piece 9: the box's start over that copy. `answer` speaks for Docker first; what it leaves is answered as by a Docker
  // where all goes well, a sites launch's network and proxy included.
  const NAME = `tachikoma-loop-${ID}`;
  const SITES = [{ name: "github.com", port: 443 }];
  type Answer = (args: string[]) => ReturnType<DockerRun> | undefined;
  const failed = (err: string, code = 1) => Promise.resolve({ code, out: "", err });
  const byName = (args: string[]) => args[0] === "rm" && args.includes(NAME);
  const starting = async (w: Awaited<ReturnType<typeof world>>, network: "off" | "sites" = "off", answer: Answer = () => undefined, fresh = false) => {
    const { got: ready } = await w.kept();
    if ("exit" in ready) throw new Error("the launch stopped");
    if (fresh) ready.copy = { folder: w.folder, manifest: w.manifest, ms: 0 };
    const mergeLock = mergeLockFile(path.join(w.folder, "work"), w.data);
    // Everything on disk, but for the folder the merge locks are kept in; a lock left behind would show.
    const disk = () => w.all().filter(([file]) => file !== path.dirname(mergeLock));
    const before = disk();
    const calls: { args: string[]; locks: string }[] = [];
    const run: DockerRun = async (args, opts) => {
      const locks = [...(existsSync(`${w.folder}.lock`) ? ["copy"] : []), ...(existsSync(mergeLock) ? ["merge"] : [])].join(" and ");
      calls.push({ args, locks });
      const said = answer(args);
      if (said) return said;
      const [verb, sub] = args;
      if (verb === "info") return ok(JSON.stringify({ NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true }));
      if (verb === "run") return ok("b0x\n");
      if (verb === "inspect") return ok(args[2]!.startsWith("{{(index") ? "172.23.0.2\n" : "true\n"); // the proxy's address, or that the box runs
      if (verb === "exec" && args.at(-1)!.startsWith("node -e")) return ok("v24.22.2 function");
      if (verb === "logs" && sub === "--follow") opts?.line?.('{"port":40103}'); // which stops the follow at once
      return ok();
    };
    const lines: string[] = [];
    const notes: string[] = [];
    const start = (named: { name?: string } = { name: NAME }) =>
      sandboxStart(
        w.root,
        ready,
        { network, sites: SITES, limits: undefined, session: ID, waits: { setup: 1000, check: 1000 }, data: w.data, ...named },
        { err: (l) => lines.push(l), note: (l) => notes.push(l), run },
      );
    // Refused in the start's own way: one line, exit code 1, no box started, a sites launch's network taken down, and
    // everything on disk as it was before (`now`, for a test that changes it on the way).
    const refused = async (line: string | RegExp, now = () => before) => {
      expect(await start()).toEqual({ exit: 1 });
      expect(lines).toEqual([typeof line === "string" ? line : expect.stringMatching(line)]);
      expect(calls.filter((c) => c.args[0] === "run" && !c.args.includes("/proxy/proxy.cjs"))).toEqual([]);
      const net = calls.find((c) => c.args[1] === "create")?.args.at(-1);
      expect(net === undefined).toBe(network === "off");
      const removed = calls.map((c) => c.args.join(" ")).filter((c) => /^(rm|network rm)/.test(c) && !c.includes(NAME));
      expect(removed).toEqual(net === undefined ? [] : [expect.stringMatching(/^rm -f tachikoma-proxy-/), `network rm ${net}`]);
      expect(disk()).toEqual(now());
    };
    return { ready, start, refused, calls, lines, notes, disk, before, mergeLock };
  };

  it("gets its box as a new copy does, with no git step, once the loop's container is removed by name under both locks", async () => {
    const w = await world();
    w.manifest.leftOut.push({ path: "made-up.lnk", why: "made up" });
    writeFileSync(path.join(w.folder, "manifest.json"), JSON.stringify(w.manifest));
    const fresh = await starting(w, "off", undefined, true);
    const s = await starting(w);
    for (const it of [fresh, s]) {
      const got = await it.start();
      if ("exit" in got) throw new Error(it.lines.join("\n"));
      onTestFinished(async () => void (await got.box.stop()));
      expect(got.copy).toBe(it.ready.copy);
      expect(got.lines[0]).toBe(
        it === fresh
          ? `Sandbox: copy of ${w.root} (1 file, 0.0 s), network off, limits 4g, 4 CPUs, 1024 processes. Your folder is not touched until you review the changes.`
          : `Sandbox: the loop's kept copy of ${w.root}, network off, limits 4g, 4 CPUs, 1024 processes. Your folder is not touched until you review the changes.`,
      );
      expect(got.lines.slice(1)).toEqual(["Left out, never applied: made-up.lnk (made up)"]);
      expect([it.lines, it.notes]).toEqual([[], []]);
      expect(it.disk()).toEqual(it.before);
    }
    const locked = s.calls.filter((c) => c.locks !== "");
    expect(locked.map((c) => c.locks)).toEqual(locked.map(() => "copy and merge"));
    expect(locked[0]!.args).toEqual(["rm", "-f", NAME]);
    expect(locked[1]!.args.slice(0, 7)).toEqual(["run", "-d", "--pull", "never", "--init", "--name", NAME]);
    // Each command in the box has an id of its own.
    const others = (calls: { args: string[] }[]) =>
      calls.map((c) => c.args).filter((args) => !byName(args) && !args.includes("git")).map((args) => args.join(" ").replace(/tachikoma-[\da-f]{8}-[-\da-f]{27}/g, "<id>"));
    expect(others(s.calls)).toEqual(others(fresh.calls));
    expect([fresh, s].map((it) => it.calls.filter((c) => c.args.includes("git")).length)).toEqual([3, 0]);
  });

  const CONTAINER = (docker: string) =>
    `Loop ${ID} cannot be carried on yet: Docker could not remove the container an earlier run may have left over its copy (${docker}). The copy is untouched; try again once Docker answers.`;
  describe.each(["off", "sites"] as const)("with the network %s", (network) => {
    it.each<[string, () => ReturnType<DockerRun>, string]>([
      ["is answered with an error", () => failed("Error response from daemon: made up\n"), "Error response from daemon: made up"],
      ["is answered with an exit code alone", () => failed("", 3), "exit code 3"],
      ["finds no docker any more", async () => "missing", "no docker program is on PATH any more"],
      ["cannot be run", () => Promise.reject(new Error("spawn made up")), "spawn made up"],
    ])("starts nothing when the removal by name %s", async (_, answer, words) => {
      const s = await starting(await world(), network, (args) => (byName(args) ? answer() : undefined));
      await s.refused(CONTAINER(words));
      expect(s.calls.filter((c) => byName(c.args))).toHaveLength(1);
    });

    it.each<[string, (w: Awaited<ReturnType<typeof world>>) => void, RegExp | undefined]>([
      ["another loop's", (w) => writeFileSync(path.join(w.folder, "manifest.json"), JSON.stringify({ ...w.manifest, session: "s1" })), undefined],
      ["another project's", (w) => writeFileSync(path.join(w.folder, "manifest.json"), JSON.stringify({ ...w.manifest, root: w.data })), undefined],
      ["gone", (w) => renameSync(w.folder, `${w.folder}-away`), undefined],
      ...AWAY.map(([what, put]): [string, (w: Awaited<ReturnType<typeof world>>) => void, RegExp] => [
        `not to be looked for, with ${what} where the copies were`,
        (w) => (renameSync(path.dirname(w.folder), `${path.dirname(w.folder)}-away`), put(path.dirname(w.folder))),
        /^E[A-Z]+: /,
      ]),
    ])("removes and starts nothing over a copy that has become %s since it was first looked at", async (_, change, words) => {
      const w = await world();
      let changed: ReturnType<typeof w.all> = [];
      // As Docker's room is asked for, before the locks.
      const s = await starting(w, network, (args) => void (args[0] === "info" && (change(w), (changed = s.disk()))));
      await s.refused(words ?? DISCARDED, () => changed);
      expect(s.calls.filter((c) => byName(c.args))).toEqual([]);
    });

    it.each<[string, (w: Awaited<ReturnType<typeof world>>) => void, string | RegExp]>([
      ["another loop's", (w) => writeFileSync(path.join(w.folder, "manifest.json"), JSON.stringify({ ...w.manifest, session: "s1" })), DISCARDED],
      ["out of reach, its folder of copies a link whose place is away", (w) => {
        const copies = path.dirname(w.folder);
        renameSync(copies, `${copies}-away`);
        AWAY[1]![1](copies);
      }, /^ENOENT: .*scandir/],
    ])("is looked at again only once both locks are held, and refused when it has become %s", async (_, change, words) => {
      const w = await world();
      const s = await starting(w, network);
      mkdirSync(path.dirname(s.mergeLock));
      writeFileSync(s.mergeLock, String(process.ppid)); // running, and not this process
      // The copy's own lock goes with its folder when that is moved.
      const bare = (all: ReturnType<typeof s.disk>) => all.filter(([file]) => !file!.endsWith(`${ID}.lock`));
      let changed: ReturnType<typeof s.disk> = [];
      const refused = s.refused(words, () => (expect(bare(s.disk())).toEqual(changed), s.disk()));
      await vi.waitFor(() => expect(s.notes).toEqual([mergeUnderWay(path.join(w.folder, "work"))]));
      expect(existsSync(`${w.folder}.lock`)).toBe(true);
      change(w);
      unlinkSync(s.mergeLock);
      changed = bare(s.disk());
      await refused;
      expect(s.calls.filter((c) => byName(c.args))).toEqual([]);
    });
  });

  it("gets no box without the container's name, which Docker keeps a second box off the copy by", async () => {
    const s = await starting(await world());
    expect(await s.start({})).toEqual({ exit: 1 });
    expect(s.lines).toEqual(["A box over a loop's kept copy needs a name."]);
    expect(s.calls.filter((c) => c.args[0] === "rm" || c.args[0] === "run")).toEqual([]);
  });

  it("ends as any launch when the box has no node, the box removed and the copy as it was", async () => {
    const s = await starting(await world(), "off", (args) => (args.at(-1)!.startsWith("node -e") ? failed("bash: line 1: node: command not found\n", 127) : undefined));
    expect(await s.start()).toEqual({ exit: 1 });
    expect(s.lines).toEqual(["The sandbox's image has no node, which Tachikoma's file tools need in the box."]);
    expect(s.calls.map((c) => c.args).filter((args) => args[0] === "rm")).toEqual([["rm", "-f", NAME], ["rm", "-f", "b0x"]]);
    expect(s.disk()).toEqual(s.before);
  });

  it("ends as any launch when the sites check fails, with all that was made taken down and the copy as it was", async () => {
    const s = await starting(await world(), "sites", (args) => (args[1] === "inspect" ? Promise.resolve(ok("[null]")) : undefined));
    expect(await s.start()).toEqual({ exit: 1 });
    expect(s.lines).toEqual([expect.stringMatching(/^The sandbox's allowed sites cannot be held on this machine: the check could not run/)]);
    const net = s.calls.find((c) => c.args[1] === "create")!.args.at(-1)!;
    const removed = s.calls.map((c) => c.args.join(" ")).filter((c) => /^(rm|network rm)/.test(c));
    expect(removed).toEqual([`rm -f ${NAME}`, "rm -f b0x", expect.stringMatching(/^rm -f tachikoma-proxy-/), `network rm ${net}`]);
    expect(s.disk()).toEqual(s.before);
  });

  it("is refused with Docker's words while an earlier start still has the name, and a second call works", async () => {
    let taken = true;
    const conflict = `docker: Error response from daemon: Conflict. The container name "/${NAME}" is already in use (made up).`;
    const s = await starting(await world(), "off", (args) => (args[0] === "run" && taken ? ((taken = false), failed(`${conflict}\n`, 125)) : undefined));
    expect(await s.start()).toEqual({ exit: 1 });
    expect(s.lines).toEqual([`The sandbox could not start: ${conflict}`]);
    expect(s.disk()).toEqual(s.before);
    const got = await s.start();
    if ("exit" in got) throw new Error(s.lines.join("\n"));
    onTestFinished(async () => void (await got.box.stop()));
    expect(s.calls.map((c) => c.args).filter((args) => args[0] === "rm" || args[0] === "run").map((args) => args[0])).toEqual(["rm", "run", "rm", "run"]);
    expect(s.disk()).toEqual(s.before);
  });
});

// Release 13a plan, step 16 (R4): what a -p run does with its session copy once the rest of its ending is over. The box is a
// real DockerExecutor over a stand-in for Docker, so its own stop() says whether it is known gone.
describe("the copy at a -p run's end", () => {
  const world = async (change?: string) => {
    const dir = realpathSync.native(tempDir("tachi-copy-end-"));
    const root = path.join(dir, "project");
    const data = path.join(dir, "data");
    mkdirSync(root);
    writeFileSync(path.join(root, "a.txt"), "a\n");
    const { manifest, work } = await snapshot(root, "s1", data);
    if (change !== undefined) writeFileSync(path.join(work, "a.txt"), change);
    return { root, data, work, copy: { session: "s1", folder: path.dirname(work), manifest } };
  };
  type World = Awaited<ReturnType<typeof world>>;
  const FAILS = { code: 1, out: "", err: "Error response from daemon: made-up failure\n" };
  const ok = (out = "") => ({ code: 0, out, err: "" });
  // The box started over the copy's work/, then the end's own calls to Docker, each by its verb, and what was said.
  const ended = async (w: World, loop?: "finished" | "unfinished", answer: (verb: string, args: string[]) => typeof FAILS = () => ok()) => {
    const calls: string[] = [];
    const run: DockerRun = async (args) => (calls.push(args[0]!), args[0] === "run" ? ok("b0x\n") : answer(args[0]!, args));
    const box = await DockerExecutor.start({ image: "i", folder: w.work, network: "off", limits: { memory: 2 ** 30, cpus: 1, pids: 64 }, mounts: [], session: "s1", user: "1000:1000" }, run);
    calls.length = 0;
    const said: string[] = [];
    try {
      const last = await copyEnd(box, w.copy, { err: (l) => said.push(l), run, data: w.data }, loop);
      return { last, said, calls, kept: existsSync(w.copy.folder) };
    } finally {
      atExit.boxes.delete("b0x"); // a removal the stand-in failed is not for this process's exit to try in Docker
    }
  };
  const KEPT = "Changes kept for review: tachi review s1";
  const REMOVED = { last: "Nothing changed in the copy, so it was removed.", said: ["Removing the copy (1 file)..."], kept: false };
  const NOT_GONE = "The box could not be removed, so the copy was not reviewed.";

  it("an ordinary run removes the copy when nothing changed, and keeps it when something did, asking Docker of the box first", async () => {
    const w = await world();
    expect(await ended(w)).toEqual({ ...REMOVED, calls: ["rm", "ps", "ps"] });
    expect(existsSync(path.join(w.data, "merge-locks"))).toBe(false); // that lock is a loop's alone
    expect(await ended(await world("b\n"))).toEqual({ last: KEPT, said: [], calls: ["rm", "ps", "ps"], kept: true });
  });

  it("an ordinary run whose copy cannot be locked, or whose box is stuck, says why and keeps it", async () => {
    const w = await world();
    mkdirSync(`${w.copy.folder}.lock.${process.pid}`); // where the lock's own temporary file goes
    const got = await ended(w);
    expect(got).toEqual({ last: KEPT, said: [expect.stringMatching(/^E\w+: /)], calls: ["rm", "ps", "ps"], kept: true });
    // Still listed, and no writer's.
    const stuck = await ended(await world(), undefined, (verb, args) =>
      verb === "ps" ? ok(args.some((a) => a.startsWith("label=tachikoma.subagent")) ? "" : "b0x\n") : verb === "rm" ? FAILS : ok("true\n"),
    );
    expect([stuck.last, stuck.said, stuck.kept]).toEqual([KEPT, [NOT_GONE], true]);
  });

  it("an unfinished loop keeps its copy with nothing changed; its box is stopped, and nothing else is asked or said", async () => {
    expect(await ended(await world(), "unfinished")).toEqual({ last: KEPT, said: [], calls: ["rm"], kept: true });
  });

  it("a finished loop whose box's removal worked follows the ordinary rule, without Docker's list", async () => {
    expect(await ended(await world(), "finished")).toEqual({ ...REMOVED, calls: ["rm"] });
    expect(await ended(await world("b\n"), "finished")).toEqual({ last: KEPT, said: [], calls: ["rm"], kept: true });
  });

  it("a finished loop whose box's removal and inspect both fail keeps the copy uncounted; an ordinary run then does as today", async () => {
    const fails = () => FAILS;
    expect(await ended(await world(), "finished", fails)).toEqual({ last: KEPT, said: [NOT_GONE], calls: ["rm", "inspect"], kept: true });
    expect(await ended(await world(), undefined, fails)).toEqual({ ...REMOVED, calls: ["rm", "inspect", "ps"] });
  });

  it("a finished loop whose box's removal fails but which Docker says is not running follows the ordinary rule", async () => {
    const answer = (verb: string) => (verb === "inspect" ? ok("false\n") : FAILS);
    expect(await ended(await world(), "finished", answer)).toEqual({ ...REMOVED, calls: ["rm", "inspect"] });
    const running = (verb: string) => (verb === "inspect" ? ok("true\n") : FAILS);
    expect(await ended(await world(), "finished", running)).toEqual({ last: KEPT, said: [NOT_GONE], calls: ["rm", "inspect"], kept: true });
  });

  it("a finished loop's count and removal wait while another process holds the merge lock of the copy's work folder", async () => {
    const w = await world();
    const go = path.join(w.data, "go");
    const code = `import { existsSync } from "node:fs";
      const { inMergeLock } = await import(${JSON.stringify(pathToFileURL(path.resolve("src/sandbox/mergeLock.ts")).href)});
      process.stdin.on("close", () => process.exit()).resume();
      await inMergeLock(${JSON.stringify(w.work)}, async () => {
        console.log("took");
        while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20));
      }, { data: ${JSON.stringify(w.data)} });
      process.exit();`;
    const helper = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { stdio: ["pipe", "pipe", "inherit"] });
    const closed = new Promise<void>((resolve) => helper.on("close", () => resolve()));
    onTestFinished(async () => {
      helper.kill("SIGKILL");
      await closed;
    });
    await new Promise<void>((resolve, reject) => {
      helper.stdout.once("data", () => resolve());
      void closed.then(() => reject(new Error("the helper ended before it had the lock")));
    });
    const said: string[] = [];
    let waits!: () => void;
    const waiting = new Promise<void>((resolve) => (waits = resolve));
    const done = copyEnd({ stop: async () => true }, w.copy, { err: (l) => (said.push(l), waits()), data: w.data }, "finished");
    await waiting;
    // The copy's own lock is held already, and nothing was counted or removed.
    expect([said, existsSync(`${w.copy.folder}.lock`), existsSync(w.copy.folder)]).toEqual([[mergeUnderWay(w.work)], true, true]);
    writeFileSync(go, "");
    expect(await done).toBe(REMOVED.last);
    expect([said, existsSync(w.copy.folder)]).toEqual([[mergeUnderWay(w.work), ...REMOVED.said], false]);
  }, 30_000);
});
