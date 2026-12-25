#!/usr/bin/env python3
"""Generate two synthetic layouts for passive-device recognition by name.

    python3 tests/fixtures/make_coil_fixtures.py [output_dir]

tests/fixtures/inductor-long-leads.json
    An octagonal spiral (M6, M5 underpass) whose two terminals run ~150 um away
    on straight leads to tap pins, inside a module named "SpiralInd".
tests/fixtures/coil-in-circuit.json
    A one-turn coil with two long legs (pins P and N), a centre tap tied to a
    wide supply line (pin VDD), a radial patterned shield underneath and a
    guard ring (pin GND), all inside one module "TankCoil"; next to it an
    amplifier block, a seal-ring frame around everything and three modules whose
    names only look similar ("index_reg", "BIND_CELL", "windmill").
All geometry and names are fictional (layers as in profiles/example-process.json).
"""
from __future__ import print_function

import json
import math
import os
import sys

sys.dont_write_bytecode = True  # keep the source tree free of __pycache__
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "tools"))
from make_example_inductor import LAYERS, WIDTH, R_OUT, bbox_of, box_points, offset_polyline, r6, spiral_centerline  # noqa: E402

LIB = "EXAMPLE_LIB"


class Builder(object):
    def __init__(self, top):
        self.top = top
        self.shapes, self.pins, self.owners = [], [], {}
        self.next_id = 100

    def shape(self, layer, points, owner, net=""):
        path = self.top + "/" + owner
        self.shapes.append({"id": self.next_id, "layer": layer, "purpose": "drawing", "type": "polygon",
                            "ownerCell": owner, "hierPath": path, "net": net, "bbox": bbox_of(points), "points": points})
        self.next_id += 1

    def pin(self, name, layer, owner, centre, half=3.0):
        box = box_points(centre[0] - half, centre[1] - half, centre[0] + half, centre[1] + half)
        self.pins.append({"id": len(self.pins), "terminal": name, "name": name, "net": name, "layer": layer,
                          "purpose": "pin", "ownerCell": owner, "hierPath": self.top + "/" + owner,
                          "worldBBox": bbox_of(box), "points": box, "source": "synthetic"})

    def layout(self, masters, description, device_scopes=None):
        xs = [p[0] for s in self.shapes for p in s["points"]]
        ys = [p[1] for s in self.shapes for p in s["points"]]
        instances = []
        for index, owner in enumerate(sorted(set(s["ownerCell"] for s in self.shapes))):
            box = bbox_of([p for s in self.shapes if s["ownerCell"] == owner for p in s["points"]])
            instances.append({"id": index, "hierPath": self.top + "/" + owner, "parentPath": self.top, "name": owner,
                              "master": {"library": LIB, "cell": masters.get(owner, owner), "view": "layout"},
                              "worldBBox": box, "bbox": box, "depth": 1})
        layers = []
        for index, (name, kind, semantic, z0, z1, color) in enumerate(LAYERS):
            layer = {"index": index, "name": name, "kind": kind, "semantic": semantic, "routing": True,
                     "defaultVisible": True, "color": color, "z": z0, "height": r6(z1 - z0), "zBottomUm": z0,
                     "zTopUm": z1, "thickness": r6(z1 - z0), "approximate": True,
                     "shapeCount": len([s for s in self.shapes if s["layer"] == name])}
            if name == "V5":
                layer.update({"lowerLayer": "M5", "upperLayer": "M6", "connectivitySource": "explicit"})
            layers.append(layer)
        return {
            "schemaVersion": 2, "sourceSchemaVersion": 2, "units": "um", "dbuPerMicron": 1000,
            "library": LIB, "cell": self.top, "view": "layout", "generatedAt": "2026-01-01T00:00:00Z",
            "bbox": {"min": [min(xs), min(ys)], "max": [max(xs), max(ys)]}, "layers": layers,
            "shapes": self.shapes, "instances": instances, "pins": self.pins, "connections": [],
            "shapeCount": len(self.shapes), "instanceCount": len(instances), "pinCount": len(self.pins),
            "connectionCount": 0,
            "technology": {"profile": "example-process", "source": "synthetic", "approximate": True,
                           "geometryApproximate": True},
            "deviceScopes": device_scopes or {}, "deviceMetadataComplete": True,
            "exportStatus": {"complete": True, "truncated": False}, "description": description,
        }


def via_array(b, at, owner):
    for dx in (-2.0, 1.0):
        for dy in (-2.0, 1.0):
            b.shape("V5", box_points(at[0] + dx, at[1] + dy, at[0] + dx + 1.0, at[1] + dy + 1.0), owner)


def long_leads():
    b = Builder("LEADS_DEMO")
    owner = "L1"
    centre = spiral_centerline()
    b.shape("M6", offset_polyline(centre, WIDTH / 2.0), owner)
    inner = centre[-1]
    x_end = R_OUT + 14.0
    b.shape("M5", box_points(inner[0] - 4, inner[1] - 3, x_end, inner[1] + 3), owner)
    via_array(b, inner, owner)
    # Straight leads, ~150 um, from both terminals to the right; tap pins at their ends.
    start = centre[0]
    lead = 150.0
    b.shape("M6", box_points(start[0] - 3, start[1] - 3, start[0] + lead, start[1] + 3), owner)
    b.shape("M5", box_points(x_end - 6, inner[1] - 3, x_end + lead, inner[1] + 3), owner)
    b.pin("P1", "M6", owner, [start[0] + lead - 3, start[1]])
    b.pin("P2", "M5", owner, [x_end + lead - 3, inner[1]])
    return b.layout({owner: "SpiralInd"},
                    "Entirely synthetic octagonal spiral with ~150 um straight leads to tap pins P1/P2, in module "
                    "L1 (cell SpiralInd). Recognised by name; the leads belong to the winding.")


def octagon(radius):
    return [[radius * math.cos(math.radians(22.5 + 45 * k)), radius * math.sin(math.radians(22.5 + 45 * k))] for k in range(8)]


def coil_in_circuit():
    b = Builder("RX_DEMO")
    tank = "TANK0"
    r, w, leg = 60.0, 10.0, 150.0
    # One-turn coil on M6, open at the bottom (between -112.5 and -67.5 degrees), legs going down.
    pts = []
    for k in range(8):
        ang = math.radians(-67.5 + 45 * k)
        pts.append([r * math.cos(ang), r * math.sin(ang)])
    b.shape("M6", offset_polyline(pts, w / 2.0), tank, "TANK")
    left, right = pts[-1], pts[0]
    b.shape("M6", box_points(left[0] - w / 2, left[1] - leg, left[0] + w / 2, left[1] + 2), tank, "N")
    b.shape("M6", box_points(right[0] - w / 2, right[1] - leg, right[0] + w / 2, right[1] + 2), tank, "P")
    b.pin("P", "M6", tank, [right[0], right[1] - leg + 4])
    b.pin("N", "M6", tank, [left[0], left[1] - leg + 4])
    # Centre tap at the top, tied to a wide supply line.
    top_y = r * math.cos(math.radians(22.5)) + w / 2
    b.shape("M6", box_points(-4, top_y - 2, 4, 105), tank, "VDD")
    b.shape("M6", box_points(-180, 105, 180, 125), tank, "VDD")
    b.pin("VDD", "M6", tank, [150, 115])
    # Patterned ground shield under the coil (M1 radial fingers, unconnected) and a guard ring with a pin.
    for k in range(16):
        a = math.radians(11.25 + 22.5 * k)
        c, s = math.cos(a), math.sin(a)
        n = [-s * 1.0, c * 1.0]
        p0, p1 = [12 * c, 12 * s], [62 * c, 62 * s]
        b.shape("M1", [[r6(p0[0] + n[0]), r6(p0[1] + n[1])], [r6(p1[0] + n[0]), r6(p1[1] + n[1])],
                       [r6(p1[0] - n[0]), r6(p1[1] - n[1])], [r6(p0[0] - n[0]), r6(p0[1] - n[1])]], tank, "")
    ro, ri = octagon(84.0), octagon(78.0)
    for k in range(8):
        quad = [ro[k], ro[(k + 1) % 8], ri[(k + 1) % 8], ri[k]]
        b.shape("M1", [[r6(x), r6(y)] for x, y in quad], tank, "GND")
    b.pin("GND", "M1", tank, [(ro[0][0] + ri[0][0]) / 2, (ro[0][1] + ri[0][1]) / 2], half=2.0)
    # Outside the passive module.
    for k in range(4):
        b.shape("M1", box_points(-20 + 12 * k, -230, -14 + 12 * k, -200), "AMP", "D" if k % 2 else "S")
    b.shape("M5", box_points(-30, -195, 30, -190), "AMP", "OUT")
    for name, x in (("index_reg", -170.0), ("BIND_CELL", 120.0), ("windmill", -170.0)):
        y = -120.0 if name != "windmill" else 40.0
        b.shape("M5", box_points(x, y, x + 40, y + 20), name, name.upper())
    for layer in ("M6", "M5"):
        b.shape(layer, box_points(-240, -260, 240, -250), "SEAL")
        b.shape(layer, box_points(-240, 150, 240, 160), "SEAL")
        b.shape(layer, box_points(-240, -250, -230, 150), "SEAL")
        b.shape(layer, box_points(230, -250, 240, 150), "SEAL")
    return b.layout({tank: "TankCoil", "AMP": "AMP", "SEAL": "SEAL_RING"},
                    "Entirely synthetic one-turn coil with long legs (P, N), a centre tap tied to a supply line (VDD), "
                    "a patterned M1 shield and a guard ring (GND) in module TANK0 (cell TankCoil); an amplifier, a "
                    "seal-ring frame and look-alike module names around it.",
                    {"RX_DEMO/AMP": {"kind": "mos"}})


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests", "fixtures")
    for name, data in (("inductor-long-leads.json", long_leads()), ("coil-in-circuit.json", coil_in_circuit())):
        path = os.path.join(out, name)
        with open(path, "w") as handle:
            json.dump(data, handle, indent=1)
            handle.write("\n")
        print("wrote", path)


if __name__ == "__main__":
    main()
