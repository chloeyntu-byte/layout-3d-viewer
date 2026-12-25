// Grid-indexed ray picking of records.
import * as THREE from '../../vendor/three.module.min.js';
import { S } from './state.js';
import { canvas, routingToggle, zScale } from './dom.js';
import { clamp } from './util.js';
import { camera } from './scene-graph.js';
import { verticalUnit } from './layers.js';
import { recordInvisible } from './colors.js';

// ---- Shape picking ------------------------------------------------------------------------------
// Each batch gets a lazily built uniform grid (CSR arrays) over its records' layout bboxes. A pick
// walks the grid cells crossed by the ray inside each visible layer's height band (DDA), so the cost
// follows the cells under the cursor, not the number of shapes. Polygons are tested exactly as
// extruded footprints (caps + side walls, holes by even-odd rule); boxes with a slab test.
const PICK_LARGE_CELL_SPAN = 64;
export const pickRaycaster = new THREE.Raycaster();
export const pickNdc = new THREE.Vector2();
const pickInverse = new THREE.Matrix4();
const pickOrigin = new THREE.Vector3();
const pickDirection = new THREE.Vector3();
const pickLinear = new THREE.Matrix3();
let pickStampSerial = 0;

export function batchPickGrid(batch) {
  if (batch.pickGrid && batch.pickGrid.serial === S.pickIndexSerial) return batch.pickGrid;
  const records = batch.records;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const record of records) {
    const bbox = record.bbox;
    if (bbox.min[0] < minX) minX = bbox.min[0]; if (bbox.max[0] > maxX) maxX = bbox.max[0];
    if (bbox.min[1] < minY) minY = bbox.min[1]; if (bbox.max[1] > maxY) maxY = bbox.max[1];
  }
  const width = Math.max(maxX - minX, 1e-9);
  const height = Math.max(maxY - minY, 1e-9);
  const cells = clamp(Math.ceil(records.length / 4), 1, 262144);
  const nx = clamp(Math.round(Math.sqrt((cells * width) / height)), 1, 1024);
  const ny = clamp(Math.round(cells / nx), 1, 1024);
  const sx = width / nx;
  const sy = height / ny;
  const cellRange = (bbox) => [
    clamp(Math.floor((bbox.min[0] - minX) / sx), 0, nx - 1), clamp(Math.floor((bbox.max[0] - minX) / sx), 0, nx - 1),
    clamp(Math.floor((bbox.min[1] - minY) / sy), 0, ny - 1), clamp(Math.floor((bbox.max[1] - minY) / sy), 0, ny - 1),
  ];
  const offsets = new Uint32Array(nx * ny + 1);
  const large = [];
  for (let index = 0; index < records.length; index += 1) {
    const [x0, x1, y0, y1] = cellRange(records[index].bbox);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > PICK_LARGE_CELL_SPAN) { large.push(index); continue; }
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) offsets[y * nx + x + 1] += 1;
  }
  for (let cell = 0; cell < nx * ny; cell += 1) offsets[cell + 1] += offsets[cell];
  const cursor = offsets.slice(0, nx * ny);
  const items = new Uint32Array(offsets[nx * ny]);
  for (let index = 0; index < records.length; index += 1) {
    const [x0, x1, y0, y1] = cellRange(records[index].bbox);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > PICK_LARGE_CELL_SPAN) continue;
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) items[cursor[y * nx + x]++] = index;
  }
  batch.pickGrid = { serial: S.pickIndexSerial, minX, minY, maxX, maxY, sx, sy, nx, ny, offsets, items, large, stamp: new Uint32Array(records.length) };
  return batch.pickGrid;
}

// Ray (layout x/y + vertical) against an axis-aligned prism; returns the entry parameter or Infinity.
function rayBoxParameter(ray, minX, minY, maxX, maxY, y0, y1) {
  let near = ray.t0;
  let far = ray.t1;
  for (const [origin, direction, low, high] of [[ray.px, ray.vx, minX, maxX], [ray.py, ray.vy, minY, maxY], [ray.oy, ray.dy, y0, y1]]) {
    if (Math.abs(direction) < 1e-15) {
      if (origin < low || origin > high) return Infinity;
      continue;
    }
    let first = (low - origin) / direction;
    let second = (high - origin) / direction;
    if (first > second) [first, second] = [second, first];
    if (first > near) near = first;
    if (second < far) far = second;
    if (near > far) return Infinity;
  }
  return near;
}

export function pointInRings(x, y, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      const a = ring[index];
      const b = ring[previous];
      if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
  }
  return inside;
}

function rayPrismParameter(ray, rings, y0, y1) {
  let best = Infinity;
  if (Math.abs(ray.dy) > 1e-15) {
    for (const level of [y0, y1]) {
      const t = (level - ray.oy) / ray.dy;
      if (t >= ray.t0 && t <= ray.t1 && t < best && pointInRings(ray.px + ray.vx * t, ray.py + ray.vy * t, rings)) best = t;
    }
  }
  for (const ring of rings) {
    for (let index = 0; index < ring.length; index += 1) {
      const a = ring[index];
      const b = ring[(index + 1) % ring.length];
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const denominator = ray.vx * ey - ray.vy * ex;
      if (Math.abs(denominator) < 1e-15) continue;
      const qx = a[0] - ray.px;
      const qy = a[1] - ray.py;
      const t = (qx * ey - qy * ex) / denominator;
      const u = (qx * ray.vy - qy * ray.vx) / denominator;
      if (u < 0 || u > 1 || t < ray.t0 || t > ray.t1 || t >= best) continue;
      const height = ray.oy + ray.dy * t;
      if (height >= y0 && height <= y1) best = t;
    }
  }
  return best;
}

function recordPickParameter(batch, record, ray, y0, y1) {
  const bbox = record.bbox;
  const boxT = rayBoxParameter(ray, bbox.min[0], bbox.min[1], bbox.max[0], bbox.max[1], y0, y1);
  if (!Number.isFinite(boxT) || batch.kind !== 'polygon-batch' || !record.footprint) return boxT;
  const rings = [record.footprint, ...(record.shape?.holes || [])].filter((ring) => Array.isArray(ring) && ring.length >= 3);
  return rayPrismParameter(ray, rings, y0, y1);
}

export function pickBatch(batch, worldRay, best) {
  const group = batch.mesh.parent;
  if (!group) return best;
  group.updateWorldMatrix(true, false);
  pickInverse.copy(group.matrixWorld).invert();
  pickOrigin.copy(worldRay.origin).applyMatrix4(pickInverse);
  // Not normalised: the ray parameter stays the world distance in every layer's local frame.
  pickDirection.copy(worldRay.direction).applyMatrix3(pickLinear.setFromMatrix4(pickInverse));
  const y0 = batch.kind === 'connector-batch' ? batch.span.bottom : 0;
  const y1 = batch.kind === 'connector-batch' ? batch.span.top : 1;
  const ray = { px: pickOrigin.x + S.currentBounds.centerX, py: S.currentBounds.centerY - pickOrigin.z, oy: pickOrigin.y,
    vx: pickDirection.x, vy: -pickDirection.z, dy: pickDirection.y, t0: 0, t1: best.t };
  // Clip to the band of this layer, then to the grid rectangle.
  if (Math.abs(ray.dy) < 1e-15) {
    if (ray.oy < y0 || ray.oy > y1) return best;
  } else {
    const first = (y0 - ray.oy) / ray.dy;
    const second = (y1 - ray.oy) / ray.dy;
    ray.t0 = Math.max(ray.t0, Math.min(first, second));
    ray.t1 = Math.min(ray.t1, Math.max(first, second));
  }
  if (ray.t0 > ray.t1) return best;
  const grid = batchPickGrid(batch);
  const span = { t0: ray.t0, t1: ray.t1, oy: 0, dy: 0, px: ray.px, py: ray.py, vx: ray.vx, vy: ray.vy };
  const gridEntry = rayBoxParameter({ ...span }, grid.minX, grid.minY, grid.maxX, grid.maxY, 0, 0);
  pickStampSerial = (pickStampSerial + 1) >>> 0 || 1;
  const stamp = grid.stamp;
  let found = best;
  const test = (index) => {
    if (stamp[index] === pickStampSerial) return;
    stamp[index] = pickStampSerial;
    const record = batch.records[index];
    if (recordInvisible(record)) return; // hidden by api.overlay.shapeOpacity
    const t = recordPickParameter(batch, record, ray, y0, y1);
    if (t < found.t) found = { t, record, batch };
  };
  for (const index of grid.large) test(index);
  if (!Number.isFinite(gridEntry)) return found;
  // Amanatides-Woo traversal of the cells the ray crosses, nearest first.
  let t = gridEntry;
  const startX = ray.px + ray.vx * t;
  const startY = ray.py + ray.vy * t;
  let cellX = clamp(Math.floor((startX - grid.minX) / grid.sx), 0, grid.nx - 1);
  let cellY = clamp(Math.floor((startY - grid.minY) / grid.sy), 0, grid.ny - 1);
  const stepX = ray.vx > 0 ? 1 : -1;
  const stepY = ray.vy > 0 ? 1 : -1;
  const deltaX = Math.abs(ray.vx) < 1e-15 ? Infinity : grid.sx / Math.abs(ray.vx);
  const deltaY = Math.abs(ray.vy) < 1e-15 ? Infinity : grid.sy / Math.abs(ray.vy);
  let nextX = Math.abs(ray.vx) < 1e-15 ? Infinity : (grid.minX + (cellX + (stepX > 0 ? 1 : 0)) * grid.sx - ray.px) / ray.vx;
  let nextY = Math.abs(ray.vy) < 1e-15 ? Infinity : (grid.minY + (cellY + (stepY > 0 ? 1 : 0)) * grid.sy - ray.py) / ray.vy;
  for (let guard = 0; guard < grid.nx + grid.ny + 4; guard += 1) {
    if (t > found.t || t > ray.t1) break;
    const cell = cellY * grid.nx + cellX;
    for (let item = grid.offsets[cell]; item < grid.offsets[cell + 1]; item += 1) test(grid.items[item]);
    if (nextX < nextY) {
      t = nextX; nextX += deltaX; cellX += stepX;
      if (cellX < 0 || cellX >= grid.nx) break;
    } else {
      t = nextY; nextY += deltaY; cellY += stepY;
      if (cellY < 0 || cellY >= grid.ny) break;
    }
  }
  return found;
}

// Builds the pick grids one batch per idle period after a (re)build, so the first hover/click does
// not pay for indexing the whole layout.
let pickWarmupHandle = null;
export function schedulePickIndexWarmup() {
  if (pickWarmupHandle != null) return;
  const idle = window.requestIdleCallback
    ? (callback) => window.requestIdleCallback(callback, { timeout: 2000 })
    : (callback) => window.setTimeout(() => callback({ timeRemaining: () => 8 }), 60);
  const step = (deadline) => {
    pickWarmupHandle = null;
    const pending = [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]
      .filter((batch) => !batch.disposed && !(batch.pickGrid && batch.pickGrid.serial === S.pickIndexSerial));
    for (const batch of pending) {
      batchPickGrid(batch);
      if (deadline.timeRemaining() < 4) break;
    }
    if (pending.some((batch) => !(batch.pickGrid && batch.pickGrid.serial === S.pickIndexSerial))) pickWarmupHandle = idle(step);
  };
  pickWarmupHandle = idle(step);
}

// Nearest visible routing/connector record under a client (CSS pixel) position, or null.
// The viewer's hover tooltip and the extension 'hover' event ask for the same pixel in the same
// frame: one pick serves both until anything requests a render (pickCache, declared with the state).
export function pickRecordAt(clientX, clientY) {
  if (!S.currentData || !S.currentBounds || routingToggle?.checked === false) return null;
  if (S.pickCache && S.pickCache.x === clientX && S.pickCache.y === clientY) return S.pickCache.hit;
  const hit = pickRecordAtUncached(clientX, clientY);
  S.pickCache = { x: clientX, y: clientY, hit };
  return hit;
}

function pickRecordAtUncached(clientX, clientY) {
  const startedAt = performance.now();
  const rect = canvas.getBoundingClientRect();
  pickNdc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  camera.updateMatrixWorld();
  pickRaycaster.setFromCamera(pickNdc, camera);
  let best = { t: Infinity, record: null, batch: null };
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    if (batch.disposed || S.layerVisibility.get(batch.layer) === false) continue;
    best = pickBatch(batch, pickRaycaster.ray, best);
  }
  S.lastPickMs = performance.now() - startedAt;
  if (!best.record) return null;
  const point = pickRaycaster.ray.at(best.t, new THREE.Vector3());
  const record = best.record;
  const shape = record.shape || record.source;
  const unit = Number(zScale?.value || 1) * verticalUnit();
  return {
    record,
    shapeIndex: Number.isInteger(shape?.shapeIndex) ? shape.shapeIndex : -1,
    layer: record.layer,
    netKey: record.netKey || '',
    hierPath: record.hierPath || '',
    memberCount: record.records?.length || 1,
    distance: best.t,
    point: { x: point.x + S.currentBounds.centerX, y: S.currentBounds.centerY - point.z, zUm: unit > 0 ? point.y / unit : 0 },
    worldPoint: point,
  };
}

// Automation/inspection hook (additive): plain data, no live objects.
window.__VL3D_PICK = (clientX, clientY) => {
  const hit = pickRecordAt(clientX, clientY);
  if (!hit) return null;
  const { record, worldPoint, ...summary } = hit;
  return summary;
};
