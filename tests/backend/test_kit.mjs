// Pure rules of api.ui.kit (numbers, table model, form checks) and the GL attributes of overlay.points,
// overlay.arrows and overlay.shapeOpacity. No DOM.
import assert from 'node:assert/strict';
import * as THREE from '../../public/vendor/three.module.min.js';
import * as format from '../../public/src/kit/format.js';
import { crowdedOut, flatten, localSource, placeMenu, matches, nextSort, normalizeColumn, pagesFor, toCsv, virtualWindow, visibleColumns, defaultHidden, cellText } from '../../public/src/kit/table-model.js';
import { numberProblem, parseNumber } from '../../public/src/kit/controls.js';
import { arrowColors, arrowMatrices, combineOpacity, createArrows, createPointCloud, shaderValues, worldPositions } from '../../public/src/extension-primitives.js';
import { scalarRange } from '../../public/src/extension-colormap.js';

// ---- numbers and units ---------------------------------------------------------------------------------
for (const [actual, expected] of [
  [format.cap(1234.5), '1.234 pF'], [format.cap(0.0123), '12.30 aF'], [format.cap(0), '0 fF'], [format.ohm(0.0042), '4.200 mΩ'], [format.ohm(2.2e6), '2.200 MΩ'],
  [format.um(0.18), '180.0 nm'], [format.amp(-1.2e-3), '-1.200 mA'], [format.si(5.1e9, 'Hz'), '5.100 GHz'], [format.si(3e-20, 'A'), '0.03000 aA'], [format.si(0, 'T'), '0 T'],
  [format.percent(0.1234), '12.3%'], [format.count(12345.4), '12,345'], [format.cap(Number.NaN), '—'], [format.ohm(null), '—'], [format.number(123456.7), '1.235e+5'],
]) assert.equal(format.text(actual), expected);
assert.equal(format.formatterFor({ kind: 'text' }), null);
assert.deepEqual(format.formatterFor({ kind: 'number', unit: 'µm²', digits: 3 })(12.345), { num: '12.3', unit: 'µm²' });
for (const [typed, value] of [['5.8e7', 5.8e7], [' 1,200 ', 1200], ['1 000', 1000], ['-.5', -0.5], ['+3.', 3]]) assert.equal(parseNumber(typed), value, typed);
for (const typed of ['', 'abc', '1,2', '0x10', '1e', 'Infinity']) assert.ok(Number.isNaN(parseNumber(typed)), typed);
assert.equal(numberProblem(5, { min: 1, max: 9 }), '');
assert.match(numberProblem(0, { min: 1 }), /At least 1/);
assert.match(numberProblem(1.5, { integer: true }), /whole/);
assert.match(numberProblem(Number.NaN, {}), /number/);
assert.equal(numberProblem(null, { required: false }), '');
assert.equal(numberProblem(4, { validate: (value) => (value % 2 ? '' : 'Odd only') }), 'Odd only');

// ---- table model ------------------------------------------------------------------------------------------
const columns = [{ key: 'net', fixed: true }, { key: 'c', kind: 'cap', sum: true }, { key: 'kind', title: 'Class' }, { key: 'pins', kind: 'list', hidden: true }, { key: 'state', kind: 'status' }].map(normalizeColumn);
assert.deepEqual(columns.map((column) => [column.align, column.sortable, column.numeric]), [['left', true, false], ['right', true, true], ['left', true, false], ['left', true, false], ['center', false, false]]);
assert.deepEqual(visibleColumns(columns, defaultHidden(columns)).map((column) => column.key), ['net', 'c', 'kind', 'state']);
let sort = nextSort(null, columns[1]);
assert.deepEqual(sort, { key: 'c', desc: true }, 'numbers start descending');
sort = nextSort(sort, columns[1]);
assert.deepEqual(sort, { key: 'c', desc: false });
assert.deepEqual(nextSort(sort, columns[1], { key: 'net', desc: false }), { key: 'net', desc: false }, 'third click: default order');
assert.deepEqual(nextSort(null, columns[0]), { key: 'net', desc: false });
for (const [value, pattern, expected] of [['OUT_P', 'out', true], ['OUT_P', 'out*', true], ['VOUT', 'out*', false], ['A[3]', 'a[3]', true], ['A[3]', 'a[*', true], ['a.b', 'a?b', true], ['axb', 'a.b*', false], ['x', ' ', true]]) assert.equal(matches(value, pattern), expected, `${value} ~ ${pattern}`);

const rows = [
  { net: 'N10', c: 5, kind: 'signal', pins: ['a', 'b'] }, { net: 'N2', c: null, kind: 'signal' }, { net: 'VDD', c: 100, kind: 'power' }, { net: 'VSS', c: 40, kind: 'power' }, { net: '=cmd()', c: -1, kind: '' },
];
let current = rows;
const source = localSource(() => current, () => columns);
const names = (request) => source.page({ page: 0, ...request }).rows.map((row) => row.net);
assert.deepEqual(names({ sort: { key: 'c', desc: true } }), ['VDD', 'VSS', 'N10', '=cmd()', 'N2'], 'rows without a value last');
assert.deepEqual(names({ sort: { key: 'c', desc: false } }), ['=cmd()', 'N10', 'VSS', 'VDD', 'N2'], 'also when ascending');
assert.deepEqual(names({ sort: { key: 'net', desc: false }, search: 'n*' }), ['N2', 'N10'], 'natural order of names');
assert.deepEqual(names({ search: 'power' }), ['VDD', 'VSS'], 'search covers the text columns');
const grouped = source.page({ page: 0, groupBy: 'kind', sort: { key: 'c', desc: true } });
assert.deepEqual(grouped.groups, [{ key: '—', count: 1, offset: 0, sums: { c: -1 } }, { key: 'power', count: 2, offset: 1, sums: { c: 140 } }, { key: 'signal', count: 2, offset: 3, sums: { c: 5 } }]);
assert.deepEqual(grouped.rows.map((row) => row.net), ['=cmd()', 'VDD', 'VSS', 'N10', 'N2']);
assert.equal(source.page({ page: 0, locate: (row) => row.net === 'VSS' }).located, 3);
assert.equal(source.page({ page: 0, pageSize: 2, locate: (row) => row.net === 'VSS' }).page, 1);
assert.equal(source.page({ page: 0, locate: () => false }).located, -1);
current = rows.slice(0, 1);
assert.equal(source.page({ page: 0 }).total, 1, 'new rows are picked up');
assert.equal(cellText(rows[0], columns[3]), 'a, b');
assert.equal(toCsv([rows[0], rows[4]], columns), 'net,c (fF),Class,pins\nN10,5,signal,a b\n\'=cmd(),-1,,\n', 'raw values, units in the header, no formulas');
assert.equal(toCsv([{ net: 'a,"b"' }], columns.slice(0, 1)), 'net\n"a,""b"""\n');

const flat = flatten(5, grouped.groups, new Set(['power']));
assert.equal(flat.count, 6, 'three headings and the rows of the open groups');
assert.deepEqual([...Array(6).keys()].map((index) => { const item = flat.at(index); return item.type === 'group' ? item.group.key : item.index; }), ['—', 0, 'power', 'signal', 3, 4]);
assert.deepEqual([0, 1, 3, 4].map(flat.indexOfRow), [1, -1, 4, 5]);
assert.equal(flat.at(6), null);
assert.equal(flatten(3, null).at(3), null);
assert.deepEqual(virtualWindow(2400, 240, 1000), { start: 92, end: 118, top: 2208 });
assert.deepEqual(virtualWindow(9e6, 240, 10), { start: 10, end: 10, top: 240 }, 'a stale scroll position after the table shrank');
assert.deepEqual(pagesFor([5, 199, 200, 401]), [0, 1, 2]);
// Columns without room: declared priorities first, then (only in a side panel) from the right.
const wide = [{ key: 'net', fixed: true, width: 100 }, { key: 'a', width: 100 }, { key: 'b', width: 100, priority: 1 }, { key: 'c', width: 100, priority: 2 }, { key: 'd', width: 100 }].map(normalizeColumn);
const gone = (width, options) => [...crowdedOut(wide, width, options)];
assert.deepEqual(gone(500), []);
assert.deepEqual(gone(499), ['c'], 'the highest number goes first');
assert.deepEqual(gone(490, { widthOf: (column) => (column.key === 'a' ? 200 : column.width) }), ['c', 'b'], 'widths set by the user count');
assert.deepEqual(gone(485, { keep: new Set(['c']), sortKey: 'b' }), [], 'kept: what the user asked for and the sorted column');
assert.deepEqual(gone(300), ['c', 'b'], 'a side panel');
assert.deepEqual(gone(200), ['c', 'b', 'd']);
assert.deepEqual(gone(50), ['c', 'b', 'd'], 'two columns stay');
// Menus stay in the window.
const view = { width: 1000, height: 600 };
assert.deepEqual(placeMenu({ right: 990, top: 100, bottom: 128 }, { width: 220, height: 200 }, view), { left: 770, top: 132, maxHeight: 460 });
assert.equal(placeMenu({ right: 60, top: 100, bottom: 128 }, { width: 220, height: 200 }, view).left, 8, 'not past the left edge');
assert.equal(placeMenu({ right: 900, top: 500, bottom: 528 }, { width: 220, height: 200 }, view).top, 296, 'above when there is no room below');
assert.equal(placeMenu({ right: 900, top: 300, bottom: 328 }, { width: 220, height: 900 }, view).maxHeight, 288, 'and scrolls when it is too tall');
const many = Array.from({ length: 100000 }, (_, index) => ({ net: `N${index}`, c: (index * 7919) % 100003, kind: `k${index % 7}` }));
const big = localSource(() => many, () => columns);
const started = performance.now();
big.page({ page: 0, sort: { key: 'c', desc: true }, groupBy: 'kind' });
const arrangeMs = performance.now() - started;

// ---- point clouds ---------------------------------------------------------------------------------------------
const mapPoint = (x, y, z, target) => target.set(x - 10, z * 2, -(y - 5));
assert.deepEqual([...worldPositions(Float32Array.of(10, 5, 1, 11, 7, 2), mapPoint)], [0, 2, -0, 1, 4, -2]);
assert.deepEqual([...shaderValues([1, Number.NaN, Infinity])].map((value) => value < -1e38), [false, true, true]);
const texture = new THREE.DataTexture(new Uint8Array(4), 1, 1);
const cloud = createPointCloud({ positions: new Float32Array(9), values: Float32Array.of(1, 10, 1000), options: { log: true, sizePx: [2, 8], opacity: 0.5 }, texture, mapPoint });
const { uniforms } = cloud.object.material;
assert.ok(cloud.object.isPoints);
assert.deepEqual(cloud.range, { min: 1, max: 1000, log: true });
assert.deepEqual([uniforms.low.value, uniforms.high.value, uniforms.logScale.value], [0, 3, 1], 'the shader works in decades');
assert.deepEqual(uniforms.size.value.toArray(), [2, 8]);
assert.equal(cloud.object.material.transparent, true);
assert.equal(cloud.object.material.depthWrite, false);
const positionAttribute = cloud.object.geometry.getAttribute('position');
cloud.setOptions({ min: 0, max: 5, threshold: 2, sizePx: 6 });
assert.deepEqual([uniforms.low.value, uniforms.high.value, uniforms.threshold.value, uniforms.opacity.value], [0, 5, 2, 1]);
assert.equal(cloud.object.material.depthWrite, true, 'opaque points write depth');
assert.equal(cloud.object.geometry.getAttribute('position'), positionAttribute, 'options never touch the buffers');
cloud.setData(null, Float32Array.of(4, 5, 6));
assert.equal(cloud.object.geometry.getAttribute('position'), positionAttribute, 'new values keep the positions');
cloud.setData(new Float32Array(6), Float32Array.of(1, 2));
assert.equal(cloud.object.geometry.getAttribute('value').count, 2, 'the number of points may change');

// ---- arrows -----------------------------------------------------------------------------------------------------
const identity = (x, y, z, target) => target.set(x, z, -y);
const matrixOf = (array, index) => new THREE.Matrix4().fromArray(array, index * 16);
const placed = arrowMatrices([0, 0, 0, 5, 5, 1, 0, 0, 0, 1, 1, 1], [2, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 4], {}, identity);
const point = (index, x) => new THREE.Vector3(x, 0, 0).applyMatrix4(matrixOf(placed, index)).toArray().map((value) => Number(value.toFixed(5)) + 0);
assert.deepEqual([point(0, 0), point(0, 1)], [[-1, 0, 0], [1, 0, 0]], 'centred on its point, as long as dir');
assert.deepEqual([point(1, 0), point(1, 1)], [[5, 1, -3.5], [5, 1, -6.5]], 'layout +y is world -z');
assert.deepEqual([point(3, 0), point(3, 1)], [[1, -1, -1], [1, 3, -1]], 'vertical arrows');
assert.ok(placed.slice(32, 48).every((value) => value === 0), 'no direction, no arrow');
assert.ok(matrixOf(placed, 1).determinant() > 0, 'not mirrored');
const tail = arrowMatrices([1, 0, 0], [0, 9, 0], { lengthUm: 2, widthUm: 0.5, anchor: 'tail' }, identity);
assert.deepEqual(new THREE.Vector3(1, 0, 0).applyMatrix4(matrixOf(tail, 0)).toArray().map(Math.round), [1, 0, -2]);
assert.ok(Math.abs(new THREE.Vector3().setFromMatrixColumn(matrixOf(tail, 0), 1).length() - 0.5) < 1e-6);
const steep = arrowMatrices([0, 0, 0], [1, 0, 1], { lengthUm: 2, anchor: 'tail' }, (x, y, z, target) => target.set(x, z * 10, -y));
assert.ok(Math.abs(new THREE.Vector3().setFromMatrixColumn(matrixOf(steep, 0), 0).length() - 2) < 1e-6, 'a fixed length is not stretched by the Z scale');
const lut = new Float32Array(768).map((_, index) => index / 768);
const painted = arrowColors([0, 1, Number.NaN], scalarRange([0, 1]), lut);
assert.ok(Math.abs(painted[3] - lut[765]) < 1e-6 && Math.abs(painted[6] - 0.12) < 1e-6);
const field = createArrows({ at: new Float32Array(6), dir: Float32Array.of(1, 0, 0, 0, 1, 0), values: Float32Array.of(1, 2), options: {}, lut, mapPoint: identity });
assert.ok(field.object.isInstancedMesh && field.count === 2 && field.object.instanceColor.count === 2);
const buffer = field.object.instanceMatrix;
field.setData({ values: Float32Array.of(5, 9) });
assert.equal(field.object.instanceMatrix, buffer, 'a time scrub only rewrites colours');
assert.deepEqual(field.range, { min: 5, max: 9, log: false });
field.setData({ at: new Float32Array(9), dir: new Float32Array(9).fill(1), values: new Float32Array(3) });
assert.equal(field.count, 3);

// ---- opacity ------------------------------------------------------------------------------------------------------
assert.equal(combineOpacity([], 5), null);
assert.deepEqual([...combineOpacity([{ indices: [0, 1, 9], opacity: 0.5 }, { indices: [1, 2], opacity: [0, 1] }], 4)], [128, 255, 0, 0], 'the lowest opacity wins; unknown shapes are ignored');

console.log(`UI kit and overlay primitives passed (100 000 rows sorted and grouped in ${arrangeMs.toFixed(0)} ms)`);
