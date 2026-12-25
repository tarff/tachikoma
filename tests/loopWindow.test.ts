// What the real launch hands a timer loop's round in the window (release 13a plan-piece-15a, section 6, "Added to piece 15"):
// the real command, through tests/loopHarness.ts, with a stand-in model, terminal and Docker. In the first test only the
// window's drawing is replaced, by a script given what the launch hands the window, the task manager and the skills as cli.tsx
// made them among it. In the second nothing is: the loops are typed in the real window.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { SETTINGS, settingsDir } from "../src/core/datadir.js";
import { nothingChanged } from "../src/core/writerText.js";
import { onPath } from "../src/exec/env.js";
import { harness, LEAD, type Reply, type Request } from "./loopHarness.js";

// In the place of the window's drawing (tui/draw.js): once the launch has handed everything over, a turn of the lead's, then
// one round for each of these skills, started as the window's loop starts one (tui/app/loop.ts), then the end. How each round
// ended goes to the file `out`.
const DRAWING = (out: string, skills: string[]) => `
import { writeFileSync } from "node:fs";
export const drawReview = () => {}, drawSessions = () => {};
export function drawWindow(_theme, { session, tasks, skills }) {
  setImmediate(async () => {
    const got = [];
    try {
      await session.send("hello", new AbortController().signal);
      for (const name of ${JSON.stringify(skills)}) {
        const round = { skill: { skill: skills.find(name), args: "" } };
        got.push(await tasks.start("/" + name, { description: "loop round 1", background: true, writes: true, round }).done);
      }
    } catch (err) {
      got.push(String(err?.stack ?? err));
    }
    writeFileSync(${JSON.stringify(out)}, JSON.stringify(got));
    process.exit(0);
  });
  return { unmount() {}, waitUntilExit: () => new Promise(() => {}) };
}`;
const imported = (text: string) => `data:text/javascript,${encodeURIComponent(text)}`;

const standin = (name: string) => pathToFileURL(path.resolve("tests/standin", name)).href;
// What the window takes for a terminal (tests/standin/terminal.mjs), as tests/cli.test.ts's screenLater gives it.
const TERMINAL = { CI: "0", CONTINUOUS_INTEGRATION: "0", TACHI_CLASSIC: "1", WT_SESSION: "" };
type Harness = Awaited<ReturnType<typeof harness>>;
const READ: Reply = { tools: [{ name: "skill_file", args: { file: "reference.md" } }] };
const inSkill = (h: Harness, name: string, file: string) => path.join(h.proj, ".tachikoma", "skills", name, file);
const reference = (h: Harness, name: string) => inSkill(h, name, "reference.md");
const skillText = (name: string, body: string, front = "") => `---\nname: ${name}\ndescription: Deploys\n${front}---\n${body}\n`;
// The project's two skills, the second handing its work to a subagent; and search off, so no launch looks for its programs.
function twoSkills(h: Harness, body: (name: string) => string) {
  for (const [name, front] of [["plain", ""], ["forked", "context: fork\n"]] as const) {
    mkdirSync(path.dirname(reference(h, name)), { recursive: true });
    writeFileSync(inSkill(h, name, "SKILL.md"), skillText(name, body(name), front));
    writeFileSync(reference(h, name), `${name}, first`);
  }
  mkdirSync(settingsDir(h.home));
  writeFileSync(path.join(settingsDir(h.home), SETTINGS), JSON.stringify({ search: false }));
}
// How often a request offers skill_file, and what its calls were given.
const offered = (q: Request) => q.tools!.filter((t) => t.function.name === "skill_file").length;
const read = (q: Request) => q.messages.filter((m) => m.role === "tool").map((m) => m.content);

describe("a window's timer round, as the launch wires it", { timeout: 60_000 }, () => {
  it.each(["off", "live", "copy"] as const)("with the sandbox %s, reads its project skill's reference.md on the host, an edit of it seen by the next read, as does a fork skill's subagent; the lead is not offered skill_file", async (sandbox) => {
    // The files of every copy a round or its subagent works in, at a request: notes.txt is the project's own.
    const copies: string[][] = [];
    const answers: (() => Reply)[] = [
      () => ({ text: "hi" }), // the lead
      () => READ, // the first round, two reads by one tool, the file edited between them
      () => (writeFileSync(reference(h, "plain"), "plain, edited"), READ),
      () => ({ text: "read twice" }),
      () => READ, // the second round's skill hands its work to a subagent, which reads
      () => ({ text: "the subagent read" }),
      () => ({ text: "the round answered" }), // and the round, given its answer
    ];
    const h = await harness((n) => {
      const writers = path.join(h.data, "writers");
      const all = existsSync(writers) ? readdirSync(writers, { recursive: true }).map(String) : [];
      copies.push(all.filter((f) => /[\\/]work[\\/]/.test(f)).map((f) => f.split(/[\\/]/).slice(1).join("/")).sort());
      return answers[n - 1]!();
    });
    twoSkills(h, (name) => `See reference.md of ${name}.`);
    const [drawing, mounts, out] = ["draw.mjs", "mounts.mjs", "ends.json"].map((name) => path.join(h.top, name)) as [string, string, string];
    writeFileSync(drawing, DRAWING(out, ["plain", "forked"]));
    // Live link is refused where folders ignore letter case, as on Windows and macOS: here the launch is told they do not.
    const build = h.env.TACHI_TEST_BUILD!;
    writeFileSync(mounts, `export * from ${JSON.stringify(`${build}sandbox/mounts.js`)}; export const ignoresCase = () => false;`);
    const inPlace = imported(`import { registerHooks } from "node:module";
      registerHooks({ resolve(specifier, context, next) {
        const got = next(specifier, context);
        const other = got.url === ${JSON.stringify(`${build}tui/draw.js`)} ? ${JSON.stringify(pathToFileURL(drawing).href)}
          : got.url === ${JSON.stringify(`${build}sandbox/mounts.js`)} && context.parentURL === ${JSON.stringify(`${build}clilib.js`)} ? ${JSON.stringify(pathToFileURL(mounts).href)} : undefined;
        return other ? { url: other, format: "module", shortCircuit: true } : got;
      } });`);
    const run = h.tachi([...LEAD, "--sandbox", sandbox], {
      imports: [inPlace, standin("terminal.mjs")],
      env: {
        ...TERMINAL, TACHI_TEST_STANDIN_DOCKER: "host-box",
        ...(sandbox === "live" && { PATH: path.dirname(onPath("git")!) }), // live link reads git's own settings first
      },
    });
    const said = { off: [], live: ["Starting the sandbox..."], copy: [`Copying ${h.proj} for the sandbox...`, "Starting the sandbox..."] };
    expect([await run.closed, run.stderr().split("\n").filter(Boolean)]).toEqual([0, said[sandbox]]);

    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([
      { state: "done", text: `read twice\n\n${nothingChanged("t1")}` }, { state: "done", text: `the round answered\n\n${nothingChanged("t2")}` },
    ]);
    expect(h.sent.map(offered)).toEqual([0, 1, 1, 1, 1, 1, 1]);
    expect(h.sent.map(read)).toEqual([[], [], ["plain, first"], ["plain, first", "plain, edited"], [], ["forked, first"], []]);
    // The second round reads its subagent's answer.
    expect(JSON.stringify(h.sent[6]!.messages)).toContain("the subagent read");
    // Nothing of a skill is in any copy; the subagent (t3) has one of its own.
    const [round, both] = [["t1/work/notes.txt"], ["t2/work/notes.txt", "t3/work/notes.txt"]];
    expect(copies).toEqual([[], round, round, round, both, both, ["t2/work/notes.txt"]]);
    // With the sandbox on, each had a container over its own copy, taken from the folder the lead's runs over.
    const boxes = h.calls().filter(([verb]) => verb === "run").map((args) => {
      const folder = args[args.indexOf("-v") + 1]!.slice(0, -":/work".length);
      const inData = path.relative(h.data, folder).split(path.sep); // copies or writers, the session, and what is its own
      return [args.find((a) => a.startsWith("tachikoma.subagent=")) ?? "the lead's", folder === h.proj ? "the project" : [inData[0], ...inData.slice(2)].join("/")];
    });
    const its = ["t1", "t2", "t3"].map((id) => [`tachikoma.subagent=${id}`, `writers/${id}/work`]);
    expect(boxes).toEqual({ off: [], live: [["the lead's", "the project"], ...its], copy: [["the lead's", "copies/work"], ...its] }[sandbox]);
  });

  // The whole way a user goes, with nothing replaced but the terminal and the model. Both files of the skill are changed
  // between the rounds: skill_file reads the disk at each call, so only SKILL.md's text shows that the loop reads the skill
  // again. The harness ends the window however the test goes. It takes about 16 s here, so up to 55 s on GitHub's machines,
  // 3.4 times slower; and a step that never comes is told after its own 30 s (WAIT), inside the limit.
  it("typed in the window as /loop --every's prompt, a skill is read afresh for each round, with its words and its files, a fork skill's subagent's too; a message typed beside it is not offered skill_file", { timeout: 90_000 }, async () => {
    let edited!: () => void;
    const held = new Promise<void>((resolve) => (edited = resolve));
    const [lead, rounds]: [Request[], Request[]] = [[], []];
    const answers: (() => Reply | Promise<Reply>)[] = [
      () => READ,
      () => held.then(() => ({ text: "looked once" })), // the first round goes on once the message is answered and the skill edited
      () => READ,
      () => ({ text: "looked twice" }),
      () => READ, // the fork skill's subagent, then its round
      () => ({ text: "the subagent read" }),
      () => ({ text: "the round answered" }),
    ];
    const h = await harness((_n, q) => {
      if (JSON.stringify(q.messages).includes("hello there")) return lead.push(q), { text: "the lead answers" };
      return answers[rounds.push(q) - 1]!();
    });
    twoSkills(h, (name) => `Old text of ${name}, for $ARGUMENTS.`);
    const cli = fileURLToPath(`${h.env.TACHI_TEST_BUILD}cli.js`);
    const child = spawn(process.execPath, [...["terminal.mjs", "register.mjs", "hold.mjs"].flatMap((name) => ["--import", standin(name)]), cli, ...LEAD, "--sandbox", "off"], {
      cwd: h.proj, env: { ...h.env, ...TERMINAL }, stdio: "pipe", windowsHide: true,
    });
    child.stdin.on("error", () => {}); // it ended early, which a wait below tells
    let [stdout, stderr] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const closed = new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    const shows = (text: string) => h.until(() => expect(stripVTControlCharacters(stdout), stderr).toContain(text));
    const typed = async (words: string) => {
      child.stdin.write(words);
      await sleep(200); // Enter as a key of its own, as tests/cli.test.ts's exit types it
      child.stdin.write("\r");
    };
    await shows("openai:lead");
    await typed("/loop --every 1s --max-rounds 2 /plain the given words");
    await h.until(() => expect(rounds).toHaveLength(2));
    await typed("hello there");
    await shows("the lead answers");
    writeFileSync(inSkill(h, "plain", "SKILL.md"), skillText("plain", "New text of plain, for $ARGUMENTS."));
    writeFileSync(reference(h, "plain"), "plain, edited");
    edited();
    await shows("Loop round 1 of 2 (t1): finished.");
    await shows("Loop round 2 of 2 (t2): finished.");
    await shows("The loop finished: 2 of 2 rounds.");
    await typed("/loop --every 1s --max-rounds 1 /forked other words");
    await shows("Loop round 1 of 1 (t3): finished.");
    await shows("The loop finished: 1 of 1 rounds.");
    await typed("/exit");
    await h.until(() => expect(child.exitCode, "the window did not end after /exit").not.toBeNull());
    expect([await closed, stripVTControlCharacters(stderr)]).toEqual([0, ""]);

    expect([lead.map(offered), rounds.map(offered)]).toEqual([[0], [1, 1, 1, 1, 1, 1, 1]]);
    expect(rounds.map(read)).toEqual([[], ["plain, first"], [], ["plain, edited"], [], ["forked, first"], []]);
    // What each round was sent first, and the fork skill's subagent (t4).
    const task = (q: Request) => q.messages.find((m) => m.role === "user")!.content;
    const plain = (text: string) => `/plain the given words\n${text} text of plain, for the given words.\n`;
    const forked = "Old text of forked, for other words.\n";
    expect(rounds.map(task)).toEqual([
      plain("Old"), plain("Old"), plain("New"), plain("New"), forked, forked, `/forked other words\nthe subagent read\n\n${nothingChanged("t4")}`,
    ]);
    expect(readdirSync(h.proj).sort()).toEqual([".tachikoma", "notes.txt"]);
  });
});
