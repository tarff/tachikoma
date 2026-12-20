# Tachikoma release 12d: the checks

Steps 12 to 14 of the release 12d build plan write this file. Step 12 writes section 1.1, the plan
of the merge timing, before anything is timed; step 13 adds the results under it without changing
it.
Every figure here names its source.

## 1. The merge timed again

### 1.1 The plan of the runs, written before they ran

This part says how the merge through the box is timed again now that a merge's new files' contents
go into the box in one stream (one call for all of them) instead of one call per file. It was
written and committed before either run and is not edited afterwards; the results go below it.

- The questions:
  - how long does a merge that adds 2,000 files in one new folder take through the box now, in all,
    and how long is the writer's `writing the merge` label up? Last time: 507.3 s in all and
    485.6 s for the label.
  - how long does the merge of 300 files (200 added, 50 changed, 50 deleted) take through the box
    now? Last time 91.4 s. And the undo of a merge that fails at its last file (203.0 s last time),
    and the same merge with no box (30.4 s last time).
- The code measured: commit 4449d031 (steps 1 to 11 of the build plan built and reviewed; step 11's
  real-Docker test file passed), with this part committed on top. This part changes no code.
- The image: every box starts from the sandbox image the release builds now,
  `tachikoma-sandbox:c8d8675538f8` (Node 24.24.0), the user's choice. Last time's figures were
  measured on the older image `tachikoma-sandbox:5879e9863c31` (Node 24.22.2), as the sandbox's
  Node was updated after those runs. So any difference from last time may be partly the code and
  partly the box's Node change, and one run of each cannot separate the two. Run C uses no box,
  so the image does not touch it.
- Order: run D first, once; then, once it has ended and cleaned up, the 300-file script, once.
  Never both at once, and nothing else of the builder's running beside them.
- How long they took last time: run D about 10 minutes, the 300-file script about 7 minutes (the
  release 12b fast-merge run's step 10d report, section 9.5).
- The PC's state required: Docker running; nothing else heavy running; no load generator, and no
  timing "under load".
- A rerun: a script that must be run again (it stopped, or something else heavy ran beside it) is
  run again only with the user's OK. Its results are labelled a rerun, and the first run's outcome
  is kept beside them, not replaced.

**What is run.** Two scripts, each a copy of the script the release 12b fast-merge run timed last
(`docs/plans/2026-12-11-tachikoma-release-12b-checks.md`, 4.8 and 4.9). The copies are kept
outside the repo and never committed; the two scripts they were copied from are not changed and
keep the SHA-256s 4.8 gives:

- run D's script, `d423dfdcbfcdfe8cfec215b491a52a0ff4595eb40069462161870132e2e54f0b`: run A's path
  only, 2,000 files added in one new folder, nothing changed or deleted; it also reports how long
  the `writing the merge` label is up;
- the 300-file script, `b88d0b07f407cfad228dd4c85ce0e725aa6e3421e2124b9158f99921f8983912`: run A,
  one whole merge through the box; the control, one batched look at the 300 paths (not part of
  the merge); run B, a merge that fails at the last planned file and is undone; run C, run A's
  merge into a folder on the host, with no box.

The same as last time, unchanged: the fixtures; the boxes' settings and labels (all but the
image); the clocks (the stages, run D's window, host time inside a call held open and outside any
call); run B's planned failure (at "read" of the last planned file, in the finish) and its check
before the throw; every earlier result check. One run each.

**What changed in the copies, and why.** Each copy differs from its script in these four ways,
and only these; the third also rewords the two log lines that say what host time inside a call
held open is, so that what they print matches the new counting:

- The image, as above: the release's image in place of the older one.
- The name of the new call. The counting names a call held open by its first piece. The new
  stream's first piece is its header alone, as the finish's is, so the stream is counted under its
  own name, `putMany`, as one call for many files. Nothing had to change for this.
- Host time inside the new call. Last time the counting took a call held open to wait on the host
  only from an answer arriving to the next piece leaving. In the stream, each file leaves in three
  pieces (its record's start, its contents in one piece, as every fixture file is 9 to 11 bytes and
  a piece holds up to 64 KiB, then its end), and at most the first of the three follows an answer
  (the one to the file before). The host's time making the other two (reading the file's bytes,
  closing it) would have been counted as box time. The copies now count it as host time: inside
  the stream only, a piece made with no answer waited for is host time from the moment it is asked
  for to the moment it leaves. The finish is counted exactly as before. One gap is still counted
  as box time: from the last file's answer to the stream's end, as no piece leaves after it. It is
  the host's handling of one answer, once per merge; last time such a gap averaged about 3 ms in
  the finish (`docs/plans/2026-12-11-tachikoma-release-12b-checks.md:1842`, `:1894`).
- A new pass check. A script passing does not by itself show the stream ran, so each copy now
  fails unless each merge written through the box made exactly one `putMany` call and no
  one-file bytes call (`raw in`) in its write: run D, and run A and run B of the 300-file script.
  Run B's undo still puts files back one at a time with one-file calls, so it is not held to this.

Last time's call totals (2,008 for run D, 1,916 for the whole 300-file script) were compared by
hand, not checked by the scripts. With one stream call in place of one call per file they will be
lower; they are reported, not checked.

**The figures compared, kept apart.** Each is from the release 12b fast-merge run's step 10d
report, lines 371-383, and is also in `docs/plans/2026-12-11-tachikoma-release-12b-checks.md`
at the line given:

- run D, the whole merge: 507.3 s (`:1837`), a main figure;
- run D, the writing window (from the stage call "writing" to the next stage call, the time the
  `writing the merge` label is up): 485.6 s (`:1838`), a main figure, reported apart from the
  whole merge, never in its place;
- run D, the new files' contents: 269.4 s of box time over 2,000 one-file calls (`:1859`);
- run D, the finish: 130.6 s of box time (`:1861`);
- the 300-file run A, the whole merge: 91.4 s (`:1890`);
- run B's undo: 203.0 s (`:1920`);
- run C, no box: 30.4 s (`:1948`).

The whole-merge times are the main figures. Stage figures are compared only where the copies
count them the same way as last time: the window, the finish, the undo and run C are counted as
before. The contents' box time is compared with the host time inside the stream taken out, as
above (all but the one gap after the last answer); last time each of the 2,000 calls' whole time
was box time, including the start of a program in the box for each file, which the stream
removes.

**Passed when:** both scripts end with `ALL CHECKS IN THE SCRIPT PASSED` and exit code 0, the new
check's line among them for each merge through the box; no container with the test label is left;
every scratch folder is removed.

### 1.2 The results (step 13)

In plain words: a merge that adds 2,000 files through the box now takes 113.2 s in all, against
507.3 s before. Its writing part (the time the `writing the merge` label is up) now takes 100.2 s,
against 485.6 s. Both are about a fifth of what they were. The 300-file merge through the box now
takes 17.7 s, against 91.4 s. The undo of a failed merge still puts files back one at a time, and
takes about the same time as before: 199.4 s against 203.0 s. Both scripts passed every check,
the new one-stream check among them. All of these figures come from one run each, on the
release's image. Node changed in two places since last time, inside the box and on the host, so
some of any difference from last time may be Node rather than the code (below).

**Where the figures come from.** Each script's full output was saved to a file in the build run's
folder, outside the repo, and each figure below names its file and line:

- `step13-run-d-rerun.txt`: run D, a **rerun**. The first attempt (`step13-run-d.txt`) failed at
  Node's launch, before the script's first line ran: the loader was given a plain Windows path
  where it needs a `file://` address. No box was started and nothing was timed. The rerun passed
  the same file as a `file://` address and changed nothing else.
- `step13-run-300-rerun.txt`: the 300-file script, a **rerun**. The first attempt
  (`step13-run-300.txt`) ran runs A and B, which passed every check, and then failed in run C. Run
  C merges into a folder on the host, inside the scratch folder. That scratch folder had been
  placed inside a protected folder (`.claude`, `src/safety/protected.ts:13`). A project inside a
  protected folder protects every write in it (`src/safety/protected.ts:39-40`, choice 62). So all
  300 writes counted as protected, the merge asked a question, and the script answered no ("Not
  merged: ... (protected, and the user said no)", `step13-run-300.txt:111`). This came from where
  the step's instructions put the scratch folder, not from the merge code. The rerun used a new
  scratch folder in a temporary folder outside any protected folder, as last time's runs did, and
  changed nothing else. The first attempt's run A and run B figures are kept beside the rerun's
  below, in brackets after "first:".

The two scripts ran one at a time, with nothing else of the builder's running: run D from
09:14:10 to 09:16:41, the 300-file rerun from 09:41:32 to 09:45:54 (each file's first and last
lines). Last time they took about 10 and about 7 minutes.

**Passed.** Run D: `step13-run-d-rerun.txt:59` `ALL CHECKS IN THE SCRIPT PASSED`, `:60` `EXIT 0`.
The 300-file rerun: `step13-run-300-rerun.txt:151` `ALL CHECKS IN THE SCRIPT PASSED`, `:152`
`EXIT 0`. The new check passed for every merge written through the box:

- run D: "run A's write sent its files' bytes by 1 putMany call and 0 raw in calls, as expected:
  true" (`step13-run-d-rerun.txt:8`);
- the 300-file run A, the same line (`step13-run-300-rerun.txt:8`);
- run B: "run B's write sent its files' bytes by 1 putMany call and 0 raw in calls, as expected:
  true" (`step13-run-300-rerun.txt:61`).

No container with the scripts' label was left (`step13-run-d-rerun.txt:55`,
`step13-run-300-rerun.txt:145`), and every folder the scripts made was gone (`:56-58`, `:146-150`).
Before and after each run, the builder found no container with the test label or the scripts' own
label. Each scratch folder was removed by its exact name.

**Run D, 2,000 files added** (`step13-run-d-rerun.txt`; last time from
`docs/plans/2026-12-11-tachikoma-release-12b-checks.md`):

- The whole merge: **113.2 s**, against 507.3 s (`:49`; last time `:1837`).
- The writing window, from the stage call "writing" to the next stage call: **100.2 s** (100.156
  s), against 485.6 s (`:52`; last time `:1838`). It is the records (4.4 s, `:29`), the write
  (95.7 s, `:34`) and after the write (0.1 s, `:45`).
- The new files' contents: one `putMany` call with 16.7 s of box time (`:38`), against 2,000
  one-file calls with 269.4 s of box time, 0.135 s each (last time `:1859`). The call was open
  22.1 s. Of that, 5.4 s was host time: 1,999 waits on the host, plus 4,001 pieces made with no
  answer arrived (`:40`). 4,001 is two pieces for each of the 2,000 files (its contents and its
  end) plus the first file's start, as 1.1's three pieces a file imply.
- The finish: 33.4 s of box time, against 130.6 s (`:36`; last time `:1861`). It was open 38.0 s,
  with 4.6 s of host time over 1,999 waits (`:41`). Last time it was open 136.1 s, with 5.5 s of
  host time (`:1840`). This run does not show why its box time fell.
- The other stages, now against last time (`:11`, `:20`, `:29`, `:34`; last time `:1830-1836`):
  first check 7.1 s (9.2 s); waiting for the lock 0.0 s (0.0 s); check under the lock 5.9 s (12.6
  s); records 4.4 s (12.3 s); write 95.7 s (473.2 s); after the write 0.1 s (0.1 s). The write's
  other calls: `startMany` 7.1 s (30.5 s), `checkMany` 15.5 s (16.6 s), `lookMany` 2 calls, 3.9 s
  (11.5 s) (`:35-39`; last time `:1857-1860`).
- Calls counted: 9, against 2,008 (`:53`; last time `:1863`).
- Peak memory of the host's Node process only: 136 MB (`:50`), against 137 MB (`:1874`).

**The 300-file script** (`step13-run-300-rerun.txt`; the first attempt `step13-run-300.txt`;
last time from the 12b checks file):

- Run A, the whole merge: **17.7 s** (first: 17.6 s), against 91.4 s (`:51`; first `:51`; last
  time `:1890`). Its stages (`:11`, `:20`, `:29`, `:35`; last time `:1883-1889`): first check
  1.3 s (3.6 s); check under the lock 1.2 s (3.5 s); records 1.7 s (4.4 s); write 13.5 s (79.9 s);
  after the write 0.0 s (0.0 s).
- Run A's contents: one `putMany` call, 2.1 s of box time (first: 2.1 s), against 250 one-file
  calls with 38.3 s of box time (`:39`, `:42`; first `:39`; last time `:1901`). Host time inside
  the stream was 0.7 s, over 249 waits and 501 pieces made with no answer arrived (`:42`). Run A's
  finish: 3.3 s of box time (first: 3.1 s), against 11.1 s (`:37`; first `:37`; last time
  `:1902`). `checkMany`: 2.1 s, against 10.1 s (`:36`; last time `:1902`).
- Run B's undo: **199.4 s, 1,398 calls** (first: 202.2 s, 1,398 calls), against 203.0 s, 1,398
  calls (`:92`; first `:92`; last time `:1920`). The undo still puts files back one at a
  time, with the same 1,398 calls, so about the same time was expected. Run B in all: 213.1
  s (first: 216.5 s), against 264.7 s (`:104`; first `:104`; last time `:1921`). Its write, up to
  the planned failure: 12.5 s (first: 13.2 s), against 58.9 s (`:75`; first `:75`; last time
  `:1918`).
- Run C, the same merge into a folder on the host with no box: **16.0 s**, against 30.4 s (`:141`;
  last time `:1948`). Its records took 2.1 s (4.2 s), its write 11.0 s (22.2 s) and after the
  write 2.2 s (3.3 s) (`:129`, `:133`, `:137`; last time `:1947-1948`). The first attempt's run C
  was not measured (above). Run C uses no box, so the image does not touch it, but the host's
  Node changed (below), and that could account for some or all of its 14.4 s fall. This run does
  not show why it took 14.4 s less. Last time it took 9.5 s more than the time before
  (`:1958`), also unexplained, so run C's time may vary a lot from run to run.
- Calls counted over the whole script: 1,418 (`:143`), against 1,916 (last time `:1952`).

**What could not be compared, and why.**

- The split of the write between box time and host time. Inside the stream, the host's making of
  each file's pieces (opening it, reading its bytes, closing it) is now counted as host time (1.1).
  Last time the same work for each file was inside a one-file call and counted as box time. So
  run D's write shows 19.1 s of host time (`step13-run-d-rerun.txt:34`) against 14.4 s, and the
  window's host time is higher too. That is most likely a change in what is counted rather than
  a slower host, but no measurement here separates the two. The whole merge and the window are
  counted the same way both times, and they are the main figures.
- The contents' box time compares one stream with 2,000 (or 250) separate calls. Each of those
  calls started a program in the box. The figures show the two ways' totals and do not say which
  part of the gain comes from which cause.
- One gap in the stream is counted as box time, though it is the host's: from the last file's
  answer to the stream's end, once per merge, as 1.1 says. It is inside the stream's 16.7 s (run
  D) and 2.1 s (run A) of box time. This run does not measure it. For comparison only, not as a
  measure of this gap: last time the host's handling of one answer inside the finish, between one
  file's answer and the next "go", averaged about 3 ms.
- Node, in two places. Every box started from the release's image
  `tachikoma-sandbox:c8d8675538f8` (Node 24.24.0). Last time's figures were measured on
  `tachikoma-sandbox:5879e9863c31` (Node 24.22.2). The host's Node changed too: last time's runs
  used Node 24.22.1 (`docs/plans/2026-12-11-tachikoma-release-12b-checks.md:409`, `:1788`), and
  these runs Node 24.24.0 (`step13-run-d-rerun.txt:2`, `step13-run-300-rerun.txt:2`). 1.1 names
  only the box's change; the host's is added here. So any difference from last time may be partly
  the code and partly either Node change, and one run of each cannot separate them. That includes
  the finish's fall in box time, which the code did not aim at, and run C's fall, which the image
  cannot touch but the host's Node change could.
- The call totals are lower by design (one stream in place of one call per file). They are
  reported, not checked.

## 2. The real llama.cpp check (step 14)

In plain words: the real llama-server was started once by Tachikoma from the user's own settings,
answered one short request, was stopped, and nothing was left running. The live test passed. The
server took **18.9 s** from Tachikoma's start line to its ready line. Free RAM was looked at about
every 2 s (`tests/live/llama.live.test.ts:53`, `SAMPLE_MS = 2_000`), 20 times in all. The lowest
of those readings was 17.5 GB, well above the 11.6 GB stop line the user set for this run. Between
two readings it could have dipped lower unseen.

**Where the figures come from.** The test's full output, the state before and after, and the load
watch's samples were saved to files in the build run's folder, outside the repo:
`step14-run.txt`, `step14-before.txt`, `step14-after.txt` and the samples file the test wrote.
Each figure below names its file and line.

**Before the run** (`step14-before.txt`, taken 19 s before the command started):

- No screensaver was running: no program whose name ends `.scr` (`:2`). The user's screensaver
  is what stalled llama-server in release 12c.
- No llama.cpp program and no Ollama program was running (`:4`).
- Free RAM 30 GB of 63.75 GB (`:6`). The graphics card had 2,245 MiB of 12,282 MiB in use and
  was 9% busy (`:9`).
- No variable whose name starts with `TACHI_LIVE` was set in the shell that started the run
  (`:10`). The three variables the test needs were set only inside the one child PowerShell that
  ran it, and ended with it.

**The run** (`step14-run.txt`): one run, in the foreground, the user's OK for this one run given
first. It took 42.6 s from start to end (`:1`, `:19`).

- Passed: the test is named as passed (`:11`), and the count is 1 file passed and 1 test passed,
  none skipped (`:13-14`). The command ended with exit code 0 (`:18`).
- From the start line to the ready line: 18.9 s (`:9`). The test also wrote this line at the end
  of the samples file.
- "Still not ready" notes: none could have come. The test does not print the lines it saw, but it
  passed, so they matched what it allows, and a note can only come a whole minute or more after
  the request. The server was ready in under 19 s.
- Lowest free RAM: of the 20 samples, taken about every 2 s, the lowest was 17.5 GB, against the
  stop line of 11.6 GB (`:7`). That sample is 18,814,021,632 bytes, 26.9 s into the run, in the
  samples file. A dip between two samples could have been lower and would not show. The graphics
  card's memory in use was highest in the same samples at 11,827 MiB of 12,282 MiB (`:7`), with
  the same limit.
- The test saw one llama.cpp program while it ran (`:8`). The output gives only its process
  number, which the test picked out by the `llama-` start of its name. That it was the server this
  test started is likely but not shown. Its own last look found nothing left running and nothing
  answering at the server's address; both are checks the test passed.

**After the run** (`step14-after.txt`, taken 7 s after the command ended):

- No llama.cpp program and no Ollama program was running (`:2`). Nothing was ended by hand.
- No variable whose name starts with `TACHI_LIVE` was set in the shell that started the run
  (`:4`).
- The samples file exists and was made 3.2 s after the command started and last written 0.8 s
  before it ended (`:5`), so it was written during this run. It holds 20 samples and the
  start-to-ready line.
- Free RAM was back to 29.35 GB, and the graphics card had 1,840 MiB in use (`:6`, `:8`).
