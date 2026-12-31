import assert from 'node:assert/strict';
import { besideBoxes, edgeArrow, estimateTextWidth, onScreen, placeLabels } from '../../public/src/label-layout.js';
import { fractionFromOffset, longestRun, normalFromAngle, offsetFromFraction, offsetRange, offsetThrough, sectionSegment } from '../../public/src/section-math.js';

const close = (a, b, eps = 1e-9) => assert(Math.abs(a - b) < eps, `${a} != ${b}`);

// Label placement: priority first, no overlaps, cap, off-screen anchors dropped, leader offsets tried.
const viewport = { width: 400, height: 300 };
const labels = [
  { x: 100, y: 100, width: 60, height: 14, priority: 1 },
  { x: 105, y: 102, width: 60, height: 14, priority: 5 },
  { x: 300, y: 200, width: 40, height: 14, priority: 2 },
  { x: -50, y: 100, width: 40, height: 14, priority: 9 },
];
const placed = placeLabels(labels, viewport, { offsets: [10, 30] });
assert.equal(placed[0].index, 1, 'highest priority first');
assert(!placed.some((item) => item.index === 3), 'off-screen anchor dropped');
const stacked = placed.find((item) => item.index === 0);
assert(stacked && stacked.offset === 30, 'a colliding label moves up to the next leader length');
const boxes = placed.map((item) => [item.left, item.top, item.left + labels[item.index].width, item.top + labels[item.index].height]);
for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
  const [a, b] = [boxes[i], boxes[j]];
  assert(!(a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]), 'placed labels do not overlap');
}
assert.equal(placeLabels(Array.from({ length: 100 }, (_, i) => ({ x: (i % 10) * 40 + 20, y: Math.floor(i / 10) * 28 + 20, width: 30, height: 12 })), viewport, { maxCount: 7 }).length, 7, 'count cap');
assert(estimateTextWidth('VDD_CORE') > estimateTextWidth('iiii'));

// Off-screen arrows sit on the border, pointing at the target; behind the camera flips the direction.
const right = edgeArrow({ x: 900, y: 150 }, viewport, 20);
close(right.x, 380); close(right.y, 150); close(right.angle, 0);
const behind = edgeArrow({ x: 900, y: 150, behind: true }, viewport, 20);
close(behind.x, 20);
assert.equal(onScreen({ x: 10, y: 10 }, viewport), true);
assert.equal(onScreen({ x: 10, y: 10, behind: true }, viewport), false);

// Section geometry.
const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 4 };
assert.deepEqual(normalFromAngle(0), [1, 0]);
assert.deepEqual(offsetRange(bounds, 0), { min: 0, max: 10 });
close(offsetFromFraction(bounds, 90, 0.5), 2);
close(fractionFromOffset(bounds, 0, 2.5), 0.25);
close(offsetThrough(3, 7, 90), 7);
assert.deepEqual(sectionSegment(bounds, 0, 4).map((p) => p.map((v) => Math.round(v * 1e9) / 1e9)), [[4, 0], [4, 4]]);
assert.equal(sectionSegment(bounds, 0, 20), null, 'a plane outside the box has no segment');
const run = longestRun([
  { type: 'rect', bbox: { min: [0, 0], max: [2, 1] } },
  { type: 'path', points: [[0, 0], [0, 30], [5, 30]] },
  { type: 'polygon', points: [[0, 0], [20, 0], [20, 1], [0, 1]] },
]);
close(run.length, 30); close(run.angleDeg, 90); assert.deepEqual(run.center, [0, 15]);
assert.equal(longestRun([]), null);
// Names move out from under the labels of plugins, below first, then above; without room they stay.
{
  const name = { x: 100, y: 100, width: 40, height: 15 };
  const box = { left: 80, right: 120, top: 90, bottom: 110 };
  assert.deepEqual(besideBoxes([name], []), [name]);
  assert.equal(besideBoxes([name], [box])[0].y, 124.5);
  assert.equal(besideBoxes([name], [box, { left: 80, right: 120, top: 115, bottom: 135 }])[0].y, 75.5);
  assert.equal(besideBoxes([{ ...name, x: 300 }], [box])[0].y, 100);
  const words = [[100, 'VDD'], [160, 'VDD'], [160, 'OUT'], [400, 'VDD']].map(([x, text], k) => ({ x, y: 100 + 30 * (k % 2), width: 20, height: 10, text }));
  const once = placeLabels(words, { width: 800, height: 300 }, { sameApart: 120 });
  assert.deepEqual(once.map((item) => [item.index, item.count]), [[0, 2], [2, undefined], [3, undefined]], 'one word once per place, with how many');
  const kept = placeLabels(words, { width: 800, height: 300 }, { sameApart: 120, boxes: [{ left: 60, top: 60, right: 125, bottom: 105 }] });
  assert.deepEqual(kept.map((item) => [item.index, item.count]), [[1, 2], [2, undefined], [3, undefined]], 'the next one of them where the first has no room');
}
console.log('view math tests passed (label placement, edge arrows, section geometry)');
