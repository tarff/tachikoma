# Tachikoma release 12d, the small release after 12, design (2026-12-20)

Release 12d is the small release after release 12. It holds what was left over from releases 12b and
12c, plus one new note found while looking into 12c's llama.cpp hang. Release 12c is merged
(PR #38, 1fda5ce4). Every choice below was the user's, on 2026-12-20, from options offered. The
design was shown in four sections, each approved, and committed (068456c5). A read-only Codex review
of that version against the code found the points in "The Codex review"; the user's four choices on
them are folded in below and listed there.

## In plain words

1. **The box merge sends new files' contents in one stream** instead of one call per file. Today a
   merge that adds 2,000 files spends 269.4 s of its 485.6 s on those calls.
2. **A grey "still not ready" note** while a local model server starts, so a slow start is no
   longer a silent wait.
3. **A real check of Tachikoma starting the user's llama.cpp server,** which 12c could not finish.
4. **README updates:** which kept copies the lead reads after `/resume` and `/branch`, the server
   bullets, the plan line for Kimi Code, and the new merge times and limits.

**Not in this release:** Kimi Code as a worker (option chosen: "Leave Kimi out"; it needs a paid
login to check), the batched undo, and the merge's finish (130.6 s of the 2,000-file merge).

## What 12c's hang turned out to be

Measured on 2026-12-20, with the user's go-ahead, by three starts of the user's own `"llamaServer"`
command: through Windows PowerShell exactly as Tachikoma starts it, started directly, and through
PowerShell again. The environment was the one Tachikoma gives commands, unchanged.

- **With the user's 3D screensaver running:**
  - the graphics card was 29-41 % busy with nothing else running;
  - the server loaded its files, then stalled with the card at 100 % and about 2 processor cores
    busy, its log silent;
  - this happened both through PowerShell and started directly, so PowerShell is not the cause.
- **The screensaver stopped (with the user's OK):** card memory in use fell by about 100 MB (from
  about 1,924 to 1,826 MiB), and the card went from about 37 % to 15 % busy. All three starts were
  then ready in 7.6 to 8.2 s and answered a one-token request. The design checks of 12c measured 8 s
  warm and 20 s cold.
- **A second, smaller slowdown:** when Windows had dropped the model files from memory, the first
  start read them back at about 45 MB/s (about 4.5 GB in 100 s). The files are 52.6 GB on a PC with
  63.7 GB of RAM. Free RAM does not show this, as Windows counts that file memory as free.
- **The `LLAMA_*` guess in 12c's README limits is ruled out:** the passing starts used the
  environment Tachikoma passes, unchanged.

## 1. The box merge's bytes in one stream

Option chosen: "One stream, as planned". This is step 6 of the faster-merge plan of release 12b
(`~/.claude/orch/Agent Harness/2026-12-15-release-12b-fast-merge/plan-v8.md`, "Step 6. New files'
bytes in one stream"; its known limits L1 to L4 and its ownership table are in the same plan),
built as designed there, with the changes below. Steps 4 and 5 of that plan, which it relies on,
are built and merged (release 12b, PR #37). The planner reads that step in full, and checks every
code reference in it against today's code, as some line numbers have moved.

**Today:** the batched swap (`swapMany`, `src/sandbox/boxWorkspace.ts`) writes each new or changed
file's contents with one raw-byte call into the box: 2,000 calls for 2,000 files, about 0.135 s
each (the fast-merge run's step 10d report, section 9.6: 269.4 s over 2,000 calls). Case-only
rename plans keep the one-file route (`src/sandbox/merge.ts`), and a batch of deletes only sends no
bytes call.

### The stream

- **One call** carries every new or changed file's contents, through the existing send-and-read
  route (`talkInGroup`, `src/sandbox/executor.ts`, with its kill and wait) and the existing framed
  loader (`TALK`, `src/sandbox/boxWorkspace.ts`).
- **The wire:** the framed header (each file's temporary name and bits, by position, and the
  limit), then binary records: a file's position, pieces each saying its length first and none
  longer than the limit, an end mark. The limit is the take's own, `takeLimit()`. The helper keeps
  partial input across chunk boundaries; positions on the wire map back to the merge's own
  positions as the finish's answers do today, deletes in between included.
- **One file at a time** (option chosen: "Wait per file"): the host sends a file's record, then
  waits for the box's answer on it before sending the next. Only one file is ever "sent, answer
  lost", as today with one call per file, and a wrong hash stops the merge at that file.
- **The box's helper** (`src/sandbox/helper.ts`) makes a file only when its record starts: new names
  only (exclusive create), no link followed at the temporary name, the bits asked for plus the
  owner's read and write. It writes in a loop until every byte is written (a write that makes no
  progress is a failure), flushes, closes, and answers the file's identity and the hash of the bytes
  written. Only "name taken" at the exclusive create means "taken". A file made before a write,
  flush or close failed still answers its identity when it can; one with no identity stays "lost".
  The handle is closed on every way out, and nothing more is made after a failure or once input
  ends. It refuses positions out of order, repeated or missing, a piece over the limit, bytes after
  the end, and a bad limit (the guard in "Words").
- **The host** reads each source file as a stream, never whole, through a sender that makes the next
  piece only when there is room for it, so queued data stays bounded; the answer reader is bounded
  too. The host checks each answer: malformed, repeated, early, missing and trailing answers are
  refused, and a clean exit alone never counts as every file written. A valid identity is recorded
  before a hash mismatch fails the swap, so the undo can still use it. The final check still
  re-reads every new file against the planned hash.
- **"Sent"** means the host has begun to hand the record's position to the program's input. A
  source that cannot be opened before that stays "never sent".
- **The program ending early:** the host stops sending, closes the open source file, and waits for
  that close before the call returns, without making the call's end wait on a sender that is itself
  waiting for the program. The error reported keeps the helper's own message and exit code.

### What the undo and recovery know

- **The merge's own undo** (same process) knows each name from the box's answers: made (with its
  identity), "name taken", or never sent; and the one file that may be "sent, answer lost", removed
  by name only once the program is known ended (limit L2).
- **Recovery after a relaunch now knows it too** (option chosen: "Log more, protect them"). Today
  the merge log records only each temporary name, so recovery removes every leftover by name, even
  a file the box said was someone else's. From this release a streamed merge's log also records
  each file's answer:
  - **A marker** for the streamed form, written to disk before its first "staged" row. Logs without
    it (older merges, merges written on the host, the one-file route through a box) keep today's
    recovery unchanged, so an old log is never half cleaned and then marked undone.
  - **Each answer row is on disk before the next file is sent:** the answer callback is awaited
    (today's `known` callback returns nothing and carries no hash, `src/exec/workspace.ts`); live
    ownership is updated first, then the row is appended and flushed; a failed append or flush stops
    the stream. A torn last row is dropped, as the log's reader does today.
  - **The answers:** "made", with the hash written; "name taken"; "made but failed" (the box made
    the file, then a write, flush or close failed, or the hash written was not the planned one),
    with the hash written when there is a trustworthy one. Every answer but a plain "made" ends the
    stream.
  Recovery reads the answers in the log's forward "staged" order (the order the files are sent in;
  checked against `swapMany`), decides each name, and only then runs the undo, which walks the
  files in reverse. Names left by an interrupted undo keep their own clean-up pass. Recovery then:
  - leaves a name logged "name taken";
  - removes a name logged "made", or "made but failed" with a hash, only while the file there still
    has that hash (an unreadable file is left, never removed by name instead); a file with the same
    bytes put there by someone else would be removed too;
  - removes a name logged "made but failed" with no hash by name (limit L2);
  - after an answer that ends the stream, leaves every later name alone: they were never sent;
  - after a plain "made", or when there is no answer at all, removes the next name by name, and
    leaves every name after it alone (limit L2: it may be the file sent with its answer lost, or a
    file never sent because the process died between logging one answer and sending the next; the
    user's choice, "Remove by name", rather than a "sending" row before each file).
  The answer rows are independent of today's "after" rows, which still alone decide whether a
  target was moved and needs putting back. The cost of the added rows is part of the timing run
  (the merge log is held open since release 12b's step 10b; a row per file was measured slow before
  that, and must not be again).
- **When the program's end cannot be confirmed:** nothing is removed; the sandbox turns off with
  today's line for a stop that could not reach the box (`src/sandbox/executor.ts`); the merge ends
  "not undone" with today's words; the log keeps every temporary name and answer, and the next
  launch's recovery acts on them as above, once no box runs over the folder.
- **Known limits carried forward from the faster-merge plan,** stated in the README's merge limits:
  - **L1:** a stop command that ran in the box (`killLine`, `src/sandbox/executor.ts`, which ends
    with `exit 0`) is taken as the writer stopped; nothing checks that it really ended.
  - **L2:** the one file sent with its answer lost is removed by name; after a crash, so is the file
    after the last logged "made", sent or not, and a "made but failed" file with no hash.
  - **L4:** recovery's "is a box running over this folder" check (`boxOver`) counts some Docker
    failures as no box; older boxes without the folder label are not seen; and recovery takes only
    records whose process has ended, so a second launch while the first still runs does not recover
    it.
  - No link is followed at the temporary name only: a parent folder replaced by a link between the
    walk and the open, and a second hard link to a staged file, are not caught. The host's source
    is opened as today (a source replaced after the check is caught by the hash, but its bytes have
    already gone into the box).
- **Writes cannot be stopped part way,** as today (the last stop point is before the merge's write,
  `src/core/writer.ts`; README merge limits): a blocked source read or a blocked helper holds the
  merge. Tests cover a blocked read, a blocked write and the session's end; no new stop policy.

### Success measure

The merge timed again with the fast-merge run's scripts (`merge-time-10d.mjs`,
`merge-time-d-10d.mjs`): 2,000 added files, 300 files, and the undo. The scripts' per-stage timing
was written for the finish's request-and-answer shape; it is checked against the new sender before
any stage figure is compared, and the whole merge's elapsed time is the main figure. From the
figures above, removing all 269.4 s from 485.6 s would leave 216.2 s before the stream's own cost,
so roughly 3.5-4 minutes; that is an estimate, and only the measurement counts. If the gain is
small, the user is told plainly before the README states any figure.

## 2. The "still not ready" note

Wording approved on 2026-12-20 (options chosen: "With a hint", "At 60 s, then each minute", "Last
line only"):

> The llama.cpp server is still not ready after 60 s. A busy graphics card or a first load from
> disk can slow it down. Its last line: `<line>`

- **Where:** `src/providers/localServers.ts`, around the wait for a start Tachikoma made (`#wait`)
  and the wait for a server it did not start that answers "loading" (`#loading`); the words in
  `src/providers/localText.ts` beside W120 to W126.
- **Its own clock:** the note runs on a timer of its own, by elapsed time, not by counting checks,
  as one check can wait for good on a server that accepts a connection and never replies. First at
  60 s after that wait began, which is three times the slowest normal start measured (20 s, cold,
  the 12c design's checks, `checks-a-results.md` line 383); then once each minute with the time so
  far, "after 2 min", "after 3 min", and so on, one note per minute with no burst after a late tick.
  The first check before either wait is not covered.
- **Who waits:** one note per start, however many requests share it. It shows while at least one
  request still waits, and goes quiet when the last one stops (Esc or Ctrl-C), without stopping the
  server; a request that joins again later picks up at the next whole minute from the start. The
  wait for a server Tachikoma did not start is shared the same way, by server, so two requests
  waiting on it give one note; its clock ends when the last of them stops, and the next request
  starts a new one. After the first check, a request looks again for a start another request made
  meanwhile and joins it. Each request keeps its own stop, and a server Tachikoma did not start is
  still never replaced.
- **When it stops:** at once when the server is ready, when the start command ends (before the last
  check and the output wait that follow), when the wrong server answers, when the server goes away,
  when the wait ends in any error, and at the session's end.
- **The last line:** taken afresh at each note from the output Tachikoma already keeps for W124 (the
  start command ended): the latest line that is not blank, an unfinished line counting, progress
  written with carriage returns split at each one, terminal escape sequences and other control
  characters removed, and not cut further by the note (option chosen: "Whole, cleaned"). What is
  kept is the last 30,000 characters of the output (`MAX_TOOL_OUTPUT`, `src/exec/tail.ts`), so a
  longer line shows its kept end. W124 is not changed. "Its last line: ..." is left off when the
  server printed nothing, and on the `#loading` path, where Tachikoma has no output to show.
- **Ollama** gets the same words with its name. It has no "loading" answer (its port stays closed
  until it is ready), so its note is tested through `#wait` with nothing answering.
- **Where it shows:** as the other server notes do: grey in the window, on standard error with
  `-p`, and with `-p --json` as a `note` event on standard output, as notes are today.
- **Tests:** stand-in servers that keep answering "Loading model", that accept and never reply, and
  that stay closed (Ollama); shared starts with one and with several requests, the last one
  stopping, one rejoining; the clock made shorter for the tests only.

## 3. The real llama.cpp check

Option chosen: "Yes, run it".

- `tests/live/llama.live.test.ts` is run once (`TACHI_LIVE_LLAMA=1`, with
  `TACHI_LIVE_LLAMA_STOP_GB` and `TACHI_LIVE_LLAMA_SAMPLES_FILE`): Tachikoma's own code starts the
  server from the user's settings, sends one one-line request, stops it, and checks nothing is
  left. The user is asked first, gives the free-RAM stop line (11.6 GB last time), and the
  screensaver is confirmed off.
- **The test gains:**
  - a pre-check that refuses to start while a screensaver (`*.scr`) is running, and names it;
  - the new note allowed between the start and ready lines (today it expects the exact list of
    lines, so a start over 60 s would fail it), each one checked;
  - the time from the start line to the ready line, recorded, so the README's figure is this
    check's own.
- **Said to the user when asking:** the test kills any llama program that appears while it runs,
  one the user starts included; it has no time limit (the stop line and Ctrl-C end a run that
  hangs); and Ctrl-C can cut its own clean-up short, after which llama-server is looked for by hand.

## 4. README

Wordings approved on 2026-12-20.

- **After the sentence saying the lead's file tools may read, never write, a writer's kept versions
  with the sandbox off** (option chosen: "Corrected", after the Codex review):

  > Those are the kept copies of the conversation open now: after `/resume`, the resumed
  > conversation's; after `/branch`, only the branch's own, none at first, and the original's are
  > readable again once you `/resume` it. `tachi review` lists them all either way.

  The list is read afresh just after the switch, so the README does not promise it the instant the
  switch happens. This is what the code does today (`leadKept`, `src/core/writer.ts`; the window's switch,
  `src/tui/app/queue.ts`; the launch's list for `-c` and `-r`, `src/cli.tsx`).
- **"Local model servers' limits":** if the real check passes, the bullet "The real llama.cpp start
  has not been checked through Tachikoma" is replaced by the approved bullet below, with
  `<measured>` the check's own start-to-ready time:

  > **A busy graphics card can hold a start for minutes.** On the PC Tachikoma was built on, a 3D
  > screensaver kept llama-server at "Loading model" for over 7 minutes; with it stopped, the same
  > start through Tachikoma was ready in about `<measured>` seconds.

  If the measured time is far from 8 s, the user is shown the bullet again before it goes in. The
  bullet "A loading server is waited for with no time limit" gains a sentence saying the note
  appears after 60 s.
- **"Local model servers":** the waiting paragraph names the new note.
- **The box merge's limits** (README "Writers' limits", the lines saying contents go in one file per
  call, and the lines on removal by name): one stream, the limits L1, L2 and L4 as above, and what
  recovery now leaves alone.
- **The box merge's times** where the README gives them, from the new measurement.
- **The plan:** the "small release after 12" line becomes this release (done once merged), and
  Kimi Code as a worker moves to later, once a paid login is there to check it.

Any README sentence beyond the approved ones above is shown to the user for approval with the
plan.

## Order and checks

1. The server note and its tests.
2. The bytes stream, in the faster-merge plan's order: the box's helper with its own tests, then
   the host's sender, then the merge using it, then the merge log's answer rows and recovery. The
   tests are that plan's step 6 list (every byte value, CRLF and LF, a file in several pieces, a
   source changed after the check, the program ending early, the lost answer pinned as limit L2, a
   stop that cannot reach the box, the next launch's clean-up) plus: a failure after some bytes are
   written, a partial file replaced before the undo, a name taken by a plain file, a dangling link
   and a folder, the program exiting while the next record is being made, a large source against a
   slow reader, a blocked read and a blocked write, and recovery leaving a "name taken" file, a
   changed "made" file and every never-sent file alone. Recovery's tests tell apart Docker's state
   unknown, Docker missing, Docker stopped, a labelled box running and a writer process still
   alive; and an older log and a host or one-file log keep today's recovery. Today's tests that count one raw call per file (`tests/sandbox/merge.test.ts`,
   `tests/sandbox/boxBytes.test.ts`) are converted, their fault cases and log-order checks kept.
   After the tests pass, each safety check is broken on purpose to show its test catches it.
3. The real-Docker merge check, with the user's OK first: a file of every byte value and a CRLF
   file land byte for byte.
4. The merge timed again, with the user's OK first. The 2,000-file run took about 10 minutes of the
   PC's time last time (599 s, the step 10d report).
5. The real llama.cpp check (section 3), with the user's OK first.
6. README.
7. The full test suite once at the end (about 19 minutes), the final review, then the optional
   Codex review.

## Words

- The note (section 2) and the README lines (section 4) are approved.
- The bytes stream reuses today's line for a stop that could not reach the box, and adds one
  internal guard, `putMany needs a size limit that is a whole number above zero` (the faster-merge
  plan's P1). It is shown to the user again with the build plan for approval.

## Risks

- The bytes stream is the largest new code and touches the undo and recovery; the tests come first
  and each safety check is broken on purpose.
- The merge log's answer rows add a write per file; the timing run shows their cost.
- The note's 60 s may be too short for a very slow first load from disk; it only informs, it never
  stops the wait.

## The Codex review (2026-12-20)

A read-only Codex review of 068456c5 against the code. Its points, and where each went:

- **Several files in flight at once** would widen limit L2: the user chose one file at a time
  (section 1, "One file at a time").
- **Recovery removes every leftover by name,** a "name taken" file included: the user chose to log
  each answer and protect those files (section 1, "What the undo and recovery know").
- **L1 and L4 were left out:** carried forward (same section).
- **"Sent" undefined; partial writes; short writes; closing the source before returning; bounded
  queues and answers; answer checks; position mapping:** section 1, "The stream".
- **Wrong file names** (`src/core/merge*.ts`): the merge is `src/sandbox/merge.ts`, `mergeLog.ts`,
  `mergeLock.ts`; fixed throughout.
- **No-follow covers the temporary name only; hard links; the host's source:** stated as limits.
- **Tests counting one raw call per file:** converted, not recounted (Order and checks, item 2).
- **Timing scripts written for the finish's shape:** checked before stage figures are compared.
- **Writes cannot be stopped part way:** stated, with tests, no new policy.
- **The note:** its own clock; shared by every request waiting on a start or on a server Tachikoma
  did not start; quiet when the last request stops; Ollama tested with its port closed; `-p --json`
  stated; the last line's rules (user's choice: "Whole, cleaned") (section 2).
- **The live test** expects an exact list of lines and does not time the start: both changed; its
  kill of any llama program and its lack of a time limit are told to the user (section 3).
- **The README's "about 8 seconds"** must be the live check's own figure (section 4).
- **The `/resume` and `/branch` wording:** a branch can gain its own kept copies; the user chose the
  corrected wording (section 4).

## The Codex re-check (2026-12-20)

A read-only, fixes-only Codex re-check of bdcbb368. It found the earlier points handled except:

- **An answer that ends the stream** ("name taken", a failure, a wrong hash) means every later name
  was never sent; the first rule would have removed the next one: fixed (section 1).
- **The name after the last answer may never have been sent:** the user chose "Remove by name", as
  limit L2 (section 1).
- **Older logs and other write routes** have no answer rows: a marker for the streamed form; the
  others keep today's recovery (section 1).
- **The answer row must be awaited and flushed before the next send,** a failed write stopping the
  stream; a torn row; a file made but failed: section 1.
- **Recovery must decide each name in forward order before the undo walks back:** section 1.
- **"Never cut" against the kept 30,000 characters; control and escape characters; carriage-return
  progress:** section 2.
- **The clock of a wait for a server Tachikoma did not start** ends with its last request: section 2.
- **Ctrl-C can cut the live test's clean-up short:** said when asking (section 3).
- **`/resume` reads the list just after the switch:** the README does not promise it at once
  (section 4).

It confirmed that the "staged" rows follow the order files are sent in, that the host can compute
the hash the box gives (both SHA-256 of the raw bytes), and that case-only plans, changed files and
deletes fit the design.
