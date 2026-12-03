import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DockerRun, RunOptions } from "../../src/sandbox/docker.js";
import { type BoxOptions, DockerExecutor, SETUP_LIMIT_MS } from "../../src/sandbox/executor.js";
import { proxyFailed, type SitesOptions, startSitesNet } from "../../src/sandbox/sitesNet.js";
import { tempDir } from "../helpers.js";
import { cleanUp } from "./cleanUp.js";

// Release 10 plan, step 30: the real-Docker tests' clean-up (cleanUp.ts), with a stand-in for the real runner, so no
// Docker is needed. The stand-in records each call with the options it came with and how it ended, answers by the
// call, and can hold a call open: until its signal fires, as the real runner is stopped, or until the test lets it go.

type Answer = Awaited<ReturnType<DockerRun>>;
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
const failed = (err: string): Answer => ({ code: 1, out: "", err });
const LOOKUPS = (session: string) => [
  `ps -a -q --filter label=tachikoma.session=${session}`,
  `network ls -q --filter label=tachikoma.session=${session}`,
];

interface Call {
  args: string[];
  opts: RunOptions | undefined;
  ended?: "answered" | "stopped" | "let go";
}

// `answer` gives each call's answer, or "hold" (ends when its signal fires) or "held" (ends only when let go).
function standIn(answer: (args: string[]) => Answer | "hold" | "held" = () => ok()) {
  const calls: Call[] = [];
  const log: string[] = [];
  let reached!: () => void;
  const holding = new Promise<void>((resolve) => (reached = resolve));
  let letGo: (() => void) | undefined;
  const run: DockerRun = (args, opts) => {
    const call: Call = { args, opts };
    calls.push(call);
    log.push(args.join(" "));
    const got = answer(args);
    if (got !== "hold" && got !== "held") {
      return Promise.resolve().then(() => {
        call.ended = "answered";
        return got;
      });
    }
    return new Promise((resolve, reject) => {
      opts?.signal?.addEventListener("abort", () => {
        log.push("stop fired");
        if (got === "held") return;
        call.ended = "stopped";
        reject(new Error("docker was stopped"));
      });
      letGo = () => {
        call.ended = "let go";
        resolve(ok("b0x\n"));
      };
      reached();
    });
  };
  return { run, calls, log, holding, letGo: () => letGo!() };
}

// A promise and the function that settles it, for a launch the test holds at a point of its own.
function gate() {
  let pass!: () => void;
  const passed = new Promise<void>((resolve) => (pass = resolve));
  return { passed, pass };
}

const GB = 2 ** 30;
const BOX: BoxOptions = {
  image: "tachikoma-sandbox:0123456789ab",
  folder: path.join(os.tmpdir(), "project"),
  network: "off",
  limits: { memory: 4 * GB, cpus: 4, pids: 1024 },
  mounts: [],
  session: "s1",
  user: "1000:1000",
};
const SITES = { network: "tachikoma-sites-aaa", proxy: "tachikoma-proxy-aaa", address: "172.23.0.2", port: 40103 };
const REMOVALS = [["rm", "-f", "b0x"], ["rm", "-f", SITES.proxy], ["network", "rm", SITES.network]];

describe("the routing runner", () => {
  it("passes a removal exactly as it came, also after the test's stop has fired", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    const own = { signal: new AbortController().signal };
    const reached = gate();
    const stopped = gate();
    const going = c.launch(async (run) => {
      await run(["run", "-d"]);
      reached.pass();
      await stopped.passed;
      for (const args of REMOVALS) await run(args, own);
      await run(["rm", "-f", "b0x"]);
    });
    await reached.passed;
    const ending = c.end();
    expect(real.calls[0]!.opts!.signal!.aborted).toBe(true);
    stopped.pass();
    await going;
    await ending;
    const sent = real.calls.slice(1, 5);
    expect(sent.map((call) => call.args)).toEqual([...REMOVALS, ["rm", "-f", "b0x"]]);
    for (const call of sent.slice(0, 3)) expect(call.opts).toBe(own);
    expect(sent[3]!.opts).toBeUndefined();
  });

  it("gives each other call during a launch a signal that fires on the test's stop, and the tree stop", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    const launchCalls = [
      ["run", "-d"], ["network", "create", "n"], ["network", "connect", "bridge", "p"], ["logs", "--follow", "p"],
      ["inspect", "p"], ["exec", "b0x", "cat", "x"],
    ];
    const own = new AbortController();
    await c.launch(async (run) => {
      for (const args of launchCalls) await run(args, { signal: own.signal, cut: true });
      for (const args of launchCalls) await run(args);
    });
    const sent = real.calls.slice(0, launchCalls.length * 2);
    expect(sent.map((call) => call.args)).toEqual([...launchCalls, ...launchCalls]);
    sent.forEach((call, i) => {
      const cut = i < launchCalls.length ? { cut: true } : {};
      expect(call.opts).toEqual({ ...cut, signal: expect.any(AbortSignal), tree: true });
      expect(call.opts!.signal!.aborted).toBe(false);
    });
    await c.end();
    for (const call of sent) expect(call.opts!.signal!.aborted).toBe(true);
  });

  it("and one that fires on the caller's own signal", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    const own = new AbortController();
    await c.launch((run) => run(["run", "-d"], { signal: own.signal }));
    expect(real.calls[0]!.opts!.signal!.aborted).toBe(false);
    own.abort();
    expect(real.calls[0]!.opts!.signal!.aborted).toBe(true);
  });

  it("passes a call exactly as it came once the launch has settled", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    await c.launch((run) => run(["run", "-d"]));
    const own = { signal: new AbortController().signal, cut: true };
    await c.run(["exec", "b0x", "pwd"], own);
    await c.run(["exec", "b0x", "pwd"]);
    expect(real.calls.slice(1).map((call) => [call.args[0], call.opts])).toEqual([["exec", own], ["exec", undefined]]);
    expect(real.calls[1]!.opts).toBe(own);
  });
});

describe("a launch's own removals", () => {
  it("a box started through the routing runner, the stop, then box.stop(): its removals run to the end", async () => {
    const real = standIn((args) => (args[0] === "run" ? ok("b0x\n") : ok(args[0] === "exec" ? "oom_kill 0\n" : "")));
    const c = cleanUp("s1", { real: real.run });
    const folder = tempDir("tachi-cleanup-test-");
    const network = { ...SITES, folder, check: "c.invalid" };
    const box = await c.launch((run) => DockerExecutor.start({ ...BOX, network }, run));
    await c.end();
    expect(real.calls[0]!.opts!.signal!.aborted).toBe(true); // the stop has fired
    await box.stop();
    expect(real.calls.slice(-3).map((call) => [call.args, call.opts, call.ended])).toEqual(
      REMOVALS.map((args) => [args, undefined, "answered"]),
    );
    expect(box.state.removed).toBe(true);
  });

  it("startSitesNet with a call held open: the stop ends it, it fails, its removals not cancelled", async () => {
    const real = standIn((args) => (args[0] === "run" ? "hold" : ok(args[1] === "create" ? "n3t\n" : "")));
    const c = cleanUp("s1", { real: real.run });
    const o: SitesOptions = { ...BOX, sites: [{ name: "github.com", port: 443 }] };
    const going = c.launch((run) => startSitesNet(o, run));
    await real.holding;
    await c.end();
    expect(await going).toEqual({ line: proxyFailed("docker was stopped"), left: [] });
    const run = real.calls.find((call) => call.args[0] === "run")!;
    expect(run.ended).toBe("stopped");
    const removals = real.calls.filter((call) => call.args[0] === "rm" || call.args[1] === "rm");
    expect(removals.map((call) => call.args.slice(0, 2))).toEqual([["rm", "-f"], ["network", "rm"]]);
    for (const call of removals) {
      expect(call.ended).toBe("answered");
      expect(call.opts!.signal!.aborted).toBe(false); // startSitesNet's own limit, never the test's stop
    }
    const folder = run.args[run.args.indexOf("-v") + 1]!.replace(/:\/proxy:ro$/, "");
    expect(existsSync(folder)).toBe(false);
  });
});

describe("the clean-up's order", () => {
  it("the stop, the wait for a held launch call, the box's stop, then the look-ups, rm, then network rm", async () => {
    let looked = 0;
    const real = standIn((args) => {
      if (args[0] === "run") return "held";
      if (args[0] === "ps") return ok(looked++ === 0 ? "c1\n" : "");
      if (args[1] === "ls") return ok(looked++ === 1 ? "n1\n" : "");
      return ok();
    });
    const c = cleanUp("s1", { real: real.run });
    const going = c.launch(
      (run) => run(["run", "-d"]),
      async () => void real.log.push("the box's stop"),
    );
    await real.holding;
    const ending = c.end();
    await new Promise((resolve) => setImmediate(resolve)); // a whole turn, for any look-up made too soon
    expect(real.log).toEqual(["run -d", "stop fired"]);
    real.letGo();
    await going;
    await ending;
    const [ps, nets] = LOOKUPS("s1");
    const after = ["the box's stop", ps, "rm -f c1", nets, "network rm n1", ps, nets];
    expect(real.log).toEqual(["run -d", "stop fired", ...after]);
  });
});

describe("the clean-up's ends", () => {
  const [ps, nets] = LOOKUPS("s1");

  it("a passed start: its stop, then the look-ups, no container and no network found", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    await c.launch(async () => "box", async (box) => void real.log.push(`stop ${box}`));
    await c.end();
    expect(real.log).toEqual(["stop box", ps, nets, ps, nets]);
  });

  it("a failed start: no stop, the look-ups", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    const stops: string[] = [];
    const start = async () => Promise.reject(new Error("no start"));
    await expect(c.launch(start, async () => void stops.push("stop"))).rejects.toThrow("no start");
    await c.end();
    expect([stops, real.log]).toEqual([[], [ps, nets, ps, nets]]);
  });

  it("a hung start: the stop ends it, then the look-ups", async () => {
    const real = standIn((args) => (args[0] === "run" ? "hold" : ok()));
    const c = cleanUp("s1", { real: real.run });
    const going = c.launch((run) => run(["run", "-d"]));
    await real.holding;
    await c.end();
    await expect(going).rejects.toThrow("docker was stopped");
    expect(real.log).toEqual(["run -d", "stop fired", ps, nets, ps, nets]);
  });

  it("the clean-up run twice: the box stopped once, the look-ups made again", async () => {
    const real = standIn();
    const c = cleanUp("s1", { real: real.run });
    await c.launch(async () => "box", async () => void real.log.push("stop"));
    await c.end();
    await c.end();
    expect(real.log).toEqual(["stop", ps, nets, ps, nets, ps, nets, ps, nets]);
  });

  it("a container and a network found only at the second look-up are removed", async () => {
    const seen = { ps: 0, ls: 0 };
    const real = standIn((args) => {
      if (args[0] === "ps") return ok(seen.ps++ === 1 ? "l4te\n" : "");
      if (args[1] === "ls") return ok(seen.ls++ === 1 ? "n3t\n" : "");
      return ok();
    });
    await cleanUp("s1", { real: real.run }).end();
    expect(real.log).toEqual([ps, nets, ps, "rm -f l4te", nets, "network rm n3t"]);
  });

  it("Docker's no such container and not found are not failures; its other failures are", async () => {
    const gone = standIn((args) => {
      if (args[0] === "ps") return ok("c1\n");
      if (args[1] === "ls") return ok("n1\n");
      if (args[0] === "rm") return failed("Error response from daemon: No such container: c1\n");
      return failed("Error response from daemon: network n1 not found\n");
    });
    await expect(cleanUp("s1", { real: gone.run }).end()).resolves.toBeUndefined();
    let refuse = true; // only for the test's own call: the clean-up when the test ends finds it answered
    const refused = standIn((args) =>
      args[0] === "ps" && refuse ? ok("c1\n") : args[0] === "rm" ? failed("denied\n") : ok(),
    );
    await expect(cleanUp("s1", { real: refused.run }).end()).rejects.toThrow("docker rm -f c1 failed: denied");
    refuse = false;
  });

  it("looks up by the test's own session label only, each call with the file's limit when it has one", async () => {
    const real = standIn();
    await cleanUp("test-1234", { real: real.run, limitMs: SETUP_LIMIT_MS }).end();
    expect(real.log.slice(0, 2)).toEqual(LOOKUPS("test-1234"));
    for (const call of real.calls) expect(call.opts).toEqual({ signal: expect.any(AbortSignal) });
    const plain = standIn();
    await cleanUp("test-1234", { real: plain.run }).end();
    for (const call of plain.calls) expect(call.opts).toBeUndefined();
  });

  // Step 37's run: sitesReal's limit is 70,219.2 ms, and Node's timer takes only a whole number of milliseconds.
  it("takes a limit with a fraction of a millisecond, rounded up", async () => {
    const real = standIn();
    const c = cleanUp("test-1234", { real: real.run, limitMs: SETUP_LIMIT_MS + 0.2 });
    await expect(c.end()).resolves.toBeUndefined();
    expect(real.log).toEqual([...LOOKUPS("test-1234"), ...LOOKUPS("test-1234")]);
  });
});

// The clean-up runs when its test ends, however it ends: the first test starts a launch and ends with it still going;
// the second sees what the clean-up did when the first ended.
describe("the clean-up when its test ends", () => {
  const real = standIn((args) => (args[0] === "run" ? "hold" : ok()));

  it("a launch still going when its test ends", async () => {
    const c = cleanUp("s1", { real: real.run });
    void c.launch((run) => run(["run", "-d"])).catch(() => undefined);
    await real.holding;
    expect(real.log).toEqual(["run -d"]);
  });

  it("was stopped, then the look-ups made", () => {
    const [ps, nets] = LOOKUPS("s1");
    expect(real.log).toEqual(["run -d", "stop fired", ps, nets, ps, nets]);
  });
});
