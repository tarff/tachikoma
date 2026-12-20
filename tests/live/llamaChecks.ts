import { ready, starting, stillNotReady, stoppedServer } from "../../src/providers/localText.js";

// Release 12d plan, step 4: the pure checks the live llama.cpp test (llama.live.test.ts) uses, kept out of it so their
// own tests (tests/providers/llamaLiveChecks.test.ts) run without the real server.

// A grey line the server object said, and when it arrived (Date.now()).
export interface GreyLine {
  line: string;
  at: number;
}

// The still-not-ready note's minute: the first note 60 s after the wait began, then one each minute (release 12d
// design, section 2).
const MINUTE_MS = 60_000;

// The running screensavers in a process listing: a name ending ".scr", in any letter case.
export const screensavers = <P extends { name: string }>(list: P[]): P[] => list.filter((p) => /\.scr$/i.test(p.name));

// The minutes a llama.cpp note says, when the line is one, said later than `after` minutes and arrived at least that
// many minutes after `sent`; none otherwise. The minutes may skip (the design's "no burst after a late tick").
function noteMinutes(grey: GreyLine, sent: number, after: number): number | undefined {
  for (let m = after + 1; m * MINUTE_MS <= grey.at - sent; m++) {
    const bare = stillNotReady("llamacpp", m);
    const withLine = stillNotReady("llamacpp", m, "");
    const said = grey.line.startsWith(withLine) && grey.line.slice(withLine.length).trim() !== "";
    if (grey.line === bare || said) return m;
  }
  return undefined;
}

// The grey lines the live test expects, from those that came: the start line, each note that came after it in turn
// and fits, then the ready line, and the stop line when the server object stopped the server. The test compares them
// with the lines that came, so the first line that does not fit shows in the difference. A note's minutes count from
// `sent`, the time (Date.now()) the test took just before it sent its request: Tachikoma's note clock starts just
// before it says the start line (src/providers/localServers.ts), so a note on time can arrive a few ms under its
// minutes after the start line, never after the request.
export function expectedLines(greys: GreyLine[], address: string, stopped: boolean, sent: number): string[] {
  const start = starting("llamacpp", address);
  const expected = [start];
  if (greys[0]?.line === start) {
    let minutes = 0;
    for (const grey of greys.slice(1)) {
      const m = noteMinutes(grey, sent, minutes);
      if (m === undefined) break;
      expected.push(grey.line);
      minutes = m;
    }
  }
  return [...expected, ready("llamacpp"), ...(stopped ? [stoppedServer("llamacpp")] : [])];
}

// The seconds from the start line to the ready line; none when either did not come.
export function startToReady(greys: GreyLine[], address: string): number | undefined {
  const start = greys.find((g) => g.line === starting("llamacpp", address));
  const done = greys.find((g) => g.line === ready("llamacpp"));
  return start && done ? (done.at - start.at) / 1000 : undefined;
}
