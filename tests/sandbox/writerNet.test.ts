import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { containerWhy, networkWhy } from "../../src/core/writerText.js";
import type { DockerRun } from "../../src/sandbox/docker.js";
import { atExit, DockerExecutor, removeProxyFolder, type Room, type SitesNet } from "../../src/sandbox/executor.js";
import { checkSites, leftLine, startSitesNet } from "../../src/sandbox/sitesNet.js";
import { startWriterBox, type WriterBoxInfo } from "../../src/sandbox/writerBox.js";
import { tempDir } from "../helpers.js";

// Release 12b plan, step 28 (the design, "No box reaches another"): with the network on, each writer's box gets a
// network of its own; with the allowed sites, an internal network of its own, the launch's one proxy joined to it, and
// the launch's check run there with a lookup name of its own. A stand-in Docker keeps the networks, which container is
// joined to each at which address, and the proxy's output: a box's check writes its lookup's line there only when that
// box's lookups reach the proxy (not "deaf"), and its tunnel is answered only at the proxy's address on a network the box
// is on and only for the launch's check name on 443, as src/sandbox/proxy.ts answers it. This checks the wiring only;
// the real check is step 35's checklist item.

type Answer = Awaited<ReturnType<DockerRun>>;
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });
const no = (err: string): Answer => ({ code: 1, out: "", err: `${err}\n` });
const hang = (o: Parameters<DockerRun>[1]) =>
  new Promise<Answer>((_, reject) => {
    const stopped = () => reject(new Error("docker was stopped"));
    if (o?.signal?.aborted) stopped();
    o?.signal?.addEventListener("abort", stopped);
  });
const FIRST = '{"port":40103,"udp":53,"tcp":53}';
// A passing box's answers (tests/sandbox/sitesNet.test.ts), every network described as 172.23.0.0/16.
const TRIE = [
  "  +-- 0.0.0.0/0 2 0 2",
  "     +-- 127.0.0.0/8 2 0 2",
  "        |-- 127.0.0.1",
  "           /32 host LOCAL",
  "     +-- 172.23.0.0/16 2 0 2",
  "        |-- 172.23.0.0",
  "           /16 link UNICAST",
];
const V6 =
  "00000000000000000000000000000001 80 00000000000000000000000000000000 00 00000000000000000000000000000000 " +
  "00000000 00000004 00000000 80200001       lo\n";

function world(o: { deaf?: string[]; fail?: (args: string[]) => Answer | undefined } = {}) {
  const calls: string[][] = [];
  const nets = new Map<string, Map<string, string>>(); // network, then container and its address there
  const log = [FIRST];
  let proxy = "";
  let check = "";
  const join = (net: string, box: string) => {
    const m = nets.get(net);
    if (m) m.set(box, `172.23.${[...nets.keys()].indexOf(net)}.${m.size + 2}`);
  };
  const run: DockerRun = async (args, opts) => {
    calls.push(args);
    const own = o.fail?.(args);
    if (own !== undefined) return own;
    const [verb, sub] = args;
    if (verb === "network" && sub === "create") return (nets.set(args.at(-1)!, new Map()), ok("n3t\n"));
    if (verb === "network" && sub === "connect") return (join(args[2]!, args[3]!), ok());
    if (verb === "network" && sub === "disconnect") return (nets.get(args[2]!)?.delete(args[3]!), ok());
    if (verb === "network" && sub === "rm") {
      if (nets.get(args[2]!)?.size) return no(`Error response from daemon: network ${args[2]} has active endpoints`);
      return (nets.delete(args[2]!), ok(`${args[2]}\n`));
    }
    if (verb === "network" && sub === "inspect") return ok('[{"Subnet":"172.23.0.0/16"}]\n');
    if (verb === "run") {
      const writer = args.find((a) => a.startsWith("tachikoma.subagent="))?.split("=")[1];
      const named = args.includes("--name") ? args[args.indexOf("--name") + 1]! : undefined;
      if (named) proxy = named;
      const id = named ?? (writer ? `box-${writer}` : "b0x");
      join(args[args.indexOf("--network") + 1]!, id);
      return ok(`${id}\n`);
    }
    if (verb === "logs" && sub === "--follow") return (opts?.line?.(FIRST), hang(opts));
    if (verb === "logs") return ok(`${log.join("\n")}\n`);
    if (verb === "inspect") {
      const box = args.at(-1)!;
      const at = /index \.NetworkSettings\.Networks "([^"]+)"/.exec(args[2]!);
      if (at) return ok(`${nets.get(at[1]!)?.get(box) ?? "invalid IP"}\n`);
      if (args[2] === "{{json .NetworkSettings.Networks}}") {
        const on = [...nets].filter(([, m]) => m.has(box)).map(([n, m]) => [n, { IPAddress: m.get(box) }]);
        return ok(`${JSON.stringify(Object.fromEntries(on))}\n`);
      }
      return ok("false\n"); // not running
    }
    if (verb === "exec" && args[1] === "-i" && args[3] === "node") {
      const [box, address, , name, asked] = [args[2]!, args[5]!, args[6], args[7]!, args[8]!];
      const reached = [...nets.values()].some((m) => m.has(box) && m.get(proxy) === address);
      if (reached && !o.deaf?.includes(box)) log.push(JSON.stringify({ lookup: asked }));
      const tunnel = reached && name === check ? "HTTP/1.1 200 Connection established" : "";
      return ok(JSON.stringify({
        fib_trie: ["Main:", ...TRIE, "Local:", ...TRIE, ""].join("\n"),
        ipv6_route: V6,
        rules: { missing: true },
        direct: { error: "ENETUNREACH" },
        unlisted: { status: reached ? "HTTP/1.1 403 refused" : "" },
        tunnel: { status: tunnel, after: 0 },
        lookup: { error: "EAI_AGAIN" },
      }));
    }
    if (verb === "exec" && args.includes("/sys/fs/cgroup/memory.events")) return ok("oom_kill 0\n");
    if (verb === "rm") {
      for (const id of args.slice(2)) for (const m of nets.values()) m.delete(id);
      return ok();
    }
    return ok(); // git's commands in the box
  };
  return {
    run, calls, nets, log,
    setCheck: (c: string) => void (check = c),
    since: (n: number) => calls.slice(n),
    created: () => calls.filter((c) => c[0] === "network" && c[1] === "create").map((c) => c.at(-1)!),
  };
}

const IMAGE = "tachikoma-sandbox:0123456789ab";
const LIMITS = { memory: 4 * 2 ** 30, cpus: 4, pids: 1024 };
const ROOM: Room = { cpus: 24, memory: 31 * 2 ** 30, unlimited: [], rootless: false };
const LABELS = { "tachikoma.test": "1" };
const info = (network: WriterBoxInfo["network"]): WriterBoxInfo =>
  ({ image: IMAGE, limits: LIMITS, room: ROOM, user: "1000:1000", env: {}, network, labels: LABELS });
const copy = () => ({ work: path.join(tempDir("tachi-writernet-"), "work") });
const tachi = (args: string[]) => args.filter((a, i) => args[i - 1] === "--label").map((l) => l.split("=")[0]);

// The launch's sites network, proxy and lead's box, set up as a launch sets them up (clilib.ts), and the lead's check.
async function launch(w: ReturnType<typeof world>): Promise<SitesNet> {
  const made = await startSitesNet({ image: IMAGE, session: "s1", user: "1000:1000", limits: LIMITS, sites: [], labels: LABELS }, w.run);
  if ("line" in made) throw new Error(made.line);
  const net = made.net;
  onTestFinished(() => {
    if (removeProxyFolder(net.folder)) atExit.folders.delete(net.folder);
    atExit.proxies.delete(net.proxy);
    atExit.networks.delete(net.network);
  });
  w.setCheck(net.check);
  const lead = await DockerExecutor.start(
    { image: IMAGE, folder: tempDir("tachi-writernet-lead-"), network: net, limits: LIMITS, mounts: [], session: "s1", user: "1000:1000", labels: LABELS },
    w.run,
  );
  onTestFinished(() => void atExit.boxes.delete(lead.id));
  expect(await checkSites(net, lead.id, w.run)).toBeUndefined();
  return net;
}

async function started(w: ReturnType<typeof world>, network: WriterBoxInfo["network"], id: string) {
  const got = await startWriterBox(info(network), copy(), id, "s1", w.run);
  if ("refused" in got) throw new Error(got.refused);
  onTestFinished(() => void atExit.boxes.delete(`box-${id}`));
  return got;
}

describe("a writer's network with the network on", () => {
  it("makes a network of its own, labelled for the sweep, starts the box on it, not bridge, and removes it at the end", async () => {
    const w = world();
    const box = await started(w, "on", "t1");
    const [own] = w.created();
    expect(own).toMatch(/^tachikoma-writer-[0-9a-f]{12}$/);
    const create = w.calls[0]!;
    expect(create.slice(0, 3)).toEqual(["network", "create", "--ipv6=false"]);
    expect(create).not.toContain("--internal");
    expect(tachi(create)).toEqual(["tachikoma.session", "tachikoma.host", "tachikoma.pid", "tachikoma.test"]);
    const run = w.calls.find((c) => c[0] === "run")!;
    expect(run.slice(run.indexOf("--network"), run.indexOf("--network") + 2)).toEqual(["--network", own]);
    expect(w.calls.flat()).not.toContain("bridge");
    expect(atExit.networks.has(own!)).toBe(true);
    const before = w.calls.length;
    await expect(box.stop()).resolves.toBe(true);
    expect(w.since(before)).toEqual([["rm", "-f", "box-t1"], ["network", "rm", own]]);
    expect(atExit.networks.has(own!)).toBe(false);
    expect(w.nets.has(own!)).toBe(false);
  });

  it("gives two writers two networks", async () => {
    const w = world();
    const a = await started(w, "on", "t1");
    const b = await started(w, "on", "t2");
    const [one, two] = w.created();
    expect(one).not.toBe(two);
    expect([...w.nets.get(one!)!.keys()]).toEqual(["box-t1"]);
    expect([...w.nets.get(two!)!.keys()]).toEqual(["box-t2"]);
    await a.stop();
    await b.stop();
  });

  it("makes no network with the network off", async () => {
    const w = world();
    const box = await started(w, "off", "t1");
    expect(w.created()).toEqual([]);
    const run = w.calls.find((c) => c[0] === "run")!;
    expect(run[run.indexOf("--network") + 1]).toBe("none");
    await box.stop();
    expect(w.calls.filter((c) => c[0] === "network")).toEqual([]);
  });
});

describe("a writer's network with the allowed sites", () => {
  it("leaves the lead's sites set-up and check as they were", async () => {
    const w = world();
    const net = await launch(w);
    expect(w.calls.map((c) => c.slice(0, 2))).toEqual([
      ["network", "create"], ["run", "-d"], ["network", "connect"], ["logs", "--follow"], ["inspect", "--format"],
      ["run", "-d"], ["exec", "b0x"],
      ["network", "inspect"], ["inspect", "--format"], ["exec", "-i"], ["logs", net.proxy],
    ]);
    expect(w.calls[0]!.slice(0, 7)).toEqual([
      "network", "create", "--internal", "--ipv6=false", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "--label",
    ]);
    expect(w.calls[2]).toEqual(["network", "connect", "bridge", net.proxy]);
    expect(w.calls[9]!.slice(5)).toEqual([net.address, String(net.port), net.check, net.check]);
  });

  it("gives each writer an internal network, joins the one proxy to each, gives each box the proxy's address there, and checks it there", async () => {
    const w = world();
    const net = await launch(w);
    const before = w.calls.length;
    const a = await started(w, net, "t1");
    const b = await started(w, net, "t2");
    const calls = w.since(before);
    const [one, two] = w.created().slice(1);
    for (const own of [one!, two!]) {
      const create = calls.find((c) => c.at(-1) === own)!;
      expect(create.slice(0, 6)).toEqual([
        "network", "create", "--internal", "--ipv6=false", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated",
      ]);
      expect(tachi(create)).toEqual(["tachikoma.session", "tachikoma.host", "tachikoma.pid", "tachikoma.test"]);
      expect(calls).toContainEqual(["network", "connect", own, net.proxy]);
    }
    expect(calls.filter((c) => c[0] === "run" && c.includes("--name"))).toEqual([]); // no second proxy
    for (const [id, own] of [["t1", one!], ["t2", two!]] as const) {
      const address = w.nets.get(own)!.get(net.proxy)!;
      expect(address).not.toBe(net.address);
      const run = calls.find((c) => c[0] === "run" && c.includes(`tachikoma.subagent=${id}`))!;
      const at = run.indexOf("--network");
      expect(run.slice(at, at + 4)).toEqual(["--network", own, "--dns", address]);
      expect(run).toContain(`HTTPS_PROXY=http://${address}:${net.port}`);
      const exec = calls.find((c) => c[0] === "exec" && c[2] === `box-${id}` && c[3] === "node")!;
      expect(exec.slice(5, 8)).toEqual([address, String(net.port), net.check]);
      expect(exec[8]).toMatch(new RegExp(`^[0-9a-f]{16}\\.${net.check.replace(".", "\\.")}$`));
      expect(calls).toContainEqual(["network", "inspect", "--format", "{{json .IPAM.Config}}", own]);
      expect([...w.nets].filter(([, m]) => m.has(`box-${id}`)).map(([n]) => n)).toEqual([own]);
    }
    const lookups = calls.filter((c) => c[0] === "exec" && c[3] === "node").map((c) => c[8]);
    expect(new Set([...lookups, net.check]).size).toBe(3); // each check's name its own
    await a.stop();
    await b.stop();
  });

  it("fails a writer whose lookups never reach the proxy, though the lead's check passed and its line is in the log", async () => {
    const w = world({ deaf: ["box-t1"] });
    const net = await launch(w);
    expect(w.log).toContain(JSON.stringify({ lookup: net.check }));
    const before = w.calls.length;
    const got = await startWriterBox(info(net), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: networkWhy("the box's lookup did not reach the proxy"), gone: true });
    const own = w.created()[1]!;
    expect(w.since(before).slice(-3)).toEqual([["rm", "-f", "box-t1"], ["network", "disconnect", own, net.proxy], ["network", "rm", own]]);
    expect(w.calls.filter((c) => c[0] === "rm" && c.includes(net.proxy))).toEqual([]);
    expect(atExit.networks.has(own)).toBe(false);
    expect(atExit.boxes.has("box-t1")).toBe(false);
  });

  it("checks two writers at the same time: the one whose lookup arrives passes, the one whose does not fails", async () => {
    const w = world({ deaf: ["box-t2"] });
    const net = await launch(w);
    const [a, b] = await Promise.all([
      startWriterBox(info(net), copy(), "t1", "s1", w.run),
      startWriterBox(info(net), copy(), "t2", "s1", w.run),
    ]);
    onTestFinished(() => void atExit.boxes.delete("box-t1"));
    const asked = (id: string) => w.calls.find((c) => c[0] === "exec" && c[2] === id && c[3] === "node")![8]!;
    // The proxy's output holds the lead's line and t1's, never t2's: neither is taken for t2's.
    expect(w.log).toEqual(expect.arrayContaining([JSON.stringify({ lookup: net.check }), JSON.stringify({ lookup: asked("box-t1") })]));
    expect(w.log).not.toContain(JSON.stringify({ lookup: asked("box-t2") }));
    expect("refused" in a).toBe(false);
    expect(b).toEqual({ refused: networkWhy("the box's lookup did not reach the proxy"), gone: true });
    if (!("refused" in a)) await a.stop();
  });

  it("ending one writer leaves the proxy running and joined to the lead's network and to a sibling's", async () => {
    const w = world();
    const net = await launch(w);
    const a = await started(w, net, "t1");
    const b = await started(w, net, "t2");
    const [one, two] = w.created().slice(1);
    expect(atExit.networks.has(one!) && atExit.networks.has(two!)).toBe(true);
    const before = w.calls.length;
    await expect(a.stop()).resolves.toBe(true);
    expect(w.since(before)).toEqual([["rm", "-f", "box-t1"], ["network", "disconnect", one, net.proxy], ["network", "rm", one]]);
    expect(atExit.networks.has(one!)).toBe(false);
    expect(atExit.networks.has(two!)).toBe(true);
    expect(w.nets.get(net.network)!.has(net.proxy)).toBe(true);
    expect(w.nets.get(two!)!.has(net.proxy)).toBe(true);
    await b.stop();
    expect(w.nets.get(net.network)!.has(net.proxy)).toBe(true);
    expect(atExit.networks.has(two!)).toBe(false);
  });

  it("keeps a network it could not remove at the end held for the exit's removal, saying nothing", async () => {
    const w = world({ fail: (a) => (a[0] === "network" && a[1] === "rm" && a[2]!.startsWith("tachikoma-writer-") ? no("made-up refusal") : undefined) });
    const net = await launch(w);
    const box = await started(w, net, "t1");
    const own = w.created()[1]!;
    onTestFinished(() => void atExit.networks.delete(own));
    await expect(box.stop()).resolves.toBe(true);
    expect(atExit.networks.has(own)).toBe(true);
  });
});

// Each failure point removes what this writer made, never the proxy, and names what could not be removed with W15's
// sentence after W72's reason (answers.md, answer 94).
describe("a writer's network that cannot be set up", () => {
  const writerNet = (a: string[]) => a.some((x) => x.startsWith("tachikoma-writer-"));
  const failing = (at: (a: string[]) => boolean, err = "made-up refusal.") => (a: string[]) => (at(a) ? no(err) : undefined);

  it("a network Docker will not make: W72's network form, nothing else made or held", async () => {
    const w = world({ fail: failing((a) => a[1] === "create") });
    const got = await startWriterBox(info("on"), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: networkWhy("made-up refusal"), gone: true });
    expect(w.calls).toHaveLength(1);
    expect(atExit.networks.has(w.created()[0]!)).toBe(false);
  });

  it("a box that will not start on its network: W72's container form, and the network removed", async () => {
    const w = world({ fail: failing((a) => a[0] === "run", "docker: made-up refusal.") });
    const got = await startWriterBox(info("on"), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: containerWhy("docker: made-up refusal"), gone: true });
    const own = w.created()[0]!;
    expect(w.calls.at(-1)).toEqual(["network", "rm", own]);
    expect(atExit.networks.has(own)).toBe(false);
  });

  it("a proxy that cannot be joined to the writer's network: the network removed, never the proxy", async () => {
    const w = world({ fail: failing((a) => a[1] === "connect" && writerNet(a)) });
    const net = await launch(w);
    const before = w.calls.length;
    const got = await startWriterBox(info(net), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: networkWhy("made-up refusal"), gone: true });
    const own = w.created()[1]!;
    expect(w.since(before)).toEqual([expect.arrayContaining(["create", own]), ["network", "connect", own, net.proxy], ["network", "rm", own]]);
  });

  it("a proxy with no address there: taken off the network, and the network removed", async () => {
    const w = world({ fail: (a) => (a[0] === "inspect" && a[2]!.includes("tachikoma-writer-") ? ok("invalid IP\n") : undefined) });
    const net = await launch(w);
    const got = await startWriterBox(info(net), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: networkWhy("invalid IP"), gone: true });
    const own = w.created()[1]!;
    expect(w.calls.slice(-2)).toEqual([["network", "disconnect", own, net.proxy], ["network", "rm", own]]);
    expect(w.calls.filter((c) => c[0] === "run" && c.includes("tachikoma.subagent=t1"))).toEqual([]);
  });

  it("a check that cannot run: the box, the proxy's join and the network removed", async () => {
    const w = world({ fail: failing((a) => a[0] === "exec" && a[2] === "box-t1" && a[3] === "node", "OCI runtime exec failed.") });
    const net = await launch(w);
    const got = await startWriterBox(info(net), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: networkWhy("the check could not run (OCI runtime exec failed)"), gone: true });
    const own = w.created()[1]!;
    expect(w.calls.slice(-3)).toEqual([["rm", "-f", "box-t1"], ["network", "disconnect", own, net.proxy], ["network", "rm", own]]);
  });

  it("a git set-up that fails after the check: W72's container form, and all of it removed", async () => {
    const w = world({ fail: failing((a) => a[0] === "exec" && a.includes("init"), "fatal: made-up git failure") });
    const net = await launch(w);
    const got = await startWriterBox(info(net), copy(), "t1", "s1", w.run);
    expect(got).toEqual({ refused: containerWhy("fatal: made-up git failure"), gone: true });
    const own = w.created()[1]!;
    expect(w.calls.slice(-3)).toEqual([["rm", "-f", "box-t1"], ["network", "disconnect", own, net.proxy], ["network", "rm", own]]);
  });

  it("names the box and the network it could not remove, which stay held for the exit's removal", async () => {
    const w = world({
      deaf: ["box-t1"],
      fail: (a) => {
        if (a[0] === "rm" && a[2] === "box-t1") return no("made-up refusal");
        if (a[0] === "inspect" && a[2] === "{{.State.Running}}") return ok("true\n");
        if (a[1] === "rm" && writerNet(a)) return no("made-up refusal");
        return undefined;
      },
    });
    const net = await launch(w);
    const got = await startWriterBox(info(net), copy(), "t1", "s1", w.run);
    const own = w.created()[1]!;
    onTestFinished(() => void atExit.networks.delete(own));
    onTestFinished(() => void atExit.boxes.delete("box-t1"));
    const why = `${networkWhy("the box's lookup did not reach the proxy")}. ${leftLine(["box-t1", own]).replace(/\.$/, "")}`;
    expect(got).toEqual({ refused: why, gone: false });
    expect(atExit.networks.has(own)).toBe(true);
    expect(atExit.boxes.has("box-t1")).toBe(true);
  });

  it("names a network it could not remove after a box that would not start", async () => {
    const w = world({ fail: failing((a) => a[0] === "run" || (a[1] === "rm" && writerNet(a)), "docker: made-up refusal.") });
    const got = await startWriterBox(info("on"), copy(), "t1", "s1", w.run);
    const own = w.created()[0]!;
    onTestFinished(() => void atExit.networks.delete(own));
    expect(got).toEqual({ refused: `${containerWhy("docker: made-up refusal")}. ${leftLine([own]).replace(/\.$/, "")}`, gone: true });
    expect(atExit.networks.has(own)).toBe(true);
  });
});
