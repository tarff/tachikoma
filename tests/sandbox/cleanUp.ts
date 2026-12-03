import { onTestFinished } from "vitest";
import { docker, type DockerRun } from "../../src/sandbox/docker.js";

// Release 10 plan, step 30 (Q14 (a)): a real-Docker test's clean-up, by the test's own session label, set to run when
// the test ends, however it ends. The test hands `run` to whatever launches, and starts each launch through `launch`.
// `run` routes each call by what it is: a removal (`rm`, `network rm`) goes to the real runner exactly as it came, so
// neither a launch's own removal nor the box's stop() can be cancelled; any other call made while a launch is in flight
// gets a signal that fires on the caller's own or on the test's stop, and the process-tree stop, and is kept; any other
// call is passed as it came. `end`: the stop fires; every kept call and every launch is waited for (on Windows the
// tree stop settles a call only once its Docker client has closed; on macOS and Linux the runner settles at its
// `error`, before the close, a limit of this helper); each launch that returned is stopped by its `stop`; then the
// containers carrying the label are removed, then the networks, and both are looked for once more. `limitMs` is the
// test file's own limit for its clean-ups, given to each of the look-ups and removals here; without it they have none.
// It is rounded up to a whole millisecond, the only kind Node's timers take (step 37's run: sitesReal's is 70,219.2).
// `real` is a stand-in only in cleanUp.test.ts.
export function cleanUp(session: string, o: { limitMs?: number; real?: DockerRun } = {}) {
  const { real = docker } = o;
  const limitMs = o.limitMs === undefined ? undefined : Math.ceil(o.limitMs);
  const stop = new AbortController();
  const calls = new Set<Promise<unknown>>();
  const launches: Promise<unknown>[] = [];
  const stops: (() => Promise<unknown>)[] = [];
  let launching = 0;
  const removal = (args: string[]) => args[0] === "rm" || (args[0] === "network" && args[1] === "rm");
  const run: DockerRun = (args, opts) => {
    if (removal(args) || launching === 0) return real(args, opts);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
    const call = real(args, { ...opts, signal, tree: true });
    calls.add(call);
    const done = () => void calls.delete(call);
    call.then(done, done);
    return call;
  };
  // One look-up or removal with the plain runner: Docker's answer that the thing is not there is not a failure.
  const plain = async (args: string[]) => {
    const got = await real(args, limitMs === undefined ? undefined : { signal: AbortSignal.timeout(limitMs) });
    if (got !== "missing" && got.code === 0) return got.out.split(/\s+/).filter(Boolean);
    if (got !== "missing" && /no such (container|network)|\bnot found\b/i.test(got.err)) return [];
    throw new Error(`docker ${args.join(" ")} failed: ${got === "missing" ? "no docker program" : got.err.trim()}`);
  };
  const label = `label=tachikoma.session=${session}`;
  const sweep = async () => {
    for (const id of await plain(["ps", "-a", "-q", "--filter", label])) await plain(["rm", "-f", id]);
    for (const id of await plain(["network", "ls", "-q", "--filter", label])) await plain(["network", "rm", id]);
  };
  const end = async () => {
    stop.abort();
    while (calls.size || launching) await Promise.allSettled([...calls, ...launches]);
    for (const remove of stops.splice(0)) await remove();
    await sweep();
    await sweep();
  };
  onTestFinished(end, limitMs);
  return {
    run,
    launch<T>(start: (run: DockerRun) => Promise<T>, remove?: (got: T) => Promise<unknown>): Promise<T> {
      launching++;
      const going = (async () => start(run))()
        .then((got) => {
          if (remove) stops.push(() => remove(got));
          return got;
        })
        .finally(() => launching--);
      launches.push(going);
      return going;
    },
    end,
  };
}
