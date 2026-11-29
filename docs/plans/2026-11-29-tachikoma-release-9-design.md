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

(Filled in when the release is built.)
