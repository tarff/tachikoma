import stringWidth from "string-width";
import { visible } from "../core/permissions.js";
import { segmenter } from "./editor.js";
import { urls } from "./links.js";
import type { TaskRow } from "./TaskPanel.js";
import type { TodoRow } from "./TodoList.js";
import { columnsAt, wrap } from "./view.js";

// The prompt as the screen shows it (release 3 design, "Multi-line"): rows of at most `width`
// columns, wrapped at the column, not at a word, and a new row at each line break. Control characters
// show as the escapes the scrollback uses, and take the columns those take. `width` leaves out the
// column the cursor needs after a full row, so a place is always on screen.

export interface Place {
  row: number;
  col: number;
}

export interface Layout {
  rows: string[]; // what each row shows
  places: Map<number, Place>; // every place between characters, by its index in the text
}

export function layout(text: string, width: number): Layout {
  const rows = [""];
  const places = new Map<number, Place>();
  let col = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    if (segment === "\n") {
      places.set(index, { row: rows.length - 1, col });
      rows.push("");
      col = 0;
      continue;
    }
    const shown = visible(segment);
    const w = stringWidth(shown);
    if (col > 0 && col + w > width) {
      rows.push("");
      col = 0;
    }
    places.set(index, { row: rows.length - 1, col }); // the place before a character is where it is drawn
    rows[rows.length - 1] += shown;
    col += w;
  }
  places.set(text.length, { row: rows.length - 1, col });
  return { rows, places };
}

// The cursor one row up (-1) or down (1), at the column `goal` (the column the moves started from),
// or at the end of a row too short for it. Null when there is no row there: Up and Down then step
// through the history instead.
export function vertical(text: string, width: number, cursor: number, dir: -1 | 1, goal: number | null): { cursor: number; goal: number } | null {
  const { places } = layout(text, width);
  const from = places.get(cursor)!;
  const aim = goal ?? from.col;
  const best = placeOn(places, from.row + dir, aim);
  return best === null ? null : { cursor: best, goal: aim };
}

// The place on screen row `row` at column `col`: before the character drawn there, or the row's
// last place for a column past its end, where a click in the prompt goes too (release 5 design,
// "Clicking"). Null when there is no such row.
export function placeOn(places: Map<number, Place>, row: number, col: number): number | null {
  let best: number | null = null;
  for (const [index, p] of places) {
    if (p.row !== row) continue;
    if (best === null || (p.col <= col && p.col > places.get(best)!.col)) best = index;
  }
  return best;
}

// Which rows of a prompt taller than its space are shown (release 3 design, "The prompt's space"):
// `space` rows from `top`, keeping the cursor's row in view, moved from the window shown before (its
// `top`) only as far as the cursor needs. A row cut off above or below gives its place to a count of
// the rows hidden there, itself included, when there are three rows or more: the cursor's row always
// stays between the counts.
export function scroll(total: number, space: number, cursor: number, top: number): { top: number; above: number; below: number } {
  if (total <= space) return { top: 0, above: 0, below: 0 };
  const marks = space >= 3;
  const clamp = (t: number) => Math.min(Math.max(t, 0), total - space);
  let t = clamp(top);
  const first = t + (marks && t > 0 ? 1 : 0); // the first and last rows of text shown
  const last = t + space - 1 - (marks && t + space < total ? 1 : 0);
  if (cursor < first) t = clamp(!marks ? cursor : cursor > 1 ? cursor - 1 : 0);
  else if (cursor > last) t = clamp(cursor - space + (marks && cursor < total - 1 ? 2 : 1));
  return { top: t, above: marks && t > 0 ? t + 1 : 0, below: marks && t + space < total ? total - (t + space - 1) : 0 };
}

// What the App draws, for the frame's sums below. The task panel and the to-do list say what they draw in so many rows
// (TaskPanel.tsx, taskRows; TodoList.tsx, todoRows), the to-do list nothing while Ctrl+T hides it or every item is done.
export interface FrameIn {
  rows: number; // the terminal's
  columns: number;
  full: boolean; // full screen
  promptRows: number; // the rows of the prompt drawn (layout, above), which during Ctrl+R's search is the match
  cursorRow: number; // the cursor's row among them
  promptTop: number; // the prompt window's first row last frame, which scroll() moves from
  working: boolean; // the working line
  liveRows: number; // the open run's live row, drawn above the working line (release 8c plan, choice 67; Task 17)
  toolLine: boolean; // a tool line to draw, when there is room for it: never under the model list
  detail: boolean; // the detail view, which draws no prompt
  hint: boolean; // a line for the hint row; whether there is one does not depend on the rows left for the queue
  statusRows: number; // the status line's rows, one or two (StatusLine.tsx, statusLines)
  menu: number | null; // an open menu's entries
  taskRows: (rows: number) => TaskRow[];
  todoRows: (rows: number) => TodoRow[];
  queued: number;
  pickerNeeded: number | null; // while the model list is open, the rows it needs: in full screen all of them unfiltered
  question: boolean; // a question drawn in the prompt's place
  askedText: string | null; // in full screen, the question's line, unless the model list is open
  askedShort: string | null; // the line it would show instead if too long to fit, while it can still move into the conversation
  askedWarnings: string[]; // the question's red lines, drawn above its line wherever askedText is (release 7 plan, Task 8)
  // Its grey lines, drawn above any red lines: auto mode's pause (Task 10) or a merge's note, and a merge question's
  // changes key (release 12b plan, step 20), a row each.
  askedNote: number;
}

export interface FrameOut {
  rules: boolean; // the prompt's two lines drawn, the one above it and the one below (TUI design pass, Task 4)
  tooled: boolean; // the tool line drawn
  hinted: boolean; // the hint row drawn
  menuRows: number;
  panel: TaskRow[];
  promptSpace: number; // the rows the prompt may take (Prompt.tsx, space)
  promptShown: number; // the rows it draws
  promptWindow: { top: number; above: number; below: number }; // which of its rows, as scroll() gives them
  todoShown: TodoRow[];
  left: number; // the rows left for the queue, which the hint reads; below zero when even the prompt is cut
  queuedShown: number; // the queue's rows, the last saying how many more there are when they do not all fit
  pickerRows: number;
  questionFits: boolean; // the question's line leaves the conversation its one row
  asked: string[]; // the rows of the question's line drawn: its short line's, when it does not fit and can move
  askedLinks: { start: number; end: number; link: string; id: string }[][]; // each row's links (rowLinks, below)
  warned: string[]; // the red lines drawn above it, a row each, the last saying how many more when they do not all fit
  noted: number; // its grey lines drawn, the first first, a row each above any red lines, while there is a row for one
  viewHeight: number; // the conversation's rows, in full screen
  promptFirst: number; // the prompt's first row, under its upper line when that is drawn
}

// The red lines in `room` rows: all when they fit, or else all but the last row's worth and that row counting the rest,
// which is never one, as the count takes a line's place; with room for one row only, it counts them all.
function fewest(lines: string[], room: number): string[] {
  if (lines.length <= room) return lines;
  if (room === 0) return [];
  if (room === 1) return [`${lines.length} dangers`];
  return [...lines.slice(0, room - 1), `…and ${lines.length - room + 1} more dangers`];
}

// The links on each row of a question's line wrapped at `width` (clickable links plan, Task 5): each address urls()
// finds in the whole line, cut to the rows it is drawn over, by offsets into each row's drawn text, where a tab is the
// spaces to its stop (view.ts, wrap). Its id is `q-<its start in the line>`, made before it is cut, so an address
// wrapped over two rows is one link on both, where a row's own offsets start at 0 (second review, finding 4).
function rowLinks(text: string, rows: { start: number; end: number }[], width: number) {
  const found = urls(text);
  return rows.map((r) => {
    const at: number[] = []; // where each place in the row's part of the line is in its drawn text
    let drawn = 0;
    let col = 0;
    for (const { segment, index } of segmenter.segment(text.slice(r.start, r.end))) {
      for (let k = 0; k < segment.length; k++) at[index + k] = drawn + k;
      const w = columnsAt(segment, col, width);
      drawn += segment === "\t" ? w : segment.length;
      col += w;
    }
    at[r.end - r.start] = drawn;
    return found.flatMap((u) => {
      const from = Math.max(u.start, r.start);
      const to = Math.min(u.end, r.end);
      if (from >= to) return [];
      return [{ start: at[from - r.start]!, end: at[to - r.start]!, link: u.link, id: `q-${u.start}` }];
    });
  });
}

// The frame's rows. The prompt's space (release 3 design): the live part stays a row shorter than the terminal, since at
// full height Ink draws the whole scrollback again each time. First the status line and the working line; the tool line
// when there is room for it, the hint line and the cursor's row; the hint line when there is room for it and the
// cursor's row (under the detail view, which draws no prompt, there is no cursor's row to keep); then an open menu, with
// the prompt cut to the cursor's row; then the task panel (release 4 design, "On screen"); then the prompt; then the
// to-do list, which gives way before the prompt does; then the queue, the last row saying how many more there are when
// they do not all fit. The model list fills the rows above the status line itself. In full screen a row fewer is given
// out: the conversation's, the least it has (release 5 design, "The screen").
//
// Full screen: the conversation takes every row of the frame the live area does not draw, at least one. The live area's
// rows are counted as they are drawn; under the detail view only the working line, while something runs, and the key
// row in the hint's place (release 5 plan, Task 12). A question is wrapped and drawn a row a Text, so its rows are known;
// one whose rows would leave the conversation less than its one row draws its short line instead, when it has one to
// move to (release 5 plan, Task 11). The model list takes the rows it needs, up to all but the conversation's least row,
// its filter line and the status line (release 5 plan, choice 19).
// A dangerous command's red lines above a question are drawn a row each, cut at the box's inner width as Ink's
// truncate-end cuts (release 7 plan, Task 8 and choice 63). At least one red row is always kept: the tool line and the
// hint row count, in place of the cursor's row, the question's own rows (its short line's, when it can move) and one red
// row, so they give way first; the working line, not drawn under a question, counts none then; and the red row counts in
// whether the question fits, so one that would leave none moves to its short line. The red lines take the rows the
// question leaves beyond the conversation's one, as fewest() above shares them; none only when the short line itself
// fills the terminal. A question's grey line, auto mode's pause (Task 10), counts as one of the question's own rows, as the
// first red row does, and is cut as the red lines are; it is drawn only when there is a row for it beyond the
// conversation's one and beyond the red row always kept, so a red row comes first. The gate never sends it with red lines
// today (a paused question has no dangers), but the frame takes both.
//
// While the prompt is drawn (no question, list, form or detail view in its place) a line goes above it and one below, both
// or none, only in rows the frame leaves over once everything else has the rows it has without them: the queue, the to-do
// list, the menu, the task panel, the prompt's own rows, the tool line and the hint row, and in full screen the
// conversation's one row. So nothing that says something is lost to a line (TUI design pass, Task 4 and choice P5, the
// user's reading "Give way for all"); with them, the conversation has two rows fewer.
export function frame(i: FrameIn): FrameOut {
  const without = frameWithoutLines(i);
  const prompt = !i.question && !i.detail && i.pickerNeeded === null;
  // viewHeight is the rows the live area leaves of the frame (at least one): in full screen the conversation keeps one.
  if (!prompt || without.viewHeight - 2 < (i.full ? 1 : 0)) return without;
  return {
    ...without,
    rules: true,
    viewHeight: Math.max(1, without.viewHeight - 2),
    promptFirst: without.promptFirst + 1 - (i.full ? 2 : 0), // under the upper line, the conversation two rows shorter
  };
}

// The frame as frame() lays it out first, with no lines around the prompt.
function frameWithoutLines(i: FrameIn): FrameOut {
  const reds = i.askedText === null ? [] : i.askedWarnings;
  const note = i.askedText !== null ? i.askedNote : 0;
  // The question is drawn in a rounded box (TUI design pass, Task 9): its text in the terminal's columns less a border
  // and a space of padding each side, and the box's top and foot count as two more of the question's own rows.
  const linesOf = (text: string | null) => (text === null ? [] : wrap(text, i.columns - 4, false).map((r) => r.text));
  const box = i.askedText === null ? 0 : 2;
  const base = i.rows - 1 - i.statusRows - (i.working && !i.question ? 1 : 0) - i.liveRows - (i.full ? 1 : 0);
  // The rows kept below the tool line and the hint: the cursor's, while the prompt is drawn, or a question's least. In
  // classic mode, where the frame is given no question's line, that is the box's two rows and one of the question's; its
  // other rows, a long line's, its grey line and its red lines, are not counted (Task 9's code review).
  const classicQuestion = i.question && !i.full && i.pickerNeeded === null;
  const cursor = i.askedText !== null ? box + note + linesOf(i.askedShort ?? i.askedText).length + Math.min(1, reds.length) : classicQuestion ? 2 + 1 : i.detail ? 0 : 1;
  const tooled = i.toolLine && base >= 1 + cursor + (i.hint ? 1 : 0);
  const room = base - (tooled ? 1 : 0);
  const hinted = i.hint && room >= 1 + cursor;
  const space = Math.max(1, room - (hinted ? 1 : 0));
  const menuRows = i.menu !== null ? Math.min(i.menu, Math.max(1, space - 1)) : 0;
  const panel = i.taskRows(Math.max(0, space - 1 - menuRows));
  const promptRoom = i.menu !== null ? 1 : space - panel.length;
  // In full screen the prompt draws at most half the terminal's rows, Math.floor(rows / 2), and at least one; a longer
  // prompt scrolls in its box, so the conversation stays readable (release 7 plan, choice 120, the user's hand check).
  // The rules above still apply when they give less: a menu cuts it to the cursor's row, the panel takes its rows first.
  // The to-do list and the queue still give way to the whole prompt, as before, so the rows it frees go to the conversation.
  const promptSpace = i.full ? Math.min(promptRoom, Math.max(1, Math.floor(i.rows / 2))) : promptRoom;
  const promptShown = Math.min(i.promptRows, Math.max(1, promptSpace));
  const promptLeft = space - menuRows - panel.length - Math.min(i.promptRows, promptRoom);
  const todoShown = i.todoRows(promptLeft);
  const left = promptLeft - todoShown.length;
  const queuedShown = i.queued <= left ? i.queued : Math.max(0, left);
  // The frame's row short, the conversation's, the filter line and the status line's.
  const pickerRows = i.pickerNeeded === null ? 0 : Math.max(1, Math.min(i.pickerNeeded, i.rows - 1 - 1 - 1 - i.statusRows - (hinted ? 1 : 0)));
  const abovePrompt = i.liveRows + (i.working ? 1 : 0) + todoShown.length + queuedShown; // the live area's rows drawn above the prompt
  const live = (askedRows: number) =>
    (i.pickerNeeded !== null ? pickerRows + 1 : i.question ? askedRows : i.detail ? (i.working ? 1 : 0) : abovePrompt + promptShown + menuRows + panel.length) +
    (hinted ? 1 : 0) + i.statusRows + (tooled ? 1 : 0);
  const questionFits = i.askedText === null || i.rows - 1 - live(box + note + linesOf(i.askedText).length + Math.min(1, reds.length)) >= 1; // as viewHeight, below
  const line = questionFits || i.askedShort === null ? i.askedText : i.askedShort;
  const wrapped = line === null ? [] : wrap(line, i.columns - 4, false);
  const asked = wrapped.map((r) => r.text);
  const noted = Math.max(0, Math.min(note, i.rows - 1 - live(box + asked.length + Math.min(1, reds.length)) - 1)); // 1: the conversation's least row
  const warned = fewest(reds, Math.max(0, i.rows - 1 - live(box + noted + asked.length) - 1));
  const viewHeight = Math.max(1, i.rows - 1 - live(box + noted + warned.length + asked.length));
  return {
    rules: false,
    tooled,
    hinted,
    menuRows,
    panel,
    promptSpace,
    promptShown,
    promptWindow: scroll(i.promptRows, promptShown, i.cursorRow, i.promptTop),
    todoShown,
    left,
    queuedShown,
    pickerRows,
    questionFits,
    asked,
    askedLinks: line === null ? [] : rowLinks(line, wrapped, i.columns - 4),
    warned,
    noted,
    viewHeight,
    promptFirst: (i.full ? viewHeight : 0) + abovePrompt,
  };
}
