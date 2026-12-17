import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { Budget } from "../core/budget.js";
import { truncateLeaving } from "../core/session.js";
import type { Tasks } from "../core/tasks.js";
import { errorText } from "../core/types.js";
import { containerWhy, DELEGATE_DESCRIPTION, type WHERE } from "../core/writerText.js";
import type { ClaudeBoxInfo } from "../sandbox/claudeBox.js";
import { claudeImageFor } from "../sandbox/claudeImage.js";
import { docker, type DockerRun } from "../sandbox/docker.js";
import { NO_DOCKER } from "../sandbox/executor.js";
import { rules, type Site } from "../sandbox/sites.js";
import { workerEnv } from "../workers/claudeEnv.js";
import type { Program } from "../workers/claudeProgram.js";
import {
  DELEGATE_WORKER_READ,
  DELEGATE_WORKER_WRITE,
  failedLine,
  handOffDetail,
  handOffSummary,
  NOT_HANDED,
  notHandedTo,
  nothingLeft,
  notOnList,
  siteMissing,
  type WorkerForm,
  workerChoice,
  workerName,
} from "../workers/claudeText.js";
import { readWorker } from "../workers/names.js";
import { defineTool, type Tool, type ToolContext } from "./tool.js";

const READER =
  "Hand a search or reading task to a subagent, which has read_file, find_files and search_files and reports what it found with file paths and line numbers. Write the task for someone who has not seen this conversation, and give a description of a few words naming it, which is shown on screen. Several delegate calls in one reply run at the same time. With background: true the call returns at once and the answer comes in a later message; otherwise it waits for the answer.";

// What a hand-off to Claude Code needs from the launch (release 12c plan, step 17; cli.tsx gives it to the lead's tool
// alone): the user's list of workers, the program finder and the environment Tasks uses too, the budget, the folder as
// W96 names it, and with the sandbox on, the Claude Code box's information, the allowed sites in force, and, for tests,
// Docker's runner and the home the login file is looked for in.
export interface HandOffs {
  workers: readonly string[];
  program: (env: NodeJS.ProcessEnv) => Program | undefined;
  env: NodeJS.ProcessEnv;
  budget?: Budget;
  where: keyof typeof WHERE;
  box?: { info: ClaudeBoxInfo; sites: readonly Site[]; run?: DockerRun; home?: string };
}

// The one site Claude Code must reach under the allowed sites (Q3 answer 1): Anthropic's API, on an https address's
// port.
const ANTHROPIC: Site = { name: "api.anthropic.com", port: 443 };

// In a box, why it could not be given one, in W98's words in the plan's order (f, g, k, h, i), or undefined; nothing is
// started or built. As startClaudeBox looks (src/sandbox/claudeBox.ts): Docker gone or not answering since the launch,
// which the image's look counts as "not built", is said in W72's words with Docker's own, never as an image to build
// (step 15's review, answer 40). The login file is only checked to exist, never read.
async function boxRefusal(box: NonNullable<HandOffs["box"]>, form: WorkerForm): Promise<string | undefined> {
  const { info, sites, run = docker, home = os.homedir() } = box;
  if (info.network === "off") return NOT_HANDED.networkOff;
  if (typeof info.network === "object" && !rules.listed(sites, ANTHROPIC.name, ANTHROPIC.port)) return siteMissing(rules.siteText(ANTHROPIC));
  const image = await claudeImageFor({ tag: info.image, project: info.project }, run);
  if (image === "project") return NOT_HANDED.projectImage;
  if (!image.built) {
    const up = await run(["version", "--format", "{{.Server.Os}}"]).catch((err: Error) => ({ code: 1, out: "", err: errorText(err) }));
    if (up === "missing") return containerWhy(NO_DOCKER);
    if (up.code !== 0) return containerWhy((up.err.trim() || `exit code ${up.code}`).replace(/\.$/, ""));
    return NOT_HANDED.imageNotBuilt;
  }
  if (form === "plan" && !existsSync(path.join(home, ".claude", ".credentials.json"))) return NOT_HANDED.noLoginFile;
  return undefined;
}

// The lead's delegate tool (release 4 design, "Subagents and the delegate tool"). Several calls in one
// reply start together. With -p there is no later turn, so a background task runs in the foreground. When the launch gave
// Tasks a writer's kit (the sandbox off; release 12b plan, step 20) it offers `write` too, under W62's description, and
// passes it on, in the foreground, the background and under -p alike; without one it is as before. `parent`: a writer's
// own delegate (release 12b plan, step 24), whose subagents are started as that writer's, its id.
// Release 12c plan, step 17: `handOffs`, given to the lead's alone, with a list that is not empty, offers `worker`,
// plain text under W94, and W92 or W93 after the description; a writer's own and an empty list offer none, exactly as
// before, so a `worker` the model sends there is dropped by the schema (A18). With `worker`, the hand-off's refusals
// (W97 and W98, in the plan's order) are thrown as the call's failure, then the gate is asked about it as one no hook
// may approve (W95, W96; step 11), then Tasks starts it. A Claude Code task that failed or was not started is thrown as
// the call's failure too (A17); its answer is cut so W101, a writer's merge text and -p's note survive.
export function delegateTool(tasks: Tasks, opts: { headless: boolean; parent?: string; handOffs?: HandOffs }): Tool {
  const h = opts.parent === undefined && opts.handOffs?.workers.length ? opts.handOffs : undefined;
  const base = { description: z.string().min(1), task: z.string().min(1), background: z.boolean().optional() };
  const offered = h ? { worker: z.string().optional().describe(workerChoice([...h.workers])) } : {};
  const schema = tasks.writes ? z.object({ ...base, write: z.boolean().optional(), ...offered }) : z.object({ ...base, ...offered });
  // The hand-off's refusals, then its question: the worker as Tasks takes it, and as W91 shows it.
  const handOff = async (raw: string, input: { description: string; task: string }, writer: boolean, ctx: ToolContext) => {
    const listed = h!.workers.includes(raw) ? readWorker(raw) : undefined;
    if (!listed) {
      const named = readWorker(raw);
      throw new Error(notHandedTo(named ? workerName(named.form, named.model) : workerName("plan"), notOnList(raw, [...h!.workers])));
    }
    const { form, model } = listed;
    const shown = workerName(form, model);
    const refused = (reason: string) => new Error(notHandedTo(shown, reason));
    if (!h!.box && !h!.program(h!.env)) throw refused(NOT_HANDED.noProgram);
    if (form === "key" && !("env" in workerEnv("key", h!.env))) throw refused(NOT_HANDED.noKey);
    const limits = h!.budget?.snapshot();
    if (limits && limits.time.max === undefined && (limits.requests.max !== undefined || limits.cost.max !== undefined)) throw refused(NOT_HANDED.timeNeeded);
    const inBox = h!.box ? await boxRefusal(h!.box, form) : undefined;
    if (inBox !== undefined) throw refused(inBox);
    // Step 8's look. With nothing set aside, nothing left means spending alone has reached the limit: the admission
    // then throws that limit's own refusal (12a's), so W98j is never said with no task after "set aside for".
    const short = form === "key" ? h!.budget?.keyMoney() : undefined;
    if (short) {
      if (!short.tasks.length) h!.budget!.admitKey();
      throw refused(nothingLeft(short.spent, short.aside, short.tasks));
    }
    const detail = handOffDetail({ task: input.task, writer, where: h!.where, box: h!.box !== undefined, form });
    await ctx.gate.require({ kind: "shell", outside: false, summary: handOffSummary(shown, input.description), detail, noHookApproval: true }, ctx.signal);
    return { worker: { form, ...(model === undefined ? {} : { model }) }, shown };
  };
  const tool = defineTool(
    "delegate",
    `${tasks.writes ? DELEGATE_DESCRIPTION : READER}${h ? ` ${tasks.writes ? DELEGATE_WORKER_WRITE : DELEGATE_WORKER_READ}` : ""}`,
    schema,
    async (input, ctx) => {
      const { description, task, background = false } = input;
      const writes = "write" in input && input.write === true ? { writes: true } : {};
      const parent = opts.parent === undefined ? {} : { parent: opts.parent };
      const raw = (input as { worker?: string }).worker; // text or none, where the schema offers it
      const claude = h && raw !== undefined ? await handOff(raw, input, writes.writes === true, ctx) : undefined;
      const worker = claude ? { worker: claude.worker } : {};
      // Fail closed (release 12c plan, step 11; answers.md, answer 32): a PreToolUse hook's ask left open on the call's
      // gate, which no hand-off's question put, is put as the hook's own question before any task starts.
      await ctx.gate.hookAskFirst(ctx.signal);
      if (background && !opts.headless) {
        const { id } = tasks.start(task, { description, background: true, ...writes, ...parent, ...worker });
        ctx.running?.(); // not a call that worked, for the lesson ask (the user's choice "Yes, exclude it", 2026-11-22)
        return `Started ${id} in the background; its answer will come in a later message.`;
      }
      const t = tasks.start(task, { description, background: false, ...(ctx.signal ? { signal: ctx.signal } : {}), ...writes, ...parent, ...worker });
      // Only waiting for the subagent's answer, for working time (release 12a plan, step 15; A14).
      const waited = ctx.waiting?.();
      let r: Awaited<typeof t.done>;
      try {
        r = await t.done;
      } finally {
        waited?.();
      }
      // A Claude Code task that failed, or was not started, is the call's failure (A17): `{id} failed: ` before a
      // failure's text, the "was not started" frame alone; a writer's not-merged words are part of the text, last.
      if (claude && r.state === "failed") throw new Error(r.notStarted ? r.text : failedLine(t.id, r.text));
      // A failure is the answer too, so the lead knows; the error itself is logged as the subagent's.
      const answer = r.state === "failed" ? `${t.id} failed: ${r.text}` : r.text;
      // A background start has no answer yet, so it reports nothing and hooks get its text (release 8b plan, choice 11).
      ctx.report?.({ id: t.id, text: answer });
      const head = background ? `${t.id} ran in the foreground, since -p has no later turn to read a background answer in.\n\n` : "";
      // A hook's stop after the answer: the answer is cut first, so the session's cut of the whole result leaves the stop's
      // line after it (release 8b plan, Task 9's re-check). Any other result is cut by the session alone.
      if (r.stop) return `${head}${truncateLeaving(r.stop.answer, head.length + r.stop.line.length + 1)}\n${r.stop.line}`;
      // A Claude Code task's answer is cut the same way, before its last W101 line, so that line, a writer's merge text
      // after it and -p's note before it are left whole.
      const at = claude && r.state === "done" ? answer.lastIndexOf(`\n[${claude.shown} \u00b7 `) : -1;
      if (at >= 0) return `${head}${truncateLeaving(answer.slice(0, at), head.length + answer.length - at)}${answer.slice(at)}`;
      return `${head}${answer}`;
    },
  );
  // A call hands off exactly when it reaches the hand-off's question (step 11; answers.md, answer 32): `worker` one of
  // the list's names; any other is dropped (none offered) or refused before it (W98a).
  const handsOff = (input: unknown) => {
    const raw = typeof input === "object" && input !== null ? (input as { worker?: unknown }).worker : undefined;
    return typeof raw === "string" && h!.workers.includes(raw);
  };
  return { ...tool, parallel: true, ...(h ? { handsOff } : {}) };
}
