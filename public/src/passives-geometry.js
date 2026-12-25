// Conductor geometry for the passives service (public/src/viewer/passives.js): which shapes of a module
// touch, and where the two ends of a conductor are. Pure computation (no DOM, no three.js), used in the page,
// in a worker and under node. Lengths are micrometres. Nothing electrical happens here: no field, current or
// inductance.

function upperName(value) {
  return String(value || '').trim().toUpperCase();
}

export function layerThicknessUm(layer) {
  const explicit = Number(layer?.thicknessUm);
  if (explicit > 0) return explicit;
  const top = Number(layer?.zTopUm);
  const bottom = Number(layer?.zBottomUm);
  return top > bottom ? top - bottom : 0;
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

function layerMap(layers) {
  const map = new Map();
  for (const layer of layers || []) map.set(upperName(layer.name), layer);
  return map;
}

function ringArea(ring) {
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

function shapeArea(shape) {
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

function bboxOverlap(a, b, tolerance = 0) {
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
function rasterizeShape(shape, grid, visit) {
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

export function unionBBox(shapes) {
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

// Rasterise a conductor into one cell grid per metal layer, joined by its vias, as an adjacency list (CSR):
// enough to walk along the conductor. No conductances.
export function buildConductorGrid(shapes, layers, { h, margin = 1 } = {}) {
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
    if (!isMetalLayer(layer)) continue;
    if (!slotIndex.has(name)) {
      slotIndex.set(name, slots.length);
      slots.push({ name: layer.name, mask: new Int32Array(nx * ny).fill(-1) });
    }
    const { mask } = slots[slotIndex.get(name)];
    rasterizeShape(shape, grid, (c) => { mask[c] = 0; });
  }
  let n = 0;
  for (const { mask } of slots) for (let c = 0; c < mask.length; c += 1) if (mask[c] === 0) mask[c] = n++;
  const cellX = new Int32Array(n);
  const cellY = new Int32Array(n);
  const cellSlot = new Uint8Array(n);
  const edges = []; // pairs of cells
  slots.forEach(({ mask }, s) => {
    for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
      const id = mask[j * nx + i];
      if (id < 0) continue;
      cellX[id] = i; cellY[id] = j; cellSlot[id] = s;
      if (i + 1 < nx && mask[j * nx + i + 1] >= 0) edges.push(id, mask[j * nx + i + 1]);
      if (j + 1 < ny && mask[(j + 1) * nx + i] >= 0) edges.push(id, mask[(j + 1) * nx + i]);
    }
  });
  const viaPairs = new Set();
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
    for (const c of covered) {
      const a = lower.mask[c];
      const b = upper.mask[c];
      const key = a * 4294967296 + b;
      if (a < 0 || b < 0 || viaPairs.has(key)) continue;
      viaPairs.add(key);
      edges.push(a, b);
    }
  }
  const rowPtr = new Int32Array(n + 1);
  for (let e = 0; e < edges.length; e += 1) rowPtr[edges[e] + 1] += 1;
  for (let i = 0; i < n; i += 1) rowPtr[i + 1] += rowPtr[i];
  const fill = rowPtr.slice(0, n);
  const colIdx = new Int32Array(rowPtr[n]);
  for (let e = 0; e < edges.length; e += 2) {
    colIdx[fill[edges[e]]++] = edges[e + 1];
    colIdx[fill[edges[e + 1]]++] = edges[e];
  }
  return { ...grid, slots, n, cellX, cellY, cellSlot, rowPtr, colIdx };
}

function cellCenter(net, id) {
  return [net.x0 + (net.cellX[id] + 0.5) * net.h, net.y0 + (net.cellY[id] + 0.5) * net.h];
}

// Unweighted breadth-first hop distance from a set of seed cells.
function hopDistance(net, seeds) {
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
function portCells(net, port) {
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

function pinBox(pin) {
  const b = pin?.bbox || pin?.worldBBox;
  if (!b?.min || !b?.max) return null;
  return { min: [Number(b.min[0]), Number(b.min[1])], max: [Number(b.max[0]), Number(b.max[1])] };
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
