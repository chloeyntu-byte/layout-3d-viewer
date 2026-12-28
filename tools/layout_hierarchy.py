#!/usr/bin/env python3
"""Pieces of a layout hierarchy (Python 3.6): orientations, master cells, the flat shapes of older dumps, and
which levels a depth or size limit leaves out. layout_assembly.py puts masters together.
"""
from __future__ import print_function

import json

COUNTED = ("shapes", "instances", "pins", "connections")

# Orientation as (a, b, c, d): x' = a*x + b*y, y' = c*x + d*y.
ORIENTATIONS = {
    "R0": (1, 0, 0, 1), "R90": (0, -1, 1, 0), "R180": (-1, 0, 0, -1), "R270": (0, 1, -1, 0),
    "MX": (1, 0, 0, -1), "MY": (-1, 0, 0, 1), "MXR90": (0, 1, 1, 0), "MYR90": (0, -1, -1, 0),
}


def orientation(name):
    try:
        return ORIENTATIONS[name]
    except KeyError:
        raise RuntimeError("Unknown instance orientation %r" % name)


def compose(outer, inner):
    """The orientation that applies `inner` first."""
    a, b, c, d = outer
    e, f, g, h = inner
    return (a * e + b * g, a * f + b * h, c * e + d * g, c * f + d * h)


def apply(matrix, scale, x, y):
    a, b, c, d = matrix
    if scale == 1:
        return a * x + b * y, c * x + d * y
    return int(round((a * x + b * y) * scale)), int(round((c * x + d * y) * scale))


def place_box(matrix, scale, box):
    x1, y1 = apply(matrix, scale, box[0], box[1])
    x2, y2 = apply(matrix, scale, box[2], box[3])
    return min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)


class Master(object):
    """One master cell as a dump describes it, in its own coordinates: shapes and pins are
    (template dict, box or None, [(x, y), ...]). Never changed after it was put into a design."""

    __slots__ = ("library", "cell", "view", "shapes", "vias", "pins", "instances", "key", "kind", "box", "path", "known",
                 "lines", "digest", "stamp")

    def __init__(self, library, cell, view):
        self.library, self.cell, self.view = library, cell, view
        self.shapes = []
        self.vias = []        # (master, x, y, matrix, net)
        self.pins = []
        self.instances = []   # dicts: name, master, library, cell, view, x, y, matrix, scale, box, terms
        self.key = self.box = self.lines = self.digest = self.stamp = None
        self.kind, self.path, self.known = "cell", "", False

    def children(self):
        """The masters used in it, in the order of their use."""
        return [via[0] for via in self.vias] + [item["master"] for item in self.instances if item["master"]]


def _depth(path):
    return path.count("/")


class FlatShapes(object):
    """The shapes of a layout as records of the layout JSON, one by one (dumps v2 to v4)."""

    def __init__(self, records):
        self.records = records

    def __len__(self):
        return len(self.records)

    def purposes(self):
        """{(layer, purpose): number of shapes} as drawn."""
        counts = {}
        for shape in self.records:
            key = (shape["layer"], shape["purpose"])
            counts[key] = counts.get(key, 0) + 1
        return counts

    def assign(self, role_of):
        """role_of(layer, purpose, type) -> fields every such shape gets, or None: not part of the picture."""
        roles = {}
        kept = []
        for shape in self.records:
            key = (shape["layer"], shape["purpose"], shape["type"])
            if key not in roles:
                roles[key] = role_of(*key)
            if roles[key] is not None:
                shape.update(roles[key])
                kept.append(shape)
        self.records = kept

    def mark(self, geometry):
        """traceRole "terminal" for shapes that are exactly a pin figure: {(path, layer, points)}."""
        scopes = set(key[:2] for key in geometry)
        for shape in self.records:
            if (shape["hierPath"], shape["layer"]) in scopes and shape["points"] and (
                    shape["hierPath"], shape["layer"], tuple(tuple(point) for point in shape["points"])) in geometry:
                shape["traceRole"] = "terminal"

    def summary(self):
        """{paths, layers: {name: number}, owners, depth, box: [x1, y1, x2, y2] or None}."""
        boxes = [shape["bbox"] for shape in self.records]
        layers = {}
        for shape in self.records:
            layers[shape["layer"]] = layers.get(shape["layer"], 0) + 1
        return {
            "paths": set(shape["hierPath"] for shape in self.records), "layers": layers,
            "owners": set(shape["ownerCell"] for shape in self.records),
            "depth": max([_depth(shape["hierPath"]) for shape in self.records] or [0]),
            "box": [min(box["min"][0] for box in boxes), min(box["min"][1] for box in boxes),
                    max(box["max"][0] for box in boxes), max(box["max"][1] for box in boxes)] if boxes else None,
        }

    def count(self, test):
        """Number of shapes whose fields pass test(fields); it may look at layer and role fields only."""
        return sum(1 for shape in self.records if test(shape))

    def json_text(self):
        return json.dumps(self.records, separators=(",", ":"), sort_keys=True, allow_nan=False)


def plan_limits(levels, max_depth, limits, raised=None):
    """What to write out of a counted hierarchy.

    limits: {shapes, instances, pins, connections}; raised: the same keys (and `depth`) with the
    maximum a limit may be raised to when the layout needs it; a key that is missing stays as it is.
    Returns {depth, limits, changes: {name: [from, to]}, omitted: None or {fromLevel, toLevel, shapes,
    instances, reason: 'depth' | 'shapes' | ...}}. A size limit leaves out whole levels, the deepest
    ones; only a top level that is too large by itself is cut in the middle.
    """
    raised = raised or {}
    deepest = len(levels) - 1
    limits = dict(limits)
    changes = {}
    depth = max_depth
    if deepest > depth and raised.get("depth", 0) > depth:
        depth = min(deepest, raised["depth"])
    totals = [dict((key, sum(level[key] for level in levels[:count + 1])) for key in COUNTED)
              for count in range(deepest + 1)]
    fits = lambda total, bounds: all(total[key] <= bounds[key] for key in COUNTED)
    bounds = dict((key, max(limits[key], raised.get(key, 0))) for key in COUNTED)
    chosen = min(depth, deepest)
    reason = "depth" if deepest > chosen else ""
    while chosen > 0 and not fits(totals[chosen], bounds):
        reason = next(key for key in COUNTED if totals[chosen][key] > bounds[key])
        chosen -= 1
    if not fits(totals[chosen], bounds):
        reason = next(key for key in COUNTED if totals[chosen][key] > bounds[key])
    if chosen > max_depth:
        changes["depth"] = [max_depth, chosen]
    for key in COUNTED:
        if totals[chosen][key] > limits[key] and raised.get(key, 0) > limits[key]:
            changes[key] = [limits[key], min(raised[key], totals[chosen][key])]
            limits[key] = changes[key][1]
    omitted = None
    if chosen < deepest or not fits(totals[chosen], limits):
        cut = dict((key, max(0, totals[chosen][key] - limits[key])) for key in ("shapes", "instances"))
        omitted = {
            "reason": reason, "fromLevel": chosen + 1 if chosen < deepest else chosen, "toLevel": deepest,
            "shapes": totals[deepest]["shapes"] - totals[chosen]["shapes"] + cut["shapes"],
            "instances": totals[deepest]["instances"] - totals[chosen]["instances"] + cut["instances"],
        }
    return {"depth": max(chosen, max_depth) if chosen == deepest else chosen, "limits": limits, "changes": changes,
            "omitted": omitted}
