// Section ruler geometry: what a vertical cut line meets, in layout micrometres. Pure functions, no
// Three.js and no DOM (tests/backend/test_section_ruler.mjs).
//
// The cut line is { p : n·p = offset } with n = normalFromAngle(angleDeg) (section-math.js). Points on
// it are addressed by u = t·p with the tangent t = (-n.y, n.x), so differences of u are true lengths.
import { normalFromAngle } from './section-math.js';

export function sectionTangent(angleDeg) {
  const [nx, ny] = normalFromAngle(angleDeg);
  return [-ny, nx];
}

export function uOf(x, y, angleDeg) {
  const [tx, ty] = sectionTangent(angleDeg);
  return tx * x + ty * y;
}

// Layout point of (offset, u): the inverse of n·p = offset, t·p = u.
export function pointOnSection(u, angleDeg, offset) {
  const [nx, ny] = normalFromAngle(angleDeg);
  return [nx * offset - ny * u, ny * offset + nx * u];
}

// Even-odd intervals [u0, u1] where the cut line runs inside a closed ring. A vertex on the line is
// counted on one side only (half-open rule), so touching a corner gives nothing and a keyholed polygon
// (a hole joined by a double edge) opens and closes correctly.
export function cutRing(ring, angleDeg, offset) {
  const [nx, ny] = normalFromAngle(angleDeg);
  const crossings = [];
  const count = ring.length;
  for (let index = 0; index < count; index += 1) {
    const a = ring[index], b = ring[(index + 1) % count];
    const da = nx * a[0] + ny * a[1] - offset, db = nx * b[0] + ny * b[1] - offset;
    if ((da >= 0) === (db >= 0)) continue;
    const t = da / (da - db);
    crossings.push(-ny * (a[0] + (b[0] - a[0]) * t) + nx * (a[1] + (b[1] - a[1]) * t));
  }
  crossings.sort((first, second) => first - second);
  const intervals = [];
  for (let index = 0; index + 1 < crossings.length; index += 2) {
    if (crossings[index + 1] > crossings[index]) intervals.push([crossings[index], crossings[index + 1]]);
  }
  return intervals;
}

// True when the cut line can meet a bounding box { min:[x,y], max:[x,y] }.
export function lineMeetsBox(bbox, angleDeg, offset) {
  const [nx, ny] = normalFromAngle(angleDeg);
  const cx = (bbox.min[0] + bbox.max[0]) / 2, cy = (bbox.min[1] + bbox.max[1]) / 2;
  const reach = Math.abs(nx) * (bbox.max[0] - bbox.min[0]) / 2 + Math.abs(ny) * (bbox.max[1] - bbox.min[1]) / 2;
  return Math.abs(nx * cx + ny * cy - offset) <= reach;
}

// Union of intervals; pieces closer than `join` (abutting or overlapping shapes) become one.
export function mergeIntervals(intervals, join = 1e-6) {
  const sorted = intervals.map(([a, b]) => [Math.min(a, b), Math.max(a, b)]).sort((first, second) => first[0] - second[0]);
  const merged = [];
  for (const [a, b] of sorted) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + join) last[1] = Math.max(last[1], b); else merged.push([a, b]);
  }
  return merged;
}

// Widths of merged intervals and spacings between neighbours: [{ kind:'width'|'space', u0, u1, um }].
export function dimensionsOf(merged) {
  const result = [];
  merged.forEach(([u0, u1], index) => {
    result.push({ kind: 'width', u0, u1, um: u1 - u0 });
    const next = merged[index + 1];
    if (next) result.push({ kind: 'space', u0: u1, u1: next[0], um: next[0] - u1 });
  });
  return result;
}

// Which dimensions to draw: inside the visible range [min, max] (µm along the cut), at least `minPx`
// wide on screen, at most `limit`; the widest win. `pixels(item)` gives the projected length when the
// view is in perspective, else `pxPerUm` applies. Zooming in lets more of them qualify.
export function selectDimensions(dimensions, { pxPerUm = 1, pixels = (item) => item.um * pxPerUm, range = null, minPx = 26, limit = 24 }) {
  const candidates = dimensions.filter((item) => pixels(item) >= minPx
    && (!range || (item.u0 >= range[0] && item.u1 <= range[1])));
  candidates.sort((first, second) => second.um - first.um || first.u0 - second.u0);
  return candidates.slice(0, limit).sort((first, second) => first.u0 - second.u0);
}

/**
 * The layer column of a section: [{ name, z0, z1, thickness, approximate, sheetResistance?, gapBelow?,
 * below? }] bottom to top. `layers`: { name, z0, z1, conductor, metal, approximate, sheetResistance?,
 * conductivity? }. gapBelow is the dielectric height from the top of the next lower metal to the bottom
 * of this one (null for overlapping heights). Sheet resistance comes from the data (Rs, or 1/(σ·t)); it
 * is absent when neither is given.
 */
export function layerColumn(layers) {
  const rows = layers.filter((layer) => Number.isFinite(layer.z0) && layer.z1 > layer.z0)
    .map((layer) => {
      const thickness = layer.z1 - layer.z0;
      const row = { name: layer.name, z0: layer.z0, z1: layer.z1, thickness, metal: Boolean(layer.metal), approximate: Boolean(layer.approximate) };
      if (layer.sheetResistance > 0) row.sheetResistance = layer.sheetResistance;
      else if (layer.conductivity > 0) { row.sheetResistance = 1 / (layer.conductivity * thickness * 1e-6); row.sheetResistanceFrom = 'conductivity'; }
      return row;
    })
    .sort((first, second) => first.z0 - second.z0 || first.z1 - second.z1);
  let below = null;
  for (const row of rows) {
    if (!row.metal) continue;
    if (below) { row.gapBelow = row.z0 >= below.z1 - 1e-9 ? Math.max(0, row.z0 - below.z1) : null; row.below = below.name; }
    if (!below || row.z1 > below.z1) below = row;
  }
  return rows;
}

// Distances between two points of the section plane given as (u, z) in µm.
export function measureOnSection(first, second) {
  const along = second.u - first.u, vertical = second.zUm - first.zUm;
  return { horizontalUm: Math.abs(along), verticalUm: Math.abs(vertical), distanceUm: Math.hypot(along, vertical) };
}

// Rows of a vertical label column pushed apart so no two are closer than `gap` px, staying in
// [top, bottom]: returns the adjusted centre y per input (input order kept). Null entries are dropped
// labels when the column is too short for all of them (the last ones by `priority`).
export function spreadColumn(centers, { gap, top, bottom, priority = null }) {
  const capacity = Math.max(0, Math.floor((bottom - top) / gap) + 1);
  let order = centers.map((y, index) => ({ y, index, rank: priority ? priority[index] : 0 }));
  if (order.length > capacity) order = [...order].sort((a, b) => b.rank - a.rank || a.index - b.index).slice(0, capacity);
  order.sort((a, b) => a.y - b.y || a.index - b.index);
  const result = centers.map(() => null);
  let previous = top - gap;
  for (const item of order) { item.at = Math.max(item.y, previous + gap); previous = item.at; }
  let next = bottom + gap;
  for (let index = order.length - 1; index >= 0; index -= 1) { order[index].at = Math.min(order[index].at, next - gap); next = order[index].at; }
  for (const item of order) result[item.index] = item.at;
  return result;
}
