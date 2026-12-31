// VL3D extension host: implements the Extension API (docs/EXTENSION_API.md) on top of the browser viewer.
// The viewer hands its internals over once through attachViewer(bridge); everything an extension can
// reach goes through the frozen `api` objects built here, so viewer internals can change behind them.
// Cost model: no listener, label, legend or overlay => every hook returns after one property check.
import * as THREE from '../vendor/three.module.min.js';
import { shapeFootprints } from './geometry.js';
import { createChangeLog } from './layout-changes.js';
import { mergeBBoxes } from './model.js';
import { requestPhysicalTrace } from './trace-client.js';
import {
  DEFAULT_COLORMAP, LUT_SIZE, colormapBytes, colormapCss, formatScalar, legendTicks, resolveStops, sampleStops,
  scalarRange, scalarToUnit,
} from './extension-colormap.js';
import {
  buildZMap, electricalProperties, normalizedDielectrics, normalizedSubstrate, yToZ, zToY,
} from './extension-stack.js';
import { terminalsForConductor, validateExcitation } from './extension-excitation.js';
import { createDock, createModeSwitcher, modeLabel, openExcitationDialog } from './extension-modes-ui.js';
import { combineOpacity, createArrows, createPointCloud } from './extension-primitives.js';
import { createKit } from './kit/index.js';
import { estimateTextWidth } from './label-layout.js';
import { createLegacyPassives } from './passives-legacy.js';
import { createUserStore } from './viewer/user-store.js';
import { emFieldLeftovers } from './passives-migration.js';
import { createPassivesService } from './viewer/passives.js'; // engine-services
import { createTechService } from './viewer/tech.js'; // engine-services
import { onTasksChanged, tasks } from './task-area.js';

export const EXTENSION_API_VERSION = 1;
const EVENT_TYPES = new Set([
  'layout:loaded', 'layout:cleared', 'selection:changed', 'pick', 'hover',
  'layers:changed', 'view:changed', 'camera:changed', 'camera:motion',
  'mode:changed', 'excitation:changed', 'view:option',
  'plugins:changed', // engine-platform
  'layout:reloaded', // [engine-render]
  'passives:changed', 'tech:changed', // engine-services
  'tasks:changed', 'tech:closed',
]);
// Overlays draw after the layout (three.js sorts by the nearest Group's renderOrder first), so
// transparent extension materials with depthTest:true / depthWrite:false are occluded by metal.
export const OVERLAY_RENDER_ORDER = 10;
const CAMERA_EVENT_INTERVAL_MS = 100;
const DIM_TOWARD_BACKGROUND = 0.72;
const hasDocument = typeof document !== 'undefined';
const globalScope = typeof window !== 'undefined' ? window : globalThis;

let bridge = null;
let viewerReadyResolve = null;
const viewerReadyPromise = new Promise((resolveReady) => { viewerReadyResolve = resolveReady; });
let bootPromise = null;
let bootResolve = null;
const bootDone = new Promise((resolveBoot) => { bootResolve = resolveBoot; });
const listeners = new Map();
const extensions = new Map();
const overlayGroups = new Map();
const labels = new Map();
const legends = new Map();
const selectionActions = new Map();
const toolbarButtons = new Map();
const panels = new Map();
const overlayRoot = new THREE.Group();
overlayRoot.name = 'vl3d-extension-overlays';
overlayRoot.userData.extensionRoot = true;
overlayRoot.renderOrder = OVERLAY_RENDER_ORDER;
let shapeLayer = null;
let loadedKey = '';
let layoutPresent = false;
const changeLog = createChangeLog();
let stackCache = null;
let lastSelection = null;
let lastCamera = new Float64Array(10).fill(Number.NaN);
let labelsDirty = false;
let cameraEventTimer = null;
let lastCameraEventAt = 0;
let pendingCoalesced = new Set();
let coalesceScheduled = false;
let moving = false;
let labelLayer = null;
let legendLayer = null;
let toastLayer = null;
let toolbarCluster = null;
const colormapCache = new Map();
const scratchColor = new THREE.Color();
const dimColor = new THREE.Color();
const scratchVector = new THREE.Vector3();

function warn(label, error) {
  console.warn(`[VL3D extensions] ${label}`, error);
}

function safely(label, fn, ...args) {
  try { return fn(...args); } catch (error) { warn(label, error); return undefined; }
}

function codedError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code.startsWith('VL3D-') ? code : `VL3D-${code}`;
  if (cause) error.cause = cause;
  return error;
}

function scopedKey(owner, name) {
  return `${owner}\u0000${String(name)}`;
}

function listenerCount(type) {
  return listeners.get(type)?.size || 0;
}

// Calls listeners of `type`; the payload factory runs only when somebody listens.
function emit(type, payload, onlyOwner = null) {
  const set = listeners.get(type);
  if (!set?.size) return;
  const value = typeof payload === 'function' ? payload() : (payload === undefined ? {} : payload); // hover may report null
  for (const entry of [...set]) {
    if (onlyOwner != null && entry.owner !== onlyOwner) continue;
    try { entry.handler(value); } catch (error) { warn(`'${type}' handler of ${entry.owner || 'window.VL3D'} threw`, error); }
  }
}

function emitCoalesced(type) {
  if (!listenerCount(type)) return;
  pendingCoalesced.add(type);
  if (coalesceScheduled) return;
  coalesceScheduled = true;
  queueMicrotask(() => {
    coalesceScheduled = false;
    const types = pendingCoalesced;
    pendingCoalesced = new Set();
    for (const pending of types) emit(pending, pending === 'view:changed' ? viewState : {});
  });
}

function requestRender() {
  bridge?.requestRender();
}

// ---- layout data -----------------------------------------------------------------------------

function viewData() { return bridge?.data() || null; }
function rawData() { return bridge?.electricalData() || null; }
function layoutIndex() { return bridge?.index() || null; }

function layoutInfo() {
  const data = viewData();
  const bounds = bridge?.bounds();
  if (!data || !bounds) return null;
  return {
    key: loadedKey || bridge.layoutKey(),
    library: data.library || '',
    cell: data.cell || '',
    view: data.view || 'layout',
    source: bridge.sourceName() || '',
    units: 'um',
    bounds: { minX: bounds.minX, minY: bounds.minY, maxX: bounds.maxX, maxY: bounds.maxY },
    shapeCount: Array.isArray(data.shapes) ? data.shapes.length : 0,
  };
}

// Key of the current layout when the server has its file (not for files opened in the browser).
// A stream import is published to the manifest under its library/cell/view; the server checks the
// shape count, and an unknown key falls back to sending the layout inline.
function serverLayoutKey() {
  if (!layoutPresent || !loadedKey || loadedKey.startsWith('local/')) return null;
  return loadedKey.startsWith('stream/') ? (bridge?.layoutKey() || null) : loadedKey;
}

function bboxCopy(bbox) {
  return bbox ? { min: [bbox.min[0], bbox.min[1]], max: [bbox.max[0], bbox.max[1]] } : null;
}

function pinRecord(pin) {
  return {
    name: pin.terminal || pin.name || '',
    netKey: pin.netKey || '',
    hierPath: pin.hierPath || '',
    layer: pin.layer || '',
    bbox: bboxCopy(pin.bbox),
    figureIndex: pin.figureIndex,
  };
}

function findPin(reference) {
  const pins = layoutIndex()?.pins || [];
  if (reference == null) return null;
  if (typeof reference === 'number') return pins.find((pin) => pin.figureIndex === reference) || null;
  if (Number.isInteger(reference.figureIndex)) {
    const exact = pins.find((pin) => pin.figureIndex === reference.figureIndex);
    if (exact) return exact;
  }
  const name = reference.name ?? reference.terminal;
  return pins.find((pin) => (name == null || pin.terminal === name || pin.name === name)
    && (reference.hierPath == null || pin.hierPath === reference.hierPath)
    && (reference.netKey == null || pin.netKey === reference.netKey)) || null;
}

function bboxIntersects(first, second) {
  return first && second && first.min[0] <= second.max[0] && first.max[0] >= second.min[0]
    && first.min[1] <= second.max[1] && first.max[1] >= second.min[1];
}

function shapeRecord(shape, index) {
  const footprints = shapeFootprints(shape).map((ring) => ring.map((point) => [Number(point[0]), Number(point[1])]));
  return {
    index,
    layer: shape.layer || '',
    net: shape.net || '',
    netKey: shape.netKey || '',
    hierPath: shape.hierPath || '',
    type: shape.type || '',
    bbox: bboxCopy(shape.bbox),
    footprints,
    ...(Array.isArray(shape.holes) && shape.holes.length ? { holes: shape.holes.map((ring) => ring.map((point) => [Number(point[0]), Number(point[1])])) } : {}),
  };
}

function queryShapes(query = {}) {
  const data = viewData();
  if (!data) return [];
  const shapes = data.shapes || [];
  const layer = query.layer != null ? String(query.layer).trim().toUpperCase() : null;
  const hierPath = query.hierPath != null ? String(query.hierPath).trim().replace(/\/+$/, '') : null;
  const bbox = query.bbox ? { min: [Math.min(query.bbox.min[0], query.bbox.max[0]), Math.min(query.bbox.min[1], query.bbox.max[1])], max: [Math.max(query.bbox.min[0], query.bbox.max[0]), Math.max(query.bbox.min[1], query.bbox.max[1])] } : null;
  let candidates;
  if (query.indices != null) candidates = [...query.indices].map(Number).filter((index) => Number.isInteger(index) && index >= 0 && index < shapes.length).map((index) => shapes[index]);
  else if (query.netKey) candidates = layoutIndex()?.shapesByNet.get(query.netKey) || [];
  else candidates = shapes;
  const result = [];
  for (const shape of candidates) {
    if (query.netKey && shape.netKey !== query.netKey) continue;
    if (layer && shape.layer !== layer) continue;
    if (hierPath != null && shape.hierPath !== hierPath
      && (query.hierPathExact === true || !String(shape.hierPath || '').startsWith(`${hierPath}/`))) continue;
    if (bbox && !bboxIntersects(shape.bbox, bbox)) continue;
    result.push(shapeRecord(shape, Number.isInteger(shape.shapeIndex) ? shape.shapeIndex : shapes.indexOf(shape)));
  }
  return result;
}

const DEVICE_KIND = { mos: 'mos', bipolar: 'bipolar', diode: 'diode', capacitor: 'capacitor', resistor: 'resistor', inductor: 'inductor' };

function subtreeMatch(path, wanted, exact) {
  const value = String(path || '');
  return value === wanted || (!exact && value.startsWith(`${wanted}/`));
}

function layoutInstances(filter = {}) {
  const index = layoutIndex();
  if (!index) return [];
  const wanted = filter.hierPath != null ? String(filter.hierPath).trim().replace(/\/+$/, '') : null;
  const master = filter.master != null ? String(filter.master) : null;
  const result = [];
  for (const instance of index.instancesByPath.values()) {
    if (wanted != null && !subtreeMatch(instance.hierPath, wanted, filter.hierPathExact === true)) continue;
    const cell = instance.master?.cell || '';
    const library = instance.master?.library || '';
    if (master != null && master !== cell && master !== `${library}/${cell}`) continue;
    result.push({
      hierPath: instance.hierPath || '',
      name: instance.name || String(instance.hierPath || '').split('/').pop(),
      masterCell: cell,
      masterLibrary: library,
      bbox: bboxCopy(instance.bbox),
      depth: Number.isFinite(instance.depth) ? instance.depth : String(instance.hierPath || '').split('/').length - 1,
    });
  }
  return result;
}

// Text labels carried by stream imports (`labels` in the layout JSON); [] when the layout has none.
function layoutLabels(filter = {}) {
  const labels = Array.isArray(rawData()?.labels) ? rawData().labels : [];
  const layer = filter.layer != null ? String(filter.layer).trim().toUpperCase() : null;
  const text = filter.text;
  return labels.filter((label) => label && typeof label === 'object'
    && (layer == null || String(label.layer || '').toUpperCase() === layer)
    && (text == null || (text instanceof RegExp ? text.test(String(label.text ?? '')) : String(label.text ?? '') === String(text))))
    .map((label) => ({ ...label }));
}

async function profileSource() {
  const technology = viewData()?.technology;
  const id = typeof technology === 'object' ? String(technology?.profile || '') : String(technology || '');
  if (!id) return null;
  try {
    const response = await fetch(new URL(`../../api/profiles/source?id=${encodeURIComponent(id)}`, import.meta.url), { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = await response.json();
    return typeof payload?.path === 'string' && payload.path ? { id: String(payload.id || id), path: payload.path } : null;
  } catch {
    return null; // static deployment
  }
}

function layoutDevices() {
  const data = viewData();
  if (!data) return [];
  const scopes = data.deviceScopes && typeof data.deviceScopes === 'object' ? data.deviceScopes : null;
  const result = [];
  for (const instance of data.instances || []) {
    const scope = scopes?.[instance.hierPath];
    if (scope && ['module', 'geometry'].includes(scope.kind)) continue;
    result.push({
      hierPath: instance.hierPath || '',
      kind: DEVICE_KIND[scope?.kind] || 'unknown',
      cell: instance.master?.cell || scope?.master?.cell || '',
      bbox: bboxCopy(instance.bbox),
    });
  }
  return result;
}

async function layoutSourcePath() {
  const info = layoutInfo();
  if (!info || info.key.startsWith('local/')) return null; // dropped/opened browser files have no server path
  try {
    const url = new URL(`../../api/layouts/source?key=${encodeURIComponent(info.key)}`, import.meta.url);
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = await response.json();
    return typeof payload?.path === 'string' && payload.path ? payload.path : null;
  } catch {
    return null;
  }
}

// ---- layer stack -----------------------------------------------------------------------------

function stack() {
  const data = viewData();
  if (!data || !bridge) return null;
  const meta = bridge.layerMeta();
  const slope = bridge.worldUnitsPerUm();
  if (stackCache && stackCache.data === data && stackCache.meta === meta && stackCache.slope === slope) return stackCache;
  const faces = [];
  for (const [name, layer] of meta) {
    if (bridge.isAuxiliaryLayer(layer) || bridge.isConnectorLayer(name) || layer.stackSource === 'unresolved') continue;
    const y0 = bridge.layerBaseY(name);
    faces.push({ zBottomUm: layer.base, zTopUm: layer.base + layer.thickness, y0, y1: y0 + bridge.layerVisualHeight(name) });
  }
  stackCache = { data, meta, slope, map: buildZMap(faces, slope) };
  return stackCache;
}

function toWorld(x, y, zUm, target = new THREE.Vector3()) {
  const state = stack();
  if (!state) return target.set(Number.NaN, Number.NaN, Number.NaN);
  return target.set(bridge.worldX(Number(x)), zToY(state.map, zUm), bridge.worldZ(Number(y)));
}

// [engine-render] toWorld for many points: the stack is looked up once. Same results, bit for bit.
function toWorldPrepared() {
  const state = stack(), bounds = bridge?.bounds();
  if (!state || !bounds) return toWorld;
  return (x, y, zUm, target) => target.set(x - bounds.centerX, zToY(state.map, zUm), -(y - bounds.centerY));
}
const mapPoint = Object.assign((x, y, zUm, target) => toWorld(x, y, zUm, target), { prepare: toWorldPrepared });

function fromWorld(input) {
  const point = Array.isArray(input) ? { x: Number(input[0]), y: Number(input[1]), z: Number(input[2]) } : input;
  const state = stack();
  const bounds = bridge?.bounds();
  if (!state || !bounds) return null;
  return { x: point.x + bounds.centerX, y: bounds.centerY - point.z, zUm: yToZ(state.map, point.y) };
}

function approximateLayer(layer, technology) {
  return layer.approximate === true || layer.geometryApproximate === true
    || /fallback/i.test(String(layer.thicknessSource || ''))
    || !(Number.isFinite(Number(layer.zBottomUm)) && Number.isFinite(Number(layer.zTopUm)))
    || (Array.isArray(technology?.approximateLayers) && technology.approximateLayers.some((entry) => String(entry?.name ?? entry).toUpperCase() === layer.name));
}

// The layers as they are drawn, or as the layout file has them (the technology table is made from these).
const stackLayers = () => (viewData() && bridge ? stackOf(viewData(), bridge.layerMeta()) : []);
function fileLayers() {
  const file = bridge?.fileStack?.();
  return file ? stackOf({ layers: file.layers, technology: file.technology }, bridge.layerMetaOf(file.layers)) : stackLayers();
}
function stackOf(data, meta) {
  const present = new Set((data.layers || []).map((layer) => String(layer.name).toUpperCase()));
  return (data.layers || []).map((layer) => {
    const resolved = meta.get(layer.name) || layer;
    const base = Number(resolved.base ?? 0);
    const thickness = Number(resolved.thickness ?? 0);
    const record = {
      name: layer.name,
      semantic: bridge.layerSemantic(layer) || String(layer.semantic || layer.kind || 'other').toLowerCase(),
      zBottomUm: base,
      zTopUm: base + thickness,
      thicknessUm: thickness,
      approximate: approximateLayer(layer, data.technology),
      visible: bridge.layerVisible(layer.name),
      electrical: electricalProperties(layer),
    };
    const metal = bridge.metalNumber(layer);
    if (metal != null) record.metal = metal;
    if (layer.lowerLayer) record.lowerLayer = layer.lowerLayer;
    if (layer.upperLayer) record.upperLayer = layer.upperLayer;
    // A cut may land on several layers: those of them that the layout has.
    for (const key of ['lowerLayers', 'upperLayers']) {
      const list = Array.isArray(layer[key]) ? layer[key].filter((name) => present.has(String(name).toUpperCase())) : [];
      if (list.length > 1) record[key] = list;
    }
    return record;
  });
}

function worldSpan(layerName) {
  if (!bridge || !viewData()) return null;
  const name = String(layerName ?? '').trim().toUpperCase();
  if (!bridge.layerMeta().has(name)) return null;
  if (bridge.isConnectorLayer(name)) {
    const span = bridge.connectorSpan(name);
    return { y0: span.bottom, y1: span.top };
  }
  const y0 = bridge.layerBaseY(name);
  return { y0, y1: y0 + bridge.layerVisualHeight(name) };
}

function zRange() {
  const layers = stackLayers().filter((layer) => !bridge.isAuxiliaryLayer(bridge.layerMeta().get(layer.name) || layer));
  if (!layers.length) return null;
  return {
    minUm: Math.min(...layers.map((layer) => layer.zBottomUm)),
    maxUm: Math.max(...layers.map((layer) => layer.zTopUm)),
  };
}

// ---- selection ---------------------------------------------------------------------------------

function traceStatus(state) {
  if (state.tracePending) return 'running';
  const result = state.traceResult;
  if (!result) return '';
  if (result.complete === true && result.status === 'complete') return 'complete';
  return result.status === 'complete' ? 'incomplete' : String(result.status || 'incomplete');
}

function selectionSnapshot() {
  if (!bridge) return { netKeys: [], instancePaths: [], pin: null, tracedShapeIndices: [], traceStatus: '' };
  const state = bridge.selection();
  const instancePaths = [...state.instancePaths];
  if (state.instancePath && !instancePaths.includes(state.instancePath)) instancePaths.push(state.instancePath);
  const pin = state.record?.kind === 'pin' ? state.record.pin : null;
  const shape = state.record && state.record.kind !== 'pin' ? (state.record.shape || state.record.source) : null;
  return {
    netKeys: [...state.netKeys],
    instancePaths,
    pin: pin ? { name: pin.terminal, netKey: pin.netKey || '', hierPath: pin.hierPath || '', layer: pin.layer || '', bbox: bboxCopy(pin.bbox), figureIndex: pin.figureIndex } : null,
    ...(Number.isInteger(shape?.shapeIndex) ? { shapeIndex: shape.shapeIndex } : {}),
    tracedShapeIndices: [...state.traceIndices],
    traceStatus: traceStatus(state),
  };
}

function joinedSet(set) {
  return set.size ? [...set].join('\n') : '';
}

function selectionChanged() {
  const state = bridge.selection();
  const next = {
    nets: joinedSet(state.netKeys),
    paths: joinedSet(state.instancePaths),
    path: state.instancePath,
    record: state.record,
    traceResult: state.traceResult,
    traceSize: state.traceIndices.size,
    pending: state.tracePending,
  };
  const previous = lastSelection;
  lastSelection = next;
  return !previous || Object.keys(next).some((key) => previous[key] !== next[key]);
}

function renderSelectionActions() {
  if (!hasDocument || !selectionActions.size) return;
  const container = document.getElementById('selectionActions');
  if (!container) return;
  container.querySelectorAll('[data-extension-action]').forEach((element) => element.remove());
  const selection = selectionSnapshot();
  for (const action of selectionActions.values()) {
    const visible = safely(`selectionAction ${action.id} when()`, () => action.when ? action.when(selection) : true);
    if (!visible) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    if (action.title) button.title = action.title;
    button.dataset.extensionAction = `${action.owner}:${action.id}`;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      Promise.resolve().then(() => action.run(selectionSnapshot())).catch((error) => {
        warn(`selectionAction ${action.id} failed`, error);
        showToast(`${action.label} failed: ${error?.message || error}`, { kind: 'error' });
      });
    });
    container.append(button);
  }
}

async function physicalTrace(options = {}) {
  const data = viewData();
  const raw = rawData();
  if (!data || !raw) throw codedError('E9003', 'No layout is loaded');
  let pins = [];
  if (options.pin != null) {
    const pin = findPin(options.pin);
    if (!pin) throw codedError('E9003', 'The requested pin was not found in the loaded layout');
    pins = [raw.pins?.[pin.figureIndex] || pin];
  } else if (Number.isInteger(options.shapeIndex)) {
    const shape = data.shapes?.[options.shapeIndex];
    if (!shape) throw codedError('E9003', `Shape ${options.shapeIndex} does not exist`);
    const source = raw.shapes?.[options.shapeIndex] || shape;
    // A seed figure identical to the shape's own geometry always touches that shape.
    pins = [{ ...source, terminal: `shape-${options.shapeIndex}`, name: `shape-${options.shapeIndex}`, layer: shape.layer, hierPath: shape.hierPath, purpose: 'pin', source: 'extension-seed' }];
  } else {
    throw codedError('E9003', 'trace.physical needs a pin or a shapeIndex');
  }
  const scopePaths = options.scope === 'selection' ? [...bridge.selection().instancePaths] : null;
  if (scopePaths && !scopePaths.length) throw codedError('E9003', 'trace.physical scope "selection" needs a selected module');
  const result = await requestPhysicalTrace({ layout: raw, pins, scopePaths, layoutKey: serverLayoutKey() }, { signal: options.signal });
  return {
    status: result?.complete === true && result?.status === 'complete' ? 'complete' : String(result?.status || 'incomplete'),
    shapeIndices: Array.isArray(result?.shapeIndices) ? [...result.shapeIndices] : [],
    diagnostics: { reason: result?.reason || '', warnings: Array.isArray(result?.warnings) ? result.warnings : [], seedComponentCount: result?.seedComponentCount ?? null },
  };
}

// ---- camera ------------------------------------------------------------------------------------

function vectorOf(value) {
  if (!value) return null;
  const parts = Array.isArray(value) ? value : [value.x, value.y, value.z];
  return parts.length === 3 && parts.every((entry) => Number.isFinite(Number(entry))) ? new THREE.Vector3(...parts.map(Number)) : null;
}

function cameraGet() {
  if (!bridge) return null;
  return { position: bridge.camera.position.toArray(), target: bridge.controls.target.toArray() };
}

function cameraSet(view, options = {}) {
  if (!bridge || !view) return;
  const position = vectorOf(view.position);
  const target = vectorOf(view.target) || bridge.controls.target.clone();
  if (!position) throw codedError('E9003', 'camera.set needs a world position [x, y, z]');
  bridge.setCameraView(position, target, { animate: options.animate === true });
}

// World-space picking ray through a viewport pixel (client coordinates, like pointer events).
function cameraRay(clientX, clientY) {
  if (!bridge?.canvas) return null;
  const rect = bridge.canvas.getBoundingClientRect();
  const pointer = new THREE.Vector2(
    ((Number(clientX) - rect.left) / Math.max(1, rect.width)) * 2 - 1,
    -((Number(clientY) - rect.top) / Math.max(1, rect.height)) * 2 + 1,
  );
  bridge.camera.updateMatrixWorld();
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(pointer, bridge.camera);
  return { origin: raycaster.ray.origin.toArray(), direction: raycaster.ray.direction.toArray() };
}

function paddedBBox(bbox, padding) {
  const factor = Number.isFinite(Number(padding)) ? Math.max(0, Number(padding)) : 0;
  if (!factor) return bbox;
  const dx = (bbox.max[0] - bbox.min[0]) * factor / 2;
  const dy = (bbox.max[1] - bbox.min[1]) * factor / 2;
  return { min: [bbox.min[0] - dx, bbox.min[1] - dy], max: [bbox.max[0] + dx, bbox.max[1] + dy] };
}

function cameraFlyTo(target = {}, options = {}) {
  if (!bridge || !viewData()) return;
  const bounds = bridge.bounds();
  const bbox = target.bbox || { min: [bounds.minX, bounds.minY], max: [bounds.maxX, bounds.maxY] };
  // Only an explicit `animate: true` flies where the viewer would jump (no GPU, reduced motion excepted).
  const animate = options.animate === true ? 'always' : options.animate !== false;
  // [engine-render] with zUm the view turns around that height; without it around the middle of the stack.
  const targetY = target.zUm != null && Number.isFinite(Number(target.zUm)) ? toWorld(0, 0, Number(target.zUm)).y : undefined;
  bridge.focusBBox(paddedBBox(bbox, options.padding), { animate, targetY });
}

// ---- overlays ------------------------------------------------------------------------------------

function disposeObject(object) {
  object.traverse((child) => {
    if (child.isInstancedMesh) child.dispose(); // instance buffers are not part of the geometry
    child.geometry?.dispose?.();
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if (!material) continue;
      for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
      material.dispose?.();
    }
  });
}

function overlayGroup(owner, name, options = {}) {
  const key = scopedKey(owner, name);
  const existing = overlayGroups.get(key);
  if (existing) {
    if (options.persist != null) existing.persist = options.persist === true;
    return existing.group;
  }
  const group = new THREE.Group();
  group.name = `${owner || 'VL3D'}:${name}`;
  group.userData.extension = owner;
  group.renderOrder = OVERLAY_RENDER_ORDER; // nested groups reset the group order; keep it above the layout
  overlayRoot.add(group);
  overlayGroups.set(key, { owner, name: String(name), group, persist: options.persist === true });
  trackForMode(owner, 'groups', key);
  return group;
}

function removeGroup(key) {
  const entry = overlayGroups.get(key);
  if (!entry) return false;
  entry.group.removeFromParent();
  disposeObject(entry.group);
  overlayGroups.delete(key);
  primitives.delete(key);
  return true;
}

function removeOverlay(owner, name) {
  const key = scopedKey(owner, name);
  let changed = removeGroup(key);
  if (labels.has(key)) { removeLabel(key); changed = true; }
  if (legends.has(key)) { setLegend(owner, name, null); changed = true; }
  if (shapeLayer?.owner === owner && shapeLayer.name === String(name)) { clearShapeLayer(); changed = true; }
  if (clearOpacity(owner, name)) changed = true;
  if (changed) requestRender();
}

function colormap(nameOrStops = DEFAULT_COLORMAP) {
  const cacheKey = typeof nameOrStops === 'string' ? nameOrStops.trim().toLowerCase() : null;
  if (cacheKey && colormapCache.has(cacheKey)) return colormapCache.get(cacheKey);
  const stops = resolveStops(nameOrStops);
  // Linear-space RGB lookup table used for vertex/instance colours (three.js works in linear sRGB).
  const lut = new Float32Array(LUT_SIZE * 3);
  const rgb = [0, 0, 0];
  for (let index = 0; index < LUT_SIZE; index += 1) {
    sampleStops(stops, index / (LUT_SIZE - 1), rgb);
    scratchColor.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
    lut[index * 3] = scratchColor.r; lut[index * 3 + 1] = scratchColor.g; lut[index * 3 + 2] = scratchColor.b;
  }
  let texture = null;
  const api = Object.freeze({
    sample(t, target = new THREE.Color()) {
      sampleStops(stops, Number(t), rgb);
      return target.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
    },
    texture() {
      if (!texture) {
        texture = new THREE.DataTexture(colormapBytes(stops), LUT_SIZE, 1, THREE.RGBAFormat);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.magFilter = THREE.LinearFilter;
        texture.minFilter = THREE.LinearFilter;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;
        texture.needsUpdate = true;
      }
      return texture;
    },
    css(direction = 'to right') { return colormapCss(stops, direction); },
    lut,
  });
  if (cacheKey) colormapCache.set(cacheKey, api);
  return api;
}

function shapeIndexOf(record) {
  const shape = record.shape || record.source;
  return Number.isInteger(shape?.shapeIndex) ? shape.shapeIndex : -1;
}

// Fill colours are multiplied by the render style's surface tint (dark in Metal). Heat-map fills are
// scaled back up so a colormap reads the same in every style; edges are untinted and stay as they are.
function fillGain() {
  const tint = bridge?.surfaceTint?.();
  if (!tint) return 1;
  const luminance = 0.2126 * tint.r + 0.7152 * tint.g + 0.0722 * tint.b;
  return Math.min(12, Math.max(1, 0.55 / Math.max(luminance, 1e-3)));
}

// Called by the viewer's colour pass for every record while a shape layer is active.
// Returns true when `target` holds the final colour, a colour to use as the dimmed base, or null.
function shapeColorOverride(record, baseColor, target, fill = false) {
  const layer = shapeLayer;
  if (!layer) return null;
  const members = record.records?.length ? record.records : null;
  let index = shapeIndexOf(record);
  if (members) {
    index = -1;
    for (const member of members) {
      const candidate = shapeIndexOf(member);
      if (candidate >= 0 && layer.mask[candidate]) { index = candidate; break; }
    }
  }
  if (index >= 0 && index < layer.mask.length && layer.mask[index]) {
    const offset = index * 3;
    target.setRGB(layer.colors[offset], layer.colors[offset + 1], layer.colors[offset + 2]);
    if (fill && layer.gain !== 1) target.multiplyScalar(layer.gain);
    return true;
  }
  if (!layer.fade || !baseColor) return null;
  scratchColor.copy(layer.fade.color);
  if (fill) scratchColor.multiplyScalar(layer.gain);
  return dimColor.copy(baseColor).lerp(scratchColor, layer.fade.amount);
}

// [engine-render] `dimOthers`: false, true (towards the background), 0..1 (how far) or { color?, strength? }. The
// viewer fades the other shapes while drawing; the colour follows the theme when none is given.
function fadeOf(dimOthers, layer) {
  if (dimOthers == null || dimOthers === false || dimOthers === 0) return null;
  const { color = null, strength = typeof dimOthers === 'number' ? dimOthers : DIM_TOWARD_BACKGROUND } = typeof dimOthers === 'object' ? dimOthers : {};
  const amount = Number(strength);
  if (!Number.isFinite(amount)) throw codedError('E9003', 'dimOthers.strength must be a number from 0 to 1');
  const own = color == null ? null : new THREE.Color(color);
  const background = new THREE.Color();
  return { amount: Math.min(1, Math.max(0, amount)), get color() { return own || background.set(bridge.themeBackground()); }, get gain() { return layer.gain; } };
}

function installShapeLayer(layer) {
  if (layer) layer.gain = fillGain();
  if (shapeLayer?.legendKey && shapeLayer.legendKey !== layer?.legendKey) {
    const previous = shapeLayer;
    setLegend(previous.owner, previous.name, null);
  }
  shapeLayer = layer;
  if (layer) layer.fade = fadeOf(layer.dimOthers, layer);
  bridge?.setShapeColorOverride(layer ? shapeColorOverride : null, true, layer ? layer.shaded : null, layer ? layer.fade : null);
  requestRender();
}

function clearShapeLayer(refresh = true) {
  if (!shapeLayer) return;
  const previous = shapeLayer;
  shapeLayer = null;
  if (previous.legendKey) setLegend(previous.owner, previous.name, null);
  bridge?.setShapeColorOverride(null, refresh);
  if (refresh) requestRender();
}

function shapeCount() {
  return viewData()?.shapes?.length || 0;
}

function shapeScalars(owner, name, input = {}, options = {}) {
  const count = shapeCount();
  if (!count) return null;
  const indices = input.indices || [];
  const values = input.values || [];
  if (indices.length !== values.length) throw codedError('E9003', 'shapeScalars needs indices and values of equal length');
  const range = scalarRange(values, options);
  const map = colormap(options.colormap || DEFAULT_COLORMAP);
  const mask = new Uint8Array(count);
  const colors = new Float32Array(count * 3);
  const shaded = []; // indices actually coloured: lets the viewer recolour only these shapes
  const lut = map.lut;
  const top = LUT_SIZE - 1;
  let applied = 0;
  for (let item = 0; item < indices.length; item += 1) {
    const index = indices[item];
    if (!(index >= 0 && index < count) || index !== Math.floor(index)) continue;
    const t = scalarToUnit(values[item], range);
    if (Number.isNaN(t)) continue;
    const lutOffset = Math.round(t * top) * 3;
    const offset = index * 3;
    colors[offset] = lut[lutOffset]; colors[offset + 1] = lut[lutOffset + 1]; colors[offset + 2] = lut[lutOffset + 2];
    if (!mask[index]) { applied += 1; shaded.push(index); }
    mask[index] = 1;
  }
  const legend = options.legend ? { title: options.legend.title || String(name), unit: options.legend.unit || '', min: range.min, max: range.max, colormap: options.colormap || DEFAULT_COLORMAP, log: range.log, marks: options.legend.marks } : null;
  installShapeLayer({ owner, name: String(name), mask, colors, shaded, count: applied, dimOthers: options.dimOthers, legendKey: legend ? scopedKey(owner, name) : null });
  if (legend) setLegend(owner, name, legend);
  return { applied, min: range.min, max: range.max };
}

function shapeColors(owner, name, input = {}, options = {}) {
  const count = shapeCount();
  if (!count) return null;
  const indices = input.indices || [];
  const colorsIn = input.colors || [];
  if (indices.length !== colorsIn.length) throw codedError('E9003', 'shapeColors needs indices and colors of equal length');
  const mask = new Uint8Array(count);
  const colors = new Float32Array(count * 3);
  const shaded = []; // indices actually coloured: lets the viewer recolour only these shapes
  let applied = 0;
  for (let item = 0; item < indices.length; item += 1) {
    const index = indices[item];
    if (!(index >= 0 && index < count) || index !== Math.floor(index)) continue;
    scratchColor.set(colorsIn[item]);
    const offset = index * 3;
    colors[offset] = scratchColor.r; colors[offset + 1] = scratchColor.g; colors[offset + 2] = scratchColor.b;
    if (!mask[index]) { applied += 1; shaded.push(index); }
    mask[index] = 1;
  }
  installShapeLayer({ owner, name: String(name), mask, colors, shaded, count: applied, dimOthers: options.dimOthers, legendKey: null });
  return { applied };
}

function clearShapes(owner, name) {
  clearOpacity(owner, name);
  if (!shapeLayer || shapeLayer.owner !== owner) return;
  if (name != null && shapeLayer.name !== String(name)) return;
  clearShapeLayer();
}

// ---- engine-platform: shape opacity, point clouds, arrows ------------------------------------------------
// Points and arrows live in an ordinary overlay group of the same name, so overlay.remove(name), the mode
// clean-up and layout changes treat them like any other overlay.
const primitives = new Map(); // overlay group key -> { rebuild }
const opacityLayers = new Map(); // scoped key -> { owner, indices, opacity }

function applyOpacity() {
  const layers = [...opacityLayers.values()];
  const levels = combineOpacity(layers, shapeCount());
  bridge?.setShapeTransparency?.(levels, levels ? [...new Set(layers.flatMap((layer) => layer.indices))] : null);
  requestRender();
}

function shapeOpacity(owner, name, input = {}) {
  if (!shapeCount()) return null;
  const indices = Array.from(input.indices || [], Number).filter((index) => Number.isInteger(index) && index >= 0 && index < shapeCount());
  const { opacity } = input;
  if (typeof opacity !== 'number' && opacity?.length !== input.indices?.length) throw codedError('E9003', 'shapeOpacity needs opacity: a number 0..1, or one per index');
  if (typeof opacity === 'number' ? !Number.isFinite(opacity) : indices.length !== input.indices.length) throw codedError('E9003', 'shapeOpacity needs finite opacities and valid shape indices');
  const key = scopedKey(owner, name);
  opacityLayers.set(key, { owner, indices, opacity });
  trackForMode(owner, 'opacity', key);
  applyOpacity();
  return { applied: indices.length };
}

function clearOpacity(owner, name = null) {
  let changed = false;
  for (const [key, layer] of [...opacityLayers]) if (layer.owner === owner && (name == null || key === scopedKey(owner, name))) changed = opacityLayers.delete(key);
  if (changed) applyOpacity();
  return changed;
}

function numberArray(value, label, length = null) {
  if (value == null || !Number.isInteger(value.length)) throw codedError('E9003', `${label} must be an array of numbers`);
  if (length != null && value.length !== length) throw codedError('E9003', `${label} needs ${length} numbers, got ${value.length}`);
  return Float32Array.from(value);
}

function mountPrimitive(owner, name, primitive, options) {
  const key = scopedKey(owner, name);
  removeGroup(key);
  const group = overlayGroup(owner, name);
  if (options.hideWhileMoving) group.userData.hideWhileMoving = true;
  primitive.object.name = String(name);
  primitive.object.userData.vl3dPrimitive = true;
  group.add(primitive.object);
  primitives.set(key, primitive);
  return { key, live: () => primitives.get(key) === primitive };
}

function primitiveLegend(owner, name, options, range) {
  if (options.legend && range) {
    setLegend(owner, name, { title: options.legend.title || String(name), unit: options.legend.unit || '', min: range.min, max: range.max, colormap: options.colormap || DEFAULT_COLORMAP, log: range.log, marks: options.legend.marks });
  } else if (legends.has(scopedKey(owner, name))) setLegend(owner, name, null);
}

function pointCloud(owner, name, data = {}, initial = {}) {
  if (!viewData()) return null;
  const positions = numberArray(data.positions, 'positions');
  if (positions.length % 3) throw codedError('E9003', 'positions must hold x, y, zUm triples');
  let options = { ...initial };
  const cloud = createPointCloud({ positions, values: numberArray(data.values, 'values', positions.length / 3), options, texture: colormap(options.colormap || DEFAULT_COLORMAP).texture(), mapPoint });
  const { key, live } = mountPrimitive(owner, name, cloud, options);
  // Behind metal unless asked otherwise, also while a focus or the selection shows through it (render-loop.js).
  const showThrough = () => { overlayGroups.get(key).group.userData.xray = options.xray === true; };
  showThrough();
  primitiveLegend(owner, name, options, cloud.range);
  requestRender();
  return Object.freeze({
    get count() { return cloud.values.length; },
    get range() { return cloud.range; },
    update(patch = {}) {
      if (!live()) return;
      const { positions: nextPositions, values: nextValues, ...rest } = patch;
      if (nextPositions || nextValues) {
        const moved = nextPositions ? numberArray(nextPositions, 'positions') : null;
        const points = (moved || cloud.positions).length / 3;
        if (!Number.isInteger(points)) throw codedError('E9003', 'positions must hold x, y, zUm triples');
        if (!nextValues && points !== cloud.values.length) throw codedError('E9003', `values needs ${points} numbers for the new positions`);
        cloud.setData(moved, nextValues ? numberArray(nextValues, 'values', points) : null);
      }
      options = { ...options, ...rest };
      cloud.setOptions(options, colormap(options.colormap || DEFAULT_COLORMAP).texture());
      showThrough();
      primitiveLegend(owner, name, options, cloud.range);
      requestRender();
    },
    // Nearest drawn point to a client position within radiusPx (occlusion by the layout is not considered).
    pick(clientX, clientY, radiusPx = 10) {
      if (!live() || !bridge?.canvas) return null;
      const rect = bridge.canvas.getBoundingClientRect();
      const { array } = cloud.object.geometry.getAttribute('position');
      const matrix = new THREE.Matrix4().multiplyMatrices(bridge.camera.projectionMatrix, bridge.camera.matrixWorldInverse);
      const e = matrix.elements;
      const threshold = Number.isFinite(options.threshold) ? options.threshold : -Infinity;
      let best = null;
      for (let index = 0; index < cloud.values.length; index += 1) {
        const value = cloud.values[index];
        if (!Number.isFinite(value) || value < threshold || (cloud.range.log && value <= 0)) continue;
        const x = array[index * 3], y = array[index * 3 + 1], z = array[index * 3 + 2];
        const w = e[3] * x + e[7] * y + e[11] * z + e[15];
        if (w <= 0) continue;
        const dx = rect.left + ((e[0] * x + e[4] * y + e[8] * z + e[12]) / w + 1) * rect.width / 2 - clientX;
        const dy = rect.top + (1 - (e[1] * x + e[5] * y + e[9] * z + e[13]) / w) * rect.height / 2 - clientY;
        const distance = Math.hypot(dx, dy);
        if (distance <= radiusPx && (!best || distance < best.distancePx - 0.5 || (distance < best.distancePx + 0.5 && w < best.w))) best = { index, value, distancePx: distance, w };
      }
      if (!best) return null;
      const [x, y, zUm] = cloud.positions.subarray(best.index * 3, best.index * 3 + 3);
      return { index: best.index, value: best.value, at: { x, y, zUm }, distancePx: best.distancePx };
    },
    remove() { if (live()) { removeGroup(key); setLegend(owner, name, null); requestRender(); } },
  });
}

function arrowField(owner, name, data = {}, initial = {}) {
  if (!viewData()) return null;
  const read = (input, current) => {
    const at = input.at ? numberArray(input.at, 'at') : null;
    const length = (at || current.at).length;
    if (length % 3) throw codedError('E9003', 'at must hold x, y, zUm triples');
    const dir = input.dir ? numberArray(input.dir, 'dir', length) : null;
    const values = input.values ? numberArray(input.values, 'values', length / 3) : null;
    if (current.at && length !== current.at.length && (!dir || (current.values && !values))) throw codedError('E9003', 'A new number of arrows needs at, dir and values together');
    return { at, dir, values };
  };
  if (!data.at || !data.dir) throw codedError('E9003', 'arrows needs at and dir (x, y, zUm triples)');
  let current = read(data, {});
  let options = { ...initial };
  const field = createArrows({ ...current, options, lut: colormap(options.colormap || DEFAULT_COLORMAP).lut, mapPoint });
  const { key, live } = mountPrimitive(owner, name, field, options);
  primitiveLegend(owner, name, options, field.range);
  requestRender();
  return Object.freeze({
    get count() { return field.count; },
    get range() { return field.range; },
    update(patch = {}) {
      if (!live()) return;
      const { at, dir, values, ...rest } = patch;
      const next = read({ at, dir, values }, current);
      current = { at: next.at || current.at, dir: next.dir || current.dir, values: next.values || current.values };
      if (Object.keys(rest).length) { options = { ...options, ...rest }; field.setOptions(options, colormap(options.colormap || DEFAULT_COLORMAP).lut); }
      if (next.at || next.dir || next.values) field.setData(next);
      primitiveLegend(owner, name, options, field.range);
      requestRender();
    },
    remove() { if (live()) { removeGroup(key); setLegend(owner, name, null); requestRender(); } },
  });
}

// ---- [engine-render] focused shapes --------------------------------------------------------------
// overlay.focus(): the shapes an analysis is about. The viewer keeps them ready for recolouring; `xray` draws
// them in front of whatever covers them, `others: { color?, dim | opacity }` fades the rest.
function setFocus(owner, name, input) {
  const key = scopedKey(owner, name);
  if (!input) { bridge?.setFocusShapes?.(key, null); return null; }
  const count = shapeCount();
  if (!count) return null;
  let current = { indices: [], xray: false, others: null };
  const apply = (patch) => {
    current = { ...current, ...patch };
    const { others } = current;
    const strength = others?.dim ?? (others?.opacity != null ? 1 - Number(others.opacity) : undefined);
    bridge?.setFocusShapes?.(key, {
      indices: Uint32Array.from([...(current.indices || [])].filter((index) => Number.isInteger(index) && index >= 0 && index < count)),
      xray: current.xray === true,
      fade: others ? fadeOf({ ...(others.color != null ? { color: others.color } : {}), ...(strength !== undefined ? { strength } : {}) }, { get gain() { return fillGain(); } }) : null,
    });
  };
  apply(input);
  let live = true;
  const remove = () => { if (live) { live = false; bridge?.setFocusShapes?.(key, null); } };
  focusRemovers.add(remove);
  trackForMode(owner, 'unsubscribe', remove); // the host forgets it when the mode ends
  return Object.freeze({ update(patch = {}) { if (live) apply(patch); }, remove });
}
const focusRemovers = new Set();
function clearFocus() { for (const remove of focusRemovers) remove(); focusRemovers.clear(); }
// ---- [/engine-render] ------------------------------------------------------------------------------

// ---- screen-space labels -----------------------------------------------------------------------

function ensureLayer(current, className) {
  if (current?.isConnected) return current;
  const viewport = bridge?.viewport || (hasDocument ? document.getElementById('viewport') : null);
  if (!viewport) return null;
  const element = document.createElement('div');
  element.className = className;
  element.setAttribute('aria-hidden', className === 'vl3d-ext-labels' ? 'true' : 'false');
  viewport.append(element);
  return element;
}

function labelWorld(label) {
  label.world = toWorld(label.at.x, label.at.y, label.at.zUm, label.world || new THREE.Vector3());
}

function setLabel(owner, name, options = {}) {
  if (!hasDocument) return null;
  const at = options.at;
  if (!at || ![at.x, at.y].every((value) => Number.isFinite(Number(value)))) throw codedError('E9003', 'overlay.label needs at: { x, y, zUm }');
  const key = scopedKey(owner, name);
  removeLabel(key);
  labelLayer = ensureLayer(labelLayer, 'vl3d-ext-labels');
  if (!labelLayer) return null;
  const element = document.createElement('div');
  const text = document.createElement('span');
  text.className = 'vl3d-ext-label-text';
  element.append(text);
  const label = { key, owner, name: String(name), element, at: { x: Number(at.x), y: Number(at.y), zUm: Number(at.zUm ?? 0) }, kind: 'info', anchor: 'top', offsetPx: [0, 0], world: null };
  const apply = (patch = {}) => {
    if (patch.at) label.at = { x: Number(patch.at.x ?? label.at.x), y: Number(patch.at.y ?? label.at.y), zUm: Number(patch.at.zUm ?? label.at.zUm) };
    if (patch.kind) label.kind = ['info', 'value', 'warn'].includes(patch.kind) ? patch.kind : 'info';
    if (patch.anchor) label.anchor = patch.anchor === 'center' ? 'center' : 'top';
    if (patch.offsetPx !== undefined) {
      const pair = Array.isArray(patch.offsetPx) ? patch.offsetPx.map(Number) : [0, 0];
      label.offsetPx = [Number.isFinite(pair[0]) ? pair[0] : 0, Number.isFinite(pair[1]) ? pair[1] : 0];
    }
    if (patch.text != null) { text.textContent = String(patch.text); element.title = text.textContent; }
    element.className = `vl3d-ext-label kind-${label.kind} anchor-${label.anchor}${text.textContent.includes('\n') ? ' multiline' : ''}`;
    element.dataset.extension = owner;
    element.dataset.label = label.name;
    labelWorld(label);
    const lines = text.textContent.split('\n');
    label.width = Math.min(240, Math.max(...lines.map((line) => estimateTextWidth(line, 11))) + 17);
    label.height = lines.length * 15 + 9;
    labelsDirty = true;
    bridge.labelsChanged?.();
    requestRender();
  };
  apply({ kind: options.kind || 'info', anchor: options.anchor || 'top', text: options.text ?? '', offsetPx: options.offsetPx ?? [0, 0] });
  labelLayer.append(element);
  labels.set(key, label);
  trackForMode(owner, 'labels', key);
  return Object.freeze({
    update(patch) { if (labels.get(key) === label) apply(patch || {}); },
    remove() { if (labels.get(key) === label) { removeLabel(key); requestRender(); } },
  });
}

function removeLabel(key) {
  const label = labels.get(key);
  if (!label) return;
  label.element.remove();
  labels.delete(key);
  bridge?.labelsChanged?.();
}

function cameraSignatureChanged() {
  const camera = bridge.camera;
  const viewport = bridge.viewport;
  const values = [
    camera.position.x, camera.position.y, camera.position.z,
    camera.quaternion.x, camera.quaternion.y, camera.quaternion.z, camera.quaternion.w,
    camera.fov, viewport?.clientWidth || 0, viewport?.clientHeight || 0,
  ];
  let changed = false;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] !== lastCamera[index]) { changed = true; lastCamera[index] = values[index]; }
  }
  return changed;
}

// Where the labels of extensions will be: [{ left, top, right, bottom }]. The viewer's own names make room for them.
function labelBoxes() {
  if (!labels.size || !bridge) return [];
  const width = bridge.viewport?.clientWidth || 0; const height = bridge.viewport?.clientHeight || 0;
  const boxes = [];
  for (const label of labels.values()) {
    const projected = scratchVector.copy(label.world).project(bridge.camera);
    if (!(projected.z >= -1 && projected.z <= 1)) continue;
    const x = (projected.x + 1) * width / 2 + label.offsetPx[0]; const y = (1 - projected.y) * height / 2 + label.offsetPx[1];
    const top = label.anchor === 'center' ? y - label.height / 2 : y - label.height - 9;
    boxes.push({ left: x - label.width / 2, right: x + label.width / 2, top, bottom: top + label.height });
  }
  return boxes;
}

function placeLabels() {
  const camera = bridge.camera;
  const width = bridge.viewport?.clientWidth || 0;
  const height = bridge.viewport?.clientHeight || 0;
  for (const label of labels.values()) {
    if (!label.world) labelWorld(label);
    const projected = scratchVector.copy(label.world).project(camera);
    const offscreen = !Number.isFinite(projected.x) || projected.z < -1 || projected.z > 1
      || Math.abs(projected.x) > 1.05 || Math.abs(projected.y) > 1.05;
    label.element.hidden = offscreen;
    if (offscreen) continue;
    const x = (projected.x + 1) * width / 2;
    const y = (1 - projected.y) * height / 2;
    const offset = label.anchor === 'center' ? 'translate(-50%, -50%)' : 'translate(-50%, calc(-100% - 9px))';
    const [dx, dy] = label.offsetPx;
    label.element.style.transform = `translate(${(x + dx).toFixed(1)}px, ${(y + dy).toFixed(1)}px) ${offset}`;
  }
}

function scheduleCameraEvent() {
  if (!listenerCount('camera:changed')) return;
  const now = performance.now();
  const wait = CAMERA_EVENT_INTERVAL_MS - (now - lastCameraEventAt);
  if (wait <= 0 && cameraEventTimer == null) {
    lastCameraEventAt = now;
    emit('camera:changed', {});
    return;
  }
  if (cameraEventTimer != null) return;
  cameraEventTimer = setTimeout(() => {
    cameraEventTimer = null;
    lastCameraEventAt = performance.now();
    emit('camera:changed', {});
  }, Math.max(0, wait));
}

// ---- legend --------------------------------------------------------------------------------------

function setLegend(owner, name, spec) {
  const key = scopedKey(owner, name);
  const existing = legends.get(key);
  if (!spec) {
    if (existing) { existing.element.remove(); legends.delete(key); }
    return;
  }
  if (!hasDocument) return;
  legendLayer = ensureLayer(legendLayer, 'vl3d-ext-legends');
  if (!legendLayer) return;
  const range = scalarRange([], { min: spec.min ?? 0, max: spec.max ?? 1, log: spec.log === true });
  const map = colormap(spec.colormap || DEFAULT_COLORMAP);
  const element = existing?.element || document.createElement('div');
  element.className = 'vl3d-ext-legend';
  element.dataset.extension = owner;
  element.dataset.legend = String(name);
  element.setAttribute('role', 'img');
  const unit = spec.unit ? ` (${spec.unit})` : '';
  element.setAttribute('aria-label', `${spec.title || name}${unit}: ${formatScalar(range.min)} to ${formatScalar(range.max)}${range.log ? ', logarithmic' : ''}`);
  element.textContent = '';
  const title = document.createElement('div');
  title.className = 'vl3d-ext-legend-title';
  title.textContent = String(spec.title || name);
  if (spec.unit) { const words = document.createElement('span'); words.className = 'vl3d-ext-legend-unit'; words.textContent = ` (${spec.unit})`; title.append(words); }
  title.title = title.textContent;
  const bar = document.createElement('div');
  bar.className = 'vl3d-ext-legend-bar';
  bar.style.background = map.css();
  const ticks = document.createElement('div');
  ticks.className = 'vl3d-ext-legend-ticks';
  // Labels sit at their value; the shift by the same share keeps the outer ones inside the bar's width.
  const place = (node, share) => { node.style.left = `${(share * 100).toFixed(2)}%`; node.style.transform = `translateX(${(-share * 100).toFixed(2)}%)`; };
  for (const { value, share } of legendTicks(range)) {
    const tick = document.createElement('span');
    tick.textContent = formatScalar(value);
    place(tick, share);
    ticks.append(tick);
  }
  element.append(title);
  // Threshold lines across the bar, each with its label above; a value outside the range is not drawn.
  const marks = (Array.isArray(spec.marks) ? spec.marks : []).filter((mark) => Number(mark?.value) >= range.min && Number(mark?.value) <= range.max && !Number.isNaN(scalarToUnit(mark.value, range)));
  if (marks.length) {
    const names = document.createElement('div');
    names.className = 'vl3d-ext-legend-marks';
    for (const mark of marks) {
      const share = scalarToUnit(mark.value, range);
      const line = document.createElement('i');
      line.style.left = `${(share * 100).toFixed(2)}%`;
      bar.append(line);
      const label = document.createElement('span');
      label.textContent = mark.label ?? formatScalar(mark.value);
      place(label, share);
      names.append(label);
    }
    element.append(names);
    element.setAttribute('aria-label', `${element.getAttribute('aria-label')}; ${marks.map((mark) => `${mark.label ?? 'mark'} at ${formatScalar(mark.value)}`).join(', ')}`);
  }
  element.append(bar, ticks);
  if (range.log) {
    const note = document.createElement('div');
    note.className = 'vl3d-ext-legend-note';
    note.textContent = 'log scale';
    element.append(note);
  }
  if (!existing) legendLayer.append(element);
  legends.set(key, { owner, name: String(name), element, spec: { ...spec } });
  trackForMode(owner, 'legends', String(name));
}

// ---- UI ----------------------------------------------------------------------------------------------

function domId(owner, id) {
  return `vl3d-ext-${String(owner || 'global').replace(/[^A-Za-z0-9_-]/g, '_')}-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function insertOrdered(container, element, order, before = null) {
  const siblings = [...container.querySelectorAll(':scope > [data-extension-order]')];
  const next = siblings.find((sibling) => Number(sibling.dataset.extensionOrder) > order);
  if (next) container.insertBefore(element, next);
  else if (before && before.parentElement === container) container.insertBefore(element, before);
  else container.append(element);
}

function createPanel(owner, options = {}) {
  if (!hasDocument) return null;
  if (!options.id) throw codedError('E9003', 'ui.panel needs an id');
  const elementId = domId(owner, options.id);
  const existing = panels.get(elementId);
  if (existing?.details.isConnected) return existing.body;
  const location = options.location === 'sidebar' ? 'sidebar' : 'inspector';
  const order = Number.isFinite(Number(options.order)) ? Number(options.order) : 100;
  const details = document.createElement('details');
  details.id = elementId;
  details.dataset.extension = owner;
  details.dataset.extensionOrder = String(order);
  details.open = options.open !== false;
  const summary = document.createElement('summary');
  const body = document.createElement('div');
  if (location === 'sidebar') {
    details.className = 'panel vl3d-ext-panel';
    const title = document.createElement('span');
    title.textContent = options.title || options.id;
    const hint = document.createElement('span');
    hint.className = 'summary-value';
    hint.textContent = 'Extension';
    summary.append(title, hint);
    body.className = 'panel-body vl3d-ext-panel-body';
  } else {
    details.className = 'inspector-section secondary-inspector vl3d-ext-panel';
    summary.textContent = options.title || options.id;
    body.className = 'vl3d-ext-panel-body';
  }
  details.append(summary, body);
  const container = document.querySelector(location === 'sidebar' ? '.sidebar-scroll' : '.inspector-scroll');
  if (!container) return null;
  const anchor = location === 'inspector' ? container.querySelector(':scope > .secondary-inspector:not(.vl3d-ext-panel)') : null;
  insertOrdered(container, details, order, anchor);
  panels.set(elementId, { owner, details, body });
  trackForMode(owner, 'panels', elementId);
  return body;
}

function ensureToolbar() {
  if (toolbarCluster?.isConnected) return toolbarCluster;
  const toolbar = bridge?.toolbarSlot?.() || document.querySelector('.view-toolbar');
  if (!toolbar) return null;
  toolbarCluster = document.createElement('div');
  toolbarCluster.className = 'toolbar-cluster vl3d-ext-toolbar';
  toolbarCluster.setAttribute('role', 'group');
  toolbarCluster.setAttribute('aria-label', 'Extensions');
  const help = toolbar.querySelector('.navigation-short-help');
  if (help) toolbar.insertBefore(toolbarCluster, help);
  else toolbar.append(toolbarCluster);
  return toolbarCluster;
}

function toolbarButton(owner, options = {}) {
  if (!hasDocument) return null;
  if (!options.id) throw codedError('E9003', 'ui.toolbarButton needs an id');
  const elementId = domId(owner, options.id);
  toolbarButtons.get(elementId)?.button.remove();
  const cluster = ensureToolbar();
  if (!cluster) return null;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = elementId;
  button.dataset.extension = owner;
  button.textContent = options.label || options.id;
  if (options.title) button.title = options.title;
  let active = false;
  if (options.toggle) button.setAttribute('aria-pressed', 'false');
  button.addEventListener('click', () => {
    if (options.toggle) { active = !active; button.setAttribute('aria-pressed', String(active)); }
    Promise.resolve().then(() => options.onClick?.(active)).catch((error) => {
      warn(`toolbar button ${options.id} failed`, error);
      showToast(`${button.textContent} failed: ${error?.message || error}`, { kind: 'error' });
    });
  });
  cluster.append(button);
  toolbarButtons.set(elementId, { owner, button });
  trackForMode(owner, 'toolbar', elementId);
  return Object.freeze({
    setActive(value) { active = Boolean(value); if (options.toggle) button.setAttribute('aria-pressed', String(active)); },
    setDisabled(value) { button.disabled = Boolean(value); },
    remove() {
      button.remove();
      toolbarButtons.delete(elementId);
      if (toolbarCluster && !toolbarCluster.children.length) { toolbarCluster.remove(); toolbarCluster = null; }
    },
  });
}

function registerSelectionAction(owner, options = {}) {
  if (!options.id || typeof options.run !== 'function') throw codedError('E9003', 'ui.selectionAction needs an id and run()');
  trackForMode(owner, 'actions', scopedKey(owner, options.id));
  selectionActions.set(scopedKey(owner, options.id), {
    owner, id: String(options.id), label: options.label || String(options.id), title: options.title || '',
    when: typeof options.when === 'function' ? options.when : null, run: options.run,
  });
  renderSelectionActions();
  return Object.freeze({ remove() { selectionActions.delete(scopedKey(owner, options.id)); renderSelectionActions(); } });
}

function showToast(message, options = {}) {
  if (!hasDocument) return;
  toastLayer = ensureLayer(toastLayer, 'vl3d-ext-toasts');
  if (!toastLayer) return;
  const kind = ['info', 'warn', 'error'].includes(options.kind) ? options.kind : 'info';
  const toast = document.createElement('div');
  toast.className = `vl3d-ext-toast kind-${kind}`;
  toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  toast.textContent = String(message ?? '');
  if (options.action?.label && typeof options.action.run === 'function') {
    const action = document.createElement('button');
    action.type = 'button';
    action.textContent = options.action.label;
    action.addEventListener('click', () => { toast.remove(); options.action.run(); });
    toast.append(action);
  }
  toastLayer.append(toast);
  while (toastLayer.children.length > 4) toastLayer.firstElementChild.remove();
  const duration = Number.isFinite(Number(options.ms)) ? Number(options.ms) : (kind === 'error' ? 6000 : 3200);
  setTimeout(() => toast.remove(), Math.max(500, duration));
}

function themeInfo() {
  const name = bridge?.theme() || (hasDocument && document.body?.classList.contains('light-theme') ? 'light' : 'dark');
  const style = bridge?.style() || (hasDocument ? document.body?.dataset.vl3dStyle : '') || 'metal';
  const computed = hasDocument && document.body ? getComputedStyle(document.body) : null;
  const read = (variable) => computed?.getPropertyValue(variable).trim() || '';
  return {
    name,
    style,
    css: { accent: read('--accent'), text: read('--text'), muted: read('--muted'), panel: read('--panel'), border: read('--line') },
  };
}

// ---- events ----------------------------------------------------------------------------------------

function subscribe(owner, type, handler) {
  if (!EVENT_TYPES.has(type)) throw codedError('E9003', `Unknown extension event: ${type}`);
  if (typeof handler !== 'function') throw codedError('E9003', 'api.on needs a handler function');
  if (!listeners.has(type)) listeners.set(type, new Set());
  const entry = { owner, handler };
  listeners.get(type).add(entry);
  if (type === 'hover') syncHoverListener();
  const unsubscribe = () => {
    listeners.get(type)?.delete(entry);
    if (type === 'hover') syncHoverListener();
  };
  trackForMode(owner, 'unsubscribe', unsubscribe);
  return unsubscribe;
}

function viewState() {
  return { zScale: bridge?.worldUnitsPerUm() ?? 1, style: bridge?.style() || 'metal', theme: bridge?.theme() || 'dark' };
}

// ---- API objects -------------------------------------------------------------------------------

function storageKey(owner, key) {
  return `vl3d.ext.${owner || 'global'}.${String(key)}`;
}

async function backendJson(url, body) {
  const response = await fetch(url, body === undefined ? { method: 'GET' } : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!response.ok) {
    const detail = payload?.error || {};
    if (String(detail.code || '').endsWith('E8010')) { readyServices.clear(); managePlugins().catch(() => {}); } // its state changed
    throw codedError(detail.code || 'E8010', detail.message || `Extension backend request failed (${response.status})`);
  }
  return payload;
}

// The first request to a backend starts it, which takes seconds: shown as long as the server says so.
const readyServices = new Set();
const lookedAt = new Set();
function noteBackend(owner, request) {
  const service = pluginEntries.find((entry) => entry.id === owner)?.backend?.service || owner;
  if (!serverReachable || readyServices.has(service) || lookedAt.has(service)) return request;
  const title = `Starting the backend of ${extensions.get(owner)?.descriptor.name || owner}`;
  // A plugin that shows a row of its own for this wait gets the words there: one wait, one row.
  const ownRow = () => tasks.records().find((entry) => entry.source === owner && entry.endedAt === null);
  let task = null, noted = null, settled = false, timer = 0;
  const finish = (how, message) => { clearTimeout(timer); lookedAt.delete(service); if (noted) tasks.note(noted, ''); if (task) task[how](message); };
  // An answer is the news that it runs, without asking the server.
  request.then((answer) => {
    settled = true;
    if (!lookedAt.has(service) || answer?.ok === false) return;
    readyServices.add(service);
    finish('done');
  }, () => { settled = true; });
  const look = async () => {
    let backend = null;
    try {
      const payload = await (await fetch(new URL('../../api/plugins', import.meta.url), { cache: 'no-store' })).json();
      backend = payload.extensions?.find((entry) => entry.id === owner)?.backend || null;
    } catch { /* the request itself will tell */ }
    if (readyServices.has(service)) return;
    const starting = backend?.state === 'starting', own = ownRow();
    if (own) { if (starting) { tasks.note(own.key, 'Starting the backend'); noted = own.key; } if (task) { tasks.remove(`viewer/backend:${service}`); task = null; } }
    if (backend?.state === 'ready') { readyServices.add(service); finish('done'); }
    else if (backend?.state === 'error') finish('fail', backend.detail || 'It did not start');
    else if (settled) finish('cancelled');
    else {
      if (starting && !own) task ||= tasks.start({ id: `backend:${service}`, kind: `backend:${service}`, title });
      timer = setTimeout(look, 300);
    }
  };
  lookedAt.add(service);
  timer = setTimeout(look, 150);
  return request;
}

function createApi(owner, descriptor = {}) {
  const hasBackend = Boolean(descriptor.hasBackend) && Boolean(owner);
  const backendUrl = (path = '') => {
    const suffix = String(path || '');
    return new URL(`../../api/ext/${encodeURIComponent(owner)}${suffix.startsWith('/') || !suffix ? suffix : `/${suffix}`}`, import.meta.url);
  };
  // engine-platform: a shared backend's root (sessions, jobs) next to the plugin's own path below it.
  const serviceId = hasBackend ? descriptor.backend?.service || null : null;
  const backendCall = (url) => ({
    fetch: (path = '', init = {}) => noteBackend(owner, fetch(url(path), init)),
    json: (path = '', body = undefined) => noteBackend(owner, backendJson(url(path), body)),
  });
  const serviceUrl = (path = '') => new URL(`../../api/services/${encodeURIComponent(serviceId)}/${String(path || '').replace(/^\/+/, '')}`, import.meta.url);
  const storage = Object.freeze({
    get(key, fallback = null) {
      try {
        const raw = globalScope.localStorage?.getItem(storageKey(owner, key));
        return raw == null ? fallback : JSON.parse(raw);
      } catch { return fallback; }
    },
    set(key, value) {
      try {
        if (value === undefined) globalScope.localStorage?.removeItem(storageKey(owner, key));
        else globalScope.localStorage?.setItem(storageKey(owner, key), JSON.stringify(value));
        return true;
      } catch { return false; }
    },
  });
  const kit = createKit(storage);
  const api = {
    version: EXTENSION_API_VERSION,
    id: owner,
    THREE,
    get ready() { return readyPromise; },
    on: (type, handler) => subscribe(owner, type, handler),
    layout: Object.freeze({
      info: layoutInfo,
      data: rawData,
      viewData,
      index: layoutIndex,
      nets: () => (layoutIndex()?.netRows || []).map((row) => ({ key: row.key, name: row.net, scope: row.path, shapeCount: row.shapeCount })),
      pins: (filter = {}) => (layoutIndex()?.pins || []).filter((pin) => (
        (filter.netKey == null || pin.netKey === filter.netKey)
        && (filter.hierPath == null || pin.hierPath === filter.hierPath)
        && (filter.name == null || pin.terminal === filter.name || pin.name === filter.name)
      )).map(pinRecord),
      shapes: queryShapes,
      devices: layoutDevices,
      instances: layoutInstances,
      labels: layoutLabels,
      sourcePath: layoutSourcePath,
      revision: () => changeLog.revision,
      changedSince: (revision) => (layoutPresent ? changeLog.since(revision) : null),
    }),
    stack: Object.freeze({
      layers: stackLayers,
      dielectrics: () => normalizedDielectrics(viewData()?.technology),
      substrate: () => normalizedSubstrate(viewData()?.technology),
      toWorld,
      fromWorld: (point) => (point ? fromWorld(point) : null),
      worldSpan,
      zRange,
      extras: () => {
        const extras = viewData()?.technology?.electricalExtras;
        return extras && typeof extras === 'object' ? extras : null;
      },
      profileSource,
    }),
    selection: Object.freeze({
      get: selectionSnapshot,
      selectNet(netKey, options = {}) {
        if (!bridge || !layoutIndex()) return;
        bridge.selectNet(String(netKey), options.additive === true);
        if (options.fly) {
          const bbox = mergeBBoxes(layoutIndex().shapesByNet.get(String(netKey)) || []);
          if (bbox) bridge.focusBBox(bbox, { animate: true });
        }
      },
      selectPin(pinRef, options = {}) {
        const pin = findPin(pinRef);
        if (!pin || !bridge) return false;
        bridge.selectPin(pin);
        if (options.fly) bridge.focusBBox(pin.bbox, { pinLayer: pin.layer, animate: true });
        return true;
      },
      selectInstance(hierPath, options = {}) {
        if (!bridge || !layoutIndex()) return;
        bridge.selectInstance(String(hierPath));
        const instance = layoutIndex().instancesByPath.get(String(hierPath));
        if (options.fly && instance?.bbox) bridge.focusBBox(instance.bbox, { animate: true });
      },
      clear: () => bridge?.clearSelection(),
      // Several named nets at once, each with its own colour (legend chips in the viewport).
      selectNets: (netKeys) => { if (bridge?.view && layoutIndex() && netKeys) bridge.view.selectNets([...netKeys]); },
    }),
    trace: Object.freeze({ physical: physicalTrace }),
    modes: Object.freeze({
      register: (spec) => registerMode(owner, spec),
      list: modeList,
      active: () => activeMode?.id || null,
      activate: (modeId, params) => activateMode(modeId, params),
      deactivate: () => deactivateMode(),
    }),
    services: Object.freeze({
      provide: (name, impl) => provideService(owner, name, impl),
      get: getService,
      has: (name) => services.has(String(name)) || serviceProviders.has(String(name)) || String(name) === 'passives', // the engine's deprecated adapter
    }),
    excitation: Object.freeze({
      get: () => (excitationDocument ? JSON.parse(JSON.stringify(excitationDocument)) : null),
      set: (document, options) => setExcitation(document, options || {}),
      clear: clearExcitation,
      forNet: excitationForNet,
    }),
    // Find and view tools of the viewer (added in 1.2.0; see EXTENSION_API.md).
    view: Object.freeze({
      find: (text, options) => (bridge?.view && layoutIndex() ? bridge.view.find(text, options || {}) : []),
      preview: (target) => bridge?.view?.preview(target || null),
      netColors: () => bridge?.view?.netColors() || [],
      section: () => bridge?.view?.section() || null,
      setSection: (patch) => bridge?.view?.setSection(patch || {}),
      sectionAlongSelection: () => bridge?.view?.sectionAlongSelection(),
      sectionRuler: () => bridge?.view?.sectionRuler?.() || null,
      isolate: (hierPath, options = {}) => bridge?.view?.isolate(hierPath || null, options.mode),
      explode: (amount) => (bridge?.view ? bridge.view.explode(amount) : 0),
      soloLayer: (layer) => bridge?.view?.soloLayer(layer || null),
      captureState: () => bridge?.view?.captureState() || null,
      applyState: (state) => Boolean(bridge?.view?.applyState(state)),
      // View options registry of the viewer core (one switch per optional feature).
      options: Object.freeze({
        list: () => bridge?.viewOptions?.list() || [],
        get: (id) => bridge?.viewOptions?.get(id),
        set: (id, value) => bridge?.viewOptions?.set(id, value),
      }),
    }),
    extensions: Object.freeze({
      list: () => [...extensions.values()].filter((entry) => entry.active).map((entry) => ({
        id: entry.id, name: entry.descriptor.name || entry.id, version: entry.descriptor.version || '',
        builtin: entry.descriptor.builtin === true, hasBackend: entry.descriptor.hasBackend === true,
      })),
      get: (extensionId) => {
        const entry = extensions.get(String(extensionId));
        return entry?.active ? entry.handle : undefined;
      },
    }),
    camera: Object.freeze({
      get: cameraGet,
      set: cameraSet,
      flyTo: cameraFlyTo,
      fit: () => bridge?.fit(),
      ray: cameraRay,
      object: () => bridge?.camera || null,
    }),
    overlay: Object.freeze({
      group: (name, options) => overlayGroup(owner, name, options),
      remove: (name) => removeOverlay(owner, name),
      shapeScalars: (name, input, options) => shapeScalars(owner, name, input, options),
      shapeColors: (name, input, options) => shapeColors(owner, name, input, options),
      clearShapes: (name) => clearShapes(owner, name),
      // ---- engine-platform: opacity per shape, point clouds, arrows ----
      shapeOpacity: (name, input) => shapeOpacity(owner, name, input),
      points: (name, data, options) => pointCloud(owner, name, data, options),
      arrows: (name, data, options) => arrowField(owner, name, data, options),
      // ---- /engine-platform ----
      focus: (name, input) => setFocus(owner, name, input), // [engine-render]
      shapeLayer: () => (shapeLayer ? { owner: shapeLayer.owner, name: shapeLayer.name, count: shapeLayer.count } : null),
      label: (name, options) => setLabel(owner, name, options),
      legend: (name, spec) => { setLegend(owner, name, spec || null); },
      colormap,
    }),
    requestRender,
    ui: Object.freeze({
      panel: (options) => createPanel(owner, options),
      toolbarButton: (options) => toolbarButton(owner, options),
      selectionAction: (options) => registerSelectionAction(owner, options),
      toast: (message, options) => showToast(message, options),
      theme: themeInfo,
      // ---- engine-platform: shared components and the plugin's settings page ----
      kit,
      settings: (options) => registerSettings(owner, options),
      // Waits, shown in the lower right of the picture (task-area.js).
      tasks: Object.freeze({ start: (spec) => tasks.start(spec, owner), list: () => tasks.list() }),
      // ---- /engine-platform ----
    }),
    backend: Object.freeze({
      available: hasBackend,
      fetch(path = '', init = {}) {
        if (!hasBackend) return Promise.reject(codedError('E8010', `Extension ${owner || '(global)'} has no backend`));
        return noteBackend(owner, fetch(backendUrl(path), init));
      },
      async json(path = '', body = undefined) {
        if (!hasBackend) throw codedError('E8010', `Extension ${owner || '(global)'} has no backend`);
        return noteBackend(owner, backendJson(backendUrl(path), body));
      },
      // engine-platform: { id, fetch, json } at the root of the shared service, or null.
      service: serviceId ? Object.freeze({ id: serviceId, ...backendCall(serviceUrl) }) : null,
    }),
    storage,
    // ---- engine-platform: installed plugins (docs/PLUGINS.md) ----
    plugins: Object.freeze({
      list: pluginList,
      refresh: () => managePlugins().then(pluginList),
      setEnabled: (id, enabled) => managePlugins({ action: enabled ? 'enable' : 'disable', id: String(id) }).then(pluginList),
      restart: (id) => managePlugins({ action: 'restart', id: String(id) }).then(pluginList),
      open: openPluginManager,
    }),
    // ---- /engine-platform ----
    // engine-services: passives and the technology table (docs/EXTENSION_API.md, Passives / Technology).
    passives: passivesService.api,
    tech: techService.api,
  };
  return Object.freeze(api);
}

// ---- extension loading -------------------------------------------------------------------------------

async function activateExtension(moduleUrl, descriptor = {}) {
  let module;
  try {
    module = await import(moduleUrl);
  } catch (error) {
    reportActivationFailure(descriptor.id || moduleUrl, error);
    return null;
  }
  const id = String(descriptor.id || module.id || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    reportActivationFailure(moduleUrl, codedError('E8011', 'Extension modules need an id of letters, digits, ".", "_" or "-"'));
    return null;
  }
  if (extensions.has(id)) {
    reportActivationFailure(id, codedError('E8011', `Extension id ${id} is already active`));
    return null;
  }
  activationErrors.delete(id);
  const api = createApi(id, descriptor);
  const record = { id, descriptor: { ...descriptor, id }, module, api, active: false, handle: undefined };
  extensions.set(id, record);
  try {
    if (typeof module.activate !== 'function') throw codedError('E8011', 'Extension module has no activate(api) export');
    const returned = await module.activate(api);
    record.handle = returned !== undefined ? returned : module.handle;
    record.active = true;
  } catch (error) {
    reportActivationFailure(id, error);
    disposeOwner(id);
    extensions.delete(id);
    return null;
  }
  // An extension that activates after the first layout still sees it.
  if (layoutInfo()) emit('layout:loaded', () => ({ info: layoutInfo() }), id);
  return record;
}

function reportActivationFailure(name, error) {
  activationErrors.set(String(name), error?.message || String(error));
  warn(`extension ${name} failed to activate`, error);
  showToast(`Extension ${name} failed to load: ${error?.message || error}`, { kind: 'error' });
}

function disposeOwner(owner) {
  for (const set of listeners.values()) for (const entry of [...set]) if (entry.owner === owner) set.delete(entry);
  syncHoverListener();
  for (const [key, entry] of [...overlayGroups]) if (entry.owner === owner) removeGroup(key);
  for (const [key, label] of [...labels]) if (label.owner === owner) removeLabel(key);
  for (const legend of [...legends.values()]) if (legend.owner === owner) setLegend(owner, legend.name, null);
  for (const [key, action] of [...selectionActions]) if (action.owner === owner) selectionActions.delete(key);
  for (const [key, entry] of [...toolbarButtons]) if (entry.owner === owner) { entry.button.remove(); toolbarButtons.delete(key); }
  for (const [key, entry] of [...panels]) if (entry.owner === owner) { entry.details.remove(); panels.delete(key); }
  if (shapeLayer?.owner === owner) clearShapeLayer();
  clearOpacity(owner);
  settingsPages.delete(owner);
  tasks.dropSource(owner);
}

async function loadBuiltins() {
  let list = [];
  try {
    const module = await import('./extensions/index.js');
    list = Array.isArray(module.builtinExtensions) ? module.builtinExtensions : [];
  } catch (error) {
    warn('built-in extension list failed to load', error);
  }
  for (const entry of list) {
    const spec = typeof entry === 'string' ? { url: entry } : entry || {};
    if (!spec.url) continue;
    const url = new URL(spec.url, new URL('./extensions/index.js', import.meta.url)).href;
    const descriptor = { id: spec.id, name: spec.name || spec.modes?.[0]?.title || spec.id, builtin: true, hasBackend: false, modes: spec.modes, provides: spec.provides };
    builtinPlugins.push(descriptor);
    // Lazy entries only declare their modes/services; their module is imported on first use.
    if (spec.activation === 'lazy') declareLazyExtension(spec.id, url, descriptor);
    else await activateExtension(url, descriptor);
  }
}

async function loadExternal() {
  let payload = null;
  try {
    const response = await fetch(new URL('../../api/extensions', import.meta.url), { cache: 'no-store' });
    if (!response.ok) return;
    serverReachable = true;
    payload = await response.json();
  } catch {
    return; // Static deployment without the local server: built-in extensions only.
  }
  for (const rejected of Array.isArray(payload?.rejected) ? payload.rejected : []) {
    showToast(`Extension mount rejected (${rejected.code || 'VL3D-E2024'}): ${rejected.message || ''}`, { kind: 'warn', ms: 8000 });
  }
  await applyPluginPayload(payload);
}

// ---- engine-platform: plugins (docs/PLUGINS.md) ---------------------------------------------------------
// The server says which plugins exist, which are enabled and how their backends are; the host loads and
// unloads them accordingly, without a page reload.
const builtinPlugins = [];
const activationErrors = new Map(); // extension id -> why it did not load
const settingsPages = new Map(); // extension id -> { title, render }
let pluginEntries = []; // the server's list, in its order
let pluginDetails = { directories: [], rejected: [], shadowed: [] };
let pluginDialog = null;

async function applyPluginPayload(payload) {
  const usable = (entry) => entry?.id && typeof entry.entry === 'string' && entry.entry.startsWith('/ext/');
  const next = (Array.isArray(payload?.extensions) ? payload.extensions : []).filter(usable);
  const signature = JSON.stringify([next, payload?.rejected]);
  const enabled = new Set(next.filter((entry) => entry.enabled !== false && !entry.incompatible).map((entry) => entry.id));
  // Gone, switched off, or declared differently since the last look (after a rescan): unload.
  const declaration = (entry) => JSON.stringify([entry.entry, entry.name, entry.version, entry.activation, entry.modes, entry.provides, entry.hasBackend, entry.backend?.service]);
  const changedEntries = new Set();
  for (const entry of pluginEntries) {
    const now = next.find((candidate) => candidate.id === entry.id);
    if (now && declaration(now) !== declaration(entry)) changedEntries.add(entry.id);
    if (!enabled.has(entry.id) || changedEntries.has(entry.id)) await unloadExtension(entry.id);
  }
  const changed = signature !== applyPluginPayload.last;
  applyPluginPayload.last = signature;
  pluginEntries = next;
  if (Array.isArray(payload?.directories)) pluginDetails = { directories: payload.directories, rejected: payload.rejected || [], shadowed: payload.shadowed || [] };
  for (const entry of next) {
    if (!enabled.has(entry.id) || extensions.has(entry.id) || lazyExtensions.has(entry.id)) continue;
    // The browser keeps imported modules: a changed plugin is asked for under a new URL.
    const url = `${new URL(entry.entry, globalScope.location?.href || import.meta.url).href}${changedEntries.has(entry.id) ? `?v=${Date.now()}` : ''}`;
    const descriptor = {
      id: entry.id, name: entry.name, version: entry.version, apiVersion: entry.apiVersion, hasBackend: entry.hasBackend === true, builtin: false,
      modes: entry.modes, provides: entry.provides, backend: entry.backend,
    };
    if (entry.activation === 'lazy') declareLazyExtension(entry.id, url, descriptor);
    else await activateExtension(url, descriptor);
  }
  renderModeSwitcher();
  if (changed) emit('plugins:changed', () => ({ plugins: pluginList() }));
}

// Everything the extension made disappears: its active mode, declarations, services and UI.
function unloadExtension(id) {
  if (activeMode?.owner === id) activeMode.controller.abort(); // do not wait for an activation that is still loading
  return enqueueMode(async () => {
    const record = extensions.get(id);
    if (!record && !lazyExtensions.has(id)) return;
    if (pendingReactivate && modeEntries.get(pendingReactivate.id)?.extension === id) pendingReactivate = null;
    if (activeMode?.owner === id) { const previous = deactivateModeNow(); emit('mode:changed', { id: null, previous }); }
    safely(`extension ${id} deactivate()`, () => record?.module?.deactivate?.());
    disposeOwner(id);
    renderSelectionActions();
    for (const [name, service] of [...services]) if (service.owner === id) services.delete(name);
    for (const [name, provider] of [...serviceProviders]) if (provider === id) serviceProviders.delete(name);
    for (const [modeId, entry] of [...modeEntries]) if (entry.extension === id) modeEntries.delete(modeId);
    extensions.delete(id);
    lazyExtensions.delete(id);
    activationErrors.delete(id);
    requestRender();
  });
}

function pluginList() {
  const modesOf = (id, declared) => {
    const registered = [...modeEntries.values()].filter((entry) => entry.extension === id);
    return (registered.length ? registered : declared || []).map((mode) => ({ id: mode.id, title: mode.title || mode.id }));
  };
  const common = (id) => ({ loaded: extensions.get(id)?.active === true, error: activationErrors.get(id) || '' });
  return [
    ...pluginEntries.map((entry) => ({
      id: entry.id, name: entry.name || entry.id, description: entry.description || '', version: entry.version || '', enabled: entry.enabled !== false, builtin: false,
      modes: modesOf(entry.id, entry.modes), backend: entry.backend ? { ...entry.backend } : null, installed: entry.plugin === true, technology: entry.technology || [], notes: entry.notes || [],
      hasSettings: entry.settings === true || settingsPages.has(entry.id), directory: entry.directory || '', source: entry.source || '', ...common(entry.id), ...(entry.incompatible ? { incompatible: entry.incompatible } : {}),
    })),
    ...builtinPlugins.map((entry) => ({
      id: entry.id, name: entry.name, description: entry.modes?.[0]?.description || '', version: '', enabled: true, builtin: true,
      modes: modesOf(entry.id, entry.modes), backend: null, installed: false, hasSettings: settingsPages.has(entry.id), directory: '', ...common(entry.id),
    })),
  ];
}

let managing = null;
// One request of the manager API at a time; `change` is { action, id }, nothing just refreshes.
async function managePlugins(change = null) {
  if (!serverReachable) { if (!change) return null; throw codedError('E8010', 'Plugins need the local VL3D server'); }
  while (managing) { if (!change) return managing; await managing.catch(() => {}); }
  const task = change?.action === 'restart' ? tasks.start({ id: `restart:${change.id}`, title: `Starting the backend of ${pluginEntries.find((entry) => entry.id === change.id)?.name || change.id}` }) : null;
  managing = (async () => {
    const response = await fetch(new URL('../../api/plugins', import.meta.url), change ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change) } : { cache: 'no-store' });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw codedError(payload?.error?.code || 'E8010', payload?.error?.message || `Plugin request failed (${response.status})`);
    await applyPluginPayload(payload);
    return payload;
  })();
  try {
    const payload = await managing;
    const state = payload.extensions?.find((entry) => entry.id === change?.id)?.backend;
    if (state?.state === 'error') task?.fail(state.detail || 'It did not start'); else task?.done();
    return payload;
  } catch (error) { task?.fail(error); throw error; } finally { managing = null; }
}

function registerSettings(owner, options = {}) {
  if (typeof options.render !== 'function') throw codedError('E9003', 'ui.settings needs render(container)');
  const page = { title: options.title || '', render: options.render };
  settingsPages.set(owner, page);
  return Object.freeze({ remove() { if (settingsPages.get(owner) === page) settingsPages.delete(owner); } });
}

// The dialog's module is imported on first use.
async function openPluginManager(options = {}) {
  if (!hasDocument) return;
  const { openPluginDialog } = await import('./extension-plugins-ui.js');
  pluginDialog?.close();
  pluginDialog = openPluginDialog({
    kit: globalApi.ui.kit, select: options.id || '', settings: options.settings === true, help: options.help === true,
    guideUrl: new URL('../../api/guides/plugins', import.meta.url).href,
    list: pluginList, details: () => pluginDetails, manage: managePlugins, available: () => serverReachable,
    doctor: async () => { const response = await fetch(new URL('../../api/plugins/doctor', import.meta.url), { cache: 'no-store' }); if (!response.ok) throw codedError('E8010', `The check failed (${response.status})`); return (await response.json()).checks; },
    onChange: (handler) => subscribe('', 'plugins:changed', handler),
    // A lazy plugin registers its settings page when it loads.
    settingsPage: async (id) => { await loadLazyExtension(id); return settingsPages.get(id) || null; },
  });
}

function bootExtensions() {
  if (!bootPromise) {
    bootPromise = (async () => {
      await loadBuiltins();
      await loadExternal();
    })().catch((error) => warn('extension boot failed', error)).finally(() => {
      bootFinished = true;
      bootResolve();
      renderModeSwitcher();
      maybeDeepLink();
    });
  }
  return bootPromise;
}

// Resolves once the viewer finished its startup (layout requested by the URL included) and every
// built-in and mounted extension has been activated or has failed.
const readyPromise = Promise.all([viewerReadyPromise, bootDone]).then(() => globalApi);

// ---- analysis modes, services, excitation (docs/EXTENSION_API.md: Modes, Services, Excitation) ------------
// At most one mode is active. Everything its extension creates while the mode is active (overlay groups,
// labels, legends, panels, buttons, selection actions, event listeners, the shape colour layer, docks) is
// tracked and removed by the host on deactivation, so an Off viewer holds nothing of any mode.

const MODE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SERVICE_LOAD_TIMEOUT_MS = 20000;
const modeEntries = new Map();
const lazyExtensions = new Map();
const services = new Map();
const serviceProviders = new Map();
let activeMode = null;
let modeQueue = Promise.resolve();
let pendingReactivate = null;
let modeSwitcher = null;
let excitationDocument = null;
let serverReachable = false;
let deepLinkDone = false;
let bootFinished = false;

function trackForMode(owner, kind, value) {
  if (activeMode && activeMode.owner === owner) activeMode.tracked[kind].add(value);
}

function enqueueMode(task) {
  const run = modeQueue.then(task);
  modeQueue = run.catch(() => {});
  return run;
}

function normalizeRequires(value) {
  const requires = value && typeof value === 'object' ? value : {};
  return { backend: requires.backend === true, layout: requires.layout === true };
}

function extensionHasBackend(extensionId) {
  return Boolean(extensions.get(extensionId)?.descriptor?.hasBackend || lazyExtensions.get(extensionId)?.descriptor?.hasBackend);
}

function modeAvailability(entry) {
  if (entry.requires.layout && !layoutPresent) return { available: false, reason: 'Open a layout first' };
  if (entry.requires.backend) {
    if (!serverReachable) return { available: false, reason: 'Needs the local VL3D server (not available in this static deployment)' };
    if (!extensionHasBackend(entry.extension)) return { available: false, reason: 'Its extension has no backend' };
  }
  if (entry.failed) return { available: false, reason: entry.failed };
  return { available: true };
}

const pluginName = (entry) => (lazyExtensions.get(entry.extension) || extensions.get(entry.extension))?.descriptor?.name || entry.extension;
// Every mode's panel and dock is headed the same way: "RCprobe · Parasitics".
function modeHeading(entry) {
  const plugin = pluginName(entry);
  const label = modeLabel({ ...entry, shortLabel: '', plugin });
  return plugin && plugin !== label ? `${plugin} · ${label}` : label;
}

function modeList() {
  // Modes of one plugin stay together; plugins follow the order of their first mode.
  const rank = new Map();
  for (const entry of modeEntries.values()) rank.set(entry.extension, Math.min(entry.order, rank.get(entry.extension) ?? Infinity));
  return [...modeEntries.values()]
    .sort((first, second) => rank.get(first.extension) - rank.get(second.extension) || first.extension.localeCompare(second.extension)
      || first.order - second.order || first.title.localeCompare(second.title))
    .map((entry) => {
      const availability = modeAvailability(entry);
      return {
        id: entry.id, title: entry.title, ...(entry.shortLabel ? { shortLabel: entry.shortLabel } : {}), description: entry.description, available: availability.available,
        ...(availability.reason ? { reason: availability.reason } : {}), active: activeMode?.id === entry.id, extension: entry.extension,
        plugin: pluginName(entry),
      };
    });
}

function renderModeSwitcher() {
  if (!hasDocument || !bridge) return;
  bridge.analysisMode?.(Boolean(activeMode || pendingReactivate));
  // Without modes the switcher still leads to the plugin manager, but only where plugins can exist.
  if (!modeEntries.size && !serverReachable) { modeSwitcher?.remove(); modeSwitcher = null; return; }
  if (!modeSwitcher) {
    const toolbar = bridge?.toolbarSlot?.() || document.querySelector('.view-toolbar');
    if (!toolbar) return;
    modeSwitcher = createModeSwitcher({
      toolbar,
      onSelect: (id) => (id ? activateMode(id) : deactivateMode()).catch((error) => {
        warn(`mode ${id} failed`, error);
        showToast(`${error.code ? `${error.code}: ` : ''}${error.message}`, { kind: 'error' });
      }),
      onExcitation: () => openExcitationDialog({
        current: excitationDocument,
        onLoad: (document) => { setExcitation(document, { source: 'file' }); return excitationDocument; },
        onClear: () => clearExcitation(),
      }),
      onManage: () => openPluginManager().catch((error) => { warn('plugin manager failed', error); showToast(`The plugin manager could not open: ${error.message}`, { kind: 'error' }); }),
    });
  }
  modeSwitcher.render(modeList(), activeMode?.id || null, { managed: serverReachable });
}

function modeSpec(spec, extensionId, declared) {
  const id = String(spec?.id ?? '');
  if (!MODE_ID.test(id)) throw codedError('E9003', `Mode id "${id}" must be 1-64 characters [a-z0-9-], starting with a letter or digit`);
  return {
    id, extension: extensionId, declared,
    title: String(spec.title || id).slice(0, 120),
    shortLabel: spec.shortLabel ? String(spec.shortLabel).slice(0, 24) : '',
    description: spec.description ? String(spec.description).slice(0, 300) : '',
    order: Number.isFinite(Number(spec.order)) ? Number(spec.order) : 100,
    requires: normalizeRequires(spec.requires),
    impl: null,
    failed: '',
  };
}

function registerMode(owner, spec = {}) {
  const entry = modeSpec(spec, owner, false);
  if (typeof spec.activate !== 'function') throw codedError('E9003', `Mode ${entry.id} needs activate(ctx)`);
  const existing = modeEntries.get(entry.id);
  if (existing && !(existing.declared && existing.extension === owner && !existing.impl)) {
    throw codedError('E9003', `Mode id ${entry.id} is already registered by ${existing.extension || 'window.VL3D'}`);
  }
  // A lazily declared mode keeps the manifest's title/order unless the module gives its own.
  const merged = existing ? { ...existing, ...entry, title: spec.title ? entry.title : existing.title, shortLabel: entry.shortLabel || existing.shortLabel,
    description: spec.description ? entry.description : existing.description, order: spec.order != null ? entry.order : existing.order,
    requires: spec.requires ? entry.requires : existing.requires, declared: true } : entry;
  merged.impl = { activate: spec.activate, deactivate: typeof spec.deactivate === 'function' ? spec.deactivate : () => {} };
  if (typeof spec.capture === 'function') merged.impl.capture = spec.capture; // [engine-render]
  merged.failed = '';
  modeEntries.set(entry.id, merged);
  renderModeSwitcher();
  return Object.freeze({
    remove() {
      if (modeEntries.get(entry.id) !== merged) return;
      if (activeMode?.id === entry.id) deactivateModeNow();
      modeEntries.delete(entry.id);
      renderModeSwitcher();
    },
  });
}

// `keepDocks`: another mode follows, or the same one after a reload. The docks stay, dimmed, until openDock() takes
// them over: closing and opening one resizes the picture twice, and each time all of it is drawn.
function cleanupActivation(activation, keepDocks = false) {
  const { owner, tracked } = activation;
  try { activation.controller.abort(); } catch { /* already aborted */ }
  safely(`mode ${activation.id} deactivate()`, () => activation.entry.impl?.deactivate());
  for (const unsubscribe of tracked.unsubscribe) safely('mode listener cleanup', unsubscribe);
  for (const key of tracked.groups) removeGroup(key);
  for (const key of tracked.labels) removeLabel(key);
  for (const name of tracked.legends) setLegend(owner, name, null);
  for (const id of tracked.panels) { const panel = panels.get(id); if (panel) { panel.details.remove(); panels.delete(id); } }
  for (const id of tracked.toolbar) { const button = toolbarButtons.get(id); if (button) { button.button.remove(); toolbarButtons.delete(id); } }
  for (const key of tracked.actions) selectionActions.delete(key);
  if (tracked.actions.size) renderSelectionActions();
  if (shapeLayer?.owner === owner) clearShapeLayer();
  if (tracked.opacity.size) { for (const key of tracked.opacity) opacityLayers.delete(key); applyOpacity(); }
  for (const dock of activation.docks) {
    if (keepDocks && !dock.removed) { dock.element.classList.add('is-outdated'); keptDocks.push(dock); } else dock.remove();
  }
  requestRender();
}

// Synchronous: used by layout changes and remove(); returns the id that was active.
function deactivateModeNow(keepDocks = false) {
  const activation = activeMode;
  if (!activation) return null;
  activeMode = null;
  cleanupActivation(activation, keepDocks);
  return activation.id;
}
const keptDocks = [];
function dropKeptDocks() { for (const dock of keptDocks.splice(0)) dock.remove(); }

function deactivateMode() {
  return enqueueMode(async () => {
    const previous = deactivateModeNow();
    dropKeptDocks();
    pendingReactivate = null;
    if (previous) emit('mode:changed', { id: null, previous });
    renderModeSwitcher();
  });
}

// The size the user gave a mode's dock, per side.
const DOCK_STORE = 'vl3d.dock.v1';
function dockSizes() { try { return JSON.parse(globalScope.localStorage?.getItem(DOCK_STORE)) || {}; } catch { return {}; } }

function openDock(activation, options = {}) {
  if (!hasDocument || activeMode !== activation) return null;
  const viewport = bridge?.viewport || document.getElementById('viewport');
  if (!viewport) return null;
  const existing = activation.docks.find((dock) => !dock.removed);
  if (existing) { if (options.title) existing.setTitle(options.title); return existing.body; }
  const side = options.position === 'right' ? 'right' : 'bottom', title = options.title || modeHeading(activation.entry);
  const remembered = dockSizes()[`${activation.id}.${side}`];
  // The dock of the mode before, or of this one before a reload, is taken over: the picture keeps its size.
  const kept = keptDocks.findIndex((candidate) => candidate.side === side);
  let dock;
  if (kept >= 0) {
    [dock] = keptDocks.splice(kept, 1);
    dock.element.classList.remove('is-outdated');
    dock.setTitle(title);
    dock.renew();
    dock.fit(options.size, remembered);
  } else {
    dock = createDock({ viewport, title, position: side, size: options.size, remembered,
      onResize: (size) => { try { globalScope.localStorage?.setItem(DOCK_STORE, JSON.stringify({ ...dockSizes(), [`${dock.element.dataset.mode}.${side}`]: size })); } catch { /* not remembered */ } } });
  }
  dock.element.dataset.mode = activation.id;
  activation.docks.push(dock);
  return dock.body;
}

function activateMode(id, params = {}) {
  return enqueueMode(async () => {
    try { await activateModeNow(id, params); } finally { dropKeptDocks(); } // what the mode did not take over again
  });
}
async function activateModeNow(id, params) {
  let entry = modeEntries.get(String(id));
  if (!entry) throw codedError('E9003', `Unknown analysis mode: ${id}`);
  if (!entry.impl) {
    await loadLazyExtension(entry.extension);
    entry = modeEntries.get(String(id));
    if (!entry?.impl) {
      if (entry) entry.failed = `Extension ${entry.extension} did not register this mode`;
      renderModeSwitcher();
      throw codedError('E8011', `Extension ${entry?.extension || '?'} did not register mode ${id}`);
    }
  }
  if (layoutPresent && bootFinished) await Promise.race([userDataReady, new Promise((resolveWait) => setTimeout(resolveWait, 1500))]); // the user's technology and passives
  const availability = modeAvailability(entry);
  if (!availability.available) throw codedError('E9003', `${entry.title} is not available: ${availability.reason}`);
  const previous = deactivateModeNow(true);
  const controller = new AbortController();
  const activation = {
    id: entry.id, owner: entry.extension, entry, params: { ...(params || {}) }, controller, docks: [],
    tracked: { opacity: new Set(), groups: new Set(), labels: new Set(), legends: new Set(), panels: new Set(), toolbar: new Set(), actions: new Set(), unsubscribe: new Set() },
  };
  activeMode = activation;
  const panel = hasDocument ? createPanel(entry.extension, { id: `mode-${entry.id}`, title: modeHeading(entry), location: 'inspector', order: 5, open: true }) : null;
  if (panel) {
    const section = panel.closest('details');
    section?.setAttribute('data-mode', entry.id);
    // The active mode's panel sits at the top of the inspector when the viewer offers a slot.
    const slot = bridge?.inspectorModeSlot?.();
    if (slot && section) slot.append(section);
    bridge?.analysisMode?.(true, { entered: true });
  }
  const ctx = Object.freeze({
    panel,
    params: Object.freeze({ ...activation.params }),
    signal: controller.signal,
    dock: (options) => openDock(activation, options || {}),
  });
  try {
    await entry.impl.activate(ctx);
  } catch (error) {
    if (activeMode === activation) { activeMode = null; cleanupActivation(activation); }
    renderModeSwitcher();
    if (previous) emit('mode:changed', { id: null, previous });
    throw error;
  }
  pendingReactivate = null;
  emit('mode:changed', { id: entry.id, previous });
  renderModeSwitcher();
}

async function loadLazyExtension(extensionId) {
  if (extensions.has(extensionId)) return extensions.get(extensionId);
  const lazy = lazyExtensions.get(extensionId);
  if (!lazy) return null;
  if (!lazy.loading) lazy.loading = activateExtension(lazy.url, { ...lazy.descriptor, id: extensionId });
  return lazy.loading;
}

function declareLazyExtension(id, url, descriptor) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(id || ''))) {
    warn(`lazy extension ${url} needs an id`, new Error('missing id'));
    return;
  }
  if (lazyExtensions.has(id) || extensions.has(id)) { warn(`extension id ${id} is declared twice`, new Error('duplicate')); return; }
  lazyExtensions.set(id, { url, descriptor: { ...descriptor, activation: 'lazy' }, loading: null });
  for (const mode of Array.isArray(descriptor.modes) ? descriptor.modes : []) {
    try {
      const entry = modeSpec(mode, id, true);
      if (modeEntries.has(entry.id)) { warn(`mode ${entry.id} is declared twice; keeping the first`, new Error('duplicate')); continue; }
      modeEntries.set(entry.id, entry);
    } catch (error) {
      warn(`extension ${id} declares an invalid mode`, error);
    }
  }
  for (const name of Array.isArray(descriptor.provides) ? descriptor.provides : []) {
    if (SERVICE_NAME.test(String(name)) && !serviceProviders.has(name)) serviceProviders.set(String(name), id);
  }
  renderModeSwitcher();
}

function provideService(owner, name, impl) {
  if (!SERVICE_NAME.test(String(name || ''))) throw codedError('E9003', `Service name "${name}" must be 1-64 characters [A-Za-z0-9._-]`);
  if (impl == null) throw codedError('E9003', `Service ${name} needs an implementation`);
  const record = { owner, impl };
  services.set(String(name), record);
  return Object.freeze({ remove() { if (services.get(String(name)) === record) services.delete(String(name)); } });
}

async function getService(name) {
  const key = String(name || '');
  if (services.has(key)) return services.get(key).impl;
  const provider = serviceProviders.get(key);
  if (!provider) return key === 'passives' ? legacyPassives : null;
  let timer = null;
  try {
    const loaded = await Promise.race([
      loadLazyExtension(provider),
      new Promise((resolveLoad) => { timer = setTimeout(() => resolveLoad('timeout'), SERVICE_LOAD_TIMEOUT_MS); }),
    ]);
    if (loaded === 'timeout') { warn(`service ${key}: extension ${provider} did not load within ${SERVICE_LOAD_TIMEOUT_MS / 1000} s`, new Error('timeout')); return null; }
  } finally {
    clearTimeout(timer);
  }
  if (services.has(key)) return services.get(key).impl;
  warn(`service ${key}: extension ${provider} loaded but did not provide it`, new Error('not provided'));
  return null;
}

function setExcitation(document, options = {}) {
  excitationDocument = Object.freeze(validateExcitation(document, { source: options.source }));
  emit('excitation:changed', { source: excitationDocument.source });
}

function clearExcitation() {
  if (!excitationDocument) return;
  excitationDocument = null;
  emit('excitation:changed', { source: null });
}

function excitationForNet(target) {
  if (!excitationDocument) return [];
  return terminalsForConductor(excitationDocument, target, { shapes: viewData()?.shapes || [], pins: layoutIndex()?.pins || [] });
}

// ?mode=<id> with prefixed parameters (<id>.<name>=value). ?mode=em-field and ?em=1 are links from before the
// skin depth and field view moved to the EMprobe plugin: they mean its mode, and em-field.<name> its parameters.
const MOVED_MODES = Object.freeze({ 'em-field': { id: 'emprobe', title: 'Skin depth & magnetic field', plugin: 'EMprobe' } });
function deepLinkRequest(search) {
  const query = new URLSearchParams(search || '');
  let id = query.get('mode');
  if (!id && query.has('em') && query.get('em') !== '0') id = 'em-field';
  if (!id) return null;
  const moved = MOVED_MODES[id] || null;
  const params = {};
  for (const prefix of moved ? [id, moved.id] : [id]) for (const [key, value] of query) if (key.startsWith(`${prefix}.`)) params[key.slice(prefix.length + 1)] = value;
  return { id: moved ? moved.id : id, params, moved };
}

function maybeDeepLink() {
  if (deepLinkDone || !bootFinished || !layoutPresent || typeof location === 'undefined') return;
  deepLinkDone = true;
  const request = deepLinkRequest(location.search);
  if (!request) return;
  if (!modeEntries.has(request.id)) {
    if (!request.moved) { showToast(`The address asks for the analysis “${request.id}”, which no installed plugin has.`, { kind: 'warn', ms: 12000, action: { label: 'Manage plugins…', run: () => openPluginManager() } }); return; }
    const { title, plugin } = request.moved;
    const off = pluginEntries.some((entry) => (entry.enabled === false || entry.incompatible) && entry.modes?.some((mode) => mode.id === request.id));
    const why = pluginEntries.some((entry) => entry.enabled !== false && entry.incompatible && entry.modes?.some((mode) => mode.id === request.id)) ? 'needs a newer viewer' : 'is switched off';
    showToast(off ? `${title} is in the ${plugin} plugin, which ${why}.` : `${title} moved to the ${plugin} plugin.`,
      { kind: 'info', ms: 15000, action: { label: off ? 'Manage plugins…' : 'How to install', run: () => openPluginManager({ help: true }) } });
    return;
  }
  activateMode(request.id, request.params).catch((error) => {
    warn(`deep link mode ${request.id} failed`, error);
    showToast(`${error.code ? `${error.code}: ` : ''}${error.message}`, { kind: 'warn' });
  });
}

// ---- viewer hooks --------------------------------------------------------------------------------------

function onLayoutCleared() {
  if (!layoutPresent) return;
  // An active mode is stopped for the old layout and re-activated with the same params for the new one.
  if (activeMode) {
    const params = modeParamsNow(activeMode); // [engine-render]
    const id = deactivateModeNow(true);
    pendingReactivate = { id, params };
    emit('mode:changed', { id: null, previous: id });
  }
  layoutPresent = false;
  passivesService.clear(); techService.clear(); // engine-services
  stackCache = null;
  lastSelection = null;
  clearShapeLayer(false);
  if (opacityLayers.size) { opacityLayers.clear(); bridge?.setShapeTransparency?.(null, null); }
  clearFocus(); // [engine-render]
  for (const [key, entry] of [...overlayGroups]) if (!entry.persist) removeGroup(key);
  for (const key of [...labels.keys()]) removeLabel(key);
  for (const legend of [...legends.values()]) setLegend(legend.owner, legend.name, null);
  emit('layout:cleared', {});
}

// What the file of a reloaded layout has that is new; extensions get their own object, the arrays are shared.
function changeDetails(changed) {
  if (!changed) return null;
  return {
    cells: [...(changed.cells || [])], layers: [...(changed.layers || [])],
    shapes: changed.shapes ? { added: changed.shapes.added, removed: changed.shapes.removed } : null,
    nets: changed.nets ? [...changed.nets] : null, idMap: changed.idMap || null, runs: changed.runs || null, parts: changed.parts ? { ...changed.parts } : null, recentred: changed.recentred !== false,
  };
}

function onLayoutLoaded(changed = null) {
  layoutPresent = true;
  loadedKey = bridge.loadKey() || bridge.layoutKey();
  changeLog.note(changed);
  passivesService.load(changed); techService.load(changed);
  stackCache = null;
  lastSelection = null;
  labelsDirty = true;
  syncUserData();
  emit('layout:loaded', () => ({ info: layoutInfo(), changed: changeDetails(changed) }));
  if (listenerCount('selection:changed')) selectionChanged();
  renderSelectionActions();
  if (modeEntries.size) renderModeSwitcher();
  if (pendingReactivate) {
    const { id, params } = pendingReactivate;
    pendingReactivate = null;
    const entry = modeEntries.get(id);
    if (entry && modeAvailability(entry).available) activateMode(id, params).catch((error) => warn(`mode ${id} could not be re-activated`, error));
    else dropKeptDocks();
  }
  maybeDeepLink();
}

// [engine-render] The file of the opened layout changed and its new content is on screen, with view and
// selection as before. Follows 'layout:loaded' at once: the viewer does not wait for any mode or plugin.
function onLayoutReloaded(details) {
  emit('layout:reloaded', () => ({ info: layoutInfo(), changed: changeDetails(details?.changed || {}) }));
}
// [engine-render] A mode may say with which parameters it wants to be activated again after a reload.
function modeParamsNow(activation) {
  const current = safely(`mode ${activation.id} capture()`, () => activation.entry.impl?.capture?.());
  return current && typeof current === 'object' ? { ...activation.params, ...current } : activation.params;
}

function onInspector() {
  if (selectionActions.size) renderSelectionActions();
  if (!listenerCount('selection:changed')) return;
  if (selectionChanged()) emit('selection:changed', () => ({ selection: selectionSnapshot() }));
}

function onViewChanged() {
  stackCache = null;
  if (shapeLayer) shapeLayer.gain = fillGain(); // the style may have changed the surface tint
  if (labels.size) {
    for (const label of labels.values()) labelWorld(label);
    labelsDirty = true;
  }
  for (const primitive of primitives.values()) primitive.rebuild(); // engine-platform: heights follow the Z scale
  emitCoalesced('view:changed');
}

// Shape under a viewport pixel (grid-indexed pickAt when the viewer offers it, else a raycast).
function hitAt(clientX, clientY) {
  let record = null;
  let worldPoint = null;
  if (bridge.pickAt) {
    // The viewer's grid-indexed pick: cost follows the cells under the cursor, not the shape count.
    const hit = bridge.pickAt(clientX, clientY);
    record = hit?.record || null;
    worldPoint = hit?.worldPoint || null;
  } else {
    const rect = bridge.canvas.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(pointer, bridge.camera);
    const meshes = [];
    for (const root of bridge.pickRoots()) {
      if (!root.visible) continue;
      root.traverseVisible((object) => { if (object.isMesh && (object.userData?.records || object.userData?.record)) meshes.push(object); });
    }
    const hit = raycaster.intersectObjects(meshes, false)[0] || null;
    if (hit) record = hit.object.isInstancedMesh ? hit.object.userData.records?.[hit.instanceId] : hit.object.userData.record;
    worldPoint = hit?.point || null;
  }
  const member = record?.records?.length ? record.records[0] : record;
  const shape = member ? (member.shape || member.source) : null;
  return { record, member, shape, point: worldPoint ? fromWorld(worldPoint) : null };
}

function hitPayload(hit, event, started, extra = {}) {
  return {
    shapeIndex: Number.isInteger(hit.shape?.shapeIndex) ? hit.shape.shapeIndex : null,
    layer: hit.member?.layer || null,
    netKey: hit.member?.netKey || hit.shape?.netKey || null,
    hierPath: hit.member?.hierPath ?? null,
    point: hit.point,
    button: extra.button ?? null,
    shiftKey: event.shiftKey === true,
    altKey: event.altKey === true,
    ctrlKey: event.ctrlKey === true || event.metaKey === true,
    pin: extra.pin ? pinRecord(extra.pin) : null,
    clientX: event.clientX,
    clientY: event.clientY,
    pickMs: performance.now() - started,
  };
}

function onPick(event, pin = null) {
  if (!listenerCount('pick') || !bridge || !viewData()) return;
  const started = performance.now();
  emit('pick', hitPayload(hitAt(event.clientX, event.clientY), event, started, { button: event.button, pin }));
}

// ---- hover: pointermove is listened to only while somebody subscribes to 'hover' ---------------
const HOVER_INTERVAL_MS = 34; // <= 30 Hz
let hoverAttached = null;
let hoverEvent = null;
let hoverTimer = null;
let hoverLastAt = 0;
let hoverOnGeometry = false;

function hoverBusy() {
  return moving || bridge?.controls?.isInteracting?.() === true || (bridge?.fastMode?.() === true);
}

function runHover() {
  hoverTimer = null;
  hoverLastAt = performance.now();
  const event = hoverEvent;
  if (!event || !listenerCount('hover') || !bridge || !viewData() || hoverBusy()) return;
  const started = performance.now();
  const hit = hitAt(event.clientX, event.clientY);
  if (hit.shape || hit.member) {
    hoverOnGeometry = true;
    emit('hover', hitPayload(hit, event, started));
  } else if (hoverOnGeometry) {
    hoverOnGeometry = false;
    emit('hover', null);
  }
}

function onHoverMove(event) {
  hoverEvent = { clientX: event.clientX, clientY: event.clientY, shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey };
  if (hoverTimer != null) return;
  hoverTimer = setTimeout(runHover, Math.max(0, HOVER_INTERVAL_MS - (performance.now() - hoverLastAt)));
}

function onHoverLeave() {
  hoverEvent = null;
  if (hoverTimer != null) { clearTimeout(hoverTimer); hoverTimer = null; }
  if (hoverOnGeometry) { hoverOnGeometry = false; emit('hover', null); }
}

function syncHoverListener() {
  const canvas = bridge?.canvas;
  const wanted = Boolean(canvas && listenerCount('hover'));
  if (wanted && !hoverAttached) {
    canvas.addEventListener('pointermove', onHoverMove, { passive: true });
    canvas.addEventListener('pointerleave', onHoverLeave, { passive: true });
    hoverAttached = canvas;
  } else if (!wanted && hoverAttached) {
    hoverAttached.removeEventListener('pointermove', onHoverMove);
    hoverAttached.removeEventListener('pointerleave', onHoverLeave);
    hoverAttached = null;
    onHoverLeave();
  }
}

function onAfterRender() {
  if (!labels.size && !listenerCount('camera:changed')) return;
  const changed = cameraSignatureChanged();
  if (labels.size && (changed || labelsDirty)) {
    labelsDirty = false;
    placeLabels();
  }
  if (changed) scheduleCameraEvent();
}

function onMotion(isMoving) {
  moving = isMoving;
  for (const entry of overlayGroups.values()) {
    const group = entry.group;
    if (group.userData.hideWhileMoving !== true) {
      if (group.userData.vl3dHiddenForMotion) { group.visible = true; delete group.userData.vl3dHiddenForMotion; }
      continue;
    }
    if (isMoving && group.visible) { group.visible = false; group.userData.vl3dHiddenForMotion = true; }
    else if (!isMoving && group.userData.vl3dHiddenForMotion) { group.visible = true; delete group.userData.vl3dHiddenForMotion; }
  }
}

// The viewer calls hooks.<name>() at a handful of places; see "Viewer hooks" in docs/EXTENSION_API.md.
const hooks = Object.freeze({
  layoutCleared: onLayoutCleared,
  layoutLoaded: onLayoutLoaded,
  layoutReloaded: onLayoutReloaded, // [engine-render]
  inspectorUpdated: onInspector,
  layersChanged: () => emitCoalesced('layers:changed'),
  viewChanged: onViewChanged,
  pick: onPick,
  afterRender: onAfterRender,
  labelBoxes,
  technologyDrawing: () => techService.drawing(),
  // The layers of a layout about to be drawn, as the user has described them; null: as in the file.
  describeLayers: (plain, layers, meta) => techService.describe(plain, layers, stackOf(plain, meta)),
  beforeRender: (isMoving) => {
    if (isMoving === moving) return;
    if (overlayGroups.size) onMotion(isMoving); else moving = isMoving;
    if (isMoving && hoverOnGeometry) { hoverOnGeometry = false; emit('hover', null); }
    emit('camera:motion', () => ({ moving: isMoving }));
  },
  boot: bootExtensions,
  serverLayoutKey,
  viewerReady: () => viewerReadyResolve?.(),
});

// 'tasks:changed' { tasks, running }: at most ten times a second while something runs, at once when one starts or ends.
let tasksTimer = null;
onTasksChanged((task, what) => {
  if (!listenerCount('tasks:changed') || what === 'paint') return;
  const tell = () => { clearTimeout(tasksTimer); tasksTimer = null; emit('tasks:changed', () => { const list = tasks.list(); return { tasks: list, running: list.filter((entry) => entry.state === 'running').length }; }); };
  if (what !== 'updated') tell(); else tasksTimer ??= setTimeout(tell, 100);
});

export function attachViewer(viewerBridge) {
  bridge = viewerBridge;
  viewerBridge.scene.add(overlayRoot);
  syncHoverListener();
  // 'view:option' { id, value }: forwarded only while somebody listens (emit() returns early otherwise).
  viewerBridge.viewOptions?.subscribe?.((change) => emit('view:option', change));
  return hooks;
}

// Test support: the pure parts of the host without a viewer.
export const internals = Object.freeze({
  createApi, emit, listeners, hooks, overlayRoot, activateExtension, declareLazyExtension, deepLinkRequest,
  get bridge() { return bridge; }, get activeMode() { return activeMode; }, lazyExtensions, modeEntries,
  setServerReachable(value) { serverReachable = Boolean(value); },
  applyPluginPayload, unloadExtension, opacityLayers, primitives,
});

// ---- engine-services: api.passives and api.tech -----------------------------------------------------------
// Shared by every extension (not namespaced by owner). Both are inert until their first call. Settings live in
// localStorage under vl3d.<service>.<key> and on the local server (viewer/user-store.js).
let storeWarned = false;
const userStore = createUserStore({
  local: () => globalScope.localStorage,
  async request(method, body) {
    const response = await fetch(new URL('../../api/user-data', import.meta.url), { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive: method === 'PUT' });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw codedError(payload?.error?.code || 'E8010', payload?.error?.message || `Settings request failed (${response.status})`);
    return payload;
  },
  onError(error) {
    warn('settings could not be kept on the server', error);
    if (!storeWarned) { storeWarned = true; showToast(`Technology and passive settings stay in this browser only: ${error.message}`, { kind: 'warn', ms: 9000 }); }
  },
});
if (hasDocument) globalScope.addEventListener?.('pagehide', () => userStore.flush());

// The open layout's settings from the server, and once per layout what the former field view had stored. Modes
// wait for it (briefly), so that their first result already uses the user's values.
let userDataReady = Promise.resolve();
function syncUserData() {
  const key = layoutInfo()?.key;
  if (!key) return;
  const run = async () => {
    await bootDone;
    if (layoutInfo()?.key !== key) return;
    if (serverReachable) {
      const technology = techService.technologyId();
      const changed = await userStore.pull([{ kind: 'tech', key: technology }, { kind: 'passives', key: `user:${key}` }, { kind: 'passives', key: 'patterns' }]);
      if (layoutInfo()?.key !== key) return;
      if (changed.some((entry) => entry.kind === 'tech')) techService.reload();
      if (changed.some((entry) => entry.kind === 'passives')) passivesService.reload();
    }
    const { carried, lost } = emFieldLeftovers(globalScope.localStorage, key, passivesService.api);
    if (carried) showToast(`${carried} coil ${carried === 1 ? 'mark' : 'marks'} of the former field view moved to Inspector → Passives.`, { ms: 9000 });
    if (lost) showToast(`${lost} coil ${lost === 1 ? 'mark' : 'marks'} of the former field view no longer ${lost === 1 ? 'fits' : 'fit'} this layout. Mark ${lost === 1 ? 'it' : 'them'} again under Inspector → Passives.`, { kind: 'warn', ms: 12000 });
  };
  userDataReady = run().catch((error) => warn('user settings', error));
}
const passivesService = createPassivesService({
  layoutKey: () => layoutInfo()?.key || '', data: viewData, index: layoutIndex, layers: stackLayers,
  task: (spec) => tasks.start(spec), dropTask: (id) => tasks.remove(`viewer/${id}`), pins: () => (layoutIndex()?.pins || []).map(pinRecord), extras: () => viewData()?.technology?.electricalExtras || null,
  storage: userStore.storage('passives'), emit,
});
// Until plugins have moved to api.passives, services.get('passives') answers in the old shape.
const legacyPassives = createLegacyPassives(passivesService.api, () => console.warn("[VL3D extensions] services.get('passives') is deprecated: use api.passives"));
const techService = createTechService({
  drawn: () => { const file = bridge?.fileStack?.(); return file ? { structure: file.structure, heights: file.heights } : null; }, redraw: () => bridge?.redrawLayers?.(),
  data: viewData, index: layoutIndex, layers: fileLayers, dielectrics: () => normalizedDielectrics(viewData()?.technology),
  substrate: () => normalizedSubstrate(viewData()?.technology), storage: userStore.storage('tech'), emit,
  subscribe: (type, handler) => subscribe('', type, handler),
});

const globalApi = createApi('', {});
try {
  if (!Object.hasOwn(globalScope, 'VL3D')) {
    Object.defineProperty(globalScope, 'VL3D', { value: globalApi, writable: false, configurable: true, enumerable: true });
  }
} catch (error) {
  warn('window.VL3D could not be defined', error);
}
