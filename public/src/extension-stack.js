// Physical height (um) <-> world Y mapping for the extension API (no DOM, no three.js; unit-tested in Node).
// The viewer places every routing layer between a visual bottom and top face; the mapping runs through
// those faces piecewise-linearly, so a point on a layer face lands exactly on the rendered face for any
// Z scale or stack spreading, and heights between layers interpolate between the adjacent faces.

// faces: [{ zBottomUm, zTopUm, y0, y1 }] for the layers that define the stack (auxiliary layers excluded).
// fallbackSlope: world units per um used outside the stack and when no face is usable.
export function buildZMap(faces, fallbackSlope = 1) {
  const points = [];
  for (const face of faces || []) {
    const pairs = [[Number(face.zBottomUm), Number(face.y0)], [Number(face.zTopUm), Number(face.y1)]];
    for (const [z, y] of pairs) if (Number.isFinite(z) && Number.isFinite(y)) points.push([z, y]);
  }
  points.sort((first, second) => first[0] - second[0] || first[1] - second[1]);
  const knots = [];
  for (const [z, y] of points) {
    const last = knots[knots.length - 1];
    if (last && Math.abs(last[0] - z) <= 1e-9) {
      // Coincident faces (a top shared with the next bottom): keep the higher visual height so the
      // mapping stays a function; equal heights are the common case.
      last[1] = Math.max(last[1], y);
      continue;
    }
    if (last && y < last[1]) continue; // a parallel/overlapping layer must not fold the mapping back
    knots.push([z, y]);
  }
  const slope = Number.isFinite(fallbackSlope) && fallbackSlope > 0 ? fallbackSlope : 1;
  const z = Float64Array.from(knots, (knot) => knot[0]);
  const y = Float64Array.from(knots, (knot) => knot[1]);
  const edgeSlope = (first, second) => {
    if (knots.length < 2) return slope;
    const dz = z[second] - z[first];
    const dy = y[second] - y[first];
    return dz > 0 && dy > 0 ? dy / dz : slope;
  };
  return Object.freeze({
    z, y, slope,
    lowSlope: edgeSlope(0, 1),
    highSlope: edgeSlope(knots.length - 2, knots.length - 1),
  });
}

function segmentIndex(values, target) {
  let low = 0;
  let high = values.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (values[middle] <= target) low = middle;
    else high = middle;
  }
  return low;
}

export function zToY(map, zUm) {
  const value = Number(zUm);
  if (!Number.isFinite(value)) return Number.NaN;
  const { z, y } = map;
  if (!z.length) return value * map.slope;
  if (z.length === 1) return y[0] + (value - z[0]) * map.slope;
  if (value <= z[0]) return y[0] + (value - z[0]) * map.lowSlope;
  const last = z.length - 1;
  if (value >= z[last]) return y[last] + (value - z[last]) * map.highSlope;
  const index = segmentIndex(z, value);
  const span = z[index + 1] - z[index];
  return span > 0 ? y[index] + (y[index + 1] - y[index]) * (value - z[index]) / span : y[index];
}

export function yToZ(map, worldY) {
  const value = Number(worldY);
  if (!Number.isFinite(value)) return Number.NaN;
  const { z, y } = map;
  if (!z.length) return value / map.slope;
  if (z.length === 1) return z[0] + (value - y[0]) / map.slope;
  if (value <= y[0]) return z[0] + (value - y[0]) / map.lowSlope;
  const last = y.length - 1;
  if (value >= y[last]) return z[last] + (value - y[last]) / map.highSlope;
  const index = segmentIndex(y, value);
  const span = y[index + 1] - y[index];
  return span > 0 ? z[index] + (z[index + 1] - z[index]) * (value - y[index]) / span : z[index];
}

const ELECTRICAL_KEYS = ['conductivitySPerM', 'sheetResistanceOhmSq', 'resistancePerCutOhm'];

// Optional electrical technology values of one layer record (flat keys or a nested `electrical` object).
// Free-form keys of a layer's `electrical` object are passed through as-is (JSON copy); the four known
// keys are validated, and an explicit top-level value on the layer wins over the nested one.
export function electricalProperties(layer) {
  const nested = layer?.electrical && typeof layer.electrical === 'object' && !Array.isArray(layer.electrical) ? layer.electrical : null;
  let result = {};
  if (nested) {
    try { result = JSON.parse(JSON.stringify(nested)) || {}; } catch { result = {}; }
    for (const key of [...ELECTRICAL_KEYS, 'cutSizeUm']) delete result[key];
  }
  const sources = [layer, nested].filter((source) => source && typeof source === 'object');
  for (const key of ELECTRICAL_KEYS) {
    for (const source of sources) {
      const value = source[key];
      if (value != null && value !== '' && Number.isFinite(Number(value)) && Number(value) > 0) { result[key] = Number(value); break; }
    }
  }
  for (const source of sources) {
    const cut = source.cutSizeUm;
    const pair = Array.isArray(cut) ? cut.map(Number) : (Number.isFinite(Number(cut)) && Number(cut) > 0 ? [Number(cut), Number(cut)] : null);
    if (pair && pair.length === 2 && pair.every((value) => Number.isFinite(value) && value > 0)) { result.cutSizeUm = pair; break; }
  }
  return result;
}

export function normalizedDielectrics(technology) {
  const entries = Array.isArray(technology?.dielectrics) ? technology.dielectrics : [];
  return entries.map((entry) => ({
    ...(entry?.name ? { name: String(entry.name) } : {}),
    zBottomUm: Number(entry?.zBottomUm),
    zTopUm: Number(entry?.zTopUm),
    epsilonR: Number(entry?.epsilonR),
  })).filter((entry) => Number.isFinite(entry.zBottomUm) && Number.isFinite(entry.zTopUm)
    && entry.zTopUm > entry.zBottomUm && Number.isFinite(entry.epsilonR) && entry.epsilonR > 0)
    .sort((first, second) => first.zBottomUm - second.zBottomUm);
}

export function normalizedSubstrate(technology) {
  const value = technology?.substrate;
  if (!value || typeof value !== 'object') return null;
  const zTopUm = Number(value.zTopUm ?? 0);
  if (!Number.isFinite(zTopUm)) return null;
  const result = { zTopUm };
  if (Number.isFinite(Number(value.epsilonR)) && Number(value.epsilonR) > 0) result.epsilonR = Number(value.epsilonR);
  if (Number.isFinite(Number(value.resistivityOhmCm)) && Number(value.resistivityOhmCm) > 0) result.resistivityOhmCm = Number(value.resistivityOhmCm);
  return result;
}
