// Inductors and transformers of a layout, by name: which modules they are (device kinds, instance names,
// master cells, the top cell, a configurable word table and the user's own list), and how the conductors of
// one module split into windings (ports, taps) and shields. Pure computation, no electromagnetics; runs in
// the page, in public/src/passives-worker.js and under node. The service is public/src/viewer/passives.js.
import {
  autoPorts, buildConductorGrid, choosePorts, chooseCellSize, connectedComponents, isMetalLayer, isViaLayer,
  layerThicknessUm, pinsForShapes, unionBBox, unpackShapes,
} from './passives-geometry.js';

export const PASSIVE_KINDS = Object.freeze(['inductor', 'transformer']);

// Generic words only (no process, product or project names). `transformer`: words that make a match a transformer.
export const DEFAULT_PATTERNS = Object.freeze({
  words: Object.freeze(['inductor', 'ind', 'spiral', 'coil', 'xfmr', 'xfmer', 'transformer', 'balun', 'passive', 'tank']),
  exclude: Object.freeze([]),
  transformer: Object.freeze(['xfmr', 'xfmer', 'transformer', 'balun']),
});

// ---- names -----------------------------------------------------------------------------------------------

// Word tokens of a name, lower case: split at non-alphanumerics, letter/digit and camelCase boundaries
// ("IND_TANK2" -> ind, tank, 2; "XFMRCore" -> xfmr, core; "octagonalInductor" -> octagonal, inductor).
const tokenCache = new Map();
export function nameTokens(name) {
  const key = String(name || '');
  let tokens = tokenCache.get(key);
  if (tokens) return tokens;
  tokens = key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokenCache.size > 50000) tokenCache.clear();
  tokenCache.set(key, tokens);
  return tokens;
}

// A plain word matches a whole token; a pattern with * ? or other punctuation ("L_TANK*", "*_xf") is a glob
// over the whole name. Case-insensitive.
const globCache = new Map();
export function nameMatches(name, pattern) {
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (/^[A-Za-z0-9]+$/.test(p)) return nameTokens(name).includes(p.toLowerCase());
  if (!globCache.has(p)) {
    globCache.set(p, new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'));
  }
  return globCache.get(p).test(String(name || ''));
}

const wordList = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,;]+/))
  .map((word) => String(word).trim()).filter(Boolean);

// { words, exclude?, transformer? } (arrays, or text separated by spaces/commas) -> a complete table.
// An empty `words` or `transformer` falls back to the built-in list.
export function normalizePatterns(table) {
  const words = wordList(table?.words ?? table?.include);
  const transformer = wordList(table?.transformer);
  return {
    words: words.length ? words : [...DEFAULT_PATTERNS.words],
    exclude: wordList(table?.exclude),
    transformer: transformer.length ? transformer : [...DEFAULT_PATTERNS.transformer],
  };
}

// "inductor ind !index_* ; transformer: xfmr balun": the text form a layer profile may use
// (electricalExtras.passivePatterns). "!" marks an exclusion.
export function parsePatterns(text) {
  const table = { words: [], exclude: [], transformer: [] };
  for (const line of String(text || '').split(/[\n;]+/)) {
    const m = /^\s*transformers?\s*:(.*)$/i.exec(line);
    for (const word of wordList(m ? m[1] : line)) {
      if (m) table.transformer.push(word.replace(/^!/, ''));
      else if (word.startsWith('!')) table.exclude.push(word.slice(1));
      else table.words.push(word);
    }
  }
  return normalizePatterns(table);
}

// The first word of `table` (normalised) a name matches; null when excluded or unmatched.
export function matchName(name, table) {
  if (!String(name || '').trim() || table.exclude.some((p) => nameMatches(name, p))) return null;
  return table.words.find((p) => nameMatches(name, p)) || null;
}

export function kindOfNames(names, table) {
  return names.some((name) => table.transformer.some((p) => nameMatches(name, p))) ? 'transformer' : 'inductor';
}

// ---- modules ---------------------------------------------------------------------------------------------

// Hierarchy paths from the top cell ('') down to `path` itself.
export function ancestorPaths(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  const out = [''];
  for (let k = 1; k <= parts.length; k += 1) out.push(parts.slice(0, k).join('/'));
  return out;
}

const parentOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

// Index of the module (in `byPath`: hierPath -> index) containing `path`, walking up its ancestors; -1 if none.
export function moduleIndexOf(path, byPath) {
  if (!byPath.size) return -1;
  for (let p = String(path || ''); p; p = parentOf(p)) if (byPath.has(p)) return byPath.get(p);
  return byPath.has('') ? byPath.get('') : -1;
}

// Modules that are passive devices.
//   instances: [{ hierPath, name?, master?: { cell } }]     deviceScopes: { hierPath: { kind } }
//   topCell: the top cell's name (the whole layout may be one device; its module path is '')
//   user: [{ type: 'module', hierPath, kind } | { type: 'exclude', hierPath }]
// Returns [{ hierPath, kind, source: 'device'|'name'|'user', matched }], outermost matches only. A module of
// the user's list wins over the rules for itself and over any automatic match around it.
export function passiveModules({ instances = [], deviceScopes = {}, topCell = '', patterns = null, user = [] } = {}) {
  const table = normalizePatterns(patterns);
  const excluded = new Set(); const found = new Map(); const blocked = new Set();
  for (const item of user) {
    const path = String(item.hierPath ?? '');
    if (item.type === 'exclude') excluded.add(path);
    if (item.type !== 'module') continue;
    found.set(path, { hierPath: path, kind: item.kind === 'transformer' ? 'transformer' : 'inductor', source: 'user', matched: 'user list' });
    for (const p of ancestorPaths(path)) if (p !== path) blocked.add(p);
  }
  const consider = (path, names, device) => {
    if (excluded.has(path) || blocked.has(path) || found.has(path)) return;
    const byDevice = device ? matchName(device, table) : null;
    let matched = byDevice;
    for (const name of names) { if (matched) break; matched = matchName(name, table); }
    if (matched) found.set(path, { hierPath: path, kind: kindOfNames(byDevice ? [device] : names, table), source: byDevice ? 'device' : 'name', matched });
  };
  if (topCell) consider('', [String(topCell)], '');
  for (const instance of instances) {
    const path = String(instance.hierPath || '');
    if (!path) continue;
    const leaf = String(instance.name || path.slice(path.lastIndexOf('/') + 1));
    consider(path, [leaf, String(instance.master?.cell || instance.masterCell || '')], String(deviceScopes?.[path]?.kind || ''));
  }
  // Device scopes without an instance record.
  for (const path of Object.keys(deviceScopes || {})) consider(path, [], String(deviceScopes[path]?.kind || ''));
  // Outermost wins: drop a module inside another one.
  const inside = (path) => {
    if (path === '') return false;
    for (let p = parentOf(path); p; p = parentOf(p)) if (found.has(p)) return true;
    return found.has('');
  };
  return [...found.values()].filter((module) => !inside(module.hierPath));
}

// The passive module containing hierarchy path `path`, or null. Same rules as passiveModules() over the whole
// layout, but only the path's own ancestors are looked at: the cost is the hierarchy depth.
//   instanceAt(path) -> { hierPath, name?, master?: { cell } } | null
export function passiveModuleOf(path, { instanceAt = () => null, deviceScopes = {}, topCell = '', patterns = null, user = [] } = {}) {
  const chain = ancestorPaths(path);
  const instances = []; const scopes = {};
  for (const p of chain) {
    if (!p) continue;
    const instance = instanceAt(p);
    if (instance) instances.push(instance);
    if (deviceScopes?.[p]) scopes[p] = deviceScopes[p];
  }
  const byPath = new Map(passiveModules({ instances, deviceScopes: scopes, topCell, patterns, user }).map((m) => [m.hierPath, m]));
  return chain.map((p) => byPath.get(p)).find(Boolean) || null;
}

// ---- windings of one module ------------------------------------------------------------------------------

export const MAX_GUESSED_WINDINGS = 32;
const upper = (value) => String(value || '').trim().toUpperCase();
const sizeOf = (shapes) => { const b = unionBBox(shapes); return Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]); };

function portRecord(port) {
  return {
    name: port.name, layer: port.layer || '',
    at: { x: 0.5 * (port.bbox.min[0] + port.bbox.max[0]), y: 0.5 * (port.bbox.min[1] + port.bbox.max[1]) },
    bbox: { min: [...port.bbox.min], max: [...port.bbox.max] },
    ...(port.source === 'pin' ? { pin: { name: port.name, hierPath: port.hierPath || '' } } : {}),
  };
}

// One conductor (shapes: [{ index, layer, footprints, holes?, bbox }]) as a winding: its two ports and taps.
// With two or more pins on it the ports are the two farthest apart along the conductor and the rest are taps;
// otherwise the ports are guessed at the conductor's two ends.
export function windingOf(shapes, layers, conductorPins) {
  const byName = new Map((layers || []).map((layer) => [upper(layer.name), layer]));
  if (!shapes.some((shape) => isMetalLayer(byName.get(upper(shape.layer))))) return null;
  const grid = buildConductorGrid(shapes, layers, { h: Math.max(sizeOf(shapes) / 160, chooseCellSize(shapes, layers, { target: 6000, maxUnknowns: 12000 })) });
  if (!grid.n) return null;
  const named = conductorPins.length >= 2 ? choosePorts(grid, conductorPins) : null;
  return {
    shapeIndices: shapes.map((shape) => shape.index),
    ports: (named || autoPorts(grid)).map(portRecord),
    taps: conductorPins.filter((pin) => !named?.includes(pin)).map(portRecord),
    portsGuessed: !named,
    layers: [...new Set(shapes.map((shape) => shape.layer))],
    bbox: unionBBox(shapes),
  };
}

// Splits the conductors of one passive module into windings and other conductors.
//   * a conductor with two or more pins is a winding;
//   * when no conductor carries two pins (a module without pins), every conductor of at least 30 % of the
//     largest size that uses the module's thickest metal is a winding with guessed ports (largest first, capped);
//   * the rest are shields: 'shield' without a pin (rings, patterned ground), 'single-pin' with one.
// Returns { windings, shields: [{ shapeIndices, role, bbox }] }.
export function windingsOfModule(shapes, layers, pins) {
  const byName = new Map((layers || []).map((layer) => [upper(layer.name), layer]));
  const layerOf = (shape) => byName.get(upper(shape.layer));
  const conductors = shapes.filter((shape) => isMetalLayer(layerOf(shape)) || isViaLayer(layerOf(shape)));
  const groups = connectedComponents(conductors, layers)
    .map((members) => members.map((i) => conductors[i]))
    .filter((group) => group.some((shape) => isMetalLayer(layerOf(shape))))
    .map((group) => ({ group, pins: pins.length ? pinsForShapes(group, pins) : [], size: sizeOf(group) }));
  const anyPins = groups.some((entry) => entry.pins.length >= 2);
  let driven;
  if (anyPins) driven = new Set(groups.filter((entry) => entry.pins.length >= 2));
  else {
    const metalThickness = (shape) => (isMetalLayer(layerOf(shape)) ? layerThicknessUm(layerOf(shape)) : 0);
    // reduce, not Math.max(...): a module can have more than 1e5 conductors.
    const largest = groups.reduce((m, entry) => Math.max(m, entry.size), 0);
    const thickest = conductors.reduce((m, shape) => Math.max(m, metalThickness(shape)), 0);
    driven = new Set(groups
      .filter((entry) => entry.size >= 0.3 * largest && entry.group.some((shape) => isMetalLayer(layerOf(shape)) && metalThickness(shape) >= 0.8 * thickest))
      .sort((a, b) => b.size - a.size).slice(0, MAX_GUESSED_WINDINGS));
  }
  const windings = []; const shields = [];
  for (const entry of groups) {
    const winding = driven.has(entry) ? windingOf(entry.group, layers, entry.pins) : null;
    if (winding) windings.push(winding);
    else shields.push({ shapeIndices: entry.group.map((shape) => shape.index), role: entry.pins.length ? 'single-pin' : 'shield', bbox: unionBBox(entry.group) });
  }
  return { windings, shields };
}

// ---- transfer to and from the worker ----------------------------------------------------------------------

// { packed (createShapePacker, group = position in `pins`), layers, pins: [[pin…] per module] } -> one
// windingsOfModule() result per module.
export function windingsFromPacked({ packed, layers, pins }, onProgress = null) {
  const byModule = pins.map(() => []);
  for (const shape of unpackShapes(packed)) byModule[Number(shape.hierPath)]?.push(shape);
  return byModule.map((shapes, m) => {
    const result = windingsOfModule(shapes, layers, pins[m]);
    onProgress?.((m + 1) / byModule.length);
    return result;
  });
}

// Shields in a few typed arrays: a large module (a whole layout named like a passive) can have tens of
// thousands of them, and typed arrays reach the page without a copy per object.
const ROLES = ['shield', 'single-pin'];
export function packShields(shields) {
  const offsets = new Int32Array(shields.length + 1);
  shields.forEach((shield, k) => { offsets[k + 1] = offsets[k] + shield.shapeIndices.length; });
  const indices = new Int32Array(offsets[shields.length]);
  const boxes = new Float64Array(4 * shields.length);
  const roles = new Uint8Array(shields.length);
  shields.forEach((shield, k) => {
    indices.set(shield.shapeIndices, offsets[k]);
    boxes.set([...shield.bbox.min, ...shield.bbox.max], 4 * k);
    roles[k] = Math.max(0, ROLES.indexOf(shield.role));
  });
  return { count: shields.length, offsets, indices, boxes, roles };
}

export function unpackShields(packed) {
  return Array.from({ length: packed.count }, (_, k) => ({
    shapeIndices: Array.from(packed.indices.subarray(packed.offsets[k], packed.offsets[k + 1])),
    role: ROLES[packed.roles[k]],
    bbox: { min: [packed.boxes[4 * k], packed.boxes[4 * k + 1]], max: [packed.boxes[4 * k + 2], packed.boxes[4 * k + 3]] },
  }));
}
