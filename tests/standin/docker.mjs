// The stand-in Docker for the real command (register.mjs), answering as tests/cli.test.ts's in-process stand-ins do: a
// ready Docker with the image built, the box started as "b0x", its node check and git passing. TACHI_TEST_STANDIN_DOCKER
// is "start-fails" for a box Docker will not start, and "stuck" for one Docker still lists once removed. Nothing is
// recorded unless TACHI_TEST_STANDIN_LOG names a file, which gets each command's arguments as one JSON line; otherwise
// the test reads the command's output and folders.
// A sites launch (8c-2b plan, Step 11) gets its network, its proxy's first line and address, and the launch check's
// passing answers, as tests/sandbox/sitesNet.test.ts's stand-ins give them; "sites-leak" is a box whose check connects
// straight to an outside address.
// The real module's other exports come from the build the start runs, at the address TACHI_TEST_BUILD gives (cleanup
// plan, step 14d).
// "host-box" runs the box's file calls (the helper's loader, the raw-byte program) with this machine's Node, through
// the runner's own pipes, on the host folder the box was started with at /work, which the helper is given as its root,
// as tests/sandbox/boxBytes.test.ts's stand-in does (release 11 plan, the step 17 review). A subagent's box has an id of
// its own there, so each box's calls run on its own folder, whose files are /work's both ways, in the request and in the
// helper's answer (release 13a plan-piece-15a, section 6, the launch's check).
// "held-kill" (release 12a plan, step 20's re-check; answers.md items 47 and 51): a box command `sleep ...` runs until
// it is stopped, its docker exec then rejecting as the real runner's does (sandbox/docker.ts), and the stop's kill in
// the box (killInBox) is held until the file TACHI_TEST_STANDIN_RELEASE names is there, when ["released"] is logged.
// "claude-box" (release 12c plan, step 18): a `docker exec` whose program is `claude` (argvInGroup,
// sandbox/executor.ts) runs the stand-in claude (claude.mjs) with the same arguments, with this machine's Node, as
// "host-box" runs Node, given only the variables the call passes by name (`-e NAME`, the value from the docker
// program's own environment, as Docker takes it) and the stand-in's own switches (TACHI_TEST_STANDIN_CLAUDE...),
// without the names the call removes (`env -u NAME`), so the stand-in's log shows the environment the program in the
// box would get. Every other call is answered as with no mode given.
// Driven by files (release 13a plan, step 16, R8): TACHI_TEST_STANDIN_BOX names a folder, whose files a test
// (tests/loopHarness.ts) makes at any moment of the run, for every process of it. They go with any mode, and with each
// other. While a file of these names is there:
// - missing: there is no docker program.
// - down: every command fails, as Docker's program does while its engine is not running.
// - hold-start: a box's start logs ["start begun"] and waits for the file "start". Holding "fail", that one gives
//   Docker's failure, as "start-fails" does; anything else, and the box starts.
// - hold-stop: a removal (rm -f) logs ["stop begun"] and waits for the file "stop", then goes on as below.
// - name-taken: a start with --name is refused as Docker refuses a name in use.
// - rm-fails, inspect-fails: a removal, or an inspect, gives an error.
// - check.json, { marker, answers: [{ code, out?, err?, wait? }] }: a command in the box that begins with `marker` gets
//   the next answer, one a call, whichever process calls. With `wait`, it logs ["check held", <wait>] and answers once
//   the file of that name is there; stopped meanwhile, it rejects as "held-kill"'s does. A call with no answer left
//   rejects, saying so.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const { dockerState, HostFileError, lineSplitter, launch, ReaderStopped } =
  await import(new URL("sandbox/docker.js", process.env.TACHI_TEST_BUILD).href);

const ok = (out = "") => ({ code: 0, out, err: "" });
// This PC's `docker info`, the parts read (tests/sandbox/executor.test.ts).
const INFO = JSON.stringify({ NCPU: 24, MemTotal: 33518923776, SecurityOptions: [], MemoryLimit: true, CpuCfsQuota: true, PidsLimit: true });

// The proxy's first line, and the launch check's answer from a real passing box (tests/sandbox/sitesNet.test.ts).
const FIRST = '{"port":40103,"udp":53,"tcp":53}';
const TRIE = [
  "  +-- 0.0.0.0/0 2 0 2",
  "     +-- 127.0.0.0/8 2 0 2",
  "        +-- 127.0.0.0/31 1 0 0",
  "           |-- 127.0.0.0",
  "              /8 host LOCAL",
  "           |-- 127.0.0.1",
  "              /32 host LOCAL",
  "        |-- 127.255.255.255",
  "           /32 link BROADCAST",
  "     +-- 172.23.0.0/16 2 0 2",
  "        +-- 172.23.0.0/31 1 0 0",
  "           |-- 172.23.0.0",
  "              /16 link UNICAST",
  "           |-- 172.23.0.1",
  "              /32 host LOCAL",
  "        |-- 172.23.255.255",
  "           /32 link BROADCAST",
];
const V6 = [
  "00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 " +
    "ffffffff 00000001 00000000 00200200       lo",
  "00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 " +
    "00000000 00000004 00000000 80200001       lo",
];
const RULES = [
  { family: 4, table: 255, attrs: { "14": "ffffffff", "15": "ff000000", "21": "02" } },
  { family: 4, table: 254, attrs: { "6": "fe7f0000", "14": "ffffffff", "15": "fe000000", "21": "02" } },
  { family: 4, table: 253, attrs: { "6": "ff7f0000", "14": "ffffffff", "15": "fd000000", "21": "02" } },
  { family: 6, table: 255, attrs: { "14": "ffffffff", "15": "ff000000", "21": "02" } },
  { family: 6, table: 254, attrs: { "6": "fe7f0000", "14": "ffffffff", "15": "fe000000", "21": "02" } },
].map((r) => ({ ...r, action: 1, tos: 0, flags: 0, src_len: 0, dst_len: 0 }));
const passing = (check) => ({
  fib_trie: ["Main:", ...TRIE, "Local:", ...TRIE, ""].join("\n"),
  ipv6_route: `${V6.join("\n")}\n`,
  rules: { text: JSON.stringify(RULES) },
  direct: process.env.TACHI_TEST_STANDIN_DOCKER === "sites-leak" ? { connected: true } : { error: "ENETUNREACH" },
  unlisted: { status: `HTTP/1.1 403 Tachikoma's sandbox refused unlisted.${check}:443: not on the allowed sites` },
  tunnel: { status: "HTTP/1.1 200 Connection established", after: 0 },
  lookup: { error: "EAI_AGAIN" },
});
// The launch's network, from its create, and the check's made-up name, from the check's command.
let network = "";
let check = "";
// The host folder each box was started with at /work, by the box's id ("host-box"), and a path taken there and back.
const works = new Map();
const toHost = (work) => (_key, v) => (typeof v === "string" && /^\/work(\/|$)/.test(v) ? path.join(work, v.slice("/work".length)) : v);
const toBox = (work) => (_key, v) => {
  const rel = typeof v === "string" && path.isAbsolute(v) ? path.relative(work, v) : "..";
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? v : path.posix.join("/work", ...rel.split(path.sep));
};

// The stand-in claude in a box ("claude-box"): its pieces of output to the runner's receivers as they come, and its
// exit code, as the real runner gives them; a stop kills it and rejects, as the real runner's does.
const CLAUDE = fileURLToPath(new URL("./claude.mjs", import.meta.url));
const inBox = (args, env, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLAUDE, ...args], { env, signal: opts.signal, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => {
      out += d;
      opts.stdout?.(d);
    });
    child.stderr.setEncoding("utf8").on("data", (d) => {
      err += d;
      opts.stderr?.(d);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
  });

const failure = (code, words) => ({ code, out: "", err: `docker: Error response from daemon: ${words}\n` });
// "Driven by files" above: the answer they give this call, or undefined for the answers below.
const box = process.env.TACHI_TEST_STANDIN_BOX;
const inFolder = (name) => box !== undefined && existsSync(path.join(box, name));
const until = (name, signal) =>
  new Promise((resolve, reject) => {
    const look = () => {
      if (signal?.aborted) reject(new Error("docker was stopped"));
      else if (inFolder(name)) resolve();
      else setTimeout(look, 20);
    };
    look();
  });
async function fromFiles(args, opts, note) {
  const [verb] = args;
  if (inFolder("missing")) return "missing";
  if (inFolder("down")) return { code: 1, out: "", err: "error during connect: made-up\n" };
  if (verb === "run") {
    if (args.includes("--name") && inFolder("name-taken")) {
      const name = args[args.indexOf("--name") + 1];
      return failure(125, `Conflict. The container name "/${name}" is already in use by container "0123456789ab". You have to remove (or rename) that container to be able to reuse that name.`);
    }
    if (inFolder("hold-start")) {
      note("start begun");
      await until("start", opts.signal);
      if (readFileSync(path.join(box, "start"), "utf8") === "fail") return failure(125, "made-up failure.");
    }
  }
  if (verb === "rm") {
    if (inFolder("hold-stop")) {
      note("stop begun");
      await until("stop", opts.signal);
    }
    if (inFolder("rm-fails")) return failure(1, "made-up failure to remove.");
  }
  if (verb === "inspect" && inFolder("inspect-fails")) return failure(1, "made-up failure to inspect.");
  if (verb === "exec" && args[1] === "-w" && inFolder("check.json")) {
    const { marker, answers } = JSON.parse(readFileSync(path.join(box, "check.json"), "utf8"));
    if (!args.at(-1).startsWith(marker)) return undefined;
    // One byte a call, so every process of the run counts on.
    const count = path.join(box, "check-calls");
    const n = existsSync(count) ? statSync(count).size : 0;
    appendFileSync(count, ".");
    const answer = answers[n];
    if (!answer) throw new Error(`the test gave ${answers.length} answers to its check, and this is call ${n + 1}`);
    if (answer.wait !== undefined) {
      note("check held", answer.wait);
      await until(answer.wait, opts.signal);
    }
    const { code, out = "", err = "" } = answer;
    for (const text of [out, err]) if (text) opts.data?.(text);
    return { code, out, err };
  }
}

export const docker = async (args, opts = {}) => {
  const log = process.env.TACHI_TEST_STANDIN_LOG;
  const note = (...line) => log && appendFileSync(log, `${JSON.stringify(line)}\n`);
  note(...args);
  const [verb] = args;
  const driven = await fromFiles(args, opts, note);
  if (driven) return driven;
  if (verb === "network" && args[1] === "create") network = args.at(-1);
  if (verb === "network" && args[1] === "inspect") return ok('[{"Subnet":"172.23.0.0/16"}]\n');
  if (verb === "logs" && args[1] === "--follow") {
    opts.line?.(FIRST);
    return ok();
  }
  if (verb === "logs") return ok(`${FIRST}\n{"lookup":"${check}"}\n`);
  if (verb === "inspect" && args[2]?.includes(".IPAddress")) return ok("172.23.0.2\n"); // the proxy's address
  if (verb === "inspect" && args[2] === "{{json .NetworkSettings.Networks}}") {
    return ok(`{"${network}":{"Gateway":"","IPAddress":"172.23.0.1"}}\n`);
  }
  if (verb === "exec" && args[1] === "-i" && args[3] === "node") {
    check = args[7];
    return ok(JSON.stringify(passing(check)));
  }
  if (verb === "version") return ok("linux\n");
  if (verb === "image") return ok("sha256:0\n");
  if (verb === "info") return ok(`${INFO}\n`);
  if (verb === "run") {
    const mount = args.find((a, i) => args[i - 1] === "-v" && a.endsWith(":/work"));
    const writer = args.find((a) => a.startsWith("tachikoma.subagent="))?.split("=")[1];
    const id = writer && process.env.TACHI_TEST_STANDIN_DOCKER === "host-box" ? `b0x-${writer}` : "b0x";
    if (mount) works.set(id, mount.slice(0, -":/work".length));
    if (process.env.TACHI_TEST_STANDIN_DOCKER === "start-fails") return { code: 125, out: "", err: "docker: Error response from daemon: made-up failure.\n" };
    return ok(`${id}\n`);
  }
  if (verb === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
  if (verb === "exec" && args[4] === "git") return ok();
  if (verb === "exec" && process.env.TACHI_TEST_STANDIN_DOCKER === "held-kill") {
    if (args[1] === "-w" && args.at(-1).startsWith("sleep ")) {
      return new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("docker was stopped")), { once: true }));
    }
    if (args[2] === "bash" && args[4]?.startsWith("touch ")) {
      return new Promise((resolve) => {
        const look = () => {
          if (!existsSync(process.env.TACHI_TEST_STANDIN_RELEASE)) return void setTimeout(look, 20);
          if (log) appendFileSync(log, `${JSON.stringify(["released"])}\n`);
          resolve(ok());
        };
        look();
      });
    }
  }
  const end = args.indexOf("--");
  if (verb === "exec" && process.env.TACHI_TEST_STANDIN_DOCKER === "claude-box" && end !== -1 && args[end + 1] === "claude") {
    const named = (flag, list) => list.flatMap((a, i) => (list[i - 1] === flag ? [a] : []));
    const passed = named("-e", args.slice(0, args.indexOf("bash")));
    const removed = named("-u", args.slice(args.indexOf("env"), end));
    const own = (name) => passed.includes(name) || name.startsWith("TACHI_TEST_STANDIN_CLAUDE");
    const env = Object.fromEntries(Object.entries({ ...process.env, ...opts.env }).filter(([name]) => own(name) && !removed.includes(name)));
    return inBox(args.slice(end + 2), env, opts);
  }
  if (verb === "exec" && args[1] === "-w") return ok("v24.22.2 function"); // the node check
  if (verb === "exec" && args[1] === "-i" && process.env.TACHI_TEST_STANDIN_DOCKER === "host-box") {
    const work = works.get(args[2]);
    const sent = opts.input && JSON.parse(opts.input.toString("utf8"));
    if (sent) sent.request = JSON.parse(JSON.stringify(sent.request), toHost(work));
    const input = sent ? Buffer.from(JSON.stringify(sent), "utf8") : opts.input;
    const words = args.slice(args.indexOf("_") + 1).map((word) => toHost(work)("", word));
    const got = await launch(process.execPath, ["-e", ...words], { ...opts, input });
    // A program that streams bytes to a reader has its answer on stderr, with no path in it.
    return sent && !opts.read && got.out ? { ...got, out: JSON.stringify(JSON.parse(got.out, toBox(work))) } : got;
  }
  if (verb === "inspect") return ok("true\n");
  // never removed; the lead's box, so a listing of writers' boxes, all or one's (release 12b plan, step 26), gives none
  if (verb === "ps" && args.includes("-q") && !args.some((a) => a.startsWith("label=tachikoma.subagent")) && process.env.TACHI_TEST_STANDIN_DOCKER === "stuck") return ok("b0x\n");
  return ok();
};
