// Built-in extension: passive-device recognition, skin-depth annotation and a
// magnetostatic field overlay (volume, iso-shells or a contour slice).
// Uses the extension host API v1 (docs/EXTENSION_API.md).
import {
  MU0, skinTable, skinDepthUm, layerConductivity, mohanInductanceH,
  combineMagnitude, percentile, fieldAt, isMetalLayer, isViaLayer, autoPorts,
  buildConductorGrid, topConductorLayers, createShapePacker, fieldRegions,
} from '../../analysis/em-core.js';
import { keepOutCheck, keepOutCsv, keepOutJson, resolveThresholdT } from '../../analysis/keepout.js';
import { createPassivesService } from '../../analysis/passives.js';
import {
  DEFAULT_PASSIVE_PATTERNS, passiveKind, parsePassivePatterns, formatPassivePatterns, normalizePatterns,
  coilFromConductor,
} from '../../analysis/passive-names.js';
import { FieldCompute } from './compute.js';
import { FieldRenderer, COLORMAPS, colormapCss } from './render.js';
import { buildPanel } from './panel.js';

export const id = 'em-field';

const SLICE_MS = 20; // main-thread budget per slice while collecting shapes for recognition
const cancelled = () => Object.assign(new Error('cancelled'), { cancelled: true });
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

const DEFAULTS = Object.freeze({
  frequencyHz: 5e9, mode: 'shells', thresholdDb: 40, opacity: 0.55, colormap: 'inferno', resolution: 64,
  unit: 'T', edgeWeighting: false, showSkin: true, sliceAxis: 'z', slicePosition: 0.5,
  regionK: 1, excludeLayers: [],
});
const KEEP_OUT_DEFAULTS = Object.freeze({
  kind: 'dB', value: 30, groupBy: 'module', activeOnly: false, ignoreGuardRings: false, ignoreCoilLeads: true, ignoreShields: true, layers: '', shell: true,
});

let session = null;
export const MODE_ID = 'em-field';
const NO_PANEL = Object.freeze({ refresh() {}, setStatus() {}, refreshSelection() {}, applyTheme() {} });

// With the analysis-mode API the extension only registers its
// mode and the passives service here; nothing else exists until the mode is
// switched on. Older hosts get the previous toolbar-button behaviour.
export async function activate(api) {
  session = new EmFieldSession(api);
  if (api.modes?.register) {
    session.inModeHost = true;
    session.modeHandle = api.modes.register({
      id: MODE_ID, title: 'Skin depth & magnetic field', order: 10, requires: { layout: true },
      description: 'Magnetostatic field, skin depth and keep-out check around inductors and transformers',
      activate: (ctx) => session.activateMode(ctx),
      deactivate: () => session.deactivateMode(),
    });
    session.serviceHandle = api.services?.provide?.('passives', session.passives) || null;
  } else {
    session.start();
  }
  // Handle for scripts and tests: window.VL3D.extensions.get('em-field').
  return Object.freeze({
    session,
    setShowField: (active) => (session.inModeHost
      ? (active ? api.modes.activate(MODE_ID) : api.modes.deactivate())
      : session.setShowField(active)),
    setSetting: (name, value) => session.setSetting(name, value),
    setKeepOut: (patch) => session.setKeepOut(patch),
    keepOut: () => session.keepOut,
    exportKeepOut: (format) => session.exportKeepOut(format),
    passives: session.passives,
    state: () => session.state(),
    idle: async () => { await session.activation; await session.updating; return session.state(); },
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
    this.panel = NO_PANEL;
    this.modeListeners = [];
    this.excitationInfo = { source: 'default', label: '', notes: [] };
    this.unsubscribe = [];
    this.coils = [];
    this.drive = new Map();     // coil key -> { enabled, portA, portB, currentA, phaseDeg }
    this.analyses = new Map();  // analysis key -> { elements, summary }
    this.fields = new Map();    // field key -> Float32Array vectors
    this.settings = { ...DEFAULTS, ...(this.load('settings') || {}) };
    this.sigmaOverrides = this.load('sigma') || {};
    if (!COLORMAPS.includes(this.settings.colormap)) this.settings.colormap = DEFAULTS.colormap;
    this.settings.keepOut = { ...KEEP_OUT_DEFAULTS, ...(this.settings.keepOut || {}) };
    this.renderers = [];
    this.keepOut = null;
    // passives service: recognition on demand, also while the overlay is off.
    this.passives = createPassivesService(() => this.ensureCoils(), () => this.layers());
    this.showField = false;
    this.generation = 0;
    this.status = '';
    this.labels = [];
    this.renderer = null; // first block's renderer (also draws the skin sections)
  }

  load(key) {
    try { return this.api.storage?.get(key, null); } catch { return null; }
  }

  save() {
    try { this.api.storage?.set('settings', this.settings); this.api.storage?.set('sigma', this.sigmaOverrides); } catch { /* storage is optional */ }
  }

  // ---- analysis mode -------------------------------------------------------

  async activateMode(ctx) {
    const { api } = this;
    this.ctx = ctx;
    const key = api.layout.info()?.key || '';
    if (key !== this.layoutKey) {
      // Another layout since the last activation: drop the per-layout state (the coil cache stays).
      this.reset();
      this.coils = [];
      this.layoutKey = key;
    }
    this.panel = buildPanel(this, ctx.panel);
    const on = (type, handler) => { try { this.modeListeners.push(api.on(type, handler)); } catch (error) { console.warn(`EM field: no '${type}' event`, error); } };
    this.modeListeners = [];
    on('view:changed', () => this.onViewChanged());
    on('selection:changed', () => this.panel.refreshSelection());
    if (api.excitation) on('excitation:changed', (event) => this.onExcitationChanged(event));
    ctx.signal?.addEventListener('abort', () => { this.generation += 1; this.compute.reset(); }, { once: true });
    this.showField = true;
    this.setLiveListeners(true);
    this.activation = Promise.resolve();
    this.update(); // returns at once; recognition and the field follow in the background
  }

  deactivateMode() {
    this.showField = false;
    this.generation += 1;
    this.compute.reset();
    if (this.coilsKey !== this.layoutKey) this.cancelRecognition();
    this.setLiveListeners(false);
    (this.modeListeners || []).forEach((off) => { try { off(); } catch { /* already removed by the host */ } });
    this.modeListeners = [];
    this.clearOverlays();
    this.panel = NO_PANEL;
    this.ctx = null;
  }

  // ---- excitation --------------------------------------------------------

  // Where a terminal sits, from its most specific locator (null when only a net is known).
  terminalPoint(terminal) {
    const { api } = this;
    if (terminal.pin?.name) {
      const filter = { name: terminal.pin.name, ...(terminal.pin.hierPath ? { hierPath: terminal.pin.hierPath } : {}) };
      const pin = (api.layout.pins?.(filter) || [])[0];
      if (pin?.bbox) return { x: 0.5 * (pin.bbox.min[0] + pin.bbox.max[0]), y: 0.5 * (pin.bbox.min[1] + pin.bbox.max[1]) };
    }
    if (terminal.at && Number.isFinite(terminal.at.x)) return { x: terminal.at.x, y: terminal.at.y };
    if (Number.isInteger(terminal.shapeIndex)) {
      const shape = api.layout.shapes({ indices: [terminal.shapeIndex] })[0];
      if (shape) return { x: 0.5 * (shape.bbox.min[0] + shape.bbox.max[0]), y: 0.5 * (shape.bbox.min[1] + shape.bbox.max[1]) };
    }
    return null;
  }

  nearestPort(coil, point) {
    let best = null; let bestD = Infinity;
    for (const port of this.portChoices(coil)) {
      const b = port.bbox;
      const d = Math.hypot(0.5 * (b.min[0] + b.max[0]) - point.x, 0.5 * (b.min[1] + b.max[1]) - point.y);
      if (d < bestD) { bestD = d; best = port; }
    }
    return best;
  }

  // Drive each coil from the excitation document's terminals on it; coils
  // without terminals keep the default (1 A in at one end, out at the other).
  applyExcitation() {
    const ex = this.api.excitation;
    const doc = ex?.get?.() || null;
    const info = { source: doc?.source || 'default', label: doc?.label || '', notes: [] };
    if (doc && Number(doc.frequencyHz) > 0) this.settings.frequencyHz = Number(doc.frequencyHz);
    for (const coil of this.coils) {
      const drive = this.drive.get(coil.key);
      if (!drive) continue;
      const terminals = doc ? (ex.forNet(coil.shapeIndices) || []) : [];
      if (!terminals.length) {
        if (drive.fromExcitation) {
          const choices = coil.portChoices;
          Object.assign(drive, { portA: choices[0] || null, portB: choices[1] || null, currentA: 1, phaseDeg: 0, fromExcitation: false });
        }
        continue;
      }
      const located = [];
      for (const terminal of terminals) {
        const point = this.terminalPoint(terminal);
        if (!point) { info.notes.push(`${terminal.id}: located by net only, ports of ${coil.label} kept`); continue; }
        if (!Number.isFinite(Number(terminal.currentA))) { info.notes.push(`${terminal.id}: no current (voltage-only terminals do not drive a magnetostatic field)`); continue; }
        located.push({ terminal, port: this.nearestPort(coil, point) });
      }
      const into = located.filter((t) => Number(t.terminal.currentA) > 0).sort((a, b) => b.terminal.currentA - a.terminal.currentA)[0];
      const out = located.filter((t) => Number(t.terminal.currentA) < 0).sort((a, b) => a.terminal.currentA - b.terminal.currentA)[0];
      const first = into || (out ? { terminal: { ...out.terminal, currentA: -out.terminal.currentA }, port: null } : null);
      if (!first) continue;
      const portA = into?.port || drive.portA;
      const portB = out?.port && out.port !== portA ? out.port : this.portChoices(coil).find((p) => p !== portA) || drive.portB;
      Object.assign(drive, {
        enabled: true, portA, portB, currentA: Math.abs(Number(first.terminal.currentA)),
        phaseDeg: Number(first.terminal.phaseDeg) || 0, fromExcitation: true,
      });
    }
    this.excitationInfo = info;
  }

  driveSignature() {
    return JSON.stringify(this.coils.map((coil) => {
      const d = this.drive.get(coil.key) || {};
      return [coil.key, d.enabled, d.portA?.name, d.portB?.name, d.currentA, d.phaseDeg];
    }));
  }

  // The panel's currents/phases/ports go back to the shared document (source 'user');
  // terminals of other conductors in the document are kept.
  writeExcitation() {
    const ex = this.api.excitation;
    if (!ex?.set) return;
    const doc = ex.get?.() || null;
    const mine = new Set();
    if (doc) for (const coil of this.coils) for (const t of ex.forNet(coil.shapeIndices) || []) mine.add(t.id);
    const terminals = (doc?.terminals || []).filter((t) => !mine.has(t.id));
    const used = new Set(terminals.map((t) => t.id));
    const locator = (port) => (port.source === 'pin'
      ? { pin: { name: port.name, ...(port.hierPath ? { hierPath: port.hierPath } : {}) } }
      : { at: { x: 0.5 * (port.bbox.min[0] + port.bbox.max[0]), y: 0.5 * (port.bbox.min[1] + port.bbox.max[1]), ...(port.layer ? { layer: port.layer } : {}) } });
    for (const coil of this.activeCoils()) {
      const d = this.drive.get(coil.key);
      for (const [port, sign] of [[d.portA, 1], [d.portB, -1]]) {
        let id = `${coil.label.split(' (')[0]} ${port.name}`;
        while (used.has(id)) id = `${id}'`;
        used.add(id);
        terminals.push({ id, ...locator(port), currentA: sign * d.currentA, phaseDeg: d.phaseDeg });
      }
    }
    const next = { schema: 'vl3d.excitation.v1', ...(doc || {}), source: 'user', terminals };
    if (next.frequencyHz == null) next.frequencyHz = this.settings.frequencyHz;
    this.writtenSignature = this.driveSignature();
    try { ex.set(next, { source: 'user' }); } catch (error) { console.warn('EM field: excitation not written', error); }
  }

  onExcitationChanged() {
    if (!this.showField || this.coilsKey !== this.layoutKey) return;
    const before = this.driveSignature();
    this.applyExcitation();
    const after = this.driveSignature();
    this.panel.refresh();
    if (after === before) return;
    if (after === this.writtenSignature) return;
    this.update();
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
          kind: coil.kind, module: coil.module ?? null, portsGuessed: !!coil.portsGuessed,
          summary: this.coilSummary(coil).summary,
        };
      }),
      volume: v?.peakT ? { blocks: v.blocks.map((b) => ({ dims: [...b.dims], coils: b.coils.length, bbox: { min: [b.geometry.x0, b.geometry.y0], max: [b.geometry.x1, b.geometry.y1] } })), dims: [...v.blocks[0].dims], level: v.level, peakT: v.peakT } : null,
      keepOut: this.keepOut ? { thresholdT: this.keepOut.thresholdT, checked: this.keepOut.checked, entries: this.keepOut.entries.length } : null,
      recognized: this.coilsKey === this.layoutKey && this.coilsKey != null, recognition: this.recognition ? { ...this.recognition } : null,
      modules: (this.modules || []).map((m) => ({ hierPath: m.hierPath, kind: m.kind, source: m.source, matched: m.matched })),
      others: (this.passiveOthers || []).map((o) => ({ module: o.module, role: o.role, shapes: o.shapeIndices.length })),
      patternSource: this.patternSource || null, manual: this.manualList(), guesses: this.guesses ? this.guesses.length : null,
      affected: (this.keepOut?.entries || []).map((e) => ({ key: e.scope, kind: e.kind, count: e.shapeCount, peakT: e.maxB, flags: e.flags })),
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
    this.keepOut = null; this.volume = null;
    this.panel.refresh();
  }

  // Removes only what is there: with nothing drawn it touches neither the
  // host's colour layer nor the renderer (no extra frame on large layouts).
  clearOverlays() {
    const { api } = this;
    const drawn = this.renderers.length || this.labels.length || this.probeLabel || this.keepOutLabel || this.legendShown || this.highlighted;
    if (!drawn) return;
    this.labels.forEach((label) => label.remove?.());
    this.labels = [];
    this.probeLabel?.remove?.(); this.probeLabel = null;
    this.keepOutLabel?.remove?.(); this.keepOutLabel = null;
    this.renderers.forEach((renderer) => renderer.dispose());
    this.renderers = [];
    this.renderer = null;
    try { api.overlay.remove('field'); } catch { /* ignore */ }
    if (this.highlighted) { try { api.overlay.legend('em-keepout', null); } catch { /* ignore */ } }
    if (this.legendShown) { try { api.overlay.legend('field', null); } catch { /* ignore */ } }
    if (this.highlighted) { try { api.overlay.clearShapes('em-keepout'); } catch { /* ignore */ } }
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
    // A recognition still running was started with the previous list or patterns.
    this.cancelRecognition();
    this.coilCache.delete(this.layoutKey);
    this.coilsKey = null;
    this.coils = [];
    if (this.showField) this.update();
    else this.ensureCoils().catch((error) => { if (!error?.cancelled) console.warn('EM field: recognition failed', error); });
  }

  // ---- name patterns and the manual list -------------------------------------------------

  // Pattern table: edited in the panel (per browser) > profile electricalExtras.passivePatterns > built-in words.
  patternsInfo() {
    const user = this.load('patterns');
    if (user && typeof user === 'object') return { table: normalizePatterns(user), source: 'user' };
    let profile = null;
    try { profile = this.api.stack.extras?.()?.passivePatterns ?? null; } catch { profile = null; }
    if (typeof profile === 'string' && profile.trim()) return { table: normalizePatterns(parsePassivePatterns(profile)), source: 'profile' };
    if (profile && typeof profile === 'object') return { table: normalizePatterns(profile), source: 'profile' };
    return { table: normalizePatterns(DEFAULT_PASSIVE_PATTERNS), source: 'default' };
  }

  setPatterns(text) {
    try {
      if (text == null) this.api.storage?.set('patterns', undefined);
      else this.api.storage?.set('patterns', normalizePatterns(parsePassivePatterns(text)));
    } catch { /* storage is optional */ }
    this.redetect();
  }

  patternsText() {
    return formatPassivePatterns(this.patternsInfo().table);
  }

  manualList() {
    const list = this.load(`manual:${this.layoutKey || ''}`);
    return Array.isArray(list) ? list : [];
  }

  saveManual(list) {
    try { this.api.storage?.set(`manual:${this.layoutKey || ''}`, list); } catch { /* optional */ }
    this.redetect();
  }

  // Modules selected in the hierarchy become passives; without a module, the
  // selected net or trace result becomes a coil conductor.
  addSelectionAsPassive() {
    const { api } = this;
    const selection = api.selection.get();
    const list = this.manualList();
    if (selection.instancePaths?.length) {
      for (const hierPath of selection.instancePaths) {
        if (list.some((item) => item.type === 'module' && item.hierPath === hierPath)) continue;
        const filtered = list.filter((item) => !(item.type === 'exclude' && item.hierPath === hierPath));
        list.length = 0; list.push(...filtered);
        list.push({ type: 'module', hierPath, kind: passiveKind([hierPath.split('/').pop()], this.patternsInfo().table) });
      }
      this.saveManual(list);
      return true;
    }
    const layers = this.layers();
    const conductor = new Set(layers.filter((l) => isMetalLayer(l) || isViaLayer(l)).map((l) => upper(l.name)));
    let shapes = [];
    if (selection.tracedShapeIndices?.length) shapes = api.layout.shapes({ indices: selection.tracedShapeIndices });
    else if (selection.netKeys?.length) shapes = selection.netKeys.flatMap((netKey) => api.layout.shapes({ netKey }) || []);
    shapes = (shapes || []).filter((s) => conductor.has(upper(s.layer)));
    if (!shapes.length) { api.ui.toast('Select a module, a net or a trace result first', { kind: 'warn' }); return false; }
    list.push({ type: 'conductor', shapeIndices: shapes.map((s) => s.index), kind: 'inductor', label: `Selected conductor (${shapes.length} shapes)` });
    this.saveManual(list);
    return true;
  }

  // Kept for scripts written against the previous name.
  useSelection() { return this.addSelectionAsPassive(); }

  removePassive(coil) {
    const list = this.manualList();
    if (coil.module == null) {
      const first = coil.shapeIndices[0];
      this.saveManual(list.filter((item) => !(item.type === 'conductor' && item.shapeIndices?.includes(first))));
      return;
    }
    const kept = list.filter((item) => !(item.type === 'module' && item.hierPath === coil.module));
    if (coil.source !== 'user') kept.push({ type: 'exclude', hierPath: coil.module });
    this.saveManual(kept);
  }

  setModuleKind(modulePath, kind) {
    const list = this.manualList().filter((item) => !(item.type === 'module' && item.hierPath === modulePath));
    list.push({ type: 'module', hierPath: modulePath, kind });
    this.saveManual(list);
  }

  promoteOther(other) {
    const list = this.manualList();
    list.push({ type: 'conductor', shapeIndices: other.shapeIndices, kind: 'inductor', label: `${other.module || '(top cell)'} conductor` });
    this.saveManual(list);
  }

  exportManual() {
    const info = this.patternsInfo();
    return JSON.stringify({
      schema: 'vl3d.em-passives.v1', layout: this.layoutKey || '', items: this.manualList(),
      ...(info.source === 'user' ? { patterns: info.table } : {}),
    }, null, 1);
  }

  importManual(text) {
    const doc = JSON.parse(text);
    if (doc?.schema !== 'vl3d.em-passives.v1' || !Array.isArray(doc.items)) throw new Error('Not a vl3d.em-passives.v1 list');
    const items = doc.items.filter((item) => ['module', 'exclude', 'conductor'].includes(item?.type));
    if (doc.patterns) { try { this.api.storage?.set('patterns', normalizePatterns(doc.patterns)); } catch { /* optional */ } }
    this.saveManual(items);
    return items.length;
  }

  // ---- geometry guess (experimental, on demand) ------------------------------------------

  async guessFromGeometry() {
    const token = {};
    this.guessToken = token;
    this.guesses = null;
    this.panel.refresh();
    const coils = await this.collectAndRecognise(token, 'guess');
    if (this.guessToken !== token) return [];
    const known = new Set(this.coils.flatMap((coil) => coil.shapeIndices));
    this.guesses = coils.filter((coil) => !coil.shapeIndices.some((index) => known.has(index)));
    this.panel.refresh();
    return this.guesses;
  }

  acceptGuess(coil) {
    const list = this.manualList();
    list.push({ type: 'conductor', shapeIndices: coil.shapeIndices, kind: 'inductor', label: `Geometry guess (${coil.outerUm.toFixed(0)} um)` });
    this.guesses = (this.guesses || []).filter((g) => g !== coil);
    this.saveManual(list);
  }

  cancelRecognition() {
    this.recognitionToken = null;
    this.recognizing = null;
    this.recognizer.reset();
  }

  // Recognised coils for the current layout (cached per layout key).
  ensureCoils() {
    // Also reached through the passives service while the mode is off.
    const current = this.api.layout.info()?.key || '';
    if (current !== this.layoutKey && !this.showField) {
      this.cancelRecognition();
      this.layoutKey = current;
      this.coils = []; this.coilsKey = null; this.drive.clear();
    }
    const key = this.layoutKey;
    if (this.coilsKey === key) return Promise.resolve(this.coils);
    if (this.recognizing?.key === key) return this.recognizing.promise;
    const token = {};
    this.recognitionToken = token;
    const promise = (async () => {
      let coils = this.coilCache.get(key);
      if (!coils) {
        coils = await this.collectAndRecognise(token, 'names');
        if (this.recognitionToken !== token) throw cancelled();
        this.coilCache.set(key, coils);
        while (this.coilCache.size > 8) this.coilCache.delete(this.coilCache.keys().next().value);
      }
      this.coils = [...coils];
      coils.forEach((coil, k) => this.registerCoil(coil, k < 8));
      this.coilsKey = key;
      this.panel.refresh();
      return this.coils;
    })();
    this.recognizing = { key, promise };
    promise.finally(() => { if (this.recognizing?.promise === promise) this.recognizing = null; }).catch(() => {});
    return promise;
  }

  // Default: modules matched by name (device kinds, instance and cell names,
  // the top cell) plus the manual list; their conductor shapes are collected in
  // short slices, packed and split into windings in the worker. Nothing is
  // scanned when no module matches. mode 'guess': the experimental geometry
  // heuristic over the top metals (only on request).
  async collectAndRecognise(token, mode) {
    const { api } = this;
    const started = performance.now();
    const stats = { mode, modules: 0, scanned: 0, candidates: 0, slices: 0, maxSliceMs: 0, matchMs: 0, collectMs: 0, workerMs: 0, totalMs: 0 };
    const check = () => { if ((mode === 'guess' ? this.guessToken : this.recognitionToken) !== token) throw cancelled(); };
    const layers = this.layers();
    const data = api.layout.viewData?.() || api.layout.data();
    const conductor = new Set(layers.filter((l) => isMetalLayer(l) || isViaLayer(l)).map((l) => upper(l.name)));
    const skipLayers = new Set((this.settings.excludeLayers || []).map(upper));
    let modules = [];
    let top = null;
    if (mode === 'names') {
      const patterns = this.patternsInfo();
      const instances = (data?.instances || []).map((i) => ({ hierPath: i.hierPath, name: i.name, master: { cell: i.master?.cell || '' } }));
      const matched = await this.recognizer.match({
        instances, deviceScopes: data?.deviceScopes || {}, topCell: data?.cell || api.layout.info()?.cell || '',
        patterns: patterns.table, manual: this.manualList(),
      });
      check();
      modules = matched.modules;
      this.modules = modules;
      this.patternSource = patterns.source;
      stats.modules = modules.length;
      stats.matchMs = performance.now() - started;
    } else {
      top = topConductorLayers(layers, 3);
    }
    const conductorItems = mode === 'names' ? this.manualList().filter((item) => item.type === 'conductor') : [];
    this.recognition = { status: 'collecting', ...stats };
    const coils = [];
    let others = [];
    if (mode === 'guess' || modules.length) {
      const { shapeFootprints } = await import('../../geometry.js');
      check();
      const within = (path, m) => m.hierPath === '' || path === m.hierPath || path.startsWith(`${m.hierPath}/`);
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
            if (mode === 'names') {
              if (skipLayers.has(layer)) continue;
              const path = String(shape.hierPath || '');
              const m = modules.findIndex((module) => within(path, module));
              if (m < 0) continue;
              group = String(m);
            } else if (!top.has(layer)) continue;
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
        if (list.length > 20000) this.setStatus(`${mode === 'guess' ? 'Guessing from geometry' : 'Collecting passive modules'}… ${Math.round((100 * i) / list.length)}%`);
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
      const workerStart = performance.now();
      const progress = (fraction) => { if ((mode === 'guess' ? this.guessToken : this.recognitionToken) === token) this.setStatus(`Recognising… ${Math.round(100 * fraction)}%`); };
      const message = mode === 'guess'
        ? await this.recognizer.recognize(packed, plainLayers, [], pins, null, progress)
        : await this.recognizer.modules(packed, plainLayers, modules, modules.map((m) => pins.filter((p) => within(String(p.hierPath || ''), m))), progress);
      check();
      stats.workerMs = performance.now() - workerStart;
      coils.push(...message.coils);
      others = message.others || [];
    }
    for (const item of conductorItems) {
      const shapes = api.layout.shapes({ indices: item.shapeIndices }).filter((s) => conductor.has(upper(s.layer)));
      const coil = shapes.length ? coilFromConductor(shapes, layers, api.layout.pins?.() || [], { label: item.label || 'Selected conductor', kind: item.kind }) : null;
      if (coil) { coil.module = null; coils.push(coil); }
    }
    stats.totalMs = performance.now() - started;
    if (mode === 'names') {
      this.recognitionMs = stats.totalMs;
      this.passiveOthers = others;
      this.recognition = { status: 'done', ...stats, coils: coils.length };
    }
    this.setStatus('');
    return coils;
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

  // Field block of one region (fieldRegions): its box is already grown by
  // k x coil size laterally; vertically it spans the same distance.
  volumeGeometry(coils, region) {
    const { api } = this;
    let zMid = 0; let zCount = 0;
    const layers = new Map(this.layers().map((l) => [upper(l.name), l]));
    for (const coil of coils) {
      const main = layers.get(upper(coil.mainLayer));
      if (main) { zMid += 0.5 * (Number(main.zBottomUm) + Number(main.zTopUm)); zCount += 1; }
    }
    zMid = zCount ? zMid / zCount : 0;
    const size = region.padUm;
    const x0 = region.bbox.min[0]; const x1 = region.bbox.max[0];
    const y0 = region.bbox.min[1]; const y1 = region.bbox.max[1];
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
    if (this.inModeHost) this.applyExcitation();
    const coils = this.activeCoils();
    if (!coils.length) {
      this.clearOverlays();
      this.setStatus(this.coils.length ? 'No coil with two ports is enabled' : 'No inductor or transformer found: only the skin-depth table applies');
      this.panel.refresh();
      return;
    }
    const timings = {};
    try {
      this.setStatus('Solving the current distribution…');
      let t = performance.now();
      const analyses = [];
      for (const coil of coils) analyses.push(await this.analyze(coil, generation));
      timings.solveMs = performance.now() - t;
      // One field block per isolated coil; coils whose regions meet share a block.
      const regions = fieldRegions(coils, { k: this.settings.regionK });
      const blocks = regions.map((region) => {
        const members = region.members.map((i) => coils[i]);
        return { coils: members, analyses: region.members.map((i) => analyses[i]), geometry: this.volumeGeometry(members, region), region };
      });
      this.ensureRenderers(blocks.length);
      this.updateSkin();
      for (const level of ['coarse', 'fine']) {
        t = performance.now();
        for (let b = 0; b < blocks.length; b += 1) {
          const block = blocks[b];
          const dims = this.blockDims(block.geometry, level);
          const spec = this.spec(block.geometry, ...dims);
          const fields = [];
          for (let k = 0; k < block.coils.length; k += 1) {
            const g = block.geometry;
            const key = `${this.analysisKey(block.coils[k])}|${dims.join('x')}|${g.origin.map((v) => v.toFixed(3))}|${g.span.map((v) => v.toFixed(3))}`;
            let field = this.fields.get(key);
            if (!field) {
              this.setStatus(`Field (${level} ${dims.join('×')}, block ${b + 1}/${blocks.length}, coil ${k + 1}/${block.coils.length})…`);
              const message = await this.compute.volume(key, block.analyses[k].cells, spec, level);
              if (generation !== this.generation) return;
              field = message.field;
              this.fields.set(key, field);
            }
            fields.push(field);
          }
          Object.assign(block, { dims, spec, fields, level });
        }
        timings[`${level}Ms`] = performance.now() - t;
        this.volume = { blocks, coils, analyses, level };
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

  // Longer lateral side gets the full resolution, the other one proportionally.
  blockDims(geometry, level) {
    const n = this.settings.resolution;
    const full = level === 'coarse' ? Math.max(16, n >> 1) : n;
    const w = geometry.x1 - geometry.x0; const h = geometry.y1 - geometry.y0;
    const nx = w >= h ? full : Math.max(12, Math.round((full * w) / h));
    const ny = h >= w ? full : Math.max(12, Math.round((full * h) / w));
    return [nx, ny, level === 'coarse' ? Math.max(12, n >> 2) : Math.max(16, n >> 1)];
  }

  trimCaches() {
    while (this.fields.size > 12) this.fields.delete(this.fields.keys().next().value);
    while (this.analyses.size > 8) this.analyses.delete(this.analyses.keys().next().value);
  }

  // Currents/phases changed: recombine cached volumes without recomputing.
  recombine() {
    const volume = this.volume;
    if (!volume || !this.renderers.length) return;
    let peakT = 0;
    for (const block of volume.blocks) {
      const amplitudes = block.coils.map((coil) => this.drive.get(coil.key)?.currentA ?? 1);
      const phases = block.coils.map((coil) => ((this.drive.get(coil.key)?.phaseDeg || 0) * Math.PI) / 180);
      block.magnitude = combineMagnitude(block.fields, amplitudes, phases);
      block.peakT = percentile(block.magnitude, 0.995) || 1e-12;
      peakT = Math.max(peakT, block.peakT);
    }
    volume.peakT = peakT;
    this.updateKeepOut();
    const options = this.rendererOptions();
    volume.blocks.forEach((block, b) => {
      const renderer = this.renderers[b];
      renderer.rangeDb = 60;
      renderer.shellLevelsDb = this.shellLevels();
      renderer.setVolume({ magnitude: block.magnitude, dims: block.dims, mapping: block.geometry, peakT });
      renderer.setOptions(options);
    });
    const scale = displayScale(peakT, this.settings.unit);
    const keepOut = this.keepOut && this.settings.keepOut.shell ? `, keep-out ${formatField(this.keepOut.thresholdT, this.settings.unit)}` : '';
    this.legendShown = true;
    this.api.overlay.legend('field', {
      title: `${this.settings.unit === 'A/m' ? '|H|' : '|B|'} at ${this.currentSummary()}${keepOut}`, unit: scale.unit,
      min: scale.factor * peakT * 10 ** (-60 / 20), max: scale.factor * peakT, colormap: this.settings.colormap, log: true,
    });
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
      keepOutDb: this.keepOut && s.keepOut.shell && this.volume?.peakT ? 20 * Math.log10(this.keepOut.thresholdT / this.volume.peakT) : null,
    };
  }

  ensureRenderers(count) {
    const group = this.api.overlay.group('field');
    while (this.renderers.length < count) this.renderers.push(new FieldRenderer(this.api, group));
    while (this.renderers.length > count) this.renderers.pop().dispose();
    this.renderer = this.renderers[0] || null;
  }

  eachRenderer(fn) {
    this.renderers.forEach(fn);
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
      this.eachRenderer((renderer) => renderer.setOptions(this.rendererOptions()));
      if (name === 'colormap' && this.volume) this.recombine();
      this.api.requestRender();
    } else if (name === 'frequencyHz') {
      this.updateSkin();
      if (this.settings.edgeWeighting && this.showField) this.update();
    } else if (name === 'resolution' || name === 'edgeWeighting' || name === 'regionK') {
      if (this.showField) this.update();
    } else if (name === 'unit') {
      if (this.volume) this.recombine();
      this.panel.refresh();
    } else if (name === 'excludeLayers') {
      this.redetect();
    }
  }

  setDrive(coil, patch, { write = true } = {}) {
    const drive = this.drive.get(coil.key);
    Object.assign(drive, patch);
    if (!this.showField) { this.panel.refresh(); return; }
    if (write && this.inModeHost) this.writeExcitation();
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

  // ---- devices -----------------------------------------------------------------------------

  // Devices with their raw kinds (deviceScopes, else the host's list), for the keep-out grouping.
  deviceRecords() {
    const data = this.api.layout.viewData?.() || this.api.layout.data();
    const records = new Map();
    for (const [hierPath, scope] of Object.entries(data?.deviceScopes || {})) {
      if (scope && typeof scope === 'object' && scope.kind) records.set(hierPath, { hierPath, kind: String(scope.kind) });
    }
    for (const device of this.api.layout.devices?.() || []) {
      if (!records.has(device.hierPath) && device.kind && device.kind !== 'unknown') records.set(device.hierPath, { hierPath: device.hierPath, kind: device.kind });
    }
    return [...records.values()];
  }

  // ---- keep-out check ------------------------------------------------------------------------

  setKeepOut(patch) {
    this.settings.keepOut = { ...this.settings.keepOut, ...patch };
    this.save();
    this.updateKeepOut();
    if ('shell' in patch || 'kind' in patch || 'value' in patch) this.recombine();
    else this.panel.refresh();
  }

  keepOutThresholdT() {
    const ko = this.settings.keepOut;
    const peakT = this.volume?.peakT || 0;
    if (ko.kind === 'uT') return resolveThresholdT({ kind: 'T', value: Number(ko.value) * 1e-6 }, peakT);
    return resolveThresholdT({ kind: ko.kind, value: ko.value }, peakT);
  }

  // Shapes inside the field blocks only; the coils' own shapes are excluded.
  updateKeepOut() {
    const volume = this.volume;
    if (!volume?.peakT || !volume.blocks.every((b) => b.magnitude)) { this.keepOut = null; return; }
    const ko = this.settings.keepOut;
    const seen = new Set();
    const shapes = [];
    for (const block of volume.blocks) {
      const g = block.geometry;
      for (const shape of this.api.layout.shapes({ bbox: { min: [g.x0, g.y0], max: [g.x1, g.y1] } }) || []) {
        if (!seen.has(shape.index)) { seen.add(shape.index); shapes.push(shape); }
      }
    }
    const coilIndices = volume.coils.flatMap((coil) => coil.shapeIndices);
    const started = performance.now();
    this.keepOut = keepOutCheck({
      regions: volume.blocks.map((b) => ({ spec: b.spec, magnitude: b.magnitude })),
      shapes, layers: this.layers(), coilShapes: this.api.layout.shapes({ indices: coilIndices }),
      coils: volume.coils, devices: this.deviceRecords(), thresholdT: this.keepOutThresholdT(), groupBy: ko.groupBy,
      shieldIndices: new Set((this.passiveOthers || []).flatMap((o) => o.shapeIndices)),
      filters: {
        activeOnly: ko.activeOnly, ignoreGuardRings: ko.ignoreGuardRings, ignoreCoilLeads: ko.ignoreCoilLeads, ignoreShields: ko.ignoreShields !== false,
        layers: String(ko.layers || '').split(/[,\s]+/).filter(Boolean),
      },
    });
    this.keepOut.ms = performance.now() - started;
    this.keepOut.peakT = volume.peakT;
  }

  showKeepOutEntry(entry) {
    const { api } = this;
    const scale = displayScale(entry.maxB, this.settings.unit);
    this.highlighted = true;
    api.overlay.shapeScalars('em-keepout', { indices: entry.indices, values: entry.values.map((v) => v * scale.factor) }, {
      colormap: this.settings.colormap, log: true, dimOthers: true,
      legend: { title: `|B| on ${entry.scope}`, unit: scale.unit },
    });
    const text = `${entry.scope}\nmax ${formatField(entry.maxB, this.settings.unit)}${Number.isFinite(entry.minDistanceUm) ? ` · ${entry.minDistanceUm.toFixed(1)} µm from the coil` : ''}`;
    if (entry.at) {
      if (this.keepOutLabel) this.keepOutLabel.update({ at: entry.at, text });
      else this.keepOutLabel = api.overlay.label('em-keepout', { at: entry.at, text, kind: 'warn', anchor: 'top' });
    }
    try { api.camera.flyTo({ bbox: entry.bbox }, { padding: 1.5 }); } catch { /* optional */ }
    api.requestRender();
  }

  highlightKeepOut() {
    const entries = this.keepOut?.entries || [];
    if (!entries.length) { this.clearHighlight(); return; }
    const indices = entries.flatMap((e) => e.indices);
    const raw = entries.flatMap((e) => e.values);
    const scale = displayScale(Math.max(...raw), this.settings.unit);
    this.highlighted = true;
    this.api.overlay.shapeScalars('em-keepout', { indices, values: raw.map((v) => v * scale.factor) }, {
      colormap: this.settings.colormap, log: true, dimOthers: true,
      legend: { title: `|B| ≥ ${formatField(this.keepOut.thresholdT, this.settings.unit)} (keep-out)`, unit: scale.unit },
    });
    this.api.requestRender();
  }

  clearHighlight() {
    this.api.overlay.clearShapes('em-keepout');
    this.keepOutLabel?.remove?.(); this.keepOutLabel = null;
    this.highlighted = false;
    this.api.requestRender();
  }

  exportKeepOut(format = 'csv') {
    if (!this.keepOut) return '';
    const info = this.api.layout.info();
    const context = {
      layout: info?.key || '', drive: this.currentSummary(), frequencyHz: this.settings.frequencyHz,
      model: 'magnetostatic estimate (DC current distribution, Biot-Savart); no substrate eddy currents or proximity effect',
    };
    return format === 'json' ? keepOutJson(this.keepOut, context) : keepOutCsv(this.keepOut, { unit: this.settings.unit === 'A/m' ? 'A/m' : 'uT', context });
  }

  // ---- probes ----------------------------------------------------------------------------

  // Field block containing a point (null outside every block: nothing is shown there).
  blockAt(x, y, z) {
    return this.volume?.blocks.find((b) => {
      const g = b.geometry;
      return x >= g.x0 && x <= g.x1 && y >= g.y0 && y <= g.y1 && z >= g.zLo && z <= g.zHi;
    }) || null;
  }

  fieldAtPoint(x, y, z) {
    const block = this.blockAt(x, y, z);
    if (!block) return null;
    let rx = 0; let ry = 0; let rz = 0; let ix = 0; let iy = 0; let iz = 0;
    block.coils.forEach((coil, k) => {
      const d = this.drive.get(coil.key);
      const b = fieldAt(block.analyses[k].elements, x, y, z);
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
    if (this.renderers.length && this.settings.mode === 'slice' && Number.isFinite(event.clientX)) {
      const ray = this.api.camera.ray?.(event.clientX, event.clientY);
      let hit = null; let block = null;
      this.renderers.forEach((renderer, b) => {
        const candidate = ray ? renderer.raySlice(ray) : null;
        if (candidate && (!hit || candidate.distance < hit.distance)) { hit = candidate; block = this.volume.blocks[b]; }
      });
      const geometryCloser = hit && event.point ? this.api.stack.toWorld(event.point.x, event.point.y, event.point.zUm)
        .distanceTo(new this.api.THREE.Vector3(...ray.origin)) < hit.distance : false;
      if (hit && !geometryCloser) {
        const g = block.geometry;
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
    if (!this.renderers.length) return;
    this.eachRenderer((renderer) => renderer.setOptions({ lowQuality: !!moving && this.settings.mode === 'volume' }));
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
