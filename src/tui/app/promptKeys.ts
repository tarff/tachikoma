import type { Key } from "ink";
import type { Fns } from "../App.js";
import { asBlock, lastTurn } from "../describe.js";
import { apply, type Editor, load, move, replace } from "../editor.js";
import { matches } from "../history.js";
import { type Command, commands, isScroll, keyList } from "../keys.js";
import { vertical } from "../layout.js";
import { commandMenu, listFolder, type Menu as MenuData, type Offers, offers, pathMenu } from "../menus.js";
import type { Now } from "../phase.js";
import { type Draft, joined, trimmed } from "../pictures.js";
import { promptWidth } from "../Prompt.js";
import { FOLLOWING } from "../view.js";
import { contextsOf, type Got, gray, SHORTEN_WORDS } from "./constants.js";
import type { UI } from "./state.js";

export const promptKeys = (ui: UI, fns: Fns) => {
  // Scroll's actions come only in full screen, where Scroll is in force (contextsOf, constants.ts).
  const run = (c: Command) => {
    if (isScroll(c)) return fns.scroll(c);
    const e = ui.editor.current;
    const menu = fns.menuFor(e);
    if (menu && (c === "up" || c === "down")) {
      ui.chosen.current = { text: e.text, at: Math.max(0, Math.min(menu.entries.length - 1, fns.chosenIn(e, menu) + (c === "up" ? -1 : 1))) };
      return;
    }
    if (menu && c === "submit") return menu.kind === "command" ? fns.send(load(e, menu.entries[fns.chosenIn(e, menu)]!.run!)) : fns.fill(menu, e);
    if (c === "mode") {
      ui.perm.current = ui.cycle[(ui.cycle.indexOf(ui.perm.current) + 1) % ui.cycle.length]!;
      ui.onMode(ui.perm.current);
      return fns.show({ text: `mode is now ${ui.perm.current}`, color: "muted", block: true }); // each press a block
    }
    // Alt+P is `/model` typed then: during a turn it waits in the queue, and like Enter it goes to the bottom.
    if (c === "models") return fns.command("/model");
    // Release 5 plan, Task 12; after a shortening, its summary until the next turn (release 8a plan, Task 13); the turn's
    // hook runs after its calls (release 8b plan, choice 24). Printed in classic as one block, an empty line above it, as
    // /tasks's lines are (TUI design pass, Task 14; output.ts, say), and so in full screen too where a question keeps the
    // view shut and they are said (handover.tsx, openDetail), which the view itself does not read.
    if (c === "lastTurn") {
      const s = ui.summary.current;
      const lines = asBlock(s === null ? lastTurn(ui.session.messages, ui.hooks?.runs, ui.run.options.names) : [gray(SHORTEN_WORDS.summary), gray(s)]);
      return ui.fullNow.current ? fns.openDetail(lines) : fns.show(...lines);
    }
    if (c === "todos") return void (ui.todos.current.hidden = !ui.todos.current.hidden);
    // A message starting with `?` needs a space typed first.
    if (typeof c === "object" && c.type === "insert" && c.text === "?" && !e.text)
      return fns.show(...asBlock(keyList(ui.table, contextsOf("prompt", ui.fullNow.current), fns.vimFirst(), ui.launchKeys.current).map(gray)));
    if (c === "up" && !e.text && ui.queue.current.length) return fns.restore();
    if (c === "up" || c === "down") {
      const to = vertical(e.text, promptWidth(ui.columns), e.cursor, c === "up" ? -1 : 1, ui.goal.current);
      if (to) {
        ui.editor.current = move(e, to.cursor);
        ui.goal.current = to.goal;
      } else fns.recall(c === "up" ? -1 : 1);
      return;
    }
    ui.goal.current = null;
    if (c === "search") {
      ui.search.current = { query: "", skip: 0, before: e };
      ui.step.current = null;
    } else if (c !== "submit") ui.editor.current = apply(e, c);
    // A backslash before Enter makes a new line in every terminal, in place of the backslash.
    else if (e.text.slice(0, e.cursor).endsWith("\\")) ui.editor.current = apply(apply(e, "backspace"), "newline");
    else fns.send(e);
  };

  // Whether what is typed waits in the queue: during a turn, and as long as a loop holds the foreground, between its turns
  // too (release 13a plan, part 2c, its D18), which it wakes.
  const waits = () => ui.working.current || ui.foreground.held;
  const wait = (d: Draft) => {
    ui.queue.current.push(d);
    ui.foreground.wake();
  };
  // What a loop has the window read at once (queue.ts, readAtOnce) goes past the queue, under whatever is said by then, at
  // the bottom, where it is seen.
  const atOnce = (d: Draft): boolean => {
    if (!fns.readAtOnce(d.text)) return false;
    ui.view.current = FOLLOWING;
    fns.endRun();
    void fns.submit(d);
    return true;
  };
  // A key bound to command:<name>, and Alt+P's /model, run the command as if typed then, the prompt's text left as it
  // is: during a turn it waits in the queue (choice 21). As typed, it brings the hint row's "?" (TUI design pass, Task 14).
  const command = (text: string) => {
    ui.typed.current = true;
    if (waits()) return void (atOnce({ text, spans: [] }) || wait({ text, spans: [] }));
    ui.view.current = FOLLOWING;
    void fns.submit({ text, spans: [] });
  };
  // The prompt goes with its pictures' spans; prompt history keeps its text only (release 6 plan, Task 14).
  const send = (e: Editor) => {
    ui.view.current = FOLLOWING; // sending a prompt goes to the bottom (release 5 design, "Scrolling")
    fns.keep(e.text);
    ui.editor.current = load(e, "");
    fns.freshText();
    if (!waits()) void fns.submit(e);
    else if (e.text.trim() && !atOnce(e)) wait(trimmed(e));
  };
  // Ctrl-C during a turn, or Up on an empty prompt: the queue comes back into the prompt, one entry a
  // line, after what is there, to edit or send, with its pictures' spans.
  const restore = () => {
    if (!ui.queue.current.length) return;
    const back = joined([ui.editor.current, ...ui.queue.current].filter((d) => d.text), "\n");
    ui.editor.current = { ...load(ui.editor.current, back.text), spans: back.spans };
    ui.queue.current = [];
    fns.freshText();
  };
  // A prompt a UserPromptSubmit hook blocked or stopped (release 8b plan, Task 8; design, "What a hook's answer does"; the
  // stop approved by the user, 2026-11-09): its words come back into the prompt, after what is there, as the queue does,
  // with its pictures' spans; the pictures it marked sent go with it again, those sent `before` it staying sent. The
  // prompts queued behind it come back after it, nothing sent, as Ctrl-C brings them back (the user's choice,
  // 2026-11-09). While the external editor has the prompt they wait for it to return, as its saved file takes the
  // prompt's place (handover.tsx, externalEditor; Task 8's code review).
  // `said`: false when the caller's own line says the words are back, as an MCP resource's or prompt's that could not be
  // read does (release 8c plan, "Lines this plan adds").
  const giveBack = (d: Draft, before: ReadonlySet<number>, said = true) => {
    for (const s of d.spans) if (!before.has(s.id)) ui.pictures.unmarkSent(s.id);
    const back = [d, ...ui.queue.current];
    ui.queue.current = [];
    if (ui.editingBack.current) ui.editingBack.current.push(...back);
    else fns.putBack(back, said);
  };
  // Given-back prompts into the prompt box as its text really is (Task 8's code review): Ctrl+R's search ends first, as
  // Ctrl-C ends it, so a match it gives cannot take their place, and a walk through the history ends with the draft it
  // kept, as Down past the newest prompt brings it back, so sending a recalled prompt cannot drop them. A recalled line
  // changed since, by typing or the external editor, is kept after the draft, before them (Task 8's re-check).
  const putBack = (given: Draft[], said = true) => {
    if (ui.search.current) fns.endSearch(ui.search.current.before);
    let back = given;
    const walk = ui.step.current;
    if (walk) {
      const shown = ui.editor.current;
      // A picture put in counts as a change, its marker's text aside (Task 8's last re-check).
      const edited = shown.text !== ui.history.current!.entries[walk.at] || shown.spans.length > 0;
      if (edited) back = [{ text: shown.text, spans: shown.spans }, ...back];
      ui.editor.current = { ...load(shown, walk.draft.text), spans: walk.draft.spans };
      ui.step.current = null;
    }
    const all = joined([ui.editor.current, ...back].filter((x) => x.text), "\n");
    ui.editor.current = { ...load(ui.editor.current, all.text), spans: all.spans };
    ui.goal.current = null;
    fns.freshText();
    if (said) fns.say(gray("Your words are back in the prompt box."));
  };
  const clear = (e: Editor) => {
    fns.keep(e.text);
    ui.editor.current = load(e, "");
    fns.freshText();
  };
  // Ctrl+S (release 6 design, "Stash"): a prompt with text goes into the slot whole, cursor and undo steps with it, and
  // an empty prompt takes the slot back; with text and a full slot the two swap, so nothing is lost (the design's
  // call). What the last delete took stays with the prompt, as load() keeps it. `typing: false`, so what is typed after
  // a restore is an undo step of its own, not part of the stashed prompt's last one. Where Up had got to goes with the
  // prompt and comes back with it, so the draft Up keeps is never dropped: after the line Up showed comes back, Down
  // past the newest brings the draft back (choice 31).
  const swapStash = (e: Editor) => {
    const back = ui.stash.current;
    if (!e.text && !back) return;
    ui.stash.current = e.text || ui.step.current ? { prompt: e, step: ui.step.current } : null;
    ui.editor.current = back ? { ...back.prompt, typing: false, killed: e.killed } : load(e, "");
    ui.goal.current = null;
    ui.step.current = back?.step ?? null;
    fns.freshText();
  };
  // Saved for Up and Ctrl+R, in this session and later ones: each sent prompt, and one cleared with
  // Ctrl-C or Esc Esc. The same prompt twice in a row is kept once, as Claude Code keeps it.
  const keep = (raw: string) => {
    const text = raw.trim();
    if (text && ui.history.current!.entries.at(-1) !== text) void ui.history.current!.add(text);
    ui.step.current = null;
  };

  // Up from the prompt's first row steps back through the history, Down from its last row forward,
  // and past the newest prompt back to what was being typed. A prompt comes back with the cursor at
  // its end.
  const recall = (dir: -1 | 1) => {
    const { entries } = ui.history.current!;
    const e = ui.editor.current;
    const at = (ui.step.current?.at ?? entries.length) + dir;
    ui.goal.current = null;
    if (at < 0 || (!ui.step.current && dir === 1)) return;
    fns.freshText();
    if (at < entries.length) {
      ui.step.current = { at, draft: ui.step.current?.draft ?? { text: e.text, spans: e.spans } };
      ui.editor.current = load(e, entries[at]!);
    } else {
      ui.editor.current = { ...load(e, ui.step.current!.draft.text), spans: ui.step.current!.draft.spans };
      ui.step.current = null;
    }
  };

  // The `/` or `@` menu for the prompt as it is, unless Esc closed it at this text. A folder is listed
  // again when the menu opens again, so it shows what is there then; the MCP servers' prompts and resources are as they
  // are now (release 8c plan, Task 13).
  const menuFor = (e: Editor): MenuData | null => {
    if (ui.closed.current !== e.text) ui.closed.current = null;
    if (ui.search.current || ui.closed.current !== null) return null;
    // Built only when the text opens a menu, and once for both (Task 13's re-check).
    let served: Offers | undefined;
    const got = () => (served ??= offers(ui.mcp?.servers));
    // The skills the user may type, between the commands and the servers' prompts (release 10 plan, step 15).
    const skills = () => ui.skills?.menu() ?? [];
    // A server's prompt a skill takes is left out, by the lookup typing it uses (queue.ts, typable).
    const find = (spelling: string) => ui.skills?.find(spelling);
    return commandMenu(e.text, e.cursor, () => got().prompts, skills, find)
      ?? pathMenu(e.text, e.cursor, fns.list, () => got().resources);
  };
  const list = (folder: string) => {
    if (ui.listed.current?.folder !== folder) ui.listed.current = { folder, listing: listFolder(ui.root, folder) };
    return ui.listed.current.listing;
  };
  const chosenIn = (e: Editor, m: MenuData) => Math.min(ui.chosen.current.text === e.text ? ui.chosen.current.at : 0, m.entries.length - 1);
  // Tab, and Enter on a path: the chosen entry in place of what it completes.
  const fill = (m: MenuData, e: Editor) => {
    const entry = m.entries[fns.chosenIn(e, m)]!;
    if (!entry.error) ui.editor.current = replace(e, m.from, entry.fill);
  };

  // What the search shows in the prompt: the match, with the cursor at its end, or, with no match,
  // the prompt as it was.
  const shown = (): Editor => {
    const s = ui.search.current!;
    const match = matches(ui.history.current!.entries, s.query)[s.skip];
    return match === undefined ? s.before : load(s.before, match);
  };
  const endSearch = (e: Editor) => {
    ui.search.current = null;
    ui.editor.current = e;
    fns.freshText();
  };
  // Ctrl+R's keys, as Claude Code's search has them (interactive-mode.md): typing searches, Ctrl+R
  // finds an older match, Enter sends the match, Tab or Esc puts it in the prompt to edit, and Ctrl-C,
  // or Backspace with nothing searched for, gives back what was typed before. In full screen the conversation behind
  // the search scrolls (the user's choice, release 5); in classic mode Scroll is not in force, and the scroll keys do
  // nothing here, as in release 4.
  const searchKey = (h: Now, got: Got, ch: string, key: Key) => {
    const s = ui.search.current!;
    if (got && "typed" in got) return void Object.assign(s, { query: s.query + got.typed, skip: 0 });
    if (got && "pending" in got) return;
    const a = got?.action;
    if (a === "historySearch:cancel") return fns.endSearch(s.before);
    if (a === "historySearch:accept") return fns.endSearch(fns.shown());
    if (a === "historySearch:next") return void (s.skip = Math.max(0, Math.min(s.skip + 1, matches(ui.history.current!.entries, s.query).length - 1)));
    if (a === "historySearch:execute") {
      const e = fns.shown();
      fns.endSearch(e);
      return fns.send(e);
    }
    if (a) return fns.everywhere(a, h);
    for (const c of commands(ch, key)) {
      if (typeof c === "object") Object.assign(s, { query: s.query + c.text, skip: 0 });
      else if (c === "backspace" && !s.query) return fns.endSearch(s.before);
      else if (c === "backspace") Object.assign(s, { query: [...s.query].slice(0, -1).join(""), skip: 0 });
      else if (c === "submit") {
        const e = fns.shown();
        fns.endSearch(e);
        return fns.send(e);
      }
    }
  };
  return {
    run, command, send, restore, giveBack, putBack, clear, swapStash, keep, recall, menuFor, list, chosenIn, fill, shown,
    endSearch, searchKey,
  };
};
