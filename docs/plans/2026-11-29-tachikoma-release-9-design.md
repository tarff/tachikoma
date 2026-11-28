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

## What the user sees

**Opening it.** Esc Esc on an empty prompt, or `/rewind`, with `/undo` and `/checkpoint` as other
names (Claude Code's names, checkpointing and commands pages). Esc Esc with text in the prompt
still clears it into the history, as now. Like `/clear` and `/resume`, rewinding is refused while a
turn, a subagent or a background command is running.

**The list.** Every prompt sent in this session, newest at the bottom, in the same kind of list
`/resume` uses (Up, Down, Enter, Esc). Prompts from before a shortening are listed too. Under each,
a short count of the files the lead changed from that prompt on, such as `2 files changed`.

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

**Where.** In the session's own folder in Tachikoma's data folder, beside its pictures. It is
there after `-c` and `-r`, and the existing sweep deletes it with the session after
`cleanupPeriodDays`. A session keeps the copies for its 100 most recent prompts, Claude Code's
figure ("the 100 most recent checkpoints in a session", checkpointing page). Older prompts can
still be rewound in the conversation, but not in code.

**Putting back, to before prompt N.** Each file the lead changed from prompt N on gets back what it
held just before prompt N. A file the lead made is deleted. A folder the lead made stays (as the
SDK's file checkpointing page says Claude Code's do). A file or folder that is a link is never
written through: it is skipped and named in a line after.

**The check first.** If any of those files no longer has the fingerprint the lead left, Tachikoma
lists them and asks `Restore anyway?` (yes / no). That catches changes by the user, an editor,
another program, or the lead's own shell commands.

**A safety copy.** Before overwriting, the files' contents as they are now are kept in the
session's folder, and the closing line names it, so a restore picked by mistake can be undone by
hand.

**Which folder.** Without a sandbox, and in the box's live mode, the real folder, written the way
the file tools write it. In copy mode only the copy: one line says that changes already applied
through the review stay in the folder, and that the review kept backups in `.tachikoma\backups`.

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

**Files follow time, not the conversation.** Restore code to a prompt means the files as they
were when that prompt was sent. A Restore conversation alone, then a Restore code to an earlier
prompt, still undoes the changes of the turns rewound away.

**The two Summarize choices** use `/compact`'s shortening on part of the conversation: one request
to the lead, costing as a `/compact` does. One new line holds the summary and the part it replaced.
As at `/compact`, the memory save before shortening runs (with MemPalace), and `PreCompact` and
`PostCompact` fire with trigger `manual`. That hook choice is this design's: Claude Code's docs do
not say.

**Other commands.** `/branch` and `--fork-session` after a rewind copy the conversation as it
stands. As in Claude Code, a branch does not carry the file copies, so it cannot restore code from
before the branch (the SDK's TypeScript reference, forkSession). There are no new hook events;
Claude Code has none for rewinding. A `-p` run has no rewinding, as the list needs the window.

## When things go wrong, a setting, tests

**A file copy that cannot be kept** (a full disk, an unreadable file): the edit still goes ahead,
and one line says rewinding cannot put that file back.

**A restore that partly fails** (a locked or unwritable file): the other files are still put back,
then each one that could not be is listed with the reason; its safety copy is there. The
conversation side is rewound only for a choice that includes it, whatever happened to the files.

**The box's live mode with the box stopped:** Restore code says so and changes nothing; it can be
done once the box is back, or Restore conversation alone.

**A setting:** `"fileCheckpointingEnabled": false` in the settings file turns the file copies off,
Claude Code's name for it (settings reference); the code choices then never appear. On by default.

**Tests,** with no real model calls (the stand-in providers):

- reading saved files with `rewound` and summary lines, before a shortening too;
- the file copies: once per file per turn, made files deleted, links skipped, the fingerprint check
  and its question, the safety copy, copy mode touching only the copy;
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

## As built

(Filled in when the release is built.)
