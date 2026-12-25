#!/usr/bin/env node
// Repeatable browser-client benchmark for large layouts (works without a GPU: SwiftShader is fine).
//
//   node tools/bench_viewer.mjs --data-dir <dir with manifest.json> --layout LIB/CELL/layout \
//     [--root <repo> --label base] [--root <repo2> --label new] [--runs 3] [--out results.json]
//
// Every measurement starts its own server (`tools/server.mjs` from the given --root) and its own
// browser, so A/B runs of two checkouts alternate on the same machine with the same data. Metrics
// are taken from the outside (WebGL call counting, rAF/timer callback timing, long tasks, CDP heap)
// so they mean the same thing for any viewer revision; `window.__VL3D_PERF`, when present, adds the
// viewer's own load-phase split. `tools/make_stress_layout.py` writes suitable synthetic layouts.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function usage() {
  return `Usage: node tools/bench_viewer.mjs --data-dir <dir> --layout <lib/cell/view> [options]
  --root <repo>        Viewer checkout to serve (repeatable; default: this checkout)
  --label <name>       Label for the preceding --root (default: root basename)
  --layout <key>       Layout key from the manifest (repeatable)
  --runs <n>           Alternating repetitions (default 1)
  --out <file>         Append raw results as JSON lines
  --screenshots <dir>  Save a fitted-view and a net-selected screenshot per run
  --viewport WxH       Browser viewport (default 1280x800)
  --load-timeout <s>   Per-layout load timeout (default 900)
  --skip <list>        Comma list of phases to skip: motion,net,module,xray,layer,zscale,pick,focus
  --query <params>     Extra URL query for the following --root (e.g. viewOptions=off), repeatable per root
  --quality <value>    Set the viewer's #qualitySelect after loading (e.g. performance: no idle
                       supersampling; keeps software-rendered runs short without changing CPU work)
  --idle-timeout <s>   Wait for an idle frame after each action at most this long (default 600)
  --chromium <path>    Chromium executable (default: CHROMIUM_BIN or common install paths)`;
}

function parseArgs(argv) {
  const options = { roots: [], layouts: [], runs: 1, out: '', screenshots: '', viewport: { width: 1280, height: 800 },
    loadTimeout: 900, idleTimeout: 600, quality: '', skip: new Set(), chromium: '', dataDir: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => argv[++index];
    if (argument === '--data-dir') options.dataDir = resolve(next());
    else if (argument === '--root') options.roots.push({ root: resolve(next()), label: '' });
    else if (argument === '--label') {
      if (!options.roots.length) options.roots.push({ root: HERE, label: '' });
      options.roots.at(-1).label = next();
    } else if (argument === '--layout') options.layouts.push(next());
    else if (argument === '--runs') options.runs = Math.max(1, Number(next()) || 1);
    else if (argument === '--out') options.out = resolve(next());
    else if (argument === '--screenshots') options.screenshots = resolve(next());
    else if (argument === '--viewport') {
      const [width, height] = next().split('x').map(Number);
      options.viewport = { width, height };
    } else if (argument === '--load-timeout') options.loadTimeout = Number(next()) || 900;
    else if (argument === '--skip') for (const item of next().split(',')) options.skip.add(item.trim());
    else if (argument === '--chromium') options.chromium = next();
    else if (argument === '--quality') options.quality = next();
    else if (argument === '--query') { const last = options.roots.at(-1); if (last) last.query = next(); else options.query = next(); }
    else if (argument === '--idle-timeout') options.idleTimeout = Number(next()) || 600;
    else if (argument === '--help' || argument === '-h') { console.log(usage()); process.exit(0); }
    else throw new Error(`Unknown argument ${argument}\n${usage()}`);
  }
  if (!options.dataDir || !options.layouts.length) throw new Error(usage());
  if (!options.roots.length) options.roots.push({ root: HERE, label: '' });
  for (const entry of options.roots) entry.label ||= entry.root.split('/').filter(Boolean).at(-1);
  return options;
}

function chromiumExecutable(explicit) {
  return [explicit, process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].filter(Boolean)
    .find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round = (value, digits = 1) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : value);

async function startServer(root, dataDir, stateDir) {
  const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1',
    '--port', '0', '--data-dir', dataDir, '--state-dir', stateDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (value) => { output += value; });
  child.stderr.on('data', (value) => { output += value; });
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) return { child, port: JSON.parse(line.slice(11)).port };
    if (child.exitCode !== null) throw new Error(`server exited: ${output}`);
    await pause(25);
  }
  child.kill();
  throw new Error(`server did not start: ${output}`);
}

// Installed before any page script: counts WebGL objects/draws and times every rAF/timer callback.
function instrumentPage() {
  const bench = { frames: [], timers: [], slow: [], longTasks: [], json: [], record: false, draws: 0,
    live: { buffers: 0, textures: 0, programs: 0, vaos: 0 }, bufferBytes: 0 };
  window.__BENCH = bench;
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) bench.longTasks.push({ start: entry.startTime, duration: entry.duration });
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  const nativeRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => nativeRaf((time) => {
    const started = performance.now();
    try { return callback(time); } finally {
      const ms = performance.now() - started;
      if (bench.record) bench.frames.push({ at: started, ms });
      if (ms > 30 && bench.slow.length < 200) bench.slow.push({ at: started, ms, kind: 'raf' });
    }
  });
  // Active event listeners on live targets (window, document, connected nodes) by type; listeners released by
  // removeEventListener or an AbortSignal are dropped, listeners of removed DOM nodes do not count.
  const listenerEntries = new Set();
  const listenerKeys = new WeakMap();
  const nativeAdd = EventTarget.prototype.addEventListener;
  const nativeRemove = EventTarget.prototype.removeEventListener;
  const captureOf = (options) => (typeof options === 'boolean' ? options : Boolean(options?.capture));
  const liveTarget = (target) => target === window || target === document || (target instanceof Node && target.isConnected);
  Object.defineProperty(bench, 'listeners', { enumerable: true, get() {
    const counts = {};
    for (const entry of listenerEntries) { const target = entry.target.deref(); if (target && liveTarget(target)) counts[entry.type] = (counts[entry.type] || 0) + 1; }
    return counts;
  } });
  EventTarget.prototype.addEventListener = function addEventListener(type, listener, options) {
    if (listener && !options?.signal?.aborted && !(this instanceof AbortSignal)) {
      let perTarget = listenerKeys.get(this);
      if (!perTarget) { perTarget = new Map(); listenerKeys.set(this, perTarget); }
      let map = perTarget.get(listener);
      if (!map) { map = new Map(); perTarget.set(listener, map); }
      const key = `${type}|${captureOf(options)}`;
      if (!map.has(key)) {
        const entry = { target: new WeakRef(this), type };
        map.set(key, entry); listenerEntries.add(entry);
        options?.signal?.addEventListener?.('abort', () => { listenerEntries.delete(entry); map.delete(key); }, { once: true });
      }
    }
    return nativeAdd.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function removeEventListener(type, listener, options) {
    const map = listenerKeys.get(this)?.get(listener);
    const key = `${type}|${captureOf(options)}`;
    if (map?.has(key)) { listenerEntries.delete(map.get(key)); map.delete(key); }
    return nativeRemove.call(this, type, listener, options);
  };
  const nativeTimeout = window.setTimeout.bind(window);
  window.setTimeout = (callback, delay, ...rest) => nativeTimeout((...args) => {
    const started = performance.now();
    try { return typeof callback === 'function' ? callback(...args) : undefined; } finally {
      const ms = performance.now() - started;
      if (bench.record && ms > 0.05) bench.timers.push({ at: started, ms });
      if (ms > 30 && bench.slow.length < 200) bench.slow.push({ at: started, ms, kind: 'timeout' });
    }
  }, delay, ...rest);
  const nativeJson = Response.prototype.json;
  Response.prototype.json = async function json() {
    const started = performance.now();
    const text = await this.text();
    const textAt = performance.now();
    const value = JSON.parse(text);
    bench.json.push({ url: this.url, bytes: text.length, bodyMs: textAt - started, parseMs: performance.now() - textAt });
    return value;
  };
  void nativeJson;
  const proto = window.WebGL2RenderingContext?.prototype;
  if (!proto) return;
  const sizes = new WeakMap();
  const bound = new Map();
  const wrap = (name, after) => {
    const original = proto[name];
    proto[name] = function wrapped(...args) { const result = original.apply(this, args); after(args, result); return result; };
  };
  wrap('createBuffer', () => { bench.live.buffers += 1; });
  wrap('deleteBuffer', ([buffer]) => { if (buffer) { bench.live.buffers -= 1; bench.bufferBytes -= sizes.get(buffer) || 0; sizes.delete(buffer); } });
  wrap('bindBuffer', ([target, buffer]) => { bound.set(target, buffer); });
  wrap('bufferData', ([target, data]) => {
    const buffer = bound.get(target);
    if (!buffer) return;
    const bytes = typeof data === 'number' ? data : (data?.byteLength || 0);
    bench.bufferBytes += bytes - (sizes.get(buffer) || 0);
    sizes.set(buffer, bytes);
  });
  wrap('createTexture', () => { bench.live.textures += 1; });
  wrap('deleteTexture', ([texture]) => { if (texture) bench.live.textures -= 1; });
  wrap('createProgram', () => { bench.live.programs += 1; });
  wrap('deleteProgram', ([program]) => { if (program) bench.live.programs -= 1; });
  wrap('createVertexArray', () => { bench.live.vaos += 1; });
  wrap('deleteVertexArray', ([vao]) => { if (vao) bench.live.vaos -= 1; });
  for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
    wrap(name, () => { bench.draws += 1; });
  }
}

let idleTimeoutMs = 600000;
async function waitIdle(page, serial, timeout = idleTimeoutMs) {
  await page.waitForFunction((last) => window.__VL3D_STATE?.renderSerial > last
    && window.__VL3D_STATE?.idleRender === true && window.__VL3D_STATE?.fastMode === false
    && window.__VL3D_STATE?.layerAdjusting !== true, serial, { timeout, polling: 50 });
  // Let delayed full-mode restores and their render land.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 30))));
}

const state = (page) => page.evaluate(() => window.__VL3D_STATE);

async function recorded(page, action, settle = 'idle') {
  const before = await state(page);
  await page.evaluate(() => { window.__BENCH.frames = []; window.__BENCH.timers = []; window.__BENCH.record = true; });
  const syncMs = await action();
  if (settle === 'idle') await waitIdle(page, before.renderSerial);
  else await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const trace = await page.evaluate(() => {
    window.__BENCH.record = false;
    return { frames: window.__BENCH.frames.map((f) => f.ms), timers: window.__BENCH.timers.map((t) => t.ms) };
  });
  const after = await state(page);
  const busy = [...trace.frames, ...trace.timers];
  return { syncMs, maxCallbackMs: busy.length ? Math.max(...busy) : 0, sumCallbackMs: busy.reduce((a, b) => a + b, 0),
    frameMs: trace.frames, drawCalls: after.drawCalls, triangles: after.triangles, colorMs: after.colorMs };
}

async function heapUsed(client) {
  await client.send('HeapProfiler.collectGarbage');
  const metrics = await client.send('Performance.getMetrics');
  const value = (name) => metrics.metrics.find((metric) => metric.name === name)?.value;
  return { jsHeapMB: round(value('JSHeapUsedSize') / 1048576), nodes: value('Nodes') };
}

async function measure(entry, layoutKey, options, browserPath, run) {
  const [library, cell, view = 'layout'] = layoutKey.split('/');
  const temp = mkdtempSync(join(tmpdir(), 'vl3d-bench-'));
  const server = await startServer(entry.root, options.dataDir, join(temp, 'state'));
  const browser = await chromium.launch({ executablePath: browserPath, headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-precise-memory-info', '--ignore-gpu-blocklist',
      '--js-flags=--max-old-space-size=6144'] });
  const result = { label: entry.label, root: entry.root, layout: layoutKey, run, startedAt: new Date().toISOString(),
    loadavg: loadavg().map((value) => round(value, 2)) };
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: options.viewport });
    await context.addInitScript(instrumentPage);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('crash', () => errors.push('page crashed'));
    const client = await context.newCDPSession(page);
    await client.send('Performance.enable');
    const extraQuery = entry.query || options.query || '';
    const url = `http://127.0.0.1:${server.port}/?library=${encodeURIComponent(library)}&cell=${encodeURIComponent(cell)}&view=${encodeURIComponent(view)}${extraQuery ? `&${extraQuery}` : ''}`;
    const navigationStarted = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((name) => (window.__VL3D_STATE?.cell === name && window.__VL3D_STATE?.idleRender === true)
      || window.__VL3D_MODULE_FAILED, cell, { timeout: options.loadTimeout * 1000, polling: 100 });
    await waitIdle(page, 0);
    result.loadWallMs = Date.now() - navigationStarted;
    const loaded = await page.evaluate(() => ({
      state: window.__VL3D_STATE, failed: window.__VL3D_FAILURE_MESSAGE || '', perf: window.__VL3D_PERF?.load || null,
      json: window.__BENCH.json, listeners: { ...window.__BENCH.listeners }, longTasks: window.__BENCH.longTasks, slow: window.__BENCH.slow, live: { ...window.__BENCH.live },
      bufferMB: window.__BENCH.bufferBytes / 1048576,
      resource: performance.getEntriesByType('resource').filter((item) => /\/data\//.test(item.name) && !/manifest/.test(item.name))
        .map((item) => ({ name: item.name, fetchMs: item.responseEnd - item.startTime, bytes: item.encodedBodySize })),
    }));
    if (loaded.failed) throw new Error(loaded.failed);
    const s = loaded.state;
    const layoutJson = loaded.json.filter((item) => /\/data\//.test(item.url) && !/manifest/.test(item.url)).at(-1);
    const layoutFetch = loaded.resource.at(-1);
    const longest = loaded.longTasks.reduce((maximum, task) => Math.max(maximum, task.duration), 0);
    Object.assign(result, {
      shapes: s.totalShapes, shapeRecords: s.shapeMeshes, connectorRecords: s.connectorMeshes,
      loadMs: round(s.loadMs), buildMs: round(s.buildMs), fetchMs: round(layoutFetch?.fetchMs),
      // Fetch + parse as one figure: page-side resource/JSON timings do not see a worker reader.
      readMs: round(loaded.perf?.readMs ?? ((layoutFetch?.fetchMs || 0) + (layoutJson?.parseMs || 0))),
      jsonBodyMs: round(layoutJson?.bodyMs), jsonParseMs: round(layoutJson?.parseMs), phases: loaded.perf,
      longestTaskMs: round(longest), longTasksOver200: loaded.longTasks.filter((task) => task.duration > 200).length,
      longTasks: loaded.longTasks.filter((task) => task.duration > 100).map((task) => [round(task.start), round(task.duration)]),
      slowCallbacks: loaded.slow.map((item) => [item.kind, round(item.at), round(item.ms)]),
      firstFrameMs: round(Math.max(0, ...loaded.slow.filter((item) => item.kind === 'raf').map((item) => item.ms))),
      drawCalls: s.drawCalls, triangles: s.triangles, glBuffers: loaded.live.buffers, glTextures: loaded.live.textures,
      glPrograms: loaded.live.programs, glVaos: loaded.live.vaos, glBufferMB: round(loaded.bufferMB),
      viaMerge: s.viaMerge, visibleRecords: s.visibleRecords,
      listenersAfterLoad: Object.values(loaded.listeners || {}).reduce((sum, count) => sum + count, 0),
    });
    Object.assign(result, await heapUsed(client));
    if (options.quality) {
      const before = await state(page);
      await page.evaluate((value) => {
        const select = document.querySelector('#qualitySelect');
        if (select) { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }
      }, options.quality);
      await waitIdle(page, before.renderSerial);
    }
    if (options.screenshots) {
      mkdirSync(options.screenshots, { recursive: true });
      await page.screenshot({ path: join(options.screenshots, `${entry.label}-${cell}-r${run}-fit.png`) });
    }
    // Full-quality still frames: a keyboard pan re-renders at rest without entering motion preview.
    const still = [];
    for (let index = 0; index < 6; index += 1) {
      const code = index % 2 ? 'KeyX' : 'KeyX';
      const shift = index % 2 === 1;
      still.push(await recorded(page, () => page.evaluate(({ code, shift }) => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code, shiftKey: shift, bubbles: true }));
        return 0;
      }, { code, shift }), 'frame'));
    }
    result.stillFrameMs = round(median(still.map((item) => Math.max(0, ...item.frameMs))), 2);
    const canvasBox = await page.locator('#scene').boundingBox();
    const cx = canvasBox.x + canvasBox.width / 2;
    const cy = canvasBox.y + canvasBox.height / 2;
    if (!options.skip.has('motion')) {
      const before = await state(page);
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      const steps = 16;
      const stepMax = [];
      let motionState = null;
      for (let index = 1; index <= steps; index += 1) {
        await page.evaluate(() => { window.__BENCH.frames = []; window.__BENCH.timers = []; window.__BENCH.record = true; });
        await page.mouse.move(cx + index * 6, cy + index * 2);
        // pointermove -> input rAF -> render rAF: wait for both, then take the busiest callback.
        motionState = await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => {
          window.__BENCH.record = false;
          done({ max: Math.max(0, ...window.__BENCH.frames.map((f) => f.ms)), state: window.__VL3D_STATE });
        }, 0)))));
        stepMax.push(motionState.max);
      }
      await page.evaluate(() => { window.__BENCH.frames = []; window.__BENCH.timers = []; window.__BENCH.record = true; });
      await page.mouse.up();
      await waitIdle(page, before.renderSerial);
      const restore = await page.evaluate(() => { window.__BENCH.record = false; return [...window.__BENCH.timers, ...window.__BENCH.frames].map((t) => t.ms); });
      result.motionFirstFrameMs = round(stepMax[0], 2);
      result.motionFrameMs = round(median(stepMax.slice(1)), 2);
      result.motionMaxFrameMs = round(Math.max(0, ...stepMax), 2);
      result.motionDrawCalls = motionState.state.drawCalls;
      result.motionTriangles = motionState.state.triangles;
      result.motionRestoreMs = round(Math.max(0, ...restore), 2);
    }
    if (!options.skip.has('net')) {
      const net = await recorded(page, () => page.evaluate(() => {
        const button = document.querySelector('#netList .net-row');
        const started = performance.now();
        button?.click();
        return performance.now() - started;
      }));
      result.netSelectMs = round(net.syncMs, 2);
      result.netSelectColorMs = round(net.colorMs, 2);
      result.netSelectNextFrameMs = round(Math.max(0, ...net.frameMs), 2);
      result.netSelectedNets = (await state(page)).selectedNets;
      if (options.screenshots) await page.screenshot({ path: join(options.screenshots, `${entry.label}-${cell}-r${run}-net.png`) });
      if (!options.skip.has('xray')) {
        const xray = await recorded(page, () => page.evaluate(() => {
          const toggle = document.querySelector('#xrayToggle');
          const started = performance.now();
          toggle.checked = !toggle.checked;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
          return performance.now() - started;
        }));
        result.xrayOnMs = round(xray.syncMs, 2);
        const back = await recorded(page, () => page.evaluate(() => {
          const toggle = document.querySelector('#xrayToggle');
          const started = performance.now();
          toggle.checked = !toggle.checked;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
          return performance.now() - started;
        }));
        result.xrayOffMs = round(back.syncMs, 2);
      }
      const clear = await recorded(page, () => page.evaluate(() => {
        const started = performance.now();
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
        return performance.now() - started;
      }));
      result.clearSelectionMs = round(clear.syncMs, 2);
    }
    if (!options.skip.has('module')) {
      const module = await recorded(page, () => page.evaluate(() => {
        const rows = [...document.querySelectorAll('.hierarchy-row:not(.root-row) .hierarchy-item')];
        const button = rows[Math.min(1, rows.length - 1)];
        const started = performance.now();
        button?.click();
        return performance.now() - started;
      }));
      result.moduleSelectMs = round(module.syncMs, 2);
      await recorded(page, () => page.evaluate(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', bubbles: true }));
        return 0;
      }));
    }
    if (!options.skip.has('focus')) {
      // Recolouring a few hundred shapes in the middle of the view on a resting camera: wall clock
      // including the rasteriser (a read-back waits for it), and the same change as a full frame.
      Object.assign(result, await page.evaluate(async () => {
        const api = window.VL3D, views = window.__VL3D_VIEW_OPTIONS;
        if (!api?.overlay?.shapeScalars) return {};
        const gl = document.querySelector('#scene').getContext('webgl2'), pixel = new Uint8Array(4);
        const shapes = api.layout.viewData().shapes, { minX, minY, maxX, maxY } = api.layout.info().bounds;
        const distance = (shape) => Math.hypot(shape.bbox.min[0] - (minX + maxX) / 2, shape.bbox.min[1] - (minY + maxY) / 2);
        const indices = shapes.map((shape, index) => [index, distance(shape)]).sort((a, b) => a[1] - b[1]).slice(0, 500).map((item) => item[0]);
        const update = (phase) => new Promise((done) => {
          const started = performance.now();
          api.overlay.shapeScalars('bench', { indices, values: indices.map((_, i) => Math.sin(i + phase)) }, { min: -1, max: 1 });
          requestAnimationFrame(() => { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); done(performance.now() - started); });
        });
        const middle = (list) => list.sort((a, b) => a - b)[list.length >> 1];
        const series = async () => { await update(0); const times = []; for (let i = 1; i <= 5; i += 1) times.push(await update(i)); return middle(times); };
        const out = { focusShapes: indices.length, focusUpdateMs: await series(), focusPath: window.__VL3D_PERF?.frame?.path || 'direct' };
        const option = views?.list?.().find((entry) => entry.id === 'render.base-cache');
        if (option) { views.set(option.id, 'off'); out.focusFullFrameMs = await series(); views.set(option.id, option.value); } else out.focusFullFrameMs = out.focusUpdateMs;
        api.overlay.clearShapes('bench');
        for (const key of ['focusUpdateMs', 'focusFullFrameMs']) out[key] = Math.round(out[key] * 10) / 10;
        return out;
      }));
      await waitIdle(page, 0);
    }
    if (!options.skip.has('pick')) {
      const pick = await page.evaluate(({ width, height, left, top }) => {
        if (typeof window.__VL3D_PICK !== 'function') return null;
        const times = [];
        let hits = 0;
        for (let index = 0; index < 40; index += 1) {
          const x = left + width * (0.2 + 0.6 * ((index * 37) % 40) / 40);
          const y = top + height * (0.2 + 0.6 * ((index * 11) % 40) / 40);
          const started = performance.now();
          const hit = window.__VL3D_PICK(x, y);
          times.push(performance.now() - started);
          if (hit) hits += 1;
        }
        times.sort((a, b) => a - b);
        return { median: times[20], max: times.at(-1), hits };
      }, { width: canvasBox.width, height: canvasBox.height, left: canvasBox.x, top: canvasBox.y });
      result.pickMs = pick ? round(pick.median, 3) : null;
      result.pickMaxMs = pick ? round(pick.max, 3) : null;
      result.pickHits = pick ? pick.hits : null;
      const hover = await recorded(page, async () => {
        await page.mouse.move(cx + 3, cy + 3);
        return 0;
      }, 'frame');
      result.hoverMs = round(Math.max(0, ...hover.frameMs), 3);
    }
    if (!options.skip.has('layer')) {
      const layerName = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#layerList .layer-row')];
        // The busiest visible connector layer is the worst case for a visibility toggle.
        const pick = rows.find((row) => /^(V1|CT|VIA1)$/i.test(row.dataset.layer || '')) || rows[0];
        return pick?.dataset.layer || '';
      });
      const toggle = async () => recorded(page, () => page.evaluate((name) => {
        const input = document.querySelector(`#layerList .layer-row[data-layer="${name}"] input`);
        const started = performance.now();
        input.checked = !input.checked;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return performance.now() - started;
      }, layerName));
      const off = await toggle();
      const on = await toggle();
      result.layerToggleLayer = layerName;
      result.layerToggleMs = round(Math.max(off.syncMs, on.syncMs), 2);
      result.layerToggleFrameMs = round(Math.max(...off.frameMs, ...on.frameMs, 0), 2);
    }
    if (!options.skip.has('zscale')) {
      const before = await state(page);
      await page.evaluate(() => { window.__BENCH.frames = []; window.__BENCH.timers = []; window.__BENCH.record = true; });
      const inputs = [];
      for (let index = 1; index <= 8; index += 1) {
        inputs.push(await page.evaluate((step) => {
          const slider = document.querySelector('#zScale');
          const started = performance.now();
          slider.value = String(Number(slider.min || 0.05) + step * 0.05);
          slider.dispatchEvent(new Event('input', { bubbles: true }));
          const ms = performance.now() - started;
          return new Promise((done) => requestAnimationFrame(() => setTimeout(() => done(ms), 0)));
        }, index));
      }
      const commitMs = await page.evaluate(() => {
        const slider = document.querySelector('#zScale');
        const started = performance.now();
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        return performance.now() - started;
      });
      await waitIdle(page, before.renderSerial);
      const trace = await page.evaluate(() => { window.__BENCH.record = false; return window.__BENCH.frames.map((f) => f.ms); });
      result.zScaleInputMs = round(median(inputs), 2);
      result.zScaleFrameMs = round(median(trace.filter((ms) => ms > 0.02)), 2);
      result.zScaleCommitMs = round(commitMs, 2);
    }
    Object.assign(result, Object.fromEntries(Object.entries(await heapUsed(client)).map(([key, value]) => [`${key}End`, value])));
    const listeners = await page.evaluate(() => ({ ...window.__BENCH.listeners }));
    result.listenersEnd = Object.values(listeners).reduce((sum, count) => sum + count, 0);
    result.listenersByType = listeners;
  } catch (error) {
    result.error = String(error?.message || error).split('\n')[0];
  } finally {
    result.pageErrors = errors.slice(0, 5);
    await browser.close().catch(() => {});
    server.child.kill();
    rmSync(temp, { recursive: true, force: true });
  }
  return result;
}

const SUMMARY_KEYS = ['loadMs', 'readMs', 'fetchMs', 'jsonParseMs', 'buildMs', 'longestTaskMs', 'firstFrameMs', 'drawCalls', 'triangles', 'glBuffers',
  'glBufferMB', 'jsHeapMB', 'stillFrameMs', 'motionFrameMs', 'motionFirstFrameMs', 'motionDrawCalls', 'motionRestoreMs',
  'netSelectMs', 'xrayOnMs', 'clearSelectionMs', 'moduleSelectMs', 'focusUpdateMs', 'focusFullFrameMs', 'pickMs', 'hoverMs', 'layerToggleMs', 'zScaleInputMs',
  'zScaleFrameMs', 'zScaleCommitMs', 'listenersAfterLoad', 'listenersEnd'];

function summarize(results) {
  const groups = new Map();
  for (const result of results) {
    const key = `${result.layout} | ${result.label}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  const rows = [];
  for (const [key, items] of groups) {
    const row = { key, runs: items.length, errors: items.filter((item) => item.error).map((item) => item.error) };
    for (const metric of SUMMARY_KEYS) row[metric] = median(items.map((item) => item[metric]));
    rows.push(row);
  }
  return rows;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  idleTimeoutMs = options.idleTimeout * 1000;
  const browserPath = chromiumExecutable(options.chromium);
  if (!browserPath) throw new Error('No Chromium executable found (set CHROMIUM_BIN)');
  if (!existsSync(join(options.dataDir, 'manifest.json'))) throw new Error(`${options.dataDir} has no manifest.json`);
  const results = [];
  for (let run = 1; run <= options.runs; run += 1) {
    for (const layout of options.layouts) {
      // Alternate the order of checkouts between runs so drift does not favour one side.
      const order = run % 2 ? options.roots : [...options.roots].reverse();
      for (const entry of order) {
        const result = await measure(entry, layout, options, browserPath, run);
        results.push(result);
        process.stderr.write(`${JSON.stringify(result)}\n`);
        if (options.out) writeFileSync(options.out, `${JSON.stringify(result)}\n`, { flag: 'a' });
      }
    }
  }
  console.log(JSON.stringify(summarize(results), null, 1));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
