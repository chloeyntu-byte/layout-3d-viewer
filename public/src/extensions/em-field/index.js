// Built-in extension: passive-device recognition, skin-depth annotation and a
// magnetostatic field overlay (volume, iso-shells or a contour slice).
// Uses the extension host API v1 (docs/EXTENSION_API.md).
import {
  MU0, describeCoil, skinTable, skinDepthUm, layerConductivity, mohanInductanceH,
  combineMagnitude, percentile, affectedShapes, fieldAt, isMetalLayer, isViaLayer, autoPorts,
  buildConductorGrid, topConductorLayers, createShapePacker,
} from '../../analysis/em-core.js';
import { FieldCompute } from './compute.js';
import { FieldRenderer, COLORMAPS, colormapCss } from './render.js';
import { buildPanel } from './panel.js';

export const id = 'em-field';

const INDUCTIVE = /inductor|transformer|balun|coil/i;
const SLICE_MS = 20; // main-thread budget per slice while collecting shapes for recognition
const cancelled = () => Object.assign(new Error('cancelled'), { cancelled: true });
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

const DEFAULTS = Object.freeze({
  frequencyHz: 5e9, mode: 'shells', thresholdDb: 40, opacity: 0.55, colormap: 'inferno', resolution: 64,
  unit: 'T', affectedDb: 30, edgeWeighting: false, showSkin: true, sliceAxis: 'z', slicePosition: 0.5,
});

let session = null;

export async function activate(api) {
  session = new EmFieldSession(api);
  session.start();
  // Handle for scripts and tests: window.VL3D.extensions.get('em-field').
  return Object.freeze({
    session,
    setShowField: (active) => session.setShowField(active),
    setSetting: (name, value) => session.setSetting(name, value),
    state: () => session.state(),
    idle: () => Promise.resolve(session.updating).then(() => session.state()),
  });
}

export function deactivate() {
  session?.stop();
  session = null;
}

function upper(value) {
  return String(value || '').trim().toUpperCase();
}

export function formatField(tesla, unit = 'T') {
  if (!Number.isFinite(tesla)) return '–';
  if (unit === 'A/m') {
    const h = tesla / MU0;
    if (h >= 1e6) return `${(h / 1e6).toPrecision(3)} MA/m`;
    if (h >= 1e3) return `${(h / 1e3).toPrecision(3)} kA/m`;
    return `${h.toPrecision(3)} A/m`;
  }
  const a = Math.abs(tesla);
  if (a >= 1) return `${tesla.toPrecision(3)} T`;
  if (a >= 1e-3) return `${(tesla * 1e3).toPrecision(3)} mT`;
  if (a >= 1e-6) return `${(tesla * 1e6).toPrecision(3)} µT`;
  return `${(tesla * 1e9).toPrecision(3)} nT`;
}

// Legend/heat-map units: values are passed already scaled so the host's ticks read naturally.
export function displayScale(maxT, unit = 'T') {
  if (unit === 'A/m') {
    const h = maxT / MU0;
    return h >= 1e5 ? { factor: 1 / MU0 / 1e3, unit: 'kA/m' } : { factor: 1 / MU0, unit: 'A/m' };
  }
  if (maxT >= 1e-2) return { factor: 1e3, unit: 'mT' };
  if (maxT >= 1e-5) return { factor: 1e6, unit: 'µT' };
  return { factor: 1e9, unit: 'nT' };
}

export function formatFrequency(hz) {
  if (hz >= 1e9) return `${+(hz / 1e9).toPrecision(4)} GHz`;
  if (hz >= 1e6) return `${+(hz / 1e6).toPrecision(4)} MHz`;
  if (hz >= 1e3) return `${+(hz / 1e3).toPrecision(4)} kHz`;
  return `${+hz.toPrecision(4)} Hz`;
}

class EmFieldSession {
  constructor(api) {
    this.api = api;
    this.compute = new FieldCompute();
    this.recognizer = new FieldCompute(); // separate worker: field jobs restart without killing recognition
    this.coilCache = new Map();           // layout key -> recognised coils
    this.coilsKey = null;                 // layout key whose coils are in this.coils
    this.recognition = null;              // progress and timing of the last recognition
    this.unsubscribe = [];
    this.coils = [];
    this.drive = new Map();     // coil key -> { enabled, portA, portB, currentA, phaseDeg }
    this.analyses = new Map();  // analysis key -> { elements, summary }
    this.fields = new Map();    // field key -> Float32Array vectors
    this.settings = { ...DEFAULTS, ...(this.load('settings') || {}) };
    this.sigmaOverrides = this.load('sigma') || {};
    if (!COLORMAPS.includes(this.settings.colormap)) this.settings.colormap = DEFAULTS.colormap;
    this.showField = false;
    this.generation = 0;
    this.status = '';
    this.affected = [];
    this.labels = [];
    this.renderer = null;
  }

  load(key) {
    try { return this.api.storage?.get(key, null); } catch { return null; }
  }

  save() {
    try { this.api.storage?.set('settings', this.settings); this.api.storage?.set('sigma', this.sigmaOverrides); } catch { /* storage is optional */ }
  }

  start() {
    const { api } = this;
    this.panel = buildPanel(this, api.ui.panel({ id: 'panel', title: 'EM field · skin depth', location: 'inspector', order: 60, open: false }));
    try {
      this.button = api.ui.toolbarButton({
        id: 'toggle', label: 'EM', title: 'Magnetic field of inductors (magnetostatic estimate)', toggle: true,
        onClick: (active) => this.setShowField(active),
      });
    } catch (error) { console.warn('EM field: no toolbar button', error); }
    const on = (type, handler) => { try { this.unsubscribe.push(api.on(type, handler)); } catch (error) { console.warn(`EM field: no '${type}' event`, error); } };
    this.on = on;
    // The host replays layout:loaded when a layout is already open.
    on('layout:loaded', () => this.onLayout());
    on('layout:cleared', () => this.reset());
    on('view:changed', () => this.onViewChanged());
    on('selection:changed', () => this.panel.refreshSelection());
  }

  // pick and camera:motion are only subscribed while the field is shown, so a
  // switched-off overlay costs the viewer nothing (no pick raycasts).
  setLiveListeners(active) {
    if (active && !this.live) {
      this.live = [];
      const add = (type, handler) => { try { this.live.push(this.api.on(type, handler)); } catch (error) { console.warn(`EM field: no '${type}' event`, error); } };
      add('pick', (event) => this.onPick(event));
      add('camera:motion', (event) => this.onCameraMotion(event?.moving));
    } else if (!active && this.live) {
      this.live.forEach((off) => { try { off(); } catch { /* ignore */ } });
      this.live = null;
    }
  }

  state() {
    const v = this.volume;
    return {
      showField: this.showField, status: this.status, settings: { ...this.settings },
      coils: this.coils.map((coil) => {
        const drive = this.drive.get(coil.key);
        return {
          key: coil.key, label: coil.label, source: coil.source, confidence: coil.confidence, turns: coil.turns,
          outerUm: coil.outerUm, innerUm: coil.innerUm, layers: [...coil.layers], center: [...coil.center],
          ports: coil.ports.map((p) => p.name), enabled: !!drive?.enabled, currentA: drive?.currentA, phaseDeg: drive?.phaseDeg,
          summary: this.coilSummary(coil).summary,
        };
      }),
      volume: v?.magnitude ? { dims: [...v.dims], level: v.level, peakT: v.peakT } : null,
      recognized: this.coilsKey === this.layoutKey && this.coilsKey != null, recognition: this.recognition ? { ...this.recognition } : null,
      affected: this.affected.map((g) => ({ key: g.key, count: g.indices.length, peakT: g.peakT })),
      labels: this.labels.length, probe: this.lastProbe || null, timings: this.timings || null,
    };
  }

  stop() {
    this.unsubscribe.forEach((off) => { try { off(); } catch { /* ignore */ } });
    this.setLiveListeners(false);
    this.compute.reset();
    this.clearOverlays();
    this.button?.remove?.();
  }

  reset() {
    this.generation += 1;
    this.compute.reset();
    this.cancelRecognition();
    this.coilsKey = null;
    this.clearOverlays();
    this.coils = []; this.drive.clear(); this.analyses.clear(); this.fields.clear();
    this.affected = []; this.volume = null;
    this.panel.refresh();
  }

  // Removes only what is there: with nothing drawn it touches neither the
  // host's colour layer nor the renderer (no extra frame on large layouts).
  clearOverlays() {
    const { api } = this;
    const drawn = this.renderer || this.labels.length || this.probeLabel || this.legendShown || this.highlighted;
    if (!drawn) return;
    this.labels.forEach((label) => label.remove?.());
    this.labels = [];
    this.probeLabel?.remove?.(); this.probeLabel = null;
    this.renderer?.dispose();
    this.renderer = null;
    try { api.overlay.remove('field'); } catch { /* ignore */ }
    if (this.legendShown) { try { api.overlay.legend('field', null); } catch { /* ignore */ } }
    if (this.highlighted) { try { api.overlay.clearShapes('em-affected'); } catch { /* ignore */ } }
    this.legendShown = false;
    this.highlighted = false;
    api.requestRender?.();
  }

  // ---- layout & recognition ------------------------------------------------

  layers() {
    return this.api.stack.layers() || [];
  }

  // Nothing proportional to the layout size happens here: recognition waits
  // until the field is switched on (button, ?em=1 or the remembered state).
  onLayout() {
    this.reset();
    this.layoutKey = this.api.layout.info()?.key || '';
    const wanted = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('em') : null;
    const remembered = this.load('showField') === true;
    if (wanted ? wanted !== '0' : remembered) this.setShowField(true, { remember: false });
  }

  redetect() {
    this.coilCache.delete(this.layoutKey);
    this.coilsKey = null;
    this.coils = this.coils.filter((coil) => coil.source === 'selection');
    if (this.showField) this.update();
    else this.ensureCoils().catch((error) => { if (!error?.cancelled) console.warn('EM field: recognition failed', error); });
  }

  cancelRecognition() {
    this.recognitionToken = null;
    this.recognizing = null;
    this.recognizer.reset();
  }

  // Recognised coils for the current layout (cached per layout key).
  ensureCoils() {
    const key = this.layoutKey;
    if (this.coilsKey === key) return Promise.resolve(this.coils);
    if (this.recognizing?.key === key) return this.recognizing.promise;
    const token = {};
    this.recognitionToken = token;
    const promise = (async () => {
      let coils = this.coilCache.get(key);
      if (!coils) {
        coils = await this.recognize(token);
        if (this.recognitionToken !== token) throw cancelled();
        this.coilCache.set(key, coils);
        while (this.coilCache.size > 8) this.coilCache.delete(this.coilCache.keys().next().value);
      }
      const selected = this.coils.filter((coil) => coil.source === 'selection');
      this.coils = [...selected, ...coils];
      coils.forEach((coil, k) => this.registerCoil(coil, !selected.length && (k === 0 || (k < 4 && coil.confidence >= 0.9))));
      this.coilsKey = key;
      this.panel.refresh();
      return this.coils;
    })();
    this.recognizing = { key, promise };
    promise.finally(() => { if (this.recognizing?.promise === promise) this.recognizing = null; }).catch(() => {});
    return promise;
  }

  // Collect the candidate shapes in short slices (top metals and their vias,
  // plus every conductor under an inductive device), pack them into typed
  // arrays and recognise in the worker.
  async recognize(token) {
    const { api } = this;
    const started = performance.now();
    const stats = { scanned: 0, candidates: 0, slices: 0, maxSliceMs: 0, collectMs: 0, workerMs: 0, totalMs: 0 };
    this.recognition = { status: 'collecting', ...stats };
    const check = () => { if (this.recognitionToken !== token) throw cancelled(); };
    const { shapeFootprints } = await import('../../geometry.js');
    check();
    const layers = this.layers();
    const top = topConductorLayers(layers, 3);
    const conductor = new Set(layers.filter((l) => isMetalLayer(l) || isViaLayer(l)).map((l) => upper(l.name)));
    const devices = (api.layout.devices?.() || []).filter((d) => INDUCTIVE.test(String(d.kind || '')));
    const devicePaths = devices.map((d) => String(d.hierPath || '')).filter(Boolean);
    const data = api.layout.viewData?.() || api.layout.data();
    const list = data?.shapes || [];
    const packer = createShapePacker();
    let i = 0;
    while (i < list.length) {
      const sliceStart = performance.now();
      while (i < list.length && performance.now() - sliceStart < SLICE_MS) {
        const end = Math.min(list.length, i + 1024);
        for (; i < end; i += 1) {
          const shape = list[i];
          const layer = upper(shape.layer);
          if (!conductor.has(layer)) continue;
          let group = '';
          if (devicePaths.length) {
            const path = String(shape.hierPath || '');
            group = devicePaths.find((p) => path === p || path.startsWith(`${p}/`)) || '';
          }
          if (!group && !top.has(layer)) continue;
          let footprints;
          try { footprints = shapeFootprints(shape); } catch { continue; }
          if (!footprints.length) continue;
          packer.add({ index: Number.isInteger(shape.shapeIndex) ? shape.shapeIndex : i, layer, footprints, holes: shape.holes, group });
          stats.candidates += 1;
        }
      }
      stats.scanned = i;
      stats.slices += 1;
      stats.maxSliceMs = Math.max(stats.maxSliceMs, performance.now() - sliceStart);
      if (list.length > 20000) this.setStatus(`Looking for inductors… ${Math.round((100 * i) / list.length)}%`);
      await nextTask();
      check();
    }
    const packStart = performance.now();
    const packed = packer.finish();
    const plainLayers = layers.map((l) => ({
      name: l.name, semantic: l.semantic, kind: l.kind, zBottomUm: l.zBottomUm, zTopUm: l.zTopUm, thicknessUm: l.thicknessUm,
      lowerLayer: l.lowerLayer, upperLayer: l.upperLayer, electrical: { ...(l.electrical || {}) },
    }));
    const pins = (api.layout.pins?.() || []).map((p) => ({ name: p.name, layer: p.layer, bbox: p.bbox, netKey: p.netKey, hierPath: p.hierPath }));
    stats.maxSliceMs = Math.max(stats.maxSliceMs, performance.now() - packStart);
    stats.collectMs = performance.now() - started;
    this.recognition = { status: 'recognising', ...stats };
    this.setStatus(`Recognising coils among ${stats.candidates} shapes…`);
    const workerStart = performance.now();
    const message = await this.recognizer.recognize(packed, plainLayers, devices, pins, (fraction) => {
      if (this.recognitionToken === token) this.setStatus(`Recognising coils… ${Math.round(100 * fraction)}%`);
    });
    check();
    stats.workerMs = performance.now() - workerStart;
    stats.totalMs = performance.now() - started;
    this.recognitionMs = stats.totalMs;
    this.recognition = { status: 'done', ...stats, ...(message.stats || {}), coils: message.coils.length };
    this.setStatus('');
    return message.coils;
  }

  coilKey(coil) {
    return `${coil.source}:${coil.shapeIndices.slice(0, 8).join(',')}:${coil.shapeIndices.length}`;
  }

  registerCoil(coil, enabled) {
    coil.key = this.coilKey(coil);
    const candidates = [...coil.ports, ...(coil.extraPins || [])];
    coil.portChoices = candidates;
    this.drive.set(coil.key, {
      enabled, portA: candidates[0] || null, portB: candidates[1] || null, currentA: 1, phaseDeg: 0,
    });
  }

  useSelection() {
    const { api } = this;
    const selection = api.selection.get();
    const layers = this.layers();
    const conductor = new Set(layers.filter((l) => isMetalLayer(l) || isViaLayer(l)).map((l) => upper(l.name)));
    let shapes = [];
    if (selection.tracedShapeIndices?.length) shapes = api.layout.shapes({ indices: selection.tracedShapeIndices });
    else if (selection.instancePaths?.length) shapes = selection.instancePaths.flatMap((path) => api.layout.shapes({ hierPath: path }) || []);
    else if (selection.netKeys?.length) shapes = selection.netKeys.flatMap((netKey) => api.layout.shapes({ netKey }) || []);
    shapes = (shapes || []).filter((s) => conductor.has(upper(s.layer)));
    if (!shapes.length) { api.ui.toast('Select a module, a net or a trace result first', { kind: 'warn' }); return; }
    const coil = describeCoil(shapes, layers, api.layout.pins?.() || [], { source: 'selection', label: `Selection (${shapes.length} shapes)` });
    if (!coil) { api.ui.toast('The selection has no metal to analyse', { kind: 'warn' }); return; }
    coil.kind = 'inductor';
    this.coils.unshift(coil);
    for (const value of this.drive.values()) value.enabled = false;
    this.registerCoil(coil, true);
    this.panel.refresh();
    if (this.showField) this.update();
  }

  // ---- world mapping ---------------------------------------------------------

  // Physical height -> world height. Inside the stack the host mapping is used
  // (exaggerated, piecewise linear); outside it continues at 1 world unit per um
  // so that the field above and below the chip keeps its true proportions.
  heightMapper(x, y) {
    const { api } = this;
    const range = api.stack.zRange() || { minUm: 0, maxUm: 1 };
    const lo = range.minUm; const hi = range.maxUm;
    const yAt = (z) => api.stack.toWorld(x, y, z).y;
    const yLo = yAt(lo); const yHi = yAt(hi);
    const forward = (z) => (z < lo ? yLo - (lo - z) : z > hi ? yHi + (z - hi) : yAt(z));
    return { forward, lo, hi };
  }

  volumeGeometry(coils) {
    const { api } = this;
    const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
    let size = 0; let zMid = 0; let zCount = 0;
    const layers = new Map(this.layers().map((l) => [upper(l.name), l]));
    for (const coil of coils) {
      bbox.min[0] = Math.min(bbox.min[0], coil.bbox.min[0]); bbox.min[1] = Math.min(bbox.min[1], coil.bbox.min[1]);
      bbox.max[0] = Math.max(bbox.max[0], coil.bbox.max[0]); bbox.max[1] = Math.max(bbox.max[1], coil.bbox.max[1]);
      size = Math.max(size, coil.outerUm || 0, Math.min(coil.bbox.max[0] - coil.bbox.min[0], coil.bbox.max[1] - coil.bbox.min[1]));
      const main = layers.get(upper(coil.mainLayer));
      if (main) { zMid += 0.5 * (Number(main.zBottomUm) + Number(main.zTopUm)); zCount += 1; }
    }
    zMid = zCount ? zMid / zCount : 0;
    const pad = size;
    const x0 = bbox.min[0] - pad; const x1 = bbox.max[0] + pad;
    const y0 = bbox.min[1] - pad; const y1 = bbox.max[1] + pad;
    const cx = 0.5 * (x0 + x1); const cy = 0.5 * (y0 + y1);
    const heights = this.heightMapper(cx, cy);
    this.viewSignature = JSON.stringify([api.stack.toWorld(0, 0, 0).y, api.stack.toWorld(0, 0, 1).y]);
    const zLo = zMid - size; const zHi = zMid + size;
    const wLo = heights.forward(zLo); const wHi = heights.forward(zHi);
    // Invert the monotone height map on a dense table.
    const samples = 1024;
    const tz = new Float64Array(samples); const tw = new Float64Array(samples);
    for (let i = 0; i < samples; i += 1) { tz[i] = zLo + (zHi - zLo) * i / (samples - 1); tw[i] = heights.forward(tz[i]); }
    const inverse = (w) => {
      let lo = 0; let hi = samples - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (tw[mid] <= w) lo = mid; else hi = mid; }
      const f = tw[hi] > tw[lo] ? (w - tw[lo]) / (tw[hi] - tw[lo]) : 0;
      return tz[lo] + f * (tz[hi] - tz[lo]);
    };
    const base = api.stack.toWorld(x0, y0, zMid);
    const far = api.stack.toWorld(x1, y1, zMid);
    return {
      x0, x1, y0, y1, zLo, zHi, size, inverse, forward: heights.forward,
      origin: [base.x, wLo, base.z], span: [far.x - base.x, wHi - wLo, far.z - base.z],
    };
  }

  spec(geometry, nx, ny, nz) {
    const lin = (a, b, n) => Float64Array.from({ length: n }, (_, i) => a + (b - a) * i / (n - 1));
    const zs = Float64Array.from({ length: nz }, (_, k) => geometry.inverse(geometry.origin[1] + geometry.span[1] * k / (nz - 1)));
    return { xs: lin(geometry.x0, geometry.x1, nx), ys: lin(geometry.y0, geometry.y1, ny), zs };
  }

  // ---- computation ---------------------------------------------------------------

  activeCoils() {
    return this.coils.filter((coil) => this.drive.get(coil.key)?.enabled && this.drive.get(coil.key)?.portA && this.drive.get(coil.key)?.portB);
  }

  analysisKey(coil) {
    const drive = this.drive.get(coil.key);
    const port = (p) => `${p.name}@${p.layer}:${p.bbox.min.map((v) => v.toFixed(2))}`;
    const edge = this.settings.edgeWeighting ? `edge${this.settings.frequencyHz}` : 'dc';
    return `${coil.key}|${port(drive.portA)}|${port(drive.portB)}|${edge}|${JSON.stringify(this.sigmaOverrides)}`;
  }

  edgeDelta(coil) {
    if (!this.settings.edgeWeighting) return null;
    const layer = this.layers().find((l) => upper(l.name) === upper(coil.mainLayer));
    const sigma = layerConductivity(layer, this.sigmaOverrides).sigma;
    return { deltaUm: skinDepthUm(this.settings.frequencyHz, sigma) };
  }

  async analyze(coil, generation) {
    const key = this.analysisKey(coil);
    if (this.analyses.has(key)) return this.analyses.get(key);
    const drive = this.drive.get(coil.key);
    const shapes = this.api.layout.shapes({ indices: coil.shapeIndices }).map((s) => ({
      index: s.index, layer: s.layer, bbox: s.bbox, footprints: s.footprints, holes: s.holes,
    }));
    const layers = this.layers().map((l) => ({
      name: l.name, semantic: l.semantic, kind: l.kind, zBottomUm: l.zBottomUm, zTopUm: l.zTopUm, thicknessUm: l.thicknessUm,
      lowerLayer: l.lowerLayer, upperLayer: l.upperLayer, electrical: { ...(l.electrical || {}) },
    }));
    const message = await this.compute.analyze(key, shapes, layers, [drive.portA, drive.portB], {
      targetUnknowns: 40000, currentA: 1, sigmaOverrides: this.sigmaOverrides, edgeWeighting: this.edgeDelta(coil),
    });
    if (generation !== this.generation) throw Object.assign(new Error('stale'), { cancelled: true });
    const entry = { elements: message.elements, cells: message.cells, summary: message.summary };
    this.analyses.set(key, entry);
    return entry;
  }

  setShowField(active, { remember = true } = {}) {
    this.showField = !!active;
    if (remember) { try { this.api.storage?.set('showField', this.showField); } catch { /* optional */ } }
    this.setLiveListeners(this.showField);
    this.button?.setActive?.(this.showField);
    if (this.showField) this.update();
    else {
      this.generation += 1;
      this.compute.reset();
      if (this.coilsKey !== this.layoutKey) this.cancelRecognition();
      this.clearOverlays();
      this.panel.refresh();
    }
  }

  // Full refresh: solve (cached), field volumes (coarse, then fine), overlays.
  update() {
    this.updating = this.runUpdate();
    return this.updating;
  }

  async runUpdate() {
    if (!this.showField) return;
    const generation = ++this.generation;
    this.compute.reset();
    if (this.coilsKey !== this.layoutKey) {
      try {
        await this.ensureCoils();
      } catch (error) {
        if (error?.cancelled || generation !== this.generation) return;
        console.warn('EM field: recognition failed', error);
        this.setStatus(`Recognition failed: ${error.message}`);
        return;
      }
      if (generation !== this.generation || !this.showField) return;
    }
    const coils = this.activeCoils();
    if (!coils.length) { this.clearOverlays(); this.setStatus('No coil with two ports is enabled'); return; }
    const timings = {};
    try {
      this.setStatus('Solving the current distribution…');
      let t = performance.now();
      const analyses = [];
      for (const coil of coils) analyses.push(await this.analyze(coil, generation));
      timings.solveMs = performance.now() - t;
      const geometry = this.volumeGeometry(coils);
      this.ensureRenderer();
      this.updateSkin();
      const levels = [{ name: 'coarse', dims: this.coarseDims() }, { name: 'fine', dims: this.fineDims() }];
      for (const level of levels) {
        const [nx, ny, nz] = level.dims;
        const spec = this.spec(geometry, nx, ny, nz);
        t = performance.now();
        const fields = [];
        for (let k = 0; k < coils.length; k += 1) {
          const key = `${this.analysisKey(coils[k])}|${level.dims.join('x')}|${geometry.origin.map((v) => v.toFixed(3))}|${geometry.span.map((v) => v.toFixed(3))}`;
          let field = this.fields.get(key);
          if (!field) {
            this.setStatus(`Field (${level.name} ${nx}×${ny}×${nz}, coil ${k + 1}/${coils.length})…`);
            const message = await this.compute.volume(key, analyses[k].cells, spec, level.name);
            if (generation !== this.generation) return;
            field = message.field;
            this.fields.set(key, field);
          }
          fields.push(field);
        }
        timings[`${level.name}Ms`] = performance.now() - t;
        this.volume = { geometry, spec, dims: level.dims, fields, coils, analyses, level: level.name };
        this.recombine();
      }
      this.trimCaches();
      this.timings = timings;
      this.setStatus('');
    } catch (error) {
      if (error?.cancelled || generation !== this.generation) return;
      console.warn('EM field: update failed', error);
      this.setStatus(`Failed: ${error.message}`);
      this.api.ui.toast(`EM field: ${error.message}`, { kind: 'error' });
    }
  }

  coarseDims() {
    const n = this.settings.resolution;
    return [Math.max(16, n >> 1), Math.max(16, n >> 1), Math.max(12, n >> 2)];
  }

  fineDims() {
    const n = this.settings.resolution;
    return [n, n, Math.max(16, n >> 1)];
  }

  trimCaches() {
    while (this.fields.size > 12) this.fields.delete(this.fields.keys().next().value);
    while (this.analyses.size > 8) this.analyses.delete(this.analyses.keys().next().value);
  }

  // Currents/phases changed: recombine cached volumes without recomputing.
  recombine() {
    const volume = this.volume;
    if (!volume || !this.renderer) return;
    const amplitudes = volume.coils.map((coil) => this.drive.get(coil.key)?.currentA ?? 1);
    const phases = volume.coils.map((coil) => ((this.drive.get(coil.key)?.phaseDeg || 0) * Math.PI) / 180);
    const magnitude = combineMagnitude(volume.fields, amplitudes, phases);
    const peakT = percentile(magnitude, 0.995) || 1e-12;
    volume.magnitude = magnitude;
    volume.peakT = peakT;
    this.renderer.rangeDb = 60;
    this.renderer.shellLevelsDb = this.shellLevels();
    this.renderer.setVolume({ magnitude, dims: volume.dims, mapping: volume.geometry, peakT });
    this.renderer.setOptions(this.rendererOptions());
    const scale = displayScale(peakT, this.settings.unit);
    this.legendShown = true;
    this.api.overlay.legend('field', {
      title: `${this.settings.unit === 'A/m' ? '|H|' : '|B|'} at ${this.currentSummary()}`, unit: scale.unit,
      min: scale.factor * peakT * 10 ** (-60 / 20), max: scale.factor * peakT, colormap: this.settings.colormap, log: true,
    });
    this.updateAffected();
    this.panel.refresh();
    this.api.requestRender();
  }

  currentSummary() {
    const coils = this.volume?.coils || [];
    return coils.map((coil) => {
      const d = this.drive.get(coil.key);
      return `${d.currentA >= 1 ? `${+d.currentA.toPrecision(3)} A` : `${+(d.currentA * 1e3).toPrecision(3)} mA`}${coils.length > 1 && d.phaseDeg ? `∠${d.phaseDeg}°` : ''}`;
    }).join(' + ');
  }

  // Three shells spread over the display range below the peak.
  shellLevels() {
    const r = this.settings.thresholdDb;
    return [-r / 3, (-2 * r) / 3, -r].map((v) => Math.round(v));
  }

  rendererOptions() {
    const s = this.settings;
    return {
      mode: s.mode, thresholdDb: s.thresholdDb, opacity: s.opacity, colormap: s.colormap,
      slice: { axis: s.sliceAxis, position: s.slicePosition }, shellLevelsDb: this.shellLevels(),
    };
  }

  ensureRenderer() {
    if (this.renderer) return;
    const group = this.api.overlay.group('field');
    this.renderer = new FieldRenderer(this.api, group);
  }

  setStatus(text) {
    this.status = text;
    this.panel.setStatus(text);
  }

  // ---- settings coming from the panel ----------------------------------------------

  setSetting(name, value) {
    this.settings[name] = value;
    this.save();
    if (['mode', 'thresholdDb', 'opacity', 'colormap', 'sliceAxis', 'slicePosition'].includes(name)) {
      this.renderer?.setOptions(this.rendererOptions());
      if (name === 'colormap' && this.volume) this.recombine();
      this.api.requestRender();
    } else if (name === 'frequencyHz') {
      this.updateSkin();
      if (this.settings.edgeWeighting && this.showField) this.update();
    } else if (name === 'resolution' || name === 'edgeWeighting') {
      if (this.showField) this.update();
    } else if (name === 'unit') {
      if (this.volume) this.recombine();
      this.panel.refresh();
    } else if (name === 'affectedDb') {
      this.updateAffected();
      this.panel.refresh();
    }
  }

  setDrive(coil, patch) {
    const drive = this.drive.get(coil.key);
    Object.assign(drive, patch);
    if (!this.showField) { this.panel.refresh(); return; }
    if ('enabled' in patch || 'portA' in patch || 'portB' in patch) this.update();
    else this.recombine();
  }

  setSigma(layerName, sigma) {
    if (sigma > 0) this.sigmaOverrides[layerName] = sigma;
    else delete this.sigmaOverrides[layerName];
    this.save();
    this.updateSkin();
    if (this.showField) this.update();
  }

  // ---- skin depth --------------------------------------------------------------------

  skinRows() {
    return skinTable(this.layers(), this.settings.frequencyHz, this.sigmaOverrides);
  }

  updateSkin() {
    const { api } = this;
    this.labels.forEach((label) => label.remove?.());
    this.labels = [];
    if (!this.renderer || !this.settings.showSkin) {
      if (this.renderer) { this.renderer.clearSections(); api.requestRender(); }
      this.panel.refresh();
      return;
    }
    const rows = new Map(this.skinRows().map((row) => [upper(row.name), row]));
    const sections = [];
    this.crossSections = [];
    for (const coil of this.activeCoils()) {
      const cut = this.coilSections(coil);
      const widths = new Map();
      for (const section of cut.sections) {
        if (!widths.has(section.layer)) widths.set(section.layer, []);
        widths.get(section.layer).push(section.widthUm);
      }
      for (const [layer, list] of widths) {
        const row = rows.get(upper(layer));
        if (!row) continue;
        list.sort((p, q) => p - q);
        this.crossSections.push({ coil: coil.label, layer, widthUm: list[Math.floor(list.length / 2)], tUm: row.tUm, deltaUm: row.deltaUm, tOverDelta: row.tOverDelta });
      }
      for (const section of cut.sections) {
        const row = rows.get(upper(section.layer));
        if (!row) continue;
        sections.push({ ...section, deltaUm: row.deltaUm });
      }
      // One label per coil, one line per layer (top layer first), at the outer end of the cut.
      const lines = [];
      let anchor = null; let worst = 0;
      for (const [layer, at] of cut.anchors) {
        const row = rows.get(upper(layer));
        if (!row) continue;
        // Short lines: the host caps label width (full values are in the panel table).
        lines.push({ z: row.zTopUm, assumed: row.assumed, text: `${row.name}  t/δ ${row.tOverDelta.toFixed(1)}  δ ${fmt(row.deltaUm)} µm  R×${row.racOverRdc.toFixed(2)}${row.assumed ? '*' : ''}` });
        if (!anchor || at.zUm > anchor.zUm) anchor = at;
        worst = Math.max(worst, row.tOverDelta);
      }
      if (anchor && lines.length) {
        lines.sort((p, q) => q.z - p.z);
        const text = [...lines.map((line) => line.text), ...(lines.some((line) => line.assumed) ? ['* textbook σ (edit in panel)'] : [])].join('\n');
        try {
          this.labels.push(api.overlay.label(`skin-${coil.key}`, { at: anchor, text, kind: worst > 2 ? 'warn' : 'info', anchor: 'center' }));
        } catch (error) { console.warn('EM field: label failed', error); }
      }
    }
    this.renderer.setSections(sections);
    this.panel.refresh();
    api.requestRender();
  }

  // Cross-sections of a coil's conductors along the radial cut from its centre
  // that crosses the most layers (so underpasses show too).
  coilSections(coil) {
    const { api } = this;
    const shapes = api.layout.shapes({ indices: coil.shapeIndices }).filter((s) => isMetalLayer(this.layerByName(s.layer)));
    const [cx, cy] = coil.center;
    const directions = [[1, 0], [0, -1], [-1, 0], [0, 1]];
    let best = null;
    for (const dir of directions) {
      const intervals = [];
      for (const shape of shapes) {
        for (const [a, b] of lineIntervals(shape, dir, cx, cy)) intervals.push({ layer: shape.layer, a, b });
      }
      const layers = new Set(intervals.map((i) => upper(i.layer)));
      const score = layers.size * 1000 + intervals.length;
      if (!best || score > best.score) best = { dir, intervals, score };
    }
    const sections = []; const anchors = new Map();
    if (!best) return { sections, anchors };
    const [dx, dy] = best.dir;
    const point = (s) => [cx + dx * s, cy + dy * s];
    for (const interval of best.intervals) {
      const layer = this.layerByName(interval.layer);
      const zb = Number(layer.zBottomUm); const zt = Number(layer.zTopUm);
      const [xa, ya] = point(interval.a); const [xb, yb] = point(interval.b);
      const corners = [api.stack.toWorld(xa, ya, zb), api.stack.toWorld(xb, yb, zb), api.stack.toWorld(xb, yb, zt), api.stack.toWorld(xa, ya, zt)];
      sections.push({ layer: layer.name, corners, widthUm: interval.b - interval.a, thicknessUm: zt - zb });
      const previous = anchors.get(layer.name);
      if (!previous || interval.b > previous.s) anchors.set(layer.name, { s: interval.b, zt });
    }
    const labelAnchors = new Map();
    const outer = Math.max(...[...anchors.values()].map((a) => a.s));
    for (const [layer, { zt }] of anchors) {
      const [x, y] = point(outer + 0.12 * (coil.outerUm || 50));
      labelAnchors.set(layer, { x, y, zUm: zt });
    }
    return { sections, anchors: labelAnchors };
  }

  layerByName(name) {
    return this.layers().find((l) => upper(l.name) === upper(name));
  }

  // ---- affected objects ----------------------------------------------------------------

  updateAffected() {
    const volume = this.volume;
    if (!volume?.magnitude) { this.affected = []; return; }
    const { geometry } = volume;
    const bbox = { min: [geometry.x0, geometry.y0], max: [geometry.x1, geometry.y1] };
    const shapes = this.api.layout.shapes({ bbox }) || [];
    const exclude = new Set(volume.coils.flatMap((coil) => coil.shapeIndices));
    const thresholdT = volume.peakT * 10 ** (-this.settings.affectedDb / 20);
    const rows = affectedShapes(volume.spec, volume.magnitude, shapes, this.layers(), { exclude, thresholdT });
    const groups = new Map();
    for (const row of rows) {
      const key = row.hierPath || row.netKey || row.layer;
      let group = groups.get(key);
      if (!group) { group = { key, hierPath: row.hierPath, netKey: row.netKey, nets: new Set(), layers: new Set(), indices: [], values: [], peakT: 0 }; groups.set(key, group); }
      group.indices.push(row.index); group.values.push(row.peakT);
      if (row.net) group.nets.add(row.net);
      group.layers.add(row.layer);
      group.peakT = Math.max(group.peakT, row.peakT);
    }
    this.affected = [...groups.values()].sort((a, b) => b.peakT - a.peakT);
    this.affectedRows = rows;
  }

  highlightAffected(group = null) {
    const rows = group ? group.indices.map((index, k) => ({ index, peakT: group.values[k] })) : (this.affectedRows || []);
    if (!rows.length) { this.api.overlay.clearShapes('em-affected'); this.api.requestRender(); return; }
    const scale = displayScale(Math.max(...rows.map((row) => row.peakT)), this.settings.unit);
    const values = rows.map((row) => row.peakT * scale.factor);
    this.highlighted = true;
    this.api.overlay.shapeScalars('em-affected', { indices: rows.map((row) => row.index), values }, {
      colormap: this.settings.colormap, log: true, dimOthers: true,
      min: Math.min(...values), max: Math.max(...values),
      legend: { title: `${this.settings.unit === 'A/m' ? '|H|' : '|B|'} at nearby shapes`, unit: scale.unit },
    });
    this.api.requestRender();
  }

  clearHighlight() {
    this.api.overlay.clearShapes('em-affected');
    this.highlighted = false;
    this.api.requestRender();
  }

  // ---- probes ----------------------------------------------------------------------------

  fieldAtPoint(x, y, z) {
    const volume = this.volume;
    if (!volume) return null;
    let rx = 0; let ry = 0; let rz = 0; let ix = 0; let iy = 0; let iz = 0;
    volume.coils.forEach((coil, k) => {
      const d = this.drive.get(coil.key);
      const b = fieldAt(volume.analyses[k].elements, x, y, z);
      const phase = (d.phaseDeg * Math.PI) / 180;
      rx += d.currentA * Math.cos(phase) * b[0]; ry += d.currentA * Math.cos(phase) * b[1]; rz += d.currentA * Math.cos(phase) * b[2];
      ix += d.currentA * Math.sin(phase) * b[0]; iy += d.currentA * Math.sin(phase) * b[1]; iz += d.currentA * Math.sin(phase) * b[2];
    });
    return Math.sqrt(rx * rx + ry * ry + rz * rz + ix * ix + iy * iy + iz * iz);
  }

  // Click probe: on the slice plane (slice mode, via camera.ray) or on picked geometry.
  onPick(event) {
    if (!this.volume || !event) return;
    let at = null; let value = null; let approx = false;
    if (this.renderer && this.settings.mode === 'slice' && Number.isFinite(event.clientX)) {
      const ray = this.api.camera.ray?.(event.clientX, event.clientY);
      const hit = ray ? this.renderer.raySlice(ray) : null;
      const geometryCloser = hit && event.point ? this.api.stack.toWorld(event.point.x, event.point.y, event.point.zUm)
        .distanceTo(new this.api.THREE.Vector3(...ray.origin)) < hit.distance : false;
      if (hit && !geometryCloser) {
        const g = this.volume.geometry;
        at = { x: g.x0 + hit.t[0] * (g.x1 - g.x0), y: g.y0 + hit.t[1] * (g.y1 - g.y0), zUm: g.inverse(g.origin[1] + hit.t[2] * g.span[1]) };
        value = this.fieldAtPoint(at.x, at.y, at.zUm);
        approx = false;
      }
    }
    if (!at && event.point) {
      at = { x: event.point.x, y: event.point.y, zUm: event.point.zUm };
      value = this.fieldAtPoint(at.x, at.y, at.zUm);
    }
    if (!at || !Number.isFinite(value)) return;
    const text = `|B| ${approx ? '≈' : '='} ${formatField(value, this.settings.unit)}  (${this.currentSummary()})`;
    this.lastProbe = { at, valueT: value, text };
    if (this.probeLabel) this.probeLabel.update({ at, text });
    else this.probeLabel = this.api.overlay.label('em-probe', { at, text, kind: 'value', anchor: 'top' });
    this.api.requestRender();
  }

  onCameraMotion(moving) {
    if (!this.renderer) return;
    this.renderer.setOptions({ lowQuality: !!moving && this.settings.mode === 'volume' });
    if (!moving) this.api.requestRender();
  }

  onViewChanged() {
    this.panel.applyTheme?.();
    // Vertical exaggeration changed: field nodes are placed uniformly in world height.
    const signature = JSON.stringify([this.api.stack.toWorld(0, 0, 0).y, this.api.stack.toWorld(0, 0, 1).y]);
    if (signature === this.viewSignature) return;
    this.viewSignature = signature;
    if (this.showField) this.update();
  }

  // ---- summaries for the panel -------------------------------------------------------------

  coilSummary(coil) {
    const drive = this.drive.get(coil.key);
    const entry = drive?.portA && drive?.portB ? this.analyses.get(this.analysisKey(coil)) : null;
    const mohan = mohanInductanceH({ turns: coil.turns, outerUm: coil.outerUm, innerUm: coil.innerUm, shape: 'octagon' });
    return { summary: entry?.summary || null, mohanH: mohan };
  }

  portChoices(coil) {
    if (!coil.autoPorts) {
      try {
        const shapes = this.api.layout.shapes({ indices: coil.shapeIndices });
        const net = buildConductorGrid(shapes, this.layers(), { h: Math.max(coil.outerUm / 120, 0.2) });
        coil.autoPorts = net.n ? autoPorts(net) : [];
      } catch { coil.autoPorts = []; }
    }
    return [...coil.portChoices, ...coil.autoPorts.filter((p) => !coil.portChoices.some((q) => q.name === p.name))];
  }

  colormaps() { return COLORMAPS; }
  colormapCss(name) { return colormapCss(name); }
}

function fmt(value) {
  if (!Number.isFinite(value)) return '∞';
  return value >= 10 ? value.toFixed(1) : value >= 1 ? value.toFixed(2) : value.toPrecision(2);
}

// Intervals [a, b] (distance from the centre along `dir`) where the ray from
// (cx, cy) runs inside the shape (even-odd over all rings).
function lineIntervals(shape, [dx, dy], cx, cy) {
  const rings = [...(shape.footprints || []), ...(shape.holes || [])];
  const along = dx !== 0;
  const hits = [];
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i += 1) {
      const p = ring[i]; const q = ring[(i + 1) % ring.length];
      const pc = along ? p[1] : p[0]; const qc = along ? q[1] : q[0];
      const c = along ? cy : cx;
      if ((pc <= c && qc > c) || (qc <= c && pc > c)) {
        const t = (c - pc) / (qc - pc);
        const coord = along ? p[0] + t * (q[0] - p[0]) : p[1] + t * (q[1] - p[1]);
        hits.push((coord - (along ? cx : cy)) * (along ? dx : dy));
      }
    }
  }
  hits.sort((a, b) => a - b);
  const out = [];
  for (let k = 0; k + 1 < hits.length; k += 2) {
    const a = Math.max(0, hits[k]); const b = hits[k + 1];
    if (b > a + 1e-6) out.push([a, b]);
  }
  return out;
}
