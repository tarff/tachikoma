"""Test-only launcher for tests/search/py/test_search.py (release 11 plan, step 6). It starts the real search server of
search/code_search.py over stdio, after putting tests/search/py/fake_model.py's stand-in in place of the model, its
tokenizer and PyTorch's card: it swaps the same names test_build.py does, then calls code_search.main(). The shipped
file has no test switch. Nothing here loads PyTorch or a model, or touches a graphics card.

    python -I -B fake_server.py <settings file> <index folder> <lock file> <model folder>

The settings file is JSON:
- device, bfloat16: what the stand-in machine runs (fake_model.Fake's);
- control: a folder for the files below;
- hold_load: every model load waits until <control>/load-go exists;
- oom_load, oom_encode: [device, precision] pairs that run out of memory; fail_load: every load fails for another
  reason;
- slow_reports: progress writes take their time, as a write to a busy pipe can: every report but a build's last waits
  until the build has come back to the server's loop, then yields once more before it is written;
- yielding_reports: every progress write yields once before it is written, and waits for nothing else;
- stuck_reports: a progress write never ends.
While <control>/hold exists, each piece's record, once written, makes <control>/at and waits until it is removed: the
pause point between two pieces, where the build holds the lock but not the model. When main() returns, however it
returns, it makes <control>/exited.

    python -I -B fake_server.py parent <settings file> <index folder> <lock file> <model folder> <call file>

starts the server above as its own child, sends it the refresh in <call file> (JSON: the refresh's arguments) and
waits for its own input to close; the test kills it outright, as a window can be killed.

Wire is the hand-made MCP client both this file and the tests use.
"""
import importlib.util
import itertools
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

sys.dont_write_bytecode = True  # no search/__pycache__ (see test_copied.py)
_spec = importlib.util.spec_from_file_location("fake_model", Path(__file__).resolve().parent / "fake_model.py")
fm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fm)
cs = fm.cs

# Test-only: the longest any step of these tests waits for a server before failing. Every wait here is far shorter;
# this is a safety net so a failed test leaves no process waiting, not a measured figure.
PATIENCE = 60.0
POLL = 0.01  # test-only: how often a wait looks again; any short time does


def wait_until(done, what, patience=PATIENCE):
    deadline = time.monotonic() + patience
    while not done():
        if time.monotonic() > deadline:
            raise AssertionError(f"waited too long for {what}")
        time.sleep(POLL)


class Wire:
    """A hand-made MCP client over a server's stdio, enough for these tests: the initialize handshake, tool calls with a
    progress token, and everything that arrives, kept in the order it came."""

    def __init__(self, args, stderr):
        self.proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr)
        self.cond = threading.Condition()
        self.arrived = []  # ("progress", token, params) and ("answer", id, message), in the order they came
        self.ended = False
        self.ids = itertools.count(1)
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        try:
            self._send({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                        "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                                   "clientInfo": {"name": "tachikoma-search-test", "version": "0"}}})
            self.answer(0)
            self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        except BaseException:
            self.proc.kill()  # a server that did not start is ended here, so nothing of it is left open
            self.proc.wait()
            self._done()
            raise

    def _done(self):
        self.reader.join(PATIENCE)
        self.proc.stdout.close()
        self.proc.stdin.close()

    def _read(self):
        for line in self.proc.stdout:
            message = json.loads(line)
            with self.cond:
                if message.get("method") == "notifications/progress":
                    self.arrived.append(("progress", message["params"]["progressToken"], message["params"]))
                elif "id" in message:
                    self.arrived.append(("answer", message["id"], message))
                self.cond.notify_all()
        with self.cond:
            self.ended = True
            self.cond.notify_all()

    def _send(self, message):
        self.proc.stdin.write((json.dumps(message) + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def call(self, name, arguments):
        """Sends a tool call, with a progress token equal to its id, and returns the id."""
        n = next(self.ids)
        self._send({"jsonrpc": "2.0", "id": n, "method": "tools/call",
                    "params": {"name": name, "arguments": arguments, "_meta": {"progressToken": n}}})
        return n

    def cancel(self, n):
        """Cancels request n, as the client does when a wait is cut."""
        self._send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": n}})

    def answer(self, n):
        """The JSON-RPC message answering request n, once it has come."""
        deadline = time.monotonic() + PATIENCE
        with self.cond:
            while True:
                for kind, at, message in self.arrived:
                    if kind == "answer" and at == n:
                        return message
                if self.ended or time.monotonic() > deadline:
                    raise AssertionError(f"no answer to request {n}")
                self.cond.wait(POLL)

    def outcome(self, n):
        """The tool's answer to call n: the JSON its text holds."""
        message = self.answer(n)
        if "result" not in message or message["result"].get("isError"):
            raise AssertionError(f"call {n} failed: {message}")
        return json.loads(message["result"]["content"][0]["text"])

    def progress(self, n):
        with self.cond:
            return [params for kind, at, params in self.arrived if kind == "progress" and at == n]

    def wait_for_progress(self, n, count):
        wait_until(lambda: len(self.progress(n)) >= count, f"{count} progress messages for call {n}")

    def order(self):
        with self.cond:
            return [(kind, at) for kind, at, _ in self.arrived]

    def close(self):
        """Closes the server's input and waits for it to exit."""
        if not self.proc.stdin.closed:
            self.proc.stdin.close()
        try:
            self.proc.wait(PATIENCE)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            raise AssertionError("the server did not exit when its input closed")
        finally:
            self._done()


def serve(settings, index, lock, folder):
    with open(settings, encoding="utf-8") as f:
        settings = json.load(f)
    control = settings["control"]
    fake = fm.Fake(device=settings["device"], bfloat16=settings["bfloat16"])
    fake.oom_load = {tuple(pair) for pair in settings.get("oom_load", [])}
    fake.oom_encode = {tuple(pair) for pair in settings.get("oom_encode", [])}
    fake.fail_load = settings.get("fail_load", False)
    for name, value in fake.hooks().items():
        setattr(cs, name, value)
    if settings.get("hold_load"):
        load = fake.load

        def held(*args):
            # twice the tests' patience, so a test that waits for this server to exit runs out of patience first
            wait_until(lambda: os.path.exists(os.path.join(control, "load-go")), "load-go", 2 * PATIENCE)
            return load(*args)

        cs._load = held
    add, written = cs.Journal.add, [0]

    def pause(journal, key, vector):
        add(journal, key, vector)
        written[0] += 1
        at = os.path.join(control, "at")
        if os.path.exists(os.path.join(control, "hold")):
            with open(at, "w", encoding="utf-8") as f:
                f.write(str(written[0]))
            deadline = time.monotonic() + PATIENCE
            while os.path.exists(at) and time.monotonic() < deadline:  # past it, go on: no process is left waiting
                time.sleep(POLL)

    cs.Journal.add = pause
    for kind in ("slow_reports", "yielding_reports", "stuck_reports"):
        if settings.get(kind):
            _slow_reports(kind)
    try:
        cs.main([index, lock, folder])
    finally:
        open(os.path.join(control, "exited"), "w").close()


def _slow_reports(kind):
    """Puts the slow, yielding or stuck progress writes of the settings above in place of MCP's own."""
    import anyio
    import anyio.lowlevel
    import anyio.to_thread
    from mcp.server.mcpserver import Context

    report, run_sync, built = Context.report_progress, anyio.to_thread.run_sync, []

    async def watched(call, *args, **kwargs):  # the server's way off its loop: a build has come back when it does
        if getattr(call, "__name__", None) != "refresh":
            return await run_sync(call, *args, **kwargs)
        built.append(anyio.Event())
        try:
            return await run_sync(call, *args, **kwargs)
        finally:
            built[-1].set()

    async def slow(ctx, progress, total=None, message=None):
        if kind == "stuck_reports":
            await anyio.sleep_forever()
        if kind == "slow_reports" and progress < total:
            await built[-1].wait()
        if kind == "yielding_reports" or progress < total:
            await anyio.lowlevel.checkpoint()
        await report(ctx, progress, total, message)

    anyio.to_thread.run_sync = watched
    Context.report_progress = slow


def parent(settings, index, lock, folder, call):
    with open(call, encoding="utf-8") as f:
        arguments = json.load(f)
    wire = Wire([sys.executable, "-I", "-B", __file__, settings, index, lock, folder], subprocess.DEVNULL)
    wire.call("refresh", arguments)
    sys.stdin.read()  # killed here by the test


if __name__ == "__main__":
    if sys.argv[1] == "parent":
        parent(*sys.argv[2:7])
    else:
        serve(*sys.argv[1:5])
