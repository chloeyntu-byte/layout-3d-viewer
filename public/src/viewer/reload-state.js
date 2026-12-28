// Rules of "reload when the file changes" (viewer/reload.js); a leaf module, tested under node.

/**
 * What to do after a look at the file. `state` is the server's answer (GET /api/layouts/watch), `known`
 * the revision that is on screen, `failed` the state that could not be loaded last time, `busy` true
 * while the user moves the view or another load runs.
 * Returns { action: 'none'|'wait'|'ask'|'reload', reason }.
 */
export function reloadStep({ mode, state, known, failed = '', busy = false }) {
  if (!state) return { action: 'none', reason: 'unknown' };
  const changed = state.sourceChanged ? 'source' : known && state.revision !== known ? 'layout' : '';
  if (!changed) return { action: 'none', reason: '' };
  if (!state.stable) return { action: 'wait', reason: 'being written' };
  if (failed && failed === stateId(state)) return { action: 'none', reason: 'failed' };
  // An OA export that has to start the layout tool first can take minutes: that stays the user's decision.
  if (mode !== 'auto' || (state.kind === 'oa' && changed === 'source' && !state.quick)) return { action: 'ask', reason: changed };
  if (busy) return { action: 'wait', reason: 'in use' };
  return { action: 'reload', reason: changed };
}

export function stateId(state) { return `${state?.revision || ''}:${state?.sourceRevision || ''}`; }

// Above this many changed shapes, or this share of them, everything is built anew: off to the side, in slices.
const MANY = 4000, MANY_SHARE = 0.2;
const DRIFT = 0.05; // how far the middle of the layout may be from the middle of the scene, in sizes of the layout

/**
 * Why a new reading of the layout cannot be taken over in place (layout-update.js); '' when it can. `shown`, `next`:
 * the layouts; `before`: the bounds of the scene, `after`: those of the new layout; `stack`: heights or roles differ.
 */
export function updateReason({ delta, shown, next, before, after, stack }) {
  if (delta.added.length + delta.removed.length > Math.max(MANY, MANY_SHARE * next.shapes.length)) return 'many shapes changed';
  if (['cell', 'library', 'view', 'units'].some((name) => (shown[name] || '') !== (next[name] || ''))) return 'another cell';
  if (stack) return 'layer stack';
  if (shown.layers.length !== next.layers.length || shown.layers.some((layer, index) => layer.name !== next.layers[index].name)) return 'layers';
  if (Math.max(Math.abs(after.centerX - before.centerX), Math.abs(after.centerY - before.centerY)) > DRIFT * Math.max(after.sizeX, after.sizeY)) return 'the middle moved';
  return '';
}

/** World position under the same layout point after the layout's centre moved from `before` to `after`. */
export function recentred(position, before, after) {
  return [position[0] + before.centerX - after.centerX, position[1], position[2] - before.centerY + after.centerY];
}

/** Layers hidden after a reload: those hidden before, and new ones that are hidden by default. */
export function hiddenAfterReload(before, visibleNow) {
  const hidden = [];
  for (const [layer, visible] of visibleNow) if (before.has(layer) ? before.get(layer) === false : visible === false) hidden.push(layer);
  return hidden;
}

const sameBox = (a, b) => Boolean(a && b) && a.min[0] === b.min[0] && a.min[1] === b.min[1] && a.max[0] === b.max[0] && a.max[1] === b.max[1];

/** The pin that is `old` (terminal, module path, layer, box) in a new index: same place first, then same name. */
export function findSamePin(pins, old) {
  if (!old) return null;
  const named = pins.filter((pin) => pin.terminal === old.terminal && (pin.hierPath || '') === (old.hierPath || ''));
  return named.find((pin) => pin.layer === old.layer && sameBox(pin.bbox, old.bbox)) || named.find((pin) => pin.layer === old.layer) || named[0] || null;
}

/** The shape that is `old` (layer, net, module path, box) in a new layout, or null when it moved or is gone. */
export function findSameShape(shapes, old) {
  if (!old) return null;
  for (const shape of shapes) {
    if (shape.layer === old.layer && sameBox(shape.bbox, old.bbox) && (shape.netKey || '') === (old.netKey || '') && (shape.hierPath || '') === (old.hierPath || '')) return shape;
  }
  return null;
}

function hashText(cache, text) {
  let value = cache.get(text);
  if (value === undefined) {
    value = 0;
    for (let index = 0; index < text.length; index += 1) value = Math.imul(value ^ text.charCodeAt(index), 0x01000193) + 7 | 0;
    cache.set(text, value);
  }
  return value;
}
const mix = (hash, value) => { const next = Math.imul(hash ^ value, 0x9e3779b1); return next ^ (next >>> 15); };
const grid = (value) => Math.round(Number(value) * 1e4) | 0;

function* summarize(layout, label) {
  const shapes = Array.isArray(layout?.shapes) ? layout.shapes : [];
  const cellOf = new Map((layout?.instances || []).map((instance) => [instance.hierPath, instance.master?.cell || '']));
  const texts = new Map(), cells = new Map(), layers = new Map();
  const add = (map, key, hash) => { const entry = map.get(key); if (entry) { entry[0] += 1; entry[1] = entry[1] + hash | 0; } else map.set(key, [1, hash]); };
  for (let index = 0; index < shapes.length; index += 1) {
    if ((index & 8191) === 0) yield { label, done: index, total: shapes.length };
    const shape = shapes[index];
    let hash = mix(hashText(texts, String(shape.layer || '')), hashText(texts, String(shape.net || '')));
    for (const point of [shape.bbox?.min, shape.bbox?.max, ...(Array.isArray(shape.points) ? shape.points : []), ...(shape.holes || []).flat()]) {
      if (point) hash = mix(mix(hash, grid(point[0])), grid(point[1]));
    }
    if (shape.width != null) hash = mix(hash, grid(shape.width));
    add(cells, String(shape.ownerCell || cellOf.get(shape.hierPath) || layout.cell || ''), hash);
    add(layers, String(shape.layer || ''), hash);
  }
  return { cells, layers };
}

/**
 * Which cells and layers have other shapes than before (moved, added, removed, renamed net). A
 * generator that yields between slices of work; returns { cells: [...], layers: [...] }.
 */
export function* compareLayouts(before, after) {
  const old = yield* summarize(before, 'Comparing'), now = yield* summarize(after, 'Comparing');
  const changed = (first, second) => [...new Set([...first.keys(), ...second.keys()])]
    .filter((key) => { const a = first.get(key), b = second.get(key); return !a || !b || a[0] !== b[0] || a[1] !== b[1]; }).sort();
  return { cells: changed(old.cells, now.cells), layers: changed(old.layers, now.layers) };
}
