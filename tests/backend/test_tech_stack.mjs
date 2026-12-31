// The editable build-up behind api.tech (public/src/tech-stack.js): heights and gaps, roles, connections, dielectrics,
// substrate, resistivity over width, completeness, and a stack made from nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTechnology, heldSheets, matchNames, mergeEdits, namesAreOpen, profileFromTechnology } from '../../public/src/tech-model.js';
import { completeness, describedLayers, missingWires, restack } from '../../public/src/tech-stack.js';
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
  let table = make({ layers: { MB: { gapBelowUm: 0.5, moveAbove: true } } });
  assert.deepEqual(spans(table), { GP: [0.1, 0.3], CT: [0.3, 0.6], MA: [0.6, 0.8], VA: [0.8, 1.3], MB: [1.3, 1.6], VB: [1.6, 2.2], MC: [2.2, 4.2] }, 'the gap is stretched with its via, the rest moves along');
  assert.deepEqual(table.dielectrics.map((slab) => [slab.zBottomUm, slab.zTopUm]), [[0, 0.8], [0.8, 1.3], [1.3, 5.2]]);
  assert.deepEqual([of(table, 'MB').sources.zBottomUm, of(table, 'MC').sources.zBottomUm, of(table, 'MA').sources.zBottomUm, of(table, 'VA').sources.thicknessUm, of(table, 'VA').thicknessUm], ['user', 'derived', 'profile', 'derived', 0.5]);
  table = make({ layers: { MB: { gapBelowUm: 0.5 } } });
  assert.deepEqual([spans(table).MB, spans(table).MC, spans(table).VA, spans(table).VB], [[1.3, 1.6], [2, 4], [0.8, 1.3], [1.6, 2]], 'alone: only its vias follow');
  table = make({ layers: { MB: { zBottomUm: 1.2 }, MA: { thicknessUm: 0.3 } } });
  assert.deepEqual([spans(table).MA, spans(table).MB, spans(table).MC], [[0.6, 0.9], [1.2, 1.5], [2, 4]], 'a height that was set holds, whatever changes below');
  table = make({ layers: { MB: { thicknessUm: 0.5 } } });
  assert.deepEqual([spans(table).MB, spans(table).VB, spans(table).MC], [[1.1, 1.6], [1.6, 2], [2, 4]]);
  assert.deepEqual(make({ layers: { MB: { zBottomUm: 0.7 } } }).problems.map((item) => item.layer), ['MB'], 'inside the layer below');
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
  api.set({ layers: { MA: { thicknessUm: 0.4, moveAbove: true } } });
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
  assert.deepEqual(missing('RCprobe'), ['C: Dielectric constants'], 'constants nobody has confirmed');
  api.set({ dielectrics: api.get().dielectrics.map(({ assumed, ...slab }) => slab) });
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
  // The picture: roles and heights as entered, for the layers of the file; nothing to do when they are drawn already.
  const wanted = describedLayers(blank, table.layers, blank);
  const drawn = Object.fromEntries(wanted.layers.map((entry) => [entry.name, entry]));
  assert.deepEqual([drawn.L31_D0.semantic, drawn.L31_D0.routing, drawn.L31_D0.zBottomUm, drawn.L51_D0.kind, drawn.L51_D0.lowerLayer, drawn.L31_D9.zTopUm, drawn.L99_D0.routing, drawn.L6_D0.defaultVisible], ['metal', true, 0.52, 'via', 'L31_D0', 0.72, false, false]);
  assert.equal(describedLayers([...blank].reverse(), table.layers, blank).structure, wanted.structure, 'the order of the layers does not matter');
  assert.equal(describedLayers(STACK, make({}).layers, STACK), null, 'without edits the file is drawn as it is');
  assert.equal(JSON.parse(describedLayers(STACK, make({ layers: { MB: { thicknessUm: 1, moveAbove: true } } }).layers, STACK).heights).length, 3, 'the layer and all above it');
  api.reset(); api.import(profile);
  assert.equal(JSON.stringify(spans(api.get())), heights);
  assert.deepEqual([of(api.get(), 'L51_D0').upperLayer, of(api.get(), 'L31_D9').sameAs, api.get().dielectrics.length], ['L32_D0', 'L31_D0', 6]);
}
// ---- heights typed one after the other, in any order ----
{
  const wires = { M1: [0.5, 0.2], M2: [1, 0.3], M3: [2, 0.4], TM2: [6, 3] }; // height, thickness
  const service = (names, more = {}) => {
    const file = names.map((name, k) => ({ ...layer(name, /^V/.test(name) ? 'via' : 'metal', k * 0.25, k * 0.25 + 0.2), approximate: true, ...more[name] }));
    let saved = null;
    return createTechService({ data: () => ({ library: 'S', layers: file }), index: () => null, layers: () => file, dielectrics: () => [], substrate: () => null, storage: { get: () => saved, set: (key, value) => { saved = value ?? null; } }, emit() {} }).api;
  };
  const orders = (list) => (list.length < 2 ? [list] : list.flatMap((item) => orders(list.filter((other) => other !== item)).map((rest) => [item, ...rest])));
  const place = (api, name) => spans({ layers: api.get().layers })[name];
  const names = Object.keys(wires), end = Object.fromEntries(names.map((name) => [name, [wires[name][0], Number((wires[name][0] + wires[name][1]).toFixed(6))]]));
  for (const file of [names, ['TM2', 'M3', 'M1', 'M2']]) { // also where the numbers of the file say nothing about the order
    for (const order of orders(names)) for (const first of ['zBottomUm', 'thicknessUm']) {
      const api = service(file, file === names ? {} : Object.fromEntries(names.map((name) => [name, { semantic: 'unknown' }])));
      if (file !== names) api.set({ layers: Object.fromEntries(names.map((name) => [name, { role: 'metal' }])) });
      const given = [];
      for (const name of order) {
        for (const key of [first, first === 'zBottomUm' ? 'thicknessUm' : 'zBottomUm']) api.set({ layers: { [name]: { [key]: wires[name][key === 'zBottomUm' ? 0 : 1] } } });
        given.push(name);
        for (const other of given) assert.deepEqual(place(api, other), end[other], `${order}: ${other} after ${name}`);
        // What has no height yet keeps out of the way, in the order of the file.
        if (file === names) { const bottoms = names.map((other) => place(api, other)[0]); assert.deepEqual([...bottoms].sort((a, b) => a - b), bottoms, `${order} after ${name}`); }
      }
      assert.deepEqual([spans(api.get()), api.get().problems], [Object.fromEntries(file.map((name) => [name, end[name]])), []], `${order}`);
    }
  }
  // Gaps, from the top down: each counts from the wire that is below.
  let api = service(['M1', 'V1', 'M2', 'M3'], { V1: { lowerLayer: 'M1', upperLayer: 'M2' } });
  for (const [name, thicknessUm, gapBelowUm] of [['M3', 0.4, 0.7], ['M2', 0.3, 0.3], ['M1', 0.2, 0.5]]) { api.set({ layers: { [name]: { thicknessUm } } }); api.set({ layers: { [name]: { gapBelowUm } } }); }
  assert.deepEqual(spans(api.get()), { M1: [0.5, 0.7], V1: [0.7, 1], M2: [1, 1.3], M3: [2, 2.4] });
  // A gap counts from the wire below also where the file has another order.
  api = service(['L9', 'L5'], { L9: { semantic: 'unknown' }, L5: { semantic: 'unknown' } });
  api.set({ layers: { L9: { role: 'metal', zBottomUm: 3, thicknessUm: 1 }, L5: { role: 'metal', zBottomUm: 1, thicknessUm: 1 } } });
  api.set({ layers: { L9: { gapBelowUm: 0.5 } } });
  assert.deepEqual(spans(api.get()), { L9: [2.5, 3.5], L5: [1, 2] });
  // Moving along: only when it is asked for, and only for a layer that had a height.
  api = service(names);
  api.set({ layers: { M2: { zBottomUm: 1, thicknessUm: 0.3 }, TM2: { zBottomUm: 6, thicknessUm: 3 } } });
  api.set({ layers: { M1: { moveAbove: true } } }); api.set({ layers: { M1: { zBottomUm: 0.5 } } });
  assert.deepEqual([place(api, 'M1'), place(api, 'M2'), place(api, 'TM2')], [[0.5, 0.7], [1, 1.3], [6, 9]], 'placed for the first time');
  api.set({ layers: { M1: { zBottomUm: 0.6 } } });
  assert.deepEqual([place(api, 'M1'), place(api, 'M2'), place(api, 'TM2')], [[0.6, 0.8], [1.1, 1.4], [6.1, 9.1]]);
  api.set({ layers: { M1: { moveAbove: null } } }); api.set({ layers: { M1: { zBottomUm: 0.5 } } });
  assert.deepEqual(place(api, 'M2'), [1.1, 1.4]);
  // Against the order of the stack, inside another layer, or a via that would lead down: said.
  api.set({ layers: { M1: { zBottomUm: 10 } } });
  assert.match(api.get().problems.map((item) => item.message).join('; '), /M1 \(10 um\) lies above M2 \(1\.1 um\), but belongs below it/);
  api.set({ layers: { M1: { zBottomUm: 1.2 } } });
  assert.match(api.get().problems.map((item) => item.message).join('; '), /M1 starts at 1\.2 um, inside M2/);
  api = service(['L1', 'V', 'L2'], { L1: { semantic: 'unknown' }, L2: { semantic: 'unknown' } });
  api.set({ layers: { L1: { role: 'metal', zBottomUm: 5 }, L2: { role: 'metal', zBottomUm: 1 }, V: { lowerLayer: 'L1', upperLayer: 'L2' } } });
  assert.deepEqual(api.get().problems.map((item) => item.message), ['V goes from L1 up to L2, but L2 lies below']);
  // In a stack with heights of its own nothing moves by itself, and what no longer fits is said.
  const thicker = make({ layers: { MB: { thicknessUm: 1 } } });
  assert.deepEqual([spans(thicker).MC, thicker.problems.map((item) => item.layer)], [[2, 4], ['MC']]);
}
// ---- what a file leaves open, and a sheet resistance that does not follow ----
{
  const rough = STACK.map((entry) => ({ ...entry, approximate: true }));
  const metals = Object.fromEntries(['MA', 'MB', 'MC'].map((name, k) => [name, { thicknessUm: 0.5, zBottomUm: 1 + k, sheetResistanceOhmSq: 0.08 }]));
  const open = (edits) => missingWires(completeness(buildTechnology({ layers: rough, edits: mergeEdits({}, { layers: edits }) })).find((entry) => entry.plugin === 'RCprobe'));
  assert.deepEqual([open(metals), open({ ...metals, GP: { thicknessUm: 0.2, zBottomUm: 0.1, sheetResistanceOhmSq: 8 } })], [['GP'], []], 'the wires that are left, by name');
  const [before, thicker] = [0.5, 1].map((thicknessUm) => make({ layers: { MA: { thicknessUm, sheetResistanceOhmSq: 0.08 }, MB: { thicknessUm, conductivitySPerM: 4e7 } } }).layers);
  assert.deepEqual(heldSheets(before, thicker), [{ name: 'MA', sheet: 0.08, thickness: 1, scaled: 0.04 }], 'one that comes from a conductivity follows by itself');
  assert.deepEqual(heldSheets(before, before), []);
}
// ---- cuts that land on several layers ----
{
  const file = [layer('OD', 'active', 0, 0.1), layer('PO', 'poly', 0.1, 0.3), layer('CO', 'contact', 0.3, 0.6, { lowerLayer: 'PO', upperLayer: 'M1' }), layer('M1', 'metal', 0.6, 0.8), layer('V1', 'via', 0.8, 1.2, { lowerLayer: 'M1', upperLayer: 'M2' }), layer('MIM', 'metal', 0.9, 1), layer('M2', 'metal', 1.2, 1.5)];
  let saved = null;
  const service = (layers) => createTechService({ data: () => ({ library: 'S', layers }), index: () => null, layers: () => layers, dielectrics: () => [], substrate: () => null, storage: { get: () => saved, set: (key, value) => { saved = value ?? null; } }, emit() {} }).api;
  const api = service(file);
  const ends = (name, table = api.get()) => { const row = of(table, name); return [row.lowerLayer, row.lowerLayers, row.sources.lowerLayer]; };
  const cut = (name, lowerLayers, upperLayer, more = {}) => ({ layers: [name], properties: { kind: name === 'CO' ? 'contact' : 'via', semantic: name === 'CO' ? 'contact' : 'via', lowerLayers, upperLayer, resistancePerCutOhm: 5, ...more } });
  assert.deepEqual(ends('CO'), ['PO', undefined, 'profile']);
  const profile = { schemaVersion: 1, rules: [cut('CO', ['PO', 'OD', 'GONE'], 'M1'), cut('V1', ['MIM'], 'M2', { lowerLayer: 'M1' })] };
  api.import(profile);
  assert.deepEqual([ends('CO'), ends('V1')], [['PO', ['PO', 'OD'], 'user'], ['M1', ['M1', 'MIM'], 'user']], 'all of them, the first also by itself');
  assert.deepEqual(api.completeness()[0].results[0].checks.find((check) => check.what === 'Connected layers').layers, []);
  // Kept by an exported file, by the table saved as a profile, by other names, and for the picture and the tracing.
  const [exported, plain] = [api.export(), api.exportProfile()];
  const drawn = Object.fromEntries(describedLayers(file, api.get().layers, file).layers.map((entry) => [entry.name, entry]));
  assert.deepEqual([drawn.CO.lowerLayers, drawn.V1.lowerLayers], [['PO', 'OD'], ['M1', 'MIM']]);
  for (const document of [exported, { ...exported, edits: undefined }, plain]) { api.reset(); assert.equal(ends('CO')[1], undefined); api.import(document); assert.deepEqual([ends('CO')[1], ends('V1')[1]], [['PO', 'OD'], ['M1', 'MIM']]); }
  api.reset(); api.import(profile, { names: { GONE: 'PO' } }); assert.deepEqual(ends('CO')[1], ['PO', 'OD']);
  // One that is chosen is the only one; nothing chosen, those of the layout again.
  api.set({ layers: { CO: { lowerLayer: 'OD' } } }); assert.deepEqual(ends('CO'), ['OD', undefined, 'user']);
  api.set({ layers: { CO: { lowerLayers: ['PO', 'OD'] } } }); assert.deepEqual(ends('CO'), ['PO', ['PO', 'OD'], 'user']);
  api.set({ layers: { CO: { lowerLayer: null } } }); assert.deepEqual(ends('CO'), ['PO', undefined, 'profile']);
  assert.throws(() => api.set({ layers: { CO: { lowerLayers: 'PO' } } }), (error) => error.field === 'layers.CO.lowerLayers');
  assert.deepEqual(ends('CO', buildTechnology({ layers: file.map((entry) => (entry.name === 'CO' ? { ...entry, lowerLayer: undefined, lowerLayers: ['OD', 'PO'] } : entry)) })), [undefined, ['OD', 'PO'], 'profile'], 'a list of the layout');
}
// ---- layers under other names ----
{
  const service = (names) => createTechService({ data: () => ({ library: 'LIB' }), index: () => null, layers: () => names.map((name, k) => layer(name, /^V/.test(name) ? 'via' : 'metal', k, k + 0.5)), dielectrics: () => [], substrate: () => null, storage: { edits: null, get() { return this.edits; }, set(key, value) { this.edits = value ?? null; } }, emit() {} }).api;
  const profile = (...names) => ({ schemaVersion: 1, streamLayers: Object.fromEntries(names.map((name, k) => [`${k}/0`, { name, electrical: { sheetResistanceOhmSq: 0.1 + k }, ...(name === 'V5' ? { kind: 'via', lowerLayer: 'M5', upperLayer: 'M6' } : {}) }])) });
  const api = service(['METAL5', 'VIA56', 'METAL6', 'THICK']);
  // A file of the whole process: nothing to ask while each layer of the layout has its own.
  const asks = (file, ...drawn) => { const edits = { layers: Object.fromEntries(file.map((name) => [name, {}])) }; return namesAreOpen(edits, matchNames(edits, drawn.map(([name]) => name)), drawn.map(([name, role]) => ({ name, role }))); };
  const [m5, v5, m6] = [['METAL5', 'metal'], ['VIA56', 'via'], ['METAL6', 'metal']];
  assert.deepEqual([asks(['M1', 'M5', 'V5', 'M6', 'NWELL'], m5, v5, m6), asks(['M1', 'M5', 'M6'], m5, v5, m6), asks(['M5', 'M6', 'AP'], m5, m6, ['THICK', 'metal']), asks(['M5', 'AP'], m5, ['L9_D0', '']), asks(['QX'], ['OD', 'active'])],
    [false, false, true, true, false]);
  assert.deepEqual(api.match(profile('M5', 'V5', 'M6', 'AP')), { M5: 'METAL5', V5: 'VIA56', M6: 'METAL6', AP: '' });
  api.import(profile('M5', 'V5', 'M6', 'AP'), { names: { AP: 'THICK' } });
  assert.deepEqual([of(api.get(), 'METAL6').sheetResistanceOhmSq, of(api.get(), 'THICK').sheetResistanceOhmSq, of(api.get(), 'VIA56').lowerLayer], [2.1, 3.1, 'METAL5']);
  api.reset();
  assert.throws(() => api.import(profile('TOPA', 'TOPB')), /none of the 2 layers in the file \(TOPA, TOPB\) is in this layout \(METAL5/);
  assert.deepEqual(api.edits(), {}, 'a file that fits nothing leaves nothing behind');
}
assert.deepEqual(completeness(null), []);
assert.equal(profileFromTechnology(make({})).streamLayers['1/0'], undefined);
console.log('Technology stack tests passed: heights, dielectrics, roles, completeness, a stack from nothing');
