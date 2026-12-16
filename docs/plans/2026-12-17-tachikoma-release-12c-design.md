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
seven sections, each approved.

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
- **Logins:** `claude-code` always uses the user's Claude plan: API key variables are removed from
  its environment, so a key there cannot silently turn plan work into paid work. `claude-code-api`
  is given the key (section 4).
- **Several at once:** several hand-offs in one turn run at the same time, within `--max-tasks`.

## 2. How Claude Code runs

- **Every run:** `claude -p` with streamed JSON output and `--no-session-persistence`, the task
  after `--`, `--restricted` (the user's Claude settings files are not loaded; no MCP servers start)
  and `--permission-prompts none` (anything that would ask is refused).
- **On the host, reading:** `--allowed-tools` Read, Glob and Grep, in the project folder.
- **On the host, writing:** in its own copy, Read, Glob, Grep, Write and Edit. Never a shell on the
  host: nothing would keep a command inside the copy (the main design's rule; restricted mode
  removes the command tools).
- **In a box** (`--sandbox live` or `copy`): the box over its copy as 12b's writers have, with only
  `.credentials.json` mounted read-only (for `claude-code`) and the command tool allowed too,
  because the box keeps commands in. Its "skip all safety" option is never used.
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
  what it may do (read; read and write files; in a box, also run commands), in a box that it can
  read `.credentials.json` (or, for `claude-code-api`, that the key goes into the box). Auto mode's
  judge decides on the same details. Never mode does not ask (it already needs `--sandbox copy`).
  With `-p` in ask or project mode there is nobody to ask, so the hand-off is refused, as commands
  are.
- **Refused, with a one-line reason to the lead,** when: the worker is not in the list; `claude` is
  not installed or not logged in (Claude Code's own message passed on); `claude-code-api` has no
  key; the network rule cannot be kept (above); a limit is set but no time limit is; in a box, the
  image is not built yet (the reason says to run `tachi sandbox build`).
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
    and that sum is set aside while it runs, so two at once cannot both be given the same money; on
    finishing, its reported cost is taken and the rest returned. It can go over by up to one turn.
- **Requests:** Claude Code's own turns are not counted against a request limit; while it is in
  use, the status line says the request limit covers only Tachikoma's own requests.
- **Limits:** with no limits set, nothing caps it (choice 10). With any limit set, a time limit is
  needed (the only limit Tachikoma can enforce on its loop).

## 5. Local models in Tachikoma's own loop

- **`llamacpp:` provider:** like `ollama:`, through the same OpenAI-format adapter. `llamacpp` on
  its own uses the model the server has loaded; its name and context size come from `/v1/models`.
  Local models are priced at $0, so they work under a dollar limit.
- **Settings:** `llamaServer` (address and start command) and `ollamaServer` (address, default
  `http://localhost:11434` as today, and start command, default `ollama serve`). No default address
  for llama.cpp, because builds differ (the user's listens on 9931); without the setting,
  `llamacpp:` is refused with a line saying how to add it.
- **Starting:** when a request finds nothing answering at the address, Tachikoma runs the command
  unchanged and says it is starting the server. There is no fixed wait: it waits while the program
  is running and still loading (llama.cpp answers "Loading model"). Esc or Ctrl-C cancels; if the
  program exits, its last log lines are the error.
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
- **A stand-in llama.cpp server** answering "Loading model" then ok with the header: start with the
  command, wait, stop at session end; a running server used and left alone; a different server
  refused; the program exiting while loading, with its last log lines. **A stand-in Ollama** for the
  same cases.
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
- **Known limits listed:** Claude Code never gets a shell on the host; a network limit refuses it on
  the host; its own turns are not counted as requests; it can go over its money cap by one turn; a
  sign-in renewal inside a box is unchecked; Ollama start-up is unchecked on a real install; the
  box's Claude Code is a fixed version that may differ from the user's own.
- **Design notes added** to the main design and the 12a and 12b designs: Codex dropped (and why),
  Kimi Code later, and the check results.

## Not in 12c

- Codex as a worker (dropped; check results kept in the notes).
- Kimi Code (the small release after 12, or once its checks pass).
- Claude Code or Codex on a local model (withdrawn).
- MCP servers for Claude Code.
- Claude Code starting its own subagents; Tachikoma writers handing work to Claude Code.
