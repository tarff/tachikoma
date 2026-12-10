# Tachikoma release 12b, subagents that write, design (2026-12-11)

Release 12b lets the lead hand writing work to subagents. Each writing subagent works in its own
copy of the project, which merges back into the folder the lead works in when it finishes. Fork
skills can write too, and each writer gets its own MCP servers where they can be kept to its copy.
Release 12a (spending limits) is merged (PR #36, 8a15084). The overall design is in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), section 2 "Orchestration and
loops" (the delegation rules this release builds) and section 3 "Sandbox".

Every choice below was the user's, on 2026-12-11, from options offered; "option chosen" quotes it.
The seven sections were each approved as first shown. Section 6 waited for a measurement of the
judge's cost (see "The judge's cost, measured").

## The choices

1. **Sandbox off:** a writer edits only (option chosen: "Edit only"). With the sandbox off it gets
   read, find, search, write and edit on its own copy, and no shell. Commands need `--sandbox live`
   or `copy`, where each writer gets its own container. This keeps the main design's rule that a
   worker that can run code is confined to its copy, which approving the task does not lift.
2. **How the lead asks for a writer:** a switch on `delegate` (option chosen: "A write switch").
3. **Ask mode:** one question at merge (option chosen: "Once, at merge"). The writer edits its copy
   without asking; commands in its container are asked one by one, as the lead's are.
4. **Conflicts:** all or nothing (option chosen: "All or nothing"). Git's three-way merge first;
   if any file still conflicts, nothing merges.
5. **Nesting:** one level deeper (option chosen: "Yes, one level deeper"). A writer may start
   readers and writers of its own, which merge into its copy; those cannot start more.
6. **MCP:** the writer's own box servers (option chosen: "Own box servers").
7. **The judge's cost:** measured before this design was finished (option chosen: "Measure
   first").
8. **Fork skills:** as Claude Code does (option chosen: "As Claude Code does"). A fork skill writes
   unless its `agent` field is `Explore` or `Plan`.
9. **Containers:** the memory ceilings fit Docker (option chosen: "Ceilings fit Docker").
10. **Leftover copies:** kept for `tachi review` (option chosen: "Keep for tachi review").
11. **The judge's request:** cached on Anthropic models (option chosen: "Cache it").

Section 4's one open point, an `agent` name Tachikoma does not know, was shown as "runs as a
reader" and approved as shown.

## 1. Starting a writing subagent, and what it gets

`delegate` gains one argument, `write: true`. Without it nothing changes: the subagent reads, as
today (`SUBAGENT_TOOLS`, src/tools/index.ts). With it, the subagent:

- **gets its own copy of the project** before it starts, taken from the folder the lead works in:
  the live project with the sandbox off or live, the session's private copy in copy mode;
- **gets tools by sandbox kind:**
  - sandbox off: `read_file`, `find_files`, `search_files`, `write_file` and `edit_file`, held to
    its copy, and no shell;
  - sandbox live or copy: the same and the shell, inside its own container that mounts only its
    copy;
  - in both, `memory_search` when memory is on (search only, as readers have today);
- **can start subagents of its own** (choice 5): readers, and writers that copy from its copy and
  merge back into it. A subagent started by a writer gets no `delegate`, so none goes deeper;
- **has its own system prompt,** in place of `subagentPrompt`'s "You can only read"
  (src/core/prompt.ts): it works in a copy that merges back when it finishes, and its last reply
  goes to the lead;
- **is named `general-purpose` to hooks** (`SubagentStart`, `SubagentStop`), as Claude Code names
  its writing agent. Readers keep `Explore`.

As for readers today: background runs, `-p` waiting in the foreground, the `/tasks` panel with
time, tokens and cost, Esc stopping the subagents a turn waits for, and `--max-tasks` (default 8)
capping how many run at once. Subagents still get no `skill` tool.

The `delegate` tool's description and the lead's `delegating` skill
(skills/tachikoma/delegating/SKILL.md) are rewritten: when to hand off writing (separate pieces of
work that do not touch the same files), that a conflict means nothing merged, and that the lead
checks a writer's changes before building on them.

## 2. The copy, and merging back

**The copy** is made as copy mode makes one (src/sandbox/snapshot.ts): untracked and ignored files
included, links kept as links and never followed, `.git` and `.tachikoma` left out. It lives in
Tachikoma's data folder under the session, one folder per writer (`t1`, `t2` and so on). With the
sandbox on, the writer's container gives the copy a new git repository of its own, as copy mode's
box does (`commitArgs`, src/clilib.ts), so it can commit there; its commits stay in its copy. If
the disk cannot hold the copy, the start is refused and the lead is told why.

**When the writer finishes,** its copy is compared with how it began (src/sandbox/changes.ts). If
nothing changed there is nothing to merge. Otherwise:

1. **Ask mode** (choice 3): one question names the subagent and lists the files it changed, with a
   key that opens the changes screen copy mode's review uses. A no merges nothing. With `-p` the
   question is refused, as the lead's own writes are there.
2. **One merge at a time.** Merges into one folder wait their turn, and the lead's own `write_file`
   and `edit_file` calls wait for a merge too, so two writers can never both pass the conflict
   check against the same old version of a file (main design, section 2).
3. **Every file is checked before any is written** (choice 4), with the conflict check of
   src/sandbox/apply.ts: a file unchanged in the target since the copy was taken is replaced; one
   changed on both sides goes through git's three-way merge; if any file still conflicts, nothing
   is written.
4. **Protected files** (git hooks, settings files) are asked about even in auto mode, as the lead's
   own writes to them are.
5. **Backups** are kept as copy mode's review keeps them (`.tachikoma/backups`); if writing fails
   part way, the files already written are restored from them.
6. **Afterwards** the lead's search index and file-change hooks see the change (today a
   subagent's `filesMayHaveChanged` is ignored, src/core/session.ts), and the copy is removed.

**What the lead gets** is the subagent's answer and one of: the files merged; the conflicting files
and the copy's path, so it can read the subagent's versions; or a note that nothing merged
(stopped, failed or refused).

**In `never` mode** (copy mode) writers merge into the session's private copy with no question;
the user's final review covers their changes with the lead's.

**A known limit:** a command already running (the lead's or the user's), or the user's own editor,
can change a file while a merge is being written. The merge waits only for Tachikoma's write and
edit tools.

## 3. Containers and MCP servers (sandbox on)

**Each writer's container** comes from the same image as the lead's box, with the same network
setting (off, on or the allowed sites) and the same `sandboxLimits`, and mounts only the writer's
copy at `/work`. In live mode it never sees the real folder: separate containers on one shared
live mount are not allowed (main design, section 2). It is labelled with the session and the
subagent's id, so the sweep of leftover containers finds it, and is removed when the writer ends,
or at exit.

**When containers can start** (choice 9): a writer's container starts only while every box's
memory ceiling, the lead's included, fits in Docker's memory less the 1 GiB Tachikoma already
leaves for Docker itself (README, "The box's limits"). Otherwise the writer waits for a place, as
subagents over `--max-tasks` do, and `/tasks` shows it waiting. Nested writers' containers count
too. With the default limits this is about 6 writers at once on any size of Docker, since each
ceiling is the same share of Docker's memory. No new setting: a smaller `sandboxLimits` memory lets
more run.

**Commands in a writer's container** go through the same gate as the lead's, with questions that
name the subagent: asked one by one in ask mode, judged in auto, run in never.

**MCP servers** (choice 6): each local server that runs in the box today starts again in the
writer's container, working in its copy, and the writer gets all of those servers' tools. Calls to
them follow the lead's rules (src/core/permissions.ts, `needsApproval`): asked in every mode except
a box server with the network off in `never`. Servers marked `"host"` and remote servers are not
started again: the writer gets only their tools the user marked trusted (read-only), as readers do
today, since their effects cannot be kept to the writer's copy (main design, "MCP tools"). The
writer's servers stop when it ends.

**With the sandbox off** there is no container: the writer uses Tachikoma's own file tools held to
its copy, and gets trusted read-only MCP tools only.

## 4. Fork skills

Tachikoma acts on a fork skill's `agent` field (choice 8), today read but not acted on
(`NOT_ACTED_ON`, src/skills/frontmatter.ts):

- **`agent` left out, or `general-purpose`:** the skill runs as a writer, under sections 1 to 3.
  This is Claude Code's default ("If omitted, uses `general-purpose`",
  code.claude.com/docs/en/skills.md, checked 2026-12-11).
- **`agent: Explore` or `agent: Plan`:** the skill runs as a reader, as every fork skill does
  today.
- **Any other name** (a custom agent from Claude Code's `.claude/agents/`): Tachikoma does not read
  agent files, so it cannot know that agent's tools. The skill runs as a reader, and the skill list
  notes `agent <name> is not read; runs as a reader`.

`allowed-tools` stays not acted on: in Claude Code it lets the named tools run without asking, and
acting on it would let a skill file skip the user's approval. `hooks` stays not acted on.
`disallowed-tools` still takes tools away (`disallowed-tools: Bash` gives a writing skill no
shell). `background` still defaults to true; with `-p` the run waits.

**A change to flag:** a fork skill that leaves out `agent` starts writing in 12b. The README's
release notes say so, and how to keep one reading: `agent: Explore`. None of Tachikoma's own skills
forks.

## 5. Stopping, failures and leftovers

- **Stopping:** Esc or Ctrl-C stops the writers a turn waits for; background writers go on, as
  readers do. Stopping a writer stops the subagents it started. A stopped writer's changes do not
  merge; its copy stays.
- **Failures:** a writer whose container stops, Docker stops, or whose model errors out fails as a
  reader would: the lead gets the failure text and a note that nothing merged. A failure while
  files are being written is undone from the backups (section 2).
- **Spending limits during a merge:** a merge spends no model money, so one that has started
  finishes even if a limit stops the subagents. In ask mode its question is still asked.
- **Leftovers** (choice 10): when the session ends, a writer copy with no changes is removed, and
  one with unmerged changes stays. `tachi review` (src/sandbox/copies.ts) lists those beside copy
  mode's copies, by session and subagent (`t2 (fix the parser)`), to see the changes, apply them to
  the folder they came from with the same conflict check, or discard them. In copy mode a writer's
  folder is the session's private copy, so its leftover applies there, ahead of that session's own
  review. Leftover containers are cleared by the sweep, as today.
- **Closing the window** stops every writer; an open merge question is dropped and that writer's
  copy is kept for `tachi review`. The exit line says how many writer copies wait there.

## 6. Spending limits and the judge

**The limits cover writers fully.** 12a meters every model request, whoever makes it
(src/providers/metered.ts); nothing in the code limited it to readers, only the README's words
(README "The limits cover only subagents that read in this release"), which are rewritten.

- A writer is admitted as a reader is (`budget.admit("subagent")`, src/core/tasks.ts), and so is a
  subagent a writer starts.
- Working time counts only while the lead waits, as in 12a; a writer's container starting and a
  merge spend no model money.
- The limits note the model sees (`limitsText`) reaches writers, as it reaches readers.
- A hard stop stops every writer and its subagents; merges already started finish (section 5).
- `/tasks` shows each writer's cost with its subagents' inside it, so a parent's figure includes
  its children's.

**The judge's request is cached** on Anthropic models (choice 11). Today it is sent with
`cache: false` (src/safety/judge.ts; the reason given in src/core/types.ts was that its one message
differs every time). The measurement below found most of it is the same on every check. So:

- The request's blocks are reordered so the parts that stay the same come first: the judge's
  rules, then the instruction files' text, then the user's messages, then the tool calls so far,
  then the action to judge, last. This changes release 7's block order (choice 6), with the user's
  approval.
- Cache points sit after the instruction files and after the tool calls, so each check reads the
  one before it. Other providers get the same order with no cache marks.
- The judge's spend still shows as the judge's. The README's auto-mode text says its request is
  cached, and why.

### The judge's cost, measured

Measured 2026-12-11 by rebuilding the judge's requests from the 57 Tachikoma sessions saved on the
user's PC, with no model or token-counting call (notes:
`~/.claude/orch/Agent Harness/2026-12-11-release-12b-design/judge-cost.md`, with the script and its
data).

- 17 sessions had any action auto mode sends to the judge: 35 checks, a median of 2 per session,
  at most 4.
- One request is a median 7,700 characters (7,171 to 10,779). The instruction files' text is a
  median 80% of it and is the same on every check in a session; the tool calls are a median 4.2%
  (largest 9.3%), so shortening them would save little.
- The sessions record no token counts, so dollar figures were priced at one token per character, an
  upper bound; the real figure is lower by the real ratio, not yet measured. At that bound one check
  on Opus 5.5 costs a median $0.031, and all 35 checks $1.13.
- Caching, as above: about 32% of the judge's input cost saved overall, 45 to 57% in sessions with
  3 or 4 checks, and about 24% more on a session's only check (a cache write is 1.25 times the
  input price and nothing reads it). These shares do not depend on the token ratio. Checks in one
  session were at most 164 seconds apart, inside the 5-minute cache.
- Anthropic's minimum cacheable length is 512 tokens on the current models (claude-api skill,
  shared/prompt-caching.md). A 7,000-character request falls short only above about 13 characters
  per token.
- Writing subagents add judged checks (their commands), which moves more sessions into the range
  where caching saves.

After release, real token counts from 12b sessions can confirm the per-check cost.

## 7. Testing and words

**Tests use no real model calls:** fake models drive the writers, as with today's subagent tests.

- **Merging,** on real temporary folders: a clean merge; a file merged by git's three-way merge; a
  conflict leaving the target untouched; a failed write restored from backups; two writers
  finishing together and merging one after the other; the lead's edit waiting for a merge; a
  protected file asked about in auto; the ask-mode question answered yes, no, and refused with
  `-p`.
- **Tools per sandbox kind:** no shell with the sandbox off; paths held to the copy; links kept,
  not followed.
- **Containers,** with the Docker stand-in the tests use today: the memory-fit count for small,
  default and large Docker sizes; the labels; removal at the end and at exit.
- **Nesting:** a writer starts a writer that merges into its copy; one level down nothing can start
  more.
- **MCP:** a fake box server starts per writer; host or remote servers give trusted read-only tools
  only.
- **Fork skills:** `agent` left out, `general-purpose`, `Explore`, `Plan`, and an unknown name.
- **Leftovers:** `tachi review` lists, applies and discards a writer's copy, including copy mode's
  order.
- **Stopping and limits:** Esc, a parent stopping its children, a spending stop during a merge.
- **The judge:** the reordered request holds every block; cache marks on Anthropic only.

Test folders are deleted by exact name only. A checklist for the user to run in the window comes at
the end, as with 12a.

**Words.** Every new line the model or the user sees gets its own number (W62 and up) and the
user's approval before the build, as in 12a.

## README

Rewritten: the subagent section ("Subagents that read"), fork skills ("only reads", and "Fork
skills only read until release 12b"), the MCP lines ("Subagents only read, so they get only the
tools you trust" and "Planned for release 12b ... each worker's own servers"), the subagents note
("Subagents only read. Ones that edit or run commands are planned for release 12b"), the limits
note on subagents that write, the judge's caching in auto mode, the release list, and
`tachi review` for writers' copies. Release notes flag fork skills that start writing.

## Not in 12b

- Claude Code, Codex and Kimi as workers: 12c.
- Nesting deeper than one level below the lead.
- Acting on `allowed-tools` and `hooks` in skills, and reading `.claude/agents/` files.
- A merge lock on commands already running, or on the user's editor (section 2's known limit).
