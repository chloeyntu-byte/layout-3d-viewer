// Magnetic keep-out check: which shapes, grouped by module / device / net, see
// more than a |B| threshold inside the field regions of the coils.
// Pure computation (no DOM, no three.js); runs in node for the tests.
import { MU0, sampleVolume, insideVolume, isMetalLayer, shapesTouch, bboxOverlap } from './em-core.js';

const ACTIVE_DEVICE = /^(mos|nmos|pmos|fet|finfet|bipolar|bjt|npn|pnp|diode|varactor|transistor)/i;
const ACTIVE_SEMANTIC = new Set(['poly', 'active', 'diffusion', 'diff', 'contact', 'gate']);

// Threshold in tesla from { kind: 'dB' (relative to peakT) | 'T' | 'A/m', value }.
export function resolveThresholdT(threshold, peakT) {
  const kind = threshold?.kind || 'dB';
  const value = Number(threshold?.value);
  if (!Number.isFinite(value)) return NaN;
  if (kind === 'T') return value;
  if (kind === 'A/m') return value * MU0;
  return peakT * 10 ** (-Math.abs(value) / 20);
}

function upper(value) {
  return String(value || '').trim().toUpperCase();
}

function layerSemantic(layer) {
  return String(layer?.semantic || layer?.kind || '').toLowerCase();
}

// Points on a shape: up to `maxSamples` footprint vertices, edge midpoints, the
// bbox centre and its edge midpoints (the field peaks at edges and corners).
export function shapeSamplePoints(shape, maxSamples = 24) {
  const points = [];
  const b = shape.bbox;
  const cx = 0.5 * (b.min[0] + b.max[0]);
  const cy = 0.5 * (b.min[1] + b.max[1]);
  points.push([cx, cy], [b.min[0], cy], [b.max[0], cy], [cx, b.min[1]], [cx, b.max[1]]);
  const ring = (shape.footprints || [])[0] || [];
  const budget = Math.max(4, maxSamples - points.length);
  const stride = Math.max(1, Math.ceil((2 * ring.length) / budget));
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i];
    const c = ring[(i + 1) % ring.length];
    if (i % stride === 0) points.push([a[0], a[1]]);
    if ((i + 1) % stride === 0) points.push([0.5 * (a[0] + c[0]), 0.5 * (a[1] + c[1])]);
  }
  return points;
}

function boxDistance3(a, az, b, bz) {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, az[0] - bz[1], bz[0] - az[1]);
  return Math.hypot(dx, dy, dz);
}

// regions: [{ spec, magnitude }] (field volumes, |B| in tesla per node)
// shapes:  api.layout.shapes()-like records (index, layer, hierPath, net, netKey, bbox, footprints)
// coilShapes: the coils' own shapes; coils: [{ center:[x,y], bbox, outerUm }]
// devices: [{ hierPath, kind }] (kind as in deviceScopes)
// Returns { entries, thresholdT, checked } with entries sorted by maxB.
export function keepOutCheck({
  regions, shapes, layers, coilShapes = [], coils = [], devices = [], thresholdT,
  groupBy = 'module', filters = {}, maxSamples = 24, shieldIndices = new Set(),
}) {
  const byName = new Map((layers || []).map((layer) => [upper(layer.name), layer]));
  const zOf = (name) => {
    const layer = byName.get(upper(name));
    return layer ? [Number(layer.zBottomUm), Number(layer.zTopUm)] : null;
  };
  const coilSet = new Set(coilShapes.map((shape) => shape.index));
  const coilBoxes = coilShapes.map((shape) => ({ shape, box: shape.bbox, z: zOf(shape.layer) || [0, 0] }));
  const layerFilter = filters.layers?.length ? new Set(filters.layers.map(upper)) : null;
  const deviceList = (devices || []).filter((d) => d.hierPath).sort((a, b) => b.hierPath.length - a.hierPath.length);
  const deviceOf = (path) => deviceList.find((d) => path === d.hierPath || path.startsWith(`${d.hierPath}/`)) || null;
  const groups = new Map();
  let checked = 0;
  for (const shape of shapes) {
    if (coilSet.has(shape.index)) continue;
    const layerName = upper(shape.layer);
    if (layerFilter && !layerFilter.has(layerName)) continue;
    const z = zOf(layerName);
    if (!z || !Number.isFinite(z[0]) || !Number.isFinite(z[1])) continue;
    const zMid = 0.5 * (z[0] + z[1]);
    let peak = 0; let at = null;
    for (const [x, y] of shapeSamplePoints(shape, maxSamples)) {
      for (const zs of [z[0], zMid, z[1]]) {
        for (const region of regions) {
          if (!insideVolume(region.spec, x, y, zs)) continue;
          const value = sampleVolume(region.spec, region.magnitude, x, y, zs);
          if (value > peak) { peak = value; at = { x, y, zUm: zs }; }
        }
      }
    }
    if (!at) continue;
    checked += 1;
    if (!(peak >= thresholdT)) continue;
    const path = String(shape.hierPath || '');
    const device = deviceOf(path);
    const semantic = layerSemantic(byName.get(layerName));
    const active = !!(device && ACTIVE_DEVICE.test(String(device.kind || ''))) || ACTIVE_SEMANTIC.has(semantic);
    if (filters.activeOnly && !active) continue;
    // Coil leads: conductors that touch a coil conductor directly.
    let lead = false;
    for (const coil of coilBoxes) {
      if (!bboxOverlap(coil.box, shape.bbox, 1e-6)) continue;
      if (Math.abs(coil.z[0] - z[0]) < 1e-6 || Math.max(coil.z[0], z[0]) <= Math.min(coil.z[1], z[1]) + 1e-6) {
        if (shapesTouch(coil.shape, shape)) { lead = true; break; }
      }
    }
    let distance = Infinity;
    for (const coil of coilBoxes) distance = Math.min(distance, boxDistance3(shape.bbox, z, coil.box, coil.z));
    let key; let kind; let scope;
    const netKey = shape.netKey || (shape.net ? `${path}::${shape.net}` : '');
    if (groupBy === 'net' && netKey) { key = `net:${netKey}`; kind = 'net'; scope = shape.net || netKey; }
    else if (groupBy === 'device' && device) { key = `device:${device.hierPath}`; kind = 'device'; scope = device.hierPath; }
    else { key = `module:${path}`; kind = 'module'; scope = path || '(top)'; }
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        key, kind, scope, deviceKind: kind === 'device' ? String(device.kind || '') : (device ? String(device.kind || '') : ''),
        maxB: 0, at: null, shapeCount: 0, minDistanceUm: Infinity, layers: new Set(), nets: new Set(), indices: [], values: [],
        bbox: { min: [Infinity, Infinity], max: [-Infinity, -Infinity] }, active: false, leadShapes: 0, metalShapes: 0, containsCentre: false, shieldShapes: 0,
      };
      groups.set(key, entry);
    }
    entry.shapeCount += 1;
    entry.indices.push(shape.index);
    entry.values.push(peak);
    entry.layers.add(layerName);
    if (shape.net) entry.nets.add(shape.net);
    if (peak > entry.maxB) { entry.maxB = peak; entry.at = at; }
    entry.minDistanceUm = Math.min(entry.minDistanceUm, distance);
    entry.active = entry.active || active;
    if (lead) entry.leadShapes += 1;
    if (shieldIndices.has(shape.index)) entry.shieldShapes += 1;
    if (isMetalLayer(byName.get(layerName))) entry.metalShapes += 1;
    const b = shape.bbox;
    entry.bbox.min[0] = Math.min(entry.bbox.min[0], b.min[0]); entry.bbox.min[1] = Math.min(entry.bbox.min[1], b.min[1]);
    entry.bbox.max[0] = Math.max(entry.bbox.max[0], b.max[0]); entry.bbox.max[1] = Math.max(entry.bbox.max[1], b.max[1]);
    for (const coil of coils) {
      const [cx, cy] = coil.center;
      if (b.min[0] <= cx && cx <= b.max[0] && b.min[1] <= cy && cy <= b.max[1]) entry.containsCentre = true;
    }
  }
  let entries = [...groups.values()].map((entry) => {
    const flags = [];
    if (entry.leadShapes && entry.leadShapes === entry.shapeCount) flags.push('coil-lead');
    // Conductors of a passive module that are not windings (shields, guard rings, unused groups).
    if (entry.shieldShapes && entry.shieldShapes === entry.shapeCount) flags.push('shield');
    // Guard ring / shield: surrounds a coil centre while no shape covers it.
    const ring = coils.some((coil) => {
      const [cx, cy] = coil.center;
      const b = entry.bbox;
      const encloses = b.min[0] < coil.bbox.min[0] && b.max[0] > coil.bbox.max[0] && b.min[1] < coil.bbox.min[1] && b.max[1] > coil.bbox.max[1];
      return encloses && cx > b.min[0] && cx < b.max[0] && cy > b.min[1] && cy < b.max[1] && !entry.containsCentre;
    });
    if (ring) flags.push('guard-ring');
    return {
      key: entry.key, kind: entry.kind, scope: entry.scope, deviceKind: entry.deviceKind, maxB: entry.maxB,
      at: entry.at, shapeCount: entry.shapeCount, minDistanceUm: entry.minDistanceUm,
      layers: [...entry.layers].sort(), nets: [...entry.nets].slice(0, 8).sort(), indices: entry.indices, values: entry.values,
      bbox: entry.bbox, active: entry.active, flags,
    };
  });
  if (filters.ignoreGuardRings) entries = entries.filter((entry) => !entry.flags.includes('guard-ring'));
  if (filters.ignoreCoilLeads) entries = entries.filter((entry) => !entry.flags.includes('coil-lead'));
  if (filters.ignoreShields) entries = entries.filter((entry) => !entry.flags.includes('shield'));
  if (filters.search) {
    const needle = String(filters.search).toLowerCase();
    entries = entries.filter((entry) => entry.scope.toLowerCase().includes(needle) || entry.nets.some((net) => net.toLowerCase().includes(needle)));
  }
  entries.sort((a, b) => b.maxB - a.maxB || a.scope.localeCompare(b.scope));
  return { entries, thresholdT, checked };
}

const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// CSV with |B| in the chosen unit ('T', 'mT', 'uT' or 'A/m').
export function keepOutCsv(result, { unit = 'uT', context = {} } = {}) {
  const scale = unit === 'A/m' ? 1 / MU0 : unit === 'mT' ? 1e3 : unit === 'T' ? 1 : 1e6;
  const header = ['scope', 'kind', 'deviceKind', `maxB_${unit.replace('/', 'per')}`, 'shapes', 'minDistanceUm', 'x', 'y', 'zUm', 'layers', 'nets', 'flags', 'active'];
  const lines = [];
  for (const [key, value] of Object.entries(context)) lines.push(`# ${key}: ${value}`);
  lines.push(`# threshold_${unit.replace('/', 'per')}: ${(result.thresholdT * scale).toPrecision(4)}`);
  lines.push(header.join(','));
  for (const e of result.entries) {
    lines.push([e.scope, e.kind, e.deviceKind, (e.maxB * scale).toPrecision(4), e.shapeCount,
      Number.isFinite(e.minDistanceUm) ? e.minDistanceUm.toFixed(2) : '', e.at?.x.toFixed(3), e.at?.y.toFixed(3), e.at?.zUm.toFixed(3),
      e.layers.join(' '), e.nets.join(' '), e.flags.join(' '), e.active ? 'yes' : 'no'].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function keepOutJson(result, context = {}) {
  return JSON.stringify({
    schema: 'vl3d.em-keepout.v1', ...context, thresholdT: result.thresholdT, checkedShapes: result.checked,
    entries: result.entries.map(({ indices, values, ...entry }) => ({ ...entry, shapeIndices: indices })),
  }, null, 1);
}
