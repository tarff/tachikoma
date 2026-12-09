import { z } from "zod";
import { truncateLeaving } from "../core/session.js";
import type { Tasks } from "../core/tasks.js";
import { defineTool, type Tool } from "./tool.js";

// The lead's delegate tool (release 4 design, "Subagents and the delegate tool"). Several calls in one
// reply start together. With -p there is no later turn, so a background task runs in the foreground.
export function delegateTool(tasks: Tasks, opts: { headless: boolean }): Tool {
  const tool = defineTool(
    "delegate",
    "Hand a search or reading task to a subagent, which has read_file, find_files and search_files and reports what it found with file paths and line numbers. Write the task for someone who has not seen this conversation, and give a description of a few words naming it, which is shown on screen. Several delegate calls in one reply run at the same time. With background: true the call returns at once and the answer comes in a later message; otherwise it waits for the answer.",
    z.object({ description: z.string().min(1), task: z.string().min(1), background: z.boolean().optional() }),
    async ({ description, task, background = false }, ctx) => {
      if (background && !opts.headless) {
        const { id } = tasks.start(task, { description, background: true });
        ctx.running?.(); // not a call that worked, for the lesson ask (the user's choice "Yes, exclude it", 2026-11-22)
        return `Started ${id} in the background; its answer will come in a later message.`;
      }
      const t = tasks.start(task, { description, background: false, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      // Only waiting for the subagent's answer, for working time (release 12a plan, step 15; A14).
      const waited = ctx.waiting?.();
      let r: Awaited<typeof t.done>;
      try {
        r = await t.done;
      } finally {
        waited?.();
      }
      // A failure is the answer too, so the lead knows; the error itself is logged as the subagent's.
      const answer = r.state === "failed" ? `${t.id} failed: ${r.text}` : r.text;
      // A background start has no answer yet, so it reports nothing and hooks get its text (release 8b plan, choice 11).
      ctx.report?.({ id: t.id, text: answer });
      const head = background ? `${t.id} ran in the foreground, since -p has no later turn to read a background answer in.\n\n` : "";
      // A hook's stop after the answer: the answer is cut first, so the session's cut of the whole result leaves the stop's
      // line after it (release 8b plan, Task 9's re-check). Any other result is cut by the session alone.
      if (r.stop) return `${head}${truncateLeaving(r.stop.answer, head.length + r.stop.line.length + 1)}\n${r.stop.line}`;
      return `${head}${answer}`;
    },
  );
  return { ...tool, parallel: true };
}
