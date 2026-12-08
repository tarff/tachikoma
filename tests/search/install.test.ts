import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_KEYS, system32 } from "../../src/exec/env.js";
import { killTree, running } from "../../src/exec/local.js";
import { uvEnv } from "../../src/memory/env.js";
import type { Program } from "../../src/memory/install.js";
import { tryLock, type OsLock } from "../../src/memory/oslock.js";
import {
  type Card,
  cardPrograms,
  envPython,
  findCard,
  install,
  type InstallOptions,
  isInstalled,
  markInUse,
  markNotReady,
  MODEL as HF_MODEL,
  MODEL_FILES as HF_FILES,
  type ModelFile,
  type Ready,
  searchEnv,
} from "../../src/search/install.js";
import { ENCODER, searchPaths } from "../../src/search/paths.js";
import { SHIPPED } from "../../src/search/shipped.js";
import { tempDir } from "../helpers.js";

// Release 11 plan, step 10: search's installer, against the stand-in uv, sfw and Python (tests/search/
// standin-python.mjs) and made-up model files served by a stand-in fetch, put in place before any test runs. Nothing is
// fetched from the network, no real uv, sfw, Python, nvidia-smi or PowerShell is run by an install, and every folder is
// one the test made.

const STANDIN = path.resolve("tests/search/standin-python.mjs");
const STANDIN_UV: Program = { command: process.execPath, args: [STANDIN] };
// The environment's Python is the stand-in's script at the Python's own path, started with Node.
const launch = (file: string): Program => ({ command: process.execPath, args: [file] });
const UV_ARGS = (set: "nvidia" | "cpu") => [
  "sync",
  "--locked",
  "--exclude-newer",
  "7 days",
  "--extra",
  set,
  "--python",
  "3.13",
];
// The tests' own limit for something that should happen: long enough never to be reached by one that does.
const LIMIT = 10_000;

// Made-up model files, one in a folder of its own as the real model has; their sizes and hashes stand for Hugging
// Face's list.
const FILES = [
  { path: "config.json", bytes: Buffer.from('{"a made-up": "config"}\n') },
  { path: "1_Pooling/config.json", bytes: Buffer.from('{"a made-up": "pooling"}\n') },
  { path: "model.safetensors", bytes: Buffer.from("made-up weights for the installer's tests\n".repeat(2_000)) },
];
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const MODEL_FILES: ModelFile[] = FILES.map((f) => ({ path: f.path, size: f.bytes.length, sha256: sha256(f.bytes) }));
const url = (file: string) => `https://model.invalid/made-up/${file}`;
const MODEL = { url, files: MODEL_FILES };

const NO_CARD = { nvidia: false, amd: false };

const locks: OsLock[] = [];
const pids: number[] = [];

// Codex review, point 1: a stand-in for statSync. A path in `refused` fails with its code, as a file this account may
// not look at does; every other call is the real one. Permissions are never changed.
const refused = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statSync = ((p: unknown, ...rest: unknown[]) => {
    const code = refused.get(String(p));
    if (code === undefined) return (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest);
    throw Object.assign(new Error(`${code}: the stand-in refused stat '${p}'`), { code });
  }) as typeof fs.statSync;
  return { ...fs, statSync, default: { ...fs, statSync } };
});

// No test reaches the network: fetch is replaced before any test runs, and a test that wants the model files
// served replaces it again with `served`.
beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in the installer's tests")));
});

afterEach(async () => {
  refused.clear();
  vi.unstubAllGlobals();
  for (const lock of locks.splice(0)) lock.release();
  const killed = pids.splice(0);
  for (const pid of killed) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already, as it should be
    }
  }
  // They work in the test's folder: gone before it is removed.
  await Promise.all(killed.map((pid) => until(() => !alive(pid), `process ${pid} to be gone`)));
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > LIMIT) throw new Error(`waited too long for ${what}`);
    await sleep(20);
  }
}

// The model files, served by a stand-in fetch. `hold` sends the first half of that file and then nothing more.
function served(o: { hold?: string; bytes?: (file: string) => Buffer | undefined } = {}) {
  const seen = { urls: [] as string[], redirects: [] as (string | undefined)[], cancelled: 0 };
  vi.stubGlobal("fetch", async (address: string | URL, init?: RequestInit) => {
    seen.urls.push(String(address));
    seen.redirects.push(init?.redirect);
    const file = FILES.find((f) => url(f.path) === String(address));
    const bytes = file && (o.bytes?.(file.path) ?? file.bytes);
    if (!file || !bytes) return new Response("not found", { status: 404 });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        if (o.hold === file.path) {
          c.enqueue(new Uint8Array(bytes.subarray(0, bytes.length / 2)));
        } else {
          c.enqueue(new Uint8Array(bytes));
          c.close();
        }
      },
      cancel() {
        seen.cancelled++;
      },
    });
    return new Response(body, { status: 200 });
  });
  return seen;
}

// A data folder, the user's home folders, an empty PATH folder and the stand-in's record, all in a folder the test
// made. The PATH variable is replaced in every spelling (Windows' is `Path`), so no test reaches the user's own.
function setup(more: Record<string, string> = {}) {
  const top = tempDir("tachi-search-install-");
  const record = path.join(top, "record.jsonl");
  const bin = path.join(top, "bin");
  mkdirSync(bin);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH")),
    PATH: bin,
    USERPROFILE: path.join(top, "user"),
    HOME: path.join(top, "user"),
    APPDATA: path.join(top, "user", "AppData", "Roaming"),
    LOCALAPPDATA: path.join(top, "user", "AppData", "Local"),
    ANTHROPIC_API_KEY: "a made-up key",
    TACHI_TEST_UV_RECORD: record,
    ...more,
  };
  const data = path.join(top, "data");
  const paths = searchPaths(data);
  const records = () =>
    existsSync(record)
      ? readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Started)
      : [];
  return { top, bin, data, paths, env, records };
}
type Setup = ReturnType<typeof setup>;

interface Started {
  as: "uv" | "python" | "sfw" | "orphan";
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  pid: number;
  ppid: number;
}

// The installer with the test's folders and environment, no graphics card, the stand-in uv and Python, and the
// made-up model.
const installed = (s: Setup, more: Partial<InstallOptions> = {}) =>
  install({ paths: s.paths, env: s.env, uv: STANDIN_UV, card: NO_CARD, launch, model: MODEL, ...more });

const readyOf = (s: Setup) => JSON.parse(readFileSync(s.paths.ready, "utf8")) as Ready;

// Every file under a folder, as paths relative to it with forward slashes; links are not followed.
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return filesUnder(path.join(dir, e.name)).map((f) => `${e.name}/${f}`);
    return e.isFile() ? [e.name] : [];
  });
}
// The real folders directly inside a folder.
const foldersIn = (dir: string) =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];

// A program for findCard's tests: Node running `code`, which records the arguments it was given in `record` (`--` so
// that Node takes them as the code's, not its own).
const program = (code: string, record?: string): Program => {
  const kept = record
    ? `require("fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(1)));`
    : "";
  return { command: process.execPath, args: ["-e", `${kept}${code}`, "--"] };
};

// The recorded list (step 10, from Hugging Face's list read on 2026-12-07): a mistyped size or a cut hash would fail
// every real install.
describe("the model's files", () => {
  it("are the 15 files of Hugging Face's list, 1,525,810,123 bytes in all, each with a SHA-256", () => {
    expect(HF_FILES).toHaveLength(15);
    expect(HF_FILES.reduce((sum, f) => sum + f.size, 0)).toBe(1_525_810_123);
    expect(new Set(HF_FILES.map((f) => f.path)).size).toBe(15);
    for (const f of HF_FILES) expect(f.sha256, f.path).toMatch(/^[0-9a-f]{64}$/);
    expect(HF_FILES.find((f) => f.path === "model.safetensors")!.size).toBe(1_488_915_288);
    expect(HF_MODEL.url("1_Pooling/config.json")).toBe(
      `https://huggingface.co/google/embeddinggemma-2/resolve/${ENCODER.revision}/1_Pooling/config.json`,
    );
  });
});

describe("findCard", () => {
  it("finds an NVIDIA card when nvidia-smi lists one, asking it for the cards' names", async () => {
    const top = tempDir("tachi-search-card-");
    const record = path.join(top, "args.json");
    const nvidia = program('console.log("NVIDIA GeForce RTX 4070")', record);
    expect(await findCard({ programs: { nvidia, adapters: null }, platform: "darwin" })).toEqual({
      nvidia: true,
      amd: false,
    });
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(["--query-gpu=name", "--format=csv,noheader"]);
  });

  it("finds none when nvidia-smi lists no card, fails, or is not there", async () => {
    for (const nvidia of [program('console.log("")'), program('console.log("x"); process.exitCode = 9'), null]) {
      expect(await findCard({ programs: { nvidia, adapters: null }, platform: "darwin" })).toEqual(NO_CARD);
    }
  });

  it("finds an AMD card on Windows when the system's list of display adapters names one", async () => {
    const amd = program('console.log("Advanced Micro Devices, Inc.\\nAMD Radeon RX 7800 XT")');
    const nvidiaOnly = program('console.log("NVIDIA\\nNVIDIA GeForce RTX 4070")');
    expect(await findCard({ programs: { nvidia: null, adapters: amd }, platform: "win32" })).toEqual({
      nvidia: false,
      amd: true,
    });
    expect(await findCard({ programs: { nvidia: null, adapters: nvidiaOnly }, platform: "win32" })).toEqual(NO_CARD);
    const failing = program('console.log("AMD Radeon RX 7800 XT"); process.exitCode = 1');
    expect(await findCard({ programs: { nvidia: null, adapters: failing }, platform: "win32" })).toEqual(NO_CARD);
  });

  it("finds an AMD card on Linux from the system's list of PCI devices: a display device of AMD's", async () => {
    const pci = tempDir("tachi-search-pci-");
    const device = (name: string, vendor: string, kind: string) => {
      mkdirSync(path.join(pci, name));
      writeFileSync(path.join(pci, name, "vendor"), `${vendor}\n`);
      writeFileSync(path.join(pci, name, "class"), `${kind}\n`);
    };
    device("0000-00-14.0", "0x1002", "0x0c0330"); // AMD's, but not a display device
    device("0000-01-00.0", "0x10de", "0x030000"); // NVIDIA's display device
    expect(await findCard({ programs: { nvidia: null, adapters: null }, platform: "linux", pci })).toEqual(NO_CARD);
    device("0000-03-00.0", "0x1002", "0x030000");
    expect(await findCard({ programs: { nvidia: null, adapters: null }, platform: "linux", pci })).toEqual({
      nvidia: false,
      amd: true,
    });
  });

  it("looks for nvidia-smi by its full path on PATH, and asks PowerShell for the adapters on Windows only", () => {
    const top = tempDir("tachi-search-card-path-");
    const file = path.join(top, process.platform === "win32" ? "nvidia-smi.exe" : "nvidia-smi");
    writeFileSync(file, "");
    chmodSync(file, 0o755);
    const win = cardPrograms({ PATH: top }, "win32");
    expect(win.nvidia).toEqual({ command: file, args: [] });
    expect(win.adapters!.command).toBe(system32("WindowsPowerShell/v1.0/powershell.exe"));
    expect(win.adapters!.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(win.adapters!.args[3]).toContain("Win32_VideoController");
    for (const platform of ["linux", "darwin"] as const) {
      expect(cardPrograms({ PATH: top }, platform).adapters).toBeNull();
    }
    expect(cardPrograms({ PATH: path.join(top, "none") }, "linux").nvidia).toBeNull();
  });
});

describe("install", () => {
  it("installs the CPU set without a card: uv's arguments, folder, env, model, question, ready file", async () => {
    const s = setup();
    const seen = served();
    const got = await installed(s);
    expect(got.is).toBe("ready");

    const [uv, python, check, ...rest] = s.records();
    expect(rest).toEqual([]);
    expect(uv!.as).toBe("uv");
    expect(uv!.args).toEqual(UV_ARGS("cpu"));
    // A folder of this attempt's own inside the CPU set's parent, holding the copied project and the environment.
    const ready = readyOf(s);
    const attempt = path.dirname(ready.env);
    expect(path.dirname(attempt)).toBe(s.paths.envParent.cpu);
    expect(ready.env).toBe(path.join(attempt, "env"));
    expect(path.resolve(uv!.cwd)).toBe(path.resolve(attempt, "project"));
    for (const [name, shipped] of [["pyproject.toml", SHIPPED.project], ["uv.lock", SHIPPED.lock]] as const) {
      expect(readFileSync(path.join(attempt, "project", name))).toEqual(readFileSync(shipped));
    }
    const expected = {
      ...uvEnv(s.paths, s.env),
      UV_PROJECT_ENVIRONMENT: ready.env,
      UV_TOOL_DIR: path.join(s.paths.root, "uv-tools"),
      UV_LINK_MODE: "copy",
    };
    for (const [name, value] of Object.entries(expected)) expect(uv!.env[name], name).toBe(value);
    for (const key of API_KEYS) expect(Object.keys(uv!.env).map((k) => k.toUpperCase())).not.toContain(key);
    expect(existsSync(s.paths.tmp)).toBe(true);

    // The model: every file at its place in this attempt's own model folder, fetched following redirects.
    expect(path.dirname(ready.model)).toBe(s.paths.modelParent);
    for (const f of FILES) expect(readFileSync(path.join(ready.model, f.path))).toEqual(f.bytes);
    expect(seen.urls).toEqual(FILES.map((f) => url(f.path)));
    expect(seen.redirects.every((r) => r === "follow")).toBe(true);

    // The question, asked once of the environment's own Python, with -I, -B (no bytecode written into search's own
    // folder: the user's "Fix it") and the search process's environment.
    expect(python!.as).toBe("python");
    expect(path.resolve(python!.file)).toBe(path.resolve(envPython(ready.env)));
    expect(python!.args.slice(0, 3)).toEqual(["-I", "-B", "-c"]);
    expect(python!.args[3]).toContain("machine()");
    expect(python!.args.slice(4)).toEqual([SHIPPED.code]);
    for (const [name, value] of Object.entries(searchEnv(s.paths, s.env))) expect(python!.env[name], name).toBe(value);
    expect(path.resolve(python!.cwd)).toBe(path.resolve(s.paths.home));
    // The check, asked the same way, of this attempt's model folder (the user's "Load and encode once"), with any
    // graphics card hidden from it; the question above sees the card.
    expect(check!.as).toBe("python");
    expect(path.resolve(check!.file)).toBe(path.resolve(envPython(ready.env)));
    expect(check!.args.slice(0, 3)).toEqual(["-I", "-B", "-c"]);
    expect(check!.args[3]).toContain("m.check(sys.argv[2])");
    expect(check!.args.slice(4)).toEqual([SHIPPED.code, ready.model]);
    const hidden = { ...searchEnv(s.paths, s.env), CUDA_VISIBLE_DEVICES: "-1" };
    for (const [name, value] of Object.entries(hidden)) expect(check!.env[name], name).toBe(value);
    expect(python!.env.CUDA_VISIBLE_DEVICES).toBe(searchEnv(s.paths, s.env).CUDA_VISIBLE_DEVICES);
    expect(path.resolve(check!.cwd)).toBe(path.resolve(s.paths.home));

    expect(ready).toEqual({
      set: "cpu",
      revision: ENCODER.revision,
      env: ready.env,
      model: ready.model,
      files: Object.fromEntries(MODEL_FILES.map((f) => [f.path, f.size])),
      machine: { device: "cpu", bfloat16: false },
    });
    expect(got).toEqual({ is: "ready", ready });
    // Nothing outside search/ in the data folder.
    expect(readdirSync(s.data)).toEqual(["search"]);
  });

  it("asks for the NVIDIA set only when a card is found", async () => {
    const s = setup();
    served();
    expect((await installed(s, { card: { nvidia: true, amd: false } })).is).toBe("ready");
    expect(s.records()[0]!.args).toEqual(UV_ARGS("nvidia"));
    const ready = readyOf(s);
    expect(ready.set).toBe("nvidia");
    expect(path.dirname(path.dirname(ready.env))).toBe(s.paths.envParent.nvidia);
    // An AMD card alone gets the CPU set.
    const t = setup();
    served();
    expect((await installed(t, { card: { nvidia: false, amd: true } })).is).toBe("ready");
    expect(t.records()[0]!.args).toEqual(UV_ARGS("cpu"));
  });

  // So the service can say the AMD line when /index sets search up (the step 20 review, the user's choice).
  it("tells the caller the cards it installs for, once, and nothing when search is installed already", async () => {
    const s = setup();
    served();
    const told: Card[] = [];
    expect((await installed(s, { card: { nvidia: false, amd: true }, onCard: (c) => told.push(c) })).is).toBe("ready");
    expect(told).toEqual([{ nvidia: false, amd: true }]);
    expect((await installed(s, { card: { nvidia: false, amd: true }, onCard: (c) => told.push(c) })).is).toBe("ready");
    expect(told).toHaveLength(1);
  });

  it("records what the environment's Python says this machine can run", async () => {
    const s = setup({ TACHI_TEST_SEARCH_MACHINE: '{"device": "cuda", "bfloat16": true}' });
    served();
    expect((await installed(s)).is).toBe("ready");
    expect(readyOf(s).machine).toEqual({ device: "cuda", bfloat16: true });
  });

  // One install a test (here and below): each is a second or more, and ten in one test passed CI's 15 s limit (CI run
  // 47960893726; the user's choice).
  it.each([
    { TACHI_TEST_SEARCH_PROBE_FAIL: "ModuleNotFoundError: No module named 'torch'" } as Record<string, string>,
    { TACHI_TEST_SEARCH_MACHINE: '{"device": "a made-up device", "bfloat16": false}' },
    { TACHI_TEST_SEARCH_MACHINE: "not JSON" },
  ].map((more) => [JSON.stringify(more), more] as const))(
    "fails with no ready file when the question fails, or its answer is not what it should be: %s",
    async (_, more) => {
      const s = setup(more);
      served();
      const got = await installed(s);
      expect(got.is, JSON.stringify(more)).toBe("failed");
      expect(existsSync(s.paths.ready)).toBe(false);
    },
  );

  it("says why when asking the environment what this machine can run fails", async () => {
    const s = setup({ TACHI_TEST_SEARCH_PROBE_FAIL: "ModuleNotFoundError: No module named 'torch'" });
    served();
    expect(await installed(s)).toEqual({
      is: "failed",
      reason: "asking the environment what this machine can run failed: ModuleNotFoundError: No module named 'torch'",
    });
  });

  // The user's "Load and encode once", after the review of the model-load fix: the model is loaded from the real model
  // files as search loads it, on the processor, and one question encoded; the ids its encode made must start with
  // <bos> (2) and end with <eos> (1), and the vector must have the width the model names and the length 1.
  const sample = (ids: unknown, width: unknown, dimension: unknown, length: unknown) =>
    JSON.stringify({ ids, width, dimension, length });

  it("fails with no ready file when the model cannot be loaded or encoded on the processor", async () => {
    const failure =
      "ValueError: Could not load any image processor class for C:/a made-up folder. Missing optional dependencies: " +
      "torchvision, Pillow.";
    const s = setup({ TACHI_TEST_SEARCH_CHECK_FAIL: `Traceback (most recent call last):\n${failure}` });
    served();
    expect(await installed(s)).toEqual({
      is: "failed",
      reason: `checking the model on the processor failed: ${failure}`,
    });
    expect(existsSync(s.paths.ready)).toBe(false);
  });

  it.each([
    '"2 100 1"',
    "not JSON",
    "[2, 100, 1]",
    "NaN",
    '{"ids": [2, 100, 1]}',
    sample([2, "100", 1], 768, 768, 1),
    sample([2, 100, 1], "768", 768, 1),
    sample([2, 100, 1], 768, 0, 1),
    sample([2, 100, 1], 768, 768, "1"),
    '{"ids": [2, 100, 1], "width": 768, "dimension": 768, "length": NaN}',
  ])("fails with no ready file when the check's answer is not understood: %s", async (answer) => {
    const s = setup({ TACHI_TEST_SEARCH_CHECK: answer });
    served();
    expect(await installed(s), answer).toEqual({
      is: "failed",
      reason: "the answer from checking the model was not understood",
    });
    expect(existsSync(s.paths.ready)).toBe(false);
  });

  it.each([[100, 1], [2, 100], [100], [], [2, 100, 1, 0]].map((ids) => [JSON.stringify(ids), ids] as const))(
    "fails with no ready file when the ids its encode made leave out the start or end marker: %s",
    async (_, ids) => {
      const s = setup({ TACHI_TEST_SEARCH_CHECK: sample(ids, 768, 768, 1) });
      served();
      expect(await installed(s), JSON.stringify(ids)).toEqual({
        is: "failed",
        reason: "the model's text converter did not add its start and end markers",
      });
      expect(existsSync(s.paths.ready)).toBe(false);
    },
  );

  it("fails with no ready file when the vector is not the width the model names", async () => {
    const s = setup({ TACHI_TEST_SEARCH_CHECK: sample([2, 100, 1], 767, 768, 1) });
    served();
    expect(await installed(s)).toEqual({
      is: "failed",
      reason: "the model gave a vector of 767 numbers where it names 768",
    });
    expect(existsSync(s.paths.ready)).toBe(false);
  });

  it.each([1.01, 0.5, 0, 1.0002, 0.9998])("fails with no ready file when the vector is not of length 1: %s", async (length) => {
    const s = setup({ TACHI_TEST_SEARCH_CHECK: sample([2, 100, 1], 768, 768, length) });
    served();
    expect(await installed(s), String(length)).toEqual({
      is: "failed",
      reason: `the model's vector was not scaled to length 1 (its length was ${length})`,
    });
    expect(existsSync(s.paths.ready)).toBe(false);
  });

  it.each([1.0000000107740814, 1.00009, 0.99991])("takes float32's rounding of a vector's length 1: %s", async (length) => {
    const s = setup({ TACHI_TEST_SEARCH_CHECK: sample([2, 100, 1], 768, 768, length) });
    served();
    expect((await installed(s)).is, String(length)).toBe("ready");
  });

  // The user's "Clear it after install": search's own uv cache (UV_CACHE_DIR, under search's folder) goes once the
  // install is ready, and stays after a failed one so a retry fetches nothing again.
  it("removes search's own uv cache after an install, without following a link in it", async () => {
    const s = setup();
    served();
    const outside = path.join(s.top, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "kept.txt"), "not search's\n");
    mkdirSync(path.join(s.paths.uvCache, "wheels-v7", "a-wheel"), { recursive: true });
    writeFileSync(path.join(s.paths.uvCache, "wheels-v7", "a-wheel", "a.txt"), "cached\n");
    symlinkSync(outside, path.join(s.paths.uvCache, "wheels-v7", "a-link"), "junction");
    // One left by a removal that was cut off goes too.
    const half = `${s.paths.uvCache}.0a1b2c.removing`;
    mkdirSync(path.join(half, "archive-v0"), { recursive: true });
    writeFileSync(path.join(half, "archive-v0", "b.txt"), "cached\n");
    // A folder of another name beside it stays.
    const other = path.join(s.paths.root, "uv-cache-not-ours");
    mkdirSync(other);

    expect((await installed(s)).is).toBe("ready");
    expect(existsSync(s.paths.uvCache)).toBe(false);
    expect(existsSync(half)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(readFileSync(path.join(outside, "kept.txt"), "utf8")).toBe("not search's\n");
    expect(readdirSync(s.paths.root).filter((n) => n.startsWith("uv-cache."))).toEqual([]);
  });

  it.each(([
    { TACHI_TEST_SEARCH_CHECK_FAIL: "ValueError: a made-up failure" },
    { TACHI_TEST_SEARCH_PROBE_FAIL: "ModuleNotFoundError: No module named 'torch'" },
    { TACHI_TEST_UV_FAIL: "error: a made-up failure" },
  ] as Record<string, string>[]).map((more) => [JSON.stringify(more), more] as const))(
    "keeps search's own uv cache after a failed install: %s",
    async (_, more) => {
      const s = setup(more);
      served();
      mkdirSync(path.join(s.paths.uvCache, "wheels-v7"), { recursive: true });
      writeFileSync(path.join(s.paths.uvCache, "wheels-v7", "a.txt"), "cached\n");
      expect((await installed(s)).is, JSON.stringify(more)).toBe("failed");
      expect(readFileSync(path.join(s.paths.uvCache, "wheels-v7", "a.txt"), "utf8")).toBe("cached\n");
    },
  );

  it("puts sfw in front of uv when given so: sfw's record holds uv and the same arguments", async () => {
    const s = setup();
    served();
    const uv = { command: process.execPath, args: [STANDIN, "--sfw", process.execPath, STANDIN] };
    expect((await installed(s, { uv })).is).toBe("ready");
    const [sfw, ran] = s.records();
    expect(sfw!.as).toBe("sfw");
    expect(sfw!.args).toEqual([process.execPath, STANDIN, ...UV_ARGS("cpu")]);
    expect(ran!.as).toBe("uv");
    expect(ran!.args).toEqual(UV_ARGS("cpu"));
  });

  // The flag is what the stand-in checks, as the real uv refuses the lock without it (release 11 step 1): so an
  // installer that left it out would fail every test above.
  it("has a stand-in uv that refuses the lock without --exclude-newer \"7 days\", as the real one does", () => {
    const top = tempDir("tachi-search-uv-");
    const env = { ...process.env, UV_PROJECT_ENVIRONMENT: path.join(top, "env"), TACHI_TEST_UV_RECORD: "" };
    const without = spawnSync(process.execPath, [STANDIN, "sync", "--locked", "--extra", "cpu"], { env });
    expect(without.status).toBe(1);
    expect(String(without.stderr)).toContain("needs to be updated, but `--locked` was provided");
    expect(existsSync(path.join(top, "env"))).toBe(false);
    const other = spawnSync(process.execPath, [STANDIN, ...UV_ARGS("cpu").map((a) => (a === "7 days" ? "1 day" : a))], {
      env,
    });
    expect(other.status).toBe(1);
    expect(spawnSync(process.execPath, [STANDIN, ...UV_ARGS("cpu")], { env }).status).toBe(0);
  });

  it.runIf(process.platform === "win32")("runs uv through an npm-installed sfw.cmd, arguments exact", async () => {
    const s = setup();
    served();
    const dir = path.join(s.top, "with space & caret^ (and) brackets");
    mkdirSync(dir);
    const sfw = path.join(dir, "sfw.cmd");
    writeFileSync(sfw, `@"${process.execPath}" "${STANDIN}" --sfw %*\r\n`);
    expect((await installed(s, { uv: { command: sfw, args: [process.execPath, STANDIN] } })).is).toBe("ready");
    const [first, ran] = s.records();
    expect(first!.as).toBe("sfw");
    expect(first!.args).toEqual([process.execPath, STANDIN, ...UV_ARGS("cpu")]);
    expect(ran!.args).toEqual(UV_ARGS("cpu"));
  });

  it("reports uv missing, and makes nothing", async () => {
    const s = setup();
    const empty = path.join(s.top, "no-programs");
    mkdirSync(empty);
    const seen = served();
    // No uv given: the installer looks for one on PATH, as memory's does (Q11 (a), Q12 (a)).
    const got = await install({ paths: s.paths, env: { ...s.env, PATH: empty }, card: NO_CARD, launch, model: MODEL });
    expect(got).toEqual({ is: "no uv" });
    expect(existsSync(s.data)).toBe(false);
    expect(seen.urls).toEqual([]);
  });

  it("fails on a model file that does not match its hash, and leaves no copy of it", async () => {
    const s = setup();
    served();
    const other = sha256(Buffer.from("x"));
    const wrong = MODEL_FILES.map((f) => (f.path === "model.safetensors" ? { ...f, sha256: other } : f));
    expect(await installed(s, { model: { url, files: wrong } })).toEqual({ is: "model hash" });
    expect(existsSync(s.paths.ready)).toBe(false);
    for (const folder of foldersIn(s.paths.modelParent)) {
      const left = filesUnder(path.join(s.paths.modelParent, folder));
      expect(left.filter((f) => f.startsWith("model.safetensors"))).toEqual([]);
    }
  });

  it("fails with that as the reason when uv leaves no Python in the environment", async () => {
    const s = setup({ TACHI_TEST_UV_NO_PYTHON: "1" });
    const seen = served();
    const got = await installed(s);
    expect(got.is).toBe("failed");
    const [attempt] = foldersIn(s.paths.envParent.cpu);
    expect((got as { reason: string }).reason).toContain(envPython(path.join(s.paths.envParent.cpu, attempt!, "env")));
    expect(existsSync(s.paths.ready)).toBe(false);
    expect(seen.urls).toEqual([]);
  });

  it("fails with uv's own last line when uv fails", async () => {
    const s = setup({ TACHI_TEST_UV_FAIL: "error: a made-up failure\n  Caused by: a made-up cause\n" });
    served();
    expect(await installed(s)).toEqual({ is: "failed", reason: "Caused by: a made-up cause" });
    expect(existsSync(s.paths.ready)).toBe(false);
  });

  it("uses a ready install as it is: nothing is run or fetched", async () => {
    const s = setup();
    served();
    const first = await installed(s);
    const seen = served();
    const before = s.records().length;
    expect(await installed(s)).toEqual(first);
    expect(s.records()).toHaveLength(before);
    expect(seen.urls).toEqual([]);
  });

  it("starts no install while another window holds the install lock", async () => {
    const s = setup();
    const seen = served();
    mkdirSync(s.paths.root, { recursive: true });
    const held = tryLock(s.paths.root, "install");
    expect(held).not.toBeNull();
    locks.push(held!);
    expect(await installed(s)).toEqual({ is: "another window is installing" });
    expect(s.records()).toEqual([]);
    expect(seen.urls).toEqual([]);
  });

  it("leaves no ready file after a stop, and the next install works in a new folder", async () => {
    const s = setup();
    served();
    const stop = new AbortController();
    const env = { ...s.env, TACHI_TEST_UV_HOLD: path.join(s.top, "never-made") };
    const done = installed(s, { env, signal: stop.signal });
    await until(() => s.records().length === 1, "uv to start");
    pids.push(s.records()[0]!.pid);
    const first = path.dirname(s.records()[0]!.env.UV_PROJECT_ENVIRONMENT!);
    stop.abort();
    expect(await done).toEqual({ is: "stopped" });
    expect(existsSync(s.paths.ready)).toBe(false);

    expect((await installed(s)).is).toBe("ready");
    const attempt = path.dirname(readyOf(s).env);
    expect(attempt).not.toBe(first);
    // The cut-off attempt's folder was a leftover, and is gone.
    expect(existsSync(first)).toBe(false);
  });

  it("answers a stop, and lets the lock go, only once the child has ended", async () => {
    const s = setup();
    served();
    const before = running.size;
    const stop = new AbortController();
    let ended = false;
    // The child is ended a moment after the stop, as one that takes a moment to go.
    const kill = (child: Parameters<typeof killTree>[0]) => {
      setTimeout(() => {
        ended = true;
        killTree(child);
      }, 300);
    };
    let settled = false;
    const env = { ...s.env, TACHI_TEST_UV_HOLD: path.join(s.top, "never-made") };
    const done = installed(s, { env, signal: stop.signal, kill }).finally(() => (settled = true));
    await until(() => s.records().length === 1, "uv to start");
    const uv = s.records()[0]!;
    pids.push(uv.pid);
    stop.abort();
    await sleep(100);
    expect(ended).toBe(false);
    expect(settled).toBe(false);
    expect(alive(uv.pid)).toBe(true);
    // Another install meanwhile is told so.
    expect(await installed(s)).toEqual({ is: "another window is installing" });
    expect(await done).toEqual({ is: "stopped" });
    expect(ended).toBe(true);
    expect(alive(uv.pid)).toBe(false);
    expect(running.size).toBe(before);
    const lock = tryLock(s.paths.root, "install");
    expect(lock).not.toBeNull();
    lock!.release();
  });

  it("keeps a process a wrapper left running out of the installed folders", async () => {
    const s = setup();
    served();
    const end = path.join(s.top, "orphan-may-end");
    const first = await installed(s, { env: { ...s.env, TACHI_TEST_UV_ORPHAN: end } });
    expect(first).toEqual({ is: "failed", reason: "error: a made-up failure, with a process left running" });
    await until(() => s.records().some((r) => r.as === "orphan"), "the orphan to start");
    const orphan = s.records().find((r) => r.as === "orphan")!;
    pids.push(orphan.pid);
    const written = orphan.args[0]!;
    await until(() => filesUnder(written).length > 0, "the orphan to write");

    expect((await installed(s)).is).toBe("ready");
    const ready = readyOf(s);
    expect(path.dirname(ready.env)).not.toBe(path.dirname(written));
    // The orphan goes on writing after the install has ended.
    const count = () => (existsSync(written) ? filesUnder(written).length : 0);
    const now = count();
    await until(() => count() > now + 3, "the orphan to write after the install");
    expect(alive(orphan.pid)).toBe(true);
    for (const folder of [ready.env, ready.model]) {
      expect(filesUnder(folder).filter((f) => path.basename(f).startsWith("late-"))).toEqual([]);
    }
    writeFileSync(end, "");
  });

  it("stops while a model file downloads: the download is ended and no part file is left", async () => {
    const s = setup();
    const seen = served({ hold: "model.safetensors" });
    const before = running.size;
    const stop = new AbortController();
    const done = installed(s, { signal: stop.signal });
    await until(() => seen.urls.includes(url("model.safetensors")), "the download to start");
    await sleep(50);
    stop.abort();
    expect(await done).toEqual({ is: "stopped" });
    await until(() => seen.cancelled === 1, "the download to be ended");
    expect(existsSync(s.paths.ready)).toBe(false);
    expect(running.size).toBe(before);
    for (const folder of foldersIn(s.paths.modelParent)) {
      expect(filesUnder(path.join(s.paths.modelParent, folder)).filter((f) => f.includes("model.safetensors"))).toEqual(
        [],
      );
    }
  });

  it("removes leftover folders without following a junction, and other locks' environments", async () => {
    const s = setup();
    served();
    const target = path.join(s.top, "outside");
    mkdirSync(target);
    writeFileSync(path.join(target, "kept.txt"), "not search's\n");
    const left = [
      path.join(s.paths.envParent.cpu, "left01"),
      path.join(s.paths.envParent.nvidia, "left02"),
      path.join(s.paths.modelParent, "left03"),
      path.join(s.paths.root, "env", "0123456789ab", "cpu", "left04"),
    ];
    for (const dir of left) {
      mkdirSync(path.join(dir, "inner"), { recursive: true });
      writeFileSync(path.join(dir, "inner", "file.txt"), "left over\n");
    }
    // A junction on Windows needs no special rights; elsewhere it is an ordinary symlink.
    const link = path.join(s.paths.envParent.cpu, "a-link");
    symlinkSync(target, link, "junction");
    symlinkSync(target, path.join(left[0]!, "inner", "a-link"), "junction");

    expect((await installed(s)).is).toBe("ready");
    for (const dir of left) expect(existsSync(dir), dir).toBe(false);
    expect(existsSync(path.join(s.paths.root, "env", "0123456789ab"))).toBe(false);
    expect(readFileSync(path.join(target, "kept.txt"), "utf8")).toBe("not search's\n");
    const ready = readyOf(s);
    expect(foldersIn(s.paths.envParent.cpu)).toEqual([path.basename(path.dirname(ready.env))]);
    expect(foldersIn(s.paths.modelParent)).toEqual([path.basename(ready.model)]);
  });

  it.runIf(process.platform === "win32")("leaves a leftover folder that is in use as it is", async () => {
    const s = setup();
    served();
    const busy = path.join(s.paths.envParent.cpu, "busy01");
    mkdirSync(path.join(busy, "Lib"), { recursive: true });
    writeFileSync(path.join(busy, "Lib", "a.txt"), "a\n");
    writeFileSync(path.join(busy, "held.txt"), "held\n");
    // A half-removed leftover from an earlier clean-up gets the same check (the step 10 review's point 3).
    const half = path.join(s.paths.envParent.cpu, "busy02.0a1b2c.removing");
    mkdirSync(path.join(half, "Lib"), { recursive: true });
    writeFileSync(path.join(half, "Lib", "b.txt"), "b\n");
    writeFileSync(path.join(half, "held.txt"), "held\n");
    const fds = [openSync(path.join(busy, "held.txt"), "r"), openSync(path.join(half, "held.txt"), "r")];
    try {
      expect((await installed(s)).is).toBe("ready");
      expect(readFileSync(path.join(busy, "Lib", "a.txt"), "utf8")).toBe("a\n");
      expect(readFileSync(path.join(busy, "held.txt"), "utf8")).toBe("held\n");
      expect(readFileSync(path.join(half, "Lib", "b.txt"), "utf8")).toBe("b\n");
    } finally {
      for (const fd of fds) closeSync(fd);
    }
  });
});

// The step 10 review: a folder a running search process uses is marked, and the clean-up never removes a marked
// folder, on every system (point 1); old model revisions go as old lock hashes' environments do (point 2); a
// half-removed leftover gets the same check (point 3); a stray temporary ready file is removed (point 4).
describe("the clean-up and the in-use marks", () => {
  // A made-up install's two folders, made on disk, for marks on folders no install made.
  function folders(env: string, model: string): Ready {
    mkdirSync(env, { recursive: true });
    mkdirSync(model, { recursive: true });
    writeFileSync(path.join(env, "a.txt"), "a\n");
    writeFileSync(path.join(model, "b.txt"), "b\n");
    return { set: "cpu", revision: ENCODER.revision, env, model, files: {}, machine: NO_CARD as never };
  }

  it("keeps the folders a running process has marked, on every system, and removes them once it lets go", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const first = readyOf(s);
    const mark = await markInUse(s.paths, first);
    expect(mark).not.toBeNull();
    expect(markNotReady(s.paths)).toBe(true);
    expect((await installed(s)).is).toBe("ready");
    const second = readyOf(s);
    expect(second.model).not.toBe(first.model);
    // Nothing is open in them, so only the mark keeps them, on Windows too.
    expect(readFileSync(path.join(first.model, "config.json"))).toEqual(FILES[0]!.bytes);
    expect(existsSync(envPython(first.env))).toBe(true);

    mark!.release();
    expect(markNotReady(s.paths)).toBe(true);
    expect((await installed(s)).is).toBe("ready");
    for (const gone of [path.dirname(first.env), first.model, path.dirname(second.env), second.model]) {
      expect(existsSync(gone), gone).toBe(false);
    }
  });

  it("marks only while no clean-up is checking, and gives null when the folders are gone", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const ready = readyOf(s);
    // The clean-up's moment: it holds the marks' own lock while it checks and renames.
    mkdirSync(path.join(s.paths.root, "in-use"), { recursive: true });
    const gate = tryLock(path.join(s.paths.root, "in-use"), "use");
    expect(gate).not.toBeNull();
    let marked = false;
    const asked = markInUse(s.paths, ready).then((m) => {
      marked = true;
      return m;
    });
    await sleep(700);
    expect(marked).toBe(false);
    gate!.release();
    const mark = await asked;
    expect(mark).not.toBeNull();
    mark!.release();

    rmSync(ready.model, { recursive: true });
    expect(await markInUse(s.paths, ready)).toBeNull();
    const stop = new AbortController();
    const held = tryLock(path.join(s.paths.root, "in-use"), "use");
    locks.push(held!);
    const cut = markInUse(s.paths, readyOf(s), stop.signal);
    stop.abort();
    expect(await cut).toBeNull();
  });

  it("removes old model revisions' folders and old lock hashes' environments unless one is marked", async () => {
    const s = setup();
    served();
    const model = path.join(s.paths.root, "model");
    const env = path.join(s.paths.root, "env");
    const other = "1".repeat(40);
    const marked = "2".repeat(40);
    folders(path.join(env, "0123456789ab", "cpu", "old001", "env"), path.join(model, other, "old002"));
    const kept = folders(path.join(env, "ba9876543210", "nvidia", "old003", "env"), path.join(model, marked, "old004"));
    const mark = await markInUse(s.paths, kept);
    expect(mark).not.toBeNull();
    try {
      expect((await installed(s)).is).toBe("ready");
      expect(existsSync(path.join(env, "0123456789ab"))).toBe(false);
      expect(existsSync(path.join(model, other))).toBe(false);
      expect(readFileSync(path.join(kept.env, "a.txt"), "utf8")).toBe("a\n");
      expect(readFileSync(path.join(kept.model, "b.txt"), "utf8")).toBe("b\n");
      expect(foldersIn(model).sort()).toEqual([ENCODER.revision, marked].sort());
    } finally {
      mark!.release();
    }
  });

  it("checks a half-removed leftover's marks before removing it", async () => {
    const s = setup();
    served();
    const parent = s.paths.envParent.cpu;
    const free = folders(path.join(parent, "free01", "env"), path.join(s.paths.modelParent, "free02"));
    const used = folders(path.join(parent, "used01", "env"), path.join(s.paths.modelParent, "used02"));
    const mark = await markInUse(s.paths, used);
    // Both were renamed by an earlier clean-up that was cut off before it removed them.
    const halves = [
      [path.dirname(free.env), `${path.dirname(free.env)}.0a1b2c.removing`],
      [path.dirname(used.env), `${path.dirname(used.env)}.0a1b2c.removing`],
    ] as const;
    for (const [from, to] of halves) renameSync(from, to);
    try {
      expect((await installed(s)).is).toBe("ready");
      expect(existsSync(halves[0][1])).toBe(false);
      expect(readFileSync(path.join(halves[1][1], "env", "a.txt"), "utf8")).toBe("a\n");
    } finally {
      mark!.release();
    }
  });

  it("removes a stray temporary ready file of the installer's own form, and nothing else", async () => {
    const s = setup();
    served();
    mkdirSync(s.paths.root, { recursive: true });
    const stray = `${s.paths.ready}.Ab3dE9.tmp`;
    const others = [
      `${s.paths.ready}.tmp`,
      `${s.paths.ready}.Ab3dE.tmp`,
      path.join(s.paths.root, "other.json.Ab3dE9.tmp"),
    ];
    for (const file of [stray, ...others]) writeFileSync(file, "{}\n");
    const folder = `${s.paths.ready}.Zz9yY8.tmp`;
    mkdirSync(folder);
    expect((await installed(s)).is).toBe("ready");
    expect(existsSync(stray)).toBe(false);
    for (const file of [...others, folder]) expect(existsSync(file), file).toBe(true);
  });

  // The step 10 re-check: no mark is ever made outside <search>/in-use/, so a ready file naming folders outside
  // search's own folder is not ready.
  // Every folder and file under a folder, as paths relative to it with forward slashes; links are not followed.
  function entriesUnder(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? [`${e.name}/`, ...entriesUnder(path.join(dir, e.name)).map((f) => `${e.name}/${f}`)] : [e.name],
    );
  }

  it("treats a copied data folder's ready file, naming the first one's folders, as not ready", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const copy = path.join(s.top, "data-copy");
    cpSync(s.data, copy, { recursive: true });
    const paths = searchPaths(copy);
    const ready = JSON.parse(readFileSync(paths.ready, "utf8")) as Ready;
    expect(ready).toEqual(readyOf(s));
    const before = entriesUnder(s.top);
    expect(isInstalled(paths)).toBeNull();
    expect(await markInUse(paths, ready)).toBeNull();
    expect(entriesUnder(s.top)).toEqual(before);
  });

  it("is not fooled by a folder beside search's own whose name starts the same", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const ready = readyOf(s);
    const sibling = `${s.paths.root}2`;
    const moved = (folder: string) => path.join(sibling, path.relative(s.paths.root, folder));
    cpSync(path.dirname(ready.env), moved(path.dirname(ready.env)), { recursive: true });
    cpSync(ready.model, moved(ready.model), { recursive: true });
    const beside = { ...ready, env: moved(ready.env), model: moved(ready.model) };
    writeFileSync(s.paths.ready, JSON.stringify(beside));
    const before = entriesUnder(s.top);
    expect(isInstalled(s.paths)).toBeNull();
    expect(await markInUse(s.paths, beside)).toBeNull();
    expect(entriesUnder(s.top)).toEqual(before);
  });

  it.runIf(process.platform === "win32")("on Windows, takes its folders in any case, not in \\\\?\\ form", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const ready = readyOf(s);
    const upper = { ...ready, env: ready.env.toUpperCase(), model: ready.model.toUpperCase() };
    writeFileSync(s.paths.ready, JSON.stringify(upper));
    expect(isInstalled(s.paths)).toEqual(upper);
    const long = { ...ready, env: `\\\\?\\${ready.env}`, model: `\\\\?\\${ready.model}` };
    writeFileSync(s.paths.ready, JSON.stringify(long));
    const before = entriesUnder(s.top);
    expect(isInstalled(s.paths)).toBeNull();
    expect(await markInUse(s.paths, long)).toBeNull();
    expect(entriesUnder(s.top)).toEqual(before);
  });
});

describe("isInstalled and markNotReady", () => {
  it("say installed only with the ready file, the Python it names, and every model file at its size", async () => {
    const s = setup();
    served();
    expect(isInstalled(s.paths)).toBeNull();
    expect((await installed(s)).is).toBe("ready");
    const ready = readyOf(s);
    expect(isInstalled(s.paths)).toEqual(ready);

    const weights = path.join(ready.model, "model.safetensors");
    const bytes = readFileSync(weights);
    writeFileSync(weights, Buffer.concat([bytes, Buffer.from("x")]));
    expect(isInstalled(s.paths)).toBeNull();
    rmSync(weights);
    expect(isInstalled(s.paths)).toBeNull();
    writeFileSync(weights, bytes);
    expect(isInstalled(s.paths)).toEqual(ready);

    const python = envPython(ready.env);
    const script = readFileSync(python);
    rmSync(python);
    expect(isInstalled(s.paths)).toBeNull();
    writeFileSync(python, script);
    writeFileSync(s.paths.ready, "not JSON");
    expect(isInstalled(s.paths)).toBeNull();
  });

  // Codex review, point 1: isInstalled runs at every launch, -p included, so a file it may not look at counts as not
  // installed, as a missing one does, and the launch goes on.
  it("say not installed, without throwing, when the Python or a model file cannot be looked at", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const ready = readyOf(s);
    refused.set(envPython(ready.env), "EACCES");
    expect(isInstalled(s.paths)).toBeNull();
    refused.clear();
    refused.set(path.join(ready.model, "model.safetensors"), "EPERM");
    expect(isInstalled(s.paths)).toBeNull();
    refused.clear();
    expect(isInstalled(s.paths)).toEqual(ready);
  });

  it("after mark not ready, the next install keeps files whose hashes match, downloads the damaged one", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const old = readyOf(s);
    // Damage that keeps the size, as the launch's check cannot see it.
    const weights = path.join(old.model, "model.safetensors");
    const bytes = readFileSync(weights);
    bytes[0] = bytes[0]! ^ 0xff;
    writeFileSync(weights, bytes);
    expect(isInstalled(s.paths)).toEqual(old);

    expect(markNotReady(s.paths)).toBe(true);
    expect(existsSync(s.paths.ready)).toBe(false);
    const seen = served();
    expect((await installed(s)).is).toBe("ready");
    expect(seen.urls).toEqual([url("model.safetensors")]);
    const ready = readyOf(s);
    expect(ready.model).not.toBe(old.model);
    for (const f of FILES) expect(readFileSync(path.join(ready.model, f.path))).toEqual(f.bytes);
    // The earlier install's folders were leftovers, and are gone.
    expect(existsSync(old.model)).toBe(false);
    expect(existsSync(path.dirname(old.env))).toBe(false);
  });

  // Codex fourth review, point 2: another window's process, started from an install since replaced, fails late.
  it("leaves a newer install's ready file in place when the install that failed was an older one", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const old = readyOf(s);
    expect(markNotReady(s.paths, old)).toBe(true);
    expect(existsSync(s.paths.ready)).toBe(false);
    expect((await installed(s)).is).toBe("ready");
    const now = readyOf(s);
    expect(now.model).not.toBe(old.model);
    expect(markNotReady(s.paths, old)).toBe(true);
    expect(readyOf(s)).toEqual(now);
    expect(isInstalled(s.paths)).toEqual(now);
  });

  it("does not mark not ready while another window holds the install lock", async () => {
    const s = setup();
    served();
    expect((await installed(s)).is).toBe("ready");
    const held = tryLock(s.paths.root, "install");
    locks.push(held!);
    expect(markNotReady(s.paths)).toBe(false);
    expect(existsSync(s.paths.ready)).toBe(true);
  });
});
