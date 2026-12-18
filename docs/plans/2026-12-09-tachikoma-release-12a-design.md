# Tachikoma release 12a, spending limits, design (2026-12-09)

Release 12a is the budget controller: limits on a session's time, model requests and dollars, which
everything in the session draws on. Release 11 is merged (PR #34, 99f7591). The overall design and
the release order are in [2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md),
"Budgets" and "Release order" item 12.

Every choice below was the user's, on 2026-12-09, from options offered; "option chosen" quotes it.
The four sections of the design were each approved as first shown ("Yes"), the fourth with one
change: OpenRouter's own per-token prices when its replies carry no cost (see "Prices").

A review the same day found six problems, each checked against the code: the SDKs' own retries,
requests whose cost is unknown, the sandbox's box at a stop, OpenRouter's price for each reply,
`-p`'s exit code on its last allowed request, and working time when activities overlap. Two needed
the user's choice: each attempt counts as a request (option chosen: "Count each attempt"), and a
request whose cost is unknown counts at the most it could cost (option chosen: "Count the most it
could cost"). The other four are worded more exactly below, with no change of choice.

A second review found five more, each checked against the code. One needed the user's choice: a
ceiling's bounds (option chosen: "Wide but certain bounds"). The other four are worded more
exactly: an attempt with no reply is settled before its retry, the time and dollar stops stay
armed during the last request, Ctrl-C keeps its behaviour today, and the `--json` event takes the
form the others have.

A third review found that certain ceilings were still not certain: one Anthropic request can run,
and bill, both a model and its fallback; OpenRouter's providers can charge different rates for one
model; and an error reply does not prove nothing was billed. Asked how a dollar limit should treat
a request whose charge is not reported, the user chose to drop ceilings (option chosen: "Count
only what is reported"), which replaces the two ceiling choices above and the OpenRouter price
list (see "Prices").

## The choices

- **Release 12 in three parts,** as release 8 was (option chosen: "Three parts, as release 8"):
  12a spending limits; 12b subagents that write, each in its own copy merged back, with fork skills
  that write and each worker's own MCP servers; 12c Claude Code, Codex and Kimi as workers, after
  the main design's measurements for them ("Still to measure" items 8, 9 and 10). Each part has its
  own design, build and pull request.
- **How limits are set:** flags at launch, for a window and `-p` alike, and a `/budget` command
  (option chosen: "Flags + a /budget command"). No limit unless one is set.
- **How the time limit counts:** the user asked for both kinds and for it to be settable (answer:
  "Can we do both and configurable?", then "Flag or settings entry"); asked which was meant, the
  user chose one time limit whose kind is a lasting choice (option chosen: "The kind is a lasting
  choice").
- **At the limit, in a window:** the work stops and the window stays (option chosen: "Stop the
  work, keep the window").
- **Prices:** Anthropic's current models added, and OpenRouter's own figure (option chosen:
  "Anthropic plus OpenRouter's own figure"). Approving section 4, the user asked for OpenRouter's
  own per-token prices if its replies carry no cost ("If openrouter doesn't return the cost with
  the api request their website does lost costs per in and out tokens so get it from there", then
  "Copy price list the look up again when running"). The third review's choice ("Count only what
  is reported") put a reply with no reported cost on the unknown path, which leaves that list
  nothing to price, so it is not built; if the check before the build finds OpenRouter's replies
  carry no cost, the user decides then, with that result, whether to bring list prices back.
- **A charge that is not reported:** counted as unknown, not estimated (option chosen: "Count only
  what is reported").
- **`-p` stopped by a limit:** an exit code of its own (option chosen: "A code of its own").
- **The status line:** inside the parts it has (option chosen: "Inside the parts it has").
- **What the model is told:** its limits, what is used and left, and a pacing hint, on each request
  while a limit is set (option chosen: "Show it, plus a pacing hint"; see section 1).

## 1. The limits and how they are set

A session can have up to three limits. None is set unless the user sets it.

| Limit | Flag | Written as |
|---|---|---|
| Time | `--max-time` | `90s`, `30m`, `1h`, `1h30m` |
| Model requests | `--max-requests` | a whole number above 0 |
| Dollars | `--max-cost` | US dollars, such as `2` or `0.50` |

**How time counts** is a settings entry, `"timeLimitCounts": "working"` or `"wall"`, which
`--time-counts working|wall` overrides for one launch. With neither, it counts working time.
- **Working time** runs only while Tachikoma is doing something: a turn, a subagent, a background
  command, a hook or a check. Waiting for the user does not count, a permission question included.
  It runs while any of these is going on, and time when several overlap is counted once: a
  background command still running while the lead waits on a permission question keeps the clock
  going. It stops only when nothing is going on but waiting for the user.
- **Wall-clock time** runs from launch. With `-p`, where nothing waits for the user, the two are the
  same.

**`/budget`**, in a session:
- `/budget` shows each limit, with what is used and what is left, and how time is counted.
- `/budget time 45m`, `/budget requests 100` and `/budget cost 3` set or change a limit;
  `/budget cost off` (and `time off`, `requests off`) removes one.
- A limit may be lowered below what is already used; it is then reached at once.

**Each launch is a run of its own,** as the main design's "one run" says. Reopening a session with
`--continue` or `--resume` starts the counts at zero, with that launch's flags.

**The status line,** when a limit is set:
- `cost` reads `$0.42 of $2.00`;
- `time` reads `⏱ 14m of 1h`, counted the way the limit counts;
- a new part, `requests`, reads `12 of 50 requests`, shown only with a request limit.

Each turns the warning colour at 80% used, and the error colour once its limit runs out. The 80% is
a display choice, not a measured figure: it was offered as part of the option and the user chose
it.
With no limits set the status line does not change.

**The model sees its limits too** (added 2026-12-09, after the design was approved; option chosen:
"Show it, plus a pacing hint"). The user asked for the design to be checked against Anthropic's
"Unhobbling agent harnesses" (claude.dev, Lance Martin, 2026-12-08), which found that "Claude can't
plan around a limit it can't see, and a limit that's too small stops the work early", and advises:
"Show Claude the real time and token limits it should plan around", "Say whether to finish quickly
or use the resources available", and "keep hard limits as backstops". As first designed, the model
learnt of a limit only when something was refused. Now, when any limit is set, each model request
carries one short line with what is used and what is left of each limit set, and a pacing hint to
use the time available rather than rush. It goes beside the newest tool result or the user's
message, never in the system prompt, whose figures would change on every request and so undo the
prompt cache. The exact words are the user's to approve in the build plan. With no limits set the
model is told nothing new. The limits stay hard backstops: what the model is told changes nothing
about when work is stopped.

## 2. What draws on the limits

**Every model request counts as one request,** whoever makes it: the lead's turns, subagents, the
judge in auto mode, a shortening's summary request, the lesson question, and the skill offer and
draft requests. A retry on the `--fallback` model is another request. Anthropic's own fallback
happens inside one request, so it counts as that request, with all its usage. Each request takes
its place in the count before it is sent, so two participants can never both take the last one.

**Every attempt counts** (option chosen: "Count each attempt"). The Anthropic and OpenAI-format
SDKs retry a failed request up to 2 times by themselves (their default, as installed: the
ChatGPT adapter alone sets `maxRetries: 0`). Those retries stay, with the SDKs' own waits, but
every attempt passes through Tachikoma first and takes a request from the limit; with none left,
the retry is not made and the request fails with the limit's line. Anthropic's token count and
the model lookups are not model requests (no reply comes from a model) and do not count.

**Each attempt is settled before its retry.** An attempt whose charge was not reported (the
connection dropped or timed out after it was sent, or an error came after the reply had begun)
may still be billed, and a retry's reply reports only the retry's own usage. So such an attempt
takes the unknown path (below) before the retry is checked against the limits; in a run whose only
limit is dollars, the retry is then not made. An error the provider sends instead of a reply, such
as a rate-limit or overload error, counts as $0 only where that provider's documentation says
such errors are not billed, checked before the build for Anthropic and OpenRouter; otherwise it
takes the unknown path too.

**When the requests run out,** no new request or subagent starts. Requests already sent may finish,
and the tool calls in their replies may still run, within the other limits. Anything that needed a
request is refused with the limit's line: the next turn, a shortening, the lesson question, and
auto mode's judge. When the judge cannot be asked, auto mode refuses the tool call; it never runs
it unjudged.

**Dollars** come from the price list (see "Prices"). Ollama counts as $0, as it runs locally. A
ChatGPT plan has no dollar price, and none is guessed. A model not in the list has no price.

**A dollar limit holds only if every model that could take part has a price:** the lead,
`--worker`, `--fallback` and `--judge`. If any has none, a dollar limit needs a time or request
limit as well, or the launch is refused with a line naming the model. The same check runs again at
every `/lead` switch, every `/budget` change, every change of worker, and every new model brought in
by a skill's `model` line. A change that fails the check is refused, and the old one stays.

**A dollar limit counts only charges that were reported** (option chosen: "Count only what is
reported"): usage the provider reported, priced from the list, or a cost OpenRouter reported. A
request whose charge was not reported takes **the unknown path**; it is never estimated. That is:
- a request cancelled or cut off part way, or whose connection dropped (it may still be billed;
  today such a request records nothing);
- an attempt that ended in an error after its reply had begun, or an error the provider's
  documentation does not say is free (above);
- an Anthropic fallback attempt that declined before any output, whose price Anthropic leaves open
  (one Anthropic request can run, and bill, both a model and its fallback);
- an OpenRouter reply that carries no cost.

On the unknown path, a run whose only limit is dollars takes no new work, as if the money had run
out, until a time or request limit is added with `/budget`; its line names the unknown charge.
With `-p`, where no one can add one, the run ends with exit code 3. A run that also has a time or
request limit goes on, with its dollar limit counting the reported charges only.

**A dollar limit can be passed,** then, by the requests in flight when it runs out and by charges
that were not reported. The report shows the spend in two parts, next to the limit: confirmed
(reported), and unknown (requests whose charge was not reported, counted by number).

## 3. When a limit runs out

**Before anything new starts,** the controller is asked first: a model request, a tool call, a
subagent, a background command, a hook or a check command. Once time or money runs out, nothing new
starts. Once the requests run out, only new requests and subagents are stopped (section 2).

**When time or money runs out, the work in progress stops,** all of it, in the ways each part stops
today:
- every request in flight is aborted;
- every command's whole process tree is killed: shell commands, background commands, hook commands
  and whatever they started;
- every subagent is stopped;
- MCP tool calls in flight are cancelled; the MCP servers keep running, as after Ctrl-C;
- a command in the sandbox has its process group killed inside the box, as Esc and Ctrl-C do
  today; the session's box itself stays, so its shell and file tools work again once the limit is
  raised. (A box Tachikoma cannot reach turns those tools off until the next launch, as today; a
  stop never removes the box on purpose.)

**Ctrl-C does not change.** It stops the turn in front of the user, as today; background commands
and background subagents go on until `/tasks stop` stops them. Stopping everything at once is the
budget stop's alone. (The main design put Ctrl-C beside time and money here; the session's Ctrl-C
has never stopped background work, and 12a leaves it so.)

**In a window,** one line says which limit ran out, with used against the limit, such as `The time
limit ran out: 1h of 1h (working time). Raise it with /budget to go on.` Dollars and requests get
lines of the same kind; the build plan settles their exact words with the user. The session stays
open: the user can read, scroll, `/export`, `/rewind` and `/budget`. A new prompt is refused with
the same line until the limit is raised or removed.

**With `-p`,** a run the limit stops before it finishes ends with exit code 3. Today `-p` exits 0
when it finishes, 1 when it fails or a permission is declined, and 130 on Ctrl-C; 2 and 3 are not
used. Standard error gets the same line and the totals against every limit, and `--json` gets an
event in the form every `--json` event has:
`{"event":"limit","data":{"limit":"time","used":…,"max":…}}`, where `limit` is `time`, `requests`
or `cost`, and `used` and `max` are seconds, a count of requests, or US dollars. A run that
finishes on its last allowed request exits 0, as any finished run does: using up a limit is not
hitting it. A request that would come after the answer, such as the lesson question or a skill
offer, refused by the limit does not change the exit code; a line says it was skipped.

**Whichever limit stops the work first is the one named.** Each is checked on its own, and the time
and dollar stops stay armed while the last allowed request runs: running out of requests stops
nothing already sent, so if the time runs out during that last request, it is aborted and the time
limit is named.

**A subagent stopped by a limit** reports to the lead as an error result, as a failed subagent does
today. The lead does not see it, since the turn has already ended; the line on screen is what the
user sees.

**Copy mode:** a limit that runs out part way keeps the copy and its changes for review, as Ctrl-C
does today. A limit never throws away work not yet reviewed. With `-p` in `never` mode the copy
stays for `tachi review`.

**The budget is a safeguard,** in the main design's sense ("Errors"): if the controller itself
fails, nothing that needs it runs.

## Prices

**Anthropic.** Before the build, the prices of Claude Fable 5.2 and of Claude Haiku 5.5 are copied
from the claude-api reference, with the date, and the three already in the list (Fable 5.1, Opus
5.5, Sonnet 5.5) are checked against it. Haiku 5.5 has two prices, one for prompts up to 100K
tokens and one above; each request is priced by its own prompt's size.

**OpenRouter: the cost its reply carries.** Before the build, one small request is made with the
user's OpenRouter key, which the user loads with the line given to them (Claude never reads the
key file), to see whether a reply carries its cost.
- **If it does,** OpenRouter models count as priced: each reply's reported cost is its charge, zero
  included, whichever provider served it (`openrouter/auto` included). A reply with no cost takes
  the unknown path (section 2).
- **If it does not,** OpenRouter models have no price, so a dollar limit with one needs a time or
  request limit as well. The user decides then, with the check's result, whether to bring back
  the price list they asked for while approving section 4 (copied at the build, looked up when
  running); a third review found it could not price a reply with certainty, since OpenRouter's
  providers charge different rates for one model.

**The errors that are free:** the same check reads Anthropic's and OpenRouter's documentation for
which errors sent instead of a reply are not billed, and records it with the date (section 2).

**Every other provider** stays as today: no price, so a dollar limit with it needs a time or request
limit as well.

## Testing

The main design's budget tests, less the parts that belong to 12b and 12c:
- many subagents taking the last request at once;
- tool calls after the last request;
- retries and the `--fallback` request: with `--max-requests 1`, an SDK retry is not made;
- each way onto the unknown path (a request cancelled or cut off part way, an error after the reply
  began, an error not documented as free, a declined fallback attempt, an OpenRouter reply with no
  cost): a dollar-only run takes no new work until a time or request limit is added, `-p` ends
  with exit code 3, and a run with another limit goes on;
- a reply lost after its attempt was sent, in a dollar-only run: the SDK's retry is not made;
- an error documented as free costing $0;
- the time running out during the last allowed request: it is aborted, and the time limit named;
- Ctrl-C with a background command and a background subagent running: both go on, as today;
- time running out during a command, which kills its whole process tree;
- changes not yet reviewed in copy mode, kept;
- in the sandbox, a shell and a file tool call that work after the limit is raised, with copy
  mode's changes still waiting for review;
- working time against wall-clock time, and working time when a background command runs while
  the lead waits on a permission question;
- `-p` finishing on its last allowed request (exit 0) and stopped before it finishes (exit 3);
- every `/budget` change, lowering below what is used included;
- the dollar limit's refusals, at launch and at each switch;
- exit code 3 and the `--json` event;
- the status line's text and colours;
- the model's line on its limits: present on each request while a limit is set, with the figures
  as they stand, beside the newest tool result or user message and never in the system prompt;
  absent with no limits;
- OpenRouter's reported cost, zero included, as the charge (if the check finds one).

The user's terminal checklist at the end, as for every release.

## README

The new flags, `/budget` and the `timeLimitCounts` entry. Known limits: a dollar limit can be passed
by requests in flight and by charges that were not reported; a dropped connection or an open-priced
fallback attempt stops a run whose only limit is dollars until a time or request limit is added;
the 80% warning point is a display choice, not measured; in 12a the limits cover only subagents
that read. The known limit "No budget limit (release 12)" is removed.

## Not in 12a

- Subagents that write: 12b.
- Claude Code, Codex and Kimi as workers: 12c, with Claude Code given what is left through
  `--max-budget-usd` and that sum set aside while it runs, and the time limit every such worker
  needs.
  **Note (2026-12-18):** release 12c built Claude Code only. Codex was dropped, as Tachikoma already
  signs in to the ChatGPT plan itself and Codex's own sandbox did not hold on Windows without four
  extra options; Kimi Code moved to the small release after release 12, as its checks need a paid
  login. The set-aside sum, the time limit and the plan's list price (shown, not counted) are in the
  [release 12c design](2026-12-17-tachikoma-release-12c-design.md), with its checks' results under
  "What the checks found"; what the build checked on the real programs is in the
  [release 12c checklist](2026-12-17-tachikoma-release-12c-checklist.md).
- Loops: release 13.
