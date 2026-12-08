# Release 11 checklist: search by meaning, for you to run

Every check here is for you to run in your own Windows PowerShell 5.1 window, on this PC. No builder ran any of
them: they need the real model, a real download of several GB, or your own eyes on the window. Each command was
checked against the source or the README before it was written down. The lines in quotes are copied word for word
from `src/search/words.ts` or the README, so what you see should match them exactly.

Where a step says `tachi`, run Tachikoma as you usually do, with your usual `--lead` if your settings do not set
one (`node dist\cli.js` from this folder works too).

## Before you start

1. In this folder, on the `release-11` branch, build Tachikoma (this fetches nothing):

   ```
   npm run build
   ```

2. Check that uv is on PATH. Search needs it to set itself up; without it search stays off and says so.

   ```
   uv --version
   ```

3. If your settings file (`~\.tachikoma\settings.json`) has a `"status"` list, add `index` to it for these checks,
   or start each window with `--status` and a list that includes `index`. With no `"status"` list, every part is
   shown, `index` included.

## The figures you will see, and where they come from

- **Download size.** The first yes downloads search's Python packages and the model into Tachikoma's data folder.
  On this PC, Windows with an NVIDIA card, that is "about 3.7 GB". The other sizes, as the README gives them: about
  1.8 GB on Windows without an NVIDIA graphics card and on a Mac, about 4.6 GB on Linux with one (about 4.8 GB on
  ARM), plus Python itself if needed. Linux without an NVIDIA card has no figure, as the lock records none. Each is
  a sum of the package sizes the shipped lock file records, PyTorch's measured builds where the lock records no
  size, and the model's listed size. None was measured by a real install.
- **Space on disk.** On this PC the question adds "once set up, search takes about 5.1 GB of disk space": search's
  whole folder took 5,144,009,728 bytes after a real install on 2026-12-08 (the environment 3.5 GB, the model
  1.5 GB, Python 0.09 GB), with the downloaded packages removed. Only Windows with an NVIDIA card was measured, so
  the other sets' questions give no disk figure.
- **Build time.** The question says a build took "about 7 minutes on an RTX 4070 graphics card (measured on
  2026-12-06)". That is 428.5 s for a whole build of Tachikoma's own git-tracked files, measured on 2026-12-05 and
  06 with a measuring script and an older PyTorch (2.14.1). On the processor it is an estimate of about 2 hours on
  12 of the 24 threads, from one 5-minute sample. Tachikoma's own build lists the files another way and has never
  been timed, so your first build here is the first timing of the real thing.

## 1. The first build on this project (also the first real download)

This is also the hand check the cli tests do not cover: a window launch with search not installed, which looks
for a graphics card and then takes the install path.

1. In this folder, start a window: `tachi`
2. Before the screen opens, the question should read:

   "Search by meaning: Tachikoma can build an index of this project so the model can find files by what they do,
   not only by the words in them. On Tachikoma's own code, a build took about 7 minutes on an RTX 4070 graphics
   card (measured on 2026-12-06) and is estimated at about 2 hours on a processor using 12 threads (from a 5-minute
   sample). Your project's time depends on its size, and a smaller machine takes longer. Search is not set up yet,
   so this first downloads its Python packages and the model, about 3.7 GB (and Python itself if needed); once set
   up, search takes about 5.1 GB of disk space. Build it now? [y/n]"

   Check that it says "about 3.7 GB". That shows the card check found the NVIDIA card. "about 1.8 GB" here would
   mean it did not.
3. Answer `y`. It should say: "Setting up search, then building this project's index in the background; you can
   keep working."
4. **The status line.** Once the model starts reading pieces, the status line shows the index part, in the form
   `index 3,120/11,764, about 40 min left` (your numbers will differ). It shows no time before the first piece is
   done. Nothing shows while the download runs.
5. **A question while it builds.** Ask: `Use SearchCode to find where the status line's index part is drawn.`
   The tool should answer "No index yet: this project's first index is still being built."
6. **Quitting mid-build.** While the index part is counting, type `/exit`. Then start `tachi` again in this
   folder. It should ask nothing and say "Carrying on with this project's index in the background: the last build
   did not finish." The index part comes back and counts on. (If you quit during the download instead, it says
   "Setting up search again, then carrying on with this project's index in the background: the last set-up or
   build did not finish.")
7. **Two windows on one project.** While the build runs, open a second PowerShell window, go to this folder and
   start `tachi` there too. As nothing is finished yet, it says the same carrying-on line as in 6. Only one window
   should build at a time: the second window's status line shows nothing for the index while it waits (a known
   limit, below). Use both windows normally; neither should show an error about the index.
8. Note when the build ends: the index part goes away, and a question now gets results. That is the first timing
   of Tachikoma's own build, though only a rough one, because of the quit in 6.
9. **A question after it builds.** Ask the same question as in 5. It should now list up to 10 files, best first,
   one per line as `path:first-last  score`. The file that draws the status line, `src/tui/StatusLine.tsx`, should
   be near the top.
10. **Windows path length.** The step 10 builder measured about 226 characters for the longest file path on an
    older PyTorch install, 34 under Windows' limit of 260, but never on the versions this release locks. Now that
    the real install is there, run:

    ```
    Get-ChildItem "$env:LOCALAPPDATA\tachikoma\search" -Recurse -File | Sort-Object { $_.FullName.Length } | Select-Object -Last 1 @{n="Characters";e={$_.FullName.Length}}, FullName | Format-List
    ```

    `Characters` should be under 260. If the command prints red errors about a path being too long, that is a
    failure too: tell me the path it names.

## 2. Refreshing after changes

Each of these changes a file, then asks the model to find it. The index can be a little behind the latest edits,
so if the new file is not in the answer, ask again a moment later.

1. **An edit by the model.** Ask: `Create the file notes\search-trial.md with a few sentences about how a
   lighthouse keeper counts the ships that pass.` Approve the write. In the next turn ask: `Use SearchCode to find
   the file about counting ships at a lighthouse.` `notes/search-trial.md` should be in the answer.
2. **A question during a refresh.** Ask a SearchCode question straight after a turn that changed a file, while the
   refresh may still be running. It should answer from the index as it was, with no error.
3. **A shell command that changes a file.** Ask: `With the shell tool, append a line about fog horns to
   notes\search-trial.md.` Approve it. Then ask: `Use SearchCode to find the file about fog horns.` It should find
   `notes/search-trial.md`.
4. **A rewind that puts a file back.** Type `/rewind`, pick the prompt from step 1 (the one that created the file)
   and choose `Restore code`. Because step 3's shell command changed the file after the model wrote it, a question
   comes first:

   "These files changed since the lead last wrote them: notes/search-trial.md. Restore anyway? [y/n]"

   Answer `y`. Restore code puts each file back as it was before that prompt, and a file the model made is deleted,
   so `notes\search-trial.md` goes (a `notes` folder the model made stays). Ask: `Use SearchCode to find the file
   about counting ships at a lighthouse.` `notes/search-trial.md` should no longer be in the answer.
5. **A hook (optional).** If you already have a hook whose command writes a file in the project, a turn in which it
   ran also refreshes the index. No new hook is needed for this checklist.
6. If `notes\search-trial.md` is still there, delete it (`Remove-Item notes\search-trial.md`). The next refresh
   drops it.

## 3. A no, then `/index` in the same window

This uses a small new folder, so the repository's own index is not touched.

1. From this folder, make the trial folder and copy a few files into it. On a re-run, `-Force` keeps the folder
   from an earlier try instead of stopping with an error: files left in it stay, and the copied files are replaced
   with fresh copies. An index or a saved no from the earlier try is kept too, so the launch may not ask; for a
   fresh start, do section 9's clean-up first, which removes both.

   ```
   New-Item -ItemType Directory -Force "$HOME\search-trial"
   Copy-Item "src\search\*.ts" "$HOME\search-trial\"
   cd "$HOME\search-trial"
   tachi
   ```

2. The question is asked without the download sentence (search is set up now). Answer `n`. It should say "Search
   by meaning stays off for this project. /index builds the index at any time."
3. Ask: `Do you have a tool named SearchCode? Answer yes or no.` It should say no.
4. Type `/index`. It should say "Building this project's index in the background; you can keep working." and,
   when the build is done, "This project's index is ready; the model can now use SearchCode."
5. In the same window, ask: `Use SearchCode to find where the download size is worked out.` It should use the tool
   and list `words.ts` near the top.
6. `/exit`, then start `tachi` in the trial folder again: no question this time.
7. Leave the trial folder in place until section 9.

## 4. `"search": false`

1. In any window, type `/settings`, add `"search": false` to the settings file and save it. The window should show
   `"search" changes in settings.json take effect at the next launch`.
2. Start a new window in this folder. No question about search is asked. Ask: `Do you have a tool named
   SearchCode? Answer yes or no.` It should say no.
3. Type `/index`. It should say `Search by meaning is switched off: "search": false in settings.json.`
4. Take `"search": false` out of the settings file again before going on.

## 5. A `-p` run

1. In this folder: `tachi -p "Use SearchCode to find where the status line's index part is drawn, and name the
   file."`
2. It should answer with the file and then end by itself. If its refresh was still running when the answer was
   done, it prints "Refreshing this project's index before exiting (Ctrl-C skips the wait)." and ends when the
   refresh ends. Ctrl-C there should end the run at once.

## 6. Copy mode, applied at the window's exit

This needs Docker running and the sandbox's image built (`tachi sandbox build`).

1. In this folder: `tachi --sandbox copy`
2. Ask: `Create the file notes\copy-trial.md with a few sentences about a beekeeper who names every bee.`
3. Ask: `Use SearchCode to find the file about a beekeeper.` It should NOT find it yet: in copy mode the index
   follows your own folder, and the tool's description says "In copy mode it shows the project as it was before
   this session's changes are applied."
4. `/exit`. In the review, apply with `a`. If the refresh takes a moment, the window shows "Refreshing this
   project's index before exiting (Ctrl-C skips the wait)." before it closes.
5. Start a normal window (`tachi`) and ask the beekeeper question again. `notes/copy-trial.md` should be found.

## 7. `tachi review` after an apply

1. `tachi --sandbox copy` again. Ask: `Create the file notes\review-trial.md with a few sentences about a baker who
   only bakes at midnight.`
2. `/exit`, and in the review press `l` to leave the copy for later. It says `The copy is kept; tachi review
   <session> opens it again.`
3. Run `tachi review` to list the copies, then `tachi review <name>` with the name it shows. Apply with `a`. While
   it refreshes, it may print "Refreshing this project's index before exiting (Ctrl-C skips the wait)."
4. Start `tachi` and ask: `Use SearchCode to find the file about a baker who bakes at midnight.`
   `notes/review-trial.md` should be found.
5. Delete the two trial files afterwards (`Remove-Item notes\copy-trial.md, notes\review-trial.md`).

## 8. Optional: the processor set

The processor set is installed only on a machine with no NVIDIA card, so it cannot be tried on this PC. If you have
another Windows machine without an NVIDIA card, a first build there should say "about 1.8 GB" in its question and
build on the processor. This was never installed for real.

## 9. Clean-up

1. Delete the trial folder from section 3: `Remove-Item -Recurse "$HOME\search-trial"`
2. In a window in this folder, type `/index`. It says "Refreshing this project's index in the background; you can
   keep working.", then lists "These indexes belong to project folders that no longer exist:" with the trial folder
   under it, and asks whether to remove it ("Remove this index"). Say yes. It should say "Removed 1 index."

## What was proven here, and what waits for you

**Proven on this PC by the builders:** the typecheck, the production build, the CI-equivalent test run with
search's test Python named (results below), search's Python tests, the tests that need the real Python program
(the lock pair, the real search process, the two readers compared on the same folders, the launch's real-process
case), the lock check against the shipped lock with nothing fetched, and the package listing (search's three
files are in it; no test file, no `.search-test/`, no `.pyc` file and no `__pycache__` folder). Measurement 8
checked once that PyTorch stops with its own out-of-memory error under the budget a build sets, with one piece, on
the older PyTorch.

**A real install and a trial build** (2026-12-08, outside a window): the production build's installer set search up
on this PC with the NVIDIA set in 92 s, reusing files already downloaded; uv's downloaded packages were removed, and
search's folder took about 5.1 GB, its longest path 231 characters. The install's check as it now is (the model
loaded on the processor and one question encoded, with the graphics card hidden) was then run on that install as the
installer runs it: it passed in about 8.6 s, at a peak of 2.3 GB of memory in use; Windows set aside up to 4.5 GB
for it. Through the real search process, a trial folder of copies of search's 12 source files was built on the
graphics card in 39 s (13 pieces); `SearchCode` put `words.ts` first for "where the download size is worked out"
and `install.ts` first for "where the graphics card is looked for", and a refresh after one change encoded only
that file's piece, in 149 ms. The trial's index was removed with Tachikoma's own removal; the install was kept.

**The CI-equivalent test run** (2026-12-08, CI's own command and settings, with search's test Python named): CI's
command leaves out `tests/tui/external.test.ts`, so this is not the full suite. No test failed. 8,636 tests passed
and 122 were skipped, in 184 test files passed and 3 skipped. None of the skipped tests is one that needs search's
real Python: with the setting CI uses, those fail instead of skipping. The run took 13 minutes (783 s) on this PC,
against the CI comment's "about 6 minutes", so CI's 30-minute limit has less room than before; GitHub's machine has
not been timed.

Two kinds of check were skipped on this PC only because this Windows account cannot make a link to a file: one
Python test (a link to a file is skipped when indexing), and two tests of the readers (a link in an index is never
followed). They run wherever such a link can be made; whether GitHub's machine can is not known.

**Waits for you:**

- **CI.** CI runs only on a pull request or a push to `main`, so the new CI steps (Python 3.13, uv through sfw,
  search's Python tests, and the tests that need the real Python program) have never run there. The first run on
  the pull request is the proof, and should be watched. It also gives the first real time for the whole job on
  GitHub's machine: the job's limit stays at 30 minutes, your choice, and any new limit comes from that measured
  time.
- **A real install and a real build:** sections 1 to 7 above, the first time the real model runs inside Tachikoma.
- **The processor set, and both sets on Linux and macOS,** were never really installed.
- **Running out of card memory during a real build** was never provoked, by your rule against stress runs.
- **The Windows path length** on the locked versions (section 1, step 10).

## Known limits

From the plan:

- The Mac path (Apple's graphics, in float32, and the move to the processor, keeping the pieces already done, when a
  build runs out of Apple's graphics memory) and AMD cards were not run here. A machine whose only graphics card is
  AMD's gets the processor build.
- Intel Macs, and Windows on ARM with an NVIDIA card, cannot install from the lock: search needs an Apple-silicon
  Mac with macOS 14 or newer. On those machines setting search up should fail (not tried) and search stays off with
  the reason. The lock is not narrowed (your choice at step 1).
- Setting search up briefly needs about 2.3 GB of free memory: before it says search is ready, it loads the model on
  the processor and encodes one question with it, to check that the model works. Measured on this PC on 2026-12-08,
  that step took 2.3 GB of memory at its peak and about 8.5 seconds, and Windows set aside up to 4.5 GB for it. A
  machine with less free memory was not tried.
- The Linux download sizes are the lock's sums, not a real download; Linux without an NVIDIA card has no figure.
- The title the model reads with each file (the project folder's name and the file's path) was measured only on
  Tachikoma's own code.
- The processor time is an estimate from one 5-minute sample.
- Another program taking graphics card memory during a build is not covered: the driver may then move the overflow
  into main memory. NVIDIA's driver has its own setting for each program, "CUDA - Sysmem Fallback Policy", which
  can be set to "Prefer No Sysmem Fallback". It is yours to change; Tachikoma never changes it.
- No time limit on search's calls (Q7): a search, a refresh and the process's start each end only when they answer,
  are cancelled or the process exits, so in `-p` a hung search process holds the run until Ctrl-C.
- An exit's wait for a refresh (Q9): Ctrl-C skips it, and an exiting run does not wait for another window's build;
  that window's next refresh, or the next session, picks up the changes.
- In `-p` (Q14), a refresh that would encode the whole project again (a damaged index, the move to the processor
  after the card ran out of memory, or no part of the index that can be reused, as after a switch of branch that
  changed everything) stops without writing; the next session in the window does that work.
- A file swapped at the moment it is read is not caught: search checks each file, then reads it, as Grep does.
- One accepted case of a lost "published" note: a writer killed between its first switch and the note, followed by
  the index's `CURRENT` file being lost before any other writer runs, reads as "no index yet". Nothing is lost: the
  next build takes every finished piece from the saved work.
- When `SearchCode` appears or goes during a session, the earlier replies of an Anthropic model are sent again
  without their thinking, as already happens when a skill takes tools away.

Chosen by you during steps 16 to 22, the final review and the Codex review:

- Looking for a graphics card at the launch has no time limit: if `nvidia-smi`, or the PowerShell command that lists
  the display adapters, hangs, the launch waits until Ctrl-C.
- The window's end-of-session refresh is cut by the close at leave, outside copy mode and in copy mode with no
  apply; the next start picks the changes up.
- In the instant after a build ends and before a whole-project refresh queued during it starts, a copy-mode leave
  waits for that refresh (with the exit line shown) instead of stopping it. Ctrl-C ends the wait.
- The window redraws once per encoded piece, about 5 times a second on the RTX 4070; a faster card redraws more
  often. There is no throttle, as no measured figure exists for one.
- A build waiting for another window's build of the same project shows nothing on the status line, so nothing says
  it is waiting.
- Old numbers can stay on the status line in a rare case: a refresh that already showed progress and then waits on
  a busy or moved answer.
- If removing an index fails partway, a `<hash>.<letters and digits>.removing` folder can be left in the `index`
  folder, which nothing removes, and `/index` still counts that index in its `Removed <n> indexes.` line. Any refused
  removal is reported as a window using the index, which for rare causes outside Windows may be the wrong reason.
- A failure other than "busy" while taking the locks (such as a permission error) stops the rest of `/index`'s
  removals.
- An `/index` typed while the launch is still checking can leave `SearchCode` off for one request.
- On Linux and macOS, `/index` never lists an index whose project folder was directly in `/Volumes`, `/mnt`,
  `/media/<you>` or `/run/media/<you>`, or directly on a drive mounted at `/media/<drive>`, even once the folder is
  gone: there, a deleted folder cannot be told from an unplugged drive.
- After `/index` answers that a build is already running, its "ready" line comes at the next end of work, which may
  be an edit's refresh rather than that build.
- Two small test gaps: `tachi review`'s refresh tests have no discard case (the copies' own tests cover discarding),
  and no test checks that the window stops listening to search when it closes (harmless).
- In CI (step 21): the import check's message says "installed nothing" for any import failure (still a loud
  failure); `sfw.exe` and `uv` are called by their bare names, which only the first CI run proves; the whole job's
  time on GitHub's machine is unmeasured.
- Some of search's error lines pass on a library's own words, which can include a file path on your computer, such
  as the model's folder. These are the model failing to load (the lead model sees that line too), a refresh that
  fails or cannot load the model, an index that cannot be read, and, when search's process cannot be started, the
  last line Python wrote. Tachikoma passes that text on unchanged.
- Search is told when one of your hooks starts, not when it ends, so a file that a SessionStart hook or an `async`
  hook writes can miss the refresh that hook set off; the next refresh finds it.
- Search never searches or refreshes through a project's index folder that is a link, but your yes or no to
  building it, and the file that names the project folder, are still saved in the folder the link points to.
