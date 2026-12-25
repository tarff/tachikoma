// A second Tachikoma process for tests/core/loopOwner.test.ts, which owns a loop or a round as a launch would, run as
// `node --import tsx tests/core/loopOwner-child.ts <kind> <loops> <id> <given> <step> [<step> ...]`. <kind> is "first",
// "resume" or "round"; <given> is a first launch's start row as JSON, a round's id, or "-". It does the steps in order,
// then lets Node end by itself, so what keeps it running shows. A step is one of:
// - make: makes the owner, printing "made", the answer it got in its place, or "threw <message>".
// - running, again=<limits as JSON>, ended=<how>[,<reason>], keep, finish: the owner's own calls; finish prints what it
//   gives, an object as JSON, and one of the first two that throws prints "threw <message>".
// - row=<a row as JSON>: adds a row to the record, as the loop's runner does.
// - spend=<charge>: a request with this charge, printing what then blocks the ledger, or what refused it.
// - time=<ms>, time=throws; stop=throws; fail=<row>: what the owner's clock, its stop and the writing of one row do next.
// - code=<n> sets the exit code; exit=<n> ends the process at once; crash ends it by an error nothing catches.
// - wait=<file>: prints "waiting" and goes on once the file is there.
// It prints "wrote <row>" for each row flushed and "stop <reason>" when the owner stops it; the owner's own line goes to
// stderr. It ends when its input closes while it waits, so none is left running when the test run is killed.
import { existsSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { type NewLoop, ownLoop, ownNewLoop, ownRound, type OwnerOptions, type ResumedLoop, type Round } from "../../src/core/loopOwner.js";
import { addRow, type LoopHow, type RoundHow } from "../../src/core/loopRecord.js";

const [kind, loops, id, given, ...steps] = process.argv.slice(2) as [string, string, string, string, ...string[]];

let time: number | "throws" = 0;
let stopThrows = false;
let fail = "";
const options: OwnerOptions = {
  time: () => {
    if (time === "throws") throw new Error("no clock");
    return time;
  },
  stop: (reason) => {
    console.log(`stop ${reason}`);
    if (stopThrows) throw new Error("no stop");
  },
  say: (line) => console.error(line),
  hooks: {
    write: (fd, bytes, from, length, at) => {
      if (fail && bytes.includes(`{"row":"${fail}"`)) throw new Error("disk full");
      return writeSync(fd, bytes, from, length, at);
    },
    written: (row) => console.log(`wrote ${row.row}`),
  },
};

let owner!: NewLoop | ResumedLoop | Round;

function make(): string {
  try {
    const got =
      kind === "first" ? ownNewLoop(loops, JSON.parse(given), options)
      : kind === "resume" ? ownLoop(loops, id, options)
      : ownRound(loops, id, given, options);
    if (typeof got === "string") return got;
    owner = got;
    return "made";
  } catch (err) {
    return `threw ${(err as Error).message}`;
  }
}

function begin(run: () => void): void {
  try {
    run();
  } catch (err) {
    console.log(`threw ${(err as Error).message}`);
  }
}

function spend(charge: number | "unknown"): string {
  try {
    owner.ledger.settled(owner.ledger.sent(false), [charge === "unknown" ? charge : { units: charge }]);
    return `blocked ${owner.ledger.blocked}`;
  } catch (err) {
    return `refused ${(err as Error).message}`;
  }
}

async function wait(file: string): Promise<void> {
  const gone = () => process.exit();
  process.stdin.on("end", gone).resume();
  console.log("waiting");
  while (!existsSync(file)) await sleep(20);
  process.stdin.off("end", gone).pause();
}

// As a round's launch does: from here the channel closing is its loop's process going away (step 22).
if (process.connected) process.on("disconnect", () => (owner as Round | undefined)?.ended("loopGone"));

for (const step of steps) {
  const at = step.indexOf("=");
  const [verb, value] = at < 0 ? [step, ""] : [step.slice(0, at), step.slice(at + 1)];
  if (verb === "make") console.log(make());
  else if (verb === "running") begin(() => (owner as NewLoop).running());
  else if (verb === "again") begin(() => (owner as ResumedLoop).runningAgain(JSON.parse(value)));
  else if (verb === "ended") owner.ended(...(value.split(",") as [LoopHow & RoundHow, string?]));
  else if (verb === "keep") (owner as NewLoop | ResumedLoop).keep();
  else if (verb === "finish") {
    const end = await owner.finish();
    console.log(typeof end === "string" ? end : JSON.stringify(end));
  }
  else if (verb === "row") addRow(owner.folder, JSON.parse(value));
  else if (verb === "spend") console.log(spend(value === "unknown" ? value : Number(value)));
  else if (verb === "time") time = value === "throws" ? value : Number(value);
  else if (verb === "stop") stopThrows = true;
  else if (verb === "fail") fail = value;
  else if (verb === "code") process.exitCode = Number(value);
  else if (verb === "exit") process.exit(Number(value));
  else if (verb === "crash") {
    setImmediate(() => {
      throw new Error("crashed");
    });
    await new Promise(() => {});
  } else if (verb === "wait") await wait(value);
  else throw new Error(`no such step: ${step}`);
}
