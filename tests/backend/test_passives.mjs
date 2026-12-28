// api.passives (public/src/viewer/passives.js) in node: names, windings, taps and shields, the user's list and
// its persistence, and containing() without a pass over the layout.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLayoutIndex } from '../../public/src/model.js';
import {
  DEFAULT_PATTERNS, kindOfNames, matchName, moduleIndexOf, nameTokens, normalizePatterns, packShields, parsePatterns, passiveModuleOf, passiveModules, unpackShields,
} from '../../public/src/passives-model.js';
import { createPassivesService } from '../../public/src/viewer/passives.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const example = (name) => JSON.parse(readFileSync(join(root, ['octagon-inductor', 'twin-coils', 'hierarchy-demo'].includes(name) ? 'examples' : 'tests/fixtures', `${name}.json`), 'utf8'));

// ---- names ------------------------------------------------------------------------------------------------
{
  assert.deepEqual(nameTokens('IND_TANK2'), ['ind', 'tank', '2']);
  assert.deepEqual(nameTokens('XFMRCore'), ['xfmr', 'core']);
  assert.deepEqual(nameTokens('octagonalInductor'), ['octagonal', 'inductor']);
  const table = normalizePatterns(null);
  assert.deepEqual(table.words, [...DEFAULT_PATTERNS.words]);
  for (const name of ['inductor', 'IND_TANK', 'ind_tail3', 'SpiralInd', 'COIL_A', 'Stacked_Transformer', 'xfmer', 'BALUN2', 'Passive_TOP', 'L_TANK', 'coplanar_transformer']) {
    assert.ok(matchName(name, table), `${name} should match`);
  }
  for (const name of ['index_reg', 'BIND_CELL', 'windmill', 'window', 'kind', 'Indicator', 'COILS', 'seal_ring', 'mos', '']) {
    assert.equal(matchName(name, table), null, `${name} must not match`);
  }
  assert.equal(kindOfNames(['RF_XFMR_1'], table), 'transformer');
  assert.equal(kindOfNames(['L_TANK'], table), 'inductor');
  const custom = parsePatterns('coil LX_* !COIL_TEST*\ntransformer: trafo');
  assert.deepEqual(custom, { words: ['coil', 'LX_*'], exclude: ['COIL_TEST*'], transformer: ['trafo'] });
  assert.ok(matchName('lx_main', custom) && !matchName('COIL_TEST2', custom) && matchName('my_coil', custom));
  assert.deepEqual(normalizePatterns({ words: 'a, b' }).words, ['a', 'b'], 'text lists are accepted');
}

// ---- service harness ----------------------------------------------------------------------------------------
function harness(data, { key = data.cell, store = new Map(), extras = null } = {}) {
  const index = buildLayoutIndex(data);
  const events = [];
  const calls = { layers: 0, pins: 0 };
  const host = {
    data, index,
    service: null,
  };
  host.service = createPassivesService({
    layoutKey: () => key, data: () => host.data, index: () => host.index,
    layers: () => { calls.layers += 1; return data.layers.map((layer) => ({ ...layer, thicknessUm: layer.thicknessUm ?? layer.thickness })); },
    pins: () => { calls.pins += 1; return host.index.pins.map((pin) => ({ name: pin.terminal || pin.name, netKey: pin.netKey, hierPath: pin.hierPath, layer: pin.layer, bbox: pin.bbox })); },
    extras: () => extras,
    storage: { get: (name) => (store.has(name) ? JSON.parse(store.get(name)) : null), set: (name, value) => (value === undefined ? store.delete(name) : store.set(name, JSON.stringify(value))) },
    emit: (type, payload) => events.push([type, payload]),
  });
  return Object.assign(host, { passives: host.service.api, events, calls, store });
}
const names = (ports) => ports.map((port) => port.name).sort().join();

// ---- windings, ports, taps, shields --------------------------------------------------------------------------
{
  // The whole layout is one inductor (top cell name); its guard ring is a shield.
  const h = harness(example('octagon-inductor'));
  assert.equal(h.service.active, false, 'nothing is set up before the first call');
  assert.deepEqual(h.calls, { layers: 0, pins: 0 });
  const [coil, ...others] = await h.passives.list();
  assert.equal(others.length, 0);
  assert.deepEqual([coil.id, coil.kind, coil.source, coil.hierPath], ['OCT_IND', 'inductor', 'name', 'OCT_IND']);
  assert.equal(coil.windings.length, 1);
  assert.equal(coil.windings[0].shapeIndices.length, 6);
  assert.equal(names(coil.windings[0].ports), 'P1,P2');
  assert.equal(coil.windings[0].portsGuessed, false);
  const p1 = coil.windings[0].ports.find((port) => port.name === 'P1');
  assert.deepEqual(p1.pin, { name: 'P1', hierPath: 'OCT_IND/SPIRAL' });
  assert.ok(Number.isFinite(p1.at.x) && Number.isFinite(p1.at.y) && p1.layer);
  assert.deepEqual(coil.shields.map((shield) => shield.role), ['shield']);
  assert.deepEqual(new Set(coil.shapeIndices), new Set([...coil.windings[0].shapeIndices, ...coil.shields[0].shapeIndices]));
  assert.ok(coil.zUm[1] > coil.zUm[0] && coil.bbox.max[0] > coil.bbox.min[0]);
}
{
  const list = await harness(example('twin-coils')).passives.list();
  assert.deepEqual(list.map((passive) => passive.id).sort(), ['TWIN_COILS/COIL_A', 'TWIN_COILS/COIL_B'], 'the look-alike NEIGHBOURS module is not one');
  assert.deepEqual(list.map((passive) => names(passive.windings[0].ports)).sort(), ['A1,A2', 'B1,B2']);
}
{
  const [xf, ...rest] = await harness(example('stacked-transformer')).passives.list();
  assert.equal(rest.length, 0);
  assert.deepEqual([xf.id, xf.kind, xf.source], ['RF_DEMO/XF', 'transformer', 'device']);
  assert.deepEqual(xf.windings.map((winding) => names(winding.ports)).sort(), ['P1,P2', 'S1,S2']);
}
{
  const [coil] = await harness(example('inductor-long-leads')).passives.list();
  assert.equal(names(coil.windings[0].ports), 'P1,P2');
  assert.equal(coil.windings[0].shapeIndices.length, 8, 'the leads belong to the winding');
}
{
  const h = harness(example('coil-in-circuit'));
  const list = await h.passives.list();
  assert.deepEqual(list.map((passive) => passive.id), ['RX_DEMO/TANK0']);
  assert.equal(names(list[0].windings[0].ports), 'N,P');
  assert.equal(names(list[0].windings[0].taps), 'VDD');
  const roles = list[0].shields.map((shield) => shield.role);
  assert.equal(roles.filter((role) => role === 'single-pin').length, 1);
  assert.equal(roles.filter((role) => role === 'shield').length, 16);
  assert.deepEqual(unpackShields(packShields(list[0].shields)), list[0].shields, 'shields survive the worker transfer');
}
{
  // No pins at all: the conductor on the module's thickest metal is the winding, its ports guessed.
  const [coil] = await harness({ ...example('coil-in-circuit'), pins: [] }).passives.list();
  assert.equal(coil.windings.length, 1);
  assert.equal(coil.windings[0].portsGuessed, true);
  assert.equal(coil.windings[0].ports.length, 2);
  assert.ok(coil.windings[0].ports.every((port) => !port.pin) && coil.windings[0].layers.includes('M6'));
}
assert.deepEqual(await harness(example('hierarchy-demo')).passives.list(), [], 'nothing named like a passive');

// ---- containing(): from the shape's own path, no pass over the layout --------------------------------------------
{
  const h = harness(example('coil-in-circuit'));
  let reads = 0;
  const shapes = h.data.shapes;
  h.data = { ...h.data, shapes: new Proxy(shapes, { get(target, name, receiver) { if (/^\d+$/.test(String(name))) reads += 1; return Reflect.get(target, name, receiver); } }) };
  let scans = 0;
  h.index = { ...h.index, shapesByScopeLayer: new Proxy(h.index.shapesByScopeLayer, { get(target, name) { if (name === Symbol.iterator) scans += 1; const value = target[name]; return typeof value === 'function' ? value.bind(target) : value; } }) };
  const outside = shapes.findIndex((shape) => shape.layer === 'M6' && !shape.hierPath.startsWith('RX_DEMO/TANK0'));
  assert.ok(outside >= 0);
  assert.equal(await h.passives.containing(outside), null);
  assert.equal(reads, 1, 'a miss reads the asked shape only');
  assert.equal(scans, 0, 'a miss does not walk the shape index');
  assert.equal(h.calls.pins, 0);
  const inside = shapes.findIndex((shape) => shape.layer === 'M6' && shape.hierPath.startsWith('RX_DEMO/TANK0'));
  const hit = await h.passives.containing(inside);
  assert.equal(hit.id, 'RX_DEMO/TANK0');
  assert.ok(hit.shapeIndices.includes(inside));
  for (const bad of [-1, 1e9, 1.5, null]) assert.equal(await h.passives.containing(bad), null);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.passives.containing(inside, { signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(h.passives.list({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(h.passives.moduleOf('RX_DEMO/TANK0/ANY'), { id: 'RX_DEMO/TANK0', hierPath: 'RX_DEMO/TANK0', kind: 'inductor', source: 'name', matched: 'tank' });
}
{
  // Every shape: containing() agrees with list().
  for (const name of ['octagon-inductor', 'twin-coils', 'stacked-transformer', 'coil-in-circuit']) {
    const h = harness(example(name));
    const list = await h.passives.list();
    for (let i = 0; i < h.data.shapes.length; i += 1) {
      const expected = list.find((passive) => passive.shapeIndices.includes(i))?.id ?? null;
      assert.equal((await h.passives.containing(i))?.id ?? null, expected, `${name} shape ${i}`);
    }
  }
}
{
  // The one-path rule equals the whole-layout match, also with user entries.
  const { instances, cell, deviceScopes, shapes } = example('twin-coils');
  const user = [{ type: 'exclude', hierPath: 'TWIN_COILS/COIL_B' }, { type: 'module', hierPath: 'TWIN_COILS/NEIGHBOURS', kind: 'inductor' }];
  const byPath = new Map(instances.map((instance) => [instance.hierPath, instance]));
  const all = passiveModules({ instances, deviceScopes, topCell: cell, user });
  assert.deepEqual(all.map((m) => [m.hierPath, m.source]).sort(), [['TWIN_COILS/COIL_A', 'name'], ['TWIN_COILS/NEIGHBOURS', 'user']]);
  const position = new Map(all.map((m, k) => [m.hierPath, k]));
  for (const path of new Set(shapes.map((shape) => shape.hierPath))) {
    const one = passiveModuleOf(path, { instanceAt: (p) => byPath.get(p) || null, deviceScopes, topCell: cell, user });
    assert.equal(one?.hierPath, all[moduleIndexOf(path, position)]?.hierPath, path);
  }
}

// ---- the user's list and word table, persisted per layout -----------------------------------------------------------
{
  const store = new Map();
  const h = harness(example('twin-coils'), { store });
  assert.equal(h.passives.remove('TWIN_COILS/COIL_B'), true);
  assert.deepEqual((await h.passives.list()).map((passive) => passive.id), ['TWIN_COILS/COIL_A']);
  assert.equal(h.passives.add('TWIN_COILS/NEIGHBOURS', 'transformer'), 'TWIN_COILS/NEIGHBOURS');
  assert.equal(h.events.length, 2);
  assert.deepEqual(h.events[0], ['passives:changed', { reason: 'user', layout: 'TWIN_COILS' }]);
  assert.throws(() => h.passives.add('TWIN_COILS/NOPE', 'inductor'), /no module/);
  assert.throws(() => h.passives.add('TWIN_COILS/COIL_A', 'capacitor'), /kind must be/);
  assert.throws(() => h.passives.add([], 'inductor'), /metal/);
  assert.equal(h.passives.remove('no such id'), false);
  // A new session on the same layout sees the same list; another layout does not.
  const again = harness(example('twin-coils'), { store });
  assert.deepEqual((await again.passives.list()).map((passive) => [passive.id, passive.kind, passive.source]),
    [['TWIN_COILS/NEIGHBOURS', 'transformer', 'user'], ['TWIN_COILS/COIL_A', 'inductor', 'name']]);
  assert.equal(harness(example('coil-in-circuit'), { store }).passives.user().length, 0);
  assert.equal(again.passives.remove('exclude:TWIN_COILS/COIL_B'), true, 'an exclusion can be lifted');
  assert.ok((await again.passives.list()).some((passive) => passive.id === 'TWIN_COILS/COIL_B'));
  // Changing the kind and then unmarking leaves the module unmarked although its name matches.
  again.passives.add('TWIN_COILS/COIL_A', 'transformer');
  again.passives.remove('TWIN_COILS/COIL_A');
  assert.equal(again.passives.moduleOf('TWIN_COILS/COIL_A'), null);
}
{
  // The top cell itself: unmark, then its sub-modules match on their own.
  const h = harness(example('octagon-inductor'));
  h.passives.remove('OCT_IND');
  assert.ok((await h.passives.list()).every((passive) => passive.id !== 'OCT_IND'));
  assert.equal(h.passives.user()[0].hierPath, 'OCT_IND');
  h.passives.add('OCT_IND', 'inductor');
  assert.deepEqual((await h.passives.list()).map((passive) => [passive.id, passive.source]), [['OCT_IND', 'user']]);
}
{
  // Marked shapes: one winding, found again when the file is renumbered, reported as stale when one changed.
  const store = new Map();
  const data = example('octagon-inductor');
  const h = harness(data, { store });
  const metal = (await h.passives.list())[0].windings[0].shapeIndices;
  h.passives.remove('OCT_IND');
  h.passives.setPatterns({ words: ['nothing_like_this'] });
  const id = h.passives.add(metal, 'inductor', { label: 'Net OUT' });
  const [record] = await h.passives.list();
  assert.deepEqual([record.id, record.label, record.source, names(record.windings[0].ports)], [id, 'Net OUT', 'user', 'P1,P2']);
  assert.equal((await h.passives.containing(metal[0])).id, id);
  const changed = harness({ ...data, shapes: [...data.shapes].reverse() }, { store });
  assert.equal(changed.passives.user().find((item) => item.id === id).stale, undefined);
  const [again] = await changed.passives.list();
  assert.deepEqual([again.id, names(again.windings[0].ports)], [id, 'P1,P2']);
  assert.deepEqual(again.shapeIndices, metal.map((index) => data.shapes.length - 1 - index).sort((a, b) => a - b), 'same shapes, new numbers');
  assert.equal((await changed.passives.containing(again.shapeIndices[0])).id, id);
  changed.passives.add(again.shapeIndices, 'transformer');
  assert.equal(changed.passives.user().filter((item) => item.type === 'shapes').length, 1, 'marking them again replaces the entry');
  h.passives.add(metal, 'inductor');
  const gone = harness({ ...data, shapes: data.shapes.filter((_, index) => index !== metal[0]) }, { store });
  assert.equal(gone.passives.user().find((item) => item.type === 'shapes').stale, 'the marked shapes changed');
  assert.ok(!(await gone.passives.list()).some((passive) => passive.id.startsWith('shapes:')));
}
{
  // Word table: user > profile > built-in, reset with null.
  const h = harness(example('twin-coils'), { extras: { passivePatterns: 'neighbours' } });
  assert.equal(h.passives.patterns().source, 'profile');
  assert.deepEqual((await h.passives.list()).map((passive) => passive.id), ['TWIN_COILS/NEIGHBOURS']);
  h.passives.setPatterns({ words: ['coil'], exclude: ['*_B'] });
  assert.deepEqual((await h.passives.list()).map((passive) => passive.id), ['TWIN_COILS/COIL_A']);
  // A change while a search is running does not fail the caller.
  h.passives.setPatterns({ words: ['neighbours'] });
  const pending = h.passives.list();
  h.passives.setPatterns({ words: ['coil'], exclude: [] });
  assert.equal((await pending).length, 2);
  assert.equal(h.passives.setPatterns(null).source, 'profile');
}
{
  // Export and import: the marks and the changed words move to another browser.
  const from = harness(example('twin-coils'));
  from.passives.remove('TWIN_COILS/COIL_B');
  from.passives.add('TWIN_COILS/NEIGHBOURS', 'transformer');
  assert.equal(from.passives.export().patterns, undefined, 'default words are not written');
  from.passives.setPatterns({ exclude: ['x_*'] });
  const file = JSON.parse(JSON.stringify(from.passives.export()));
  assert.equal(file.schema, 'vl3d.passives.v1');
  const to = harness(example('twin-coils'));
  to.passives.add('TWIN_COILS/COIL_A', 'transformer');
  assert.deepEqual(to.passives.import(file), { items: 2, stale: 0 });
  assert.deepEqual(to.passives.user(), from.passives.user(), 'the file replaces what was there');
  assert.deepEqual(to.passives.patterns(), from.passives.patterns());
  assert.deepEqual((await to.passives.list()).map((passive) => passive.id), (await from.passives.list()).map((passive) => passive.id));
  assert.deepEqual(to.events.at(-1), ['passives:changed', { reason: 'import', layout: 'TWIN_COILS' }]);
  // On another layout the entries are kept without effect and say why.
  const other = harness(example('coil-in-circuit'));
  assert.deepEqual(other.passives.import({ ...file, patterns: undefined }), { items: 2, stale: 2 });
  assert.deepEqual(other.passives.user().map((item) => item.stale), ['not in this layout', 'not in this layout']);
  assert.deepEqual((await other.passives.list()).map((passive) => passive.id), ['RX_DEMO/TANK0']);
  const before = to.passives.user();
  for (const [bad, field] of [
    [{ items: [] }, 'schema'], [{ ...file, items: {} }, 'items'], [{ ...file, items: [{ type: 'net' }] }, 'items[0].type'],
    [{ ...file, items: [{ type: 'module', hierPath: 'A', kind: 'cap' }] }, 'items[0].kind'], [{ ...file, items: [{ type: 'exclude' }] }, 'items[0].hierPath'],
    [{ ...file, items: [{ type: 'shapes', kind: 'inductor', shapeIndices: [1.5], keys: ['a'] }] }, 'items[0].shapeIndices'], [{ ...file, items: [{ type: 'shapes', kind: 'inductor', shapeIndices: [1] }] }, 'items[0].keys'], [{ ...file, patterns: 'x' }, 'patterns'],
  ]) assert.throws(() => to.passives.import(bad), (error) => error.code === 'VL3D-E2027' && error.field === field, field);
  assert.deepEqual(to.passives.user(), before, 'a refused file changes nothing');
}
{
  // Another layout: everything cached for the old one is dropped.
  const h = harness(example('twin-coils'));
  await h.passives.list();
  h.data = example('hierarchy-demo'); h.index = buildLayoutIndex(h.data);
  assert.deepEqual(await h.passives.list(), []);
  h.data = null;
  assert.deepEqual(await h.passives.list(), []);
  assert.equal(h.service.active, false);
}
{
  // The layout was read again: modules without a changed conductor or pin keep their result under the new numbers.
  const base = example('twin-coils'), h = harness(base), first = await h.passives.list();
  const mark = base.shapes.findIndex((shape) => shape.hierPath.endsWith('NEIGHBOURS') && first[0].windings[0].layers.includes(shape.layer));
  const marked = h.passives.add([mark], 'inductor'); await h.passives.list();
  const inA = first.find((passive) => passive.id.endsWith('COIL_A')).windings[0];
  const none = { stack: false, instances: false, pins: false, connections: false };
  // `edit` gets the shapes and returns the new list; what changed is worked out like the viewer does.
  const reload = async (edit, parts = {}, more = {}) => {
    const old = h.data.shapes, shapes = edit([...old]), at = new Map(shapes.map((shape, index) => [shape, index]));
    const idMap = Int32Array.from(old, (shape) => at.get(shape) ?? -1), box = ({ layer, hierPath }) => ({ layer, path: hierPath });
    h.service.clear();
    const kept = shapes.map((shape) => (old.includes(shape) ? shape : { ...shape }));
    h.data = { ...h.data, ...more, shapes: kept }; h.index = buildLayoutIndex(h.data);
    h.service.load({ idMap, parts: { ...none, ...parts }, boxes: [...old.filter((shape) => !at.has(shape)), ...shapes.filter((shape) => !old.includes(shape))].map(box) });
    const calls = h.calls.pins, events = h.events.length, list = await h.passives.list();
    const again = await harness({ ...h.data, shapes: kept.map((shape) => ({ ...shape })) }, { store: h.store }).passives.list();
    assert.deepEqual(list, again, 'the same as recognised anew'); assert.equal(h.events.length, events, 'no passives:changed');
    return { list, asked: h.calls.pins - calls };
  };
  const wire = { type: 'rect', layer: inA.layers[0], net: 'x', hierPath: 'TWIN_COILS', bbox: { min: [900, 900], max: [910, 901] }, points: [] };
  let after = await reload((shapes) => [wire, ...shapes]);
  const portsOf = (list, name) => list.find((passive) => passive.id.endsWith(name)).windings[0].ports;
  assert.equal(portsOf(after.list, 'COIL_A'), portsOf(first, 'COIL_A'), 'taken over, not worked out again'); assert.ok(after.list.some((passive) => passive.source === 'user'), marked);
  const wider = (shapes) => { const index = shapes.findIndex((shape) => shape.hierPath.endsWith('COIL_B') && shape.layer === inA.layers[0]); shapes[index] = { ...shapes[index], label: 'edited' }; return shapes; };
  after = await reload(wider);
  assert.equal(portsOf(after.list, 'COIL_A'), portsOf(first, 'COIL_A')); assert.notEqual(portsOf(after.list, 'COIL_B'), portsOf(first, 'COIL_B'), 'only the changed coil');
  // another pin on coil A, then other heights
  const pin = h.data.pins.find((item) => item.hierPath.includes('COIL_A'));
  after = await reload((shapes) => shapes, { pins: true }, { pins: [...h.data.pins, { ...pin, terminal: 'TAP', name: 'TAP', net: 'TAP' }] });
  assert.notEqual(portsOf(after.list, 'COIL_A'), portsOf(first, 'COIL_A'));
  const b = portsOf(after.list, 'COIL_B'); after = await reload((shapes) => shapes); assert.equal(portsOf(after.list, 'COIL_B'), b);
  after = await reload((shapes) => shapes, { stack: true }); assert.notEqual(portsOf(after.list, 'COIL_B'), b, 'another stack: all of them');
}
// ---- the deprecated `passives` service shape -----------------------------------------------------------------
{
  const { createLegacyPassives } = await import('../../public/src/passives-legacy.js');
  let warnings = 0;
  const { passives } = harness(example('stacked-transformer'));
  const legacy = createLegacyPassives(passives, () => { warnings += 1; });
  const [device] = await passives.list();
  const records = await legacy.list();
  assert.equal(records.length, device.windings.length, 'one record per winding');
  assert.equal(new Set(records.map((record) => record.id)).size, records.length);
  const [first] = records;
  for (const key of ['id', 'label', 'kind', 'confidence', 'source', 'module', 'portsGuessed', 'bbox', 'zUm', 'shapeIndices', 'ports', 'layers']) assert.ok(key in first, key);
  assert.equal(first.kind, 'transformer');
  assert.deepEqual(first.ports.slice(0, 2).map((port) => port.at), device.windings[0].ports.map((port) => port.at));
  const second = records.at(-1);
  assert.equal((await legacy.containing(second.shapeIndices[0])).id, second.id, 'the winding of that shape');
  if (device.shields.length) assert.equal(await legacy.containing(device.shields[0].shapeIndices[0]), null, 'shields are not coils');
  assert.equal(warnings, 1, 'says once that it is deprecated');
}

console.log('Passives service tests passed: names, windings, taps, shields, containing(), user list, words');
