# Tachikoma release 12d, the small release after 12, design (2026-12-20)

Release 12d is the small release after release 12. It holds what was left over from releases 12b and
12c, plus one new note found while looking into 12c's llama.cpp hang. Release 12c is merged
(PR #38, 1fda5ce4). Every choice below was the user's, on 2026-12-20, from options offered. The
design was shown in four sections, each approved.

## In plain words

1. **The box merge sends new files' contents in one stream** instead of one call per file. Today a
   merge that adds 2,000 files spends 269.4 s of its 485.6 s on those calls.
2. **A grey "still not ready" note** while a local model server starts, so a slow start is no
   longer a silent wait.
3. **A real check of Tachikoma starting the user's llama.cpp server,** which 12c could not finish.
4. **README updates:** which kept copies the lead reads after `/resume` and `/branch`, the server
   bullets, the plan line for Kimi Code, and the new merge times.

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
bytes in one stream"), built as designed there, after that plan's three Codex reviews. Steps 4 and
5 of that plan, which it relies on, are built and merged (release 12b, PR #37). The planner reads
that step in full; what follows is its outline.

- **Today:** the batched swap (`swapMany`, `src/sandbox/boxWorkspace.ts`) writes each new file's
  contents with one raw-byte call into the box: 2,000 calls for 2,000 files, about 0.135 s each
  (the fast-merge run's step 10d report, section 9.6: 269.4 s over 2,000 calls).
- **After:** one call streams every new file.
  - **The wire:** the framed header (each new file's temporary name and bits, by position, and the
    limit), then binary records: a file's position, pieces each saying its length first and none
    longer than the limit, an end mark. The limit is the take's own, `takeLimit()`.
  - **The box's helper** (`src/sandbox/helper.ts`) makes a file only when its record starts, as the
    raw-byte program does today: new names only, no link followed, the bits asked for plus the
    owner's read and write. It writes and flushes each file, then answers its identity and the
    hash of the bytes written, one answer per file as it finishes, so a call cut short still says
    which files were made. It refuses positions out of order, repeated or missing, a piece over the
    limit, and bytes after the end, and makes nothing once its input ends.
  - **The host** reads each source file as a stream, never whole. A written hash that is not the
    hash the check planned fails the swap there; the final check still re-reads every new file.
  - **The program ending early:** the host stops sending, closes the source file it has open, and
    reports the program's own error and exit code.
- **What the undo knows about each name** comes only from the box's per-file answers: made (with
  its identity), "name taken", or never begun. A record begun with no answer is "sent, answer
  lost": removed by name only once the program is known ended. This is today's known limit L2.
- **When the program's end cannot be confirmed:** nothing is removed; the sandbox turns off with
  today's line for a stop that could not reach the box (`src/sandbox/executor.ts`); the merge ends
  "not undone" with today's words; the log keeps every temporary name, and the next launch's
  recovery removes them once no box runs over the folder. The take and the one-file route are not
  changed.
- **Success measure:** the merge timed again with the fast-merge run's scripts (`merge-time-10d.mjs`,
  `merge-time-d-10d.mjs`): 2,000 added files, 300 files, and the undo. From the figures above, the
  2,000-file merge might come down from 485.6 s to roughly 3.5-4 minutes; that is an estimate, and
  only the measurement counts. If the gain is small, the user is told plainly before the README
  states any figure.

## 2. The "still not ready" note

Wording approved on 2026-12-20 (options chosen: "With a hint", "At 60 s, then each minute", "Last
line only"):

> The llama.cpp server is still not ready after 60 s. A busy graphics card or a first load from
> disk can slow it down. Its last line: `<line>`

- **Where:** `src/providers/localServers.ts`, the wait for a start Tachikoma made (`#wait`) and the
  wait for a server it did not start that answers "loading" (`#loading`); the words in
  `src/providers/localText.ts` beside W120 to W126.
- **When:** first 60 s after that wait began, which is three times the slowest normal start
  measured (20 s, cold, the 12c design's checks, `checks-a-results.md` line 383). Then once each
  minute with the time so far: "after 2 min", "after 3 min", and so on. It stops when the server is
  ready, when its start command ends, when the wait is stopped (Esc or Ctrl-C) and at the session's
  end.
- **One note per start,** however many requests share it.
- **The last line** is the last line of the output Tachikoma already keeps for W124 (the start
  command ended). "Its last line: ..." is left off when the server printed nothing, and on the
  `#loading` path, where Tachikoma has no output to show.
- **Ollama** gets the same words with its name.
- **Where it shows:** as the other server notes do: grey in the window, on standard error with `-p`.
- **Tests:** a stand-in server that keeps answering "Loading model", with the 60 s made shorter for
  the test only.

## 3. The real llama.cpp check

Option chosen: "Yes, run it".

- `tests/live/llama.live.test.ts` is run once (`TACHI_LIVE_LLAMA=1`): Tachikoma's own code starts the
  server from the user's settings, sends one one-line request, stops it, and checks nothing is
  left. The user is asked first, gives the free-RAM stop line (11.6 GB last time), and the
  screensaver is confirmed off.
- **The test's own pre-check gains one rule:** it refuses to start while a screensaver (`*.scr`) is
  running, and names it.

## 4. README

Wordings approved on 2026-12-20.

- **After the sentence saying the lead's file tools may read, never write, a writer's kept versions
  with the sandbox off** (option chosen: "Full"):

  > Those are the kept copies of the conversation open now: after `/resume`, the resumed
  > conversation's; after `/branch`, none, as a branch starts with none of its own, and the
  > original's are readable again once you `/resume` it. `tachi review` lists them all either way.

  This is what the code does today (`leadKept`, `src/core/writer.ts`; the launch's list for `-c` and
  `-r`, `src/cli.tsx`).
- **"Local model servers' limits":** if the real check passes, the bullet "The real llama.cpp start
  has not been checked through Tachikoma" is replaced by:

  > **A busy graphics card can hold a start for minutes.** On the PC Tachikoma was built on, a 3D
  > screensaver kept llama-server at "Loading model" for over 7 minutes; with it stopped, the same
  > start through Tachikoma was ready in about 8 seconds.

  The bullet "A loading server is waited for with no time limit" gains a sentence saying the note
  appears after 60 s.
- **"Local model servers":** the waiting paragraph names the new note.
- **The plan:** the "small release after 12" line becomes this release (done once merged), and
  Kimi Code as a worker moves to later, once a paid login is there to check it.
- **The box merge's times** where the README gives them, from the new measurement.

## Order and checks

1. The server note and its tests.
2. The bytes stream, in the faster-merge plan's order: the box's helper with its own tests, then
   the host's sender, then the merge using it. The tests are that plan's step 6 list (every byte
   value, CRLF and LF, a file in several pieces, a source changed after the check, the program
   ending early, the lost answer pinned as limit L2, a stop that cannot reach the box, the next
   launch's clean-up). After they pass, each safety check is broken on purpose to show its test
   catches it.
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

- The bytes stream is the largest new code and touches the undo; the plan's tests come first and
  each safety check is broken on purpose.
- The note's 60 s may be too short for a very slow first load from disk; it only informs, it never
  stops the wait.
