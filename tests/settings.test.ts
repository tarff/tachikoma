import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KINDS } from "../src/safety/rules.js";
import { hooksOf, loadSettings, readSettings, settingsDir, shownFile } from "../src/settings.js";
import { tempDir } from "./helpers.js";

const read = (data: unknown) => readSettings(JSON.stringify(data));
const problem = (data: unknown) => {
  const r = read(data);
  return "problem" in r ? r.problem : undefined;
};
const temp = () => tempDir("tachi-settings-");
// A wrong value as a problem shows it: an object or a list by its kind only, as it may hold a password (answer 53).
const got = (v: unknown) => (Array.isArray(v) ? "a list" : typeof v === "object" && v !== null ? "an object" : JSON.stringify(v));
const BOM = "\u{FEFF}";

describe("readSettings", () => {
  // The design's example file ("The settings file"), every entry with a good value.
  it("takes every entry's good value", () => {
    const file = {
      lead: "anthropic:claude-opus-5-5",
      mode: "ask",
      effort: "high",
      fallback: "openai:gpt-5.5",
      worker: "anthropic:claude-haiku-5-5",
      maxTasks: 8,
      status: ["lead", "context", "cost"],
      screen: "full",
      scrollSpeed: 3,
      editorMode: "vim",
      vimInsertModeRemaps: { jj: "<Esc>" },
      editor: "code --wait",
      sandbox: "off",
      network: "off",
      judge: "anthropic:claude-haiku-5-5",
    };
    expect(read(file)).toEqual({ settings: file, warnings: [] });
    const others = { mode: "never", effort: "max", screen: "classic", editorMode: "normal", maxTasks: 1, scrollSpeed: 0.5, sandbox: "copy", network: "on" };
    expect(read(others)).toEqual({ settings: others, warnings: [] });
    expect(read({ mode: "auto", sandbox: "live" })).toEqual({ settings: { mode: "auto", sandbox: "live" }, warnings: [] });
  });

  // Release 8a plan, Task 4: read as maxTasks is, so a number in quotes gets maxTasks's wrong-type words too.
  it("reads cleanupPeriodDays as a whole number from 1", () => {
    expect(read({ cleanupPeriodDays: 30 })).toEqual({ settings: { cleanupPeriodDays: 30 }, warnings: [] });
    expect(problem({ cleanupPeriodDays: 0 })).toBe('settings.json: "cleanupPeriodDays" must be a whole number from 1 (got "0")');
    expect(problem({ cleanupPeriodDays: "30" })).toBe('settings.json: "cleanupPeriodDays" must be a number, without quotes (got "30")');
  });

  // Release 8a plan, choice 26: a whole number of tokens from 1, read as cleanupPeriodDays is.
  it("reads autoCompactWindow as a whole number from 1", () => {
    expect(read({ autoCompactWindow: 200000 })).toEqual({ settings: { autoCompactWindow: 200000 }, warnings: [] });
    expect(problem({ autoCompactWindow: 0 })).toBe('settings.json: "autoCompactWindow" must be a whole number from 1 (got "0")');
    expect(problem({ autoCompactWindow: 1.5 })).toBe('settings.json: "autoCompactWindow" must be a whole number from 1 (got "1.5")');
    expect(problem({ autoCompactWindow: "200k" })).toBe('settings.json: "autoCompactWindow" must be a number, without quotes (got "200k")');
  });

  // TUI design pass, Task 1: read as editorMode is, so a wrong value gets the same words.
  it("reads theme as auto, dark or light", () => {
    for (const theme of ["auto", "dark", "light"]) expect(read({ theme })).toEqual({ settings: { theme }, warnings: [] });
    expect(problem({ theme: "blue" })).toBe('settings.json: "theme" must be one of: auto, dark, light (got "blue")');
    expect(problem({ theme: 5 })).toBe('settings.json: "theme" must be text in quotes (got 5)');
  });

  // Release 12a plan, step 8: read as mode is (W39), and unset when absent, so the launch's own default applies.
  it("reads timeLimitCounts as working or wall, unset when absent", () => {
    for (const timeLimitCounts of ["working", "wall"]) {
      expect(read({ timeLimitCounts })).toEqual({ settings: { timeLimitCounts }, warnings: [] });
    }
    expect(read({ mode: "ask" })).toEqual({ settings: { mode: "ask" }, warnings: [] });
    expect(problem({ timeLimitCounts: "x" })).toBe('settings.json: "timeLimitCounts" must be one of: working, wall (got "x")');
    expect(problem({ timeLimitCounts: 5 })).toBe('settings.json: "timeLimitCounts" must be text in quotes (got 5)');
  });

  it("has every entry optional", () => {
    expect(readSettings("{}")).toEqual({ settings: {}, warnings: [] });
  });

  it("keeps the first of repeated status names, as --status does", () => {
    expect(read({ status: ["cost", "lead", "cost"] })).toEqual({ settings: { status: ["cost", "lead"] }, warnings: [] });
  });

  it("allows $schema and ignores it", () => {
    expect(read({ $schema: "https://example.com/schema.json", mode: "project" })).toEqual({ settings: { mode: "project" }, warnings: [] });
  });

  it("refuses a value its flag would refuse, in the flag's words after the file and the entry", () => {
    expect(problem({ mode: "x" })).toBe('settings.json: "mode" must be one of: ask, project, auto, never (got "x")');
    expect(problem({ sandbox: "on" })).toBe('settings.json: "sandbox" must be one of: off, live, copy (got "on")');
    expect(problem({ network: "yes" })).toBe('settings.json: "network" must be one of: off, on, sites (got "yes")');
    expect(problem({ effort: "huge" })).toBe('settings.json: "effort" must be one of: low, medium, high, xhigh, max (got "huge")');
    expect(problem({ screen: "half" })).toBe('settings.json: "screen" must be one of: full, classic (got "half")');
    expect(problem({ editorMode: "emacs" })).toBe('settings.json: "editorMode" must be one of: normal, vim (got "emacs")');
    for (const bad of [0, 1.5, -1]) expect(problem({ maxTasks: bad })).toBe(`settings.json: "maxTasks" must be a whole number from 1 (got "${bad}")`);
    for (const bad of [0, 21, 20.5, -1]) {
      expect(problem({ scrollSpeed: bad })).toBe(`settings.json: "scrollSpeed" must be a number above 0, up to 20 (got "${bad}")`);
    }
    expect(problem({ status: ["lead", "nope"] })).toBe(
      'settings.json: "status" must be one of: lead, context, tokens, cost, requests, mode, errors, memory, index, ' +
        'project, time, tasks, loop, tools (got "nope")',
    );
  });

  it("refuses a value of the wrong JSON type, naming the entry", () => {
    expect(problem({ maxTasks: "8" })).toBe('settings.json: "maxTasks" must be a number, without quotes (got "8")');
    expect(problem({ scrollSpeed: "3" })).toBe('settings.json: "scrollSpeed" must be a number, without quotes (got "3")');
    for (const name of ["lead", "fallback", "worker", "editor", "mode", "effort", "screen", "editorMode", "sandbox", "network", "judge"]) {
      expect(problem({ [name]: 5 })).toBe(`settings.json: "${name}" must be text in quotes (got 5)`);
    }
    expect(problem({ lead: null })).toBe('settings.json: "lead" must be text in quotes (got null)');
    for (const bad of ["lead", [], ["lead", 5]]) {
      expect(problem({ status: bad })).toBe(`settings.json: "status" must be a list of names, such as ["lead", "context"] (got ${got(bad)})`);
    }
    for (const bad of ["jj", ["jj"], null]) {
      expect(problem({ vimInsertModeRemaps: bad })).toBe(
        `settings.json: "vimInsertModeRemaps" must be an object, such as {"jj": "<Esc>"} (got ${got(bad)})`,
      );
    }
  });

  it("leaves out an unknown name with a warning, and applies the rest", () => {
    expect(read({ leed: "ollama:a", mode: "project", other: 1 })).toEqual({
      settings: { mode: "project" },
      warnings: ['settings.json: "leed" is not a setting; it was left out', 'settings.json: "other" is not a setting; it was left out'],
    });
  });

  // Release 6 design, "Vim mode": two printable characters, and <Esc> the only target; the plan's choice 24 says which.
  it("keeps only vimInsertModeRemaps entries of two letters, digits, punctuation marks or symbols mapped to <Esc>, and warns of the rest", () => {
    const kept = { "11": "<Esc>", ";;": "<Esc>", "++": "<Esc>" }; // digits, punctuation, symbols
    const remaps = { jj: "<Esc>", jk: "<Esc>", j: "<Esc>", jjj: "<Esc>", "j\t": "<Esc>", kj: "<CR>", "éé": "<Esc>", ab: 1, ...kept };
    const r = read({ vimInsertModeRemaps: remaps });
    expect(r).toEqual({
      settings: { vimInsertModeRemaps: { jj: "<Esc>", jk: "<Esc>", "éé": "<Esc>", ...kept } },
      warnings: [
        'settings.json: "vimInsertModeRemaps" entry "j" is not two letters, digits, punctuation marks or symbols mapped to "<Esc>"; it was left out',
        'settings.json: "vimInsertModeRemaps" entry "jjj" is not two letters, digits, punctuation marks or symbols mapped to "<Esc>"; it was left out',
        'settings.json: "vimInsertModeRemaps" entry "j\\t" is not two letters, digits, punctuation marks or symbols mapped to "<Esc>"; it was left out',
        'settings.json: "vimInsertModeRemaps" entry "kj" is not two letters, digits, punctuation marks or symbols mapped to "<Esc>"; it was left out',
        'settings.json: "vimInsertModeRemaps" entry "ab" is not two letters, digits, punctuation marks or symbols mapped to "<Esc>"; it was left out',
      ],
    });
  });

  // A pair is two keys typed in turn, so each must be a key typed alone: a letter, digit, punctuation mark or
  // symbol (release 6 plan, choice 24). A space is not one for now.
  it("leaves out a remap pair with a space, a combining accent, a line separator, a control character, or one character on screen", () => {
    const pairs = ["j ", " j", "e\u{301}", "j\u{2028}", "j\u{7}", "\u{1F44D}\u{1F3FD}", "\u{1F1E6}\u{1F1FA}"]; // the last two: a thumb and a flag
    const r = read({ vimInsertModeRemaps: Object.fromEntries(pairs.map((k) => [k, "<Esc>"])) });
    const words = (k: string) =>
      `settings.json: "vimInsertModeRemaps" entry ${JSON.stringify(k)} is not two letters, digits, punctuation marks or symbols mapped to "<Esc>"`;
    expect(r).toEqual({ settings: { vimInsertModeRemaps: {} }, warnings: pairs.map((k) => `${words(k)}; it was left out`) });
  });

  // Release 7 plan, Task 4 and choice 5: the user's own dangerous-command rules.
  describe("dangerousCommands", () => {
    const KINDS_LIST =
      "wiping or formatting disks, deleting whole folders, permissions and system settings, stopping processes or the machine, " +
      "rewriting or deleting git history, sending files out, installing software, downloading and running code, acting outside the machine";

    it("takes commands added and kinds switched off, each list optional, a repeat kept once", () => {
      const both = { add: ["terraform apply", "make deploy"], off: ["installing software", "sending files out"] };
      expect(read({ dangerousCommands: both })).toEqual({ settings: { dangerousCommands: both }, warnings: [] });
      expect(read({ dangerousCommands: { add: ["make deploy", "make deploy"] } })).toEqual({
        settings: { dangerousCommands: { add: ["make deploy"], off: [] } },
        warnings: [],
      });
      expect(read({ dangerousCommands: { off: ["installing software"] } })).toEqual({
        settings: { dangerousCommands: { add: [], off: ["installing software"] } },
        warnings: [],
      });
      expect(read({ dangerousCommands: {} })).toEqual({ settings: { dangerousCommands: { add: [], off: [] } }, warnings: [] });
    });

    it("refuses an off that names no kind, listing the kinds", () => {
      expect(problem({ dangerousCommands: { off: ["x"] } })).toBe(`settings.json: "dangerousCommands.off" must be a list of: ${KINDS_LIST} (got "x")`);
      expect(problem({ dangerousCommands: { off: ["installing software", "Installing software"] } })).toBe(
        `settings.json: "dangerousCommands.off" must be a list of: ${KINDS_LIST} (got "Installing software")`,
      );
      expect(problem({ dangerousCommands: { off: [5] } })).toBe(`settings.json: "dangerousCommands.off" must be a list of: ${KINDS_LIST} (got 5)`);
      expect(problem({ dangerousCommands: { off: "installing software" } })).toBe(
        `settings.json: "dangerousCommands.off" must be a list of: ${KINDS_LIST} (got "installing software")`,
      );
    });

    it("refuses an add that is not a list of non-empty text", () => {
      for (const bad of ["terraform apply", [""], ["  "], [5], ["make deploy", null], null]) {
        expect(problem({ dangerousCommands: { add: bad } })).toBe(
          'settings.json: "dangerousCommands.add" must be a list of commands in quotes, such as ["terraform apply"]',
        );
      }
    });

    it("takes a rule's words with any spacing as one rule, written with single spaces", () => {
      expect(read({ dangerousCommands: { add: [" make deploy ", "make  deploy", "make\tdeploy", "terraform apply"] } })).toEqual({
        settings: { dangerousCommands: { add: ["make deploy", "terraform apply"], off: [] } },
        warnings: [],
      });
    });

    // A command's words have their quotes taken off (split.ts), so a rule holding one could never match.
    it("refuses a rule holding a quote", () => {
      for (const bad of ['git commit -m "wip"', "echo 'x'", 'say"hi']) {
        expect(problem({ dangerousCommands: { add: ["make deploy", bad] } })).toBe(
          `settings.json: "dangerousCommands.add" rules are matched word by word and cannot hold quotes (got ${got(bad)})`,
        );
      }
    });

    it("refuses a value that is not an object, and leaves out an unknown name in it with a warning", () => {
      for (const bad of ["installing software", ["installing software"], null]) {
        expect(problem({ dangerousCommands: bad })).toBe(
          `settings.json: "dangerousCommands" must be an object, such as {"add": ["terraform apply"], "off": ["installing software"]} (got ${got(bad)})`,
        );
      }
      expect(read({ dangerousCommands: { of: ["installing software"], add: ["make deploy"] } })).toEqual({
        settings: { dangerousCommands: { add: ["make deploy"], off: [] } },
        warnings: ['settings.json: "dangerousCommands.of" is not a setting; it was left out'],
      });
    });
  });

  // 8c-2b plan, Step 3: the sandbox's allowed sites, read by the shared rules (src/sandbox/sites.ts); a left-out entry
  // is a warning, as any left-out entry is, and the rest are kept.
  describe("allowedSites", () => {
    it("allowedSites is read, its bad entries left out with their lines and the rest kept", () => {
      expect(read({ allowedSites: ["github.com", "*.github.com", "Example.com:8443", "https://pypi.org"] })).toEqual({
        settings: { allowedSites: [{ name: "github.com", port: 443 }, { name: "example.com", port: 8443 }] },
        warnings: [
          "allowedSites entry 2 (*.github.com) was left out: a wildcard; list each name",
          "allowedSites entry 4 (pypi.org) was left out: a scheme in front; write the name and port only",
        ],
      });
    });

    it("allowedSites that is not a list is a problem for the file", () => {
      const w2 = 'settings.json: "allowedSites" must be a list of names, such as ["github.com", "example.com:8443"]';
      expect(problem({ allowedSites: "github.com" })).toBe(`${w2} (got "github.com")`);
      expect(problem({ allowedSites: { github: true } })).toBe(`${w2} (got an object)`);
    });

    it("an empty list is read as no sites", () => {
      expect(read({ allowedSites: [] })).toEqual({ settings: { allowedSites: [] }, warnings: [] });
    });

    // Step 11 (decision 15): "sites" is taken now; the list is kept beside on as beside sites (the design's choice 2).
    it("network takes sites, and the list is kept with on and with sites", () => {
      const sites = [{ name: "github.com", port: 443 }];
      for (const network of ["sites", "on"] as const) {
        expect(read({ network, allowedSites: ["github.com"] })).toEqual({
          settings: { network, allowedSites: sites },
          warnings: [],
        });
      }
    });
  });

  // Release 7 plan, Task 12 and choice 75: the box's limits, each optional, kept as written; Docker's figures are checked
  // at the launch (src/sandbox/executor.ts, boxLimits).
  describe("sandboxLimits", () => {
    it("takes memory in Docker's g or m, CPUs and processes, each optional", () => {
      const all = { memory: "8g", cpus: 1.5, pids: 2048 };
      expect(read({ sandboxLimits: all })).toEqual({ settings: { sandboxLimits: all }, warnings: [] });
      expect(read({ sandboxLimits: { memory: "512m" } })).toEqual({ settings: { sandboxLimits: { memory: "512m" } }, warnings: [] });
      expect(read({ sandboxLimits: {} })).toEqual({ settings: { sandboxLimits: {} }, warnings: [] });
    });

    it("refuses what is not an object", () => {
      expect(problem({ sandboxLimits: "8g" })).toBe(
        'settings.json: "sandboxLimits" must be an object, such as {"memory": "8g", "cpus": 4, "pids": 1024} (got "8g")',
      );
    });

    it("refuses each entry's wrong values", () => {
      for (const bad of ["8", "8gb", "0g", "1.5g", "8G", 8, "-1m"]) {
        expect(problem({ sandboxLimits: { memory: bad } })).toBe(
          'settings.json: "sandboxLimits.memory" must be a whole number of gigabytes or megabytes in quotes, such as "8g" or "512m" ' +
            `(got ${got(bad)})`,
        );
      }
      for (const bad of [0, -2, "4"]) {
        expect(problem({ sandboxLimits: { cpus: bad } })).toBe(
          `settings.json: "sandboxLimits.cpus" must be a number of CPUs above 0, such as 2 or 1.5 (got ${got(bad)})`,
        );
      }
      for (const bad of [0, 1.5, -1, "1024"]) {
        expect(problem({ sandboxLimits: { pids: bad } })).toBe(
          `settings.json: "sandboxLimits.pids" must be a whole number of processes from 1, such as 1024 (got ${got(bad)})`,
        );
      }
    });

    // Choice 91: Docker's own limit for --cpus (choice 82), and numbers past JSON's range, which read as Infinity.
    it("refuses cpus with more than 9 decimal places, and cpus or pids that are not finite", () => {
      expect(read({ sandboxLimits: { cpus: 1.123456789 } })).toEqual({ settings: { sandboxLimits: { cpus: 1.123456789 } }, warnings: [] });
      expect(problem({ sandboxLimits: { cpus: 1.1234567891 } })).toBe(
        'settings.json: "sandboxLimits.cpus" can have at most 9 decimal places (got 1.1234567891)',
      );
      expect(readSettings('{"sandboxLimits": {"cpus": 1e999}}')).toEqual({
        problem: 'settings.json: "sandboxLimits.cpus" must be a number of CPUs above 0, such as 2 or 1.5 (got null)',
      });
      expect(readSettings('{"sandboxLimits": {"pids": 1e999}}')).toEqual({
        problem: 'settings.json: "sandboxLimits.pids" must be a whole number of processes from 1, such as 1024 (got null)',
      });
    });

    it("leaves out a name it does not know, with a warning, and keeps the rest", () => {
      expect(read({ sandboxLimits: { disk: "10g", cpus: 2 } })).toEqual({
        settings: { sandboxLimits: { cpus: 2 } },
        warnings: ['settings.json: "sandboxLimits.disk" is not a setting; it was left out'],
      });
    });
  });

  // Release 8d plan, step 15: off, Tachikoma's own palace, or the user's own MemPalace program by its full path.
  describe("memory", () => {
    const own = path.resolve("/tools/mempalace-mcp"); // a full path on this system
    const WRONG =
      'settings.json: "memory" must be true, false, or an object such as {"use": "<full path to mempalace-mcp>"}';
    const USE = 'settings.json: "memory": "use" must be the full path to your mempalace-mcp program';

    it("takes true, false, or an object with a full path in use", () => {
      expect(read({ memory: true })).toEqual({ settings: { memory: true }, warnings: [] });
      expect(read({ memory: false })).toEqual({ settings: { memory: false }, warnings: [] });
      expect(read({ memory: { use: own } })).toEqual({ settings: { memory: { use: own } }, warnings: [] });
    });

    it("refuses what is not true, false, or an object with use", () => {
      for (const bad of ["false", 0, 1, null, [], ["x"], own, {}, { usee: own }]) {
        expect(problem({ memory: bad })).toBe(`${WRONG} (got ${got(bad)})`);
      }
    });

    it("refuses a use that is not a full path", () => {
      for (const bad of ["mempalace-mcp", path.join("bin", "mempalace-mcp"), "", 5, null, true, [own]]) {
        expect(problem({ memory: { use: bad } })).toBe(`${USE} (got ${got(bad)})`);
      }
    });

    it("leaves out a name it does not know, with a warning, and keeps use", () => {
      expect(read({ memory: { use: own, palace: "x" } })).toEqual({
        settings: { memory: { use: own } },
        warnings: ['settings.json: "memory.palace" is not a setting; it was left out'],
      });
    });
  });

  // Release 9 plan, step 2: file copies for rewinding, true or false, as disableAllHooks is; no entry leaves it unset (on).
  describe("fileCheckpointingEnabled", () => {
    it("reads false and true, and leaves it unset when absent", () => {
      expect(read({ fileCheckpointingEnabled: false })).toEqual({ settings: { fileCheckpointingEnabled: false }, warnings: [] });
      expect(read({ fileCheckpointingEnabled: true })).toEqual({ settings: { fileCheckpointingEnabled: true }, warnings: [] });
      expect(read({})).toEqual({ settings: {}, warnings: [] });
    });

    it("refuses a value that is not true or false, with disableAllHooks's words", () => {
      for (const bad of ["no", "true", 0, null]) {
        expect(problem({ fileCheckpointingEnabled: bad })).toBe(
          `settings.json: "fileCheckpointingEnabled" must be true or false, without quotes (got ${got(bad)})`,
        );
      }
    });
  });

  // Release 10 plan, step 7: using-superpowers at session start, true or false, as fileCheckpointingEnabled is; no
  // entry leaves it unset (on), and the name is no longer an unknown one.
  describe("superpowers", () => {
    it("reads false and true with no warning, and leaves it unset when absent", () => {
      expect(read({ superpowers: false })).toEqual({ settings: { superpowers: false }, warnings: [] });
      expect(read({ superpowers: true })).toEqual({ settings: { superpowers: true }, warnings: [] });
      expect(read({})).toEqual({ settings: {}, warnings: [] });
    });

    it("refuses a value that is not true or false, with disableAllHooks's words", () => {
      for (const bad of ["no", "false", 0, null, {}]) {
        expect(problem({ superpowers: bad })).toBe(
          `settings.json: "superpowers" must be true or false, without quotes (got ${got(bad)})`,
        );
      }
    });
  });

  // Release 11 plan, step 16: search, true or false, as superpowers is; no entry leaves it unset (on, resolve's).
  describe("search", () => {
    it("reads false and true with no warning, and leaves it unset when absent", () => {
      expect(read({ search: false })).toEqual({ settings: { search: false }, warnings: [] });
      expect(read({ search: true })).toEqual({ settings: { search: true }, warnings: [] });
      expect(read({})).toEqual({ settings: {}, warnings: [] });
    });

    it("refuses a value that is not true or false, with disableAllHooks's words", () => {
      for (const bad of ["no", "false", 0, null, {}]) {
        expect(problem({ search: bad })).toBe(
          `settings.json: "search" must be true or false, without quotes (got ${got(bad)})`,
        );
      }
    });
  });

  // Release 12c plan, step 2 (Q5 answer 1): the Claude Code workers the lead may hand tasks to, as --workers takes them.
  describe("workers", () => {
    it("reads a list of the four forms, each once, and leaves it unset when absent", () => {
      const workers = ["claude-code", "claude-code:opus", "claude-code-api", "claude-code-api:opus"];
      expect(read({ workers })).toEqual({ settings: { workers }, warnings: [] });
      expect(read({ workers: ["claude-code", "claude-code"] })).toEqual({ settings: { workers: ["claude-code"] }, warnings: [] });
      expect(read({ workers: [] })).toEqual({ settings: { workers: [] }, warnings: [] });
      expect(read({})).toEqual({ settings: {}, warnings: [] });
    });

    it("refuses a value that is not a list of names (W116)", () => {
      for (const bad of ["claude-code", 1, null, {}, [1], ["claude-code", true]]) {
        expect(problem({ workers: bad })).toBe(
          `settings.json: "workers" must be a list of worker names, such as ["claude-code", "claude-code:opus"] (got ${got(bad)})`,
        );
      }
    });

    it("refuses an entry that is not a Claude Code worker (W113)", () => {
      for (const bad of ["codex", "claude-code:", "anthropic:claude-opus-5-5"]) {
        expect(problem({ workers: ["claude-code", bad] })).toBe(
          `settings.json: "workers": "${bad}" is not a Claude Code worker; use claude-code, claude-code:<model>, ` +
            "claude-code-api or claude-code-api:<model>",
        );
      }
    });
  });

  // Release 12c plan, step 20 (A14, QF answer 1): the two local model servers, each an address and a start command. No
  // mistake inside either shows the value, as an address may hold a password.
  describe("local servers", () => {
    const OBJECT = 'must be an object, such as {"address": "http://127.0.0.1:<port>", "command": "<your start command>"}';
    const ADDRESS =
      'must be an http:// or https:// address in quotes, with no user name or password, such as "http://127.0.0.1:<port>"';
    const COMMAND = "must be your start command, as text in quotes";
    const SAME = 'settings.json: "llamaServer" and "ollamaServer" have the same address; each needs its own';

    it("local servers: reads both entries, the address required for llamaServer only", () => {
      const llamaServer = { address: "http://127.0.0.1:8080", command: "llama-server -m model.gguf --port 8080" };
      expect(read({ llamaServer, ollamaServer: { address: "https://127.0.0.1:9000" } })).toEqual({
        settings: { llamaServer, ollamaServer: { address: "https://127.0.0.1:9000" } },
        warnings: [],
      });
      expect(read({ llamaServer: { address: "http://127.0.0.1:8080" } })).toEqual({
        settings: { llamaServer: { address: "http://127.0.0.1:8080" } },
        warnings: [],
      });
      expect(read({ ollamaServer: {} })).toEqual({ settings: { ollamaServer: {} }, warnings: [] });
      expect(read({ ollamaServer: { command: "ollama serve" } })).toEqual({ settings: { ollamaServer: { command: "ollama serve" } }, warnings: [] });
      expect(read({})).toEqual({ settings: {}, warnings: [] });
    });

    it("local servers: keeps the command character for character", () => {
      const command = '  "C:\\Program Files\\llama\\llama-server.exe"  -m "D:\\models\\qwen é.gguf" --port 8080\t--ctx-size 4096 \'x\'  ';
      const r = readSettings(JSON.stringify({ llamaServer: { address: "http://127.0.0.1:8080", command } }));
      expect("settings" in r && r.settings.llamaServer?.command).toBe(command);
      const empty = read({ ollamaServer: { command: "" } });
      expect("settings" in empty && empty.settings.ollamaServer?.command).toBe("");
    });

    it("local servers: says each W116 line exactly, with no value shown", () => {
      for (const name of ["llamaServer", "ollamaServer"]) {
        for (const bad of ["http://127.0.0.1:8080", 1, null, true, [], ["http://127.0.0.1:8080"]]) {
          expect(problem({ [name]: bad })).toBe(`settings.json: "${name}" ${OBJECT}`);
        }
        for (const bad of [8080, null, true, {}, ["http://127.0.0.1:8080"], "", "127.0.0.1:8080", "localhost", "ftp://127.0.0.1:21", "file:///x", "http://"]) {
          expect(problem({ [name]: { address: bad } })).toBe(`settings.json: "${name}.address" ${ADDRESS}`);
        }
        for (const bad of [1, null, false, [], ["llama-server"], { run: "llama-server" }]) {
          expect(problem({ [name]: { address: "http://127.0.0.1:8080", command: bad } })).toBe(`settings.json: "${name}.command" ${COMMAND}`);
        }
      }
      expect(problem({ llamaServer: {} })).toBe('settings.json: "llamaServer" needs an "address"');
      expect(problem({ llamaServer: { command: "llama-server" } })).toBe('settings.json: "llamaServer" needs an "address"');
      expect(problem({ llamaServer: { address: "http://127.0.0.1:8080" }, ollamaServer: { address: "http://127.0.0.1:8080" } })).toBe(SAME);
    });

    it("local servers: never shows an address's user name or password", () => {
      const secret = ["alice", "s3cr3t-pw"];
      const addresses = ["http://alice:s3cr3t-pw@127.0.0.1:8080", "https://alice@127.0.0.1:8080", "http://:s3cr3t-pw@127.0.0.1:8080"];
      for (const name of ["llamaServer", "ollamaServer"]) {
        for (const address of addresses) {
          const said = [
            problem({ [name]: { address } }),
            // Wrong in another way while the address holds them: its command, its type, the whole object's.
            problem({ [name]: { address, command: 5 } }),
            problem({ [name]: { command: [address], address } }),
            problem({ [name]: [address] }),
            problem({ [name]: address }),
          ];
          for (const text of said) {
            expect(text).toBeTruthy();
            for (const s of secret) expect(text).not.toContain(s);
          }
        }
      }
    });

    it("local servers: reads an address with a trailing slash as the one without", () => {
      expect(read({ llamaServer: { address: "http://127.0.0.1:8080/" } })).toEqual({
        settings: { llamaServer: { address: "http://127.0.0.1:8080" } },
        warnings: [],
      });
      expect(read({ ollamaServer: { address: "http://127.0.0.1:9000/" } })).toEqual({
        settings: { ollamaServer: { address: "http://127.0.0.1:9000" } },
        warnings: [],
      });
    });

    // Release 12c plan, step 23 (answers.md item 65, Q23-1): the address is the server's base; Tachikoma adds /v1
    // itself, so anything after the port but one trailing slash is refused with W116's address line. So is any "\",
    // which the address reader takes for "/" and the trailing slash's drop keeps (answers.md item 66).
    it("local servers: refuses an address with a path, a query or a fragment after the port, or a backslash", () => {
      const after = ["/v1", "/v1/", "/foo", "//", "/?", "?x=1", "?", "#top", "#", "\\v1", "\\", "/\\", "\\\\"];
      for (const name of ["llamaServer", "ollamaServer"]) {
        for (const rest of after) {
          expect([rest, problem({ [name]: { address: `http://127.0.0.1:8080${rest}` } })]).toEqual([rest, `settings.json: "${name}.address" ${ADDRESS}`]);
        }
        expect(problem({ [name]: { address: "https://localhost/v1" } })).toBe(`settings.json: "${name}.address" ${ADDRESS}`);
        expect(problem({ [name]: { address: "http:\\\\127.0.0.1:8080" } })).toBe(`settings.json: "${name}.address" ${ADDRESS}`);
      }
    });

    // Codex review fix (answers.md item 98 (3)): the address reader drops white space around an address, which the
    // address kept as written would still hold, so any is refused with W116's address line.
    it("local servers: refuses an address with white space before or after it", () => {
      const spaced = ["http://127.0.0.1:8080 ", " http://127.0.0.1:8080", "http://127.0.0.1:8080\t", "\nhttp://127.0.0.1:8080", "http://127.0.0.1:8080/ "];
      for (const name of ["llamaServer", "ollamaServer"]) {
        for (const address of spaced) {
          expect([address, problem({ [name]: { address } })]).toEqual([address, `settings.json: "${name}.address" ${ADDRESS}`]);
        }
      }
    });

    it("local servers: reads http://[::1]:<port>", () => {
      expect(read({ llamaServer: { address: "http://[::1]:8080" } })).toEqual({
        settings: { llamaServer: { address: "http://[::1]:8080" } },
        warnings: [],
      });
    });

    it("local servers: refuses the two settings at one address, Ollama's default when it gives none", () => {
      expect(problem({ llamaServer: { address: "http://127.0.0.1:8080/" }, ollamaServer: { address: "http://127.0.0.1:8080" } })).toBe(SAME);
      expect(problem({ ollamaServer: { address: "http://127.0.0.1:8080" }, llamaServer: { address: "http://127.0.0.1:8080/" } })).toBe(SAME);
      expect(problem({ llamaServer: { address: "http://localhost:11434/" }, ollamaServer: {} })).toBe(SAME);
      expect(read({ llamaServer: { address: "http://localhost:11434" } })).toEqual({
        settings: { llamaServer: { address: "http://localhost:11434" } },
        warnings: [],
      });
      expect(read({ llamaServer: { address: "http://127.0.0.1:8080" }, ollamaServer: {} })).toEqual({
        settings: { llamaServer: { address: "http://127.0.0.1:8080" }, ollamaServer: {} },
        warnings: [],
      });
    });

    // Answer 52 (3): this PC's three names are one machine, with the same scheme and port; no name is looked up.
    it("local servers: counts localhost, 127.0.0.1 and [::1] as one machine at the same scheme and port", () => {
      const both = (llama: string, ollama?: string) => problem({ llamaServer: { address: llama }, ollamaServer: ollama ? { address: ollama } : {} });
      const loop = ["localhost", "127.0.0.1", "[::1]", "LOCALHOST"];
      for (const a of loop) {
        for (const b of loop) expect(both(`http://${a}:8080`, `http://${b}:8080/`)).toBe(SAME);
        expect(both(`http://${a}:11434`)).toBe(SAME); // Ollama's default, http://localhost:11434
        expect(both(`http://${a}`, `http://${loop[(loop.indexOf(a) + 1) % loop.length]}:80`)).toBe(SAME); // http's own port is 80
        expect(both(`https://${a}:443`, `https://${a}`)).toBe(SAME); // https's is 443
      }
      expect(both("http://localhost:8080", "http://127.0.0.1:8081")).toBeUndefined();
      expect(both("http://localhost:8080", "https://127.0.0.1:8080")).toBeUndefined();
      expect(both("http://[::1]", "https://[::1]")).toBeUndefined(); // 80 and 443
      expect(both("http://127.0.0.2:8080", "http://127.0.0.1:8080")).toBeUndefined();
      expect(both("http://example.test:8080", "http://localhost:8080")).toBeUndefined();
    });

    it("local servers: leaves out a name it does not know, with a warning, and keeps the rest", () => {
      expect(read({ llamaServer: { address: "http://127.0.0.1:8080", port: 8080 }, ollamaServer: { model: "x" } })).toEqual({
        settings: { llamaServer: { address: "http://127.0.0.1:8080" }, ollamaServer: {} },
        warnings: [
          'settings.json: "llamaServer.port" is not a setting; it was left out',
          'settings.json: "ollamaServer.model" is not a setting; it was left out',
        ],
      });
    });
  });

  // Release 8b plan, Task 1: the hooks themselves are read in src/hooks/config.ts (tests/hooks/config.test.ts).
  describe("hooks and disableAllHooks", () => {
    it("applies the other entries when hooks holds only events Tachikoma does not run", () => {
      expect(read({ mode: "ask", hooks: { Setup: [{ hooks: [{ type: "command", command: "a" }] }] }, disableAllHooks: true })).toEqual({
        settings: { mode: "ask", hooks: [], disableAllHooks: true },
        warnings: ['settings.json: "hooks": "Setup" is not an event Tachikoma runs hooks at; its hooks were left out'],
        hooksLeftOut: ['"Setup" is not an event Tachikoma runs hooks at; its hooks were left out'],
      });
    });

    it("refuses hooks of the wrong type, so nothing in the file applies", () => {
      expect(read({ mode: "ask", hooks: [] })).toEqual({
        problem:
          'settings.json: "hooks" must be an object of events, each a list, such as ' +
          '{"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}]} (got a list)',
      });
    });

    // Release 8b plan, Task 1: turned off, the hooks are still read and warned about, so /hooks can say what is off.
    it("reads disableAllHooks as true or false, and still reads the hooks", () => {
      const hooks = { PreToolUse: [{ hooks: [{ type: "command", command: "a", if: "Bash(*)" }, { type: "command", command: "b" }] }] };
      const r = read({ disableAllHooks: true, hooks });
      expect(r).toEqual({
        settings: { disableAllHooks: true, hooks: [{ event: "PreToolUse", matcher: { all: true }, command: "b", async: false, where: '"PreToolUse"' }] },
        warnings: ['settings.json: "hooks": "PreToolUse" has a hook with "if", which Tachikoma cannot check, so it was left out: a'],
        hooksLeftOut: ['"PreToolUse" has a hook with "if", which Tachikoma cannot check, so it was left out: a'],
      });
      expect(read({ disableAllHooks: false })).toEqual({ settings: { disableAllHooks: false }, warnings: [] });
      for (const bad of ["true", 1, null]) {
        expect(problem({ disableAllHooks: bad })).toBe(`settings.json: "disableAllHooks" must be true or false, without quotes (got ${got(bad)})`);
      }
    });

    // The user's choice, 2026-11-10, terminal checklist: /hooks's left-out rows name a hook as /hooks does (hookName); the
    // warnings said at launch and at a live edit keep its whole command.
    it("gives /hooks's left-out rows the hook's short name, and the warnings its whole command", () => {
      const node = "C:\\Program Files\\nodejs\\node.exe";
      const hooks = {
        PreToolUse: [{ hooks: [
          { type: "command", command: node, args: ["C:\\h\\audit.js"], if: "Bash(*)" },
          { type: "command", command: "jq -r '.x' || exit 2", statusMessage: "guard", comment: "mine" },
        ] }],
        TeammateIdle: [],
      };
      const r = read({ hooks });
      if ("problem" in r) throw new Error(r.problem);
      expect(r.warnings).toEqual([
        `settings.json: "hooks": "PreToolUse" has a hook with "if", which Tachikoma cannot check, so it was left out: ${node} C:\\h\\audit.js`,
        `settings.json: "hooks": "PreToolUse" has a hook with "comment", which is not a hook field; it was left out: jq -r '.x' || exit 2`,
        'settings.json: "hooks": "TeammateIdle" is not an event Tachikoma runs hooks at; its hooks were left out',
      ]);
      const rows = [
        '"PreToolUse" has a hook with "if", which Tachikoma cannot check, so it was left out: node audit.js',
        '"PreToolUse" has a hook with "comment", which is not a hook field; it was left out: guard',
        '"TeammateIdle" is not an event Tachikoma runs hooks at; its hooks were left out',
      ];
      expect(r.hooksLeftOut).toEqual(rows);
      expect(hooksOf(r.settings, r.hooksLeftOut).leftOut).toEqual(rows);
    });

    // The code review of the change: two hooks whose warnings are the same each keep their own name, in the file's order.
    it("names two left-out hooks with the same warning each by its own statusMessage", () => {
      const left = (statusMessage: string) => ({ type: "command", command: "jq x", if: "Bash(*)", statusMessage });
      const r = read({ hooks: { Stop: [{ hooks: [left("first"), left("second")] }] } });
      if ("problem" in r) throw new Error(r.problem);
      const said = 'has a hook with "if", which Tachikoma cannot check, so it was left out: ';
      expect(r.warnings).toEqual([`settings.json: "hooks": "Stop" ${said}jq x`, `settings.json: "hooks": "Stop" ${said}jq x`]);
      expect(r.hooksLeftOut).toEqual([`"Stop" ${said}first`, `"Stop" ${said}second`]);
    });
  });

  // Release 8c plan, Task 2: the servers themselves are read in src/mcp/config.ts (tests/mcp/config.test.ts).
  describe("mcpServers", () => {
    it("reads the servers, filling ${VAR} from the environment it is given, and applies the other entries", () => {
      const r = readSettings(JSON.stringify({ mode: "ask", mcpServers: { tv: { command: "${BIN}" }, w: { type: "ws" } } }), { BIN: "node" });
      expect(r).toEqual({
        settings: {
          mode: "ask",
          mcpServers: [{
            name: "tv", safe: "tv", where: "user", trusted: null, trustedTools: [], alwaysLoad: false,
            entry: { kind: "stdio", command: "node", args: [], env: {} },
            written: createHash("sha256").update(JSON.stringify({ command: "${BIN}" })).digest("hex"),
            asWritten: { command: "${BIN}", args: [] },
          }],
        },
        warnings: ['settings.json: "mcpServers": "w" has "type" "ws", which Tachikoma does not support; it was left out'],
      });
    });

    it("refuses mcpServers of the wrong type, so nothing in the file applies", () => {
      expect(read({ mode: "ask", mcpServers: [{ command: "node" }] })).toEqual({
        problem: 'settings.json: "mcpServers" must be an object of servers (got a list)',
      });
    });
  });

  // Answer 52 (2): where the parser stopped, as a line and a column, never the parser's words, which quote the file.
  it("says where the file is not valid JSON, by line and column only", () => {
    expect(readSettings("{")).toEqual({ problem: "settings.json is not valid JSON: line 1, column 2" });
    expect(readSettings('{"mode": ')).toEqual({ problem: "settings.json is not valid JSON: line 1, column 10" });
    expect(readSettings('{\r\n  "mode": "ask",\r\n}')).toEqual({ problem: "settings.json is not valid JSON: line 3, column 1" });
    expect(readSettings(`${BOM}{"mode" "ask"}`)).toEqual({ problem: "settings.json is not valid JSON: line 1, column 9" });
  });

  // Where the parser itself gives a line and a column, they are the same.
  it("says the parser's own line and column where it gives them", () => {
    const texts = ['{"a":1,}', '{"a" 1}', "[1,2", '{"a":"x"} junk', '{\n  "a": 1\n  "b": 2\n}', '{"a": "x\ny"}', '{"a": "\\q"}', '{"a": -}', '{"a": 01}', '{"a": 1.}', '{"a": 1e}',
      // A lone carriage return is a line break too (answer 53).
      "false\ra.]", '{"a": 1,\r"b" 2}', '{"a": 1,\r\n\r"b" 2}'];
    for (const text of texts) {
      let at = "";
      try {
        JSON.parse(text);
      } catch (err) {
        const m = /\(line (\d+) column (\d+)\)/.exec((err as Error).message);
        at = m ? `line ${m[1]}, column ${m[2]}` : "";
      }
      expect(at).not.toBe("");
      expect(readSettings(text)).toEqual({ problem: `settings.json is not valid JSON: ${at}` });
    }
  });

  it("never quotes the file when it is not valid JSON", () => {
    const text = `{\n  "lead": "llamacpp:x",\n  "llamaServer": {"address": 'http://alice:s3cr3t-pw@127.0.0.1:8080'}\n}`;
    const r = readSettings(text);
    expect(r).toEqual({ problem: "settings.json is not valid JSON: line 3, column 30" });
    for (const s of ["alice", "s3cr3t-pw", "http"]) expect(JSON.stringify(r)).not.toContain(s);
  });

  it("refuses a file that is not one object, without quoting it", () => {
    for (const text of ["[]", '"lead"', "null", "5", '[{"llamaServer": {"address": "http://alice:s3cr3t-pw@127.0.0.1:8080"}}]']) {
      const r = readSettings(text);
      expect(r).toEqual({ problem: 'settings.json must be one object, such as {"lead": "ollama:qwen3:8b"}' });
      for (const s of ["alice", "s3cr3t-pw"]) expect(JSON.stringify(r)).not.toContain(s);
    }
  });

  // Answer 53 (1): an object or a list under an entry that takes something else is named by its kind, as it may hold a
  // password; a plain value is shown as before.
  it("names an object or a list by its kind under the wrong entry, never its contents", () => {
    const server = { address: "http://alice:s3cr3t-pw@127.0.0.1:8080" };
    const cases: [unknown, string][] = [
      [{ lead: server }, 'settings.json: "lead" must be text in quotes (got an object)'],
      [{ lead: [server.address] }, 'settings.json: "lead" must be text in quotes (got a list)'],
      [{ mode: server }, 'settings.json: "mode" must be text in quotes (got an object)'],
      [{ maxTasks: [server] }, 'settings.json: "maxTasks" must be a number, without quotes (got a list)'],
      [{ status: server }, 'settings.json: "status" must be a list of names, such as ["lead", "context"] (got an object)'],
      [{ allowedSites: server }, 'settings.json: "allowedSites" must be a list of names, such as ["github.com", "example.com:8443"] (got an object)'],
      [{ workers: [server] }, 'settings.json: "workers" must be a list of worker names, such as ["claude-code", "claude-code:opus"] (got a list)'],
      [{ search: server }, 'settings.json: "search" must be true or false, without quotes (got an object)'],
      [{ vimInsertModeRemaps: [server] }, 'settings.json: "vimInsertModeRemaps" must be an object, such as {"jj": "<Esc>"} (got a list)'],
      [{ dangerousCommands: { off: server } }, `settings.json: "dangerousCommands.off" must be a list of: ${KINDS.join(", ")} (got an object)`],
      [{ dangerousCommands: { off: [server] } }, `settings.json: "dangerousCommands.off" must be a list of: ${KINDS.join(", ")} (got an object)`],
      [{ sandboxLimits: { memory: [server.address] } }, 'settings.json: "sandboxLimits.memory" must be a whole number of gigabytes or megabytes in quotes, such as "8g" or "512m" (got a list)'],
      [{ memory: { use: server } }, 'settings.json: "memory": "use" must be the full path to your mempalace-mcp program (got an object)'],
      [{ hooks: [server] }, 'settings.json: "hooks" must be an object of events, each a list, such as {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}]} (got a list)'],
    ];
    for (const [data, line] of cases) {
      expect(problem(data)).toBe(line);
      for (const s of ["alice", "s3cr3t-pw"]) expect(problem(data)).not.toContain(s);
    }
    // A hook's own fields too (src/hooks/config.ts, the same words).
    const hook = problem({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: server }] }] } });
    expect(hook).toMatch(/ \(got an object\)$/);
    for (const s of ["alice", "s3cr3t-pw"]) expect(hook).not.toContain(s);
    // Plain values as before.
    expect(problem({ lead: 5 })).toBe('settings.json: "lead" must be text in quotes (got 5)');
    expect(problem({ search: "no" })).toBe('settings.json: "search" must be true or false, without quotes (got "no")');
    expect(problem({ maxTasks: null })).toBe('settings.json: "maxTasks" must be a number, without quotes (got null)');
  });

  // Answer 55: text shown in a line keeps an address's "user:password@" or "user@" out, as "…@"; the rest as before.
  it("shows text with an address's user name and password as …@", () => {
    const address = "http://alice:s3cr3t-pw@127.0.0.1:8080";
    const cases: [unknown, string][] = [
      [{ mode: address }, 'settings.json: "mode" must be one of: ask, project, auto, never (got "http://…@127.0.0.1:8080")'],
      [{ mode: "https://alice@127.0.0.1" }, 'settings.json: "mode" must be one of: ask, project, auto, never (got "https://…@127.0.0.1")'],
      [{ mode: "http://alice:s3cr3t@pw@127.0.0.1/x@y" }, 'settings.json: "mode" must be one of: ask, project, auto, never (got "http://…@y")'], // up to the last "@", answer 56
      [{ status: ["lead", address] }, `settings.json: "status" must be one of: lead, context, tokens, cost, requests, mode, errors, memory, index, project, time, tasks, loop, tools (got "http://…@127.0.0.1:8080")`],
      [{ timeLimitCounts: address }, 'settings.json: "timeLimitCounts" must be one of: working, wall (got "http://…@127.0.0.1:8080")'],
      [{ search: address }, 'settings.json: "search" must be true or false, without quotes (got "http://…@127.0.0.1:8080")'],
      [{ workers: [address] }, 'settings.json: "workers": "http://…@127.0.0.1:8080" is not a Claude Code worker; use claude-code, claude-code:<model>, claude-code-api or claude-code-api:<model>'],
      [{ dangerousCommands: { add: [`curl '${address}'`] } }, `settings.json: "dangerousCommands.add" rules are matched word by word and cannot hold quotes (got "curl 'http://…@127.0.0.1:8080'")`],
      [{ dangerousCommands: { off: [address] } }, `settings.json: "dangerousCommands.off" must be a list of: ${KINDS.join(", ")} (got "http://…@127.0.0.1:8080")`],
    ];
    for (const [data, line] of cases) {
      expect(problem(data)).toBe(line);
      for (const s of ["alice", "s3cr3t", "pw"]) expect(problem(data)).not.toContain(s);
    }
    // A hook's matcher that is not a pattern, and a hook kind that does not run.
    const matcher = problem({ hooks: { PreToolUse: [{ matcher: `(${address}`, hooks: [{ type: "command", command: "x" }] }] } });
    expect(matcher).toContain("http://…@127.0.0.1:8080");
    const kind = read({ hooks: { PreToolUse: [{ hooks: [{ type: address }] }] } });
    expect(JSON.stringify(kind)).toContain("http://…@127.0.0.1:8080");
    for (const said of [matcher, JSON.stringify(kind)]) for (const s of ["alice", "s3cr3t"]) expect(said).not.toContain(s);
    // Text with no address in it is shown as before.
    expect(problem({ mode: "me@example.com" })).toBe('settings.json: "mode" must be one of: ask, project, auto, never (got "me@example.com")');
  });

  // Answer 56: up to the last "@" of a run of text with no space or quote in it, so a password holding "/", "#" or "?" is
  // hidden too, and a "name:secret@" with no scheme in front; an e-mail-like name with no ":" before its "@" is not.
  it("shows a login with / # or ? in its password, or with no scheme, as …@", () => {
    const mode = (value: string) => problem({ mode: value });
    const got = (shown: string) => `settings.json: "mode" must be one of: ask, project, auto, never (got "${shown}")`;
    const cases: [string, string][] = [
      ["http://alice:s3/cret@127.0.0.1", "http://…@127.0.0.1"],
      ["http://alice:s3#cret@127.0.0.1", "http://…@127.0.0.1"],
      ["https://alice:s3?cret@127.0.0.1:8080/v1", "https://…@127.0.0.1:8080/v1"],
      ["alice:s3cr3t@127.0.0.1:8080", "…@127.0.0.1:8080"],
      ["use alice:s3cr3t@127.0.0.1:8080 now", "use …@127.0.0.1:8080 now"],
      ["http://[::1]:8080 http://alice:s3/cret@[::1]:8080 http://:s3cr3t@h http://alice:@h", "http://[::1]:8080 http://…@[::1]:8080 http://…@h http://…@h"],
    ];
    for (const [value, shown] of cases) {
      expect(mode(value)).toBe(got(shown));
      for (const s of ["alice", "s3", "cret"]) expect(mode(value)).not.toContain(s);
    }
    // An e-mail-like name with no ":" before its "@" stays as written.
    expect(mode("me@example.com")).toBe(got("me@example.com"));
    expect(mode("write to me@example.com")).toBe(got("write to me@example.com"));
    // Long text with many ":" and "@" and no space is read once through, not tried from every place.
    expect(mode(`${":@".repeat(500_000)}x`)).toBe(got("…@x"));
  });

  // Answer 57: runs of text end at white space only, so a password holding a quote is hidden too, in a value shown in a
  // frame and in a line that holds the value JSON-quoted. A frame's opening quote may go with it.
  it("shows a login with a quote in its password as …@", () => {
    const frame = (value: string) => problem({ mode: value });
    const got = (shown: string) => `settings.json: "mode" must be one of: ask, project, auto, never (got "${shown}")`;
    expect(frame('http://alice:pa"ss@127.0.0.1')).toBe(got("http://…@127.0.0.1"));
    expect(frame("alice:pa'ss@host")).toBe(got("…@host"));
    expect(problem({ search: 'http://alice:pa"ss@127.0.0.1' })).toBe(
      'settings.json: "search" must be true or false, without quotes (got "http://…@127.0.0.1")',
    );
    // A hook's matcher line is hidden whole, after the value is JSON-quoted (a quote in it written \").
    const matcher = (value: string) => problem({ hooks: { PreToolUse: [{ matcher: value, hooks: [{ type: "command", command: "x" }] }] } });
    for (const value of ['(http://alice:pa"ss@127.0.0.1', "(alice:pa'ss@127.0.0.1", '(alice:pa"ss@127.0.0.1']) {
      const said = matcher(value)!;
      expect(said).toContain("…@127.0.0.1");
      for (const s of ["alice", 'pa"', "pa'", 'pa\\"']) expect(said).not.toContain(s);
    }
    expect(frame('"me@example.com"')).toBe(got('"me@example.com"'));
    expect(frame("curl 'http://alice:pw@127.0.0.1:8080'")).toBe(got("curl 'http://…@127.0.0.1:8080'"));
  });

  // Answer 58: no login stays before the run's last "@"; only a leading text up to the first "://" is kept, when nothing
  // in it holds ":" or "@".
  it("shows a login glued before an address in the same run as …@ too", () => {
    const frame = (value: string) => problem({ mode: value });
    const got = (shown: string) => `settings.json: "mode" must be one of: ask, project, auto, never (got "${shown}")`;
    expect([frame("alice:pw@host,http://bob@c"), frame('alice:pw@h"http://x@y')]).toEqual([got("…@c"), got("…@y")]);
    expect(frame("x=http://alice:pw@h")).toBe(got("x=http://…@h"));
    expect(frame('"http://a:b@h')).toBe(got('"http://…@h'));
    for (const value of ["alice:pw@host,http://bob@c", 'alice:pw@h"http://x@y']) {
      for (const s of ["alice", "pw", "bob", "host", "x@"]) expect(frame(value)).not.toContain(s);
    }
  });

  // Windows PowerShell 5.1's Out-File and Set-Content -Encoding utf8 begin the file with one.
  it("reads past a byte-order mark at the start", () => {
    expect(readSettings(`${BOM}{"lead": "ollama:a"}`)).toEqual({ settings: { lead: "ollama:a" }, warnings: [] });
  });

  // An empty file means nothing set, not a broken file (the coordinator's decision, in the spirit of the plan's choice 3).
  it("takes an empty file, or one of only spaces and line breaks, as {}", () => {
    for (const text of ["", " ", "\r\n", " \t\n ", BOM, `${BOM}\r\n`]) expect(readSettings(text)).toEqual({ settings: {}, warnings: [] });
  });
});

describe("loadSettings", () => {
  it("reads ~/.tachikoma/settings.json", () => {
    const home = temp();
    mkdirSync(settingsDir(home));
    writeFileSync(path.join(settingsDir(home), "settings.json"), '{"lead": "ollama:a", "leed": 1}');
    expect(loadSettings(home)).toEqual({ settings: { lead: "ollama:a" }, warnings: ['settings.json: "leed" is not a setting; it was left out'] });
  });

  // Release 10 plan, step 7 and question Q13 (a): the launch's read hands "superpowers": false on as it is.
  it("gives the launch superpowers false from the file", () => {
    const home = temp();
    mkdirSync(settingsDir(home));
    writeFileSync(path.join(settingsDir(home), "settings.json"), '{"superpowers": false}');
    const r = loadSettings(home);
    if ("problem" in r) throw new Error(r.problem);
    expect(r.settings.superpowers).toBe(false);
    expect(r.warnings).toEqual([]);
  });

  it("takes a missing file, or a missing folder, as {}", () => {
    const home = temp();
    expect(loadSettings(home)).toEqual({ settings: {}, warnings: [] });
    mkdirSync(settingsDir(home));
    expect(loadSettings(home)).toEqual({ settings: {}, warnings: [] });
  });

  it("gives a problem for a file it cannot read", () => {
    const home = temp();
    mkdirSync(path.join(settingsDir(home), "settings.json"), { recursive: true }); // a folder where the file goes
    const r = loadSettings(home);
    expect("problem" in r && r.problem).toMatch(/^settings\.json could not be read: EISDIR/);
  });

  // Release 8e plan, step 1 (Q32): the launch's read stops at a value that is not a list under one of the nine events 8e
  // adds, which before 8e was left out with a warning; one under an event Tachikoma does not run hooks at still is.
  it("gives a problem for a value that is not a list under one of release 8e's nine events, and not under another event", () => {
    const home = temp();
    mkdirSync(settingsDir(home));
    const write = (hooks: object) => writeFileSync(path.join(settingsDir(home), "settings.json"), JSON.stringify({ hooks }));
    for (const event of ["PermissionRequest", "PermissionDenied", "StopFailure", "Notification", "PreModelSwitch", "PostModelSwitch",
      "PostToolBatch", "InstructionsLoaded", "ConfigChange"]) {
      write({ [event]: "anything" });
      expect(loadSettings(home)).toEqual({
        problem: `settings.json: "hooks": "${event}" must be a list, such as [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check.sh"}]}] ` +
          '(got "anything")',
      });
    }
    write({ TeammateIdle: "anything", FileChanged: "anything", CwdChanged: "anything" });
    const r = loadSettings(home);
    if ("problem" in r) throw new Error(r.problem);
    expect([r.settings.hooks, r.warnings.length, r.hooksLeftOut!.length]).toEqual([[], 3, 3]);
  });
});

describe("where the file is", () => {
  it("is .tachikoma in the home folder", () => {
    expect(settingsDir(path.join("x", "home"))).toBe(path.join("x", "home", ".tachikoma"));
  });

  it("is shown with ~ for the home folder and the system's own separator", () => {
    expect(shownFile("win32")).toBe("~\\.tachikoma\\settings.json");
    expect(shownFile("linux")).toBe("~/.tachikoma/settings.json");
    expect(shownFile("darwin")).toBe("~/.tachikoma/settings.json");
  });
});
