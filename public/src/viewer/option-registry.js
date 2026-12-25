// View options registry: every optional visual or interaction feature of the viewer
// core is one module that registers here with one switch. A feature that is off holds no listeners,
// timers, DOM or GL objects and adds nothing to a frame: `enable(ctx)` creates them, `disable()`
// releases them. Core code that must branch on a feature reads the plain boolean `on[id]`.
//
// Values persist per browser (localStorage `vl3d.viewOptions.v1`; features that had their own key
// keep reading and writing it). Presets: defaults, all-off and low-resource (the first visit of a
// software-rendered browser starts with low-resource unless the user has changed an option).

// A leaf module (no imports), so it loads anywhere, including node tests.
function codedError(code, message) { return Object.assign(new Error(message), { code: `VL3D-${code}` }); }

const STORE_KEY = 'vl3d.viewOptions.v1';
const NOTICE_KEY = 'vl3d.viewOptions.lowResourceNotice.v1';

// Fast flags for core code: on.outline, on.ghost, … (true when the option's value is "on").
// A plain object (not Object.create(null), which V8 keeps in slow dictionary mode): it is read per record.
export const on = {};
// Work owned by enabled features, run by the render loop only while registered (sorted by order):
//   preHooks     right before the main scene render, colours not yet uploaded (software geometry);
//   sceneHooks   after the main scene render (extra passes: section ghost, selection outline). A hook
//                with a `cached` function can repeat its pass on a cached still frame (options/base-cache.js);
//                one without makes every frame a full one while it is registered;
//   overlayHooks after the 2D overlays, with `cameraMoved` (minimap);
//   prepareHooks  after a load and after every resize (idle-time preparation, e.g. the outline target).
export const preHooks = [];
export const sceneHooks = [];
export const overlayHooks = [];
export const prepareHooks = [];
// Replaces the main scene render, its preHooks and sceneHooks when it returns true (options/base-cache.js).
export const mainPass = { run: null };
// Plain-key handlers owned by enabled features (KeyboardEvent.code -> handler(event) returning true
// when handled); the viewer's single window keydown listener consults this table.
export const keyHandlers = new Map();

const registry = new Map();
const listeners = new Set();
let context = null;
let stored = readStore();
let userChanged = Boolean(stored.__user);
// Values of a preset chosen automatically at startup (low resource): they become the stored base the
// first time the user changes an option, so one change does not bring every other default back.
let automaticBase = null;

function readStore() {
  try { const value = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}
function writeStore() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(stored)); } catch {}
}

function coerce(option, value) {
  if (option.type === 'boolean') return value === true || value === 'on' || value === '1' || value === 1 || value === 'true';
  if (option.type === 'number') {
    const number = Number(value);
    if (!Number.isFinite(number)) return option.default;
    return Math.min(option.max ?? Infinity, Math.max(option.min ?? -Infinity, number));
  }
  const text = String(value);
  return option.choices?.some((choice) => choice.value === text) ? text : option.default;
}

function isOn(option, value) {
  if (option.type === 'boolean') return value === true;
  if (option.type === 'number') return value !== 0;
  return option.offValue === undefined ? true : value !== option.offValue;
}

/**
 * Register an option. `def`: { id, title, group, description, default, cost: 'free'|'light'|'frame',
 * type?: 'boolean'|'number'|'choice', choices?: [{ value, label }], min?, max?, step?,
 * presets?: { off?, low? } (value the all-off / low-resource presets set; omitted = untouched),
 * legacyKey?: [key, encode(value) -> string, decode(string) -> value],   // an older per-feature key
 * control?: element id of an existing control kept in sync (checkbox, select or range),
 * persist?: false (value lives elsewhere, e.g. per layout), enable(ctx), disable(), apply(value, ctx) }.
 * enable/disable run when the option turns on/off; apply runs on every value change while on.
 */
export function defineOption(def) {
  if (registry.has(def.id)) throw codedError('E9003', `view option ${def.id} defined twice`);
  const option = { type: 'boolean', persist: true, cost: 'light', group: 'View', ...def };
  option.value = option.default;
  if (option.persist !== false) {
    if (Object.prototype.hasOwnProperty.call(stored, option.id)) option.value = coerce(option, stored[option.id]);
    else if (option.legacyKey) {
      try { const raw = localStorage.getItem(option.legacyKey[0]); if (raw != null) option.value = coerce(option, option.legacyKey[2](raw)); } catch {}
    }
  }
  option.active = false;
  on[option.id] = false;
  registry.set(option.id, option);
  return option;
}

function activate(option) {
  const wanted = isOn(option, option.value);
  if (wanted && !option.active) {
    option.active = true;
    on[option.id] = true;
    option.enable?.(context);
  } else if (!wanted && option.active) {
    option.active = false;
    on[option.id] = false;
    option.disable?.();
  }
  if (option.active) option.apply?.(option.value, context);
}

function notify(option, source) {
  const payload = { id: option.id, value: option.value, source };
  for (const listener of [...listeners]) { try { listener(payload); } catch (error) { console.error(error); } }
}

/** Turn every registered option to its current value; called once by the entry after the UI is bound. */
export function startOptions(ctx, overrides = null, { automatic = false } = {}) {
  context = ctx;
  automaticBase = automatic && overrides ? { ...overrides } : null;
  const changed = [];
  if (overrides) for (const [id, value] of Object.entries(overrides)) {
    const option = registry.get(id);
    if (!option) continue;
    const next = coerce(option, value);
    if (next !== option.value) { option.value = next; changed.push(option); }
  }
  for (const option of registry.values()) { activate(option); syncControl(option); }
  for (const option of changed) notify(option, 'startup'); // e.g. the View options panel's own inputs
}

export function getOption(id) { const option = registry.get(id); return option?.read ? coerce(option, option.read()) : option?.value; }
export function hasOption(id) { return registry.has(id); }

/** Set a value. `persist` (default true) remembers it per browser and marks the options as user-chosen. */
export function setOption(id, value, { persist = true, source = 'api' } = {}) {
  const option = registry.get(id);
  if (!option) throw codedError('E9003', `Unknown view option: ${id}`);
  const next = coerce(option, value);
  const changed = next !== option.value;
  if (option.type === 'number' && next !== 0) option.lastOn = next;
  option.value = next;
  if (persist && option.persist !== false) {
    if (automaticBase && !userChanged) { Object.assign(stored, automaticBase); automaticBase = null; }
    stored[id] = next;
    if (source === 'user' || source === 'api') { stored.__user = true; userChanged = true; }
    writeStore();
    if (option.legacyKey) { try { localStorage.setItem(option.legacyKey[0], option.legacyKey[1](next)); } catch {} }
  }
  if (context) activate(option);
  syncControl(option);
  if (changed) notify(option, source);
  return next;
}

export function listOptions() {
  return [...registry.values()].map((option) => ({
    id: option.id, title: option.title, group: option.group, description: option.description || '',
    type: option.type, value: option.read ? coerce(option, option.read()) : option.value, default: option.default, cost: option.cost,
    ...(option.choices ? { choices: option.choices.map((choice) => ({ ...choice })) } : {}),
    ...(option.type === 'number' ? { min: option.min, max: option.max, step: option.step } : {}),
  }));
}

export function subscribeOptions(listener) { listeners.add(listener); return () => listeners.delete(listener); }

// ---- presets -------------------------------------------------------------------------------------
export const PRESETS = {
  defaults: { title: 'Defaults', description: 'Every option at its default' },
  off: { title: 'All off', description: 'Every optional feature off (the plain viewer)' },
  low: { title: 'Low resource', description: 'Recommended without a GPU (software rendering)' },
};
export function presetValues(name) {
  const values = {};
  for (const option of registry.values()) {
    if (name === 'defaults') values[option.id] = option.default;
    else if (option.presets && option.presets[name] !== undefined) values[option.id] = option.presets[name];
    else if (name === 'off' && option.type === 'boolean' && option.presets?.off === undefined && !option.keepInPresets) values[option.id] = false;
  }
  return values;
}
export function applyPreset(name, { persist = true, source = 'user' } = {}) {
  for (const [id, value] of Object.entries(presetValues(name))) setOption(id, value, { persist, source });
}

// ---- software rendering ------------------------------------------------------------------------
/** True when the WebGL renderer string names a software rasteriser (SwiftShader, llvmpipe, …). */
export function softwareRendererName(gl) {
  if (!gl) return '';
  let name = '';
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    name = String((info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '');
  } catch {}
  return /swiftshader|llvmpipe|softpipe|software|basic render driver|microsoft basic/i.test(name) ? name : '';
}

/**
 * Decide the startup values: URL `viewOptions` (preset name or id=value list) wins; otherwise a
 * software-rendered browser whose user never changed an option starts with low-resource (automation,
 * navigator.webdriver, keeps the documented defaults unless `lowResource=1`). Returns { overrides,
 * notice } where notice is the renderer name when the low-resource preset was chosen automatically
 * for the first time.
 */
export function startupOverrides({ params, gl }) {
  const spec = params?.get('viewOptions');
  if (spec) {
    // `viewOptions=<preset>` and/or `id=value` items, comma separated (`off,outline=1`); not persisted.
    const overrides = {};
    for (const part of spec.split(',')) {
      const [id, raw = '1'] = part.split(/[:=]/);
      if (PRESETS[id]) Object.assign(overrides, presetValues(id));
      else if (registry.has(id)) overrides[id] = raw;
    }
    return { overrides, notice: '' };
  }
  const forced = params?.get('lowResource');
  if (forced === '0') return { overrides: null, notice: '' };
  const software = softwareRendererName(gl);
  const automation = typeof navigator !== 'undefined' && navigator.webdriver === true;
  if (forced === '1' || (software && !userChanged && !automation)) {
    let notice = '';
    try { if (!localStorage.getItem(NOTICE_KEY)) { notice = software || 'software renderer'; localStorage.setItem(NOTICE_KEY, '1'); } } catch {}
    return { overrides: presetValues('low'), notice, automatic: forced !== '1' };
  }
  return { overrides: null, notice: '' };
}

/** The object the extension bridge exposes as `viewOptions` (host forwards api.view.options to it). */
export const viewOptionsApi = Object.freeze({
  list: () => listOptions(),
  get: (id) => getOption(id),
  set: (id, value) => setOption(id, value, { source: 'api' }),
  subscribe: (listener) => subscribeOptions(listener),
  presets: () => Object.entries(PRESETS).map(([id, preset]) => ({ id, ...preset })),
  applyPreset: (name) => { if (!PRESETS[name]) throw codedError('E9003', `Unknown view option preset: ${name}`); applyPreset(name, { source: 'api' }); },
});

// ---- hooks and keys --------------------------------------------------------------------------------
export function addHook(list, id, order, run, cached = null) {
  removeHook(list, id);
  list.push({ id, order, run, cached });
  list.sort((first, second) => first.order - second.order);
}
export function removeHook(list, id) {
  const index = list.findIndex((hook) => hook.id === id);
  if (index >= 0) list.splice(index, 1);
}
export function addKey(code, handler) { keyHandlers.set(code, handler); return () => { if (keyHandlers.get(code) === handler) keyHandlers.delete(code); }; }

// ---- controls ------------------------------------------------------------------------------------
// An existing control (checkbox/select/range with a stable DOM id) mirrors its option both ways.
const boundControls = new Map();
export function bindControl(id, element) {
  const option = registry.get(id);
  if (!option || !element || boundControls.get(id)?.element === element) return;
  const handler = () => {
    if (option.fromControl) setOption(id, option.fromControl(element), { source: 'user' });
    else if (element.type === 'checkbox' && option.type === 'number') setOption(id, element.checked ? (option.lastOn || option.default) : 0, { source: 'user' });
    else setOption(id, element.type === 'checkbox' ? element.checked : element.value, { source: 'user' });
  };
  element.addEventListener('change', handler);
  boundControls.set(id, { element, handler });
  syncControl(option);
}
function syncControl(option) {
  const bound = boundControls.get(option.id);
  if (!bound) return;
  const { element } = bound;
  if (option.toControl) option.toControl(element, option.value);
  else if (element.type === 'checkbox') element.checked = isOn(option, option.value);
  else if (String(element.value) !== String(option.value)) element.value = String(option.value);
}
export function optionDefinitions() { return [...registry.values()]; }

// Automation and tests: the same object as the bridge's `viewOptions`, plus what is registered now.
if (typeof window !== 'undefined') {
  window.__VL3D_VIEW_OPTIONS = Object.freeze({
    ...viewOptionsApi,
    active: () => optionDefinitions().filter((option) => option.active).map((option) => option.id),
    hooks: () => ({ pre: preHooks.map((hook) => hook.id), scene: sceneHooks.map((hook) => hook.id), overlay: overlayHooks.map((hook) => hook.id),
      prepare: prepareHooks.map((hook) => hook.id), keys: [...keyHandlers.keys()] }),
  });
}
