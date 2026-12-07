"""Release 11 step 5: building and refreshing an index (design, "What happens when", "Out of graphics memory during a
build", "A fallback is stable, not a mismatch" and "An index from an older version"; plan step 5 and 2b items 10 and
23-35; the user's answers Q2 (a), Q3 (a), Q13 (ii) (a), Q14 (b), and the 40 MB margin chosen after measurement 8).

Every build here uses tests/search/py/fake_model.py in place of the model, its tokenizer and PyTorch's card; PyTorch is
never loaded and no graphics card is touched. Every file a test makes is inside a temp folder it made and removes. Links
are made only to folders the test made, and the test removes them itself, without following them.
"""
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

HERE = Path(__file__).resolve().parent
FAKE = HERE / "fake_model.py"


def load(path, name):
    sys.dont_write_bytecode = True  # no search/__pycache__ (see test_copied.py)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fm = load(FAKE, "fake_model")
cs = fm.cs  # the same search/code_search.py the helper process runs
WIDTH = fm.WIDTH
MB = 2**20
MARGIN = 40 * MB  # the user's margin after measurement 8 (design, "Measured" 8), MB being 2^20 bytes
NAME_A = "gen-20200101T000000000001Z"  # a name of the exact form, with no folder behind it


def key_of(text, precision):
    """A part's key as the design gives it: the SHA-256 of the encoder and the model input together."""
    return hashlib.sha256((json.dumps(cs.encoder(precision), sort_keys=True) + "\n" + text).encode("utf-8")).hexdigest()


def doc(title, text):
    return f"title: {title}{fm.JOIN}{text}"


def cut(text, room):
    """(first line, last line, text) of each part the copied fit makes of a whole-file piece at `room` words: each part
    from its first word to the next part's first word, the last to the end; lines found by counting line feeds."""
    starts = [m.start() for m in re.finditer(r"\S+", text)][::room]
    ends = starts[1:] + [len(text)]
    return [(text.count("\n", 0, a) + 1, text.count("\n", 0, b - 1) + 1, text[a:b]) for a, b in zip(starts, ends)]


class Clock:
    """Stands in for time: a sleep only moves the clock on, and waiting far past the limit fails the test."""

    def __init__(self):
        self.t = 0.0

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        if self.t > 10 * cs.CURRENT_LIMIT:
            raise AssertionError("still retrying far past the limit")


def link_folder(target, at):
    """A link to a folder: a junction on Windows, which needs no special rights, a symbolic link elsewhere."""
    if os.name == "nt":
        import _winapi

        _winapi.CreateJunction(str(target), str(at))
    else:
        os.symlink(target, at, target_is_directory=True)


class Build(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="tachi-search-build-")
        self.links = []
        self.addCleanup(self.remove_base, self.base, self.links)  # this base, even when a test calls setUp again
        self.root = os.path.join(self.base, "proj")
        os.mkdir(self.root)
        self.index = os.path.join(self.base, "data", "index", "h")
        os.makedirs(os.path.dirname(self.index))  # the data folder's index folder; the build makes the project's
        self.locks = os.path.join(self.base, "data", "index-locks", "h")
        os.makedirs(self.locks)  # the lock's folder is the caller's to make, as for Node's tryLock
        self.lock = os.path.join(self.locks, "build.lock")
        self.use(fm.Fake())

    def remove_base(self, base, links):
        for at in links:  # the link itself, never what it points at
            if os.path.lexists(at):
                os.rmdir(at) if os.name == "nt" else os.unlink(at)
        shutil.rmtree(base)

    def use(self, fake):
        """Builds from now on with `fake`, in a fresh process's state (no model loaded yet)."""
        self.fake = fake
        for name, value in fake.hooks().items():
            self.patch(name, value)
        self.fresh()

    def fresh(self):
        self.models = cs.Models(os.path.join(self.base, "model"))

    def patch(self, name, value):
        patch = mock.patch.object(cs, name, value)
        patch.start()
        self.addCleanup(patch.stop)

    def write(self, name, data):
        path = os.path.join(self.root, *name.split("/"))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data.encode("utf-8") if isinstance(data, str) else data)
        return path

    def write_many(self, n):
        for i in range(n):
            self.write(f"f{i}.ts", f"content {i}\n")

    def files(self):
        out = []
        for folder, dirs, names in os.walk(self.root):
            dirs.sort()
            for name in sorted(names):
                path = os.path.join(folder, name)
                out.append((path, os.path.relpath(path, self.root).replace(os.sep, "/")))
        return out

    def run_build(self, files=None, seen="now", **options):
        if seen == "now":
            seen = cs.read_current(self.index)
        files = self.files() if files is None else files
        return cs.build(self.index, self.lock, self.root, files, seen, self.models, **options)

    def published(self, **options):
        result = self.run_build(**options)
        self.assertEqual(result["outcome"], "published", result)
        return result

    def current(self):
        return cs.load_current(self.index, WIDTH)

    def snapshot(self, folder):
        """Every entry under `folder`, each file with its size and time, to show nothing was written."""
        out = {}
        for at, dirs, names in os.walk(folder):
            for name in dirs:
                out[os.path.relpath(os.path.join(at, name), folder)] = "folder"
            for name in names:
                st = os.lstat(os.path.join(at, name))
                out[os.path.relpath(os.path.join(at, name), folder)] = (st.st_size, st.st_mtime_ns)
        return out

    def assert_lock_free(self):
        lock = cs.try_lock(self.lock)
        self.assertIsNotNone(lock)
        lock.close()

    def versions(self):
        return sorted(n for n in os.listdir(self.index) if cs.VERSION.fullmatch(n))

    def record(self):
        return self.current()[1]

    def inputs(self, shown):
        """What the fake was asked to encode for the file `shown`."""
        return [t for t in self.fake.encoded() if t.startswith(f"title: proj/{shown}{fm.JOIN}")]


class FirstBuildTest(Build):
    def test_a_first_build_publishes_every_piece_with_the_title_form_chosen_in_q2(self):
        self.write("src/a.ts", "export const a = 1;\n")
        self.write("README.md", "# Title\ntext\n# Next\nmore\n")
        result = self.published()
        name, record, vectors, parts = self.current()
        self.assertEqual(result["version"], name)
        self.assertEqual(record, {"encoder": cs.encoder("bfloat16"), "fallback": False})
        self.assertEqual([(p["file"], p["first"], p["last"]) for p in parts],
                         [("README.md", 1, 2), ("README.md", 3, 4), ("src/a.ts", 1, 1)])
        # Q2 (a): the project folder's name and the path in the model's input; the path alone in the index
        self.assertEqual(self.fake.encoded(), [doc("proj/README.md", "# Title\ntext\n"),
                                               doc("proj/README.md", "# Next\nmore\n"),
                                               doc("proj/src/a.ts", "export const a = 1;\n")])
        self.assertEqual([p["key"] for p in parts], [key_of(t, "bfloat16") for t in self.fake.encoded()])
        self.assertEqual((result["pieces"], result["encoded"]), (3, 3))

    def test_stored_vectors_are_float32_whatever_the_model_returned(self):
        self.write("a.ts", "one two\n")
        self.published()
        vectors = self.current()[2]
        self.assertEqual(vectors.dtype, np.float32)
        np.testing.assert_array_equal(vectors[0], np.array(fm.vector(doc("proj/a.ts", "one two\n")), dtype=np.float32))

    def test_progress_comes_after_each_piece(self):
        self.write_many(3)
        seen = []
        self.published(progress=lambda done, total, seconds: seen.append((done, total, seconds)))
        self.assertEqual([(done, total) for done, total, _ in seen], [(1, 3), (2, 3), (3, 3)])
        self.assertTrue(all(isinstance(seconds, float) and seconds >= 0 for _, _, seconds in seen))

    def test_a_first_build_writes_the_projects_real_path_once(self):
        self.write("a.ts", "x\n")
        self.published()
        with open(os.path.join(self.index, cs.PROJECT), encoding="utf-8") as f:
            self.assertEqual(f.read(), self.root)
        with open(os.path.join(self.index, cs.PROJECT), "w", encoding="utf-8") as f:
            f.write("written by an answer first")
        self.write("b.ts", "y\n")
        self.published()
        with open(os.path.join(self.index, cs.PROJECT), encoding="utf-8") as f:
            self.assertEqual(f.read(), "written by an answer first")

    def test_the_index_folder_is_the_only_place_written(self):
        self.write("a.ts", "x\n")
        self.write("docs/b.md", "# B\ny\n")
        skip = (os.path.join("data", "index", "h"), os.path.join("data", "index-locks", "h"))
        before = {k: v for k, v in self.snapshot(self.base).items() if not k.startswith(skip)}
        self.published()
        self.write("a.ts", "changed\n")
        before[os.path.join("proj", "a.ts")] = self.snapshot(self.base)[os.path.join("proj", "a.ts")]
        self.published()
        after = {k: v for k, v in self.snapshot(self.base).items() if not k.startswith(skip)}
        self.assertEqual(after, before)
        self.assertEqual(os.listdir(os.path.dirname(self.index)), ["h"])
        self.assertEqual(set(os.listdir(self.index)) - set(self.versions()), {cs.CURRENT, cs.NOTE, cs.PROJECT})


class RefreshTest(Build):
    def test_unchanged_pieces_are_not_re_encoded(self):
        self.write("a.ts", "alpha\n")
        self.write("b.ts", "beta\n")
        self.published()
        self.fake.events.clear()
        self.write("b.ts", "beta changed\n")
        result = self.published()
        self.assertEqual(self.fake.encoded(), [doc("proj/b.ts", "beta changed\n")])
        self.assertEqual((result["pieces"], result["encoded"]), (2, 1))
        self.assertEqual(sorted(p["file"] for p in self.current()[3]), ["a.ts", "b.ts"])

    def test_a_deleted_files_pieces_are_gone(self):
        self.write("a.ts", "alpha\n")
        gone = self.write("b.ts", "beta\n")
        self.published()
        os.remove(gone)
        self.published()
        self.assertEqual([p["file"] for p in self.current()[3]], ["a.ts"])

    def test_an_empty_file_list_publishes_an_empty_version(self):
        result = self.published(files=[])
        name, record, vectors, parts = self.current()
        self.assertEqual((parts, vectors.shape, result["version"]), ([], (0, WIDTH), name))

    def test_the_last_file_deleted_publishes_an_empty_version(self):
        gone = self.write("a.ts", "alpha\n")
        first = self.published()["version"]
        os.remove(gone)
        second = self.published()["version"]
        self.assertNotEqual(first, second)
        self.assertEqual(self.current()[3], [])

    def test_a_build_told_to_stop_stops_before_the_next_piece(self):
        self.write_many(5)
        stop = threading.Event()
        self.fake.between = lambda: len(self.fake.encoded()) == 2 and stop.set()
        self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.assertEqual(len(self.fake.encoded()), 2)
        self.assertIsNone(cs.read_current(self.index))
        self.assert_lock_free()
        self.fake.between = None
        self.fake.events.clear()
        self.published()
        self.assertEqual(len(self.fake.encoded()), 3)

    def test_with_a_whole_re_encode_forbidden_a_refresh_that_can_reuse_no_piece_writes_nothing(self):
        # Codex second review, point 4: every piece changed (a branch switch, say) is the whole project encoded again,
        # which -p never does (Q14 (b)); one piece kept is a refresh.
        self.write("a.ts", "alpha\n")
        self.write("b.ts", "beta\n")
        name = self.published()["version"]
        self.write("a.ts", "alpha changed\n")
        self.write("b.ts", "beta changed\n")
        before = self.snapshot(self.index)
        self.fake.events.clear()
        result = self.run_build(whole=False)
        self.assertEqual(result["outcome"], "not allowed", result)
        self.assertEqual(self.fake.encoded(), [])
        self.assertEqual(self.snapshot(self.index), before)
        self.assertEqual(cs.read_current(self.index), name)
        self.assert_lock_free()
        self.write("b.ts", "beta\n")
        self.assertEqual(self.published(whole=False)["encoded"], 1)

    def test_with_a_whole_re_encode_forbidden_repeated_pieces_none_reusable_still_write_nothing(self):
        # Codex third review, point 1: a piece repeated in a file counts once to encode but twice in the project.
        self.write("a.md", "# A\nsame\n# A\nsame\n")
        name = self.published()["version"]
        self.write("a.md", "# B\nother\n# B\nother\n")
        before = self.snapshot(self.index)
        self.fake.events.clear()
        result = self.run_build(whole=False)
        self.assertEqual(result["outcome"], "not allowed", result)
        self.assertEqual(self.fake.encoded(), [])
        self.assertEqual(self.snapshot(self.index), before)
        self.assertEqual(cs.read_current(self.index), name)


class OutputPinTest(Build):
    """Codex third review, point 2: what a first build and a refresh give, pinned from the code as it was before the
    refresh's memory use was reworked, so the rework is shown to change none of it. A project of several files, a
    binary one, a piece repeated in one file, a text repeated under another title, a title with no room, a file that
    vanished and one that cannot be opened."""

    # The SHA-256 of everything below, keys, vectors and inputs encoded included, as the code at 0b95756 gave it.
    PIN = "2b017bc7bf90afca17b4e3ce0db66a55b2d8c57e9ae5890031ccfad43bcd41c2"

    def run_pinned(self, files):
        progress = []
        result = self.run_build(files=files, progress=lambda done, total, spent: progress.append((done, total)))
        name, record, vectors, parts = self.current()
        return {"result": {k: v for k, v in result.items() if k != "version"}, "record": record, "parts": parts,
                "vectors": np.asarray(vectors).tolist(), "progress": progress, "encoded": self.fake.encoded()}

    def test_a_build_and_a_refresh_give_exactly_what_they_gave_before_the_rework(self):
        self.write("a.ts", "alpha one\nalpha two\n")
        self.write("c.ts", "alpha one\nalpha two\n")  # a.ts's text under another title
        self.write("docs/b.md", "# Same\nsame text\n# Same\nsame text\n# Other\nother\n")  # a piece repeated
        self.write("bin.dat", b"abc\0def")
        self.write("long.ts", "never cut\n")
        self.fake.tokenizer.long_titles.add("proj/long.ts")
        held = self.write("held.ts", "held\n")
        real = open

        def refuse(path, mode="r"):
            if path == held:
                raise PermissionError(13, "held by another program", path)
            return real(path, mode)

        gone = [(os.path.join(self.root, "gone.ts"), "gone.ts")]
        with mock.patch.object(cs, "_open_file", refuse):
            first = self.run_pinned(self.files() + gone)
            self.fake.events.clear()
            self.write("a.ts", "alpha one\nalpha changed\n")
            self.write("d.ts", "delta\n")
            second = self.run_pinned(self.files() + gone)
        skipped = {"vanished": 1, "binary": 1, "no room for the title": 1, "could not be opened": 1}
        self.assertEqual(first["result"]["skipped"], skipped)
        self.assertEqual(second["result"]["skipped"], skipped)
        self.assertEqual([(p["file"], p["first"], p["last"]) for p in first["parts"]],
                         [("a.ts", 1, 2), ("c.ts", 1, 2), ("docs/b.md", 1, 2), ("docs/b.md", 3, 4),
                          ("docs/b.md", 5, 6)])
        self.assertEqual(first["progress"], [(1, 4), (2, 4), (3, 4), (4, 4)])
        self.assertEqual([(p["file"], p["first"], p["last"]) for p in second["parts"]],
                         [("a.ts", 1, 2), ("c.ts", 1, 2), ("d.ts", 1, 1), ("docs/b.md", 1, 2), ("docs/b.md", 3, 4),
                          ("docs/b.md", 5, 6)])
        self.assertEqual(second["progress"], [(1, 2), (2, 2)])
        dump = json.dumps([first, second], sort_keys=True)
        self.assertEqual(hashlib.sha256(dump.encode("utf-8")).hexdigest(), self.PIN, dump)


class MemoryTest(Build):
    """Codex third review, point 2: a build or refresh holds one file's text at a time, and model input only for the
    pieces it still has to encode."""

    def test_each_file_is_read_and_cut_before_the_next_is_read(self):
        self.write("a.ts", "alpha\n")
        self.write("b.ts", "beta\n")
        order, read, cut = [], cs._open_file, cs.pieces

        def reading(path, mode="r"):
            order.append(("read", os.path.basename(path)))
            return read(path, mode)

        def cutting(files):
            order.append(("cut", files[0][1]))
            return cut(files)

        with mock.patch.object(cs, "_open_file", reading), mock.patch.object(cs, "pieces", cutting):
            self.published()
        self.assertEqual(order, [("read", "a.ts"), ("cut", "a.ts"), ("read", "b.ts"), ("cut", "b.ts")])

    def test_only_the_pieces_still_to_encode_keep_their_model_input(self):
        self.write("a.ts", "alpha\n")
        self.write("b.ts", "beta\n")
        self.published()
        self.write("b.ts", "beta changed\n")
        kept, real = [], cs._parts

        def parts(*args, **kwargs):
            got = real(*args, **kwargs)
            kept.append(got)
            return got

        with mock.patch.object(cs, "_parts", parts):
            self.published()
        ((made, inputs),) = kept
        self.assertEqual([p["file"] for p in made], ["a.ts", "b.ts"])
        self.assertEqual(list(inputs.values()), [("proj/b.ts", "beta changed\n")])

    def test_a_refresh_stopped_before_it_starts_stops_without_loading_the_model(self):
        # As before the files were read inside each pass (Codex third review, point 2; round-4 check).
        self.write("a.ts", "alpha\n")
        self.published()
        self.write("a.ts", "alpha changed\n")
        self.fresh()  # no model loaded yet
        self.fake.events.clear()
        stop = threading.Event()
        stop.set()
        self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.assertEqual([e for e in self.fake.events if e[0] == "load"], [])
        self.assert_lock_free()


class SavedWorkTest(Build):
    def changed(self):
        """A published index of three files, two of them changed since, nothing encoded yet."""
        self.write_many(3)
        name = self.published()["version"]
        self.write("f0.ts", "content 0 changed\n")
        self.write("f1.ts", "content 1 changed\n")
        self.fake.events.clear()
        return name

    def assert_stopped_then_reused(self, stop, name):
        self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.assertEqual(cs.read_current(self.index), name)  # nothing published
        self.assert_lock_free()
        self.fake.between = None
        self.fake.events.clear()
        result = self.published()
        self.assertEqual(self.fake.encoded(), [])  # both finished vectors taken as saved work
        self.assertEqual((result["pieces"], result["encoded"]), (3, 0))

    def test_a_refresh_stopped_during_its_last_piece_publishes_nothing_and_keeps_its_work(self):
        # Codex fourth review, point 3: the stop is checked before the version is finished.
        name = self.changed()
        stop = threading.Event()
        self.fake.between = lambda: len(self.fake.encoded()) == 2 and stop.set()
        self.assert_stopped_then_reused(stop, name)

    def test_a_refresh_stopped_while_it_finishes_its_version_publishes_nothing_and_keeps_its_work(self):
        # Codex fourth review, point 3: and again before CURRENT is switched.
        name = self.changed()
        stop, finish = threading.Event(), cs.Journal.finish

        def finishing(journal, *args):
            finish(journal, *args)
            stop.set()

        with mock.patch.object(cs.Journal, "finish", finishing):
            self.assert_stopped_then_reused(stop, name)

    def test_a_refresh_with_nothing_to_encode_stopped_after_cutting_publishes_nothing(self):
        # Codex fourth review, point 3.
        self.write_many(2)
        name = self.published()["version"]
        before = self.snapshot(self.index)
        stop, cut, seen = threading.Event(), cs.pieces, []

        def cutting(files):
            seen.append(files[0][1])
            if len(seen) == 2:
                stop.set()  # during the last file's cut, after which no file is checked
            return cut(files)

        with mock.patch.object(cs, "pieces", cutting):
            self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.assertEqual(cs.read_current(self.index), name)
        self.assertEqual(self.snapshot(self.index), before)  # nothing written
        self.assert_lock_free()

    def test_a_build_ended_by_an_error_leaves_work_that_the_next_build_finishes(self):
        self.write_many(5)
        self.fake.fail_at = 3
        with self.assertRaisesRegex(RuntimeError, "ends with an error"):
            self.run_build()
        self.assert_lock_free()
        self.assertIsNone(cs.read_current(self.index))
        self.assertEqual(len(self.versions()), 1)  # a folder CURRENT never names
        self.fake.fail_at = None
        self.fake.events.clear()
        self.published()
        self.assertEqual(len(self.fake.encoded()), 3)
        self.assertEqual(len(self.current()[3]), 5)

    def test_a_damaged_unfinished_folder_gives_a_full_build_reusing_nothing(self):
        self.write_many(5)
        self.fake.fail_at = 4
        with self.assertRaises(RuntimeError):
            self.run_build()
        journal = os.path.join(self.index, self.versions()[0], cs.JOURNAL)
        with open(journal, "rb") as f:
            data = bytearray(f.read())
        size = 32 + 4 * WIDTH + 32
        middle = data.index(b"\n") + 1 + size + 40  # inside the second of three records
        data[middle] ^= 0xFF
        with open(journal, "wb") as f:
            f.write(data)
        self.fake.fail_at = None
        self.fake.events.clear()
        self.published()
        self.assertEqual(len(self.fake.encoded()), 5)

    def test_a_finished_version_never_published_gives_the_next_build_every_vector_after_a_failed_replace(self):
        self.write_many(3)
        clock = Clock()
        self.patch("_now", clock.now)
        self.patch("_sleep", clock.sleep)
        with mock.patch.object(cs, "_replace", side_effect=PermissionError(13, "refused")):
            with self.assertRaises(cs.PublishFailed):
                self.run_build()
        self.assert_lock_free()
        self.assertIsNone(cs.read_current(self.index))
        self.fake.events.clear()
        self.published()
        self.assertEqual(self.fake.encoded(), [])
        self.assertEqual(len(self.current()[3]), 3)


class KilledWriterTest(Build):
    """The writer is a second process, killed outright; the reads are this process's."""

    def setUp(self):
        super().setUp()
        self.use(fm.Fake(device="cpu", bfloat16=False))  # the machine the helper builds on
        self.write_many(5)

    def kill_at(self, point, n):
        args = [sys.executable, "-I", "-B", str(FAKE), point, self.index, self.lock, self.root, str(n)]
        pipe = subprocess.PIPE
        helper = subprocess.Popen(args, stdin=pipe, stdout=pipe, stderr=pipe, text=True)
        line = helper.stdout.readline().split()
        helper.kill()
        _, errors = helper.communicate()
        self.assertEqual(line[:2], ["at", point], errors)
        return line[2]

    def test_a_writer_killed_mid_record_leaves_every_earlier_record_to_the_next_build(self):
        name = self.kill_at("mid-record", 2)
        self.assertEqual(self.versions(), [name])
        self.published()
        self.assertEqual(len(self.fake.encoded()), 3)
        self.assertEqual(len(self.current()[3]), 5)

    def test_a_writer_killed_after_the_marker_gives_the_next_build_every_vector(self):
        name = self.kill_at("after-marker", 0)
        self.assertTrue(os.path.exists(os.path.join(self.index, name, cs.MARKER)))
        self.assertIsNone(cs.read_current(self.index))
        self.published()
        self.assertEqual(self.fake.encoded(), [])
        self.assertEqual(len(self.current()[3]), 5)


class DamagedTest(Build):
    def damage(self):
        self.write_many(3)
        name = self.published()["version"]
        with open(os.path.join(self.index, name, cs.VECTORS), "wb") as f:
            f.write(b"not a table of numbers")
        with self.assertRaises(cs.Damaged):  # what a search meets
            self.current()
        self.fake.events.clear()
        return name

    def test_a_damaged_index_is_replaced_by_the_next_refresh_with_every_piece_encoded_again(self):
        damaged = self.damage()
        result = self.published()
        self.assertNotEqual(result["version"], damaged)
        self.assertEqual(len(self.fake.encoded()), 3)
        self.assertEqual(len(self.current()[3]), 3)

    def test_with_the_repair_forbidden_a_damaged_index_writes_nothing_and_says_why(self):
        damaged = self.damage()
        before = self.snapshot(self.index)
        result = self.run_build(whole=False)
        self.assertEqual(result["outcome"], "not allowed")
        self.assertIn("could not be read or failed its checks", result["why"])
        self.assertEqual(self.snapshot(self.index), before)
        self.assertEqual(cs.read_current(self.index), damaged)
        self.assertEqual(self.fake.encoded(), [])


class EncoderTest(Build):
    def test_an_index_from_another_encoder_is_not_reused(self):
        changes = {
            "revision": (lambda: mock.patch.dict(cs.CFG, {"revision": "another revision"}), "bfloat16"),
            "rules version": (lambda: mock.patch.object(cs, "RULES_VERSION", "another rules version"), "bfloat16"),
            # a bfloat16 index on a machine that cannot run it (a copied data folder)
            "precision": (lambda: mock.patch.dict(self.fake.found, {"bfloat16": False}), "float32"),
        }
        for what, (change, precision) in changes.items():
            with self.subTest(what):
                self.setUp()
                self.write_many(3)
                self.published()
                self.fake.events.clear()
                with change():
                    self.published()
                    self.assertEqual(len(self.fake.encoded(precision)), 3)
                    self.assertEqual(self.record()["encoder"], cs.encoder(precision))

    def test_with_a_whole_re_encode_forbidden_an_index_from_another_encoder_writes_nothing(self):
        self.write_many(3)
        name = self.published()["version"]
        before = self.snapshot(self.index)
        with mock.patch.object(cs, "RULES_VERSION", "another rules version"):
            result = self.run_build(whole=False)
        self.assertEqual(result["outcome"], "not allowed")
        self.assertEqual(self.snapshot(self.index), before)
        self.assertEqual(cs.read_current(self.index), name)

    def test_with_a_whole_re_encode_forbidden_nothing_published_writes_nothing(self):
        self.write_many(1)
        os.mkdir(self.index)
        result = self.run_build(whole=False)
        self.assertEqual(result["outcome"], "not allowed")
        self.assertEqual(os.listdir(self.index), [])
        self.assertEqual(self.fake.encoded(), [])

    def test_a_refused_run_on_a_missing_index_folder_leaves_no_folder(self):
        self.write_many(1)
        self.assertFalse(os.path.exists(self.index))
        self.assertEqual(self.run_build(whole=False)["outcome"], "not allowed")
        self.assertFalse(os.path.exists(self.index))
        self.assertEqual(os.listdir(self.locks), ["build.lock"])  # the lock is outside the index folder
        self.assert_lock_free()

    def test_a_pass_that_cannot_reuse_the_current_version_always_gives_a_real_reason(self):
        self.write_many(1)
        os.mkdir(self.index)
        common = dict(index=self.index, root=self.root, files=self.files(), models=self.models,
                      device="cuda", fallback=False, whole=False, stop=None, progress=None)
        result = cs._attempt(precision="bfloat16", current=None, damaged=None, **common)
        self.assertEqual(result["outcome"], "not allowed")
        self.assertIn("no index has been published", result["why"])
        self.published()
        result = cs._attempt(precision="float32", current=cs.read_current(self.index), damaged=None, **common)
        self.assertIn("another encoder", result["why"])
        self.assertNotIn("None", result["why"])

    def test_a_refusal_the_files_already_show_is_given_before_any_model_is_loaded(self):
        def nothing():
            pass

        def other_encoder():
            self.patch("RULES_VERSION", "another rules version")

        def record_unreadable():
            with open(os.path.join(self.index, cs.read_current(self.index), cs.RECORD), "wb") as f:
                f.write(b"not a record")

        def current_unreadable():
            with open(os.path.join(self.index, cs.CURRENT), "w") as f:
                f.write("not a version name")

        cases = {"nothing published": (nothing, "no index has been published"),
                 "another encoder": (other_encoder, "another encoder"),
                 "a record that cannot be read": (record_unreadable, "could not be read or failed its checks"),
                 "a CURRENT that cannot be read": (current_unreadable, "could not be read or failed its checks")}
        for what, (change, why) in cases.items():
            with self.subTest(what):
                self.setUp()
                self.write_many(2)
                if what != "nothing published":
                    self.published()
                change()
                self.fresh()  # a new -p run: no model loaded yet
                self.fake.events.clear()
                # an unreadable CURRENT cannot be read for "seen" either; the build does not count it as "moved"
                seen = None if what == "a CURRENT that cannot be read" else "now"
                result = self.run_build(whole=False, seen=seen)
                self.assertEqual(result["outcome"], "not allowed", result)
                self.assertIn(why, result["why"])
                self.assertEqual(self.fake.events, [])  # no model loaded, nothing encoded, no budget, no CPU rule

    def test_the_device_and_precision_follow_the_machine(self):
        cases = [({"device": "cuda", "bfloat16": True}, "bfloat16", "cuda"),
                 ({"device": "cuda", "bfloat16": False}, "float32", "cpu"),
                 ({"device": "mps", "bfloat16": False}, "float32", "mps"),
                 ({"device": "cpu", "bfloat16": False}, "float32", "cpu")]
        for found, precision, device in cases:
            with self.subTest(found):
                self.assertEqual(cs._own(found), precision)
                self.assertEqual(cs._where(found, precision), device)
                self.assertEqual(cs._where(found, "float32"), device)

    def test_a_first_build_on_an_nvidia_card_without_bfloat16_runs_on_the_cpu_in_float32(self):
        self.use(fm.Fake(device="cuda", bfloat16=False))
        self.write_many(1)
        self.assertEqual(self.published()["device"], "cpu")
        self.assertEqual(self.record()["encoder"], cs.encoder("float32"))
        self.assertNotIn("budget", [e[0] for e in self.fake.events])


class FallbackTest(Build):
    def bfloat16_index(self, n=3):
        self.write_many(n)
        name = self.published()["version"]
        self.write("f0.ts", "content 0 changed\n")
        self.fake.events.clear()
        return name

    def test_out_of_memory_while_encoding_moves_to_float32_on_the_cpu(self):
        self.bfloat16_index()
        self.fake.oom_encode.add(("cuda", "bfloat16"))
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
        self.assertIn("ran out of memory", result["fallback"])
        self.assertEqual(self.record(), {"encoder": cs.encoder("float32"), "fallback": True})
        self.assertEqual(len(self.fake.encoded("float32")), 3)  # everything again, in float32
        events = [e for e in self.fake.events if e[0] != "encode"]
        self.assertEqual(events[-1], ("load", "cpu", "float32"))
        self.assertEqual(sorted(events[-3:-1]), [("cpu rule",), ("release",)])  # the card's model let go

    def test_out_of_memory_while_loading_bfloat16_takes_the_same_route(self):
        self.write_many(3)
        self.fake.oom_load.add(("cuda", "bfloat16"))
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
        self.assertEqual(self.record(), {"encoder": cs.encoder("float32"), "fallback": True})
        self.assertEqual(len(self.fake.encoded("float32")), 3)

    def test_with_the_fallback_forbidden_neither_out_of_memory_writes_and_the_bfloat16_index_stays(self):
        for where in ("encoding", "loading"):
            with self.subTest(where):
                self.setUp()
                name = self.bfloat16_index()
                if where == "loading":
                    self.fresh()
                    self.fake.oom_load.add(("cuda", "bfloat16"))
                else:
                    self.fake.oom_encode.add(("cuda", "bfloat16"))
                before = self.snapshot(self.index)
                result = self.run_build(whole=False)
                self.assertEqual(result["outcome"], "not allowed")
                self.assertIn("float32", result["why"])
                self.assertEqual(self.snapshot(self.index), before)
                self.assertEqual(cs.read_current(self.index), name)
                self.assertEqual(self.fake.encoded(), [])

    def test_a_fallback_stopped_before_it_published_is_carried_on_in_float32(self):
        name = self.bfloat16_index(5)
        self.fake.oom_encode.add(("cuda", "bfloat16"))
        stop = threading.Event()
        self.fake.between = lambda: len(self.fake.encoded("float32")) == 2 and stop.set()
        self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.assertEqual(cs.read_current(self.index), name)  # the bfloat16 index is still current
        self.fake.oom_encode.clear()
        self.fake.between = None
        self.fake.events.clear()
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
        self.assertEqual(len(self.fake.encoded("float32")), 3)
        self.assertEqual(self.fake.encoded("bfloat16"), [])
        self.assertEqual(self.record(), {"encoder": cs.encoder("float32"), "fallback": True})

    def test_with_a_whole_re_encode_forbidden_an_interrupted_fallback_gives_its_own_reason(self):
        name = self.bfloat16_index(5)
        self.fake.oom_encode.add(("cuda", "bfloat16"))
        stop = threading.Event()
        self.fake.between = lambda: len(self.fake.encoded("float32")) == 2 and stop.set()
        self.assertEqual(self.run_build(stop=stop), {"outcome": "stopped"})
        self.fake.oom_encode.clear()
        self.fake.between = None
        self.fresh()  # a new -p run
        self.fake.events.clear()
        result = self.run_build(whole=False)
        self.assertEqual(result["outcome"], "not allowed")
        self.assertIn("a move to float32 that was stopped before it published", result["why"])
        self.assertNotIn("another encoder", result["why"])  # the bfloat16 index matches what is installed
        self.assertEqual(self.fake.events, [])
        self.assertEqual(cs.read_current(self.index), name)

    def float32_index(self):
        self.write_many(3)
        self.fake.oom_encode.add(("cuda", "bfloat16"))
        self.published()
        self.fake.oom_encode.clear()
        self.write("f0.ts", "content 0 changed\n")
        self.fresh()  # the next window
        self.fake.events.clear()

    def test_out_of_memory_while_loading_float32_on_the_card_ends_on_the_cpu(self):
        self.float32_index()
        self.fake.oom_load.add(("cuda", "float32"))
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
        self.assertIn(("load", "cpu", "float32"), self.fake.events)
        self.assertEqual(self.fake.encoded(), [doc("proj/f0.ts", "content 0 changed\n")])

    def test_out_of_memory_on_apple_graphics_moves_to_the_cpu_and_keeps_its_work(self):
        # Codex fourth review, point 1: Apple graphics run float32, so they take float32 on the card's route.
        for where in ("encoding", "loading"):
            with self.subTest(where):
                self.setUp()
                self.use(fm.Fake(device="mps", bfloat16=False))
                self.write_many(3)
                self.published()
                self.write("f0.ts", "content 0 changed\n")
                self.write("f1.ts", "content 1 changed\n")
                self.fresh()
                self.fake.events.clear()
                if where == "loading":
                    self.fake.oom_load.add(("mps", "float32"))
                else:  # the first piece is encoded on Apple's graphics, the second runs out of memory
                    self.fake.between = lambda: self.fake.oom_encode.add(("mps", "float32"))
                result = self.published()
                self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
                self.assertIn("ran out of memory", result["fallback"])
                self.assertEqual(self.record(), {"encoder": cs.encoder("float32"), "fallback": False})
                on = [e[1] for e in self.fake.events if e[0] == "encode"]
                self.assertEqual(on, ["cpu", "cpu"] if where == "loading" else ["mps", "cpu"])  # nothing twice

    def test_the_next_refresh_of_a_float32_index_stays_float32_on_the_card(self):
        self.float32_index()
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cuda"))
        self.assertIn(("load", "cuda", "float32"), self.fake.events)
        self.assertEqual(self.fake.encoded("float32"), [doc("proj/f0.ts", "content 0 changed\n")])
        self.assertEqual(self.record()["encoder"], cs.encoder("float32"))


class BudgetTest(Build):
    def test_a_budget_is_set_before_the_first_load_and_at_each_build_start_by_the_approved_rule(self):
        self.write_many(1)
        total, free, held = self.fake.card
        first = held + free - MARGIN
        self.published()
        total, free, held = self.fake.card  # after the load
        second = held + free - MARGIN
        self.assertNotEqual(first, second)
        steps = [e[:2] if e[0] != "encode" else ("encode",) for e in self.fake.events]
        self.assertEqual(steps, [("budget", first), ("load", "cuda"), ("budget", second), ("encode",)])
        self.fake.events.clear()
        self.write("f0.ts", "changed\n")
        self.published()
        self.assertEqual([e for e in self.fake.events if e[0] == "budget"], [("budget", second)])

    def test_no_budget_is_set_on_a_machine_with_no_nvidia_card(self):
        self.use(fm.Fake(device="cpu", bfloat16=False))
        self.write_many(2)
        self.published()
        self.assertNotIn("budget", [e[0] for e in self.fake.events])
        self.assertEqual(self.fake.events[:2], [("cpu rule",), ("load", "cpu", "float32")])

    def test_the_rule_and_its_margin(self):
        self.assertEqual(cs.MARGIN, MARGIN)
        self.assertEqual(cs.card_budget(10 * MB + MARGIN, 7 * MB), 17 * MB)
        self.assertEqual(cs.card_budget(MARGIN, 7 * MB), 7 * MB)
        self.assertIsNone(cs.card_budget(MARGIN - 1, 7 * MB))

    def test_under_the_margin_free_before_the_first_load_the_build_goes_to_the_cpu_with_the_reason(self):
        self.use(fm.Fake(card=(12 * fm.GIB, MARGIN - 1, 0)))
        self.write_many(2)
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
        self.assertIn("under 40 MB free", result["fallback"])
        self.assertNotIn("budget", [e[0] for e in self.fake.events])
        self.assertNotIn(("load", "cuda", "bfloat16"), self.fake.events)

    def test_under_the_margin_free_at_a_build_start_the_build_goes_to_the_cpu_with_the_reason(self):
        self.write_many(2)
        self.published()
        self.fake.card[1] = MARGIN - 1
        self.write("f0.ts", "changed\n")
        result = self.published()
        self.assertEqual((result["precision"], result["device"]), ("float32", "cpu"))
        self.assertIn("under 40 MB free", result["fallback"])


class LockAndMovedTest(Build):
    def test_a_second_build_while_the_first_holds_the_lock_is_busy_and_writes_nothing(self):
        self.write_many(2)
        held = cs.try_lock(self.lock)
        try:
            self.assertEqual(self.run_build(), {"outcome": "busy"})
        finally:
            held.close()
        self.assertFalse(os.path.exists(self.index))
        self.assertEqual(self.fake.events, [])

    def test_a_build_given_another_version_name_answers_moved_and_writes_nothing(self):
        self.write_many(2)
        name = self.published()["version"]
        self.write("f0.ts", "changed\n")
        before = self.snapshot(self.index)
        self.fake.events.clear()
        self.assertEqual(self.run_build(seen=NAME_A), {"outcome": "moved", "current": name})
        self.assertEqual(self.run_build(seen=None), {"outcome": "moved", "current": name})  # a first build
        self.assertEqual(self.snapshot(self.index), before)
        self.assertEqual(self.fake.events, [])
        self.assert_lock_free()

    def test_a_model_that_cannot_be_loaded_is_reported_and_lets_go_of_the_lock(self):
        self.write_many(1)
        self.fake.fail_load = True
        with self.assertRaisesRegex(cs.LoadFailed, "could not be loaded"):
            self.run_build()
        self.assert_lock_free()
        self.assertEqual(self.versions(), [])


class FilesTest(Build):
    def test_a_binary_file_a_link_and_a_vanished_file_are_each_skipped(self):
        self.write("a.ts", "kept\n")
        self.write("bin.dat", b"abc\0def")
        self.write("late.ts", "x" * 8000 + "\0")  # a zero byte past the first 8,000 bytes is not binary
        files = self.files()
        target = os.path.join(self.base, "target")
        os.mkdir(target)
        with open(os.path.join(target, "inside.ts"), "w") as f:
            f.write("never read\n")
        linked = os.path.join(self.root, "linked")
        link_folder(target, linked)
        self.links.append(linked)
        files += [(linked, "linked"), (os.path.join(self.root, "gone.ts"), "gone.ts")]
        result = self.published(files=files)
        self.assertEqual(sorted({p["file"] for p in self.current()[3]}), ["a.ts", "late.ts"])
        self.assertEqual((result["skipped"]["binary"], result["skipped"]["vanished"]), (1, 2))
        self.assertEqual(os.listdir(target), ["inside.ts"])

    def test_a_binary_file_is_skipped_after_its_first_bytes_without_reading_the_rest(self):
        # Codex review, point 3: a large binary file is never read whole.
        big = self.write("big.bin", b"\0" + b"x" * (cs.SNIFF * 4))
        late = self.write("late.ts", "x" * cs.SNIFF + "\0tail\n")
        real = open
        read = {}

        class Counted:
            def __init__(self, path, f):
                self.path, self.f = path, f
                read[path] = 0

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self.f.close()

            def fileno(self):
                return self.f.fileno()

            def read(self, n=-1):
                data = self.f.read(n)
                read[self.path] += len(data)
                return data

        def counted(path, mode="r"):
            return Counted(path, real(path, mode))

        with mock.patch.object(cs, "_open_file", counted):
            skipped = cs._skipped()
            texts = list(cs._texts([(big, "big.bin"), (late, "late.ts")], skipped))
        self.assertEqual(skipped["binary"], 1)
        self.assertLessEqual(read[big], cs.SNIFF)
        self.assertEqual(texts, [("late.ts", "x" * cs.SNIFF + "\0tail\n")])
        self.assertEqual(read[late], cs.SNIFF + 6)

    def test_an_index_folder_that_is_a_link_is_never_read_written_or_cleaned(self):
        # Codex second review, point 2: the project's index folder itself, a junction here, is refused as CURRENT is.
        self.write("a.ts", "alpha\n")
        target = os.path.join(self.base, "target")
        os.mkdir(target)
        name = self.version_in(target)
        cs.publish(target, name)
        before = self.snapshot(target)
        link_folder(target, self.index)
        self.links.append(self.index)
        with self.assertRaisesRegex(cs.PublishFailed, re.escape(f"{self.index} is a link")):
            self.run_build(seen=name)
        self.assertEqual(self.snapshot(target), before)
        with self.assertRaisesRegex(cs.Damaged, re.escape(f"{self.index} is a link")):
            cs.read_current(self.index)
        self.assertEqual(self.fake.encoded(), [])
        self.assert_lock_free()

    def version_in(self, index):
        """A finished version of one piece, written in `index` as a build writes one."""
        key = "ab" * 32
        journal = cs.start(index, cs.encoder("bfloat16"), False, WIDTH)
        journal.add(key, [1.0] * WIDTH)
        journal.finish([[1.0] * WIDTH], [{"file": "a.ts", "first": 1, "last": 1, "key": key}])
        return journal.name

    def test_a_link_to_a_file_is_skipped_where_one_can_be_made(self):
        target = os.path.join(self.base, "target.ts")
        with open(target, "w") as f:
            f.write("never read\n")
        at = os.path.join(self.root, "link.ts")
        try:
            os.symlink(target, at)
        except OSError:
            self.skipTest("this account may not make a link to a file")
        result = self.published(files=[(at, "link.ts")])
        self.assertEqual((result["skipped"]["vanished"], self.current()[3]), (1, []))

    def test_a_file_that_cannot_be_opened_is_left_out_and_counted(self):
        self.write("a.ts", "alpha\n")
        held = self.write("b.ts", "beta\n")
        real = open

        def refuse(path, mode="r"):
            if path == held:
                raise PermissionError(13, "held by another program", path)
            return real(path, mode)

        with mock.patch.object(cs, "_open_file", refuse):
            result = self.published()
        self.assertEqual(result["skipped"]["could not be opened"], 1)
        self.assertEqual([p["file"] for p in self.current()[3]], ["a.ts"])
        self.fake.events.clear()
        self.published()
        self.assertEqual(self.fake.encoded(), [doc("proj/b.ts", "beta\n")])

    def test_bytes_that_are_not_utf8_are_replaced_and_windows_line_endings_kept(self):
        self.write("a.ts", b"caf\xe9 x\r\ny z\r\n")
        self.published()
        self.assertEqual(self.fake.encoded(), [doc("proj/a.ts", "caf" + chr(0xFFFD) + " x\r\ny z\r\n")])
        self.assertEqual([(p["first"], p["last"]) for p in self.current()[3]], [(1, 2)])


class CutTest(Build):
    def room(self, words):
        self.fake.tokenizer.title_cost = cs.LIMIT - words

    def assert_parts(self, shown, text, room):
        expected = cut(text, room)
        parts = [p for p in self.current()[3] if p["file"] == shown]
        self.assertEqual([(p["first"], p["last"]) for p in parts], [(a, b) for a, b, _ in expected])
        keys = [key_of(doc(f"proj/{shown}", t), "bfloat16") for _, _, t in expected]
        self.assertEqual([p["key"] for p in parts], keys)

    def test_a_match_in_a_later_part_carries_that_parts_lines(self):
        texts = {
            "repeated.ts": "x y z\n" * 20,
            "blank.ts": "\n\na b\n\n\n\nc d e\n\n\nf g\n\n",
            "crlf.ts": "a b c\r\nd e f\r\n\r\ng h\r\n\r\n",
        }
        for name, text in texts.items():
            self.write(name, text)
        self.room(2)
        self.published()
        for name, text in texts.items():
            with self.subTest(name):
                self.assert_parts(name, text, 2)
        self.assertEqual(len(self.inputs("repeated.ts")), 3)  # "x y ", "z\nx " and "y z\n", each encoded once

    def test_extra_tokens_at_the_join_leave_the_part_as_it_was(self):
        text = "a b c d e f g\n"
        self.write("a.ts", text)
        self.room(3)
        self.fake.tokenizer.join_extra = 2
        self.published()
        self.assert_parts("a.ts", text, 3)
        whole = len(self.fake.tokenizer(doc("proj/a.ts", "a b c "))["input_ids"])
        self.assertEqual(whole, cs.LIMIT + 2)  # a token or more over the limit, passed on as measured

    def test_a_title_that_leaves_no_room_skips_the_file(self):
        self.write("a.ts", "kept\n")
        self.write("long.ts", "dropped\n")
        self.fake.tokenizer.long_titles.add("proj/long.ts")
        result = self.published()
        self.assertEqual(result["skipped"]["no room for the title"], 1)
        self.assertEqual([p["file"] for p in self.current()[3]], ["a.ts"])

    def test_a_repeated_offset_gives_an_empty_part_no_vector_and_later_lines_stay_right(self):
        self.write("a.ts", "a\nb\nc\nd\n")
        self.room(1)
        self.fake.tokenizer.alter = lambda offsets: offsets[:2] + [offsets[1]] + offsets[3:]
        self.published()
        self.assertEqual([(p["first"], p["last"]) for p in self.current()[3]], [(1, 1), (2, 3), (4, 4)])
        self.assertEqual(self.fake.encoded(), [doc("proj/a.ts", "a\n"), doc("proj/a.ts", "b\nc\n"),
                                               doc("proj/a.ts", "d\n")])

    def test_a_part_not_where_its_length_puts_it_fails_loudly(self):
        self.write("a.ts", "a\nb\nc\nd\n")
        self.room(1)
        self.fake.tokenizer.alter = lambda offsets: offsets[:2] + [offsets[0]] + offsets[3:]
        with self.assertRaisesRegex(RuntimeError, "not where"):
            self.run_build()
        self.assert_lock_free()


class CpuRuleTest(Build):
    def test_half_the_machines_threads(self):
        for count, threads in ((24, 12), (5, 2), (1, 1), (None, 1)):
            with self.subTest(count), mock.patch.object(os, "cpu_count", return_value=count):
                self.assertEqual(cs.cpu_threads(), threads)

    def test_a_priority_that_cannot_be_lowered_is_said_and_the_build_carries_on(self):
        self.use(fm.Fake(device="cpu", bfloat16=False))
        self.fake.cpu_note = "the priority could not be lowered, so this runs at normal priority (refused)"
        self.write_many(1)
        result = self.published()
        self.assertEqual(result["notes"], [self.fake.cpu_note])

    def test_a_build_that_lowers_the_priority_has_no_note(self):
        self.use(fm.Fake(device="cpu", bfloat16=False))
        self.write_many(1)
        self.assertEqual(self.published()["notes"], [])

    @unittest.skipUnless(os.name == "nt", "the Windows call")
    def test_a_refused_priority_change_on_windows_is_a_note_not_an_error(self):
        import ctypes

        class Kernel32:
            def __init__(self, *args, **kwargs):
                self.GetCurrentProcess = mock.Mock(return_value=-1)
                self.SetPriorityClass = mock.Mock(return_value=0)  # refused

        with mock.patch.object(ctypes, "WinDLL", Kernel32), mock.patch.object(ctypes, "get_last_error",
                                                                               return_value=5):
            note = cs._below_normal()
        self.assertIn("runs at normal priority", note)

    def test_on_linux_a_change_refused_part_way_says_which_threads_were_lowered(self):
        set_to = {}

        def setpriority(which, who, value):
            if who in refused:
                raise PermissionError(1, "refused")
            set_to[who] = value

        with mock.patch.object(os, "PRIO_PROCESS", 0, create=True), \
                mock.patch.object(os, "getpriority", lambda which, who: 0, create=True), \
                mock.patch.object(os, "setpriority", setpriority, create=True), \
                mock.patch.object(os, "listdir", lambda path: ["101", "102", "103"]):
            refused = {102}
            note = cs._below_normal_posix("linux")
            self.assertEqual(set_to, {101: 10, 103: 10})  # the rest are still tried
            self.assertIn("lowered for 2 of 3 threads", note)
            self.assertIn("1 still run at normal priority", note)
            refused = {101, 102, 103}
            with self.assertRaises(PermissionError):  # none lowered: _below_normal's "runs at normal priority"
                cs._below_normal_posix("linux")

    def test_on_linux_every_thread_is_lowered_and_elsewhere_the_process(self):
        nice = {0: 0, 101: 0, 102: 15, 103: 0}
        set_to = {}

        def setpriority(which, who, value):
            if who == 103:
                raise ProcessLookupError(3, "a thread that ended meanwhile")
            set_to[who] = value

        tasks = ["101", "102", "103"]
        with mock.patch.object(os, "PRIO_PROCESS", 0, create=True), \
                mock.patch.object(os, "getpriority", lambda which, who: nice[who], create=True), \
                mock.patch.object(os, "setpriority", setpriority, create=True), \
                mock.patch.object(os, "listdir", lambda path: tasks if path == "/proc/self/task" else []):
            cs._below_normal_posix("linux")
            self.assertEqual(set_to, {101: 10, 102: 15})  # never raised above what a thread already has
            set_to.clear()
            cs._below_normal_posix("darwin")
            self.assertEqual(set_to, {0: 10})

    def test_below_normal_priority_in_a_child_process(self):
        code = ("import importlib.util, os, sys\n"
                "spec = importlib.util.spec_from_file_location('code_search', sys.argv[1])\n"
                "cs = importlib.util.module_from_spec(spec)\n"
                "spec.loader.exec_module(cs)\n"
                "cs._below_normal()\n"
                "if os.name == 'nt':\n"
                "    import ctypes\n"
                "    from ctypes import wintypes\n"
                "    k = ctypes.WinDLL('kernel32')\n"
                "    k.GetCurrentProcess.restype = wintypes.HANDLE\n"
                "    k.GetPriorityClass.argtypes = (wintypes.HANDLE,)\n"
                "    print(k.GetPriorityClass(k.GetCurrentProcess()))\n"
                "else:\n"
                "    print(os.getpriority(os.PRIO_PROCESS, 0))\n")
        child = subprocess.run([sys.executable, "-I", "-B", "-c", code, str(fm._CODE)], capture_output=True, text=True)
        self.assertEqual(child.returncode, 0, child.stderr)
        if os.name == "nt":
            self.assertEqual(int(child.stdout), 0x4000)  # BELOW_NORMAL_PRIORITY_CLASS
        else:
            self.assertGreaterEqual(int(child.stdout), 10)


class TorchCallsTest(unittest.TestCase):
    """The few lines that call PyTorch and sentence-transformers, against stand-ins for both; nothing real is loaded."""

    def stand_ins(self, cuda=True, mps=False):
        calls = []
        torch = types.ModuleType("torch")

        class OutOfMemoryError(RuntimeError):
            pass

        torch.OutOfMemoryError = OutOfMemoryError
        torch.bfloat16, torch.float32 = "the bfloat16 type", "the float32 type"
        torch.cuda = types.SimpleNamespace(
            is_available=lambda: cuda,
            is_bf16_supported=lambda including_emulation=True: calls.append(("bf16", including_emulation)) or True,
            current_device=lambda: 0,
            get_device_properties=lambda device: types.SimpleNamespace(total_memory=100),
            mem_get_info=lambda: (60, 100),
            memory_reserved=lambda: 30,
            set_per_process_memory_fraction=lambda fraction: calls.append(("fraction", fraction)),
            empty_cache=lambda: calls.append(("empty cache",)))
        torch.backends = types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: mps))
        torch.set_num_threads = lambda n: calls.append(("threads", n))
        st = types.ModuleType("sentence_transformers")
        # The module whose processor _load hands over, and the first module whose routes it pins (test_load.py).
        transformer = types.ModuleType("sentence_transformers.base.modules.transformer")
        st.base = types.ModuleType("sentence_transformers.base")
        st.base.modules = types.ModuleType("sentence_transformers.base.modules")
        st.base.modules.transformer = transformer

        class SentenceTransformer:
            def __init__(self, folder, device, config_kwargs, model_kwargs):
                calls.append(("load", folder, device, config_kwargs, model_kwargs))
                self.first = types.SimpleNamespace(modality_config={"text": {}, "message": {}},
                                                   input_formatter=types.SimpleNamespace())

            def __getitem__(self, i):
                return self.first

        st.SentenceTransformer = SentenceTransformer
        patch = mock.patch.dict(sys.modules, {
            "torch": torch, "sentence_transformers": st, "sentence_transformers.base": st.base,
            "sentence_transformers.base.modules": st.base.modules,
            "sentence_transformers.base.modules.transformer": transformer})
        patch.start()
        self.addCleanup(patch.stop)
        return torch, calls

    def test_what_this_machine_runs(self):
        torch, calls = self.stand_ins()
        self.assertEqual(cs.machine(), {"device": "cuda", "bfloat16": True})
        self.assertEqual(calls, [("bf16", False)])  # in hardware, never emulated
        self.stand_ins(cuda=False, mps=True)
        self.assertEqual(cs.machine(), {"device": "mps", "bfloat16": False})
        self.stand_ins(cuda=False)
        self.assertEqual(cs.machine(), {"device": "cpu", "bfloat16": False})

    def test_the_cards_numbers_and_the_budget(self):
        torch, calls = self.stand_ins()
        self.assertEqual(cs._card(), (100, 60, 30))
        cs._set_budget(50, 100)
        self.assertEqual(calls, [("fraction", 0.5)])
        self.stand_ins(cuda=False)
        self.assertIsNone(cs._card())

    def test_the_load_out_of_memory_and_release(self):
        torch, calls = self.stand_ins()
        model = cs._load("model folder", "cuda", "bfloat16")
        self.assertEqual(model.max_seq_length, cs.LIMIT)
        self.assertEqual(calls, [("load", "model folder", "cuda", cs.CFG["config_kwargs"],
                                  {"torch_dtype": "the bfloat16 type"})])
        self.assertTrue(cs._no_room(torch.OutOfMemoryError("no room")))
        self.assertFalse(cs._no_room(RuntimeError("other")))
        # Apple graphics' allocator raises a plain RuntimeError (Codex fourth review, point 1; PyTorch 2.15.0,
        # aten/src/ATen/mps/MPSAllocator.mm:457-482), its message as there.
        self.assertTrue(cs._no_room(RuntimeError(
            "MPS backend out of memory (MPS allocated: 8.00 GB, other allocations: 1.00 GB). Tried to allocate "
            "256.00 MB on private pool.")))
        self.assertFalse(cs._no_room(ValueError("MPS backend out of memory")))
        cs._release()
        self.assertEqual(calls[-1], ("empty cache",))
        with mock.patch.dict(sys.modules, {"torch": None}):
            self.assertFalse(cs._no_room(RuntimeError("other")))

    def test_the_cpu_rule(self):
        torch, calls = self.stand_ins()
        with mock.patch.object(cs, "_below_normal", lambda: calls.append(("below normal",)) or "a note"):
            self.assertEqual(cs._cpu_rule(), "a note")
        # the priority first, before PyTorch's threads are set or a model loaded on the CPU
        self.assertEqual(calls, [("below normal",), ("threads", cs.cpu_threads())])


if __name__ == "__main__":
    unittest.main()
