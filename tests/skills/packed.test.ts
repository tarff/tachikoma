import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { fileTempDir, removeTree, tempDir } from "../helpers.js";

// The packed program from a fresh project (release 10 plan, step 34): what an installed copy holds is what
// package.json's "files" list ships, so a build alone does not show that it finds its skills. Once for the file:
// Tachikoma is built into a staging folder in Temp, beside a copy of package.json, the files npm always ships (LICENSE,
// README.md), .gitignore and each folder the "files" list names other than dist, so the repo's own dist/ (the user's
// build, which no test reads or writes) is neither packed nor rebuilt; npm pack, run with plain node, --offline and a
// cache and user settings file of the test's own, makes the package file there; and the package file is unpacked into
// a new folder at the repo's top (dist-test-*, which .gitignore covers), where the unpacked program's imports find the
// repo's own node_modules and nothing is installed. Each folder is removed by its own path when the file's tests end.
const ROOT = path.resolve(".");
const UNPACKED = path.resolve(`dist-test-packed-${process.pid}-${Date.now()}`);
// The build's limit, as tests/cli.test.ts's (BUILD_LIMIT_MS, the user's choice), also for npm pack, so the two together
// get twice it.
const STEP_LIMIT_MS = 30_000;

// The package file's entries by path ("package/..."), with the mode and bytes its tar headers give. npm writes plain
// ustar: a 512-byte header (name at 0, mode at 100 and size at 124 in octal, type at 156, prefix at 345) then the
// file's bytes padded to 512; two empty blocks end it. Any other kind of entry is not expected and fails the read.
interface Entry {
  mode: number;
  data: Buffer;
}
function readTar(file: string): Map<string, Entry> {
  const tar = gunzipSync(readFileSync(file));
  const field = (h: Buffer, at: number, length: number) =>
    h.subarray(at, at + length).toString("latin1").split("\0")[0]!;
  const entries = new Map<string, Entry>();
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const name = [field(h, 345, 155), field(h, 0, 100)].filter(Boolean).join("/");
    const size = Number.parseInt(field(h, 124, 12).trim(), 8);
    const type = field(h, 156, 1);
    if (type !== "0" && type !== "" && type !== "5") throw new Error(`Unexpected entry of type "${type}": ${name}`);
    const mode = Number.parseInt(field(h, 100, 8).trim(), 8);
    if (type !== "5") entries.set(name, { mode, data: tar.subarray(at + 512, at + 512 + size) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// npm's own program beside node: node's folder on Windows, ../lib on macOS and Linux.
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

let entries: Map<string, Entry>;
beforeAll(() => {
  const top = fileTempDir("tachi-packed-");
  const stage = path.join(top, "stage");
  const packed = path.join(top, "packed");
  const cache = path.join(top, "npm-cache");
  const npmrc = path.join(top, "npmrc");
  for (const dir of [stage, packed, cache]) mkdirSync(dir);
  writeFileSync(npmrc, "");
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { files: string[] };
  // The dist entry however the list writes it ("dist", "dist/", "./dist"): the repo's own dist/ is never copied.
  const entry = (f: string) => path.posix.normalize(f).replace(/\/$/, "");
  const listed = pkg.files.filter((f) => entry(f) !== "dist");
  const copied = ["package.json", "LICENSE", "README.md", ".gitignore", ...listed];
  for (const name of copied) cpSync(path.join(ROOT, name), path.join(stage, name), { recursive: true });
  const tsc = path.resolve("node_modules/typescript/bin/tsc");
  run([tsc, "-p", "tsconfig.build.json", "--outDir", path.join(stage, "dist")], ROOT);
  const env = { ...process.env, npm_config_cache: cache, npm_config_userconfig: npmrc };
  run([npmCli(), "pack", "--offline", "--pack-destination", packed], stage, env);
  const [file, ...more] = readdirSync(packed);
  if (file === undefined || more.length > 0) throw new Error(`npm pack made ${[file, ...more].join(", ")}`);
  entries = readTar(path.join(packed, file));
  mkdirSync(UNPACKED);
  for (const [name, e] of entries) {
    const to = path.join(UNPACKED, ...name.split("/"));
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, e.data);
  }
}, 2 * STEP_LIMIT_MS);
afterAll(async () => {
  if (existsSync(UNPACKED)) await removeTree(UNPACKED);
});

const SKILLS = path.join(ROOT, "skills");
const folders = (dir: string) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
const blankEnds = (text: string) => text.replace(/^(\r?\n)+|(\r?\n)+$/g, "");
// What the unpacked program is not given of this test's own variables, as tests/cli.test.ts's USERS: the user's
// Tachikoma settings, provider variables and AppData folders (the test-env fix before release 12b plan step 30).
const USERS = /^(tachi_|anthropic_|openai_|openrouter_|moonshot_|appdata$|localappdata$)/i;

describe("the packed program", () => {
  it("ships LICENSE, the superpowers copy's LICENSE and manifest, and the tool map", () => {
    for (const name of [
      "LICENSE",
      "skills/superpowers/LICENSE",
      "skills/superpowers/MANIFEST.json",
      "skills/superpowers/using-superpowers/references/tachikoma-tools.md",
    ]) {
      expect(entries.has(`package/${name}`), name).toBe(true);
    }
    // Not checked, said (Q28 part 3): the mode each script the manifest marks executable carries in the package file.
    const manifest = JSON.parse(readFileSync(path.join(SKILLS, "superpowers", "MANIFEST.json"), "utf8")) as {
      files: { path: string; executable: boolean }[];
    };
    const modes = manifest.files
      .filter((f) => f.executable)
      .map((f) => [f.path, entries.get(`package/skills/superpowers/${f.path}`)?.mode.toString(8) ?? "not shipped"])
      .map(([file, mode]) => `${file}: ${mode}`);
    console.log(`The scripts' modes in the package file:\n${modes.join("\n")}`);
  });

  // The unpacked program, run with plain node in a fresh project, with its home, data folder and Temp in the test's own
  // folder, git given empty settings files of the test's own as tests/cli.test.ts's launch() does, and a stand-in for
  // OpenAI's chat completions on the loopback address. The user types Tachikoma's own engineering-rules skill; the
  // stand-in's first answer asks the skill tool for one of superpowers' supporting files, its second says "done".
  it("lists the 19 built-in skills, gives the session-start text, a typed skill and a skill's file",
    { timeout: 60_000 }, async () => {
      const top = realpathSync.native(tempDir("tachi-packed-run-"));
      const proj = path.join(top, "proj");
      const home = path.join(top, "home");
      const temp = path.join(top, "temp");
      for (const dir of [proj, home, temp]) mkdirSync(dir);
      const system = path.join(top, "system.gitconfig");
      const global = path.join(top, "global.gitconfig");
      for (const file of [system, global]) writeFileSync(file, "");
      type Sent = {
        messages: { role: string; content?: unknown }[];
        tools: { function: { name: string; description: string } }[];
      };
      const sent: Sent[] = [];
      const wanted = "references/handling-reports.md";
      const server = http.createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (d: string) => (body += d));
        req.on("end", () => {
          const s = JSON.parse(body) as Sent;
          sent.push(s);
          const first = !s.messages.some((m) => m.role === "tool");
          const args = JSON.stringify({ skill: "subagent-driven-development", file: wanted });
          const call = { id: "c1", type: "function", function: { name: "skill", arguments: args } };
          const message = first
            ? { role: "assistant", content: null, tool_calls: [call] }
            : { role: "assistant", content: "done" };
          const choice = { index: 0, finish_reason: first ? "tool_calls" : "stop", message };
          const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
          const answer = { id: "r", object: "chat.completion", created: 0, model: "lead", choices: [choice], usage };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.close();
        server.closeAllConnections();
      });
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !USERS.test(name))),
        TACHI_LEAD: "", ANTHROPIC_API_KEY: "", CODEX_HOME: "", TACHI_INSTRUCTIONS_TOP: top,
        HOME: home, USERPROFILE: home, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
        APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
        XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_SYSTEM: system, GIT_CONFIG_GLOBAL: global,
        TACHI_DATA_DIR: path.join(top, "data", "tachikoma"), TEMP: temp, TMP: temp, TMPDIR: temp,
        OPENAI_API_KEY: "x", OPENAI_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      };
      const cli = path.join(UNPACKED, "package", "dist", "cli.js");
      const argv = [cli, "--lead", "openai:lead", "-p", "/engineering-rules"];
      const child = spawn(process.execPath, argv, { cwd: proj, env });
      stopAtEnd(child);
      let [stdout, stderr] = ["", ""];
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.stdin.end();
      const [code] = (await once(child, "close")) as [number | null];
      expect([code, stdout], stderr).toEqual([0, "done\n"]);
      expect(sent).toHaveLength(2);

      // The skill tool's list: the superpowers copy's 15 skills and Tachikoma's four, each by its folder's name.
      const superpowers = folders(path.join(SKILLS, "superpowers"));
      const tachikoma = folders(path.join(SKILLS, "tachikoma"));
      expect([superpowers.length, tachikoma.length]).toEqual([15, 4]);
      const description = sent[0]!.tools.find((t) => t.function.name === "skill")!.function.description;
      const list = description.slice(description.indexOf("Skills:\n"));
      const listed = [...list.matchAll(/^- ([^:\n]+)/gm)].map((m) => m[1]);
      expect(listed.sort()).toEqual([...superpowers, ...tachikoma].sort());

      // The first message: the session-start text, holding the tool map, then the typed skill's line and its text.
      const content = String(sent[0]!.messages.find((m) => m.role === "user")!.content);
      const mapFile = path.join(SKILLS, "superpowers", "using-superpowers", "references", "tachikoma-tools.md");
      const map = readFileSync(mapFile, "utf8");
      const end = "\n</EXTREMELY_IMPORTANT>\n";
      const start = content.slice(0, content.indexOf(end));
      expect(start.startsWith("<EXTREMELY_IMPORTANT>\nYou have superpowers.\n")).toBe(true);
      expect(blankEnds(map)).not.toBe("");
      expect(start).toContain(blankEnds(map));
      const typed = content.slice(content.indexOf(end) + end.length);
      const folder = path.join(realpathSync.native(UNPACKED), "package", "skills", "tachikoma", "engineering-rules");
      expect(typed.startsWith(`/engineering-rules\nBase directory for this skill: ${folder}\n\n`), typed).toBe(true);
      const skill = readFileSync(path.join(SKILLS, "tachikoma", "engineering-rules", "SKILL.md"), "utf8");
      // The frontmatter's closing line, its line breaks CRLF in a Windows checkout (core.autocrlf), LF elsewhere.
      const close = /\r?\n---\r?\n/g;
      close.lastIndex = 3;
      const after = close.exec(skill)!;
      expect(typed).toContain(blankEnds(skill.slice(after.index + after[0].length)));

      // The skill tool's answer: the supporting file, as the repo holds it.
      const answer = sent[1]!.messages.find((m) => m.role === "tool")!.content;
      const file = path.join(SKILLS, "superpowers", "subagent-driven-development", wanted);
      expect(answer).toBe(readFileSync(file, "utf8"));
    });
});

// A run still going when the test ends, as a failing one can leave it, is killed and waited for, as tests/cli.test.ts
// does: it works in the test's folder, which is removed after.
function stopAtEnd(child: ChildProcess) {
  onTestFinished(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  });
}
