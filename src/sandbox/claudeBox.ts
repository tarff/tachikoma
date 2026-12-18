// A Claude Code task's own box (release 12c plan, step 15; the design, section 2, "In a box"): the Claude Code image
// (claudeImage.ts), started as a writer's box is (writerBox.ts), with the network, the limits, the labels, the user and
// the stop of a writer's box. A reader's box runs over the folder the lead's box runs over, read-only, and sees what the
// lead's box sees, never more: every mount the launch gave the lead's box, each visible one read-only, each hidden one
// still hidden and read-only too (QG's answer 1); a writer's runs over its copy's work/, writable, with the repository
// 12b makes. The plan form gets the user's login file, read-only; the key form gets no mount, its key going in by name
// on its two calls alone (A4). The box has no MCP part, so nothing can start MCP servers in it. It gives the task's two
// calls: the sign-in check and the run, each through argvInGroup with step 3's arguments in /work, removing step 3's
// in-box list for the form.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { errorText } from "../core/types.js";
import { containerWhy } from "../core/writerText.js";
import { tail } from "../exec/tail.js";
import { runArgs, type TaskKind, TOOLS } from "../workers/claudeArgs.js";
import type { AuthStatusRun } from "../workers/claudeAuth.js";
import { boxRemoved } from "../workers/claudeEnv.js";
import { type Allowance, type ClaudeRunEnd, type ClaudeRunOptions, lines, type RunWay, startProblem } from "../workers/claudeRun.js";
import { claudeStream } from "../workers/claudeStream.js";
import { NO_TOOLS_REPORTED, NOT_HANDED, noAnswer, notStarted, reportedError, siteMissing, type WorkerForm } from "../workers/claudeText.js";
import { claudeImageFor } from "./claudeImage.js";
import { docker, type DockerRun } from "./docker.js";
import { argvInGroup, BOX_HOME, NO_DOCKER } from "./executor.js";
import type { Mount } from "./mounts.js";
import { rules, type Site } from "./sites.js";
import { startWriterBox, type WriterBoxInfo } from "./writerBox.js";

// What the launch hands on, with the two things a Claude Code box needs given (the launch always gives them).
export type ClaudeBoxInfo = WriterBoxInfo & { project: boolean; mounts: Mount[] };

// The task's box: its form (the key form with the key), the folder mounted at /work (the lead's box's folder for a
// reader, its copy's work/ for a writer), and whether it writes.
export interface ClaudeBoxTask {
  worker: { form: "plan" } | { form: "key"; key: string };
  folder: string;
  writes: boolean;
}

// The box's two calls and its stop, which gives whether the box is known gone. `signIn` is claudeAuth's way to run the
// check, ended by `signal`; `run` is claudeRun's twin in the box: the same start-up check, events and end.
export interface ClaudeBox {
  signIn(signal: AbortSignal): AuthStatusRun;
  run(o: Pick<ClaudeRunOptions, "signal" | "onEvent"> & { run: Omit<ClaudeRunOptions["run"], "kind"> }): Promise<ClaudeRunEnd>;
  stop(): Promise<boolean>;
}

// Where the login file goes: the box's home is /tmp (executor.ts, BOX_HOME), and the Claude Code image makes /tmp/.claude
// writable by any user (claudeImage.ts).
export const LOGIN_IN_BOX = path.posix.join(BOX_HOME, ".claude", ".credentials.json");
const ROOT = "/work";

// The one site Claude Code must reach under the allowed sites (Q3 answer 1): Anthropic's API, on an https address's
// port.
const ANTHROPIC: Site = { name: "api.anthropic.com", port: 443 };

// The look before a Claude Code task's box, shared by the hand-off (delegate.ts) and the box's start below (step 17's
// review, answer 42): why no box can be given, in W98's words in the hand-off's order (W98f, W98g, W98k, W98h, W98i;
// the network off or a site missing asks Docker nothing), or in W72's words with Docker's own (Docker unreachable at
// the image's look), or else the Claude Code image's tag. `sites`: the allowed sites in force, read only under the
// network "sites", matched by name and port with the existing `listed` rule. Nothing is started or built. The login
// file is only checked to exist (`home`'s .claude/.credentials.json), never read.
export async function claudeBoxLook(
  info: ClaudeBoxInfo,
  sites: readonly Site[],
  form: WorkerForm,
  run: DockerRun = docker,
  home: string = os.homedir(),
): Promise<{ refused: string } | { tag: string }> {
  if (info.network === "off") return { refused: NOT_HANDED.networkOff };
  if (typeof info.network === "object" && !rules.listed(sites, ANTHROPIC.name, ANTHROPIC.port)) return { refused: siteMissing(rules.siteText(ANTHROPIC)) };
  // Docker's words, as W72 gives them: trimmed, without a last full stop.
  const words = (text: string) => containerWhy(text.trim().replace(/\.$/, ""));
  const image = await claudeImageFor({ tag: info.image, project: info.project }, run).catch((err: unknown) => ({ failed: errorText(err) }));
  if (image === "project") return { refused: NOT_HANDED.projectImage };
  // A failure with no message says the exit code, as the check below counts a failure (final review, answer 92 (5)).
  if ("failed" in image) return { refused: words(image.failed.trim() || "exit code 1") };
  if (!image.built) {
    // The look counts a Docker it cannot reach as "not built" too (claudeImageFor), and Docker is checked only at the
    // launch: one stopped, or gone from PATH, since then is said in W72's words with Docker's own, as a writer's box
    // says it (startWriterBox), never as an image to build (step 15 review, answer 40).
    const up = await run(["version", "--format", "{{.Server.Os}}"]).catch((err: Error) => ({ code: 1, out: "", err: errorText(err) }));
    if (up === "missing") return { refused: containerWhy(NO_DOCKER) };
    if (up.code !== 0) return { refused: words(up.err.trim() || `exit code ${up.code}`) };
    return { refused: NOT_HANDED.imageNotBuilt };
  }
  if (form === "plan" && !existsSync(path.join(home, ".claude", ".credentials.json"))) return { refused: NOT_HANDED.noLoginFile };
  return { tag: image.tag };
}

// The box, or why it was not started (claudeBoxLook's words, or startWriterBox's in W72's), with whether no box is
// left. The image is never built here.
export async function startClaudeBox(
  info: ClaudeBoxInfo,
  sites: readonly Site[],
  task: ClaudeBoxTask,
  id: string,
  session: string,
  run: DockerRun = docker,
  home: string = os.homedir(),
): Promise<ClaudeBox | { refused: string; gone: boolean }> {
  const { worker } = task;
  const image = await claudeBoxLook(info, sites, worker.form, run, home);
  if ("refused" in image) return { refused: image.refused, gone: true };
  const login = path.join(home, ".claude", ".credentials.json");
  // A reader's: the lead's mounts, each visible one made read-only itself (the box's read-only option makes them so too).
  const seen = task.writes ? [] : info.mounts.map((m): Mount => ("hidden" in m ? m : { ...m, readOnly: true }));
  const mounts = [...seen, ...(worker.form === "plan" ? [{ host: login, box: LOGIN_IN_BOX, readOnly: true }] : [])];
  const started = await startWriterBox({ ...info, image: image.tag }, { work: task.folder }, id, session, run, { mounts, readOnly: !task.writes });
  if ("refused" in started) return started;
  const box = started.mcp!.id; // startWriterBox always gives its box's id there
  // The key by name alone, its value in the docker program's environment (step 12); the form's list removed in the box,
  // which for the key form leaves the key out (claudeEnv.ts), so argvInGroup's refusal of a name both passed and removed
  // cannot be reached.
  const pass = worker.form === "key" ? { env: { ANTHROPIC_API_KEY: worker.key } } : {};
  const remove = boxRemoved(worker.form);
  const call = (args: string[], signal: AbortSignal, stdout: (text: string) => void, stderr?: (text: string) => void) =>
    argvInGroup(run, box, "claude", args, { cwd: ROOT, signal, stdout, ...(stderr ? { stderr } : {}), remove, ...pass });
  const kind: TaskKind = task.writes ? "boxWriter" : "reader";

  // As the host's check (tasks.ts, hostAuth): its ordinary output read whole from its stream (argvInGroup's `out` is cut),
  // its error output not read. A stop gives no answer; Docker's words when the box could not be reached stand in the
  // exit code's place (W99d).
  const signIn = (signal: AbortSignal): AuthStatusRun => async (args) => {
    if (signal.aborted) return { code: "", stdout: "" };
    let stdout = "";
    const got = await call([...args], signal, (text) => (stdout += text));
    if ("cancelled" in got) return { code: "", stdout: "" };
    return { code: "unreached" in got ? got.unreached : got.code, stdout };
  };

  // claudeRun's run, in the box: its ordinary output to step 4's reader and its error output only to the keeper, both
  // from their streams, as argvInGroup's `out` and `err` are cut. A start-up check that fails, or the caller's stop, kills
  // the run's group in the box, and the run ends once argvInGroup has. Docker not reached gives W100f with its words; it
  // never started only when nothing came on its ordinary output, as Claude Code reports its start before any request.
  const go: ClaudeBox["run"] = async (o) => {
    const allowance: Allowance = {};
    let cost: number | "not reported" = "not reported";
    const end = (e: RunWay, started: boolean): ClaudeRunEnd => ({ ...e, cost, started, allowance });
    if (o.signal?.aborted) return end({ kind: "stopped" }, false);
    const stopping = new AbortController();
    let ending: RunWay | undefined;
    const kill = (e: RunWay) => {
      if (ending) return;
      ending = e;
      stopping.abort();
    };
    const onStop = () => kill({ kind: "stopped" });
    o.signal?.addEventListener("abort", onStop, { once: true });
    let begun = false;
    let printed = false;
    const stream = claudeStream((e) => {
      if (ending) return;
      const why =
        e.kind === "start"
          ? startProblem(e, TOOLS[kind])
          : !begun && (e.kind === "message" || e.kind === "toolResult" || e.kind === "result")
            ? NO_TOOLS_REPORTED
            : undefined;
      if (why) return kill({ kind: "failed", why });
      if (e.kind === "start") begun = true;
      if (e.kind === "result") cost = e.cost;
      if (e.kind === "rateLimit") {
        if (e.fiveHour !== undefined) allowance.fiveHour = e.fiveHour;
        if (e.sevenDay !== undefined) allowance.sevenDay = e.sevenDay;
      }
      o.onEvent?.(e);
    });
    const errors = new PassThrough();
    const kept = tail(errors);
    let got: Awaited<ReturnType<typeof argvInGroup>>;
    try {
      got = await call(
        runArgs({ kind, ...o.run }),
        stopping.signal,
        (text) => {
          printed = true;
          stream.add(text);
        },
        (text) => errors.write(text),
      );
    } finally {
      o.signal?.removeEventListener("abort", onStop);
      errors.end();
    }
    const last = stream.end();
    await finished(errors);
    if (ending) return end(ending, true);
    if (last !== "no result" && !last.isError && last.answer !== undefined) return end({ kind: "answer", answer: last.answer }, true);
    if (last !== "no result" && last.isError) return end({ kind: "failed", why: reportedError(last.answer || last.errors.join("\n")) }, true);
    if ("unreached" in got) return end({ kind: "failed", why: notStarted(got.unreached) }, printed);
    if ("cancelled" in got) return end({ kind: "stopped" }, true);
    return end({ kind: "failed", why: noAnswer(got.code, lines(kept())) }, true);
  };

  return { signIn, run: go, stop: started.stop };
}
