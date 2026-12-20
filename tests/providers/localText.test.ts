import { describe, expect, it } from "vitest";
import * as T from "../../src/providers/localText.js";

// Release 12c plan, step 1: the local servers' words of the plan's section 5 (W115 for the two server entries, W119 to
// W126), approved by the user with the plan on 2026-12-17, compared word for word with the plan for sample values.
// Every address and code below is a test fixture.

const FILE = "C:\\Users\\someone\\.tachikoma\\settings.json";
const ADDRESS = "http://127.0.0.1:8080";

describe("localText: the server settings", () => {
  it("says a change waits for the next launch (W115)", () => {
    expect(T.serverLive("llamacpp")).toBe('"llamaServer" changes in settings.json take effect at the next launch');
    expect(T.serverLive("ollama")).toBe('"ollamaServer" changes in settings.json take effect at the next launch');
  });

  it("says llamacpp needs its setting (W119)", () => {
    expect(T.noServerSetting(FILE)).toBe(
      `llamacpp: needs "llamaServer" in ${FILE}, such as {"llamaServer": {"address": "http://127.0.0.1:<port>", ` +
        '"command": "<your llama-server start command>"}}',
    );
  });
});

describe("localText: starting and stopping a server (W120 to W126)", () => {
  it("says the start and the ready line for each server (W120, W121)", () => {
    expect(T.starting("llamacpp", ADDRESS)).toBe(`Starting the llama.cpp server at ${ADDRESS}...`);
    expect(T.starting("ollama", ADDRESS)).toBe(`Starting the Ollama server at ${ADDRESS}...`);
    expect(T.ready("llamacpp")).toBe("The llama.cpp server is ready.");
    expect(T.ready("ollama")).toBe("The Ollama server is ready.");
  });

  // W122's article goes with the server's name (answers.md item 13, the user's fix at step 1's review).
  it("says something else answers (W122)", () => {
    expect(T.notThatServer("llamacpp", ADDRESS, FILE)).toBe(
      `${ADDRESS} answers, but not as a llama.cpp server, so it is not used. Check "llamaServer" in ${FILE}.`,
    );
    expect(T.notThatServer("ollama", ADDRESS, FILE)).toBe(
      `${ADDRESS} answers, but not as an Ollama server, so it is not used. Check "ollamaServer" in ${FILE}.`,
    );
  });

  it("says nothing answers and there is no command (W123)", () => {
    expect(T.nothingAnswers("ollama", ADDRESS, FILE)).toBe(
      `Nothing answers at ${ADDRESS}, and "ollamaServer" in ${FILE} has no "command" to start a server with. Start it ` +
        'yourself, or add "command".',
    );
  });

  it("says the start command ended first, with its last lines below when it printed any (W124)", () => {
    expect(T.startEnded("llamacpp", 1, [])).toBe(
      "The llama.cpp server's start command ended before the server was ready (exit code 1).",
    );
    expect(T.startEnded("ollama", 2, ["error: bind failed", "exiting"])).toBe(
      "The Ollama server's start command ended before the server was ready (exit code 2). Its last lines:\n" +
        "error: bind failed\nexiting",
    );
  });

  it("says the wait was stopped, and the stop at session end (W125, W126)", () => {
    expect(T.stoppedWaiting("llamacpp")).toBe("Stopped waiting for the llama.cpp server; it is still starting.");
    expect(T.stoppedServer("ollama")).toBe("Stopped the Ollama server Tachikoma started.");
  });
});

// Release 12d plan, step 1: the "still not ready" note (W127a, W127b), approved by the user with the 12d design on
// 2026-12-20, and the cleaner that picks its last line from the kept output. Every printed line below is a fixture.
describe("localText: the still-not-ready note (W127a, W127b)", () => {
  const SLOW = "A busy graphics card or a first load from disk can slow it down.";

  it("the note's words at one minute, with and without a last line, for both servers", () => {
    expect(T.stillNotReady("llamacpp", 1, "load_tensors: loading model tensors")).toBe(
      `The llama.cpp server is still not ready after 60 s. ${SLOW} Its last line: load_tensors: loading model tensors`,
    );
    expect(T.stillNotReady("llamacpp", 1)).toBe(`The llama.cpp server is still not ready after 60 s. ${SLOW}`);
    expect(T.stillNotReady("ollama", 1, "pulling manifest")).toBe(
      `The Ollama server is still not ready after 60 s. ${SLOW} Its last line: pulling manifest`,
    );
    expect(T.stillNotReady("ollama", 1)).toBe(`The Ollama server is still not ready after 60 s. ${SLOW}`);
  });

  it("the note's words from the second minute", () => {
    expect(T.stillNotReady("llamacpp", 2, "still loading")).toBe(
      `The llama.cpp server is still not ready after 2 min. ${SLOW} Its last line: still loading`,
    );
    expect(T.stillNotReady("ollama", 2)).toBe(`The Ollama server is still not ready after 2 min. ${SLOW}`);
    expect(T.stillNotReady("llamacpp", 3)).toBe(`The llama.cpp server is still not ready after 3 min. ${SLOW}`);
    expect(T.stillNotReady("ollama", 3, "x")).toBe(`The Ollama server is still not ready after 3 min. ${SLOW} Its last line: x`);
  });
});

describe("localText: the note's last line", () => {
  it("the last line: the latest line that is not blank", () => {
    expect(T.lastLine("first\nsecond\n\n   \n")).toBe("second");
    expect(T.lastLine("first\r\nsecond\r\n\r\n")).toBe("second");
    expect(T.lastLine("first\nsecond\nunfinished")).toBe("unfinished");
  });

  it("the last line: progress written with carriage returns gives the latest part", () => {
    expect(T.lastLine("loading 10%\rloading 50%\rloading 90%")).toBe("loading 90%");
    expect(T.lastLine("start\nloading 10%\rloading 50%\r\n")).toBe("loading 50%");
  });

  it("the last line: escape sequences and control characters are removed, and a line of only those counts as blank", () => {
    expect(T.lastLine("\x1b[32mready to load\x1b[0m")).toBe("ready to load");
    expect(T.lastLine("\x1b]0;a window title\x07after the title")).toBe("after the title");
    expect(T.lastLine("a\tb\x07c\x00d\x7fe")).toBe("abcde");
    expect(T.lastLine("the real line\n\x1b[2K\x1b[1G\x07\t\n")).toBe("the real line");
  });

  it("the last line: an escape sequence with no end mark is removed to the end of its line", () => {
    expect(T.lastLine("start\n\x1b]0;my title")).toBe("start");
    expect(T.lastLine("before the title \x1b]0;my title")).toBe("before the title ");
  });

  it("the last line: a very long line is given whole", () => {
    const long = "llama_model_load: " + "x".repeat(5000) + " end";
    expect(T.lastLine(`earlier\n${long}\n`)).toBe(long);
  });

  it("the last line: nothing printed gives none", () => {
    expect(T.lastLine("")).toBeUndefined();
    expect(T.lastLine("\n\r\n  \x1b[0m\n")).toBeUndefined();
  });
});
