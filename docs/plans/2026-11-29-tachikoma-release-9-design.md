# Tachikoma release 9, rewinding, design (2026-11-29)

Release 9 is rewinding: going back to an earlier message, with the files put back as they were
then (user, 2026-11-06, option chosen: "Right after release 8"). The cleanup between releases 8
and 9 is merged (PR #28, 7fb666f; PR #29, 528f39d). The overall design and the release order are
in [2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md). Release 3 left Claude Code's
rewind menu out and kept Esc Esc on an empty prompt free for it
([release 3 design](2026-10-25-tachikoma-release-3-design.md), "Esc Esc").

Every choice below was the user's, on 2026-11-29, from options offered; "option chosen" quotes it.
Each section was approved as written here.

Claude Code's behaviour is taken from its docs, read 2026-11-29: the checkpointing page
(https://code.claude.com/docs/en/checkpointing.md), the commands page
(https://code.claude.com/docs/en/commands.md), the settings reference
(https://code.claude.com/docs/en/settings-reference.md) and the Agent SDK's file checkpointing
page (https://code.claude.com/docs/en/agent-sdk/file-checkpointing.md). Where those pages say
nothing, this design says so.

## The choices

- **Size:** all six of Claude Code's choices (option chosen: "All six, like Claude Code").
- **What Restore code can put back:** the file tools' changes only (option chosen: "File tools
  only, like Claude Code").
- **Copy mode:** Restore code puts back the copy only (option chosen: "Restore the copy only").
- **A file changed since the lead last wrote it:** list such files and ask first (option chosen:
  "List them and ask first"). Claude Code overwrites without asking.
- **Saving a conversation rewind:** the same session, with a `rewound` line (option chosen: "Same
  session, a 'rewound' line").
- **Before a shortening:** rewinding there is allowed, the conversation rebuilt from the saved
  file (option chosen: "Yes, rebuilt from the file"). Claude Code's docs do not say what it does.

An outside review of this design (2026-11-29) made seven findings; the user chose the fix offered
for each, and the sections below include them:

1. A checkpoint records where it was taken, and code is restored only there (option chosen:
   "Fix").
2. The promise is what is kept: each file as it was just before the lead first changed it from
   that prompt on (option chosen: "Reword the promise").
3. Every copy keeps the exact bytes, and a file whose safety copy fails is skipped (option chosen:
   "Fix").
4. Each file is checked again just before it is written (option chosen: "Fix").
5. The list shows the conversation as it now stands (option chosen: "The current conversation").
6. A partial summary is checked for size with what it keeps (option chosen: "Fix").
7. Branches leave the file copies out (option chosen: "Fix").

A second outside review (2026-11-29, at 772ab79) made five more points; again the user chose the
answer offered first for each:

8. An interrupted Restore code and conversation: a start line, the files, an end line (option
   chosen: "Start line, files, end line").
9. The safety copy, the last check and the write follow one order, and the write swaps a new file
   into place (option chosen: "Yes, this order").
10. A Summarize choice inside an earlier summary works from the saved messages (option chosen:
    "Work from the saved messages").
11. Long-term memory: turns rewound away and not yet saved are never saved; saved ones stay
    (option chosen: "Skip unsaved, keep saved").
12. Big files: no byte limit; copies stream and fail cleanly (option chosen: "No byte limit;
    stream, fail cleanly"). No measured figure for a limit exists, so none is set.

## What the user sees

**Opening it.** Esc Esc on an empty prompt, or `/rewind`, with `/undo` and `/checkpoint` as other
names (Claude Code's names, checkpointing and commands pages). Esc Esc with text in the prompt
still clears it into the history, as now. Like `/clear` and `/resume`, rewinding is refused while a
turn, a subagent or a background command is running.

**The list.** The prompts of the conversation as it now stands, newest at the bottom, in the same
kind of list `/resume` uses (Up, Down, Enter, Esc) (review finding 5). Prompts folded into a
summary, by `/compact`, an automatic shortening or either Summarize choice, are listed, and
rewinding to one rebuilds the conversation from the saved messages. Prompts an earlier rewind took
away are never listed again; `/branch` before rewinding keeps them. Under each, a short count of
the files the lead changed from that prompt on, such as `2 files changed`.

**The choices,** after a prompt is picked, in Claude Code's words:

1. **Restore code and conversation:** both go back to just before that prompt.
2. **Restore conversation:** the conversation goes back; the files stay as they are now.
3. **Restore code:** the files go back; the conversation stays.
4. **Summarize from here:** that prompt and everything after it become one summary; the earlier
   part stays as it was.
5. **Summarize up to here:** everything before that prompt becomes one summary; that prompt and
   what follows stay.
6. **Never mind.**

The two code choices appear only when the lead changed files from that prompt on (as Claude
Code's).

**Afterwards.** After 1, 2 or 4 the picked prompt goes back into the prompt box, pictures
included, to edit and send again; after 5 the prompt box stays empty (both as Claude Code's
checkpointing page says). One grey line says what was done, such as `Rewound the conversation and
3 files to before prompt 7.`

## How files are kept and put back

**What is kept.** Just before `write_file` or `edit_file` first changes a file in a turn,
Tachikoma keeps the file's contents, or notes that it did not exist. After each of the lead's
writes it notes the file's new fingerprint. Only files the lead edits are copied, so a turn with no
edits copies nothing. Subagents only read (`SUBAGENT_TOOLS`), so they change no file.

Every copy, here and the safety copy below, keeps the file's exact bytes, not its text, so a file
that is not text comes back whole (review finding 3). The file tools' reads and writes are text
only (`readText`, `writeText`, local and in the box's helper), so a byte read and a byte write are
added beside them.

Each checkpoint also records where it was taken: the real folder, the box's live mode, or which
copy (review finding 1). A copy is made afresh at each copy-mode launch, and a session can be
resumed under another setup, so the place a checkpoint came from may be gone.

**Where.** In the session's own folder in Tachikoma's data folder, beside its pictures. It is
there after `-c` and `-r`, and the existing sweep deletes it with the session after
`cleanupPeriodDays`. A session keeps the copies for its 100 most recent prompts, Claude Code's
figure ("the 100 most recent checkpoints in a session", checkpointing page). Older prompts can
still be rewound in the conversation, but not in code.

**Big files** (review point 12). There is no byte limit, as no measured figure for one exists.
Copies go file to file, with the fingerprint worked out while reading, so no file is ever held
whole in memory. A copy that fails, a full disk among the causes, marks that file as one that
cannot be put back, and the edit goes ahead; a safety copy that fails skips the file, as below.
Known limit, said in the README: copies of big files can take a lot of disk until the session is
cleaned up.

**Putting back, to before prompt N.** Each file the lead changed from prompt N on gets back what it
held just before the lead first changed it from prompt N on (review finding 2). That is what is
kept, and Claude Code keeps the same. A change a shell command made to the file earlier in that
turn, before the lead's first edit, is not undone. If that first copy could not be kept, the file
is named as one that cannot be put back: a later turn's copy is never used in its place. A file the
lead made is deleted. A folder the lead made stays (as the SDK's file checkpointing page says Claude
Code's do).

**Only where it was taken.** Restore code is offered only when the session runs in the place the
checkpoints were taken (review finding 1). Anywhere else the code choices are left out and one
line says why; Restore conversation and both Summarize choices stay.

**The check first.** If any of those files no longer has the fingerprint the lead left, Tachikoma
lists them and asks `Restore anyway?` (yes / no). That catches changes by the user, an editor,
another program, or the lead's own shell commands.

**Again just before each write** (review finding 4). An editor or an async hook can change a file
while the question is open, so just before each file is written or deleted, Tachikoma checks again
that it still has the fingerprint seen at the question and that its path still leads where it did,
with no link, junction or other folder swapped in on the way. A file that fails is skipped and
named. So is anything that is a link, a junction, not a plain file, or a file with more than one
name (a hard link, which the file tools already flag as `linked`). Nothing is ever written
through a link.

**A safety copy.** Before a file is replaced or deleted, its contents as they are now, and its path,
are kept in the session's folder, and the closing line names it, so a restore picked by mistake can
be undone by hand. If its safety copy cannot be saved, that file is not touched: it is skipped and
named with the reason (review finding 3). Safety copies are kept with the session, and the sweep
deletes them with it.

**The order, for each file** (review point 9), so the safety copy, the last check and the write
are about the same version of the file:

1. Its bytes are read once, into the safety copy, the fingerprint worked out on the way.
2. That fingerprint must be the one approved at the question; if not, the safety copy is removed
   and the file skipped and named.
3. The path is checked again, as above, and the file's fingerprint once more.
4. The old contents are written to a new file beside it, and that file is swapped into place in
   one step (a rename), so a failed write never leaves a file cut short. A file to delete is
   deleted at this step instead.

The short gap between step 3 and the swap is a known limit. A new file a crash leaves beside the
original has a name that says what it is, so it can be removed by hand.

**Which folder.** Without a sandbox, and in the box's live mode, the real folder. In copy mode only
the copy: one line says that changes already applied through the review stay in the folder, and
that the review kept backups in `.tachikoma\backups`.

**Not tracked** (known limits, as in Claude Code): files that only a shell command, an MCP tool or a
hook changed.

## The conversation side

**Restore conversation, to before prompt N.** One `rewound` line is added to the saved file.
Reading the file back (a resume, `-c`) cuts the conversation there; the lines after it go on from
that point. Nothing is deleted from the file, which stays append-only. Prompt numbers never
repeat: the next prompt gets a new number, so each prompt's file copies are its own.

**Before a shortening.** For a prompt N from before a `/compact` or an automatic shortening, the
conversation is rebuilt from the saved messages up to N, with the system prompt it had then. The
summary is dropped.

**Restore code and conversation together** (review point 8). The files and the conversation are
written separately, so the order is fixed:

1. A `restoring` line, naming the prompt and the files, is saved before any file is touched. If it
   cannot be saved (the session's saving has stopped), nothing is done and one line says so.
2. The files, as above.
3. The `rewound` line, naming any file skipped.

Success is said only once step 3 is saved. If step 3 fails, the line says the files were put back
but the conversation could not be rewound, and the conversation stays as it was. A resume that
finds a `restoring` line with no `rewound` line after it, as a crash between files leaves, does not
rewind the conversation, and one line names the files that may be partly put back and the folder of
their safety copies.

**Long-term memory** (review point 11). With MemPalace, the saver looks for turns not yet saved in
the saved file (src/core/transcript.ts, `unsavedOf`). Turns a rewind took away that were not yet
saved are never saved. Turns already saved stay in long-term memory and can still be recalled; the
README says so, and removing them is left to MemPalace's own tools.

**Files follow time, not the conversation.** Restore code to a prompt undoes every change the
lead's file tools made from that prompt on, as above. A Restore conversation alone, then a Restore
code to an earlier prompt, still undoes the changes of the turns rewound away.

**The two Summarize choices** use `/compact`'s shortening on part of the conversation: one request
to the lead, costing as a `/compact` does. Before the summary is saved, the messages kept and the
summary are checked together against the model's window, as `/compact`'s check measures the
summary alone (`fit`, src/core/shorten.ts); if they do not fit, it says so and changes nothing
(review finding 6). One new line holds the summary and the part it replaced.

A Summarize choice on a prompt inside an earlier summary (review point 10) works from the saved
messages, not from earlier summaries. With prompts 1 to 20 in one summary and prompt 10 picked,
Summarize from here keeps 1 to 9 as saved and summarizes 10 onwards afresh; Summarize up to here
summarizes 1 to 9 afresh and keeps 10 onwards as saved. The earlier summary is dropped either way.
The size check above then applies; if the result does not fit, nothing changes and the line
suggests `/compact`.
As at `/compact`, the memory save before shortening runs (with MemPalace), and `PreCompact` and
`PostCompact` fire with trigger `manual`. That hook choice is this design's: Claude Code's docs do
not say.

**Other commands.** `/branch` and `--fork-session` after a rewind copy the conversation as it
stands. As in Claude Code, a branch does not carry the file copies, so it cannot restore code from
before the branch (the SDK's TypeScript reference, forkSession). Both copy the session's whole
folder today (`copySession`, src/core/sessions.ts), so both leave the file copies and safety
copies out and still copy the pictures (review finding 7). There are no new hook events;
Claude Code has none for rewinding. A `-p` run has no rewinding, as the list needs the window.

## When things go wrong, a setting, tests

**A file copy that cannot be kept** (a full disk, an unreadable file): the edit still goes ahead,
and one line says rewinding cannot put that file back to before that prompt.

**A restore that partly fails** (a locked or unwritable file): the other files are still put back,
then each one that could not be is listed with the reason; its safety copy is there. The
conversation side is rewound only for a choice that includes it, whatever happened to the files.

**The box's live mode with the box stopped:** Restore code says so and changes nothing; it can be
done once the box is back, or Restore conversation alone.

**A setting:** `"fileCheckpointingEnabled": false` in the settings file turns the file copies off,
Claude Code's name for it (settings reference); the code choices then never appear. On by default.

**Tests,** with no real model calls (the stand-in providers):

- reading saved files with `rewound` and summary lines, before a shortening too, and which prompts
  the list shows after a rewind and after each kind of summary;
- the file copies: once per file per turn, exact bytes of a file that is not text, made files
  deleted, a missing first copy never filled from a later turn, links, junctions and hard links
  skipped, the fingerprint check and its question, the check again just before each write, the
  safety copy and the file skipped when it fails, copy mode touching only the copy, and no code
  choices after a resume in another place;
- a partial summary that does not fit with what it keeps, and both Summarize choices split through
  an existing summary;
- Restore code and conversation: a failed save of the `restoring` line (nothing done), a failed
  save of the `rewound` line, and a crash between files, with the line a resume then shows;
- the order for each file: a file changed between the safety copy and the last check is skipped,
  and a failed write leaves the original whole;
- a file copy that fails part way (as on a full disk) marks the file as one that cannot be put back;
- the memory saver skipping turns rewound away;
- `/branch` and `--fork-session`: picture prompts still load, file copies and safety copies absent;
- the window: Esc Esc on an empty prompt, `/rewind` and its other names, the list and its counts,
  each of the six choices, the prompt back in the box, the refusal while something runs.

Test folders use the self-cleaning helpers (`tempDir`, `fileTempDir`). The whole suite runs on
GitHub's CI, not the user's PC. At the end, a short checklist for the user's own terminal.

**Docs:** a README section on rewinding, its known limits, and the release list brought up to
date.

## Not in this release

- Tracking files that a shell command, an MCP tool or a hook changed.
- Rewinding in a `-p` run, and Claude Code's hidden `--rewind-files` flag.
- Undoing, in the real folder, changes copy mode's review applied.
- Removing folders the lead made.
- Restoring code anywhere but the place its checkpoints were taken.
- Undoing a shell command's change made in a turn before the lead's first edit of that file.
- A byte limit for file copies (no measured figure); removing saved turns from long-term memory.

## As built

Where the build differs from this design, or settles what it left open. The build plan's questions
are cited by number (Q1 to Q22) with the user's answer: all were answered on 2026-11-29, at the
plan's approval and after its two outside reviews. "The user's choice" marks an answer given at a
step's review during the build: on 2026-11-29 for steps 1 to 6, on 2026-11-30 for steps 7 to 15,
and on 2026-12-01 for steps 16 to 19. No figure here was measured for Tachikoma: the 100 prompts
are Claude Code's, as "Where" says, and the 800 ms within which Esc Esc counts is the window's
existing double-press time, Claude Code's for Ctrl+D. Steps 1 to 19 are 0fd22c4 to 8411798 on
`release-9`, with their review fixes; step 20 ran the closing checks and changed nothing.

**What was built**
- Esc Esc on an empty prompt, `/rewind`, `/undo` and `/checkpoint` open a list of the prompts of
  the conversation as it now stands (`src/tui/PromptList.tsx`, `src/tui/app/rewind.ts`), with the
  six choices. File copies are taken inside `write_file` and `edit_file`, kept by a store in the
  session's folder (`src/core/checkpoints.ts`) and put back by `src/core/restore.ts`, through the
  session's workspace, on the host (`src/exec/local.ts`) and in the box (`src/sandbox/helper.ts`,
  `src/sandbox/boxWorkspace.ts`). A conversation rewind and a Summarize choice are each one line
  in the saved file, read back by `src/core/transcript.ts`. Every line a user reads is in
  `src/core/rewindWords.ts`.
- README: "Rewinding", after "Saved sessions"; "Rewinding's limits"; the `fileCheckpointingEnabled`
  row of the settings table; the status lines at the top; a "What it does" bullet; and the
  roadmap's item 9 marked "(this release)", 8e's now "(done)".

**The plan's questions**
- **Q1 (a):** the exact bytes travel through the Docker runner, so no file is held whole in memory
  in any mode; a failure of the stream is kept apart from a failure of Docker, so it never switches
  the box off.
- **Q2 (a):** the first copy is taken inside `write_file` and `edit_file`, through an optional hook
  on the tool context that the lead's session supplies.
- **Q3 (a):** `fileCheckpointingEnabled` is read at the launch only, and a live edit says it takes
  effect at the next launch. An edit from no entry to `true`, or back, says nothing, as both mean on
  (the user's choice at step 2's review).
- **Q4 (a)** and **Q20 (a):** under "Where the build differs" below.
- **Q5 (a):** after a rewind, auto mode's judge sees only the conversation as it now stands.
- **Q6 (b):** the conversation is drawn again as it now stands; Ctrl+O keeps the summary after both
  Summarize choices; one completion line, and no shortening notice.
- **Q7 (a):** `-p` runs take no file copies.
- **Q8 (a):** the Summarize choices do only the memory save, PreCompact and PostCompact (trigger
  `manual`): no fresh system prompt, no SessionStart, no InstructionsLoaded and no files section.
- **Q9 and Q10:** the plan's words were approved as written (Q9); this section and the README's
  were shown to the user in full before their commit (Q10).
- **Q11 (a):** a restored file gets the permission bits of the file it replaces, as they are then;
  one put back where none is gets the bits recorded with its copy. Bits are set outright, as the
  system's mask can take bits away from a new file.
- **Q12 (a):** when the list of copies cannot be written, a `copies-incomplete` line goes into the
  conversation file, and Restore code is not offered for prompts typed before it.
- **Q13 (a):** Restore code to prompt N is offered only when every prompt from N on was typed in
  the place the window works in now.
- **Q14 (a):** when a saved rewind cannot be read back, the session takes no more prompts and says
  so. `/compact`, and a `/lead` switch that needs a shortening, are refused with the same line, the
  lead staying (the user's choice at step 5's review); a switch that fits still goes through. The
  block holds for that conversation only: loading another, as `/clear` and `/resume` do, ends it
  (Codex round 1, point 2, the user's choice).
- **Q15 (a):** a turn whose save to long-term memory has begun is finished; one waiting, or waiting
  for the save lock, is dropped.
- **Q16 (a):** replies kept that no longer follow what they were written after are sent without
  their provider's own content (Anthropic's thinking, ChatGPT's saved items), for every provider.
- **Q17 (a):** an interrupted restore is said once, at the next opening, then marked said by a
  `restore-reported` line; a branch or fork copy says it once too, naming the original session's
  folder.
- **Q18 (a):** classic screen prints a divider, the conversation as it now stands, then the
  completion line, below what is already there.
- **Q19 (a):** in the box, a raw-byte job runs a small program whose instructions are its
  arguments; its input and output carry only the file's bytes, and its result comes back as one
  line on its error output. The arguments show in the box's process list while it runs.
- **Q21 (a):** a marker line with no line break counts as not saved (below).
- **Q22 (a):** a turn whose save fails partway after a rewind follows today's rules for a failed
  save, in this launch only, so part of it may stay in memory.

**What the saved session gains**
- On a prompt's line, `n`, its number, written before its message, memory on or off; and `copies`,
  the place its file copies were taken in: `off`, `live` or `copy <launch id>`. A number shown only
  by a line a crash cut short is never handed out again, and a bad `n` or `copies` is left out with
  the message kept (the user's choices at step 3's review).
- New line kinds: `rewound`, a conversation rewind, with the window's system prompt and setup
  inside it when the setup differs, and, for the combined choice, the restore's id and the files
  not put back; `summarized`, a Summarize choice's summary and its side; `restoring`, the combined
  choice's start line; `restore-reported`, an interrupted restore said; `copies-incomplete`, file
  copies missing up to there, with `branch`, `reason` and `cause`; and `cut-short`, which mending a
  session after a crash writes after the line break it adds. An older Tachikoma skips each of them
  as a damaged line.
- In the session's own folder, `<id>`: `checkpoints/`, the copies, each named by a random id, and
  their list, `list.jsonl`; `restores/<restore id>/`, the safety copies, named 1, 2 and so on, with
  `files.jsonl` naming each one's file and `in-flight.jsonl` recording each swap under way; and
  the marker file `copies-incomplete` (the user's name, step 8), holding a prompt number, then a
  reason and a cause.

**Where the build differs from the design**
- **Rewinding during a turn waits; it is not refused** (Q4 (a), the user's choice, 2026-11-29).
  "What the user sees" says that, like `/clear` and `/resume`, rewinding is refused while a turn, a
  subagent or a background command runs. As built, `/rewind` typed during a turn waits in the
  queue and opens the list when the turn ends, as `/clear` and `/resume` in fact do. Esc during a
  turn still stops the turn, and that Esc does not count as the first of Esc Esc (the user's choice
  at step 17). Only a subagent or a background command, running or waiting, refuses it, with the
  existing "waits until" line.
- **In one last-resort case an edit is refused** (Q20 (a), 2026-11-29), where "When things go
  wrong" says "the edit still goes ahead". A file whose copy is missing is recorded in the list of
  copies; failing that, by a `copies-incomplete` line in the conversation file; failing that, in
  the marker file in the session's folder, written afresh each time. Only when none of the three
  can be written is that one `write_file` or `edit_file` refused, with the approved line saying
  how to switch file copies off. Once saving has stopped the marker file is the only place left,
  so the edit is then refused when it cannot be written (the user's choice at step 12).
- **A Summarize choice is not always one request** (assumption 15). "The conversation side" says
  one request to the lead; as built it is `/compact`'s summary, which splits a part too long for
  one request and adds a joining request, so the README says "as at `/compact`".
- **A rewind is one line** (assumption 18): when the setup read back for the rewound conversation
  differs from the window's, the window's system prompt and setup go inside the `rewound` line, as
  a `shortened` line carries its own, so there is no second line that could fail.
- **A marker line with no line break counts as not saved** (Q21 (a)). A `rewound`, `summarized`,
  `restoring`, `restore-reported` or `copies-incomplete` line written whole but without its line
  break is followed, when the session is next opened, by a `cut-short` line, and every reader then
  ignores it, so the window (told the write failed), a resume and a branch agree that it did not
  happen. Message lines are read as before.
- **Every rebuild from saved messages sends its replies without the provider's own content**
  (assumption 17): a rewind to before a shortening, and either Summarize choice split through an
  earlier summary, as well as the replies kept after Summarize up to here (Q16 (a)). A plain cut
  that keeps the start of the conversation as it was keeps that content.
- **"Only where it was taken" is per prompt** (Q13 (a)): Restore code to prompt N needs every
  prompt from N on typed where the window works now, not the whole session. The line names the
  places in the user's words (step 19): `your folder with no sandbox`, `live link (--sandbox
  live)`, `an earlier launch's copy (--sandbox copy)` or `earlier launches' copies (--sandbox
  copy)`, and this window's `this launch's copy (--sandbox copy)`; several are joined "a, b and c".
- **The 100 most recent prompts** are counted by number against the newest prompt, whether or not
  a prompt changed a file (assumption 10); the copies of older prompts are deleted when the next
  copy is taken.
- **More reasons code is not offered,** each in the user's words, in the "not offered" line's
  place above the choices: the list of copies could not be written, with or without a reason
  (steps 1 and 11); the conversation could not be saved, with or without a reason (step 12); the
  record of the copies is damaged, for a marker file that is not whole (step 12); and a branch,
  whose copies are not copied (step 8). A fingerprint row that cannot be written also writes the
  marker, refusing code to that prompt and every one before it, which is stricter than counting
  the file as changed (the user's choice at step 12). A prompt the store refuses shows its line
  whether or not it changed a file; one allowed that changed none gets neither code choice nor a
  line (the user's choice at step 19).
- **Restore code can be stopped** with Esc or Ctrl-C (the user's choice at step 13): between files,
  and after a file's safety copy before its swap, each file is put back whole or left whole, and
  the rest are named, `Restore code was stopped before these files were put back: <names>.` A
  stopped combined choice still rewinds the conversation (the user's choice at step 13). Esc while
  Restore code waits for an earlier clean-up, and Ctrl-C at its question, say `Restore code was
  stopped; nothing was changed.` (the user's words, step 19); Esc at the question is a no and says
  nothing. Esc while Restore code is still looking at the files is acted on only after the look:
  the question still comes, and after a yes every file is named as stopped, none touched (a known
  limit, the user's choice at the final review; in the README's limits too).
- **Leftovers are cleared by Tachikoma, not only by hand** (step 10's proposal (a), the user's
  choice): each swap first records what it may leave, in the restore's own folder, and the next
  Restore code in the same place, after its yes, removes exactly what open records hold; a no or a
  refusal changes nothing (the user's choice at step 13). So does opening a session with an
  interrupted restore: at the launch, in `-p` and with file copies off too, and at the window's
  `/resume` and `/branch` (the user's choices at steps 15 and 18). Restore code waits for every
  such clean-up, and Esc stops them all. A `--fork-session` copy also tidies its original, only
  when it can take the original's lock, and `/branch` tidies its original (the user's choices at
  step 18).
- **A file whose sandbox answer was lost** in its last step is said as `<file> may or may not have
  been put back: <the system's error>.` (the user's words, step 13), listed in the `rewound`
  line's files not put back (the user's choice at step 15), and the store is told nothing of it,
  so the next Restore code asks about it.
- **Another file at the path,** found as the safety copy is made, or found by the swap where the
  question saw no file (the user's choice at the final review), is `it was replaced by another
  file while the question was open`; the same file with new contents, found by the swap, is `it
  changed while it was being restored` (the user's choice at step 13). A copy whose bytes do not
  match its fingerprint is `the copy did not arrive whole` (the user's words, steps 10 and 13).
- **With no restore folder,** every file that needs a safety copy is skipped with the safety-copy
  reason, one to be made again included (the user's choice at step 13), and no `restoring` line is
  written.
- **The box stopped:** the design's line is said only in live mode, also when the box stops while
  the question is open, and no folder is made (the user's choices at step 14). In copy mode each
  file gets its own "not put back" line, as the line's "Start Tachikoma again" would not help
  there, and an empty restore folder is still made; a box that stops part way, in either mode,
  gives each file left its own line with the sandbox's error. The window says the copy-mode line
  before Restore code starts.
- **A copy refused at the edit** (a link, not a plain file, or a path that now leads elsewhere)
  gives the approved skip reasons in `its copy could not be kept (<reason>)`; any other failure
  gives the system's own words (the user's choice at step 12).
- **A host file failing part way through a box transfer** also stops the program in the box; if
  that stop cannot reach the box, the job's error ends `The stop could not reach the box (<Docker's
  words>)`, and the box stays on (the user's choices at step 10).
- **File names** (the user's choices at step 11): a file is keyed by its real place, so `A.txt`
  and `a.txt` under one prompt keep one first copy; a name the folder does not list exactly is
  matched to the one listed entry that is the same file, and named as listed; short (8.3) names on
  the way are accepted. A letter-case variant of a link that leads nowhere now counts as a link and
  is refused (it was "missing").
- **OneDrive files kept in the cloud** are refused as `it is a link` this release (the user's
  choice at steps 9 and 13); a narrower rule waits for the user's checklist test with a throwaway
  OneDrive file.
- **The Summarize choices** (the user's choices at step 7): a PreCompact hook's text joins the
  summary's instructions, as at `/compact`; the nothing-before line names the chosen prompt,
  `There is nothing before prompt <n> to summarize.`, as after a rewind to before prompt 1 the
  first prompt listed is not prompt 1. Their other failures show `/compact`'s red line, an
  unreadable file's with its short reason only, and are logged and counted as `/compact`'s are (the
  user's choice at step 18). A size that cannot be told counts as fitting (assumption 14), and the
  summary is asked for before the size check, so one that does not fit is still paid for. The
  long-term memory note is not made due again after them, as Q8 (a) lists what goes with them.
- **The list** (the user's choices at steps 16 and 17): the choices' hint row is `↑↓ move · Enter
  run · Esc back`, the row one MCP server's view has; `/rewind` sits after `/autocompact` in the
  `/` menu and the "Unknown command" line, `/undo` and `/checkpoint` in neither; the counts come
  from one read-only session method; a queued `/rewind` waits for a printed-out detail view to
  come back, as `/resume` does. The "waits until" and saving lines name the command as typed, Esc
  Esc's being `/rewind`, and a conversation file that cannot be read gives the reader's sentence in
  red and no list (both kept by the user at step 17's review). The frame grows to fit a picked
  prompt's "not offered" line and stays grown until the list closes (step 19). Files are named as
  the conversation names them, relative to the project, also when the project was reached by
  another spelling (step 19).
- **The redraw** (step 18): in full screen it replaces everything shown, the start-up box
  included. A notice of an interrupted restore at the window's `/resume` or `/branch` is marked
  said once the switch's lines are out; if that mark cannot be written, the saving line comes at
  the session's next write. A switch to a session with no notice keeps the clean-up already
  handed over.
- **The combined choice's lines** (step 15): the `restoring` line lists only the files to be put
  back, not those set aside at the look or with no first copy; one with no files gives no notice
  later; and a restore counts as ended only by a `rewound` line that takes effect, so one cut short,
  or naming a prompt no longer listed, leaves the restore interrupted.
- **The question** answers only to y, n and Esc; other keys are dropped, so a prompt cannot be
  typed while it is up (the user's choice at step 19's review). A prompt typed while Restore code
  works waits in the queue.
- **Lines and colours** (the user's choices at step 19): the copy-mode, count and safety-folder
  lines are grey, every problem red; no count line when no file was put back; the combined choice
  with none put back says `Rewound the conversation to before prompt <n>.`; the safety folder is
  named only when a file was put back or may have been.
- **The interrupted-restore notice** is grey, with the other resume lines, in the window and in
  `-p`. It names its files by their full paths, as the `restoring` line holds them, not from the
  project's folder as the window's other lines do (a known limit, the user's choice at the final
  review; in the README's limits too).
- **No date goes inside a `rewound` line,** only the system prompt and setup, so the next message
  after such a rewind carries the usual date note.
- **Files beyond the plan's lists:** `src/core/transcript.ts` at steps 5 to 7 (`inForce`,
  `splitAt`); `src/core/session.ts` at steps 17 and 19 (the list's method, and its place);
  `src/tui/app/state.ts` at step 19; `src/exec/workspace.ts`, `src/sandbox/boxWorkspace.ts` and
  `src/core/restore.ts` at step 14 (the box's stopped flag); and `tests/standin/docker.mjs` at step
  12, which re-exports `HostFileError` for step 10's code.

**Known limits** a user would notice are in the README's "Rewinding's limits". These matter only
to whoever works on the code, so they are here alone (the user's choice at step 21):
- In the sandbox the gap before the swap is one Docker call longer, and a folder on the way
  swapped for a link in that moment can have the new file made where the link leads; the swap is
  then refused and that file removed.
- One folder entry that cannot be read gives every other spelling of a name in that folder the
  answer "not a plain file"; so does an entry removed while the folder is read, so that file's copy
  counts as failed. The letter-case cases are tested only where folders ignore letter case.
- A copy checks the file's identity when it looks, not again as it opens it, so another plain file
  swapped in between can be what is copied; a restore still checks the file it replaces.
- A special file, such as a pipe, swapped in at the path between the check and the copy makes the
  copy wait, on the host and in the box.
- Esc during a leftover clean-up in the box stops the Docker program on the host, not the one in
  the box, so the clean-up may still finish there; its record stays open, and the next clean-up
  repeats it harmlessly. One stopped part way may leave empty folders, which the next run removes.
- `/branch` tidies its original after the window has let it go, so a window that opens the
  original at that moment may tidy it too, which removes nothing more. Esc in one Restore code's
  wait stops a clean-up that a second wait on the same folder shares, and that second one then
  goes ahead early. Every clean-up stays on the session's list for the session's life.
- A stray `/tmp/tachikoma-<id>.stop` file can be left in the box when a run is ended just as a
  transfer starts; it is harmless.
- The box's process list shows the file's path and the new file's name while a copy runs there.
- Each clean-up, of a leftover file or of the folders a skipped put-back made, has a small gap
  between checking that it is the one made and removing it.
- A `restoring` line whose write landed whole but was reported as failed would give a false notice
  (no such failure is known).
- A swap whose finish failed with the helper's own error keeps an open record, which the next
  clean-up finds empty.
- The box's jobs read the new file once more to fingerprint it, where the host does it while
  writing.

**`tachi --help`** names `/rewind` after `/autocompact` and before `/tasks`, as the `/` menu does
(the user's choice at step 21, Q2 (c); `src/cli.tsx`, tested in `tests/cli.test.ts`), and the
README's "In a session" paragraph and its hooks table's PreCompact row now name the rewind list.

**Tests**
- **Step 20's outcome,** on 8411798: each of the 24 test files the plan names was run alone, with
  its own Temp folder, and 23 passed. `tests/tui/app.test.tsx` passed 1,090 and failed 35, the same
  35 as at step 19, none of them release 9's: 33 text checks that break where this PC's long Temp
  path wraps across screen rows, and the two auto-mode pause tests known from before. No file timed
  out, and both typechecks passed. This is not "all pass"; CI runs the whole suite at the pull
  request.
- **No test:** the window's red line `The files were put back, but the conversation could not be
  rewound; it is as it was.` (the session's answer behind it is tested); a window test of the
  combined choice whose saved rewind cannot be read back (the session's tests cover it); naming
  files by the project's real path when it was reached by a short name; an MCP server's part left
  out of the prompt put back, proven only through the rule a hook's part is tested by; and a
  symbolic link at a file's own place, on any system.
- **Never run, here or on CI:** the tests of permission bits, a bit the system's mask would take
  away among them, and of a link before `..` in a path, skipped on Windows by design.
- **Not run by the build:** Linux and macOS; a real Docker box; and the user's terminal checklist
  of twelve items, with the reviews' additions: Esc during a large copy or put-back in a real box
  leaves no program or file behind; paths with spaces, quotes and letters beyond ASCII go through a
  real box byte for byte; and one throwaway OneDrive file.
