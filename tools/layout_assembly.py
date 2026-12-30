#!/usr/bin/env python3
"""Puts a layout together from its masters, and again after an edit without doing the rest twice (Python 3.6).

    Design    the masters of an OA dump v5, by key; later dumps replace single cells
    Assembly  one top cell of a design as JSON text, in pieces that are kept as long as nothing in them changes

Three levels of reuse, each only as good as the identity of the objects below it:
    subtree   the occurrences under a master in one orientation; made again when a master in it is another
    piece     the text of one occurrence (its shapes, its instance record); found by hierarchy path
    block     some neighbouring pieces and their deflated bytes; the gzip file is joined from them
So nothing here compares geometry to find out what is old, and `Assembly.delta` can name the added and
removed shapes of an edit from the pieces that are not the same.
"""
from __future__ import print_function

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import struct
import time
import zlib

from json_files import worker_count
from layout_hierarchy import COUNTED, ORIENTATIONS, apply, compose, place_box
from trace_rules import KNOWN_DEVICE_KINDS

MAX_VIA_LEVELS = 16
MAX_LEVELS = 64
STREAMS = ("shapes", "instances", "deviceScopes")


def text_of(value):
    return json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False)


# ---- the design ------------------------------------------------------------------------------------------
class Design(object):
    """Masters of one or more dumps. Keys: "library/cell/view" for cells, a digest for parameterized variants
    and via masters, so that the same variant is the same object after another dump."""

    def __init__(self):
        self.masters = {}      # key -> Master
        self.sources = {}      # (library, cell, view) -> SOURCE record
        self.dbu = 1000.0
        self.technology_library = ""
        self.technology_layers = []
        self.via_definitions = []
        self.truncated = False

    def merge(self, dump):
        """Takes over a read dump (convert_layout_tsv.read_dump); returns the keys of cells that are new or different."""
        keys = {}

        def key_of(number, chain=()):
            if number in keys or not number:
                return keys.get(number)
            if number in chain:
                raise RuntimeError("Master %s contains itself" % number)
            item = dump["masters"].get(number)
            if item is None:
                raise RuntimeError("Master %s is used but not described; the export is incomplete" % number)
            if item.known:
                if item.key not in self.masters:
                    raise RuntimeError("Cell %s is not described by this or an earlier dump" % item.key)
                keys[number] = item.key
                return item.key
            below = [key_of(child, chain + (number,)) or "" for child in item.children() if child != number]
            item.digest = hashlib.sha1("\n".join(item.lines + below).encode("utf-8")).hexdigest()
            keys[number] = item.key if item.kind == "cell" else "%s#%s" % (item.kind, item.digest)
            return keys[number]

        for number in sorted(dump["masters"]):
            key_of(number)
        changed = set()
        for number, item in sorted(dump["masters"].items()):
            if item.known:
                continue
            key = keys[number]
            old = self.masters.get(key)
            if old is not None and old.digest == item.digest:
                old.stamp, old.path = item.stamp, item.path
                continue
            item.key = key
            item.vias = [(keys[via[0]],) + via[1:] for via in item.vias]
            for placed in item.instances:
                placed["master"] = keys[placed["master"]] if placed["master"] else None
            item.lines = None
            self.masters[key] = item
            if item.kind == "cell":
                changed.add(key)
        for source in dump["sources"]:
            self.sources[(source["library"], source["cell"], source["view"])] = source
        self.dbu = float(dump["dbu"])
        self.technology_library = dump["technology_library"] or self.technology_library
        for name, field in (("technology_layers", None), ("via_definitions", None)):
            known = getattr(self, name)
            setattr(self, name, known + [item for item in dump[name] if item not in known])
        self.truncated = self.truncated or dump["truncated"]
        return changed

    def reachable(self, tops):
        seen, waiting = set(), [key for key in tops if key in self.masters]
        while waiting:
            key = waiting.pop()
            if key not in seen:
                seen.add(key)
                waiting.extend(child for child in self.masters[key].children() if child in self.masters)
        return seen

    def prune(self, tops):
        used = self.reachable(tops)
        for key in list(self.masters):
            if key not in used:
                del self.masters[key]

    def master(self, key):
        try:
            return self.masters[key]
        except KeyError:
            raise RuntimeError("Master %s is used but not described; the export is incomplete" % key)

    def instance_box(self, parent, item):
        """Box of an instance in its parent. A cell may have been edited since the parent was written, so its own
        box counts; inside variants the written box does (some hold boxes of their own)."""
        child = self.masters.get(item["master"]) if parent.kind == "cell" else None
        if child is None or child.kind != "cell" or child.box is None:
            return item["box"]
        box = place_box(item["matrix"], item["scale"], child.box)
        return box[0] + item["x"], box[1] + item["y"], box[2] + item["x"], box[3] + item["y"]

    # ---- counting ----
    def _via_shapes(self, key, counts, level=0):
        if level > MAX_VIA_LEVELS:
            raise RuntimeError("Native via master hierarchy exceeds %d levels" % MAX_VIA_LEVELS)
        if key not in counts:
            master = self.master(key)
            counts[key] = (len(master.shapes) + sum(self._via_shapes(via[0], counts, level + 1) for via in master.vias)
                           + sum(self._via_shapes(item["master"], counts, level + 1) for item in master.instances if item["master"]))
        return counts[key]

    def count_levels(self, top):
        """[{shapes, instances, pins, connections}] per hierarchy level; level 0 is the top cell."""
        own, via_counts, levels, used = {}, {}, [], {top: 1}
        while used and len(levels) <= MAX_LEVELS:
            totals, below = dict.fromkeys(COUNTED, 0), {}
            for key, times in used.items():
                master = self.masters.get(key)
                if master is None:
                    continue
                if key not in own:
                    own[key] = {
                        "shapes": len(master.shapes) + sum(self._via_shapes(via[0], via_counts) for via in master.vias),
                        "instances": len(master.instances), "pins": len(master.pins),
                        "connections": sum(len(item["terms"]) for item in master.instances)}
                for name, value in own[key].items():
                    totals[name] += times * value
                for item in master.instances:
                    if item["master"]:
                        below[item["master"]] = below.get(item["master"], 0) + times
            levels.append(totals)
            used = below
        return levels


# ---- the pieces ------------------------------------------------------------------------------------------
class _Numbers(dict):
    """Text of a coordinate given in database units; layouts repeat them a lot."""

    def __init__(self, dbu):
        dict.__init__(self)
        self.dbu = dbu

    def __missing__(self, value):
        text = self[value] = repr(value / self.dbu)
        return text


class Drawing(object):
    """The shapes a master draws itself (with those of its vias) in one orientation, around its origin."""

    __slots__ = ("items", "forms", "purposes", "layers", "routing", "box", "pins", "owner")


class Placed(object):
    """An instance as its parent, in one orientation, holds it: everything but the parent's place and path.
    `box` is in the parent's own coordinates, `turned` with the parent's orientation."""

    __slots__ = ("item", "box", "turned")


class Piece(object):
    """One occurrence: the text it adds to the shapes, instances and device scopes."""

    __slots__ = ("path", "drawing", "x", "y", "placed", "px", "py", "count", "shapes", "instances", "deviceScopes", "cut", "connector")


class Subtree(object):
    __slots__ = ("master", "children", "boxes", "rows")


FORMS = {}


def _form(template, corners):
    """The JSON text of a shape with %s for its coordinates and path, in the order of the keys."""
    known = (corners, tuple(template.items()))
    text = FORMS.get(known)
    if text is None:
        marks = {"bbox": "\u0001b", "hierPath": "\u0001h", "points": "\u0001p"}
        text = text_of(dict(template, **marks)).replace("%", "%%")
        for mark, form in (("b", '{"max":[%s,%s],"min":[%s,%s]}'), ("h", "%s"), ("p", "[" + ",".join(["[%s,%s]"] * corners) + "]")):
            text = text.replace('"\\u0001%s"' % mark, form)
        if len(FORMS) > 200000:
            FORMS.clear()
        FORMS[known] = text
    return text


class Assembly(object):
    def __init__(self, design, top):
        self.design = design
        self.top = top
        self.style = None        # what `roles` said last time; another answer makes all texts new
        self.pieces = []         # in the order of a depth-first walk: the order of the file
        self.delta = None
        self._reset()

    def _reset(self):
        self._drawings, self._subtrees, self._placed, self._by_path = {}, {}, {}, {}
        self._counted = None
        self._blocks = dict((stream, {}) for stream in STREAMS)
        self._numbers = _Numbers(self.design.dbu)

    # ---- structure ----
    def _drawn(self, key, matrix, scale, net="", owner=None, level=0):
        """[(template, box, points)] of a master and the vias in it; `owner` is set inside a via."""
        if level > MAX_VIA_LEVELS:
            raise RuntimeError("Native via master hierarchy exceeds %d levels" % MAX_VIA_LEVELS)
        master = self.design.master(key)
        inside = owner is not None
        owner = owner if inside else master.cell
        found = self._drawings.get((key, matrix, scale, net, owner, inside))
        if found is not None and found[0] is master:
            return found[1]
        drawn = []
        for template, box, points in master.shapes:
            template = dict(template, ownerCell=owner)
            if net:
                template["net"] = net
            if scale != 1:
                for field in ("width", "sourceWidth", "beginExt", "endExt"):
                    if template.get(field):
                        template[field] = template[field] * scale
            drawn.append((template, place_box(matrix, scale, box), [apply(matrix, scale, x, y) for x, y in points]))
        placed = [(via[0], via[1], via[2], via[3], 1, net or via[4]) for via in master.vias]
        if inside:
            placed = [(item["master"], item["x"], item["y"], item["matrix"], item["scale"], net)
                      for item in master.instances if item["master"]] + placed
        for child, x, y, child_matrix, child_scale, child_net in placed:
            dx, dy = apply(matrix, scale, x, y)
            for template, box, points in self._drawn(child, compose(matrix, child_matrix), scale * child_scale, child_net, owner, level + 1):
                drawn.append((template, (box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy), [(px + dx, py + dy) for px, py in points]))
        self._drawings[(key, matrix, scale, net, owner, inside)] = (master, drawn)
        return drawn

    def _drawing(self, key, matrix, scale):
        """The Drawing of a cell; the same object as long as the cell is."""
        master = self.design.master(key)
        found = self._drawings.get((key, matrix, scale))
        if found is not None and found[0] is master:
            return found[1]
        drawing = Drawing()
        drawing.items = self._drawn(key, matrix, scale)
        drawing.owner = master.cell
        drawing.forms = None
        drawing.purposes = {}
        for template, _, _ in drawing.items:
            name = (template["layer"], template["purpose"])
            drawing.purposes[name] = drawing.purposes.get(name, 0) + 1
        drawing.pins = [(template, place_box(matrix, scale, box) if box else None, [apply(matrix, scale, x, y) for x, y in points])
                        for template, box, points in master.pins]
        self._drawings[(key, matrix, scale)] = (master, drawing)
        return drawing

    def _subtree(self, key, matrix, scale, levels, fresh):
        """Rows (path below, x, y, drawing, placed instance, x and y of its parent) under a master, itself first."""
        name = (key, matrix, scale, levels)
        if name in fresh:
            return fresh[name]
        master = self.design.master(key)
        children = [self._subtree(item["master"], compose(matrix, item["matrix"]), scale * item["scale"], levels - 1, fresh)
                    if item["master"] and levels > 0 else None for item in master.instances]
        boxes = [self.design.instance_box(master, item) for item in master.instances]
        old = self._subtrees.get(name)
        if old is not None and old.master is master and old.boxes == boxes and len(old.children) == len(children) and all(
                a is b for a, b in zip(old.children, children)):
            fresh[name] = old
            return old
        tree = Subtree()
        tree.master, tree.children, tree.boxes = master, children, boxes
        tree.rows = rows = [("", 0, 0, self._drawing(key, matrix, scale), None, 0, 0)]
        for number, item in enumerate(master.instances):
            placed_key = (key, item["name"], matrix, scale)
            placed = self._placed.get(placed_key)
            if placed is None or placed.item != item or placed.box != boxes[number]:
                placed = Placed()
                placed.item, placed.box = item, boxes[number]
                placed.turned = place_box(matrix, scale, boxes[number]) if boxes[number] else None
                self._placed[placed_key] = placed
            path = "/" + item["name"]
            if children[number] is None:
                rows.append((path, 0, 0, None, placed, 0, 0))
                continue
            dx, dy = apply(matrix, scale, item["x"], item["y"])
            below = children[number].rows
            rows.append((path, dx, dy, below[0][3], placed, 0, 0))
            rows.extend([(path + row[0], row[1] + dx, row[2] + dy, row[3], row[4], row[5] + dx, row[6] + dy) for row in below[1:]])
        fresh[name] = tree
        return tree

    def place(self, levels, limits=None):
        """Works out which occurrences there are, `levels` below the top cell. Texts are made by render()."""
        fresh = {}
        height = {}

        def height_of(key):
            if key not in height:
                height[key] = 0
                height[key] = max([1 + height_of(item["master"]) for item in self.design.master(key).instances if item["master"]] or [0])
            return height[key]

        tree = self._subtree(self.top, ORIENTATIONS["R0"], 1, min(levels, height_of(self.top)), fresh)
        self._subtrees = fresh
        self.rows = tree.rows
        if len(self._placed) > 1000 + 2 * len(self._used()):  # mostly instances of former versions
            used = set(id(placed) for placed in self._used())
            self._placed = dict((key, placed) for key, placed in self._placed.items() if id(placed) in used)
        self.full = False
        self.limits = limits or {}
        return self

    def _used(self):
        """The instances (`Placed`) that occur, each once."""
        return list(dict((id(row[4]), row[4]) for row in self.rows if row[4] is not None).values())

    # ---- what the converter asks before it decides about layers ----
    def _times(self):
        """[(Drawing, number of occurrences)] of the occurrences now in place."""
        if self._counted is not None and self._counted[0] is self.rows:
            return self._counted[1]
        times, known = {}, {}
        for row in self.rows:
            drawing = row[3]
            if drawing is not None:
                name = id(drawing)
                times[name] = times.get(name, 0) + 1
                known[name] = drawing
        self._counted = (self.rows, [(known[name], count) for name, count in times.items()])
        return self._counted[1]

    def purposes(self):
        counts = {}
        for drawing, times in self._times():
            for name, count in drawing.purposes.items():
                counts[name] = counts.get(name, 0) + times * count
        return counts

    def pins(self, limit=None):
        """Pin records of the layout JSON."""
        dbu, top, found = self.design.dbu, self.design.master(self.top).cell, []
        for path, x, y, drawing, _, _, _ in self.rows:
            if drawing is None or not drawing.pins:
                continue
            for template, box, points in drawing.pins:
                if limit is not None and len(found) >= limit:
                    self.full = True
                    return found
                found.append(dict(
                    template, id=len(found), ownerCell=drawing.owner, hierPath=top + path,
                    points=[[(px + x) / dbu, (py + y) / dbu] for px, py in points],
                    worldBBox={"min": [(box[0] + x) / dbu, (box[1] + y) / dbu], "max": [(box[2] + x) / dbu, (box[3] + y) / dbu]} if box else None))
        return found

    def connections(self, limit=None):
        top, found = self.design.master(self.top).cell, []
        for path, _, _, _, placed, _, _ in self.rows:
            if placed is None or not placed.item["terms"]:
                continue
            for parent_net, child_net, terminal in placed.item["terms"]:
                if limit is not None and len(found) >= limit:
                    self.full = True
                    return found
                found.append({"id": len(found), "occurrencePath": top + path, "parentPath": (top + path).rsplit("/", 1)[0],
                              "parentNet": parent_net, "childFormalNet": child_net, "terminal": terminal})
        return found

    def used_sources(self):
        """SOURCE records of the cells that occur, sorted."""
        names = set()
        for key in self.design.reachable([self.top]):
            master = self.design.masters[key]
            if master.kind != "via":
                names.add((master.library, master.cell, master.view))
        return [self.design.sources[name] for name in sorted(names) if name in self.design.sources]

    # ---- texts ----
    def render(self, role_of, connector_of, style):
        """Makes the text of every occurrence that is new.

        role_of(layer, purpose, type) -> fields such a shape gets, or None: not part of the picture;
        connector_of(cell name) -> cut layer of a plain via or contact cell, or None; style: anything that is
        equal when both functions would answer as they did last time.
        """
        if style != self.style:
            for _, drawing in [value for name, value in self._drawings.items() if len(name) == 3]:
                drawing.forms = None
            self._by_path = {}
            self._blocks = dict((stream, {}) for stream in STREAMS)
            self.style = style
        before, known, by_path = self.pieces, self._by_path, {}
        top = self.design.master(self.top).cell
        room = self.limits.get("shapes", float("inf"))
        pieces, total = [], 0
        self.connectors, self.instance_count, self.filtered = {}, 0, 0
        instance_room = self.limits.get("instances", float("inf"))
        for path, x, y, drawing, placed, px, py in self.rows:
            piece = known.get(path)
            if piece is None or piece.drawing is not drawing or piece.placed is not placed or piece.x != x or piece.y != y \
                    or piece.px != px or piece.py != py:
                piece = self._piece(top, path, x, y, drawing, placed, px, py, role_of, connector_of)
            if total + piece.count > room:
                piece = self._cut(piece, int(room - total))
                self.full = True
            total += piece.count
            if placed is not None:
                if piece.connector is True:
                    self.filtered += 1
                elif not piece.instances:
                    pass
                elif self.instance_count >= instance_room:
                    self.full = True
                    piece = self._cut(piece, piece.count, instance=False)
                else:
                    self.instance_count += 1
                    if piece.connector:
                        self.connectors[piece.connector] = self.connectors.get(piece.connector, 0) + 1
            by_path[path] = piece
            pieces.append(piece)
        self._by_path = by_path
        self.pieces = pieces
        self.shape_count = total
        self.before = before
        return self

    def _forms(self, drawing, role_of):
        roles, terminals = {}, set((template["layer"], tuple(points)) for template, _, points in drawing.pins if points)
        terminal_layers = set(layer for layer, _ in terminals)
        drawing.forms, drawing.layers, drawing.routing, boxes = [], {}, 0, []
        for template, box, points in drawing.items:
            layer = template["layer"]
            name = (layer, template["purpose"], template["type"])
            if name not in roles:
                roles[name] = role_of(*name)
            role = roles[name]
            if role is None:
                continue
            fields = dict(template, **role)
            # Only an exact exported dbPin figure is admitted at an opaque device boundary.
            # A shared net name or an overlapping bbox is insufficient evidence.
            if layer in terminal_layers and points and (layer, tuple(points)) in terminals:
                fields["traceRole"] = "terminal"
            values = [box[2], box[3], box[0], box[1]]
            for point in points:
                values.extend(point)
            drawing.forms.append((_form(fields, len(points)), values))
            drawing.layers[layer] = drawing.layers.get(layer, 0) + 1
            drawing.routing += role.get("routing") is True
            boxes.append(box)
        drawing.box = (min(box[0] for box in boxes), min(box[1] for box in boxes),
                       max(box[2] for box in boxes), max(box[3] for box in boxes)) if boxes else None

    def shape_texts(self, piece):
        """The shapes of one occurrence, each as JSON text."""
        numbers, path, x, y, found = self._numbers, json.dumps(piece.path), piece.x, piece.y, []
        for form, values in piece.drawing.forms[:piece.count] if piece.drawing is not None else ():
            fields = [numbers[value + (y if index & 1 else x)] for index, value in enumerate(values)]
            fields.insert(4, path)
            found.append(form % tuple(fields))
        return found

    def _piece(self, top, path, x, y, drawing, placed, px, py, role_of, connector_of):
        piece = Piece()
        piece.path, piece.drawing, piece.x, piece.y, piece.placed, piece.px, piece.py = top + path, drawing, x, y, placed, px, py
        piece.cut = zlib.crc32(path.encode("utf-8")) & 63 == 0
        piece.shapes = piece.instances = piece.deviceScopes = ""
        piece.connector = None
        piece.count = 0
        if drawing is not None:
            if drawing.forms is None:
                self._forms(drawing, role_of)
            piece.count = len(drawing.forms)
            if piece.count:
                piece.shapes = "," + ",".join(self.shape_texts(piece))
        library, cell, view = (self.design.master(self.top).library, top, self.design.master(self.top).view) if placed is None else (
            placed.item["library"], placed.item["cell"], placed.item["view"])
        master = {"library": library, "cell": cell, "view": view}
        source = self.design.sources.get((library, cell, view), {})
        kind = self.device_kind(source)
        if placed is not None:
            piece.connector = connector_of(cell)
            if piece.connector and piece.count:
                piece.connector = True  # its shapes stay, a record of its own says nothing more
            elif placed.box is not None:
                box, number = placed.turned, self._numbers
                piece.instances = ',{"bbox":{"max":[%s,%s],"min":[%s,%s]},"hierPath":%s,"master":%s,"name":%s,"parentPath":%s}' % (
                    number[box[2] + px], number[box[3] + py], number[box[0] + px], number[box[1] + py], json.dumps(piece.path),
                    text_of(master), json.dumps(placed.item["name"]), json.dumps(piece.path.rsplit("/", 1)[0]))
        if piece.connector is not True or kind not in ("module", "geometry"):
            piece.deviceScopes = ",%s:%s" % (json.dumps(piece.path), text_of({
                "kind": kind, "source": source.get("deviceSource", "missing-source-metadata"), "master": master,
                "isPCell": source.get("isPCell"), "terminalCount": source.get("terminalCount")}))
        return piece

    @staticmethod
    def device_kind(source):
        kind = source.get("deviceKind", "unknown-device")
        return kind if kind in KNOWN_DEVICE_KINDS else "unknown-device"

    def device_metadata_complete(self):
        sources = self.used_sources()
        named = [(item["library"], item["cell"], item["view"]) for item in sources]
        used = set((placed.item["library"], placed.item["cell"], placed.item["view"]) for placed in self._used())
        return bool(sources) and used <= set(named) and all(
            self.device_kind(item) != "unknown-device" and item.get("deviceSource") for item in sources)

    @staticmethod
    def _cut(piece, count, instance=True):
        """The same occurrence with fewer shapes, or without its instance record (a size limit was met)."""
        shorter = Piece()
        for name in Piece.__slots__:
            setattr(shorter, name, getattr(piece, name))
        if count < piece.count:
            shorter.count = count
            shorter.shapes = "".join("," + text for text in _split(piece.shapes)[:count])
        if not instance:
            shorter.instances = ""
        return shorter

    def summary(self):
        """{layers: {name: number of shapes}, routing, owners, depth, box: micrometres or None}."""
        layers, owners, routing, depth = {}, set(), 0, 0
        for drawing, times in self._times():
            for name, count in drawing.layers.items():
                layers[name] = layers.get(name, 0) + times * count
            routing += times * drawing.routing
            if drawing.layers:
                owners.add(drawing.owner)
        x1 = y1 = float("inf")
        x2 = y2 = float("-inf")
        shape_depth = 0
        for piece in self.pieces:
            box = piece.drawing.box if piece.drawing is not None else None
            if box is not None:
                x, y = piece.x, piece.y
                if box[0] + x < x1:
                    x1 = box[0] + x
                if box[1] + y < y1:
                    y1 = box[1] + y
                if box[2] + x > x2:
                    x2 = box[2] + x
                if box[3] + y > y2:
                    y2 = box[3] + y
                if piece.count:
                    shape_depth = max(shape_depth, piece.path.count("/"))
            if piece.instances:
                depth = max(depth, piece.path.count("/"))
                box, x, y = piece.placed.turned, piece.px, piece.py
                x1, y1, x2, y2 = min(x1, box[0] + x), min(y1, box[1] + y), max(x2, box[2] + x), max(y2, box[3] + y)
        dbu = self.design.dbu
        return {"layers": layers, "routing": routing, "owners": len(owners), "shapeDepth": shape_depth, "instanceDepth": depth,
                "box": [x1 / dbu, y1 / dbu, x2 / dbu, y2 / dbu] if x1 <= x2 else None}

    # ---- files ----
    def _stream_blocks(self, stream):
        """[[piece, ...]]: neighbours whose text is deflated together. Where a block ends depends on the path of
        its last piece only, so an edit leaves the others as they are. The first piece with text is alone: it
        has no comma before it."""
        blocks, block, size, first = [], [], 0, True
        for piece in self.pieces:
            text = getattr(piece, stream)
            if not text:
                continue
            block.append(piece)
            size += len(text)
            if first or piece.cut or size > 1 << 20:
                blocks.append(block)
                block, size, first = [], 0, False
        if block:
            blocks.append(block)
        return blocks

    def files(self, header, tell=None):
        """(JSON bytes, gzip bytes) of the layout. `header`: the other top-level fields, as values. `tell(done, total)`
        hears a few times a second how many bytes have been packed."""
        names = sorted(set(header) | set(STREAMS))
        runs = []       # (text or None, block or None, stream)
        for number, name in enumerate(names):
            lead = ("{" if number == 0 else ",") + json.dumps(name) + ":"
            if name not in STREAMS:
                runs.append((lead + text_of(header[name]), None, name))
                continue
            opening, closing = ("{", "}") if name == "deviceScopes" else ("[", "]")
            blocks = self._stream_blocks(name)
            runs.append((lead + opening + (getattr(blocks[0][0], name)[1:] if blocks else ""), None, name))
            runs.extend((None, block, name) for block in blocks[1:])
            runs.append((closing, None, name))
        runs.append(("}\n", None, ""))
        texts = ["".join([getattr(piece, name) for piece in block]) if block else text for text, block, name in runs]
        data = "".join(texts).encode("ascii")

        def deflate(text):
            compressor = zlib.compressobj(6, zlib.DEFLATED, -15, 9)
            return compressor.compress(text.encode("ascii")) + compressor.flush(zlib.Z_FULL_FLUSH)

        kept = dict((stream, {}) for stream in STREAMS)
        with ThreadPoolExecutor(max_workers=worker_count() + 1) as pool:
            checksum = pool.submit(zlib.crc32, data)
            waiting = []
            for (_, block, name), text in zip(runs, texts):
                if block is None:
                    waiting.append(pool.submit(deflate, text))
                    continue
                old = self._blocks[name].get(block[0].path)
                entry = old if old is not None and old[0] == block else (block, pool.submit(deflate, text))
                kept[name][block[0].path] = entry
                waiting.append(entry[1])
            packed, done, told = [], 0, time.time()
            for item, text in zip(waiting, texts):
                packed.append(item.result())
                done += len(text)
                if tell and time.time() - told > 0.3:
                    told = time.time()
                    tell(done, len(data))
            crc = checksum.result()
        self._blocks = kept
        packed = [b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff"] + packed + [
            b"\x03\x00", struct.pack("<II", crc & 0xffffffff, len(data) & 0xffffffff)]
        return data, b"".join(packed)

    # ---- what an edit did ----
    def changes(self):
        """Against the pieces before the last render(): {runs: [[from, to, count]], removed: [old index],
        added: [new index], shapes: [text of every added one], same: streams that are as they were}; None when
        there was nothing before."""
        if not self.before:
            return None
        start, place, top = 0, {}, self.design.master(self.top).cell
        for piece in self.pieces:
            place[id(piece)] = start
            start += piece.count
        runs, removed, partners, old_start = [], [], {}, 0

        def pair(old, new, count):
            if runs and runs[-1][0] + runs[-1][2] == old and runs[-1][1] + runs[-1][2] == new:
                runs[-1][2] += count
            else:
                runs.append([old, new, count])

        for piece in self.before:
            new_start = place.get(id(piece))
            if new_start is not None:
                if piece.count:
                    pair(old_start, new_start, piece.count)
            else:
                now = self._by_path.get(piece.path[len(top):])
                waiting = {}
                if now is not None and id(now) not in partners and now.count:
                    partners[id(now)] = left = set(range(now.count))
                    for index, text in enumerate(_split(now.shapes)):
                        waiting.setdefault(text, []).append(index)
                    base = place[id(now)]
                for index, text in enumerate(_split(piece.shapes)):
                    found = waiting.get(text)
                    if found:
                        partner = found.pop(0)
                        left.discard(partner)
                        pair(old_start + index, base + partner, 1)
                    else:
                        removed.append(old_start + index)
            old_start += piece.count
        kept = set(id(piece) for piece in self.before)
        added, shapes = [], []
        for piece in self.pieces:
            if id(piece) in kept or not piece.count:
                continue
            texts = _split(piece.shapes)
            for index in sorted(partners.get(id(piece), range(piece.count))):
                added.append(place[id(piece)] + index)
                shapes.append(texts[index])
        same = [stream for stream in STREAMS[1:] if [getattr(piece, stream) for piece in self.before if getattr(piece, stream)]
                == [getattr(piece, stream) for piece in self.pieces if getattr(piece, stream)]]
        return {"runs": runs, "removed": removed, "added": added, "shapes": shapes, "same": same, "shapeCount": start}


def _split(text):
    """The records of a piece of shape text (",{...},{...}"). Every one begins with its box: see _form()."""
    return ['{"bbox":' + part for part in text[len(',{"bbox":'):].split(',{"bbox":')] if text else []
