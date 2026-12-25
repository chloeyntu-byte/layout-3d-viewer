// Extension host logic without a browser: colormaps, physical height mapping, events, layout readers,
// shape colour overrides and API immutability, against a fake viewer bridge (docs/EXTENSION_API.md).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from '../../public/vendor/three.module.min.js';
import {
  COLORMAPS, colormapBytes, colormapCss, legendTicks, resolveStops, sampleStops, scalarRange, scalarToUnit,
} from '../../public/src/extension-colormap.js';
import { buildZMap, electricalProperties, normalizedDielectrics, normalizedSubstrate, yToZ, zToY } from '../../public/src/extension-stack.js';
import { buildLayoutIndex } from '../../public/src/model.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const close = (actual, expected, message, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} != ${expected}`);

// ---- colormaps ---------------------------------------------------------------------------------
for (const name of Object.keys(COLORMAPS)) {
  const stops = resolveStops(name);
  const first = sampleStops(stops, 0);
  const last = sampleStops(stops, 1);
  assert.deepEqual(first.map((value) => Math.round(value * 255)), stops[0].rgb.map((value) => Math.round(value * 255)), `${name} starts at its first stop`);
  assert.deepEqual(last.map((value) => Math.round(value * 255)), stops.at(-1).rgb.map((value) => Math.round(value * 255)), `${name} ends at its last stop`);
  const bytes = colormapBytes(stops);
  assert.equal(bytes.length, 256 * 4, `${name} LUT is 256 RGBA entries`);
  assert.equal(bytes[3], 255);
  assert.match(colormapCss(stops), /^linear-gradient\(to right, #[0-9a-f]{6} 0\.0%/);
}
assert.throws(() => resolveStops('nope'), /Unknown colormap/);
assert.deepEqual(sampleStops(resolveStops(['#000000', '#ffffff']), 0.5).map((value) => Number(value.toFixed(3))), [0.5, 0.5, 0.5]);
assert.deepEqual(sampleStops(resolveStops([[0, '#000'], [0.25, '#fff'], [1, '#000']]), 0.25).map(Number), [1, 1, 1]);
assert.deepEqual(scalarRange([3, Number.NaN, -1, 7]), { min: -1, max: 7, log: false });
assert.deepEqual(scalarRange([0, 1e-3, 10], { log: true }), { min: 1e-3, max: 10, log: true });
assert.deepEqual(scalarRange([1, 2], { min: 0, max: 4 }), { min: 0, max: 4, log: false });
close(scalarToUnit(5, { min: 0, max: 10, log: false }), 0.5, 'linear unit');
close(scalarToUnit(1, { min: 0.01, max: 100, log: true }), 0.5, 'log unit');
assert.ok(Number.isNaN(scalarToUnit(-1, { min: 0.01, max: 100, log: true })), 'non-positive values are unplaceable on a log scale');
close(scalarToUnit(99, { min: 0, max: 10, log: false }), 1, 'values clamp to the range');
// Colour bar labels: the true ends, and round values between them at their own place.
const ticks = (min, max, log = true) => legendTicks({ min, max, log }).map(({ value, share }) => [value, Number(share.toFixed(3))]);
assert.deepEqual(ticks(0, 10, false), [[0, 0], [5, 0.5], [10, 1]]);
assert.deepEqual(ticks(0.01, 100), [[0.01, 0], [0.1, 0.25], [1, 0.5], [10, 0.75], [100, 1]]);
assert.deepEqual(ticks(1.46, 92), [[1.46, 0], [10, 0.464], [92, 1]], 'one decade inside: not at the left end');
assert.deepEqual(ticks(3, 8), [[3, 0], [5, 0.521], [8, 1]], 'no decade inside');
assert.deepEqual(ticks(4, 4), [[4, 0]]);
for (const [min, max] of [[1e-9, 1e3], [2e-7, 3e-1], [0.7, 1300], [1, 1e5]]) {
  const shares = ticks(min, max).map((entry) => entry[1]);
  assert.deepEqual([shares[0], shares.at(-1)], [0, 1]);
  assert.ok(shares.length >= 3 && shares.every((share, index) => !index || share - shares[index - 1] >= 0.239), `${min}..${max}: ${shares}`);
}

// ---- physical height mapping ----------------------------------------------------------------------
const linear = buildZMap([{ zBottomUm: 0, zTopUm: 1, y0: 0, y1: 10 }, { zBottomUm: 1, zTopUm: 2, y0: 10, y1: 20 }], 10);
close(zToY(linear, 0.5), 5, 'linear stack');
close(zToY(linear, 3), 30, 'extrapolates above the stack with the top slope');
close(zToY(linear, -1), -10, 'extrapolates below the stack with the bottom slope');
// Spread stack: faces are separated by visual gaps that do not exist physically.
const spread = buildZMap([
  { zBottomUm: 0, zTopUm: 0.2, y0: 0, y1: 2 },
  { zBottomUm: 0.4, zTopUm: 0.7, y0: 10, y1: 13 },
  { zBottomUm: 1.2, zTopUm: 1.5, y0: 30, y1: 33 },
], 10);
close(zToY(spread, 0.7), 13, 'layer top face maps exactly');
close(zToY(spread, 1.2), 30, 'next bottom face maps exactly');
close(zToY(spread, 0.95), 21.5, 'heights between faces interpolate between those faces');
for (const z of [-0.5, 0, 0.1, 0.3, 0.55, 0.95, 1.3, 2]) close(yToZ(spread, zToY(spread, z)), z, `inverse at ${z}`, 1e-9);
const parallel = buildZMap([{ zBottomUm: 0, zTopUm: 1, y0: 0, y1: 10 }, { zBottomUm: 0.5, zTopUm: 0.8, y0: 2, y1: 3 }], 10);
for (let index = 1; index < parallel.y.length; index += 1) assert.ok(parallel.y[index] >= parallel.y[index - 1], 'mapping stays monotonic with overlapping layers');
close(zToY(buildZMap([], 7), 2), 14, 'empty stack uses the fallback slope');
assert.deepEqual(electricalProperties({ conductivitySPerM: '5.8e7', sheetResistanceOhmSq: -1, cutSizeUm: 0.2, electrical: { resistancePerCutOhm: 2 } }),
  { conductivitySPerM: 5.8e7, resistancePerCutOhm: 2, cutSizeUm: [0.2, 0.2] });
assert.deepEqual(electricalProperties({}), {});
assert.deepEqual(normalizedDielectrics({ dielectrics: [{ zBottomUm: 1, zTopUm: 2, epsilonR: 4 }, { zBottomUm: 0, zTopUm: 1, epsilonR: 3.9, name: 'a' }, { zBottomUm: 2, zTopUm: 1, epsilonR: 4 }] }),
  [{ name: 'a', zBottomUm: 0, zTopUm: 1, epsilonR: 3.9 }, { zBottomUm: 1, zTopUm: 2, epsilonR: 4 }]);
assert.deepEqual(normalizedSubstrate({ substrate: { epsilonR: 11.9 } }), { zTopUm: 0, epsilonR: 11.9 });
assert.equal(normalizedSubstrate({}), null);

// ---- host against a fake viewer bridge --------------------------------------------------------------
const memory = new Map();
globalThis.localStorage = { getItem: (key) => (memory.has(key) ? memory.get(key) : null), setItem: (key, value) => memory.set(key, String(value)), removeItem: (key) => memory.delete(key) };
const { attachViewer, EXTENSION_API_VERSION, internals } = await import('../../public/src/extension-host.js');
const api = globalThis.VL3D;
assert.ok(api && Object.isFrozen(api) && Object.isFrozen(api.layout) && Object.isFrozen(api.overlay), 'window.VL3D exists at module load and is frozen');
assert.equal(api.version, EXTENSION_API_VERSION);
assert.equal(api.id, '');
assert.equal(api.layout.info(), null, 'no layout before attach');
assert.deepEqual(api.layout.shapes({}), []);
assert.deepEqual(api.stack.layers(), []);
assert.equal(api.selection.get().traceStatus, '');
assert.throws(() => { 'use strict'; api.layout = null; }, TypeError);
assert.throws(() => api.on('no-such-event', () => {}), /Unknown extension event/);
assert.equal(api.backend.available, false);
await assert.rejects(api.backend.fetch('/x'), (error) => error.code === 'VL3D-E8010');

const raw = JSON.parse(readFileSync(join(root, 'examples/hierarchy-demo.json'), 'utf8'));
raw.shapes.push({ type: 'path', layer: 'M1', hierPath: 'DEMO', net: 'IN', width: 0.2, points: [[0, 0], [2, 0], [2, 1]], bbox: { min: [-0.1, -0.1], max: [2.1, 1] } });
raw.deviceScopes = { 'DEMO/U1': { kind: 'module' }, 'DEMO/U2': { kind: 'capacitor', master: { cell: 'CAP' } } };
raw.technology = { profile: 'fixture', dielectrics: [{ zBottomUm: 0, zTopUm: 2, epsilonR: 3.9 }], substrate: { zTopUm: 0, epsilonR: 11.9 } };
raw.layers.find((layer) => layer.name === 'M1').conductivitySPerM = 5.8e7;
raw.layers.find((layer) => layer.name === 'M1').electrical = { rhoVsWidth: [[0.1, 0.05]], conductivitySPerM: 1, cutBy: 'M1_SLOT' };
raw.technology.electricalExtras = { temperatureC: 25 };
raw.labels = [{ text: 'VDD', layer: 'M1', x: 1, y: 2, hierPath: 'DEMO', mapped: true }, { text: 'NOTE', layer: '63/5', x: 0, y: 0, hierPath: 'DEMO', mapped: false }];
const data = { ...raw, shapes: raw.shapes.map((shape) => ({ ...shape })), instances: raw.instances.map((instance) => ({ ...instance })) };
const index = buildLayoutIndex(data);
let zScale = 1;
let spreadGap = 0; // world units inserted above every layer (a "stack spreading" display mode)
const layerMeta = new Map(data.layers.map((layer, position) => [layer.name, { ...layer, base: layer.zBottomUm, thickness: layer.zTopUm - layer.zBottomUm, position }]));
const bounds = { minX: 0, minY: 0, maxX: 24, maxY: 14, centerX: 12, centerY: 7, sizeX: 24, sizeY: 14, radius: 24 };
const selection = { netKeys: new Set(), instancePaths: new Set(), instancePath: '', record: null, traceIndices: new Set(), traceResult: null, tracePending: false };
let selectionReads = 0;
let override = null;
let refreshes = 0;
const calls = [];
let transparency = null;
const layerBaseY = (name) => layerMeta.get(name).base * zScale * 10 + layerMeta.get(name).position * spreadGap;
const layerVisualHeight = (name) => layerMeta.get(name).thickness * zScale * 10;
const scene = new THREE.Scene();
const hooks = attachViewer({
  scene, camera: new THREE.PerspectiveCamera(), controls: { target: new THREE.Vector3() }, canvas: null, viewport: null,
  data: () => data, electricalData: () => raw, index: () => index, bounds: () => bounds,
  layoutKey: () => 'SYNTHETIC_DEMO/DEMO/layout', loadKey: () => 'SYNTHETIC_DEMO/DEMO/layout', sourceName: () => 'data/demo.json',
  layerMeta: () => layerMeta, layerVisible: (name) => name !== 'POLY',
  layerSemantic: (layer) => layer.semantic, metalNumber: (layer) => (/^M(\d+)$/.exec(layer.name)?.[1] ? Number(/^M(\d+)$/.exec(layer.name)[1]) : null),
  isAuxiliaryLayer: () => false, isConnectorLayer: (name) => ['CT', 'V1'].includes(name),
  worldX: (x) => x - bounds.centerX, worldZ: (y) => -(y - bounds.centerY), layerBaseY, layerVisualHeight,
  connectorSpan: (name) => ({ bottom: layerBaseY(name) - 0.1, top: layerBaseY(name) + layerVisualHeight(name) + 0.1 }),
  setShapeTransparency: (levels, indices) => { transparency = levels && { levels: [...levels], indices }; },
  worldUnitsPerUm: () => zScale * 10, style: () => 'metal', theme: () => 'dark', themeBackground: () => 0x0c0f0d,
  selection: () => { selectionReads += 1; return selection; },
  selectNet: (key, additive) => calls.push(['selectNet', key, additive]), selectPin: (pin) => calls.push(['selectPin', pin.terminal]),
  selectInstance: (path) => calls.push(['selectInstance', path]), clearSelection: () => calls.push(['clear']),
  focusBBox: (bbox, options) => calls.push(['focus', bbox, options]), fit: () => calls.push(['fit']),
  setCameraView: (position, target) => calls.push(['camera', position.toArray(), target.toArray()]),
  pickRoots: () => [], setShapeColorOverride: (fn) => { override = fn; refreshes += 1; }, requestRender: () => {},
});
assert.ok(scene.children.includes(internals.overlayRoot), 'overlay root is a world-space child of the scene');

// Events: no listener => no payload construction.
hooks.inspectorUpdated();
hooks.layoutLoaded();
assert.equal(selectionReads, 0, 'selection state is not read when nobody listens');
const received = [];
const offLoaded = api.on('layout:loaded', (payload) => received.push(['loaded', payload.info.key]));
const offBroken = api.on('layout:loaded', () => { throw new Error('a broken handler must not stop the others'); });
api.on('layout:loaded', () => received.push(['loaded-2']));
const originalWarn = console.warn;
console.warn = () => {};
hooks.layoutLoaded();
console.warn = originalWarn;
assert.deepEqual(received, [['loaded', 'SYNTHETIC_DEMO/DEMO/layout'], ['loaded-2']]);
offLoaded();
offBroken();
received.length = 0;
const layerEvents = [];
api.on('layers:changed', (payload) => layerEvents.push(payload));
for (let count = 0; count < 5; count += 1) hooks.layersChanged();
await Promise.resolve();
assert.equal(layerEvents.length, 1, 'layer visibility changes are coalesced per task');
const views = [];
api.on('view:changed', (payload) => views.push(payload));
hooks.viewChanged();
await Promise.resolve();
assert.deepEqual(views, [{ zScale: 10, style: 'metal', theme: 'dark' }]);
const selections = [];
api.on('selection:changed', (payload) => selections.push(payload.selection));
hooks.inspectorUpdated();
assert.equal(selections.length, 1, 'first inspector update after subscribing reports the selection');
hooks.inspectorUpdated();
assert.equal(selections.length, 1, 'unchanged selection is not re-emitted');
selection.netKeys = new Set(['DEMO::IN']);
hooks.inspectorUpdated();
assert.equal(selections.length, 2);
assert.deepEqual(selections[1].netKeys, ['DEMO::IN']);
selection.netKeys.add('DEMO::OUT');
hooks.inspectorUpdated();
assert.equal(selections.length, 3, 'in-place set mutation is detected');

// Layout readers.
const info = api.layout.info();
assert.deepEqual(info, { key: 'SYNTHETIC_DEMO/DEMO/layout', library: 'SYNTHETIC_DEMO', cell: 'DEMO', view: 'layout', source: 'data/demo.json', units: 'um', bounds: { minX: 0, minY: 0, maxX: 24, maxY: 14 }, shapeCount: data.shapes.length });
assert.equal(api.layout.data(), raw, 'data() is the raw layout');
assert.equal(api.layout.viewData(), data);
assert.ok(api.layout.nets().some((net) => net.key === 'DEMO::IN' && net.name === 'IN' && net.scope === 'DEMO'));
const pins = api.layout.pins({ name: 'IN' });
assert.equal(pins.length, 1);
assert.deepEqual(Object.keys(pins[0]).sort(), ['bbox', 'figureIndex', 'hierPath', 'layer', 'name', 'netKey']);
const inShapes = api.layout.shapes({ netKey: 'DEMO::IN' });
assert.ok(inShapes.every((shape) => shape.netKey === 'DEMO::IN'));
const path = inShapes.find((shape) => shape.type === 'path');
assert.equal(path.index, data.shapes.length - 1, 'shape index is the index into data().shapes');
assert.ok(path.footprints.length >= 1 && path.footprints.every((ring) => ring.length >= 4), 'paths are expanded to polygons');
assert.deepEqual(api.layout.shapes({ indices: [1, 999, -1] }).map((shape) => shape.index), [1]);
assert.ok(api.layout.shapes({ bbox: { min: [4.9, 4.9], max: [5.0, 5.0] } }).some((shape) => shape.index === 1));
assert.ok(api.layout.shapes({ layer: 'm1' }).every((shape) => shape.layer === 'M1'));
const subtree = api.layout.shapes({ hierPath: 'DEMO/U1' }).map((shape) => shape.hierPath);
assert.ok(subtree.includes('DEMO/U1') && subtree.includes('DEMO/U1/M0'), 'hierPath includes descendants');
assert.ok(subtree.every((path) => path === 'DEMO/U1' || path.startsWith('DEMO/U1/')), 'hierPath does not leak into siblings');
assert.ok(api.layout.shapes({ hierPath: 'DEMO/U1', hierPathExact: true }).every((shape) => shape.hierPath === 'DEMO/U1'), 'hierPathExact');
const devices = api.layout.devices();
assert.ok(devices.some((device) => device.hierPath === 'DEMO/U2' && device.kind === 'capacitor'));
assert.ok(!devices.some((device) => device.hierPath === 'DEMO/U1'), 'module scopes are not devices');

// Stack.
const layers = api.stack.layers();
const m1 = layers.find((layer) => layer.name === 'M1');
assert.equal(m1.metal, 1);
assert.deepEqual(m1.electrical, { rhoVsWidth: [[0.1, 0.05]], cutBy: 'M1_SLOT', conductivitySPerM: 5.8e7 }, 'free-form keys pass through; explicit top-level keys win');
assert.deepEqual(api.stack.extras(), { temperatureC: 25 });
assert.equal(await api.stack.profileSource(), null, 'no server: profileSource() is null');
assert.deepEqual(api.layout.labels({ layer: 'm1' }).map((label) => label.text), ['VDD']);
assert.deepEqual(api.layout.labels({ text: /^NO/ }).map((label) => label.mapped), [false]);
assert.equal(api.layout.labels().length, 2);
const instances = api.layout.instances({ hierPath: 'DEMO/U1' });
assert.deepEqual(instances.map((instance) => instance.hierPath).sort(), ['DEMO/U1', 'DEMO/U1/M0']);
assert.deepEqual(Object.keys(instances[0]).sort(), ['bbox', 'depth', 'hierPath', 'masterCell', 'masterLibrary', 'name']);
assert.equal(api.layout.instances({ hierPath: 'DEMO/U1', hierPathExact: true }).length, 1);
const someMaster = instances[0].masterCell;
assert.ok(api.layout.instances({ master: someMaster }).every((instance) => instance.masterCell === someMaster));
assert.equal(layers.find((layer) => layer.name === 'POLY').visible, false);
assert.deepEqual(api.stack.dielectrics(), [{ zBottomUm: 0, zTopUm: 2, epsilonR: 3.9 }]);
assert.deepEqual(api.stack.substrate(), { zTopUm: 0, epsilonR: 11.9 });
close(api.stack.zRange().maxUm, 1.5, 'z range');
const checkFaces = (label) => {
  for (const name of ['POLY', 'M1', 'M2']) {
    const span = api.stack.worldSpan(name);
    const meta = layerMeta.get(name);
    close(api.stack.toWorld(0, 0, meta.base).y, span.y0, `${label}: ${name} bottom face`);
    close(api.stack.toWorld(0, 0, meta.base + meta.thickness).y, span.y1, `${label}: ${name} top face`);
  }
};
checkFaces('linear');
const corner = api.stack.toWorld(5.3, 8, 0.7);
assert.deepEqual([corner.x, corner.z], [5.3 - 12, -(8 - 7)], 'XY follow the viewer world frame');
zScale = 2.5;
checkFaces('Z scale 2.5');
spreadGap = 4;
stackCacheBust();
checkFaces('spread stack');
const fromWorld = api.stack.fromWorld(api.stack.toWorld(3, 4, 0.55));
const fromArray = api.stack.fromWorld(api.stack.toWorld(3, 4, 5).toArray());
close(fromArray.zUm, 5, 'fromWorld accepts [x, y, z] and inverts the linear extrapolation above the stack');
close(api.stack.toWorld(0, 0, -2).y, layerBaseY('POLY') - 2 * zScale * 10 - 0, 'below the stack: linear extrapolation, no clamping', 1e-6);
close(fromWorld.x, 3, 'fromWorld x'); close(fromWorld.y, 4, 'fromWorld y'); close(fromWorld.zUm, 0.55, 'fromWorld z');
const connector = api.stack.worldSpan('V1');
close(connector.y1 - connector.y0, layerVisualHeight('V1') + 0.2, 'connector span is the drawn span');
assert.equal(api.stack.worldSpan('NOPE'), null);
zScale = 1; spreadGap = 0; stackCacheBust();

// Selection and camera pass-through.
api.selection.selectNet('DEMO::IN', { additive: true, fly: true });
assert.deepEqual(calls.shift(), ['selectNet', 'DEMO::IN', true]);
assert.equal(calls.shift()[0], 'focus');
assert.equal(api.selection.selectPin({ name: 'OUT', hierPath: 'DEMO' }), true);
assert.deepEqual(calls.shift(), ['selectPin', 'OUT']);
assert.equal(api.selection.selectPin({ name: 'NOPE' }), false);
api.camera.set({ position: [1, 2, 3], target: [0, 0, 0] });
assert.deepEqual(calls.shift(), ['camera', [1, 2, 3], [0, 0, 0]]);
api.camera.flyTo({ bbox: { min: [0, 0], max: [2, 2] } }, { padding: 1 });
assert.deepEqual(calls.shift()[1], { min: [-1, -1], max: [3, 3] });

// Overlay groups are idempotent per name and survive or not across layouts.
const group = api.overlay.group('fields');
assert.equal(api.overlay.group('fields'), group);
const persistent = api.overlay.group('ruler', { persist: true });
group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
group.userData.hideWhileMoving = true;
const motions = [];
api.on('camera:motion', (payload) => motions.push(payload.moving));
hooks.beforeRender(true);
assert.equal(group.visible, false, 'opted-in group hides during motion');
assert.equal(persistent.visible, true, 'other groups stay visible during motion');
hooks.beforeRender(false);
hooks.beforeRender(false);
assert.equal(group.visible, true);
assert.deepEqual(motions, [true, false], 'camera:motion fires once per start/end');
assert.equal(group.renderOrder, internals.overlayRoot.renderOrder);
assert.ok(internals.overlayRoot.renderOrder > 0, 'overlays sort after the layout');

// Shape heat map through the record colour override.
const indices = inShapes.map((shape) => shape.index);
const result = api.overlay.shapeScalars('area', { indices, values: indices.map((value, position) => position + 1) },
  { colormap: 'turbo', dimOthers: true, legend: { title: 'Area', unit: 'um2' } });
assert.equal(result.applied, indices.length);
assert.equal(typeof override, 'function');
const target = new THREE.Color();
assert.equal(override({ shape: data.shapes[indices.at(-1)] }, new THREE.Color(1, 1, 1), target), true, 'coloured shapes return a final colour');
const expected = api.overlay.colormap('turbo').sample(1);
close(target.r, expected.r, 'top value takes the top colour', 1e-6);
const other = data.shapes.findIndex((shape) => !indices.includes(shape.shapeIndex));
const dimmed = override({ shape: data.shapes[other] }, new THREE.Color(1, 1, 1), target);
assert.ok(dimmed?.isColor && dimmed.r < 0.5, 'dimOthers darkens other shapes toward the background');
assert.equal(override({ records: [{ source: data.shapes[other] }, { source: data.shapes[indices[0]] }] }, new THREE.Color(), target), true, 'merged connector clusters use a coloured member');
assert.equal(override({ kind: 'instance' }, null, target), null);
api.overlay.clearShapes('other-name');
assert.equal(typeof override, 'function', 'clearShapes(name) only clears its own layer');
api.overlay.clearShapes('area');
assert.equal(override, null);
api.overlay.shapeColors('mark', { indices: [indices[0]], colors: [0xff0000] });
assert.equal(override({ shape: data.shapes[indices[0]] }, null, target), true);
close(target.r, 1, 'explicit colour'); close(target.g, 0, 'explicit colour g');
assert.equal(override({ shape: data.shapes[other] }, new THREE.Color(1, 1, 1), target), null, 'without dimOthers other shapes keep their colours');

// Layout change: non-persistent overlays and shape layers go away.
const cleared = [];
api.on('layout:cleared', () => cleared.push(true));
hooks.layoutCleared();
assert.equal(cleared.length, 1);
assert.equal(override, null, 'shape layer cleared with the layout');
assert.equal(group.parent, null, 'per-layout group removed');
assert.equal(persistent.parent, internals.overlayRoot, 'persistent group kept');
hooks.layoutCleared();
assert.equal(cleared.length, 1, 'cleared is reported once per loaded layout');
hooks.layoutLoaded();

// shapeScalars on 100 000 shapes: one pass over typed arrays (the viewer colour pass is measured in the browser test).
const big = { ...data, shapes: Array.from({ length: 100000 }, (_, position) => ({ ...data.shapes[position % data.shapes.length], shapeIndex: position })) };
const savedShapes = data.shapes;
data.shapes = big.shapes;
const bigIndices = Uint32Array.from({ length: 100000 }, (_, position) => position);
const bigValues = Float32Array.from({ length: 100000 }, (_, position) => Math.sqrt(position + 1));
const started = performance.now();
api.overlay.shapeScalars('big', { indices: bigIndices, values: bigValues }, { colormap: 'viridis', log: true });
const elapsed = performance.now() - started;
let overrideMs = performance.now();
for (let position = 0; position < 100000; position += 1) override({ shape: big.shapes[position] }, null, target);
overrideMs = performance.now() - overrideMs;
data.shapes = savedShapes;
api.overlay.clearShapes();
console.log(`shapeScalars host build for 100000 shapes: ${elapsed.toFixed(1)} ms; override lookups: ${overrideMs.toFixed(1)} ms`);

// Storage is namespaced JSON.
api.storage.set('k', { a: 1 });
assert.deepEqual(api.storage.get('k'), { a: 1 });
assert.ok(memory.has('vl3d.ext.global.k'));
assert.equal(api.storage.get('missing', 7), 7);
const scoped = internals.createApi('demo-ext', { hasBackend: true });
scoped.storage.set('k', 2);
assert.ok(memory.has('vl3d.ext.demo-ext.k'));
assert.equal(scoped.backend.available, true);
assert.equal(scoped.id, 'demo-ext');

// hover: pointermove is attached only while somebody listens; throttled; null when leaving geometry;
// nothing during the motion preview.
{
  const handlers = new Map();
  const canvas = {
    addEventListener: (type, handler) => handlers.set(type, handler),
    removeEventListener: (type) => handlers.delete(type),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  };
  const bridgeObject = internals.bridge;
  bridgeObject.canvas = canvas;
  let picks = 0;
  bridgeObject.pickAt = (x) => { picks += 1; return x < 50 ? { record: { shape: data.shapes[1], layer: 'V1', netKey: data.shapes[1].netKey, hierPath: data.shapes[1].hierPath }, worldPoint: new THREE.Vector3(0, 5, 0) } : null; };
  assert.equal(handlers.size, 0, 'no pointermove listener without hover subscribers');
  const hovers = [];
  const off = api.on('hover', (payload) => hovers.push(payload));
  assert.ok(handlers.has('pointermove') && handlers.has('pointerleave'), 'listener attached on first subscriber');
  for (let step = 0; step < 10; step += 1) handlers.get('pointermove')({ clientX: 10 + step, clientY: 10 });
  await new Promise((done) => setTimeout(done, 80));
  assert.equal(picks, 1, 'ten moves inside one frame window cost one pick');
  assert.equal(hovers.length, 1);
  assert.equal(hovers[0].shapeIndex, 1);
  assert.equal(hovers[0].clientX, 19, 'the latest pointer position is used');
  assert.ok(hovers[0].point && Number.isFinite(hovers[0].point.zUm));
  handlers.get('pointermove')({ clientX: 80, clientY: 10 });
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(hovers.at(-1), null, 'leaving geometry reports null');
  handlers.get('pointermove')({ clientX: 85, clientY: 10 });
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(hovers.filter((entry) => entry === null).length, 1, 'null is reported once');
  hooks.beforeRender(true);
  const countBefore = hovers.length;
  handlers.get('pointermove')({ clientX: 10, clientY: 10 });
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(hovers.length, countBefore, 'no hover during the motion preview');
  hooks.beforeRender(false);
  off();
  assert.equal(handlers.size, 0, 'listener detached with the last subscriber');
  delete bridgeObject.pickAt;
  bridgeObject.canvas = null;
}

// Extension registry: activate() return value (or exported handle) is reachable by id.
const handled = await internals.activateExtension(`data:text/javascript,${encodeURIComponent("export const id = 'reg-a'; export function activate() { return { probe: 42 }; }")}`, { builtin: true });
const exported = await internals.activateExtension(`data:text/javascript,${encodeURIComponent("export const id = 'reg-b'; export const handle = { kind: 'exported' }; export function activate() {}")}`, {});
assert.ok(handled && exported);
assert.deepEqual(api.extensions.get('reg-a'), { probe: 42 });
assert.deepEqual(api.extensions.get('reg-b'), { kind: 'exported' });
assert.equal(api.extensions.get('missing'), undefined);
assert.deepEqual(api.extensions.list().map((entry) => [entry.id, entry.builtin]), [['reg-a', true], ['reg-b', false]]);
console.warn = () => {};
assert.equal(await internals.activateExtension(`data:text/javascript,${encodeURIComponent("export const id = 'reg-c'; export function activate() { throw new Error('boom'); }")}`, {}), null);
console.warn = originalWarn;
assert.ok(!api.extensions.list().some((entry) => entry.id === 'reg-c'), 'failed extensions are not listed');

// ---- modes, services, excitation, lazy extensions --------------------------------------------------------
{
  const { validateExcitation, terminalsForConductor } = await import('../../public/src/extension-excitation.js');
  // Lazy loading: the module must not run before a mode of it is activated (it sets a global on import).
  const lazySource = `globalThis.__lazyImported = (globalThis.__lazyImported || 0) + 1;
    export const id = 'lazy-ext';
    export function activate(api) {
      api.services.provide('lazy.svc', { hello: () => 'world' });
      api.modes.register({ id: 'lazy-mode', title: 'Lazy mode', activate(ctx) {
        globalThis.__lazyCtx = ctx;
        api.overlay.group('lazy-group');
        api.overlay.label('lazy-label', { at: { x: 1, y: 1, zUm: 0 }, text: 'x' });
        api.overlay.shapeColors('lazy-colours', { indices: [0], colors: [0xff0000] });
        globalThis.__lazyOff = api.on('pick', () => {});
      }, deactivate() { globalThis.__lazyDeactivated = (globalThis.__lazyDeactivated || 0) + 1; } });
    }`;
  internals.declareLazyExtension('lazy-ext', `data:text/javascript,${encodeURIComponent(lazySource)}`, {
    modes: [{ id: 'lazy-mode', title: 'Lazy mode (declared)', requires: { layout: true } }], provides: ['lazy.svc'],
  });
  assert.equal(globalThis.__lazyImported, undefined, 'declaring a lazy extension imports nothing');
  assert.deepEqual(api.modes.list().map((mode) => [mode.id, mode.available, mode.active]), [['lazy-mode', true, false]]);
  assert.equal(api.modes.active(), null, 'Off by default');
  assert.equal(api.services.has('lazy.svc'), true);
  const changes = [];
  const offChanges = api.on('mode:changed', (payload) => changes.push(payload));
  const pickListenersBefore = internals.listeners.get('pick')?.size || 0;
  await api.modes.activate('lazy-mode', { net: 'OUT' });
  assert.equal(globalThis.__lazyImported, 1, 'first activation imports the module once');
  assert.equal(api.modes.active(), 'lazy-mode');
  assert.deepEqual(globalThis.__lazyCtx.params, { net: 'OUT' });
  assert.equal(globalThis.__lazyCtx.signal.aborted, false);
  assert.equal(internals.listeners.get('pick').size, pickListenersBefore + 1);
  assert.equal(typeof override, 'function', 'the mode coloured shapes');
  assert.ok([...internals.overlayRoot.children].some((group) => group.name === 'lazy-ext:lazy-group'));
  assert.deepEqual(changes.at(-1), { id: 'lazy-mode', previous: null });
  assert.equal((await api.services.get('lazy.svc')).hello(), 'world');
  // A second mode switches: exactly one mode at a time, the first one is cleaned up by the host.
  const second = api.modes.register({ id: 'second-mode', title: 'Second', activate() {} });
  await api.modes.activate('second-mode');
  assert.equal(globalThis.__lazyDeactivated, 1);
  assert.equal(globalThis.__lazyCtx.signal.aborted, true, 'the abort signal fires on deactivation');
  assert.equal(internals.listeners.get('pick')?.size || 0, pickListenersBefore, 'listeners added by the mode are removed');
  assert.equal(override, null, 'the mode colour layer is cleared');
  assert.ok(![...internals.overlayRoot.children].some((group) => group.name === 'lazy-ext:lazy-group'), 'mode groups are removed');
  assert.deepEqual(changes.at(-1), { id: 'second-mode', previous: 'lazy-mode' });
  assert.deepEqual(api.modes.list().filter((mode) => mode.active).map((mode) => mode.id), ['second-mode']);
  await api.modes.deactivate();
  assert.equal(api.modes.active(), null);
  assert.deepEqual(changes.at(-1), { id: null, previous: 'second-mode' });
  // Layout change: deactivate, then re-activate with the same params.
  await api.modes.activate('lazy-mode', { net: 'VDD' });
  hooks.layoutCleared();
  assert.equal(api.modes.active(), null);
  assert.equal(globalThis.__lazyDeactivated, 2);
  hooks.layoutLoaded();
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(api.modes.active(), 'lazy-mode', 're-activated for the new layout');
  assert.deepEqual(globalThis.__lazyCtx.params, { net: 'VDD' });
  assert.equal(globalThis.__lazyImported, 1, 'never imported twice');
  await api.modes.deactivate();
  // requires: unmet requirements disable the entry with a reason; activation is refused.
  const needsBackend = api.modes.register({ id: 'needs-backend', title: 'Needs backend', requires: { backend: true }, activate() {} });
  const entry = api.modes.list().find((mode) => mode.id === 'needs-backend');
  assert.equal(entry.available, false);
  assert.match(entry.reason, /server/);
  await assert.rejects(api.modes.activate('needs-backend'), /not available/);
  await assert.rejects(api.modes.activate('no-such-mode'), /Unknown analysis mode/);
  assert.throws(() => api.modes.register({ id: 'Bad Id', activate() {} }), /Mode id/);
  assert.throws(() => api.modes.register({ id: 'second-mode', activate() {} }), /already registered/);
  // A failing activate leaves nothing behind.
  const failing = api.modes.register({ id: 'failing', title: 'Failing', activate() { api.overlay.group('half'); throw new Error('boom'); } });
  await assert.rejects(api.modes.activate('failing'), /boom/);
  assert.equal(api.modes.active(), null);
  assert.ok(![...internals.overlayRoot.children].some((group) => group.name === ':half'));
  needsBackend.remove(); second.remove(); failing.remove();
  // Services.
  assert.equal(await api.services.get('nothing'), null);
  const provided = api.services.provide('plain', 42);
  assert.equal(await api.services.get('plain'), 42);
  provided.remove();
  assert.equal(api.services.has('plain'), false);
  internals.declareLazyExtension('broken-provider', `data:text/javascript,${encodeURIComponent("export const id = 'broken-provider'; export function activate() {}")}`, { provides: ['ghost'] });
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  assert.equal(await api.services.get('ghost'), null, 'a provider that does not provide returns null');
  console.warn = originalWarn;
  assert.ok(warnings.some((text) => /did not provide/.test(text)));
  // Deep links.
  assert.deepEqual(internals.deepLinkRequest('?mode=net-report&net-report.net=OUTP&theme=dark'), { id: 'net-report', params: { net: 'OUTP' }, moved: null });
  for (const [search, params] of [['?em=1&em-field.frequencyHz=2e9', { frequencyHz: '2e9' }], ['?mode=em-field&em-field.a=1&emprobe.a=2', { a: '2' }]]) {
    const request = internals.deepLinkRequest(search);
    assert.deepEqual([request.id, request.params, request.moved.plugin], ['emprobe', params, 'EMprobe'], 'links to the former built-in view mean the EMprobe plugin');
  }
  assert.equal(internals.deepLinkRequest('?em=0'), null);
  assert.equal(internals.deepLinkRequest('?theme=dark'), null);
  // Excitation.
  const excitationEvents = [];
  api.on('excitation:changed', (payload) => excitationEvents.push(payload));
  assert.equal(api.excitation.get(), null);
  const doc = { schema: 'vl3d.excitation.v1', label: 'tb', frequencyHz: 5e9, terminals: [
    { id: 'P1', pin: { name: 'IN', hierPath: 'DEMO' }, currentA: 1 },
    { id: 'P2', at: { x: 5, y: 3.5, layer: 'M1' }, currentA: -1, extraField: 'kept' },
    { id: 'P3', net: 'OUT', voltageV: 0 },
  ], limits: { M1: { jMaxMaPerUm: 8 } } };
  api.excitation.set(doc, { source: 'simulation' });
  assert.deepEqual(excitationEvents.at(-1), { source: 'simulation' });
  assert.equal(api.excitation.get().terminals[1].extraField, 'kept');
  assert.equal(api.excitation.get().source, 'simulation');
  for (const [mutate, field] of [
    [(d) => { d.schema = 'x'; }, 'schema'],
    [(d) => { d.terminals[0].currentA = 'one'; }, 'terminals[0].currentA'],
    [(d) => { delete d.terminals[1].at; }, 'terminals[1]'],
    [(d) => { d.terminals[2].id = 'P1'; }, 'terminals[2].id'],
    [(d) => { d.terminals[1].at.x = null; }, 'terminals[1].at.x'],
    [(d) => { d.limits.M1.jMaxMaPerUm = -1; }, 'limits.M1.jMaxMaPerUm'],
    [(d) => { d.source = 'guess'; }, 'source'],
  ]) {
    const bad = JSON.parse(JSON.stringify(doc));
    mutate(bad);
    assert.throws(() => api.excitation.set(bad), (error) => error.code === 'VL3D-E2025' && error.field === field, field);
  }
  assert.equal(api.excitation.get().label, 'tb', 'a rejected document does not replace the current one');
  const inNet = api.excitation.forNet('DEMO::IN').map((terminal) => [terminal.id, terminal.locatedBy]);
  assert.deepEqual(inNet, [['P1', 'pin']]);
  const m1Shape = data.shapes.findIndex((shape) => shape.layer === 'M1' && shape.bbox && 5 >= shape.bbox.min[0] && 5 <= shape.bbox.max[0] && 3.5 >= shape.bbox.min[1] && 3.5 <= shape.bbox.max[1]);
  if (m1Shape >= 0) assert.ok(api.excitation.forNet([m1Shape]).some((terminal) => terminal.id === 'P2' && terminal.locatedBy === 'at'));
  assert.deepEqual(terminalsForConductor(null, 'x', {}), []);
  assert.equal(validateExcitation({ schema: 'vl3d.excitation.v1', terminals: [] }).source, 'user');
  // v2: waveform statistics and references; v1 documents keep their schema and their rules.
  assert.equal(api.excitation.get().schema, 'vl3d.excitation.v1');
  const v2 = { schema: 'vl3d.excitation.v2', source: 'simulation', waveforms: { schema: 'vl3d.waveforms.v1', path: 'tran.npz', note: 'kept' }, terminals: [
    { id: 'P1', pin: { name: 'IN', hierPath: 'DEMO' }, currentAvgA: -1e-3, currentRmsA: 0, currentPeakA: 6e-3, waveform: { index: 0 } },
    { id: 'P2', net: 'OUT', currentA: 1e-3, waveform: { file: 'other.npz', index: 7 }, extra: 1 }] };
  const checked = validateExcitation(v2);
  assert.deepEqual(checked, v2, 'statistics, references and unknown fields survive');
  assert.equal(terminalsForConductor(checked, 'DEMO::IN', { shapes: data.shapes, pins: index.pins })[0].currentPeakA, 6e-3);
  for (const [mutate, field] of [
    [(d) => { d.terminals[0].currentRmsA = -1; }, 'terminals[0].currentRmsA'],
    [(d) => { d.terminals[0].currentPeakA = -1; }, 'terminals[0].currentPeakA'],
    [(d) => { d.terminals[0].currentAvgA = '1'; }, 'terminals[0].currentAvgA'],
    [(d) => { d.terminals[1].waveform.index = 1.5; }, 'terminals[1].waveform.index'],
    [(d) => { delete d.waveforms; }, 'terminals[0].waveform.file'],
    [(d) => { d.waveforms.schema = 'x'; }, 'waveforms.schema'],
    [(d) => { delete d.waveforms.path; }, 'waveforms.path'],
  ]) {
    const bad = JSON.parse(JSON.stringify(v2));
    mutate(bad);
    assert.throws(() => validateExcitation(bad), (error) => error.code === 'VL3D-E2025' && error.field === field, field);
  }
  assert.throws(() => validateExcitation({ schema: 'vl3d.excitation.v1', terminals: [{ id: 'A', net: 'N', currentRmsA: 0 }] }), /positive/);
  assert.deepEqual(validateExcitation({ schema: 'vl3d.excitation.v1', terminals: [{ id: 'A', net: 'N', currentAvgA: 1 }] }).terminals[0].currentAvgA, 1, 'v1 keeps unknown fields unchanged');
  validateExcitation(JSON.parse(readFileSync(join(root, 'examples/excitation-statistics.json'), 'utf8')));
  // Engine services are on every API object; both are inert until called.
  assert.equal(internals.createApi('other', {}).passives, api.passives);
  assert.equal(api.tech.get().layers.find((layer) => layer.name === 'M1').conductivitySPerM, 5.8e7);
  assert.deepEqual(await api.passives.list(), []);
  api.excitation.clear();
  assert.equal(api.excitation.get(), null);
  assert.deepEqual(excitationEvents.at(-1), { source: null });
  offChanges();
}

function stackCacheBust() {
  // Display mode changes reach the host through the view hook, which invalidates its mapping cache.
  hooks.viewChanged();
}

// ---- shape opacity, points and arrows, plugins (docs/PLUGINS.md) ------------------------------------------
if (!api.layout.info()) hooks.layoutLoaded();
api.overlay.shapeOpacity('fade', { indices: [0, 2], opacity: 0.5 });
api.overlay.shapeOpacity('hide', { indices: [2], opacity: 0 });
assert.deepEqual([transparency.levels.slice(0, 3), [...transparency.indices]], [[128, 0, 255], [0, 2]]);
api.overlay.clearShapes('hide');
assert.deepEqual(transparency.levels.slice(0, 3), [128, 0, 128]);
api.overlay.remove('fade');
assert.equal(transparency, null, 'no opacity layer left: buffers restored');
assert.throws(() => api.overlay.shapeOpacity('x', { indices: [0], opacity: [1, 0] }), /one per index/);
const points = api.overlay.points('cloud', { positions: [12, 7, 0], values: [3] }, {});
assert.equal(points.count, 1);
const pointsObject = internals.primitives.values().next().value.object;
const before = pointsObject.geometry.getAttribute('position').array[1];
const many = Float32Array.from({ length: 3000 }, (_, index) => Math.sin(index) * (index % 3 === 2 ? 5 : 40));
points.update({ positions: many, values: new Float32Array(1000).fill(1) });
const batched = pointsObject.geometry.getAttribute('position').array, single = new THREE.Vector3();
for (let index = 0; index < 1000; index += 1) {
  api.stack.toWorld(many[index * 3], many[index * 3 + 1], many[index * 3 + 2], single);
  assert.deepEqual([...batched.slice(index * 3, index * 3 + 3)], [Math.fround(single.x), Math.fround(single.y), Math.fround(single.z)], 'converted together as one by one');
}
points.update({ positions: [12, 7, 1, 12, 7, 0], values: [3, 4] });
assert.equal(points.count, 2);
assert.throws(() => points.update({ positions: [1, 2] }), /triples/);
assert.throws(() => points.update({ positions: [1, 2, 3] }), /values needs 1/);
zScale = 2;
hooks.viewChanged();
assert.notEqual(pointsObject.geometry.getAttribute('position').array[1], before, 'heights follow the Z scale');
zScale = 1;
hooks.viewChanged();
const arrows = api.overlay.arrows('flow', { at: [1, 1, 0], dir: [1, 0, 0] }, { color: '#ff0000' });
arrows.update({ dir: [0, 1, 0] });
assert.throws(() => arrows.update({ at: [0, 0, 0, 1, 1, 1] }), /together/);
points.remove();
points.update({ values: [1, 2] });
api.overlay.remove('flow');
assert.equal(internals.primitives.size, 0);
assert.ok(api.ui.kit && Object.isFrozen(api.ui.kit) && api.backend.service === null);

const payload = (enabled) => ({ extensions: [
  { id: 'p-one', name: 'One', version: '1.0', entry: '/ext/p-one/web/plugin.js', activation: 'lazy', enabled, hasBackend: true, provides: ['p.svc'],
    modes: [{ id: 'p-late', title: 'Late', order: 90 }, { id: 'p-early', title: 'Early', order: 1 }], backend: { service: 'core', state: 'stopped' } },
  { id: 'p-two', name: 'Two', entry: '/ext/p-two/web/plugin.js', activation: 'lazy', enabled: true, hasBackend: false, modes: [{ id: 'p-mid', title: 'Mid', order: 50 }], backend: null },
] });
const pluginEvents = [];
api.on('plugins:changed', ({ plugins }) => pluginEvents.push(plugins.filter((entry) => entry.enabled).map((entry) => entry.id)));
internals.setServerReachable(true);
await internals.applyPluginPayload(payload(true));
const ours = () => api.modes.list().filter((entry) => entry.id.startsWith('p-')).map((entry) => `${entry.plugin}/${entry.id}`);
assert.deepEqual(ours(), ['One/p-early', 'One/p-late', 'Two/p-mid'], 'modes stay with their plugin, plugins in the order of their first mode');
assert.equal(api.services.has('p.svc'), true);
assert.deepEqual(api.plugins.list().map((entry) => [entry.id, entry.enabled, entry.modes.map((mode) => mode.id), entry.backend]), [
  ['p-one', true, ['p-early', 'p-late'].reverse(), { service: 'core', state: 'stopped' }], ['p-two', true, ['p-mid'], null]]);
await internals.applyPluginPayload(payload(true));
await internals.applyPluginPayload(payload(false));
assert.deepEqual(ours(), ['Two/p-mid'], 'a disabled plugin leaves the switcher');
assert.equal(api.services.has('p.svc'), false);
assert.equal(api.plugins.list()[0].enabled, false, 'but stays in the list');
assert.deepEqual(pluginEvents, [['p-one', 'p-two'], ['p-two']], 'one event per real change');
await internals.applyPluginPayload(payload(true));
assert.equal(ours().length, 3, 'and comes back without a reload');
const tooNew = payload(true);
tooNew.extensions[0].incompatible = 'Needs Layout 3D Viewer 9.0.0 or newer; this is 1.3.0';
await internals.applyPluginPayload(tooNew);
assert.deepEqual(ours(), ['Two/p-mid'], 'a plugin made for a newer viewer is not loaded');
assert.match(api.plugins.list()[0].incompatible, /9\.0\.0/);
await internals.applyPluginPayload(payload(true));
// What the switcher shows.
const { activeLabel, modeLabel } = await import('../../public/src/extension-modes-ui.js');
const listed = [{ id: 'a', extension: 'rc', plugin: 'RCprobe', title: 'Parasitics' }, { id: 'b', extension: 'rc', plugin: 'RCprobe', title: 'Coupling neighbours', shortLabel: 'Coupling' }, { id: 'c', extension: 'em', plugin: 'EMprobe', title: 'EMprobe: field & skin depth' }];
assert.deepEqual([null, 'a', 'b', 'c'].map((id) => activeLabel(listed, id)), ['Analysis: Off', 'RCprobe · Parasitics', 'RCprobe · Coupling', 'EMprobe']);
assert.deepEqual([modeLabel(listed[2]), modeLabel({ plugin: 'Iprobe', title: 'Current density (Iprobe)' }), modeLabel({ plugin: 'X', title: 'X' })], ['Field & skin depth', 'Current density', 'X'], 'the plugin name is not repeated');

console.log('Extension host tests passed: colormaps, stack mapping, events, readers, overlays, heat-map override, primitives, plugins');
