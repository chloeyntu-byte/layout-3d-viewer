// Electromagnetic estimates for passive devices drawn in a layout.
//
// Pure computation (no DOM, no three.js) so it runs in the browser, in a Web
// Worker and under node for the regression tests. Lengths are micrometres
// unless a name says otherwise; conductivity is S/m; currents are amperes.
//
// Model summary (see docs/EM_OVERLAY.md):
//   * skin depth            delta = sqrt(2 / (omega mu0 mur sigma))
//   * thick-conductor Rac   Rac/Rdc ~ (t/delta) / (1 - exp(-t/delta))
//   * current distribution  each coil is rasterised into thin conductive sheets
//                           (one 2-D grid per metal layer, sheet conductance
//                           sigma*t, vias join layers) and the DC Laplace problem
//                           between its two ports is solved with preconditioned CG
//   * field                 magnetostatic Biot-Savart sum of the sheet currents
//   * inductance            partial-element Neumann double sum of the same currents
// No substrate eddy currents, no proximity effect, no displacement current.

export const MU0 = 4e-7 * Math.PI;
// Generic textbook bulk values, not process data.
export const TEXTBOOK_CONDUCTIVITY = Object.freeze({
  copper: 5.8e7, aluminium: 3.5e7, tungsten: 1.8e7, gold: 4.1e7, silver: 6.3e7, cobalt: 1.6e7, ruthenium: 1.4e7,
});
const MATERIAL_ALIASES = Object.freeze({ cu: 'copper', al: 'aluminium', aluminum: 'aluminium', w: 'tungsten', au: 'gold', ag: 'silver', co: 'cobalt', ru: 'ruthenium' });

// Material name from a layer's free-form `electrical.material` (null when unknown).
export function layerMaterial(layer) {
  const raw = String(layer?.electrical?.material || '').trim().toLowerCase();
  if (!raw) return null;
  const name = MATERIAL_ALIASES[raw] || raw;
  return TEXTBOOK_CONDUCTIVITY[name] ? name : null;
}

// Device kinds (from deviceScopes or user patterns) that mean a coil. Configurable.
export const DEFAULT_DEVICE_SYNONYMS = Object.freeze({
  inductor: ['inductor', 'ind', 'spiral', 'coil', 'symind'],
  transformer: ['transformer', 'xfmr', 'trafo', 'balun'],
});

// 'inductor' | 'transformer' | null for a device kind string (case-insensitive,
// exact synonym or synonym followed by digits/underscore, e.g. 'ind_sym', 'xfmr2').
export function coilKindOf(kind, synonyms = DEFAULT_DEVICE_SYNONYMS) {
  const value = String(kind || '').trim().toLowerCase();
  if (!value) return null;
  for (const [target, words] of Object.entries(synonyms || {})) {
    for (const word of words || []) {
      const w = String(word).toLowerCase();
      if (value === w || new RegExp(`^${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9_-]`).test(value)) return target;
    }
  }
  return null;
}
// Mean of 1/r over two points drawn uniformly from a unit square.
const SQUARE_MEAN_INVERSE_DISTANCE = 2.9732;
// Biot-Savart prefactor with lengths in um, current moments in A*um -> tesla.
const BIOT_UM = 0.1;
// Neumann prefactor mu0/(4 pi) in H/um.
const NEUMANN_UM = 1e-13;

// ---------------------------------------------------------------------------
// Skin depth
// ---------------------------------------------------------------------------

export function skinDepthUm(frequencyHz, sigma, mur = 1) {
  const f = Number(frequencyHz);
  const s = Number(sigma);
  if (!(f > 0) || !(s > 0)) return Infinity;
  return 1e6 * Math.sqrt(2 / (2 * Math.PI * f * MU0 * Number(mur || 1) * s));
}

// One-sided thick-conductor approximation: current flows in an exponentially
// decaying layer below one face. Exact limits 1 (t << delta) and t/delta
// (t >> delta). Intended for wide strips (w >> t); it ignores current crowding
// at the strip edges and the proximity effect of neighbouring turns, so it is
// a lower bound for tightly wound spirals at high frequency.
export function racOverRdc(tOverDelta) {
  const x = Number(tOverDelta);
  if (!(x > 1e-6)) return 1;
  if (!Number.isFinite(x)) return Infinity;
  return x / (1 - Math.exp(-x));
}

function nameTokens(name) {
  return String(name || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}

// Aluminium-looking top layers: tokens that start with AL / AP or contain RDL.
export function looksLikeAluminium(name) {
  return nameTokens(name).some((token) => /^(AL|AP)/.test(token) || token.includes('RDL'));
}

export function layerThicknessUm(layer) {
  const explicit = Number(layer?.thicknessUm);
  if (explicit > 0) return explicit;
  const top = Number(layer?.zTopUm);
  const bottom = Number(layer?.zBottomUm);
  return top > bottom ? top - bottom : 0;
}

// Conductivity of one stack layer: user override > profile conductivity >
// derived from sheet resistance > textbook value of `electrical.material` >
// textbook value guessed from the layer name (last resort, flagged 'name') >
// copper. Only the first three are process data; the rest are 'assumed'.
export function layerConductivity(layer, overrides = {}) {
  const name = String(layer?.name || '');
  const override = Number(overrides?.[name]);
  if (override > 0) return { sigma: override, source: 'user', assumed: false, material: 'user' };
  const electrical = layer?.electrical || {};
  const sigma = Number(electrical.conductivitySPerM);
  if (sigma > 0) return { sigma, source: 'profile', assumed: false, material: 'profile' };
  const sheet = Number(electrical.sheetResistanceOhmSq);
  const thickness = layerThicknessUm(layer);
  if (sheet > 0 && thickness > 0) {
    return { sigma: 1 / (sheet * thickness * 1e-6), source: 'sheet', assumed: false, material: 'profile' };
  }
  const material = layerMaterial(layer);
  if (material) return { sigma: TEXTBOOK_CONDUCTIVITY[material], source: 'material', assumed: true, material };
  if (looksLikeAluminium(name)) return { sigma: TEXTBOOK_CONDUCTIVITY.aluminium, source: 'name', assumed: true, material: 'aluminium' };
  return { sigma: TEXTBOOK_CONDUCTIVITY.copper, source: 'assumed', assumed: true, material: 'copper' };
}

function layerSemantic(layer) {
  return String(layer?.semantic || layer?.kind || '').toLowerCase();
}

export function isMetalLayer(layer) {
  return layerSemantic(layer) === 'metal';
}

export function isViaLayer(layer) {
  const semantic = layerSemantic(layer);
  return semantic === 'via' || semantic === 'contact' || semantic === 'cut';
}

// Rows for every metal layer, top first.
export function skinTable(layers, frequencyHz, overrides = {}) {
  return (layers || []).filter(isMetalLayer).map((layer) => {
    const conductivity = layerConductivity(layer, overrides);
    const tUm = layerThicknessUm(layer);
    const deltaUm = skinDepthUm(frequencyHz, conductivity.sigma);
    const tOverDelta = Number.isFinite(deltaUm) && deltaUm > 0 ? tUm / deltaUm : 0;
    return {
      name: layer.name, tUm, sigma: conductivity.sigma, sigmaSource: conductivity.source,
      assumed: conductivity.assumed, material: conductivity.material, deltaUm, tOverDelta,
      racOverRdc: racOverRdc(tOverDelta), zBottomUm: Number(layer.zBottomUm), zTopUm: Number(layer.zTopUm),
      regime: tOverDelta > 2 ? 'skin' : (tOverDelta > 1 ? 'transition' : 'uniform'),
    };
  }).sort((a, b) => (b.zTopUm || 0) - (a.zTopUm || 0));
}

// Current-sheet expression (Mohan et al., IEEE JSSC 1999) for planar spirals.
const MOHAN = {
  square: [1.27, 2.07, 0.18, 0.13], hexagon: [1.09, 2.23, 0.0, 0.17],
  octagon: [1.07, 2.29, 0.0, 0.19], circle: [1.0, 2.46, 0.0, 0.2],
};
export function mohanInductanceH({ turns, outerUm, innerUm, shape = 'octagon' }) {
  const n = Number(turns);
  const dout = Number(outerUm);
  const din = Number(innerUm);
  if (!(n > 0) || !(dout > 0) || !(din >= 0) || din >= dout) return NaN;
  const [c1, c2, c3, c4] = MOHAN[shape] || MOHAN.octagon;
  const davg = 0.5 * (dout + din) * 1e-6;
  const rho = (dout - din) / (dout + din);
  return MU0 * n * n * davg * c1 / 2 * (Math.log(c2 / rho) + c3 * rho + c4 * rho * rho);
}

// ---------------------------------------------------------------------------
// Polygon helpers
// ---------------------------------------------------------------------------

export function ringArea(ring) {
  let area = 0;
  for (let i = 0, n = ring.length; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2;
}

function shapeRings(shape) {
  const rings = [];
  for (const ring of shape?.footprints || []) if (ring && ring.length >= 3) rings.push(ring);
  for (const ring of shape?.holes || []) if (ring && ring.length >= 3) rings.push(ring);
  return rings;
}

export function shapeArea(shape) {
  let area = 0;
  for (const ring of shape?.footprints || []) if (ring?.length >= 3) area += Math.abs(ringArea(ring));
  for (const ring of shape?.holes || []) if (ring?.length >= 3) area -= Math.abs(ringArea(ring));
  return Math.max(0, area);
}

export function pointInRings(rings, x, y) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
      const a = ring[i];
      const b = ring[j];
      if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
  }
  return inside;
}

function segmentsCross(a, b, c, d) {
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(c, d, a);
  const d2 = o(c, d, b);
  const d3 = o(a, b, c);
  const d4 = o(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  const on = (p, q, r) => Math.min(p[0], q[0]) - 1e-9 <= r[0] && r[0] <= Math.max(p[0], q[0]) + 1e-9
    && Math.min(p[1], q[1]) - 1e-9 <= r[1] && r[1] <= Math.max(p[1], q[1]) + 1e-9;
  if (Math.abs(d1) < 1e-12 && on(c, d, a)) return true;
  if (Math.abs(d2) < 1e-12 && on(c, d, b)) return true;
  if (Math.abs(d3) < 1e-12 && on(a, b, c)) return true;
  if (Math.abs(d4) < 1e-12 && on(a, b, d)) return true;
  return false;
}

export function bboxOverlap(a, b, tolerance = 0) {
  return a.min[0] <= b.max[0] + tolerance && b.min[0] <= a.max[0] + tolerance
    && a.min[1] <= b.max[1] + tolerance && b.min[1] <= a.max[1] + tolerance;
}

function shapeBBox(shape) {
  if (shape?.bbox?.min && shape?.bbox?.max) return shape.bbox;
  const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
  for (const ring of shape?.footprints || []) for (const p of ring) {
    bbox.min[0] = Math.min(bbox.min[0], p[0]); bbox.min[1] = Math.min(bbox.min[1], p[1]);
    bbox.max[0] = Math.max(bbox.max[0], p[0]); bbox.max[1] = Math.max(bbox.max[1], p[1]);
  }
  return bbox;
}

// Exact overlap/touch test between two shapes (footprints may have holes).
export function shapesTouch(first, second) {
  if (!bboxOverlap(shapeBBox(first), shapeBBox(second), 1e-6)) return false;
  const ra = shapeRings(first);
  const rb = shapeRings(second);
  for (const ring of first.footprints || []) if (ring?.length && pointInRings(rb, ring[0][0], ring[0][1])) return true;
  for (const ring of second.footprints || []) if (ring?.length && pointInRings(ra, ring[0][0], ring[0][1])) return true;
  for (const r1 of ra) for (let i = 0; i < r1.length; i += 1) {
    const a = r1[i];
    const b = r1[(i + 1) % r1.length];
    const minX = Math.min(a[0], b[0]); const maxX = Math.max(a[0], b[0]);
    const minY = Math.min(a[1], b[1]); const maxY = Math.max(a[1], b[1]);
    for (const r2 of rb) for (let j = 0; j < r2.length; j += 1) {
      const c = r2[j];
      const d = r2[(j + 1) % r2.length];
      if (Math.max(c[0], d[0]) < minX - 1e-9 || Math.min(c[0], d[0]) > maxX + 1e-9
        || Math.max(c[1], d[1]) < minY - 1e-9 || Math.min(c[1], d[1]) > maxY + 1e-9) continue;
      if (segmentsCross(a, b, c, d)) return true;
    }
  }
  return false;
}

// Even-odd scanline fill of one shape into a cell grid. Calls visit(cellIndex)
// for every cell whose centre is inside; returns the number of cells visited.
export function rasterizeShape(shape, grid, visit) {
  const rings = shapeRings(shape);
  if (!rings.length) return 0;
  const { x0, y0, h, nx, ny } = grid;
  const bbox = shapeBBox(shape);
  const j0 = Math.max(0, Math.ceil((bbox.min[1] - y0) / h - 0.5));
  const j1 = Math.min(ny - 1, Math.floor((bbox.max[1] - y0) / h - 0.5));
  const crossings = [];
  let count = 0;
  for (let j = j0; j <= j1; j += 1) {
    const yc = y0 + (j + 0.5) * h;
    crossings.length = 0;
    for (const ring of rings) {
      for (let i = 0, n = ring.length; i < n; i += 1) {
        const a = ring[i];
        const b = ring[(i + 1) % n];
        if ((a[1] <= yc && b[1] > yc) || (b[1] <= yc && a[1] > yc)) {
          crossings.push(a[0] + (yc - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
        }
      }
    }
    if (crossings.length < 2) continue;
    crossings.sort((p, q) => p - q);
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((crossings[k] - x0) / h - 0.5));
      const i1 = Math.min(nx - 1, Math.ceil((crossings[k + 1] - x0) / h - 0.5) - 1);
      for (let i = i0; i <= i1; i += 1) { visit(j * nx + i); count += 1; }
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Layer stack helpers
// ---------------------------------------------------------------------------

function upperName(value) {
  return String(value || '').trim().toUpperCase();
}

function layerMap(layers) {
  const map = new Map();
  for (const layer of layers || []) map.set(upperName(layer.name), layer);
  return map;
}

function metalLayersTopFirst(layers) {
  return (layers || []).filter(isMetalLayer)
    .filter((layer) => Number.isFinite(Number(layer.zTopUm)))
    .sort((a, b) => Number(b.zTopUm) - Number(a.zTopUm));
}

// Lower/upper metal names a via layer joins (explicit, else nearest faces).
export function viaEndpoints(via, layers) {
  const byName = layerMap(layers);
  let lower = byName.get(upperName(via.lowerLayer));
  let upper = byName.get(upperName(via.upperLayer));
  const metals = (layers || []).filter(isMetalLayer);
  if (!lower && Number.isFinite(Number(via.zBottomUm))) {
    lower = metals.filter((m) => Number(m.zTopUm) <= Number(via.zBottomUm) + 1e-3)
      .sort((a, b) => Number(b.zTopUm) - Number(a.zTopUm))[0];
  }
  if (!upper && Number.isFinite(Number(via.zTopUm))) {
    upper = metals.filter((m) => Number(m.zBottomUm) >= Number(via.zTopUm) - 1e-3)
      .sort((a, b) => Number(a.zBottomUm) - Number(b.zBottomUm))[0];
  }
  return { lower: lower ? lower.name : null, upper: upper ? upper.name : null };
}

// Names of the top `count` metal layers plus the vias that join two of them.
export function topConductorLayers(layers, count = 3) {
  const metals = metalLayersTopFirst(layers).slice(0, count);
  const names = new Set(metals.map((m) => upperName(m.name)));
  const result = new Set(names);
  for (const layer of layers || []) {
    if (!isViaLayer(layer)) continue;
    const { lower, upper } = viaEndpoints(layer, layers);
    if (lower && upper && names.has(upperName(lower)) && names.has(upperName(upper))) result.add(upperName(layer.name));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Connectivity
// ---------------------------------------------------------------------------

// Connected components of conductors: same-layer shapes that overlap, and via
// shapes that overlap metal on their lower/upper layers. Returns arrays of
// positions into `shapes`.
export function connectedComponents(shapes, layers) {
  const byName = layerMap(layers);
  const parent = new Int32Array(shapes.length);
  for (let i = 0; i < parent.length; i += 1) parent[i] = i;
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[ra] = rb; };
  const viaEnds = new Map();
  const canJoin = (a, b) => {
    const la = upperName(a.layer);
    const lb = upperName(b.layer);
    if (la === lb) return isMetalLayer(byName.get(la)) || isViaLayer(byName.get(la));
    const check = (via, metal) => {
      const layer = byName.get(via);
      if (!isViaLayer(layer)) return false;
      if (!viaEnds.has(via)) viaEnds.set(via, viaEndpoints(layer, layers));
      const ends = viaEnds.get(via);
      return upperName(ends.lower) === metal || upperName(ends.upper) === metal;
    };
    return check(la, lb) || check(lb, la);
  };
  const order = shapes.map((shape, i) => ({ i, box: shapeBBox(shape) }))
    .filter((item) => Number.isFinite(item.box.min[0]))
    .sort((a, b) => a.box.min[0] - b.box.min[0]);
  const active = [];
  for (const item of order) {
    for (let k = active.length - 1; k >= 0; k -= 1) {
      if (active[k].box.max[0] < item.box.min[0] - 1e-6) { active.splice(k, 1); continue; }
      const other = active[k];
      if (!bboxOverlap(item.box, other.box, 1e-6)) continue;
      if (find(item.i) === find(other.i)) continue;
      const a = shapes[item.i];
      const b = shapes[other.i];
      if (canJoin(a, b) && shapesTouch(a, b)) union(item.i, other.i);
    }
    active.push(item);
  }
  const groups = new Map();
  for (const item of order) {
    const root = find(item.i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(item.i);
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------
// Conductor grid (thin-sheet network)
// ---------------------------------------------------------------------------

function unionBBox(shapes) {
  const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
  for (const shape of shapes) {
    const b = shapeBBox(shape);
    bbox.min[0] = Math.min(bbox.min[0], b.min[0]); bbox.min[1] = Math.min(bbox.min[1], b.min[1]);
    bbox.max[0] = Math.max(bbox.max[0], b.max[0]); bbox.max[1] = Math.max(bbox.max[1], b.max[1]);
  }
  return bbox;
}

function perimeter(shape) {
  let total = 0;
  for (const ring of shapeRings(shape)) {
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      total += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
  }
  return total;
}

// Cell size for a coil: about `target` unknowns, at least ~4 cells across the
// typical trace width when that stays below `maxUnknowns`.
export function chooseCellSize(shapes, layers, { target = 40000, maxUnknowns = 60000, minCellsAcross = 4 } = {}) {
  const byName = layerMap(layers);
  let area = 0;
  let edge = 0;
  for (const shape of shapes) {
    if (!isMetalLayer(byName.get(upperName(shape.layer)))) continue;
    area += shapeArea(shape);
    edge += perimeter(shape);
  }
  if (!(area > 0)) return 1;
  // Long strips: area / (perimeter / 2) is the trace width.
  const widthEstimate = edge > 0 ? area / (edge / 2) : Math.sqrt(area);
  let h = Math.sqrt(area / target);
  const resolve = widthEstimate / minCellsAcross;
  if (h > resolve) h = Math.max(resolve, Math.sqrt(area / maxUnknowns));
  return h;
}

// Rasterise a coil into one sheet grid per metal layer, joined by via cells.
// Returns the network in CSR form plus everything needed downstream.
export function buildConductorGrid(shapes, layers, { h, sigmaOverrides = {}, margin = 1 } = {}) {
  const byName = layerMap(layers);
  const cell = Number(h) > 0 ? Number(h) : chooseCellSize(shapes, layers);
  const box = unionBBox(shapes);
  const x0 = box.min[0] - margin * cell;
  const y0 = box.min[1] - margin * cell;
  const nx = Math.max(1, Math.ceil((box.max[0] - x0) / cell) + margin);
  const ny = Math.max(1, Math.ceil((box.max[1] - y0) / cell) + margin);
  const grid = { x0, y0, h: cell, nx, ny };
  const slotIndex = new Map();
  const slots = [];
  for (const shape of shapes) {
    const name = upperName(shape.layer);
    const layer = byName.get(name);
    if (!isMetalLayer(layer) || slotIndex.has(name)) continue;
    const conductivity = layerConductivity(layer, sigmaOverrides);
    const tUm = layerThicknessUm(layer) || 1;
    slotIndex.set(name, slots.length);
    slots.push({
      name: layer.name, zBottomUm: Number(layer.zBottomUm) || 0, zTopUm: Number(layer.zTopUm) || tUm, tUm,
      sigma: conductivity.sigma, sigmaSource: conductivity.source,
      sheetS: conductivity.sigma * tUm * 1e-6, mask: new Int32Array(nx * ny).fill(-1), shapeCount: 0,
    });
  }
  slots.forEach((slot) => { slot.zMidUm = 0.5 * (slot.zBottomUm + slot.zTopUm); });
  for (const shape of shapes) {
    const slot = slots[slotIndex.get(upperName(shape.layer))];
    if (!slot) continue;
    slot.shapeCount += 1;
    const cells = rasterizeShape(shape, grid, (c) => { slot.mask[c] = 0; });
    slot.drawnArea = (slot.drawnArea || 0) + shapeArea(shape);
    slot.cellArea = (slot.cellArea || 0) + cells * cell * cell;
  }
  // Staircase rasterisation changes the effective trace width by up to one
  // cell; rescale each layer's sheet conductance so its metal area is exact.
  for (const slot of slots) {
    slot.areaScale = slot.cellArea > 0 ? Math.min(1.33, Math.max(0.75, slot.drawnArea / slot.cellArea)) : 1;
    slot.sheetS *= slot.areaScale;
  }
  // Number the occupied cells.
  let n = 0;
  for (const slot of slots) for (let c = 0; c < slot.mask.length; c += 1) if (slot.mask[c] === 0) slot.mask[c] = n++;
  const cellX = new Int32Array(n);
  const cellY = new Int32Array(n);
  const cellSlot = new Uint8Array(n);
  slots.forEach((slot, s) => {
    for (let c = 0; c < slot.mask.length; c += 1) {
      const id = slot.mask[c];
      if (id < 0) continue;
      cellX[id] = c % nx; cellY[id] = Math.floor(c / nx); cellSlot[id] = s;
    }
  });
  const edgesI = [];
  const edgesJ = [];
  const edgesG = [];
  slots.forEach((slot) => {
    const { mask, sheetS } = slot;
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const id = mask[j * nx + i];
        if (id < 0) continue;
        if (i + 1 < nx && mask[j * nx + i + 1] >= 0) { edgesI.push(id); edgesJ.push(mask[j * nx + i + 1]); edgesG.push(sheetS); }
        if (j + 1 < ny && mask[(j + 1) * nx + i] >= 0) { edgesI.push(id); edgesJ.push(mask[(j + 1) * nx + i]); edgesG.push(sheetS); }
      }
    }
  });
  // Vias: every cut contributes sigma*area/t, spread over the cells it covers.
  const viaPairs = new Map();
  const viaLinks = [];
  for (const shape of shapes) {
    const layer = byName.get(upperName(shape.layer));
    if (!isViaLayer(layer)) continue;
    const ends = viaEndpoints(layer, layers);
    const lower = slots[slotIndex.get(upperName(ends.lower))];
    const upper = slots[slotIndex.get(upperName(ends.upper))];
    if (!lower || !upper) continue;
    const covered = [];
    rasterizeShape(shape, grid, (c) => covered.push(c));
    if (!covered.length) {
      const b = shapeBBox(shape);
      const i = Math.min(nx - 1, Math.max(0, Math.floor((0.5 * (b.min[0] + b.max[0]) - x0) / cell)));
      const j = Math.min(ny - 1, Math.max(0, Math.floor((0.5 * (b.min[1] + b.max[1]) - y0) / cell)));
      covered.push(j * nx + i);
    }
    const conductivity = layerConductivity(layer, sigmaOverrides);
    const tVia = Math.max(1e-3, Math.abs(lower.zMidUm - upper.zMidUm) - 0.5 * (lower.tUm + upper.tUm)) || layerThicknessUm(layer) || 0.5;
    const total = conductivity.sigma * shapeArea(shape) * 1e-6 / tVia;
    const per = total / covered.length;
    for (const c of covered) {
      const a = lower.mask[c];
      const b = upper.mask[c];
      if (a < 0 || b < 0) continue;
      const key = a * 4294967296 + b;
      viaPairs.set(key, (viaPairs.get(key) || 0) + per);
    }
  }
  for (const [key, g] of viaPairs) {
    const a = Math.floor(key / 4294967296);
    const b = key - a * 4294967296;
    edgesI.push(a); edgesJ.push(b); edgesG.push(g);
    viaLinks.push([a, b]);
  }
  // CSR (symmetric).
  const degree = new Int32Array(n + 1);
  for (let e = 0; e < edgesI.length; e += 1) { degree[edgesI[e] + 1] += 1; degree[edgesJ[e] + 1] += 1; }
  for (let i = 0; i < n; i += 1) degree[i + 1] += degree[i];
  const rowPtr = degree;
  const fill = rowPtr.slice(0, n);
  const colIdx = new Int32Array(rowPtr[n]);
  const value = new Float64Array(rowPtr[n]);
  for (let e = 0; e < edgesI.length; e += 1) {
    const a = edgesI[e]; const b = edgesJ[e]; const g = edgesG[e];
    colIdx[fill[a]] = b; value[fill[a]++] = g;
    colIdx[fill[b]] = a; value[fill[b]++] = g;
  }
  return {
    ...grid, slots, n, cellX, cellY, cellSlot, rowPtr, colIdx, value,
    viaLinks, viaCount: viaLinks.length,
  };
}

export function cellCenter(net, id) {
  return [net.x0 + (net.cellX[id] + 0.5) * net.h, net.y0 + (net.cellY[id] + 0.5) * net.h, net.slots[net.cellSlot[id]].zMidUm];
}

// Unweighted breadth-first hop distance from a set of seed cells.
export function hopDistance(net, seeds) {
  const dist = new Int32Array(net.n).fill(-1);
  const queue = new Int32Array(net.n);
  let head = 0; let tail = 0;
  for (const s of seeds) if (dist[s] < 0) { dist[s] = 0; queue[tail++] = s; }
  while (head < tail) {
    const v = queue[head++];
    for (let k = net.rowPtr[v]; k < net.rowPtr[v + 1]; k += 1) {
      const w = net.colIdx[k];
      if (dist[w] < 0) { dist[w] = dist[v] + 1; queue[tail++] = w; }
    }
  }
  return dist;
}

function farthest(dist) {
  let best = -1; let value = -1;
  for (let i = 0; i < dist.length; i += 1) if (dist[i] > value) { value = dist[i]; best = i; }
  return { cell: best, distance: value };
}

// Port cells: conductor cells inside a pin box (on its layer when it has one),
// else the cell closest to the box centre.
export function portCells(net, port) {
  const cells = [];
  const box = port.bbox;
  const slotFilter = port.layer ? net.slots.findIndex((s) => upperName(s.name) === upperName(port.layer)) : -1;
  const pad = 0.5 * net.h;
  for (let id = 0; id < net.n; id += 1) {
    if (slotFilter >= 0 && net.cellSlot[id] !== slotFilter) continue;
    const x = net.x0 + (net.cellX[id] + 0.5) * net.h;
    const y = net.y0 + (net.cellY[id] + 0.5) * net.h;
    if (x >= box.min[0] - pad && x <= box.max[0] + pad && y >= box.min[1] - pad && y <= box.max[1] + pad) cells.push(id);
  }
  if (cells.length) return cells;
  const cx = 0.5 * (box.min[0] + box.max[0]);
  const cy = 0.5 * (box.min[1] + box.max[1]);
  let best = -1; let bestD = Infinity;
  for (let id = 0; id < net.n; id += 1) {
    const x = net.x0 + (net.cellX[id] + 0.5) * net.h;
    const y = net.y0 + (net.cellY[id] + 0.5) * net.h;
    const d = (x - cx) ** 2 + (y - cy) ** 2 + (slotFilter >= 0 && net.cellSlot[id] !== slotFilter ? 1e12 : 0);
    if (d < bestD) { bestD = d; best = id; }
  }
  return best >= 0 ? [best] : [];
}

// The two ends of the longest conductor path (double sweep), as port boxes.
export function autoPorts(net) {
  if (!net.n) return [];
  const first = farthest(hopDistance(net, [0])).cell;
  const fromA = hopDistance(net, [first]);
  const b = farthest(fromA).cell;
  const fromB = hopDistance(net, [b]);
  const a = farthest(fromB).cell;
  const band = 2; // hops: covers the end face of a trace that is not grid aligned
  const boxFor = (dist, peak, label) => {
    const limit = dist[peak] - band;
    const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
    let slot = net.cellSlot[peak];
    for (let id = 0; id < net.n; id += 1) {
      if (dist[id] < limit || net.cellSlot[id] !== slot) continue;
      const [x, y] = cellCenter(net, id);
      bbox.min[0] = Math.min(bbox.min[0], x - net.h / 2); bbox.min[1] = Math.min(bbox.min[1], y - net.h / 2);
      bbox.max[0] = Math.max(bbox.max[0], x + net.h / 2); bbox.max[1] = Math.max(bbox.max[1], y + net.h / 2);
    }
    return { name: label, layer: net.slots[slot].name, bbox, source: 'auto' };
  };
  return [boxFor(fromB, a, 'end A'), boxFor(fromA, b, 'end B')];
}

// ---------------------------------------------------------------------------
// Linear solve
// ---------------------------------------------------------------------------

// Aggregation multigrid (2x2 cells per layer per level, Galerkin coarse
// operators, symmetric Gauss-Seidel smoothing) used as a CG preconditioner.
// Returns precondition(rFull, zFull) acting on the free cells only.
function multigridPreconditioner(net, fixed, diag, { smoothing = 1, coarseScale = 1.6, coarsest = 300 } = {}) {
  const { n, rowPtr, colIdx, value } = net;
  const map = new Int32Array(n).fill(-1);
  const free = [];
  for (let i = 0; i < n; i += 1) if (!fixed[i]) { map[i] = free.length; free.push(i); }
  const m = free.length;
  // Level 0 matrix (diagonal first in every row).
  const ptr = new Int32Array(m + 1);
  for (let r = 0; r < m; r += 1) {
    const i = free[r];
    let count = 1;
    for (let k = rowPtr[i]; k < rowPtr[i + 1]; k += 1) if (map[colIdx[k]] >= 0) count += 1;
    ptr[r + 1] = ptr[r] + count;
  }
  const col = new Int32Array(ptr[m]);
  const val = new Float64Array(ptr[m]);
  for (let r = 0; r < m; r += 1) {
    const i = free[r];
    let q = ptr[r];
    col[q] = r; val[q++] = diag[i];
    for (let k = rowPtr[i]; k < rowPtr[i + 1]; k += 1) {
      const j = map[colIdx[k]];
      if (j >= 0) { col[q] = j; val[q++] = -value[k]; }
    }
  }
  const coords = { x: new Int32Array(m), y: new Int32Array(m), s: new Int32Array(m) };
  for (let r = 0; r < m; r += 1) { const i = free[r]; coords.x[r] = net.cellX[i]; coords.y[r] = net.cellY[i]; coords.s[r] = net.cellSlot[i]; }
  const levels = [{ n: m, ptr, col, val, coords }];
  while (levels.length < 16) {
    const L = levels[levels.length - 1];
    if (L.n <= coarsest) break;
    const keys = new Map();
    const agg = new Int32Array(L.n);
    const cx = []; const cy = []; const cs = [];
    for (let r = 0; r < L.n; r += 1) {
      const x = L.coords.x[r] >> 1; const y = L.coords.y[r] >> 1; const s = L.coords.s[r];
      const key = (s * 65536 + y) * 65536 + x;
      let id = keys.get(key);
      if (id === undefined) { id = keys.size; keys.set(key, id); cx.push(x); cy.push(y); cs.push(s); }
      agg[r] = id;
    }
    const nc = keys.size;
    if (nc > 0.85 * L.n) break;
    const rows = Array.from({ length: nc }, () => new Map());
    for (let r = 0; r < L.n; r += 1) {
      const row = rows[agg[r]];
      for (let k = L.ptr[r]; k < L.ptr[r + 1]; k += 1) {
        const c = agg[L.col[k]];
        row.set(c, (row.get(c) || 0) + L.val[k]);
      }
    }
    const cptr = new Int32Array(nc + 1);
    for (let I = 0; I < nc; I += 1) cptr[I + 1] = cptr[I] + rows[I].size + (rows[I].has(I) ? 0 : 1);
    const ccol = new Int32Array(cptr[nc]);
    const cval = new Float64Array(cptr[nc]);
    for (let I = 0; I < nc; I += 1) {
      let q = cptr[I];
      ccol[q] = I; cval[q++] = rows[I].get(I) || 0;
      for (const [J, v] of rows[I]) if (J !== I) { ccol[q] = J; cval[q++] = v; }
    }
    L.agg = agg;
    levels.push({ n: nc, ptr: cptr, col: ccol, val: cval, coords: { x: Int32Array.from(cx), y: Int32Array.from(cy), s: Int32Array.from(cs) } });
  }
  // Dense Cholesky of the coarsest operator (it is SPD: every component of the
  // free set touches a Dirichlet port).
  const last = levels[levels.length - 1];
  let chol = null;
  if (last.n <= 1500) {
    const N = last.n;
    const D = new Float64Array(N * N);
    for (let r = 0; r < N; r += 1) for (let k = last.ptr[r]; k < last.ptr[r + 1]; k += 1) D[r * N + last.col[k]] += last.val[k];
    let ok = true;
    for (let j = 0; j < N && ok; j += 1) {
      let d = D[j * N + j];
      for (let k = 0; k < j; k += 1) d -= D[j * N + k] * D[j * N + k];
      if (!(d > 0)) { ok = false; break; }
      const ljj = Math.sqrt(d);
      D[j * N + j] = ljj;
      for (let i = j + 1; i < N; i += 1) {
        let s = D[i * N + j];
        for (let k = 0; k < j; k += 1) s -= D[i * N + k] * D[j * N + k];
        D[i * N + j] = s / ljj;
      }
    }
    if (ok) chol = D;
  }
  for (const L of levels) { L.x = new Float64Array(L.n); L.b = new Float64Array(L.n); L.r = new Float64Array(L.n); }
  const sweep = (L, forward) => {
    const { ptr: P, col: C, val: A, x, b } = L;
    if (forward) {
      for (let r = 0; r < L.n; r += 1) {
        let s = b[r];
        for (let k = P[r] + 1; k < P[r + 1]; k += 1) s -= A[k] * x[C[k]];
        x[r] = s / A[P[r]];
      }
    } else {
      for (let r = L.n - 1; r >= 0; r -= 1) {
        let s = b[r];
        for (let k = P[r] + 1; k < P[r + 1]; k += 1) s -= A[k] * x[C[k]];
        x[r] = s / A[P[r]];
      }
    }
  };
  const cycle = (level) => {
    const L = levels[level];
    L.x.fill(0);
    if (level === levels.length - 1) {
      if (chol) {
        const N = L.n; const y = L.x;
        for (let i = 0; i < N; i += 1) { let s = L.b[i]; for (let k = 0; k < i; k += 1) s -= chol[i * N + k] * y[k]; y[i] = s / chol[i * N + i]; }
        for (let i = N - 1; i >= 0; i -= 1) { let s = y[i]; for (let k = i + 1; k < N; k += 1) s -= chol[k * N + i] * y[k]; y[i] = s / chol[i * N + i]; }
      } else {
        for (let s = 0; s < 30; s += 1) { sweep(L, true); sweep(L, false); }
      }
      return;
    }
    for (let s = 0; s < smoothing; s += 1) sweep(L, true);
    const { ptr: P, col: C, val: A, x, b, r } = L;
    for (let i = 0; i < L.n; i += 1) {
      let s = b[i];
      for (let k = P[i]; k < P[i + 1]; k += 1) s -= A[k] * x[C[k]];
      r[i] = s;
    }
    const next = levels[level + 1];
    next.b.fill(0);
    for (let i = 0; i < L.n; i += 1) next.b[L.agg[i]] += r[i];
    cycle(level + 1);
    for (let i = 0; i < L.n; i += 1) x[i] += coarseScale * next.x[L.agg[i]];
    for (let s = 0; s < smoothing; s += 1) sweep(L, false);
  };
  const top = levels[0];
  const precondition = (src, dst) => {
    for (let q = 0; q < m; q += 1) top.b[q] = src[free[q]];
    cycle(0);
    dst.fill(0);
    for (let q = 0; q < m; q += 1) dst[free[q]] = top.x[q];
  };
  precondition.levels = levels.map((L) => L.n);
  return precondition;
}

// Potential with V=1 on `a`, V=0 on `b`; Jacobi-preconditioned CG on the free
// cells, started from the hop-distance interpolation between the ports.
export function solvePotential(net, a, b, { tolerance = 1e-7, maxIterations = 40000, preconditioner = 'multigrid' } = {}) {
  const { n, rowPtr, colIdx, value } = net;
  const fixed = new Uint8Array(n);
  const V = new Float64Array(n);
  for (const id of a) { fixed[id] = 1; V[id] = 1; }
  for (const id of b) { fixed[id] = 2; V[id] = 0; }
  const dA = hopDistance(net, a);
  const dB = hopDistance(net, b);
  for (let i = 0; i < n; i += 1) {
    if (fixed[i]) continue;
    if (dA[i] < 0 || dB[i] < 0) { fixed[i] = 3; V[i] = dA[i] >= 0 ? 1 : 0; continue; }
    V[i] = dB[i] / (dA[i] + dB[i]);
  }
  if (b.some((id) => dA[id] < 0)) {
    const error = new Error('The two ports are not connected through the conductor');
    error.code = 'EM-PORTS-OPEN';
    throw error;
  }
  const diag = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let k = rowPtr[i]; k < rowPtr[i + 1]; k += 1) s += value[k];
    diag[i] = s > 0 ? s : 1;
  }
  const applyA = (x, out) => {
    for (let i = 0; i < n; i += 1) {
      if (fixed[i]) { out[i] = 0; continue; }
      let s = diag[i] * x[i];
      for (let k = rowPtr[i]; k < rowPtr[i + 1]; k += 1) { const j = colIdx[k]; if (!fixed[j]) s -= value[k] * x[j]; }
      out[i] = s;
    }
  };
  // r = b - A V over free cells (b holds the Dirichlet couplings).
  const r = new Float64Array(n);
  let bNorm = 0;
  for (let i = 0; i < n; i += 1) {
    if (fixed[i]) continue;
    let s = 0; let rhs = 0;
    for (let k = rowPtr[i]; k < rowPtr[i + 1]; k += 1) {
      const j = colIdx[k];
      s += value[k] * (V[i] - V[j]);
      if (fixed[j]) rhs += value[k] * V[j];
    }
    r[i] = -s;
    bNorm += rhs * rhs;
  }
  bNorm = Math.sqrt(bNorm) || 1;
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const q = new Float64Array(n);
  let rz = 0;
  const precondition = preconditioner === 'jacobi'
    ? (src, dst) => { for (let i = 0; i < n; i += 1) dst[i] = fixed[i] ? 0 : src[i] / diag[i]; }
    : multigridPreconditioner(net, fixed, diag);
  precondition(r, z);
  for (let i = 0; i < n; i += 1) { if (fixed[i]) continue; p[i] = z[i]; rz += r[i] * z[i]; }
  let iterations = 0;
  let residual = 0;
  for (; iterations < maxIterations; iterations += 1) {
    residual = 0;
    for (let i = 0; i < n; i += 1) residual += r[i] * r[i];
    residual = Math.sqrt(residual) / bNorm;
    if (residual < tolerance) break;
    applyA(p, q);
    let pq = 0;
    for (let i = 0; i < n; i += 1) pq += p[i] * q[i];
    if (!(pq > 0)) break;
    const alpha = rz / pq;
    let rzNext = 0;
    for (let i = 0; i < n; i += 1) {
      if (fixed[i]) continue;
      V[i] += alpha * p[i];
      r[i] -= alpha * q[i];
    }
    precondition(r, z);
    for (let i = 0; i < n; i += 1) if (!fixed[i]) rzNext += r[i] * z[i];
    const beta = rzNext / rz;
    rz = rzNext;
    for (let i = 0; i < n; i += 1) if (!fixed[i]) p[i] = z[i] + beta * p[i];
  }
  // Current leaving port A at 1 V.
  let current = 0;
  for (const id of a) for (let k = rowPtr[id]; k < rowPtr[id + 1]; k += 1) {
    const j = colIdx[k];
    if (fixed[j] !== 1) current += value[k] * (V[id] - V[j]);
  }
  return { V, fixed, currentAtUnitVolt: current, resistanceOhm: current > 0 ? 1 / current : Infinity, iterations, residual };
}

// ---------------------------------------------------------------------------
// Current elements
// ---------------------------------------------------------------------------

// Cell current moments p = I*dl (A*um) for a coil driven with `currentA`.
// Returns packed Float64Array rows [x, y, z, px, py, pz, size].
export function cellCurrentElements(net, solution, { currentA = 1, edgeWeighting = null } = {}) {
  const { n, nx, h, slots, rowPtr, colIdx, value } = net;
  const scale = currentA * (solution.resistanceOhm || 0);
  const V = solution.V;
  const ix = new Float64Array(n);
  const iy = new Float64Array(n);
  for (const slot of slots) {
    const { mask, sheetS } = slot;
    for (let c = 0; c < mask.length; c += 1) {
      const id = mask[c];
      if (id < 0) continue;
      const i = c % nx;
      if (i + 1 < nx) {
        const right = mask[c + 1];
        if (right >= 0) { const f = sheetS * (V[id] - V[right]) * scale; ix[id] += 0.5 * f; ix[right] += 0.5 * f; }
      }
      const up = c + nx < mask.length ? mask[c + nx] : -1;
      if (up >= 0) { const f = sheetS * (V[id] - V[up]) * scale; iy[id] += 0.5 * f; iy[up] += 0.5 * f; }
    }
  }
  if (edgeWeighting && edgeWeighting.deltaUm > 0) applyEdgeWeighting(net, solution, ix, iy, edgeWeighting.deltaUm);
  const rows = n + net.viaLinks.length;
  const out = new Float64Array(rows * 7);
  for (let id = 0; id < n; id += 1) {
    const o = id * 7;
    out[o] = net.x0 + (net.cellX[id] + 0.5) * h;
    out[o + 1] = net.y0 + (net.cellY[id] + 0.5) * h;
    out[o + 2] = slots[net.cellSlot[id]].zMidUm;
    out[o + 3] = ix[id] * h;
    out[o + 4] = iy[id] * h;
    out[o + 5] = 0;
    out[o + 6] = h;
  }
  net.viaLinks.forEach(([a, b], k) => {
    let g = 0;
    for (let q = rowPtr[a]; q < rowPtr[a + 1]; q += 1) if (colIdx[q] === b) { g = value[q]; break; }
    const current = g * (V[a] - V[b]) * scale; // flowing from a (lower) to b (upper)
    const za = slots[net.cellSlot[a]].zMidUm;
    const zb = slots[net.cellSlot[b]].zMidUm;
    const o = (n + k) * 7;
    out[o] = net.x0 + (net.cellX[a] + 0.5) * h;
    out[o + 1] = net.y0 + (net.cellY[a] + 0.5) * h;
    out[o + 2] = 0.5 * (za + zb);
    out[o + 3] = 0; out[o + 4] = 0;
    out[o + 5] = current * (zb - za);
    out[o + 6] = Math.max(h, Math.abs(zb - za));
  });
  return out;
}

// First-order lateral crowding hint: weight each cell by exp(-d/delta) from the
// nearest trace edge, renormalised inside each equipotential band so that the
// total current through every cross-section is unchanged.
function applyEdgeWeighting(net, solution, ix, iy, deltaUm) {
  const { n, nx, ny, slots, h } = net;
  const edgeDist = new Float64Array(n).fill(Infinity);
  for (const slot of slots) {
    const { mask } = slot;
    const queue = [];
    for (let c = 0; c < mask.length; c += 1) {
      const id = mask[c];
      if (id < 0) continue;
      const i = c % nx; const j = Math.floor(c / nx);
      const boundary = i === 0 || j === 0 || i === nx - 1 || j === ny - 1
        || mask[c - 1] < 0 || mask[c + 1] < 0 || mask[c - nx] < 0 || mask[c + nx] < 0;
      if (boundary) { edgeDist[id] = 0.5 * h; queue.push(c); }
    }
    for (let head = 0; head < queue.length; head += 1) {
      const c = queue[head];
      const id = mask[c];
      for (const d of [-1, 1, -nx, nx]) {
        const k = c + d;
        if (k < 0 || k >= mask.length) continue;
        const other = mask[k];
        if (other < 0 || edgeDist[other] <= edgeDist[id] + h) continue;
        edgeDist[other] = edgeDist[id] + h;
        queue.push(k);
      }
    }
  }
  const bands = 256;
  const sum = new Float64Array(bands * slots.length);
  const count = new Float64Array(bands * slots.length);
  const weight = new Float64Array(n);
  for (let id = 0; id < n; id += 1) {
    const band = Math.min(bands - 1, Math.max(0, Math.floor(solution.V[id] * bands))) + bands * net.cellSlot[id];
    weight[id] = Math.exp(-edgeDist[id] / deltaUm) + 1e-3;
    sum[band] += weight[id];
    count[band] += 1;
  }
  for (let id = 0; id < n; id += 1) {
    const band = Math.min(bands - 1, Math.max(0, Math.floor(solution.V[id] * bands))) + bands * net.cellSlot[id];
    const w = weight[id] * count[band] / sum[band];
    ix[id] *= w; iy[id] *= w;
  }
}

// Merge cell elements into blocks of b x b cells (per layer) for fast far-field
// sums. The moment is summed; the position is the cell-count centroid.
export function aggregateElements(net, cellElements, targetCount = 4000) {
  const rows = cellElements.length / 7;
  const b = Math.max(1, Math.ceil(Math.sqrt(net.n / Math.max(1, targetCount))));
  const blocks = new Map();
  for (let r = 0; r < rows; r += 1) {
    const o = r * 7;
    const isVia = r >= net.n;
    const id = isVia ? net.viaLinks[r - net.n][0] : r;
    const key = ((isVia ? 255 : net.cellSlot[id]) * 65536 + Math.floor(net.cellY[id] / b)) * 65536 + Math.floor(net.cellX[id] / b);
    let block = blocks.get(key);
    if (!block) { block = [0, 0, 0, 0, 0, 0, 0, 0]; blocks.set(key, block); }
    block[0] += cellElements[o]; block[1] += cellElements[o + 1]; block[2] += cellElements[o + 2];
    block[3] += cellElements[o + 3]; block[4] += cellElements[o + 4]; block[5] += cellElements[o + 5];
    block[6] = Math.max(block[6], cellElements[o + 6]);
    block[7] += 1;
  }
  const out = new Float64Array(blocks.size * 7);
  let k = 0;
  for (const block of blocks.values()) {
    const o = k * 7;
    out[o] = block[0] / block[7]; out[o + 1] = block[1] / block[7]; out[o + 2] = block[2] / block[7];
    out[o + 3] = block[3]; out[o + 4] = block[4]; out[o + 5] = block[5];
    out[o + 6] = Math.max(block[6], b * net.h);
    k += 1;
  }
  return { elements: out, blockCells: b };
}

// Merge cell elements into square bins of `binUm` (per height, vias apart),
// independent of the grid. Used to match the source density to the volume
// spacing: a node only needs sources finer than its distance to them.
export function binElements(cellElements, binUm, { maxCount = Infinity } = {}) {
  const rows = cellElements.length / 7;
  let bin = Math.max(1e-6, binUm);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const bins = new Map();
    for (let r = 0; r < rows; r += 1) {
      const o = r * 7;
      const via = cellElements[o + 5] !== 0 ? 1 : 0;
      const key = `${via}:${Math.round(cellElements[o + 2] * 1000)}:${Math.floor(cellElements[o] / bin)}:${Math.floor(cellElements[o + 1] / bin)}`;
      let b = bins.get(key);
      if (!b) { b = [0, 0, 0, 0, 0, 0, 0, 0]; bins.set(key, b); }
      b[0] += cellElements[o]; b[1] += cellElements[o + 1]; b[2] += cellElements[o + 2];
      b[3] += cellElements[o + 3]; b[4] += cellElements[o + 4]; b[5] += cellElements[o + 5];
      b[6] = Math.max(b[6], cellElements[o + 6]); b[7] += 1;
    }
    if (bins.size <= maxCount || attempt === 7) {
      const out = new Float64Array(bins.size * 7);
      let k = 0;
      for (const b of bins.values()) {
        const o = k * 7;
        out[o] = b[0] / b[7]; out[o + 1] = b[1] / b[7]; out[o + 2] = b[2] / b[7];
        out[o + 3] = b[3]; out[o + 4] = b[4]; out[o + 5] = b[5];
        out[o + 6] = Math.max(b[6], bin);
        k += 1;
      }
      return out;
    }
    bin *= Math.sqrt(bins.size / maxCount) * 1.05;
  }
  return cellElements;
}

// Sources for a field volume: bins of half the node spacing, at most
// `maxCount` of them (the node count times sources sets the cost).
// The default budget keeps nodes x sources near 3e8 (a few seconds of JS).
export function volumeElements(cellElements, spec, { maxCount = null, budget = 3e8 } = {}) {
  const dx = (spec.xs[spec.xs.length - 1] - spec.xs[0]) / Math.max(1, spec.xs.length - 1);
  const dy = (spec.ys[spec.ys.length - 1] - spec.ys[0]) / Math.max(1, spec.ys.length - 1);
  const nodes = spec.xs.length * spec.ys.length * spec.zs.length;
  const cap = maxCount || Math.max(300, Math.min(2500, Math.floor(budget / nodes)));
  return binElements(cellElements, 0.5 * Math.min(dx, dy), { maxCount: cap });
}

// ---------------------------------------------------------------------------
// Biot-Savart
// ---------------------------------------------------------------------------

// B (tesla) at one point from packed elements; softening = 0.5 * element size.
export function fieldAt(elements, x, y, z, out = [0, 0, 0]) {
  let bx = 0; let by = 0; let bz = 0;
  for (let o = 0; o < elements.length; o += 7) {
    const rx = x - elements[o]; const ry = y - elements[o + 1]; const rz = z - elements[o + 2];
    const a = 0.5 * elements[o + 6];
    const r2 = rx * rx + ry * ry + rz * rz + a * a;
    const inv = 1 / (r2 * Math.sqrt(r2));
    const px = elements[o + 3]; const py = elements[o + 4]; const pz = elements[o + 5];
    bx += (py * rz - pz * ry) * inv;
    by += (pz * rx - px * rz) * inv;
    bz += (px * ry - py * rx) * inv;
  }
  out[0] = BIOT_UM * bx; out[1] = BIOT_UM * by; out[2] = BIOT_UM * bz;
  return out;
}

// Volume description: node positions xs/ys/zs (um). zs may be non-uniform.
export function volumeSpec(bbox, { nx = 64, ny = 64, nz = 32, expand = 1, zCenterUm = 0, zHalfUm = null, zs = null } = {}) {
  const size = Math.max(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1]);
  const pad = expand * size;
  const x0 = bbox.min[0] - pad; const x1 = bbox.max[0] + pad;
  const y0 = bbox.min[1] - pad; const y1 = bbox.max[1] + pad;
  const linspace = (a, b, count) => Float64Array.from({ length: count }, (_, i) => (count === 1 ? a : a + (b - a) * i / (count - 1)));
  const half = zHalfUm == null ? size * expand : zHalfUm;
  return {
    xs: linspace(x0, x1, nx), ys: linspace(y0, y1, ny),
    zs: zs ? Float64Array.from(zs) : linspace(zCenterUm - half, zCenterUm + half, nz),
  };
}

// B vectors (tesla, Float32 [bx,by,bz] per node, x fastest) on a volume.
// `onProgress(fraction)` is called once per z plane.
export function fieldVolume(elements, spec, { onProgress = null } = {}) {
  const { xs, ys, zs } = spec;
  const nx = xs.length; const ny = ys.length; const nz = zs.length;
  const out = new Float32Array(nx * ny * nz * 3);
  const count = elements.length / 7;
  // Structure-of-arrays copy for a tighter inner loop.
  const ex = new Float64Array(count); const ey = new Float64Array(count); const ez = new Float64Array(count);
  const px = new Float64Array(count); const py = new Float64Array(count); const pz = new Float64Array(count);
  const a2 = new Float64Array(count);
  for (let e = 0; e < count; e += 1) {
    const o = e * 7;
    ex[e] = elements[o]; ey[e] = elements[o + 1]; ez[e] = elements[o + 2];
    px[e] = elements[o + 3]; py[e] = elements[o + 4]; pz[e] = elements[o + 5];
    a2[e] = 0.25 * elements[o + 6] * elements[o + 6];
  }
  for (let k = 0; k < nz; k += 1) {
    const z = zs[k];
    for (let j = 0; j < ny; j += 1) {
      const y = ys[j];
      for (let i = 0; i < nx; i += 1) {
        const x = xs[i];
        let bx = 0; let by = 0; let bz = 0;
        for (let e = 0; e < count; e += 1) {
          const rx = x - ex[e]; const ry = y - ey[e]; const rz = z - ez[e];
          const r2 = rx * rx + ry * ry + rz * rz + a2[e];
          const inv = 1 / (r2 * Math.sqrt(r2));
          bx += (py[e] * rz - pz[e] * ry) * inv;
          by += (pz[e] * rx - px[e] * rz) * inv;
          bz += (px[e] * ry - py[e] * rx) * inv;
        }
        const o = ((k * ny + j) * nx + i) * 3;
        out[o] = BIOT_UM * bx; out[o + 1] = BIOT_UM * by; out[o + 2] = BIOT_UM * bz;
      }
    }
    if (onProgress) onProgress((k + 1) / nz);
  }
  return out;
}

// Phasor magnitude of a superposition sum_k a_k exp(j phi_k) B_k, each B_k a
// field volume computed for 1 A. Returns Float32 |B| per node.
export function combineMagnitude(fields, amplitudes, phasesRad) {
  const nodes = fields[0].length / 3;
  const out = new Float32Array(nodes);
  for (let v = 0; v < nodes; v += 1) {
    let rx = 0; let ry = 0; let rz = 0; let qx = 0; let qy = 0; let qz = 0;
    for (let k = 0; k < fields.length; k += 1) {
      const f = fields[k];
      const c = amplitudes[k] * Math.cos(phasesRad[k] || 0);
      const s = amplitudes[k] * Math.sin(phasesRad[k] || 0);
      const o = v * 3;
      rx += c * f[o]; ry += c * f[o + 1]; rz += c * f[o + 2];
      qx += s * f[o]; qy += s * f[o + 1]; qz += s * f[o + 2];
    }
    out[v] = Math.sqrt(rx * rx + ry * ry + rz * rz + qx * qx + qy * qy + qz * qz);
  }
  return out;
}

function lowerIndex(values, v) {
  let lo = 0; let hi = values.length - 1;
  if (v <= values[0]) return { i: 0, t: 0 };
  if (v >= values[hi]) return { i: Math.max(0, hi - 1), t: hi > 0 ? 1 : 0 };
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (values[mid] <= v) lo = mid; else hi = mid; }
  return { i: lo, t: (v - values[lo]) / (values[lo + 1] - values[lo]) };
}

// Trilinear sample of a scalar volume (outside the box: clamped to the face).
export function sampleVolume(spec, scalars, x, y, z) {
  const { xs, ys, zs } = spec;
  const nx = xs.length; const ny = ys.length;
  const a = lowerIndex(xs, x); const b = lowerIndex(ys, y); const c = lowerIndex(zs, z);
  const i1 = Math.min(a.i + 1, nx - 1); const j1 = Math.min(b.i + 1, ny - 1); const k1 = Math.min(c.i + 1, zs.length - 1);
  const at = (i, j, k) => scalars[(k * ny + j) * nx + i];
  const lerp = (p, q, t) => p + (q - p) * t;
  const c00 = lerp(at(a.i, b.i, c.i), at(i1, b.i, c.i), a.t);
  const c10 = lerp(at(a.i, j1, c.i), at(i1, j1, c.i), a.t);
  const c01 = lerp(at(a.i, b.i, k1), at(i1, b.i, k1), a.t);
  const c11 = lerp(at(a.i, j1, k1), at(i1, j1, k1), a.t);
  return lerp(lerp(c00, c10, b.t), lerp(c01, c11, b.t), c.t);
}

export function insideVolume(spec, x, y, z) {
  const { xs, ys, zs } = spec;
  return x >= xs[0] && x <= xs[xs.length - 1] && y >= ys[0] && y <= ys[ys.length - 1] && z >= zs[0] && z <= zs[zs.length - 1];
}

// ---------------------------------------------------------------------------
// Inductance (partial-element Neumann sum)
// ---------------------------------------------------------------------------

// L = mu0/(4 pi I^2) sum_ij (p_i . p_j) <1/r>_ij with the regularised kernel
// 1/sqrt(r^2 + c^2); c = h / 2.9732 reproduces the mean inverse distance of a
// square sheet cell for i = j. Near block pairs are summed cell by cell, far
// pairs with the block moments.
export function neumannInductanceH(net, cellElements, { currentA = 1, blockCells = null, nearBlocks = 2 } = {}) {
  const rows = cellElements.length / 7;
  const b = blockCells || Math.max(2, Math.ceil(Math.sqrt(net.n / 2500)));
  // Sort rows by block.
  const blockId = new Map();
  const blockX = []; const blockY = [];
  const rowBlock = new Int32Array(rows);
  for (let r = 0; r < rows; r += 1) {
    const id = r >= net.n ? net.viaLinks[r - net.n][0] : r;
    const bx = Math.floor(net.cellX[id] / b); const by = Math.floor(net.cellY[id] / b);
    const key = by * 65536 + bx;
    let k = blockId.get(key);
    if (k === undefined) { k = blockX.length; blockId.set(key, k); blockX.push(bx); blockY.push(by); }
    rowBlock[r] = k;
  }
  const nb = blockX.length;
  const start = new Int32Array(nb + 1);
  for (let r = 0; r < rows; r += 1) start[rowBlock[r] + 1] += 1;
  for (let k = 0; k < nb; k += 1) start[k + 1] += start[k];
  const fill = start.slice(0, nb);
  const order = new Int32Array(rows);
  for (let r = 0; r < rows; r += 1) order[fill[rowBlock[r]]++] = r;
  // Structure of arrays in block order; regularisation per row.
  const X = new Float64Array(rows); const Y = new Float64Array(rows); const Z = new Float64Array(rows);
  const PX = new Float64Array(rows); const PY = new Float64Array(rows); const PZ = new Float64Array(rows);
  const C2 = new Float64Array(rows);
  const c2Cell = (net.h / SQUARE_MEAN_INVERSE_DISTANCE) ** 2;
  for (let q = 0; q < rows; q += 1) {
    const o = order[q] * 7;
    X[q] = cellElements[o]; Y[q] = cellElements[o + 1]; Z[q] = cellElements[o + 2];
    PX[q] = cellElements[o + 3]; PY[q] = cellElements[o + 4]; PZ[q] = cellElements[o + 5];
    C2[q] = order[q] >= net.n ? Math.max(c2Cell, (cellElements[o + 6] / SQUARE_MEAN_INVERSE_DISTANCE) ** 2) : c2Cell;
  }
  // Block moments per distinct height (layers) for the far sum.
  const parts = [];
  for (let k = 0; k < nb; k += 1) {
    const byZ = new Map();
    for (let q = start[k]; q < start[k + 1]; q += 1) {
      let part = byZ.get(Z[q]);
      if (!part) { part = [0, 0, Z[q], 0, 0, 0, 0]; byZ.set(Z[q], part); }
      part[0] += X[q]; part[1] += Y[q]; part[3] += PX[q]; part[4] += PY[q]; part[5] += PZ[q]; part[6] += 1;
    }
    for (const p of byZ.values()) parts.push([k, p[0] / p[6], p[1] / p[6], p[2], p[3], p[4], p[5]]);
  }
  const np = parts.length;
  const pk = new Int32Array(np); const pxA = new Float64Array(np); const pyA = new Float64Array(np); const pzA = new Float64Array(np);
  const mx = new Float64Array(np); const my = new Float64Array(np); const mz = new Float64Array(np);
  parts.forEach((p, i) => { pk[i] = p[0]; pxA[i] = p[1]; pyA[i] = p[2]; pzA[i] = p[3]; mx[i] = p[4]; my[i] = p[5]; mz[i] = p[6]; });
  let sum = 0;
  // Far pairs (part level), both orders counted via the factor 2.
  for (let i = 0; i < np; i += 1) {
    const bi = pk[i];
    const bxi = blockX[bi]; const byi = blockY[bi];
    for (let j = i + 1; j < np; j += 1) {
      const bj = pk[j];
      if (Math.abs(blockX[bj] - bxi) <= nearBlocks && Math.abs(blockY[bj] - byi) <= nearBlocks) continue;
      const dot = mx[i] * mx[j] + my[i] * my[j] + mz[i] * mz[j];
      if (dot === 0) continue;
      const rx = pxA[i] - pxA[j]; const ry = pyA[i] - pyA[j]; const rz = pzA[i] - pzA[j];
      sum += 2 * dot / Math.sqrt(rx * rx + ry * ry + rz * rz);
    }
  }
  // Near pairs (cell level).
  for (let A = 0; A < nb; A += 1) {
    for (let dy = -nearBlocks; dy <= nearBlocks; dy += 1) {
      for (let dx = -nearBlocks; dx <= nearBlocks; dx += 1) {
        const B = blockId.get((blockY[A] + dy) * 65536 + blockX[A] + dx);
        if (B === undefined || B < A) continue;
        const factor = B === A ? 1 : 2;
        for (let q = start[A]; q < start[A + 1]; q += 1) {
          const x = X[q]; const y = Y[q]; const z = Z[q]; const px = PX[q]; const py = PY[q]; const pz = PZ[q]; const c2 = C2[q];
          let local = 0;
          for (let w = start[B]; w < start[B + 1]; w += 1) {
            const dot = px * PX[w] + py * PY[w] + pz * PZ[w];
            if (dot === 0) continue;
            const rx = x - X[w]; const ry = y - Y[w]; const rz = z - Z[w];
            local += dot / Math.sqrt(rx * rx + ry * ry + rz * rz + Math.max(c2, C2[w]));
          }
          sum += factor * local;
        }
      }
    }
  }
  return NEUMANN_UM * sum / (currentA * currentA);
}

// ---------------------------------------------------------------------------
// Coil recognition
// ---------------------------------------------------------------------------

function pinBox(pin) {
  const b = pin?.bbox || pin?.worldBBox;
  if (!b?.min || !b?.max) return null;
  return { min: [Number(b.min[0]), Number(b.min[1])], max: [Number(b.max[0]), Number(b.max[1])] };
}

// Shape statistics on a coarse raster of the dominant layer.
export function analyzeCoilGeometry(shapes, layers, { rays = 72, cellsAcross = 220 } = {}) {
  const byName = layerMap(layers);
  const areaByLayer = new Map();
  for (const shape of shapes) {
    if (!isMetalLayer(byName.get(upperName(shape.layer)))) continue;
    areaByLayer.set(upperName(shape.layer), (areaByLayer.get(upperName(shape.layer)) || 0) + shapeArea(shape));
  }
  if (!areaByLayer.size) return null;
  const mainLayer = [...areaByLayer.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const main = shapes.filter((s) => upperName(s.layer) === mainLayer);
  const box = unionBBox(main);
  const size = Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1]);
  const h = Math.max(size / cellsAcross, 1e-3);
  const grid = { x0: box.min[0] - h, y0: box.min[1] - h, h, nx: 0, ny: 0 };
  grid.nx = Math.ceil((box.max[0] - grid.x0) / h) + 2;
  grid.ny = Math.ceil((box.max[1] - grid.y0) / h) + 2;
  const mask = new Uint8Array(grid.nx * grid.ny);
  for (const shape of main) rasterizeShape(shape, grid, (c) => { mask[c] = 1; });
  let metal = 0;
  for (let c = 0; c < mask.length; c += 1) metal += mask[c];
  const cx = 0.5 * (box.min[0] + box.max[0]);
  const cy = 0.5 * (box.min[1] + box.max[1]);
  // Background flood fill from the border: an unreachable centre means the
  // layer itself closes a loop (guard ring / shield), not an open winding.
  const seen = new Uint8Array(mask.length);
  const queue = [];
  for (let i = 0; i < grid.nx; i += 1) { queue.push(i, (grid.ny - 1) * grid.nx + i); }
  for (let j = 0; j < grid.ny; j += 1) { queue.push(j * grid.nx, j * grid.nx + grid.nx - 1); }
  for (const c of queue) seen[c] = mask[c] ? 0 : 1;
  for (let head = 0; head < queue.length; head += 1) {
    const c = queue[head];
    if (!seen[c]) continue;
    const i = c % grid.nx;
    for (const d of [i > 0 ? -1 : 0, i < grid.nx - 1 ? 1 : 0, -grid.nx, grid.nx]) {
      const k = c + d;
      if (!d || k < 0 || k >= mask.length || seen[k] || mask[k]) continue;
      seen[k] = 1; queue.push(k);
    }
  }
  const ci = Math.floor((cx - grid.x0) / h); const cj = Math.floor((cy - grid.y0) / h);
  const centreCell = cj * grid.nx + ci;
  const centreMetal = mask[centreCell] === 1;
  const closedLoop = !centreMetal && !seen[centreCell];
  // Rays: metal runs along each direction.
  const runCounts = []; const firstHits = []; const lastHits = [];
  let coveredRays = 0;
  for (let r = 0; r < rays; r += 1) {
    const angle = 2 * Math.PI * (r + 0.5) / rays;
    const dx = Math.cos(angle); const dy = Math.sin(angle);
    let inMetal = false; let runs = 0; let first = -1; let last = -1;
    for (let s = 0; s < 2 * cellsAcross; s += 1) {
      const d = (s + 0.5) * h * 0.5;
      const x = cx + dx * d; const y = cy + dy * d;
      const i = Math.floor((x - grid.x0) / h); const j = Math.floor((y - grid.y0) / h);
      if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) break;
      const m = mask[j * grid.nx + i] === 1;
      if (m && !inMetal) { runs += 1; if (first < 0) first = d; }
      if (m) last = d;
      inMetal = m;
    }
    runCounts.push(runs);
    if (runs) { coveredRays += 1; firstHits.push(first); lastHits.push(last); }
  }
  const median = (values) => { const v = [...values].sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : 0; };
  const meanRuns = runCounts.reduce((a, b) => a + b, 0) / rays;
  const fill = metal / Math.max(1, ((box.max[0] - box.min[0]) / h) * ((box.max[1] - box.min[1]) / h));
  const inner = 2 * median(firstHits);
  const outer = 2 * median(lastHits);
  const metalArea = [...areaByLayer.values()].reduce((a, b) => a + b, 0);
  return {
    mainLayer: main[0].layer, center: [cx, cy], bbox: box, sizeUm: size,
    aspect: size / Math.max(1e-9, Math.min(box.max[0] - box.min[0], box.max[1] - box.min[1])),
    coverage: coveredRays / rays, turns: meanRuns, closedLoop, centreMetal,
    fill, innerUm: inner, outerUm: outer, holeRatio: outer > 0 ? inner / outer : 0,
    metalAreaUm2: metalArea, layers: [...areaByLayer.keys()],
  };
}

function scoreCoil(stats, thicknessRatio = 1) {
  const reasons = [];
  let score = 0;
  if (stats.centreMetal) reasons.push('metal at the centre (not a winding around an opening)');
  if (stats.coverage >= 0.75 && !stats.centreMetal) { score += 0.3; reasons.push(`conductor surrounds the centre (${Math.round(stats.coverage * 100)}% of directions)`); }
  else reasons.push(`conductor covers only ${Math.round(stats.coverage * 100)}% of directions`);
  if (!stats.centreMetal && stats.holeRatio >= 0.1) { score += 0.2; reasons.push(`open centre (din/dout ${stats.holeRatio.toFixed(2)})`); }
  if (stats.fill >= 0.03 && stats.fill <= 0.6) { score += 0.2; reasons.push(`low fill (${Math.round(stats.fill * 100)}%)`); }
  if (stats.sizeUm >= 20) { score += 0.15; reasons.push(`large (${stats.sizeUm.toFixed(0)} um)`); }
  if (stats.turns >= 0.9 && !stats.centreMetal) { score += 0.15; reasons.push(`~${stats.turns.toFixed(1)} turns`); }
  if (stats.closedLoop) { score -= 0.6; reasons.push('closed loop on one layer (looks like a guard ring or shield)'); }
  if (stats.aspect > 3) { score -= 0.3; reasons.push(`elongated (aspect ${stats.aspect.toFixed(1)})`); }
  if (thicknessRatio < 0.4) { score -= 0.3; reasons.push(`thin metal (${Math.round(thicknessRatio * 100)}% of the thickest)`); }
  return { confidence: Math.max(0, Math.min(1, score)), reasons };
}

export function pinsForShapes(shapes, pins) {
  const result = [];
  for (const pin of pins || []) {
    const box = pinBox(pin);
    if (!box) continue;
    const cx = 0.5 * (box.min[0] + box.max[0]);
    const cy = 0.5 * (box.min[1] + box.max[1]);
    const layer = upperName(pin.layer);
    const hit = shapes.some((shape) => (!layer || upperName(shape.layer) === layer)
      && bboxOverlap(shapeBBox(shape), box) && (pointInRings(shapeRings(shape), cx, cy)
        || shapesTouch(shape, { footprints: [[[box.min[0], box.min[1]], [box.max[0], box.min[1]], [box.max[0], box.max[1]], [box.min[0], box.max[1]]]] })));
    if (hit) result.push({ name: pin.name || pin.terminal || 'pin', layer: pin.layer, bbox: box, netKey: pin.netKey, hierPath: pin.hierPath || '', source: 'pin' });
  }
  return result;
}

// Choose the two ports among candidate pins: the pair farthest apart along
// the conductor (a centre tap lies in the middle of the path).
export function choosePorts(net, pins) {
  if (pins.length < 2) return null;
  if (pins.length === 2) return pins;
  const cellSets = pins.map((pin) => portCells(net, pin));
  let best = null; let bestD = -1;
  for (let a = 0; a < pins.length; a += 1) {
    const dist = hopDistance(net, cellSets[a]);
    for (let b = a + 1; b < pins.length; b += 1) {
      const d = Math.min(...cellSets[b].map((id) => (dist[id] < 0 ? -1 : dist[id])));
      if (d > bestD) { bestD = d; best = [pins[a], pins[b]]; }
    }
  }
  return best;
}

// Describe one conductor group as a coil: geometry stats, confidence, ports.
// Heuristic score of a conductor group from its geometry alone (no grids).
export function coilScore(shapes, layers, options = {}) {
  const stats = analyzeCoilGeometry(shapes, layers, options);
  if (!stats) return null;
  const byName = layerMap(layers);
  const thickest = Math.max(1e-9, ...(layers || []).filter(isMetalLayer).map(layerThicknessUm));
  return { stats, ...scoreCoil(stats, layerThicknessUm(byName.get(upperName(stats.mainLayer))) / thickest) };
}

// `minConfidence`: heuristic groups scoring below it return null before the
// (comparatively expensive) port search.
export function describeCoil(shapes, layers, pins, { source = 'heuristic', label = '', minConfidence = 0 } = {}) {
  const scored = coilScore(shapes, layers);
  if (!scored) return null;
  const { stats, confidence, reasons } = scored;
  if (source === 'heuristic' && confidence < minConfidence) return null;
  const coarse = buildConductorGrid(shapes, layers, { h: Math.max(stats.sizeUm / 160, chooseCellSize(shapes, layers, { target: 6000, maxUnknowns: 12000 })) });
  const candidates = pinsForShapes(shapes, pins);
  const ends = coarse.n ? autoPorts(coarse) : [];
  let ports = coarse.n ? choosePorts(coarse, candidates) : null;
  if (!ports && coarse.n) ports = ends;
  return {
    label, source, confidence: source === 'heuristic' ? confidence : Math.max(confidence, 0.95), reasons,
    shapeIndices: shapes.map((s) => s.index), layers: stats.layers, mainLayer: stats.mainLayer,
    center: stats.center, bbox: unionBBox(shapes), outerUm: stats.outerUm, innerUm: stats.innerUm,
    turns: stats.turns, closedLoop: stats.closedLoop, fill: stats.fill, coverage: stats.coverage,
    ports: ports || [], extraPins: candidates.filter((p) => !(ports || []).includes(p)), autoPorts: ends,
  };
}

// Find inductors/transformer windings. `shapes` follow api.layout.shapes();
// `devices` follow api.layout.devices(); `pins` follow api.layout.pins().
// `onProgress(done, total)` is called while the heuristic groups are scored.
// Groups are screened on a coarse raster first; only those that could still
// reach `minConfidence` get the full analysis.
export function recognizeCoils({ shapes, layers, devices = [], pins = [], topMetals = 3, minSizeUm = 15, minConfidence = 0.5, onProgress = null, synonyms = DEFAULT_DEVICE_SYNONYMS } = {}) {
  const byName = layerMap(layers);
  const conductor = (shape) => {
    const layer = byName.get(upperName(shape.layer));
    return isMetalLayer(layer) || isViaLayer(layer);
  };
  const coils = [];
  const claimed = new Set();
  const inductive = (devices || []).filter((d) => coilKindOf(d.kind, synonyms));
  for (const device of inductive) {
    const path = String(device.hierPath || '');
    const own = shapes.filter((s) => conductor(s) && (s.hierPath === path || String(s.hierPath || '').startsWith(`${path}/`)));
    if (!own.length) continue;
    const components = connectedComponents(own, layers).map((group) => group.map((i) => own[i]));
    const size = (group) => { const b = unionBBox(group); return Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]); };
    const largest = components.reduce((m, g) => Math.max(m, size(g)), -Infinity);
    components.filter((group) => size(group) >= 0.3 * largest).forEach((group, k) => {
      const coil = describeCoil(group, layers, pins, { source: 'device', label: `${path}${components.length > 1 ? ` #${k + 1}` : ''}` });
      if (!coil) return;
      coil.kind = coilKindOf(device.kind, synonyms) || 'coil';
      coils.push(coil);
      group.forEach((s) => claimed.add(s.index));
    });
  }
  const allowed = topConductorLayers(layers, topMetals);
  const candidates = shapes.filter((s) => allowed.has(upperName(s.layer)) && !claimed.has(s.index));
  const groups = connectedComponents(candidates, layers);
  let screened = 0;
  for (let g = 0; g < groups.length; g += 1) {
    if (onProgress && g % 256 === 0) onProgress(g, groups.length);
    const members = groups[g].map((i) => candidates[i]);
    const metal = members.filter((s) => isMetalLayer(byName.get(upperName(s.layer))));
    if (!metal.length) continue;
    const b = unionBBox(metal);
    if (Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]) < minSizeUm) continue;
    // Coarse screen (no closed-loop penalty: narrow gaps close up at low resolution).
    const quick = coilScore(members, layers, { cellsAcross: 64, rays: 36 });
    const loopPenalty = quick?.stats.closedLoop ? 0.6 : 0;
    if (!quick || quick.confidence + loopPenalty < minConfidence) continue;
    screened += 1;
    const coil = describeCoil(members, layers, pins, { source: 'heuristic', minConfidence });
    if (!coil || coil.confidence < minConfidence) continue;
    coil.kind = 'inductor';
    coils.push(coil);
  }
  if (onProgress) onProgress(groups.length, groups.length);
  coils.sort((a, b) => b.confidence - a.confidence || (b.outerUm || 0) - (a.outerUm || 0));
  coils.forEach((coil, k) => { if (!coil.label) coil.label = `Coil ${k + 1} (${coil.mainLayer}, ${coil.outerUm.toFixed(0)} um)`; });
  coils.stats = { candidates: candidates.length, groups: groups.length, screened };
  return coils;
}

// ---------------------------------------------------------------------------
// End-to-end analysis of one coil
// ---------------------------------------------------------------------------

export function analyzeCoil(shapes, layers, ports, {
  h = null, targetUnknowns = 40000, currentA = 1, sigmaOverrides = {}, edgeWeighting = null,
  elementTarget = 4000, tolerance = 1e-7, computeInductance = true,
} = {}) {
  const t0 = nowMs();
  const cell = h || chooseCellSize(shapes, layers, { target: targetUnknowns });
  const net = buildConductorGrid(shapes, layers, { h: cell, sigmaOverrides });
  const t1 = nowMs();
  if (!net.n) throw Object.assign(new Error('The coil has no conductor cells'), { code: 'EM-EMPTY' });
  if (!ports || ports.length < 2) throw Object.assign(new Error('A coil needs two ports'), { code: 'EM-PORTS' });
  const a = portCells(net, ports[0]);
  const b = portCells(net, ports[1]).filter((id) => !a.includes(id));
  if (!a.length || !b.length) throw Object.assign(new Error('Ports do not touch the conductor'), { code: 'EM-PORTS' });
  const solution = solvePotential(net, a, b, { tolerance });
  const t2 = nowMs();
  const cells = cellCurrentElements(net, solution, { currentA, edgeWeighting });
  const { elements, blockCells } = aggregateElements(net, cells, elementTarget);
  const t3 = nowMs();
  const inductanceH = computeInductance ? neumannInductanceH(net, cells, { currentA }) : NaN;
  const t4 = nowMs();
  return {
    net, solution, cells, elements, blockCells, inductanceH, resistanceOhm: solution.resistanceOhm,
    unknowns: net.n, cellUm: net.h, iterations: solution.iterations, residual: solution.residual,
    timingsMs: { grid: t1 - t0, solve: t2 - t1, elements: t3 - t2, inductance: t4 - t3 },
  };
}

function nowMs() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

// Peak-normalised dB helpers for display.
export function percentile(values, q) {
  const sample = [];
  const step = Math.max(1, Math.floor(values.length / 20000));
  for (let i = 0; i < values.length; i += step) if (values[i] > 0) sample.push(values[i]);
  if (!sample.length) return 0;
  sample.sort((a, b) => a - b);
  return sample[Math.min(sample.length - 1, Math.floor(q * sample.length))];
}

// Shapes (not in `exclude`) whose sampled |B| exceeds `thresholdT`.
// Samples the bbox centre, corners and edge midpoints at the layer mid-height.
export function affectedShapes(spec, magnitude, shapes, layers, { exclude = new Set(), thresholdT = 0 } = {}) {
  const byName = layerMap(layers);
  const rows = [];
  for (const shape of shapes) {
    if (exclude.has(shape.index)) continue;
    const layer = byName.get(upperName(shape.layer));
    if (!layer) continue;
    const z = 0.5 * (Number(layer.zBottomUm) + Number(layer.zTopUm));
    if (!Number.isFinite(z)) continue;
    const b = shapeBBox(shape);
    const xs = [b.min[0], 0.5 * (b.min[0] + b.max[0]), b.max[0]];
    const ys = [b.min[1], 0.5 * (b.min[1] + b.max[1]), b.max[1]];
    let peak = 0; let any = false;
    for (const x of xs) for (const y of ys) {
      if (!insideVolume(spec, x, y, z)) continue;
      any = true;
      peak = Math.max(peak, sampleVolume(spec, magnitude, x, y, z));
    }
    if (any && peak >= thresholdT) rows.push({ index: shape.index, layer: shape.layer, hierPath: shape.hierPath || '', net: shape.net || '', netKey: shape.netKey || '', peakT: peak });
  }
  rows.sort((p, q) => q.peakT - p.peakT);
  return rows;
}

// ---------------------------------------------------------------------------
// Compact transfer of shapes to a worker
// ---------------------------------------------------------------------------

// Incremental packer: add({ index, layer, footprints, holes?, group? }) then
// finish() -> { meta: Int32Array, coords: Float64Array, layers: string[],
// groups: string[] } with transferable buffers. `group` is an optional string
// (e.g. a device path) carried per shape as `hierPath`.
// Packs shapes into two typed arrays for a cheap transfer to the worker. The
// buffers grow by doubling, so finish() returns views without copying (the
// caller transfers their buffers).
export function createShapePacker() {
  let meta = new Int32Array(1024); let m = 0;
  let coords = new Float64Array(4096); let c = 0;
  const layerIds = new Map(); const groupIds = new Map([['', 0]]);
  const id = (map, key) => { if (!map.has(key)) map.set(key, map.size); return map.get(key); };
  const room = (needMeta, needCoords) => {
    if (m + needMeta > meta.length) { const next = new Int32Array(Math.max(meta.length * 2, m + needMeta)); next.set(meta.subarray(0, m)); meta = next; }
    if (c + needCoords > coords.length) { const next = new Float64Array(Math.max(coords.length * 2, c + needCoords)); next.set(coords.subarray(0, c)); coords = next; }
  };
  return {
    get count() { return m; },
    add(shape) {
      const rings = [];
      let points = 0;
      for (const ring of shape.footprints || []) if (ring && ring.length >= 3) { rings.push(0, ring); points += ring.length; }
      for (const ring of shape.holes || []) if (ring && ring.length >= 3) { rings.push(1, ring); points += ring.length; }
      if (!rings.length) return;
      room(4 + rings.length, 2 * points);
      meta[m++] = shape.index; meta[m++] = id(layerIds, String(shape.layer || '').toUpperCase());
      meta[m++] = id(groupIds, shape.group || ''); meta[m++] = rings.length / 2;
      for (let r = 0; r < rings.length; r += 2) {
        const ring = rings[r + 1];
        meta[m++] = rings[r]; meta[m++] = ring.length;
        for (const point of ring) { coords[c++] = Number(point[0]); coords[c++] = Number(point[1]); }
      }
    },
    finish() {
      return { meta: meta.subarray(0, m), coords: coords.subarray(0, c), layers: [...layerIds.keys()], groups: [...groupIds.keys()] };
    },
  };
}

export function unpackShapes({ meta, coords, layers, groups }) {
  const shapes = [];
  let c = 0;
  for (let i = 0; i < meta.length;) {
    const index = meta[i]; const layer = layers[meta[i + 1]]; const group = groups[meta[i + 2]]; const rings = meta[i + 3];
    i += 4;
    const footprints = []; const holes = [];
    const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
    for (let r = 0; r < rings; r += 1) {
      const hole = meta[i]; const count = meta[i + 1];
      i += 2;
      const ring = new Array(count);
      for (let k = 0; k < count; k += 1) {
        const x = coords[c++]; const y = coords[c++];
        ring[k] = [x, y];
        if (!hole) {
          if (x < bbox.min[0]) bbox.min[0] = x; if (y < bbox.min[1]) bbox.min[1] = y;
          if (x > bbox.max[0]) bbox.max[0] = x; if (y > bbox.max[1]) bbox.max[1] = y;
        }
      }
      (hole ? holes : footprints).push(ring);
    }
    shapes.push({ index, layer, hierPath: group, bbox, footprints, ...(holes.length ? { holes } : {}) });
  }
  return shapes;
}

// ---------------------------------------------------------------------------
// Field regions: one block per isolated coil, coupled coils merged
// ---------------------------------------------------------------------------

export function expandedBox(bbox, padUm) {
  return { min: [bbox.min[0] - padUm, bbox.min[1] - padUm], max: [bbox.max[0] + padUm, bbox.max[1] + padUm] };
}

// coils: [{ bbox, outerUm }] -> [{ members: [indices], bbox (expanded union), padUm }].
// Each coil's region is its bbox grown by k x its outer size (k clamped to
// 0.5..2); regions that intersect are merged (transitively) and get one volume.
export function fieldRegions(coils, { k = 1 } = {}) {
  const factor = Math.min(2, Math.max(0.5, Number(k) || 1));
  const boxes = coils.map((coil) => {
    const size = Math.max(coil.outerUm || 0, coil.bbox.max[0] - coil.bbox.min[0], coil.bbox.max[1] - coil.bbox.min[1]);
    return { pad: factor * size, box: expandedBox(coil.bbox, factor * size) };
  });
  const parent = coils.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < coils.length; i += 1) for (let j = i + 1; j < coils.length; j += 1) {
    if (bboxOverlap(boxes[i].box, boxes[j].box)) parent[find(i)] = find(j);
  }
  const groups = new Map();
  coils.forEach((_, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });
  return [...groups.values()].map((members) => {
    const bbox = { min: [Infinity, Infinity], max: [-Infinity, -Infinity] };
    let padUm = 0;
    for (const i of members) {
      const b = boxes[i].box;
      bbox.min[0] = Math.min(bbox.min[0], b.min[0]); bbox.min[1] = Math.min(bbox.min[1], b.min[1]);
      bbox.max[0] = Math.max(bbox.max[0], b.max[0]); bbox.max[1] = Math.max(bbox.max[1], b.max[1]);
      padUm = Math.max(padUm, boxes[i].pad);
    }
    return { members, bbox, padUm, factor };
  });
}
