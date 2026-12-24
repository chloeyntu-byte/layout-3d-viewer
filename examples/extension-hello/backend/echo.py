#!/usr/bin/env python3
"""Echo backend of the extension-hello example: GET /health, POST any path returns what it received."""
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer


class Echo(BaseHTTPRequestHandler):
    def reply(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply({"ok": True} if self.path == "/health" else {"error": {"message": "not found"}}, 200 if self.path == "/health" else 404)

    def do_POST(self):
        received = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"null")
        self.reply({"echo": received, "path": self.path, "prefix": self.headers.get("x-forwarded-prefix")})

    def log_message(self, *args):
        pass


HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), Echo).serve_forever()
