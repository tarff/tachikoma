// For CI's linux-mode job (.github/workflows/ci.yml; release 13a plan, step 35): `node tests/ranTitles.mjs <file> <title>
// [<title> ...]` fails unless every title is the whole title of a test in the results file vitest's JSON reporter wrote, and
// every test with that title passed. Vitest itself succeeds when `-t` matches no test, and when it matches only tests that
// are skipped, so a renamed one would leave the job green with nothing run. It reads that file and nothing else.
import { readFileSync } from "node:fs";

const [file, ...titles] = process.argv.slice(2);

function fail(...lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

if (!titles.length) fail("Usage: node tests/ranTitles.mjs <results file> <title> [<title> ...]");

let results;
try {
  results = JSON.parse(readFileSync(file, "utf8")).testResults;
} catch (err) {
  fail(`${file} cannot be read as vitest's JSON results: ${err.message}`);
}
if (!Array.isArray(results)) fail(`${file} is not vitest's JSON results: it has no testResults`);

const tests = results.flatMap((one) => one.assertionResults);
const states = titles.map((title) => ({ title, found: tests.filter((test) => test.title === title).map((test) => test.status) }));
const wrong = states.filter(({ found }) => !found.length || found.some((status) => status !== "passed"));
if (wrong.length) fail(...wrong.map(({ title, found }) => `Not passed: ${title} (${found.join(", ") || "not there"})`));
for (const title of titles) console.log(`Passed: ${title}`);
