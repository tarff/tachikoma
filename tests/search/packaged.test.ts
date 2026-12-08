import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { fileTempDir } from "../helpers.js";

// Release 11, step 7: search's three shipped files are found from where the built program sits, as an installed copy
// lays them out. A build beside the repo would find them in the repo whatever package.json's "files" says
// (tests/cli.test.ts:45-47), so the package is laid out in Temp, away from the repo: the production build in a folder
// made by a call that fails when the name is already there (as tests/cli.test.ts does), as dist/, and a copy of every
// other file `npm pack --dry-run --json` lists, and nothing else. npm is run with plain node, --offline and a cache and
// user settings file of the test's own, as tests/skills/packed.test.ts runs it; nothing is fetched or packed. Plain
// node then loads the built shipped module from there, with no node_modules to find. The folder is removed by its own
// path when the file's tests end.
const ROOT = path.resolve(".");
// The build's limit, as tests/cli.test.ts's (BUILD_LIMIT_MS, the user's choice), also for npm and the load, as
// tests/skills/packed.test.ts uses it.
const STEP_LIMIT_MS = 30_000;

// npm's own program beside node: node's folder on Windows, ../lib on macOS and Linux (as tests/skills/packed.test.ts).
function npmCli() {
  const home = path.dirname(process.execPath);
  const found = [path.join(home, "node_modules"), path.join(home, "..", "lib", "node_modules")]
    .map((dir) => path.join(dir, "npm", "bin", "npm-cli.js"))
    .find((f) => existsSync(f));
  if (found === undefined) throw new Error(`npm's npm-cli.js was not found beside ${process.execPath}`);
  return found;
}

function run(argv: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const r = spawnSync(process.execPath, argv, { cwd, env, encoding: "utf8", timeout: STEP_LIMIT_MS });
  const why = r.error ? ` (${r.error.message})` : "";
  if (r.status !== 0) throw new Error(`${argv.join(" ")} failed${why}:\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

let layout: string;
beforeAll(() => {
  const top = fileTempDir("tachi-search-packaged-");
  const cache = path.join(top, "npm-cache");
  const npmrc = path.join(top, "npmrc");
  layout = path.join(top, "package");
  for (const dir of [cache, layout, path.join(layout, "dist")]) mkdirSync(dir);
  writeFileSync(npmrc, "");
  const env = { ...process.env, npm_config_cache: cache, npm_config_userconfig: npmrc };
  const [packed] = JSON.parse(run([npmCli(), "pack", "--dry-run", "--json", "--offline"], ROOT, env)) as {
    files: { path: string }[];
  }[];
  // The repo's own dist/ (the user's build, which no test reads or writes) is listed too; the fresh build stands for it.
  for (const { path: file } of packed!.files.filter((f) => !f.path.startsWith("dist/"))) {
    const to = path.join(layout, ...file.split("/"));
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(path.join(ROOT, ...file.split("/")), to);
  }
  const tsc = path.resolve("node_modules/typescript/bin/tsc");
  run([tsc, "-p", "tsconfig.build.json", "--outDir", path.join(layout, "dist")], ROOT);
}, 3 * STEP_LIMIT_MS);

const inside = (file: string, folder: string) => {
  const rel = path.relative(folder, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

describe("the packaged program", () => {
  it("finds search's project file, lock and Python program inside the package", () => {
    const shipped = pathToFileURL(path.join(layout, "dist", "search", "shipped.js")).href;
    const load = "const m = await import(process.argv[1]); console.log(JSON.stringify(m.SHIPPED));";
    const found = JSON.parse(run(["--input-type=module", "-e", load, shipped], layout)) as Record<string, string>;
    expect(Object.keys(found).sort()).toEqual(["code", "lock", "project"]);
    const top = realpathSync.native(layout);
    for (const [name, file] of Object.entries(found)) {
      expect(existsSync(file), `${name}: ${file}`).toBe(true);
      expect(inside(realpathSync.native(file), top), `${name}: ${file}`).toBe(true);
    }
  });
});
