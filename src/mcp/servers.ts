import os from "node:os";
import type { Tool } from "@modelcontextprotocol/client";
import { openBrowser } from "../auth/chatgpt.js";
import type { Bus } from "../core/bus.js";
import { settingsDir } from "../core/datadir.js";
import { visible } from "../core/permissions.js";
import { errorText, type ToolSpec } from "../core/types.js";
import type { Site } from "../sandbox/sites.js";
import type { Answers } from "./answers.js";
import type { AuthStore, SignInIO } from "./auth.js";
import type { McpBox, Unstopped } from "./box.js";
import { Checker } from "./checker.js";
import type { ServerConfig } from "./config.js";
import { Forms } from "./forms.js";
import { answerSetup, helperRuns, type McpSandbox, NETWORK_OFF, offReason, placeOf } from "./place.js";
import { type CheckedFetch, Server, type State } from "./server.js";
import { type SitesFetchOptions, sitesFetch } from "./sitesFetch.js";

// The MCP servers together, and one table of tool names over them all (release 8c plan, Task 5; design, "Tools for the
// model"; choices 7, 8 and 36).

// One length for every provider: OpenAI's Chat Completions takes a tool name of at most 64 characters (design, finding 1;
// "Numbers in this plan").
const MAX_NAME = 64;
// A tool's description as sent upfront and to the judge, and a server's instructions, Claude Code's cut (choice 1;
// "Numbers in this plan").
const MAX_DESCRIPTION = 4_096;
// A tool's description when it is loaded through tool_search, Claude Code's longer cut of the same whole text (choice 39;
// "Numbers in this plan": Claude Code's MCP page, "Tool search for MCP server authors").
const MAX_SEARCHED = 16_384;
// A top-level property name the providers take: 1 to 64 letters, digits, "_", "." or "-" (Claude Code's rule; choice 36).
const PROPERTY = /^[A-Za-z0-9_.-]{1,64}$/;

// A tool as a request offers it: the spec the model is shown, the server and the tool's own name it calls, the connection
// that offered it and its definition (design, finding 4; choice 9). `connection` is this object's own number, unique over
// every server: a live edit's restart is a new Server, whose numbers start again. `trustedOnly`: offered in a subagent's
// view, the tools trusted as read-only, which a rebind keeps (Task 6's spec review). `forJudge`: its description cut at
// 4,096, as the judge is shown it however the tool was loaded (Task 6b; Task 7 shows it). `forNote`: the server's own
// description, never a flattened schema's sentence, for the question's grey note (choice 47). `boxNetwork`: the box's
// network, for a box server's tool only (8c-2a plan, Task 6; decision 12).
export interface Offered {
  spec: ToolSpec;
  server: string;
  tool: string;
  connection: number;
  definition: string;
  forJudge: string;
  forNote: string;
  trustedOnly?: true;
  boxNetwork?: "on" | "off" | "sites";
}

// What a request is offered (Task 6b; choices 37-42): `defined`, the tools it defines, those loaded upfront (alwaysLoad)
// and those loaded through tool_search; `named`, each server's other tools, which tool_search's description names, each
// in the view a search would load it in; `notReady`, the servers still starting, failed or needing sign-in.
export interface Offer {
  defined: Offered[];
  named: { server: string; instructions?: string; tools: Offered[] }[];
  notReady: { server: string; state: State }[];
}

// A tool in the table: as offered upfront, its description as a search loads it, and whether it is loaded upfront.
interface Row { offered: Offered; searched: string; upfront: boolean }

// A tool's schema, flattened, with the sentence a flattened anyOf or oneOf puts before its description; or why it is left
// out (choice 36).
type Prepared = { schema: Record<string, unknown>; sentence?: string } | { reason: string };

interface Slot {
  config: ServerConfig;
  server?: Server; // started; otherwise `fixed` says why not
  fixed?: State;
  late?: boolean; // still starting when a wait gave up on it, so its ready line is said (design, "Starting and stopping servers")
  stopSaid?: number; // the connection whose stop has been said, so each stop is said once
  reconnecting?: Promise<boolean>;
  last?: Tool[]; // its list when it was last ready, offered while it is stopped with retry (choices 13 and 33)
  instructions?: string; // its instructions when it was last ready, kept with `last`
  // Its left-out lines said, kept while it is not ready, so a new connection with the same list says none again; a live
  // edit's restart is a new slot, which says its own (Task 5's code review).
  said: Set<string>;
  offered?: number; // how many of its tools the table last offered, for /mcp's row (Task 10), read without building it
  // In a writer's servers (writer()), an entry that is not started again in its box: the lead's own server, or the state
  // the lead's slot was fixed in, never started or stopped here, its trusted read-only tools only offered (release 12b
  // plan, step 29; choice 6).
  lent?: true;
}

export class Servers {
  readonly #root: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #bus: Bus;
  readonly #makeAnswers: () => Answers;
  readonly #unread: Answers | undefined;
  readonly #sandbox: McpSandbox; // the box's kind and the network, which place each server (8c-2a plan, Task 6)
  readonly #lead: () => string;
  readonly #startMs?: number;
  readonly #auth?: AuthStore;
  readonly #openBrowser: (url: string) => void;
  readonly #headless: boolean;
  readonly #box: McpBox | undefined;
  readonly #settingsDir: string;
  readonly #checked: CheckedFetch | undefined; // with the allowed sites, each remote server's (8c-2b plan, Step 9)
  // Each name's stops that failed in the box (8c-2a plan, Task 4, decision 24): one list per name, given to every copy
  // of it, so a record outlives live edits, a removal and the entry added back. A list is never replaced, as a copy
  // still stopping may yet add to it; one emptied by the retries stays, holding nothing.
  readonly #unstopped = new Map<string, Unstopped[]>();
  // Each name's stops in the box still running, given to every copy of it the same way, so a copy added back by a
  // later edit waits for its old copy's (decision 24, as built; the PR review, 2026-11-18).
  readonly #pendingStops = new Map<string, Set<Promise<void>>>();
  #slots: Slot[];
  #answers: Answers | null | undefined; // null: they could not be read, and none were given in their place; undefined: not read yet
  #unreadable: string | undefined; // why, until it is said
  #started = false;
  #offered = new Map<string, { server: string; tool: string }>(); // each name the last offer gave, with its owner (choice 7)
  #waiters = new Set<() => void>();
  #stopping = new Set<Promise<void>>(); // the stops of servers a live edit removed, until each has stopped
  #prepared = new WeakMap<Tool, Prepared>();
  #ids = new WeakMap<Server, Map<number, number>>();
  #lastId = 0;
  // A writer's servers' lead's (writer()), whose trust they read and whose changes wake their waiters until stopAll.
  readonly #from: Servers | undefined;
  #unwatch: (() => void) | undefined;
  // The servers' forms (Task 12): the hooks they fire, which cli.tsx gives, and the window's questions, which the App binds.
  readonly forms: Forms;

  // `answers` makes the project's answers (answersFor), read only when a project's server needs one, since it throws on a
  // file it cannot read; that is caught here, and `unread` answers in its place: the ones the window's launch asked for
  // then, kept for that launch only (Task 9). `network` is the sandbox's: "none" when it is off. `lead` names the model
  // leading, which every error on the bus carries. `startMs` is a server's start limit, 30 s unless a test gives one.
  // `auth` keeps the remote servers' sign-ins, and `openBrowser` opens a sign-in's page, the system's browser unless a test
  // gives its own (Task 11); `headless` is -p, which cannot sign in, and says so of a server that needs it. `box`: the
  // session's box, needed with the sandbox on, given to every server then, its box servers started in it (8c-2a plan,
  // Tasks 4 and 6; decision 10): a host or remote copy needs it too, to try a failed in-box stop of its name again.
  // `settingsDir`: the folder a user's entry's headersHelper runs in, ~/.tachikoma unless a test gives its own (8c-2a
  // plan, Task 10).
  // `sites`: the entries in force with the network "sites" (8c-2b plan, Step 9), each remote server's requests then
  // going through a checked fetch of its own (sitesFetch.ts) against this computer's addresses, read here, at the
  // launch. `checked`: a test's own addresses, lookup, connect and certificates for those (decision 12), never set
  // otherwise. `from`: given by writer() alone, the lead's servers a writer's are made from.
  constructor(
    configs: ServerConfig[],
    opts: {
      root: string; env: NodeJS.ProcessEnv; bus: Bus; answers: () => Answers; unread?: Answers;
      network: "on" | "off" | "sites" | "none"; lead: () => string; startMs?: number;
      auth?: AuthStore; openBrowser?: (url: string) => void; headless?: boolean; box?: McpBox; settingsDir?: string;
      sites?: Site[]; checked?: Partial<Omit<SitesFetchOptions, "sites" | "refused">>; from?: Servers;
    },
  ) {
    this.#root = opts.root;
    this.#env = opts.env;
    this.#bus = opts.bus;
    this.#makeAnswers = opts.answers;
    this.#unread = opts.unread;
    if (opts.network !== "none" && !opts.box) throw new Error("Servers: the sandbox is on, but no box was given");
    this.#sandbox =
      opts.network === "none"
        ? null
        : opts.network === "sites"
          ? { kind: opts.box!.kind, network: "sites", sites: opts.sites ?? [] }
          : { kind: opts.box!.kind, network: opts.network };
    if (opts.network === "sites") {
      const sites = opts.sites ?? [];
      // This computer's own addresses, read at launch, as the proxy's are (design review's finding 4; sitesNet.ts).
      const own = Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((a) => a.address));
      const given = { own, ...opts.checked };
      this.#checked = (refused) => sitesFetch({ ...given, sites, refused });
    }
    this.#lead = opts.lead;
    this.#startMs = opts.startMs;
    this.#auth = opts.auth;
    this.#openBrowser = opts.openBrowser ?? openBrowser;
    this.#headless = opts.headless ?? false;
    this.#box = opts.box;
    this.#settingsDir = opts.settingsDir ?? settingsDir();
    // A writer's servers share the lead's forms, so their forms reach the window as the lead's do, and the lead's answers
    // as read, so each server started in the lead's box on a yes starts again (writer()).
    this.#from = opts.from;
    this.forms = opts.from?.forms ?? new Forms({ bus: this.#bus, headless: this.#headless, openBrowser: this.#openBrowser, lead: this.#lead });
    if (opts.from) {
      this.#answers = opts.from.#answers;
      this.#unwatch = opts.from.watch(() => this.#wake());
    }
    this.#slots = configs.map((c) => this.#slot(c));
  }

  // Release 12b plan, step 29 (choices 6 and 21; the design, section 3): a writer's own servers, in its container `box`
  // (its id, state and Docker; the lead's kind), with the lead's network and entries. Each box server the launch started
  // in the lead's box, whatever its state now (answers.md, answer 97), starts again in the writer's box at startAll,
  // working in its /work, the writer's copy, with all of its tools offered. Every other entry is lent (Slot.lent): a
  // host or remote server is the lead's own, offering its trusted read-only tools only, as a reader's view does; one
  // that never started stays as the lead's slot is. Trust is read from the lead's entries in force (trust). Their red
  // lines and grey lines go to `bus` (Tasks names the writer on the first and drops the second; answers 96 and 98).
  writer(box: Omit<McpBox, "kind">, bus: Bus): Servers {
    const s = this.#sandbox!; // a writer has a box only with the sandbox on
    return new Servers(this.#slots.map((slot) => slot.config), {
      root: this.#root, env: this.#env, bus, answers: this.#makeAnswers, network: s.network, lead: this.#lead,
      ...(s.network === "sites" && { sites: s.sites }), ...(this.#startMs !== undefined && { startMs: this.#startMs }),
      headless: this.#headless, box: { ...box, kind: s.kind }, settingsDir: this.#settingsDir, from: this,
    });
  }

  // Every server at once, in the background (design, "Starting and stopping servers"). The answers' line is said here, once
  // the bus has its listeners.
  startAll(): void {
    this.#started = true;
    this.#sayUnreadable();
    for (const slot of this.#slots) this.#begin(slot);
  }

  // True once none is starting; false when the signal stops the wait first, and those still starting say when they are
  // ready (design: "Esc sends it without the late ones, whose tools join when they are ready").
  ready(signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const check = () => {
        if (this.waitingFor().length) return;
        done();
        resolve(true);
      };
      const stop = () => {
        for (const slot of this.#slots) if (this.#state(slot).is === "starting") slot.late = true;
        done();
        resolve(false);
      };
      const done = () => {
        this.#waiters.delete(check);
        signal?.removeEventListener("abort", stop);
      };
      if (signal?.aborted) return stop();
      this.#waiters.add(check);
      signal?.addEventListener("abort", stop, { once: true });
      check();
    });
  }

  // Once the server `name` is no longer starting, or `signal` stops the wait: an mcp_tool hook at an event that can block
  // waits so for its server (release 8c plan, choice 21). Nothing is said of a server still starting after it.
  started(name: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        const slot = this.#slots.find((s) => s.config.name === name);
        if (!signal.aborted && slot && this.#state(slot).is === "starting") return;
        this.#waiters.delete(check);
        signal.removeEventListener("abort", check);
        resolve();
      };
      this.#waiters.add(check);
      signal.addEventListener("abort", check, { once: true });
      check();
    });
  }

  // The names still starting, escaped, for the waiting line (choice 25).
  waitingFor(): string[] {
    return this.#slots.filter((s) => this.#state(s).is === "starting").map((s) => visible(s.config.name));
  }

  // The tools a request carries (choice 9): every ready server's, each under its name in the table, which this offer
  // fixes for its owners (choice 7), defined when loaded upfront or named in `loaded`, else named (choices 37 and 42); a
  // loaded name its server no longer offers is not sent (choice 41). `trustedOnly`: a subagent's, only the tools trusted
  // as read-only.
  offer(opts: { loaded: ReadonlySet<string>; trustedOnly?: boolean }): Offer {
    const rows = this.#table();
    this.#offered = new Map(rows.map(({ offered: o }) => [o.spec.name, { server: o.server, tool: o.tool }]));
    const offer: Offer = { defined: [], named: [], notReady: [] };
    for (const row of rows) {
      // A writer's lent entry's tools are its trusted ones only, in every view (writer()).
      const lent = this.#slots.find((s) => s.config.name === row.offered.server)?.lent;
      const [o] = opts.trustedOnly || lent ? this.#trusted([row.offered]) : [row.offered];
      if (!o) continue;
      if (row.upfront) {
        offer.defined.push(o);
        continue;
      }
      const searched = { ...o, spec: { ...o.spec, description: row.searched } };
      if (opts.loaded.has(o.spec.name)) {
        offer.defined.push(searched);
        continue;
      }
      let named = offer.named.find((n) => n.server === o.server);
      if (!named) {
        const instructions = this.#slots.find((s) => s.config.name === o.server)?.instructions;
        offer.named.push((named = { server: o.server, ...(instructions && { instructions: cut(instructions, MAX_DESCRIPTION) }), tools: [] }));
      }
      named.tools.push(searched);
    }
    for (const slot of this.#slots) {
      const state = this.#state(slot);
      if (state.is === "starting" || state.is === "failed" || state.is === "needs sign-in") offer.notReady.push({ server: slot.config.name, state });
    }
    return offer;
  }

  // The server and the tool's own name the last offer gave a full name, for the screen (release 8c plan, Task 18; choice
  // 68); none for a name it did not give.
  owner(full: string): { server: string; tool: string } | undefined {
    return this.#offered.get(full);
  }

  // An offered tool against its server now (design, finding 4): "restarted" when its connection is not the one that offered
  // it, "stopped" when its server no longer runs, "changed" when its name now gives another tool or another definition, or
  // its server's entry was removed or changed to one that does not start.
  current(o: Offered): "same" | "changed" | "stopped" | "restarted" {
    const server = this.#slots.find((s) => s.config.name === o.server)?.server;
    if (!server) return "changed";
    if (this.#connectionOf(server) !== o.connection) return "restarted";
    if (server.state.is !== "ready") return "stopped";
    return this.#now(o) ? "same" : "changed";
  }

  // An offered tool on its server's connection now, for a call whose server was connected again (choices 13 and 33): the
  // same tool of the same server, in the view it was offered under, with the same definition, so the call runs on what
  // the model was shown; or "stopped" when that server is not running, "changed" otherwise, a server a live edit replaced
  // among them, as its entry is not the one shown (Task 6's spec and code reviews). It fixes no names, as the request's
  // offer did that. The spec stays the one shown, loaded upfront or through a search, as the definition is the same.
  rebind(o: Offered): { offered: Offered } | { reason: "changed" | "stopped" } {
    const server = this.#slots.find((s) => s.config.name === o.server)?.server;
    if (!server || ![...(this.#ids.get(server)?.values() ?? [])].includes(o.connection)) return { reason: "changed" };
    if (server.state.is !== "ready") return { reason: "stopped" };
    const now = this.#now(o);
    return now ? { offered: { ...now, spec: o.spec } } : { reason: "changed" };
  }

  // The tool `o` names as the table gives it now, when it is the same tool with the same definition, in `o`'s view.
  #now(o: Offered): Offered | undefined {
    const table = this.#table().map((row) => row.offered);
    const now = (o.trustedOnly ? this.#trusted(table) : table).find((n) => n.spec.name === o.spec.name);
    return now?.server === o.server && now.tool === o.tool && now.definition === o.definition ? now : undefined;
  }

  // A subagent's view: the tools trusted as read-only, each marked so (Task 7).
  #trusted(offered: Offered[]): Offered[] {
    return offered.filter((o) => this.trust(o.server, o.tool)).map((o) => ({ ...o, trustedOnly: true }));
  }

  // Read from the entry in force, which a live edit's set() replaces (choice 16). A project's entry never carries trust.
  // A writer's servers read the lead's entries in force, so a live edit reaches its copies too (writer()).
  trust(server: string, tool: string): boolean {
    if (this.#from) return this.#from.trust(server, tool);
    const config = this.#slots.find((s) => s.config.name === server)?.config;
    return config !== undefined && (config.trusted === "read-only" || config.trustedTools.includes(tool));
  }

  // A live edit: an entry whose place or entry changed is stopped and started again as a new Server, a new one started,
  // a removed one stopped; the others are untouched, their trust and alwaysLoad taken from the new config. A project's
  // entry as written counts too, as its answer holds it (choice 24): written another way, it is asked about again even
  // when the filled-in entry is the same. A user's is not compared, as it also holds the trust and alwaysLoad that change
  // in place. A stopped Server keeps the state it had, so it is forgotten, never read again. The names restarted, added
  // and removed are given back, for the live-edit line (Task 10, liveEdits.ts).
  set(configs: ServerConfig[]): { restarted: string[]; added: string[]; removed: string[] } {
    // Where it runs too, which `host` changes only with the sandbox on (8c-2a plan, Task 6).
    const key = (c: ServerConfig) =>
      JSON.stringify([c.where, c.entry, c.where === "project" ? c.written : "", placeOf(c, this.#sandbox)]);
    const old = new Map(this.#slots.map((s) => [s.config.name, s]));
    const before = new Set(old.keys());
    const now = new Set(configs.map((c) => c.name));
    const added: Slot[] = [];
    this.#slots = configs.map((config) => {
      const was = old.get(config.name);
      if (was && key(was.config) === key(config)) {
        old.delete(config.name);
        was.config = config;
        return was;
      }
      const slot = this.#slot(config);
      added.push(slot);
      return slot;
    });
    const gone = [...old.values()];
    const stopping = new Map(gone.map((slot) => [slot.config.name, slot.server?.stop()]));
    for (const stopped of stopping.values()) {
      if (!stopped) continue;
      this.#stopping.add(stopped);
      void stopped.then(() => this.#stopping.delete(stopped));
    }
    if (this.#started) {
      this.#sayUnreadable();
      // A restarted name's new server starts once its old one has stopped, as restart()'s does, so the two never run at
      // once, holding one lock file or port (the whole-release review); one replaced or forgotten meanwhile never starts.
      for (const slot of added) {
        const stopped = stopping.get(slot.config.name);
        if (stopped) void stopped.then(() => this.#slots.includes(slot) && this.#begin(slot));
        else this.#begin(slot);
      }
    }
    // Built again now, so a kept server's count and left-out lines follow the edit at once, a clash with a server
    // removed cleared among them (Task 10's quality review); the new servers, still starting, offer nothing yet.
    this.#table();
    this.#wake();
    const names = (slots: Slot[]) => slots.map((s) => s.config.name);
    return {
      restarted: names(added.filter((s) => before.has(s.config.name))),
      added: names(added.filter((s) => !before.has(s.config.name))),
      removed: names(gone.filter((s) => !now.has(s.config.name))),
    };
  }

  // For /mcp (Task 10): each server, its file, its state, its trust, and how many of its tools the table last offered.
  list(): { name: string; where: "user" | "project"; state: State; trusted: ServerConfig["trusted"]; trustedTools: string[]; tools: number }[] {
    return this.#slots.map((slot) => {
      const { name, where, trusted, trustedTools } = slot.config;
      return { name, where, state: this.#state(slot), trusted, trustedTools, tools: slot.offered ?? 0 };
    });
  }

  // /mcp's Show tools (Task 10; choice 27): the server's tools the table offers now, by their own names as the server
  // gives them, not their full mcp__ names (release 8c plan, Task 16; choice 66), in its order, and its left-out lines,
  // each without its "MCP server <name>: " place, as /hooks's left-out rows leave out theirs.
  tools(name: string): { names: string[]; leftOut: string[] } {
    const rows = this.#table();
    const place = `MCP server ${visible(name)}: `; // every left-out line starts so (#build)
    const said = [...(this.#slots.find((s) => s.config.name === name)?.said ?? [])];
    return {
      names: rows.filter((r) => r.offered.server === name).map((r) => r.offered.tool),
      leftOut: said.map((line) => line.slice(place.length)),
    };
  }

  // Called at every change of a server's state or of the servers in force, until the returned function is called: /mcp's
  // list redraws so (McpList.tsx; Task 10's review).
  watch(changed: () => void): () => void {
    const waiter = () => changed();
    this.#waiters.add(waiter);
    return () => this.#waiters.delete(waiter);
  }

  // /mcp's Reconnect (Task 10): the server stopped, then started again on the entry in force, its connection number
  // raised, so a call offered before is refused as restarted (design, finding 4); a failed start is said as at the launch.
  // A server never started (waiting for a yes, said no, off) has nothing to reconnect.
  async restart(name: string): Promise<void> {
    const slot = this.#slots.find((s) => s.config.name === name);
    const server = slot?.server;
    if (!slot || !server) return;
    await server.stop();
    if (slot.server !== server || !this.#slots.includes(slot)) return; // a live edit or the exit replaced it meanwhile
    const started = server.start();
    this.#wake(); // it is starting now
    await started;
    this.#changed(slot, server);
  }

  // /mcp's Reset my answer (Task 10; choice 24): whether a project's server has an answer for its entry as written, in
  // this launch's setup (8c-2a plan, Task 6), and its reset, a line in the project's answers, which throws when it
  // cannot be written. The server stays as it is until the next launch, which asks again.
  answered(name: string): boolean {
    const config = this.#slots.find((s) => s.config.name === name)?.config;
    if (config?.where !== "project") return false;
    return this.#readAnswers()?.get(config.name, config.written, answerSetup(config, this.#sandbox)) !== undefined;
  }
  reset(name: string): void {
    this.#readAnswers()?.reset(name);
  }

  // /mcp's Sign in (Task 11; choice 28): the server's sign-in, then the server connected again on its new tokens, as a
  // Reconnect is. True when signed in, false on a no; throws why it failed, and on Esc.
  async signIn(name: string, io: Omit<SignInIO, "openBrowser">): Promise<boolean> {
    const server = this.server(name);
    if (!server || !(await server.signIn({ ...io, openBrowser: this.#openBrowser }))) return false;
    await this.restart(name);
    return true;
  }
  // /mcp's Sign out: its tokens and client forgotten, then connected again, so it shows needs sign-in.
  async signOut(name: string): Promise<void> {
    await this.server(name)?.signOut();
    await this.restart(name);
  }
  // Whether a sign-in is kept for the server, so Sign out applies.
  signedIn(name: string): boolean {
    return this.server(name)?.signedIn ?? false;
  }

  // A server's connection, for Task 6's calls.
  server(name: string): Server | undefined {
    return this.#slots.find((s) => s.config.name === name)?.server;
  }

  // Whether `name` is a writer's own copy of a server, which /mcp does not list (writer(); answers.md, answer 95).
  ownCopy(name: string): boolean {
    return this.#from !== undefined && this.#slots.some((s) => s.config.name === name && !s.lent);
  }

  // A dropped remote server's one new connection (choices 13, 33), for Task 6's run: through here, not the Server's own,
  // as a Server tells nothing of how a reconnect ended, and a failed one is when its stop is said. Only a server stopped
  // with retry has one to try, so any other is answered false with nothing said (Task 5's code review); a caller while it
  // tries gets the same answer, as the Server's own callers do.
  reconnect(name: string): Promise<boolean> {
    const slot = this.#slots.find((s) => s.config.name === name);
    if (slot?.lent) return this.#from!.reconnect(name); // the lead's own server, its lines the lead's (writer())
    const server = slot?.server;
    if (!slot || !server) return Promise.resolve(false);
    if (slot.reconnecting) return slot.reconnecting;
    if (server.state.is !== "stopped" || !server.state.retry) return Promise.resolve(false);
    slot.reconnecting = server
      .reconnect()
      .then((connected) => {
        this.#changed(slot, server);
        return connected;
      })
      .finally(() => (slot.reconnecting = undefined));
    this.#wake(); // it is starting now, as restart's is
    return slot.reconnecting;
  }

  // At Tachikoma's exit: every server stopped (choice 3), all forgotten, and those a live edit removed waited for too,
  // as on Windows a running server holds the folder it works in (CI on PR #18's merge). A box server's `docker exec` is
  // ended at once, as removing the box ends the server (8c-2a plan, decision 6). A writer's servers stop their own copies
  // so, just before its box is removed, never a lent one, the lead's (writer(); release 12b plan, step 29).
  async stopAll(): Promise<void> {
    const slots = this.#slots;
    this.#slots = [];
    this.#unwatch?.();
    this.#wake();
    await Promise.all([...slots.map((s) => (s.lent ? undefined : s.server?.stop({ exit: true }))), ...this.#stopping]);
  }

  // A project's server starts only on the user's yes for its entry as written (choice 24; Task 9 asks), in this
  // launch's setup (8c-2a plan, Task 6; decision 11); with the box's network off only a box server starts, as one on
  // the user's machine would run with the web open (choice 3). Every copy gets the box with the sandbox on, so a host
  // or remote copy can try a failed in-box stop of its name again; only a box server runs in it (Server). A remote
  // entry's headersHelper that runs (helperRuns) does so in the settings folder for the user's entry, and in the
  // project's for a project's (8c-2a plan, Task 10).
  // A writer's servers (writer()) start again only the box servers the lead's started, and lend every other entry.
  #slot(config: ServerConfig): Slot {
    const slot: Slot = { config, said: new Set() };
    const lead = this.#from && this.#from.#slots.find((s) => s.config.name === config.name);
    if (lead && !(lead.server && placeOf(config, this.#sandbox) === "box")) {
      return { ...slot, lent: true, ...(lead.server ? { server: lead.server } : { fixed: lead.fixed! }) };
    }
    // With the reason /mcp says, none when the box's network is off (8c-2b plan, Step 9).
    const off = offReason(config, this.#sandbox);
    if (off !== undefined) return { ...slot, fixed: off === NETWORK_OFF ? { is: "off" } : { is: "off", reason: off } };
    if (config.where === "project") {
      const yes = this.#readAnswers()?.get(config.name, config.written, answerSetup(config, this.#sandbox));
      if (yes === undefined) return { ...slot, fixed: { is: "waiting for your yes" } };
      if (!yes) return { ...slot, fixed: { is: "you said no" } };
    }
    let unstopped = this.#unstopped.get(config.name);
    if (!unstopped) this.#unstopped.set(config.name, (unstopped = []));
    let pendingStops = this.#pendingStops.get(config.name);
    if (!pendingStops) this.#pendingStops.set(config.name, (pendingStops = new Set()));
    const server = new Server(config, {
      root: this.#root, env: this.#env, auth: this.#auth, startMs: this.#startMs, onChange: () => this.#changed(slot, server),
      onForm: (form, ctx) => this.forms.answer(slot.config.name, form, ctx),
      ...(this.#sandbox && { box: this.#box! }), unstopped, pendingStops,
      ...(helperRuns(config, this.#sandbox) && {
        helper: { cwd: config.where === "user" ? this.#settingsDir : this.#root, project: config.where === "project" },
      }),
      ...(this.#checked && config.entry.kind !== "stdio" && { checked: this.#checked }),
    });
    slot.server = server;
    return slot;
  }

  // Answers that cannot be read leave every project server unanswered, asked about again (the user approved these words,
  // 2026-11-10).
  #readAnswers(): Answers | null {
    if (this.#answers === undefined) {
      try {
        this.#answers = this.#makeAnswers();
      } catch (err) {
        this.#answers = this.#unread ?? null;
        this.#unreadable = visible(errorText(err), { tabs: true });
      }
    }
    return this.#answers;
  }

  #sayUnreadable(): void {
    if (this.#unreadable === undefined) return;
    this.#fail("MCP answers", `MCP answers for this project could not be read (${this.#unreadable}), so its servers are asked about again.`);
    this.#unreadable = undefined;
  }

  // A remote entry's headersHelper that does not run, a project's with the sandbox on, is said once for the slot as it
  // starts: a Reconnect starts no new slot, and a live edit's restart does (8c-2a plan, Task 10; choice 9).
  #begin(slot: Slot): void {
    const server = slot.server;
    if (!server || slot.lent) return; // a lent one is the lead's, started there
    const { config } = slot;
    const helper = config.entry.kind !== "stdio" && config.entry.headersHelper !== undefined;
    if (helper && !helperRuns(config, this.#sandbox)) {
      const line = `${visible(config.name)}: its headersHelper was not run, ` +
        "as it comes from the project and the sandbox is on.";
      this.#bus.emit("mcp-note", line);
    }
    void server.start().then(() => this.#changed(slot, server));
  }

  // A server started, failed, changed its list or stopped. One replaced or forgotten by set() or stopAll() is not read.
  #changed(slot: Slot, server: Server): void {
    if (slot.server !== server || !this.#slots.includes(slot)) return;
    const name = visible(slot.config.name);
    const state = server.state;
    const { rows, fresh } = this.#build();
    if (state.is === "failed") this.#fail(`MCP server ${name}`, `MCP server ${name} failed to start: ${visible(state.reason, { tabs: true })}`);
    // A dropped remote server is tried again at its next call (choices 13, 33), so its drop says nothing; its stop is said
    // when that new connection fails, with its reason (the user's choice, plan commit 25eca39, "A server stopped").
    else if (state.is === "stopped" && !state.retry && slot.stopSaid !== server.connection) {
      slot.stopSaid = server.connection;
      // A writer's own copy is not in /mcp, so its line ends at the reason (answers.md, answer 95); only its own copies
      // come here, as a lent server's changes are the lead's.
      const reason = visible(state.reason, { tabs: true });
      this.#fail(`MCP server ${name}`, this.#from ? `MCP server ${name} stopped: ${reason}.` : `MCP server ${name} stopped: ${reason}; reconnect it from /mcp.`);
    } else if (state.is === "ready" && slot.late) {
      const n = rows.filter((r) => r.offered.server === slot.config.name).length;
      this.#bus.emit("mcp-note", `MCP server ${name} is ready: ${n} ${n === 1 ? "tool" : "tools"}.`);
    } else if (state.is === "needs sign-in" && this.#headless) {
      // -p never signs in (Task 11); the window needs no line, as /mcp shows it.
      this.#bus.emit("mcp-note", `MCP server ${name} needs sign-in, which -p cannot do; sign in from /mcp in the window.`);
    }
    if (state.is !== "starting") slot.late = false;
    this.#note(fresh);
    this.#wake();
  }

  // The table now, its new left-out lines said.
  #table(): Row[] {
    const { rows, fresh } = this.#build();
    this.#note(fresh);
    return rows;
  }

  // The table of names, rebuilt from every ready server's list (choice 7), and the last list of a remote one whose
  // connection dropped and has its one new connection to come, which its next call makes at the start of its run (choices
  // 13 and 33), so the model still sees its tools; current() calls them stopped until then. One stopped for good, or
  // failed, offers none. `mcp__<safe server>__<safe tool>`, each name with one owner, given first to the owner the last
  // offer gave it while that tool is still offered, then in the order the configs are given and each list's order; a
  // later tool with a name in force is left out (design, finding 2).
  // Schemas are flattened or left out before a name is given (choice 36). `fresh`: the left-out lines of each ready server
  // that it had not said; one not ready keeps what it said (Slot.said). A tool is loaded upfront when its server's entry
  // has alwaysLoad, or the tool's own _meta["anthropic/alwaysLoad"] is true (choice 42).
  #build(): { rows: Row[]; fresh: string[] } {
    const lines = new Map<Slot, string[]>(); // each ready server's left-out lines, by the server whose tool is left out
    const candidates: { slot: Slot; server: Server; tool: Tool; full: string; prepared: Extract<Prepared, { schema: unknown }>; who: string }[] = [];
    for (const slot of this.#slots) {
      const server = slot.server;
      const state = server?.state;
      if (state?.is === "ready") {
        slot.last = state.tools;
        slot.instructions = server!.instructions;
      }
      const tools = state?.is === "ready" ? state.tools : state?.is === "stopped" && state.retry ? slot.last : undefined;
      if (!server || !tools) continue;
      const own: string[] = [];
      lines.set(slot, own);
      for (const tool of tools) {
        const who = `MCP server ${visible(slot.config.name)}: "${visible(tool.name, { tabs: true })}" was left out: `;
        const prepared = this.#prepare(tool);
        if ("reason" in prepared) {
          own.push(`${who}its input schema ${prepared.reason}`);
          continue;
        }
        const full = `mcp__${slot.config.safe}__${tool.name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
        if (full.length > MAX_NAME) own.push(`${who}its name ${full} is ${full.length} characters, over the ${MAX_NAME} every provider takes`);
        else candidates.push({ slot, server, tool, full, prepared, who });
      }
    }
    const owners = new Map<string, (typeof candidates)[number]>();
    for (const c of candidates) {
      const was = this.#offered.get(c.full);
      if (!owners.has(c.full) && was?.server === c.slot.config.name && was.tool === c.tool.name) owners.set(c.full, c);
    }
    for (const c of candidates) {
      const owner = owners.get(c.full);
      if (!owner) owners.set(c.full, c);
      else if (owner !== c) {
        lines.get(c.slot)!.push(`${c.who}its name ${c.full} is already ${visible(owner.slot.config.name)}'s "${visible(owner.tool.name, { tabs: true })}"`);
      }
    }
    const rows = candidates
      .filter((c) => owners.get(c.full) === c)
      .map((c): Row => {
        // Each cut is made from the whole text (choices 8 and 39).
        const text = describe(c.tool, c.prepared.sentence);
        const upfront = cut(text, MAX_DESCRIPTION);
        const offered = {
          spec: { name: c.full, description: upfront, inputSchema: c.prepared.schema },
          server: c.slot.config.name,
          tool: c.tool.name,
          connection: this.#connectionOf(c.server),
          // The server's whole description and its own schema, never a cut view (choice 8).
          definition: JSON.stringify({ description: c.tool.description, inputSchema: c.tool.inputSchema }),
          forJudge: upfront,
          forNote: c.tool.description ?? "",
          ...(placeOf(c.slot.config, this.#sandbox) === "box" && { boxNetwork: this.#sandbox!.network }),
        };
        return { offered, searched: cut(text, MAX_SEARCHED), upfront: c.slot.config.alwaysLoad || c.tool._meta?.["anthropic/alwaysLoad"] === true };
      });
    for (const slot of this.#slots) slot.offered = rows.filter((r) => r.offered.server === slot.config.name).length;
    const fresh: string[] = [];
    for (const [slot, own] of lines) {
      fresh.push(...new Set(own.filter((l) => !slot.said.has(l))));
      slot.said = new Set(own);
    }
    return { rows, fresh };
  }

  // Each list's tools are kept until the list changes, so each schema is checked once.
  #prepare(tool: Tool): Prepared {
    let prepared = this.#prepared.get(tool);
    if (!prepared) this.#prepared.set(tool, (prepared = prepare(tool.inputSchema)));
    return prepared;
  }

  #connectionOf(server: Server): number {
    let ids = this.#ids.get(server);
    if (!ids) this.#ids.set(server, (ids = new Map()));
    let id = ids.get(server.connection);
    if (id === undefined) ids.set(server.connection, (id = ++this.#lastId));
    return id;
  }

  #state(slot: Slot): State {
    return slot.server?.state ?? slot.fixed!;
  }

  #fail(attempted: string, message: string): void {
    this.#bus.emit("error", { kind: "mcp", attempted, message, lead: this.#lead() });
  }

  #note(lines: string[]): void {
    for (const line of lines) this.#bus.emit("mcp-note", line);
  }

  #wake(): void {
    for (const waiter of [...this.#waiters]) waiter();
  }
}

// The sentence a flattened anyOf or oneOf puts before the server's description, then that text, whole: each view cuts it.
function describe(tool: Tool, sentence: string | undefined): string {
  const text = tool.description ?? "";
  return sentence ? (text ? `${sentence} ${text}` : sentence) : text;
}

// At most `max` UTF-16 code units, one fewer when the last would be the first half of a pair (a high surrogate, D800 to
// DBFF in the Unicode Standard, "Surrogates Area"), as an emoji is: half a pair is not valid text, and a provider may
// refuse the whole request for it (Task 5's code review).
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const names = (v: unknown): v is string[] => Array.isArray(v) && v.every((n) => typeof n === "string");
// An object schema: of type "object" where a type is given, its properties an object and its required a list of names.
const objectSchema = (v: unknown): v is Record<string, unknown> & { properties?: Record<string, unknown>; required?: string[] } =>
  isObject(v) &&
  (v.type === undefined || v.type === "object") &&
  (v.properties === undefined || isObject(v.properties)) &&
  (v.required === undefined || names(v.required));

const NOT_OBJECT = { reason: "is not an object schema" };

// Choice 36, as Claude Code's MCP page says ("Tool input schemas with a root-level combinator", "Tools with invalid input
// schemas"): a root-level anyOf, oneOf or allOf is flattened into one object schema, the branches' properties merged, the
// first of a name kept; allOf keeps every branch's required, anyOf and oneOf none, and a sentence says which go together.
// Then the schema must be an object schema, its top-level property names ones the providers take, and compile in the
// library's checker, or the tool is left out.
function prepare(input: Tool["inputSchema"]): Prepared {
  const { anyOf, oneOf, allOf, ...root } = input as Record<string, unknown>;
  let schema: Record<string, unknown> = input;
  let sentence: string | undefined;
  if (anyOf !== undefined || oneOf !== undefined || allOf !== undefined) {
    if (!objectSchema(root)) return NOT_OBJECT;
    const properties = new Map(Object.entries(root.properties ?? {}));
    const required = [...(root.required ?? [])];
    const sets: string[][] = [];
    for (const [combinator, branches] of [["allOf", allOf], ["anyOf", anyOf], ["oneOf", oneOf]] as const) {
      if (branches === undefined) continue;
      if (!Array.isArray(branches) || !branches.every(objectSchema)) return NOT_OBJECT;
      for (const branch of branches) {
        for (const [p, s] of Object.entries(branch.properties ?? {})) if (!properties.has(p)) properties.set(p, s);
        if (combinator === "allOf") required.push(...(branch.required ?? []));
        else sets.push(branch.required ?? []);
      }
    }
    const { required: _, ...rest } = root;
    const needed = [...new Set(required)];
    schema = { ...rest, type: "object", ...(needed.length ? { required: needed } : {}), properties: Object.fromEntries(properties) };
    // A sentence whose every set is "(none needed)" tells the model nothing, so there is none (Task 5's code review).
    if (sets.some((set) => set.length)) {
      const said = sets.map((set) => (set.length ? set.join(", ") : "(none needed)"));
      const list = said.length > 1 ? `${said.slice(0, -1).join("; ")}; or ${said.at(-1)}` : said[0];
      sentence = `This tool takes one of these sets of parameters: ${list}.`;
    }
  }
  if (!objectSchema(schema) || schema.type !== "object") return NOT_OBJECT;
  const bad = Object.keys(schema.properties ?? {}).find((p) => !PROPERTY.test(p));
  if (bad !== undefined) {
    return { reason: `has the property name "${visible(bad, { tabs: true })}", which providers do not take (1 to 64 letters, digits, "_", "." or "-")` };
  }
  // The library's own JSON Schema checker (choice 36), a new one for each schema: one checker keeps every schema it
  // compiled, by its $id, so a broken schema reusing an earlier one's $id would pass, and a long session's list changes
  // would pile up. A new one costs little: 180 schemas took 83 ms on this machine (measured 2026-11-10, Task 5's review),
  // once per list, as each list's checks are kept until it changes. Checker keeps its warnings off the console.
  try {
    new Checker().getValidator(schema as Parameters<Checker["getValidator"]>[0]);
  } catch (err) {
    return { reason: `could not be read (${visible(errorText(err), { tabs: true })})` };
  }
  return { schema, ...(sentence && { sentence }) };
}
