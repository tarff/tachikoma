import { z } from "zod";
import type { Search, Searched } from "../search/search.js";
import { SEARCH_WORDS as W } from "../search/words.js";
import { defineTool, type TextTool } from "./tool.js";

// The SearchCode tool (release 11 plan, step 14; the design, "What the user sees"): a question in plain words, answered
// by search's service (step 13) with the project's best-matching files. It asks the gate about a read inside the
// project, as find_files and search_files do, so it is never asked about in any mode. Not one of TOOLS or
// SUBAGENT_TOOLS: the launch registers it with the lead's session alone (plan 2b item 11). Every line it says is
// search's own (words.ts). A plain answer (no index yet, being rebuilt or set up again, no files match) is text; a
// search that could not be done is the call's error (plan 2b item 22), thrown as every tool's error is. Search gone
// off is text too: the service has already said it in its own error row (the user's choice at step 14).

const NAME = "SearchCode";

export interface SearchCodeOptions {
  // Search's service; the tool asks it questions only.
  search: Pick<Search, "ask">;
  // Copy mode, where the description says the index shows the project as it was before this session's changes are
  // applied (the user's answer at step 9).
  copy: boolean;
}

// What the model reads for each answer of the service, or the error the call ends with.
function worded(r: Searched): string {
  switch (r.is) {
    case "found":
      return r.text; // the process's lines, unchanged
    case "no index":
      return W.noIndex;
    case "rebuilding":
      return W.rebuilding;
    case "setting up again":
      return W.settingUpAgain;
    case "no files match":
      return W.noMatch;
    case "unreadable":
      throw new Error(W.unreadable(r.why));
    case "no room":
      throw new Error(W.noRoom(r.why));
    case "another encoder":
      throw new Error(W.otherEncoderNow(r.why));
    case "no answer":
      throw new Error(W.noAnswer(r.reason));
    case "off":
      return r.reason; // already search's own line, its row already written by the service (the user's choice)
    case "withheld":
      throw new Error(W.withheld(NAME));
    case "cancelled":
      throw new Error("Cancelled"); // as memory's tools end a cancelled call (tools/memory.ts)
  }
}

export function searchCodeTool(o: SearchCodeOptions): TextTool {
  return defineTool(
    NAME,
    W.description(o.copy),
    z.object({ question: z.string().min(1) }),
    async ({ question }, ctx) => {
      const { outside, shown } = await ctx.workspace.resolve(".");
      await ctx.gate.require({ kind: "read", outside, summary: `search ${shown}` }, ctx.signal);
      return worded(await o.search.ask(question, ctx.signal));
    },
  );
}
