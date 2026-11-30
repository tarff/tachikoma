import { Box, Text, useInput, usePaste, useWindowSize } from "ink";
import { useContext, useRef, useState } from "react";
import { REWIND_WORDS, SESSION_WORDS } from "./app/constants.js";
import { type Bindings, strokeOf } from "./bindings.js";
import { screen } from "./describe.js";
import { both, named, pieces } from "./keys.js";
import type { PickerKey } from "./ModelPicker.js";
import { ThemeContext } from "./theme.js";
import { edgeBroken, wrap } from "./view.js";

// /rewind's list (release 9 plan, step 16; design, "The list"): the conversation's prompts, oldest at the top and the
// newest at the bottom, chosen at first (plan, assumption 2); each row the prompt's first line, with the count of
// files the lead changed from it on under it when there is one. Enter shows the picked prompt's choices in the same
// list, with any "not offered" line above them; Esc there goes back to the prompts, and Esc in the prompts closes. Up,
// Down, Enter and Esc as Select's keys are bound, the App handing it the keys it finds in the table, and a paste
// dropped, as /resume's list does (SessionList.tsx). The words are approved ones (release 9 plan, section 3;
// rewindWords.ts).

export type Choice = (typeof REWIND_WORDS.choices)[number];
// A prompt as the list shows it: its number, its words as typed, and how many files the lead changed from it on.
export interface Listed {
  n: number;
  words: string;
  files: number;
}
// What a picked prompt offers: its choices, and the line saying why the code choices are left out, when they are.
export interface Offer {
  choices: readonly Choice[];
  note?: string;
}

// A prompt's first line, escaped as SessionList escapes the user's text, for one row.
const shown = (text: string) => screen({ text: text.split(/\r\n?|\n/, 1)[0]!, oneLine: true }).text;

export function PromptList({
  prompts,
  offer,
  bindings,
  onPick,
  onClose,
  keys,
  maxRows,
}: {
  prompts: Listed[]; // oldest first
  offer: (n: number) => Offer; // asked when a prompt is picked (release 9 plan, step 19: worked out then)
  bindings: Bindings; // the table of keys, for Select's keys and the names the hint gives them
  onPick: (n: number, choice: Choice) => void;
  onClose: () => void;
  keys?: { current: ((k: PickerKey) => void) | null };
  maxRows: number; // the rows for the heading and the list, as SessionList's: the App's frame adds one for the hint
}) {
  const { palette } = useContext(ThemeContext);
  const { columns } = useWindowSize(); // the terminal's, as the App's (app/state.ts)
  // Each key reads and changes this at once, as in SessionList: several keys can arrive before the screen is drawn
  // again. `picked`: the prompt whose choices are shown, with what it offers.
  const state = useRef<{ at: number; first: number; picked: { n: number; offer: Offer } | null; choice: number; done: boolean }>({
    at: prompts.length - 1,
    first: 0,
    picked: null,
    choice: 0,
    done: false,
  });
  const s = state.current;
  const [, redraw] = useState(0);

  const act = (a: string | null) => {
    if (s.done) return;
    const p = s.picked;
    if (!p) {
      if (a === "select:previous") s.at = Math.max(0, s.at - 1);
      else if (a === "select:next") s.at = Math.min(prompts.length - 1, s.at + 1);
      else if (a === "select:accept" && prompts[s.at]) {
        const n = prompts[s.at]!.n;
        s.picked = { n, offer: offer(n) };
        s.choice = 0;
      } else if (a === "select:cancel") {
        s.done = true;
        return onClose();
      } else return;
    } else {
      if (a === "select:previous") s.choice = Math.max(0, s.choice - 1);
      else if (a === "select:next") s.choice = Math.min(p.offer.choices.length - 1, s.choice + 1);
      else if (a === "select:accept" && p.offer.choices[s.choice]) {
        s.done = true;
        return onPick(p.n, p.offer.choices[s.choice]!);
      } else if (a === "select:cancel") s.picked = null;
      else return;
    }
    redraw((n) => n + 1);
  };
  // A paste is dropped, in either list: Ink would otherwise give it to useInput as keys, as SessionList says of its
  // own.
  usePaste(() => {});
  useInput((input, key) => {
    const single = strokeOf(input, key);
    const each = single ? [single] : key.ctrl || key.meta ? [] : pieces(input).map((p) => strokeOf(p, p === "\r" ? { ...key, return: true } : key));
    for (const stroke of each) {
      const got = stroke && bindings.press(stroke, ["Select", "Global"], Date.now());
      if (!got || !("pending" in got)) act(got?.action ?? null);
    }
  }, { isActive: keys === undefined });
  // Typed text has nothing to go into here.
  if (keys) keys.current = (k) => act(typeof k === "object" && "action" in k ? k.action : null);

  // The keys' names, from the bindings, as SessionList's hint names them; a part with no key is left out. The choices'
  // verbs are one MCP server's view's, Esc going back there too (McpList.tsx; release 9 plan, step 16: the user's
  // choice).
  const key = (action: string, usual: string) => named(bindings, action, "Select", [usual])[0];
  const moves = both(key("select:previous", "up"), key("select:next", "down"));
  const [enter, esc] = [key("select:accept", "enter"), key("select:cancel", "escape")];
  const hint = (opens: string, closes: string) =>
    [moves && `${moves} move`, enter && `${enter} ${opens}`, esc && `${esc} ${closes}`].filter(Boolean).join(" · ");

  const p = s.picked;
  const footer = (
    <Text color={palette.muted} wrap="truncate-end">
      {p ? hint("run", "back") : hint("open", SESSION_WORDS.closes)}
    </Text>
  );
  if (p) {
    // The choices in the rows below the "not offered" line, when there is one: the line shown whole, its rows counted
    // as Ink wraps it at the terminal's width and drawn with its breaks where they were counted, as the question box's
    // note (layout.ts, App.tsx; release 9 plan, step 16's review: the user's choice). The window moved only as far as
    // keeps the chosen choice in it, as /mcp's actions' (McpList.tsx).
    const note = p.offer.note;
    const room = Math.max(1, maxRows - (note === undefined ? 0 : wrap(note, columns, false).length));
    const first = Math.max(0, s.choice - room + 1);
    return (
      <>
        {note !== undefined && <Text>{edgeBroken(note, columns)}</Text>}
        {p.offer.choices.slice(first, first + room).map((c, i) => (
          <Text key={c} inverse={first + i === s.choice} wrap="truncate-end">
            {c}
          </Text>
        ))}
        {footer}
      </>
    );
  }

  // The prompts in the rows between the heading and the hint, the window moved only as far as keeps the chosen prompt
  // in it; a prompt with a count takes two rows.
  const room = Math.max(1, maxRows - 1);
  const tall = (i: number) => (prompts[i]!.files ? 2 : 1);
  const rowsFrom = (from: number, to: number) => {
    let n = 0;
    for (let i = from; i <= to; i++) n += tall(i);
    return n;
  };
  if (s.at < s.first) s.first = s.at;
  while (s.first < s.at && rowsFrom(s.first, s.at) > room) s.first++;
  let last = s.first;
  while (last + 1 < prompts.length && rowsFrom(s.first, last + 1) <= room) last++;
  return (
    <>
      <Text wrap="truncate-end">{REWIND_WORDS.heading}</Text>
      {prompts.slice(s.first, last + 1).map((r, i) => (
        <Box key={r.n} flexDirection="column">
          <Text inverse={s.first + i === s.at} wrap="truncate-end">
            {shown(r.words)}
          </Text>
          {r.files > 0 && (
            <Text color={palette.muted} wrap="truncate-end">
              {`  ${REWIND_WORDS.changed(r.files)}`}
            </Text>
          )}
        </Box>
      ))}
      {footer}
    </>
  );
}
