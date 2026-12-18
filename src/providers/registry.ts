import { ChatGPTAuth } from "../auth/access.js";
import { LoginStore } from "../auth/store.js";
import type { Budget } from "../core/budget.js";
import { dataDir } from "../core/datadir.js";
import type { Provider } from "../core/types.js";
import { AnthropicProvider, type Effort } from "./anthropic.js";
import { API_BASE, ChatGPTProvider } from "./chatgpt.js";
import type { LocalServers } from "./localServers.js";
import { OpenAIProvider, PRESETS } from "./openai.js";

// `llamacpp` alone, the one name with no colon (release 12c plan, step 23), names no model; it is taken wherever a
// provider:model is (step 24).
export function parseLead(spec: string): { kind: string; model: string } {
  if (spec === "llamacpp") return { kind: spec, model: "" };
  const i = spec.indexOf(":"); // split at the first colon only: Ollama models look like "qwen3:8b"
  if (i <= 0 || i === spec.length - 1) throw new Error(`Expected <provider>:<model>, e.g. anthropic:claude-opus-5-5 (got "${spec}")`);
  return { kind: spec.slice(0, i), model: spec.slice(i + 1) };
}

// `budget`, when given, counts the requests of the provider made: an Anthropic one (release 12a plan, step 10), an
// OpenAI-format one (step 11) or a ChatGPT-plan one (step 12). `servers`, the launch's server object, gives llamacpp
// and ollama their settings (release 12c plan, step 23); `llamacpp` alone is the one name with no colon.
export function createProvider(spec: string, opts: { effort?: Effort; budget?: Budget; servers?: LocalServers } = {}): Provider {
  const { kind, model } = parseLead(spec);
  if (kind === "anthropic") return new AnthropicProvider(model, opts.effort, opts.budget);
  // The plan, never an API key: `openai:` is the API key (release 2 design, "Choosing it").
  if (kind === "chatgpt") return new ChatGPTProvider(model, new ChatGPTAuth(new LoginStore(dataDir())), API_BASE, opts.budget);
  if (Object.hasOwn(PRESETS, kind)) return new OpenAIProvider(kind, model, opts.budget, opts.servers); // `in` would accept "constructor"
  throw new Error(`Unknown provider "${kind}". Known: anthropic, chatgpt, ${Object.keys(PRESETS).join(", ")}`);
}
