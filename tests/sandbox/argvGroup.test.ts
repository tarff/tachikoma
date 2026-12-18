import { describe, expect, it } from "vitest";
import type { DockerRun, RunOptions } from "../../src/sandbox/docker.js";
import { argvInGroup, killLine } from "../../src/sandbox/executor.js";

// Release 12c plan, step 14: inGroup's twin that runs a program and its arguments as a list, never a command string.
// Every call goes to a stand-in for Docker (release 7 plan, choice 69): it records each call's arguments and options and
// answers as each test says. Nothing is run, in a box or on this computer.
type Answer = Awaited<ReturnType<DockerRun>>;
const ok = (out = ""): Answer => ({ code: 0, out, err: "" });

// The stand-in: the call into the box (`exec -w ...`) answers as `ends` says; the kill (`exec <id> bash -c <kill>`)
// answers `kill`.
function runner(ends: (opts: RunOptions) => Promise<Answer>, kill: Answer = ok()) {
  const calls: { args: string[]; opts?: RunOptions }[] = [];
  const run: DockerRun = async (args, opts) => {
    calls.push({ args, opts });
    if (args[1] === "-w") return ends(opts ?? {});
    return kill;
  };
  return { run, calls };
}
// The wrapper's group file, as the kill names it.
const groupOf = (args: string[]) => /> (\/tmp\/tachikoma-[0-9a-f-]+);/.exec(args[args.indexOf("-c") + 1]!)![1]!;
// Rejects once the signal is aborted, as the real runner does when its signal stops docker.
const untilStopped = (opts: RunOptions) =>
  new Promise<Answer>((_, reject) => opts.signal!.addEventListener("abort", () => reject(new Error("docker was stopped")), { once: true }));

describe("argvInGroup, a program and its arguments as a list in the box (release 12c plan, step 14)", () => {
  it("passes an argument holding quotes, $(...), a newline and a leading -- as one unchanged argument", async () => {
    const task = `-- say "hi" and 'there' $(echo injected) \`echo too\`\nnext line; exit 1`;
    const fake = runner(async () => ok("done\n"));
    const got = await argvInGroup(fake.run, "box1", "claude", ["-p", "--", task], { cwd: "/work" });
    expect(got).toEqual({ code: 0, out: "done\n", err: "" });
    const args = fake.calls[0]!.args;
    const wrapper = args[args.indexOf("-c") + 1]!;
    expect(args).toEqual(["exec", "-w", "/work", "box1", "bash", "-c", wrapper, "_", "env", "--", "claude", "-p", "--", task]);
    expect(args.filter((a) => a === task)).toHaveLength(1);
    expect(args.at(-1)).toBe(task);
    expect(wrapper).not.toContain("echo injected");
    expect(wrapper).toContain('exec "$@"');
  });

  it("hands ordinary output to its receiver piece by piece in order, and error output arriving mid-line to the other", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const fake = runner(async (opts) => {
      opts.stdout!('{"type":"sys');
      opts.stderr!("a warning\n");
      opts.stdout!('tem"}\n');
      opts.stdout!('{"type":"result"}\n');
      return { code: 0, out: '{"type":"system"}\n{"type":"result"}\n', err: "a warning\n" };
    });
    await argvInGroup(fake.run, "box1", "claude", [], { cwd: "/work", stdout: (t) => out.push(t), stderr: (t) => err.push(t) });
    expect(out).toEqual(['{"type":"sys', 'tem"}\n', '{"type":"result"}\n']);
    expect(out.join("").split("\n")).toEqual(['{"type":"system"}', '{"type":"result"}', ""]);
    expect(err).toEqual(["a warning\n"]);
  });

  it("runs the group's kill in the box on a stop and gives cancelled", async () => {
    const stop = new AbortController();
    const fake = runner((opts) => {
      queueMicrotask(() => stop.abort());
      return untilStopped(opts);
    });
    const got = await argvInGroup(fake.run, "box1", "claude", ["-p"], { cwd: "/work", signal: stop.signal });
    expect(got).toEqual({ cancelled: true });
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.args).toEqual(["exec", "box1", "bash", "-c", killLine(groupOf(fake.calls[0]!.args))]);
  });

  it("gives the stop's own answer when its kill cannot reach the box", async () => {
    const stop = new AbortController();
    const fake = runner(
      (opts) => {
        queueMicrotask(() => stop.abort());
        return untilStopped(opts);
      },
      { code: 1, out: "", err: "Error response from daemon: container box1 is not running\n" },
    );
    expect(await argvInGroup(fake.run, "box1", "claude", [], { cwd: "/work", signal: stop.signal })).toEqual({
      unreached: "The stop could not reach the box (Error response from daemon: container box1 is not running)",
    });
  });

  it("names a variable in the arguments with no value, its value going to the runner alone", async () => {
    const value = "made-up-value-for-the-test";
    const fake = runner(async () => ok());
    await argvInGroup(fake.run, "box1", "claude", ["auth", "status", "--json"], { cwd: "/work", env: { ANTHROPIC_API_KEY: value } });
    const { args, opts } = fake.calls[0]!;
    expect(args.slice(0, 6)).toEqual(["exec", "-w", "/work", "-e", "ANTHROPIC_API_KEY", "box1"]);
    expect(args.some((a) => a.includes(value))).toBe(false);
    expect(opts!.env?.ANTHROPIC_API_KEY === value).toBe(true);
  });

  it("puts the names to remove in the call as removals, before the program", async () => {
    const fake = runner(async () => ok());
    await argvInGroup(fake.run, "box1", "claude", ["-p"], { cwd: "/work", remove: ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_VERTEX"] });
    const args = fake.calls[0]!.args;
    expect(args.slice(args.indexOf("_") + 1)).toEqual(["env", "-u", "ANTHROPIC_AUTH_TOKEN", "-u", "CLAUDE_CODE_USE_VERTEX", "--", "claude", "-p"]);
  });

  it("refuses a name both passed and removed before Docker is called", async () => {
    const fake = runner(async () => ok());
    await expect(
      argvInGroup(fake.run, "box1", "claude", [], { cwd: "/work", env: { ANTHROPIC_API_KEY: "made-up" }, remove: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] }),
    ).rejects.toThrow("ANTHROPIC_API_KEY");
    expect(fake.calls).toEqual([]);
  });

  // Answer 38 (1): the answer's out and err are cut, as inGroup's are; the receivers still carry the whole stream.
  it("asks the runner to cut the answer's output while the receivers still get every piece", async () => {
    const pieces = Array.from({ length: 50 }, (_, i) => `{"n":${i}}\n`);
    const out: string[] = [];
    const err: string[] = [];
    const fake = runner(async (opts) => {
      for (const p of pieces) opts.stdout!(p);
      opts.stderr!("e1\n");
      opts.stderr!("e2\n");
      return ok("cut head");
    });
    await argvInGroup(fake.run, "box1", "claude", [], { cwd: "/work", stdout: (t) => out.push(t), stderr: (t) => err.push(t) });
    expect(fake.calls[0]!.opts!.cut).toBe(true);
    expect(out).toEqual(pieces);
    expect(err).toEqual(["e1\n", "e2\n"]);
  });

  // Answer 38 (2): a name that is not a plain name (letters, digits, underscore, not starting with a digit) is the
  // caller's mistake, refused before Docker is called; one holding "=" would carry a value into the arguments.
  it.each([
    ["passed", { env: { "ANTHROPIC_API_KEY=made-up": "x" } }],
    ["passed", { env: { "1NAME": "x" } }],
    ["passed", { env: { "": "x" } }],
    ["removed", { remove: ["NAME=made-up"] }],
    ["removed", { remove: ["A-B"] }],
    ["removed", { remove: ["9X"] }],
    ["removed", { remove: [""] }],
    ["removed", { remove: ["A B"] }],
  ])("refuses a %s name that is not a plain name before Docker is called (%j)", async (_, extra) => {
    const fake = runner(async () => ok());
    const refused = await argvInGroup(fake.run, "box1", "claude", [], { cwd: "/work", ...extra }).catch((e: Error) => e);
    expect(refused).toBeInstanceOf(RangeError);
    expect((refused as Error).message.includes("made-up")).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it("takes plain names with letters, digits and underscores", async () => {
    const fake = runner(async () => ok());
    await argvInGroup(fake.run, "box1", "claude", [], { cwd: "/work", env: { _A1: "x" }, remove: ["lower_case2", "B"] });
    expect(fake.calls).toHaveLength(1);
  });
});
