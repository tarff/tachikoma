import { Text } from "ink";
import { useContext } from "react";
import { UNITS_PER_DOLLAR } from "../core/budget.js";
import { visible } from "../core/permissions.js";
import type { CommandTask, Task, TaskState } from "../core/tasks.js";
import { WRITER_STATES } from "../core/writerText.js";
import { rowPlanCost, workerName } from "../workers/claudeText.js";
import { type McpNames, shownName, target } from "./describe.js";
import { costText, k } from "./StatusLine.js";
import { type Role, ThemeContext } from "./theme.js";
import { elapsed } from "./WorkingLine.js";

export interface TaskRow {
  mark: string;
  text: string;
  color: Role;
}

// The tool line's marks (ToolLine.tsx), and a grey one for a subagent waiting for a place.
const MARKS: Record<TaskState, Omit<TaskRow, "text">> = {
  waiting: { mark: "◐", color: "muted" },
  running: { mark: "◐", color: "warning" },
  done: { mark: "✓", color: "success" },
  failed: { mark: "✗", color: "error" },
  stopped: { mark: "⊘", color: "muted" },
};

const live = (t: Task) => t.state === "running" || t.state === "waiting";

// The panel under the prompt (release 4 design, "On screen"): two lines for each subagent or command still on it,
// running ones first, then "+N more" in the last line when not all fit. What the model wrote is
// escaped, and a description or command is kept to its first line. `now` is the screen's clock, which may have
// last ticked just before a subagent started. `names`: an MCP call's server and tool (describe.ts; choice 68). `root`:
// the project's folder, which an edit's or a write's file is named from, as on its row (describe.ts, target; TUI design
// pass, Task 8). A writer's own subagents follow it, indented two spaces, running ones first among them too (release 12b
// plan, step 24); one whose writer is not on the panel stands alone.
export function taskRows(tasks: Task[], rows: number, now: number, names?: McpNames, root?: string): TaskRow[] {
  const on = tasks.filter((t) => t.shown);
  const livesFirst = (list: Task[]) => [...list.filter(live), ...list.filter((t) => !live(t))];
  const under = (t: Task, id: string) => t.kind === "subagent" && t.parent === id;
  const nested = (t: Task) => t.kind === "subagent" && t.parent !== undefined && on.some((p) => p.id === t.parent);
  const ordered = livesFirst(on.filter((t) => !nested(t))).flatMap((t) => [t, ...livesFirst(on.filter((c) => under(c, t.id)))]);
  const rowsOf = (t: Task) => taskRow(t, now, names, root).map((r) => (nested(t) ? { ...r, mark: `  ${r.mark}` } : r));
  if (ordered.length * 2 <= rows) return ordered.flatMap(rowsOf);
  if (rows <= 0) return [];
  const fit = Math.floor((rows - 1) / 2);
  return [...ordered.slice(0, fit).flatMap(rowsOf), { mark: " ", text: `+${ordered.length - fit} more`, color: "muted" }];
}

// One subagent's or command's two lines, for the panel and for /tasks: its number and description, then under it
// its model, time, tokens and cost, and while it runs its latest tool call, an MCP call's by its server and tool as the
// server gives them (release 8c plan, Task 18; choice 68).
export function taskRow(t: Task, now: number, names?: McpNames, root?: string): TaskRow[] {
  if (t.kind === "command") return commandRow(t, now);
  const head = { ...MARKS[t.state], text: `${t.id} ${visible(t.description.split(/\r?\n/)[0] ?? "")}` };
  // A Claude Code task by its W91 name, its model after the first colon (release 12c plan, step 19).
  const colon = t.model.indexOf(":");
  const model = visible(t.claude ? workerName(t.claude, colon === -1 ? undefined : t.model.slice(colon + 1)) : t.model.slice(colon + 1));
  if (t.state === "waiting") return [head, { mark: " ", text: `⎿ ${model} · waiting`, color: "muted" }];
  // A writer's state, W76, in the same place, while it does more than run its session (release 12b plan, step 20).
  if (t.state === "running" && t.stage) return [head, { mark: " ", text: `⎿ ${model} · ${WRITER_STATES[t.stage]}`, color: "muted" }];
  const tool = t.state === "running" && t.lastTool ? ` · ${visible([shownName(t.lastTool.name, names), target(t.lastTool.name, t.lastTool.input, root)].filter(Boolean).join(" "))}` : "";
  // A plan task's cost, W102: `plan` alone until Claude Code reports a figure (answers.md item 47); a key task's as
  // today.
  const cost = t.claude !== "plan" ? costText(t.model, t.cost, t.costUnknown) : t.listReported ? rowPlanCost(Math.round(t.cost * UNITS_PER_DOLLAR)) : "plan";
  return [head, { mark: " ", text: `⎿ ${model} · ${elapsed(Math.max(0, (t.ended ?? now) - t.started))} · ↓ ${k(t.output)} tokens · ${cost}${tool}`, color: "muted" }];
}

// A command's (background commands plan, choice 18): its number and first line, then `shell`, its exit code once it
// ended with one, and its time. One stopped, killed or whose run failed has no code, and its mark says how it ended.
function commandRow(t: CommandTask, now: number): TaskRow[] {
  const code = typeof t.code === "number" ? ` · exit code ${t.code}` : "";
  return [
    { ...MARKS[t.state], text: `${t.id} ${visible(t.command.split(/\r?\n/)[0] ?? "")}` },
    { mark: " ", text: `⎿ shell${code} · ${elapsed(Math.max(0, (t.ended ?? now) - t.started))}`, color: "muted" },
  ];
}

export function TaskPanel({ rows }: { rows: TaskRow[] }) {
  const { palette } = useContext(ThemeContext);
  return rows.map((r, i) => (
    <Text key={i} wrap="truncate-end">
      <Text color={palette[r.color]}>{r.mark}</Text> {r.text}
    </Text>
  ));
}
