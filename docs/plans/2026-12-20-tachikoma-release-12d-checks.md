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
