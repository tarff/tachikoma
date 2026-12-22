import { z } from "zod";
import type { PermissionGate } from "../core/permissions.js";
import type { Picture, ToolSpec } from "../core/types.js";
import type { Executor } from "../exec/executor.js";
import type { Workspace } from "../exec/workspace.js";

export interface ToolContext {
  root: string;
  executor: Executor;
  workspace: Workspace; // the project's files, which the file tools read, write and search (release 7 plan, Task 14)
  gate: PermissionGate;
  signal?: AbortSignal;
  // The parts of a result, for the shape hooks are sent (release 8b plan, choice 12): shell, write_file and delegate call it.
  report?: (parts: unknown) => void;
  // Called by a call that returns while its command or subagent still runs, started in the background or moved there,
  // so the lesson ask does not take it for a call that worked (PR #26 review, finding 5). A command moved there gives
  // `passed`, whether it has since ended with exit code 0, which the lesson ask reads at the turn's end and then takes
  // it for one that worked (the user's choice "Only if it passed", 2026-11-22).
  running?: (passed?: () => boolean) => void;
  // The lead's file copies (release 9 plan, step 12; Q2 (a)), given by the window's lead session alone: write_file and
  // edit_file call it after the permission answer and the stop check, just before the write, with the path they write.
  changing?: (abs: string) => Promise<Changing>;
  // The path read_file, write_file or edit_file acted on, as resolved, and whether it is outside the project, told once
  // the read came back or the write was made, for the `paths` skills a file switches on (release 10 plan, step 14; A7).
  // Given by the lead's session alone, for every call, hooks or none; unlike `report` it costs no read.
  touched?: (abs: string, outside: boolean) => void;
  // Files may have changed (release 11 plan, step 15; Q10 (i)): write_file and edit_file call it once a write inside
  // the project was made, and the shell tool once it has started a command. Given by the session for every call,
  // whatever else is on; a subagent's session tells nothing.
  mayHaveChanged?: () => void;
  // From now until the call it returns is made, the call only waits for a subagent (release 12a plan, step 15; A14): a
  // `delegate` call's wait for its subagent's answer. Given by the lead's session, and a writer's (release 12b plan,
  // step 25), so the budget controller does not count either as working while every call it has in flight only waits.
  waiting?: () => () => void;
  // Runs `fn` inside the merge lock of the folder these tools write in (release 12b plan, step 14; A6), `signal` ending
  // the wait: write_file and edit_file do their last part inside it, the path looked up again, an edit's old text read,
  // the Restore copy taken and the write, after the approval, and never ask while holding it. Given for the lead's
  // folder, and for a writing subagent's own copy; the session's Restore code puts files back inside the same call.
  locked?: <T>(fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
}

// The answer to "about to change this file": `refused`, why the file must not be written, as no record of a missing
// copy could be kept anywhere (Q20 (a)); `ended`, told how the write ended: the fingerprint of the bytes written,
// "threw", or "never" when a stop came while the copy was taken, so nothing was written (rev 3).
export interface Changing {
  refused?: string;
  ended(how: { sha256: string } | "threw" | "never"): void;
}

export interface Tool {
  spec: ToolSpec;
  // The text the model reads; with pictures, such as an MCP tool's answer, which the session passes on after the results
  // (release 8c plan, choice 10).
  run(input: unknown, ctx: ToolContext): Promise<string | { text: string; pictures: Picture[] }>;
  parallel?: boolean; // a reply's calls of it start together (delegate); other calls run one after another
  // Whether a call with this input is a hand-off to Claude Code, which the tool puts to its gate as an action no hook may
  // approve (release 12c plan, step 11; answers.md, answer 32): only then is a PreToolUse hook's ask on it put as that
  // action's question in place of the hook's own. No tool says so before step 17.
  handsOff?: (input: unknown) => boolean;
  // Set on a tool whose call ends the turn as stuck once it has run without error (release 13a plan, step 9): the reason,
  // from the input that ran. The reply's other calls run too, and every result is saved, before the turn ends.
  endsTurn?: (input: unknown) => string;
}

// A tool whose answer is text alone, as each of Tachikoma's own is.
export interface TextTool extends Tool {
  run(input: unknown, ctx: ToolContext): Promise<string>;
}

// An input the tool's schema refused, after which no PostToolUseFailure hook runs (Claude Code's hooks reference;
// release 8b plan, Task 7).
export class InvalidInput extends Error {}

// A tool whose input is checked against its schema before it runs. Model output is untrusted.
// An object schema, because both provider APIs require one for tool input.
export function defineTool<S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<string>,
): TextTool {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  return {
    spec: { name, description, inputSchema },
    async run(input, ctx) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) throw new InvalidInput(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
      return run(parsed.data, ctx);
    },
  };
}
