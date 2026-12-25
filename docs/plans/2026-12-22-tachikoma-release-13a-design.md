# Tachikoma release 13a, loops and the memory tidy-up, design (2026-12-22)

Release 13a lets Tachikoma repeat a prompt: until a check command passes, or on a timer. It adds a way
to carry on a loop that did not finish, and a tidy-up that proposes removing or rewriting stale notes
and lessons in memory, which you approve one by one. Workflows, saved routes of steps joined by checks,
are release 13b, designed after this one is merged. The overall design is in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), section 2 "Loops" and "Budgets".

Every choice below was the user's, on 2026-12-22, from options offered; "option chosen" quotes it. The
design was shown in six sections, each approved. Points settled only while writing this file are listed
in "Settled in the writing", for the user to check. An outside review, pasted by the user, found six
points, and a second one, of the version with those settled, three more. A Codex review of 4681b84d found
eleven, and its re-check of the fixes five more. Each was checked against the code and holds. "Settled
from the reviews" lists them. Where the build of the loops changed a point, the text below says what is
so now, and "Settled in the build" lists what it added.

## The choices

1. **Scope:** loops first, then workflows as 13b (option chosen: "Loops, then workflows").
2. **Memory between rounds:** an until-done loop carries on one conversation; a timer loop starts fresh
   each round (option chosen: "Depends on the kind").
3. **Copies:** an until-done loop works in one sandbox copy throughout; a timer loop takes a new copy
   each round (option chosen: "New copy each round").
4. **Limits:** a new `--max-rounds` joins time, requests and dollars, and any one of the four is enough
   (option chosen: "Add a rounds limit"). There is no default, as no data supports one.
5. **Starting:** flags on `-p`, and `/loop` in the window (option chosen: "Also inside the window").
6. **Timer rounds in the window:** background subagents that write (option chosen: "In the
   background").
7. **Permission mode of a `-p` loop when none is named:** `never`, in the sandbox copy (option chosen:
   "never, in the copy").
8. **When the model is stuck:** it reports why, and an until-done loop stops (option chosen: "Report
   and stop").
9. **After a crash:** carried on by hand (option chosen: "Resume by hand"). The user then agreed it
   covers any unfinished loop, not only a crashed one.
10. **Extras:** the model choosing its own wait, and the memory tidy-up, are both in 13a (option
    chosen: "Both").
11. **Tidy-up:** notes and lessons only, each change approved (option chosen: "Notes and lessons, you
    approve"), and only lessons recorded in the project it runs in.
12. **Timer loops with `-p` count real clock time** against `--max-time`, unless told otherwise.
13. **A timer loop in the window starts with the sandbox off,** with a line saying its rounds cannot
    run commands.
14. **The check has no time limit of its own.**
15. **Two pull requests:** the loops, then the tidy-up.

## 1. Until-done loops with `-p`

```
tachi -p "fix the failing tests" --until "npm test" --max-rounds 5
```

**One round:** the model works on the prompt until its answer is finished and any background commands
have ended. Tachikoma then runs the check. Exit code 0 means it passed, and the loop is done. Otherwise
the next round gives the model the check's exit code and output, in the same conversation and copy.

**The prompt runs once before the first check.** For "add a login page" the tests already pass at the
start, so a check first would end the loop with nothing done.

**The check** is the user's own command, so it runs without asking, in the same place as the model's
commands. The end of its output is kept, 30,000 characters at most, after a line saying how much was
left out. With only `--max-rounds` set, a check that hangs can hang the loop until Ctrl-C; the README
says so and advises `--max-time`. The time and money running out stop the check as they stop any command.

**How it ends:**

| What happened | Exit code |
|---|---|
| The check passed | 0 |
| A request of the lead's own failed, or a hook stopped the run | 1 |
| The check could not be completed, or the loop could not be saved | 1 |
| A limit ran out, rounds included | 3 |
| The model reported it was stuck, and one more check failed | 4 (new) |
| Ctrl-C | 130 |

A subagent's failed request does not end the loop, here or in the window: the lead is told of it and goes on.

However it ends, changed files stay in the copy for `tachi review`; a loop that did not finish keeps its
copy even with nothing changed (section 4). A line after each round gives its number and the check's
result; with `--json` it is an event.

**With no limit** the loop is refused before anything starts, with a line naming the four.

**Dollars as the only limit** never run out on a model that costs nothing, so for every kind of loop:
- **Before each round,** the loop is refused, or ends if it is running, when a model set to take part is
  local (`ollama:`, `llamacpp`), which counts as $0: the lead, `--worker`, `--fallback` or `--judge`.
  Today's check for a model with no price looks at the same four, but passes a local one, so this is a
  rule of its own.
- **During a round,** the first request of the loop's own that settles at exactly $0, whoever made it,
  lets no further request of the loop start, and the loop ends with exit code 3 under `-p`. This catches
  what a name cannot show, such as a model OpenRouter reports as free, which could otherwise go on
  calling tools inside one round for ever.

Either way a line says to add a time, request or rounds limit. The rules a dollar limit has today stay as
they are, and `--max-rounds` does not satisfy them, as it does not bound what a round spends: a model
with no price, or a charge that was not reported, still needs a time or request limit.

## 2. Timer loops with `-p`

```
tachi -p "check for new issues and fix any small ones" --every 30m --max-rounds 10
```

**One round** is a complete `-p` run with its own conversation, container and copy. The loop's process
keeps the schedule and the totals, and starts each round as a separate Tachikoma process. A round that
changed files leaves its copy for review; one that changed nothing leaves nothing. With `--sandbox live`
or `off` named, each round works in the real folder instead, as any `-p` run does.

**Timing:**
- The first round starts at once, and later ones at the interval, measured from start to start.
- Rounds never overlap. A start time that passes while a round runs is skipped.
- If the computer slept through several start times, one round runs when it wakes.

**The model choosing the wait:** `--every 10m-2h` sets the shortest and longest wait. The model gets a
tool to pick a time between them, and may leave a short note for the next round, which would otherwise
not know why it was started. If it picks nothing, the longest wait is used, as that costs least.

**Limits** cover all rounds together, and each round is given what is left. Time is real clock time
from the loop's start, so `--max-time 8h` ends it 8 hours later. `--time-counts working`, or
`"timeLimitCounts": "working"` in the settings file, counts only the rounds' working time.

**When a round goes wrong,** by a failed request or the model reporting it is stuck, the reason is
shown and the next round runs on time. A round that ends before it sent any model request, as when
Docker is not running, a setting is wrong or the project cannot be copied, ends the loop with exit code
1: it uses up no requests or dollars, so such rounds could repeat for ever. The loop can be resumed once
the cause is mended. The same goes for a timer round in the window, by the round's own count of requests:
one whose copy or container cannot be made ends the loop, with a line saying why.

**If the loop's process dies,** the round it started notices and stops, as at Ctrl-C (on Windows the
system ends it at once), so no round goes on spending with nobody counting.

**Exit codes:** 0 when the rounds were used up, or another limit ran out between rounds; 1 when any
round failed or was stuck, or when the loop stopped because a round sent no request, gave no result or
could not be recorded; 3 when a limit cut a round short; 130 for Ctrl-C. Whether a loop can be carried
on is a separate matter from its exit code (section 4).

## 3. Loops in the window

```
/loop --until "npm test" --max-rounds 5 fix the failing tests
/loop --every 30m --max-rounds 10 check for new issues
/loop          shows the running loop
/loop stop     ends it
```

One loop runs at a time in each window.

**Until-done loops** use the open conversation and work wherever it works: with the sandbox off, in the
real folder. Permission questions come as usual. Anything typed waits for the current turn, as today,
and is answered before the check runs. Esc stops the turn and ends the loop.

**Timer loops** run each round as a background subagent that writes, as release 12b built them:
- A grey line gives each round's result, and `/tasks` holds the whole answer. The lead is not given
  it, so no request is spent on it.
- Changes merge by the permission mode's rules. In `ask` the next round waits for the merge question.
  A round that was stuck merges nothing; its changes are kept for `tachi review`.
- With the sandbox off, a writing subagent has no shell. The loop starts, with a line saying its rounds
  can read and edit files but not run commands.
- `/clear` leaves the loop running, between rounds. Closing the window ends it.

**Limits:** `--max-rounds`, or a limit already set on the session with `/budget`. The session's limits
cover the loop and everything else in the window, and its time counts as the session's does. While a
loop started without `--max-rounds` runs, a `/budget ... off` that would leave it with no limit, or with
dollars alone on a local model, is refused, with a line saying to set another limit or `/loop stop`
first. So is a change that would bring in a local model with dollars alone: a `/lead` switch, or an edit
of `"lead"`, `"worker"` or `"fallback"` in the settings file. Section 1's check during a round looks only
at requests the loop made, not at the user's own turns or other subagents.

**The status line** shows the loop: `loop 2 of 5`, or `loop: next in 12m`.

## 4. Stuck, and carrying on later

**The stuck tool** is given to the model only in a loop. It takes a reason and ends the turn.
- **Until-done:** the check runs once more. A pass is a success; otherwise the loop stops, shows the
  reason and, with `-p`, exits with 4.
- **Timer:** the round ends, the reason is shown, and the next round runs on time.

**Carrying on a `-p` loop:**

```
tachi loop                  lists unfinished loops
tachi loop resume <name>    carries one on
```

The name is the loop's id, or the one `-n` gave it. `resume` covers any loop that did not finish, and
can raise its limits (`tachi loop resume <name> --max-rounds 10`):
- **An until-done loop** is finished only when its check passed. Cut off, stuck, stopped with Ctrl-C, out
  of any limit, rounds included, or ended by a failed request, it can be carried on.
- **A timer loop** is finished when its rounds were used up, or another limit ran out between rounds,
  even if a round failed along the way. Any other ending can be carried on.

**Which rounds count as used:** one that came to its own end. For an until-done loop that is a round whose
check ran; for a timer loop, one that answered, failed in a request or was stuck. A round cut short, by a
crash, Ctrl-C or a limit, or, in an until-done loop, by a failed request, is not used, nor is one that
sent no request. It runs again under the same number on resuming, without raising `--max-rounds`; the
requests, dollars and time it spent still count. So a timer loop cut short in its last round is not
finished. How each round ended is saved in the loop's record, so a resume after a crash decides the same.

A finished loop's record is removed. As a loop runs, its prompt, options, round number and amounts used
are saved in Tachikoma's data folder ("What is saved, and when"). On resuming:
- **Limits** count from where they were. Time while the loop was not running never counts.
- **An until-done loop** goes back to its conversation, and the round that was cut off starts again with
  the edits it had made. Where it works depends on its sandbox:
  - `copy`, the default: its kept copy, in a new container.
  - `live`: the real project folder as it is now, in a new container.
  - `off`: the real project folder as it is now, with no container.
- **A timer loop** runs its next round at once: in a new copy, or, with `live` or `off`, in the real
  folder. In copy mode a cut-off round's copy stays for review.
- **Mode and sandbox** come back as the loop had them, `never` too. `tachi -r` never does this, but
  here the user asks for that loop by name.

**What does not come back:** programs installed in the container outside the project folder. In copy mode,
nor do edits made to the real project since the copy was taken, and review handles a clash as it does
now. An until-done loop whose copy was discarded, or that a review ever began to apply, even one file and
even if it was cut off before finishing, cannot be resumed, and a line says so. Such a copy stays for
`tachi review`, which lists an applied file again when the copy's file has changed since.

With `live` or `off` nothing was copied: edits made to the project meanwhile, by the user or anything
else, are there when the loop goes on, and the model is told that files may have changed since.

Loops in the window are not saved for resuming.

**Keeping the copy.** An ordinary run removes a copy that has nothing to review. An until-done loop in
copy mode that did not finish keeps its copy whatever is in it, as resuming needs the project as it was
copied. It goes when the user applies or discards it with `tachi review`, or when the loop itself is
cleaned up. A loop whose check passed follows the ordinary rule at once.

**The clean-up of old loops** runs just before that of old sessions, and says nothing. It takes any
unfinished loop, timer loops included, left unchanged for the settings file's `cleanupPeriodDays` (30
unless set), going by whichever changed last: its record, its rounds' records or its conversation. Its
copy is removed if it has nothing to review and kept if it has, and only then does its record go. The
clean-up of old sessions leaves a loop's conversation alone while the loop's record is there; after that
it is an ordinary old conversation, which goes in the same launch. A loop that is in use, has a round
still running or cannot be read is left alone, as is one whose container Docker does not confirm removed.

**A resume that fails leaves the loop as it was.** A launch removes its new copy if it stops before the
session starts. That never applies to a kept copy: if Docker does not start, or the user presses Ctrl-C
during the start, the copy and its list of files stay untouched, a limit typed for that resume is not
kept, and the loop can be resumed again. Four things may have been put right by then: a last line of the
conversation that was cut short is marked so, a subagent's merge into the copy that was cut short is
undone, a container an earlier run left over the copy is removed, and the rounds a timer loop left behind
are counted. A timer loop runs again before its first round starts, so a limit typed for it is kept even
if Docker then fails that round.

**What is saved, and when.** Each loop has one record, and each timer round one of its own. Rows are added
and flushed to disk, and a row cut short by a crash counts as not written. If a row cannot be written,
the loop stops, saying why, and spends nothing more.
- **A request** gets a row, with an id of its own, before it is sent, and a second one when it settles,
  holding all its charges together. One reply can carry several, as when Anthropic's fallback served it.
- **A Claude Code task on the API key** gets a row, with an id of its own (task ids can repeat), with the
  sum set aside for it, before it starts. A second row holds its outcome, which replaces that sum in one
  step.
- **A row with no second one,** as its process died, is settled on resuming, or when the loop reads a dead
  round's record, as one with no reply is today. For a request that is one request and one unknown
  charge, or no charge for a local model or the ChatGPT plan. For a Claude Code task it is the whole sum
  set aside, or one unknown charge if it had no cap. No figure is guessed. Under a dollar limit with
  neither a time nor a request limit, one unknown charge puts the loop on hold, as today, even if it has a
  rounds limit, and `resume` asks for `--max-time` or `--max-requests` as well.
- **A timer round's totals** are added to the loop's by one row holding the round's id and its totals. A
  round whose id is already there is never added again, and its own record is removed only after that
  row is written. So a crash between the two neither loses a round nor counts it twice.
- **A round's own lock,** of the kind below, is held by its process on the round's record from before any
  work until its end. Having taken it, the round looks at its record, and exits at once, spending
  nothing, if the record is gone or marked closed, or its loop's process is dead. Whoever adds a round's
  totals takes that lock first, waiting for a round still stopping, then marks the record closed, adds
  the totals and, once the loop's record shows them, removes it. So a round that starts late, after its
  loop's process died, can never spend what nobody will count.
- **Time** is saved with each row, before and after each check, and at every ending the loop makes itself,
  Ctrl-C and limits included, so only a crash loses any: time since the last row is then not counted, and
  a time limit can run over by that much, once for each crash. A timer loop's real clock time is kept by
  the loop's own process alone. The rounds' own time is added only with `--time-counts working`.

**One process for each loop.** A running loop holds a lock on its record from start to end. A second
`tachi loop resume` is refused, with a line naming the process that has it when that is known. That can
also be a window with the loop's conversation open, or a review.
- **The lock** is the kind memory and search use (`src/memory/oslock.ts`), which the system itself lets go
  when its holder dies. Session and copy locks are files holding a process number: two processes can, in
  a narrow moment, both take over one a crash left, so they are not relied on here.
- **Everything that touches an until-done loop's copy or conversation takes the loop's lock first,** and
  never waits for it. These are refused with a line while another process has the loop: resuming it,
  `tachi review <name>`, opening its conversation (`tachi -r`, `tachi -c` and the window's `/resume`), and
  reviewing a subagent's kept copy that merges into the loop's. These leave the loop for a later launch:
  the clean-up of old loops, the undoing at launch of a subagent's merge into its copy that was cut short,
  and the removal of what an interrupted Restore code left in the conversation a fork was made from.
  Copying the conversation with `--fork-session` only reads it, so that needs no loop's lock. A window
  holds the lock only while it has that conversation open. The clean-up of old sessions takes no loop's
  lock, as it skips any session whose loop still has a record.
- **The list `tachi review` prints** shows a running loop's copy as in use without asking Docker about it.
  Otherwise it holds the loop's lock while it reads the copy's list of files again and counts the
  changes. Today's listing goes by what it read earlier, and could remove the container of a loop resumed
  meanwhile.
- **A timer round's conversation and copy are its own,** those of an ordinary `-p` run, and are guarded as
  any such run's are today. The round never takes the loop's lock, which its loop's process holds. No
  round's copy is ever resumed, so the list's trouble above cannot arise for it.
- **The order** is the loop's lock, or in a timer round its own, then the session's, the copy's and the
  folder's merge lock, as today. The loop's process takes a round's lock while it holds the loop's; a
  round never does the reverse.

## 5. The memory tidy-up

```
tachi memory tidy       makes proposals (/memory tidy in the window)
tachi memory review     goes through them (/memory review)
tachi memory tidy --every 24h --max-rounds 7
```

**Making proposals:** the lead model is given this project's notes and the lessons recorded in it. It
can read the project's files and search the saved conversations, and change nothing. For an entry it
finds wrong it proposes removing it, rewriting it, or merging it with another that says the same, with
its reason and what it found. It cannot propose new memories, and never touches the word-for-word
conversations. The usual limits apply, and `--every` needs one.

**Reviewing:** each proposal shows the old text, the new text and the reason, to accept or reject. Only
accepted changes are made. Tachikoma offers no undo for an accepted one.

**A proposal is applied whole or not at all.** On a yes, every entry it involves is read again first. If
any has changed or gone since the proposal was made, the whole proposal is skipped, with a line, and
nothing is touched. One review or tidy-up runs at a time.

**A merge writes before it removes.** MemPalace cannot do several changes as one, so each step is written
down in a record of the merge, which holds every entry's old text and the merged text:
1. Once every entry has passed the check above, the merge is written down as begun.
2. The entry that stays is rewritten and read back, and written down as rewritten.
3. Each other entry in turn is written down as being removed, removed, and written down as removed.
4. The record is deleted.

**A merge cut off half-way** is finished by the next `tachi memory review`, before it shows anything new.
Until then some entries may say the same twice, but nothing is lost. What it does depends on the record
and on what each entry holds now:
- **The entry that stays:** with its old text, the rewrite is still to do, and is done only if every
  other entry is still there with its old text. With the merged text, the rewrite is done, recorded or
  not.
- **Another entry, once the rewrite is done:** with its old text, it is removed. Missing, and written
  down as being removed or removed, it is done, as expected. Missing with neither written down, someone
  else removed it; its text is in the merged entry, so there is nothing left to do for it.
- **Anything else,** such as an entry with other text, or one missing before the rewrite: it stops,
  changes nothing more, names the entry and shows the old texts from the record. The record is kept, as
  it may hold the only copy of a removed entry's text, and every later review shows it again until the
  user says to drop it. Its entries are left out of new proposals until then.

**A rejection is remembered with the exact text of its entries.** The same proposal is not made again
while they read the same; once one is changed, it can be proposed afresh.

**A limit of this:** lessons are shared by every project, so contradictions between lessons from
different projects are not found.

## What the code showed

Read on main at 2e2064dc; nothing here was run.

- **`-p`** is top-level code in `src/cli.tsx`: send, wait for background commands, close memory and
  search, stop the box, keep or drop the copy. An until-done loop goes between the wait and the closing.
  The box and copy are made once for each launch, which is why a timer round is its own process.
- **Returning to a kept copy is new.** `sandboxReady` (`src/clilib.ts`) always takes a new copy, and
  `sandboxStart` always makes it a git repository; both need a path for a copy that already exists.
- **The budget** (`src/core/budget.ts`) starts every count at zero, and needs starting amounts.
- **A copy with nothing to review is removed** at a `-p` run's end (`dropIfNothing`,
  `src/sandbox/copies.ts`), one with only ignored files included.
- **Requests are counted before they are sent, but only in memory** (`src/providers/metered.ts`). A
  failed one settles as an unknown charge, $0 for a local model, or nothing for the ChatGPT plan.
- **Session and copy locks** (`src/auth/lock.ts`) hold a process number and are taken over once it is
  gone; the file says itself that two waiters can, narrowly, both do so. `src/memory/oslock.ts` has no
  such moment. `tachi review` tells a running session by its container and the process number in the
  copy's manifest, and removes a container whose process is gone, its list without taking the copy's lock.
- **A launch that stops early removes its copy,** whatever is in it (`dropOnExit`, `src/clilib.ts`), and
  one that starts renames the copy's holding file, which a kept copy no longer has.
- **Old sessions are deleted by the transcript's date alone** (`sweep`, `src/core/sessions.ts`).
- **A file once applied is never listed again** for that copy (`toReview`, `src/sandbox/apply.ts`).
- **One reply can settle as several charges,** each on its own, and Claude Code task ids can repeat
  (`src/providers/metered.ts`, `src/core/budget.ts`).
- **`/budget ... off`** (`src/tui/app/queue.ts`) removes any limit, checking only the dollar limit's
  own rules.
- **Lessons share labels.** A lesson's label is its project and day (`src/tools/memory.ts`), and
  Tachikoma removes by label today, so removing one lesson that way would remove that day's others.
- **MemPalace 3.12.0,** the version shipped, can list, read, rewrite and remove one entry by its id
  (`mempalace_list_drawers`, `mempalace_get_drawers`, `mempalace_update_drawer`,
  `mempalace_delete_drawer`). On a rewrite it keeps the old text in a history of its own.

## Build order

First pull request:
1. Until-done loops with `-p`: `--until`, `--max-rounds`, the stuck tool, the exit codes, and the saved
   record of requests and charges, which steps 2 and 3 rest on.
2. Timer loops with `-p`: `--every`, shared limits, the model choosing its wait.
3. `tachi loop` and `tachi loop resume`, with the return to a kept copy.
4. `/loop` and the status line.

Second pull request:

5. The tidy-up: a real run of MemPalace's four calls on a throwaway palace first, then proposals, then
   the review.

Each updates the README. The main design's Loops and Budgets parts and its release list are brought in
line with this file.

## Tests

- A scripted stand-in model and a fake clock for most, so nothing waits out a real interval or spends
  money.
- Real `tachi` processes for timer rounds, exit codes, and a loop killed in a round and then resumed.
- Real Docker for returning to a kept copy in a new container.
- The first review's six cases: a loop resumed after a cut before its first edit; a timer round killed
  during a paid request (a stand-in server); the last limit removed while a timer loop waits; one loop
  resumed from two terminals at once; an entry changed before its merge is accepted; and a merge cut
  between its rewrite and its removals.
- The second review's cases: a paid lead with a local worker and only a dollar limit, set at the start
  and changed in the settings file between rounds; a round reported as costing $0; a loop resumed with
  `live` and with `off`, the project edited meanwhile; and a merge of three cut at every step, among them
  after the first removal and between a removal and its record.
- The Codex review's cases: a model reporting $0 that calls tools without end in one round; a window timer
  whose copy always fails; the loop killed before and after it adds a round's totals; a kill between two
  charges of one reply, and before and after a Claude Code task's sum is replaced; a resume whose Docker
  start fails, its copy compared before and after; an old conversation with a newer loop record; a resume
  after a partial apply; two processes racing for a dead loop's lock; `tachi review`'s list during a
  resume; and a merge record that cannot be settled, kept through several reviews.
- A loop resumed while the last round of its dead process is still stopping, and while one it had just
  started has not yet taken its lock.
- The re-check's other cases: Ctrl-C in a long check and in a timer's wait, the time used compared after
  resuming; a review cut off with a file begun and not applied, then a resume; and a loop of one round
  whose round is cut short by each cause.
- The loop's process killed while a round runs, and a timer round that fails before any request.
- A throwaway palace for the tidy-up. No test touches the user's own memories.
- A checklist for the user to try by hand.

## Settled in the writing

Not asked about before; each is open to change.

- **The sandbox default follows the mode's:** a `-p` loop uses `--sandbox copy` when neither a flag nor
  the settings file names a sandbox. If one names another, `never` cannot be the default, as it runs
  only in a copy, so the mode is then an ordinary `-p` run's.
- **A passing check exits 0** even if an action was refused along the way; an ordinary `-p` run exits 1
  for a refusal that needed the user's answer.
- **`--until` and `--every` together** are refused, as is either in the window's own launch without
  `-p`.
- **A window loop with no limit** is refused as a `-p` loop is.
- **The tidy-up with the user's own MemPalace** (`"memory": { "use": ... }`) covers only what Tachikoma
  filed there, and is refused with a line when that MemPalace lacks the four calls.

## Settled from the reviews

The first review:

1. **An unfinished until-done loop always keeps its copy,** with a rule for when it goes (section 4).
2. **Requests are written down before they are sent,** so a crash cannot lose one; a charge not known
   counts as unknown, by today's rules (section 4).
3. **The last limit cannot be taken off a running window loop.** Of the two ways offered, refusing the
   change was chosen over stopping the loop, as Tachikoma refuses other `/budget` changes that break a
   rule (section 3).
4. **A timer round that fails before any request ends the loop** (section 2).
5. **One process for each loop,** with the order of locks and what happens after a crash (section 4;
   point 18 changed the kind of lock).
6. **Memory proposals are all or nothing,** and rejections go by the entries' text (section 5).

Found while checking them, and added: dollars alone are no limit on a local model (sections 1 and 3),
and a timer round stops when the loop's process dies (section 2).

The second review:

7. **The dollar check covers `--worker`,** which runs a window timer loop's rounds, and is made again
   before every round (sections 1 and 3). Points 10 and 11 widened it.
8. **Resuming with `--sandbox live` or `off`** goes on in the real project as it is now. Of the two ways
   offered, this was chosen over allowing only copy mode, as nothing needs restoring there (section 4).
9. **A cut-off merge records each step,** and tells an entry it removed from one missing before the yes
   (section 5).

The Codex review:

10. **A free model cannot run for ever inside one round:** with dollars as the only limit, the first
    request that settles at $0 ends the loop, in place of a check after the round (section 1).
11. **Every model set to take part is checked,** as today's no-price rule does, which is simpler than
    working out which one runs the round (section 1).
12. **A window timer round that sends no request ends the loop,** as with `-p` (section 2).
13. **A round's totals are added once only,** by the round's id (section 4).
14. **A request's charges are saved in one row,** and a Claude Code task's sum before it starts
    (section 4).
15. **A failed resume never removes the kept copy** (section 4).
16. **A loop's conversation is not deleted while its record is there** (section 4).
17. **A partly applied copy cannot be resumed** (section 4).
18. **The loop's lock is one the system lets go,** and review, `-r` and the clean-up take it too; the list
    of copies no longer acts on what it read earlier (section 4).
19. **A merge record that cannot be settled is kept** until the user drops it (section 5).
20. **Which loops count as finished** is set out for each kind (section 4).

Codex's re-check of points 10 to 20:

21. **A timer round holds its own lock, never the loop's,** and its conversation and copy are guarded as
    any `-p` run's are (section 4).
22. **A round that starts after its loop's process died spends nothing** (section 4).
23. **Time is saved at every ending the loop makes itself,** not only with a request (section 4).
24. **A copy a review ever began to apply cannot be resumed,** in place of one partly applied (section 4).
25. **A round cut short is not used up,** so a loop cut short in its last round can be carried on
    (section 4).

## Settled in the build

What the design above did not say, as the loops now do it. The tidy-up is not in this list.

Starting a loop:

- **`--until` and `--every` start a new loop,** so they are refused with `-c`, `-r` and `--fork-session`.
  `--max-rounds` without a loop, a blank `--until` and `/new-skill` as a loop's prompt are refused too,
  and so is `tachi -p "/loop ..."`, unless the user has a skill named `loop`.
- **An until-done `-p` loop whose conversation cannot be saved does not start.** If saving fails later,
  the loop stops before its next request or Claude Code task, a subagent's included, with exit code 1,
  and can be carried on.

Rounds:

- **What Tachikoma adds to a prompt is marked as its note,** never as the user's words: a failed check's
  output, and the last round's note. When a round's prompt is a skill, the user's line comes first, then
  the skill's text, then the note.
- **No round starts with nothing left** of any limit.
- **A line says when the next timer round starts,** by date and time, or that the time limit runs out
  first. A wait the model chose that has passed by the round's end starts the next one at once. The clock
  is looked at every minute, so a round that came due while the computer slept starts within about a
  minute of its waking.
- **A `-p` timer round is handed** the prompt, the range to choose a wait from, what is left of the time,
  request and dollar limits, whether there is a rounds limit, when the time runs out and the last round's
  note. Seven options stay as the loop began: mode, sandbox, network, allowed sites, the sandbox's
  limits, the rules for dangerous commands and how time counts. The rest of the settings file is read
  again for each round. A flag typed for the lead, fallback, worker, judge, Claude Code workers, effort,
  number of subagents at once or memory still wins over it.
- **A `-p` timer round's lines to the user show the whole loop's figures,** its totals and `--json`'s
  `limit` event included. The model is told only what its round has.
- **A `-p` timer round that ends without a result,** with the loop's process still there, stops the loop
  with exit code 1, as does one whose record cannot be written. Its number runs again on resuming.
- **A second Ctrl-C, or another signal to end, waits for a `-p` timer round to end,** with no time limit;
  one more ends the loop at once. On Windows a round whose loop's process has died is ended at once by
  the system, and its container can stay until a later launch removes it.
- **A `-p` timer round whose record is not in the project's own folder of loops** does nothing.

In the window:

- **A loop's prompt can be a skill, but no other command.** A timer loop reads the skill again before
  each round and runs it in the round's own copy, where the read-only tool `skill_file` reads the skill's
  other files. The loop ends if the skill is gone or does not run, as one with commands does not with the
  sandbox off. An MCP server's prompt works only for an until-done loop. A skill's file that has a second
  name (a hard link) is not read, by the lead either.
- **Before the check, an until-done loop waits only for its own background commands,** with no time
  limit. A message or a `/budget` change typed while the check runs waits until after the loop's next
  turn, or the loop's end.
- **`/clear`, `/resume`, `/branch` and `/rewind` are refused while an until-done loop runs.** They are
  refused during a timer round too, as while any subagent runs, but not between rounds.
- **`/loop stop` lets an answer to the user's own message finish.** Esc and Ctrl-C stop that too. They
  end an until-done loop, but not a timer loop, unless Ctrl-C is pressed at a question of one of its
  rounds, which stops that round.
- **A timer loop ends when one of its rounds is stopped,** by the user or by the lead, and when a limit
  runs out, also between rounds. After a round that failed or was stuck, the next one follows.
- **`/resume` still opens a conversation saved with a local lead** while a loop has dollars as its only
  limit; the window's lead stays. A local model that a skill or a subagent names for itself is not
  refused beforehand, but its first request ends the loop.

Carrying on:

- **A limit typed for `resume` must be above what the loop has used.**
- **An until-done loop comes back with its saved options:** the seven above, the models, Claude Code
  workers, effort, number of subagents at once, memory and search. What is not saved is read as at any
  launch, such as hooks, MCP servers and instruction files. No key is saved. `--json` and `--raw` do not
  come back. If a saved model cannot be used, the resume is refused and the line names it.
- **The model is told that the loop was interrupted,** and, if a check failed last, how it failed and
  what it printed.
- **A kept copy is used again only when it is known to hold no half-done subagent merge.** One that
  cannot be checked is refused as well.
- **Opening such a loop's conversation without `tachi loop resume`** does not use its kept copy, and a
  line says so.
- **A record that holds anything unexpected** is neither carried on nor removed; `tachi loop` lists it as
  one that could not be read.

Copies, records and locks:

- **The container of an until-done `-p` loop in copy mode has a fixed name,** `tachikoma-loop-<id>`, so
  Docker refuses a second one over the same copy. A resume first removes one left under that name, and is
  refused if Docker does not confirm it.
- **A finished loop's copy is counted and removed only once its container is known to be gone,** and
  inside the copy's lock and its folder's merge lock.
- **Whether a loop is finished is worked out from its saved rows,** not kept beside them. A timer loop
  whose time runs out between rounds saves the time first, so the rows say so too. A round that was named
  but whose own record was never put in place counts as not started.
- **Lock files are never removed,** as two processes could then both hold "the" lock. Two that try a free
  one at the same instant may both be told it is in use, but are never both let in.
- **The clean-up of old loops** undoes a half-done merge only when it is into that loop's own copy, waits
  for no lock, gives each Docker command 30 seconds and asks Docker nothing more once one has run out,
  and passes over a project's folder of loops that is a link.
- **While the folder of loops cannot be reached,** as when it is a link whose place is away, no old
  conversation is removed, no saved one is opened and no kept copy is reviewed.

## Not in 13a

Workflows (13b), Kimi as a worker, more than one loop in a window, resuming window loops, starting
loops when the computer starts, and proposing new memories.

For 13b, already asked for by the user: whether "build, then a spec review, then a code review" has a
review step too many.
