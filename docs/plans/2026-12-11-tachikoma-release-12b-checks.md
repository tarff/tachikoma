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

## 2. Networks

Step 2 writes this section. The user runs the commands; the builder ran none of them.

### 2.1 What this checks

The design keeps every box from reaching another over the network
(`docs/plans/2026-12-11-tachikoma-release-12b-design.md:338-350`). With the network on, each
writer's box gets "a network of its own instead, as the sites network makes one (`--internal`
aside)" (`:342-343`), while the lead's box stays on Docker's default `bridge`. With the allowed
sites, each writer's box gets its own internal network and the launch's one proxy is joined to each
(`:344-349`). The sites network is made with `--internal`, `--ipv6=false` and
`-o com.docker.network.bridge.gateway_mode_ipv4=isolated` (`src/sandbox/sitesNet.ts:94-97`); the
last option may not be allowed on a network that is not internal. The commands answer:

1. A box on a network of its own, made without `--internal`, cannot reach a small listener in a box
   on Docker's default `bridge`, nor one in a box on another such network, in either direction, and
   can still reach the internet.
2. Which options `docker network create` accepts for that network: with and without the sites
   network's gateway option.
3. A running container already on one internal network can be joined to a second internal network
   with `docker network connect`, has an address there (`docker inspect`), and a box on the second
   network reaches it at that address and reaches nothing on the first network.

### 2.2 How the commands work

- They use only Tachikoma's own box image, `tachikoma-sandbox:5879e9863c31`: the first 12 hex
  characters of the SHA-256 of `sandbox/Dockerfile` with its line endings read as LF, as
  `src/sandbox/image.ts:62-77` names it (worked out with Node on 2026-12-11; this project has no
  `.tachikoma/sandbox.Dockerfile`). Every `docker run` passes `--pull never`, so nothing is
  fetched. Docker was not running when this list was written, so command 1 checks the image is
  here; if it says "No such image", stop there and tell Claude. Do not build or pull.
- Everything made is named `tachi-test-12b-...` and labelled `tachikoma.test=1`. Command 11
  removes all of it by exact name.
- Each box runs a small Node web server on port 8080 that answers with the box's name. 8080 is any
  port above 1023, as the box's user is not root (`sandbox/Dockerfile`, `USER tachi`); Tachikoma
  uses no such number.
- `$probe` asks one address from inside a box and prints one line: `REACHED <url> : <reply>`,
  `NOT REACHED <url> : <error code>`, or `NO ANSWER in 5 s: <url>`. The 5 s only bounds the wait;
  commands 5 and 8 show how fast a box that can be reached answers.
- Each listener that is probed is first asked from inside its own box (commands 5 and 8), so a later
  `NOT REACHED` or `NO ANSWER` means the network, not a dead listener. If one of those says
  `ECONNREFUSED`, the server had not started yet: run that line again.
- Written for Windows PowerShell 5.1. Paste each numbered block whole; a line that ends in `+` or
  `{` carries on to the next. Every flag was checked against `docker <command> --help` on this PC
  (Docker client 29.9.3). The PowerShell quoting of `$listen` and `$probe` was checked by passing
  them to Node on the host, and the probe's three outcomes were seen there.

### 2.3 The commands and what each should print

Command 1. The image and Docker's version.

```
$img = 'tachikoma-sandbox:5879e9863c31'
docker image inspect --format '{{.Id}}' $img
docker version --format '{{.Server.Version}}'
```

Should print: the image's id (`sha256:` and 64 hex characters), then Docker's version.

Command 2. Names and the two scripts. Prints nothing.

```
$t = 'tachi-test-12b'
$gwopt = 'com.docker.network.bridge.gateway_mode_ipv4=isolated'
$run = 'run', '-d', '--pull', 'never', '--label', 'tachikoma.test=1'
$listen = "require('http').createServer((q,s)=>s.end(process.argv[1])).listen(8080)"
$probe = "const u=process.argv[1],t=setTimeout(()=>{console.log('NO ANSWER in 5 s: '+u);" +
  "process.exit()},5000);require(u.split(':')[0]).get(u,r=>r.once('data',d=>{" +
  "console.log('REACHED '+u+' : '+String(d).slice(0,40));process.exit()}))" +
  ".on('error',e=>{console.log('NOT REACHED '+u+' : '+e.code);process.exit()})"
function Get-TestIp($box, $net) {
  (docker inspect -f '{{json .NetworkSettings.Networks}}' $box | ConvertFrom-Json).$net.IPAddress
}
```

Command 3 (question 2). A network without `--internal`, first with the sites network's gateway
option, then without it (twice, for question 1), and what Docker made.

```
docker network create --ipv6=false -o $gwopt --label tachikoma.test=1 "$t-gw"
docker network create --ipv6=false --label tachikoma.test=1 "$t-own1"
docker network create --ipv6=false --label tachikoma.test=1 "$t-own2"
$show = '{{.Name}} internal={{.Internal}} {{json .IPAM.Config}} {{json .Options}}'
docker network inspect -f $show "$t-gw" "$t-own1"
```

Should print: for `$t-gw`, either a network id (64 hex characters: accepted) or Docker's error
(refused); either is the finding. Then two network ids. Then one line per network that exists:
`internal=false`, its subnet and gateway, and its options; if `$t-gw` was refused, an error for it.

Command 4 (question 1). Three listeners: one on each own network, one on Docker's `bridge`.

```
docker @run --name "$t-a" --network "$t-own1" $img node -e $listen "$t-a"
docker @run --name "$t-b" --network "$t-own2" $img node -e $listen "$t-b"
docker @run --name "$t-c" --network bridge $img node -e $listen "$t-c"
```

Should print: three container ids.

Command 5 (question 1). Each listener answers inside its own box.

```
docker exec "$t-a" node -e $probe http://127.0.0.1:8080/
docker exec "$t-b" node -e $probe http://127.0.0.1:8080/
docker exec "$t-c" node -e $probe http://127.0.0.1:8080/
```

Should print: `REACHED http://127.0.0.1:8080/ : tachi-test-12b-a`, then the same for `-b` and `-c`.

Command 6 (question 1). The boxes' addresses, then each crossing, then the internet.

```
$ipA = Get-TestIp "$t-a" "$t-own1"; $ipB = Get-TestIp "$t-b" "$t-own2"
$ipC = Get-TestIp "$t-c" bridge; "a=$ipA b=$ipB c=$ipC"
docker exec "$t-a" node -e $probe "http://${ipC}:8080/"
docker exec "$t-c" node -e $probe "http://${ipA}:8080/"
docker exec "$t-a" node -e $probe "http://${ipB}:8080/"
docker exec "$t-b" node -e $probe "http://${ipA}:8080/"
docker exec "$t-a" node -e $probe https://example.com/
```

Should print: three IPv4 addresses; then, for the four crossings (own network to `bridge`, `bridge`
to own network, own network to the other own network, and back), `NOT REACHED` or `NO ANSWER`;
then `REACHED https://example.com/ : ` and the page's first characters.

Command 7 (question 3). Two internal networks made as the sites network is, a stand-in proxy and a
stand-in lead's box on the first, a stand-in writer's box on the second.

```
docker network create --internal --ipv6=false -o $gwopt --label tachikoma.test=1 "$t-int1"
docker network create --internal --ipv6=false -o $gwopt --label tachikoma.test=1 "$t-int2"
docker @run --name "$t-p" --network "$t-int1" $img node -e $listen "$t-p"
docker @run --name "$t-q" --network "$t-int1" $img node -e $listen "$t-q"
docker @run --name "$t-w" --network "$t-int2" $img node -e $listen "$t-w"
```

Should print: two network ids, then three container ids.

Command 8 (question 3). The two listeners on the first network answer inside their own boxes.

```
docker exec "$t-p" node -e $probe http://127.0.0.1:8080/
docker exec "$t-q" node -e $probe http://127.0.0.1:8080/
```

Should print: `REACHED http://127.0.0.1:8080/ : tachi-test-12b-p`, then the same for `-q`.

Command 9 (question 3). The running stand-in proxy joined to the second network, and its
addresses.

```
docker network connect "$t-int2" "$t-p"
$ipP1 = Get-TestIp "$t-p" "$t-int1"; $ipP2 = Get-TestIp "$t-p" "$t-int2"
$ipQ = Get-TestIp "$t-q" "$t-int1"; "p1=$ipP1 p2=$ipP2 q=$ipQ"
```

Should print: nothing for the connect, then three IPv4 addresses, `p2` in a different block from
`p1` and `q`.

Command 10 (question 3). From the stand-in writer's box: the proxy at its second-network address,
then the lead's stand-in and the proxy at their first-network addresses.

```
docker exec "$t-w" node -e $probe "http://${ipP2}:8080/"
docker exec "$t-w" node -e $probe "http://${ipQ}:8080/"
docker exec "$t-w" node -e $probe "http://${ipP1}:8080/"
```

Should print: `REACHED http://<p2>:8080/ : tachi-test-12b-p`, then `NOT REACHED` or `NO ANSWER`
twice.

Command 11. Remove everything made, by exact name, then look for anything left.

```
docker rm -f "$t-a" "$t-b" "$t-c" "$t-p" "$t-q" "$t-w"
docker network rm -f "$t-gw" "$t-own1" "$t-own2" "$t-int1" "$t-int2"
docker ps -a --filter "name=$t" --format '{{.Names}}'
docker network ls --filter "name=$t" --format '{{.Name}}'
```

Should print: the six container names, then the network names removed (`$t-gw` only if command 3
made it; `-f` keeps a missing one from being an error), then nothing from the last two lines.

### 2.4 The output (pasted after the user ran the commands)

Run on 2026-12-11 by Claude (the coordinator of this build), at the user's request, with Docker
Desktop started (engine 29.9.3): the 11 blocks in one Windows PowerShell 5.1 session, exactly as
written in 2.3, with two differences: a header line (`=== N`) printed before each block's output,
and a 3-second pause after commands 4 and 7, so the listeners had started before commands 5 and 8.

How it is pasted here: the two Docker errors in command 3 came as PowerShell error records; only
Docker's own text ("Error response from daemon: ...") is kept, and each record's other lines
(script path and line, the command echoed, `CategoryInfo`, `FullyQualifiedErrorId`) are left out.
The `network inspect` line in command 3 was 128 characters long; it is wrapped at a space, the
second part indented by two spaces. Nothing else is changed.

```
=== 1
sha256:4612e6d951f2999926cbceda93802bbc5d5027574ffee78b12260025acd1eb16
29.9.3
=== 2
=== 3
Error response from daemon: gateway mode 'isolated' can only be used for an internal network
4cc75257718b815531ba3a845243d09c219297d35f5f795fca0e6eccf4bcc494
04ea542b736214791b0a47b3e0d0e85b0d956149bc70799c8d1742981028f622
tachi-test-12b-own1 internal=false [{"Subnet":"172.23.0.0/16","Gateway":"172.23.0.1"}]
  {"com.docker.network.enable_ipv4":"true"}
Error response from daemon: network tachi-test-12b-gw not found
=== 4
e8dc987ba9b86123cebd01a3e16a5e1eac6ca0e902e0a39a7061e8644e15b9cb
2f9dc7d756d1614218caae0ed97567292eb3dbf3051ab1e4a5a3bbb61fa62fc9
1413588ac46d8a0d423bbada94ad1a9b18f8c0af4de2fe1d017e3248d86b3bb7
=== 5
REACHED http://127.0.0.1:8080/ : tachi-test-12b-a
REACHED http://127.0.0.1:8080/ : tachi-test-12b-b
REACHED http://127.0.0.1:8080/ : tachi-test-12b-c
=== 6
a=172.23.0.2 b=172.24.0.2 c=172.17.0.2
NO ANSWER in 5 s: http://172.17.0.2:8080/
NO ANSWER in 5 s: http://172.23.0.2:8080/
NO ANSWER in 5 s: http://172.24.0.2:8080/
NO ANSWER in 5 s: http://172.23.0.2:8080/
REACHED https://example.com/ : <!doctype html><html lang=en><head><meta
=== 7
ef20fac539bff0b34bd814360d08dfa2b22000a27fcfa18ceef7d4be460f537d
c7432ab3690c8b169d62755507a58b48e47a8022c9aa36b9b578f49fbbb078b8
2cbd737fbf55215d8f42ccf49853dd12c826c7efd363d64eb2ff14347c4139e7
3603a58449727475532d69df3bb346d577202224175da671e50c3a9d55609d51
7417716f6ed2e9ff1c90ab58ab1d6bf8b8a5560f7a76796a62f258278b4239e4
=== 8
REACHED http://127.0.0.1:8080/ : tachi-test-12b-p
REACHED http://127.0.0.1:8080/ : tachi-test-12b-q
=== 9
p1=172.25.0.1 p2=172.26.0.2 q=172.25.0.2
=== 10
REACHED http://172.26.0.2:8080/ : tachi-test-12b-p
NOT REACHED http://172.25.0.2:8080/ : ENETUNREACH
NOT REACHED http://172.25.0.1:8080/ : ENETUNREACH
=== 11
tachi-test-12b-a
tachi-test-12b-b
tachi-test-12b-c
tachi-test-12b-p
tachi-test-12b-q
tachi-test-12b-w
tachi-test-12b-own1
tachi-test-12b-own2
tachi-test-12b-int1
tachi-test-12b-int2
=== end
```

### 2.5 Findings

1. Question 1 holds: a box on a network of its own reached nothing on Docker's `bridge` or on
   another such network, either way (all four crossings: `NO ANSWER in 5 s`; every listener had
   answered inside its own box, command 5), and it still reached the internet (example.com).
2. Question 2: the gateway option is refused without `--internal` ("gateway mode 'isolated' can
   only be used for an internal network"), so a writer's own network with the network on is made
   with `--ipv6=false` and the label only. Docker gave it a subnet with a gateway
   (172.23.0.0/16, gateway 172.23.0.1) and the option `com.docker.network.enable_ipv4=true`.
3. Question 3 holds: `docker network connect` joined the running stand-in proxy to a second
   internal network (it printed nothing), the proxy had an address on each, and the writer's
   stand-in reached it at its second-network address and got `ENETUNREACH` for the lead's
   stand-in and for the proxy's first-network address.

Also seen: on an internal network made with the gateway option, the first container got the
network's `.1` address (the stand-in proxy, 172.25.0.1). Why was not checked: this run did not
inspect that network.
Cleanup removed all 6 containers and the 4 networks that existed (`tachi-test-12b-gw` was never
made), and the last two lines of command 11 printed nothing.

## 3. Copy time

How long a writer's copy takes through a running box, against the same copy on the host, measured
once on a sample of this repo (step 10). In plain words: copying the project's files through a box
took 6 minutes for about 800 files, against 10.5 seconds on the host, about 36 times slower. The
user judged that too slow as it is (3.4 below).

### 3.1 What was measured

Run on 2026-12-11 at commit 2c579af, Docker engine 29.9.3, Node 24.22.1, one run of each, nothing
in parallel, by a script kept outside the repo that calls the step 9 code (`writerCopy` in
`src/sandbox/writerCopy.ts`) as it is. A first attempt failed before copying anything: the data
folder it was given did not exist yet, and `writerCopy` reads that folder's free space first. The
script then made the data folders first and ran once more; the figures below are from that run.

- What was copied: a temporary copy of the repo's top level except `node_modules` and `.git`, made
  for this. It held 904 entries: 810 files, 94 folders, no links. The copy leaves `.tachikoma` out
  (its folder and 2 files), so each copy held 901 entries, 808 of them files.
- Through the box: one container from `tachikoma-sandbox:5879e9863c31` (never pulled), started
  by Tachikoma's own box start (`DockerExecutor.start`) with the network off and the sandbox's
  usual limits, over that temporary folder, labelled `tachikoma.test`. One `writerCopy` through
  it (`box` set) into a second temporary folder.
- On the host: the container removed first, then one `writerCopy` of the same folder without
  `box` into a third temporary folder.
- Both copies held the same entries with the same hashes. Afterwards the container and the three
  temporary folders were removed by exact name, and `docker ps -a --filter label=tachikoma.test`
  listed none.

### 3.2 The figures (measured)

| | Through the box | On the host |
|---|---|---|
| Copy of 808 files (901 entries) | 374.2 s | 10.5 s |
| Per file | 0.463 s (about 2.2 files a second) | 0.013 s (about 77 files a second) |
| Container start, not in the copy's time | 0.6 s | none |

- Through the box the pace was even: each 100 files took between 44 and 51 s.
- Step 9 makes 3 `docker exec` calls per file (the copy-out check, the bytes, the look after), so
  each call took about 150 ms (worked: 0.463 s / 3). Assumed, not tested: the time follows the
  number of files more than their sizes, since each file costs the same 3 calls. The sample did
  not compare files of different sizes.
- The Node process's peak memory: 107 MB after the copy through the box, 121 MB over the whole run
  (`process.resourceUsage().maxRSS`; the `docker` processes it starts are not counted).

### 3.3 The full repo: an ESTIMATE, not measured

- Counted with `find` on 2026-12-11, nothing copied: the repo without `.git` holds 16,546 entries,
  15,757 files (14,947 of them in `node_modules`), 789 folders, no links. Without `.tachikoma`'s 2
  files, a copy would take 15,755 files.
- Estimate through the box: 15,755 x 0.463 s = about 7,300 s, about 2 hours.
- Estimate on the host: 15,755 x 0.013 s = about 205 s, about 3.5 minutes.
- How: the sample's per-file rate times the file count, which assumes the cost per file stays the
  same with smaller files, as 3.2 assumes. Not measured either: the box's walk of the folder comes
  back as one reply held whole in memory, and its time and memory at about 16,500 entries are
  unknown; the sample's walk was 904 entries.

### 3.4 The user's decision

The user's decision, 2026-12-11: too slow as it is; the full repo was not run. Steps 11 to 25 go
ahead. Before step 26, a faster copy through the box (for example, many files per `docker` call)
is proposed, approved by the user and measured again.

### 3.5 The copy time after step 25b: the plan of the run, written before it ran

Step 25b changed the copy through a box: it now takes every file out in one call and looks at
them all in one more call, so a copy of a folder nothing is writing to makes four calls into the
box (the walk, the letter-case look, the take, the look at all files), where step 9 made three per
file. This part says how that copy is timed. It was written and committed before the run and is
not edited afterwards; the result goes in 3.6 and the user's two decisions in 3.7.

- The question: how long does one writer's copy through a running box take after step 25b,
  against the same copy on the host?
- What is copied: a temporary copy, made for the run, of everything at the repo's top level except
  the top-level `node_modules` and `.git`, so files git does not track and files git ignores are
  in it. The copy then leaves out `.tachikoma`, and any `.git` or `.tachikoma` further down.
  Counted on the host by the copy's own rules while this part was written, with nothing copied:
  about 819 files and 19.9 MB. The figures in 3.6 are the run's own, from the copy's manifest.
- Through the box: one container from `tachikoma-sandbox:5879e9863c31` (built here, never
  pulled), started by Tachikoma's own box start (`DockerExecutor.start`) with the network off and
  the sandbox's usual limits, over that temporary folder, labelled `tachikoma.test` and with a
  label holding the run's own name. One `writerCopy` through it (`box` set), into a temporary data
  folder.
- On the host: the container removed first, then one `writerCopy` of the same folder without
  `box`, into a second temporary data folder.
- One run of each copy, on this PC, with nothing else heavy running beside it. Docker's and Node's
  versions are filled into 3.6.
- The script: kept outside the repo and never committed, as in step 10, and changed for this step
  before anything was timed. Its SHA-256 is
  `1ca65f45459edd58b27f5b3f7d5b96882917aea33e84f275035c441071b8048b`, so the result is tied to
  the exact script that ran. Run as `node --import <repo>/node_modules/tsx/dist/esm/index.mjs
  copy-time.mjs <repo> <scratch folder>`. Before it makes anything, it checks that its scratch
  folder, with every link resolved, is not inside the repo and does not hold it, that Docker
  answers and is ready, and that the image is built here. It makes one folder of its own by a
  create that fails if anything is already at that name, makes the temporary folders inside it,
  and removes only what it made. Its `full` mode, for Q4, is not used in this run.
- A run that stops before the copy through the box has started measured nothing, and may be
  started again once the cause is fixed; 3.6 says that it happened and why. Once the copy through
  the box has started there is no second run without asking the user, and a second run is
  recorded as a second run.

What 3.6 will report, with no folder paths:

- the date and commit; Docker's and Node's versions;
- the file count and bytes, from the box copy's manifest;
- both times; for the run's two copies of the same files, seconds per file and per megabyte
  (1,000,000 bytes), through the box and on the host;
- against step 10, seconds per file only (0.463 s through the box and 0.013 s on the host then),
  since step 10 recorded no byte total and its sample was not the same files;
- the calls into the box while the copy ran, by kind (the walk, single looks, the take, the look
  at all files, single-file takes), and how many files were taken again;
- the peak memory of the host's Node process only (not Docker's client programs, not the box);
- that the two manifests agree, link destinations included; each clean-up check;
- then the full project, headed as an ESTIMATE and not measured: its file count and bytes as the
  script counts them in this run; the estimate by files and the estimate by bytes, both given;
  four times the bytes as the file data a full run would write, beside the free space the script
  read; and the note that a project with large folders may do worse than either estimate.

The checks, each stated on its own in 3.6:

1. the script ended with exit code 0;
2. its output says the two manifests hold the same entries, hashes and link destinations;
3. the Docker query for containers with the run's label succeeded and listed none, in the
   script's output and once more by hand; `docker ps -a --filter label=tachikoma.test` is also
   shown, for anything left by something else;
4. the run's own folder, and so the sample and the two data folders in it, does not exist;
5. `git status --short` in the repo shows only this file and the user's own untracked files;
6. the count's self-check passed: counted over the sample by the copy's rules, it gives the host
   manifest's file count and byte sum;
7. 3.5 was committed before the run and is unchanged; 3.6 holds every figure listed above; this
   file is CRLF and ASCII with no line over 100 characters.

Known limits:

- One run of each copy, so there is no spread; one machine.
- The sample is the repo's top level without `node_modules`, so it has few deep folders and few
  large folders.
- Old against new is per file only, on different files.
- The full-project figure is an estimate unless the full run is made (Q4).
- What step 25b left slow: for every file, the walk to it lists each folder on the way, once in
  the take and once in the look, so that work grows faster than the number of files in a folder;
  and the look reads every file a second time. The sample's number includes both.

There is no target. Nothing in the code or in step 10's data supports a time that counts as fast
enough, so the user sees the measured number and the full-project estimate, and decides whether
the time is usable (Q3) and whether the full project is copied through the box once before step
26 (Q4). Both answers are recorded in 3.7 before step 26 starts.

### 3.6 The copy time after step 25b: the result (measured)

In plain words: through the box the copy now took 76.4 s for 819 files, about 0.09 s a file,
against 0.463 s a file in step 10, so about five times faster per file. The same files on the
host took 11.5 s, so the box is still about 6.6 times slower than the host. The four calls into
the box were most of the time: the take and the look at all files took about 32 s and 37 s.

- Run on 2026-12-12 (08:29:51 to 08:31:23 UTC), once, as 3.5 says, at commit 24a4e3f3 (the code
  of f84bce7d; 24a4e3f3 adds only 3.5). Docker engine 29.9.3, Node 24.22.1. The run did not stop
  early and was not run a second time.
- The sample folder held 915 entries: 821 files, 94 folders, no links. Each copy, by its manifest:
  912 entries, 819 files, 19,859,479 bytes, none left out. The sample is 6,042 bytes larger than
  3.5's count (19,859,479 against 19,853,437), because the checks file, which is inside the
  sample, grew by 3.5's own text (24,485 to 30,527 bytes).

| | Through the box | On the host |
|---|---|---|
| Copy of 819 files, 19,859,479 bytes | 76.4 s | 11.5 s |
| Per file | 0.0933 s | 0.0140 s |
| Per megabyte (1,000,000 bytes) | 3.849 s | 0.578 s |
| Container start, not in the copy's time | 0.6 s | none |
| Container removal, confirmed | 0.3 s | none |

- Against step 10, seconds per file only: through the box 0.463 s then and 0.0933 s now; on the
  host 0.013 s then and 0.0140 s now. Step 10 recorded no byte total and its sample was not the
  same files (808 files then), so this compares per file and nothing more.
- Calls into the box while the copy ran, by kind (count, time): the walk 1 (5.6 s); single looks
  1 (0.2 s, the letter-case look); the take 1 (31.8 s); the look at all files 1 (37.3 s);
  single-file takes 0. In total 4 calls, 74.9 s of the 76.4 s. Files taken again: none.
- Peak memory of the host's Node process only (not Docker's client programs, not the box): 84 MB
  after the copy through the box, 86 MB over the whole run.
- The two manifests hold the same entries, kinds and hashes, link destinations compared too (the
  sample had no links, so there were none to compare).
- Clean-up: the container was removed and the query for containers with the run's label listed
  none; the run's own folder, the sample and both data folders were each checked gone.

The checks from 3.5:

1. The script ended with exit code 0.
2. Its output says: "the two manifests hold the same entries, hashes and link destinations:
   true".
3. The query for containers with the run's label succeeded and listed none, in the script's
   output ("containers with this run's label left: none") and by hand afterwards (exit 0, no
   ids). `docker ps -a --filter label=tachikoma.test` listed no containers.
4. The run's own folder does not exist, and so neither do the sample and the two data folders
   in it (checked by the script and by hand).
5. `git status --short` showed only the user's own untracked files (the checks file had no
   change since 3.5's commit).
6. The count's self-check passed: over the sample it counted 819 files and 19,859,479 bytes,
   equal to the host manifest's.
7. 3.5 was committed (24a4e3f3) before the run started and is unchanged; the script that ran has
   the SHA-256 3.5 gives; this part holds every figure 3.5 lists; this file is CRLF and ASCII
   with no line over 100 characters.

The full project: an ESTIMATE, not measured.

- Counted on the host during the run, read-only, by the copy's rules: 15,766 files, 199,233,282
  bytes (about 199 MB).
- Through the box: by files, 0.0933 s x 15,766 = about 1,471 s (about 25 minutes); by bytes,
  3.849 s per MB x 199.2 MB = about 767 s (about 13 minutes).
- On the host: by files about 221 s; by bytes about 115 s.
- A full run would write about 797 MB of file data (four times the bytes: two copies, each
  holding the project twice). The free space on the scratch disk, read by the script during the
  run: 282,812 MB.
- A project with large folders may do worse than either estimate: the take and the look list
  each folder on the way to every file, so that work grows faster than the number of files in a
  folder, and `node_modules` holds large folders that the sample does not. Not measured either:
  the walk's one reply for about 16,500 entries, held whole in memory.

### 3.6.1 The full run: the plan, written before it ran

The user's answers after 3.6: the time through the box is usable, with the slow part that is left
(the per-file folder listing in the take and in the look at all files, and the second read of
every file) noted as a later improvement; and yes, the full project is copied through the box
once before step 26. This part says how that one run is made. It was written and committed before
the run and is not edited afterwards; its result goes in 3.6.2, and both answers in 3.7.

- The question: how long does one writer's copy of the whole project take through a running box,
  against the same copy on the host?
- What is copied: the repo itself, with no sample. The copy leaves out `.git` and `.tachikoma`
  (and any `.git` or `.tachikoma` further down); `node_modules`, files git does not track and
  files git ignores are in it. Counted on the host while this part was written, by the copy's own
  rules, with nothing copied: 15,766 files and about 199 MB. The figures in 3.6.2 are the run's own.
- Through the box: one container from `tachikoma-sandbox:5879e9863c31` (built here, never
  pulled), started as in 3.5 but over the repo itself, labelled `tachikoma.test` and with a label
  holding the run's own name. One `writerCopy` through it, into a temporary data folder.
- **The repo is mounted read-only, by Docker** (the user's answer 82). Tachikoma's own box start
  always mounts its folder so the box can write, and has no setting for this; no source file is
  changed. The script's own runner, the one that counts the calls, adds Docker's read-only mark to
  that one mount as the start command passes through it. Before any copy, the script asks Docker
  how the folder is mounted in the started container, and stops if it is not read-only. This is
  the one difference from live mode, where the box may write. Assumed, not measured: a read-only
  mount reads at the same speed as a writable one.
- On the host: the container removed first, then one `writerCopy` of the repo without `box`, into
  a second temporary data folder.
- One run of each copy, on this PC, with nothing else heavy running beside it, and nothing run in
  the repo while it runs.
- The script: the same one as 3.5, unchanged (SHA-256
  `1ca65f45459edd58b27f5b3f7d5b96882917aea33e84f275035c441071b8048b`), run with `full` as its
  third argument: `node --import <repo>/node_modules/tsx/dist/esm/index.mjs copy-time.mjs <repo>
  <scratch folder> full`. In this mode it makes no sample: its own folder holds only the two data
  folders.
- Before the container starts, it lists every entry under the repo (`.git`, `node_modules`,
  ignored and untracked files included) with its kind, size, modified time and, for a link, where
  it points, and lists it again after the container is removed. A difference is printed path by
  path for the user to judge. The list compares details, not contents, and cannot show that
  nothing was written and put back: the read-only mount is what protects the repo, and the list is
  a check alongside it. The user's own programs changing a file meanwhile would show up in it too.
  Read once while this part was written: 17,801 entries, in about 1 s.
- Disk: just before the container starts, the script reads the scratch disk's free space and
  stops if it is less than four times the counted bytes. Four times (two copies, each holding the
  project twice) is the size of the file data alone, not an exact figure for the disk used. While
  this part was written: about 797 MB of file data against about 282,950 MB free.
- The same rerun rule as 3.5: a run that stops before the copy through the box has started
  measured nothing and may be started again once the cause is fixed, and 3.6.2 says so; after
  that, no second run without asking the user.

What 3.6.2 will report: the same figures as 3.6, for the whole project, as measured (not an
estimate), with the read-only mount named beside them as the one difference from live mode; the
two estimates in 3.6 beside the measured time; what Docker said about the mount; the free space
the script read and four times the bytes; and the before-and-after list's result.

The checks, each stated on its own in 3.6.2: 3.5's checks 1 to 7, with these changes.

- Check 4: the run's own folder, and so the two data folders in it, does not exist.
- Check 6: the full mode's own count check: the fresh count of the whole project, by the copy's
  rules, gives the full host manifest's file count and byte sum. Check 2 still compares the host
  and box manifests in full.
- Check 7: 3.6.1 was committed before the run and is unchanged.
- Three more: 8. Docker reported the folder mounted read-only before any copy; 9. the free space
  was read just before the run and was enough; 10. the before-and-after list showed no
  difference, or its differences are listed for the user.

Known limits: one run, so no spread; one machine; the read-only mount, as above; the repo is read
as it is, so a file changed between the two copies would make the manifests differ (check 2 would
fail and say so, not hide it); and the box's walk of the whole project comes back as one reply
held whole in memory, which this run measures only as the host process's peak memory.

### 3.6.2 The full run: the result (measured)

In plain words: copying the whole project, 15,766 files, through the box took 1,973 s (about 33
minutes), 0.125 s a file. That is slower than both estimates in 3.6 (about 25 minutes by files,
about 13 minutes by bytes), as 3.6 warned it might be. The same copy on the host took 74 s, 0.005 s
a file, so the box was about 26 times slower than the host here. Step 10's estimate for its old
route was about 2 hours. One difference from live mode: Docker mounted the repo read-only.

- Run on 2026-12-12 (08:44:56 to 09:19:19 UTC), once, as 3.6.1 says, at commit 24dac266 (the
  code of f84bce7d; the commits after it add only this file's parts). Docker engine 29.9.3, Node
  24.22.1. The run did not stop early and was not run a second time.
- **The repo was mounted read-only by Docker, the one difference from live mode.** Docker said
  `/work` was mounted with `RW=false` before any copy. Assumed, not measured: a read-only mount
  reads at the same speed as a writable one.
- The project, counted on the host just before the run: 15,766 files, 199,242,952 bytes. Each copy,
  by its manifest: 16,554 entries, 15,766 files, 199,242,952 bytes, none left out.
- Disk, read just before the container started: four times the bytes is about 797 MB of file
  data, against 282,896 MB free.

| | Through the box | On the host |
|---|---|---|
| Copy of 15,766 files, 199,242,952 bytes | 1,973.2 s | 74.4 s |
| Per file | 0.1252 s | 0.0047 s |
| Per megabyte (1,000,000 bytes) | 9.903 s | 0.373 s |
| Container start, not in the copy's time | 0.7 s | none |
| Container removal, confirmed | 0.4 s | none |

- Against the estimates in 3.6: through the box, 1,973 s measured against 1,471 s by files and
  767 s by bytes; on the host, 74 s measured against 221 s by files and 115 s by bytes.
- Against the sample in 3.6, per file: through the box 0.0933 s there and 0.1252 s here; on the
  host 0.0140 s there and 0.0047 s here.
- Calls into the box while the copy ran, by kind (count, time): the walk 1 (157.9 s); single
  looks 1 (0.3 s, the letter-case look); the take 1 (953.1 s); the look at all files 1 (832.5 s);
  single-file takes 0. In total 4 calls, 1,943.8 s of the 1,973.2 s. Files taken again: none.
- Peak memory of the host's Node process only (not Docker's client programs, not the box): 261 MB,
  after the copy through the box and over the whole run.
- The two manifests hold the same entries, kinds and hashes, link destinations compared too (the
  project has no links, so there were none to compare).
- The before-and-after list: 17,805 entries both times; one difference, listed here for the user.
  The `.git` folder's own modified time moved from 08:44:46 to 08:45:05 UTC, during the copy
  through the box, with no entry under it added, removed or changed. Looked at afterwards, no
  entry in `.git` or one level below it has a time within the run, so something made a
  short-lived entry directly in `.git` and removed it. What made it was not identified. The box
  did not: Docker mounted the repo read-only (`RW=false`), and the script writes nothing there.
  This session's own hooks write files directly into `.git`, so the session's own activity is
  the likeliest source; that was not checked further. The difference does not affect the
  timing, the two copies agree, and `.git` is left out of both copies.
- Clean-up: the container was removed and the query for containers with the run's label listed
  none; the run's own folder and both data folders were each checked gone.

The checks from 3.6.1:

1. The script ended with exit code 0.
2. Its output says: "the two manifests hold the same entries, hashes and link destinations:
   true".
3. The query for containers with the run's label succeeded and listed none, in the script's
   output and by hand afterwards (exit 0, no ids). `docker ps -a --filter label=tachikoma.test`
   listed no containers.
4. The run's own folder, and so the two data folders in it, does not exist (checked by the script
   and by hand).
5. `git status --short` showed only the user's own untracked files (the repo had no change since
   3.6.1's commit).
6. The full mode's count check passed: the fresh count of the whole project gave 15,766 files and
   199,242,952 bytes, equal to the full host manifest's.
7. 3.6.1 was committed (24dac266) before the run started and is unchanged; the script that ran has
   the SHA-256 3.5 gives; this file is CRLF and ASCII with no line over 100 characters.
8. Docker reported the folder mounted read-only (`RW=false`) before any copy.
9. The free space was read just before the container started (282,896 MB) and was more than four
   times the bytes (about 797 MB).
10. The before-and-after list showed one difference, listed above (the `.git` folder's own
    modified time).

### 3.7 The user's decisions

- **Is the time through the box usable (Q3)?** The user's answer, 2026-12-12, given on the
  sample's figures in 3.6, before the full run: usable. The slow part that is left, the per-file
  folder listing in the take and in the look at all files and the second read of every file, is
  recorded as a later improvement. In the full run (3.6.2) those two calls took 1,786 s of the
  1,973 s.
- **Should the full project be copied through the box once before step 26 (Q4)?** The user's
  answer, 2026-12-12: yes, one full run. It was made once (3.6.2), with the repo mounted read-only
  by Docker: 1,973 s through the box and 74 s on the host for 15,766 files, the two copies alike,
  every check passed, and one difference in the before-and-after list, listed there.

Both decisions are recorded, so step 26 may start.

## 4. Merge time through a box

How long a merge of a writer's changes takes through a running box, stage by stage, before
anything in it is batched, and again afterwards. This is part of the fast-merge plan, approved by
the user on 2026-12-15: its step 1 writes this plan of the run, step 2 runs it (4.2) and records
the user's decisions (4.3), and step 10 measures the merge again once the chosen stages are batched.

### 4.1 The plan of the run, written before it ran

This part says how the merge is timed. It was written and committed before anything was timed
and is not edited afterwards; the result goes in 4.2 and the user's decisions in 4.3.

- The question: how long does a merge of a writer's copy take through a running box today, which
  stages take the time, how many calls into the box each stage makes, and how long the undo of a
  merge that fails part way takes, against the same merge with no box?
- The fixture (the user's answer to Q2): a folder holding 100 small text files in one existing
  folder; a writer's copy of it, taken through the box with the real `writerCopy`; then, in that
  copy, 200 files added in one new folder, 50 of the existing files changed and the other 50
  deleted. Every file is a few bytes of text. The shape is copy mode's only (Q3): the box runs
  over a session copy's `work` folder inside a data folder, which also holds the writer's copy,
  the backups and the merge lock. The script points Tachikoma's data folder setting at a folder
  of its own, so nothing falls back on the user's data folder.
- The boxes: containers from `tachikoma-sandbox:5879e9863c31` (built here, never pulled), each
  started by Tachikoma's own box start (`DockerExecutor.start`) with the network off and the
  sandbox's usual limits, labelled `tachikoma.test` and with a label holding the run's own name.
  Run A and run B each have a box of their own, over a copy of the same files; each box is
  removed, and its removal confirmed by the label, when its run ends.
- Run A, one whole merge by the production path: the real `mergeCopy`, which takes the merge
  lock, checks again under it, records the files for Restore code, writes, and tells the records
  how it ended. It is given a real permission gate in "project" mode, which asks nothing for
  ordinary files (a question would be refused and fail the run), and a recorder backed by a real
  `Checkpoints` store over the box's workspace. Labelled as it is: the session's own wrapper round
  that store (the gap record and the "copy not kept" line) is replaced by a thin stand-in in the
  script, as a whole session cannot be built there; a copy or a row it could not keep fails the
  run.
- The control, read-only, on run B's box before run B starts: one batched look (`lookMany`) at
  the 300 changed paths. It shows what the box's own work costs for 300 looks when no program is
  started per file. It says nothing about backups, bytes, records or the undo.
- Run B, a merge that fails at its last file and is undone, on its own copy of the same fixture,
  by `checkMerge` and `writeMerge` called directly. Labelled so: `mergeCopy` has no hook for the
  failure, so run B has one check, no lock and no records. The failure is thrown from
  `writeMerge`'s test hook at the last planned file's "read" point, which today comes after every
  earlier file has been moved and before the last one is. Before it throws, the hook looks at
  every planned file through the box, and the run is invalid unless every file but the last holds
  its merged state and the last does not. Time up to the throw is the write; time after it is the
  undo, the failing file's own clean-up call among it. The undo is not changed by the fast-merge
  plan and starts from the same state before and after it (every file but the last moved, the
  last not), so its figure is expected to stay about the same at step 10. The write before the
  throw does its work in another order after the plan (every file named, written and checked
  before the first move), which is part of what is compared.
- Run C: the same merge as run A, by `mergeCopy` with the same kind of gate and recorder, into a
  host folder holding the same files, with no box, for comparison.
- One run of the script, on this PC, with nothing else heavy beside it. A run that stops before
  run A's first check measured nothing and may be started again once the cause is fixed; 4.2 says
  that it happened and why. After that there is no second run without asking the user, and a
  second run is recorded as one.
- The script: kept outside the repo and never committed. Its SHA-256 is
  `e7cfc0f6736fde5de45e198642c421af389cb21aa05e708ad77cbd79611e752d`, so the result is tied to
  the exact script that ran. Run as `node --import <repo>/node_modules/tsx/dist/esm/index.mjs
  merge-time.mjs <repo> <scratch folder>`. Before it makes anything it checks, in this order,
  that its scratch folder, with every link resolved, is not inside the repo and does not hold it,
  that Docker answers and is ready, and that the image is built here. It makes one folder of its
  own by a create that fails if anything is already at that name, makes everything else inside
  it, and removes only that folder and the containers with its label. Its clean-up runs whatever
  happened before it, and its last label query must itself succeed.

How time is attributed:

- Every call into the box is recorded with its kind (the request's operation, with the answer's
  kind for a look or a copy out, so a look that found nothing there is told apart; or the raw
  byte program's direction), its time, and the stage it started in. A call for one file is also
  recorded with that file's kind of change (added, changed, deleted), read from the path it
  names. A call for many files is recorded as "mixed": no time per kind of change is worked out
  for it.
- The stages of runs A and C are told apart by `mergeCopy`'s own stage calls and by the record
  calls: the first check (with the host's listing of the changes and the decision, which asks
  nothing); waiting for the lock; the check under the lock; the records, from the first record
  call to the end of the last; the write, from there to the first time the records are told how
  it ended; and what follows. Run B's stages: the check, the write up to the throw, and the undo.
- Host work is measured, not subtracted blind. Run B's proof look has a stage of its own, marked
  as the script's; its time is taken out of the write and the undo, and out of any call open
  around it (none today). The script's own bookkeeping around each call is clocked too. Today no
  call stays open while the host works, so a stage's host time is its time less its calls' time
  and less that bookkeeping, and this version of the script reports it so.

What 4.2 will report, with no folder paths:

- the date and commit; Docker's and Node's versions;
- in plain words first: how long the merge took through the box and with no box, calls per file,
  seconds per call, which stage took the most, and how long the undo of the failed merge took;
- per stage of each run: seconds; calls by kind, with the mean seconds a call of each kind;
  one-file calls per file by kind of change; box time and host time; the host process's peak
  memory, labelled as that only; the size in bytes of the largest request and the largest reply;
- the control's seconds;
- for each stage, its calls times the mean time of the cheapest kind of call measured (a look at a
  path that is not there), labelled an ESTIMATE of what starting the calls costs. It is neither
  the least nor the most the stage can save: the cheapest call still does some file work, and a
  batched call does file work of its own. For looks the control gives a direct figure as well.
  For backups, bytes and records, nothing but step 10's run measures the batched stage;
- every check below.

The checks, each stated on its own in 4.2:

1. the script ended with exit code 0;
2. its output says that after run A the box's folder held exactly the merged tree, read through
   the box while it ran; that run B's check before the throw passed; that after run B the box's
   folder held exactly the base tree and the log ended "undone"; and that after run C the host
   folder equals run A's result;
3. runs A and C asked no question, kept every record, and ended done;
4. the Docker query for containers with the run's label succeeded and listed none, in the
   script's output and once more by hand; `docker ps -a --filter label=tachikoma.test` is also
   shown, for anything left by something else;
5. the run's own folder does not exist;
6. `git status --short` in the repo shows only this file and the user's own untracked files;
7. 4.1 was committed before the run and is unchanged; 4.2 holds every figure listed above; this
   file is CRLF and ASCII with no line over 100 characters.

Known limits:

- One run of each, so there is no spread; one PC.
- Small files; all the added files in one new folder; one existing folder; copy mode's shape only
  (Q3).
- Run A's and run C's records go through a stand-in for the session's wrapper; run B has no lock,
  no second check and no records.
- After the plan, batched calls give no time per kind of change ("mixed").
- The peak memory is the host's Node process's own, not that of Docker's client programs or the
  box.

There is no target (Q4). Nothing in the code or in the earlier measurements supports a time that
counts as fast enough, so the user sees the figures in 4.2 and decides which stages to batch; the
answers are recorded in 4.3 before step 3 starts.

### 4.2 The result (measured)

In plain words: through the box, one merge of 300 changed files (200 added, 50 changed, 50
deleted) took 381.8 s, about 6 and a half minutes. The same merge with no box took 21.0 s, so the
box made it about 18 times slower. The merge made 2,601 calls into the box, about 8.7 for each
file, and a call took 0.14 s on average (0.129 s to 0.158 s, by kind). The write was the slowest
stage: 241.1 s, 63% of the merge. Nearly all the time was the calls themselves; the host's own
work was 16.6 s of the 381.8 s. A merge that failed at its last file took 209.2 s (about 3.5
minutes) to undo, in 1,398 calls, after a write of 236.1 s.

- Run on 2026-12-15 (00:23:51 to 00:39:12 UTC, 15 minutes 21 seconds in all), once, as 4.1 says,
  at commit d0a9bd82 (it adds only 4.1; the code is that of b972d867, whose only change is the
  package lock). Docker engine 29.9.3, Node 24.22.1. The run did not stop early and was not run a
  second time. The script that ran has the SHA-256 4.1 gives, checked just before and just after.
- The fixture as 4.1 says: 200 files added in one new folder, 50 changed and 50 deleted in one
  existing folder, each a few bytes of text.
- Calls counted over the whole run: 5,900 (run B's proof look not among them), the same as step
  1's estimate of about 5,900.
- Containers: run A's started in 0.5 s and run B's in 0.9 s; their removals, confirmed by the label
  query, took 0.7 s and 0.3 s. None of this is in any stage's time.
- Peak memory of the host's Node process only (not Docker's client programs, not the box): 134 MB
  after run A, 143 MB after run B, 157 MB over the whole run.

The merge, stage by stage, through the box (run A) and with no box (run C). "Host" is the stage's
time less its calls' time and less the counting's own time, which was 0.1 s in run A's write and
0.0 s in every other stage.

| Stage | Run A, s | Calls | Box, s | Host, s | Run C, s |
|---|---|---|---|---|---|
| First check (with the host's listing and the decision) | 40.7 | 300 | 40.2 | 0.5 | 0.5 |
| Waiting for the lock | 0.0 | 0 | 0.0 | 0.0 | 0.0 |
| Check under the lock | 41.0 | 300 | 40.6 | 0.4 | 0.4 |
| Writing, before the first record | 0.0 | 0 | 0.0 | 0.0 | 0.0 |
| Records for Restore code | 56.2 | 400 | 54.4 | 1.8 | 2.9 |
| Write | 241.1 | 1,601 | 229.8 | 11.2 | 13.8 |
| After the write | 2.8 | 0 | 0.0 | 2.8 | 3.3 |
| In all | 381.8 | 2,601 | 365.1 | 16.6 | 21.0 |

Run C made no calls into the box, so all its time is host time.

Run A, each stage's calls by kind (count, total seconds, mean seconds a call), its one-file calls
per file by kind of change, and its largest request and reply:

- First check: a look at a path not there 200 (26.0 s, 0.130 s); a look at a file 100 (14.3 s,
  0.143 s). Per file: added 1.00, changed 1.00, deleted 1.00. Calls for many files 0; calls naming
  no file of the fixture 0. Largest request 66,859 bytes, largest reply 212 bytes.
- Check under the lock: a look at a path not there 200 (26.2 s, 0.131 s); a look at a file 100
  (14.5 s, 0.145 s). Per file: added 1.00, changed 1.00, deleted 1.00. Many files 0; no fixture
  file 0. Largest request 66,859 bytes, reply 212 bytes.
- Records: a copy out of a path not there 200 (25.9 s, 0.129 s); a copy out that opened a file 100
  (14.5 s, 0.145 s); the raw program reading a file out 100 (14.0 s, 0.140 s). Per file: added
  1.00, changed 2.00, deleted 2.00. Many files 0; no fixture file 0. Largest request 66,862 bytes,
  reply 164 bytes.
- Write: a copy out that opened a file 100 (13.9 s, 0.139 s); a look at a path not there 201
  (27.2 s, 0.135 s); a look at a file 100 (14.7 s, 0.147 s); the raw program writing a file in 250
  (34.7 s, 0.139 s); the raw program reading a file out 100 (14.6 s, 0.146 s); swapCheck 250
  (36.3 s, 0.145 s); swapEnd 300 (47.5 s, 0.158 s); swapStart 300 (40.8 s, 0.136 s). Per file:
  added 1,001 calls / 200 files = 5.00, changed 350 / 50 = 7.00, deleted 250 / 50 = 5.00. Many
  files 0; no fixture file 0. Largest request 67,271 bytes, reply 228 bytes.
- **The "added" figure in the write is one call in 200 too high.** The script counts the one look
  at the new folder as an "added" call (`merge-time.mjs` line 77), so the 1,001 calls are 1,000
  for the added files and one for their folder; 5.00 is 5.005 rounded.
- Waiting for the lock, writing before the first record, and after the write: no calls (every
  count 0, largest request and reply 0 bytes).

The failed merge and its undo (run B, on its own box, `checkMerge` and `writeMerge` called
directly, so one check, no lock and no records). The control and the proof look are the script's,
not the merge's, and are left out of "In all". The counting's own time was 0.1 s in the write and
in the undo, 0.0 s elsewhere.

| Stage | Seconds | Calls | Box, s | Host, s |
|---|---|---|---|---|
| Control: one batched look at the 300 paths (not part of the merge) | 2.3 | 1 | 2.3 | 0.0 |
| Check | 40.2 | 300 | 39.9 | 0.3 |
| Write, up to the planned failure | 236.1 | 1,600 | 228.7 | 7.4 |
| Proof look at every planned file (not part of the merge) | 5.3 | 1 | 5.3 | 0.0 |
| Undo | 209.2 | 1,398 | 204.3 | 4.8 |
| In all (control and proof look left out) | 485.6 | 3,298 | 472.9 | 12.5 |

- The planned failure: at "read" of the last planned file, a changed file. `writeMerge` gave
  "undone: run B's planned failure, at the last planned file".
- Control: one batched look, 2.3 s (2.341 s). One call for many files. Largest request 73,643
  bytes, reply 34,398 bytes.
- Check: a look at a path not there 200 (25.6 s, 0.128 s); a look at a file 100 (14.3 s,
  0.143 s). Per file: added 1.00, changed 1.00, deleted 1.00. Many files 0; no fixture file 0.
  Largest request 66,859 bytes, reply 211 bytes.
- Write, up to the planned failure: a copy out that opened a file 100 (13.8 s, 0.138 s); a look at
  a path not there 201 (27.7 s, 0.138 s); a look at a file 100 (14.3 s, 0.143 s); the raw program
  writing a file in 250 (34.2 s, 0.137 s); the raw program reading a file out 100 (14.0 s,
  0.140 s); swapCheck 250 (36.1 s, 0.144 s); swapEnd 299 (47.8 s, 0.160 s); swapStart 300 (40.8 s,
  0.136 s). Per file: added 1,001 / 200 = 5.00 (one call in 200 too high, as in run A), changed
  349 / 50 = 6.98, deleted 250 / 50 = 5.00. Many files 0; no fixture file 0. Largest request
  67,268 bytes, reply 230 bytes. The last file stopped before its swapEnd, hence 299 and 6.98.
- Proof look: one batched look, 5.3 s (5.304 s). One call for many files. Largest request 73,643
  bytes, reply 59,769 bytes.
- Undo: a look at a path not there 100 (14.0 s, 0.140 s); a look at a file 499 (73.3 s, 0.147 s);
  the raw program writing a file in 99 (13.7 s, 0.138 s); swapCheck 99 (14.4 s, 0.146 s);
  swapDrop 1 (0.1 s, 0.127 s); swapEnd 299 (47.1 s, 0.158 s); swapStart 299 (41.4 s, 0.139 s);
  unstage 2 (0.3 s, 0.132 s). Per file: added 800 / 200 = 4.00, changed 297 / 50 = 5.94, deleted
  300 / 50 = 6.00. Many files 0; calls naming no file of the fixture 1. Largest request 67,268
  bytes, reply 214 bytes.
- **The one swapDrop is the failing swap's own clean-up, counted in the undo by the script's
  design.** The planned failure is thrown from the "read" hook (`src/sandbox/merge.ts` line 686),
  inside the swap's own try (`src/sandbox/boxWorkspace.ts` line 214). The swap's catch then sends
  swapDrop for the last file's temporary file and swallows that call's failure (lines 216 to
  222). The script marks the undo stage just before it throws, after its proof look
  (`merge-time.mjs` lines 497 to 504), so this drop, sent while the failure passes back up through
  the write, is counted as an undo call and not in the write. 4.1 says so ("time after it is the
  undo, the failing file's own clean-up call among it"); it is not a counting bug.
- The undo itself then finds the last file's target still holding its old state and removes the
  temporary file by its logged name with an unstage call, whether or not the drop removed it
  already (`merge.ts` lines 459 to 462 and 717 to 718). By the code's count, the last file's 3
  undo calls are the drop, a look and that unstage; the other unstage call removes the new folder
  (the 1 call naming no file of the fixture). The log shows neither whether the drop succeeded nor
  whether the temporary file was gone before that unstage. The unstage did not fail (the merge
  ended undone), and afterwards the box's folder held exactly the base tree, so no temporary file
  was left.
- The undo took 0.70 s a file over the 300 files. A call took 0.150 s over the undo's whole time
  (209.2 s / 1,398), or 0.146 s of box time (204.3 s / 1,398).

What batching might remove: an ESTIMATE, not measured.

The cheapest kind of call measured, as 4.1 names it, is a look at a path that is not there. Over
all its 1,102 calls in runs A and B it took 146.7 s, a mean of 0.133 s a call (worked out from the
printed totals, which are rounded to 0.1 s). The lowest mean printed for any kind in one stage is
0.127 s (swapDrop, a single call), and 0.128 s for the looks in run B's check. A stage's calls
times 0.133 s is an estimate of what starting its calls costs:

| Stage | Seconds | Calls | Calls x 0.133 s (ESTIMATE) | Share of the stage |
|---|---|---|---|---|
| A: first check | 40.7 | 300 | 39.9 | 98% |
| A: check under the lock | 41.0 | 300 | 39.9 | 97% |
| A: records | 56.2 | 400 | 53.2 | 95% |
| A: write | 241.1 | 1,601 | 212.9 | 88% |
| A: in all | 381.8 | 2,601 | 345.9 | 91% |
| B: check | 40.2 | 300 | 39.9 | 99% |
| B: write, up to the failure | 236.1 | 1,600 | 212.8 | 90% |
| B: undo | 209.2 | 1,398 | 185.9 | 89% |
| B: in all | 485.6 | 3,298 | 438.6 | 90% |

- This estimate is neither the least nor the most a stage can save: the cheapest call still does
  some file work, and a batched call does file work of its own.
- For looks there is a direct figure as well: on run B's box, the control's one batched look at
  the 300 paths took 2.3 s, where run B's check made 300 one-file looks at the same paths in the
  same state and took 40.2 s. The proof look, also one batched look at the 300 paths but after the
  write, when more of them were files to read, took 5.3 s.
- For backups, bytes and records, nothing but step 10's run measures the batched stage.
- The bytes of new files (decision 2): run A's write sent each added or changed file's bytes in one
  call of its own, 250 calls, 34.7 s, a mean of 0.139 s a call. The backups read 100 files out the
  same way, 14.6 s, a mean of 0.146 s.
- Host time (decision 3): 16.6 s of run A's 381.8 s (4%), of which 11.2 s in the write, 2.8 s
  after it and 1.8 s in the records; 12.5 s of run B's 485.6 s.
- Against earlier figures: this run's calls took 0.140 s of box time each on average in run A and
  0.143 s in run B. The earlier copy measurement in part 3 (3.2) gives about 0.15 s a call, but
  that figure was derived by an assumption, not measured: 0.463 s a file divided by the 3 calls a
  file the copy was taken to make. The user's own run earlier on 2026-12-15 was about 0.44 s a
  call (about 2.25 calls a second). This run does not show why that one was slower.

The checks from 4.1:

1. The script ended with exit code 0, and its last line was "ALL CHECKS IN THE SCRIPT PASSED".
2. Its output says: "after run A, the box's folder holds exactly the merged tree (read through
   the box): true"; "run B's prefix check, before the throw: every planned file but the last held
   its merged state and the last did not: true"; "after run B, the box's folder holds exactly the
   base tree (read through the box): true"; "run B's log ends undone: true"; "after run C, the host
   folder equals run A's result: true"; and "after run C, the host folder holds exactly the merged
   tree: true".
3. Runs A and C asked no question, kept every record, and ended done: each printed "mergeCopy gave
   keep=false; stages it called: toMerge, checking, writing, (none)", and the script reported no
   failure for questions, records or endings.
4. The query for containers with the run's label succeeded and listed none, in the script's output
   ("containers with this run's label left: none") and by hand afterwards (exit 0, no ids).
   `docker ps -a --filter label=tachikoma.test` listed no containers.
5. The run's own folder does not exist: the script reported it and its `base`, `run-a`, `run-b`
   and `run-c` folders gone, and the scratch folder it was made in was empty afterwards and was
   removed by name.
6. `git status --short` showed only this file and the user's own untracked files.
7. 4.1 was committed (d0a9bd82) before the run and is unchanged: this part only adds lines after
   it. This part holds every figure the script printed. This file is CRLF and ASCII with no line
   over 100 characters.

Known limits: those in 4.1, and one more. The script prints seconds rounded to 0.1 s, so the means
worked out here from its totals (0.133 s, 0.140 s, 0.143 s, 0.146 s, 0.150 s) are close but not
exact.

### 4.3 The user's decisions

Recorded 2026-12-15, after the user read 4.2.

- **Which stages to batch (decision 1).** All three on offer: the two checks (step 3), the write
  (steps 4 and 5, built together), and Restore code's records (step 8). Through the box in 4.2,
  the two checks took 81.7 s, the write 241.1 s and the records 56.2 s of the merge's 381.8 s.
- **The bytes of new files (decision 2).** Step 6, one stream for new files' bytes, is not built
  for now. The bytes stay one call per added or changed file: in 4.2, 250 calls taking 34.7 s,
  about 35 s for this merge of 300 files. Step 6 can be added later.
- **Host work (decision 3).** Left as it is and not sent back to the planner: in 4.2 it was
  16.6 s of the merge's 381.8 s (4%).
- **The undo** stays one file at a time, as decided before (the batched undo was dropped from the
  plan). In 4.2 it took 209.2 s for a merge that failed at its last file.
- **Q8, Q9 and Q10 (decision 4)**, answered before step 1:
  - Q8 (a): at the end of the undo, once the call's program is known to have ended, the folders
    the log says were missing when the write looked are removed through the box, each only while
    it is a real, empty folder, deepest first;
  - Q9: when a batched call ends without its whole answer, the host sends that call's own stop
    into the box and waits for it before it looks, settles or cleans up; when the stop could not
    run, the sandbox is turned off and the next launch's recovery finishes the job;
  - Q10: limits L1 to L5 approved.

So steps 3, 4, 5 and 8 are built, step 6 is not, and steps 2b, 9, 10 and 11 are built as always.
These decisions are recorded, so step 3 may start.

### 4.4 The merge time after the batching: the plan of the run, written before it ran

This part says how the merge is timed again, now that the two checks (step 3), the write (steps 4
and 5) and Restore code's records (step 8) are batched. It was written and committed before the
run and is not edited afterwards; the result goes in 4.5.

- The question: how long does the same merge take through a running box now, stage by stage, how
  many calls into the box each stage makes against the plan's budget (its section 3.2), and how
  long the undo of the failed merge takes, against 4.2's figures?
- The same as 4.1, unchanged: the fixture (200 added in one new folder, 50 changed and 50 deleted
  in one existing folder, each a few bytes of text); the image, the boxes and their labels; runs
  A, B and C and the control; run B's planned failure at the last planned file's "read" point and
  its check before the throw; the result checks; one run on this PC with nothing else heavy beside
  it, and the rule for starting again.
- The code measured: commit 7317259e (steps 2b, 3, 4, 5 and 8 merged and checked in step 9), with
  this part committed on top. Step 6 is not built, so the write still sends each added or changed
  file's bytes in one call of its own. The undo is unchanged and still works one file at a time.
- The script: the same file as in 4.1, changed only in its counting and its recorder, as step 10
  says. Its SHA-256 is now
  `c91e8e5c9ef3d8e61f5dbad513c2deb09ced5441f114e6878f7f41548df49d7c`. The changes:
  - the batched jobs are named by their request: `lookMany`, `takeMany`, `startMany`,
    `checkMany`, `finishMany` (the finish, held open, named by the first piece of its input) and
    `unmakeMany`; a request that lists `files` counts as one that lists `paths` does, so a call
    for many files is "mixed"; a call's own stop in the box is named "kill";
  - host time and box time inside a call held open (below);
  - the recorder is the many-files form `mergeCopy` now asks for (`Session.recordMergeMany`):
    the whole list goes through the store's `beforeMany`, and each file is then answered as the
    stand-in of 4.1 answered it. The records stage now runs from that one call's start to its end;
  - "1 call" for one, where the first version printed "1 calls".
- Before this part was committed, a shrunk throwaway copy of the changed script (5 added, 2
  changed, 2 deleted), as step 1 used, ran once through real boxes, one at a time, to show that the
  changed script runs end to end. It passed every check in it. The copy, its log and everything it
  made were deleted, and none of its figures is kept.

How time is attributed now (4.1's rules, and these):

- A call held open while the host works is the write's finish: for each file the host writes that
  file's "after" row, then sends its "go", and the box answers once the file has moved. Inside it,
  the time from each answer arriving to the next message leaving is host time; the rest is box
  time. The time from the call's start to the first "go" counts as box time, as the box is
  starting its program then; so does the time from the last answer to the call's end.
- Run B's proof look keeps its own stage, and its time is taken out of the finish that is open
  around it. The finish is cut where the write's stage ends, at the proof look: the time from its
  last answer to that point is host time (the host was writing the last file's "after" row), and
  the time it stays open after the planned failure (its stop and its end) is printed on its own
  and counted in no stage's box time.
- Host time outside any call is, as in 4.1, the stage's time less its calls' time and less the
  counting's own time. A stage's host time is the two together; 4.5 gives both.
- A batched call names many files, so it is "mixed": it has no time per kind of change. The one-file
  calls left are counted per file as in 4.2.

The calls expected, from the code and the plan's budget (section 3.2), for comparison in 4.5:

- Run A: each check 1 (a `lookMany`); the records 2 (`lookMany`, `takeMany`); the write 256 (the
  write's look, the backups' take, the look at the missing folder, start many, one bytes call for
  each of the 250 added or changed files, check many, the finish): 260 in all, against 2,601 in
  4.2. The look at the missing folder names only the new folder, so it counts as one "added" call,
  as in 4.2.
- Run B: the check 1; the write up to the planned failure 256; the undo about 1,400 by the code's
  per-file counts (200 added files at 4 calls, 99 replaced or deleted files at 6, 2 for the last
  file, 1 for the new folder, and the finish's own stop), against 1,398 in 4.2. The plan's own
  rougher figure is about 1,800. The last file's 2 undo calls are a look and the removal of its
  temporary file, which the batched write leaves for the undo; in 4.2 it was 3, the first being
  the failing swap's own clean-up. The undo starts from the same state as in 4.2 (every file but
  the last moved) and is the same code, so its time is expected to be about the same.
- The write before run B's failure does its work in another order than in 4.2: every file is
  looked at, backed up, started, written and checked before the first move.

What 4.5 will report, with no folder paths:

- the date and commit; Docker's and Node's versions;
- in plain words first: how long the merge took through the box then and now, and with no box;
  which stage takes the most now; how long the undo took then and now;
- each stage of each run then and now: seconds, box time and host time apart (host time inside
  the finish and outside any call), calls by kind with the mean seconds of box time a call, against
  the budget, each call over budget explained; one-file calls per file by kind of change; how many
  files went to a one-file route (in the records or the write); the host process's peak memory,
  labelled as that only; the largest request and reply in bytes;
- the undo then and now, any difference explained;
- which stages were not batched (the undo, a text file changed on both sides, the bytes of each
  file) and what they still cost;
- every check below.

The checks, each stated on its own in 4.5:

1. the script's SHA-256 is the one above, checked just before and just after the run, and it
   ended with exit code 0;
2. its output says that after run A the box's folder held exactly the merged tree, read through
   the box while it ran; that run B's check before the throw passed; that after run B the box's
   folder held exactly the base tree and the log ended "undone"; and that after run C the host
   folder equals run A's result;
3. runs A and C asked no question, kept every record, and ended done;
4. the Docker query for containers with the run's label succeeded and listed none, in the
   script's output and once more by hand; `docker ps -a --filter label=tachikoma.test` is also
   shown;
5. the run's own folder does not exist;
6. `git status --short` in the repo shows only this file and the user's own untracked files;
7. 4.4 was committed before the run and is unchanged; 4.1 to 4.3 are unchanged; 4.5 holds every
   figure listed above; this file is CRLF and ASCII with no line over 100 characters.

Known limits: those in 4.1, and these:

- One run of each, so there is no spread, and the comparison with 4.2 is one run against one run.
- Batched calls give no time per kind of change.
- Host time inside the finish is measured on the host's side of the pipe: the time from an answer
  reaching this process to the next "go" being handed to Docker's client. The pipe's own delay
  each way counts as box time.

There is no target (Q4). The user reads 4.5 and decides whether the new time is good enough, and
whether to time the checklist's own case of 2,000 added files (run D).

### 4.5 The merge time after the batching: the result (measured)

In plain words: the same merge of 300 changed files through the box now takes 93.8 s, where it
took 381.8 s in 4.2: about 4 times faster, 288 s less. With no box it takes 20.9 s, so the box
still makes it about 4.5 times slower, down from about 18. The merge now makes 260 calls into the
box, where it made 2,601. The two checks went from 81.7 s to 12.5 s, the records from 56.2 s to
8.8 s and the write from 241.1 s to 69.6 s. The largest part left is the bytes of the new and
changed files, still one call per file (step 6 not built): 33.6 s, about a third of the merge.
The undo of the failed merge, which is not batched, took 196.6 s against 209.2 s, with the same
1,398 calls; that difference may be run-to-run variation, and one run of each cannot tell.

- Run on 2026-12-15 (03:50:33 to 03:57:46 UTC, 7 minutes 13 seconds in all; 4.2's run took 15
  minutes 21 seconds), once, as 4.4 says, at commit 686d7ea7 (it adds only 4.4; the code is that
  of 7317259e). Docker engine 29.9.3, Node 24.22.1. The run did not stop early and was not run a
  second time. The script that ran has the SHA-256 4.4 gives, checked just before and just after.
  Nothing else heavy ran beside it; one of the user's own desktop programs was using about one
  processor core when it started.
- The fixture as 4.1 says: 200 files added in one new folder, 50 changed and 50 deleted in one
  existing folder, each a few bytes of text.
- Calls counted over the whole run: 1,916 (run B's proof look not among them), against 5,900 in
  4.2, the same as 4.4's expectation.
- Containers: run A's started in 0.5 s and run B's in 0.4 s; their removals, confirmed by the label
  query, took 0.4 s and 0.3 s. None of this is in any stage's time.
- Peak memory of the host's Node process only (not Docker's client programs, not the box): 95 MB
  after run A, 112 MB after run B, 112 MB over the whole run (4.2: 134 MB, 143 MB, 157 MB).

The merge, stage by stage, through the box (run A), then (4.2) and now. "Host" is now in two
parts: inside the finish, the one call held open (from an answer arriving to the next "go"
leaving), and outside any call (the stage's time less its calls' time and the counting's own,
which was 0.0 s in every stage of run A). Figures are rounded to 0.1 s, so the parts may not add
up exactly.

| Stage | Then, s | Now, s | Calls then | Calls now | Box now, s | Host now, s |
|---|---|---|---|---|---|---|
| First check (with the host's listing and the decision) | 40.7 | 6.4 | 300 | 1 | 6.1 | 0.3 |
| Waiting for the lock | 0.0 | 0.0 | 0 | 0 | 0.0 | 0.0 |
| Check under the lock | 41.0 | 6.1 | 300 | 1 | 5.9 | 0.2 |
| Writing, before the first record | 0.0 | 0.0 | 0 | 0 | 0.0 | 0.0 |
| Records for Restore code | 56.2 | 8.8 | 400 | 2 | 7.0 | 1.8 |
| Write | 241.1 | 69.6 | 1,601 | 256 | 58.9 | 10.6 |
| After the write | 2.8 | 2.9 | 0 | 0 | 0.0 | 2.9 |
| In all | 381.8 | 93.8 | 2,601 | 260 | 78.0 | 15.8 |

- Host time in the write: 4.1 s inside the finish, over 299 waits (one between each two files'
  "go" messages, about 14 ms each; in that gap the host writes and flushes the next file's
  "after" row), and 6.6 s outside any call, which the script does not split further.
  In 4.2 the write's host time was 11.2 s, all outside calls.
- Host time over the whole merge: 15.8 s of 93.8 s (17%), against 16.6 s of 381.8 s (4%) in 4.2:
  about the same seconds, now a larger share.
- Run C, the same merge with no box: first check 0.4 s, waiting 0.0 s, check under the lock 0.3 s,
  writing before the first record 0.0 s, records 3.1 s, write 13.9 s, after the write 3.2 s; in
  all 20.9 s (4.2: 21.0 s). It made no calls into the box.

Run A's calls by kind now (count, seconds of box time, mean seconds a call), against the plan's
budget (section 3.2). Calls for many files are "mixed" and have no time per kind of change.

- First check: `lookMany` 1 (6.1 s). Budget 1. Then: 300 looks, 40.2 s of box time.
- Check under the lock: `lookMany` 1 (5.9 s). Budget 1. Then: 300 looks, 40.6 s.
- Records: `lookMany` 1 (4.2 s); `takeMany` 1 (2.8 s). Budget 2. Then: 400 calls, 54.4 s.
- Write: the write's look and the look at the missing folder, `lookMany` 2 (2.2 s together,
  1.124 s mean); the backups' `takeMany` 1 (0.8 s); `startMany` 1 (4.8 s); the bytes, `raw in`
  250 (33.6 s, 0.134 s); `checkMany` 1 (2.1 s); `finishMany` 1 (15.3 s of box time, plus 4.1 s of
  host time inside it). Budget: 6 batched calls and, with step 6 not built, one bytes call per
  added or changed file, 250: 256. Then: 1,601 calls, 229.8 s.
- No stage of run A went over budget.
- One-file calls per file in the write: added 201 / 200 = 1.00 (the look at the missing folder
  names only the new folder, so it counts as one "added" call, as in 4.2), changed 50 / 50 =
  1.00, deleted 0 / 50 = 0.00. Every one-file call is a bytes call, as designed.
- No file went to a one-file route: the records and the write made no one-file look, copy out or
  swap call, and the plan held no case-only rename.
- Largest request and reply now: first check and check under the lock 75,931 and 34,385 bytes;
  records 77,743 and 34,385; write 159,033 and 51,001 (a batched request lists every file beside
  the helper's code). Then: 66,859 and 212 for each check; 66,862 and 164; 67,271 and 228.

The failed merge and its undo (run B), then and now. The control and the proof look are the
script's, not the merge's, and are left out of "In all". The counting's own time was 0.1 s in
the undo and 0.0 s elsewhere.

| Stage | Then, s | Now, s | Calls then | Calls now | Box now, s | Host now, s |
|---|---|---|---|---|---|---|
| Control: one batched look at the 300 paths (not in the merge) | 2.3 | 3.4 | 1 | 1 | 3.4 | 0.0 |
| Check | 40.2 | 4.7 | 300 | 1 | 4.6 | 0.2 |
| Write, up to the planned failure | 236.1 | 73.7 | 1,600 | 256 | 65.6 | 8.1 |
| Proof look at every planned file (not part of the merge) | 5.3 | 8.1 | 1 | 1 | 8.1 | 0.0 |
| Undo | 209.2 | 196.6 | 1,398 | 1,398 | 191.5 | 5.0 |
| In all (control and proof look left out) | 485.6 | 275.0 | 3,298 | 1,655 | 261.7 | 13.3 |

- The planned failure: at "read" of the last planned file, a changed file. `writeMerge` gave
  "undone: run B's planned failure, at the last planned file".
- The control, the check and the proof look: one `lookMany` each, largest request 75,931 bytes
  each, largest reply 34,394, 34,394 and 59,436 bytes.
- Write, up to the planned failure: `lookMany` 2 (4.4 s), `takeMany` 1 (3.2 s), `startMany` 1
  (6.9 s), `raw in` 250 (33.6 s, 0.134 s), `checkMany` 1 (2.6 s), `finishMany` 1 (15.0 s of box
  time, 3.3 s of host time inside it over 299 waits). One-file calls per file: added 201 / 200,
  changed 50 / 50, deleted 0 / 50. Largest request 158,700 bytes, reply 50,800.
- **The write before the failure did its work in another order than in 4.2.** In 4.2 each file
  was looked at, backed up, written and moved before the next; now every file is looked at,
  backed up, started, written and checked first, and then the files are moved one by one in the
  finish. So at the failure the same files had moved as in 4.2 (every file but the last), but the
  write had already written and checked the last file's new bytes into a temporary file.
- The proof look's 8.1 s was taken out of the finish open around it. The finish was cut there:
  its host time includes the time from its last answer to the proof look, and it stayed open
  0.0 s more after the planned failure.
- Undo now: the finish's stop ("kill") 1 (0.1 s, 0.102 s); a look at a path not there 100
  (13.0 s, 0.130 s); a look at a file 499 (68.7 s, 0.138 s); `raw in` 99 (13.1 s, 0.133 s);
  `swapCheck` 99 (13.6 s, 0.138 s); `swapEnd` 299 (43.6 s, 0.146 s); `swapStart` 299 (39.1 s,
  0.131 s); `unstage` 2 (0.3 s, 0.151 s). Per file: added 800 / 200 = 4.00, changed 296 / 50 =
  5.92, deleted 300 / 50 = 6.00. Calls naming no file of the fixture: 2 (the stop and the removal
  of the new folder). Largest request 69,555 bytes, reply 212.
- **The undo then and now.** It is the same code and made the same 1,398 calls. One call is
  different: in 4.2 the first was the failing swap's own clean-up (`swapDrop`), counted as a
  changed file's call; now the batched write leaves the last file's temporary file to the undo,
  and the first call is the finish's stop, which names no file. So "changed" reads 296 calls, not
  297, and the last file's undo is 2 calls (a look and the removal of its temporary file). It took
  12.6 s less (6%): 0.137 s of box time a call against 0.146 s. That may be run-to-run variation:
  in this same run, one batched look at the same 300 paths varied about 2.4 times from one place
  to another (below). One run of each cannot tell, and the difference is not shown to be less work
  or faster calls. For the record only, every kind of one-file call had a slightly lower mean in
  this run than in 4.2 (a look at a file 0.138 s against 0.147 s, `swapEnd` 0.146 s against
  0.158 s, `raw in` 0.133 s against 0.138 s).

What is still not batched, and what it cost in this run:

- The bytes of each added or changed file, one call each (step 6 not built): 250 calls, 33.6 s in
  run A's write, 36% of the merge. That is 48% of the write.
- The undo of a failed merge, one file at a time (the user's decision): 196.6 s for a merge that
  failed at its last file, 0.66 s a file. It is now the longest stage of run B by far, longer than
  the whole merge through the box.
- A text file changed on both sides (2 calls each): none in this fixture, so not measured.

One thing this run does not explain: a single batched look at the 300 paths took from 3.4 s to
8.1 s depending on where it ran, about 2.4 times apart: the control 3.4 s, the records' look
4.2 s, run B's check 4.6 s, run A's checks 5.9 s and 6.1 s, and the proof look 8.1 s. In 4.2 the
control was 2.3 s and the proof look 5.3 s. Apart from these, because it is two calls added
together: the write's own look with the one-path look at the new folder took 2.2 s for the pair
in run A and 4.4 s in run B. The script does not record why the looks differ, and one run of each
cannot show it.

The checks from 4.4:

1. The script's SHA-256 was the one 4.4 gives, checked just before and just after the run. It
   ended with exit code 0, and its last line was "ALL CHECKS IN THE SCRIPT PASSED".
2. Its output says: "after run A, the box's folder holds exactly the merged tree (read through
   the box): true"; "run B's prefix check, before the throw: every planned file but the last held
   its merged state and the last did not: true"; "run B's log ends undone: true"; "after run B,
   the box's folder holds exactly the base tree (read through the box): true"; "after run C, the
   host folder equals run A's result: true"; and "after run C, the host folder holds exactly the
   merged tree: true".
3. Runs A and C asked no question, kept every record, and ended done: each printed "mergeCopy gave
   keep=false; stages it called: toMerge, checking, writing, (none)", and the script reported no
   failure for questions, records or endings.
4. The query for containers with the run's label succeeded and listed none, in the script's output
   ("containers with this run's label left: none") and by hand afterwards (exit 0, no ids).
   `docker ps -a --filter label=tachikoma.test` listed no containers.
5. The run's own folder does not exist: the script reported it and its `base`, `run-a`, `run-b`
   and `run-c` folders gone, and the scratch folder it was made in was empty afterwards and was
   removed by name.
6. `git status --short` showed only this file and the user's own untracked files.
7. 4.4 was committed (686d7ea7) before the run and is unchanged, and 4.1 to 4.3 are unchanged:
   this part only adds lines after 4.4. This part holds every figure the script printed. This
   file is CRLF and ASCII with no line over 100 characters.

Known limits: those in 4.1 and 4.4. One run each, so there is no spread, and each comparison with
4.2 is one run against one run.

The checklist's own case, 2,000 added files in one new folder (run D), is measured next: its plan
is 4.6 and its result 4.7.

### 4.6 The user's decision on 4.5, and run D: the plan of the run, written before it ran

The user's decision, recorded 2026-12-15 after reading 4.5:

- **Is the new time good enough (Q4)?** Yes, for now: the planner is not asked again. Step 6 (one
  stream for new files' bytes) and a faster undo may come later; neither is planned now.
- **Run D, the checklist's own case, measured directly:** yes. This part is its plan, committed
  before the run; the result goes in 4.7.

The plan of run D:

- The question: in the checklist's section 10 the tester types `/exit` while a writer's task
  reads `writing the merge`, with 2,000 files added in one new folder, in copy mode. How long does
  that label stay up through the box, now that the merge is batched?
- What is timed: the seconds from `mergeCopy`'s stage call "writing" (which puts the label up,
  under the merge lock, before the records are taken) to its next stage call (which takes it down,
  once the write and the records' endings are done and the lock is let go). The script prints this
  as one figure, "WINDOW", besides the stages of 4.4: writing before the first record, the
  records, the write, and after the write.
- The fixture: a folder holding one existing, empty folder; a writer's copy of it taken through
  the box with the real `writerCopy`; then, in that copy, 2,000 files added in one new folder,
  each a few bytes of text, and nothing changed or deleted. The shape is copy mode's (Q3), as in
  4.1, and as section 10 runs it (`--sandbox copy`, the writer's merge into the session's copy).
- The run: run A's path only, the real `mergeCopy` with the same gate and recorder stand-in as in
  4.1 and 4.4, through one box, labelled and removed as in 4.1. No control, no run B, no run C.
- The script: a copy of the 4.4 script, kept outside the repo and never committed; the 4.4 script
  itself is not changed. Its SHA-256 is
  `2a27bb86a6d3cc78e69a2c740f428064e65784d41ad28602ff9002fd2c417968`. Its changes from the 4.4
  script, and nothing else:
  - 2,000 files added, 0 changed, 0 deleted;
  - the stage calls "writing" and the next one after it are clocked, and the window printed;
  - the control, run B and run C are left out;
  - the kinds of change with no files are left out of the per-file line (it would divide by 0);
  - the file-name pattern for a file's kind of change takes 3 or 4 digits, as the names now run
    from `a001.txt` to `a2000.txt`.
- Before this part was committed, a throwaway copy of that script with 5 added files ran once
  through one box. It passed every check in it and printed the window. The copy, its log and
  everything it made were deleted, and none of its figures is kept.
- One run, on this PC, with nothing else heavy beside it. A run that stops before run A's first
  check measured nothing and may be started again once the cause is fixed; after that, no second
  run without asking the user.

The calls expected (the plan's budget, section 3.2, with nothing existing changed): each check 1;
the records 1 (a look; with no file found there is nothing to take); the write 2,005 (the
write's look, the look at the missing folder, start many, one bytes call for each of the 2,000
files, check many, the finish; nothing to back up): 2,008 in all.

An ESTIMATE of the window, worked out from 4.5's figures, scaling each part in a straight line
with the file count (not measured): about 9 to 10 minutes.

- The bytes, 2,000 calls at 4.5's 0.134 s: about 268 s, the firmest part, about half of it.
- The finish: 15.0 s to 15.3 s of box time and 3.3 s to 4.1 s of host time per 300 files in 4.5,
  so about 100 s and 22 s to 27 s.
- Start many 4.8 s to 6.9 s per 300 files, so 32 s to 46 s; check many 2.1 s to 2.6 s per 250,
  so 17 s to 21 s.
- The records' look and the write's look: 4.5's single looks at 300 paths took 3.4 s to 8.1 s,
  and the write's pair 2.2 s to 4.4 s; scaled, about 13 s to 41 s each.
- Host work outside calls: the write's 4.8 s to 6.6 s and the records' 1.8 s per 300 files, so
  32 s to 44 s and about 12 s; after the write, 2.9 s per 300 files, so about 19 s.

What 4.7 will report, with no folder paths: the window's seconds, in plain words first, against
this estimate and against how long section 10's tester has to type `/exit`; each stage's
seconds, box time and host time, calls by kind and the mean seconds a call, against the budget;
the seconds per added file for the window and for the bytes; the date, commit and versions; peak
memory and the largest request and reply; and every check below.

The checks, each stated on its own in 4.7:

1. the script's SHA-256 is the one above, checked just before and just after the run, and it
   ended with exit code 0, its last line "ALL CHECKS IN THE SCRIPT PASSED";
2. its output says that after the merge the box's folder held exactly the merged tree, read
   through the box while it ran, and it printed the window;
3. the merge asked no question, kept every record, and ended done;
4. the Docker query for containers with the run's label succeeded and listed none, in the
   script's output and once more by hand; `docker ps -a --filter label=tachikoma.test` is also
   shown;
5. the run's own folder does not exist;
6. `git status --short` in the repo shows only this file and the user's own untracked files;
7. 4.6 was committed before the run and is unchanged; 4.1 to 4.5 are unchanged; this file is CRLF
   and ASCII with no line over 100 characters.

Known limits: one run, so no spread; one PC; small files; all 2,000 in one new folder, in a
folder otherwise empty, where section 10 runs in the tester's own project; the records and the
gate as in 4.1 (a stand-in for the session's wrapper); the window is timed inside the merge, not
on the screen, so the panel's own redraw is not in it.

### 4.7 Run D: the result (measured)

In plain words: with 2,000 files added in one new folder, the writer's `writing the merge` label
stayed up for 772.4 s, about 12 minutes 52 seconds, through the box on this PC. That is about 0.39
s for each added file. It is longer than 4.6's estimate of 9 to 10 minutes. The box calls came out
close to the estimate, except the finish; most of the difference is the host's own work, which
took 2 to 3.3 times as long per file as it did for the 300 files of 4.5. So on this PC a tester has
almost 13 minutes to see the label and type `/exit`, and after `/exit` the window waits up to that
long for the merge to finish. The whole merge, the two checks included, took 795.1 s.

- Run on 2026-12-15 (04:12:16 to 04:27:01 UTC, 14 minutes 45 seconds in all), once, as 4.6 says,
  at commit b4cd5a09 (it adds only 4.6; the code is that of 7317259e). Docker engine 29.9.3, Node
  24.22.1. The run did not stop early and was not run a second time. The script that ran has the
  SHA-256 4.6 gives, checked just before and just after.
- The container started in 0.4 s and its removal, confirmed by the label query, took 0.4 s; none
  of this is in any stage's time.
- Calls counted: 2,008, the same as 4.6's budget: each check 1, the records 1, the write 2,005.
  No stage went over budget.
- Peak memory of the host's Node process only (not Docker's client programs, not the box): 120 MB.

The merge, stage by stage. The window is the four rows from "Writing, before the first
record" to "After the write": from the stage call "writing" to the next stage call, 772.4 s (the
four rows add up to 772.5 s, rounded). The counting's own time was 0.1 s in the write and 0.0 s
elsewhere. Host time in all, both host columns together: 265.7 s.

| Stage | Seconds | Calls | Box, s | Host in the finish, s | Host outside calls, s |
|---|---|---|---|---|---|
| First check (with the host's listing and the decision) | 13.0 | 1 | 11.5 | 0.0 | 1.5 |
| Waiting for the lock | 0.0 | 0 | 0.0 | 0.0 | 0.0 |
| Check under the lock | 9.7 | 1 | 8.6 | 0.0 | 1.1 |
| Writing, before the first record | 0.0 | 0 | 0.0 | 0.0 | 0.0 |
| Records for Restore code | 37.7 | 1 | 12.1 | 0.0 | 25.6 |
| Write | 672.6 | 2,005 | 497.1 | 68.4 | 106.9 |
| After the write (the records' endings, the lock let go) | 62.2 | 0 | 0.0 | 0.0 | 62.2 |
| In all | 795.1 | 2,008 | 529.3 | 68.4 | 197.3 |

Calls by kind (count, seconds of box time, mean seconds a call), and the largest request and reply:

- First check: `lookMany` 1 (11.5 s). Check under the lock: `lookMany` 1 (8.6 s). Each: largest
  request 116,132 bytes, reply 127,899.
- Records: `lookMany` 1 (12.1 s); no take, as nothing existing was changed. Largest request
  116,132 bytes, reply 127,899.
- Write: the write's own look and the look at the missing folder, `lookMany` 2 (9.0 s together,
  4.508 s mean); `startMany` 1 (33.5 s); the bytes, `raw in` 2,000 (266.1 s, 0.133 s);
  `checkMany` 1 (16.6 s); `finishMany` 1 (171.9 s of box time, and 68.4 s of host time inside it
  over 1,999 waits). One-file calls per file: added 2,001 / 2,000 = 1.00 (the look at the missing
  folder counts as one "added" call, as in 4.2 and 4.5). Largest request 631,251 bytes, reply
  368,952.

Against 4.6's estimate, part by part, and per added file against 4.5 (300 files):

| Part | Estimate | Measured | Per file now | Per file in 4.5 |
|---|---|---|---|---|
| Bytes | about 268 s | 266.1 s | 0.133 s | 0.134 s |
| Start many | 32 s to 46 s | 33.5 s | 17 ms | 16 ms to 23 ms |
| Check many | 17 s to 21 s | 16.6 s | 8 ms | 8 ms to 10 ms (per file with bytes) |
| The write's two looks | 13 s to 41 s | 9.0 s | 5 ms | 7 ms to 15 ms |
| The records' look | 13 s to 41 s | 12.1 s | 6 ms | 14 ms |
| Finish, box time | about 100 s | 171.9 s | 86 ms | 50 ms to 51 ms |
| Finish, host time | 22 s to 27 s | 68.4 s | 34 ms | 11 ms to 14 ms |
| Write, host outside calls | 32 s to 44 s | 106.9 s | 53 ms | 16 ms to 22 ms |
| Records, host | about 12 s | 25.6 s | 13 ms | 6 ms |
| After the write, host | about 19 s | 62.2 s | 31 ms | 10 ms |
| The window | 9 to 10 minutes | 772.4 s | 0.386 s | |

- The bytes, start many, check many and the looks came out at or under the estimate: their cost
  per file stayed about the same, or fell, from 300 files to 2,000.
- The finish's box time per file rose from about 50 ms to 86 ms, and every host part rose 2 to 3.3
  times per file. So these parts grow faster than the number of files. The script does not show
  where that time goes inside the host's work or the box's finish, and one run cannot show it;
  4.6's straight-line estimate did not allow for it.
- The bytes are still one call per file (step 6 not built): 266.1 s, 34% of the window.

The checks from 4.6:

1. The script's SHA-256 was the one 4.6 gives, checked just before and just after the run. It
   ended with exit code 0, and its last line was "ALL CHECKS IN THE SCRIPT PASSED".
2. Its output says "after run A, the box's folder holds exactly the merged tree (read through the
   box): true", and it printed the window: "the writer's "writing the merge" label was up 772.4 s
   (772.422 s)".
3. The merge asked no question, kept every record, and ended done: it printed "mergeCopy gave
   keep=false; stages it called: toMerge, checking, writing, (none)", and the script reported no
   failure for questions, records or endings.
4. The query for containers with the run's label succeeded and listed none, in the script's output
   ("containers with this run's label left: none") and by hand afterwards (exit 0, no ids).
   `docker ps -a --filter label=tachikoma.test` listed no containers.
5. The run's own folder does not exist: the script reported it and its `base` and `run-a` folders
   gone, and the scratch folder it was made in was empty afterwards and was removed by name.
6. `git status --short` showed only this file and the user's own untracked files.
7. 4.6 was committed (b4cd5a09) before the run and is unchanged, and 4.1 to 4.5 are unchanged:
   this part only adds lines after 4.6. This file is CRLF and ASCII with no line over 100
   characters.

Known limits: those in 4.6. One run, so no spread; the window is this PC's, on small files.

### 4.8 The merge log and the record list held open: the plan of both runs, written before they ran

This part says how run D (4.6, 4.7) and the 300-file merge (4.4, 4.5) are timed again, now that
the merge log is opened once for the batched write (the fast-merge plan's step 10b) and Restore
code's record list is opened once for each batch of a merge's records (step 10c). It was written
and committed before either run and is not edited afterwards; the results go in 4.9.

- The questions:
  - how long does the writer's `writing the merge` label stay up for 2,000 files added in one new
    folder, through the box, now that the log and the record list are each closed once per batch?
    4.7 measured 772.4 s.
  - how long does the merge of 300 files (200 added, 50 changed, 50 deleted) take through the box
    now? 4.5 measured 93.8 s. And the undo of run B and the merge with no box (run C), which keep
    one close per row (limit L9) and are expected to take about the same as in 4.5.
- The same as 4.6 and 4.4, unchanged: the fixtures; the image, the boxes and their labels; the
  clocks (the stages, run D's window, host time inside the finish and outside any call); the runs
  (run D: run A's path only; the 300-file script: runs A, B and C and the control); run B's planned
  failure and its check before the throw; every earlier result check; one run each on this PC, with
  nothing else heavy beside it; the rule for starting again.
- The code measured: commit 34bafac5 (steps 10b and 10c built and reviewed; its source is that of
  55fb8543, as the three commits after it change only tests), with this part committed on top.
  Before it, step 9's check was run over steps 10b and 10c, each test file on its own, the box's
  real-Docker tests alone, and the typecheck. All passed, after one writerBox test's wait for a
  nested writer's start was set from its measured start time (commit 34bafac5).
- Order: run D first, once; then, once it has ended and cleaned up, the 300-file script, once.
  Never both at once.

The scripts. Each is a copy of the script 4.6 or 4.4 ran, kept outside the repo and never
committed; the two originals are not changed and keep the SHA-256s 4.6 and 4.4 give.

- Run D's timed copy: SHA-256
  `d423dfdcbfcdfe8cfec215b491a52a0ff4595eb40069462161870132e2e54f0b`.
- The 300-file timed copy: SHA-256
  `b88d0b07f407cfad228dd4c85ce0e725aa6e3421e2124b9158f99921f8983912`.

Each copy differs from its original only in the stand-in for the session's wrapper round the
records (4.1 and 4.4 label it so), and the lines that changed are the same in both. Nothing else
differs: not the fixtures, clocks, boxes, guards or other checks.

- When the store says it batches, as it does through the box, the stand-in's answer offers the one
  member step 10c gave the session's: `endAll`, which ends every file's record at once through the
  store's `endedMany`, one open and one close of the list. On the host the store does not batch, it
  is not offered, and each file's record is ended by itself as before.
- The same timing mark: when `endAll` is called and no ending has been marked yet, it marks "after
  the write", under the same name as before and before it calls the store, so the stage's edges are
  4.6's and 4.4's.
- Every ending counted: it adds one entry per file to the same list of endings, so the script's
  own check that every file's record ended, and ended "done", stands as before.
- Store errors surfaced: each row `endedMany` reports not written, and the close's error it hands
  back, go on the run's list of problems, which fails the run. After step 10c the store's
  `beforeMany` can hand back its own close's error; that goes on the list too. The two marks round
  that call ("records" before it, "write" after it, whatever way it ends) are where they were.
- The new pass check: the run counts the calls of `endAll` and of a per-file ending, and prints
  both. Through the box (run D, and run A of the 300-file script) it fails unless there was one
  `endAll` call and no per-file ending. On the host (run C, the control for this) it fails unless
  there was no `endAll` call and one per-file ending for each of the 300 files, which shows that
  the host merge still takes the one-row route.

The whole diff of run D's copy against its original, with no context lines (`diff -U0`). The
300-file copy's diff has the same changed lines, in the same order; only its hunks' line numbers
differ: they start at lines 406, 410, 424, 435, 437, 445 and 478 of its original.

```
--- run D's script (4.6, 2a27bb86...)
+++ run D's timed copy (d423dfdc...)
@@ -411,0 +412,6 @@
+// Step 10d: when the store batches, the answers also offer endAll, as the session's do
+// (Session.recordMergeMany, the fast-merge plan's step 10c): every record ended at once by the
+// store's endedMany, the "after the write" mark taken at its call. A close's error handed back by
+// beforeMany or by endedMany fails the run, as a row not written does. The run also fails unless
+// the endings took the route expected: through the box one endAll and no per-file "ended"; on the
+// host no endAll and one "ended" per file.
@@ -415,0 +422,2 @@
+  let bulk = 0; // calls of endAll
+  let perFile = 0; // calls of a per-file "ended"
@@ -429,0 +438 @@
+        perFile++;
@@ -440,0 +450 @@
+    let closed;
@@ -442 +452 @@
-      await store.beforeMany(at.records, 1, abs, (a, k) => {
+      closed = await store.beforeMany(at.records, 1, abs, (a, k) => {
@@ -450 +460,20 @@
-    return told;
+    if (closed !== null) {
+      problems.push(`the record list's close in the records stage failed (${closed})`);
+    }
+    if (!store.batches()) return told;
+    const endAll = (hows) => {
+      bulk++;
+      if (endings.length === 0) mark(`${tag}: after the write`);
+      endings.push(...hows);
+      const ends = hows.flatMap((how, k) => {
+        const change = told[k]?.change;
+        return change ? [{ change, how }] : [];
+      });
+      const failed = store.endedMany(at.records, ends, (row) => {
+        problems.push(`an "ended" row was not written (${row})`);
+      });
+      if (failed !== null) {
+        problems.push(`the record list's close as the records were ended failed (${failed})`);
+      }
+    };
+    return Object.assign(told, { endAll });
@@ -485,0 +515,6 @@
+  const howEnded = (b, p) =>
+    `${plural(b, "endAll call")} and ${plural(p, 'per-file "ended" call')}`;
+  const want = ws ? [1, 0] : [0, FILES.length];
+  const route = `run ${tag}'s records were ended by ${howEnded(bulk, perFile)}`;
+  if (bulk === want[0] && perFile === want[1]) log(`${route}, as expected: true`);
+  else fail(`${route}, where ${howEnded(...want)} were expected`);
```

The practice runs, before this part was committed. Run D's timed copy fixes 2,000 added files in
its own text and takes no third argument, so a throwaway practice copy was made from it with only
that figure set to 5 (`const ADDED = 2000;` became `const ADDED = 5;`, the one line of difference).
It ran once through one box and passed every check, the new one among them ("run A's records were
ended by 1 endAll call and 0 per-file "ended" calls, as expected: true"). The timed copies were
then changed once more, only to wrap their new lines to fit this file, so a second practice copy
was made the same way from the changed copy; it too ran once and passed every check, the new one
among them. Both practice copies, and everything they made, were deleted; no figure is kept. The
timed copies' SHA-256s above were taken after the second practice passed, and neither is edited
again. The 300-file copy had no practice run of its own (the plan names one for run D's copy only);
its changed lines are the same as run D's copy's.

A note on Windows PowerShell, for 4.9. On 2026-12-16 Windows PowerShell started more slowly on
this PC than on 2026-12-15, when 4.5 and 4.7 were measured: about 490 ms a run, measured, against
about 320 ms, worked out from the writers tests' times on 2026-12-15. The likely cause, an
antivirus update overnight, is not proven. To see whether that could touch the figures here, one
more throwaway copy, the same as the first practice copy, was run once with a logger of every
program the script's process starts, and deleted after; no timing from it is kept. It started
Docker's client 29 times, and Windows PowerShell twice and `icacls` once, the three all from the
writer's copy (making the writer's folder private), before the merge's first stage. The merge
itself started only Docker's client. So no stage of run D, and not its window, contains a
PowerShell start; the run's whole length does. In the 300-file script, run B's undo, the control
and run C were traced in the code only: none of them calls the code that starts PowerShell
(`privateDir`), and that script's three writer's copies all come before their merges' first
stages.

What 4.9 will report, with no folder paths, times first and in plain words first: how long the
label stayed up then (4.7) and now, how long the 300-file merge took then (4.5) and now, and which
part now takes the time. Then:

- Run D, each figure against 4.7: the window; the records stage, the write and the stage after the
  write, each with box time and host time apart; host time per file then and now; box calls by
  kind (expected the same as 4.7: the two changes add or remove no call into the box; any
  difference explained); the two counts of the new check.
- The 300-file merge, each figure against 4.5: the whole merge; each stage, box time and host time
  apart; the undo of run B (expected about the same: it keeps one close per row, limit L9; any
  difference explained); the merge with no box, run C (expected about the same: it keeps the
  one-row route, which its counts show); the counts of the new check for runs A and C.
- The date, commit and versions; peak memory and the largest request and reply; every check below.

The checks, each stated on its own in 4.9:

1. each timed copy's SHA-256 is the one above, checked just before and just after its run; each
   ended with exit code 0 and its last line "ALL CHECKS IN THE SCRIPT PASSED", its new check among
   them;
2. the two original scripts still have the SHA-256s 4.6 and 4.4 give; the practice copies are gone;
3. the result lines of 4.7 and 4.5: run D printed its window and the box's folder held exactly the
   merged tree; for the 300-file script, run A's merged tree, run B's check before the throw, run
   B's log ending "undone" and the base tree after it, and run C equal to run A's result and to the
   merged tree;
4. the merges asked no question, kept every record and ended done;
5. the Docker query for containers with each run's label succeeded and listed none, in the
   script's output and once more by hand; `docker ps -a --filter label=tachikoma.test` is also
   shown;
6. each run's own folder does not exist;
7. `git status --short` in the repo shows only this file and the user's own untracked files; 4.8
   was committed before the first timed run and is unchanged; 4.1 to 4.7 are unchanged; 4.9 holds
   every figure listed above; this file is CRLF and ASCII with no line over 100 characters.

Known limits: those in 4.1, 4.4 and 4.6, and these:

- One run each, so there is no spread, and each comparison with 4.5 and 4.7 is one run against
  one run, made a day apart.
- One PC (limit L7): closing a changed file here costs time in proportion to its size, which is
  what steps 10b and 10c save. What they save on another machine is not measured.
- The records and the gate are a stand-in for the session's wrapper, as 4.1 labels them; the
  stand-in now ends the records as the session does when its store batches.

There is no target. As an estimate from a scratch timing on this PC, outside any merge, and not a
target: the profile made after 4.7 (its section 9) wrote 6,000 merge-log rows in 172.5 s with an
open and a close for each row, and in 13.0 s with one open and one close for all of them. The user
reads 4.9 and decides whether the new time is good enough.

### 4.9 The merge log and the record list held open: the result (measured)

In plain words:

- **The checklist's case, 2,000 files added in one new folder:** the writer's `writing the merge`
  label stayed up for 485.6 s, about 8 minutes 6 seconds, through the box on this PC. In 4.7 it was
  772.4 s, about 12 minutes 52 seconds: 286.8 s less, about 37% shorter. The host's own work in
  that time fell from 263.1 s to 14.6 s, from about 132 ms to about 7 ms for each added file.
  What takes the time now is the box's calls, 470.9 s of the 485.6 s: above all the bytes of each
  new file, still one call each (step 6 not built), 269.4 s, and the finish, 130.6 s.
- **The 300-file merge:** 91.4 s through the box, against 93.8 s in 4.5: about the same. Its host
  work halved, from 15.8 s to 7.7 s, but its box calls took 5.7 s longer (83.7 s against 78.0 s),
  most of it in one call (`checkMany`, 10.1 s against 2.1 s). One run of each cannot say whether
  that call was slower by chance; 4.5 already saw one batched call vary about 2.4 times within a
  run. So for 300 files the change saves about 8 s of host work, and that is smaller than how much
  the box's calls vary from run to run.
- **The undo of run B** (one close per row, limit L9) took 203.0 s against 196.6 s, with the same
  1,398 calls: about the same, as 4.8 expected.
- **The merge with no box (run C)** took 30.4 s against 20.9 s in 4.5, about 45% longer, though
  it took the same one-row route (its counts show it) and its code for that route is unchanged.
  This run does not show why; see "Not explained" below.
- **Today's slower Windows PowerShell does not touch any of these figures:** as 4.8 says, no stage
  starts it. The runs were made a day after 4.5 and 4.7, and nothing here separates the two
  changes from any other difference between the two days.

- Run on 2026-12-16 by this PC's clock (still 2026-12-15 in UTC), at commit 67c82325 (it adds
  only 4.8; the code is that of 34bafac5, whose source is that of 55fb8543), once each, as 4.8
  says, run D first and the 300-file script after it had ended and cleaned up. Docker engine
  29.9.3, Node 24.22.1. Neither run stopped early, and neither was run a second time. Nothing else
  heavy ran beside them.
  - Run D: 19:58:41 to 20:08:40 UTC, 9 minutes 59 seconds in all (4.7: 14 minutes 45 seconds).
  - The 300-file script: 20:08:53 to 20:15:52 UTC, 6 minutes 59 seconds in all (4.5: 7 minutes 13
    seconds).
- Each script that ran has the SHA-256 4.8 gives, checked just before and just after its run.
- Containers: run D's started in 0.5 s; the 300-file script's run A and run B boxes in 0.4 s each.
  Their removals, confirmed by the label query, took 0.3 s, 0.3 s and 0.5 s. None of this is in
  any stage's time.
- The time outside the stages. The stages time only the merges; each whole run also holds the
  script's own setup and checks. From the gaps between the logs' timestamps (the script does not
  time these parts itself):
  - Run D: 598.1 s from its first logged line to its last, 507.3 s in the stages, about 91 s
    outside them. About 85.0 s of it is the script's check after the merge that the box's folder
    holds the merged tree: a listing of the folder and one batched look at its 2,000 files, read
    through the box, not timed apart. About 3.7 s is the writer's copy taken through the box and
    the 2,000 files written into it; about 0.8 s making the fixture and starting the box; about
    1.3 s removing the box and the run's folders. The 19:58:41 above is not in the log: it is the
    shell's start time, to the whole second, taken just before Node started. The about 1.3 s from
    it to the first logged line holds Node's start, the loading of the code and the script's
    checks of Docker and its image, not timed apart. 4.7's run had the same shape: 884.8 s from
    its first logged line to its last, 795.1 s in the stages, 83.4 s in the same check and 4.5 s in
    the writer's copy.
  - The 300-file script: 419 s in all, 394.7 s in its stages (the control and the proof look
    included), about 24 s outside them: about 15.3 s for the three writer's copies with the
    writer's changes (6.5 s through the first box; 6.7 s through the second, worked out as the
    9.6 s gap from that box's start to run B's start less the control look's 2.9 s, which the
    stages already count; 2.1 s on the host with run C's folders), 5.7 s for the script's checks
    of the box's folder after runs A and B (4.5 s and 1.2 s), and about 3 s for the fixture, the
    two boxes' starts and removals and the clean-up.
  - Each writer's copy runs Windows PowerShell twice (4.8). How much of the copies' time that was
    in these runs was not measured.
  - None of this is in run D's window (485.6 s) or in any stage figure in this part.

**Run D, against 4.7.**

The window is the four rows from "Writing, before the first record" to "After the write": 485.6 s
(485.585 s), the four rows adding up to 485.6 s. The counting's own time was 0.1 s in the write
and 0.0 s elsewhere.

| Stage | Then, s | Now, s | Box then | Box now | Host then | Host now |
|---|---|---|---|---|---|---|
| First check (with the host's listing and the decision) | 13.0 | 9.2 | 11.5 | 7.7 | 1.5 | 1.5 |
| Waiting for the lock | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| Check under the lock | 9.7 | 12.6 | 8.6 | 11.4 | 1.1 | 1.1 |
| Writing, before the first record | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| Records for Restore code | 37.7 | 12.3 | 12.1 | 12.3 | 25.6 | 0.1 |
| Write | 672.6 | 473.2 | 497.1 | 458.6 | 175.3 | 14.4 |
| After the write | 62.2 | 0.1 | 0.0 | 0.0 | 62.2 | 0.1 |
| In all | 795.1 | 507.3 | 529.3 | 490.0 | 265.7 | 17.3 |
| The window | 772.4 | 485.6 | 509.2 | 470.9 | 263.1 | 14.6 |

- The finish was open 136.1 s of the write now: 130.6 s of box time and 5.5 s of host time.
- The write's host time, in its two parts: inside the finish 68.4 s then, 5.5 s now (over 1,999
  waits both times, so about 34 ms then and about 3 ms now between one file's answer and the next
  "go"); outside any call 106.9 s then, 9.0 s now.
- Host time per added file in the window: about 132 ms then (263.1 s / 2,000), about 7 ms now
  (14.6 s / 2,000). In 4.5's 300-file merge it was about 50 ms (the records, the write and after
  the write, 15.3 s / 300).
- The two checks are not part of the window, and the two changes do not touch them: together
  21.8 s now against 22.7 s then, one up and one down.

Calls by kind (count, seconds of box time, mean seconds a call), now and then:

| Call | Now | Then |
|---|---|---|
| First check, `lookMany` 1 | 7.7 s | 11.5 s |
| Check under the lock, `lookMany` 1 | 11.4 s | 8.6 s |
| Records, `lookMany` 1 | 12.3 s | 12.1 s |
| Write, `lookMany` 2 (its own look, the missing folder's) | 11.5 s (5.744) | 9.0 s (4.508) |
| Write, `startMany` 1 | 30.5 s | 33.5 s |
| Write, the bytes, `raw in` 2,000 | 269.4 s (0.135) | 266.1 s (0.133) |
| Write, `checkMany` 1 | 16.6 s | 16.6 s |
| Write, `finishMany` 1, box time | 130.6 s | 171.9 s |

- Calls counted: 2,008, the same as 4.7 and as 4.6's budget: each check 1, the records 1, the
  write 2,005. The two changes add or remove no call into the box, as 4.8 expected.
- One-file calls per file: added 2,001 / 2,000 = 1.00, as in 4.7 (the look at the missing folder
  counts as one "added" call).
- The new check: "run A's records were ended by 1 endAll call and 0 per-file "ended" calls, as
  expected: true".
- The finish's box time fell 41.3 s (86 ms to 65 ms a file), which neither change was meant to do.
  Box time inside the finish is the time from a "go" leaving this process to the answer arriving,
  so it includes the pipe's delay each way. This run does not show why it fell.
- Largest request and reply: each check and the records 116,132 and 127,899 bytes, as in 4.7; the
  write 629,454 and 366,951 (4.7: 631,251 and 368,952).
- Peak memory of the host's Node process only (not Docker's client programs, not the box): 137 MB
  (4.7: 120 MB).

**The 300-file merge, against 4.5.**

Run A, through the box. The counting's own time was 0.0 s in every stage.

| Stage | Then, s | Now, s | Box then | Box now | Host then | Host now |
|---|---|---|---|---|---|---|
| First check (with the host's listing and the decision) | 6.4 | 3.6 | 6.1 | 3.3 | 0.3 | 0.3 |
| Waiting for the lock | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| Check under the lock | 6.1 | 3.5 | 5.9 | 3.3 | 0.2 | 0.2 |
| Writing, before the first record | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| Records for Restore code | 8.8 | 4.4 | 7.0 | 4.4 | 1.8 | 0.0 |
| Write | 69.6 | 79.9 | 58.9 | 72.7 | 10.6 | 7.2 |
| After the write | 2.9 | 0.0 | 0.0 | 0.0 | 2.9 | 0.0 |
| In all | 93.8 | 91.4 | 78.0 | 83.7 | 15.8 | 7.7 |

- The finish was open 12.1 s of the write now: 11.1 s of box time and 1.0 s of host time.
- The write's host time, in its two parts: inside the finish 4.1 s then, 1.0 s now (over 299
  waits both times, about 14 ms then and about 3 ms now); outside any call 6.6 s then, 6.1 s now.
- The stages the two changes touch (the records, the write's host time, after the write) took
  15.3 s of host time then and 7.2 s now. The rest moved with the box's calls.
- Calls by kind now, then in brackets:
  - first check `lookMany` 1, 3.3 s (6.1 s); check under the lock `lookMany` 1, 3.3 s (5.9 s);
  - records `lookMany` 1, 2.4 s (4.2 s), `takeMany` 1, 2.0 s (2.8 s);
  - write: `lookMany` 2, 4.3 s, 2.169 s mean (2.2 s, 1.124 s); `takeMany` 1, 3.0 s (0.8 s);
    `startMany` 1, 6.0 s (4.8 s); the bytes, `raw in` 250, 38.3 s, 0.153 s mean (33.6 s, 0.134
    s); `checkMany` 1, 10.1 s (2.1 s); `finishMany` 1, 11.1 s of box time (15.3 s).
- Calls: 260 (as in 4.5): each check 1, the records 2, the write 256. One-file calls per file in
  the write: added 201 / 200, changed 50 / 50, deleted 0 / 50, as in 4.5. No file went to a
  one-file route.
- The new check: "run A's records were ended by 1 endAll call and 0 per-file "ended" calls, as
  expected: true".
- Largest request and reply: each check 75,931 and 34,507 bytes (4.5: 75,931 and 34,385); records
  77,865 and 34,507 (77,743 and 34,385); write 158,919 and 50,900 (159,033 and 51,001).

Run B, the failed merge and its undo (the control and the proof look are the script's, and are
left out of "In all"). The counting's own time was 0.1 s in the undo and 0.0 s elsewhere.

| Stage | Then, s | Now, s | Calls | Box now | Host now |
|---|---|---|---|---|---|
| Control: one batched look at the 300 paths (not in the merge) | 3.4 | 2.9 | 1 | 2.9 | 0.0 |
| Check | 4.7 | 2.7 | 1 | 2.6 | 0.2 |
| Write, up to the planned failure | 73.7 | 58.9 | 256 | 56.8 | 2.1 |
| Proof look at every planned file (not part of the merge) | 8.1 | 5.3 | 1 | 5.3 | 0.0 |
| Undo | 196.6 | 203.0 | 1,398 | 196.9 | 6.1 |
| In all (control and proof look left out) | 275.0 | 264.7 | 1,655 | 256.3 | 8.3 |

- The planned failure: at "read" of the last planned file, a changed file. `writeMerge` gave
  "undone: run B's planned failure, at the last planned file".
- Write, up to the planned failure, now (then): `lookMany` 2, 2.9 s, 1.434 s mean (4.4 s);
  `takeMany` 1, 1.8 s (3.2 s); `startMany` 1, 4.9 s (6.9 s); `raw in` 250, 33.7 s, 0.135 s (33.6 s,
  0.134 s); `checkMany` 1, 2.2 s (2.6 s); `finishMany` 1, 11.4 s of box time and 0.8 s of host time
  inside it over 299 waits (15.0 s and 3.3 s); host time outside any call 1.3 s (4.8 s). Its box
  time was 56.8 s (65.6 s) and its host time 2.1 s (8.1 s). The finish stayed open 0.0 s more after
  the planned failure, the proof look's 5.3 s taken out of it, and was open 12.2 s in its stage.
- **The undo, now against 4.5,** the same code and the same 1,398 calls, kind by kind (count,
  seconds, mean a call): the finish's stop ("kill") 1, 0.1 s, 0.098 s (0.102 s); a look at a path
  not there 100, 13.4 s, 0.134 s (13.0 s, 0.130 s); a look at a file 499, 69.8 s, 0.140 s (68.7 s,
  0.138 s); `raw in` 99, 14.1 s, 0.143 s (13.1 s, 0.133 s); `swapCheck` 99, 14.8 s, 0.149 s
  (13.6 s, 0.138 s); `swapEnd` 299, 44.5 s, 0.149 s (43.6 s, 0.146 s); `swapStart` 299, 39.9 s,
  0.134 s (39.1 s, 0.131 s); `unstage` 2, 0.3 s, 0.130 s (0.3 s, 0.151 s). Per file: added 800 /
  200 = 4.00, changed 296 / 50 = 5.92, deleted 300 / 50 = 6.00, and 2 calls naming no file of the
  fixture, all as in 4.5. Its box time was 196.9 s (191.5 s) and its host time 6.1 s (5.0 s). It
  took 6.4 s longer (3%). Most kinds of call had a slightly higher mean than in 4.5 (the stop's
  and `unstage`'s were lower), where in 4.5 every kind's was slightly lower than in 4.2. That may
  be run-to-run variation, and one run of each cannot tell.
- Largest request and reply: the control and the check 75,931 and 34,401 bytes (4.5: 34,394);
  the proof look 75,931 and 59,386 (59,436); the write 158,656 and 50,800 (158,700 and 50,800);
  the undo 69,555 and 212, as in 4.5.

Run C, the same merge with no box, now (then): first check 0.4 s (0.4 s); waiting 0.0 s (0.0 s);
check under the lock 0.3 s (0.3 s); writing before the first record 0.0 s (0.0 s); records 4.2 s
(3.1 s); write 22.2 s (13.9 s); after the write 3.3 s (3.2 s); in all 30.4 s (20.9 s). It made no
calls into the box. The new check: "run C's records were ended by 0 endAll calls and 300 per-file
"ended" calls, as expected: true", so the host merge still takes the one-row route.

Over the whole script: 1,916 calls counted (run B's proof look not among them), as in 4.5. Peak
memory of the host's Node process only: 94 MB after run A, 113 MB after run B, 133 MB over the
whole run (4.5: 95 MB, 112 MB, 112 MB).

Not explained, and one run each cannot show it:

- **Run C took 9.5 s longer than in 4.5** (30.4 s against 20.9 s), 8.3 s of it in the write. It
  wrote through the one-row route both times, with a close per row of the merge log and of the
  record list, and that route's code is unchanged. Nothing in the script times inside it. The two
  runs were a day apart, and between them this PC's Windows PowerShell started more slowly (4.8);
  whether the PC's file work changed too was not measured.
- **Run A's `checkMany` took 10.1 s,** against 2.1 s in 4.5 and 2.2 s in run B of this same run,
  for the same 250 files. It is most of why run A's write and the whole 300-file merge were not
  faster.
- **The bytes calls in run A averaged 0.153 s,** against 0.134 s in 4.5 and 0.135 s in run B and in
  run D of this same day.
- **The finish's box time fell** in all three runs that wrote through the box: run D 171.9 s to
  130.6 s, run A 15.3 s to 11.1 s, run B 15.0 s to 11.4 s.

The checks from 4.8:

1. Each timed copy's SHA-256 was the one 4.8 gives, checked just before and just after its run.
   Each ended with exit code 0, and its last line was "ALL CHECKS IN THE SCRIPT PASSED". The new
   check passed in each: run D's run A and the 300-file script's run A with 1 `endAll` call and 0
   per-file endings, and run C with 0 and 300.
2. The two original scripts still have the SHA-256s 4.6 and 4.4 give. The practice copies are
   gone.
3. Run D printed its window and "after run A, the box's folder holds exactly the merged tree (read
   through the box): true". The 300-file script printed the same line for its run A; "run B's
   prefix check, before the throw: every planned file but the last held its merged state and the
   last did not: true"; "run B's log ends undone: true"; "after run B, the box's folder holds
   exactly the base tree (read through the box): true"; "after run C, the host folder equals run
   A's result: true"; and "after run C, the host folder holds exactly the merged tree: true".
4. The merges asked no question, kept every record and ended done: run D's and the 300-file
   script's runs A and C each printed "mergeCopy gave keep=false; stages it called: toMerge,
   checking, writing, (none)", and the scripts reported no failure for questions, records or
   endings.
5. The query for containers with each run's label succeeded and listed none, in each script's
   output ("containers with this run's label left: none") and by hand after each run (exit 0, no
   ids). `docker ps -a --filter label=tachikoma.test` listed no containers after each.
6. Each run's own folder does not exist: each script reported its folder and the folders in it
   gone, and the scratch folder each was made in was empty afterwards and was removed by name.
7. `git status --short` showed only this file and the user's own untracked files. 4.8 was
   committed (67c82325) before the first timed run and is unchanged, and 4.1 to 4.7 are unchanged:
   this part only adds lines after 4.8. This part holds every figure the scripts printed. This file
   is CRLF and ASCII with no line over 100 characters.

Known limits: those in 4.8. One run each, so no spread; each comparison is one run against one
run, a day apart; what the two changes save on another machine was not measured (limit L7).

The user reads this part and decides whether the new time is good enough. Step 11 then takes the
2,000-file window from here where it says "run D's figure", and the 300-file figures from here
where it says 4.5.

The user's decision, recorded 2026-12-16 after reading this part: the new time is good enough for
this pull request. Step 6 (one stream for new files' bytes) is later work, for a later release.
