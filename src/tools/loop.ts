import { z } from "zod";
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
