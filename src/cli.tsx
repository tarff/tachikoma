#!/usr/bin/env node
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os, { constants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, styleText } from "node:util";
import chalk from "chalk";
import type { Instance } from "ink";
import { OTHER_LEAD } from "./auth/access.js";
import { accountCommand } from "./auth/chatgpt.js";
import {
  approvalQuestion,
  askServers,
  checkOffLine,
  checkpointsOf,
  chooseSession,
  closeBackground,
  copyEnd,
  costAloneRefusal,
  dropOnExit,
  endAfterRound,
  endOnEpipe,
  exitOn,
  exitSignals,
  fullPossible,
  gitBashLine,
  gitUnread,
  givenBy,
  headlessAnswer,
  headlessDeclined,
  headlessExit,
  headlessLeftOut,
  instructionsLine,
  jsonLine,
  leadGone,
  leadOf,
  leadSession,
  loopEnd,
  loopFigures,
  loopLines,
  loopRefusal,
  type LoopResult,
  type LoopStop,
  loopStop,
  MAX_TASKS,
  mcpLines,
  networkLine,
  NEW_SKILL_IN_PRINT,
  newSaved,
  openSaved,
  placeOf,
  prose,
  protectionOf,
  type Ready,
  resolve,
  resumed,
  resumeArgs,
  roundArgs,
  roundEnd,
  roundLimits,
  roundModels,
  roundPrompt,
  roundSettings,
  type Saved,
  savedLaunch,
  sandboxReady,
  sandboxStart,
  savedOptions,
  screenMode,
  setupOf,
  type Started,
  stopSoon,
  storeWait,
  systemAgain,
  tidyOpened,
  tilde,
  turnAnswer,
  typedInPrint,
  typedOptions,
  typesLoop,
  waitForBackground,
  WindowSessions,
} from "./clilib.js";
import { Budget, type Reason, UNITS_PER_DOLLAR, unpricedUnderCostAlone } from "./core/budget.js";
import { budgetLines, HELP_FLAGS, limitLine, noPriceAtLaunch, stopFault } from "./core/budgetText.js";
import { Bus, failsRun, failsTurn } from "./core/bus.js";
import { dataDir, projectFile } from "./core/datadir.js";
import { attachErrorLog } from "./core/errorlog.js";
import { type Reached, readInstructions } from "./core/instructions.js";
import { countRounds, listLoops, loopArgs, repairRefusal, type TakenOver, takeOver } from "./core/loopCommand.js";
import { offeredInWindow } from "./core/loopContext.js";
import { copyStep, expireLoops } from "./core/loopExpiry.js";
import { loopsDir, roundFolder } from "./core/loopLock.js";
import { type NewLoop, ownNewLoop, ownRound, type RoundMessage, tellLoop } from "./core/loopOwner.js";
import { addRow, type LoopLimits, type StartRow } from "./core/loopRecord.js";
import {
  carriedOnPrompt, HELP_EVERY, HELP_EVERY_USAGE, HELP_LOOP, HELP_LOOP_DEFAULTS, HELP_LOOP_USAGE, HELP_MAX_ROUNDS,
  HELP_UNTIL, HELP_UNTIL_USAGE, inUse, LOOP_IN_PRINT, loopNotStarted, noLeadNow, recordNotWritten, sandboxStays,
  savedModelGone,
} from "./core/loopText.js";
import { type Ask, type Owner, PermissionGate, type Protection, visible } from "./core/permissions.js";
import { subagentPrompt, systemPrompt } from "./core/prompt.js";
import { sessionsDir, sweep } from "./core/sessions.js";
import { localDate } from "./core/setup.js";
import { Stats } from "./core/stats.js";
import { Tasks } from "./core/tasks.js";
import { loopClock, type RoundProcess, runTimer, timerSchedule } from "./core/timerLoop.js";
import { type Kit, keptPlaces, leadKept, mergeCopy } from "./core/writer.js";
import { keptCopies as keptLine, WHERE } from "./core/writerText.js";
import { errorText, type Message, type Part, type Provider, type Setup } from "./core/types.js";
import { runUntil } from "./core/untilLoop.js";
import { gitBash } from "./exec/env.js";
import { LocalExecutor, LocalWorkspace, shellFor } from "./exec/local.js";
import { Hooks } from "./hooks/hooks.js";
import { pathsFor } from "./hooks/tools.js";
import { answersOnce, launchAnswers } from "./mcp/answers.js";
import { AuthStore } from "./mcp/auth.js";
import { mergeServers, readProjectFile } from "./mcp/config.js";
import type { McpSandbox } from "./mcp/place.js";
import { Servers } from "./mcp/servers.js";
import { approveOf, mcpTools } from "./mcp/tools.js";
import { EFFORTS } from "./providers/anthropic.js";
import { clearDontAsk, dontAsk, recordDontAsk } from "./memory/asked.js";
import { readyFile, uvProgram } from "./memory/install.js";
import { Memory, type MemoryState, NO_UV } from "./memory/memory.js";
import { memoryPaths, roomName } from "./memory/paths.js";
import { Saver } from "./memory/saver.js";
import { LocalServers } from "./providers/localServers.js";
import { listModels, serverAddresses } from "./providers/models.js";
import { createProvider } from "./providers/registry.js";
import { startClaudeBox } from "./sandbox/claudeBox.js";
import { boxCheck, reviewCommand } from "./sandbox/copies.js";
import { docker } from "./sandbox/docker.js";
import { sandboxCommand } from "./sandbox/image.js";
import { ignoresCase } from "./sandbox/mounts.js";
import { inMergeLock } from "./sandbox/mergeLock.js";
import { startWriterBox, writerFits } from "./sandbox/writerBox.js";
import { endWriters, keptCopies, recoverWriters, type Repaired } from "./sandbox/writerCopy.js";
import { answerFor, saveAnswer } from "./search/asked.js";
import { findCard, isInstalled } from "./search/install.js";
import { launch as searchLaunch, needsCard } from "./search/launch.js";
import { refreshOnce } from "./search/once.js";
import { ENCODER, indexFolder, searchPaths } from "./search/paths.js";
import { published } from "./search/published.js";
import { Search } from "./search/search.js";
import { SEARCH_WORDS } from "./search/words.js";
import { gitSettings } from "./safety/gitconfig.js";
import { judgeOf } from "./safety/judge.js";
import { NO_RULES } from "./safety/rules.js";
import { shellOf } from "./safety/split.js";
import { hooksOf, loadSettings, SETTINGS, shownFile } from "./settings.js";
import { Registry } from "./skills/registry.js";
import { sessionStart } from "./skills/start.js";
import { DEFAULT_TIMEOUT, HEADLESS_LIMIT, MOST_TIMEOUT, shellTools } from "./tools/commands.js";
import { delegateTool } from "./tools/delegate.js";
import { editFileTool } from "./tools/files.js";
import type { Place } from "./tools/files.js";
import { SUBAGENT_TOOLS, TOOLS, WRITER_TOOLS } from "./tools/index.js";
import { nextWaitTool, reportStuckTool } from "./tools/loop.js";
import { memoryTools } from "./tools/memory.js";
import { searchCodeTool } from "./tools/searchCode.js";
import { roundSkills, skillFileTool, skillTool } from "./tools/skill.js";
import { todoTool } from "./tools/todo.js";
import { MEMORY_WORDS, NAMES } from "./tui/app/constants.js";
import type { LoopParts } from "./tui/app/loop.js";
import { Clipboard, runTool, systemTool } from "./tui/clipboard.js";
import { asBlock } from "./tui/describe.js";
import { historyFile } from "./tui/history.js";
import { InputFilter } from "./tui/input.js";
import { programRunning } from "./tui/owner.js";
import { SEGMENTS } from "./tui/segments.js";
import { restoreOnExit, restoreWhenInkEnds, Screen, writeBestEffort } from "./tui/terminal.js";
import { textWidth } from "./tui/view.js";
import { claudeProgram } from "./workers/claudeProgram.js";
import { workerAsModel } from "./workers/claudeText.js";
import { isClaudeCode } from "./workers/names.js";

// When the launch started, before anything is read or chosen (-r's list among them): wall-clock time runs from here
// (the design: "Wall-clock time runs from launch"; release 12a plan, step 13's review, answers.md item 32).
const launched = Date.now();

const HELP = `tachi: a coding agent for your terminal

Usage:
  tachi [--lead <provider:model>] [options]          interactive session
  tachi [--lead <provider:model>] -p "<prompt>"      run one prompt, print the answer, exit
${HELP_UNTIL_USAGE}
${HELP_EVERY_USAGE}
  tachi login chatgpt [--new | --account <number>]   sign in to use your ChatGPT plan;
                      [--keychain]                   --keychain seals the tokens with a key in the keychain
  tachi logout chatgpt                               sign out of ChatGPT
  tachi sandbox build [claude-code]                  build the sandbox's image, or the image Claude Code tasks use in it, \
after asking
  tachi review [<name> [--discard]]                  list the copies kept for review, open one, or discard one
${HELP_LOOP_USAGE}

Options:
  --lead <spec>     anthropic:<model> | chatgpt:<model> | openai:<model> | openrouter:<model>
                    | kimi:<model> | ollama:<model> | llamacpp[:<model>] (or set TACHI_LEAD)
                    chatgpt: uses your ChatGPT plan; openai: uses OPENAI_API_KEY
                    llamacpp uses the llama.cpp server at "llamaServer" in settings.json;
                    ollama uses the one at "ollamaServer" when settings.json has it. Each
                    holds an "address" and may hold a "command": Tachikoma starts the server
                    with it when nothing answers, and stops at the end what it started
  --mode <mode>     when to ask before acting (default: ask):
                    ask: before each write and shell command, and before anything outside the project
                    project: before shell commands and anything outside the project
                    auto: reads and edits in the project run, the judge model decides the rest,
                          and dangerous commands ask you
                    never: never ask; only with --sandbox copy, where you review changes at the end
  --sandbox <how>   off | live | copy (default: off): commands run in Docker on this folder or a copy
  --network <net>   off | on | sites (default: off): whether commands in the sandbox can reach the internet; \
sites allows only the settings' "allowedSites"
  --judge <spec>    the model that judges in auto mode; the lead's model unless set
  --effort <level>  Anthropic models only: ${EFFORTS.join(" | ")}
  --fallback <spec> retry a turn the lead refuses on this model, e.g. openai:<model> (off unless set)
  --worker <spec>   the model subagents run on (or set TACHI_WORKER); the lead's model unless set
  --workers <list>  Claude Code workers the lead may hand tasks to, comma-separated:
                    claude-code[:<model>] uses your Claude plan, claude-code-api[:<model>]
                    your ANTHROPIC_API_KEY (none unless set)
  --max-tasks <n>   how many subagents run at once (default: ${MAX_TASKS})
  --status <list>   status line parts, comma-separated: ${SEGMENTS.join(",")}
  --classic         use the terminal's own scrollback, not the full screen (or set TACHI_CLASSIC=1)
  --scroll-speed <n>  lines a wheel notch scrolls in full screen, above 0 and up to 20
                      (default: 3; or set TACHI_SCROLL_SPEED)
  --no-memory       run this launch without long-term memory (to keep it off, set "memory": false)
${HELP_FLAGS}
${HELP_UNTIL}
${HELP_EVERY}
${HELP_MAX_ROUNDS}
${HELP_LOOP_DEFAULTS}
  -p, --print <prompt>  run without the interface
  --json            with -p, print every event as one JSON line
  --raw             with -p, print the answer exactly as written, control codes and all
  -c, --continue    reopen the newest session saved in this folder (with -p, the newest -p run)
  -r, --resume [<id or name>]  reopen a saved session by its id or name, or pick one from a list
  -n, --name <name>  name this session, to reopen it with --resume <name>
  --fork-session    with -c or -r, open a copy of the session and leave the saved one as it was
  -h, --help        show this help
  Options --lead to --scroll-speed can also be set in ${shownFile()}; a flag or variable wins.

In a session: /lead <provider:model> switches the lead model, /lead or /model picks from a list,
/login chatgpt and /logout chatgpt sign in and out, /clear starts a new session in this window,
/resume switches the window to a saved one, /branch [name] carries on in a copy of this session,
/rename <name> names it, /export [file] writes the conversation to a file as text, or alone copies
it, /compact [words] shortens it into a summary now, /autocompact <tokens> shortens it once it
passes that many tokens (/autocompact off: only when a request would not fit), /rewind goes back
to an earlier prompt in the conversation, the files or both (Esc Esc does too), /tasks lists
subagents and background commands (/tasks t1 shows one, /tasks stop stops them), /budget shows
the limits and what is used (/budget time 45m, /budget requests 100 and /budget cost 3 set one;
/budget cost off removes it),
${HELP_LOOP} /hooks lists
the hooks in force, /mcp lists the MCP servers, /memory shows long-term memory's state
(/memory setup sets it up), /lesson <text> records a lesson, /errors summarises the error log,
/index builds or refreshes this project's index for search by meaning and offers to remove the
indexes of project folders that no longer exist,
/screen switches between full screen and classic, /settings opens the settings file in your
editor, /keybindings opens the keys file in your editor, /vim switches vim mode in this
window, /exit quits.
Esc or Ctrl-C stops the current turn. When idle, Ctrl-C clears the prompt, and twice on an empty
prompt quits. Ctrl+T hides or shows the to-do list. Esc and Ctrl+T can be moved in the keys file;
Ctrl-C and Ctrl-D cannot. ? on an empty prompt lists every key.`;

// Sessions are kept 30 days unless the settings file says otherwise: Claude Code's sessions page, "Change the 30-day
// retention" (release 8a plan, "Numbers in this plan").
const KEEP_DAYS = 30;
// Tachikoma's version, for a session's start line (release 8a plan, choice 4): package.json is one folder up from both
// src/ and dist/.
const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const NO_TERMINAL = 'Interactive mode needs a terminal; use -p "<prompt>" to run one prompt.';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// The question at the start, before the screen is drawn (release 4 design, "Files that lead elsewhere
// ask first"): y reads the files, any other key leaves them out, and Ctrl-C quits. Ink unrefs stdin when a screen drawn
// before this one ends (`tachi -r`'s list), and Node would then exit instead of waiting for the key, so it is ref'd again.
// It is resumed too: a data listener does not wake a stream paused on purpose (Node's stream docs, readable.pause), as
// the question before leaves it, so a question after another, such as each project MCP server's (release 8c plan,
// choice 23), would otherwise never hear its key (found at Task 9's build).
function askAtStart(question: string): Promise<boolean> {
  process.stdout.write(`${question} `);
  process.stdin.ref();
  process.stdin.setRawMode(true);
  return new Promise((resolve) => {
    process.stdin.once("data", (data) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      const key = String(data);
      if (key === "\u0003") process.exit(128 + constants.signals.SIGINT);
      const yes = key.toLowerCase() === "y";
      process.stdout.write(`${yes ? "y" : "n"}\n`);
      resolve(yes);
    });
    process.stdin.resume();
  });
}

// Long-term memory's first-use question (8d plan, step 27; Q3): the design's question (approved 2026-11-19, N = 230,
// step 7; kept with /memory setup's words, step 28) and its three keys (approved 2026-11-20), asked as askAtStart
// asks, before the screen is drawn: y is Yes, d is "Don't ask again", any other key is "Not now", as any other key
// leaves the instruction files out, and Ctrl-C quits.
// The key pressed is said by its answer's name.
type MemoryAnswer = "Yes" | "Not now" | "Don't ask again";
function askMemory(): Promise<MemoryAnswer> {
  process.stdout.write(`${MEMORY_WORDS.question} [y] Yes  [n] Not now  [d] Don't ask again `);
  process.stdin.ref();
  process.stdin.setRawMode(true);
  return new Promise((resolve) => {
    process.stdin.once("data", (data) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      const key = String(data);
      if (key === "\u0003") process.exit(128 + constants.signals.SIGINT);
      const answer = key.toLowerCase() === "y" ? "Yes" : key.toLowerCase() === "d" ? "Don't ask again" : "Not now";
      process.stdout.write(`${answer}\n`);
      resolve(answer);
    });
    process.stdin.resume();
  });
}

// The screen code (tui/draw.tsx: the window, `tachi review <name>`'s review, `tachi -r`'s list), loaded only where one of
// them is drawn, so a run without a screen loads none of it: not Ink, React or a drawing module (cleanup plan, step 14a).
const screens = () => import("./tui/draw.js");

process.stdout.on("error", endOnEpipe);
process.stderr.on("error", endOnEpipe); // `tachi -p … 2>&1 | head -1`

// `tachi login chatgpt` and `tachi logout chatgpt` do only that, then exit.
const verb = process.argv[2];
if (verb === "login" || verb === "logout") {
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort()); // Ctrl-C while the browser part waits
  try {
    await accountCommand(verb, process.argv.slice(3), (line) => console.log(prose(line)), stop.signal);
    process.exit(stop.signal.aborted ? 128 + constants.signals.SIGINT : 0); // Ctrl-C can end the wait for OpenAI to cancel the sign-in, after signing out here
  } catch (err) {
    console.error(prose(errorText(err)));
    process.exit(stop.signal.aborted ? 128 + constants.signals.SIGINT : 1);
  }
}

// `tachi sandbox build` builds the sandbox's image after asking, or says it is up to date, then exits (release 7 plan,
// Task 11); `tachi sandbox build claude-code` does the same for the Claude Code image (release 12c plan, step 13). The
// question needs a terminal; with none, nothing is built.
if (verb === "sandbox") {
  const stop = new AbortController();
  // Ctrl-C while the build runs, with raw mode off. `on`, not `once`: a second Ctrl-C while the build is being stopped
  // (2-4 s on Windows, docker.ts) must not get Node's default exit, which would end Tachikoma before the stop finished.
  process.on("SIGINT", () => stop.abort());
  try {
    const code = await sandboxCommand(process.argv.slice(3), process.cwd(), {
      ...(process.stdin.isTTY ? { ask: askAtStart } : {}),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      signal: stop.signal,
    });
    process.exit(stop.signal.aborted ? 128 + constants.signals.SIGINT : code);
  } catch (err) {
    console.error(prose(errorText(err)));
    process.exit(stop.signal.aborted ? 128 + constants.signals.SIGINT : 1);
  }
}

// `tachi review` lists the copies copy mode kept for review, opens one in full screen, or discards one after asking, then
// exits (release 7 plan, Task 21; choice 28). Opening and discarding need a terminal; with none, nothing is done. Ctrl-C
// while Docker is asked or another review is waited for, with raw mode off, ends it through process.exit, so the lock's
// exit handler runs; in the review it is a key, and a discard's removal goes on through it (copies.ts, uninterrupted).
// The signals that end a session end it the same way, the terminal put back. After a review that applied something, the
// project's index is refreshed once (search/once.ts; release 11 plan, step 17), its wait said in grey as -p says it; a
// Ctrl-C then ends the program, and its search process with it. Release 12b plan, step 32: the copies writers kept too,
// a writer's opened on the read-only changes screen, then merged after one yes-or-no question (copies.ts, reviewWriter).
if (verb === "review") {
  process.on("SIGINT", () => process.exit(128 + constants.signals.SIGINT));
  for (const sig of exitSignals(process.platform)) process.on(sig, exitOn(sig, programRunning));
  try {
    const code = await reviewCommand(process.argv.slice(3), {
      ...(process.stdin.isTTY ? { ask: askAtStart, open: async (copy, protection, readOnly) => (await screens()).drawReview(copy, protection, readOnly) } : {}),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      applied: (root) =>
        refreshOnce(root, {
          say: (line) => console.error(styleText("gray", line, { stream: process.stderr })),
          err: (line) => console.error(prose(line)), // search's rows, as -p prints them
        }),
    });
    process.exit(code);
  } catch (err) {
    console.error(prose(errorText(err)));
    process.exit(1);
  }
}

// `tachi loop` lists this folder's loops that did not finish, then exits (release 13a, part 2b, piece 17). The lines come
// escaped (loopCommand.ts). `tachi loop resume <name>` asks for a loop to be carried on, and the launch goes on below
// (piece 18).
let resumeAsked: { typed: string; limits: Partial<LoopLimits> } | undefined;
if (verb === "loop") {
  const asked = loopArgs(process.argv.slice(3));
  if (asked === "list") {
    try {
      for (const line of listLoops(loopsDir(process.cwd()))) console.log(line);
      process.exit(0);
    } catch (err) {
      fail(prose(errorText(err)));
    }
  }
  if ("refused" in asked) fail(visible(asked.refused));
  resumeAsked = asked;
}

let parsed;
try {
  parsed = parseArgs({
    options: {
      lead: { type: "string" },
      mode: { type: "string" },
      sandbox: { type: "string" },
      network: { type: "string" },
      judge: { type: "string" },
      effort: { type: "string" },
      fallback: { type: "string" },
      worker: { type: "string" },
      workers: { type: "string" }, // checked by resolve (release 12c plan, step 2)
      "max-tasks": { type: "string" },
      status: { type: "string" },
      classic: { type: "boolean" },
      "scroll-speed": { type: "string" },
      "no-memory": { type: "boolean" }, // the one flag, not Node's allowNegative (release 8d plan, question Q13)
      // The spending limits and how time counts, checked by resolve (release 12a plan, step 8).
      "max-time": { type: "string" },
      "max-requests": { type: "string" },
      "max-cost": { type: "string" },
      "time-counts": { type: "string" },
      // A loop's check command or its interval, and its rounds limit (release 13a plan, step 17 and part 2a).
      until: { type: "string" },
      every: { type: "string" },
      "max-rounds": { type: "string" },
      print: { type: "string", short: "p" },
      json: { type: "boolean" },
      raw: { type: "boolean" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      name: { type: "string", short: "n" },
      "fork-session": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    args: resumeAsked ? [] : resumeArgs(process.argv.slice(2)), // -r alone (release 8a plan, choice 11)
  }).values;
} catch (err) {
  fail(`${errorText(err)}\n\n${HELP}`);
}
if (parsed.help) {
  console.log(HELP);
  process.exit(0);
}

const quit = () => process.exit(128 + constants.signals.SIGINT);
// The signals that are the user's stop of a -p loop (release 13a plan, step 17) or of a timer loop's round (part 2a), `ended`
// being its owner's; gives whether the user has stopped it. `leave`: ends the launch.
const userStops = (stop: LoopStop, ended: (how: "stopped") => void, leave: () => void = quit) => {
  // Until it runs, a Ctrl-C that nothing else listens for ends the launch through process.exit too, so a loop's record goes,
  // and a round's has its ending.
  process.on("SIGINT", () => process.listenerCount("SIGINT") === 1 && leave());
  // The other signals that end the launch (below) are the user's stop too, while Ctrl-C counts: "cut off" is for a crash
  // (answers.md item 41). The run is stopped, as it would go on while the signal's exit waits for the servers; that exit
  // still comes, with the signal's own code, and a Ctrl-C after it is a first one.
  let signalled = false;
  const onSignal = () => {
    if (!stop.counting) return;
    signalled = true;
    ended("stopped");
    stop.stop();
  };
  for (const sig of exitSignals(process.platform)) process.on(sig, onSignal);
  return () => stop.pressed || signalled;
};
// A round of a timer loop (release 13a plan, part 2a; its C4 and C5): its loop's process starts it with a channel to it, and
// with the folder of the round's record in TACHI_LOOP_ROUND, and TACHI_LOOP_RESUMED set when that loop is carried on
// (part 2b, piece 39); nothing this launch starts is given either. A round whose loop's
// process has gone, or that must not run, ends here, having made and printed nothing; so does one whose record is not in this
// project's own folder of loops (the user's choice). When the channel closes later nothing more is spent: once the session
// runs, the ledger's stop ends the run, which then comes to its end; before that, what the launch has started is stopped
// (`close`), and the exit handlers write the ending and do what they do at any exit. Undefined in every other launch, and
// each line for a round below asks that first.
const startRound = async (folder: string) => {
  await new Promise((resolve) => setImmediate(resolve)); // so a channel closed by now is known to be
  const loops = loopsDir(process.cwd());
  const [id, roundId] = [path.basename(path.dirname(path.dirname(folder))), path.basename(folder)];
  if (!process.connected || folder !== roundFolder(loops, id, roundId)) process.exit(0);
  // `time`: the budget's time used, once there is one; `running`: the session runs, under the stop; `leaving`: the round's
  // own end has come, which closes the channel itself.
  const now = { time: () => 0, close: async () => {}, running: false, leaving: false };
  const stop = loopStop({ stopped: () => ended("stopped"), quit: () => quit() });
  let owner;
  try {
    owner = ownRound(loops, id, roundId, { time: () => now.time(), stop: stop.stop });
  } catch (err) {
    const error = errorText(err);
    console.error(visible(recordNotWritten(error)));
    await tellLoop(error);
    process.exit(1);
  }
  if (typeof owner === "string") process.exit(0);
  const { ledger, ended, handed } = owner;
  process.on("disconnect", () => {
    if (now.leaving) return;
    ledger.block("loopGone");
    ended("loopGone");
    if (!now.running) void now.close().finally(() => process.exit(1));
  });
  // Its time limit ends at its loop's deadline, however late the round started (C2); with a deadline there is always a limit.
  const start = handed.deadline === null ? undefined : handed.deadline - handed.limits.time!;
  const lines = loopLines((line) => console.error(line));
  return Object.assign(now, { id, owner, handed, start, given: roundLimits(handed), lines, stop, stopped: userStops(stop, ended) });
};
const roundIn = process.env.TACHI_LOOP_ROUND;
const ofResume = Boolean(roundIn && process.env.TACHI_LOOP_RESUMED);
delete process.env.TACHI_LOOP_ROUND;
delete process.env.TACHI_LOOP_RESUMED;
const round = roundIn ? await startRound(roundIn) : undefined;

// Release 6 design, "The settings file": a broken file stops the launch as a bad flag does; its warnings come first. Then
// release 5's order: no lead, a blank -p, --raw, then the flags. What the file holds is escaped, so a value such as an
// OSC 52 cannot act on the terminal (release 6 plan, choice 30).
const loaded = loadSettings();
if ("problem" in loaded) fail(visible(loaded.problem));
// The loop `tachi loop resume` carries on (release 13a, part 2b, piece 18), taken over: what takeOver gives, with the models
// a timer loop's next round will use, the launch's stop and its lines. `time`: the time the loop has used, which whoever runs
// it sets before "running again" is written; it throws until then, as a 0 would wipe that time. `handled`: the launch's own
// handlers of the signals that end it are on (endOnSignals). `end`: what a second Ctrl-C does, which a timer loop sets. A
// refusal ends the launch, as the loop's lock is held until the process ends. Undefined in every other launch.
const takeLoop = async (asked: NonNullable<typeof resumeAsked>) => {
  const loops = loopsDir(process.cwd());
  const now = {
    time: (): number => {
      throw new Error("time not set");
    },
    models: [] as (string | undefined)[],
    handled: false,
    end: quit as () => void,
  };
  const lines = loopLines((line) => console.error(line));
  let taken: TakenOver | undefined;
  const stop = loopStop({ stopped: () => taken?.owner.ended("stopped"), quit: () => now.end() });
  // Set up before the count, which listens for Ctrl-C itself: during its wait a Ctrl-C ends that wait, at any other moment the
  // launch. An until-done loop runs again a little before the run's own listener is on, so its record is told of the stop here.
  const stopped = userStops(stop, (how) => taken?.owner.ended(how), () => {
    taken?.owner.ended("stopped");
    quit();
  });
  // In that wait, which can be long, and after it, the other signals end the launch here until their own handlers are on.
  for (const sig of exitSignals(process.platform)) process.on(sig, () => now.handled || process.exit(128 + constants.signals[sig]));
  const got = await takeOver(loops, asked, {
    owner: { time: () => now.time(), stop: stop.stop, say: lines.say },
    count: (loop, limit) => countRounds(loops, loop, limit, launched),
    models: (start) => (now.models = roundModels(start, process.env, loaded.settings)),
  });
  if ("refused" in got) {
    for (const line of got.refused) console.error(line);
    process.exit(got.code);
  }
  taken = got;
  return Object.assign(now, taken, { start: taken.loop.start, lines, stop, stopped });
};
const carried = resumeAsked && (await takeLoop(resumeAsked));
// The launch's own handlers of the signals that end it, from which on a take-over's are quiet.
const endOnSignals = (handler: (sig: NodeJS.Signals) => () => void) => {
  for (const sig of exitSignals(process.platform)) process.on(sig, handler(sig));
  if (carried) carried.handled = true;
};
// The launch of a loop carried on goes by its record where any other goes by its command line, the variables and the settings
// file (piece 19): the flags read from here on are the saved ones, the lead's among them, so no other model comes in its place.
// A timer loop's lead is the one its next round will use, as its models that were not typed are read afresh (piece 25).
const again = carried && savedLaunch(carried.start, carried.limits, loaded.settings);
if (again) Object.assign(parsed, again.flags, { lead: carried.clock ? carried.models[0] : again.lead });
const safety = round?.handed.options ?? carried?.loop.start.options;
if (safety) loaded.settings = roundSettings(loaded.settings, safety);
// A project's MCP servers are read with the settings (release 8c plan, Task 9), at the launch only (Task 2), their
// warnings said with the settings', and shown with them in full screen (App.tsx).
const projectServers = readProjectFile(process.cwd(), process.env, loaded.warnings);
for (const warning of loaded.warnings) console.error(visible(warning));
const leadSpec = leadOf(parsed, process.env, loaded.settings);
// A timer loop carried on, or a round of one, as an until-done loop always has its saved lead.
if (!leadSpec && (carried || ofResume)) fail(noLeadNow(shownFile()));
if (!leadSpec) fail(`No lead model given. Pass --lead, set TACHI_LEAD, or put "lead": "<provider:model>" in ${shownFile()}.\n\n${HELP}`);
if (parsed.print !== undefined && !parsed.print.trim()) fail("-p needs a prompt"); // a blank one would still be a paid request
if (parsed.raw && (parsed.print === undefined || parsed.json)) fail("--raw works only with -p, and not with --json, which is already exact");
// Approved by the user, 2026-11-07 (release 8a final review).
if (parsed["fork-session"] && !parsed.continue && parsed.resume === undefined) fail("--fork-session works only with -c or -r");
if (parsed.raw) console.error("warning: --raw prints the answer exactly as the model wrote it; control codes in it can act on a terminal that shows it");
let options;
try {
  options = again?.options ?? resolve(parsed, process.env, loaded.settings);
  if (round) options.limits = round.given.limits;
} catch (err) {
  fail(errorText(err));
}
const refusal = loopRefusal(parsed, options); // release 13a plan, step 17
if (refusal !== undefined) fail(refusal);
// `/loop` is the window's: with -p it is refused before anything is sent or made, in a loop too, unless the user may type a
// skill of that name (release 13a plan, part 2a, piece 16). The registry opened to know that, which only reads, is the one
// the launch goes on with.
// So with -p `/loop` is not one of the commands that win over a skill of their name (plan-stage2c, D12).
const openSkills = () => Registry.open({
  home: os.homedir(), root: process.cwd(),
  commands: parsed.print === undefined ? NAMES : NAMES.filter((name) => name !== "/loop"),
});
const loopSkills = parsed.print !== undefined && typesLoop(parsed.print) ? await openSkills() : undefined;
if (loopSkills && !typedInPrint(parsed.print!, (spelling) => loopSkills.find(spelling))) fail(LOOP_IN_PRINT);
const { mode, effort, maxTasks, segments, speed, sandbox } = options;
// Checked once the options are resolved, so the flag and the file are caught alike, each named as its source.
// `never` only with copy mode, where nothing written reaches the folder before the user has reviewed it; live link is not
// enough (release 7 design, "Launching").
if (mode === "never" && sandbox !== "copy") {
  const source = parsed.mode === undefined ? `${SETTINGS}: "mode": ` : "--mode ";
  fail(`${source}never needs --sandbox copy, so nothing reaches your folder before you have reviewed it; launch with --sandbox copy --mode never.`);
}
const netLine = networkLine(parsed, sandbox);
if (netLine) console.error(netLine);

const root = process.cwd();
const errorFile = projectFile("errors", root);
const bus = new Bus();
// A new session's id, the box's label (sandbox/executor.ts) and its copy's name: a resumed session keeps its own id, and
// its box starts afresh (release 8a design, "Resuming"). A loop carried on keeps its id for all of these.
const sessionId = carried?.loop.start.id ?? randomUUID();
const stats = new Stats(bus);
const interactive = parsed.print === undefined;

// What a -p loop of either kind starts with: its one stop, its own lines, and its owner (core/loopOwner.ts), which takes the
// loop's lock and writes the first row of its record; without them the launch ends (release 13a plan, step 17). `end`: what a
// second Ctrl-C does.
const startLoop = (repeat: StartRow["repeat"], time: () => number, end: () => void) => {
  const lines = loopLines((line) => console.error(line));
  const stop = loopStop({ stopped: () => owner.ended("stopped"), quit: end });
  const { time: most, requests, cost } = options.limits;
  const start: StartRow = {
    row: "start",
    id: sessionId,
    name: parsed.name?.trim() || null,
    prompt: parsed.print!,
    repeat,
    limits: { rounds: options.maxRounds ?? null, time: most ?? null, requests: requests ?? null, cost: cost ?? null },
    options: savedOptions(options, leadSpec, loaded.settings),
  };
  let owner: NewLoop;
  try {
    owner = ownNewLoop(loopsDir(root), start, { time, stop: stop.stop, say: lines.say });
  } catch (err) {
    fail(visible(recordNotWritten(errorText(err))));
  }
  return { start, lines, stop, owner, stopped: userStops(stop, owner.ended) };
};
// The process of a timer loop's round: this program again, with the same Node options and environment, and a channel to it.
// Its output is this one's, and so is its console, if any: a terminal's Ctrl-C reaches both.
const startRoundProcess = (folder: string, args: string[], ending: ReturnType<typeof endAfterRound>): RoundProcess => {
  let child: ChildProcess | undefined;
  const exited = new Promise<Awaited<RoundProcess["exited"]>>((resolve) => {
    let message: RoundMessage | undefined;
    try {
      child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...args], {
        env: { ...process.env, TACHI_LOOP_ROUND: folder, ...(carried && { TACHI_LOOP_RESUMED: "1" }) },
        stdio: ["ignore", "inherit", "inherit", "ipc"], windowsHide: true,
      });
    } catch (error) {
      return resolve({ error }); // spawn throws some of the system's errors, and emits others
    }
    const { pid } = child;
    if (pid !== undefined) ending.began();
    child.on("message", (m) => (message = m as RoundMessage));
    child.on("error", (error) => pid === undefined && resolve({ error })); // a started one still comes to its exit
    child.on("exit", () => {
      ending.ended();
      resolve({ message });
    });
  });
  return { exited, letGo: () => void (child?.connected && child.disconnect()) };
};
// A timer loop, `tachi -p "<prompt>" --every <time>` (release 13a plan, part 2a), all of it: this process keeps the schedule
// and the record, and each round is a process of its own, so nothing below this runs here: no budget, model, session or
// box. What only a round can find, such as a missing key, the first round says. One carried on was taken over above, its rounds
// left behind counted; its start row, clock, limits and models are that take-over's (part 2b, piece 25).
if (options.every) {
  const models = carried?.models ?? [leadSpec, options.fallback, options.worker, options.judge];
  const unpriced = unpricedUnderCostAlone(options.limits, models);
  if (unpriced !== undefined) fail(visible(noPriceAtLaunch(unpriced)));
  const local = costAloneRefusal(options.limits, options.maxRounds, models);
  if (local !== undefined) fail(visible(local));
  const { shortest, longest = null } = options.every;
  const counts = options.timeCounts;
  const clock = carried?.clock ?? loopClock({ counts, held: 0, limit: options.limits.time ?? null, launched });
  const ending = endAfterRound((code) => process.exit(code));
  const end = () => ending.end(128 + constants.signals.SIGINT);
  if (carried) Object.assign(carried, { time: clock.time, end });
  const { start, lines, stop, owner, stopped } =
    carried ?? startLoop({ every: { shortest, longest }, typed: typedOptions(parsed) }, clock.time, end);
  try {
    if ("running" in owner) owner.running();
    else owner.runningAgain(carried!.limits);
  } catch (err) {
    fail(visible(recordNotWritten(errorText(err))));
  }
  if (carried) lines.say(carried.line);
  // A Ctrl-C in the wait for a round ends that wait, also when it is the first one, after another signal.
  process.on("SIGINT", () => (ending.waiting ? end() : stop.press()));
  // After userStops' own, which tells the owner and lets go of the round. The round is counted by the next process to have the
  // loop's lock.
  endOnSignals((sig) => () => ending.end(128 + constants.signals[sig]));
  const emit = (data: unknown) => void (parsed.json && console.log(jsonLine("loop", data)));
  const { how, failed } = await runTimer({
    loops: loopsDir(root),
    id: sessionId,
    counts,
    clock,
    schedule: timerSchedule({ shortest, longest }),
    start: (folder) => startRoundProcess(folder, roundArgs(start, parsed), ending),
    // A settings file that cannot be read now is the round's to say.
    models() {
      const now = loadSettings();
      return roundModels(start, process.env, "problem" in now ? {} : now.settings);
    },
    ledger: owner.ledger,
    signal: stop.signal,
    say: lines.say,
    emit,
    ended: owner.ended,
    keep: owner.keep,
  });
  process.exit(loopEnd({
    candidate: how, pressed: stopped(), ledger: owner.ledger, limit: undefined, owner, id: sessionId, lines, timer: { failed }, emit,
  }));
}
const gray = (line: string) => styleText("gray", visible(line), { stream: process.stderr });
// Said once, when a hook run by a shell is in force and there is no Git Bash (release 8b plan, choice 2).
const bashLine = gitBashLine(loaded.settings);
if (bashLine) console.error(gray(bashLine));

// Once per launch, after the settings and before the lead (release 8a plan, choice 10), and before any session is opened
// here: a lock this process holds would look like an earlier process's, left behind, to a sweep that names it by another
// path. The sweep and the sessions folder take their paths from one data folder string.
const data = dataDir();
const [keepDays, sweptAt] = [loaded.settings.cleanupPeriodDays ?? KEEP_DAYS, new Date()];
// The loops left unchanged as long go first, so that the sweep finds each one's conversation an ordinary one, and before the
// launch's own repair of merges (below), which says what it undoes. Nothing is said here, and what fails is left for a later
// launch (release 13a, part 2b, piece 32; loopExpiry.ts).
await expireLoops(data, keepDays, sweptAt, copyStep(data, docker)).catch(() => {});
for (const line of sweep(data, keepDays, sweptAt)) console.error(gray(line));
const sessions = sessionsDir(root, data);
let chosen = carried?.loop.start.id;
if (parsed.continue || parsed.resume !== undefined) {
  const terminal = interactive && process.stdin.isTTY === true;
  const c = chooseSession(sessions, { continue: parsed.continue, resume: parsed.resume, print: !interactive, terminal });
  if ("fail" in c) fail(visible(c.fail));
  if (interactive && !terminal) fail(NO_TERMINAL); // before a held session is copied for a window that cannot start
  chosen = "id" in c ? c.id : await (await screens()).drawSessions(c.list, c.name, loaded.settings);
  if (chosen === undefined) process.exit(0); // the list closed: nothing to open
}
// Opened, mended and read before anything starts, the instruction files' question and the sandbox among them, so a
// session that cannot be read starts nothing (release 8a design, "When something goes wrong"). Its lock is let go at
// /clear, /resume and /branch and when the window closes (release 8a plan, choice 8), and at the process's exit at the
// latest, however it exits (lock.ts).
let saved: Saved | undefined;
if (chosen !== undefined) {
  const got = openSaved(sessions, chosen, { fork: parsed["fork-session"] === true, loop: carried?.loop.start.id });
  if ("problem" in got) fail(visible(got.problem));
  saved = got;
}

// The launch's one budget controller (release 12a plan, step 13), made from the limits and how time counts before any
// provider is, so every provider made here or later (by /lead, a live edit or a skill) is metered by it. Its hit reports
// become the `limit` event, in the plan's section 3.10 form: seconds, a count, or US dollars, the unknown path and money
// set aside for a Claude Code task (release 12c plan, step 8) as "cost" with the confirmed dollars (a limit is only hit
// while it is set). Its fault reporter says W44 on stderr with -p; the window says it red itself (App.tsx; step 20).
// A loop carried on starts from what its record says was used.
const budget = new Budget({
  limits: options.limits, counts: options.timeCounts, start: round?.start ?? launched, used: carried?.loop.used,
});
if (round) {
  round.time = () => budget.snapshot().time.used;
  budget.ledger = round.owner.ledger;
}
if (carried) carried.time = () => budget.snapshot().time.used;
// A timer loop's round tells the user its whole loop's figures, here and in -p's lines (release 13a; answers.md items 178 (b)
// and 182 (a)).
const figures = () => (round ? loopFigures(budget.snapshot(), round.handed.before) : budget.snapshot());
budget.onHit((reason) => {
  const s = figures();
  if (reason === "time") bus.emit("limit", { limit: "time", used: s.time.used / 1000, max: s.time.max! / 1000 });
  else if (reason === "requests") bus.emit("limit", { limit: "requests", used: s.requests.used, max: s.requests.max! });
  else bus.emit("limit", { limit: "cost", used: s.cost.used / UNITS_PER_DOLLAR, max: s.cost.max! / UNITS_PER_DOLLAR });
});
if (!interactive) budget.onFault((e) => console.error(visible(stopFault(errorText(e), true))));
// The launch's one server object (release 12c plan, step 24), made from the two settings and given to every provider
// made here or later, so a llamacpp or ollama lead starts its server when nothing answers. Its grey lines are notes, as
// W78's are: grey in the window, on stderr with -p; once the window has closed, on stderr. A start command runs in the
// project folder. It is stopped at every end of the session (below), and a crash leaves what it started to the exit's
// kill (exec/local.ts, running).
let serverNote: (line: string) => void = (line) => void bus.emit("note", line);
const localServers = new LocalServers({
  ...(loaded.settings.llamaServer && { llamaServer: loaded.settings.llamaServer }),
  ...(loaded.settings.ollamaServer && { ollamaServer: loaded.settings.ollamaServer }),
  grey: (line) => serverNote(line),
  cwd: root,
});
const makeProvider = (spec: string): Provider => createProvider(spec, { effort, budget, servers: localServers });
// A value came from the settings file when no flag gave it, nor a variable where it has one (an empty variable is unset).
const fromFile = (flag: string | undefined, variable?: string) => flag === undefined && !variable;
// A spec the settings file gave names its entry, as one from a flag or variable names the flag (the plan's choice 8). Each
// caller escapes the whole message with visible(), as the spec may come from the file (choice 30).
const named = (entry: string, file: boolean, flag = "") => (file ? `${SETTINGS}: "${entry}": ` : flag);
// Ends the launch as this model cannot be made; `where` is what named gives. A loop carried on that comes here, an until-done
// one, has all its models from its record, so its line names the loop and the saved model, and neither the file nor a flag
// (release 13a, part 2b, piece 39). So does a round of a timer loop carried on, for a model that was typed for the loop: only
// those are among its flags (roundArgs).
const notMade = (entry: "lead" | "fallback" | "worker" | "judge", spec: string, where: string, error: string): never => {
  const loop = ofResume && parsed[entry] ? round?.id : carried?.start.id;
  fail(visible(loop === undefined ? `${where}${error}` : savedModelGone(loop, entry, spec, error.replace(OTHER_LEAD, ""))));
};
// A Claude Code worker's name where a model is to be made ends the launch with W114 before the model is made, named as a
// bad spec is, a variable by its flag (release 12c plan, step 2; Q5 answer 1).
const notAWorker = (entry: "lead" | "fallback" | "worker" | "judge", spec: string, file: boolean) => {
  if (isClaudeCode(spec)) notMade(entry, spec, named(entry, file, `--${entry} `), workerAsModel("", spec));
};
const launchLead = (): Provider => {
  notAWorker("lead", leadSpec, fromFile(parsed.lead, process.env.TACHI_LEAD));
  try {
    return makeProvider(leadSpec);
  } catch (err) {
    return notMade("lead", leadSpec, named("lead", fromFile(parsed.lead, process.env.TACHI_LEAD)), errorText(err));
  }
};
// A resumed session's lead is the one it last used, unless --lead is given; one that is no longer set up gives way to
// the launch's own, with a line (release 8a design, "Resuming"; plan, choice 13).
const savedLead = parsed.lead === undefined ? saved?.read.lead : undefined;
let leadLine: string | undefined;
let lead: Provider;
let fallback: Provider | undefined;
// A saved lead or a skill's model that is a Claude Code worker's name is not set up either, W114 with nothing before it
// the reason (release 12c plan, step 2; answers.md items 14 and 18).
const makeNotWorker = (spec: string): Provider => {
  if (isClaudeCode(spec)) throw new Error(workerAsModel("", spec));
  return makeProvider(spec);
};
try {
  lead = savedLead !== undefined && savedLead !== leadSpec ? makeNotWorker(savedLead) : launchLead();
} catch (err) {
  leadLine = leadGone(savedLead!, err, leadSpec); // only the saved lead's failure comes here: launchLead's ends the launch
  lead = launchLead();
}
try {
  if (options.fallback) notAWorker("fallback", options.fallback, fromFile(parsed.fallback));
  if (options.fallback) fallback = makeProvider(options.fallback);
} catch (err) {
  notMade("fallback", options.fallback!, named("fallback", fromFile(parsed.fallback), "--fallback: "), errorText(err)); // otherwise it reads like a bad lead
}
// Without --worker, a subagent uses the model leading when it starts.
let worker: Provider | undefined;
try {
  if (options.worker) notAWorker("worker", options.worker, fromFile(parsed.worker, process.env.TACHI_WORKER));
  if (options.worker) worker = makeProvider(options.worker);
} catch (err) {
  notMade("worker", options.worker!, named("worker", fromFile(parsed.worker, process.env.TACHI_WORKER), "--worker: "), errorText(err));
}
// The judge for auto mode is made now, so a bad one stops the launch as a bad --worker does (release 7 plan, Task 7), and
// the gate gets it (Task 10). Unset (an empty --judge turns the file's off), the lead leading at each action judges
// (judgeOf), as a subagent gets the lead leading when it starts.
let judgeProvider: Provider | undefined;
try {
  if (options.judge) notAWorker("judge", options.judge, fromFile(parsed.judge));
  if (options.judge) judgeProvider = makeProvider(options.judge);
} catch (err) {
  notMade("judge", options.judge!, named("judge", fromFile(parsed.judge), "--judge: "), errorText(err));
}
// A dollar limit that cannot hold ends the launch (release 12a plan, step 13; W20): a cost limit with neither a time nor
// a request limit, and a model taking part that has no price: the lead in use (a resumed session's saved lead
// included), the fallback, the worker or the judge.
const noPrice = budget.unpriced([lead, fallback, worker, judgeProvider].flatMap((p) => (p ? [p.id] : [])));
if (noPrice !== undefined) fail(visible(noPriceAtLaunch(noPrice)));
// A loop with the cost limit alone, and a model taking part that costs nothing (release 13a plan, step 17; W16): asked now,
// and again before each round (below). A timer loop's round asks it once, here.
const costRule = () => {
  const rounds = round ? round.given.rounds : options.maxRounds;
  const line = costAloneRefusal(options.limits, rounds, [lead.id, fallback?.id, worker?.id, judgeProvider?.id]);
  return line === undefined ? undefined : visible(line);
};
if (parsed.until !== undefined || round) {
  const line = costRule();
  if (line !== undefined) {
    round?.owner.ended("local");
    fail(line);
  }
}

// Before the instruction files are read, so nothing is asked with no terminal to answer.
if (interactive && !process.stdin.isTTY) fail(NO_TERMINAL);
// Git's settings files, hooks folders and git folders are read once at launch and protected for the whole session
// (release 7 plan, Task 8; choices 57 and 59). Without git, only the fixed list applies (choice 11). If git's run fails,
// only the fixed list applies, and the launch says so here and again in full screen (App.tsx).
// In live link its launch's first steps read them (clilib.ts, sandboxReady; release 7 plan, Task 16), and refuse when they
// cannot be read; in copy mode they read them too, then take the snapshot, going on without git's settings as here (Task
// 21). Ctrl-C while the image builds, with raw mode off, stops the launch.
let protection: Protection = protectionOf(undefined);
let gitLine: string | undefined;
let ready: Ready | undefined;
// The executor stops running commands, and the sandbox's box is removed (src/sandbox/executor.ts), from "exit" handlers,
// which dying by a signal skips. SIGQUIT is ignored while the editor has the terminal (clilib.ts, exitOn). Set before the
// sandbox's launch, so a SIGTERM or SIGHUP during it, the copy among them, runs them too (Task 21's quality review).
// Once the MCP servers are made (below), a signal stops them first, as the window's and -p's exits do, waiting at most
// choice 3's wait (stopSoon; release 8c plan, Task 9).
let mcpServers: Servers | undefined;
// Then, of long-term memory, only this window's "in use" file is removed (8d plan, step 27), once it is made (below).
let memoryKilled: (() => void) | undefined;
// And search is closed beside the servers, its process stopped (release 11 plan, step 16), once it is made (below).
let searchClose: (() => Promise<void>) | undefined;
const stopServers = () => {
  localServers.stop(); // and the local model servers it started (release 12c plan, step 24)
  return Promise.all([mcpServers ? stopSoon(mcpServers) : undefined, searchClose?.()])
    .then(() => {})
    .finally(() => memoryKilled?.());
};
endOnSignals((sig) => exitOn(sig, programRunning, stopServers));
if (round) round.close = stopServers;
// A -p loop (release 13a plan, step 17), `tachi -p "<prompt>" --until "<command>"`, made before the copy is listed, before any
// other lock is taken and before its session's file is made (R4). From here each of the loop's requests passes the owner's
// ledger, which refuses them until the loop runs, and an exit before that removes the record. Undefined in every other
// launch, and each line for a loop below asks that first. One carried on was taken over above, and its record is not made or
// removed here.
const loop = parsed.until === undefined ? undefined
  : carried ? { until: parsed.until, ...carried }
  : { until: parsed.until, ...startLoop({ until: parsed.until }, () => budget.snapshot().time.used, quit) };
if (loop) budget.ledger = loop.owner.ledger;
const looped = loop ?? round; // for what a loop and a timer loop's round do alike: their stop, and their own lines
// Copy mode's copy is removed when the launch ends before the session starts, however it ends (clilib.ts, dropOnExit).
// From the image's steps until the box has started, Ctrl-C, with raw mode off, ends the launch through process.exit, so
// the exit handlers remove the copy and any box already started (executor.ts); at the instruction files' question, it
// is read as a key, and exits the same way (askAtStart). Never for a loop carried on: its kept copy holds the loop's work and
// the user's edits, and the removal is of the whole folder (release 13a, part 2b, piece 21).
const keepCopy = sandbox === "copy" && !carried ? dropOnExit(path.join(dataDir(), "copies", sessionId)) : undefined;
// Release 12b plan, step 31 (choice 10): before the sandbox is set up, whose set-up can already make the project's
// .tachikoma, and before anything else writes to the project, the writer copies of sessions that have ended are settled,
// a merge a crash cut short undone first (writerCopy.ts, recoverWriters), whether or not this launch has a sandbox. The
// launch waits for it. W78, while another process holds a lock it waits for, is said at once, grey, as the launch's own
// lines before the window are. What it did (W79, W80) is said on stderr with -p, and in the window under the start-up
// box, as the sandbox's lines are. A recovery that fails says nothing, and leaves the copies for a later launch.
// A loop carried on in its kept copy goes on only when the recovery answers that this copy is clear of a merge cut short: one
// that fails, or gives no answer, refuses it too (release 13a, part 2b, piece 21).
const owns = carried && sandbox === "copy" ? sessionId : undefined;
const repaired = await recoverWriters({ data, say: (line) => console.error(gray(line)), ...(owns !== undefined && { owns }) })
  .catch((err: unknown): Repaired => ({ lines: [], loop: { kind: "unknown", error: errorText(err) } }));
const notClear = owns === undefined ? undefined : repairRefusal(owns, { loop: { kind: "outstanding" }, ...repaired });
if (notClear) fail(notClear.map((line) => visible(line)).join("\n"));
const recovered = repaired.lines;
if (!interactive) for (const line of recovered) console.error(gray(line));
// What a loop carried on says after a line of the sandbox's set-up that advises --sandbox or --network; the launch then ends,
// and nothing removes the loop's copy (above). A round of one says it too, but of no copy: each has its own. Nothing in every
// other launch (release 13a, part 2b, piece 39).
const stays = (carried || ofResume) && { stays: sandboxStays(carried !== undefined && sandbox === "copy") };
if (sandbox !== "off") {
  const stop = new AbortController();
  // `on`, not `once`: a second Ctrl-C during a long step, the copy among them, must not get Node's default exit, which
  // skips the exit handlers and would leave a half-made copy.
  const onInt = () => stop.abort();
  process.on("SIGINT", onInt);
  const io = {
    ...(interactive ? { ask: askAtStart } : {}),
    out: (line: string) => console.log(line),
    err: (line: string) => console.error(line),
    note: (line: string) => console.error(styleText("gray", line, { stream: process.stderr })),
    signal: stop.signal,
    ...stays,
  };
  const its = carried ? { loop: sessionId, loops: loopsDir(root, data) } : { session: sessionId };
  const got = await sandboxReady(root, io, sandbox === "copy" ? its : undefined);
  process.off("SIGINT", onInt);
  if ("exit" in got) process.exit(got.exit);
  ready = got;
  gitLine = got.gitLine;
  process.on("SIGINT", quit);
} else {
  try {
    protection = protectionOf(await gitSettings(root));
  } catch (err) {
    gitLine = gitUnread(err);
    console.error(gitLine);
  }
  // A folder that ignores letter case where the system does not, such as WSL's /mnt/c, has protected paths ignore it too.
  // Windows and macOS fold case anyway. A folder the probe cannot read counts as ignoring case, so more is protected.
  if (process.platform !== "win32" && process.platform !== "darwin") {
    try {
      protection.ignoresCase = ignoresCase(root);
    } catch {
      protection.ignoresCase = true;
    }
  }
}
// The user's own rules (release 7 plan, Task 4). A kind switched off is said at each launch (checkOffLine), and again in
// full screen (App.tsx).
const rules = loaded.settings.dangerousCommands ?? NO_RULES;
const offLine = checkOffLine(rules);
if (offLine) console.error(offLine);

// Read once, at the start (release 4 design, "Instruction files"). TACHI_INSTRUCTIONS_TOP moves where
// the walk down to the project starts, so tests never read the user's files. Each answer about a file outside the project
// is kept, for a shortening's prompt to give again (systemAgain).
const instructionsAt = { root, codexHome: process.env.CODEX_HOME || undefined, top: process.env.TACHI_INSTRUCTIONS_TOP || undefined };
const asked = new Map<string, boolean>();
const answer = async (reached: Reached[]): Promise<boolean> => {
  // As read_file reads outside the project then.
  if (mode === "never") return true;
  if (!interactive) {
    console.error(headlessLeftOut(reached));
    return false;
  }
  return askAtStart(approvalQuestion(reached));
};
const instructions = await readInstructions(instructionsAt, async (reached) => {
  const yes = await answer(reached);
  for (const r of reached) asked.set(r.path, yes);
  return yes;
});
// The MCP servers, the user's entry winning a name both files give (release 8c design, "A project's servers"). The
// sandbox's network is "none" with the sandbox off; with it on and its network off, only the servers in the box start
// (8c-2a plan, Task 6). mcpSandbox is the same with the box's kind, as Servers makes it: where each server runs, and
// which of a project server's answers counts (Task 8).
const mcpConfigs = mergeServers(loaded.settings.mcpServers ?? [], projectServers);
// The allowed sites in force, as the settings file gave them at the launch, given alike to the servers, the box's start
// and every build of the lead's prompt (launch, /clear, each shortening), each of which reads them only with the
// network "sites" (8c-2b plan, Step 11).
const sites = loaded.settings.allowedSites ?? [];
const mcpNetwork = sandbox === "off" ? "none" : options.network;
const mcpSandbox: McpSandbox =
  sandbox === "off"
    ? null
    : options.network === "sites"
      ? { kind: sandbox, network: "sites", sites }
      : { kind: sandbox, network: options.network };
// The project's answers (choice 24), read once, when a project's server needs one; readPrivate's note that it made the
// file private is grey, as the launch's other notes are. A file that cannot be read leaves every project server
// unanswered: Servers says why in red (Task 5), and in the window each is asked about again, its answer kept for this
// launch only (launchOnly), as nothing can be written there.
const projectAnswers = answersOnce(root, data, (line) => console.error(gray(line)));
const launchOnly = launchAnswers();
// In the window, after the instruction files' question, one question per project server that starts in this sandbox
// and is not yet answered for it (choice 23; 8c-2a plan, Task 8): with the box's network off, only those in the box.
// -p asks nothing: it starts only those already said yes to. An answer that could not be saved still holds for this
// launch; its red line is said in the window, as the unreadable answers' is (choice 50).
const unsaved: string[] = [];
if (interactive) {
  const answersNow = () => {
    try {
      return projectAnswers();
    } catch {
      return launchOnly;
    }
  };
  await askServers(mcpConfigs, mcpSandbox, answersNow, askAtStart, (line) => unsaved.push(line));
}
// Long-term memory (8d plan, step 27). Two things, kept apart. The service is given to the lead's session whenever
// memory is not switched off, set up or not, and asked at each turn, so a set-up that ends during the conversation
// saves its turns, gives its note and lessons and asks for lessons at once (Q1). Whether memory is on at the launch is
// worked out once, here: set up already, a ready environment for the shipped lock file or the user's own MemPalace
// (both "setting up" until joined), and it fixes only the three tools, the prompt's line and the subagents' line. Not
// set up, unless "Don't ask again" was answered, the window says the design's line without uv, and otherwise asks;
// -p never asks and says nothing. Set up already, memory joins with or without uv, which only the install needs.
// Started, or set up on "Yes", once the bus's listeners are on (below).
const memoryAt = memoryPaths(data);
const memory = new Memory({ memory: options.memory, bus, lead: () => session.lead.id, paths: memoryAt });
memoryKilled = () => memory.killed();
const memoryOn = memory.state.is === "setting up";
const room = roomName(root); // the host's folder, also in the sandbox (step 16)
let settingUp = false;
let noUv: string | undefined;
// After "Don't ask again", nothing is said, the line without uv included (the user's choice after step 27's review).
if (interactive && memory.state.is === "not set up" && !dontAsk(memoryAt)) {
  if (!uvProgram()) noUv = NO_UV;
  else {
    const answer = await askMemory();
    // The lines after the answer (approved 2026-11-20).
    if (answer === "Yes") {
      settingUp = true;
      console.log(MEMORY_WORDS.settingUpNow);
    } else if (answer === "Don't ask again") {
      try {
        recordDontAsk(memoryAt);
      } catch {
        // not kept: the next launch asks again
      }
      console.log("Long-term memory stays off. /memory setup sets it up later.");
    }
  }
}
// Search by meaning (release 11 plan, step 16): what the launch does is launch.ts's, from the setting, the mode,
// whether search is installed, the saved answer for the installed encoder, what is published and whether uv is found;
// the cards are looked for only where the window may set search up. Its question is asked as the others before the
// screen (askAtStart), yes or no, and the lines after the answer printed as memory's; a no is saved, so it is not
// asked again. The service is made beside memory's, with no building in -p, and started, or approved on the yes, once
// the bus's listeners are on (below).
const searchReady = options.search ? isInstalled(searchPaths(data)) : null;
const searchFacts = {
  search: options.search,
  interactive,
  installed: searchReady !== null,
  answer: options.search ? answerFor(root, ENCODER, data) : null,
  record: options.search
    ? (await published(indexFolder(root, data), searchReady)).record
    : { state: "nothing" as const },
  uv: uvProgram() !== null,
  system: process.platform,
  arch: process.arch,
};
const card = needsCard(searchFacts) ? await findCard() : undefined;
const searchAtLaunch = searchLaunch({ ...searchFacts, ...(card && { card }) });
let searchYes = false;
if (searchAtLaunch.ask) {
  searchYes = await askAtStart(`${searchAtLaunch.ask.question} [y/n]`);
  if (!searchYes) {
    try {
      await saveAnswer(root, "no", ENCODER, data);
    } catch {
      // not kept: the next launch asks again
    }
  }
  for (const line of searchYes ? searchAtLaunch.ask.yes : [searchAtLaunch.ask.no]) console.log(line);
}
const search = new Search({
  search: options.search,
  root,
  bus,
  lead: () => session.lead.id,
  building: interactive,
  data,
  ...(card && { card }),
});
searchClose = () => search.close();
// Each request's time limit (the user's choices): a search 3.4 s (M8, step 11; Q9), an add 13 s, 5 times the slowest
// whole part's add, 2,565.4 ms (decided at step 22 for the saver, and before step 27 for the tools and a lesson's
// store), and the exit's last save 14 s (M2, step 10).
const SEARCH_LIMIT = 3_400;
const ADD_LIMIT = 13_000;
const LAST_SAVE = 14_000;
// /memory's two counts (the user's choice at step 28): 5 times the slowest pair measured, 3,612.6 ms, sent behind a
// 100,000-character save of the launch's catch-up (step 28's run 3; the record is build-step-28.md, section 10).
const COUNT_LIMIT = 18_100;
// One saver per palace in this process (step 22); its save lock in Tachikoma's memory folder, or in memory/use/ for the
// user's own MemPalace, which two such palaces share and take turns on (decided at step 22).
const saver =
  options.memory === "off"
    ? undefined
    : new Saver({
        memory,
        bus,
        room,
        folder: options.memory === "own" ? memoryAt.root : path.join(memoryAt.root, "use"),
        timeout: ADD_LIMIT,
      });
const saveLast = saver && { limit: LAST_SAVE, run: saver.run };
// A set-up in the background, on the launch's "Yes" or on /memory setup's yes (step 28), and its line once memory is
// on (approved 2026-11-20; Q1: its tools wait for the next launch). A set-up that fails says why as memory's own row.
const setUpMemory = () => {
  const done = (s: MemoryState) => {
    if (s.is === "setting up") return;
    bus.off("memory", done);
    if (s.is === "on") bus.emit("note", MEMORY_WORDS.setUp);
  };
  bus.on("memory", done);
  memory.setUp();
};
// The three tools, only when memory is on at the launch (step 23): "all" searches Tachikoma's wing, or the whole of the
// user's own palace (the design's section 3).
const remembering = memoryOn
  ? memoryTools({
      memory,
      room,
      everything: options.memory === "own" ? "wing" : "palace",
      session: () => session.id,
      timeouts: { search: SEARCH_LIMIT, add: ADD_LIMIT },
    })
  : undefined;
// Then the box: leftover boxes removed, the box started and its node checked (sandboxStart). From here the model works in
// it, on /work (choice 19). Its launch lines are grey in the interface, and on stderr with -p.
let box: Started | undefined;
if (ready) {
  console.error(styleText("gray", "Starting the sandbox...", { stream: process.stderr })); // the user's words: the start takes seconds
  const startOpts = {
    network: options.network,
    sites,
    limits: loaded.settings.sandboxLimits,
    session: sessionId,
    memory: memoryOn,
    data,
    ...(loop && sandbox === "copy" && { name: `tachikoma-loop-${sessionId}` }), // one box at a time over a loop's copy (R4)
  };
  // The box starts inside its folder's merge lock (release 12b plan, step 31): W78 grey while another process holds it.
  const started = await sandboxStart(root, ready, startOpts, {
    err: (line) => console.error(line),
    note: (line) => console.error(gray(line)),
    ...stays,
  });
  process.off("SIGINT", quit);
  if ("exit" in started) process.exit(started.exit);
  box = started;
  keepCopy?.(); // the session starts: from here the copy is kept, for the review or `tachi review`
  if (!interactive) for (const line of box.lines) console.error(line);
}
// With the sandbox off, the lead's host workspace may read, never write, the work/ and conflicts/ folders of its own
// session's kept writer copies (release 12b plan, steps 6 and 20): filled in at the launch and as each copy is kept, and
// listed afresh when the window switches conversation, only the open conversation's (Codex's review, answer 130).
const leadPlaces: Place[] = [];
const leadKeptPlaces = leadKept(leadPlaces, data, () => session.id);
const where = box ?? { root, executor: new LocalExecutor(), workspace: new LocalWorkspace(root, leadPlaces) };
// The store of the lead's file copies and the place they are taken in: the window's, with the setting as the launch
// read it (release 9 plan, step 12).
const checkpoints = checkpointsOf({
  interactive,
  enabled: loaded.settings.fileCheckpointingEnabled,
  sandbox,
  launch: sessionId,
  workspace: where.workspace,
});
// The launch's setup and date (system prompt plan, Tasks 1-2): the prompt is built with them, and the start line and
// a resume's compare record them (Tasks 5-6). The lead's prompt is built where its commands run, /work in the box.
const setupNow = () => setupOf(root, sandbox, options.network);
const launchSetup = setupNow();
const today = localDate();
const leadPrompt = (date: string, setup: Setup, leadId: string) =>
  systemPrompt({ root: where.root, date, setup, lead: leadId, sites, memory: memoryOn, headless: !interactive });
const first = leadPrompt(today, launchSetup, lead.id);
const system = [first, instructions.text].filter(Boolean).join("\n\n");
// The MCP servers, made once the sandbox has started, and started once the bus has its listeners (release 8c plan, Task
// 9). With the sandbox on they are given its box, where its local servers start, unless marked "host" (8c-2a plan, Task
// 6); a server on this computer works in the project's own folder. A project's server starts on a yes for this
// launch's setup, where it runs or whether its headersHelper runs, as askServers keeps it (Task 8).
const mcpBox =
  box && sandbox !== "off" ? { id: box.box.id, kind: sandbox, state: box.box.state, run: docker } : undefined;
const servers = new Servers(mcpConfigs, {
  root,
  env: process.env,
  bus,
  answers: projectAnswers,
  unread: launchOnly,
  network: mcpNetwork,
  sites,
  ...(mcpBox && { box: mcpBox }),
  // Read only when a line is said, from startAll on, once the session below exists.
  lead: () => session.lead.id,
  // The remote servers' sign-ins, kept in the data folder (release 8c plan, Task 11); readPrivate's note that it made the
  // file private is grey, as the servers' other notes are, and a damaged file's line red, as their failures are (choice
  // 57). -p cannot sign in, and says so of a server that needs it.
  auth: new AuthStore(
    data,
    (line) => bus.emit("mcp-note", line),
    (message) => bus.emit("error", { kind: "mcp", attempted: "MCP sign-ins", message, lead: session.lead.id }),
  ),
  headless: !interactive,
});
mcpServers = servers;

let declined = false;
let ask: Ask = async (summary, _detail, owner, _plain, warnings) => {
  declined = true;
  console.error(headlessDeclined(summary, owner?.name, warnings));
  return false;
};
// The judge reads the session's prompts and calls at each action, and the instruction files' text as read above (Task 10).
const gate = new PermissionGate(mode, (...a) => ask(...a), interactive ? undefined : "Not allowed in -p mode, where nobody can approve it", {
  ...(box?.gate ?? { root }),
  headless: !interactive,
  judge: judgeOf(judgeProvider, () => session, instructions.text, bus),
  // In -p a call a PreToolUse hook refused fails the run, as a refusal the ask reports does (the user's choice, 2026-11-09).
  ...(interactive ? {} : { hookRefused: () => void (declined = true) }),
});
gate.rules = rules;
const shell = box?.gate.shell ?? shellOf("host"); // the shell tool's, which the window's rows fold by (release 8c plan, Task 15)
gate.protection = box?.protection ?? protection;
// The user's hooks, one object for the window, handed to the lead's session and, through Tasks, each subagent's (release
// 8b plan, "Architecture"; Task 6). They run in the project's real folder, and are sent its real paths, or the box's in
// copy mode (design, "Tool hooks"). Its left-out rows, for /hooks, are the launch warnings' (Task 1; settings.ts, Loaded).
// The budget controller is asked before any of them runs, and its stop ends them (release 12a plan, step 18).
const hooks = new Hooks(
  hooksOf(loaded.settings, loaded.hooksLeftOut),
  {
    sessionId: () => session.id,
    transcript: () => session.transcript?.file,
    root,
    mode: () => gate.mode,
    effort: () => session.lead.effort, // the lead's in force, so a live change is sent; only Anthropic's has one
    lead: () => session.lead.id,
  },
  bus,
  budget,
);
// mcp_tool hooks reach the servers only through this, the subagents' Hooks too (release 8c plan, Task 8); a server's forms
// fire the Elicitation hooks (Task 12).
hooks.useServers(servers);
servers.forms.useHooks(hooks);
const paths = pathsFor(root, box ? { mode: sandbox === "copy" ? "copy" : "live" } : null);
// ctx.root and the workspace's root are one place: /work in the box (Task 14's review).
const { executor, workspace } = where;
// Files may have changed (release 11 plan, step 15; Q10), each word going to the lead's session, which calls search's
// refresh once at the turn's end, or at once outside a turn. In copy mode the file tools, the shell, a skill's
// commands, a background command's ending and a rewind change the box's copy, which the index never follows (2b item
// 16): only a hook's command, run in the real folder, counts there (Q10 (iii)(a)), and the others are not connected or
// are let through only after a hook's. A background command stopped by the window's or the run's close counts for
// nothing, so no refresh starts from the shutdown (the step 15 review): a command that close stopped is the only one
// stopped with no one named as stopping it (tasks.ts). Never throws, as a word comes from a turn's end, a tool, a
// rewind or Tasks (the step 15 review).
const copyMode = sandbox === "copy";
let hookRan = false;
const filesChanged = () => {
  try {
    if (copyMode && !hookRan) return;
    hookRan = false;
    search.refresh();
  } catch {
    // the refresh's own failure is search's to say
  }
};
const closedTasks = () =>
  tasks.all.some((t) => t.kind === "command" && t.state === "stopped" && t.stoppedBy === undefined);
// A writer's kit (release 12b plan, steps 18 and 20), with the sandbox off: delegate's `write` starts a subagent that
// writes in its own copy of the project, merged back into the project when it ends (writer.ts, mergeCopy), through the
// lead's gate; the lead's session is told files changed, so its index and file-change hooks see the merge, and records the
// merge's files for Restore code as its own writes are (step 22); a kept copy's folders become places the lead may read.
// Step 26: with the sandbox live or copy, a writer's copy is taken through the lead's box from the folder that box runs
// over, it runs in a box of its own (writerBox.ts), and its merge goes into that folder through the lead's box, with the
// backups where A4 says: the project's .tachikoma in live mode, the session copy's own in copy mode. Its kept copy's
// folders are not places the lead may read, as its file tools work in its box; W70 gives a conflict's markers instead.
const boxed = box;
const boxFolder = boxed?.copy ? path.join(boxed.copy.folder, "work") : root;
const kit: Kit | undefined =
  boxed
    ? {
        folder: boxFolder,
        data,
        session: () => session.id,
        ...(copyMode ? { copy: sessionId } : {}),
        tools: remembering ? [...WRITER_TOOLS, remembering.search] : WRITER_TOOLS,
        instructions: instructions.text,
        box: {
          lead: boxed.workspace,
          shell: "bash",
          start: (copy, id) => startWriterBox(boxed.writer, copy, id, session.id),
          fits: writerFits(boxed.writer),
          // A Claude Code task's own box (release 12c plan, steps 15 and 16).
          claude: (task, id) => startClaudeBox(boxed.writer, sites, task, id, session.id),
        },
        merge: (copy, answer, writer) =>
          mergeCopy(copy, answer, writer, {
            gate,
            folder: boxFolder,
            box: boxed.workspace,
            data,
            where: copyMode ? WHERE.copy : WHERE.project,
            filesChanged: () => session.filesMayHaveChanged(),
            say: (line) => bus.emit("note", line),
            record: () => session.recordMergeMany(),
            ...(copyMode ? { backups: { kind: "session", data, copy: sessionId } as const } : {}),
          }),
      }
  : sandbox === "off"
    ? {
        folder: root,
        data,
        session: () => session.id,
        tools: remembering ? [...WRITER_TOOLS, remembering.search] : WRITER_TOOLS,
        instructions: instructions.text,
        merge: (copy, answer, writer) =>
          mergeCopy(copy, answer, writer, {
            gate,
            folder: root,
            data,
            where: WHERE.project,
            filesChanged: () => session.filesMayHaveChanged(),
            say: (line) => bus.emit("note", line),
            record: () => session.recordMergeMany(),
          }),
        kept: leadKeptPlaces.kept,
      }
    : undefined;
// The dollar-limit check with a skill's model and everyone taking part now (release 12a plan, step 21; A18): the lead,
// its fallback, the worker, the judge, and each running or waiting subagent's models.
const unpricedWith = (spec: string): string | undefined => {
  const now = [session.lead, session.fallback, tasks.worker, judgeProvider].flatMap((p) => (p ? [p.id] : []));
  return budget.unpriced([spec, ...now, ...tasks.takingPart()]);
};
const tasks: Tasks = new Tasks({
  bus,
  max: maxTasks,
  worker: () => worker ?? session.lead,
  ...(fallback ? { fallback } : {}),
  // The same instructions as the lead.
  system: [box?.subagentSystem ?? subagentPrompt(root, memoryOn), instructions.text].filter(Boolean).join("\n\n"),
  tools: remembering ? [...SUBAGENT_TOOLS, remembering.search] : SUBAGENT_TOOLS, // memory_search too, on at launch
  ctx: { root: where.root, executor, workspace, gate },
  transcript: () => session.transcript, // each subagent saves beside the lead (release 8a plan, Task 5)
  hooks,
  paths,
  mcp: servers, // each subagent's own MCP tools, its trusted read-only ones only (Task 7)
  // A background command's time limit, under -p only (background commands plan, choice 8 and Task 11).
  ...(interactive ? {} : { limits: { started: HEADLESS_LIMIT, moved: HEADLESS_LIMIT, most: MOST_TIMEOUT } }),
  ...(!copyMode && {
    commandEnded: () => {
      if (!closedTasks()) session.filesMayHaveChanged();
    },
  }),
  budget, // asked before each subagent and command starts (release 12a plan, steps 16 and 17)
  interactive, // how each subagent tells its model the limits (release 12a plan, step 25)
  ...(kit && { kit }),
  // A Claude Code task's program finder and the environment its own is made from (release 12c plan, steps 9 and 17),
  // the same the lead's delegate looks with before a hand-off.
  claudeProgram,
  env: process.env,
  // A window loop's round whose prompt is a skill (release 13a plan-stage2c, D16).
  roundSkill: roundSkills(() => ({
    sessionId: session.id,
    make: makeNotWorker,
    unpriced: unpricedWith,
    ...(interactive && { ask: (question: string, owner: Owner) => ask(question, undefined, owner, true) }),
    budget,
  })),
  // And reads that skill's other files (piece 15a-1), by the registry opened below, read at each call.
  skillFile: skillFileTool(() => registry.kept),
});
// The launch's stopper (release 12a plan, step 18): at a hard stop the budget stops every subagent and background
// command through Tasks, each recorded with the limit (W31, W32). The promise of that stop is kept here, undefined until
// the first hard stop, and settles once each of them has really ended, a kill in the box included: -p's end and the
// window's close wait for it before they close the tasks or take the copy-mode box down (steps 19 and 20); the window
// is handed `budgetStopping`, the same promise until it settles, so a close with no stop under way waits for nothing.
// Nothing here stops the sandbox's box or the MCP servers.
let budgetStopped: Promise<void> | undefined;
let budgetStopping: Promise<void> | undefined;
budget.addStopper(() => {
  const stopped = (budgetStopped = budgetStopping = tasks.budgetStop(budget.snapshot().blocked!));
  const settled = () => {
    if (budgetStopping === stopped) budgetStopping = undefined;
  };
  stopped.then(settled, settled);
  return stopped; // its rejection goes to the fault reporters
});
// A SessionEnd hook's command in -p is told at its start, before it has written anything: the run asks for the refresh
// once the session has ended instead, so it sees what the hook wrote (release 11 plan, step 16; below).
let endHookRan = false;
hooks.onCommand((event) => {
  hookRan = true;
  if (event === "SessionEnd" && !interactive) endHookRan = true;
  else session.filesMayHaveChanged(event);
});
// The to-do list and delegate are the lead's alone; the screen shows the list from the bus. In the box the shell tool says
// bash, whatever the host. The shell tool keeps its place after edit_file, so the order the model sees is as before,
// shell_output and stop_task just after it (background commands plan, Tasks 5 and 6).
const commandTools = shellTools(tasks, { shell: box ? "bash" : shellFor().name, headless: !interactive });
// The one registry of skills, made once at the launch with the real home and the host's project folder (release 10
// plan, steps 5 and 12), and the lead's `skill` tool over it: a skill's commands are asked about through the session's
// own gate and run where the shell tool runs, and the tools its `disallowed-tools` take away go for the rest of the
// turn.
const registry = loopSkills ?? (await openSkills());
const skill = skillTool({
  registry,
  uses: new Map(),
  active: new Set(),
  context: () => ({
    sessionId: session.id,
    projectDir: where.root,
    // The model running the turn's effort: a typed skill's model's during its turn, so a skill the model starts then
    // gets it too; a typed skill's own model is chosen after this, and fills in its own (skills/invoke.ts).
    effort: session.leading.effort ?? "",
    gate,
    hooks,
    executor,
    cwd: where.root,
    where: box ? "box" : "host",
    timeout: DEFAULT_TIMEOUT,
    // A typed skill's model for its turn (release 10 plan, step 16): the lead now, made as /lead makes one, and the
    // status line's context number for PreModelSwitch, as /lead sends it (step 16's review); and the dollar-limit check
    // (unpricedWith, above).
    models: {
      lead: session.lead, lastReply: session.lastReply, make: makeNotWorker, contextTokens: stats.context,
      effortNow: () => session.effortNow,
      unpriced: unpricedWith,
    },
    // A fork skill's subagent, always waited for with -p (step 17), and the window's question before its model of
    // another provider when the model calls it; none with -p, where nobody can answer.
    fork: { tasks, wait: !interactive },
    ...(interactive && { ask: (question: string) => ask(question, undefined, undefined, true) }),
    ...(!copyMode && { started: () => session.filesMayHaveChanged() }), // a skill's command started (above)
    budget, // asked just before each of a skill's commands starts (release 12a plan, step 18)
  }),
  takeAway: (names) => session.takeAway(names),
  // With -p a line on loading the skills is said as the launch says those of its own load (below).
  note: (line, atLoad) => void (atLoad && !interactive ? console.error(gray(line)) : bus.emit("note", line)),
});
// The using-superpowers text the lead is given at a launch, /clear and after a shortening (release 10 plan, step 20),
// none with the `superpowers` setting false, read at the launch (Q13 (a)); the Git Bash line only outside the box.
const superpowers = sessionStart({
  superpowers: loaded.settings.superpowers,
  registry,
  platform: process.platform,
  where: box ? "box" : "host",
  gitBash,
});
const tools = [
  ...TOOLS.flatMap((t) => (t === editFileTool ? [t, ...commandTools] : [t])),
  todoTool((items) => bus.emit("todo", items)),
  // The user's Claude Code workers, the lead's alone (release 12c plan, step 17): with the sandbox on, its Claude Code
  // box's information and the allowed sites in force, which the hand-off looks at before any box starts.
  delegateTool(tasks, {
    headless: !interactive,
    handOffs: {
      workers: options.workers,
      program: claudeProgram,
      env: process.env,
      budget,
      where: copyMode ? "copy" : "project",
      ...(boxed ? { box: { info: boxed.writer, sites } } : {}),
    },
  }),
  skill,
  ...(remembering ? [remembering.search, remembering.save, remembering.lesson] : []), // last, on at the launch (Q1)
  // SearchCode whenever the setting is on, the lead's alone (release 11 plan, step 16; 2b item 11).
  ...(options.search ? [searchCodeTool({ search, copy: copyMode })] : []),
  // The model's way out of a loop (release 13a plan, step 17): a -p loop's always, the window's as offeredNow says.
  ...(looped || interactive ? [reportStuckTool] : []),
  // And the wait before the next round, where a timer loop's model may choose it (part 2a).
  ...(round?.handed.range
    ? [nextWaitTool(round.handed.range.shortest, round.handed.range.longest, storeWait(round.owner.ledger, (row) => addRow(round.owner.folder, row)))]
    : []),
];
// Whether one of Tachikoma's own tools is offered now (release 11 plan, step 15; 2b item 12): SearchCode as the service
// says once it has decided at its start, and as the launch decided until then; and the window's report_stuck only inside
// an until-done loop's own turn (release 13a plan-stage2c, D5).
let searchDecided = false;
const offeredNow = (name: string) =>
  (!interactive || offeredInWindow(name)) &&
  (name !== "SearchCode" || (searchDecided ? search.offered() : searchYes || searchAtLaunch.offered));
// The service started where memory is, or approved on the launch's yes (a later start() then does nothing). A service
// not started has nothing to decide: it offers nothing, as the launch said, and from then on its own answer counts, so
// that once /index approves it the next request offers SearchCode (release 11 plan, step 19).
const startSearch = () => {
  if (searchYes) {
    search.approve({ launch: true }); // the launch's lines said the AMD line already
    searchDecided = true;
  } else if (searchAtLaunch.start) void search.start().then(() => (searchDecided = true));
  else searchDecided = true;
};
// The session's transcript (release 8a plan, Task 6): a new one's start line, with -p marked so, or the saved session
// opened above, or its copy. Its lines are said before the conversation is loaded, and the error log's rows carry its id.
// The tools a session is opened with are those offered at that moment, not every one registered (2b item 39).
const offeredSpecs = () => tools.filter((t) => offeredNow(t.spec.name)).map((t) => t.spec);
const specs = offeredSpecs();
const name = parsed.name?.trim() || undefined;
// The launch's prompt and the setup it was built under, which a resume compares with the saved one's (system prompt
// plan, Task 6).
const launchPrompt = { setup: launchSetup, full: system };
// A loop that could not be carried on later does not start: its session's file and lock must both be there (release 13a
// plan, step 17; W71). From then on the ledger looks at each start of spending whether it is still being saved.
const newSession: typeof newSaved = (...args) => {
  if (!loop) return newSaved(...args);
  try {
    const made = newSaved(...args);
    const { transcript } = made.conversation;
    if (!made.locked) fail(visible(loopNotStarted(transcript?.failed ?? inUse())));
    loop.owner.ledger.saveFailed = () => transcript?.failed ?? null;
    return made;
  } catch (err) {
    fail(visible(loopNotStarted(errorText(err))));
  }
};
// A loop carried on runs again from here (release 13a, part 2b, piece 20a), once all it needs is there and before anything is
// added to its conversation: its ledger asks from now on whether that is still being saved, then its record says so, with the
// limits in force, and its line is said.
if (carried) {
  const { transcript } = saved!;
  carried.owner.ledger.saveFailed = () => transcript.failed;
  try {
    carried.owner.runningAgain(carried.limits);
  } catch (err) {
    fail(visible(recordNotWritten(errorText(err))));
  }
  carried.lines.say(carried.line);
}
const opened = saved
  ? resumed(saved, { tools: specs, lead: lead.id, ...(name ? { name } : {}), prompt: launchPrompt, interactive })
  : newSession(
      sessions,
      {
        id: sessionId,
        project: root,
        lead: lead.id,
        version: VERSION,
        print: !interactive,
        system,
        date: today,
        setup: launchSetup,
        tools: specs,
      },
      name,
    );
// The opened session's interrupted restores are said with its lines at the launch, and marked said once shown (release 9
// plan, step 15; Q17 (a)).
const said = [...opened.lines, ...opened.interrupted.map((text) => ({ text })), ...(leadLine ? [{ text: leadLine }] : [])].map((l) => ({
  ...l,
  text: visible(l.text),
}));
// The writer copies the session kept before this launch, a resumed one's, are places the lead may read too (step 20),
// listed by the opened conversation's id, as the session takes its id only when that is loaded, below. Listed here,
// before the lead can act and before the launch's clean-up starts (below), whose W78 a pause after its start would leave
// unheard with -p. A listing that cannot be read gives none.
if (kit) for (const k of await keptCopies(opened.conversation.id, data).catch(() => [])) leadPlaces.push(...keptPlaces(k));
// The subagents a crash cut short, and the background commands that had not ended (background commands plan, choice 15),
// reach the model with its next request, as waiting answers do (release 8a design, "Resuming"), and are marked reported
// once handed out: the window's session's, which /clear, /resume and /branch switch (release 8a plan, Task 7).
// The lead's folder on the host, whose merge lock its file tools' last part and Restore code hold (release 12b plan,
// step 14; answer 25): the project with the sandbox off or live, the copy's work/ in copy mode. While another process
// holds it, W78 is said as a note: grey in the window, on stderr with -p (step 14's review). The clean-ups of interrupted
// restores, the launch's and /resume's and /branch's, run inside it too (step 17's review, answers 36 and 38). The
// launch's starts before the window listens for notes, so in the window a note said before then is held, and said once
// it listens (below, after Ink's first render; answer 39); -p's listener is on before any can be said.
const early: string[] = [];
const hold = (line: string) => void early.push(line);
if (interactive) bus.on("note", hold);
const locked =<T,>(fn: () => Promise<T>, signal?: AbortSignal) =>
  inMergeLock(box?.copy ? path.join(box.copy.folder, "work") : root, fn, { data, say: (line) => bus.emit("note", line), ...(signal && { signal }) });
const windowSessions = new WindowSessions(
  sessions,
  { project: root, version: VERSION, tools: offeredSpecs },
  launchPrompt,
  opened,
  placeOf(sandbox, sessionId), // where /resume and /branch clear a session's leftovers (release 9 plan, step 18)
  locked,
  kit ? (next) => void leadKeptPlaces.switched(next.conversation.id) : undefined,
);
// An interrupted restore's opening removes the leftovers of this session's swaps still in flight in this place, through
// its workspace (step 10's proposal (a), the user's choice; restore.ts), in -p too, and with file copies off, where no
// store is, as the notice is marked said there and no later opening would (step 15's review, the user's choice). A
// --fork-session copy's folder holds no restores, so the original's leftovers in this place are removed too (step 18's
// review, the user's choice; clilib.ts, tidyOpened), only under the original's lock, taken for it, and not while
// another window holds the original, whose leftovers are then that window's, as a copy made because another window
// holds the session leaves them (step 18's round 3 re-check, the user's choice). Started now, as one of the window's
// clean-ups, which a later one of the same folder reuses; Restore code waits for it, as two clean-ups of one record at
// once can fail inside (restore.test.ts), and -p before its prompt, as the run may end before a clean-up left running.
// Esc during Restore code's wait stops it, as a box call in it can hang (step 15's re-check, the user's choice (a)).
const leftovers = tidyOpened(opened, {
  dir: sessions,
  place: placeOf(sandbox, sessionId),
  workspace,
  running: windowSessions.tidying,
  ...(parsed["fork-session"] && chosen !== undefined && { original: chosen, lock: true }),
  locked,
});
const { session, pictures } = leadSession({
  lead,
  fallback,
  tools,
  system,
  // A shortening's and /clear's prompt (release 8a plan, choice 3), built with that day's date and the setup as found
  // then (system prompt plan, Task 8). The lead leading then picks the maker lines (decision 1); `session` is read only
  // when a prompt is built, after it is made.
  systemNow: systemAgain(
    (date, setup = setupNow()) => leadPrompt(date, setup, session.lead.id),
    instructionsAt,
    mode === "never" ? "all" : asked,
  ),
  // The lead's folder's merge lock (above).
  ctx: { root: where.root, executor, workspace, gate, locked },
  bus,
  skills: skill, // the skill tool's list, taken for each request (release 10 plan, step 12)
  ...(superpowers && { superpowers }), // the using-superpowers text (step 20)
  inbox: () => [...windowSessions.lost(), ...tasks.take()],
  ask: (...a) => ask(...a), // read at each call, as the gate's: the App binds its own once it starts
  tasks,
  hooks,
  paths,
  // The MCP tools, each call asked about by the launch's question (release 8c plan, Task 7), and the servers the first
  // prompt waits for (choice 25).
  mcp: mcpTools(servers, bus, approveOf(servers)),
  servers,
  // The setup and date as found at each message, for the notes that tell the model of a change (system prompt plan,
  // Task 7); the host's folder and platform name its shell in the setup note.
  setup: { now: setupNow, today: () => localDate(), root, platform: process.platform },
  // A rewind's two reads of the session's file, the window's alone, as only the window rewinds (release 9 plan, step 5).
  ...(interactive && { rewinding: windowSessions }),
  // The offer of a skill at a turn's end, the window's alone, as -p has no one to ask (release 10 plan, step 22b).
  ...(interactive && { offers: true }),
  // The lead's file copies, and the place marked on each typed prompt's line (release 9 plan, step 12).
  ...(checkpoints && { checkpoints, copies: checkpoints.place }),
  ...(leftovers && { leftovers }), // the interrupted restore's clean-up, which Restore code waits for (step 15's review)
  // Memory, whenever it is not switched off (step 27): the saver of turns (step 22), the note on a first message (step
  // 24), the lessons on a failed call (step 25) and the lesson ask (step 26), each going ahead only while memory is on.
  ...(saver && {
    memory: saver,
    recall: { memory, room, timeout: SEARCH_LIMIT },
    lessons: { memory, timeout: SEARCH_LIMIT },
    lessonAsk: { memory, room, timeout: ADD_LIMIT },
  }),
  // Search (release 11 plan, steps 15 and 16): SearchCode offered as the service says, and files that may have changed
  // sent to its refresh, the lead's session alone.
  offeredNow,
  filesChanged,
  budget, // the turn asks it first and carries its stop (release 12a plan, steps 14, 15 and 18)
  interactive, // how the model is told its limits (release 12a plan, step 25)
});
// SessionStart's source, by how the launch opened the conversation (release 8b plan, Task 10): a copy opened as another
// window holds the session is still a resume, as -c or -r asked for one.
const source = saved ? (parsed["fork-session"] ? "fork" : "resume") : "startup";
// The settings file's /autocompact size, for -p too; a live edit or /autocompact changes it for the window (release 8a
// plan, choice 26).
session.autoCompact = loaded.settings.autoCompactWindow ?? null;
// The open session's id at each error, so after a switch its rows carry the new one's (release 8a plan, Task 7).
attachErrorLog(bus, errorFile, () => session.id);

// What starts an until-done loop's check, -p's and the window's (release 13a plan, step 17, and plan-stage2c, D2): it may
// have changed files, as any command that ended (commandEnded, above); not the project's in copy mode.
const checks: LoopParts["executor"] = {
  start(command, cwd) {
    const run = executor.start(command, cwd);
    const told = () => session.filesMayHaveChanged();
    if (!copyMode) run.done.then(told, told);
    return run;
  },
};

if (parsed.print !== undefined) {
  let failed = false;
  bus.on("error", (e) => {
    if (loop ? failsTurn(e) : failsRun(e)) failed = true;
  });
  // The first limit that stopped or refused the run's work (release 12a plan, step 19): its line (W5 to W8) said once
  // on stderr, with --json too (A8), the totals (W9) at the run's end, and exit code 3 (A7).
  let limited: Reason | undefined;
  budget.onHit((reason) => {
    if (limited !== undefined) return;
    limited = reason;
    console.error(limitLine(reason, figures(), budget.counts, true));
  });
  if (parsed.json) {
    // A hook's grey lines too, each a line of its own (release 8b plan, Task 8; the user's choice, 2026-11-09), and the MCP
    // ones (release 8c plan, choice 26).
    // The window's grey notes too, a skill's lines among them (release 10 plan, step 18).
    // A limit's hit too, in the plan's section 3.10 form (release 12a plan, step 19).
    // A message without the model's limits note (W55, W56), the model's alone: the session and its transcript keep it
    // (the review of 4584169, finding 1).
    const shown = (m: Message): Message => ({ ...m, parts: m.parts.filter((p) => !(p.type === "text" && p.from === "limits")) });
    for (const event of ["message", "usage", "error", "lead", "hook-note", "mcp-note", "note", "limit"] as const) {
      bus.on(event, (data: unknown) => console.log(jsonLine(event, event === "message" ? shown(data as Message) : data)));
    }
  } else {
    bus.on("error", (e) => {
      if (e.kind === "fallback") console.error(prose(`note: ${e.message}`));
      // The line alone, as the window shows a saving or shortening line; memory's alone too, as its line names memory
      // already (the user's choice, 2026-11-20), and search's, which names search (release 11 plan, step 16).
      else if (["saving", "shortening", "memory", "search"].includes(e.kind)) console.error(prose(e.message));
      // A hook's line is escaped whole, as the window escapes it (App.tsx): it carries the hook's own words and its command.
      else if (e.kind === "hook") console.error(`hook: ${visible(e.message, { tabs: true })}`);
      else if (e.kind !== "tool") console.error(prose(`${e.kind}: ${e.message}`));
      if (e.kind !== "tool") looped?.lines.heard(e.message); // a loop's line in it is not said again
    });
    // A hook's grey lines, as a fallback's note is written (release 8b plan, choice 23), escaped whole, so a line break in
    // the hook's own words cannot pass for a line of Tachikoma's (Task 6's review).
    bus.on("hook-note", (line) => console.error(`note: ${visible(line, { tabs: true })}`));
    // An MCP grey line so too (choice 26); a failure is `mcp: <line>`, as every other kind's (above).
    bus.on("mcp-note", (line) => console.error(`note: ${visible(line, { tabs: true })}`));
    // The window's grey notes so too: a skill's lines, the skills list's over its budget (release 10 plan, step 18).
    bus.on("note", (line) => console.error(`note: ${visible(line, { tabs: true })}`));
  }
  // Started once the listeners are on, before the prompt is sent, which waits for them (choice 25). Memory too, in the
  // background, which the prompt never waits for (Q9).
  servers.startAll();
  memory.start();
  startSearch(); // and search, which never asks here (release 11 plan, step 16)
  for (const line of searchAtLaunch.say) console.error(gray(line));
  // A loop carried on goes on here, and at its end its copy may go, so nothing is said of the copy.
  for (const line of mcpLines(servers, { print: true, ...((carried || ofResume) && { stays: sandboxStays(false) }) })) bus.emit("mcp-note", line);
  // The skills skipped or warned of at load, grey, as the window says them at its launch (release 10 plan, step 18).
  for (const line of registry.lines) console.error(gray(line));
  // Loaded once the error listeners are on, so a start line or mend that failed is said now, not at the first write.
  for (const line of said) console.error(gray(line.text));
  opened.shown(); // before the load, which says a write that failed (release 9 plan, step 15)
  // The interrupted restore's clean-up (step 15's review). Ctrl-C during it calls quit, the handler Ctrl-C has above
  // from sandboxReady until sandboxStart returns: process.exit, so the exit handlers stop the box; -p's own Ctrl-C
  // comes only below (step 15's re-check). A loop carried on has a listener of its own (userStops), which tells its record of
  // the stop while no other is on.
  if (leftovers) {
    if (!carried) process.on("SIGINT", quit);
    await leftovers.ended;
    process.off("SIGINT", quit);
  }
  session.load(opened.conversation);
  // The launch's instruction files, when the conversation's prompt is the one just built from them (release 8e plan, step
  // 15; Q26), before SessionStart, so their mcp_tool hooks are skipped as the launch's SessionStart's are (Q14).
  if (opened.built) session.instructionsLoaded(instructions.read, "session_start");
  // A new loop runs from here: its record says so, and its ledger lets requests go.
  try {
    if (loop && "running" in loop.owner) loop.owner.running();
  } catch (err) {
    fail(visible(recordNotWritten(errorText(err))));
  }
  if (round) round.running = true; // its channel closing now ends it by the stop below; nothing is awaited in between
  session.start(source);
  // On macOS and Linux the running command is in its own process group, so Ctrl-C reaches only us. The first Ctrl-C stops
  // the turn, or the wait for background commands; a second ends at once through process.exit, so the exit handlers still
  // stop the commands and the box (background commands plan, choice 22; design, "How the wait ends").
  // A loop's stop knows Ctrl-C from its ledger's own stop, which aborts the same signal (release 13a plan, step 17).
  const ctrlC = new AbortController();
  const stop = looped?.stop ?? ctrlC;
  process.on("SIGINT", looped?.stop.press ?? (() => (ctrlC.signal.aborted ? quit() : ctrlC.abort())));
  const stopped = () => (looped ? looped.stopped() : ctrlC.signal.aborted);
  // A prompt a UserPromptSubmit hook blocked, and a hook's continue: false, end the run with exit code 1, as its work was
  // cut short (release 8b plan, Task 8 and choice 9). Only the reply this turn added is printed (turnAnswer): a blocked
  // prompt, one a stop left unsent, and one stopped while it waited for SessionStart or the MCP servers add none, so a
  // resumed session's last answer is not printed as this run's (release 8c plan, Task 9's review); a stop later in the
  // turn prints the answer it came after, as a Stop hook's does (release 8b plan, Task 9). Each later turn's answer is
  // printed so too (background commands plan, Task 11).
  const printAnswer = (before: Message | undefined) => {
    const text = parsed.json ? undefined : turnAnswer(before, session.messages);
    if (text === undefined) return;
    const { out, note } = headlessAnswer(text, { raw: parsed.raw === true, tty: process.stdout.isTTY === true });
    console.log(out);
    if (note) console.error(note);
  };
  // -p's first word (release 10 plan, step 18; Q3 (a)): `/new-skill` is refused with its line and fails the run. A
  // skill the user may type runs through the window's path with no way to ask: a model of another provider stays
  // unasked (skills/models.ts), and a command the gate would ask about reaches the launch's ask, which declines it. A
  // skill that did not run says its one line, as the window does, and the run fails, as at a blocked prompt. A skill's
  // typed line is the text trimmed, as the window's is; any other text goes as it is. A round's note from the round before
  // follows it, never read for a first word (release 13a plan, part 2a). The first prompt of a loop carried on has
  // Tachikoma's sentences around it, marked as a note, the last one on the last check when that failed (part 2b, pieces 20b
  // and 40).
  const sendPrompt = async (prompt: string) => {
    const before = session.messages.at(-1);
    const typed = typedInPrint(prompt, (spelling) => registry.find(spelling));
    if (typed === "new-skill") {
      console.error(NEW_SKILL_IN_PRINT);
      failed = true;
    }
    const typedSkill = typed && typed !== "new-skill" ? skill.typed(typed.skill, typed.args) : undefined;
    const line = typed && typed !== "new-skill" ? typed.line : prompt;
    const last = carried?.loop.lastCheck;
    const text = carried ? carriedOnPrompt(line, sandbox, last ? { command: visible(parsed.until!), ...last } : undefined) : round ? roundPrompt(line, round.handed.note) : line;
    const first =
      typed === "new-skill" ? undefined : await session.send(text, stop.signal, undefined, undefined, typedSkill);
    if (first && "unexpanded" in first) console.error(prose(first.unexpanded));
    printAnswer(before);
    return first;
  };
  // Then the wait while background commands run, a turn for each ending, unless the first turn ended the run; either way
  // what is left stops as the window's close stops it (background commands design, "With -p"; plan, choices 25 and 29).
  // The waiting line only on a terminal, grey as the launch's lines. A limit changes the wait (release 12a plan, step
  // 19): at a hard stop the budget's stop of the tasks is waited for before they are closed; at a soft block no turn
  // starts once something was refused, and the commands running end by themselves.
  const waiting = {
    bus, failed: () => failed, answer: printAnswer,
    ...(process.stderr.isTTY ? { waitingLine: (line: string) => console.error(gray(line)) } : {}),
    budget, budgetStopped: () => budgetStopped,
  };
  // A loop's rounds instead (core/untilLoop.ts), each a turn, that wait and the check (release 13a plan, step 17). A later
  // round's prompt is Tachikoma's note, handed to the session as it is. What this gives is not the loop's end yet: the
  // shutdown below can still spend, and loopEnd decides at the very last.
  const untilDone = ({ until, lines, owner }: NonNullable<typeof loop>): Promise<LoopResult> =>
    runUntil({
      executor: checks,
      cwd: where.root,
      command: until,
      budget,
      ledger: owner.ledger,
      add: (row) => addRow(owner.folder, row),
      signal: stop.signal,
      prompt: parsed.print!,
      round: carried?.round ?? 1,
      ...(options.maxRounds !== undefined && { max: options.maxRounds }),
      async send(prompt: string | Part[]) {
        if (typeof prompt === "string") return sendPrompt(prompt);
        const before = session.messages.at(-1);
        const ended = await session.send(prompt, stop.signal);
        printAnswer(before);
        return ended;
      },
      wait: (first, drainOnly) => waitForBackground(first, session, tasks, stop.signal, { ...waiting, keepOpen: true, drainOnly }),
      failed: () => failed,
      rules: () => {
        const line = costRule();
        return line === undefined ? undefined : { line, how: "local" };
      },
      say: lines.say,
      emit: loopEvent,
      ended: owner.ended,
      // Its error is said, and changes nothing of how the loop ended: a passed check stays passed.
      close: () => closeBackground(tasks, () => budgetStopped).catch((err: unknown) => console.error(visible(errorText(err)))),
    });
  const loopEvent = (data: unknown) => void (parsed.json && console.log(jsonLine("loop", data)));
  const rounds = loop && (await untilDone(loop));
  if (loop && rounds === "passed") loop.lines.hushed = true; // a record that then fails undoes nothing, so nothing says it does
  const ended = loop ? undefined : await waitForBackground(await sendPrompt(parsed.print), session, tasks, stop.signal, waiting);
  // Then memory closes (8d plan, step 27; Q16): the lesson requests still running are waited for, each storing its
  // lesson; then the saver's last chance; then the hub is left. The first Ctrl-C ends the wait and cancels them, and
  // the run is a stopped one; a second quits, as ever.
  if (saveLast) await memory.close({ lessons: "wait", save: saveLast, signal: stop.signal });
  // Read now: a Ctrl-C during SessionEnd or copy mode's step below comes after the run's work, so it does not mark the run
  // stopped (Task 10's code review).
  let aborted = stopped();
  if (looped) looped.stop.counting = false;
  // The run's session ends here, after its answer, however its turn ended, a stop by Ctrl-C too (release 8b plan, Task 10).
  // Then the MCP servers stop, after SessionEnd, whose mcp_tool hooks call them (release 8c plan, Task 8's code review).
  await session.end("other");
  // Then search (release 11 plan, step 16; 2b item 38): a refresh for SessionEnd's hooks is asked for now, after they
  // ran (Q10 (iii)(a)); it, and one the turn asked for, are waited for, with the line saying so, and the run's stop
  // signal cuts the wait (the user's Q9 (i)); a refresh that waits for another window's build lock is not (Q9 (ii)).
  // Whether it waits is read from settle() itself, done at once when it has nothing to wait for. A Ctrl-C here comes
  // after the run's work, so it does not mark the run stopped. Then the service is closed, its process stopped.
  if (endHookRan) search.refresh();
  const settling = search.settle(stop.signal);
  const waits = (await Promise.race([settling, Promise.resolve("waiting")])) === "waiting";
  if (waits) console.error(gray(SEARCH_WORDS.exitWait));
  await settling;
  await search.close();
  // At a soft block (a limit stopped the run with no hard stop in force), the async hooks running now are running work
  // too: they are waited for until they end by themselves, by their own time limit, or until Ctrl-C (release 12a plan,
  // step 19), before the MCP servers stop, so an mcp_tool hook among them still reaches its server (step 19's review
  // fixes, answers.md item 42). A Ctrl-C that ends this wait stopped running work, so the run is a stopped one (A7).
  if (limited !== undefined && !budget.signal.aborted && !stop.signal.aborted) {
    // The Ctrl-C listener is taken off again when the hooks end first (final review, answers.md item 55).
    let pressed!: () => void;
    const cut = new Promise<void>((r) => (pressed = r));
    if (looped) looped.stop.counting = true;
    stop.signal.addEventListener("abort", pressed, { once: true });
    await Promise.race([hooks.asyncEnded(), cut]);
    stop.signal.removeEventListener("abort", pressed);
    if (looped) looped.stop.counting = false;
    aborted ||= stopped();
  }
  await servers.stopAll();
  localServers.stop(); // the local model servers too, beside the MCP servers (release 12c plan, step 24)
  // Nobody can review here, so the copy is kept, or removed when it has nothing to review (clilib.ts, copyEnd).
  if (box?.copy) {
    const { folder, manifest } = box.copy;
    // An unfinished loop's is always kept, as the loop goes on in it (release 13a plan, step 17).
    const finished = loop && (rounds === "passed" ? "finished" : "unfinished");
    const io = { err: (l: string) => console.error(l), ...(loop && { data }) };
    console.error(await copyEnd(box.box, { session: sessionId, folder, manifest }, io, finished));
  }
  // Release 12b plan, step 31: every writer has ended (waitForBackground waits for them), so this process's writer copies
  // still under their holding name are settled (writerCopy.ts, endWriters), and W88 is said when any of its copies are
  // kept.
  if (kit) {
    const kept = await endWriters({ data, boxes: sandbox !== "off" }).catch(() => 0);
    if (kept) console.error(keptLine(kept));
  }
  // The run's work is done, so an async hook still running is killed, or it would keep the run going up to its limit
  // (the user's choice, 2026-11-10; final review).
  hooks.stopAsync();
  if (limited !== undefined) for (const line of budgetLines(figures(), budget.counts)) console.error(line);
  // A loop's end, the last thing its process does, its lock still held (release 13a plan, step 17; R6).
  if (loop && rounds !== undefined) {
    const { owner, lines } = loop;
    process.exitCode = loopEnd({
      candidate: rounds, pressed: aborted, ledger: owner.ledger, limit: limited, owner, id: sessionId, lines, emit: loopEvent,
    });
  } else {
    // A run that ended with the limit's ending was stopped by a limit too when no hit was reported, as at a hard stop a
    // quiet ask carried out: no line then (answers.md items 40 and 42).
    const limitedRun = limited !== undefined || (!!ended && "limit" in ended);
    process.exitCode = headlessExit({ aborted, limited: limitedRun, failed: failed || ended !== undefined, declined });
    // A round's end, the last thing its process does (release 13a plan, part 2a, C4). Its loop's process does not read the code.
    // A stuck run is no failed one here, as it is to the code; one a hook ended is (answers.md item 153).
    if (round) {
      const stuck = ended && "stuck" in ended ? ended.stuck : undefined;
      await roundEnd({
        pressed: aborted, limit: limited ?? (ended && "limit" in ended ? ended.limit : undefined),
        failed: failed || (ended !== undefined && stuck === undefined), stuck,
        ledger: round.owner.ledger, owner: round.owner, lines: round.lines, leaving: () => (round.leaving = true),
      });
    }
  }
} else {
  // Ctrl-C reaches the interface as a key, as raw mode is on, so a SIGINT here came from outside (`kill -INT`), or from
  // Ctrl-C typed while the editor has the terminal, with raw mode off: that one is ignored, as Git ignores it, and the
  // turn goes on (clilib.ts, exitOn; release 6 plan, choice 31).
  process.on("SIGINT", exitOn("SIGINT", programRunning, stopServers));
  // After the instruction files' question, which stays on the normal screen, and before Ink's first frame, which goes to
  // the second (release 5 design, "The two modes"). restoreOnExit is set up in every mode, as /screen can enter full
  // screen later. tests/tui/terminal.test.tsx ("restoreOnExit") copies this order from here to restoreWhenInkEnds: keep
  // the two in step.
  const screen = new Screen((s) => process.stdout.write(s), (s) => writeBestEffort(1, s));
  // Ink reads the keys through the filter, which takes the mouse reports out for the App (release 5 design, "The mouse").
  // In Windows Terminal, which sets WT_SESSION, it turns win32 input mode on and off with raw mode, and reads its records,
  // so Shift+Enter comes apart from Enter (release 7 plan, Task 22; input.ts, RECORD); elsewhere nothing more is written.
  const wt = Boolean(process.env.WT_SESSION) && process.stdin.isTTY && process.stdout.isTTY;
  const keys = new InputFilter(process.stdin, undefined, wt ? (on) => screen.setWin32(on) : undefined);
  // Copies go to the terminal as OSC 52, in order with the screen's own codes, and to the system's tool where it has one
  // (release 5 design, "Copying").
  const tool = systemTool(process.platform, process.env);
  let ink: Instance | undefined;
  restoreOnExit(screen, () => ink?.unmount());
  // Copy mode's review at the end (App.tsx, copy; release 7 plan, Task 21): its lines, printed once Ink has ended, and the
  // protection worked out on the host when it opens, never the gate's view of the box; without it, no review.
  const reviewed: string[] = [];
  // SessionEnd's lines as the user left in full screen or copy mode, escaped, printed to stderr after the review's
  // (queue.ts, leave; approved by the user, 2026-11-09), and before them a loop's in copy mode (App.tsx, windowLoops).
  const left: string[] = [];
  const copied = box?.copy;
  const copy = box && copied && {
    copy: { session: sessionId, folder: copied.folder, manifest: copied.manifest },
    // The check `tachi review` makes (copies.ts): the session is this process, so its box is removed, never refused.
    stop: async () => {
      await box.box.stop();
      return (await boxCheck(copied.manifest)) === "free";
    },
    protection: async () => protectionOf(await gitSettings(copied.manifest.root)), // throws: no review (App.tsx)
    ended: (lines: string[]) => reviewed.push(...lines),
  };
  // The screen code, with the look's, the start-up box's and the resumed conversation's (tui/theme.ts, tui/startup.ts,
  // tui/fold.ts), loaded now that there is a window, before its screen is entered (cleanup plan, step 14a).
  const [{ drawWindow }, { themeOf }, { startBox }, { conversationLines, mcpNames }] = await Promise.all([
    screens(),
    import("./tui/theme.js"),
    import("./tui/startup.js"),
    import("./tui/fold.js"),
  ]);
  if (screenMode(parsed.classic, process.env, process.stdout.isTTY === true, loaded.settings.screen) === "full") screen.enter();
  // The look from the launch's settings (TUI design pass, Task 1), the colour depth as Ink's own check gives it.
  const { look: shown, palette: colours } = themeOf(
    loaded.settings,
    process.env,
    chalk.level,
    process.stdout.isTTY === true,
  );
  // Before the first frame, which shows it, in the start-up box and the App. In the box a read that fails (Docker
  // unreachable) is no branch, so it cannot end the launch; the tools say what failed when used (release 7 plan, Task 14's
  // review).
  const branch = await workspace.branch().catch(() => null);
  // The start-up box (TUI design pass, Task 6), from what the launch has gathered, laid out for the columns a line's text
  // has in the mode the window starts in: 80 where the terminal does not say, the last of Ink's getWindowSize's fallbacks
  // (it asks terminal-size first; a window has a terminal, which says). The MCP servers counted are those starting, read
  // before startAll: with the network off only those in the box, and no project's one not said yes to for this setup
  // (8c-2a plan, Task 8). The instruction files go by path, which the box shortens to their names where they differ. A
  // resumed conversation's replies are laid out for the same columns (Task 16).
  const width = textWidth(process.stdout.columns || 80, screen.full);
  const startLines = startBox(
    {
      version: VERSION,
      lead: lead.id,
      folder: tilde(root, os.homedir()),
      branch,
      mode,
      sandbox,
      files: instructions.read.map((f) => tilde(f.path, os.homedir())),
      servers: servers.list().filter((s) => s.state.is === "starting").length,
      hooks: hooks.config.off ? 0 : hooks.config.hooks.length,
    },
    width,
    shown,
  );
  ink = drawWindow(
    { look: shown, palette: colours },
    {
      session,
      tasks,
      bus,
      stats,
      mode,
      onMode: (m) => {
        gate.mode = m;
      },
      onRules: (r) => {
        gate.rules = r;
      },
      project: path.basename(root) || root,
      root,
      workspace,
      branch,
      historyFile: historyFile(root),
      // The start-up box first, then the files left out and the sandbox's lines (TUI design pass, Task 6). A resumed
      // conversation is drawn as a live one is, above the lines saying how it was resumed (release 8a plan, Task 6), its
      // tool rows folded as they were live (release 8c plan, Task 15), with the live lines' marks (TUI design pass, Task 3).
      intro: [
        ...startLines,
        // Memory's line without uv after the sandbox's (8d plan, step 27), then the skills skipped or warned of at load
        // (release 10 plan, step 12's review). The launch's recovery of ended sessions' writer copies first (release 12b
        // plan, step 31).
        ...[
          ...recovered.map((line) => visible(line)),
          instructionsLine(instructions, os.homedir()), ...(box?.lines ?? []), ...(noUv ? [noUv] : []),
          ...searchAtLaunch.say, // search's launch lines after memory's (release 11 plan, step 16)
          ...registry.lines,
        ].flatMap(
          (text) => (text === null ? [] : [{ text, color: "muted" as const }]),
        ),
        ...conversationLines(opened.conversation.messages, { asked: new Set(opened.conversation.asked), shell, names: mcpNames(servers), palette: colours, root: workspace.root }, width),
        ...asBlock(said.map((l) => ({ ...l, color: "muted" as const }))), // a block under the conversation (the whole PR's review)
      ],
      restored: opened.conversation.messages.length > 0, // -c, -r, and their --fork-session copies, with messages
      pictures,
      errorFile,
      segments,
      makeProvider,
      login: accountCommand,
      // With the two server settings' addresses (release 12c plan, step 24); the list never starts a server.
      listModels: (signal, warn) => listModels(signal, process.env, warn, serverAddresses(loaded.settings)),
      bindAsk: (fn) => {
        ask = fn;
      },
      screen,
      fullPossible: fullPossible(process.env, process.stdout.isTTY === true),
      mouse: keys,
      input: keys,
      scrollSpeed: speed,
      clipboard: (report) => new Clipboard((s) => screen.write(s), tool && runTool(tool), report),
      home: os.homedir(),
      live: {
        loaded,
        given: givenBy(parsed, process.env),
        ...(netLine ? { networkLine: netLine } : {}),
        ...(bashLine ? { bashLine } : {}),
        ...(gitLine ? { gitLine } : {}),
      },
      ...(copy ? { copy } : {}),
      saved: windowSessions,
      leftLines: (lines) => left.push(...lines),
      hooks,
      mcp: { servers, project: projectServers },
      shell,
      // The skills for the `/` menu and a typed `/name args`, run through the skill tool's shared path (release 10
      // plan, step 15); and for a draft's save, the folders kept at launch and the read of the three places after it
      // (step 25).
      skills: {
        find: (n) => registry.find(n), menu: () => registry.menu(), typed: skill.typed,
        lookup: (n) => registry.lookup(n), kept: registry.kept, read: () => registry.read(),
        projectTaken: (n) => registry.projectTaken(n),
      },
      // Memory's closing as the window is left (8d plan, step 27; Q16): the lesson requests cancelled, the saver's
      // last chance, then the hub left.
      ...(saveLast ? { closeMemory: () => memory.close({ lessons: "cancel", save: saveLast }) } : {}),
      // Search as the window is left (release 11 plan, step 17; queue.ts, leave): copy mode's refresh after an apply,
      // and the close, after memory's.
      searchService: search,
      searchData: data, // for /index (release 11 plan, step 19)
      // Long-term memory for /memory, /lesson and the status line (8d plan, step 28): which of the user's choices
      // switched it off, read from the flag and the file, as resolve() gives "off" for both (step 15's duty).
      memory: {
        service: memory,
        ...(saver ? { saver } : {}),
        choice: options.memory,
        ...(options.memory === "off" ? { off: parsed["no-memory"] ? ("flag" as const) : ("settings" as const) } : {}),
        palace: memoryAt.palace,
        room,
        limits: { count: COUNT_LIMIT, add: ADD_LIMIT },
        ready: () => existsSync(readyFile(memoryAt)),
        uv: () => uvProgram() !== null,
        setUp: setUpMemory,
        clearDontAsk: () => clearDontAsk(memoryAt),
      },
      // The launch's budget controller (release 12a plan, step 20): /budget, the limit's line, W44, the waiting answers'
      // check and the close's wait; with the judge, which the dollar-limit check counts (A18).
      budget: { controller: budget, judge: judgeProvider?.id, stopping: () => budgetStopping },
      loop: { executor: checks, cwd: where.root, sandbox }, // for a loop in the window (release 13a plan-stage2c, D2)
    },
    // The kitty keyboard protocol, where the terminal has it, tells Shift+Enter from Enter. 60 frames a second, not Ink's
    // 30: at 30 the wheel felt jumpy beside Claude Code, at 60 as smooth, in the user's terminal check (2026-10-28; drawing
    // only the lines that changed, Ink's incrementalRendering, made no difference felt).
    { stdin: keys as unknown as NodeJS.ReadStream, exitOnCtrlC: false, kittyKeyboard: { mode: "auto" }, maxFps: 60 },
  );
  // Ink's first render, in its legacy mode, runs the App's effects before render() returns (measured 2026-11-06), so its
  // listeners are on: a start line or mend that failed is said on screen now, not at the first write. So are SessionStart's
  // lines (release 8b plan, Task 10), and the MCP servers' (release 8c plan, Task 9), started now, before a prompt can be
  // typed, which waits for them (choice 25). The notes held until now are said too (above, `early`).
  bus.off("note", hold);
  for (const line of early) bus.emit("note", line);
  servers.startAll();
  memory.start();
  if (settingUp) setUpMemory(); // "Yes"
  startSearch();
  for (const line of mcpLines(servers, { print: false })) bus.emit("mcp-note", line);
  for (const message of unsaved) bus.emit("error", { kind: "mcp", attempted: "MCP answers", message, lead: session.lead.id });
  // The intro, its interrupted restores' lines among them, is drawn by now, so they are marked said, before the load,
  // which says a write that failed (release 9 plan, step 15; Q17 (a)).
  opened.shown();
  session.load(opened.conversation);
  if (opened.built) session.instructionsLoaded(instructions.read, "session_start"); // as for -p, above
  session.start(source);
  const exited = ink.waitUntilExit();
  restoreWhenInkEnds(screen, exited);
  // After the terminal is back, as restoreWhenInkEnds waits on the same promise first; an error is its to report. The
  // lines come escaped (Review.tsx, ReviewEnd). Then the window's exit is done, after SessionEnd (queue.ts, leave), so
  // an async hook still running is killed, as at the end of a -p run (the user's choice, 2026-11-10; final review), and
  // the MCP servers stop, after SessionEnd too, whose mcp_tool hooks call them (release 8c plan, Task 8's code review). A
  // crash leaves them to the exit's kill (exec/local.ts, running). Then, once every writer has ended (at once, unless a
  // second close cut the wait for one still writing its merge; queue.ts, closeAll), this process's writer copies still
  // under their holding name are settled, and W88 is the last line when any of its copies are kept (release 12b plan,
  // step 31; writerCopy.ts, endWriters).
  exited
    .then(
      () => {
        for (const line of reviewed) console.log(line);
        for (const line of left) console.error(line);
      },
      () => {},
    )
    .then(() => hooks.stopAsync())
    .then(() => servers.stopAll())
    .then(async () => {
      if (!kit) return;
      await tasks.finishing();
      const kept = await endWriters({ data, boxes: sandbox !== "off" }).catch(() => 0);
      if (kept) console.error(keptLine(kept));
    })
    // The local model servers last, once the writers have ended (answers.md item 68): the close closes every task first
    // (queue.ts, closeAll), but a window that ended without its close, its tasks still running, may have a writer on a
    // llama.cpp worker. W126 goes to stderr, the window having gone.
    .finally(() => {
      serverNote = (line) => console.error(gray(line));
      localServers.stop();
    });
}
