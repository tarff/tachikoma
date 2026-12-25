import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { constants, hostname, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { boxProtection, dropOnExit, keptForReview, type Network, sandboxReady, sandboxStart } from "../src/clilib.js";
import { HELP_BUDGET, HELP_FLAGS, noPriceAtLaunch } from "../src/core/budgetText.js";
import { projectFile } from "../src/core/datadir.js";
import { HELP_LOOP } from "../src/core/loopText.js";
import { MEMORY_LINE } from "../src/core/prompt.js";
import { openSession, sessionsDir } from "../src/core/sessions.js";
import { localDate } from "../src/core/setup.js";
import { readTranscript, sessionPaths } from "../src/core/transcript.js";
import { onPath } from "../src/exec/env.js";
import { shellFor } from "../src/exec/local.js";
import { answersFor } from "../src/mcp/answers.js";
import { AuthStore, McpAuth } from "../src/mcp/auth.js";
import { readProjectFile, readServers } from "../src/mcp/config.js";
import { recordDontAsk } from "../src/memory/asked.js";
import { readyFile } from "../src/memory/install.js";
import { LESSON_REQUEST } from "../src/memory/lessons.js";
import { NO_UV } from "../src/memory/memory.js";
import { memoryPaths, roomName } from "../src/memory/paths.js";
import { noServerSetting, ready as readyLine, starting, stoppedServer } from "../src/providers/localText.js";
import type { DockerRun } from "../src/sandbox/docker.js";
import { NOT_BUILT, NOT_INSTALLED, NOT_RUNNING } from "../src/sandbox/image.js";
import { inMergeLock } from "../src/sandbox/mergeLock.js";
import { keptCopies } from "../src/sandbox/writerCopy.js";
import { answerFor } from "../src/search/asked.js";
import { envPython, type Ready } from "../src/search/install.js";
import { ENCODER, indexFolder, lockFolder, searchPaths } from "../src/search/paths.js";
import { SearchProcess } from "../src/search/process.js";
import { SEARCH_WORDS } from "../src/search/words.js";
import { shownFile } from "../src/settings.js";
import { OFFER_REQUEST } from "../src/skills/offer.js";
import { NO_PID, removeTree, RETRY_LIMIT_MS, RETRY_PAUSE_MS, tempDir, USERS } from "./helpers.js";
import { type FakeOptions, fakeHelper, fakeServer, httpFake, readLog, signInFake } from "./mcp/fake.js";

// The build every start runs (cleanup plan, step 14d): each run of this file builds Tachikoma, once before its first
// test, into a new folder of its own at the repo's top, beside dist/ (the user's own build, which no test reads or
// writes), so the build finds package.json, memory/ and sandbox/ as dist/ does. The folder is made by a call that fails
// when the name is already there, so no build lands on another's output, and when the file's tests end the folder is
// removed, the only one this run removes: a folder another run made, or left when it was killed, stays.
const BUILD = path.resolve(`dist-test-${process.pid}-${Date.now()}`);
const BUILD_URL = `${pathToFileURL(BUILD).href}/`;
// The build's limit: 30 s, the user's choice (cleanup plan, step 14d), about 12 times the slowest build CI has had: the
// build step took 0.98 to 2.40 s in all 55 CI runs that built (read 2026-11-27). A margin chosen, not measured.
const BUILD_LIMIT_MS = 30_000;
const made: string[] = [];
function buildInto(dir: string) {
  mkdirSync(dir);
  made.push(dir);
  const tsc = path.resolve("node_modules/typescript/bin/tsc");
  const r = spawnSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", dir], { encoding: "utf8", timeout: BUILD_LIMIT_MS });
  if (r.status !== 0) throw new Error(`The build into ${dir} failed${r.error ? ` (${r.error.message})` : ""}:\n${r.stdout}${r.stderr}`);
}
beforeAll(() => buildInto(BUILD), BUILD_LIMIT_MS);
afterAll(async () => {
  for (const dir of made) await removeTree(dir);
});

// Docker's answer for an image with no bash (node:22-alpine, as the quality review gave it).
const NO_BASH = 'OCI runtime exec failed: exec failed: unable to start container process: exec: "bash": executable file not found in $PATH: unknown';

// Runs the real command from this run's build (BUILD, above) with plain node, no tsx, in a fresh project folder with a
// pretend home folder, and with
// the walk for instruction files starting at a fresh folder of its own, so no case reads the user's
// files. Every case here stops before any model answers. The launch reads git's settings (release 7 plan, Task 8), so
// git is given empty system and user settings files of the test's own, and every variable it finds a home folder by
// (HOME, HOMEDRIVE and HOMEPATH, USERPROFILE, XDG_CONFIG_HOME) names the pretend one: no case has git read the user's.
function tachi(...args: (string | Record<string, string>)[]) {
  const { argv, options } = launch(args);
  const r = spawnSync(process.execPath, argv, { ...options, input: "x\n", encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// `tachi review` with no terminal, listing the copies in the data folder `data`, with Docker the stand-in (register.mjs),
// which lists no box: the list asks Docker about each copy's box.
function reviewList(data: string) {
  const { argv, options } = launch(["review", { TACHI_DATA_DIR: data }]);
  argv.splice(0, 0, "--import", pathToFileURL(path.resolve("tests/standin/register.mjs")).href); // before the program
  const r = spawnSync(process.execPath, argv, { ...options, input: "x\n", encoding: "utf8" });
  return { code: r.status, stdout: r.stdout };
}

// tachi(), without blocking: for a case whose model is a stand-in served by this test (release 7 plan, Task 10). A function
// among the arguments is handed the error output so far each time more comes (release 8e plan, step 15's re-check).
function tachiLater(...args: (string | Record<string, string> | ((stderr: string) => void))[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const watch = args.find((a) => typeof a === "function");
  const { argv, options } = launch(args.filter((a): a is string | Record<string, string> => typeof a !== "function"));
  const child = spawn(process.execPath, argv, options);
  stopAtEnd(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => {
    stderr += d;
    watch?.(stderr);
  });
  child.stdin.end("x\n");
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// A run still going when the test ends, as a failing one can leave it, is killed and waited for, as httpFake stops its
// server (tests/mcp/fake.ts): it works in the test's folder, which is removed after (cleanup plan, step 12, rule 5).
function stopAtEnd(child: ChildProcess) {
  onTestFinished(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  });
}

function launch(args: (string | Record<string, string>)[]) {
  const env = args.find((a) => typeof a === "object") ?? {};
  const words = args.filter((a) => typeof a === "string");
  const top = tempDir("tachi-cli-");
  const home = path.join(top, "home");
  mkdirSync(home);
  const system = path.join(top, "system.gitconfig");
  const global = path.join(top, "global.gitconfig");
  for (const file of [system, global]) writeFileSync(file, "");
  const git = {
    GIT_CONFIG_SYSTEM: system,
    GIT_CONFIG_GLOBAL: global,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    XDG_CONFIG_HOME: path.join(home, ".config"),
  };
  // Tachikoma's data folder, two levels inside the test's own, unless the case gives one: no case writes the user's error
  // log, or from release 8a on their saved sessions (release 8a plan, Task 2).
  const data = path.join(top, "data", "tachikoma");
  return {
    // With the recording stand-in when the case names its file (cleanup plan, step 14a), last of the stand-ins, so it
    // records what theirs resolve to (cleanup plan, step 14d). A case adds its other stand-ins before it.
    argv: [...(env.TACHI_TEST_LOADED ? ["--import", LOADED] : []), path.join(BUILD, "cli.js"), ...words],
    options: {
      cwd: env.cwd ?? top,
      // TACHI_TEST_BUILD: the build's address, for the stand-ins (tests/standin/hooks.mjs).
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !USERS.test(name))),
        TACHI_LEAD: "", ANTHROPIC_API_KEY: "", TACHI_INSTRUCTIONS_TOP: top, USERPROFILE: home, HOME: home, CODEX_HOME: "",
        APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
        TACHI_DATA_DIR: data, TACHI_TEST_BUILD: BUILD_URL, ...git, ...env,
      },
    },
  };
}

// A new conversation's first message begins with the using-superpowers text, wrapped as superpowers' hook wraps it
// (release 10 plan, step 20): the rest of the message's text, after it and the line break that parts them.
function afterStart(content: unknown): string {
  const text = String(content);
  const end = "\n</EXTREMELY_IMPORTANT>\n";
  expect(text.startsWith("<EXTREMELY_IMPORTANT>\nYou have superpowers.\n")).toBe(true);
  return text.slice(text.indexOf(end) + end.length);
}

// A pretend home folder holding ~/.tachikoma/settings.json, given to tachi() as its HOME and USERPROFILE.
function homeWith(settings: string) {
  const home = tempDir("tachi-cli-home-");
  mkdirSync(path.join(home, ".tachikoma"));
  writeFileSync(path.join(home, ".tachikoma", "settings.json"), settings);
  return { USERPROFILE: home, HOME: home };
}

// Each start takes about a second; with the whole suite running, two starts took up to 5 s (2026-10-23),
// past Vitest's default. 15 s, as for the other tests that start processes (tests/exec/local.test.ts).
describe("tachi", { timeout: 15_000 }, () => {
  it("names --fallback when its value is bad", () => {
    const r = tachi("--lead", "ollama:none", "--fallback", "nope", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^--fallback: /);
  });

  it("names --worker when its value is bad, and takes TACHI_WORKER too", () => {
    expect(tachi("--lead", "ollama:none", "--worker", "nope", "-p", "hi").stderr).toMatch(/^--worker: /);
    expect(tachi("--lead", "ollama:none", "-p", "hi", { TACHI_WORKER: "nope" }).stderr).toMatch(/^--worker: /);
  });

  // Release 12c plan, step 2 (Q5 answer 1): W112 after the --worker line.
  it("lists --workers in the help after --worker", () => {
    expect(tachi("--help").stdout).toContain(
      [
        "  --worker <spec>   the model subagents run on (or set TACHI_WORKER); the lead's model unless set",
        "  --workers <list>  Claude Code workers the lead may hand tasks to, comma-separated:",
        "                    claude-code[:<model>] uses your Claude plan, claude-code-api[:<model>]",
        "                    your ANTHROPIC_API_KEY (none unless set)",
        "  --max-tasks",
      ].join("\n"),
    );
  });

  it("takes --workers, and stops on an entry that is not one of the workers (W113)", () => {
    let r = tachi("--lead", "ollama:none", "--workers", "claude-code,claude-code-api:opus");
    expect(r.stderr).not.toContain("--workers");
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
    r = tachi("--lead", "ollama:none", "--workers", "claude-code,codex", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      '--workers: "codex" is not a Claude Code worker; use claude-code, claude-code:<model>, claude-code-api or ' +
        "claude-code-api:<model>\n",
    );
  });

  // Release 12c plan, step 2 (Q5 answer 1): a Claude Code name as the lead, fallback, worker or judge stops the launch
  // with W114, before a model is made from it; a variable is named by its flag, as a bad one is (above).
  it("stops the launch with W114 when --lead, --fallback, --worker or --judge names one of the workers", () => {
    const w114 = (where: string, spec: string) =>
      `${where}${spec} is a Claude Code worker, which only the lead can hand tasks to; list it in --workers (or ` +
      '"workers" in settings.json)\n';
    const cases: [string[], Record<string, string>, string][] = [
      [["--lead", "claude-code"], {}, w114("--lead ", "claude-code")],
      [[], { TACHI_LEAD: "claude-code-api" }, w114("--lead ", "claude-code-api")],
      [["--lead", "ollama:none", "--fallback", "claude-code-api:opus"], {}, w114("--fallback ", "claude-code-api:opus")],
      [["--lead", "ollama:none", "--worker", "claude-code"], {}, w114("--worker ", "claude-code")],
      [["--lead", "ollama:none"], { TACHI_WORKER: "claude-code:opus" }, w114("--worker ", "claude-code:opus")],
      [["--lead", "ollama:none", "--judge", "claude-code"], {}, w114("--judge ", "claude-code")],
      [["--lead", "ollama:none"], homeWith('{"worker": "claude-code"}'), w114('settings.json: "worker": ', "claude-code")],
    ];
    for (const [args, env, said] of cases) {
      const r = tachi(...args, "-p", "hi", env);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(said);
    }
  });

  // Release 12c plan, step 2's second review (answers.md item 17): claude-code: and claude-code-api:, with no model, are
  // not among the workers (W113 refuses them in --workers), so W114 would send the user in a loop; each place gives the
  // error it gave before.
  it("gives a name of the workers with nothing after the colon the error a bad spec gets", () => {
    const bad = (spec: string) => `Expected <provider>:<model>, e.g. anthropic:claude-opus-5-5 (got "${spec}")\n`;
    const cases: [string[], Record<string, string>, string][] = [
      [["--lead", "claude-code:"], {}, bad("claude-code:")],
      [[], { TACHI_LEAD: "claude-code-api:" }, bad("claude-code-api:")],
      [["--lead", "ollama:none", "--fallback", "claude-code:"], {}, `--fallback: ${bad("claude-code:")}`],
      [["--lead", "ollama:none", "--worker", "claude-code-api:"], {}, `--worker: ${bad("claude-code-api:")}`],
      [["--lead", "ollama:none"], { TACHI_WORKER: "claude-code:" }, `--worker: ${bad("claude-code:")}`],
      [["--lead", "ollama:none", "--judge", "claude-code-api:"], {}, `--judge: ${bad("claude-code-api:")}`],
    ];
    for (const [args, env, said] of cases) {
      const r = tachi(...args, "-p", "hi", env);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(said);
    }
  });

  it("takes --max-tasks only as a whole number from 1", () => {
    for (const bad of ["0", "x", "1.5", "1e1", " 8 ", "0x10"]) {
      const r = tachi("--lead", "ollama:none", "--max-tasks", bad, "-p", "hi");
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`--max-tasks must be a whole number from 1 (got "${bad}")`);
    }
  });

  it("refuses a blank prompt instead of sending it", () => {
    for (const prompt of ["", "  "]) {
      const r = tachi("--lead", "ollama:none", "-p", prompt);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("-p needs a prompt");
    }
  });

  it("allows --raw only with -p, and without --json, which is already exact", () => {
    for (const args of [["--lead", "ollama:none", "--raw"], ["--lead", "ollama:none", "-p", "hi", "--json", "--raw"]]) {
      const r = tachi(...args);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("--raw works only with -p, and not with --json");
    }
  });

  // Release 8a final review (user, 2026-11-07): it would otherwise be ignored without a word.
  it("allows --fork-session only with -c or -r", () => {
    const r = tachi("--lead", "ollama:none", "-p", "hi", "--fork-session");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--fork-session works only with -c or -r");
  });

  it("warns that --raw output is not made safe for a terminal", () => {
    const r = tachi("--lead", "ollama:none", "-p", "hi", "--raw");
    expect(r.stderr).toContain("warning: --raw prints the answer exactly as the model wrote it");
  });

  it("asks for the Anthropic key before starting", () => {
    const r = tachi("--lead", "anthropic:claude-opus-5-5", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Set ANTHROPIC_API_KEY to use anthropic");
  });

  it("signs out of ChatGPT on its own, and says when nobody was signed in", () => {
    const data = path.join(tempDir("tachi-cli-"), "data");
    const r = tachi("logout", "chatgpt", { TACHI_DATA_DIR: data });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("Not signed in to ChatGPT.");
  });

  it("explains login's usage instead of starting a sign-in", () => {
    expect(tachi("login", "openai").stderr).toContain("Only ChatGPT has a login: `tachi login chatgpt`. Other providers use an API key.");
    const r = tachi("login", "chatgpt", "--account", "x");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Usage: tachi login chatgpt [--new | --account <number>]");
  });

  // Only the usage, so Docker is never run: the command's steps are tested with a stand-in Docker (tests/sandbox).
  it("explains tachi sandbox's usage, before any launch check", () => {
    const r = tachi("sandbox", "make");
    expect(r.code).toBe(1);
    expect(r.stderr.trim()).toBe("Usage: tachi sandbox build [claude-code]");
  });

  it("lists tachi sandbox's usage in the help, with claude-code", () => {
    expect(tachi("--help").stdout).toContain(
      "\n  tachi sandbox build [claude-code]                  build the sandbox's image, or the image Claude Code tasks use in it, after asking\n",
    );
  });

  it("with -p, leaves out instruction files from outside the project and says which, printing nothing about the rest", () => {
    const top = tempDir("tachi-cli-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    writeFileSync(path.join(top, "secret.md"), "secret");
    writeFileSync(path.join(proj, "CLAUDE.md"), `@${path.join(top, "secret.md")}`);
    const r = tachi("--lead", "ollama:none", "-p", "hi", { cwd: proj, TACHI_INSTRUCTIONS_TOP: top });
    expect(r.stderr).toContain(`note: 1 instruction file from outside the project left out, since nobody can approve it in -p mode: ${path.join(top, "secret.md")}, imported by ${path.join(proj, "CLAUDE.md")}`);
    expect(r.stderr).not.toContain("Instructions left out");
  });

  it("lists --classic and /screen in the help", () => {
    const help = tachi("--help").stdout;
    expect(help).toMatch(/^ {2}--classic /m);
    expect(help).toMatch(/\/screen\s+switches\s+between\s+full\s+screen\s+and\s+classic/);
  });

  // Release 8d plan, step 15 and question Q13: the one flag is declared, so it is no longer an unknown option.
  it("takes --no-memory, and lists it in the help", () => {
    const r = tachi("--lead", "ollama:none", "--no-memory");
    expect(r.stderr).not.toContain("--no-memory");
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
    const line = '  --no-memory       run this launch without long-term memory (to keep it off, set "memory": false)';
    expect(tachi("--help").stdout).toContain(`\n${line}\n`);
  });

  it("lists tachi review in the help", () => {
    expect(tachi("--help").stdout).toMatch(/^ {2}tachi review \[<name> \[--discard\]\] +list the copies kept for review, open one, or discard one$/m);
  });

  it("lists /settings, /keybindings and /vim in the help", () => {
    const help = tachi("--help").stdout;
    expect(help).toMatch(/\/settings\s+opens\s+the\s+settings\s+file\s+in\s+your\s+editor,\s+\/keybindings\s+opens\s+the\s+keys\s+file\s+in\s+your\s+editor/);
    expect(help).toMatch(/\/vim\s+switches\s+vim\s+mode\s+in\s+this\s+window,/);
  });

  // Release 6 plan, Task 23: Esc and Ctrl+T are actions the keys file can move (release 6 design, "Keys become named
  // actions"); Ctrl-C and Ctrl-D are reserved (bindings.ts, RESERVED).
  it("says in the help that Esc and Ctrl+T can be moved in the keys file, and Ctrl-C and Ctrl-D cannot", () => {
    expect(tachi("--help").stdout).toMatch(/Esc\s+and\s+Ctrl\+T\s+can\s+be\s+moved\s+in\s+the\s+keys\s+file;\s+Ctrl-C\s+and\s+Ctrl-D\s+cannot\./);
  });

  // Final review: the help showed --lead as needed, and never named the settings file.
  it("shows --lead as optional in the help, and says the options from --lead to --scroll-speed can be set in the settings file", () => {
    const help = tachi("--help").stdout;
    expect(help).toMatch(/^ {2}tachi \[--lead <provider:model>\] \[options\] +interactive session$/m);
    expect(help).toMatch(/^ {2}tachi \[--lead <provider:model>\] -p "<prompt>" +run one prompt, print the answer, exit$/m);
    const file = path.join("~", ".tachikoma", "settings.json"); // this machine's separator
    expect(help).toContain(`\n  Options --lead to --scroll-speed can also be set in ${file}; a flag or variable wins.\n`);
  });

  // Release 12c plan, step 27: the README's help block is --help's whole text, compared as two
  // complete texts after the same tidying of both (line endings, spaces at line ends, the last line
  // break). --help names the settings file with this system's separator (shownFile); the README
  // keeps its one spelling, put in before comparing.
  it("prints the help exactly as the README's help block gives it", () => {
    const readme = readFileSync(path.resolve("README.md"), "utf8");
    const heading = readme.indexOf("Other commands and options, from `node dist/cli.js --help`:");
    expect(heading).toBeGreaterThan(-1);
    const open = readme.indexOf("```", heading);
    const block = readme.slice(readme.indexOf("\n", open) + 1, readme.indexOf("```", open + 3));
    const tidy = (text: string) =>
      text
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .replace(/\n+$/, "");
    const help = tachi("--help").stdout.replaceAll(shownFile(), "~/.tachikoma/settings.json");
    expect(tidy(block)).toBe(tidy(help));
  });

  it("lists --scroll-speed in the help, and stops on a bad one, from the option or, in interactive mode, TACHI_SCROLL_SPEED", () => {
    expect(tachi("--help").stdout).toMatch(/^ {2}--scroll-speed <n> /m);
    let r = tachi("--lead", "ollama:none", "--scroll-speed", "abc", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--scroll-speed must be a number above 0, up to 20 (got "abc")');
    r = tachi("--lead", "ollama:none", { TACHI_SCROLL_SPEED: "21" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('TACHI_SCROLL_SPEED must be a number above 0, up to 20 (got "21")');
  });

  // Port 9, as below: the run gets as far as asking the model and fails there, with nothing sent anywhere.
  it("with -p, ignores TACHI_SCROLL_SPEED, as it does TACHI_CLASSIC", () => {
    const r = tachi("--lead", "openai:none", "-p", "hi", { TACHI_SCROLL_SPEED: "abc", OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
    expect(r.stderr).not.toContain("TACHI_SCROLL_SPEED");
    expect(r.stderr).toContain("Could not reach http://127.0.0.1:9/v1");
  });

  // Port 9 is one fetch refuses to connect to at all, so the run gets as far as asking the model and fails there,
  // with nothing sent anywhere.
  it("with -p, writes no screen or mouse codes", () => {
    const r = tachi("--lead", "openai:none", "-p", "hi", { OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
    expect(r.stderr).toContain("Could not reach http://127.0.0.1:9/v1");
    expect(r.stdout + r.stderr).not.toContain("\u001b[?"); // how the second screen's, the mouse's and the cursor's codes begin
  });

  // Release 8a plan, Task 2: the data folder is checked in the env given to the child, before it starts, so a launch
  // without one never writes the user's own error log; the user's folder is never listed. Port 9, as above.
  it("with -p, logs a provider error in the test's own data folder", () => {
    const { argv, options } = launch(["--lead", "openai:none", "-p", "hi", { OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" }]);
    const data = path.join(options.cwd, "data", "tachikoma");
    expect(options.env.TACHI_DATA_DIR).toBe(data);
    const r = spawnSync(process.execPath, argv, { ...options, input: "x\n", encoding: "utf8" });
    expect(r.stderr).toContain("Could not reach http://127.0.0.1:9/v1");
    const rows = readFileSync(projectFile("errors", options.cwd, data), "utf8").trim().split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!).message).toContain("Could not reach http://127.0.0.1:9/v1");
  });

  // The test-env fix before release 12b plan step 30: a start is given the pretend home's AppData folders, and none of
  // the user's own Tachikoma settings or provider variables. This test's process is given made-up ones, as a user's
  // would be, and a module of the test's own, loaded first in the real start, writes down its home folder, its AppData
  // folders and the names of the Tachikoma and provider variables it was given with a value.
  it("starts with the pretend home's AppData folders, and none of the user's own Tachikoma or provider variables", () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const made = ["TACHI_WORKER", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
    for (const name of made) vi.stubEnv(name, "made-up");
    const { argv, options } = launch(["--help"]);
    const home = path.join(options.cwd, "home");
    const seen = path.join(options.cwd, "seen.json");
    const probe = `import { writeFileSync } from "node:fs"; import { homedir } from "node:os"; ` +
      "const names = Object.keys(process.env)" +
      ".filter((n) => /^(tachi|anthropic|openai|openrouter|moonshot)_/i.test(n) && process.env[n]); " +
      `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ home: homedir(), ` +
      "appData: process.env.APPDATA ?? null, localAppData: process.env.LOCALAPPDATA ?? null, names: names.sort() }));";
    argv.splice(0, 0, "--import", `data:text/javascript,${encodeURIComponent(probe)}`);
    expect(spawnSync(process.execPath, argv, { ...options, encoding: "utf8" }).status).toBe(0);
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({
      home,
      appData: path.join(home, "AppData", "Roaming"),
      localAppData: path.join(home, "AppData", "Local"),
      names: ["TACHI_DATA_DIR", "TACHI_INSTRUCTIONS_TOP", "TACHI_TEST_BUILD"],
    });
  });

  it("refuses interactive mode without a terminal, before starting the interface", () => {
    const r = tachi("--lead", "ollama:none");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
    expect(r.stderr).not.toContain("    at "); // no stack trace
  });

  // Release 6 design, "The settings file". The stand-in terminal stops an interactive start, as above, once the lead is made.
  it("takes the lead from the settings file when no flag gives one", () => {
    const r = tachi(homeWith('{"lead": "ollama:none"}'));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
  });

  it("with no lead anywhere, says how to set one in the settings file", () => {
    const r = tachi();
    expect(r.code).toBe(1);
    const file = path.join("~", ".tachikoma", "settings.json"); // this machine's separator
    expect(r.stderr).toContain(`No lead model given. Pass --lead, set TACHI_LEAD, or put "lead": "<provider:model>" in ${file}.`);
  });

  // Release 5's order: no lead, a blank -p, --raw, then the flags; the settings file's own
  // problem, new in release 6, before them all.
  it("says what is wrong in release 5's order, the settings file's own problem first", () => {
    let r = tachi("--mode", "x");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^No lead model given\./);
    r = tachi("--lead", "ollama:none", "-p", "", "--mode", "x");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^-p needs a prompt\n/);
    r = tachi("--lead", "ollama:none", "-p", "hi", "--raw", "--mode", "x");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^warning: --raw prints the answer exactly as the model wrote it; .*\n--mode must be one of: /);
    r = tachi("--mode", "x", homeWith('{"effort": "x"}'));
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^settings\.json: "effort" must be one of: /);
  });

  it("stops on a broken settings file, with its problem", () => {
    let r = tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"mode": "x"}'));
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^settings\.json: "mode" must be one of: ask, project, auto, never \(got "x"\)/);
    r = tachi("--lead", "ollama:none", "-p", "hi", homeWith("{"));
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^settings\.json is not valid JSON: /);
  });

  // Release 7 plan, Task 7 and choice 1: `never` only with copy mode, so nothing reaches the folder before the user has
  // reviewed it, from the flag or the file, with -p and without; live link is not enough. Without -p the stand-in terminal
  // would stop the start later, so the refusal comes first. Seven starts.
  it("refuses never mode without --sandbox copy, from --mode or the settings file, with and without -p", { timeout: 60_000 }, () => {
    const needs = "never needs --sandbox copy, so nothing reaches your folder before you have reviewed it; launch with --sandbox copy --mode never.\n";
    const flag = [["--mode", "never", "-p", "hi"], ["--mode", "never"], ["--mode", "never", "--sandbox", "live", "-p", "hi"]];
    for (const args of flag) {
      const r = tachi("--lead", "ollama:none", ...args);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(`--mode ${needs}`);
    }
    for (const r of [tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"mode": "never"}')), tachi("--lead", "ollama:none", homeWith('{"mode": "never"}'))]) {
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(`settings.json: "mode": ${needs}`);
    }
    // A flag still wins over the file, so --mode ask starts, and so does auto.
    expect(tachi("--lead", "ollama:none", "--mode", "ask", homeWith('{"mode": "never"}')).stderr).toContain("Interactive mode needs a terminal; use -p");
    expect(tachi("--lead", "ollama:none", "--mode", "auto").stderr).toBe('Interactive mode needs a terminal; use -p "<prompt>" to run one prompt.\n');
  });

  // Release 7 plan, Task 21: copy mode is built, so it launches, and never with it, from the flag or the settings file.
  // PATH is an empty folder of the test's own, so the launch stops at its Docker step with Docker not installed, having
  // passed the mode's check, and no case here runs Docker. The project is a folder of its own, beside the pretend home, so
  // choice 13's refusal does not come first. Five starts.
  it("launches copy mode, and never with it, from the flag or the settings file, as far as Docker", { timeout: 60_000 }, () => {
    const top = tempDir("tachi-cli-");
    const proj = path.join(top, "proj");
    const empty = path.join(top, "empty");
    mkdirSync(proj);
    mkdirSync(empty);
    const where = { cwd: proj, PATH: empty, Path: empty, TACHI_DATA_DIR: path.join(top, "data") };
    const notInstalled = `${NOT_INSTALLED}\n`;
    for (const r of [
      tachi("--lead", "ollama:none", "--sandbox", "copy", "-p", "hi", where),
      tachi("--lead", "ollama:none", "--sandbox", "copy", "--mode", "never", "-p", "hi", where),
      tachi("--lead", "ollama:none", "-p", "hi", { ...where, ...homeWith('{"sandbox": "copy", "mode": "never"}') }),
    ]) {
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(notInstalled);
    }
    // A flag wins over the file, so --sandbox off starts.
    expect(tachi("--lead", "ollama:none", "--sandbox", "off", homeWith('{"sandbox": "copy"}')).stderr).toContain("Interactive mode needs a terminal; use -p");
    const r = tachi("--lead", "ollama:none", "--sandbox", "x", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('--sandbox must be one of: off, live, copy (got "x")\n');
  });

  // Choice 29: headless copy mode names the copy kept for review on stderr, after the answer (cli.tsx).
  it("words the headless line naming the copy kept for review", () => {
    expect(keptForReview("0d6c1f2e")).toBe("Changes kept for review: tachi review 0d6c1f2e");
  });

  // Task 16: live link's first step is choice 13's refusal, before Docker is asked anything. Here the project folder holds
  // the pretend home folder, so the real command stops there, and no case here reaches Docker. Two starts.
  it("refuses live link on a folder that holds the home folder, from the flag or the settings file, before Docker", { timeout: 60_000 }, () => {
    const top = tempDir("tachi-cli-");
    const home = path.join(top, "home");
    mkdirSync(path.join(home, ".tachikoma"), { recursive: true });
    writeFileSync(path.join(home, ".tachikoma", "settings.json"), '{"sandbox": "live"}');
    const where = { cwd: top, HOME: home, USERPROFILE: home, TACHI_DATA_DIR: path.join(tmpdir(), "tachi-cli-no-data") };
    const refusal =
      `The sandbox cannot run on ${top}: it holds Tachikoma's settings folder, which must never be in the box. ` +
      "Start Tachikoma in a project folder.\n";
    for (const r of [tachi("--lead", "ollama:none", "--sandbox", "live", "-p", "hi", where), tachi("--lead", "ollama:none", "-p", "hi", where)]) {
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(refusal);
    }
  });

  // Release 7 plan, choice 22: the network setting acts only in the sandbox, so --network without it is said once at
  // launch, and the session starts. The file's entry is not warned of, as only a flag is typed for this launch.
  // Five starts.
  it("warns that --network was ignored without the sandbox, and starts", { timeout: 60_000 }, () => {
    const started = 'Interactive mode needs a terminal; use -p "<prompt>" to run one prompt.\n'; // the stand-in terminal stops it there
    for (const net of ["on", "off", "sites"]) {
      const r = tachi("--lead", "ollama:none", "--network", net);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(`--network acts only with the sandbox on; it was ignored\n${started}`);
    }
    expect(tachi("--lead", "ollama:none", homeWith('{"network": "on"}')).stderr).toBe(started);
    const r = tachi("--lead", "ollama:none", "--network", "x", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('--network must be one of: off, on, sites (got "x")\n');
  });

  // Release 7 plan, Task 7: the judge is made at launch, as --worker is, so a bad one stops it in its own words.
  it("names --judge, or the settings file's judge, when its value is bad", () => {
    const bad = 'Expected <provider>:<model>, e.g. anthropic:claude-opus-5-5 (got "nope")\n';
    let r = tachi("--lead", "ollama:none", "--judge", "nope", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`--judge: ${bad}`);
    r = tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"judge": "nope"}'));
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`settings.json: "judge": ${bad}`);
  });

  it("describes the four modes and --sandbox, --network and --judge in the help, one line each", () => {
    const help = tachi("--help").stdout;
    expect(help).toContain(
      [
        "  --mode <mode>     when to ask before acting (default: ask):",
        "                    ask: before each write and shell command, and before anything outside the project",
        "                    project: before shell commands and anything outside the project",
        "                    auto: reads and edits in the project run, the judge model decides the rest,",
        "                          and dangerous commands ask you",
        "                    never: never ask; only with --sandbox copy, where you review changes at the end",
        "  --sandbox <how>   off | live | copy (default: off): commands run in Docker on this folder or a copy",
        // W11 (8c-2b plan, Step 11): one line in the help.
        "  --network <net>   off | on | sites (default: off): whether commands in the sandbox can reach the internet;" +
          ' sites allows only the settings\' "allowedSites"',
        "  --judge <spec>    the model that judges in auto mode; the lead's model unless set",
        "",
      ].join("\n"),
    );
  });

  // The security review's finding 2: a bad value in the settings file reaches stderr with its control characters as
  // escapes, so an OSC 52 in it cannot set the clipboard, nor any other code act on the terminal. Nine starts.
  it("prints the settings file's problems and warnings with control characters as escapes", { timeout: 60_000 }, () => {
    const osc = "\\u001b]52;c;ZWNobyBwd25lZA==\\u0007"; // ESC and BEL, as JSON writes them
    const runs = [
      ...["mode", "effort", "screen", "editorMode"].map((name) => tachi("--lead", "ollama:none", "-p", "hi", homeWith(`{"${name}": "${osc}"}`))),
      tachi("--lead", "ollama:none", "-p", "hi", homeWith(`{"status": ["${osc}"]}`)),
      tachi("-p", "hi", homeWith(`{"lead": "${osc}"}`)),
      tachi("--lead", "ollama:none", "-p", "hi", homeWith(`{"fallback": "${osc}"}`)),
      tachi("--lead", "ollama:none", "-p", "", homeWith(`{"${osc}": 1}`)), // a warning, then -p's own problem
    ];
    // Not JSON: the line and column only, none of the file's text (release 12c plan, step 20, answers 52 and 53;
    // this expectation from step 28).
    const notJson = tachi("--lead", "ollama:none", "-p", "hi", homeWith("\u001b]52;c;ZWNobyBwd25lZA==\u0007"));
    for (const r of runs) {
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("\\u001b]52;c;ZWN");
      expect(r.stderr).not.toMatch(/[\u001b\u0007]/);
    }
    expect(notJson.code).toBe(1);
    expect(notJson.stderr).toContain("settings.json is not valid JSON: line 1, column 1");
    expect(notJson.stderr).not.toContain("ZWN");
    expect(notJson.stderr).not.toMatch(/[\u001b\u0007]/);
  });

  it("warns of an unknown settings entry on stderr, and starts", () => {
    const r = tachi(homeWith('{"lead": "ollama:none", "leed": "x"}'));
    expect(r.stderr).toContain('settings.json: "leed" is not a setting; it was left out\n');
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
  });

  it("starts on a settings file that begins with a byte-order mark, as Windows PowerShell 5.1 writes it", () => {
    const r = tachi(homeWith(`${String.fromCharCode(0xfeff)}{"lead": "ollama:none"}`));
    expect(r.stderr).not.toContain("settings.json");
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
  });

  it("starts with the defaults on an empty settings file, or one of only spaces and line breaks", () => {
    for (const text of ["", " \r\n "]) {
      const r = tachi("--lead", "ollama:none", homeWith(text));
      expect(r.stderr).not.toContain("settings.json");
      expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
    }
  });

  it("with -p, still stops on a bad scrollSpeed in the settings file, which is checked whole", () => {
    const r = tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"scrollSpeed": 50}'));
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('settings.json: "scrollSpeed" must be a number above 0, up to 20 (got "50")');
  });

  it("lets a flag win over the settings file", () => {
    const r = tachi("--lead", "ollama:none", homeWith('{"lead": "nope"}'));
    expect(r.stderr).toContain("Interactive mode needs a terminal; use -p");
  });

  it("names the settings entry when a model it gives is bad", () => {
    expect(tachi("-p", "hi", homeWith('{"lead": "nope"}')).stderr).toMatch(/^settings\.json: "lead": Expected <provider>:<model>/);
    expect(tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"fallback": "nope"}')).stderr).toMatch(/^settings\.json: "fallback": Expected/);
    expect(tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"worker": "nope"}')).stderr).toMatch(/^settings\.json: "worker": Expected/);
  });

  // Release 7 plan, Task 4: while any kind of the dangerous-command check is off, each launch says so in one line. Port 9,
  // as below: the run gets as far as asking the model and fails there, with nothing sent anywhere. Each such launch makes
  // its own data folder private for the error log, 6.8-7.4 s alone (2026-11-06; release 8a plan, Task 2), so the case
  // has the describe's 15 s for each of its three launches.
  it("says at launch which kinds of the dangerous-command check are off, and nothing while none is", { timeout: 45_000 }, () => {
    const unreachable = { OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    const run = (rules: string) => tachi("-p", "hi", { ...homeWith(`{"lead": "openai:none", "dangerousCommands": ${rules}}`), ...unreachable });
    const off = run('{"off": ["installing software", "sending files out"]}');
    expect(off.stderr).toMatch(/^The dangerous-command check is off for: installing software, sending files out; in auto and never, those commands run without it\.\n/);
    expect(off.stderr).toContain("Could not reach http://127.0.0.1:9/v1");
    for (const none of ['{"add": ["make deploy"]}', '{"off": []}']) expect(run(none).stderr).not.toContain("dangerous-command check");
  });

  it("stops the launch on a bad dangerousCommands entry", () => {
    const r = tachi("--lead", "ollama:none", "-p", "hi", homeWith('{"dangerousCommands": {"off": ["installing"]}}'));
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^settings\.json: "dangerousCommands\.off" must be a list of: wiping or formatting disks, .* \(got "installing"\)\n$/);
  });

  // Release 7 plan, Task 8: when git's settings cannot be read at launch, it says so in one line and starts, with only the
  // fixed list protecting. The user settings file here is the test's own, of 12,000 entries of 100 letters, so git's
  // listing of it passes Node's execFile maxBuffer (1 MiB) and the run fails as git killed by a signal would. Port 9, as
  // below: the run then gets as far as asking the model and fails there. 15 s for each of its two launches, as above.
  it.skipIf(!onPath("git"))("says at launch when git's settings could not be read, and starts", { timeout: 30_000 }, () => {
    const dir = tempDir("tachi-cli-git-");
    const big = path.join(dir, "big.gitconfig");
    writeFileSync(big, `[sample]\n${Array.from({ length: 12_000 }, (_, i) => `\tkey${i} = ${"x".repeat(100)}\n`).join("")}`);
    const unreachable = { OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    const r = tachi("--lead", "openai:none", "-p", "hi", { GIT_CONFIG_GLOBAL: big, ...unreachable });
    expect(r.stderr).toMatch(/^git's settings could not be read \(stdout maxBuffer length exceeded\); only the fixed list of protected paths applies\n/);
    expect(r.stderr).toContain("Could not reach http://127.0.0.1:9/v1");
    expect(tachi("--lead", "openai:none", "-p", "hi", unreachable).stderr).not.toContain("git's settings");
  });

  // Release 7 plan, choice 65: in -p, a judge that cannot be reached refuses the action as a no does, says so on stderr,
  // and fails no run. The lead and the judge are a stand-in for OpenAI's chat completions that this test serves on the
  // loopback address: the lead asks to read a made-up file outside the project, then answers; the judge's request fails.
  it("with -p in auto, says a judge's error on stderr, refuses the action, and still ends as the run did", async () => {
    const top = tempDir("tachi-cli-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const notes = path.join(top, "elsewhere", "notes.txt");
    const sent: { model: string; messages: { role: string; content?: unknown }[] }[] = [];
    // An async handler, as FakeOpenAI's, answering 500 if it throws, so a mistake here fails the run, not the test file.
    const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body) as (typeof sent)[number];
      sent.push(request);
      const json = (status: number, o: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (request.model === "judge") return void json(400, { error: { message: "the judge is down", type: "invalid_request_error" } });
      const first = !request.messages.some((m) => m.role === "tool");
      const call = { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: notes }) } };
      const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
      json(200, { id: "r", object: "chat.completion", created: 0, model: request.model, choices: [{ index: 0, finish_reason: first ? "tool_calls" : "stop", message }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    };
    const server = http.createServer(
      (req, res) =>
        void handle(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const r = await tachiLater("--lead", "openai:lead", "--judge", "openai:judge", "--mode", "auto", "-p", "read the notes", { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url });
    expect(r.stderr).toBe("judge: 400 the judge is down\n");
    expect(r.stdout).toBe("done\n");
    expect(r.code).toBe(0);
    expect(sent.map((x) => x.model)).toEqual(["lead", "judge", "lead"]);
    expect(sent[2]!.messages.at(-1)).toMatchObject({ role: "tool", content: "Error: The judge refused: the judge could not be reached: 400 the judge is down" }); // the provider marks a refused call so
  });

  // Release 8b plan, Task 6 (the user's choice, 2026-11-09): a call a PreToolUse hook refused fails a -p run, as a refusal
  // the gate's ask reports does. The lead is a stand-in served on the loopback address, as above: it asks to read a file in
  // the project, which -p would read unasked, then answers. The hook is a Node script of the test's own, in exec form.
  it.each([
    ["a deny", { permissionDecision: "deny", permissionDecisionReason: "not the notes" }, "Error: not the notes"],
    [
      "an ask -p cannot put",
      { permissionDecision: "ask", permissionDecisionReason: "Sure?" },
      "Error: Not allowed: a PreToolUse hook asked for this call to be approved (Sure?), and -p cannot ask.",
    ],
  ])("with -p, fails the run with exit code 1 when a PreToolUse hook refuses a call: %s", async (_name, decided, told) => {
    const top = tempDir("tachi-cli-hook-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    const script = path.join(top, "hook.cjs");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decided } }))});`);
    const hooks = { PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const sent: { messages: { role: string; content?: unknown }[] }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const request = JSON.parse(body) as (typeof sent)[number];
        sent.push(request);
        const first = !request.messages.some((m) => m.role === "tool");
        const call = { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) } };
        const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "read the notes", env);
    expect(r).toMatchObject({ code: 1, stdout: "done\n" });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.messages.at(-1)).toMatchObject({ role: "tool", content: told });
  });

  // Release 8e plan, step 8 (Q7; Codex round 1, point 10; round 3, point 7): in -p a PermissionRequest hook runs where the
  // call would be refused, and its deny fails the run as any refused call does, through the real wiring. The lead is a
  // stand-in served on the loopback address, as above: it asks to read a file outside the project, beside it in the test's
  // own folder, which -p refuses today as it would need approval, then answers. The hook leaves a marker file, so the test
  // knows it ran. Its own limit: the run pays the -p start of about 7.5 s ("Before you start").
  it.each([
    ["a deny fails the run with exit code 1, the hook's message to the model and W1 on stderr", "deny", 1, "Error: not the notes", "note: A PermissionRequest hook refused read_file: not the notes\n"],
    ["an allow reads the file and exits 0", "allow", 0, "     1\tmade-up notes", ""],
  ] as const)("with -p, a PermissionRequest hook runs for a call -p would refuse: %s", { timeout: 60_000 }, async (_name, behavior, code, told, stderr) => {
    const top = tempDir("tachi-cli-permission-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const notes = path.join(top, "elsewhere", "notes.txt");
    mkdirSync(path.dirname(notes));
    writeFileSync(notes, "made-up notes\n");
    const marker = path.join(top, "hook-ran");
    const decision = behavior === "deny" ? { behavior, message: "not the notes" } : { behavior };
    const said = JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
    const script = path.join(top, "hook.cjs");
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "");\nprocess.stdout.write(${JSON.stringify(said)});`);
    const hooks = { PermissionRequest: [{ matcher: "Read", hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const sent: { messages: { role: string; content?: unknown }[] }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const request = JSON.parse(body) as (typeof sent)[number];
        sent.push(request);
        const first = !request.messages.some((m) => m.role === "tool");
        const call = { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: notes }) } };
        const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "read the notes", env);
    expect(existsSync(marker)).toBe(true);
    expect(r).toEqual({ code, stdout: "done\n", stderr });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.messages.at(-1)).toMatchObject({ role: "tool", content: told });
  });

  // Background commands plan, Task 11 (design, "With -p"): after its answer the run waits while a background command runs,
  // and the command's ending gets a turn, whose answer is printed too. The lead is a stand-in served on the loopback
  // address, as above; a PreToolUse hook of the test's own allows the command, as -p asks nobody. Its own limit: the run
  // pays the -p start of about 7.5 s ("Before you start").
  it("with -p, waits for a background command and prints the answer its ending gets too", { timeout: 60_000 }, async () => {
    const top = tempDir("tachi-cli-wait-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const script = path.join(top, "allow.cjs");
    const allow = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
    writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify(allow))});`);
    const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const command = `node -e "setTimeout(() => console.log('done'), 300)"`;
    const sent: { messages: { role: string; content?: unknown }[] }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const request = JSON.parse(body) as (typeof sent)[number];
        sent.push(request);
        const first = !request.messages.some((m) => m.role === "tool");
        const ending = JSON.stringify(request.messages.at(-1)).includes("Background command t1");
        const call = { id: "c1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command, background: true }) } };
        const said = ending ? "It printed done." : "Started it.";
        const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: said };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "run it in the background", env);
    expect(r).toMatchObject({ code: 0, stdout: "Started it.\nIt printed done.\n" });
    expect(sent).toHaveLength(3);
    expect(sent[1]!.messages.at(-1)).toMatchObject({ role: "tool", content: "Started t1 in the background." });
    expect(JSON.stringify(sent[2]!.messages.at(-1))).toContain(`Background command t1 (${command.replaceAll('"', '\\"')}) ended with exit code 0:\\ndone`);
  });

  // Release 8b plan, Task 8 and choice 9: a prompt a UserPromptSubmit hook blocked, and any hook's continue: false, end a
  // -p run with exit code 1 and the grey line as a note on its error output; with --json, as a hook-note line of its own
  // (the user's choice, 2026-11-09). The lead is the stand-in above, which asks to read a file, then answers.
  const blocked = "A UserPromptSubmit hook blocked the prompt: not today";
  it.each([
    ["a UserPromptSubmit hook blocks the prompt", "UserPromptSubmit", { decision: "block", reason: "not today" }, 0, blocked, false],
    ["a PreToolUse hook stops the turn", "PreToolUse", { continue: false, stopReason: "enough" }, 1, "A PreToolUse hook stopped the turn: enough", false],
    ["a UserPromptSubmit hook blocks the prompt, under --json", "UserPromptSubmit", { decision: "block", reason: "not today" }, 0, blocked, true],
  ])("with -p, fails the run with exit code 1 when %s, with its line", async (_name, event, said, requests, line, json) => {
    const flags = json ? ["--json"] : [];
    const top = tempDir("tachi-cli-hook-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    const script = path.join(top, "hook.cjs");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify(said))});`);
    const hooks = { [event]: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    let asked = 0;
    const server = http.createServer((req, res) => {
      req.resume().on("end", () => {
        const call = { id: `c${++asked}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) } };
        const message = { role: "assistant", content: null, tool_calls: [call] };
        const choice = { index: 0, finish_reason: "tool_calls", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "read the notes", ...flags, env);
    const out = json ? { stdout: `${JSON.stringify({ event: "hook-note", data: line })}\n`, stderr: "" } : { stdout: "", stderr: `note: ${line}\n` };
    expect(r).toEqual({ code: 1, ...out });
    expect(asked).toBe(requests);
  });

  // Release 8b plan, Task 9 (Task 8's code review): a Stop hook's continue: false comes after the model's final answer, so
  // -p still prints that answer, then fails the run with its line, as any hook's continue: false does (choice 9).
  const keptEight = `${"note: A Stop hook kept the turn going: again\n".repeat(8)}note: Stop hooks kept the turn going 8 times in a row; it ends here.\n`;
  it.each([
    [
      "prints the answer a Stop hook's continue: false came after, and fails the run with its line",
      { continue: false, stopReason: "enough" },
      1,
      1,
      "note: A Stop hook stopped the turn: enough\n",
    ],
    // Task 9's code review: the turn ends at the limit as a normal end does, so the run does not fail.
    ["prints the answer and exits 0 when Stop hooks keep the turn going 8 times in a row", { decision: "block", reason: "again" }, 0, 9, keptEight],
  ])("with -p, %s", async (_name, said, code, requests, stderr) => {
    const top = tempDir("tachi-cli-hook-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const script = path.join(top, "hook.cjs");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify(said))});`);
    const hooks = { Stop: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    let asked = 0;
    const server = http.createServer((req, res) => {
      req.resume().on("end", () => {
        asked++;
        const choice = { index: 0, finish_reason: "stop", message: { role: "assistant", content: "The notes are made up." } };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "read the notes", env);
    expect(r).toEqual({ code, stdout: "The notes are made up.\n", stderr });
    expect(asked).toBe(requests);
  });

  // Release 8b plan, Task 12 (second round, finding 1): a hook's failure never fails a -p run; its line goes to the error
  // output as `hook: <line>`, and a grey line as `note: <line>`, escaped (Task 6's review). The lead is a stand-in served on
  // the loopback address, as above: it asks to read a file in the project, then answers.
  it("with -p, exits 0 when a PreToolUse hook fails and the run then answers, with the hook's lines escaped on its error output", async () => {
    const top = tempDir("tachi-cli-hook-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    const broken = path.join(top, "broken.cjs");
    writeFileSync(broken, 'process.stderr.write("broken\\n"); process.exitCode = 1;');
    const said = path.join(top, "said.cjs");
    writeFileSync(said, 'process.stdout.write(JSON.stringify({ systemMessage: "look\\u0007\\nnow" }));');
    const run = (script: string) => ({ type: "command", command: process.execPath, args: [script] });
    const hooks = { PreToolUse: [{ matcher: "Read", hooks: [run(broken), run(said)] }] };
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const first = !(JSON.parse(body) as { messages: { role: string }[] }).messages.some((m) => m.role === "tool");
        const call = { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) } };
        const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "read the notes", env);
    expect(r).toEqual({
      code: 0,
      stdout: "done\n",
      stderr: `hook: PreToolUse hook failed: ${process.execPath} ${broken} exited with code 1: broken\nnote: PreToolUse hook: look\\u0007⏎now\n`,
    });
  });

  // Second round, finding 3: a subagent's lines reach -p's error output through the lead's bus, each naming it. The
  // stand-in answers the lead with a delegate call, then "done", and the subagent, which -p runs in the foreground, with
  // text; the SubagentStop hook blocks once, saying a systemMessage, then stops the subagent.
  it("with -p, writes a subagent's systemMessage, its SubagentStop block and its stop to the error output, each naming it", async () => {
    const top = tempDir("tachi-cli-hook-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const script = path.join(top, "hook.cjs");
    const count = path.join(top, "count");
    writeFileSync(
      script,
      `const fs = require("fs");
process.stdin.resume().on("end", () => {
  const n = (fs.existsSync(${JSON.stringify(count)}) ? Number(fs.readFileSync(${JSON.stringify(count)}, "utf8")) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(count)}, String(n));
  process.stdout.write(JSON.stringify(n === 1 ? { decision: "block", reason: "again", systemMessage: "hi" } : { continue: false, stopReason: "enough" }));
});`,
    );
    const hooks = { SubagentStop: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const { messages } = JSON.parse(body) as { messages: { role: string; content?: unknown }[] };
        const subagent = messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("look around"));
        const first = !messages.some((m) => m.role === "tool");
        const call = { id: "c1", type: "function", function: { name: "delegate", arguments: JSON.stringify({ description: "look", task: "look around" }) } };
        const message = subagent
          ? { role: "assistant", content: "found it" }
          : first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: !subagent && first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const r = await tachiLater("--lead", "openai:lead", "-p", "look", env);
    expect(r).toEqual({
      code: 0,
      stdout: "done\n",
      stderr: "note: t1: SubagentStop hook: hi\nnote: A SubagentStop hook kept t1 going: again\nnote: t1: A SubagentStop hook stopped the turn: enough\n",
    });
  });

  // Release 12b plan, step 20: with the sandbox off, delegate offers `write`, and -p waits for a writer as for any
  // subagent. The stand-in answers the lead with a delegate call with write: true, then "done"; the writer writes new.txt
  // in its copy, then answers. In project mode the ordinary file merges unasked into the project, the lead's tool result
  // is the writer's answer then W66, and no copy is left in the data folder.
  it("with -p and the sandbox off, a delegate call with write merges the writer's file into the project", async () => {
    const top = tempDir("tachi-cli-write-");
    const proj = path.join(top, "proj");
    const data = path.join(top, "data");
    mkdirSync(proj);
    const results: string[] = [];
    let offered: unknown;
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const { messages, tools } = JSON.parse(body) as { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string; parameters: { properties: object } } }[] };
        const writer = messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("add the file"));
        const first = !messages.some((m) => m.role === "tool");
        if (!writer) {
          offered ??= tools?.find((t) => t.function.name === "delegate")?.function.parameters.properties;
          for (const m of messages) if (m.role === "tool") results.push(String(m.content));
        }
        const call = (name: string, args: object) => ({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } });
        const message = first
          ? { role: "assistant", content: null, tool_calls: [writer ? call("write_file", { path: "new.txt", content: "hi\n" }) : call("delegate", { description: "add", task: "add the file", write: true })] }
          : { role: "assistant", content: writer ? "added" : "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith("{}") };
    const r = await tachiLater("--lead", "openai:lead", "--mode", "project", "-p", "add a file", env);
    expect(r).toEqual({ code: 0, stdout: "done\n", stderr: "" });
    expect(Object.keys(offered as object)).toEqual(["description", "task", "background", "write"]);
    expect(readFileSync(path.join(proj, "new.txt"), "utf8")).toBe("hi\n");
    expect(results).toEqual(["added\n\nMerged 1 file from t1: new.txt (added)."]);
    // Only the session's folder is left in writers/, no copy in it (a lock file beside a copy aside).
    const left = readdirSync(path.join(data, "writers"), { recursive: true }).map(String);
    expect(left.filter((p) => p.includes(path.sep) && !p.endsWith(".lock"))).toEqual([]);
  });

  // Release 12b plan, step 31: in ask mode the merge needs the user's yes, which nobody can give in -p, so the writer's
  // copy is kept, and the run's end says W88 on stderr; the copy is listed as kept.
  it("with -p, says on stderr at the end that a writer's changes are kept for review (W88)", async () => {
    const top = tempDir("tachi-cli-kept-");
    const proj = path.join(top, "proj");
    const data = path.join(top, "data");
    mkdirSync(proj);
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const { messages } = JSON.parse(body) as { messages: { role: string; content?: unknown }[] };
        const writer = messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("add the file"));
        const first = !messages.some((m) => m.role === "tool");
        const call = (name: string, args: object) => ({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } });
        const message = first
          ? { role: "assistant", content: null, tool_calls: [writer ? call("write_file", { path: "new.txt", content: "hi\n" }) : call("delegate", { description: "add", task: "add the file", write: true })] }
          : { role: "assistant", content: writer ? "added" : "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith("{}") };
    const r = await tachiLater("--lead", "openai:lead", "--mode", "ask", "-p", "add a file", env);
    expect(r.stdout).toBe("done\n");
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe("Changes of 1 subagent are kept for review; tachi review lists them.");
    expect(readdirSync(proj)).toEqual([]);
    const [session] = readdirSync(path.join(data, "writers"));
    expect((await keptCopies(session!, data)).map((k) => k.record.id)).toEqual(["t1"]);
  });

  // Review of step 31 (answer 112, finding 5): the window's end says W88 too, after it has closed. The writer's file is
  // also made in the project while it runs, so its merge holds a conflict, asks nothing, and its copy is kept.
  it("in the window, says on stderr once it has closed that a writer's changes are kept for review (W88)", { timeout: 60_000 }, async () => {
    const top = tempDir("tachi-cli-keptw-");
    const proj = path.join(top, "proj");
    const data = path.join(top, "data");
    mkdirSync(proj);
    let ended = false;
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const { messages } = JSON.parse(body) as { messages: { role: string; content?: unknown }[] };
        const writer = messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("add the file"));
        const first = !messages.some((m) => m.role === "tool");
        if (writer && !first) writeFileSync(path.join(proj, "new.txt"), "the project's own\n");
        if (!writer && !first) ended = true;
        const call = (name: string, args: object) => ({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } });
        const message = first
          ? { role: "assistant", content: null, tool_calls: [writer ? call("write_file", { path: "new.txt", content: "hi\n" }) : call("delegate", { description: "add", task: "add the file", write: true })] }
          : { role: "assistant", content: writer ? "added" : "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const w = windowLater("--lead", "openai:lead", { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...homeWith("{}") });
    await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain("openai:lead"), { timeout: 15_000 });
    w.write("add a file");
    await sleep(200);
    w.write("\r");
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 30_000 });
    expect(await w.exit()).toBe(0);
    // The last line written, the terminal's own codes aside.
    const lines = stripVTControlCharacters(w.stderr()).split("\n").map((l) => l.trim()).filter(Boolean);
    expect(lines.at(-1)).toBe("Changes of 1 subagent are kept for review; tachi review lists them.");
    expect(readFileSync(path.join(proj, "new.txt"), "utf8")).toBe("the project's own\n");
  });

  // Port 9, as above: the run gets as far as asking the model and fails there, with nothing sent anywhere.
  it("with -p, runs on the settings file's lead", () => {
    const r = tachi("-p", "hi", { ...homeWith('{"lead": "openai:none"}'), OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
    expect(r.stderr).toContain("Could not reach http://127.0.0.1:9/v1");
  });

  // Release 10 plan, step 12's review (the user's choice): the lines for skills skipped at load are said once, grey, at
  // the window's launch.
  it("says a skill skipped at load once in the window's launch lines", { timeout: 60_000 }, async () => {
    const home = homeWith("{}");
    mkdirSync(path.join(home.HOME, ".tachikoma", "skills", "broken"), { recursive: true }); // a skill with no SKILL.md
    const w = windowLater("--lead", "ollama:none", home);
    // Run together, as the window wraps a long line.
    const said = () => stripVTControlCharacters(w.stdout()).replace(/\s+/g, "");
    await vi.waitFor(() => expect(said()).toContain("broken:ithasnoSKILL.md."), { timeout: 15_000 });
    expect(await w.exit()).toBe(0);
    expect(said().split("Skippedtheskillin")).toHaveLength(2);
  });

  // Release 10 plan, step 18 (Q3 (a), Q32 (a)): a skill typed with -p. The lead is a stand-in for OpenAI's chat
  // completions on the loopback address, as above, answering "done" and keeping each request's last message; the skills
  // are the pretend home's, each folder's SKILL.md the text given ("" leaves the folder without one); `hooks` are made
  // with the test's own folder, where a skill's command would write.
  async function typedRun(o: {
    prompt: string; skills?: Record<string, string>; hooks?: (top: string) => object;
    calls?: (n: number, home: string) => object | undefined; // the tool call request `n` is answered with, else "done"
  }) {
    const top = tempDir("tachi-cli-typed-");
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const home = homeWith(JSON.stringify(o.hooks ? { hooks: o.hooks(top) } : {}));
    for (const [name, text] of Object.entries(o.skills ?? {})) {
      const dir = path.join(home.HOME, ".tachikoma", "skills", name);
      mkdirSync(dir, { recursive: true });
      if (text) writeFileSync(path.join(dir, "SKILL.md"), text);
    }
    const sent: { role: string; content?: unknown }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        sent.push((JSON.parse(body) as { messages: (typeof sent)[number][] }).messages.at(-1)!);
        const call = o.calls?.(sent.length, home.HOME);
        const message = call ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: call ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, ...home };
    return { ...(await tachiLater("--lead", "openai:lead", "-p", o.prompt, env)), sent, proj, home: home.HOME };
  }
  const skillText = (name: string, front: string, body: string) =>
    `---\nname: ${name}\ndescription: does ${name}\n${front}---\n${body}`;

  it("with -p, sends a typed skill's line, then the skill's text", { timeout: 60_000 }, async () => {
    const skills = { alpha: skillText("alpha", "", "Look at $ARGUMENTS.\n") };
    const r = await typedRun({ prompt: "/alpha the plan", skills });
    expect([r.code, r.stdout, r.stderr]).toEqual([0, "done\n", ""]);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.role).toBe("user");
    // With the sandbox off, the skill's text begins with its folder on the host (step 19b).
    const folder = path.join(realpathSync.native(r.home), ".tachikoma", "skills", "alpha");
    const begins = `/alpha the plan\nBase directory for this skill: ${folder}\n\nLook at the plan.\n`;
    expect(afterStart(r.sent[0]!.content).slice(0, begins.length)).toBe(begins);
  });

  it("with -p, refuses /new-skill with its line and exit code 1, sending nothing", { timeout: 60_000 }, async () => {
    const r = await typedRun({ prompt: "/new-skill a skill for deploys" });
    expect(r).toMatchObject({
      code: 1,
      stdout: "",
      stderr: "/new-skill does not run with -p: there is no one to ask before a skill is saved.\n",
    });
    expect(r.sent).toEqual([]);
  });

  it("with -p, fails a typed skill a UserPromptExpansion hook blocks with its line, sending nothing",
    { timeout: 60_000 }, async () => {
      const block = JSON.stringify({ decision: "block", reason: "not today" });
      const hooks = (top: string) => {
        const script = path.join(top, "block.cjs");
        writeFileSync(script, `process.stdout.write(${JSON.stringify(block)});`);
        return { UserPromptExpansion: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
      };
      const skills = { alpha: skillText("alpha", "", "alpha $ARGUMENTS\n") };
      const r = await typedRun({ prompt: "/alpha now", skills, hooks });
      const line = "note: A UserPromptExpansion hook blocked /alpha: not today\n";
      expect(r).toMatchObject({ code: 1, stdout: "", stderr: line });
      expect(r.sent).toEqual([]);
    });

  // The plan's case 4: the skill's command needs approval in ask mode, so -p's own ask declines it, and the run's exit
  // status is the one headlessExit gives a declined run.
  it("with -p, declines a typed skill's command that needs approval: nothing runs or is sent, exit code 1",
    { timeout: 60_000 }, async () => {
      const skills = { marking: skillText("marking", "", "!`echo made > marker.txt`\n") };
      const r = await typedRun({ prompt: "/marking", skills });
      expect([r.code, r.stdout]).toEqual([1, ""]);
      expect(r.stderr).toContain("declined, nobody to ask in -p mode");
      expect(r.stderr).toContain('Shell command permission check failed for pattern "echo made > marker.txt"\n');
      expect(existsSync(path.join(r.proj, "marker.txt"))).toBe(false);
      expect(r.sent).toEqual([]);
    });

  // Release 12c plan, step 2's second review (answers.md item 18): a skill whose model is one of the workers' names
  // stays on the lead, W114 with nothing before it the reason in the existing "not set up" line.
  it("with -p, keeps a typed skill whose model is one of the workers on the lead, W114 the reason", { timeout: 60_000 },
    async () => {
      const skills = { alpha: skillText("alpha", "model: claude-code\n", "alpha $ARGUMENTS\n") };
      const r = await typedRun({ prompt: "/alpha now", skills });
      expect([r.code, r.stdout, r.sent.length]).toEqual([0, "done\n", 1]);
      expect(r.stderr.split("\n")).toContain(
        "note: /alpha stays on the lead: claude-code is not set up (claude-code is a Claude Code worker, which only the " +
          'lead can hand tasks to; list it in --workers (or "workers" in settings.json)).',
      );
    });

  // Step 12's review: with -p the skills skipped at load are said on the error output, grey as the launch's other
  // lines, and a skill's lines as notes; here a skill naming another provider's model stays on the lead, with its line.
  it("with -p, says the skills skipped at load and a typed skill's lines on its error output", { timeout: 60_000 },
    async () => {
      const skills = { broken: "", alpha: skillText("alpha", "model: ollama:none\n", "alpha $ARGUMENTS\n") };
      const r = await typedRun({ prompt: "/alpha now", skills });
      expect([r.code, r.stdout, r.sent.length]).toEqual([0, "done\n", 1]);
      const lines = r.stderr.split("\n");
      const broken = (l: string) => l.startsWith("Skipped the skill in ") && l.endsWith("broken: it has no SKILL.md.");
      expect(lines.filter(broken)).toHaveLength(1);
      expect(lines).toContain(
        "note: /alpha stays on the lead: with -p there is no one to ask before this conversation is sent to " +
          "ollama:none.",
      );
    });

  // Release 13a piece 2c-16 (W-2): the skills read again in a -p run, as the model was refused a skill's file.
  it("with -p, says a skill skipped as the skills are read again once, as those at load", { timeout: 60_000 }, async () => {
    const skills = { broken: "", alpha: skillText("alpha", "", "See ref.md.\n") };
    const read = { type: "function", function: { name: "skill", arguments: JSON.stringify({ skill: "alpha", file: "ref.md" }) } };
    const calls = (n: number, home: string) => {
      const alpha = path.join(home, ".tachikoma", "skills", "alpha");
      if (n === 1) {
        renameSync(alpha, path.join(home, "aside"));
        mkdirSync(alpha); // another folder in its place, with no SKILL.md
      }
      return n < 3 ? { id: `c${n}`, ...read } : undefined;
    };
    const r = await typedRun({ prompt: "look", skills, calls });
    expect([r.code, r.stdout, r.sent.length]).toEqual([0, "done\n", 3]);
    expect(r.sent.slice(1).map((m) => m.content)).toEqual(Array(2).fill(
      "Error: ref.md was not read: the folder of the skill alpha is not the one the skill was loaded from."));
    const at = (name: string) => path.join(realpathSync.native(r.home), ".tachikoma", "skills", name);
    expect(r.stderr.split("\n").filter((l) => l.includes("Skipped the skill"))).toEqual(
      ["broken", "alpha"].map((name) => `Skipped the skill in ${at(name)}: it has no SKILL.md.`));
  });
});

// Release 8a plan, Task 6: saved sessions at launch. The model is a stand-in for OpenAI's chat completions served by the
// test on the loopback address, as above, answering "done" to each request (or `status` with an error) and keeping what
// each was sent. Each case has its own project and data folder, two levels inside a fresh temporary folder; its sessions
// are saved by a launch or written by hand as a Transcript writes them.
// Release 12a plan, section 3.16 (answers.md item 21): W58 and W59 word for word, the figures in W59 HEADLESS_LIMIT and
// MOST_TIMEOUT as they are today; and the refusal rule's line, which W58 follows in the lead's prompt.
const W58 =
  "This run is unattended: nobody will read or answer a question before it ends, so make reasonable choices " +
  "yourself and say in your reply what you chose.";
const W59 =
  'In this run a command in the background is stopped 600000 milliseconds after it went there, or, if it was ' +
  'started with "background": true and a "timeout", after that timeout (up to 7200000).';
const REFUSAL_RULE =
  "Use tools without asking first. Tachikoma decides whether a risky action may run, asking the user when it can, " +
  "and the tool result says when one was not allowed; then do not reach the same result another way.";

describe("tachi's saved sessions", { timeout: 15_000 }, () => {
  type Sent = { messages: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] };
  async function standIn(status = 200) {
    const sent: Sent[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        sent.push(JSON.parse(body));
        const json = (code: number, o: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
        if (status !== 200) return json(status, { error: { message: "the stand-in refused", type: "invalid_request_error" } });
        const message = { role: "assistant", content: "done" };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        json(200, { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [{ index: 0, finish_reason: "stop", message }], usage });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, sent };
  }
  // A project and data folder of the case's own, and its sessions folder, as the launch finds it.
  function place() {
    const top = realpathSync.native(tempDir("tachi-cli-saved-"));
    const proj = path.join(top, "proj");
    const data = path.join(top, "data", "tachikoma");
    mkdirSync(proj);
    return { proj, data, dir: sessionsDir(proj, data) };
  }
  const at = "2026-11-06T00:00:00.000Z";
  // Saved under today's date and the launch's setup, so a resume finds no note due (system prompt plan, Task 6).
  const start = (id: string, lead = "openai:lead") => ({
    t: "start", at, v: 1, id, project: "p", lead, version: "0.8.0", print: false, system: "Saved prompt.",
    tools: [], date: localDate(), setup: { sandbox: "off", git: "none" },
  });
  const message = (role: "user" | "assistant", text: string) => ({ t: "message", at, message: { role, parts: [{ type: "text", text }] } });
  const write = (dir: string, id: string, lines: object[], tail = "") => {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join("") + tail);
    return file;
  };
  const texts = (s: Sent) => JSON.stringify(s.messages);
  // A launch's place and model, with TACHI_LEAD as its lead.
  const where = (proj: string, data: string, url: string) => ({
    cwd: proj,
    TACHI_DATA_DIR: data,
    TACHI_LEAD: "openai:lead",
    OPENAI_API_KEY: "x",
    OPENAI_BASE_URL: url,
  });
  // The help's lines for the new options (Task 6's draft, for the user's approval).
  const HELP_SESSIONS = [
    "  -c, --continue    reopen the newest session saved in this folder (with -p, the newest -p run)",
    "  -r, --resume [<id or name>]  reopen a saved session by its id or name, or pick one from a list",
    "  -n, --name <name>  name this session, to reopen it with --resume <name>",
    "  --fork-session    with -c or -r, open a copy of the session and leave the saved one as it was",
    "",
  ].join("\n");

  // Background commands plan, Task 5: the lead's shell tool, made in cli.tsx, names the host's shell, and keeps its place
  // after edit_file. The box's says bash (copy mode's -p run, below).
  it("with -p, gives the lead the shell tool, shell_output and stop_task after edit_file, naming the host's shell", async () => {
    const { proj, data } = place();
    const { url, sent } = await standIn();
    const r = await tachiLater("-p", "hi", where(proj, data, url));
    expect(r.code).toBe(0);
    const tools = (sent[0] as unknown as { tools: { function: { name: string; description: string } }[] }).tools.map((t) => t.function);
    expect(tools.map((t) => t.name).slice(0, 6)).toEqual(["read_file", "write_file", "edit_file", "shell", "shell_output", "stop_task"]);
    expect(tools[3]!.description).toMatch(new RegExp(`^Run a command with ${shellFor().name} in the project root and return its output\\. `));
  });

  // System prompt plan, Task 2: the launch's prompt has today's date and the git line found in the project.
  it("with -p, tells the lead today's date and that the project is a git repository", async () => {
    const { proj, data } = place();
    mkdirSync(path.join(proj, ".git"));
    writeFileSync(path.join(proj, ".git", "HEAD"), "ref: refs/heads/main\n");
    const { url, sent } = await standIn();
    const before = localDate();
    const r = await tachiLater("-p", "hi", where(proj, data, url));
    const days = [before, localDate()]; // a run across midnight takes either
    expect(r.code).toBe(0);
    const system = String(sent[0]!.messages[0]!.content);
    expect(days.some((d) => system.includes(`\nToday's date is ${d}.\n`))).toBe(true);
    expect(system).toContain("\nThe project is a git repository.\n");
    const curl = process.platform === "win32" ? "curl.exe" : "curl";
    expect(system).toContain(`shell commands can fetch web pages, such as with ${curl}.`);
  });

  // Release 8a plan, Task 13 (user, 2026-11-06: "Show the line, send anyway"): a summary for the /autocompact size that
  // fails, the request then sent as it is and answered, fails no -p run. The first reply reports a million prompt tokens,
  // so the next request is over the settings file's size; the summary request is refused; the window is not known.
  it("with -p, says a failed shortening for the /autocompact size, sends the request as it is, and still succeeds", async () => {
    const { proj, data } = place();
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    const sent: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const { messages } = JSON.parse(body) as Sent;
        const json = (code: number, o: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
        const summary = JSON.stringify(messages.at(-1)).includes("Summarise this conversation");
        const first = !messages.some((m) => m.role === "tool");
        sent.push(summary ? "summary" : first ? "first" : "after the call");
        if (summary) return json(400, { error: { message: "the stand-in refused", type: "invalid_request_error" } });
        const call = { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) } };
        const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const usage = { prompt_tokens: first ? 1_000_000 : 1, completion_tokens: 1, total_tokens: 2 };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        json(200, { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const r = await tachiLater("-p", "read the notes", { ...where(proj, data, url), ...homeWith('{"autoCompactWindow": 1000}') });
    expect(sent).toEqual(["first", "summary", "after the call"]);
    expect(r).toMatchObject({ code: 0, stdout: "done\n", stderr: "The conversation could not be shortened (400 the stand-in refused); it is unchanged.\n" });
  });

  it("saves a -p run, named with -n, and -p -c carries it on with both prompts' history", { timeout: 30_000 }, async () => {
    const { url, sent } = await standIn();
    const { proj, data, dir } = place();
    const env = { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url };
    const before = localDate();
    const first = await tachiLater("--lead", "openai:lead", "-p", "hi", "-n", "first run", env);
    const days = [before, localDate()]; // a run across midnight takes either
    expect(first).toMatchObject({ code: 0, stdout: "done\n", stderr: "" });
    const [file] = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
    const version = JSON.parse(readFileSync("package.json", "utf8")).version;
    const lines = readFileSync(path.join(dir, file!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.slice(0, 2)).toMatchObject([
      {
        t: "start", lead: "openai:lead", version, print: true, project: proj,
        setup: expect.objectContaining({ sandbox: "off" }),
      },
      { t: "name", name: "first run" },
    ]);
    expect(days).toContain(lines[0].date);
    const again = await tachiLater("--lead", "openai:lead", "-p", "again", "-c", env);
    expect(again).toMatchObject({ code: 0, stdout: "done\n", stderr: "Resumed: first run.\n" });
    // The first run's message holds the using-superpowers text; the resumed run's has none (release 10 plan, step 20).
    const history = sent[1]!.messages.slice(1);
    expect(afterStart(history[0]!.content)).toBe("hi");
    expect(history).toEqual([
      { role: "user", content: history[0]!.content },
      { role: "assistant", content: "done" },
      { role: "user", content: "again" },
    ]);
    expect(readdirSync(dir).filter((n) => n.endsWith(".jsonl"))).toEqual([file]);
  });

  // Release 10 plan, step 20's review (the user's addition): -p says the approved line when a shortening leaves the
  // using-superpowers text out, on its error output and as a --json note. A fresh -p run's first message holds the
  // text, so a shortening in its turn keeps it already; a -p -r run's does not. Only an Anthropic lead knows its window
  // at a stand-in's address (providers/openai.ts gives none there), so the stand-in speaks Anthropic's API: the window
  // (50,000), token counts (100,000 for a request holding the saved history or the text, 10 otherwise, so the resumed
  // request is shortened and the shortened one fits without the text) and streamed replies. Test-only numbers.
  it.each([false, true])("with -p -r, says a shortening left the superpowers text out (json: %s)", async (json) => {
    const LINE =
      "The using-superpowers skill's text was left out: with it, the shortened conversation would not fit the " +
      "model's window.";
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const model = "claude-stand-in";
    const streamed = (text: string) => [
      event("message_start", {
        message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null, usage },
      }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
      event("message_stop", {}),
    ].join("");
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const json = (o: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
        const at = req.url ?? "";
        if (at.startsWith("/v1/models/")) return json({ type: "model", id: model, max_input_tokens: 50_000 });
        if (at.startsWith("/v1/messages/count_tokens")) {
          return json({ input_tokens: /HISTORY-MARK|You have superpowers/.test(body) ? 100_000 : 10 });
        }
        const text = body.includes("Summarise this conversation") ? "The user sent a long history." : "done";
        res.writeHead(200, { "content-type": "text/event-stream" }).end(streamed(text));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { proj, data, dir } = place();
    const lead = `anthropic:${model}`;
    write(dir, "long", [start("long", lead), message("user", "HISTORY-MARK"), message("assistant", "one")]);
    const env = { cwd: proj, TACHI_DATA_DIR: data, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: url };
    const r = await tachiLater("--lead", lead, "-p", "next", "-r", "long", ...(json ? ["--json"] : []), env);
    expect(r.code).toBe(0);
    if (json) expect(r.stdout.split("\n")).toContain(JSON.stringify({ event: "note", data: LINE }));
    else expect([r.stderr, r.stdout]).toEqual([`Resumed: HISTORY-MARK.\nnote: ${LINE}\n`, "done\n"]);
  });

  // These stop before any session is written, so none makes a folder private.
  it("says when there is nothing to continue or resume, or no such session, and that -r alone needs a terminal", () => {
    const { proj, data } = place();
    const env = { cwd: proj, TACHI_DATA_DIR: data };
    for (const [args, line] of [
      [["-p", "hi", "-c"], "No saved session to continue in this folder."],
      [["-r", "nope", "-p", "hi"], "No session named or numbered nope in this folder; tachi --resume lists them."],
      [["-r"], "tachi --resume needs a terminal to list sessions; give it a session's id or name."],
      [["-p", "hi", "-r"], "tachi --resume needs a terminal to list sessions; give it a session's id or name."],
    ] as const) {
      const r = tachi("--lead", "ollama:none", ...args, env);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(`${line}\n`);
    }
  });

  // Cleanup plan, step 14a: the list is drawn by screen code loaded only when it is (cli.tsx, screens). With a terminal,
  // the stand-in one (windowLater), -r alone draws it; Ctrl-C closes it, and nothing is opened. 60 s and a 15 s wait, as
  // the window's cases in "tachi's MCP servers" have.
  it("draws the list -r picks from, and quits when it is closed", { timeout: 60_000 }, async () => {
    const { proj, data, dir } = place();
    write(dir, "a1", [start("a1"), message("user", "first"), message("assistant", "one"), { t: "name", at, name: "the fix" }]);
    const w = windowLater("--lead", "ollama:none", "-r", { cwd: proj, TACHI_DATA_DIR: data });
    await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain("Saved sessions in this folder, newest first:"), { timeout: 15_000 });
    expect(stripVTControlCharacters(w.stdout())).toContain("the fix");
    w.write("\u0003");
    // Nothing opened: a session opened would draw the window's start-up box, and the window would stay open. It is looked
    // for once the run has closed, or after the same 15 s wait if it has not.
    const wait = new AbortController();
    const ended = await Promise.race([w.closed(), sleep(15_000, undefined, { signal: wait.signal }).then(() => "still running", () => "")]);
    wait.abort();
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    expect(stripVTControlCharacters(w.stdout())).not.toContain(`Tachikoma ${version}`);
    expect(ended).toBe(0);
    expect(stripVTControlCharacters(w.stderr())).toBe(""); // Ink shows the cursor again there
  });

  // A -p run's session saved after release 12a, its prompt holding W58, so this -p launch keeps it (release 12a plan,
  // step 26; A20).
  it("opens a session by its name, sending its history", async () => {
    const { url, sent } = await standIn();
    const { proj, data, dir } = place();
    const printed = { ...start("a1"), print: true, system: `Saved prompt.\n${W58}` };
    write(dir, "a1", [printed, message("user", "first"), message("assistant", "one"),
      { t: "name", at, name: "the fix" }]);
    write(dir, "b2", [start("b2"), message("user", "second"), message("assistant", "two")]);
    const r = await tachiLater("-p", "next", "-r", "the fix", where(proj, data, url));
    expect(r).toMatchObject({ code: 0, stderr: "Resumed: the fix.\n" });
    expect(sent[0]!.messages).toEqual([
      { role: "system", content: `Saved prompt.\n${W58}` },
      { role: "user", content: "first" },
      { role: "assistant", content: "one" },
      { role: "user", content: "next" },
    ]);
  });

  // The lock is held by this test's own process, which is running, so to the launch it is another window's.
  it("opens a copy of a session another window has open, saying so, and leaves the original as it was", async () => {
    const { url } = await standIn();
    const { proj, data, dir } = place();
    const file = write(dir, "held", [start("held"), message("user", "first"), message("assistant", "one")]);
    const before = readFileSync(file, "utf8");
    const lock = openSession(dir, "held");
    onTestFinished(() => lock?.release());
    const r = await tachiLater("-p", "next", "-r", "held", where(proj, data, url));
    expect(r).toMatchObject({ code: 0, stderr: "Opened a copy: that session is open in another window.\nResumed: first.\n" });
    expect(readFileSync(file, "utf8")).toBe(before);
    const copies = readdirSync(dir).filter((n) => n.endsWith(".jsonl") && n !== "held.jsonl");
    expect(copies).toHaveLength(1);
    expect(readFileSync(path.join(dir, copies[0]!), "utf8")).toContain('"next"');
  });

  it("with --fork-session, opens a copy and leaves the original as it was", async () => {
    const { url } = await standIn();
    const { proj, data, dir } = place();
    const file = write(dir, "orig", [start("orig"), message("user", "first"), message("assistant", "one")]);
    const before = readFileSync(file, "utf8");
    const r = await tachiLater("-p", "next", "-r", "orig", "--fork-session", where(proj, data, url));
    expect(r).toMatchObject({ code: 0, stderr: "Resumed: first.\n" });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(dir).filter((n) => n.endsWith(".jsonl"))).toHaveLength(2);
  });

  // TACHI_LEAD is not --lead, so the saved lead is tried first (release 8a design, "Resuming"). The stand-in refuses the
  // request, so the error log's row shows whose session it was.
  it("falls back to the launch's lead when the saved one is not set up, saying so, and logs under the resumed id", async () => {
    const { url, sent } = await standIn(400);
    const { proj, data, dir } = place();
    write(dir, "gone", [start("gone", "anthropic:claude-opus-5-5"), message("user", "first"), message("assistant", "one")]);
    const r = await tachiLater("-p", "next", "-r", "gone", where(proj, data, url));
    const line = "The session's lead, anthropic:claude-opus-5-5, is not set up (Set ANTHROPIC_API_KEY to use anthropic); openai:lead leads instead.";
    expect(r.stderr).toBe(`Resumed: first.\n${line}\nprovider: 400 the stand-in refused\n`);
    expect(sent).toHaveLength(1);
    const rows = readFileSync(projectFile("errors", proj, data), "utf8").trim().split("\n");
    expect(rows.map((row) => JSON.parse(row).session)).toEqual(["gone"]);
  });

  // Release 12c plan, step 2 (answers.md item 14): a saved lead that is a Claude Code name gives way to the launch's lead
  // as any saved lead that is not set up does, W114 with nothing before it as the reason; the launch goes on.
  it("falls back to the launch's lead when the saved one is one of the workers, with W114 as the reason", async () => {
    const { url, sent } = await standIn(400);
    const { proj, data, dir } = place();
    write(dir, "cc", [start("cc", "claude-code"), message("user", "first"), message("assistant", "one")]);
    const r = await tachiLater("-p", "next", "-r", "cc", where(proj, data, url));
    const w114 =
      'claude-code is a Claude Code worker, which only the lead can hand tasks to; list it in --workers (or "workers" in ' +
      "settings.json)";
    const line = `The session's lead, claude-code, is not set up (${w114}); openai:lead leads instead.`;
    expect(r.stderr).toBe(`Resumed: first.\n${line}\nprovider: 400 the stand-in refused\n`);
    expect(sent).toHaveLength(1);
  });

  // Release 12c plan, step 2's second review (answers.md item 17): with nothing after the colon, the old error.
  it("falls back to the launch's lead when the saved one is claude-code: with no model, with the old error (workers)", async () => {
    const { url } = await standIn(400);
    const { proj, data, dir } = place();
    write(dir, "cc0", [start("cc0", "claude-code:"), message("user", "first"), message("assistant", "one")]);
    const r = await tachiLater("-p", "next", "-r", "cc0", where(proj, data, url));
    const bad = 'Expected <provider>:<model>, e.g. anthropic:claude-opus-5-5 (got "claude-code:")';
    expect(r.stderr).toBe(`Resumed: first.\nThe session's lead, claude-code:, is not set up (${bad}); openai:lead leads instead.\n` +
      "provider: 400 the stand-in refused\n");
  });

  it("resumes a transcript with a torn last line, whose next lines are read whole afterwards", async () => {
    const { url, sent } = await standIn();
    const { proj, data, dir } = place();
    const torn = '{"t":"message","at":"2026-11-06T00:00:00.000Z","mess';
    const file = write(dir, "torn", [start("torn"), message("user", "first"), message("assistant", "one")], torn);
    const r = await tachiLater("-p", "next", "-r", "torn", where(proj, data, url));
    expect(r).toMatchObject({ code: 0, stderr: "Resumed: first.\n1 damaged lines of this session were skipped.\n" });
    expect(sent[0]!.messages.slice(1).map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    const read = readTranscript(file, path.join(dir, "torn", "pictures"));
    if ("problem" in read) throw new Error(read.problem);
    expect(read.damaged).toBe(1);
    expect(read.messages.map((m) => m.parts)).toEqual(["first", "one", "next", "done"].map((text) => [{ type: "text", text }]));
  });

  // Release 9 plan, step 15's review (the user's choice): -p says an interrupted restore and marks it said, so it also
  // removes that restore's leftovers in this place, as the window's launch does, or no later opening would.
  it("says an interrupted restore with -p, marks it said, and removes the leftovers its record holds in this place", async () => {
    const { url } = await standIn();
    const { proj, data, dir } = place();
    const folder = path.join(dir, "cut", "restores", "r1");
    const made = path.join(proj, "d");
    mkdirSync(made);
    const staged = path.join(made, "a.txt.tachikoma-restore.1.0123abcd.tmp");
    writeFileSync(staged, "new");
    writeFileSync(path.join(made, "..", "b.txt.tachikoma-restore.1.0123abcd.tmp"), "not ours"); // no record holds it
    const id = (p: string) => {
      const st = statSync(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    };
    mkdirSync(folder, { recursive: true });
    const flight = path.join(folder, "in-flight.jsonl");
    writeFileSync(flight, `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [{ folder: made, id: id(made) }] })}\n`);
    const restoring = { t: "restoring", at, id: "r1", n: 1, files: [path.join(proj, "a.txt")], folder };
    const file = write(dir, "cut", [start("cut"), message("user", "first"), message("assistant", "one"), restoring]);
    const r = await tachiLater("-p", "next", "-r", "cut", where(proj, data, url));
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`A restore to before prompt 1 was interrupted. These files may be partly put back: ${path.join(proj, "a.txt")}.`);
    expect([existsSync(made), readdirSync(proj)]).toEqual([false, ["b.txt.tachikoma-restore.1.0123abcd.tmp"]]);
    expect(readFileSync(flight, "utf8").trim().split("\n").map((l) => JSON.parse(l).t)).toEqual(["start", "end"]);
    expect(readFileSync(file, "utf8")).toContain('"t":"restore-reported"');
  });

  // Release 12b plan, step 20: with the sandbox off, a resumed session's writer copies kept before this launch are places
  // the lead may read and never write, as one kept during the launch is (writers.test.ts). The stand-in answers with a
  // read_file of the kept copy's work/ file, then a write_file to it, then "done". The data folder is inside the project
  // here, as -p refuses any read outside it, a kept copy's too, before a place is looked at.
  // The data folder outside the project, so the read is one -p would refuse outside the project (step 20's review, F1).
  // PATH is an empty folder of the test's own: the launch, finding an ended session's copy, asks Docker for leftover boxes.
  it("with -p and -r, lets the lead read a writer copy the resumed session kept earlier, and never write it", async () => {
    const { proj, data } = place();
    const empty = path.join(path.dirname(proj), "empty");
    mkdirSync(empty);
    write(sessionsDir(proj, data), "kept", [start("kept"), message("user", "first"), message("assistant", "one")]);
    const copy = path.join(data, "writers", "kept", "t1");
    mkdirSync(path.join(copy, "work"), { recursive: true });
    writeFileSync(path.join(copy, "manifest.json"), "{}");
    writeFileSync(path.join(copy, "record.json"), JSON.stringify({ id: "t1", description: "edit", pid: 1, to: proj }));
    const file = path.join(copy, "work", "x.txt");
    writeFileSync(file, "from the writer\n");
    const results: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const { messages } = JSON.parse(body) as { messages: { role: string; content?: unknown }[] };
        const done = messages.filter((m) => m.role === "tool");
        results.splice(0, results.length, ...done.map((m) => String(m.content)));
        const call = (name: string, args: object) => ({ id: `c${done.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
        const message =
          done.length === 0
            ? { role: "assistant", content: null, tool_calls: [call("read_file", { path: file })] }
            : done.length === 1
              ? { role: "assistant", content: null, tool_calls: [call("write_file", { path: file, content: "x" })] }
              : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: done.length < 2 ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const r = await tachiLater("--mode", "project", "-p", "next", "-r", "kept", { ...where(proj, data, url), PATH: empty, Path: empty });
    expect(r.code).toBe(0);
    expect(results[0]).toContain("from the writer");
    expect(results[1]).toContain("is in a subagent's kept copy, which the file tools read but never write.");
    expect(readFileSync(file, "utf8")).toBe("from the writer\n");
  });

  // Release 12b plan, step 17's review (answers 36 and 38): the launch's clean-up runs inside the project's merge lock,
  // as a Restore under way in another window cannot be told from a crash's leftovers. While another process holds it,
  // here this test's own, the leftovers stay and W78 is said; once it is let go they are removed.
  it("with -p, removes an interrupted restore's leftovers only once another process lets the project's merge lock go", async () => {
    const { url } = await standIn();
    const { proj, data, dir } = place();
    const folder = path.join(dir, "held", "restores", "r1");
    const staged = path.join(proj, "a.txt.tachikoma-restore.1.0123abcd.tmp");
    writeFileSync(staged, "new");
    mkdirSync(folder, { recursive: true });
    const flight = path.join(folder, "in-flight.jsonl");
    writeFileSync(flight, `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [] })}\n`);
    const restoring = { t: "restoring", at, id: "r1", n: 1, files: [path.join(proj, "a.txt")], folder };
    write(dir, "held", [start("held"), message("user", "first"), message("assistant", "one"), restoring]);
    const ends = () => readFileSync(flight, "utf8").trim().split("\n").map((l) => JSON.parse(l).t);
    let letGo!: () => void;
    const holding = inMergeLock(proj, () => new Promise<void>((resolve) => (letGo = resolve)), { data });
    let waited = false;
    const run = tachiLater("-p", "next", "-r", "held", where(proj, data, url), (stderr) => void (waited ||= stderr.includes("is under way")));
    let ended = false;
    void run.then(() => (ended = true));
    for (let i = 0; i < 200 && !waited && !ended; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    expect([waited, existsSync(staged), ends()]).toEqual([true, true, ["start"]]);
    letGo();
    await holding;
    const r = await run;
    expect(r.stderr).toContain(`note: A merge into ${proj} is under way; waiting for it to end...\n`);
    expect([r.code, existsSync(staged), ends()]).toEqual([0, false, ["start", "end"]]);
  });

  // Step 17's review (answer 39): in the window the launch's clean-up says W78 before the window listens for notes, so
  // the line is held until it does, then shown; the leftovers are removed once the lock is let go. 60 s and a 15 s wait,
  // as the window's other cases have.
  it("in the window, shows W78 while another process holds the project's merge lock, then removes the leftovers", { timeout: 60_000 }, async () => {
    const { proj, data, dir } = place();
    const folder = path.join(dir, "heldw", "restores", "r1");
    const staged = path.join(proj, "a.txt.tachikoma-restore.1.0123abcd.tmp");
    writeFileSync(staged, "new");
    mkdirSync(folder, { recursive: true });
    const flight = path.join(folder, "in-flight.jsonl");
    writeFileSync(flight, `${JSON.stringify({ t: "start", key: 1, place: "off", staged, made: [] })}\n`);
    const restoring = { t: "restoring", at, id: "r1", n: 1, files: [path.join(proj, "a.txt")], folder };
    write(dir, "heldw", [start("heldw"), message("user", "first"), message("assistant", "one"), restoring]);
    const ends = () => readFileSync(flight, "utf8").trim().split("\n").map((l) => JSON.parse(l).t);
    let letGo!: () => void;
    const holding = inMergeLock(proj, () => new Promise<void>((resolve) => (letGo = resolve)), { data });
    onTestFinished(() => letGo());
    const w = windowLater("--lead", "ollama:none", "-r", "heldw", { cwd: proj, TACHI_DATA_DIR: data });
    // The line as drawn, whatever the window's width wrapped.
    const shown = () => stripVTControlCharacters(w.stdout()).replace(/\s+/g, "");
    await vi.waitFor(() => expect(shown()).toContain("isunderway;waitingforittoend..."), { timeout: 15_000 });
    expect([existsSync(staged), ends()]).toEqual([true, ["start"]]);
    letGo();
    await holding;
    await vi.waitFor(() => expect(existsSync(staged)).toBe(false), { timeout: 15_000 });
    expect(ends()).toEqual(["start", "end"]);
    expect(await w.exit()).toBe(0);
  });

  it("tells the model of a subagent that had not finished and of a call a crash left without its result", async () => {
    const { url, sent } = await standIn();
    const { proj, data, dir } = place();
    const call = { role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "read_file", input: { path: "notes.txt" } }] };
    const subagent = { t: "subagent", at, id: "t1", description: "look around", file: "t1.jsonl" };
    write(dir, "crashed", [start("crashed"), message("user", "go"), { t: "message", at, message: call }, subagent]);
    const r = await tachiLater("-p", "next", "-r", "crashed", where(proj, data, url));
    expect(r.code).toBe(0);
    const request = texts(sent[0]!);
    expect(request).toContain("Outcome unknown: the session ended while this was running, or before its result was saved.");
    expect(request).toContain("Subagent t1 (look around) had not finished when the session ended; its answer was lost.");
    // Told now, so marked in its file, and not told again (user, 2026-11-06: "Report once").
    expect(readFileSync(path.join(dir, "crashed", "subagents", "t1.jsonl"), "utf8")).toContain('"state":"lost"');
  });

  // Release 8a plan, choice 4 (Task 6 spec review): a resume with another lead records it, so the next one opens with it.
  it("opens with the lead a resume's --lead last gave", { timeout: 30_000 }, async () => {
    const { url, sent } = await standIn();
    const { proj, data, dir } = place();
    write(dir, "s1", [{ ...start("s1"), print: true }, message("user", "first"), message("assistant", "one")]);
    expect((await tachiLater("-p", "next", "-r", "s1", "--lead", "openai:other", where(proj, data, url))).code).toBe(0);
    expect((await tachiLater("-p", "again", "-c", where(proj, data, url))).code).toBe(0);
    expect(sent.map((s) => (s as Sent & { model: string }).model)).toEqual(["other", "other"]);
  });

  // Release 8b plan, Task 8's code review: a blocked prompt leaves the history as it was, so the saved session's last
  // answer is not printed as this run's. The hook is a Node script of the test's own, in exec form.
  it("prints no answer for a prompt a UserPromptSubmit hook blocked in a -c run, though the saved session ends with one", async () => {
    const { url, sent } = await standIn();
    const { proj, data, dir } = place();
    write(dir, "s1", [{ ...start("s1"), print: true }, message("user", "first"), message("assistant", "the earlier answer")]);
    const script = path.join(path.dirname(proj), "hook.cjs");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(JSON.stringify({ decision: "block", reason: "not today" }))});`);
    const hooks = { UserPromptSubmit: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const r = await tachiLater("-p", "again", "-c", { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks })) });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("note: A UserPromptSubmit hook blocked the prompt: not today\n");
    expect(sent).toEqual([]);
  });

  // Release 8b plan, Task 10: SessionStart once the conversation is loaded, by how the launch opened it, its context in the
  // first request; SessionEnd "other" at the run's end. The hook writes its input to a file in the case's folder.
  it("with -p, fires SessionStart startup, resume or fork, its context in the first request, and SessionEnd other at the end", { timeout: 60_000 }, async () => {
    const { url, sent } = await standIn();
    const { proj, data } = place();
    const out = path.join(path.dirname(proj), "inputs.jsonl");
    const script = path.join(path.dirname(proj), "hook.cjs");
    writeFileSync(
      script,
      `const fs = require("fs");
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => {
  fs.appendFileSync(${JSON.stringify(out)}, text + "\\n");
  const input = JSON.parse(text);
  if (input.hook_event_name === "SessionStart")
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "started by " + input.source } }));
});`,
    );
    const hook = { hooks: [{ type: "command", command: process.execPath, args: [script] }] };
    const env = { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks: { SessionStart: [hook], SessionEnd: [hook] } })) };
    for (const args of [["-p", "hi"], ["-p", "again", "-c"], ["-p", "more", "-c", "--fork-session"]]) {
      expect(await tachiLater(...args, env)).toMatchObject({ code: 0, stdout: "done\n" });
    }
    const inputs = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(inputs.map((i) => [i.hook_event_name, i.source ?? i.reason])).toEqual([
      ["SessionStart", "startup"],
      ["SessionEnd", "other"],
      ["SessionStart", "resume"],
      ["SessionEnd", "other"],
      ["SessionStart", "fork"],
      ["SessionEnd", "other"],
    ]);
    expect(inputs.filter((i) => i.hook_event_name === "SessionStart").map((i) => i.model)).toEqual(["openai:lead", "openai:lead", "openai:lead"]);
    // Each run's request holds its own SessionStart's text, before its prompt; a saved one's is sent again on a resume.
    // The new conversation's begins with the using-superpowers text; a resume's and a copy's have none (step 20).
    const lasts = sent.map((s) => s.messages.at(-1)!.content as string);
    expect([afterStart(lasts[0]), ...lasts.slice(1)]).toEqual([
      "SessionStart hook:\nstarted by startup\nhi",
      "SessionStart hook:\nstarted by resume\nagain",
      "SessionStart hook:\nstarted by fork\nmore",
    ]);
  });

  // Task 10's code review: the run's session ends however its turn ended. The UserPromptSubmit hook blocks or stops; the
  // SessionEnd hook writes its input to a file in the case's folder.
  it.each([
    ["a blocked prompt", { decision: "block", reason: "not today" }],
    ["a hook's stop", { continue: false, stopReason: "enough" }],
  ])("with -p, fires SessionEnd other after %s", async (_name, said) => {
    const { url, sent } = await standIn();
    const { proj, data } = place();
    const out = path.join(path.dirname(proj), "inputs.jsonl");
    const prompt = path.join(path.dirname(proj), "prompt.cjs");
    writeFileSync(prompt, `process.stdout.write(${JSON.stringify(JSON.stringify(said))});`);
    const end = path.join(path.dirname(proj), "end.cjs");
    writeFileSync(end, `let t = ""; process.stdin.setEncoding("utf8").on("data", (d) => (t += d)).on("end", () => require("fs").appendFileSync(${JSON.stringify(out)}, t + "\\n"));`);
    const run = (script: string) => [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }];
    const hooks = { UserPromptSubmit: run(prompt), SessionEnd: run(end) };
    const r = await tachiLater("-p", "hi", { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks })) });
    expect(r.code).toBe(1);
    expect(sent).toEqual([]);
    expect(readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l).reason)).toEqual(["other"]);
  });

  // Claude Code's hooks reference, "Common fields": SessionEnd's hooks share 1.5 s (release 8b plan, Task 10).
  it("with -p, kills a SessionEnd hook still running at 1.5 s, says so, and the run ends as it would", async () => {
    const { url } = await standIn();
    const { proj, data } = place();
    const script = path.join(path.dirname(proj), "hook.cjs");
    writeFileSync(script, "process.stdin.resume(); setInterval(() => {}, 1000);");
    const hooks = { SessionEnd: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const r = await tachiLater("-p", "hi", { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks })) });
    expect(r).toEqual({ code: 0, stdout: "done\n", stderr: `hook: SessionEnd hook failed: ${process.execPath} ${script} ran out of time after 1.5 s\n` });
  });

  // The final review (the user's choice, 2026-11-10): an async hook still running once the run's work is done is
  // killed, so the run ends then, not at the hook's 600 s limit, saying nothing of it. The hook writes its process id
  // to a file in the test's folder, then never ends; up to 10 s for Windows to end it, as a tree kill there (taskkill
  // /T) takes 2-4 s.
  it("with -p, kills an async hook still running once the run is done, and ends", async () => {
    const { url } = await standIn();
    const { proj, data } = place();
    const pidFile = path.join(path.dirname(proj), "pid");
    const script = path.join(path.dirname(proj), "hook.cjs");
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const hooks = { SessionStart: [{ hooks: [{ type: "command", command: process.execPath, args: [script], async: true }] }] };
    const r = await tachiLater("-p", "hi", { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks })) });
    expect(r).toEqual({ code: 0, stdout: "done\n", stderr: "" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    onTestFinished(async () => {
      if (alive()) process.kill(pid);
      // The body's own wait: the hook ends before the folder it works in is removed (cleanup plan, step 12, rule 5).
      for (let i = 0; alive() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    });
    for (let i = 0; alive() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive()).toBe(false);
  });

  // A stand-in model answering "done" to each request once `ready()` holds, looking every 20 ms.
  async function answersWhen(ready: () => boolean) {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const answer = () => {
          if (!ready()) return void setTimeout(answer, 20);
          const message = { role: "assistant", content: "done" };
          const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
          const body = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [{ index: 0, finish_reason: "stop", message }], usage };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
        };
        answer();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  // Release 8e plan, step 15 (Codex round 1, point 7; round 2, point 8): the launch's InstructionsLoaded is not waited
  // for, so a hook that never ends cannot keep the run going: it is stopped once the run is done, saying nothing. The hook
  // is an ordinary one, not async; it writes its input and then its process id to files in the test's folder, and never
  // ends. The stand-in model answers only once the id's file is there, so the hook is known to have started before the
  // answer. Up to 10 s for Windows to end it, as above.
  it("with -p, fires InstructionsLoaded at the launch without waiting for its hook, which is stopped once the run is done", async () => {
    const { proj, data } = place();
    writeFileSync(path.join(proj, "CLAUDE.md"), "Be brief.\n");
    const pidFile = path.join(path.dirname(proj), "pid");
    const inputFile = path.join(path.dirname(proj), "input.json");
    const script = path.join(path.dirname(proj), "hook.cjs");
    writeFileSync(
      script,
      `const fs = require("fs");
let text = "";
process.stdin.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => {
  fs.writeFileSync(${JSON.stringify(inputFile)}, text);
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
});
setInterval(() => {}, 1000);`,
    );
    const url = await answersWhen(() => existsSync(pidFile));
    const hooks = { InstructionsLoaded: [{ hooks: [{ type: "command", command: process.execPath, args: [script] }] }] };
    const r = await tachiLater("-p", "hi", { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks })) });
    expect(r).toEqual({ code: 0, stdout: "done\n", stderr: "" });
    const input = JSON.parse(readFileSync(inputFile, "utf8")) as Record<string, unknown>;
    expect(input).toMatchObject({ hook_event_name: "InstructionsLoaded", file_path: path.join(proj, "CLAUDE.md"), memory_type: "Project", load_reason: "session_start" });
    expect("parent_file_path" in input).toBe(false);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    onTestFinished(async () => {
      if (alive()) process.kill(pid);
      // The body's own wait: the hook ends before the folder it works in is removed (cleanup plan, step 12, rule 5).
      for (let i = 0; alive() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    });
    for (let i = 0; alive() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive()).toBe(false);
  });

  // Release 8e plan, step 15 (Q26): a launch into a saved session fires InstructionsLoaded only when the session gets the
  // prompt just built: saved under another setup it does, under the same one it keeps its saved prompt and fires nothing.
  // Both events' hook names a program not on PATH, so each fire says its red line as it is made, with no process started.
  // The launch fires InstructionsLoaded before SessionStart, both through the same steps of Hooks.fire, so an
  // InstructionsLoaded line is always written before SessionStart's (step 15's review: the user's choice, no timed wait).
  // The stand-in model holds its answer until the run's error output, read as it comes, holds SessionStart's line, so
  // neither run can end before then, and whether InstructionsLoaded's line is there is known. The session saved under
  // the same setup is a -p run's saved after release 12a, its prompt holding W58, as a -p launch's does (release 12a
  // plan, step 26; A20).
  it("with -p -r, fires InstructionsLoaded into a session saved under another setup, and not into one saved under the same", { timeout: 30_000 }, async () => {
    const { proj, data, dir } = place();
    writeFileSync(path.join(proj, "CLAUDE.md"), "Be brief.\n");
    const printed = { ...start("same"), print: true, system: `Saved prompt.\n${W58}` };
    write(dir, "same", [printed, message("user", "first"), message("assistant", "one")]);
    write(dir, "boxed", [{ ...start("boxed"), box: true, setup: { sandbox: "live", network: "off", git: "none" } }, message("user", "first"), message("assistant", "one")]);
    const failed = (event: string) => `hook: ${event} hook failed: tachi-no-such-program could not start (not found on PATH)\n`;
    let stderr = "";
    const url = await answersWhen(() => stderr.includes(failed("SessionStart")));
    const missing = [{ hooks: [{ type: "command", command: "tachi-no-such-program", args: [] }] }];
    const env = { ...where(proj, data, url), ...homeWith(JSON.stringify({ hooks: { InstructionsLoaded: missing, SessionStart: missing } })) };
    // The error output kept where the stand-in model reads it, as it comes.
    const run = (id: string) => {
      stderr = "";
      return tachiLater("-p", "next", "-r", id, env, (so: string) => (stderr = so));
    };
    const boxed = await run("boxed");
    expect(boxed).toMatchObject({ code: 0, stdout: "done\n" });
    expect(boxed.stderr.endsWith(`${failed("InstructionsLoaded")}${failed("SessionStart")}`)).toBe(true);
    const same = await run("same");
    expect(same).toEqual({ code: 0, stdout: "done\n", stderr: `Resumed: first.\n${failed("SessionStart")}` });
  });

  // Release 12a plan, step 26's review (answers.md item 48 (2)): a session a window saved, its prompt without W58,
  // continued with -p -r under the same setup, gets the launch's prompt (A20), so InstructionsLoaded fires into it
  // (Q26).
  // The window is launched for real on the stand-in terminal (windowLater, memory off, as the -p run's is too, so the
  // memory line differs on neither side), its prompt typed as the window's case below types one, and its reply waited
  // for on disk. CLAUDE.md is written after it closes, so the window has nothing to ask. The -p run is held as the case
  // above holds it. 60 s and a 15 s wait, as the window's other cases have.
  it("with -p -r, fires InstructionsLoaded into a session a window saved under the same setup", { timeout: 60_000 },
    async () => {
      const { proj, data, dir } = place();
      const { url: windowUrl } = await standIn();
      const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
      const w = windowLater(where(proj, data, windowUrl));
      await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain(`Tachikoma ${version}`),
        { timeout: 15_000 });
      w.write("first");
      await sleep(200);
      w.write("\r");
      const reply = { role: "assistant", parts: [{ type: "text", text: "done" }] };
      await vi.waitFor(() => expect(savedOne(dir).read.messages.at(-1)).toMatchObject(reply), { timeout: 15_000 });
      expect(await w.exit()).toBe(0);
      const { id, read } = savedOne(dir);
      expect([read.print, read.system.includes(W58)]).toEqual([false, false]);
      writeFileSync(path.join(proj, "CLAUDE.md"), "Be brief.\n");
      const failed = (event: string) =>
        `hook: ${event} hook failed: tachi-no-such-program could not start (not found on PATH)\n`;
      let stderr = "";
      const url = await answersWhen(() => stderr.includes(failed("SessionStart")));
      const missing = [{ hooks: [{ type: "command", command: "tachi-no-such-program", args: [] }] }];
      const hooks = homeWith(JSON.stringify({ hooks: { InstructionsLoaded: missing, SessionStart: missing } }));
      const r = await tachiLater("-p", "next", "-r", id, { ...where(proj, data, url), ...hooks },
        (so: string) => (stderr = so));
      expect(r).toEqual({ code: 0, stdout: "done\n",
        stderr: `Resumed: first.\n${failed("InstructionsLoaded")}${failed("SessionStart")}` });
    });

  // Task 6's quality review: a window cannot start without a terminal, so it is refused before a held session is copied.
  // The lock is this test process's own, as above.
  it("refuses -c without a terminal before copying a session another window has open", () => {
    const { proj, data, dir } = place();
    write(dir, "held", [start("held"), message("user", "first"), message("assistant", "one")]);
    const lock = openSession(dir, "held");
    onTestFinished(() => lock?.release());
    const r = tachi("--lead", "ollama:none", "-c", { cwd: proj, TACHI_DATA_DIR: data });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('Interactive mode needs a terminal; use -p "<prompt>" to run one prompt.\n');
    expect(readdirSync(dir).filter((n) => n.endsWith(".jsonl"))).toEqual(["held.jsonl"]);
  });

  // Release 8a design, "When something goes wrong": a session that cannot be read starts nothing. PATH is an empty folder
  // of the test's own, so a launch that went on to the sandbox would stop at its Docker step with Docker not installed;
  // no case here runs Docker.
  it("starts no sandbox for a session it cannot read", () => {
    const { proj, data, dir } = place();
    const empty = path.join(path.dirname(proj), "empty");
    mkdirSync(empty);
    const file = write(dir, "broken", [{ t: "not a start line" }]);
    const r = tachi("--lead", "ollama:none", "--sandbox", "copy", "-p", "hi", "-r", "broken", { cwd: proj, TACHI_DATA_DIR: data, PATH: empty, Path: empty });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`${file} could not be read as a session (its first line is missing or damaged).\n`);
    expect(existsSync(path.join(data, "copies"))).toBe(false);
    expect(readdirSync(dir)).toEqual(["broken.jsonl"]);
  });

  // Moved here from Task 5: the transcript's folder is a file of the test's own, inside its data folder, so the start
  // line cannot be written. The run still answers and ends as it did; the line is said alone.
  it("with -p, says the Saving fails line alone when the transcript cannot be written, and exits 0", async () => {
    const { url } = await standIn();
    const { proj, data, dir } = place();
    mkdirSync(path.dirname(dir), { recursive: true });
    writeFileSync(dir, "not a folder");
    const r = await tachiLater("--lead", "openai:lead", "-p", "hi", { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("done\n");
    const rest = "It cannot be resumed, and a conversation too long for the model will end with an error.";
    expect(r.stderr).toMatch(/^Saving this session stopped: .+\.jsonl could not be written \(.+\)\. /);
    expect(r.stderr.endsWith(`). ${rest}\n`)).toBe(true);
    expect(r.stderr.split("\n")).toHaveLength(2); // one line
    expect(r.stderr).toContain(dir);
  });

  // Release 9 plan, step 12: a stand-in model whose first answer has the lead write "new" into a.txt, which project
  // mode lets it do in the project unasked, and whose next is "done"; `asked`, how many requests it has had.
  async function writesThenDone() {
    let asked = 0;
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        asked++;
        const first = !(JSON.parse(body) as Sent).messages.some((m) => m.role === "tool");
        const call = { id: "c1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt", content: "new" }) } };
        const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked: () => asked };
  }
  // The one session a case's launch saved: its id, and its file as read back.
  const savedOne = (dir: string) => {
    const [file, ...more] = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
    expect(more).toEqual([]);
    const id = path.basename(file!, ".jsonl");
    const read = readTranscript(path.join(dir, file!), sessionPaths(dir, id).pictures);
    if ("problem" in read) throw new Error(read.problem);
    return { id, read };
  };

  // Release 9 plan, step 12 (Q7 (a)): -p takes no file copies: the saved session has no copies folder, and its prompt
  // line no place mark.
  it("with -p, takes no file copies of an edit and marks no place on its prompt's line", async () => {
    const { proj, data, dir } = place();
    writeFileSync(path.join(proj, "a.txt"), "old");
    const { url } = await writesThenDone();
    const r = await tachiLater("--mode", "project", "-p", "write it", where(proj, data, url));
    expect(r).toEqual({ code: 0, stdout: "done\n", stderr: "" });
    expect(readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("new");
    const { id, read } = savedOne(dir);
    expect(existsSync(path.join(dir, id, "checkpoints"))).toBe(false);
    expect(read.accepted).toEqual([{ n: 1, words: "write it", at: 1 }]);
  });

  // Release 12b plan, step 14 (answer 25): the launch gives the lead's session the merge lock of the project's folder,
  // in its data folder, so the lead's write_file waits while another process holds it, here this test's own: the model
  // is not asked again, and a.txt not written, until the lock is let go. W78 is said while it waits, as a note, which -p
  // gives on stderr (step 14's review).
  it("with -p, makes the lead's write_file wait while another process holds the project's merge lock", async () => {
    const { proj, data } = place();
    writeFileSync(path.join(proj, "a.txt"), "old");
    const { url, asked } = await writesThenDone();
    let letGo!: () => void;
    const holding = inMergeLock(proj, () => new Promise<void>((resolve) => (letGo = resolve)), { data });
    const run = tachiLater("--mode", "project", "-p", "write it", where(proj, data, url));
    for (let i = 0; i < 300 && asked() < 1; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 1_000));
    expect([asked(), readFileSync(path.join(proj, "a.txt"), "utf8")]).toEqual([1, "old"]);
    letGo();
    await holding;
    expect(await run).toEqual({ code: 0, stdout: "done\n", stderr: `note: A merge into ${proj} is under way; waiting for it to end...\n` });
    expect([asked(), readFileSync(path.join(proj, "a.txt"), "utf8")]).toEqual([2, "new"]);
  });

  // Release 9 plan, step 12 (rev 3): the window launched for real on the stand-in terminal (windowLater) hands its lead
  // session the store. The prompt is typed as the memory cases type one (words, then Enter as a key of its own); the
  // case waits until the reply is saved, then exits, and looks on disk. With "fileCheckpointingEnabled": false in the
  // settings file the launch takes no copy and marks no place. 60 s and a 15 s wait, as the window's other cases have.
  it.each<[string, string | undefined, boolean]>([
    ["takes a copy of a file the lead edits and marks its place on the prompt's line", undefined, true],
    ['takes no copy and marks no place with "fileCheckpointingEnabled": false', '{"fileCheckpointingEnabled": false}', false],
  ])("in the window, %s", { timeout: 60_000 }, async (_name, settings, taken) => {
    const { proj, data, dir } = place();
    writeFileSync(path.join(proj, "a.txt"), "old");
    const model = await writesThenDone();
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    const w = windowLater("--mode", "project", { ...where(proj, data, model.url), ...(settings && homeWith(settings)) });
    await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain(`Tachikoma ${version}`), { timeout: 15_000 });
    w.write("write it");
    await sleep(200);
    w.write("\r");
    // The reply's line is the last the turn saves.
    await vi.waitFor(() => {
      expect(model.asked()).toBe(2);
      expect(savedOne(dir).read.messages.at(-1)).toMatchObject({ role: "assistant", parts: [{ type: "text", text: "done" }] });
    }, { timeout: 15_000 });
    expect(await w.exit()).toBe(0);
    expect(readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("new");
    const { id, read } = savedOne(dir);
    const folder = path.join(dir, id, "checkpoints");
    const copies = existsSync(folder) ? readdirSync(folder).filter((n) => n !== "list.jsonl") : [];
    expect(copies.map((n) => readFileSync(path.join(folder, n), "utf8"))).toEqual(taken ? ["old"] : []);
    expect(existsSync(folder)).toBe(taken);
    expect(read.accepted).toEqual([{ n: 1, words: "write it", at: 1, ...(taken && { copies: "off" }) }]);
  });

  it("lists -c, -r, -n and --fork-session in the help", () => {
    expect(tachi("--help").stdout).toContain(HELP_SESSIONS);
  });

  // Release 8b plan, Task 12: /hooks among the commands, in the user's words (2026-11-10), after the /tasks part.
  // Release 8c plan, Task 10: /mcp after the /hooks part, in the plan's words.
  // Background commands plan, Task 9: /tasks lists both kinds, in the plan's words.
  // Release 12a plan, step 8: /budget now sits between the /tasks part and /hooks (W35).
  // Release 13a plan, part 2c, piece 8: and /loop between /budget and /hooks (W8).
  it("lists /hooks in the help, after /tasks, and /mcp after it", () => {
    expect(tachi("--help").stdout).toContain(
      "/tasks lists\nsubagents and background commands (/tasks t1 shows one, /tasks stop stops them), /budget shows\n" +
        "the limits and what is used (/budget time 45m, /budget requests 100 and /budget cost 3 set one;\n" +
        `/budget cost off removes it),\n${HELP_LOOP} /hooks lists\n` +
        "the hooks in force, /mcp lists the MCP servers, /memory",
    );
  });

  // Release 12a plan, step 8: W35 in the "In a session" paragraph, after the /tasks part, word for word as approved.
  it("lists /budget in the help, after /tasks", () => {
    const help = tachi("--help").stdout.replace(/\s+/g, " ");
    expect(help).toContain(`/tasks stop stops them), ${HELP_BUDGET} ${HELP_LOOP.replace(/\s+/g, " ")} /hooks lists`);
  });

  // Release 12a plan, step 8: W34, after the --no-memory line, as approved.
  it("lists --max-time, --max-requests, --max-cost and --time-counts in the help, after --no-memory", () => {
    const line = '  --no-memory       run this launch without long-term memory (to keep it off, set "memory": false)';
    expect(tachi("--help").stdout).toContain(`\n${line}\n${HELP_FLAGS}\n`);
  });

  // Release 12a plan, step 8: a bad limit flag ends the launch with exit 1 and its line (W38).
  it("stops the launch on a bad --max-time with exit 1 and its line", () => {
    for (const bad of ["90", "1.5h"]) {
      const r = tachi("--lead", "ollama:none", "--max-time", bad, "-p", "hi");
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "${bad}")`);
    }
  });

  // Release 12a plan, step 13: --max-cost alone with a model that has no price taking part ends the launch with W20
  // naming it and exit 1, before anything is sent: the lead, or an unpriced --worker, --fallback or --judge beside a
  // priced lead (an ollama: one, $0). The openai: address is one nothing listens at.
  it("refuses --max-cost alone when the lead, --worker, --fallback or --judge has no price", () => {
    const env = { OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    for (const args of [
      ["--lead", "openai:none"],
      ["--lead", "ollama:none", "--worker", "openai:none"],
      ["--lead", "ollama:none", "--fallback", "openai:none"],
      ["--lead", "ollama:none", "--judge", "openai:none"],
    ]) {
      const r = tachi(...args, "--max-cost", "1", "-p", "hi", env);
      expect([r.code, r.stdout, r.stderr]).toEqual([1, "", `${noPriceAtLaunch("openai:none")}\n`]);
    }
  });

  // Release 12a plan, step 20's review (answers.md item 45): the launch hands the window its budget controller and the
  // judge, as the window launched for real on the stand-in terminal (windowLater) shows: /budget reads the launch's
  // limits, and with the request limit removed the judge, which has no price, keeps the time limit while the cost limit
  // would stand alone (W22). The lead is an ollama: one, priced at $0; the openai: address is one nothing listens at, and
  // nothing is sent. 60 s and a 15 s wait, as the window's other cases have.
  it("hands the window the launch's budget and judge: /budget shows the limits, and W22 names the judge", { timeout: 60_000 }, async () => {
    const env = { OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    const limits = ["--max-time", "1h", "--max-requests", "3", "--max-cost", "2"];
    const w = windowLater("--lead", "ollama:none", "--judge", "openai:none", ...limits, env);
    const shown = () => stripVTControlCharacters(w.stdout()).replace(/\s+/g, " ");
    const WAIT = { timeout: 15_000 };
    // A line typed, then Enter as a key of its own, 200 ms after, as windowLater's exit() types /exit.
    const typed = async (line: string) => {
      w.write(line);
      await sleep(200);
      w.write("\r");
    };
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    await vi.waitFor(() => expect(shown()).toContain(`Tachikoma ${version}`), WAIT);
    await typed("/budget");
    await vi.waitFor(() => expect(shown()).toContain("Requests: 0 of 3, 3 left"), WAIT);
    await typed("/budget requests off");
    await vi.waitFor(() => expect(shown()).toContain("Request limit removed."), WAIT);
    await typed("/budget time off");
    await vi.waitFor(() => expect(shown()).toContain("The time limit was not removed: openai:none has no price"), WAIT);
    expect(await w.exit()).toBe(0);
  });

  // Release 12a plan, step 20's re-check (answers.md items 47 (1) and 51): the launch hands the window the budget's stop
  // while it is under way, so a close waits for it. The window is launched for real on the stand-in terminal, in copy
  // mode with the stand-in Docker in its "held-kill" form (tests/standin/docker.mjs): a box command `sleep ...` runs until
  // it is stopped, and the stop's kill in the box is held until the case writes its release file. In never mode the
  // lead's stand-in starts `sleep 600` in the background, then answers; the time limit runs out while that command works,
  // and the budget's stop sends the kill. /exit comes while the kill is held, the release HELD ms after: the box is
  // removed (Docker's `rm -f b0x`) only once the kill was let go, and the window closes with exit 0. A pass does not
  // hang on HELD; only catching a close that does not wait does: measured 2026-12-10, such a close removed the box 54 ms
  // after /exit, and with the wait no removal came in 10 s. --max-time 3s leaves the turn room to start the command on a
  // busy machine (a turn the limit stops first starts none, and the wait for the kill fails): measured, the command
  // reached the box 102-114 ms after Enter. 60 s and a 15 s wait, as the window's other cases have.
  it("hands the window the budget's stop under way: a close waits for its kill in the box before removing the box",
    { timeout: 60_000 }, async () => {
      const HELD = 2000;
      const WAIT = { timeout: 15_000 };
      const { proj, data } = place();
      const log = path.join(path.dirname(proj), "docker.log");
      const release = path.join(path.dirname(proj), "release");
      let asked = 0;
      const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          const args = JSON.stringify({ command: "sleep 600", background: true });
          const call = { id: "c1", type: "function", function: { name: "shell", arguments: args } };
          const first = asked++ === 0;
          const message = first ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: "started" };
          const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
          const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
          const reply = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.close();
        server.closeAllConnections();
      });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const env = {
        cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, TACHI_TEST_STANDIN_DOCKER: "held-kill",
        TACHI_TEST_STANDIN_LOG: log, TACHI_TEST_STANDIN_RELEASE: release,
      };
      const flags = ["--lead", "openai:lead", "--sandbox", "copy", "--mode", "never", "--max-time", "3s", "--no-memory"];
      const w = screenLater([...flags, env], ["tests/standin/register.mjs"], true);
      // Each Docker command the launch ran, its arguments joined by spaces.
      const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as string[]).join(" ")) : []);
      // A line typed, then Enter as a key of its own, 200 ms after, as windowLater's exit() types /exit.
      const typed = async (line: string) => {
        w.write(line);
        await sleep(200);
        w.write("\r");
      };
      const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
      await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain(`Tachikoma ${version}`), WAIT);
      await typed("start it");
      await vi.waitFor(() => expect(calls().some((c) => c.startsWith("exec b0x bash -c touch "))).toBe(true), WAIT);
      await typed("/exit");
      await sleep(HELD);
      writeFileSync(release, "");
      expect(await w.closed()).toBe(0);
      const done = calls();
      expect(done).toContain("released");
      expect(done.indexOf("rm -f b0x")).toBeGreaterThan(done.indexOf("released"));
    });

  // Release 12a plan, step 25's review and step 20's re-check (answers.md items 46 (2), 47 (2) and 51): the launch tells
  // the lead's session it is in a window, so a lead on Claude Sonnet 5.5 is told its limits at the turn's start only,
  // never after a tool's result (A19; items 22 and 23). The window is launched for real on the stand-in terminal, its
  // lead a stand-in speaking Anthropic's API as claude-sonnet-5-5, with --max-requests 5: its first reply reads
  // notes.txt, which no mode asks about, and its second answers. The first request's newest message, the typed prompt,
  // ends with the limits part (W55); the second's, the tool's result, has none. 60 s and a 15 s wait, as the window's
  // other cases have.
  it("tells a Sonnet 5.5 lead in the window its limits at the turn's start only, not after a tool's result",
    { timeout: 60_000 }, async () => {
      const WAIT = { timeout: 15_000 };
      const model = "claude-sonnet-5-5";
      const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const streamed = (block: object, delta: object, stop: string) => [
        event("message_start", { message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null, usage } }),
        event("content_block_start", { index: 0, content_block: block }),
        event("content_block_delta", { index: 0, delta }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }),
        event("message_stop", {}),
      ].join("");
      const replies = [
        streamed({ type: "tool_use", id: "c1", name: "read_file", input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify({ path: "notes.txt" }) }, "tool_use"),
        streamed({ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn"),
      ];
      const sent: { messages: unknown[] }[] = [];
      const server = http.createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (d: string) => (body += d));
        req.on("end", () => {
          const json = (o: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
          const at = req.url ?? "";
          if (at.startsWith("/v1/models/")) return json({ type: "model", id: model, max_input_tokens: 50_000 });
          if (at.startsWith("/v1/messages/count_tokens")) return json({ input_tokens: 10 });
          sent.push(JSON.parse(body));
          const next = replies[sent.length - 1];
          if (!next) return res.writeHead(500).end();
          res.writeHead(200, { "content-type": "text/event-stream" }).end(next);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.close();
        server.closeAllConnections();
      });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { proj, data, dir } = place();
      writeFileSync(path.join(proj, "notes.txt"), "notes\n");
      const env = { cwd: proj, TACHI_DATA_DIR: data, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: url };
      const w = windowLater("--lead", `anthropic:${model}`, "--max-requests", "5", env);
      const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
      await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain(`Tachikoma ${version}`), WAIT);
      w.write("read the notes");
      await sleep(200);
      w.write("\r");
      const reply = { role: "assistant", parts: [{ type: "text", text: "done" }] };
      await vi.waitFor(() => expect(savedOne(dir).read.messages.at(-1)).toMatchObject(reply), WAIT);
      expect(await w.exit()).toBe(0);
      const NOTE = "Tachikoma's note, not the user's words.";
      const newest = sent.map((s) => JSON.stringify(s.messages.at(-1)));
      expect(newest).toHaveLength(2);
      expect([newest[0]!.includes("read the notes"), newest[0]!.includes(NOTE)]).toEqual([true, true]);
      expect([newest[1]!.includes('"tool_result"'), newest[1]!.includes(NOTE)]).toEqual([true, false]);
    });

  // The lead in use is the one checked: a resumed session's saved lead, when no --lead is given.
  it("refuses --max-cost alone when a resumed session's saved lead has no price", () => {
    const { proj, data, dir } = place();
    write(dir, "a1", [start("a1"), message("user", "first"), message("assistant", "one")]);
    const env = { cwd: proj, TACHI_DATA_DIR: data, TACHI_LEAD: "ollama:none", OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    const r = tachi("--max-cost", "1", "-p", "hi", "-r", "a1", env);
    expect([r.code, r.stdout, r.stderr]).toEqual([1, "", `${noPriceAtLaunch("openai:lead")}\n`]);
  });

  // A priced Anthropic lead with --max-cost alone goes ahead: a stand-in speaking Anthropic's API (as the -p -r case
  // above has, its window and token counts answered too) streams "done", served by the lead's own model.
  it("with --max-cost alone and a priced Anthropic lead, answers and exits 0", async () => {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const model = "claude-opus-5-5";
    const streamed = [
      event("message_start", { message: { id: "m", type: "message", role: "assistant", model, content: [], stop_reason: null, usage } }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
      event("message_stop", {}),
    ].join("");
    let asked = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const json = (o: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
        const at = req.url ?? "";
        if (at.startsWith("/v1/models/")) return json({ type: "model", id: model, max_input_tokens: 50_000 });
        if (at.startsWith("/v1/messages/count_tokens")) return json({ input_tokens: 10 });
        asked++;
        res.writeHead(200, { "content-type": "text/event-stream" }).end(streamed);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { proj, data } = place();
    const env = { cwd: proj, TACHI_DATA_DIR: data, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: url };
    const r = await tachiLater("--lead", `anthropic:${model}`, "--max-cost", "1", "-p", "hi", env);
    expect([r.code, r.stdout, r.stderr, asked]).toEqual([0, "done\n", "", 1]);
  });

  // An unpriced openai: lead goes ahead when --max-cost comes with --max-requests, through the local OpenAI-format
  // stand-in above.
  it("with --max-cost and --max-requests and an unpriced openai: lead, answers and exits 0", async () => {
    const { url, sent } = await standIn();
    const { proj, data } = place();
    const env = { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url };
    const r = await tachiLater("--lead", "openai:lead", "--max-cost", "1", "--max-requests", "5", "-p", "hi", env);
    expect([r.code, r.stdout, r.stderr, sent.length]).toEqual([0, "done\n", "", 1]);
  });

  // The same with --max-time in place of --max-requests (step 13's review, answers.md item 32).
  it("with --max-cost and --max-time and an unpriced openai: lead, answers and exits 0", async () => {
    const { url, sent } = await standIn();
    const { proj, data } = place();
    const env = { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url };
    const r = await tachiLater("--lead", "openai:lead", "--max-cost", "1", "--max-time", "1h", "-p", "hi", env);
    expect([r.code, r.stdout, r.stderr, sent.length]).toEqual([0, "done\n", "", 1]);
  });

  // Release 12a plan, step 18: the launch gives its controller to the lead's session and to the hooks. A stand-in
  // speaking Anthropic's API, as the case above, whose replies were served by a model Anthropic's own fallback picked
  // that has no price (A3), so each is a charge not reported, and a run whose only limit is dollars is on the unknown
  // path after the first. A reply marked `priced` is served by the model asked for, at its list price. Each reply is
  // streamed in turn; `asked` counts the requests. A `status` answers with that error status and body instead, and
  // `hold` answers nothing (step 19). `sent` keeps each request's body as it came (step 26).
  type Streamed = ({ text: string } | { tool: string; input: object }) & { priced?: true };
  async function unreported(...replies: (Streamed | { status: number; body: object } | { hold: true })[]) {
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const streamed = (r: Streamed) => [
      event("message_start", {
        message: {
          id: "m", type: "message", role: "assistant", model: r.priced ? model : "claude-unlisted", content: [], stop_reason: null,
          usage: r.priced ? usage : { ...usage, iterations: [{ type: "fallback_message" }] },
        },
      }),
      ...("text" in r
        ? [
            event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
            event("content_block_delta", { index: 0, delta: { type: "text_delta", text: r.text } }),
          ]
        : [
            event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "c1", name: r.tool, input: {} } }),
            event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(r.input) } }),
          ]),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: "text" in r ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }),
      event("message_stop", {}),
    ].join("");
    const model = "claude-opus-5-5";
    let asked = 0;
    const sent: { system: string; tools: { name: string; description: string }[] }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const json = (o: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(o));
        const at = req.url ?? "";
        if (at.startsWith("/v1/models/")) return json({ type: "model", id: model, max_input_tokens: 50_000 });
        if (at.startsWith("/v1/messages/count_tokens")) return json({ input_tokens: 10 });
        sent.push(JSON.parse(body));
        const next = replies[asked++];
        if (!next) return res.writeHead(500).end();
        if ("hold" in next) return;
        if ("status" in next) return void res.writeHead(next.status, { "content-type": "application/json" }).end(JSON.stringify(next.body));
        res.writeHead(200, { "content-type": "text/event-stream" }).end(streamed(next));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { proj, data, dir } = place();
    const env = { cwd: proj, TACHI_DATA_DIR: data, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: url };
    return { proj, dir, asked: () => asked, sent, env, lead: `anthropic:${model}` };
  }

  // Release 12a plan, step 26: a -p run's lead is told the run is unattended, W58 straight after the refusal rule's
  // line in its system prompt, and when its background commands stop, W59 at the end of the shell tool's description.
  it("with -p, tells the lead the run is unattended and when its background commands stop (W58, W59)", async () => {
    const s = await unreported({ text: "done", priced: true });
    const r = await tachiLater("--lead", s.lead, "-p", "hi", s.env);
    expect([r.code, r.stdout, s.sent.length]).toEqual([0, "done\n", 1]);
    const { system, tools } = s.sent[0]!;
    expect(system).toContain(`\n${REFUSAL_RULE}\n${W58}\n`);
    expect(system.split(W58)).toHaveLength(2);
    const shell = tools.find((t) => t.name === "shell")!;
    expect(shell.description).toMatch(new RegExp(`^Run a command with ${shellFor().name} in the project root `));
    expect(shell.description.endsWith(`. ${W59}`)).toBe(true);
  });

  it("gives the lead's session the controller: with --max-cost alone, a tool call after an unreported charge is not run", async () => {
    const s = await unreported({ tool: "write_file", input: { path: "made.txt", content: "x" } }, { text: "done" });
    await tachiLater("--lead", s.lead, "--mode", "project", "--max-cost", "1", "-p", "hi", s.env);
    expect([existsSync(path.join(s.proj, "made.txt")), s.asked()]).toEqual([false, 1]);
  });

  it("gives the hooks the controller: with --max-cost alone, a Stop hook after an unreported charge is not run", async () => {
    const s = await unreported({ text: "done" });
    const ran = path.join(path.dirname(s.proj), "stop.ran");
    const hooks = { Stop: [{ hooks: [{ type: "command", command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(ran)}, "ran")`] }] }] };
    const r = await tachiLater("--lead", s.lead, "--max-cost", "1", "-p", "hi", { ...s.env, ...homeWith(JSON.stringify({ hooks })) });
    expect([r.stdout, existsSync(ran), s.asked()]).toEqual(["done\n", false, 1]);
  });

  // Step 18's review: Tasks have the controller and the launch registers its stopper. In auto, the judge (the lead's model)
  // allows the command; after the lead's answer -p waits for the background command, a Node program that starts a Node
  // child that only sleeps, both writing their process ids. Only that command works then, so the time counts only if
  // Tasks report it, and only the stopper ends it: both processes gone, and its ending recorded in the saved session,
  // which -p's own close of a command never writes (choice 29). 1s is the smallest --max-time (parseTime); each wait is
  // the 500 by 20 ms of the async-hook test above.
  it("gives Tasks the controller and registers the stopper: when --max-time runs out, a background command's process " +
    "tree is killed and its ending recorded", async () => {
    const allow = { text: '{"allow": true}', priced: true } as const;
    const s = await unreported({ tool: "shell", input: { command: "node parent.js", background: true }, priced: true }, allow, { text: "started", priced: true });
    writeFileSync(path.join(s.proj, "parent.js"), [
      `const child = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });`,
      `require("fs").writeFileSync("pids", process.pid + " " + child.pid);`,
      `setTimeout(() => {}, 60000);`,
    ].join("\n"));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const pause = () => new Promise((r) => setTimeout(r, 20));
    const running = tachiLater("--lead", s.lead, "--mode", "auto", "--max-time", "1s", "-p", "hi", s.env);
    const pidFile = path.join(s.proj, "pids");
    for (let i = 0; !existsSync(pidFile) || readFileSync(pidFile, "utf8").split(" ").length < 2; i++) {
      if (i === 500) throw new Error("the command never started its child");
      await pause();
    }
    const pids = readFileSync(pidFile, "utf8").split(" ").map(Number);
    onTestFinished(async () => {
      for (const pid of pids) if (alive(pid)) process.kill(pid);
      for (let i = 0; pids.some(alive) && i < 500; i++) await pause();
    });
    await running;
    for (let i = 0; pids.some(alive) && i < 500; i++) await pause();
    expect(pids.map(alive)).toEqual([false, false]);
    const [file] = readdirSync(s.dir).filter((n) => n.endsWith(".jsonl"));
    const lines = readFileSync(path.join(s.dir, file!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.filter((l) => l.t === "command-ended")).toEqual([expect.objectContaining({ id: "t1", state: "stopped" })]);
  });

  // Step 18's review: the skill tool's commands have the controller. In auto, the judge (the lead's model) decides the
  // skill's command, and its answer is a charge not reported, so with --max-cost alone the command may not start.
  it("gives a skill's commands the controller: with --max-cost alone, a command after an unreported charge does not start", async () => {
    const s = await unreported({ tool: "skill", input: { skill: "look", args: "here" }, priced: true }, { text: '{"allow": true}' });
    writeFileSync(path.join(s.proj, "mark.js"), `require("fs").writeFileSync("marked", "")`);
    const home = homeWith("{}");
    const skills = path.join(home.HOME, ".tachikoma", "skills", "look");
    mkdirSync(skills, { recursive: true });
    writeFileSync(path.join(skills, "SKILL.md"), "---\nname: look\ndescription: Looks\n---\nLook $ARGUMENTS: !`node mark.js`\n");
    await tachiLater("--lead", s.lead, "--mode", "auto", "--max-cost", "1", "-p", "hi", { ...s.env, ...home });
    expect([existsSync(path.join(s.proj, "marked")), s.asked()]).toEqual([false, 2]);
  });

  // Release 12a plan, step 21's review (answers.md item 49): the launch hands the skill tool's `models` the
  // dollar-limit check, as the window launched for real on the stand-in terminal (windowLater) shows. With --max-cost
  // alone and a priced lead (the stand-in above), a typed skill whose `model` line names a model with no price stays on
  // the lead with W25; the check comes before that model is made, and the turn's one request reaches the lead's
  // stand-in. The openai: address is one nothing listens at, so nothing is sent anywhere else. 60 s and a 15 s wait, as
  // the window's other cases have.
  it("hands a typed skill's model the launch's dollar-limit check: with --max-cost alone, W25 and the turn on the " +
    "lead", { timeout: 60_000 }, async () => {
    const s = await unreported({ text: "looked", priced: true });
    const home = homeWith("{}");
    const skills = path.join(home.HOME, ".tachikoma", "skills", "look");
    mkdirSync(skills, { recursive: true });
    const text = "---\nname: look\ndescription: Looks\nmodel: openai:gpt-5.5\n---\nLook $ARGUMENTS\n";
    writeFileSync(path.join(skills, "SKILL.md"), text);
    const env = { ...s.env, ...home, OPENAI_API_KEY: "x", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    const w = windowLater("--lead", s.lead, "--max-cost", "1", env);
    // Run together, as the window wraps a long line.
    const said = () => stripVTControlCharacters(w.stdout()).replace(/\s+/g, "");
    const WAIT = { timeout: 15_000 };
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    await vi.waitFor(() => expect(said()).toContain(`Tachikoma${version}`), WAIT);
    // The line typed, then Enter as a key of its own, 200 ms after, as windowLater's exit() types /exit.
    w.write("/look here");
    await sleep(200);
    w.write("\r");
    const W25 = "/look stays on the lead: openai:gpt-5.5 has no price, so the cost limit needs a time or request " +
      "limit as well.";
    await vi.waitFor(() => expect(said()).toContain(W25.replace(/\s+/g, "")), WAIT);
    await vi.waitFor(() => expect(said()).toContain("looked"), WAIT);
    expect(s.asked()).toBe(1);
    expect(await w.exit()).toBe(0);
  });

  // Release 12a plan, step 19: -p and the limits. The limit's line (W5 to W8) on stderr once, the totals (W9) at the
  // run's end, exit code 3 when a limit stopped the run before it finished (A7), the `limit` event with --json (3.10).
  const totals = (...lines: string[]) => `${lines.join("\n")}\n`;
  // A reply that calls a tool, so the turn needs a second request.
  const reads = { tool: "read_file", input: { path: "notes.txt" }, priced: true } as const;
  const REQUESTS_OUT = totals(
    "The request limit ran out: 1 of 1 requests.",
    "Time: <1m, no limit (working time)",
    "Requests: 1 of 1, 0 left",
    "Cost: $0.00 confirmed, no limit",
  );

  it("with -p and a request limit, exits 0 when its one allowed request answers", async () => {
    const s = await unreported({ text: "done", priced: true });
    const r = await tachiLater("--lead", s.lead, "--max-requests", "1", "-p", "hi", s.env);
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([0, "done\n", "", 1]);
  });

  it("with -p, exits 3 when the request limit refuses the request a tool call's result needs, saying the limit's line " +
    "and the totals", async () => {
    const s = await unreported(reads, { text: "never sent", priced: true });
    writeFileSync(path.join(s.proj, "notes.txt"), "notes\n");
    const r = await tachiLater("--lead", s.lead, "--max-requests", "1", "-p", "hi", s.env);
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([3, "", REQUESTS_OUT, 1]);
  });

  it("with -p --json, prints the limit event when the request limit stops the run, the line and the totals still on " +
    "stderr", async () => {
    const s = await unreported(reads, { text: "never sent", priced: true });
    writeFileSync(path.join(s.proj, "notes.txt"), "notes\n");
    const r = await tachiLater("--lead", s.lead, "--max-requests", "1", "-p", "hi", "--json", s.env);
    const events = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(events.filter((e) => e.event === "limit")).toEqual([{ event: "limit", data: { limit: "requests", used: 1, max: 1 } }]);
    expect([r.code, r.stderr, s.asked()]).toEqual([3, REQUESTS_OUT, 1]);
  });

  // The model's limits note (W55, W56) is the model's alone: the stand-in is sent it with the prompt and after the tool's
  // result, and no line --json prints carries it, while the user messages it was part of are still printed (the
  // review of 4584169, finding 1; answers.md item 64).
  it("with -p --json and a limit, sends the model its limits note but prints none of it", async () => {
    const s = await unreported(reads, { text: "done", priced: true });
    writeFileSync(path.join(s.proj, "notes.txt"), "notes\n");
    const r = await tachiLater("--lead", s.lead, "--max-requests", "5", "-p", "hi", "--json", s.env);
    expect([r.code, r.stderr, s.asked()]).toEqual([0, "", 2]);
    const W55 = "Tachikoma's note, not the user's words.";
    const W56 = "Tachikoma stops the work itself";
    const sent = s.sent as unknown as { messages: { role: string; content: { type: string; text?: string }[] }[] }[];
    for (const body of sent) {
      const last = body.messages.at(-1)!;
      expect([last.role, last.content.at(-1)?.text?.startsWith(W55)]).toEqual(["user", true]);
    }
    // The prompt's message, sent again with the second request after it was printed, still holds its note.
    expect(sent[1]!.messages[0]!.content.at(-1)?.text?.startsWith(W55)).toBe(true);
    const lines = r.stdout.split("\n").filter(Boolean);
    expect(lines.filter((l) => l.includes(W55) || l.includes(W56))).toEqual([]);
    const users = lines.map((l) => JSON.parse(l)).filter((e) => e.event === "message" && e.data.role === "user");
    expect(users.map((e) => e.data.parts.at(0).type)).toEqual(["text", "tool_result"]);
  });

  it("with -p, exits 3 naming time when the time limit runs out while the stand-in holds the reply", async () => {
    const s = await unreported({ hold: true });
    const r = await tachiLater("--lead", s.lead, "--max-time", "1s", "-p", "hi", s.env);
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([
      3, "", totals(
        "The time limit ran out: 1s of 1s (working time).",
        "Time: 1s of 1s, 0s left (working time)",
        "Requests: 1, no limit",
        "Cost: $0.00 confirmed, no limit, and 1 request whose charge was not reported",
      ), 1,
    ]);
  });

  // A retryable error (a 500, not on any free list: the checks file lists none) is a charge not reported.
  const failing = { status: 500, body: { type: "error", error: { type: "api_error", message: "the stand-in failed" } } };

  it("with -p and a cost limit alone, makes no second request after a retryable error and exits 3 with the limit's " +
    "line for the unreported charge", async () => {
    const s = await unreported(failing, { text: "never sent", priced: true });
    const r = await tachiLater("--lead", s.lead, "--max-cost", "1", "-p", "hi", s.env);
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([
      3, "", totals(
        "A request's charge was not reported, so the cost limit cannot be counted on alone: $0.00 of $1.00 confirmed, " +
          "1 request unknown. Run again with --max-time or --max-requests as well.",
        "Time: <1m, no limit (working time)",
        "Requests: 1, no limit",
        "Cost: $0.00 confirmed of $1.00, $1.00 left, and 1 request whose charge was not reported",
      ), 1,
    ]);
  });

  it("with -p and a cost limit and a request limit, retries after a retryable error and answers, exit 0", async () => {
    const s = await unreported(failing, { text: "done", priced: true });
    const r = await tachiLater("--lead", s.lead, "--max-cost", "1", "--max-requests", "5", "-p", "hi", s.env);
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([0, "done\n", "", 2]);
  });

  it("with -p and a cost limit alone, a final error fails the run with exit 1 and the provider's line, no limit line", async () => {
    const refused = { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "the stand-in refused" } } };
    const s = await unreported(refused);
    const r = await tachiLater("--lead", s.lead, "--max-cost", "1", "-p", "hi", s.env);
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([1, "", `provider: 400 ${JSON.stringify(refused.body)}\n`, 1]);
  });

  // An async SessionStart hook, as in "kills an async hook still running once the run is done" above: it writes its
  // process id, then ends by itself, writing `ended` first, once the test writes `go`.
  function asyncHook(top: string) {
    const [pidFile, go, ended, script] = ["pid", "go", "ended", "hook.cjs"].map((n) => path.join(top, n)) as [string, string, string, string];
    writeFileSync(script, [
      `const fs = require("fs");`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `const t = setInterval(() => {`,
      `  if (!fs.existsSync(${JSON.stringify(go)})) return;`,
      `  clearInterval(t);`,
      `  fs.writeFileSync(${JSON.stringify(ended)}, "ended");`,
      `}, 20);`,
    ].join("\n"));
    const alive = () => {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    };
    onTestFinished(async () => {
      if (existsSync(pidFile) && alive()) process.kill(Number(readFileSync(pidFile, "utf8")));
      for (let i = 0; existsSync(pidFile) && alive() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const hooks = { SessionStart: [{ hooks: [{ type: "command", command: process.execPath, args: [script], async: true }] }] };
    return { home: homeWith(JSON.stringify({ hooks })), pidFile, go, ended, alive };
  }

  it("with -p, waits at the request limit for an async hook still running to end by itself, and exits 3 only after it", async () => {
    const s = await unreported(reads, { text: "never sent", priced: true });
    writeFileSync(path.join(s.proj, "notes.txt"), "notes\n");
    const h = asyncHook(path.dirname(s.proj));
    let said = false;
    let closed = false;
    const running = tachiLater("--lead", s.lead, "--max-requests", "1", "-p", "hi", { ...s.env, ...h.home }, (err: string) => {
      said ||= err.startsWith("The request limit ran out: 1 of 1 requests.\n");
    }).then((r) => ((closed = true), r));
    await vi.waitFor(() => expect(said && existsSync(h.pidFile)).toBe(true), { timeout: 10_000, interval: 20 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect([closed, existsSync(h.ended), h.alive()]).toEqual([false, false, true]);
    writeFileSync(h.go, "");
    const r = await running;
    expect([r.code, r.stdout, r.stderr, s.asked(), existsSync(h.ended)]).toEqual([3, "", REQUESTS_OUT, 1, true]);
  });

  // In auto, the judge (the lead's model, a request too) allows a background command that ends by itself once the test
  // writes `go`, after the run's answer used the last request: its ending gets no turn, the run says the limit's line
  // then, and exits 3, the command not stopped.
  it("with -p, starts no turn for a background command's ending once the request limit is used up, and exits 3", async () => {
    const s = await unreported(
      { tool: "shell", input: { command: "node wait.js", background: true }, priced: true },
      { text: '{"allow": true}', priced: true },
      { text: "started", priced: true },
      { text: "never sent", priced: true },
    );
    writeFileSync(path.join(s.proj, "wait.js"), [
      `const fs = require("fs");`,
      `const t = setInterval(() => {`,
      `  if (!fs.existsSync("go")) return;`,
      `  clearInterval(t);`,
      `  fs.writeFileSync("ended", "");`,
      `}, 20);`,
    ].join("\n"));
    onTestFinished(() => void (existsSync(s.proj) && writeFileSync(path.join(s.proj, "go"), ""))); // a failed case's command ends too
    const running = tachiLater("--lead", s.lead, "--mode", "auto", "--max-requests", "3", "-p", "hi", s.env);
    await vi.waitFor(() => expect(s.asked()).toBe(3), { timeout: 10_000, interval: 20 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    writeFileSync(path.join(s.proj, "go"), "");
    const r = await running;
    expect([r.code, r.stdout, r.stderr, s.asked(), existsSync(path.join(s.proj, "ended"))]).toEqual([
      3, "started\n", totals(
        "The request limit ran out: 3 of 3 requests.",
        "Time: <1m, no limit (working time)",
        "Requests: 3 of 3, 0 left",
        "Cost: $0.00 confirmed, no limit",
      ), 3, true,
    ]);
  });

  // Review fixes (answers.md item 42 (c)): a hard stop carried out by a quiet ask reports no hit, so no line is said (item
  // 40), and the run still exits 3. A module given to the run with --import moves its clock on two hours once the tool
  // has written `flag`; the PostToolUse hook's ask after the call, a quiet one, is the first to read the clock then.
  it("with -p, exits 3 with no limit line when a quiet ask carried out the hard stop", async () => {
    const s = await unreported({ tool: "write_file", input: { path: "flag", content: "x" }, priced: true }, { text: "never sent", priced: true });
    const hooks = { PostToolUse: [{ hooks: [{ type: "command", command: process.execPath, args: ["-e", ""] }] }] };
    const later = `import { existsSync } from "node:fs"; const real = Date.now; Date.now = () => real() + (existsSync("flag") ? 7200000 : 0);`;
    const env = { ...s.env, ...homeWith(JSON.stringify({ hooks })) };
    const { argv, options } = launch(["--lead", s.lead, "--mode", "project", "--max-time", "1h", "-p", "hi", env]);
    argv.splice(0, 0, "--import", `data:text/javascript,${encodeURIComponent(later)}`);
    const child = spawn(process.execPath, argv, options);
    stopAtEnd(child);
    let [stdout, stderr] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect([code, stdout, stderr, s.asked(), existsSync(path.join(s.proj, "flag"))]).toEqual([3, "", "", 1, true]);
  });

  it("with -p and a request limit, still kills an async hook still running once the run is done", async () => {
    const s = await unreported({ text: "done", priced: true });
    const h = asyncHook(path.dirname(s.proj));
    const r = await tachiLater("--lead", s.lead, "--max-requests", "5", "-p", "hi", { ...s.env, ...h.home });
    expect([r.code, r.stdout, r.stderr, s.asked()]).toEqual([0, "done\n", "", 1]);
    for (let i = 0; h.alive() && i < 500; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect([h.alive(), existsSync(h.ended)]).toEqual([false, false]);
  });

  // Release 9 plan, step 21 (the user's choice Q2 (c)): /rewind after /autocompact, as in the / menu, before /tasks.
  it("lists /rewind in the help, after /autocompact and before /tasks", () => {
    expect(tachi("--help").stdout).toContain(
      "(/autocompact off: only when a request would not fit), /rewind goes back\n" +
        "to an earlier prompt in the conversation, the files or both (Esc Esc does too), /tasks lists\n" +
        "subagents and background commands",
    );
  });

  // 8d plan, step 28: /memory and /lesson before /errors, in the words the user approved on 2026-11-20.
  it("lists /memory and /lesson in the help, before /errors", () => {
    expect(tachi("--help").stdout).toContain(
      "/mcp lists the MCP servers, /memory shows long-term memory's state\n(/memory setup sets it up), " +
        "/lesson <text> records a lesson, /errors summarises the error log,\n/index builds",
    );
  });

  // Release 11 plan, step 19: /index after /errors, in the two lines the user approved (the answer to W2).
  it("lists /index in the help, after /errors and before /screen", () => {
    expect(tachi("--help").stdout).toContain(
      "/errors summarises the error log,\n" +
        "/index builds or refreshes this project's index for search by meaning and offers to remove the\n" +
        "indexes of project folders that no longer exist,\n/screen switches",
    );
  });

  // Release 13a plan, part 2c, piece 6b: /loop typed in the window launched for real on the stand-in terminal, an ordinary
  // message before it and one after. The model is the stand-in, answering "done", and the check, run for real, makes a
  // folder. report_stuck is the loop's turn's alone (cli.tsx, offeredNow; D5). 60 s and 15 s waits, as above.
  it("in the window, runs /loop --until with its check in the project's folder, and offers report_stuck in its turn alone",
    { timeout: 60_000 }, async () => {
      const { proj, data } = place();
      const { url, sent } = await standIn();
      const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
      const w = windowLater(where(proj, data, url));
      const shows = (text: string) => vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain(text), { timeout: 15_000 });
      const typed = async (words: string) => {
        w.write(words);
        await sleep(200);
        w.write("\r");
      };
      await shows(`Tachikoma ${version}`);
      await typed("first");
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 15_000 });
      await typed('/loop --until "mkdir checked" --max-rounds 1 fix it');
      await shows("The loop is done: the check passed.");
      await typed("last");
      await vi.waitFor(() => expect(sent).toHaveLength(3), { timeout: 15_000 });
      expect(await w.exit()).toBe(0);
      // The first message goes after what the session starts with.
      const said = (s: Sent) => String(s.messages.at(-1)!.content).split("\n").at(-1);
      const offered = sent.map((s) => [said(s), s.tools!.some((t) => t.function.name === "report_stuck")]);
      expect(offered).toEqual([["first", false], ["fix it", true], ["last", false]]);
      expect(readdirSync(proj)).toEqual(["checked"]);
    });

  // Its piece 7: /exit typed during the check, a program that starts another and never ends by itself while the window
  // stands (both do after 60 s, whatever happens). The window's own tests have a stand-in check, so only this shows that
  // nothing of a real one is left, that the program ends, and that the terminal keeps the loop's last line.
  it("in the window, /exit during a loop's check leaves at once, with nothing of the check left running", { timeout: 60_000 }, async () => {
    const { proj, data } = place();
    const { url, sent } = await standIn();
    writeFileSync(path.join(proj, "check.mjs"), [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });',
      'writeFileSync("pids", [process.pid, child.pid].join(" "));',
      "setTimeout(() => {}, 60000);",
    ].join("\n"));
    const pids = () => (existsSync(path.join(proj, "pids")) ? readFileSync(path.join(proj, "pids"), "utf8") : "").split(" ").filter(Boolean).map(Number);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    onTestFinished(() => {
      for (const pid of pids()) if (alive(pid)) process.kill(pid);
    });
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    const w = windowLater(where(proj, data, url));
    const shown = () => stripVTControlCharacters(w.stdout());
    await vi.waitFor(() => expect(shown()).toContain(`Tachikoma ${version}`), { timeout: 15_000 });
    w.write('/loop --until "node check.mjs" --max-rounds 2 fix it');
    await sleep(200);
    w.write("\r");
    await vi.waitFor(() => expect(pids()).toHaveLength(2), { timeout: 15_000 });
    expect(pids().map(alive)).toEqual([true, true]);
    const typed = Date.now();
    expect(await w.exit()).toBe(0);
    expect(Date.now() - typed).toBeLessThan(15_000); // the wait each step above has
    await vi.waitFor(() => expect(pids().map(alive)).toEqual([false, false]), { timeout: 1000 });
    expect(shown()).toContain("The loop ended: the window is closing.");
    expect(sent).toHaveLength(1);
  });

  // Its piece 11: a timer loop typed, whose rounds the launch's own task manager runs in copies of the project, beside an
  // idle lead: one to its end, by the real clock; then one with an hour's wait, left during it, whose timer must not keep
  // the program alive.
  it("in the window, runs /loop --every to its end, and /exit during another's wait leaves at once", { timeout: 60_000 }, async () => {
    const { proj, data } = place();
    writeFileSync(path.join(proj, "a.txt"), "a\n");
    const { url, sent } = await standIn();
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    const w = windowLater(where(proj, data, url));
    const shown = () => stripVTControlCharacters(w.stdout());
    const shows = (text: string) => vi.waitFor(() => expect(shown()).toContain(text), { timeout: 15_000 });
    const typed = async (words: string) => {
      w.write(words);
      await sleep(200);
      w.write("\r");
    };
    await shows(`Tachikoma ${version}`);
    await typed("/loop --every 1s --max-rounds 2 look");
    await shows("Loop: every 1s, round 1 of 2 running.");
    await shows("This loop's rounds can read and edit files but not run commands, as the sandbox is off.");
    await shows("Loop round 1 of 2 (t1): finished. /tasks t1 shows its answer.");
    await shows("Loop round 2 of 2 (t2): finished. /tasks t2 shows its answer.");
    await shows("The loop finished: 2 of 2 rounds.");
    await typed("/loop --every 1h --max-rounds 2 look again");
    await shows("Loop round 1 of 2 (t3): finished. /tasks t3 shows its answer.");
    await shows("loop: next in 1h");
    const left = Date.now();
    expect(await w.exit()).toBe(0);
    expect(Date.now() - left).toBeLessThan(15_000); // the wait each step above has
    expect(shown()).toContain("The loop ended: the window is closing.");
    expect(shown()).not.toMatch(/t\d finished/);
    // The rounds' requests alone, each round told its task and offered report_stuck.
    const offered = sent.map((s) => [s.messages.at(-1)!.content, s.tools!.some((t) => t.function.name === "report_stuck")]);
    expect(offered).toEqual([["look", true], ["look", true], ["look again", true]]);
    expect(readdirSync(proj)).toEqual(["a.txt"]);
  });
});

// The window, launched for real: tachiLater() with a stand-in terminal (tests/standin/terminal.mjs), so the launch's
// questions and the window's keys come from write(). Ink takes the terminal for one only outside CI (is-in-ci), so the
// run is told it is not in CI; it is in classic mode, and outside Windows Terminal, whose win32 input mode reads keys as
// records (input.ts), so the keys written arrive as typed. A case waits on what the launch writes before the window, or
// on what the window starts, as the window's frames are redrawn in place.
// Long-term memory is off here (8d plan, step 27), so no case meets its first-use question; its own cases launch with
// it (below). Search by meaning is off too (release 11 plan, step 16): with uv on this machine's PATH, a window with it
// on would look for the graphics cards and ask its first-build question; its own cases are with -p (below).
function windowLater(...args: (string | Record<string, string>)[]) {
  return screenLater([...args, "--no-memory"], [], true);
}

// windowLater()'s start, for any command line drawn on the stand-in terminal: `tachi review <name>` too, which takes no
// --no-memory, with `more` stand-ins given with --import as well (cleanup plan, step 14a). `closed` is its exit code once
// it has closed. With `searchOff`, "search": false is put in the settings file of the home the launch is given, added
// to the case's own settings.
function screenLater(args: (string | Record<string, string>)[], more: string[] = [], searchOff = false) {
  const { argv, options } = launch(args);
  if (searchOff) {
    const file = path.join(options.env.HOME!, ".tachikoma", "settings.json");
    const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ ...settings, search: false }));
  }
  argv.splice(0, 0, "--import", pathToFileURL(path.resolve("tests/standin/terminal.mjs")).href); // before the program
  for (const file of more) argv.splice(0, 0, "--import", pathToFileURL(path.resolve(file)).href);
  const terminal = { CI: "0", CONTINUOUS_INTEGRATION: "0", TACHI_CLASSIC: "1", WT_SESSION: "" };
  const child = spawn(process.execPath, argv, { ...options, env: { ...options.env, ...terminal } });
  stopAtEnd(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const write = (keys: string) => void child.stdin.write(keys);
  // /exit, then Enter as a key of its own, as typed: 200 ms after, ten times the 20 ms the window's input waits for the
  // rest of a key (input.ts, InputFilter), room for a busy machine. Its exit code once it has closed.
  const exit = async () => {
    write("/exit");
    await new Promise((resolve) => setTimeout(resolve, 200));
    write("\r");
    return closed;
  };
  return { write, exit, closed: () => closed, stdout: () => stdout, stderr: () => stderr };
}

// The recording stand-in (tests/standin/loaded.mjs): every module a start resolves, by URL, written to a file.
const LOADED = pathToFileURL(path.resolve("tests/standin/loaded.mjs")).href;

// The screen code (cleanup plan, step 14a): Ink, React and React's drawing runtime, by package, and the drawing modules
// under src/tui, by name: each .tsx file, and each .ts file that takes ink or react as a value. A module is named by its
// path under tui/ without its extension, from source (src/tui/App.tsx) or from a build (dist/tui/App.js) alike.
const DRAWING = readdirSync("src/tui", { recursive: true, encoding: "utf8" })
  .map((f) => f.replaceAll("\\", "/"))
  .filter((f) => f.endsWith(".tsx") || (f.endsWith(".ts") && /^import (?!type )[^;]*from "(ink|react)"/m.test(readFileSync(path.join("src/tui", f), "utf8"))))
  .map((f) => f.replace(/\.tsx?$/, ""));
function screenCode(loaded: string[]) {
  const packages = loaded.filter((url) => /\/node_modules\/(ink|react)\//.test(url));
  const modules = loaded.flatMap((url) => {
    const name = /\/(?:src|dist[^/]*)\/tui\/(.+)\.(?:tsx?|js)$/.exec(new URL(url).pathname)?.[1];
    return name !== undefined && DRAWING.includes(name) ? [name] : [];
  });
  return { packages: [...new Set(packages)], modules: [...new Set(modules)] };
}

// tachiLater(), with the recording stand-in: the run's result and the modules it loaded.
async function loadedBy(...args: (string | Record<string, string>)[]) {
  const record = path.join(tempDir("tachi-cli-loaded-"), "loaded.txt");
  const env = { ...args.find((a) => typeof a === "object"), TACHI_TEST_LOADED: record };
  const { argv, options } = launch([...args.filter((a) => typeof a === "string"), env]);
  const child = spawn(process.execPath, argv, options);
  stopAtEnd(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  child.stdin.end("x\n");
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return { code, stdout, stderr, loaded: readFileSync(record, "utf8").split("\n").filter(Boolean) };
}

// Cleanup plan, step 14a: the screen code is loaded only for a run that has a screen. 60 s and 15 s waits, as the
// window's cases in "tachi's MCP servers" below have.
describe("what a start loads", { timeout: 60_000 }, () => {
  const WAIT = { timeout: 15_000 };

  // The lead is a stand-in for OpenAI's chat completions served on the loopback address, answering "done", so the run
  // reaches no real provider and not localhost:11434.
  it("loads none of the screen code for a -p run", async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const choice = { index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const r = await loadedBy("--lead", "openai:lead", "-p", "hi", { OPENAI_API_KEY: "x", OPENAI_BASE_URL: url });
    expect(r.stdout).toBe("done\n");
    expect(r.code).toBe(0);
    expect(r.loaded.some((u) => /\/(?:src|dist[^/]*)\/cli\.(?:tsx|js)$/.test(new URL(u).pathname))).toBe(true); // it records
    expect(screenCode(r.loaded)).toEqual({ packages: [], modules: [] });
  });

  it("loads none of the screen code for a start that ends early", async () => {
    const r = await loadedBy("--lead", "ollama:none", "--max-tasks", "0", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--max-tasks must be a whole number from 1 (got "0")');
    expect(screenCode(r.loaded)).toEqual({ packages: [], modules: [] });
  });

  it("loads the screen code for the window, which draws", async () => {
    const record = path.join(tempDir("tachi-cli-loaded-"), "loaded.txt");
    const w = windowLater("--lead", "ollama:none", { TACHI_TEST_LOADED: record });
    const version: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
    await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain(`Tachikoma ${version}`), WAIT);
    expect(await w.exit()).toBe(0);
    const { packages, modules } = screenCode(readFileSync(record, "utf8").split("\n").filter(Boolean));
    expect(packages.some((u) => u.includes("/node_modules/ink/"))).toBe(true);
    expect(packages.some((u) => /\/node_modules\/react\/jsx(?:-dev)?-runtime\.js$/.test(u))).toBe(true);
    expect(modules).toContain("App");
  });
});

// Cleanup plan, step 14d: what a start loaded, by the recording stand-in's file, came from this run's own build: its
// cli.js, and no file under src/.
const SRC = `${pathToFileURL(path.resolve("src")).href}/`;
function fromTheBuild(record: string) {
  const loaded = readFileSync(record, "utf8").split("\n").filter(Boolean);
  expect(loaded).toContain(new URL("cli.js", BUILD_URL).href);
  expect(loaded.filter((u) => u.toLowerCase().startsWith(SRC.toLowerCase()))).toEqual([]);
  return loaded;
}

// Cleanup plan, step 14d: each run of this file builds Tachikoma into a folder of its own, which every start runs.
describe("the build the starts run", () => {
  it("is what a plain start runs, loading nothing under src/", () => {
    const record = path.join(tempDir("tachi-cli-loaded-"), "loaded.txt");
    expect(tachi("--help", { TACHI_TEST_LOADED: record }).code).toBe(0);
    fromTheBuild(record);
  });

  it("is made by a call that fails when the folder is already there, building nothing", () => {
    const there = tempDir("tachi-cli-build-");
    expect(() => buildInto(there)).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(readdirSync(there)).toEqual([]);
  });
});

// Release 8c plan, Task 9: the MCP servers at the launch. Each server is a fake of tests/mcp/fake.ts, a Node script written
// into the case's own folder, logging what it is sent and writing its process id; the lead is a stand-in for OpenAI's
// chat completions served on the loopback address, as above, answering "done" and keeping what each request was sent.
// 60 s, as the copy-mode end-to-end cases below have: the window's case, two launches, took 17.2 s run alone (measured
// 2026-11-11, Task 9's review), too near 30 s under load.
describe("tachi's MCP servers", { timeout: 60_000 }, () => {
  // A wait on another process: several seconds for a busy machine, inside the case's 60 s.
  const WAIT = { timeout: 15_000 };
  const SKIPPED = (name: string) => `MCP server ${name} from .mcp.json was skipped: -p starts only the project's servers you said yes to in the window.`;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  async function project() {
    const top = realpathSync.native(tempDir("tachi-cli-mcp-"));
    const proj = path.join(top, "proj");
    mkdirSync(proj);
    const data = path.join(top, "data", "tachikoma");
    const asked: { tools?: { function: { name: string; description: string } }[] }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        asked.push(JSON.parse(body));
        const choice = { index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    let n = 0;
    // A fake server's entry, as .mcp.json or the settings file gives it, with its log and its process id once started.
    const fake = async (opts: FakeOptions = {}) => {
      const log = path.join(top, `log-${++n}.jsonl`);
      const pidFile = path.join(top, `pid-${n}`);
      const script = await fakeServer(top, { log, pidFile, ...opts });
      return { entry: { command: process.execPath, args: [script] }, script, log, pid: () => Number(readFileSync(pidFile, "utf8")) };
    };
    const mcpJson = (servers: Record<string, object>) => writeFileSync(path.join(proj, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
    // The answers the window keeps, as the launch reads them; each entry as .mcp.json writes it now.
    const answers = () => answersFor(proj, data);
    const written = (name: string) => readProjectFile(proj, {}, []).find((c) => c.name === name)!.written;
    const env = { cwd: proj, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url };
    return { proj, data, asked, fake, mcpJson, answers, written, env };
  }
  const initializes = (log: string) => readLog(log).filter((m) => m.method === "initialize").length;

  // The design, "A project's servers" (option chosen: "Window: Claude's way; -p: only yes'd"), and Task 8's build: the
  // launch's hooks reach the servers (useServers), and SessionEnd fires before they stop, so its mcp_tool hook gets there.
  it("with -p, starts the project's server said yes to, skips one not answered with its note, and stops it after SessionEnd", async () => {
    const p = await project();
    const yes = await p.fake();
    const unanswered = await p.fake();
    p.mcpJson({ yes: yes.entry, new: unanswered.entry });
    p.answers().set("yes", p.written("yes"), true);
    const hooks = { SessionEnd: [{ hooks: [{ type: "mcp_tool", server: "yes", tool: "echo", input: { text: "bye" } }] }] };
    const r = await tachiLater("--lead", "openai:lead", "-p", "hi", { ...p.env, ...homeWith(JSON.stringify({ hooks })) });
    expect(r).toEqual({ code: 0, stdout: "done\n", stderr: `note: ${SKIPPED("new")}\n` });
    // The first request waited for it: its tools are named in tool_search's description (choice 37).
    const search = p.asked[0]!.tools!.find((t) => t.function.name === "tool_search")!;
    expect(search.function.description).toContain("mcp__yes__echo");
    expect(search.function.description).not.toContain("mcp__new__");
    expect(readLog(yes.log).filter((m) => m.method === "tools/call").map((m) => m.params)).toEqual([{ name: "echo", arguments: { text: "bye" } }]);
    expect(readLog(unanswered.log)).toEqual([]);
    expect(alive(yes.pid())).toBe(false);
  });

  // Release 12a plan, step 19's review fixes (answers.md item 42 (d)): at the request limit, an async mcp_tool hook still
  // running is waited for before the servers stop, so its call reaches its server and is answered. The hook calls the
  // fake's wait tool, answered once `gate` exists; the lead's first reply reads a file, so the turn needs a second
  // request, which --max-requests 1 refuses.
  it("with -p, at the request limit, lets an async mcp_tool hook still running reach its server before the servers stop", async () => {
    const p = await project();
    const gate = path.join(path.dirname(p.proj), "gate");
    const yes = await p.fake({ gate });
    p.mcpJson({ yes: yes.entry });
    p.answers().set("yes", p.written("yes"), true);
    writeFileSync(path.join(p.proj, "notes.txt"), "notes\n");
    const lead = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const fn = { name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) };
        const message = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: fn }] };
        const choice = { index: 0, finish_reason: "tool_calls", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const body = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => lead.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      lead.close();
      lead.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(lead.address() as AddressInfo).port}/v1`;
    const hooks = { UserPromptSubmit: [{ hooks: [{ type: "mcp_tool", server: "yes", tool: "wait", input: {}, async: true }] }] };
    const W6 = "The request limit ran out: 1 of 1 requests.\n";
    let [said, closed] = [false, false];
    const env = { ...p.env, OPENAI_BASE_URL: url, ...homeWith(JSON.stringify({ hooks })) };
    const running = tachiLater("--lead", "openai:lead", "--max-requests", "1", "-p", "hi", env, (err: string) => {
      said ||= err.startsWith(W6);
    }).then((r) => ((closed = true), r));
    await vi.waitFor(() => expect(said && readLog(yes.log).some((m) => m.method === "tools/call")).toBe(true), WAIT);
    await sleep(500);
    expect(closed).toBe(false);
    writeFileSync(gate, "");
    const r = await running;
    expect(r).toEqual({
      code: 3, stdout: "", stderr: `${W6}Time: <1m, no limit (working time)\nRequests: 1 of 1, 0 left\n` +
        "Cost: $0.00 confirmed, no limit, and 1 request whose charge was not reported\n",
    });
    expect(JSON.stringify(readLog(yes.log).filter((m) => m.sent))).toContain('"text":"waited"');
    expect(alive(yes.pid())).toBe(false);
  });

  // Choice 26: an mcp error goes to the error output as `mcp: <line>` and fails no run; the answers that cannot be read
  // (Task 5) leave the project's server unanswered, so -p skips it.
  it("with -p, says a server that fails to start and answers that cannot be read as mcp: lines, and still exits 0", async () => {
    const p = await project();
    const answered = await p.fake();
    p.mcpJson({ answered: answered.entry });
    const file = projectFile("mcp-answers", p.proj, p.data);
    mkdirSync(file, { recursive: true }); // a folder where the file goes
    const settings = { mcpServers: { bad: { command: "tachi-no-such-program" } } };
    const r = await tachiLater("--lead", "openai:lead", "-p", "hi", { ...p.env, ...homeWith(JSON.stringify(settings)) });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("done\n");
    expect(r.stderr.split("\n").sort()).toEqual(
      [
        "",
        `mcp: MCP answers for this project could not be read (${file} is not a plain file, so it was not used), so its servers are asked about again.`,
        "mcp: MCP server bad failed to start: tachi-no-such-program was not found on PATH",
        `note: ${SKIPPED("answered")}`,
      ].sort(),
    );
    expect(readLog(answered.log)).toEqual([]);
  });

  it("with -p --json, writes an mcp-note line", async () => {
    const p = await project();
    p.mcpJson({ new: (await p.fake()).entry });
    const r = await tachiLater("--lead", "openai:lead", "-p", "hi", "--json", p.env);
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n").map((l) => JSON.parse(l))).toContainEqual({ event: "mcp-note", data: SKIPPED("new") });
  });

  // Release 8c plan, Task 11: -p never signs in, and says so; a sign-in kept in the data folder, as /mcp's Sign in keeps
  // it in the window, works there.
  it("with -p, says a server needs sign-in, and uses a sign-in the window kept", async () => {
    const p = await project();
    const fake = await signInFake();
    const mcpServers = { om: { type: "http", url: fake.url } };
    const home = homeWith(JSON.stringify({ mcpServers }));
    const first = await tachiLater("--lead", "openai:lead", "-p", "hi", { ...p.env, ...home });
    expect(first).toEqual({ code: 0, stdout: "done\n", stderr: "note: MCP server om needs sign-in, which -p cannot do; sign in from /mcp in the window.\n" });
    expect(fake.seen.registered).toBe(0);
    const config = readServers("settings.json", mcpServers, {}, [])[0]!;
    const io = { ask: async () => true, openBrowser: fake.browser, say: () => {}, signal: new AbortController().signal };
    expect(await new McpAuth(new AuthStore(p.data), config).signIn(io)).toBe(true);
    const again = await tachiLater("--lead", "openai:lead", "-p", "hi", { ...p.env, ...home });
    expect(again).toEqual({ code: 0, stdout: "done\n", stderr: "" });
    const search = p.asked.at(-1)!.tools!.find((t) => t.function.name === "tool_search")!;
    expect(search.function.description).toContain("mcp__om__echo");
  });

  // 8c-2a plan, Task 10 (decision 28): a helper's error output, the path and query of a redirect's address and the
  // entry's headers reach no line: neither stdout, with every JSON event, mcp-note among them, nor stderr.
  it("with -p --json, says a failed headersHelper and a redirect to another origin without their secrets", async () => {
    const p = await project();
    const top = path.dirname(p.proj);
    const helper = fakeHelper(top);
    helper.mode("fail"); // exits 3, printing sk-fake-secret-1 on its error output
    const unused = await httpFake(top);
    const elsewhereLog = path.join(top, "elsewhere.jsonl");
    const elsewhere = await httpFake(top, { log: elsewhereLog });
    const origin = `http://127.0.0.1:${elsewhere.port}`;
    const moving = await httpFake(top, { redirect: `${origin}/sk-fake-secret-2/mcp?token=sk-fake-secret-3` });
    const mcpServers = {
      helped: { type: "http", url: unused.url, headersHelper: helper.command },
      moved: { type: "http", url: moving.url, headers: { "X-Key": "sk-fake-secret-4" } },
    };
    const home = homeWith(JSON.stringify({ mcpServers }));
    const r = await tachiLater("--lead", "openai:lead", "-p", "hi", "--json", { ...p.env, ...home });
    expect(r.code).toBe(0);
    const events = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const failures = events.filter((e) => e.event === "error").map((e) => e.data.message);
    expect(failures.sort()).toEqual(
      [
        "MCP server helped failed to start: its headersHelper failed: it exited with code 3",
        `MCP server moved failed to start: the server answered with a redirect to ${origin}; ` +
          "Tachikoma does not follow a redirect with the entry's headers",
      ].sort(),
    );
    for (const text of [r.stdout, r.stderr, ...events.map((e) => JSON.stringify(e))]) {
      expect(text).not.toContain("sk-fake-secret");
    }
    expect(helper.runs()).toHaveLength(1);
    expect(readLog(elsewhereLog)).toEqual([]);
  });

  // Choices 23 and 24: one question per project server not yet answered, after the instruction files' question; a yes
  // starts it and a no does not, both kept, so the next launch asks nothing. At exit the window stops its servers.
  it("asks in the window about each project server, starts a yes and not a no, keeps both, and stops the server at exit", async () => {
    const p = await project();
    const yes = await p.fake();
    const no = await p.fake();
    p.mcpJson({ yes: yes.entry, no: no.entry });
    // Node's path holds a space where it is installed under C:\Program Files, so it is shown in quotes there.
    const node = process.execPath.includes(" ") ? `"${process.execPath}"` : process.execPath;
    const question = (name: string, script: string) =>
      `Start the MCP server "${name}" from this project's .mcp.json on this computer: ${node} ${script}? [y/n] `;
    const w = windowLater("--lead", "ollama:none", p.env);
    await vi.waitFor(() => expect(w.stdout()).toContain(question("yes", yes.script)), WAIT);
    w.write("y");
    await vi.waitFor(() => expect(w.stdout()).toContain(question("no", no.script)), WAIT);
    w.write("n");
    await vi.waitFor(() => expect(initializes(yes.log)).toBe(1), WAIT); // the window has opened and started it
    expect(await w.exit()).toBe(0);
    expect(w.stdout()).toContain(`${question("yes", yes.script)}y\n${question("no", no.script)}n\n`);
    expect(readLog(no.log)).toEqual([]);
    expect(alive(yes.pid())).toBe(false);
    // Kept for this computer, as the sandbox is off (8c-2a plan, Task 8), not with no setup: a lookup with none finds
    // only an answer kept with none.
    const kept = ["yes", "no"].map((name) => p.answers().get(name, p.written(name), "host"));
    expect(kept).toEqual([true, false]);
    expect(["yes", "no"].map((name) => p.answers().get(name, p.written(name)))).toEqual([undefined, undefined]);
    // The next launch asks nothing and starts the yes again.
    const again = windowLater("--lead", "ollama:none", p.env);
    await vi.waitFor(() => expect(initializes(yes.log)).toBe(2), WAIT);
    expect(await again.exit()).toBe(0);
    expect(again.stdout()).not.toContain("Start the MCP server");
    expect(readLog(no.log)).toEqual([]);
  });
});

// Release 7 plan, Task 16: live link's launch, in-process, with Docker a stand-in that records its calls and answers by
// them (choice 69), git's settings given, and the letter-case check (choice 104) and the submodules (choice 123) given, so
// no case here runs Docker or git.
describe("live link's launch, with a stand-in Docker", () => {
  afterEach(() => vi.unstubAllEnvs());
  type Answer = { code: number; out: string; err: string } | "missing";
  const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
  const STEPS = [
    "home", "case", "missing", "stopped", "image", "git-throws", "git-missing", "submodules-throws",
    "submodules", "room", "limits", "start", "no-bash", "node-missing", "node-old",
  ] as const;
  type Step = (typeof STEPS)[number];
  // This PC's `docker info`, the parts read (executor.test.ts), with the limit flags given.
  const INFO = (more: Record<string, unknown> = {}) =>
    JSON.stringify({ NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true, ...more });

  function stand(broken: Set<Step>, info = INFO()) {
    const calls: string[][] = [];
    const run: DockerRun = async (args) => {
      calls.push(args);
      if (broken.has("missing")) return "missing";
      const [verb] = args;
      if (verb === "version") return broken.has("stopped") ? { code: 1, out: "", err: "error during connect: the pipe is gone\n" } : ok("linux\n");
      if (verb === "image") return broken.has("image") ? { code: 1, out: "", err: "No such image\n" } : ok("sha256:0\n");
      if (verb === "info") return broken.has("room") ? { code: 1, out: "", err: "error during connect: busy\n" } : ok(`${info}\n`);
      if (verb === "run") return broken.has("start") ? { code: 125, out: "", err: "docker: Error response from daemon: invalid mount config.\n" } : ok("b0x\n");
      if (verb === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
      if (verb === "exec" && args[1] === "-w") {
        if (args.at(-1)!.startsWith("curl")) return { code: 6, out: "", err: "" };
        // An image without bash (node:22-alpine): Docker's own words for the wrapper's bash.
        if (broken.has("no-bash")) return { code: 127, out: "", err: `${NO_BASH}
` };
        if (broken.has("node-missing")) return { code: 127, out: "", err: "bash: line 1: node: command not found\n" };
        return ok(broken.has("node-old") ? "v20.1.0 undefined" : "v24.22.2 function");
      }
      if (verb === "inspect") return ok("true\n");
      return ok();
    };
    return { run, calls };
  }

  // A project folder of the test's own, and the data folder beside it, or inside it for choice 13's step.
  // `made` adds to the project and the folder around it before the launch.
  async function launch(broken: Set<Step>, info?: string, network: Network = "off", made?: (top: string, root: string) => void) {
    const top = tempDir("tachi-cli-box-");
    const root = path.join(top, "project");
    mkdirSync(root);
    made?.(top, root);
    const data = broken.has("home") ? path.join(root, "data") : path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const fake = stand(broken, info);
    const lines: string[] = [];
    const io = {
      out: (line: string) => lines.push(line),
      err: (line: string) => lines.push(line),
      signal: new AbortController().signal,
      run: fake.run,
      gitSettings: async () => {
        if (broken.has("git-throws")) throw new Error("git was ended by SIGKILL");
        return broken.has("git-missing") ? undefined : { files: [], hooksPaths: [], gitDirs: [], problems: [], lineEndings: {} };
      },
      ignoresCase: () => broken.has("case"),
      submodules: async () => {
        if (broken.has("submodules-throws")) throw new Error("git was ended by SIGKILL");
        return broken.has("submodules");
      },
    };
    const ready = await sandboxReady(root, io);
    if ("exit" in ready) return { root, exit: ready.exit, lines, calls: fake.calls, started: undefined };
    const limits = broken.has("limits") ? { cpus: 999 } : undefined;
    const started = await sandboxStart(root, ready, { network, limits, session: "s1", data }, io);
    return { root, lines, calls: fake.calls, ...("exit" in started ? { exit: started.exit, started: undefined } : { exit: undefined, started }) };
  }

  const said = (step: Step, root: string): string =>
    ({
      home: `The sandbox cannot run on ${root}: it holds Tachikoma's data folder, which must never be in the box. Start Tachikoma in a project folder.`,
      missing: NOT_INSTALLED,
      stopped: NOT_RUNNING,
      image: NOT_BUILT,
      "git-throws": "Live link is refused: git's settings could not be read (git was ended by SIGKILL). Launch with --sandbox copy instead.",
      case:
        "Live link is refused: this folder ignores letter case, as Windows and macOS do by default, so the box could reach git's files by " +
        "another spelling. Launch with --sandbox copy instead.",
      "git-missing": "Live link needs git on this PC to read git's settings; use --sandbox copy, or install git.",
      "submodules-throws": "Live link is refused: git's settings could not be read (git was ended by SIGKILL). Launch with --sandbox copy instead.",
      submodules:
        "Live link is refused: this project has git submodules, whose git settings the box could change for git on your " +
        "machine to run. Launch with --sandbox copy instead.",
      room: "The sandbox could not read Docker's CPUs and memory: error during connect: busy",
      limits: 'settings.json: "sandboxLimits": "cpus" is 999, but Docker has 24 CPUs. Lower it, or give Docker more memory or CPUs.',
      start: "The sandbox could not start: docker: Error response from daemon: invalid mount config.",
      "no-bash": `The sandbox's image could not run Tachikoma's check in the box (${NO_BASH}). The box needs bash, util-linux's setsid and Node 22.5 or newer.`,
      "node-missing": "The sandbox's image has no node, which Tachikoma's file tools need in the box.",
      "node-old": "The sandbox's image has node v20.1.0, but Tachikoma's file tools need Node 22.5 or newer in the box.",
    })[step];

  // A Ctrl-C during the git step stops the launch as one during the image's does (image.ts, 128 + SIGINT's number), with
  // nothing more said, whether git was ended by it or had already answered.
  it("stops on a Ctrl-C during git's settings, saying nothing more", async () => {
    const root = tempDir("tachi-cli-box-");
    vi.stubEnv("TACHI_DATA_DIR", path.join(tmpdir(), "tachi-cli-no-data"));
    for (const answered of [false, true]) {
      const stop = new AbortController();
      const lines: string[] = [];
      const fake = stand(new Set());
      const got = await sandboxReady(root, {
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
        signal: stop.signal,
        run: fake.run,
        ignoresCase: () => false,
        submodules: async () => false,
        gitSettings: async () => {
          stop.abort();
          if (!answered) throw new Error("git was ended by SIGINT");
          return { files: [], hooksPaths: [], gitDirs: [], problems: [], lineEndings: {} };
        },
      });
      expect(got).toEqual({ exit: 130 });
      expect(lines).toEqual([]);
    }
  });

  // Each step's refusal with that step and every later one broken, so each is said before all that follow.
  it("refuses in the launch order, each step before every later one, with exit 1", async () => {
    for (const [i, step] of STEPS.entries()) {
      const r = await launch(new Set(STEPS.slice(i)));
      expect(r.lines, step).toEqual([said(step, r.root)]);
      expect(r.exit, step).toBe(1);
    }
  });

  it("removes the box when the node check stops the launch", async () => {
    for (const step of ["no-bash", "node-missing", "node-old"] as const) {
      const r = await launch(new Set([step]));
      expect(r.calls.at(-1), step).toEqual(["rm", "-f", "b0x"]);
    }
  });

  it("asks Docker nothing before choice 13's refusal, and builds nothing headless", async () => {
    expect((await launch(new Set(["home"]))).calls).toEqual([]);
    expect((await launch(new Set(["image"]))).calls.some((c) => c[0] === "build")).toBe(false);
  });

  it("starts the box after the leftover boxes are removed, with live link's mounts and git settings, and says how", async () => {
    const r = await launch(new Set());
    expect(r.exit).toBeUndefined();
    const verbs = r.calls.map((c) => c[0]);
    expect(verbs.indexOf("ps")).toBeLessThan(verbs.indexOf("run"));
    const run = r.calls.find((c) => c[0] === "run")!;
    expect(run.slice(run.indexOf("--network"), run.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(run).toContain("GIT_CONFIG_KEY_0=safe.directory");
    expect(run.slice(run.indexOf("--tmpfs"), run.indexOf("--tmpfs") + 2)).toEqual(["--tmpfs", "/work/.tachikoma"]);
    expect(run[run.indexOf("-v") + 1]).toBe(`${r.root}:/work`);
    expect(r.lines).toEqual([]);
    const started = r.started!;
    expect(started.lines).toEqual([`Sandbox: live link on ${r.root}, network off, limits 4g, 4 CPUs, 1024 processes.`]);
    expect([started.root, started.workspace.root]).toEqual(["/work", "/work"]);
    expect(started.subagentSystem).toContain("The project root is /work.");
    expect(started.gate).toEqual({ root: "/work", home: "/tmp", shell: "bash" });
  });

  it("starts with the network on as bridge, saying so", async () => {
    const r = await launch(new Set(), undefined, "on");
    const run = r.calls.find((c) => c[0] === "run")!;
    expect(run.slice(run.indexOf("--network"), run.indexOf("--network") + 2)).toEqual(["--network", "bridge"]);
    expect(r.started!.lines[0]).toContain(", network on, ");
  });

  it("says each limit Docker cannot apply, after the launch line (choice 83)", async () => {
    const r = await launch(new Set(), INFO({ MemoryLimit: false, PidsLimit: false }));
    expect(r.started!.lines.slice(1)).toEqual([
      "Docker cannot limit the box's memory on this machine, so the box runs without that limit.",
      "Docker cannot limit the box's processes on this machine, so the box runs without that limit.",
    ]);
  });

  // Choice 107 (design, "Live link"): a .git file naming a git folder outside the project, which is not mounted, so git
  // does not work in the box; one naming a folder inside it, or a .git folder, says nothing.
  it("says when .git is a file naming a git folder outside the project", async () => {
    const line = "Git does not work in the box here: .git points to a git folder outside the project. Commit on this computer.";
    const pointing = (where: (top: string, root: string) => string) => (top: string, root: string) => {
      mkdirSync(where(top, root), { recursive: true });
      writeFileSync(path.join(root, ".git"), `gitdir: ${where(top, root)}
`);
    };
    const outside = await launch(new Set(), undefined, "off", pointing((top) => path.join(top, "main", ".git", "worktrees", "project")));
    expect(outside.started!.lines.slice(1)).toEqual([line]);
    const inside = await launch(new Set(), undefined, "off", pointing((_, root) => path.join(root, "repo.git")));
    expect(inside.started!.lines).toHaveLength(1);
    const folder = await launch(new Set(), undefined, "off", (_, root) => mkdirSync(path.join(root, ".git")));
    expect(folder.started!.lines).toHaveLength(1);
  });

  // Choice 21: with the network off, every failed command gets the line, as which failures were the network's cannot be told.
  it("adds the network line to a failed command's result with the network off, and not with it on", async () => {
    const line = "(The box's network is off, so nothing in it can reach the internet. To allow it, launch with --network on.)";
    const failing = async (network: Network) => {
      const r = await launch(new Set<Step>(), undefined, network);
      return r.started!.executor.exec("curl -sS http://example.invalid/", "/work");
    };
    expect((await failing("off")).stderr).toBe(line);
    expect((await failing("on")).stderr).toBe("");
  });
});

// Release 7 plan, Task 21: copy mode's launch, in-process, with Docker a stand-in as above, and git's settings given. The
// data folder is the test's, so the copy is made there; nothing runs Docker or git.
describe("copy mode's launch, with a stand-in Docker", () => {
  afterEach(() => vi.unstubAllEnvs());
  const ok = (out = "") => ({ code: 0, out, err: "" });
  const INFO = JSON.stringify({ NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true });
  const LINE = /^Sandbox: copy of (.+) \(2 files, \d+\.\d s\), network off, limits 4g, 4 CPUs, 1024 processes\. Your folder is not touched until you review the changes\.$/;
  // Docker's words when the image has no git: the box's git runs as a docker exec of its own (DockerRun), with no shell.
  const NO_GIT = 'OCI runtime exec failed: exec failed: unable to start container process: exec: "git": executable file not found in $PATH: unknown';
  const git = (...args: string[]) => ["exec", "-w", "/work", "b0x", "git", ...args];
  const COMMIT = git("-c", "user.name=Tachikoma", "-c", "user.email=tachikoma@localhost", "commit", "-q", "--allow-empty", "-m", "The project as Tachikoma copied it");

  // `broken`: "git" for git's settings that cannot be read on the host, "commit" for the box's git missing. `head`: the
  // text of a .git/HEAD made by hand in the project, which the snapshot leaves out; no .git when not given.
  async function launch(broken: "git" | "commit" | null = null, head?: string, abortAtCopy = false) {
    const top = realpathSync.native(tempDir("tachi-cli-copy-"));
    const root = path.join(top, "project");
    const elsewhere = path.join(top, "elsewhere");
    mkdirSync(path.join(root, ".husky"), { recursive: true });
    mkdirSync(elsewhere);
    writeFileSync(path.join(root, "a.txt"), "made-up text\n");
    writeFileSync(path.join(root, ".husky", "pre-commit"), "made-up hook\n");
    symlinkSync(elsewhere, path.join(root, "out"), "junction"); // a link to outside the project, left out of the copy
    if (head !== undefined) {
      mkdirSync(path.join(root, ".git"));
      writeFileSync(path.join(root, ".git", "HEAD"), head);
    }
    const data = path.join(top, "data");
    vi.stubEnv("TACHI_DATA_DIR", data);
    const calls: string[][] = [];
    const run: DockerRun = async (args) => {
      calls.push(args);
      const [verb] = args;
      if (verb === "version") return ok("linux\n");
      if (verb === "image") return ok("sha256:0\n");
      if (verb === "info") return ok(`${INFO}\n`);
      if (verb === "run") return ok("b0x\n");
      if (verb === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
      if (verb === "exec" && args[4] === "git") return broken === "commit" ? { code: 127, out: "", err: `${NO_GIT}\n` } : ok();
      if (verb === "exec" && args[1] === "-w") return ok("v24.22.2 function"); // the node check
      if (verb === "inspect") return ok("true\n"); // the box still runs
      return ok();
    };
    const lines: string[] = [];
    const notes: string[] = [];
    const stop = new AbortController();
    const io = {
      out: (line: string) => lines.push(line),
      err: (line: string) => lines.push(line),
      // With `abortAtCopy`, a Ctrl-C as the copy starts, as cli.tsx's SIGINT listener aborts the launch's signal.
      note: (line: string) => (notes.push(line), abortAtCopy && stop.abort()),
      signal: stop.signal,
      run,
      gitSettings: async (r: string) => {
        if (broken === "git") throw new Error("git was ended by SIGKILL");
        return { files: [], hooksPaths: [path.join(r, "hooks")], gitDirs: [], problems: [], lineEndings: {} };
      },
      ignoresCase: () => {
        throw new Error("copy mode asks nothing about letter case (choice 104 is live link's)");
      },
      submodules: async () => {
        throw new Error("copy mode asks nothing about submodules (choice 123 is live link's)");
      },
    };
    const ready = await sandboxReady(root, io, { session: "s1" });
    if ("exit" in ready && !abortAtCopy) throw new Error(lines.join("\n"));
    if ("exit" in ready) return { top, root, data, lines, notes, calls, started: ready };
    const started = await sandboxStart(root, ready, { network: "off", limits: undefined, session: "s1", data }, io);
    return { top, root, data, lines, notes, calls, started };
  }

  it("copies the project, mounts only the copy's work folder, makes it one commit, and says how", async () => {
    const r = await launch();
    expect(r.lines).toEqual([]);
    // The user's choice: a grey line while the folder is copied, naming it as the launch line does.
    expect(r.notes).toEqual([`Copying ${r.root} for the sandbox...`]);
    if ("exit" in r.started) throw new Error("the launch stopped");
    const folder = path.join(r.data, "copies", "s1");
    const work = path.join(folder, "work");
    expect(readFileSync(path.join(work, "a.txt"), "utf8")).toBe("made-up text\n");
    // Under its holding name: cli.tsx keeps the copy, naming it manifest.json, only once the session starts (dropOnExit).
    expect(JSON.parse(readFileSync(path.join(folder, "manifest.pending.json"), "utf8"))).toMatchObject({ session: "s1", pid: process.pid, root: r.root });
    expect(existsSync(path.join(folder, "manifest.json"))).toBe(false);
    expect(r.started.copy).toMatchObject({ folder, manifest: { session: "s1" } });
    // Nothing is made in the project: live link's .tachikoma is not needed here.
    expect(readdirSync(r.root).sort()).toEqual([".husky", "a.txt", "out"]);
    const runArgs = r.calls.find((c) => c[0] === "run")!;
    expect(runArgs.filter((a) => a === "-v")).toHaveLength(1);
    expect(runArgs[runArgs.indexOf("-v") + 1]).toBe(`${work}:/work`);
    expect(runArgs).not.toContain("--tmpfs");
    expect(runArgs).toContain("tachikoma.session=s1");
    expect(runArgs).toContain("GIT_CONFIG_KEY_0=safe.directory");
    // After the node check, the box makes /work a repository of one commit by Tachikoma (choice 24), each git run an
    // argument list of its own; with no branch on the host, git's own default.
    const execs = r.calls.filter((c) => c[0] === "exec" && c[1] === "-w");
    expect(execs[0]!.at(-1)).toMatch(/^node /);
    expect(execs.slice(1)).toEqual([git("init", "-q"), git("add", "-A"), COMMIT]);
    expect(r.started.lines[0]).toMatch(LINE);
    expect(LINE.exec(r.started.lines[0]!)![1]).toBe(r.root);
    expect(r.started.lines.slice(1)).toEqual(["Left out, never applied: out (a link that leads outside the project)"]);
    // The gate's protection is the box's view of git's paths, as in live link.
    expect(r.started.protection).toEqual({ hooks: ["/work/hooks"], files: [] });
    expect([r.started.root, r.started.workspace.root]).toEqual(["/work", "/work"]);
  });

  // The user's choice: the box's repository takes the host's branch, read as the status line reads it, given to git as
  // one word that cannot be an option. A detached HEAD, or a name outside git's plain letters, leaves git's default.
  it("names the box's branch after the host's, and leaves git's default where there is none to take", { timeout: 60_000 }, async () => {
    const init = async (head: string) => (await launch(null, head)).calls.find((c) => c[4] === "git" && c[5] === "init");
    expect(await init("ref: refs/heads/feature/made-up-1.2_x\n")).toEqual(git("init", "-q", "--initial-branch=feature/made-up-1.2_x"));
    for (const head of [
      "0123456789abcdef0123456789abcdef01234567\n", // detached
      "ref: refs/heads/-q\n",
      "ref: refs/heads/a..b\n",
      "ref: refs/heads/a b\n",
      "ref: refs/heads/x;y\n",
      "ref: refs/heads/topic.lock\n",
      "ref: refs/heads/a.lock/b\n", // git refuses .lock at the end of any part
      "ref: refs/heads/.hidden\n",
    ]) {
      expect(await init(head), head).toEqual(git("init", "-q"));
    }
  });

  // The quality review: Ctrl-C during the copy stops the snapshot at its next entry, and the launch ends as a Ctrl-C does,
  // saying nothing; the exit handler then removes the half-made copy.
  it("stops the copy on Ctrl-C, ending with 130, and the exit handler removes what was made", async () => {
    const r = await launch(null, undefined, true);
    expect(r.started).toEqual({ exit: 130 });
    expect(r.lines).toEqual([]);
    const folder = path.join(r.data, "copies", "s1");
    expect(existsSync(folder)).toBe(true);
    const proc = new EventEmitter();
    const said: string[] = [];
    dropOnExit(folder, proc, (line) => said.push(line));
    proc.emit("exit");
    expect(existsSync(folder)).toBe(false);
    expect(said).toEqual(["Removing the copy..."]); // half made, so no manifest to count
  });

  it("goes on with the fixed list when git's settings cannot be read, and says so", async () => {
    const r = await launch("git");
    expect(r.lines).toEqual(["git's settings could not be read (git was ended by SIGKILL); only the fixed list of protected paths applies"]);
    expect("exit" in r.started).toBe(false);
  });

  // The copy is removed by the launch's one cleanup at exit (dropOnExit, below), as cli.tsx ends the launch here.
  it("stops when the box cannot make its commit, removing the box", async () => {
    const r = await launch("commit");
    expect(r.started).toEqual({ exit: 1 });
    expect(r.lines).toEqual([`The sandbox could not make the copy a git repository in the box (${NO_GIT}).`]);
    expect(r.calls.at(-1)).toEqual(["rm", "-f", "b0x"]);
  });
});

// Task 21's review: a copy made at launch goes when the process ends before the session starts, however it ends (a
// refusal, Ctrl-C at a question or while the box starts), from one "exit" handler; once kept, it stays. Removing it can
// take a while, so a line says so first, counting the manifest's files as the review does (the user's words).
describe("dropOnExit", () => {
  it("removes the copy at exit, saying so first, never following a link out of it, until it is kept", () => {
    const top = realpathSync.native(tempDir("tachi-cli-drop-"));
    const outside = path.join(top, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "kept.txt"), "made-up\n");
    const made = (name: string) => {
      const folder = path.join(top, "copies", name);
      mkdirSync(path.join(folder, "work", "sub"), { recursive: true });
      writeFileSync(path.join(folder, "manifest.pending.json"), JSON.stringify({ entries: { sub: { type: "folder" }, "sub/a.txt": { type: "file" } } }));
      writeFileSync(path.join(folder, "work", "sub", "a.txt"), "made-up\n");
      symlinkSync(outside, path.join(folder, "work", "link"), "junction");
      return folder;
    };
    const proc = new EventEmitter();
    const said: string[] = [];
    const say = (line: string) => said.push(line);
    const dropped = made("s1");
    dropOnExit(dropped, proc, say);
    const kept = made("s2");
    dropOnExit(kept, proc, say)();
    dropOnExit(path.join(top, "copies", "never-made"), proc, say); // a snapshot that failed before making its folder
    proc.emit("exit");
    expect(said).toEqual(["Removing the copy (1 file)..."]);
    expect(existsSync(dropped)).toBe(false);
    // Kept, it takes its final name, so `tachi review` lists it from now on.
    expect(existsSync(path.join(kept, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(kept, "manifest.pending.json"))).toBe(false);
    expect(readFileSync(path.join(outside, "kept.txt"), "utf8")).toBe("made-up\n");
  });

  // The quality review: a removal that fails is said, with the review's line, so the folder can be deleted by hand.
  it("says when the copy could not be removed", () => {
    const top = realpathSync.native(tempDir("tachi-cli-drop-"));
    const folder = path.join(top, "copies", "s1");
    mkdirSync(folder, { recursive: true });
    const proc = new EventEmitter();
    const said: string[] = [];
    dropOnExit(folder, proc, (line) => said.push(line), () => {
      throw new Error("made-up failure");
    });
    proc.emit("exit");
    expect(said).toEqual(["Removing the copy...", `The copy could not be removed (made-up failure); delete ${folder} by hand.`]);
  });
});

// Task 21: the real command in copy mode with -p, end to end, with Docker a stand-in swapped in for src/sandbox/docker.ts
// by a resolve hook of the test's own (tests/standin), so no Docker is reached, no box is started and no program is
// planted. PATH is an empty folder, so nothing else is found either; the lead is a stand-in for OpenAI's chat completions
// served on the loopback address, which answers at once with no tool call.
describe("tachi in copy mode with -p, with a stand-in Docker", { timeout: 60_000 }, () => {
  // `change`: the lead's stand-in writes a file into the copy's work/ before it answers, as the box would.
  // `more`: the run's own variables besides, such as a pretend home folder's. `flags`: the run's own flags besides.
  // `later`: the run's clock moves on two hours once the lead's stand-in has made its change, before it answers (a
  // module given to the run with --import, as step 19's quiet-stop test has it), so the reply's charge is the first ask
  // to read the clock then, however fast the machine.
  async function copyRun(
    standin: "ok" | "start-fails" | "stuck" | "sites-leak",
    change = false,
    more: Record<string, string> = {},
    flags: string[] = [],
    later = false,
  ) {
    const top = realpathSync.native(tempDir("tachi-cli-e2e-"));
    const proj = path.join(top, "proj");
    const empty = path.join(top, "empty");
    const data = path.join(top, "data");
    mkdirSync(proj);
    mkdirSync(empty);
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    // Each request, for its tools and its system prompt.
    type Sent = {
      tools: { function: { name: string; description: string } }[];
      messages: { role: string; content: string }[];
    };
    const sent: Sent[] = [];
    const server = http.createServer((req, res) => {
      let asked = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (asked += d));
      req.on("end", () => {
        sent.push(JSON.parse(asked));
        if (change) for (const session of readdirSync(path.join(data, "copies"))) writeFileSync(path.join(data, "copies", session, "work", "new.txt"), "made-up\n");
        if (later) writeFileSync(path.join(top, "later"), "");
        const message = { role: "assistant", content: "done" };
        const body = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [{ index: 0, finish_reason: "stop", message }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = { cwd: proj, PATH: empty, Path: empty, TACHI_DATA_DIR: data, OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, TACHI_TEST_STANDIN_DOCKER: standin };
    Object.assign(env, more);
    // Memory off, as windowLater has it (8d plan, step 27).
    const copyFlags = ["--lead", "openai:lead", "--sandbox", "copy", "--no-memory", ...flags];
    const { argv, options } = launch([...copyFlags, "-p", "hi", env]);
    argv.splice(0, 0, "--import", pathToFileURL(path.resolve("tests/standin/register.mjs")).href); // before the program
    if (later) {
      const moved = JSON.stringify(path.join(top, "later"));
      const clock = `import { existsSync } from "node:fs"; const real = Date.now; let on = false; ` +
        `Date.now = () => real() + ((on ||= existsSync(${moved})) ? 7200000 : 0);`;
      argv.splice(0, 0, "--import", `data:text/javascript,${encodeURIComponent(clock)}`);
    }
    const child = spawn(process.execPath, argv, options);
    stopAtEnd(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.stdin.end();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return { code, stdout, stderr, proj, copies: path.join(data, "copies"), sent };
  }

  it("answers, then names the copy kept for review on stderr, keeping it and leaving the folder untouched", async () => {
    const r = await copyRun("ok", true);
    expect(r.stdout).toBe("done\n");
    expect(r.code).toBe(0);
    // In the box the shell tool says bash, whatever the host (background commands plan, Task 5; cli.tsx).
    const shell = r.sent[0]!.tools.find((t) => t.function.name === "shell")!;
    expect(shell.function.description).toMatch(/^Run a command with bash in the project root and return its output\. /);
    const lines = r.stderr.trimEnd().split("\n");
    expect(lines[0]).toBe(`Copying ${r.proj} for the sandbox...`); // not a terminal, so not grey
    expect(lines[1]).toBe("Starting the sandbox...");
    expect(lines[2]).toMatch(/^Sandbox: copy of .+ \(1 file, \d+\.\d s\), network off, /);
    const [session] = readdirSync(r.copies);
    expect(lines.at(-1)).toBe(`Changes kept for review: tachi review ${session}`);
    expect(existsSync(path.join(r.copies, session!, "manifest.json"))).toBe(true);
    expect(readdirSync(r.proj)).toEqual(["notes.txt"]);
    // The plan's test: `tachi review` lists the copy kept.
    expect(reviewList(path.dirname(r.copies)).stdout).toContain(`  ${session}  ${r.proj}  `);
  });

  // Release 12a plan, step 26: the same as a run on the host is told (W58, W59), in the box, whose shell tool is
  // bash's.
  it("with -p, tells the lead in the box the run is unattended and when its background commands stop (W58, W59)",
    async () => {
      const r = await copyRun("ok");
      expect(r.code).toBe(0);
      const system = r.sent[0]!.messages.find((m) => m.role === "system")!.content;
      expect(system).toContain(`\n${REFUSAL_RULE}\n${W58}\n`);
      expect(system.split(W58)).toHaveLength(2);
      const shell = r.sent[0]!.tools.find((t) => t.function.name === "shell")!.function;
      expect(shell.description).toMatch(/^Run a command with bash in the project root /);
      expect(shell.description.endsWith(`. ${W59}`)).toBe(true);
    });

  // Cleanup plan, step 14d: the start runs this run's build, and the build's Docker module is the stand-in, which takes
  // the module's other exports from that same build.
  it("runs the build, with the stand-in in place of the build's Docker", async () => {
    const record = path.join(tempDir("tachi-cli-loaded-"), "loaded.txt");
    const r = await copyRun("ok", false, { TACHI_TEST_LOADED: record });
    expect(r.code).toBe(0);
    const loaded = fromTheBuild(record);
    expect(loaded).toContain(pathToFileURL(path.resolve("tests/standin/docker.mjs")).href);
    expect(loaded).toContain(new URL("sandbox/docker.js", BUILD_URL).href);
  });

  // Release 12b plan, step 31: before the sandbox is set up, the launch settles the writer copies of sessions that have
  // ended: here a copy a crash left under its holding name, holding a change, with no log, whose session's process is
  // gone. Docker is asked whether a box runs over its work/ before any call of the sandbox's set-up, and it is kept.
  it("settles a dead session's writer copy before the sandbox's set-up asks Docker anything", async () => {
    const data = path.join(realpathSync.native(tempDir("tachi-cli-recover-")), "data");
    const folder = path.join(data, "writers", "s0", "t1");
    mkdirSync(path.join(folder, "base"), { recursive: true });
    mkdirSync(path.join(folder, "work"));
    writeFileSync(path.join(folder, "work", "new.txt"), "new\n");
    const to = path.join(path.dirname(data), "elsewhere");
    writeFileSync(path.join(folder, "record.json"), JSON.stringify({ id: "t1", description: "add", pid: NO_PID, to }));
    const manifest = { session: "s0", pid: NO_PID, root: to, at: new Date().toISOString(), entries: {}, leftOut: [] };
    writeFileSync(path.join(folder, "manifest.pending.json"), JSON.stringify(manifest));
    const log = path.join(path.dirname(data), "docker.log");
    const r = await copyRun("ok", false, { TACHI_DATA_DIR: data, TACHI_TEST_STANDIN_LOG: log });
    expect(r.code).toBe(0);
    const calls = readFileSync(log, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as string[]);
    const asked = calls.findIndex((c) => c.some((a) => a.startsWith("label=tachikoma.folder=")));
    const setUp = calls.findIndex((c) => ["version", "image", "info"].includes(c[0]!));
    expect(asked).toBeGreaterThan(0); // after the sweep's listing
    expect(asked).toBeLessThan(setUp);
    expect([existsSync(path.join(folder, "manifest.json")), existsSync(path.join(folder, "manifest.pending.json"))]).toEqual([true, false]);
  });

  // Choice 121 (the user's): with nothing to review, the copy is removed, and said so in place of the kept line.
  it("removes the copy when the session changed nothing, saying so on stderr", async () => {
    const r = await copyRun("ok");
    expect(r.stdout).toBe("done\n");
    expect(r.code).toBe(0);
    const lines = r.stderr.trimEnd().split("\n");
    expect(lines.slice(-2)).toEqual(["Removing the copy (1 file)...", "Nothing changed in the copy, so it was removed."]);
    expect(readdirSync(r.copies)).toEqual([]);
    expect(readdirSync(r.proj)).toEqual(["notes.txt"]);
  });

  // Release 12a plan, step 24: a limit's stop keeps the copy. In never mode, the lead's stand-in changes a file in the
  // copy, then the run's clock moves on two hours (`later`), so the reply's charge runs the hour's time limit out: the
  // run exits 3, names the copy kept for review (before the totals, which come last), and the changed file is still in
  // the copy. The used time is shown to the minute, so it reads 2h while the run's own working time is under a minute.
  it("with -p in never mode, at a limit's stop exits 3, names the copy kept for review and keeps the file changed in " +
    "it", async () => {
    const r = await copyRun("ok", true, {}, ["--mode", "never", "--max-time", "1h"], true);
    expect(r.code).toBe(3);
    const lines = r.stderr.trimEnd().split("\n");
    const [session] = readdirSync(r.copies);
    expect(lines).toContain("The time limit ran out: 2h of 1h (working time).");
    expect(lines).toContain(`Changes kept for review: tachi review ${session}`);
    expect(readFileSync(path.join(r.copies, session!, "work", "new.txt"), "utf8")).toBe("made-up\n");
  });

  // As leave() says it in the interface (queue.ts): a box Docker still lists keeps the copy, which is not looked at.
  it("says the box could not be removed, then names the copy kept, when Docker still lists the box", async () => {
    const r = await copyRun("stuck");
    expect(r.code).toBe(0);
    const lines = r.stderr.trimEnd().split("\n");
    const [session] = readdirSync(r.copies);
    expect(lines.slice(-2)).toEqual(["The box could not be removed, so the copy was not reviewed.", `Changes kept for review: tachi review ${session}`]);
    expect(existsSync(path.join(r.copies, session!, "manifest.json"))).toBe(true);
  });

  it("removes the copy when the launch stops after it was made", async () => {
    const r = await copyRun("start-fails");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("The sandbox could not start: docker: Error response from daemon: made-up failure.");
    expect(readdirSync(r.copies)).toEqual([]);
  });

  // Release 8c plan, Task 9 (design, "Starting and stopping servers"): with the box's network off a server on the
  // user's machine does not start, as it would run with the web open; the line says so once (8c-2a plan, Task 6, choice
  // 3). The server's program is not on the empty PATH either, so a start would fail with a line of its own.
  it("says once that the MCP servers are off with the sandbox's network off, and starts none", async () => {
    const tv = { command: "node", args: ["server.js"], host: true };
    const settings = JSON.stringify({ mcpServers: { tv, sanity: { command: "npx", host: true } } });
    const r = await copyRun("ok", false, homeWith(settings));
    expect(r.code).toBe(0);
    const off =
      'note: MCP servers marked "host" and remote servers are off: the sandbox\'s network is off, and outside the ' +
      "box nothing keeps them off the web. Start with --network on to use them.";
    expect(r.stderr.split("\n").filter((l) => l.includes("MCP"))).toEqual([off]);
  });

  // 8c-2b plan, Step 11: `sites` switched on. The stand-in Docker answers the sites launch's commands (docker.mjs) and
  // logs each one, so a case reads what was made and removed. With -p every launch line is on stderr, none on stdout.
  describe("with the allowed sites", () => {
    const logged = () => {
      const top = tempDir("tachi-cli-docker-");
      const file = path.join(top, "calls.jsonl");
      const calls = () => readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as string[]);
      return { env: { TACHI_TEST_STANDIN_LOG: file }, calls };
    };
    const system = (r: { sent: { messages: { role: string; content: string }[] }[] }) =>
      r.sent[0]!.messages.find((m) => m.role === "system")!.content;
    const LINE2 = 'The sandbox\'s network allows no sites; add them to "allowedSites" in ~/.tachikoma/settings.json.';

    // The lead's prompt names the sites in force (the design's line 7), as the launch line counts them.
    it("a sites launch prints the left-out lines, then the launch line with its count", async () => {
      const settings = JSON.stringify({ network: "sites", allowedSites: ["github.com", "*.github.com", "pypi.org"] });
      const r = await copyRun("ok", false, homeWith(settings));
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("done\n");
      const lines = r.stderr.trimEnd().split("\n");
      expect(lines[0]).toBe("allowedSites entry 2 (*.github.com) was left out: a wildcard; list each name");
      expect(lines.slice(1, 3)).toEqual([`Copying ${r.proj} for the sandbox...`, "Starting the sandbox..."]);
      expect(lines[3]).toMatch(/^Sandbox: copy of .+ \(1 file, \d+\.\d s\), network sites \(2\), limits /);
      expect(r.stderr).not.toContain(LINE2);
      expect(system(r)).toContain(
        "The sandbox's network reaches only these sites: github.com, pypi.org. Other sites and local addresses are " +
          "refused, and only the user can add a site.",
      );
    });

    it("with no list it prints line 2 and starts, and the prompt says no site is allowed", async () => {
      const r = await copyRun("ok", false, {}, ["--network", "sites"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("done\n");
      const lines = r.stderr.trimEnd().split("\n");
      expect(lines[2]).toMatch(/^Sandbox: copy of .+, network sites \(0\), limits /);
      expect(lines[3]).toBe(LINE2);
      expect(system(r)).toContain(
        "The sandbox's network allows no sites, so shell commands cannot reach the web; only the user can add a site.",
      );
    });

    it("a failed check ends with line 8 and exit 1, and removes what it made", async () => {
      const log = logged();
      const settings = JSON.stringify({ allowedSites: ["github.com"] });
      const r = await copyRun("sites-leak", false, { ...homeWith(settings), ...log.env }, ["--network", "sites"]);
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(
        "The sandbox's allowed sites cannot be held on this machine: the box connected straight to an outside " +
          "address. Use --network off or --network on.\n",
      );
      expect(r.stderr).not.toContain("Left in Docker");
      expect(r.sent).toEqual([]); // the lead was never asked
      const calls = log.calls();
      const network = calls.find((c) => c[0] === "network" && c[1] === "create")!.at(-1)!;
      const proxyRun = calls.find((c) => c[0] === "run" && c.includes("/proxy/proxy.cjs"))!;
      const proxy = proxyRun[proxyRun.indexOf("--name") + 1]!;
      const folder = proxyRun[proxyRun.indexOf("-v") + 1]!.replace(/:\/proxy:ro$/, "");
      const after = calls.slice(calls.findIndex((c) => c[0] === "exec" && c[1] === "-i"));
      const removals = [["rm", "-f", "b0x"], ["rm", "-f", proxy], ["network", "rm", network]];
      expect(after).toEqual(expect.arrayContaining(removals));
      expect(existsSync(folder)).toBe(false);
      expect(readdirSync(r.copies)).toEqual([]);
    });

    // The window, with the stand-in terminal and the stand-in Docker both: /clear's prompt is built by the same maker
    // as each shortening's (systemAgain, cli.tsx), so it names the sites as the launch's did.
    it("in the window, the prompt after /clear names the sites too", async () => {
      const top = realpathSync.native(tempDir("tachi-cli-e2e-"));
      const proj = path.join(top, "proj");
      mkdirSync(proj);
      const prompts: string[] = [];
      const server = http.createServer((req, res) => {
        let asked = "";
        req.setEncoding("utf8");
        req.on("data", (d: string) => (asked += d));
        req.on("end", () => {
          const body = JSON.parse(asked) as { messages: { role: string; content: string }[] };
          prompts.push(body.messages.find((m) => m.role === "system")!.content);
          const message = { role: "assistant", content: "done" };
          const choice = { index: 0, finish_reason: "stop", message };
          const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
          const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.close();
        server.closeAllConnections();
      });
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      // Search off, as windowLater has it (release 11 plan, step 16).
      const settings = homeWith(JSON.stringify({ network: "sites", allowedSites: ["github.com"], search: false }));
      // With the recording stand-in (cleanup plan, step 14d).
      const record = path.join(top, "loaded.txt");
      const env = { cwd: proj, TACHI_DATA_DIR: path.join(top, "data"), OPENAI_API_KEY: "x", OPENAI_BASE_URL: url, TACHI_TEST_LOADED: record };
      // Memory off, as windowLater has it (8d plan, step 27).
      const flags = ["--lead", "openai:lead", "--sandbox", "copy", "--no-memory"];
      const { argv, options } = launch([...flags, { ...env, ...settings }]);
      // Both before the program; the terminal's variables as windowLater gives them.
      for (const hook of ["terminal", "register"]) {
        argv.splice(0, 0, "--import", pathToFileURL(path.resolve(`tests/standin/${hook}.mjs`)).href);
      }
      const terminal = { CI: "0", CONTINUOUS_INTEGRATION: "0", TACHI_CLASSIC: "1", WT_SESSION: "", TACHI_TEST_STANDIN_DOCKER: "ok" };
      const child = spawn(process.execPath, argv, { ...options, env: { ...options.env, ...terminal } });
      stopAtEnd(child);
      const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.resume();
      // Each line typed, then Enter as a key of its own, as windowLater's exit types /exit.
      const type = async (text: string) => {
        child.stdin.write(text);
        await new Promise((resolve) => setTimeout(resolve, 200));
        child.stdin.write("\r");
      };
      const WAIT = { timeout: 15_000 };
      // The window may wrap the launch line at any space, so its spaces and line ends are read as one.
      await vi.waitFor(() => expect(stdout.replace(/\s+/g, " ")).toContain("network sites (1)"), WAIT);
      await type("hi");
      await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);
      await type("/clear");
      await type("hi");
      await vi.waitFor(() => expect(prompts).toHaveLength(2), WAIT);
      await type("/exit");
      expect(await closed).toBe(0);
      const line7 =
        "The sandbox's network reaches only these sites: github.com. Other sites and local addresses are refused, " +
        "and only the user can add a site.";
      for (const prompt of prompts) expect(prompt).toContain(line7);
      // The window too runs this run's build, with the stand-in in place of the build's Docker (cleanup plan, step 14d).
      const loaded = fromTheBuild(record);
      expect(loaded).toContain(pathToFileURL(path.resolve("tests/standin/docker.mjs")).href);
      expect(loaded).toContain(new URL("sandbox/docker.js", BUILD_URL).href);
    });

    // The servers get the list too: a remote server at a listed name starts, and its checked request is refused, as
    // the name is this computer's own (its addresses read at the launch), before any connection. Unlisted, it would
    // stay off and say nothing. A computer's name the list cannot hold (an underscore, say) skips the case.
    const name = hostname().toLowerCase();
    it.skipIf(!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name))(
      "a remote server at a listed name starts, and its request to a local address is refused",
      async () => {
        const far = { type: "http", url: `https://${name}/mcp` };
        const settings = JSON.stringify({ network: "sites", allowedSites: [name], mcpServers: { far } });
        const r = await copyRun("ok", false, homeWith(settings));
        expect(r.code).toBe(0);
        expect(r.stderr).toContain(`\nmcp: MCP server far failed to start: ${name}:443 points at a local address\n`);
      },
    );

    it("says once that the host servers are off with the allowed sites", async () => {
      const tv = { command: "node", args: ["server.js"], host: true };
      const settings = JSON.stringify({ network: "sites", mcpServers: { tv } });
      const r = await copyRun("ok", false, homeWith(settings));
      expect(r.code).toBe(0);
      const line = 'note: MCP servers marked "host" are off: the sandbox\'s network is limited to its allowed sites.';
      expect(r.stderr.split("\n").filter((l) => l.includes("MCP"))).toEqual([line]);
    });
  });
});

// Release 12c plan, step 18: the hand-off to Claude Code through a whole launch. The lead is a stand-in for OpenAI's
// chat completions served here, which calls delegate with `worker`, then answers, keeping each request, so a case reads
// the tool result the lead was given in its next request (W101 is there, not in the printed answer, the lead's own
// reply). In auto mode the judge, openai:judge, is the same stand-in, and approves. `claude` is the stand-in
// (tests/standin/claude.mjs), given by the stand-in finder on the host, or run by the stand-in Docker's "claude-box"
// mode for a `docker exec` of `claude` in a box (tests/standin/docker.mjs). Both stand-ins are registered with --import
// of register.mjs, PATH is an empty folder and the home and data folder are the test's own, so no case can reach a real
// `claude` or a real Docker. Each start of the stand-in `claude` is a line of its log (TACHI_TEST_STANDIN_CLAUDE_LOG),
// with its arguments and the names of its variables; each Docker call is a line of the Docker stand-in's
// (TACHI_TEST_STANDIN_LOG).
describe("tachi handing a task to Claude Code, with the stand-in claude and Docker", { timeout: 60_000 }, () => {
  const KEY = "made-up-key-for-the-claude-stand-in"; // FAKE_KEY in tests/standin/claude.mjs
  const TASK = "Read notes.txt and say what it holds";
  const AUTH = ["auth", "status", "--json"];
  // A run's options (src/workers/claudeArgs.ts, runArgs), for its tools and the money cap.
  const run = (tools: string, cap: string[] = []) => [
    "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--restricted",
    "--strict-mcp-config", "--permission-prompts", "none", "--tools", tools, "--allowed-tools", tools, ...cap, "--", TASK,
  ];
  // The names the worker never inherits but its key (src/workers/claudeEnv.ts), each given a made-up value at the
  // launch.
  const OTHERS = {
    ANTHROPIC_AUTH_TOKEN: "made-up", CLAUDE_CODE_OAUTH_TOKEN: "made-up", ANTHROPIC_BASE_URL: "http://made-up.invalid",
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_USE_FOUNDRY: "1",
  };
  type Started = { args: string[]; cwd: string; env: string[]; fakeKey: "yes" | "no" };
  // What Node adds on Windows to any child's environment that lacks them (libuv), from its own: seen 2026-12-18 with a
  // child given one variable alone. Elsewhere it adds none.
  const ADDED = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
  const own = (s: Started) => s.env.filter((name) => process.platform !== "win32" || !ADDED.includes(name));
  // The lead's requests are the ones offering delegate; a subagent's would not.
  const isLead = (s: Sent) => s.model === "lead" && (s.tools ?? []).some((t) => t.function.name === "delegate");
  type Sent = { model: string; messages: { role: string; content: string | null }[]; tools?: { function: { name: string } }[] };

  // `call`: the delegate call's input, whose worker is the launch's --workers; `flags`: the launch's own besides the
  // lead's; `env`: its variables besides; `login`: a made-up login file in the test's home.
  async function handOff(o: { call: Record<string, unknown>; flags: string[]; env?: Record<string, string>; login?: boolean }) {
    const top = realpathSync.native(tempDir("tachi-cli-claude-"));
    const proj = path.join(top, "proj");
    const empty = path.join(top, "empty");
    mkdirSync(proj);
    mkdirSync(empty);
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    const claudeLog = path.join(top, "claude.jsonl");
    const dockerLog = path.join(top, "docker.jsonl");
    const sent: Sent[] = [];
    const server = http.createServer((req, res) => {
      let asked = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (asked += d));
      req.on("end", () => {
        const body = JSON.parse(asked) as Sent;
        sent.push(body);
        const fn = { name: "delegate", arguments: JSON.stringify(o.call) };
        // The lead's first request calls delegate; the judge approves; anything else (the lead's next, whose tool
        // result a note of the limits may follow) answers.
        const message =
          body.model === "judge" ? { role: "assistant", content: '{"allow": true}' }
          : isLead(body) && !body.messages.some((m) => m.role === "tool")
            ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: fn }] }
            : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: "tool_calls" in message ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const answer = { id: "r", object: "chat.completion", created: 0, model: body.model, choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      server.close();
      server.closeAllConnections();
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const env = {
      cwd: proj, PATH: empty, Path: empty, TACHI_DATA_DIR: path.join(top, "data"), OPENAI_API_KEY: "x",
      OPENAI_BASE_URL: url, TACHI_TEST_STANDIN_CLAUDE_LOG: claudeLog, TACHI_TEST_STANDIN_LOG: dockerLog, ...o.env,
    };
    // Memory off, as copyRun has it.
    const flags = ["--lead", "openai:lead", "--no-memory", "--workers", String(o.call.worker), ...o.flags];
    const { argv, options } = launch([...flags, "-p", "hi", env]);
    argv.splice(0, 0, "--import", pathToFileURL(path.resolve("tests/standin/register.mjs")).href); // before the program
    const login = path.join(options.env.HOME, ".claude", ".credentials.json");
    if (o.login) {
      mkdirSync(path.dirname(login));
      writeFileSync(login, '{"made-up": true}\n');
    }
    const child = spawn(process.execPath, argv, options);
    stopAtEnd(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.stdin.end();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l)) : []);
    const leads = sent.filter(isLead);
    // The tool result the lead was given, in its request after the call.
    const result = leads.at(-1)!.messages.findLast((m) => m.role === "tool");
    const calls: string[][] = lines(dockerLog);
    // The Docker calls that ran `claude` in a box (argvInGroup, src/sandbox/executor.ts).
    const inBox = calls.filter((c) => c[0] === "exec" && c[c.indexOf("--") + 1] === "claude");
    return {
      code, stdout, stderr, sent, result, proj, login, calls, inBox, dockerLog,
      started: lines(claudeLog) as Started[], judged: sent.filter((s) => s.model === "judge").length,
    };
  }

  const auto = ["--mode", "auto", "--judge", "openai:judge"];
  const look = { description: "look at the notes", task: TASK };
  const box = ["--sandbox", "copy", "--mode", "never", "--network", "on"];

  it("(1) with the sandbox off, in auto mode, a reader on the Claude plan signs in and runs once on the host, and the " +
    "lead's tool result ends with W101a", async () => {
    const r = await handOff({ call: { ...look, worker: "claude-code" }, flags: auto });
    expect([r.code, r.stdout, r.judged]).toEqual([0, "done\n", 1]);
    expect(r.started.map((s) => [s.args, s.cwd])).toEqual([[AUTH, r.proj], [run("Read,Glob,Grep"), r.proj]]);
    expect(r.calls).toEqual([]);
    expect(r.result).toMatchObject({ role: "tool" });
    expect(r.result!.content).toMatch(/^hello\n\[Claude Code · (<1s|\d+s) · on the Claude plan; list price \$0\.00, not a charge\]$/);
  });

  it("(2) in the copy sandbox, in never mode, a reader on the Claude plan signs in and runs through docker exec with " +
    "no key, the login file mounted read-only, and no claude outside Docker", async () => {
    const r = await handOff({
      call: { ...look, worker: "claude-code" }, flags: box, login: true, env: { TACHI_TEST_STANDIN_DOCKER: "claude-box" },
    });
    expect(r.code).toBe(0);
    expect(r.started.map((s) => s.args)).toEqual([AUTH, run("Read,Glob,Grep")]);
    // Each start came through a docker exec of `claude` with its arguments, with only the stand-in's own switches.
    expect(r.inBox.map((c) => c.slice(c.indexOf("--") + 2))).toEqual(r.started.map((s) => s.args));
    expect(r.started.map((s) => [own(s), s.fakeKey])).toEqual([[["TACHI_TEST_STANDIN_CLAUDE_LOG"], "no"], [["TACHI_TEST_STANDIN_CLAUDE_LOG"], "no"]]);
    for (const c of r.inBox) {
      expect(c.slice(0, c.indexOf("bash"))).toEqual(["exec", "-w", "/work", "b0x"]);
      expect(c.slice(c.indexOf("env") + 1, c.indexOf("--"))).toEqual(["ANTHROPIC_API_KEY", ...Object.keys(OTHERS)].flatMap((name) => ["-u", name]));
    }
    const boxRun = r.calls.find((c) => c[0] === "run" && c.includes(`${r.login}:/tmp/.claude/.credentials.json:ro`));
    expect(boxRun).toBeDefined();
  });

  it("(3) in the same box, the key form gets the test's key by name alone and none of the other sign-in variables",
    async () => {
      const r = await handOff({
        call: { ...look, worker: "claude-code-api" }, flags: box,
        env: { TACHI_TEST_STANDIN_DOCKER: "claude-box", TACHI_TEST_STANDIN_CLAUDE: "auth-api-key", ANTHROPIC_API_KEY: KEY, ...OTHERS },
      });
      expect(r.code).toBe(0);
      expect(r.started.map((s) => s.args)).toEqual([AUTH, run("Read,Glob,Grep")]);
      const names = ["ANTHROPIC_API_KEY", "TACHI_TEST_STANDIN_CLAUDE", "TACHI_TEST_STANDIN_CLAUDE_LOG"];
      expect(r.started.map((s) => [own(s), s.fakeKey])).toEqual([[names, "yes"], [names, "yes"]]);
      expect(r.inBox).toHaveLength(2);
      for (const c of r.inBox) {
        expect(c.slice(0, c.indexOf("bash"))).toEqual(["exec", "-w", "/work", "-e", "ANTHROPIC_API_KEY", "b0x"]);
        expect(c.slice(c.indexOf("env") + 1, c.indexOf("--"))).toEqual(Object.keys(OTHERS).flatMap((name) => ["-u", name]));
      }
      expect(readFileSync(r.dockerLog, "utf8")).not.toContain(KEY); // never among Docker's arguments
      expect(r.calls.some((c) => c.some((a) => a.endsWith(":/tmp/.claude/.credentials.json:ro")))).toBe(false);
    });

  it("(4) with the program not found, W98c is the lead's tool result, marked as an error, and the run ends normally",
    async () => {
      const r = await handOff({ call: { ...look, worker: "claude-code" }, flags: auto, env: { TACHI_TEST_STANDIN_CLAUDE_MISSING: "1" } });
      expect([r.code, r.stdout, r.judged]).toEqual([0, "done\n", 0]);
      expect(r.result).toMatchObject({ role: "tool", content: "Error: Not handed to Claude Code: the claude program was not found on PATH." });
      expect(r.started).toEqual([]);
    });

  it("(5) with -p in ask mode, refuses the hand-off with the existing words and starts nothing", async () => {
    const r = await handOff({ call: { ...look, worker: "claude-code" }, flags: [] });
    expect(r.result).toMatchObject({
      role: "tool", content: "Error: Not allowed in -p mode, where nobody can approve it: hand a task to Claude Code: look at the notes",
    });
    expect(r.started).toEqual([]);
  });

  it("(6) with a wrong sign-in, the not-started line with W99b is the lead's tool result, marked as an error", async () => {
    const r = await handOff({ call: { ...look, worker: "claude-code" }, flags: auto, env: { TACHI_TEST_STANDIN_CLAUDE: "auth-api-key" } });
    expect([r.code, r.stdout]).toEqual([0, "done\n"]);
    expect(r.result).toMatchObject({
      role: "tool", content: "Error: t1 was not started: Claude Code would sign in with api_key, not the Claude plan.",
    });
    expect(r.started.map((s) => s.args)).toEqual([AUTH]);
  });

  it("(7) the key form with --max-cost and --max-time ends the lead's tool result with W101c, the stand-in's cost",
    async () => {
      const r = await handOff({
        call: { ...look, worker: "claude-code-api" }, flags: [...auto, "--max-cost", "1", "--max-time", "1h"],
        env: { TACHI_TEST_STANDIN_CLAUDE: "auth-api-key", ANTHROPIC_API_KEY: KEY },
      });
      expect([r.code, r.stdout]).toEqual([0, "done\n"]);
      expect(r.started.map((s) => [s.args, s.fakeKey])).toEqual([[AUTH, "yes"], [run("Read,Glob,Grep", ["--max-budget-usd", "1"]), "yes"]]);
      expect(r.result!.content).toMatch(/^hello\n\[Claude Code on the API key · (<1s|\d+s) · cost \$0\.00\]$/);
    });

  // The sign-in check answers as the API key's (TACHI_TEST_STANDIN_CLAUDE_AUTH) and the run exits with no result. The
  // limit reached refuses the lead's next request, so the lead is sent nothing more; the run ends with the limit's
  // code.
  it("(7) the key form with --max-cost and --max-time, the cost lost: the whole sum set aside is counted, the cost " +
    "limit is reached, and -p's totals hold W108", async () => {
    const r = await handOff({
      call: { ...look, worker: "claude-code-api" }, flags: [...auto, "--max-cost", "1", "--max-time", "1h"],
      env: { TACHI_TEST_STANDIN_CLAUDE_AUTH: "auth-api-key", TACHI_TEST_STANDIN_CLAUDE: "no-result", ANTHROPIC_API_KEY: KEY },
    });
    expect(r.started.map((s) => [s.args, s.fakeKey])).toEqual([[AUTH, "yes"], [run("Read,Glob,Grep", ["--max-budget-usd", "1"]), "yes"]]);
    expect([r.code, r.stdout, r.result]).toEqual([3, "", undefined]);
    expect(r.stderr).toBe(
      "The cost limit ran out: $1.00 of $1.00.\nTime: <1m of 1h, 1h left (working time)\nRequests: 2, no limit\n" +
        "Cost: $1.00 confirmed of $1.00, $0.00 left, and 2 requests whose charge was not reported, with $1.00 counted for " +
        "t1, whose cost was not reported\n",
    );
  });

  // Answers.md, answers 45 and 46: a key task whose run finishes with a cost that cannot be read (the stand-in's
  // cost-not-number) ends its answer with W101d. The whole sum set aside is counted, which reaches the cost limit, so
  // the lead is sent no next request; W101d is the tool result the saved session records for the lead.
  it("(7) the key form with --max-cost and --max-time, a finished run whose cost cannot be read: the lead's tool " +
    "result, as saved, ends with W101d", async () => {
    const r = await handOff({
      call: { ...look, worker: "claude-code-api" }, flags: [...auto, "--max-cost", "1", "--max-time", "1h"],
      env: { TACHI_TEST_STANDIN_CLAUDE_AUTH: "auth-api-key", TACHI_TEST_STANDIN_CLAUDE: "cost-not-number", ANTHROPIC_API_KEY: KEY },
    });
    expect(r.started.map((s) => s.args)).toEqual([AUTH, run("Read,Glob,Grep", ["--max-budget-usd", "1"])]);
    expect([r.code, r.stdout, r.result, r.sent.filter(isLead).length]).toEqual([3, "", undefined, 1]);
    expect(r.stderr.trimEnd().split("\n").at(-1)).toBe(
      "Cost: $1.00 confirmed of $1.00, $0.00 left, and 2 requests whose charge was not reported, with $1.00 counted for " +
        "t1, whose cost was not reported",
    );
    const dir = sessionsDir(r.proj, path.join(path.dirname(r.proj), "data"));
    const [file, ...more] = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
    expect(more).toEqual([]);
    const read = readTranscript(path.join(dir, file!), sessionPaths(dir, path.basename(file!, ".jsonl")).pictures);
    if ("problem" in read) throw new Error(read.problem);
    const results = read.messages.flatMap((m) => m.parts.filter((p) => p.type === "tool_result"));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ callId: "c1", isError: false });
    expect((results[0] as { output: string }).output).toMatch(
      /^hello\n\[Claude Code on the API key · (<1s|\d+s) · cost not reported; the \$1\.00 set aside for it counts as spent\]$/,
    );
  });
});

// Task 21: `tachi review` run as the real command, with no terminal, so the list and what refuses without one; opening and
// discarding are tested in-process (tests/sandbox/copies.test.ts), and with real Docker (tests/sandbox/copy.test.ts).
// Nothing here reaches a real Docker: listing or opening a copy asks the stand-in (register.mjs), and the rest stop before.
describe("tachi review", { timeout: 15_000 }, () => {
  // A data folder holding one copy, s1, of a made-up project, made by hand as the snapshot leaves one, and none private.
  function dataWithCopy() {
    const top = realpathSync.native(tempDir("tachi-cli-review-"));
    const data = path.join(top, "data");
    const folder = path.join(data, "copies", "s1");
    for (const sub of ["base", "work"]) mkdirSync(path.join(folder, sub), { recursive: true });
    const manifest = { session: "s1", pid: 0, root: path.join(top, "project"), at: "2026-11-05T03:04:00.000Z", entries: {}, leftOut: [] };
    writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(path.join(folder, "work", "new.txt"), "made-up text\n");
    return { data, folder, root: manifest.root };
  }

  it("says when no copies are waiting", () => {
    const top = tempDir("tachi-cli-review-");
    const r = tachi("review", { TACHI_DATA_DIR: path.join(top, "data") });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("No copies are waiting.\n");
  });

  it("lists the copies waiting", () => {
    const w = dataWithCopy();
    const r = reviewList(w.data);
    expect(r.code).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("Copies waiting for review (tachi review <name> opens one):");
    const d = new Date("2026-11-05T03:04:00.000Z"); // the manifest's, in this machine's time, as the child's
    const two = (n: number) => String(n).padStart(2, "0");
    const time = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
    expect(lines[1]).toBe(`  s1  ${w.root}  ${time}  1 change`);
  });

  // Cleanup plan, step 14a: the review is drawn by screen code loaded only when it is (cli.tsx, screens). With a terminal,
  // the stand-in one (screenLater), and Docker the stand-in (register.mjs), which lists no box, `tachi review s1` opens it;
  // `l` leaves the copy for later. 60 s and a 15 s wait, as the window's cases in "tachi's MCP servers" have.
  it("draws the review it opens, and leaves the copy for later", { timeout: 60_000 }, async () => {
    const w = dataWithCopy();
    const s = screenLater(["review", "s1", { TACHI_DATA_DIR: w.data }], ["tests/standin/register.mjs"]);
    await vi.waitFor(() => expect(stripVTControlCharacters(s.stdout())).toContain("Review the copy's changes: 1 file."), { timeout: 15_000 });
    s.write("l");
    expect(await s.closed()).toBe(0);
    expect(s.stdout()).toContain("The copy is kept; tachi review s1 opens it again.\n");
    expect(existsSync(path.join(w.folder, "manifest.json"))).toBe(true);
  });

  // Release 12b plan, step 32 (answer 116, finding 3): a writer's kept copy opens on the read-only changes screen, drawn
  // through cli.tsx's `open` and draw.tsx's drawReview, whose head names only the keys that work there; `a` (apply on copy
  // mode's screen) applies nothing; q leaves it, and the merge question is asked after, on the normal screen.
  it("draws a writer's kept copy read-only, applying nothing, then asks the merge question", { timeout: 60_000 }, async () => {
    const top = realpathSync.native(tempDir("tachi-cli-review-"));
    const data = path.join(top, "data");
    const root = path.join(top, "project");
    const folder = path.join(data, "writers", "s1", "t2");
    for (const sub of ["base", "work"]) mkdirSync(path.join(folder, sub), { recursive: true });
    mkdirSync(root);
    const manifest = { session: "s1", pid: 0, root, at: "2026-11-05T03:04:00.000Z", entries: {}, leftOut: [] };
    writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    writeFileSync(path.join(folder, "record.json"), JSON.stringify({ id: "t2", description: "fix it", pid: 0, to: root }));
    writeFileSync(path.join(folder, "work", "new.txt"), "made-up text\n");
    const s = screenLater(["review", "s1/t2", { TACHI_DATA_DIR: data }], ["tests/standin/register.mjs"]);
    await vi.waitFor(() => expect(stripVTControlCharacters(s.stdout())).toContain("Review the copy's changes: 1 file. Enter diff · q Esc back"), { timeout: 15_000 });
    expect(stripVTControlCharacters(s.stdout())).not.toContain("keep/skip");
    s.write("a");
    await new Promise((resolve) => setTimeout(resolve, 200));
    s.write("q");
    await vi.waitFor(() => expect(s.stdout()).toContain(`Merge this 1 change into ${root}? [y/n]`), { timeout: 15_000 });
    s.write("n");
    expect(await s.closed()).toBe(0);
    expect(s.stdout()).toContain("The copy is kept; tachi review s1/t2 opens it again.\n");
    expect(existsSync(path.join(root, "new.txt"))).toBe(false);
    expect(existsSync(path.join(folder, "manifest.json"))).toBe(true);
  });

  it("names a copy that is not waiting", () => {
    const w = dataWithCopy();
    const r = tachi("review", "s2", { TACHI_DATA_DIR: w.data });
    expect(r.code).toBe(1);
    expect(r.stderr.trim()).toBe("No copy named s2 is waiting; tachi review lists them.");
  });

  it("opens and discards nothing without a terminal, saying why", () => {
    const w = dataWithCopy();
    for (const args of [["s1"], ["s1", "--discard"]]) {
      const r = tachi("review", ...args, { TACHI_DATA_DIR: w.data });
      expect(r.code).toBe(1);
      expect(r.stderr.trim()).toBe("tachi review s1 needs a terminal; with none, nothing is applied or discarded.");
      expect(existsSync(path.join(w.folder, "manifest.json"))).toBe(true);
    }
  });

  it("explains its usage", () => {
    const r = tachi("review", "s1", "--all");
    expect(r.code).toBe(1);
    expect(r.stderr.trim()).toBe("Usage: tachi review [<name> [--discard]]");
  });
});

// From Task 14's review: the write tools look at /work paths in the box, so the hooks folders and settings files git's
// settings name inside the project are given as the box sees them; those outside it the box cannot reach.
describe("boxProtection", () => {
  it("gives the project's protected paths as /work paths, leaving out those outside it", () => {
    const root = realpathSync.native(tempDir("tachi-cli-prot-"));
    const p = { hooks: [path.join(root, ".husky", "_"), path.join(tmpdir(), "elsewhere-hooks")], files: [path.join(root, "team.gitconfig")] };
    expect(boxProtection(root, p)).toEqual({ hooks: ["/work/.husky/_"], files: ["/work/team.gitconfig"] });
  });
});

// 8d plan, step 27: long-term memory at the launch, the resume and the exit, in whole launches against the stand-ins
// only (tests/standin/memory.mjs, through register.mjs): the stand-in uv, the stand-in Python and MemPalace as the hub
// (tests/memory/standin.mjs), a model served here, and the lead a stand-in for OpenAI's chat completions served here.
// Every home, AppData folder, data folder and PATH is in the case's own folder; PATH holds only an empty file named as
// uv, which nothing runs, so the launch finds uv there. No real hub, uv, Python, MemPalace or model is reached.
describe("tachi's long-term memory", { timeout: 90_000 }, () => {
  const WAIT = { timeout: 30_000, interval: 50 };
  const STANDIN = path.resolve("tests/memory/standin.mjs");
  const UV = path.resolve("tests/standin/uv.mjs");
  const QUESTION =
    "Long-term memory: Tachikoma can remember your conversations and lessons using MemPalace. Setting it up " +
    "downloads MemPalace 3.12.0 and its packages (about 230 MB) into Tachikoma's own folder. Set it up now? " +
    "[y] Yes  [n] Not now  [d] Don't ask again ";
  const SETTING_UP = "Setting up long-term memory in the background.";
  const SET_UP = "Long-term memory is set up. Its tools join at the next launch.";
  const STAYS_OFF = "Long-term memory stays off. /memory setup sets it up later.";
  const MODEL_BYTES = Buffer.from("a made-up model archive, for the launch's tests\n".repeat(1_000));
  const VERSION: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
  const TOOLS = ["memory_search", "memory_save", "record_lesson"];
  // As tests/memory/memory.test.ts's stand-in Python: the hub (`-m mempalace.mcp_server`) and the supervisor's helper,
  // told by control.json in TACHI_TEST_HUB's folder, else step 19's stand-in Python. The hub records each call it
  // receives in calls-<its pid>.jsonl in the control's `calls` folder, each with its time, as its start's line has,
  // and takes the control's `args` too.
  const PYTHON = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const [file, ...rest] = process.argv.slice(2);
process.argv = [process.argv[0], file, ...rest];
const helper = rest[1] === "-c" && (rest[3] === "start" || rest[3] === "stop");
if (!helper && !rest.includes("mempalace.mcp_server")) {
  import(pathToFileURL(process.env.TACHI_TEST_UV_SCRIPT).href);
} else {
  const dir = process.env.TACHI_TEST_HUB;
  const controlFile = path.join(dir, "control.json");
  const c = JSON.parse(fs.readFileSync(controlFile, "utf8"));
  const startOf = (pid) => path.join(dir, "start-" + pid);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  };
  const startTime = (pid) => (!alive(pid) ? null : fs.existsSync(startOf(pid)) ? fs.readFileSync(startOf(pid), "utf8") :
    "another program's");
  if (helper) {
    const [op, p, want, ms] = rest.slice(3);
    const pid = Number(p);
    const say = (t) => process.stdout.write(t + "\n");
    const st = startTime(pid);
    if (op === "start") say(st ?? "gone");
    else if (st === null) say("gone");
    else if (st !== want) say("differs");
    else {
      process.kill(pid);
      const began = Date.now();
      const wait = () => {
        if (!alive(pid)) say("stopped " + (Date.now() - began) + " " + pid);
        else if (Date.now() - began > Number(ms)) say("running " + (Date.now() - began) + " " + pid);
        else setTimeout(wait, 10);
      };
      wait();
    }
  } else {
    fs.appendFileSync(c.record, JSON.stringify({ hub: { args: rest, pid: process.pid }, at: Date.now() }) + "\n");
    fs.writeFileSync(startOf(process.pid), String(Date.now()) + "-" + String(process.hrtime.bigint()));
    setInterval(() => {
      if (!fs.existsSync(controlFile)) process.exit(0);
      fs.writeFileSync(path.join(dir, "alive-" + process.pid), String(Date.now())); // the last time it was alive
    }, 100);
    (async () => {
      while (c.hold && !fs.existsSync(c.hold)) await new Promise((r) => setTimeout(r, 20));
      if (c.exit !== undefined) process.exit(c.exit);
      // Each line of the stand-in's own record is given the time it was written, for when this hub served.
      const calls = path.join(c.calls, "calls-" + process.pid + ".jsonl");
      const append = fs.appendFileSync;
      fs.appendFileSync = (f, d, ...more) =>
        append(f, f === calls ? d.replace(/}\n$/, ',"at":' + Date.now() + "}\n") : d, ...more);
      process.argv.push("--record", calls, ...(c.args ?? []));
      await import(pathToFileURL(c.standin).href);
    })();
  }
}
`;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const jsonLines = (file: string) =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  type Call = { name: string; arguments: Record<string, string> };

  // A case: its folders, the hub's control, the model and lead stand-ins, and its launches. `ready`: Tachikoma's own
  // environment is set up already; `uv`: false for none on PATH; `holdUv`: the stand-in uv waits for a file the case
  // makes with `releaseUv`; `holdLesson`: the lesson requests wait for `releaseLessons`; `memory`: more for
  // TACHI_TEST_MEMORY.
  async function memoryCase(o: {
    ready?: boolean;
    uv?: boolean;
    settings?: object;
    control?: object;
    holdUv?: boolean;
    holdLesson?: boolean;
    memory?: object;
    upFirst?: "connected";
  } = {}) {
    const top = realpathSync.native(tempDir("tachi-cli-memory-"));
    const proj = path.join(top, "proj");
    const home = path.join(top, "home");
    const bin = path.join(top, "bin");
    const hub = path.join(top, "hub");
    const calls = path.join(top, "calls");
    for (const dir of [proj, path.join(home, ".tachikoma"), bin, hub, calls]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(proj, "notes.txt"), "made-up notes\n");
    // Search by meaning off, unless the case says (release 11 plan, step 16): it is not what these cases are about, and
    // its own question and no-uv line would come with memory's.
    writeFileSync(path.join(home, ".tachikoma", "settings.json"), JSON.stringify({ search: false, ...o.settings }));
    const uvName = process.platform === "win32" ? "uv.exe" : "uv";
    if (o.uv !== false) writeFileSync(path.join(bin, uvName), "", { mode: 0o755 });
    const data = path.join(top, "data", "tachikoma");
    const paths = memoryPaths(data);
    if (o.ready) {
      mkdirSync(paths.env, { recursive: true });
      writeFileSync(readyFile(paths), JSON.stringify({ mempalace: "3.12.0" }));
    }
    const record = path.join(hub, "record.jsonl");
    const controlFile = path.join(hub, "control.json");
    const control = (c: object = {}) =>
      writeFileSync(controlFile, JSON.stringify({ record, standin: STANDIN, calls, ...c }));
    control(o.control);
    const python = path.join(top, "python.cjs");
    writeFileSync(python, PYTHON);
    const uvRecord = path.join(top, "uv.jsonl");
    const uvHold = path.join(top, "uv-go");
    const model = http.createServer((_req, res) =>
      res.writeHead(200, { "content-length": MODEL_BYTES.length }).end(MODEL_BYTES),
    );
    // The lead: a turn whose prompt holds FUMBLE reads a file that is not there, then one that is, then says "done";
    // any other turn says "done" at once. A lesson request is counted, and answered at once or once released; an offer
    // of a skill's is counted and answered "none" (release 10 plan, step 22b).
    const sent: { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] }[] = [];
    let lessonAsks = 0;
    let offerAsks = 0;
    const heldLessons: (() => void)[] = [];
    let lessonsGo = !o.holdLesson;
    const answer = (res: http.ServerResponse, message: object) => {
      const finish = "tool_calls" in message ? "tool_calls" : "stop";
      const choice = { index: 0, finish_reason: finish, message: { role: "assistant", ...message } };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      const body = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    const call = (id: string, file: string) => {
      const fn = { name: "read_file", arguments: JSON.stringify({ path: file }) };
      return { content: null, tool_calls: [{ id, type: "function", function: fn }] };
    };
    const lead = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", () => {
        const asked = JSON.parse(body);
        if (JSON.stringify(asked.messages).includes(LESSON_REQUEST.slice(0, 40))) {
          lessonAsks++;
          const go = () => answer(res, { content: "A made-up lesson: read notes.txt, not missing.txt." });
          if (lessonsGo) go();
          else heldLessons.push(go);
          return;
        }
        if (JSON.stringify(asked.messages).includes(OFFER_REQUEST.slice(0, 40))) {
          offerAsks++;
          return void answer(res, { content: "none" });
        }
        sent.push(asked);
        if (o.upFirst && !up) return void waiting.push(() => reply(asked, res));
        reply(asked, res);
      });
    });
    // With `upFirst`, the lead answers nothing until the hub has said which storage it uses, and a second more, so the
    // run's turn ends with memory on: for the lesson ask, which goes only while memory is on.
    let up = false;
    const waiting: (() => void)[] = [];
    const poll = setInterval(() => {
      if (!o.upFirst) return void clearInterval(poll);
      if (!callsMade().some((c) => c.name === "mempalace_status")) return;
      clearInterval(poll);
      setTimeout(() => {
        up = true;
        for (const go of waiting.splice(0)) go();
      }, 1_000);
    }, 50);
    onTestFinished(() => clearInterval(poll));
    // The typed prompt, not the newest user entry: with a limit set, the model's limits after tool results come as a
    // user entry of their own (release 12a plan, step 25), so the results are counted after the prompt.
    const reply = (asked: { messages: { role: string; content: unknown }[] }, res: http.ServerResponse) => {
      const at = asked.messages.findLastIndex((m) => m.role === "user" && JSON.stringify(m.content ?? "").includes("FUMBLE"));
      const results = asked.messages.slice(at + 1).filter((m) => m.role === "tool").length;
      const fumble = at >= 0;
      if (fumble && results === 0) answer(res, call("c1", "missing.txt"));
      else if (fumble && results === 1) answer(res, call("c2", "notes.txt"));
      else answer(res, { content: "done" });
    };
    for (const s of [model, lead]) {
      await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        s.close();
        s.closeAllConnections();
      });
    }
    const port = (s: http.Server) => (s.address() as AddressInfo).port;
    const sha256 = createHash("sha256").update(MODEL_BYTES).digest("hex");
    const given = {
      uv: UV,
      python,
      model: { url: `http://127.0.0.1:${port(model)}/onnx.tar.gz`, sha256 },
      figures: { readBack: 10_000, startRead: 10_000, stop: 10_000 },
      ...o.memory,
    };
    const env = {
      cwd: proj,
      PATH: bin,
      Path: bin,
      USERPROFILE: home,
      HOME: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      TACHI_DATA_DIR: data,
      OPENAI_API_KEY: "x",
      OPENAI_BASE_URL: `http://127.0.0.1:${port(lead)}/v1`,
      TACHI_TEST_HUB: hub,
      TACHI_TEST_UV_SCRIPT: UV,
      TACHI_TEST_UV_RECORD: uvRecord,
      ...(o.holdUv ? { TACHI_TEST_UV_HOLD: uvHold } : {}),
      TACHI_TEST_MEMORY: JSON.stringify(given),
    };
    // A launch, in the window (with the stand-in terminal) or with -p; its pid, its output and its exit code.
    const run = (window: boolean, ...args: string[]) => {
      const { argv, options } = launch(["--lead", "openai:lead", ...args, env]);
      const imports = ["tests/standin/register.mjs", ...(window ? ["tests/standin/terminal.mjs"] : [])];
      argv.splice(0, 0, ...imports.flatMap((f) => ["--import", pathToFileURL(path.resolve(f)).href])); // before the program
      const terminal = {
        CI: "0",
        CONTINUOUS_INTEGRATION: "0",
        TACHI_CLASSIC: "1",
        WT_SESSION: "",
      };
      const child = spawn(process.execPath, argv, { ...options, env: { ...options.env, ...(window ? terminal : {}) } });
      stopAtEnd(child);
      let stdout = "";
      let stderr = "";
      // When the answer's line came, as it came, for the cases that time what follows it.
      let answered: number | undefined;
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        stdout += d;
        if (answered === undefined && stdout.endsWith("done\n")) answered = Date.now();
      });
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      if (!window) child.stdin.end();
      const closed = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      const write = (keys: string) => void child.stdin.write(keys);
      // The window is drawn once its start-up box is.
      const opened = () =>
        vi.waitFor(() => expect(stripVTControlCharacters(stdout)).toContain(`Tachikoma ${VERSION}`), WAIT);
      // Words, then Enter as a key of its own, as typed (windowLater's exit).
      const type = async (words: string) => {
        if (window) await opened();
        write(words);
        await new Promise((resolve) => setTimeout(resolve, 200));
        write("\r");
      };
      const plain = () => stripVTControlCharacters(stdout);
      const exit = async () => {
        await type("/exit");
        return closed;
      };
      const answeredAt = () => answered;
      return { child, write, type, exit, closed, stdout: () => stdout, plain, stderr: () => stderr, answeredAt };
    };
    const callsMade = (): Call[] =>
      readdirSync(calls).flatMap((f) => jsonLines(path.join(calls, f)).flatMap((l) => (l.call ? [l.call] : [])));
    const added = (room?: string) =>
      callsMade().filter((c) => c.name === "mempalace_add_drawer" && (room === undefined || c.arguments.room === room));
    // When each hub that served calls was running: from its start to the later of its last call and the last time it
    // was seen alive (its stand-in Python's 100 ms check), so a hub left running after its last call still counts.
    const serving = () =>
      readdirSync(calls).flatMap((f) => {
        const lines = jsonLines(path.join(calls, f)).filter((l) => l.call);
        const pid = Number(/^calls-(\d+)\.jsonl$/.exec(f)?.[1]);
        const start = jsonLines(record).find((l) => l.hub?.pid === pid);
        const beat = path.join(hub, `alive-${pid}`);
        const seen = existsSync(beat) ? Number(readFileSync(beat, "utf8")) : 0;
        return lines.length && start ? [{ pid, from: start.at as number, to: Math.max(lines.at(-1).at, seen) }] : [];
      });
    // The calls whose connection closed before they were answered, with when.
    const dropped = () =>
      readdirSync(calls).flatMap((f) =>
        jsonLines(path.join(calls, f)).flatMap((l) =>
          l.dropped ? [{ name: String(l.dropped.name), at: Number(l.at) }] : [],
        ),
      );
    const hubPids = () => jsonLines(record).flatMap((l) => (l.hub ? [l.hub.pid as number] : []));
    const uvPids = () => jsonLines(uvRecord).flatMap((l) => (l.as === "uv" ? [l.pid as number] : []));
    // The stand-in hubs end once their control file is gone; the case's folder goes once they and uv have ended:
    // tempDir removes it after this clean-up, as it was registered first. A hub the stand-in helper stopped
    // (TerminateProcess) is reported gone before Windows lets go of memory/home, its working folder: refused at once
    // 100 times in 100, then held 2.8 to 8.1 ms after "gone" in 50 more (measured 2026-11-22, recorded in
    // ~/.claude/orch/Agent Harness/2026-11-19-memory-and-lessons/build-ci-fix.md), and about 170 ms for a killed
    // program in tests/hooks/run.test.ts (2026-10-31). The shared remover tries again every 50 ms for up to 2 s (the
    // user's choice, cleanup plan, step 3), in place of this hook's own retry until its 15 s. Vitest ends this wait at
    // its default hook limit of 10 s, before its 15 s, as it is given no limit of its own.
    onTestFinished(async () => {
      clearInterval(poll);
      rmSync(controlFile, { force: true });
      const began = Date.now();
      while ([...hubPids(), ...uvPids()].some(alive) && Date.now() - began < 15_000) await sleep(50);
    });
    return {
      top, proj, data, paths, env, run, sent, control, added, calls: callsMade, dropped, serving, hubPids, uvPids,
      lessonAsks: () => lessonAsks,
      offerAsks: () => offerAsks,
      releaseLessons: () => {
        lessonsGo = true;
        for (const go of heldLessons.splice(0)) go();
      },
      releaseUv: () => writeFileSync(uvHold, ""),
      sessions: () => sessionsDir(proj, data),
    };
  }
  type Case = Awaited<ReturnType<typeof memoryCase>>;
  const toolsOf = (s: Case["sent"][number]) => (s.tools ?? []).map((t) => t.function.name);
  const systemOf = (s: Case["sent"][number]) => String(s.messages[0]!.content);
  // The window's question, answered with `key`.
  const answered = async (w: ReturnType<Case["run"]>, key: string) => {
    await vi.waitFor(() => expect(w.stdout()).toContain(QUESTION), WAIT);
    w.write(key);
  };

  it("asks nothing and gives no tools and no prompt line with --no-memory or \"memory\": false", async () => {
    for (const how of [{ flag: true }, { settings: { memory: false } }]) {
      const c = await memoryCase({ ready: true, ...("settings" in how ? { settings: how.settings } : {}) });
      const w = c.run(true, ...("flag" in how ? ["--no-memory"] : []));
      await w.type("hi");
      await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
      expect(await w.exit()).toBe(0);
      expect(w.stdout()).not.toContain("Long-term memory");
      expect(toolsOf(c.sent[0]!).filter((t) => TOOLS.includes(t))).toEqual([]);
      expect(systemOf(c.sent[0]!)).not.toContain(MEMORY_LINE);
      expect(c.hubPids()).toEqual([]);
    }
  });

  it("asks nothing and says nothing of memory with -p when it is not set up", async () => {
    const c = await memoryCase();
    const p = c.run(false, "-p", "hi");
    expect(await p.closed).toBe(0);
    expect({ stdout: p.stdout(), stderr: p.stderr() }).toEqual({ stdout: "done\n", stderr: "" });
    expect(toolsOf(c.sent[0]!).filter((t) => TOOLS.includes(t))).toEqual([]);
    expect(systemOf(c.sent[0]!)).not.toContain(MEMORY_LINE);
    expect(c.uvPids()).toEqual([]);
  });

  it("saves -p's turn before it exits when memory is set up, with the tools and the prompt line", async () => {
    const c = await memoryCase({ ready: true });
    const p = c.run(false, "-p", "hi");
    expect(await p.closed).toBe(0);
    expect({ stdout: p.stdout(), stderr: p.stderr() }).toEqual({ stdout: "done\n", stderr: "" });
    expect(c.added(roomName(c.proj)).map((a) => a.arguments.content)).toEqual(["hi\n\ndone"]);
    expect(toolsOf(c.sent[0]!).filter((t) => TOOLS.includes(t))).toEqual(TOOLS);
    expect(systemOf(c.sent[0]!)).toContain(MEMORY_LINE);
    await vi.waitFor(() => expect(c.hubPids().filter(alive)).toEqual([]), WAIT); // the only window left the hub
  });

  // Cleanup plan, step 14d: the start runs this run's build, and the build's memory module is the stand-in, which takes
  // the module's other exports from that same build.
  it("runs the build, with the stand-in in place of the build's memory", async () => {
    const c = await memoryCase({ ready: true });
    const record = path.join(c.top, "loaded.txt");
    Object.assign(c.env, { TACHI_TEST_LOADED: record });
    const p = c.run(false, "-p", "hi");
    expect(await p.closed).toBe(0);
    expect(c.added(roomName(c.proj))).toHaveLength(1); // the turn was saved, through the stand-ins
    const loaded = fromTheBuild(record);
    expect(loaded).toContain(pathToFileURL(path.resolve("tests/standin/memory.mjs")).href);
    expect(loaded).toContain(new URL("memory/memory.js", BUILD_URL).href);
  });

  it("says the line without uv once, in the window, and asks nothing", async () => {
    const c = await memoryCase({ uv: false });
    const w = c.run(true);
    await w.type("hi");
    await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
    expect(await w.exit()).toBe(0);
    expect(w.stdout()).not.toContain("Long-term memory:");
    expect(w.plain().split("it needs uv, which was not found on PATH.")).toHaveLength(2);
    expect(NO_UV).toContain("it needs uv, which was not found on PATH.");
    expect(c.uvPids()).toEqual([]);
  });

  it("asks again at the next launch after \"Not now\", and leaves memory off meanwhile", async () => {
    const c = await memoryCase();
    const w = c.run(true);
    await answered(w, "n");
    await w.type("hi");
    await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
    expect(await w.exit()).toBe(0);
    expect(w.stdout()).toContain(`${QUESTION}Not now\n`);
    expect(w.stdout()).not.toContain(SETTING_UP);
    expect(c.uvPids()).toEqual([]);
    const again = c.run(true);
    await answered(again, "n");
    expect(await again.exit()).toBe(0);
  });

  it("is not asked again after \"Don't ask again\", which says how to set it up later", async () => {
    const c = await memoryCase();
    const w = c.run(true);
    await answered(w, "d");
    await vi.waitFor(() => expect(w.stdout()).toContain(`${QUESTION}Don't ask again\n${STAYS_OFF}\n`), WAIT);
    expect(await w.exit()).toBe(0);
    const again = c.run(true);
    await again.type("hi");
    await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
    expect(await again.exit()).toBe(0);
    expect(again.stdout()).not.toContain("Long-term memory");
    expect(c.uvPids()).toEqual([]);
  });

  // Q1: a set-up that ends during a conversation saves its turns at once, and gives lessons and asks for them, with the
  // tools and prompt line left for the next launch; while it is held, a turn that would ask asks nothing.
  it("sets memory up on \"Yes\" in the background, then saves the turns and asks for lessons", async () => {
    const c = await memoryCase({ holdUv: true });
    const w = c.run(true);
    await answered(w, "y");
    await vi.waitFor(() => expect(w.stdout()).toContain(`${QUESTION}Yes\n${SETTING_UP}\n`), WAIT);
    await vi.waitFor(() => expect(c.uvPids()).toHaveLength(1), WAIT);
    await w.type("please FUMBLE once");
    await vi.waitFor(() => expect(c.sent).toHaveLength(3), WAIT);
    await vi.waitFor(() => expect(w.plain()).toContain("done"), WAIT);
    expect(c.lessonAsks()).toBe(0);
    expect(existsSync(readyFile(c.paths))).toBe(false);
    c.releaseUv();
    await vi.waitFor(() => expect(w.plain()).toContain(SET_UP), WAIT);
    expect(existsSync(readyFile(c.paths))).toBe(true);
    await vi.waitFor(() => expect(c.added(roomName(c.proj))).toHaveLength(1), WAIT); // the first turn, saved at once
    await w.type("now FUMBLE twice");
    await vi.waitFor(() => expect(c.lessonAsks()).toBe(1), WAIT);
    await vi.waitFor(() => expect(c.added("lessons").map((a) => a.arguments.content)).toEqual([
      "A made-up lesson: read notes.txt, not missing.txt.",
    ]), WAIT);
    await vi.waitFor(() => expect(c.added(roomName(c.proj))).toHaveLength(2), WAIT);
    expect(await w.exit()).toBe(0);
    for (const s of c.sent) {
      expect(toolsOf(s).filter((t) => TOOLS.includes(t))).toEqual([]);
      expect(systemOf(s)).not.toContain(MEMORY_LINE);
    }
  });

  it("sends no lesson request after \"Not now\", nor in -p without memory set up", async () => {
    const c = await memoryCase();
    const w = c.run(true);
    await answered(w, "n");
    await w.type("please FUMBLE");
    await vi.waitFor(() => expect(c.sent).toHaveLength(3), WAIT);
    await vi.waitFor(() => expect(w.plain()).toContain("done"), WAIT);
    expect(await w.exit()).toBe(0);
    const p = c.run(false, "-p", "please FUMBLE");
    expect(await p.closed).toBe(0);
    expect(c.sent).toHaveLength(6);
    expect(c.lessonAsks()).toBe(0);
  });

  // Release 10 plan, step 22b: the offer of a skill is the window's, with memory off too (Q11 (a)); -p sends none. The
  // -p half is a check of the whole run only: the request is never waited for and the session's end stops it, so a
  // request sent there could miss the stand-in. That a session made as -p's sends none is shown in session.test.ts.
  it("asks the lead whether a fixed failure is worth a skill in the window, memory off, and never in -p", async () => {
    const c = await memoryCase();
    const w = c.run(true);
    await answered(w, "n");
    await w.type("please FUMBLE");
    await vi.waitFor(() => expect(c.offerAsks()).toBe(1), WAIT);
    expect(await w.exit()).toBe(0);
    expect(w.plain()).not.toContain("This could be a skill"); // its answer was "none"
    const p = c.run(false, "-p", "please FUMBLE");
    expect(await p.closed).toBe(0);
    expect(c.offerAsks()).toBe(1);
  });

  // The hub's start fails only once the run has answered, while its exit waits for the start (option A).
  it("keeps -p's exit code when memory fails after the answer, saying the line alone", async () => {
    const hold = path.join(tmpdir(), `tachi-cli-memory-hold-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(hold, { force: true }));
    const c = await memoryCase({ ready: true, control: { hold, exit: 1 } });
    const p = c.run(false, "-p", "hi");
    await vi.waitFor(() => expect(p.stdout()).toBe("done\n"), WAIT);
    await vi.waitFor(() => expect(c.hubPids()).toHaveLength(1), WAIT);
    writeFileSync(hold, "");
    expect(await p.closed).toBe(0);
    expect(p.stderr()).toBe("Memory is off: the hub did not start (exit code: 1).\n");
  });

  // The stand-in hub refuses a second copy for one palace while one serves (exit code 2, as MemPalace does), so two
  // never serve at once; one serves both, or, when the first run leaves before the second has joined, each in turn.
  it("has two launches at once on one data folder use one hub at a time, both with memory on", async () => {
    const c = await memoryCase({ ready: true });
    const [a, b] = [c.run(false, "-p", "first"), c.run(false, "-p", "second")];
    expect([await a.closed, await b.closed]).toEqual([0, 0]);
    // Each hub that served began after the one before it had stopped running.
    const served = c.serving().sort((x, y) => x.from - y.from);
    expect(served.length).toBeGreaterThan(0);
    for (const [i, hub] of served.entries()) if (i) expect(hub.from).toBeGreaterThan(served[i - 1]!.to);
    const turns = c.added(roomName(c.proj)).map((x) => x.arguments.content);
    expect(turns.sort()).toEqual(["first\n\ndone", "second\n\ndone"]);
    await vi.waitFor(() => expect(c.hubPids().filter(alive)).toEqual([]), WAIT);
  });

  it("waits in -p for a lesson request still running at the exit, which stores its lesson once", async () => {
    const c = await memoryCase({ ready: true, holdLesson: true, upFirst: "connected" });
    const p = c.run(false, "-p", "please FUMBLE");
    await vi.waitFor(() => expect(c.lessonAsks()).toBe(1), WAIT);
    await vi.waitFor(() => expect(p.stdout()).toBe("done\n"), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(p.child.exitCode).toBe(null);
    c.releaseLessons();
    expect(await p.closed).toBe(0);
    expect(c.added("lessons")).toHaveLength(1);
  });

  it("ends -p's wait for a lesson at the first Ctrl-C, storing none, as a stopped run", async () => {
    const sigint = path.join(tmpdir(), `tachi-cli-memory-sigint-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(sigint, { force: true }));
    const signal = { file: sigint, name: "SIGINT" };
    const c = await memoryCase({ ready: true, holdLesson: true, memory: { signal }, upFirst: "connected" });
    const p = c.run(false, "-p", "please FUMBLE");
    await vi.waitFor(() => expect(c.lessonAsks()).toBe(1), WAIT);
    await vi.waitFor(() => expect(p.stdout()).toBe("done\n"), WAIT);
    writeFileSync(sigint, "");
    expect(await p.closed).toBe(128 + constants.signals.SIGINT);
    c.releaseLessons();
    expect(c.added("lessons")).toEqual([]);
  });

  // Release 12a plan, step 19 (A8, A10): the lesson question a limit refuses is skipped with W26, as notes go in each
  // mode, and is no limit hit: the run, which finished on its last allowed request, exits 0.
  const LESSON_SKIPPED = "Skipped the lesson question: the request limit ran out.";
  it("with -p, skips the lesson question the request limit refuses with a note on stderr, exit code unchanged", async () => {
    const c = await memoryCase({ ready: true, upFirst: "connected" });
    const p = c.run(false, "-p", "please FUMBLE", "--max-requests", "3");
    expect(await p.closed).toBe(0);
    expect([p.stdout(), p.stderr(), c.sent.length, c.lessonAsks()]).toEqual(["done\n", `note: ${LESSON_SKIPPED}\n`, 3, 0]);
  });

  it("with -p --json, skips the lesson question the request limit refuses with a note event on stdout alone", async () => {
    const c = await memoryCase({ ready: true, upFirst: "connected" });
    const p = c.run(false, "-p", "please FUMBLE", "--max-requests", "3", "--json");
    expect(await p.closed).toBe(0);
    const events = p.stdout().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(events.filter((e) => e.event === "note" || e.event === "limit")).toEqual([{ event: "note", data: LESSON_SKIPPED }]);
    expect([p.stderr(), c.sent.length, c.lessonAsks()]).toEqual(["", 3, 0]);
  });

  // A Ctrl-C while a run the request limit stopped waits for an async hook to end by itself (memory's stand-in sends the
  // signal once the file is made): the hook is stopped, and the run is a stopped one, 130 (A7).
  it("with -p, ends the wait at the request limit for an async hook at Ctrl-C, killing it, exit 130", async () => {
    const sigint = path.join(tmpdir(), `tachi-cli-limit-sigint-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(sigint, { force: true }));
    const top = realpathSync.native(tempDir("tachi-cli-limit-hook-"));
    const [pidFile, script] = [path.join(top, "pid"), path.join(top, "hook.cjs")];
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const hooks = { SessionStart: [{ hooks: [{ type: "command", command: process.execPath, args: [script], async: true }] }] };
    const c = await memoryCase({ settings: { hooks }, memory: { signal: { file: sigint, name: "SIGINT" } } });
    const p = c.run(false, "-p", "please FUMBLE", "--max-requests", "1");
    const pid = () => Number(readFileSync(pidFile, "utf8"));
    onTestFinished(async () => {
      if (existsSync(pidFile) && alive(pid())) process.kill(pid());
      for (let i = 0; existsSync(pidFile) && alive(pid()) && i < 500; i++) await sleep(20);
    });
    await vi.waitFor(() => expect(p.stderr().startsWith("The request limit ran out: 1 of 1 requests.\n") && existsSync(pidFile)).toBe(true), WAIT);
    await sleep(500);
    expect([p.child.exitCode, alive(pid())]).toEqual([null, true]);
    writeFileSync(sigint, "");
    expect(await p.closed).toBe(128 + constants.signals.SIGINT);
    for (let i = 0; alive(pid()) && i < 500; i++) await sleep(20);
    expect([p.stdout(), p.stderr(), c.sent.length, alive(pid())]).toEqual([
      "", "The request limit ran out: 1 of 1 requests.\nTime: <1m, no limit (working time)\nRequests: 1 of 1, 0 left\n" +
        "Cost: $0.00 confirmed, no limit, and 1 request whose charge was not reported\n", 1, false,
    ]);
  });

  it("leaves the window without waiting for a lesson request, storing none", async () => {
    const c = await memoryCase({ ready: true, holdLesson: true, upFirst: "connected" });
    const w = c.run(true);
    await w.type("please FUMBLE");
    await vi.waitFor(() => expect(c.lessonAsks()).toBe(1), WAIT);
    expect(await w.exit()).toBe(0);
    c.releaseLessons();
    expect(c.added("lessons")).toEqual([]);
    await vi.waitFor(() => expect(c.hubPids().filter(alive)).toEqual([]), WAIT);
  });

  it("stops an install still running when the window is left, writing no ready file", async () => {
    const c = await memoryCase({ holdUv: true });
    const w = c.run(true);
    await answered(w, "y");
    await vi.waitFor(() => expect(c.uvPids()).toHaveLength(1), WAIT);
    expect(await w.exit()).toBe(0);
    expect(existsSync(readyFile(c.paths))).toBe(false);
    await vi.waitFor(() => expect(c.uvPids().filter(alive)).toEqual([]), WAIT);
  });

  it("leaves no hub running when the only window is left while the hub starts", async () => {
    const hold = path.join(tmpdir(), `tachi-cli-memory-hold-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(hold, { force: true }));
    const c = await memoryCase({ ready: true, control: { hold } });
    const w = c.run(true);
    await vi.waitFor(() => expect(c.hubPids()).toHaveLength(1), WAIT);
    expect(await w.exit()).toBe(0);
    expect(c.hubPids().filter(alive)).toEqual([]);
  });

  it("ends when the last save's limit passes with the palace not answering, leaving the turn to a resume", async () => {
    const gate = path.join(tmpdir(), `tachi-cli-memory-gate-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(gate, { force: true }));
    const c = await memoryCase({
      ready: true,
      control: { args: ["--pause-after", "mempalace_status=1", "--gate", gate] },
      memory: { lastSave: 1_000 },
      upFirst: "connected",
    });
    const p = c.run(false, "-p", "hi");
    expect(await p.closed).toBe(0);
    expect(p.stdout()).toBe("done\n");
    const done = p.answeredAt()!;
    // The palace connected and was asked for the turn's label, the look-up that is not answered.
    const lookUp = c.calls().filter((x) => x.arguments.dry_run);
    expect(lookUp).toHaveLength(1);
    // The look-up was dropped as the last save gave up and the palace was closed, before the hub's stop.
    const dropped = c.dropped().filter((d) => d.name === lookUp[0]!.name);
    expect(dropped).toHaveLength(1);
    // Ended by the test's own last-save limit (`lastSave`, 1 s), the hub's stop after it not timed. From the answer's
    // line to the look-up dropped, this PC took 1,003, 1,009, 1,001, 1,015, 1,005 and 1,009 ms over 6 runs of this case
    // alone (2026-11-20, step 27's fixes round 3), so the bound is 5 times the slowest whole span, 1,015 ms (the user's
    // choice after round 3, "5x the slowest run"). With the limit removed, the look-up's own 13 s limit ends it instead
    // (13,014 ms, fixes round 3).
    expect(dropped[0]!.at - done).toBeLessThan(5 * 1_015);
    expect(c.added()).toEqual([]);
    const [file] = readdirSync(c.sessions()).filter((f) => f.endsWith(".jsonl"));
    const id = file!.replace(/.jsonl$/, "");
    const read = readTranscript(sessionPaths(c.sessions(), id).file, sessionPaths(c.sessions(), id).pictures);
    expect("problem" in read ? read : read.unsaved.map((u) => u.n)).toEqual([1]);
  });

  // The user's choices after step 27's review: set up already, memory joins without uv ("Start memory anyway"), and
  // after "Don't ask again" nothing is said ("Stay silent").
  it("joins a set-up memory with no uv on PATH, saying nothing of uv", async () => {
    const c = await memoryCase({ ready: true, uv: false });
    const w = c.run(true);
    await w.type("hi");
    await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
    await vi.waitFor(() => expect(c.calls().some((x) => x.name === "mempalace_status")).toBe(true), WAIT);
    expect(await w.exit()).toBe(0);
    expect(w.plain()).not.toContain("it needs uv");
    expect(w.stdout()).not.toContain("Long-term memory:");
    expect(toolsOf(c.sent[0]!).filter((t) => TOOLS.includes(t))).toEqual(TOOLS);
  });

  it("says nothing of uv after \"Don't ask again\"", async () => {
    const c = await memoryCase({ uv: false });
    recordDontAsk(c.paths);
    const w = c.run(true);
    await w.type("hi");
    await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
    expect(await w.exit()).toBe(0);
    expect(w.plain()).not.toContain("it needs uv");
    expect(w.stdout()).not.toContain("Long-term memory:");
  });

  // A kill signal: only this window's "in use" file goes, at once; the hub is left as it is (8d plan, step 27).
  it("removes only this window's \"in use\" file on a kill signal", async () => {
    const kill = path.join(tmpdir(), `tachi-cli-memory-kill-${process.pid}-${Date.now()}`);
    onTestFinished(() => rmSync(kill, { force: true }));
    const c = await memoryCase({ ready: true, memory: { signal: { file: kill, name: "SIGTERM" } } });
    const w = c.run(true);
    const inUse = () => readdirSync(c.paths.home).filter((f) => f.startsWith(`in-use-${w.child.pid}-`));
    await vi.waitFor(() => expect(c.calls().some((x) => x.name === "mempalace_status")).toBe(true), WAIT);
    await vi.waitFor(() => expect(inUse()).toHaveLength(1), WAIT);
    writeFileSync(kill, "");
    expect(await w.closed).toBe(128 + constants.signals.SIGTERM);
    expect(inUse()).toEqual([]);
    expect(c.hubPids().filter(alive)).toHaveLength(1);
  });

  // Q21 at the launch: a -p run saved with memory not set up, resumed with -c once it is: the prompt is rebuilt with
  // the line and no line is said, as the reply has no Anthropic thinking to leave out.
  it("rebuilds a resumed session's prompt with the memory line, silent when no thinking is left out", async () => {
    const c = await memoryCase();
    expect(await c.run(false, "-p", "hi").closed).toBe(0);
    mkdirSync(c.paths.env, { recursive: true });
    writeFileSync(readyFile(c.paths), JSON.stringify({ mempalace: "3.12.0" }));
    const p = c.run(false, "-c", "-p", "again");
    expect(await p.closed).toBe(0);
    expect(stripVTControlCharacters(p.stderr())).toBe("Resumed: hi.\n");
    expect(systemOf(c.sent[0]!)).not.toContain(MEMORY_LINE);
    expect(systemOf(c.sent[1]!)).toContain(MEMORY_LINE);
  });
});

// Release 11 plan, step 16: search by meaning at a -p run's launch and end, launched for real with the stand-in search
// (tests/standin/search.mjs, through register.mjs): its process is tests/search/standin.mjs, told by a control folder
// of the case's own, or, where TACHI_TEST_SEARCH_PYTHON names a Python with numpy and the MCP package, the real server
// through tests/search/py/fake_server.py. Where a case needs search set up, its data folder holds an install as step
// 10's installer leaves one, so nothing is installed. The lead is a stand-in for OpenAI's chat completions served here,
// which answers "done". Memory is off.
describe("tachi's search by meaning", { timeout: 90_000 }, () => {
  const WAIT = { timeout: 30_000, interval: 50 };
  const STANDIN = path.resolve("tests/search/standin.mjs");
  const FAKE_SERVER = path.resolve("tests/search/py/fake_server.py");
  const python = process.env.TACHI_TEST_SEARCH_PYTHON;
  const CHANGED =
    "The tools have changed since this session was saved, so its earlier replies are sent without their thinking.";
  // What the stand-in's status says of a matching index that can be searched, which the service then refreshes.
  const MATCHES = {
    current: "gen-1", record: { state: "matches", precision: "bfloat16" }, searchable: { state: "yes" },
    "saved work": false, machine: { device: "cuda", bfloat16: true },
    model: { state: "loaded", device: "cuda", precision: "bfloat16" },
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const jsonLines = (file: string) =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const plain = (text: string) => stripVTControlCharacters(text);
  const VERSION: string = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;

  // A ready install as step 10's installer leaves it, laid out as tests/search/search.test.ts lays one out: the
  // NVIDIA set, on a machine that runs bfloat16.
  function installReady(data: string) {
    const paths = searchPaths(data);
    const env = path.join(paths.envParent.nvidia, "abc123", "env");
    const model = path.join(paths.modelParent, "def456");
    mkdirSync(path.dirname(envPython(env)), { recursive: true });
    writeFileSync(envPython(env), "a stand-in for the environment's Python\n");
    mkdirSync(model, { recursive: true });
    writeFileSync(path.join(model, "config.json"), "{}\n");
    for (const dir of [paths.home, paths.tmp]) mkdirSync(dir, { recursive: true });
    const ready: Ready = { set: "nvidia", revision: ENCODER.revision, env, model, files: { "config.json": 3 },
      machine: { device: "cuda", bfloat16: true } };
    writeFileSync(paths.ready, JSON.stringify(ready));
  }
  // A published version with its record, as step 3's writer leaves one, CURRENT switched to it.
  function publish(index: string, encoder: typeof ENCODER) {
    const name = "gen-20261207T000000000001Z";
    mkdirSync(path.join(index, name), { recursive: true });
    writeFileSync(path.join(index, name, "record.json"),
      JSON.stringify({ encoder: { ...encoder, precision: "bfloat16" }, fallback: false }));
    writeFileSync(path.join(index, name, "done"), "");
    writeFileSync(path.join(index, "CURRENT"), name);
    writeFileSync(path.join(index, "PUBLISHED"), "");
  }

  // A case: its folders, set up and published as told (`other`: an index of another encoder), the stand-in's control,
  // the lead stand-in, and its -p launches. `real`: the real server through fake_server.py, with its settings file.
  // `tool`: the lead's first reply calls this tool with this input, once the stand-in has been sent the start's
  // refresh, so the service is serving by then (release 11 plan, step 17). `box`: the stand-in Docker runs the box's
  // file calls with this machine's Node, on the folder the box has at /work (tests/standin/docker.mjs). `noUv`: PATH is
  // an empty folder of the case's own, so no uv is found (release 11 plan, step 19).
  async function searchCase(o: { installed?: boolean; index?: "matches" | "other"; control?: object;
    real?: boolean; tool?: { name: string; input: object }; box?: boolean; noUv?: boolean } = {}) {
    const top = realpathSync.native(tempDir("tachi-cli-search-"));
    const empty = path.join(top, "empty");
    if (o.noUv) mkdirSync(empty);
    const proj = path.join(top, "proj");
    const home = path.join(top, "home");
    const control = path.join(top, "control");
    for (const dir of [proj, path.join(home, ".tachikoma"), control]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(proj, "a.ts"), "export const a = 1;\n");
    const settings = (given: object) =>
      writeFileSync(path.join(home, ".tachikoma", "settings.json"), JSON.stringify(given));
    settings({});
    const data = path.join(top, "data", "tachikoma");
    const index = indexFolder(proj, data);
    if (o.installed) installReady(data);
    if (o.index) publish(index, o.index === "other" ? { ...ENCODER, revision: "0".repeat(40) } : ENCODER);
    writeFileSync(path.join(control, "settings.json"), JSON.stringify({ status: MATCHES, ...o.control }));
    const server = path.join(top, "server.json");
    writeFileSync(server, JSON.stringify({ device: "cuda", bfloat16: true, control }));
    // memory's stand-in sends the run SIGINT once this file is made, as a terminal's Ctrl-C reaches -p
    // (tests/standin/memory.mjs).
    const sigint = path.join(top, "sigint");
    const sent: { tools?: { function: { name: string } }[] }[] = [];
    const lead = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d: string) => (body += d));
      req.on("end", async () => {
        sent.push(JSON.parse(body));
        const call = o.tool !== undefined && sent.length === 1;
        if (call) await vi.waitFor(() => expect(refreshes()).toHaveLength(1), WAIT);
        const calls = [{ id: "c1", type: "function", function: { name: o.tool?.name,
          arguments: JSON.stringify(o.tool?.input) } }];
        const message = call
          ? { role: "assistant", content: null, tool_calls: calls }
          : { role: "assistant", content: "done" };
        const choice = { index: 0, finish_reason: call ? "tool_calls" : "stop", message };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        const reply = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolve) => lead.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
      lead.close();
      lead.closeAllConnections();
    });
    const env = {
      cwd: proj,
      USERPROFILE: home,
      HOME: home,
      TACHI_DATA_DIR: data,
      OPENAI_API_KEY: "x",
      OPENAI_BASE_URL: `http://127.0.0.1:${(lead.address() as AddressInfo).port}/v1`,
      TACHI_TEST_SEARCH: JSON.stringify(
        o.real ? { python, server: FAKE_SERVER, settings: server } : { standin: STANDIN, control },
      ),
      TACHI_TEST_MEMORY: JSON.stringify({ signal: { file: sigint, name: "SIGINT" } }),
      ...(o.box && { TACHI_TEST_STANDIN_DOCKER: "host-box" }),
      ...(o.noUv && { PATH: empty, Path: empty }),
    };
    const run = (...args: string[]) => {
      const { argv, options } = launch(["--no-memory", "--lead", "openai:lead", ...args, env]);
      argv.splice(0, 0, "--import", pathToFileURL(path.resolve("tests/standin/register.mjs")).href);
      const child = spawn(process.execPath, argv, options);
      stopAtEnd(child);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.stdin.end();
      const closed = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      return { child, closed, stdout: () => stdout, stderr: () => plain(stderr) };
    };
    // A launch in the window, with the stand-in terminal, as memory's window cases launch one; /exit once it is drawn.
    const window = (...args: string[]) => {
      const { argv, options } = launch(["--no-memory", "--lead", "openai:lead", ...args, env]);
      const imports = ["tests/standin/register.mjs", "tests/standin/terminal.mjs"];
      argv.splice(0, 0, ...imports.flatMap((f) => ["--import", pathToFileURL(path.resolve(f)).href]));
      const terminal = { CI: "0", CONTINUOUS_INTEGRATION: "0", TACHI_CLASSIC: "1", WT_SESSION: "" };
      const child = spawn(process.execPath, argv, { ...options, env: { ...options.env, ...terminal } });
      stopAtEnd(child);
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.resume();
      const closed = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      const write = (keys: string) => void child.stdin.write(keys);
      const exit = async () => {
        await vi.waitFor(() => expect(plain(stdout)).toContain(`Tachikoma ${VERSION}`), WAIT);
        write("/exit");
        await sleep(200);
        write("\r");
        return closed;
      };
      return { write, exit, stdout: () => stdout };
    };
    // A copy, s1, of the project in the data folder, made by hand as the snapshot leaves one, in which the box changed
    // a.ts; and `tachi review s1` on the stand-in terminal, as "tachi review"'s own case opens one (release 11 plan,
    // step 17).
    const copied = () => {
      const folder = path.join(data, "copies", "s1");
      for (const sub of ["base", "work"]) mkdirSync(path.join(folder, sub), { recursive: true });
      writeFileSync(path.join(folder, "base", "a.ts"), "export const a = 1;\n");
      writeFileSync(path.join(folder, "work", "a.ts"), "export const a = 2;\n");
      const st = statSync(path.join(folder, "work", "a.ts"));
      const sha256 = createHash("sha256").update("export const a = 1;\n").digest("hex");
      const entries = { "a.ts": { type: "file", sha256, exec: false, size: st.size, mtimeMs: st.mtimeMs } };
      const manifest = { session: "s1", pid: 0, root: proj, at: new Date().toISOString(), entries, leftOut: [] };
      writeFileSync(path.join(folder, "manifest.json"), JSON.stringify(manifest));
    };
    const review = () => {
      const { argv, options } = launch(["review", "s1", env]);
      const imports = ["tests/standin/register.mjs", "tests/standin/terminal.mjs"];
      argv.splice(0, 0, ...imports.flatMap((f) => ["--import", pathToFileURL(path.resolve(f)).href]));
      const terminal = { CI: "0", CONTINUOUS_INTEGRATION: "0", TACHI_CLASSIC: "1", WT_SESSION: "" };
      const child = spawn(process.execPath, argv, { ...options, env: { ...options.env, ...terminal } });
      stopAtEnd(child);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      const closed = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      // Applies the one change, then closes the finished screen.
      const apply = async () => {
        await vi.waitFor(() => expect(plain(stdout)).toContain("Review the copy's changes: 1 file."), WAIT);
        child.stdin.write("a");
        await vi.waitFor(() => expect(plain(stdout)).toContain("any other key closes"), WAIT);
        child.stdin.write("x");
      };
      return { apply, closed, stdout: () => plain(stdout), stderr: () => plain(stderr) };
    };
    const records = () => jsonLines(path.join(control, "record.jsonl"));
    // The files each refresh call was sent, by their shown paths.
    const refreshes = (): string[][] =>
      records().flatMap((e) => (e.call?.name === "refresh" ? [e.call.arguments.files.map((f: string[]) => f[1])] : []));
    const sessions = sessionsDir(proj, data);
    const ids = () =>
      readdirSync(sessions).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -".jsonl".length));
    // The tools in a saved session's start line, and in a request the lead was sent.
    const started = (id: string) =>
      (jsonLines(path.join(sessions, `${id}.jsonl`))[0].tools as { name: string }[]).map((t) => t.name);
    const toolsOf = (n: number) => (sent[n]!.tools ?? []).map((t) => t.function.name);
    const go = (name: string) => writeFileSync(path.join(control, `go-${name}`), "");
    // The real server on the case's index, as tests/search/process.test.ts starts it.
    const real = () =>
      new SearchProcess({
        paths: searchPaths(data),
        index,
        lock: path.join(lockFolder(proj, data), "build.lock"),
        launch: (_file, args) => ({ command: python!, args: ["-I", "-B", FAKE_SERVER, server, ...args.slice(2)] }),
      });
    return { top, proj, data, index, sigint, sent, settings, run, window, copied, review, records, refreshes, sessions,
      ids, started, toolsOf, go, real };
  }
  // The window's question with nothing published and search installed, so no card is looked for (needsCard).
  const QUESTION = `${SEARCH_WORDS.firstBuild()} [y/n] `;

  // The step 16 review (the user's choice): the window's launch question, answered by key as memory's is.
  it("asks in the window with no saved answer; \"n\" saves a no, and the next launch does not ask", async () => {
    const c = await searchCase({ installed: true });
    const w = c.window();
    await vi.waitFor(() => expect(w.stdout()).toContain(QUESTION), WAIT);
    w.write("n");
    expect(await w.exit()).toBe(0);
    expect(w.stdout()).toContain(`${QUESTION}n\n${SEARCH_WORDS.saidNo}\n`);
    expect(answerFor(c.proj, ENCODER, c.data)).toBe("no");
    const again = c.window();
    expect(await again.exit()).toBe(0);
    expect(again.stdout()).not.toContain("Search by meaning");
    expect(c.records()).toEqual([]); // no process started
  });

  it("sets search up on \"y\" in the window: the yes is saved and the index built, through the stand-ins", async () => {
    const c = await searchCase({ installed: true });
    const w = c.window();
    await vi.waitFor(() => expect(w.stdout()).toContain(QUESTION), WAIT);
    w.write("y");
    await vi.waitFor(() => expect(c.refreshes()).toEqual([["a.ts"]]), WAIT);
    expect(await w.exit()).toBe(0);
    expect(w.stdout()).toContain(`${QUESTION}y\n${SEARCH_WORDS.started("build", false)}\n`);
    expect(answerFor(c.proj, ENCODER, c.data)).toBe("yes");
  });

  // Release 11 plan, step 19: a launch that starts nothing (no uv, search not set up) leaves the service's own answer
  // to count from then on, so once /index has built the index the next request offers SearchCode. The install is laid
  // out after the launch, as one made since would be, so the /index has nothing to install.
  it("offers SearchCode after /index in a window whose launch started nothing, for want of uv", async () => {
    const c = await searchCase({ noUv: true });
    const w = c.window();
    await vi.waitFor(() => expect(plain(w.stdout())).toContain(`Tachikoma ${VERSION}`), WAIT);
    expect(plain(w.stdout())).toContain("it needs uv, which was not found on PATH."); // memory is off
    installReady(c.data);
    w.write("/index");
    await sleep(200);
    w.write("\r");
    await vi.waitFor(() => expect(c.refreshes()).toEqual([["a.ts"]]), WAIT);
    await vi.waitFor(() => expect(plain(w.stdout())).toContain(SEARCH_WORDS.ready), WAIT);
    w.write("hi");
    await sleep(200);
    w.write("\r");
    await vi.waitFor(() => expect(c.sent).toHaveLength(1), WAIT);
    expect(c.toolsOf(0)).toContain("SearchCode");
    expect(await w.exit()).toBe(0);
  });

  it("never asks with -p, and a new session with no usable index has no SearchCode in its first line", async () => {
    const c = await searchCase();
    const p = c.run("-p", "hi");
    expect(await p.closed).toBe(0);
    expect(p.stdout()).toBe("done\n");
    expect(p.stderr()).not.toContain("Search by meaning");
    expect(c.started(c.ids()[0]!)).not.toContain("SearchCode");
    expect(c.toolsOf(0)).not.toContain("SearchCode");
    expect(c.records()).toEqual([]); // no process started
    // Another encoder's index: the reason, no question, nothing built.
    const o = await searchCase({ installed: true, index: "other" });
    const q = o.run("-p", "hi");
    expect(await q.closed).toBe(0);
    expect(q.stdout()).toBe("done\n");
    expect(q.stderr()).toContain(`${SEARCH_WORDS.offIndex("version")}\n`);
    expect(q.stderr()).not.toContain("Search by meaning:");
    expect(q.stderr()).not.toContain("[y/n]");
    expect(o.started(o.ids()[0]!)).not.toContain("SearchCode");
    expect(o.records()).toEqual([]);
  });

  it("offers SearchCode from a new -p session's first line with a matching index, and refreshes it", async () => {
    const c = await searchCase({ installed: true, index: "matches" });
    const p = c.run("-p", "hi");
    expect(await p.closed).toBe(0);
    expect(p.stdout()).toBe("done\n");
    expect(c.started(c.ids()[0]!)).toContain("SearchCode");
    expect(c.toolsOf(0)).toContain("SearchCode");
    expect(c.refreshes()).toHaveLength(1);
  });

  // A reply with Anthropic's thinking is added to the saved session, as only such a reply makes a resume say the line.
  it("resumes a -p session saved with SearchCode with no changed-tools line while the index matches", async () => {
    const c = await searchCase({ installed: true, index: "matches" });
    expect(await c.run("-p", "hi").closed).toBe(0);
    const [id] = c.ids();
    const native = { provider: "anthropic", content: [{ type: "thinking", thinking: "hm", signature: "x" }] };
    const message = { role: "assistant", parts: [{ type: "text", text: "Thought." }], native };
    appendFileSync(path.join(c.sessions, `${id}.jsonl`),
      `${JSON.stringify({ t: "message", at: new Date().toISOString(), message })}\n`);
    const again = c.run("-p", "again", "-r", id!);
    expect(await again.closed).toBe(0);
    expect(again.stderr()).not.toContain(CHANGED);
    // With the index gone, SearchCode is withheld, and the same resume says the line.
    rmSync(c.index, { recursive: true });
    const gone = c.run("-p", "more", "-r", id!);
    expect(await gone.closed).toBe(0);
    expect(gone.stderr()).toContain(CHANGED);
  });

  it("ends a -p run that never calls SearchCode only after the refresh of a changed file has published", async () => {
    const c = await searchCase({ installed: true, index: "matches", control: { hold: ["refresh"] } });
    writeFileSync(path.join(c.proj, "b.ts"), "export const b = 2;\n");
    const p = c.run("-p", "hi");
    await vi.waitFor(() => expect(p.stderr()).toContain(`${SEARCH_WORDS.exitWait}\n`), WAIT);
    expect(p.stdout()).toBe("done\n");
    // The refresh's call reaches the stand-in once its list is read, which can come after the line.
    await vi.waitFor(() => expect(c.refreshes()).toEqual([["a.ts", "b.ts"]]), WAIT);
    expect(p.child.exitCode).toBe(null);
    c.go("refresh");
    expect(await p.closed).toBe(0);
  });

  it("cuts -p's wait for a refresh at the first Ctrl-C, as a run that was not stopped, its process gone", async () => {
    const c = await searchCase({ installed: true, index: "matches", control: { hold: ["refresh"] } });
    const p = c.run("-p", "hi");
    await vi.waitFor(() => expect(p.stderr()).toContain(`${SEARCH_WORDS.exitWait}\n`), WAIT);
    // The process's start is recorded once it runs, which can come after the line.
    await vi.waitFor(() => expect(c.records().some((e) => e.start)).toBe(true), WAIT);
    const pid: number = c.records().find((e) => e.start)!.start.pid;
    writeFileSync(c.sigint, "");
    expect(await p.closed).toBe(0);
    expect(p.stdout()).toBe("done\n");
    expect(alive(pid)).toBe(false);
  });

  // Q10 (iii)(a): a hook's command counts. The SessionEnd hook writes late.ts into the project.
  it("ends a -p run whose SessionEnd hook writes a file with that file sent to a refresh after the hook", async () => {
    const c = await searchCase({ installed: true, index: "matches" });
    const script = path.join(c.top, "late.cjs");
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(path.join(c.proj, "late.ts"))}, "late\\n");`);
    const hook = { type: "command", command: process.execPath, args: [script] };
    c.settings({ hooks: { SessionEnd: [{ hooks: [hook] }] } });
    const p = c.run("-p", "hi");
    expect(await p.closed).toBe(0);
    expect(existsSync(path.join(c.proj, "late.ts"))).toBe(true);
    expect(c.refreshes().at(-1)).toEqual(["a.ts", "late.ts"]);
  });

  // The same through the real server, which publishes: the index is built first, then the run, then a question finds
  // the hook's file in what it published. Skipped where no Python is named, unless TACHI_TEST_SEARCH_REQUIRED is set,
  // which makes a missing Python a failure.
  it.skipIf(!python && !process.env.TACHI_TEST_SEARCH_REQUIRED)("ends a -p run whose SessionEnd hook writes a file " +
    "with a published index holding it, through the real server", async () => {
    if (!python) throw new Error("TACHI_TEST_SEARCH_REQUIRED is set, but TACHI_TEST_SEARCH_PYTHON names no Python");
    const c = await searchCase({ installed: true, real: true });
    const first = c.real();
    const files: [string, string][] = [[path.join(c.proj, "a.ts"), "a.ts"]];
    expect(await first.refresh({ root: c.proj, files, seen: null, whole: true })).toMatchObject({ is: "published" });
    await first.stop();
    const script = path.join(c.top, "late.cjs");
    writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(path.join(c.proj, "late.ts"))}, "late\\n");`);
    const hook = { type: "command", command: process.execPath, args: [script] };
    c.settings({ hooks: { SessionEnd: [{ hooks: [hook] }] } });
    const p = c.run("-p", "hi");
    expect(await p.closed).toBe(0);
    expect(p.stderr()).not.toContain("Search by meaning");
    const after = c.real();
    const answer = await after.ask("late");
    await after.stop();
    expect(answer.is).toBe("found");
    expect((answer as { text: string }).text).toContain("late.ts");
  });

  it("lets a -p run end when its refresh gets no answer twice, with the reason printed", async () => {
    const c = await searchCase({ installed: true, index: "matches", control: { die: "refresh" } });
    const p = c.run("-p", "hi");
    expect(await p.closed).toBe(0);
    expect(p.stdout()).toBe("done\n");
    expect(p.stderr()).toContain(`${SEARCH_WORDS.noAnswerTwice}\n`);
    expect(p.stderr()).not.toContain("search: ");
    expect(c.refreshes()).toHaveLength(2);
  });

  // Release 11 plan, step 17 (2b item 16, and the step 16 review): in copy mode the box changes its copy, which the
  // index never follows, so a command the box runs asks for no refresh. The start's refresh is held until the run waits
  // at its end; one asked for meanwhile would run once more after it.
  it("asks for no refresh in copy mode for a command the box ran", async () => {
    const c = await searchCase({ installed: true, index: "matches", control: { hold: ["refresh"] },
      tool: { name: "shell", input: { command: "echo made-up" } } });
    const p = c.run("--sandbox", "copy", "--mode", "never", "-p", "hi");
    await vi.waitFor(() => expect(p.stderr()).toContain(`${SEARCH_WORDS.exitWait}\n`), WAIT);
    expect(c.sent).toHaveLength(2); // the call's reply, and the answer's
    c.go("refresh");
    expect(await p.closed).toBe(0);
    expect(p.stdout()).toBe("done\n");
    expect(c.refreshes()).toHaveLength(1);
  });

  // The step 17 review: the same in the window, for a file the box wrote to its copy with write_file. The change is
  // left in the copy for later at the review, so nothing reaches the project and the exit asks for nothing either.
  it("asks for no refresh in copy mode for a file the box wrote, in the window", async () => {
    const c = await searchCase({ installed: true, index: "matches", box: true,
      tool: { name: "write_file", input: { path: "b.ts", content: "export const b = 1;\n" } } });
    const w = c.window("--sandbox", "copy", "--mode", "never");
    await vi.waitFor(() => expect(plain(w.stdout())).toContain(`Tachikoma ${VERSION}`), WAIT);
    w.write("hi");
    await sleep(200);
    w.write("\r");
    await vi.waitFor(() => expect(c.sent).toHaveLength(2), WAIT); // the write's result, and the answer's
    const copies = path.join(c.data, "copies");
    const [copy] = readdirSync(copies);
    expect(readFileSync(path.join(copies, copy!, "work", "b.ts"), "utf8")).toBe("export const b = 1;\n");
    const closed = w.exit();
    await vi.waitFor(() => expect(plain(w.stdout())).toContain("Review the copy's changes: 1 file."), WAIT);
    w.write("l");
    expect(await closed).toBe(0);
    expect(existsSync(path.join(c.proj, "b.ts"))).toBe(false);
    expect(c.refreshes()).toHaveLength(1);
  });

  // Release 11 plan, step 17: `tachi review` applies the copy's change to the project, then refreshes its index once,
  // when the settings in the case's home have search on, it is installed and the index matches.
  it("refreshes the index once after tachi review applies a change", async () => {
    const c = await searchCase({ installed: true, index: "matches" });
    c.copied();
    const r = c.review();
    await r.apply();
    expect(await r.closed).toBe(0);
    expect(readFileSync(path.join(c.proj, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    // One refresh, of the project as the apply left it (with the apply's backup of a.ts under .tachikoma/ too).
    expect(c.refreshes()).toHaveLength(1);
    expect(c.refreshes()[0]).toContain("a.ts");
  });

  // The step 17 review (the user's choice): the service's rows are printed as -p prints them, a failed refresh's among
  // them; the review's work stands.
  it("says why the index was not refreshed after tachi review applies a change", async () => {
    const c = await searchCase({ installed: true, index: "matches",
      control: { refresh: { outcome: "failed", why: "made-up reason" } } });
    c.copied();
    const r = c.review();
    await r.apply();
    expect(await r.closed).toBe(0);
    expect(readFileSync(path.join(c.proj, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(c.refreshes()).toHaveLength(1);
    expect(r.stderr()).toContain(`${SEARCH_WORDS.printNotRefreshed("made-up reason")}\n`);
  });

  it("starts no search process after tachi review applies a change, with search off in the settings", async () => {
    const c = await searchCase({ installed: true, index: "matches" });
    c.settings({ search: false });
    c.copied();
    const r = c.review();
    await r.apply();
    expect(await r.closed).toBe(0);
    expect(readFileSync(path.join(c.proj, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(c.records()).toEqual([]);
    expect(r.stderr()).not.toContain(SEARCH_WORDS.exitWait);
  });

  // An interrupt there ends the program at once (cli.tsx), and the exit's handlers end the stand-in child with it.
  it("ends tachi review and its search process on an interrupt during the wait for the refresh", async () => {
    const c = await searchCase({ installed: true, index: "matches", control: { hold: ["refresh"] } });
    c.copied();
    const r = c.review();
    await r.apply();
    await vi.waitFor(() => expect(r.stderr()).toContain(`${SEARCH_WORDS.exitWait}\n`), WAIT);
    await vi.waitFor(() => expect(c.refreshes()).toHaveLength(1), WAIT);
    const pid: number = c.records().find((e) => e.start)!.start.pid;
    writeFileSync(c.sigint, "");
    expect(await r.closed).toBe(128 + constants.signals.SIGINT);
    expect(alive(pid)).toBe(false);
  });
});

// Release 12c plan, step 24: a llamacpp lead made with the launch's server object, against step 21's stand-in llama.cpp
// server (tests/standin/llama.mjs) on 127.0.0.1 at a port free at the time. Every stand-in a case starts, or the launch
// starts for it, is ended by its process id at the case's end.
describe("tachi with a llamacpp lead and the stand-in llama.cpp server", { timeout: 60_000 }, () => {
  const STANDIN = path.resolve("tests/standin/llama.mjs");
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const goneSoon = (ids: number[]) =>
    vi.waitFor(() => expect(ids.filter(alive)).toEqual([]), { timeout: RETRY_LIMIT_MS, interval: RETRY_PAUSE_MS });
  // Ends the ids still running at the case's end, read then, and waits until each is gone.
  const endAtEnd = (ids: () => number[]) =>
    onTestFinished(async () => {
      const left = ids().filter(alive);
      for (const pid of left) process.kill(pid);
      await goneSoon(left);
    });
  async function freePort(): Promise<number> {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }
  // The stand-in's place: a port free now, its files in a folder of the case's own (the ready file made already), and
  // the settings naming its address and its start command (on Windows through PowerShell's call operator, as the server
  // object's tests write it), with the stand-in's switches for the launch to pass on to the command.
  async function place(mode: string) {
    const top = tempDir("tachi-cli-llama-");
    const files = { ready: path.join(top, "ready"), pids: path.join(top, "pids") };
    writeFileSync(files.ready, "");
    const port = await freePort();
    const address = `http://127.0.0.1:${port}`;
    const program = `"${process.execPath}" "${STANDIN}" ${port}`;
    const command = process.platform === "win32" ? `& ${program}` : program;
    const env = {
      ...homeWith(JSON.stringify({ llamaServer: { address, command } })),
      TACHI_TEST_STANDIN_LLAMA: mode,
      TACHI_TEST_STANDIN_LLAMA_READY: files.ready,
      TACHI_TEST_STANDIN_LLAMA_PIDS: files.pids,
    };
    // The process ids of the command's starts, one line a start.
    const starts = () => (existsSync(files.pids) ? readFileSync(files.pids, "utf8").split("\n").filter(Boolean) : []);
    const pids = () => starts().flatMap((line) => line.split(" ").map(Number));
    endAtEnd(pids);
    return { port, address, env, files, starts, pids };
  }

  it("starts the llamacpp server for a -p run, says so on stderr, and stops it and its child at the end", async () => {
    const p = await place("child");
    const r = await tachiLater("--lead", "llamacpp", "--no-memory", "-p", "hi", p.env);
    expect(r.stdout).toBe("hello\n");
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`note: ${starting("llamacpp", p.address)}\nnote: ${readyLine("llamacpp")}\n`);
    expect(r.stderr).toContain(`note: ${stoppedServer("llamacpp")}\n`);
    expect(p.starts()).toHaveLength(1);
    const ids = p.pids();
    expect(ids).toHaveLength(2); // the stand-in and its child
    await goneSoon(ids);
  });

  it("uses a llamacpp server the case started itself for a -p run, and leaves it running", async () => {
    const p = await place("");
    // Only PATH, SystemRoot and PATHEXT of the case's own, with the stand-in's switches (answers.md item 31); no pid
    // file, so the command's file counts the launch's starts alone.
    const env = {
      SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), PATHEXT: process.env.PATHEXT,
      TACHI_TEST_STANDIN_LLAMA: "", TACHI_TEST_STANDIN_LLAMA_READY: p.files.ready,
    };
    const own = spawn(process.execPath, [STANDIN, String(p.port)], { env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    endAtEnd(() => [own.pid!]);
    let out = "";
    own.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    await vi.waitFor(() => expect(out).toContain("made-up: listening on"), { timeout: 15_000 });
    const r = await tachiLater("--lead", "llamacpp", "--no-memory", "-p", "hi", p.env);
    expect(r.stdout).toBe("hello\n");
    expect(r.code).toBe(0);
    expect(r.stderr).not.toContain(starting("llamacpp", p.address));
    expect(r.stderr).not.toContain(stoppedServer("llamacpp"));
    expect(p.starts()).toEqual([]);
    expect(alive(own.pid!)).toBe(true);
  });

  // Answers.md item 68: the window's close stops what the launch started, W126 said on stderr once the window has gone.
  it("starts the llamacpp server for a prompt in the window, and stops it and its child at the window's close", async () => {
    const p = await place("child");
    const w = windowLater("--lead", "llamacpp", p.env);
    await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain("llamacpp"), { timeout: 15_000 });
    w.write("hi");
    await sleep(200);
    w.write("\r");
    await vi.waitFor(() => expect(stripVTControlCharacters(w.stdout())).toContain("hello"), { timeout: 30_000 });
    expect(p.starts()).toHaveLength(1);
    expect(stripVTControlCharacters(w.stderr())).not.toContain(stoppedServer("llamacpp"));
    expect(await w.exit()).toBe(0);
    expect(stripVTControlCharacters(w.stderr())).toContain(`${stoppedServer("llamacpp")}\n`);
    const ids = p.pids();
    expect(ids).toHaveLength(2); // the stand-in and its child
    await goneSoon(ids);
  });

  it("ends the launch with W119 for --lead llamacpp with no llamaServer setting", () => {
    const r = tachi("--lead", "llamacpp", "-p", "hi");
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`${noServerSetting(shownFile())}\n`);
  });

  it("holds W118 in the help: llamacpp in the --lead list, its lines after the chatgpt line", () => {
    expect(tachi("--help").stdout).toContain(
      [
        "  --lead <spec>     anthropic:<model> | chatgpt:<model> | openai:<model> | openrouter:<model>",
        "                    | kimi:<model> | ollama:<model> | llamacpp[:<model>] (or set TACHI_LEAD)",
        "                    chatgpt: uses your ChatGPT plan; openai: uses OPENAI_API_KEY",
        '                    llamacpp uses the llama.cpp server at "llamaServer" in settings.json;',
        '                    ollama uses the one at "ollamaServer" when settings.json has it. Each',
        '                    holds an "address" and may hold a "command": Tachikoma starts the server',
        "                    with it when nothing answers, and stops at the end what it started",
        "  --mode <mode>",
      ].join("\n"),
    );
  });
});
