# Release 12b checklist: subagents that write, for you to run

Every check here is for you to run in your own Windows PowerShell 5.1 window, on this PC. No builder ran any of
them: they need a real model, a real terminal window, real Docker containers, or your own eyes on the screen. Each
flag, command and line below was looked up in the README and the source before it was written down (most of the
lines are in `src/core/writerText.ts`), so what you see should match the quoted lines, apart from names, ids, paths
and figures, which depend on your run.

## Read first: what no test has run

1. **The Linux-only tests have never run.** 21 tests of the executable bit, all in
   `tests/sandbox/mergeLinux.test.ts`, skip on Windows, which has no such bit. They run for the first time in the
   pull request's `linux-mode` job on GitHub (`.github/workflows/ci.yml`). Watch that job when the pull request is
   opened: a failure there is the first anyone will see of them.
2. **One combination no test runs, here or on GitHub:** a merge written through a real Docker box, cut short by a
   crash, and then put back by Tachikoma on your machine after the box is gone, **with the executable bit** on a
   file. It needs a folder that both the box and your machine can open and that keeps the bit on both sides. This PC
   has none (Windows keeps no executable bit), and the Linux job on GitHub runs no Docker. Each half is tested on its
   own: the box's write with the bit, here; your machine's put-back with the bit, in the Linux job; and the whole
   sequence without the bit, here. The whole sequence with the bit is not.
3. **Three big test files were not run whole on this PC:** `tests/cli.test.ts`, `tests/clilib.test.ts` and
   `tests/tui/app.test.tsx`, as you asked. During the build only their groups touching this release were run, by
   name. Their first whole run is the pull request's Windows job.
4. **Some new tests are slow-sensitive.** In the one local run of the rest of the suite, 32 tests in four new files
   (`tests/core/writers.test.ts`, `tests/sandbox/mergeRecover.test.ts`, `tests/sandbox/writerBox.test.ts`,
   `tests/sandbox/writerCopy.test.ts`) failed while many files ran at once, and all four files passed when each was
   run alone. Most of those failures were waits of one second that ran out. So the pull request's Windows job runs
   these four files in a step of their own, one file at a time; watch that step's times in its log.

## Known limits a tester should know

These are in the README; the headings say where. A check that runs into one of them has not found a bug.

- **A copy taken through a running box is slow:** Tachikoma's own folder took about 33 minutes through the box against
  74 s on this machine with no box ("Writing subagents' limits"). That is why every check here uses a small folder
  made for it.
- **A merge through a box is slower than on this machine:** 300 small files took 91.4 s through the box against 30.4 s
  with no box (one run each; the no-box merge took between 20.9 and 30.4 s in two runs) ("Writing subagents' limits").
- **Live link is refused on ordinary Windows folders,** which ignore letter case ("Live link or copy mode"). Section
  6 says how to try a writer in live link anyway, or to skip it.
- **Subagents nest one level:** a writer's own subagents cannot start more ("Known limits").
- **A project holding a relative link cannot be copied on Windows** without Developer Mode or administrator rights,
  so no writing subagent starts there ("Known limits"). The folder made below holds no link.
- **A merge waits only for Tachikoma's own writes:** your editor, or a command already running, can change a file
  between a merge's check and its write ("Known limits").
- **Closing the window while a merge is checked** waits for the one copy or `git merge-file` run under way, and a
  merge whose write hangs while the window closes keeps the terminal busy until Ctrl-C ("Writing subagents' limits").
- **A writer's container whose removal Docker cannot confirm** keeps its room counted for the rest of the session, so
  later writers can wait until stopped ("Writing subagents' limits").
- **Through a box, links are copied more strictly,** and a path part spelled `.git` or `.tachikoma` in any letter case
  is left out of a merge ("Writing subagents' limits").
- **`tachi review`'s rarer cases:** while a copy-mode session still runs, a writer's kept copy applies straight to
  your project; a copy whose changes are all git-ignored asks `Merge these 0 changes into <folder>? [y/n]` (see
  "`tachi review`'s limits").
- **In copy mode, a launch's recovery of a merge into the session's copy** does not take that copy's own lock, and
  empty session folders in `writers/` are not removed ("Writing subagents' limits"). Section 10 runs into this one.
- **After a crash during a merge,** Restore code may not know what some files last held, and asks about them first
  ("Rewinding's limits").
- **An MCP server added, removed or changed by a live edit** does not reach a writer already started ("MCP servers'
  limits").
- Two more, not in the README: one merge's wait for another's lock keys on the folder's spelling, so the same folder
  spelled two ways (letter case, a short name) is not seen as one there (nothing reaches that wait today); and a merge
  into a box was never checked with the executable bit (note 2 above).

## What these runs leave behind and what they cost

Every window and `-p` run here is saved as a session in Tachikoma's data folder, as any run is
(`%LOCALAPPDATA%\tachikoma\sessions\...`; README, "Saved sessions"). A writer's copy lives in the data folder too,
under `writers\`, and is removed after its merge; a kept one stays until `tachi review` merges or discards it. The
last section cleans up. Every launch uses Claude Haiku 5.5 (`anthropic:claude-haiku-5-5`), which has a price, with
`--max-cost 0.50` so a launch can spend at most about 50 cents; that figure only bounds a check, it is not tuned. If
long-term memory is on, add `--no-memory` to each launch to keep these runs out of your memory palace.

## Before you start

1. In this repository's folder, on the `release-12b` branch, build Tachikoma (this fetches nothing):

   ```
   npm run build
   ```

2. Load your Anthropic key into this window the way you usually do, so `$env:ANTHROPIC_API_KEY` is set.
3. Start Docker Desktop. Check that the sandbox's image is already here (nothing is downloaded or built by this
   checklist; if it prints `No such image`, skip sections 5 to 11 and tell me):

   ```
   docker image inspect --format '{{.Id}}' tachikoma-sandbox:5879e9863c31
   docker ps -q --filter label=tachikoma.session
   ```

   The first prints `sha256:` and 64 hex characters. The second should print nothing: no other Tachikoma session
   with the sandbox is running. Close any that is before going on, as sections 7 to 9 find containers by their labels.
4. Still in this repository's folder, paste this whole block. It notes where the repository is, defines
   `Start-Tachi` (Tachikoma from this build) and `Reset-Scratch`, and makes a small git project in your temp folder
   to run the checks in. It makes nothing if that folder already exists; it says so instead, and you look inside it
   and remove it yourself before pasting again.

   ```
   $repo = (Get-Location).Path
   function Start-Tachi { node "$repo\dist\cli.js" @args }
   $scratch = Join-Path $env:TEMP 'release-12b-checklist'
   function Reset-Scratch {
     if ($scratch -notlike '*\release-12b-checklist') { 'Paste the set-up block first: $scratch is not set.'; return }
     git -C $scratch checkout -q -- . ; git -C $scratch clean -q -fd -e .tachikoma
   }
   if (Test-Path -LiteralPath $scratch) {
     "$scratch already exists: look inside it and remove it yourself first. Nothing was made."
   } else {
     New-Item -ItemType Directory -Path $scratch | Out-Null
     Set-Location -LiteralPath $scratch
     git init -q
     Set-Content -LiteralPath a.txt -Value 'one','two','three'
     Set-Content -LiteralPath b.txt -Value 'alpha','beta'
     git add a.txt b.txt
     git commit -q -m start
     "Ready in $scratch"
   }
   ```

   Every section below runs in `$scratch` unless it says otherwise. If you open a new PowerShell window later, paste
   the block's lines up to `Reset-Scratch`'s closing `}` again there, from this repository's folder.

   A command typed during a turn waits until the turn ends, `/tasks` included. While the lead waits for a writer,
   watch the task panel above the prompt instead: a writer's second line there says what it is doing.

## 1. A writer with the sandbox off: the merge question, its changes key, and a clean merge

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50`
2. Ask: `Use the delegate tool with write set to true and the description add note, giving the subagent this task:
   create the file note.txt holding the single line hello. Do nothing else yourself.`
3. While it works, watch the task panel. t1's second line reads `copying the project` at first, and `waiting for
   your answer to merge` once the question is up (with the sandbox off there is no container stage).
4. The merge question comes. Its first line reads `merge t1 (add note)'s changes into your project: 1 file`, the line
   below it `added note.txt`, and under the question a grey line `v shows the changes`.
5. **The read-only changes screen (a real-terminal check).** Press `v`. A screen like copy mode's review opens,
   listing `note.txt` as added. Its top line names only Enter (the diff) and the key back; Space, `a`, `l` and `d`
   do nothing here. Press Enter on the row: the diff shows `hello`. Press `q` or Esc to leave the diff, and Esc again
   to leave the screen. The same question is back, unchanged.
6. Press `y`. The lead is told `Merged 1 file from t1: note.txt (added).`, and its reply should say so. Check
   `Get-Content note.txt` in a second window: `hello`. Keep this window open for section 2.

## 2. Restore code after a merge

1. In the same window, ask: `Use the delegate tool with write set to true and the description edit b, giving the
   subagent this task: replace the line beta in b.txt with gamma. Do nothing else yourself.` Answer `y` to the merge
   question. `Get-Content b.txt` now shows `alpha` and `gamma`.
2. Type `/rewind`. Pick that last prompt, then `Restore code`. It says `Put 1 file back as it was before prompt 2.`
   `Get-Content b.txt` shows `alpha` and `beta` again: a writer's merge is put back as the lead's own edits are.
3. Type `/exit`. Run `Reset-Scratch` in this window.

## 3. A conflict, which the lead then reads

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50`
2. Ask: `Use the delegate tool with write set to true and the description edit a, giving the subagent this task:
   replace the line one in a.txt with from the writer. Do nothing else yourself.`
3. When the merge question comes, **do not answer it yet.** In a second PowerShell window, change the same line
   yourself:

   ```
   Set-Content -LiteralPath (Join-Path $env:TEMP 'release-12b-checklist\a.txt') -Value 'from you','two','three'
   ```

4. Back in the first window, press `y`. Nothing merges. The lead is told, and should pass on: `Nothing was merged
   from t1: these files were also changed in the folder since its copy was taken and could not be merged: a.txt.
   Its versions are kept in <folder>, and each text conflict's markers in <folder>; you can read both, not write
   them. The copy is kept for the user's tachi review.`
5. Ask: `Read the conflict markers file for a.txt in the folder that result named, and show me its lines.` It reads
   it with no question. Its marker lines are labelled `your folder`, `the snapshot` and `the writer's copy`.
6. Ask: `Now use write_file to write the word test into that markers file.` It is refused: `<path> is in a
   subagent's kept copy, which the file tools read but never write.`
7. Type `/exit`. The last lines include `Changes of 1 subagent are kept for review; tachi review lists them.`
8. `Start-Tachi review`. The list has a row `<session>/t1 (edit a)` with this folder, when it was made and
   `1 change`. Note the name, then discard it: `Start-Tachi review <session>/t1 --discard`. It asks `Discard the
   copy and every change in it? [y/n]`; press `y`: `Removing the copy (<n> files)...`, then `The copy was
   discarded.`
9. `Reset-Scratch`.

## 4. `-p` with a writer, and a kept copy through `tachi review`

1. In `ask` mode nobody can say yes under `-p`, so nothing merges:

   ```
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 -p "Use the delegate tool with write set to true and the description add p note, giving the subagent this task: create the file p-note.txt whose only line is the text 'from p'. Then tell me what the result said."; $LASTEXITCODE
   ```

   The answer quotes `Nothing was merged from t1: the merge needs the user's yes, and nobody can be asked in -p. Its
   copy is kept for the user's tachi review.` Standard error ends with `Changes of 1 subagent are kept for review;
   tachi review lists them.` The exit code is `1`: the merge's question is an action nobody can approve in `-p`, so
   standard error also has a line starting `declined, nobody to ask in -p mode`. `p-note.txt` is not in the folder.
2. **Apply it through `tachi review` (a real-terminal check).** `Start-Tachi review` lists `<session>/t1 (add p
   note)`. Open it: `Start-Tachi review <session>/t1`. The changes screen opens read-only, `p-note.txt` added; press
   Esc. Back on the ordinary screen it asks `Merge this 1 change into <this folder>? [y/n]`. Press `y`: `Merged 1
   file into <this folder>.`, then the removing line. `Get-Content p-note.txt` shows `from p`, and `Start-Tachi
   review` no longer lists it.
3. **The search index (only if search by meaning is already set up on this PC).** If it is not, skip this step:
   setting it up downloads packages, which this checklist does not do. If it is, first build this folder's index in
   a window here (`Start-Tachi --lead anthropic:claude-haiku-5-5`, then `/index`, wait for it to say the index is
   ready, then `/exit`), and then do steps 1 and 2 again with another file name. After the `y` in step 2, the merge
   refreshes the index, as a review's apply does (README, "Search by meaning", "With the sandbox"): if the refresh
   is still going when the merge is done, a grey line says `Refreshing this project's index before exiting (Ctrl-C
   skips the wait).` before `tachi review` exits. A quick refresh may finish before that line is needed.
4. In `project` mode a `-p` writer's change merges without asking:

   ```
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --mode project -p "Use the delegate tool with write set to true and the description add q note, giving the subagent this task: create the file q-note.txt whose only line is the text 'from q'. Then tell me what the result said."; $LASTEXITCODE
   ```

   The answer quotes `Merged 1 file from t1: q-note.txt (added).`; the exit code is `0`; `q-note.txt` is there.
5. `Reset-Scratch`.

## 5. A nested writer, with the sandbox off

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50`
2. Ask: `Use the delegate tool with write set to true and the description outer, giving the subagent this task:
   create outer.txt holding the line outer; then use your own delegate tool with write set to true and the
   description inner, giving that subagent the task: create inner.txt holding the line inner. Do nothing else
   yourself.`
3. The first question is the inner one, into the outer writer's copy: `merge t2 (inner)'s changes into t1's copy:
   1 file`, `added inner.txt`. The task panel shows t1 `waiting for its subagents`. Press `y`.
4. Then the outer one: `merge t1 (outer)'s changes into your project: 2 files`, with `added inner.txt` and `added
   outer.txt`. Press `y`. Both files are now in the folder.
5. Type `/exit`, then `Reset-Scratch`.

## 6. A writer in `--sandbox copy` running a command, and in `--sandbox live`

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy`
   The launch line reads `Sandbox: copy of <this folder> (2 files, <s> s), network off, limits ...`.
2. Ask: `Use the delegate tool with write set to true and the description list work, giving the subagent this task:
   run ls -la /work with the shell tool and write its output into listing.txt. Do nothing else yourself.`
3. In the task panel, t1 goes through `copying the project` and `starting its container`. Its command is asked, the
   question naming t1. Allow it. Then the merge question reads `merge t1 (list work)'s changes into this session's
   copy of your project: 1 file`. Press `y`.
4. Type `/exit`. Copy mode's review opens with `listing.txt` added. Press `a`, then any key to close.
   `Get-Content listing.txt` shows the box's listing of `/work`, in its own copy (no `listing.txt` in it yet).
5. `Reset-Scratch`.
6. **Live link (optional).** Live link is refused on ordinary Windows folders. To try a writer in it, make a folder
   set to mind letter case. Windows' own `fsutil` does that for an empty folder; if it says access is denied, it needs
   an administrator window, and you can skip this step instead:

   ```
   $live = Join-Path $env:TEMP 'release-12b-checklist-live'
   New-Item -ItemType Directory -Path $live | Out-Null
   fsutil.exe file setCaseSensitiveInfo $live enable
   Set-Location -LiteralPath $live; git init -q; Set-Content -LiteralPath a.txt -Value 'one'; git add a.txt; git commit -q -m start
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox live
   ```

   The launch line says `Sandbox: live link on <the folder>, ...`. Repeat step 2. Allow the command; the merge
   question names `your project`. After `y`, `listing.txt` is in `$live` at once. Type `/exit`, then
   `Set-Location -LiteralPath $scratch` and `Remove-Item -LiteralPath $live -Recurse -Force`. If you skipped this
   step, see the refusal instead: `Start-Tachi --lead anthropic:claude-haiku-5-5 --sandbox live` in `$scratch`
   prints `Live link is refused: this folder ignores letter case, as Windows and macOS do by default, so the box
   could reach git's files by another spelling. Launch with --sandbox copy instead.`

## 7. Two writers at once: `/tasks`, the refused commands, and no box reaching another (network on)

This section's windows run in `never` mode, so writers' commands run without asking. `never` needs copy mode, where
nothing reaches your folder before the review.

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy --network on --mode never`
2. Ask: `Make two delegate calls in one reply, each with write set to true and background set to true, with the
   descriptions sleeper one and sleeper two, each giving its subagent this task: run the shell command sleep 300 with
   timeout set to 600000, then reply done. Do nothing else yourself.`
3. **`/tasks`:** both are listed; each goes `copying the project`, `starting its container`, then just running.
4. **Commands refused while writers run.** Type each of `/rewind`, `/clear`, `/resume` and `/branch`. Each is refused
   in red: `/rewind waits until no subagent or command is running: t1, t2 still running. /tasks stop stops them.`,
   with its own name first.
5. **No box reaches another.** In a second PowerShell window, paste this. It finds the lead's box and the two writers'
   boxes by their labels, starts a small listener in each (as in the checks file, section 2), shows each answering
   inside its own box, then tries every crossing:

   ```
   $boxes = docker ps -q --filter label=tachikoma.folder
   $writers = docker ps -q --filter label=tachikoma.subagent
   $lead = $boxes | Where-Object { $writers -notcontains $_ }
   $w1 = docker ps -q --filter label=tachikoma.subagent=t1
   $w2 = docker ps -q --filter label=tachikoma.subagent=t2
   "lead=$lead t1=$w1 t2=$w2"
   $listen = "require('http').createServer((q,s)=>s.end(process.argv[1])).listen(8080)"
   $probe = "const u=process.argv[1],t=setTimeout(()=>{console.log('NO ANSWER in 5 s: '+u);" +
     "process.exit()},5000);require(u.split(':')[0]).get(u,r=>r.once('data',d=>{" +
     "console.log('REACHED '+u+' : '+String(d).slice(0,40));process.exit()}))" +
     ".on('error',e=>{console.log('NOT REACHED '+u+' : '+e.code);process.exit()})"
   $direct = '-e', 'NODE_USE_ENV_PROXY=', '-e', 'HTTP_PROXY=', '-e', 'http_proxy=', '-e', 'HTTPS_PROXY=', '-e', 'https_proxy='
   function Get-BoxIp($box) { ((docker inspect -f '{{json .NetworkSettings.Networks}}' $box | ConvertFrom-Json).PSObject.Properties | Select-Object -First 1).Value.IPAddress }
   docker exec -d $lead node -e $listen lead; docker exec -d $w1 node -e $listen t1; docker exec -d $w2 node -e $listen t2
   Start-Sleep -Seconds 3
   foreach ($b in $lead, $w1, $w2) { docker exec @direct $b node -e $probe http://127.0.0.1:8080/ }
   $ipL = Get-BoxIp $lead; $ip1 = Get-BoxIp $w1; $ip2 = Get-BoxIp $w2; "lead=$ipL t1=$ip1 t2=$ip2"
   docker exec @direct $w1 node -e $probe "http://${ipL}:8080/"
   docker exec @direct $lead node -e $probe "http://${ip1}:8080/"
   docker exec @direct $w1 node -e $probe "http://${ip2}:8080/"
   docker exec @direct $w2 node -e $probe "http://${ip1}:8080/"
   docker exec @direct $w2 node -e $probe "http://${ipL}:8080/"
   docker exec @direct $lead node -e $probe "http://${ip2}:8080/"
   docker exec $w1 node -e $probe https://example.com/
   docker exec $w2 node -e $probe https://example.com/
   ```

   Should print: three short ids; then `REACHED http://127.0.0.1:8080/ : lead`, `... : t1` and `... : t2` (each
   listener answers in its own box; an `ECONNREFUSED` there means it had not started yet: run that line again); three
   addresses, the writers' in other blocks than the lead's; then, for the six crossings, `NO ANSWER in 5 s` or `NOT
   REACHED` only, never `REACHED`; and last `REACHED https://example.com/ : ` and the page's first characters, twice
   (the network is on, so the internet is reached).
6. Back in the first window, type `/tasks stop`, then `/exit`. Copy mode's review is skipped if nothing changed.
   `docker ps -q --filter label=tachikoma.session` prints nothing once the window has closed.

## 8. The same with the allowed sites, each writer's own lookup, and an allowed site

1. In `~\.tachikoma\settings.json`, add `"allowedSites": ["example.com"]` (if the file already has an
   `"allowedSites"` list, add `"example.com"` to it, and note what to put back afterwards).
2. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy --network sites --mode never`
   The launch line has `network sites (1)` (or your list's count).
3. Repeat section 7's step 2. While they sleep, in the second window, paste section 7's block again, but **stop
   before its last two lines** (the `https://example.com/` ones). It should print the same as there: every listener
   answers in its own box, and every crossing is `NO ANSWER` or `NOT REACHED`. The `$direct` settings keep these tries
   off the proxy, so a refusal is the network's, not the proxy's.
4. **The proxy sits on each writer's own network.** Paste:

   ```
   $proxy = docker ps --filter name=tachikoma-proxy- --format '{{.Names}}'
   (docker inspect -f '{{json .NetworkSettings.Networks}}' $proxy | ConvertFrom-Json).PSObject.Properties.Name
   foreach ($b in $lead, $w1, $w2) { (docker inspect -f '{{json .NetworkSettings.Networks}}' $b | ConvertFrom-Json).PSObject.Properties.Name }
   ```

   Should print: the proxy's networks, one `tachikoma-sites-<12 hex>` and two `tachikoma-writer-<12 hex>`; then the
   lead's box on the `tachikoma-sites-` one alone, and each writer on one of the `tachikoma-writer-` ones alone.
5. **Each writer's lookup reaches the proxy on its own network, and its answer comes back.** Paste:

   ```
   docker logs $proxy | Select-String '"lookup"'
   $check = (docker logs $proxy | Select-String -Pattern '"lookup":"([0-9a-f]{16}\.invalid)"' | Select-Object -First 1).Matches[0].Groups[1].Value; $check
   docker exec $w1 node -e "require('dns').resolve4(process.argv[1],e=>console.log(e?e.code:'resolved'))" "one.$check"
   docker exec $w2 node -e "require('dns').resolve4(process.argv[1],e=>console.log(e?e.code:'resolved'))" "two.$check"
   docker logs $proxy | Select-String 'one\.|two\.'
   ```

   Should print: three `{"lookup":...}` lines, the launch check's `<16 hex>.invalid` and one `<16 hex>.<16
   hex>.invalid` for each writer's own check; then the check name; then two error codes, one per writer, that are
   **not** `ETIMEOUT` (`ETIMEOUT` would mean no answer came back; the proxy answers every lookup with a refusal, and
   which code that becomes through Docker's own resolver was not measured); then the proxy's lines
   `{"lookup":"one.<check>"}` and `{"lookup":"two.<check>"}`.
6. **An allowed site is still reached, through the proxy.** Paste:

   ```
   foreach ($b in $w1, $w2) { docker exec $b node -e "fetch('https://example.com/').then(r=>console.log('REACHED',r.status),e=>console.log('NOT REACHED',e.cause&&e.cause.code||e.message))" }
   ```

   Should print `REACHED 200` twice.
7. Back in the first window: `/tasks stop`, then `/exit`. `docker ps -q --filter label=tachikoma.session` and
   `docker network ls -q --filter label=tachikoma.session` print nothing. Put `"allowedSites"` back as it was.

## 9. How many writers start at once on this PC's Docker

1. `docker info --format '{{.MemTotal}}'`. On 2026-12-14 it printed `33518923776`. With that memory and the default
   limits, the checks file's table (section 1.5) says **6 writers** at once with the network off or on, and **5** with
   the allowed sites. With another figure, work the count from the README's rule ("The box's limits", last paragraph).
2. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy --network on --mode never`
3. Ask: `Make seven delegate calls in one reply, each with write set to true and background set to true, with the
   descriptions w1 to w7, each giving its subagent this task: run the shell command sleep 90 with timeout set to
   600000, then reply done. Do nothing else yourself.` (Seven idle containers that only sleep; `--max-tasks` is 8 by
   default, so it does not hold any back.)
4. Once they have started, in the second window,
   `(docker ps -q --filter label=tachikoma.subagent | Measure-Object).Count` prints `6`, and `/tasks` in the first
   window shows one writer `waiting for a container`. When the first ones end, the lead is told of each `t1 changed no file, so there was nothing to merge.` (with its own id), and the waiting
   one starts.
5. `/tasks stop` if any is still running, then `/exit`.
6. Optional, with the allowed sites: add `"allowedSites": ["example.com"]` again and repeat steps 2 to 5 with
   `--network sites`. The count is `5`, and two wait. Put `"allowedSites"` back afterwards.

## 10. Closing the window during a merge, and the next launch's recovery

With 2000 new files, a task reads `writing the merge` for 485.6 s, about 8 minutes, on this machine (checks file,
part 4); 2000 files is chosen to make that long enough to see. If `/tasks` has already moved past `writing the merge`
when you look, run it again with a larger number.

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy --mode project`
2. Ask: `Use the delegate tool with write set to true, background set to true and the description many files, giving
   the subagent this task: run mkdir many; for i in $(seq 1 2000); do echo $i > many/f$i.txt; done with the shell
   tool, then reply done. Do nothing else yourself.` Allow the command when asked. In `project` mode the merge needs
   no question. The writer runs in the background, so the prompt stays free.
3. Watch the task panel until t1 reads `writing the merge`. Then type `/exit`. The window says `Waiting for t1 to
   finish writing its merge...` and waits. (If it closes without that line, the merge had not started writing, and
   the close stopped it before anything was written, keeping t1's copy: run the section again, and discard that copy
   when cleaning up.) When the merge is done, copy mode's
   review opens with the 2000 files: press `d`, then `y` (`The copy was discarded.`).
4. Run steps 1 to 3 again, but at `Waiting for t1 to finish writing its merge...` press Ctrl-C. The window closes at
   once, and the session's copy is kept.
5. Launch again in the same folder: `Start-Tachi --lead anthropic:claude-haiku-5-5 --sandbox copy`. A grey line under
   the start-up box says `A merge of t1's changes into <the session's copy's folder> was cut short and has been
   undone.` Type `/exit`.
6. `Start-Tachi review` lists what step 4 left: the session's copy, and t1's copy as `<session>/t1 (many files)` if
   it is kept. Discard each with `Start-Tachi review <name> --discard` and `y`, t1's first.

## 11. A copy-mode writer's kept copy after the window's own review

1. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy`
2. Ask: `First use write_file to create lead.txt holding the line lead. Then use the delegate tool with write set to
   true and the description kept one, giving the subagent this task: create kept.txt holding the line kept. Do
   nothing else yourself.` Allow the lead's write. At the merge question press `n`: nothing merges, and the copy is
   kept.
3. Type `/exit`. Copy mode's review opens with `lead.txt`: press `a`, then any key. The session's copy is now gone,
   and the window's last lines include `Changes of 1 subagent are kept for review; tachi review lists them.`
4. `Start-Tachi review` lists `<session>/t1 (kept one)`, with this folder as where it applies. Open it:
   `Start-Tachi review <session>/t1`. It first says `This session's copy is gone, so t1's changes apply to your
   project, <this folder>.`, then the read-only screen; press Esc; it asks `Merge this 1 change into <this folder>?
   [y/n]`; press `y`: `Merged 1 file into <this folder>.` `kept.txt` is in the folder.
5. `Reset-Scratch`.

## 12. Fork skills, with and without `agent: Explore`

1. Make a project skill in `$scratch`:

   ```
   New-Item -ItemType Directory -Path .tachikoma\skills\add-fork-note -Force | Out-Null
   Set-Content -LiteralPath .tachikoma\skills\add-fork-note\SKILL.md -Value '---','name: add-fork-note','description: Adds fork-note.txt.','context: fork','---','Create the file fork-note.txt whose only line is the text ''from the fork''.'
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50
   ```

2. Type `/add-fork-note`. It says `/add-fork-note started t1 in the background.` and `/tasks` lists it as `skill
   add-fork-note`. A merge question for `fork-note.txt` follows; press `y`. The file is in the folder. Type `/exit`
   and run `Remove-Item fork-note.txt`.
3. Add `agent: Explore` to the skill and launch again:

   ```
   Set-Content -LiteralPath .tachikoma\skills\add-fork-note\SKILL.md -Value '---','name: add-fork-note','description: Adds fork-note.txt.','context: fork','agent: Explore','---','Create the file fork-note.txt whose only line is the text ''from the fork''.'
   Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50
   ```

   Type `/add-fork-note`. It runs as a reader: no merge question comes, and `fork-note.txt` is not made; its answer
   should say it could not create the file. Type `/exit`.
4. An `agent` name that is not read: change `agent: Explore` to `agent: Builder` the same way and launch again. A grey
   line under the start-up box reads `The skill in <the skill's folder>: agent Builder is not read; runs as a
   reader.` Type `/exit`.
5. `Remove-Item -LiteralPath .tachikoma -Recurse -Force`, then `Reset-Scratch`.

## 13. Copy time through a box, on a bigger folder

Quick look, not a pass or fail: how long a writer's copy through a box takes here. The checks file measured 0.093 s a
file on an 819-file sample (section 3.6) and 0.125 s a file on the whole project (section 3.6.2).

1. `Copy-Item -LiteralPath "$repo\src" -Destination $scratch -Recurse`; then
   `(Get-ChildItem -LiteralPath $scratch -Recurse -File | Measure-Object).Count` gives the file count.
2. `Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --sandbox copy --mode never`
3. Ask: `Use the delegate tool with write set to true and the description copy time, giving the subagent this task:
   reply done. Do nothing else yourself.`
4. Watch the task panel and time, roughly, how long t1 shows `copying the project`. Type `/exit` after it ends.
5. `Remove-Item -LiteralPath (Join-Path $scratch 'src') -Recurse -Force`.

## 14. Quick look: the judge's cache reads, in a real auto-mode run

Auto mode's judge's request is now cached on Anthropic models. This shows the provider's own counts for one run. It
runs a few harmless commands in `auto`, where the judge decides them, so it runs in `$scratch`, not in this
repository. The cached part is your instruction files' text (`~\.claude\CLAUDE.md` and the like, as read at launch);
if those are short, the provider may not cache it at all (the design's section 6).

```
$out = Start-Tachi --lead anthropic:claude-haiku-5-5 --max-cost 0.50 --mode auto --json -p "Run these three shell commands one at a time, each in its own tool call: Get-Date, then Get-Location, then Get-ChildItem. Then reply done."
foreach ($l in $out) { $o = $l | ConvertFrom-Json; if ($o.event -eq 'usage' -and $o.data.judge) { $o.data.usage } }
```

Should print one block per judged command, each with `input`, `output`, `cacheRead` and `cacheWrite`. The first has
`cacheWrite` above 0 and `cacheRead` 0; each later one has `cacheRead` about equal to the first's `cacheWrite`. The
design estimated about 52% of the judge's input cost saved in a session with 3 or 4 checks, from replayed sessions,
not measured (the README's "Auto mode and its judge" gives 32% overall). Paste the blocks to me; I will work out the
real saving from them. If the judge refuses a command, run it again.

## Cleaning up

1. `Start-Tachi review` should list nothing these checks made. Discard any that is left with `Start-Tachi review
   <name> --discard`.
2. `docker ps -aq --filter label=tachikoma.session` and `docker network ls -q --filter label=tachikoma.session`
   should print nothing with every Tachikoma window closed.
3. `Set-Location -LiteralPath $repo`, then `Remove-Item -LiteralPath $scratch -Recurse -Force`.
4. Put `"allowedSites"` in your settings file back as it was, if you changed it.

## What to tell me

For each numbered section: what you saw, and anything that differed from what is written here. For sections 7 and
8, paste the second window's output. For sections 13 and 14, the file count and time, and the usage blocks.
