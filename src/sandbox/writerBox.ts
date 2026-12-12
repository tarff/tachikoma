// A writer's own container (release 12b plan, step 26; the design, sections 2 and 3). With the sandbox live or copy, a
// writer's session runs in a box of its own: the lead's image, the limits in force for the lead's box, the same user and
// network kind, and only the writer's copy's work/ mounted at /work. It carries the session's labels, A9's
// `tachikoma.subagent=<tN>` and its work/ folder's (executor.ts), and gets a git repository of its own as copy mode's box
// does (commitArgs). Its stop removes that box alone (DockerExecutor.stop, `writer`), never the launch's proxy, its
// folder or the lead's network. Tasks (tasks.ts) starts it once the copy is made and stops it, confirmed gone, before
// the copy is read for its merge.
import path from "node:path";
import { commitArgs, networkNoted, SITES_NOTE } from "../clilib.js";
import { errorText } from "../core/types.js";
import type { WriterBox } from "../core/writer.js";
import { containerWhy } from "../core/writerText.js";
import { BoxWorkspace } from "./boxWorkspace.js";
import { docker, type DockerRun } from "./docker.js";
import { type BoxState, DockerExecutor, FREE, type Limits, NO_DOCKER, type Room, type SitesNet } from "./executor.js";

// What a writer's box needs from the launch (sandboxStart, clilib.ts): the image's tag, the limits in force, Docker's
// room (its limits Docker cannot apply among it), the user, the environment (copy mode's git settings: a writer's box
// holds a repository of its own), the lead's network kind, and a test's own labels.
export interface WriterBoxInfo {
  image: string;
  limits: Limits;
  room: Room;
  user: string;
  env: Record<string, string>;
  network: "off" | "on" | SitesNet;
  labels?: Record<string, string>;
}

const ROOT = "/work";

// When one more writer's box may start beside `running` writers' boxes (release 12b plan, step 27; the design's choice
// 15): the first always, beside the lead's box; another only while every box's memory ceiling, the lead's, the allowed
// sites' proxy's (which gets the box's own limits) and each writer's, its own included, fits in Docker's memory less
// what a default leaves Docker itself (FREE). Every box has the limits in force (boxLimits). Where Docker cannot limit
// memory there are no ceilings to add up, so always: writers start up to --max-tasks.
export const writerFits = (info: Pick<WriterBoxInfo, "limits" | "room" | "network">) => (running: number): boolean => {
  if (running === 0 || info.room.unlimited.includes("memory")) return true;
  const boxes = (typeof info.network === "object" ? 2 : 1) + running + 1;
  return boxes * info.limits.memory <= info.room.memory - FREE.memory;
};

// The writer's box over `copy.work`, or why it could not start, in W72's words (containerWhy) with Docker's or git's own,
// one full stop dropped as writerNotStarted adds its own; `gone` says whether no box is left, so the copy may be removed.
// A box that started but whose repository could not be made is stopped first.
export async function startWriterBox(
  info: WriterBoxInfo,
  copy: { work: string },
  id: string,
  session: string,
  run: DockerRun = docker,
): Promise<WriterBox | { refused: string; gone: boolean }> {
  const why = (words: string) => containerWhy(words.replace(/^The sandbox could not start: /, "").replace(/\.$/, ""));
  let box: DockerExecutor;
  try {
    box = await DockerExecutor.start(
      {
        image: info.image,
        folder: copy.work,
        network: info.network,
        limits: info.limits,
        unlimited: info.room.unlimited,
        mounts: [],
        env: info.env,
        session,
        user: info.user,
        writer: id,
        ...(info.labels ? { labels: info.labels } : {}),
      },
      run,
    );
  } catch (err) {
    return { refused: why(errorText(err)), gone: true };
  }
  for (const args of commitArgs(undefined)) {
    const made = await run(["exec", "-w", ROOT, box.id, "git", ...args]).catch((err: Error) => err);
    if (made !== "missing" && !(made instanceof Error) && made.code === 0) continue;
    const words = made === "missing" ? NO_DOCKER : made instanceof Error ? errorText(made) : made.err.trim() || `exit code ${made.code}`;
    return { refused: why(words), gone: await box.stop() };
  }
  // A failed command gets the line saying why the network may be the cause, as the lead's does (clilib.ts).
  const executor = info.network === "off" ? networkNoted(box) : typeof info.network === "object" ? networkNoted(box, SITES_NOTE) : box;
  return { executor, workspace: new WriterWorkspace(box.id, run, ROOT, box.state, copy.work), stop: () => box.stop() };
}

// A writer's box's workspace: a path that leaves /work by its text is handed to the gate as outside, so the writer's
// copy gate refuses it with W64 before the box's helper is asked (which would refuse it in its own words). A link
// inside /work that leads out still gets the helper's own words: a known limit, as the box's "no link on the way".
// On Windows a whole Windows path (a drive letter, or \\server) names the host's file, never one in /work: one in the
// copy's work/ folder (`host`) is taken to its /work path, and any other is outside, so W64 (step 26's review).
export class WriterWorkspace extends BoxWorkspace {
  constructor(id: string, run?: DockerRun, root?: string, state?: BoxState, private readonly host?: string) {
    super(id, run, root, state);
  }

  override async resolve(p: string, opts?: { trusted?: boolean }) {
    if (process.platform === "win32" && /^([A-Za-z]:|\\\\)/.test(p)) {
      const rel = this.host === undefined ? ".." : path.win32.relative(this.host, p);
      if (rel === ".." || rel.startsWith("..\\") || path.win32.isAbsolute(rel)) return { abs: p, outside: true, shown: p, real: p, linked: false };
      p = path.posix.join(this.root, ...rel.split("\\"));
    }
    const rules = path.posix.isAbsolute(this.root) ? path.posix : path;
    const abs = rules.resolve(this.root, p);
    const rel = rules.relative(this.root, abs);
    if (rel === ".." || rel.startsWith(`..${rules.sep}`) || rules.isAbsolute(rel)) return { abs, outside: true, shown: abs, real: abs, linked: false };
    return super.resolve(p, opts);
  }
}
