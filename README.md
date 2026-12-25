# Tachikoma

> **Work in progress.** Release 13a of 15 is done for loops (one prompt sent again until a command
> passes, or on a timer), after release 12's four parts: 12a (spending limits), 12b (subagents that
> write), 12c (Claude Code as a worker and local model servers) and 12d (a faster box merge). The
> second part of 13a, a tidy-up of long-term memory, is planned; the rest is being built.
> Expect missing features and changes that break things, and don't rely on it for real work yet.

**Changed in 12b: a fork skill that leaves out `agent` now writes.** To keep one reading, add
`agent: Explore` to it.

Tachikoma is a coding-agent harness written from scratch in TypeScript. Any of several model
providers can lead a session, and the lead can hand work to subagents on other models and to Claude
Code, the `claude` command-line tool. It has long-term memory, search of the codebase by meaning,
and lessons learned from its own error log. Kimi Code as a worker is planned for a later release.

This is release 13a of 15: the core; signing in with ChatGPT; Claude Code's keys and screen;
subagents that read and write, with a to-do list and your instruction files; a full screen with its own
scrolling and mouse selection; a settings file, keys you can move, and Claude Code's external
editor, stash, pictures and vim mode; a Docker sandbox, auto mode (a second model judging
actions) and a check on dangerous commands; saved sessions you can reopen, with a conversation
too long for the model shortened into a summary; hooks, your own commands run at set moments
of a session, in Claude Code's format; MCP servers, whose tools the model can use, set up as in
Claude Code; long-term memory, with lessons learned from failures; rewinding, going back to an
earlier prompt with the files put back as they were; skills, instructions for one kind of task
that you or the model can call up, superpowers' among them; search by meaning, a tool that
finds a project's files by what they do; spending limits on a session's time, model requests
and dollars; the real Claude Code as a worker the lead can hand tasks to, with local llama.cpp
and Ollama servers that Tachikoma starts when needed; and loops, one prompt sent again until a
command passes or on a timer. After 8c came background commands, shell
commands that keep running while the model works, a new look for the screen, and replies drawn as
markdown. The command is `tachi`.
So far it has been tested on Windows 11 only; release 14 adds testing on Linux and macOS.

## What it does

- **Seven ways to lead, any of them can take over:** Anthropic, your ChatGPT plan, OpenAI,
  OpenRouter, Kimi (Moonshot), and a local Ollama or llama.cpp server. `/lead <provider:model>`
  switches the lead in the middle of a session, and the conversation carries over. `/model` lists
  the models of every provider that is set up, to pick one with the arrow keys.
- **Sign in with ChatGPT** (release 2): an OpenAI model can lead on your ChatGPT plan instead of an
  API key. See [Using your ChatGPT plan](#using-your-chatgpt-plan).
- **File and shell tools:** read, write and edit files, and run shell commands (PowerShell on
  Windows, `/bin/sh` elsewhere). Files are read with numbered lines, 2,000 lines at a time, as
  Claude Code does. The project is the folder you start `tachi` in. Each action goes through a
  permission mode, set with `--mode`; when it asks about a write or an edit, it shows what will go
  into the file first. There are four: `ask` (the default), `project`, `auto` and `never`. See
  [Permission modes](#permission-modes). Each session's system prompt tells the model the date,
  whether the project is a git repository, and whether its shell commands can reach the web. In a
  `-p` run it also tells the model that nobody will answer a question before the run ends, so it
  should choose for itself and say what it chose.
- **Background commands** (after release 8c): the model can run a shell command in the
  background, such as a dev server, read what it has printed since it last looked with
  `shell_output`, and stop it with `stop_task`. When one ends by itself, the model is told at once with the output it has not read
  yet, starting a turn if it was idle; one stopped with `stop_task` or `/tasks stop` is mentioned at
  its next turn. A command still running at its timeout (2 minutes unless the model sets one, 10 at
  most) moves to the background; one that starts with `sleep` or `Start-Sleep` is stopped at its
  timeout instead. Ctrl+B moves the running command at once. Each keeps its newest 30,000
  characters of output. These numbers are Claude Code's documented ones, not measured for
  Tachikoma. They show in the panel and in `/tasks`, sharing the subagents' numbering (t1, t2,
  ...), and go on when you press Esc. Starting one asks first, as any command does, and the
  question says it will run in the background. The sandbox opens no ports to your machine, so a
  server started in it cannot be reached from your browser.
- **A Docker sandbox** (release 7): `--sandbox live` runs the model's commands and file tools in a
  container on your folder, and `--sandbox copy` on a copy whose changes you review, file by file,
  before any reaches your folder. See [The sandbox](#the-sandbox).
- **Auto mode** (release 7): reads and edits in the project run without asking, and a second model,
  the judge, decides the rest. See [Auto mode and its judge](#auto-mode-and-its-judge).
- **A check on dangerous commands** (release 7): every shell command is read before it runs, and
  one that wipes disks, deletes whole folders, rewrites git history, installs software and the like
  asks, with the danger named in red, or is refused where nobody is asked. See
  [The dangerous-command check](#the-dangerous-command-check).
- **Protected paths** (release 7): files other programs run or read as settings, such as git's
  hooks and `.npmrc`, are never written without a check, and `project` mode now asks for them. See
  [Protected paths](#protected-paths).
- **Saved sessions** (release 8a): every session is saved as it goes, in a private folder of
  Tachikoma's own. `tachi -c` reopens the newest and `tachi -r` lists them; in a session, `/resume`,
  `/clear`, `/branch` and `/rename` switch, start, copy and name them, and `/export` writes one out
  as text. See [Saved sessions](#saved-sessions).
- **Rewinding** (release 9): Esc Esc on an empty prompt, or `/rewind`, lists the conversation's
  prompts with Claude Code's six choices: go back to one with the conversation, the files the
  lead's file tools changed, or both, or turn the part before or after it into a summary. See
  [Rewinding](#rewinding).
- **Long conversations are shortened** (release 8a): one that will not fit the model's window is
  summarised, instead of ending with an error; `/compact` does it now, and `/autocompact` at a size
  you choose. See [Shortening long conversations](#shortening-long-conversations).
- **Hooks** (releases 8b, 8e and 10): your own commands, in Claude Code's format, run at 24 moments
  of a session, such as before and after each tool call, as you send a prompt and as a turn ends.
  A hook can refuse or rewrite a tool call, hand the model text, or keep a turn going. They are
  read from your settings file only, never from a project's files. See [Hooks](#hooks).
- **MCP servers** (release 8c): the tools, files, prompts and forms of the MCP servers you list,
  in Claude Code's format, in your settings file or, once you say yes, a project's `.mcp.json`.
  Each call asks, unless you trust the tool as read-only, and the model looks tools up as it needs
  them. See [MCP servers](#mcp-servers).
- **Skills** (release 10): instructions for one kind of task, in Claude Code's `SKILL.md` format,
  that the model loads when it needs them, or you run with `/name`: superpowers' 15 skills built
  in, four of Tachikoma's own, yours and the project's. After a turn whose failures taught
  something, Tachikoma can offer to draft one, and `/new-skill` drafts one at once; nothing is
  saved without your yes. See [Skills](#skills).
- **Search tools:** `find_files` lists files by a pattern such as `src/**/*.ts`, and `search_files`
  searches their contents with a regular expression. Both skip `.git` and what the project's
  `.gitignore` files list, follow no links, and run no program.
- **Subagents:** the lead can hand work to subagents with its `delegate` tool. One that reads has
  `read_file`, `find_files` and `search_files` and reports what it found with file paths and line
  numbers. One that writes (`write: true`) works in its own copy of the project, which is merged
  back when it finishes; see [Subagents that write](#subagents-that-write). Several run side by
  side, or in the background while the lead goes on; a
  background answer that arrives while the lead is idle starts a turn by itself. A panel under the
  prompt shows each one's short description, and under it its model, time, tokens, cost and latest
  tool call. `--worker <provider:model>` (or `TACHI_WORKER`) picks their model, the lead's by
  default, and `--max-tasks` how many run at once (8 by default; background commands do not
  count). `/tasks` lists them with the background commands, `/tasks t3` shows one in full and
  `/tasks stop` stops them all. A reading subagent's read outside the project asks first, naming the
  subagent; a writing one's, and that of a subagent a writer started, is refused. With `--workers`,
  the lead can hand a task to [Claude Code](#claude-code-as-a-worker) in place of a subagent.
- **Claude Code as a worker** (release 12c): with `--workers`, the lead can also hand a task to the
  real Claude Code program, on your Claude plan or your Anthropic key, to read the project or to
  write in its own copy. See [Claude Code as a worker](#claude-code-as-a-worker).
- **Local model servers** (release 12c): `llamacpp` leads on a llama.cpp server, and Tachikoma
  starts it, or an Ollama server, from your own command when nothing answers, and stops it at the
  end. See [Local model servers](#local-model-servers).
- **A to-do list** the lead keeps above the prompt while any item is unfinished. Ctrl+T hides or
  shows it.
- **Your instruction files:** each session reads `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` (or
  `CODEX_HOME`'s), and the `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md` of
  every folder from the top of the drive down to the project, with their `@` imports. The start-up
  box names the ones read, and a grey line under it any left out, and why. A file they lead to
  outside the project asks first, before it is opened, unless it is your own; Tachikoma's data
  folder is never read.
- **Your keys and login are kept from the model's tools, against accidents:** shell commands do not
  get the API keys, and the file tools refuse Tachikoma's own data folder, where the ChatGPT login
  is kept, and the [settings](#settings) and [keys](#keys) files. Without the sandbox, a shell
  command can still read the login; see [Known limits](#known-limits).
- **A terminal interface with Claude Code's keys:** Esc stops a turn, the prompt edits as a shell
  line does, prompts can run over several lines, Up and Ctrl+R bring back past prompts, and what you
  type while it works waits its turn. `/` lists the commands, `@` the project's files, Shift+Tab
  switches the permission mode and `?` lists every key.
- **A full screen of its own:** the conversation scrolls with the wheel and the keys, with a scroll
  bar; the mouse selects and copies; Ctrl+O (the last turn's tool calls in full) and `/tasks t3`
  (a subagent's full record) open in place, with a search. Quitting leaves the terminal as it was.
  `--classic` keeps the terminal's own scrollback instead. See [Full screen](#full-screen).
- **A look of its own** (after background commands): an empty line before each message, reply and
  tool call, your messages on a grey band, `●` before replies and tool calls, lines above and below
  the prompt, at launch a box with the Tachikoma and what loaded, and replies drawn as markdown;
  a dark and a light look, and none with `NO_COLOR`. See
  [How the screen looks](#how-the-screen-looks).
- **A settings file,** `~/.tachikoma/settings.json`, for every option, so a plain `tachi` starts the
  way you want; edits apply while it runs. See [Settings](#settings).
- **Keys you can move:** every key is a named action, and a keys file in Claude Code's format
  rebinds them. See [Keys](#keys).
- **Claude Code's prompt extras:** Ctrl+G opens the prompt in your editor, Ctrl+S puts it aside,
  Alt+V (Ctrl+V on macOS and Linux) and dragged-in picture files add pictures, shrunk to what each
  provider takes, and there is a vim mode. See [The external editor](#the-external-editor),
  [Stash](#stash), [Pictures](#pictures) and [Vim mode](#vim-mode).
- **A status line** showing the lead, how much of the context window is left (with a bar), tokens,
  cost (or "ChatGPT plan"), mode, error count, long-term memory's state while it sets up or starts,
  or when it went wrong in this run (`memory: setting up`, `memory off` or `memory failing`), the
  project folder and git branch, how long the session has run, and how many subagents and
  background commands run, its context bar coloured as
  [claude-hud](https://github.com/jarrodwatts/claude-hud)'s is; a line under it counts the turn's
  tool calls. `--status` picks which parts to show. Subagents' tokens and cost count in the totals.
  A part with nothing to say yet, such as no errors, is left out. When the line is too long for the
  screen, it goes on to a second line, breaking only between parts; past two lines, parts drop from
  the end of the `--status` list, the lead and the mode last.
  With a limit set, cost reads "$0.42 of $2.00", time "⏱ 14m of 1h", and a requests part reads
  "12 of 50 requests"; each turns the warning colour from 80% used and the error colour once its
  limit has run out. While a loop runs in the window, a part reads "loop 2 of 5" or "loop: next in
  12m". A "status" list in the settings file must name requests and loop to show those two.
- **Spending limits** (release 12a): `--max-time`, `--max-requests` and `--max-cost` limit a
  session's time, model requests and US dollars, and `/budget` shows them and sets or changes them
  as you go. When a limit runs out the work stops and the window stays open; a `-p` run ends with
  exit code 3. See [Spending limits](#spending-limits).
- **Headless runs:** `-p "<prompt>"` runs one prompt, prints the answer and exits. Add `--json` to
  get every event as one JSON line. Details below.
- **Loops** (release 13a): one prompt sent again and again, until a command of yours passes
  (`--until "npm test"`) or on a timer (`--every 30m`), from the command line with `-p` or in the
  window with `/loop`. A loop always has a limit. See [Loops](#loops).
- **An error log:** every failure, and every refusal another model answered, is written to a
  private file of the project's own in Tachikoma's data folder, `errors/<hash>.jsonl`, so nothing
  in a project can lead it elsewhere. `/errors` summarises it. If you ran Tachikoma's tests before
  2026-11-06, the rows they wrote there, with the lead `ollama:none`, `openai:none` or
  `openai:judge`, are still there; nothing removes them.
- **Long-term memory,** once memory is on: your conversations saved with
  [MemPalace](https://github.com/MemPalace/mempalace), close matches handed back to the model, and
  lessons from failed tool calls that a later call doing the same job got past, shown again when a
  like failure comes back. See [Long-term memory](#long-term-memory).
- **Refusals:** for the Anthropic models that support it, Anthropic's own fallback re-runs a refused
  request on another model. `--fallback <provider:model>` adds a retry on a model of your choice,
  which can be from another provider. Off unless set. Every rescue is shown and logged.

## Running from source

You need Node 22.20 or later. The sandbox also needs Docker; see [The sandbox](#the-sandbox).

```bash
npm install
npm run build
node dist/cli.js --lead <provider:model>
```

`npm link` in this folder puts the `tachi` command on your PATH, so `tachi --lead ...` works from
any folder.

Run it from the folder you want it to work in, for example
`node /path/to/tachikoma/dist/cli.js --lead ...`. You can set `TACHI_LEAD`, or `"lead"` in the
[settings file](#settings), instead of passing `--lead`.

One example per provider:

```bash
node dist/cli.js --lead anthropic:claude-opus-5-5
node dist/cli.js --lead chatgpt:<model>
node dist/cli.js --lead openai:<model>
node dist/cli.js --lead openrouter:<model>
node dist/cli.js --lead kimi:<model>
node dist/cli.js --lead ollama:qwen3:8b
node dist/cli.js --lead llamacpp
```

Other commands and options, from `node dist/cli.js --help`:

```
tachi: a coding agent for your terminal

Usage:
  tachi [--lead <provider:model>] [options]          interactive session
  tachi [--lead <provider:model>] -p "<prompt>"      run one prompt, print the answer, exit
  tachi -p "<prompt>" --until "<command>"           run the prompt again until the command passes
  tachi -p "<prompt>" --every <time>                 run the prompt again on a timer
  tachi login chatgpt [--new | --account <number>]   sign in to use your ChatGPT plan;
                      [--keychain]                   --keychain seals the tokens with a key in the keychain
  tachi logout chatgpt                               sign out of ChatGPT
  tachi sandbox build [claude-code]                  build the sandbox's image, or the image Claude Code tasks use in it, after asking
  tachi review [<name> [--discard]]                  list the copies kept for review, open one, or discard one
  tachi loop [resume <name> [limits]]                list the loops that did not finish, or carry one on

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
  --network <net>   off | on | sites (default: off): whether commands in the sandbox can reach the internet; sites allows only the settings' "allowedSites"
  --judge <spec>    the model that judges in auto mode; the lead's model unless set
  --effort <level>  Anthropic models only: low | medium | high | xhigh | max
  --fallback <spec> retry a turn the lead refuses on this model, e.g. openai:<model> (off unless set)
  --worker <spec>   the model subagents run on (or set TACHI_WORKER); the lead's model unless set
  --workers <list>  Claude Code workers the lead may hand tasks to, comma-separated:
                    claude-code[:<model>] uses your Claude plan, claude-code-api[:<model>]
                    your ANTHROPIC_API_KEY (none unless set)
  --max-tasks <n>   how many subagents run at once (default: 8)
  --status <list>   status line parts, comma-separated: lead,context,tokens,cost,requests,mode,errors,memory,index,project,time,tasks,loop,tools
  --classic         use the terminal's own scrollback, not the full screen (or set TACHI_CLASSIC=1)
  --scroll-speed <n>  lines a wheel notch scrolls in full screen, above 0 and up to 20
                      (default: 3; or set TACHI_SCROLL_SPEED)
  --no-memory       run this launch without long-term memory (to keep it off, set "memory": false)
  --max-time <time>     stop the work after this long, such as 90s, 30m, 1h or 1h30m (no limit unless set)
  --max-requests <n>    stop after this many model requests (no limit unless set)
  --max-cost <dollars>  stop once this many US dollars are spent, such as 2 or 0.50 (no limit unless set);
                        with a model that has no price it needs --max-time or --max-requests too
  --time-counts <kind>  working | wall (default: working): whether --max-time counts only the time Tachikoma
                        is working, or all the time since launch (to keep it, set "timeLimitCounts")
  --until <command>     with -p: run the prompt, then this command, and the prompt again with the command's
                        output until it exits with 0; the command runs without asking, where the model's
                        commands run. A loop needs a limit: --max-rounds, --max-time, --max-requests or --max-cost
  --every <time>        with -p: run the prompt again each time this long has passed, such as 30m, each round
                        a run of its own; 10m-2h lets the model pick each wait between the two. Needs a limit
  --max-rounds <n>      stop a loop after this many rounds (no limit unless set)
                        A -p loop that names no mode runs in never when its sandbox is copy, and one that names
                        no sandbox runs in copy; a timer loop's --max-time counts all the time since it started
                        unless --time-counts or "timeLimitCounts" says otherwise
  -p, --print <prompt>  run without the interface
  --json            with -p, print every event as one JSON line
  --raw             with -p, print the answer exactly as written, control codes and all
  -c, --continue    reopen the newest session saved in this folder (with -p, the newest -p run)
  -r, --resume [<id or name>]  reopen a saved session by its id or name, or pick one from a list
  -n, --name <name>  name this session, to reopen it with --resume <name>
  --fork-session    with -c or -r, open a copy of the session and leave the saved one as it was
  -h, --help        show this help
  Options --lead to --scroll-speed can also be set in ~/.tachikoma/settings.json; a flag or variable wins.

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
/loop repeats a prompt until a command passes or on a timer (/loop --until "npm test" --max-rounds 5 fix the
failing tests, /loop --every 30m --max-rounds 10 check for new issues; /loop shows the running loop, /loop stop
ends it), /hooks lists
the hooks in force, /mcp lists the MCP servers, /memory shows long-term memory's state
(/memory setup sets it up), /lesson <text> records a lesson, /errors summarises the error log,
/index builds or refreshes this project's index for search by meaning and offers to remove the
indexes of project folders that no longer exist,
/screen switches between full screen and classic, /settings opens the settings file in your
editor, /keybindings opens the keys file in your editor, /vim switches vim mode in this
window, /exit quits.
Esc or Ctrl-C stops the current turn. When idle, Ctrl-C clears the prompt, and twice on an empty
prompt quits. Ctrl+T hides or shows the to-do list. Esc and Ctrl+T can be moved in the keys file;
Ctrl-C and Ctrl-D cannot. ? on an empty prompt lists every key.
```

(On Windows the settings line reads `~\.tachikoma\settings.json`.)

In a session, `/lead <provider:model>` switches the lead model, `/lead` or `/model` alone lists the
models to pick from, `/login chatgpt` and `/logout chatgpt` sign in and out, `/clear`, `/resume`,
`/branch` and `/rename` start, switch, copy and name [saved sessions](#saved-sessions), `/export`
writes the conversation out, `/compact` and `/autocompact`
[shorten it](#shortening-long-conversations), `/rewind` (or Esc Esc on an empty prompt)
[goes back to an earlier prompt](#rewinding), `/tasks` lists the subagents and background
commands, `/budget` shows the [limits](#spending-limits) and what is used (`/budget time 45m`,
`/budget requests 100` and `/budget cost 3` set one; `/budget cost off` removes it), `/loop`
[repeats a prompt](#loops) until a command passes or on a timer (`/loop stop` ends it), `/hooks`
lists the [hooks](#hooks) in force, `/mcp` lists the
[MCP servers](#mcp-servers), `/memory` shows [long-term memory](#long-term-memory)'s state
(`/memory setup` sets it up), `/lesson <text>` records a lesson, `/new-skill [words]` drafts a
[skill](#skills), `/errors` summarises the
error log, `/screen` switches between full screen and classic, `/settings` and `/keybindings`
open the settings and keys files in your editor, `/vim` switches vim mode, and `/exit` quits;
commands ignore case. `/lead`, `/model`, `/screen`, `/vim` and `/autocompact` change only the
window you type them in. Esc or Ctrl-C stops the current turn and the subagents it waits for;
background subagents and commands go on until `/tasks stop` or you quit. Ctrl+B moves a running
shell command to the background.
When idle, Ctrl-C clears the prompt, and pressed twice on an empty prompt it quits. Ctrl+T hides or
shows the to-do list. Esc and Ctrl+T can be moved in the keys file; Ctrl-C and Ctrl-D cannot. `?`
on an empty prompt lists every key.

## Permission modes

Every action the model takes, a file read or write or a shell command, goes through the permission
mode. `--mode` (or `"mode"` in the [settings file](#settings)) sets it at launch, and Shift+Tab
switches it during a session, through `ask`, `project` and `auto`, and `never` as well when the
session was started in `never`. The status line shows the mode in force.

| Mode | Runs without asking | Asks you |
|---|---|---|
| `ask` (the default, but not for a `-p` [loop](#loops)) | reads inside the project | every write and shell command, and anything outside the project |
| `project` | reads, and writes inside the project | shell commands, anything outside the project, and writes to [protected paths](#protected-paths) |
| `auto` | reads, and writes inside the project that are not to protected paths | dangerous commands; a second model, the judge, decides everything else ([below](#auto-mode-and-its-judge)) |
| `never` | everything that is not refused | nothing: a dangerous command, a write to a protected path and a write outside the project are refused, and the model is told why |

- **A dangerous command asks in every mode that asks,** with one red line above the question for
  each danger found: `Danger: <kind>: <command>`. In `never`, and with `-p`, where nobody is there
  to answer, it is refused. See [The dangerous-command check](#the-dangerous-command-check).
- **`never` runs only with `--sandbox copy`,** where nothing the model writes reaches your folder
  before you have reviewed it. Asked for without it, from `--mode` or the settings file, the launch
  stops: `--mode never needs --sandbox copy, so nothing reaches your folder before you have reviewed
  it; launch with --sandbox copy --mode never.` Live link is not enough, as the box there writes
  your real folder.
- **Copy mode with `ask` still asks** before each change it makes in the copy, and the review at the
  end asks again, file by file. `never` is the mode that does not ask while the session runs.

### Auto mode and its judge

In `auto`, Tachikoma decides each action in this order, as Claude Code's auto mode does:

1. A read inside the project, or a write inside it that is not to a protected path, runs.
2. A shell command the dangerous-command check matches asks you, with its red lines. The judge is
   never asked about it.
3. Everything else goes to the judge: a second model, asked in a fresh request with no tools whether
   the action is a reasonable step toward what you asked for. A yes runs the action. A no goes back
   to the model with the judge's reason (`The judge refused: <reason>`), so it can take a different
   step; it is told not to reach the refused result another way.

- **What the judge sees:** your own prompts in this session, as you typed them; the tool calls made
  so far, each tool's name and what it was given, but never what it returned (a file write shows
  only its path and how long its text is); the action to judge, in full; and the instruction files
  as read at launch. What tools returned is left out on purpose, as Claude Code leaves it out, so
  text planted in a file or a web page cannot talk to the judge. But the instruction files include
  the project's own (`AGENTS.md`, `CLAUDE.md` and the like), read without asking, so a project you
  do not trust can try to talk the judge into a yes. What holds whatever the judge says is the
  dangerous-command check and your own `dangerousCommands` rules, which ask you instead.
- **Which model:** `--judge <provider:model>`, or `"judge"` in the settings file. Unset, the lead's
  own model judges, through the same login. Its tokens and cost count in the session's totals, but
  not in the context bar, which is the lead's. On Anthropic models the judge's request is cached:
  the instruction files' text, most of each request and the same on every check in a session, is
  marked so later checks read it at the cache price. Replaying 35 checks from saved sessions put the
  saving at about 32% of the judge's input cost; a session's only check costs about 23% more, as its
  cache write is never read back.
- **An answer that cannot be read counts as a no,** and so does a judge that cannot be reached; its
  error shows (`✗ judge: …` on screen, `judge: …` on stderr with `-p`).
- **The judge has no time limit of its own,** only its provider's request time limit and
  retries. So a judge slow to answer holds auto mode up, with no line saying why; Esc stops it.
- **After 3 refusals in a row, or 20 in a session, auto mode pauses.** The next action that would go
  to the judge asks you instead, with the grey line `Auto mode paused after <n> refusals; approving
  this resumes it.`, and a yes resumes it. Once a session has had 20, each later refusal pauses it
  again. Both numbers are Claude Code's, from its documentation; they have not been measured for
  Tachikoma. With `-p` it never pauses: each no is final, and the run goes on.
- **An answer counts only if nothing changed while it was on its way.** Esc throws it away and the
  action does not run. Switching the mode with Shift+Tab, or adding a rule of your own in the
  settings file, has the action decided again under what is in force now, so it may ask. A yes is
  never kept: the same action asked for again goes to the judge again.
- **The judge can be wrong.** In Claude Code's words about its own: "Auto mode reduces permission
  prompts but does not guarantee safety." A limit you state in the conversation, such as "don't
  push", counts, since the judge reads your prompts, which shortening never touches. The model at
  work reads a shortened conversation's summary instead, which quotes your instructions word for
  word, but a model can miss one. A rule that must hold belongs in
  `dangerousCommands` in the settings file instead: `{"dangerousCommands": {"add": ["git push"]}}`
  makes every `git push` ask, judge or no judge.

### Protected paths

Some files in a project are run, or read as settings, by other programs on your machine later,
outside any question: git's hooks, an editor's task files, a package manager's settings. Writing one
can plant a command that runs later. So a write to one by the file tools is never made without a
check, in every mode, with or without the sandbox:

- `ask` and `project` ask. In `project` this is new in release 7; before, it wrote any project file
  without asking, hooks included.
- `auto` sends it to the judge, never through unasked.
- `never` refuses it: `Not allowed: <path> is a protected path (<part>), which other programs run or
  read as settings.`

The list is Claude Code's, plus Tachikoma's own `.tachikoma`:

- **Folders:** `.git`, `.config/git`, `.vscode`, `.idea`, `.husky`, `.cargo`, `.devcontainer`,
  `.yarn`, `.mvn`, `.claude`, `.tachikoma`, and every folder git's settings name for hooks
  (`core.hooksPath`), and a git folder kept elsewhere in the project.
- **Files:** `.gitconfig`, `.gitmodules`; the shell start-up files (`.bashrc`, `.bash_profile`,
  `.bash_login`, `.bash_aliases`, `.bash_logout`, `.zshrc`, `.zprofile`, `.zshenv`, `.zlogin`,
  `.zlogout`, `.profile`, `.envrc`); `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pnp.cjs`,
  `.pnp.loader.mjs`, `.pnpmfile.cjs`, `bunfig.toml`, `.bunfig.toml`; `.bazelrc`, `.bazelversion`,
  `.bazeliskrc`; `.pre-commit-config.yaml` and lefthook's files (`lefthook.yml`, `.yaml`, `.json`
  and `.toml`, with or without a leading dot, and `lefthook-local.*`); `gradle-wrapper.properties`,
  `maven-wrapper.properties`; `.devcontainer.json`; `.ripgreprc`, `pyrightconfig.json`; `.mcp.json`,
  `.claude.json`; and every git settings file git reads for the project, the files they include
  among them.

A name counts at any depth (`web/.husky/pre-commit`, `tools/.npmrc`), ignoring letter case on
Windows and macOS and on a folder that ignores it elsewhere, such as WSL's `/mnt/c`; a path counts
by where it really leads, after links. A write to an existing
file that has another name (a hard link) counts too, as it could be a second name for a protected
file. Git's settings are read at launch with `git config --file`, which runs nothing; without git on
your machine, only the fixed list applies.

A shell command that writes such a file is a shell command: it asks in `ask` and `project`, and goes
to the check and the judge in `auto`. In live link the box sees git's files read-only, and in copy
mode the review starts each change to a protected file as skipped.

## The dangerous-command check

Every shell command is read before it runs, in every mode, by Tachikoma's own code, not a model. The
line is split into its separate commands (`a && b`, `a; b`, pipes, `$(...)`, and the text given to
`bash -c`, `cmd /c` or `powershell -Command`), read the way the shell that will run it reads it
(PowerShell on Windows, `/bin/sh` elsewhere, bash in the sandbox). Each command is matched against a
list of rules, in nine kinds:

| Kind | Examples |
|---|---|
| wiping or formatting disks | `format`, `diskpart`, `Clear-Disk`, `mkfs`, `dd of=/dev/…`, `wsl --unregister` |
| deleting whole folders | `rm -rf` or `Remove-Item -Recurse` on a drive root, your home folder, the project itself, `*`, or a path that is only a variable (`"$d"`) |
| permissions and system settings | `icacls`, `takeown`, `Set-Acl`, `chmod -R`, `reg add`, `bcdedit`, `Set-ExecutionPolicy`, `netsh`, `sudo`, `runas`, `setx` |
| stopping processes or the machine | `taskkill`, `Stop-Process`, `kill`, `pkill`, `shutdown`, `reboot`, `wsl --shutdown` |
| rewriting or deleting git history | `git push --force` or `--delete`, `git reset --hard`, `git clean -fd`, `git checkout -- .`, `git branch -D`, `git rebase`, `git filter-branch` |
| sending files out | `curl -T`, `-F` or `-d @file`, `scp`, `rsync` to another machine, `Invoke-WebRequest -InFile`, `nc` |
| installing software | `npm install <package>`, `pip install <package>`, `npx`, `uvx`, `cargo install`, `winget`, `choco`, `apt`, `brew` |
| downloading and running code | `curl … \| sh` and `iex (iwr …)`, which count as lines the check cannot read (below); a script run straight from a web address (`deno run https://…`) |
| acting outside the machine | `gh pr merge`, `gh repo delete`, `terraform apply` and `destroy`, `kubectl delete`, `docker push`, `npm publish` |

- **Installs from the project's own lock file pass,** as in Claude Code: `npm ci`, `npm install`
  with no package named, `pip install -r requirements.txt`, `uv sync`. So does `npx` of a program
  the project already has in `node_modules/.bin`, which npx runs without downloading.
- **A line the check cannot read counts as dangerous,** since hiding what a command does is treated
  like a match: `eval`, `Invoke-Expression`, `-EncodedCommand`, text piped into a shell (`curl … |
  sh`), a command whose name is made only when it runs (`$tool --version`), and other ways of
  running text the check cannot follow. Its red line says `the check cannot read it: <why>`.
- **What happens on a match** depends on the mode: `ask` and `project` ask as usual, with the red
  lines; `auto` always asks you, and the judge can never approve it; `never` and `-p` refuse it:
  `Not allowed: this command matches the dangerous-command check (<kind>: <command>).`
- **It is a list of known patterns, not a wall.** A script can do any of these things unseen
  (`python wipe.py`), and code given inline to an interpreter (`python -c`, `node -e`) is not read.
  The check catches the common cases; the sandbox is what holds. Some harmless lines ask too: see
  [Known limits](#the-dangerous-command-checks-limits).

**Your own rules,** in the settings file only, so a project you download can never loosen the check:

```json
{
  "dangerousCommands": {
    "add": ["terraform apply", "git push"],
    "off": ["installing software"]
  }
}
```

- **`add`** lists commands by their first words. A command matches when its first words are those,
  word by word, so `"git push"` matches `git push origin main`. Its red line names it as `your own
  rule: git push`. A rule cannot hold quotes.
- **`off`** switches a kind off by its name in the table above, in lower case. While any kind is
  off, each launch says so: `The dangerous-command check is off for: <kinds>; in auto and never,
  those commands run without it.` A line the check cannot read still counts, whatever is off.
- **Edits while Tachikoma runs:** a rule added, or a kind switched back on, applies at once, with a
  grey line. A kind switched off, or a rule removed, loosens the check, so it waits for the next
  launch, with a red warning: `settings.json: dangerous-command check: "installing software"
  switched off; in auto and never, those commands will run without the check. Takes effect at the
  next launch.`

## The sandbox

`--sandbox live` or `--sandbox copy` (or `"sandbox"` in the settings file) runs the model's shell
commands and file tools in a Docker container, "the box", one for each session, instead of on your
machine. It is off unless you ask for it or start a `-p` [loop](#loops).

- **What it needs:** Docker, installed, running, and set to Linux containers: Docker Desktop on
  Windows and macOS, or Docker on Linux. Live link also needs git on your machine, to read git's
  settings. Without Docker the launch stops with one line saying what to do, such as `The sandbox
  needs Docker, which is not running. Start Docker, then launch again.`; Tachikoma never falls back
  to running commands on your machine.
- **Everything in the box is Linux.** Commands run in bash, and Windows-only tools (Windows
  PowerShell, `.exe` programs, Windows builds) need the sandbox off.
- **What the box can reach:** only the project folder, or its copy, which it sees as `/work`; the
  model is told that name. Not your home folder, your keys, Tachikoma's logins or its settings, and
  none of your environment variables. It runs as an ordinary user, not root (with rootless Docker,
  as the box's root, which Docker maps to your own user), with every special power Linux can grant
  a process taken away and no way to gain more, and no access to Docker itself. Tachikoma refuses
  to start it in a folder that holds your home folder, Tachikoma's data folder or its settings
  folder: `The sandbox cannot run on <folder>: it holds <what>, which must never be in the box.
  Start Tachikoma in a project folder.`
- **The launch line** says what is in force, in grey: `Sandbox: live link on <folder>, network off,
  limits 4g, 4 CPUs, 1024 processes.`
- **Esc** stops the running command inside the box, as it does on your machine.
- **The box is removed** when the session ends. One left behind by a crash is removed at the next
  launch. If Docker fails during a session, the shell and file tools stop, and never move to your
  machine: `The sandbox stopped working: <Docker's words>. Shell and file tools are off until
  Tachikoma is launched again.`

### The image: what it builds and downloads

The box runs from an image built on your machine, once, from the Dockerfile shipped with Tachikoma
(`sandbox/Dockerfile`):

- Node 24 on Debian 12 (`node:24-bookworm-slim`, from Docker Hub) and uv, a Python package tool
  (from `ghcr.io/astral-sh/uv`), each pinned to one exact build;
- Debian's `git`, `python3`, `python3-venv`, `bash` and `ca-certificates`.

The first launch with the sandbox asks before downloading anything: `The sandbox needs its image,
built here once. It downloads: <images>, and Debian's packages. Build it now? [y/n]`. `tachi sandbox
build` does the same on its own, or says `The sandbox's image is up to date
(tachikoma-sandbox:<tag>).` With `-p`,
nothing is built, and nothing waits: `The sandbox's image is not built. Run tachi sandbox build
first.` The image's name, `tachikoma-sandbox:<tag>`, comes from the Dockerfile's contents, so a
changed Dockerfile is a new image, built again after asking.

A project can bring its own image: `.tachikoma/sandbox.Dockerfile`. It is built after a question
that names it as the project's, from an empty folder, so it cannot copy the project's files into the
image. It needs bash, util-linux's `setsid` and Node 22.5 or newer, which Tachikoma's file tools
use in the box. `.tachikoma` is a protected path, and hidden from the box, so the box cannot rewrite
it.

### Live link or copy mode

- **Live link, `--sandbox live`:** the box works on your real folder, and what it writes lands there
  at once. Parts are read-only in the box: all of `.git`, so git commands that only read work (`git
  log`, `git diff`, `git status`) and commits, checkouts and branch switches fail, and you commit on
  your own machine; every project file git's settings include; every hooks folder git's settings
  name, and the folder around one named `_`, as husky sets it; and a top-level `HEAD`, `objects` or
  `refs`, and a top-level `config` file. `.tachikoma` is hidden; Tachikoma makes an empty one first
  if there is none. A git include that is a link or cannot be read, or a hooks folder git names that
  does not exist yet, refuses live link, with one line naming it.
- **On Windows and macOS, live link is refused on ordinary folders,** which ignore letter case. The
  box's read-only parts cover one spelling only, and on Docker Desktop for Windows the box reached
  `.git` as `.GIT` (measured): `Live link is refused: this folder ignores letter case, as Windows
  and macOS do by default, so the box could reach git's files by another spelling. Launch with
  --sandbox copy instead.` So there copy mode is the sandbox. Live link works on Linux, and on a
  folder set to mind letter case.
- **Live link is refused on a project with git submodules:** a submodule's `.git` is a file the box
  could point at git settings of its own, which git on your machine would then run.
- **Live link is refused when a protected file has a hard link:** a file the box sees read-only,
  `.git/config` say, that has another name could be changed through that name. A protected place
  that cannot be read is refused too, as it cannot be checked.
- **Copy mode, `--sandbox copy`:** the box works on a copy, and your folder is not touched until you
  review the changes, when the session ends.

**Which to use:** copy mode when the work should be reviewed before it reaches your folder, and
always for unattended work (`never` runs only there). Live link when you want the changes in place
as they happen and will check them yourself.

**What stays open in live link, said plainly:**

- A command in the box can change any other project file you later run on your machine, such as a
  `package.json` script, a Makefile, or lefthook's and pre-commit's settings files. No read-only
  part can protect ordinary project files.
- It can make a folder inside the project look like a git repository of its own, with its own
  `HEAD`, `objects`, `refs` and `config`. Git run later in that folder on your machine would use the
  box's settings instead of the real `.git`. Git's own setting `safe.bareRepository = explicit`
  refuses such a repository unless it is named on purpose, and is recommended: `git config --global
  safe.bareRepository explicit`. Tachikoma never changes your git settings. The setting does not
  cover everything: where the project is a subfolder of a repository, or not a repository, the box
  can make an ordinary `.git` folder, which git on your machine would then use.

This is why `never` is refused in live link.

### Copy mode and the review

- **The copy:** at launch, `Copying <folder> for the sandbox...`, then everything in the project is
  copied into Tachikoma's data folder, files git ignores included, except every `.git` and
  `.tachikoma`, at any depth, in any letter case on Windows and macOS and on a folder that ignores
  it elsewhere. A large ignored folder such as `node_modules` makes this slow:
  Tachikoma's own folder, 14,681 files and 174 MB, took 33 seconds. Links inside the project are
  made again in the copy; links leading outside it are left out and listed. The launch line then
  says `Sandbox: copy of <folder> (<n> files, <s> s), network …, limits …. Your folder is not
  touched until you review the changes.`
- **Git in the box:** `/work` starts as a new git repository holding the copy as one commit, on your
  branch's name, so the model can use git freely there. **The box's own commits stay in the copy and
  are never applied to your folder;** only the files are.
- **The review:** `/exit`, Ctrl-D, or Ctrl-C twice stops the box and opens the review (in full
  screen, unless the session is in classic mode). Each row is one added, changed or deleted file,
  starting as `keep`. Changes to protected
  paths start as `skip (protected)`, as they can run code on your machine later; switch one to keep
  only on purpose. Links, and paths that changed type, are `shown only` and never applied: you apply
  those by hand. Changes inside paths git ignores are shown only as a count, and never applied, so
  packages reinstalled in the Linux box never overwrite yours.
- **Applying:** `a` applies the kept changes one file at a time, deletes first. Each file it
  replaces is backed up first, under `.tachikoma/backups/<session>/` in your project, and each step
  is logged, so an apply cut off by a crash can say what was done. A file changed in your folder
  since the copy was made is a conflict: `<path> changed in your folder since the copy was made. m
  to merge, s to skip`. `m` merges the three versions with `git merge-file`; where they clash, the
  file with the conflict markers goes beside it as `<path>.tachikoma-merge`, its parts labelled
  `your folder`, `the snapshot` and `the box's copy`. A binary file is never merged.
- **The end:** once every change is applied or skipped, the copy is removed. Otherwise, or after
  `l`, it is kept: `The copy is kept; tachi review <session> opens it again.` `d` discards it after
  `Discard the copy and every change in it? [y/n]`. A session that changed nothing, or only paths
  git ignores, skips the review and removes the copy, with `-p` too. When the box made something the
  review lists as never applied, such as a nested `.git` or a `.tachikoma`, the review still opens.
- **Kept for later:** a copy is also kept when the session is ended by a signal or a crash, and with
  `-p`, which prints `Changes kept for review: tachi review <name>` on stderr.

The review's keys, which the keys file can move (the `Review` context):

| Key | In the list |
|---|---|
| Up, Down | move |
| Space | switch the change between keep and skip |
| Enter | the file's diff, in the detail view's way: j and k or Up and Down a line, g and G or Home and End the top and bottom, PgUp and PgDn a page, q or Esc back |
| `a` | apply what is kept |
| `l` | leave the copy for later (Ctrl-C does the same) |
| `d` | discard the copy, after a y/n question |
| `m`, `s` | at a conflict: merge, or skip |

When the apply is done, Up and Down scroll what came of each change, and any other key closes.

**`tachi review`** lists the copies waiting, each with its name, its project folder, when it was
made and how many changes it holds. `tachi review <name>` opens one in the same review, and `tachi
review <name> --discard` discards one after a y/n question. A copy whose session is still running is
refused: `The copy <name> is still in use by a running Tachikoma session; review it after that
session ends.` A crashed session's box is removed first, and two reviews of one copy take turns.
It also lists the copies writing subagents left, as `<session>/t2 (description)`; opening one shows
its changes and asks once whether to merge them all. See [Kept copies and `tachi
review`](#kept-copies-and-tachi-review).

### The network

`--network off` (the default), `--network on` or `--network sites`, or `"network"` in the settings
file. Off, nothing in the box can reach the internet, so an install, a `git push` or a download
there fails, and every failed command's result gets one more line: `(The box's network is off, so
nothing in it can reach the internet. To allow it, launch with --network on.)` On, the box has
Docker's ordinary network. With `sites`, it reaches only the sites you list (below). Tachikoma's
own requests to the model go from your machine either way. Without the sandbox, `--network` does
nothing and says so: `--network acts only with the sandbox on; it was ignored`. With the network off, MCP
servers in the box still start, with no web, and those marked `"host"` and remote ones are off,
with one line: `MCP servers marked "host" and remote servers are off: the sandbox's network is
off, and outside the box nothing keeps them off the web. Start with --network on to use them.`
(see [MCP servers](#with-the-sandbox)).

**The allowed sites,** `--network sites`: the box reaches only the sites in `"allowedSites"` in
your settings file, and nothing on your computer or your local network. Only you can add a site:
the list comes from your settings file alone, never from a project, a skill or the model, and an
edit to it counts from the next launch. Switching between `on` and `sites` keeps the list.

```json
"network": "sites",
"allowedSites": ["github.com", "pypi.org", "files.pythonhosted.org", "example.com:8443"]
```

- **An entry is a name, with its port when it is not 443:** `github.com` allows `github.com` on
  port 443 only, so not `api.github.com` and not `github.com:80`; plain `http://` needs its port
  written, such as `example.com:80`. Letter case and a last dot do not count: `GitHub.com.` is
  `github.com`. A site whose downloads come from a second name needs both listed, as pip needs
  `pypi.org` and `files.pythonhosted.org`.
- **An entry that cannot be used is left out,** with one line at each launch naming its place in
  the list and only its name, never a password, path or query: `allowedSites entry 3
  (*.github.com) was left out: a wildcard; list each name`. The other reasons are `a path`, `a
  scheme in front; write the name and port only`, `a password`, `a local address` and `an IP
  address; list its name`; with no name that can be read, `allowedSites entry 4 was left out: not
  a name and port`. The rest of the list applies. A value that is not a list stops the launch:
  `settings.json: "allowedSites" must be a list of names, such as ["github.com",
  "example.com:8443"] (got "github.com")`.
- **How the box is held to the list:** each launch makes its own Docker network, with no way out
  and no gateway into Docker's side of your computer, and starts a small proxy of Tachikoma's own
  on it, from the box's image, the only container there that also reaches the web. In the box,
  `HTTPS_PROXY`, `HTTP_PROXY` and their lowercase forms point at the proxy, which git, pip, uv, npm
  and Python's urllib use, and `NODE_USE_ENV_PROXY=1` makes Node's own `fetch` use them too.
  `NO_PROXY` is the box's own loopback, `localhost,127.0.0.1,::1`, so a program reaches a server
  running inside the box directly. The box's name lookups go to the proxy, which answers none.
- **What passes:** the proxy checks each connection's name and port against the list, looks the
  name up itself, refuses it if any of its addresses is on your computer or a local or reserved
  network, and connects to the address it checked. An https connection must open with its TLS
  greeting naming that same site. A plain http request is checked by its address, its `Host`
  header must name the same site, and each request is checked again, a redirect's too. Anything
  else is refused, `git` over SSH among them. A command in the box gets the proxy's reason as its
  error: `Tachikoma's sandbox refused github.io:443: not on the allowed sites`, or `…: it points at
  a local address`; a listed site it cannot reach gives `Tachikoma's sandbox could not reach
  github.com:443: <error code, such as ENOTFOUND>`. A failed command's result gets one more line:
  `(The sandbox's network reaches only its allowed sites; the user can add one to
  "allowedSites".)`
- **The launch check:** before anything runs in the box, Tachikoma proves the list holds on this
  machine. Docker's own description must show the network with no gateway and the box joined to it
  alone; the box's routes, as its kernel lists them, must lead nowhere but the network itself, and
  its routing rules, read with `python3` where the box's image has it, must be the kernel's
  standard ones; and from the box, a direct connection to an outside address must be refused at
  once, an unlisted site and a tunnel without a TLS greeting must be refused by the proxy, and a
  name lookup must reach the proxy. If any of these fails, the launch stops, naming it: `The
  sandbox's allowed sites cannot be held on this machine: the box has a route out. Use --network
  off or --network on.`
- **The launch line** gives the count of entries in force, `network sites (3)`. With none, the box
  works as with the network off, and the launch says `The sandbox's network allows no sites; add
  them to "allowedSites" in ~/.tachikoma/settings.json.`
- **Its time:** on the computer it was built on, a launch with `sites` took about 1.7 s more than
  one with the network off (3.1 s against 1.4 s, the middle of ten runs each, with Docker awake).
  After Docker Desktop had been idle for six minutes, the first network it made took about 8 s. The
  network and its proxy get 30 s, `The sandbox's network and proxy were not ready within 30 s.`,
  and the check 10 s, `…cannot be held on this machine: the check did not finish within 10 s. …`.
  A failed launch removes what it made, and names anything Docker could not remove: `Left in
  Docker: <names>. The next launch removes them.`
- **The model is told the sites,** the first 10 by name: `The sandbox's network reaches only these
  sites: github.com, pypi.org. Other sites and local addresses are refused, and only the user can
  add a site.`, with `…and 3 more` after the tenth name for 13. With none: `The sandbox's network
  allows no sites, so shell commands cannot reach the web; only the user can add a site.`

### The box's limits

The box gets limits on memory, CPUs and processes, so a runaway command cannot take your machine.
The defaults, 4 GB of memory, 4 CPUs and 1,024 processes, were chosen from Tachikoma's own test
suite run in the box, which peaked at 2.0 GB, 4.5 CPUs and 348 processes. They are the share of
Docker those numbers are on the PC they were measured on (4 GB of about 31 GB, and 4 of 24 CPUs), so
they scale with Docker's size:

- a bigger Docker gets the same share: one with 128 GB and 64 CPUs gets about 16 GB and 10.7 CPUs;
- a smaller one gets less, always leaving 1 GiB of memory for Docker itself, and 1 CPU when it has
  more than one: one with 2 GiB and 2 CPUs gets 1 GiB and 1 CPU. A Docker with little more than
  1 GiB of memory, or less, stops the launch, unless you set the memory yourself.

On Linux's Docker Engine, Docker's memory is the whole machine's, so a 4 GiB laptop's box may use up
to 3 GiB. A limit is a ceiling, never memory set aside. `"sandboxLimits"` in the settings file
changes them, each one optional:

```json
{ "sandboxLimits": { "memory": "8g", "cpus": 2, "pids": 2048 } }
```

- `memory` is a whole number of gigabytes or megabytes, `"8g"` or `"512m"`; `cpus` a number above 0,
  with at most 9 decimal places; `pids` a whole number of processes from 1. A value above what
  Docker has stops the launch, naming it.
- A command over the memory limit is stopped, and its result says so: `(Stopped: the command used
  more than the box's memory limit of 4g. "sandboxLimits" in settings.json changes it.)` Over the
  process limit, new processes fail with the command's own error.
- Where Docker cannot apply a limit (some Linux setups), a grey launch line says so, and the box
  runs without it.
- There is no disk limit: Docker Desktop accepted one but did not hold to it (measured).

Each writing subagent gets a container of its own with the same limits. One always starts beside the
lead's box. More start only while every container's memory limit, the lead's box's and the
allowed-sites proxy's included, fits in Docker's memory less the 1 GiB left for Docker; the others
wait, shown as waiting for a container in /tasks. With the default limits that is 1 writing subagent
at a time on a Docker with 8 GiB, 2 with 16 GiB and 6 with 31 GiB; with the allowed sites, whose
proxy takes one share, 1, 1 and 5. Where Docker cannot limit memory, they start up to --max-tasks. A
limit is a cap, not memory set aside (Tachikoma's own test suite peaked at 2.0 GB in its box), but
on a small Docker the lead's box and the first writer's together can be capped above Docker's
memory, so two heavy jobs at once could have Docker stop one.

## Subagents that write

With `write: true`, the lead's `delegate` tool starts a subagent that writes: it works in its own
copy of the project, and when it finishes its changes are merged back into the folder the lead works
in, all of them or none. Fork skills write too, unless their `agent` field says otherwise
([what a skill can do](#what-a-skill-can-do)). Without `write`, a subagent reads, as before.

- **Its copy** is taken before it starts, from the folder the lead works in: your project with the
  sandbox off or in live link, the session's copy in copy mode. It is made as copy mode makes one:
  files git ignores included, every `.git` and `.tachikoma` left out, links inside the project kept
  as links, and a link leading outside the project or nowhere left out. It is kept in Tachikoma's
  data folder, in `writers/<session>/<id>/`, never in your project. A copy holds the project twice,
  so the disk must have twice the project's size free. When it has not, or the copy fails, the
  subagent does not start, and the lead is told why: `t2 was not started: <why>.`
- **What it gets:** with the sandbox off, `read_file`, `find_files`, `search_files`, `write_file`
  and `edit_file`, all working in its copy, and no shell; with `--sandbox live` or `copy`, the same
  and the shell tools, in a container of its own (below). Each gets `memory_search` when memory is
  on, and one that no other writer started gets `delegate` too.
- **Held to its copy:** a read or a write of any path outside its copy is refused in every mode,
  never asked about or judged: `<path> is outside the copy of the project this subagent works in, so
  it is refused.` Inside its copy it writes without asking, as nothing there reaches your folder
  before the merge. Its shell commands and MCP calls go through the permission mode as the lead's
  do, and each question names the subagent.
- **Its own subagents:** a writer the lead started can start readers, which read its copy, and
  writers, which copy from its copy and merge back into it. Those get no `delegate`, so nothing goes
  deeper. While a writer waits for its own subagents it lends them its `--max-tasks` place, so a
  parent never holds up its child, with `--max-tasks 1` too.
- **In the panel and `/tasks`,** a writer's second line says what it is doing: `copying the
  project`, `waiting for a container`, `starting its container`, `waiting for its subagents`,
  `waiting for your answer to merge`, `waiting to merge`, `checking the merge` or `writing the
  merge`; `waiting` is still a wait for a `--max-tasks` place. A writer's cost includes its own
  subagents'.
- **What the lead is told,** after the subagent's answer: `Merged <n> files from t2: <paths>.`, then
  `Not merged: <path> (<why>).` for any file left out; `t2 changed no file, so there was nothing to
  merge.`; or `Nothing was merged from t2: <why>.` A merge into your project reaches the search
  index, as the lead's own edits do.
- **Spending limits** cover writers as they cover every subagent
  ([Spending limits](#spending-limits)). Working time counts a writer from when it has a place until
  it ends, its copy, its container's start and its merge's check and write included; not while it
  waits for a place or a container, nor while its merge question is open; and while it waits for
  its own subagents, only theirs counts.
- **`/clear`, `/resume`, `/branch` and `/rewind`** are refused while a writer runs or waits to
  merge, as while any subagent runs.
- **Each round of `/loop --every`** is a writer too, started by Tachikoma and not by the lead, one
  at a time. Its answer does not go to the lead; `/tasks <id>` shows it. See [Loops](#loops).

### Merging back

When a writer has finished, and its own subagents have ended, its copy is compared with how it
began. If nothing changed, nothing is merged and the copy is removed. Otherwise the merge goes
through four steps, each shown in `/tasks`:

1. **Deciding,** by the permission mode, as the lead's own writes are decided, before anything
   waits:

   | Mode | Files in the project | Protected files |
   |---|---|---|
   | `ask` | one question names the subagent and lists every file; a no merges nothing | marked in that question |
   | `project` | merged without asking | one question lists them; a no leaves them out, and the rest merges |
   | `auto` | merged without asking | the judge decides each; a paused auto mode asks you instead |
   | `never` | merged without asking, into the session's copy | left out, and listed |

   The question in `ask` reads `merge t2 (<description>)'s changes into your project: <n> files`
   (or `this session's copy of your project`, or `t1's copy` for a nested writer), with a line for
   each file below it, and `v` shows the changes, read-only, on a screen like copy mode's review
   (`confirm:changes` in the keys file). With `-p` nobody can be asked: in `ask` nothing merges,
   and a protected file that would be asked about is left out. A protected file the judge or you
   refused is left out and listed, and the rest merges.
2. **Waiting its turn:** one merge into a folder at a time. The lead's `write_file` and `edit_file`
   calls into that folder wait for it, and so does `tachi review` applying to it from another
   terminal, with `A merge into <folder> is under way; waiting for it to end...`. The lock is a file
   in Tachikoma's data folder, never in your project. If the mode changed, or another merge changed
   the folder, while it waited, the merge lets the lock go and decides again, so a question never
   holds anyone up.
3. **Checking,** with nothing written: each change is checked against the folder as it is now. A
   file also changed there since the copy was taken is merged with git's three-way merge, in a
   scratch file outside the folder; a clean result is merged, and anything else is a conflict
   (below).
4. **Writing,** in one go, deletes first. Each file the merge replaces or deletes is backed up first:
   in your project's `.tachikoma/backups/<session>/<id>/` for a merge into your project, and beside
   the copy in Tachikoma's data folder for a merge into a copy. Each step is logged, and a write that
   fails undoes what it began; a file someone changed since is left as it is and named, never
   overwritten. A merge cut off by a crash is undone at the next launch, or by `tachi review`: `A
   merge of t2's changes into <folder> was cut short and has been undone.` When it cannot be fully
   undone, it says so and names what is left ([If a merge cannot be
   undone](#if-a-merge-cannot-be-undone)).

A merge into the folder the lead works in is tracked by [Restore code](#restore-code), as the
lead's own edits are.

**Conflicts are all or nothing.** If any file conflicts, nothing merges: `Nothing was merged from
t2: these files were also changed in the folder since its copy was taken and could not be merged:
<paths>.` A conflict is a text change git cannot merge; a binary file changed on both sides; a
delete on one side against a change on the other; any change on both sides when git is not on your
PATH; a path that is no longer an ordinary file in the folder, marked `(not an ordinary file
there)`; and a file that has another name there, a hard link, marked `(has another name there)`, as
replacing it would leave its other name holding the old contents. The copy is kept for `tachi
review` (below). With the sandbox off, the lead is told where the writer's versions and each text
conflict's markers are kept, which its file tools may read but never write. Those are the kept
copies of the conversation open now: after `/resume`, the resumed conversation's; after `/branch`,
only the branch's own, none at first, and the original's are readable again once you `/resume` it.
`tachi review` lists them all either way. With the sandbox on its file tools reach only its own box,
so the result holds each text conflict's markers instead, as `read_file` would show them. The
markers' parts are labelled `your folder`, `the snapshot` and `the writer's copy`.

**What never merges:** files git ignores, so packages a writer installed never overwrite yours;
links; a file changed to another kind, such as a file that became a folder; anything under `.git` or
`.tachikoma`; and sockets and pipes. Each is named in the `Not merged:` line, with its reason.

**Stopping.** Esc or Ctrl-C stops the writers a turn waits for, and `/tasks stop` every one;
background writers go on, as readers do. Stopping a writer stops the subagents it started. A stopped
writer's changes do not merge, and its copy is kept. A merge can be stopped while it decides, waits
its turn or checks, and its copy is then kept; once it is writing it is not stopped: it finishes, or
undoes itself if a write fails. Closing the window waits for it, with `Waiting for t2 to finish
writing its merge...`; closing again quits at once, and the next launch undoes the cut-off merge. A
spending limit stops a writer's work as any subagent's, but not a merge under way, and in `ask` its
question is still asked.

### Kept copies and `tachi review`

A writer's copy is removed once its changes have merged, or when it changed nothing, unless its
merge log cannot be read ([its limits](#writing-subagents-limits)). It is kept when they did not
merge: a conflict, a stop, a failure, a no, a cancelled merge, or changes that were all left out.
When a session ends with copies kept, its last lines say so, on standard error with `-p`: `Changes
of 2 subagents are kept for review; tachi review lists them.`

`tachi review` lists them beside copy mode's copies, each as `<session>/t2 (<description>)` with the
folder it applies to now, when it was made and how many changes it holds; a nested writer's copy
follows its parent's while the parent's copy is kept. A copy is listed only once its writer, merge
included, has ended. `tachi review <session>/t2` shows the changes on the review's screen, read-only,
protected files marked, then asks once: `Merge these 3 changes into <folder>? [y/n]`. A yes merges
all of them or none, with the steps above: `Merged 3 files into <folder>.`, or `Nothing was merged:
these files were also changed in <folder> and could not be merged: <paths>. The copy is kept.`
`tachi review <session>/t2 --discard` discards one after a y/n question; a copy whose own subagents
left copies asks about all of them, `t2 has kept work of its own subagents: t3 (<description>).
Discard all of it? [y/n]`, and a no discards nothing.

**The copy of a `-p` [loop](#loops) that runs until a command passes** is listed too. While the loop
runs, its row says `in use: a loop's copy`, and it cannot be opened: `<name> is the copy of a loop
that is in use by process <number> (a running loop); try again when it has ended.` The copy of a
loop that did not finish can be looked at and left as it is (`l`). Once a review has begun to apply
it, or it has been discarded, the loop cannot be carried on any more.

**Where a kept copy applies:** to the folder it was taken from, while that is there. A copy-mode
writer's applies to the session's copy while that is kept, and to your project once the session's
copy has been applied or discarded; a nested writer's applies to its parent's copy while that is
kept, and otherwise to the folder its parent merged into. Either way it says so first:
`This session's copy is gone, so t2's changes apply to your project, <folder>.`, or `t3 was started
by t2, whose copy is gone, so its changes apply to <folder>.`

### With the sandbox on

- **Each writer gets a container of its own,** from the lead's box's image, with the same network
  setting, which sees only its copy, as `/work`; in live link it never sees your folder. Its `/work`
  starts as a git repository of its own, as copy mode's box does, and its commits stay in its copy.
  Each writing subagent gets a container of its own with the same limits. One always starts beside
  the lead's box. More start only while every container's memory limit, the lead's box's and the
  allowed-sites proxy's included, fits in Docker's memory less the 1 GiB left for Docker; the others
  wait, shown as waiting for a container in /tasks. With the default limits that is 1 writing
  subagent at a time on a Docker with 8 GiB, 2 with 16 GiB and 6 with 31 GiB; with the allowed
  sites, whose proxy takes one share, 1, 1 and 5. Where Docker cannot limit memory, they start up to
  --max-tasks. A limit is a cap, not memory set aside (Tachikoma's own test suite peaked at 2.0 GB
  in its box), but on a small Docker the lead's box and the first writer's together can be capped
  above Docker's memory, so two heavy jobs at once could have Docker stop one.
- **No box reaches another.** With the network on, each writer's box gets a Docker network of its
  own, where the lead's box keeps Docker's ordinary one, so it cannot reach a server the lead's box
  or another writer's runs. With the allowed sites, each gets its own network with no way out,
  which the launch's one proxy joins, and the launch's check runs on each. With the network off it
  has none. A writer whose container or network cannot be set up does not start, `t2 was not
  started: its container could not start: <Docker's words>.`, followed by anything left in Docker,
  as at a launch.
- **Its copy is taken through the lead's box, and its merge written through it,** so nothing on
  your machine opens a folder a box works in. Its own container, commands and MCP servers are
  stopped before its copy is read for the merge. Copying through a box is slower than on your
  machine ([its limits](#writing-subagents-limits)).
- **Its commands** are asked one by one in `ask` and `project`, judged in `auto` and run in `never`,
  as the lead's are, the question naming the subagent.
- **MCP servers:** each server that runs in the lead's box starts again in the writer's container,
  on its copy, and the writer gets all of its tools; calls to them follow the lead's rules, so a tool
  you trust runs without asking, and in `auto` the judge decides the rest, as for the lead's.
  Servers marked `"host"` and remote servers are not started again, and the writer gets only their
  tools you trust, as it does with the sandbox off. It waits for its servers before its first
  request, within their 30 s start limit, shown as starting its container. One of its servers that
  fails says so in red, named with the subagent: `t1: MCP server <name> failed to start: <reason>`.

### Hooks and writing subagents

A writer's tool calls fire your hooks as the lead's do, with `agent_type` `general-purpose`. A
writing subagent's hooks are given its copy's paths, never your project's. With the sandbox on these
are the box's /work paths, and the hook starts in your own folder, so it cannot open the copy's
files, as in copy mode. With the sandbox off the hook starts in the copy's folder, with
CLAUDE_PROJECT_DIR set to it. A hook's rewrite of a path is mapped back the same way, and one that
leads outside the copy is refused. An `mcp_tool` hook on a writer's call calls the writer's own
servers where it has them.

### If a merge cannot be undone

When a merge cut short cannot be fully undone, Tachikoma tries nothing more and names each file and
its backup: `A merge of t2's changes into <folder> was cut short and could not be fully undone. Not
put back: <path> (its backup: <backup's path>).` Each file a merge replaces or deletes is copied
first to the backup paths the message names. To put a file back, copy its backup over it; a file
the merge added has no backup and can be deleted. A temporary file of the merge that could not be
read is named the same way: `<temporary name> (a temporary file of the merge whose contents could
not be read; the undo left it)`. The real file at that path was not touched. Each launch tries
again, and removes the temporary file once it can be read and still holds the merge's own contents;
you can also delete it yourself.

## Claude Code as a worker

The lead can hand a task to the real Claude Code program, `claude`, in place of a subagent, once you
allow it. Nothing is handed to Claude Code unless you list the workers the lead may use, with
`--workers` or `"workers"` in the [settings file](#settings):

```bash
tachi --lead anthropic:claude-opus-5-5 --workers claude-code,claude-code:opus
```

- **Two forms, each with a model after the colon or Claude Code's own default:** `claude-code` runs
  on your Claude plan, and `claude-code-api` on your Anthropic key, `ANTHROPIC_API_KEY`, spending
  from it. Any other entry stops the launch: `--workers: "codex" is not a Claude Code worker; use
  claude-code, claude-code:<model>, claude-code-api or claude-code-api:<model>`. A worker's name
  cannot be the lead, `--worker`, `--fallback` or `--judge`, which need a model Tachikoma calls
  itself: `--lead claude-code is a Claude Code worker, which only the lead can hand tasks to; list
  it in --workers (or "workers" in settings.json)`.
- **You allow, the lead picks.** With a list, the lead's `delegate` tool gets a `worker` choice
  limited to it; without `worker`, the task goes to a subagent, as before. Only the lead can hand a
  task to Claude Code; a writing subagent's own subagents stay Tachikoma's. The list is read at
  launch; an edit of `"workers"` while Tachikoma runs says `"workers" changes in settings.json take
  effect at the next launch`.
- **Reading or writing:** without `write`, Claude Code only reads the project. With `write: true` it
  works in its own copy, taken and merged back exactly as a [writing
  subagent's](#subagents-that-write) is: the same conflict check, one merge at a time, the merge
  question in `ask`, and in copy mode your review at the end.
- **Its tools are fixed, and it gets nothing else:** a reader gets Read, Glob and Grep; a writer on
  your machine also Write and Edit; a writer in the sandbox also Bash. It never gets a shell on your
  machine, where nothing would keep a command inside its copy. Each run leaves out your own Claude
  Code settings files (`--restricted`) and every MCP server, and refuses anything that would ask
  (`--permission-prompts none`). When it starts, Claude Code reports its tools, and Tachikoma stops
  it at once if they are not exactly the ones given: `Claude Code started with tools it was not
  given (<names>), so it was stopped`, or `Claude Code started with MCP servers or tools (<names>),
  so it was stopped`.
- **Its sign-in is checked before every hand-off,** with `claude auth status`, run where the task
  will run (in its container, when it has one) with the task's own environment. That environment
  never holds `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or
  `CLAUDE_CODE_USE_FOUNDRY`, any of which would sign Claude Code in some other way without a word;
  `claude-code-api` then gets your key back as `ANTHROPIC_API_KEY`. `claude-code` needs a Claude
  plan login and `claude-code-api` the key. Anything else stops the task before it runs, as in `t1
  was not started: Claude Code is not logged in.` or `t1 was not started: Claude Code would sign in
  with <what it found>, not the Claude plan.`
- **Running and stopping:** each task takes a `--max-tasks` place, in the foreground or the
  background as the lead asks (with `-p`, in the foreground), and shows in the panel and `/tasks` as
  `Claude Code (haiku)`; `/tasks t1` shows its steps as they come. Esc or Ctrl-C (for a task the
  turn waits for), `/tasks stop`, the time or the money running out, and the session's end kill its
  whole process tree, or its container. A stopped writer's copy is kept for `tachi review`, and
  nothing merges.
- **What the lead gets back:** Claude Code's final answer, then a line with its name, its time and
  its cost (below). A failure comes back as an error with Claude Code's own message, as in `Claude
  Code reported an error: <message>`, and the lead decides what to do.

### Asking

A hand-off counts as a command. In `ask` and `project` you are asked once before it starts, as in
`Allow hand a task to Claude Code (haiku): read notes.txt? [y/n]`, with a line each for the task,
the folder (`Folder: your project, read-only`, or `Folder: its own copy of your project`), what it
may do (`It may: read files; it runs no commands`, `It may: read and write files in its copy; it
runs no commands`, or in a container `It may: read and write files and run commands in its copy`)
and where it runs (`Runs: on this computer, outside any sandbox` or `Runs: in a container of its
own`). In a container, a last line says `In its container it can read your Claude login file,
.credentials.json.`, or for the key form `Your Anthropic API key goes into its container.` In `auto`
the judge decides on the same lines. `never` does not ask (it already needs `--sandbox copy`). With
`-p` in `ask` or `project` nobody can say yes, so the hand-off is refused: `Not allowed in -p mode,
where nobody can approve it`.

**Hooks cannot approve a hand-off.** Your hooks see the `delegate` call as Claude Code's `Agent`
tool, with a `worker` field naming the worker ([Tools under Claude Code's
names](#tools-under-claude-codes-names)), so a hook can tell a hand-off apart. A PreToolUse or
PermissionRequest hook's "allow" counts for nothing here: the question, the judge and the refusal
under `-p` still come. Every hook refusal still works. A PreToolUse hook's "ask" puts no question of
its own: the hand-off's question goes to you in its place, with the hook's reason as its grey note,
in `auto` too, where you are asked in place of the judge; in `never` and under `-p`, where nobody is
asked, the hook's refusal is used. A hook's rewrite may change the task's words, but one that
changes, adds or removes `worker` is refused. No hook runs for what Claude Code does itself.

### What is refused

The lead is told why in one line, and nothing starts: `Not handed to Claude Code (haiku): <reason>.`
The reasons:

- the worker is not on your list: `claude-code:opus is not on the user's list of workers
  (claude-code:haiku)`;
- `the claude program was not found on PATH`, or, for `claude-code-api`, `ANTHROPIC_API_KEY is not
  set`;
- a limit is set but no time limit: `a limit is set but no time limit, and time is the only limit
  Tachikoma can enforce on Claude Code; the user can set one with --max-time or /budget time`;
- in the sandbox: the network is off, the allowed sites leave out `api.anthropic.com`, the Claude
  Code image is not built, the Claude login file is missing, or the project builds the sandbox from
  its own Dockerfile (below);
- for a task on the key, nothing is left of the dollar limit to give it (below).

The sign-in check comes after these, once the task has its place, so its refusals read `t1 was not
started: <why>.` (above).

### In the sandbox

With `--sandbox live` or `copy`, every Claude Code task runs in a container of its own, from a
second image built on top of the sandbox's:

- **The image** holds Claude Code 2.1.345, fixed in this release, its packages checked against their
  recorded hashes as it is built. It is built only when you ask, with `tachi sandbox build
  claude-code`: `Claude Code tasks in the sandbox need an image of their own, built here once on top
  of the sandbox's image. It downloads Claude Code 2.1.345 from npm. Build it now? [y/n]`; once
  built, the command says `The Claude Code image is up to date (tachikoma-claude-code:<tag>).`
  Until then a hand-off in the sandbox is refused: `the image its container needs is not built; the
  user can run tachi sandbox build claude-code`. If you never hand a task to Claude Code in the
  sandbox, it is never downloaded.
- **A project's own image is refused.** When the project builds the sandbox from its own
  `.tachikoma/sandbox.Dockerfile`, a hand-off in the sandbox is refused, and so is the build, since
  that file would decide what else is in the container your login or key goes into: `this project
  builds the sandbox from its own .tachikoma/sandbox.Dockerfile, and Claude Code's container is
  built only on Tachikoma's own sandbox image`.
- **A reader's container** sees the folder the lead works in, read-only, with the places hidden from
  the box (such as `.tachikoma`) read-only and empty, and has no command tool. **A writer's
  container** sees only its own copy, as a writing subagent's does, and can run commands there.
- **Your login:** for `claude-code`, your Claude login file, `.credentials.json` in your home
  folder's `.claude`, is mounted read-only; without it, the hand-off is refused: `the Claude login
  file, .credentials.json, was not found on this computer, so its container cannot be given it`.
  For `claude-code-api`, your key is passed to that one container's runs by name, never into its
  stored settings.
- **The network:** Claude Code must reach Anthropic. With the network off the hand-off is refused,
  `the sandbox's network is off, and Claude Code must reach Anthropic`; with the allowed sites, the
  list must hold `api.anthropic.com` (on its usual port, 443): `the sandbox's allowed sites do not
  include api.anthropic.com, which Claude Code must reach`. Tachikoma never opens the network to
  make a hand-off work.
- **A writer's container holds your login file or your key, can run commands, and with the network
  on could send either out.** The design accepts this, and the question says it before you answer.

### Claude Code and the spending limits

The figures in these lines are made up to show the form.

- **On your plan (`claude-code`),** the cost Claude Code reports is a list price you do not pay, so
  it is shown and never counted against a dollar limit. The task's row shows `plan`, then `plan ·
  list $0.42` once Claude Code reports a figure, and the answer's last line reads `[Claude Code
  (haiku) · 7s · on the Claude plan; list price $0.42, not a charge]`. While it runs and has
  reported the plan's allowance, the status line's tasks part reads `1 running · plan 5h 12% · 7d
  3%`.
- **On your key (`claude-code-api`),** its cost counts. Under a dollar limit it is given all that is
  left, through Claude Code's own cap, `--max-budget-usd`, and that sum is set aside while it runs:
  the status line's cost part reads `$0.10 + $0.40 set aside of $0.50`. Meanwhile Tachikoma's own
  requests and new subagents are refused, with `The rest of the cost limit is set aside for t1
  until it ends: $0.10 spent and $0.40 set aside, of $0.50. Stop it with /tasks stop, or raise the
  limit with /budget, to go on.`, though nothing already running is stopped, and tool calls,
  commands and hooks still start. A second task on the key is refused then: `nothing is left of the
  cost limit to give it: $0.10 is spent and $0.40 is set aside for t1`. When the task ends, its
  reported cost is counted and the rest goes back: `[Claude Code on the API key (haiku) · 12s · cost
  $0.03]`. If its cost never arrives (it was stopped, crashed, or its output was lost), the whole
  sum set aside counts as spent: `cost not reported; the $0.40 set aside for it counts as spent`.
  With no dollar limit, nothing caps its money, and a cost that never arrives counts as a charge
  that was not reported (`cost not reported`).
- **Any limit needs a time limit,** as time is the only limit Tachikoma can enforce on Claude Code's
  own work (see [What is refused](#what-is-refused)).
- **Claude Code's own turns are not model requests of Tachikoma's,** so a request limit does not
  count them. While a Claude Code task runs, the requests part says so: `12 of 50 requests
  (Tachikoma's own)`.
- **`/budget` while a task on the key runs** refuses a change that would break its rules, in red,
  naming the task; you can stop the task and make the change then:
  - a dollar limit below what is spent plus every sum set aside: with $4.00 spent and $6.00 set
    aside, `/budget cost 7` reads `The cost limit was not changed: t1 (Claude Code on the API key
    (haiku)) is running with $6.00 set aside, so the limit must be at least $10.00 ($4.00 spent plus
    $6.00 set aside). Stop it with /tasks stop t1 to go lower.`;
  - a dollar limit added while a task started with no cap runs: `The cost limit was not set: t1
    (Claude Code on the API key (haiku)) was started with no cost cap and is still running. Stop it
    with /tasks stop t1 first.`;
  - removing the time limit while another limit stays: `The time limit was not removed: t1 (Claude
    Code on the API key (haiku)) is running, and with another limit set, time is the only limit
    Tachikoma can enforce on it. Stop it with /tasks stop t1 first.` A task on your plan does not
    block this one;
  - a request limit added while a task with no time limit runs: `The request limit was not set: t1
    (Claude Code on the API key (haiku)) is running with no time limit, and time is the only limit
    Tachikoma can enforce on it. Set a time limit with /budget time first, or stop it with /tasks
    stop t1.`;
  - a dollar limit set again while a task with no time limit runs: `The cost limit was not set: t1
    (Claude Code on the API key (haiku)) is running with no time limit, and time is the only limit
    Tachikoma can enforce on it. Set a time limit with /budget time first, or stop it with /tasks
    stop t1.`

The rarer cases are under [Claude Code workers' limits](#claude-code-workers-limits).

## Saved sessions

Every session is saved as it goes, so it can be opened again later, in the same window or another.
Each message is written the moment it joins the conversation, to a private file in Tachikoma's data
folder (`%LOCALAPPDATA%\tachikoma` on Windows, `~/Library/Application Support/tachikoma` on macOS,
`~/.local/share/tachikoma` on Linux): `sessions/<hash>/<id>.jsonl`, where `<hash>` is named after
the project folder's real path, as the error log's file is. Its pictures are saved beside it, once
each, in `<id>/pictures/`, and each subagent's work in `<id>/subagents/`. Only you can read the
folder, and the file tools never touch it; as with the login, an approved shell command still can
(see [Known limits](#known-limits)). Nothing is saved in the project, so a transcript, which holds
everything the model read, cannot be committed by mistake.

On Windows, a folder Tachikoma keeps private that belongs to another account is refused: the data
folder itself, or one in it, such as a project's sessions folder, `errors` or `memory`. When
Tachikoma is about to make or check such a folder as private, it stops that operation before
changing the folder's permissions, and says so: `<folder> belongs to another account, so it cannot
be kept private; Tachikoma stopped before changing its permissions.` The message goes on with two
ways forward, then says to start Tachikoma again: make your own account its owner, in PowerShell
run as administrator while signed in as your own account, with `takeown /f '<folder>' /r /d Y`;
or rename the folder, which sets aside what it holds and lets Tachikoma make a new, empty one. The
`/d Y` also replaces the permissions of the folders inside with full control for you alone, which
is what Tachikoma sets on its folders anyway; that `/d Y` is needed is inferred, not tried. Only
this refusal comes before any change to the permissions: `Could not make <folder> private to you`
comes after Windows was asked to change them. An owner of the Administrators group counts as
yours. What the check leaves open is under [The private folders'
limits](#the-private-folders-limits).

- **Reopening one:**
  - `tachi -c` (`--continue`) reopens the newest session saved in this folder.
  - `tachi -r` (`--resume`) lists this folder's sessions under `Saved sessions in this folder,
    newest first:`, each row with the session's name or first prompt, how long ago it was last
    used, its lead and its file's size. Up and Down move, Enter opens, and Esc or Ctrl-C quits.
  - `tachi -r <id or name>` opens one directly. A name more than one session has opens the list of
    those, under `Saved sessions named <name>, newest first:`. A name matches exactly, letter case
    included.
  - `-n <name>` (`--name`) names the session at the launch, a new one or one reopened.
  - `--fork-session`, with `-c` or `-r`, opens a copy under a new id and leaves the saved one as it
    was. Without either, the launch stops: `--fork-session works only with -c or -r`.

  A session with no messages is not listed, and nor are `-p` runs (see
  [Headless runs](#headless-runs)), until one is opened in the window, which makes it a session
  like any other. With nothing to open, the launch stops with one line: `No saved session to
  continue in this folder.`, `No saved sessions in this folder.`, or `No session named or numbered
  <x> in this folder; tachi --resume lists them.` The list needs a terminal: without one,
  `tachi --resume needs a terminal to list sessions; give it a session's id or name.`, and for a
  name more than one session has, `<n> sessions are named <name>; give one's id instead (tachi
  --resume lists them in a terminal).`
- **What comes back:** the conversation, drawn on screen as it was, from its last shortening on if
  it was shortened, its pictures read back from their files; then a grey line, `Resumed: <name or
  first prompt>.` Auto mode's judge gets back every prompt and tool call of the whole session. The
  lead the session last used leads again, unless `--lead` is given (`TACHI_LEAD` and the settings
  file's `"lead"` do not replace it). The launch still needs a lead set, by one of those three, and
  that lead leads when the saved one is no longer set up, its key gone for example: `The session's
  lead, <spec>, is not set up (<reason>); <spec> leads instead.`
- **The system prompt is the one the session last sent,** as Claude Code reuses it, since
  Anthropic's newer models refuse a reply's thinking once the system prompt or the tools before it
  have changed. So an instruction file edited since counts from the next shortening or `/clear`.
  The launch still asks about instruction files outside the project, as for a new session, and its
  answers too count only from then; subagents get the files as this launch read them. When this
  launch's tools differ from the ones the session was saved under, its earlier replies go without
  their thinking: `The tools have changed since this session was saved, so its earlier replies are
  sent without their thinking.`
- **Unless the setup has changed:** the setup is the sandbox setting (off, live link or copy) and,
  in the sandbox, its network. A prompt saved with the sandbox on names bash and `/work`, and one
  saved with it off names this computer's shell and project folder. When this launch's setup
  differs, the model gets this launch's prompt instead, and keeps it from then on, and the earlier
  replies go without their thinking. The line says which change it was:
  - the sandbox went on or off: `The sandbox setting has changed since this session was saved, so
    the model is told this launch's shell and project folder, and its earlier replies are sent
    without their thinking.`
  - the sandbox's mode or network changed: `The sandbox's setup has changed since this session was
    saved, so the model is told this launch's setup, and its earlier replies are sent without their
    thinking.`
  - a session saved in the sandbox by an older Tachikoma, opened in the sandbox: `This session was
    saved before Tachikoma recorded the sandbox's mode and network, so the model is told this
    launch's setup, and its earlier replies are sent without their thinking.`

  The part after `folder` or `setup` is said only when a reply had thinking to leave out, and the
  line only at the launch that changed the setup. A project that has become a git repository, or
  stopped being one, keeps its saved prompt. A session moved between a `-p` run and the window gets
  this launch's prompt too, since a `-p` run's prompt has one more line; when its tools differ as
  well, the line about the tools is said.
- **The model is told what changed:** on the first message whose local date differs from the last
  one it was told, as in a session reopened the next day, `This note is from Tachikoma, not the
  user: today's date is now <date>.`; after a resume under another setup, one note naming what
  changed, for example `This note is from Tachikoma, not the user: this session was resumed under
  another setup, and the system prompt was replaced with one for this setup. The sandbox is now a
  copy of the project. The project is a git repository made for this sandbox copy; its one commit
  holds the project as copied. Shell commands can reach the web now; earlier they could not. Earlier
  replies about the setup were right under the system prompt they were made with.`
  With the network `sites` on either side, the web's sentence names the allowed sites, such as
  `Shell commands can reach only the sandbox's allowed sites now; earlier they could reach the whole
  web.` or `Shell commands cannot reach the web now; earlier they could reach only the sandbox's
  allowed sites.` A changed list alone is not another setup, so it gets no note.
  Neither shows in the conversation on screen; `/export` writes them under `Notes:`.
- **What does not come back:** the mode, the sandbox and the network, which come from this launch's
  flags and settings, so resuming never brings back `auto` or `never` unasked; in copy mode the box
  gets a fresh copy of the folder as it is now. Nor does the to-do list, or a subagent that had not
  finished: the model is told, once, `Subagent <id> (<description>) had not finished when the
  session ended; its answer was lost.` Nor does a background command still running when the
  session ended: `Command <id> (<command>) had not ended when the session ended; it is not running
  in this session.` Their ids are not handed out again. A loop carried on with `tachi loop resume`
  is the one exception: it [keeps its mode, sandbox and network](#carrying-on-a--p-loop).
- **A tool call a crash left without a result is never run again.** The model gets this result for
  it instead: `Outcome unknown: the session ended while this was running, or before its result was
  saved. It may have run in full or in part. Check what it would have changed before running it
  again.`
- **After a crash,** a half-written last line is skipped, and the file gets a line break before
  anything is added, so the next line starts on its own; nothing in the file is deleted. Skipped
  lines are counted: `<n> damaged lines of this session were skipped.` A session that cannot be
  read at all starts nothing: `<file> could not be read as a session (<reason>).`
- **Open in another window:** a session is marked open while a window has it, and the mark goes when
  that window ends, by a crash too. Opening it again opens a copy, under a new id, with everything
  saved so far: `Opened a copy: that session is open in another window.` The two windows' files
  are never mixed.
- **When saving fails,** a red line says so once, and the session goes on unsaved: `Saving this
  session stopped: <file> could not be written (<reason>). It cannot be resumed, and a conversation
  too long for the model will end with an error.` It is never shortened then, since what a
  shortening drops must be on disk, and `/branch` and `/rename` say `<command> needs this session
  saved, and saving it stopped.` A subagent's own file has a line of its own: `Saving subagent <id>
  stopped: <file> could not be written (<reason>). A resumed session will report its answer as
  lost, and its conversation will end with an error if it grows too long for the model.`
- **Kept for 30 days:** at each launch, every saved session, in any project, not written to for 30
  days is deleted with its folder, except one open in another window. `"cleanupPeriodDays"` in the
  [settings file](#settings) changes the number; it is Claude Code's setting of that name and
  default. A session that cannot be deleted gets a grey line, `An old session could not be deleted:
  <file> (<reason>).`, and the launch goes on.
- **Unfinished loops go after the same 30 days,** in any project, with their conversations, and with
  their copies when those hold nothing to review. No line says so. A copy with changes stays for
  `tachi review`, but its loop can then no longer be carried on. A loop that is running or open is
  never removed, and nothing in your project is touched.

In a session:

- **`/clear`** starts a new, empty session in this window, with the same lead and mode and the
  instruction files read again: `Started a new session; the last one is kept (tachi --resume lists
  it).`
- **`/resume`** shows the same list in the prompt's place, without this session (`↑↓ move · Enter
  open · Esc close`), and switches this window to the one picked, with that session's saved
  lead. A session open in another window opens as a copy. With nothing else saved: `No other saved
  sessions in this folder.`
- **`/branch [name]`** copies this session under a new id and carries on in the copy, named as
  given or after the first prompt: `Branched: this window is now <name>; the original is kept as
  <id>.` The copy holds the conversation already on screen, so it is not drawn again. Before any
  prompt: `Nothing to branch yet: this session has no prompt.`
- **`/rename <name>`** names this session, as the lists show it and `tachi -r <name>` opens it:
  `Session named <name>.`
- **`/clear`, `/resume` and `/branch` wait in the queue while a turn runs,** as `/lead` does, and
  are refused while a subagent or a background command runs, so no answer or ending can land in
  the wrong session: `<command> waits until no subagent or command is running: <ids> still
  running. /tasks stop stops them.` A dev server, for example, must be stopped before `/clear`.
  During a [loop](#while-a-loop-runs-in-the-window) that runs until a command passes they are
  refused.
- **A switch leaves the earlier lines on screen.** After `/clear` and `/resume`, the tool calls
  Ctrl+O shows, the to-do list, the context gauge and `/tasks`, with the side panel, start afresh:
  the earlier conversation's finished subagents and commands leave them. `/branch` keeps them
  all, as the copy is the same conversation. The sandbox carries on: in copy mode, the review at
  the end covers the changes of every session the window had.

### Exporting a conversation

`/export <file>` writes the conversation as text: a heading over each message, `You:` or
`Tachikoma (<lead>):`, the lead being the one that wrote that reply; each tool call as `● <name>
<input as JSON>`, with its result under it after `⎿`; each picture as its
`[Image #1]` marker; and the notes about background subagents and commands the model was given,
under `Subagents:`, and the notes of a changed date or setup, under `Notes:`. The file is UTF-8
with LF line endings throughout. After a shortening, it is the conversation from the summary on;
the earlier messages are in the transcript only.

- **Where:** a relative path is from the project folder. In copy mode that is your own folder, not
  the copy, as the file is written by Tachikoma on your machine. A path in double quotes, as
  Explorer's "Copy as path" gives it, is taken out of them.
- **Never over a file:** `<file> already exists; nothing was written.` Otherwise `Exported to
  <file>.`, or `<file> could not be written (<reason>).`
- **`/export` alone** copies the same text, as a selection is copied ([Full screen](#full-screen)):
  `Copied the conversation (<n> characters).`

## Rewinding

Esc Esc on an empty prompt, or `/rewind`, lists the prompts of the conversation as it now stands,
to go back to one, as Claude Code's rewind menu does. `/undo` and `/checkpoint` are other names for
it; only `/rewind` is in the `/` menu. Esc Esc with text in the prompt still clears it. In vim
mode, Esc Esc works from NORMAL, and `/rewind` in every mode. The keys file's `command:<name>`
cannot run `/rewind`.

- **The list,** in the prompt's place under `Prompts in this conversation, oldest first:`, shows
  each prompt's first line, oldest at the top, with the newest chosen. Under a prompt from which
  the lead's file tools changed files, a grey count says how many, such as `2 files changed`.
  Prompts folded into a summary, by `/compact`, a shortening or a Summarize choice, are listed;
  prompts an earlier rewind took away are not. Up and Down move, Enter picks, and Esc or Ctrl-C
  closes (`↑↓ move · Enter open · Esc close`). While it is open nothing typed or pasted reaches
  the prompt box, and a prompt already queued goes once it closes.
- **The six choices,** in Claude Code's words, take the list's place once a prompt is picked, and
  Esc or Ctrl-C goes back to the prompts (`↑↓ move · Enter run · Esc back`):
  1. `Restore code and conversation`: both go back to just before that prompt.
  2. `Restore conversation`: the conversation goes back; the files stay as they are now.
  3. `Restore code`: the files go back; the conversation stays.
  4. `Summarize from here`: that prompt and everything after it become one summary; the earlier
     part stays as it was.
  5. `Summarize up to here`: everything before that prompt becomes one summary; that prompt and
     what follows stay.
  6. `Never mind`: changes nothing and says nothing.

  The two code choices are offered only when the lead's file tools changed a file from that prompt
  on and its file copies can be used here (see [Restore code](#restore-code)); when the copies
  cannot be used, one line above the other choices says why.
- **Afterwards,** after choices 1, 2, 4 and 5, the conversation is drawn again as it now stands,
  with one grey line saying what was done, such as `Rewound the conversation and 3 files to before
  prompt 7.` or `Summarized prompt 7 and everything after it (Ctrl+O shows the summary).` In full
  screen it replaces what was shown; in classic screen it is printed below,
  after `The conversation as it now stands:`. The tool calls Ctrl+O shows, the to-do list and the
  context gauge start afresh, and auto mode's judge sees only the conversation as it now stands.
  After choices 1, 2 and 4 the picked prompt goes back into the prompt box, with its pictures, to
  edit and send again; after 3 and 5 the box stays empty.
- **Prompt numbers:** prompts are numbered in the order typed, and a number is never used twice,
  so after a rewind the next prompt gets a new number, and each prompt's file copies stay its own.
- **When it waits:** typed during a turn, `/rewind` waits in the queue and opens the list when the
  turn ends, as `/clear` and `/resume` do; Esc during a turn still only stops the turn, and that
  Esc does not count as the first of two. While a subagent or a background command runs it is
  refused: `/rewind waits until no subagent or command is running: <ids> still running. /tasks
  stop stops them.` Before any prompt: `Nothing to rewind yet: this session has no prompt.` Once
  saving has stopped: `/rewind needs this session saved, and saving it stopped.` During a
  [loop](#while-a-loop-runs-in-the-window) that runs until a command passes it is refused.
- **`-p` runs** have no rewinding, and take no file copies.

### Restore code

Just before `write_file` or `edit_file` first changes a file under a prompt, Tachikoma keeps a
copy of its exact bytes, or notes that it did not exist; after each of those writes it notes what
the file then holds, by a fingerprint of its contents. Restore code to before prompt N puts each
file the lead's file tools changed from prompt N on back as it was just before they first changed
it from prompt N on, the changes of turns an earlier Restore conversation took away included. A
file the lead made is deleted; a folder it made stays. Files a writing subagent's merge changed are
tracked the same way, under the prompt during which the merge was written. What a subagent edits in
its own copy is not.

- **Not tracked,** as in Claude Code: files that only a shell command, an MCP tool or a hook
  changed, and a shell command's change to a file made in a turn before the lead's first edit of
  it.
- **Where the copies are kept:** in the session's own folder, in `<id>/checkpoints/` beside its
  pictures, for the session's 100 most recent prompts (Claude Code's figure), counted whether or
  not a prompt changed a file. An older prompt can still be rewound in the conversation, but not in
  code: `Restore code is not offered for this prompt: file copies are kept for the 100 most recent
  prompts.` Its copies are deleted the next time a copy is taken. There is no size limit; copies
  stream from file to file, so no file is ever held whole in memory. The sweep after
  `cleanupPeriodDays` deletes them with the session.
- **Only where they were taken:** each prompt records where its copies are taken: your folder with
  no sandbox, the box's live link, or that launch's copy, as each copy-mode launch makes a fresh
  copy. Restore code to prompt N is offered only when every prompt from N on was typed where this
  window works, for example: `Restore code is not offered for this prompt: some of its file copies
  were taken in an earlier launch's copy (--sandbox copy), and this window works in this launch's
  copy (--sandbox copy).` Nor is it offered when copies were not taken for every prompt from N on,
  as for a `-p` run, a launch with the setting off, or a session saved before release 9: `Restore
  code is not offered for this prompt: file copies were not being taken for all of it.`
- **A file changed since the lead last wrote it,** by you, an editor, another program or the lead's
  own shell command, is named in one question first: `These files changed since the lead last
  wrote them: <names>. Restore anyway? [y/n]` No, or Esc, changes nothing. While it is up, keys
  other than y, n and Esc are dropped.
- **A safety copy:** before a file is replaced or deleted, its contents as they are now are kept in
  the session's folder, in `<id>/restores/<restore id>/`, numbered 1, 2 and so on, with each one's
  path in `files.jsonl` beside them, so a restore picked by mistake can be undone by hand. A file
  whose safety copy cannot be saved is not touched.
- **Checked again just before each write:** the file must still hold what the question saw, and
  its path must still lead where it did, with no link, junction or other folder swapped in. A
  link, a junction, something that is not a plain file, or a file with another name (a hard link)
  is never written through or replaced. The old contents go into a new file beside it,
  `<name>.tachikoma-restore.<pid>.<8 hex digits>.tmp`, which is then renamed into place in one
  step, so a failed write never leaves a file cut short. A restored file keeps the permission bits
  of the file it replaces; one put back where there is none gets the bits it had when copied.
- **What it says:** `Put 3 files back as they were before prompt 7.` and `The files as they were
  just now are kept in <folder>.` in grey; then, in red, each file not put back, `<file> was not
  put back: <reason>.`, such as `it is a link` or `it changed while the question was open`; each
  whose first copy failed, `<file> cannot be put back to before prompt 7: its copy could not be
  kept.` (a later prompt's copy is never used in its place); and `<file> may or may not have been
  put back: <error>.` when the sandbox lost its answer, which the next Restore code then asks about.
- **Esc or Ctrl-C** stops it between files: each file is put back whole or left whole, and those
  left are named: `Restore code was stopped before these files were put back: <names>.` Stopped
  while it waits for an earlier clean-up (below), or by Ctrl-C at its question: `Restore code was
  stopped; nothing was changed.`
- **In copy mode** only the box's copy changes, and a line says so first: `Only the sandbox's copy
  is changed. Changes already applied through the review stay in the folder; the review kept
  backups in .tachikoma\backups.` In live link with the box stopped: `Restore code changed nothing:
  the sandbox has stopped. Start Tachikoma again to restore code, or choose Restore conversation.`
- **Restore code and conversation** saves a line naming the files before any is touched, puts the
  files back, then rewinds the conversation, whatever happened to single files, a stop included. If
  that first line cannot be saved: `Nothing was restored: this session is no longer being saved.`
  If the files were put back and the conversation's line cannot be saved: `The files were put
  back, but the conversation could not be rewound; it is as it was.` After a crash between files,
  the next opening of the session says once, in grey: `A restore to before prompt 7 was
  interrupted. These files may be partly put back: <names>. Their copies from just before are in
  <folder>.` A branch or fork of it says it once too, naming the original's folder.
- **Leftovers:** each new file is recorded before it is renamed into place, so one that a crash or
  a stopped Docker leaves is removed at the next Restore code of that session in the same place.
  After an interrupted Restore code and conversation, which leaves the notice above, it is also
  removed when the session is next opened, by a launch, `-p`, `/resume` or
  `/branch`. Restore code waits for such a clean-up, and Esc stops the wait. A file named
  `<name>.tachikoma-restore.<pid>.<8 hex digits>.tmp` can also be deleted by hand.
- **When a copy cannot be kept** at an edit, as on a full disk, the edit still goes ahead, with
  `Rewinding cannot put <file> back to before this prompt: its copy could not be kept (<reason>).`
  When the list of copies cannot be written, `Rewinding cannot restore code to this prompt or any
  before it: the list of file copies could not be written (<reason>).`, and the same line shows
  above the choices of that prompt and of any before it, in place of the code choices. Where saving
  had stopped, it ends `the conversation could not be saved (<reason>).` instead, and for a damaged
  record `the record of its file copies is damaged.` Only if Tachikoma cannot record anywhere that
  a copy is missing is that one `write_file` or `edit_file` refused, the lead being told: `Not
  written: Tachikoma could not record that <file> has no copy for rewinding (<reason>), so a later
  Restore code could put back the wrong contents. To edit without file copies, set
  "fileCheckpointingEnabled": false in settings.json and start Tachikoma again.`
- **`"fileCheckpointingEnabled": false`** in the [settings file](#settings), Claude Code's setting
  of that name, turns the file copies off: none are taken, no counts show and the code choices
  never appear. It is on by default, and read at the launch only: an edit says
  `"fileCheckpointingEnabled" changes in settings.json take effect at the next launch`.

### The conversation and summaries

- **Restore conversation** adds one line to the saved session, which stays append-only: nothing is
  deleted, and a resume or `tachi -c` reads the conversation as rewound. A prompt taken away is
  never listed again; `/branch` before rewinding keeps one. For a prompt from before a `/compact`
  or a shortening, the conversation is rebuilt from the saved messages up to it, under the system
  prompt it had then, the summary dropped, and its earlier replies are then sent without their
  thinking. `Rewound the conversation to before prompt 7.`
- **The Summarize choices** use `/compact`'s summary on part of the conversation, with no focus
  words: usually one request to the lead, more when the part is too long for one, as at
  `/compact`, and costing as it does. The memory save before shortening runs, and PreCompact and
  PostCompact hooks fire with the trigger `manual`: a PreCompact hook's text joins the summary's
  instructions, and its block changes nothing. Before the summary is kept, it and what it keeps are
  checked together against the model's window: `The summary and what it keeps do not fit the
  model's window; nothing was changed.`, the request having been paid for. On a prompt inside an
  earlier summary the choice works from the saved messages, that summary dropped, and the line
  adds `/compact shortens the whole conversation.` After Summarize up to here, or a split through
  an earlier summary, the replies kept are sent without their thinking. Summarize up to here on the
  first prompt listed says `There is nothing before prompt <n> to summarize.` Any other failure
  shows `/compact`'s red line, `✗ The conversation could not be shortened (<reason>); it is
  unchanged.`, logged and counted as `/compact`'s is. Esc or Ctrl-C stops it, changing nothing,
  and a prompt typed meanwhile waits.
- **Long-term memory:** with MemPalace on, turns a rewind takes away that were not yet saved are
  never saved, and leave `/memory`'s count. Turns already saved, and one being saved at that
  moment, stay in long-term memory and can still be recalled; removing them is left to MemPalace's
  own tools.
- **If a saved rewind cannot be read back,** the window says `The rewind was saved, but the session
  could not be read back (<reason>). This conversation takes no more prompts; start Tachikoma again
  with -c to carry on.` Later prompts, rewinds, `/compact` and a `/lead` that needs a shortening
  get the same line, until `/clear`, `/resume` or `/branch` opens another conversation, which takes
  prompts.
- **`/branch` and `--fork-session`** copy the conversation as it stands, pictures included, but not
  the file copies or safety copies, so the copy cannot restore code to a prompt from before it:
  `Rewinding cannot restore code to this prompt or any before it: this session is a branch, and
  file copies are not copied into branches.` The same goes for the copy opened when another window
  has the session.

## Shortening long conversations

A conversation that will not fit the model's context window is shortened into a summary, instead of
ending with an error. The summary replaces the history the model is sent; the transcript keeps
every message, and nothing leaves the screen. A grey line says so, `Conversation shortened (Ctrl+O
shows the summary)`, and the status line's context gauge drops. Until the next turn, Ctrl+O opens
the summary, under `The summary the conversation was shortened to:`, in place of the last turn's
tool calls.

- **When:**
  - before each request whose size will not fit the lead's window, or passes the `/autocompact`
    size;
  - when the provider answers that a request is too long, or an Anthropic reply runs into the
    window; that half-written reply is thrown away. The request is then sent once more, shortened,
    and if it is still too long the turn ends, usually with `The request is too long for <model>:
    about <n> tokens, against a window of <w>.` A reply that runs into the window a second time
    ends with its own words, and where the window or the request's size is not known, the
    provider's own error shows.
  - on `/compact`;
  - before `/lead` switches to a model with a smaller window, the lead leading now writing the
    summary. If that fails, the lead stays: `<spec> was not made the lead: the conversation does
    not fit its window and could not be shortened (<reason>).`
- **How the size is known:** from the tokens the provider has reported in this session for each
  character sent, so no fixed number is used. After a resume, `/clear` or `/branch`, and after a
  switch to a lead not used since, there is no such figure yet: Anthropic then counts the request
  exactly with its own counting call, and other providers are not checked until their first reply.
  On Anthropic, an estimate that says a request will not fit is checked with an exact count before
  anything is shortened. The window is known only for some models (see
  [Known limits](#known-limits)).
- **What the lead is asked for,** in these words, sent after the part to summarise:

  > Summarise this conversation so work can carry on from the summary alone. First, under "Your
  > instructions", copy word for word every instruction, limit or preference the user gave, such as
  > "don't push". Then cover: what the user asked for; what has been done, with file paths;
  > decisions made and why; errors met and how they were fixed; what is still to do; and what was
  > being worked on at the end.

- **What the new history holds,** as one message: the summary; the prompt being worked on, word for
  word, with its pictures; during a turn, its latest round of tool calls and their results, as
  text; and up to 5 of the files read or edited in the session, the most recently used first, each
  with its content when it is 5,000 tokens or under, and named only when larger, when its size is
  not known yet, or when it cannot be read (Claude Code's figures). Files outside the project are
  left out. Pictures in the part summarised are not carried over; the transcript keeps them. A part
  too long to summarise at once is summarised in halves, and the halves' summaries combined.
- **What it costs:** each summary is a request to the lead, counted in the session's tokens and
  cost, but not in the context gauge. Esc or Ctrl-C stops it, and the conversation stays as it was.
- **A failed shortening changes nothing:** `The conversation could not be shortened (<reason>); it
  is unchanged.`
- **Auto mode's judge is untouched:** it keeps every prompt you typed and every tool call, whole.
- **`-p` runs** shorten the same way. **Subagents** do too, each from its own transcript, but only
  when a request will not fit their window: the `/autocompact` size is the lead's alone.
- **`/compact [words]`** shortens now, between turns; words after it say what the summary should
  focus on (`/compact the failing tests`). With nothing to shorten: `Nothing to shorten yet.`
  Stopped with Esc or Ctrl-C, it says in red `✗ The conversation could not be shortened (cancelled
  by the user); it is unchanged.`
- **`/autocompact <tokens>`,** such as `/autocompact 200k` (`k` for a thousand, `m` for a million),
  shortens once the conversation passes that many tokens, even with room left in the window:
  `Shortens once the conversation passes 200,000 tokens.` `/autocompact off` goes back to shortening
  only when a request would not fit: `Shortens only when a request would not fit.` Anything else
  gets `Usage: /autocompact <tokens>, such as 200k, or /autocompact off`. It changes this window
  only and saves nothing. `"autoCompactWindow"` in the settings file sets it for every session, as
  a whole number of tokens (`{"autoCompactWindow": 200000}`); it is off unless set. When a
  shortening for that size fails while the request still fits the window, the red line shows and
  the request is sent as it is; the size is tried again at the next prompt.

## Long-term memory

Tachikoma can remember your conversations and what it learned from its mistakes, using
[MemPalace](https://github.com/MemPalace/mempalace). Memory is on by default once it is set up.

**Setting it up.** The first time you start Tachikoma in its window, it asks whether to set memory
up: `[y] Yes  [n] Not now  [d] Don't ask again`. Not now asks again at the next launch; Don't ask
again waits for `/memory setup`. A yes downloads MemPalace 3.12.0, the packages it needs, a Python
of its own and a small language model, up to about 230 MB in all, depending on the computer, into
Tachikoma's own data folder, in the background while you work. Saving, the note and lessons start
as soon as it is done; the model's three tools join at the next launch. Setting it up needs
[uv](https://docs.astral.sh/uv/) on PATH; without uv, memory stays off and a line says so. Once
memory is set up, it runs without uv. The packages are checked against the hashes in the lock file
Tachikoma ships, and the model against a hash it ships too. uv, which fetches the packages and the
Python, goes through sfw when sfw is on PATH; the model's download does not. `-p` runs never ask:
until memory is set up they run without it.

**Two palaces.** By default Tachikoma keeps a palace of its own in a `memory` folder in its data
folder (see [Saved sessions](#saved-sessions)), and never reads or changes a MemPalace you already
have: not `~/.mempalace`, not your uv tools, Pythons or cache. If you would rather use your own
MemPalace, name its server program in the settings file:
`"memory": { "use": "<full path to mempalace-mcp>" }`. Tachikoma then builds nothing, runs your
program as it is, and files what it saves under a wing called `tachikoma`.

**What is saved.** After each turn, your message and the model's reply, word for word, filed under
the project. A very long turn, over 100,000 characters, is saved in parts. Not saved: tool calls
and their output; subagents' messages, the rounds of `/loop --every` among them; in a
[loop](#loops) that runs until a command passes, the replies after its first round; and
shortening's summaries. Turns are also sent before a conversation is shortened and when you exit.

**What the model gets.** On the first message sent while memory is on, after a launch, `/clear` or
a shortening, a note of up to 3 close matches from this project and the lessons; a resumed or
copied conversation gets none. Three tools: `memory_search`, `memory_save` and `record_lesson`;
none asks for approval, as they only read or add. Subagents get `memory_search` only. And lessons:
when a tool call fails and a later call in the same turn doing the same job works (the same file
for an edit, the same first word for a command, otherwise the same tool), Tachikoma asks the model
for a one-line lesson, keeps it for every project, and shows it again when a tool fails in a like
way. If the answer is `none`, nothing is kept. That question is one small request to your lead
model, or up to 3 when the provider's library tries a failed one again, counted in the session's
cost but not in the context gauge, and it is sent only while memory is on. You can add a lesson
yourself with `/lesson <text>`.

**Controls.** `"memory": false` in the settings file turns memory off; `--no-memory` turns it off
for one launch. `/memory` shows whether memory is on, which palace it uses, how much it holds and
any turns not yet saved; `/memory setup` asks the set-up question again. The status line shows
`memory: setting up` while memory sets up or starts, and `memory off` or `memory failing` only when
something went wrong with it in this run. It shows nothing when memory is on, and nothing when you
turned memory off, have not set it up, or have no uv. Work never stops for memory: if it fails,
the reason goes to the error log and `/memory`, and the session carries on without it.

**Privacy.** The palace holds what you typed and what the model answered, which can include
anything you pasted, and the notes and lessons the model or you saved. It stays on this computer,
in a folder only you can read. Several Tachikoma windows share it through one MemPalace server on
this computer, which stops when the last window exits. That server answers only requests that bring
a key Tachikoma keeps in that private folder, so other accounts on this computer cannot use it.

## Search by meaning

Tachikoma can find a project's files by what they do, not only by the words in them, with
[EmbeddingGemma 2](https://huggingface.co/google/embeddinggemma-2), a model that runs on your
computer. It keeps an index of the project's text files (not what the `.gitignore` files leave out,
nor data files such as `.json`, `.csv`, `.txt` or `.log`), and the lead model gets a read-only tool,
`SearchCode`, that answers a question in plain words with up to 10 best-matching files, best first,
one per line as `path:first-last  score`, where first-last is the file's best-matching part. Scores
only rank the files against each other. Only the lead model gets `SearchCode`, never a subagent,
and `SearchCode` never asks, in any permission mode. The index keeps itself current: it is
refreshed in the background at each session's start and, outside copy mode, after a turn that
may have changed files, so an answer can be a little behind the latest edits.

**Nothing is built without your yes.** The first time Tachikoma opens in its window in a project
with no index, it asks whether to build one, `[y/n]`. The answer is kept for that project, and a no
is not asked again. A later Tachikoma whose model, or way of splitting files, has changed asks
again before it rebuilds. If search is not set up yet, the same yes first downloads its Python
packages and the model into Tachikoma's data folder, checked against their hashes: about 1.8 GB on
Windows without an NVIDIA graphics card and on a Mac, about 3.7 GB on Windows with one, and about
4.6 GB on Linux with one (about 4.8 GB on ARM), plus Python itself if needed. Each adds up the
package sizes the lock file Tachikoma ships records, PyTorch's measured builds where the lock
records no size, and the model's listed size; Linux without an NVIDIA card has no figure, as the
lock records none. Set up, search takes more space than it downloads, as the packages are unpacked:
about 5.1 GB on Windows with an NVIDIA card, Python included (measured on 2026-12-08); the other
sets have not been measured. Once search is set up, the packages it downloaded are removed; a set-up
that fails keeps them, so trying again downloads nothing. Setting search up needs
[uv](https://docs.astral.sh/uv/) on PATH; without uv,
search stays off and a line says so. uv goes through sfw when sfw is on PATH; the model's download
does not. The build runs in the background while you work, and the status line's `index` part shows
how far it has got, such as `index 3,120/11,764, about 40 min left`; `--status` takes `index`.

**How long a build takes** was measured on Tachikoma's own repository, its git-tracked files, on
2026-12-05 and 06, with a measuring script and an older PyTorch (2.14.1). A whole build took about
7 minutes on an RTX 4070 graphics card (428.5 s), and is estimated at about 2 hours on 12 of a
processor's 24 threads, from one 5-minute sample. Tachikoma's own build lists the files another way
and has not been timed, and neither figure says how long your project will take.

**Where it lives.** The index is kept in Tachikoma's data folder (see
[Saved sessions](#saved-sessions)), in `index/<hash>/`, where `<hash>` is named after the project
folder's real path, as the error log's file is. It is never in the project, so a project cannot
bring an index with it, and moving a project folder means a fresh build.

**Controls.** `"search": false` in the settings file turns search off everywhere; it is on by
default, and a change takes effect at the next launch. `/index` builds the index, or refreshes it
if there is one, at any time while search is on, after a no too, and sets search up again if
setting it up failed. It says when the index is ready, and from then on the model can use
`SearchCode` in the same window. It then lists the indexes whose project folder no longer exists
and removes them after asking; an index whose folder cannot be checked, such as one on a drive
that is not plugged in, is kept.

**AMD graphics cards are not used yet:** a machine whose only graphics card is AMD's gets the
processor build, and Tachikoma says so when it sets search up.

**In `-p` runs.** A `-p` run never asks, never builds a first index and never rebuilds for a new
model. It uses an index that matches what is installed, refreshes it, and waits for that refresh
before it ends (Ctrl-C skips the wait); it does not wait for another window's build. A refresh that
would encode the whole project again, for a damaged index, for a move to the processor after the
graphics card ran out of memory, or because no part of the index can be reused, as after a switch
of branch that changed everything, stops there without writing anything: with a damaged index search
is off for that run, and otherwise the index is kept as it is. The next session in the window does
that work.

**With the sandbox.** Search runs outside the box and only reads the project's files. In copy mode
the index follows your own folder, not the box's copy: it is refreshed when a review applies
changes, at the window's exit or in `tachi review`, and after a turn in which one of your hooks ran
a command, as hooks run in your own folder; not when the model edits the copy.

## Skills

A skill is a set of instructions for one kind of task, in Claude Code's `SKILL.md` format. The
model loads one when that kind of task comes up, and you can run one with `/name`. Tachikoma ships
19: the 15 skills of [superpowers](https://github.com/obra/superpowers) 7.0.2 and four of its own.
It can also draft new ones from what a session taught it, and saves one only on your yes.

### Where skills come from

- **Three places,** each holding a folder for each skill, with its `SKILL.md` and any files beside
  it: the built-in skills, in Tachikoma's own folder; yours, in `~/.tachikoma/skills`; and the
  project's, in `.tachikoma/skills`. Claude Code's folders (`~/.claude/skills`, `.claude/skills`
  and `.claude/commands`) are not read.
- **Two skills with one name:** yours replaces a built-in one, as in Claude Code. A project's skill
  replaces nothing: when its name is taken, it is listed as `project:<name>`, so a repository you
  clone can add skills but never swap one you rely on. Two skills with one name in the same place
  keep the first, in folder order, and the other is skipped with a line.
- **A project's skills reach a clone only through git:** a project that ignores `.tachikoma/` in
  git must un-ignore `.tachikoma/skills/` for a clone to get them. Nothing checks git for you.
- **The file:** settings at the top, between two `---` lines (the frontmatter, in YAML), then the
  instructions. With no `name`, the folder's name is the skill's; with a `name`, the folder's name
  finds it too. With no `description`, the first line of the instructions with words is. A name that
  cannot be typed as a command (it has a space, `/` or `:`), or that has a control character, `<`
  or `>`, skips the skill. So does a folder with no `SKILL.md`, or one that cannot be read. Each
  skip is one line, naming the folder and why.
- **Frontmatter that is not valid YAML** loads the skill with no settings, as in Claude Code, and a
  line warns of it. If its text names `disable-model-invocation` or `disallowed-tools`, the skill is
  skipped instead, so it never runs without what those fields hold back. A skill is skipped too
  when either of those two fields has the wrong kind of value; the words `"true"` and `"false"`
  count as true and false. Any other field of the wrong kind is left out, with a line.
- **Links are not followed:** a skills folder, a skill's folder or a `SKILL.md` that is a link or a
  junction (a Windows link to another folder) is skipped, with a line. So is a skill whose
  `SKILL.md` has a second name (a hard link): keep your skills as real copies.
- **A skill named like a built-in command,** such as `clear`, gets a line at the launch: typing
  `/clear` in the window runs the command, and the model can still use the skill.
- These lines are grey, under the start-up box. More can come later, each said once, and again only
  if its cause went away and came back: after a draft is saved (below), and when Tachikoma reads the
  skills again, as it does after the model was refused a file of a replaced skill (below) and before
  each round of a `/loop` on a timer whose prompt is a skill.

### Using a skill

- **The model** sees each skill's name and description, with its `when_to_use` after it, in the
  description of its `skill` tool, sent with every request. It calls `skill` with the name and, in
  `args`, what the skill should be given, and gets the skill's text with its arguments filled in
  (below). Outside the sandbox the text starts with `Base directory for this skill: <folder>`, so
  the model can run the skill's scripts by their full paths; in the sandbox that folder cannot be
  reached, and the line is left out. Calling a skill asks nothing; its commands are asked about
  (below). Subagents have no `skill` tool.
- **A skill's own files:** `skill` with a `file`, such as `references/notes.md`, returns that file
  from the skill's folder without running the skill. Tachikoma reads it itself, so it needs no
  question about a file outside the project, and works in the sandbox too. Nothing outside the
  skill's folder can be read this way, nor anything reached through a link, nor a file with a second
  name (a hard link). A file over 30,000 bytes is cut, with `[Cut here: the file has <n> more
  bytes.]` at the end. When you replace a skill's folder while Tachikoma runs, the first read of a
  file in it is refused, the skills are read again, and the next read works. After replacing the
  whole skills folder, start Tachikoma again.
- **You** type `/name` and any arguments. Skills are in the `/` menu beside the built-in commands,
  each with its `argument-hint` and the first line of its description. Letter case is ignored. The
  model is given the line you typed, then the skill's text, as with an MCP server's prompt, so
  `/rewind` and long-term memory keep your line as you typed it. A typed skill that does not run
  says why in one line, grey when it was refused (your no, the judge, a hook) and red when it
  failed, and your words come back to the prompt box.
- **Other spellings:** superpowers' skills are listed by their own names, such as `brainstorming`,
  and `superpowers:brainstorming` finds the same skill, for the model and for you, as superpowers'
  skills name each other that way. A typed `/project:name` or `/superpowers:name` runs the skill,
  never an MCP server's prompt spelled the same way.
- **`disable-model-invocation: true`** keeps a skill off the model's list; you can still type it.
  **`user-invocable: false`** keeps it off the `/` menu, and it cannot be typed; the model can
  still use it.
- **How much of the list is sent:** Claude Code's limits. Each skill's description and
  `when_to_use` together are cut at 1,536 characters, and the whole list gets 1% of the lead
  model's context window, measured with Tachikoma's own estimate of the lead's tokens per character.
  When it does not fit, descriptions are left out, starting with the skills used least since the
  launch; every name stays. When the names alone are over, they are still all sent, with one line,
  once per launch: `The skills list is over its budget of 1% of the model's context window even
  with every description left out, so every name is still sent.` The first request after a launch,
  `/clear`, `/resume` or `/branch`, before there is an estimate, sends every description, each
  still cut.
- **`paths`:** a skill with `paths`, patterns from the project folder such as `src/**/*.ts`, is
  left off the model's list until the lead's `read_file`, `write_file` or `edit_file` works on a
  matching file. From then on it is listed until Tachikoma exits, through `/clear`, `/resume` and
  `/branch`. A shell command that reads the file does not count, nor does a subagent's read. You
  can type the skill at any time.

### What a skill can do

- **Arguments,** as in Claude Code: `$ARGUMENTS` is all of them, `$ARGUMENTS[0]` or `$0` the first,
  and `$name` the one at that name's place in the skill's `arguments` field. Quotes group words as
  in a shell (`"hello world"` is one argument); a quote with no partner after it is an ordinary
  character, and so is an apostrophe inside a word (`don't`). A missing `$2` stays as written, a
  missing named one is empty, and `\$1` gives `$1`. When nothing in the skill uses the arguments,
  they are added at the end as `ARGUMENTS: <arguments>`. `${CLAUDE_SKILL_DIR}`,
  `${CLAUDE_SESSION_ID}`, `${CLAUDE_PROJECT_DIR}` and `${CLAUDE_EFFORT}` are filled in too.
- **Commands:** a `` !`command` `` in the text, and a block that opens with a ` ```! ` line, are
  run before the skill reaches the model, and their output takes their place; a block is one
  command. Every command first goes through the normal shell ask, as a command the model runs
  would, in every mode: `ask` and `project` ask you `Allow run for /<name>: <command>?`, `auto`'s
  judge decides, and `never` refuses only a dangerous one. Then each command allowed goes to the
  PreSkillShellCommand hooks ([hooks](#what-a-hooks-answer-does)), and only then do they run, in
  order. A command found in an argument, or in another command's output, is never run.
  An example inside a code block (a ` ``` ` or `~~~` fence other than ` ```! `) or inside inline
  code is left as text and never run; a code block with no closing fence lasts to the end of the
  skill.
- **What stops a skill:** a no at the ask, a command that fails, or one that reaches the shell
  tool's 2-minute limit. The skill then does not run, and one line names the command:
  `Shell command permission check failed for pattern "<command>"`, `Shell command failed for
  pattern "<command>":` with its output under it, or `Shell command reached its 120s time limit
  and was stopped, for pattern "<command>"`, to which Windows, outside the sandbox, adds `. A
  program it started may still be running.` Exit code 1 from a lone search or comparison, such
  as `grep`, `find`, `test` or `git diff`, with no `|`, `;`, `&&` or the like in the line, is a
  result, not a failure, as in Claude Code.
- **The shell:** bash, or PowerShell for a skill that says `shell: powershell`, which works on
  Windows only. On Windows, bash is Git Bash, found as for hooks
  ([where hooks run](#where-hooks-run)); without it, a bash skill does not run, and nothing is
  asked. Elsewhere it is the `bash` on your PATH. A bash command's error output goes into its
  output as it is written. In the sandbox, commands run in the box, which has bash only, so a
  `shell: powershell` skill does not run there, and never falls back to your machine.
- **Two differences from Claude Code:** in its auto mode a skill's commands are not run as the
  skill loads, and a command still running at the limit is moved to the background. Tachikoma asks
  about them or has them judged as any command, and stops one at the limit, so a skill never runs
  on the output of a command still running.
- **`disallowed-tools`** takes tools away until the turn ends. They are left out of the tools sent
  with each request, MCP tools found later included, and a call to one is refused with `Tool <name>
  is not available for the rest of this turn.` Calls the model made in the same reply as the skill
  call are not touched. A name can be Tachikoma's (`shell`), Claude Code's (`Bash`, by the
  [hooks' table](#tools-under-claude-codes-names)) or an MCP tool's full name, and one ending in
  `*` takes every tool whose name starts with the rest. A pattern such as `Bash(rm *)` takes the
  whole tool, which is stricter than the skill meant and never looser, and a grey line says so:
  `/<name> takes the whole shell tool away for "Bash(rm *)": Tachikoma cannot take away part of a
  tool.` A name Tachikoma does not know takes nothing, and a grey line says that too.
- **`model` and `effort`** apply when you type the skill, for that turn only; then the lead carries
  on as it was. When the model calls a skill, its turn keeps its model, as in Claude Code. `model`
  is `<provider:model>`, a full Claude model name, `inherit`, or one of Claude Code's short names as
  its model page gave them for Anthropic's API on 2026-12-02: `opus` Opus 5.5, `sonnet` Sonnet 5.5,
  `haiku` Haiku 5.5 and `fable` Fable 5.2, in lower case. A model of another provider than the
  lead's is sent the conversation, so you are asked first: ``This skill runs on `<provider:model>`,
  which will be sent this conversation. Go ahead? [y/n]``. Esc is a no; Ctrl-C stops the turn and
  gives your words back. Another model of the lead's own provider is not asked about. A provider
  that is not set up, an unknown name, your no or a hook's stop keeps the turn on the lead, with a
  grey line such as `/<name> stays on the lead: you said no to <provider:model>.` `effort` counts
  only on an Anthropic model. A skill with no `effort` of its own takes the effort in force, and a
  change made during its turn reaches it. A refused request can still be rescued by your
  `--fallback` model, as any turn's, with no further question.
- **PreModelSwitch hooks** run before a skill's model takes the turn, with `source` `skill`, a value
  of Tachikoma's own that Claude Code's hooks page does not name, and `requested_model` the skill's
  `model` as written. They can stop the switch, or ask, as for `/lead`. PostModelSwitch does not
  run, as the lead itself does not change.
- **`context: fork`** gives the skill's filled-in text to a subagent, as its whole task, shown as
  `skill <name>` in `/tasks`. The subagent writes, in its own copy merged back, unless the skill says
  `agent: Explore` or `agent: Plan`, which keep it reading; `agent: general-purpose` writes, as it
  does by default; any other `agent` name is not read, and
  the skill runs as a reader. Commands the skill embeds run before the copy is made, in the lead's
  folder, asked or judged as the lead's own commands are. A grey line at launch names a skill whose
  `agent` is not read: `The skill in <folder>: agent <name> is not read; runs as a reader.` The
  subagent does not see the conversation, and its answer comes back when it is done: in the
  background, unless the skill says `background: false`, and always waited for with `-p`. A fork
  you type in the background says `/<name> started t1 in the background.`, and the lead is told it
  started, as after `delegate`. Its commands run before the subagent starts, through the ask and the
  hooks as above, and its `disallowed-tools` are taken from the subagent for its whole run, not from
  the lead: `disallowed-tools: Bash` gives a writing skill no shell.
- **A fork skill's `model` and `effort`** are its subagent's, however the skill was started, in
  place of the subagents' model (`--worker`). The question before another provider says what is
  sent: ``This skill runs on `<provider:model>`, which will be sent the skill's filled-in text and
  its commands' output, not the conversation. Go ahead? [y/n]``. On a no, a hook's stop, or with
  `-p`, where nobody is asked, the subagents' model runs it. PreModelSwitch is sent
  `context_tokens` null and `prompt_cache_warm` false for it, as no conversation goes to the
  subagent.
- **Read but not acted on:** `allowed-tools` and `hooks`, which would grant trust: a skill's
  `allowed-tools` never skips Tachikoma's ask, where Claude Code's can approve a command ahead of
  time. And `license`, `compatibility` and
  `metadata`, which Claude Code does not act on either. Any other field is passed over.

### Built-in skills

- **superpowers 7.0.2,** Jesse Vincent's skills for brainstorming, planning, test-driven
  development, debugging and review, copied in unchanged under the MIT licence (copyright Jesse
  Vincent; the licence is in [skills/superpowers/LICENSE](skills/superpowers/LICENSE)). Its guide
  for other harnesses asks that the skills not be changed, so Tachikoma adds only one file beside
  the other harnesses' own, `using-superpowers/references/tachikoma-tools.md`, which says which of
  Tachikoma's tools does each thing the skills ask for, and that it has none to fetch a page or
  search the web.
- **At session start** the model is given superpowers' `using-superpowers` skill, in superpowers'
  own wrapper, with that tool map after it: at the launch, after `/clear` and after a shortening,
  the moments superpowers' own hook covers, ahead of any SessionStart hook's text. On Windows with
  the sandbox off, one more line gives Git Bash's path and how to run a skill's script with it from
  PowerShell, the shell tool's shell there. A `using-superpowers` of your own is given in place of
  the built-in one, with the same map. Subagents never get it. If with it a shortened conversation
  would not fit the model's window, it is left out: `The using-superpowers skill's text was left
  out: with it, the shortened conversation would not fit the model's window.`
- **A `using-superpowers` of your own marked `disable-model-invocation: true`** is not given at
  session start, after `/clear` or after a shortening; you can still type `/using-superpowers`.
- **`"superpowers": false`** in the [settings file](#settings) turns this off from the next launch;
  the skills stay listed.
- **Tachikoma's own four:** `memory-and-lessons`, when to search memory, when to record a lesson,
  and how to use the lessons that come with an error; `reviewing-sandbox-work`, checking the work
  in the sandbox's copy before it is kept; `engineering-rules`, no assumptions without data, the
  simplest change that does the job, and only the changes the task needs; and `delegating`, handing
  reading and writing to subagents and switching the lead with `/lead`.

### Skills from experience

- **The offer:** at the end of a turn in which a tool call failed and a later call doing the same
  job worked, or a stored lesson came with an error, Tachikoma sends the lead one more request,
  apart from the conversation, asking whether that is worth a skill. If the lead answers `none`, you
  see nothing; otherwise, once the turn is over, `This could be a skill: <the lead's reason>. Draft
  it? [y/n]`. There is no count and no cap: the lead judges each such turn, and makes at most one
  offer for it. The first kind of turn needs no long-term memory; the second needs it, as lessons
  do. The request is counted in the session's tokens and cost, as the lesson question is, but not
  in the context gauge.
- **An offer that comes late** waits for the turn under way and shows when it ends. `/clear`,
  `/resume`, `/branch`, a rewind of the conversation and the rewind list's Summarize choices drop
  it, as its conversation is gone; `/compact`, an automatic shortening and `Restore code` keep it.
- **`/new-skill [what it should cover]`** asks for a draft at once, from the conversation so far
  and your words. With neither, it says `Nothing to draft a skill from yet: type /new-skill <what it
  should cover>, or use it after some work in this conversation.` It is sent as a summary request
  is, with the conversation, so it is counted in the tokens and cost but not in the context gauge,
  and a conversation too long for the window gets `This conversation is too long to draft a skill
  from. Shorten it first (/compact).` It is a command, so UserPromptSubmit and UserPromptExpansion
  hooks do not run for it.
- **The draft** is a `SKILL.md` with a `name`, a `description` of when it applies, and the steps.
  After an offer, its request holds the failed call, its error, the call that worked and the
  lessons that came with the error; after `/new-skill`, the conversation and your words. With
  memory on, the closest stored lesson that matches the lead's reason, or your words, goes with it
  too. The draft is shown whole, then `What to do with this draft:` with four
  choices: `Save to your skills folder, ~/.tachikoma/skills`, `Save to this project's skills
  folder, .tachikoma/skills`, `Edit it in the editor first` (in [the external
  editor](#the-external-editor), then back to the choices) and `Drop it`. A draft that cannot be
  saved says why in red, such as a name that breaks the rules, and only Edit and Drop are offered.
- **Names a draft can be saved under:** 1 to 64 lowercase letters a to z, digits and hyphens, with
  no hyphen at the start or end and no two in a row.
- **A name already taken** in the folder you chose asks `There is already a skill at <file>:`,
  with `Replace it` and `Give this one another name`. Replacing writes the `SKILL.md` only, and the
  files beside it stay. Saving to the project under a name that a built-in skill or yours has
  says, in grey, that it would be listed as `project:<name>`.
- **Where a save can write:** only inside the skills folder you chose. A save that would pass
  through a link or a junction is refused, with a line. The place is checked again as the file is
  written: if anything there changed while you were asked, nothing is written, `Nothing was saved:
  <file> changed while you were asked.` says so, and the choices come back. The save is
  Tachikoma's own, not the model's `write_file`, so it asks nothing more.
- **Once saved,** `Saved <file>; type /<name> to run it.`, and the skill is listed at once, for the
  model and for the `/` menu; any line the skills folders now give that was not said before, such
  as for a name a built-in command has, follows it.
- **Nothing is saved without your pick,** in every mode, `never` included, and auto mode's judge
  has no say. Esc at the choices drops the draft; at a later question it goes back to the choices.
  A saved skill grants nothing, as no skill does.

### Skills in `-p` runs

- **`-p "/name args"`** runs a skill you could type in the window, as the window does: the model
  gets the line, then the skill's text. Only the first word is read; any other text is sent as
  before. Nobody can be asked, so a command the mode would ask about is declined, with the usual
  `declined, nobody to ask in -p mode` line; a skill naming a model of another provider stays on
  the lead, with a line; and a fork skill is waited for. A typed skill that does not run prints
  its one line on stderr, and the run exits with code 1.
- **`/new-skill`** is refused, with exit code 1: `/new-skill does not run with -p: there is no one
  to ask before a skill is saved.` No offers are made.
- **The lines:** the skills skipped or warned of at load go to stderr, grey, with the launch's
  other lines; so do those found when the skills are read again during the run. A skill's grey
  lines, and the list's over-budget line, go to stderr as `note: <line>`; with `--json`, each is a
  `note` line.

### Not yet, for skills

- **Planned for release 14,** with `tachi setup`: copying skills from Claude Code's folders, after
  checking each one's licence.
- **Not planned:** a count or a cap on offers; the lead's judgement alone decides.

## How the screen looks

The look is the same in full screen and classic.

- **At launch,** a rounded box headed with Tachikoma's version draws the Tachikoma beside what
  loaded: `lead`, `folder` with its git branch, `mode` with the sandbox, `read` (the instruction
  files read), `mcp` (the MCP servers starting) and `hooks` (how many are in force). A row with
  nothing to show is left out, a value too long for the box is cut with `…`, and a long list of
  files ends `and N more`. Under it: `? for shortcuts · / for commands`. The Tachikoma is drawn in
  coloured blocks where the terminal shows full colour and the window is wide enough, in plain
  characters where it is not or with `NO_COLOR`, and not at all where even those and the list do
  not fit side by side. After `-c` or `-r` the
  box comes above the conversation brought back; `/clear` and `/resume` do not draw it again, and
  `-p` runs have none. The hint row under the prompt stays blank until you first type, since the
  box's line says the same; after `-c` or `-r` it shows `? for shortcuts` from the start.
- **Blocks:** your message, a reply, a tool call with its result, a notice, an error and a
  command's output each have an empty line before them.
- **Your messages** sit on a grey band across the screen, `› ` before the text, with a band row
  above and below. Without full colour the band is not drawn, and the rows are plain.
- **Replies and tool calls** start with a blue `● `, a reply's later rows lined up under its first
  word. A call's result is under it after `⎿`: `ok` in grey, a failure in red.
- **Notices,** such as an MCP server's lines or `Conversation shortened`, and the rows that sum up
  quiet calls, such as `Read 2 files`, start with a grey `● `; the session's errors start with a
  red `✗`, and other problems, such as an unknown command, are a red line.
- **An edit's preview** shows its added lines in green and its removed lines in red, each on a
  faint tint of its colour with full colour.
- **The permission question** is in a rounded grey box, with its red lines and its keys inside.
- **The prompt** has a grey line across the screen above it and one below; the hint row and the
  status line go under the lower one. On a terminal too short for everything, the two lines go
  first.
- **Light or dark:** `"theme"` in the [settings file](#settings) is `"auto"` (the default),
  `"dark"` or `"light"`. It picks the shades of the band, the tints and the other colours for a
  dark or a light background, with full colour only; with fewer colours, the terminal's own palette
  draws them. `"auto"` reads `COLORFGBG`, which some terminals set to their text and background
  colour numbers: a background of 7 or 15 is light, any other dark. Where it is not set, as in
  Windows Terminal, `"auto"` is dark, so a light terminal needs `"theme": "light"`. Nothing is sent
  to the terminal to ask. A change applies at the next launch. The Tachikoma has its own darker
  shades in the light look.
- **How many colours:** full colour where the terminal has it, by the check Ink itself uses
  (Windows 10 build 14931 or later, or `COLORTERM=truecolor`, among other signs); with 256 or 16
  colours, the terminal's own green, red, yellow, grey, blue and magenta, with no band, no tints
  and the plain Tachikoma.
- **`NO_COLOR`,** set to anything but empty, turns colour off: no band, the plain Tachikoma, and
  the context bar's fill shown by `█` and `░` alone. Bold and dim text stay.
- **Links:** in a terminal that supports them, every web address on screen is drawn in blue and
  opens with the terminal's link click (Ctrl+click in Windows Terminal). That covers addresses
  starting `http://`, `https://` or `www.` (opened as `https://www.…`), in replies, your messages,
  tool output, notices, the detail view and the permission question, in full screen and classic.
  A markdown link opens from its text and from its address in brackets, both to the address in
  brackets, even when the text is itself another address. In a reply a bare address is underlined
  too, as markdown makes it a link; elsewhere it is blue only. A copy gives the text alone.
  `file:`, `mailto:` and other addresses are never links. Links are on in Windows Terminal,
  iTerm2, Ghostty, kitty, Alacritty, Hyper, Warp, JetBrains' terminal and tmux 3.4 or later, the
  list Claude Code uses; on Linux and macOS also in VS Code's terminal 1.72 or later, WezTerm and
  terminals built on VTE 0.50 or later, such as GNOME Terminal. The old Windows console window,
  and output that is not a terminal, get none. `FORCE_HYPERLINK` set before launch overrides
  that: `0`, `false`, `no` or `off` (any letter case) turns links off, any other value turns them
  on, and empty is as unset. With `NO_COLOR`, links still work, without the blue. So they do with
  `TERM=dumb` in the terminals on Claude Code's list; in VS Code's terminal, WezTerm and VTE
  terminals, `TERM=dumb` turns them off, as in Claude Code.
  With links off, addresses look as they always have.
- **Resizing:** in full screen the conversation wraps again at the new width. The start-up box is
  drawn once, for the width at launch: on a narrower screen each of its rows is cut with `…` rather
  than wrapped, as tool rows are, and copying a cut row gives the whole row; wider again, it shows
  whole. In classic, what is printed belongs to the terminal's scrollback, and a resize is the
  terminal's own.

### Replies as markdown

A reply's text is drawn as markdown, and so is a subagent's answer in `/tasks t3`. Your messages,
tool output and notices are never read as markdown: they show as written.

- **What is drawn:**
  - headings in bold blue, without their `#` marks;
  - bold, italic and struck-through (`~~text~~`) text, without the marks;
  - inline code in blue, without its backticks;
  - bulleted lists two columns in, `•` before each item and `◦` in a list inside one;
  - numbered lists with their numbers;
  - quotes after a grey `│ `;
  - links with their text underlined and, when it differs from the text, the address after it in
    grey brackets. Where the terminal supports links (see
    [How the screen looks](#how-the-screen-looks)), the text and the address are blue and open
    with a click, and the brackets stay grey;
  - code blocks on the grey band, in one colour with no highlighting, without their fences or
    language;
  - rules as a grey line across.

  A run of blank lines is one empty line. Link definitions (`[1]: https://…`) draw nothing; raw
  HTML, pictures and task boxes (`[ ]`) show as written. Without full colour a code block has no
  band, as your messages have none, so it is drawn between its fence lines as written (`` ``` ``
  or `~~~` and its language; `` ``` `` for an indented block). With `NO_COLOR`, inline code keeps
  its backticks, and the bold, italic, underlined and struck text keep their style.
- **Tables** are drawn in a rounded grey box, with a line under the header row and each column
  aligned as the markdown says, when they fit the width at the moment the reply is drawn. A wider
  one is left as its raw text. A later resize, or `/screen` from classic, which is a column
  narrower, cuts a drawn table's rows, and a rule's, with `…` rather than wrapping them, as the
  start-up box's are; the rest of the reply wraps again.
- **Copying gives what is drawn:** `**hello**` copies as `hello`, and a table with its borders.
  The reply's `● ` and the two spaces before its later lines are copied too.
- **`/export` writes the raw markdown,** as the model wrote it, and `/export` alone copies the
  same.

## Full screen

Tachikoma starts on the terminal's alternate screen (a separate screen the terminal keeps, which
`vim` and Claude Code's full-screen mode also use) and draws the conversation there itself, above
the prompt and the status line. When you quit, the terminal shows what it showed before you
started.

- **Scrolling:** the mouse wheel scrolls the conversation wherever the pointer is, 3 lines a notch.
  `--scroll-speed <n>` (or `TACHI_SCROLL_SPEED`) sets any number above 0 and up to 20, fractions
  included: 0.5 scrolls a line every second notch. PgUp and PgDn scroll half a screen, Ctrl+Home
  goes to the top, Ctrl+End to the latest line, and Shift+Up and Shift+Down move one line. Up and
  Down stay with the prompt. The keys also work during a turn, while a question waits and during
  Ctrl+R's search.
- **Following:** at the bottom, the view follows new output. Scrolled up, it stays where you put it,
  and a grey row at its foot counts the lines that came in below (`↓ 12 new lines · Ctrl+End`).
  Ctrl+End or scrolling back to the bottom follows again, and so does sending a prompt.
- **The prompt** takes at most half the screen's rows, so the conversation stays in view; a longer
  prompt scrolls inside its own box, following the cursor.
- **The scroll bar** takes the right-hand column once the conversation is longer than the screen.
  Click its track to jump there, or drag the thumb.
- **Selecting and copying:** drag with the left button to select, shown in reverse colours; dragging
  past the top or bottom scrolls. A double-click selects a word, where a file path (a Windows one
  too) or a web link counts as one word; a triple-click selects the line. Letting go copies the
  text exactly as selected, a line wrapped on screen as one line, and the hint line, just above the
  status line (where `? for shortcuts` shows), says `Copied 312 characters` when it is showing.
  The selection stays until the next click. A copy goes to the terminal (as OSC 52) and also to the
  system's own tool: `Set-Clipboard` on Windows, `pbcopy` on macOS, `wl-copy` or `xclip` on Linux.
  With no tool to run (Linux with no display, as over SSH), the terminal alone copies, and the hint
  line says so.
- **Shift+drag** uses the terminal's own selection instead, where the terminal offers it, as
  Windows Terminal does.
- **Clicks:** a click in the prompt puts the cursor there. A click on a `/` menu entry runs it, on
  an `@` entry fills it in, and on a model in `/model` picks it.
- **The detail view:** Ctrl+O (the last turn's tool calls in full) and `/tasks t3` (a subagent's
  or a command's full record) open in the conversation's place. The prompt is hidden meanwhile;
  the status line stays, and a dim row names the keys. j and k or Up and Down move a line, g and G
  or Home and End go to the top and bottom, and the wheel, the scroll bar, the scroll keys and
  selecting work as in the conversation. q, Esc or Ctrl+O close the view. Ctrl-C stops a turn
  that is running and leaves the view open; with nothing running it closes the view. A permission
  question closes the view, so y and n go to the question. Each call's input shows as `name: value`
  lines, a text with line breaks on lines of its own under its name, and a shell command's empty
  `--- stderr ---` or `--- stdout ---` part is left out.
- **Searching the detail view:** `/` searches as you type, ignoring case. Esc while typing drops the
  search, and Enter keeps it, or drops it when nothing matches; once it is kept, n and N go to the
  next and previous match. With a search kept, q, Esc and Ctrl+O still close the view.
- **`[`** in the detail view prints it into the terminal's normal scrollback, for the terminal's own
  search, selecting and scrolling. A running turn, and any subagents, go on meanwhile, out of
  sight. q, Esc or Ctrl-C bring the view back, and so does a permission question. A paste does
  nothing while the view is printed out.
- **`/screen`** switches between full screen and classic during a session, but not to full screen
  when the output is not a terminal or under CI. Going to classic prints the whole conversation
  into the terminal's scrollback, so anything already printed there in classic mode earlier in the
  session shows twice; going to full screen shows everything so far.
- **Classic mode** is the screen from before release 5: finished lines go into the terminal's own
  scrollback, as in most command-line programs. Start with `--classic`, or set `TACHI_CLASSIC` to
  anything but empty or `0`. It is also used when the output is not a terminal, and under CI. In
  classic, Ctrl+O and `/tasks t3` print below as before; Shift+Up and Shift+Down act as Up and
  Down, Ctrl+Home and Ctrl+End as Home and End, and PgUp and PgDn do nothing. `-p` runs have no
  screen at all.

## Settings

`~/.tachikoma/settings.json` (on Windows `%USERPROFILE%\.tachikoma\settings.json`) holds the
options you would otherwise type each time, so a plain `tachi` starts the way you want. It is the
only settings file Tachikoma reads: a project has none of its own, so a repository you clone cannot
change how Tachikoma behaves. `/settings` opens it in your editor, making it first if it is missing.

```json
{
  "lead": "anthropic:claude-opus-5-5",
  "mode": "ask",
  "status": ["lead", "context", "cost"],
  "editorMode": "vim",
  "vimInsertModeRemaps": { "jj": "<Esc>" },
  "editor": "code --wait"
}
```

Every entry is optional; one left out keeps its default.

| Entry | What it sets | Default | An edit while Tachikoma runs applies |
|---|---|---|---|
| `lead` | the lead model, as `--lead` | none | as `/lead`: at once when idle, otherwise when the turn ends. Taken out, the session keeps its lead |
| `mode` | `"ask"`, `"project"`, `"auto"` or `"never"`, as `--mode`; `"never"` only with `"sandbox": "copy"` | `"ask"`; for a `-p` [loop](#loops) in copy mode, `"never"` | at the next launch only (below); Shift+Tab still switches the mode |
| `sandbox` | `"off"`, `"live"` or `"copy"`, as `--sandbox`: see [The sandbox](#the-sandbox) | `"off"`; for a `-p` [loop](#loops), `"copy"` | at the next launch only (below) |
| `network` | `"off"`, `"on"` or `"sites"`, as `--network` | `"off"` | at the next launch only (below) |
| `allowedSites` | the sites the box can reach with `"network": "sites"`, as a list: `["github.com", "example.com:8443"]`; see [The network](#the-network) | none | at the next launch only (below) |
| `judge` | auto mode's judge, as `--judge` | the lead's model | at the next launch only (below) |
| `sandboxLimits` | the box's memory, CPUs and processes: see [The box's limits](#the-boxs-limits) | scaled to Docker's size | at the next launch |
| `dangerousCommands` | your own rules for [the dangerous-command check](#the-dangerous-command-check) | none | a rule added, or a kind switched back on, at once; a kind switched off, or a rule removed, at the next launch, with a red warning |
| `effort` | as `--effort` | the model's own | from the next request, the fallback's and the subagents' too |
| `fallback` | as `--fallback` | off | from the next refusal; a rescue under way finishes on the old one |
| `worker` | as `--worker` | the lead's model | for subagents started after it; running ones keep theirs |
| `workers` | the Claude Code workers the lead may hand tasks to, as `--workers`, as a list: `["claude-code", "claude-code:opus"]`; see [Claude Code as a worker](#claude-code-as-a-worker) | none | at the next launch only, with `"workers" changes in settings.json take effect at the next launch` |
| `maxTasks` | as `--max-tasks`, a number | 8 | for subagents started after it; lowering it stops none |
| `timeLimitCounts` | `"working"` or `"wall"`: how `--max-time` counts | `working`; for a [loop](#loops) on a timer with `-p`, `wall` | at the next launch |
| `status` | the status line's parts, as `--status`, as a list: `["lead", "context"]` | all of them | at once |
| `screen` | `"full"` or `"classic"`, as `--classic` | `"full"` | as `/screen`, waiting where `/screen` waits |
| `scrollSpeed` | lines a wheel notch scrolls, as `--scroll-speed` | 3 | from the next notch |
| `theme` | `"auto"`, `"dark"` or `"light"`: the colours' shades for a dark or a light background, see [How the screen looks](#how-the-screen-looks) | `"auto"` | at the next launch only, with the same kind of line as `"mode"` (below) |
| `editorMode` | `"vim"` or `"normal"`: see [Vim mode](#vim-mode) | `"normal"` | at once, as `/vim` |
| `vimInsertModeRemaps` | two characters that leave vim's INSERT mode, mapped to `"<Esc>"` | none | from the next key |
| `editor` | the command for [the external editor](#the-external-editor) | Notepad on Windows, `vi` elsewhere | from the next Ctrl+G, `/settings` or `/keybindings` |
| `cleanupPeriodDays` | the days a saved session, or a loop that did not finish, is kept unchanged before a launch deletes it, a whole number from 1: see [Saved sessions](#saved-sessions) | 30 | at the next launch |
| `fileCheckpointingEnabled` | `false` turns off the file copies Restore code puts back: none are taken, and the code choices never appear; see [Rewinding](#rewinding) | `true` | at the next launch only, with `"fileCheckpointingEnabled" changes in settings.json take effect at the next launch` |
| `autoCompactWindow` | the `/autocompact` size, a whole number of tokens from 1: see [Shortening long conversations](#shortening-long-conversations) | off | at once, as `/autocompact`, with `autoCompactWindow is now 200,000 (from settings.json)`; taken out, off |
| `hooks` | your own commands, run at moments of a session: see [Hooks](#hooks) | none | from the next event, with `Hooks changed: <n> hooks at <m> events.` |
| `disableAllHooks` | `true` turns every hook off; they are still read, so `/hooks` can say so | `false` | as `hooks` |
| `mcpServers` | your MCP servers: see [MCP servers](#mcp-servers) | none | at once, only the servers whose entries changed restarting, with `MCP servers changed: <name> restarted.` |
| `memory` | long-term memory: `false` turns it off; `{"use": "<full path to mempalace-mcp>"}` uses your own MemPalace: see [Long-term memory](#long-term-memory) | on, with Tachikoma's own palace | at the next launch only, with the same kind of line as `"mode"` (below) |
| `superpowers` | `false` stops giving the model superpowers' `using-superpowers` skill at session start; the skills stay listed: see [Built-in skills](#built-in-skills) | `true` | at the next launch only, with `"superpowers" changes in settings.json take effect at the next launch` |
| `llamaServer` | the llama.cpp server `llamacpp` uses: `{"address": "http://127.0.0.1:<port>", "command": "<your llama-server start command>"}`, the command optional; see [Local model servers](#local-model-servers) | none | at the next launch only, with `"llamaServer" changes in settings.json take effect at the next launch` |
| `ollamaServer` | the Ollama server `ollama:` uses, in the same form, both parts optional | `http://localhost:11434`, never started | at the next launch only, with `"ollamaServer" changes in settings.json take effect at the next launch` |

- **Which wins:** a flag, then its variable where it has one (`TACHI_LEAD`, `TACHI_WORKER`,
  `TACHI_CLASSIC`, `TACHI_SCROLL_SPEED`; an empty one counts as unset), then the file, then the
  default. `-p` runs read the file too. With no lead anywhere, `tachi` says how to put one in the
  file.
- **Mistakes:** a value its flag would refuse stops Tachikoma at launch, in the flag's words, naming
  the entry: `settings.json: "mode" must be one of: ask, project, auto, never (got "x")`. An entry
  Tachikoma does not know gets a grey line, and the rest applies. A list or an object is named only
  by its kind, `(got a list)` or `(got an object)`, the user name and password of an address in a
  value shown are replaced by `…@`, and a mistake inside `"llamaServer"` or `"ollamaServer"` shows
  no value at all. A file that is not valid JSON is named with the place of the mistake, as in
  `settings.json is not valid JSON: line 3, column 7`, never with its text.
- **Nothing is saved to the file.** `/lead`, a `/model` pick, `/screen`, `/vim`, `/autocompact` and
  Shift+Tab change only the window you use them in, since every open window follows the file. To
  make a change last, edit the file.
- **Edits apply while Tachikoma runs,** in every open window, each with a grey line such as
  `lead is now ollama:qwen3:8b (from settings.json)`. An entry a flag or variable gave at launch
  stays as given for that session, and the line says so: `settings.json's "mode" was left as --mode
  set it for this session`. Taking an entry out goes back to the flag's value, or the default. An
  edit that breaks the file keeps the last good settings, and a red line says what is wrong. An
  empty or missing file changes nothing, as editors such as Notepad empty the file, or put a new one
  in its place, while they save; so deleting the file keeps the settings in force until the next
  start. Each line an edit says also shows in the hint row (the row over the status line, where
  `? for shortcuts` shows) until your next key or paste, in its own colour: the edit's last line,
  with `(+2 more above)` or the like when it said more. It shows over vim's mode, which comes back
  after the key or paste; other hints, such as a question's or the queue's, keep the row. Warnings
  found as Tachikoma starts are printed then, not in the hint row.
- **Except `"mode"`, which applies at the next launch only,** so a shell command you allowed cannot
  rewrite the file to put the session in `project` mode. An edit to it gets a grey line, `"mode"
  changes in settings.json take effect at the next launch; the mode stays ask`, and the mode stays;
  Shift+Tab still switches it. `"sandbox"`, `"network"`, `"allowedSites"` and `"judge"` wait for
  the next launch too, with the same kind of line (`"allowedSites" changes in settings.json take
  effect at the next launch`), so a command cannot change where commands run, what the box can
  reach, or who judges them.
- **`"mode": "never"` needs `"sandbox": "copy"`,** as `--mode never` needs `--sandbox copy`: without
  it, the launch stops with one line.
- **The file tools never touch the settings file or the keys file,** in any mode, even when the
  project is your home folder, so the model cannot change them with its file tools. A shell command
  is not stopped, but it asks first in `ask` and `project`, and the judge decides it in `auto`. In
  the sandbox, where `never` runs, the box cannot see either file.

## Hooks

Hooks are your own commands, run at 24 moments of a session, such as before and after each tool
call, as you send a prompt, and as a turn ends. They are written in Claude Code's format, with its
event names and fields, so a hook script made for Claude Code works unchanged. They are read from
the `"hooks"` entry of the [settings file](#settings) only: a project's own files never add one, so
a repository you clone cannot run commands on your machine this way.

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "check.sh" }] },
      {
        "matcher": "Edit|Write",
        "hooks": [{ "type": "command", "command": "node ~/.tachikoma/hooks/protect-paths.js" }]
      }
    ]
  }
}
```

A path in a hook is read from the project folder unless it is a full one, so name your own scripts
in full. Windows PowerShell does not turn `~` into your home folder for a program such as `node`, so
a hook it runs names the folder as `$HOME`.

- **The entry:** each event's name holds a list of `{ "matcher": ..., "hooks": [...] }`, and each
  hook is `{ "type": "command", "command": ... }`, with these fields, all optional:
  - `args`, a list: `command` is then started directly, with no shell, on every system;
  - `shell`, `"bash"` or `"powershell"` (see [where hooks run](#where-hooks-run));
  - `timeout`, in seconds: 600 by default, 30 at UserPromptSubmit, PreModelSwitch and
    PostModelSwitch (SessionEnd's hooks share a shorter limit, [below](#what-a-hooks-answer-does));
  - `async`, `true` or `false`: an async hook is started and not waited for, and its answer is read
    only to report a failure, or that it asked to block or stop, which it cannot; nor can it allow,
    deny, ask, rewrite or retry at PermissionRequest, PermissionDenied, PreModelSwitch,
    PostToolBatch and ConfigChange: such an answer is reported as asking to block, and decides
    nothing;
  - `onFailure`, `"continue"` or `"block"`: with `"block"`, any failure is a block, at the events
    that can block, PreModelSwitch, PostToolBatch and ConfigChange among them; not at
    PermissionRequest, where a failure never refuses the call;
  - `statusMessage`: words for the working line while the hook runs.

  `"disableAllHooks": true` turns every hook off. These are left out, each with a warning at the
  launch, as an unknown setting gets, and the rest applies: an event Tachikoma does not run hooks
  at, with all its hooks; a hook of a kind other than `"command"` or `"mcp_tool"`
  ([MCP servers](#mcp-calls-in-hooks)); and a hook with `if` (Claude
  Code's condition in its permission-rule syntax, which Tachikoma does not have). A key in an entry
  other than `matcher` and `hooks`, and a field that is not a hook field, are left out alone, with
  a warning: the entry's hooks, and the hook, still run. `asyncRewake` gets a warning and runs as
  plain `async`; `once` is ignored, as Claude Code ignores it in settings files. A value of the
  wrong type stops the launch, as every entry's does: `settings.json: "hooks": "PreToolUse": a
  hook's "timeout" must be a number of seconds above 0 and no more than 2147483, such as 30 (got
  -1)`.

  In a settings file written before release 8e, hooks under the nine events it added
  (PermissionRequest, PermissionDenied, StopFailure, Notification, PreModelSwitch, PostModelSwitch,
  PostToolBatch, InstructionsLoaded and ConfigChange) were left out, each event with a warning,
  whatever was written under it. They run now, and what is under them is checked as under any
  other event: a value of the wrong shape, such as `"Notification": "on"`, stops the launch with
  the entry's usual words, and a live edit holding it is refused, where before it only got a
  warning. FileChanged and CwdChanged are still left out, each with a warning of its own
  ([what you see](#what-you-see)).
- **Matchers** pick the hooks that run, by Claude Code's rules: empty, missing or `*` matches
  everything; text of only letters, digits, `_`, `-`, spaces, commas and `|` is a list of exact
  names (`Edit|Write`, `Edit, Write`); anything else is a regular expression, matched anywhere in
  the name. Letter case counts: `Bash` does not match `bash`. A regular expression that cannot be
  read stops the launch.

### The events

| Event | When it runs | Its matcher is matched against |
|---|---|---|
| SessionStart | at the launch (`startup`); `tachi -c`, `-r` and `/resume` (`resume`); `/clear` (`clear`); after a shortening (`compact`); `--fork-session` and `/branch` (`fork`) | the word in brackets |
| SessionEnd | leaving the window (`prompt_input_exit`); `/clear` (`clear`); `/resume`'s pick (`resume`); the end of a `-p` run, and `/branch` (`other`) | the word in brackets |
| UserPromptSubmit | each prompt you send, before the model gets it; not a subagent's brief, which the lead wrote, nor a round of `/loop --every`, which runs as a subagent, nor what Tachikoma sends after a loop's failed check | nothing: every hook runs |
| PreToolUse | before every tool call, the lead's and the subagents' | the tool's name as hooks see it ([below](#tools-under-claude-codes-names)) |
| PostToolUse | after a call that succeeded | the same |
| PostToolUseFailure | after a call that failed | the same |
| PermissionRequest | just before you would be asked to approve a tool call, or in `-p` just before it would be refused ([below](#what-a-hooks-answer-does)) | the same |
| PermissionDenied | when auto mode's judge refuses a call, could not be reached, or gave an answer that could not be read | the same |
| PostToolBatch | once every tool call of a reply has its result, before the results go back to the model; not once the turn has stopped | nothing: every hook runs |
| Stop | when the lead's turn ends normally; not when you stop it, or a provider's error ends it | nothing: every hook runs |
| StopFailure | in Stop's place, when a provider's error ends the lead's turn | `error` ([below](#what-a-hooks-answer-does)) |
| SubagentStart | before a subagent's first request | its `agent_type`: `Explore`, or `general-purpose` for one that writes |
| SubagentStop | when a subagent finishes normally | the same |
| PreCompact | before each [shortening](#shortening-long-conversations): `manual` for `/compact` and [the rewind list's](#rewinding) two Summarize choices, `auto` for every other | `manual` or `auto` |
| PostCompact | once the summary is made, before it is saved | `manual` or `auto` |
| Elicitation | when an [MCP server](#forms) asks for a form, before it is shown | the server's name |
| ElicitationResult | once the form is answered, before the answer goes back | the server's name |
| PreModelSwitch | before a switch of the lead you asked for: `/lead <model>` and a `lead` edit in the settings file (`command`), a pick from the model list (`picker`); not `/resume`, nor the `--fallback` rescue, which leaves the lead as it is; and before a skill's turn, or a fork skill's subagent, runs on the skill's `model` (`skill`, a value of Tachikoma's own, not Claude Code's; see [skills](#what-a-skill-can-do)) | the new model's name without its provider and any date on the end (`claude-haiku-4-5-20251001` as `claude-haiku-4-5`); for a model that is not the `anthropic` provider's, nothing: every hook runs |
| PostModelSwitch | after the lead changes: the three switches above, not a skill's, and `/resume` into a session with another lead (`resume`) | the same |
| Notification | when something waits on you: a tool-approval question, an MCP server's form, or its request to open a page, about 6 s on screen with no key pressed; and about 60 s after the lead's turn ends, with no key pressed since | the kind: `permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog` or `idle_prompt` |
| InstructionsLoaded | for each instruction file put in the model's context: at the launch and at `/clear` (`session_start`), after a shortening (`compact`); a file an `@` import brings in is `include` | the word in brackets |
| ConfigChange | when `~/.tachikoma/settings.json` changes while the window is open, before the change applies | `user_settings`, the only one |
| UserPromptExpansion | when you type a [skill](#skills) as `/name`, or an MCP server's prompt as `/<server>:<prompt>`, after UserPromptSubmit and before anything the command sets going: no command of the skill has run, no prompt has been fetched and no fork skill's subagent has started; not for Tachikoma's own commands, `/new-skill` among them, nor when the model calls `skill` | `command_name` (below) |
| PreSkillShellCommand | for each of a skill's commands the shell ask allowed, before any of them runs ([skills](#what-a-skill-can-do)) | `Bash` or `PowerShell`, the shell that will run it |

PostToolUse and PostToolUseFailure do not run for a call that was refused, declined or cancelled,
for an unknown tool, or for an input the tool refused, as in Claude Code.

### What a hook is sent

One JSON object on its standard input, which is then closed, in Claude Code's field names. Every
event gets `session_id`; `transcript_path`, Tachikoma's own session file; `cwd`, the project folder;
`hook_event_name`; `permission_mode`, the mode under its nearest Claude Code name (`ask` as
`default`, `project` as `acceptEdits`, `auto` as `auto`, `never` as `bypassPermissions`);
`prompt_id`, new for each prompt you send (absent before the first); and `effort`,
`{"level": ...}`, when the lead has one. In a subagent's session it also gets `agent_id` (`t1`) and
`agent_type`, `Explore` for a subagent that reads and `general-purpose` for one that writes, Claude
Code's names for them. Then the event's own:

| Event | Its own fields |
|---|---|
| SessionStart | `source`, the word in brackets above; `model`, the lead, such as `anthropic:claude-opus-5-5` |
| SessionEnd | `reason`, the word in brackets above |
| UserPromptSubmit | `prompt`, as typed, each picture as its `[Image #1]` marker |
| PreToolUse | `tool_name`, `tool_input`, `tool_use_id` |
| PostToolUse | the same, with the input that ran, then `tool_response` and `duration_ms` |
| PostToolUseFailure | the same, then `error`, `is_interrupt` (always `false`) and `duration_ms` |
| PermissionRequest | `tool_name` and `tool_input`, and for an MCP tool `mcp_server`, the server's name as your settings give it; no `tool_use_id`, and no `permission_suggestions`, as Tachikoma has no permission rules to suggest |
| PermissionDenied | `tool_name`, `tool_input` (the input that ran, a PreToolUse rewrite's included), `tool_use_id`, `reason`, the judge's own, or `the judge could not be reached: <why>` or `the judge's answer could not be read`, and `mcp_server` as above |
| PostToolBatch | `tool_calls`, each with `tool_name`, `tool_input`, `tool_use_id` and `tool_response`, the text the model will read, a refused or failed call's as Tachikoma wrote it, nothing put in front, whatever model leads |
| Stop | `stop_hook_active`, true once a Stop hook has kept this turn going; `last_assistant_message`; `background_tasks`, each background subagent running or waiting, and each background command running, as `type: "shell"` with its command as `description` and `command`, each cut at 1,000 characters, Claude Code's cut; `session_crons`, always `[]` |
| StopFailure | `error`; `error_details`, the provider's own message; `last_assistant_message`, the red line you see, without its `✗ ` mark, the same in `-p` |
| SubagentStart | `agent_id`, `agent_type` |
| SubagentStop | `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`, `stop_hook_active` |
| PreCompact | `trigger`, `custom_instructions` (the `/compact` words, or null) |
| PostCompact | `trigger`, `compact_summary` |
| Elicitation | `mcp_server_name`, `message`, `mode` (`form` or `url`), then `requested_schema`, or `url` and `elicitation_id` |
| ElicitationResult | the same, then `action` and `content` |
| PreModelSwitch | `from_model` and `to_model`, the names without their provider (`claude-opus-5-5`), a date on the end kept; `requested_model`, the words after `/lead`, the file's value or a skill's `model` as written, or null for a pick; `source`, the word in brackets above; `context_tokens`, the status line's context number, 0 before the first reply; `prompt_cache_warm`, true when the lead being left is an `anthropic` model whose own last reply came under 5 minutes ago, since the last `/clear` or `/resume`; `cache_ttl`, always `"5m"`, the only cache Tachikoma asks for; `estimated_cache_write_usd`, `context_tokens` times the new model's cache-write price, with `pricing: "catalog"`, or null, with no `pricing`, when Tachikoma's price list has no price for it |
| PostModelSwitch | the same, worked out as the lead changes. After a `/lead` that shortened the conversation to fit, `context_tokens` is Tachikoma's estimate of what the shortening kept, from the old lead's tokens per character, or null, the cost null with it, when it has none yet for that model. After `/resume`, `requested_model` is null and `context_tokens` 0 ([limits](#hooks-limits)) |
| Notification | `message`, `title`, always `Tachikoma`, and `notification_type`, the kind |
| InstructionsLoaded | `file_path`; `memory_type`, `User` for `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (or `CODEX_HOME`'s), `Local` for `CLAUDE.local.md`, `Project` for the rest, an import taking its parent file's; `load_reason`, the word in brackets above; for an import, `parent_file_path` |
| ConfigChange | `source`, always `user_settings`, and `file_path`, the settings file's full path |
| UserPromptExpansion | `expansion_type`, `slash_command` for a skill or `mcp_prompt` for an MCP prompt; `command_name`, the skill's name as listed (`deploy`, `project:deploy`) or `<server>:<prompt>`; `command_args`, the words after it; `command_source`, where it came from: `builtin` for a built-in skill, `userSettings` for one in `~/.tachikoma/skills`, `projectSettings` for one in `.tachikoma/skills`, and `mcp` for an MCP prompt, a value of Tachikoma's own, not Claude Code's; `prompt`, the line as typed |
| PreSkillShellCommand | `tool_name`, `Bash` or `PowerShell`; `tool_input`, `{command}`, the command as it will run, its arguments filled in; `tool_use_id`, `skill-` and a random id, which names no call; `command_name` and `command_source`, as above; `invoked_by`, `user` for a skill you typed, `claude` for one the model called (Claude Code's `other` is never sent) |

### Tools under Claude Code's names

Hooks see each tool under Claude Code's name, with its input in Claude Code's fields, so a matcher
such as `Edit|Write` and a script that reads `tool_input.file_path` work unchanged. On screen,
every line still names the tool as Tachikoma does (`shell`, not `Bash`).

| Tachikoma's tool | Hooks see | `tool_input` | `tool_response` |
|---|---|---|---|
| `shell` | `Bash` | `command`, `run_in_background`, `timeout` | `{stdout, stderr, interrupted: false, isImage: false}`; for one started in or moved to the background, the text the model reads |
| `shell_output` | `shell_output`, as Claude Code no longer has one | `id` | the text the model reads |
| `stop_task` | `TaskStop` | `task_id` | the text the model reads |
| `read_file` | `Read` | `file_path`, `offset`, `limit` | the text the model reads |
| `write_file` | `Write` | `file_path`, `content` | `{filePath, type}`, `type` being `"create"` or `"update"` |
| `edit_file` | `Edit` | `file_path`, `old_string`, `new_string` | the text the model reads |
| `find_files` | `Glob` | `pattern` | the text the model reads |
| `search_files` | `Grep` | `pattern`, `path`, `glob` | the text the model reads |
| `delegate` | `Agent` | `description`, `prompt`, `run_in_background`, and `subagent_type`, `"Explore"` or, with `write: true`, `"general-purpose"`; a hook that rewrites it sets `write` to match; and `worker` when the call hands the task to [Claude Code](#claude-code-as-a-worker), which a rewrite may not change, add or remove | `{status: "completed", agentId, content: [{type: "text", text}]}`; for one started in the background, the text the model reads |
| `todo` | `TodoWrite` | `todos: [{content, status}]`, `done` sent as `completed` | the text the model reads |
| `tool_search` | `ToolSearch` | `query`, `max_results` | the text the model reads |
| `skill` | `Skill` | `skill`, `args` | the text the model reads |
| `skill_file` | `skill_file`, as Claude Code has none | `file` | the text the model reads |
| an [MCP tool](#mcp-calls-in-hooks) | its own name, `mcp__<server>__<tool>` | its arguments | the text the model reads |

A failed command's `error`, at PostToolUseFailure, starts `Exit code <n>`, then its error output,
then its output. Paths are given whole: on your machine and in live link, the real project's, with
backslashes on Windows, as Claude Code sends them; in copy mode, the box's (`/work/...`), so a
check on a name such as `.env` still works, but no hook can open the copy's files by them. A
writing subagent's hooks are given its copy's paths ([Hooks and writing
subagents](#hooks-and-writing-subagents)).

### What a hook's answer does

Claude Code's table:

| What it printed | Exit code 0 | Exit code 2 | Any other exit code |
|---|---|---|---|
| JSON that can be read | the fields apply | a block; the fields are read but cannot undo it | the exit code is ignored and the fields decide: a PreToolUse deny on exit code 1 still refuses |
| JSON that cannot be read | a failure, its line naming what is wrong | a block, its error output the reason | a failure, its line naming what is wrong |
| plain text, or nothing | success | a block, its error output the reason | a failure, its line the first line of its error output |

- **JSON** is one object with nothing but white space around it, whose fields that Tachikoma reads
  have the right types. A `hookSpecificOutput` in it must have a `hookEventName` naming the event.
  Output that starts with `{` and is not that is JSON that cannot be read. A field given as `null`
  counts as left out.
- **A failure blocks nothing,** and nor does a hook that cannot start or runs out of time, which is
  a failure too. There are two exceptions, at the events that can block (below), and a third: a
  PreModelSwitch hook that is not `async` and runs out of time always stops the switch. A hook with
  `"onFailure": "block"` blocks whenever it fails, and for it any exit code but 0 and 2 is a
  failure, even with JSON that can be read. So does a PreToolUse or PreSkillShellCommand hook run
  by a shell on Windows without Git Bash, unless it sets `onFailure` (Claude Code's rule;
  `"onFailure": "continue"` turns it off).
- **Blocks happen at ten events:** UserPromptSubmit, PreToolUse, Stop, SubagentStop, PreCompact,
  PreModelSwitch, PostToolBatch, ConfigChange, UserPromptExpansion and PreSkillShellCommand. At
  PostToolUse and PostToolUseFailure the call has already run, so a block's reason goes to the
  model beside the result instead. At
  SessionStart, SessionEnd, SubagentStart, PostCompact and PostModelSwitch, exit code 2 is a
  failure. At PermissionRequest it decides nothing and shows nothing, as in Claude Code. At
  PermissionDenied the exit code is ignored, and at StopFailure, Notification and
  InstructionsLoaded the whole answer is, as in Claude Code: there, only a hook that cannot start
  or runs out of time has a red line.
- **The fields read:** `systemMessage`, on every event but StopFailure, Notification,
  InstructionsLoaded and ConfigChange, shown to you as a grey line; `continue` and `stopReason`
  (below); `decision: "block"` and `reason`; `additionalContext` in `hookSpecificOutput`, text for
  the model, on every event but SessionEnd, PreCompact, PostCompact, Elicitation,
  ElicitationResult, PermissionRequest, PermissionDenied, StopFailure, Notification,
  PreModelSwitch, InstructionsLoaded, ConfigChange and PreSkillShellCommand; PreToolUse's
  `permissionDecision`, `permissionDecisionReason` and `updatedInput`,
  and its old `decision` values `approve` and `block`, read as allow and deny; PreModelSwitch's
  `permissionDecision` (`allow`, `deny` or `ask`) and `permissionDecisionReason`;
  PermissionRequest's `decision`, in `hookSpecificOutput`, with its `behavior` (`allow` or `deny`),
  `updatedInput`, `message` and `interrupt`; PermissionDenied's `retry`, in `hookSpecificOutput`;
  and PostToolUse's `updatedToolOutput`. Plain text on exit code 0 is text for the model at
  SessionStart, UserPromptSubmit, PostModelSwitch and UserPromptExpansion, and joins the summary's
  instructions at PreCompact; elsewhere it is ignored.
- **Text for the model** goes where Claude Code puts it: with the prompt (UserPromptSubmit and
  UserPromptExpansion), after
  the call's result (the tool events), with the results of a reply's calls (PostToolBatch), at the
  start of the next request (SessionStart and PostModelSwitch), in the subagent's first message
  (SubagentStart), and at the turn's end, which keeps the turn going (Stop and SubagentStop). Each
  piece is headed `<Event> hook:` (at Stop and SubagentStop, `Stop hook
  feedback:`), and cut at Claude Code's 10,000 characters, with `[cut: <n> more characters]`
  (Claude Code saves the rest to a file instead). Several hooks' pieces all go in, in the settings
  file's order. It is not shown in the conversation; Ctrl+O shows it under the hook's run, and
  `/export` in a block of its own. It is saved in the session's file, so a resumed session has it
  without running the hook again. Auto mode's judge never reads it.

Event by event:

- **PreToolUse** runs before Tachikoma's own checks. With several hooks, deny wins over ask, and
  ask over allow.
  - **deny,** or exit code 2: the call is not run, in any mode, `-p` included. The model gets the
    reason, and you see `A PreToolUse hook refused <tool>: <reason>`.
  - **ask:** the usual question, with `A hook asks: <reason>` above it. A yes stands in for the
    mode's question and auto mode's judge, for that call. In `never` and in `-p`, where nobody can
    answer, the call is refused, the model and you told why: `Not allowed in never mode: a
    PreToolUse hook asked for this call to be approved (<reason>).`, and in `-p` `Not allowed: a
    PreToolUse hook asked for this call to be approved (<reason>), and -p cannot ask.`
  - **allow** skips the mode's question and auto mode's judge, never the dangerous-command check, a
    protected path, a write outside the project, or `never` mode's refusals, which still ask or
    refuse as they do without it. An ask's yes is the same.
  - **defer** is no opinion: `A PreToolUse hook answered "defer", which Tachikoma takes as no
    opinion.`
  - **A rewrite** (`updatedInput`) replaces the call's whole input, and Tachikoma's checks look at
    it as if the model had sent it: a hook that turns `npm install x` into `sfw npm install x` has
    the dangerous-command check read the new command. The model's reply is kept as the model sent
    it, while auto mode's judge, a shortening's list of recent files, and a resumed session take the
    input that ran. When two hooks rewrite one call, the first in the settings file wins: `Two
    PreToolUse hooks rewrote <tool>'s input; the first in the settings file was used, and <command>
    was ignored.` A rewrite the tool cannot take refuses the call, the model and you told: `A
    PreToolUse hook's rewrite of <tool> could not be used (<reason>): <command>`, the reason naming
    the field. So does a Claude Code field that Tachikoma's tool lacks, unless it is set to what
    Tachikoma does anyway: Edit's `replace_all: true`, TaskStop's `shell_id`, Grep's `"-i": true`,
    and the like are refused. Bash's `run_in_background` and `timeout` are taken under the shell
    tool's own rules, as the model's are, so an out-of-range `timeout` is refused with the reason
    `"timeout" must be a whole number of milliseconds from 1 to 7200000`. In live link, and in copy
    mode on Windows, a rewritten whole path outside the project is refused, as the box cannot reach
    it; in copy mode on macOS and Linux a whole path is taken as the box's own.
- **PostToolUse and PostToolUseFailure:** a block's reason, exit code 2's error output and
  `additionalContext` go to the model after the result. The call's outcome stays as it was.
- **PostToolUse's `updatedToolOutput`** (read at PostToolUse only) replaces the result the model
  reads when it has the tool's shape: text for Read, Edit, Glob, Grep, TodoWrite and `skill_file`,
  Bash's `stdout` and `stderr`, or Agent's `content`. Any other is not used, and Ctrl+O says so.
  Only the rounds of `/loop --every` have `skill_file`; elsewhere a skill's files come through
  `skill`, whose text a hook cannot replace.
- **UserPromptSubmit:** a block sends nothing and saves nothing: `A UserPromptSubmit hook blocked
  the prompt: <reason>`. In the window, `Your words are back in the prompt box.` follows, with your
  words, their pictures and any prompts queued behind them back in the box.
- **UserPromptExpansion:** a block sends nothing, and none of the command's work starts: `A
  UserPromptExpansion hook blocked /<command_name>: <reason>`, and your words come back, as at
  UserPromptSubmit. In `-p` the run then ends with exit code 1.
- **PreSkillShellCommand** never approves or changes a command, only keeps it from running: exit
  code 2, `"decision": "block"`, a `permissionDecision` of `deny`, `ask` or `defer`, and any
  `updatedInput` each leave that command out, and an `allow` does nothing. The model then reads
  `[not run: blocked by hook: <reason>]` in the command's place, the skill still runs, and you see
  `Not run in /<name>: <command> (blocked by hook: <reason>)`. `"continue": false` stops the whole
  skill, with `Operation stopped by hook: <stopReason>`. A hook that fails or runs out of time lets
  the command run, with `Ran anyway in /<name>: <command> (hook failed)` after its red line, unless
  it is made to block (above). Its answer may name `"hookEventName": "PreToolUse"` in
  `hookSpecificOutput`, as a PreToolUse hook's does, so one script can serve both events. A
  PreToolUse hook's allow for the `Skill` call does not reach the skill's commands, and no
  PermissionRequest hook runs for them.
- **Stop and SubagentStop:** a block, or `additionalContext`, keeps the turn going. The model reads
  `Stop hook feedback:` and the reason on the next line (with no reason, `The hook gave no reason;
  carry on with the task.`), and you see `A Stop hook kept the turn going: <reason>` (a subagent's,
  `A SubagentStop hook kept t1 going: <reason>`). A Stop hook keeps a turn going at most 8 times in
  a row, Claude Code's limit, and then the turn ends on the model's last reply: `Stop hooks kept the
  turn going 8 times in a row; it ends here.` A reply with a tool call starts the count again.
- **`"continue": false`** ends what is under way, with `A <Event> hook stopped the turn:
  <stopReason>`:
  - at PreToolUse, PostToolUse or PostToolUseFailure, the turn stops as Esc stops it. Every call of
    the reply still gets one result, so the conversation stays one the providers take and a resume
    can load: a call not started gets `Not run: a hook stopped the turn.`, and one still running,
    such as a `delegate`, is stopped;
  - at UserPromptSubmit, the prompt is not sent, as with a block, and the words come back, and so
    at UserPromptExpansion; at PreSkillShellCommand, the skill does not run (below);
  - at Stop, the turn ends, with no block keeping it going;
  - at PostToolBatch, the turn ends before the next request, as with a block there, and in a
    subagent's session that subagent ends (below);
  - in a subagent's session, at PreToolUse, PostToolUse, PostToolUseFailure or SubagentStop, it
    ends that subagent, and never the lead's turn. The subagent ends as stopped, and its result is
    `t1 was stopped by a hook: <stopReason>`, after its answer when the stop came at SubagentStop. A
    background one wakes the lead, as a failed one does, with `Background task t1 (<description>)
    was stopped by a hook: <stopReason>`, or, after an answer, with `Background task t1
    (<description>) finished:`, the answer, and `t1 was stopped by a hook: <stopReason>` on the
    next line;
  - at SessionStart, SessionEnd, SubagentStart, PreCompact, PostCompact, Elicitation,
    ElicitationResult, PermissionRequest, PermissionDenied, StopFailure, Notification,
    PreModelSwitch, PostModelSwitch, InstructionsLoaded and ConfigChange it is ignored.
- **PreCompact:** a block means no shortening: `The conversation could not be shortened (a
  PreCompact hook blocked it: <reason>); it is unchanged.` Plain text on exit code 0 joins what the
  summary should focus on, after `/compact`'s words. Once the summary is made, **PostCompact** runs,
  then SessionStart with `compact`, whose text goes into the shortened conversation itself; if with
  it the shortened conversation would not fit the model's window, it is left out: `SessionStart
  hook text was left out: with it, the shortened conversation would not fit the model's window.` A
  subagent's shortening runs PreCompact and PostCompact, but no SessionStart.
- **SessionStart's** text waits for the next request, so the first prompt waits for its hooks to
  finish, the working line showing meanwhile.
- **SessionEnd's** hooks share 1.5 s, raised by a hook's own longer `timeout`, to 60 s at most,
  `async` ones included; a hook still running then is killed, with its red line. At `/clear`,
  `/branch` and `/resume`'s pick the working line shows meanwhile, Esc stops them, and the switch
  goes ahead. As you leave the window, the keys do nothing while they run; in full screen and in
  copy mode their lines are also written to the terminal once the window has closed, so none is
  lost. In `-p` they run after the answer is printed, and after a Ctrl-C too. A signal runs none
  ([below](#hooks-limits)).

At the five events where hooks decide, PermissionRequest, PermissionDenied, PreModelSwitch,
PostToolBatch and ConfigChange, only a hook that is not `async` decides: an `async` hook's answer
there decides nothing, and one that tries is reported as asking to block or stop.

- **PermissionRequest** runs where a question about a tool call would be put: in `ask` and
  `project`, the mode's question; in `auto`, the question for a dangerous command, and the
  questions while the judge's refusals have paused it, never where the judge decides; in `never`,
  only an MCP tool's question, never at `never` mode's refusals; and the question a PreToolUse
  hook's ask brings. In `-p` it runs where the call would be refused for want of someone to ask, a
  PreToolUse hook's ask included. Not for questions that are not about a tool call, such as `Send
  again without the pictures?`. It runs once for a call, before its first question, and the
  question waits for it; Esc stops the hook and cancels the call. Deny wins over allow.
  - **allow** runs the call with no question, for every question the call brings, the
    dangerous-command warning, a protected path and a write outside the project included; in `-p`
    it runs a call that would otherwise be refused. It is silent; Ctrl+O shows it. It does not lift
    a paused auto mode: only your own yes does.
  - **deny** refuses the call, the model getting the hook's `message`, and you see `A
    PermissionRequest hook refused <tool>: <message>` (with none, `A PermissionRequest hook refused
    <tool>.`, which the model gets too). In `-p` the run goes on, and exits with code 1 at the end.
    With `"interrupt": true` the turn stops too: `A PermissionRequest hook stopped the turn:
    <message>`. Any deny with `interrupt` stops it; the first deny in the settings file gives the
    message.
  - **An allow with `updatedInput`** starts the call again with the new input, by PreToolUse's
    rewrite rules: the PreToolUse hooks run again, on the new input, so a rewrite cannot get past
    them, and the tool works out its path and checks it again, asking you any question the new
    input needs (in `-p`, refusing the call). PermissionRequest does not run a second time. This
    is Tachikoma's own: Claude Code checks a rewrite against its permission rules only. A rewrite
    the tool cannot take refuses the call: `A PermissionRequest hook's rewrite of <tool> could not
    be used (<reason>): <command>`. When two hooks rewrite, the first in the settings file wins:
    `Two PermissionRequest hooks rewrote <tool>'s input; the first in the settings file was used,
    and <command> was ignored.`
  - **No decision:** the question goes ahead as without the hook, and every later question of that
    call goes to you; in `-p` the call is refused as before. `updatedPermissions` is ignored, with
    `A PermissionRequest hook's updatedPermissions was ignored: Tachikoma has no permission rules.`
- **PermissionDenied** runs before auto mode's refusal goes back to the model. With `"retry":
  true` from any hook that is not `async`, the refusal the model reads ends with one more sentence:
  `A hook says you may try this again.`
  As in Claude Code, `retry` counts only when the judge gave a verdict, not
  when it could not be reached or its answer could not be read. The refusal still counts toward
  auto mode's pause.
- **StopFailure** runs once the error's red line is shown, and the turn's end waits for it. A turn
  you stop, a subagent's error and auto mode's judge's errors run none. Its `error` is:
  - for a failed request, by its HTTP status: 429 `rate_limit`; 401 and 403
    `authentication_failed`; 402 `billing_error`; 400 `invalid_request`; 404 `model_not_found`;
    any 5xx, 529 included, `server_error`; any other status, or none (a network failure),
    `unknown`;
  - for a reply that filled the output limit or the context window, `max_output_tokens`;
  - for a conversation still too long after a shortening made for that request, `invalid_request`;
  - for a refusal no fallback rescued, the fallback's own failure included, `unknown`, sent the
    lead's refusal.

  Nothing runs for a conversation that could not be shortened at all, nor for a reply that stopped
  early for a reason other than its length limit, which the ChatGPT provider can report; their red
  lines show as before. Which status is which kind, and the last two kinds, are Tachikoma's
  choices: Claude Code's documentation does not say.
- **PostToolBatch:** `additionalContext` goes to the model in the same message as the results.
  Exit code 2, `"decision": "block"` or `"continue": false` ends the turn there, the results kept:
  `A PostToolBatch hook stopped the turn: <reason>` (with none, `A PostToolBatch hook stopped the
  turn.`). Claude Code keeps the reason in the conversation; Tachikoma sends it to the model with
  the next request, headed `PostToolBatch hook:` (the line itself when there is no reason), so the
  model knows why its turn ended. The next request can be a turn of a background subagent's
  answers; `/clear`, `/resume` and `/branch` drop the reason. In a subagent it ends that subagent
  instead, as `t1 was stopped by a hook: <reason>`. Esc while it runs stops it, keeps the results
  and keeps nothing from the hook.
- **PreModelSwitch** runs before the switch, so a stopped switch makes no shortening to fit a
  smaller window. While it runs the working line shows, a prompt you type waits, and Esc stops
  the hook and the switch, saying nothing. Deny wins over ask, and ask over allow.
  - **A hook that is not `async` and exits with code 2, answers `"decision": "block"`, denies, or
    runs out of time** stops the switch, and the lead stays: `The switch to <model> was stopped by
    a hook: <reason>.` (with none, `The switch to <model> was stopped by a hook.`).
    For a settings-file switch the line adds
    `settings.json still names it.`, and the next launch uses it. A time-out shows its red line too.
  - **ask** puts `A hook asks: <reason>. Switch to <model>?` (with none, `A hook asks. Switch to
    <model>?`) for `/lead` and the model list; for a settings-file switch it is a deny, as in
    Claude Code.
  - **allow** adds nothing: Claude Code uses it to skip a question about the cache's cost that
    Tachikoma does not ask.

  The model is named with its provider, as `lead is now` names it, and a full stop is added after
  the reason only when it does not end in `.`, `!` or `?`. A settings-file switch the hook allows
  is made only if the file still names that model when the hook finishes. Naming the model already
  leading runs neither switch event; a dated and an undated name are two models. Neither runs in
  `-p` for the lead, as `-p` has no `/lead` or model list and does not watch the settings file;
  PreModelSwitch runs there only for a skill's model, where a hook's ask, which nobody can
  answer, stops the switch.
- **PostModelSwitch** cannot block, and is not waited for. Its plain text on exit code 0, or its
  `additionalContext`, goes to the model with your next prompt, headed `PostModelSwitch hook:`.
  That request waits for the hook up to 5 s, counted from when the prompt starts to be sent (for a
  prompt that waited in the queue, from when it leaves the queue). Text that comes later goes with
  the next request, a tool round's or a Stop hook's in the same turn included. A turn of
  background answers alone takes text already there and does not wait. After several switches,
  only the last one's text goes, and `/clear`, `/resume` or `/branch` drops it. Esc during the
  wait stops the turn before anything is sent; the text waits for the next request.
- **Notification** is not waited for, and its answer is ignored, as in Claude Code. Its kinds and
  their `message`:
  - `permission_prompt`: a tool-approval question on screen about 6 s with no key or paste,
    `Tachikoma needs your permission to use <tool>`, the tool under Claude Code's name (`Bash`);
  - `elicitation_dialog`: an MCP server's form, the same, `<server> asks you to fill in a form`;
  - `elicitation_url_dialog`: an MCP server's request to open a page, the same, `<server> asks you
    to open a page in your browser`;
  - `idle_prompt`: about 60 s after the lead's turn ends, however it ended, a prompt a hook blocked
    included, with no key or paste and no new turn since, `Tachikoma is waiting for your input`.
    It fires once for each wait. A background subagent at work at 60 s holds it back, and that
    wait is over; the turn its answers make starts a new one when it ends. A background command
    does not hold it back. Commands that send the model nothing, such as `/hooks` or `/lead`,
    start no wait. While a [loop](#loops) runs until a command passes none is sent; the wait starts
    when the loop ends.

  A key or a paste starts a 6 s wait again; each fires once, then again only after a key and
  another quiet 6 s. A question counts only while the prompt area shows it: one queued behind
  another, or hidden by a server's form, the model list, `/resume`'s list, `/mcp`'s list or copy
  mode's leaving line and review, waits, and gets a fresh 6 s when it shows.
  A subagent's question counts too. Nothing
  fires in `-p`, where nothing waits on you. A matcher naming a kind Tachikoma never sends, such
  as `auth_success`, gets no warning; it never matches, as in Claude Code.
- **InstructionsLoaded** runs for each instruction file whose text becomes the conversation's
  system prompt, once each: every `CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md`, and each file an
  `@` import brings in, but not one left out. It runs at the launch, in `-p` too, at `/clear`, and
  after a shortening, once the shortened conversation is saved. Not at `tachi -c` or `-r` into a
  session that keeps the system prompt it was saved with, nor at `/resume` or `/branch`, which
  reuse the launch's; not for a shortening that failed or was stopped, nor in a subagent, which
  reuses the lead's text. Claude Code does not run it for an `AGENTS.md` it reads directly;
  Tachikoma does. It is not waited for, and its answer is ignored, as in Claude Code. At the
  launch its `mcp_tool` hooks are skipped, as at the launch's SessionStart.
- **ConfigChange** runs when `~/.tachikoma/settings.json` changes while the window is open, after
  the new text is read and before any of it applies, hooks and MCP servers included; the hooks in
  force run, not the new text's. `-p` does not watch the file, and `keybindings.json` runs none.
  Exit code 2 or `"decision": "block"` keeps the whole change out: the settings in force stay, the
  next change is compared with them, and the next launch reads the file as it is. Claude Code
  shows nothing then; Tachikoma says `A ConfigChange hook stopped this settings change:
  <reason>.` (with none, `A ConfigChange hook stopped this settings change.`), as every other edit
  has a line; as at PreModelSwitch, the full stop is added only when the reason does not end in
  one, or in `!` or `?`.
  - **Which saves:** any save whose text reads as good settings, even one that changes no
    setting; not one that leaves the file broken, whose red line shows at once, nor an empty
    file. The first time Tachikoma reads the file after the launch, it runs only if something in
    force would change ([limits](#hooks-limits)).
  - **One change at a time:** while its hooks decide one save, a newer save waits, and a still
    newer one takes the waiting one's place, so an older save never lands after a newer one. A
    change that removes the ConfigChange hook is decided by that hook, as it is still in force.
  - **Closing the window** while its hooks decide stops them, and neither that change nor a
    waiting one applies. Once the window has started closing, a save a ConfigChange hook would
    decide does not apply and runs no hook, and Tachikoma says `This settings change was not
    applied, as the window is closing.`; a save with no ConfigChange hook still applies at once.

### Where hooks run

- **On your machine, never in the sandbox's box,** with your full permissions: the box does not
  hold them back. A hook starts in the project's real folder, in copy mode too, with the environment
  shell commands get, so without the API keys, plus `CLAUDE_PROJECT_DIR`, the project folder, under
  Claude Code's name.
- **Several at once:** every hook that matches an event runs at the same time, and Tachikoma waits
  for them all, then acts on their answers. A hook listed twice, alike in every field, runs once.
  One still running at its time limit, or when you stop the turn, is killed with everything it
  started; an `async` one goes on after a stop, and is stopped when Tachikoma exits. So are the
  PostModelSwitch, Notification and InstructionsLoaded hooks, which are never waited for, and
  ConfigChange hooks still deciding when the window closes.
- **The shell:** a hook without `args` runs in one. On Windows it is Git Bash: the file that
  `CLAUDE_CODE_GIT_BASH_PATH` names when it is called `bash.exe`, `sh.exe`, `bash` or `sh`, else
  `bin\bash.exe` beside the folder of the first `git.exe` on your PATH (`Git\cmd\git.exe` gives
  `Git\bin\bash.exe`), else the ones in Git for Windows' install folders; never a bare `bash` from
  PATH, which on Windows can be WSL's. With no Git Bash, or with `"shell": "powershell"`, it is
  Windows PowerShell. When no Git Bash is found and a hook that would run in it is in force (no
  `args`, and `shell` not `"powershell"`), the launch says so: `Git Bash was not found, so hooks
  run by a shell use Windows PowerShell; set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe to change
  that.` Elsewhere it is `/bin/sh -c`, or `bash -c` with `"shell": "bash"`; `"powershell"` counts
  only on Windows.
- **The settings file is out of the box's reach,** so a command the model runs in the sandbox
  cannot add a hook. Without the sandbox, a shell command you allowed could edit the file and add
  one, which applies at once, with the `Hooks changed` line below: no more than such a command can
  already do on your machine.

### What you see

- **A hook that succeeds says nothing.**
- **A failure is a red line,** kept in the error log for `/errors`. It starts `<Event> hook failed:
  <command>`, then one of:
  - `exited with code <n>`, `was ended by signal <SIGNAME>` or `was ended by an unknown signal`,
    each followed by `: <first line of its error output>` when it printed any;
  - `could not start (<reason>)`, `ran out of time after <n> s` or `printed JSON that could not be
    read (<reason>)`;
  - for an `async` hook, `asked to block, but an "async" hook cannot block` or `asked to stop, but
    an "async" hook cannot stop`.

  A hook's failure never fails a subagent or a `-p` run.
- **The other lines are grey:** the blocks, stops and refusals above, and a hook's `systemMessage`
  as `<Event> hook: <message>`. A subagent's lines start with its id, `t1: A PreToolUse hook
  refused shell: <reason>`, except those that already name it.
- **The working line** shows a hook's `statusMessage` while it runs.
- **Ctrl+O** lists the last turn's hook runs after its tool calls, a line each, naming each hook
  as `/hooks` does, such as `◆ PreToolUse hook check.sh for shell · exit 0 · 12 ms`, with what the
  hook handed the model, or its rewrite as JSON, under it after `⎿`. Under a run at a new event it
  says what the hook decided: `allowed the call` or `refused the call: <message>`
  (PermissionRequest), `said the model may try again` (PermissionDenied), `stopped the switch:
  <reason>` or `asked: <reason>` (PreModelSwitch), `ended the turn: <reason>` (PostToolBatch) and
  `stopped the settings change: <reason>` (ConfigChange), without the colon when there is no
  reason; an `async` run there shows nothing under it. PermissionRequest and PermissionDenied runs
  name their tool (`for shell`). Notification, InstructionsLoaded and ConfigChange runs that come
  between turns are listed with the next turn.
- **`/hooks`** lists the hooks in force by event, each by its name: its `statusMessage`, else its
  program and the script it runs. Its matcher follows, unless it matches everything, then its time
  limit if it sets one and `async` if it is. Then come the ones left out, each with why; they are changed in the settings
  file. Failure lines name a hook by its whole command.

  ```
  Hooks in force, from ~/.tachikoma/settings.json:
  PreToolUse
    check.sh · Bash
    node protect-paths.js · Edit|Write
  ```

  On Windows the file is named `~\.tachikoma\settings.json`. With none: `No hooks in force. They go
  in "hooks" in ~/.tachikoma/settings.json.`; turned off: `Hooks are off: "disableAllHooks" is true
  in ~/.tachikoma/settings.json.`
- **FileChanged and CwdChanged never happen in Tachikoma,** so their hooks are left out, each with
  a line of its own, at the launch and at a live edit after `settings.json: "hooks": `, and as its
  row in `/hooks`: `FileChanged: Tachikoma doesn't watch files for hooks, so this event never
  happens; its hooks were left out.` and `CwdChanged: Tachikoma's working folder never changes, as
  each command starts in the project folder, so this event never happens; its hooks were left
  out.`
- **Edits apply while Tachikoma runs,** from the next event, a hook already running finishing as it
  started: `Hooks changed: <n> hooks at <m> events.` (`Hooks changed: 1 hook at 1 event.` for
  one), `Hooks changed: none in force.` or `Hooks changed: all off (disableAllHooks).` An edit
  that breaks the entry keeps the hooks in force, and a red line says what is wrong, as for every
  entry.
- **In `-p` runs** hooks run too. A failure goes to stderr as `hook: <line>`, a grey line as `note:
  <line>`; with `--json`, each grey line is a `hook-note` line, and each failure an `error` line. A
  prompt a hook blocked, or a `"continue": false` or a PostToolBatch block in the lead's session,
  ends the run with exit code 1. A call a PreToolUse or PermissionRequest hook refused does not end
  it: the run goes on, and exits with code 1 at the end. PostModelSwitch, Notification and
  ConfigChange never run there, and PreModelSwitch only for a skill's model.

### Not yet

- **Planned for release 14,** with `tachi setup`: Setup, and importing Claude Code's hooks, yours
  and its plugins', into Tachikoma's file.
- **Not planned:** the `http`, `prompt` and `agent` hook kinds, `if`, `asyncRewake`,
  `CLAUDE_ENV_FILE` and `terminalSequence` (a hook makes its own sound or alert);
  PermissionRequest's `updatedPermissions` and `permission_suggestions`, as Tachikoma has no
  permission rules;
  TaskCreated, TaskCompleted, TeammateIdle, WorktreeCreate, WorktreeRemove, MessageDisplay and
  DirectoryAdded, which belong to Claude Code features Tachikoma has not got; FileChanged and
  CwdChanged, as Tachikoma watches no files for hooks and its working folder never changes;
  Notification's other kinds (`auth_success`, `agent_completed`, `elicitation_complete`,
  `elicitation_response` and the rest), which have no moment in Tachikoma or were not chosen; and
  hooks from a project's files.

## MCP servers

MCP servers are programs that give the model more tools, such as a chart, a database or a design
file; some also offer files, ready-made prompts and forms. You list them in Claude Code's format,
so an entry copied from Claude Code works unchanged, and Tachikoma starts them with each session.
Without the sandbox, every server runs on your machine, or is reached from it. With the sandbox on,
local servers run inside its box, unless your entry says `"host": true`
([below](#with-the-sandbox)).

```json
{
  "mcpServers": {
    "notes": { "command": "node", "args": ["C:/tools/notes/server.js"], "trusted": "read-only" },
    "tickets": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${TICKETS_TOKEN}" },
      "trustedTools": ["search_tickets"]
    },
    "calendar": { "type": "http", "url": "https://calendar.example.com/mcp" }
  }
}
```

- **The entry:** `"mcpServers"` in the [settings file](#settings) names each server. Its fields are
  Claude Code's:
  - `type`: `"stdio"`, a program on your machine (the default), or `"http"` (also spelled
    `"streamable-http"`) or `"sse"`, a server at an address;
  - for a local server, `command`, `args` and `env`: the program, its arguments, and variables
    added to its environment;
  - for a remote one, `url` and `headers`: its address, and headers sent with each request, such
    as a key; and `headersHelper`, a command that prints more of them ([below](#headershelper));
  - `timeout`, a whole number of milliseconds: a call's limit ([below](#answers));
  - `oauth`, for [signing in](#signing-in): `clientId`, `callbackPort`, `scopes` (one text, the
    scopes split by spaces) and `authServerMetadataUrl` (an `https://` address);
  - `alwaysLoad`, `true` or `false`: see [tool search](#tool-search).

  Three are Tachikoma's own: `trusted` and `trustedTools` ([below](#trust-and-approval)), and
  `host`, `true` or `false`, for a local server: `true` runs it on your machine with the sandbox
  on. Only your settings file can give it; in a project's file it is ignored, with `.mcp.json:
  "build-tools" has "host"; a server runs on this computer only from ~/.tachikoma/settings.json, so
  it was ignored`.
- **`${VAR}` and `${VAR:-default}`** in `command`, `args`, `env`, `url` and `headers` are filled
  in from your environment, as in Claude Code. Claude Code sends an unset one on as its own text;
  Tachikoma leaves that server out instead, so a key header never goes out as `${TICKETS_TOKEN}`:
  `settings.json: "mcpServers": "tickets" needs ${TICKETS_TOKEN}, which is not set; it was left
  out`. `headersHelper` is a shell command, which reads its own variables, so it is kept as
  written.
- **Addresses** start with `https://`. `http://` is only for your own machine (`localhost`,
  `127.0.0.1` or `::1`), so a key or token never crosses the network unencrypted.
- **A local server on your machine** is started by its program's full path, found on PATH, so a
  program of the same name in the project folder is never started in its place. On Windows npm's
  `.cmd` wrappers, such as `npx`, are found too. The server starts in the project folder, with the
  environment shell commands get, so without the API keys, plus `CLAUDE_PROJECT_DIR` (the project
  folder, under Claude Code's name) and the entry's `env`.
- **Mistakes:** a server with a mistake in its entry is left out, with a line at the launch, and the
  rest start: `settings.json: "mcpServers": "notes" has no "command"; a local server needs one, such
  as {"command": "node", "args": ["server.js"]}; it was left out`. A field Tachikoma does not know
  is ignored, with its own line. `"mcpServers"` itself of the wrong type stops the launch, as every
  entry's does.
- **Edits apply while Tachikoma runs:** only the servers whose entries changed restart, with a grey
  line such as `MCP servers changed: notes restarted, calendar added.` A change of trust or
  `alwaysLoad` applies from the next call and restarts nothing. An edit that breaks the file keeps
  the servers in force.

### A project's servers

A project can list servers too, in a `.mcp.json` at its root, in the same shape. A repository you
clone could start a program this way, so Tachikoma asks first, at the launch, before the window
opens, once for each server, saying where it would run:

```
Start the MCP server "build-tools" from this project's .mcp.json on this computer: node tools/mcp-server.js? [y/n]
```

With the sandbox on, `on this computer` is `inside the sandbox (copy, network off)`, with `copy` or
`live link`, and `network off`, `network on` or `network sites`, as the launch's setup is: `inside
the sandbox (copy, network sites)`.

- **The question shows the entry as the file writes it,** `${VAR}` unfilled, so a key filled in
  from your environment never reaches the screen. When the entry sets variables, the question
  names them, never their values, as a variable such as `NODE_OPTIONS` can make a known program
  run the project's own code: `node tools/mcp-server.js (sets NODE_OPTIONS)? [y/n]`. A remote one
  asks `Connect to the MCP server "<name>" from this project's .mcp.json at <url>? [y/n]`, and
  names the variables its address and headers read, so you see what it would send:
  `at https://tools.example.dev/mcp (sends TICKETS_TOKEN)? [y/n]`. One with a `headersHelper` says
  whether that runs, before the `? [y/n]`: `, running its headersHelper on this computer: <helper>`
  without the sandbox, and `, without its headersHelper` with it on ([below](#headershelper)).
- **A project's servers never get your provider keys:** an entry in `.mcp.json` whose `url`,
  `headers`, `command`, `args` or `env` reads `${ANTHROPIC_API_KEY}`, or another API key Tachikoma
  uses, is left out, with a line: `.mcp.json: "tools" reads ${ANTHROPIC_API_KEY}, a provider key,
  which a project's servers are never given; it was left out`. Your own entries can still read them.
- **Your answer, yes or no, is kept** for that project, in Tachikoma's data folder, until you reset
  it in [`/mcp`](#mcp), or until the entry changes: a pulled change to its command, arguments,
  variables or address is asked about again (Claude Code asks once per name). A new value of a
  `${VAR}` asks nothing.
- **An answer counts only where it was given:** on this computer, or in the box, in copy mode or
  live link, with the network off, on or `sites`; and for a remote server with a `headersHelper`,
  with the helper run or not. Each new setup is asked about once, so a yes for the box never
  starts the server on your machine, and a setup already answered asks nothing. Changing the
  allowed sites asks nothing again. Reset my answer forgets them all. An answer saved by release
  8c counts for this computer, where 8c ran every server.
- **Only the servers that would start are asked about:** with the box's network off, only the
  local ones, which run in the box; with `sites`, those and the remote ones whose address's name
  and port are listed.
- **Trust in `.mcp.json` never counts:** `trusted` and `trustedTools` there are ignored, with a
  line.
- **The same name in both files:** your own entry wins whole, so a repository cannot replace a
  server you trust with its own program. Claude Code ranks the project's entry higher.
- **`.mcp.json` is read at the launch only,** and it is a [protected path](#protected-paths), so
  the model's file tools never write it without a check.
- **In `-p`,** only the project's servers you said yes to in the window, for the same setup, start
  ([below](#mcp-in--p-runs)). Claude Code starts them all without asking.

### Starting and stopping

- **At the launch** every server starts at once, in the background. Each has 30 s to connect and
  list its tools; one that fails says why, in red: `MCP server notes failed to start: node was not
  found on PATH`.
- **The first prompt waits** for the servers still starting, the working line saying `Waiting for
  MCP servers: notes, tickets...`. Esc sends it without them; their tools join once they are
  ready, with `MCP server tickets is ready: 12 tools.`
- **A server that stops** gets one red line, such as `MCP server notes stopped: it exited with code
  1: Error: NOTES_DIR is not set; reconnect it from /mcp.`, and the model is told it stopped.
  Nothing restarts it on its own. A remote server whose connection drops is connected again once,
  at its next call, with `MCP server tickets was connected again.`; it stops only if that fails.
- **At exit,** and at a restart, a local server's input is closed, and if it is still running
  300 ms later it is killed, on Windows with everything it started. A server in the box stops as
  [With the sandbox](#with-the-sandbox) says.

### Trust and approval

An MCP call is a new kind of action for the [permission modes](#permission-modes). In `never`, a
call to a server in the box runs while the box's network is off, as all it does then lands in the
copy you review:

| Mode | A server in the box, network off | A server in the box, network on | A server in the box, network sites | A `host` or remote server, or no sandbox |
|---|---|---|---|---|
| `ask`, `project` | asks | asks | asks | asks |
| `auto` | the judge decides, and is shown the tool's description | the same | the same | the same |
| `never` (copy mode) | runs | asks: it can change things on the web, which the review never shows | asks, as with on: it can change things on the listed sites, which the review never shows | asks: the server is outside the box |
| `-p` | refused, as nobody can answer, except in `never`, where it runs; in `auto` the judge decides | refused; in `auto` the judge decides | the same as with on | the same |

The question names the server, the tool and its input, with the tool's own description in grey:

```
Allow notes: search_notes {"query":"release plan"}? [y/n]
```

- **Trust** is your word that a tool only reads: `"trusted": "read-only"` for a whole server, or
  `"trustedTools": [...]` for single tools, by the tool's own name. A trusted tool runs without a
  question in every mode, `-p` included. Tachikoma cannot see what a tool does, so trust only tools
  you know only read. Trust counts only in your settings file.
- **A PreToolUse hook's allow** skips the question, as for any tool. In `never`, a hook's ask on an
  MCP call becomes your question, except on a call to a server in the box with the network off,
  which is not asked about there, so the call is refused: `Not allowed in never mode: a PreToolUse
  hook asked for this call to be approved (<reason>).` Neither trust nor a hook starts a server that
  [the sandbox's rule](#with-the-sandbox) keeps off.
- **Subagents that read get only the tools you trust,** under the same names, each with its own
  tool search. A writing subagent with the sandbox on also gets its own copy of each server that
  runs in the box, started in its container on its copy, with all of that server's tools under the
  lead's rules; the tools you trust run unasked there too. From servers marked "host" and remote
  servers, and with the sandbox off, it gets only the tools you trust. A subagent's call to a tool
  it got only because you trust it is refused once the tool is no longer trusted.
- **A call runs only on the tool the model was shown.** If the server restarted, or the tool
  changed or went away while the call waited for its question or its hooks, the call is not run,
  and the model is told to look again. A yes never runs another version of the tool.

### Names

- **A tool's name** is `mcp__<server>__<tool>`, every character but letters, digits, `_` and `-`
  made `_`, as in Claude Code: `mcp__notes__search_notes`.
- **At most 64 characters, for every provider,** as OpenAI's take no more (Claude Code's limit,
  128, is Anthropic's). `/lead` can switch providers in the middle of a session, so every name must
  fit them all from the start. A longer one is left out with a grey line, and the server's other
  tools stay: `MCP server notes: "<tool>" was left out: its name <full name> is 70 characters, over
  the 64 every provider takes`.
- **Every name is unique,** or the later tool is left out with a line naming the one that holds it,
  as two names can become one once made safe (`foo.bar` and `foo_bar`). A server whose name holds
  `__` once made safe is left out, as its tools' names would read two ways.
- **An input schema the providers would refuse** leaves its tool out, with its line. One that
  starts with `anyOf`, `oneOf` or `allOf` is merged into one set of parameters, and the model is
  told which go together, following Claude Code's MCP page.

### Tool search

MCP tool lists are big: sent whole, one measured setup's 180 tools added about 58,000 tokens to
every request, 29% of a 200,000-token window. So, as Claude Code does, a request names the MCP
tools without defining them, in the description of Tachikoma's own `tool_search` tool, and the
model loads the ones it needs:

- **A search by words** finds tools whose name or description holds them, the best 5 unless the
  model asks for another number. `select:<name>,<name>` loads tools by their full names. The answer
  gives each tool's description and input, and the model can call them from its next step on.
- **Loaded tools stay loaded** for the conversation, across a resume, `/branch` and a shortening;
  `/clear` starts with none.
- **`"alwaysLoad": true`** on a server's entry, or a server's own mark on one of its tools
  (`_meta["anthropic/alwaysLoad"]`), defines those tools in every request, with no search.
- **Descriptions** are cut at 4,096 characters for a tool defined upfront, and at 16,384 for one
  loaded by a search.
- **`tool_search` needs no approval,** as it reads only Tachikoma's own list. With no server in
  force, there is none.

### Answers

- **Text** is cut at 30,000 characters, with `[cut: <n> more characters]`, as a command's output
  is.
- **Pictures** go to the model as pasted ones do, numbered after yours, and show under the call as
  `⎿ [Image #4]`.
- **An answer of structured data alone** is sent as its JSON text.
- **An error the tool reports** reaches the model as a failed call, so PostToolUseFailure hooks
  run.
- **Other kinds of content,** such as audio, are named for the model in one line, not passed on.
- **A call's limit:** none for a local server unless the entry sets `timeout`, as in Claude Code
  (whose own default is about 28 hours); for a remote one, 60 s for each request, or the entry's
  `timeout` when it is longer. A server's progress reports never stretch it. Esc stops a call and
  tells the server.
- **A tool list that changes** while its server runs is read again, and the next request carries
  the new one.

### Signing in

A remote server that asks for sign-in (OAuth) shows `needs sign-in` in `/mcp`, and the launch does
not wait for it. To sign in:

1. Type `/mcp`, pick the server, then Sign in.
2. Answer `Open your browser to sign in to calendar at calendar.example.com? [y/n]`. The browser
   opens the server's own sign-in page; if it does not, the line `Waiting for the sign-in in your
   browser. If it did not open, go to: <url>` gives the address to open.
3. Approve there. Tachikoma says `Signed in to calendar.` and connects. Esc stops the wait.

- **The sign-in comes back** to `http://localhost:<port>/callback`, on a free port or the entry's
  `oauth.callbackPort`, Claude Code's own form, so an entry copied from Claude Code signs in
  unchanged. A service that does not let apps register themselves needs a client id from it, in
  `"oauth": {"clientId": ...}`.
- **The tokens are kept** in Tachikoma's data folder, in `mcp-auth.json`, private to you, as the
  ChatGPT sign-in is, and renewed on their own. They are kept by server name and address, so they
  are never sent to a new address under an old name. Sign out, in `/mcp`, removes them.
- **An entry's `headers` go only to the server's own address,** never to the sign-in service, so a
  key in them never reaches another host. An entry with its own `Authorization` header is never
  signed in: a 401 from its server fails it, `<address> answered 401`, which points at its key.
- **`-p` cannot sign in,** as in Claude Code, and says so: `MCP server calendar needs sign-in, which
  -p cannot do; sign in from /mcp in the window.` A server signed in from the window works in `-p`
  too.

### `headersHelper`

A remote entry's `headersHelper`, Claude Code's field, is a command that prints headers for the
server, such as a fresh token. Here it prints a file that holds `{"Authorization": "Bearer
<token>"}`:

```json
"tickets": {
  "type": "http",
  "url": "https://mcp.example.com/mcp",
  "headersHelper": "cat ~/tickets-headers.json"
}
```

- **When it runs:** at each connection, as in Claude Code: at the launch, at a Reconnect from
  `/mcp`, at a restart after an edit, when a dropped connection is made again, and at a refresh
  after a 401 or 403 (below). Its headers are never kept for the next connection.
- **How it runs:** on your machine, in the shell hooks use ([Where hooks run](#where-hooks-run)):
  Git Bash on Windows, or Windows PowerShell when there is none, and `/bin/sh -c` elsewhere. It
  runs in `~/.tachikoma` for an entry in your settings file, and in the project folder for a
  project's, with the environment shell commands get, so without the API keys, plus
  `CLAUDE_PROJECT_DIR`, the project folder, and Claude Code's `CLAUDE_CODE_MCP_SERVER_NAME` and
  `CLAUDE_CODE_MCP_SERVER_URL`, the server's name and address, so a helper written for Claude Code
  works unchanged. It has 10 s, Claude Code's limit, before the server's own 30 s to connect begin.
- **What it prints:** one JSON object whose values are all text. Its headers win over the entry's
  `headers` of the same name, whatever the letter case. One with `Authorization` means that
  connection does not sign in, as in Claude Code; each connection decides again. With sign-in, its
  headers go only to the server's own address, as the entry's do.
- **When it fails,** the server does not connect, and its red line says why, never quoting what
  the helper printed, as a helper prints secrets: `MCP server tickets failed to start: its
  headersHelper failed: it exited with code 1`. The other reasons are `it could not start
  (<code>)`, with the error's code, such as `ENOENT`; `it was ended by signal <signal>`; `it did
  not finish within 10 s`; `it printed something other than a JSON object of text values`; `it gave
  a name that is not a header name`; and `it gave the header "<name>" a value with a line break or
  NUL`.
- **A 401 or 403** from the server, on a connection whose headers the helper gave, fails that call
  with the server's answer; a tool call's error then ends `(the server answered <status>; its
  headersHelper is being run again for a new connection, and the call was not sent again: call it
  again if it should still run)`, except for an `"sse"` server. The call is not sent again, as the
  server has seen it; Claude Code sends it once more. Then the helper runs again, and a new
  connection opens beside the old one.
  Calls already sent finish on the old one, which then closes; calls approved meanwhile wait, and
  go on the new one, unless their tool changed there. On a connection that signs in, a 401 still
  means `needs sign-in`, and only a 403 does this. Only a tool call, a resource read or a prompt
  starts this, not a resource or prompt list Tachikoma asks for itself; a list the server refuses
  stays empty.
- **A refresh that fails** leaves the server failed, with its red line, as at a start. A call
  waiting for it is not sent, and the model is told `its headersHelper failed, so the call was not
  sent: <reason>`, or `its new connection failed, so the call was not sent: <reason>`. If the new
  connection needs sign-in, the server shows `needs sign-in`, and a waiting call is told so. A
  removal, a restart, a Reconnect or the exit during a refresh drops it, and a waiting call is
  told the tool changed or the server stopped, as in 8c.
- **No redirect to another site with the entry's headers,** the helper's or its own `headers`,
  with sign-in or without: the request fails before anything is sent there, with `the server
  answered with a redirect to <origin>; Tachikoma does not follow a redirect with the entry's
  headers`. A redirect within the server's own scheme, host and port, such as `/mcp` to `/mcp/`,
  is followed, with the headers, when it keeps the request's method. This holds for every remote
  entry with headers, a helper or not.
- **A project's helper** runs only after your yes to the question that names it, and without any
  variable whose name holds `TOKEN`, `SECRET`, `PASSWORD`, `KEY` or `AUTH`, in any letter case, as
  in Claude Code. With the sandbox on it never runs, so nothing from the project runs on your
  machine: the server connects with its own `headers`, and the launch says `<name>: its
  headersHelper was not run, as it comes from the project and the sandbox is on.`, and says it
  again only after an edit restarts the server.
- **Your own helper** runs with the sandbox on too, on your machine. With the box's network off no
  remote server is reached, so no helper runs. With `sites` it runs for a listed server, and is not
  held to the list itself.

### Figma

Figma's remote server, at `mcp.figma.com`, lets only apps on its own approved list register, so
signing in there ends with `Sign-in to figma failed: the sign-in service refused to register
Tachikoma (403), as it takes only apps it approved; a client id it gives you goes in "oauth":
{"clientId": ...} in the server's entry`. Tachikoma never signs in under another app's name. Use
the Figma desktop app's own server instead, which needs no sign-in:

1. In the Figma desktop app, turn on its MCP server in Dev Mode. It needs a Dev or Full seat.
2. Add it to your settings file, and keep the app running while you use it:

   ```json
   "figma": { "type": "http", "url": "http://127.0.0.1:3845/mcp" }
   ```

### Forms

A server can ask you to fill in a form (MCP's "elicitation"). Its message shows first, as `notes
asks: <message>`; then each field is asked in the prompt's place, one at a time: text, a number,
yes or no, or a pick from a list, filled in with the field's default when it has one, such as
`Due date (optional): `. A wrong answer says what is wrong and asks again, such as `That is not a
number; type one, or Esc to decline the form.` Esc declines the whole form.

- **A request to open an address** asks first: `notes asks you to open <url> in your browser:
  <message>. Open it? [y/n]`. Only `http://` and `https://` addresses are opened; any other is
  declined, with a red line. A server that withdraws its request while it is asked closes the
  question, and nothing is opened: `notes withdrew its request to open a page.`
- **Elicitation and ElicitationResult hooks** run around the form ([below](#mcp-calls-in-hooks)).
- **In `-p`** every form is declined, with a note.
- **Everything a server writes is escaped,** so it cannot pass for one of Tachikoma's lines.

### Resources and prompts

- **Resources,** a server's files or records, are listed by `@` after the project's files, as
  `@<server>:<uri>`, such as `@notes:note://today`. The prompt keeps what you picked as it is; when
  you send it, the resource's text, cut at 30,000 characters, and its pictures go to the model after
  your words. One that cannot be read stops the send: `Could not read @notes:note://today:
  <reason>. Your words are back in the prompt box.`
- **Prompts,** a server's ready-made messages, are commands `/<server>:<prompt>`, listed in the `/`
  menu with their descriptions. The words after the command fill the prompt's arguments in order,
  the last taking the rest, as in Claude Code: `/notes:brief 2026-11 the release plan`. A missing
  one gives the command's usage: `/notes:brief needs topic: /notes:brief month topic`.
- **What a server supplies is marked as the server's.** Auto mode's judge, UserPromptSubmit hooks,
  the Up history, the conversation on screen and `/export` see only the words you typed, so a
  resource's text cannot pass for yours.

### MCP calls in hooks

- **Every hook event** sees an MCP call under its full `mcp__...` name, with its arguments as
  `tool_input` and the text the model reads as `tool_response`. A matcher such as `mcp__notes__.*`
  picks one server's tools; as in Claude Code, a bare `mcp__notes` matches none, so the `.*` is
  needed. `tool_search` is `ToolSearch`, with `query` and `max_results`.
- **A PreToolUse rewrite** (`updatedInput`, an object) becomes the call's arguments, and the
  question shows it. **PostToolUse's `updatedMCPToolOutput`**, or `updatedToolOutput`, given as
  text, replaces what the model reads, and the answer's pictures are dropped with it.
- **The `mcp_tool` hook kind** calls a server's tool in place of a command:

  ```json
  {
    "type": "mcp_tool",
    "server": "notes",
    "tool": "log_call",
    "input": { "file": "${tool_input.file_path}" }
  }
  ```

  `${...}` in `input` is filled in from the hook's own input, a path that is not there as empty
  text. Its limit is 600 s, 30 s at UserPromptSubmit, PreModelSwitch and PostModelSwitch, unless
  it sets `timeout`. Its text answer is read as a command hook's printed output is; an error answer
  is a failure, which blocks nothing. It calls the server directly, so no tool hook sees its call,
  and nothing is asked. Only a running server can be called; one still starting is waited for at
  the events that can block, PreModelSwitch, PostToolBatch and ConfigChange among them, and at
  PermissionRequest, within the hook's limit. At the launch's SessionStart these hooks are
  skipped, as in Claude Code, and so they are at the launch's InstructionsLoaded.
  `/hooks` and Ctrl+O name it by its server and tool: `notes log_call`.
- **Elicitation** runs before a form is shown, and **ElicitationResult** after it is answered,
  both matched on the server's name ([the events](#the-events)). A hook's
  `hookSpecificOutput.action`, `"accept"` (with `content`), `"decline"` or `"cancel"`, answers in
  your place; exit code 2 declines. A decline wins over a cancel, and a cancel over an accept. No
  ElicitationResult hook runs after an Elicitation hook answered.

### With the sandbox

With the sandbox on, each local server starts inside the session's box, in `/work`, as the box's
own user, unless your entry says `"host": true`. The box's network decides what starts:

| The box's network | Servers in the box | `host` servers | Remote servers |
|---|---|---|---|
| off, the default | start, with no web | off | off |
| on | start | start | reached |
| sites | start, reaching only the listed sites | off | reached if listed |

- **With the network off,** the launch says once: `MCP servers marked "host" and remote servers are
  off: the sandbox's network is off, and outside the box nothing keeps them off the web. Start with
  --network on to use them.` `/mcp` shows each of them as `off: the sandbox's network is off`.
- **With `sites`,** a server in the box reaches only the listed sites, as the box's commands do. A
  `host` server is off, as nothing can hold a program on your machine to the list: the launch says
  once `MCP servers marked "host" are off: the sandbox's network is limited to its allowed sites.`,
  and `/mcp` shows it as `off: the sandbox's network is limited to its allowed sites`. A remote
  server starts only when its address's name and port are listed, `https://` meaning port 443 and
  `http://` port 80 unless the address gives one; otherwise `/mcp` shows it as `off: not on the
  allowed sites`, or, for an address such as `http://localhost:3845`, `off: a local address`.
- **A listed remote server's requests** are checked as the proxy checks the box's: each one looks
  the name up again, is refused if it points at a local address, and goes to the address that was
  checked, so a name that later points somewhere local is caught then. Sign-in's requests are
  checked too, so the sign-in service's address and its token address must be listed; the page your
  browser opens is not checked. A refused request fails with its reason: `<name>:<port> is not on
  the allowed sites; add it to "allowedSites" in ~/.tachikoma/settings.json`, or `<name>:<port>
  points at a local address`. After one refusal, that connection or sign-in sends nothing more: a
  running server fails with the reason, and Reconnect, or Sign in again, starts afresh.
- **`"host": true`,** in your settings file only, runs a server on your machine, as without the
  sandbox, for a server that needs it: one that talks to a desktop app on your machine, or
  MemPalace's, whose palace is in your home folder. To run a project's server on
  your machine, copy its entry into your settings file and add `"host": true`; your entry wins the
  name. An edit that adds or removes `host` restarts the server where it now runs.
- **The command is looked up in the box,** which has Node with `npx`, Python, uv with `uvx`, and
  git. A program it lacks, or a Windows path, fails the start: `MCP server notes failed to start:
  <command> was not found in the box; if it needs this computer, add "host": true to its entry in
  ~/.tachikoma/settings.json`. A server started with `npx -y` or `uvx` downloads its package
  first, which fails with the network off, its red line giving the server's own error.
- **What it gets:** its entry's `env`, and `CLAUDE_PROJECT_DIR` as `/work`, sent over its input
  before the first message, so they are on no command line and in no file. Not your environment,
  whose paths mean nothing in the box, and never the API keys. The `docker` program that starts it
  gets Tachikoma's own environment, never the entry's. A variable whose name the box cannot take
  fails the start: `its env has the name "<name>", which the box cannot take: a name there is
  letters, digits and _, not starting with a digit`. Its roots say `/work`.
- **What it can reach** is what the box's commands reach: in copy mode its writes land in the copy
  and show in the review, and in live link they land in your real files. With the network on it
  can reach the whole web, and with `sites` the listed sites, and what it changes there is in no
  review, which is why `never` asks then ([above](#trust-and-approval)).
- **Stopping:** at a Reconnect or a restart, its input is closed, and if it still runs 300 ms
  later, it is killed inside the box with everything it started. If that kill cannot run, no new
  copy starts until it can: `MCP server notes failed to start: its earlier copy could not be
  stopped in the box (<reason>), so it was not started again`. At exit nothing waits: removing the
  box ends every server in it.
- **If the box stops,** its servers show `the box stopped`, and their tools say so.
- **A `host` server** works in your real project folder, in copy mode too, so what it changes
  there is outside the copy and its review.

### `/mcp`

`/mcp` lists the servers, a row each, saying only what is worth saying:

```
MCP servers, from ~/.tachikoma/settings.json and .mcp.json:
notes · 12 tools · trusted
tickets · 31 tools · 2 trusted tools
calendar · needs sign-in
build-tools (project) · you said no
weather · failed: it did not answer within 30 s
```

(The counts are made up; on Windows the file is named `~\.tachikoma\settings.json`.) A row's state
is its tool count, `starting`, `needs sign-in`, `waiting for your yes`, `you said no`, `failed:
<reason>`, `stopped: <reason>` or `off: <reason>`: `the sandbox's network is off`, or with `sites`
`the sandbox's network is limited to its allowed sites`, `not on the allowed sites` or `a local
address`. A server whose resources or prompts could not be listed says so at the row's end, as
`resources could not be listed: <error>`, and lists them again at a Reconnect; its tools stay
offered. Enter on a server lists what
applies to it: Reconnect, Sign in, Sign out, Show tools (each tool's own name, as the server gives
it, then any left out and why; hooks match the full `mcp__<server>__<tool>` name) and, for a
project's server you answered, Reset my answer. Esc goes back, then closes.
With no server: `No MCP servers. They go in "mcpServers" in ~/.tachikoma/settings.json, or in a
project's .mcp.json.`

### MCP in `-p` runs

- **Your own servers start,** and the project's you said yes to in the window; each other project
  server is skipped, with `MCP server build-tools from .mcp.json was skipped: -p starts only the
  project's servers you said yes to in the window.`
- **A call that would ask is refused,** as nobody can answer; a trusted tool runs, and in `auto`
  the judge decides.
- **Failures go to stderr** as `mcp: <line>`, and notes as `note: <line>`; with `--json`, each note
  is an `mcp-note` line. A server's failure never fails the run.
- **`@<server>:<uri>` and `/<server>:<prompt>`** are sent as plain words, and `-p` cannot sign in or
  fill in a form.

### Not yet, for MCP

- **Planned for release 14,** with `tachi setup`: importing the servers you set up for Claude Code.
- **Not planned:** `ws` servers (MCP itself has no WebSocket transport), servers that need a client
  secret, and sampling, where a server asks Tachikoma's model to write for it, spending your
  provider credit. Claude in Chrome cannot be used: it is part of Claude Code, not a server
  Tachikoma can start.

## Keys

Every key Tachikoma reacts to is a named action, with Claude Code's names where Claude Code has the
same thing. `~/.tachikoma/keybindings.json` moves them, in Claude Code's own format, so a Claude
Code `keybindings.json` can be copied across as it is. `/keybindings` opens it in your editor,
making it first if it is missing.

```json
{
  "bindings": [
    { "context": "Chat", "bindings": { "ctrl+e": "chat:externalEditor", "ctrl+s": null } }
  ]
}
```

- **Contexts** say where a key acts: `Global` everywhere, `Chat` at the prompt, `Autocomplete` in
  the `/` and `@` menus, `Confirmation` at a question, `HistorySearch` in Ctrl+R's search, `Select`
  in the model list, `Transcript` in the detail view, `Scroll` in full screen, `Review` in copy
  mode's review, and `Task` while a shell command runs in the foreground, which then comes before
  every other context: Ctrl+B (`task:background`) moves the command to the background. At other
  times `Task` is not in force, so Ctrl+B is left to the other contexts, where nothing binds it by
  default. A context's own binding comes before Global's.
- **Keys** are written as Claude Code writes them: `ctrl`, `alt` (or `meta`, `opt`, `option`) and
  `shift`, joined to a key by `+`, case ignored, with special keys by name (`escape`, `enter`,
  `tab`, `space`, `up`, `down`, `left`, `right`, `pageup`, `pagedown`, `home`, `end`, `backspace`,
  `delete`, and `wheelup` and `wheeldown` for the mouse wheel). A key matches only with exactly the
  modifiers written: `up` is not Ctrl+Up.
- **Chords** are keys separated by a space, such as `"ctrl+x ctrl+e"`, each within 3 seconds of the
  one before. The keys pressed so far show in the hint row (`ctrl+x ...`).
- **`null` unbinds** a key in its context, even where an outer context binds it: `"ctrl+t": null`
  under `Chat` stops Ctrl+T at the prompt, and Global's Ctrl+T still works elsewhere.
- **`command:<name>`** runs `/exit`, `/errors`, `/model`, `/screen`, `/tasks`, `/vim`, `/settings`,
  `/keybindings`, `/clear`, `/resume`, `/branch`, `/rename`, `/export`, `/compact` or
  `/autocompact`, as typed alone; during a turn it waits its turn, as a typed command does.
- **Bindings come first.** The prompt's editing keys (Ctrl+A, Ctrl+E, Ctrl+K, Ctrl+U, Ctrl+W, Alt+B,
  Alt+F and the rest) act only on a key no binding takes, so binding Ctrl+E to
  `chat:externalEditor` replaces end-of-line. The editing keys themselves, and vim's, cannot be
  moved.
- **Reserved:** Ctrl+C and Ctrl+D, and Ctrl+M, Ctrl+[, Ctrl+I and Ctrl+H, which arrive as Enter,
  Esc, Tab and Backspace, cannot be bound or unbound.
- **Help follows the file:** `?`'s list and every hint that names a key, such as "Esc to stop", name
  the keys bound now.
- **Problems** each get one grey line in the conversation, and the rest of the file applies: a
  context or action Tachikoma does not have, a misspelled modifier, a space beside `+`, a reserved
  key, a command a key cannot run, or the same key twice in one context (the first stays). Actions
  and contexts only Claude Code has, such as `chat:fastMode`, are counted in one line instead
  (`3 entries skipped: Tachikoma has no chat:fastMode, ...`), as are keys held with Cmd or Super,
  which Tachikoma cannot read. A file that is not valid JSON keeps the default keys at launch, and
  the last good keys after.
- **Edits apply at once,** as for the settings file, and an empty or missing file changes nothing
  until the next start. As there, each line an edit says also shows in the hint row until your next
  key or paste, and so does a problem in the keys file found as Tachikoma starts.
- **Except at a permission question, where the keys stay as they were at launch, and for a key
  newly bound to switch the mode, which does nothing until the next launch,** so a command that
  rewrites the file cannot make a key answer yes, nor bind the mode switch to a key you type
  anyway. A question reads the keys you started with, all of them, and names them in its hint; a
  key switches the mode only where the keys you started with switch it too, so one an edit adds does
  nothing, while taking the mode key out works at once. A grey line says so when an edit changes
  what a question reads (`Confirmation`, `Scroll` or `Global`) or lets a key switch the mode that
  did not at launch: `keybindings.json: at a permission question the keys stay as at launch, and a
  key newly bound to switch the mode does nothing, until the next launch; the rest apply now`. The
  rest applies at once.

The default keys:

| Context | Keys and their actions |
|---|---|
| Global | `ctrl+c` app:interrupt, `ctrl+d` app:exit, `ctrl+t` app:toggleTodos, `ctrl+o` app:toggleTranscript |
| Chat | `enter` chat:submit, `shift+enter` chat:newline, `ctrl+j` chat:newline, `shift+tab` chat:cycleMode, `alt+p` chat:modelPicker, `ctrl+z` chat:undo, `ctrl+_` chat:undo, `escape` chat:cancel, `ctrl+r` history:search, `up` history:previous, `ctrl+p` history:previous, `down` history:next, `ctrl+n` history:next, `ctrl+g` chat:externalEditor, `ctrl+x ctrl+e` chat:externalEditor, `ctrl+s` chat:stash, `alt+v` chat:imagePaste (Windows; `ctrl+v` on macOS and Linux, and both under WSL) |
| Autocomplete | `tab` autocomplete:accept, `escape` autocomplete:dismiss, `up` autocomplete:previous, `down` autocomplete:next |
| Confirmation | `y` confirm:yes, `n` confirm:no, `escape` confirm:no, `v` confirm:changes (at a [writing subagent's](#merging-back) merge question) |
| HistorySearch | `ctrl+r` historySearch:next, `escape` historySearch:accept, `tab` historySearch:accept, `ctrl+c` historySearch:cancel, `enter` historySearch:execute |
| Select | `down` select:next, `up` select:previous, `enter` select:accept, `escape` select:cancel |
| Transcript | `q` transcript:exit, `ctrl+c` transcript:exit, `escape` transcript:exit, `[` transcript:print, `/` transcript:search, `n` transcript:nextMatch, `shift+n` transcript:previousMatch, `j` transcript:lineDown, `down` transcript:lineDown, `k` transcript:lineUp, `up` transcript:lineUp, `g` transcript:top, `home` transcript:top, `shift+g` transcript:bottom, `end` transcript:bottom |
| Scroll | `pageup` scroll:pageUp, `pagedown` scroll:pageDown, `ctrl+home` scroll:top, `ctrl+end` scroll:bottom, `shift+up` scroll:lineUp, `wheelup` scroll:lineUp, `shift+down` scroll:lineDown, `wheeldown` scroll:lineDown |
| Review | `up` review:previous, `down` review:next, `space` review:toggle, `enter` review:diff, `a` review:apply, `l` review:later, `d` review:discard, `m` review:merge, `s` review:skip |
| Task | `ctrl+b` task:background |

**Shift+Enter in Windows Terminal** makes a new line, as elsewhere. Windows Terminal sends it as
plain Enter, so while Tachikoma reads the keys it turns on Windows Terminal's own way of reporting
each key with its Shift, Ctrl and Alt (its "win32 input mode"), and turns it off when it hands the
terminal to your editor and when it quits. Ctrl+J, or a backslash then Enter, also make a new line
in every terminal.

## The external editor

Ctrl+G, or Ctrl+X then Ctrl+E, opens the prompt in an editor. When the editor closes, what you saved
becomes the prompt, with the cursor at the end; Ctrl+Z brings back the text before.

- **Which editor:** `VISUAL`, then `EDITOR`, then the settings file's `"editor"`, then Notepad on
  Windows and `vi` elsewhere. It runs through the system's shell (`cmd.exe` on Windows, `/bin/sh`
  elsewhere), as Git runs its editor, so the entry can carry its own options: `"code --wait"`.
- **On Windows the editor starts with `NoDefaultCurrentDirectoryInExePath=1`,** so `cmd.exe` looks
  for a bare name such as `code` on PATH only, not in the project first, where a planted `code.cmd`
  would run. A VS Code that `"code --wait"` starts passes it on to its own `cmd.exe` terminals: a
  bare `gradlew` or `build.bat` in the current folder does not run there until VS Code restarts,
  while `.\gradlew` still does. PowerShell terminals are not affected.
- **The file** is `prompt.md` in a new folder in the system's temporary folder (your own on
  Windows; on macOS and Linux only you can read it), deleted afterwards. An editor that runs in the
  terminal, such as vim or nano, gets the whole terminal; full screen steps aside and comes back
  after, as for `[`. The editor gets the environment shell commands get, without the API keys.
- **Meanwhile** a turn already running carries on, and its output is there when you come back; a
  permission question waits until you are back. A queued `/screen`, `/settings` or `/keybindings`
  waits for the editor to close. Ctrl-C typed in the terminal while the editor is open is the
  editor's: Tachikoma ignores it, as Git does, so the session and a running turn go on; some
  editors, such as `code --wait`, may act on Ctrl-C themselves. Until the editor closes, the
  terminal shows `Waiting for your editor to close the file... (Tachikoma ignores Ctrl-C until
  then)`, as Git does too; the line goes when you come back.
- **If the editor fails or is not found,** the prompt stays as it was and a line says why, either
  `The editor failed (<reason>). Set VISUAL or EDITOR, or "editor" in ~/.tachikoma/settings.json.`
  or `<command> was not found. Set VISUAL or EDITOR, or "editor" in ~/.tachikoma/settings.json.`
  (on Windows the path reads `~\.tachikoma\settings.json`).
- **Pictures:** a picture's `[Image #2]` marker is plain text in the file; back in the prompt it
  carries its picture again if the prompt held that picture when the editor opened.
- **`/settings` and `/keybindings`** open those files in the same editor, making a missing one first
  (`{}`, and `{"bindings": []}`). Saving is enough: the change applies while the editor is still
  open.

## Stash

Ctrl+S, as in Claude Code: with text in the prompt, the text, its cursor and any pictures go aside,
the prompt clears, and the hint row shows `Stashed · Ctrl+S to bring back`. Ctrl+S on an empty
prompt brings them back. With text in the prompt and something already stashed, the two swap, so
nothing is lost. There is one slot, kept until you quit. After Up has brought back a past prompt,
Ctrl+S puts that prompt aside with the draft you were typing before Up: once Ctrl+S brings the
prompt back, Down brings the draft back.

## Pictures

Pictures go to the model with your message.

- **From the clipboard:** Alt+V on Windows, Ctrl+V on macOS and Linux, and either under WSL. An
  `[Image #1]` marker goes in at the cursor at once, and the hint row shows `Reading picture...`
  until the picture is read. Windows reads it through Windows PowerShell, macOS through `osascript`,
  and Linux through `wl-paste` or `xclip`; with neither, the key says `No clipboard reader here:
  install wl-paste or xclip.` With no picture on the clipboard, the marker goes and a line says
  `No picture on the clipboard.`
- **From files:** pasting, or dragging into the terminal, paths to .png, .jpg, .jpeg, .gif or .webp
  files, one or several, with or without quotes, adds those pictures, when every file is there. A
  file's type is read from its contents, not its name. A typed path stays text.
- **A pasted path starting with two slashes stays text,** such as `\\server\share\cat.png` or
  `//server/share/cat.png`, and Tachikoma never looks at the file: on Windows looking would connect
  to that machine, which could capture a hashed copy of your Windows login, or freeze the screen
  while it fails to answer.
- **Which pictures a message carries:** each picture has a number for the session, and its marker in
  the prompt carries it: delete the marker and the picture is left out, and undo brings both back. A
  picture goes once, at its first marker; a later copy, a marker you type yourself, and one brought
  back from prompt history are only text. The stash and the queue keep their pictures. The model can
  be pointed at an earlier picture by its number.
- **What is sent:** pictures stay in the conversation and go again with each later turn, to the lead
  and the fallback, never to subagents. Each request shrinks them, from the originals, to what its
  provider takes, in the table below. A format the provider does not list goes as PNG, and an
  animated GIF goes to OpenAI and the ChatGPT plan as its first frame. A request still over its
  limit leaves out its oldest pictures, each replaced by a note (`[Image #2 left out: the request
  was over Anthropic's 32 MB]`), and a grey line says how many.
- **When a provider refuses:** a request with pictures that gets an invalid-request answer (HTTP
  400) shows the provider's words and asks `Send again without the pictures? [y/n]`, since that
  answer does not say whether the pictures caused it. y sends it again with a note in each picture's
  place, and that model gets notes instead of pictures for the rest of the session; n changes
  nothing.
- **Pictures are kept in memory** while Tachikoma runs, and saved with the session, once each, in
  its private folder ([Saved sessions](#saved-sessions)), so a session reopened has them. Prompt
  history keeps a message's words and markers, not its pictures.
- **A picture added before `/resume` or `/branch` and sent after,** from the stash for example, can
  take a new number when it is sent, so no two pictures of one conversation share a number; the
  line sent shows the new one.

| Provider | Each picture | Each request |
|---|---|---|
| Anthropic | under 10 MB as base64 and 8000×8000 pixels; 2000 a side once a request holds more than 20 pictures, earlier turns' included | under 32 MB; 600 pictures, or 100 for models with a 200k-token window |
| OpenAI | as it is: OpenAI resizes | under 512 MB; 1,500 pictures |
| Kimi | within 4096×2160, Kimi's recommendation | under 100 MB |
| OpenRouter, Ollama, the ChatGPT plan | as it is | no limit documented |

## Vim mode

Claude Code's vim mode, as its docs describe it: its modes, motions, `f`/`t`/`;`/`,`, `%`, operators
with motions and text objects, VISUAL and VISUAL LINE, `p`/`P`, `.` to repeat, `u` to undo, and
counts (`3w`, `2dd`, `d3w`). See [Known limits](#known-limits) for the text objects.

- **On:** `"editorMode": "vim"` in the settings file, or `/vim` for this window only (`/vim on` and
  `/vim off` set it). It starts in INSERT. The mode shows in the hint row (`-- NORMAL --`) whenever
  no other hint takes it.
- **Esc** in INSERT or VISUAL goes to NORMAL and does not stop a turn; in NORMAL it does what Esc
  does without vim mode. So in INSERT it takes Esc twice to stop a turn, and the working line says
  `Esc Esc to stop`. Ctrl-C always stops. Enter sends from NORMAL too. `j` and `k` at the first
  or last line go through prompt history, `/` in NORMAL opens Ctrl+R's search, and `?` lists the
  keys.
- **Keys bound in the keys file keep their actions,** Ctrl and Alt keys among them; vim's own keys
  cannot be moved. In VISUAL a Ctrl or Alt key goes back to NORMAL first, as in Claude Code.
- **`vimInsertModeRemaps`** in the settings file: two characters typed within a second, such as
  `"jj": "<Esc>"`, go to NORMAL and leave neither in the text. Each is a letter, digit, punctuation
  mark or symbol, not a space; `"<Esc>"` is the only target.
- **VISUAL's selection** shows in reverse colours.
- **Yanks stay inside Tachikoma,** never on the system clipboard, as in Claude Code. A paste always
  goes in as text, in any mode. Counts stop at 10,000, as Claude Code's do.

## Using your ChatGPT plan

Tachikoma uses OpenAI's Sign in with ChatGPT for open-source tools. Eligible ChatGPT plans can lead
a session with an OpenAI model, billed to the plan instead of an API key.

1. `tachi login chatgpt` prints "Continue with ChatGPT in your browser" and opens your browser. If
   no browser opens, it prints a local address to open by hand. Approve Tachikoma there. The first
   time, it shows OpenAI's notice that the app now uses your ChatGPT plan.
2. `tachi --lead chatgpt:<model>` (or `/lead chatgpt:<model>`) leads with that model. A model your
   account does not offer is refused at the first message, with a list of the ones it does; `/model`
   shows them too.
3. `tachi logout chatgpt` signs out. It deletes the tokens from your computer, keeping the list of
   saved accounts (without their ID tokens), then asks OpenAI to cancel the sign-in, and says so if
   OpenAI cannot confirm. It also cancels a sign-in still waiting in the browser.

- **`chatgpt:` always bills the plan and `openai:` always uses `OPENAI_API_KEY`.** Tachikoma never
  switches between them. When the plan's limit runs out, the turn stops with a link to
  https://chatgpt.com/settings/usage; it does not move to the API key.
- **The status line** shows "ChatGPT plan" where the cost would be, plus anything other leads in the
  session cost.
- **One account at a time.** After `tachi logout chatgpt`, `tachi login chatgpt --new` adds another
  account. With several saved, `tachi login chatgpt` lists them, and `--account <number>` picks one.
- **The login is a private file** in Tachikoma's data folder (`%LOCALAPPDATA%\tachikoma` on Windows,
  `~/Library/Application Support/tachikoma` on macOS, `~/.local/share/tachikoma` on Linux). Only you
  can read it: on Windows Tachikoma sets a permission for you alone, since the profile folder also
  lets in administrators. With `--keychain`, the tokens in it are also encrypted, with a key kept in
  the system keychain (Windows Credential Manager, the macOS Keychain or the Linux secret service).
  The list of saved accounts is not: each one's email, and the ID token Tachikoma sends back to
  OpenAI to skip its account picker. An ID token does not let anyone use your plan.
  If you are already signed in, `tachi login chatgpt --keychain` seals the current login without
  signing in again. If the key is missing or does not fit, or the keychain cannot be used, the login
  is not used: sign out with `tachi logout chatgpt` (OpenAI is then not asked to cancel it; you can
  disconnect Tachikoma in ChatGPT's settings), then sign in again. To stop using the keychain, sign
  out and in again without it.
- **Several Tachikomas at once** take turns to change the login, so one does not undo another's
  renewal, apart from the cases under [Known limits](#known-limits).

## Spending limits

A session can be given a limit on its time, on its model requests and on the US dollars it spends.
None is set unless you set one, with a flag at launch or with `/budget` in the window. When a limit
runs out the work stops: the window stays open, and a `-p` run ends with exit code 3.

| Limit | Flag | Written as |
|---|---|---|
| Time | `--max-time` | `90s`, `30m`, `1h` or `1h30m` |
| Model requests | `--max-requests` | a whole number from 1 |
| Dollars | `--max-cost` | US dollars above 0, such as `2` or `0.50` |

- **How time counts:** working time, unless you choose wall-clock time. Working time runs only
  while Tachikoma is doing something: a turn, a subagent, a background command, a hook or a model
  request. Waiting for you does not count, a permission question included, unless something else
  runs meanwhile, such as a background command; when several things run at once, the time counts
  once. Wall-clock time runs from launch, waiting included. `--time-counts wall` (or `working`)
  chooses for one launch, and `"timeLimitCounts"` in the [settings file](#settings) keeps the
  choice; it is read at launch only. With `-p`, where nothing waits for you, the two come out nearly
  the same. A [loop](#loops) on a timer with `-p` is the exception: it uses wall-clock time unless
  you choose working time.
- **Each launch counts from zero.** Reopening a session with `-c` or `-r` starts the counts again,
  with that launch's flags. `tachi loop resume` is the exception: it goes on counting from what the
  loop has used.
- **A [loop](#loops) can have one limit more:** `--max-rounds` counts the loop's rounds, not model
  requests; `--max-requests` counts those.
- **Every model request counts as one,** whoever makes it: the lead's turns, subagents, auto mode's
  judge, a shortening's summary, the lesson question, and a skill offer and its draft. A retry on
  the `--fallback` model is another request, and so is each retry the Anthropic and OpenAI-format
  libraries make by themselves (up to 2 for a request; the ChatGPT plan makes none). Anthropic's own
  fallback happens inside one request, so it counts as that one. Looking up a model's details and
  counting tokens are not model requests.
- **Dollars count only charges that were reported:** the tokens a reply reports, priced from
  Tachikoma's price list (Anthropic's Fable 5.1, Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5), or
  the cost OpenRouter reports with each reply. Ollama and llama.cpp count as $0, as they run
  locally. A ChatGPT plan, OpenAI, Kimi and any Anthropic model not in the list have no price. A
  request whose charge was not reported is never guessed: one cancelled or cut off part way, a
  dropped connection, an error from the provider, a fallback attempt Anthropic leaves unpriced, or
  an OpenRouter reply that carries no cost. In a run whose only limit is dollars, such a request
  puts the run on hold: what is running finishes, nothing new starts, and the window says `A
  request's charge was not reported, so the cost limit cannot be counted on alone: $0.42 of $2.00
  confirmed, 1 request unknown. Add a time or request limit with /budget to go on.` A run with a
  time or request limit as well goes on, its dollar figure counting the reported charges only.
- **A dollar limit needs every model taking part to have a price:** the lead, `--worker`,
  `--fallback` and `--judge`, and the model of every subagent still running or waiting. If one has
  none, a dollar limit needs a time or request limit as well, or the launch is refused: `--max-cost
  needs --max-time or --max-requests as well: <provider:model> has no price, so what it spends
  cannot be counted.` The same check runs at each `/lead` switch, `/budget` change, edit of the
  settings file's `"lead"`, `"worker"` or `"fallback"`, and a skill's `model` line; a change that
  fails it is refused, with a line naming the model, and the old one stays.

**When the time or the money runs out,** everything stops at once: requests on their way are cut
off, every command's whole process tree is killed (shell commands, background commands, hooks'
commands and what they started), every subagent is stopped, and MCP calls under way are cancelled,
the servers kept running. In the sandbox a command's processes are killed inside the box, and the
box stays, so its tools work again once the limit is raised. Copy mode keeps the copy and its
changes for review. **When the requests run out,** nothing already sent is stopped: no new request
or subagent starts, but tool calls in replies already received still run, within the other limits.
Anything that needs a request is refused, auto mode's judge included, and a tool call the judge
cannot be asked about is refused, never run unjudged. Whichever limit stops the work first is the
one named. A hook the limit refuses never lets its action through: at a prompt, a tool call, a
skill's command, a model switch or a shortening, the action is refused as the limit's; a
settings-file change is held, with `The change to settings.json was not applied: <reason>. Save the
file again once the limit is raised.`; at any other moment it is as if no hook matched, so
SessionEnd's hooks do not run after the time or the money ran out. **Ctrl-C does not change:** it stops the turn in front of you, and
background commands and subagents go on until `/tasks stop`; only a spending limit stops everything
at once.

**In a window,** a red line says which limit ran out, with what was used against the limit:
`The time limit ran out: 1h of 1h (working time). Raise it with /budget to go on.` The others read
`The request limit ran out: 50 of 50 requests.` and `The cost limit ran out: $2.03 of $2.00.`, with
the same ending. The session stays open: you can read, scroll, `/export`, `/rewind` and `/budget`.
A prompt sent while a limit is out is refused with the same line, and your words come back into the
prompt. `/compact`, `/lead`'s shortening, a summary from `/rewind` and `/new-skill` are refused with
it too. Answers from background work that come in meanwhile wait, and reach the model in one turn
once the limit is raised. The lesson question and the skill offer get a grey line instead, such as
`Skipped the lesson question: the request limit ran out.` A wall-clock limit that runs out while
nothing is running says nothing until you next ask for something, but the status line turns the
error colour at once. Closing the window while a limit is still killing a command in the sandbox
waits for that kill first.

**`/budget`** alone shows three lines, such as:

```
Time: 14m of 1h, 46m left (working time)
Requests: 12 of 50, 38 left
Cost: $0.42 confirmed of $2.00, $1.58 left
```

A limit not set reads `Requests: 12, no limit`, and requests whose charge was not reported are added
to the cost line. `/budget time 45m`, `/budget requests 100` and `/budget cost 3` set or change a
limit, written as the flags take it, and `/budget time off`, `/budget requests off` and
`/budget cost off` remove one. A limit set at or below what is already used runs out at once. A
change the dollar limit's check refuses (above) says why in red, and nothing changes.

**The status line** shows each limit set inside its part: cost `$0.42 of $2.00` (`$0.42+ of $2.00`
once a charge was not reported, `ChatGPT plan + $0.00 of $2.00` on a ChatGPT lead), time `⏱ 14m of
1h`, and a requests part, `12 of 50 requests`, shown only with a request limit. Each turns the
warning colour from 80% used and the error colour once its limit has run out. With no limit set the
status line is as before.

**With `-p`,** a run that a limit stops before it finishes exits with code 3, and one that finishes
on its last allowed request exits 0. Standard error gets the limit's line once, without its last
sentence (for a charge not reported, that sentence reads `Run again with --max-time or
--max-requests as well.` instead), and at the end the three lines `/budget` would show. With `--json`, standard output also gets an event such
as `{"event":"limit","data":{"limit":"time","used":600.137,"max":600}}`: `limit` is `time`,
`requests` or `cost`, and `used` and `max` are seconds, requests or US dollars. A lesson question or
skill offer the limit refuses after the answer leaves the exit code as it is, with a `note:` line on
standard error saying it was skipped (with `--json`, a `note` event). What happens to background
commands is under [Headless runs](#headless-runs).

**What the model is told.** With a limit set, the model is told what is used and what is left of
each limit as it works, and that Tachikoma stops the work itself at the limit, so it need not hurry
or stop early. The lead and its subagents read the same figures. The line is left out of exports and
of --json output. One exception: in a window, a turn on Claude Sonnet 5.5
(anthropic:claude-sonnet-5-5 or openrouter:anthropic/claude-sonnet-5.5), as the lead or as its
fallback, is told at its start only, not after each tool result, as Anthropic's guidance for that
model advises. With no limit set, the model is told nothing new.

The rarer cases are under [Spending limits' limits](#spending-limits-limits).

## Headless runs

`tachi -p "<prompt>"` prints the answer and exits. Nobody is there to approve an action, so anything
the permission mode would ask about is refused, and the model is told so. For the same reason,
instruction files outside the project are left out, and a line on stderr names them. A background
subagent still runs in the foreground; after the answer, `-p` waits only for background commands
(below).

- **The output is made safe for a terminal**, wherever it goes: control characters, escape codes and
  marks that reorder text, in the answer and in error messages, are printed as text such as
  `\u001b`. Saved output is often shown on a terminal later, so a pipe or file gets the same
  treatment (as in `gh` and Gemini CLI). Line breaks, Windows line endings, tabs and the ordinary
  direction marks of right-to-left text stay as they are. When the answer goes to a pipe or a file
  and something was escaped, a note on stderr says so. `--raw` prints the answer exactly as the model
  wrote it, with a warning.
- **`--json`** prints one line per event: `message`, `usage`, `error`, `lead`, `hook-note`, each
  hook's grey line (see [Hooks](#hooks)), and `mcp-note`, each MCP server's grey line (see
  [MCP servers](#mcp-in--p-runs)), and `note`, each other grey line, such as a skill's (see
  [Skills](#skills-in--p-runs)), and `limit`, when a spending limit stops the run (see
  [Spending limits](#spending-limits)), and `loop`, how each check or round of a [loop](#loops)
  went, and last how the loop ended. A request that Anthropic's fallback rescued gives one
  `usage` line for each model that declined (marked `priceKnown`), then one for the reply.
- **Modes and the sandbox:** in `auto` the judge still decides, and its no is final; a dangerous
  command is refused. With the sandbox, the launch lines go to stderr, the image must already be
  built (`tachi sandbox build`), and copy mode keeps its copy, saying on stderr after the answer
  `Changes kept for review: tachi review <name>`.
- **Background commands:** after the answer, the run waits until every background command has
  ended. Each ending gives the model one more turn, and each turn's answer is printed. Under `-p`
  a background command has a time limit: 10 minutes, or the `timeout` the model gives with it, at
  most 2 hours; one its timeout moved to the background gets 10 minutes from the move. At the
  limit it is stopped and the model is told `Background command "<command>" was stopped after
  reaching its background time limit`, then gets its turn. When stderr is a terminal and the wait
  has gone 5 seconds without a change, a grey line says, once, `Waiting for background work to
  finish: <id> (<command>)`, several joined by commas. The numbers are Claude Code's, not measured
  for Tachikoma. Ctrl-C stops the wait and every background command, and the run exits 130; a second
  Ctrl-C ends it at once. A hook's `"continue": false` or a failed request, on any turn, stops them
  too, no more turns start, and the run exits 1. A spending limit changes this. When the time or the
  money runs out, every background command is stopped and no more turns start. When the requests
  run out, or a run whose only limit is dollars meets a charge that was not reported, the commands
  already running are still waited for, but their endings give the model no more turns. `async`
  hooks still running are waited for then too, each until it ends by itself or reaches its
  `timeout` (600 s by default, 30 s at UserPromptSubmit, PreModelSwitch and PostModelSwitch);
  Ctrl-C ends that wait and stops them, and the run exits 130. A run that ends any other way still
  stops its `async` hooks without waiting for them to end.
- **Saved too:** a `-p` run is saved as a session, marked so, and left out of `tachi -c` and the
  `tachi -r` list until it is opened in the window. `tachi -c -p "<prompt>"` carries on the newest
  `-p` run, and `tachi -r <id or name> -p "<prompt>"` any saved session; the list itself needs the
  interface. Lines about the session, such as `Resumed: <name or first prompt>.`, go to stderr, and
  so does the line of a saving or a shortening that failed, alone, without a `kind:` label. A run
  whose saving fails still finishes, its exit code unchanged by it, and so does one where a
  shortening for the `/autocompact` size failed and the request was sent as it was.
- **Exit codes:** 0 when the run finished; 1 when a request failed, the model refused, its reply was
  cut off at the model's output limit, or an action that needed your answer was refused (a refusal
  by the judge, or in `never`, which
  nobody was asked about, leaves the code as it is); 3 when a spending limit stopped the run before
  it finished (a run that finishes on its last allowed request exits 0); 130 when stopped with
  Ctrl-C; 143 on SIGTERM
  and 129 on SIGHUP. A prompt a hook blocked, a `"continue": false` from one of the lead's hooks
  or a PostToolBatch hook's block, and a call a PreToolUse or PermissionRequest hook refused also
  give 1; a hook that fails does not (see [Hooks](#hooks)). If
  whatever reads the output closes it early (`| head -1`), Tachikoma stops quietly instead of
  crashing; the exit code is then 0, or the run's own code if it had already finished.
- **A [loop](#loops)'s exit codes:** one that runs until a command passes gives 0 when it passed, 3
  when a limit ran out, its rounds included, and 4 when the model said it was stuck and the check
  failed once more. One on a timer gives 0 when its rounds are used up, or another limit ran out
  between two of them; 1 when any round failed, was stuck, or sent no request; and 3 when a limit
  cut a round short. Either gives 130 when stopped with Ctrl-C, and 1 for any other failure.

## Loops

A loop sends one prompt again and again, so you need not sit there and repeat it. There are two
kinds:

- **Until a command passes:** the model works, then Tachikoma runs a command of yours, such as your
  tests. While that fails, the model is given the end of what it printed and works on.
- **On a timer:** the prompt runs again every half hour, say, for work that keeps coming back.

From PowerShell or any other shell, with `-p`:

```
tachi -p "fix the failing tests" --until "npm test" --max-rounds 5
tachi -p "run npm test and say which tests fail" --every 1h --max-rounds 8
```

In the window:

```
/loop --until "npm test" --max-rounds 5 fix the failing tests
/loop --every 30m --max-rounds 10 do the first open item in TODO.md and tick it off
/loop
/loop stop
```

`/loop` alone shows the running loop. In the window the flags come before the prompt, and a check of
more than one word needs straight quotes.

### The limits a loop needs

- **A loop needs at least one limit,** and there is no default. `--max-cost` alone is not enough
  with a model that runs on this computer, as it costs nothing. With a model that has no known
  price, or once a charge was not reported, a cost limit needs a time or request limit beside it, as
  [in any session](#spending-limits); `--max-rounds` is not enough.
- **Rounds:** `--max-rounds` counts the loop's rounds, not model requests; `--max-requests` counts
  those. It does not limit what one round may spend, so set a second limit beside it when money or
  time matters.
- **With only `--max-rounds` set, a check that hangs** holds the loop until you press Ctrl-C; add
  `--max-time` to end it. A test command that keeps watching for changes is one: it never ends by
  itself.
- **With `-p`,** the other limits are `--max-time`, `--max-requests` and `--max-cost`, each for the
  whole loop. A loop on a timer counts all the time since it started, its waits included, unless
  `--time-counts` or `"timeLimitCounts"` says otherwise; one that runs until a command passes counts
  [working time](#spending-limits), as any run does.
- **In the window,** only `--max-rounds` goes on the `/loop` line. The others are the window's own,
  set with `/budget`, and the loop shares them with your own messages. Unless you chose wall-clock
  time, the waits between rounds use none of the time. While a loop runs, a change that would leave
  it without a limit that can run out is refused.

### Until a command passes

- **The prompt goes first, then the check,** so there is always one paid round, even when the
  command would have passed already. Exit code 0 is a pass. Every round is part of the same
  conversation.
- **The check is your own command,** so it runs without asking, in the same place as the model's
  commands. With the sandbox off that is your own computer, so give it only a command you would run
  yourself. In the sandbox it is a Linux container, with no network unless you turn it on: a check
  that cannot work there fails every round.
- **Background commands** the model started in a round are waited for before the check (in the
  window, not when the model has said it is stuck).
- **When the model is stuck** it can say so. The check then runs once more, and if it still fails
  the loop ends.
- **When a request to the model fails,** or it refuses or its reply is cut off, the loop ends
  without running the check. A subagent's failed request does not end it.

### On a timer

- **The first round starts at once,** and each later one a whole number of `--every` times after
  that. Two rounds never run side by side: a start that comes while a round still runs is skipped.
  After the computer has slept through a start, the round begins within about a minute of waking.
- **`--every 10m-2h`** lets the model choose each wait, between the two; if it does not, the longest
  is used. It can also leave a short note for the next round.
- **Each round starts afresh** and knows nothing of the rounds before it, but for that note. With
  `-p` and [long-term memory](#long-term-memory) on, each round's answer is saved there, as any
  run's is, so a later round can look it up.
- **A round that fails does not end the loop,** nor does one whose model says it is stuck: the next
  one still runs. A round that sent no request to a model ends it.

### What happens to your files

**With `-p`,** a loop runs in [copy mode](#copy-mode-and-the-review) and in `never` mode, unless a
flag or your settings file says otherwise. It needs Docker and the sandbox's image (`tachi sandbox
build`), and your folder is not touched until you review the changes:

- a loop that runs until a command passes works in one copy from start to end. When it changed
  something, its end says `Changes kept for review: tachi review <name>`. A loop that did not finish
  always keeps its copy;
- each round on a timer works in a copy of its own, made from your folder as it is then. So a round
  does not see what earlier rounds changed until you have applied it. Copying the whole project each
  time takes time and disk space, and the copy of each round that changed something stays until you
  review it.

With `-p` nobody is there to say yes, so in `ask` every edit is refused, and in `project` every
command of the model's. If your settings file sets one of those modes, add `--mode never`. With
`--sandbox off` or `live` the loop works in your folder itself, where `never` is not allowed: add
`--mode project` or `--mode auto`, as the usual mode there is `ask`.

**In the window,** the session's own mode and sandbox count:

- A loop that runs until a command passes works in the open conversation, as if you had typed each
  prompt yourself, so its questions wait for you too.
- Each round on a timer is a background [subagent that writes](#subagents-that-write): it works in a
  copy of its own, and its changes are merged when it ends. With the sandbox off, it can read and
  edit files but not run commands.
- **For a loop you leave alone, choose `auto`:** it rarely asks, about a dangerous command or once
  it has [paused](#auto-mode-and-its-judge). In `ask` a round's merge waits for your yes, with no
  time limit, and the next round waits too. `project` asks about every command, so it suits only a
  loop on a timer with the sandbox off, whose rounds have none; a change to a [protected
  file](#protected-paths) still asks.
- A round of `/loop --every` whose model reports it is stuck merges nothing: its edits are kept for
  `tachi review`, as a failed subagent's are. So are those of a round you stopped, one that failed
  or whose merge you said no to, and one whose files you changed meanwhile in a way that cannot be
  merged. Nothing removes these copies until you review or discard them.
- [Restore code](#restore-code) can take a round's merged changes back, with everything else changed
  since the last prompt you typed before the merge. If you had typed none in this session, it
  cannot, as a `/loop --every` line is not one. A loop that runs until a command passes counts as
  one prompt, so going back to before that prompt takes all of it back. A message you type while it
  runs is a prompt of its own.

### While a loop runs in the window

- **One loop at a time.** The status line shows `loop 2 of 5`, or `loop: next in 12m` between rounds
  on a timer, and each round's end is one line. `/tasks <id>` shows the answer of a round on a
  timer; the lead is not told of it.
- **Stopping:** `/loop stop` ends the loop and the round or check under way. An answer to a message
  of your own goes on, and so do subagents and commands the loop left in the background: `/tasks
  stop` ends those. Esc or Ctrl-C also ends a loop that runs until a command passes, but not one on
  a timer. Stopping a round with `/tasks stop`, or with Ctrl-C at its question, ends its loop too.
- **Loops started with `/loop` are not saved:** closing the window ends them, and `tachi loop` does
  not list them.
- **Until a command passes:** a message you type goes to the model between the loop's turn and its
  check; typed during the check, it waits for the loop's next turn, or for the loop to end.
  `/clear`, `/resume`, `/branch`, `/rewind`, `/undo` and `/checkpoint` are refused until the loop
  has ended. A lead or `"screen"` changed in the settings file waits for that too.
- **A `/budget` change waits as well.** Typed during the loop's turn, it is applied when that turn
  ends; typed during the check, only after the loop's next turn, or when the loop ends (planned to
  change). So a lower limit does not stop the turn under way, and a higher one can come too late. To
  stop the spending at once, stop the loop, as above.
- **Beside a loop on a timer** you go on working as usual, but `/clear`, `/resume`, `/branch` and
  `/rewind` work only between rounds. `/exit` typed while the model answers a message of yours waits
  for that answer; press Esc first to leave sooner.
- **Ctrl-C before the loop's first prompt has gone out,** as while a hook still looks at it, puts
  the `/loop` line back in the prompt box together with any messages you had waiting. Enter would
  then send it all as one paid message and start no loop: take the other messages out first.

### Carrying on a `-p` loop

Ctrl-C ends a `-p` loop. One that did not finish says how to carry it on, such as `This loop did not
finish. Carry it on with: tachi loop resume <name>`, and can be found again later, from the same
folder:

```
tachi loop
tachi loop resume <name>
tachi loop resume <name> --max-rounds 10
```

- **`tachi loop`** lists this folder's loops that did not finish, each with its round and why it
  ended; one that still runs shows `in use by process <number> (a running loop)`. A loop is
  finished, and not listed, once its check has passed; or, on a timer, once its rounds are used up
  or another limit ran out between two rounds. `-n <name>` gives a new loop a name of your own.
- **What it has used still counts,** and a limit you give is the new total: a loop until a command
  passes that used 5 of 5 rounds gets 5 more from `--max-rounds 10`. A round cut short runs again
  and does not count as used, but what it spent does. Time while the loop was not running never
  counts.
- **It goes on with what it was started with:** the prompt, the check, the mode (`never` and `auto`
  too), the sandbox with its limits, the network with its allowed sites, the dangerous-command
  rules, and how time counts. A later change to any of these reaches only a newly started loop. A
  loop that runs until a command passes keeps its models too; one on a timer reads them from your
  settings before each round, unless you gave them as flags.
- **Carrying a loop on does not bring back** programs installed in the container outside the project
  folder, nor, in copy mode, edits made to your project since the copy was taken.
- **While a loop's saved session is open** with `tachi -r` or `/resume`, or its copy is open in
  `tachi review`, the loop cannot be carried on; close it first.
- **Do not apply or discard its copy yet:** once you have, a loop that runs until a command passes
  cannot be carried on ([Kept copies](#kept-copies-and-tachi-review)). Looking at the copy is fine.
- **If a round of a timer loop is killed,** or ends without saving how it ended, the loop stops;
  `tachi loop resume <name>` runs that round again.
- **After 30 days** without a change, a loop that did not finish is removed at a launch ([Saved
  sessions](#saved-sessions)).

### A skill as the prompt

The prompt can be a [skill](#skills), such as `/loop --every 1h --max-rounds 8 /my-skill`.

- **Until a command passes,** the skill goes with the first prompt only, and once more when a `-p`
  loop is carried on. Later rounds get the check's output.
- **On a timer in the window,** the skill is read again before each round: your edits reach the next
  round, and deleting the skill ends the loop. A round can read the skill's other files, with a tool
  called `skill_file`, but cannot list the skill's folder, run its scripts, see its pictures or read
  another skill's files. With the sandbox off, a skill that has commands does not run, and the loop
  ends.
- **With `-p`,** a `/name` that is no skill is sent to the model as plain words, on a timer in every
  round, so check the name first.

The rarer cases are under [Loops' limits](#loops-limits).

## Providers

| Provider | `--lead` prefix | Environment variable |
|---|---|---|
| Anthropic | `anthropic:` | `ANTHROPIC_API_KEY` (an API key only; Tachikoma never signs in with a Claude subscription) |
| ChatGPT plan | `chatgpt:` | none; `tachi login chatgpt` |
| OpenAI | `openai:` | `OPENAI_API_KEY` |
| OpenRouter | `openrouter:` | `OPENROUTER_API_KEY` |
| Kimi (Moonshot) | `kimi:` | `MOONSHOT_API_KEY` |
| Ollama | `ollama:` | none; it talks to `http://localhost:11434`, or to `"ollamaServer"`'s address |
| llama.cpp | `llamacpp`, or `llamacpp:` | none; it talks to `"llamaServer"`'s address ([below](#local-model-servers)) |

Costs are shown only for models with a known price. A `+` after the cost means some calls had no
known price, so the real cost is higher (`$0.00+` when no call had one); Ollama and llama.cpp count
as free, and a ChatGPT plan shows as "ChatGPT plan".

For `openai:` leads at OpenAI's own address (no `OPENAI_BASE_URL`, or `https://api.openai.com/v1`),
the status line shows how much of the context window is left from a table of OpenAI's model pages
as they stood on 2026-10-28; a dated name such as `gpt-5.5-2026-04-23` finds its model's row. A
model not in the table, or another address, shows the tokens in use.

Shell commands never see these API keys, so a command cannot print one back to the model. A command
that needs one of them does not get it either.

The Anthropic SDK still adds any headers you set in `ANTHROPIC_CUSTOM_HEADERS`, so do not put an
`Authorization` header there.

### Local model servers

`llamacpp` leads on a llama.cpp server, and `ollama:` on an Ollama server, both through the same
OpenAI-format connection. `llamacpp` alone uses the first model the server lists, and
`llamacpp:<model>` sends that name; the model's window comes from the server's own model list, and
`/model` lists a running server's models. Each server is set in the [settings file](#settings):

```json
{
  "llamaServer": {
    "address": "http://127.0.0.1:<port>",
    "command": "<your llama-server start command>"
  }
}
```

- **`llamaServer` is needed for `llamacpp`,** as builds of llama.cpp listen on different ports.
  Without it: `llamacpp: needs "llamaServer" in ~/.tachikoma/settings.json, such as {"llamaServer":
  {"address": "http://127.0.0.1:<port>", "command": "<your llama-server start command>"}}`.
- **`ollamaServer` is optional.** Without it, `ollama:` works as before, at
  `http://localhost:11434`, and nothing is started. With it, its address (that one, if it gives
  none) is checked and started as llama.cpp's is.
- **The address** is the server's own, `http://` or `https://`, with nothing after the port and no
  user name or password; Tachikoma adds `/v1` itself. The two servers need different addresses.
- **Starting needs the setting's `"command"`.** When a request finds nothing answering at an address
  on this PC (`localhost`, `127.0.0.1` or `[::1]`), Tachikoma runs the command unchanged, in the
  project folder, through the shell your commands run in, and says `Starting the llama.cpp server at
  http://127.0.0.1:<port>...`. There is no fixed wait: it waits while the program it started runs,
  "nothing answers yet" and llama.cpp's "Loading model" both counting as still starting, until `The
  llama.cpp server is ready.` If that takes more than 60 s it says so, and again each minute: `The
  llama.cpp server is still not ready after 60 s. A busy graphics card or a first load from disk can
  slow it down. Its last line: <line>`, with the latest line the start command printed. The note
  only tells you; the wait goes on. Requests that find the same server down share one start. Esc
  stops only that request's wait, `Stopped waiting for the llama.cpp server; it is still starting.`,
  and the server goes on starting. If the command ends first, its last output follows `The llama.cpp
  server's start command ended before the server was ready (exit code <n>). Its last lines:`.
  Without a command: `Nothing answers at <address>, and "llamaServer" in ~/.tachikoma/settings.json
  has no "command" to start a server with. Start it yourself, or add "command".` A server at an
  address not on this PC is used but never started.
- **A running server is used, never restarted,** once it answers as the expected server (llama.cpp's
  replies carry the header `server: llama.cpp`); anything else is refused: `<address> answers, but
  not as a llama.cpp server, so it is not used. Check "llamaServer" in ~/.tachikoma/settings.json.`
- **Stopping:** at the session's end, `-p` runs too, Tachikoma stops only a server it started, by
  its whole process tree: `Stopped the llama.cpp server Tachikoma started.` A server you started is
  never touched.
- **Opening the window and `/model` never start a server.** A request starts it first, and then
  checks the conversation against the model's window.

The rarer cases, and what was not checked on a real server, are under [Local model servers'
limits](#local-model-servers-limits).

## Known limits

Each is fixed in a later release, unless it says otherwise.

- **An approved shell command can still read your login.** Commands on your own machine run with your
  own access, so one you approve can read files and the system keychain. Keeping keys from commands
  and the data folder from the file tools prevents accidents, not a determined command. In the
  sandbox, commands run in a box that cannot see the login.
- **On a ChatGPT plan, `--effort` does nothing yet.** Whether the plan accepts a reasoning setting is
  still to be measured, and no release is set for it yet.
- **The context left is shown only for models whose window is known:** Anthropic models,
  ChatGPT-plan models (from the account's model list, once the first reply arrives), llama.cpp
  models (from the server's model list, while it runs), and the OpenAI
  API models in a table as of 2026-10-28 (see [Providers](#providers)). Other models show the
  tokens in use; no release is set for them yet.
- **If a Tachikoma is killed while changing the login,** a renewal it had already sent can be lost,
  and you sign in again. So is a renewal that cannot be saved, such as when another program holds
  the login file for over a second or the disk is full; Tachikoma then says to sign out and in again.
  The next Tachikoma takes over a killed one's lock, within 5 seconds if it was already waiting. If
  another program now has the killed one's process number, the next one waits until the computer
  restarts, and names the lock file to delete. If two take the lock over at the same moment, or the
  clock jumps forward while one holds it, a renewal can also be lost (none of this is planned to
  change).
- **On a ChatGPT plan, a failed request is not tried again.** OpenAI asks for "bounded backoff" but
  gives no numbers, so Tachikoma reports the error and keeps your sign-in; no release is set for it
  yet.
- **A reply already streaming when you sign out** finishes. The next request is refused (not planned
  to change).
- **Shortening needs the window, or a "too long" answer Tachikoma can read.** A request is checked
  against the window ahead of time only where the window is known (above); an `/autocompact` size
  is checked on any model once it has answered once (on Anthropic, from the first request). A "too
  long" answer is read from Anthropic, OpenRouter and the ChatGPT plan only, and from OpenRouter
  only in its own words, not in those of the model's provider passed on. From the OpenAI API, Kimi,
  Ollama and llama.cpp it ends the turn with their own error, unless the check ahead shortened
  first. OpenRouter's window is not known, so a request still too long after shortening ends with
  OpenRouter's own error, not the `too long for <model>` line (no release is set).
- **The file tools check a path, then use it.** Another program that swaps a folder for a link in
  between could redirect a write, and a hard link inside the project to a file outside it looks like
  an ordinary file. Both need something already running on your machine. In the sandbox the file
  tools work inside the box, where a link can lead only to what the box can see.
- **On Windows, stopping a command cannot stop a program that outlives its shell,** as with
  `Start-Process node server.js`: Esc, `stop_task`, `/tasks stop`, the `-p` time limit and quitting
  each leave it running, as taskkill finds a command's programs only while its shell is alive. Esc
  still returns at once. Claude Code has the same gap on Windows; its documentation promises this
  clean-up only on macOS and Linux. Stopping such a program would take a Windows job object, which
  Node cannot make without a native add-on or a helper program (no release is set). On macOS and
  Linux a stop ends the command's whole process group, but a program that left the group, as
  under `setsid`, keeps running too.
- **A hard kill or a crash of Node can leave commands running** (no release is set). Closing the
  terminal, SIGTERM, and Ctrl-C in headless mode stop running commands, background ones too; a
  hard kill or a crash of Node does not, and on macOS and Linux the command then keeps going.
- **On Windows, PowerShell error messages repeat the whole command**, including the line Tachikoma
  puts first to make the output UTF-8. The ways around it that were tried either lost the exit code or
  turned error messages into XML.
- **A hard kill cannot put the terminal back.** Ending Tachikoma from Task Manager, or anything else
  that stops it without warning, can leave its tab on the alternate screen, still taking the mouse,
  and in Windows Terminal still in the key mode Tachikoma turns on for Shift+Enter. Closing that tab
  clears it (not planned to change).
- **Windows Terminal and other terminals built on Windows' ConPTY can leave fragments of earlier
  output on screen** in full screen, as Claude Code's own documentation warns (no release is set).
- **Copying cannot check that it worked.** Tachikoma cannot tell whether the terminal took the copy,
  and it says "Copied" before the system's tool has finished; a tool that then fails is reported.
  Where only the terminal copies, a terminal that ignores the copy leaves the clipboard unchanged,
  and Tachikoma cannot tell (no release is set).
- **Subagents nest one level.** A writing subagent can start subagents of its own; those cannot start
  more.
- **A project holding a relative link cannot be copied on Windows** without Developer Mode or
  administrator rights, so no writing subagent starts there, with the sandbox off too. Copy mode has
  the same limit.
- **A merge waits only for Tachikoma's own writes.** A command already running, or your own editor,
  can change a file between a merge's check and its write.
- **`find_files` patterns skip names that start with a dot** unless the pattern names the dot, as a
  shell's do: `**/*.yml` misses `.github/workflows/ci.yml`, and `.github/**/*.yml` finds it (not
  planned to change).
- **Instruction files are read at the start, and again only at a shortening or `/clear`.** A file
  edited during a session counts from then, and a reopened session keeps the system prompt it was
  saved with until then, unless the sandbox or its network has changed (see [Saved
  sessions](#saved-sessions)). Files in subfolders, which Claude Code reads as it works there, are
  not read. Reading files as they change, or as the work moves into a subfolder, would need the
  system prompt to change during a session, which prompt caching rules out (no release is set). Read
  again, a file outside the project counts only if you allowed it at the launch; one the launch did
  not ask about is left out, without asking.
- **Prompt history keeps a message's words, not its pictures.** Up or Ctrl+R brings back
  `[Image #1]` as plain text, which carries no picture; add the picture again to send it (no release
  is set).
- **Ctrl+O and `/tasks t3` pair each tool call with its result by the call's id,** across the whole
  turn or record, so where a provider gives two calls one id, both show the later one's result.
  `/export` and shortening pair each call with the message right after it (no release is set).
- **Windows Terminal keeps Ctrl+V** and pastes the clipboard's text itself, so Tachikoma never sees
  it: pictures are Alt+V there, under WSL too, and binding `ctrl+v` in the keys file does nothing in
  it (not planned to change).
- **A key meant for one question can answer the next one.** When the question on screen closes
  without your answer (cancelled, for example because its subagent stopped) while you are part way
  through a shortcut of two or more keys, the next question appears and your next key is read by it
  alone, so it can answer that question (for example `y`, as yes). The same holds for a key pressed
  just as one question replaces another. Carrying the half-typed shortcut into the next question
  instead was worse in a test of random keys. The test has far more shortcuts and cancels than real
  use, so these are its rates, not real use's: of 100,000 runs, 1,627 answered the next question
  with a shortcut begun at the one before (607 of them yes), against 191 where the next key, read
  alone, answered differently than the shortcut would have, 63 of them yes (no release is set).
- **On Windows, a `%` in a path given to the editor can be changed on the way:** the editor runs
  through `cmd.exe`, which reads `%NAME%` as a variable, so a user folder with `%` signs in its name
  could give the editor the wrong file for Ctrl+G or `/settings` (no release is set).
- **Vim mode's text objects are the ones Claude Code's docs list** (`iw`, `aw`, `iW`, `aW`, and `i`
  or `a` with `"`, `'`, `(`, `[` or `{`). Claude Code's own code also takes `` ` ``, `b`, `B`, `<`,
  `>`, `)`, `]` and `}` after `i` or `a`; those are not built yet (no release is set).
- **Tested on Windows 11 only.** Release 14's automatic tests will run the suite on Linux and macOS;
  until then, those are untried. The sandbox was tried on Docker Desktop for Windows only: Docker
  Desktop on macOS and Linux, and Podman, have not been tried, and live link's full session, refused
  on the test PC's folders, waits for those tests too. On Linux the box runs as your own user and
  group ids unless Docker is rootless, while Docker's documentation describes Docker Desktop for
  Linux as mapping your user to root (user 0) in containers, so there the box may be unable to
  write the project or the copy.

Release 7's, release 8a's, release 8b's and release 8c's limits follow, grouped by part. These are
the rarer cases, left as limits rather than more code; none has a release set to change it, unless
it says so.

### The dangerous-command check's limits

- **Code that is not on the line is not read:** a script (`python wipe.py`); code given inline to an
  interpreter (`python -c`, `node -e`), or fed to one in a here-document or a piped string in the
  line; and code sent to a container or another machine (`docker exec -i c sh`, `ssh host sh`). Nor
  is code piped to R, or the command that `yarn exec` or `yarn dlx` runs (`yarn dlx` itself still
  counts as installing). In PowerShell, a relative path to the shell's input is not followed after a
  change of folder (`Set-Location`, or its `cd` and `sl` names).
- **Commands git runs for you are not read either,** for the same reason: `git submodule foreach
  '<cmd>'`, `git bisect run <cmd>`, an alias such as `git -c alias.x='!<cmd>' x`, a `-c
  core.pager=` or `-c core.sshCommand=`, and a `GIT_SSH_COMMAND=` before the command.
- **Values made while the line runs.** Bash runs a command hidden in a value it does arithmetic on
  (`a[$(cmd)]`). The check asks when it can see such code on the line, but not when the value comes
  from a command's output, a file, a pipe or a download (including `$(( $(cmd) ))`), nor from a file
  the line writes and then reads back. Also unseen: inside backticks, a copy of `$1` the outer line
  set; GNU sed's `e` command, which runs a command. `npx --shell` asks rather than naming the
  program it runs.
- **A delete of a whole folder can be missed** through links already in the project, or made by `cp
  -s` or `cp -l`; through a `CDPATH` set in your own environment; through `wsl ~` and `/mnt/c/...`
  paths; through cmd's `start /d`; with `rm -rf **` and `?*`; when `HOME` is changed on the line,
  which does not change what `~` means to the check, or a home path is built from variables; for
  registry keys, `find -delete` and aws's `batch-delete-*`; for `C:.` targets; and through
  PowerShell's `switch` and per-item blocks (`Sort-Object { }`), which run like loops. A line of
  thousands of `cd`s and climbing paths takes seconds to check.
- **A recursive delete that takes its list from a pipe** has no target on the line to check:
  `Get-ChildItem | Remove-Item -Recurse -Force`, `ls | xargs rm -rf`. In auto mode the judge
  decides.
- **A delete made by mirroring an empty folder** is not seen: `robocopy <empty> <dir> /MIR` or
  `/PURGE`, and `rsync -a --delete <empty>/ <dir>`.
- **On macOS, a home or project path written in another letter case** (`/users/ME` for
  `/Users/me`) is not seen as that folder by the delete check, though macOS's disks ignore case by
  default.
- **Some harmless lines ask:** `Start-Process notepad`, `$tool --version`, and `bash -c 'echo "hi"'`
  typed in PowerShell; rarer .NET calls such as `[System.Collections.Generic.List[string]]::new()`;
  two relative `cd`s on one line (`cd sub && make && cd .. && rm -rf dist`), `pushd` and `popd`, `cd
  build && rm -rf *`, `cd sub && npx vitest` when `sub` has no vitest of its own, and `pwsh -Command
  { cd .. } -args 1`. In the sandbox, every `npx` counts as installing software, even of a program
  the project has, since the check looks for it on your machine, not at `/work`.
- **Your own rules match word by word from the start,** so an option between the words hides the
  command: `make -C sub deploy` does not match a rule `make deploy`.

### Protected paths' limits

- **Git's settings given by `GIT_CONFIG_COUNT` variables are not read,** nor are those of a project
  that is itself a bare repository (a repository with no working files).
- **Git installed only as a `.cmd`** (old msysgit 1.x) counts as no git, so only the fixed list
  protects.
- **Reading git's settings at launch has no time limit,** so an include naming a pipe or a network
  share that has stopped answering hangs the launch.
- **Protected paths are worked out once, at launch.** A hooks folder or include named during the
  session, for example by `git config core.hooksPath scripts` run without the sandbox, is not
  protected until the next launch.
- **A project inside a Claude Code worktree** (`<repo>/.claude/worktrees/<name>`) is inside a
  protected folder, so every write in it asks.
- **On Linux and macOS, a `core.hooksPath` or include path with `..` after a link inside the
  project** is worked out as text, while the system follows the link first.
- **pnpm's `node_modules` files are hard links,** so writes there ask.

### The sandbox's limits

- **A folder whose name holds `:`** cannot be mounted into the box, as Docker reads `:` as a
  separator.
- **Docker's check at launch has no time limit,** so a Docker that has stopped answering hangs the
  launch; Ctrl-C stops it.
- **A Docker that stops answering during a session:** Esc may not stop a running command, as
  stopping it is another Docker call. Leaving can hang too: in live link while the box is removed,
  and in copy mode on `Stopping the box...`, with no key that works. Closing the terminal tab ends
  it, and in copy mode the copy is kept.
- **SELinux** (on in Fedora, RHEL and the like) denies the box the project folder: commands in it
  get "permission denied". Docker's `:z` mount option fixes it, but relabels your folder for good,
  so Tachikoma does not add it.
- **On Windows, a user outside the `docker-users` group** gets Docker's `Access is denied`, which
  Tachikoma reports as Docker not running.
- **A data folder Docker cannot share fails at box start:** a `TACHI_DATA_DIR` outside Docker
  Desktop's shared folders, and maybe Ubuntu's snap-installed Docker with a data folder under a
  hidden home folder (not measured). So does a project outside those shared folders in live link, on
  Docker Desktop for Linux or macOS (on Linux, by default, only your home folder is shared).
- **A project on a mapped network drive** resolves to a `\\server\share` path that Docker Desktop
  cannot mount.
- **A program in the box that leaves its command's process group,** through `setsid` or by
  detaching itself as some servers do, keeps running after `stop_task` or `/tasks stop`, as a stop
  there kills only the command's group. It stops when the box is removed at the session's end.
- **A background command's stop in the box waits for Docker's kill there:** until it has run the
  command still shows as running, `/tasks stop t1` says `Stopping t1.` (`/tasks stop`, `Stopping
  every subagent and command.`), and `stop_task` answers only then. A kill that cannot reach the
  box ends the command as failed, `stop_task` answering `Could not stop t1: <error>`, and the
  sandbox stops.
- **A command can stop its own box:** `kill -9 -1` ends every process of the box's user, and the box
  with them: `The sandbox stopped working: the box stopped. Shell and file tools are off until
  Tachikoma is launched again.`
- **A command that fills the box's process limit** right after Esc can keep Esc's own stop from
  starting; `Cancelled` shows anyway. Where Esc cannot reach the box at all, the sandbox stops.
- **A box Docker made but could not start,** or one made just as you pressed Ctrl-C at the launch,
  stays until the next launch removes it. If Docker hangs while the box stops at the end, `Stopping
  the box...` stays up with every key off; the copy is kept, and the next launch removes the box.
- **The file tools' answers from the box have no size limit;** only a tampered `node` in the box
  could flood Tachikoma's memory, at worst closing it. A project image whose `NODE_OPTIONS` prints
  to standard output breaks those answers.
- **A process in the box can swap a link** between a file tool's check and its open, and so reach
  outside `/work`, but only where the box's user can already go.
- **Reading a pipe (FIFO) in the project waits,** in the box as on your machine.
- **Searches check their starting folder twice,** one more Docker call each, and a link swapped in
  between can change whether the start counts as outside.
- **With a slow Docker, the status line's branch** can show an older answer.
- **Small faults that show as raw errors:** Ctrl-C while Docker is asked about the image, on macOS
  and Linux, and a `docker` that cannot be started while old boxes are removed, each end with a
  stack trace; a file tool that stops in the box with an answer that cannot be read says `exit code
  0`; with two calls at once, a kill by the memory limit can be blamed on the wrong one.
- **A `/work` link or a `C:\work` junction on your machine** stops protected names matching in the
  box.
- **A data or settings folder not made yet, reached through a link that leads nowhere,** is not seen
  as inside the project when the link's missing target is in it, so the sandbox starts. Once
  something makes that folder, for example a command in the box, logins, settings and keys saved
  later are in the project, where the box can see them. It needs such a link on your machine.

### The allowed sites' limits

- **A program in the box that does not use the proxy variables reaches nothing,** listed sites
  included, as the box has no other way out and the proxy answers no name lookup. Node's own
  `fetch` does use them, as the box sets `NODE_USE_ENV_PROXY=1`.
- **pip, uv and git do not show the proxy's reason:** a refused download in pip ends with `ERROR:
  No matching distribution found for <package>`, uv says `tunnel error: unsuccessful`, and git
  says `CONNECT tunnel failed, response 403`. npm and Python's urllib show it.
- **What is sent inside TLS is not read.** An https connection is checked by its name, its port and
  its TLS greeting's server name; what follows is passed through, so a site that serves several
  names behind one greeting name is reached as that site chooses, and another protocol carried
  inside TLS to a listed name and port, such as mail over TLS, passes.
- **A TLS greeting longer than one TLS record is refused,** as the proxy lets nothing through
  before it has read the whole greeting.
- **WebSocket over plain http, and any other switch of protocol there, is refused:** the proxy
  passes single http requests only. Over https, a WebSocket is inside TLS and passes unread.
- **A plain http request must come as a proxy request,** with its full address and one `Host`
  header naming the same site; any other form is refused, with `Tachikoma's sandbox refused the
  request: its address and its Host header must name one site`.
- **Your computer's own addresses are read at launch:** one it gains later, and your router's
  public IPv4 address, which only an outside service could tell, are not counted as local.
- **On a network that reaches IPv4 sites through IPv6 with a prefix of its own (NAT64),** an
  address under that prefix holding a local IPv4 address is not counted as local; only the
  standard prefix, `64:ff9b::/96`, is read that way.
- **Other containers on Docker's ordinary network can use a launch's proxy,** for its listed sites
  only.
- **The proxy has no time limit of its own:** a tunnel that never sends its greeting, or a site that
  never answers, is held as long as the program in the box waits, and a connection that hangs
  until the system's own limit.
- **The launch check proves how Docker set the box up,** not every way the machine could be
  changed afterwards. It reads the box's routes as its kernel lists them, allowing only the
  network's own block, the box's own address, loopback, link-local and multicast, and the kernel's
  own IPv6 entries that refuse everything else. A box whose kernel lists no IPv6 routes at all
  stops the launch with `the box's routes could not be read`, as none was seen while building. The
  routing rules are read with `python3`: a project's own image without it is checked by its routes
  alone, so a routing rule is not seen there, though a rule acts only through a route, which is
  still read.
- **Linux and macOS were not measured:** the allowed sites were built and measured on Windows 11
  with Docker Desktop. Elsewhere the launch check decides, and may stop the launch.
- **What a launch could not remove,** after a failure or when Tachikoma ended, is left for a later
  launch to remove. Its removal of the networks left has 30 s; if Docker has not answered by then,
  it leaves them for the next launch and starts.
- **A remote MCP server's compressed answer:** with `sites`, Tachikoma asks a remote server for
  answers that are not compressed, and does not read one that is. Each such answer fails its own
  request with `the server sent a compressed answer (gzip), which Tachikoma does not read with the
  allowed sites in force`, and the server's other requests go on; when its first answer is one, the
  server fails to start with that line.
- **A computer that reaches the web only through a company proxy:** with `sites`, Tachikoma's
  requests to remote MCP servers go straight to the address it checked, never through another
  proxy, so there they fail.
- **Remote servers' rarer cases with `sites`:** a start whose 30 s run out after a refusal fails
  with `it did not answer within 30 s`, not the refusal's reason; Esc during a sign-in after a
  refusal reports the refusal.
- **A resumed session whose list has changed** keeps the system prompt it was saved with, which
  names the earlier list, until the next shortening or `/clear`, and the model is not told: the
  list is not part of the setup a resume compares. The box is held to the new list.
- **A session saved with `sites`** reads as an unknown setup in an older Tachikoma.
- **Listed sites have been reached for real only on Windows 11 with Docker Desktop,** by the test
  that runs only when asked for (`TACHI_TEST_INTERNET=1`) and by hand: github.com, and PyPI's two
  sites for pip. The other automated tests reach no public site.
- **A cancel while a remote server's name is being looked up waits for the lookup to end,** and if
  the lookup then fails, the request fails as one that could not reach the server, not as
  cancelled.

### Live link's limits

- **Lefthook's and pre-commit's settings files stay writable from the box,** as `package.json` is.
- **Git's own folder:** when the project is a subfolder of a repository, or not a repository, the
  box can make a `.git` there, which git on your machine then uses (`safe.bareRepository = explicit`
  does not stop it). With no top-level `config` file, the top-level read-only part protects nothing.
  A project's own top-level `objects` or `refs` folder is read-only in the box.
- **Submodules are looked for once, at launch:** one added during the session, by `git submodule
  add` or a checkout of a branch that has one, is open to the box as above. A project that is a
  submodule's folder not yet checked out in an outer repository is not refused, and the outer
  repository's `git status` would go into a `.git` the box makes there.
- **A repository nested in the project that is not a submodule** keeps its own `.git` writable from
  the box; git run inside it on your machine would use what the box wrote.
- **The submodule check comes after the image is built,** so on a first launch the build can come
  before the refusal. When the check cannot list git's index, the refusal names git's settings,
  with git's own reason, such as a repository owned by another user.
- **The letter-case check looks at the project folder only:** a subfolder set to mind letter case
  differently is not seen. On a Windows folder set to mind case, short names such as `GIT~1` may
  still reach `.git` (measured on an ordinary folder); folders made from WSL under `/mnt/c` mind
  case by default. A name that is another drive's mount point can fool the check. Docker Desktop on
  a case-sensitive Mac volume has not been tried.
- **A hooks folder, `.git`, or a top-level `HEAD`, `objects`, `refs` or `config` that is a link:**
  what it leads to is read-only in the box, but the link itself is not, so the box can replace it
  with its own, which git on your machine then uses.
- **Odd shapes:** a `.tachikoma` that is a file, or a git or hooks folder that is the
  project itself or `.tachikoma`, fails at start; an include inside `.tachikoma` gives Docker two
  mounts at one place, and the box does not start; a `.tachikoma` that cannot be made, or a hooks
  folder that cannot be checked, shows the raw error; a missing optional include outside the project
  refuses live link.
- **Git in the box trusts only `/work` itself** (`safe.directory`), not repositories nested in it.
- **Line endings:** `core.eol=native` means Linux's in the box; the system's git settings are read
  for them even under `GIT_CONFIG_NOSYSTEM`; a value set only inside a conditional include whose
  condition does not hold can still be used.
- **A `config.worktree` is read** without checking that git's `extensions.worktreeConfig` is on.
- **An included settings file outside `.git` replaced on your machine** during a session still shows
  its old version in the box.

### Copy mode's limits

- **In copy mode the `@` menu lists your folder, not the copy,** so it does not show files the model
  made there. Listing the box's folder took a median 360 ms, against about 33 ms on your machine.
- **Windows junctions (folder links) do not work in the box,** so pnpm's and npm workspaces'
  `node_modules` links are broken there; packages' native parts would not run in the Linux box
  anyway. The model can reinstall with the network on, and since changes in git-ignored paths are
  never applied, that reinstall never reaches your folder.
- **While the copy is made:** a file or folder deleted meanwhile refuses the copy or shows a raw
  error, so a running dev server can trip it; a folder swapped for a link is followed; a file
  swapped for a pipe could hang it. Admin-made links without Windows' Developer Mode, locked or
  unreadable files, and a read-only file that changes give raw errors. So do Windows names ending in
  a dot or space, and very long paths under the data folder.
- **Links in the copy:** relative links whose `..` steps climb above the project are left out, and
  one that climbs back in by the project's own name is kept and leads nowhere in the copy. Relative
  links whose letter case differs, on macOS, and names differing only by case on a case-sensitive
  Mac volume, are not handled.
- **The box's commit** leaves out git-ignored files, which are still in `/work`; its time over
  Docker Desktop's shared folder has not been measured and is not in the launch line's seconds.
- **What is counted as git-ignored:** a tracked file a `.gitignore` pattern covers (a committed
  `dist/`, a file added by force) counts as ignored, so it is never applied. Only `.gitignore` files
  are read, not `.git/info/exclude` or your own global excludes file, and letter case is matched
  loosely, so on Linux `build/` also covers `Build/`. A box can hide an ignored change from the
  count by keeping the file's size and time; never from what is applied.
- **What the review shows:** a path left out of the copy can come back as added (applying it is then
  a conflict); empty folders made or deleted are not shown; a rename that changes only letter case,
  on Windows or macOS, shows as an add and a delete; a file the box made unreadable (Linux, macOS)
  stops the list, so nothing is applied. A binary file of up to about 512 MB is read whole to show
  its sizes, and a file of over 10,000 lines shows its line counts instead of a diff.
- **The review itself:** skip choices are not remembered, so a reopened copy lists skipped changes
  as keep again; Ctrl-C cannot stop an apply between files, only at a merge question; a delete you
  also made shows as a conflict and keeps the copy; `m` is offered where git is missing, and then
  says so; note rows can be selected; a keys-file shortcut part-typed is not shown; on tiny
  terminals wrapped lines draw past the screen; removing a copy takes as long as its file count; a
  copy holding a link change is removed only by discarding it.
- **Applying:** a replaced file keeps its old permissions less your `umask` (664 becomes 644 under
  022, as git's checkout does), and its owner becomes you, on Linux and macOS; on Windows it takes
  its folder's permissions, losing its own and a hidden flag. A read-only file, or one another
  program holds, fails with a raw error. A change of folder name in letter case only keeps the old
  spelling. Empty folders are left after deletes. Long Windows paths give raw errors. Your binary
  file merged against the box's text file fails as `git merge-file failed`. A file the box adds
  named exactly `GIT~1`, where `.git` is a file, is a conflict, never written. A file another
  program changes in the instant between the last check and the replacement can be overwritten.
  After a crash or a refusal partway through a file, that file can be reported later as not
  applied or changed since, and after a crash during a change that only flips the executable flag,
  as applied; and a power cut can lose the log's last line or the last replacement.
- **Leaving:** `/exit` stops a running turn without waiting, so a write cut off midway shows in the
  review. In `never`, the file tools also refuse writes outside `/work` in the box, while shell
  commands can still write there. If `-p`'s request itself fails, the copy is kept without its
  `Changes kept for review` line. Closing the terminal, or a SIGTERM, while a copy is being removed
  at the end can leave half of it, without its record, for you to delete by hand.
- **A copy the host cannot remove** (a folder the box made unreadable, on Linux or macOS) is kept
  with one line, maybe without its record, for you to delete by hand.

### `tachi review`'s limits

- **Docker unreachable reads as no box** (Docker paused, or another `DOCKER_HOST` or Docker context
  in the other terminal), so a running session's copy could be opened or discarded.
- If Docker fails to answer when `tachi review` first looks for a session's box, the copy is opened
  as if Docker were not running, even if that box is still running.
- **A data folder shared across systems** (WSL beside Windows, a home folder on a network) can read
  a running session as gone, as there is no check of which machine a session runs on.
- **A crashed session's box still running, whose process number another program now has,** refuses
  the review until that program ends or the box is removed with `docker rm -f`.
- **Copies whose session still runs are listed** as waiting; opening one gives the busy line.
- **A launch killed outright** between the copy and the box starting leaves a copy `tachi review`
  never lists (its record still named `manifest.pending.json`), for you to delete by hand. A failed
  rename of that record ends the launch with a stack trace; the copy and the box are still removed.
- **The list counts one copy after another,** about 1.2 to 1.8 seconds each for a copy of
  Tachikoma's own folder.
- **It draws in full screen wherever it can,** ignoring classic mode, and the report of an earlier
  apply and any keys-file problems print just before full screen covers them.
- **Closing the terminal, or a SIGTERM, during a discard** can leave half the copy.
- **While a copy-mode session still runs,** `tachi review` in another terminal applies a writing
  subagent's kept copy straight to your project, saying the session's copy is gone; a nested
  writer's kept copy whose parent's copy is still in use goes to the folder the parent merged into,
  saying the parent's copy is gone.
- **A kept copy whose merge finished, then crashed before the copy was removed,** is still listed,
  and can be opened again.
- **A copy whose last merge could not be fully undone** cannot be opened until the undo works, as
  each opening tries it again and stops with its line. It can be discarded, and a discard goes on
  after a merge log it cannot read or an undo that fails.
- **A copy whose changes are all git-ignored** asks `Merge these 0 changes into <folder>? [y/n]`.
- **A parent writer's copy reopened after a merge that finished and then crashed,** whose next merge
  was undone, still takes a nested writer's changes into that kept copy, where they wait; and a
  parent's copy whose newest merge log cannot be read counts as kept.
- **Discarding a parent writer's copy first undoes its nested copies' cut-off merges,** even when
  the question is then answered no.

### Writing subagents' limits

- **A copy taken through a running box is slow.** On the PC Tachikoma was built on, its own folder,
  15,766 files and 199 MB with `node_modules`, took 1,973 s (about 33 minutes) through the box,
  against 74 s on that machine with no box. Most of it goes to listing each folder on the way to
  every file and reading every file a second time.
- **A merge into a folder a box runs over can be a little slower than one on your machine.** On the
  PC Tachikoma was built on, a merge of 300 small files (200 added, 50 changed, 50 deleted) took
  17.7 s through the box, against 16.0 s with no box (one run each). A merge adding 2,000 files took
  113.2 s through the box. The added and changed files' contents go into the box in one stream, one
  file at a time, each file's answer waited for before the next is sent. A merge that fails part way
  is taken back one file at a time: taking back 300 files took 199.4 s on the same PC.
- **A box started by a Tachikoma older than 12b** carries no label naming its folder, so a launch's
  recovery of a cut-off merge, and `tachi review`, cannot see it running over that folder, and go
  ahead as if no box ran there.
- **A writer's container whose removal Docker cannot confirm** keeps its room counted for the rest
  of the session, so where only one writer fits, as on an 8 GiB Docker, later writers wait until
  they are stopped, and a `-p` run waits with them.
- **Through a box, links are copied more strictly than on your machine:** a link leading outside the
  project to nothing is left out as leading outside, not nowhere; and a link leading back in through
  a link outside, or an absolute link spelled in other letter case, is left out where a copy on your
  machine keeps it.
- **In a writer's box, a link inside `/work` leading outside** is refused with the box's own words,
  not the line naming the subagent's copy.
- **Through a box, a merge leaves out any path part spelled `.git` or `.tachikoma` in any letter
  case,** such as a real `.GIT` folder on a folder that minds case, which a merge on your machine
  would keep.
- **On Linux, a merge through a box can remove a file someone else put at one of its temporary
  names.** A merge writes each file first under a temporary name with a random part, such as
  `a.txt.tachikoma-restore.<id>.<random>.tmp`. If a file is put at that exact name in the moment
  after Tachikoma removed its own file there and before the merge's take-back clears the name, that
  file is removed too: Linux can give a new file the number a removed file had, so the two look like
  the same file. Windows never does this. A merge on your machine, with no box, clears its temporary
  names by name alone, on every system.
- **A merge through a box can remove a file someone else put at one of its temporary names, on any
  system, in these cases.** While the merge runs, one file is removed by name: the one whose
  contents were being sent when the box's answer was lost, or that the box could not make for a
  reason other than its name being taken, or that the box made and then failed on without being able
  to say which file it had made. After a crash, the next launch removes by name the first temporary
  name the merge's log holds no answer for, whether or not that file was sent, but only when no
  earlier answer in the log had already stopped the merge; and a file the log says was made and then
  failed with no hash recorded.
- **After a crash, the next launch leaves alone** a temporary name the box said was already taken, a
  file there whose contents are no longer the ones the merge's log recorded, and every name after
  the one the merge stopped at. A file it cannot read is left too, but then the merge counts as not
  undone: the launch names that file and each later launch tries it again. A file with the same
  contents as the merge's own, put at that name by someone else, is removed, and so is a file put
  there in the instant between that check and the removal. A merge cut off by an older Tachikoma, a
  merge on your machine and a merge holding a case-only rename are cleared by name, as before.
- **A stop sent into the box is taken as the merge's program stopped.** Nothing checks that the
  program really ended before the merge is taken back.
- **A launch's recovery of a cut-off merge takes it that no box runs over the folder when Docker is
  not installed or not running at that moment.** It also recovers only a Tachikoma that has ended: a
  second launch while the first still runs does not recover the first's merge.
- **Only the temporary name itself is checked for a link.** A parent folder replaced by a link
  between the merge's look and its write, and a second hard link made to a temporary file, are not
  caught. A writer's file replaced after the check is caught by its hash, but its contents have then
  already gone into the box.
- **A Tachikoma older than 12d usually cannot undo a merge through a box that 12d or later was cut
  off in,** when that merge was sending files' contents: its log then holds rows the older version
  does not know. If the merge was cut off before any file's temporary name was logged, the older
  version still undoes it, as before. Otherwise it says the log `has a line that is not a merge log
  row` and leaves the folder as the cut-off merge left it. A merge of deletes only, a merge holding
  a case-only rename and a merge on your machine are not affected. The older version still settles
  the writer's copy: a copy that holds changes is kept for `tachi review`, with its log, and 12d or
  later undoes the merge at its next launch; a copy that holds no changes may be removed, its log
  with it (it is left while a copy of a writer it started is still waiting), and the merge can then
  no longer be undone from the log. The older `tachi review` will not open such a copy, and
  discarding it there removes the log too. 12d and later keep such a copy themselves (below).
- **A writing subagent's copy whose merge log cannot be read is kept.** The launch says what is
  wrong with the log, undoes nothing and removes nothing, and the copy stays, with its log, even
  when it holds no changes. `tachi review` lists it and will not open it; discarding it there
  removes the log too. Until then each launch says the log's line again.
- **Closing the window while a merge is checked** waits for the one copy or `git merge-file` run
  under way, which cannot be cut short. A merge whose write hangs while the window closes keeps the
  terminal busy until Ctrl-C.
- **Two writers refused at the same moment** can fail one with a raw `ENOENT` in its `was not
  started` line, and leave an empty folder in `writers/` in the data folder; starting it again
  works.
- **In copy mode, a launch's recovery of a merge into the session's copy** does not take that copy's
  own lock, and empty session folders in `writers/` are not removed.

### Shift+Enter's limits, in Windows Terminal

- **tmux inside Windows Terminal gets no Shift+Enter;** Ctrl+J, or a backslash then Enter, still
  make a new line.
- **Over ssh from Windows Terminal, Shift+Enter sends the prompt:** ssh does not pass on
  `WT_SESSION`, so Tachikoma never turns on Windows Terminal's win32 input mode. Ctrl+J, or a
  backslash then Enter, make a new line.
- **Typing a character with Alt and its code on the number pad** is not supported there
  (untried).
- **Some keys do nothing while Tachikoma runs there:** Ctrl or Alt with a key Windows gives no
  character for, except Ctrl+Space; and F13 to F20. The arrows, Home, End, PgUp,
  PgDn, Insert, Delete, F1 to F12, Enter, Backspace and Tab do work with Ctrl and Alt.
- **AltGr is told apart only by the character it makes,** so Ctrl+Alt with a key that makes a
  character types that character.
- **A key's report that arrives in two pieces more than 20 ms apart,** Ink's own wait, is not read
  as one key.

### Saved sessions' limits

- **A crashed window's session can stay marked open** when another program has since taken the
  crashed window's process number: it then opens as a copy, and the 30-day sweep keeps it, until
  the computer restarts.
- **Two launches at the same moment** can both take over a crashed window's mark on one session,
  and a copy being made can race another launch's sweep.
- **A hard kill in the moment between marking a session open and writing its copy** leaves a stray
  `<id>.lock` file, which the sweep never deletes.
- **A copy made for a launch that then fails** for another reason, such as Docker not running for
  the sandbox, stays in the list as a session of its own.
- **Subagents across a crash:** a background subagent that finished just before the crash, whose
  answer had not yet reached the model, reads as finished, so the model is not told its answer was
  lost. When the line saying a subagent failed or was stopped cannot be written, nothing says so,
  and a resume tells the model its answer was lost. The same goes for a subagent stopped while it
  waited to start, when the first line of its file cannot be written. When the line saying it was
  reported lost cannot be written, the next resume reports it again.
- **A file standing where a project's sessions folder should be** makes `tachi -c` and `tachi -r`
  end with Node's crash report, a stack trace naming `ENOTDIR`, and `/resume` give the same
  error in a red line.
- **When a shortening or `/clear` reads the instruction files again,** files outside the project
  are judged in groups, as at the launch: a new one found in the same group as one you allowed
  at the launch leaves both out.
- **Ctrl-C twice** lets the session's mark go before the stopped turn's last lines are written, so a
  window that opens the session in that moment opens it as its own, not as a copy.
- **Reopening reads every saved session in the folder,** for `tachi -c`, `tachi -r` and `/resume`,
  so hundreds of large ones can take a second or more, and the first read longer.

### Rewinding's limits

- **Only the file tools' changes are put back:** a file that only a shell command, an MCP tool or a
  hook changed is not tracked, nor is a shell command's change to a file in a turn before the
  lead's first edit of it.
- **Folders the lead made stay** after Restore code.
- **The short gap before the swap:** a change another program makes between the last check and
  the rename is not caught; the rename replaces it. Copy mode's review has the same gap, and in the
  sandbox it is one Docker call longer.
- **On Linux, Restore code can remove a file someone else put at one of its temporary names.**
  Restore code writes each file first under a temporary name with a random part, such as
  `a.txt.tachikoma-restore.<id>.<random>.tmp`, and keeps a note of that name until the file is in
  place. When a put-back is cut short, as by a crash or the box stopping, the next Restore code, or
  the next opening of that session, clears the name, removing a file there only while it looks like
  the one Tachikoma made. If Tachikoma's own file is gone by then, and a file was put at that exact
  name in the meantime, that file is removed too: Linux can give a new file the number a removed
  file had, so the two look like the same file. This holds with and without the sandbox. Windows
  never does this.
- **Big files take disk:** copies have no size limit, and they and the safety copies stay until the
  session is cleaned up, 30 days after its last use unless `cleanupPeriodDays` says otherwise.
- **Long-term memory keeps what it has:** saved turns, and a turn being saved at the moment of the
  rewind, stay in memory; if that save then fails partway, part of the turn may stay.
- **A branch cannot restore code from before the branch,** nor can a `--fork-session` copy or the
  copy opened when another window has the session. If power is lost while a branch is written, its
  last line, saying it holds no file copies, can be cut short; it still holds no copies, so nothing
  is put back for those prompts.
- **Code is restored only for prompts all typed where the window works now:** each copy-mode
  launch makes a fresh copy, so after a restart in copy mode no earlier prompt's code can be
  restored, and after a resume under another sandbox setting none from before the resume.
- **No code restore for prompts older than the 100 most recent,** nor for a prompt at or before one
  typed in a `-p` run or in a launch with the setting off.
- **When Tachikoma cannot record anywhere that a file's copy is missing,** it refuses that edit,
  and says how to switch file copies off. That takes the list of copies, the conversation file and
  a small marker file in the session's folder all failing to be written; once saving has stopped,
  only the marker file is left.
- **A marker file cut short in exactly one place,** just after its reason, by a crash while it is
  written, reads as the older kind, so the line above the choices can say the list of copies could
  not be written when saving had really stopped. A cut anywhere else reads as `the record of its
  file copies is damaged`.
- **A gap marker cut short before its number** (a crash at that moment) stays, so that session
  refuses Restore code for every prompt from then on.
- **Copy mode's applied changes stay:** Restore code changes only the box's copy; what the review
  already applied to your folder is not undone, and the review's backups in `.tachikoma\backups`
  are the way back.
- **No rewinding in `-p`.**
- **An older Tachikoma** opening a rewound session shows it as it was before the rewind, and counts
  the new lines as damaged.
- **In classic screen mode** the lines from before a rewind stay in the terminal's scrollback, above
  the divider. In full screen, after Restore code and conversation, the redraw replaces the
  copy-mode line and the question shown before it.
- **Permission bits and symbolic links have been tested on Windows only,** where permission bits do
  not exist and the link tests use junctions. Keeping a file's bits (the executable flag, or a bit
  the system's mask would take away) and refusing a symbolic link, one before a `..` in a path
  included, are untested on Linux and macOS outside a real box, until release 14 adds those
  systems to the tests.
- **OneDrive files kept only in the cloud,** and anything else Windows marks as a link, are refused
  as `it is a link`, at the copy and at the restore.
- **File names on Windows:** a file is matched by what it is, so `A.txt` and `a.txt` under one
  prompt keep one first copy, and a short (8.3) name on the way is followed. But a file with two
  names (a hard link) reached by a third spelling is refused as `it is not a plain file`.
- **Leftovers:** a session never restored again in a place keeps that place's leftover files; one
  left in an earlier copy-mode launch's copy is never cleared, as each launch's copy is a place of
  its own; Docker stopping while a put-back makes its folders leaves them, empty, with no record;
  and a folder swapped away after the new file was made takes that file with it. Leftover files
  are named `<name>.tachikoma-restore.<pid>.<8 hex digits>.tmp` and are safe to delete.
- **A file Docker stopped on** during its last step is `may or may not have been put back`; the
  next Restore code asks about it.
- **After a crash during a writing subagent's merge,** Restore code may not know what some of its
  files last held: those recorded just before the merge's log began, and those of a merge that
  finished but crashed before their last record. It counts them as changed since, so the next
  Restore code names them in its question first. A record cut short by a disk
  error, while the session went on, can be written again at a later launch, which resets what
  Restore code knows of that file's last state.
- **Esc while Restore code is still looking at the files** is acted on only after the look: the
  question still comes if a file changed, and after a yes, or at once with no question, every file
  is named in `Restore code was stopped before these files were put back: <names>.` No file is
  touched.
- **The interrupted-restore notice names its files by their full paths,** where the other
  rewinding lines name them from the project's folder, as the conversation does.
- **Another window's session:** a copy made because another window has the session (`-r` or
  `/resume`), and a `--fork-session` copy whose original another window has open, leave the
  original's leftovers to that window, and the original's notice is said again when it is next
  opened.
- **`-p` sends its prompt only after** an interrupted restore's clean-up has ended, which in the
  sandbox means Docker calls first.
- **A summary that does not fit** is still paid for: its request is made before the size check.
- **A "not offered" line taller than the screen** makes the list taller than the screen; this
  takes a terminal far too short for the list.

### The private folders' limits

The check that a folder is private, with its owner check on Windows (see [Saved
sessions](#saved-sessions)), leaves these open:

- **On Windows, a folder the Administrators group owns is accepted,** as a file is.
- **On Windows, a folder Tachikoma may not read or repair** fails with Windows' own command error,
  not words of Tachikoma's.
- **The folders above the one checked are not looked at,** and a missing folder is made through
  them. When the data folder itself is refused (it holds the ChatGPT login and the MCP sign-ins),
  the launch goes on making and writing the folders beneath it, each checked on its own.
- **On Windows, a junction to another volume is not caught as a link.**
- **A folder that has passed its check is not looked at again in that run,** and a session's
  saving or the error log, once stopped by a refusal, stays stopped until the next start.
- **On Windows, the last look at a folder's permissions comes straight after their repair,** so a
  change another program makes then is seen only by the next start; and the folder's owner is read
  once, at the first look, not again before the repair.
- **The session list and the clear-out of old sessions do not go through the check:** the
  clear-out, `tachi -c` and `tachi -r` work in a sessions folder before anything is checked, and
  `/resume`'s list goes on reading it after a refusal.
- **When the saved MCP sign-ins cannot be read,** `/mcp` offers no Sign out. A server that starts
  says why in its own failed start; one that does not start shows nothing.
- **If the "Don't ask again" answer to the memory question cannot be saved,** nothing is said, and
  the next launch asks again.
- **In copy mode, the launch's clean-up at exit may still remove a copy folder** at that path
  after the check has refused it, and through a link would empty the folder the link points to
  (that last part inferred, not tried).
- **A window refused the memory folder still leaves the hub when it closes,** which can rewrite
  the hub's record and ask for a stop of the hub.
- **The prompt history says once a window that it cannot be used;** later failures in that window
  are not said.

### `/export`'s limits

- **Links in the folders above the file are followed;** only a link at the file's own name counts
  as a file already there.
- **On Windows, a path is taken as Windows takes it,** not as a shell would: `~` is a name in the
  project, not your home folder; `out/` names a file `out`; and `C:foo`, `nul` and a name with a `:`
  stream in it (`notes.txt:part`) mean what they mean to Windows.
- **The file gets ordinary permissions,** as any new file in its folder does, unlike the private
  transcript it comes from.
- **A very large copy can be lost:** a terminal can refuse a copy (OSC 52) that big, which matters
  where only the terminal copies, as over SSH, and Tachikoma cannot tell.
- **After a shortening, `/export` writes the conversation as the model has it now,** starting from
  the summary; the earlier messages are in the transcript only.

### Shortening's limits

- **Claude models before 4.5** refuse a request when it and the room kept for the reply
  (64,000 tokens) pass the window together, in words Tachikoma has not recorded, so that error ends
  the turn.
- **The size estimate can be off:**
  - it leaves out the newest reply's thinking, so it can run low; the "too long" answer then
    shortens;
  - Anthropic's exact count ran 49 tokens short of the real request at a window of 1,000,000 tokens
    (measured), so a request counted just under the window can still be refused, and is then
    shortened;
  - when Anthropic's count fails and the estimate says the request will not fit, the summary may
    not have been needed;
  - while Anthropic's own fallback model keeps answering for the lead, every request is counted
    exactly, one more call each.
- **A failed lookup of an Anthropic model's window is not tried again until the lead is switched.**
  Meanwhile the status line shows no "% left", no request is checked against the window, and a
  request holds at most 100 pictures.
- **What a shortening keeps can stop it fitting:** the files read back can alone take the new
  history over the window, and the shortening then fails (`even shortened, it does not fit the
  window`). The latest round of tool calls, kept as text, does not say which calls failed. The
  summaries of two halves are not split again when combining them is too long (`the summaries of
  its pieces are too long to combine`).
- **`--fallback`'s retry of a refused turn is not checked or shortened;** a "too long" answer to it
  ends the turn with its own error.
- **A lead the settings file sets, or `/resume` or a launch with `-c` or `-r` brings back, is
  used without the check `/lead` makes,** so a conversation too big for its window is shortened
  only by the next request's check or its "too long" answer.
- **`/autocompact` set below what a shortened conversation keeps** (its summary, prompt and files)
  summarises again at every prompt.
- **A failed `/autocompact` shortening sends the request anyway,** also where the window is not
  known, so the request can still be too long for the model.
- **`/autocompact` stays as set across `/clear` and `/resume`** in a window, and the settings file's
  `"autoCompactWindow"` and a typed `/autocompact` replace each other, the later one winning.
- **`tachi -p` says nothing when it shortens,** and `-p --json` has no line for the shortening
  itself, only the summary request's `usage` line, marked `"summary":true`.

### The look's limits

- **A light terminal that does not set `COLORFGBG`,** Windows Terminal among them, gets the dark
  look until `"theme"` is set to `"light"`.
- **A font without block or box-drawing characters** shows the Tachikoma and the boxes as gaps or
  squares. `NO_COLOR` gives the plain Tachikoma on any terminal; there is no setting for it alone.
- **A terminal set to draw such characters two columns wide,** as some East Asian setups are,
  wraps the prompt's lines, the boxes' borders and the Tachikoma's rows, and the rows under them
  are drawn out of place.
- **A quote line too long for the screen** shows its `│` on its first row only.
- **List numbers are not padded,** so the text of item `9.` and item `10.` does not line up.
- **Named HTML entities show as written** (`&amp;`); numbered ones (`&#60;`) show as their
  character, except `&#38;`, which shows as `&amp;`.
- **With `TERM=dumb`,** bold, italic, underlined and struck text show as plain text, as the
  terminal is sent no styles.
- **A long paragraph full of unmatched `*` is slow to draw:** in a test, 12,000 characters took
  0.9 s and 24,000 took 3.9 s, each time it is drawn: when the reply arrives, at `-c` or `-r`, and
  at each `/tasks t3` for a subagent's answer. A reply under 10,000 characters took under 0.3 s.
- **VS Code's terminal and WezTerm on Windows get no links,** as in Claude Code, whose check this
  is; `FORCE_HYPERLINK=1` turns them on.
- **An address inside inline code looks no different with links on,** as inline code is already
  blue; it opens all the same.
- **An address followed straight away by `}`, `]` or `|`** takes that mark into the link, so it
  opens with the mark on the end (`https://a.b/c}`). With a space between, or inside `()` or
  quotes, it does not.
- **In classic, an address in a row cut short with `…`** ends in a blue `…` that does not open.
- **`&amp;` in a markdown link's address opens as written,** not as `&`.
- **A table too wide for the screen is shown as written,** and there a `www.` address inside a
  refused link (such as `[x](file:///www.a.b)`) still opens.
- **In Windows Terminal an address still opens with Ctrl+click when links are off**
  (`FORCE_HYPERLINK=0`): the terminal finds addresses in plain text itself. It isn't blue.

### Hooks' limits

- **Hooks run with your full permissions,** on your machine, outside the sandbox.
- **The numbers are Claude Code's,** from its documentation: the time limits, the 30 s at the
  switch events among them, the 10,000-character cap, the limit of 8 Stop blocks, Notification's
  6 s and 60 s, and PostModelSwitch's 5 s wait. None was measured for Tachikoma.
- **`transcript_path` is Tachikoma's own session file,** whose lines a script made to read Claude
  Code's will not understand.
- **`if` hooks are left out, `asyncRewake` runs as plain `async`, and `CLAUDE_ENV_FILE`,** where a
  Claude Code session-start hook sets variables for later commands, is not given (none of these is
  planned to change).
- **In copy mode a hook cannot reach the copy:** it runs in your own folder, so a hook that changes
  files, such as a formatter, does not change the ones the model works on.
- **On Windows, a hook with `args` must start a real `.exe`** (Claude Code's limit too). Only `.exe`
  files are looked for on PATH, so a bare `npx`, or any other `.cmd`, gets `could not start (not
  found on PATH)`, and a `.cmd` or `.bat` given by its full path cannot be started without a shell
  either. Leave out `args` to run one through the shell.
- **A hook that leaves a program running in the background, holding its output,** is reported as
  out of time, as its output never ends; redirect that program's output. On Windows that program
  is not stopped then, if the hook itself has ended.
- **A hook's output is read whole,** so a runaway hook's output is held in memory until its time
  limit ends it.
- **A subagent's hook runs are kept for its whole life,** each hook's output held in memory,
  though Ctrl+O shows only the lead's.
- **A turn stopped while hooks run** shows no line for a hook that had already failed, and Ctrl+O
  lists none of that turn's runs.
- **In live link on Windows,** a backslash in a path the model gives is a folder separator to a
  hook, but part of a file's name in the box.
- **Windows' name quirks in a rewrite,** a trailing dot or space, a `:stream`, an 8.3 short name,
  reach the sandbox as typed, where they are names of their own.
- **A failed subagent shows to PostToolUse as completed,** its text starting `<id> failed:`.
- **With a PostToolUse or PostToolUseFailure hook for Write in force,** `write_file` reads the file
  first to tell `create` from `update`, which in the sandbox is one more Docker call per write.
- **A subagent's hooks are sent the lead's `effort`,** not its own model's.
- **`duration_ms` counts the time a permission question was open,** and the time auto mode's judge
  took, as Tachikoma's checks run inside the tool.
- **A question still open when a hook stops the turn** stays on screen until answered, and the call
  is not run whatever the answer. If auto mode was paused, a yes to that question leaves it paused,
  as nothing was approved to run; Esc does not lift the pause either.
- **Just after a live edit of the hooks,** while a call runs, Tachikoma can decide the call needs
  its result's parts for a hook that is then gone, or the reverse, so a hook may be sent the result
  as plain text in place of its shape. This is harmless.
- **With several subagents running side by side,** the hooks' text for the model after their calls
  comes in the order the calls finish.
- **Esc while a UserPromptSubmit hook runs** leaves that prompt's pictures marked sent, and its
  words are in the Up history as text only, so a picture in it must be added again.
- **Esc while the first prompt waits for the SessionStart hooks** drops that prompt with no line
  saying so; its words are in the Up history.
- **A blocked prompt holding a picture numbered before a `/resume`** takes a new number when sent
  again, leaving a gap in the numbers, which is harmless.
- **A picture marker can outlive its picture:** if you press Ctrl+G a second time while the first
  is still waiting for the terminal, and a picture fails to load meanwhile, a blocked prompt's words
  given back to the box may keep a marker for the picture that is gone (very rare).
- **The limit of 8 counts Stop blocks in a row,** so a model that calls a tool between blocks can be
  kept going without end: Esc stops it in the window, Ctrl-C in `-p`.
- **A turn shortened while Stop hooks keep it going** puts their feedback under "The latest round of
  tool calls, and their results:" in the shortened conversation.
- **A signal runs no SessionEnd,** as Tachikoma then ends at once: closing the terminal, a SIGTERM,
  or a kill; nor does a crash that ends the window. `-p`'s first Ctrl-C stops the turn, and the run
  ends as usual, SessionEnd included.
- **When the shortening's line cannot be written** to the session's file, the conversation is
  unchanged, though its PreCompact, PostCompact and SessionStart `compact` hooks have run.
- **The working line shows only the lead's hooks' `statusMessage`,** not a subagent's hook's, nor
  an `async` hook's.
- **Ctrl+O reads each run on its own,** so when one hook rewrites a call and another says
  `"continue": false` at the same event, it still shows the first one's rewrite, though the call was
  not run with it.
- **`Git Bash was not found...` shows only at launch,** not when a live edit adds a hook that a
  shell runs; that hook runs in Windows PowerShell all the same.
- **An `async` SessionStart hook that ends after the first prompt is sent** is not in Ctrl+O's
  list for that turn.
- **On Windows, `async` hooks still running at exit are stopped one after another,** each taking 2
  to 4 seconds, so several can hold up the exit.
- **Two hooks with no `statusMessage` that run the same program,** such as two `jq` filters, have
  the same name on Ctrl+O; a `statusMessage` tells them apart.
- **A PermissionRequest hook that allows everything** turns off the dangerous-command and
  protected-path warnings, and in `-p` runs calls that would otherwise be refused.
- **After a PermissionRequest rewrite,** the call's line on screen still names what the model
  first asked for, as after a PreToolUse rewrite.
- **StopFailure's kinds are partly Tachikoma's choice,** as Claude Code's documentation does not
  say which status or ending is which.
- **`to_model` and `from_model` drop the provider,** so one model reached through two providers
  looks the same to a hook. The name a switch hook's matcher is tried on, a dated Anthropic name
  without its date, is a reading of ours: Claude Code's documentation does not say how it makes it.
- **`prompt_cache_warm` counts only the lead's own replies,** not auto mode's judge's, a
  shortening's or a fallback's requests, so it can say the cache is cold while Anthropic still
  holds it.
- **After `/resume`, PostModelSwitch is sent `context_tokens: 0`,** and so a cache cost of 0 where
  the model has a price, and `prompt_cache_warm: false`, as Tachikoma's count of the
  conversation's size, and the time of the lead's last reply, start again on a resume and are not
  known until the resumed session's first reply.
- **After a `/lead` that shortened the conversation, PostModelSwitch's `context_tokens` is an
  estimate,** from the old lead's tokens per character, not a count.
- **Notification has only four kinds,** and FileChanged and CwdChanged never run
  ([not yet](#not-yet)).
- **The first time Tachikoma reads the settings file after its launch,** at once, or when a file
  missing at the launch is made, ConfigChange runs only if the read changes something in force:
  an edit made before then that changes only spacing, or only an entry that waits for the next
  launch or that a flag fixed for the session, or that only loosens the dangerous-command check,
  runs none.
- **Saving the settings file again with the very same text** normally runs no ConfigChange. It can
  run one when the editor empties the file while it saves, as Notepad does, and Tachikoma happens
  to read the file in that moment.

### MCP servers' limits

- **`host` servers, and every server without the sandbox, run with your full permissions** on your
  machine. In copy mode a `host` server works in your real folder, so what it changes is outside
  the copy and its review.
- **Trust is your word.** Tachikoma cannot see what a tool does, so a tool trusted as read-only
  that writes runs without a question.
- **The numbers are Claude Code's,** from its documentation, and none was measured for Tachikoma:
  a server's 30 s to start, a remote request's 60 s, the 300 ms before a server is killed, a
  `headersHelper`'s 10 s, the 4,096 and 16,384-character description cuts, the 5 search results,
  and an `mcp_tool` hook's 600 s and 30 s. The 64-character name limit is OpenAI's; the
  30,000-character cut is Claude Code's, its cut for a command's output; the 60 s wait for a
  resource or prompt list is the MCP library's.
- **A yes covers the entry, not the files it runs,** as in Claude Code: a pulled change to the
  project's `server.js`, or an `npx` package named without a version, runs without a new question.
  A question's `(sets ...)` and `(sends ...)` name the variables, never their values.
- **`.mcp.json` is read at the launch only,** has no size limit, and, saved as UTF-16, gives a
  garbled could-not-be-read line, as `settings.json` does.
- **The refused-address line shows the address as written,** so a key written into it directly,
  not through `${VAR}`, is shown.
- **Programs on PATH, on Windows:** with both `Path` and `PATH` set to different values, the lookup
  reads the last one, while Node's start keeps `PATH`; and a broken link with the program's name in
  an earlier PATH folder is taken, and fails at the start with its line. Reading the project's
  answers starts PowerShell twice at the launch, as the prompt history does.
- **Off Windows, only the server itself is killed** at exit, not the programs it started, and a
  server's child that keeps its output open makes the close wait about 4 s.
- **A remote server cut off mid-answer, while it streams one,** is not seen as gone: that call
  waits out its limit, 60 s by default, and the next call finds the drop.
- **Input schemas:** the MCP library refuses a server's whole tool list if one tool's schema is not
  an object at its root, so that server fails to start with the library's words. A root `anyOf` or
  `oneOf` whose branches hold their own `anyOf`, `oneOf`, `allOf` or a `$ref` names no parameters
  for them, and a root `$ref` is passed on as written. A schema marked draft-04 is left out with
  the checker's words. Schemas are compiled, not checked against JSON Schema's own rules, so one a
  provider refuses for another reason can still fail a request. A `pattern` that plain JavaScript
  takes but strict Unicode mode does not, such as `^[\w-.]+$`, leaves its tool out with the
  could-not-be-read line, as the library reads patterns that way. The model is not told which tools
  were left out, as Claude Code tells it.
- **Tool search:** a newly loaded tool, and a server's tools ready late, change the request's tool
  list, so the conversation is written to the provider's cache once more at that request. A
  server's instructions go into `tool_search`'s description as written, so a line break in them can
  look like another server's entry. Loads are not saved if the round fails after the search, so a
  resume loses them. A first tool over 30,000 characters on its own hides the lines after it in the
  answer. A subagent's `Not ready:` lines name every server not ready, trusted tools or not.
- **Thinking across a change of tools:** once the request's tools change, the model goes without
  its thinking from before the change, as Anthropic refuses thinking made under another tool set.
  Through OpenRouter to a Claude 5.x model, the reasoning OpenRouter returns is sent back as it
  came, as other models there need theirs, so an upstream account that enforces the rule may refuse
  that step.
- **Hooks:** an `mcp_tool` hook's answer of structured content alone reaches it as its JSON text,
  which is read as the hook's JSON answer, as a command's printed `{...}` is, so it is never plain
  text for the model, and a field such as `"continue": false` in it acts. When an earlier hook gives
  an `updatedMCPToolOutput` that is not text and a later one gives text, the first in the file is
  kept, the text is lost, and Ctrl+O does not say so.
- **Live edits:** the `MCP servers changed` line says `restarted` for a changed entry that then does
  not start (a `host` or remote one with the sandbox's network off, with `sites` a `host` one or a
  remote one not listed or at a local address, or your entry was removed, uncovering a project's
  one that waits for a yes). With the sandbox's network off, or `sites`, `/mcp` may read a
  project's answers for the first time, so their notes, or the could-not-be-read line, can come
  then or at a later edit. A box server added, removed or changed by an edit does not reach a
  writing subagent already started: it keeps the servers it started with until it ends, its calls
  still checked as before. An edit of trust does reach it.
- **Sign-in:** Sign out does not ask the service to cancel the tokens. Two windows renewing one
  token at once, where the service hands out a new one each time, may lose that sign-in. Esc after
  the browser sent the code back may still save the sign-in, which counts from the next launch.
  Tokens are kept by the address with its `${VAR}` filled in, so a new value of a variable in it,
  or a changed slash, letter case or `:443`, means signing in again. Another program on this
  computer could open the printed start address first, as with `/login chatgpt`. Services that need
  a client secret are not supported. A wider scope a server asks for later (a 403
  `insufficient_scope`) is not asked for, as a sign-in never starts in the background. For an entry
  that can sign in, its own `Accept` header gives way to the library's. Sign-in details gone
  between the launch and Sign in give `Sign-in to <name> failed: ` with no reason. The MCP
  library's own `[mcp-sdk]` warnings are kept off the screen for the whole run.
- **Forms:** a text field types only at its end, with no cursor to move. A text field's
  `minLength`, `maxLength` and `format`, and a pick-several's `minItems` and `maxItems`, are not
  checked by Tachikoma. A remote call's limit, 60 s by default, keeps counting while you fill in a
  form, so a slow answer can outlast its call. A visit counts as done once the browser opens,
  without waiting for the server to say so. Ctrl-C in a field declines the form but does not stop
  the turn. A form that comes while the model list, `/resume` or `/mcp` is open starts that list
  again from its top. Keys typed past a form's last field go to what is underneath, such as a
  waiting question. A visit asked with no turn running, after a turn Esc stopped, is declined at
  once, with no line. Elicitation hooks always run as the lead's, so a subagent's form sends no
  `agent_id`.
- **Resources and prompts:** `-p` sends `@<server>:<uri>` and `/<server>:<prompt>` as plain words.
  Resource templates are not listed. Only the text and pictures (png, jpeg, gif, webp) of a
  resource or a prompt are taken; the rest, such as a PDF, an embedded resource or audio, is left
  out without a line. A prompt's text is not cut. Words after a prompt that takes no arguments are
  not sent to the server. A server whose resource or prompt list never answers holds a send that
  picks from it for up to 60 s, the library's request limit, or until Esc. A server whose name
  holds `:` or `/` offers no resources or prompts, nor do two servers whose names differ only in
  letter case, for the ones they share. A prompt command's missing argument is found after
  UserPromptSubmit, so that hook sees, and may log, a prompt that is then not sent. Esc during the
  first prompt's wait for servers refuses a prompt that names a starting server's resource or
  prompt (`not ready (starting)`), where any other prompt is sent without the late servers. A
  reconnect shared by a tool call and a read can say `was connected again.` twice.
- **`-p` and Ctrl-C:** in a `-p` run, Ctrl-C also stops every local server, as they share
  Tachikoma's console. Their stop lines say to reconnect from `/mcp`, which `-p` has no use for,
  and SessionEnd `mcp_tool` hooks then find them not running.
- **A restart's gap:** a call that lands while a server restarts, a gap of up to 300 ms, gets the
  MCP library's `Not connected`. A server outside the box that is reconnected twice in quick
  succession, or removed and added back, can start its new copy while the old one still has up to
  300 ms before it is killed; for that moment both run, and can clash over a lock file or port.
- **Servers in the box:** with the network on, one can reach the whole web, and with `sites` the
  listed sites, and in live link it writes your real files, as the box's commands do. A
  program missing from the box shows only when the server starts. A command file that is there but
  cannot be run is reported as not found in the box, whose advice about `host` does not fit then;
  a command that is one of bash's own, such as `cd`, gives a less clear reason; and a command
  starting with `-` reads as not found. Some `env` names are bash's own: bash refuses `SHELLOPTS`,
  `BASHOPTS`, `PPID`, `UID` and `EUID`, and replaces or drops `_`, `RANDOM`, `SECONDS`, `LINENO`,
  `SHLVL`, `OPTIND`, `BASHPID`, `FUNCNAME`, `GROUPS`, `BASH_SOURCE` and `PIPESTATUS`.
- **A project's answers:** going back to release 8c after a yes given for the box, 8c reads it as
  its own yes and starts the server on your machine. A newer answer given in 8c does not replace
  this release's answer for this computer. An answers file edited by hand, with a setup that is
  not text, counts that answer as release 8c's.
- **`headersHelper`:** `"headersHelper": ""` is taken, and fails at each connection with `it
  printed something other than a JSON object of text values`. A helper's output has no size limit
  for its 10 s, as a hook's has none. A header value with a character beyond Latin-1, such as `€`,
  passes the helper's check, then fails with Node's own error, which shows that character. With
  sign-in, a 403 asking for a wider scope fails its call and runs the helper again, and the wider
  scope is never asked for.
- **Refreshes:** reading a resource or a prompt does not wait for a refresh, so a read during one
  can fail. A call waits for one refresh at most. A connection that drops during a refresh is made
  again beside it, and starts no refresh of its own on a 401 or 403 until the first one ends. A
  call approved just after a refresh failed is told the server stopped, not why. A server that
  says its tool, resource or prompt list changed after the helper's token ran out has the new list
  refused, and no refresh starts, so the old list stays until the next tool call, resource read or
  prompt refreshes. A 403 for a reason other than the token, such as a tool the server does not let
  you use, runs the helper and reconnects at each such call.
- **Redirects:** one from `http://` to `https://` at the same host counts as another site, so it
  fails. An entry with no headers redirected to another site fails with the MCP library's own
  words, which show the new address with its path. Once a connection has refused a redirect, a
  start that then fails for another reason can still give the redirect line.
- **`ws` servers and client secrets are not supported:** Claude Code's `ws` kind is left out with
  its line, as MCP itself has no WebSocket transport, nor has its library. Claude in Chrome cannot
  be used: it is part of Claude Code, not a server Tachikoma can start.
- **On a narrow window, a long error in a `/mcp` row** about the resources can push the prompts'
  part off the row's end, as long rows are cut.

### Long-term memory's limits

- **If the last window crashes, the memory server keeps running** until a later Tachikoma uses it
  and exits.
- **A window that crashes leaves its "in use" file** in `memory/home`; it is ignored after 27 s but
  never removed.
- **Lessons come only from a failure followed, in the same turn, by a call doing the same job that
  works.**
- **The language model is English-focused.**
- **With an older MemPalace of your own there is no shared server,** so several windows' writes
  take turns.
- **With an older MemPalace of your own that cannot look entries up by label,** a turn cut off by a
  crash may be saved twice.
- **If your own MemPalace program starts and then exits before it answers,** the reason shown is the
  MCP library's `Connection closed`, not why it exited.
- **After a newer Tachikoma has used the palace,** an older one has memory only while the newer
  one's server is running.
- **A session with replies from an Anthropic model that was saved before memory was on, or is
  resumed with memory switched the other way,** says once that its tools have changed, and its
  earlier replies are sent without their thinking.
- **A Tachikoma from before this release that resumes a session saved by this one** says some lines
  were damaged and skipped: they are this release's marks of where each turn ends and which turns
  are saved.
- **A turn with no typed message,** such as the model answering a finished background command, is
  not saved.
- **A turn cut off by a crash is not saved,** and neither are the turns of sessions from before
  this release.
- **A turn not yet saved when its session is copied** (by `/branch`, `--fork-session`, or opening a
  session another window holds) is saved only when the first session is resumed, and never if it
  is not.
- **A turn MemPalace refuses,** as it refuses text with a null character or only spaces, stays
  unsaved: `/memory` counts it, and each resume tries it again.
- **At exit, the turns not yet saved get up to 14 s.** What is left is saved when that session is
  next resumed, and never if it is not, as with most `-p` runs. The 14 s covers your last turn
  while the memory server is still starting: on one computer, the rest of a start and the first
  save of a long real turn, each at its slowest, add up to 2.6 s, and 14 s is 5 times that, with
  0.1 s added, rounded up. It does not cover another window saving many turns at the same moment,
  many turns of your own waiting or one saved in parts, or, in the window that has just set memory
  up, the memory server's first start, which took up to 7.8 s there.
- **If memory's first connection fails while Tachikoma is closing,** after its server started,
  nothing says so and nothing goes to the error log; the turn is saved at the next resume.
- **A lesson is shown only if it fits whole after the error:** a very long error gets no lessons,
  and a very long lesson is never shown.
- **A lesson still being asked for when you close the window is dropped;** a `-p` run waits for it,
  with no time limit: only Ctrl-C ends the wait.
- **A lesson request that fails says nothing,** and nothing goes to the error log.
- **A failure fixed while memory is not on** (off, not set up, still setting up or failing) is not
  asked about, then or later.
- **If you exit while memory is being set up,** the set-up stops, and the next launch asks again.
- **If "Don't ask again" cannot be saved,** nothing says so, and the next launch asks again.
- **While the window is closing,** `/lesson` says `Not recorded: Memory is not ready yet; try again
  shortly.`, and `/memory` shows no state.
- **`/memory`'s counts wait for a save already under way,** for up to 18.1 s; past that, the counts
  line is left out. The limit is 5 times the slowest wait measured, 3.6 s, behind a part of 100,000
  characters, on one computer. Not measured: two windows sharing one memory server; a save that
  hangs, whose requests can each take up to 13 s; the removal of a cut-off save's parts; the
  model's searches at the same time; a note of 100,000 characters; a lesson being written. One
  save took 5.3 s once.
- **uv is found only as `uv.exe` on Windows.**
- **On Intel Macs and on Windows on ARM, setting memory up should fail** (not tried): some packages
  have no ready-built file there for the Python it uses (3.13), so the set-up would stop with its
  reason, and memory stay off.
- **Setting memory up needs PyPI itself, not a mirror of it.** uv's package-index settings
  (`UV_INDEX`, `UV_DEFAULT_INDEX`, `UV_INDEX_URL`, `UV_EXTRA_INDEX_URL`, their log-ins and
  `UV_KEYRING_PROVIDER`) and uv's own settings file are not passed on, as uv is reported to refuse
  the exact install with them (uv issue #6349; not tried here). uv gets your certificate and
  Python-download settings: `UV_NATIVE_TLS`, `UV_SYSTEM_CERTS`, `UV_PYTHON_INSTALL_MIRROR`,
  `UV_ASTRAL_MIRROR_URL`, `SSL_CERT_DIR`, `SSL_CLIENT_CERT` and `NETRC`. Every other `UV_` setting,
  `UV_INSECURE_HOST` among them, is left out.
- **The model's download does not use your proxy settings** (`HTTPS_PROXY`), so behind a proxy,
  setting memory up can fail at the model.
- **With an npm-installed `sfw.cmd` on Windows,** a path to uv holding a set variable's name
  between `%` signs (`%name%`) does not reach sfw whole.
- **A search uses only the first 250 characters of what it is given.**
- **MemPalace rewrites a search of over 200 characters,** so a long first message, or a long
  failure's lesson search, is searched by the part MemPalace picks.
- **When one of the two rooms of a "this project" search fails** (the project's own and the
  lessons), the search, and the note, give the other room's matches, with no sign that some are
  missing.
- **A note or a lesson can be at most 100,000 characters;** a longer one is refused.
- **A turn that repeats an earlier turn of the same project word for word** is not stored a second
  time.
- **Some broken palaces look like new, empty ones:** a palace folder that is missing or cannot be
  written, a deleted palace file, or a palace file with no language model recorded. Memory then
  shows as on until the first save fails.
- **A palace folder holding MemPalace's other kind of storage** (`chroma`) stops the memory server
  from starting: memory waits the 40 s start limit, then says `Memory is off: the hub did not start
  (exit code: 2).`
- **On Windows, the memory server's record can fail to be replaced while another window is reading
  it.** That window's join, or its mark that the server is stopping, then fails once.
- **Old copies of memory's set-up can stay on disk after an update:** when a window's own start of
  the memory server stops because another window's server already holds the palace, the window
  uses that server but does not know which copy it runs, so it leaves the old copies for a later
  launch to remove.
- **On Windows the memory server is stopped by force,** not asked to finish; this was tried only on
  servers that were idle.
- **Memory has been run only on Windows.** On Linux and macOS, the check made before the memory
  server is stopped (that the process is still the one Tachikoma started), and the wait for it to
  end, follow those systems' manuals and were not run; on macOS the check goes to the second.
- **A failed command's lessons are looked up by the command's first word and the first line it
  printed;** a command that prints its real message further down may be shown the wrong lesson or
  none.
- **How close a lesson must be to be shown was set on made-up failures and made-up lessons,** as
  there were no real lessons to measure.
- **With the sandbox on, the subagents' line naming `memory_search` was not tested.**

### Search by meaning's limits

- **Another program taking graphics card memory during a build is not covered.** A build holds
  PyTorch to what it already holds plus what the card has free when the build starts, less 40 MB,
  so that running out of card memory stops with PyTorch's own error and the build moves to the
  processor, in float32, instead of the Windows driver moving the overflow into the PC's main
  memory. That was checked once, with one piece on one RTX 4070 and an older PyTorch. If another
  program takes card memory while a build runs, the driver may again move the overflow into main
  memory. NVIDIA's driver has its own setting for each program, "CUDA - Sysmem Fallback Policy",
  which can be set to "Prefer No Sysmem Fallback". It is yours to change; Tachikoma never changes
  it.
- **A file swapped at the moment it is read is not caught:** search checks each file, then reads
  it, as Grep does, so a file replaced in that instant by a hard link (a second name for a file
  elsewhere) is indexed.
- **On a Mac, search runs on Apple's graphics, in float32;** this was never run. A build that runs
  out of Apple's graphics memory moves to the processor and keeps the pieces already done; that was
  never run either.
- **Search needs an Apple-silicon Mac with macOS 14 or newer,** as PyTorch 2.15.0 has no build for
  Intel Macs, and on Windows on ARM it cannot be set up with an NVIDIA card, as PyTorch's server has
  no NVIDIA build for it. On Intel Macs, and on Windows on ARM with an NVIDIA card, setting search
  up should fail (not tried), and search stays off with the reason. Windows on ARM without an
  NVIDIA card gets the processor build, which PyTorch has for it; that was not tried either.
- **Setting search up briefly needs about 2.3 GB of free memory.** Before it says search is ready,
  it loads the model on the processor and encodes one question with it, to check that the model
  works. On the PC this was measured on (Windows with an NVIDIA card, 2026-12-08), that step took
  2.3 GB of memory at its peak and about 8.5 seconds, and Windows set aside up to 4.5 GB for it. A
  machine with less free memory was not tried.
- **The title the model reads with each file was measured only on Tachikoma's own code.** That
  title is the project folder's name and the file's path; the measurement used `tachikoma/` and the
  path, so how well search finds files under other titles, in other projects, was not measured.
- **Looking for a graphics card at the launch has no time limit:** if `nvidia-smi`, or on Windows
  the PowerShell command that lists the display adapters, hangs, the launch waits until Ctrl-C.
- **A build waiting for another window's build of the same project shows nothing on the status
  line,** so nothing says it is waiting.
- **On Linux and macOS, `/index` never lists an index whose project folder was directly in
  `/Volumes`, `/mnt`, `/media/<you>` or `/run/media/<you>`, or directly on a drive mounted at
  `/media/<drive>`,** even once the folder is gone: there, a deleted folder cannot be told from an
  unplugged drive.
- **If removing an index fails partway,** a `<hash>.<letters and digits>.removing` folder can be
  left in the `index` folder, which nothing removes, and `/index` still counts that index in its
  `Removed <n> indexes.` line.
- **Some of search's error lines pass on a library's own words,** which can include a file path on
  your computer, such as the model's folder. These are the model failing to load (the lead model
  sees that line too), a refresh that fails or cannot load the model, an index that cannot be read,
  and, when search's process cannot be started, the last line Python wrote. Tachikoma passes that
  text on unchanged.
- **Search is told when one of your hooks starts, not when it ends,** so a file that a SessionStart
  hook or an `async` hook writes can miss the refresh that hook set off; the next refresh finds it.
- **Search never searches or refreshes through a project's index folder that is a link,** but your
  yes or no to building it, and the file that names the project folder, are still saved in the
  folder the link points to.

### Skills' limits

- **How often the lead finds a turn worth a skill, and how often you say yes,** has never been
  measured: there was no real use to measure it on.
- **The lesson search a draft makes borrows its numbers** (how many lessons are searched, how close
  one must be, and how many are kept) from the search for a failed call's lessons; none was measured
  for drafts. A draft from `/new-skill` can be given a lesson the conversation already holds.
- **Superpowers' skills that fetch a page or search the web** have no tool for it.
- **`allowed-tools` and `hooks` in a skill are read but not acted on** ([what a skill can
  do](#what-a-skill-can-do)).
- **In the sandbox, a skill's commands run in bash only, and cannot reach any skill's own folder,**
  the project's included, as the box sees only the project and hides its `.tachikoma`. A command
  there that uses `${CLAUDE_SKILL_DIR}` fails as any failed command does, and superpowers' scripts
  cannot be run there at all.
- **With `-p` in `ask` or `project` mode, shell commands are refused,** so a skill's commands, and
  the scripts superpowers' skills ask the model to run, do not run.
- **Superpowers' brainstorming visual companion** loads a logo from primeradiant.com in its page,
  and on Windows its start script runs in the foreground until the server exits. The model runs
  that script with its shell tool, which is expected to move it to the background; this was not
  tried.
- **A copy of Tachikoma packed on Windows** (`npm pack`) gives superpowers' ten scripts no
  executable mark, so on macOS and Linux the ones the executing-plans skill calls by their paths,
  and the two that start another script directly, do not run from it. A copy made with git keeps
  the mark. Release 14 tests a fresh install.
- **A resumed conversation does not get `using-superpowers`** until its next `/clear` or
  shortening, and a rewind to before the first prompt takes it away until then.
- **If your own `using-superpowers` changes during a conversation,** as when a draft saved under
  that name replaces it, the next shortening can keep the old text and add the new.
- **A conversation started on Windows with the sandbox off, then resumed with it on,** keeps the
  line giving Git Bash's path, which the box cannot use.
- **When the list of skills changes during a conversation,** as when a `paths` skill switches on or
  a draft is saved, the tools sent change, and the model goes without its thinking from before the
  change, as after a tool search ([MCP servers' limits](#mcp-servers-limits)).
- **A lead whose context window is not known** gets the whole list, each entry cut at 1,536
  characters but never the whole list cut to 1%.
- **With Claude Opus 5.5's token count, a context window of about 128,000 tokens or less** may
  leave some skill descriptions out, and which ones can change from one request to the next, as
  Tachikoma updates its estimate of the lead's tokens per character after each request. That edge
  is worked out from the ratio measured on Opus 5.5 with the skills Tachikoma comes with; in the
  run that measured it, the window was 1,000,000, so nothing was left out. Other models' token
  counts were not measured, so their edge may differ (GPT-4o, for one, has a 128,000-token window).
  Skills of your own make the list longer, so a larger window can leave descriptions out too.
- **On Windows, `paths` patterns are matched with letter case,** so a file the model names as
  `SRC/a.ts` does not switch on a skill for `src/**`.
- **A skill kept as a link to another folder,** as in a set of dotfiles, does not load: no link
  below a skills folder is followed.
- **A field that restricts a skill can go unseen in broken frontmatter:** written inside a
  one-line `{...}` or after a list's dash, it is not found, and the skill loads with no settings.
- **An argument that starts with a single quote and has an apostrophe inside** ends its quoted
  part at the apostrophe, which is lost: `'don't stop` gives `dont` and `stop`.
- **In `disallowed-tools`, `Bash*` or `Edit*`,** a `*` after a Claude Code name, is not a tool
  Tachikoma knows and takes nothing. A name ending in `*` can take more than meant, with no line:
  `mcp__docs*` takes the tools of a server called `docs-extra` too, and `s*` takes five of
  Tachikoma's tools.
- **A typed `/project:<name>` or `/superpowers:<name>` that names a skill hides an MCP server's
  prompt of the same spelling,** from a server called `project` or `superpowers`.
- **A skill folder whose name has a control character, or a mark that reorders text,** is named
  to the model with that character written out as its code, which makes a path that does not
  exist.
- **Reading a skill's file checks a path before and after it opens the file,** so a file or a folder
  swapped for another in between is refused. A program that keeps swapping folders back and forth
  could still get past. On some network or synced folders the disk reports files wrongly: a second
  name (a hard link) can go unseen, or a skill be skipped for no reason. A file that grows or
  shrinks while it is read can lose its `[Cut here: ...]` line, or give the wrong count. The
  built-in skills' folder is not checked against the one found at the launch, as changing it needs
  write access to Tachikoma's own folder.
- **When the skills are read again while a skill's folder is half copied,** that skill is missing
  until the next reading, and a loop on a timer that runs it ends.
- **Saving a draft:**
  - if Tachikoma is killed during a save, a file named `SKILL.md.tachikoma-restore.<number>.<letters
    and digits>.tmp` can be left in the skill's folder, and so can the empty folders the save made,
    and a `tachi-skill-save-` folder in the system's temporary folder;
  - a `SKILL.md` with a hard link to it cannot be replaced: each try says it changed while you were
    asked; saving under another name works;
  - on Windows, a folder whose name differs only in letter case, `Alpha` for `alpha`, counts as the
    same folder, and the save goes into it;
  - on Windows, a name such as `con`, `nul`, `aux`, `prn`, `com1` or `lpt1` passes the naming rules,
    though Windows keeps those names for devices;
  - in the few milliseconds between making a new folder and checking it, another program could put
    its own empty folder there, and the save would take it as its own.
- **A background subagent's MCP form shares the place where questions are asked with a draft's
  review:** if one asks during the review, the form takes the review's place; once the form is
  answered, the draft's choices are no longer shown and do not come back, and Esc or Ctrl-C ends
  the review, dropping the draft; a review that asks while a form is up hides the form until it
  ends.
- **A typed skill naming a `chatgpt:` model** while you are not signed in is not caught as not set
  up; the turn's request fails instead, as after `/lead`.
- **Under a lead or subagent model that is not Anthropic's, a fork skill naming an Anthropic model
  and no effort** starts at the launch's effort, not one changed in the window since.
- **On Windows, a program a skill's command started that outlives the command** is not stopped at
  the 2-minute limit, as for any command (above).

### Spending limits' limits

- **A dollar limit can be passed.** Requests already on their way when it runs out are cut off and
  may still be billed, and a charge the provider did not report is not counted.
- **A dollar limit alone stops at a charge that was not reported.** A dropped connection, a request
  you stop with Esc, or a fallback attempt Anthropic leaves unpriced puts a run whose only limit is
  dollars on hold: what is running finishes and nothing new starts until you add a time or request
  limit with /budget. With -p such a run ends with exit code 3 once it needs something more.
- **The 80% warning colour is a display choice,** not a measured figure.
- The limits cover every subagent, reading or writing, and the subagents a writing one starts.
  Merging spends no model money, so a spending stop does not cancel a merge.
- **Working time leaves out some local work.** Work outside a turn that is not a model request, a
  command or a hook, such as /index or /export, is not counted.
- **A dollar limit alone pauses at any Anthropic or OpenRouter error.** Neither documents any error
  as not billed, so a rate limit, an overload, a server error or a dropped connection from either is
  counted as a charge that was not reported, and a run whose only limit is dollars goes on hold.
  Setting a time or request limit as well avoids it.
- **The model's note can be out of date by one request.** The note on what is used and left is
  written into a message just before its request is sent. If a limit runs out in between, for
  example because a subagent took the last request at that moment, the message keeps a note saying
  what was left, though no request read it.
- **A resumed session keeps the notes of earlier launches.** Each note is saved with its message,
  so after `-c` or `-r` the model still reads the notes earlier launches wrote, each with that
  launch's figures, counted from zero at that launch. The newest note, at the end of the newest
  message, is the one with this launch's figures. The old notes are not removed, so the history
  sent with later requests stays as it was saved, which lets a provider's cache be reused; they go
  only when the part of the conversation holding them is replaced by a summary. A launch with no
  limit set writes no note, so the last note the model read is then an earlier launch's.
- **A second Ctrl-C while the window closes skips the wait for a limit's kill.** Closing the window
  while a limit is still killing a command in the sandbox waits for that kill; Ctrl-C during the
  wait closes at once, and the box is stopped without waiting for the kill to finish.
- **A value that starts with a dash,** as in `--max-time --json`, gets Node's own message that the
  value is ambiguous, as for every option that takes a value.
- **A clock that cannot be read is handled only in part.** Tachikoma reads the time from Node's
  clock, which is not known to fail. If reading it did fail, working time could go on running after
  the work ended until the next good reading; a time limit's stop could wait for the next thing that
  asks to start, after the red line `Something went wrong while a spending limit was stopping the
  work (<error>)`; and a launch with a time limit would end with the error.
- **Changing the PC's clock during a run moves the time counted.** Both ways of counting time read
  the computer's clock, so setting it forward or back makes the time used jump by as much (for
  working time, when the change comes while Tachikoma is working). The next round of a loop on a
  timer comes as much sooner or later.
- **An Anthropic refusal that is not billed still counts as spent.** Anthropic does not bill some
  refusals that come before any output, but the reply still reports its tokens, and Tachikoma
  prices them. A dollar limit can then run out sooner than your bill says; it never lets more be
  spent.
- **Several of Tachikoma's own requests at once can together pass a dollar limit.** Each is checked
  against what is left as it starts, and its cost is added when its reply arrives, so requests
  running side by side can each pass the check and together spend past the limit (since 12a,
  unchanged). Only money set aside for a [Claude Code task on your
  key](#claude-code-and-the-spending-limits) is taken out of what is left before it starts.

### Loops' limits

- **After a crash,** time since the loop's last saved row is not counted, so a time limit can run
  over by that much, once for each crash.
- **Each `-p` loop, and each round of a timer loop, leaves one small lock file** under `loops` in
  Tachikoma's data folder. They are never removed; they may be deleted by hand while no Tachikoma is
  running.
- **A loop whose record is damaged** is listed by `tachi loop` with `its record could not be read`,
  cannot be carried on, and is never removed. Its folder, with the same name as in that list, is
  under `loops` in the data folder and can be deleted by hand.
- **A launch can wait 30 seconds with nothing on screen** when Docker does not answer and an old
  loop's copy is due to be removed. Each round of a `-p` loop on a timer is a launch too.
- **`tachi loop resume` takes the four limits and nothing else,** so a loop started with `--json` or
  `--raw` goes on without it.
- **A `/loop` prompt is sent as words only:** a picture in it is left out, and so, on a timer, is
  what an MCP server's `@` name stands for. The prompt cannot begin with a command such as
  `/compact`, or with a word that looks like one, such as `/tmp`.
- **In `ask` mode, a skill with `context: fork` asks twice** in each round of `/loop --every`: once
  to merge into the round's copy, and once into your project.
- **With a cost limit alone, a running `/loop` keeps models on your own computer out,** as they cost
  nothing and the loop would never end. A change in the settings file refused for this is not tried
  again when the loop has ended, and saving the same file again does nothing: put the old value back
  and save, then make the change again.

### Claude Code workers' limits

- **Not checked on the real programs.** The real Claude Code ran on this release's build: a reader
  and a writer on the PC it was built on, one hand-off through the whole program, a reader and a
  writer in containers in copy mode on its fixed version, and its answers when signed out, at a tiny
  money cap and with an MCP server. Not run:
  - `tachi sandbox build claude-code` itself, its question and its up-to-date line: the image was
    built with the same Docker call the command makes, as the command needs a terminal;
  - a real model choosing to hand off: the hand-off was run with a scripted lead;
  - a reader in live link, which is refused on ordinary Windows folders: it waits for a test on
    Linux, or on a folder that minds letter case;
  - the hiding of `.tachikoma` in a reader's container as Tachikoma sets it up: the hiding itself
    was tried only with Docker by hand;
  - `--network sites`: whether Claude Code gets through the allowed sites' proxy with
    `api.anthropic.com` allowed;
  - `claude-code-api` in a container, which would spend on the key: how the key reaches the
    container was checked only with the tests' stand-in;
  - a sign-in renewal falling due inside a container.
- **A Claude Code in a container cannot save a renewed login,** as its login file is mounted
  read-only. If a task in the sandbox is refused for its sign-in, run `claude` once on your machine,
  which renews the login there, then hand the task off again.
- **Claude Code never gets a shell on your machine.** A writer there has Read, Glob, Grep, Write and
  Edit only; commands need the sandbox.
- **On your machine, a hand-off is not limited by `--network`.** That flag acts only with the
  sandbox on, and with the sandbox on Claude Code always runs in a container.
- **Claude Code's own turns are not counted against a request limit;** only Tachikoma's own requests
  are.
- **A project that builds the sandbox from its own `.tachikoma/sandbox.Dockerfile` cannot hand a
  task to Claude Code in the sandbox,** until Tachikoma supports building the Claude Code image on a
  project's own image.
- **A task on your plan in the sandbox needs the login file,** `.credentials.json` in your home
  folder's `.claude`; where Claude Code keeps its login some other way, the hand-off is refused.
- **A task on your key can go over its money cap by up to one turn,** as Claude Code checks its cap
  between turns: in a check, a run on the plan given the same flag, `--max-budget-usd`, with a cap
  of $0.000000001 still finished its first turn.
- **The container's Claude Code is version 2.1.345,** fixed in this release, which may differ from
  the one on your machine.
- **On Windows only `claude.exe` is found on PATH;** an install that is only a `.cmd` file counts as
  not found.
- **A task the system refuses to start,** such as one too long for the system's command line, fails
  with `Claude Code could not be started (<error>)`; nothing is cut short to fit, and no money is
  counted for it.
- **A task whose start shows any MCP server or MCP tool is stopped,** rather than kept from loading
  it. Claude.ai connectors that come with a login appeared once in 25 runs in the design's checks,
  and an MCP server that reaches a run anyway adds its tools to the list Claude Code reports.
- **A task's row shows 0 output tokens** for a run that hit its money cap or failed.
- **A hand-off under `-p` needs `--mode auto` or `never`:** in `ask` and `project` nobody can say
  yes, so it is refused, and `never` needs `--sandbox copy`.
- **Under `-p`, an MCP server that needs sign-in is left out,** with a note saying to sign in from
  `/mcp` in the window. Sign in once from an ordinary window session; later `-p` runs then use it.
- **In copy mode, a Claude Code writer's changes merge into the session's copy,** not your folder,
  as a writing subagent's do; you see them in the review at the end.
- **A reader's container whose removal Docker cannot confirm** keeps its room counted for the rest
  of the session, as a writer's does. While it may still be there, `tachi review` and a launch's
  recovery of a cut-off merge count it as a box over that folder, and wait, as for a box left by a
  crash.
- **`--workers ""` is refused,** so one launch cannot switch off a `"workers"` list in the settings
  file.
- **In a running Claude Code task's view, the `/` search** can move to an identical line added above
  its match, and a match in the task's heading, which changes when the task ends, falls back to a
  nearby match.

### Local model servers' limits

- **A busy graphics card can hold a start for minutes.** On the PC Tachikoma was built on, a 3D
  screensaver kept llama-server at "Loading model" for over 7 minutes; with it stopped, a start
  through Tachikoma was ready in about 19 seconds.
- **Ollama's start is unchecked on a real install,** as Ollama was not installed on the PC Tachikoma
  was built on. It follows Ollama's documentation: `Ollama is running` from the server's address
  means it is ready.
- **A loading server is waited for with no time limit;** Esc or Ctrl-C ends the wait. Each check of
  whether it is ready has no time limit of its own either, so a program that takes the connection
  and never answers holds the wait until then. A later release may add one, from a measured figure.
  After 60 s, and then each minute, a grey note says the server is still not ready; it never ends
  the wait.
- **A start command that starts the server in the background and ends,** such as a launcher script,
  leaves a server Tachikoma does not stop at the session's end, as the program it started has
  already ended.
- **A server you started that stops answering while it loads** ends the request's wait with the
  usual connection error; nothing is started in its place during that wait. The next request starts
  the command, if there is one.
- **llama.cpp's "too long" answer is not recognised,** so a request too long for the server's window
  ends the turn with the server's own error, and nothing is shortened on its own.
- **Before a session's first reply, the size check cannot tell whether a request fits.** Tachikoma
  learns how many tokens the model makes of its text only from a reply, and Tachikoma cannot count
  them ahead for llama.cpp, so the first request of a new session, and the first after `/resume`,
  `/clear` or `/branch`, is sent without knowing. If it is too long for the server's window, it ends
  with the server's own error, and nothing is shortened.
- **The window shows the context left only while the server runs,** as opening the window never
  starts it.
- **A settings mistake's echo hides an address's login only up to a space,** so a password holding
  a space still shows. It can also hide more than the login: `command:http://bob@host` shows as
  `…@host`, and a model name with an `@`, such as `ollama:qwen3@latest`, as `…@latest`.

## What comes next

1. Core (done): the agent loop, local file and shell tools, Anthropic and OpenAI-format providers
   with lead switching, the terminal interface with status line, the error log.
2. Sign in with ChatGPT (done), so an OpenAI model can lead on your ChatGPT plan instead of an API
   key; the `/model` picker.
3. Claude Code's keys and screen (done): stopping, editing, multi-line prompts, history, typing
   while it works, the `/` menu, `@` paths, Shift+Tab modes, the working line and a fuller status
   line.
4. Read-only subagents, with a panel under the prompt, and the to-do list; reading the project's and
   your own instruction files (AGENTS.md, CLAUDE.md) (done).
5. Full screen with its own scrolling: a scroll bar, selecting and copying with the mouse, and
   Ctrl+O and `/tasks t3` opening in place (done).
6. A settings file, so a plain `tachi` starts the way you want; key extras: vim mode, image
   paste, an external editor, stash, rebinding keys in a file (done).
7. Docker sandbox, in two modes (a live link to your folder, or a copy you review before it is
   applied); auto mode, where a second model judges each action instead of asking you; a check on
   dangerous commands of every kind, and protected paths; `never` mode back, in copy mode only;
   Shift+Enter in Windows Terminal (done).
8. In five parts:
   - 8a: sessions saved to disk and reopened (`tachi -c`, `tachi -r`, `/resume`, `/clear`), names
     and copies, `/export`, and shortening the history (by itself, `/compact` and `/autocompact`)
     (done);
   - 8b: hooks, in Claude Code's format, from your settings file only (done);
   - 8c: MCP servers, in Claude Code's format, from your settings file and, after asking, a
     project's `.mcp.json` (done); then 8c-2, in two parts: servers inside the sandbox and
     `headersHelper` (done), then the sandbox's list of allowed sites (done);
   - 8d: long-term memory (MemPalace), with a save before each shortening; lessons learned from
     failures as they are fixed, recalled when a like failure comes back (done);
   - 8e: more of Claude Code's hook events, the ones that have a place in Tachikoma already, such as
     PermissionRequest, Notification and StopFailure (see [Hooks](#hooks)) (done).
9. Rewinding: going back to an earlier message, with the files put back as they were then (see
   [Rewinding](#rewinding)) (done).
10. Skills: the loader, the bundled superpowers skills, and Tachikoma's own; Tachikoma offers to
    turn what it has learned into new skills, saved only on your yes (see [Skills](#skills))
    (done).
11. Search of the codebase by meaning, with EmbeddingGemma 2 (see
    [Search by meaning](#search-by-meaning)) (done).
12. In four parts:
    - 12a: spending limits on a session's time, model requests and dollars, set by flags or
      `/budget` (see [Spending limits](#spending-limits)) (done);
    - 12b: subagents that write, each in its own copy of the project merged back, with fork skills
      that write and each worker's own MCP servers (see [Subagents that
      write](#subagents-that-write)) (done);
    - 12c: Claude Code as a worker, on your Claude plan or your Anthropic key, and local llama.cpp
      and Ollama servers that Tachikoma starts when needed (see
      [Claude Code as a worker](#claude-code-as-a-worker) and
      [Local model servers](#local-model-servers)) (done). Codex as a worker was dropped:
      Tachikoma already uses your ChatGPT plan itself (`chatgpt:`), and Codex's own sandbox did
      not hold on Windows without four extra options and could not start inside a box.
    - 12d: the box merge sending the files' contents in one stream, a grey note while a local model
      server is slow to start, and a note here on which kept copies the lead reads after `/resume`
      and `/branch` (done).

    Kimi Code as a worker comes later, once a paid login is there to check it.
13. Loops: on a timer, and until a task is done (13a, built); then workflows, saved routes of steps
    joined by checks (13b).
14. `tachi setup` and `tachi doctor`, with a first-run import of settings, skills, MCP servers and
    key bindings from the tools you already use; testing a fresh install in CI.
15. More providers, and bring-your-own keys.

## Licence

MIT: see [LICENSE](LICENSE).
