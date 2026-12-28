// The styled shapes (selected, previewed, coloured) as meshes of their own, drawn over the stored picture of a
// still frame (options/base-cache.js). Geometry is copied from the batches; colours and flags are read from
// the batches' typed arrays, which stay the only source of truth: colouring code does not know this layer.
import * as THREE from '../../vendor/three.module.min.js';
import { S } from './state.js';
import { createEdgeMaterial } from './materials.js';

const EDGES = [0, 1, 1, 3, 3, 2, 2, 0, 4, 5, 5, 7, 7, 6, 6, 4, 0, 4, 1, 5, 2, 6, 3, 7];
// Faces as bits (+x -x +y -y +z -z) and, per edge, the two faces that meet there.
const [PX, NX, PY, NY, PZ, NZ] = [1, 2, 4, 8, 16, 32];
const EDGE_FACES = Array.from({ length: 12 }, (_, edge) => {
  const a = EDGES[edge * 2], b = EDGES[edge * 2 + 1];
  return ((a & 1) === (b & 1) ? (a & 1 ? PX : NX) : 0) | ((a & 2) === (b & 2) ? (a & 2 ? PY : NY) : 0) | ((a & 4) === (b & 4) ? (a & 4 ? PZ : NZ) : 0);
});
const STYLED = 64;         // of vl3dFlag, see colors.js
const MIN_SIDE_PX = 0.75; // as options/screen-lod.js: side faces lower than this are not drawn

export const focusRoot = new THREE.Group();
focusRoot.name = 'vl3d-focus';
focusRoot.visible = false;

let groups = [];

function dynamic(attribute) { attribute.setUsage(THREE.DynamicDrawUsage); return attribute; }

// Eight shared corners per box (bit 0 = +x, bit 1 = +y, bit 2 = +z), in the batch's local space.
function boxGroup(batch, slots) {
  const matrices = batch.mesh.instanceMatrix.array, count = slots.length;
  const positions = new Float32Array(count * 24);
  slots.forEach((slot, box) => {
    const m = slot * 16;
    const hx = matrices[m] / 2, hy = matrices[m + 5] / 2, hz = matrices[m + 10] / 2;
    const x = matrices[m + 12], y = matrices[m + 13], z = matrices[m + 14];
    for (let corner = 0; corner < 8; corner += 1) {
      const p = box * 24 + corner * 3;
      positions[p] = corner & 1 ? x + hx : x - hx;
      positions[p + 1] = corner & 2 ? y + hy : y - hy;
      positions[p + 2] = corner & 4 ? z + hz : z - hz;
    }
  });
  const position = new THREE.BufferAttribute(positions, 3);
  const surface = new THREE.BufferGeometry(), lines = new THREE.BufferGeometry();
  surface.setAttribute('position', position);
  surface.setAttribute('color', dynamic(new THREE.BufferAttribute(new Float32Array(count * 24), 3)));
  const flag = dynamic(new THREE.BufferAttribute(new Uint8Array(count * 8), 1, true));
  surface.setAttribute('vl3dFlag', flag);
  surface.setIndex(dynamic(new THREE.BufferAttribute(new Uint32Array(count * 36), 1)));
  lines.setAttribute('position', position);
  lines.setAttribute('vl3dFlag', flag);
  lines.setAttribute('edgeColor', dynamic(new THREE.BufferAttribute(new Float32Array(count * 24), 3)));
  lines.setIndex(dynamic(new THREE.BufferAttribute(new Uint32Array(count * 24), 1)));
  return { surface, lines };
}

function pieces(source, starts, counts, slots) {
  let total = 0;
  for (const slot of slots) total += counts[slot];
  const out = new Float32Array(total * 3);
  let at = 0;
  for (const slot of slots) {
    out.set(source.subarray(starts[slot] * 3, (starts[slot] + counts[slot]) * 3), at);
    at += counts[slot] * 3;
  }
  return out;
}

function polygonGroup(batch, slots) {
  const from = batch.mesh.geometry, surface = new THREE.BufferGeometry(), lines = new THREE.BufferGeometry();
  const positions = pieces(from.getAttribute('position').array, batch.vertexStart, batch.vertexCount, slots);
  surface.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  surface.setAttribute('normal', new THREE.BufferAttribute(pieces(from.getAttribute('normal').array, batch.vertexStart, batch.vertexCount, slots), 3));
  surface.setAttribute('color', dynamic(new THREE.BufferAttribute(new Float32Array(positions.length), 3)));
  surface.setAttribute('vl3dFlag', dynamic(new THREE.BufferAttribute(new Uint8Array(positions.length / 3), 1, true)));
  surface.setIndex(dynamic(new THREE.BufferAttribute(new Uint32Array(positions.length / 3), 1)));
  const edges = pieces(batch.edgeObject.geometry.getAttribute('position').array, batch.edgeStart, batch.edgeCount, slots);
  lines.setAttribute('position', new THREE.BufferAttribute(edges, 3));
  lines.setAttribute('edgeColor', dynamic(new THREE.BufferAttribute(new Float32Array(edges.length), 3)));
  lines.setAttribute('vl3dFlag', dynamic(new THREE.BufferAttribute(new Uint8Array(edges.length / 3), 1, true)));
  lines.setIndex(dynamic(new THREE.BufferAttribute(new Uint32Array(edges.length / 3), 1)));
  return { surface, lines };
}

/** Replaces the layer by meshes of these records (records of live surface, polygon or via batches). */
export function buildFocus(records) {
  disposeFocus();
  const byBatch = new Map();
  for (const record of records) {
    if (!record.batch?.mesh || record.batch.disposed || record.batch.kind === 'instance-batch') continue;
    if (!byBatch.has(record.batch)) byBatch.set(record.batch, []);
    byBatch.get(record.batch).push(record.slot);
  }
  let first = 0;
  // Made in the order of the layout's materials, which is the order opaque surfaces are drawn in.
  for (const [batch, slots] of [...byBatch].sort(([one], [other]) => one.mesh.material.id - other.mesh.material.id)) {
    slots.sort((first, second) => first - second);
    const polygon = Boolean(batch.vertexStart);
    const { surface, lines } = polygon ? polygonGroup(batch, slots) : boxGroup(batch, slots);
    const sphere = batch.mesh.boundingSphere || batch.mesh.geometry.boundingSphere; // same blending order as the batch
    if (sphere) surface.boundingSphere = lines.boundingSphere = sphere;
    const mesh = new THREE.Mesh(surface, new THREE.MeshStandardMaterial());
    const edge = new THREE.LineSegments(lines, createEdgeMaterial(false));
    for (const object of [mesh, edge]) { object.frustumCulled = false; object.matrixAutoUpdate = false; focusRoot.add(object); }
    groups.push({ batch, slots, first, polygon, mesh, edge });
    first += slots.length;
  }
}

export function disposeFocus() {
  for (const { mesh, edge } of groups) {
    for (const object of [mesh, edge]) { object.geometry.dispose(); object.material.dispose(); object.removeFromParent(); }
  }
  groups = [];
}
/** Also frees what is kept between layers (the option was turned off). */
export function releaseFocus() { disposeFocus(); inspectMaterial?.dispose(); inspectTarget?.dispose(); inspectMaterial = inspectTarget = null; }

export function focusGroups() { return groups; }

function shown(object) {
  for (let node = object; node; node = node.parent) if (!node.visible) return false;
  return true;
}

const eye = new THREE.Vector3();
const inverse = new THREE.Matrix4();
const clip = new THREE.Matrix4();
const frustum = new THREE.Frustum();
const box = new THREE.Box3();

function setCount(geometry, count) {
  const index = geometry.getIndex();
  geometry.setDrawRange(0, count);
  index.clearUpdateRanges();
  if (count) index.addUpdateRange(0, count);
  index.needsUpdate = true;
}

// The camera stands still for as long as this layer is used, so the index buffers hold only what it
// can see: faces towards the camera of records inside the view and, with `seen` (one byte per record,
// see inspectFocus), of records with at least one visible pixel. Shapes that are only kept ready are not drawn.
function selectVisible(group, camera, pixels, seen) {
  const { mesh, edge, batch, slots } = group, both = mesh.material.side !== THREE.FrontSide;
  const positions = mesh.geometry.getAttribute('position').array, faces = mesh.geometry.getIndex().array, lines = edge.geometry.getIndex().array;
  eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverse.copy(mesh.matrix).invert());
  frustum.setFromProjectionMatrix(clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrix));
  const scaleY = mesh.matrix.elements[5];
  let at = 0, edgeAt = 0, vertex = 0, line = 0;
  const quad = (a, b, c, d) => { faces[at] = a; faces[at + 1] = b; faces[at + 2] = c; faces[at + 3] = a; faces[at + 4] = c; faces[at + 5] = d; at += 6; };
  for (let which = 0; which < slots.length; which += 1) {
    const slot = slots[which], v = vertex, e = line;
    const vertices = group.polygon ? batch.vertexCount[slot] : 8, ends = group.polygon ? batch.edgeCount[slot] : 24;
    vertex += vertices; line += ends;
    if (seen && !seen[group.first + which]) continue;
    const own = batch.vertexStart ? batch.vertexStart[slot] : slot;
    if (!(batch.flagArray[own] & STYLED) || batch.fillArray[own * 3] < -1) continue; // hidden by module isolation
    const p = v * 3;
    if (group.polygon) {
      const bbox = slotBox(positions, p, vertices);
      if (!frustum.intersectsBox(bbox)) continue;
      for (let t = 0; t < vertices; t += 3) {
        const o = p + t * 3, ax = positions[o], ay = positions[o + 1], az = positions[o + 2];
        const bx = positions[o + 3] - ax, by = positions[o + 4] - ay, bz = positions[o + 5] - az;
        const cx = positions[o + 6] - ax, cy = positions[o + 7] - ay, cz = positions[o + 8] - az;
        if (!both && (by * cz - bz * cy) * (eye.x - ax) + (bz * cx - bx * cz) * (eye.y - ay) + (bx * cy - by * cx) * (eye.z - az) <= 0) continue;
        faces[at] = v + t; faces[at + 1] = v + t + 1; faces[at + 2] = v + t + 2; at += 3;
      }
      for (let index = 0; index < ends; index += 1) lines[edgeAt + index] = e + index;
      edgeAt += ends;
      continue;
    }
    const x0 = positions[p], y0 = positions[p + 1], z0 = positions[p + 2], x1 = positions[p + 21], y1 = positions[p + 22], z1 = positions[p + 23];
    box.min.set(x0, y0, z0); box.max.set(x1, y1, z1);
    if (!frustum.intersectsBox(box)) continue;
    let shownFaces = both ? 63 : (eye.x > x1 ? PX : 0) | (eye.x < x0 ? NX : 0) | (eye.y > y1 ? PY : 0) | (eye.y < y0 ? NY : 0) | (eye.z > z1 ? PZ : 0) | (eye.z < z0 ? NZ : 0);
    // Edges between two faces turned away are always behind the box itself.
    for (let index = 0; index < 12; index += 1) {
      if (!(EDGE_FACES[index] & shownFaces)) continue;
      lines[edgeAt] = v + EDGES[index * 2]; lines[edgeAt + 1] = v + EDGES[index * 2 + 1]; edgeAt += 2;
    }
    if (!both && batch.softLod && shownFaces & (PY | NY)) {
      const distance = Math.hypot(eye.x - Math.min(Math.max(eye.x, x0), x1), (eye.y > y1 ? eye.y - y1 : y0 - eye.y) * scaleY, eye.z - Math.min(Math.max(eye.z, z0), z1));
      if ((y1 - y0) * scaleY * pixels < MIN_SIDE_PX * Math.max(distance, camera.near)) shownFaces &= PY | NY;
    }
    if (shownFaces & PY) quad(v + 2, v + 6, v + 7, v + 3);
    if (shownFaces & NY) quad(v, v + 1, v + 5, v + 4);
    if (shownFaces & PX) quad(v + 1, v + 3, v + 7, v + 5);
    if (shownFaces & NX) quad(v, v + 4, v + 6, v + 2);
    if (shownFaces & PZ) quad(v + 4, v + 5, v + 7, v + 6);
    if (shownFaces & NZ) quad(v, v + 2, v + 3, v + 1);
  }
  setCount(mesh.geometry, at);
  setCount(edge.geometry, edgeAt);
}
function slotBox(positions, from, vertices) {
  box.makeEmpty();
  for (let p = from, end = from + vertices * 3; p < end; p += 3) {
    if (positions[p] < box.min.x) box.min.x = positions[p]; if (positions[p] > box.max.x) box.max.x = positions[p];
    if (positions[p + 1] < box.min.y) box.min.y = positions[p + 1]; if (positions[p + 1] > box.max.y) box.max.y = positions[p + 1];
    if (positions[p + 2] < box.min.z) box.min.z = positions[p + 2]; if (positions[p + 2] > box.max.z) box.max.z = positions[p + 2];
  }
  return box;
}

// ---- which records can be seen, and where the outlined ones are --------------------------------------
// One flat pass over the styled surfaces answers both. Per pixel it leaves the number of the nearest record
// (rgb) and in alpha whether that record is outlined and whether the stored picture covers it (INSPECT).
// The alpha is the mask of the selection outline (options/outline.js). Records without an uncovered pixel
// then leave the index buffers: a supply net hides most of itself, and what is not drawn costs nothing.
// Records near or below a pixel in size may miss every pixel centre, so those always stay.
const CULL_MIN_RECORDS = 400;
const KEEP_BELOW_PX = 3;
const INSPECT = { outlined: 255, outlinedCovered: 230, plain: 64, plainCovered: 51 };
let inspectMaterial = null;
let inspectTarget = null;

/** The mask of the last inspectFocus(): { texture, width, height, outlined } or null. */
export function focusMask() { return inspectTarget && inspectTarget.userData; }

/** `depth`: the depth of the stored picture, or null when nothing covers the styled shapes. */
export function inspectFocus(renderer, camera, pixels, { depth, mask }) {
  const count = groups.reduce((sum, group) => sum + group.slots.length, 0);
  const outlined = mask && groups.some((group) => group.batch.outlineCount && group.mesh.visible);
  // The meshes may be left over from a former selection or only declared: what counts is how many are styled now. The
  // answer has to wait for everything drawn before it, a new base included.
  const cull = Math.min(count, S.styledRecords.size) >= CULL_MIN_RECORDS && !S.shapeTransparency; // translucent shapes hide nothing
  if (inspectTarget) inspectTarget.userData.outlined = false;
  if (!outlined && !cull) return;
  const width = renderer.domElement.width, height = renderer.domElement.height;
  if (inspectTarget && (inspectTarget.width !== width || inspectTarget.height !== height)) { inspectTarget.dispose(); inspectTarget = null; }
  if (!inspectTarget) {
    inspectTarget = new THREE.WebGLRenderTarget(width, height, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false });
    inspectTarget.userData = { texture: inspectTarget.texture, width, height, outlined: false };
  }
  inspectTarget.userData.outlined = outlined;
  inspectMaterial ||= new THREE.ShaderMaterial({
    toneMapped: false, clipping: true, blending: THREE.NoBlending,
    uniforms: { tDepth: { value: null }, covered: { value: 0 } },
    vertexShader: `
      #include <clipping_planes_pars_vertex>
      attribute float recordId; attribute float vl3dFlag; flat varying float vId; flat varying float vFlag;
      void main() { vId = recordId; vFlag = floor(vl3dFlag * 255.0 + 0.5); vec4 mvPosition = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }`,
    fragmentShader: `
      #include <clipping_planes_pars_fragment>
      uniform highp sampler2D tDepth; uniform float covered;
      flat varying float vId; flat varying float vFlag;
      void main() {
        #include <clipping_planes_fragment>
        float slope = fwidth(gl_FragCoord.z);
        if (mod(vFlag, 128.0) < 64.0) discard;
        bool behind = covered > 0.5 && gl_FragCoord.z > texelFetch(tDepth, ivec2(gl_FragCoord.xy), 0).r + slope + 2e-7;
        float state = vFlag >= 128.0 ? (behind ? ${INSPECT.outlinedCovered}.0 : ${INSPECT.outlined}.0) : (behind ? ${INSPECT.plainCovered}.0 : ${INSPECT.plain}.0);
        gl_FragColor = vec4(mod(vId, 256.0), mod(floor(vId / 256.0), 256.0), floor(vId / 65536.0), state) / 255.0;
      }`,
  });
  inspectMaterial.uniforms.tDepth.value = depth;
  inspectMaterial.uniforms.covered.value = depth ? 1 : 0;
  for (const group of groups) {
    if (group.mesh.geometry.getAttribute('recordId')) continue;
    const ids = new Float32Array(group.mesh.geometry.getAttribute('position').count);
    let at = 0;
    group.slots.forEach((slot, which) => { const n = group.polygon ? group.batch.vertexCount[slot] : 8; ids.fill(group.first + which + 1, at, at + n); at += n; });
    group.mesh.geometry.setAttribute('recordId', new THREE.BufferAttribute(ids, 1));
  }
  const autoClear = renderer.autoClear, clearColor = renderer.getClearColor(new THREE.Color()), clearAlpha = renderer.getClearAlpha();
  const before = groups.map((group) => ({ material: group.mesh.material, edge: group.edge.visible }));
  const seen = cull ? new Uint8Array(count) : null;
  try {
    const { side, clippingPlanes } = groups[0].mesh.material;
    inspectMaterial.side = side;
    if (inspectMaterial.clippingPlanes !== clippingPlanes) { inspectMaterial.clippingPlanes = clippingPlanes; inspectMaterial.needsUpdate = true; }
    for (const group of groups) { group.edge.visible = false; group.mesh.material = inspectMaterial; }
    focusRoot.visible = true;
    renderer.setRenderTarget(inspectTarget);
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = true;
    renderer.render(focusRoot, camera);
    if (cull) {
      const bytes = new Uint8Array(width * height * 4);
      renderer.readRenderTargetPixels(inspectTarget, 0, 0, width, height, bytes);
      const words = new Uint32Array(bytes.buffer);
      let last = 0;
      for (let index = 0; index < words.length; index += 1) {
        const word = words[index];
        if (word === last || !word) continue;
        last = word;
        const state = word >>> 24;
        if (state === INSPECT.outlined || state === INSPECT.plain) seen[(word & 0xffffff) - 1] = 1;
      }
    }
  } finally {
    focusRoot.visible = false;
    groups.forEach((group, index) => { group.mesh.material = before[index].material; group.edge.visible = before[index].edge; });
    renderer.setRenderTarget(null);
    renderer.setClearColor(clearColor, clearAlpha);
    renderer.autoClear = autoClear;
  }
  if (!cull) return;
  for (const group of groups) {
    const positions = group.mesh.geometry.getAttribute('position').array;
    eye.setFromMatrixPosition(camera.matrixWorld);
    let vertex = 0;
    group.slots.forEach((slot, which) => {
      const n = group.polygon ? group.batch.vertexCount[slot] : 8;
      if (!seen[group.first + which]) {
        const bounds = slotBox(positions, vertex * 3, n).applyMatrix4(group.mesh.matrix);
        // By the largest extent: a long thin finger does cross pixel centres somewhere.
        const extent = Math.max(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, bounds.max.z - bounds.min.z);
        if (extent * pixels < KEEP_BELOW_PX * Math.max(bounds.distanceToPoint(eye), camera.near)) seen[group.first + which] = 1;
      }
      vertex += n;
    });
    selectVisible(group, camera, pixels, seen);
  }
}

/** Takes over materials, transforms and visibility from the batches and selects what the camera can see. */
export function syncFocusView(camera, pixels) {
  for (const group of groups) {
    const { batch, mesh, edge } = group;
    const source = batch.mesh.material;
    mesh.material.copy(source);
    mesh.material.vertexColors = true;
    mesh.material.onBeforeCompile = source.onBeforeCompile;
    mesh.material.customProgramCacheKey = source.customProgramCacheKey;
    mesh.material.clippingPlanes = source.clippingPlanes;
    mesh.material.userData = source.userData; // shared: its fade follows the layer's
    mesh.material.needsUpdate = true;
    batch.mesh.updateWorldMatrix(true, false);
    mesh.matrix.copy(batch.mesh.matrixWorld);
    mesh.visible = shown(batch.mesh);
    edge.visible = Boolean(batch.edgeObject) && shown(batch.edgeObject);
    if (batch.edgeObject) {
      const line = batch.edgeObject.material;
      edge.material.uniforms = line.uniforms;
      if (edge.material.clippingPlanes !== line.clippingPlanes) { edge.material.clippingPlanes = line.clippingPlanes; edge.material.needsUpdate = true; }
    }
    edge.matrix.copy(batch.mesh.matrixWorld);
    selectVisible(group, camera, pixels, null);
  }
}

// Flags per record (colors.js): outline, styled, transparency. Returns whether one changed.
function copyFlags({ batch, mesh, edge, slots, polygon }) {
  const flag = mesh.geometry.getAttribute('vl3dFlag'), lines = polygon ? edge.geometry.getAttribute('vl3dFlag') : null;
  let at = 0, lineAt = 0, changed = false;
  for (const slot of slots) {
    const count = polygon ? batch.vertexCount[slot] : 8, value = batch.flagArray[polygon ? batch.vertexStart[slot] : slot];
    if (flag.array[at] !== value) {
      changed = true;
      flag.array.fill(value, at, at + count);
      lines?.array.fill(value, lineAt, lineAt + batch.edgeCount[slot]);
    }
    at += count;
    if (lines) lineAt += batch.edgeCount[slot];
  }
  if (changed) { flag.needsUpdate = true; if (lines) lines.needsUpdate = true; }
  return changed;
}

function copySlots(group, target, source, starts, counts) {
  const out = target.array;
  let at = 0, changed = false;
  for (const slot of group.slots) {
    const from = (starts ? starts[slot] : slot) * 3, end = at + (starts ? counts[slot] : 8) * 3;
    const r = source[from], g = source[from + 1], b = source[from + 2];
    if (out[at] !== r || out[at + 1] !== g || out[at + 2] !== b) {
      changed = true;
      for (let p = at; p < end; p += 3) { out[p] = r; out[p + 1] = g; out[p + 2] = b; }
    }
    at = end;
  }
  if (changed) target.needsUpdate = true;
}

/** Copies the current colours and flags from the batches; returns whether a flag changed. */
export function syncFocusColors() {
  let changed = false;
  for (const group of groups) {
    const { batch, mesh, edge } = group;
    if (copyFlags(group)) changed = true;
    if (mesh.visible) copySlots(group, mesh.geometry.getAttribute('color'), batch.fillArray, batch.vertexStart, batch.vertexCount);
    if (edge.visible) copySlots(group, edge.geometry.getAttribute('edgeColor'), batch.edge.array, batch.edgeStart, batch.edgeCount);
  }
  return changed;
}

/** True while every focused batch is still part of the scene. */
export function focusAlive() {
  return groups.every(({ batch }) => !batch.disposed && (S.surfaceBatches.includes(batch) || S.polygonBatches.includes(batch) || S.connectorBatches.includes(batch)));
}
