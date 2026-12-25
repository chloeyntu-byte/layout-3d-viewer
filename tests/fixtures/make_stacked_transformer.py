#!/usr/bin/env python3
"""Generate the synthetic stacked-transformer demo layout (pure Python, no EDA needed).

    python3 tests/fixtures/make_stacked_transformer.py [output.json]

Two octagonal windings stacked on the two top metals, with crossunders on a
third metal, on a stack whose layer names, count and thicknesses differ from
the other examples (TM2/TM1/MA/BM2/BM1, vias TV1/TV0/BV2/BV1, poly GP). The
windings sit in one instance declared as a transformer with a non-standard
device kind ("xfmr"); a small amplifier block (kind "mos") and a bias line sit
next to it. Nothing in the viewer depends on these names. All geometry and
layer data are fictional.
"""
from __future__ import print_function

import json
import math
import os
import sys

sys.dont_write_bytecode = True  # keep the source tree free of __pycache__
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "tools"))
from make_example_inductor import bbox_of, box_points, offset_polyline, r6  # noqa: E402

LIB, TOP = "EXAMPLE_LIB", "RF_DEMO"
WIDTH = 6.0
R_OUT = 52.0
LAYERS = [  # name, kind/semantic, z bottom, z top, colour, extra
    ("GP", "poly", 0.10, 0.28, "#b07cd8", {}),
    ("BM1", "metal", 0.50, 0.80, "#cc9b66", {}),
    ("BV1", "via", 0.80, 1.10, "#8ea5c8", {"lowerLayer": "BM1", "upperLayer": "BM2"}),
    ("BM2", "metal", 1.10, 1.40, "#c2c46b", {}),
    ("BV2", "via", 1.40, 2.00, "#8ea5c8", {"lowerLayer": "BM2", "upperLayer": "MA"}),
    ("MA", "metal", 2.00, 2.90, "#6bc4a6", {}),
    ("TV0", "via", 2.90, 3.60, "#8ea5c8", {"lowerLayer": "MA", "upperLayer": "TM1"}),
    ("TM1", "metal", 3.60, 5.60, "#5aa2ec", {}),
    ("TV1", "via", 5.60, 6.20, "#8ea5c8", {"lowerLayer": "TM1", "upperLayer": "TM2"}),
    ("TM2", "metal", 6.20, 9.20, "#ec5aa5", {"electrical": {"material": "aluminium"}}),
]


def polar(r, deg):
    a = math.radians(deg)
    return [r * math.cos(a), r * math.sin(a)]


def centerline(sides):
    return [polar(R_OUT - 2.0 * k, 22.5 + 45.0 * k) for k in range(sides + 1)]


def build():
    shapes, pins, instances = [], [], []
    next_id = [100]

    def add(layer, points, path, owner, net=""):
        shapes.append({"id": next_id[0], "layer": layer, "purpose": "drawing", "type": "polygon",
                       "ownerCell": owner, "hierPath": path, "net": net, "bbox": bbox_of(points), "points": points})
        next_id[0] += 1

    def pin(name, layer, path, owner, centre, half=3.0):
        box = box_points(centre[0] - half, centre[1] - half, centre[0] + half, centre[1] + half)
        pins.append({"id": len(pins), "terminal": name, "name": name, "net": name, "layer": layer, "purpose": "pin",
                     "ownerCell": owner, "hierPath": path, "worldBBox": bbox_of(box), "points": box, "source": "synthetic"})

    def via_array(layer, at, path, owner):
        for dx in (-2.0, 1.0):
            for dy in (-2.0, 1.0):
                add(layer, box_points(at[0] + dx, at[1] + dy, at[0] + dx + 1.0, at[1] + dy + 1.0), path, owner)

    xf = TOP + "/XF"
    # Primary: 2.5 turns on TM2, inner end at 202.5 deg; via stack TV1 -> TM1 pad -> TV0 -> MA crossunder.
    primary = centerline(20)
    add("TM2", offset_polyline(primary, WIDTH / 2.0), xf, "XF", "P")
    inner = primary[-1]
    via_array("TV1", inner, xf, "XF")
    add("TM1", box_points(inner[0] - 3, inner[1] - 3, inner[0] + 3, inner[1] + 3), xf, "XF", "P")
    via_array("TV0", inner, xf, "XF")
    p_end = polar(R_OUT + 14.0, 202.5)
    add("MA", offset_polyline([[inner[0] - 2 * math.cos(math.radians(202.5)), inner[1] - 2 * math.sin(math.radians(202.5))], p_end], 3.0), xf, "XF", "P")
    pin("P1", "TM2", xf, "XF", primary[0])
    pin("P2", "MA", xf, "XF", p_end)
    # Secondary: 2 turns on TM1 directly below, inner end at 22.5 deg; TV0 -> MA crossunder.
    secondary = centerline(16)
    add("TM1", offset_polyline(secondary, WIDTH / 2.0), xf, "XF", "S")
    s_inner = secondary[-1]
    via_array("TV0", s_inner, xf, "XF")
    s_end = polar(R_OUT + 14.0, 22.5)
    add("MA", offset_polyline([[s_inner[0] - 2 * math.cos(math.radians(22.5)), s_inner[1] - 2 * math.sin(math.radians(22.5))], s_end], 3.0), xf, "XF", "S")
    pin("S1", "TM1", xf, "XF", secondary[0], half=2.5)
    pin("S2", "MA", xf, "XF", s_end)

    # Neighbours: an amplifier block (gate fingers on GP, BM1 straps, BV1/BM2 output) and a bias line.
    amp = TOP + "/AMP"
    for k in range(5):
        x = 80.0 + 3.0 * k
        add("GP", box_points(x, -20.0, x + 0.6, 0.0), amp, "AMP", "G")
        add("BM1", box_points(x + 1.2, -20.0, x + 2.2, 0.0), amp, "AMP", "D" if k % 2 else "S")
    add("BM2", box_points(80.0, 2.0, 96.0, 5.0), amp, "AMP", "D")
    for k in range(3):
        add("BV1", box_points(84.2 + 6.0 * k, 2.5, 85.2 + 6.0 * k, 3.5), amp, "AMP", "D")
    add("BM1", box_points(-90.0, -80.0, 120.0, -76.0), TOP + "/BIAS", "BIAS", "VB")

    xs = [p[0] for s in shapes for p in s["points"]]
    ys = [p[1] for s in shapes for p in s["points"]]
    bbox = {"min": [min(xs), min(ys)], "max": [max(xs), max(ys)]}
    for index, (name, cell) in enumerate((("XF", "XFMR"), ("AMP", "AMP"), ("BIAS", "BIAS"))):
        owned = [s for s in shapes if s["ownerCell"] == name]
        box = bbox_of([p for s in owned for p in s["points"]])
        instances.append({"id": index, "hierPath": TOP + "/" + name, "parentPath": TOP, "name": name,
                          "master": {"library": LIB, "cell": cell, "view": "layout"}, "worldBBox": box, "bbox": box, "depth": 1})
    layers = []
    for index, (name, kind, z0, z1, color, extra) in enumerate(LAYERS):
        layer = {"index": index, "name": name, "kind": kind, "semantic": kind, "routing": True, "defaultVisible": True,
                 "color": color, "z": z0, "height": r6(z1 - z0), "zBottomUm": z0, "zTopUm": z1, "thickness": r6(z1 - z0),
                 "approximate": True, "shapeCount": len([s for s in shapes if s["layer"] == name])}
        if kind == "via":
            layer["connectivitySource"] = "explicit"
        layer.update(extra)
        layers.append(layer)
    return {
        "schemaVersion": 2, "sourceSchemaVersion": 2, "units": "um", "dbuPerMicron": 1000,
        "library": LIB, "cell": TOP, "view": "layout", "generatedAt": "2026-01-01T00:00:00Z",
        "bbox": bbox, "layers": layers, "shapes": shapes, "instances": instances, "pins": pins,
        "connections": [], "shapeCount": len(shapes), "instanceCount": len(instances),
        "pinCount": len(pins), "connectionCount": 0,
        "technology": {"profile": "synthetic", "source": "synthetic", "approximate": True, "geometryApproximate": True},
        "deviceScopes": {
            TOP + "/XF": {"kind": "xfmr", "master": {"library": LIB, "cell": "XFMR", "view": "layout"}},
            TOP + "/AMP": {"kind": "mos", "master": {"library": LIB, "cell": "AMP", "view": "layout"}},
        },
        "deviceMetadataComplete": True,
        "exportStatus": {"complete": True, "truncated": False},
        "description": "Entirely synthetic stacked transformer: primary on TM2 (P1/P2), secondary on TM1 directly below "
                       "(S1/S2), crossunders on MA, on a stack with unusual layer names. The windings' instance is "
                       "declared with device kind 'xfmr'; AMP (kind 'mos') and a bias line sit next to it.",
    }


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
        os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests", "fixtures", "stacked-transformer.json")
    with open(out, "w") as handle:
        json.dump(build(), handle, indent=1)
        handle.write("\n")
    print("wrote", out)


if __name__ == "__main__":
    main()
