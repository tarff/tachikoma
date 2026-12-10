# Tachikoma release 12a: the before-the-build checks

Steps 1 to 3 of the release 12a build plan write this file. Every figure here is copied from a named source with
the date it was read; nothing is worked out unless the line says so.

## 1. Anthropic prices

**Read on:** 2026-12-09.

**Sources:**

1. The claude-api skill bundled with Claude Code 2.1.335 (its model table is marked "cached: 2026-11-03"). Files
   read:
   - `SKILL.md`, "Current Models" table and the "Claude Haiku 5.5" paragraph;
   - `shared/models.md`, "Model Descriptions" (each model's notes);
   - `shared/model-migration.md`, the "Pricing" lines of "Migrating to Claude Fable 5.1 from Claude Fable 5",
     "Migrating to Claude Opus 5.5" and "Migrating to Claude Sonnet 5.5", and the openings of "Migrating to Claude
     Haiku 5.5" and "Migrating to Claude Fable 5.2";
   - `shared/prompt-caching.md`, "Economics".
2. Anthropic's public pricing page, `https://platform.claude.com/docs/en/about-claude/pricing.md`, read 2026-12-09:
   "Model pricing" table and footnotes, "Feature-specific pricing" > "Prompt caching" and "Long context pricing".
3. Anthropic's public prompt-caching page, `https://platform.claude.com/docs/en/build-with-claude/prompt-caching.md`
   (the URL the skill's `shared/live-sources.md` gives), read 2026-12-09: its "Pricing" table and note, and
   "Tracking cache performance". (Only its first 100,000 characters were read; the points below were all found
   there or on the pricing page.)

The skill does not give Haiku 5.5's cache prices as dollar figures or say what counts toward its 100K point, and it
says "For a user who is budgeting on the figure, fetch the Pricing row in `shared/live-sources.md` first", so the
user chose (2026-12-09) to fetch sources 2 and 3 for those points.

"Cache write" below means the 5-minute cache write, as in `src/providers/pricing.ts`. All prices are US dollars per
million tokens ("per MTok", "/ MTok").

### 1.1 Claude Fable 5.2 (`claude-fable-5-2`): 4 prices

| Price | Value | Copied from |
|---|---|---|
| input | $8 | `shared/models.md`: "at a lower price ($8 / $40 per MTok; cache reads $0.20/MTok - 0.025x; 5-minute cache writes $10, 1-hour $16; batch $4 / $20)" |
| output | $40 | the same sentence |
| cache read | $0.20 | the same sentence; also `shared/model-migration.md`: "$8 / $40 per MTok input / output (from $10 / $50), 5-minute cache writes $10, 1-hour cache writes $16, cache reads $0.20" |
| cache write | $10 | the same two sentences |

The pricing page's row agrees: "| Claude Fable 5.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> |
$40 / MTok |" (columns: base input, 5m cache writes, 1h cache writes, cache hits and refreshes, output).

### 1.2 Claude Haiku 5.5 (`claude-haiku-5-5`): 8 prices

| Price | Prompt up to 100,000 tokens | Prompt over 100,000 tokens |
|---|---|---|
| input | $0.10 | $0.50 |
| output | $0.50 | $2.50 |
| cache read | $0.01 | $0.05 |
| cache write | $0.125 | $0.625 |

Copied from:

- Input and output, the skill, `shared/models.md`: "at $0.10 / $0.50 per MTok when the prompt is 100K tokens or fewer
  and $0.50 / $2.50 above that"; also `SKILL.md`: "Prices above are for prompts up to 100K tokens ($0.50 / $2.50
  beyond)".
- All eight, the pricing page, "Model pricing" (columns: base input, 5m cache writes, 1h cache writes, cache hits and
  refreshes, output):
  - "| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 /
    MTok | $0.50 / MTok |"
  - "| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok |
    $2.50 / MTok |"
- The prompt-caching page's "Pricing" table has the same two rows, word for word.
- The skill gives the cache prices only as multipliers (`shared/model-migration.md`: "cache reads are 0.1x the input
  rate, 5-minute cache writes 1.25x, and 1-hour cache writes 2x"); the page's dollar figures match those multipliers
  applied to each card's own input rate.

### 1.3 What the 100K point counts

**Which token counts make up "the prompt":** all of a request's input tokens, cache reads and cache writes included.
In the Messages API's reported usage that is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
(my restatement of the prompt-caching page's `total_input_tokens` formula, quoted in the third bullet below).

- Pricing page, "Long context pricing": "Claude Haiku 5.5 is priced by prompt length: a request whose prompt is over
  100,000 tokens pays higher prices. A request’s prompt length counts all of its input tokens, including cache reads
  and cache writes. Each request is priced on its own: a request over the threshold pays the higher prices even when
  part of its prompt is a cache hit, and earlier requests keep the prices they were billed at."
- Prompt-caching page, "Pricing" note: "On a model priced by prompt length, cache reads and cache writes count toward
  a request’s prompt length."
- Prompt-caching page, "Tracking cache performance": "The `input_tokens` field represents only the tokens that come
  **after the last cache breakpoint** in your request, not all the input tokens you sent. To calculate total input
  tokens: `total_input_tokens = cache_read_input_tokens + cache_creation_input_tokens + input_tokens`".

**The exact number, and which side exactly that number falls on:** 100,000 tokens. A prompt of exactly 100,000
tokens is priced on the lower card; only a prompt over 100,000 tokens pays the higher prices.

- Pricing page, "Model pricing": "Claude Haiku 5.5 (for prompts up to 100,000 tokens)" and "Claude Haiku 5.5 (for
  prompts over 100,000 tokens)"; "Long context pricing": "a request whose prompt is over 100,000 tokens pays higher
  prices".
- The skill agrees: `shared/models.md`: "when the prompt is 100K tokens or fewer"; `shared/model-migration.md`: "A
  prompt over 100K tokens is billed on the higher rate card".

### 1.4 The three prices already in the list, compared

`src/providers/pricing.ts` as of commit `ad0a4c0` (comment: "copied 2026-10-22 from the claude-api skill").

| Model | Reference (input / output / cache read / cache write) | `pricing.ts` | Same or different | Copied from |
|---|---|---|---|---|
| Claude Fable 5.1 (`claude-fable-5-1`) | $10 / $50 / $0.25 / $12.50 | 10 / 50 / 0.25 / 12.5 | same | `shared/model-migration.md`: "$10 / $50 per MTok, 5-minute cache writes $12.50, 1-hour cache writes $20, batch $5 / $25 - all as Claude Fable 5 - except **cache reads at $0.25 per MTok**"; pricing page: "\| Claude Fable 5.1 \| $10 / MTok \| $12.50 / MTok \| $20 / MTok \| $0.25 / MTok<sup>1</sup> \| $50 / MTok \|" |
| Claude Opus 5.5 (`claude-opus-5-5`) | $4 / $20 / $0.20 / $5 | 4 / 20 / 0.2 / 5 | same | `shared/model-migration.md`: "$4 / $20 per MTok; 5-minute cache writes $5 and 1-hour cache writes $8; **cache reads $0.20 per MTok (0.05x base input)**"; pricing page: "\| Claude Opus 5.5 \| $4 / MTok \| $5 / MTok \| $8 / MTok \| $0.20 / MTok<sup>2</sup> \| $20 / MTok \|" |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | $2 / $10 / $0.10 / $2.50 | 2 / 10 / **0.2** / 2.5 | **different: cache read** | `shared/model-migration.md`: "**at the same prices** - $2 / $10 per MTok input / output, 5-minute cache writes $2.50, 1-hour cache writes $4, and Claude Sonnet 5's batch rates - except cache reads, at $0.10, half Claude Sonnet 5's rate"; `shared/models.md`: "at the same prices ($2 / $10 per MTok), except cache reads at $0.10"; pricing page: "\| Claude Sonnet 5.5 \| $2 / MTok \| $2.50 / MTok \| $4 / MTok \| $0.10 / MTok<sup>2</sup> \| $10 / MTok \|" |

**Sonnet 5.5's cache read: the user's decision (2026-12-09).** Correct it to $0.10, per the current reference. Step 4
makes the change in `src/providers/pricing.ts`.

## 2. Errors that are not billed

**Read on:** 2026-12-09. Each page was fetched as its public Markdown text, with a generic client name and nothing
else sent. Quotes are copied from that text exactly. Where a page redirected, both the address asked for and the
address served are given.

The question: when a provider sends an error instead of a reply, does its documentation say that error is not
billed? Only a sentence that says so puts an error on a list below. Nothing is inferred from a sentence that says
something else, such as "before it reaches a provider".

### 2.1 Anthropic

**Result: none documented.** No page read says that any HTTP error status, or any error type in a reply's body, is
not billed.

Pages read:

1. `https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback.md` (the page the comment in
   `fromAnthropic`, `src/providers/anthropic.ts`, cites), "How refusals are billed" and "Billing and rate limits". It
   is about refusals, which are not errors: "When that happens, you receive a normal response, not an error, with
   `stop_reason: "refusal"`." Its billing sentences, for the record:
   - "How refusals are billed": "A refusal before any output in any other category, or with a `null` category, is
     not billed. Either way, `content` is empty and token counts appear in `usage`. The request still counts against
     your rate limits."
   - The same section, before that: "a refusal that arrives before any output is billed when its
     `stop_details.category` is `"bio"`, `"frontier_llm"`, or `"reasoning_extraction"`."
   - The same section: "**Mid-stream refusals:** A mid-stream refusal bills the input tokens and the output already
     streamed at normal rates."
   - "Billing and rate limits": "An attempt that declined before producing any output is billed only when its
     refusal category is billed, and its tokens are reported on its `usage.iterations` entry either way. Every attempt
     that produced output, including one that declined partway through its response, is billed separately. The
     `usage.iterations` array is the per-attempt record of what you’re billed."
2. `https://platform.claude.com/docs/en/api/errors.md`, "HTTP errors", "Retries", "Error shapes", "Error codes". It
   lists 400 `invalid_request_error`, 401 `authentication_error`, 402 `billing_error`, 403 `permission_error`, 404
   `not_found_error`, 409 `conflict_error`, 413 `request_too_large`, 429 `rate_limit_error`, 500 `api_error`, 504
   `timeout_error` and 529 `overloaded_error`. No sentence on the page says whether any of them is billed; the one
   line with "bill" in it is "402 - `billing_error`: There’s an issue with your billing or payment information." On
   errors after a reply has begun, "HTTP errors" (link markup removed): "When receiving a streaming response over
   server-sent events (SSE), an error can occur after the API returns a 200 response. In that case, error handling
   doesn’t follow these standard mechanisms."
3. `https://platform.claude.com/docs/en/api/rate-limits.md`, the whole page. No sentence says whether a 429, or any
   error, is billed. (Its billing sentences are about the monthly spend cap and cached tokens.)
4. `https://platform.claude.com/docs/en/build-with-claude/streaming.md`, "Error events" (link markup removed): "The API
   might occasionally send errors in the event stream. For example, during periods of high usage, you might receive an
   `overloaded_error`, which would normally correspond to an HTTP 529 in a non-streaming context". No word on billing
   anywhere on the page.
5. `https://platform.claude.com/docs/en/api/handle-errors.md`: no word on billing, charges or cost anywhere on the
   page.
6. `https://platform.claude.com/docs/en/about-claude/pricing.md`, searched for every sentence about something not
   billed. The only one about an error is under "Web search tool": "A web search that fails with an error is not
   billed." That is a server tool's search, not an error sent instead of a reply; Tachikoma uses no server tools
   (the comment in `fromAnthropic` says so), so it adds nothing to the list.

### 2.2 OpenRouter

**Result: none documented.** No page read says that any HTTP error status, or any error type in a reply's body, is
not billed. Two pages say the opposite can happen.

Pages read:

1. `https://openrouter.ai/docs/api-reference/errors.md`, served from
   `https://openrouter.ai/docs/api_reference/errors-and-debugging.md` ("Errors and Debugging"), the whole page:
   - "When no content is generated": "In some cases, you may still be charged for the prompt processing cost by the
     upstream provider, even if no content is generated."
   - "Error codes" lists 400, 401, 402, 403, 408, 429, 502 and 503, and "Typed error codes" lists the `error_type`
     values; no line of either says whether the error is billed.
   - Sentences that say an error comes before a provider is reached, but say nothing about billing, so they put
     nothing on the list: "Budget errors": "When a guardrail budget, a workspace budget, or the key's own limit is
     spent, the request is rejected with a `403` before it reaches a provider." "Guardrail errors": "On inference
     endpoints (`/chat/completions`, `/responses`, `/messages`), a request can be blocked before it reaches a
     provider".
   - Errors that arrive with a success status, "Mid-stream errors": "OpenRouter sends you the HTTP `200 OK` status
     and headers as soon as the provider accepts the request. That happens before the model produces a single token,
     and an HTTP status is final once sent." and "Every failure after that point is therefore reported inside the
     response instead of in the status. A streaming request receives an SSE error event; a non-streaming request
     receives an error body." "Non-streaming requests": "If the provider returns headers and then fails, you receive
     a `200 OK` whose JSON body holds only an `error` object and no `choices`".
2. `https://openrouter.ai/docs/use-cases/usage-accounting.md`, served from
   `https://openrouter.ai/docs/cookbook/administration/usage-accounting.md` ("Usage Accounting"), the whole page. Its
   only sentences about failures are under "Deferred-Tools Usage", a server feature Tachikoma does not use: "missing
   usage is not evidence that no work was billed", and "Logs and Spend Thresholds": "Spend added after the first model
   turn (later model turns, billed failed attempts, and any billable router-run tool costs)".
3. `https://openrouter.ai/docs/api_reference/limits.md` (linked from the errors page), "Credit limits":
   - "In-flight spending budget": "When the request completes or fails, the hold is replaced by the request's actual
     cost for a short settlement window, and then released."
   - The same section, a sentence like those in item 1, about place and not billing: "A request whose estimated cost
     does not fit alongside your running and recently completed requests is rejected with `402` before it reaches a
     provider, even though your balance is positive."
4. `https://openrouter.ai/docs/faq.md`, searched for every sentence about charges or billing: none is about errors.

### 2.3 What this means for the build

Both lists are empty. By the settling rule in step 9 of the build plan, every attempt that gets an error instead of a
reply, from Anthropic or from OpenRouter, settles as an unknown charge, never as $0. In a run whose only limit is
dollars, any such error (a 429 rate limit, a 529 overload, a 500, a dropped connection) puts the run on the unknown
path: running work finishes and nothing new starts until a time or request limit is added (with `-p`, the run ends
with exit code 3 once it needs something more). A run with a time or request limit as well goes on as before.

## 3a. OpenRouter's cost field, per its documentation

**Read on:** 2026-12-09. **Page:** `https://openrouter.ai/docs/use-cases/usage-accounting.md`, served from
`https://openrouter.ai/docs/cookbook/administration/usage-accounting.md` ("Usage Accounting").

**The field:** `cost`, inside the reply's `usage` object, so `usage.cost`.

- "Cost Breakdown": "`cost`: The total amount charged to your account".
- "Response Format": "Every response includes a `usage` object with detailed token information. The field names
  follow the API you call." Its "Chat Completions" example shows (shortened here)
  `"usage": { "completion_tokens": 2, ... "cost": 0.95, ... "prompt_tokens": 194, ... }`.
- "Usage Information": "This information is included in the terminal `response.completed` or `response.incomplete`
  event for streaming responses, or in the terminal response for non-streaming requests."

**Its unit:** the page says credits, and OpenRouter's FAQ says a credit is counted in US dollars.

- Usage Accounting, "Usage Information": "2. Cost in credits".
- `https://openrouter.ai/docs/faq.md`, read 2026-12-09, "Credit and billing systems": "OpenRouter uses a credit
  system where the base currency is US dollars. All of the pricing on our site and API is denoted in dollars."
- The same FAQ, "Pricing and fees": "For example, on PayGo Standard, purchasing $10 in credits adds $10.00 to your
  credit balance and charges $10.80 by card (without invoicing and before any applicable taxes) or $10.50 by crypto."

**Whether a request must ask for it:** no. The fields that once asked for it are deprecated and do nothing.

- "Usage Information": "No additional parameters are required."
- The same section, "Deprecated Parameters": "On Chat Completions, the `usage: { include: true }` and
  `stream_options: { include_usage: true }` parameters are deprecated and have no effect. The Responses API has no
  equivalent parameter. Full usage details are always included automatically in every response on both APIs."

**The exact request step 3's one probe sends:** a POST to `https://openrouter.ai/api/v1/chat/completions` (the base
URL in `PRESETS`, `src/providers/openai.ts`, plus `/chat/completions`), with the headers `Authorization: Bearer <key>`
and `Content-Type: application/json`, and a JSON body with exactly two fields: `model` (the model named after
`openrouter:`) and `messages` (a `system` message of one short sentence, then one `user` message asking for a
one-word reply, as `toOpenAI` builds them). No `tools`, no `stream` field (the adapter's `complete()` sends none
today, and reads `usage` from one whole reply), no `usage` field, no `stream_options`.

The probe sends no extra field: OpenRouter's documentation says the cost comes in every reply without asking, and
that `usage: { include: true }` is deprecated and has no effect.

## 3b. OpenRouter's cost, as a reply gave it

**Run on:** 2026-12-09, by the user, on their own key: one request, no second.
**Model:** `anthropic/claude-haiku-5.5` (picked from OpenRouter's public model list,
`https://openrouter.ai/api/v1/models`, which gives it prompt 0.0000001 and completion 0.0000005 dollars per token).

**The request:** exactly the one section 3a fixes. A POST to `https://openrouter.ai/api/v1/chat/completions` with the
headers `Authorization` and `Content-Type: application/json`, and a JSON body with two fields only: `model`, and
`messages` (a `system` message "You are a helpful assistant.", then a `user` message "Reply with one word: hello.").
No `tools`, no `stream`, no `usage`, no `stream_options`. The request did not ask for the cost.

**The printed lines, exactly as the probe gave them:**

```
HTTP status: 200
Cost field: yes, at usage.cost, value 0.0000054
Tokens: usage.prompt_tokens = 29
Tokens: usage.completion_tokens = 5
Tokens: usage.total_tokens = 34
Tokens: usage.prompt_tokens_details.cached_tokens = 0
Tokens: usage.prompt_tokens_details.cache_write_tokens = 0
Tokens: usage.prompt_tokens_details.audio_tokens = 0
Tokens: usage.prompt_tokens_details.video_tokens = 0
Tokens: usage.completion_tokens_details.reasoning_tokens = 0
Tokens: usage.completion_tokens_details.image_tokens = 0
Tokens: usage.completion_tokens_details.audio_tokens = 0
Served by model: anthropic/claude-haiku-5.5
```

**Result: replies carry a cost: `usage.cost`, without the request asking for it.**

Check by hand (the builder's arithmetic, not the reply's): 29 prompt tokens x 0.0000001 + 5 reply tokens x 0.0000005 =
0.0000029 + 0.0000025 = 0.0000054 dollars, the same as the reported `usage.cost`, so the reported cost matches the
model list's price for this request.

## 4. The claude-api guide on a countdown after tool results

**Read on:** 2026-12-10 (step 25 of the build plan).

**Source:** the claude-api skill bundled with Claude Code 2.1.340 (its model table is still marked "cached:
2026-11-03"), file `shared/prompt-audit.md`. answers.md item 22 read the one bundled with Claude Code 2.1.335, at that
file's lines 151, 152 and 223; in 2.1.340 the three sentences below are still there, at the same three lines, and are
copied word for word.

- The one that names Claude Sonnet 5.5 and its fix (line 223): "**User text in the wrong place** (targeting Claude
  Sonnet 5.5 or Claude Haiku 5.5): a harness that delivers a user's mid-task message inside a `tool_result` block, or
  as a mid-conversation system message right after a tool result, or, on Claude Sonnet 5.5, adds its own token
  countdown after every tool result on an interactive session, can make the model read the user's words as a
  possible prompt injection. Report each site with its fix from `shared/model-migration.md` -> Migrating to Claude
  Sonnet 5.5 -> Behavioral shifts (user input as a text block after the last `tool_result`, harness notices in a
  separate system message, no harness countdown after tool results on interactive sessions)."
- The one on where a reminder sent each turn goes (line 151): "Remove the repetition and re-test; where a genuinely
  per-turn reminder remains, send it as a turn-scoped (`clear_at`) system message - or a text block after the tool
  results - and never delete earlier copies."
- The one on a clock the code updates (line 152), which lists what is not a limit that may not be real: "Not this
  row: a limit that other code, a config value or a comment shows the harness enforces or the owner chose, even as an
  estimate, which is context (keep-list item 1); a limit in the task's own domain, such as a refund cap or a
  customer's deadline (1e); a cap on reply length (1b, 1f); a line that says time matters, or what to do if a limit is
  reached, and doesn't say how much is left or that it is running short; a clock the code updates as the run goes,
  with or without a budget ("elapsed 340s / 1200s"); a token count, token budget or context warning the code writes
  into the prompt as it runs, which is Group 4, "Budget countdowns"."

**The user's choice (answer 22, with answer 23 for the second id):** on Claude Sonnet 5.5 in a window
(`anthropic:claude-sonnet-5-5` or `openrouter:anthropic/claude-sonnet-5.5`), the model is told its limits only with
the message that starts a turn, never after tool results; every other model, and every model in a `-p` run, is told
them after tool results as well.
