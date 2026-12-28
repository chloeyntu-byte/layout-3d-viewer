// What changed between two readings of a layout (public/src/layout-delta.js).
import assert from 'node:assert/strict';
import { alignShapes, changedNames, mapRuns, scanLayout, stackChanged } from '../../public/src/layout-delta.js';
import { buildLayoutIndex, buildLayoutIndexSteps, normalizeShape } from '../../public/src/model.js';

const rect = (layer, x, net = '', extra = {}) => ({ id: 0, type: 'rect', layer, net, hierPath: 'TOP/I1', ownerCell: 'UNIT', width: 0, bbox: { min: [x, 0], max: [x + 1, 2] }, points: [[x, 0], [x + 1, 0], [x + 1, 2], [x, 2]], ...extra });
const bytesOf = (value) => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
const scan = (shapes, more = {}) => scanLayout(bytesOf({ cell: 'TOP', shapes, ...more }));
const numbered = (shapes) => shapes.map((shape, id) => ({ ...shape, id }));
const align = (before, after) => { const result = alignShapes(scan(numbered(before)).shapes, scan(numbered(after)).shapes); return { idMap: [...result.idMap], added: [...result.added], removed: [...result.removed] }; };
const base = Array.from({ length: 10 }, (_, index) => rect(index % 2 ? 'M1' : 'M2', index * 3, `n${index}`));

assert.deepEqual(align(base, base), { idMap: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], added: [], removed: [] }, 'nothing changed; the id is not looked at');
// one shape widened in place
const wide = base.map((shape, index) => (index === 4 ? rect('M2', 12, 'n4', { points: [[12, 0], [15, 0], [15, 2], [12, 2]] }) : shape));
assert.deepEqual(align(base, wide), { idMap: [0, 1, 2, 3, -1, 5, 6, 7, 8, 9], added: [4], removed: [4] });
// one shape more, one less: everything behind it has another number
const more = [...base.slice(0, 3), rect('M3', 99), ...base.slice(3)];
assert.deepEqual(align(base, more), { idMap: [0, 1, 2, 4, 5, 6, 7, 8, 9, 10], added: [3], removed: [] });
assert.deepEqual(align(more, base), { idMap: [0, 1, 2, -1, 3, 4, 5, 6, 7, 8, 9], added: [], removed: [3] });
assert.deepEqual(mapRuns(Int32Array.from(align(base, more).idMap)), [[0, 0, 3], [3, 4, 7]]);
assert.deepEqual(mapRuns(Int32Array.from([-1, 0, 1, -1, 7])), [[1, 0, 2], [4, 7, 1]]);
// another order
const moved = [base[0], base[2], base[1], ...base.slice(3)];
assert.deepEqual(align(base, moved), { idMap: [0, 2, 1, 3, 4, 5, 6, 7, 8, 9], added: [], removed: [] });
// identical shapes are paired in the order of the file; a surplus one is added or removed
const twins = [rect('V1', 5), rect('V1', 5), rect('M1', 0), rect('V1', 5)];
assert.deepEqual(align(twins, [rect('M1', 0), ...twins.filter((shape) => shape.layer === 'V1'), rect('V1', 5), rect('M1', 7)]), { idMap: [1, 2, 0, 3], added: [4, 5], removed: [] });
assert.deepEqual(align(twins, [rect('M1', 0), rect('V1', 5)]), { idMap: [-1, -1, 0, 1], added: [], removed: [0, 1] });
assert.deepEqual(align([], base).added.length, 10); assert.deepEqual(align(base, []).removed.length, 10);

// ---- the walk over the bytes ----
const text = JSON.stringify({ library: 'L "q" \\ ] }', cell: 'TÖP', list: [1, { a: [2] }], shapes: numbered([rect('M1', 0, 'a"]}\\'), rect('µ', 1.5e-7)]), last: null }, null, 1);
const bytes = bytesOf(`${text}\n`), found = scanLayout(bytes), at = (from, to) => JSON.parse(new TextDecoder().decode(bytes.subarray(from, to)));
assert.deepEqual(Object.fromEntries(found.parts.map(({ name, from, to }) => [name, at(from, to)])), JSON.parse(text));
assert.deepEqual([0, 1].map((index) => at(found.shapes.from[index], found.shapes.to[index])), JSON.parse(text).shapes);
assert.deepEqual([...found.shapes.ids], [0, 1]);
assert.equal(scan([{ ...rect('M1', 0), id: undefined }]).shapes.ids, null); assert.equal(scan([]).shapes.count, 0);
const prints = (value) => Object.fromEntries(scanLayout(bytesOf(value)).parts.map((part) => [part.name, part.print]));
const first = prints({ shapes: [], pins: [{ name: 'A' }], instances: [1] }), second = prints({ pins: [{ name: 'B' }], instances: [1], shapes: [] });
assert.notEqual(first.pins, second.pins); assert.equal(first.instances, second.instances);
// not a layout, or damaged: null, and the caller parses it as a whole for the error message
for (const broken of ['', '[1]', '{"cell":"A"}', '{"shapes":{}}', '{"shapes":[1]}', '{"shapes":[{"id":1}', '{"shapes":[{"a":"b]}', '{"shapes":[]', '{"shapes":[]} x', '{"shapes":[],"shapes":[]}', text.slice(0, -40), text.slice(0, 60)]) assert.equal(scanLayout(bytesOf(broken)), null, broken.slice(0, 40));

// every field of a shape counts, its id does not
const one = (value) => { const { first: a, second: b } = scan([value]).shapes; return `${a[0]}/${b[0]}`; };
const shape = rect('M1', 0, 'a');
assert.equal(one(shape), one({ ...shape, id: 77 })); assert.equal(one({ ...shape, id: 7, z: 1 }), one({ ...shape, id: 123456, z: 1 }));
assert.notEqual(one({ ...shape, data: { id: 1 } }), one({ ...shape, data: { id: 2 } }), 'only its own id');
const others = [{ net: 'b' }, { layer: 'M2' }, { hierPath: 'TOP/I2' }, { purpose: 'pin' }, { points: [[0, 0], [1, 0], [1, 2.001], [0, 2]] }, { points: [[0, 0], [1, 0], [1, 2]] }, { holes: [[[0, 0], [0.1, 0], [0.1, 0.1]]] },
  { width: 0.1 }, { traceRole: 'terminal' }, { net: 'M1', layer: 'a' }, { points: [[0, 0], [1, 0], [2, 1], [0, 2]] }, { routing: true }, { routing: false }, { net: null }];
assert.equal(new Set([one(shape), ...others.map((change) => one({ ...shape, ...change }))]).size, others.length + 1, 'every difference shows');
assert.deepEqual(changedNames([rect('M2', 0), rect('M1', 0), rect('M1', 3)], (item) => item.ownerCell), { cells: ['UNIT'], layers: ['M1', 'M2'] });

// the stack: heights and data count, shape counts do not
const layer = (name, more = {}) => ({ name, kind: 'metal', shapeCount: 3, index: 1, zBottomUm: 1, zTopUm: 2, purposes: [{ purpose: 'drawing', shapeCount: 3 }], ...more });
const stacked = (layers, technology = {}) => ({ layers, technology: { profile: 'p', ...technology } });
const old = stacked([layer('M1'), layer('M2')], { observedLpps: [{ shapeCount: 1 }] });
assert.equal(stackChanged(old, stacked([layer('M1', { shapeCount: 9, index: 4, purposes: [] }), layer('M2')], { observedLpps: [] })), false);
assert.equal(stackChanged(old, stacked([layer('M1'), layer('M2'), layer('M3')])), false, 'a new layer with its height');
assert.equal(stackChanged(old, stacked([layer('M1'), layer('M2'), layer('M3', { zTopUm: null })])), true, 'one without is placed among the others');
for (const changed of [stacked([layer('M1', { zTopUm: 2.5 }), layer('M2')]), stacked([layer('M1'), layer('M2', { conductivitySPerM: 5e7 })]), stacked([layer('M1'), layer('M2')], { dielectrics: [{ epsilonR: 3 }] })]) assert.equal(stackChanged(old, changed), true);

// random edits: the map is one to one, pairs only equal shapes, and leaves nothing out that has a partner
let seed = 7; const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
for (let round = 0; round < 40; round += 1) {
  const before = Array.from({ length: 200 }, () => rect(`M${Math.floor(random() * 3)}`, Math.floor(random() * 40)));
  const after = before.filter(() => random() > 0.05).flatMap((item) => (random() < 0.05 ? [item, rect('M9', Math.floor(random() * 5))] : [item]));
  if (round % 2) after.sort(() => random() - 0.5);
  const { idMap, added, removed } = align(before, after);
  const key = (item) => JSON.stringify({ ...item, id: 0 });
  idMap.forEach((target, index) => { if (target >= 0) assert.equal(key(before[index]), key(after[target])); });
  const targets = idMap.filter((target) => target >= 0);
  assert.equal(new Set(targets).size, targets.length); assert.equal(targets.length + added.length, after.length); assert.equal(targets.length + removed.length, before.length);
  const count = (list) => { const counts = new Map(); for (const item of list) counts.set(key(item), (counts.get(key(item)) || 0) + 1); return counts; };
  const first = count(before), second = count(after); let pairs = 0;
  for (const [text, number] of first) pairs += Math.min(number, second.get(text) || 0);
  assert.equal(targets.length, pairs);
}

// ---- the index of a reloaded layout is the one a fresh reading gives ----
const plain = (index) => {
  const list = (map) => Object.fromEntries([...map].map(([key, shapes]) => [key, shapes.map((item) => item.shapeIndex)]).sort());
  return JSON.stringify([list(index.shapesByNet), list(index.shapesByScopeLayer), index.netRows.map((row) => ({ ...row, layers: row.layers })), index.pins.map((pin) => pin.netKey), index.maxDepth]);
};
const layoutOf = (shapes) => ({ cell: 'TOP', library: 'L', instances: [{ name: 'I1', hierPath: 'TOP/I1' }], shapes: shapes.map((item) => structuredClone(item)), pins: [{ terminal: 'A', net: 'n1', hierPath: 'TOP/I1', layer: 'M1', bbox: { min: [0, 0], max: [1, 1] } }], connections: [] });
const edits = [
  ['widened', wide], ['longer', more], ['reordered', moved], ['shorter', base.slice(2)], ['a net gone', base.map((item, index) => (index === 5 ? rect('M1', 15, 'n1') : item))],
  ['no net', base.map((item, index) => (index === 0 ? rect('M3', 0) : item))], ['same', base],
];
for (const [name, after] of edits) {
  const shown = layoutOf(base), index = buildLayoutIndex(shown), untouched = plain(index);
  const { idMap, added, removed } = align(base, after);
  const now = layoutOf(after);
  idMap.forEach((target, old) => { if (target >= 0) now.shapes[target] = target === old ? shown.shapes[old] : { ...shown.shapes[old], shapeIndex: target }; });
  const inPlace = idMap.length === after.length && idMap.every((target, old) => target === old || target < 0);
  assert.equal(inPlace, ['widened', 'a net gone', 'no net', 'same'].includes(name), name);
  const steps = buildLayoutIndexSteps(now, { index, added, removedShapes: removed.map((old) => shown.shapes[old]), inPlace });
  let step = steps.next(); while (!step.done) step = steps.next();
  assert.equal(plain(step.value), plain(buildLayoutIndex(layoutOf(after))), name);
  if (inPlace) assert.equal(plain(index), untouched, 'the index of the scene still shown is not touched');
  // the short way (viewer/layout-update.js): the very objects, renumbered
  const old = layoutOf(base), former = buildLayoutIndex(old), next = layoutOf(after);
  idMap.forEach((target, from) => { if (target >= 0) next.shapes[target] = old.shapes[from]; });
  const gone = removed.map((from) => old.shapes[from]);
  next.shapes.forEach((shape, at) => { shape.shapeIndex = at; }); for (const at of added) normalizeShape(next.shapes[at], at);
  const short = buildLayoutIndexSteps(next, { index: former, added, removedShapes: gone, inPlace: true, reordered: true, same: ['instances', 'pins', 'connections'] });
  let last = short.next(); while (!last.done) last = short.next();
  assert.equal(plain(last.value), plain(buildLayoutIndex(layoutOf(after))), `${name}, in place`); assert.equal(last.value.pins, former.pins);
}
console.log('Layout delta tests passed');
