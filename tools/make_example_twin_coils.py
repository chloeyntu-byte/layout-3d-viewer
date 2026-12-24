#!/usr/bin/env python3
"""Generate the synthetic twin-coil demo layout (pure Python, no EDA needed).

    python3 tools/make_example_twin_coils.py [output.json]

Two identical octagonal spirals (same winding sense) side by side, each with its
own pair of pins, plus a few neighbouring "victim" wires. Driven in phase the two
magnetic dipoles add; driven in anti-phase the pair behaves like a figure-8
inductor and the far field largely cancels. All geometry and layer data are
fictional (see profiles/example-process.json).
"""
from __future__ import print_function

import json
import math
import os
import sys

sys.dont_write_bytecode = True  # keep the source tree free of __pycache__
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_example_inductor import LAYERS, WIDTH, R_OUT, SIDES, bbox_of, box_points, offset_polyline, r6, spiral_centerline  # noqa: E402

LIB, TOP = "EXAMPLE_LIB", "TWIN_COILS"
OFFSET = 62.0  # coil centres at x = -OFFSET and x = +OFFSET (um)


def build():
    shapes, pins, instances = [], [], []
    next_id = [100]

    def add_shape(layer, points, path, owner, net=""):
        shapes.append({"id": next_id[0], "layer": layer, "purpose": "drawing", "type": "polygon",
                       "ownerCell": owner, "hierPath": path, "net": net,
                       "bbox": bbox_of(points), "points": points})
        next_id[0] += 1

    def add_pin(name, layer, path, owner, box):
        pins.append({"id": len(pins), "terminal": name, "name": name, "net": name, "layer": layer, "purpose": "pin",
                     "ownerCell": owner, "hierPath": path, "worldBBox": bbox_of(box), "points": box,
                     "source": "synthetic"})

    center = spiral_centerline()
    for tag, dx in (("A", -OFFSET), ("B", OFFSET)):
        path = TOP + "/COIL_" + tag
        owner = "COIL_" + tag
        moved = [[p[0] + dx, p[1]] for p in center]
        add_shape("M6", offset_polyline(moved, WIDTH / 2.0), path, owner)
        inner = moved[-1]
        x_end = dx + R_OUT + 14.0
        add_shape("M5", box_points(inner[0] - 4, inner[1] - 3, x_end, inner[1] + 3), path, owner)
        for vx in (-2.0, 1.0):
            for vy in (-2.0, 1.0):
                add_shape("V5", box_points(inner[0] + vx, inner[1] + vy, inner[0] + vx + 1.0, inner[1] + vy + 1.0),
                          path, owner)
        p1 = moved[0]
        add_pin(tag + "1", "M6", path, owner, box_points(p1[0] - 3, p1[1] - 3, p1[0] + 3, p1[1] + 3))
        add_pin(tag + "2", "M5", path, owner, box_points(x_end - 6, inner[1] - 3, x_end, inner[1] + 3))

    # Neighbouring circuitry that the field reaches: a bias line under both coils,
    # a signal line on M5 above them and a block of M1 fingers between them.
    victims = TOP + "/NEIGHBOURS"
    add_shape("M1", box_points(-130.0, -72.0, 130.0, -68.0), victims, "NEIGHBOURS", "VBIAS")
    add_shape("M5", box_points(-130.0, 70.0, 130.0, 74.0), victims, "NEIGHBOURS", "SIG")
    for k in range(6):
        x = -9.0 + 3.2 * k
        add_shape("M1", box_points(x, 54.0, x + 1.2, 66.0), victims, "NEIGHBOURS", "OUT" if k % 2 else "VSS")

    xs = [p[0] for s in shapes for p in s["points"]]
    ys = [p[1] for s in shapes for p in s["points"]]
    bbox = {"min": [min(xs), min(ys)], "max": [max(xs), max(ys)]}
    for index, name in enumerate(("COIL_A", "COIL_B", "NEIGHBOURS")):
        owned = [s for s in shapes if s["ownerCell"] == name]
        box = bbox_of([p for s in owned for p in s["points"]])
        instances.append({"id": index, "hierPath": TOP + "/" + name, "parentPath": TOP, "name": name,
                          "master": {"library": LIB, "cell": name, "view": "layout"},
                          "worldBBox": box, "bbox": box, "depth": 1})
    layers = []
    for index, (name, kind, semantic, z0, z1, color) in enumerate(LAYERS):
        endpoints = {"lowerLayer": "M5", "upperLayer": "M6", "connectivitySource": "explicit"} if name == "V5" else {}
        layer = {"index": index, "name": name, "kind": kind, "semantic": semantic, "routing": True,
                 "defaultVisible": True, "color": color, "z": z0, "height": r6(z1 - z0),
                 "zBottomUm": z0, "zTopUm": z1, "thickness": r6(z1 - z0), "approximate": True,
                 "shapeCount": len([s for s in shapes if s["layer"] == name])}
        layer.update(endpoints)
        layers.append(layer)
    return {
        "schemaVersion": 2, "sourceSchemaVersion": 2, "units": "um", "dbuPerMicron": 1000,
        "library": LIB, "cell": TOP, "view": "layout", "generatedAt": "2026-01-01T00:00:00Z",
        "bbox": bbox, "layers": layers, "shapes": shapes, "instances": instances, "pins": pins,
        "connections": [], "shapeCount": len(shapes), "instanceCount": len(instances),
        "pinCount": len(pins), "connectionCount": 0,
        "technology": {"profile": "example-process", "source": "synthetic", "approximate": True,
                       "geometryApproximate": True},
        "deviceScopes": {}, "deviceMetadataComplete": True,
        "exportStatus": {"complete": True, "truncated": False},
        "description": "Entirely synthetic pair of identical octagonal spirals (M6 with M5 underpasses). "
                       "A1/A2 and B1/B2 are the terminals. Drive both coils in phase and their dipole fields "
                       "add; drive them in anti-phase (a figure-8 inductor) and the far field cancels. "
                       "M1/M5 lines named VBIAS, SIG and OUT/VSS stand in for nearby circuitry.",
    }


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "examples", "twin-coils.json")
    with open(out, "w") as handle:
        json.dump(build(), handle, indent=1)
        handle.write("\n")
    print("wrote", out)


if __name__ == "__main__":
    main()
