import { execFile, spawnSync } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Message } from "../../src/core/types.js";
import { commandEnv, system32 } from "../../src/exec/env.js";
import { LocalServers } from "../../src/providers/localServers.js";
import { createProvider } from "../../src/providers/registry.js";
import { loadSettings } from "../../src/settings.js";
import { tempDir, texts } from "../helpers.js";
import { expectedLines, type GreyLine, screensavers, startToReady } from "./llamaChecks.js";

// Release 12c plan, step 25: the real llama-server, started by Tachikoma from the user's own "llamaServer" command in
// their settings file: one start, one one-line request, one stop, and nothing left running. It runs only with
// TACHI_LIVE_LLAMA=1, a switch of its own, so the TACHI_LIVE tests, which spend on real APIs, never run with it; CI
// never sets it. It also needs the free-RAM stop line, in GB, in TACHI_LIVE_LLAMA_STOP_GB (Q8: the user gives it for
// each run; this test has none of its own), and a new file for the load watch's samples in
// TACHI_LIVE_LLAMA_SAMPLES_FILE. In Windows PowerShell, in the foreground, with nothing else heavy running:
//   $env:TACHI_LIVE_LLAMA="1"; $env:TACHI_LIVE_LLAMA_STOP_GB="<your stop line>"
//   $env:TACHI_LIVE_LLAMA_SAMPLES_FILE="<new file>"
//   node node_modules/vitest/vitest.mjs run tests/live/llama.live.test.ts
// The load watch is the user's rule as recorded (the release 12c design's checks, checks-a-results.md, "Load watch"):
// before the start, look for other heavy work and refuse to start if any is found; record free RAM and GPU memory every
// 2 s from before the start until after the stop, every sample kept in the file; stop the server at once when free RAM
// goes below the stop line; at least 10 s between runs, kept here by watching on for 10 s after the stop before the
// test ends. The test refuses to start while a llama.cpp program runs, and treats every one that appears after its
// start as its own, one the user starts meanwhile included (answers.md item 73: so the stop line always holds): each is
// recorded and, at a breach of the stop line and at the test's end, killed by its whole process tree besides what the
// server object stopped, as a command that only launches the server and exits leaves the server object nothing to stop
// (step 25 review, answers.md item 71). Such a command passes when the server answered, was stopped and nothing is
// left; a command still running at the stop must have been stopped by the server object. That clean-up is registered
// before the start, so a test that fails still runs it; a run cut off by Ctrl-C or killed outright may not, and the
// user then looks for llama-server by hand. The last look for what is left kills and fails, never waits for good. No
// time limit (Q10, answers.md item 70), as the real-Docker and real-MemPalace groups have none: the user's Ctrl-C and
// the stop line end a run that hangs.
// Release 12d plan, step 4, adds three things (the release 12d design, section 3). The test refuses to start while a
// screensaver (a program whose name ends ".scr", any letter case) runs, and names it: the user's 3D screensaver kept
// the graphics card busy and the server stalled at "Loading model" (the design, "What 12c's hang turned out to be").
// It allows the "still not ready" note between the start and ready lines, each one checked (llamaChecks.ts):
// llama.cpp's note for a whole number of minutes, with or without its last line, the minutes rising and free to skip
// one, each note arriving no sooner than that many minutes after the request was sent (Tachikoma's note clock starts
// just before the start line is said); both endings are kept as before. And
// it prints the time from the start line to the ready line and adds it to the samples file, so the README's figure is
// this check's own.

const RUN = process.env.TACHI_LIVE_LLAMA === "1";

// The user's rule's figures (above): a sample every 2 s, and at least 10 s between runs.
const SAMPLE_MS = 2_000;
const GAP_MS = 10_000;
// Free RAM in GB as the design's checks wrote it (check-c.mjs: os.freemem() / 1024 ** 3), so the user's stop line,
// taken from those notes, means the same here.
const GB = 1024 ** 3;

interface Running {
  pid: number;
  ppid: number;
  name: string;
  line: string;
}

// Every process on this computer: Windows' list through Windows PowerShell, by its full path as Tachikoma's shell is
// started (src/exec/local.ts), with the environment commands get; elsewhere ps's.
function processes(): Promise<Running[]> {
  return new Promise((resolve, reject) => {
    if (process.platform === "win32") {
      const fields = "ProcessId,ParentProcessId,Name,CommandLine";
      const list = `Get-CimInstance Win32_Process | Select-Object ${fields} | ConvertTo-Json -Compress`;
      const shell = system32("WindowsPowerShell/v1.0/powershell.exe");
      const args = ["-NoProfile", "-NonInteractive", "-Command", list];
      execFile(shell, args, { env: commandEnv(), windowsHide: true }, (err, out) => {
        if (err) return reject(err);
        const read = [JSON.parse(out) as Record<string, unknown>].flat() as Record<string, unknown>[];
        resolve(
          read.map((p) => ({
            pid: Number(p.ProcessId),
            ppid: Number(p.ParentProcessId),
            name: String(p.Name ?? ""),
            line: String(p.CommandLine ?? ""),
          })),
        );
      });
    } else {
      execFile("ps", ["-eo", "pid=,ppid=,args="], (err, out) => {
        if (err) return reject(err);
        resolve(
          out.split("\n").flatMap((row) => {
            const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row);
            if (!m) return [];
            return [{ pid: Number(m[1]), ppid: Number(m[2]), name: path.basename(m[3]!.split(" ")[0]!), line: m[3]! }];
          }),
        );
      });
    }
  });
}

// A llama.cpp program (llama-server, or another of its programs that loads a model) by its name.
const llamaProgram = (p: Running) => /^llama-/i.test(p.name);

// The other heavy work the user's rule names: another llama.cpp program, a Docker build, or a test run other than this
// one. This run's own processes are the topmost one above this process whose command line still names vitest, and
// everything under it.
function heavy(list: Running[]): Running[] {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  let root = process.pid;
  const vitest = (pid: number | undefined) =>
    pid !== undefined && pid !== root && /vitest/i.test(byPid.get(pid)?.line ?? "");
  for (let up = byPid.get(root)?.ppid; vitest(up); up = byPid.get(up!)?.ppid) root = up!;
  const ours = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of list) {
      if (!ours.has(p.pid) && ours.has(p.ppid)) {
        ours.add(p.pid);
        grew = true;
      }
    }
  }
  const build = (p: Running) => /^docker/i.test(p.name) && /\bbuild\b/i.test(p.line);
  return list.filter((p) => !ours.has(p.pid) && (llamaProgram(p) || build(p) || /vitest/i.test(p.line)));
}

// Kills a process and everything under it: on Windows by taskkill's tree, as src/exec/local.ts's killTree does;
// elsewhere it and each process below it in `list`.
function killById(pid: number, list: Running[]): void {
  if (process.platform === "win32") {
    spawnSync(system32("taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { windowsHide: true, env: commandEnv() });
    return;
  }
  const under = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of list) {
      if (!under.has(p.pid) && under.has(p.ppid)) {
        under.add(p.pid);
        grew = true;
      }
    }
  }
  for (const id of under) {
    try {
      process.kill(id, "SIGKILL");
    } catch {
      // gone already
    }
  }
}

// The test's own llama.cpp programs, every one running while it runs: `record` notes each one in a process listing;
// `stopAll` stops what the server object started at once, then kills every one in a listing (a new one unless given)
// by its tree, by name, never by an id seen earlier, which may since belong to another program, and gives those it
// found; `leftovers` kills what is still running, looks once more after one sample's pause, kills again, and gives
// what it found the first time, so the caller fails on it instead of waiting.
function processWatch(servers: LocalServers) {
  const seen = new Set<number>();
  const kill = async (listing: Promise<Running[]> = processes()) => {
    const list = await listing;
    const found = list.filter(llamaProgram);
    for (const p of found) {
      seen.add(p.pid);
      killById(p.pid, list);
    }
    return found;
  };
  return {
    seen,
    record: async (listing: Promise<Running[]>) => {
      for (const p of (await listing).filter(llamaProgram)) seen.add(p.pid);
    },
    stopAll: (listing?: Promise<Running[]>) => {
      servers.stop();
      return kill(listing);
    },
    leftovers: async () => {
      const left = await kill();
      await pause(SAMPLE_MS);
      await kill();
      return left;
    },
  };
}

// GPU memory in use, in MiB, read as the design's checks read it (check-c.mjs, gpuNow): nvidia-smi's first GPU; null
// when it cannot be read.
const gpuNow = () =>
  new Promise<number | null>((resolve) =>
    execFile(
      "nvidia-smi",
      ["--query-gpu=memory.used", "--format=csv,noheader,nounits"],
      { windowsHide: true },
      (err, out) => resolve(err ? null : Number(String(out).trim().split(/\r?\n/)[0])),
    ),
  );

// Whether anything answers at the server's address, as the server object asks llama.cpp (/health).
const answers = (address: string) =>
  new Promise<boolean>((resolve) => {
    const url = new URL(`${address}/health`);
    const req = (url.protocol === "https:" ? https : http).get(url, { agent: false }, (res) => {
      res.destroy();
      resolve(true);
    });
    req.on("error", () => resolve(false));
  });

describe.runIf(RUN)("the real llama-server from the user's own command", { timeout: 0 }, () => {
  it("starts once, answers one one-line request, is stopped, and leaves nothing running", async () => {
    const stopGb = Number(process.env.TACHI_LIVE_LLAMA_STOP_GB ?? "");
    if (!Number.isFinite(stopGb) || stopGb <= 0) {
      throw new Error("Give the free-RAM stop line, in GB, in TACHI_LIVE_LLAMA_STOP_GB; this test has none of its own");
    }
    const file = process.env.TACHI_LIVE_LLAMA_SAMPLES_FILE;
    if (!file) throw new Error("Name a new file for the load watch's samples in TACHI_LIVE_LLAMA_SAMPLES_FILE");
    const loaded = loadSettings();
    if ("problem" in loaded) throw new Error(loaded.problem);
    const server = loaded.settings.llamaServer;
    if (!server?.command) throw new Error('The settings file has no "llamaServer" with a "command" to start it with');
    const running = await processes();
    const savers = screensavers(running);
    if (savers.length) {
      const named = savers.map((p) => `${p.name} (${p.pid})`).join(", ");
      throw new Error(`A screensaver is running, so nothing was started: ${named}`);
    }
    const found = heavy(running);
    if (found.length) {
      const named = found.map((p) => `${p.name} (${p.pid})`).join(", ");
      throw new Error(`Other heavy work is running, so nothing was started: ${named}`);
    }
    const stopLine = stopGb * GB;
    if (os.freemem() < stopLine) {
      throw new Error(`Free RAM is already below the stop line of ${stopGb} GB, so nothing was started`);
    }

    // A new file only: never one the test did not make.
    const out = openSync(file, "wx");
    let closed = false;
    const greys: GreyLine[] = [];
    const cwd = tempDir("tachi-live-llama-");
    const grey = (line: string) => greys.push({ line, at: Date.now() });
    const servers = new LocalServers({ llamaServer: server, grey, cwd });
    const watch = processWatch(servers);
    let timer: NodeJS.Timeout | undefined;
    onTestFinished(async () => {
      clearInterval(timer);
      closed = true;
      closeSync(out);
      await watch.stopAll();
    });

    const stop = new AbortController();
    const began = Date.now();
    let low: number | undefined;
    let lowest = Infinity;
    let peak: number | null = null;
    // One sample: free RAM, checked against the stop line before anything else, then GPU memory, then its line in the
    // file, then the llama.cpp programs running now, recorded. One process listing per sample serves both the record
    // and, at a breach, the kill.
    const sample = async () => {
      const free = os.freemem();
      lowest = Math.min(lowest, free);
      const listing = processes();
      listing.catch(() => {}); // a list that cannot be read fails the last look below instead
      if (free < stopLine && low === undefined) {
        low = free;
        stop.abort();
        void watch.stopAll(listing).catch(() => {});
      }
      const gpu = await gpuNow();
      if (gpu !== null) peak = Math.max(peak ?? gpu, gpu);
      const at = ((Date.now() - began) / 1000).toFixed(1);
      const ram = `free RAM ${free} bytes (${(free / GB).toFixed(1)} GB)`;
      const used = `GPU memory used ${gpu ?? "unread"} MiB`;
      if (!closed) writeSync(out, `${new Date().toISOString()} +${at}s ${ram}, ${used}\n`);
      await watch.record(listing).catch(() => {});
    };
    await sample(); // before the start
    timer = setInterval(() => void sample(), SAMPLE_MS);

    const ask: Message[] = [{ role: "user", parts: [{ type: "text", text: "Say hello in one word." }] }];
    const sent = Date.now(); // before Tachikoma's note clock starts: the notes' minutes count from here
    const reply = await createProvider("llamacpp", { servers })
      .complete({ system: "You are a test assistant.", messages: ask, tools: [], signal: stop.signal })
      .catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
    const started = servers.started;
    const stoppedAt = Date.now();
    const killed = await watch.stopAll();
    // Nothing left: whatever is still running is killed and named, and the test fails on it; nothing waits for good.
    const left = await watch.leftovers();
    const still = await answers(server.address);
    const gap = stoppedAt + GAP_MS - Date.now();
    if (gap > 0) await pause(gap);
    clearInterval(timer);
    await sample(); // after the stop and the gap
    const gpu = `highest GPU memory used ${peak ?? "unread"} MiB`;
    console.log(`Samples in ${file}. Lowest free RAM ${(lowest / GB).toFixed(1)} GB (stop line ${stopGb} GB); ${gpu}.`);
    console.log(`llama.cpp programs seen: ${[...watch.seen].join(", ") || "none"}.`);
    const seconds = startToReady(greys, server.address);
    if (seconds !== undefined) {
      const took = `From the start line to the ready line: ${seconds.toFixed(1)} s.`;
      console.log(took);
      if (!closed) writeSync(out, `${took}\n`);
    }

    if (low !== undefined) {
      const was = (low / GB).toFixed(1);
      throw new Error(`Free RAM went below the stop line (${was} GB against ${stopGb} GB), so the server was stopped`);
    }
    const named = left.map((p) => `${p.name} (${p.pid})`).join(", ");
    expect(named, "still running after the stop, so killed now").toBe("");
    expect(still, `something still answers at ${server.address} after the stop`).toBe(false);
    if (reply instanceof Error) throw reply;
    // The start line, any "still not ready" notes, the ready line, then each ending as before (llamaChecks.ts).
    const lines = greys.map((g) => g.line);
    if (started.length) {
      // A command still running at the stop: the server object stopped it, and said so.
      expect(started).toHaveLength(1);
      expect(lines).toEqual(expectedLines(greys, server.address, true, sent));
    } else {
      // A command that started the server and ended, as a launcher does, leaves the server object nothing to stop (the
      // plan's A20): the server was stopped by the test's kill.
      expect(lines).toEqual(expectedLines(greys, server.address, false, sent));
      const stopped = killed.map((p) => `${p.name} (${p.pid})`);
      expect(stopped, "no llama.cpp program was running at the stop for the test to stop").not.toEqual([]);
    }
    expect(texts({ role: "assistant", parts: reply.parts }).join("").trim()).not.toBe("");
  });
});
