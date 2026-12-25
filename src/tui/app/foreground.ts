import type { TurnSent } from "./loop.js";
import type { Sent } from "./queue.js";

// The one owner of the window's foreground (release 13a plan, part 2c, its D18), which outlives every drawing and is asked
// by every door in place of guards of their own: whether a loop holds the foreground, whether the conversation is being
// changed, and whether the window is closing, each read as it is now. What goes next is worked out where the queue is
// (queue.ts, goesNext).
export class Foreground {
  // The holder's own work between its turns, its check or its wait: work for the keys, so that they reach its stop
  // (state.ts, phaseRefs), but nothing that holds what goes next back.
  atWork = false;
  // The commands changing the conversation, each from its acceptance, or /resume's from its list's opening, to the end of
  // its work (queue.ts). By name, as one read of the terminal can bring two that go on together.
  readonly changes = new Set<string>();
  #over: Promise<void> | undefined;
  readonly #listening = new Set<() => void>();

  constructor(private readonly window: Record<"ended" | "leaving" | "rewinding", { readonly current: boolean }>) {}

  get held(): boolean {
    return this.#over !== undefined;
  }

  // Settled once the holder's work has ended and the foreground is given back; undefined with no holder.
  get over(): Promise<void> | undefined {
    return this.#over;
  }

  // /rewind's flow is known by its own mark (rewind.ts).
  get changing(): boolean {
    return this.changes.size > 0 || this.window.rewinding.current;
  }

  get closing(): boolean {
    return this.window.leaving.current || this.window.ended.current;
  }

  // Holds the foreground from this call to the end of `work`, or until it throws or gives undefined, having refused to
  // start; then `after`, once, which starts the ordinary queue.
  async hold<T>(work: () => Promise<T> | undefined, after: () => void): Promise<T | undefined> {
    if (this.held) throw new Error("The foreground is held already");
    let given!: () => void;
    this.#over = new Promise((resolve) => (given = resolve));
    try {
      return await work();
    } finally {
      this.#over = undefined;
      this.atWork = false;
      given();
      after();
    }
  }

  // Has `wake` called at each change that may matter to a loop (wake, below), until the function it gives is called.
  listen(wake: () => void): () => void {
    this.#listening.add(wake);
    return () => void this.#listening.delete(wake);
  }

  // Called where something was put in the queue (promptKeys.ts), wherever the ordinary queue would go on (queue.ts, next):
  // a task's change, a closed list, an answered question, the terminal handed back, a command's end; and as the window
  // closes. One too many does no harm.
  wake(): void {
    for (const wake of [...this.#listening]) wake();
  }
}

// How something sent through the window went, as the loop reads it (loop.ts): the one place the two are matched.
export const turnSent = (s: Sent): TurnSent =>
  s.is === "list" ? "list" : s.is === "threw" ? { threw: s.error } : { ended: s.ended, stopped: s.stopped };
