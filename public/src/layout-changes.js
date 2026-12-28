// What the reloads of a layout changed since a given moment, for `api.layout.changedSince()` (docs/EXTENSION_API.md).
// Pure functions without imports, tested under node.

const KEPT = 12; // reloads; a result older than that is asked to start over

const overlaps = (box, { min, max }, margin) => box[0] <= max[0] + margin && box[2] >= min[0] - margin && box[1] <= max[1] + margin && box[3] >= min[1] - margin;

/**
 * The log of one layout after the other. note(changed) is called with every layout that is on screen: `changed` is null
 * for one that was opened, else { idMap, nets, parts, boxes } of the reload (viewer/reload.js); returns the revision.
 * since(revision) says what is different now, or null when that is not known: another layout, or too long ago.
 */
export function createChangeLog() {
  let revision = 0;
  let steps = []; // { from: revision before it, idMap, nets: Set, parts, boxes: [{ layer, box: [x0, y0, x1, y1] }] }
  return {
    get revision() { return revision; },
    note(changed) {
      revision += 1;
      if (!changed?.idMap || !changed.nets || !changed.parts) steps = [];
      else steps = [...steps, { from: revision - 1, idMap: changed.idMap, nets: new Set(changed.nets), parts: changed.parts, boxes: changed.boxes || [] }].slice(-KEPT);
      return revision;
    },
    since(token) {
      const from = Number(token);
      if (from === revision) return changes([], revision);
      const first = steps.findIndex((step) => step.from === from);
      return first < 0 ? null : changes(steps.slice(first), revision);
    },
  };
}

function changes(steps, revision) {
  const nets = new Set(steps.flatMap((step) => [...step.nets]));
  const part = (name) => steps.some((step) => step.parts[name]);
  // Present numbers of shapes known under the numbers they had then; -1 for one that is gone.
  const map = (indices) => {
    const out = Int32Array.from(indices);
    for (const { idMap } of steps) for (let at = 0; at < out.length; at += 1) if (out[at] >= 0) out[at] = idMap[out[at]] ?? -1;
    return out;
  };
  const touches = ({ nets: keys = null, shapes = null, bbox = null, margin = 0, layers = null } = {}) => {
    if (part('stack')) return true;
    if (keys) for (const key of keys) if (nets.has(key)) return true;
    if (shapes && map(shapes).includes(-1)) return true;
    if (!bbox) return false;
    const wanted = layers && new Set(layers);
    return steps.some((step) => step.boxes.some(({ layer, box }) => (!wanted || wanted.has(layer)) && overlaps(box, bbox, margin)));
  };
  return Object.freeze({
    revision, same: steps.every((step) => !step.boxes.length && Object.values(step.parts).every((value) => !value)),
    nets, parts: { stack: part('stack'), instances: part('instances'), pins: part('pins'), connections: part('connections') }, map, touches,
  });
}
