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
    if (payload.type === 'modules') return { type: 'modules', key: payload.key, ...modulesFromPacked(payload) };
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
    coils.push(...result.windings);
    others.push(...result.others.map((other) => ({ ...other, module: module.hierPath })));
    if (onProgress) onProgress((m + 1) / modules.length);
  });
  return { coils, others };
}
