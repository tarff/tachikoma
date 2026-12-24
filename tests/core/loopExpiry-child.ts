// A second Tachikoma process for tests/core/loopExpiry.test.ts (release 13a, the plan of its part 2b, piece 33), run as
// `node --import tsx tests/core/loopExpiry-child.ts <what> <data> <folder> <go> <days> <now>`. It does one thing on the data
// folder <data>:
// - repair: a launch's own merge repair, as src/cli.tsx asks for it.
// - expiry: the clean-up of loops left unchanged for <days> days at <now> (ms).
// - lock: takes the merge lock of <folder> and keeps it.
// It prints "held" and waits until the file <go> is there: with "lock" once it has the lock, else when Docker is asked
// whether a box runs over <folder>, which a merge repair asks with every lock it needs held and nothing changed yet. The
// Docker here is a stand-in: it has no boxes, and answers every other command at once. At its end it prints what the repair
// said and the first two words of each Docker command, as JSON. It ends when its input closes, waiting or not, so none is
// left running when the test run is killed.
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { projectFile } from "../../src/core/datadir.js";
import { copyStep, expireLoops } from "../../src/core/loopExpiry.js";
import type { DockerRun } from "../../src/sandbox/docker.js";
import { inMergeLock } from "../../src/sandbox/mergeLock.js";
import { recoverWriters } from "../../src/sandbox/writerCopy.js";

const [what, data, folder, go, days, now] = process.argv.slice(2) as ["repair" | "expiry" | "lock", string, string, string, string, string];
process.stdin.on("end", () => process.exit()).resume();

const held = async () => {
  console.log("held");
  while (!existsSync(go)) await sleep(20);
};
const over = `label=tachikoma.folder=${path.basename(projectFile("", folder, ""), ".jsonl")}`; // as boxOver asks (executor.ts)
const said: string[] = [];
const asked: string[] = [];
const run: DockerRun = async (args) => {
  asked.push(args.slice(0, 2).join(" "));
  if (args[1] === "-q" && args.includes(over)) await held();
  return { code: 0, out: "", err: "" };
};

if (what === "lock") await inMergeLock(folder, held, { data });
else if (what === "repair") said.push(...(await recoverWriters({ data, run, say: (line) => said.push(line) })).lines);
else await expireLoops(data, Number(days), new Date(Number(now)), copyStep(data, run));
// Ends once the line is written: a pipe on Windows may not be written whole before process.exit.
process.stdout.write(`${JSON.stringify({ said, asked })}\n`, () => process.exit());
