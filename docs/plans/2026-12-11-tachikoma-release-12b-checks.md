# Tachikoma release 12b: the before-the-build checks

Steps 1, 2 and 10 of the release 12b build plan write this file; step 1 writes section 1. Every
figure here is either copied from the code at the line named or worked out from those lines, and
each says which. The code was read on 2026-12-11 at commit 9136350 on branch `release-12b`.

## 1. How many writers fit

### 1.1 The rule

The design (`docs/plans/2026-12-11-tachikoma-release-12b-design.md:352-362`, "When containers can
start", choice 15): one writer's container may always run beside the lead's box, even past the
rule; more start only while every running box's memory ceiling, the lead's and the proxy's
included, fits in Docker's memory less the 1 GiB Tachikoma leaves for Docker itself. Where Docker
cannot apply memory limits there are no ceilings to add up and writers start up to `--max-tasks`;
that case is not in the table below.

### 1.2 A box's default memory ceiling, from the code

In words: take Docker's memory times the share that 4 GiB is of the memory measured on the PC where
the defaults were chosen, but never less than 4 GiB; cap that at Docker's memory less 1 GiB; round
it down to a whole MiB.

- `src/sandbox/executor.ts:81`: `UNIT`, g is 2^30 bytes and m is 2^20 bytes. GiB and MiB below are
  these.
- `src/sandbox/executor.ts:86`: `BASE.memory` is 4 GiB.
- `src/sandbox/executor.ts:87`: `MEASURED.memory` is 33,518,923,776 bytes (this PC's Docker memory,
  read 2026-11-02). That is 31.2169 GiB (worked: 33,518,923,776 / 1,073,741,824).
- `src/sandbox/executor.ts:91`: `FREE.memory` is 1 GiB, what a default leaves for Docker itself.
- `src/sandbox/executor.ts:132`: `share("memory")` is max(4 GiB, Docker's memory x 4 GiB /
  33,518,923,776).
- `src/sandbox/executor.ts:134`: `scaled` is min(Docker's memory - 1 GiB, share), rounded down to a
  whole MiB.
- `src/sandbox/executor.ts:135-138`: a default under Docker's least memory (6 MiB, `:94`) stops the
  launch; no row below comes near it.
- `src/sandbox/executor.ts:141`: the box's memory is the user's `sandboxLimits.memory` when set,
  else `scaled`. The table uses the default (no value of the user's).
- "Docker's memory" is `docker info`'s `MemTotal` (`src/sandbox/executor.ts:106`, `:115`).

### 1.3 The proxy's ceiling is the box's

- `src/sandbox/sitesNet.ts:26`: the set-up takes the box's "limits (the proxy gets the box's own,
  question 10)".
- `src/sandbox/sitesNet.ts:109` takes `memory` from the limits it is given, and `:115` passes it as
  `--memory` and `--memory-swap`, as the box's own start does (`src/sandbox/executor.ts:327`).
- `src/clilib.ts:665` works the limits once with `boxLimits`; `src/clilib.ts:676` gives that same
  `got.limits` to the proxy and `src/clilib.ts:688` to the lead's box.

So with the allowed sites the launch runs two boxes before any writer, the lead's and the proxy,
each with the same ceiling.

### 1.4 The rows, worked

Row A, Docker memory 8 GiB (8,589,934,592 bytes):

1. share = max(4 GiB, 8 x 4 / 31.2169 = 1.03 GiB) = 4 GiB (`src/sandbox/executor.ts:132`).
2. ceiling = min(8 - 1 = 7 GiB, 4 GiB) = 4 GiB, already a whole MiB
   (`src/sandbox/executor.ts:134`).
3. room = 8 - 1 = 7 GiB (`src/sandbox/executor.ts:91`, the design's rule).
4. Network off or on: the lead's box is 4 GiB; one writer makes 4 + 4 = 8 GiB, over 7. None fits
   by the rule, so only the one always allowed runs: 1 writer.
5. Allowed sites: the lead's box and the proxy are 4 + 4 = 8 GiB, already over 7 before any
   writer. Only the one always allowed runs: 1 writer.

Row B, Docker memory 16 GiB (17,179,869,184 bytes):

1. share = max(4 GiB, 16 x 4 / 31.2169 = 2.05 GiB) = 4 GiB (`src/sandbox/executor.ts:132`).
2. ceiling = min(16 - 1 = 15 GiB, 4 GiB) = 4 GiB (`src/sandbox/executor.ts:134`).
3. room = 16 - 1 = 15 GiB (`src/sandbox/executor.ts:91`).
4. Network off or on: 4 + 2 x 4 = 12 GiB fits in 15; a third writer makes 16, over 15: 2 writers.
5. Allowed sites: 8 + 1 x 4 = 12 GiB fits in 15; a second writer makes 16, over 15: 1 writer.

Row C, Docker memory 31 GiB (33,285,996,544 bytes):

1. share = max(4 GiB, 31 x 4 / 31.2169 = 3.97 GiB) = 4 GiB (`src/sandbox/executor.ts:132`).
2. ceiling = min(31 - 1 = 30 GiB, 4 GiB) = 4 GiB (`src/sandbox/executor.ts:134`).
3. room = 31 - 1 = 30 GiB (`src/sandbox/executor.ts:91`).
4. Network off or on: 4 + 6 x 4 = 28 GiB fits in 30; a seventh writer makes 32, over 30: 6 writers.
5. Allowed sites: 8 + 5 x 4 = 28 GiB fits in 30; a sixth writer makes 32, over 30: 5 writers.

Row C', this PC's Docker memory, 33,518,923,776 bytes (31.2169 GiB, `src/sandbox/executor.ts:87`):

1. share = max(4 GiB, 33,518,923,776 x 4 GiB / 33,518,923,776 = 4 GiB) = 4 GiB
   (`src/sandbox/executor.ts:132`).
2. ceiling = min(31.2169 - 1 = 30.2169 GiB, 4 GiB) = 4 GiB (`src/sandbox/executor.ts:134`).
3. room = 33,518,923,776 - 1,073,741,824 = 32,445,181,952 bytes = 30.2169 GiB
   (`src/sandbox/executor.ts:91`).
4. Network off or on: 28 GiB fits in 30.2169; 32 does not: 6 writers.
5. Allowed sites: 28 GiB fits in 30.2169; 32 does not: 5 writers.

The same arithmetic was run in Node on 2026-12-11, copying `src/sandbox/executor.ts:86-91` and
`:132-134` (a one-off command, not a test, not kept). Its output, Docker memory in bytes first:

```
8589934592 raw share GiB 1.0251 ceiling GiB 4 room GiB 7.0000 on/off writers 1 sites writers 1
17179869184 raw share GiB 2.0502 ceiling GiB 4 room GiB 15.0000 on/off writers 2 sites writers 1
33285996544 raw share GiB 3.9722 ceiling GiB 4 room GiB 30.0000 on/off writers 6 sites writers 5
33518923776 raw share GiB 4.0000 ceiling GiB 4 room GiB 30.2169 on/off writers 6 sites writers 5
```

### 1.5 The table

"Off or on" counts the lead's box and the writers; "allowed sites" counts the lead's box, the proxy
and the writers. Each row's working is in 1.4.

| Docker memory | Ceiling | Room | Off or on: writers | Allowed sites: writers | Working |
|---|---|---|---|---|---|
| 8 GiB | 4 GiB | 7 GiB | 1 (always allowed) | 1 (always allowed) | 1.4, row A |
| 16 GiB | 4 GiB | 15 GiB | 2 | 1 | 1.4, row B |
| 31 GiB | 4 GiB | 30 GiB | 6 | 5 | 1.4, row C |
| 33,518,923,776 bytes (this PC) | 4 GiB | 30.2 GiB | 6 | 5 | 1.4, row C' |

Step 27's tests work the same figures from `boxLimits` itself, never from numbers typed from this
table.

### 1.6 Where this differs from the design's sentence

The design says "1 writer on an 8 GiB Docker, 2 on 16 GiB and 6 on about 31 GiB"
(`docs/plans/2026-12-11-tachikoma-release-12b-design.md:364`). That sentence names no network
mode. Its figures match the network off or on case, because they leave out the proxy: they add up
the lead's box and the writers only (worked, 1.4). With the allowed sites the launch also
runs the proxy with the box's own ceiling (1.3), and the design's own rule counts the proxy's
ceiling (`docs/plans/2026-12-11-tachikoma-release-12b-design.md:357`), so there the counts are 1, 1
and 5. The user confirmed these allowed-sites counts on 2026-12-11 ("Proxy counts").
