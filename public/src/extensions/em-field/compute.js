// Client side of the EM worker, with an in-thread fallback (no Worker support,
// blocked module workers, file:// pages).
import { analyzeCoil, fieldVolume, volumeElements, recognizeCoils, unpackShapes } from '../../analysis/em-core.js';
import { windingsOfModule, passiveModules } from '../../analysis/passive-names.js';

function summarize(result) {
  return {
    resistanceOhm: result.resistanceOhm, inductanceH: result.inductanceH, unknowns: result.unknowns,
    cellUm: result.cellUm, iterations: result.iterations, residual: result.residual,
    blockCells: result.blockCells, elementCount: result.elements.length / 7, timingsMs: result.timingsMs,
  };
}

export class FieldCompute {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.job = 0;
    this.useWorker = typeof Worker !== 'undefined';
  }

  ensureWorker() {
    if (!this.useWorker) return null;
    if (this.worker) return this.worker;
    try {
      this.worker = new Worker(new URL('./field-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = (event) => this.receive(event.data);
      this.worker.onerror = (event) => {
        console.warn('EM worker failed; computing in the page instead', event?.message || event);
        this.useWorker = false;
        this.reset(new Error('worker failed'));
      };
    } catch (error) {
      console.warn('EM worker unavailable; computing in the page instead', error);
      this.useWorker = false;
      this.worker = null;
    }
    return this.worker;
  }

  receive(message) {
    const entry = this.pending.get(message.job);
    if (!entry) return;
    if (message.type === 'progress') { entry.onProgress?.(message.fraction); return; }
    this.pending.delete(message.job);
    if (message.type === 'error') entry.reject(Object.assign(new Error(message.message), { code: message.code }));
    else entry.resolve(message);
  }

  // Stop everything in flight (the next request starts a fresh worker).
  reset(reason = new Error('cancelled')) {
    if (this.worker) { this.worker.terminate(); this.worker = null; }
    for (const entry of this.pending.values()) entry.reject(Object.assign(reason, { cancelled: true }));
    this.pending.clear();
  }

  request(payload, transfer = [], onProgress = null) {
    const worker = this.ensureWorker();
    const job = ++this.job;
    if (!worker) return this.inline({ ...payload, job });
    return new Promise((resolve, reject) => {
      this.pending.set(job, { resolve, reject, onProgress });
      worker.postMessage({ ...payload, job }, transfer);
    });
  }

  async inline(payload) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (payload.type === 'analyze') {
      const result = analyzeCoil(payload.shapes, payload.layers, payload.ports, payload.options || {});
      return { type: 'analysis', key: payload.key, elements: result.elements, cells: result.cells, summary: summarize(result) };
    }
    if (payload.type === 'modules') {
      const result = modulesFromPacked(payload);
      return { type: 'modules', key: payload.key, coils: result.coils, others: packOthers(result.others, payload.modules) };
    }
    if (payload.type === 'match') return { type: 'match', key: payload.key, modules: passiveModules(payload.input) };
    if (payload.type === 'recognize') {
      const coils = recognizeCoils({ shapes: unpackShapes(payload.packed), layers: payload.layers, devices: payload.devices, pins: payload.pins, synonyms: payload.synonyms || undefined });
      return { type: 'recognition', key: payload.key, coils: [...coils], stats: coils.stats };
    }
    const sources = payload.cells ? volumeElements(payload.cells, payload.spec, { maxCount: payload.maxSources || null }) : payload.elements;
    const field = fieldVolume(sources, payload.spec);
    return { type: 'volume', key: payload.key, level: payload.level, field };
  }

  analyze(key, shapes, layers, ports, options) {
    return this.request({ type: 'analyze', key, shapes, layers, ports, options });
  }

  // Which modules are passives (name table, device kinds, manual list), off the main thread.
  match(input) {
    return this.request({ type: 'match', key: 'match', input });
  }

  // Passive modules by name: packed shapes grouped by module index -> windings.
  modules(packed, layers, modules, pins, onProgress) {
    return this.request({ type: 'modules', key: 'modules', packed, layers, modules, pins }, [packed.meta.buffer, packed.coords.buffer], onProgress);
  }

  // Packed shapes (createShapePacker) -> recognised coils; onProgress(fraction).
  recognize(packed, layers, devices, pins, synonyms, onProgress) {
    return this.request({ type: 'recognize', key: 'recognize', packed, layers, devices, pins, synonyms }, [packed.meta.buffer, packed.coords.buffer], onProgress);
  }

  // `cells`: the coil's cell elements; the worker bins them to the node spacing.
  volume(key, cells, spec, level, onProgress) {
    const copy = new Float64Array(cells); // the cached copy stays usable on this side
    return this.request({ type: 'volume', key, cells: copy, spec, level }, [copy.buffer], onProgress);
  }
}

// Shared by the worker and the in-page fallback.
export function modulesFromPacked({ packed, layers, modules, pins }, onProgress = null) {
  const groups = modules.map(() => []);
  for (const shape of unpackShapes(packed)) {
    const m = Number(shape.hierPath);
    if (Number.isInteger(m) && groups[m]) groups[m].push(shape);
  }
  const coils = []; const others = [];
  modules.forEach((module, m) => {
    const result = windingsOfModule(module, groups[m], layers, pins[m] || []);
    // Loops, not push(...list): a whole layout as one module gives more groups than the argument limit.
    for (const coil of result.windings) coils.push(coil);
    for (const other of result.others) others.push({ ...other, module: module.hierPath });
    if (onProgress) onProgress((m + 1) / modules.length);
  });
  return { coils, others };
}

// Non-winding conductor groups of the modules (shields, rings, single-pin
// conductors) in a few typed arrays: a large module (a whole layout named like
// a passive) can have tens of thousands of them, and typed arrays cross to the
// page without a per-object copy.
const ROLES = ['shield', 'single-pin'];
export function packOthers(others, modules) {
  const moduleIndex = new Map(modules.map((m, k) => [m.hierPath, k]));
  const offsets = new Int32Array(others.length + 1);
  for (let k = 0; k < others.length; k += 1) offsets[k + 1] = offsets[k] + others[k].shapeIndices.length;
  const indices = new Int32Array(offsets[others.length]);
  const boxes = new Float64Array(4 * others.length);
  const info = new Int32Array(3 * others.length); // module, role, pins
  others.forEach((other, k) => {
    indices.set(other.shapeIndices, offsets[k]);
    boxes.set([other.bbox.min[0], other.bbox.min[1], other.bbox.max[0], other.bbox.max[1]], 4 * k);
    info[3 * k] = moduleIndex.has(other.module) ? moduleIndex.get(other.module) : -1;
    info[3 * k + 1] = Math.max(0, ROLES.indexOf(other.role));
    info[3 * k + 2] = other.pins || 0;
  });
  return { count: others.length, offsets, indices, boxes, info };
}

// Rebuilds others [from, to) of a packed list (callers slice large lists).
export function unpackOthers(packed, modules, from = 0, to = packed.count) {
  const out = [];
  for (let k = from; k < to; k += 1) {
    const m = packed.info[3 * k];
    out.push({
      shapeIndices: Array.from(packed.indices.subarray(packed.offsets[k], packed.offsets[k + 1])),
      pins: packed.info[3 * k + 2], role: ROLES[packed.info[3 * k + 1]],
      bbox: { min: [packed.boxes[4 * k], packed.boxes[4 * k + 1]], max: [packed.boxes[4 * k + 2], packed.boxes[4 * k + 3]] },
      module: m >= 0 ? modules[m].hierPath : null,
    });
  }
  return out;
}
