// The editable build-up behind api.tech (public/src/tech-stack.js): heights and gaps, roles, connections, dielectrics,
// substrate, resistivity over width, completeness, and a stack made from nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTechnology, mergeEdits, profileFromTechnology } from '../../public/src/tech-model.js';
import { completeness, restack } from '../../public/src/tech-stack.js';
import { createTechService } from '../../public/src/viewer/tech.js';

const root = resolve(fileURLToPath(import.meta.url), '../../..');
const layer = (name, semantic, zBottomUm, zTopUm, extra = {}) => ({ name, semantic, zBottomUm, zTopUm, thicknessUm: Number((zTopUm - zBottomUm).toFixed(6)), approximate: false, electrical: {}, ...extra });
const STACK = [
  layer('GP', 'poly', 0.1, 0.3), layer('CT', 'contact', 0.3, 0.6, { lowerLayer: 'GP', upperLayer: 'MA' }), layer('MA', 'metal', 0.6, 0.8),
  layer('VA', 'via', 0.8, 1.1, { lowerLayer: 'MA', upperLayer: 'MB' }), layer('MB', 'metal', 1.1, 1.4), layer('VB', 'via', 1.4, 2, { lowerLayer: 'MB', upperLayer: 'MC' }), layer('MC', 'metal', 2, 4),
];
const SLABS = [{ zBottomUm: 0, zTopUm: 0.8, epsilonR: 4 }, { zBottomUm: 0.8, zTopUm: 1.1, epsilonR: 3 }, { zBottomUm: 1.1, zTopUm: 5, epsilonR: 4.2 }];
const make = (patch, layers = STACK, more = {}) => buildTechnology({ layers, edits: mergeEdits({}, patch), dielectrics: SLABS, ...more });
const spans = (table) => Object.fromEntries(table.layers.map((entry) => [entry.name, [entry.zBottomUm, entry.zTopUm]]));
const of = (table, name) => table.layers.find((entry) => entry.name === name);

// ---- gaps and heights ----
{
  let table = make({ layers: { MB: { gapBelowUm: 0.5 } } });
  assert.deepEqual(spans(table), { GP: [0.1, 0.3], CT: [0.3, 0.6], MA: [0.6, 0.8], VA: [0.8, 1.3], MB: [1.3, 1.6], VB: [1.6, 2.2], MC: [2.2, 4.2] }, 'the gap is stretched with its via, the rest moves along');
  assert.deepEqual(table.dielectrics.map((slab) => [slab.zBottomUm, slab.zTopUm]), [[0, 0.8], [0.8, 1.3], [1.3, 5.2]]);
  assert.deepEqual([of(table, 'MB').sources.zBottomUm, of(table, 'MC').sources.zBottomUm, of(table, 'MA').sources.zBottomUm, of(table, 'VA').sources.thicknessUm, of(table, 'VA').thicknessUm], ['user', 'derived', 'profile', 'derived', 0.5]);
  table = make({ layers: { MB: { gapBelowUm: 0.5, moveAbove: false } } });
  assert.deepEqual([spans(table).MB, spans(table).MC, spans(table).VA, spans(table).VB], [[1.3, 1.6], [2, 4], [0.8, 1.3], [1.6, 2]], 'alone: only its vias follow');
  table = make({ layers: { MB: { zBottomUm: 1.2 }, MA: { thicknessUm: 0.3 } } });
  assert.deepEqual([spans(table).MA, spans(table).MB, spans(table).MC], [[0.6, 0.9], [1.2, 1.5], [2.1, 4.1]], 'a height that was set holds, whatever changes below');
  table = make({ layers: { MB: { thicknessUm: 0.5, moveAbove: false } } });
  assert.deepEqual([spans(table).MB, spans(table).VB, spans(table).MC], [[1.1, 1.6], [1.6, 2], [2, 4]]);
  assert.deepEqual(make({ layers: { MB: { zBottomUm: 0.7, moveAbove: false } } }).problems.map((item) => item.layer), ['MB'], 'inside the layer below');
  assert.deepEqual(make({}).problems, []);
  assert.deepEqual(mergeEdits(mergeEdits({}, { layers: { MB: { gapBelowUm: 1 } } }), { layers: { MB: { zBottomUm: 3 } } }).layers.MB, { zBottomUm: 3 }, 'one of the two');
  // Two wires that touch: a zero gap can be opened.
  assert.deepEqual([...restack([{ name: 'A', role: 'metal', bottom: 0, top: 1, own: {} }, { name: 'B', role: 'metal', bottom: 1, top: 2, own: { gapBelowUm: 0.5 } }]).of.values()], [[0, 1], [1.5, 2.5]]);
}

// ---- dielectrics, substrate, resistivity over width ----
{
  let data = { library: 'LIB' };
  const store = new Map();
  const service = createTechService({ data: () => data, index: () => null, layers: () => STACK, dielectrics: () => SLABS, substrate: () => ({ zTopUm: 0, epsilonR: 11.9 }),
    storage: { get: (key) => store.get(key) ?? null, set: (key, value) => (value === undefined ? store.delete(key) : store.set(key, JSON.parse(JSON.stringify(value)))) }, emit() {} });
  const { api } = service;
  assert.deepEqual([api.get().dielectricsSource, api.get().substrateSources], ['profile', { zTopUm: 'profile', epsilonR: 'profile', grounded: 'default' }]);
  api.set({ dielectrics: [{ zBottomUm: 0, zTopUm: 0.8, epsilonR: 3.6 }, { name: 'low-k', zBottomUm: 0.8, zTopUm: 1.4, epsilonR: 2.7 }] });
  api.set({ layers: { MA: { thicknessUm: 0.4 } } });
  assert.deepEqual(api.get().dielectrics.map((slab) => [slab.zBottomUm, slab.zTopUm, slab.epsilonR]), [[0, 1, 3.6], [1, 1.6, 2.7]], 'slabs of the user move with later edits of the layers');
  assert.equal(api.get().dielectricsSource, 'user');
  const undone = api.edits();
  api.reset(); assert.equal(api.get().dielectricsSource, 'profile');
  api.import({ schema: 'vl3d.tech.v1', edits: undone });
  assert.deepEqual(api.edits(), undone, 'an exported file brings the edits back exactly');
  api.set({ dielectrics: null, substrate: { resistivityOhmCm: 12, grounded: false }, defaultEpsilonR: 3.7, backgroundEpsilonR: 7 });
  const table = api.get();
  assert.deepEqual([table.substrate, table.substrateSources.resistivityOhmCm, table.defaultEpsilonR, table.backgroundEpsilonR, table.epsilonSources], [{ zTopUm: 0, grounded: false, epsilonR: 11.9, resistivityOhmCm: 12 }, 'user', 3.7, 7, { defaultEpsilonR: 'user', backgroundEpsilonR: 'user' }]);
  for (const [patch, field] of [[{ dielectrics: [{ zBottomUm: 1, zTopUm: 1, epsilonR: 4 }] }, 'dielectrics[0]'], [{ dielectrics: [{ zBottomUm: 0, zTopUm: 2, epsilonR: 4 }, { zBottomUm: 1, zTopUm: 3, epsilonR: 4 }] }, 'dielectrics[1]'],
    [{ substrate: { epsilonR: -1 } }, 'substrate.epsilonR'], [{ substrate: { colour: 1 } }, 'substrate.colour'], [{ layers: { MA: { role: 'wire' } } }, 'layers.MA.role'], [{ layers: { MA: { gapBelowUm: -1 } } }, 'layers.MA.gapBelowUm'],
    [{ layers: { MA: { rhoVsWidth: [[1, 0.02], [1, 0.03]] } } }, 'layers.MA.rhoVsWidth'], [{ layers: { MA: { sameAs: 'ma' } } }, 'layers.MA.sameAs']]) assert.throws(() => api.set(patch), (error) => error.field === field, field);
  assert.equal(api.suggestDielectrics().length, 8, 'a slab beside and below each of the four wires');

  const width = [[0.1, 3e-8], [1, 2e-8]]; // ohm m
  const layers = STACK.map((entry) => (entry.name === 'MB' ? { ...entry, electrical: { rhoVsWidth: width } } : entry));
  const plain = of(make({}, layers), 'MB');
  assert.deepEqual([plain.rhoVsWidth, plain.sources.rhoVsWidth, plain.conductivitySPerM, plain.sources.conductivitySPerM], [[[0.1, 0.03], [1, 0.02]], 'profile', 5e7, 'derived'], 'wide lines give the conductivity');
  const typed = of(make({ layers: { MB: { conductivitySPerM: 2.5e7 } } }, layers), 'MB');
  assert.deepEqual([typed.rhoVsWidth, typed.sources.rhoVsWidth], [[[0.1, 0.06], [1, 0.04]], 'derived'], 'the table keeps its shape');
  assert.equal(of(make({ layers: { MA: { rhoVsWidth: [[0.1, 0.05], [2, 0.025]] } } }), 'MA').conductivitySPerM, 4e7);
}

// ---- a stack from nothing: numbers for names, drawing heights, no roles ----
{
  const blank = ['L6_D0', 'L17_D0', 'L30_D0', 'L31_D0', 'L31_D9', 'L32_D0', 'L51_D0', 'L99_D0'].map((name, k) => ({ ...layer(name, 'unknown', k * 0.25, k * 0.25 + 0.2), approximate: true, layerNumber: Number(name.match(/\d+/)[0]), datatype: Number(name.match(/\d+$/)[0]) }));
  let saved = null;
  const { api } = createTechService({ data: () => ({ library: 'STREAM', layers: blank }), index: () => null, layers: () => blank, dielectrics: () => [], substrate: () => null, storage: { get: () => saved, set: (key, value) => { saved = value ? JSON.parse(JSON.stringify(value)) : null; } }, emit() {} });
  assert.deepEqual(api.get().layers.map((entry) => entry.material), blank.map(() => null));
  api.set({ layers: { L6_D0: { role: 'diffusion' }, L17_D0: { role: 'poly' }, L30_D0: { role: 'contact', lowerLayer: 'L17_D0', upperLayer: 'L31_D0' }, L31_D0: { role: 'metal' }, L31_D9: { sameAs: 'L31_D0' }, L32_D0: { role: 'metal' }, L51_D0: { role: 'via' }, L99_D0: { role: 'ignore' } } });
  assert.deepEqual(api.get().problems.map((item) => item.layer), ['L51_D0']);
  const missing = (plugin) => api.completeness().find((entry) => entry.plugin === plugin).results.flatMap((item) => item.checks.filter((check) => check.layers.length).map((check) => `${item.result}: ${check.what}`));
  assert.ok(missing('RCprobe').includes('C: Dielectric constants') && missing('RCprobe').includes('R: Connected layers'));
  api.set({ layers: {
    L51_D0: { lowerLayer: 'L31_D0', upperLayer: 'L32_D0', resistancePerCutOhm: 1, cutSizeUm: 0.1 }, L30_D0: { resistancePerCutOhm: 9, cutSizeUm: 0.06 },
    L17_D0: { thicknessUm: 0.1, gapBelowUm: 0.02, sheetResistanceOhmSq: 12 }, L31_D0: { thicknessUm: 0.2, gapBelowUm: 0.4, conductivitySPerM: 5e7 }, L32_D0: { thicknessUm: 0.3, gapBelowUm: 0.25, conductivitySPerM: 5e7 },
  } });
  const table = api.get();
  assert.deepEqual([spans(table).L17_D0, spans(table).L31_D0, spans(table).L32_D0, spans(table).L30_D0, spans(table).L51_D0], [[0.02, 0.12], [0.52, 0.72], [0.97, 1.27], [0.12, 0.52], [0.72, 0.97]], 'cuts lie between the layers they connect');
  assert.deepEqual([of(table, 'L31_D9').sameAs, of(table, 'L31_D9').thicknessUm, table.aliases], ['L31_D0', 0.2, { L31_D9: 'L31_D0' }]);
  assert.deepEqual(table.problems, []);
  api.set({ dielectrics: api.suggestDielectrics() });
  assert.deepEqual(missing('RCprobe'), []);
  assert.equal(api.completeness()[0].complete, true);
  assert.deepEqual(missing('Iprobe'), ['Current density: Current limits', 'Current density: Cut limits']);

  // Saved as a layer profile it passes the check of the importer, and gives the same table to a blank layout.
  const profile = api.exportProfile();
  const directory = mkdtempSync(join(tmpdir(), 'vl3d-tech-'));
  try {
    const file = join(directory, 'profile.json');
    writeFileSync(file, JSON.stringify(profile));
    const checked = spawnSync(process.env.VL3D_PYTHON || 'python3', [join(root, 'tools/pdk_profile.py'), '--check', file], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const heights = JSON.stringify(spans(table));
  api.reset(); api.import(profile);
  assert.equal(JSON.stringify(spans(api.get())), heights);
  assert.deepEqual([of(api.get(), 'L51_D0').upperLayer, of(api.get(), 'L31_D9').sameAs, api.get().dielectrics.length], ['L32_D0', 'L31_D0', 6]);
}
assert.deepEqual(completeness(null), []);
assert.equal(profileFromTechnology(make({})).streamLayers['1/0'], undefined);
console.log('Technology stack tests passed: heights, dielectrics, roles, completeness, a stack from nothing');
