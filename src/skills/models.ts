import { noPriceStays } from "../core/budgetText.js";
import { visible } from "../core/permissions.js";
import { errorText, type Provider } from "../core/types.js";
import type { Hooks } from "../hooks/hooks.js";
import { type Effort, EFFORTS } from "../providers/anthropic.js";
import { parseLead } from "../providers/registry.js";
import { canonicalName, type LastReply, switchFields } from "../providers/switching.js";
import { isClaudeCode } from "../workers/names.js";
import type { Skill } from "./load.js";

// A skill's `model` and `effort`, for the one turn the user types it in (release 10 plan, step 16; design, "`model` and
// `effort`"; Q8, Q9, Q24). The shared path (invoke.ts) chooses the turn's model here, so the window and -p choose
// alike.

// Claude Code's short model names, as its model configuration page (code.claude.com/docs/en/model-config.md) gave them
// for Anthropic's own API on 2026-12-02. Claude Code says the names move to newer models, so they are kept here, in one
// place, with that date (plan Q8 (a); the IDs are the plan's).
export const SHORT_NAMES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};

// The `provider:model` a skill's `model` names: `inherit` the lead's own, a short name or a full Claude model name
// Anthropic's, `provider:model` as it is; undefined for a name in none of these forms.
export function specOf(model: string, lead: string): string | undefined {
  if (model === "inherit") return lead;
  if (Object.hasOwn(SHORT_NAMES, model)) return `anthropic:${SHORT_NAMES[model]}`;
  // One of the Claude Code workers' four names as it is, so making it gives W114 (release 12c plan, step 2's second
  // review; answers.md item 18).
  if (isClaudeCode(model)) return model;
  if (model.startsWith("claude-")) return `anthropic:${model}`;
  try {
    parseLead(model);
    return model;
  } catch {
    return undefined;
  }
}

// What choosing needs from the launch: the session's lead now, how a provider is made (cli.tsx's makeNotWorker, which
// says when one is not set up), and the lead's last reply and the status line's context number, for PreModelSwitch's
// prompt_cache_warm, context_tokens and estimated_cache_write_usd, as /lead sends them (step 16's review).
// `effortNow`: the effort set live in the window since the launch, if it was (Session.effortNow). `unpriced`: the
// launch's dollar-limit check with `spec` taking part beside everyone taking part now, the model with no price when a
// dollar limit would stand alone (release 12a plan, step 21; A18); none, no check. `picked`: told the model as it is
// chosen, right after that check's last look (release 13a plan-stage2c, D16).
export interface Choosing {
  lead: Provider;
  make: (spec: string) => Provider;
  lastReply?: LastReply;
  contextTokens?: number;
  effortNow?: () => { effort: Effort | undefined } | undefined;
  unpriced?: (spec: string) => string | undefined;
  picked?: (model: Provider) => void;
}

// `ask`: the caller's way to ask the user, a yes or no; none with -p. `fork`: the model is a fork skill's subagent's
// (release 10 plan, step 17), `lead` then the model that would otherwise run it, which is sent the skill's text alone.
export interface TurnModelInput extends Choosing {
  skill: Pick<Skill, "name" | "model" | "effort">;
  hooks?: Pick<Hooks, "fire">;
  ask?: (question: string) => Promise<boolean>;
  signal?: AbortSignal;
  fork?: true;
}

const anthropic = (spec: string) => parseLead(spec).kind === "anthropic";

export interface Chosen {
  model?: Provider;
  notes: string[];
  followsEffort?: true;
}

// The turn's model, none when the turn stays on the lead as it is, and the lines for the user; undefined when the
// user's stop came while the user or a PreModelSwitch hook was asked. A model of another provider than the lead's is
// asked about first, the conversation being sent to it; one of the lead's own provider is not. PreModelSwitch fires for
// either, with source "skill", and can stop it. The effort goes only to an Anthropic model, and never by changing the
// lead's own provider object: a turn with an effort runs on one made for it, `inherit` included. `followsEffort`: the
// turn's model is Anthropic's and the skill named no effort of its own, so a live effort change reaches it too (step
// 16's review, the user's rule).
export async function turnModel(i: TurnModelInput): Promise<Chosen | undefined> {
  const { skill, lead } = i;
  const notes: string[] = [];
  const name = visible(skill.name);
  const who = i.fork ? `/${name}'s subagent stays on ${visible(lead.id)}` : `/${name} stays on the lead`;
  const stays = (why: string) => ({ notes: [...notes, `${who}: ${why}`] });
  const sent = i.fork
    ? "the skill's filled-in text and its commands' output, not the conversation"
    : "this conversation";
  let effort: Effort | undefined;
  if (skill.effort !== undefined) {
    const levels = EFFORTS.join(", ");
    if ((EFFORTS as string[]).includes(skill.effort)) effort = skill.effort as Effort;
    else notes.push(`/${name}'s effort "${visible(skill.effort)}" is left out: it is not one of ${levels}.`);
  }
  if (skill.model === undefined && effort === undefined) return { notes };
  const spec = specOf(skill.model ?? "inherit", lead.id);
  if (spec === undefined) return stays(`Tachikoma does not know the model "${visible(skill.model!)}".`);
  const shown = visible(spec);
  if (effort !== undefined && !anthropic(spec)) {
    notes.push(`/${name}'s effort is left out: ${shown} is not an Anthropic model.`);
    effort = undefined;
  }
  if (spec === lead.id && effort === undefined) return { notes };
  // A model a dollar limit standing alone could not count, before it is made or asked about: W25 (release 12a plan,
  // step 21).
  const unpriced = i.unpriced?.(spec);
  if (unpriced !== undefined) return stays(noPriceStays(visible(unpriced)));
  let model: Provider;
  try {
    model = i.make(spec);
  } catch (err) {
    return stays(`${shown} is not set up (${visible(errorText(err))}).`);
  }
  // The effort in force, the lead's when it is Anthropic's (as /lead's new lead takes it), else the launch's that make
  // gave.
  if (effort !== undefined) model.setEffort?.(effort);
  else if (anthropic(spec) && anthropic(lead.id)) model.setEffort?.(lead.effort);
  const chosen = { model, notes, ...(effort === undefined && anthropic(spec) && { followsEffort: true as const }) };
  // A model that follows the effort takes the one set live, as it is once any question is answered, before the
  // skill's text is filled in, so ${CLAUDE_EFFORT} and the request agree (Codex's fourth final review, the user's
  // choice).
  const live = () => {
    const now = i.effortNow?.();
    if (chosen.followsEffort && now) model.setEffort?.(now.effort);
    i.picked?.(model);
    return chosen;
  };
  if (spec === lead.id) return live();
  const stopped = () => i.signal?.aborted;
  if (parseLead(spec).kind !== parseLead(lead.id).kind) {
    const what = i.fork ? "the skill's text" : "this conversation";
    if (!i.ask) return stays(`with -p there is no one to ask before ${what} is sent to ${shown}.`);
    const yes = await i.ask(`This skill runs on \`${shown}\`, which will be sent ${sent}. Go ahead`);
    if (stopped()) return undefined;
    if (!yes) return stays(`you said no to ${shown}.`);
  }
  if (i.hooks) {
    const match = canonicalName(spec);
    const fields = switchFields({
      // requested_model: the skill's `model` as written, as hooks.md's "an alias such as `opus`, a full model ID"
      // (step 16's review round 2).
      from: lead.id, to: spec, source: "skill", requested: skill.model ?? null, contextTokens: i.contextTokens ?? null,
      lastReply: i.lastReply,
    });
    let c;
    try {
      const opts = { ...(match === undefined ? { every: true } : { match }), ...(i.signal && { signal: i.signal }) };
      c = await i.hooks.fire("PreModelSwitch", fields, opts);
    } catch (err) {
      if (stopped()) return undefined;
      throw err;
    }
    if (stopped()) return undefined;
    // As /lead's line gives the reason: a full stop after it unless it ends in one, or in ! or ? (queue.ts).
    const reason = c.reason ? `: ${visible(c.reason)}${/[.!?]$/.test(c.reason) ? "" : "."}` : ".";
    if (c.decision === "deny") return stays(`the switch to ${shown} was stopped by a hook${reason}`);
    // A hook's question with no one to answer it (-p): the hook asked, it did not stop it (step 35, the user's
    // wording).
    if (c.decision === "ask" && !i.ask) {
      return stays(`with -p there is no one to answer a hook's question about the switch to ${shown}${reason}`);
    }
    if (c.decision === "ask") {
      const yes = await i.ask!(`A hook asks${reason} Switch to ${shown}`);
      if (stopped()) return undefined;
      if (!yes) return stays(`you said no to ${shown}.`);
    }
  }
  // The limits may have changed while the user or a hook was asked, so the check is made once more, with nothing waited for
  // between it and the choice (release 13a plan-stage2c, D16).
  const now = i.unpriced?.(spec);
  if (now !== undefined) return stays(noPriceStays(visible(now)));
  return live();
}
