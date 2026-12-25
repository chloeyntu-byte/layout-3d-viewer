// GL objects behind api.overlay.points and api.overlay.arrows (docs/EXTENSION_API.md). One draw call each,
// static: nothing here runs per frame. `mapPoint(x, y, zUm, target)` is the host's layout -> world mapping;
// its optional `prepare()` returns the same function with the layer stack looked up once, for many points.
import * as THREE from '../vendor/three.module.min.js';
import { LUT_SIZE, scalarRange, scalarToUnit } from './extension-colormap.js';

const HIDDEN_VALUE = -3e38; // stands for NaN / Infinity, which shaders may not tell apart from numbers
const scratch = new THREE.Vector3();
const scratchTip = new THREE.Vector3();

const forMany = (mapPoint) => mapPoint.prepare?.() || mapPoint;

/** World positions of layout triples (x, y, zUm). */
export function worldPositions(positions, mapOne, target = new Float32Array(positions.length)) {
  const mapPoint = forMany(mapOne);
  for (let offset = 0; offset + 2 < positions.length; offset += 3) {
    mapPoint(positions[offset], positions[offset + 1], positions[offset + 2], scratch);
    target[offset] = scratch.x; target[offset + 1] = scratch.y; target[offset + 2] = scratch.z;
  }
  return target;
}

export function shaderValues(values, target = new Float32Array(values.length)) {
  for (let index = 0; index < values.length; index += 1) target[index] = Number.isFinite(values[index]) ? values[index] : HIDDEN_VALUE;
  return target;
}

const sizePair = (size) => { const pair = Array.isArray(size) ? size.map(Number) : [Number(size), Number(size)]; return pair.every((value) => value > 0) ? pair : [4, 4]; };

/** { object, range, setData(positions, values), setOptions(options), rebuild(mapPoint) } */
export function createPointCloud({ positions, values, options, texture, mapPoint }) {
  const uniforms = {
    lut: { value: texture }, low: { value: 0 }, high: { value: 1 }, logScale: { value: 0 }, threshold: { value: HIDDEN_VALUE },
    size: { value: new THREE.Vector2(4, 4) }, opacity: { value: 1 }, pixelRatio: { value: 1 },
  };
  const material = new THREE.ShaderMaterial({
    uniforms, toneMapped: false, depthTest: true,
    vertexShader: `
      attribute float value;
      uniform float low, high, logScale, threshold, pixelRatio;
      uniform vec2 size;
      varying float vShare;
      void main() {
        bool hidden = value < -1e38 || value < threshold || (logScale > 0.5 && value <= 0.0);
        float shown = logScale > 0.5 ? log(max(value, 1e-37)) / 2.302585093 : value;
        vShare = high > low ? clamp((shown - low) / (high - low), 0.0, 1.0) : 0.5;
        gl_PointSize = mix(size.x, size.y, vShare) * pixelRatio;
        gl_Position = hidden ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D lut;
      uniform float opacity;
      varying float vShare;
      void main() {
        vec2 offset = gl_PointCoord - 0.5;
        if (dot(offset, offset) > 0.25) discard;
        gl_FragColor = vec4(texture2D(lut, vec2(mix(0.5, ${(LUT_SIZE - 0.5).toFixed(1)}, vShare) / ${LUT_SIZE.toFixed(1)}, 0.5)).rgb, opacity);
        #include <colorspace_fragment>
      }`,
  });
  const geometry = new THREE.BufferGeometry();
  const object = new THREE.Points(geometry, material);
  object.frustumCulled = false;
  object.onBeforeRender = (renderer) => { uniforms.pixelRatio.value = renderer.getPixelRatio(); };
  const state = { positions, values, range: null };
  const put = (name, array, size) => {
    const current = geometry.getAttribute(name);
    if (current && current.array.length === array.length) { current.array.set(array); current.needsUpdate = true; } else geometry.setAttribute(name, new THREE.BufferAttribute(array, size));
  };
  const cloud = {
    object,
    get range() { return state.range; },
    get positions() { return state.positions; },
    get values() { return state.values; },
    setData(nextPositions, nextValues) {
      if (nextPositions) state.positions = nextPositions;
      if (nextValues) state.values = nextValues;
      const resized = geometry.getAttribute('position')?.count !== state.values.length;
      if (resized) geometry.dispose(); // attribute buffers cannot grow
      if (nextPositions || resized) put('position', worldPositions(state.positions, mapPoint), 3);
      if (nextValues || resized) put('value', shaderValues(state.values), 1);
      geometry.setDrawRange(0, state.values.length);
    },
    setOptions(next, lutTexture) {
      const range = scalarRange(state.values, next);
      state.range = range;
      if (lutTexture) uniforms.lut.value = lutTexture;
      uniforms.logScale.value = range.log ? 1 : 0;
      uniforms.low.value = range.log ? Math.log10(range.min) : range.min;
      uniforms.high.value = range.log ? Math.log10(range.max) : range.max;
      uniforms.threshold.value = Number.isFinite(next.threshold) ? next.threshold : HIDDEN_VALUE;
      uniforms.size.value.set(...sizePair(next.sizePx ?? 4));
      const opacity = Math.min(1, Math.max(0, Number(next.opacity ?? 1)));
      uniforms.opacity.value = opacity;
      // Opaque points hide each other properly; translucent ones blend and leave the depth alone.
      if (material.transparent !== opacity < 1) { material.transparent = opacity < 1; material.depthWrite = opacity >= 1; material.needsUpdate = true; }
    },
    rebuild() { put('position', worldPositions(state.positions, mapPoint), 3); },
  };
  cloud.setData(positions, values);
  cloud.setOptions(options);
  return cloud;
}

// A low arrow along +x, length 1 and width 1 (16 triangles); faces are shaded once, so no lights are needed.
const HEAD = 0.42;
const SHAFT = 0.19;
const DIRECTION_STEP_UM = 0.02;
function arrowGeometry() {
  const positions = [];
  const colors = [];
  const face = (shade, ...corners) => { for (let index = 1; index + 1 < corners.length; index += 1) for (const corner of [corners[0], corners[index], corners[index + 1]]) { positions.push(...corner); colors.push(shade, shade, shade); } };
  const neck = 1 - HEAD;
  const ring = (x, half) => [[x, -half, -half], [x, half, -half], [x, half, half], [x, -half, half]];
  const tail = ring(0, SHAFT);
  const front = ring(neck, SHAFT);
  const base = ring(neck, 0.5);
  const shades = [0.7, 1, 0.8, 0.55]; // -z, top, +z, bottom
  for (let side = 0; side < 4; side += 1) {
    const next = (side + 1) % 4;
    face(shades[side], tail[side], tail[next], front[next], front[side]);
    face(shades[side], base[side], base[next], [1, 0, 0]);
  }
  face(0.6, ...[...tail].reverse());
  face(0.6, ...[...base].reverse());
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

/** Column-major instance matrices. An arrow without a direction gets a zero matrix (not drawn). */
export function arrowMatrices(at, dir, options, mapOne, umToWorld = 1) {
  const mapPoint = forMany(mapOne);
  const count = Math.floor(at.length / 3);
  const target = new Float32Array(count * 16);
  const fixed = Number(options.lengthUm) > 0 ? Number(options.lengthUm) : 0;
  const shift = options.anchor === 'tail' ? 0 : options.anchor === 'tip' ? -1 : -0.5;
  const x = new THREE.Vector3();
  const y = new THREE.Vector3();
  const z = new THREE.Vector3();
  for (let index = 0; index < count; index += 1) {
    const o = index * 3;
    const norm = Math.hypot(dir[o], dir[o + 1], dir[o + 2]);
    if (!(norm > 0) || !Number.isFinite(norm)) continue;
    // A fixed length is a length on screen: the Z exaggeration tilts such an arrow but does not stretch it.
    const k = fixed ? DIRECTION_STEP_UM / norm : 1;
    const vx = dir[o] * k, vy = dir[o + 1] * k, vz = dir[o + 2] * k;
    const from = fixed ? 0 : shift;
    mapPoint(at[o] + vx * from, at[o + 1] + vy * from, at[o + 2] + vz * from, scratch);
    mapPoint(at[o] + vx * (1 + from), at[o + 1] + vy * (1 + from), at[o + 2] + vz * (1 + from), scratchTip);
    x.subVectors(scratchTip, scratch);
    if (fixed) { x.setLength(fixed * umToWorld); scratch.addScaledVector(x, shift); }
    const length = x.length();
    if (!(length > 0)) continue;
    const width = Number(options.widthUm) > 0 ? Number(options.widthUm) * umToWorld : length * 0.34;
    z.set(-x.z, 0, x.x); // horizontal, across the arrow
    if (z.lengthSq() < 1e-12 * length * length) z.set(0, 0, 1);
    z.normalize();
    y.crossVectors(z, x).normalize();
    const m = index * 16;
    target[m] = x.x; target[m + 1] = x.y; target[m + 2] = x.z;
    target[m + 4] = y.x * width; target[m + 5] = y.y * width; target[m + 6] = y.z * width;
    target[m + 8] = z.x * width; target[m + 9] = z.y * width; target[m + 10] = z.z * width;
    target[m + 12] = scratch.x; target[m + 13] = scratch.y; target[m + 14] = scratch.z; target[m + 15] = 1;
  }
  return target;
}

/** Linear RGB per arrow from the colormap's table; values without a place on the scale are dimmed grey. */
export function arrowColors(values, range, lut) {
  const colors = new Float32Array(values.length * 3);
  for (let index = 0; index < values.length; index += 1) {
    const share = scalarToUnit(values[index], range);
    const entry = Number.isNaN(share) ? -1 : Math.round(share * (LUT_SIZE - 1)) * 3;
    for (let channel = 0; channel < 3; channel += 1) colors[index * 3 + channel] = entry < 0 ? 0.12 : lut[entry + channel];
  }
  return colors;
}

/** { object, range, setData({ at, dir, values }), setOptions(options, lut), rebuild() } */
export function createArrows({ at, dir, values, options, lut, mapPoint }) {
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  const object = new THREE.InstancedMesh(arrowGeometry(), material, 0);
  object.frustumCulled = false;
  const state = { at, dir, values: values || null, options, lut, range: null };
  const attribute = (name, array, size) => {
    const current = object[name];
    if (current && current.array.length === array.length) { current.array.set(array); current.needsUpdate = true; return; }
    object.dispose(); // frees the old instance buffers
    object[name] = new THREE.InstancedBufferAttribute(array, size);
  };
  const paint = () => {
    state.range = state.values ? scalarRange(state.values, state.options) : null;
    const count = Math.floor(state.at.length / 3);
    if (state.values) attribute('instanceColor', arrowColors(state.values, state.range, state.lut), 3);
    else { const color = new THREE.Color(state.options.color ?? 0xffffff); const all = new Float32Array(count * 3); for (let offset = 0; offset < all.length; offset += 3) color.toArray(all, offset); attribute('instanceColor', all, 3); }
    const opacity = Math.min(1, Math.max(0, Number(state.options.opacity ?? 1)));
    if (material.transparent !== opacity < 1) { material.transparent = opacity < 1; material.depthWrite = opacity >= 1; material.needsUpdate = true; }
    material.opacity = opacity;
  };
  const place = () => { attribute('instanceMatrix', arrowMatrices(state.at, state.dir, state.options, mapPoint), 16); object.count = Math.floor(state.at.length / 3); };
  place();
  paint();
  return {
    object,
    get range() { return state.range; },
    get count() { return object.count; },
    setData(next) {
      const moved = next.at || next.dir;
      Object.assign(state, Object.fromEntries(Object.entries(next).filter(([, value]) => value)));
      if (moved) place();
      paint();
    },
    setOptions(next, nextLut) {
      const moved = ['lengthUm', 'widthUm', 'anchor'].some((key) => next[key] !== state.options[key]);
      state.options = next;
      if (nextLut) state.lut = nextLut;
      if (moved) place();
      paint();
    },
    rebuild: place,
  };
}

/** Transparency levels per shape (0 = untouched … 255 = hidden) of several opacity layers; the lowest opacity wins. */
export function combineOpacity(layers, count) {
  if (!layers.length) return null;
  const levels = new Uint8Array(count);
  for (const { indices, opacity } of layers) {
    for (let item = 0; item < indices.length; item += 1) {
      const index = indices[item];
      if (!(index >= 0 && index < count)) continue;
      const value = typeof opacity === 'number' ? opacity : Number(opacity[item]);
      if (!Number.isFinite(value)) continue;
      const level = Math.round(255 * (1 - Math.min(1, Math.max(0, value))));
      if (level > levels[index]) levels[index] = level;
    }
  }
  return levels;
}
