import { describe, expect, it } from "vitest";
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
