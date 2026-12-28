#!/usr/bin/env python3
"""OA dump v5 (every master once) against the flat dump v4 of the same synthetic layout; limits, notes, files.

The flat file is written by a small walker of its own, so both descriptions are independent.
"""
from __future__ import print_function

import gzip
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path[:0] = [os.path.join(ROOT, "tools"), os.path.join(ROOT, "tests", "fixtures")]

import json_files  # noqa: E402
import layout_hierarchy  # noqa: E402
from stand_in_virtuoso import write_library  # noqa: E402

DBU = 1000
DUMP = "@".join(("SYNTH", "TOP", "layout"))
MOVES = {  # what each orientation does to a point, written out by hand
    "R0": lambda x, y: (x, y), "R90": lambda x, y: (-y, x), "R180": lambda x, y: (-x, -y), "R270": lambda x, y: (y, -x),
    "MX": lambda x, y: (x, -y), "MY": lambda x, y: (-x, y), "MXR90": lambda x, y: (y, x), "MYR90": lambda x, y: (-y, -x),
}


def rect(layer, x1, y1, x2, y2, net="", purpose="drawing"):
    return {"type": "rect", "layer": layer, "purpose": purpose, "width": 0, "net": net,
            "points": [(x1, y1), (x2, y1), (x2, y2), (x1, y2)], "path": None}


def masters():
    """id -> master; 1 is the top cell. 4 and 5 are the generated masters of native vias."""
    orients = sorted(MOVES)
    return {
        1: {"cell": "TOP", "shapes": [rect("M2", 0, 0, 40000, 2000, "SUP"), {"type": "path", "layer": "M1", "purpose": "drawing", "width": 105,
                                       "net": "SIG", "points": [(0, 5000), (9000, 5000)], "path": ("path", 105, "extend", "extend", "extend", 52.5, 52.5)}],
            "vias": [(4, 1000, 1000, "R90", "SUP"), (5, 7000, 1500, "MX", "SIG")],
            "pins": [("SUP", "inputOutput", "SUP", rect("M2", 0, 0, 2000, 2000, purpose="pin"))],
            "instances": [("I%d" % index, 2, 10000 * index, 20000 + 3 * index, orient) for index, orient in enumerate(orients)]},
        2: {"cell": "UNIT", "shapes": [rect("M1", 5, 10, 2000, 400, "a"), rect("M1", 0, 0, 100, 100)],
            "vias": [(4, 200, 200, "R0", "a"), (4, 700, 200, "MYR90", "")],
            "pins": [("A", "input", "a", rect("M1", 5, 10, 205, 400, purpose="pin"))],
            "instances": [("D1", 3, 100, 900, "MXR90"), ("D2", 3, 3100, 900, "R270")]},
        3: {"cell": "LEAF", "shapes": [rect("M1", 0, 0, 300, 50, "x"), rect("POLY", 10, -20, 30, 90)], "vias": [], "pins": [], "instances": []},
        4: {"cell": "VIA_A", "shapes": [rect("V1", -50, -50, 50, 50), rect("M1", -80, -60, 80, 60), rect("M2", -60, -80, 60, 80)],
            "vias": [], "pins": [], "instances": []},
        5: {"cell": "VIA_B", "shapes": [rect("M2", -200, -90, 200, 90)], "vias": [(4, -100, 0, "R0", ""), (4, 100, 0, "R0", "")], "pins": [], "instances": []},
    }


def box_of(points):
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def text(values, scale=1):
    return ",".join(repr(value / float(scale)) if scale != 1 else str(value) for value in values)


def points_text(points, scale=1):
    return ";".join(text(point, scale) for point in points)


HEAD = "SCHEMA\t%d\nCELL\tSYNTH\tTOP\tlayout\t1000.0\t%s\nTECH\tsynth_tech\n"
SOURCES = "".join("SOURCE\tSYNTH\t%s\tlayout\tmodule\toa-cellview\tnil\t1\n" % name for name in ("TOP", "UNIT", "LEAF"))


def write_v5(path, cells):
    with open(path, "w") as out:
        out.write(HEAD % (5, "0,0,40000,2000") + SOURCES)
        for number, cell in sorted(cells.items()):
            out.write("MASTER\t%d\tSYNTH\t%s\tlayout\t%s\t%s\t/lib/%s\n" % (
                number, cell["cell"], "via" if number in (4, 5) else "cell", "0,0,40000,2000" if number == 1 else "0,0,300,100", cell["cell"]))
            for shape in cell["shapes"]:
                extra = shape["path"] or ("rect", 0, "", "", "", 0, 0)
                out.write("\t".join(["SHAPE", shape["type"], shape["layer"], shape["purpose"], str(shape["width"]), text(box_of(shape["points"])),
                                     points_text(shape["points"]), shape["net"], ""] + [str(value) for value in extra]) + "\n")
            for number_of_via, x, y, orient, net in cell["vias"]:
                out.write("VIA\t%d\t%d\t%d\t%s\t%s\n" % (number_of_via, x, y, orient, net))
            for terminal, direction, net, shape in cell["pins"]:
                out.write("\t".join(["PIN", terminal, terminal, direction, net, shape["layer"], "pin", text(box_of(shape["points"])), points_text(shape["points"])]) + "\n")
            for name, child, x, y, orient in cell["instances"]:
                corners = [MOVES[orient](*point) for point in ((0, 0), (300, 100))]
                box = box_of([(x + a, y + b) for a, b in corners])
                out.write("INST\t%s\t%d\tSYNTH\t%s\tlayout\t%d\t%d\t%s\t1\t%s\n" % (name, child, cells[child]["cell"], x, y, orient, text(box)))
                out.write("TERM\tn_%s\ta\tA\n" % name)
        out.write("STATUS\tnil\t%d\t0\nENDCELL\tSYNTH\tTOP\tlayout\t%d\n" % (len(cells), len(cells)))


def write_v4(path, cells, max_depth=16):
    counts = {"SHAPE": 0, "INSTANCE": 0, "PIN": 0, "CONNECTION": 0, "depth": 0}
    lines = []

    def emit(kind, *fields):
        counts[kind] += 1
        lines.append("\t".join((kind,) + fields) + "\n")

    def shape_out(shape, moves, owner, cell_path, net):
        points = moves(shape["points"])
        extra = shape["path"] or ("rect", 0, "", "", "", 0, 0)
        extra = [extra[0], repr(extra[1] / 1000.0)] + list(extra[2:5]) + [repr(extra[5] / 1000.0), repr(extra[6] / 1000.0)]
        emit("SHAPE", owner, cell_path, shape["type"], shape["layer"], shape["purpose"], repr(shape["width"] / 1000.0),
             text(box_of(points), DBU), points_text(points, DBU), net or shape["net"], "", *extra)

    def via_out(number, moves, owner, cell_path, net):
        for shape in cells[number]["shapes"]:
            shape_out(shape, moves, owner, cell_path, net)
        for child, x, y, orient, child_net in cells[number]["vias"]:
            via_out(child, inside(moves, x, y, orient), owner, cell_path, net or child_net)

    def inside(moves, x, y, orient):
        return lambda points: moves([(x + a, y + b) for a, b in (MOVES[orient](*point) for point in points)])

    def walk(number, moves, cell_path, depth):
        cell = cells[number]
        counts["depth"] = max(counts["depth"], depth)
        for shape in cell["shapes"]:
            shape_out(shape, moves, cell["cell"], cell_path, "")
        for child, x, y, orient, net in cell["vias"]:
            via_out(child, inside(moves, x, y, orient), cell["cell"], cell_path, net)
        for terminal, direction, net, shape in cell["pins"]:
            points = moves(shape["points"])
            emit("PIN", cell["cell"], cell_path, terminal, terminal, direction, net, shape["layer"], "pin", text(box_of(points), DBU), points_text(points, DBU))
        for name, child, x, y, orient in cell["instances"]:
            place = inside(moves, x, y, orient)
            child_path = cell_path + "/" + name
            emit("INSTANCE", child_path, name, "SYNTH", cells[child]["cell"], "layout", text(box_of(place([(0, 0), (300, 100)])), DBU))
            emit("CONNECTION", child_path, cell_path, "n_" + name, "a", "A")
            if depth < max_depth:
                walk(child, place, child_path, depth + 1)

    walk(1, lambda points: list(points), "TOP", 0)
    with open(path, "w") as out:
        out.write(HEAD % (4, "0.0,0.0,40.0,2.0") + SOURCES + "".join(lines))
        out.write("STATUS\t%d\t%d\tnil\t%d\t%d\tnil\t%d\t%d\n" % (counts["SHAPE"], counts["SHAPE"], counts["depth"], max_depth, counts["PIN"], counts["CONNECTION"]))
        out.write("ENDCELL\tSYNTH\tTOP\tlayout\t%d\n" % counts["SHAPE"])


class LayoutHierarchy(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.mkdtemp(prefix="vl3d-hierarchy-")
        self.addCleanup(shutil.rmtree, self.work, True)

    def convert(self, writer, *options, **kwargs):
        name = "case%d" % len(os.listdir(self.work))
        raw, out = os.path.join(self.work, name, "raw"), os.path.join(self.work, name, "out")
        os.makedirs(raw)
        writer(os.path.join(raw, DUMP + ".tsv"), kwargs.get("cells") or masters())
        environment = dict(os.environ, **kwargs.get("environment", {}))
        for variable in ("VL3D_PDK_PROFILE", "VL3D_PDK_PROFILE_DIR", "VL3D_PDK_PROFILE_DIRS"):
            if variable not in kwargs.get("environment", {}):
                environment.pop(variable, None)
        completed = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "convert_layout_tsv.py"), "--input-dir", raw, "--output-dir", out,
                                    "--manifest", os.path.join(out, "manifest.json")] + list(options),
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, env=environment)
        self.output = completed.stdout + completed.stderr
        if kwargs.get("fails"):
            self.assertNotEqual(completed.returncode, 0, self.output)
            self.assertNotIn("Traceback", self.output)
            return None
        self.assertEqual(completed.returncode, 0, self.output)
        path = os.path.join(out, DUMP + ".json")
        with open(path, "rb") as handle:
            data = handle.read()
        with gzip.open(path + ".gz", "rb") as handle:
            self.assertEqual(handle.read(), data)
        self.assertGreaterEqual(os.stat(path + ".gz").st_mtime, os.stat(path).st_mtime, "an older sidecar is not served")
        with open(os.path.join(out, "manifest.json")) as handle:
            self.manifest = json.load(handle)
        return json.loads(data.decode("utf-8"))

    def test_same_layout_as_the_flat_dump(self):
        flat, nested = self.convert(write_v4), self.convert(write_v5)
        for item in flat["shapes"] + flat["instances"]:
            del item["id"]  # the place in the list says as much
        for scope in flat["deviceScopes"].values():
            scope["master"].pop("dbuPerMicron", None)  # a field of the layout, not of a cell
        for field in ("shapes", "instances", "pins", "connections", "bbox", "layers", "deviceScopes", "shapeCount", "maxShapeDepth", "ownerCellCount"):
            self.assertEqual(flat[field], nested[field], field)
        self.assertGreater(nested["shapeCount"], 60)
        # top: 2 + 3 + 7 shapes; 8 x UNIT with 2 + 2 x 3; 16 x LEAF with 2
        self.assertEqual(nested["shapeCount"], 12 + 8 * 8 + 16 * 2)
        path = next(shape for shape in nested["shapes"] if shape["type"] == "path")
        self.assertEqual((path["width"], path["beginExt"]), (0.105, 0.0525))
        self.assertNotIn("pathStyle", next(shape for shape in nested["shapes"] if shape["type"] == "rect"))
        self.assertEqual(nested["exportStatus"]["maxDepthReached"], 2)
        self.assertFalse(nested["exportStatus"]["truncated"] or nested["exportStatus"]["depthLimited"])
        self.assertNotIn("message", nested["exportStatus"])
        self.assertNotIn("warnings", nested)

    def test_depth_limit_says_what_is_missing(self):
        flat = self.convert(lambda path, cells: write_v4(path, cells, 1))
        nested = self.convert(write_v5, "--max-depth", "1")
        for item in flat["shapes"]:
            del item["id"]
        self.assertEqual(flat["shapes"], nested["shapes"])
        status = nested["exportStatus"]
        self.assertTrue(status["depthLimited"])
        self.assertFalse(status["truncated"])
        self.assertEqual(status["omitted"], {"reason": "depth", "fromLevel": 2, "toLevel": 2, "shapes": 32, "instances": 0})
        self.assertEqual(status["levels"], 3)
        self.assertIn("32 shapes on hierarchy level 2 are not in this export (depth limit 1). Export again with --max-depth 2", status["message"])
        self.assertEqual(self.manifest["cells"][0]["exportStatus"]["message"], status["message"])
        self.assertEqual(nested["warnings"][0]["message"], "VL3D-E4004: " + status["message"])
        self.convert(write_v5, "--max-depth", "0")
        self.assertIn("in 16 cells on hierarchy levels 1 to 2", self.output)

    def test_limits_are_raised_only_when_allowed_and_needed(self):
        nested = self.convert(write_v5, "--max-depth", "1", "--max-shapes", "50", "--raise-limits", "depth,shapes")
        status = nested["exportStatus"]
        self.assertEqual(status["limitsRaised"], {"depth": [1, 2], "shapes": [50, 108]})
        self.assertIn("they were raised for it: depth 2 instead of 1, shapes 108 instead of 50", status["note"])
        self.assertIn(status["note"], self.output)
        self.assertFalse(status["truncated"] or status["depthLimited"])
        self.assertNotIn("limitsRaised", self.convert(write_v5, "--raise-limits", "depth,shapes")["exportStatus"])
        # A size limit leaves out the deepest levels as a whole.
        status = self.convert(write_v5, "--max-shapes", "80")["exportStatus"]
        self.assertTrue(status["truncated"])
        self.assertEqual((status["omitted"]["reason"], status["omitted"]["fromLevel"], status["shapesEmitted"], status["shapesSeen"]), ("shapes", 2, 76, 108))
        self.assertIn("limit of 80 shapes", status["message"])
        self.assertIn("--shape-limit", status["message"])
        # Only a top level that is too large by itself is cut in the middle.
        status = self.convert(write_v5, "--max-shapes", "5")["exportStatus"]
        self.assertEqual((status["shapesEmitted"], status["truncated"], status["omitted"]["shapes"]), (5, True, 103))

    def test_one_profile_serves_both_sources(self):
        """Heights of streamLayers reach OA layers of the same name; rules win; unknown names are listed."""
        layer = lambda name, kind, low, high, **more: dict({"name": name, "kind": kind, "semantic": kind, "routing": True, "zBottomUm": low, "zTopUm": high}, **more)
        profile = {"schemaVersion": 1, "id": "synth", "version": 1, "extends": "generic", "streamLayers": {
            "1/0": layer("M1", "metal", 1.0, 1.4, metal=1), "2/0": layer("V1", "via", 1.4, 2.0, lowerLayer="M1", upperLayer="M2"),
            "3/0": layer("M2", "metal", 2.0, 2.9, metal=2, purpose="drawing"), "3/9": {"name": "M2", "purpose": "blocked", "kind": "marker"},
            "5/0": layer("METALX", "metal", 5.0, 6.0)}, "rules": [{"layers": ["M2"], "properties": {"zBottomUm": 2.5, "zTopUm": 3.0}}]}
        path = os.path.join(self.work, "profile.json")

        def with_layers(target, cells):
            write_v5(target, cells)
            with open(target) as handle:
                contents = handle.read()
            names = "".join("TECHLAYER\t%s\tunknown\tsynth_tech\n" % name for name in ("M1", "M2", "V1", "POLY"))
            with open(target, "w") as handle:
                handle.write(contents.replace(SOURCES, SOURCES + names))

        with open(path, "w") as handle:
            json.dump(profile, handle)
        layout = self.convert(with_layers, "--pdk-profile", path)
        layers = dict((item["name"], item) for item in layout["layers"])
        self.assertEqual([layers["M1"][key] for key in ("zBottomUm", "zTopUm", "thickness", "geometryApproximate")], [1.0, 1.4, 0.4, False])
        self.assertEqual([layers["V1"][key] for key in ("zBottomUm", "zTopUm", "lowerLayer", "upperLayer")], [1.4, 2.0, "M1", "M2"])
        self.assertEqual([layers["M2"][key] for key in ("zBottomUm", "zTopUm", "semantic")], [2.5, 3.0, "metal-2"], "a rule wins")
        self.assertEqual(layout["technology"]["approximateConductorLayers"], ["POLY"])
        self.assertIn("describes layers this technology has under no such name, so their values are not used: METALX", self.output)
        self.assertIn("use approximate stack geometry: POLY", self.output)

    def test_bad_profile_is_explained_without_a_traceback(self):
        path = os.path.join(self.work, "bad.json")
        with open(path, "w") as handle:
            json.dump({"schemaVersion": 1, "id": "bad", "version": 1, "rulez": [], "streamLayers": {
                "1/0": {"name": "M1", "thicknes": 1}, "2/0": {"name": "M2", "thicknes": 1}}}, handle)
        self.convert(write_v5, fails=True, environment={"VL3D_PDK_PROFILE": path})
        check = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "pdk_profile.py"), "--check"], env=dict(os.environ, VL3D_PDK_PROFILE=path),
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        self.assertEqual(check.returncode, 2)
        for output in (self.output, check.stderr):
            self.assertIn("VL3D-E5005", output)
            self.assertIn("thicknes in streamLayers.1/0, streamLayers.2/0 (did you mean thicknessUm?)", output)
            self.assertIn("rulez in the profile (did you mean rules?)", output)
            self.assertIn("allowed there: ", output)

    def export(self, *options, **variables):
        """tools/export_layouts.sh with a stand-in for virtuoso that puts a ready dump in place."""
        def ordinary_user():
            if os.geteuid() == 0:
                os.setgid(65534)
                os.setuid(65534)
        environment = {"PATH": "%s:/usr/bin:/bin" % os.path.join(self.work, "bin"), "HOME": self.home, "TMPDIR": self.home, "VL3D_PYTHON_BIN": sys.executable}
        environment.update(variables)
        return subprocess.run(["/bin/bash", os.path.join(ROOT, "tools", "export_layouts.sh"), "--lib", "SYNTH", "--cells", "TOP",
                               "--cds-lib", os.path.join(self.work, "cds.lib")] + list(options),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, env=environment,
                              cwd=self.home, preexec_fn=ordinary_user)

    def test_export_script(self):
        os.chmod(self.work, 0o755)
        self.home = os.path.join(self.work, "home")
        for name in ("bin", "home"):
            os.mkdir(os.path.join(self.work, name))
        os.chmod(self.home, 0o777)
        library = os.path.join(self.work, "SYNTH")
        os.mkdir(library)
        write_library(library, masters(), (4, 5))
        os.chmod(library, 0o777)
        with open(os.path.join(self.work, "cds.lib"), "w") as handle:
            handle.write("DEFINE SYNTH ./SYNTH\n")
        tool = os.path.join(self.work, "bin", "virtuoso")
        with open(tool, "w") as handle:
            handle.write('#!/bin/bash\necho started >> "$HOME/started"\nexec "%s" "%s" "%s"\n' % (
                sys.executable, os.path.join(ROOT, "tests", "fixtures", "stand_in_virtuoso.py"), library))
        os.chmod(tool, 0o755)
        if self.export("--help-me").returncode != 2:
            self.skipTest("the checkout is not readable for another account")
        started = os.path.join(self.home, "started")
        self.addCleanup(self.export, "--stop")

        # A bad profile: nothing is started.
        bad = os.path.join(self.work, "bad.json")
        with open(bad, "w") as handle:
            json.dump({"schemaVersion": 1, "id": "bad", "version": 1, "layers": {}}, handle)
        result = self.export("--profile", bad, "--data-dir", os.path.join(self.home, "data"))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("layers in the profile", result.stderr)
        self.assertIn("Nothing was exported", result.stderr)
        self.assertFalse(os.path.exists(started))

        # The manifest goes where the layouts go.
        data = os.path.join(self.home, "data")
        result = self.export("--data-dir", data)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(os.path.exists(started))
        self.assertFalse(os.path.exists(os.path.join(self.home, ".cache")))
        with open(os.path.join(data, "manifest.json")) as handle:
            cells = json.load(handle)["cells"]
        self.assertEqual([(cell["cell"], cell["shapeCount"], cell["path"]) for cell in cells], [("TOP", 108, "data/%s.json" % DUMP)])

        # Limits: raised by themselves, but not one the user has set, and not in low mode.
        low = {"VL3D_RESOURCE_MODE": "low"}
        for options, variables, shapes in ((["--shape-limit", "80"], {}, 76), (["--max-depth", "1"], {}, 76), ([], {"VL3D_MAX_DEPTH": "0"}, 12), ([], low, 108)):
            result = self.export("--data-dir", data, *options, **variables)
            self.assertEqual(result.returncode, 0, result.stderr)
            with open(os.path.join(data, "manifest.json")) as handle:
                self.assertEqual(json.load(handle)["cells"][0]["shapeCount"], shapes)
            self.assertEqual("are not in this export" in result.stdout, shapes < 108, result.stdout)

    @unittest.skipUnless(os.geteuid() == 0, "needs root")
    def test_export_script_as_root(self):
        result = subprocess.run(["/bin/bash", os.path.join(ROOT, "tools", "export_layouts.sh"), "--lib", "A", "--cells", "B"],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("VL3D-E3011", result.stderr)
        self.assertIn("runuser -u LAYOUT_OWNER", result.stderr)

    def test_damaged_dumps_are_refused(self):
        def without_master(path, cells):
            write_v5(path, cells)
            with open(path) as handle:
                contents = handle.read()
            with open(path, "w") as handle:
                handle.write(contents.replace("\tD2\t3\t", "\tD2\t9\t"))
        self.convert(without_master, fails=True)
        self.assertIn("Master 9 is used but not described", self.output)
        self.assertRaises(RuntimeError, layout_hierarchy.orientation, "R45")

    def test_gzip_pieces_are_one_member(self):
        import zlib
        for size in (0, 1, 70000, json_files.CHUNK_BYTES * 3 + 17):
            data = (b"abcdefgh" * 9 + os.urandom(16)) * (size // 88 + 1)
            data = data[:size]
            packed = json_files.gzip_data(data, workers=3)
            reader = zlib.decompressobj(31)
            self.assertEqual(reader.decompress(packed), data)
            self.assertTrue(reader.eof)
            self.assertEqual(reader.unused_data, b"")


if __name__ == "__main__":
    unittest.main()
