# Tachikoma release 11, search of the codebase by meaning, design (2026-12-06)

Release 11 is search of the codebase by meaning: a read-only `SearchCode` tool that answers a
question with the files that best match it, from an index built with EmbeddingGemma 2. Release 10
is merged (PR #32, 2ac698e). The overall design and the release order are in
[2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md), "Codebase search" and "Still to
measure" items 1 and 2.

Every choice below was the user's, on 2026-12-06, from options offered; "option chosen" quotes it.
Each section was approved as first written. Two reviews the same day then found eleven problems.
The fixes (file-read checks, the encoder an index records, precision and a stable fallback,
resuming a build, approval per encoder, the reader's limits, damaged files, an empty index, line
ranges of cut parts) were approved by the user ("Yes. Approved"), and the index's place was the
user's choice (option chosen: "Tachikoma's own data folder"). Three choices from measurement 2's
results, the user's on 2026-12-06 ("Yes" to the recommendations), are under "Measured".

What carries over from Motoko is taken from `Motoko/tools/code_search.py` and
`Motoko/tools/code_search_mcp.py`, and its measured results from
`Motoko/docs/checks/2026-10-17-embedding-test.md`: on 40 questions over 1,359 files (11,764
pieces) EmbeddingGemma 2 put the right file first 25 times, in the top 5 33 times and in the top
10 35 times; it indexed at 6.7 pieces/s on the Jetson's GPU and took 0.20 s per question (median),
with 2.5 GB peak GPU memory.

## The choices

- **What is searched:** the project the session is open in, only (option chosen: "This project
  only"). Searching other repos too is for later, as the user asked.
- **Which files and how they are split:** every text file, split exactly as Motoko splits, tested
  first on TypeScript (option chosen: "All text, Motoko split + test").
- **When the index is built:** the first build only on the user's yes, then refreshed by itself
  (option chosen: "Ask first, then auto-refresh").
- **Which version of the files:** as they are on disk, uncommitted edits included (option chosen:
  "Files as they are on disk").
- **The process:** one per window (option chosen: "One per window").
- **The install:** search's own locked environment, with the PyTorch that fits the machine
  (option chosen: "Own env, fits the machine").
- **The tool's answer:** as Motoko's (option chosen: "Same as Motoko").
- **Where the index lives:** Tachikoma's data folder, not the project, after the second review
  (option chosen: "Tachikoma's own data folder").
- **AMD cards:** the CPU build in this release (option chosen: "CPU now, AMD later").

## What the user sees

The first time a session opens in a project where search is on but there is no index, Tachikoma
asks once whether to build one, with the times measured (measurement 2): for a project the size
of Tachikoma, about 8 minutes on an RTX 4070 and about 2 hours on a 12-thread CPU, longer on a
smaller machine. The answer is kept per project. `/index` builds or rebuilds at any time.

If search was never installed, the same yes installs search's Python environment and downloads the
model, checked against its hash: the NVIDIA PyTorch on a machine with an NVIDIA card, the CPU one
otherwise.

While a build runs, the status line shows how far it has got and the time left at the speed so
far on this machine (such as "index 3,120/11,764, about 40 min left"), and
the user can keep working. Until the first build is done, the tool tells the agent "no index yet"
and never gives a half-built answer.

After that the index keeps itself current: at session start the files changed since the last build
are redone, and after a turn that edited files those files are redone, in the background.

The agent gets one new read-only tool, `SearchCode(question)`. It returns the 10 best-matching
files, best first, one per line as `path:first-last  score`, where first-last is the file's
best-matching part. Scores only rank the files against each other. It never asks, like Grep. 10 is
the user's choice for Motoko (2026-10-17: "Sure go with 10 then"), where the right file was in the
top 10 for 35 of 40 questions.

The index lives in Tachikoma's data folder, never in the project: `<data folder>/index/<SHA-256
of the project's real path>/`, named the way `projectFile` (`src/core/datadir.ts`) names a
project's history and error log. This was first `.tachikoma/index/` in the project, but a review
showed that a cloned project could bring an index with it, which the search process would then
read, clean up inside and show to the agent. In the data folder, a project can never bring one,
nothing needs a `.gitignore`, and nothing in a sandbox can reach it. The cost: moving a project
folder means a fresh build, and the index of a deleted project stays behind. `/index` lists the
indexes whose project folder no longer exists and removes them after asking.

## The parts

- **`search/pyproject.toml` and `search/uv.lock`:** search's own locked environment, exact versions
  and hashes, like `memory/`: PyTorch, sentence-transformers and the MCP package, in an NVIDIA set
  and a CPU set. The model is `google/embeddinggemma-2` at revision
  `914f7f89142e33e77833254d9c9b90c3cef7303b`, text part only, checked against its hash. Its
  precision follows the model card (https://huggingface.co/google/embeddinggemma-2, "Numerical
  Precision"): bfloat16 where the hardware supports it, float32 everywhere else, most CPUs
  included, never float16. This applies to building and to questions alike.
- **`search/code_search.py`:** Motoko's splitting and encoding, copied unchanged and marked as
  copied, so the 2026-10-17 results hold. New: Tachikoma passes the file list in (Python no longer
  walks git repos), and it runs as a small MCP server with the search plus build and refresh. It
  departs from Motoko in two places, neither of which changes how pieces are split, encoded or
  ranked:
  - a part cut from a piece over 8,192 tokens gets its own line range. Motoko gives every part the
    whole piece's range (`code_search.py:268`), so with whole-file TypeScript pieces a match in a
    later part would point at the whole file;
  - an index with no pieces is valid. Motoko's build fails on `np.stack` of an empty list
    (`code_search.py:282`).
- **`src/search/` (TypeScript):** the install, modelled on `src/memory/install.ts`; starting and
  stopping each window's process; the per-project build lock, reusing `src/memory/oslock.ts`.
- **`src/tools/searchCode.ts`:** the `SearchCode` tool, which passes the question to the process.
- **`/index`**, the first-build question, and the progress in the status line.

**Which files:** the lister the Glob tool already uses (`src/tools/search.ts`): everything the
`.gitignore` files do not leave out, so a folder without git works too, passed through the checks
Grep makes before reading a file's contents (`src/tools/search.ts`, `searchIn`): files in a
program's environment are skipped, and a file with more than one name (a hard link) is checked
against Tachikoma's protected paths as `read_file` checks a path, and skipped if it fails. The same
checks run on every refresh, since the Python process reads files on the host. Binary files are skipped by
git's own rule, a zero byte in the first 8,000 bytes. Data files are skipped by kind, whatever
their size: names ending in `.csv`, `.tsv`, `.json`, `.jsonl`, `.log`, `.txt` or `.lock`, and
`pnpm-lock.yaml` (measurement 5: no size separates data from code; the user's choice). Grep still
finds text in them.

**The index:** Motoko's layout. Each build writes a new `gen-<time>/` folder (the vectors and the
list of pieces) and switches `CURRENT` to it in one step, so a search always reads a whole index.
Each version records its encoder: the model's name and revision, the version of the splitting
rules, and the precision. A piece keeps its old vector only
when its model input and the encoder are both unchanged, matched by SHA-256 of the two together.
Motoko's key is the input alone, which would carry vectors from one model revision into the next.
An index with no pieces (an empty project, or the last indexable file deleted) is a valid version:
a search answers that no files match, and it replaces the previous version, so deleted files stop
appearing.

**Checked before use:** the index is Tachikoma's own, but a file can still be damaged (a crash
mid-write, a full disk, another program). So:
- a version name, whether read from `CURRENT` or found by the clean-up, is used only if it has the
  exact form Tachikoma writes (`gen-` and a UTC time), never as a path otherwise;
- the clean-up deletes only folders of that form that are real folders, never a link or junction,
  and removes, without following, any link inside them, as Tachikoma's other bulk deletes do;
- vectors are loaded with pickles refused, and a version is used only if its files have the right
  shape: the vectors a 2-D float table with one row per piece and the model's width, and the list
  of pieces well formed, each naming a file, a first line no later than its last line, and a key.

A damaged version is handled like an unreadable one (see "A search"): an error for that search, and
a fresh version at the next refresh, with none of the damaged one's vectors reused.

**With the sandbox:** the search process runs outside the Docker box and only reads project files.
In copy mode, where the agent edits a copy in the box, the index is refreshed when changes are
applied to the real project, not when the box edits its copy.

## What happens when

**Session start** (search installed and on for this project): Tachikoma starts the window's search
process; the model loads in the background. If there is an index it refreshes it: list the files,
take each one's fingerprint, redo only the pieces whose text changed, and drop deleted files. If
there is no index and no answer yet, it asks (see "What the user sees").

**A yes is for one encoder.** The saved answer records the encoder it was given for (see "The
index"). If there is a saved yes for the installed encoder but no finished index built with it (the
user quit during a first build or a rebuild, or the install failed), an interactive session tries
the install and the build again and says so. `/index` retries too. Work is not lost: a build
writes each piece's vector, with its key, to its unfinished `gen-` folder as soon as it is done,
so the next build takes from that folder, as from a finished version, every vector whose key
matches, passing the same checks ("Checked before use"), before deleting the folder. On the CPU a
first build of a project Tachikoma's size takes about 2 hours (measurement 2). A yes given for an
older encoder never starts a build with a newer one: that needs a new yes (see "An index from an
older version").

**After a turn that edited files:** the same refresh, in the background. Searches keep using the
current index until the new one is switched in, so an answer is at most one refresh behind. Each
refresh reads every file for its fingerprint, which also catches changes made in the user's editor.
Measurement 4 found this cheap (under 0.3 s on every local repo once cached), so there is no
fallback to redoing only the files the agent wrote (the user's choice).

**A search:** `SearchCode` sends the question to the process, which checks `CURRENT`, loads that
index if it is newer than the one it holds, encodes the question and returns the 10 best files. If
the model is still loading, the search waits for it. A version whose recorded encoder differs from
the loaded model is never searched (see "An index from an older version").

If the version `CURRENT` names is gone by the time it is opened (two refreshes finished
meanwhile), the process reads `CURRENT` again, as Motoko does (`code_search.py:223`), but only
while `CURRENT` keeps moving. If `CURRENT` names the same version twice and it still cannot be
read, or the version fails its checks (see "Checked before use"), the search returns an error
saying so, the agent carries on without it, and the next refresh writes a new version without
reusing the bad one.

Reading `CURRENT` itself has a limit too. Windows refuses to open a file for a moment while another
process replaces it, and Motoko retries that refusal forever (`code_search.py:187`). Here it is
retried only up to a time limit, five times the longest refusal measured (measurement 7), the rule
memory's hub figures follow (`src/memory/hub.ts`): 5 × 278 ms, so 1.4 s. Once an index exists, a
`CURRENT` found missing is retried the same way, since measurement 7 saw that too. Past the limit,
it is the same error and the same fresh version at the next refresh. Replacing `CURRENT` has the
same 1.4 s limit (the writer was refused for up to 282 ms); past it, the refresh fails, the new
version is never named, and the next refresh tries again (the user's choice for both).

**Two windows on one project:** a lock per project lets one build or refresh run at a time. A
window that wants to refresh while the other holds the lock waits in the background, then
refreshes, so its own edits are never skipped. Searching takes no lock: each window reads whichever
whole version `CURRENT` names.

**Old versions:** after switching, the builder deletes every version but the current one and the
one before it, which another window may still be loading. A delete refused because a file is in use
is tried again at the next refresh.

**Quitting:** the window stops its process. A half-done build leaves a `gen-` folder that `CURRENT`
never names; the next build takes its finished vectors (see "A yes is for one encoder"), then
deletes it.

## When things go wrong, and the settings

**Search is off rather than half-working.** If anything stops search from working (no uv, a failed
install, a model that fails its hash, a process that will not start), the session carries on
without it, Tachikoma says why in plain words, and `SearchCode` is not offered to the agent, so the
agent never calls a tool that can only fail. A missing uv is handled as memory handles it: Tachikoma
asks before installing it.

**The process dies mid-session:** the next search starts it again. If it fails to start that
second time, search is off for the rest of the session, with the reason shown.

**Out of graphics memory during a build:** the build always sends one piece at a time, on the card
and on the CPU (see "Measured": no slower on the 4070). On the card, PyTorch is held to a budget:
what it already holds plus what the card has free at that moment, less 40 MB, the card memory
that measurement 8 found PyTorch's own count does not show. The budget is set when a build or
refresh starts, after the model is loaded, and once before the model is first loaded. Held to it,
PyTorch stops with its own out-of-memory error (measurement 8), where without it the Windows
driver most likely moved the overflow into the PC's memory (measurement 2's first try). If even
one piece will not fit on the card, it builds on the CPU, in float32.

Not covered: another program taking card memory while a build runs. The budget is read when the
build starts, so it can then be more than the card has left, and the driver may again move the
overflow into the PC's memory. For that case NVIDIA's driver has its own setting for each program,
"CUDA - Sysmem Fallback Policy", which can be set to "Prefer No Sysmem Fallback". It is the
user's to change; Tachikoma never changes it.

**A fallback is stable, not a mismatch.** Precision is always part of the encoder (see
"Measured"), so the rule is that the index's precision wins. A window loads the model in the
precision the current index records: an index built in float32 after a fallback is served in
float32, on the card if it fits and otherwise on the CPU, and every refresh of it stays in
float32. The window's
own choice of precision applies only to a first build. So a fallback never makes the next window
see a mismatch or ask again. The one case left is an index in bfloat16 on a machine that cannot
run bfloat16, which only happens if a data folder is copied to another machine. It is treated as
an index from an older version.

**An index from an older version:** if the model or the splitting rules an index records differ
from what is installed, no vector is carried over, and the process, holding only the installed
model, cannot search the old index. In an interactive session Tachikoma asks for a yes for the
new encoder (see "A yes is for one encoder"):
- **yes:** the rebuild runs in the background, and until it is done the tool answers that the index
  is being rebuilt for a new model;
- **no:** the answer is saved for that encoder, so the question is not asked at every start.
  Search stays off for the project, with the reason shown, until the user runs `/index`;
- **`-p`:** never asks and never rebuilds. Search is off for that run, with the reason given.

An index that does not match never starts a build on its own.

**Settings** (`~/.tachikoma/settings.json`): `"search": false` turns search off everywhere. On by
default, but nothing is built without a yes. The yes or no, per project and per encoder, is kept as
memory keeps its answer (`src/memory/asked.ts`), outside the project.

**In each mode:**
- `-p`: never asks, never builds a first index and never rebuilds for a new encoder; it uses and
  refreshes an index that matches what is installed.
- Every permission mode, never and auto included: `SearchCode` is read-only, so it never asks.
- Every sandbox kind: search runs outside the box (see "The parts").

**Other machines:** Windows and Linux get the NVIDIA build when an NVIDIA card is found; Macs use
Apple's GPU through the standard build; everyone else gets the CPU build. A machine with an AMD card
gets the CPU build, and the session says plainly that AMD cards are not used yet. On 2026-12-06,
PyTorch for AMD cards (ROCm) was mature on Linux, but on Windows it was AMD's public preview for
RX 7000 and 9000 cards only, from AMD's own package server, needing Python 3.12
(https://www.amd.com/en/blogs/2025/the-road-to-rocm-on-radeon-for-windows-and-linux.html,
https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/install/installrad/windows/install-pytorch.html,
https://rocm.blogs.amd.com/artificial-intelligence/comfyui-windows/README.html). Neither can be
run here: there is no AMD card, and CI has no graphics card.

## Measuring before building, and testing

**Measurements first.** Each gets a script and a written record, and no figure goes into the build
until it is measured. Anything that loads the user's PC heavily waits for the user's go-ahead and
runs on a small sample, never a full-load run.

1. **Downloads:** whether `google/embeddinggemma-2` needs a Hugging Face login or licence
   acceptance; the size of the model and of each PyTorch build (NVIDIA, CPU, Mac). A desk check.
2. **Speed on the RTX 4070 and on the CPU:** pieces per second while building, time per question,
   model load time, graphics memory per window. On Tachikoma's own repo, each in the precision that
   ships: bfloat16 on the 4070, float32 on the CPU. The CPU figure sets the time CPU users are told,
   whether search is offered to them at all, and whether a first build needs to save work along
   the way. It also compares bfloat16 and float32 vectors of the same pieces, and the ranking they
   give, to decide whether precision is part of the encoder's identity. If it is, a CPU fallback
   re-encodes everything, and questions use the index's precision.
3. **Accuracy on TypeScript:** about 40 questions about Tachikoma's code with known answer files,
   approved by the user before the model sees any, as on 2026-10-17. Decides whether whole-file
   pieces are good enough for languages other than Python and Markdown, or whether splitting by
   language moves up from "Later".
4. **Refresh cost:** time to list and fingerprint every file in a large repo. Decides between a
   full read on each refresh and the agent-written-files fallback.
5. **Large data files:** file sizes in Tachikoma, Motoko and any repos the user picks, to set the
   skip rule.
6. **Starting batch size:** the largest number of pieces at once that runs on the 4070 and on the
   CPU. Settled by measurement 2: one at a time (see "Measured").
7. **How long Windows refuses to read `CURRENT` while it is replaced:** the longest refusal over
   many replaces, at normal load; the reader's limit is five times that (see "A search").
8. **Out of card memory under a budget:** whether PyTorch, held to a budget smaller than one long
   piece needs, stops with its own out-of-memory error rather than the driver moving the overflow
   into the PC's memory, and how much card memory the process uses that PyTorch's count does not
   show. One piece, never filling the card or the PC's memory. Sets the build's card budget and
   its margin (see "Out of graphics memory during a build" and "Measured").

**Tests in the build:**
- A fake model in tests; no model download in CI, CPU only there.
- A check that the copied splitting functions are byte-for-byte Motoko's.
- The `CURRENT` switch and old-version clean-up; two windows sharing the lock; the move to the
  CPU after running out of graphics memory (with the fake); restarting the process; reuse of
  unchanged pieces; a half-built `gen-` folder never searched; the wording in `-p` and every
  permission mode.
- From the review of 2026-12-06: a program-environment file and a hard link to a protected file
  are never indexed, on a build or a refresh; an index from another encoder is neither searched
  nor reused; the reader's retry when `CURRENT` moves, and its error when it does not; an empty
  index, and the last file deleted; a match in a later part of a cut piece gives that part's lines;
  a saved yes with no finished index starts the build again.
- From the second review of 2026-12-06: the index is written only in the data folder; a `CURRENT`
  or folder name not of Tachikoma's form is never used as a path, and the clean-up never follows a
  link or junction; damaged vectors or a damaged list of pieces give the error and a fresh version;
  a `CURRENT` refused past the limit gives the error; an index built in float32 after a fallback is
  served and refreshed in float32 by the next window, with no question; a yes for an older encoder
  never starts a build with a newer one, a no for the new one is not asked again, and `-p` never
  rebuilds.
- From measurement 2's choices: a build stopped partway reuses the vectors it had finished and
  redoes only the rest; a damaged unfinished folder gives a full build, reusing nothing from it;
  the time left in the status line.
- From measurements 5 and 7's choices: each skipped data kind, in any letter case, is never
  indexed; a `CURRENT` missing for a moment is retried and found, and one missing past the limit
  gives the error; a replace refused past the limit fails the refresh without naming the new
  version.
- A real-model check on the user's terminal checklist at the end.

## Measured

**1. Downloads (2026-12-06, a desk check, nothing installed):**
- The model needs no login and no licence acceptance: Hugging Face's API for
  `google/embeddinggemma-2` at revision `914f7f8…` gives `gated: false`, licence Apache 2.0. It is
  15 files, 1,526 MB in all, almost all of it `model.safetensors` (1,489 MB). The whole file is
  downloaded even though only the text part is loaded. Hugging Face lists a SHA-256 for each large
  file, which is what the install checks.
- PyTorch, newest release 2.15.0 (2026-10-28), for Python 3.13: the CPU build is 127 MB on Windows;
  the Mac build (Apple's GPU included) is 139 MB; the Windows NVIDIA builds, from PyTorch's own
  server, are 2,108 MB (CUDA 13.2) and 2,162 MB (CUDA 13.4). On Linux the standard build is the
  NVIDIA one: 539 MB plus NVIDIA packages it pulls in, of which the seven largest come to about
  2 GB at their newest versions. The exact Linux total waits for the lock, which fixes those
  versions. sentence-transformers 6.3.0 (2026-11-11) needs `torch>=2.2`.
- So a first install is about 1.7 GB on a CPU-only machine and about 3.6 GB on Windows with an
  NVIDIA card, model included.

**2. Speed (2026-12-05 and 06, `scripts/11/measure-speed.py`, on Tachikoma's own repo):** 537
files, none binary, split by Motoko's rules into 2,058 pieces and 4,966,259 tokens; the median
piece is 826 tokens, the longest 8,193. Run with the existing training environment (torch
2.14.1, CUDA 13.0) and the model already on disk, so nothing was installed.
- **RTX 4070 (12 GB), bfloat16:** a whole first build took 457 s, about 7.6 minutes (4.5 pieces
  or 10,868 tokens a second). Loading the model took 2.0 s. A question took 0.032 s (median of 20;
  the slowest was 0.050 s). PyTorch's own peak during the build was 2.5 GB of card memory. The
  driver's per-process figure (`nvidia-smi`) is not available on Windows, so the window's total
  is not known exactly.
- **The same on the card in float32:** 1,201 s, 2.6 times as long.
- **bfloat16 against float32 vectors of the same pieces:** cosine similarity lowest 0.9964, 1st
  percentile 0.9981, median 1.0006 (above 1 because bfloat16 vectors are only roughly unit
  length). Whether that changes which files a question finds was not measured (see choice 3
  below).
- **CPU, float32, 12 of the 24 threads, a 5-minute sample** (84 pieces
  in a fixed random order, 4% of the tokens): 649 tokens a second, so a whole build would take
  about 2 hours 8 minutes on this machine. Loading took 1.9 s; a question took 0.036 s (median of
  5). A machine with fewer cores will take longer; this was not measured. The script asked for
  below-normal priority, but its call (`scripts/11/measure-speed.py:234`, untyped `ctypes`) fails
  silently on 64-bit Windows, so the sample most likely ran at normal priority. The build lowers
  its priority with a typed call and checks that it worked; if the system refuses, the build
  carries on at normal priority and says so.
- **How many pieces at once (part of measurement 6), on the 4070:** timed on the longest pieces
  (the 1, 2 and 4 longest), 1 at a time took 1.19 s per piece, 2 at a time 0.81 s, 4 at a time
  0.86 s, so 2 is the fastest and the build used 2, in both precisions. In the first try, on
  2026-12-05, PyTorch was allowed the whole card and given 8 at a time: no out-of-memory error
  came. Instead the process grew to 43.7 GB of the PC's main memory (0.4 GB free). Most likely
  the Windows NVIDIA driver, rather than fail, moves the overflow into main memory. With PyTorch
  held to 10 GB, 8 at a time still took 81.8 s against 3.4 s for 4. So on Windows, "halve when
  out of memory" alone can leave a build crawling, or fill the PC's memory, instead of failing.
  The CPU's best number was not measured: the CPU sample ran one piece at a time.
- **A whole build on the 4070 one piece at a time** (2026-12-06, `measure-speed.py gpu-fixed`,
  same limits): 428.5 s for 2,071 pieces (the repo had gained this design's measurement section
  and the script), 4.8 pieces a second, PyTorch's peak 1.8 GB. That is no slower than the
  457.0 s at 2 at a time; one run each, so the 6% between them may be chance.

**Choices from measurement 2** (the user, 2026-12-06, "Yes" to the recommendations):
1. **One piece at a time, always,** on the card and the CPU, since it is no slower on the 4070.
   No batch probe. One piece at a time does not by itself keep a build out of the PC's memory,
   since the Windows driver can move the card's overflow there, so PyTorch is also held to a
   budget read from the card and stops with its own error instead (measurement 8; see "Out of
   graphics memory during a build").
2. **CPU users are offered search,** with the measured times in the question and the time left
   on their own machine in the status line, and a build saves each vector as it goes, so a quit
   loses nothing (see "A yes is for one encoder").
3. **Precision is always part of the encoder,** so the bfloat16-against-float32 ranking test is
   not run. The cost: a CPU fallback re-encodes everything, which is rare.

**3. Accuracy on TypeScript (2026-12-06, `scripts/11/measure-search.py`, results in
`scripts/11/m3-search-results.json`):** the 42 questions in `scripts/11/questions.yaml`, approved by
the user unchanged and committed (8269e32) before the model saw them, asked of an index of every
text file at 2ac698e (536 files, 2,032 pieces, built in 405.7 s, one piece at a time in bfloat16).
The full ranking is by each file's best piece, as Motoko's search does.

The right code file came back in the 10 results for 30 of the 34 code questions, but first for
only 7. What usually came above it was a doc saying the same thing. Of the 69 files ranked above
a right code file, 33 were design or plan docs, 16 the README, 4 test files, 3 other files, and
13 other source files. Counting only source files in each top 10, the right one came first for 24
of 34. That is close to Motoko's 25 of 40 for the right file first, but it is read from the top 10
of a search over everything, not from a search of code alone.

| Questions | First | Top 5 | Top 10 |
|---|---|---|---|
| Code questions, the right `.ts` file (main score) | 7 / 34 | 24 / 34 | 30 / 34 |
| The same, any right file, doc or code | 16 / 34 | 29 / 34 | 32 / 34 |
| "Where" questions, `.ts` file | 5 / 17 | 13 / 17 | 16 / 17 |
| "Why" questions, `.ts` file | 2 / 17 | 11 / 17 | 14 / 17 |
| Doc questions, any right file | 7 / 8 | 7 / 8 | 7 / 8 |

The four code questions missed in the top 10 (T3 at 145th, T20 14th, T32 13th, T25 11th) have
their answer in a few lines of a long file about something else, where a whole-file piece is
weakest. One run; 34 questions is a small sample.

**Choice from measurement 3** (the user, 2026-12-06, "Yes continue" to the recommendation): build
with whole-file pieces as designed. Splitting by language stays under "Later", and no "code only"
switch for `SearchCode` was tested.

**4 and 5. Refresh cost and file sizes (2026-12-06, `scripts/11/measure-refresh.ts`):** on
Tachikoma, Motoko and the user's four largest other local repos (220 to 650 files each; no local
repo has more), each listed three times in a row with Glob's lister and Grep's checks, then every
file read and its SHA-256 taken, as a refresh would.
- **Refresh:** listing took 26 to 156 ms per repo. Reading and fingerprinting every file took 46
  to 286 ms when the files were in the disk cache (the second and third runs), and up to 10.9 s
  on the first run for the largest, 201 MB of files. That is about 0.1 to 0.5 ms a file when
  cached. A repo of 50,000 files would take seconds, but that is an estimate: none was measured.
- **Sizes:** in Tachikoma, 92% of the text is code and docs; the largest is a 1 MB test file. In
  the four other repos, 47% to 97% of the text is data, in `.csv`, `.json`, `.jsonl`,
  `.log`, `.txt` and lock files, up to 4.3 MB a file; the largest code or doc file there is 251 KB.
  One repo holds 140 MB of `.json` data, about 50 million tokens at Tachikoma's rate of 2.9 bytes
  a token: roughly 1.3 hours on the 4070 and 21 hours on the CPU. Sizes overlap, so no file size
  separates data from code: data files from 800 KB, code and tests up to 1 MB.

**7. `CURRENT` while it is replaced (2026-12-06, `scripts/11/measure-current.py`):** a writer
replacing `CURRENT` as Motoko's publish does, as fast as it can (about 400 a second, far more
than any refresh), and a reader reading it as fast as it can, for 60 s, four times.
- The reader was refused in spells whose longest was 245, 194, 193 and 278 ms, so the reader's
  limit is 5 × 278 ms, about 1.4 s. The writer was refused too, up to 282 ms; Motoko's writer
  retries without a limit.
- In one run of the four, the reader also found `CURRENT` missing altogether, 10,408 times; the
  other three never did. The cause was not found. Motoko's reader does not retry that, so a search
  would have failed.
- No read ever saw a half-written `CURRENT`.

**Choices from measurements 4, 5 and 7** (the user, 2026-12-06, the recommended option each time):
1. **Every refresh reads every file,** as designed; no agent-written-files fallback.
2. **Data files are skipped by kind,** with no size cut (see "Which files").
3. **`CURRENT` is retried for up to 1.4 s,** reading and replacing alike, and a missing `CURRENT`
   counts as a refusal (see "A search").

**8. Out of card memory under a budget (2026-12-06, `scripts/11/measure-oom.py`, results in
`scripts/11/m8-oom-results.json`):** this repo's longest piece (8,193 tokens,
`scripts/8d/measure-hub.mjs`; 552 files, 2,187 pieces) encoded on the RTX 4070 in bfloat16, once
to warm up and once measured, under measurement 2's 10 GB limit and free-memory watchdog; then
once more with PyTorch held to a budget halfway between what it held with its cache released and
the most it handed out for the piece. MB here are 2^20 bytes, as in the results.
- **The piece:** after loading the model (2.89 s), PyTorch had handed out 516.9 MB and reserved
  518.0 MB. For the piece it handed out at most 1,749.5 MB and reserved at most 2,736.0 MB. The
  warm-up took 1.748 s, the measured pass 0.806 s.
- **Under the budget:** with its cache released PyTorch held 538.0 MB, and the budget was
  1,143.7 MB. PyTorch raised its own out-of-memory error ("CUDA out of memory. Tried to allocate
  384.00 MiB") after 0.094 s, having reserved at most 1,134.0 MB, 9.7 MB under the budget, while
  the card had 9,932.0 MB free. The PC's free main memory was 21,857.8 MB before and 21,837.1 MB
  after. So on this card PyTorch keeps to its budget and fails with its own error rather than
  spilling.
- **Card memory PyTorch's count does not show:** 0.0 MB after loading the model, 40.0 MB taken
  during the first (warm-up) pass, and nothing more in the measured pass (0.0 MB). This figure is
  read for the whole card, so any other program's use of the card during the run moves it too.
  Before the run the user closed other programs that use the card; some desktop programs were
  still open.
- **Limits:** run in measurement 2's environment (torch 2.14.1, CUDA 13.0), not the versions the
  lock fixes (torch 2.15.0, CUDA 13.2), because nothing could be installed for it. One run, one
  piece, one card. PyTorch's error text gives no usable figure for each process on Windows: every
  process, this one included, is listed with 17,179,869,184 GiB in use.

**Choice from measurement 8** (the user, 2026-12-06): **a margin of 40 MB,** the measured figure.
A build holds PyTorch to what it already holds plus the card's free memory at the start, less
40 MB (see "Out of graphics memory during a build").

## Later

- Searching other repos too (the user, 2026-12-06).
- AMD cards: Linux ROCm first, then Windows once AMD's preview is finished.
- Splitting by language (TypeScript, Go, Rust and others), if measurement 3 calls for it.
