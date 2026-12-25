// Excitation documents (vl3d.excitation.v1 and .v2, docs/EXCITATION.md): validation and conductor lookup.
// Pure functions (no DOM, no three.js); unit-tested in Node. Nothing here invents missing values.

export const EXCITATION_SCHEMA = 'vl3d.excitation.v1';
// v2 = v1 plus waveform statistics per terminal and references to a waveform file (which nothing here opens).
export const EXCITATION_SCHEMA_V2 = 'vl3d.excitation.v2';
export const WAVEFORMS_SCHEMA = 'vl3d.waveforms.v1';
export const EXCITATION_SOURCES = Object.freeze(['default', 'user', 'file', 'simulation']);
const TERMINAL_KEYS = new Set(['id', 'pin', 'net', 'at', 'shapeIndex', 'currentA', 'currentRmsA', 'voltageV', 'phaseDeg', 'note']);
const V2_TERMINAL_KEYS = new Set([...TERMINAL_KEYS, 'currentAvgA', 'currentPeakA', 'waveform']);
const MAX_TERMINALS = 4096;
const MAX_TERMINALS_V2 = 65536; // a simulation lists every device terminal

function invalid(path, message) {
  const error = new Error(`Excitation ${path}: ${message}`);
  error.code = 'VL3D-E2025';
  error.field = path;
  return error;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function text(value, path, { required = false, max = 512 } = {}) {
  if (value == null) {
    if (required) throw invalid(path, 'is required');
    return undefined;
  }
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max) throw invalid(path, `must be a string of at most ${max} characters`);
  return value;
}

function number(value, path, { positive = false, nonNegative = false } = {}) {
  if (value == null) return undefined;
  if (nonNegative && (!finite(value) || value < 0)) throw invalid(path, 'must be zero or a positive number');
  if (!finite(value) || (positive && value <= 0)) throw invalid(path, positive ? 'must be a positive number' : 'must be a finite number');
  return value;
}

// Returns a normalised deep copy; throws an Error with code VL3D-E2025 and `field` naming the bad path.
export function validateExcitation(document, options = {}) {
  if (!isObject(document)) throw invalid('(document)', 'must be a JSON object');
  const v2 = document.schema === EXCITATION_SCHEMA_V2;
  if (document.schema !== EXCITATION_SCHEMA && !v2) throw invalid('schema', `must be "${EXCITATION_SCHEMA}" or "${EXCITATION_SCHEMA_V2}"`);
  const maxTerminals = v2 ? MAX_TERMINALS_V2 : MAX_TERMINALS;
  const terminalKeys = v2 ? V2_TERMINAL_KEYS : TERMINAL_KEYS;
  const source = options.source ?? document.source ?? 'user';
  if (!EXCITATION_SOURCES.includes(source)) throw invalid('source', `must be one of ${EXCITATION_SOURCES.join(', ')}`);
  const result = { schema: document.schema, source };
  const label = text(document.label, 'label');
  if (label !== undefined) result.label = label;
  const frequencyHz = number(document.frequencyHz, 'frequencyHz', { positive: true });
  if (frequencyHz !== undefined) result.frequencyHz = frequencyHz;
  if (v2 && document.waveforms != null) {
    if (!isObject(document.waveforms)) throw invalid('waveforms', 'must be an object with schema and path');
    if (document.waveforms.schema !== WAVEFORMS_SCHEMA) throw invalid('waveforms.schema', `must be "${WAVEFORMS_SCHEMA}"`);
    result.waveforms = { ...document.waveforms, path: text(document.waveforms.path, 'waveforms.path', { required: true, max: 4096 }) };
  }
  if (!Array.isArray(document.terminals)) throw invalid('terminals', 'must be an array');
  if (document.terminals.length > maxTerminals) throw invalid('terminals', `must have at most ${maxTerminals} entries`);
  const ids = new Set();
  result.terminals = document.terminals.map((terminal, index) => {
    const path = `terminals[${index}]`;
    if (!isObject(terminal)) throw invalid(path, 'must be an object');
    const copy = {};
    const id = text(terminal.id, `${path}.id`, { required: true, max: 128 });
    if (ids.has(id)) throw invalid(`${path}.id`, `duplicates terminal "${id}"`);
    ids.add(id);
    copy.id = id;
    if (terminal.pin != null) {
      if (!isObject(terminal.pin)) throw invalid(`${path}.pin`, 'must be an object with name and optional hierPath');
      copy.pin = { name: text(terminal.pin.name, `${path}.pin.name`, { required: true }) };
      const hierPath = text(terminal.pin.hierPath, `${path}.pin.hierPath`, { max: 4096 });
      if (hierPath !== undefined) copy.pin.hierPath = hierPath;
    }
    const net = text(terminal.net, `${path}.net`, { max: 1024 });
    if (net !== undefined) copy.net = net;
    if (terminal.at != null) {
      if (!isObject(terminal.at)) throw invalid(`${path}.at`, 'must be an object with x, y and optional layer');
      if (!finite(terminal.at.x)) throw invalid(`${path}.at.x`, 'must be a finite number (um)');
      if (!finite(terminal.at.y)) throw invalid(`${path}.at.y`, 'must be a finite number (um)');
      copy.at = { x: terminal.at.x, y: terminal.at.y };
      const layer = text(terminal.at.layer, `${path}.at.layer`, { max: 128 });
      if (layer !== undefined) copy.at.layer = layer;
    }
    if (terminal.shapeIndex != null) {
      if (!Number.isInteger(terminal.shapeIndex) || terminal.shapeIndex < 0) throw invalid(`${path}.shapeIndex`, 'must be a non-negative integer');
      copy.shapeIndex = terminal.shapeIndex;
    }
    if (!copy.pin && copy.net === undefined && !copy.at && copy.shapeIndex === undefined) {
      throw invalid(path, 'needs one of pin, net, at or shapeIndex to locate it');
    }
    for (const key of ['currentA', 'currentRmsA', 'voltageV', 'phaseDeg']) {
      const value = number(terminal[key], `${path}.${key}`, { positive: key === 'currentRmsA' && !v2, nonNegative: key === 'currentRmsA' && v2 });
      if (value !== undefined) copy[key] = value;
    }
    if (v2) {
      const average = number(terminal.currentAvgA, `${path}.currentAvgA`);
      const peak = number(terminal.currentPeakA, `${path}.currentPeakA`, { nonNegative: true });
      if (average !== undefined) copy.currentAvgA = average;
      if (peak !== undefined) copy.currentPeakA = peak;
      if (terminal.waveform != null) {
        const wave = terminal.waveform;
        if (!isObject(wave)) throw invalid(`${path}.waveform`, 'must be an object with index and optional file');
        if (!Number.isInteger(wave.index) || wave.index < 0) throw invalid(`${path}.waveform.index`, 'must be a non-negative integer (row of the waveform matrix)');
        const file = text(wave.file, `${path}.waveform.file`, { max: 4096 });
        if (file === undefined && !result.waveforms) throw invalid(`${path}.waveform.file`, 'is required when the document has no waveforms.path');
        copy.waveform = { ...(file !== undefined ? { file } : {}), index: wave.index };
      }
    }
    if (terminal.note != null) copy.note = text(terminal.note, `${path}.note`, { max: 1024 });
    for (const key of Object.keys(terminal)) if (!terminalKeys.has(key)) copy[key] = terminal[key];
    return copy;
  });
  if (document.limits != null) {
    if (!isObject(document.limits)) throw invalid('limits', 'must be an object keyed by layer name');
    result.limits = {};
    for (const [layer, limit] of Object.entries(document.limits)) {
      const path = `limits.${layer}`;
      if (!isObject(limit)) throw invalid(path, 'must be an object');
      const entry = {};
      const jMax = number(limit.jMaxMaPerUm, `${path}.jMaxMaPerUm`, { positive: true });
      const iMax = number(limit.iMaxMaPerCut, `${path}.iMaxMaPerCut`, { positive: true });
      if (jMax !== undefined) entry.jMaxMaPerUm = jMax;
      if (iMax !== undefined) entry.iMaxMaPerCut = iMax;
      for (const [key, value] of Object.entries(limit)) if (!(key in entry)) entry[key] = value;
      result.limits[layer] = entry;
    }
  }
  return result;
}

const inside = (bbox, x, y, slack = 1e-9) => Boolean(bbox) && x >= bbox.min[0] - slack && x <= bbox.max[0] + slack
  && y >= bbox.min[1] - slack && y <= bbox.max[1] + slack;
const overlaps = (a, b) => Boolean(a && b) && a.min[0] <= b.max[0] && a.max[0] >= b.min[0] && a.min[1] <= b.max[1] && a.max[1] >= b.min[1];

// Terminals of `document` that sit on the conductor given as a scoped net key ("path::NET") or a list of
// shape indices. `context`: { shapes (viewer shapes with bbox/layer/net/netKey/hierPath), pins (index pins) }.
// Every returned terminal carries `locatedBy` ('net' | 'pin' | 'shapeIndex' | 'at').
export function terminalsForConductor(document, target, context) {
  if (!document?.terminals?.length) return [];
  const shapes = context?.shapes || [];
  const pins = context?.pins || [];
  let members;
  let netKey = null;
  if (typeof target === 'string') {
    netKey = target;
    members = shapes.filter((shape) => shape?.netKey === target);
  } else {
    const wanted = new Set([...(target || [])].map(Number));
    members = [...wanted].map((index) => shapes[index]).filter(Boolean);
  }
  const memberIndices = new Set(members.map((shape) => shape.shapeIndex));
  // Pins by name, built once per call and only when needed: a v2 document can list tens of thousands of terminals.
  let pinsByName = null;
  const pinsNamed = (name) => {
    if (!pinsByName) {
      pinsByName = new Map();
      for (const pin of pins) for (const key of new Set([pin.terminal, pin.name])) {
        if (key == null) continue;
        if (!pinsByName.has(key)) pinsByName.set(key, []);
        pinsByName.get(key).push(pin);
      }
    }
    return pinsByName.get(name) || [];
  };
  const netName = netKey ? netKey.slice(netKey.lastIndexOf('::') + 2) : null;
  const netScope = netKey && netKey.includes('::') ? netKey.slice(0, netKey.lastIndexOf('::')) : null;
  const result = [];
  for (const terminal of document.terminals) {
    let locatedBy = null;
    if (terminal.shapeIndex != null && memberIndices.has(terminal.shapeIndex)) locatedBy = 'shapeIndex';
    if (!locatedBy && terminal.pin) {
      const pin = pinsNamed(terminal.pin.name).find((candidate) => terminal.pin.hierPath == null || candidate.hierPath === terminal.pin.hierPath);
      if (pin && ((netKey && pin.netKey === netKey)
        || members.some((shape) => shape.layer === pin.layer && overlaps(shape.bbox, pin.bbox)))) locatedBy = 'pin';
    }
    if (!locatedBy && terminal.at) {
      const layer = terminal.at.layer ? String(terminal.at.layer).toUpperCase() : null;
      if (members.some((shape) => (!layer || shape.layer === layer) && inside(shape.bbox, terminal.at.x, terminal.at.y))) locatedBy = 'at';
    }
    if (!locatedBy && terminal.net != null && netName != null && terminal.net === netName
      && (netScope == null || !terminal.pin?.hierPath || terminal.pin.hierPath === netScope)) locatedBy = 'net';
    if (locatedBy) result.push({ ...terminal, locatedBy });
  }
  return result;
}
