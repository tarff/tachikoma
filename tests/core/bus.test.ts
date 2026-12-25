import { describe, expect, it } from "vitest";
import { Bus, type ErrorEvent, failsRun, failsTurn } from "../../src/core/bus.js";

describe("Bus", () => {
  it("carries on when an error is reported and nobody is listening", () => {
    const bus = new Bus();
    expect(() => bus.emit("error", { kind: "tool", attempted: "shell", message: "exit code: 1", lead: "fake:a" })).not.toThrow();
  });
});

describe("whether an error fails the work it came in", () => {
  const error = (more: Partial<ErrorEvent>): ErrorEvent => ({ kind: "provider", attempted: "request to fake:a", message: "400", lead: "fake:a", ...more });

  it("fails a -p run for a subagent's failed request too, and a loop's turn only for the lead's own", () => {
    for (const kind of ["provider", "refusal", "max_tokens", "shortening"] as const) {
      expect([failsRun(error({ kind })), failsTurn(error({ kind }))]).toEqual([true, true]);
      for (const task of ["t3: ", "t12: ", "t1: t4: "]) {
        const e = error({ kind, attempted: `${task}request to fake:b` });
        expect([failsRun(e), failsTurn(e)]).toEqual([true, false]);
      }
    }
  });

  it("fails neither for an error that stops no work", () => {
    for (const e of [error({ kind: "tool", attempted: "shell {}" }), error({ kind: "judge" }), error({ kind: "hook" }), error({ kind: "shortening", sent: true })])
      expect([failsRun(e), failsTurn(e)]).toEqual([false, false]);
  });
});
