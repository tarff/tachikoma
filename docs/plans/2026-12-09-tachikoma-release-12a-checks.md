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
