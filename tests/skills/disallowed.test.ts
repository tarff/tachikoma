import { describe, expect, it } from "vitest";
import { takes } from "../../src/core/session.js";
import { toolsTaken } from "../../src/skills/disallowed.js";

// A skill's `disallowed-tools` turned into the Tachikoma tools it takes away (release 10 plan, step 11; the design,
// "disallowed-tools"): Tachikoma's names as they are, Claude Code's through the hooks' table,
// an MCP tool's full name as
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
        '/deploy takes the whole write_file tool away for "write_file(src/**)": ' +
          'Tachikoma cannot take away part of a tool.',
      ],
    });
  });

  it("warns of a name Tachikoma does not know, a pattern's included, and takes nothing for it", () => {
    expect(toolsTaken("deploy", ["WebFetch", "bash", "WebFetch(domain:x)", "Bash("])).toEqual({
      names: [],
      lines: ["WebFetch", "bash", "WebFetch(domain:x)", "Bash("].map(
        (name) => `/deploy names "${name}" in disallowed-tools, ` +
          `which is not a tool Tachikoma knows; nothing is taken away for it.`,
      ),
    });
  });

  // The user's choice at step 11's review: a name ending in `*` takes every tool whose name starts with the part before
  // it; a `*` anywhere else is not read. A bare `*` takes every tool, being stricter, never looser.
  it("keeps a name ending in * that starts an MCP name or a Tachikoma tool's, a bare * included", () => {
    expect(toolsTaken("deploy", ["mcp__docs__*", "memory_*", "*"])).toEqual({
      names: ["mcp__docs__*", "memory_*", "*"], lines: [],
    });
  });

  // Step 11's second review: a pattern on a name ending in `*` names every tool it takes, not one.
  it("takes every tool a name ending in * starts for a pattern on it, with a line saying so", () => {
    expect(toolsTaken("deploy", ["mcp__docs__*(x)"])).toEqual({
      names: ["mcp__docs__*"],
      lines: ['/deploy takes every mcp__docs__* tool away for "mcp__docs__*(x)": ' +
        'Tachikoma cannot take away part of a tool.'],
    });
  });

  it("warns of a * that starts no tool Tachikoma knows, or stands anywhere but at the end, and takes nothing " +
    "for it", () => {
    expect(toolsTaken("deploy", ["Web*", "Bash*", "mcp__*__lookup", "mem*ory_save"])).toEqual({
      names: [],
      lines: ["Web*", "Bash*", "mcp__*__lookup", "mem*ory_save"].map(
        (name) => `/deploy names "${name}" in disallowed-tools, ` +
          `which is not a tool Tachikoma knows; nothing is taken away for it.`,
      ),
    });
  });

  // Release 13a plan-stage2c, piece 15a-1: the tool a round reads its skill's files with is a tool of its own.
  it("takes skill_file by its own name, whole for a pattern on it, and with skill for skill*", () => {
    expect(toolsTaken("deploy", ["skill_file"])).toEqual({ names: ["skill_file"], lines: [] });
    expect(toolsTaken("deploy", ["skill_file(x)"])).toEqual({
      names: ["skill_file"],
      lines: ['/deploy takes the whole skill_file tool away for "skill_file(x)": Tachikoma cannot take away part of a tool.'],
    });
    const star = toolsTaken("deploy", ["skill*"]);
    expect(star).toEqual({ names: ["skill*"], lines: [] });
    expect(["skill", "skill_file"].map((name) => takes(star.names, name))).toEqual([true, true]);
  });

  it("leaves skill_file for Read, read_file, Skill and skill", () => {
    for (const name of ["Read", "read_file", "Skill", "skill"]) {
      const { names, lines } = toolsTaken("deploy", [name]);
      expect([names.length, lines, takes(names, "skill_file")]).toEqual([1, [], false]);
    }
  });

  it("shows a control character in the skill's name and in a tool's name as an escape", () => {
    expect(toolsTaken("de\u001bploy", ["Web\nFetch"]).lines).toEqual([
      '/de\\u001bploy names "Web\u23ceFetch" in disallowed-tools, ' +
        'which is not a tool Tachikoma knows; nothing is taken away for it.',
    ]);
  });
});
