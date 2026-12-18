// How a JSON file's mistakes are said without quoting the file, which may hold a password or a key (release 12c plan,
// step 20's review, answers.md items 52 and 53): where the parser stopped, by line and column, and an object or a list
// by its kind. settings.ts, keybindings.ts, mcp/config.ts and hooks/config.ts say them; the last two are imported by
// settings.ts, so these live apart from it.

// A text JSON.parse refused: `{file} is not valid JSON: line {L}, column {C}`, never the parser's words, which quote the
// file; the line alone when no place is found. A carriage return, a line feed, or the two together end a line.
export function notValidJson(file: string, text: string): string {
  const place = jsonPlace(text);
  return place ? `${file} is not valid JSON: ${place}` : `${file} is not valid JSON.`;
}

// `line {L}, column {C}` where JSON.parse stopped in a text it refused, or undefined when no place is found; .mcp.json's
// line says it in its own frame (answer 54).
export function jsonPlace(text: string): string | undefined {
  const at = mistakeAt(text);
  if (at === undefined) return undefined;
  const before = text.slice(0, at).split(/\r\n|\r|\n/);
  return `line ${before.length}, column ${before.at(-1)!.length + 1}`;
}

// A value as a "(got ...)" shows it: an object or a list by its kind only, text with hideLogin, anything else as JSON
// writes it.
export const gotValue = (value: unknown) =>
  Array.isArray(value) ? "a list"
  : typeof value === "object" && value !== null ? "an object"
  : JSON.stringify(typeof value === "string" ? hideLogin(value) : value);

// Text as a line shows it (answers 55 to 58): in each run of text with no white space in it that has a ":" before its
// last "@" (a "://" holds one), everything from the run's start to that "@" is "…@", keeping only a leading text up to
// the first "://" when nothing before it holds ":" or "@". So a password holding "/", "#", "?" or a quote is hidden, so
// is a login glued before another in the same run, and an e-mail-like "me@example.com" is not. More may be hidden than
// the login, as a frame's opening quote; a password holding a space still shows. Each run is looked at once, by its
// places of "@", "://" and ":", so long text is not slow.
export const hideLogin = (text: string) =>
  text.replace(/\S+/g, (run) => {
    const at = run.lastIndexOf("@");
    if (at < 0 || run.lastIndexOf(":", at) < 0) return run;
    const scheme = run.indexOf("://");
    const kept = scheme >= 0 && !/[:@]/.test(run.slice(0, scheme)) ? run.slice(0, scheme + 3) : "";
    return `${kept}…@${run.slice(at + 1)}`;
  });

// Where JSON.parse stopped in `text`, which it refused: the offset of the first character JSON cannot take there, or the
// text's length where it ends too soon; undefined if none is found (answer 52). Only JSON's own grammar (ECMA-404).
function mistakeAt(text: string): number | undefined {
  let i = 0;
  const stop = (): never => {
    throw i;
  };
  const space = () => {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++;
  };
  const digits = () => {
    if (!(text[i]! >= "0" && text[i]! <= "9")) stop();
    while (text[i]! >= "0" && text[i]! <= "9") i++;
  };
  const string = () => {
    i++;
    for (;;) {
      const c = text[i];
      if (c === undefined || c < " ") stop();
      i++;
      if (c === '"') return;
      if (c === "\\") {
        if (text[i] === "u") {
          for (let k = 0; k < 4; k++) {
            i++;
            if (!/[0-9a-fA-F]/.test(text[i] ?? "")) stop();
          }
        } else if (!'"\\/bfnrt'.includes(text[i] ?? "_")) stop();
        i++;
      }
    }
  };
  // An object's or a list's members, `close` its last character, `member` one entry.
  const members = (close: string, member: () => void) => {
    i++;
    space();
    if (text[i] === close) return void i++;
    for (;;) {
      member();
      space();
      if (text[i] === close) return void i++;
      if (text[i] !== ",") stop();
      i++;
    }
  };
  const value = (): void => {
    space();
    const c = text[i];
    if (c === "{") {
      return members("}", () => {
        space();
        if (text[i] !== '"') stop();
        string();
        space();
        if (text[i] !== ":") stop();
        i++;
        value();
      });
    }
    if (c === "[") return members("]", value);
    if (c === '"') return string();
    for (const word of ["true", "false", "null"]) {
      if (c !== word[0]) continue;
      for (const w of word) {
        if (text[i] !== w) stop();
        i++;
      }
      return;
    }
    if (text[i] === "-") i++;
    if (text[i] === "0") i++;
    else digits();
    if (text[i] === ".") {
      i++;
      digits();
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      digits();
    }
  };
  try {
    value();
    space();
    if (i < text.length) return i;
  } catch (at) {
    if (typeof at === "number") return at;
  }
  return undefined;
}
