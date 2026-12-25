import { describe, expect, it, vi } from "vitest";
import { Budget } from "../../src/core/budget.js";
import { inLoop, type LoopContext, loopNow } from "../../src/core/loopContext.js";
import { Ledger } from "../../src/core/loopLedger.js";
import type { Fns } from "../../src/tui/App.js";
import { Foreground } from "../../src/tui/app/foreground.js";
import { queue, type Sent } from "../../src/tui/app/queue.js";
import type { UI } from "../../src/tui/app/state.js";
import { now, phaseInputs } from "../../src/tui/phase.js";
import type { Draft } from "../../src/tui/pictures.js";

// /resume's list, with one session to pick; nothing is read from the disk.
vi.mock("../../src/core/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/sessions.js")>()),
  listSessions: () => [{ id: "s2" }],
}));

// The owner of the window's foreground (release 13a plan, part 2c, its D18 and piece 3b), over the window's own queue
// (queue.ts) and a stand-in for the rest of it: only what these cases read is there.
const words = (text: string): Draft => ({ text, spans: [] });
const done: Sent = { is: "ended", ended: undefined, stopped: false };
const ref = <T>(current: T) => ({ current });

function windowed() {
  const working = ref(false);
  const refs = {
    ended: ref(false), leaving: ref(false), showing: ref<unknown>(null), printed: ref<unknown>(null),
    drawn: ref({ picker: false, question: false }), listOpen: ref(false), questions: ref<unknown[]>([]), detail: ref(null),
    search: ref<unknown>(null), queue: ref<Draft[]>([]), rewinding: ref(false),
  };
  const foreground = new Foreground(refs);
  const phaseRefs = { ...refs, working: { get current() { return working.current || foreground.atWork; } } }; // as state.ts has it
  const is = { answers: false, refused: false }; // background answers wait; a limit would refuse a new turn
  const session = {
    id: "s1", prompts: ["one"], transcript: { failed: null }, lead: { id: "fake:a" },
    freshSystem: vi.fn(async () => ({ files: [] })), ends: () => false, end: vi.fn(async () => {}),
    load: vi.fn(), start: vi.fn(), instructionsLoaded: vi.fn(),
  };
  const opened = { conversation: { messages: [] }, release: vi.fn(), lines: [], interrupted: [], shown: vi.fn() };
  const saved = { dir: "", fresh: () => opened, branch: () => opened, resume: vi.fn((): object => opened), switched: vi.fn() };
  const tasks = {
    all: [], wakes: () => is.answers, get: (id: string) => (id === "t3" ? { id } : undefined), take: () => [],
    forgetFinished: () => {}, answering: () => [],
  };
  const ui = {
    ...refs, working, foreground, happening: () => now(phaseInputs(phaseRefs)), session, saved, tasks,
    abort: ref<AbortController | null>(null), waiting: ref<{ lead?: string; screen?: "full" | "classic" }>({}),
    offers: ref<unknown[]>([]), owner: { busy: false }, view: ref<unknown>(null), command: ref(false), fullNow: ref(false),
    budget: { controller: { turnRefusal: () => (is.refused ? "requests" : undefined) } },
    calls: ref([]), summary: ref(null), todos: ref({}), answered: ref(new Map()), stats: {}, run: { options: {} },
    frame: ref({ columns: 100 }), setSessions: vi.fn(), rerender: () => {},
  };
  const fns = {} as Fns;
  Object.assign(fns, queue(ui as unknown as UI, fns), { say: vi.fn(), fileLead: vi.fn(() => false) });
  const perform = fns.perform;
  const sent = vi.fn(async (_d: Draft, _answers?: boolean): Promise<Sent> => done);
  fns.perform = sent; // what is sent is only noted, but for the cases that run a command
  return { ui, fns, foreground, is, session, saved, sent, perform, queue: refs.queue };
}
type Window = ReturnType<typeof windowed>;
// A promise and what settles it.
function held<T = void>() {
  let go!: (value: T) => void;
  const until = new Promise<T>((r) => (go = r));
  return { until, go };
}

describe("what goes next, asked by the holder", () => {
  it("is nothing while nothing waits", () => {
    expect(windowed().fns.goesNext()).toBe("nothing");
  });

  it("is the messages at the queue's front as one, taken only as they are sent, or a command alone", async () => {
    const w = windowed();
    w.queue.current = ["one", "two", "/tasks", "three"].map(words);
    for (const [text, left] of [["one\n\ntwo", 2], ["/tasks", 1], ["three", 0]] as const) {
      const before = [...w.queue.current];
      const next = w.fns.goesNext();
      if (typeof next !== "object") throw new Error(next);
      expect([next.users, w.queue.current]).toEqual([true, before]);
      const sending = next.send(new AbortController().signal);
      expect(w.queue.current).toHaveLength(left);
      expect(await sending).toEqual({ ended: undefined, stopped: false });
      expect(w.sent.mock.lastCall).toEqual([words(text), false]);
    }
    expect([w.fns.goesNext(), w.sent.mock.calls.length]).toEqual(["nothing", 3]);
  });

  it("sends nothing twice when the queue went back into the prompt box after the look", async () => {
    const w = windowed();
    w.queue.current = [words("one")];
    const next = w.fns.goesNext();
    w.queue.current = [];
    if (typeof next === "object") await next.send(new AbortController().signal);
    expect(w.sent.mock.lastCall).toEqual([words(""), false]); // which sends nothing (perform)
  });

  it("is the background answers first, which are not the user's, unless a limit would refuse their turn", async () => {
    const w = windowed();
    w.is.answers = true;
    w.queue.current = [words("one")];
    const next = w.fns.goesNext();
    if (typeof next !== "object") throw new Error(next);
    expect(next.users).toBe(false);
    await next.send(new AbortController().signal);
    expect([w.sent.mock.lastCall, w.queue.current]).toEqual([[words(""), true], [words("one")]]);
    w.is.refused = true;
    expect(w.fns.goesNext()).toMatchObject({ users: true });
    w.queue.current = [];
    expect(w.fns.goesNext()).toBe("nothing");
  });

  const HELD: [string, (w: Window) => void][] = [
    ["a question is open", (w) => w.ui.questions.current.push({})],
    ["a list is open", (w) => (w.ui.listOpen.current = true)],
    ["/rewind's flow is under way", (w) => (w.ui.rewinding.current = true)],
    ["a merge question's changes are shown", (w) => (w.ui.showing.current = {})],
    ["other work of the window's goes on", (w) => (w.ui.working.current = true)],
    ["the printed view is out and /resume comes first", (w) => {
      w.ui.printed.current = {};
      w.queue.current.unshift(words("/resume"));
    }],
    ["the printed view is out and a record to open comes first", (w) => {
      w.ui.printed.current = {};
      w.ui.fullNow.current = true;
      w.queue.current.unshift(words("/tasks t3"));
    }],
    ["the terminal is handed over and /screen comes first", (w) => {
      w.ui.owner.busy = true;
      w.queue.current.unshift(words("/screen"));
    }],
  ];
  it.each(HELD)("is held while %s", (_name, now) => {
    const w = windowed();
    w.queue.current = [words("one")];
    now(w);
    expect(w.fns.goesNext()).toBe("held");
  });

  it("is a message all the same while the view is printed out or the terminal handed over", () => {
    const w = windowed();
    w.queue.current = [words("one")];
    w.ui.printed.current = {};
    w.ui.owner.busy = true;
    expect(w.fns.goesNext()).toMatchObject({ users: true });
  });

  it("is that the window is closing, whatever waits or is open", () => {
    for (const how of ["leaving", "ended"] as const) {
      const w = windowed();
      w.queue.current = [words("one")];
      w.ui.listOpen.current = true;
      w.ui[how].current = true;
      expect(w.fns.goesNext()).toBe("closing");
    }
  });

  // The holder's check and its wait: the window works then for the keys, not for what goes next (D18's first rule).
  it("is not held by the holder's own work", () => {
    const w = windowed();
    w.foreground.atWork = true;
    expect([w.ui.happening().working, w.fns.goesNext()]).toEqual([true, "nothing"]);
    w.queue.current = [words("one")];
    expect(w.fns.goesNext()).toMatchObject({ users: true });
  });

  it("leaves an offer of a skill, and a lead and a screen the settings file set, where they wait", () => {
    const w = windowed();
    const offer = { live: () => true };
    w.ui.offers.current = [offer];
    w.ui.waiting.current = { lead: "fake:b", screen: "full" };
    expect(w.fns.goesNext()).toBe("nothing");
    expect([w.ui.offers.current, w.ui.waiting.current]).toEqual([[offer], { lead: "fake:b", screen: "full" }]);
    expect(w.fns.fileLead).not.toHaveBeenCalled();
  });

  it("is a look, which wakes nobody", () => {
    const w = windowed();
    const wake = vi.fn();
    w.foreground.listen(wake);
    for (const d of [[], [words("one")]]) {
      w.queue.current = d;
      w.fns.goesNext();
    }
    expect(wake).not.toHaveBeenCalled();
  });

  it("tells how each went as the loop reads it", async () => {
    const w = windowed();
    const error = new Error("x");
    const went = async (s: Sent) => {
      w.queue.current = [words("one")];
      w.sent.mockResolvedValueOnce(s);
      const next = w.fns.goesNext();
      return typeof next === "object" ? next.send(new AbortController().signal) : next;
    };
    expect(await went({ is: "list" })).toBe("list");
    expect(await went({ is: "threw", error })).toEqual({ threw: error });
    expect(await went({ is: "ended", ended: { blocked: "no" }, stopped: true })).toEqual({ ended: { blocked: "no" }, stopped: true });
  });

  it("is stopped by the holder through the stop its work has at that moment, and not once it is over", async () => {
    const w = windowed();
    w.queue.current = [words("/new-skill")];
    const stop = new AbortController();
    const sending = held<Sent>();
    w.sent.mockReturnValueOnce(sending.until);
    const next = w.fns.goesNext();
    if (typeof next !== "object") throw new Error(next);
    const first = (w.ui.abort.current = new AbortController());
    const going = next.send(stop.signal);
    const second = (w.ui.abort.current = new AbortController()); // a command's own, made on the way
    stop.abort();
    expect([first.signal.aborted, second.signal.aborted]).toEqual([false, true]);
    sending.go(done);
    await going;
    w.queue.current = [words("two")];
    const later = new AbortController();
    const other = w.fns.goesNext();
    if (typeof other === "object") await other.send(later.signal);
    const third = (w.ui.abort.current = new AbortController());
    later.abort();
    expect(third.signal.aborted).toBe(false);
  });

  it("is sent outside the loop's context, whatever the holder is in", async () => {
    const w = windowed();
    w.queue.current = [words("one")];
    const ledger = new Ledger({ add: () => {}, time: () => 0, stop: () => {}, limits: () => ({}) });
    const context: LoopContext = { kind: "until", ledger, budget: new Budget() };
    const where: unknown[] = [];
    w.sent.mockImplementationOnce(async () => {
      where.push(loopNow());
      return done;
    });
    await inLoop(context, async () => {
      const next = w.fns.goesNext();
      if (typeof next === "object") await next.send(new AbortController().signal);
      where.push(loopNow());
    });
    expect(where).toEqual([undefined, context]);
  });
});

describe("holding the foreground", () => {
  it("holds the queue, and a lead the settings file set, back; ordinary dispatch takes them after it", async () => {
    const w = windowed();
    const over = held();
    const holding = w.foreground.hold(() => over.until, w.fns.next);
    expect(w.foreground.held).toBe(true);
    w.queue.current = [words("one")];
    w.ui.waiting.current = { lead: "fake:b" };
    w.fns.next();
    expect([w.sent.mock.calls, w.ui.waiting.current, w.queue.current]).toEqual([[], { lead: "fake:b" }, [words("one")]]);
    over.go();
    await holding;
    expect(w.fns.fileLead).toHaveBeenCalledExactlyOnceWith("fake:b");
    expect(w.sent.mock.calls).toEqual([[words("one"), false]]);
  });

  const broken = new Error("it broke");
  const ENDINGS: [string, () => Promise<string> | undefined, unknown][] = [
    ["it ends", async () => "done", "done"],
    ["it refuses to start", () => undefined, undefined],
    ["it fails", async () => Promise.reject(broken), broken],
    ["it throws at once", () => { throw broken; }, broken],
  ];
  it.each(ENDINGS)("is given back when %s, and the ordinary queue started once", async (_name, work, gives) => {
    const { foreground } = windowed();
    const after = vi.fn(() => expect([foreground.held, foreground.atWork]).toEqual([false, false]));
    const holding = foreground.hold(() => {
      foreground.atWork = true; // left on, as by work that broke
      return work();
    }, after);
    expect(await holding.catch((err: unknown) => err)).toBe(gives);
    expect(after).toHaveBeenCalledTimes(1);
    expect(await foreground.hold(async () => "again", after)).toBe("again");
  });

  it("has one holder at a time, which a second one leaves alone", async () => {
    const { foreground } = windowed();
    const over = held();
    const after = vi.fn();
    const first = foreground.hold(() => over.until, after);
    const work = vi.fn();
    await expect(foreground.hold(work, after)).rejects.toThrow("The foreground is held already");
    expect([foreground.held, work.mock.calls, after.mock.calls]).toEqual([true, [], []]);
    over.go();
    await first;
    expect([foreground.held, after.mock.calls.length]).toEqual([false, 1]);
  });

  it("wakes everyone who listens, held or not, until each stops listening", async () => {
    const w = windowed();
    const wakes = [vi.fn(), vi.fn()];
    const off = wakes.map((f) => w.foreground.listen(f));
    w.fns.next();
    const over = held();
    const holding = w.foreground.hold(() => over.until, () => {});
    w.fns.next();
    off[0]!();
    w.fns.next();
    expect(wakes.map((f) => f.mock.calls.length)).toEqual([2, 3]);
    over.go();
    await holding;
  });
});

// From the start of each to the true end of its work, through the window's own functions.
describe("the conversation is being changed", () => {
  it.each(["/clear", "/branch"])("from %s's acceptance to the end of its work", async (command) => {
    const w = windowed();
    const end = held();
    w.session.end.mockReturnValueOnce(end.until);
    expect(w.foreground.changing).toBe(false);
    const sending = w.perform(words(command));
    expect(w.foreground.changing).toBe(true);
    await vi.waitFor(() => expect(w.session.end).toHaveBeenCalled());
    expect(w.foreground.changing).toBe(true);
    end.go();
    await sending;
    expect([w.session.start.mock.calls.length, w.foreground.changing]).toEqual([1, false]);
  });

  it("no longer once /clear's work has failed, and not at all when it was refused", async () => {
    const w = windowed();
    w.session.freshSystem.mockRejectedValueOnce(new Error("no"));
    expect(await w.perform(words("/clear"))).toMatchObject({ is: "threw" });
    expect(w.foreground.changing).toBe(false);
    w.fns.stillRunning = () => ({ text: "t1 still running" });
    const seen: boolean[] = [];
    w.fns.say = () => void seen.push(w.foreground.changing);
    await w.perform(words("/clear"));
    expect([seen, w.session.freshSystem.mock.calls.length]).toEqual([[false], 1]);
  });

  const opening = async () => {
    const w = windowed();
    expect(await w.perform(words("/resume"))).toEqual({ is: "list" });
    expect([w.ui.listOpen.current, w.foreground.changing]).toEqual([true, true]);
    return w;
  };
  it("from /resume's list to the end of the pick's work, after the list has closed, or of its failure", async () => {
    const w = await opening();
    const end = held();
    w.session.end.mockReturnValueOnce(end.until);
    const wake = vi.fn(() => expect(w.foreground.changing).toBe(false));
    const picking = w.fns.pickSession("s2");
    await vi.waitFor(() => expect(w.session.end).toHaveBeenCalled());
    expect([w.ui.listOpen.current, w.foreground.changing]).toEqual([false, true]);
    w.foreground.listen(wake);
    end.go();
    await picking;
    expect([w.foreground.changing, wake.mock.calls.length]).toEqual([false, 1]);
    const bad = await opening();
    bad.saved.resume.mockImplementationOnce(() => { throw new Error("no"); });
    await bad.fns.pickSession("s2");
    expect(bad.foreground.changing).toBe(false);
  });

  it("from /resume's list to its cancelling", async () => {
    const w = await opening();
    const wake = vi.fn(() => expect(w.foreground.changing).toBe(false));
    w.foreground.listen(wake);
    w.fns.closeSessions();
    expect([w.foreground.changing, wake.mock.calls.length]).toEqual([false, 1]);
  });

  it("while /rewind's mark is set, and until the last of two at once has ended", () => {
    const w = windowed();
    w.ui.rewinding.current = true;
    expect(w.foreground.changing).toBe(true);
    w.ui.rewinding.current = false;
    expect(w.foreground.changing).toBe(false);
    // One read of the terminal can bring /resume and /clear together.
    w.foreground.changes.add("/resume").add("/clear");
    w.foreground.changes.delete("/clear");
    expect(w.foreground.changing).toBe(true);
  });
});
