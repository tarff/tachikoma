# Tachikoma release 12a, spending limits, design (2026-12-09)

Release 12a is the budget controller: limits on a session's time, model requests and dollars, which
everything in the session draws on. Release 11 is merged (PR #34, 99f7591). The overall design and
the release order are in [2026-10-22-tachikoma-design.md](2026-10-22-tachikoma-design.md),
"Budgets" and "Release order" item 12.

Every choice below was the user's, on 2026-12-09, from options offered; "option chosen" quotes it.
The four sections of the design were each approved as first shown ("Yes"), the fourth with one
change: OpenRouter's own per-token prices when its replies carry no cost (see "Prices").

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
  "Anthropic plus OpenRouter's own figure"); if OpenRouter's replies carry no cost, its own
  per-token prices, copied at the build and looked up again when running (the user, approving
  section 4: "If openrouter doesn't return the cost with the api request their website does lost
  costs per in and out tokens so get it from there", then "Copy price list the look up again when
  running").
- **`-p` stopped by a limit:** an exit code of its own (option chosen: "A code of its own").
- **The status line:** inside the parts it has (option chosen: "Inside the parts it has").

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

## 2. What draws on the limits

**Every model request counts as one request,** whoever makes it: the lead's turns, subagents, the
judge in auto mode, a shortening's summary request, the lesson question, and the skill offer and
draft requests. A retry on the `--fallback` model is another request. Anthropic's own fallback
happens inside one request, so it counts as that request, with all its usage. The SDKs' own
retries are already off. Each request takes its place in the count before it is sent, so two
participants can never both take the last one.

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

**A dollar limit can be passed** by the requests in flight when it runs out, since a request already
sent may still be billed. The report shows the real spend next to the limit.

## 3. When a limit runs out

**Before anything new starts,** the controller is asked first: a model request, a tool call, a
subagent, a background command, a hook or a check command. Once time or money runs out, nothing new
starts. Once the requests run out, only new requests and subagents are stopped (section 2).

**When time or money runs out, or the user presses Ctrl-C, the work in progress stops,** as Ctrl-C
stops it today:
- every request in flight is aborted;
- every command's whole process tree is killed: shell commands, background commands, hook commands
  and whatever they started;
- every subagent is stopped;
- MCP tool calls in flight are cancelled; the MCP servers keep running, as after Ctrl-C;
- a command in the sandbox is stopped, and so is its container if it has one.

**In a window,** one line says which limit ran out, with used against the limit, such as `The time
limit ran out: 1h of 1h (working time). Raise it with /budget to go on.` Dollars and requests get
lines of the same kind; the build plan settles their exact words with the user. The session stays
open: the user can read, scroll, `/export`, `/rewind` and `/budget`. A new prompt is refused with
the same line until the limit is raised or removed.

**With `-p`,** the run ends with exit code 3. Today `-p` exits 0 when it finishes, 1 when it fails
or a permission is declined, and 130 on Ctrl-C; 2 and 3 are not used. Standard error gets the same
line and the totals against every limit, and `--json` gets an event,
`{"type":"limit","limit":"time","used":…,"max":…}`.

**Whichever limit runs out first wins.** Each is checked on its own.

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

**OpenRouter,** in this order:
1. **The cost its reply carries,** if a check before the build shows that a reply carries one. One
   small request is made with the user's OpenRouter key, which the user loads with the line given to
   them; Claude never reads the key file.
2. **Otherwise, OpenRouter's own per-token prices,** the figures its website shows, from its public
   model list (`openrouter.ai/api/v1/models`, which needs no key):
   - **Looked up when running:** when an OpenRouter model joins a session (at launch, `/lead`,
     worker, fallback or judge), Tachikoma reads that model's input, output and cache prices.
   - **Copied at the build:** the whole list is copied into Tachikoma with its date, and used for a
     model when the lookup fails. The screen then says the price is from the copy and gives the
     copy's date, since a price may have changed since then.
   - If the lookup fails and the model is not in the copy, it has no price for that session (a
     dollar limit with it needs a time or request limit as well).

**Every other provider** stays as today: no price, so a dollar limit with it needs a time or request
limit as well.

## Testing

The main design's budget tests, less the parts that belong to 12b and 12c:
- many subagents taking the last request at once;
- tool calls after the last request;
- retries and the `--fallback` request;
- time running out during a command, which kills its whole process tree;
- changes not yet reviewed in copy mode, kept;
- working time against wall-clock time;
- every `/budget` change, lowering below what is used included;
- the dollar limit's refusals, at launch and at each switch;
- exit code 3 and the `--json` event;
- the status line's text and colours;
- OpenRouter's price: from the reply (if the check finds one), from the lookup, from the copy when
  the lookup fails, and none when the model is in neither.

The user's terminal checklist at the end, as for every release.

## README

The new flags, `/budget` and the `timeLimitCounts` entry. Known limits: a dollar limit can be passed
by requests in flight; the 80% warning point is a display choice, not measured; an OpenRouter price
from the copy may be out of date; in 12a the limits cover only subagents that read. The known limit
"No budget limit (release 12)" is removed.

## Not in 12a

- Subagents that write: 12b.
- Claude Code, Codex and Kimi as workers: 12c, with Claude Code given what is left through
  `--max-budget-usd` and that sum set aside while it runs, and the time limit every such worker
  needs.
- Loops: release 13.
