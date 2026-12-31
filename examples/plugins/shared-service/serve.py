#!/usr/bin/env python3
"""One backend for two example plugins (docs/PLUGINS.md, "Shared backend service"). Standard library only.

GET  /health            readiness check of the viewer server
POST /session           { nets: [...] } -> { sessionId }: state every plugin of the service can use
POST /net-table/rows    a page of the net table (the "net-table" plugin)
POST /field-points/loop |B| of a circular loop at a grid of points (the "field-points" plugin)
"""
import json
import math
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

SESSIONS = {}


def rows(body):
    nets = SESSIONS[body["sessionId"]]["nets"]
    request = body["request"]
    search = (request.get("search") or "").upper()
    found = [net for net in nets if search in net["name"].upper()]
    sort = request.get("sort") or {"key": "shapeCount", "desc": True}
    found.sort(key=lambda net: net[sort["key"]], reverse=sort["desc"])
    first = request["page"] * request["pageSize"]
    return {"total": len(found), "rows": found[first:first + request["pageSize"]], "pid": os.getpid()}


def loop(body):
    """Biot-Savart sum over 48 straight segments; coordinates in um, field in tesla for 1 A."""
    cx, cy, cz = body["center"]
    radius, steps, dz = body["radiusUm"], int(body.get("steps", 11)), body["zStepUm"]
    segments = []
    for index in range(48):
        a, b = 2 * math.pi * index / 48, 2 * math.pi * (index + 1) / 48
        segments.append((radius * math.cos((a + b) / 2), radius * math.sin((a + b) / 2),
                         radius * (math.cos(b) - math.cos(a)), radius * (math.sin(b) - math.sin(a))))
    positions, values, vectors = [], [], []
    for iz in range(-2, 3):
        for iy in range(steps):
            for ix in range(steps):
                x, y, z = (radius * 1.5 * (2 * ix / (steps - 1) - 1), radius * 1.5 * (2 * iy / (steps - 1) - 1), dz * iz)
                bx = by = bz = 0.0
                for sx, sy, dx, dy in segments:
                    rx, ry = x - sx, y - sy
                    cube = max(rx * rx + ry * ry + z * z, (0.05 * radius) ** 2) ** 1.5
                    bx += dy * z / cube
                    by -= dx * z / cube
                    bz += (dx * ry - dy * rx) / cube
                scale = 1e-7 / 1e-6
                positions += [cx + x, cy + y, cz + z]
                vectors += [bx * scale, by * scale, bz * scale]
                values.append(math.sqrt(bx * bx + by * by + bz * bz) * scale)
    return {"positions": positions, "values": values, "vectors": vectors, "pid": os.getpid()}


class Handler(BaseHTTPRequestHandler):
    def reply(self, payload, status=200):
        content = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        if self.path == "/health":
            self.reply({"ok": True, "pid": os.getpid(), "sessions": len(SESSIONS)})
        else:
            self.reply({"error": {"code": "NOT_FOUND", "message": self.path}}, 404)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        try:
            if self.path == "/session":
                session = "s{0}".format(len(SESSIONS) + 1)
                SESSIONS[session] = body
                self.reply({"sessionId": session, "pid": os.getpid()})
            elif self.path == "/net-table/rows":
                self.reply(rows(body))
            elif self.path == "/field-points/loop":
                self.reply(loop(body))
            else:
                self.reply({"error": {"code": "NOT_FOUND", "message": self.path}}, 404)
        except (KeyError, TypeError, ValueError, ZeroDivisionError) as error:
            self.reply({"error": {"code": "BAD_REQUEST", "message": "{0}: {1}".format(type(error).__name__, error)}}, 400)

    def log_message(self, *args):
        pass


def end_with(parent):
    """The viewer stops its backends; one whose viewer was killed notices by itself."""
    while os.getppid() == parent:
        time.sleep(1)
    os._exit(0)


if __name__ == "__main__":
    threading.Thread(target=end_with, args=(os.getppid(),), daemon=True).start()
    HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), Handler).serve_forever()
