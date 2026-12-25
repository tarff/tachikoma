// What the real launch hands a timer loop's round in the window (release 13a plan-piece-15a, section 6, "Added to piece 15"):
// the real command, through tests/loopHarness.ts, with a stand-in model, terminal and Docker. Only the window's drawing is
// replaced, by a script given what the launch hands the window, the task manager and the skills as cli.tsx made them among it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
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

describe("a window's timer round, as the launch wires it", { timeout: 60_000 }, () => {
  it.each(["off", "live", "copy"] as const)("with the sandbox %s, reads its project skill's reference.md on the host, an edit of it seen by the next read, as does a fork skill's subagent; the lead is not offered skill_file", async (sandbox) => {
    const READ: Reply = { tools: [{ name: "skill_file", args: { file: "reference.md" } }] };
    const reference = (name: string) => path.join(h.proj, ".tachikoma", "skills", name, "reference.md");
    // The files of every copy a round or its subagent works in, at a request: notes.txt is the project's own.
    const copies: string[][] = [];
    const answers: (() => Reply)[] = [
      () => ({ text: "hi" }), // the lead
      () => READ, // the first round, two reads by one tool, the file edited between them
      () => (writeFileSync(reference("plain"), "plain, edited"), READ),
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
    for (const [name, front] of [["plain", ""], ["forked", "context: fork\n"]] as const) {
      mkdirSync(path.dirname(reference(name)), { recursive: true });
      writeFileSync(path.join(path.dirname(reference(name)), "SKILL.md"), `---\nname: ${name}\ndescription: Deploys\n${front}---\nSee reference.md of ${name}.\n`);
      writeFileSync(reference(name), `${name}, first`);
    }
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
    const terminal = pathToFileURL(path.resolve("tests/standin/terminal.mjs")).href;
    const run = h.tachi([...LEAD, "--sandbox", sandbox], {
      imports: [inPlace, terminal],
      env: {
        CI: "0", CONTINUOUS_INTEGRATION: "0", TACHI_CLASSIC: "1", WT_SESSION: "", TACHI_TEST_STANDIN_DOCKER: "host-box",
        ...(sandbox === "live" && { PATH: path.dirname(onPath("git")!) }), // live link reads git's own settings first
      },
    });
    const said = { off: [], live: ["Starting the sandbox..."], copy: [`Copying ${h.proj} for the sandbox...`, "Starting the sandbox..."] };
    expect([await run.closed, run.stderr().split("\n").filter(Boolean)]).toEqual([0, said[sandbox]]);

    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([
      { state: "done", text: `read twice\n\n${nothingChanged("t1")}` }, { state: "done", text: `the round answered\n\n${nothingChanged("t2")}` },
    ]);
    const offered = (q: Request) => q.tools!.filter((t) => t.function.name === "skill_file").length;
    expect(h.sent.map(offered)).toEqual([0, 1, 1, 1, 1, 1, 1]);
    const read = (q: Request) => q.messages.filter((m) => m.role === "tool").map((m) => m.content);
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
});
