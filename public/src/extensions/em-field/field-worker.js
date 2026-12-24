// Web Worker for the EM overlay: coil current solve and Biot-Savart volumes.
// Stateless: every request carries its inputs, so the client can terminate a
// stale job and start a fresh worker at any time.
import { analyzeCoil, fieldVolume, volumeElements, recognizeCoils, unpackShapes } from '../../analysis/em-core.js';
import { modulesFromPacked, packOthers } from './compute.js';
import { passiveModules } from '../../analysis/passive-names.js';

self.onmessage = (event) => {
  const message = event.data || {};
  const { job, key } = message;
  try {
    if (message.type === 'analyze') {
      const result = analyzeCoil(message.shapes, message.layers, message.ports, message.options || {});
      const { elements, cells } = result;
      self.postMessage({ type: 'analysis', job, key, elements, cells, summary: summarize(result) }, [elements.buffer, cells.buffer]);
    } else if (message.type === 'match') {
      self.postMessage({ type: 'match', job, key, modules: passiveModules(message.input) });
    } else if (message.type === 'modules') {
      const result = modulesFromPacked(message, (fraction) => self.postMessage({ type: 'progress', job, key, fraction }));
      const others = packOthers(result.others, message.modules);
      self.postMessage({ type: 'modules', job, key, coils: result.coils, others },
        [others.offsets.buffer, others.indices.buffer, others.boxes.buffer, others.info.buffer]);
    } else if (message.type === 'recognize') {
      const shapes = unpackShapes(message.packed);
      let last = -1;
      const coils = recognizeCoils({
        shapes, layers: message.layers, devices: message.devices, pins: message.pins, synonyms: message.synonyms || undefined,
        onProgress: (done, total) => {
          const fraction = total ? done / total : 1;
          if (fraction - last < 0.05 && fraction < 1) return;
          last = fraction;
          self.postMessage({ type: 'progress', job, key, fraction });
        },
      });
      self.postMessage({ type: 'recognition', job, key, coils: [...coils], stats: coils.stats });
    } else if (message.type === 'volume') {
      let last = 0;
      const sources = message.cells ? volumeElements(message.cells, message.spec, { maxCount: message.maxSources || null }) : message.elements;
      const field = fieldVolume(sources, message.spec, {
        onProgress: (fraction) => {
          if (fraction - last < 0.1 && fraction < 1) return;
          last = fraction;
          self.postMessage({ type: 'progress', job, key, fraction });
        },
      });
      self.postMessage({ type: 'volume', job, key, level: message.level, field }, [field.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: 'error', job, key, message: String(error?.message || error), code: error?.code || 'EM-WORKER' });
  }
};

export function summarize(result) {
  return {
    resistanceOhm: result.resistanceOhm, inductanceH: result.inductanceH, unknowns: result.unknowns,
    cellUm: result.cellUm, iterations: result.iterations, residual: result.residual,
    blockCells: result.blockCells, elementCount: result.elements.length / 7, timingsMs: result.timingsMs,
  };
}
