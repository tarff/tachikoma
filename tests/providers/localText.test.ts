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
