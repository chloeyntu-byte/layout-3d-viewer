#!/usr/bin/env python3
"""The export process of OA layouts (tools/oa_session.py) with a stand-in for Virtuoso: what is described again
after an edit, that the layout put together from pieces is the one a full export writes, the list of changes, and
the life of the process."""
from __future__ import print_function

import gzip
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path[:0] = [HERE, os.path.join(ROOT, "tools"), os.path.join(ROOT, "tests", "fixtures")]

from oa_session import DumpWatch, Exporter, process_stamp  # noqa: E402
from stand_in_virtuoso import export, read, save, write_library  # noqa: E402
from test_layout_hierarchy import MOVES, masters, rect  # noqa: E402

DUMP = "@".join(("SYNTH", "TOP", "layout"))
TOP = "SYNTH/TOP/layout"
PLACED = 8  # UNIT in TOP


class OaSession(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="vl3d-session-")
        self.addCleanup(shutil.rmtree, self.work, True)
        self.library, self.data = os.path.join(self.work, "SYNTH"), os.path.join(self.work, "data")
        for path in (self.library, os.path.join(self.work, "bin")):
            os.mkdir(path)
        write_library(self.library, masters(), (4, 5))
        self.cds = os.path.join(self.work, "cds.lib")
        with open(self.cds, "w") as handle:
            handle.write("DEFINE SYNTH %s\n" % self.library)
        tool = os.path.join(self.work, "bin", "virtuoso")
        with open(tool, "w") as handle:
            handle.write('#!/bin/bash\nexec "%s" "%s" "%s" "$@"\n' % (sys.executable, os.path.join(ROOT, "tests", "fixtures", "stand_in_virtuoso.py"), self.library))
        os.chmod(tool, 0o755)
        self.environment = dict((key, value) for key, value in os.environ.items() if not key.startswith("VL3D_"))
        self.environment.update(PATH="%s:%s" % (os.path.join(self.work, "bin"), os.environ["PATH"]), HOME=self.work, VL3D_STATE_DIR=os.path.join(self.work, "state"))
        self.addCleanup(self.tool, "stop")

    def tool(self, action, *options, **variables):
        done = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "oa_session.py"), action, "--cds-lib", self.cds] + list(options),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, env=dict(self.environment, **variables), cwd=self.work)
        self.errors = done.stderr
        self.assertNotIn("Traceback", done.stderr)
        return done

    def export(self, *options, **more):
        data = more.get("data") or self.data
        done = self.tool("export", "--lib", "SYNTH", "--cells", more.get("cells") or "TOP", "--data-dir", data, "--manifest", os.path.join(data, "manifest.json"), "--json", *options)
        lines = done.stdout.splitlines()
        self.progress = [json.loads(line.split(" ", 1)[1]) for line in lines if line.startswith("VL3D_EXPORT_PROGRESS ")]
        answer = json.loads("".join(line for line in lines if line.startswith("{")) or "{}")
        if not more.get("fails"):
            self.assertEqual(done.returncode, 0, "%s %s" % (answer, done.stderr))
            return answer["cells"][0]
        self.assertEqual(done.returncode, 2)
        return answer.get("error") or done.stderr

    def layout(self, data=None):
        path = os.path.join(data or self.data, DUMP + ".json")
        with open(path, "rb") as handle:
            contents = handle.read()
        with gzip.open(path + ".gz", "rb") as handle:
            self.assertEqual(handle.read(), contents)
        return json.loads(contents.decode("utf-8"))

    def changes(self):
        with open(os.path.join(self.data, DUMP + ".delta.json")) as handle:
            return json.load(handle)

    def calls(self):
        with open(os.path.join(self.library, "calls")) as handle:
            return handle.read().splitlines()

    def edit(self, name, change):
        time.sleep(0.02)  # another file time
        cell = read(self.library, name)
        change(cell)
        save(self.library, cell)

    def assert_as_exported_anew(self):
        """The file is what a process that knows nothing writes."""
        fresh = os.path.join(self.work, "fresh")
        self.export("--minutes", "0", data=fresh)
        kept, new = self.layout(), self.layout(fresh)
        for layout in (kept, new):
            for field in ("generatedAt", "exportId"):
                layout.pop(field)
        self.assertEqual(kept, new)

    def apply(self, before, changes):
        """The changes applied to the former layout, as docs/LAYOUT_JSON.md describes it."""
        control = changes["vl3dDelta"]
        self.assertEqual((control["schema"], control["from"]), ("vl3d.layout-delta.v1", before["exportId"]))
        result = {}
        for key in control["keys"]:
            if key != "shapes":
                self.assertEqual(key in control["same"], key not in changes, key)
                result[key] = before[key] if key in control["same"] else changes[key]
        shapes = [None] * control["shapeCount"]
        for start, target, count in control["runs"]:
            shapes[target:target + count] = before["shapes"][start:start + count]
        for index, shape in zip(control["added"], changes["shapes"]):
            self.assertIsNone(shapes[index])
            shapes[index] = shape
        kept = sum(run[2] for run in control["runs"])
        self.assertEqual((kept + len(control["added"]), kept + len(control["removed"])), (len(shapes), len(before["shapes"])))
        result["shapes"] = shapes
        return result

    def test_only_the_edited_cell_is_described_again(self):
        first = self.export()
        self.assertEqual((first["state"], first["entry"]["shapeCount"]), ("new", 108))
        self.assertFalse(os.path.exists(os.path.join(self.data, DUMP + ".delta.json")))
        before = self.layout()
        self.assertEqual(self.export()["state"], "same")
        self.assertEqual(self.layout()["exportId"], before["exportId"], "nothing is written without a change")
        self.assertEqual(self.calls(), ["start", "TOP VIA_A VIA_B UNIT LEAF"])

        def longer(cell):
            cell["shapes"][0] = rect("M1", 5, 10, 2600, 400, "a")
            cell["shapes"].append(rect("M2", 0, 0, 50, 50))

        self.edit("UNIT", longer)
        changed = self.export()
        self.assertEqual((changed["state"], changed["added"], changed["removed"]), ("changed", 2 * PLACED, PLACED))
        self.assertEqual(self.calls()[2:], ["UNIT VIA_A"])
        after, changes = self.layout(), self.changes()
        self.assertEqual(self.apply(before, changes), after)
        self.assertEqual(changes["vl3dDelta"]["to"], after["exportId"])
        self.assertTrue(set(("instances", "pins", "connections", "bbox")) <= set(changes["vl3dDelta"]["same"]), changes["vl3dDelta"]["same"])
        self.assert_as_exported_anew()

    def test_progress_names_the_stages(self):
        stages = lambda: [name for index, name in enumerate(item.get("stage") for item in self.progress) if not index or name != self.progress[index - 1].get("stage")]
        self.export()
        self.assertEqual(stages(), ["start", "read", "convert", "write"])
        self.edit("UNIT", lambda cell: cell["shapes"].append(rect("M2", 0, 0, 50, 50)))
        self.export()
        self.assertEqual(stages(), ["read", "convert", "write"], "Virtuoso was still there")
        # A dump that grows while Virtuoso works, and the cell being written, which does not count yet.
        told, path = [], os.path.join(self.work, "dump.tsv")
        watch = DumpWatch(path, 3, lambda message, **more: told.append(more))
        watch.look()
        for text in ("SCHEMA\t5\nMASTER\t1\ta\nSHA", "PE\tx\nMASTER\t2\tb\nSHAPE\ty\n"):
            with open(path, "a") as handle:
                handle.write(text)
            watch.look()
        self.assertEqual([(item["done"], item["total"], item["detail"]) for item in told], [(0, 3, "1 cell, 2 records"), (1, 3, "2 cells, 5 records")])

    def test_moved_added_and_deleted_instances(self):
        self.export()
        for change in (lambda cell: cell["instances"].__setitem__(1, ["I1", "UNIT", 90000, 5, "R180"]),
                       lambda cell: cell["instances"].pop(0),
                       lambda cell: cell["instances"].insert(2, ["NEW", "LEAF", 7, 8, "MX"]),
                       lambda cell: cell["shapes"].pop(0)):
            before = self.layout()
            self.edit("TOP", change)
            self.assertEqual(self.export()["state"], "changed")
            self.assertEqual(self.apply(before, self.changes()), self.layout())
        self.assert_as_exported_anew()
        self.assertEqual(self.calls().count("start"), 2, "the second start is the fresh export")

    def test_new_terminal_describes_the_parents_as_well(self):
        self.export()
        self.edit("UNIT", lambda cell: cell["pins"].append(["B", "output", "b", rect("M1", 0, 0, 9, 9, purpose="pin")]))
        self.export()
        self.assertEqual(self.calls()[2:], ["UNIT VIA_A", "TOP VIA_A VIA_B UNIT LEAF"])
        self.assertEqual(len([item for item in self.layout()["connections"] if item["terminal"] == "B"]), PLACED)
        self.assert_as_exported_anew()

    def test_random_edits(self):
        """Many small edits in a row: always the layout of a full export, and a list of changes that leads to it."""
        generator = random.Random(int(os.environ.get("VL3D_TEST_SEED") or 7))
        names = ["TOP", "UNIT", "LEAF"]

        def change(cell):
            kind = generator.choice(["add", "drop", "move", "net", "place", "remove", "pin", "via"])
            shapes, placed = cell["shapes"], cell["instances"]
            x, y = generator.randrange(-5000, 5000), generator.randrange(-5000, 5000)
            if kind == "add":
                shapes.insert(generator.randrange(len(shapes) + 1), rect(generator.choice(["M1", "M2", "M4"]), x, y, x + 100, y + 50, generator.choice(["", "n1"])))
            elif kind == "drop" and len(shapes) > 1:
                shapes.pop(generator.randrange(len(shapes)))
            elif kind == "move" and placed:
                generator.choice(placed)[2:] = [x, y, generator.choice(sorted(MOVES))]
            elif kind == "net" and shapes:
                generator.choice(shapes)["net"] = "n%d" % generator.randrange(4)
            elif kind == "place" and cell["cell"] != "LEAF":
                child = generator.choice(names[names.index(cell["cell"]) + 1:])
                placed.insert(generator.randrange(len(placed) + 1), ["N%d" % generator.randrange(10 ** 6), child, x, y, generator.choice(sorted(MOVES))])
            elif kind == "remove" and len(placed) > 1:
                placed.pop(generator.randrange(len(placed)))
            elif kind == "pin":
                cell["pins"].append(["P%d" % len(cell["pins"]), "input", generator.choice(["a", "b"]), rect("M1", x, y, x + 9, y + 9, purpose="pin")])
            elif kind == "via":
                cell["vias"].append([generator.choice(["VIA_A", "VIA_B"]), x, y, "R90", ""])

        def exporter(name):
            directory = os.path.join(self.work, name)
            os.mkdir(directory, 0o700)
            found = Exporter(self.cds, "", "", directory)
            self.addCleanup(found.close)
            return found

        old = os.environ["PATH"]
        os.environ["PATH"] = self.environment["PATH"]
        self.addCleanup(os.environ.__setitem__, "PATH", old)
        limits = {"depth": 8, "raise": [], "input_bytes": 1 << 28, "line_bytes": 1 << 24, "records": 10 ** 6, "sources": 1000,
                  "shapes": 10 ** 6, "instances": 10 ** 6, "pins": 10 ** 6, "connections": 10 ** 6}
        request = {"library": "SYNTH", "cells": ["TOP"], "view": "layout", "limits": limits}
        fresh = os.path.join(self.work, "fresh")
        for path in (self.data, fresh):
            os.mkdir(path)
        kept, before = exporter("kept"), None
        for step in range(int(os.environ.get("VL3D_TEST_STEPS") or 12)):
            for _ in range(generator.randrange(1, 4)):
                self.edit(generator.choice(names), change)
            state = kept.export(dict(request, data_dir=self.data), lambda message, **more: None)["cells"][0]["state"]
            other = exporter("fresh%d" % step)
            other.export(dict(request, data_dir=fresh), lambda message, **more: None)
            other.close()
            now, new = self.layout(), self.layout(fresh)
            if state == "changed" and os.path.exists(os.path.join(self.data, DUMP + ".delta.json")):
                self.assertEqual(self.apply(before, self.changes()), now)
            before = dict(now)
            for layout in (now, new):
                for field in ("generatedAt", "exportId"):
                    layout.pop(field)
            self.assertEqual(now, new, "step %d" % step)

    def test_deleted_cell(self):
        self.export()
        self.edit("UNIT", lambda cell: cell.update(instances=[]))
        os.unlink(os.path.join(self.library, "LEAF.json"))
        self.assertEqual(self.export()["removed"], 2 * 2 * PLACED)
        self.assert_as_exported_anew()

    def test_written_by_someone_else(self):
        """Without the file it wrote, the process does not claim to know what changed."""
        self.export()
        path = os.path.join(self.data, DUMP + ".json")
        os.unlink(path)
        self.assertEqual(self.export()["state"], "new")
        self.edit("LEAF", lambda cell: cell["shapes"].pop())
        self.assertEqual(self.export()["state"], "changed")
        with open(path, "a") as handle:
            handle.write(" ")
        self.edit("LEAF", lambda cell: cell["shapes"].pop())
        self.assertEqual(self.export()["state"], "new")
        self.assertFalse(os.path.exists(os.path.join(self.data, DUMP + ".delta.json")))

    def test_life_of_the_process(self):
        self.assertIn("No export process", self.tool("status").stdout)
        self.export("--minutes", "0")
        self.assertIn("No export process", self.tool("status").stdout)
        self.export("--minutes", "0.05")
        status = json.loads(self.tool("status", "--json").stdout)
        self.assertTrue(status["virtuoso"])
        self.assertEqual(status["cells"], [TOP])
        for directory, _, files in os.walk(os.path.join(self.work, "state")):
            self.assertEqual(os.stat(directory).st_mode & 0o077, 0, directory)
        limit = time.time() + 20
        while time.time() < limit and os.path.exists("/proc/%d" % status["pid"]):
            time.sleep(0.1)
        self.assertFalse(os.path.exists("/proc/%d" % status["pid"]), "it ends by itself")
        self.export()
        with open(self.cds, "a") as handle:
            handle.write("-- another library list\n")
        self.export()
        self.assertEqual(self.calls().count("start"), 4, "an edited cds.lib is read again")
        self.assertIn("Stopping", self.tool("stop").stdout)

    def assert_ended(self, seconds=10):
        """Nothing runs for this library any more, and no lock or socket is left."""
        def running():
            found = []
            for pid in os.listdir("/proc"):
                try:
                    with open("/proc/%d/cmdline" % int(pid), "rb") as handle:
                        command = handle.read().decode("utf-8", "replace").replace("\0", " ")
                except (IOError, OSError, ValueError):
                    continue
                if self.work in command:
                    found.append(command)
            return found

        limit = time.time() + seconds
        while running() and time.time() < limit:
            time.sleep(0.1)
        self.assertEqual(running(), [])
        left = [name for _, _, files in os.walk(os.path.join(self.work, "state")) for name in files]
        self.assertEqual([name for name in left if name in ("lock", "socket", "dump.tsv") or name.endswith(".cdslck")], [])

    def owner(self):
        """Stands for the viewer server: any process that can go away."""
        process = subprocess.Popen(["sleep", "600"])
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def test_ends_with_the_viewer(self):
        first, second = self.owner(), self.owner()
        self.export("--owner", str(first.pid))
        self.export("--owner", str(second.pid))
        first.kill()
        time.sleep(2.5)
        self.assertTrue(json.loads(self.tool("status", "--json").stdout)["virtuoso"], "the other viewer still uses it")
        second.kill()  # not waited for: a dead process that nobody has asked about is gone as well
        self.assert_ended()

        # Also in the middle of an export, with and without a process that stays.
        for minutes in ("10", "0"):
            viewer = self.owner()
            open(os.path.join(self.library, "hang"), "w").close()
            self.edit("UNIT", lambda cell: cell["shapes"].pop())
            started = self.calls().count("start")
            client = subprocess.Popen([sys.executable, os.path.join(ROOT, "tools", "oa_session.py"), "export", "--cds-lib", self.cds, "--lib", "SYNTH", "--cells", "TOP",
                                       "--data-dir", self.data, "--json", "--minutes", minutes, "--owner", str(viewer.pid)], env=self.environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            limit = time.time() + 20
            while self.calls().count("start") == started and time.time() < limit:
                time.sleep(0.05)
            time.sleep(0.5)
            viewer.kill()
            client.communicate()
            self.assertNotEqual(client.returncode, 0)
            self.assert_ended()
            os.unlink(os.path.join(self.library, "hang"))

        # The command line keeps it for the usual time.
        viewer = self.owner()
        self.export("--owner", str(viewer.pid))
        self.export()
        viewer.kill()
        time.sleep(2.5)
        self.assertTrue(json.loads(self.tool("status", "--json").stdout)["virtuoso"])
        self.tool("stop")
        self.assert_ended()

    def test_push_ends_with_the_viewer_or_virtuoso(self):
        """The process of a push knows its Virtuoso (a process above it) and the viewers of the data directory."""
        shell = os.path.join(self.work, "bin", "virtuoso-shell")  # the name counts
        shutil.copy("/bin/bash", shell)
        dump = os.path.join(self.work, "push.tsv")
        export(self.library, ("SYNTH", "TOP", "layout"), dump, ["TOP"], set(), False)

        def push():
            virtuoso = subprocess.Popen([shell, "-c", '"$@"; echo done; read line', "x", sys.executable, os.path.join(ROOT, "tools", "oa_session.py"), "push", "--cds-lib", self.cds,
                                         "--dump", dump, "--top", TOP, "--data-dir", self.data], env=self.environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, universal_newlines=True)
            self.addCleanup(virtuoso.stdout.close)
            self.addCleanup(virtuoso.communicate)
            said = ""
            while "done" not in said:
                line = virtuoso.stdout.readline()
                self.assertTrue(line, said)
                said += line
            return virtuoso

        os.mkdir(self.data, 0o700)
        for closed in ("viewer", "virtuoso", "virtuoso alone"):
            viewer = self.owner()
            note = os.path.join(self.data, ".viewer-%d" % viewer.pid)
            if closed != "virtuoso alone":
                with open(note, "w") as handle:
                    handle.write("%d %s\n" % tuple(process_stamp(viewer.pid)))
            virtuoso = push()
            time.sleep(1.5)
            self.assertIsNotNone(json.loads(self.tool("status", "--json").stdout), closed)
            (viewer if closed == "viewer" else virtuoso).kill()
            limit = time.time() + 10
            while json.loads(self.tool("status", "--json").stdout) is not None and time.time() < limit:
                time.sleep(0.2)
            self.assertIsNone(json.loads(self.tool("status", "--json").stdout), closed)
            virtuoso.kill()

    def test_layouts_handed_over_are_removed(self):
        """What is written for a server lies in the state directory; the data directory of a user is left alone."""
        stage = os.path.join(self.work, "state", "oa-stage", "0123456789ab")
        viewer = self.owner()
        self.export("--owner", str(viewer.pid), data=stage)
        self.export("--owner", str(viewer.pid))
        self.assertTrue(os.path.exists(os.path.join(stage, DUMP + ".json")))
        viewer.kill()
        self.assert_ended()
        self.assertFalse(os.path.exists(stage))
        self.layout()
        self.export("--minutes", "0", data=stage)
        self.assertEqual(self.tool("clean", "--data-dir", stage).returncode, 0)
        self.assertEqual(self.tool("clean", "--data-dir", self.data).returncode, 0)
        self.assertFalse(os.path.exists(stage))
        self.layout()

    def test_errors_are_told_and_leave_the_files(self):
        self.export()
        before = self.layout()
        self.assertIn("VL3D could not open NONE", self.export(cells="NONE", fails=True))
        self.edit("UNIT", lambda cell: cell["instances"].append(["X", "NONE", 0, 0, "R0"]))
        self.assertIn("VL3D could not open NONE", self.export(fails=True))
        self.assertEqual(self.layout(), before)
        self.edit("UNIT", lambda cell: cell["instances"].pop())
        self.assertEqual(self.export()["state"], "same")
        bad = os.path.join(self.work, "bad.json")
        with open(bad, "w") as handle:
            json.dump({"schemaVersion": 1, "id": "bad", "version": 1, "layers": {}}, handle)
        done = self.tool("export", "--lib", "SYNTH", "--cells", "TOP", "--data-dir", self.data, VL3D_PDK_PROFILE=bad)
        self.assertEqual(done.returncode, 2)
        self.assertIn("Nothing was exported", done.stderr)

    def push(self, cells, known, *options):
        """What tools/vl3d_push.il does after an edit, with the dump of the stand-in."""
        dump = os.path.join(self.work, "push.tsv")
        export(self.library, ("SYNTH", "TOP", "layout"), dump, cells, known, False)
        return self.tool("push", "--dump", dump, "--top", TOP, "--data-dir", self.data, "--manifest", os.path.join(self.data, "manifest.json"), *options)

    def test_push_from_another_virtuoso(self):
        every = set("SYNTH/%s/layout" % name for name in ("TOP", "UNIT", "LEAF"))
        leaf = "SYNTH/LEAF/layout"
        done = self.push(["TOP"], every - {TOP})
        self.assertEqual((done.returncode, done.stdout.split()), (3, ["MISSING", TOP]), done.stderr)
        self.assertEqual(self.push(["TOP"], set()).returncode, 0, self.errors)
        self.assertFalse(os.path.exists(os.path.join(self.library, "calls")), "no Virtuoso is started for a push")
        before = self.layout()
        self.edit("LEAF", lambda cell: cell["shapes"].pop())
        done = self.push(["TOP"], every - {TOP})
        self.assertEqual(done.stdout.split(), ["MISSING", leaf], "saved meanwhile")
        done = self.push(["LEAF"], every - {leaf}, "--unsaved", leaf)
        self.assertIn("0 shapes added, 16 removed", done.stdout)
        self.assertEqual(self.apply(before, self.changes()), self.layout())
        self.assertEqual(self.push(["TOP"], every - {TOP}).stdout.split(), ["MISSING", leaf], "the unsaved edit may be gone")
        self.assertIn("no change", self.push(["TOP", "LEAF"], every - {TOP, leaf}).stdout)
        # An export after the push looks at the files only.
        self.assertEqual(self.export()["state"], "same")

    def test_requests_of_other_accounts(self):
        self.export()
        if os.geteuid() != 0:
            self.skipTest("needs root")
        # Its directory is closed to everybody else, and so is a request that got there.
        directory = os.path.join(self.work, "state")
        done = subprocess.run([sys.executable, "-c", "import os,sys; os.setuid(65534); os.listdir(sys.argv[1])", directory], stderr=subprocess.PIPE)
        self.assertNotEqual(done.returncode, 0)


if __name__ == "__main__":
    unittest.main()
