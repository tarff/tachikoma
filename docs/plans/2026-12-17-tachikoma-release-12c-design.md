# Tachikoma release 12c, Claude Code as a worker and local model servers, design (2026-12-17)

Release 12c lets the lead hand a task to the real Claude Code program (`claude -p`), on the user's
Claude plan or, if chosen, on their Anthropic API key. It also adds a `llamacpp:` provider and lets
Tachikoma start a local model server (llama.cpp or Ollama) when nothing answers. Release 12b
(subagents that write) is merged (PR #37, 2d6a4d29). The overall design is in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), section 2 "Orchestration and
loops", "CLI workers: where they run and what they may do", and "Budgets".

Every choice below was the user's, on 2026-12-17, from options offered; "option chosen" quotes it.
Before the design, the checks the main design asks for ("Still to measure" items 8, 9 and 10) were
run on the user's own logins; their results are in "What the checks found". The design was shown in
seven sections, each approved. An outside review of that version (07643e8b), pasted by the user,
found six points; each was checked against the code and, for Claude Code's tools and sign-in, by
more real runs. Choices 15 to 17 are the user's answers to the three that needed a choice; the rest
are listed in "Settled from the review". A second review, of the revised version (e63815e5), found
three more points and a wording fix; choice 18 answers the one that needed a choice, and choice 16
is restated to take in the rest.

## What changed from the main design

- **Codex is dropped as a worker** (option chosen: "Claude Code only"). First reason: Tachikoma
  already signs in to the user's ChatGPT plan itself (`chatgpt:`, release 2), so the plan works in
  Tachikoma's own loop with its own gate, box and cost counting; a Codex worker would add only
  Codex's own loop and tools. Second reason, from the checks: on Windows its sandbox held only with
  four extra options, it changes Windows access lists on every run, and its own sandbox cannot
  start inside a box. Its check results are kept in the design notes in case it is wanted later.
- **Kimi Code moves to a later release** (option chosen: "Leave it for later"): every real call
  needs a paid login the user does not have, so none of its checks could run. It goes in the small
  release after release 12, or once its checks pass.
- **No outside program runs on a local model** (option chosen: "Drop it, Tachikoma only"). Local
  models run only in Tachikoma's own loop (`llamacpp:`, `ollama:`). Through Claude Code a local
  model reported a made-up list-price cost, and Codex still contacted chatgpt.com with the user's
  login; Tachikoma's own loop has neither problem.
- **The plan's cost is shown, not counted** (option chosen: "Show it, don't count it"). The main
  design counted Claude Code's reported cost against the dollar limit; on a plan that figure is a
  list price the user does not pay. It still counts for the API key form (choice 9).
- **Ollama start-up** moved here from the small release after 12 (choice 2).

## The choices

1. **Scope:** "All three plus ollama", then narrowed by choices 7, 8 and 13 to Claude Code and the
   local model servers.
2. **Local servers:** both llama.cpp and Ollama (option chosen: "Both llama.cpp and Ollama"). The
   user runs local models with llama.cpp; Ollama is not installed on the user's PC.
3. **Checks first:** run now, during the design (option chosen: "Now, during design").
4. **Who picks the worker:** the user allows, the lead picks (option chosen: "You allow, lead
   picks"). A setting and flag list the workers the lead may use; `delegate` gets a `worker` choice
   limited to that list; without one, `--worker` as today. Nothing outside the list can start.
5. **Names:** `claude-code[:model]` (option chosen: "claude-code, codex, kimi-code"); without a
   model, Claude Code's own default. `kimi:` stays Moonshot's API.
6. **Starting a server:** the user's command in settings (option chosen: "Your command in
   settings"), run unchanged; without the setting Tachikoma never starts one.
7. **Stopping a server Tachikoma started:** at session end (option chosen: "At session end").
8. **`llamacpp:` provider:** yes (option chosen: "Yes, add llamacpp:").
9. **Claude Code on the API key:** as an option too (option chosen: "Key as an option too"). A
   second name, working name `claude-code-api[:model]`, runs it on the user's Anthropic key, with
   real cost (section 4).
10. **Limits:** none unless set (option chosen: "No limit unless set"), as in 12a.
11. **Asking:** a hand-off counts as a command (option chosen: "Like a command").
12. **Box image:** a separate image, built when needed (option chosen: "Separate image when
    needed").
13. **Codex:** dropped (option chosen: "Claude Code only"); **Kimi Code:** later (option chosen:
    "Leave it for later"); **outside programs on local models:** dropped (option chosen: "Drop it,
    Tachikoma only").
14. **Plan cost:** shown, not counted (option chosen: "Show it, don't count it").
15. **A key task's cost that never arrives** (killed, crashed, output lost or unreadable): the whole
    sum set aside for it counts as spent (option chosen: "Count it as spent"), marked as not
    reported, so the dollar limit never under-counts real spending.
16. **`/budget` while a key task runs:** a change that would break its rules is refused, naming
    the task (option chosen: "Refuse the change"). As restated after the second review: a new
    dollar limit must be at least what is already spent plus every sum set aside; adding a dollar
    limit is refused while a key task started with no cap is running; removing the time limit is
    refused while a key task runs and another limit stays.
17. **Starting a local server needs its setting,** for Ollama as for llama.cpp (option chosen:
    "Only with a setting"). Without it Tachikoma never starts one.
18. **Removing the time limit while a plan task runs** (another limit staying) is allowed (option
    chosen: "Allow it for plan tasks"); the plan task then runs until it is done, Esc or session
    end. At hand-off, a time limit is still needed whenever any limit is set.

## What the checks found

Run 2026-12-17 on Windows 11 with the user's logins, API key variables removed from each child.
Scripts and full results are in the design notes folder (outside the repo), `checks-a-results.md`.

- **Claude Code 2.1.350** (`claude -p`):
  - its final result carries the cost (list price, even on the plan), turns, token use and an error
    flag; a rate-limit event gives the plan's 5-hour and 7-day allowance use; first streamed
    output 0.3 s, single JSON result 5.7 s;
  - `--max-budget-usd` stops it with exit 1 and "Reached maximum budget", going over by up to one
    turn ($0.00057 over in the check);
  - `--restricted --permission-prompts none` refused a write to another folder; leaving Write off
    `--allowed-tools` refused a write inside its folder;
  - the prompt must follow `--`, or it is read as a tool name.
- **Claude Code in a box** (2.1.341, the newest version the user's 7-day npm wait allowed): works
  with only `~/.claude/.credentials.json` mounted read-only; it did not need `~/.claude.json` and
  did not try to write its login. A sign-in renewal falling due inside the box was not tested.
- **Stopping:** killing the process tree left no program running, including the command it had
  started.
- **Tools, after the review** (2.1.351, 25 runs): `--tools` is the complete set the worker gets, and
  the start-up (`init`) event lists it exactly: Read, Glob and Grep; plus Write and Edit; plus the
  command tool (Bash, or PowerShell on Windows when named), which `--restricted` gives only when
  `--tools` names it. The subagent tool, web tools, the to-do list, notebooks and skills were absent
  in every run; a reader asked to start a subagent or create a file could not. `--allowed-tools`
  only removes the question: a tool in `--tools` but not in it is refused under
  `--permission-prompts none`. Once in 25 runs, the start-up listed five claude.ai connectors that
  come with the login (not from settings); whether any option stops that is unproven.
- **Sign-in, after the review:** on the plan, `apiKeySource` is "none" and `claude auth status`
  says claude.ai, max plan. A stray API key, an `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_USE_BEDROCK`
  each takes over from the plan silently, and the start-up event still says "none"; only `claude
  auth status`, run with the worker's own environment, shows the real source. `--bare` never falls
  back to the saved login, but keeps only Bash, Edit and Read, so it is not used.
- **llama.cpp** (the user's build b13171 and their own start command): `/health` answers 503
  "Loading model" while loading, then 200; every reply has the header `server: llama.cpp`;
  `/v1/models` gives the model and its context size (32,768). Ready after 20.1 s cold, 9.4 s and
  7.9 s warm. This build listens on port 9931 by default, not 8080.
- **Codex 0.178.0** (dropped; kept for the record): reports token counts, no cost; with the user's
  Codex config, `--sandbox read-only` still wrote a file (an automatic approval reviewer most
  likely let it step outside the sandbox); holding it needed four command-line options; its
  Windows sandbox setup changes access lists each run; its Linux sandbox cannot start in a box.
- **Kimi Code 0.23.5:** not logged in; `--plan` cannot be combined with `-p`.
- **Ollama:** not installed; nothing measured.

## 1. Handing work to Claude Code

- **Which workers the lead may use:** a new setting and flag, e.g. `--workers
  claude-code,claude-code:opus`. Nothing outside the list can start.
- **How the lead picks one:** `delegate` gets an optional `worker` choice limited to the list;
  without it, the task goes to `--worker` as today.
- **Reading or writing:** the hand-off keeps 12b's `write` choice. Without it, Claude Code only
  reads the project; with it, it works in its own copy of the project, taken and merged back
  exactly as 12b's writers are (conflict check, merges one at a time, the user's review in copy
  mode, 12b's one question at merge in ask mode).
- **What the lead gets back:** Claude Code's final answer, with its name, the time taken and the
  cost figure (section 4).
- **Logins:** `claude-code` always uses the user's Claude plan and `claude-code-api` the user's
  Anthropic key; section 2 says how each is made sure of.
- **Several at once:** several hand-offs in one turn run at the same time, within `--max-tasks`.

## 2. How Claude Code runs

- **Every run:** `claude -p` with streamed JSON output and `--no-session-persistence`, the task
  after `--`, `--restricted` (the user's Claude settings files are not loaded),
  `--strict-mcp-config` with no MCP servers, and `--permission-prompts none` (anything that would
  ask is refused). Each kind of task has an exact `--tools` list, the complete set it gets, and the
  same list in `--allowed-tools`:
  - a reader: Read, Glob, Grep;
  - a writer on the host: Read, Glob, Grep, Write, Edit;
  - a writer in a box: those plus the command tool.
- **Checked at start-up:** Tachikoma reads Claude Code's start-up event and stops the task at once,
  as a failure, if its tool list holds anything beyond the list given, or any MCP server or tool
  (the claude.ai connectors seen once in the checks).
- **Sign-in, made sure of:**
  - Removed from the worker's environment for both forms: `ANTHROPIC_API_KEY`,
    `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
    `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, and the other
    providers' keys Tachikoma already removes. `claude-code-api` then gets the user's key as
    `ANTHROPIC_API_KEY`.
  - Before every hand-off, Tachikoma runs `claude auth status` with that exact environment, where
    the task will run (inside its box when it is boxed). `claude-code` needs a claude.ai plan
    login; `claude-code-api` needs the API key. Anything else refuses the hand-off, naming the
    source found. Nothing is kept between hand-offs, so a login changed mid-session is seen (the
    command answered in under 0.6 s in the checks).
  - `--bare` is not used: it would guarantee the key, but it keeps only Bash, Edit and Read.
- **On the host, reading:** in the project folder.
- **On the host, writing:** in its own copy. Never a shell on the host: nothing would keep a command
  inside the copy (the main design's rule).
- **In a box** (`--sandbox live` or `copy`): `.credentials.json` mounted read-only for
  `claude-code`, nothing for `claude-code-api` (the key goes in as a variable for that box only).
  - A writer's box is over its copy, as 12b's writers have, and it may run commands, because the
    box keeps them in.
  - A reader's box is a new kind: the project mounted **read-only** and no command tool. Today's
    boxes all mount `/work` writable (`src/sandbox/executor.ts:346`).
  - Its "skip all safety" option is never used.
- **Network:** in a box, Anthropic's sites must already be allowed; a session with the network off
  refuses it, and Tachikoma never opens the network to make a hand-off work. On the host the
  session's network limit cannot be enforced on the program, so a session with any network limit
  refuses it there.
- **The box image:** a second image on top of the box image, with one Claude Code version fixed and
  hash-checked in each Tachikoma release, built only the first time a Claude Code task needs a box,
  through `tachi sandbox build`. People who never use it never download it.

## 3. Asking and refusing

- **Asking** (a hand-off counts as a command): ask and project modes ask once before the hand-off,
  showing Claude Code and its model, the task, the folder (the project read-only, or its own copy),
  what it may do (read only, with no commands, on the host or in a box; read and write files; a
  writer in a box also runs commands), and in a box that it can read `.credentials.json` (or, for
  `claude-code-api`, that the key goes into the box). Auto mode's
  judge decides on the same details. Never mode does not ask (it already needs `--sandbox copy`).
  With `-p` in ask or project mode there is nobody to ask, so the hand-off is refused, as commands
  are.
- **Refused, with a one-line reason to the lead,** when: the worker is not in the list; `claude` is
  not installed or not logged in (Claude Code's own message passed on); `claude-code-api` has no
  key; `claude auth status` shows a different sign-in than the form needs; the network rule cannot
  be kept (above); a limit is set but no time limit is; in a box, the image is not built yet (the
  reason says to run `tachi sandbox build`).
- **Who can hand off:** only the lead. A 12b writer's own subagents stay Tachikoma subagents, and
  Claude Code gets no tool for starting its own subagents.

## 4. Running, stopping and results

- **Starting:** a slot under `--max-tasks`, foreground or background as today; with `-p`,
  background tasks run in the foreground.
- **On screen:** in the task list like a subagent, labelled Claude Code and its model; the streamed
  output shows each step in the task's view.
- **Stopping:** Esc, Ctrl-C, the time limit, a budget stop or session end kill its whole process
  tree, or its box. A stopped writer's copy is kept for `tachi review`; nothing merges.
- **Results:** its final answer and the time taken; a failure is a result marked as an error with
  Claude Code's own message, and the lead decides. A writer's result goes through 12b's merge; a
  conflict goes back to the lead and is never overwritten.
- **Money:**
  - `claude-code` (plan): its figure is shown marked as plan list price and is not counted against
    a dollar limit; the plan's 5-hour and 7-day allowance use it reports is shown in the status line
    while it runs.
  - `claude-code-api` (key): its cost counts. It is given what is left through `--max-budget-usd`,
    and that sum is set aside while it runs. Setting aside is new: 12a has no such step
    (`src/core/budget.ts`), so it is added to the budget controller. A set-aside sum is taken out of
    what is left for everything else too, so two key tasks cannot be given the same money, and the
    lead's and API subagents' own requests see only what remains. On finishing, its reported cost is
    taken and the rest returned. It can go over by up to one turn.
  - **A key task whose cost never arrives** (killed, crashed, output lost or unreadable): the whole
    set-aside sum counts as spent, marked as not reported (choice 15). A key task started with no
    limits has no set-aside; its lost cost counts as 12a's unknown charge.
  - **`/budget` while a key task runs** (choice 16), naming the task when it refuses:
    - a new dollar limit must be at least what is already spent plus every sum set aside (with $4
      spent and $6 set aside, $7 is refused and $10 allowed);
    - adding a dollar limit is refused while a key task started with no cap is running;
    - removing the time limit is refused while a key task runs and another limit stays.
    The user can stop the task and change the limit then. A plan task does not block removing the
    time limit (choice 18).
- **Requests:** Claude Code's own turns are not counted against a request limit; while it is in
  use, the status line says the request limit covers only Tachikoma's own requests.
- **Limits:** with no limits set, nothing caps it (choice 10). With any limit set, a time limit is
  needed (the only limit Tachikoma can enforce on its loop).

## 5. Local models in Tachikoma's own loop

- **`llamacpp:` provider:** like `ollama:`, through the same OpenAI-format adapter. `llamacpp` on
  its own uses the model the server has loaded; its name and context size come from `/v1/models`.
  Local models are priced at $0, so they work under a dollar limit.
- **Settings:** `llamaServer` (address and start command) and `ollamaServer` (address and start
  command). No default address for llama.cpp, because builds differ (the user's listens on 9931);
  without the setting, `llamacpp:` is refused with a line saying how to add it. `ollama:` keeps
  today's address, `http://localhost:11434`, when there is no setting.
- **Starting needs the setting's command** (choice 17): without it, Tachikoma never starts a server,
  and a request that finds nothing says how to add the setting. It starts one only at an address on
  this PC (`localhost`, `127.0.0.1`, `::1`); a setting with any other address is used but never
  started, and a request that finds nothing there is an ordinary connection error.
- **One start per address:** requests that find the same server down share one start and one wait
  (as `src/memory/hub.ts`'s `join()` shares one hub start).
- **Starting and waiting:** Tachikoma runs the command unchanged and says it is starting the server.
  There is no fixed wait. It waits while the program it started is running: "nothing answers yet"
  (before the port opens; 2.8 s cold in the checks) and "loading" (llama.cpp's 503 "Loading model")
  are both shown as still starting. Esc or Ctrl-C cancels; if the program exits, its last log lines
  are the error.
- **A running server is used, never restarted,** after checking it is the expected server (the
  `server: llama.cpp` header); anything else at the address is refused.
- **Stopping:** at session end, `-p` runs included, Tachikoma stops only a server it started, by its
  own process tree. A server the user started is never touched.
- **Ollama:** its start and readiness follow Ollama's own documentation and are unchecked on a real
  install; tests use a stand-in, and the README says so. A real check is added if the user installs
  Ollama before the build's checklist.

## 6. Testing

- **A stand-in `claude`** (as `tests/standin/docker.mjs` is for Docker) prints the output shapes the
  real one printed in the checks and records the options and variables it was given. Tests check
  the exact options for host reading, host writing and a box, the task after `--`, that
  `claude-code` never receives a key and `claude-code-api` does (in a box, for that box only), each
  refusal, the question in every mode and with `-p`, the plan figure shown and not counted, the key
  form's set-aside, taking and return, two key tasks at once not sharing the last money, Esc, time
  limit and session end killing the stand-in's own child, a stopped writer's copy kept, and a
  writer's merge and conflict through 12b's path.
- **From the review:** the stand-in's start-up event listing an extra tool or an MCP server stops
  the task; `claude auth status` showing the wrong source refuses (a stray key, a token, a cloud
  setting, each removed or refused); a key task killed before its cost arrives counts its whole
  set-aside; a key task's set-aside seen by the lead's own requests and by a second key task;
  `/budget` lowering the cost below a running key task's sum, or removing the time limit, refused
  with the task named; a reader's box mounted read-only with no command tool.
- **From the second review:** a new dollar limit checked against spending plus every set-aside sum,
  with money already spent and two key tasks running, after the limit was first raised; adding a
  dollar limit refused while an uncapped key task runs, and that task's lost cost counted as
  unknown; removing the time limit allowed while only a plan task runs; the sign-in changing
  between two hand-offs (the second refused), and checked inside the box for a boxed task.
- **A stand-in llama.cpp server** answering "Loading model" then ok with the header: start with the
  command, wait, stop at session end; a running server used and left alone; a different server
  refused; the program exiting while loading, with its last log lines; several requests at once
  against a stopped server sharing one start; no setting or a remote address never started.
  **A stand-in Ollama** for the same cases.
- **Real checks in the build** (on the user's say-so): the four reader/writer, host/box profiles'
  real tool lists, as Part D did for the host.
- **Real runs only on the user's say-so:** a few live tests with the real `claude` (tiny tasks, the
  cheapest model) and the real llama-server with the user's command, skipped unless turned on and
  never in CI. Before any llama-server run, free memory is checked against a limit taken from the
  user's recorded coding runs.
- **CI** runs everything except the real runs. A checklist for the user, as in 12a and 12b.

## 7. Words and README

- **New words, each approved by the user before it ships:** the `delegate` description and its
  `worker` choice; the approval question; each refusal reason; the plan-cost and allowance labels;
  the server start, wait and stop lines; help for `--workers`, `llamacpp:`, `llamaServer` and
  `ollamaServer`.
- **README:** the opening release lines; the subagents section, with a "Claude Code as a worker"
  part beside "Subagents that write"; `llamacpp:` and the two server settings; the release list (12c
  done; the small release after 12 with the box merge's bytes stream, the `/resume` and `/branch`
  copies note, and Kimi Code).
- **Known limits listed:** Claude Code never gets a shell on the host; on the host a hand-off is not
  limited by `--network`, which acts only with the sandbox on; its own turns are not counted as
  requests; it can go over its money cap by one turn; a sign-in renewal inside a box is unchecked;
  Ollama start-up is unchecked on a real install; the box's Claude Code is a fixed version that may
  differ from the user's own; claude.ai connectors that come with the login appeared once in the
  checks, and a task that shows any is stopped rather than kept from loading them; several of
  Tachikoma's own requests at once can together pass a dollar limit (12a, unchanged).
- **Design notes added** to the main design and the 12a and 12b designs: Codex dropped (and why),
  Kimi Code later, and the check results.

## Settled from the review

These points needed no choice of the user's; each is settled by a check result or an existing rule:

- exact `--tools` per kind of task, the same list in `--allowed-tools`, and the start-up check that
  stops a task showing any other tool or an MCP server (Part D's tool results; section 2);
- a reader's box mounts the project read-only and has no command tool (the main design's "a task
  that only reads still may not write"; section 2);
- the sign-in variables removed and `claude auth status` checked in the worker's own environment,
  without `--bare` (Part D's sign-in results; section 2);
- a set-aside sum taken out of what is left for every other participant (section 4);
- from the second review: a dollar limit checked against spending plus every set-aside sum, a
  dollar limit not added under an uncapped key task, an uncapped task's lost cost counted as
  unknown, `claude auth status` before every hand-off where the task runs, and the question
  telling a boxed reader from a boxed writer (sections 2 to 4);
- one start per address, starting only at addresses on this PC, and "nothing answers yet" and
  "loading" both shown as still starting while the program runs (section 5).

Not changed, and listed as it is: since 12a, several of Tachikoma's own requests running at once can
each pass the dollar check and together go past the limit, because cost is added when each reply
arrives (`src/providers/metered.ts`). The set-aside covers only key tasks.

## Not in 12c

- Codex as a worker (dropped; check results kept in the notes).
- Kimi Code (the small release after 12, or once its checks pass).
- Claude Code or Codex on a local model (withdrawn).
- MCP servers for Claude Code.
- Claude Code starting its own subagents; Tachikoma writers handing work to Claude Code.
