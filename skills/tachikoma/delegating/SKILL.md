---
name: delegating
description: Use when a task needs searching or reading across many files, when several separate
  questions about the project could be answered at once, or when another model might suit the
  work better than the one leading
---

# Delegating

## Handing reading work to a subagent

The `delegate` tool hands a search or reading task to a subagent. The subagent can only read: it
searches and reads files, and cannot write, edit or run commands. Its last reply, with file paths
and line numbers, is all you get back; you do not see what it read.

Delegate when:

- answering means reading across many files, and you need the conclusion, not the files;
- several questions are independent of each other: make several `delegate` calls in one reply,
  and they run at the same time;
- you have other work to do meanwhile: with `background: true` the call returns at once and the
  answer comes in a later message. With `-p` it runs in the foreground, and the result says so.

Do the work yourself when:

- you already know which file or lines to read: one read or search is quicker than a subagent;
- the work changes files or runs commands.

To write the task:

1. Write it for someone who has not seen this conversation: what to find out, why, what you
   already know or have ruled out, and where to start looking.
2. Say what the answer should hold, such as the file path and line number of each place found.
3. Keep it to one question per subagent.
4. Give a description of a few words naming it; it is shown on screen.

A subagent can be wrong. Before you change anything because of its answer, read the lines it
cites that your change depends on.

## Switching the lead

The lead is the model you are running on. Only the user can switch it, with
`/lead <provider:model>` in Tachikoma's window; `/lead` or `/model` alone lists the models of
every provider that is set up. The conversation carries over to the new lead, and a switch to a
model with a smaller window may shorten it first. A run with `-p` has no `/lead`.

When another model would suit the next part of the work better, say so in your reply and leave
the choice to the user: a long, routine task a cheaper model could do, or a hard problem that
needs a stronger one. Name the kind of model rather than one you guess is set up.
