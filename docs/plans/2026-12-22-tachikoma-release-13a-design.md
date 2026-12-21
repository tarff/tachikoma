# Tachikoma release 13a, loops and the memory tidy-up, design (2026-12-22)

Release 13a lets Tachikoma repeat a prompt: until a check command passes, or on a timer. It adds a way
to carry on a loop that did not finish, and a tidy-up that proposes removing or rewriting stale notes
and lessons in memory, which you approve one by one. Workflows, saved routes of steps joined by checks,
are release 13b, designed after this one is merged. The overall design is in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), section 2 "Loops" and "Budgets".

Every choice below was the user's, on 2026-12-22, from options offered; "option chosen" quotes it. The
design was shown in six sections, each approved. Points settled only while writing this file are listed
in "Settled in the writing", for the user to check. An outside review, pasted by the user, found six
points, and a second one, of the version with those settled, three more. Each was checked against the code
and holds. "Settled from the reviews" lists them.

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
commands. Its output is shortened as any shell output is. With only `--max-rounds` set, a check that
hangs can hang the loop until Ctrl-C; the README says so and advises `--max-time`. The time and money
running out stop the check as they stop any command.

**How it ends:**

| What happened | Exit code |
|---|---|
| The check passed | 0 |
| A request failed, or a hook stopped the run | 1 |
| A limit ran out, rounds included | 3 |
| The model reported it was stuck, and one more check failed | 4 (new) |
| Ctrl-C | 130 |

However it ends, changed files stay in the copy for `tachi review`; a loop that did not finish keeps its
copy even with nothing changed (section 4). A line after each round gives its number and the check's
result; with `--json` it is an event.

**With no limit** the loop is refused before anything starts, with a line naming the four.

**Dollars as the only limit** never run out on a model that costs nothing, so for every kind of loop:
- **Before a round,** the loop is refused, or ends if it is running, when the model that will run the
  round is local (`ollama:`, `llamacpp`), which counts as $0. That model is the lead with `-p` and for
  an until-done loop, and `--worker`, or the lead when none is set, for a timer loop in the window.
- **After a round,** the loop ends, with exit code 3 under `-p`, if the round itself added nothing to the
  confirmed cost. This catches what a name cannot show: a local `--fallback` that took over, or a model
  OpenRouter reports as free.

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
from the loop's start, so `--max-time 8h` ends it 8 hours later. `--time-counts working` counts only
the rounds' working time.

**When a round goes wrong,** by a failed request or the model reporting it is stuck, the reason is
shown and the next round runs on time. A round that ends before it sent any model request, as when
Docker is not running, a setting is wrong or the project cannot be copied, ends the loop with exit code
1: it uses up no requests or dollars, so such rounds could repeat for ever. The loop can be resumed once
the cause is mended.

**If the loop's process dies,** the round it started notices and stops, as at Ctrl-C, so no round goes
on spending with nobody counting.

**Exit codes:** 0 when the rounds were used up, or another limit ran out between rounds; 1 when any
round failed or was stuck; 3 when a limit cut a round short; 130 for Ctrl-C.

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
- With the sandbox off, a writing subagent has no shell. The loop starts, with a line saying its rounds
  can read and edit files but not run commands.
- `/clear` leaves the loop running, between rounds. Closing the window ends it.

**Limits:** `--max-rounds`, or a limit already set on the session with `/budget`. The session's limits
cover the loop and everything else in the window, and its time counts as the session's does. While a
loop started without `--max-rounds` runs, a `/budget ... off` that would leave it with no limit, or with
dollars alone on a local model, is refused, with a line saying to set another limit or `/loop stop`
first. So is a change that would do the same to the model running its rounds: a `/lead` switch, or an
edit of `"lead"` or `"worker"` in the settings file. The check before each round (section 1) is made on
the model that round will really use, and its check afterwards on the round's own cost, not the
session's.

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

It covers any loop that did not finish: cut off, stuck, stopped with Ctrl-C, or out of a limit, which
`resume` can raise (`tachi loop resume <name> --max-rounds 10`). As a loop runs, its prompt, options,
round number and amounts used are saved in Tachikoma's data folder ("What is saved, and when"). On
resuming:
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
now; an until-done loop whose copy was applied or discarded cannot be resumed, and a line says so. With
`live` or `off` nothing was copied: edits made to the project meanwhile, by the user or anything else,
are there when the loop goes on, and the model is told that files may have changed since.

Loops in the window are not saved for resuming.

**Keeping the copy.** An ordinary run removes a copy that has nothing to review. An until-done loop in
copy mode that did not finish keeps its copy whatever is in it, as resuming needs the project as it was
copied. It goes when the user applies or discards it with `tachi review`, or when the loop itself is
cleaned up: an unfinished loop left unchanged for the settings file's `cleanupPeriodDays` (30 unless set)
goes with its session, as old sessions do today, and its copy is then treated as any other, removed if it
has nothing to review and kept if it has. A loop whose check passed follows the ordinary rule at once.

**What is saved, and when.** Every model request is written down before it is sent, and its charge once
it is known. If the first write fails, the request is not sent and the loop stops, saying why. A timer
round writes its own record as it goes, so the loop's process can read what a killed round used.
- **A request with no charge written,** as its process died, is counted on resuming, or when the loop
  reads a dead round's record, as one request and as a failed one is today: one unknown charge, or
  nothing for a local model or the ChatGPT plan. No figure is guessed. With dollars as the only limit,
  one unknown charge puts the loop on hold, as today, and `resume` asks for `--max-time` or
  `--max-requests` as well.
- **A Claude Code task on the API key** still running then counts the whole sum set aside for it, as a
  lost one does today, or one unknown charge if it had no cap.
- **Time** is saved with each of these writes. After a crash, time since the last one is not counted; a
  time limit can run over by that much, once for each crash.

**One process for each loop.** A running loop holds a lock on its saved record from start to end. A
second `tachi loop resume` is refused, with a line naming the process that has it.
- **The order** is always the loop's lock, then its session's, then its copy's. With `live` or `off` there
  is no copy, and the first two are the whole of it.
- **The copy's lock** is held from reading the kept copy until the new container runs, and the copy is
  marked as this process's in that time. `tachi review` therefore waits for a resume that is starting,
  and refuses while the loop runs, as it does for any running session. A resume that finds a review
  open waits for it, then looks again whether the copy is still there.
- **A lock left by a crash** is taken over once its process is gone, as session locks are today. If the
  system has given that process number to another program, the loop reads as running until that program
  ends; the line names the number, so the user can see it.
- **The clean-up** of old loops takes the same locks, and skips a loop it cannot lock.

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
  changes nothing more, names the entry and shows the old texts from the record, which it then deletes.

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
- **Locks** (`src/auth/lock.ts`) hold a process number and are taken over once it is gone. `tachi review`
  tells a running session by its container and the process number in the copy's manifest.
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
5. **One process for each loop,** with the order of locks and what happens after a crash (section 4).
6. **Memory proposals are all or nothing,** and rejections go by the entries' text (section 5).

Found while checking them, and added: dollars alone are no limit on a local model (sections 1 and 3),
and a timer round stops when the loop's process dies (section 2).

The second review:

7. **The dollar check goes by the model that runs the round,** `--worker` in a window's timer loop, and is
   made again before every round. Added while checking it: a round that cost nothing ends a loop whose
   only limit is dollars, whatever the model (sections 1 and 3).
8. **Resuming with `--sandbox live` or `off`** goes on in the real project as it is now. Of the two ways
   offered, this was chosen over allowing only copy mode, as nothing needs restoring there (section 4).
9. **A cut-off merge records each step,** and tells an entry it removed from one missing before the yes
   (section 5).

## Not in 13a

Workflows (13b), Kimi as a worker, more than one loop in a window, resuming window loops, starting
loops when the computer starts, and proposing new memories.

For 13b, already asked for by the user: whether "build, then a spec review, then a code review" has a
review step too many.
