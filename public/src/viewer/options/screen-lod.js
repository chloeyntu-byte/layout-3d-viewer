// View options `lod.screen-size` and `lod.via-size`: geometry for software rendering.
//
// Boxes (rectangular shapes, vias, contacts) are InstancedMesh batches: one draw call each, ideal on a
// GPU. A software rasteriser instead sets up one internal draw per *instance*, which dominates a still
// frame. While this option is active every instanced batch is drawn through merged, non-instanced
// meshes that hold the same boxes:
//   * spatial tiles (~4 000 boxes), so zooming in really skips what is outside the view;
//   * of a tile that reaches out of the view (or, after a reload, out of the part that is drawn again) only the
//     boxes inside it;
//   * per tile only the faces that can face the camera (the others would be culled one by one);
//   * metals thinner than MIN_SIDE_PX on screen are drawn as their top faces only;
//   * optionally (`lod.via-size` > 0) so are vias/contacts narrower than that many pixels. Off by
//     default: it saves little more and distant via pillars disappear.
// The merged meshes are children of the original objects, whose own drawing is switched off through
// their layer mask: visibility, motion preview, section, outline and Z scale keep acting on the originals.
// Colours are copied from the batch's typed arrays (dirty range only). Off: none of this exists.
import * as THREE from '../../../vendor/three.module.min.js';
import { S } from '../state.js';
import { wireframeToggle } from '../dom.js';
import { renderer } from '../renderer.js';
import { camera } from '../scene-graph.js';
import { createEdgeMaterial } from '../materials.js';
import { requestRender } from '../render-loop.js';
import { reachesParts } from '../base-cache-state.js';
import { addHook, defineOption, getOption, preHooks, removeHook, softwareRendererName } from '../option-registry.js';

const TILE_BOXES = 4096;       // aim
const MAX_TILE_BOXES = 8191;   // 8 corners each, 16-bit indices
const LINE_REACH = 0.004;      // in clip space: an outline reaches a pixel or two over its box
const MIN_SIDE_PX = 0.75;      // a side face lower than this on screen is not drawn
const toHalf = THREE.DataUtils.toHalfFloat;

// Unit-box corners: bit 0 = +x, bit 1 = +y, bit 2 = +z. Faces wind counter-clockwise from outside.
const FACES = { px: [1, 3, 7, 1, 7, 5], nx: [0, 4, 6, 0, 6, 2], py: [2, 6, 7, 2, 7, 3], ny: [0, 1, 5, 0, 5, 4], pz: [4, 5, 7, 4, 7, 6], nz: [0, 2, 3, 0, 3, 1] };
const EDGES = [0, 1, 1, 3, 3, 2, 2, 0, 4, 5, 5, 7, 7, 6, 6, 4, 0, 4, 1, 5, 2, 6, 3, 7];

// Every tile numbers its corners the same way, so all tiles share one index buffer per face set.
const sharedIndices = new Map();
function sharedIndex(key, pattern) {
  let index = sharedIndices.get(key);
  if (!index) {
    const array = new Uint16Array(MAX_TILE_BOXES * pattern.length);
    for (let box = 0, at = 0; box < MAX_TILE_BOXES; box += 1) for (const corner of pattern) array[at++] = box * 8 + corner;
    index = new THREE.BufferAttribute(array, 1);
    sharedIndices.set(key, index);
  }
  return index;
}
const faceSets = new Map(); // key -> { index, perBox }
function faceSet(key) {
  let set = faceSets.get(key);
  if (!set) {
    const pattern = key.split(' ').flatMap((name) => FACES[name]);
    set = { index: sharedIndex(key, pattern), pattern, perBox: pattern.length };
    faceSets.set(key, set);
  }
  return set;
}
const ALL_FACES = 'px nx py ny pz nz';

let running = false;
let viaPixels = 0; // `lod.via-size`, read once per frame
const attached = new Set(); // batches with a `softLod` record

// A geometry whose dispose() leaves the shared index buffers alone while other tiles use them; only
// turning the option off releases those too. `ownIndex`: the one for some of its boxes (useBoxes).
let releaseIndices = false;
function tileGeometry() {
  const geometry = new THREE.BufferGeometry();
  geometry.ownIndex = null;
  geometry.dispose = function dispose() { if (this.ownIndex) this.index = this.ownIndex; else if (!releaseIndices) this.index = null; THREE.BufferGeometry.prototype.dispose.call(this); };
  return geometry;
}

// Slots of a batch grouped into square cells of about TILE_BOXES boxes (cells above the 16-bit limit split).
function tileSlots(matrices, count) {
  if (count <= TILE_BOXES) return [Uint32Array.from({ length: count }, (_, slot) => slot)];
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let slot = 0; slot < count; slot += 1) {
    const x = matrices[slot * 16 + 12], z = matrices[slot * 16 + 14];
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const spanX = Math.max(maxX - minX, 1e-9), spanZ = Math.max(maxZ - minZ, 1e-9);
  const cell = Math.sqrt(spanX * spanZ * TILE_BOXES / count) || Math.max(spanX, spanZ);
  const columns = Math.min(256, Math.max(1, Math.ceil(spanX / cell))), rows = Math.min(256, Math.max(1, Math.ceil(spanZ / cell)));
  const cellOf = new Uint32Array(count), start = new Uint32Array(columns * rows + 1);
  for (let slot = 0; slot < count; slot += 1) {
    const column = Math.min(columns - 1, Math.floor((matrices[slot * 16 + 12] - minX) / spanX * columns));
    const row = Math.min(rows - 1, Math.floor((matrices[slot * 16 + 14] - minZ) / spanZ * rows));
    cellOf[slot] = row * columns + column;
    start[cellOf[slot] + 1] += 1;
  }
  for (let index = 1; index < start.length; index += 1) start[index] += start[index - 1];
  const order = new Uint32Array(count), next = start.slice();
  for (let slot = 0; slot < count; slot += 1) order[next[cellOf[slot]]++] = slot; // slot order kept per cell
  const tiles = [];
  for (let index = 0; index + 1 < start.length; index += 1) {
    for (let from = start[index]; from < start[index + 1]; from += MAX_TILE_BOXES) tiles.push(order.subarray(from, Math.min(from + MAX_TILE_BOXES, start[index + 1])));
  }
  return tiles;
}

// Passes with an override material (the section's ghost) tint instances by their colour but not merged
// polygons: tiles ask for their vertex colours only while they are drawn.
function setOverrideTint(material, value) {
  if (!material.isMeshBasicMaterial || material.vertexColors === value) return;
  material.vertexColors = value;
  material.needsUpdate = true;
}
function tintOverride(_renderer, _scene, _camera, _geometry, material) { setOverrideTint(material, true); }
function untintOverride(_renderer, _scene, _camera, _geometry, material) { setOverrideTint(material, false); }

function buildTile(batch, slots) {
  const matrices = batch.mesh.instanceMatrix.array, count = slots.length;
  const positions = new Float32Array(count * 24);
  const box = new THREE.Box3();
  let width = 0, height = 0;
  for (let index = 0; index < count; index += 1) {
    const m = slots[index] * 16, at = index * 24;
    const hx = matrices[m] / 2, hy = matrices[m + 5] / 2, hz = matrices[m + 10] / 2;
    const x = matrices[m + 12], y = matrices[m + 13], z = matrices[m + 14];
    for (let corner = 0; corner < 8; corner += 1) {
      const p = at + corner * 3;
      positions[p] = corner & 1 ? x + hx : x - hx;
      positions[p + 1] = corner & 2 ? y + hy : y - hy;
      positions[p + 2] = corner & 4 ? z + hz : z - hz;
    }
    if (x - hx < box.min.x) box.min.x = x - hx; if (x + hx > box.max.x) box.max.x = x + hx;
    if (y - hy < box.min.y) box.min.y = y - hy; if (y + hy > box.max.y) box.max.y = y + hy;
    if (z - hz < box.min.z) box.min.z = z - hz; if (z + hz > box.max.z) box.max.z = z + hz;
    width = Math.max(width, Math.min(hx, hz) * 2); height = Math.max(height, hy * 2);
  }
  const tile = { slots, count, box, worldBox: new THREE.Box3(), width, height, faces: '', mesh: null, lines: null,
    position: new THREE.BufferAttribute(positions, 3) };
  const geometry = tileGeometry();
  geometry.setAttribute('position', tile.position);
  tile.fill = new THREE.Float16BufferAttribute(new Uint16Array(count * 24), 3);
  tile.flag = new THREE.BufferAttribute(new Uint8Array(count * 8), 1, true);
  for (const attribute of [tile.fill, tile.flag]) attribute.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('color', tile.fill);
  geometry.setAttribute('vl3dFlag', tile.flag);
  // three.js sorts by the bounding sphere's centre: all tiles share the batch's, so layers blend in
  // the same order as before (culling uses the tile's own box, below).
  geometry.boundingSphere = batch.mesh.boundingSphere || batch.mesh.geometry.boundingSphere || box.getBoundingSphere(new THREE.Sphere());
  tile.mesh = new THREE.Mesh(geometry, batch.mesh.material);
  tile.mesh.frustumCulled = false; // culled here, with the tighter box
  tile.mesh.userData = { kind: 'soft-lod', records: null };
  tile.mesh.onBeforeRender = tintOverride;
  tile.mesh.onAfterRender = untintOverride;
  return tile;
}

function copyColors(tile, attribute, source, from, to) {
  const { slots } = tile, target = attribute.array;
  for (let index = 0; index < tile.count; index += 1) {
    const slot = slots[index];
    if (slot < from || slot >= to) continue;
    const r = toHalf(source[slot * 3]), g = toHalf(source[slot * 3 + 1]), b = toHalf(source[slot * 3 + 2]);
    for (let p = index * 24, end = p + 24; p < end; p += 3) { target[p] = r; target[p + 1] = g; target[p + 2] = b; }
  }
  attribute.needsUpdate = true;
}
function copyFlags(tile, source, from, to) {
  for (let index = 0; index < tile.count; index += 1) {
    const slot = tile.slots[index];
    if (slot >= from && slot < to) tile.flag.array.fill(source[slot], index * 8, index * 8 + 8);
  }
  tile.flag.needsUpdate = true;
}

function attach(batch) {
  const { mesh } = batch;
  const lod = { tiles: tileSlots(mesh.instanceMatrix.array, mesh.count).map((slots) => ({ slots, built: null })), edgeMaterial: null, connector: batch.kind === 'connector-batch' };
  batch.softLod = lod;
  attached.add(batch);
  mesh.layers.mask = 0; // the original is not drawn; its children are
  if (batch.edgeObject) batch.edgeObject.layers.mask = 0;
  mesh.material.vertexColors = true;
  mesh.material.needsUpdate = true;
}

function detach(batch) {
  const lod = batch.softLod;
  attached.delete(batch);
  batch.softLod = null;
  if (batch.disposed) return;
  for (const { built } of lod.tiles) {
    if (!built) continue;
    built.mesh.removeFromParent(); built.mesh.geometry.dispose();
    if (built.lines) { built.lines.removeFromParent(); built.lines.geometry.dispose(); }
  }
  lod.edgeMaterial?.dispose();
  batch.mesh.layers.mask = 1;
  if (batch.edgeObject) batch.edgeObject.layers.mask = 1;
  batch.mesh.material.vertexColors = false;
  batch.mesh.material.needsUpdate = true;
  // The originals were not uploaded while they were not drawn: send their arrays once.
  // (Through the pending list: a partial range waiting there would otherwise replace the full one.)
  for (const [attribute, range] of [[batch.fill, batch.fillDirty], [batch.edge, batch.edgeDirty], [batch.flag, batch.flagDirty]]) if (attribute) { range[0] = 0; range[1] = attribute.array.length; }
  S.pendingColorUploads.add(batch);
}

function ensureLines(batch, tile) {
  if (tile.lines) return;
  const lod = batch.softLod, original = batch.edgeObject;
  if (!lod.edgeMaterial) {
    lod.edgeMaterial = createEdgeMaterial(false);
    lod.edgeMaterial.uniforms = original.material.uniforms; // opacity and multiplier follow the original
  }
  const geometry = tileGeometry();
  geometry.setAttribute('position', tile.position);
  tile.edge = new THREE.Float16BufferAttribute(new Uint16Array(tile.count * 24), 3);
  tile.edge.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('edgeColor', tile.edge);
  geometry.setAttribute('vl3dFlag', tile.flag);
  geometry.setIndex(sharedIndex('edges', EDGES));
  geometry.setDrawRange(0, tile.count * EDGES.length);
  geometry.boundingSphere = original.geometry.boundingSphere || tile.mesh.geometry.boundingSphere;
  copyColors(tile, tile.edge, batch.edge.array, 0, Infinity);
  tile.lines = new THREE.LineSegments(geometry, lod.edgeMaterial);
  tile.lines.frustumCulled = false;
  tile.lines.userData.records = null;
  original.add(tile.lines);
}

// Draws only `boxes` (numbers within the tile) of a tile's geometry: an index buffer of its own.
function useBoxes(geometry, boxes, boxCount, pattern, room) {
  if (!geometry.ownIndex || geometry.ownIndex.array.length < boxCount * pattern.length) {
    if (geometry.ownIndex) { const { index } = geometry; geometry.index = geometry.ownIndex; THREE.BufferGeometry.prototype.dispose.call(geometry); geometry.index = index; }
    geometry.ownIndex = new THREE.BufferAttribute(new Uint16Array(Math.min(room, Math.ceil(boxCount * 1.5)) * pattern.length), 1);
    geometry.ownIndex.setUsage(THREE.DynamicDrawUsage);
  }
  const { array } = geometry.ownIndex, used = boxCount * pattern.length;
  for (let box = 0, at = 0; box < boxCount; box += 1) { const first = boxes[box] * 8; for (let corner = 0; corner < pattern.length; corner += 1) array[at++] = first + pattern[corner]; }
  geometry.ownIndex.clearUpdateRanges();
  if (used) geometry.ownIndex.addUpdateRange(0, used);
  geometry.ownIndex.needsUpdate = true;
  geometry.setIndex(geometry.ownIndex);
  geometry.setDrawRange(0, used);
}

// Does the box whose corners start at array[p] reach into one of the parts that are drawn (S.drawParts)?
const partClip = new THREE.Matrix4();
function inParts(array, p) {
  const m = partClip.elements;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let corner = 0; corner < 8; corner += 1) {
    const at = p + corner * 3, x = array[at], y = array[at + 1], z = array[at + 2];
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (!(w > 1e-9)) return true;
    const px = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w, py = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
    if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
  }
  return reachesParts(S.drawParts.cells, x0 - LINE_REACH, y0 - LINE_REACH, x1 + LINE_REACH, y1 + LINE_REACH);
}

// The boxes of a tile that reach into the view: their count, numbers in `inside`; -1 when (nearly) all do.
const inside = new Uint16Array(MAX_TILE_BOXES);
const localView = new THREE.Frustum();
const localClip = new THREE.Matrix4();
function boxesInView(tile, matrixWorld) {
  const cuts = [];
  localView.setFromProjectionMatrix(localClip.multiplyMatrices(viewProjection, matrixWorld));
  const { min, max } = tile.box;
  for (const { normal: n, constant } of localView.planes) { // planes the whole tile is inside of do not matter
    if (Math.min(n.x * min.x, n.x * max.x) + Math.min(n.y * min.y, n.y * max.y) + Math.min(n.z * min.z, n.z * max.z) + constant < 0) cuts.push([n.x, n.y, n.z, constant]);
  }
  if (!cuts.length && !S.drawParts) return -1;
  if (S.drawParts) partClip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(matrixWorld);
  const { array } = tile.position;
  let count = 0;
  for (let box = 0, p = 0; box < tile.count; box += 1, p += 24) {
    let seen = true;
    for (let index = 0; index < cuts.length; index += 1) {
      const cut = cuts[index], [x, y, z] = cut;
      if ((x > 0 ? array[p + 21] : array[p]) * x + (y > 0 ? array[p + 22] : array[p + 1]) * y + (z > 0 ? array[p + 23] : array[p + 2]) * z + cut[3] < 0) { seen = false; break; }
    }
    if (seen && S.drawParts) seen = inParts(array, p);
    if (seen) { inside[count] = box; count += 1; }
  }
  return count > tile.count * 0.9 ? -1 : count;
}

const frustum = new THREE.Frustum();
const viewProjection = new THREE.Matrix4();
const partMatrix = new THREE.Matrix4();
const eye = new THREE.Vector3();

// Which faces of a tile can be seen from the camera, and whether its sides are worth drawing.
function facesFor(tile, batch, pixels) {
  if (batch.mesh.material.side !== THREE.FrontSide) return ALL_FACES;
  const { min, max } = tile.worldBox;
  const vertical = eye.y >= max.y ? 'py' : eye.y <= min.y ? 'ny' : 'py ny';
  if (vertical !== 'py ny') {
    // Pixels per world unit at the nearest point of the tile: an upper bound for all its boxes.
    const distance = Math.max(tile.worldBox.distanceToPoint(eye), camera.near);
    const scale = pixels / distance;
    if (tile.height * batch.mesh.matrixWorld.elements[5] * scale < MIN_SIDE_PX) return vertical;
    if (batch.softLod.connector && viaPixels > 0 && tile.width * scale < viaPixels) return vertical;
  }
  const x = eye.x >= max.x ? 'px' : eye.x <= min.x ? 'nx' : 'px nx';
  const z = eye.z >= max.z ? 'pz' : eye.z <= min.z ? 'nz' : 'pz nz';
  return `${vertical} ${x} ${z}`;
}

function syncBatch(batch, pixels) {
  const lod = batch.softLod, { mesh, edgeObject } = batch;
  // Colours changed since the last frame (uploadPendingColors() clears the ranges right after this).
  const pending = S.pendingColorUploads.has(batch);
  const fillRange = pending && batch.fillDirty[1] > batch.fillDirty[0] ? batch.fillDirty : null;
  const edgeRange = pending && batch.edgeDirty[1] > batch.edgeDirty[0] ? batch.edgeDirty : null;
  const flagRange = pending && batch.flagDirty[1] > batch.flagDirty[0] ? batch.flagDirty : null;
  if (edgeObject && lod.edgeMaterial && lod.edgeMaterial.clippingPlanes !== edgeObject.material.clippingPlanes) {
    lod.edgeMaterial.clippingPlanes = edgeObject.material.clippingPlanes;
    lod.edgeMaterial.needsUpdate = true;
  }
  // Layer group and root (the motion preview hides whole roots while its outlines stay switched on).
  const group = mesh.parent;
  const shown = Boolean(group?.visible && group.parent?.visible !== false && (mesh.visible || edgeObject?.visible));
  if (shown) mesh.updateWorldMatrix(true, false);
  for (const entry of lod.tiles) {
    let tile = entry.built;
    if (!tile) {
      if (!shown) continue;
      tile = entry.built = buildTile(batch, entry.slots);
      copyColors(tile, tile.fill, batch.fillArray, 0, Infinity);
      if (batch.flagCount) copyFlags(tile, batch.flagArray, 0, Infinity);
      mesh.add(tile.mesh);
    } else {
      if (fillRange) copyColors(tile, tile.fill, batch.fillArray, Math.floor(fillRange[0] / 3), Math.ceil(fillRange[1] / 3));
      if (edgeRange && tile.lines) copyColors(tile, tile.edge, batch.edge.array, Math.floor(edgeRange[0] / 3), Math.ceil(edgeRange[1] / 3));
      if (flagRange) copyFlags(tile, batch.flagArray, flagRange[0], flagRange[1]);
    }
    if (!shown) continue;
    tile.worldBox.copy(tile.box).applyMatrix4(mesh.matrixWorld);
    const inView = frustum.intersectsBox(tile.worldBox);
    tile.mesh.visible = inView;
    const boxes = inView && !S.fastMode ? boxesInView(tile, mesh.matrixWorld) : -1;
    if (inView && mesh.visible) {
      const faces = facesFor(tile, batch, pixels);
      if (boxes >= 0) {
        tile.faces = '';
        useBoxes(tile.mesh.geometry, inside, boxes, faceSet(faces).pattern, tile.count);
      } else if (faces !== tile.faces) {
        const set = faceSet(faces);
        tile.faces = faces;
        tile.mesh.geometry.setIndex(set.index);
        tile.mesh.geometry.setDrawRange(0, tile.count * set.perBox);
      }
    }
    if (!edgeObject?.visible) continue;
    if (inView) ensureLines(batch, tile);
    if (!tile.lines) continue;
    tile.lines.visible = inView;
    if (boxes >= 0) { useBoxes(tile.lines.geometry, inside, boxes, EDGES, tile.count); tile.someLines = true; } else if (inView && tile.someLines) {
      tile.lines.geometry.setIndex(sharedIndex('edges', EDGES));
      tile.lines.geometry.setDrawRange(0, tile.count * EDGES.length);
      tile.someLines = false;
    }
  }
}

function beforeFrame() {
  if (wireframeToggle?.checked) { for (const batch of [...attached]) detach(batch); return; } // wireframe draws the originals
  for (const batch of attached) if (batch.disposed) detach(batch);
  camera.updateMatrixWorld();
  viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  if (S.drawParts) { // only a part of the picture is drawn: the view through it
    const [x0, y0, x1, y1] = S.drawParts.rect;
    viewProjection.premultiply(partMatrix.set(2 / (x1 - x0), 0, 0, -(x1 + x0) / (x1 - x0), 0, 2 / (y1 - y0), 0, -(y1 + y0) / (y1 - y0), 0, 0, 1, 0, 0, 0, 0, 1));
  }
  frustum.setFromProjectionMatrix(viewProjection);
  eye.setFromMatrixPosition(camera.matrixWorld);
  viaPixels = getOption('lod.via-size');
  const pixels = renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  for (const list of [S.surfaceBatches, S.connectorBatches]) for (const batch of list) {
    if (!batch.mesh?.isInstancedMesh) continue;
    if (!batch.softLod) attach(batch);
    syncBatch(batch, pixels);
  }
}

function start() {
  if (running) return;
  running = true;
  addHook(preHooks, 'lod.screen-size', 10, beforeFrame);
  requestRender();
}
function stop() {
  if (!running) return;
  running = false;
  removeHook(preHooks, 'lod.screen-size');
  releaseIndices = true;
  for (const batch of [...attached]) detach(batch);
  releaseIndices = false;
  sharedIndices.clear();
  faceSets.clear();
  requestRender();
}

let software = null;
defineOption({
  id: 'lod.screen-size', title: 'Software-rendering geometry', group: 'Rendering', type: 'choice', default: 'auto', offValue: 'off', cost: 'free',
  choices: [{ value: 'auto', label: 'Auto (without a GPU)' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  description: 'Draw boxes as merged tiles with only the faces towards the camera: far cheaper when the browser renders in software',
  presets: { off: 'off', low: 'on' },
  apply(value) {
    software ??= Boolean(softwareRendererName(renderer.getContext()));
    if (value === 'on' || (value === 'auto' && software)) start(); else stop();
  },
  disable: stop,
});
defineOption({
  id: 'lod.via-size', title: 'Simplify small vias (px)', group: 'Rendering', type: 'number', min: 0, max: 8, step: 0.5, default: 0, cost: 'free', keepInPresets: true,
  description: 'With software-rendering geometry: vias and contacts narrower than this on screen are drawn as flat tops; a little faster in far views, but distant via pillars disappear (0 = never)',
  apply() { if (running) requestRender(); },
  disable() { if (running) requestRender(); },
});
