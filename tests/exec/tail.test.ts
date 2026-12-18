import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { killTree } from "../../src/exec/local.js";
import { tail } from "../../src/exec/tail.js";

// Release 12c plan, step 6: the keeper of a stream's last characters, the twin of collect (src/exec/local.ts), which
// keeps the first.

// Feeds the chunks to a keeper of `limit` characters and gives what it kept once the stream has ended.
async function kept(chunks: (string | Buffer)[], limit?: number) {
  const stream = new PassThrough();
  const keeper = tail(stream, limit);
  const ended = new Promise((resolve) => stream.on("end", resolve));
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await ended;
  return keeper();
}

describe("tail", () => {
  it("keeps an output within its limit whole", async () => {
    expect(await kept(["one\n", "two\n", "three"], 20)).toBe("one\ntwo\nthree");
  });

  it("keeps the newest characters of a longer output, from a line start", async () => {
    // The newest 9 are "\nbbb\nccc\n"; from the line start after the first line ending, 8 of them.
    expect(await kept(["aaa\nbbb\nccc\n"], 9)).toBe("bbb\nccc\n");
    expect(await kept(["aaa\n", "bbb\n", "ccc\n", "ddd"], 8)).toBe("ccc\nddd");
  });

  it("keeps the newest characters as they are when no line start leaves any", async () => {
    expect(await kept(["abcdefghij"], 4)).toBe("ghij");
    expect(await kept(["aaa\nbbbbbbbbbb"], 6)).toBe("bbbbbb");
    expect(await kept(["aaa\nbbbbbbbbb\n"], 6)).toBe("bbbbb\n");
  });

  it("holds the last characters of an output longer than MAX_TOOL_OUTPUT, never the first", async () => {
    const lines = Array.from({ length: 5000 }, (_, n) => `made-up line ${n + 1}\n`);
    const text = await kept(lines);
    expect(lines.join("").length).toBeGreaterThan(MAX_TOOL_OUTPUT);
    expect(text.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT);
    expect(text.startsWith("made-up line ")).toBe(true);
    expect(text.endsWith("made-up line 5000\n")).toBe(true);
    expect(text).not.toContain("made-up line 1\n");
    expect(lines.join("").endsWith(text)).toBe(true);
  });

  it("decodes a character split across two chunks", async () => {
    const e = Buffer.from("\u00e9");
    expect(await kept([e.subarray(0, 1), e.subarray(1)])).toBe("\u00e9");
  });

  it("reads and drops the rest, so a program writing far more than a pipe holds still ends", async () => {
    const size = MAX_TOOL_OUTPUT * 100;
    const child = spawn(process.execPath, ["-e", `process.stderr.write("x\\n".repeat(${size / 2}))`], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) killTree(child);
    });
    const keeper = tail(child.stderr);
    const code = await new Promise((resolve) => child.on("close", resolve));
    expect(code).toBe(0);
    expect(keeper()).toBe("x\n".repeat(MAX_TOOL_OUTPUT / 2));
  });
});
