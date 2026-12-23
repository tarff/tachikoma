import { z } from "zod";
import { parseTime } from "../core/budgetText.js";
import { WAIT_NOTE, WAIT_TIME, waitDescription, waitRefused, waitSet } from "../core/loopText.js";
import { truncate } from "../core/session.js";
import { defineTool, type Tool } from "./tool.js";

const REPORT = z.object({ reason: z.string().trim().min(1).describe("Why you are stuck.") });

// A loop's way out for the model (release 13a plan, step 9; W43, approved by the user on 2026-12-22): a call that worked
// ends the turn as stuck, with its reason (Session.send). Offered only in a loop.
export const reportStuckTool: Tool = {
  ...defineTool(
    "report_stuck",
    "Report that you cannot make further progress on this task, with the reason. It ends your turn. Use it only when trying again would not help.",
    REPORT,
    async () => "Reported.",
  ),
  endsTurn: (input) => REPORT.parse(input).reason,
};

// How a timer loop's model chooses the wait before the next round, in milliseconds, with a note for it (release 13a
// plan-stage2a, piece 1; W44). Each call `store` is given replaces the one before, its note too; a refused one is not
// given. An error `store` throws comes out of the call as it is.
export const nextWaitTool = (shortest: number, longest: number, store: (choice: { wait: number; note: string | null }) => void): Tool =>
  defineTool(
    "next_wait",
    waitDescription(shortest, longest),
    z.object({ wait: z.string().describe(WAIT_TIME), note: z.string().optional().describe(WAIT_NOTE) }),
    async ({ wait: value, note }) => {
      let wait: number;
      try {
        wait = parseTime(value, "wait");
      } catch {
        return waitRefused(shortest, longest, value);
      }
      if (wait < shortest || wait > longest) return waitRefused(shortest, longest, value);
      store({ wait, note: note === undefined ? null : truncate(note) });
      return waitSet(wait);
    },
  );
