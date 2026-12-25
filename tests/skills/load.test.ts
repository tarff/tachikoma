import { type FileHandle, link, mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_TOOL_OUTPUT } from "../../src/exec/executor.js";
import { readPlace, skillFrom } from "../../src/skills/load.js";
import { tempDir } from "../helpers.js";

// What was opened, and a change made on disk just before a file is opened or just before its text is read.
const fresh = vi.hoisted(() => () => ({
  opened: [] as FileHandle[], beforeOpen: async (_file: string) => {}, beforeRead: async () => {},
}));
const disk = vi.hoisted(() => fresh());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open = async (file: string, ...rest: unknown[]) => {
    await disk.beforeOpen(String(file));
    const handle = await (real.open as (...a: unknown[]) => Promise<FileHandle>)(file, ...rest);
    const read = handle.readFile.bind(handle) as (...a: unknown[]) => unknown;
    handle.readFile = (async (...a: unknown[]) => (await disk.beforeRead(), read(...a))) as typeof handle.readFile;
    disk.opened.push(handle);
    return handle;
  };
  return { ...real, open };
});

// Whatever a load ends in, every file opened for it is closed.
afterEach(() => {
  const left = disk.opened.filter((h) => h.fd !== -1).length;
  Object.assign(disk, fresh());
  expect(left).toBe(0);
});

// One skill file made into a skill, and one skills folder read (release 10 plan, step 5). The stand-ins for a missing
// name and description and the folder-name alias are Claude Code's (the before-build checks, section D, items 1 to 3);
// names are read leniently (plan Q20 (a)); links are never followed (Q22 (a)).
const folder = path.join("skills", "deploy-staging");
const text = (yaml: string, body = "Body.\n") => `---\n${yaml}\n---\n${body}`;

describe("skillFrom", () => {
  it("makes a skill of every field, with its source and folder", () => {
    const { skill, lines } = skillFrom(
      text(
        [
          "name: deploy-staging",
          "description: Deploys",
          "when_to_use: On ship it",
          "arguments: env tag",
          "argument-hint: \"[env] [tag]\"",
          "disable-model-invocation: true",
          "user-invocable: false",
          "disallowed-tools: Bash(rm *), Write",
          "shell: powershell",
          "context: fork",
          "model: opus",
          "effort: high",
          "paths: src/**",
          "background: false",
          "license: MIT",
        ].join("\n"),
        "Run it.\n",
      ),
      folder,
      "userSettings",
      "1:2",
    );
    expect(lines).toEqual([]);
    expect(skill).toEqual({
      name: "deploy-staging",
      description: "Deploys",
      whenToUse: "On ship it",
      arguments: ["env", "tag"],
      argumentHint: "[env] [tag]",
      disableModelInvocation: true,
      userInvocable: false,
      disallowedTools: ["Bash(rm *)", "Write"],
      shell: "powershell",
      context: "fork",
      model: "opus",
      effort: "high",
      paths: ["src/**"],
      background: false,
      notActedOn: ["license"],
      body: "Run it.\n",
      source: "userSettings",
      folder,
      folderId: "1:2",
    });
  });

  it("gives a skill with no settings Claude Code's defaults", () => {
    const { skill } = skillFrom("Run it.\n", folder, "builtin");
    expect(skill).toEqual({
      name: "deploy-staging",
      description: "Run it.",
      arguments: [],
      disableModelInvocation: false,
      userInvocable: true,
      disallowedTools: [],
      paths: [],
      background: true,
      notActedOn: [],
      body: "Run it.\n",
      source: "builtin",
      folder,
      folderId: "", // no folder's: its files are refused (skills/files.ts)
    });
  });

  it("takes the folder's name when there is no name", () => {
    expect(skillFrom(text("description: d"), folder, "builtin").skill?.name).toBe("deploy-staging");
  });

  it("takes the body's first non-empty line when there is no description", () => {
    expect(skillFrom(text("name: x", "\n  \n  # Deploy it  \nmore\n"), folder, "builtin").skill?.description)
      .toBe("# Deploy it");
    expect(skillFrom(text("name: x", "\n"), folder, "builtin").skill?.description).toBe("");
  });

  it("keeps the folder's name as another name when the frontmatter sets a different one", () => {
    const { skill } = skillFrom(text("name: deploy"), folder, "builtin");
    expect(skill).toMatchObject({ name: "deploy", alias: "deploy-staging" });
    expect(skillFrom(text("name: deploy-staging"), folder, "builtin").skill?.alias).toBeUndefined();
  });

  it("loads a skill with broken YAML with no settings, and one line says so", () => {
    const { skill, lines } = skillFrom(text("name: deploy\ndescription: [a] [b]", "Run it.\n"), folder, "builtin");
    expect(skill).toMatchObject({
      name: "deploy-staging", description: "Run it.", userInvocable: true, body: "Run it.\n",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `The skill in ${folder} has frontmatter that is not valid YAML, so it loads with no settings. ` +
        `The YAML reader said: Unexpected flow-seq-start at node end at line 2, column 18.`,
    );
  });

  it("skips the whole skill, with one line, when frontmatter that cannot be read names a restriction as a key", () => {
    const cases: [string, string][] = [
      ["disable-model-invocation: true\ndescription: [a] [b]", "disable-model-invocation"],
      ["description: [a] [b]\n  disallowed-tools: Bash", "disallowed-tools"],
      ['"disallowed-tools" : Bash\nx: [a] [b]', "disallowed-tools"],
      ["|\n  disallowed-tools: Bash", "disallowed-tools"], // valid YAML, but text, not a set of fields
    ];
    for (const [yaml, field] of cases)
      expect(skillFrom(text(yaml), folder, "builtin"), yaml).toEqual({
        lines: [
          `Skipped the skill in ${folder}: its frontmatter cannot be read and names the restriction "${field}", ` +
            `and a skill is not loaded without its restrictions.`,
        ],
      });
  });

  // Codex's final review: frontmatter whose closing --- is missing cannot be read either. A file naming a restriction
  // after its opening line is skipped with the same line; one that names none still loads as all body, saying so in
  // its own line (the user's wording, 2026-12-04).
  it("skips the whole skill when frontmatter that is never closed names a restriction, and loads it otherwise", () => {
    for (const field of ["disable-model-invocation", "disallowed-tools"])
      expect(skillFrom(`---\nname: x\n${field}: true\nSteps.\n`, folder, "builtin"), field).toEqual({
        lines: [
          `Skipped the skill in ${folder}: its frontmatter cannot be read and names the restriction "${field}", ` +
            `and a skill is not loaded without its restrictions.`,
        ],
      });
    const { skill, lines } = skillFrom("---\nname: x\nSteps.\n", folder, "builtin");
    expect([skill?.name, skill?.body, lines]).toEqual(["deploy-staging", "---\nname: x\nSteps.\n", [
      `The skill in ${folder} starts with a --- line but has no closing ---, so it loads with no settings, ` +
        "the whole file as its steps.",
    ]]);
  });

  it("still loads bare a skill whose unreadable frontmatter names a restriction only inside a line", () => {
    const { skill, lines } = skillFrom(text("description: no disallowed-tools: here [a] [b]"), folder, "builtin");
    expect(skill?.name).toBe("deploy-staging");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /has frontmatter that is not valid YAML, so it loads with no settings\. The YAML reader said: /);
  });

  it("loads a skill whose frontmatter is not a set of fields with no settings, and one line says so", () => {
    const { skill, lines } = skillFrom(text("- one\n- two", "Run it.\n"), folder, "builtin");
    expect(skill).toMatchObject({ name: "deploy-staging", description: "Run it." });
    expect(lines).toEqual([
      `The skill in ${folder} has frontmatter that is not a set of fields, so it loads with no settings.`,
    ]);
  });

  it("says which field of the wrong kind it leaves out", () => {
    const { skill, lines } = skillFrom(text("user-invocable: \"no\""), folder, "builtin");
    expect(skill?.userInvocable).toBe(true);
    expect(lines).toEqual([
      `The skill in ${folder}: its "user-invocable" field is not true or false, so it is not used.`,
    ]);
  });

  it("skips the whole skill, with one line, when a restriction field is of the wrong kind", () => {
    const cases: [string, string, string][] = [
      ['disable-model-invocation: "yes"', "disable-model-invocation", "true or false"],
      ["disable-model-invocation: 1", "disable-model-invocation", "true or false"],
      ["disallowed-tools: 3", "disallowed-tools", "text or a list of text"],
      ["disallowed-tools: [Bash, 2]", "disallowed-tools", "text or a list of text"],
      // Empty or null is of the wrong kind too (Codex's final review; the user's choice after step 5's review).
      ["disable-model-invocation:", "disable-model-invocation", "true or false"],
      ["disable-model-invocation: null", "disable-model-invocation", "true or false"],
      ["disallowed-tools:", "disallowed-tools", "text or a list of text"],
      ["disallowed-tools: null", "disallowed-tools", "text or a list of text"],
    ];
    for (const [yaml, field, want] of cases)
      expect(skillFrom(text(`description: d\n${yaml}`), folder, "builtin"), yaml).toEqual({
        lines: [`Skipped the skill in ${folder}: its "${field}" field is not ${want}, ` +
          `and a skill is not loaded without its restrictions.`],
      });
    expect(skillFrom(text('disable-model-invocation: "true"'), folder, "builtin").skill?.disableModelInvocation)
      .toBe(true);
  });

  // Release 12b plan, step 30 (choice 8; answers.md, answer 107): `agent` is a restriction, so one of the wrong kind or
  // empty skips the skill, as a fork it would otherwise run as a writer.
  it("skips the whole skill, with one line, when agent is of the wrong kind or empty", () => {
    for (const yaml of ["agent: [Explore]", "agent: 3", "agent:", "agent: null", 'agent: ""', 'agent: " "'])
      expect(skillFrom(text(`description: d\ncontext: fork\n${yaml}`), folder, "builtin"), yaml).toEqual({
        lines: [`Skipped the skill in ${folder}: its "agent" field is not text, ` +
          `and a skill is not loaded without its restrictions.`],
      });
  });

  // W89: a fork skill with an `agent` name Tachikoma does not know runs as a reader, and its load line says so; the
  // names are matched exactly as Claude Code writes them, so any other spelling is unknown. Only a fork is noted.
  it("notes a fork skill's unknown agent name in one line, and no other agent or a skill that does not fork", () => {
    const fork = (agent: string) => skillFrom(text(`description: d\ncontext: fork${agent}`), folder, "builtin");
    for (const agent of ["", "\nagent: general-purpose", "\nagent: Explore", "\nagent: Plan"]) {
      const { skill, lines } = fork(agent);
      expect([skill?.name, lines], agent).toEqual(["deploy-staging", []]);
    }
    for (const name of ["reviewer", "explore", "General-Purpose"]) {
      const { skill, lines } = fork(`\nagent: ${name}`);
      expect([skill?.agent, lines], name).toEqual([name, [
        `The skill in ${folder}: agent ${name} is not read; runs as a reader.`,
      ]]);
    }
    expect(skillFrom(text("description: d\nagent: reviewer"), folder, "builtin").lines).toEqual([]);
    expect(skillFrom(text("description: d\ncontext: inline\nagent: reviewer"), folder, "builtin").lines).toEqual([]);
  });

  it("loads any name that can be typed, and skips one that cannot, with one line", () => {
    expect(skillFrom(text("name: Deploy_Now.v2"), folder, "builtin").skill?.name).toBe("Deploy_Now.v2");
    for (const name of ["deploy now", "deploy/now", "deploy:now"]) {
      expect(skillFrom(text(`name: ${name}`), folder, "builtin")).toEqual({
        lines: [`Skipped the skill in ${folder}: its name "${name}" cannot be typed as a command ` +
          `(it has a space, "/" or ":").`],
      });
    }
  });

  it("skips a skill whose name is empty, with its own reason", () => {
    expect(skillFrom(text('name: ""'), folder, "builtin")).toEqual({
      lines: [`Skipped the skill in ${folder}: its name is empty, so it cannot be typed as a command.`],
    });
  });

  it("skips a folder whose name cannot be typed when there is no name, and drops such a folder name as another " +
    "name", () => {
    const spaced = path.join("skills", "my skill");
    expect(skillFrom("Body.\n", spaced, "builtin")).toEqual({
      lines: [`Skipped the skill in ${spaced}: its name "my skill" cannot be typed as a command ` +
        `(it has a space, "/" or ":").`],
    });
    const { skill, lines } = skillFrom(text("name: my-skill"), spaced, "builtin");
    expect(lines).toEqual([]);
    expect(skill?.name).toBe("my-skill");
    expect(skill?.alias).toBeUndefined();
  });

  it("skips a skill whose name has a control character, < or >, with one line", () => {
    const cases: [string, string][] = [
      ['name: "a\\eb"', "a\\u001bb"],
      ['name: "a\\ab"', "a\\u0007b"],
      ['name: "a\\Nb"', "a\\u0085b"],
      ["name: a<b", "a<b"],
      ["name: a>b", "a>b"],
    ];
    for (const [yaml, shown] of cases)
      expect(skillFrom(text(yaml), folder, "builtin"), yaml).toEqual({
        lines: [`Skipped the skill in ${folder}: its name "${shown}" has a control character, "<" or ">", ` +
          `which a skill name may not have.`],
      });
  });

  it("skips a folder whose name has a control character, < or > when there is no name, and drops it as another " +
    "name", () => {
    const angled = path.join("skills", "a<b");
    expect(skillFrom("Body.\n", angled, "builtin")).toEqual({
      lines: [`Skipped the skill in ${angled}: its name "a<b" has a control character, "<" or ">", ` +
        `which a skill name may not have.`],
    });
    for (const dir of ["a<b", "a>b", "a\u001bb"]) {
      const { skill, lines } = skillFrom(text("name: ok"), path.join("skills", dir), "builtin");
      expect(lines).toEqual([]);
      expect(skill?.name).toBe("ok");
      expect(skill?.alias, dir).toBeUndefined();
    }
  });

  it("shows a name's control characters as escapes in its line", () => {
    expect(skillFrom(text('name: "a\\e[31m b"'), folder, "builtin").lines[0]).toContain('its name "a\\u001b[31m b"');
  });
});

describe("readPlace", () => {
  async function place() {
    const dir = tempDir("tachi-skills-");
    const at = (p: string) => path.join(dir, p);
    const put = async (p: string, body: string) => {
      await mkdir(path.dirname(at(p)), { recursive: true });
      await writeFile(at(p), body);
    };
    return { dir, at, put };
  }

  it("reads each skill folder, in name order, with the source given, and passes over plain files", async () => {
    const p = await place();
    await p.put("b-skill/SKILL.md", text("description: B"));
    await p.put("a-skill/SKILL.md", text("description: A"));
    await p.put("README.md", "not a skill");
    const r = await readPlace(p.dir, "projectSettings");
    expect(r.lines).toEqual([]);
    expect(r.skills.map((s) => [s.name, s.description, s.source, s.folder])).toEqual([
      ["a-skill", "A", "projectSettings", p.at("a-skill")],
      ["b-skill", "B", "projectSettings", p.at("b-skill")],
    ]);
  });

  // Release 13a, piece 15a-0a: what skills/files.ts knows the skill's own folder by.
  it("gives each skill its folder's identity on disk, a built-in one's too", async () => {
    const p = await place();
    await p.put("a-skill/SKILL.md", text("description: A"));
    await p.put("b-skill/SKILL.md", text("description: B"));
    const own = fileURLToPath(new URL("../../skills/tachikoma", import.meta.url));
    const skills = [
      ...(await readPlace(p.dir, "userSettings")).skills, ...(await readPlace(own, "builtin")).skills,
    ];
    expect(skills).toHaveLength(6);
    for (const s of skills) {
      const st = await stat(s.folder, { bigint: true });
      expect(s.folderId, s.name).toBe(`${st.dev}:${st.ino}`);
    }
  });

  it("skips a folder with no SKILL.md, or whose SKILL.md is not a file, with one line each", async () => {
    const p = await place();
    await mkdir(p.at("empty"));
    await mkdir(p.at("odd/SKILL.md"), { recursive: true });
    const r = await readPlace(p.dir, "userSettings");
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([
      `Skipped the skill in ${p.at("empty")}: it has no SKILL.md.`,
      `Skipped the skill in ${p.at("odd")}: its SKILL.md is not a file.`,
    ]);
  });

  it("skips a skill folder that is a junction, with one line", async () => {
    const p = await place();
    const away = tempDir("tachi-away-");
    await mkdir(path.join(away, "far"));
    await writeFile(path.join(away, "far", "SKILL.md"), "far");
    await symlink(path.join(away, "far"), p.at("linked"), "junction");
    const r = await readPlace(p.dir, "projectSettings");
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([
      `Skipped the skill in ${p.at("linked")}: it is a link, and Tachikoma does not follow links in skills folders.`,
    ]);
  });

  it("skips a skill whose SKILL.md is a link, with one line", async (ctx) => {
    const p = await place();
    const away = tempDir("tachi-away-");
    await writeFile(path.join(away, "SKILL.md"), "far");
    await mkdir(p.at("linked"));
    try {
      await symlink(path.join(away, "SKILL.md"), p.at("linked/SKILL.md"), "file");
    } catch (e) {
      // Windows refuses a file symlink (EPERM) without Developer Mode or an administrator's rights
      if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
      return ctx.skip();
    }
    const r = await readPlace(p.dir, "projectSettings");
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([
      `Skipped the skill in ${p.at("linked")}: its SKILL.md is a link, ` +
        `and Tachikoma does not follow links in skills folders.`,
    ]);
  });

  // Release 13a, piece 15a-0b: a SKILL.md known to have a second name is not loaded, and a skill's text is from the
  // very folder whose identity it keeps.
  describe("a SKILL.md with a second name, or changed as it is read", () => {
    const hard = (at: string) => `Skipped the skill in ${at}: its SKILL.md has other names (hard links).`;
    const changed = (at: string) => `Skipped the skill in ${at}: its SKILL.md changed as it was read.`;
    // Two skills, `alpha` and then `beta`, of which `alpha` is the one changed.
    async function two() {
      const p = await place();
      await p.put("alpha/SKILL.md", text("description: A"));
      await p.put("beta/SKILL.md", text("description: B"));
      const away = tempDir("tachi-away-");
      const load = async () => {
        const r = await readPlace(p.dir, "userSettings");
        return { skills: r.skills.map((s) => [s.name, s.description]), lines: r.lines };
      };
      // `change` made once, when alpha's SKILL.md is about to be opened.
      const atOpen = (change: () => Promise<void>) => {
        disk.beforeOpen = async (file) => {
          if (file !== p.at("alpha/SKILL.md")) return;
          disk.beforeOpen = async () => {};
          await change();
        };
      };
      return { ...p, file: p.at("alpha/SKILL.md"), was: path.join(away, "was"), away, load, atOpen };
    }

    it("skips a skill whose SKILL.md is a second name of another file, and loads the others", async () => {
      const p = await two();
      await writeFile(path.join(p.away, "private.txt"), "private");
      await rename(p.file, p.was);
      await link(path.join(p.away, "private.txt"), p.file);
      expect(await p.load()).toEqual({ skills: [["beta", "B"]], lines: [hard(p.at("alpha"))] });
    });

    it("skips a skill whose SKILL.md is given a second name as it is opened", async () => {
      const p = await two();
      p.atOpen(() => link(p.file, p.was));
      expect(await p.load()).toEqual({ skills: [["beta", "B"]], lines: [hard(p.at("alpha"))] });
    });

    it("skips a skill whose folder is replaced once SKILL.md is open, the very same file moved into it", async () => {
      const p = await two();
      p.atOpen(async () => {
        disk.beforeRead = async () => {
          disk.beforeRead = async () => {};
          const file = path.join(p.away, "SKILL.md");
          await rename(p.file, file); // Windows moves no folder that holds an open file
          await rename(p.at("alpha"), p.was);
          await mkdir(p.at("alpha"));
          await rename(file, p.file);
        };
      });
      expect(await p.load()).toEqual({ skills: [["beta", "B"]], lines: [changed(p.at("alpha"))] });
    });

    it("skips a skill whose SKILL.md is saved anew as it is read, and loads the new one the next time", async () => {
      const p = await two();
      p.atOpen(async () => {
        disk.beforeRead = async () => {
          disk.beforeRead = async () => {};
          await p.put("alpha/new.tmp", text("description: saved again"));
          await rename(p.file, p.was);
          await rename(p.at("alpha/new.tmp"), p.file);
        };
      });
      expect(await p.load()).toEqual({ skills: [["beta", "B"]], lines: [changed(p.at("alpha"))] });
      expect(await p.load()).toEqual({ skills: [["alpha", "saved again"], ["beta", "B"]], lines: [] });
    });

    it("skips a skill whose SKILL.md is gone once it is read", async () => {
      const p = await two();
      p.atOpen(async () => {
        disk.beforeRead = async () => {
          disk.beforeRead = async () => {};
          await rename(p.file, p.was);
        };
      });
      expect(await p.load()).toEqual({ skills: [["beta", "B"]], lines: [changed(p.at("alpha"))] });
    });

    // On Linux and macOS a folder has more than one name by its count, and is no hard link.
    it("says a SKILL.md could not be read when a folder stands in its place as it is opened", async () => {
      const p = await two();
      p.atOpen(async () => {
        await rename(p.file, p.was);
        await mkdir(p.file);
      });
      const r = await p.load();
      expect(r.skills).toEqual([["beta", "B"]]);
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toContain(`Skipped the skill in ${p.at("alpha")}: its SKILL.md could not be read (EISDIR`);
    });

    it("loads an ordinary skill and one longer than a tool's output with their whole text", async () => {
      const p = await two();
      const long = `${"\u00e9 steps\n".repeat(MAX_TOOL_OUTPUT)}the end`;
      await p.put("gamma/SKILL.md", text("description: G", long));
      const r = await readPlace(p.dir, "userSettings");
      expect(r.lines).toEqual([]);
      expect(r.skills.map((s) => s.name)).toEqual(["alpha", "beta", "gamma"]);
      expect(r.skills[0]!.body).toBe("Body.\n");
      expect(r.skills[2]!.body === long).toBe(true); // a failure would print it all
    });
  });

  it("says when the skills folder itself cannot be read", async () => {
    const p = await place();
    const r = await readPlace(p.at("nowhere"), "userSettings");
    expect(r.skills).toEqual([]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(
      new RegExp(`^Could not read the skills folder ${p.at("nowhere").replaceAll("\\", "\\\\")} \\(ENOENT.*\\)\\.$`));
  });

  // Tachikoma's own four skills (release 10 plan, step 21b). Git may check them out with Windows line endings, so the
  // same text with CRLF must load the same.
  it("loads Tachikoma's four own skills as built-in skills with no line, with LF or CRLF line endings", async () => {
    const r = await readPlace(fileURLToPath(new URL("../../skills/tachikoma", import.meta.url)), "builtin");
    expect(r.lines).toEqual([]);
    const names = ["delegating", "engineering-rules", "memory-and-lessons", "reviewing-sandbox-work"];
    expect(r.skills.map((s) => s.name)).toEqual(names);
    expect(r.skills.every((s) => s.source === "builtin" && s.description !== "")).toBe(true);
    for (const s of r.skills) {
      const lf = (await readFile(path.join(s.folder, "SKILL.md"), "utf8")).replaceAll("\r\n", "\n");
      const crlf = skillFrom(lf.replaceAll("\n", "\r\n"), s.folder, "builtin");
      expect(crlf.lines).toEqual([]);
      expect([crlf.skill?.name, crlf.skill?.description]).toEqual([s.name, s.description]);
    }
  });

  // Release 12b plan, step 30: a fork skill that leaves out `agent` now writes, so none of the skills Tachikoma ships
  // under skills/ may fork, superpowers' included, nor name an agent.
  it("finds no skill under skills/ that forks or names an agent", async () => {
    const forks: string[] = [];
    let read = 0;
    for (const dir of ["superpowers", "tachikoma"]) {
      const r = await readPlace(fileURLToPath(new URL(`../../skills/${dir}`, import.meta.url)), "builtin");
      read += r.skills.length;
      for (const s of r.skills) if (s.context === "fork" || s.agent !== undefined) forks.push(s.name);
    }
    expect(read).toBeGreaterThan(4);
    expect(forks).toEqual([]);
  });
});
