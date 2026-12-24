// Node tests of the section ruler geometry (public/src/section-ruler-math.js).
import assert from 'node:assert/strict';
import { cutRing, dimensionsOf, layerColumn, lineMeetsBox, measureOnSection, mergeIntervals, pointOnSection, sectionTangent,
  selectDimensions, spreadColumn, uOf } from '../../public/src/section-ruler-math.js';
import { normalFromAngle } from '../../public/src/section-math.js';

const near = (actual, expected, message) => assert(Math.abs(actual - expected) < 1e-9, `${message || ''} ${actual} vs ${expected}`);
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
let checks = 0;
const check = (name, body) => { body(); checks += 1; console.log(`PASS: ${name}`); };

check('u is a true length along the cut and pointOnSection inverts it', () => {
  for (const angle of [0, 30, 90, 137]) {
    const [nx, ny] = normalFromAngle(angle), [tx, ty] = sectionTangent(angle);
    near(nx * tx + ny * ty, 0);
    const [x, y] = pointOnSection(3.5, angle, -1.25);
    near(nx * x + ny * y, -1.25); near(uOf(x, y, angle), 3.5);
  }
});
check('rectangles: straight and oblique cuts give the physical width', () => {
  const [[a, b]] = cutRing(rect(0, 0, 2, 6), 90, 3); // plane y = 3, across x
  near(b - a, 2);
  const [[c, d]] = cutRing(rect(0, 0, 2, 6), 0, 1); // plane x = 1, along y
  near(d - c, 6);
  const [[e, f]] = cutRing(rect(-1, -10, 1, 10), 45, 0);
  near(f - e, 2 * Math.SQRT2);
  assert.deepEqual(cutRing(rect(0, 0, 2, 2), 90, 5), []);
});
check('concave rings and keyholed holes give several intervals; touching a corner gives none', () => {
  const comb = [[0, 0], [5, 0], [5, 3], [4, 3], [4, 1], [3, 1], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3]];
  assert.equal(cutRing(comb, 90, 2).length, 3);
  const keyhole = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 5], [3, 5], [3, 7], [7, 7], [7, 3], [3, 3], [3, 5], [0, 5]];
  const cut = mergeIntervals(cutRing(keyhole, 90, 4)).map(([a, b]) => b - a);
  assert.equal(cut.length, 2); near(cut[0], 3); near(cut[1], 3);
  assert.deepEqual(cutRing([[0, 0], [2, 0], [1, 1]], 90, 1).filter(([a, b]) => b - a > 1e-9), []);
});
check('lineMeetsBox is exact for oblique lines', () => {
  const bbox = { min: [0, 0], max: [1, 1] };
  assert.equal(lineMeetsBox(bbox, 45, Math.SQRT2 + 1e-6), false);
  assert.equal(lineMeetsBox(bbox, 45, Math.SQRT2 - 1e-6), true);
});
check('abutting shapes merge into one conductor; widths and spacings alternate', () => {
  const merged = mergeIntervals([[4, 5], [0, 1], [1, 2.5], [2, 3]]);
  assert.deepEqual(merged, [[0, 3], [4, 5]]);
  assert.deepEqual(dimensionsOf(merged).map((item) => [item.kind, item.um]), [['width', 3], ['space', 1], ['width', 1]]);
});
check('only dimensions large enough on screen and in range are drawn; zooming in adds more', () => {
  const dims = dimensionsOf(mergeIntervals(Array.from({ length: 50 }, (_, i) => [i, i + 0.4])));
  assert.equal(selectDimensions(dims, { pxPerUm: 10 }).length, 0);
  const some = selectDimensions(dims, { pxPerUm: 50, limit: 100 });
  assert(some.length === 49 && some.every((item) => item.kind === 'space'), 'only the 0.6 um spacings reach 26 px');
  assert.equal(selectDimensions(dims, { pxPerUm: 100, limit: 1000 }).length, 99);
  assert.equal(selectDimensions(dims, { pxPerUm: 100, limit: 24 }).length, 24);
  assert(selectDimensions(dims, { pxPerUm: 100, range: [10, 12.5], limit: 100 }).every((item) => item.u0 >= 10 && item.u1 <= 12.5));
});
check('layer column: thickness, metal-to-metal gap, sheet resistance only from data', () => {
  const rows = layerColumn([
    { name: 'M2', z0: 2, z1: 2.5, metal: true, conductivity: 5.8e7 },
    { name: 'M1', z0: 1, z1: 1.2, metal: true, sheetResistance: 0.1 },
    { name: 'V1', z0: 1.2, z1: 2 },
    { name: 'M3', z0: 3.5, z1: 6.5, metal: true, approximate: true },
    { name: 'BAD', z0: 1, z1: 1, metal: true },
  ]);
  assert.deepEqual(rows.map((row) => row.name), ['M1', 'V1', 'M2', 'M3']);
  const [m1, v1, m2, m3] = rows;
  assert.equal(m1.gapBelow, undefined); assert.equal(m1.sheetResistance, 0.1);
  near(m2.gapBelow, 0.8); assert.equal(m2.below, 'M1'); near(m2.sheetResistance, 1 / (5.8e7 * 0.5e-6));
  near(m3.gapBelow, 1); assert.equal(m3.approximate, true);
  assert.equal('sheetResistance' in m3, false); assert.equal('gapBelow' in v1, false);
});
check('measured distances are physical', () => {
  assert.deepEqual(measureOnSection({ u: 1, zUm: 0.5 }, { u: 4, zUm: 4.5 }), { horizontalUm: 3, verticalUm: 4, distanceUm: 5 });
});
check('label column spreads without overlap and drops the least important labels', () => {
  const spread = spreadColumn([10, 11, 12, 90], { gap: 14, top: 0, bottom: 100 });
  for (let i = 1; i < spread.length; i += 1) assert(spread[i] - spread[i - 1] >= 14 - 1e-9);
  assert(spread[0] >= 0 && spread[3] <= 100);
  const dropped = spreadColumn([5, 6, 7, 8], { gap: 20, top: 0, bottom: 20, priority: [0, 5, 1, 9] });
  assert.deepEqual(dropped.map((value) => value != null), [false, true, false, true]);
});
console.log(`Section ruler tests passed (${checks} groups)`);
