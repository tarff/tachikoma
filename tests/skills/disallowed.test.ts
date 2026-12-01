import { describe, expect, it } from "vitest";
import { toolsTaken } from "../../src/skills/disallowed.js";

// A skill's `disallowed-tools` turned into the Tachikoma tools it takes away (release 10 plan, step 11; the design,
// "disallowed-tools"): Tachikoma's names as they are, Claude Code's through the hooks' table, an MCP tool's full name as
// it is, a pattern taking the whole tool with a line, and an unknown name warned of.
describe("toolsTaken", () => {
  it("takes Claude Code's Bash and Write as shell and write_file", () => {
    expect(toolsTaken("deploy", ["Bash", "Write"])).toEqual({ names: ["shell", "write_file"], lines: [] });
  });

  it("takes Tachikoma's own names and an MCP tool's full name as they are, each once", () => {
    expect(toolsTaken("deploy", ["edit_file", "Edit", "mcp__docs__lookup", "Skill", "ToolSearch"])).toEqual({
      names: ["edit_file", "mcp__docs__lookup", "skill", "tool_search"],
      lines: [],
    });
  });

  it("takes the whole tool for a pattern, with a line saying so", () => {
    expect(toolsTaken("deploy", ["Bash(rm *)", "write_file(src/**)"])).toEqual({
      names: ["shell", "write_file"],
      lines: [
        '/deploy takes the whole shell tool away for "Bash(rm *)": Tachikoma cannot take away part of a tool.',
        '/deploy takes the whole write_file tool away for "write_file(src/**)": Tachikoma cannot take away part of a tool.',
      ],
    });
  });

  it("warns of a name Tachikoma does not know, a pattern's included, and takes nothing for it", () => {
    expect(toolsTaken("deploy", ["WebFetch", "bash", "WebFetch(domain:x)", "Bash("])).toEqual({
      names: [],
      lines: ["WebFetch", "bash", "WebFetch(domain:x)", "Bash("].map(
        (name) => `/deploy names "${name}" in disallowed-tools, which is not a tool Tachikoma knows; nothing is taken away for it.`,
      ),
    });
  });

  it("shows a control character in the skill's name and in a tool's name as an escape", () => {
    expect(toolsTaken("de\u001bploy", ["Web\nFetch"]).lines).toEqual([
      '/de\\u001bploy names "Web\u23ceFetch" in disallowed-tools, which is not a tool Tachikoma knows; nothing is taken away for it.',
    ]);
  });
});
