// Node tests of the view options registry (public/src/viewer/option-registry.js): values, persistence
// with legacy keys, enable/disable lifecycle, hooks, presets, URL overrides and software-renderer detection.
import assert from 'node:assert/strict';

const store = new Map([['vl3d.legacy.v1', 'off']]);
globalThis.localStorage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)) };
globalThis.window = {};
const registry = await import('../../public/src/viewer/option-registry.js');
const { defineOption, startOptions, setOption, getOption, listOptions, on, sceneHooks, addHook, removeHook, keyHandlers, addKey,
  presetValues, applyPreset, softwareRendererName, startupOverrides, subscribeOptions, viewOptionsApi } = registry;

const calls = [];
defineOption({ id: 'alpha', title: 'Alpha', group: 'G', description: 'a', default: true, cost: 'frame', presets: { low: false },
  enable() { calls.push('alpha+'); addHook(sceneHooks, 'alpha', 5, () => {}); this.removeKey = addKey('KeyA', () => true); },
  disable() { calls.push('alpha-'); removeHook(sceneHooks, 'alpha'); this.removeKey(); } });
defineOption({ id: 'legacy', title: 'Legacy', group: 'G', description: 'b', default: true, cost: 'free',
  legacyKey: ['vl3d.legacy.v1', (value) => (value ? 'on' : 'off'), (raw) => raw !== 'off'] });
defineOption({ id: 'count', title: 'Count', group: 'G', description: 'c', type: 'number', min: 0, max: 10, default: 4, presets: { low: 2, off: 0 } });
defineOption({ id: 'mode', title: 'Mode', group: 'G', description: 'd', type: 'choice', default: 'auto', offValue: 'off',
  choices: [{ value: 'auto', label: 'Auto' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] });
defineOption({ id: 'kept', title: 'Kept', group: 'G', description: 'e', default: true, keepInPresets: true });

let checks = 0;
const check = (name, body) => { body(); checks += 1; console.log(`PASS: ${name}`); };
check('nothing is enabled before start; the legacy key is honoured', () => {
  assert.deepEqual(calls, []);
  assert.equal(on.alpha, false);
  assert.equal(getOption('legacy'), false);
});
startOptions({});
check('start enables the options that are on, with their hooks and keys', () => {
  assert.deepEqual(calls, ['alpha+']);
  assert.equal(on.alpha, true); assert.equal(on.legacy, false); assert.equal(on.count, true); assert.equal(on.mode, true);
  assert.deepEqual(sceneHooks.map((hook) => hook.id), ['alpha']);
  assert(keyHandlers.has('KeyA'));
});
check('off releases hooks and keys; values are coerced, persisted and announced', () => {
  const events = [];
  const unsubscribe = subscribeOptions((event) => events.push(event));
  setOption('alpha', 'off');
  assert.deepEqual(calls, ['alpha+', 'alpha-']);
  assert.deepEqual(sceneHooks, []); assert.equal(keyHandlers.has('KeyA'), false);
  assert.equal(setOption('count', 99), 10);
  assert.equal(setOption('mode', 'bogus'), 'auto');
  setOption('legacy', true);
  assert.equal(store.get('vl3d.legacy.v1'), 'on');
  const saved = JSON.parse(store.get('vl3d.viewOptions.v1'));
  assert.equal(saved.alpha, false); assert.equal(saved.count, 10); assert.equal(saved.__user, true);
  assert.deepEqual(events.map((event) => event.id), ['alpha', 'count', 'legacy']);
  unsubscribe();
  assert.throws(() => setOption('missing', 1), (error) => error.code === 'VL3D-E9003');
});
check('presets: all off keeps keepInPresets options, low resource sets its values', () => {
  assert.deepEqual(presetValues('off'), { alpha: false, legacy: false, count: 0 });
  assert.deepEqual(presetValues('low'), { alpha: false, count: 2 });
  applyPreset('off');
  assert.equal(on.count, false); assert.equal(getOption('kept'), true);
  applyPreset('defaults');
  assert.equal(getOption('alpha'), true); assert.equal(getOption('count'), 4); assert.equal(on.alpha, true);
  assert.deepEqual(listOptions().map((option) => option.id), ['alpha', 'legacy', 'count', 'mode', 'kept']);
  assert.equal(viewOptionsApi.get('count'), 4);
});
check('software renderer detection and startup overrides', () => {
  const gl = (name) => ({ RENDERER: 1, getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 2 }), getParameter: (key) => (key === 2 ? name : '') });
  assert.match(softwareRendererName(gl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')), /SwiftShader/);
  assert.match(softwareRendererName(gl('llvmpipe (LLVM 15.0.7, 256 bits)')), /llvmpipe/);
  assert.equal(softwareRendererName(gl('NVIDIA GeForce RTX 3080/PCIe/SSE2')), '');
  const params = (query) => new URLSearchParams(query);
  assert.deepEqual(startupOverrides({ params: params('viewOptions=off,count=3') }).overrides, { alpha: false, legacy: false, count: '3' });
  // The user has changed options in this browser: software rendering no longer selects low resource.
  assert.equal(startupOverrides({ params: params(''), gl: gl('SwiftShader') }).overrides, null);
  const forced = startupOverrides({ params: params('lowResource=1'), gl: gl('SwiftShader') });
  assert.deepEqual(forced.overrides, { alpha: false, count: 2 });
  assert.equal(forced.notice, 'SwiftShader');
  assert.equal(startupOverrides({ params: params('lowResource=1'), gl: gl('SwiftShader') }).notice, '', 'the notice is shown once');
  assert.equal(startupOverrides({ params: params('lowResource=0'), gl: gl('SwiftShader') }).overrides, null);
});
// A fresh registry (new module instance, empty storage): the automatic low-resource preset becomes the
// stored base on the first change, so changing one option keeps the other low-resource values.
store.clear();
const fresh = await import('../../public/src/viewer/option-registry.js?automatic');
fresh.defineOption({ id: 'a', title: 'A', group: 'G', description: 'a', default: true, presets: { low: false } });
fresh.defineOption({ id: 'b', title: 'B', group: 'G', description: 'b', default: true, presets: { low: false } });
const automatic = fresh.startupOverrides({ params: new URLSearchParams(''), gl: { RENDERER: 1, getExtension: () => null, getParameter: () => 'SwiftShader' } });
check('automatic low resource: chosen once, kept as the base after the first change', () => {
  globalThis.navigator ??= {};
  assert.equal(automatic.automatic, true);
  fresh.startOptions({}, automatic.overrides, { automatic: true });
  assert.equal(fresh.getOption('a'), false); assert.equal(fresh.getOption('b'), false);
  fresh.setOption('a', true, { source: 'user' });
  const saved = JSON.parse(store.get('vl3d.viewOptions.v1'));
  assert.equal(saved.a, true); assert.equal(saved.b, false, 'the other low-resource value is kept');
});
console.log(`View option registry tests passed (${checks} groups)`);
