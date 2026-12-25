import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readPlace } from "../../src/skills/load.js";
import { Registry, SUPERPOWERS, TACHIKOMA } from "../../src/skills/registry.js";
import { tempDir } from "../helpers.js";

// Release 13a piece 15a-2's holds: the reading of one skills folder, run as it is unless a test holds or fails it.
vi.mock("../../src/skills/load.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/skills/load.js")>();
  return { ...real, readPlace: vi.fn(real.readPlace) };
});

// The one registry of skills (release 10 plan, step 5): the three places, which skill wins a name (the design, "Two
// skills with one name"), the other spellings (Q4: `project:name`, `superpowers:name`, the folder's name),
// a skill named
// like a built-in command (Q18 (a)) and the skills folders' own state (Q22 (a), made exact in revision 3).
const COMMANDS = ["/clear", "/exit"];
const idOf = async (p: string) => {
  const st = await stat(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};

async function machine() {
  // By its real name: the registry resolves with fs.promises.realpath, which gives a short (8.3) name's long form, as
  // on GitHub's Windows runner, whose Temp has one; realpathSync, which the expectations use, keeps a short name.
  const dir = realpathSync.native(tempDir("tachi-registry-"));
  const at = (p: string) => path.join(dir, p);
  for (const f of ["home", "proj", "builtin"]) await mkdir(at(f));
  const put = async (p: string, yaml: string, body = "Body.\n") => {
    await mkdir(path.dirname(at(p)), { recursive: true });
    await writeFile(at(p), `---\n${yaml}\n---\n${body}`);
  };
  const open = () =>
    Registry.open({ home: at("home"), root: at("proj"), commands: COMMANDS, builtIn: [at("builtin")] });
  return { dir, at, put, open };
}

describe("Registry", () => {
  it("reads the three places, each skill with its command_source", async () => {
    const m = await machine();
    await m.put("builtin/one/SKILL.md", "description: built in");
    await m.put("home/.tachikoma/skills/two/SKILL.md", "description: the user's");
    await m.put("proj/.tachikoma/skills/three/SKILL.md", "description: the project's");
    const r = await m.open();
    expect(r.lines).toEqual([]);
    expect(r.skills.map((s) => [s.name, s.source, s.folder])).toEqual([
      ["one", "builtin", m.at("builtin/one")],
      ["two", "userSettings", path.join(realpathSync(m.at("home/.tachikoma/skills")), "two")],
      ["three", "projectSettings", path.join(realpathSync(m.at("proj/.tachikoma/skills")), "three")],
    ]);
  });

  it("lets the user's skill replace a built-in one of the same name", async () => {
    const m = await machine();
    await m.put("builtin/deploy/SKILL.md", "description: built in");
    await m.put("home/.tachikoma/skills/deploy/SKILL.md", "description: the user's");
    const r = await m.open();
    expect(r.skills.map((s) => [s.name, s.description])).toEqual([["deploy", "the user's"]]);
    expect(r.lookup("deploy")?.description).toBe("the user's");
  });

  it("lists a project skill whose name is taken as project:name, replacing nothing", async () => {
    const m = await machine();
    await m.put("builtin/deploy/SKILL.md", "description: built in");
    await m.put("proj/.tachikoma/skills/deploy/SKILL.md", "description: the project's");
    const r = await m.open();
    expect(r.skills.map((s) => [s.name, s.description])).toEqual([
      ["deploy", "built in"],
      ["project:deploy", "the project's"],
    ]);
    expect(r.lookup("deploy")?.description).toBe("built in");
    expect(r.lookup("project:deploy")?.description).toBe("the project's");
  });

  // Codex's final review: a project skill takes no name a built-in or personal skill has, in any letter case, nor a
  // folder's name of theirs, so a checkout never changes what a typed /name ran before it.
  it("lists a project skill as project:name when its name is taken in any letter case or by a folder's " +
    "name", async () => {
    const m = await machine();
    await m.put("builtin/brainstorming/SKILL.md", "description: built in");
    await m.put("home/.tachikoma/skills/a/SKILL.md", "name: Deploy\ndescription: the user's");
    await m.put("home/.tachikoma/skills/ship/SKILL.md", "name: release\ndescription: aliased");
    await m.put("proj/.tachikoma/skills/deploy/SKILL.md", "description: project deploy");
    await m.put("proj/.tachikoma/skills/ship/SKILL.md", "description: project ship");
    await m.put("proj/.tachikoma/skills/b/SKILL.md", "name: Brainstorming\ndescription: project brainstorming");
    const r = await m.open();
    expect(r.skills.map((s) => s.name).sort()).toEqual(
      ["Deploy", "brainstorming", "project:Brainstorming", "project:deploy", "project:ship", "release"].sort());
    expect(["deploy", "ship", "brainstorming"].map((w) => r.find(w)?.description))
      .toEqual(["the user's", "aliased", "built in"]);
    expect(r.lookup("project:deploy")?.description).toBe("project deploy");
  });

  it("gives a project skill's folder name to no one when a built-in or personal skill has it in any letter " +
    "case", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/a/SKILL.md", "name: release\ndescription: the user's");
    await m.put("proj/.tachikoma/skills/Release/SKILL.md", "name: rel\ndescription: the project's");
    const r = await m.open();
    expect(r.find("Release")?.description).toBe("the user's");
    expect(r.lookup("Release")).toBeUndefined();
    expect(r.lookup("rel")?.description).toBe("the project's");
  });

  it("takes superpowers:<name> as another spelling of whatever is listed under the bare name", async () => {
    const m = await machine();
    await m.put("builtin/brainstorming/SKILL.md", "description: built in");
    let r = await m.open();
    expect(r.lookup("superpowers:brainstorming")?.description).toBe("built in");
    expect(r.lookup("superpowers:nothing")).toBeUndefined();
    await m.put("home/.tachikoma/skills/brainstorming/SKILL.md", "description: the user's");
    r = await m.open();
    expect(r.lookup("superpowers:brainstorming")?.description).toBe("the user's");
    expect(r.skills.map((s) => s.name)).toEqual(["brainstorming"]);
  });

  it("finds a skill by its folder's name too, unless that is another skill's name", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/deploy-staging/SKILL.md", "name: deploy\ndescription: aliased");
    await m.put("home/.tachikoma/skills/ship-it/SKILL.md", "name: ship\ndescription: alias taken");
    await m.put("home/.tachikoma/skills/ship-it-too/SKILL.md", "name: ship-it\ndescription: named");
    const r = await m.open();
    expect(r.lookup("deploy-staging")?.description).toBe("aliased");
    expect(r.lookup("deploy")?.description).toBe("aliased");
    expect(r.lookup("ship-it")?.description).toBe("named");
    expect(r.skills.map((s) => s.name)).toEqual(["deploy", "ship", "ship-it"]);
  });

  // Release 10 plan, step 15's review (the user's choice): a typed name ignores letter case. Its exact spelling comes
  // first; otherwise the first name, in list order, then the first folder's name, that matches in any case. The model's
  // tool keeps exact names (lookup).
  it("finds a typed spelling in any letter case, an exact one first, else the first in list order", async () => {
    const m = await machine();
    await m.put("builtin/brainstorming/SKILL.md", "description: built in");
    await m.put("home/.tachikoma/skills/a/SKILL.md", "name: Deploy\ndescription: upper");
    await m.put("home/.tachikoma/skills/b/SKILL.md", "name: deploy\ndescription: lower");
    await m.put("home/.tachikoma/skills/ship-it/SKILL.md", "name: ship\ndescription: aliased");
    await m.put("proj/.tachikoma/skills/brainstorming/SKILL.md", "description: the project's");
    const r = await m.open();
    expect(r.find("deploy")?.description).toBe("lower");
    expect(r.find("Deploy")?.description).toBe("upper");
    expect(r.find("DEPLOY")?.description).toBe("upper");
    expect(r.find("SuperPowers:BrainStorming")?.description).toBe("built in");
    expect(r.find("Project:BRAINSTORMING")?.description).toBe("the project's");
    expect(r.find("Ship-It")?.description).toBe("aliased");
    expect(r.find("SuperPowers:Project:brainstorming")).toBeUndefined();
    expect(r.lookup("DEPLOY")).toBeUndefined();
  });

  // Step 15's review round 2 (the user's choice): the case-free fold looks only at skills the user may type, so a
  // hidden one (`user-invocable: false`, or named like a built-in command) listed first does not shadow a visible one.
  // An exact spelling of a skill the user may type still wins.
  it("finds in any letter case only a skill the user may type, passing over a hidden one listed first", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/a/SKILL.md", "name: Alpha\ndescription: hidden\nuser-invocable: false");
    await m.put("home/.tachikoma/skills/b/SKILL.md", "name: alpha\ndescription: shown");
    await m.put("home/.tachikoma/skills/c/SKILL.md", "name: Clear\ndescription: named like /clear");
    await m.put("home/.tachikoma/skills/e/SKILL.md", "name: Beta\ndescription: upper");
    await m.put("home/.tachikoma/skills/f/SKILL.md", "name: beta\ndescription: lower");
    const r = await m.open();
    expect(r.find("ALPHA")?.description).toBe("shown");
    expect(r.find("Alpha")?.description).toBe("shown");
    expect(r.find("CLEAR")).toBeUndefined();
    expect(r.find("beta")?.description).toBe("lower");
    expect(r.find("Beta")?.description).toBe("upper");
  });

  it("skips a second skill of the same name from one place, with one line", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/a/SKILL.md", "name: same\ndescription: first");
    await m.put("home/.tachikoma/skills/b/SKILL.md", "name: same\ndescription: second");
    const r = await m.open();
    const skills = realpathSync(m.at("home/.tachikoma/skills"));
    expect(r.skills.map((s) => s.description)).toEqual(["first"]);
    expect(r.lines).toEqual([
      `Skipped the skill in ${path.join(skills, "b")}: the name "same" is already used by the skill in ` +
        `${path.join(skills, "a")}.`,
    ]);
  });

  it("lists a skill named like a built-in command for the model only, with one line", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/clear/SKILL.md", "description: tidy up");
    const r = await m.open();
    const folder = path.join(realpathSync(m.at("home/.tachikoma/skills")), "clear");
    expect(r.lines).toEqual([
      `The skill "clear" in ${folder} has the name of the built-in command /clear: typing /clear in the window runs ` +
        "the command, and the model can still use the skill.",
    ]);
    expect(r.model().map((s) => s.name)).toEqual(["clear"]);
    expect(r.menu()).toEqual([]);
  });

  it("gives the menu the skills the user may run, and the model the ones it may use", async () => {
    const m = await machine();
    await m.put("builtin/both/SKILL.md", 'description: both\nargument-hint: "[file]"');
    await m.put("builtin/model-only/SKILL.md", "description: hidden\nuser-invocable: false");
    await m.put("builtin/user-only/SKILL.md", "description: mine\ndisable-model-invocation: true");
    const r = await m.open();
    expect(r.menu()).toEqual([
      { name: "both", description: "both", hint: "[file]" },
      { name: "user-only", description: "mine", hint: undefined },
    ]);
    expect(r.model().map((s) => s.name)).toEqual(["both", "model-only"]);
  });

  it("keeps a skills folder there at launch as its real place and identity", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/one/SKILL.md", "description: d");
    const r = await m.open();
    const real = realpathSync(m.at("home/.tachikoma/skills"));
    expect(r.kept.user).toEqual({ real, id: await idOf(real), missing: [] });
  });

  it("keeps a skills folder missing at launch as its nearest parent and the folders missing, and warns of " +
    "nothing", async () => {
    const m = await machine();
    await mkdir(m.at("proj/.tachikoma"));
    const r = await m.open();
    const home = realpathSync(m.at("home"));
    const dot = realpathSync(m.at("proj/.tachikoma"));
    expect(r.kept.user).toEqual({ real: home, id: await idOf(home), missing: [".tachikoma", "skills"] });
    expect(r.kept.project).toEqual({ real: dot, id: await idOf(dot), missing: ["skills"] });
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([]);
  });

  it("reads a skills folder whose name differs only in letter case where the file system ignores case", async () => {
    const m = await machine();
    await m.put("home/.Tachikoma/Skills/one/SKILL.md", "description: d");
    const r = await m.open();
    if (!existsSync(m.at("home/.tachikoma"))) return expect(r.skills).toEqual([]); // letter case counts here
    expect(r.lines).toEqual([]);
    expect(r.skills.map((s) => [s.name, s.folder]))
      .toEqual([["one", path.join(realpathSync(m.at("home/.Tachikoma/Skills")), "one")]]);
  });

  it("refuses a skills folder that is a junction at launch, with one line, and reads nothing from it", async () => {
    const m = await machine();
    await m.put("elsewhere/one/SKILL.md", "description: far");
    await mkdir(m.at("proj/.tachikoma"));
    await symlink(m.at("elsewhere"), m.at("proj/.tachikoma/skills"), "junction");
    const r = await m.open();
    const line = `Skipped the skills folder ${m.at("proj/.tachikoma/skills")}: ` +
      `${path.join(realpathSync(m.at("proj/.tachikoma")), "skills")} is a link, ` +
      `and Tachikoma does not follow links in skills folders.`;
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([line]);
    await r.read();
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([line]);
  });

  it("reads a skills folder made after launch by walking down from the kept parent", async () => {
    const m = await machine();
    const r = await m.open();
    await m.put("home/.tachikoma/skills/late/SKILL.md", "description: made later");
    await r.read();
    expect(r.lines).toEqual([]);
    expect(r.lookup("late")?.folder).toBe(path.join(realpathSync(m.at("home")), ".tachikoma", "skills", "late"));
  });

  it("refuses a skills folder made after launch as a junction", async () => {
    const m = await machine();
    await m.put("elsewhere/one/SKILL.md", "description: far");
    const r = await m.open();
    await mkdir(m.at("home/.tachikoma"));
    await symlink(m.at("elsewhere"), m.at("home/.tachikoma/skills"), "junction");
    await r.read();
    expect(r.skills).toEqual([]);
    expect(r.lines).toEqual([
      `Skipped the skills folder ${m.at("home/.tachikoma/skills")}: ` +
        `${path.join(realpathSync(m.at("home")), ".tachikoma", "skills")} is a link, ` +
        `and Tachikoma does not follow links in skills folders.`,
    ]);
  });

  it("has a new skill everywhere once it reads the places again", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/old/SKILL.md", "description: old");
    const r = await m.open();
    await m.put("home/.tachikoma/skills/fresh/SKILL.md", 'description: new\nargument-hint: "[x]"');
    expect(r.lookup("fresh")).toBeUndefined();
    await r.read();
    expect(r.skills.map((s) => s.name)).toEqual(["fresh", "old"]);
    expect(r.model().map((s) => s.name)).toEqual(["fresh", "old"]);
    expect(r.menu().map((e) => e.name)).toEqual(["fresh", "old"]);
    expect(r.lookup("fresh")?.description).toBe("new");
  });

  // Release 13a plan-stage2c, piece 15a-2: the lead's `skill` tool reads the places again too, so two readings can meet.
  it.each(["an ordinary one", "one for a refused skill"] as const)("keeps the later of two readings started one after the other, though the first is held up: the later %s", async (later) => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/one/SKILL.md", "description: before");
    const r = await m.open();
    const original = vi.mocked(readPlace).getMockImplementation()!;
    onTestFinished(() => void vi.mocked(readPlace).mockImplementation(original));
    let free!: () => void;
    const freed = new Promise<void>((resolve) => (free = resolve));
    // The first reading of the user's skills waits with what it found.
    const found = new Promise<void>((resolve) => {
      let held = false;
      vi.mocked(readPlace).mockImplementation(async (...a) => {
        const place = await original(...a);
        if (held || a[1] !== "userSettings") return place;
        held = true;
        resolve();
        await freed;
        return place;
      });
    });
    const first = r.read();
    await found;
    await m.put("home/.tachikoma/skills/one/SKILL.md", "description: after");
    const second = later === "an ordinary one" ? r.read() : r.read(r.lookup("one"));
    // Time enough for the second to end, were it not kept waiting: another registry's opening, begun after it, reads the
    // same places and more.
    expect((await m.open()).lookup("one")?.description).toBe("after");
    free();
    await Promise.all([first, second]);
    expect(r.lookup("one")?.description).toBe("after");
  });

  it("reads again after a reading that failed, one already waiting too", async () => {
    const m = await machine();
    const r = await m.open();
    await m.put("home/.tachikoma/skills/one/SKILL.md", "description: d");
    vi.mocked(readPlace).mockRejectedValueOnce(new Error("disk"));
    const ends = await Promise.allSettled([r.read(), r.read()]);
    expect(ends).toEqual([{ status: "rejected", reason: new Error("disk") }, { status: "fulfilled", value: [] }]);
    expect(r.lookup("one")?.description).toBe("d");
  });

  // The review of piece 15a-2: a reading made as a skill's folder was refused is taken only when it finds that skill.
  it("takes a reading for a refused skill only when it finds a skill in that folder, and never puts an older list back", async () => {
    for (const newer of ["before", "after"] as const) {
      const m = await machine();
      await m.put("home/.tachikoma/skills/one/SKILL.md", "description: before");
      const r = await m.open();
      const one = r.lookup("one")!;
      const names = () => r.skills.map((s) => s.name);
      await rm(m.at("home/.tachikoma/skills/one/SKILL.md"));
      await m.put("home/.tachikoma/skills/fresh/SKILL.md", "description: new");
      await r.read(one);
      expect([names(), r.lines, r.lookup("one"), r.menu().map((e) => e.name)]).toEqual([["one"], [], one, ["one"]]);
      // An ordinary reading, as after /new-skill saved, is taken as it is, whichever of the two is started first.
      await Promise.all(newer === "before" ? [r.read(), r.read(one)] : [r.read(one), r.read()]);
      expect([names(), r.lines.length]).toEqual([["fresh"], 1]);
      await m.put("home/.tachikoma/skills/one/SKILL.md", "name: renamed\ndescription: after");
      await r.read(one);
      expect(names()).toEqual(["fresh", "renamed"]);
    }
  });

  it("takes a reading for a refused skill found in its folder though another skill now has its name, or the folder's " +
    "letters are in another case", async () => {
    const m = await machine();
    await m.put("builtin/one/SKILL.md", "description: built in");
    await m.put("home/.tachikoma/skills/two/SKILL.md", "description: before");
    const r = await m.open();
    const [one, two] = [r.lookup("one")!, r.lookup("two")!];
    await m.put("home/.tachikoma/skills/one/SKILL.md", "description: the user's");
    await r.read(one);
    expect(r.lookup("one")?.description).toBe("the user's");
    await rm(m.at("home/.tachikoma/skills/two"), { recursive: true });
    await m.put("home/.tachikoma/skills/TWO/SKILL.md", "description: after");
    await r.read(two);
    expect(r.skills.map((s) => s.description)).toEqual(["after", "the user's"]);
  });

  // Release 13a piece 2c-16 (W-2): each reading gives whoever asked for it the lines to say, those not said before.
  it("gives a reading's lines once, those at the opening being said at launch, and one gone and back again as at first", async () => {
    const m = await machine();
    const broken = (name: string) => m.at(`home/.tachikoma/skills/${name}`);
    const line = async (name: string) => `Skipped the skill in ${path.join(realpathSync(m.at("home")), ".tachikoma", "skills", name)}: it has no SKILL.md.`;
    await mkdir(broken("one"), { recursive: true });
    const r = await m.open();
    expect([r.lines, await r.read()]).toEqual([[await line("one")], []]);
    await mkdir(broken("two"));
    expect([await r.read(), await r.read()]).toEqual([[await line("two")], []]);
    await m.put("home/.tachikoma/skills/two/SKILL.md", "description: d");
    expect(await r.read()).toEqual([]);
    await rm(m.at("home/.tachikoma/skills/two/SKILL.md"));
    expect([await r.read(), await r.read()]).toEqual([[await line("two")], []]);
  });

  it("gives the lines of a reading for a refused skill that is not taken too, once, no later reading saying them or an older one again", async () => {
    const m = await machine();
    await m.put("home/.tachikoma/skills/one/SKILL.md", "description: before");
    await m.put("home/.tachikoma/skills/clear/SKILL.md", "description: named as a command");
    await mkdir(m.at("home/.tachikoma/skills/broken"));
    const r = await m.open();
    expect(r.lines).toHaveLength(2);
    const one = r.lookup("one")!;
    await rm(m.at("home/.tachikoma/skills/one/SKILL.md"));
    const line = `Skipped the skill in ${one.folder}: it has no SKILL.md.`;
    expect([await r.read(one), await r.read(one), r.lookup("one"), r.lines.length]).toEqual([[line], [], one, 2]);
    // The whole folder not to be read for a moment.
    const original = vi.mocked(readPlace).getMockImplementation()!;
    onTestFinished(() => void vi.mocked(readPlace).mockImplementation(original));
    const away = "Could not read the skills folder (EBUSY).";
    vi.mocked(readPlace).mockImplementation(async (dir, source) => (source === "userSettings" ? { skills: [], lines: [away] } : original(dir, source)));
    expect(await r.read(one)).toEqual([away]);
    vi.mocked(readPlace).mockImplementation(original);
    // As after /new-skill saved: this one is taken.
    expect([await r.read(), r.lookup("one"), r.lines.length]).toEqual([[], undefined, 3]);
  });

  // The review of piece 2c-16: a round's reading, or a save's, is taken also when a skills folder could not be read.
  it.each(["listed", "reached"] as const)("says no line again after readings, every second one, that find the skills folder not to be %s for a moment", async (how) => {
    const m = await machine();
    for (const name of ["one", "two"]) await mkdir(m.at(`home/.tachikoma/skills/${name}`), { recursive: true });
    const r = await m.open();
    expect(r.lines).toHaveLength(2);
    const original = vi.mocked(readPlace).getMockImplementation()!;
    onTestFinished(() => void vi.mocked(readPlace).mockImplementation(original));
    const away: typeof readPlace = async (dir, source) => {
      if (source !== "userSettings") return original(dir, source);
      if (how === "reached") throw new Error("EBUSY");
      return original(path.join(dir, "nowhere"), source);
    };
    const AWAY = expect.stringMatching(/^Could not read the skills folder /);
    for (let i = 0; i < 2; i++) {
      vi.mocked(readPlace).mockImplementation(away);
      expect([await r.read(), await r.read()]).toEqual([[AWAY], []]);
      vi.mocked(readPlace).mockImplementation(original);
      expect([await r.read(), r.lines.length]).toEqual([[], 2]);
    }
  });

  it("loads the 19 built-in skills, the superpowers copy's 15 and Tachikoma's four, with no warning", async () => {
    const dir = tempDir("tachi-registry-");
    await mkdir(path.join(dir, "home"));
    await mkdir(path.join(dir, "proj"));
    const r = await Registry.open({ home: path.join(dir, "home"), root: path.join(dir, "proj"), commands: COMMANDS });
    expect(r.lines).toEqual([]);
    expect(r.skills).toHaveLength(19);
    expect(r.skills.every((s) => s.source === "builtin" && s.description !== "")).toBe(true);
    for (const name of ["memory-and-lessons", "reviewing-sandbox-work", "engineering-rules", "delegating"])
      expect(r.lookup(name)?.folder, name).toBe(path.join(TACHIKOMA, name));
    expect(r.lookup("superpowers:using-superpowers")?.name).toBe("using-superpowers");
  });

  // The step 21b review (the user's choice): `superpowers:` takes only a name the superpowers copy itself has, and then
  // finds whatever is listed under it (Q4), so not Tachikoma's own skills nor a user's skill of another name.
  it("takes superpowers:<name> only for a name the superpowers copy has, in lookup and in find", async () => {
    const dir = tempDir("tachi-registry-");
    const home = path.join(dir, "home");
    await mkdir(path.join(dir, "proj"));
    for (const name of ["brainstorming", "mine"]) {
      const folder = path.join(home, ".tachikoma", "skills", name);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "SKILL.md"), `---\ndescription: the user's ${name}\n---\nx\n`);
    }
    const open = () => Registry.open({ home, root: path.join(dir, "proj"), commands: COMMANDS });
    let r = await open();
    expect(r.lookup("mine")?.description).toBe("the user's mine");
    expect(r.lookup("brainstorming")?.description).toBe("the user's brainstorming");
    for (const spelling of ["superpowers:delegating", "superpowers:engineering-rules", "superpowers:mine"]) {
      expect(r.lookup(spelling), spelling).toBeUndefined();
      expect(r.find(spelling), spelling).toBeUndefined();
      expect(r.find(spelling.toUpperCase()), spelling).toBeUndefined();
    }
    expect(r.lookup("superpowers:brainstorming")?.description).toBe("the user's brainstorming");
    expect(r.find("SuperPowers:BrainStorming")?.description).toBe("the user's brainstorming");
    await rm(path.join(home, ".tachikoma", "skills", "brainstorming"), { recursive: true });
    r = await open();
    expect(r.lookup("superpowers:brainstorming")?.folder).toBe(path.join(SUPERPOWERS, "brainstorming"));
    expect(r.find("SuperPowers:BrainStorming")?.folder).toBe(path.join(SUPERPOWERS, "brainstorming"));
  });
});
