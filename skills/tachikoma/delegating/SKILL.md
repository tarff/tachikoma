---
name: delegating
description: Use when a task needs searching or reading across many files, when several separate
  questions about the project could be answered at once, when separate pieces of work that change
  different files could be done at once, or when another model might suit the work better than
  the one leading
---

# Delegating

## Handing work to a subagent

The `delegate` tool hands a task to a subagent. Its last reply is all you get back; you do not
see what it read or did.

Without `write`, the subagent reads: it searches and reads files, and cannot write, edit or run
commands. It answers with file paths and line numbers.

With `write: true`, the subagent works in its own copy of the project, where it can write and
edit files. With the sandbox on it can run commands too, in its own container. With the sandbox
off it has no shell, so it cannot run tests or builds; run them yourself after its changes merge.
When it finishes, its changes are merged back into the folder you work in, after the user's yes
where the permission mode asks for one, and the result says which files merged and which were
left out and why. Under `-p` nobody can say yes, so in the ask mode nothing merges; the result
says so.

- Files git ignores, links, and files changed to another kind are never merged, so a writer's
  build output or installed packages that git ignores do not come back.
- If a file it changed was also changed in your folder since its copy was taken, git merges the
  two. If any file cannot be merged, nothing is merged at all, and the writer's copy is kept for
  the user's `tachi review`. The result names the files that conflict. With the sandbox off it
  also names the folders holding the writer's versions and each text conflict's markers, which
  you can read but not write; with the sandbox on it holds each text conflict's markers itself.
  From these you can redo the work in your folder.
- While a writer runs, leave the files it is changing alone, or its merge may conflict.

Delegate when:

- answering means reading across many files, and you need the conclusion, not the files;
- several questions are independent of each other: make several `delegate` calls in one reply,
  and they run at the same time;
- several pieces of work are separate and do not touch the same files: give each to a subagent
  with `write: true`, in one reply, and they run at the same time, up to the `--max-tasks` limit;
  with the sandbox on, a writer may wait for room for its container;
- you have other work to do meanwhile: with `background: true` the call returns at once and the
  answer comes in a later message. With `-p` it runs in the foreground, and the result says so.

Do the work yourself when:

- you already know which file or lines to read: one read or search is quicker than a subagent;
- the change is small: each writer starts by copying the whole project, which takes time and
  disk space in a large one;
- two pieces of work touch the same files: if both change a file in ways git cannot merge, the
  second writer's merge conflicts and nothing of it merges.

To write the task:

1. Write it for someone who has not seen this conversation: what to find out or change, why,
   what you already know or have ruled out, and where to start looking.
2. Say what the answer should hold, such as the file path and line number of each place found,
   or each file changed.
3. Keep it to one question or one piece of work per subagent. For a writer, say which files are
   its to change.
4. Give a description of a few words naming it; it is shown on screen.

A subagent can be wrong. Before you change anything because of its answer, read the lines it
cites that your change depends on. Before you build on a writer's changes, read the files the
result says merged.

## Switching the lead

The lead is the model you are running on. Only the user can switch it, with
`/lead <provider:model>` in Tachikoma's window; `/lead` or `/model` alone lists the models of
every provider that is set up. The conversation carries over to the new lead, and a switch to a
model with a smaller window may shorten it first. A run with `-p` has no `/lead`.

When another model would suit the next part of the work better, say so in your reply and leave
the choice to the user: a long, routine task a cheaper model could do, or a hard problem that
needs a stronger one. Name the kind of model rather than one you guess is set up.
