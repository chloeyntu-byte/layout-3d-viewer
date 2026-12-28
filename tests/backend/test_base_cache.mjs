// Rules of the cached still frame and of reloading a changed file (pure modules, no browser).
import assert from 'node:assert/strict';
import { decideFrame, focusCovers } from '../../public/src/viewer/base-cache-state.js';
import { compareLayouts, findSamePin, findSameShape, hiddenAfterReload, recentred, reloadStep } from '../../public/src/viewer/reload-state.js';

const still = { enabled: true, hasLayout: true, moving: false, wireframe: false, instanceBoxes: false, uncachedPass: '', transparentLayout: false,
  overlayVisible: false, overlayOpaque: false, styledCount: 40, recordCount: 1000, baseDirty: false, colorsTouched: false };
const kept = { valid: true, sameCamera: true, sameSize: true, samePlain: true, whole: false };
const path = (frame = {}, cache = {}) => { const { path: way, reason } = decideFrame({ ...still, ...frame }, { ...kept, ...cache }); return reason ? `${way}: ${reason}` : way; };

// ---- reuse, and everything that ends it ----
assert.equal(path(), 'cached');
assert.equal(path({ colorsTouched: true }), 'cached', 'another selection, heat map or dimming');
assert.equal(path({ styledCount: 0 }), 'cached', 'nothing selected');
assert.equal(path({}, { valid: false }), 'base: no cache');
assert.equal(path({ baseDirty: true }), 'base: view changed');
assert.equal(path({}, { sameCamera: false }), 'base: camera');
assert.equal(path({}, { sameSize: false }), 'base: size');
assert.equal(path({}, { samePlain: false }), 'base: colours', 'palette, isolation or opacity');
// ---- states drawn as without the cache ----
for (const [frame, reason] of [[{ enabled: false }, 'off'], [{ hasLayout: false }, 'no layout'], [{ moving: true }, 'moving'], [{ wireframe: true }, 'wireframe'],
  [{ instanceBoxes: true }, 'instance boxes'], [{ uncachedPass: 'section-ghost' }, 'section-ghost'],
  [{ styledCount: 501 }, 'most shapes are styled'], [{ transparentLayout: true }, 'see-through layout'],
  [{ transparentLayout: true, overlayVisible: true, overlayOpaque: true }, 'opaque overlay in a see-through layout']]) {
  assert.equal(path(frame), `direct: ${reason}`);
}
// ---- a see-through layout: the picture holds the styled shapes too, only overlays are split off ----
const seeThrough = { transparentLayout: true, overlayVisible: true };
assert.equal(path(seeThrough), 'base: see-through');
assert.equal(path(seeThrough, { whole: true }), 'cached');
assert.equal(path({ ...seeThrough, colorsTouched: true }, { whole: true }), 'base: colours');
assert.equal(decideFrame({ ...still, ...seeThrough }, kept).whole, true);

// ---- focus sets ----
const set = (...items) => new Set(items);
assert.equal(focusCovers(null, set(1)), false);
assert.equal(focusCovers(set(1, 2, 3), set(1, 3)), true);
assert.equal(focusCovers(set(1, 2), set(1, 4)), false);
assert.equal(focusCovers(new Set(Array.from({ length: 5000 }, (_, i) => i)), set(1, 2)), false, 'far more than needed: split again');

// ---- reload rules ----
const state = { revision: 'b', sourceRevision: 's', sourceChanged: false, stable: true, kind: 'file' };
const step = (patch = {}, options = {}) => reloadStep({ mode: 'auto', state: { ...state, ...patch }, known: 'a', ...options }).action;
assert.equal(step(), 'reload');
assert.equal(step({ revision: 'a' }), 'none');
assert.equal(step({ stable: false }), 'wait', 'a file being written is left alone');
assert.equal(step({}, { busy: true }), 'wait', 'never while the view is dragged');
assert.equal(step({}, { mode: 'ask' }), 'ask');
assert.equal(step({}, { failed: 'b:s' }), 'none', 'the same broken file is not tried again');
assert.equal(step({ revision: 'c' }, { failed: 'b:s' }), 'reload');
assert.equal(step({ revision: 'a', sourceChanged: true, kind: 'stream' }), 'reload');
assert.equal(step({ revision: 'a', sourceChanged: true, kind: 'oa' }), 'ask', 'an OA export is started by the user');
assert.equal(step({ revision: 'a', sourceChanged: true, kind: 'oa', quick: true }), 'reload', 'or by itself while Virtuoso is ready');
assert.equal(reloadStep({ mode: 'auto', state: null, known: 'a' }).action, 'none');

// ---- keeping the view ----
assert.deepEqual(recentred([1, 5, 2], { centerX: 10, centerY: 20 }, { centerX: 12, centerY: 17 }), [-1, 5, -1]);
assert.deepEqual(hiddenAfterReload(new Map([['M1', false], ['M2', true]]), [['M1', true], ['M2', true], ['NEW', false], ['M9', true]]), ['M1', 'NEW']);
const box = (x) => ({ min: [x, 0], max: [x + 1, 1] });
const pins = [{ terminal: 'A', hierPath: 'T', layer: 'M1', bbox: box(0), figureIndex: 0 }, { terminal: 'A', hierPath: 'T', layer: 'M2', bbox: box(5), figureIndex: 1 }, { terminal: 'B', hierPath: 'T', layer: 'M1', bbox: box(9), figureIndex: 2 }];
assert.equal(findSamePin(pins, { terminal: 'A', hierPath: 'T', layer: 'M2', bbox: box(5) }).figureIndex, 1);
assert.equal(findSamePin(pins, { terminal: 'A', hierPath: 'T', layer: 'M2', bbox: box(7) }).figureIndex, 1, 'moved: same name and layer');
assert.equal(findSamePin(pins, { terminal: 'C', hierPath: 'T', layer: 'M2', bbox: box(5) }), null);
const shapes = [{ layer: 'M1', netKey: 'T::a', bbox: box(0) }, { layer: 'M1', netKey: 'T::b', bbox: box(0) }];
assert.equal(findSameShape(shapes, { layer: 'M1', netKey: 'T::b', bbox: box(0) }), shapes[1]);
assert.equal(findSameShape(shapes, { layer: 'M1', netKey: 'T::b', bbox: box(1) }), null);

const run = (steps) => { let next = steps.next(); while (!next.done) next = steps.next(); return next.value; };
const layout = (x) => ({ cell: 'TOP', instances: [{ hierPath: 'TOP/I1', master: { cell: 'UNIT' } }], shapes: [
  { layer: 'M1', net: 'a', hierPath: 'TOP', bbox: box(0) }, { layer: 'M2', net: 'b', hierPath: 'TOP/I1', bbox: box(x) }] });
assert.deepEqual(run(compareLayouts(layout(3), layout(3))), { cells: [], layers: [] });
assert.deepEqual(run(compareLayouts(layout(3), layout(4))), { cells: ['UNIT'], layers: ['M2'] });
assert.deepEqual(run(compareLayouts(layout(3), { cell: 'TOP', shapes: layout(3).shapes.slice(1), instances: layout(3).instances })), { cells: ['TOP'], layers: ['M1'] });
console.log('base cache and reload rules passed');
