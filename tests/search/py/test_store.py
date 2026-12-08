"""Release 11 step 3: index versions on disk. The build lock, the journal of an unfinished version, finished versions,
CURRENT and the "published" note, the checks before use, and the clean-up (design, "The index", "Checked before use",
"A search", "Old versions" and "Quitting"; plan 2b items 5, 15, 25, 30 and 36).

Every file a test makes is inside a temp folder it made and removes. Links are made only to folders the test made, and
the test removes them itself, without following them, before it removes its folder. Nothing really waits for the 1.4 s
limit: the clock and the reading of CURRENT are stand-ins wherever a wait or a refusal is needed.
"""
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

HERE = Path(__file__).resolve().parent
HELPER = HERE / "killed_writer.py"


def load(path, name):
    sys.dont_write_bytecode = True  # no search/__pycache__ (see test_copied.py)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


kw = load(HELPER, "killed_writer")
cs = kw.cs  # the same search/code_search.py the helper process runs
WIDTH = kw.WIDTH
NAME_A = "gen-20200101T000000000001Z"  # names of the exact form, with no folder behind them
NAME_B = "gen-20200101T000000000002Z"


class Clock:
    """Stands in for time: a sleep only moves the clock on. Waiting far past the limit fails the test, so code that
    retries without its limit fails rather than hangs."""

    def __init__(self):
        self.t = 0.0

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        if self.t > 10 * cs.CURRENT_LIMIT:
            raise AssertionError("still retrying far past the limit")


class Unpickled:
    """Loading this from a pickle makes a folder, so a test can tell whether a pickle was loaded."""

    def __init__(self, path):
        self.path = path

    def __reduce__(self):
        return os.mkdir, (self.path,)


def refused(times, error):
    """Stands in for reading CURRENT: raises `error` for the first `times` reads (every read when None), then reads."""
    real = cs._open_current
    count = [0]

    def read(path):
        count[0] += 1
        if times is None or count[0] <= times:
            raise error(13, "refused", path)
        return real(path)

    return read


def answers(*names):
    """Stands in for reading CURRENT: gives these names, one per read."""
    left = list(names)
    return lambda path: left.pop(0)


def link_folder(target, at):
    """A link to a folder: a junction on Windows, which needs no special rights, a symbolic link elsewhere."""
    if os.name == "nt":
        import _winapi

        _winapi.CreateJunction(str(target), str(at))
    else:
        os.symlink(target, at, target_is_directory=True)


class Store(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="tachi-search-store-")
        self.links = []
        self.addCleanup(self.remove_base)
        self.index = os.path.join(self.base, "index")
        os.mkdir(self.index)
        self.lock = os.path.join(self.base, "build.lock")
        self.clock = Clock()
        for name, value in (("_now", self.clock.now), ("_sleep", self.clock.sleep)):
            patch = mock.patch.object(cs, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def remove_base(self):
        for at in self.links:  # the link itself, never what it points at
            if os.path.lexists(at):
                os.rmdir(at) if os.name == "nt" else os.unlink(at)
        shutil.rmtree(self.base)

    def link(self, target, at):
        link_folder(target, at)
        self.links.append(at)

    def patch(self, name, value):
        patch = mock.patch.object(cs, name, value)
        patch.start()
        self.addCleanup(patch.stop)

    def version(self, n=3, index=None, fallback=False):
        """A finished version of pieces 0 to n-1, not published; returns its name."""
        journal = cs.start(index or self.index, kw.ENCODER, fallback, WIDTH)
        for i in range(n):
            journal.add(*kw.piece(i))
        journal.finish(np.array([kw.piece(i)[1] for i in range(n)], dtype=np.float32), [kw.part(i) for i in range(n)])
        return journal.name

    def versions(self):
        return sorted(n for n in os.listdir(self.index) if cs.VERSION.fullmatch(n))

    def kill_at(self, point, n=3):
        """Runs the helper to `point`, kills it outright, and returns the name of the version it was writing."""
        helper = self.helper(point, n)
        line = helper.stdout.readline().split()
        helper.kill()
        _, errors = helper.communicate()
        self.assertEqual(line[:2], ["at", point], errors)
        return line[2]

    def helper(self, point, n):
        args = [sys.executable, "-I", "-B", str(HELPER), point, self.index, self.lock, str(n)]
        pipe = subprocess.PIPE
        return subprocess.Popen(args, stdin=pipe, stdout=pipe, stderr=pipe, text=True)

    def assert_every_vector(self, work, name, n=3):
        record, vectors = work[name]
        self.assertEqual(record, {"encoder": kw.ENCODER, "fallback": False})
        self.assertEqual(sorted(vectors), sorted(kw.piece(i)[0] for i in range(n)))
        for i in range(n):
            key, vector = kw.piece(i)
            np.testing.assert_array_equal(vectors[key], np.array(vector, dtype=np.float32))


class LockTest(Store):
    def test_refused_while_another_process_holds_it_and_taken_once_that_one_is_killed(self):
        holder = self.helper("hold", 0)
        try:
            self.assertEqual(holder.stdout.readline().strip(), "took")
            self.assertIsNone(cs.try_lock(self.lock))
        finally:
            holder.kill()
            holder.communicate()
        lock = cs.try_lock(self.lock)
        self.assertIsNotNone(lock)
        lock.close()

    def test_refused_while_this_process_holds_it_and_taken_once_let_go(self):
        lock = cs.try_lock(self.lock)
        self.assertIsNotNone(lock)
        self.assertIsNone(cs.try_lock(self.lock))
        args = [sys.executable, "-I", "-B", str(HELPER), "hold", self.index, self.lock, "0"]
        other = subprocess.run(args, input="", capture_output=True, text=True)
        self.assertEqual(other.stdout.strip(), "busy", other.stderr)
        lock.close()
        again = cs.try_lock(self.lock)
        self.assertIsNotNone(again)
        again.close()


class SwitchTest(Store):
    def test_the_switch_and_clean_up_keep_exactly_two_versions(self):
        first = self.version()
        cs.publish(self.index, first)
        self.assertEqual(self.versions(), [first])
        second = self.version()
        cs.publish(self.index, second)
        self.assertEqual(self.versions(), [first, second])
        cs.start(self.index, kw.ENCODER, False, WIDTH).close()  # an unfinished folder
        self.version()  # a finished one, never published
        third = self.version()
        cs.publish(self.index, third)
        self.assertEqual(self.versions(), [second, third])
        fourth = self.version()
        cs.publish(self.index, fourth)
        self.assertEqual(self.versions(), [third, fourth])
        self.assertEqual(cs.read_current(self.index), fourth)
        self.assertTrue(os.path.isfile(os.path.join(self.index, cs.NOTE)))
        self.assertEqual(cs.saved_work(self.index, fourth, WIDTH), {})

    def test_names_not_of_the_form_are_never_opened_or_deleted(self):
        whole = self.version(index=self.make("other"))
        wrong = ["gen-1", whole + ".old", "GEN" + whole[3:], "gen-" + chr(0x661) * 8 + whole[12:], "x" + whole]
        for name in wrong:  # each a copy of a whole, valid version
            shutil.copytree(os.path.join(self.base, "other", whole), os.path.join(self.index, name))
        open(os.path.join(self.index, NAME_A), "w").close()  # a plain file with a correct name
        for name in wrong + [os.path.join(self.base, "other", whole), os.path.join("..", "other", whole)]:
            with self.subTest(current=name):
                self.write(cs.CURRENT, name)
                self.assertIsNone(cs.load_current(self.index, WIDTH))  # not published: no index yet
                self.write(cs.NOTE, "")
                with self.assertRaises(cs.Damaged):
                    cs.load_current(self.index, WIDTH)
                os.remove(os.path.join(self.index, cs.NOTE))
        self.assertEqual(cs.saved_work(self.index, None, WIDTH), {})
        os.remove(os.path.join(self.index, cs.CURRENT))
        for _ in range(3):
            cs.publish(self.index, self.version())
        left = os.listdir(self.index)
        for name in wrong + [NAME_A]:
            self.assertIn(name, left)

    def test_the_clean_up_removes_a_link_inside_an_old_version_without_following_it(self):
        target = self.make("target")
        self.write_at(os.path.join(target, "keep.txt"), "kept")
        old = self.version()
        cs.publish(self.index, old)
        self.link(target, os.path.join(self.index, old, "inner"))
        cs.publish(self.index, self.version())
        cs.publish(self.index, self.version())
        self.assertNotIn(old, os.listdir(self.index))
        self.assertEqual(Path(target, "keep.txt").read_text(), "kept")

    def test_the_clean_up_leaves_a_correctly_named_link_and_what_it_points_at(self):
        target = self.make("target")
        self.write_at(os.path.join(target, "keep.txt"), "kept")
        self.link(target, os.path.join(self.index, NAME_A))
        for _ in range(3):
            cs.publish(self.index, self.version())
        self.assertTrue(os.path.lexists(os.path.join(self.index, NAME_A)))
        self.assertEqual(Path(target, "keep.txt").read_text(), "kept")

    def test_a_correctly_named_link_to_a_whole_version_is_refused_and_gives_no_saved_work(self):
        other = self.make("other")
        whole = self.version(index=other)
        self.link(os.path.join(other, whole), os.path.join(self.index, NAME_A))
        self.assertEqual(cs.saved_work(self.index, None, WIDTH), {})
        self.write(cs.CURRENT, NAME_A)
        self.assertIsNone(cs.read_current(self.index))  # not a finished version: not published
        self.write(cs.NOTE, "")
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)
        for _ in range(3):
            cs.publish(self.index, self.version())
        self.assertEqual(sorted(os.listdir(os.path.join(other, whole))), sorted(cs.FINISHED))
        self.assertEqual(self.version_in(other, whole).shape, (3, WIDTH))

    @unittest.skipUnless(os.name == "nt", "only Windows refuses to delete a file that is open")
    def test_a_delete_refused_because_a_file_is_in_use_is_left_for_next_time(self):
        old = self.version()
        cs.publish(self.index, old)
        with open(os.path.join(self.index, old, cs.PARTS), "rb"):
            cs.publish(self.index, self.version())
            cs.publish(self.index, self.version())
            self.assertIn(old, os.listdir(self.index))
        cs.publish(self.index, self.version())
        self.assertNotIn(old, os.listdir(self.index))
        self.assertEqual(len(self.versions()), 2)

    def make(self, name):
        folder = os.path.join(self.base, name)
        os.mkdir(folder)
        return folder

    def write(self, name, text):
        self.write_at(os.path.join(self.index, name), text)

    def write_at(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def version_in(self, index, name):
        self.write_at(os.path.join(index, cs.CURRENT), name)
        return cs.load_current(index, WIDTH)[2]


class JournalTest(Store):
    def test_a_record_cut_short_by_a_kill_is_dropped_and_every_earlier_one_kept(self):
        name = self.kill_at("mid-record")
        self.assertEqual(self.versions(), [name])
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), name)

    def test_a_last_record_that_fails_its_check_is_dropped(self):
        journal = self.journal(3)
        record = bytearray(cs._record(*kw.piece(3)))
        record[-1] ^= 1
        journal.file.write(record)
        journal.close()
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), journal.name)

    def test_a_bad_record_in_the_middle_gives_nothing(self):
        journal = self.journal(3)
        journal.close()
        path = os.path.join(self.index, journal.name, cs.JOURNAL)
        data = bytearray(Path(path).read_bytes())
        data[-len(cs._record(*kw.piece(0))) - 5] ^= 1  # inside the second of three records
        Path(path).write_bytes(data)
        self.assertEqual(cs.saved_work(self.index, None, WIDTH), {})

    def test_a_vector_that_is_not_a_finite_number_gives_nothing(self):
        journal = self.journal(2)
        journal.file.write(cs._record(kw.piece(2)[0], [float("nan")] * WIDTH))  # as damage would leave it
        journal.add(*kw.piece(3))
        journal.close()
        self.assertEqual(cs.saved_work(self.index, None, WIDTH), {})

    def test_add_refuses_a_vector_that_is_not_a_finite_number_and_the_journal_stays_whole(self):
        journal = self.journal(2)
        too_big = float(np.finfo(np.float32).max) * 2  # finite, but no float32 holds it
        for bad in (float("nan"), float("inf"), float("-inf"), too_big, -too_big):
            with self.subTest(bad), self.assertRaises(ValueError):
                journal.add(kw.piece(2)[0], [0.0, bad, 0.0, 0.0])
        journal.add(*kw.piece(2))
        journal.close()
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), journal.name)

    def test_finish_refuses_vectors_that_are_not_finite_numbers_and_leaves_the_version_unfinished(self):
        journal = self.journal(3)
        vectors = np.array([kw.piece(i)[1] for i in range(3)], dtype=np.float32)
        vectors[2, 1] = np.inf
        with self.assertRaises(ValueError):
            journal.finish(vectors, [kw.part(i) for i in range(3)])
        journal.close()
        self.assertEqual(os.listdir(os.path.join(self.index, journal.name)), [cs.JOURNAL])
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), journal.name)

    def test_a_journal_of_another_width_gives_nothing(self):
        self.journal(3).close()
        self.assertEqual(cs.saved_work(self.index, None, WIDTH + 1), {})

    def test_the_journal_records_a_fallback_to_float32(self):
        journal = cs.start(self.index, cs.encoder("float32"), True, WIDTH)
        journal.add(*kw.piece(0))
        journal.close()
        record, vectors = cs.saved_work(self.index, None, WIDTH)[journal.name]
        self.assertEqual(record, {"encoder": cs.encoder("float32"), "fallback": True})
        self.assertEqual(list(vectors), [kw.piece(0)[0]])

    def journal(self, n):
        journal = cs.start(self.index, kw.ENCODER, False, WIDTH)
        for i in range(n):
            journal.add(*kw.piece(i))
        return journal


class PublishTest(Store):
    def test_killed_after_the_marker_it_is_no_index_yet_and_saved_work_with_every_vector(self):
        name = self.kill_at("after-marker")
        self.assertIsNone(cs.read_current(self.index))
        self.assertIsNone(cs.load_current(self.index, WIDTH))
        self.assertEqual(self.clock.t, 0)  # at once, with no wait
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), name)

    def test_a_replace_refused_past_the_limit_fails_and_leaves_saved_work_with_every_vector(self):
        name = self.version()

        def refuse(source, target):
            raise PermissionError(13, "refused", target)

        self.patch("_replace", refuse)
        with self.assertRaises(cs.PublishFailed):
            cs.publish(self.index, name)
        self.assertGreaterEqual(self.clock.t, cs.CURRENT_LIMIT)
        self.assertLess(self.clock.t, cs.CURRENT_LIMIT + 2 * cs.CURRENT_RETRY)
        self.assertEqual(sorted(os.listdir(self.index)), [name])  # no CURRENT, no note, no leftover .tmp
        self.assertIsNone(cs.load_current(self.index, WIDTH))
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), name)

    def test_a_replace_failing_another_way_fails_the_publish_and_leaves_no_temporary_file(self):
        name = self.version()

        def fail(source, target):
            raise OSError(5, "input/output error", target)

        self.patch("_replace", fail)
        with self.assertRaises(cs.PublishFailed):
            cs.publish(self.index, name)
        self.assertEqual(sorted(os.listdir(self.index)), [name])  # no CURRENT, no note, no leftover .tmp
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), name)

    def test_a_failure_writing_the_name_of_the_version_before_fails_the_publish_cleanly(self):
        first = self.version()
        cs.publish(self.index, first)
        second = self.version()
        os.mkdir(os.path.join(self.index, second, cs.PREVIOUS))  # so the file cannot be written
        with self.assertRaises(cs.PublishFailed):
            cs.publish(self.index, second)
        self.assertEqual(cs.read_current(self.index), first)
        self.assertEqual(sorted(n for n in os.listdir(self.index) if n.startswith(cs.CURRENT)), [cs.CURRENT])

    def test_a_finished_version_holds_only_its_four_files(self):
        name = self.version()
        self.assertEqual(sorted(os.listdir(os.path.join(self.index, name))), sorted(cs.FINISHED))

    def test_killed_between_the_marker_and_the_journal_delete_it_still_reads_as_finished(self):
        name = self.version()
        other = cs.start(self.index, kw.ENCODER, False, WIDTH)
        other.add(*kw.piece(7))  # a journal holding something else: it must not be read
        other.close()
        shutil.copyfile(os.path.join(self.index, other.name, cs.JOURNAL), os.path.join(self.index, name, cs.JOURNAL))
        shutil.rmtree(os.path.join(self.index, other.name))
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), name)
        cs.publish(self.index, name)
        self.assertEqual(cs.load_current(self.index, WIDTH)[2].shape, (3, WIDTH))

    def test_the_version_before_is_the_one_recorded_at_publish_even_with_a_leftover_between(self):
        first = self.version()
        cs.publish(self.index, first)
        second = self.version()
        cs.publish(self.index, second)
        # A finished version never published, whose delete was refused, named between the two
        number = f"{int(first[4:12] + first[13:25]) + 1:020d}"
        between = f"gen-{number[:8]}T{number[8:]}Z"
        self.assertTrue(first < between < second)
        os.rename(os.path.join(self.index, self.version()), os.path.join(self.index, between))
        work = cs.saved_work(self.index, second, WIDTH)
        self.assertEqual(list(work), [between])  # the real version before, `first`, is not offered
        self.assert_every_vector(work, between)

    def test_a_replace_refused_for_a_moment_is_retried(self):
        name = self.version()
        real, count = os.replace, [0]

        def refuse_twice(source, target):
            count[0] += 1
            if count[0] <= 2:
                raise PermissionError(13, "refused", target)
            real(source, target)

        self.patch("_replace", refuse_twice)
        cs.publish(self.index, name)
        self.assertEqual(cs.read_current(self.index), name)

    def test_killed_after_a_first_switch_it_still_reads_as_published(self):
        name = self.kill_at("after-switch")
        self.assertFalse(os.path.exists(os.path.join(self.index, cs.NOTE)))
        loaded = cs.load_current(self.index, WIDTH)
        self.assertEqual(loaded[0], name)
        self.assertEqual(loaded[2].shape, (3, WIDTH))

    def test_after_that_kill_the_next_publish_writes_the_note_first_and_a_reader_retries_during_its_switch(self):
        first = self.kill_at("after-switch")
        second = self.version()
        seen = {}
        real = os.replace

        def switch(source, target):
            seen["note"] = os.path.exists(os.path.join(self.index, cs.NOTE))
            with mock.patch.object(cs, "_open_current", refused(2, PermissionError)):
                seen["reader"] = cs.load_current(self.index, WIDTH)[0]
            seen["waited"] = self.clock.t
            real(source, target)

        self.patch("_replace", switch)
        cs.publish(self.index, second)
        self.assertEqual(seen["note"], True)
        self.assertEqual(seen["reader"], first)  # not "no index yet"
        self.assertGreater(seen["waited"], 0)
        self.assertEqual(cs.read_current(self.index), second)

    def test_after_that_kill_with_current_unreadable_it_is_no_index_yet_and_gives_every_vector(self):
        name = self.kill_at("after-switch")
        with mock.patch.object(cs, "_open_current", refused(None, PermissionError)):
            self.assertIsNone(cs.load_current(self.index, WIDTH))
        os.remove(os.path.join(self.index, cs.CURRENT))
        self.assertIsNone(cs.load_current(self.index, WIDTH))
        self.assertEqual(self.clock.t, 0)
        self.assert_every_vector(cs.saved_work(self.index, None, WIDTH), name)

    def test_a_publish_keeps_the_version_before_out_of_saved_work_and_offers_the_rest(self):
        first = self.version()
        cs.publish(self.index, first)
        second = self.version()
        cs.publish(self.index, second)
        unpublished = self.version()
        work = cs.saved_work(self.index, second, WIDTH)
        self.assertEqual(list(work), [unpublished])
        self.assert_every_vector(work, unpublished)


class ChecksTest(Store):
    def damaged(self, file, write):
        """Publishes a whole version, then replaces one of its files by what `write` writes."""
        name = self.version()
        cs.publish(self.index, name)
        with open(os.path.join(self.index, name, file), "wb") as f:
            write(f)

    def test_damaged_vectors_and_a_damaged_list_of_pieces_are_each_an_error(self):
        good = np.array([kw.piece(i)[1] for i in range(3)], dtype=np.float32)
        nan, inf = good.copy(), good.copy()
        nan[1, 2] = np.nan
        inf[0, 0] = np.inf
        cases = {
            "vectors not a table": (cs.VECTORS, lambda f: f.write(b"not a table")),
            "vectors cut short": (cs.VECTORS, lambda f: np.save(f, good) or f.truncate(f.tell() - 8)),
            "vectors holding a not-a-number": (cs.VECTORS, lambda f: np.save(f, nan)),
            "vectors holding an infinity": (cs.VECTORS, lambda f: np.save(f, inf)),
            "vectors of another width": (cs.VECTORS, lambda f: np.save(f, np.zeros((3, WIDTH + 1), np.float32))),
            "a row too few": (cs.VECTORS, lambda f: np.save(f, good[:2])),
            "one row": (cs.VECTORS, lambda f: np.save(f, good[0])),
            "whole numbers": (cs.VECTORS, lambda f: np.save(f, good.astype(np.int32))),
            "list not JSON": (cs.PARTS, lambda f: f.write(b"[{")),
            "list not a list": (cs.PARTS, lambda f: f.write(b"{}")),
            "a piece naming no file": (cs.PARTS, self.parts(file="")),
            "a first line after the last": (cs.PARTS, self.parts(first=3, last=2)),
            "a line that is not a number": (cs.PARTS, self.parts(first="1")),
            "a piece with no key": (cs.PARTS, self.parts(key=None)),
            "record not JSON": (cs.RECORD, lambda f: f.write(b"{")),
            "record naming no encoder": (cs.RECORD, lambda f: f.write(b'{"fallback": false}')),
        }
        for label, (file, write) in cases.items():
            with self.subTest(label):
                self.damaged(file, write)
                with self.assertRaises(cs.Damaged):
                    cs.load_current(self.index, WIDTH)

    def test_a_pickle_in_place_of_the_vectors_is_never_loaded(self):
        made = os.path.join(self.base, "made-by-the-pickle")
        self.damaged(cs.VECTORS, lambda f: np.save(f, np.array([Unpickled(made)], dtype=object), allow_pickle=True))
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)
        self.assertFalse(os.path.exists(made))

    def parts(self, **change):
        def write(f):
            parts = [kw.part(i) for i in range(3)]
            parts[1].update(change)
            parts[1] = {k: v for k, v in parts[1].items() if v is not None}
            f.write(cs.json.dumps(parts).encode("utf-8"))

        return write

    def test_a_published_index_whose_current_is_missing_for_a_moment_is_found(self):
        name = self.version()
        cs.publish(self.index, name)
        self.patch("_open_current", refused(3, FileNotFoundError))
        self.assertEqual(cs.load_current(self.index, WIDTH)[0], name)
        self.assertGreater(self.clock.t, 0)

    def test_current_missing_past_the_limit_is_an_error(self):
        cs.publish(self.index, self.version())
        self.patch("_open_current", refused(None, FileNotFoundError))
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)
        self.assertGreaterEqual(self.clock.t, cs.CURRENT_LIMIT)
        self.assertLess(self.clock.t, cs.CURRENT_LIMIT + 2 * cs.CURRENT_RETRY)

    def test_current_refused_past_the_limit_is_an_error(self):
        cs.publish(self.index, self.version())
        self.patch("_open_current", refused(None, PermissionError))
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)
        self.assertGreaterEqual(self.clock.t, cs.CURRENT_LIMIT)
        self.assertLess(self.clock.t, cs.CURRENT_LIMIT + 2 * cs.CURRENT_RETRY)

    def test_a_file_that_cannot_be_opened_is_reported_as_unreadable_not_as_missing(self):
        cs.publish(self.index, self.version())
        real = cs._read

        def refuse_record(folder, name):
            if name == cs.RECORD:
                raise PermissionError(13, "refused", name)
            return real(folder, name)

        self.patch("_read", refuse_record)
        with self.assertRaises(cs.Damaged) as raised:
            cs.load_current(self.index, WIDTH)
        self.assertIn("could not be read", str(raised.exception))
        self.assertNotIn("not there", str(raised.exception))

    def test_a_folder_named_current_reads_as_damaged(self):
        cs.publish(self.index, self.version())
        os.remove(os.path.join(self.index, cs.CURRENT))
        os.mkdir(os.path.join(self.index, cs.CURRENT))
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)
        os.remove(os.path.join(self.index, cs.NOTE))
        self.assertIsNone(cs.load_current(self.index, WIDTH))  # not published: no index yet

    def test_a_real_folder_named_current_is_replaced_by_the_next_publish(self):
        cs.publish(self.index, self.version())
        os.remove(os.path.join(self.index, cs.CURRENT))
        os.mkdir(os.path.join(self.index, cs.CURRENT))
        self.write_at(os.path.join(self.index, cs.CURRENT, "inside.txt"), "x")
        name = self.version()
        cs.publish(self.index, name)
        self.assertEqual(cs.load_current(self.index, WIDTH)[0], name)

    def test_a_link_named_current_is_not_followed_and_the_publish_fails_saying_so(self):
        target = os.path.join(self.base, "target")
        os.mkdir(target)
        self.write_at(os.path.join(target, "keep.txt"), "kept")
        cs.publish(self.index, self.version())
        os.remove(os.path.join(self.index, cs.CURRENT))
        self.link(target, os.path.join(self.index, cs.CURRENT))
        with self.assertRaises(cs.PublishFailed) as raised:
            cs.publish(self.index, self.version())
        self.assertEqual(str(raised.exception), os.path.join(self.index, "CURRENT")
                         + " is a link, which Tachikoma never follows; remove it by hand.")
        self.assertEqual(Path(target, "keep.txt").read_text(), "kept")
        self.assertEqual(os.listdir(target), ["keep.txt"])
        self.assertTrue(os.path.lexists(os.path.join(self.index, cs.CURRENT)))

    def write_at(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def test_current_that_is_a_folder_as_posix_reports_it_is_damaged_at_once(self):
        cs.publish(self.index, self.version())
        self.patch("_open_current", refused(None, IsADirectoryError))
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)
        self.assertEqual(self.clock.t, 0)

    def test_with_nothing_published_it_is_no_index_yet_at_once(self):
        cs.start(self.index, kw.ENCODER, False, WIDTH).close()
        self.version()
        self.assertIsNone(cs.load_current(self.index, WIDTH))
        self.patch("_open_current", refused(None, PermissionError))
        self.assertIsNone(cs.load_current(self.index, WIDTH))
        self.assertEqual(self.clock.t, 0)

    def test_the_reader_follows_current_while_it_moves_and_errors_on_the_same_gone_version_twice(self):
        name = self.version()
        cs.publish(self.index, name)
        self.patch("_open_current", answers(NAME_A, NAME_B, name))
        self.assertEqual(cs.load_current(self.index, WIDTH)[0], name)
        self.patch("_open_current", answers(NAME_A, NAME_B, NAME_B))
        with self.assertRaises(cs.Damaged):
            cs.load_current(self.index, WIDTH)

    def test_an_empty_version_loads(self):
        name = self.version(n=0)
        cs.publish(self.index, name)
        loaded_name, record, vectors, parts = cs.load_current(self.index, WIDTH)
        self.assertEqual((loaded_name, vectors.shape, parts), (name, (0, WIDTH), []))
        self.assertEqual(record, {"encoder": kw.ENCODER, "fallback": False})

    def test_a_whole_version_loads_with_its_record_vectors_and_pieces(self):
        name = self.version(fallback=True)
        cs.publish(self.index, name)
        loaded_name, record, vectors, parts = cs.load_current(self.index, WIDTH)
        self.assertEqual((loaded_name, record), (name, {"encoder": kw.ENCODER, "fallback": True}))
        self.assertEqual(vectors.dtype, np.float32)
        np.testing.assert_array_equal(vectors, np.array([kw.piece(i)[1] for i in range(3)], dtype=np.float32))
        self.assertEqual(parts, [kw.part(i) for i in range(3)])

    def test_current_or_the_note_that_is_a_link_is_never_followed_and_cannot_be_read(self):
        """As Tachikoma's own reader (src/search/published.ts; the user's choice at step 12's review): a CURRENT or a
        note that is a link is damage, whether or not an index was published, and is never opened."""
        name = self.version()
        target = os.path.join(self.base, "target")
        os.mkdir(target)
        cs.publish(self.index, name)
        os.remove(os.path.join(self.index, cs.NOTE))
        self.link(target, os.path.join(self.index, cs.NOTE))
        with self.assertRaises(cs.Damaged) as raised:
            cs.read_current(self.index)
        self.assertIn("link", str(raised.exception))
        self.assertEqual(self.clock.t, 0)
        os.rmdir(os.path.join(self.index, cs.NOTE))  # the junction itself
        self.links.remove(os.path.join(self.index, cs.NOTE))
        os.remove(os.path.join(self.index, cs.CURRENT))
        self.link(target, os.path.join(self.index, cs.CURRENT))
        with self.assertRaises(cs.Damaged) as raised:
            cs.read_current(self.index)  # not published: the link is damage all the same
        self.assertIn("link", str(raised.exception))
        self.assertEqual(self.clock.t, 0)

    def test_a_publish_over_a_note_that_is_a_link_fails_saying_so_and_follows_nothing(self):
        target = os.path.join(self.base, "target")
        os.mkdir(target)
        self.write_at(os.path.join(target, "keep.txt"), "kept")
        first = self.version()
        cs.publish(self.index, first)
        os.remove(os.path.join(self.index, cs.NOTE))
        self.link(target, os.path.join(self.index, cs.NOTE))
        with self.assertRaises(cs.PublishFailed) as raised:
            cs.publish(self.index, self.version())
        self.assertEqual(str(raised.exception), os.path.join(self.index, "PUBLISHED")
                         + " is a link, which Tachikoma never follows; remove it by hand.")
        self.assertEqual(Path(self.index, cs.CURRENT).read_text(), first)
        self.assertEqual(os.listdir(target), ["keep.txt"])

    def test_a_record_that_is_not_utf8_cannot_be_read(self):
        """Read as strict UTF-8, as Tachikoma's own reader reads it (the user's choice at step 12's review); a UTF-8
        mark at the start is allowed, as both allow it."""
        name = self.version()
        cs.publish(self.index, name)
        record = os.path.join(self.index, name, cs.RECORD)
        text = json.dumps({"encoder": kw.ENCODER, "fallback": False})
        for encoding in ("utf-16", "utf-32"):
            with self.subTest(encoding):
                with open(record, "wb") as f:
                    f.write(text.encode(encoding))
                self.assertIsNone(cs._version_record(self.index, name))
                with self.assertRaises(cs.Damaged):
                    cs.load_current(self.index, WIDTH)
        with open(record, "wb") as f:
            f.write(text.encode("utf-8-sig"))
        self.assertEqual(cs._version_record(self.index, name), {"encoder": kw.ENCODER, "fallback": False})
        self.assertEqual(cs.load_current(self.index, WIDTH)[0], name)


if __name__ == "__main__":
    unittest.main()
