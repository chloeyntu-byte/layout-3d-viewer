// Passive devices by name: which modules of a layout are inductors or
// transformers, judged from deviceScopes kinds, instance names, master cell
// names and the top cell name, with a configurable word/pattern table; then
// how a matched module's conductors become windings (ports from its pins).
// Pure computation (no DOM); runs in the page, in a worker and under node.
import {
  connectedComponents, describeCoil, isMetalLayer, isViaLayer, pinsForShapes, buildConductorGrid, choosePorts, autoPorts,
} from './em-core.js';

// Generic words only (no process, product or project names).
export const DEFAULT_PASSIVE_PATTERNS = Object.freeze({
  include: ['inductor', 'ind', 'spiral', 'coil', 'xfmr', 'xfmer', 'transformer', 'balun', 'passive', 'tank'],
  exclude: [],
  transformer: ['xfmr', 'xfmer', 'transformer', 'balun'],
});

// Word tokens of a name: split at non-alphanumerics, letter/digit boundaries and
// camelCase boundaries ("IND_TANK2" -> ind, tank, 2; "XFMRCore" -> xfmr, core;
// "octagonalInductor" -> octagonal, inductor). Lower case.
const tokenCache = new Map();
export function nameTokens(name) {
  const key = String(name || '');
  const cached = tokenCache.get(key);
  if (cached) return cached;
  const tokens = tokenize(key);
  if (tokenCache.size > 50000) tokenCache.clear();
  tokenCache.set(key, tokens);
  return tokens;
}

function tokenize(name) {
  return String(name || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function globRegExp(glob) {
  return new RegExp(`^${String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
}

// A plain word matches a whole token; a pattern with * ? or other punctuation
// (e.g. "L_TANK*", "*_xf") is a glob over the whole name, case-insensitive.
const globCache = new Map();
export function nameMatches(name, pattern, tokens = null) {
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (/^[A-Za-z0-9]+$/.test(p)) return (tokens || nameTokens(name)).includes(p.toLowerCase());
  if (!globCache.has(p)) globCache.set(p, globRegExp(p));
  return globCache.get(p).test(String(name || ''));
}

// "inductor ind !index_* ; transformer: xfmr balun" style text -> table.
// Words separated by spaces or commas; "!" marks an exclusion; a line starting
// with "transformer:" lists the words that make a match a transformer.
export function parsePassivePatterns(text) {
  const table = { include: [], exclude: [], transformer: [] };
  for (const line of String(text || '').split(/[\n;]+/)) {
    const m = /^\s*transformers?\s*:(.*)$/i.exec(line);
    const words = (m ? m[1] : line).split(/[\s,]+/).map((w) => w.trim()).filter(Boolean);
    for (const word of words) {
      if (m) table.transformer.push(word.replace(/^!/, ''));
      else if (word.startsWith('!')) table.exclude.push(word.slice(1));
      else table.include.push(word);
    }
  }
  return table;
}

export function formatPassivePatterns(table) {
  const t = normalizePatterns(table);
  return `${[...t.include, ...t.exclude.map((w) => `!${w}`)].join(' ')}\ntransformer: ${t.transformer.join(' ')}`;
}

export function normalizePatterns(table) {
  const list = (value, fallback) => (Array.isArray(value) && value.length ? value.map(String) : fallback);
  return {
    include: list(table?.include, [...DEFAULT_PASSIVE_PATTERNS.include]),
    exclude: Array.isArray(table?.exclude) ? table.exclude.map(String) : [],
    transformer: list(table?.transformer, [...DEFAULT_PASSIVE_PATTERNS.transformer]),
  };
}

// The first include pattern a name matches (null when excluded or unmatched).
export function passiveNameMatch(name, table) {
  const t = table?.include && table?.exclude && table?.transformer ? table : normalizePatterns(table);
  if (!String(name || '').trim()) return null;
  const tokens = nameTokens(name);
  if (t.exclude.some((p) => nameMatches(name, p, tokens))) return null;
  return t.include.find((p) => nameMatches(name, p, tokens)) || null;
}

export function passiveKind(names, table) {
  const t = table?.include && table?.exclude && table?.transformer ? table : normalizePatterns(table);
  return names.some((name) => { const tokens = nameTokens(name); return t.transformer.some((p) => nameMatches(name, p, tokens)); }) ? 'transformer' : 'inductor';
}

function within(path, ancestor) {
  return ancestor === '' || path === ancestor || path.startsWith(`${ancestor}/`);
}

// Modules that are passive devices.
//   instances: [{ hierPath, name?, master?: { cell } }]   (from the layout)
//   deviceScopes: { hierPath: { kind } }                   (optional)
//   topCell: the layout's top cell name (the whole layout may be one device)
//   manual: [{ type: 'module', hierPath, kind? } | { type: 'exclude', hierPath }]
// Returns [{ hierPath, kind, source: 'device'|'name'|'user', matched, names }],
// outermost matches only (a matched module covers its sub-modules), manual
// entries first and overriding the rules for the same module.
export function passiveModules({ instances = [], deviceScopes = {}, topCell = '', patterns = DEFAULT_PASSIVE_PATTERNS, manual = [] } = {}) {
  const table = normalizePatterns(patterns);
  const excluded = new Set(manual.filter((m) => m.type === 'exclude').map((m) => String(m.hierPath)));
  const userModules = manual.filter((m) => m.type === 'module' && m.hierPath != null).map((m) => ({
    hierPath: String(m.hierPath), kind: m.kind === 'transformer' ? 'transformer' : 'inductor', source: 'user', matched: 'manual', names: [],
  }));
  const found = [];
  const consider = (hierPath, names, kindHint, source) => {
    if (excluded.has(hierPath) || userModules.some((m) => m.hierPath === hierPath)) return;
    let matched = null;
    for (const name of names) { matched = passiveNameMatch(name, table); if (matched) break; }
    if (!matched) return;
    found.push({ hierPath, kind: kindHint || passiveKind(names, table), source, matched, names: names.filter(Boolean) });
  };
  const top = String(topCell || '');
  if (top) consider('', [top], null, 'name');
  for (const instance of instances) {
    const path = String(instance.hierPath || '');
    if (!path) continue;
    const scope = deviceScopes?.[path];
    const leaf = String(instance.name || path.split('/').pop() || '');
    const cell = String(instance.master?.cell || instance.masterCell || '');
    const names = [scope?.kind ? String(scope.kind) : '', leaf, cell].filter(Boolean);
    const kind = scope?.kind && passiveNameMatch(scope.kind, table) ? passiveKind([String(scope.kind)], table) : null;
    consider(path, names, kind, scope?.kind && passiveNameMatch(scope.kind, table) ? 'device' : 'name');
  }
  // Device scopes without an instance record.
  const instancePaths = new Set(instances.map((i) => String(i.hierPath || '')));
  for (const [path, scope] of Object.entries(deviceScopes || {})) {
    if (!scope?.kind || found.some((m) => m.hierPath === path)) continue;
    if (instancePaths.has(path)) continue;
    consider(path, [String(scope.kind)], passiveKind([String(scope.kind)], table), 'device');
  }
  // A module the user added replaces any automatic match around it.
  const automatic = found.filter((m) => !userModules.some((u) => within(u.hierPath, m.hierPath)));
  const all = [...userModules, ...automatic];
  // Outermost wins: drop a module inside another one.
  return all.filter((m) => !all.some((other) => other !== m && other.hierPath !== m.hierPath && within(m.hierPath, other.hierPath)));
}

// Hierarchy paths from the top cell ('') down to `path` itself.
export function ancestorPaths(path) {
  const parts = String(path || '').split('/').filter(Boolean);
  const out = [''];
  for (let k = 1; k <= parts.length; k += 1) out.push(parts.slice(0, k).join('/'));
  return out;
}

// The passive module containing hierarchy path `path`, or null, from the path's
// own ancestors only: the same rules as passiveModules() over the whole layout
// (outermost match wins, the manual list adds, excludes and overrides), but the
// cost is the hierarchy depth, not the layout size.
//   instanceAt(path) -> { hierPath, name?, master?: { cell } } | null
export function passiveModuleOf(path, { instanceAt = () => null, deviceScopes = {}, topCell = '', patterns = DEFAULT_PASSIVE_PATTERNS, manual = [] } = {}) {
  const chain = ancestorPaths(path);
  const instances = []; const scopes = {};
  for (const p of chain) {
    if (!p) continue;
    const instance = instanceAt(p);
    if (instance) instances.push(instance);
    if (deviceScopes?.[p]) scopes[p] = deviceScopes[p];
  }
  const target = String(path || '');
  return passiveModules({ instances, deviceScopes: scopes, topCell, patterns, manual })
    .find((module) => within(target, module.hierPath)) || null;
}

// Index of the module (in `byPath`: hierPath -> index) containing `path`, by
// walking the path's ancestors; -1 when none does.
export function moduleIndexOf(path, byPath) {
  if (!byPath.size) return -1;
  if (byPath.has('')) return byPath.get('');
  let p = String(path || '');
  while (p) {
    if (byPath.has(p)) return byPath.get(p);
    const cut = p.lastIndexOf('/');
    p = cut < 0 ? '' : p.slice(0, cut);
  }
  return -1;
}

function boxOf(shapes) {
  const b = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
  for (const s of shapes) {
    b.min[0] = Math.min(b.min[0], s.bbox.min[0]); b.min[1] = Math.min(b.min[1], s.bbox.min[1]);
    b.max[0] = Math.max(b.max[0], s.bbox.max[0]); b.max[1] = Math.max(b.max[1], s.bbox.max[1]);
  }
  return b;
}

// Windings of one passive module. `shapes`: the module's shapes (any layers;
// only metal/via ones count, minus `excludeLayers`); `pins`: the module's pins.
// Conductor groups with two or more pins are windings (the two pins farthest
// apart along the conductor are the ports, the rest taps); groups without pins
// are shields/rings, groups with one pin are listed, not driven. When no group
// carries two pins (a module without pins): every group of at least 30% of the
// largest size that uses the module's thickest metal is a winding with its
// ports guessed at the conductor's two ends.
export const MAX_GUESSED_WINDINGS = 32;

export function windingsOfModule(module, shapes, layers, pins, { excludeLayers = [] } = {}) {
  const byName = new Map((layers || []).map((l) => [String(l.name).toUpperCase(), l]));
  const skip = new Set(excludeLayers.map((l) => String(l).toUpperCase()));
  const conductors = shapes.filter((s) => {
    const layer = byName.get(String(s.layer).toUpperCase());
    return (isMetalLayer(layer) || isViaLayer(layer)) && !skip.has(String(s.layer).toUpperCase());
  });
  const groups = connectedComponents(conductors, layers).map((g) => g.map((i) => conductors[i]))
    .filter((g) => g.some((s) => isMetalLayer(byName.get(String(s.layer).toUpperCase()))));
  const size = (g) => { const b = boxOf(g); return Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]); };
  // Without any group carrying two pins (no pins at all, or one pin per group), every
  // group of at least 30% of the largest size is a winding with its ports guessed.
  const anyPins = groups.some((g) => pinsForShapes(g, pins).length >= 2);
  const largest = groups.reduce((m, g) => Math.max(m, size(g)), 0); // no spread: a module can have 1e5+ groups
  // ... and that uses the module's thickest metal (shields and rings sit on thinner, lower metals).
  const thickness = (name) => { const l = byName.get(String(name).toUpperCase()); return Number(l?.thicknessUm) || (Number(l?.zTopUm) - Number(l?.zBottomUm)) || 0; };
  const metalOf = (g) => g.filter((s) => isMetalLayer(byName.get(String(s.layer).toUpperCase())));
  const thickest = conductors.reduce((m, s) => (isMetalLayer(byName.get(String(s.layer).toUpperCase())) ? Math.max(m, thickness(s.layer)) : m), 0);
  const onThickest = (g) => metalOf(g).some((s) => thickness(s.layer) >= 0.8 * thickest);
  // Guessed windings are capped (largest first): a pin-less module of many equal small
  // conductors would otherwise make every one of them a winding.
  let guessed = null;
  if (!anyPins) {
    guessed = new Set(groups.filter((g) => size(g) >= 0.3 * largest && onThickest(g))
      .sort((a, b) => size(b) - size(a)).slice(0, MAX_GUESSED_WINDINGS));
  }
  const windings = []; const others = [];
  for (const group of groups) {
    const groupPins = pinsForShapes(group, pins);
    const driven = anyPins ? groupPins.length >= 2 : guessed.has(group);
    if (!driven) {
      others.push({ shapeIndices: group.map((s) => s.index), pins: groupPins.length, role: groupPins.length ? 'single-pin' : 'shield', bbox: boxOf(group) });
      continue;
    }
    const coil = describeCoil(group, layers, anyPins ? groupPins : [], { source: module.source, label: module.hierPath || '(top cell)' });
    if (!coil) continue;
    coil.confidence = 1;
    coil.kind = module.kind;
    coil.module = module.hierPath;
    coil.portsGuessed = !anyPins;
    if (!anyPins) coil.reasons = [...(coil.reasons || []), 'ports guessed: no conductor of the module carries two pins'];
    windings.push(coil);
  }
  windings.forEach((coil, k) => { if (windings.length > 1) coil.label = `${coil.label} #${k + 1}`; });
  if (windings.length > 1) for (const coil of windings) coil.kind = 'transformer';
  return { windings, others };
}

// All passive coils of a layout: modules from names/device kinds/manual list,
// then the windings of each. `shapesOf(module)` and `pinsOf(module)` return
// the module's shapes and pins (callers decide how to fetch them).
export function passiveCoils(modules, shapesOf, pinsOf, layers, options = {}) {
  const coils = []; const others = [];
  for (const module of modules) {
    const { windings, others: rest } = windingsOfModule(module, shapesOf(module), layers, pinsOf(module), options);
    for (const coil of windings) coils.push(coil);
    for (const o of rest) others.push({ ...o, module: module.hierPath });
  }
  return { coils, others };
}

// A conductor the user designated (selected net or trace result) as a coil.
export function coilFromConductor(shapes, layers, pins, { label = 'Selection', kind = 'inductor' } = {}) {
  const coil = describeCoil(shapes, layers, pins, { source: 'user', label });
  if (!coil) return null;
  coil.confidence = 1;
  coil.kind = kind;
  return coil;
}

export { buildConductorGrid, choosePorts, autoPorts };
