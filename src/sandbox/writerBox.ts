// A writer's own container (release 12b plan, step 26; the design, sections 2 and 3). With the sandbox live or copy, a
// writer's session runs in a box of its own: the lead's image, the limits in force for the lead's box, the same user and
// network kind (on a network of its own, step 28), and only the writer's copy's work/ mounted at /work. It carries the session's labels, A9's
// `tachikoma.subagent=<tN>` and its work/ folder's (executor.ts), and gets a git repository of its own as copy mode's box
// does (commitArgs). Its stop removes that box alone (DockerExecutor.stop, `writer`), never the launch's proxy, its
// folder or the lead's network. Tasks (tasks.ts) starts it once the copy is made and stops it, confirmed gone, before
// the copy is read for its merge.
import { randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { commitArgs, networkNoted, SITES_NOTE } from "../clilib.js";
import { errorText } from "../core/types.js";
import type { WriterBox } from "../core/writer.js";
import { containerWhy, networkWhy } from "../core/writerText.js";
import { BoxWorkspace } from "./boxWorkspace.js";
import { docker, type DockerRun } from "./docker.js";
import {
  atExit,
  type BoxState,
  CHECK_LIMIT_MS,
  DockerExecutor,
  FREE,
  type Limits,
  NO_DOCKER,
  type Room,
  type SitesNet,
  tachiLabels,
} from "./executor.js";
import type { Mount } from "./mounts.js";
import { checkSites, INTERNAL, leftLine } from "./sitesNet.js";

// What a writer's box needs from the launch (sandboxStart, clilib.ts): the image's tag, the limits in force, Docker's
// room (its limits Docker cannot apply among it), the user, the environment (copy mode's git settings: a writer's box
// holds a repository of its own), the lead's network kind, and a test's own labels.
// Release 12c plan, step 15: two things only the launch knows, fixed then and never read again from the project's files,
// for a Claude Code task's box (claudeBox.ts): whether the sandbox image it chose is a project's own (imageFor's
// `project`), and the mounts it started the lead's box with (live link's, mounts.ts; none in copy mode). The launch
// always gives both; a test's own info may leave them out.
export interface WriterBoxInfo {
  image: string;
  limits: Limits;
  room: Room;
  user: string;
  env: Record<string, string>;
  network: "off" | "on" | SitesNet;
  labels?: Record<string, string>;
  // Read only by a Claude Code task's box (claudeBox.ts); startWriterBox never reads them.
  project?: boolean;
  mounts?: Mount[];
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

// The writer's box over `copy.work`, or why it could not start, in W72's words (containerWhy, networkWhy) with Docker's
// or git's own, one full stop dropped as writerNotStarted adds its own; `gone` says whether no box is left, so the copy
// may be removed. A box that started but whose repository could not be made is stopped first.
// No box reaches another (release 12b plan, step 28; the design, "No box reaches another"). With the network on, the box
// gets a network of its own in place of Docker's `bridge`, made as step 2 found (the checks file, 2.5), labelled for the
// sweep. With the allowed sites, an internal network of its own made as the launch's is, the launch's one proxy joined to
// it, the proxy's address there given to the box for its proxy settings and lookups, and the launch's check run for the
// box there with a lookup name made fresh for it. Its network is held for the exit's removal from before it is made, and
// removed at the writer's end after the box, the proxy taken off it first; the proxy itself is never removed here. A
// failure removes what this writer made and names what could not be removed with W15's sentence after W72's reason
// (answers.md, answer 94); one at the writer's end leaves it held for the exit's removal, saying nothing.
// Release 12c plan, step 15: `opts`, which only a Claude Code task's box gives (claudeBox.ts, with its own image in
// `info`): `mounts` in place of the empty list; `readOnly`, the folder, every visible mount and every hidden place
// read-only (step 12; QG's answer 1), with no repository made in /work, as a read-only folder cannot hold one.
export async function startWriterBox(
  info: WriterBoxInfo,
  copy: { work: string },
  id: string,
  session: string,
  run: DockerRun = docker,
  opts: { mounts?: Mount[]; readOnly?: boolean } = {},
): Promise<WriterBox | { refused: string; gone: boolean }> {
  const why = (words: string) => containerWhy(words.replace(/^The sandbox could not start: /, "").replace(/\.$/, ""));
  const netWhy = (words: string) => networkWhy(words.replace(/\.$/, ""));
  const call = (args: string[]) => run(args).catch((err: Error) => ({ code: 1, out: "", err: errorText(err) }));
  const failed = (got: Awaited<ReturnType<typeof call>>) => got === "missing" || got.code !== 0;
  const words = (got: Awaited<ReturnType<typeof call>>) => (got === "missing" ? NO_DOCKER : got.err.trim() || got.out.trim() || `exit code ${got.code}`);
  const sites = typeof info.network === "object" ? info.network : undefined;
  const own = info.network === "off" ? undefined : `tachikoma-writer-${randomBytes(6).toString("hex")}`;
  let joined = false;
  let box: DockerExecutor | undefined;
  // The proxy taken off this writer's network, then the network removed: whether it is gone (a network Docker says is
  // not there counts, as removeSitesNet counts it), else it stays held for the exit's removal.
  const dropNetwork = async (network: string): Promise<boolean> => {
    if (joined && sites && !failed(await call(["network", "disconnect", network, sites.proxy]))) joined = false;
    const got = await call(["network", "rm", network]);
    if (failed(got) && !(got !== "missing" && /\bnot found\b/.test(got.err))) return false;
    atExit.networks.delete(network);
    return true;
  };
  const refuse = async (reason: string) => {
    const left: string[] = [];
    const gone = box ? await box.stop() : true;
    if (!gone) left.push(box!.id.slice(0, 12));
    if (own && !(await dropNetwork(own))) left.push(own);
    return { refused: left.length ? `${reason}. ${leftLine(left).replace(/\.$/, "")}` : reason, gone };
  };
  let network: WriterBoxInfo["network"] = info.network;
  if (own) {
    atExit.networks.add(own);
    const extra = Object.entries(info.labels ?? {}).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
    const created = await call(["network", "create", ...(sites ? INTERNAL : ["--ipv6=false"]), ...tachiLabels(session), ...extra, own]);
    if (failed(created)) {
      atExit.networks.delete(own);
      return { refused: netWhy(words(created)), gone: true };
    }
  }
  if (sites && own) {
    const connected = await call(["network", "connect", own, sites.proxy]);
    if (failed(connected)) return refuse(netWhy(words(connected)));
    joined = true;
    const inspected = await call(["inspect", "--format", `{{(index .NetworkSettings.Networks "${own}").IPAddress}}`, sites.proxy]);
    const address = failed(inspected) ? "" : (inspected as { out: string }).out.trim();
    if (!net.isIPv4(address)) return refuse(netWhy(address || words(inspected)));
    network = { ...sites, network: own, address };
  }
  try {
    box = await DockerExecutor.start(
      {
        image: info.image,
        folder: copy.work,
        network,
        limits: info.limits,
        unlimited: info.room.unlimited,
        mounts: opts.mounts ?? [],
        env: info.env,
        session,
        user: info.user,
        writer: id,
        ...(own && !sites ? { ownNetwork: own } : {}),
        ...(info.labels ? { labels: info.labels } : {}),
        ...(opts.readOnly ? { readOnly: true, hiddenReadOnly: true } : {}),
      },
      run,
    );
  } catch (err) {
    return refuse(why(errorText(err)));
  }
  if (typeof network === "object") {
    const asked = `${randomBytes(8).toString("hex")}.${network.check}`;
    const ending = await checkSites(network, box.id, run, CHECK_LIMIT_MS, asked).catch(
      (e: unknown) => `the check could not run (${errorText(e)})`,
    );
    if (ending) return refuse(netWhy(ending));
  }
  for (const args of opts.readOnly ? [] : commitArgs(undefined)) {
    const made = await run(["exec", "-w", ROOT, box.id, "git", ...args]).catch((err: Error) => err);
    if (made !== "missing" && !(made instanceof Error) && made.code === 0) continue;
    const words = made === "missing" ? NO_DOCKER : made instanceof Error ? errorText(made) : made.err.trim() || `exit code ${made.code}`;
    return refuse(why(words));
  }
  // A failed command gets the line saying why the network may be the cause, as the lead's does (clilib.ts).
  const executor = info.network === "off" ? networkNoted(box) : sites ? networkNoted(box, SITES_NOTE) : box;
  const started = box;
  const stop = async () => {
    const gone = await started.stop();
    if (own) await dropNetwork(own);
    return gone;
  };
  // Its own MCP servers start in it (release 12b plan, step 29; Servers.writer).
  return { executor, workspace: new WriterWorkspace(box.id, run, ROOT, box.state, copy.work), stop, mcp: { id: box.id, state: box.state, run } };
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
