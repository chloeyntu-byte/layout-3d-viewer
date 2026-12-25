// Web Worker of the passives service: name matching over the instance list, and splitting the conductors of
// passive modules into windings. Stateless; the client (viewer/passives.js) terminates it to cancel.
import { packShields, passiveModules, windingsFromPacked } from './passives-model.js';

self.onmessage = ({ data: message }) => {
  const { job } = message;
  try {
    if (message.type === 'match') {
      self.postMessage({ type: 'done', job, result: passiveModules(message.input) });
      return;
    }
    const results = windingsFromPacked(message.input, (fraction) => self.postMessage({ type: 'progress', job, fraction }))
      .map(({ windings, shields }) => ({ windings, shields: packShields(shields) }));
    self.postMessage({ type: 'done', job, result: results },
      results.flatMap(({ shields }) => [shields.offsets.buffer, shields.indices.buffer, shields.boxes.buffer, shields.roles.buffer]));
  } catch (error) {
    self.postMessage({ type: 'error', job, message: String(error?.message || error) });
  }
};
