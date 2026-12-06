import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answerFile, answerFor, clearAnswer, saveAnswer } from "../../src/search/asked.js";
import { ENCODER, indexFolder, lockFolder } from "../../src/search/paths.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 12: the saved yes or no, one private file per encoder in the project's index folder (2b items
// 1, 2 and 36), each save under the project's "answers" lock. Every folder is one the test made.

const OLDER = { ...ENCODER, revision: "0".repeat(40) };
const NODE_HOLDER = path.resolve("tests/memory/oslock-child.ts");
// How often a refused save tries the lock again: the figure already in the code (src/memory/hub.ts:44; plan 2b item 5).
const RETRY = 500;

function setup() {
  const top = tempDir("tachi-search-asked-");
  const data = path.join(top, "data");
  const project = path.join(top, "project");
  mkdirSync(project);
  return { top, data, project };
}

const holders: { kill: () => void }[] = [];
afterEach(() => {
  for (const h of holders.splice(0)) h.kill();
});

// Another process holding the project's answers lock, as tests/memory/oslock.test.ts starts one.
async function holdAnswers(folder: string) {
  mkdirSync(folder, { recursive: true });
  const child = spawn(process.execPath, ["--import", "tsx", NODE_HOLDER, "hold", folder, "answers"], { stdio: "pipe" });
  const closed = new Promise((resolve) => child.on("close", resolve));
  holders.push({ kill: () => child.kill("SIGKILL") });
  const lines: string[] = [];
  const next = () =>
    new Promise<string>((resolve) => {
      const look = () => (lines.length ? resolve(lines.shift()!) : setTimeout(look, 20));
      look();
    });
  let rest = "";
  child.stdout.on("data", (d) => {
    rest += d;
    for (let at = rest.indexOf("\n"); at >= 0; at = rest.indexOf("\n")) {
      lines.push(rest.slice(0, at).replace(/\r$/, ""));
      rest = rest.slice(at + 1);
    }
  });
  expect(await next()).toBe("took");
  return {
    release: async () => {
      child.stdin.write("release\n");
      expect(await next()).toBe("released");
    },
    closed,
  };
}

describe("the saved answers", () => {
  it("reads back a yes and a no, each for its own encoder", async () => {
    const s = setup();
    expect(answerFor(s.project, ENCODER, s.data)).toBeNull();
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    await saveAnswer(s.project, "no", OLDER, s.data);
    expect(answerFor(s.project, ENCODER, s.data)).toBe("yes");
    expect(answerFor(s.project, OLDER, s.data)).toBe("no");
    await saveAnswer(s.project, "no", ENCODER, s.data);
    expect(answerFor(s.project, ENCODER, s.data)).toBe("no");
    expect(answerFor(s.project, OLDER, s.data)).toBe("no");
  });

  it("leaves another encoder's file untouched when saving", async () => {
    const s = setup();
    await saveAnswer(s.project, "no", OLDER, s.data);
    const file = answerFile(indexFolder(s.project, s.data), OLDER);
    const before = { text: readFileSync(file, "utf8"), time: statSync(file).mtimeMs };
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    expect({ text: readFileSync(file, "utf8"), time: statSync(file).mtimeMs }).toEqual(before);
    expect(answerFile(indexFolder(s.project, s.data), ENCODER)).not.toBe(file);
  });

  it("keeps both of two saves for different encoders started together", async () => {
    const s = setup();
    await Promise.all([saveAnswer(s.project, "yes", ENCODER, s.data), saveAnswer(s.project, "no", OLDER, s.data)]);
    expect(answerFor(s.project, ENCODER, s.data)).toBe("yes");
    expect(answerFor(s.project, OLDER, s.data)).toBe("no");
  });

  it("writes the project's real path with the first answer, and leaves it alone after", async () => {
    const s = setup();
    const project = path.join(indexFolder(s.project, s.data), "project");
    await saveAnswer(s.project, "no", ENCODER, s.data);
    expect(readFileSync(project, "utf8")).toBe(realpathSync.native(s.project));
    writeFileSync(project, "left as it was");
    await saveAnswer(s.project, "yes", OLDER, s.data);
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    expect(readFileSync(project, "utf8")).toBe("left as it was");
  });

  it("waits while another process holds the answers lock, then saves", async () => {
    const s = setup();
    const holder = await holdAnswers(lockFolder(s.project, s.data));
    let done = false;
    const saving = saveAnswer(s.project, "yes", ENCODER, s.data).then((r) => {
      done = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 2 * RETRY + 200));
    expect(done).toBe(false);
    expect(answerFor(s.project, ENCODER, s.data)).toBeNull();
    await holder.release();
    expect(await saving).toBe(true);
    expect(answerFor(s.project, ENCODER, s.data)).toBe("yes");
  });

  it("gives up a wait for the lock when its signal fires, saving nothing", async () => {
    const s = setup();
    await holdAnswers(lockFolder(s.project, s.data));
    const stop = new AbortController();
    const saving = saveAnswer(s.project, "yes", ENCODER, s.data, stop.signal);
    stop.abort();
    expect(await saving).toBe(false);
    expect(answerFor(s.project, ENCODER, s.data)).toBeNull();
  });

  it("keeps two projects' answers apart", async () => {
    const s = setup();
    const other = path.join(s.top, "other");
    mkdirSync(other);
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    await saveAnswer(other, "no", ENCODER, s.data);
    expect(answerFor(s.project, ENCODER, s.data)).toBe("yes");
    expect(answerFor(other, ENCODER, s.data)).toBe("no");
  });

  it("keeps its files inside the data folder, in the project's index folder", async () => {
    const s = setup();
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    const index = indexFolder(s.project, s.data);
    expect(index.startsWith(s.data + path.sep)).toBe(true);
    expect(path.dirname(answerFile(index, ENCODER))).toBe(index);
    expect(readdirSync(s.top).sort()).toEqual(["data", "project"]);
    expect(readdirSync(s.project)).toEqual([]);
  });

  it("counts a damaged file, or one recording another encoder, as no answer", async () => {
    const s = setup();
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    const file = answerFile(indexFolder(s.project, s.data), ENCODER);
    for (const text of ["{", "", "null", '{"answer":"maybe"}', JSON.stringify({ encoder: OLDER, answer: "yes" })]) {
      writeFileSync(file, text);
      expect(answerFor(s.project, ENCODER, s.data)).toBeNull();
    }
  });

  it("clears one encoder's answer and leaves the other's", async () => {
    const s = setup();
    await saveAnswer(s.project, "yes", ENCODER, s.data);
    await saveAnswer(s.project, "no", OLDER, s.data);
    expect(await clearAnswer(s.project, ENCODER, s.data)).toBe(true);
    expect(answerFor(s.project, ENCODER, s.data)).toBeNull();
    expect(answerFor(s.project, OLDER, s.data)).toBe("no");
  });
});
