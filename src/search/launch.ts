import type { Answer } from "./asked.js";
import type { Card } from "./install.js";
import type { IndexRecord } from "./published.js";
import { type Download, type OffWhy, SEARCH_WORDS as W } from "./words.js";

// What the launch does about search (release 11 plan, step 16): from the facts cli.tsx reads, which question is asked,
// which lines are said, whether the service is started, and whether SearchCode is offered from the first request,
// until the service has decided. It agrees with the service's own start() (search.ts): a matching index that can run
// is used and refreshed, whatever the answer; -p never asks and never builds (the design, "In each mode"); a saved yes
// carries on; a saved no is not asked again; no uv where search would be set up says so and starts nothing (the user's
// Q12 (a)); after a no with nothing published nothing is said (the user's answer 8 at step 9).

export interface LaunchFacts {
  // The "search" setting.
  search: boolean;
  // The window; false for -p.
  interactive: boolean;
  // Step 10's quick "is it installed?".
  installed: boolean;
  // The saved answer for the installed encoder.
  answer: Answer | null;
  // What is published (step 12), a bfloat16 index on a machine the ready file says cannot run it being another
  // encoder's.
  record: IndexRecord;
  // Whether uv is found, which only an install needs.
  uv: boolean;
  // The cards, looked for only where needsCard says.
  card?: Card;
  system: NodeJS.Platform;
  arch: NodeJS.Architecture;
}

export interface Launch {
  // Whether the service is started where memory is (a yes to the question approves it instead).
  start: boolean;
  // Whether SearchCode is offered before the service has decided.
  offered: boolean;
  // The lines said at the launch.
  say: string[];
  // The question, with the lines said after a yes and the line after a no.
  ask?: { question: string; yes: string[]; no: string };
}

// Whether the window may set search up at this launch, the only time the cards are looked for: findCard starts
// programs.
export const needsCard = (f: Omit<LaunchFacts, "card">) =>
  f.search && f.interactive && !f.installed && f.uv && f.answer !== "no";

export function launch(f: LaunchFacts): Launch {
  const r = f.record;
  const why: OffWhy | undefined =
    r.state === "unreadable" ? "unreadable" : r.state === "another encoder" ? r.why : undefined;
  if (!f.search) return { start: false, offered: false, say: [] };
  if (r.state === "matches" && f.installed) return { start: true, offered: true, say: [] };
  if (!f.interactive) return { start: true, offered: false, say: why ? [W.offIndex(why)] : [] };
  if (f.answer === "no") return { start: true, offered: false, say: why ? [W.offSaidNo(why)] : [] };
  if (!f.installed && !f.uv) return { start: false, offered: false, say: [W.noUv] };
  // An install now on a machine whose only card is AMD's: the CPU set, and the line saying so (the design, "Other
  // machines").
  const amd = !f.installed && f.card?.amd && !f.card.nvidia ? [W.amd] : [];
  if (f.answer === "yes") return { start: true, offered: true, say: [W.carryingOn(!f.installed), ...amd] };
  const install: Download | undefined = f.installed
    ? undefined
    : { set: f.card?.nvidia ? "nvidia" : "cpu", system: f.system, arch: f.arch };
  const yes = (kind: "build" | "rebuild" | "refresh") => [W.started(kind, !f.installed), ...amd];
  const ask = r.state === "another encoder"
    ? { question: W.rebuild(r.why, install), yes: yes("rebuild"), no: W.saidNoRebuild }
    : { question: W.firstBuild(install), yes: yes(r.state === "matches" ? "refresh" : "build"), no: W.saidNo };
  return { start: true, offered: false, say: [], ask };
}
