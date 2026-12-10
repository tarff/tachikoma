# Release 12a checklist: spending limits, for you to run

Every check here is for you to run in your own Windows PowerShell 5.1 window, on this PC. No builder ran any of
them: they need a real model, a real terminal window, or your own eyes on the screen. Each flag, command and line
below was checked against the README and the source (`src/core/budgetText.ts` holds the lines) before it was written
down, so what you see should match the quoted lines exactly, apart from the figures, which depend on your run.

Where a step says `tachi`, run Tachikoma as you usually do (`node dist\cli.js` from this folder works too). Every
launch below names its lead with `--lead`, so your settings file's `"lead"` does not matter. The checks use Claude
Haiku 5.5, which has a price, and two use Claude Sonnet 5.5. Most launches set a request limit or a short time
limit, so they can make only a few model requests. The others send one short prompt or none, apart from section 7,
which spends real money on purpose and says up front how much it can spend.

**What these runs leave behind.** Every window and `-p` run here is saved as a session, as any run is, in
Tachikoma's own data folder, never in the project (README, "Saved sessions"):
`%LOCALAPPDATA%\tachikoma\sessions\<hash>\<id>.jsonl`, where `<hash>` stands for the folder the run was started in.
A launch deletes sessions left unchanged for 30 days (the `cleanupPeriodDays` setting). To list the newest, the ones
these checks made among them:

```
Get-ChildItem "$env:LOCALAPPDATA\tachikoma\sessions" -Recurse -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 30 LastWriteTime, FullName
```

To remove one sooner, close every Tachikoma first, then delete its `<id>.jsonl` and, if there is one, the `<id>`
folder beside it (its pictures and subagents' work). The checks that fail on purpose may also add lines to the
project's error log, `%LOCALAPPDATA%\tachikoma\errors\<hash>.jsonl` (`/errors` summarises it). If long-term memory
is on, the conversations are saved to your memory palace too; add `--no-memory` to a launch to keep that launch out.

Two kinds of item:
- **Checks** (sections 1 to 10): what the feature does. If what you see differs, it is a bug.
- **Quick looks** (sections 11 to 14): what the model is told. The tests of steps 25 and 26 prove where those lines
  go; these only show one run of a real model reading them, so a model that words its answer differently is not a
  failure.

## Before you start

1. In this folder, on the `release-12a` branch, build Tachikoma (this fetches nothing):

   ```
   npm run build
   ```

2. Load your Anthropic key into this window the way you usually do, so `$env:ANTHROPIC_API_KEY` is set.
3. If your settings file (`~\.tachikoma\settings.json`) has a `"status"` list, add `"cost"`, `"requests"` and
   `"time"` to it for these checks, or the status line will not show them. With no `"status"` list, every part is
   shown.
4. No Docker is needed: nothing here uses the sandbox.

## 1. A launch with each flag

1. `tachi --lead anthropic:claude-haiku-5-5 --max-requests 5`
   The status line shows `0 of 5 requests`. Type `/budget`. Three grey lines:
   ```
   Time: <1m, no limit (working time)
   Requests: 0 of 5, 5 left
   Cost: $0.00 confirmed, no limit
   ```
   Type `/exit`.
2. `tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50`
   The status line's cost reads `$0.00 of $0.50`. Ask `Say hello.` After the answer it reads a few cents at most,
   such as `$0.01 of $0.50`. Type `/exit`.
3. `tachi --lead anthropic:claude-haiku-5-5 --max-time 90s`
   The status line's time reads `⏱ <1s of 1m30s`. While nothing runs it does not move: working time counts only
   while Tachikoma works. Ask `Say hello.` and watch it count seconds during the turn, then stop once the answer is
   in. `/budget`'s first line reads `Time: <seconds> of 1m30s, <what is left> left (working time)`. Type `/exit`.
4. `tachi --lead anthropic:claude-haiku-5-5 --max-time 10m --time-counts wall`
   `/budget`'s first line ends `(wall-clock time)`. Wait a minute or more doing nothing and type `/budget` again:
   the time used has grown, as wall-clock time counts waiting too (shown to the minute, as 10m is a whole number
   of minutes). Type `/exit`.

## 2. A bad flag

Run each line, then `$LASTEXITCODE`. Each prints one line and exits with 1, opening no window:

```
tachi --lead anthropic:claude-haiku-5-5 --max-time 5x; $LASTEXITCODE
tachi --lead anthropic:claude-haiku-5-5 --max-requests 0; $LASTEXITCODE
tachi --lead anthropic:claude-haiku-5-5 --max-cost 0; $LASTEXITCODE
tachi --lead anthropic:claude-haiku-5-5 --time-counts sometimes; $LASTEXITCODE
```

The four lines:
- `--max-time must be a time such as 90s, 30m, 1h or 1h30m (got "5x")`
- `--max-requests must be a whole number from 1 (got "0")`
- `--max-cost must be a number of US dollars above 0, such as 2 or 0.50 (got "0")`
- `--time-counts must be one of: working, wall (got "sometimes")`

## 3. `--max-cost` alone with a model that has no price

`anthropic:claude-opus-4-1` is used here only because it is not in Tachikoma's price list. Nothing is sent to it.

```
tachi --lead anthropic:claude-opus-4-1 --max-cost 1; $LASTEXITCODE
```

It prints `--max-cost needs --max-time or --max-requests as well: anthropic:claude-opus-4-1 has no price, so what
it spends cannot be counted.` and `1`. With a request limit as well, the same launch opens the window:

```
tachi --lead anthropic:claude-opus-4-1 --max-cost 1 --max-requests 3
```

Type `/exit` without sending anything.

## 4. `/budget` alone and each change

Start `tachi --lead anthropic:claude-haiku-5-5 --worker anthropic:claude-opus-4-1`. (The worker is the model
subagents would use; it is there only because it has no price. Send no prompt in this section.) Type each line and
check what it says. Grey lines are changes made; red ones are refusals.

| You type | It says |
|---|---|
| `/budget` | the three lines, each with `no limit` |
| `/budget cost 3` | red: `The cost limit was not set: anthropic:claude-opus-4-1 has no price, so a cost limit needs a time or request limit as well. Set one first with /budget time or /budget requests.` |
| `/budget requests 100` | `Request limit set to 100.` |
| `/budget cost 3` | `Cost limit set to $3.00.` |
| `/budget requests off` | red: `The request limit was not removed: anthropic:claude-opus-4-1 has no price, so the cost limit needs a time or request limit as well.` |
| `/budget time 45m` | `Time limit set to 45m (working time).` |
| `/budget cost off` | `Cost limit removed.` |
| `/budget requests off` | `Request limit removed.` |
| `/budget time off` | `Time limit removed.` |
| `/budget time 5x` | red: `/budget time must be a time such as 90s, 30m, 1h or 1h30m (got "5x")` |
| `/budget money 3` | red: `Usage: /budget, /budget time <time\|off>, /budget requests <n\|off>, /budget cost <dollars\|off>` |
| `/budget` | the three lines again, each with `no limit` |

Type `/exit`.

## 5. The requests part's colours, a prompt refused at the limit, and the same prompt sent after raising it

1. `tachi --lead anthropic:claude-haiku-5-5 --max-requests 5`
2. Ask `Say hello.` four times, one at a time. Each answer takes one request. After the fourth the status line
   reads `4 of 5 requests` in the warning colour (yellow).
3. Ask `Say hello.` once more. It reads `5 of 5 requests` in the error colour (red). No red line yet: using the
   last request is not running out.
4. Type `Say goodbye.` and press Enter. It is refused with a red line, `The request limit ran out: 5 of 5 requests.
   Raise it with /budget to go on.`, and `Say goodbye.` comes back into the prompt.
5. Press Ctrl+S to put the words aside, type `/budget requests 10`, press Enter: `Request limit set to 10.` The
   part reads `5 of 10 requests`, no longer coloured.
6. Press Ctrl+S to bring `Say goodbye.` back, press Enter. It is answered. Type `/exit`.

## 6. The time part's colours, at wall-clock time

1. `tachi --lead anthropic:claude-haiku-5-5 --max-time 1m30s --time-counts wall`
2. Do nothing. The time part counts seconds from launch, `⏱ <1s of 1m30s` and on. From `⏱ 1m12s of 1m30s` (80%
   of the limit) it is yellow; at `⏱ 1m30s of 1m30s` it turns red. Nothing else is said, as nothing was running.
3. Ask `Say hello.` It is refused with `The time limit ran out: <time used> of 1m30s (wall-clock time). Raise it
   with /budget to go on.`, the time used being the time since launch when you asked, and your words come back.
   Type `/exit`.

## 7. The cost part's colours (this one spends real money)

The cost part changes colour only with dollars really spent, so this check makes paid requests. It runs on Claude
Sonnet 5.5 with `--max-cost 0.30`, so it can spend at most about 30 cents on your Anthropic key, plus what a request
already on its way when the limit runs out may still cost (README, "Spending limits' limits"). What the reading
below costs was not measured beforehand; the limit is what bounds it.

1. `tachi --lead anthropic:claude-sonnet-5-5 --max-cost 0.30`
   The cost part reads `$0.00 of $0.30`, in green, the cost part's usual colour.
2. Ask: `Read the first 2000 lines of README.md with your file tool, then list its second-level headings.` When the
   answer is in, note the cost part's figure, for example `$0.12 of $0.30`. If it is under `$0.05`, ask `Now read the
   rest of README.md and list its remaining second-level headings.` and note the figure again. (If the limit runs
   out on the way, the part turns red with the limit's red line, which already shows the error colour; type
   `/budget cost 0.60` and go on.)
3. **The warning colour.** Type `/budget cost` followed by the figure you noted plus 0.006: for `$0.12`,
   `/budget cost 0.126`. It says `Cost limit set to $0.13.`, and the part reads `$0.12 of $0.13` in yellow. (The
   figure on screen is rounded to the cent, so the real one is up to half a cent either side of it. From $0.05 up,
   a limit 0.006 above the figure always puts the real spend between 80% and 100% of it.)
4. **The error colour.** Type `/budget cost` followed by the figure minus 0.006: for `$0.12`, `/budget cost 0.114`.
   It says `Cost limit set to $0.11.`, then a red line `The cost limit ran out: $0.12 of $0.11. Raise it with
   /budget to go on.`, and the part turns red. Type `/exit`.

## 8. A background command ending while the requests are used up

1. `tachi --lead anthropic:claude-haiku-5-5 --max-requests 2`
2. Ask: `Use the shell tool to run Start-Sleep -Seconds 30; Write-Output finished in the background, then reply
   with the single word started.` Allow the command when asked. That takes both requests: the one that starts the
   command and the one that says `started`. The part reads `2 of 2 requests`.
   (If the model needs a third request, a red line says the request limit ran out. That is fine; go on.)
3. Wait until the command has ended (about 30 seconds; the status line's count of running commands goes). No turn
   starts and nothing is said: the command's news waits.
4. Type `/budget requests 5`. It says `Request limit set to 5.`, then a turn starts by itself, and the model's
   reply says the command ended and printed `finished`. Type `/exit`.

## 9. Ctrl-C with background work running

1. `tachi --lead anthropic:claude-haiku-5-5 --max-requests 20`
2. Ask: `Use the shell tool to run Start-Sleep -Seconds 120 in the background. Then read README.md and summarise
   it in five paragraphs.` Allow the command when asked.
3. While the model is still working on the summary, press Ctrl-C once. The turn stops.
4. Type `/tasks`. The background command is still listed as running: Ctrl-C stops only the turn, as before. Type
   `/tasks stop` to stop it, then `/exit`.

## 10. `-p`: exit 0 on the last allowed request, exit 3 when stopped

1. Finished on its one request:
   ```
   tachi --lead anthropic:claude-haiku-5-5 --max-requests 1 -p "Reply with the single word ok."; $LASTEXITCODE
   ```
   It prints `ok` and `0`, and no line about a limit.
2. Stopped: the second request is refused.
   ```
   tachi --lead anthropic:claude-haiku-5-5 --max-requests 1 -p "Read package.json with your file tool, then tell me its name field."; $LASTEXITCODE
   ```
   Standard error shows `The request limit ran out: 1 of 1 requests.`, then three lines starting `Time:`,
   `Requests: 1 of 1, 0 left` and `Cost:`; the last line is `3`. (If the model answered without reading the file,
   it needed only one request and the run exits 0; run it again.)
3. The same two with `--json`:
   ```
   tachi --lead anthropic:claude-haiku-5-5 --max-requests 1 --json -p "Reply with the single word ok."; $LASTEXITCODE
   tachi --lead anthropic:claude-haiku-5-5 --max-requests 1 --json -p "Read package.json with your file tool, then tell me its name field."; $LASTEXITCODE
   ```
   The first ends `0` with no `limit` event. The second has the line
   `{"event":"limit","data":{"limit":"requests","used":1,"max":1}}` among the JSON lines, the same limit line and
   three lines on standard error, and ends `3`.

## 11. Quick look: what the model has been told of its limits

1. `tachi --lead anthropic:claude-haiku-5-5 --max-requests 10`
2. Ask: `What limits on this session have you been told about, with their figures? Answer only from what you were
   told, without using any tools.`
3. It should say it has a limit of 10 model requests and roughly how many are used or left. Then type `/budget`:
   its `Requests:` line counts this answer too, so the model's figure is expected to be one request behind, not to
   match it exactly. A request limit is used here because its count does not move while you type, as time does.
   Type `/exit`.

## 12. Quick look: Claude Sonnet 5.5 with a limit set, in a window

1. `tachi --lead anthropic:claude-sonnet-5-5 --max-requests 15`
2. Ask: `Read package.json and the first 20 lines of README.md, then tell me the project's name and the README's
   first heading.`
3. It should read both files over several tool calls and answer, without questioning whether your request really
   came from you. This shows only that nothing went wrong in this one run; it does not settle Anthropic's warning
   about that model. Type `/exit`.

## 13. Quick look: a `-p` run choosing for itself

```
tachi --lead anthropic:claude-haiku-5-5 --max-requests 3 -p "Write me a four-line poem about my favourite city."
```

It cannot ask which city. It should choose one and say in its reply which one it chose.

## 14. Quick look: a background command outlasting its timeout in a `-p` run

This one runs in `auto` mode, because `-p` in `ask` mode refuses shell commands. **Auto mode lets reads and edits
inside the project run without asking, and its judge (the lead's model, unless your settings set `"judge"`) decides everything else, shell
commands included; a dangerous command is refused.** So this check runs in a new, empty folder made for it, not in
this repository, and the folder is removed at the end. The 60 seconds and the 5000 milliseconds are fixtures for
this check only.

From this repository's folder, paste the whole block below at once. It notes where this repository is, then makes
the empty folder, runs the check there, comes back and removes the folder. It runs nothing if the folder already
exists or cannot be made: it says so instead, and then you look inside that folder and remove it yourself before
pasting the block again.

```
$repo = (Get-Location).Path
$scratch = Join-Path $env:TEMP "release-12a-checklist-run"
if (Test-Path -LiteralPath $scratch) {
  "$scratch already exists: look inside it and remove it yourself first. Nothing was run."
} else {
  $made = New-Item -ItemType Directory -Path $scratch -ErrorAction SilentlyContinue
  if (-not $made) {
    "$scratch could not be made. Nothing was run."
  } else {
    Set-Location -LiteralPath $scratch
    node "$repo\dist\cli.js" --lead anthropic:claude-haiku-5-5 --mode auto --max-requests 8 -p "Use the shell tool to start Start-Sleep -Seconds 60 in the background, with background set to true and timeout set to 5000. Then reply that it started. When you are later told the command has ended, quote word for word what you were told."
    Set-Location -LiteralPath $repo
    Remove-Item -LiteralPath $scratch -Recurse -Force
  }
}
```

After about 5 seconds the model is told that the command was stopped, and its last reply quotes
`Background command "<the command>" was stopped after reaching its background time limit`, the README's words for
it (under "Headless runs", the bullet that begins "Background commands:"). If the judge refuses the command, the
check could not be made; run it again.

## What to tell me

For each numbered section: what you saw, and anything that differed from what is written here. For the quick looks,
paste the model's answer.
