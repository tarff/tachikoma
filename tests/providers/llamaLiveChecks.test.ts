import { describe, expect, it } from "vitest";
import { expectedLines, type GreyLine, screensavers, startToReady } from "../live/llamaChecks.js";
import { ready, starting, stillNotReady, stoppedServer, stoppedWaiting } from "../../src/providers/localText.js";

// Release 12d plan, step 4: the pure checks the live llama.cpp test (tests/live/llama.live.test.ts) uses, tested here
// so no test under tests/live/ has to run. Every address, time, name and process id below is a test fixture; the
// minute is the design's 60 s (release 12d design, section 2).

const ADDRESS = "http://127.0.0.1:8080";
const MINUTE = 60_000;
const T0 = 1_000_000;
// When the live test sends its request: before the start line, as Tachikoma's note clock starts before that line.
const SENT = T0 - 50;

const grey = (line: string, at: number): GreyLine => ({ line, at });
const start = grey(starting("llamacpp", ADDRESS), T0);
const note = (minutes: number, at: number, line?: string) => grey(stillNotReady("llamacpp", minutes, line), at);
const readyAt = (at: number) => grey(ready("llamacpp"), at);
const stopAt = (at: number) => grey(stoppedServer("llamacpp"), at);

// Whether the check takes the lines as they came: the live test compares them with toEqual, so a line that does not
// fit shows in the difference.
const fits = (greys: GreyLine[], stopped: boolean) => {
  const came = greys.map((g) => g.line);
  return JSON.stringify(expectedLines(greys, ADDRESS, stopped, SENT)) === JSON.stringify(came);
};

describe("llamaChecks: the screensaver look", () => {
  it("finds a running screensaver by its .scr name, any case, and nothing else", () => {
    const list = [
      { pid: 11, name: "Ribbons.scr" },
      { pid: 12, name: "MYSTIFY.SCR" },
      { pid: 13, name: "Bubbles.Scr" },
      { pid: 14, name: "scrnsave.exe" },
      { pid: 15, name: "notes.scr.txt" },
      { pid: 16, name: "picture.scrx" },
      { pid: 17, name: "scr" },
      { pid: 18, name: "llama-server.exe" },
    ];
    expect(screensavers(list).map((p) => p.pid)).toEqual([11, 12, 13]);
    expect(screensavers([{ pid: 14, name: "scrnsave.exe" }])).toEqual([]);
  });
});

describe("llamaChecks: the grey lines", () => {
  it("accepts start, ready, stop with no note", () => {
    expect(fits([start, readyAt(T0 + 5_000), stopAt(T0 + 9_000)], true)).toBe(true);
    expect(fits([start, readyAt(T0 + 5_000)], false)).toBe(true);
    // Each ending as the live test expects it today.
    expect(fits([start, readyAt(T0 + 5_000)], true)).toBe(false);
    expect(fits([start, readyAt(T0 + 5_000), stopAt(T0 + 9_000)], false)).toBe(false);
    expect(fits([start], false)).toBe(false);
    expect(fits([], false)).toBe(false);
  });

  it("accepts notes for 1, 2 and 3 minutes between start and ready", () => {
    const notes = [
      note(1, T0 + MINUTE),
      note(2, T0 + 2 * MINUTE + 40, "loading model"),
      note(3, T0 + 3 * MINUTE + 900),
    ];
    expect(fits([start, ...notes, readyAt(T0 + 3 * MINUTE + 5_000), stopAt(T0 + 4 * MINUTE)], true)).toBe(true);
    expect(fits([start, ...notes, readyAt(T0 + 3 * MINUTE + 5_000)], false)).toBe(true);
  });

  it("accepts a skipped minute: 60 s, then 3 min", () => {
    const skipped = note(3, T0 + 3 * MINUTE + 20, "done 90%");
    const greys = [start, note(1, T0 + MINUTE + 10), skipped, readyAt(T0 + 4 * MINUTE)];
    expect(fits(greys, false)).toBe(true);
  });

  it("refuses minutes that repeat or fall, a note after ready, a note for Ollama, and any other line", () => {
    const end = readyAt(T0 + 5 * MINUTE);
    expect(fits([start, note(1, T0 + MINUTE), note(1, T0 + 2 * MINUTE), end], false)).toBe(false);
    expect(fits([start, note(2, T0 + 2 * MINUTE), note(1, T0 + 3 * MINUTE), end], false)).toBe(false);
    expect(fits([start, readyAt(T0 + 5_000), note(1, T0 + MINUTE)], false)).toBe(false);
    expect(fits([start, readyAt(T0 + 5_000), note(1, T0 + MINUTE), stopAt(T0 + 2 * MINUTE)], true)).toBe(false);
    const ollama = grey(stillNotReady("ollama", 1), T0 + MINUTE);
    expect(fits([start, ollama, end], false)).toBe(false);
    expect(fits([start, grey(stoppedWaiting("llamacpp"), T0 + MINUTE), end], false)).toBe(false);
    expect(fits([start, grey("something else", T0 + MINUTE), end], false)).toBe(false);
    // A note whose last-line part is there but empty is not one Tachikoma says.
    expect(fits([start, note(1, T0 + MINUTE, ""), end], false)).toBe(false);
    // A second start line is not a note.
    expect(fits([start, grey(start.line, T0 + MINUTE), end], false)).toBe(false);
  });

  it("refuses a note that arrived sooner than the minutes it says", () => {
    // Counted from the request.
    const end = readyAt(T0 + 5 * MINUTE);
    expect(fits([start, note(1, SENT + MINUTE - 1), end], false)).toBe(false);
    expect(fits([start, note(1, SENT + MINUTE), note(3, SENT + 3 * MINUTE - 1), end], false)).toBe(false);
    expect(fits([start, note(2, SENT + MINUTE + 30_000), end], false)).toBe(false);
    // At exactly the minutes it says, it fits.
    expect(fits([start, note(1, SENT + MINUTE), note(3, SENT + 3 * MINUTE), end], false)).toBe(true);
  });

  it(
    "accepts a note that arrives just under m × 60 s after the start line but at least m × 60 s after the request",
    () => {
      const greys = [start, note(1, T0 + MINUTE - 3), note(2, T0 + 2 * MINUTE - 3), readyAt(T0 + 3 * MINUTE)];
      expect(fits(greys, false)).toBe(true);
    },
  );

  it("gives the seconds from the start line to the ready line", () => {
    const greys = [start, note(1, T0 + MINUTE), readyAt(T0 + 80_100), stopAt(T0 + 90_000)];
    expect(startToReady(greys, ADDRESS)).toBe(80.1);
    expect(startToReady([start, readyAt(T0 + 20_100)], ADDRESS)).toBe(20.1);
    expect(startToReady([start, note(1, T0 + MINUTE)], ADDRESS)).toBeUndefined();
    expect(startToReady([readyAt(T0 + 20_100)], ADDRESS)).toBeUndefined();
  });
});
