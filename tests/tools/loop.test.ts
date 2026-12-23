import { describe, expect, it } from "vitest";
import { waitRefused, waitSet } from "../../src/core/loopText.js";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { toClaude } from "../../src/hooks/tools.js";
import * as loop from "../../src/tools/loop.js";
import { InvalidInput } from "../../src/tools/tool.js";
import { tempContext } from "../helpers.js";

describe("report_stuck", () => {
  it("is described to the model in the approved words, its reason required", () => {
    expect(loop.reportStuckTool.spec).toEqual({
      name: "report_stuck",
      description:
        "Report that you cannot make further progress on this task, with the reason. It ends your turn. Use it only when trying again would not help.",
      inputSchema: {
        type: "object",
        properties: { reason: { type: "string", minLength: 1, description: "Why you are stuck." } },
        required: ["reason"],
        additionalProperties: false,
      },
    });
  });

  it("answers Reported., and ends the turn with the reason, the spaces around it left off", async () => {
    const input = { reason: "  the tests need a database\n" };
    expect(await loop.reportStuckTool.run(input, await tempContext())).toBe("Reported.");
    expect(loop.reportStuckTool.endsTurn!(input)).toBe("the tests need a database");
  });

  it.each([{}, { reason: "" }, { reason: " \n" }, { reason: 3 }])("refuses %j as any input its schema does not take", async (input) => {
    await expect(loop.reportStuckTool.run(input, await tempContext())).rejects.toThrow(InvalidInput);
    await expect(loop.reportStuckTool.run(input, await tempContext())).rejects.toThrow("Invalid input for report_stuck: ");
  });

  it("goes to hooks under its own name", () => {
    const paths = { toHost: (p: string) => p, fromHost: (p: string) => p };
    expect(toClaude({ name: "report_stuck", input: { reason: "x" } }, paths)).toEqual({ tool_name: "report_stuck", tool_input: { reason: "x" } });
  });
});

describe("next_wait", () => {
  const MIN = 60_000;
  const [shortest, longest] = [10 * MIN, 120 * MIN];
  // The tool of a loop that waits 10m-2h, and what it stored, the last call's answer in the place of the one before.
  const made = () => {
    const kept: { choice?: { wait: number; note: string | null } } = {};
    return { kept, tool: loop.nextWaitTool(shortest, longest, (choice) => { kept.choice = choice; }) };
  };

  it("is described to the model in the approved words, its note optional", () => {
    expect(made().tool.spec).toEqual({
      name: "next_wait",
      description:
        "Choose how long Tachikoma waits before this loop's next round starts: between 10m and 2h, counted from this round's start. You may also leave a short note for the next round, which starts with no memory of this one. If you do not call this, the wait is 2h.",
      inputSchema: {
        type: "object",
        properties: {
          wait: { type: "string", description: "A time such as 45m or 1h30m." },
          note: { type: "string", description: "A short note for the next round (optional)." },
        },
        required: ["wait"],
        additionalProperties: false,
      },
    });
  });

  it("stores a wait inside the range with its note, and does not end the turn", async () => {
    const { kept, tool } = made();
    expect(await tool.run({ wait: "45m", note: "issue 12 is open" }, await tempContext())).toBe("The next round starts 45m after this one started.");
    expect(kept.choice).toEqual({ wait: 45 * MIN, note: "issue 12 is open" });
    expect(tool.endsTurn).toBeUndefined();
  });

  it.each([["10m", shortest], ["2h", longest]])("takes %s, an end of the range", async (wait, ms) => {
    const { kept, tool } = made();
    expect(await tool.run({ wait }, await tempContext())).toBe(waitSet(ms));
    expect(kept.choice).toEqual({ wait: ms, note: null });
  });

  it.each(["9m59s", "2h1s", "soon", "45", " 45m", "0m", "-30m", ""])("refuses %j with the range and the model's own text, storing nothing", async (wait) => {
    const { kept, tool } = made();
    expect(await tool.run({ wait, note: "x" }, await tempContext())).toBe(`The wait must be between 10m and 2h (got ${wait}).`);
    expect(kept).toEqual({});
  });

  it("keeps the later of two calls, whose missing note clears the one before", async () => {
    const { kept, tool } = made();
    await tool.run({ wait: "45m", note: "first" }, await tempContext());
    await tool.run({ wait: "1h", note: "second" }, await tempContext());
    expect(kept.choice).toEqual({ wait: 60 * MIN, note: "second" });
    await tool.run({ wait: "30m" }, await tempContext());
    expect(kept.choice).toEqual({ wait: 30 * MIN, note: null });
  });

  it("keeps a good call's wait and note when a later call is refused", async () => {
    const { kept, tool } = made();
    await tool.run({ wait: "45m", note: "first" }, await tempContext());
    expect(await tool.run({ wait: "3h", note: "second" }, await tempContext())).toBe(waitRefused(shortest, longest, "3h"));
    expect(kept.choice).toEqual({ wait: 45 * MIN, note: "first" });
  });

  it.each(["", "   ", "\n", " \r\n\t"])("stores a blank note, %j, as none", async (note) => {
    const { kept, tool } = made();
    await tool.run({ wait: "45m", note }, await tempContext());
    expect(kept.choice).toEqual({ wait: 45 * MIN, note: null });
  });

  it("keeps the spaces around a real note", async () => {
    const { kept, tool } = made();
    await tool.run({ wait: "45m", note: "  issue 12 is open\n" }, await tempContext());
    expect(kept.choice!.note).toBe("  issue 12 is open\n");
  });

  it("cuts a long note as any text given to the model is cut", async () => {
    const { kept, tool } = made();
    await tool.run({ wait: "45m", note: "n".repeat(MAX_TOOL_OUTPUT + 7) }, await tempContext());
    expect(kept.choice!.note).toBe(`${"n".repeat(MAX_TOOL_OUTPUT)}\n[cut: 7 more characters]`);
  });

  it("lets the error of a store that fails out as it is", async () => {
    const failed = new Error("disk full");
    const tool = loop.nextWaitTool(shortest, longest, () => { throw failed; });
    await expect(tool.run({ wait: "45m" }, await tempContext())).rejects.toBe(failed);
  });
});
