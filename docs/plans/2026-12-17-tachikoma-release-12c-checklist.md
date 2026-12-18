# Release 12c checklist: Claude Code as a worker and local model servers, for you to run

**First draft** (release 12c plan, step 25). Step 27 finishes it after the real checks of step 26, from what they
found: sections may change, and parts step 26 does not run will be marked unchecked here.

Every check here is for you to run in your own Windows PowerShell 5.1 window, on this PC. No builder ran any of them:
they need the real `claude` program, a real llama-server, real Docker containers, or your own eyes on the screen. Each
flag, command, setting and quoted line below was looked up in the source before it was written down (most of the
lines are in `src/workers/claudeText.ts` and `src/providers/localText.ts`), so what you see should match the quoted
lines, apart from names, ids, paths, times and figures, which depend on your run.

## Read first: what no test has run

1. **The real `claude` has never been run by a test.** Every Claude Code test uses a stand-in
   (`tests/standin/claude.mjs`) that prints the shapes the design's checks recorded. The first real runs are the live
   tests (section 10), with you, in step 26.
2. **The Claude Code image has never been built or run.** It fixes Claude Code 2.1.345. Its every-run options, its
   login mount at `/tmp/.claude` and the reader's read-only box are proved in a real box only in step 26 (b).
3. **Tachikoma has never started a real llama-server.** Its start, wait and stop were tested against a stand-in
   server; the real server's start was measured by hand in the design's checks only. Step 26 (c) is the first real
   run, with the load watch.
4. **Ollama is not installed here,** so starting an Ollama server follows Ollama's own documentation and is unchecked
   on a real install.
5. **Two answers of the real `claude` were never seen:** `claude auth status --json` when signed out (its exit code and
   fields), and a start-up event that lists an MCP server. Tachikoma refuses in both cases; step 26 measures them.
6. **Three big test files were not run whole on this PC:** `tests/cli.test.ts`, `tests/clilib.test.ts` and
   `tests/tui/app.test.tsx`, only their groups touching this release, by name. Their first whole run is step 28's.

## Known limits a tester should know

Step 27 puts these in the README. A check that runs into one of them has not found a bug.

- **Claude Code never gets a shell on your machine.** A writer on the host has Read, Glob, Grep, Write and Edit only;
  only a writer in a box can run commands, because the box keeps them inside its copy.
- **On your machine, a hand-off is not limited by `--network`:** that flag acts only with the sandbox on, and with the
  sandbox on Claude Code always runs in a box.
- **A Claude Code writer in a box holds your Claude login file** (`claude-code`) **or your API key**
  (`claude-code-api`), can run shell commands, and with the network on could send either out. The design accepts
  this; the hand-off question says it before you answer.
- **Claude Code's own turns are not counted against a request limit;** while it runs, the status line says the limit
  covers Tachikoma's own requests.
- **A task on the API key can go over its money cap by up to one turn.**
- **The box's Claude Code is version 2.1.345,** which may differ from the one you have installed.
- **On Windows only `claude.exe` is found;** an install that is only a `.cmd` file counts as not found.
- **A task whose start-up shows any MCP server or tool is stopped,** rather than kept from loading it (claude.ai
  connectors that come with a login appeared once in the design's checks).
- **A reader's container whose removal Docker cannot confirm** keeps its container room for the rest of the session,
  as 12b's writers do.
- **`--workers ""` is refused** (the not-a-worker line), so one launch cannot switch off a `"workers"` list in your
  settings file.
- **The context size of a llama.cpp model is unknown until a request has started its server,** and llama.cpp's "too
  long" answer is not recognised, so a conversation that grows too long is not shortened on its own.
- **A start command that starts the server in the background and exits** leaves a server Tachikoma does not stop.
- **In a running Claude Code task's view, the `/` search** can move to an identical line inserted above its match,
  and a match in the task's heading that changes at its end falls back to a nearby match.
- **A settings error's echo hides an address's user name and password only up to a space,** so a password holding a
  space still shows.
- **Several of Tachikoma's own requests at once can together pass a dollar limit** (since 12a, unchanged).

## What these runs leave behind and what they cost

Every window and `-p` run is saved as a session in Tachikoma's data folder, as any run is. A writer's copy lives
there too until its merge, or until `tachi review` merges or discards it. The lead in every launch is Claude Haiku
5.5 (`anthropic:claude-haiku-5-5`) on your Anthropic key, with `--max-cost 0.50 --max-time 10m` (and `--max-requests
20` in section 6), figures 12b's and 12a's checklists used; they only bound a check and are not tuned. With any
limit set, a hand-off also needs a time limit (section 3 shows the refusal), which is why `--max-time` is there. Each
`claude-code:haiku` task runs on your Claude plan and uses its allowance, not your key. Section 7, the API-key form,
spends on your key and is optional. The llama.cpp sections cost nothing but load this PC heavily. If long-term memory
is on, add `--no-memory` to each launch.

## Before you start

1. In this repository's folder, on the `release-12c` branch, build Tachikoma (this fetches nothing):

   ```
   npm run build
   ```

2. Load your Anthropic key into this window the way you usually do, so `$env:ANTHROPIC_API_KEY` is set.
3. Check that your own Claude Code is signed in with your plan:

   ```
   claude auth status --json
   ```

   It should hold `"loggedIn": true`, `"authMethod": "claude.ai"` and `"apiProvider": "firstParty"`; with anything else
   every `claude-code` hand-off is refused (section 3 says how).
4. Paste this block, still in this repository's folder. It notes where the repository is, defines `Start-Tachi`
   (Tachikoma from this build) and `Reset-Scratch`, and makes a small git project in your temp folder to run the
   checks in. It makes nothing if that folder already exists; it says so instead, and you look inside it and remove it
   yourself before pasting again.

   ```
   $repo = (Get-Location).Path
   function Start-Tachi { node "$repo\dist\cli.js" @args }
   $scratch = Join-Path $env:TEMP 'release-12c-checklist'
   function Reset-Scratch {
     if ($scratch -notlike '*\release-12c-checklist') { 'Paste the set-up block first: $scratch is not set.'; return }
     git -C $scratch checkout -q -- . ; git -C $scratch clean -q -fd -e .tachikoma
   }
   if (Test-Path -LiteralPath $scratch) {
     "$scratch already exists: look inside it and remove it yourself first. Nothing was made."
   } else {
     New-Item -ItemType Directory -Path $scratch | Out-Null
     Set-Location -LiteralPath $scratch
     git init -q
     Set-Content -LiteralPath a.txt -Value 'one','two','three'
     Set-Content -LiteralPath b.txt -Value 'alpha','beta'
     git add a.txt b.txt
     git commit -q -m start
     "Ready in $scratch"
   }
   ```

   Every section below runs in `$scratch` unless it says otherwise.

## 1. The workers list, with no model called

1. `Start-Tachi --help`. Under `--workers <list>` it reads `Claude Code workers the lead may hand tasks to,
   comma-separated:`, then `claude-code[:<model>] uses your Claude plan, claude-code-api[:<model>]` and `your
   ANTHROPIC_API_KEY (none unless set)`.
2. An entry that is not a worker stops the launch before anything is sent:

   ```
   Start-Tachi --lead anthropic:claude-haiku-5-5 --workers claude-code,codex -p hi; $LASTEXITCODE
   ```

   It prints `--workers: "codex" is not a Claude Code worker; use claude-code, claude-code:<model>, claude-code-api or
   claude-code-api:<model>` and `1`.
3. A worker's name where a model goes stops the launch too:

   ```
   Start-Tachi --lead claude-code -p hi; $LASTEXITCODE
   ```

   It prints `--lead claude-code is a Claude Code worker, which only the lead can hand tasks to; list it in --workers
   (or "workers" in settings.json)` and `1`.

## 2. A reader on your machine, on your Claude plan

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --max-time 10m --workers claude-code:haiku`
2. Note how many Claude Code processes are running now (your own sessions count too), in a second window:
   `(Get-Process claude -ErrorAction SilentlyContinue | Measure-Object).Count`.
3. Ask: `Use the delegate tool with worker set to claude-code:haiku and the description read a, giving it this task:
   read a.txt and say its second line. Do nothing else yourself.`
4. The question comes: `Allow hand a task to Claude Code (haiku): read a? [y/n]`, with the lines `Task: <the task as
   the lead wrote it>`, `Folder: your project, read-only`, `It may: read files; it runs no commands` and `Runs: on this
   computer, outside any sandbox`. Press `y`.
5. While it runs, the task panel's row for t1 names `Claude Code (haiku)` and shows `plan` as its cost, then `plan ·
   list $<figure>` once Claude Code reports one. If Claude Code reports both of the plan's allowance figures, the status
   line's tasks part reads `1 running · plan 5h <n>% · 7d <n>%`; if it reports them not at all, it stays `1 running`.
   `/tasks t1` shows its steps.
6. The lead is told the answer, `two`, and then a last line `[Claude Code (haiku) · <time> · on the Claude plan; list
   price $<figure>, not a charge]` (or `on the Claude plan` alone when no figure came). Its reply should say so.
7. In the second window, the count from step 2 is the same again: the task's program is gone. Keep this window open
   for section 3.

## 3. Refusals the lead is told, with nothing started

1. In the same window, ask: `Use the delegate tool with worker set to claude-code:opus and the description read b,
   giving it this task: read b.txt. Do nothing else yourself.` The lead is told `Not handed to Claude Code (opus):
   claude-code:opus is not on the user's list of workers (claude-code:haiku).` No question comes. Type `/exit`.
2. With a limit but no time limit:

   ```
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --workers claude-code:haiku
   ```

   Ask as in section 2, step 3. The lead is told `Not handed to Claude Code (haiku): a limit is set but no time limit,
   and time is the only limit Tachikoma can enforce on Claude Code; the user can set one with --max-time or /budget
   time.` Type `/exit`.
3. Under `-p` in ask mode nobody can say yes, so the hand-off is refused:

   ```
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --max-time 10m --workers claude-code:haiku -p "Use the delegate tool with worker set to claude-code:haiku and the description read a, giving it this task: read a.txt and say its second line. Then tell me what the result said."; $LASTEXITCODE
   ```

   The answer quotes `Not allowed in -p mode, where nobody can approve it: hand a task to Claude Code (haiku): read a`.
   Note the exit code for me.
4. **A live edit of the list.** Launch as in section 2, step 1. In `~\.tachikoma\settings.json`, add `"workers":
   ["claude-code:haiku"]` (if the file has no other entries, the whole file is `{"workers": ["claude-code:haiku"]}`;
   your other settings stay as they are) and save. A grey line says `"workers" changes in settings.json take effect at
   the next launch`. Type `/exit`, and take the entry out again unless you want to keep it.
5. If step 3 of "Before you start" showed another sign-in than the plan, a `claude-code` hand-off is answered `t1 was
   not started: Claude Code would sign in with <what it found>, not the Claude plan.`; signed out, `t1 was not
   started: Claude Code is not logged in.` Nothing else of `claude`'s own output is put in these lines.

## 4. A writer on your machine, its merge, and a stopped writer

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --max-time 10m --workers claude-code:haiku`
2. Ask: `Use the delegate tool with worker set to claude-code:haiku, write set to true and the description add note,
   giving it this task: create the file note.txt holding the single line hello. Do nothing else yourself.`
3. The question's lines now read `Folder: its own copy of your project` and `It may: read and write files in its
   copy; it runs no commands`. Press `y`.
4. Then 12b's merge question: `merge t1 (add note)'s changes into your project: 1 file`, with `added note.txt`. Press
   `y`. The lead is told `Merged 1 file from t1: note.txt (added).` after the answer's last line. `Get-Content
   note.txt` in the second window shows `hello`.
5. **A stopped writer keeps its copy.** Ask: `Use the delegate tool with worker set to claude-code:haiku, write set to
   true, background set to true and the description long one, giving it this task: read a.txt and b.txt, then write a
   long story about them into story.txt. Do nothing else yourself.` Press `y`, then as soon as it runs type `/tasks
   stop`. The lead is told nothing was merged because it was stopped, ending `Its copy is kept for the user's tachi
   review.` The Claude Code count of section 2, step 2, is back where it was.
6. Type `/exit`. `Start-Tachi review` lists `<session>/t2 (long one)`; discard it with `Start-Tachi review <name>
   --discard` and `y`. Then `Reset-Scratch`.

## 5. In a box: the refusals, the image, a reader and a writer

Optional, and only if you agree: building the Claude Code image downloads Claude Code 2.1.345 from npm inside
Docker. Start Docker Desktop first; `docker image ls tachikoma-sandbox` must list the sandbox's image (nothing here
downloads or builds that one).

1. **The network off.** `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --max-time 10m --workers
   claude-code:haiku --sandbox copy`, then ask as in section 2, step 3. The lead is told `Not handed to Claude Code
   (haiku): the sandbox's network is off, and Claude Code must reach Anthropic.` Type `/exit`.
2. **The image not built** (skip if `docker image ls tachikoma-claude-code` already lists one). Launch as in step 1
   with `--network on` added and ask the same. The lead is told `Not handed to Claude Code (haiku): the image its
   container needs is not built; the user can run tachi sandbox build claude-code.` Type `/exit`.
3. **The build.** `Start-Tachi sandbox build claude-code`. It asks `Claude Code tasks in the sandbox need an image of
   their own, built here once on top of the sandbox's image. It downloads Claude Code 2.1.345 from npm. Build it now?
   [y/n]`. Press `y` to build, or `n` to skip the rest of this section. Run the same command again afterwards: `The
   Claude Code image is up to date (tachikoma-claude-code:<12 hex>).`
4. **A reader in its box.** Launch as in step 2 and ask the same. The question's lines read `Runs: in a container of
   its own` and `In its container it can read your Claude login file, .credentials.json.` Press `y`. While it runs,
   `docker ps --filter label=tachikoma.session` in the second window lists the lead's box and the task's own. The lead
   is told the answer and the last line as in section 2.
5. **A writer in its box, running a command.** Ask: `Use the delegate tool with worker set to claude-code:haiku, write
   set to true and the description list work, giving it this task: run ls -la with the Bash tool and write its output
   into listing.txt. Do nothing else yourself.` The question reads `It may: read and write files and run commands in
   its copy`. Press `y`; the merge question names `this session's copy of your project`; press `y`. Type `/exit`; copy
   mode's review lists `listing.txt`; press `a`.
6. **The allowed sites.** Launch with `--network sites` in place of `--network on`, with no `"allowedSites"` entry
   naming Anthropic, and ask as in step 4. The lead is told `Not handed to Claude Code (haiku): the sandbox's allowed
   sites do not include api.anthropic.com, which Claude Code must reach.` Then add `"allowedSites":
   ["api.anthropic.com"]` to your settings file (or add the name to your list, noting what to put back), launch again
   and ask again: the task should run. Whether it really gets through the sites proxy is unchecked until step 26.
7. `docker ps -aq --filter label=tachikoma.session` prints nothing once the window has closed. `Reset-Scratch`.

## 6. The status line's request note

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-requests 20 --max-time 10m --workers claude-code:haiku`
2. Ask as in section 2, step 3, and press `y`. While t1 runs, the status line's requests part reads `<n> of 20
   requests (Tachikoma's own)`; after it ends, it is back to its usual form. Type `/exit`.

## 7. The API-key form (optional: it spends on your key)

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --max-time 10m --workers claude-code-api:haiku`
2. Ask: `Use the delegate tool with worker set to claude-code-api:haiku, background set to true and the description
   story, giving it this task: read a.txt and b.txt, then tell me a long story about them. Do nothing else
   yourself.` The question names `Claude Code on the API key (haiku)`. Press `y`.
3. While it runs, quickly: the status line's cost part reads `$<spent> + $<set aside> set aside of $0.50`. Type
   `/budget cost <value>` with any value below that spent-plus-set-aside sum: refused in red, `The cost limit was not
   changed: t1 (Claude Code on the API key (haiku)) is running with $<sum> set aside, so the limit must be at least
   $<least> (...). Stop it with /tasks stop t1 to go lower.` Type `/budget time off`: refused, `The time limit was not
   removed: t1 (Claude Code on the API key (haiku)) is running, and with another limit set, time is the only limit
   Tachikoma can enforce on it. Stop it with /tasks stop t1 first.` If t1 ended before you typed them, ask again.
4. When it ends, its answer's last line reads `[Claude Code on the API key (haiku) · <time> · cost $<cost>]`, and
   `/budget`'s cost counts that cost. Type `/exit`.

## 8. A llama.cpp server started from your own command

Follow your load rule for every run here: nothing else heavy running (no other llama-server, Docker build or test
run), Task Manager's memory open, Ctrl-C at once if free memory goes below your stop line, and at least 10 seconds
between runs.

1. **With no setting.** `Start-Tachi --lead llamacpp -p hi; $LASTEXITCODE` prints `llamacpp: needs "llamaServer" in
   ~\.tachikoma\settings.json, such as {"llamaServer": {"address": "http://127.0.0.1:<port>", "command": "<your
   llama-server start command>"}}` and `1`. Nothing is started.
2. **Add the setting** to `~\.tachikoma\settings.json` (your other settings stay as they are): `"llamaServer":
   {"address": "http://127.0.0.1:9931", "command": "<your llama-server start command>"}`. 9931 is your build's own
   port (the design's checks: `llama-server --help` said "default: 9931"); use your command's port if it sets one. In
   the JSON text, write each `\` of a Windows path as `\\`. The address takes nothing after the port: Tachikoma adds
   `/v1` itself.
3. **A `-p` run.** `Start-Tachi --lead llamacpp -p "Say hello in one word."; $LASTEXITCODE`. Standard error says
   `note: Starting the llama.cpp server at http://127.0.0.1:9931...`, then `note: The llama.cpp server is ready.`; the
   answer prints; then `note: Stopped the llama.cpp server Tachikoma started.` and `0`. Then
   `Get-Process llama-server -ErrorAction SilentlyContinue` prints nothing.
4. **The window.** `Start-Tachi --lead llamacpp`. Opening it starts nothing. Send `Say hello in one word.`: the two
   grey lines of step 3 come before the answer. `/model` now lists the server's model. Type `/exit`: after the window
   closes, `Stopped the llama.cpp server Tachikoma started.` is printed, and `Get-Process llama-server -ErrorAction
   SilentlyContinue` prints nothing.
5. **A server you started yourself is used and left alone.** Start llama-server with your command in another window
   and wait until it is ready. Then run step 3's command: no `Starting` and no `Stopped` line, the answer prints, and
   your server is still running afterwards. Stop it yourself.
6. **Optional, no command.** Take `"command"` out of the setting, with no server running, and run step 3's command. It
   says `Nothing answers at http://127.0.0.1:9931, and "llamaServer" in ~\.tachikoma\settings.json has no "command"
   to start a server with. Start it yourself, or add "command".` Put `"command"` back.

## 9. Ollama

Skip unless you install Ollama. Starting it from an `"ollamaServer"` setting follows Ollama's documentation and has
not been checked on a real install; without that setting, `ollama:` works as before.

## 10. The live tests

Step 26 runs these with you; this is how to run them again. In this repository's folder (`Set-Location -LiteralPath
$repo`), each switch set for its own run and cleared after:

1. Claude Code on your plan, a reader and a writer on your machine, each a tiny read task on haiku:

   ```
   $env:TACHI_LIVE_CLAUDE="1"; node node_modules/vitest/vitest.mjs run tests/live/claude.live.test.ts; Remove-Item Env:TACHI_LIVE_CLAUDE
   ```

   Both tests pass. Each first runs Tachikoma's own sign-in check, and stops before starting the task if Claude Code
   would sign in any other way than your plan.
2. The real llama-server from your `"llamaServer"` command, in the foreground, with nothing else heavy running. It
   refuses to start without your stop line, in GB, and a file name for its samples that does not exist yet:

   ```
   $env:TACHI_LIVE_LLAMA="1"; $env:TACHI_LIVE_LLAMA_STOP_GB="<your stop line>"; $env:TACHI_LIVE_LLAMA_SAMPLES_FILE="$env:TEMP\llama-samples-1.txt"
   node node_modules/vitest/vitest.mjs run tests/live/llama.live.test.ts
   Remove-Item Env:TACHI_LIVE_LLAMA, Env:TACHI_LIVE_LLAMA_STOP_GB, Env:TACHI_LIVE_LLAMA_SAMPLES_FILE
   ```

   It refuses if another llama.cpp program, a Docker build or another vitest run is running, or if free memory is
   already below the line. Those three are all it looks for: before you start it, make sure no other Python or GPU job
   is running yourself. Do not start any llama-server, or other llama.cpp program, while it runs: it treats every one
   that appears as its own and kills it.

   It records free memory and GPU memory every 2 seconds into the file. At once if free memory goes below the line, it
   stops the server and every llama.cpp program that appeared since its start. It then watches on for 10 seconds after
   the stop. Its last lines give the lowest free memory and the llama.cpp programs it saw. The test passes when the
   server answered, was stopped and nothing is left running, whether your command keeps running while the server does
   or only starts it and ends. Afterwards `Get-Process llama-server -ErrorAction SilentlyContinue` prints nothing. Use
   a new file name for each run.

   **After any run that was cut off** (Ctrl-C, a closed window, a crash), the test may not have stopped the server:
   run `Get-Process llama-server -ErrorAction SilentlyContinue`, and if it lists one, stop it yourself with
   `Stop-Process -Name llama-server`.

## Cleaning up

1. `Start-Tachi review` lists nothing these checks made. Discard any that is left with `Start-Tachi review <name>
   --discard`.
2. `docker ps -aq --filter label=tachikoma.session` prints nothing with every Tachikoma window closed.
3. `Set-Location -LiteralPath $repo`, then `Remove-Item -LiteralPath $scratch -Recurse -Force`.
4. Put back your settings file's `"workers"`, `"allowedSites"` and `"llamaServer"` as you want them.

## What to tell me

For each numbered section: what you saw, and anything that differed from what is written here, with the exit codes
asked for. For section 10, each run's output, and for the llama run its samples file's name and lowest free memory.
