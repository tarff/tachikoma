// A second `tachi review` process for tests/sandbox/reviewWriters.test.ts (release 12b plan, step 32; answer 116, finding
// 2), run as `node --import tsx tests/sandbox/review-child.ts <data folder> <review's arguments...>`. It runs the very
// command `tachi review` runs (copies.ts, reviewCommand), with its own locks taken on the same lock files, so the test
// sees one process keep the other out by the files alone. Each line it says, each question and each screen it would draw
// is printed as one JSON line ({ kind, text }); each question waits for one answer line on its input, "y" for a yes.
// Docker is a stand-in that lists no box, and git's settings read as none, as in the test's own commands.
import { createInterface } from "node:readline";
import { reviewCommand } from "../../src/sandbox/copies.js";

const [data, ...args] = process.argv.slice(2) as [string, ...string[]];
const say = (kind: string, text: string) => process.stdout.write(`${JSON.stringify({ kind, text })}\n`);
const answers: string[] = [];
let waiting: ((line: string) => void) | null = null;
createInterface({ input: process.stdin }).on("line", (line) => {
  const give = waiting;
  waiting = null;
  if (give) give(line);
  else answers.push(line);
});

const code = await reviewCommand(args, {
  out: (line) => say("out", line),
  err: (line) => say("err", line),
  data,
  run: async () => ({ code: 0, out: "", err: "" }),
  gitSettings: async () => undefined,
  ask: async (question) => {
    say("ask", question);
    const answer = answers.shift() ?? (await new Promise<string>((resolve) => (waiting = resolve)));
    return answer === "y";
  },
  open: async (copy) => {
    say("open", copy.session);
    return { how: "later", outcomes: [], removed: false, lines: [] };
  },
});
say("exit", String(code));
process.exit(code);
