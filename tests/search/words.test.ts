import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SEARCH_WORDS as W } from "../../src/search/words.js";

// Release 11 plan, step 9: every line search shows the user or the model, as the user approved them with eleven
// answers. The exact texts are held here so a later step cannot change one the user has not seen.

describe("the status line's text", () => {
  it("has the design's form, with the time left", () => {
    expect(W.status(3120, 11764, 40 * 60)).toBe("index 3,120/11,764, about 40 min left");
  });

  it("has no time before the first piece", () => {
    expect(W.status(0, 11764)).toBe("index 0/11,764");
    expect(W.status(3120, 11764, undefined)).toBe("index 3,120/11,764");
  });

  it("has no time when the time left is not a finite number", () => {
    expect(W.status(3120, 11764, Number.NaN)).toBe("index 3,120/11,764");
    expect(W.status(3120, 11764, Number.POSITIVE_INFINITY)).toBe("index 3,120/11,764");
    expect(W.status(3120, 11764, Number.NEGATIVE_INFINITY)).toBe("index 3,120/11,764");
  });

  it("rounds the time left up to whole minutes, and gives hours past an hour", () => {
    expect(W.status(1, 2058, 30)).toBe("index 1/2,058, about 1 min left");
    expect(W.status(1, 2058, 61)).toBe("index 1/2,058, about 2 min left");
    expect(W.status(84, 2058, 59 * 60)).toBe("index 84/2,058, about 59 min left");
    expect(W.status(84, 2058, 60 * 60)).toBe("index 84/2,058, about 1 h left");
    expect(W.status(84, 2058, 2 * 3600 + 8 * 60)).toBe("index 84/2,058, about 2 h 8 min left");
  });
});

const TIMES =
  "On Tachikoma's own code, a build took about 7 minutes on an RTX 4070 graphics card (measured on 2026-12-06) " +
  "and is estimated at about 2 hours on a processor using 12 threads (from a 5-minute sample). Your project's time " +
  "depends on its size, and a smaller machine takes longer.";
const DOWNLOAD = "Search is not set up yet, so this first downloads its Python packages and the model";
const PYTHON = "(and Python itself if needed)";
const DISK = "; once set up, search takes about 5.1 GB of disk space";

describe("the questions, and the lines after them", () => {
  it("asks for a first build with the measured times, and names the download when search is not set up", () => {
    const lead = "Search by meaning: Tachikoma can build an index of this project so the model can find files by " +
      "what they do, not only by the words in them.";
    expect(W.firstBuild()).toBe(`${lead} ${TIMES} Build it now?`);
    expect(W.firstBuild({ set: "cpu", system: "win32", arch: "x64" })).toBe(
      `${lead} ${TIMES} ${DOWNLOAD}, about 1.8 GB ${PYTHON}. Build it now?`,
    );
  });

  it("names only this machine's download size, and reads well with none", () => {
    // The sentence between the times and the question.
    const before = W.firstBuild().slice(0, -"Build it now?".length);
    const said = (set: "cpu" | "nvidia", system: NodeJS.Platform, arch: NodeJS.Architecture = "x64") =>
      W.firstBuild({ set, system, arch }).slice(before.length, -" Build it now?".length);
    expect(said("cpu", "win32")).toBe(`${DOWNLOAD}, about 1.8 GB ${PYTHON}.`);
    expect(said("cpu", "darwin", "arm64")).toBe(`${DOWNLOAD}, about 1.8 GB ${PYTHON}.`);
    expect(said("nvidia", "darwin", "arm64")).toBe(`${DOWNLOAD}, about 1.8 GB ${PYTHON}.`);
    // The disk figure only where it was measured: Windows with a card (2026-12-08, Python included).
    expect(said("nvidia", "win32")).toBe(`${DOWNLOAD}, about 3.7 GB ${PYTHON}${DISK}.`);
    expect(said("nvidia", "linux", "x64")).toBe(`${DOWNLOAD}, about 4.6 GB ${PYTHON}.`);
    expect(said("nvidia", "linux", "arm64")).toBe(`${DOWNLOAD}, about 4.8 GB ${PYTHON}.`);
    // No size on record: Linux's CPU build (PyTorch's server gives none), and Linux with a card on another processor.
    expect(said("cpu", "linux")).toBe(`${DOWNLOAD} ${PYTHON}.`);
    expect(said("nvidia", "linux", "ppc64")).toBe(`${DOWNLOAD} ${PYTHON}.`);
  });

  it("asks for a rebuild for an index from another version or another machine", () => {
    expect(W.rebuild("version")).toBe(
      "Search by meaning: this project's index was built by another version of search (a different model, or " +
        "files split another way), so it cannot be searched. A rebuild reads every file again. " +
        `${TIMES} Rebuild it now?`,
    );
    expect(W.rebuild("machine", { set: "nvidia", system: "win32", arch: "x64" })).toBe(
      "Search by meaning: this project's index was built for a graphics card feature this machine does not have, so " +
        `it cannot be searched. A rebuild reads every file again. ${TIMES} ${DOWNLOAD}, about 3.7 GB ${PYTHON}` +
        `${DISK}. ` +
        "Rebuild it now?",
    );
  });

  it("says what starts after a yes, or after /index", () => {
    expect(W.started("build", false)).toBe(
      "Building this project's index in the background; you can keep working.",
    );
    expect(W.started("rebuild", false)).toBe(
      "Rebuilding this project's index in the background; you can keep working.",
    );
    expect(W.started("refresh", false)).toBe(
      "Refreshing this project's index in the background; you can keep working.",
    );
    expect(W.started("build", true)).toBe(
      "Setting up search, then building this project's index in the background; you can keep working.",
    );
  });

  it("says what a no leaves", () => {
    expect(W.saidNo).toBe("Search by meaning stays off for this project. /index builds the index at any time.");
    expect(W.saidNoRebuild).toBe(
      "Search by meaning stays off for this project until you run /index, which rebuilds the index.",
    );
  });

  it("says when a saved yes carries on an install or a build", () => {
    expect(W.carryingOn(false)).toBe(
      "Carrying on with this project's index in the background: the last build did not finish.",
    );
    expect(W.carryingOn(true)).toBe(
      "Setting up search again, then carrying on with this project's index in the background: the last set-up or " +
        "build did not finish.",
    );
  });

  it("says that AMD cards are not used yet", () => {
    expect(W.amd).toBe("Search by meaning does not use AMD graphics cards yet, so it runs on the processor here.");
  });
});

describe("the SearchCode tool's words", () => {
  it("describes the tool as Motoko's answer is given", () => {
    expect(W.description(false)).toBe(
      "Find this project's files by meaning: ask in plain words, such as where something is done or decided. " +
        "Returns up to 10 best-matching files, best first, one per line as path:first-last  score, where " +
        "first-last is the file's best-matching part. Scores only rank the files against each other; they are not " +
        "probabilities. The index can be a little behind the latest edits.",
    );
  });

  it("says, in copy mode only, that the index shows the project before this session's changes are applied", () => {
    expect(W.description(true)).toBe(
      `${W.description(false)} In copy mode it shows the project as it was before this session's changes are applied.`,
    );
    expect(W.description(false)).not.toMatch(/copy mode/);
  });

  it("gives the plain answers", () => {
    expect(W.noIndex).toBe("No index yet: this project's first index is still being built.");
    expect(W.rebuilding).toBe("This project's index is being rebuilt and cannot be searched until that is done.");
    expect(W.noMatch).toBe("No files match: this project has no files in the index.");
  });

  it("gives the errors", () => {
    expect(W.unreadable("a reason")).toBe(
      "This project's index could not be read (a reason); carry on without SearchCode for now.",
    );
    expect(W.noRoom("a reason")).toBe(
      "The graphics card has no room for this search (a reason). Nothing was changed, and the next search tries again.",
    );
    expect(W.otherEncoderNow("a reason")).toBe(
      "This project's index was rebuilt by another version of Tachikoma and cannot be searched by this one (a reason).",
    );
  });

  it("says a search got no answer, and that the next one starts search again", () => {
    expect(W.noAnswer("a reason")).toBe(
      "Search by meaning got no answer this time (a reason). The next search starts it again.",
    );
  });

  it("says an index cannot be searched while search is being set up again", () => {
    expect(W.settingUpAgain).toBe(
      "Search by meaning is being set up again; this project's index cannot be searched until that is done.",
    );
  });

  it("tells the model a withheld tool may come back", () => {
    expect(W.withheld("SearchCode")).toBe("Tool SearchCode is not available right now.");
  });
});

describe("the reasons search is off", () => {
  it("says each reason", () => {
    expect(W.noUv).toBe(
      "Search by meaning is off: it needs uv, which was not found on PATH. Install uv (https://docs.astral.sh/uv/) " +
        "and start Tachikoma again.",
    );
    expect(W.setUpFailed("uv said no")).toBe(
      "Search by meaning is off: setting it up failed (uv said no). /index, or the next launch in the window, tries " +
        "again.",
    );
    expect(W.modelHash).toBe(
      "Search by meaning is off: the downloaded model did not match its expected hash. /index, or the next launch in " +
        "the window, tries again.",
    );
    expect(W.notLoaded("a reason")).toBe(
      "Search by meaning is off for this session: the model could not be loaded (a reason). /index in the window " +
        "sets it up again.",
    );
    // With no reason given, no empty brackets (the step 13 review, the user's choice).
    expect(W.notLoaded("")).toBe(
      "Search by meaning is off for this session: the model could not be loaded. /index in the window sets it up " +
        "again.",
    );
    expect(W.wentWrong("an error")).toBe(
      "Search by meaning is off for this session: something went wrong (an error).",
    );
    expect(W.notStarted("a reason")).toBe(
      "Search by meaning is off for this session: it could not be started (a reason).",
    );
    expect(W.notRestarted("a reason")).toBe(
      "Search by meaning is off for this session: it stopped and could not be started again (a reason).",
    );
    expect(W.noAnswerTwice).toBe(
      "Search by meaning is off for this session: refreshing the index got no answer, twice in a row.",
    );
    expect(W.projectRefused("a reason")).toBe(
      "Search by meaning is off: this project's folder may not be read (a reason).",
    );
  });

  it("says why an index that does not match is not used, after a no and otherwise", () => {
    expect(W.offSaidNo("version")).toBe(
      "Search by meaning is off for this project: its index was built by another version of search (a different " +
        "model, or files split another way), and you said no to rebuilding it. /index rebuilds it.",
    );
    expect(W.offSaidNo("unreadable")).toBe(
      "Search by meaning is off for this project: its index could not be read, and you said no to rebuilding it. " +
        "/index rebuilds it.",
    );
    expect(W.offSaidNo("machine")).toBe(
      "Search by meaning is off for this project: its index was built for a graphics card feature this machine does " +
        "not have, and you said no to rebuilding it. /index rebuilds it.",
    );
    expect(W.offIndex("machine")).toBe(
      "Search by meaning is off for this session: this project's index was built for a graphics card feature this " +
        "machine does not have. /index in the window rebuilds it.",
    );
    expect(W.offIndex("unreadable")).toBe(
      "Search by meaning is off for this session: this project's index could not be read. /index in the window " +
        "rebuilds it.",
    );
  });

  it("says what -p leaves for the window", () => {
    expect(W.printDamaged).toBe(
      "Search by meaning is off for this run: this project's index is damaged, and a run with -p does not rebuild " +
        "it. The next session in the window rebuilds it.",
    );
    expect(W.printNotRefreshed("a reason")).toBe(
      "The index was not refreshed in this run (a reason). The next session in the window refreshes it.",
    );
    // Less the reason's one final full stop, as the window's line (the second Codex review, the user's choice).
    expect(W.printNotRefreshed("a reason.")).toBe(
      "The index was not refreshed in this run (a reason). The next session in the window refreshes it.",
    );
    expect(W.printNotRefreshed("a reason..")).toBe(
      "The index was not refreshed in this run (a reason.). The next session in the window refreshes it.",
    );
    // What could not be read, named as the window's line names it (the step 13 review, the user's choice).
    expect(W.printUnread(["/p/a", "/p/b/.gitignore", "/p/c"])).toBe(
      "The index was not refreshed in this run (/p/a, /p/b/.gitignore and /p/c could not be read). The next " +
        "session in the window refreshes it.",
    );
  });
});

describe("a refresh's own lines", () => {
  it("names every path that could not be read, without guessing why", () => {
    const one = W.unread(["/p/a"]);
    const three = W.unread(["/p/a", "/p/b/.gitignore", "/p/c"]);
    expect(one).toBe(
      "The index was not refreshed: /p/a could not be read. It is kept as it was, and the next refresh tries again.",
    );
    expect(three).toBe(
      "The index was not refreshed: /p/a, /p/b/.gitignore and /p/c could not be read. It is kept as it was, and " +
        "the next refresh tries again.",
    );
    // A .gitignore the path check refuses comes this way too (answers.md, step 8's review), so no cause is named.
    for (const line of [one, three]) expect(line).not.toMatch(/permission|locked|in use|denied/i);
  });

  it("says a refresh failed in the window, with the writer's reason less its final full stop", () => {
    const line = "The index was not refreshed (a reason). It is kept as it was, and the next refresh tries again.";
    expect(W.notRefreshed("a reason")).toBe(line);
    expect(W.notRefreshed("a reason.")).toBe(line);
    expect(W.notRefreshed("a reason..")).toBe(
      "The index was not refreshed (a reason.). It is kept as it was, and the next refresh tries again.",
    );
  });

  it("counts the files left out", () => {
    expect(W.leftOut(1)).toBe(
      "1 file could not be opened and was left out of the index; a later refresh adds it once it can be.",
    );
    expect(W.leftOut(1200)).toBe(
      "1,200 files could not be opened and were left out of the index; a later refresh adds them once they can be.",
    );
  });

  it("says a move to the processor and a build's note", () => {
    expect(W.fallback("a reason")).toBe(
      "This project's index was built on the processor: the graphics card ran out of memory (a reason).",
    );
    expect(W.note("a note")).toBe("Search's index: a note.");
  });
});

describe("/index, the exit's wait and the settings", () => {
  it("has /index's lines", () => {
    expect(W.usage).toBe("Usage: /index");
    expect(W.already).toBe("This project's index is already being built or refreshed.");
    expect(W.ready).toBe("This project's index is ready; the model can now use SearchCode.");
    expect(W.switchedOff).toBe('Search by meaning is switched off: "search": false in settings.json.');
    expect(W.goneHeading).toBe("These indexes belong to project folders that no longer exist:");
    expect(W.removeGone(1)).toBe("Remove this index?");
    expect(W.removeGone(2)).toBe("Remove these 2 indexes?");
    expect(W.removed(1)).toBe("Removed 1 index.");
    expect(W.removed(2)).toBe("Removed 2 indexes.");
    expect(W.keptInUse("/gone/p")).toBe("Kept the index of /gone/p: a window is using it.");
    expect(W.keptBack("/gone/p")).toBe("Kept the index of /gone/p: its project folder is there again.");
  });

  it("says the exit waits, and how to cut the wait", () => {
    expect(W.exitWait).toBe("Refreshing this project's index before exiting (Ctrl-C skips the wait).");
  });

  it("says a change to the setting waits for the next launch, as the other settings' notes do", () => {
    expect(W.nextLaunch).toBe('"search" changes in settings.json take effect at the next launch');
  });
});

// The lines a -p run can show (plan 2b item 13; the design, "In each mode"), each with sample parameters. In -p nobody
// is asked and there is no /index, so none of them asks, and each that names /index says where it is typed.
const PRINTED = [
  W.description(false), W.description(true), W.noIndex, W.rebuilding, W.noMatch, W.unreadable("r"), W.noRoom("r"),
  W.otherEncoderNow("r"),
  W.withheld("SearchCode"), W.noAnswer("r"), W.notLoaded("r"), W.notLoaded(""), W.wentWrong("r"), W.notStarted("r"),
  W.notRestarted("r"), W.noAnswerTwice,
  W.projectRefused("r"), W.offIndex("version"), W.offIndex("machine"), W.offIndex("unreadable"), W.printDamaged,
  W.printNotRefreshed("r"), W.printUnread(["/p/a"]), W.unread(["/p/a"]), W.leftOut(2), W.fallback("r"), W.note("n"),
  W.exitWait,
];

describe("the lines in every mode", () => {
  it("never asks, and never sends -p to a command it does not have", () => {
    for (const line of PRINTED) {
      expect(line.endsWith("?"), line).toBe(false);
      for (const at of line.matchAll(/\/index/g)) expect(line.slice(at.index), line).toMatch(/^\/index in the window/);
      expect(line, line).not.toMatch(/next launch(?! in the window)|keep working|you said|status line/);
    }
  });

  it("holds no path from this machine; a path is always a parameter", () => {
    const source = readFileSync(new URL("../../src/search/words.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/home\/|AppData|\.tachikoma[\\/]/);
  });
});
