import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { privateDir } from "../auth/private.js";
import { commandEnv, onPath, system32 } from "../exec/env.js";
import { collect, killTree, running } from "../exec/local.js";
import { own, uvEnv } from "../memory/env.js";
import { type Program, said, started, uvProgram } from "../memory/install.js";
import { type OsLock, tryLock } from "../memory/oslock.js";
import { ENCODER, type InstallSet, newAttempt, type SearchPaths } from "./paths.js";
import { SHIPPED } from "./shipped.js";

// Search's installer (release 11 plan, step 10), modelled on memory's (src/memory/install.ts). Under the install lock
// in search's own folder it finds the graphics card and picks the NVIDIA or CPU set, installs the shipped lock with uv
// into a folder of this attempt's own, puts the model's files in a folder of this attempt's own, each kept only if its
// SHA-256 is the recorded one, asks the environment's own Python what this machine can run, loads the model with it
// on the processor and encodes one question, and only then writes the ready file, which names those two folders (plan
// 2b items 31 and 33), and removes search's own uv cache. A folder the ready file does not name is never
// used, so a uv that outlives a stopped Tachikoma, or its sfw wrapper, can only write where nobody looks. What it
// answers is for its caller, which words it (src/search/words.ts); none of it is shown as it is.

// The Python the environment is built with (plan 2b item 6, as memory's).
const PYTHON = "3.13";
// The cooldown search/uv.lock records (the user's Q4 (iii): no package released in the last 7 days). Under
// UV_NO_CONFIG=1, which uvEnv sets, uv takes it only from the command line, and refuses the lock without it: "the
// lockfile needs to be updated" (release 11 step 1, runs A and E).
const EXCLUDE_NEWER = "7 days";

export interface ModelFile {
  // Its place in the model's folder, with forward slashes, as Hugging Face names it.
  path: string;
  size: number;
  sha256: string;
}

// The model's 15 files at the pinned revision (the design, "Measured" 1: 1,526 MB in all), from Hugging Face's list
// read on 2026-12-07 from its public API (/api/models/google/embeddinggemma-2/tree/<revision>, release 11 step 10):
// every size from that list; the SHA-256 of the three large files from that list too, and of the twelve small ones
// computed from one download that day, each of which matched the git object id the list gives (the user's Q5: all 15
// are checked).
export const MODEL_FILES: ModelFile[] = [
  { path: ".gitattributes", size: 1_301, sha256: "bcdccfaa66bc1240c7192dbd374cfb39b695bb1d8ff6b7ce0113aa5e9ac21a44" },
  {
    path: "1_Pooling/config.json",
    size: 90,
    sha256: "8759bdf7c77efc7df7723f64856a593c8943b71ee38baf2a88771fbaf78438f9",
  },
  {
    path: "2_Normalize/config.json",
    size: 97,
    sha256: "cdb09dfca347a56aa2d691744e38d5ad3c7cbc2834e7181272b9a15328b82524",
  },
  { path: "README.md", size: 21_730, sha256: "b677a0ee2818c36f091b65fd3d9b4baea9f04d53b02b49cae916c74bf9682037" },
  {
    path: "chat_template.jinja",
    size: 1_016,
    sha256: "4b852efc0b9960283e735363331e6f325b33bc74bdbaa076f595bc4e9b94d85e",
  },
  { path: "config.json", size: 4_455, sha256: "b8f1e9931b57fbc054acdb445c41765d55b0074c58d145fa82839941ad1b5bb3" },
  {
    path: "config_sentence_transformers.json",
    size: 1_565,
    sha256: "031e56a498d33c349ab489a21885bcfe25b4fcba841149dc99e1e90d4a7c28f5",
  },
  {
    path: "model.safetensors",
    size: 1_488_915_288,
    sha256: "197a32965d4b1105faf060417baa899e193fb73cd401f42ec9295234d5553d79",
  },
  { path: "modules.json", size: 413, sha256: "3d02572a0455b832de67fb8e63a54981bc7e8b46e337c95e917bd8122a533bfd" },
  {
    path: "preprocessor_config.json",
    size: 511,
    sha256: "ea2ae257e901064abdd98dceb19f2b0da06af600bed15e0f99f5c85c37ee9d78",
  },
  {
    path: "processor_config.json",
    size: 1_788,
    sha256: "168f6a08522f3ce5dea596d94d003af2fd691742d4f41fe1f9d8cce76bfbf69c",
  },
  {
    path: "sentence_bert_config.json",
    size: 747,
    sha256: "b1bcd9f2dce3ae863b359e87d0710b5dbc3314a59ecb4e2f97c7778fc8e4b228",
  },
  {
    path: "tokenizer.json",
    size: 32_170_510,
    sha256: "4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4",
  },
  {
    path: "tokenizer.model",
    size: 4_689_013,
    sha256: "e594c8a90eb08d8bda498ff4747977dc827ae0c3c56b5c0d41a605a22d02ef03",
  },
  {
    path: "tokenizer_config.json",
    size: 1_599,
    sha256: "17bd5d6e9364ca49a534e1502076593317c298d4a663623091ed45388f004874",
  },
];

// Where each file is fetched: Hugging Face's address for a file at a revision. It answers with a redirect (to its own
// /api/resolve-cache/ for a small file, to its storage server, us.aws.cdn.hf.co when step 10 fetched them, for a large
// one), so redirects are followed; the hash check is what makes that safe (plan, step 10).
export const MODEL = {
  url: (file: string) => `https://huggingface.co/${ENCODER.model}/resolve/${ENCODER.revision}/${file}`,
  files: MODEL_FILES,
};

// What PyTorch reports this machine runs (search/code_search.py, machine(); plan 2b item 31).
export interface Machine {
  device: "cuda" | "mps" | "cpu";
  bfloat16: boolean;
}

// The ready file (paths.ts, `ready`): the set, the model's revision, the environment folder and the model folder of
// the install, each model file's size from Hugging Face's list, and what the environment's Python answered.
export interface Ready {
  set: InstallSet;
  revision: string;
  env: string;
  model: string;
  files: Record<string, number>;
  machine: Machine;
}

export type Installed =
  | { is: "ready"; ready: Ready }
  | { is: "no uv" }
  | { is: "another window is installing" }
  | { is: "stopped" }
  | { is: "model hash" }
  | { is: "failed"; reason: string };

// What graphics cards this machine has, for the set (NVIDIA) and for the session's line that AMD cards are not used yet
// (the design, "Other machines"; plan 2b item 17). A machine can have both: an AMD processor's own graphics beside an
// NVIDIA card.
export interface Card {
  nvidia: boolean;
  amd: boolean;
}

export interface InstallOptions {
  paths: SearchPaths;
  // The environment the children's are built from, and whose PATH uv, sfw and nvidia-smi are looked for on.
  env?: NodeJS.ProcessEnv;
  // uv, with sfw in front when it is on PATH (memory's uvProgram; the user's Q11 (a)); null when there is none.
  uv?: Program | null;
  // The cards, when the caller has already looked (the launch words its question by the set); else findCard.
  card?: Card;
  // Told the cards once an install really runs, before it fetches anything: so /index's set-up can say the AMD line
  // (the design, "Other machines"; the step 20 review, the user's choice). Not called when search is installed already.
  onCard?: (card: Card) => void;
  model?: { url: (file: string) => string; files: ModelFile[] };
  // How a program is started by its full path: as it is. A test starts the stand-in Python's script with Node.
  launch?: (file: string) => Program;
  // Stops the install: the child the installer started is ended, as is a download, and nothing more starts. The
  // install answers "stopped", and lets the lock go, only once that child has ended.
  signal?: AbortSignal;
  // How that child is ended: killTree. A test ends it a moment later, to show the answer waits for its end.
  kill?: (child: ChildProcess) => void;
}

// The environment's own Python, where uv puts it.
export const envPython = (env: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32" ? path.join(env, "Scripts", "python.exe") : path.join(env, "bin", "python");

// The environment of search's Python processes, the installer's question to it and the window's search process (step
// 11): no API key and none of the user's Python, uv or Hugging Face settings (own), home and temp inside search's
// folders, and Hugging Face's library kept offline with its cache in search's home, as memory's hub (hubEnv).
export function searchEnv(
  paths: SearchPaths,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return own(paths, env, platform, {
    HF_HOME: path.join(paths.home, ".cache", "huggingface"),
    HF_HUB_OFFLINE: "1",
  });
}

// The question to the environment's Python: search/code_search.py's own machine(), loaded from its path.
const LOADED =
  "import importlib.util, json, sys; s = importlib.util.spec_from_file_location('code_search', sys.argv[1]); " +
  "m = importlib.util.module_from_spec(s); s.loader.exec_module(m); ";
const PROBE = `${LOADED}print(json.dumps(m.machine()))`;
// The check (the user's "Load and encode once", after the review of the model-load fix): the model loaded from this
// attempt's model folder as search loads it, on the processor in float32, and one question encoded (code_search.py,
// check). Any graphics card is hidden from it (CUDA_VISIBLE_DEVICES: an index that is not valid shows none of the
// cards after it). The ids its encode made must start with <bos> and end with <eos>, ids 2 and 1 in the model's
// tokenizer.json, which the load's text route adds and whose loss changed every vector; the vector must have the
// width the model names, and the length 1, which search's encode asks for. Measured on 2026-12-08 on this repo's PC:
// 768 numbers, length 1 within 1.1e-8, 8.3 s.
const CHECK = `${LOADED}print(json.dumps(m.check(sys.argv[2])))`;
const HIDDEN = { CUDA_VISIBLE_DEVICES: "-1" };
const BOS = 2;
const EOS = 1;
// How far from 1 the length may be: float32's rounding over the 768 numbers, each rounded to within 2^-24 of itself,
// is under 768 * 2^-24 (4.6e-5); measured 1.1e-8.
const ROUNDING = 1e-4;
// The environment's Python is asked with -I, and with -B so that it writes no bytecode into search's own folder (the
// repo's search/__pycache__ in development, the package's in an npm install: the user's "Fix it").
const ASKED = ["-I", "-B", "-c"];

// nvidia-smi's list of the cards' names, one a line (plan 2b item 17: it runs and lists a card).
const SMI_QUERY = ["--query-gpu=name", "--format=csv,noheader"];
// Windows' own list of display adapters: each one's maker and name.
const ADAPTERS = "Get-CimInstance Win32_VideoController | ForEach-Object { $_.AdapterCompatibility; $_.Name }";
// AMD's driver gives "Advanced Micro Devices, Inc." as the maker; its cards are named "AMD Radeon ..." or "Radeon ...".
const AMD_NAME = /\bAMD\b|Advanced Micro Devices|Radeon/i;
// Linux's own list of PCI devices: AMD's vendor id, and the class of display controllers (PCI's base class 03).
const PCI = "/sys/bus/pci/devices";
const AMD_VENDOR = "0x1002";
const DISPLAY_CLASS = "0x03";

interface CardPrograms {
  nvidia: Program | null;
  adapters: Program | null;
}

// nvidia-smi by its full path on PATH (on Windows the driver puts it in System32); Windows PowerShell by its full path
// for the display adapters, as src/auth/private.ts starts it. Elsewhere there is no adapters program: Linux's list is
// read from its files, and a Mac with an AMD card is an Intel Mac, which cannot install search at all (step 1).
export function cardPrograms(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CardPrograms {
  const smi = onPath("nvidia-smi", env);
  return {
    nvidia: smi ? { command: smi, args: [] } : null,
    adapters:
      platform === "win32"
        ? {
            command: system32("WindowsPowerShell/v1.0/powershell.exe"),
            args: ["-NoProfile", "-NonInteractive", "-Command", ADAPTERS],
          }
        : null,
  };
}

export async function findCard(
  o: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    programs?: CardPrograms;
    pci?: string;
    signal?: AbortSignal;
  } = {},
): Promise<Card> {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const programs = o.programs ?? cardPrograms(env, platform);
  // A program's lines, or none when it is not there, fails or cannot be started.
  const lines = async (p: Program | null, args: string[] = []) => {
    if (!p) return [];
    try {
      const ran = await run({ command: p.command, args: [...p.args, ...args] }, undefined, commandEnv(env), o.signal);
      return ran.code === 0 ? ran.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
    } catch (err) {
      if (err instanceof Stopped) throw err;
      return [];
    }
  };
  const nvidia = (await lines(programs.nvidia, SMI_QUERY)).length > 0;
  const amd =
    platform === "linux"
      ? amdOnPci(o.pci ?? PCI)
      : (await lines(programs.adapters)).some((l) => AMD_NAME.test(l));
  return { nvidia, amd };
}

function amdOnPci(dir: string): boolean {
  const read = (device: string, file: string) => {
    try {
      return readFileSync(path.join(dir, device, file), "utf8").trim();
    } catch {
      return "";
    }
  };
  try {
    return readdirSync(dir).some((d) => read(d, "vendor") === AMD_VENDOR && read(d, "class").startsWith(DISPLAY_CLASS));
  } catch {
    return false;
  }
}

class Stopped extends Error {}
class WrongModel extends Error {}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const cause = (err: unknown) => (err instanceof Error && err.cause !== undefined ? message(err.cause) : message(err));

// The ready file's record, or null when it cannot be read or is not of the form this installer writes.
function readReady(file: string): Ready | null {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Ready;
    const m = r.machine;
    const ok =
      (r.set === "nvidia" || r.set === "cpu") &&
      r.revision === ENCODER.revision &&
      typeof r.env === "string" &&
      path.isAbsolute(r.env) &&
      typeof r.model === "string" &&
      path.isAbsolute(r.model) &&
      typeof r.files === "object" &&
      r.files !== null &&
      Object.keys(r.files).length > 0 &&
      Object.values(r.files).every((size) => Number.isInteger(size)) &&
      isMachine(m);
    return ok ? r : null;
  } catch {
    return null;
  }
}

const isMachine = (m: unknown): m is Machine =>
  typeof m === "object" &&
  m !== null &&
  ["cuda", "mps", "cpu"].includes((m as Machine).device) &&
  typeof (m as Machine).bfloat16 === "boolean";

const placed = (folder: string, file: string) => path.join(folder, ...file.split("/"));

// Undefined for a file that is missing or cannot be looked at (EACCES, EPERM: Codex review, point 1), so the launch's
// check says not installed instead of throwing.
const sizeOf = (file: string) => {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};

// The launch's quick "is it installed?" (plan 2b item 33): the ready file can be read and names search's own folders,
// the environment's Python it names is there, and each model file is there with the size recorded from Hugging Face's
// list. Nothing is hashed; a file damaged at the same size is found when the model is loaded, and markNotReady then
// sends the next install to check every hash. The record, or null.
export function isInstalled(paths: SearchPaths): Ready | null {
  const ready = readReady(paths.ready);
  if (!ready || !ownFolders(paths, ready) || !sizeOf(envPython(ready.env))?.isFile()) return null;
  for (const [file, size] of Object.entries(ready.files)) {
    const st = sizeOf(placed(ready.model, file));
    if (!st?.isFile() || st.size !== size) return null;
  }
  return ready;
}

// Marks the install not ready, after the model could not be loaded (plan 2b item 33): the ready file is removed under
// the install lock. False when another window holds that lock, whose install checks every file anyway, or when the
// lock could not be taken with a ready file there. `failed` is the install the failing process was started from: a
// ready file naming other folders is a newer install, which is kept (Codex fourth review, point 2).
export function markNotReady(paths: SearchPaths, failed?: Ready | null): boolean {
  let lock;
  try {
    lock = tryLock(paths.root, "install");
  } catch {
    return !existsSync(paths.ready);
  }
  if (!lock) return false;
  try {
    const now = failed && readReady(paths.ready);
    if (now && (now.env !== failed.env || now.model !== failed.model)) return true;
    rmSync(paths.ready, { force: true });
    return true;
  } finally {
    lock.release();
  }
}

export async function install(o: InstallOptions): Promise<Installed> {
  const env = o.env ?? process.env;
  const uv = o.uv === undefined ? uvProgram(env) : o.uv;
  // No uv: search says so and stays off, as memory does; nothing is installed (the user's Q12 (a)).
  if (!uv) return { is: "no uv" };
  if (o.signal?.aborted) return { is: "stopped" };
  let lock;
  try {
    privateDir(o.paths.root); // the lock's folder, made before it is taken, private as memory's
  } catch (err) {
    return { is: "failed", reason: message(err) };
  }
  try {
    lock = tryLock(o.paths.root, "install");
  } catch {
    // The lock module's own words are never passed on, as memory's installer does.
    return { is: "failed", reason: "the install lock could not be taken" };
  }
  if (!lock) return { is: "another window is installing" };
  try {
    return await installLocked(o, env, uv);
  } catch (err) {
    if (err instanceof Stopped || o.signal?.aborted) return { is: "stopped" };
    if (err instanceof WrongModel) return { is: "model hash" };
    return { is: "failed", reason: message(err) };
  } finally {
    // Only after every child this install started has ended (run).
    lock.release();
  }
}

async function installLocked(o: InstallOptions, env: NodeJS.ProcessEnv, uv: Program): Promise<Installed> {
  const { paths, signal } = o;
  const now = isInstalled(paths);
  if (now) return { is: "ready", ready: now };
  const before = readReady(paths.ready);
  const card = o.card ?? (await findCard({ env, signal }));
  o.onCard?.(card);
  const set: InstallSet = card.nvidia ? "nvidia" : "cpu";
  const model = o.model ?? MODEL;
  for (const dir of [paths.tmp, paths.home, paths.envParent[set], paths.modelParent]) {
    mkdirSync(dir, { recursive: true });
  }
  // This attempt's own folders: the environment's (holding the copied project and the environment itself) and the
  // model's.
  const attempt = newAttempt(paths.envParent[set]);
  const folder = newAttempt(paths.modelParent);
  // Model files from earlier installs, taken before the clean-up removes their folders.
  const kept = await reuse(model.files, paths.modelParent, folder, signal);
  await cleanUp(paths, new Set([attempt, folder, ...(before ? [path.dirname(before.env), before.model] : [])]), signal);

  // uv runs in a copy of the shipped project inside this attempt's folder, as memory's runs in its copy.
  const project = path.join(attempt, "project");
  const environment = path.join(attempt, "env");
  mkdirSync(project);
  copyFileSync(SHIPPED.project, path.join(project, "pyproject.toml"));
  copyFileSync(SHIPPED.lock, path.join(project, "uv.lock"));
  // The lock with its hashes, unchanged (--locked), the cooldown it records, the set, into this attempt's environment;
  // the tool folder and copied files as memory's.
  const synced = await run(
    {
      command: uv.command,
      args: [...uv.args, "sync", "--locked", "--exclude-newer", EXCLUDE_NEWER, "--extra", set, "--python", PYTHON],
    },
    project,
    {
      ...uvEnv(paths, env),
      UV_PROJECT_ENVIRONMENT: environment,
      UV_TOOL_DIR: path.join(paths.root, "uv-tools"),
      UV_LINK_MODE: "copy",
    },
    signal,
    o.kill,
  );
  if (synced.code !== 0) throw new Error(said(synced));
  const python = envPython(environment);
  if (!existsSync(python)) throw new Error(`the environment's Python is missing: ${python}`);

  for (const f of model.files) {
    if (!kept.has(f.path)) await download(model.url(f.path), placed(folder, f.path), f, signal);
  }

  // The environment's own Python with -I, -B and the search process's environment, asked once, then checked once.
  const p = (o.launch ?? ((file: string) => ({ command: file, args: [] })))(python);
  const asked = await run(
    { command: p.command, args: [...p.args, ...ASKED, PROBE, SHIPPED.code] },
    paths.home,
    searchEnv(paths, env),
    signal,
    o.kill,
  );
  if (asked.code !== 0) throw new Error(`asking the environment what this machine can run failed: ${said(asked)}`);
  const machine = answer(asked.stdout);
  if (!machine) throw new Error(`the environment's answer to what this machine can run was not understood`);
  const checked = await run(
    { command: p.command, args: [...p.args, ...ASKED, CHECK, SHIPPED.code, folder] },
    paths.home,
    { ...searchEnv(paths, env), ...HIDDEN },
    signal,
    o.kill,
  );
  if (checked.code !== 0) throw new Error(`checking the model on the processor failed: ${said(checked)}`);
  const sample = sampled(checked.stdout);
  if (!sample) throw new Error("the answer from checking the model was not understood");
  const { ids, width, dimension, length } = sample;
  if (ids.length < 2 || ids[0] !== BOS || ids.at(-1) !== EOS) {
    throw new Error("the model's text converter did not add its start and end markers");
  }
  if (width !== dimension) throw new Error(`the model gave a vector of ${width} numbers where it names ${dimension}`);
  if (!(Math.abs(length - 1) <= ROUNDING)) {
    throw new Error(`the model's vector was not scaled to length 1 (its length was ${length})`);
  }
  if (signal?.aborted) throw new Stopped();

  const ready: Ready = {
    set,
    revision: ENCODER.revision,
    env: environment,
    model: folder,
    files: Object.fromEntries(model.files.map((f) => [f.path, f.size])),
    machine,
  };
  // Written last, in one replace.
  const temp = `${paths.ready}.${path.basename(attempt)}.tmp`;
  writeFileSync(temp, `${JSON.stringify(ready)}\n`);
  renameSync(temp, paths.ready);
  await emptyCache(paths);
  return { is: "ready", ready };
}

function answer(stdout: string): Machine | null {
  try {
    const m: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    return isMachine(m) ? { device: m.device, bfloat16: m.bfloat16 } : null;
  } catch {
    return null;
  }
}

// The check's last line: the token ids, whole numbers; the vector's width and the model's, whole numbers above 0; and
// the vector's length, a number. Else null.
interface Sample {
  ids: number[];
  width: number;
  dimension: number;
  length: number;
}
function sampled(stdout: string): Sample | null {
  try {
    const s: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    if (typeof s !== "object" || s === null) return null;
    const { ids, width, dimension, length } = s as Record<string, unknown>;
    const count = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0;
    if (!Array.isArray(ids) || !ids.every((i) => Number.isInteger(i))) return null;
    return count(width) && count(dimension) && typeof length === "number" ? { ids, width, dimension, length } : null;
  } catch {
    return null;
  }
}

// Search's own uv cache (UV_CACHE_DIR, uvEnv: <search>/uv-cache), removed once an install is ready (the user's "Clear
// it after install": it held 3.5 GB of downloaded packages beside the 3.5 GB environment). Only after an install that
// is ready, so a failed one keeps it and its retry fetches nothing again. Under the install lock, so no uv of search's
// is using it. It is renamed first, so a removal that is cut off never leaves uv a half-removed cache, then removed
// without following a link or junction; one left by a removal that was cut off, of the same name with a random part
// and ".removing", is removed now. What cannot be removed is left for the next install.
async function emptyCache(paths: SearchPaths): Promise<void> {
  const name = path.basename(paths.uvCache);
  const parent = path.dirname(paths.uvCache);
  try {
    renameSync(paths.uvCache, `${paths.uvCache}.${randomBytes(3).toString("hex")}.removing`);
  } catch {
    // none there, or in use: nothing to set aside
  }
  let entries;
  try {
    entries = readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory() && e.name.startsWith(name) && /^\.[0-9a-f]{6}\.removing$/.test(e.name.slice(name.length))) {
      await removeTree(path.join(parent, e.name)).catch(() => {});
    }
  }
}

// The real folders directly inside a folder: never a link or junction, which readdir marks as links.
function realFolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

// A plain file at `file` inside `base`, reached through real folders only; null otherwise.
function plainFile(base: string, file: string): string | null {
  let at = base;
  const parts = file.split("/");
  for (const [i, name] of parts.entries()) {
    let entry;
    try {
      entry = readdirSync(at, { withFileTypes: true }).find((e) => e.name === name);
    } catch {
      return null;
    }
    if (!entry || !(i === parts.length - 1 ? entry.isFile() : entry.isDirectory())) return null;
    at = path.join(at, name);
  }
  return at;
}

// Each model file of an earlier install (any other folder in the model's parent) at its recorded size is copied into
// this attempt's folder, hashed as it is copied, and kept only if its SHA-256 is the recorded one (the user's Q5). A
// copy, not a move: an earlier folder may be in use by another window. The paths of the files kept.
async function reuse(files: ModelFile[], parent: string, into: string, signal?: AbortSignal): Promise<Set<string>> {
  const kept = new Set<string>();
  const earlier = realFolders(parent).filter((dir) => dir !== into);
  for (const f of files) {
    for (const dir of earlier) {
      const file = plainFile(dir, f.path);
      if (!file || sizeOf(file)?.size !== f.size) continue;
      try {
        if (await copyChecked(createReadStream(file), placed(into, f.path), f.sha256, signal)) {
          kept.add(f.path);
          break;
        }
      } catch (err) {
        if (err instanceof Stopped) throw err;
        // one that cannot be read is passed over; the file is downloaded
      }
    }
  }
  return kept;
}

// `source` written to a part file beside `file`, hashed as it passes (as memory's model, streamed), and moved into
// place only when its SHA-256 is `sha256`. False, with no part file left, when it is not.
async function copyChecked(source: Readable, file: string, sha256: string, signal?: AbortSignal): Promise<boolean> {
  mkdirSync(path.dirname(file), { recursive: true });
  const part = `${file}.part`;
  const hash = createHash("sha256");
  const hashed = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(source, hashed, createWriteStream(part), ...(signal ? [{ signal }] : []));
  } catch (err) {
    rmSync(part, { force: true });
    if (signal?.aborted) throw new Stopped();
    throw err;
  }
  if (hash.digest("hex") !== sha256) {
    rmSync(part, { force: true });
    return false;
  }
  renameSync(part, file);
  return true;
}

// One model file from Hugging Face, following its redirects.
async function download(url: string, file: string, f: ModelFile, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: "follow", ...(signal && { signal }) });
  } catch (err) {
    if (signal?.aborted) throw new Stopped();
    throw new Error(`the model's download of ${f.path} failed: ${cause(err)}`);
  }
  if (!res.ok || !res.body) throw new Error(`the model's download of ${f.path} answered HTTP ${res.status}`);
  let matched;
  try {
    matched = await copyChecked(Readable.fromWeb(res.body as ReadableStream<Uint8Array>), file, f.sha256, signal);
  } catch (err) {
    if (err instanceof Stopped) throw err;
    throw new Error(`the model's download of ${f.path} failed: ${cause(err)}`);
  }
  if (!matched) throw new WrongModel();
}

// The marks (the user's choice at step 10's review): a running search process marks the environment and model folders
// it uses, so no clean-up removes them, on every system. With the lock code's one kind of lock, exclusive, a folder
// used by several windows at once needs one lock per holder: each holder takes the `use` lock in a folder of its own,
// under <search>/in-use/ at the same relative place as the folder it marks, and a folder is in use while any lock under
// its place there is held. One more `use` lock, <search>/in-use/use.lock, is held by the clean-up while it checks and
// renames, and by a holder while it checks its folders are there and takes its marks, so neither can slip between the
// other's check and its act. A refused try is tried again every 500 ms (the lock code's rule, src/memory/oslock.ts).
const LOCK_RETRY = 500;
const marksOf = (paths: SearchPaths) => path.join(paths.root, "in-use");
const markPlace = (paths: SearchPaths, folder: string) =>
  path.join(marksOf(paths), path.relative(paths.root, folder));

// The folders a ready file names are search's own only when both are inside its folder (step 10's re-check): a record
// naming others, as a data folder copied whole does, is not ready, and its folders get no marks, which would land
// outside <search>/in-use/. path.relative compares Windows paths in any letter case; it gives a path of its own for
// another drive or a \\?\ form, and one starting with ".." for a folder beside search's, whatever its name.
function ownFolders(paths: SearchPaths, ready: Ready): boolean {
  return [path.dirname(ready.env), ready.model].every((folder) => {
    const rel = path.relative(paths.root, folder);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
}

export interface InUse {
  release(): void;
}

// The marks for the environment and model folders an install's record names, for as long as the caller's process uses
// them (step 11 holds them while its search process runs, and lets go once that process has ended). Null when either
// folder is no longer there (a clean-up took it: read the ready file again), when either is not search's own
// (isInstalled then says not installed), or when `signal` fires while it waits.
export async function markInUse(paths: SearchPaths, ready: Ready, signal?: AbortSignal): Promise<InUse | null> {
  if (!ownFolders(paths, ready)) return null;
  const gate = await gateOf(paths, signal);
  if (!gate) return null;
  const held: { lock: OsLock; dir: string }[] = [];
  const release = () => {
    for (const h of held.splice(0)) {
      h.lock.release();
      rmSync(h.dir, { recursive: true, force: true }); // the holder's own folder, holding only its lock file
    }
  };
  try {
    for (const folder of [path.dirname(ready.env), ready.model]) {
      if (!realFolders(path.dirname(folder)).includes(folder)) {
        release();
        return null;
      }
      const place = markPlace(paths, folder);
      mkdirSync(place, { recursive: true });
      const dir = newAttempt(place);
      const lock = tryLock(dir, "use"); // a folder of its own, so no one else holds it
      if (!lock) throw new Error(`the use lock in ${dir} was refused`);
      held.push({ lock, dir });
    }
  } catch (err) {
    release();
    throw err;
  } finally {
    gate.release();
  }
  return { release };
}

// The marks' own lock, waited for; null when `signal` fires first.
async function gateOf(paths: SearchPaths, signal?: AbortSignal): Promise<OsLock | null> {
  mkdirSync(marksOf(paths), { recursive: true });
  for (;;) {
    if (signal?.aborted) return null;
    const gate = tryLock(marksOf(paths), "use");
    if (gate) return gate;
    try {
      await sleep(LOCK_RETRY, undefined, signal && { signal });
    } catch {
      return null;
    }
  }
}

// Whether any mark under a place is held: a lock that is refused, or that cannot be tried, counts as held. Links are
// never followed.
function marked(place: string): boolean {
  let entries;
  try {
    entries = readdirSync(place, { withFileTypes: true });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
  for (const e of entries) {
    if (e.isFile() && e.name === "use.lock") {
      let lock;
      try {
        lock = tryLock(place, "use");
      } catch {
        return true;
      }
      if (!lock) return true;
      lock.release();
    } else if (e.isDirectory() && marked(path.join(place, e.name))) {
      return true;
    }
  }
  return false;
}

// The clean-up, under the install lock (plan 2b item 33): every real folder directly inside the two sets' environment
// parents and the model's parent that is neither this attempt's nor named by the ready file; the environments of other
// lock files (env/<another hash>/, the user's choice at step 7's review) and the models of other revisions
// (model/<another revision>/, step 10's review), so nothing old is left on disk; and a temporary ready file a killed
// install left between writing it and its replace (step 10's review). A folder marked in use is kept. Links and
// junctions are never followed.
async function cleanUp(paths: SearchPaths, keep: Set<string>, signal?: AbortSignal): Promise<void> {
  const temp = `${path.basename(paths.ready)}.`;
  try {
    for (const e of readdirSync(paths.root, { withFileTypes: true })) {
      if (e.isFile() && e.name.startsWith(temp) && /^[A-Za-z0-9]{6}\.tmp$/.test(e.name.slice(temp.length))) {
        rmSync(path.join(paths.root, e.name), { force: true });
      }
    }
  } catch {
    // search's folder could not be listed: nothing is removed
  }
  const hashed = path.dirname(paths.envParent.cpu);
  const old = [
    ...realFolders(path.dirname(hashed)).filter((dir) => dir !== hashed),
    ...realFolders(path.dirname(paths.modelParent)).filter((dir) => dir !== paths.modelParent),
    ...[paths.envParent.nvidia, paths.envParent.cpu, paths.modelParent].flatMap((parent) =>
      realFolders(parent).filter((dir) => !keep.has(dir)),
    ),
  ];
  if (!old.length) return;
  const gate = await gateOf(paths, signal);
  if (!gate) throw new Stopped();
  const aside: { dir: string; place: string }[] = [];
  try {
    for (const dir of old) {
      const set = setAside(paths, dir);
      if (set) aside.push(set);
    }
  } finally {
    gate.release();
  }
  // What cannot be removed now is left, under its new name, and checked and removed next time.
  for (const { dir, place } of aside) {
    await removeTree(dir).catch(() => {});
    if (existsSync(place)) await removeTree(place).catch(() => {});
  }
}

// A folder no mark holds is first renamed, then removed: Windows also refuses to rename a folder while a program holds
// a file in it, so one in use (a uv still running, a Tachikoma from before the marks) is left whole for next time
// rather than half removed. The new name is the folder's own with a random part and ".removing"; one already so named,
// left by a clean-up that was cut off, is checked by its own name's marks and renamed again the same way. The folder at
// its new name and its marks' place, or null when it is kept.
const ASIDE = /\.[0-9a-f]{6}\.removing$/;
function setAside(paths: SearchPaths, dir: string): { dir: string; place: string } | null {
  const name = dir.replace(ASIDE, "");
  const place = markPlace(paths, name);
  if (marked(place)) return null;
  const gone = `${name}.${randomBytes(3).toString("hex")}.removing`;
  try {
    renameSync(dir, gone);
  } catch {
    return null;
  }
  return { dir: gone, place };
}

// Removes a folder and what it holds; a link or junction inside is removed itself, never entered (readdir marks every
// one as a link, where lstat follows a junction that names its drive by id).
async function removeTree(dir: string): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) await removeTree(at);
    else if (e.isSymbolicLink()) await unlink(at).catch(() => rmdir(at));
    else await unlink(at);
  }
  await rmdir(dir);
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

// Runs a program hidden, with no input, in `running` so it dies with Tachikoma, as memory's runner does, but a stop
// answers only once the child has really ended (plan, step 10): the child and everything it started are ended
// (killTree), and "stopped" waits for the child's exit. What a wrapper started that outlives it is covered by the
// folders: it can only write into its own attempt's.
function run(
  p: Program,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  kill: (child: ChildProcess) => void = killTree,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Stopped());
    const how = started(p);
    const child = spawn(how.file, how.args, {
      ...(cwd !== undefined && { cwd }),
      env,
      windowsVerbatimArguments: how.verbatim,
      windowsHide: true,
      detached: process.platform !== "win32", // its own process group, so killTree reaches what it starts
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    let stopping = false;
    const end = () => {
      running.delete(child);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      stopping = true;
      const gone = () => {
        end();
        child.stdout.destroy();
        child.stderr.destroy();
        reject(new Stopped());
      };
      if (child.exitCode !== null || child.signalCode !== null) return gone();
      child.once("exit", gone);
      kill(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      end();
      reject(err);
    });
    child.on("close", (code) => {
      if (stopping) return;
      end();
      resolve({ code, stdout: stdout(), stderr: stderr() });
    });
  });
}
