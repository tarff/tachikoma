# Tachikoma release 10, skills, design (2026-12-02)

Release 10 is skills: skill files in Claude Code's `SKILL.md` format, obra/superpowers built in,
four skills of Tachikoma's own, and skills drafted from experience, saved only on the user's yes.
It also adds two hook events, UserPromptExpansion and PreSkillShellCommand, and takes on the
clean-up items left over from the cleanup between releases 8 and 9. Release 9 is merged (PR #30,
24fb75b; its flaky test fixed in PR #31, a59db77). The overall design and the release order are in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), section 5, "Skills".

Every choice below was the user's, on 2026-12-02, from options offered; "option chosen" quotes it.
Each section was approved as written here.

Claude Code's behaviour is taken from its docs, read 2026-12-02: the skills page
(https://code.claude.com/docs/en/skills.md), the slash commands page
(https://code.claude.com/docs/en/slash-commands.md), the hooks page
(https://code.claude.com/docs/en/hooks.md), the model configuration page
(https://code.claude.com/docs/en/model-config.md), the subagents page
(https://code.claude.com/docs/en/sub-agents.md) and the memory page
(https://code.claude.com/docs/en/memory.md). Superpowers is taken from its repository at tag
v7.0.2 (https://github.com/obra/superpowers/tree/v7.0.2), including its porting guide
(docs/porting-to-a-new-harness.md). Where those say nothing, this design says so.

## The choices

- **When Tachikoma offers a skill by itself:** the main design wanted a count of how often a
  lesson comes back, measured from release 8's lessons. There are none to measure: Tachikoma's
  memory has never been set up on the user's PC. The error log was measured instead (option
  chosen: "Measure from error log"): 641 errors, 628 of them from test runs; real use left 13
  errors in 11 sessions, and none of the 4 tool errors came back. No count can come from that.
  The user first chose to leave the offer out (option chosen: "Ask-only now"), then asked for it
  back ("No I want it automatic"), with the lead deciding instead of a count (option chosen:
  "Model judges, no count").
- **Claude Code's skill fields:** all but the ones that grant trust (option chosen: "All but the
  granting ones"), plus `disallowed-tools`, `shell`, `context: fork` with `agent`, `model` with
  `effort`, and `paths` (all four offered were chosen).
- **Fork skills:** the read-only subagent (option chosen: "Read-only subagent").
- **A skill's model:** switches the turn on any lead, if that provider is set up (option chosen:
  "Switch if that provider is set up").
- **`paths`:** the skill is listed from the first file tool that touches a matching file (option
  chosen: "On first matching file").
- **Asking for a skill:** a command, `/new-skill` (option chosen: "/new-skill command").
- **Superpowers at session start:** loaded, and a setting turns it off (option chosen: "On, setting
  turns it off").
- **Two skills with one name:** neither replaces the other; the project's is renamed (option
  chosen: "Both kept, project renamed"). This corrects the main design, where the project won.
- **Claude Code's skill folders:** not read; release 14's `tachi setup` copies from them (option
  chosen: "Tachikoma's only").
- **Tachikoma's own skills:** all four in the main design (all four offered were chosen).
- **Hook events:** both (option chosen: "Both").
- **The clean-up leftovers:** in this release (option chosen: "Fold into release 10").
- **After the outside review** (six findings on 477ce4f, all checked against the code and taken):
  a skill that moves a turn to another provider asks first (option chosen: "Ask when provider
  differs"); a fork skill may have `` !`command` `` lines, run through the ask before the subagent
  starts (option chosen: "Allowed, through the ask"); an offer that comes late waits for the turn
  under way and is dropped when the conversation changes (option chosen: "Hold, drop on change").
- **After the second outside review** (four findings on 7363156, checked against the code and
  taken): a skill's command that reaches its limit is stopped and the skill does not run (option
  chosen: "Stop it, skill doesn't run"); `disallowed-tools` takes Claude Code's tool names through
  the hooks' table, and a pattern takes the whole tool (option chosen: "Map names; pattern = whole
  tool").
- **After the before-build checks** (2026-12-02, five differences from Claude Code's docs and
  superpowers' scripts, put to the user): PreSkillShellCommand runs after the shell ask, and a
  hook's block leaves the skill running (option chosen: "Follow Claude Code"); a skill's model
  switch fires PreModelSwitch with `source` `skill` (option chosen: "Fire it, source "skill"");
  `command_source` names where the skill came from, `mcp` for an MCP prompt (option chosen: "Map
  ours, "mcp" for prompts"); a command that reaches its limit still stops the skill, though Claude
  Code moves most to the background (kept as chosen before); and one known limit is added, for
  superpowers' brainstorming visual companion.

## Where skills come from, and what the model sees

**What release 10 adds.** Skill files in Claude Code's `SKILL.md` format, superpowers v7.0.2 built
in, four skills of Tachikoma's own, skills drafted from experience, and the UserPromptExpansion and
PreSkillShellCommand hook events. Drafting from experience starts two ways: by itself, when the lead
judges that what a turn with failures taught is worth a skill, or with `/new-skill`. Nothing is
saved without the user's yes.

**Where skills are read from.** Three places, each holding `<name>/SKILL.md` and any supporting
files beside it:
1. built in: superpowers and Tachikoma's own;
2. the user's: `~/.tachikoma/skills`;
3. the project's: `.tachikoma/skills`.

Claude Code's folders (`~/.claude/skills`, `.claude/skills`, `.claude/commands`) are never read.
Release 14's `tachi setup` copies skills from them, after checking each licence.

**Two skills with one name.** The user's replaces a built-in one, as in Claude Code. A project
skill replaces nothing: when its name is taken, it is listed as `project:name`. A cloned repository
can add skills but never quietly swap one the user relies on.

**What the model sees.** At session start, each skill's name and description (with `when_to_use`)
only; the rest loads when the skill is used. The limits are Claude Code's, from its skills page:
each entry is cut at 1,536 characters, and the list as a whole gets 1% of the lead model's context
window. When it does not fit, descriptions drop first, starting with the least used skills; every
name stays.

**Using a skill.** The model calls a `skill` tool with the skill's name and arguments. The user
types `/name args`, and skills appear in the `/` menu beside the built-in commands.
`disable-model-invocation` keeps a skill from the model; `user-invocable: false` keeps it off the
`/` menu.

**Skills with `paths`.** Left out of the model's list until a file tool (read, write or edit)
touches a file matching one of the patterns, which are relative to the project folder. From then
on the skill is listed for the rest of the session. Claude Code's skills page does not say when
such a skill switches on; its memory page says rules with the same patterns load when a file tool
touches a matching file, which is the rule followed here. Shell commands that read a file do not
count. The user can run the skill with `/name` at any time.

**A skill that cannot be read.** A folder with no `SKILL.md`, or a file that cannot be read, is
skipped with one line naming it and why. Frontmatter that is not valid YAML is handled as in Claude
Code: the skill loads with no settings and `/name` still works, and one line warns of it.

## What a skill can do

**Arguments**, as in Claude Code: `$ARGUMENTS`; `$ARGUMENTS[0]` or `$0`; and `$name` for the names
in the skill's `arguments` field. Quotes group words (`"hello world"` is one argument). A missing
`$2` stays as written; a missing named argument becomes empty; `\$` keeps a dollar sign. When
nothing in the skill uses the arguments, they are added at the end as `ARGUMENTS: …`.
`${CLAUDE_SKILL_DIR}`, `${CLAUDE_SESSION_ID}`, `${CLAUDE_PROJECT_DIR}` and `${CLAUDE_EFFORT}` are
filled in, so a skill can point at its own supporting files.

**`` !`command` `` lines** (and the ` ```! ` block form) run before the skill reaches the model, and
their output takes their place. In Tachikoma each one first goes through the normal shell ask, as
a command the model runs would, and then to the PreSkillShellCommand hooks, which see only the
commands allowed at the ask. It runs in bash, or in PowerShell when the skill says
`shell: powershell`, with Claude Code's 2-minute limit. If one gets a no at the ask, or fails, the
skill does not run, and one line says which command stopped it. A command
that reaches the limit is stopped, not moved to the background as the shell tool moves one, and
counts as failed, so a skill never runs on the output of a command still running.

A hook's block, as in Claude Code, stops that command only: the model reads
`[not run: blocked by hook: <reason>]` in its place, the skill still runs, and the user sees a
`Not run in /<name>` line. A hook that answers `continue: false` fails the whole skill with
`Operation stopped by hook: <stopReason>`.

It runs where the shell tool runs. With the sandbox on, that is inside the box, which has bash
only: a `shell: powershell` skill fails there with one line, and never falls back to the user's
machine. The box sees the project's folder alone, so a command there that uses
`${CLAUDE_SKILL_DIR}` for a built-in or user skill finds nothing and fails as any failed command
does; the box is not widened for it (a known limit).

**`disallowed-tools`** takes those tools away until the turn ends, in two places: they are left out
of the tools offered with each request, MCP tools found later included, and a call to one is
refused when it comes. Calls the model made in the same reply as the skill call are not touched,
since they were chosen before the skill loaded. A fork skill's subagent has the same tools taken
away.

Names are taken as Tachikoma's (`shell`, `write_file`), as Claude Code's, turned into Tachikoma's
by the table the hooks already use (src/hooks/tools.ts: `Bash` is `shell`, `Write` is
`write_file`, and so on), and as an MCP tool's full name. The offer and the call are checked with
the same names. A pattern, such as `Bash(rm *)`, takes the whole tool away, which is stricter than
the skill meant and never looser, and a line says so. A name Tachikoma does not know gets a warning
line; it is never passed over in silence.

**`model` and `effort`** apply when the user runs the skill with `/name`, as in Claude Code, for
that turn only; the lead then goes back to what it was. The skill may name a model as
`provider:model`, as a full Claude model name, as `inherit`, or by Claude Code's short names. Those
mean, from its model configuration page on 2026-12-02 for Anthropic's own API: `opus` Opus 5.5,
`sonnet` Sonnet 5.5, `haiku` Haiku 5.5, `fable` Fable 5.2. The table is kept in one place with that
date, since Claude Code says the names move to newer models. If the model's provider has no key,
the turn stays on the lead and a line says why.

A model of another provider than the lead's means the conversation so far is sent to that
provider, so Tachikoma asks first: "This skill runs on `<provider:model>`, which will be sent this
conversation. Go ahead? (y/n)". On no, the turn stays on the lead. Another model of the lead's own
provider is not asked about. The user's PreModelSwitch hooks run for either, and can stop it, the
turn then staying on the lead. Their `source` today is `command` or `picker`; for a skill's
switch, a fork's subagent model included, it is `skill`, a value of Tachikoma's own that the
README marks as not Claude Code's (Claude Code's hooks page does not name skills among the
switches the event covers). With `-p` there is no one to ask: a skill naming another provider
stays on the lead, with one line. `effort` applies only when the turn's model is
Anthropic's, as the effort setting does today.

**`context: fork`** gives the skill's filled-in text to the read-only subagent as its whole task.
The subagent does not see the conversation, and its summary comes back when it is done.
`background` works as in Claude Code: on unless the skill says otherwise, and always waited for
with `-p`. A fork skill that needs changes made reports what to change for the lead to do;
release 12's writing subagents take fork skills over. A fork skill's `` !`command` `` lines run
before the subagent starts, through the ask and the hooks as above, and their output is part of
its task; the subagent itself only reads. The README says so.

A fork skill's `model` and `effort` are the subagent's, not the lead's: they take the place of the
configured subagent model for that one subagent. The question before another provider compares
with the provider that would otherwise get the text, which for a fork is the configured subagent
model's, and it says what would be sent: the skill's filled-in text and its commands' output, not
the conversation. On a no, or a PreModelSwitch hook's stop, the configured subagent model runs it,
as for any `delegate`.

**Read but not acted on**, each named in the README with its reason: `allowed-tools` and `hooks`
(they would grant trust), `agent` (Tachikoma has one kind of subagent), and `license`,
`compatibility` and `metadata` (Claude Code does not act on them either).

## Built-in skills

**Superpowers v7.0.2** (released 2026-11-03; MIT, copyright Jesse Vincent). All 15 skills are
copied into the package unchanged, with the licence and a credit in the README; superpowers' porting
guide forbids changing the skills. `scripts/update-superpowers` pulls a newer version when we choose
to upgrade. Version 7.0.1, named in the main design, has since been followed by 7.0.2.

**The tool map.** Superpowers' skills name actions, not tools, and each harness adds a file saying
which of its tools does each action. Tachikoma adds `tachikoma-tools.md` beside the others
(`skills/using-superpowers/references/`):
- reading a file: `read_file`; writing or editing one: `write_file`, `edit_file`;
- running a command: `shell`; searching: `search_files`, `find_files`;
- a subagent: `delegate`, which only reads until release 12;
- to-dos: `todo`; using a skill: `skill`;
- fetching a page or searching the web: none; Tachikoma has no web tool, and the file says so.

**At session start.** `using-superpowers` is loaded at every session start, and again after
`/clear` and after the conversation is shortened, the three moments superpowers' own hook covers.
One line beside it points to Tachikoma's tool map, since `using-superpowers` names only the other
harnesses' files. `"superpowers": false` in the settings file turns this off; the skills stay
listed.

**Checked before the build, not assumed:**
1. `executing-plans`, `subagent-driven-development` and `brainstorming` have `scripts/` folders,
   which the skills tell the model to run (`bash scripts/sdd-workspace PLAN_FILE`, for one). The
   scripts were read on 2026-12-02, not run: all are bash scripts, and what was found went to the
   user; the brainstorming visual companion's limit is under "Known limits".
2. Superpowers' acceptance test: "Let's make a react todo list" starts brainstorming before any
   code.

**Tachikoma's own skills**, in the same format:
- **memory-and-lessons:** when to search memory, when to record a lesson, and how to use the
  lessons attached to an error;
- **reviewing-sandbox-work:** checking work done in the Docker sandbox's copy before it is kept;
- **engineering-rules:** no assumptions without data, simplicity first, surgical changes, written
  for anyone who installs Tachikoma rather than copied from the user's own file;
- **delegating:** handing reading work to the subagent, and switching the lead with `/lead`; it
  grows in release 12.

The user approves each one's full text before it is committed.

## Skills from experience

**When Tachikoma offers by itself.** At the end of a turn in which a tool call failed and a later
call doing the same job worked (the moment the lesson request already uses), or in which a stored
lesson was attached to an error (a lesson that came back), Tachikoma sends the lead one more
request, apart from the conversation, as the lesson request is sent. It holds the failed call, its
error, the call that worked when there was one, and the lessons involved; a lesson that came back
with no later call working sends the failed call, its error and the lesson. The reply is "none",
or one line saying why this is worth a skill. On "none" the user sees nothing. There is no count
and no cap: every such turn is asked about.

**The offer** comes after the turn, never during it: "This could be a skill: <the lead's reason>.
Draft it? (y/n)".

**An offer that comes late** belongs to the session and the turn that raised it. If another turn
has started by the time the lead answers, the offer waits and is shown when that turn ends. After
`/clear`, `/resume` or `/rewind` its conversation is gone, and it is dropped. The draft is always
made from the turn that raised the offer.

**`/new-skill [what it should cover]`** goes straight to the draft.

**The draft.** A second request asks the lead for a `SKILL.md` in Claude Code's format: a name, a
description of when it applies, and the steps. It draws on the session, and on lessons from memory
that match the subject; with memory off, on the session alone.

**The user's review.** The draft is shown whole, with four choices:
- save to the user's `~/.tachikoma/skills`;
- save to the project's `.tachikoma/skills`, which everyone who clones the project gets, listed as
  `project:name` when the name is taken;
- edit it first, in the external editor, then back to these choices;
- drop it.

When the name is taken in the folder chosen, the user picks between replacing that skill and giving
another name; the question names the file that would be replaced. Nothing is replaced without
asking.

**Where a save can write.** The model picks the name, and the user's edit can change it, so the
name is checked after the edit, as Claude Code's name rules check it, and the place it resolves to
must be inside the chosen skills folder: a save that would leave it through a link or junction is
refused, with one line. Replacing a skill writes its `SKILL.md` only; the files beside it are left
as they are.

The question about replacing is another wait, so the check runs again at the moment of writing:
the place is resolved again, and the file's identity on disk (or, for a new skill, its folder's)
must be the one the user was asked about. If anything changed while the question was up, nothing
is written, one line says so, and the user is asked again.

**In every mode.** Nothing is saved without the user's yes, `never` mode included, and the auto
mode's judge cannot give that yes. With `-p` there is no one to ask: no offers are made, and
`/new-skill` refuses with one line. A saved skill grants nothing, as no skill does.

**Wording.** The user approves the text of both requests and of the offer before the build, as the
lesson request's was.

## Hooks, tests and docs

**UserPromptExpansion** runs when the user types `/skill-name`, or an MCP server's prompt as a
command (release 8c). It runs after UserPromptSubmit and before anything the command would set
going: no `` !`command` `` line has run, no MCP prompt has been fetched and no fork subagent has
started, so a blocked command starts none of them. This keeps today's order, where
UserPromptSubmit runs before an MCP prompt is fetched (src/core/session.ts). Claude Code's input
has a `prompt` field, which is the line as the user typed it (inferred from its docs' example), so
it exists at that point and Tachikoma sends that line there. Its
input has Claude Code's fields: `expansion_type` (`slash_command` for a skill, `mcp_prompt` for an
MCP prompt), `command_name`, `command_args`, `command_source` and `prompt`. The matcher matches
`command_name`. A hook blocks the skill with `decision: "block"` and a reason the user sees, or
with exit code 2; or it adds context with `hookSpecificOutput.additionalContext`. Tachikoma's
built-in commands, `/new-skill` among them, do not fire it, since they do not become a prompt.

**PreSkillShellCommand** runs for each `` !`command` `` line after the shell ask, so it sees only
the commands allowed at the ask. Its matcher is `Bash` or `PowerShell`. A hook can block a command
but cannot approve or change one: exit code 2, `permissionDecision: "deny"` and
`decision: "block"` block it, and so do `ask`, `defer` and any `updatedInput`. What a block and
`continue: false` do is under "What a skill can do".

**Read in Claude Code's docs before the build** (2026-12-02): PreSkillShellCommand's input has
Claude Code's fields: `tool_name` (`Bash` or `PowerShell`), `tool_input.command`, `tool_use_id`
(which names no call in the transcript), `command_name`, `command_source` and `invoked_by`.
Claude Code's `invoked_by` is `user`, `claude` or `other`; Tachikoma sends only `user` or
`claude`. The docs list `command_source` values for PreSkillShellCommand only (`userSettings`,
`projectSettings`, `policySettings`, `plugin`, `builtin`) and give no list for
UserPromptExpansion, whose example shows `plugin`. Tachikoma's mapping is its own, the same in
both events: `builtin` for a built-in skill (superpowers and Tachikoma's own), `userSettings` for
one in `~/.tachikoma/skills`, `projectSettings` for one in `.tachikoma/skills`, and `mcp` for an
MCP prompt, a value of Tachikoma's own that the README marks as not Claude Code's.

**Tests,** each part with a stand-in model, so no real requests: reading skills (frontmatter, bad
frontmatter, two skills with one name, the listing limits); `paths` switching on; every argument
substitution; `` !`command` `` lines through the ask and the hook, and stopping the skill when
declined at the ask or failed; a hook's block leaving the skill running with
`[not run: blocked by hook: <reason>]` in that command's place, and `continue: false` failing
it with `Operation stopped by hook: <stopReason>`; fork skills, the model switch and
`disallowed-tools`; the offer and the draft,
with `-p` and `never` mode; both hook events. And, from the outside review: a blocked expansion
runs no command, fetches no MCP prompt and starts no subagent; a `shell: powershell` skill in the
sandbox never runs on the user's machine; a disallowed tool is neither offered nor run, an MCP
tool found later included, in the lead and in a fork's subagent; the question before another
provider, its no, and a PreModelSwitch hook's stop; a save through a link or junction refused,
and a replace leaving the files beside `SKILL.md`; a late offer held during a turn and dropped
after `/clear`, `/resume` and `/rewind`. And, from the second review: a fork skill's model on its
subagent, the question naming the skill's text as what is sent, and the configured subagent model
on a no; `Bash` and `Write` in `disallowed-tools` taking `shell` and `write_file` away, a pattern
taking the whole tool, an unknown name warned of; a save refused when its place changes while the
replace question is up; a command reaching its limit stopped, the skill not run, and no command
left running. The touched test files run during the build, and the
whole suite once at the end.

**With a real model, only after asking the user:** superpowers' acceptance test. Then a short
checklist in the user's terminal: run a skill with `/name`, get an offer, save a draft, and turn
superpowers off.

**README:** a Skills section; the fields read but not acted on, with reasons; the `superpowers`
setting; the two hook events moved from planned to built; and the known limits below.

## The clean-up leftovers

The page request and the three MCP server items were designed and approved in the
[cleanup design](2026-11-25-tachikoma-cleanup-design.md) ("The page request, and the MCP server
items", with their words approved at that plan) and moved out of it on 2026-11-27. They are built
here as designed there:
1. **A cancelled page request:** when a server cancels an "open this page?" request while its
   question is up, the question closes, the page is never opened, and a grey line says
   "`<server>` withdrew its request to open a page."
2. **A refusal during start or refresh:** a server whose connection the allowed-sites check refuses
   is not marked ready, and is handled as a refusal at any other time.
3. **A refusal after ready:** a refusal arriving in the resource or prompt lists fails the
   connection the same way, even when the server is already ready; other failures of those lists
   do not.
4. **Failed resource and prompt lists:** kept, shown on the server's row in `/mcp` ("resources could
   not be listed: `<error>`"), and listed again on Reconnect; the server's tools stay offered.
5. **A hung Docker test:** each real-Docker test names its container and removes it when the test
   ends, however it ends.

And one flaky test noted since:

6. **The saver tests' 1-second limit** (`SHORT`, tests/memory/saver.test.ts) is also applied to
   requests that are meant to be answered, so a slow CI runner fails them. Those requests get a
   limit that fits a slow runner, measured on CI before it is set, not chosen.

The flaky folded-row test is already fixed (PR #31). The EBUSY failure has the cleanup's retries,
and its cause is still unknown (cleanup design, "As built").

## Known limits

- How often the lead says a turn is worth a skill, and how often the user says yes, has never been
  measured; there was no real data for it.
- Claude Code's skill folders are not read until release 14.
- Superpowers' skills that fetch pages or search the web have no tool for it.
- Fork skills only read until release 12; the delegating skill grows then too.
- `allowed-tools`, `hooks` and `agent` are read but not acted on.
- In the sandbox, `` !`command` `` lines run in bash only, and cannot reach a built-in or user
  skill's own folder.
- Superpowers' brainstorming visual companion page loads a logo from primeradiant.com, and on
  Windows its start script runs in the foreground until the server exits. The model runs that
  script through its shell tool, which, as the user's answer of 2026-12-02 expects, moves it to
  the background (not confirmed by the checks); it is not a skill's `` !`command` `` line.

## Not in this release

- Reading `~/.claude/skills`, `.claude/skills` and `.claude/commands` (release 14, `tachi setup`).
- Writing subagents for fork skills (release 12).
- A count or cap on offers; only the lead's judgement decides.

## As built (2026-12-03)

The build followed the plan's revision 4. The user's answers to its questions, and the choices
made during the build, changed or filled in this design as below; the README says what was built.

The plan's questions (all "Recommended", 2026-12-02, but Q15 and Q32, which the user chose):
- Q1: the frontmatter is read with the `yaml` package (2.9.1), installed through sfw.
- Q2: outside the sandbox a skill's commands run in Git Bash on Windows, and a bash skill does not
  run without it; elsewhere in `bash`; `shell: powershell` works on Windows only.
- Q3: `-p` reads its first word: a skill the user may type runs, and `/new-skill` is refused; a
  skill that does not run, and `/new-skill`, end the run with exit code 1.
- Q4: a typed `/project:name` or `/superpowers:name` finds a skill before an MCP prompt.
  Superpowers' skills are listed by their bare names, and `superpowers:<name>` finds them, for
  names the superpowers copy has only (step 21b).
- Q5: the `skill` tool's `file` input returns one of a skill's own files; the sandbox limit covers
  every skill's folder; a save is Tachikoma's own write, not the model's.
- Q6: the list is in the `skill` tool's description.
- Q7: the list is measured with the lead's own size estimate against 1% of its window. An unknown
  window, and the first request of a conversation, send the whole list. "Least used" counts uses
  since the launch.
- Q8: only the short-name table was added; no price rows.
- Q9: a skill's turn is handed its own model; PreModelSwitch runs, PostModelSwitch does not.
- Q10: a subagent can be started with its own model and with tools taken away.
- Q11: offers work with memory off, for a turn where a failed call was followed by one that worked.
- Q12: the draft's lesson search borrows the failed call's lesson values.
- Q13: `"superpowers": false` takes effect at the next launch.
- Q14, Q15, Q23, Q27, Q31: the real-Docker tests remove their containers by label; the saver
  tests' limit was measured in 3 CI runs on a measuring branch (3 to 10 ms) and set at 10 s, the
  file's existing limit; real Docker for the closing run is asked about then.
- Q16: superpowers v7.0.2 was cloned from GitHub, and nothing in it was run.
- Q17: Claude Code's pages were read again (before-build checks, section D): saved names follow
  the skills standard with a to z only (1 to 64 of a-z, 0-9 and hyphens, no hyphen at either end
  or twice in a row); the `Skill` tool takes `skill` and `args`; a ```! block is one command; a no
  reuses `Shell command permission check failed for pattern "<command>"`; a PreSkillShellCommand
  hook that fails lets the command run unless `onFailure` is `"block"`, or, on Windows without Git
  Bash, the hook is run by a shell with `onFailure` unset (PreToolUse's rule); neither new event
  has a time limit of its own.
- Q18: for a skill named like a built-in command, the command wins when typed, and the model keeps
  the skill.
- Q19: every command is asked about, then every allowed one goes to the hooks, before any runs.
- Q20: names are read leniently and saved strictly; a name with a control character, `<` or `>`
  is refused when read too.
- Q21: every name stays, over the budget, with one line.
- Q22: no link or junction below a skills folder is followed.
- Q24: the configured fallback can rescue a skill's turn with no further question.
- Q25: a resumed conversation gets `using-superpowers` at its next `/clear` or shortening.
- Q26: the tool map's text is part of what is given at session start.
- Q28: on Windows the session-start text gives Git Bash's path; the map says scripts cannot run
  in the sandbox; a package made on Windows loses the scripts' executable mark (a known limit).
- Q29: `/clear`, `/resume`, `/branch`, a rewind and the rewind list's summarize drop a waiting
  offer; `/compact`, the automatic shortening and a code-only restore keep it.
- Q30: on Windows a program that outlives its command may still run, and the limit's line says so.
- Q32: a typed skill gives the model the typed line, then the skill's text.

Choices made during the build:
- The offer and the question before another provider are asked in the window's form, ending
  `? [y/n]`, not `? (y/n)`.
- A restriction field (`disable-model-invocation`, `disallowed-tools`) of the wrong kind, or named
  in frontmatter that is not valid YAML, skips the whole skill; the text "true" or "false" counts.
- Arguments follow Claude Code's backslash and quoting rules; an apostrophe is a letter.
- Typed skills ignore letter case; the `/` menu shows `/name <hint>` and the description's first
  line; a refused typed skill's line is grey, a failed one's red.
- A skill's commands: exit code 1 from a lone search or comparison is a result; a failed
  command's line carries its output; a bash command's error output goes into its output; `Ran
  anyway in /<name>` follows a hook's failure.
- `disallowed-tools`: a name ending in `*` takes every tool whose name it starts; a refused call
  reads `Tool <name> is not available for the rest of this turn.`; a fork skill's are taken from
  its subagent only.
- Outside the sandbox a skill's text starts with `Base directory for this skill: <folder>` (step
  19b).
- The session-start text is in superpowers' own wrapper, ahead of SessionStart hooks' text.
- Tachikoma's four skills are built in too, so 19 skills are listed.
- `/new-skill` drafts from the conversation so far and the user's words, sent as a summary
  request is.
- A draft whose restriction field has the wrong kind is refused before saving; the saved line
  comes from the list read again, and that read's new lines are shown.
- The page request's line is said only for the server's own cancel; a `/mcp` row's list error has
  no colon when it has no words; a drop or a lost sign-in during a refresh keeps the server
  stopped.
- At the wording review (step 35): the built-in-command line says "in the window"; the no-bash
  lines have two forms, and macOS and Linux look for bash before asking; `-p` says when a hook's
  question about a model switch has nobody to answer it.
