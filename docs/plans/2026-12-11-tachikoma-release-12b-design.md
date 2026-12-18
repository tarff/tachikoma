# Tachikoma release 12b, subagents that write, design (2026-12-11)

Release 12b lets the lead hand writing work to subagents. Each writing subagent (a writer) works in
its own copy of the project, which merges back into the folder the lead works in when it finishes.
Fork skills can write too, and each writer gets its own MCP servers where they can be kept to its
copy. Release 12a (spending limits) is merged (PR #36, 8a15084). The overall design is in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), section 2 "Orchestration and
loops" (the delegation rules this release builds) and section 3 "Sandbox".

Every choice below was the user's, on 2026-12-11, from options offered; "option chosen" quotes it.
The first version of this design (21f0caf) had seven sections, each approved as first shown. Two
reviews of it the same day, one by the user and one checked line by line against the code, found
that several of its statements did not hold and that it left cases open. The design was revised:
choices 12 to 21 below are the user's answers to the points that needed a choice, and choice 9 was
replaced by choice 15. A second review by the user, of the revised version (4189f1d), led to choices
22 and 23, and a re-check of that revision replaced choice 23 by choice 24. A third review by the
user (660e366) led to choices 25 and 26. The points that did not need a choice are settled by
keeping existing rules, each named where it applies; "Settled from the reviews" lists them.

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
9. *Replaced by choice 15.* (The rule chosen first, that every box's memory ceiling must fit in
   Docker's memory, would start no writer at all on an 8 GiB Docker: see section 3.)
10. **Leftover copies:** kept for `tachi review` (option chosen: "Keep for tachi review").
11. **The judge's request:** cached on Anthropic models (option chosen: "Cache it").
12. **Where a copy lives with the sandbox off:** in the data folder, with a narrow exception (option
    chosen: "Data folder, narrow exception").
13. **Git-ignored files, links and type changes:** left out of a merge (option chosen: "Leave them
    out").
14. **Protected files in a merge:** the same as the lead's own writes (option chosen: "Same as the
    lead").
15. **Containers:** one always, more while they fit (option chosen: "One always, more if fit").
16. **Room for nested subagents:** the parent lends its place (option chosen: "Parent lends its
    place").
17. **Hooks:** given the copy's paths (option chosen: "The copy's paths").
18. **A fork skill's embedded commands:** on the lead's side, as today (option chosen: "Lead side,
    as today").
19. **A writer that finishes with work still running:** children first (option chosen: "Children
    first").
20. **Restore code:** undoes merged files like the lead's own edits (option chosen: "Yes, like the
    lead's").
21. **Trust given to an MCP server:** carries over to its copy in a writer's container (option
    chosen: "Carry over").
22. **A nested writer's kept changes, once its parent's copy is gone:** they apply to the folder the
    parent merged into (option chosen: "Parent's destination").
23. *Replaced by choice 24.* (It assumed a rewind can start while a writer runs; `/rewind` is
    refused then, src/tui/app/rewind.ts.)
24. **Rewinding while subagents run:** stays refused, as today (option chosen: "Keep today's
    refusal").
25. **Switching conversations while a writer runs:** `/clear` and `/resume` are refused (option
    chosen: "Refuse switching").
26. **Discarding a parent's kept copy with kept nested work:** asked, then both discarded (option
    chosen: "Ask, then discard both").

Section 4's one open point in the first version, an `agent` name Tachikoma does not know, was shown
as "runs as a reader" and approved as shown.

## 1. Starting a writing subagent, and what it gets

`delegate` gains one argument, `write: true`. Without it nothing changes: the subagent reads, as
today (`SUBAGENT_TOOLS`, src/tools/index.ts). With it, the subagent:

- **gets its own copy of the project** before it starts, taken from the folder the lead works in:
  the live project with the sandbox off or live, the session's private copy in copy mode (section
  2);
- **gets tools by sandbox kind:**
  - sandbox off: `read_file`, `find_files`, `search_files`, `write_file` and `edit_file`, whose
    project is its copy (choice 12), and no shell;
  - sandbox live or copy: the same and the shell, inside its own container that mounts only its
    copy;
  - in both, `memory_search` when memory is on (search only, as readers have today);
- **is held to its copy** (choice 12): a read or write of any path outside its copy is refused, not
  asked or judged. Today a path outside the tools' project is asked about, or judged in auto
  (src/core/permissions.ts, `needsApproval`), with no protected-file check; for a writer that would
  let one edit go straight into the user's folder. This is the rule the box modes already keep
  ("A path outside it is refused", release 7 design);
- **edits its copy without asking** (choice 3): its gate lets writes inside its copy through in
  every mode, since nothing there reaches the user until the merge, which is where the question,
  the judge and the protected-file rule apply (section 2). Its commands, MCP calls and other actions
  go through the gate as the lead's do;
- **can start subagents of its own** (choice 5): readers, and writers that copy from its copy and
  merge back into it. A subagent started by a writer gets no `delegate`, so none goes deeper. A
  reader started by a writer reads its parent's copy, with the same refusal outside it;
- **has its own system prompt,** in place of `subagentPrompt`'s "You can only read"
  (src/core/prompt.ts): it works in a copy that merges back when it finishes, its last reply goes
  to the lead, and paths outside its copy are refused;
- **is named `general-purpose` to hooks** on every event it fires (`agent_type`, today always
  `Explore`, src/hooks/hooks.ts), as Claude Code names its writing agent. Readers keep `Explore`.
  The `delegate` call is shown to hooks as Claude Code's `Agent` call (src/hooks/tools.ts), with
  `subagent_type` `general-purpose` for `write: true` and `Explore` without it; a hook's rewrite of
  `subagent_type` sets `write` the same way.

As for readers today: background runs, `-p` waiting in the foreground, the `/tasks` panel with
time, tokens and cost, Esc stopping the subagents a turn waits for, and `--max-tasks` (default 8)
capping how many run at once. Subagents still get no `skill` tool and no `search_code`.

**Permissions in a chain.** A nested subagent's gate is made from its parent writer's gate, and the
lead's gate stays the top of the chain: auto mode's refusal count, its pause and the mode's version
are the lead's for every level (today `top` is taken as the nearest parent, permissions.ts). The
judge sees the whole chain's calls: the lead's, then the parent writer's (including the `delegate`
call that holds the nested task), then the subagent's own (today only the lead's and one gate's
own, src/safety/judge.ts `judgeOf`).

The `delegate` tool's description and the lead's `delegating` skill
(skills/tachikoma/delegating/SKILL.md) are rewritten: when to hand off writing (separate pieces of
work that do not touch the same files), that a conflict means nothing merged, that files git
ignores never merge, and that the lead checks a writer's changes before building on them.

## 2. The copy, and merging back

### Where a copy lives

Each writer's copy has its own folder in Tachikoma's data folder, apart from copy mode's session
copies: `writers/<session>/<tN>/`, with `base/`, `work/` and the manifest, as
src/sandbox/snapshot.ts makes them. So removing a copy-mode session's copy never removes a writer's
leftover. A nested writer's copy sits beside its parent's (`t3` from `t1`), with its parent named in
its manifest.

The file tools refuse every path in the data folder, where the saved login lives
(src/tools/files.ts, "is in Tachikoma's data folder, which the file tools never touch"). The
exception is narrow (choice 12): a writer's file tools, and those of a reader it starts, may use
that writer's own `work/` folder and nothing else there. After a conflict with the sandbox off, the
lead's file tools may read, never write, the files of a kept writer copy, to redo the work. With the
sandbox on, the lead's file tools work through its box, which sees only its own `/work`, so the
conflict result itself carries each conflicting file's markers instead (section 2, "What the lead
gets"). Every other path in the data folder stays refused for everyone.

### Taking the copy

The copy is made as copy mode makes one: untracked and ignored files included, `.git` and
`.tachikoma` left out, links inside the project kept as links and never followed. A link that leads
outside the project or nowhere is left out. A relative link needs Windows' Developer Mode or admin
rights to recreate, so a project holding one cannot be copied on a PC without them; this is copy
mode's limit today, which 12b brings to the sandbox-off user, and the README says so. With the
sandbox on, the writer's container gives the copy a new git repository of its own, as copy mode's
box does (`commitArgs`, src/clilib.ts); its commits stay in its copy.

**No host access to a running box's folder.** Release 7's rule is that nothing on the host opens a
path in a box's folder while the box runs, since a command in the box can swap a folder for a link
between a check and an open (release 7 design, "the host never opens"). So:

- when the folder a writer copies from is one a box is running over (the lead's box in live and
  copy mode, the parent writer's box for a nested writer), the copy is read through that box's
  helper. Release 9's exact-byte jobs work on one known file at a time (`look`, `copyOut`;
  src/sandbox/boxWorkspace.ts), and the helper has no job that walks a tree (its `find` matches
  files by name, src/sandbox/helper.ts). So the helper gains one: a walk of the folder that follows
  no link, giving each entry's kind, each file's size and executable bit, and each link's target
  as written. The host then sorts what the walk gives as snapshot.ts does (ignored or not, links
  kept or left out) and takes each file out with `copyOut`'s checks, and makes links and folders
  in the copy itself, which no box runs over yet;
- a merge into such a folder is written through that box's helper with `swapIn`, and its deletes
  the same way;
- a writer's own container, its background commands and its MCP servers are stopped before its
  copy is read for the merge (choice 19), as copy mode's review waits for the box to stop
  (src/sandbox/changes.ts, src/sandbox/apply.ts).

With the sandbox off there is no box, and only Tachikoma's own file tools write to the copy.

Copying a whole project file by file through a box's helper is slower than the host's own copy,
and how much slower is not measured. The build measures it first, on this project with its
`node_modules`; if a copy takes too long to be usable, the user decides then, with that number.

**Disk and refusals.** A copy holds the project twice (`base/` and `work/`), ignored folders such
as `node_modules` included. Before copying, Tachikoma adds up the project's size and checks the
disk's free space for twice that; if it does not fit, the start is refused and the lead is told
how much is needed and free. A copy that fails part way, or that snapshot refuses ("would not hold
still", a link leading out), is removed, and the lead is told why the writer did not start.

### Merging back

When a writer has finished, and its own subagents have ended (choice 19), its copy is compared with
how it began (src/sandbox/changes.ts). If nothing changed there is nothing to merge. Otherwise the
merge goes through four steps, each a state the writer shows in `/tasks`:

1. **Decisions,** all made before the lock is taken (step 2), so nothing waiting for the user or the
   judge holds up the lead. They follow how the lead's own writes are decided in each mode (choices
   3 and 14; src/core/permissions.ts):

   | Mode | Files in the project | Protected files |
   |---|---|---|
   | ask | one question names the subagent and lists every file, with a key that opens copy mode's changes screen; a no merges nothing | marked in that question |
   | project | merged unasked, as the lead's edits run unasked there | one question lists them; a no leaves them out |
   | auto | merged unasked | the judge decides each; a paused auto (after refusals) asks the user instead |
   | never | merged unasked into the session's copy | left out and listed |

   With `-p` no one can be asked: in ask mode the question is refused and nothing merges; a
   protected file that would be asked is left out. A protected file the judge or the user refuses
   is left out and listed; the rest merges.
2. **Waiting its turn.** One merge into a folder at a time, and the lead's own `write_file` and
   `edit_file` calls into that folder wait for a merge too, as does `tachi review` applying to it
   from another terminal. The lock is a file in Tachikoma's data folder, named for the target
   folder, never a file inside the target, which a box may be running over. The lock is taken after
   the answer, so a question waiting for the user never holds up the lead.

   **Checked again under the lock.** Decisions can go stale while a merge waits its turn: the user
   can switch `project` to `ask`, or another merge can change the folder. So once the lock is
   held, the merge checks that the gate's version is the one its decisions were made under (the
   gate already voids a pending judge answer when its version changes, src/core/permissions.ts) and
   that the changes it was approved for are the ones it is about to write. If either differs, it
   lets the lock go, makes its decisions again (step 1), and waits its turn again; it never asks the
   user or the judge while holding the lock.
3. **Checking, with nothing written.** Every change is sorted against the folder as it is now:
   - a file unchanged in the folder since the copy was taken: to be replaced;
   - a file changed on both sides: git's three-way merge is run into a scratch file in the
     writer's copy folder, never into the target; a clean result is to be written, anything else is
     a conflict. A binary file changed on both sides, a delete against a change, and, with no git on
     PATH, every two-sided change are conflicts, as in src/sandbox/apply.ts;
   - git-ignored files, links and type changes: left out (choice 13), as copy mode's review shows
     them without applying them;
   - protected files: as decided in step 1;
   If anything is a conflict, nothing is written (choice 4), and the conflict markers stay in the
   writer's copy folder (with the sandbox on, they also go to the lead in the result).
4. **Writing.** The changes are written in one go: deletes first, as the window's review does for
   case-only renames on Windows and macOS (src/tui/Review.tsx), then the rest. Each file is backed
   up first, keyed by writer as well as session, so a second writer's merge of a file the first
   already merged is not refused (today the key is the session alone, src/sandbox/apply.ts). Where
   the backups go depends on the target, so the host never writes inside a folder a box runs over:
   - into the real project (sandbox off or live): in its `.tachikoma/backups/<session>/<tN>/`, as
     copy mode's review keeps them; live mode's box cannot see `.tachikoma` (src/sandbox/mounts.ts);
   - into a copy (copy mode's session copy, or a parent writer's copy): beside that copy in the data
     folder, never inside its `work/`, whose box hides nothing; a `.tachikoma` left in `work/`
     would also show in the session's review as never applied.

   **The log.** Each file's step is written to the writer's applied log, and flushed to disk,
   before it is made, with the file's fingerprint before the merge and the one it has after, as
   copy mode's apply log does today (src/sandbox/apply.ts, `logRow` and `appliedSoFar`). Copy
   mode's fingerprint is the content hash alone, which cannot tell a step that only changed the
   executable bit from one never made; a writer's fingerprint is whether the path exists, what kind
   of entry it is, its bytes' hash, and its executable bit, the one mode bit a merge carries (as the
   snapshot records it). The other mode bits are not compared. Windows has no executable bit.

   **The "after" fingerprint is read, not predicted.** A new file's mode is what the user's umask
   leaves (src/sandbox/apply.ts), and the host's apply and the box's `swapIn`
   (src/sandbox/helper.ts) set modes differently, so the bit a merge asks for need not be the one
   that lands. So each file goes in three logged steps:
   - a row naming the temporary file it will be staged as (beside its place) is written first, so a
     crash after staging always leaves a row that finds it;
   - the file is staged, its executable bit is set outright to the merge's value (a set mode is not
     filtered by the umask; the host's apply today only creates with a mode, so it gains this step),
     and its fingerprint is read back; a second row records that read fingerprint as the "after";
   - only then is it moved into place.

   Recovery removes a staged file named by a row and never moved in. Through a box, the helper's
   finishing step today sets the bits, checks and renames in one call (`swapEnd`,
   src/sandbox/helper.ts), so it is split in two, the read fingerprint coming back before the rename
   is asked for, with the swap's own record of what it started and wrote (`Flight`,
   src/exec/workspace.ts) carrying the staged name. And the helper's start keeps a replaced file's
   own mode (`swapStart`); a merge's executable bit is passed to it instead, so a change to that bit
   alone is not lost.

   The log sits with the writer's copy (`writers/<session>/<tN>/`), and its first row names the
   folder the merge writes into and where its backups go: copy mode's log has neither, as it always
   applies to the folder its copy was taken from, while a writer's leftover can apply to its
   parent's destination (choice 22) or, from copy mode, to the real project. Recovery reads both
   from that row, never from the manifest. Once every file is written, a last row marks the merge
   done, and only then is the copy removed.

   **Undoing.** If a write fails, the steps already begun are undone in reverse order. Each file is
   judged by its fingerprint now: one with the merge's "after" fingerprint is put back (a replaced
   file from its backup with its executable bit, an added file removed, a deleted file restored);
   one with the "before" fingerprint was never written; one with any other fingerprint was changed
   by someone since, and is left alone and reported, never overwritten. The undo's own steps are
   logged the same way, so an undo cut short is finished the next time.

   **After a crash.** The next launch, or `tachi review`, takes the target folder's lock and holds
   it while it reads the log and undoes: with the done row, the merge finished and only removing the
   copy is left; without it, the merge is undone as above. If an undo itself fails, nothing more is
   tried: the user is told which files and which backups, and the README says how to put them back
   by hand.

**Restore code** (choice 20). Each merged file's text from before the merge is recorded for Restore
code as the lead's own edits are, under the latest prompt of the session at the moment the merge is
written (the prompt whose turn is running, or, between turns, the last one so far), in the order it
was written among the lead's own records, not under the prompt that started the writer: Restore
code takes each file's earliest record from the restore point on (src/core/checkpoints.ts), so
recording a late merge under an early prompt would put back the wrong text when the lead edited the
file in between. Restore code takes the same lock as merges. So
rewinding to before any prompt puts files back as they were then, merged or not. `/rewind` stays
refused while any subagent or background command runs or waits (choice 24; src/tui/app/rewind.ts),
writers included, so a rewind never races a merge in this session; the shared lock covers `tachi
review` applying from another terminal. `/clear` and `/resume` stay refused the same way while a
writer runs or waits to merge (choice 25), as they already are while a subagent runs
(`stillRunning`, src/tui/app/queue.ts); a writer waiting to merge counts as running. So a merge is
always filed in the conversation that started it, and there is always a prompt to file it under.

**Afterwards** the lead's search index and file-change hooks see the change (today a subagent's
`filesMayHaveChanged` is ignored, src/core/session.ts), and the copy is removed.

**What the lead gets** is the subagent's answer and one of: the files merged, with any left out and
why; the conflicting files, with where to read the writer's versions (sandbox off) or, with the
sandbox on, each text conflict's markers as `read_file` would show them, within the same output
limit (`MAX_TOOL_OUTPUT`, src/tools/files.ts), and a binary or delete conflict named only; or a
note that nothing merged (stopped, failed or refused). A conflicting writer's copy is kept for
`tachi review`.

**In never mode** (copy mode) writers merge into the session's private copy with no question; the
user's final review covers their changes with the lead's.

**A known limit:** a command already running that the lead or the user started, or the user's own
editor, can change a file between the check and the write. The merge waits only for Tachikoma's own
write and edit tools and for `tachi review`.

### When a merge can no longer be stopped

- **Decisions and waiting its turn:** Esc in a turn that waits for the writer, stopping the writer,
  or closing the window cancels the merge; the copy is kept for `tachi review`. A spending limit's
  stop does not cancel it, since merging spends no model money; in ask mode its question is still
  asked.
- **Checking:** the same as above; nothing has been written.
- **Writing:** it is no longer cancelled. It finishes, or undoes itself on a failure, and closing
  the window waits for it before the window's copy-mode review starts.

## 3. Containers and MCP servers (sandbox on)

**Each writer's container** comes from the same image as the lead's box, with the same network
setting (off, on or the allowed sites) and the same `sandboxLimits`, and mounts only the writer's
copy at `/work`. In live mode it never sees the real folder: separate containers on one shared live
mount are not allowed (main design, section 2). It is labelled with the session and the subagent's
id, so the sweep of leftover containers finds it and `tachi review` can tell one writer's container
from another's (today `boxCheck` picks containers by session alone, src/sandbox/copies.ts).

**No box reaches another.** A file mount of its own does not keep a writer from reaching a service
another box runs, such as a dev server in the lead's live box, which works on the real folder. So
no box can reach the lead's box or another writer's over the network:
- with the network on, today's boxes share Docker's default `bridge` (src/sandbox/executor.ts),
  where containers reach each other; each writer's box gets a network of its own instead, as the
  sites network makes one (`--internal` aside);
- with the allowed sites, each writer's box gets its own internal network, and the launch's one
  proxy is joined to each, so every box reaches the proxy and nothing else (today the lead's box and
  the proxy share one network, src/sandbox/sitesNet.ts). The proxy has its own address on each
  network; each writer's box is given the one on its own network for its proxy settings and DNS,
  and the launch's check that the proxy answers runs for each writer's network as it does for the
  lead's;
- with the network off, a box has none.

**When containers can start** (choice 15). A box's default memory ceiling never goes below 4 GiB
(src/sandbox/executor.ts, `boxLimits`): on an 8 GiB Docker the lead's box takes 4 GiB, leaving room
under the 1 GiB kept for Docker itself for no second box. So:

- one writer's container may always run beside the lead's box, even past the fit rule;
- more start only while every running box's ceiling, the lead's and the proxy's included, fits in
  Docker's memory less the 1 GiB Tachikoma leaves for Docker itself (README, "The box's limits");
- otherwise a writer waits for a place, as subagents over `--max-tasks` do, and `/tasks` shows it
  waiting. No writer waits for ever: the first always fits;
- where Docker cannot apply memory limits (some Linux setups), there are no ceilings to add up, and
  writers start up to `--max-tasks`.

With default limits that is 1 writer on an 8 GiB Docker, 2 on 16 GiB and 6 on about 31 GiB. A
ceiling is a cap, not memory set aside (Tachikoma's own test suite peaked at 2.0 GB in its box), but
on a small Docker the lead's box and the first writer's together can be capped above Docker's
memory, so two heavy jobs at once could have Docker stop one. The README says so.

**Room for nested subagents** (choice 16). While a writer waits for its own subagents, it gives up
its `--max-tasks` place, and its child writer's container may start even past the rule above. So a
parent never deadlocks waiting for a child, with `--max-tasks 1` too. It takes its place back when
its children end; if none is free then, it waits for one before its merge.

**Commands in a writer's container** go through the same gate as the lead's, with questions that
name the subagent: asked one by one in ask mode, judged in auto, run in never.

**MCP servers** (choice 6). Each local server that runs in the box today starts again in the
writer's container, working in its copy, and the writer gets all of those servers' tools. Calls to
them follow the lead's rules: tools the user marked trusted run unasked, in the writer's copy of the
server too (choice 21; src/mcp/tools.ts, `approveOf`), and other calls are asked in every mode
except a box server with the network off in never (permissions.ts, `needsApproval`). Servers marked
`"host"` and remote servers are not started again: the writer gets only their tools the user marked
trusted (read-only), as readers do today. The main design says a host or remote tool whose effects
cannot be kept to the worker's copy is not given to it; a trusted read-only tool has no effects to
keep, which is why choice 6 gives them. The writer's servers stop with its container (section 2).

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

**Embedded commands** (choice 18): a fork skill's commands that run when it is filled in (Claude
Code's `!` lines) run before the copy is made, as the lead's own commands, asked or judged as the
lead's are (src/skills/invoke.ts runs `expanded` before `tasks.start`). Their output goes into the
writer's task. The README says so.

`allowed-tools` stays not acted on: in Claude Code it lets the named tools run without asking, and
acting on it would let a skill file skip the user's approval. `hooks` stays not acted on.
`disallowed-tools` still takes tools away (`disallowed-tools: Bash` gives a writing skill no
shell). `background` still defaults to true; with `-p` the run waits.

**A change to flag:** a fork skill that leaves out `agent` starts writing in 12b. The README's
release notes say so, and how to keep one reading: `agent: Explore`. None of Tachikoma's own skills
forks.

## 5. Hooks, stopping, failures and leftovers

**Hooks** (choice 17). A writer's tool calls fire the user's hooks as the lead's do, but with its
copy's paths, never the real project's: today every subagent gets the lead's path mapping
(src/core/tasks.ts), so a "format the file just written" hook would rewrite the user's real file
outside the merge.

- With the sandbox on, hooks are given the writer's box paths (`/work/...`) and start in the user's
  own folder, as copy mode's hooks are today, so a hook cannot open the copy's files (the README's
  copy-mode limit).
- With the sandbox off, hooks are given the copy's own paths and start in the copy's `work/`
  folder, with `CLAUDE_PROJECT_DIR` set to it.
- A hook's rewrite of a tool's input is mapped back the same way; a rewritten path outside the copy
  is refused (section 1).
- An `mcp_tool` hook on a writer's call calls the writer's own box servers where it has them, and
  the lead's host and remote servers otherwise (today always the lead's, src/hooks/hooks.ts).

**A writer that finishes with work still running** (choice 19): its background commands are
stopped; it waits for its own subagents to end and merge into its copy, or be kept for review,
before its own merge; then its container and servers stop. A copy stays while any subagent still
merges into it. Closing the window stops everything, children first.

**Stopping.** Esc or Ctrl-C stops the writers a turn waits for; background writers go on, as
readers do. Stopping a writer stops the subagents it started. A stopped writer's changes do not
merge; its copy stays. Section 2 says when a merge can no longer be stopped.

**Failures.** A writer whose container stops, Docker stops, or whose model errors out fails as a
reader would: the lead gets the failure text and a note that nothing merged. A failure while files
are being written is undone from the log (section 2).

**Leftovers** (choice 10). When the session ends, a writer copy with no changes is removed, and one
with unmerged changes stays. A writer's copy can be listed only once the writer has ended (its
manifest is renamed then, as copy mode's is in src/clilib.ts), so `tachi review` in another terminal
never applies a copy a writer is still editing. `tachi review` (src/sandbox/copies.ts) lists them
beside copy mode's copies, by session and subagent (`t2 (fix the parser)`), to see the changes,
apply them to the folder they came from with the same merge steps (section 2), or discard them. A
nested writer's leftover is listed under its parent's, and applies into its parent's copy while
that copy is kept; once the parent's copy is gone, it applies to the folder the parent merged into,
with the same conflict check (choice 22), so a child never holds back its parent's merge.

Where a kept child applies is written into the child's own folder when the child is kept, not when
its parent's copy is removed, so no crash between the parent's done row and its removal can lose
it: the record names the parent's copy, and, for when that copy is gone, the parent's destination.
The parent's destination is fixed when the parent starts (the folder it copied from), so the record
never needs changing, whether the parent later merges, has no changes, or is removed. If that
destination is copy mode's session copy and it is later applied or discarded, the child applies to
the real project, as copy mode's own leftovers do (below). Discarding a parent's kept copy in
`tachi review` names its kept nested work and asks whether to discard both; a no discards nothing
(choice 26).

In copy mode a writer's folder is the session's private copy. Closing the window keeps waiting
leftovers and starts the session's own review as today; the exit line says how many writer copies
wait for `tachi review`. A copy-mode leftover applies into the session's copy while that copy is
kept; once the session's copy has been applied or discarded, it applies into the real project, still
through `tachi review`, so the user still reviews it. Leftover containers are cleared by the sweep,
as today.

## 6. Spending limits and the judge

**The limits cover writers fully.** 12a meters every model request, whoever makes it
(src/providers/metered.ts); nothing in the code limited it to readers, only the README's words
(README "The limits cover only subagents that read in this release"), which are rewritten.

- A writer is admitted as a reader is (`budget.admit("subagent")`, src/core/tasks.ts), and so is a
  subagent a writer starts.
- **Working time** counts a writer as 12a counts every subagent (src/core/budget.ts, `#working`):
  from when it has a place until it ends, in the background too and whether or not the lead waits,
  except while it has a question open. Overlaps count once. For writers:
  - taking its copy, starting its container, checking and writing its merge count;
  - waiting for a place does not, as today;
  - its merge question counts as a question open, so it does not;
  - waiting for its own subagents counts unless every one of them has a question open, so a parent
    does not keep the clock running while its child waits for the user.
- The limits note the model sees (`limitsText`) reaches writers, as it reaches readers.
- A hard stop stops every writer and its subagents; merges follow section 2's states.
- `/tasks` shows each writer's cost with its subagents' inside it, so a parent's figure includes
  its children's.

**The judge's request is cached** on Anthropic models (choice 11). Today it is sent with
`cache: false` (src/safety/judge.ts; the reason given in src/core/types.ts was that its one message
differs every time). The measurement below found most of it is the same on every check. So:

- The request's blocks are reordered so the parts that stay the same come first: the judge's
  rules, then the instruction files' text, then the user's messages, then the tool calls so far,
  then the action to judge, last. This changes release 7's block order (choice 6 there), with the
  user's approval.
- One cache mark goes after the instruction files, the part that is the same on every check in a
  session. A mark after the tool calls would be written on every check and never read back, as the
  calls list changes each time (it holds the action's own call, and a subagent's calls are added
  after the lead's). The request type gains a way to mark that one point (today `cache` is a single
  switch, src/core/types.ts, and the Anthropic provider sets one mark for the whole request,
  src/providers/anthropic.ts).
- Other providers get the same order with no mark. The judge's spend still shows as the judge's.
  The README's auto-mode text says its request is cached, and why.

### The judge's cost, measured

Measured 2026-12-11 by rebuilding the judge's requests from the 57 Tachikoma sessions saved on the
user's PC, with no model or token-counting call (notes:
`~/.claude/orch/Agent Harness/2026-12-11-release-12b-design/judge-cost.md`, with the scripts and
their data).

- 17 sessions had any action auto mode sends to the judge: 35 checks, a median of 2 per session,
  at most 4.
- One request is a median 7,700 characters (7,171 to 10,779). The instruction files' text is a
  median 80% of it and is the same on every check in a session; the tool calls are a median 4.2%
  (largest 9.3%), so shortening them would save little.
- The sessions record no token counts, so dollar figures were priced at one token per character, an
  upper bound; the real figure is lower by the real ratio, not yet measured. At that bound one check
  on Opus 5.5 costs a median $0.031, and all 35 checks $1.13.
- These are estimates from replaying saved sessions, not measured reuse: they hold only if the
  marked part is long enough to be cached and the cache is hit. The test below shows the marked part
  stays byte for byte the same; after release, the provider's own counts of cache reads show the
  real reuse.
- With one mark after the instruction files, reused only within a session: about 32% of the
  judge's input cost saved overall; 31% in sessions with 2 checks; 52% with 3 or 4; and about 23%
  more on a session's only check, since a cache write costs 1.25 times the input price and nothing
  reads it. Marks after the messages and after the calls added nothing. These shares do not depend
  on the token ratio. Checks in one session were at most 164 seconds apart, inside the 5-minute
  cache.
- Anthropic's minimum cacheable length is 512 tokens on the current models (claude-api skill,
  shared/prompt-caching.md). The smallest marked part here was 6,764 characters, over that at any
  ratio down to 0.25 tokens per character. In a project with no instruction files the marked part
  would be about 890 characters and might not be cached.
- Writing subagents add judged checks (their commands), which moves more sessions into the range
  where caching saves.

After release, real token counts from 12b sessions can confirm the per-check cost.

## 7. Testing and words

**Tests use no real model calls:** fake models drive the writers, as with today's subagent tests.

- **Merging,** on real temporary folders:
  - a clean merge; a file merged by git's three-way merge; a conflict leaving the target untouched,
    with no markers file written into it; deletes written first;
  - a batch mixing ordinary changes with an ignored file, a link and a type change: the ordinary
    changes merge and the rest are listed as left out;
  - a failure after a new file was added and a file replaced: both undone from the log, executable
    bits included; a stop part way undone at the next launch; an undo that fails reported;
  - two writers finishing together and merging one after the other; a second writer merging a file
    the first already merged (backups keyed by writer);
  - the lead's edit, and `tachi review` from another process, waiting for a merge;
  - ordinary and protected files in ask, project, auto (judged, and a paused auto asking) and never,
    in a window and with `-p`; every decision made before the lock is taken;
  - the ask-mode question answered yes, no, and refused with `-p`; the lead's writes not held up
    while it waits;
  - a stop at each state (decisions, waiting its turn, checking, writing) by Esc, by the writer's
    stop, by a spending stop and by closing;
  - crashes just before and just after a file's swap, after the done row but before the copy is
    removed, and halfway through an undo; a file someone changed after the crash left alone;
  - Restore code putting merged files back; a writer started at prompt 1 merging after the lead
    edited the same file at prompt 2, then a rewind to before prompt 1 and to before prompt 2;
    `/rewind` refused while a writer runs or waits to merge;
  - recovery of a leftover applied to its parent's destination and of a copy-mode leftover applied
    to the real project, each undone in the folder its log names;
  - a nested writer kept after a conflict, then its parent merging (with and without changes of
    its own), then the child applied by `tachi review` to the parent's destination; the same after
    the session's copy is applied; discarding the parent asking about the child; a crash after the
    parent's done row and before its copy is removed, the child still applying to the parent's
    destination;
  - a crash after a step that only changed the executable bit, and an executable bit changed by
    someone after the crash left alone; on Linux, an added executable file under a umask that
    clears owner execute (such as 177) landing executable and undone after a crash, through both the
    host's apply and the box's `swapIn`; a replaced file whose only change is the executable bit,
    through both; a crash after staging and before the fingerprint row, the staged file removed;
    recovery holding the folder's lock;
  - a merge queued behind another while the mode changes from `project` to `ask`: decided again,
    and the question asked with the lock let go;
  - `/clear` and `/resume` refused while a writer runs or waits to merge; a merge between prompts
    filed under the last prompt, after the lead's own edits of that prompt;
- **Held to the copy:** with the sandbox off, reads and writes outside the copy refused in every
  mode, auto included; the rest of the data folder refused; the lead reading, not writing, a kept
  copy; links kept, not followed.
- **The copy through a running box:** with a box running over the source or target folder, the
  copy and the merge go through the box's helper (with the stand-in the box tests use), never the
  host's own reads and writes; a writer's own box stopped before its copy is read.
- **Containers,** with the Docker stand-in the tests use today: the first writer always starting;
  the fit count for 8, 16 and 31 GiB; no limits applied; the labels, per writer; removal at the end
  and at exit; each writer's box on a network of its own with the network on and with the allowed
  sites, the one proxy joined to each, each writer given the proxy's address on its own network
  and checked there, and the allowed sites still reached. The stand-in checks the wiring and the
  failures only; that a service on the lead's box and on a sibling writer's box cannot be reached
  from a writer's box is checked with real Docker, in the user's checklist.
- **Nesting:** a writer starts a writer that merges into its copy; one level down nothing can start
  more; `--max-tasks 1` with a parent waiting for its child; a full set of parents each waiting for
  a child; the judge seeing the chain's calls; auto's counts shared with the lead.
- **Lifecycle:** a writer finishing with a background command and a background child running.
- **Hooks:** a writer's hooks given its copy's paths with the sandbox off and on, with distinct
  lead and writer folders; a rewrite pointing outside the copy refused; `agent_type`
  `general-purpose`; an `mcp_tool` hook reaching the writer's own server.
- **MCP:** a fake box server starts per writer; a trusted tool runs unasked there; host or remote
  servers give trusted read-only tools only.
- **Fork skills:** `agent` left out, `general-purpose`, `Explore`, `Plan`, and an unknown name;
  typed and model-started forks with embedded commands running on the lead's side.
- **Leftovers:** `tachi review` lists, applies and discards a writer's copy, a nested one under its
  parent, and a copy-mode one before and after its session's copy is gone; a running writer's copy
  not listed.
- **Working time,** with a fake clock: a background writer with the lead idle; a parent waiting for
  a child that waits for the user; a writer queued for a place.
- **The judge:** two requests in a row, the second with more calls and with a subagent's calls
  added, have the same bytes up to the mark; the mark only on Anthropic.
- **Disk:** a copy refused when free space is short, and a copy that fails part way removed.

Test folders are deleted by exact name only. A checklist for the user to run in the window comes at
the end, as with 12a.

**Words.** Every new line the model or the user sees gets its own number (W62 and up) and the
user's approval before the build, as in 12a.

## Settled from the reviews

These points needed no choice of the user's; each is settled by an existing rule, named where it
applies:

- copies and merges through a running box's helper, and a writer's box stopped before its copy is
  read (release 7's rule; section 2);
- the merge in four states, with nothing written until every change is checked, an undo log, and
  backups keyed by writer (section 2);
- deletes first (the window's review's order; section 2);
- writer copies apart from copy mode's session copies, and listable only once the writer has ended
  (section 2 and 5);
- one gate chain topped by the lead's, and the judge seeing the chain's calls (section 1);
- writers counted for working time as 12a counts every subagent (section 6);
- one cache mark after the instruction files (the re-measured judge cost; section 6);
- the disk checked before copying (section 2);
- per-writer container labels, one sites proxy per launch, and no box reaching another (section
  3);
- the merge log's done row and undo by fingerprint (copy mode's apply log; section 2);
- every merge decision made before the lock, by mode, as the lead's writes are decided, and checked
  again under the lock (section 2);
- fingerprints that include existence, kind and the executable bit, and recovery under the lock
  (section 2);
- a kept child's destination written into its own folder before its parent's copy goes (section 5);
- writers' hooks named `general-purpose` on every event (section 1).

## README

Rewritten: the subagent section ("Subagents that read"); fork skills ("only reads", "Fork skills
only read until release 12b", and their embedded commands); the MCP lines ("Subagents only read, so
they get only the tools you trust", "Planned for release 12b ... each worker's own servers"); the
subagents note ("Subagents only read. Ones that edit or run commands are planned for release 12b");
"Subagents change no file" in Restore code; hooks' `agent_type` ("always `Explore`") and the
`Agent` call's `subagent_type`; the limits note on subagents that write; the box's limits and how
many writers' containers start; the judge's caching in auto mode; `tachi review` for writers'
copies; the copy-mode link limit reaching sandbox-off writers; the release list. Release notes flag
fork skills that start writing.

## Not in 12b

- Claude Code, Codex and Kimi as workers: 12c.
  **Note (2026-12-18):** release 12c built Claude Code only; a Claude Code writer works in its own
  copy merged back through this design's path. Codex was dropped, as Tachikoma already signs in to
  the ChatGPT plan itself and Codex's own sandbox did not hold on Windows without four extra
  options; Kimi Code moved to the small release after release 12, as its checks need a paid login.
  The checks' results are in the [release 12c design](2026-12-17-tachikoma-release-12c-design.md),
  "What the checks found", and what the build checked on the real programs is in the
  [release 12c checklist](2026-12-17-tachikoma-release-12c-checklist.md).
- Nesting deeper than one level below the lead.
- Acting on `allowed-tools` and `hooks` in skills, and reading `.claude/agents/` files.
- Code search (`search_code`) for subagents, readers or writers.
- A merge lock on commands already running, or on the user's editor (section 2's known limit).
