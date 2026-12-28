// api.tech (public/src/tech-model.js, viewer/tech.js) in node: the generated table and the origin of each value,
// edits and their persistence per technology, import/export, defaults, validation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LIMIT_ASSUMPTIONS, buildTechnology, editsFromDocument, estimateLimits, mergeEdits, thickRule } from '../../public/src/tech-model.js';
import { createTechService } from '../../public/src/viewer/tech.js';

const layer = (name, semantic, zBottomUm, thicknessUm, electrical = {}, extra = {}) => ({ name, semantic, zBottomUm, zTopUm: zBottomUm + thicknessUm, thicknessUm, approximate: false, visible: true, electrical, ...extra });
const STACK = [
  layer('WELL', 'other', 0, 0.1),
  layer('GP', 'poly', 0, 0.2),
  layer('CT', 'contact', 0.2, 0.3),
  layer('MA', 'metal', 0.5, 0.2),
  layer('VA', 'via', 0.7, 0.4, { cutSizeUm: [0.2, 0.2] }, { lowerLayer: 'MA', upperLayer: 'MB' }),
  layer('MB', 'metal', 1.1, 2, { material: 'aluminum', limits: { jAvgMaPerUm2: 4, jRmsMaPerUm2: -1 } }),
  layer('VB', 'via', 3.1, 0.5, { resistancePerCutOhm: 0.7, iMaxMaPerCut: 0.4 }, { upperLayer: 'RDL1' }),
  layer('RDL1', 'metal', 3.6, 1.5, { sheetResistanceOhmSq: 0.02, jMaxMaPerUm: 9 }),
];
const lineLimits = (line, assumptions) => { const { avg, rms, peak } = estimateLimits(line, assumptions); return { jAvgMaPerUm2: avg, jRmsMaPerUm2: rms, jPeakMaPerUm2: peak }; };
const by = (table, name) => table.layers.find((entry) => entry.name === name);

// ---- generated table --------------------------------------------------------------------------------------
{
  const table = buildTechnology({ layers: STACK, drawnCutUm: (name) => (name === 'CT' ? [0.1, 0.1] : null) });
  assert.equal(table.schema, 'vl3d.tech.v1');
  assert.equal(table.source, 'profile');
  assert.deepEqual([table.thickThresholdUm, table.thickThresholdSource, table.routingThicknessUm], [0.5, 'derived', 0.2], '2.5 x the routing metal');
  assert.deepEqual(table.layers.map((entry) => entry.name), STACK.map((entry) => entry.name), 'stack order is kept');
  const ma = by(table, 'MA');
  assert.deepEqual([ma.role, ma.material, ma.materialSource, ma.thickClass, ma.conductivitySPerM, ma.sources.conductivitySPerM], ['metal', 'Cu', 'assumed', 'thin', 5.8e7, 'assumed']);
  assert.deepEqual(ma.limits, lineLimits({ material: 'Cu', thicknessUm: 0.2, heightUm: 0.5 }));
  assert.equal(ma.limitsSource, 'default');
  assert.ok(Math.abs(ma.sheetResistanceOhmSq - 1 / (5.8e7 * 0.2e-6)) < 1e-6);
  const mb = by(table, 'MB');
  assert.deepEqual([mb.material, mb.materialSource, mb.thickClass], ['Al', 'profile', 'thick']);
  assert.deepEqual([mb.limits.jAvgMaPerUm2, mb.sources.jAvgMaPerUm2], [4, 'profile']);
  assert.deepEqual([mb.limits.jRmsMaPerUm2, mb.sources.jRmsMaPerUm2], [estimateLimits({ material: 'Al', thicknessUm: 2, heightUm: 1.1 }).rms, 'default'], 'an invalid profile value falls back, field by field');
  assert.equal(mb.limitsSource, 'profile');
  const rdl = by(table, 'RDL1');
  assert.deepEqual([rdl.material, rdl.materialSource], ['Al', 'assumed'], 'aluminium-looking name, still only assumed');
  assert.deepEqual([rdl.sheetResistanceOhmSq, rdl.sources.sheetResistanceOhmSq, rdl.sources.conductivitySPerM], [0.02, 'profile', 'derived']);
  assert.ok(Math.abs(rdl.conductivitySPerM - 1 / (0.02 * 1.5e-6)) / rdl.conductivitySPerM < 1e-5);
  assert.equal(rdl.limits.jAvgMaPerUm2, 6, 'the older per-width limit is divided by the thickness');
  const va = by(table, 'VA');
  assert.deepEqual([va.material, va.resistancePerCutOhm, va.sources.resistancePerCutOhm, va.thickClass], ['W', 2, 'default', null]);
  assert.equal(va.limits.iAvgMaPerCut, 0.2, 'average density of the aluminium above x cut area');
  assert.ok(Math.abs(va.limits.iRmsMaPerCut - 0.04 * estimateLimits({ material: 'W', metal: 'Al', cut: true, thicknessUm: 0.4, heightUm: 0.7 }).rms) < 1e-8);
  const vb = by(table, 'VB');
  assert.deepEqual([vb.resistancePerCutOhm, vb.limits], [0.7, { iAvgMaPerCut: 0.4 }], 'no cut size: only what the profile gives');
  const ct = by(table, 'CT');
  assert.deepEqual([ct.cutSizeUm, ct.sources.cutSizeUm, ct.limits.iAvgMaPerCut, ct.resistancePerCutOhm], [[0.1, 0.1], 'layout', 0.1, 20]);
  const gp = by(table, 'GP');
  assert.deepEqual([gp.material, gp.sheetResistanceOhmSq, gp.sources.sheetResistanceOhmSq, gp.limits], ['poly', 10, 'assumed', {}]);
  assert.deepEqual([by(table, 'WELL').role, by(table, 'WELL').material], ['other', null]);
  assert.equal(buildTechnology({ layers: [STACK[3]] }).source, 'default');
}

// ---- edits --------------------------------------------------------------------------------------------------
{
  let edits = mergeEdits({}, { layers: { ma: { material: 'aluminium', limits: { jAvgMaPerUm2: 3 } }, MB: { thickClass: 'thin', conductivitySPerM: 3e7 } } });
  let table = buildTechnology({ layers: STACK, edits });
  assert.equal(table.source, 'mixed');
  assert.deepEqual([by(table, 'MA').material, by(table, 'MA').materialSource, by(table, 'MA').conductivitySPerM], ['Al', 'user', 3.5e7]);
  assert.deepEqual([by(table, 'MA').limits.jAvgMaPerUm2, by(table, 'MA').limitsSource, by(table, 'MA').sources.jRmsMaPerUm2], [3, 'user', 'default']);
  assert.equal(by(table, 'MA').limits.jRmsMaPerUm2, estimateLimits({ material: 'Al', thicknessUm: 0.2, heightUm: 0.5 }).rms, 'defaults follow the material');
  assert.deepEqual([by(table, 'MB').thickClass, by(table, 'MB').sources.thickClass, by(table, 'MB').sources.sheetResistanceOhmSq], ['thin', 'user', 'derived']);
  assert.equal(buildTechnology({ layers: [STACK[3]], edits }).source, 'user');
  edits = mergeEdits(edits, { layers: [{ name: 'MB', sheetResistanceOhmSq: 0.05 }] });
  assert.deepEqual(edits.layers.MB, { thickClass: 'thin', sheetResistanceOhmSq: 0.05 }, 'sheet resistance replaces an earlier conductivity');
  edits = mergeEdits(edits, { layers: { MA: { material: null, limits: { jAvgMaPerUm2: null } }, MB: null }, thickThresholdUm: 0.15 });
  assert.deepEqual(edits, { thickThresholdUm: 0.15 }, 'null undoes an edit');
  table = buildTechnology({ layers: STACK, edits });
  assert.equal(by(table, 'MA').thickClass, 'thick');
  for (const [patch, field] of [
    [{ layers: { MA: { limits: { jAvgMaPerUm2: -2 } } } }, 'layers.MA.limits.jAvgMaPerUm2'],
    [{ layers: { MA: { limits: { jMax: 2 } } } }, 'layers.MA.limits.jMax'],
    [{ layers: { MA: { material: 'unobtainium' } } }, 'layers.MA.material'],
    [{ layers: { MA: { thickClass: 'medium' } } }, 'layers.MA.thickClass'],
    [{ layers: { MA: { zTopUm: 3 } } }, 'layers.MA.zTopUm'],
    [{ layers: { MA: { conductivitySPerM: 'high' } } }, 'layers.MA.conductivitySPerM'],
    [{ thickThresholdUm: 0 }, 'thickThresholdUm'], [{ assumptions: { temperatureRiseK: 0 } }, 'assumptions.temperatureRiseK'], [{ assumptions: { wind: 1 } }, 'assumptions.wind'], [{ colour: 1 }, 'colour'], [{ layers: [{ material: 'Cu' }] }, 'layers[0].name'],
  ]) assert.throws(() => mergeEdits({}, patch), (error) => error.code === 'VL3D-E2026' && error.field === field, field);
}

// ---- service: persistence per technology, events, import/export -----------------------------------------------
{
  const store = new Map();
  const events = [];
  const make = (data, layers = STACK) => createTechService({
    data: () => data, index: () => null, layers: () => layers, dielectrics: () => [], substrate: () => null, subscribe: () => () => {},
    storage: { get: (key) => (store.has(key) ? JSON.parse(store.get(key)) : null), set: (key, value) => (value === undefined ? store.delete(key) : store.set(key, JSON.stringify(value))) },
    emit: (type, payload) => events.push([type, payload]),
  }).api;
  assert.equal(make(null).get(), null);
  assert.equal(make(null).export(), null);
  assert.throws(() => make(null).set({}), /Open a layout/);
  const first = make({ library: 'LIB', cell: 'A', technology: { profile: 'proc-x' } });
  assert.ok(first.get() === first.get() && Object.isFrozen(first.get().layers[0]), 'cached and read-only');
  assert.equal(first.get().technologyId, 'profile:proc-x');
  const after = first.set({ layers: { MA: { limits: { jAvgMaPerUm2: 2.5 } } } });
  assert.equal(by(after, 'MA').limits.jAvgMaPerUm2, 2.5);
  assert.deepEqual(events, [['tech:changed', { technologyId: 'profile:proc-x', source: 'user' }]]);
  assert.throws(() => first.set({ layers: { MA: { limits: { jAvgMaPerUm2: 0 } } } }), /positive/);
  assert.equal(events.length, 1, 'a rejected patch changes nothing');
  assert.equal(by(make({ library: 'OTHER', cell: 'B', technology: { profile: 'proc-x' } }).get(), 'MA').limits.jAvgMaPerUm2, 2.5, 'same technology, other cell');
  const generic = make({ library: 'LIB', cell: 'A', technology: { profileId: 'generic' } });
  assert.equal(generic.get().technologyId, 'library:LIB');
  assert.equal(by(generic.get(), 'MA').limitsSource, 'default');
  // Export is what a backend gets; importing it elsewhere reproduces the edits, not the placeholders.
  const exported = first.export();
  assert.equal(exported.schema, 'vl3d.tech.v1');
  assert.deepEqual(exported.edits, { layers: { MA: { limits: { jAvgMaPerUm2: 2.5 } } } });
  generic.import(JSON.parse(JSON.stringify(exported)));
  assert.deepEqual(generic.edits(), exported.edits);
  const { edits: omitted, ...withoutEdits } = exported;
  assert.deepEqual(editsFromDocument(withoutEdits).layers.MA, omitted.layers.MA, 'without edits: only values that are not generic');
  assert.deepEqual(editsFromDocument({ schema: 'vl3d.tech.v1', layers: [{ name: 'M9', material: 'Al', limits: { jAvgMaPerUm2: 1 } }] }),
    { layers: { M9: { material: 'Al', limits: { jAvgMaPerUm2: 1 } } } }, 'a hand-written table');
  assert.throws(() => generic.import({ layers: [] }), (error) => error.field === 'schema');
  assert.equal(by(first.reset('MA'), 'MA').limitsSource, 'default');
  generic.reset();
  assert.equal(store.size, 0, 'nothing stays stored after a reset');
  const defaults = first.defaults();
  assert.match(defaults.note, /estimate.*not process rules/i);
  assert.deepEqual(defaults.assumptions, LIMIT_ASSUMPTIONS);
  for (const material of ['Cu', 'Al', 'Au', 'W']) for (const value of Object.values(defaults.limits({ material, thicknessUm: 1, heightUm: 3 }))) assert.ok(value > 0);
}
// ---- after a reload the table goes on, unless something it is made from changed ----
{
  let data = { library: 'LIB' };
  const service = createTechService({ data: () => data, index: () => ({ shapesByScopeLayer: new Map([['TOP|CT', [{ bbox: { min: [0, 0], max: [data.cut || 0.1, 0.1] } }]]]) }), layers: () => STACK, dielectrics: () => [], substrate: () => null, storage: { get: () => null, set() {} }, emit() {} });
  const reload = (layers, parts = {}, more = {}) => { const before = service.api.get(); service.clear(); data = { library: 'LIB', ...more }; service.load(layers && { boxes: layers.map((name) => ({ layer: name })), parts: { stack: false, ...parts } }); return service.api.get() === before; };
  assert.equal(reload(['MA', 'GP']), true); assert.equal(reload(['MA'], { stack: true }), false); assert.equal(reload(null), false, 'another layout');
  assert.equal(reload(['MA', 'CT'], {}, { cut: 0.05 }), false); assert.deepEqual(by(service.api.get(), 'CT').cutSizeUm, [0.05, 0.1], 'the drawn cut is measured again');
}

// ---- estimated limits --------------------------------------------------------------------------------------------
{
  // The Iprobe backend tests itself against the same numbers.
  const shared = JSON.parse(readFileSync(new URL('../fixtures/limit-estimates.json', import.meta.url), 'utf8'));
  for (const { name: stackName, substrate, layers, cases } of shared.stacks) {
    const stack = layers.map(({ name, kind, zBottomUm, zTopUm, lowerLayer, upperLayer, ...electrical }) => layer(name, kind, zBottomUm, zTopUm - zBottomUm, electrical, { lowerLayer, upperLayer }));
    for (const { name, assumptions, limits } of cases) {
      const table = buildTechnology({ layers: stack, substrate, edits: mergeEdits({}, { assumptions }) });
      for (const [layerName, { material, ...expected }] of Object.entries(limits)) {
        const got = by(table, layerName);
        assert.equal(got.material, material, `${stackName} ${layerName}`);
        assert.equal(got.materialSource, layers.find((entry) => entry.name === layerName).material ? 'profile' : 'assumed');
        assert.deepEqual(Object.keys(got.limits), Object.keys(expected), layerName);
        for (const [key, value] of Object.entries(expected)) assert.ok(Math.abs(got.limits[key] / value - 1) < 1e-6, `${stackName} ${name} ${layerName} ${key}: ${got.limits[key]} is not ${value}`);
      }
    }
  }
  // By hand: 3 um of copper, 6 um above the substrate, 10 K over 105 C.
  const resistivity = (1 / 5.8e7) * (1 + 0.0039 * 95);
  const line = { material: 'Cu', thicknessUm: 3, heightUm: 6 };
  assert.ok(Math.abs(estimateLimits(line).rms / (Math.sqrt(10 * 1.1 * (1 / 6e-6 + 0.88 / 10e-6) / (resistivity * 3e-6)) / 1e9) - 1) < 5e-3);
  assert.ok(estimateLimits({ ...line, heightUm: 3 }).rms > estimateLimits(line).rms && estimateLimits({ ...line, thicknessUm: 1 }).rms > estimateLimits(line).rms);
  assert.ok(estimateLimits({ ...line, material: 'Al' }).rms < estimateLimits(line).rms);
  assert.deepEqual(estimateLimits({ material: 'Cu', thicknessUm: 0, heightUm: 1 }), { avg: 10 }, 'no thickness: nothing to heat');
  // Assumptions are edits: the estimate follows, typed and profile values stay.
  const typed = mergeEdits({}, { layers: { MA: { limits: { jRmsMaPerUm2: 7 } } }, assumptions: { temperatureRiseK: 5 } });
  const before = buildTechnology({ layers: STACK }); const after = buildTechnology({ layers: STACK, edits: typed });
  assert.deepEqual([after.assumptions.temperatureRiseK, after.assumptionSources.temperatureRiseK, after.assumptionSources.pulseNs], [5, 'user', 'default']);
  assert.equal(by(after, 'MA').limits.jRmsMaPerUm2, 7);
  assert.equal(by(after, 'MB').limits.jAvgMaPerUm2, 4);
  assert.ok(by(after, 'MB').limits.jRmsMaPerUm2 < 0.72 * by(before, 'MB').limits.jRmsMaPerUm2);
  assert.deepEqual(mergeEdits(typed, { assumptions: { temperatureRiseK: null } }).assumptions, undefined, 'null undoes it');
  assert.deepEqual(editsFromDocument(JSON.parse(JSON.stringify(after))).assumptions, { temperatureRiseK: 5 }, 'an exported table without edits');
  // No material given: the metals of a stack are judged together, and copper wins when in doubt.
  const guess = (...metals) => buildTechnology({ layers: metals.map(([name, t, electrical], k) => layer(name, 'metal', 1 + 5 * k, t, electrical)) }).layers.map((entry) => entry.material).join();
  assert.equal(guess(['MX', 1, { conductivitySPerM: 3.4e7 }]), 'Al');
  assert.equal(guess(['MX', 0.2, { conductivitySPerM: 3.4e7 }], ['MY', 0.2, { sheetResistanceOhmSq: 0.14 }]), 'Cu,Cu', 'only thin lines: the size effect explains it');
  assert.equal(guess(['MX', 0.5, { conductivitySPerM: 3.4e7, rhoVsWidth: [[0.1, 0.029], [5, 0.0215]] }]), 'Cu', 'its wide lines conduct like copper');
  assert.equal(guess(['MX', 0.5, { rhoVsWidth: [[0.1, 3.2e-8], [5, 2.9e-8]] }]), 'Al', 'ohm m');
  assert.equal(guess(['MX', 0.5, {}], ['AP', 1.5, { conductivitySPerM: 3.1e7 }]), 'Cu,Al', 'a pad layer says nothing about the wiring');
  assert.equal(guess(['MX', 0.5, { conductivitySPerM: 3.4e7 }], ['MY', 3, { material: 'Cu' }]), 'Cu,Cu');
}

// ---- thickness --------------------------------------------------------------------------------------------------
{
  const rough = STACK.map((entry) => ({ ...entry, approximate: true }));
  const before = buildTechnology({ layers: rough, dielectrics: [{ zBottomUm: 0, zTopUm: 0.5, epsilonR: 4 }, { zBottomUm: 0.7, zTopUm: 6, epsilonR: 4 }] });
  assert.deepEqual([by(before, 'MA').sources.thicknessUm, by(before, 'WELL').sources.thicknessUm], ['assumed', undefined], 'a drawing height is no layer data');
  assert.equal(by(buildTechnology({ layers: STACK }), 'MA').sources.thicknessUm, 'profile');
  const edits = mergeEdits({}, { layers: { MA: { thicknessUm: 1.2 }, MB: { thicknessUm: 1 }, WELL: { thicknessUm: 5 } } });
  const after = buildTechnology({ layers: rough, edits, dielectrics: [{ zBottomUm: 0, zTopUm: 0.5, epsilonR: 4 }, { zBottomUm: 0.7, zTopUm: 6, epsilonR: 4 }] });
  const span = (name) => [by(after, name).zBottomUm, by(after, name).zTopUm, by(after, name).thicknessUm];
  assert.deepEqual([span('GP'), span('MA'), span('VA'), span('MB'), span('RDL1')], [[0, 0.2, 0.2], [0.5, 1.7, 1.2], [1.7, 2.1, 0.4], [2.1, 3.1, 1], [3.6, 5.1, 1.5]], 'layers above move along, gaps stay');
  assert.deepEqual(after.dielectrics.map((entry) => [entry.zBottomUm, entry.zTopUm]), [[0, 0.5], [1.7, 6]]);
  const ma = by(after, 'MA');
  assert.deepEqual([ma.thickClass, ma.approximate, ma.sources.thicknessUm, by(after, 'VA').approximate], ['thin', false, 'user', true], 'the class is judged on the edited stack');
  assert.ok(Math.abs(ma.sheetResistanceOhmSq - 1 / (5.8e7 * 1.2e-6)) < 1e-6, 'sheet resistance follows');
  assert.deepEqual(by(buildTechnology({ layers: rough, edits: mergeEdits(edits, { layers: { MA: { thicknessUm: null } } }) }), 'MA').thicknessUm, 0.2, 'null undoes it');
  assert.throws(() => mergeEdits({}, { layers: { MA: { thicknessUm: 0 } } }), /positive/);
  assert.deepEqual(rough[3].zTopUm, 0.7, 'the drawing stack is untouched');
}

// ---- a layer profile as the source -----------------------------------------------------------------------------------
{
  const edits = editsFromDocument({ schemaVersion: 1, id: 'fictional', rules: [{ layers: ['MA', 'M*'], properties: { thicknessUm: 0.35 } }, { layers: ['MB'], properties: { thicknessUm: 9, approximate: true } }],
    streamLayers: { '1/0': { name: 'MB', zBottomUm: 1, zTopUm: 3, electrical: { material: 'Al', limits: { jAvgMaPerUm2: 4 } } }, '2/0': { name: 'VA', cutSizeUm: [0.3, 0.3], resistancePerCutOhm: 1.5 } } });
  assert.deepEqual(edits.layers, { MA: { thicknessUm: 0.35 }, MB: { material: 'Al', limits: { jAvgMaPerUm2: 4 } }, VA: { resistancePerCutOhm: 1.5, cutSizeUm: [0.3, 0.3] } }, 'approximate thicknesses are not taken');
  assert.throws(() => editsFromDocument({ schemaVersion: 1, rules: [] }), /names no layers/);
  assert.throws(() => editsFromDocument({ schemaVersion: 1, streamLayers: { '1/0': { name: 'M1', thicknessUm: 1, approximate: true } } }), /only approximate/);
}

// ---- what counts as thick ------------------------------------------------------------------------------------------------
for (const [metals, threshold, thick] of [
  [[0.18, 0.22, 0.22, 0.22, 0.9, 3.4], 0.55, [0.9, 3.4]],       // the metal below the top is thick, too
  [[0.09, 0.1, 0.1, 0.2, 0.2, 0.8, 1.4, 3.3], 0.5, [0.8, 1.4, 3.3]],
  [[0.35, 0.5, 0.5, 0.5, 2.0], 1.25, [2.0]],
  [[0.8, 0.8, 3], 2, [3]],
  [[3], 2, [3]],                                                // one metal: judged by itself
  [[], 1, []],
]) {
  const rule = thickRule(metals);
  assert.deepEqual([rule.thresholdUm, metals.filter((t) => t >= rule.thresholdUm)], [threshold, thick], metals.join());
}
{
  const set = buildTechnology({ layers: STACK, edits: { thickThresholdUm: 3 } });
  assert.deepEqual([set.thickThresholdUm, set.thickThresholdSource, by(set, 'MB').thickClass], [3, 'user', 'thin']);
  assert.deepEqual(editsFromDocument({ schema: 'vl3d.tech.v1', thickThresholdUm: 0.5, thickThresholdSource: 'derived', layers: [] }), {}, 'an automatic threshold is not an edit');
}

console.log('Technology tests passed: generated table, origins, edits, persistence, import/export, validation');
