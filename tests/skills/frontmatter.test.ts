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
    expect(f.fields).toEqual({ name: "x" });
    expect(f.notActedOn).toEqual(["allowed-tools", "hooks", "agent", "license", "compatibility", "metadata"]);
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
