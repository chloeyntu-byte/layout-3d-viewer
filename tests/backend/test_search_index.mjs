import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildLayoutIndex } from '../../public/src/model.js';
import {
  allMatches, buildSearchIndex, matchRanges, parseQuery, pushRecent, querySearchIndex, resolveRecents, searchEntries,
} from '../../public/src/search-index.js';

const demo = JSON.parse(readFileSync(new URL('../../examples/hierarchy-demo.json', import.meta.url)));
const index = buildLayoutIndex(demo);
const searchIndex = buildSearchIndex(index, {
  labels: [{ text: 'VDD_CORE', layer: 'M3', x: 1, y: 2, hierPath: '' }, { text: 'bias_n', layer: 'M2', x: 3, y: 4, hierPath: 'DEMO/U1' }],
  layers: [{ name: 'METAL1', shapeCount: 3 }, { name: 'VIA12', shapeCount: 1 }],
  masters: [{ key: 'LIB/INV/layout', cell: 'INV', library: 'LIB', count: 2 }],
});

// Backwards compatible flat query.
const flat = querySearchIndex(searchIndex, 'IN', 6);
assert(flat.length > 0);
assert.equal(flat[0].kind, 'pin', 'an exact pin name ranks first');
assert.equal(flat[0].name, 'IN');

// Prefix filters.
assert.deepEqual(parseQuery('n: OUT*'), { kind: 'net', text: 'out*', wildcard: true, raw: 'n: OUT*' });
assert.equal(parseQuery('vdd').kind, '');
for (const [prefix, kind] of [['p:', 'pin'], ['m:', 'module'], ['n:', 'net'], ['t:', 'label'], ['l:', 'layer'], ['c:', 'master']]) {
  const result = searchEntries(searchIndex, `${prefix}${kind === 'layer' ? 'metal' : kind === 'master' ? 'inv' : kind === 'label' ? 'vdd' : kind === 'module' ? 'u' : 'i'}`);
  assert(result.items.length > 0, `${prefix} finds something`);
  assert(result.items.every((item) => item.entry.kind === kind), `${prefix} keeps only ${kind}`);
}

// Fuzzy: separator-insensitive, subsequence with word boundaries.
assert.equal(searchEntries(searchIndex, 'vddcore').items[0]?.entry.name, 'VDD_CORE');
assert.equal(searchEntries(searchIndex, 'vdd_core').items[0]?.entry.name, 'VDD_CORE');
assert.equal(searchEntries(searchIndex, 't:bsn').items[0]?.entry.name, 'bias_n', 'subsequence across a separator');
assert.equal(searchEntries(searchIndex, 'zzzz').total, 0);

// Wildcards.
const wild = searchEntries(searchIndex, 'n:*');
assert.equal(wild.total, index.netRows.length, 'n:* lists every named net');
assert.equal(searchEntries(searchIndex, 'l:VIA??').items[0]?.entry.name, 'VIA12');
assert.equal(searchEntries(searchIndex, 'l:VIA?').total, 0, '? is exactly one character');

// Match highlighting.
const vdd = searchIndex.entries.find((entry) => entry.name === 'VDD_CORE');
assert.deepEqual(matchRanges(vdd, 'core'), [[4, 8]]);
assert.deepEqual(matchRanges(vdd, 'vddcore'), [[0, 3], [4, 8]]);
assert.deepEqual(matchRanges(vdd, 'v*core'), [[0, 1], [4, 8]]);

// Totals, per-kind counts, expansion.
const many = buildSearchIndex({
  rootPath: 'TOP', pins: [], instancesByPath: new Map(),
  netRows: Array.from({ length: 40 }, (_, i) => ({ key: `TOP::OUT${i}`, net: `OUT${i}`, path: 'TOP', shapeCount: 1 })),
});
const limited = searchEntries(many, 'out');
assert.equal(limited.total, 40);
assert.equal(limited.counts.net, 40);
assert.equal(limited.items.length, 6, 'six rows per kind by default');
assert.equal(searchEntries(many, 'out', { expanded: ['net'] }).items.length, 40, 'an expanded kind shows all rows');
assert.equal(allMatches(many, 'n:OUT1*', 'net').length, 11, 'select-all matches every wildcard hit');

// Labels rank with pins when the layout has no pins.
const noPins = buildSearchIndex({ rootPath: 'TOP', pins: [], instancesByPath: new Map([['TOP/CLKBUF', { name: 'CLKBUF', depth: 1 }]]), netRows: [] },
  { labels: [{ text: 'CLK', layer: 'M1', x: 0, y: 0 }] });
assert.equal(searchEntries(noPins, 'clk').items[0].entry.kind, 'label');

// Recents.
let recents = [];
recents = pushRecent(recents, { kind: 'net', name: 'A', scope: 'TOP' });
recents = pushRecent(recents, { kind: 'pin', name: 'IN', scope: 'DEMO' });
recents = pushRecent(recents, { kind: 'net', name: 'A', scope: 'TOP' });
assert.deepEqual(recents.map((item) => item.name), ['A', 'IN']);
assert.equal(pushRecent(Array.from({ length: 20 }, (_, i) => ({ kind: 'net', name: `N${i}`, scope: '' })), { kind: 'net', name: 'X', scope: '' }).length, 8);
assert.deepEqual(resolveRecents(searchIndex, [{ kind: 'pin', name: 'IN', scope: 'DEMO' }, { kind: 'pin', name: 'GONE', scope: '' }]).map((entry) => entry.name), ['IN']);

// After a reload the rows of pins and modules go on; the index is the one made anew.
{
  const layout = { rootPath: 'TOP', pins: [{ terminal: 'IN', hierPath: 'TOP', layer: 'M1' }, { terminal: 'OUT', hierPath: 'TOP/A' }], instancesByPath: new Map([['TOP/A', { name: 'A', depth: 1, master: { cell: 'INV' } }], ['TOP/B\nx', { name: 'B\nx', depth: 1 }]]) };
  const rows = (...nets) => nets.map((net) => ({ key: `TOP::${net}`, net, path: 'TOP', shapeCount: 1 }));
  const first = buildSearchIndex({ ...layout, netRows: rows('a', 'b') }, { layers: [{ name: 'M1' }] });
  for (const nets of [['a', 'new', 'c'], []]) for (const extras of [{ layers: [{ name: 'M2' }] }, {}]) {
    const next = buildSearchIndex({ ...layout, netRows: rows(...nets) }, extras, first);
    assert.deepEqual(next, buildSearchIndex({ ...layout, netRows: rows(...nets) }, extras)); assert.equal(next.entries[0], first.entries[0], 'taken over');
  }
  const other = { ...layout, pins: layout.pins.slice(1), netRows: rows('a') }; assert.deepEqual(buildSearchIndex(other, {}, first), buildSearchIndex(other, {}));
}

// Speed: 100 000 entries, one keystroke well under a frame.
const big = buildSearchIndex({
  rootPath: 'TOP', pins: [], instancesByPath: new Map(),
  netRows: Array.from({ length: 100000 }, (_, i) => ({ key: `TOP/X${i % 97}::n_${i}_sig${i % 13}`, net: `n_${i}_sig${i % 13}`, path: `TOP/X${i % 97}`, shapeCount: 1 })),
});
const timings = {};
for (const query of ['n_9', 'sig12', 'n1sg', 'n:n_1*_sig3', 'zz_none']) {
  searchEntries(big, query);
  const samples = [];
  for (let run = 0; run < 7; run += 1) {
    const startedAt = performance.now();
    searchEntries(big, query);
    samples.push(performance.now() - startedAt);
  }
  samples.sort((a, b) => a - b);
  timings[query] = samples[3];
}
console.log(`search 100k entries, median ms per query: ${JSON.stringify(Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, Number(value.toFixed(2))])))}`);
// The budget is 8 ms on an idle desktop; the assertion leaves room for a loaded CI host.
for (const [query, ms] of Object.entries(timings)) assert(ms < 60, `query ${query} took ${ms} ms`);
console.log('search-index tests passed');
