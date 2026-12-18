import { describe, expect, it } from "vitest";
import { readKeybindings } from "../src/keybindings.js";
import { Bindings, DEFAULTS, KEY_COMMANDS, parseKeys, type Stroke, tableOf } from "../src/tui/bindings.js";

const CHAT = ["Chat", "Global"] as const;
const stroke = (text: string) => (parseKeys(text) as Stroke[])[0]!;
// The file laid over the defaults, which must read without a problem for the whole file.
const read = (file: object | string) => {
  const got = readKeybindings(typeof file === "string" ? file : JSON.stringify(file));
  if ("problem" in got) throw new Error(got.problem);
  return got;
};
const chat = (keys: Record<string, unknown>) => ({ bindings: [{ context: "Chat", bindings: keys }] });
const problemsOf = (file: object) => read(file).problems;

// Release 6 plan, Task 11: the keys file in Claude Code's format, laid over the default table.
describe("readKeybindings", () => {
  // Claude Code's keybindings page's first example, as it stands there (read 2026-10-28).
  it("reads Claude Code's own example: Ctrl+E opens the editor, and null frees Ctrl+S", () => {
    const { table, problems } = read({
      $schema: "https://www.schemastore.org/claude-code-keybindings.json",
      $docs: "https://code.claude.com/docs/en/keybindings",
      bindings: [{ context: "Chat", bindings: { "ctrl+e": "chat:externalEditor", "ctrl+s": null } }],
    });
    expect(problems).toEqual([]);
    expect(table.press(stroke("ctrl+e"), [...CHAT], 0)).toEqual({ action: "chat:externalEditor" });
    expect(table.press(stroke("ctrl+s"), [...CHAT], 0)).toBeNull();
    expect(new Bindings(tableOf(DEFAULTS)).press(stroke("ctrl+s"), [...CHAT], 0)).toEqual({ action: "chat:stash" });
    expect(table.keysFor("chat:externalEditor", "Chat")).toEqual(["ctrl+g", "ctrl+x ctrl+e", "ctrl+e"]);
  });

  // The page's "Unbind default shortcuts" example, which reclaims Ctrl+X: its contexts Tachikoma lacks are counted in
  // one line, and Ctrl+X, free once the Ctrl+X Ctrl+E chord is unbound, makes a new line. Its Task entry is read, as
  // Tachikoma has Task (background commands plan, choice 20).
  it("counts the entries of Claude Code's example that Tachikoma has no use for in one line, and applies the rest", () => {
    const { table, problems } = read({
      bindings: [
        { context: "Task", bindings: { "ctrl+x ctrl+b": null } },
        { context: "DiffPanel", bindings: { "ctrl+x b": null } },
        { context: "Pane", bindings: { "ctrl+x left": null, "ctrl+x right": null, "ctrl+x up": null, "ctrl+x down": null, "ctrl+x x": null } },
        { context: "PaneField", bindings: { "ctrl+x x": null } },
        {
          context: "Chat",
          bindings: {
            "ctrl+x ctrl+k": null,
            "ctrl+x ctrl+e": null,
            "ctrl+x enter": null,
            "ctrl+x ctrl+a": null,
            "ctrl+x ctrl+s": null,
            "ctrl+x tab": null,
            "ctrl+x": "chat:newline",
          },
        },
      ],
    });
    expect(problems).toEqual(["keybindings.json: 7 entries skipped: Tachikoma has no DiffPanel, Pane, PaneField"]);
    expect(table.press(stroke("ctrl+x"), [...CHAT], 0)).toEqual({ action: "chat:newline" });
    expect(table.press(stroke("ctrl+x"), ["Task", ...CHAT], 0)).toEqual({ action: "chat:newline" }); // its chord is unbound in Task
  });

  // Background commands plan, choice 20: Task is a context of Tachikoma's, Ctrl+B its task:background, and a keys file's
  // Task block is read as any other's.
  it("reads a Task block: task:background moved from Ctrl+B to Ctrl+G, or set to null", () => {
    const task = (keys: Record<string, unknown>) => read({ bindings: [{ context: "Task", bindings: keys }] });
    const defaults = new Bindings(tableOf(DEFAULTS));
    expect(defaults.press(stroke("ctrl+b"), ["Task", ...CHAT], 0)).toEqual({ action: "task:background" });
    expect(defaults.press(stroke("ctrl+b"), [...CHAT], 0)).toBeNull(); // Task not in force: Ctrl+B is free
    const moved = task({ "ctrl+b": null, "ctrl+g": "task:background" });
    expect(moved.problems).toEqual([]);
    expect(moved.table.press(stroke("ctrl+g"), ["Task", ...CHAT], 0)).toEqual({ action: "task:background" });
    expect(moved.table.press(stroke("ctrl+g"), [...CHAT], 0)).toEqual({ action: "chat:externalEditor" });
    expect(moved.table.press(stroke("ctrl+b"), ["Task", ...CHAT], 0)).toBeNull();
    expect(moved.table.keysFor("task:background", "Task")).toEqual(["ctrl+g"]);
    const unbound = task({ "ctrl+b": null });
    expect(unbound.problems).toEqual([]);
    expect(unbound.table.keysFor("task:background", "Task")).toEqual([]);
  });

  it("counts Claude Code's own actions and cmd+ keys, each name once", () => {
    expect(
      problemsOf({
        bindings: [
          { context: "Chat", bindings: { "meta+o": "chat:fastMode", "cmd+k": "chat:clearScreen", "super+x": "chat:submit", "meta+t": "chat:fastMode" } },
          { context: "Footer", bindings: { x: "footer:close" } },
          { context: "Confirmation", bindings: { space: "confirm:toggle" } },
        ],
      }),
    ).toEqual(["keybindings.json: 6 entries skipped: Tachikoma has no chat:fastMode, cmd+ keys, Footer, confirm:toggle"]);
    expect(problemsOf(chat({ "win+k": "chat:submit" }))).toEqual(["keybindings.json: 1 entry skipped: Tachikoma has no cmd+ keys"]);
    // A name from before Claude Code v2.1.283 that its page says keeps working.
    expect(problemsOf({ bindings: [{ context: "Select", bindings: { o: "messageSelector:select" } }] })).toEqual([
      "keybindings.json: 1 entry skipped: Tachikoma has no messageSelector:select",
    ]);
  });

  it("says each problem in one line, and applies the rest of the file", () => {
    const { table, problems } = read({
      bindingz: [],
      bindings: [
        { context: "Chatt", bindings: { "ctrl+y": "app:toggleTodos" } },
        "Chat",
        { context: "Chat" },
        {
          context: "Chat",
          bindings: {
            "ctrl+e": "chat:foo",
            "ctrl+c": "chat:submit",
            "ctrl+x ctrl+c": "chat:submit",
            "ctrl+d": null,
            "ctl+k": "chat:submit",
            "ctrl+ k": "chat:submit",
            "ctrl+b": 5,
            "ctrl+y": "app:toggleTodos",
            "Ctrl+Y": "chat:submit",
          },
        },
        { context: "Chat", bindings: { "ctrl+y": "chat:newline" } },
      ],
    });
    expect(problems).toEqual([
      'keybindings.json: "bindingz" is not an entry; it was left out',
      'keybindings.json: "Chatt" is not a context; its block was left out',
      'keybindings.json: block 2 needs a "context" and a "bindings" object; it was left out',
      'keybindings.json: block 3 needs a "context" and a "bindings" object; it was left out',
      'keybindings.json: Chat "ctrl+e": "chat:foo" is not an action; it was left out',
      'keybindings.json: Chat "ctrl+c" is a reserved key; it was left out',
      'keybindings.json: Chat "ctrl+x ctrl+c" is a reserved key; it was left out',
      'keybindings.json: Chat "ctrl+d" is a reserved key; it was left out',
      'keybindings.json: Chat "ctl+k": unknown modifier "ctl"; it was left out',
      'keybindings.json: Chat "ctrl+ k": a space beside "+"; it was left out',
      "keybindings.json: Chat \"ctrl+b\" must be an action's name in quotes, or null (got 5); it was left out",
      'keybindings.json: Chat "Ctrl+Y" is bound twice in Chat; the first stays',
      'keybindings.json: Chat "ctrl+y" is bound twice in Chat; the first stays',
    ]);
    expect(table.press(stroke("ctrl+y"), [...CHAT], 0)).toEqual({ action: "app:toggleTodos" });
    expect(table.press(stroke("ctrl+e"), [...CHAT], 0)).toBeNull(); // the editor's end-of-line, as before
    expect(table.press(stroke("ctrl+c"), [...CHAT], 0)).toEqual({ action: "app:interrupt" });
  });

  it("names no context whose block is empty in the skipped line", () => {
    expect(problemsOf({ bindings: [{ context: "Footer", bindings: {} }, ...chat({ "meta+o": "chat:fastMode" }).bindings] })).toEqual([
      "keybindings.json: 1 entry skipped: Tachikoma has no chat:fastMode",
    ]);
  });

  // Choice 21: an action Tachikoma has is taken in any context, doing nothing where the screen does not use it.
  it("takes an action of Tachikoma's in a context that does not use it", () => {
    expect(problemsOf(chat({ "alt+t": "transcript:top" }))).toEqual([]);
  });

  it("takes command: with the commands that take nothing after them, and no other", () => {
    // /clear, /resume, /branch, /rename, /export, /compact and /autocompact too (release 8a plan, choice 25).
    const names = [
      "exit", "errors", "model", "screen", "tasks", "vim", "settings", "keybindings", "clear", "resume", "branch", "rename", "export", "compact", "autocompact",
    ];
    const { table, problems } = read(chat(Object.fromEntries(names.map((n, i) => [`${i < 10 ? "" : "ctrl+"}alt+${i % 10}`, `command:${n}`]))));
    expect(problems).toEqual([]);
    expect(table.press(stroke("alt+3"), [...CHAT], 0)).toEqual({ action: "command:screen" });
    expect(table.press(stroke("alt+9"), [...CHAT], 0)).toEqual({ action: "command:resume" });
    expect(table.press(stroke("ctrl+alt+1"), [...CHAT], 0)).toEqual({ action: "command:rename" });
    expect(table.press(stroke("ctrl+alt+2"), [...CHAT], 0)).toEqual({ action: "command:export" });
    expect(table.press(stroke("ctrl+alt+4"), [...CHAT], 0)).toEqual({ action: "command:autocompact" });
    const list = "(exit, errors, model, screen, tasks, vim, settings, keybindings, clear, resume, branch, rename, export, compact, autocompact)";
    expect(problemsOf(chat({ "meta+g": "command:login", "meta+l": "command:lead" }))).toEqual([
      `keybindings.json: Chat "meta+g": "command:login" is not a command a key can run ${list}; it was left out`,
      `keybindings.json: Chat "meta+l": "command:lead" is not a command a key can run ${list}; it was left out`,
    ]);
  });

  it("takes {}, an empty file and a byte-order mark as the default keys", () => {
    for (const text of ["{}", "", " \r\n", `${String.fromCharCode(0xfeff)}{"bindings": []}`]) {
      const { table, problems } = read(text);
      expect(problems).toEqual([]);
      expect(table.keysFor("chat:stash", "Chat")).toEqual(["ctrl+s"]);
    }
  });

  // Answer 53 (2): where the parser stopped, never its words, and an object or a list by its kind, as the file may hold a
  // key (a made-up one here).
  it("refuses a file that is not JSON, or not one object with a bindings list", () => {
    expect(readKeybindings('{"bindings": ')).toEqual({ problem: "keybindings.json is not valid JSON: line 1, column 14" });
    const shape = 'keybindings.json must be one object with a "bindings" list, such as {"bindings": []}';
    expect(readKeybindings("[]")).toEqual({ problem: `${shape} (got a list)` });
    expect(readKeybindings('{"bindings": {}}')).toEqual({ problem: `${shape} (got an object)` });
    expect(readKeybindings("5")).toEqual({ problem: `${shape} (got 5)` });
  });

  it("never quotes the file's text or an object or a list in it", () => {
    const token = "sk-made-up-token-123";
    const said = [
      readKeybindings(`{"bindings": [{"context": "Chat", "bindings": {"ctrl+b": '${token}'}}]}`),
      readKeybindings(JSON.stringify([{ token }])),
      readKeybindings(JSON.stringify({ bindings: { token } })),
    ];
    expect(said[0]).toEqual({ problem: "keybindings.json is not valid JSON: line 1, column 58" });
    for (const r of said) expect(JSON.stringify(r)).not.toContain(token);
    const { problems } = read(chat({ "ctrl+b": { token }, "ctrl+g": [token] }));
    expect(problems).toEqual([
      "keybindings.json: Chat \"ctrl+b\" must be an action's name in quotes, or null (got an object); it was left out",
      "keybindings.json: Chat \"ctrl+g\" must be an action's name in quotes, or null (got a list); it was left out",
    ]);
  });

  // Answer 55: an action's text with an address's user name and password in it shows them as "…@" (made-up ones here).
  it("shows an action's address with its user name and password as …@", () => {
    const { problems } = read(chat({ "ctrl+b": "http://bob:made-up-pw@127.0.0.1:9", "ctrl+g": "command:http://bob@127.0.0.1:9" }));
    expect(problems).toEqual([
      'keybindings.json: Chat "ctrl+b": "http://…@127.0.0.1:9" is not an action; it was left out',
      // The whole run before its last "@" when a ":" comes before the scheme (answer 58).
      `keybindings.json: Chat "ctrl+g": "…@127.0.0.1:9" is not a command a key can run (${KEY_COMMANDS.join(", ")}); it was left out`,
    ]);
    for (const s of ["bob", "made-up-pw"]) expect(JSON.stringify(problems)).not.toContain(s);
    const block = read({ bindings: [{ context: "http://bob:made-up-pw@127.0.0.1:9", bindings: {} }] }).problems;
    expect(block).toEqual(['keybindings.json: "http://…@127.0.0.1:9" is not a context; its block was left out']);
  });
});
