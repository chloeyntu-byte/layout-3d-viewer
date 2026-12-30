#!/usr/bin/env python3
"""Exports OA layouts through a Virtuoso that stays ready (Python 3.6, standard library only).

    oa_session.py export --lib LIB --cells A,B --cds-lib FILE --data-dir DIR ...     normally run by export_layouts.sh
    oa_session.py push ...       takes over a dump written in your own Virtuoso (tools/vl3d_push.il)
    oa_session.py status | stop

The first export starts a background process of this file. It keeps one `virtuoso -nograph` (one license) and
the masters of the exported layouts, and ends after some minutes without a request. Until then an export
looks at the files of the cellviews used, has Virtuoso describe only those that changed, and puts the layout
together again from the pieces it has (layout_assembly.py). Beside the layout it writes what changed, so an open viewer
does not have to read the whole file either.

A viewer server names itself with every request (--owner). When it is gone, for whatever reason, the process and its
Virtuoso end within seconds, also in the middle of an export, unless another viewer or the command line uses them.

One process per user, cds.lib and Cadence environment script. It listens on a socket in a directory only its
user can enter, takes requests only from that user (or root), and runs nothing but tools/oa_dump.il.
"""
from __future__ import print_function

import argparse
import contextlib
import fcntl
import gc
import hashlib
import json
import os
import re
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

TOOLS = os.path.dirname(os.path.abspath(__file__))
if TOOLS not in sys.path:
    sys.path.insert(0, TOOLS)
import convert_layout_tsv as converter  # noqa: E402
from layout_assembly import STREAMS, Assembly, Design, text_of  # noqa: E402
from pdk_profile import ProfileError, main as check_profiles  # noqa: E402

DEFAULT_MINUTES = 10.0
START_SECONDS = 180
EXPORT_SECONDS = 15 * 60
MAX_REQUEST_BYTES = 1 << 20
WATCH_SECONDS = 1.0
END = "@@VL3D"
DELTA_SCHEMA = "vl3d.layout-delta.v1"
# A change of more than this share of the shapes is another layout; no list of changes is written for it.
DELTA_SHARE = 0.5


class SessionError(RuntimeError):
    pass


# ---- places --------------------------------------------------------------------------------------------------
def private_directory(path):
    if not os.path.isdir(path):
        os.makedirs(path, 0o700)
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise SessionError("VL3D-E7006: %s must be a directory of your own" % path)
    if info.st_mode & 0o077:
        os.chmod(path, 0o700)
    return path


def state_root():
    base = os.environ.get("VL3D_STATE_DIR") or os.path.join(
        os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state"), "vl3d")
    return private_directory(os.path.abspath(base))


def remove_stage(directory):
    """Removes what was written for a server to copy; other directories are the user's."""
    if os.path.dirname(directory) == os.path.join(state_root(), "oa-stage"):
        shutil.rmtree(directory, ignore_errors=True)


def real(path):
    return os.path.realpath(path) if path else ""


def session_directory(cds_lib, cadence_env, define=""):
    name = hashlib.sha1("\0".join((TOOLS, real(cds_lib), real(cadence_env), define)).encode("utf-8")).hexdigest()[:12]
    return private_directory(os.path.join(private_directory(os.path.join(state_root(), "oa-sessions")), name))


def socket_path(directory):
    path = os.path.join(directory, "socket")
    if len(path.encode("utf-8")) < 100:
        return path
    # The kernel takes about a hundred characters only.
    short = private_directory(os.path.join(tempfile.gettempdir() if len(tempfile.gettempdir()) < 60 else "/tmp", "vl3d-%d" % os.geteuid()))
    return os.path.join(short, os.path.basename(directory))


def file_stamp(path):
    try:
        info = os.stat(path)
        return info.st_mtime_ns, info.st_size, info.st_ino
    except OSError:
        return None


def process_stamp(pid):
    """[pid, start time] of a running process, None when there is none; a number that was given again is another one."""
    try:
        with open("/proc/%d/stat" % pid) as handle:
            fields = handle.read().rsplit(")", 1)[1].split()
        return None if fields[0] in "ZX" else [pid, fields[19]]
    except (IOError, OSError, IndexError):
        return None


def code_stamp():
    """Another version of these tools, or an edited cds.lib, is another session."""
    names = sorted(name for name in os.listdir(TOOLS) if name.endswith((".py", ".il")))
    return [[name, file_stamp(os.path.join(TOOLS, name))] for name in names]


# ---- Virtuoso ---------------------------------------------------------------------------------------------------
class Virtuoso(object):
    def __init__(self, cds_lib, define, cadence_env, directory, log, started=lambda virtuoso: None):
        self.log, self.directory = log, directory
        run = private_directory(os.path.join(directory, "run"))
        with open(os.path.join(run, "cds.lib"), "w") as handle:
            for word, value in (("INCLUDE", cds_lib), ("DEFINE", define.replace("=", " ", 1))):
                if re.search(r"[\r\n\0#;]", value):
                    raise SessionError("VL3D-E2010: %s cannot be written to a cds.lib" % value)
                if value:
                    handle.write("%s %s\n" % (word, value))
        # The site script prepares PATH, license and libraries for this process only.
        script = 'if [ -n "$1" ]; then source "$1" >/dev/null; fi; command -v virtuoso >/dev/null || { echo "virtuoso executable not found after loading the configured environment"; exit 127; }; exec virtuoso -nograph -nocdsinit -log "$2"'
        self.process = subprocess.Popen(["/bin/bash", "-c", script, "vl3d-virtuoso", cadence_env or "", log], cwd=run,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        started(self)
        self.lines, self.ready, self.closed, self.number = [], threading.Condition(), False, 0
        self.reader = threading.Thread(target=self._read)
        self.reader.daemon = True
        self.reader.start()
        dump = os.path.join(TOOLS, "oa_dump.il")
        self.call("load(%s)" % self.quoted(dump), START_SECONDS)

    def _read(self):
        for line in iter(self.process.stdout.readline, b""):
            with self.ready:
                self.lines.append(line.decode("utf-8", "replace").rstrip("\n"))
                self.ready.notify_all()
        with self.ready:
            self.closed = True
            self.ready.notify_all()

    @staticmethod
    def quoted(text):
        if re.search(r"[\r\n\0]", text):
            raise SessionError("VL3D-E3010: a path with a line break cannot be passed to Virtuoso")
        return '"%s"' % text.replace("\\", "\\\\").replace('"', '\\"')

    def alive(self):
        return self.process.poll() is None

    def call(self, expression, seconds=EXPORT_SECONDS, look=None):
        """Evaluates one SKILL expression; returns what was printed. Raises with the error lines when it failed.
        `look()` is called a few times a second meanwhile."""
        self.number += 1
        mark = "%s-%d" % (END, self.number)
        with self.ready:
            self.lines = []
        command = 'if(errset(%s t) then printf("\\n%s ok\\n") else printf("\\n%s failed\\n"))\n' % (expression, mark, mark)
        try:
            self.process.stdin.write(command.encode("utf-8"))
            self.process.stdin.flush()
        except (IOError, OSError):
            pass  # reported below with what the program said
        limit = time.time() + seconds
        with self.ready:
            while True:
                for line in reversed(self.lines):
                    if mark in line:
                        printed = [text for text in self.lines if END not in text]
                        if line.rstrip().endswith("ok"):
                            return printed
                        errors = [text for text in printed if re.search(r"\*Error\*|VL3D", text)]
                        raise SessionError("Virtuoso export failed: %s (log: %s)" % ("; ".join(errors[-4:]) or "no reason given", self.log))
                if self.closed:
                    text = "\n".join(self.lines[-12:]).strip()
                    raise SessionError("Virtuoso ended without an answer (log: %s): %s" % (self.log, text or "no output"))
                if time.time() >= limit:
                    raise SessionError("Virtuoso export timed out after %d seconds (log: %s)" % (seconds, self.log))
                self.ready.wait(min(0.3 if look else 5.0, limit - time.time()))
                if look:
                    look()

    def close(self):
        with contextlib.suppress(IOError, OSError, subprocess.TimeoutExpired):
            self.process.stdin.write(b"exit()\n")
            self.process.stdin.close()
            self.process.wait(2)
        if self.alive():  # leaving takes a real one many seconds; it has only read, so there is nothing to save
            self.kill()
            with contextlib.suppress(subprocess.TimeoutExpired):
                self.process.wait(5)
        self.reader.join(5)
        if not self.reader.is_alive():
            self.process.stdout.close()
        self.remove_lock()

    def kill(self):
        """Also from another thread: whoever waits in call() is told that Virtuoso has ended."""
        with contextlib.suppress(OSError):
            os.killpg(self.process.pid, signal.SIGKILL)

    def remove_lock(self):
        """A Virtuoso that was killed leaves the lock of its log. Only this process writes to its own directory."""
        if not self.alive() and os.path.dirname(self.log) == self.directory:
            with contextlib.suppress(OSError):
                os.unlink(self.log + ".cdslck")


class DumpWatch(object):
    """How far Virtuoso is, from the dump it is writing: cells described and lines written. `cells`: how many it was
    asked for, None when it describes everything below the top cell and only finds out how much that is."""

    def __init__(self, path, cells, say):
        self.path, self.asked, self.say = path, cells, say
        self.place = self.cells = self.lines = 0
        with contextlib.suppress(OSError):
            os.unlink(path)

    def look(self):
        try:
            with open(self.path, "rb") as handle:
                handle.seek(self.place)
                text = handle.read()
        except (IOError, OSError):
            return
        end = text.rfind(b"\n") + 1
        if not end:
            return
        self.place += end
        self.cells += text.count(b"\nMASTER\t", 0, end) + (1 if text.startswith(b"MASTER\t") else 0)
        self.lines += text.count(b"\n", 0, end)
        # The cell whose line was written last is still being described.
        done = {"done": max(0, self.cells - 1), "total": max(self.asked, self.cells)} if self.asked else {}
        self.say("", stage="read", detail="{:,} cell{}, {:,} records".format(self.cells, "" if self.cells == 1 else "s", self.lines), **done)


# ---- the exports ------------------------------------------------------------------------------------------------
class Exporter(object):
    """Everything a session remembers. Works without the background process, too (one export, then close())."""

    def __init__(self, cds_lib, define, cadence_env, directory):
        self.cds_lib, self.define, self.cadence_env, self.directory = real(cds_lib), define, real(cadence_env), directory
        self.virtuoso = None
        self.stages = set()    # directories written to
        self.running = None    # the same, from the moment it is started
        self.cds_stamp = file_stamp(self.cds_lib)
        self.forget()

    def forget(self):
        self.design = Design()
        self.assemblies = {}   # top key -> Assembly
        self.written = {}      # path of a layout JSON -> {id, stamps, header, assembly}
        self.pushed = set()    # cells last described by a push before they were saved

    def close(self):
        if self.running:
            self.running.close()
        self.virtuoso = self.running = None

    def remove_handed_over(self):
        """Layouts written for a server, which has taken copies: they are needed only to find the changes of the next export."""
        for directory in self.stages:
            remove_stage(directory)

    def look_at_libraries(self):
        """An edited cds.lib may name other files for the same cells."""
        if file_stamp(self.cds_lib) != self.cds_stamp:
            self.cds_stamp = file_stamp(self.cds_lib)
            self.close()
            self.forget()

    def _skill(self, log, say):
        if self.virtuoso and not self.virtuoso.alive():
            self.close()
        if not self.virtuoso:
            say("Starting Virtuoso", stage="start")
            try:
                self.virtuoso = Virtuoso(self.cds_lib, self.define, self.cadence_env, self.directory,
                                         log or os.path.join(self.directory, "virtuoso.log"), lambda virtuoso: setattr(self, "running", virtuoso))
            except SessionError:
                self.close()
                raise
        return self.virtuoso

    # ---- which cells to describe ----
    def changed_cells(self, top):
        """Keys below `top` whose file is not the one that was described; None: describe everything."""
        keys = self.design.reachable([top])
        if top not in keys:
            return None
        changed = set()
        for key in keys:
            master = self.design.masters[key]
            if master.kind == "via" or not master.path:
                continue
            if master.stamp is None or file_stamp(master.path) != master.stamp:
                if master.kind == "variant" or not os.path.exists(master.path):
                    return None  # the parameterized cell itself was edited; or a cell was deleted
                changed.add(key)
        return changed

    def _stamp(self, dump, since):
        for master in dump["masters"].values():
            if not master.known and master.path:
                stamp = file_stamp(master.path)
                # Saved while it was being described: look at it again next time.
                master.stamp = stamp if stamp and stamp[0] < since * 1e9 else None

    def _describe(self, top, roots, request, say):
        """Has Virtuoso describe `roots` (all of the layout when None) and takes the result over."""
        identity = top.split("/")
        known = set() if roots is None else set(
            key for key, master in self.design.masters.items() if master.kind == "cell" and key not in roots)
        virtuoso = self._skill(request.get("log"), say)
        say("Exporting %s" % ("%s/%s/%s" % tuple(identity) if roots is None else ", ".join(key.split("/")[1] for key in sorted(roots))), stage="read")
        path = os.path.join(self.directory, "dump.tsv")
        watch = DumpWatch(path, len(roots) if roots else None, say)
        quoted = virtuoso.quoted
        identities = lambda keys: "list(%s)" % " ".join("list(%s)" % " ".join(quoted(part) for part in key.split("/")) for key in sorted(keys))
        since = time.time()
        try:
            virtuoso.call("vl3dExport(list(%s) %s ?roots %s ?known list(%s) ?technology %s ?records %d)" % (
                " ".join(quoted(part) for part in identity), quoted(path), "nil" if roots is None else identities(roots),
                " ".join(quoted(key) for key in sorted(known)), "t" if roots is None else "nil", request["limits"]["records"]), look=watch.look)
        except SessionError:
            if not virtuoso.alive():
                self.virtuoso = None
            raise
        say("", stage="convert")
        # The limit is one for Virtuoso; what it wrote is read as a whole.
        dump = converter.read_dump(path, dict(request["limits"], records=request["limits"]["records"] + 100000))
        if request.get("raw_dir"):
            shutil.copyfile(path, os.path.join(request["raw_dir"], "%s@%s@%s.tsv" % tuple(identity)))
        os.unlink(path)
        self._stamp(dump, since)
        self.pushed -= set(master.key for master in dump["masters"].values() if not master.known)
        return self.take(dump, request, say)

    def take(self, dump, request, say):
        """Merges a dump. True, or False when other cells have to be described as well."""
        before = dict((key, master) for key, master in self.design.masters.items() if master.kind == "cell")
        changed = self.design.merge(dump)
        terminals = lambda master: sorted(set((pin[0]["terminal"], pin[0]["net"]) for pin in master.pins))
        for key in changed:
            old = before.get(key)
            # The parents hold the net names of the terminals of their cells, also of new ones.
            if old is not None and terminals(old) != terminals(self.design.masters[key]) and any(
                    item["master"] == key for master in self.design.masters.values() for item in master.instances):
                return False
        return True

    def update(self, top, request, say):
        """Brings the design up to date with the files. Returns True when anything was described."""
        self.look_at_libraries()
        if request.get("full"):
            self.forget()
        roots = self.changed_cells(top)
        if roots is not None and not roots:
            return False
        if not self._describe(top, roots, request, say):
            self.forget()
            self._describe(top, None, request, say)
        return True

    # ---- writing ----
    @staticmethod
    def _given(request):
        """What the layout depends on besides the design."""
        files = [request.get("profile") or ""] + [os.path.join(directory, name) for directory in request.get("profile_dirs") or [] if os.path.isdir(directory)
                                                 for name in sorted(os.listdir(directory)) if name.endswith(".json")]
        return [request["limits"], [[path, file_stamp(path)] for path in files]]

    def write(self, top, request, say, described=True):
        """Puts `top` together and writes it. Returns {name, entry, state: 'new'|'changed'|'same', added, removed}."""
        assembly = self.assemblies.get(top)
        if assembly is None:
            assembly = self.assemblies[top] = Assembly(self.design, top)
        given = self._given(request)
        done = [(path, item) for path, item in self.written.items() if not described and item["assembly"] is assembly and item["given"] == given
                and os.path.dirname(path) == request["data_dir"] and item["pieces"] is assembly.pieces and item["stamps"] == [file_stamp(path), file_stamp(path + ".gz")]]
        if done:
            return dict(done[0][1]["result"], state="same", added=0, removed=0)
        say("", stage="convert")
        registry = converter.load_profile_registry(profile_dirs=request.get("profile_dirs") or [], explicit_profile=request.get("profile") or None)
        header = converter.convert_design(self.design, assembly, request["limits"], registry)
        name = converter.layout_name(header)
        path = os.path.join(request["data_dir"], name)
        sidecar = path[:-len(".json")] + ".delta.json"
        last = self.written.get(path)
        if last and (last["assembly"] is not assembly or last["pieces"] is not assembly.before
                     or last["stamps"] != [file_stamp(path), file_stamp(path + ".gz")]):
            last = None  # somebody else wrote it, or it was written from other pieces
        changes = assembly.changes() if last else None
        volatile = ("generatedAt", "exportId")
        lasting = dict((key, value) for key, value in header.items() if key not in volatile)
        if changes is not None and not changes["added"] and not changes["removed"] and lasting == last["header"] \
                and set(STREAMS[1:]) <= set(changes["same"]):
            last["pieces"], last["given"] = assembly.pieces, given
            header["exportId"] = last["id"]
            return {"name": name, "entry": converter.manifest_entry(header, name), "state": "same", "added": 0, "removed": 0}
        header["exportId"] = hashlib.sha1(os.urandom(20)).hexdigest()[:20]
        say("", stage="write", detail="{:,} shapes".format(header["shapeCount"]))
        data, packed = assembly.files(header, lambda done, total: say("", stage="write", done=done, total=total))
        delta = None
        if changes is not None and len(changes["added"]) <= max(2000, DELTA_SHARE * changes["shapeCount"]):
            delta = self._delta(assembly, header, last, changes)
        # The list of changes first: a viewer asks for it as soon as it sees the new layout.
        with contextlib.suppress(OSError):
            os.unlink(sidecar)
        if delta is not None:
            converter.write_file(sidecar, delta)
        converter.write_pair(path, data, packed)
        result = {"name": name, "entry": converter.manifest_entry(header, name), "state": "new" if last is None else "changed",
                  "added": len(changes["added"]) if changes else None, "removed": len(changes["removed"]) if changes else None}
        self.stages.add(request["data_dir"])
        self.written[path] = {"id": header["exportId"], "stamps": [file_stamp(path), file_stamp(path + ".gz")], "header": lasting,
                              "assembly": assembly, "pieces": assembly.pieces, "given": given, "result": result}
        return result

    @staticmethod
    def _delta(assembly, header, last, changes):
        """The changes as a file: the fields of the layout JSON that are not as they were, in its own words, and the
        added shapes as its `shapes`; `vl3dDelta` says how to apply it. docs/LAYOUT_JSON.md."""
        same = [name for name, value in last["header"].items() if name in header and header[name] == value] + changes["same"]
        control = {"schema": DELTA_SCHEMA, "from": last["id"], "to": header["exportId"], "shapeCount": changes["shapeCount"],
                   "runs": changes["runs"], "removed": changes["removed"], "added": changes["added"], "same": sorted(same),
                   "keys": sorted(set(header) | set(STREAMS))}
        parts = ['"vl3dDelta":' + text_of(control)]
        for name in control["keys"]:
            if name in same:
                continue
            if name == "shapes":
                parts.append('"shapes":[%s]' % ",".join(changes["shapes"]))
            elif name in STREAMS:
                text = "".join([getattr(piece, name) for piece in assembly.pieces])[1:]
                parts.append('"%s":%s' % (name, ("{%s}" if name == "deviceScopes" else "[%s]") % text))
            else:
                parts.append('"%s":%s' % (name, text_of(header[name])))
        return ("{%s}\n" % ",".join(parts)).encode("ascii")

    def export(self, request, say):
        """One request of the command line: every cell brought up to date, written and listed in the manifest."""
        results, entries = [], []
        for cell in request["cells"]:
            top = "%s/%s/%s" % (request["library"], cell, request["view"])
            started = time.time()
            described = self.update(top, request, say)
            read = time.time()
            if request.get("raw_only"):
                continue
            result = dict(self.write(top, request, say, described))
            result.update(key=top, describeMs=int((read - started) * 1000), writeMs=int((time.time() - read) * 1000), described=described)
            results.append(result)
            entries.append(result["entry"])
        self.design.prune(self.assemblies or ["%s/%s/%s" % (request["library"], cell, request["view"]) for cell in request["cells"]])
        if request.get("manifest") and entries and (any(item["state"] != "same" for item in results) or not os.path.isfile(request["manifest"])):
            converter.update_manifest(request["manifest"], entries, request.get("manifest_mode") or "merge")
        return {"cells": results}

    # ---- a dump from the user's own Virtuoso ----
    def push(self, request, say):
        """`dump` describes the edited cells of `top`; what it only names has to be known here, and as it is on disk."""
        top = request["top"]
        self.look_at_libraries()
        dump = converter.read_dump(request["dump"], request["limits"])
        since = time.time()
        described = set(master.key for master in dump["masters"].values() if not master.known and master.kind == "cell")
        needed = set(master.key for master in dump["masters"].values() if master.known)
        if needed and top not in self.design.masters:
            return {"missing": [top]}
        used = self.design.reachable([top])
        # Cells saved since they were described, and cells pushed unsaved whose edits may be gone by now.
        changed = self.changed_cells(top) if used else set()
        if changed is None:
            return {"missing": [top]}
        missing = (needed - set(self.design.masters)) | ((changed | (self.pushed & used)) - described)
        if missing:
            return {"missing": sorted(missing)}
        self._stamp(dump, since)
        if not self.take(dump, request, say):
            return {"missing": [top]}
        # An unsaved cell is ahead of its file, which counts again when it is saved.
        self.pushed = (self.pushed - described) | (described & set(request.get("unsaved") or []))
        results = []
        for name in [top] + [key for key in self.assemblies if key != top and described & self.design.reachable([key])]:
            result = dict(self.write(name, request, say), key=name)
            results.append(result)
        if request.get("manifest"):
            converter.update_manifest(request["manifest"], [item["entry"] for item in results], "merge")
        self.design.prune(self.assemblies)
        return {"cells": results}


# ---- the background process ---------------------------------------------------------------------------------------
def peer_uid(connection):
    return struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[1]


class Users(object):
    """Who a process works for, each a list of processes that all have to be running: [viewer server] for its exports,
    [viewer server, Virtuoso] for pushes; the command line has none and keeps the process for the usual minutes."""

    def __init__(self, users=()):
        self.users = [list(user) for user in users]
        self.known = bool(users)
        self.free_until = 0

    def note(self, users, minutes):
        if not users:
            self.free_until = time.time() + minutes * 60
            return
        # Once a viewer is there, a Virtuoso alone no longer keeps the process.
        self.users = [old for old in self.users if not any(all(item in new for item in old) for new in users)] + [list(new) for new in users]
        self.known = True

    def gone(self):
        self.users = [user for user in self.users if all(process_stamp(item[0]) == item for item in user)]
        return self.known and not self.users and time.time() >= self.free_until


def users_of_push(data_dir):
    """The viewers that serve this data directory (tools/server.mjs names itself there) and the Virtuoso that pushes."""
    virtuoso, pid = None, os.getppid()
    while pid > 1 and not virtuoso:
        try:
            with open("/proc/%d/stat" % pid) as handle:
                name, rest = handle.read().split("(", 1)[1].rsplit(")", 1)
        except (IOError, OSError, IndexError):
            break
        virtuoso = process_stamp(pid) if name.startswith("virtuoso") else None
        pid = int(rest.split()[1])
    viewers = []
    for name in sorted(os.listdir(data_dir)):
        if re.match(r"^\.viewer-\d+$", name):
            with contextlib.suppress(OSError, ValueError):
                with open(os.path.join(data_dir, name)) as handle:
                    pid, start = handle.read(100).split()
                if process_stamp(int(pid)) == [int(pid), start]:
                    viewers.append([int(pid), start])
    return [[viewer] + ([virtuoso] if virtuoso else []) for viewer in viewers] or ([[virtuoso]] if virtuoso else [])


def watch(users, exporter, stopping, busy):
    """Looks every second whether anybody is left. An export under way is broken off; otherwise serve() ends properly."""
    def look():
        while True:
            time.sleep(WATCH_SECONDS)
            if users.gone():
                stopping.append(True)
                if busy and exporter.running:
                    exporter.running.kill()

    watcher = threading.Thread(target=look)
    watcher.daemon = True
    watcher.start()


def serve(cds_lib, define, cadence_env, directory, minutes, users=()):
    lock_path = os.path.join(directory, "lock")
    lock = open(lock_path, "w")
    try:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not os.path.samestat(os.fstat(lock.fileno()), os.stat(lock_path)):
            return 0  # the lock of one that has just ended
    except (IOError, OSError):
        return 0  # another one was faster
    path = socket_path(directory)
    with contextlib.suppress(OSError):
        os.unlink(path)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(path)
    os.chmod(path, 0o600)
    listener.listen(4)
    exporter = Exporter(cds_lib, define, cadence_env, directory)
    stamp = code_stamp()
    stopping, busy, users = [], [], Users(users)
    watch(users, exporter, stopping, busy)
    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, lambda *_: stopping.append(True))
    last, garbage = time.time(), False
    try:
        while not stopping and time.time() - last < minutes * 60:
            try:
                ready, _, _ = select.select([listener], [], [], min(WATCH_SECONDS, max(0.1, minutes * 60 - (time.time() - last))))
            except (OSError, select.error):
                continue
            if not ready:
                if garbage:
                    gc.collect()
                    garbage = False
                continue
            garbage = True
            connection, _ = listener.accept()
            with contextlib.closing(connection):
                if peer_uid(connection) not in (0, os.geteuid()):
                    continue
                connection.settimeout(30)
                stream = connection.makefile("rwb")

                def say(message, stream=stream, **progress):
                    stream.write((json.dumps(dict(progress, say=message)) + "\n").encode("utf-8"))
                    stream.flush()

                try:
                    line = stream.readline(MAX_REQUEST_BYTES)
                    request = json.loads(line.decode("utf-8"))
                    connection.settimeout(None)
                    action = request.get("action")
                    if action == "stop" or (action != "status" and request.get("code") != json.loads(json.dumps(stamp))):
                        stopping.append(True)
                        answer = {"stopped": True}
                    elif action == "status":
                        answer = {"pid": os.getpid(), "minutes": minutes, "idleSeconds": int(time.time() - last), "virtuoso": bool(
                            exporter.virtuoso and exporter.virtuoso.alive()), "cells": sorted(exporter.assemblies), "cdsLib": exporter.cds_lib}
                    else:
                        minutes = request.get("minutes") or minutes
                        users.note(request.get("users"), minutes)
                        busy.append(True)
                        try:
                            answer = getattr(exporter, {"export": "export", "push": "push"}[action])(request, say)
                        finally:
                            busy.clear()
                except (ProfileError, SessionError, RuntimeError, OSError, ValueError, KeyError) as error:
                    answer = {"error": converter.coded_text(error)}
                with contextlib.suppress(OSError):
                    stream.write((json.dumps({"answer": answer}) + "\n").encode("utf-8"))
                    stream.flush()
                if action != "status":
                    last = time.time()
    finally:
        with contextlib.suppress(OSError):
            os.unlink(path)
        listener.close()
        exporter.close()
        exporter.remove_handed_over()
        for name in ("dump.tsv", "lock"):  # the lock last: from then on another process may start here
            with contextlib.suppress(OSError):
                os.unlink(os.path.join(directory, name))
    return 0


def ask(directory, request, say=None):
    """Sends a request to the running process; None when there is none."""
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        connection.connect(socket_path(directory))
    except (IOError, OSError):
        connection.close()
        return None
    with contextlib.closing(connection):
        stream = connection.makefile("rwb")
        stream.write((json.dumps(request) + "\n").encode("utf-8"))
        stream.flush()
        for line in iter(stream.readline, b""):
            message = json.loads(line.decode("utf-8"))
            if "answer" in message:
                return message["answer"]
            if say:
                say(message.pop("say", ""), **message)
    raise SessionError("The export process ended while it was working; see %s" % os.path.join(directory, "session.log"))


def ask_or_start(arguments, directory, minutes, request, say=None):
    request = dict(request, code=code_stamp(), minutes=minutes)
    for attempt in range(3):
        answer = ask(directory, request, say)
        if answer is not None and not answer.get("stopped"):
            return answer
        with open(os.path.join(directory, "session.log"), "ab") as log:
            subprocess.Popen([sys.executable, os.path.abspath(__file__), "serve", "--cds-lib", arguments.cds_lib, "--define", arguments.define,
                              "--cadence-env", arguments.cadence_env,
                              "--directory", directory, "--minutes", str(minutes), "--users", json.dumps(request["users"])], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                             start_new_session=True, close_fds=True, cwd="/")
        for _ in range(200):
            time.sleep(0.05)
            if os.path.exists(socket_path(directory)):
                break
    raise SessionError("The export process could not be started; see %s" % os.path.join(directory, "session.log"))


# ---- command line --------------------------------------------------------------------------------------------------
def add_common(parser):
    parser.add_argument("--cds-lib", required=True, help="cds.lib or lib.defs; empty with --define")
    parser.add_argument("--define", default="", metavar="LIB=DIR", help="one library more than the cds.lib defines")
    parser.add_argument("--cadence-env", default="")
    parser.add_argument("--directory", help=argparse.SUPPRESS)
    parser.add_argument("--owner", type=int, default=0, metavar="PID", help="end with this process instead of after some minutes")
    parser.add_argument("--users", type=json.loads, default=[], help=argparse.SUPPRESS)
    parser.add_argument("--minutes", type=float, default=float(os.environ.get("VL3D_OA_SESSION_MINUTES") or DEFAULT_MINUTES),
                        help="how long Virtuoso stays ready without a request; 0: not at all")


def limits_of(arguments):
    return {
        "depth": arguments.max_depth, "raise": [name for name in arguments.raise_limits.split(",") if name],
        "input_bytes": converter.DEFAULT_MAX_INPUT_BYTES, "line_bytes": converter.DEFAULT_MAX_LINE_BYTES,
        "records": arguments.max_records, "sources": 200000, "shapes": arguments.max_shapes, "instances": arguments.max_instances,
        "pins": arguments.max_pins, "connections": arguments.max_connections}


def parse(arguments):
    parser = argparse.ArgumentParser(description="Export OA layouts through a Virtuoso that stays ready.")
    actions = parser.add_subparsers(dest="action")
    actions.required = True
    for name in ("export", "push"):
        action = actions.add_parser(name)
        add_common(action)
        action.add_argument("--data-dir", required=True)
        action.add_argument("--manifest", default="")
        action.add_argument("--manifest-mode", choices=("merge", "replace"), default="merge")
        action.add_argument("--log", default="")
        for option, value in (("--max-depth", converter.DEFAULT_MAX_DEPTH), ("--max-shapes", converter.DEFAULT_MAX_SHAPES),
                              ("--max-instances", converter.DEFAULT_MAX_INSTANCES), ("--max-pins", converter.DEFAULT_MAX_PINS),
                              ("--max-connections", converter.DEFAULT_MAX_CONNECTIONS), ("--max-records", converter.DEFAULT_MAX_RECORDS)):
            action.add_argument(option, type=int, default=value)
        action.add_argument("--raise-limits", default="")
        action.add_argument("--json", action="store_true", help="print the result as one JSON line")
    export = actions.choices["export"]
    export.add_argument("--lib", required=True)
    export.add_argument("--cells", required=True)
    export.add_argument("--view", default="layout")
    export.add_argument("--raw-dir", default="", help="keep the dump there, too")
    export.add_argument("--raw-only", action="store_true")
    export.add_argument("--full", action="store_true", help="describe every cell again")
    export.add_argument("--watch", action="store_true", help="keep running and export whenever a cellview is saved")
    push = actions.choices["push"]
    push.set_defaults(raise_limits=",".join(sorted(converter.RAISED_LIMITS)))
    push.add_argument("--dump", required=True)
    push.add_argument("--top", required=True, help="library/cell/view of the layout to update")
    push.add_argument("--unsaved", default="", help="cells of the dump that differ from their files")
    for name in ("status", "stop", "serve", "clean"):
        action = actions.add_parser(name)
        add_common(action)
        if name == "clean":
            action.add_argument("--data-dir", required=True)
        action.add_argument("--json", action="store_true")
    return parser.parse_args(arguments)


def describe(result):
    if result["state"] == "same":
        return "%s: no change" % result["key"]
    if result["state"] == "new" or result["added"] is None:
        return "%s: %d shapes" % (result["key"], result["entry"]["shapeCount"])
    return "%s: %d shapes added, %d removed" % (result["key"], result["added"], result["removed"])


def main(argv=None):
    arguments = parse(argv)
    os.umask(0o077)
    gc.disable()
    try:
        return run(arguments)
    except (ProfileError, SessionError, RuntimeError, OSError, ValueError) as error:
        print(converter.coded_text(error), file=sys.stderr)
        return 2


def run(arguments):
    directory = arguments.directory or session_directory(arguments.cds_lib, arguments.cadence_env, arguments.define)
    if arguments.action == "serve":
        return serve(arguments.cds_lib, arguments.define, arguments.cadence_env, directory, arguments.minutes, arguments.users)
    if arguments.action == "clean":
        remove_stage(os.path.abspath(arguments.data_dir))
        return 0
    if arguments.action in ("status", "stop"):
        answer = ask(directory, {"action": arguments.action})
        if arguments.json:
            print(json.dumps(answer))
        elif answer is None:
            print("No export process is running for %s" % arguments.cds_lib)
        elif answer.get("stopped"):
            print("Stopping")
        else:
            print("Ready (process %(pid)d, idle for %(idleSeconds)d s of %(minutes)g min, Virtuoso running: %(virtuoso)s): %(names)s" % dict(answer, names=", ".join(answer["cells"])))
        return 0
    # A profile that cannot be used is found now, not after Virtuoso has run.
    if not getattr(arguments, "raw_only", False) and check_profiles(["--quiet"]):
        print("Nothing was exported: correct the layer profile first (docs/LAYER_PROFILES.md).", file=sys.stderr)
        return 2
    data_dir = os.path.abspath(arguments.data_dir)
    if not os.path.isdir(data_dir):
        os.makedirs(data_dir)
    request = {
        "action": arguments.action, "data_dir": data_dir, "manifest": os.path.abspath(arguments.manifest) if arguments.manifest else "",
        "manifest_mode": arguments.manifest_mode, "log": os.path.abspath(arguments.log) if arguments.log else "", "limits": limits_of(arguments),
        "profile": os.path.abspath(os.path.expanduser(os.environ["VL3D_PDK_PROFILE"])) if os.environ.get("VL3D_PDK_PROFILE") else "",
        "profile_dirs": [os.path.abspath(os.path.expanduser(item)) for item in os.environ.get("VL3D_PDK_PROFILE_DIRS", "").split(os.pathsep)
                         + [os.environ.get("VL3D_PDK_PROFILE_DIR", "")] if item]}
    request["users"] = [[process_stamp(arguments.owner)]] if arguments.owner else users_of_push(data_dir) if arguments.action == "push" else []
    if request["users"] == [[None]]:
        raise SessionError("The viewer that asked for this export has ended")
    quiet = arguments.json

    def say(message, **progress):
        if quiet:  # for tools/server.mjs
            print("VL3D_EXPORT_PROGRESS %s" % json.dumps(dict(progress, message=message)), flush=True)
        elif message:
            print(message, flush=True)

    if arguments.action == "push":
        request.update(dump=os.path.abspath(arguments.dump), top=arguments.top, unsaved=[item for item in arguments.unsaved.split(",") if item])
        return finish(arguments, ask_or_start(arguments, directory, arguments.minutes or DEFAULT_MINUTES, request, say))
    request.update(library=arguments.lib, cells=[item for item in arguments.cells.split(",") if item], view=arguments.view, full=arguments.full,
                   raw_dir=os.path.abspath(arguments.raw_dir) if arguments.raw_dir else "", raw_only=arguments.raw_only)
    if request["raw_dir"] and not os.path.isdir(request["raw_dir"]):
        os.makedirs(request["raw_dir"])
    if arguments.minutes <= 0:
        exporter = Exporter(arguments.cds_lib, arguments.define, arguments.cadence_env, tempfile.mkdtemp(prefix="run-", dir=directory))
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))  # through the `finally` below
        watch(Users(request["users"]), exporter, [], [True])
        try:
            return finish(arguments, exporter.export(request, say))
        finally:
            exporter.close()
            shutil.rmtree(exporter.directory, ignore_errors=True)
    if request["raw_dir"]:
        request["full"] = True
    answer = ask_or_start(arguments, directory, arguments.minutes, request, say)
    status = finish(arguments, answer)
    if not quiet and not status:
        if arguments.raw_dir:
            print("Raw TSV: %s" % arguments.raw_dir)
        print("Virtuoso stays ready for %g minutes (one license); `tools/export_layouts.sh --stop` ends it now." % arguments.minutes)
    while arguments.watch and not status:
        time.sleep(0.5)
        answer = ask_or_start(arguments, directory, arguments.minutes, dict(request, full=False), None)
        if answer.get("error") or any(item["state"] != "same" for item in answer.get("cells", [])):
            finish(arguments, answer)  # a cell that cannot be read now may be complete in a moment
    return status


def finish(arguments, answer):
    """Prints the answer; the exit status."""
    if arguments.json:
        print(json.dumps(answer))
        return 2 if answer.get("error") else 0
    if answer.get("error"):
        raise SessionError(answer["error"])
    if answer.get("missing"):
        print("MISSING %s" % " ".join(answer["missing"]))
        return 3
    for result in answer.get("cells", []):
        # A push repeats itself every few seconds; what is remarkable about the layout is said once.
        for text in converter.entry_notes(result["entry"]) if result["state"] == "new" or (result["state"], arguments.action) == ("changed", "export") else ():
            print("%s: %s" % (result["key"], text))
        print(describe(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
