#!/usr/bin/env python3
"""Puts a layout together from its master cells (OA dump v5), Python 3.6.

Every master is described once, in its own coordinates (integers in database units), with the
instances and vias placed in it. expand() writes out the occurrences in the order of a depth-first
walk: shapes, via shapes and pins of a cell, then its instances. plan_limits() counts beforehand what
a depth or size limit would leave out, so a limit cuts whole levels and can be reported, or raised.
"""
from __future__ import print_function

import json

MAX_LEVELS = 64
MAX_VIA_LEVELS = 16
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
    """One master cell: shapes and pins are (template dict, box or None, [(x, y), ...])."""

    __slots__ = ("library", "cell", "view", "shapes", "vias", "pins", "instances")

    def __init__(self, library, cell, view):
        self.library, self.cell, self.view = library, cell, view
        self.shapes = []
        self.vias = []        # (master id, x, y, matrix, net)
        self.pins = []
        self.instances = []   # dicts: name, master, library, cell, view, x, y, matrix, scale, box, terms


class Hierarchy(object):
    def __init__(self, dbu):
        self.dbu = float(dbu)
        self.masters = {}
        self._drawn = {}
        self._via_counts = {}

    # ---- counting ------------------------------------------------------------------------------
    def _master(self, number):
        try:
            return self.masters[number]
        except KeyError:
            raise RuntimeError("Master %s is used but not described; the export is incomplete" % number)

    def _via_shapes(self, number, level=0):
        if level > MAX_VIA_LEVELS:
            raise RuntimeError("Native via master hierarchy exceeds %d levels" % MAX_VIA_LEVELS)
        count = self._via_counts.get(number)
        if count is None:
            master = self._master(number)
            count = (len(master.shapes) + sum(self._via_shapes(via[0], level + 1) for via in master.vias)
                     + sum(self._via_shapes(item["master"], level + 1) for item in master.instances if item["master"]))
            self._via_counts[number] = count
        return count

    def count_levels(self, top=1):
        """[{shapes, instances, pins, connections, cells}] per hierarchy level; level 0 is the top cell."""
        own = {}
        levels = []
        used = {top: 1}
        while used:
            if len(levels) > MAX_LEVELS:
                break
            totals = dict.fromkeys(COUNTED + ("cells",), 0)
            below = {}
            for number, times in used.items():
                master = self.masters.get(number)
                if master is None:
                    continue
                if number not in own:
                    own[number] = {
                        "shapes": len(master.shapes) + sum(self._via_shapes(via[0]) for via in master.vias),
                        "instances": len(master.instances), "pins": len(master.pins),
                        "connections": sum(len(item["terms"]) for item in master.instances), "cells": 1,
                    }
                for key, value in own[number].items():
                    totals[key] += times * value
                for item in master.instances:
                    if item["master"]:
                        below[item["master"]] = below.get(item["master"], 0) + times
            levels.append(totals)
            used = below
        return levels

    # ---- writing out -----------------------------------------------------------------------------
    def _cell_shapes(self, number, matrix, scale, net="", owner=None, level=0):
        """Shapes of one master in one orientation: [(template, box, points)] around its origin."""
        key = (number, matrix, scale, net, owner)
        drawn = self._drawn.get(key)
        if drawn is not None:
            return drawn
        if level > MAX_VIA_LEVELS:
            raise RuntimeError("Native via master hierarchy exceeds %d levels" % MAX_VIA_LEVELS)
        master = self._master(number)
        inside_via = owner is not None
        owner = owner if inside_via else master.cell
        drawn = []
        for template, box, points in master.shapes:
            template = dict(template, ownerCell=owner)
            if net:
                template["net"] = net
            if scale != 1:
                for field in ("width", "sourceWidth", "beginExt", "endExt"):
                    if template.get(field):
                        template[field] = template[field] * scale
            drawn.append((template, place_box(matrix, scale, box) if box else None,
                          [apply(matrix, scale, x, y) for x, y in points]))
        placed = [(via[0], via[1], via[2], via[3], 1, net or via[4]) for via in master.vias]
        if inside_via:
            instances = [(item["master"], item["x"], item["y"], item["matrix"], item["scale"], net)
                         for item in master.instances if item["master"]]
            placed = instances + placed
        for child, x, y, child_matrix, child_scale, child_net in placed:
            dx, dy = apply(matrix, scale, x, y)
            for template, box, points in self._cell_shapes(child, compose(matrix, child_matrix), scale * child_scale,
                                                           child_net, owner, level + 1):
                drawn.append((template, (box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy) if box else None,
                              [(px + dx, py + dy) for px, py in points]))
        self._drawn[key] = drawn
        return drawn

    def expand(self, max_depth, limits=None, top=1):
        """dict of shapes (PlacedShapes), instances, pins, connections (layout JSON records) and `reached`."""
        limits = limits or {}
        dbu = self.dbu
        shapes = PlacedShapes(dbu)
        result = {"shapes": shapes, "instances": [], "pins": [], "connections": [], "reached": 0, "full": False}
        instances, pins, connections = (result[key] for key in COUNTED[1:])
        maximum = dict((key, limits.get(key) or float("inf")) for key in COUNTED)

        def full(records, key):
            if len(records) < maximum[key]:
                return False
            result["full"] = True
            return True

        def walk(number, matrix, scale, ox, oy, depth, path):
            master = self._master(number)
            result["reached"] = max(result["reached"], depth)
            drawn = self._cell_shapes(number, matrix, scale)
            room = maximum["shapes"] - len(shapes)
            if len(drawn) > room:
                result["full"] = True
                drawn = drawn[:int(room)]
            if drawn:
                shapes.place(drawn, path, ox, oy)
            if result["full"]:
                return
            for template, box, points in master.pins:
                if full(pins, "pins"):
                    return
                points = [apply(matrix, scale, x, y) for x, y in points]
                pin = dict(template, id=len(pins), ownerCell=master.cell, hierPath=path,
                           points=[[(x + ox) / dbu, (y + oy) / dbu] for x, y in points], worldBBox=None)
                if box:
                    box = place_box(matrix, scale, box)
                    pin["worldBBox"] = {"min": [(box[0] + ox) / dbu, (box[1] + oy) / dbu],
                                        "max": [(box[2] + ox) / dbu, (box[3] + oy) / dbu]}
                pins.append(pin)
            for item in master.instances:
                if full(instances, "instances"):
                    return
                box = place_box(matrix, scale, item["box"]) if item["box"] else None
                child = "%s/%s" % (path, item["name"])
                instances.append({
                    "id": len(instances), "hierPath": child, "parentPath": path, "name": item["name"],
                    "master": {"library": item["library"], "cell": item["cell"], "view": item["view"]},
                    "bbox": {"min": [(box[0] + ox) / dbu, (box[1] + oy) / dbu],
                             "max": [(box[2] + ox) / dbu, (box[3] + oy) / dbu]} if box else None,
                })
                for parent_net, child_net, terminal in item["terms"]:
                    if full(connections, "connections"):
                        return
                    connections.append({"id": len(connections), "occurrencePath": child, "parentPath": path,
                                        "parentNet": parent_net, "childFormalNet": child_net, "terminal": terminal})
                if item["master"] and depth < max_depth:
                    dx, dy = apply(matrix, scale, item["x"], item["y"])
                    walk(item["master"], compose(matrix, item["matrix"]), scale * item["scale"],
                         ox + dx, oy + dy, depth + 1, child)

        walk(top, ORIENTATIONS["R0"], 1, 0, 0, 0, self._master(top).cell)
        return result


class _Numbers(dict):
    """Text of a coordinate given in database units; layouts repeat them a lot."""

    def __init__(self, dbu):
        dict.__init__(self)
        self.dbu = dbu

    def __missing__(self, value):
        text = self[value] = repr(value / self.dbu)
        return text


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


class PlacedShapes(object):
    """The same, as lists of drawn shapes that are placed many times: what holds for a drawing is worked
    out once, and only coordinates, path and number are filled in per shape. Same results as FlatShapes."""

    def __init__(self, dbu):
        self.dbu = dbu
        self.placed = []     # (drawing, path, x, y, number of its first shape)
        self.drawings = {}   # id(drawing) -> its state
        self.total = 0
        self.kept = 0
        self.forms = {}
        self.terminals = {}  # path -> {(layer, points)}

    def __len__(self):
        return self.kept

    def place(self, drawing, path, x, y):
        self.placed.append((drawing, path, x, y, self.total))
        state = self.drawings.get(id(drawing))
        if state is None:
            state = self.drawings[id(drawing)] = {"times": 0, "drawing": drawing, "shapes": drawing}
        state["times"] += 1
        self.total += len(drawing)
        self.kept += len(drawing)

    def purposes(self):
        counts = {}
        for state in self.drawings.values():
            for template, _, _ in state["drawing"]:
                key = (template["layer"], template["purpose"])
                counts[key] = counts.get(key, 0) + state["times"]
        return counts

    def assign(self, role_of):
        roles = {}
        self.kept = 0
        for state in self.drawings.values():
            shapes = []
            for offset, (template, box, points) in enumerate(state["drawing"]):
                key = (template["layer"], template["purpose"], template["type"])
                if key not in roles:
                    roles[key] = role_of(*key)
                if roles[key] is None:
                    continue
                template.update(roles[key])
                values = [box[2], box[3], box[0], box[1]]
                for point in points:
                    values.extend(point)
                shapes.append((offset, template, box, points, values))
            state["shapes"] = shapes
            self.kept += len(shapes) * state["times"]

    def mark(self, geometry):
        for path, layer, points in geometry:
            self.terminals.setdefault(path, set()).add((layer, points))

    def summary(self):
        layers, owners, paths = {}, set(), set()
        depth = 0
        for state in self.drawings.values():
            boxes = []
            for _, template, box, _, _ in state["shapes"]:
                layers[template["layer"]] = layers.get(template["layer"], 0) + state["times"]
                owners.add(template["ownerCell"])
                boxes.append(box)
            state["box"] = (min(box[0] for box in boxes), min(box[1] for box in boxes),
                            max(box[2] for box in boxes), max(box[3] for box in boxes)) if boxes else None
        total = [float("inf"), float("inf"), float("-inf"), float("-inf")]
        for drawing, path, x, y, _ in self.placed:
            box = self.drawings[id(drawing)]["box"]
            if box is None:
                continue
            paths.add(path)
            depth = max(depth, _depth(path))
            total = [min(total[0], box[0] + x), min(total[1], box[1] + y), max(total[2], box[2] + x), max(total[3], box[3] + y)]
        return {"paths": paths, "layers": layers, "owners": owners, "depth": depth,
                "box": [value / self.dbu for value in total] if paths else None}

    def count(self, test):
        return sum(state["times"] * sum(1 for item in state["shapes"] if test(item[1])) for state in self.drawings.values())

    def _form(self, template, corners):
        """The JSON text of a shape with %s for its coordinates, path and number (in the order of the keys)."""
        known = (corners, tuple(template.items()))
        if known in self.forms:
            return self.forms[known]
        marks = {"bbox": "\u0001b", "hierPath": "\u0001h", "id": "\u0001i", "points": "\u0001p"}
        text = json.dumps(dict(template, **marks), separators=(",", ":"), sort_keys=True, allow_nan=False).replace("%", "%%")
        for mark, form in (("b", '{"max":[%s,%s],"min":[%s,%s]}'), ("h", "%s"), ("i", "%d"),
                           ("p", "[" + ",".join(["[%s,%s]"] * corners) + "]")):
            text = text.replace('"\\u0001%s"' % mark, form)
        self.forms[known] = text
        return text

    def json_text(self):
        numbers = _Numbers(self.dbu)
        pieces = []
        for drawing, path, x, y, first in self.placed:
            state = self.drawings[id(drawing)]
            forms = state.get("forms")
            if forms is None:
                forms = state["forms"] = [(offset, self._form(template, len(points)), values)
                                          for offset, template, _, points, values in state["shapes"]]
            if not forms:
                continue
            path_text = json.dumps(path)
            terminals = self.terminals.get(path)
            if terminals:
                forms = self._forms_with_terminals(state, terminals, x, y)
            for offset, form, values in forms:
                fields = [numbers[value + (y if index & 1 else x)] for index, value in enumerate(values)]
                fields[4:4] = (path_text, first + offset)
                pieces.append(form % tuple(fields))
        return "[" + ",".join(pieces) + "]"

    def _forms_with_terminals(self, state, terminals, x, y):
        dbu = self.dbu
        layers = set(layer for layer, _ in terminals)
        forms = []
        for known, (offset, template, _, points, values) in zip(state["forms"], state["shapes"]):
            if template["layer"] in layers and points and (
                    template["layer"], tuple(((px + x) / dbu, (py + y) / dbu) for px, py in points)) in terminals:
                known = (offset, self._form(dict(template, traceRole="terminal"), len(points)), values)
            forms.append(known)
        return forms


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
