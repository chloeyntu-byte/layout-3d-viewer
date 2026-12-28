#!/usr/bin/env python3
"""Stands in for `virtuoso -nograph` in tests: takes the SKILL calls of tools/oa_session.py from stdin and writes
the dump v5 of a library that is a directory of JSON files, one per master (see write_library).

    stand_in_virtuoso.py LIBRARY [options of virtuoso, ignored]

Like the real one it holds a lock for its log. While LIBRARY/hang exists an export does not come to an end.
LIBRARY/calls gets one line per start ("start") and per export (the names of the masters described).
"""
from __future__ import print_function

import json
import os
import re
import sys
import time


def rect(points):
    xs, ys = [point[0] for point in points], [point[1] for point in points]
    return "%d,%d,%d,%d" % (min(xs), min(ys), max(xs), max(ys))


def points_text(points):
    return ";".join("%d,%d" % tuple(point) for point in points)


def write_library(directory, masters, vias):
    """masters: number -> {cell, shapes, vias, pins, instances} as in test_layout_hierarchy.py; vias: numbers of via masters."""
    for number, cell in masters.items():
        cell = dict(cell, kind="via" if number in vias else "cell",
                    vias=[(masters[via[0]]["cell"],) + tuple(via[1:]) for via in cell["vias"]],
                    instances=[(item[0], masters[item[1]]["cell"]) + tuple(item[2:]) for item in cell["instances"]])
        save(directory, cell)


def save(directory, cell):
    path = os.path.join(directory, cell["cell"] + ".json")
    with open(path + ".new", "w") as handle:
        json.dump(cell, handle)
    os.rename(path + ".new", path)


def read(directory, name):
    path = os.path.join(directory, name + ".json")
    if not os.path.exists(path):
        raise RuntimeError("VL3D could not open %s" % name)
    with open(path) as handle:
        return json.load(handle)


def export(library, top, path, roots, known, technology):
    numbers, queue, lines, described = {}, [], [], []

    def number_of(name):
        key = "%s/%s/%s" % (top[0], name, top[2])
        if name not in numbers:
            numbers[name] = len(numbers) + 1
            if key in known:
                lines.append("KNOWN\t%d\t%s\t%s\t%s" % (numbers[name], top[0], name, top[2]))
            else:
                queue.append(name)
        return numbers[name]

    for name in roots:
        number_of(name)
    while queue:
        name = queue.pop(0)
        cell, described = read(library, name), described + [name]
        if cell["kind"] == "cell":
            lines.append("SOURCE\t%s\t%s\t%s\tmodule\toa-cellview\tnil\t1" % (top[0], name, top[2]))
        body = []
        for shape in cell["shapes"]:
            extra = shape["path"] or ("rect", 0, "", "", "", 0, 0)
            body.append("\t".join(["SHAPE", shape["type"], shape["layer"], shape["purpose"], str(shape["width"]), rect(shape["points"]),
                                   points_text(shape["points"]), shape["net"], ""] + [str(value) for value in extra]))
        # The numbers of new masters are given while the body is written, as in the real dump.
        mark = len(lines)
        for via, x, y, orient, net in cell["vias"]:
            body.append("VIA\t%d\t%d\t%d\t%s\t%s" % (number_of(via), x, y, orient, net))
        for terminal, direction, net, shape in cell["pins"]:
            body.append("\t".join(["PIN", terminal, terminal, direction, net, shape["layer"], "pin", rect(shape["points"]), points_text(shape["points"])]))
        for item, child, x, y, orient in cell["instances"]:
            body.append("INST\t%s\t%d\t%s\t%s\t%s\t%d\t%d\t%s\t1\t%d,%d,%d,%d" % (item, number_of(child), top[0], child, top[2], x, y, orient, x, y, x + 300, y + 100))
            for pin in read(library, child)["pins"]:
                body.append("TERM\tn_%s\t%s\t%s" % (item, pin[2], pin[0]))
        lines.insert(mark, "MASTER\t%d\t%s\t%s\t%s\t%s\t0,0,300,100\t%s" % (
            numbers[name], top[0], name, top[2], cell["kind"], "" if cell["kind"] == "via" else os.path.join(library, name + ".json")))
        lines.extend(body)
    with open(path, "w") as out:
        out.write("SCHEMA\t5\nCELL\t%s\t1000.0\t0,0,300,100\nTECH\tsynth_tech\n" % "\t".join(top))
        out.write("\n".join(lines) + "\nSTATUS\tnil\t%d\t0\nENDCELL\t%s\t%d\n" % (len(numbers), "\t".join(top), len(numbers)))
    return described


def note(library, text):
    with open(os.path.join(library, "calls"), "a") as handle:
        handle.write(text + "\n")


def main():
    library, options = sys.argv[1], sys.argv[2:]
    note(library, "start")
    lock = options[options.index("-log") + 1] + ".cdslck" if "-log" in options else ""
    if lock:
        open(lock, "w").close()
    for line in iter(sys.stdin.readline, ""):
        if line.startswith("exit()"):
            if lock:
                os.unlink(lock)
            return
        while "vl3dExport" in line and os.path.exists(os.path.join(library, "hang")):
            time.sleep(0.1)
        call = re.match(r'if\(errset\((.*) t\) then printf\("\\n(\S+) ok', line)
        if not call:
            print("*Error* unknown input %s" % line)
            continue
        expression, mark = call.groups()
        state = "ok"
        if expression.startswith("vl3dExport("):
            identity = r'list\("([^"]+)" "([^"]+)" "([^"]+)"\)'
            roots = re.search(r"\?roots (nil|list\((?:%s ?)*\)) \?known" % identity.replace("(", "(?:").replace(r"\(?:", r"\("), expression).group(1)
            top = re.match(r"vl3dExport\(" + identity, expression).groups()
            try:
                described = export(library, top, re.search(r'\) "([^"]+)" \?roots', expression).group(1),
                                   [found[1] for found in re.findall(identity, roots)] or [top[1]],
                                   set(re.findall(r'"([^"]+)"', re.search(r"\?known list\(([^)]*)\)", expression).group(1))), "?technology t" in expression)
                note(library, " ".join(described))
            except (RuntimeError, ValueError) as error:
                print('*Error* error: %s' % error)
                state = "failed"
        print("\n%s %s" % (mark, state))
        sys.stdout.flush()


if __name__ == "__main__":
    main()
