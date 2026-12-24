#!/usr/bin/env python3
"""Repeatable performance probes for the native client and its Python engine.

Entirely synthetic: `generate` writes a tiled schema-v2 layout (rectangles, concave
polygons, octagons, paths, vias, a power grid, pins and hierarchy) of any size, and
the other commands time one stage each and print one JSON line per run, so results
from two checkouts can be compared side by side.

    python3 tools/bench_native.py generate --shapes 120000 --output big.json
    python3 tools/bench_native.py compile --source big.json --cache-root /tmp/c
    python3 tools/bench_native.py gl --source big.json --cache-root /tmp/c   # needs DISPLAY
    python3 tools/bench_native.py trace --source big.json --seed small
    python3 tools/bench_native.py embed --polygons 2000                       # needs DISPLAY

`--root DIR` measures the checkout in DIR instead of this one (A/B against a baseline).
Without a GPU the GL numbers are software-rendering numbers; compare draw calls and
CPU-side times rather than frame rates.
"""
from __future__ import print_function

import argparse
import json
import math
import os
import platform
import resource
import shutil
import statistics
import subprocess
import sys
import tempfile
import time


HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ROOT = os.path.dirname(HERE)
TILE = 20.0


# ----------------------------------------------------------------------------------------------
# Synthetic layout


LAYERS = [
    ('OD', 'active', 0.10, None, None),
    ('POLY', 'poly', 0.20, None, None),
    ('CT', 'contact', 0.20, 'POLY', 'M1'),
    ('M1', 'metal', 0.20, None, None),
    ('V1', 'via', 0.20, 'M1', 'M2'),
    ('M2', 'metal', 0.20, None, None),
    ('V2', 'via', 0.20, 'M2', 'M3'),
    ('M3', 'metal', 0.25, None, None),
    ('V3', 'via', 0.25, 'M3', 'M4'),
    ('M4', 'metal', 0.25, None, None),
    ('V4', 'via', 0.30, 'M4', 'M5'),
    ('M5', 'metal', 0.40, None, None),
    ('V5', 'via', 0.40, 'M5', 'M6'),
    ('M6', 'metal', 0.90, None, None),
]
COLORS = ('#6d8f5a', '#b28bff', '#dddddd', '#e8ae46', '#cccccc', '#4aa3df', '#bbbbbb',
          '#d1495b', '#aaaaaa', '#66c2a5', '#999999', '#f4a259', '#888888', '#8ecae6')


def _layers():
    result = []
    bottom = 0.0
    for index, (name, kind, thickness, lower, upper) in enumerate(LAYERS):
        layer = {'index': index, 'name': name, 'kind': kind, 'routing': kind != 'active',
                 'defaultVisible': kind != 'active', 'thickness': thickness,
                 'zBottomUm': round(bottom, 6), 'zTopUm': round(bottom + thickness, 6),
                 'color': COLORS[index]}
        if lower:
            layer.update({'lowerLayer': lower, 'upperLayer': upper, 'connectivitySource': 'explicit'})
        if kind == 'metal':
            layer['metal'] = int(name[1:])
        result.append(layer)
        bottom += thickness
    return result


def _rect(layer, x0, y0, x1, y1, net=''):
    return ('rect', layer, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], net, None)


def _tile_template():
    """About 200 shapes in one 20 um tile, in tile-local coordinates."""
    shapes = []
    for i in range(16):                       # M1 rows, left half
        y = 0.5 + i * 1.2
        shapes.append(_rect('M1', 0.5, y - 0.1, 9.5, y + 0.1, 'a%d' % i))
    for j in range(16):                       # M2 columns
        x = 0.6 + j * 1.2
        shapes.append(_rect('M2', x - 0.1, 0.5, x + 0.1, 19.5, 'b%d' % j))
    for i in range(16):                       # V1 on M1/M2 crossings
        x, y = 0.6 + (i % 8) * 1.2, 0.5 + i * 1.2
        shapes.append(_rect('V1', x - 0.08, y - 0.08, x + 0.08, y + 0.08, 'a%d' % i))
    for i in range(12):                       # M3 rows, right half
        y = 1.0 + i * 1.5
        shapes.append(_rect('M3', 10.0, y - 0.12, 19.5, y + 0.12, 'c%d' % i))
    for j in range(12):                       # M4 columns, right half
        x = 10.9 + j * 0.7
        shapes.append(_rect('M4', x - 0.12, 0.5, x + 0.12, 19.5, 'd%d' % j))
    for i in range(12):                       # V2 on M2/M3 crossings
        x, y = 0.6 + (8 + i % 8) * 1.2, 1.0 + i * 1.5
        shapes.append(_rect('V2', x - 0.08, y - 0.08, x + 0.08, y + 0.08, 'c%d' % i))
    for j in range(8):                        # V3 on M3/M4 crossings
        x, y = 10.9 + j * 0.7, 1.0 + j * 1.5
        shapes.append(_rect('V3', x - 0.1, y - 0.1, x + 0.1, y + 0.1, 'd%d' % j))
    for j in range(16):                       # POLY fingers and contacts
        x = 0.3 + j * 0.6
        shapes.append(_rect('POLY', x - 0.05, 12.0, x + 0.05, 18.7, 'g%d' % j))
        shapes.append(_rect('CT', x - 0.05, 18.42, x + 0.05, 18.58, 'g%d' % j))
    for k in range(8):                        # active areas (non-routing)
        shapes.append(_rect('OD', 0.2 + k * 1.2, 11.0, 0.9 + k * 1.2, 11.8))
    for k in range(8):                        # concave L-shaped M1
        x, y = 10.5 + k * 1.1, 12.0
        shapes.append(('polygon', 'M1', [[x, y], [x + 0.8, y], [x + 0.8, y + 0.2], [x + 0.2, y + 0.2],
                                         [x + 0.2, y + 1.4], [x, y + 1.4]], 'l%d' % k, None))
    for k in range(4):                        # octagons on M3, left half
        cx, cy, r = 2.0 + k * 2.2, 6.0, 0.9
        points = [[round(cx + r * math.cos(math.pi / 8 + a * math.pi / 4), 6),
                   round(cy + r * math.sin(math.pi / 8 + a * math.pi / 4), 6)] for a in range(8)]
        shapes.append(('polygon', 'M3', points, 'o%d' % k, None))
    for k in range(6):                        # bent M2 paths
        x = 1.0 + k
        shapes.append(('path', 'M2', [[x, 1.0], [x, 5.0], [x + 2.0, 5.0]], 'p%d' % k, 0.15))
    for k in range(40):                       # small M1 islands
        x, y = 10.6 + (k % 10) * 0.85, 14.0 + (k // 10) * 1.2
        shapes.append(_rect('M1', x, y, x + 0.3, y + 0.3, 'i%d' % k))
    # Power grid: straps touch the neighbouring tiles, so VDD spans the whole layout.
    shapes.append(_rect('M5', 0.0, 9.5, TILE, 10.5, 'VDD'))
    shapes.append(_rect('M6', 9.5, 0.0, 10.5, TILE, 'VDD'))
    shapes.append(_rect('V5', 9.8, 9.8, 10.2, 10.2, 'VDD'))
    return shapes


def _shape_record(template, ox, oy, path, ordinal):
    kind, layer, points, net, width = template
    moved = [[round(x + ox, 6), round(y + oy, 6)] for x, y in points]
    xs = [p[0] for p in moved]
    ys = [p[1] for p in moved]
    record = {'id': ordinal, 'type': kind, 'layer': layer, 'purpose': 'drawing', 'hierPath': path,
              'net': net, 'bbox': {'min': [min(xs), min(ys)], 'max': [max(xs), max(ys)]},
              'points': moved}
    if width is not None:
        record['width'] = width
        half = width * 0.5
        record['bbox'] = {'min': [min(xs) - half, min(ys) - half], 'max': [max(xs) + half, max(ys) + half]}
    return record


def generate(shape_count, output):
    template = _tile_template()
    tiles = int(math.ceil(float(shape_count) / len(template)))
    columns = int(math.ceil(math.sqrt(tiles)))
    rows = int(math.ceil(float(tiles) / columns))
    top = 'BENCH'
    instances, pins, connections = [], [], []
    for row in range(rows):
        row_path = '%s/R%d' % (top, row)
        instances.append({'id': len(instances), 'hierPath': row_path, 'name': 'R%d' % row, 'parentPath': top,
                          'master': {'library': 'BENCH', 'cell': 'ROW', 'view': 'layout'},
                          'bbox': {'min': [0, row * TILE], 'max': [columns * TILE, (row + 1) * TILE]}})
    written = 0
    temporary = output + '.partial'
    with open(temporary, 'w') as handle:
        handle.write('{"schemaVersion":2,"units":"um","dbuPerMicron":1000,"library":"BENCH",'
                     '"cell":"%s","view":"layout",' % top)
        handle.write('"shapes":[')
        first = True
        for tile in range(tiles):
            row, column = divmod(tile, columns)
            ox, oy = column * TILE, row * TILE
            path = '%s/R%d/T%d' % (top, row, column)
            instances.append({'id': len(instances), 'hierPath': path, 'name': 'T%d' % column,
                              'parentPath': '%s/R%d' % (top, row),
                              'master': {'library': 'BENCH', 'cell': 'TILE', 'view': 'layout'},
                              'bbox': {'min': [ox, oy], 'max': [ox + TILE, oy + TILE]}})
            for template_shape in template:
                if written >= shape_count:
                    break
                handle.write(('' if first else ',') + json.dumps(
                    _shape_record(template_shape, ox, oy, path, written), separators=(',', ':')))
                first = False
                written += 1
            pins.append({'id': len(pins), 'name': 'S', 'terminal': 'S', 'net': 'b3', 'layer': 'M2',
                         'purpose': 'pin', 'hierPath': path,
                         'worldBBox': {'min': [ox + 4.1, oy + 0.5], 'max': [ox + 4.3, oy + 0.9]},
                         'points': [[ox + 4.1, oy + 0.5], [ox + 4.3, oy + 0.5], [ox + 4.3, oy + 0.9], [ox + 4.1, oy + 0.9]]})
            connections.append({'id': len(connections), 'parentPath': '%s/R%d' % (top, row), 'parentNet': 'VDD',
                                'occurrencePath': path, 'terminal': 'VDD', 'childFormalNet': 'VDD'})
        handle.write('],')
        for row in range(rows):
            connections.append({'id': len(connections), 'parentPath': top, 'parentNet': 'VDD',
                                'occurrencePath': '%s/R%d' % (top, row), 'terminal': 'VDD', 'childFormalNet': 'VDD'})
        pins.append({'id': len(pins), 'name': 'VDD', 'terminal': 'VDD', 'net': 'VDD', 'layer': 'M6',
                     'purpose': 'pin', 'hierPath': top,
                     'worldBBox': {'min': [9.5, 0.0], 'max': [10.5, 1.0]},
                     'points': [[9.5, 0.0], [10.5, 0.0], [10.5, 1.0], [9.5, 1.0]]})
        tail = {
            'bbox': {'min': [0, 0], 'max': [columns * TILE, rows * TILE]},
            'technology': {'profile': 'generic', 'source': 'synthetic benchmark', 'approximate': True},
            'layers': _layers(), 'instances': instances, 'pins': pins, 'connections': connections,
            'deviceScopes': {}, 'deviceMetadataComplete': True,
            'exportStatus': {'complete': True, 'truncated': False},
            'shapeCount': written, 'instanceCount': len(instances), 'pinCount': len(pins),
            'connectionCount': len(connections),
        }
        handle.write(json.dumps(tail, separators=(',', ':'))[1:])
    os.rename(temporary, output)
    return {'shapes': written, 'tiles': tiles, 'instances': len(instances), 'pins': len(pins),
            'bytes': os.path.getsize(output)}


# ----------------------------------------------------------------------------------------------
# Helpers


def _use_root(root):
    root = os.path.realpath(root or DEFAULT_ROOT)
    if root in sys.path:
        sys.path.remove(root)
    sys.path.insert(0, root)
    return root


def _peak_rss_mib():
    # Linux reports KiB.
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024.0


def _load_average():
    try:
        return os.getloadavg()[0]
    except OSError:
        return None


def _emit(record, args):
    record.setdefault('host', {'python': platform.python_version(), 'load1': _load_average()})
    line = json.dumps(record, sort_keys=True)
    print(line)
    if getattr(args, 'append', None):
        with open(args.append, 'a') as handle:
            handle.write(line + '\n')


def _median(values):
    return statistics.median(values) if values else None


# ----------------------------------------------------------------------------------------------
# compile: cold compile in a fresh process, warm lookup, cache load


def _compile_child(args):
    root = _use_root(args.root)
    from native.cache import CacheManager, cache_fingerprint
    from native import compiler
    cache_root = tempfile.mkdtemp(prefix='bench-cache-', dir=args.cache_root)
    try:
        started = time.perf_counter()
        fingerprint = cache_fingerprint(args.source)
        fingerprint_seconds = time.perf_counter() - started
        target = os.path.join(cache_root, fingerprint)
        # The worker entry point is what the application runs (in its own process).
        from native import compiler_worker
        started, cpu_started = time.perf_counter(), time.process_time()
        status = compiler_worker.main(['--source', args.source, '--target', target, '--fingerprint', fingerprint])
        compile_seconds = time.perf_counter() - started
        compile_cpu = time.process_time() - cpu_started
        if status:
            raise RuntimeError('compile failed with status %s' % status)
        peak = _peak_rss_mib()
        manager = CacheManager(root=cache_root)
        started = time.perf_counter()
        job = manager.start_compile(args.source)
        compiled = manager.finish_compile(job)
        warm_seconds = time.perf_counter() - started
        started = time.perf_counter()
        compiled = manager.load(fingerprint)
        load_seconds = time.perf_counter() - started
        size = manager._directory_size(target)
        arrays = dict((name, int(array.shape[0])) for name, array in compiled.arrays.items())
        return {'stage': 'compile', 'root': root, 'compilerVersion': compiler.COMPILER_VERSION,
                'fingerprintSeconds': fingerprint_seconds, 'compileSeconds': compile_seconds,
                'compileCpuSeconds': compile_cpu,
                'peakRssMiB': peak, 'warmLookupSeconds': warm_seconds, 'cacheLoadSeconds': load_seconds,
                'cacheBytes': size, 'rows': arrays}
    finally:
        shutil.rmtree(cache_root, ignore_errors=True)


def command_compile(args):
    os.makedirs(args.cache_root, exist_ok=True)
    for run in range(args.runs):
        command = [sys.executable, os.path.abspath(__file__), '_compile-child', '--source', args.source,
                   '--cache-root', args.cache_root, '--root', args.root or DEFAULT_ROOT]
        output = subprocess.check_output(command)
        record = json.loads(output.decode('utf-8').strip().splitlines()[-1])
        record.update({'run': run, 'source': os.path.basename(args.source), 'label': args.label})
        _emit(record, args)


# ----------------------------------------------------------------------------------------------
# gl: upload, frames, selection (needs DISPLAY)


class _Counter(object):
    def __init__(self, module, names):
        self.module = module
        self.saved = {}
        self.counts = dict((name, 0) for name in names)
        for name in names:
            original = getattr(module, name)
            self.saved[name] = original
            setattr(module, name, self._wrap(name, original))

    def _wrap(self, name, original):
        def counted(*values, **keywords):
            self.counts[name] += 1
            return original(*values, **keywords)
        return counted

    def reset(self):
        for name in self.counts:
            self.counts[name] = 0

    def snapshot(self):
        return dict(self.counts)

    def restore(self):
        for name, original in self.saved.items():
            setattr(self.module, name, original)


def _compiled_for(args):
    from native.cache import CacheManager
    manager = CacheManager(root=os.path.join(args.cache_root, 'gl-' + os.path.basename(args.root or DEFAULT_ROOT)),
                           maximum_mib=100000)
    job = manager.start_compile(args.source)
    return manager.finish_compile(job)


def _pump(root, condition, timeout=600.0):
    started = time.perf_counter()
    while not condition():
        root.update()
        if time.perf_counter() - started > timeout:
            raise RuntimeError('timed out')
    return time.perf_counter() - started


def _time_frames(view, GL, counters, repeats):
    submit, total = [], []
    calls = {}
    for _ in range(repeats):
        for counter in counters:
            counter.reset()
        view.tkMakeCurrent()
        started = time.perf_counter()
        view.redraw()
        submitted = time.perf_counter()
        GL.glFinish()
        finished = time.perf_counter()
        submit.append(submitted - started)
        total.append(finished - started)
        calls = {}
        for counter in counters:
            calls.update(counter.snapshot())
    calls['drawCalls'] = sum(calls.get(name, 0) for name in ('glDrawArrays', 'glMultiDrawArrays', '_draw_instanced'))
    return {'submitSeconds': _median(submit), 'totalSeconds': _median(total), 'calls': calls}


def command_gl(args):
    root_dir = _use_root(args.root)
    from native import embed
    embed.prepare_runtime()
    import tkinter
    from OpenGL import GL
    from native.gl_view import LayoutGLView
    compiled = _compiled_for(args)
    counter = _Counter(GL, ['glDrawArrays', 'glMultiDrawArrays', 'glBufferData', 'glBufferSubData',
                            'glUniform3f', 'glUniform1f', 'glVertexAttribPointer'])
    for run in range(args.runs):
        root = tkinter.Tk()
        root.geometry('%dx%d' % (args.width, args.height))
        view = LayoutGLView(root, width=args.width, height=args.height)
        view.pack(fill='both', expand=True)
        _pump(root, lambda: view._gl_ready, 60)
        counters = [counter, _Counter(view, ['_draw_instanced'])]
        view.request_redraw = lambda: None  # frames are timed explicitly below
        started = time.perf_counter()
        view.load_layout(compiled)
        load_seconds = time.perf_counter() - started
        started = time.perf_counter()
        _pump(root, lambda: view._upload_callback is None)
        upload_seconds = time.perf_counter() - started
        view.update_idletasks()

        static = _time_frames(view, GL, counters, args.frames)
        view.fast_mode = True
        motion = _time_frames(view, GL, counters, args.frames)
        view.fast_mode = False
        paths = [path for path in compiled.metadata.get('hierarchyPaths') or [] if path.count('/') == 2]
        timings = {}

        def timed(name, function):
            started = time.perf_counter()
            function()
            timings[name] = time.perf_counter() - started

        top = compiled.metadata.get('cell')
        timed('selectTile', lambda: view.select_hierarchy(paths[:1]))
        timed('selectTileFrame', lambda: _time_frames(view, GL, counters, 1))
        timed('selectTop', lambda: view.select_hierarchy([top]))
        selected_frame = _time_frames(view, GL, counters, args.frames)
        pins = [pin for pin in compiled.metadata.get('pins') or [] if pin.get('hierPath') == top]
        timed('selectPin', lambda: view.select_pin(pins[0] if pins else None))
        timed('clearSelection', lambda: view.select_hierarchy([]))
        timed('physicalHighlight', lambda: view.set_physical_trace(range(0, len(compiled.arrays['rect_shape_indices']), 7)))
        timed('clearPhysical', lambda: view.set_physical_trace(None))
        timed('paletteFrame', lambda: (view.set_palette('studio'), _time_frames(view, GL, counters, 1)))
        timed('layerToggleFrame', lambda: (view.set_layer_visibility(5, False), _time_frames(view, GL, counters, 1)))
        # Many visible pin figures: every tile's pins are in scope.
        view.set_palette('classic-dark-metal')
        view.set_layer_visibility(5, True)
        tile_paths = [path for path in compiled.metadata.get('hierarchyPaths') or [] if path.count('/') == 2]
        timed('pinScopeAll', lambda: view.set_pin_scope(tile_paths))
        pins_frame = _time_frames(view, GL, counters, args.frames)
        view.fast_mode = True
        pins_motion = []
        for step in range(args.frames):
            view.camera.orbit(3.0, 0.0)
            started = time.perf_counter()
            view.redraw()
            GL.glFinish()
            pins_motion.append(time.perf_counter() - started)
        view.fast_mode = False
        view.set_pin_scope(None)
        record = {'stage': 'gl', 'root': root_dir, 'run': run, 'label': args.label,
                  'source': os.path.basename(args.source), 'renderer': GL.glGetString(GL.GL_RENDERER).decode('ascii', 'replace'),
                  'loadLayoutSeconds': load_seconds, 'uploadSeconds': upload_seconds,
                  'staticFrame': static, 'motionFrame': motion, 'selectedFrame': selected_frame,
                  'interactions': timings, 'pinScopeFrame': pins_frame,
                  'pinScopeMotionSeconds': _median(pins_motion), 'peakRssMiB': _peak_rss_mib()}
        view.destroy()
        root.destroy()
        _emit(record, args)
    counter.restore()


# ----------------------------------------------------------------------------------------------
# trace: physical trace index build and traces from a small and a large seed


def command_trace(args):
    root_dir = _use_root(args.root)
    from native.physical_trace import PhysicalTraceIndex
    import ijson
    from native.compiler import _parse_metadata
    metadata = _parse_metadata(args.source, ijson)
    pins = metadata.get('pins') or []
    seeds = {'small': [pin for pin in pins if pin.get('name') == 'S'][:1],
             'large': [pin for pin in pins if pin.get('name') == 'VDD'][:1]}
    limits = {'maxShapes': args.max_shapes, 'maxSeconds': args.max_seconds, 'maxMemoryMiB': args.max_memory,
              'maxVertices': args.max_shapes * 20, 'maxIndexCells': args.max_shapes * 20,
              'maxCandidates': args.max_shapes * 40, 'maxGeometryChecks': args.max_shapes * 200,
              'maxResults': args.max_shapes}
    # Same collector handling as the trace worker of the measured checkout.
    from native import compiler
    paused = getattr(compiler, 'gc_paused', None)
    for run in range(args.runs):
        context = paused() if paused else _NullContext()
        with context:
            started, cpu_started = time.perf_counter(), time.process_time()
            index = PhysicalTraceIndex.from_layout(args.source, limits=limits)
            build_seconds = time.perf_counter() - started
            record = _trace_runs(index, args, seeds, limits, root_dir, run, build_seconds)
            record['buildCpuSeconds'] = time.process_time() - cpu_started - sum(
                item['seconds'] for item in record['traces'].values())
        _emit(record, args)


class _NullContext(object):
    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


def _trace_runs(index, args, seeds, limits, root_dir, run, build_seconds):
    record = {'stage': 'trace', 'root': root_dir, 'run': run, 'label': args.label,
              'source': os.path.basename(args.source), 'buildSeconds': build_seconds,
              'buildStatus': index.build_status, 'buildReason': index.build_reason,
              'indexedShapes': index.stats['indexedShapes'], 'traces': {}}
    for name in args.seed:
        started = time.perf_counter()
        result = index.trace(seeds[name], limits=limits)
        record['traces'][name] = {'seconds': time.perf_counter() - started, 'status': result['status'],
                                  'shapes': len(result['shapeIndices']),
                                  'candidateChecks': result['stats']['candidateChecks'],
                                  'geometryChecks': result['stats']['geometryChecks']}
    record['peakRssMiB'] = _peak_rss_mib()
    return record


# ----------------------------------------------------------------------------------------------
# embed: repeated set_scene on a generator-sized structure (needs DISPLAY)


def _spiral(turns, segments, width):
    polygons = []
    radius = 10.0
    for turn in range(turns):
        for segment in range(segments):
            a0 = 2 * math.pi * segment / segments
            a1 = 2 * math.pi * (segment + 1) / segments
            r = radius + turn * (width * 2.5)
            inner, outer = r, r + width
            points = [[inner * math.cos(a0), inner * math.sin(a0)], [outer * math.cos(a0), outer * math.sin(a0)],
                      [outer * math.cos(a1), outer * math.sin(a1)], [inner * math.cos(a1), inner * math.sin(a1)]]
            polygons.append({'layer': 'M%d' % (6 + turn % 2), 'points': points})
    return polygons


def command_embed(args):
    root_dir = _use_root(args.root)
    from native import embed
    embed.prepare_runtime()
    import tkinter
    from OpenGL import GL
    segments = max(8, args.polygons // 4)
    polygons = _spiral(4, segments, 2.0)
    vias = [{'cut_layer': 'V6', 'bbox': [[x, -1.0], [x + 0.5, -0.5]]} for x in range(0, args.vias)]
    pins = [{'name': 'P1', 'layer': 'M7', 'bbox': [[10, -1], [12, 1]]}]
    layers = embed.layer_stack(['M5', 'M6', 'M7'], vias=[('M6', 'M7', 'V6')])
    for run in range(args.runs):
        root = tkinter.Tk()
        root.geometry('900x700')
        preview = embed.Preview3D(root, debounce_ms=0)
        preview.pack(fill='both', expand=True)
        _pump(root, lambda: preview.view is not None and preview.view._gl_ready, 60)
        buffers_before = GL.glGenBuffers(1)
        scene_seconds, apply_seconds = [], []
        for step in range(args.steps):
            started = time.perf_counter()
            scene = embed.scene_from_geometry(polygons, pins=pins, vias=vias, layers=layers)
            scene_seconds.append(time.perf_counter() - started)
            started = time.perf_counter()
            preview.set_scene(scene, immediate=True)
            _pump(root, lambda: preview.view._upload_callback is None)
            apply_seconds.append(time.perf_counter() - started)
        buffers_after = GL.glGenBuffers(1)
        GL.glDeleteBuffers(2, [buffers_before, buffers_after])
        record = {'stage': 'embed', 'root': root_dir, 'run': run, 'label': args.label,
                  'polygons': len(polygons), 'vias': len(vias), 'steps': args.steps,
                  'sceneSeconds': _median(scene_seconds), 'setSceneSeconds': _median(apply_seconds),
                  'bufferNamesLeaked': int(buffers_after) - int(buffers_before) - 1,
                  'peakRssMiB': _peak_rss_mib()}
        preview.destroy()
        root.destroy()
        _emit(record, args)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    sub = parser.add_subparsers(dest='command')
    generator = sub.add_parser('generate')
    generator.add_argument('--shapes', type=int, required=True)
    generator.add_argument('--output', required=True)
    for name in ('compile', '_compile-child', 'gl', 'trace', 'embed'):
        command = sub.add_parser(name)
        command.add_argument('--root', default=DEFAULT_ROOT, help='checkout to measure')
        command.add_argument('--label', default='')
        command.add_argument('--runs', type=int, default=1)
        command.add_argument('--append', help='also append JSON lines to this file')
        if name != 'embed':
            command.add_argument('--source', required=True)
        if name in ('compile', '_compile-child', 'gl'):
            command.add_argument('--cache-root', default=os.path.join(tempfile.gettempdir(), 'vl3d-bench'))
        if name == 'gl':
            command.add_argument('--frames', type=int, default=5)
            command.add_argument('--width', type=int, default=1280)
            command.add_argument('--height', type=int, default=800)
        if name == 'trace':
            command.add_argument('--seed', action='append', choices=('small', 'large'))
            command.add_argument('--max-shapes', type=int, default=1200000)
            command.add_argument('--max-seconds', type=float, default=1800.0)
            command.add_argument('--max-memory', type=int, default=6000)
        if name == 'embed':
            command.add_argument('--polygons', type=int, default=400)
            command.add_argument('--vias', type=int, default=40)
            command.add_argument('--steps', type=int, default=10)
    args = parser.parse_args(argv)
    if args.command == 'generate':
        print(json.dumps(generate(args.shapes, args.output)))
    elif args.command == '_compile-child':
        print(json.dumps(_compile_child(args)))
    elif args.command == 'compile':
        command_compile(args)
    elif args.command == 'gl':
        command_gl(args)
    elif args.command == 'trace':
        if not args.seed:
            args.seed = ['small', 'large']
        command_trace(args)
    elif args.command == 'embed':
        command_embed(args)
    else:
        parser.print_help()
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
