#!/usr/bin/env python3
"""Generate a parameterised, purely synthetic VL3D stress layout.

    python3 tools/make_stress_layout.py --shapes 120000 --output stress-120k.json
    python3 tools/make_stress_layout.py --shapes 500000 --output stress-500k.json --manifest manifest.json

The layout mimics the shape mix of a dense RF/analog block: via and contact arrays dominate,
followed by axis-aligned metal (MOM fingers, straps, guard rings), with a small share of
non-rectilinear geometry (octagonal spiral segments, 45-degree paths, octagonal pads). It has a
two-level hierarchy (tiles -> devices), scoped nets, pins and parent/child connections, so net
selection, hierarchy highlighting and pin lists are exercised as well as rendering.

Every name, coordinate and layer-stack value is fictional. Nothing here describes a real process.
Output is schema-v2 JSON in micrometres; `--manifest` writes (or merges into) a viewer manifest so
`vl3d web --data-dir <dir>` / `tools/server.mjs --data-dir <dir>` can serve it directly.
"""
from __future__ import print_function

import argparse
import gzip
import json
import math
import os
import random

LIBRARY = "SYNTH_STRESS"
# name, kind, z bottom, z top, colour, (lower, upper) for connectors. Fictional stack.
LAYERS = [
    ("OD", "active", 0.00, 0.10, "#4cc9a7", None),
    ("POLY", "poly", 0.10, 0.28, "#f97316", None),
    ("CT", "contact", 0.28, 0.55, "#f8f0d8", (None, "M1")),
    ("M1", "metal", 0.55, 0.75, "#4dabf7", None),
    ("V1", "via", 0.75, 0.95, "#ffd166", ("M1", "M2")),
    ("M2", "metal", 0.95, 1.15, "#51cf66", None),
    ("V2", "via", 1.15, 1.35, "#80ed99", ("M2", "M3")),
    ("M3", "metal", 1.35, 1.55, "#ffd43b", None),
    ("V3", "via", 1.55, 1.75, "#56cfe1", ("M3", "M4")),
    ("M4", "metal", 1.75, 1.95, "#f06595", None),
    ("V4", "via", 1.95, 2.25, "#c77dff", ("M4", "M5")),
    ("M5", "metal", 2.25, 2.75, "#b197fc", None),
    ("V5", "via", 2.75, 3.25, "#ff8fab", ("M5", "M6")),
    ("M6", "metal", 3.25, 4.25, "#38d9a9", None),
    ("V6", "via", 4.25, 4.85, "#ffd166", ("M6", "M7")),
    ("M7", "metal", 4.85, 7.85, "#f5c518", None),
]
TILE = 64.0           # tile pitch (um)
PAD_SIDES = 8


def r4(value):
    return round(value, 4)


def rect_points(x0, y0, x1, y1):
    return [[r4(x0), r4(y0)], [r4(x1), r4(y0)], [r4(x1), r4(y1)], [r4(x0), r4(y1)]]


def bbox_of(points):
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return {"min": [min(xs), min(ys)], "max": [max(xs), max(ys)]}


class Writer(object):
    """Collects shapes as pre-serialised JSON text so a million shapes stay cheap in memory."""

    def __init__(self):
        self.shapes = []
        self.count = 0
        self.layer_counts = {}
        self.bbox = None

    def _grow(self, box):
        if self.bbox is None:
            self.bbox = {"min": list(box["min"]), "max": list(box["max"])}
            return
        self.bbox["min"][0] = min(self.bbox["min"][0], box["min"][0])
        self.bbox["min"][1] = min(self.bbox["min"][1], box["min"][1])
        self.bbox["max"][0] = max(self.bbox["max"][0], box["max"][0])
        self.bbox["max"][1] = max(self.bbox["max"][1], box["max"][1])

    def add(self, shape_type, layer, path, owner, net, points, **extra):
        box = bbox_of(points) if shape_type != "path" else extra.pop("bbox")
        record = {"type": shape_type, "layer": layer, "purpose": "drawing", "hierPath": path,
                  "ownerCell": owner, "net": net, "bbox": box, "points": points}
        record.update(extra)
        self.shapes.append(json.dumps(record, separators=(",", ":")))
        self.count += 1
        self.layer_counts[layer] = self.layer_counts.get(layer, 0) + 1
        self._grow(box)

    def rect(self, layer, path, owner, net, x0, y0, x1, y1):
        self.add("rect", layer, path, owner, net, rect_points(x0, y0, x1, y1))

    def polygon(self, layer, path, owner, net, points):
        self.add("polygon", layer, path, owner, net, [[r4(x), r4(y)] for x, y in points])

    def path(self, layer, path, owner, net, points, width):
        pts = [[r4(x), r4(y)] for x, y in points]
        half = width / 2.0
        box = bbox_of(pts)
        box = {"min": [r4(box["min"][0] - half), r4(box["min"][1] - half)],
               "max": [r4(box["max"][0] + half), r4(box["max"][1] + half)]}
        self.add("path", layer, path, owner, net, pts, width=width, bbox=box)

    def via_array(self, layer, path, owner, net, x0, y0, columns, rows, size, pitch):
        for column in range(columns):
            for row in range(rows):
                x = x0 + column * pitch
                y = y0 + row * pitch
                self.rect(layer, path, owner, net, x, y, x + size, y + size)


def mos_array(w, ox, oy, path, owner, fingers):
    """Multi-finger device: diffusion, poly gates, S/D contact columns, M1 strips, V1 to M2 straps."""
    pitch = 0.9
    width = fingers * pitch + 0.6
    w.rect("OD", path, owner, "B", ox, oy, ox + width, oy + 8.0)
    for finger in range(fingers):
        x = ox + 0.45 + finger * pitch
        w.rect("POLY", path, owner, "G", x, oy - 0.6, x + 0.18, oy + 8.6)
    w.rect("POLY", path, owner, "G", ox, oy - 1.2, ox + width, oy - 0.6)
    for column in range(fingers + 1):
        x = ox + 0.12 + column * pitch
        net = "S" if column % 2 == 0 else "D"
        w.via_array("CT", path, owner, net, x, oy + 0.4, 1, 12, 0.12, 0.6)
        w.rect("M1", path, owner, net, x - 0.06, oy + 0.2, x + 0.18, oy + 7.8)
        w.via_array("V1", path, owner, net, x - 0.02, oy + 0.8, 1, 9 if net == "S" else 8, 0.16, 0.75)
    w.rect("M2", path, owner, "S", ox, oy + 0.6, ox + width, oy + 1.4)
    w.rect("M2", path, owner, "D", ox, oy + 6.6, ox + width, oy + 7.4)
    return width


def mom_cap(w, ox, oy, path, owner, fingers, length):
    """Interdigitated MOM capacitor on M1-M4 with via arrays down the bus bars."""
    pitch = 0.4
    span = fingers * pitch
    for metal in ("M1", "M2", "M3", "M4"):
        w.rect(metal, path, owner, "PLUS", ox, oy, ox + span, oy + 0.6)
        w.rect(metal, path, owner, "MINUS", ox, oy + length + 1.2, ox + span, oy + length + 1.8)
        for finger in range(fingers):
            x = ox + finger * pitch
            if finger % 2 == 0:
                w.rect(metal, path, owner, "PLUS", x, oy + 0.6, x + 0.2, oy + length + 0.6)
            else:
                w.rect(metal, path, owner, "MINUS", x, oy + 1.2, x + 0.2, oy + length + 1.2)
    for via in ("V1", "V2", "V3"):
        for finger in range(0, fingers, 2):
            x = ox + finger * pitch + 0.02
            w.via_array(via, path, owner, "PLUS", x, oy + 0.22, 1, 1, 0.16, 0.3)
            w.via_array(via, path, owner, "MINUS", x + pitch, oy + length + 1.42, 1, 1, 0.16, 0.3)


def guard_ring(w, ox, oy, size, path, owner):
    step = 0.6
    count = int(size / step)
    for side in range(4):
        for index in range(count):
            t = index * step
            x, y = [(ox + t, oy), (ox + size, oy + t), (ox + size - t, oy + size), (ox, oy + size - t)][side]
            w.rect("CT", path, owner, "B", x, y, x + 0.12, y + 0.12)
    w.rect("M1", path, owner, "B", ox - 0.2, oy - 0.2, ox + size + 0.4, oy + 0.3)
    w.rect("M1", path, owner, "B", ox - 0.2, oy + size - 0.2, ox + size + 0.4, oy + size + 0.3)
    w.rect("M1", path, owner, "B", ox - 0.2, oy, ox + 0.3, oy + size)
    w.rect("M1", path, owner, "B", ox + size - 0.1, oy, ox + size + 0.4, oy + size)


def octagon(cx, cy, radius, rotation=math.pi / 8):
    return [(cx + radius * math.cos(rotation + k * 2 * math.pi / PAD_SIDES),
             cy + radius * math.sin(rotation + k * 2 * math.pi / PAD_SIDES)) for k in range(PAD_SIDES)]


def spiral_inductor(w, cx, cy, path, owner, turns, outer, width, spacing):
    """Octagonal spiral built from 45-degree trapezoid segments on M7, underpass on M6 + V6."""
    for turn in range(turns):
        r_out = outer - turn * (width + spacing)
        r_in = r_out - width
        if r_in <= width:
            break
        outer_pts = octagon(cx, cy, r_out)
        inner_pts = octagon(cx, cy, r_in)
        for side in range(PAD_SIDES):
            if turn == turns - 1 and side == PAD_SIDES - 1:
                continue
            a, b = side, (side + 1) % PAD_SIDES
            w.polygon("M7", path, owner, "P1" if side < 4 else "P2",
                      [outer_pts[a], outer_pts[b], inner_pts[b], inner_pts[a]])
    w.rect("M6", path, owner, "P2", cx - width / 2, cy - outer, cx + width / 2, cy)
    w.via_array("V6", path, owner, "P2", cx - width / 2 + 0.3, cy - outer + 0.3, int(width / 0.8), 4, 0.36, 0.8)


def build(target_shapes, seed, top="STRESS"):
    rng = random.Random(seed)
    w = Writer()
    instances = []
    pins = []
    connections = []
    shapes_per_tile = 2050.0
    tiles = max(1, int(round(target_shapes / shapes_per_tile)))
    columns = int(math.ceil(math.sqrt(tiles)))
    rows = int(math.ceil(tiles / float(columns)))
    inductor_every = 8
    for tile in range(tiles):
        tx = (tile % columns) * TILE
        ty = (tile // columns) * TILE
        tile_name = "T%03d_%03d" % (tile % columns, tile // columns)
        tile_path = "%s/%s" % (top, tile_name)
        instances.append({"hierPath": tile_path, "name": tile_name, "parentPath": top,
                          "master": {"library": LIBRARY, "cell": "STRESS_TILE", "view": "layout"},
                          "bbox": {"min": [tx, ty], "max": [tx + TILE - 4, ty + TILE - 4]}})
        devices = [
            ("MN0", "FINGER_ARRAY", tx + 2, ty + 2, tx + 30, ty + 14),
            ("MN1", "FINGER_ARRAY", tx + 2, ty + 18, tx + 30, ty + 30),
            ("C0", "MOM_CAP", tx + 34, ty + 2, tx + 58, ty + 22),
            ("C1", "MOM_CAP", tx + 34, ty + 26, tx + 58, ty + 46),
            ("GR", "GUARD_RING", tx + 1, ty + 1, tx + 31, ty + 31),
        ]
        for name, master, x0, y0, x1, y1 in devices:
            instances.append({"hierPath": "%s/%s" % (tile_path, name), "name": name, "parentPath": tile_path,
                              "master": {"library": LIBRARY, "cell": master, "view": "layout"},
                              "bbox": {"min": [x0, y0], "max": [x1, y1]}})
        fingers = 14 + rng.randint(0, 4)
        mos_array(w, tx + 2.5, ty + 3.5, tile_path + "/MN0", "FINGER_ARRAY", fingers)
        mos_array(w, tx + 2.5, ty + 19.5, tile_path + "/MN1", "FINGER_ARRAY", fingers)
        mom_cap(w, tx + 34.5, ty + 2.5, tile_path + "/C0", "MOM_CAP", 48, 16.0)
        mom_cap(w, tx + 34.5, ty + 26.5, tile_path + "/C1", "MOM_CAP", 48, 16.0)
        guard_ring(w, tx + 1, ty + 1, 30.0, tile_path + "/GR", "GUARD_RING")
        # Tile-level routing: 45-degree paths and octagonal landing pads.
        for index in range(14):
            layer = ("M3", "M4", "M5")[index % 3]
            net = ("OUT", "IN", "BIAS", "TAIL")[index % 4]
            x0 = tx + 2 + index * 2.1
            y0 = ty + 32 + (index % 5) * 0.9
            pts = [(x0, y0), (x0 + 6, y0), (x0 + 12, y0 + 6), (x0 + 12, y0 + 14 + (index % 3))]
            w.path(layer, tile_path, "STRESS_TILE", net, pts, 0.4 + 0.1 * (index % 3))
        for index in range(6):
            cx = tx + 36 + index * 4.0
            w.polygon("M5" if index % 2 else "M6", tile_path, "STRESS_TILE", ("OUT", "IN")[index % 2],
                      octagon(cx, ty + 52, 1.6))
        # Tile supply straps: big via stacks owned by the top cell, so VSS/VDD are very large nets.
        for strap, net in enumerate(("VSS", "VDD")):
            x0 = tx + 2 + strap * 30
            for metal in ("M1", "M2", "M3", "M4", "M5", "M6"):
                w.rect(metal, top, top, net, x0, ty + 56, x0 + 26, ty + 59.6)
            for via in ("V1", "V2", "V3", "V4", "V5"):
                w.via_array(via, top, top, net, x0 + 0.3, ty + 56.3, 13, 3, 0.36, 2.0 if via in ("V4", "V5") else 1.0)
        if tile % inductor_every == 0:
            ind_path = "%s/L0" % tile_path
            instances.append({"hierPath": ind_path, "name": "L0", "parentPath": tile_path,
                              "master": {"library": LIBRARY, "cell": "SPIRAL_IND", "view": "layout"},
                              "bbox": {"min": [tx + 40, ty + 40], "max": [tx + 64, ty + 64]}})
            spiral_inductor(w, tx + 52, ty + 52, ind_path, "SPIRAL_IND", 3, 11.0, 2.0, 1.0)
            connections.append({"parentPath": tile_path, "parentNet": "OUT", "occurrencePath": ind_path,
                                "terminal": "P1", "childFormalNet": "P1"})
        for name, master in (("MN0", "FINGER_ARRAY"), ("MN1", "FINGER_ARRAY")):
            occurrence = "%s/%s" % (tile_path, name)
            for terminal, parent in (("D", "OUT"), ("G", "IN"), ("S", "TAIL"), ("B", "VSS")):
                connections.append({"parentPath": tile_path, "parentNet": parent, "occurrencePath": occurrence,
                                    "terminal": terminal, "childFormalNet": terminal})
            base_y = ty + (3.5 if name == "MN0" else 19.5)
            pins.append({"hierPath": occurrence, "terminal": "D", "name": "D", "net": "D", "layer": "M2",
                         "purpose": "pin", "direction": "inputOutput",
                         "worldBBox": {"min": [tx + 2.5, base_y + 6.6], "max": [tx + 3.5, base_y + 7.4]},
                         "points": rect_points(tx + 2.5, base_y + 6.6, tx + 3.5, base_y + 7.4)})
            pins.append({"hierPath": occurrence, "terminal": "S", "name": "S", "net": "S", "layer": "M2",
                         "purpose": "pin", "direction": "inputOutput",
                         "worldBBox": {"min": [tx + 2.5, base_y + 0.6], "max": [tx + 3.5, base_y + 1.4]},
                         "points": rect_points(tx + 2.5, base_y + 0.6, tx + 3.5, base_y + 1.4)})
        for name in ("C0", "C1"):
            occurrence = "%s/%s" % (tile_path, name)
            connections.append({"parentPath": tile_path, "parentNet": "OUT", "occurrencePath": occurrence,
                                "terminal": "PLUS", "childFormalNet": "PLUS"})
            connections.append({"parentPath": tile_path, "parentNet": "VSS", "occurrencePath": occurrence,
                                "terminal": "MINUS", "childFormalNet": "MINUS"})
        connections.append({"parentPath": tile_path, "parentNet": "VSS", "occurrencePath": tile_path + "/GR",
                            "terminal": "B", "childFormalNet": "B"})
        for terminal, parent in (("VSS", "VSS"), ("OUT", "OUTP" if tile % 2 == 0 else "OUTN")):
            connections.append({"parentPath": top, "parentNet": parent, "occurrencePath": tile_path,
                                "terminal": terminal, "childFormalNet": terminal})
        pins.append({"hierPath": tile_path, "terminal": "VSS", "name": "VSS", "net": "VSS", "layer": "M3",
                     "purpose": "pin", "direction": "inputOutput",
                     "worldBBox": {"min": [tx + 2, ty + 56], "max": [tx + 4, ty + 59.6]},
                     "points": rect_points(tx + 2, ty + 56, tx + 4, ty + 59.6)})
    for name, net in (("OUTP", "OUTP"), ("OUTN", "OUTN"), ("VSS", "VSS"), ("VDD", "VDD")):
        pins.append({"hierPath": top, "terminal": name, "name": name, "net": net, "layer": "M6",
                     "purpose": "pin", "direction": "inputOutput",
                     "worldBBox": {"min": [0, 56], "max": [4, 59.6]}, "points": rect_points(0, 56, 4, 59.6)})
    for index, pin in enumerate(pins):
        pin["id"] = index
    for index, connection in enumerate(connections):
        connection["id"] = index
    for index, instance in enumerate(instances):
        instance["id"] = index
    layers = []
    for index, (name, kind, z0, z1, color, ends) in enumerate(LAYERS):
        layer = {"name": name, "index": index, "kind": kind, "semantic": kind, "routing": True,
                 "defaultVisible": True, "thickness": r4(z1 - z0), "zBottomUm": z0, "zTopUm": z1,
                 "color": color, "shapeCount": w.layer_counts.get(name, 0)}
        if ends and ends[0]:
            layer["lowerLayer"] = ends[0]
        if ends and ends[1]:
            layer["upperLayer"] = ends[1]
        layers.append(layer)
    header = {
        "schemaVersion": 2, "library": LIBRARY, "cell": top, "view": "layout", "units": "um",
        "dbuPerMicron": 1000, "bbox": w.bbox,
        "technology": {"profileId": "synthetic-stress", "profile": "synthetic-stress"},
        "layers": layers, "instances": instances, "pins": pins, "connections": connections,
        "shapeCount": w.count, "instanceCount": len(instances), "pinCount": len(pins),
        "connectionCount": len(connections),
        "stressSource": {"generator": "make_stress_layout", "seed": seed, "tiles": tiles,
                         "grid": [columns, rows]},
    }
    return header, w


def write_layout(path, header, writer):
    head = json.dumps(header, separators=(",", ":"))
    opener = gzip.open if path.endswith(".gz") else open
    with opener(path, "wt") as handle:
        handle.write(head[:-1])
        handle.write(',"shapes":[')
        for index, shape in enumerate(writer.shapes):
            if index:
                handle.write(",")
            handle.write(shape)
        handle.write("]}")


def merge_manifest(manifest_path, header, output_path):
    data_root = os.path.dirname(os.path.abspath(manifest_path))
    relative = os.path.relpath(os.path.abspath(output_path), data_root).replace(os.sep, "/")
    if relative.startswith(".."):
        raise SystemExit("--output must be inside the manifest directory")
    manifest = {"schemaVersion": 2, "cells": []}
    if os.path.exists(manifest_path):
        with open(manifest_path) as handle:
            manifest = json.load(handle)
    entry = {key: header[key] for key in ("library", "cell", "view", "shapeCount", "instanceCount",
                                          "pinCount", "connectionCount", "bbox", "technology")}
    entry["path"] = "data/" + relative
    entry["layerCount"] = len(header["layers"])
    identity = (entry["library"], entry["cell"], entry["view"])
    cells = [cell for cell in manifest.get("cells", [])
             if (cell.get("library"), cell.get("cell"), cell.get("view")) != identity]
    cells.append(entry)
    manifest["schemaVersion"] = 2
    manifest["cells"] = sorted(cells, key=lambda cell: (cell.get("library"), cell.get("cell")))
    with open(manifest_path, "w") as handle:
        json.dump(manifest, handle, indent=1)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--shapes", type=int, default=120000, help="approximate number of shapes")
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--cell", default="", help="top cell name (default STRESS_<n>K)")
    parser.add_argument("--output", required=True, help="output .json or .json.gz")
    parser.add_argument("--manifest", default="", help="viewer manifest.json to create or update")
    args = parser.parse_args()
    cell = args.cell or "STRESS_%dK" % int(round(args.shapes / 1000.0))
    header, writer = build(args.shapes, args.seed, cell)
    write_layout(args.output, header, writer)
    if args.manifest:
        merge_manifest(args.manifest, header, args.output)
    polygons = sum(1 for s in writer.shapes if '"type":"polygon"' in s or '"type":"path"' in s)
    print(json.dumps({"output": os.path.abspath(args.output), "cell": cell, "shapes": writer.count,
                      "nonRectShapes": polygons, "instances": len(header["instances"]),
                      "pins": len(header["pins"]), "connections": len(header["connections"]),
                      "layers": writer.layer_counts}, sort_keys=True))


if __name__ == "__main__":
    main()
