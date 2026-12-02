import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Skill, skillFrom } from "../../src/skills/load.js";
import { fromRoot, switchOn } from "../../src/skills/paths.js";

// The `paths` skills a file switches on (release 10 plan, step 14; A7): the path the lead's file tool acted on, from
// the project's root with forward slashes, compared with each waiting skill's patterns by path.posix.matchesGlob, as
// src/tools/search.ts compares find_files' patterns.

const skillOf = (name: string, front = ""): Skill => {
  const text = `---\nname: ${name}\ndescription: does ${name}\n${front}---\nBody.\n`;
  return skillFrom(text, `/skills/${name}`, "userSettings").skill!;
};

describe("a file's path from the project's root", () => {
  it("has forward slashes on the host, and takes the box's /work as a root whatever the host", () => {
    const root = path.resolve("/proj");
    expect(fromRoot(root, path.join(root, "src", "a.ts"))).toBe("src/a.ts");
    expect(fromRoot("/work", "/work/src/a.ts")).toBe("src/a.ts");
  });
});

describe("switching paths skills on", () => {
  const list = [skillOf("plain"), skillOf("ts", "paths: src/**/*.ts\n"), skillOf("docs", 'paths: "*.md, docs/**"\n')];
  const registry = { model: () => list };

  it("switches on each skill a file matches, by any one of its patterns", () => {
    const active = new Set<string>();
    switchOn(registry, active, "src/a/b.ts");
    expect([...active]).toEqual(["ts"]);
    switchOn(registry, active, "docs/x/y.txt");
    switchOn(registry, active, "README.md");
    expect([...active]).toEqual(["ts", "docs"]);
  });

  it("switches nothing on for a file no pattern matches", () => {
    const active = new Set<string>();
    for (const rel of ["notes.txt", "lib/a.ts", "src/a.js", "sub/README.md"]) switchOn(registry, active, rel);
    expect([...active]).toEqual([]);
  });
});
