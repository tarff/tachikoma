import { describe, expect, it } from "vitest";
import { readFrontmatter } from "../../src/skills/frontmatter.js";

// The YAML at the top of a SKILL.md (release 10 plan, step 5): the fields the design acts on, each in the forms Claude
// Code's skills page gives (the before-build checks, section D, items 4 to 7), and the ones read but not acted on.
const skill = (yaml: string, body = "Body text.\n") => `---\n${yaml}\n---\n${body}`;

describe("readFrontmatter", () => {
  it("splits the frontmatter from the body", () => {
    const f = readFrontmatter(skill("name: deploy", "\n# Deploy\n\nSteps.\n"));
    expect(f.fields).toEqual({ name: "deploy" });
    expect(f.body).toBe("\n# Deploy\n\nSteps.\n");
    expect(f.broken).toBeUndefined();
  });

  it("reads a file with Windows line endings and a byte order mark", () => {
    const f = readFrontmatter("\uFEFF---\r\nname: deploy\r\n---\r\nSteps.\r\n");
    expect(f.fields).toEqual({ name: "deploy" });
    expect(f.body).toBe("Steps.\r\n");
  });

  it("takes a file with no frontmatter as all body, with no settings", () => {
    const f = readFrontmatter("Just steps.\n");
    expect(f.fields).toEqual({});
    expect(f.body).toBe("Just steps.\n");
    expect(f.broken).toBeUndefined();
  });

  it("takes empty frontmatter as no settings, not as broken", () => {
    const f = readFrontmatter("---\n---\nSteps.\n");
    expect(f.fields).toEqual({});
    expect(f.broken).toBeUndefined();
  });

  it("reads every text field and every true-or-false field", () => {
    const f = readFrontmatter(
      skill(
        [
          "name: deploy",
          "description: Deploys the app",
          "when_to_use: When the user says ship it",
          "argument-hint: \"[env] [tag]\"",
          "disable-model-invocation: true",
          "user-invocable: false",
          "shell: powershell",
          "context: fork",
          "model: opus",
          "effort: high",
          "background: false",
        ].join("\n"),
      ),
    );
    expect(f.fields).toEqual({
      name: "deploy",
      description: "Deploys the app",
      whenToUse: "When the user says ship it",
      argumentHint: "[env] [tag]",
      disableModelInvocation: true,
      userInvocable: false,
      shell: "powershell",
      context: "fork",
      model: "opus",
      effort: "high",
      background: false,
    });
    expect(f.ignored).toEqual([]);
  });

  it("reads Claude Code's own argument-hint example, which YAML reads as a list", () => {
    expect(readFrontmatter(skill("argument-hint: [issue-number]")).fields.argumentHint).toBe("[issue-number]");
  });

  it("takes arguments as a space-separated string or a list", () => {
    expect(readFrontmatter(skill("arguments: issue  branch")).fields.arguments).toEqual(["issue", "branch"]);
    expect(readFrontmatter(skill("arguments:\n  - issue\n  - branch")).fields.arguments).toEqual(["issue", "branch"]);
  });

  it("takes paths as a comma-separated string or a list", () => {
    expect(readFrontmatter(skill('paths: "src/**/*.ts, tests/**"')).fields.paths).toEqual(["src/**/*.ts", "tests/**"]);
    expect(readFrontmatter(skill("paths: [src/**/*.ts, docs/*.md]")).fields.paths)
      .toEqual(["src/**/*.ts", "docs/*.md"]);
  });

  it("takes disallowed-tools as a space- or comma-separated string or a list, keeping a pattern whole", () => {
    expect(readFrontmatter(skill("disallowed-tools: Bash Write")).fields.disallowedTools).toEqual(["Bash", "Write"]);
    expect(
      readFrontmatter(skill("disallowed-tools: Bash(rm *), Write,AskUserQuestion")).fields.disallowedTools,
    ).toEqual([
      "Bash(rm *)",
      "Write",
      "AskUserQuestion",
    ]);
    expect(readFrontmatter(
      skill("disallowed-tools:\n  - Bash(git push *)\n  - mcp__github__create_issue"),
    ).fields.disallowedTools).toEqual([
      "Bash(git push *)",
      "mcp__github__create_issue",
    ]);
  });

  it("notes the fields read but not acted on", () => {
    const f = readFrontmatter(
      skill(["name: x", "allowed-tools: Bash(git add *)", "hooks: {}", "agent: Explore", "license: MIT",
        "compatibility: any", "metadata:", "  a: b"].join("\n")),
    );
    expect(f.fields).toEqual({ name: "x", agent: "Explore" });
    expect(f.notActedOn).toEqual(["allowed-tools", "hooks", "license", "compatibility", "metadata"]);
  });

  // Release 12b plan, step 30 (choice 8; answers.md, answer 107): `agent` is acted on, read as text as Claude Code
  // writes it, and is a restriction: one of the wrong kind, or empty, is never taken as left out.
  it("reads agent as text, any name as written, and one of the wrong kind or empty as a restriction of the wrong kind", () => {
    for (const name of ["general-purpose", "Explore", "Plan", "explore", "reviewer"])
      expect(readFrontmatter(skill(`agent: ${name}`)).fields).toEqual({ agent: name });
    for (const yaml of ["agent: [Explore]", "agent: 3", "agent:", "agent: ~", 'agent: ""', 'agent: " "']) {
      const f = readFrontmatter(skill(`description: d\n${yaml}`));
      expect([f.fields, f.ignored, f.notActedOn], yaml).toEqual([{ description: "d" }, [{ field: "agent", want: "text" }], []]);
    }
  });

  it("leaves out a field of the wrong kind and says which, in the fields' own order", () => {
    const f = readFrontmatter(skill(["name: 404", "background: \"no\"", "paths: 3", "description: fine"].join("\n")));
    expect(f.fields).toEqual({ description: "fine" });
    expect(f.ignored).toEqual([
      { field: "name", want: "text" },
      { field: "paths", want: "text or a list of text" },
      { field: "background", want: "true or false" },
    ]);
  });

  it("takes an empty field as not given", () => {
    expect(readFrontmatter(skill("name:\ndescription: d")).fields).toEqual({ description: "d" });
  });

  // Codex's final review: an empty or null restriction is a restriction of the wrong kind (the user's choice after
  // step 5's review), not one left out, so the loader skips the skill rather than lose it.
  it("takes an empty or null restriction field as of the wrong kind, not as not given", () => {
    for (const [yaml, field, want] of [
      ["disable-model-invocation:", "disable-model-invocation", "true or false"],
      ["disable-model-invocation: null", "disable-model-invocation", "true or false"],
      ["disallowed-tools:", "disallowed-tools", "text or a list of text"],
      ["disallowed-tools: ~", "disallowed-tools", "text or a list of text"],
    ]) {
      const f = readFrontmatter(skill(`description: d\n${yaml}`));
      expect([f.fields, f.ignored], yaml).toEqual([{ description: "d" }, [{ field, want }]]);
    }
  });

  // Codex's final review: a first line `---` with no closing one is frontmatter that cannot be read; the text after
  // that line is kept for the loader's look for a restriction, and the file is still all body.
  it("keeps the text after an opening --- that is never closed, and takes the file as all body", () => {
    const f = readFrontmatter("---\ndisallowed-tools: Bash\nSteps.\n");
    expect([f.fields, f.body, f.yaml, f.unclosed])
      .toEqual([{}, "---\ndisallowed-tools: Bash\nSteps.\n", undefined, "disallowed-tools: Bash\nSteps.\n"]);
    expect(readFrontmatter("Just steps.\n").unclosed).toBeUndefined();
  });

  it("gives broken YAML as no settings, with the reader's first line", () => {
    const f = readFrontmatter(skill("name: deploy\nargument-hint: [a] [b]", "Steps.\n"));
    expect(f.fields).toEqual({});
    expect(f.body).toBe("Steps.\n");
    expect(f.broken).toMatch(/^Unexpected flow-seq-start/);
    expect(f.broken).not.toContain("\n");
  });

  it("gives frontmatter that is not a set of fields as no settings, apart from broken YAML", () => {
    const f = readFrontmatter(skill("- one\n- two"));
    expect(f.fields).toEqual({});
    expect(f.broken).toBeUndefined();
    expect(f.notFields).toBe(true);
  });

  it("takes the text true or false as true or false", () => {
    const f = readFrontmatter(skill('disable-model-invocation: "true"\nuser-invocable: "false"\nbackground: "false"'));
    expect(f.fields).toEqual({ disableModelInvocation: true, userInvocable: false, background: false });
    expect(f.ignored).toEqual([]);
    expect(readFrontmatter(skill('disable-model-invocation: "yes"')).ignored).toEqual([
      { field: "disable-model-invocation", want: "true or false" },
    ]);
  });
});
