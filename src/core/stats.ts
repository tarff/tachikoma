import { charged } from "../providers/pricing.js";
import type { Bus } from "./bus.js";

// Running totals for the status line.
export class Stats {
  input = 0; // all prompt tokens sent, cached or not
  output = 0;
  cost = 0; // USD, for calls whose price is known
  unpriced = 0; // calls with no known price
  context = 0; // size of the lead's most recent request plus its reply
  errors = 0; // a refusal another model answered is not one

  constructor(bus: Bus) {
    // A subagent's spend counts toward the totals; its context is its own, not the lead's. So is the judge's, whose
    // request is apart from the conversation (release 7 plan, choice 9), and a shortening's summary request's, which is not
    // the conversation's (release 8a plan, Task 12), and the lesson ask's, apart from it too (8d plan, step 26).
    bus.on("usage", ({ provider, usage, priceKnown, cost, task, judge, summary, lesson }) => {
      const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
      this.input += prompt;
      this.output += usage.output;
      if (task === undefined && !judge && !summary && !lesson) this.context = prompt + usage.output;
      // A reply's reported cost when it has one, so the status line shows what the budget counts (release 12a, step 11).
      const c = charged({ provider, usage, priceKnown, cost });
      if (c === null) this.unpriced++;
      else this.cost += c;
    });
    bus.on("error", (e) => {
      if (e.kind !== "fallback") this.errors++;
    });
  }

  get costUnknown(): boolean {
    return this.unpriced > 0;
  }
}
