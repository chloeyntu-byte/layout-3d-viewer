// Taking a reload over in place: the rules (viewer/reload-state.js), the parts of the stored picture that are drawn
// again (viewer/base-cache-state.js), and what an analysis can ask afterwards (layout-changes.js).
import assert from 'node:assert/strict';
import { createChangeLog } from '../../public/src/layout-changes.js';
import { pictureParts, reachesParts } from '../../public/src/viewer/base-cache-state.js';
import { updateReason } from '../../public/src/viewer/reload-state.js';

// ---- changedSince ----
const none = { stack: false, instances: false, pins: false, connections: false };
const reload = (idMap, nets, boxes, parts = {}) => ({ idMap: Int32Array.from(idMap), nets, boxes: boxes.map(([layer, ...box]) => ({ layer, box })), parts: { ...none, ...parts } });
const log = createChangeLog();
const opened = log.note(null);
assert.equal(log.since(opened).same, true); assert.equal(log.since(opened).touches({ nets: ['a'], bbox: { min: [-1e9, -1e9], max: [1e9, 1e9] } }), false);
assert.equal(log.since(undefined), null); assert.equal(log.since(opened + 1), null);
const second = log.note(reload([0, -1, 1, 2], ['TOP::a'], [['M1', 0, 0, 10, 1]]));
let since = log.since(opened);
assert.deepEqual([since.same, since.revision, [...since.nets], [...since.map([0, 2, 3])]], [false, second, ['TOP::a'], [0, 1, 2]]);
assert.equal(since.touches({ nets: ['TOP::b', 'TOP::a'] }), true); assert.equal(since.touches({ nets: new Set(['TOP::b']) }), false);
assert.equal(since.touches({ shapes: [0, 2] }), false); assert.equal(since.touches({ shapes: Int32Array.of(1) }), true);
const near = { min: [12, 0], max: [20, 1] };
assert.deepEqual([since.touches({ bbox: near }), since.touches({ bbox: near, margin: 2 }), since.touches({ bbox: near, margin: 2, layers: ['M2'] }), since.touches({ bbox: near, margin: 2, layers: ['M1'] })], [false, true, false, true]);
// two reloads later the numbers go through both maps; a result of the first revision is judged by both
log.note(reload([2, 0, 1], ['TOP::c'], [['M2', 50, 0, 60, 1]], { pins: true }));
since = log.since(opened);
assert.deepEqual([[...since.nets].sort(), [...since.map([0, 1, 2, 3, 9])], since.parts], [['TOP::a', 'TOP::c'], [2, -1, 0, 1, -1], { ...none, pins: true }]);
assert.deepEqual([...log.since(second).nets], ['TOP::c']);
// heights changed: everything is touched; a reload without a pairing, or another layout: not known
log.note(reload([0, 1, 2], [], [], { stack: true })); assert.equal(log.since(second).touches({ nets: ['x'] }), true); assert.equal(log.since(log.revision).touches({ nets: ['x'] }), false);
const last = log.revision; log.note({ idMap: null, nets: null, parts: null }); assert.equal(log.since(last), null); assert.equal(log.since(log.revision).same, true);
const first = log.revision; for (let round = 0; round < 40; round += 1) log.note(reload([0], [], []));
assert.equal(log.since(first), null, 'too long ago'); assert.equal(log.since(log.revision - 3).same, true);

// ---- when a reading is taken over in place ----
const layer = (name) => ({ name });
const layout = (shapes, layers = ['M1', 'M2']) => ({ cell: 'TOP', library: 'L', view: 'layout', shapes: { length: shapes }, layers: layers.map(layer) });
const box = (minX, maxX) => ({ centerX: (minX + maxX) / 2, centerY: 0, sizeX: maxX - minX, sizeY: 10 });
const why = (more = {}, added = 1, removed = 0) => updateReason({ delta: { added: { length: added }, removed: { length: removed } }, shown: layout(100000), next: layout(100000), before: box(0, 100), after: box(0, 100), stack: false, ...more });
assert.equal(why(), ''); assert.equal(why({ after: box(0, 106) }), '', 'grown a little on one side: the scene keeps its middle');
assert.equal(why({ after: box(0, 130) }), 'the middle moved'); assert.equal(why({ stack: true }), 'layer stack');
assert.equal(why({ next: layout(100000, ['M1', 'M2', 'M3']) }), 'layers'); assert.equal(why({ next: { ...layout(100000), cell: 'OTHER' } }), 'another cell');
assert.equal(why({}, 15000, 15000), 'many shapes changed'); assert.equal(why({ shown: layout(50), next: layout(60) }, 40, 30), '', 'a small layout is quick either way');

// ---- parts of the picture ----
const flat = [1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1]; // seen from above: x to the right, z up, no perspective
const at = (x0, z0, x1, z1) => ({ min: { x: x0, y: 0, z: z0 }, max: { x: x1, y: 1, z: z1 } });
const parts = (boxes, matrix = flat, size = [1000, 1000], layout) => pictureParts(boxes, matrix, ...size, layout);
assert.deepEqual(parts([at(-0.5, -0.5, 0, 0)], flat, [100, 200]).rects, [[22, 47, 53, 103]]);
assert.deepEqual(parts([at(2, 0, 3, 1)]).rects, [], 'out of view'); assert.deepEqual(parts([]).rects, []);
assert.equal(parts([at(-1, -1, 0.9, 0.9)]), null, 'most of the picture');
assert.equal(parts([at(0, 0, 0.1, 0.1)], [1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0]), null, 'reaches behind the camera');
const two = parts([at(-0.9, -0.9, -0.8, -0.8), at(0.7, 0.7, 0.8, 0.8)]);
assert.deepEqual([two.rects.length, two.bounds], [2, [46, 46, 903, 903]]);
assert.deepEqual([[-0.95, -0.95, -0.85, -0.85], [-0.2, -0.2, 0.2, 0.2], [-0.95, 0.7, -0.6, 0.8], [0.5, 0.5, 2, 2]].map((box) => reachesParts(two.cells, ...box)), [true, false, false, true]);
// a wire across the picture is taken in pieces: seen from above at 45 degrees its rectangle would be most of the picture
const turned = [0.7, 0.7, 0, 0, 0, 0, 0, 0, -0.7, 0.7, 0, 0, 0, 0, 0, 1], wire = parts([at(-1.2, -0.01, 1.2, 0.01)], turned);
assert.ok(wire.rects.length >= 16 && wire.rects.reduce((sum, [x0, y0, x1, y1]) => sum + (x1 - x0) * (y1 - y0), 0) < 0.08e6, JSON.stringify(wire.rects));
// a small layout in a large picture: what counts is the share of the layout
assert.equal(parts([at(-0.1, -0.1, 0.1, 0.09)], flat, [1000, 1000], at(-0.1, -0.1, 0.1, 0.1)), null);
assert.equal(parts([at(-0.1, -0.1, -0.09, -0.09)], flat, [1000, 1000], at(-0.1, -0.1, 0.1, 0.1)).rects.length, 1);
let seed = 3; const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
for (const count of [3, 20, 500, 3000]) {
  const boxes = Array.from({ length: count }, () => { const x = random() * 0.6 - 0.9, z = random() * 0.6 - 0.9; return at(x, z, x + 0.01, z + 0.01); });
  const { rects, bounds, cells } = parts(boxes, flat, [800, 800]); assert.ok(rects.length <= 200, `${rects.length}`);
  for (const { min, max } of boxes) {
    const [x0, y0, x1, y1] = [min.x, min.z, max.x, max.z].map((value) => (value + 1) * 400), covers = (part) => part[0] <= x0 && part[1] <= y0 && part[2] >= x1 && part[3] >= y1;
    assert.ok(rects.some(covers) && covers(bounds) && reachesParts(cells, min.x, min.z, max.x, max.z), 'every box is inside one part');
  }
}
console.log('Layout change tests passed');
