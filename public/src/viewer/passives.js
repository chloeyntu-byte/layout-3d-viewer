// Engine service `api.passives` (docs/EXTENSION_API.md, "Passives"): which modules of the layout are
// inductors or transformers, their windings, ports, taps and shields. Recognition is by name and by the
// user's list, never by geometry. Nothing runs until somebody asks: no listener, worker or index exists
// before the first call, and containing() answers a miss from the shape's own hierarchy path.
// No DOM and no viewer imports: everything comes in through `host`, so it is testable in node.
import { shapeFootprints } from '../geometry.js';
import { createShapePacker, isMetalLayer, isViaLayer, pinsForShapes, unionBBox } from '../passives-geometry.js';
import {
  DEFAULT_PATTERNS, PASSIVE_KINDS, moduleIndexOf, normalizePatterns, parsePatterns, passiveModuleOf,
  passiveModules, unpackShields, windingOf, windingsFromPacked,
} from '../passives-model.js';

const SLICE_MS = 12;             // main-thread work between two yields
const INLINE_INSTANCES = 2000;   // instance lists up to this size are matched in the page
const WORKER_IDLE_MS = 180000;   // starting it takes longer than most of what it does; a layout is changed again and again
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError', cancelled: true });
const PASSIVES_SCHEMA = 'vl3d.passives.v1';
const listError = (field, message) => Object.assign(new Error(`Passives list ${field}: ${message}`), { code: 'VL3D-E2027', field });
const usageError = (message) => Object.assign(new Error(message), { code: 'VL3D-E9003' });
const upper = (value) => String(value || '').trim().toUpperCase();

// Yields to the event loop with a message task (timers are clamped to 4 ms).
function nextTask() {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') { setTimeout(resolve, 0); return; }
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(0);
  });
}

function slicer(signal) {
  let start = performance.now();
  return async () => {
    if (performance.now() - start < SLICE_MS) return;
    await nextTask();
    if (signal.aborted) throw abortError();
    start = performance.now();
  };
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const stop = () => reject(abortError());
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

// Work several callers wait for. It is cancelled when every caller that joined has aborted.
class SharedJob {
  constructor(run) {
    this.controller = new AbortController();
    this.waiters = 0;
    this.listeners = new Set();
    this.promise = Promise.resolve().then(() => run(this.controller.signal, (progress) => {
      for (const listener of this.listeners) { try { listener(progress); } catch { /* the caller's problem */ } }
    }));
    this.promise.then((value) => { this.value = value; }, () => {});
  }

  async join({ signal, onProgress } = {}) {
    this.waiters += 1;
    if (onProgress) this.listeners.add(onProgress);
    try {
      return await abortable(this.promise, signal);
    } finally {
      this.waiters -= 1;
      if (onProgress) this.listeners.delete(onProgress);
      if (!this.waiters && signal?.aborted) this.controller.abort();
    }
  }
}

// The worker, with an in-page fallback (no Worker, blocked module workers, file:// pages).
class Client {
  constructor() { this.worker = null; this.pending = new Map(); this.job = 0; this.usable = typeof Worker !== 'undefined'; this.idle = null; }

  start() {
    if (!this.usable) return null;
    if (!this.worker) {
      try {
        this.worker = new Worker(new URL('../passives-worker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = ({ data }) => this.receive(data);
        this.worker.onerror = () => { this.usable = false; this.stop(new Error('the passives worker could not be started')); };
      } catch { this.usable = false; this.worker = null; }
    }
    return this.worker;
  }

  receive(message) {
    const entry = this.pending.get(message.job);
    if (!entry) return;
    if (message.type === 'progress') { entry.onProgress?.(message.fraction); return; }
    this.pending.delete(message.job);
    if (message.type === 'error') entry.reject(new Error(message.message)); else entry.resolve(message.result);
    if (!this.pending.size) this.idle = setTimeout(() => { if (!this.pending.size) this.stop(); }, WORKER_IDLE_MS);
  }

  stop(error = abortError()) {
    clearTimeout(this.idle);
    this.worker?.terminate();
    this.worker = null;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  // makeInput() (may be async) is called once per attempt: its buffers are transferred to the worker.
  async run(type, makeInput, { signal, transfer = () => [], onProgress } = {}) {
    clearTimeout(this.idle);
    if (this.start()) {
      const input = await makeInput();
      const worker = this.start(); // may have been stopped meanwhile
      if (signal?.aborted) throw abortError();
      const job = ++this.job;
      const answer = new Promise((resolve, reject) => { this.pending.set(job, { resolve, reject, onProgress }); });
      worker?.postMessage({ type, job, input }, transfer(input));
      if (!worker) this.receive({ job, type: 'error', message: 'no worker' });
      try {
        return await abortable(answer, signal);
      } catch (error) {
        this.pending.delete(job);
        if (signal?.aborted && !this.pending.size) this.stop();
        if (signal?.aborted || error.cancelled || this.usable) throw error;
      }
    }
    await nextTask();
    if (signal?.aborted) throw abortError();
    const input = await makeInput();
    return type === 'match' ? passiveModules(input) : windingsFromPacked(input, onProgress);
  }
}

// Fingerprint of a marked shape: layer and box in nm. Shape numbers shift when the layout file is written
// again; the fingerprints find the same shapes under their new numbers.
function shapeKey(shape) {
  const box = shape?.bbox;
  const text = `${upper(shape?.layer)}|${[...(box?.min || []), ...(box?.max || [])].map((v) => Math.round(v * 1000)).join()}`;
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = (Math.imul(hash, 33) ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

// host: { layoutKey(), data(), index(), layers(), pins(), extras(), storage: { get(key), set(key, value) }, emit(type, payload) }
//   data()   viewer layout ({ cell, shapes, instances, deviceScopes }) or null      index()  public/src/model.js index
//   layers() api.stack.layers()                                                     pins()   api.layout.pins()
export function createPassivesService(host) {
  const client = new Client();
  let state = null; // everything cached for one loaded layout
  let former = null; // the same of the layout before, until load() says what follows it
  const stateOf = (data) => ({ data, jobs: new Map(), list: null, scopes: null, stack: null, matched: null, marked: new Map() });

  function current() {
    const data = host.data();
    if (!data) { clear(); former = null; return null; }
    if (state?.data !== data) { clear(); former = null; state = stateOf(data); }
    return state;
  }

  // The layout is replaced. What is finished waits for load(); what is running is given up.
  function clear() {
    if (!state) return;
    former = state;
    state = null;
    former.list?.controller.abort();
    for (const job of former.jobs.values()) if (!job.value) job.controller.abort();
    if (client.pending.size) client.stop();
  }

  // A layout is on screen. After a reload (`changed`: viewer/reload.js) the results of all modules without a changed
  // conductor or pin go on under the new shape numbers; the others are recognised again when somebody asks.
  function load(changed = null) {
    const before = former, data = host.data();
    clear(); // somebody asked while the layout was being replaced
    former = null;
    if (!before) return;
    if (!data || !changed?.idMap || !changed.boxes || changed.parts.stack || !before.stack) { client.stop(); return; }
    state = stateOf(data);
    state.stack = before.stack;
    if (!changed.parts.instances) state.matched = before.matched;
    const moved = (indices) => { const now = indices.map((index) => changed.idMap[index] ?? -1); return now.includes(-1) ? null : now; };
    for (const [key, indices] of before.marked) { const now = moved(indices); if (now) state.marked.set(key, now); }
    const touched = new Set(); // paths of changed conductors, and all above them
    for (const { path, layer } of changed.boxes) {
      if (!before.stack.conductors.has(upper(layer))) continue;
      for (let at = canonical(path); !touched.has(at); at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) { touched.add(at); if (!at) break; }
    }
    const kept = new Map();
    const paths = [...before.jobs.keys()].filter((path) => before.jobs.get(path).value?.has(path) && !touched.has(path));
    const pins = changed.parts.pins ? pinsOf(paths) : null;
    paths.forEach((path, k) => {
      const { windings, shields, pinsKey } = before.jobs.get(path).value.get(path);
      if (pins && JSON.stringify(pins[k]) !== pinsKey) return;
      const renumbered = (list) => { const out = list.map((item) => ({ ...item, shapeIndices: moved(item.shapeIndices) })); return out.every((item) => item.shapeIndices) ? out : null; };
      const result = { windings: renumbered(windings), shields: renumbered(shields), pinsKey };
      if (result.windings && result.shields) kept.set(path, result);
    });
    if (!kept.size) return;
    const job = new SharedJob(async () => kept);
    job.value = kept;
    for (const path of kept.keys()) state.jobs.set(path, job);
  }

  // ---- settings: words (all layouts) and the user's list (per layout key) -------------------------------

  const userKey = () => `user:${host.layoutKey()}`;
  const storedList = () => { const list = host.storage.get(userKey()); return Array.isArray(list) ? list : []; };
  const itemId = (item) => (item.type === 'shapes' ? `shapes:${item.shapeIndices[0]}:${item.shapeIndices.length}`
    : `${item.type === 'exclude' ? 'exclude:' : ''}${item.hierPath || rootPath()}`);
  const rootPath = () => host.index()?.rootPath || String(current()?.data.cell || '');
  const canonical = (path) => { const p = String(path ?? ''); return p === rootPath() ? '' : p; };

  // Current shape numbers of marked shapes, or null when one of them is gone or changed. The stored numbers
  // are right unless the file was written again; only then are the layout's shapes looked through, once.
  function currentIndices(s, item) {
    const all = s.data.shapes || [];
    const id = item.keys.join();
    for (const indices of [item.shapeIndices, s.marked.get(id)]) if (indices?.every((index, k) => all[index] && shapeKey(all[index]) === item.keys[k])) { s.marked.set(id, indices); return indices === item.shapeIndices ? indices : [...indices].sort((a, b) => a - b); }
    if (!s.byKey) {
      s.byKey = new Map();
      for (let i = 0; i < all.length; i += 1) { const key = shapeKey(all[i]); if (s.byKey.has(key)) s.byKey.get(key).push(i); else s.byKey.set(key, [i]); }
    }
    const used = new Map(); // identical shapes drawn twice have the same key
    const found = item.keys.map((key) => { const n = used.get(key) || 0; used.set(key, n + 1); return s.byKey.get(key)?.[n]; });
    if (!found.every((index) => index !== undefined)) return null;
    s.marked.set(id, found);
    return [...found].sort((a, b) => a - b);
  }

  // Why a stored entry has no effect on the open layout, or ''.
  function staleReason(s, item) {
    if (item.type === 'shapes') return currentIndices(s, item) ? '' : 'the marked shapes changed';
    return !item.hierPath || instanceAt(s)(item.hierPath) || s.data.deviceScopes?.[item.hierPath] ? '' : 'not in this layout';
  }
  const moduleEntries = (s) => storedList().filter((item) => item.type !== 'shapes' && !staleReason(s, item));

  // Entries of an imported file, checked and reduced to the known fields.
  function checkedItems(document) {
    if (!document || typeof document !== 'object' || document.schema !== PASSIVES_SCHEMA) throw listError('schema', `must be "${PASSIVES_SCHEMA}"`);
    if (!Array.isArray(document.items)) throw listError('items', 'must be an array');
    return document.items.map((item, k) => {
      const at = `items[${k}]`;
      if (!['module', 'exclude', 'shapes'].includes(item?.type)) throw listError(`${at}.type`, 'must be module, exclude or shapes');
      if (item.type !== 'exclude' && !PASSIVE_KINDS.includes(item.kind)) throw listError(`${at}.kind`, `must be ${PASSIVE_KINDS.join(' or ')}`);
      if (item.type === 'shapes') {
        if (!Array.isArray(item.shapeIndices) || !item.shapeIndices.length || !item.shapeIndices.every((i) => Number.isInteger(i) && i >= 0)) throw listError(`${at}.shapeIndices`, 'must be a list of shape numbers');
        if (!Array.isArray(item.keys) || item.keys.length !== item.shapeIndices.length || !item.keys.every((key) => typeof key === 'string')) throw listError(`${at}.keys`, 'must have one text per shape');
        return { type: 'shapes', shapeIndices: [...item.shapeIndices], kind: item.kind, keys: [...item.keys], ...(item.label ? { label: String(item.label) } : {}) };
      }
      if (typeof item.hierPath !== 'string') throw listError(`${at}.hierPath`, 'must be a hierarchy path');
      return { type: item.type, hierPath: canonical(item.hierPath), ...(item.type === 'module' ? { kind: item.kind } : {}) };
    });
  }

  function patternsInfo() {
    const own = host.storage.get('patterns');
    if (own && typeof own === 'object') return { ...normalizePatterns(own), source: 'user' };
    const profile = host.extras()?.passivePatterns;
    if (typeof profile === 'string' && profile.trim()) return { ...parsePatterns(profile), source: 'profile' };
    if (profile && typeof profile === 'object') return { ...normalizePatterns(profile), source: 'profile' };
    return { ...normalizePatterns(DEFAULT_PATTERNS), source: 'default' };
  }

  function changed(reason) {
    if (state) { state.list?.controller.abort(); state.list = null; } // windings per module stay valid
    host.emit('passives:changed', { reason, layout: host.layoutKey() });
  }

  function save(list, reason = 'user') {
    host.storage.set(userKey(), list.length ? list : undefined);
    changed(reason);
  }

  // ---- layout access --------------------------------------------------------------------------------------

  function stackOf(s) {
    if (!s.stack) {
      const layers = host.layers();
      s.stack = {
        layers: layers.map(({ name, semantic, kind, zBottomUm, zTopUm, thicknessUm, lowerLayer, upperLayer }) => (
          { name, semantic, kind, zBottomUm, zTopUm, thicknessUm, lowerLayer, upperLayer })),
        byName: new Map(layers.map((layer) => [upper(layer.name), layer])),
        conductors: new Set(layers.filter((layer) => isMetalLayer(layer) || isViaLayer(layer)).map((layer) => upper(layer.name))),
      };
    }
    return s.stack;
  }

  function instanceAt(s) {
    const map = host.index()?.instancesByPath;
    if (map) return (path) => (canonical(path) ? map.get(path) : null) || null;
    s.instances ||= new Map((s.data.instances || []).map((instance) => [String(instance.hierPath || ''), instance]));
    return (path) => s.instances.get(path) || null;
  }

  // The passive module around a hierarchy path (cost: the hierarchy depth).
  function moduleAt(s, path) {
    return passiveModuleOf(canonical(path), {
      instanceAt: instanceAt(s), deviceScopes: s.data.deviceScopes || {}, topCell: s.data.cell || '', patterns: patternsInfo(), user: moduleEntries(s),
    });
  }

  async function matchModules(s, signal) {
    const rules = JSON.stringify([patternsInfo(), moduleEntries(s)]);
    if (s.matched?.rules !== rules) s.matched = { rules, modules: await matchedModules(s, signal) };
    return s.matched.modules;
  }

  async function matchedModules(s, signal) {
    const source = (s.data.instances || []).filter((instance) => canonical(instance.hierPath));
    const input = () => ({
      instances: source.map((i) => ({ hierPath: i.hierPath, name: i.name, master: { cell: i.master?.cell || i.masterCell || '' } })),
      deviceScopes: s.data.deviceScopes || {}, topCell: s.data.cell || '', patterns: patternsInfo(), user: moduleEntries(s),
    });
    return source.length <= INLINE_INSTANCES ? passiveModules(input()) : client.run('match', input, { signal });
  }

  // Conductor shapes grouped by (hierarchy path, layer), from the layout index; built once per layout.
  async function conductorScopes(s, pause) {
    if (s.scopes) return s.scopes;
    const { conductors } = stackOf(s);
    const list = [];
    let k = 0;
    const byScope = host.index()?.shapesByScopeLayer;
    if (byScope) {
      for (const [key, shapes] of byScope) {
        const cut = key.lastIndexOf('|');
        if (conductors.has(upper(key.slice(cut + 1)))) list.push({ path: key.slice(0, cut), shapes });
        if ((++k & 255) === 0) await pause();
      }
    } else {
      const byKey = new Map();
      for (const shape of s.data.shapes || []) {
        if (conductors.has(upper(shape.layer))) {
          const path = String(shape.hierPath || '');
          if (!byKey.has(path)) { const scope = { path, shapes: [] }; byKey.set(path, scope); list.push(scope); }
          byKey.get(path).shapes.push(shape);
        }
        if ((++k & 1023) === 0) await pause();
      }
    }
    s.scopes = list;
    return list;
  }

  // Pins by module, for a list of module paths.
  function pinsOf(paths) {
    const byPath = new Map(paths.map((path, m) => [path, m])), pins = paths.map(() => []);
    for (const pin of host.pins()) {
      const m = moduleIndexOf(canonical(pin.hierPath), byPath);
      if (m >= 0 && pin.bbox) pins[m].push({ name: pin.name, layer: pin.layer, bbox: pin.bbox, netKey: pin.netKey, hierPath: pin.hierPath });
    }
    return pins;
  }

  // Windings and shields of `modules` (module paths): only their own shapes are read, in short slices.
  async function recognise(s, paths, signal, emit) {
    const pause = slicer(signal);
    const byPath = new Map(paths.map((path, m) => [path, m]));
    const { layers } = stackOf(s);
    const picked = []; let total = 0;
    for (const scope of await conductorScopes(s, pause)) {
      const m = moduleIndexOf(canonical(scope.path), byPath);
      if (m >= 0) { picked.push([scope, m]); total += scope.shapes.length; }
    }
    await pause();
    const pack = async () => {
      const packer = createShapePacker();
      let done = 0;
      for (const [scope, m] of picked) for (const shape of scope.shapes) {
        let footprints = null;
        try { footprints = shapeFootprints(shape); } catch { /* not drawable: not a conductor either */ }
        if (footprints?.length) packer.add({ index: shape.shapeIndex, layer: shape.layer, footprints, holes: shape.holes, group: String(m) });
        if ((++done & 63) === 0) { emit({ stage: 'collect', fraction: 0.6 * (done / total) }); await pause(); }
      }
      return packer.finish();
    };
    const pins = pinsOf(paths);
    const results = await client.run('modules', async () => ({ packed: await pack(), layers, pins }), {
      signal, transfer: (input) => [input.packed.meta.buffer, input.packed.coords.buffer],
      onProgress: (fraction) => emit({ stage: 'recognise', fraction: 0.6 + 0.4 * fraction }),
    });
    return results.map(({ windings, shields }, m) => ({ windings, shields: Array.isArray(shields) ? shields : unpackShields(shields), pinsKey: JSON.stringify(pins[m]) }));
  }

  // One result per module path, shared between callers and cached for the layout.
  async function modulesResults(s, paths, options) {
    const missing = paths.filter((path) => !s.jobs.has(path));
    if (missing.length) {
      const job = new SharedJob((signal, emit) => recognise(s, missing, signal, emit).then((list) => new Map(missing.map((path, k) => [path, list[k]]))));
      for (const path of missing) s.jobs.set(path, job);
      job.promise.catch(() => { for (const path of missing) if (s.jobs.get(path) === job) s.jobs.delete(path); });
    }
    const jobs = [...new Set(paths.map((path) => s.jobs.get(path)))];
    const maps = await Promise.all(jobs.map((job) => job.join(options)));
    return paths.map((path) => maps.find((map) => map.has(path)).get(path));
  }

  // ---- records --------------------------------------------------------------------------------------------

  function zRange(s, windings) {
    let z0 = Infinity; let z1 = -Infinity;
    for (const winding of windings) for (const name of winding.layers) {
      const layer = stackOf(s).byName.get(upper(name));
      if (Number.isFinite(layer?.zBottomUm)) z0 = Math.min(z0, layer.zBottomUm);
      if (Number.isFinite(layer?.zTopUm)) z1 = Math.max(z1, layer.zTopUm);
    }
    return z1 >= z0 ? [z0, z1] : null;
  }

  function moduleRecord(s, module, { windings, shields }) {
    const hierPath = module.hierPath || rootPath();
    const box = windings.length ? unionBBox(windings) : instanceAt(s)(module.hierPath)?.bbox || null;
    return {
      id: hierPath, label: hierPath.slice(hierPath.lastIndexOf('/') + 1),
      // Several windings in one module are a transformer unless the user said otherwise.
      kind: module.source !== 'user' && windings.length > 1 ? 'transformer' : module.kind,
      source: module.source, matched: module.matched, hierPath,
      bbox: box ? { min: [...box.min], max: [...box.max] } : null, zUm: zRange(s, windings),
      shapeIndices: [...windings, ...shields].flatMap((conductor) => conductor.shapeIndices),
      windings, shields,
    };
  }

  function shapesRecord(s, item) {
    const all = s.data.shapes || [];
    const indices = currentIndices(s, item);
    if (!indices) return null;
    const shapes = indices.map((index) => all[index]);
    const plain = shapes.map((shape, k) => ({ index: indices[k], layer: shape.layer, footprints: shapeFootprints(shape), holes: shape.holes, bbox: shape.bbox }));
    const { layers } = stackOf(s);
    const winding = windingOf(plain, layers, pinsForShapes(plain, host.pins()));
    if (!winding) return null;
    return {
      id: itemId(item), label: item.label || `${shapes.length} shapes`, kind: item.kind, source: 'user', matched: 'user list',
      hierPath: String(shapes[0].hierPath || ''), bbox: winding.bbox, zUm: zRange(s, [winding]),
      shapeIndices: [...winding.shapeIndices], windings: [winding], shields: [],
    };
  }

  async function recogniseAll(s, signal, emit) {
    emit({ stage: 'match', fraction: 0 });
    const modules = await matchModules(s, signal);
    if (signal.aborted) throw abortError();
    const results = modules.length ? await modulesResults(s, modules.map((module) => module.hierPath), { signal, onProgress: emit }) : [];
    const records = modules.map((module, k) => moduleRecord(s, module, results[k]))
      // A name match without any metal of its own is no device; a module the user marked stays visible.
      .filter((record) => record.windings.length || record.source === 'user');
    for (const item of storedList()) {
      const record = item.type === 'shapes' ? shapesRecord(s, item) : null;
      if (record) records.push(record);
    }
    emit({ stage: 'recognise', fraction: 1 });
    return records;
  }

  // ---- api.passives -----------------------------------------------------------------------------------------

  const api = Object.freeze({
    async list(options = {}) {
      const s = current();
      if (options.signal?.aborted) throw abortError();
      if (!s) return [];
      for (;;) {
        if (!s.list) {
          // A caller that follows the progress shows it itself: one search is one row.
          const task = options.onProgress ? null : host.task?.({ id: 'passives', title: 'Finding inductors and transformers' });
          const job = new SharedJob((signal, emit) => recogniseAll(s, signal, (progress) => { task?.update({ fraction: progress.fraction }); emit(progress); }));
          job.promise.then((list) => task?.done(`${list.length} found`), (error) => (error.name === 'AbortError' ? task?.cancelled() : task?.fail(error)));
          s.list = job;
          job.task = task;
          job.promise.catch(() => { if (s.list === job) s.list = null; });
        }
        if (options.onProgress && s.list.task) { host.dropTask('passives'); s.list.task = null; }
        try {
          return [...await s.list.join(options)];
        } catch (error) {
          // The word table or the user's list changed meanwhile: recognise again with the new one.
          if (error.name !== 'AbortError' || options.signal?.aborted || state !== s) throw error;
          await nextTask();
        }
      }
    },

    async containing(shapeIndex, options = {}) {
      const s = current();
      if (options.signal?.aborted) throw abortError();
      const shape = Number.isInteger(shapeIndex) ? s?.data.shapes?.[shapeIndex] : null;
      if (!shape || !stackOf(s).conductors.has(upper(shape.layer))) return null;
      const module = moduleAt(s, shape.hierPath);
      if (module) {
        const [result] = await modulesResults(s, [module.hierPath], options);
        const record = moduleRecord(s, module, result);
        if (record.windings.length && record.shapeIndices.includes(shapeIndex)) return record;
      }
      const item = storedList().find((entry) => entry.type === 'shapes' && currentIndices(s, entry)?.includes(shapeIndex));
      return item ? shapesRecord(s, item) : null;
    },

    // The passive module around a hierarchy path, by name only: synchronous, no geometry.
    moduleOf(hierPath) {
      const s = current();
      const module = s ? moduleAt(s, hierPath) : null;
      return module ? { id: module.hierPath || rootPath(), hierPath: module.hierPath || rootPath(), kind: module.kind, source: module.source, matched: module.matched } : null;
    },

    patterns: patternsInfo,

    setPatterns(patterns) {
      if (patterns == null) host.storage.set('patterns', undefined);
      else host.storage.set('patterns', { ...normalizePatterns({ ...patternsInfo(), ...patterns }) });
      changed('patterns');
      return patternsInfo();
    },

    user() {
      const s = current();
      if (!s) return [];
      return storedList().map((item) => {
        const stale = staleReason(s, item);
        return { ...item, id: itemId(item), ...(item.type === 'shapes' ? { shapeIndices: [...(currentIndices(s, item) || item.shapeIndices)] } : { hierPath: item.hierPath || rootPath() }), ...(stale ? { stale } : {}) };
      });
    },

    // The user's entries for this layout as a JSON document, with the word table when the user changed it.
    export() {
      if (!current()) return null;
      const { source, ...patterns } = patternsInfo();
      return {
        schema: PASSIVES_SCHEMA, layout: host.layoutKey(),
        items: storedList().map((item) => (item.type === 'shapes' ? item : { ...item, hierPath: item.hierPath || rootPath() })),
        ...(source === 'user' ? { patterns } : {}),
      };
    },

    // Replaces the user's entries by those of an exported document (all or nothing). Entries that do not fit the
    // open layout are kept but have no effect: { items, stale } counts both.
    import(document) {
      const s = current();
      if (!s) throw usageError('passives.import needs an open layout');
      const items = checkedItems(document);
      if (document.patterns != null && (typeof document.patterns !== 'object' || Array.isArray(document.patterns))) throw listError('patterns', 'must be an object');
      if (document.patterns) host.storage.set('patterns', normalizePatterns(document.patterns));
      save(items, 'import');
      return { items: items.length, stale: items.filter((item) => staleReason(s, item)).length };
    },

    add(target, kind = 'inductor', options = {}) {
      const s = current();
      if (!s) throw usageError('passives.add needs an open layout');
      if (!PASSIVE_KINDS.includes(kind)) throw usageError(`passives.add: kind must be ${PASSIVE_KINDS.join(' or ')}`);
      let item;
      if (typeof target === 'string') {
        const path = canonical(target);
        if (path && !instanceAt(s)(path)) throw usageError(`passives.add: no module "${target}" in this layout`);
        item = { type: 'module', hierPath: path, kind };
        save([...storedList().filter((entry) => entry.type === 'shapes' || entry.hierPath !== path), item]);
      } else {
        const { conductors } = stackOf(s);
        const indices = [...new Set([...(target || [])].map(Number))].filter((i) => conductors.has(upper(s.data.shapes?.[i]?.layer))).sort((a, b) => a - b);
        if (!indices.some((i) => isMetalLayer(stackOf(s).byName.get(upper(s.data.shapes[i].layer))))) throw usageError('passives.add: none of these shapes is on a metal layer');
        item = { type: 'shapes', shapeIndices: indices, kind, keys: indices.map((i) => shapeKey(s.data.shapes[i])), ...(options.label ? { label: String(options.label) } : {}) };
        // Marking the same shapes again replaces the entry, also under renumbered shapes.
        const same = (entry) => entry.type === 'shapes' && String(currentIndices(s, entry)) === String(indices);
        save([...storedList().filter((entry) => !same(entry)), item]);
      }
      return itemId(item);
    },

    // Not a passive any more: drops the user's entry and, when a name rule still matches, excludes the module.
    // remove('exclude:<path>') lifts such an exclusion.
    remove(id) {
      const s = current();
      const list = storedList();
      const kept = list.filter((item) => itemId(item) !== String(id));
      const path = canonical(id);
      if (s && !/^(shapes|exclude):/.test(String(id)) && (!path || instanceAt(s)(path) || s.data.deviceScopes?.[path])) {
        const still = passiveModuleOf(path, { instanceAt: instanceAt(s), deviceScopes: s.data.deviceScopes || {}, topCell: s.data.cell || '', patterns: patternsInfo(), user: kept });
        if (still?.hierPath === path) kept.push({ type: 'exclude', hierPath: path });
      }
      if (kept.length === list.length && kept.every((item, k) => item === list[k])) return false;
      save(kept);
      return true;
    },
  });

  return { api, clear, load, reload: () => changed('sync'), get active() { return Boolean(state) || Boolean(client.worker); } };
}
