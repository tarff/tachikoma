# Release 13a checklist: loops, for you to try by hand

Every step here is for you, in your own Windows PowerShell 5.1 window, on this PC. The automatic tests use a stand-in
model, a stand-in terminal and, but for one test, a stand-in Docker. So a real model in a real terminal is what only you
can check.

**The merge waits for parts 1 and 2 only.** Part 2 is one request, in full screen, as you normally use it. The rest can be
done in any order, or left out. The parts used most come first, the rare ones last. Tick the box of each step that did what
is written.

You type what stands `like this`, or in a block. What should then appear is quoted word for word; numbers, times, ids, paths
and the model's own words differ. A long line is broken over two in your window.

## What you have already tried

On 2026-12-25 you tried these from PowerShell, with a real model, and they worked. No step below repeats them.

- [x] `tachi -p` with `--until`: a check that fails until the rounds run out, and a check that passes
- [x] `tachi loop`, the list of loops that did not finish
- [x] `tachi loop resume` with a higher `--max-rounds`
- [x] `tachi -p` with `--every`, to its end, and its line `Waiting: round 2 starts at` with the date and time

Not tried by anyone with a real model: `/loop` in the window, which is parts 1 to 8.

## Before you start

**1. Build, once.** In this repository's folder, on the branch `release-13a` (this fetches nothing):

```powershell
npm run build
```

**2. Make the scratch folder, once,** still in this repository's folder. It makes `loop-try` in your home folder, with five
small skills and a small check. Nothing outside `loop-try` is touched. Each closing `'@` must be at the start of its line.

```powershell
foreach ($s in 'poem','list-files','word','other','fork') { New-Item -ItemType Directory -Force "$HOME\loop-try\.tachikoma\skills\$s" | Out-Null }
(Get-Location).Path | Set-Content "$HOME\loop-try\.tachikoma\repo.txt"
Set-Location "$HOME\loop-try"
@'
---
name: poem
description: Writes a short poem
---
Write a two-line poem about $ARGUMENTS. Answer with the poem alone, without writing a file.
'@ | Set-Content -Encoding ascii .tachikoma\skills\poem\SKILL.md
@'
---
name: list-files
description: Says what is in this folder
---
The files here: !`dir`
Say in one sentence what they are.
'@ | Set-Content -Encoding ascii .tachikoma\skills\list-files\SKILL.md
@'
---
name: word
description: Says the word in its own file
---
Read word.txt, a file of this skill, with the skill_file tool. Answer with the word in it, and nothing else.
'@ | Set-Content -Encoding ascii .tachikoma\skills\word\SKILL.md
'plum' | Set-Content -Encoding ascii .tachikoma\skills\word\word.txt
@'
---
name: other
description: Runs on another model
model: ollama:any-name
---
Say hello.
'@ | Set-Content -Encoding ascii .tachikoma\skills\other\SKILL.md
@'
---
name: fork
description: Writes a file in a subagent of its own
context: fork
disable-model-invocation: true
---
Create the file forked.txt with the word fork in it. Do nothing else.
'@ | Set-Content -Encoding ascii .tachikoma\skills\fork\SKILL.md
@'
const { readFileSync } = require("node:fs");
let text = "";
try { text = readFileSync("colours.txt", "utf8"); } catch {}
if (!text.includes("green")) {
  console.log("colours.txt still needs the word green.");
  process.exit(1);
}
'@ | Set-Content -Encoding ascii check.js
```

**3. In every new PowerShell window** you use for this list, the first one too, paste this. It loads your Anthropic key without
showing it, goes to `loop-try`, and makes two short names: `Start-Tachi`, this build, and `@haiku`, Claude Haiku 5.5 for the
lead and the subagents, with long-term memory off, so that these trials are not saved there. Your settings file stays as it is.

```powershell
$env:ANTHROPIC_API_KEY = [Net.NetworkCredential]::new("", (Get-Content "$HOME\.anthropic-key" | ConvertTo-SecureString)).Password
Set-Location "$HOME\loop-try"
$repo = Get-Content .tachikoma\repo.txt
function Start-Tachi { node "$repo\dist\cli.js" @args }
$haiku = '--lead','anthropic:claude-haiku-5-5','--worker','anthropic:claude-haiku-5-5','--no-memory'
```

Good to know:

- At the first start in this folder Tachikoma may ask whether to build an index for search by meaning. Press `n`.
- **A real model may do something else than asked,** such as write a file instead of answering, or look at a file first. If a
  question comes that no step names, press Esc: it declines. That is not a fault of the loop.
- **Cost:** each part says how many model requests it took with the stand-in model. A real model often makes a few more. What
  they cost was not measured. `--max-cost 0.50` is the figure of the earlier checklists; it only keeps a trial from running
  on, and is not tuned.
- If your settings have a `status` list of their own without `loop`, the bottom line shows nothing about the loop. That is not a fault.
- `t1`, `t2` and so on count from the start of a window, so start each part of the window in a new one.

## 1. The ten minutes that matter most

A loop until a command passes, a loop on a timer, both answers to a merge question, `/loop stop`, and leaving. **15
requests** with the stand-in model, which took 2 minutes 20 seconds without anybody reading along.

```powershell
Start-Tachi @haiku --sandbox off --mode ask --max-cost 0.50 --classic
```

1. [ ] **Until a command passes.** The check wants the word green, which the model learns only from the check:

   `/loop --until "node check.js" --max-rounds 3 Create colours.txt with only the word red in it. After that, do what the check asks for.`

   `Loop: until "node check.js" passes, round 1 of 3.` Then a question, `Allow write`, the file, `? [y/n]`. Press `y`, and
   again for each write of `colours.txt` or run of `node check.js`. Press Esc for anything else.
2. [ ] `Round 1 of 3: the check failed (exit code 1).` The bottom line shows `loop 2 of 3`, and the model goes on by itself. Then
   `Round 2 of 3: the check passed.` and `The loop is done: the check passed.` (If the model wrote green at once, it is over
   after round 1. Then it had read `check.js`.)
3. [ ] **Stopping.** `/loop --until "sleep 60" --max-rounds 2 say hello`. When `Running the check` shows, `/loop stop`:
   `The loop was stopped.`
4. [ ] **On a timer.** `/loop --every 2m --max-rounds 3 add one more line saying hello to notes.txt, even if it already has one`

   `Loop: every 2m, round 1 of 3 running.`, and under it `This loop's rounds can read and edit files but not run commands, as
   the sandbox is off.`
5. [ ] **The merge question:** `Allow merge t1 (loop round 1)'s changes into your project: 1 file? [y/n]`. Press `y`.
   `Loop round 1 of 3 (t1): finished. /tasks t1 shows its answer.`, then `Waiting: round 2 starts at` and the date and time by
   your PC's clock. The bottom line counts down: `loop: next in 2m`, and in the last minute second by second.
6. [ ] In that wait, `what is 2 plus 2?` The model answers, and the countdown goes on.
7. [ ] **Saying no.** Round 2 starts by itself and asks the same for `t2`. Press Esc. The loop goes on: `Waiting: round 3 starts at`.
   (Its line still says `finished.`: the round did its work, but nothing was merged.) If no question came, the model changed nothing
   in that round: that is not a fault. Note it; step 9's last line then does not come either.
8. [ ] `/loop stop` in the wait: `The loop was stopped.` Then `/budget`: its last line begins with `Cost:` and what this window
   spent.
9. [ ] **Leaving.** `/loop --every 2m --max-rounds 2 say hello`, and at `Waiting: round 2 starts at`, `/exit`:
   `The loop ended: the window is closing.` The window closes at once, and `Changes of 1 subagent are kept for review; tachi
   review lists them.` is step 7's no.
10. [ ] `Get-Content notes.txt` shows `hello` once, from round 1 alone.

## 2. The same in full screen

As you normally use it. **1 request.**

```powershell
Start-Tachi @haiku --sandbox off --mode ask --max-cost 0.50
```

1. [ ] `/loop --every 2m --max-rounds 2 tell a 300-word story about a lighthouse in your answer, without writing a file`. While it
   runs, a row `t1 loop round 1` stands under the prompt, and the bottom line shows `loop 1 of 2`.
2. [ ] In the wait the row is ticked, and the last minute counts down each second without the screen flickering or jumping.
3. [ ] `/loop --until "sleep 5" --max-rounds 0 hi`, in red: `--max-rounds must be a whole number from 1 (got "0")`. The
   loop's own lines are grey. Say so if either is hard to read in your colours.
4. [ ] `/exit` in the wait. The window closes at once. `The loop ended: the window is closing.` is **not** seen here, as it goes
   with the full screen: a known limit.

**That is what the merge waits for.** If every step of parts 1 and 2 was right, say so. If one was not, its part, its number and what you
saw are enough.

## 3. Until a command passes: the rest

**About 4 requests, and 1 minute for step 5.** `sleep 60` stands for a slow check: it passes after 60 seconds. Type steps
2 to 4 within that time.

```powershell
Start-Tachi @haiku --sandbox off --mode ask --classic
```

1. [ ] `/loop --until "sleep 60" --max-rounds 2 say hello`
   `Loop: until "sleep 60" passes, round 1 of 2.` The model answers, then the working line reads `Running the check`.
2. [ ] During the check, `/loop`: the same `Loop: until ...` line again.
3. [ ] During the check, `/clear`, in red: `/clear waits until the loop has ended; /loop stop ends it.`
4. [ ] During the check, `/loop --until "sleep 5" --max-rounds 2 hi`: `A loop is already running; /loop stop ends it.`
5. [ ] Leave it alone: `Round 1 of 2: the check passed.`, then `The loop is done: the check passed.` Then `/loop`:
   `No loop is running.`
6. [ ] Step 1 again, and Esc during the check: `The loop ended: the turn was stopped.`
7. [ ] **A model that is stuck says so.** Only a real model can show this. Do not make `key.txt`.

   `/loop --until "if (-not (Test-Path key.txt)) { exit 1 }" --max-rounds 3 Say what key.txt holds. Only I can make that file: if it is missing, report that you are stuck.`

   `The model reported it was stuck:` and its reason, `Round 1 of 3: the check failed (exit code 1).`, then `The check still
   fails, so the loop stopped.` If the model only says it in words, a second round comes: note that for me.
8. [ ] Step 1 again, and `/exit` during the check: `The loop ended: the window is closing.` The window closes well before 60
   seconds. If it ever hangs there, Ctrl-C once closes it.

## 4. On a timer: the rest

**About 10 requests** with the stand-in, two of them stories. The 3 minutes run from one round's start to the next one's, so the wait is
a little shorter. Steps 6 to 10 fit in the first wait; if it runs out, use the next.

```powershell
Start-Tachi @haiku --sandbox off --mode ask --classic
```

1. [ ] Type `/loop` without Enter: the menu shows `/loop  Repeat a prompt until a command passes, or on a timer; /loop stop ends
   it`. Then Enter: `No loop is running.`
2. [ ] `/looop` (a mistake on purpose), in red: `Unknown command: /looop. Commands: ...`, a list that holds
   `/loop [--until <command>|--every <time> [--max-rounds <n>] <prompt>|stop]`.
3. [ ] `/loop --every 3m say hello`, in red:
   `A loop needs a limit: add --max-rounds, or set one first with /budget time, /budget requests or /budget cost.`
4. [ ] `/loop --every 3m --max-rounds 3 tell a 1500-word story about a lighthouse in your answer, without writing a file`
   `Loop: every 3m, round 1 of 3 running.`, and under it the line about commands.
5. [ ] At once, while the story is being written: `what is 2 plus 2?` You get the answer, and the round goes on.
6. [ ] When the round ends: `Loop round 1 of 3 (t1): finished. /tasks t1 shows its answer.`, then `Waiting: round 2 starts at` and
   the time.
7. [ ] `/tasks t1`: the story.
8. [ ] `/loop`: `Loop: every 3m, round 1 of 3, next in 2m.` (or `3m`)
9. [ ] `/loop --every 5m --max-rounds 2 say hi`: `A loop is already running; /loop stop ends it.`
10. [ ] `/clear`: `Started a new session; the last one is kept (tachi --resume lists it).` The countdown goes on. From now on
    `/tasks t1` answers `No task t1. /tasks lists them.`, a known limit.
11. [ ] Quick, as round 2 may be short: type `/clear` without Enter, and press Enter when `t2` appears. In red:
    `/clear waits until no subagent or command is running: t2 still running. /tasks stop stops them.`
12. [ ] Straight away `/loop stop`: `Loop round 2 of 3 (t2): stopped.` and `The loop was stopped.`
    If the round ended first, step 11's `/clear` simply works and you see only `The loop was stopped.`
13. [ ] **The model picks the wait, and leaves itself a note.** Only a real model can show this:

    `/loop --every 1m-3m --max-rounds 2 Choose the shortest wait and leave the note: the word is plum. If a note from the previous round is there, answer with its word.`

    `Loop: every 1m-3m, round 1 of 2 running.` The time of the `Waiting:` line is 1 minute after the round's start; 3 minutes if
    the model chose none. Round 2's answer (`/tasks` with the number in its line) says plum. Then `The loop finished: 2 of 2
    rounds.`
14. [ ] `/loop --every 3m --max-rounds 2 add a line saying goodbye to notes.txt`, and Ctrl-C at the question: the round's line ends
    in `stopped.`, then `The loop was stopped.`
15. [ ] `/exit`

## 5. A skill as the prompt, read again for each round

**2 requests** in steps 1 to 6, with two waits of 3 minutes, and about 7 in the rest.

```powershell
Start-Tachi @haiku --sandbox off --mode ask --classic
```

1. [ ] Type `/po`: the menu shows `/poem  Writes a short poem`. If not, the skill was not found. Clear the line with Ctrl-U.
2. [ ] `/loop --every 3m --max-rounds 3 /poem the sea`: round 1 runs as in part 4.
3. [ ] `/tasks t1`: a poem of two lines.
4. [ ] Change the skill during the wait, in a second PowerShell window:

   ```powershell
   $f = "$HOME\loop-try\.tachikoma\skills\poem\SKILL.md"
   (Get-Content $f) -replace "two-line", "six-line" | Set-Content -Encoding ascii $f
   ```

   After round 2, `/tasks t2`: a poem of six lines.
5. [ ] Delete the skill during the next wait, in the second window (it is only this folder's own trial skill):

   ```powershell
   Remove-Item -Recurse "$HOME\loop-try\.tachikoma\skills\poem"
   ```

   At round 3's time, in red `A loop's prompt cannot be a command (/poem).`, then
   `Round 3 sent no request to a model, so the loop stopped: rounds like it would repeat without using up any limit.`
6. [ ] A skill with a command of its own: `/loop --every 3m --max-rounds 3 /list-files`
   In red: `● t3: /list-files was not run: it has commands, and this loop's rounds cannot run commands, as the sandbox is off.`,
   then `The loop ended: round 1's skill did not run.` No request is sent.
7. [ ] A skill that names a model of its own. The question must name the round: `/loop --every 3m --max-rounds 1 /other`
   Before it runs: the round's `t` number, then ``This skill runs on `ollama:any-name`, which will be sent the skill's filled-in
   text and its commands' output, not the conversation. Go ahead? [y/n]``. That model is a made-up one, so press `n`. The next line
   ends in `stays on anthropic:claude-haiku-5-5: you said no to ollama:any-name.`, and the loop in `The loop finished: 1 of 1 rounds.`
8. [ ] A skill that reads a file of its own: `/loop --every 3m --max-rounds 1 /word`. `/tasks` with the number in the round's
   line: plum.
9. [ ] A skill that works in a subagent of its own: `/loop --every 3m --max-rounds 1 /fork`. In `ask` mode it asks **twice** about
   one file, a known limit: first a merge that ends in `'s copy: 1 file?`, then one into `your project`. Press `y` both times.
   `Get-Content forked.txt` in the second window: `fork`.
10. [ ] `/exit`

## 6. In the sandbox, with real Docker

Docker Desktop must be running, and `docker image ls tachikoma-sandbox` must list the image. If it does not, leave this
part out, or build the image with `Start-Tachi sandbox build`, which asks first and downloads.

**Your own containers are not touched.** Every start with the sandbox on removes containers that a Tachikoma which is no longer
running left behind, known by Tachikoma's own labels, as earlier releases did. Look before and after if you like: `docker ps -a`.

Your folder is not touched either until you apply the changes at the end. **About 8 requests.**

```powershell
Start-Tachi @haiku --sandbox copy --mode ask --max-cost 0.50 --classic
```

1. [ ] `/loop --until "test -f done.txt" --max-rounds 3 Create the file done.txt with the word done in it.` Press `y` at the
   question. The check runs in the container: `Round 1 of 3: the check passed.`
2. [ ] A skill with a command, which can run here: `/loop --every 3m --max-rounds 1 /list-files`. The line about commands does **not**
   come this time. `Allow t1 (loop round 1) to run for /list-files: dir? [y/n]`: press `y`. `/tasks t1` says what the files are.
3. [ ] `/loop --every 3m --max-rounds 1 /word`, then `/tasks t2`: plum, though the skill's folder is not in the container.
4. [ ] **Leaving during a check in the container.** `/loop --until "sleep 300" --max-rounds 1 say hello`, and `/exit` at `Running the
   check`. The window does not wait for the 300 seconds. In a sandbox copy it says `Stopping the box...` first, and `The loop ended: the
   window is closing.` only once the review of step 5 is over, under its line.
5. [ ] The review opens, with `done.txt` in its list. Press `l`: `The copy is kept; tachi review` with its name and `opens it again.`
   `Test-Path done.txt` says `False`.
6. [ ] `docker ps -a --filter label=tachikoma.session` lists nothing of this window.
7. [ ] **Leaving during a round.** Start the window with the same line again, then
   `/loop --every 3m --max-rounds 2 tell a 1500-word story about a lighthouse in your answer, without writing a file`, and `/exit`
   while it is written. The window closes, and step 6's command again lists nothing of it.

## 7. Changing models and limits during a loop

A dollar limit never runs out on a free model on this computer, so the window refuses to switch to one when dollars are the loop's
only limit. No Ollama is needed but for step 9; `ollama:any-name` is a made-up name. Do not send a message while it is the lead.
**One short request every 3 minutes, and about 3 more, one or two of them stories.**

```powershell
Start-Tachi @haiku --sandbox off --mode ask --classic
```

1. [ ] `hello there`, and wait for the answer.
2. [ ] `/lead ollama:any-name`: `lead is now ollama:any-name` (no loop runs, so it is allowed).
3. [ ] `/clear`, then `/lead anthropic:claude-haiku-5-5`: `lead is now anthropic:claude-haiku-5-5`
4. [ ] `/budget cost 1`: `Cost limit set to $1.00.` Then `/loop --every 3m say hello`: `Loop: every 3m, round 1 running.`, with the
   line about commands under it. **This loop goes on until step 10.**
5. [ ] `/lead ollama:any-name`, in red: `ollama:any-name was not made the lead: it runs on this computer and costs nothing, and the
   running loop's only limit is the cost limit. Set another limit first, or /loop stop.` The bottom line still shows Haiku.
6. [ ] **This step edits your own settings file and undoes it. Skip it if you do not want that.** Type `/settings`. If the file already
   has a `"fallback"` line, close it and go to step 7. Otherwise add this right after the first `{`:
   `"fallback": "ollama:any-name",`. If nothing but `}` follows, leave out the comma at the end. Save and close. In red:
   `settings.json: "fallback": ollama:any-name runs on this computer and costs nothing, and the running loop's only limit is the
   cost limit; it stays off.`
   Then `/settings` again, take out exactly what you added, save and close: `fallback is now off (from settings.json)`. Do not leave
   the line in.
7. [ ] In a wait between rounds, `/resume`, and Enter on `hello there`: `Resumed: hello there.`, then step 5's sentence in grey. The
   lead is still Haiku.
8. [ ] `/budget time 1h`: `Time limit set to 1h (working time).` Then `/lead ollama:any-name`: `lead is now ollama:any-name`
   Then `/budget time off`, in red: `The time limit was not removed: the running loop would be left with the cost limit alone, which
   never runs out on ollama:any-name, a model on this computer. Set another limit first, or /loop stop.`
   Then `/lead anthropic:claude-haiku-5-5`, and `/budget time off`: `Time limit removed.`
9. [ ] Only with Ollama running: `/model`, pick an Ollama model, Enter: step 5's sentence with that model's name.
10. [ ] `/loop stop`: `The loop was stopped.` Copy `/lead ollama:any-name`, then start
    `/loop --until "sleep 60" tell a 1500-word story about a lighthouse in your answer, without writing a file`
11. [ ] Paste the copied line, with Enter, as soon as `Working` shows. It waits above the prompt box. When the story ends, step 5's
    sentence comes, then `Running the check`. While that shows, paste the line again: it waits. Then `The loop is done: the check
    passed.` and `lead is now ollama:any-name`, as the loop is over. If the story was over before your first paste, there is no
    refusal: type `/lead anthropic:claude-haiku-5-5` once the loop is done and start step 10's loop again.
12. [ ] A loop is not started either with such a lead and the cost limit alone. `/loop --every 3m say hello`, in red:
    `The cost limit alone is no limit for a loop: ollama:any-name runs on this computer and costs nothing, so the cost limit never
    runs out. Add a time, request or rounds limit.`
13. [ ] `/exit`

## 8. A time limit that comes before the next round

**1 request, about 3 minutes.** This needs `--time-counts wall`, which counts all the time since the start; otherwise the waits do not
count and the line never comes. Type steps 1 and 2 at once, as the 3 minutes have begun with the start.

```powershell
Start-Tachi @haiku --sandbox off --mode ask --classic --time-counts wall
```

1. [ ] `/budget time 3m`: `Time limit set to 3m (wall-clock time).`
2. [ ] `/loop --every 10m say hello`. After the round: `Waiting: the time limit runs out at`, the date and time, and `before round 2
   would start.`
3. [ ] `/budget time off`, in red: `The time limit was not removed: the running loop would have no limit left. Set another limit first,
   or /loop stop.`
4. [ ] At that time: `The time limit ran out: 3m of 3m (wall-clock time). Raise it with /budget to go on.`, then `The loop ended: a
   limit ran out.` Then `/exit`.

## 9. Loops from PowerShell: what you have not tried

**About 9 requests.** Step 3 needs Docker, as part 6 does; the others do not.

1. [ ] No limit is refused, and nothing is sent: `Start-Tachi @haiku -p hi --every 1m; $LASTEXITCODE`
   `A loop needs a limit: add --max-rounds, --max-time, --max-requests or --max-cost.` and `1`.
2. [ ] Dollars alone with a model on this computer too. No Ollama is needed:

   ```powershell
   Start-Tachi --lead ollama:any-name --no-memory --sandbox off -p hi --until "node check.js" --max-cost 1; $LASTEXITCODE
   ```

   `--max-cost alone is no limit for a loop: ollama:any-name runs on this computer and costs nothing, so the cost limit never runs
   out. Add a time, request or rounds limit.` and `1`.
3. [ ] **With nothing named, each round works in a copy of its own:**

   ```powershell
   Start-Tachi @haiku -p "write the word hello in the file night.txt" --every 1m --max-rounds 2 --max-cost 0.50; $LASTEXITCODE
   ```

   Twice `Copying`, `Starting the sandbox...` and `Changes kept for review: tachi review` with a name; between them `Round 1 of 2:
   finished.` and the waiting line; at the end `The loop finished: 2 of 2 rounds.` and `0`. `Test-Path night.txt` says `False`, and
   `Start-Tachi review` lists both copies. (If your settings file has a `sandbox` or `mode` of its own, that one counts, and this step may
   differ.)
4. [ ] **Ctrl-C in a long check, and the time used is kept:**

   ```powershell
   Start-Tachi @haiku --sandbox off --mode auto -p "say hello" --until "sleep 60" --max-rounds 3 --max-time 10m
   ```

   About 20 seconds after the answer, Ctrl-C. `This loop did not finish. Carry it on with: tachi loop resume` and an id. (The prompt
   may come back a moment before that line.) From here on `<id>` stands for it.
5. [ ] `Start-Tachi loop`: the loop, with `until "sleep 60"`, `round 1 of 3` and `stopped`.
6. [ ] How much time has it used? A limit that is too low tells, and starts nothing: `Start-Tachi loop resume <id> --max-time 1s`
   `Loop <id> has no time left (` and the time used, such as `22s of 1s`. Note the figure.
7. [ ] `Start-Tachi loop resume <id>`, and Ctrl-C in the check again. Then step 6's line once more: the figure has grown by that run,
   not started again, and the time in which nothing ran is not in it.
8. [ ] `Start-Tachi loop resume <id>`, and leave it alone: `Carrying on loop`, then `Round 1 of 3: the check passed.` Then
   `Start-Tachi loop`: `No unfinished loops in this folder.` (If you did part 10 or 11 first, their loops `closed` and `held` may still be
   listed.)

## 10. Loops that are cut off

Two PowerShell windows, both with the block of "Before you start", step 3. **About 8 requests, three of them stories.** Step 1 needs
Docker.

1. [ ] **A closed terminal.** In the second window:

   ```powershell
   Start-Tachi @haiku --sandbox copy -n closed -p "tell a 1500-word story about a lighthouse in your answer, without writing a file" --every 1h --max-rounds 2 --max-cost 0.50
   ```

   A few seconds after the line that begins with `Sandbox: copy of`, close that window with its X. In the first window, half a minute
   later: `docker ps -a --filter label=tachikoma.session` lists nothing of it, and this lists no program with `-n closed`:

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*dist\cli.js*' } | Format-List ProcessId, CommandLine
   ```
2. [ ] `Start-Tachi loop`: a row with `(closed)`, `round 1 of 2` and `stopped`. Tell me if it says `cut off`: then Windows ended it
   before it could write that down. It can be carried on either way. This loop stays in the list until "Cleaning up".
3. [ ] **A round that is ended from outside.** In a new second window:

   ```powershell
   Start-Tachi @haiku --sandbox off --mode auto -p "tell a 1500-word story about a lighthouse in your answer, without writing a file" --every 1h --max-rounds 1
   ```

   At once, in the first window, find the round's own program. Its line holds `--print=`; the loop's holds `-p`:

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*dist\cli.js*--print=*' } | Format-List ProcessId, CommandLine
   ```

   It must list exactly one, with the story in its line. **End that one alone:** `Stop-Process -Id <ProcessId>`
   (or end it by that number in Task Manager). If the story was finished first, start the step again.
4. [ ] In the second window: `Round 1 ended without a result, so the loop stopped: it may have been killed, or its record could not be
   written. What it spent is counted.`, then `This loop did not finish. Carry it on with: tachi loop resume` and an id.
5. [ ] `Start-Tachi loop resume <id>`: `Carrying on loop`, the story, `Round 1 of 1: finished.` and `The loop finished: 1 of 1 rounds.`
6. [ ] **A window that is ended from outside, at a merge question.** In the second window:

   ```powershell
   Start-Tachi @haiku --sandbox off --mode ask --classic
   ```

   `hello there`, and wait for the answer. Then `/loop --every 3m --max-rounds 2 add a line saying goodbye to notes.txt`. Leave the
   merge question unanswered, and find this window's program from the first window:

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*dist\cli.js*--classic*' } | Format-List ProcessId, CommandLine
   ```

   With no other Tachikoma window open it lists exactly one. **End that one alone:** `Stop-Process -Id <ProcessId>`. Close the second
   window, as its screen is left half drawn.
7. [ ] In the first window `Start-Tachi @haiku --sandbox off --mode ask --classic -c`: `Resumed: hello there.` The loop is gone, as loops
   of the window are not saved: `/loop` says `No loop is running.` Then `/exit`.
8. [ ] The round's change is not lost and not merged: `Start-Tachi review` has a row with `t1 (loop round 1)` and `1 change`.

## 11. Two terminals and one loop

Two PowerShell windows as in part 10, and Docker. **2 requests, about 5 minutes for step 7.**

1. [ ] In the second window:

   ```powershell
   Start-Tachi @haiku --sandbox copy -n held -p "say hello" --until "sleep 300" --max-rounds 1 --max-time 20m
   ```

   Wait for the model's answer, then do steps 2 to 5 in the first window.
2. [ ] `Start-Tachi loop`: a row with `(held)` and `in use by process`, a number and `(a running loop)`.
3. [ ] `Start-Tachi loop resume held`: `Loop`, its id, and `is in use by process` with the same.
4. [ ] `Start-Tachi review`: a row that ends in `in use: a loop's copy`. `Start-Tachi review` with that row's name: `is the copy of a loop
   that is in use by process`, the number, `(a running loop); try again when it has ended.`
5. [ ] `Start-Tachi @haiku --sandbox off -r held`: `That session belongs to a loop that is in use by process`, the number and
   `(a running loop).` It opens nothing.
6. [ ] Ctrl-C in the second window. `Changes kept for review: tachi review` with a name, then `This loop did not finish.` and how to carry
   it on.
7. [ ] **Docker cannot be reached.** Do not stop Docker for this, as that would stop your own containers too. In the second window, tell
   this one window of a Docker that is not there:

   ```powershell
   $env:DOCKER_HOST = "npipe:////./pipe/no-docker-here"
   Start-Tachi loop resume held; $LASTEXITCODE
   ```

   `The sandbox needs Docker, which is not running. Start Docker, then launch again.` and `1`. Then put it back and try again; the copy
   was kept:

   ```powershell
   Remove-Item Env:DOCKER_HOST
   Start-Tachi loop resume held
   ```

   `Sandbox: the loop's kept copy of`, `Carrying on loop`, and after 5 minutes `Round 1 of 1: the check passed.` (If you have a
   `DOCKER_HOST` of your own, leave step 7 out.)

## 12. A PC that sleeps

**3 requests.** Save your work first: everything else on the PC sleeps too. Leave this out while something else must go on running.

```powershell
Start-Tachi @haiku --sandbox off --mode ask --classic --time-counts wall
```

1. [ ] `/loop --every 5m --max-rounds 2 say hello`. At `Waiting: round 2 starts at`, put the PC to sleep (Start, Power, Sleep), and wake it
   some minutes after that time. Round 2 starts by itself within about a minute.
2. [ ] `/budget time 1h`, then `/budget` to see the time used so far. Set the limit 5 minutes above it, such as `/budget time 20m`. Then
   `/loop --every 30m --max-rounds 2 say hello`, and at the waiting line let the PC sleep until after that time. Within about a minute of
   waking: `The time limit ran out:`, then `The loop ended: a limit ran out.` Then `/exit`.

## 13. Rare: Ollama and long-term memory

1. [ ] **Only with Ollama installed and running,** and by your own rule for local models: nothing else heavy running, and Ctrl-C at once if
   free memory gets low. With one of your models in place of `<model>`:

   ```powershell
   Start-Tachi --lead ollama:<model> --no-memory --sandbox off --mode ask --classic
   ```

   `/loop --every 3m --max-rounds 2 say hello` runs to `The loop finished: 2 of 2 rounds.` It costs nothing. `/exit`.
2. [ ] **Only with long-term memory set up.** This trial's few words are then saved in your memory, so leave the step out if you do not want
   that. Start as in part 4, but with the two models written out and without `--no-memory`:

   ```powershell
   Start-Tachi --lead anthropic:claude-haiku-5-5 --worker anthropic:claude-haiku-5-5 --sandbox off --mode ask --classic
   ```

   `/loop --every 3m --max-rounds 2 say hello`, and `/exit` in the wait: `The loop ended: the window is closing.` The program ends a
   little later than without memory. Note about how long it took.
3. [ ] **What it cost, compared with Anthropic's own figure.** `/budget` rounds to whole cents, so take a part you do in one sitting, such as
   part 4, with nothing else using the key. Note the usage page's figure before it, and `/budget`'s `Cost:` line before its `/exit`. Then look
   at the usage page again: the difference should be about the same.

## Known limits a tester should know

These are in the README, under "Loops" and "Loops' limits". A step that runs into one of them has not found a bug.

- **A `/budget` change waits** while a loop until a command passes is working: typed during its turn until that turn ends, typed during its
  check until after the next turn. `/loop stop` or Esc stops the spending at once.
- **In `ask` mode a round's question waits for you** with no time limit, and the next round waits too.
- **A check has no time limit of its own.** A command that never ends holds the loop until you stop it.
- **A loop started with `/loop` is not saved.** Closing the window ends it, and `tachi loop` does not list it.
- **A no at a merge question, a stopped round and a failed one each keep a copy,** which stays until you review or discard it.
- **`/exit` typed while the model answers your own message** waits for that answer. Esc first makes it quick.

## Cleaning up

1. [ ] `Start-Tachi review` lists the copies these trials left. Discard only rows with your `loop-try` folder in them, one by one:
   `Start-Tachi review <name> --discard`, then `y`. `<name>` is the row's first word only, such as `<long id>/t2`, without the part in
   brackets. For the loop `closed` of part 10 and, if you did not finish it, `held` of part 11, `Start-Tachi loop` still shows a row;
   it goes by itself after 30 days without a change.
2. [ ] `docker ps -a --filter label=tachikoma.session` lists nothing with every Tachikoma window closed.
3. [ ] If you did part 7, step 6: your settings file has no `ollama:any-name` in it any more.
4. [ ] The scratch folder can go. Only trial files are in it. Close every other PowerShell window you used for this list first.

   ```powershell
   Set-Location $HOME
   Remove-Item -Recurse "$HOME\loop-try"
   ```

The trials' conversations stay among the saved sessions of that folder, and go after 30 days as any do.

## What nobody here can check

Nothing of `/loop` in the window was ever run on Linux or macOS. For somebody who has one, with a scratch folder and a key set in their own
shell, on a checkout of this release:

- [ ] **Linux and macOS:** parts 1 to 5, with `tachi` in place of `Start-Tachi`. The check runs in `sh` there, so part 3's step 7 needs
  `--until "test -f key.txt"`, and part 5's step 6 has `ls` in place of `dir`. No automatic job on GitHub runs the window's loop tests on
  either system, and there is no job for macOS at all.
- [ ] **Linux:** part 6 with `--sandbox live`. On an ordinary Windows or macOS folder that is refused (`Live link is refused: this folder
  ignores letter case`), so a loop in a live link with real Docker has never run. With `live` the files change in the folder itself, and
  step 5's review does not come.
- [ ] **Linux and macOS:** closing the terminal in part 10, which tells a program in another way there than on Windows.
- [ ] **Any system:** a skill in a network folder or a synchronised one, looped as in part 5.

## What to tell me

For parts 1 and 2: that they were right, or the step that was not and what you saw. For the others: the numbers of the steps that
differed, with the words on the screen, and what you left out. A step with "note" in it asks for that figure.
