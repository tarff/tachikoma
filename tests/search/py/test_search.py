"""Release 11 step 6: searching, and the MCP server around it (design, "A search", "A fallback is stable, not a
mismatch", "Two windows on one project" and "Quitting"; plan step 6 and 2b items 15, 29 and 31-35).

The first tests call the searcher in this process, with tests/search/py/fake_model.py in place of the model, its
tokenizer and PyTorch's card. The last ones start the real server over stdio through tests/search/py/fake_server.py,
which puts the same stand-in in place first. No test loads PyTorch or a model, or touches a graphics card. Every file a
test makes is inside a temp folder it made and removes, and every server it starts is ended before it returns.
"""
import asyncio
import gc
import json
import os
import re
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from test_build import WIDTH, Build, cs, fm, link_folder, load

HERE = Path(__file__).resolve().parent
FAKE_SERVER = HERE / "fake_server.py"
fs = load(FAKE_SERVER, "fake_server")
LINE = re.compile(r"[^\n:]+:[0-9]+-[0-9]+  -?[0-9]+\.[0-9]{4}")  # path:first-last, two spaces, the score


class Search(Build):
    def searcher(self, models=None):
        """A searcher as the server makes one: the model starts loading in the background at once."""
        searcher = cs.Searcher(self.index, self.lock, self.models if models is None else models)
        searcher.begin()
        self.addCleanup(searcher.close)
        return searcher

    def expected(self, question):
        """The answer's lines, worked out here from the published vectors: each file's best part, best file first, ties
        in the order of the files' names, at most ten."""
        _, _, vectors, parts = self.current()
        scores = vectors @ np.asarray(fm.vector(cs.CFG["query"](question)), dtype=np.float32)
        best = {}
        for part, score in zip(parts, scores):
            if part["file"] not in best or score > best[part["file"]][0]:
                best[part["file"]] = (score, part["first"], part["last"])
        order = sorted(best, key=lambda f: (-best[f][0], f))[:10]
        return "\n".join(f"{f}:{best[f][1]}-{best[f][2]}  {best[f][0]:.4f}" for f in order)

    def damage_vectors(self):
        name = cs.read_current(self.index)
        with open(os.path.join(self.index, name, cs.VECTORS), "wb") as f:
            f.write(b"not a table")

    def make_version(self, shown, publish):
        """A finished version of one piece naming `shown`, written as a build writes one, published or not."""
        key = "ab" * 32
        journal = cs.start(self.index, cs.encoder("bfloat16"), False, WIDTH)
        journal.add(key, [1.0] * WIDTH)
        journal.finish([[1.0] * WIDTH], [{"file": shown, "first": 1, "last": 1, "key": key}])
        if publish:
            cs.publish(self.index, journal.name)
        return journal.name


class AnswerTest(Search):
    def test_the_answer_is_one_line_per_file_best_first_as_path_first_last_and_score(self):
        self.write("a.ts", "alpha beta\n")
        self.write("docs/b.md", "# B\nbeta\n# C\ngamma delta\n")
        self.write("c.py", "def f():\n    pass\n\n\ndef g():\n    return 1\n")
        self.published()
        answer = self.searcher().search("where is beta")
        self.assertEqual(answer["outcome"], "found", answer)
        self.assertEqual(answer["text"], self.expected("where is beta"))
        lines = answer["text"].split("\n")
        self.assertEqual(len(lines), 3)
        self.assertTrue(all(LINE.fullmatch(line) for line in lines), lines)
        self.assertEqual(sorted(line.split(":")[0] for line in lines), ["a.ts", "c.py", "docs/b.md"])  # the path alone

    def test_the_question_is_encoded_in_its_query_form_and_once(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.fake.events.clear()
        self.searcher().search("where is alpha")
        self.assertEqual(self.fake.encoded(), ["task: code retrieval | query: where is alpha"])

    def test_ties_go_in_the_order_of_the_files_names_and_at_most_ten_come_back(self):
        with mock.patch.object(fm, "vector", lambda text: [0.5] * WIDTH):  # every score the same
            self.write_many(12)
            self.published()
            lines = self.searcher().search("anything")["text"].split("\n")
        self.assertEqual([line.split(":")[0] for line in lines], sorted(f"f{i}.ts" for i in range(12))[:10])

    def test_fewer_than_ten_files_give_one_line_each(self):
        self.write_many(3)
        self.published()
        self.assertEqual(len(self.searcher().search("anything")["text"].split("\n")), 3)

    def test_a_search_while_the_model_loads_waits_and_then_answers(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.fresh()
        self.fake.events.clear()
        gate, load = threading.Event(), self.fake.load
        self.patch("_load", lambda *args: (gate.wait(fs.PATIENCE), load(*args))[1])
        searcher = self.searcher()
        answers = []
        asking = threading.Thread(target=lambda: answers.append(searcher.search("alpha")))
        asking.start()
        asking.join(0.1)
        self.assertTrue(asking.is_alive(), answers)  # still waiting for the model
        gate.set()
        asking.join(fs.PATIENCE)
        self.assertEqual(answers, [{"outcome": "found", "text": self.expected("alpha")}])
        self.assertEqual([e[0] for e in self.fake.events], ["budget", "load", "encode"])

    def test_a_search_cancelled_while_it_waits_for_the_model_does_no_work_once_it_has_its_turn(self):
        # Codex second review, point 5: the server's search_code, cancelled while the first load holds the model,
        # neither loads nor encodes when its turn comes, so a search asked after it is not kept waiting for it.
        self.write("a.ts", "alpha\n")
        self.published()
        self.fresh()
        self.fake.events.clear()
        gate, load = threading.Event(), self.fake.load
        self.addCleanup(gate.set)
        self.patch("_load", lambda *args: (gate.wait(fs.PATIENCE), load(*args))[1])
        searcher = self.searcher()  # its first load waits on the gate, holding the model's turn
        server = cs._server(searcher)

        async def cancelled():
            call = asyncio.ensure_future(server.call_tool("search_code", {"question": "cancelled"}))
            await asyncio.to_thread(fs.wait_until, lambda: searcher.models.turn.waiting() == 1,
                                    "the search to wait for the model")
            call.cancel()
            try:
                await call
            except asyncio.CancelledError:
                pass

        asyncio.run(cancelled())
        gate.set()
        self.assertEqual(searcher.search("alpha"), {"outcome": "found", "text": self.expected("alpha")})
        self.assertEqual(self.fake.encoded(), ["task: code retrieval | query: alpha"])

    def test_a_newer_current_is_picked_up_without_a_restart(self):
        self.write("a.ts", "alpha\n")
        self.published()
        searcher = self.searcher()
        self.assertEqual(searcher.search("x")["text"].count("\n"), 0)
        self.write("b.ts", "beta\n")
        self.models = cs.Models(os.path.join(self.base, "model"))  # another window builds
        self.published()
        self.assertEqual(searcher.search("x"), {"outcome": "found", "text": self.expected("x")})
        self.assertIn("b.ts:", searcher.search("x")["text"])


class OutcomeTest(Search):
    def test_no_index_yet(self):
        self.assertEqual(self.searcher().search("x"), {"outcome": "no index"})

    def test_a_half_built_folder_and_a_finished_but_unpublished_one_are_never_searched(self):
        os.makedirs(self.index)
        journal = cs.start(self.index, cs.encoder("bfloat16"), False, WIDTH)
        journal.add("cd" * 32, [1.0] * WIDTH)
        journal.close()
        self.make_version("hidden.ts", publish=False)
        searcher = self.searcher()
        self.assertEqual(searcher.search("x"), {"outcome": "no index"})
        self.write("a.ts", "alpha\n")
        self.published()
        self.make_version("newer.ts", publish=False)
        answer = searcher.search("x")
        self.assertEqual(answer["outcome"], "found")
        self.assertNotIn("hidden.ts", answer["text"])
        self.assertNotIn("newer.ts", answer["text"])

    def test_an_index_with_no_pieces_answers_that_no_files_match(self):
        self.published(files=[])
        self.assertEqual(self.searcher().search("x"), {"outcome": "no files match"})

    def test_an_index_from_another_model_or_rules_version_is_never_searched(self):
        self.write("a.ts", "alpha\n")
        with mock.patch.object(cs, "RULES_VERSION", "0"):
            self.published()
        self.fresh()
        self.fake.events.clear()
        answer = self.searcher().search("x")
        self.assertEqual(answer["outcome"], "another encoder")
        self.assertIn("another model or splitting rules", answer["why"])
        self.assertNotIn("encode", [e[0] for e in self.fake.events])

    def test_a_bfloat16_index_on_a_machine_that_cannot_run_it_is_never_searched(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.use(fm.Fake(device="cpu", bfloat16=False))
        answer = self.searcher().search("x")
        self.assertEqual(answer["outcome"], "another encoder")
        self.assertIn("bfloat16", answer["why"])

    def test_an_index_that_cannot_be_read_is_an_error_for_that_search(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.damage_vectors()
        answer = self.searcher().search("x")
        self.assertEqual(answer["outcome"], "damaged")
        self.assertIn("could not be read", answer["why"])

    def test_a_current_naming_no_version_is_an_error_for_that_search(self):
        self.write("a.ts", "alpha\n")
        self.published()
        with open(os.path.join(self.index, cs.CURRENT), "w", encoding="utf-8") as f:
            f.write("not-a-version")
        self.assertEqual(self.searcher().search("x")["outcome"], "damaged")

    def test_no_room_for_the_model_is_an_error_and_the_next_search_tries_again(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.fresh()
        self.fake.oom_load.add(("cuda", "bfloat16"))
        before = self.snapshot(self.base)
        searcher = self.searcher()
        answer = searcher.search("x")
        self.assertEqual(answer["outcome"], "no room")
        self.assertIn("ran out of memory loading the model in bfloat16", answer["why"])
        self.assertEqual(self.snapshot(self.base), before)  # nothing written, nothing rebuilt
        self.fake.oom_load.clear()
        self.assertEqual(searcher.search("x"), {"outcome": "found", "text": self.expected("x")})

    def test_a_model_that_cannot_be_loaded_is_said_by_the_search_and_by_status(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.fresh()
        self.fake.fail_load = True
        searcher = self.searcher()
        status = searcher.status()
        self.assertEqual(status["model"]["state"], "could not be loaded", status)
        self.assertIn("a stand-in for a model that cannot be loaded", status["model"]["why"])
        answer = searcher.search("x")
        self.assertEqual(answer["outcome"], "could not be loaded")
        self.assertIn("a stand-in for a model that cannot be loaded", answer["why"])

    def test_no_room_for_the_question_is_an_error_and_the_next_question_answers(self):
        self.write("a.ts", "alpha\n")
        self.published()
        searcher = self.searcher()
        self.fake.oom_encode.add(("cuda", "bfloat16"))
        answer = searcher.search("x")
        self.assertEqual(answer["outcome"], "no room")
        self.assertIn("question", answer["why"])
        self.fake.oom_encode.clear()
        self.assertEqual(searcher.search("x"), {"outcome": "found", "text": self.expected("x")})


class StatusTest(Search):
    def test_a_matching_index_that_can_be_searched(self):
        self.write("a.ts", "alpha\n")
        result = self.published()
        status = self.searcher().status()
        self.assertEqual(status, {"current": result["version"],
                                  "record": {"state": "matches", "precision": "bfloat16"},
                                  "searchable": {"state": "yes"}, "saved work": False,
                                  "machine": {"device": "cuda", "bfloat16": True},
                                  "model": {"state": "loaded", "device": "cuda", "precision": "bfloat16"}})

    def test_a_matching_index_with_damaged_vectors_matches_and_cannot_be_searched(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.damage_vectors()
        status = self.searcher().status()
        self.assertEqual(status["record"], {"state": "matches", "precision": "bfloat16"})
        self.assertEqual(status["searchable"]["state"], "no")
        self.assertIn("could not be read", status["searchable"]["why"])

    def test_nothing_published(self):
        status = self.searcher().status()
        self.assertEqual((status["current"], status["record"], status["searchable"]["state"]),
                         (None, {"state": "nothing"}, "not checked"))

    def test_an_index_from_another_encoder(self):
        self.write("a.ts", "alpha\n")
        with mock.patch.object(cs, "RULES_VERSION", "0"):
            self.published()
        status = self.searcher().status()
        self.assertEqual(status["record"]["state"], "another encoder")
        self.assertEqual(status["searchable"]["state"], "not checked")

    def test_a_record_that_cannot_be_read(self):
        self.write("a.ts", "alpha\n")
        self.published()
        with open(os.path.join(self.index, cs.read_current(self.index), cs.RECORD), "wb") as f:
            f.write(b"{")
        status = self.searcher().status()
        self.assertEqual(status["record"]["state"], "unreadable")
        self.assertEqual(status["searchable"]["state"], "not checked")

    def test_a_version_whose_marker_is_gone_or_a_link_cannot_be_read(self):
        """The record is read only from a version holding its marker as a plain file, as Tachikoma's own reader reads it
        (src/search/published.ts; the user's choice at step 12)."""
        self.write("a.ts", "alpha\n")
        self.published()
        marker = os.path.join(self.index, cs.read_current(self.index), cs.MARKER)
        os.remove(marker)
        for what in ("gone", "a link"):
            with self.subTest(what):
                if what == "a link":
                    target = os.path.join(self.base, "target")
                    os.mkdir(target)
                    link_folder(target, marker)
                    self.links.append(marker)
                status = self.searcher().status()
                self.assertEqual(status["record"]["state"], "unreadable", status)
                self.assertEqual(status["searchable"]["state"], "not checked")

    def test_saved_work_waiting_and_what_the_machine_runs_live(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.make_version("left.ts", publish=False)
        self.use(fm.Fake(device="cpu", bfloat16=False))
        status = self.searcher().status()
        self.assertTrue(status["saved work"])
        self.assertEqual(status["machine"], {"device": "cpu", "bfloat16": False})
        self.assertEqual(status["record"]["state"], "another encoder")  # bfloat16, which this machine cannot run


class RefreshAndPrecisionTest(Search):
    def test_refresh_answers_are_told_apart(self):
        self.write("a.ts", "alpha\n")
        searcher = self.searcher()
        done = searcher.refresh(self.root, self.files(), None, True)
        self.assertEqual(done["outcome"], "published")
        self.assertEqual(searcher.refresh(self.root, self.files(), None, True),
                         {"outcome": "moved", "current": done["version"]})
        held = cs.try_lock(self.lock)
        self.assertEqual(searcher.refresh(self.root, self.files(), done["version"], True), {"outcome": "busy"})
        held.close()
        self.write("b.ts", "beta\n")
        self.fake.fail_at = self.fake.encodes + 1
        failed = searcher.refresh(self.root, self.files(), done["version"], True)
        self.assertEqual(failed, {"outcome": "failed", "why": "a stand-in for a build that ends with an error"})
        self.assert_lock_free()

    def test_a_refresh_whose_model_cannot_be_loaded_says_so(self):
        self.write("a.ts", "alpha\n")
        self.fake.fail_load = True
        searcher = self.searcher()
        answer = searcher.refresh(self.root, self.files(), None, True)
        self.assertEqual(answer["outcome"], "could not be loaded")
        self.assertIn("a stand-in for a model that cannot be loaded", answer["why"])
        self.assert_lock_free()

    def test_two_searchers_one_falls_back_to_float32_and_the_other_follows_after_reloading(self):
        self.write("a.ts", "alpha\n")
        self.published()
        one = self.searcher()
        other = self.searcher(cs.Models(os.path.join(self.base, "model")))
        self.assertEqual(one.search("x")["outcome"], "found")
        self.assertEqual(other.search("x")["outcome"], "found")
        self.fake.oom_encode.add(("cuda", "bfloat16"))  # the card is full now, for both
        self.write("b.ts", "beta\n")
        done = one.refresh(self.root, self.files(), cs.read_current(self.index), True)
        self.assertEqual((done["outcome"], done["precision"]), ("published", "float32"))
        self.fake.events.clear()
        self.assertEqual(other.search("x"), {"outcome": "found", "text": self.expected("x")})
        self.assertIn(("load", "cuda", "float32"), self.fake.events)  # on the card, since it fits
        self.assertIn("b.ts:", other.search("x")["text"])

    def test_float32_is_served_on_the_cpu_when_the_card_has_no_room_for_it(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.fresh()
        self.fake.oom_encode.add(("cuda", "bfloat16"))
        self.write("b.ts", "beta\n")
        self.published()  # falls back to float32
        self.fresh()
        self.fake.oom_load.add(("cuda", "float32"))
        self.fake.events.clear()
        self.assertEqual(self.searcher().search("x"), {"outcome": "found", "text": self.expected("x")})
        self.assertEqual([e for e in self.fake.events if e[0] == "load"], [("load", "cpu", "float32")])

    def test_the_model_is_used_by_one_caller_at_a_time(self):
        self.write_many(60)
        searcher = self.searcher()
        searcher.refresh(self.root, self.files(), None, True)
        for i in range(60):
            self.write(f"f{i}.ts", f"changed {i}\n")
        inside, most, guard = [0], [0], threading.Lock()

        def alone(call):
            def wrapped(*args, **kwargs):
                with guard:
                    inside[0] += 1
                    most[0] = max(most[0], inside[0])
                time.sleep(0.001)  # test-only: long enough for another thread to come in, were it let in
                try:
                    return call(*args, **kwargs)
                finally:
                    with guard:
                        inside[0] -= 1
            return wrapped

        self.fake.encode = alone(self.fake.encode)
        self.fake.tokenizer.__class__ = type("Counted", (fm.Tokenizer,), {"__call__": alone(fm.Tokenizer.__call__)})
        answers, seen = [], cs.read_current(self.index)
        refreshing = threading.Thread(target=lambda: answers.append(searcher.refresh(self.root, self.files(), seen,
                                                                                     True)))
        refreshing.start()
        found, deadline = [], time.monotonic() + fs.PATIENCE
        while refreshing.is_alive() and time.monotonic() < deadline:  # searches all through the refresh
            found.append(searcher.search(f"question {len(found)}")["outcome"])
        refreshing.join(fs.PATIENCE)
        self.assertFalse(refreshing.is_alive(), "the searches kept the refresh from the model")
        self.assertEqual(answers[0]["outcome"], "published")
        self.assertEqual(set(found), {"found"})
        self.assertEqual(most[0], 1)

    def test_turns_go_in_the_order_they_were_asked_for(self):
        turns, order = cs.Turns(), []
        self.addCleanup(turns.close)  # a failed test leaves no thread waiting for a turn

        def other():
            with turns:
                order.append("other")

        turns.acquire()
        waiting = threading.Thread(target=other)
        waiting.start()
        fs.wait_until(lambda: turns.waiting() == 1, "the other caller to be queued")
        turns.release()
        with turns:  # the thread that let go asks again at once: the one that was waiting goes first
            order.append("again")
        waiting.join(fs.PATIENCE)
        self.assertEqual(order, ["other", "again"])

    def test_close_ends_every_wait_for_the_model_and_each_answers_closed(self):
        self.write("a.ts", "alpha\n")
        self.published()
        self.fresh()
        gate, load = threading.Event(), self.fake.load
        self.addCleanup(gate.set)
        self.patch("_load", lambda *args: (gate.wait(2 * fs.PATIENCE), load(*args))[1])  # outlasts the test's waits
        searcher = self.searcher()  # its first load waits on the gate
        answers = {}
        calls = {"status": searcher.status, "search": lambda: searcher.search("x"),
                 "refresh": lambda: searcher.refresh(self.root, self.files(), cs.read_current(self.index), True)}
        waiting = [threading.Thread(target=lambda name=name, call=call: answers.__setitem__(name, call()))
                   for name, call in calls.items()]
        for thread in waiting:
            thread.start()
        fs.wait_until(lambda: searcher.models.turn.waiting() == 2, "the search and the refresh to wait for the model")
        searcher.close()
        for thread in waiting:
            thread.join(fs.PATIENCE)
        self.assertFalse(gate.is_set())  # all answered while the load still waits
        self.assertEqual(answers, {"status": {"outcome": "closed"}, "search": {"outcome": "closed"},
                                   "refresh": {"outcome": "closed"}})
        self.assertEqual(searcher.models.turn.waiting(), 0)  # those told closed wait no more
        self.assert_lock_free()

    def test_a_build_stopped_while_reading_or_cutting_files_stops_there_and_keeps_saved_work(self):
        self.write_many(3)
        stop = threading.Event()
        self.fake.between = lambda: stop.set()  # the first piece is encoded and saved, then the build stops
        self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.fake.between = None
        (saved,) = self.versions()
        before = self.snapshot(self.index)
        # Each phase's hook counts the files it is given and asks the build to stop at the first one.
        for phase, name in (("reading", "_open_file"), ("cutting", "pieces")):
            with self.subTest(phase):
                stop.clear()
                self.fake.events.clear()
                given, step = [], getattr(cs, name)

                def stopping(*args, step=step, given=given):
                    given.append(args[0])
                    stop.set()
                    return step(*args)

                with mock.patch.object(cs, name, stopping):
                    self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
                self.assertEqual(len(given), 1)  # the file it was asked during, and no other
                self.assertEqual(self.fake.encoded(), [])
                self.assertIsNone(cs.read_current(self.index))  # nothing published
                self.assertEqual(self.snapshot(self.index), before)  # the saved piece is kept as it was
                self.assert_lock_free()
        result = self.published()
        self.assertEqual((result["pieces"], result["encoded"]), (3, 2))  # the saved piece is taken, not encoded
        self.assertNotIn(saved, self.versions())

    def test_a_progress_report_never_waits_for_a_loop_that_has_stopped(self):
        sent, troubles = [], []

        async def report(*args):
            sent.append(args)

        async def gone(*args):
            raise ConnectionError("the caller has gone")

        stopped = asyncio.new_event_loop()  # never run: as a loop that has stopped and is not closed yet
        self.addCleanup(stopped.close)
        # a daemon, so a report that does wait cannot keep this test's process alive
        reporting = threading.Thread(target=cs._Reports(stopped, report).progress, args=(1, 3, 0.5), daemon=True)
        reporting.start()
        reporting.join(fs.PATIENCE)
        self.assertFalse(reporting.is_alive())  # the build is not held; the report is lost
        stopped.close()
        cs._Reports(stopped, report).progress(2, 3, 0.5)  # nor does a closed loop raise
        self.assertEqual(sent, [])
        running = asyncio.new_event_loop()
        running.set_exception_handler(lambda loop, context: troubles.append(context["message"]))
        serving = threading.Thread(target=running.run_forever)
        serving.start()
        try:
            cs._Reports(running, gone).progress(1, 3, 0.5)  # lost, and not reported as a task error nobody saw
            cs._Reports(running, report).progress(2, 3, 0.5)
            fs.wait_until(lambda: sent, "the report")
        finally:
            running.call_soon_threadsafe(running.stop)
            serving.join(fs.PATIENCE)
            gc.collect()  # a task whose error nobody saw says so when it is collected
            running.close()
        self.assertEqual(sent, [(2, 3, json.dumps({"seconds": 0.5}))])
        self.assertEqual(troubles, [])

    def test_a_wait_for_reports_ends_when_its_call_is_cancelled_and_no_report_goes_after(self):
        sent = []

        async def scenario():
            stuck = asyncio.Event()

            async def report(done, total, message):
                if done == 1:
                    stuck.set()
                    await asyncio.Event().wait()  # a write that never ends
                sent.append(done)

            loop = asyncio.get_running_loop()
            reports = cs._Reports(loop, report)

            async def hand_over(done):  # from another thread, as the build does; a daemon, so a break cannot hang it
                handed = loop.create_future()
                threading.Thread(target=lambda: (reports.progress(done, 3, 0.5),
                                                 loop.call_soon_threadsafe(handed.set_result, None)),
                                 daemon=True).start()
                async with asyncio.timeout(fs.PATIENCE):
                    await handed  # by then the loop has taken the report: it runs what it is handed in order

            await hand_over(1)
            await stuck.wait()
            await hand_over(2)  # waits its turn behind the stuck one
            held = asyncio.all_tasks() - {asyncio.current_task()}  # the two reports' tasks, both waiting
            flushing = asyncio.create_task(reports.flush())
            await asyncio.sleep(0)
            flushing.cancel()  # as the call is when the input closes
            with self.assertRaises(asyncio.CancelledError):
                await flushing
            reports.drop()
            await hand_over(3)  # handed over after the call ended
            async with asyncio.timeout(fs.PATIENCE):
                await asyncio.wait(held)
            return [task.cancelled() for task in held], len(asyncio.all_tasks()) - 1

        # the stuck report and the one behind it are cancelled, and no task is left for the third
        self.assertEqual(asyncio.run(scenario()), ([True, True], 0))
        self.assertEqual(sent, [])

    def test_close_with_a_caller_at_the_head_of_the_queue_leaves_no_one_waiting(self):
        for case in ("holding the turn", "woken for the turn, not yet running"):
            with self.subTest(case):
                turns, told = cs.Turns(), []
                # closed from a daemon, so a test stuck holding the turn's lock cannot hang the cleanup either
                self.addCleanup(lambda turns=turns: threading.Thread(target=turns.close, daemon=True).start())

                def caller():
                    try:
                        with turns:
                            told.append("turn")
                    except cs.Closed:
                        told.append("closed")

                turns.acquire()
                head = threading.Thread(target=caller, daemon=True)  # a daemon, so a failed run hangs nothing
                head.start()
                fs.wait_until(lambda: turns.waiting() == 1, "the caller to be queued")
                if case == "holding the turn":
                    turns.close()  # this thread holds the turn; the queued caller waits behind it
                    head.join(fs.PATIENCE)
                    self.assertEqual(turns.waiting(), 0)
                    turns.release()
                else:
                    seen = []

                    def held():  # in a daemon, so a Turns whose lock is not re-entrant fails this test, not hangs it
                        with turns._changed:  # the turn's own lock: the woken caller cannot run until it is let go
                            turns.release()  # the caller is now at the head, woken for its turn
                            turns.close()
                            seen.append(turns.waiting())

                    holding = threading.Thread(target=held, daemon=True)
                    holding.start()
                    holding.join(fs.PATIENCE)
                    self.assertFalse(holding.is_alive(), "the turn's lock is not re-entrant")
                    self.assertEqual(seen, [1])  # woken, but still waiting until it runs
                    head.join(fs.PATIENCE)
                self.assertFalse(head.is_alive())
                self.assertEqual(told, ["closed"])
                self.assertEqual(turns.waiting(), 0)
                later = threading.Thread(target=caller, daemon=True)
                later.start()
                later.join(fs.PATIENCE)
                self.assertFalse(later.is_alive())  # told at once, no hang
                self.assertEqual(told, ["closed", "closed"])
                self.assertEqual(turns.waiting(), 0)

    def test_close_stops_a_running_build_before_its_next_piece_and_waits_for_it(self):
        self.write_many(3)
        searcher = self.searcher()
        inside, gate = threading.Event(), threading.Event()
        self.fake.between = lambda: (inside.set(), gate.wait(fs.PATIENCE))
        answers = []
        refreshing = threading.Thread(target=lambda: answers.append(searcher.refresh(self.root, self.files(), None,
                                                                                     True)))
        refreshing.start()
        inside.wait(fs.PATIENCE)
        closing = threading.Thread(target=searcher.close)
        closing.start()
        closing.join(0.1)
        self.assertTrue(closing.is_alive())  # close waits for the piece being encoded
        gate.set()
        closing.join(fs.PATIENCE)
        refreshing.join(fs.PATIENCE)
        self.assertEqual(answers, [{"outcome": "stopped"}])
        self.assertEqual(len(self.fake.encoded()), 1)
        self.assert_lock_free()


class ServerTest(Build):
    """The real server over stdio, with the stand-in model (tests/search/py/fake_server.py)."""

    def server(self, **settings):
        control = os.path.join(self.base, f"control-{len(os.listdir(self.base))}")
        os.mkdir(control)
        path = os.path.join(control, "settings.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"device": "cuda", "bfloat16": True, "control": control, **settings}, f)
        errors = open(os.path.join(control, "stderr.txt"), "wb")
        self.addCleanup(errors.close)
        wire = fs.Wire([sys.executable, "-I", "-B", str(FAKE_SERVER), path, self.index, self.lock,
                        os.path.join(self.base, "model")], errors)
        self.addCleanup(self.end, wire, control)
        return wire, control

    def end(self, wire, control):
        self.go(control)
        wire.close()

    def go(self, control):
        """Lets a paused server go on, and stop pausing."""
        for name in ("hold", "at"):
            if os.path.exists(os.path.join(control, name)):
                os.remove(os.path.join(control, name))

    def hold(self, control):
        open(os.path.join(control, "hold"), "w").close()

    def paused(self, control):
        fs.wait_until(lambda: os.path.exists(os.path.join(control, "at")), "the pause between two pieces")

    def paused_at(self, control, piece):
        """Waits until the build is held just after writing that piece's record."""
        def at():
            try:
                with open(os.path.join(control, "at"), encoding="utf-8") as f:
                    return f.read() == str(piece)
            except FileNotFoundError:
                return False
        fs.wait_until(at, f"the pause after piece {piece}")

    def refresh(self, wire, seen=None, files=None):
        files = self.files() if files is None else files
        return wire.call("refresh", {"root": self.root, "files": [list(f) for f in files], "seen": seen,
                                     "whole": True})

    def search(self, wire, question="x"):
        return wire.call("search_code", {"question": question})

    def status(self, wire):
        return wire.call("status", {})

    def test_a_search_is_answered_while_the_refresh_is_paused_between_two_pieces(self):
        self.write_many(3)
        wire, control = self.server()
        self.assertEqual(wire.outcome(self.refresh(wire))["outcome"], "published")
        for i in range(3):
            self.write(f"f{i}.ts", f"changed {i}\n")
        self.hold(control)
        refreshing = self.refresh(wire, cs.read_current(self.index))
        self.paused(control)
        answer = wire.outcome(self.search(wire))
        self.assertEqual(answer["outcome"], "found")
        self.assertEqual(answer["text"].count("\n"), 2)
        self.assertNotIn(("answer", refreshing), wire.order())
        self.go(control)
        self.assertEqual(wire.outcome(refreshing)["outcome"], "published")

    def test_a_search_sent_partway_through_many_small_pieces_is_answered_before_the_last_piece(self):
        many = 300
        self.write_many(many)
        wire, _ = self.server()
        self.assertEqual(wire.outcome(self.refresh(wire))["outcome"], "published")
        for i in range(many):
            self.write(f"f{i}.ts", f"changed {i}\n")
        refreshing = self.refresh(wire, cs.read_current(self.index))
        wire.wait_for_progress(refreshing, 1)
        asking = self.search(wire)
        self.assertEqual(wire.outcome(asking)["outcome"], "found")
        order = wire.order()
        before = order[:order.index(("answer", asking))].count(("progress", refreshing))
        self.assertLess(before, many)
        self.assertEqual(wire.outcome(refreshing)["outcome"], "published")

    def test_progress_comes_before_the_refreshs_answer(self):
        self.write_many(3)
        wire, _ = self.server()
        refreshing = self.refresh(wire)
        self.assertEqual(wire.outcome(refreshing)["outcome"], "published")
        order = [entry for entry in wire.order() if entry[1] == refreshing]
        self.assertEqual(order, [("progress", refreshing)] * 3 + [("answer", refreshing)])
        progress = wire.progress(refreshing)
        self.assertEqual([(p["progress"], p["total"]) for p in progress], [(1, 3), (2, 3), (3, 3)])
        self.assertTrue(all(json.loads(p["message"])["seconds"] >= 0 for p in progress))

    def test_progress_comes_in_order_before_the_answer_when_each_write_takes_its_time(self):
        # Covers writes still going once the build has ended; the next test covers writes while it runs.
        self.write_many(3)
        wire, _ = self.server(slow_reports=True)
        refreshing = self.refresh(wire)
        self.assertEqual(wire.outcome(refreshing)["outcome"], "published")
        # Everything is read in the order it was written, so by the answer every report before it has been read.
        order = [entry for entry in wire.order() if entry[1] == refreshing]
        self.assertEqual(order, [("progress", refreshing)] * 3 + [("answer", refreshing)])
        self.assertEqual([p["progress"] for p in wire.progress(refreshing)], [1, 2, 3])

    def test_progress_written_while_the_build_runs_comes_in_order_before_the_answer(self):
        self.write_many(3)
        wire, control = self.server(yielding_reports=True)
        self.hold(control)
        refreshing = self.refresh(wire)
        for piece in (1, 2):
            self.paused_at(control, piece)  # piece's record is written; its report is handed over once it goes on
            os.remove(os.path.join(control, "at"))
            self.paused_at(control, piece + 1)
            wire.wait_for_progress(refreshing, piece)  # written while the build still runs, held at the next piece
            self.assertNotIn(("answer", refreshing), wire.order())
        self.go(control)
        self.assertEqual(wire.outcome(refreshing)["outcome"], "published")
        order = [entry for entry in wire.order() if entry[1] == refreshing]
        self.assertEqual(order, [("progress", refreshing)] * 3 + [("answer", refreshing)])
        self.assertEqual([p["progress"] for p in wire.progress(refreshing)], [1, 2, 3])

    def test_a_progress_write_that_never_ends_holds_the_answer_until_the_input_closes(self):
        self.write_many(3)
        wire, control = self.server(stuck_reports=True)
        refreshing = self.refresh(wire)
        fs.wait_until(lambda: cs.read_current(self.index), "the build to publish")
        self.assertNotIn(("answer", refreshing), wire.order())  # never before its progress
        wire.proc.stdin.close()
        self.assertIn("error", wire.answer(refreshing))  # the call is ended by the closed input
        wire.proc.wait(fs.PATIENCE)
        self.assertTrue(os.path.exists(os.path.join(control, "exited")))
        self.assert_lock_free()

    def test_a_second_server_on_the_same_folder_is_told_busy_while_the_first_writes(self):
        self.write_many(2)
        first, control = self.server()
        self.hold(control)
        refreshing = self.refresh(first)
        self.paused(control)
        second, _ = self.server()
        self.assertEqual(second.outcome(self.refresh(second)), {"outcome": "busy"})
        self.go(control)
        self.assertEqual(first.outcome(refreshing)["outcome"], "published")

    def test_a_refresh_from_a_list_older_than_the_index_is_told_moved_and_a_fresh_one_publishes(self):
        self.write("a.ts", "alpha\n")
        first, _ = self.server()
        second, _ = self.server()
        one = first.outcome(self.refresh(first))["version"]
        old_list = self.files()
        self.write("new.ts", "new\n")
        two = first.outcome(self.refresh(first, one))["version"]
        self.assertEqual(second.outcome(self.refresh(second, one, old_list)), {"outcome": "moved", "current": two})
        self.assertEqual(sorted(p["file"] for p in self.current()[3]), ["a.ts", "new.ts"])  # the new file stays
        self.assertEqual(second.outcome(self.refresh(second, two))["outcome"], "published")
        self.assertEqual(sorted(p["file"] for p in self.current()[3]), ["a.ts", "new.ts"])

    def test_a_window_killed_outright_mid_build_keeps_the_lock_until_its_server_has_stopped(self):
        self.write_many(3)
        control = os.path.join(self.base, "control-killed")
        os.mkdir(control)
        settings = os.path.join(control, "settings.json")
        with open(settings, "w", encoding="utf-8") as f:
            json.dump({"device": "cuda", "bfloat16": True, "control": control}, f)
        call = os.path.join(control, "call.json")
        with open(call, "w", encoding="utf-8") as f:
            json.dump({"root": self.root, "files": [list(f) for f in self.files()], "seen": None, "whole": True}, f)
        self.hold(control)
        window = subprocess.Popen([sys.executable, "-I", "-B", str(FAKE_SERVER), "parent", settings, self.index,
                                   self.lock, os.path.join(self.base, "model"), call],
                                  stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(lambda: (self.go(control), window.stdin.close(), window.kill(), window.wait()))
        self.paused(control)
        window.kill()
        window.wait()
        self.assertIsNone(cs.try_lock(self.lock))  # the paused writer still holds it
        second, _ = self.server()
        self.assertEqual(second.outcome(self.refresh(second)), {"outcome": "busy"})
        self.go(control)
        fs.wait_until(lambda: os.path.exists(os.path.join(control, "exited")), "the first server to exit")
        self.assertIsNone(cs.read_current(self.index))  # it stopped, and published nothing
        self.assertEqual(second.outcome(self.refresh(second))["outcome"], "published")

    def test_a_cancelled_refresh_stops_its_build_before_the_next_piece_and_the_server_carries_on(self):
        self.write_many(3)
        wire, control = self.server()
        self.hold(control)
        refreshing = self.refresh(wire)
        self.paused(control)
        wire.cancel(refreshing)
        wire.outcome(self.status(wire))  # the cancel, sent first, has been taken in
        self.go(control)

        def free():
            lock = cs.try_lock(self.lock)
            if lock is not None:
                lock.close()
            return lock is not None

        fs.wait_until(free, "the build to let go of the lock")
        self.assertIsNone(cs.read_current(self.index))
        (name,) = self.versions()
        _, vectors = cs._read_journal(os.path.join(self.index, name, cs.JOURNAL), WIDTH)
        self.assertEqual(len(vectors), 1)  # the piece it was paused after, and no other
        self.assertEqual(wire.outcome(self.search(wire)), {"outcome": "no index"})  # the server is still there
        self.assertEqual(wire.outcome(self.refresh(wire))["outcome"], "published")

    def test_closing_the_servers_input_while_the_model_still_loads_ends_it(self):
        wire, control = self.server(hold_load=True)
        asking = wire.call("status", {})
        searching = self.search(wire)
        wire.proc.stdin.close()
        wire.answer(asking)  # each call is ended by the closed input
        wire.answer(searching)
        try:
            wire.proc.wait(fs.PATIENCE)  # the load never ends: load-go is made only after this
        except subprocess.TimeoutExpired:
            wire.proc.kill()
            self.fail("the server did not exit while its model was still loading")
        self.assertTrue(os.path.exists(os.path.join(control, "exited")))
        self.assertFalse(os.path.exists(os.path.join(control, "load-go")))

    def test_closing_the_servers_input_mid_build_ends_it_before_the_next_piece(self):
        self.write_many(3)
        wire, control = self.server()
        self.hold(control)
        refreshing = self.refresh(wire)
        self.paused(control)
        wire.proc.stdin.close()
        wire.answer(refreshing)  # the call is ended by the closed input
        self.go(control)
        wire.proc.wait(fs.PATIENCE)
        self.assertTrue(os.path.exists(os.path.join(control, "exited")))
        self.assertIsNone(cs.read_current(self.index))
        (name,) = self.versions()
        _, vectors = cs._read_journal(os.path.join(self.index, name, cs.JOURNAL), WIDTH)
        self.assertEqual(len(vectors), 1)  # the piece it was paused after, and no other
        self.assert_lock_free()


if __name__ == "__main__":
    unittest.main()
