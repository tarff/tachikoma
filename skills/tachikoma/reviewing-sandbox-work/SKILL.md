---
name: reviewing-sandbox-work
description: Use when Tachikoma has told you the project is a git repository made for this
  sandbox copy, before you say the work is done
---

# Reviewing sandbox work

With the sandbox in copy mode, your commands and file tools work on a copy of the project, in a
Docker box where it is /work. Nothing reaches the user's folder until the user reviews the
changes file by file. In Tachikoma's window the review normally opens when the session ends;
after a run with `-p`, the copy is kept and the user reviews it later with `tachi review`. Your
reply is what the user reads before that review, so check the work in the copy and say plainly
what is in it.

If Tachikoma has not told you that the project is a git repository made for this sandbox copy,
you are not working on a copy, and this skill does not apply.

## What the review applies

- Only files. Each file you added, changed or deleted is one row, which starts as kept, apart
  from the cases below.
- Commits you make in the box stay in the copy and are never applied; the user commits on their
  own machine.
- A change to a protected path, a file other programs run or read as settings such as git's
  hooks or `.npmrc`, starts as skipped, and the user keeps it only on purpose.
- Links, and paths that changed type, such as a file that became a folder, are shown only; the
  user applies them by hand.
- Changes inside paths git ignores, by the project's ignore rules as copied, are only counted and
  never applied, so packages installed and files built in the box stay there.
- Every `.git` and `.tachikoma` folder in the copy is never applied.
- A file the user changed in their own folder since the copy was made is a conflict, which the
  user merges or skips.

## Before you say the work is done

1. See every change since the copy. In /work, `git status` lists changed and new files, and
   `git diff` shows the changes. If you made commits in the box, compare with the copy's first
   commit instead: `git diff $(git rev-list --max-parents=0 HEAD)`, with `git status` for new
   files.
2. Remove files you made only for your own checks, such as scratch scripts, or name them in your
   reply so the user can skip them.
3. Run the checks the work needs, such as the tests and the build, in the box. The box is Linux
   and runs bash, so a check that needs Windows, or a program the box does not have, cannot run
   there; and when the box's network is off, nothing in it can reach the internet.
4. In your reply, tell the user:
   - which files you changed, and why;
   - what you checked, and the result;
   - what you could not check in the box, and why;
   - any change the review will not apply as it stands: a protected path that starts as
     skipped, a link or a change of type to apply by hand, a file in a path git ignores, or a
     commit.
