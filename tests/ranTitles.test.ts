// The checker of CI's linux-mode job (tests/ranTitles.mjs; release 13a plan, step 35), run as that job runs it: a process
// given a results file and the titles that must have passed.
import { execFile, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { tempDir } from "./helpers.js";

const CHECKER = path.resolve("tests/ranTitles.mjs");

// The checker's exit code and all it printed.
function check(file: string, ...titles: string[]) {
  const r = spawnSync(process.execPath, [CHECKER, file, ...titles], { encoding: "utf8", windowsHide: true });
  return { code: r.status, said: `${r.stdout}${r.stderr}`.trimEnd().split("\n") };
}
const newFile = () => path.join(tempDir("tachi-rantitles-"), "results.json");
// A results file with these tests, each a title and its state, a file's tests to each list.
function results(...files: [title: string, status: string][][]): string {
  const file = newFile();
  const testResults = files.map((tests) => ({ assertionResults: tests.map(([title, status]) => ({ title, status })) }));
  writeFileSync(file, JSON.stringify({ testResults }));
  return file;
}

describe("the check that named tests ran", () => {
  it("fails naming each title that was skipped or is not there, and no other", () => {
    const file = results([["a: one", "passed"], ["b: two", "skipped"]]);
    expect(check(file, "a: one", "b: two", "c: three")).toEqual({ code: 1, said: ["Not passed: b: two (skipped)", "Not passed: c: three (not there)"] });
  });

  it("succeeds when every title passed, whichever file it is in, and whatever became of the others", () => {
    const file = results([["a: one", "passed"], ["b: two", "skipped"]], [["c: three", "passed"]]);
    expect(check(file, "a: one", "c: three")).toEqual({ code: 0, said: ["Passed: a: one", "Passed: c: three"] });
  });

  it("fails for a title that failed, and for one that two tests have when only one of them passed", () => {
    const file = results([["a: one", "failed"], ["b: two", "passed"]], [["b: two", "skipped"]]);
    expect(check(file, "a: one", "b: two")).toEqual({ code: 1, said: ["Not passed: a: one (failed)", "Not passed: b: two (passed, skipped)"] });
  });

  it("takes whole titles only", () => {
    const file = results([["resume: live link is refused", "passed"]]);
    expect(check(file, "resume: live")).toEqual({ code: 1, said: ["Not passed: resume: live (not there)"] });
  });

  it.each([
    ["is missing", undefined, "ENOENT"],
    ["is empty", "", "JSON"],
    ["is not JSON", "Test Files  1 passed", "JSON"],
    ["is cut short", '{"testResults":[{"assertionResults":[{"title":"a: one","status":"passed"}', "JSON"],
    ["is JSON of another kind", '{"success":true}', "testResults"],
    ["has no test in it", '{"testResults":[]}', "a: one (not there)"],
  ])("fails when the results file %s", (_, text, why) => {
    const file = newFile();
    if (text !== undefined) writeFileSync(file, text);
    const { code, said } = check(file, "a: one");
    expect([code, said.join("\n")]).toEqual([1, expect.stringContaining(why)]);
  });

  it("fails when it is given no title, as it would then have checked nothing", () => {
    expect(check(results([["a: one", "passed"]]))).toEqual({ code: 1, said: [expect.stringContaining("title")] });
  });

  // One of a fixture's two tests is run, by the pattern, so vitest marks the other skipped.
  it("reads what vitest itself writes", async () => {
    const file = newFile();
    const args = ["run", "--config", "tests/fixtures/fixtures.config.ts", "tests/fixtures/top.fixture.ts", "-t", "^has the folder$"];
    await promisify(execFile)(process.execPath, [path.resolve("node_modules/vitest/vitest.mjs"), ...args, "--reporter=json", `--outputFile.json=${file}`], {
      env: { ...process.env, TACHI_FIXTURE_NOTES: path.join(path.dirname(file), "notes.jsonl") },
    });
    expect(check(file, "has the folder")).toEqual({ code: 0, said: ["Passed: has the folder"] });
    expect(check(file, "has the folder", "still has it in a later test", "made up")).toEqual({
      code: 1, said: ["Not passed: still has it in a later test (skipped)", "Not passed: made up (not there)"],
    });
  });
});
