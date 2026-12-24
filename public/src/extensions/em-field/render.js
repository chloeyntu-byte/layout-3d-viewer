// Three.js objects for the EM overlay. Everything is built from the host's
// THREE module (api.THREE) and added to an overlay group in world space.
//
// Volume mapping: the field is sampled on nodes xs/ys/zs where zs are chosen
// uniformly in *world* height, so the 3-D texture is an affine image of the
// world-space box: world = origin + t * span, t in [0,1]^3 with
//   t.x <- layout x index, t.y (world up) <- z index, t.z <- layout y index.
import { extractIsosurface } from '../../analysis/isosurface.js';

const STOPS = {
  inferno: ['#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4'],
  viridis: ['#440154', '#482878', '#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'],
  turbo: ['#30123b', '#4662d7', '#36aaf9', '#1ae4b6', '#72fe5e', '#c8ef34', '#faba39', '#f66b19', '#ca2a04', '#7a0403'],
  coolwarm: ['#3b4cc0', '#5977e3', '#7b9ff9', '#9ebeff', '#c0d4f5', '#dddcdc', '#f2cbb7', '#f7ac8e', '#ee8468', '#d65244', '#b40426'],
};
export const COLORMAPS = Object.keys(STOPS);

function hex(value) {
  const n = parseInt(value.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function colormapSample(name, t) {
  const stops = STOPS[name] || STOPS.inferno;
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const a = hex(stops[i]); const b = hex(stops[i + 1]); const f = x - i;
  return [0, 1, 2].map((c) => (a[c] + (b[c] - a[c]) * f) / 255);
}

export function colormapCss(name) {
  const stops = STOPS[name] || STOPS.inferno;
  return `linear-gradient(90deg, ${stops.map((s, i) => `${s} ${(100 * i / (stops.length - 1)).toFixed(1)}%`).join(', ')})`;
}

function colormapTexture(THREE, name) {
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const [r, g, b] = colormapSample(name, i / 255);
    data[i * 4] = Math.round(r * 255); data[i * 4 + 1] = Math.round(g * 255); data[i * 4 + 2] = Math.round(b * 255); data[i * 4 + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.minFilter = THREE.LinearFilter; texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping; texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

const COMMON_GLSL = /* glsl */`
precision highp sampler3D;
uniform sampler3D uVolume;
uniform sampler2D uColormap;
uniform vec3 uOrigin;
uniform vec3 uSpan;
uniform vec3 uDims;
float fieldAt(vec3 world) {
  vec3 t = (world - uOrigin) / uSpan;
  vec3 g = vec3(t.x, t.z, t.y);
  vec3 uvw = (g * (uDims - 1.0) + 0.5) / uDims;
  return texture(uVolume, uvw).r;
}
bool insideBox(vec3 world) {
  vec3 t = (world - uOrigin) / uSpan;
  return all(greaterThanEqual(t, vec3(-1e-4))) && all(lessThanEqual(t, vec3(1.0 + 1e-4)));
}
`;

const STACK_VERTEX = /* glsl */`
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uAxis;
uniform float uFlip;
uniform float uCount;
uniform float uStride;
attribute float aSlice;
attribute vec2 aCorner;
varying vec3 vWorld;
void main() {
  if (aSlice >= uCount || mod(aSlice, uStride) > 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float s = (aSlice + 0.5) / uCount;
  if (uFlip > 0.5) s = 1.0 - s;
  vec3 t = uAxis < 0.5 ? vec3(s, aCorner.x, aCorner.y) : (uAxis < 1.5 ? vec3(aCorner.x, s, aCorner.y) : vec3(aCorner.x, aCorner.y, s));
  vec3 p = mix(uBoxMin, uBoxMax, t);
  vec4 world = modelMatrix * vec4(p, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const STACK_FRAGMENT = /* glsl */`
${COMMON_GLSL}
uniform float uThreshold;
uniform float uOpacity;
uniform float uSliceAlpha;
varying vec3 vWorld;
void main() {
  float v = fieldAt(vWorld);
  if (v <= uThreshold) discard;
  float a = (v - uThreshold) / max(1e-3, 1.0 - uThreshold);
  a = clamp(a * a * a * uOpacity, 0.0, 0.995);
  a = 1.0 - pow(1.0 - a, uSliceAlpha);
  if (a < 0.002) discard;
  gl_FragColor = vec4(texture2D(uColormap, vec2(v, 0.5)).rgb, a);
}
`;

const PLANE_VERTEX = /* glsl */`
varying vec3 vWorld;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const PLANE_FRAGMENT = /* glsl */`
${COMMON_GLSL}
uniform float uThreshold;
uniform float uOpacity;
uniform float uRangeDb;
uniform float uContourDb;
varying vec3 vWorld;
void main() {
  if (!insideBox(vWorld)) discard;
  float v = fieldAt(vWorld);
  vec3 color = texture2D(uColormap, vec2(v, 0.5)).rgb;
  float alpha = v <= uThreshold ? 0.18 * uOpacity : uOpacity;
  // Contours every uContourDb decibels, anti-aliased with screen derivatives.
  float db = v * uRangeDb / uContourDb;
  float f = abs(fract(db - 0.5) - 0.5) / max(fwidth(db), 1e-4);
  // No contours in the clamped floor (v = 0) or below the display range.
  float line = (1.0 - clamp(f - 0.5, 0.0, 1.0)) * step(max(uThreshold, 0.004), v);
  color = mix(color, vec3(1.0), 0.55 * line);
  gl_FragColor = vec4(color, max(alpha, 0.7 * line));
}
`;

const SHELL_VERTEX = /* glsl */`
varying vec3 vNormal;
varying vec3 vView;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vNormal = normalize(mat3(modelMatrix) * normal);
  vView = cameraPosition - world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const SHELL_FRAGMENT = /* glsl */`
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vNormal;
varying vec3 vView;
void main() {
  float facing = abs(dot(normalize(vNormal), normalize(vView)));
  float rim = pow(1.0 - facing, 2.0);
  float alpha = uOpacity * (0.25 + 0.75 * rim);
  vec3 color = mix(uColor, vec3(1.0), 0.35 * rim);
  gl_FragColor = vec4(color, alpha);
}
`;

const SECTION_VERTEX = /* glsl */`
attribute vec2 aLocal;
varying vec2 vLocal;
void main() {
  vLocal = aLocal;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

// Conductor cross-section: physical (u across the trace, w up) in um.
const SECTION_FRAGMENT = /* glsl */`
uniform vec2 uSize;
uniform float uDelta;
uniform vec3 uSkin;
uniform vec3 uCore;
uniform float uOpacity;
varying vec2 vLocal;
void main() {
  float d = min(min(vLocal.x, uSize.x - vLocal.x), min(vLocal.y, uSize.y - vLocal.y));
  float skin = exp(-max(d, 0.0) / max(uDelta, 1e-6));
  vec3 color = mix(uCore, uSkin, skin);
  float edge = smoothstep(0.0, 1.5, abs(d - uDelta) / max(fwidth(d), 1e-6));
  color = mix(vec3(1.0), color, 0.35 + 0.65 * edge);
  gl_FragColor = vec4(color, uOpacity);
}
`;

export class FieldRenderer {
  constructor(api, group) {
    this.api = api;
    this.THREE = api.THREE;
    this.group = group;
    this.mode = 'shells';
    this.colormap = 'inferno';
    this.thresholdDb = 40;
    this.rangeDb = 60;
    this.opacity = 0.55;
    this.shellLevelsDb = [-12, -24, -36];
    this.slice = { axis: 'z', position: 0.5 };
    this.lowQuality = false;
    this.volume = null;
    this.root = new this.THREE.Group();
    this.root.name = 'em-field';
    group.add(this.root);
    this.sectionRoot = new this.THREE.Group();
    this.sectionRoot.name = 'em-skin-sections';
    group.add(this.sectionRoot);
    this.colormapTexture = colormapTexture(this.THREE, this.colormap);
  }

  // magnitude: Float32 |B| per node; mapping: { origin:[x,y,z], span:[x,y,z] } world box.
  setVolume({ magnitude, dims, mapping, peakT }) {
    const THREE = this.THREE;
    const [nx, ny, nz] = dims;
    this.disposeVolume();
    const data = new Uint8Array(nx * ny * nz);
    const logPeak = Math.log10(Math.max(peakT, 1e-30));
    const scaled = new Float32Array(data.length);
    for (let i = 0; i < data.length; i += 1) {
      const db = 20 * (Math.log10(Math.max(magnitude[i], 1e-30)) - logPeak);
      const v = Math.min(1, Math.max(0, (db + this.rangeDb) / this.rangeDb));
      scaled[i] = v;
      data[i] = Math.round(v * 255);
    }
    const texture = new THREE.Data3DTexture(data, nx, ny, nz);
    texture.format = THREE.RedFormat;
    texture.type = THREE.UnsignedByteType;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.wrapS = texture.wrapT = texture.wrapR = THREE.ClampToEdgeWrapping;
    texture.unpackAlignment = 1;
    texture.needsUpdate = true;
    const origin = new THREE.Vector3(...mapping.origin);
    const span = new THREE.Vector3(...mapping.span);
    const boxMin = new THREE.Vector3(Math.min(origin.x, origin.x + span.x), Math.min(origin.y, origin.y + span.y), Math.min(origin.z, origin.z + span.z));
    const boxMax = new THREE.Vector3(Math.max(origin.x, origin.x + span.x), Math.max(origin.y, origin.y + span.y), Math.max(origin.z, origin.z + span.z));
    this.volume = { texture, dims, origin, span, boxMin, boxMax, scaled, magnitude, peakT };
    this.buildStack();
    this.buildPlane();
    this.buildShells();
    this.applyMode();
  }

  commonUniforms() {
    const v = this.volume;
    return {
      uVolume: { value: v.texture }, uColormap: { value: this.colormapTexture },
      uOrigin: { value: v.origin }, uSpan: { value: v.span }, uDims: { value: new this.THREE.Vector3(...v.dims) },
    };
  }

  buildStack() {
    const THREE = this.THREE;
    const maxSlices = 192;
    const corner = []; const slice = []; const index = [];
    for (let k = 0; k < maxSlices; k += 1) {
      const base = k * 4;
      for (const [u, w] of [[0, 0], [1, 0], [1, 1], [0, 1]]) { corner.push(u, w); slice.push(k); }
      index.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(maxSlices * 12), 3));
    geometry.setAttribute('aCorner', new THREE.Float32BufferAttribute(corner, 2));
    geometry.setAttribute('aSlice', new THREE.Float32BufferAttribute(slice, 1));
    geometry.setIndex(index);
    const v = this.volume;
    const material = new THREE.ShaderMaterial({
      uniforms: {
        ...this.commonUniforms(), uBoxMin: { value: v.boxMin }, uBoxMax: { value: v.boxMax },
        uAxis: { value: 1 }, uFlip: { value: 0 }, uCount: { value: 96 }, uStride: { value: 1 },
        uThreshold: { value: 0 }, uOpacity: { value: 1 }, uSliceAlpha: { value: 1 },
      },
      vertexShader: STACK_VERTEX, fragmentShader: STACK_FRAGMENT,
      transparent: true, depthWrite: false, depthTest: true, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'em-field-volume';
    mesh.frustumCulled = false;
    mesh.renderOrder = 10;
    const local = new THREE.Vector3();
    const inverse = new THREE.Matrix4();
    // Runs only while the volume is drawn: pick the slice axis and order for this camera.
    mesh.onBeforeRender = (renderer, scene, camera) => {
      inverse.copy(mesh.matrixWorld).invert();
      local.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverse);
      const center = v.boxMin.clone().add(v.boxMax).multiplyScalar(0.5);
      const size = v.boxMax.clone().sub(v.boxMin);
      const dir = local.clone().sub(center);
      const ax = [Math.abs(dir.x), Math.abs(dir.y), Math.abs(dir.z)];
      const axis = ax[0] >= ax[1] && ax[0] >= ax[2] ? 0 : (ax[1] >= ax[2] ? 1 : 2);
      const component = [dir.x, dir.y, dir.z][axis];
      const dims = [v.dims[0], v.dims[2], v.dims[1]];
      const count = Math.min(maxSlices, Math.max(32, Math.round(2 * dims[axis])));
      const u = material.uniforms;
      u.uAxis.value = axis;
      u.uFlip.value = component > 0 ? 0 : 1;
      u.uCount.value = count;
      u.uStride.value = this.lowQuality ? 3 : 1;
      // Opacity is defined per 1/96 of the box diagonal.
      const spacing = [size.x, size.y, size.z][axis] / count * u.uStride.value;
      u.uSliceAlpha.value = spacing / (size.length() / 96);
    };
    this.stack = mesh;
    this.root.add(mesh);
  }

  buildPlane() {
    const THREE = this.THREE;
    const material = new THREE.ShaderMaterial({
      uniforms: { ...this.commonUniforms(), uThreshold: { value: 0 }, uOpacity: { value: 0.9 }, uRangeDb: { value: this.rangeDb }, uContourDb: { value: 10 } },
      vertexShader: PLANE_VERTEX, fragmentShader: PLANE_FRAGMENT,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.name = 'em-field-slice';
    mesh.renderOrder = 11;
    this.plane = mesh;
    this.root.add(mesh);
    this.placePlane();
  }

  placePlane() {
    if (!this.plane || !this.volume) return;
    const { boxMin, boxMax } = this.volume;
    const size = boxMax.clone().sub(boxMin);
    const p = Math.min(1, Math.max(0, this.slice.position));
    const mesh = this.plane;
    mesh.rotation.set(0, 0, 0);
    mesh.scale.set(1, 1, 1);
    if (this.slice.axis === 'z') { // horizontal plane at a height
      mesh.rotation.x = -Math.PI / 2;
      mesh.scale.set(size.x, size.z, 1);
      mesh.position.set(boxMin.x + size.x / 2, boxMin.y + p * size.y, boxMin.z + size.z / 2);
    } else if (this.slice.axis === 'x') { // vertical plane at a layout x
      mesh.rotation.y = Math.PI / 2;
      mesh.scale.set(size.z, size.y, 1);
      mesh.position.set(boxMin.x + p * size.x, boxMin.y + size.y / 2, boxMin.z + size.z / 2);
    } else { // vertical plane at a layout y
      mesh.scale.set(size.x, size.y, 1);
      mesh.position.set(boxMin.x + size.x / 2, boxMin.y + size.y / 2, boxMax.z - p * size.z);
    }
    mesh.updateMatrixWorld(true);
  }

  buildShells() {
    const THREE = this.THREE;
    if (this.shells) { this.root.remove(this.shells); disposeTree(this.shells); }
    const shells = new THREE.Group();
    shells.name = 'em-field-shells';
    const v = this.volume;
    const [nx, ny, nz] = v.dims;
    const levels = [...this.shellLevelsDb].sort((a, b) => a - b);
    // One [1 2 1]/4 pass per axis: removes single-node spikes next to the conductors.
    const smoothed = smooth3(v.scaled, nx, ny, nz);
    levels.forEach((db, order) => {
      const level = (db + this.rangeDb) / this.rangeDb;
      if (level <= 0 || level >= 1) return;
      const surface = extractIsosurface(smoothed, nx, ny, nz, level);
      if (!surface.triangles) return;
      const positions = new Float32Array(surface.positions.length);
      const normals = new Float32Array(surface.positions.length);
      const sx = v.span.x / (nx - 1); const sy = v.span.y / (nz - 1); const sz = v.span.z / (ny - 1);
      for (let q = 0; q < positions.length; q += 3) {
        const i = surface.positions[q]; const j = surface.positions[q + 1]; const k = surface.positions[q + 2];
        positions[q] = v.origin.x + i * sx;
        positions[q + 1] = v.origin.y + k * sy;
        positions[q + 2] = v.origin.z + j * sz;
        // Gradient in index space -> world (divide by the spacing per axis).
        let gx = surface.gradients[q] / sx; let gy = surface.gradients[q + 2] / sy; let gz = surface.gradients[q + 1] / sz;
        const len = Math.hypot(gx, gy, gz) || 1;
        gx /= -len; gy /= -len; gz /= -len;
        normals[q] = gx; normals[q + 1] = gy; normals[q + 2] = gz;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
      geometry.computeBoundingSphere();
      const [r, g, b] = colormapSample(this.colormap, level);
      const material = new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(r, g, b) }, uOpacity: { value: this.opacity * (0.55 + 0.45 * level) } },
        vertexShader: SHELL_VERTEX, fragmentShader: SHELL_FRAGMENT,
        transparent: true, depthWrite: false, side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `em-shell-${db}dB`;
      mesh.renderOrder = 12 + (levels.length - order);
      mesh.userData.levelDb = db;
      mesh.userData.triangles = surface.triangles;
      shells.add(mesh);
    });
    this.shells = shells;
    this.root.add(shells);
  }

  applyMode() {
    if (!this.volume) return;
    const threshold = Math.max(0, 1 - this.thresholdDb / this.rangeDb);
    this.stack.visible = this.mode === 'volume';
    this.plane.visible = this.mode === 'slice';
    this.shells.visible = this.mode === 'shells';
    const su = this.stack.material.uniforms;
    su.uThreshold.value = threshold;
    su.uOpacity.value = 0.05 + 0.6 * this.opacity;
    const pu = this.plane.material.uniforms;
    pu.uThreshold.value = threshold;
    pu.uRangeDb.value = this.rangeDb;
    pu.uOpacity.value = 0.35 + 0.6 * this.opacity;
    for (const mesh of this.shells.children) {
      const level = (mesh.userData.levelDb + this.rangeDb) / this.rangeDb;
      mesh.material.uniforms.uOpacity.value = this.opacity * (0.55 + 0.45 * level);
    }
    this.placePlane();
  }

  setOptions({ mode, thresholdDb, opacity, colormap, slice, shellLevelsDb, lowQuality, keepOutDb } = {}) {
    let rebuildShells = false;
    if (keepOutDb !== undefined && this.volume && (keepOutDb !== this.keepOutDb || !this.keepOutBuilt)) {
      this.keepOutDb = keepOutDb;
      this.buildKeepOut();
    }
    if (mode) this.mode = mode;
    if (Number.isFinite(thresholdDb)) this.thresholdDb = thresholdDb;
    if (Number.isFinite(opacity)) this.opacity = opacity;
    if (slice) this.slice = { ...this.slice, ...slice };
    if (lowQuality !== undefined) this.lowQuality = !!lowQuality;
    if (shellLevelsDb && shellLevelsDb.join() !== this.shellLevelsDb.join()) { this.shellLevelsDb = shellLevelsDb; rebuildShells = true; }
    if (colormap && colormap !== this.colormap) {
      this.colormap = colormap;
      this.colormapTexture.dispose();
      this.colormapTexture = colormapTexture(this.THREE, colormap);
      if (this.volume) {
        this.stack.material.uniforms.uColormap.value = this.colormapTexture;
        this.plane.material.uniforms.uColormap.value = this.colormapTexture;
      }
      rebuildShells = true;
    }
    if (rebuildShells && this.volume) this.buildShells();
    this.applyMode();
  }

  // Keep-out boundary: one red shell at the threshold, shown in every mode.
  buildKeepOut() {
    const THREE = this.THREE;
    if (this.keepOutMesh) { this.root.remove(this.keepOutMesh); disposeTree(this.keepOutMesh); this.keepOutMesh = null; }
    this.keepOutBuilt = true;
    const v = this.volume;
    const db = this.keepOutDb;
    if (!v || !Number.isFinite(db)) return;
    const level = (db + this.rangeDb) / this.rangeDb;
    if (level <= 0 || level >= 1) return;
    const [nx, ny, nz] = v.dims;
    const surface = extractIsosurface(smooth3(v.scaled, nx, ny, nz), nx, ny, nz, level);
    if (!surface.triangles) return;
    const geometry = this.surfaceGeometry(surface);
    const material = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color(1.0, 0.32, 0.28) }, uOpacity: { value: 0.32 } },
      vertexShader: SHELL_VERTEX, fragmentShader: SHELL_FRAGMENT,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'em-keepout-shell';
    mesh.renderOrder = 30;
    mesh.userData.triangles = surface.triangles;
    this.keepOutMesh = mesh;
    this.root.add(mesh);
  }

  // Index-space iso-surface -> world-space geometry with gradient normals.
  surfaceGeometry(surface) {
    const THREE = this.THREE;
    const v = this.volume;
    const [nx, ny, nz] = v.dims;
    const positions = new Float32Array(surface.positions.length);
    const normals = new Float32Array(surface.positions.length);
    const sx = v.span.x / (nx - 1); const sy = v.span.y / (nz - 1); const sz = v.span.z / (ny - 1);
    for (let q = 0; q < positions.length; q += 3) {
      positions[q] = v.origin.x + surface.positions[q] * sx;
      positions[q + 1] = v.origin.y + surface.positions[q + 2] * sy;
      positions[q + 2] = v.origin.z + surface.positions[q + 1] * sz;
      let gx = surface.gradients[q] / sx; let gy = surface.gradients[q + 2] / sy; let gz = surface.gradients[q + 1] / sz;
      const len = Math.hypot(gx, gy, gz) || 1;
      gx /= -len; gy /= -len; gz /= -len;
      normals[q] = gx; normals[q + 1] = gy; normals[q + 2] = gz;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.computeBoundingSphere();
    return geometry;
  }

  // Normalised field value (0..1) and |B| at a world point, or null outside.
  sampleWorld(point) {
    const v = this.volume;
    if (!v) return null;
    const t = [(point.x - v.origin.x) / v.span.x, (point.z - v.origin.z) / v.span.z, (point.y - v.origin.y) / v.span.y];
    if (t.some((c) => c < -1e-6 || c > 1 + 1e-6)) return null;
    const [nx, ny, nz] = v.dims;
    const f = [t[0] * (nx - 1), t[1] * (ny - 1), t[2] * (nz - 1)];
    const i0 = f.map((c, a) => Math.min([nx, ny, nz][a] - 2, Math.max(0, Math.floor(c))));
    const w = f.map((c, a) => c - i0[a]);
    let value = 0;
    for (let c = 0; c < 8; c += 1) {
      const di = c & 1; const dj = (c >> 1) & 1; const dk = (c >> 2) & 1;
      const weight = (di ? w[0] : 1 - w[0]) * (dj ? w[1] : 1 - w[1]) * (dk ? w[2] : 1 - w[2]);
      value += weight * v.magnitude[((i0[2] + dk) * ny + (i0[1] + dj)) * nx + (i0[0] + di)];
    }
    return { magnitudeT: value, t };
  }

  // World ray { origin, direction } (from api.camera.ray) against the slice plane.
  raySlice(ray) {
    if (!this.plane?.visible || !ray) return null;
    const THREE = this.THREE;
    const raycaster = new THREE.Raycaster(new THREE.Vector3(...ray.origin), new THREE.Vector3(...ray.direction).normalize());
    const hit = raycaster.intersectObject(this.plane, false)[0];
    if (!hit) return null;
    const sample = this.sampleWorld(hit.point);
    return sample ? { point: hit.point, distance: hit.distance, ...sample } : null;
  }

  // sections: [{ corners:[4 world Vector3 (u0w0,u1w0,u1w1,u0w1)], widthUm, thicknessUm, deltaUm }]
  setSections(sections) {
    const THREE = this.THREE;
    this.clearSections();
    for (const section of sections) {
      const geometry = new THREE.BufferGeometry();
      const c = section.corners;
      geometry.setAttribute('position', new THREE.Float32BufferAttribute([c[0], c[1], c[2], c[3]].flatMap((p) => [p.x, p.y, p.z]), 3));
      const W = section.widthUm; const T = section.thicknessUm;
      geometry.setAttribute('aLocal', new THREE.Float32BufferAttribute([0, 0, W, 0, W, T, 0, T], 2));
      geometry.setIndex([0, 1, 2, 0, 2, 3]);
      const material = new THREE.ShaderMaterial({
        uniforms: {
          uSize: { value: new THREE.Vector2(W, T) }, uDelta: { value: section.deltaUm },
          uSkin: { value: new THREE.Color(1.0, 0.72, 0.25) }, uCore: { value: new THREE.Color(0.07, 0.08, 0.12) },
          uOpacity: { value: 0.96 },
        },
        vertexShader: SECTION_VERTEX, fragmentShader: SECTION_FRAGMENT,
        transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.renderOrder = 40;
      mesh.userData.section = section;
      this.sectionRoot.add(mesh);
    }
  }

  setSectionDelta(deltaByLayer) {
    for (const mesh of this.sectionRoot.children) {
      const delta = deltaByLayer.get(mesh.userData.section.layer);
      if (delta) mesh.material.uniforms.uDelta.value = delta;
    }
  }

  clearSections() {
    for (const child of [...this.sectionRoot.children]) { this.sectionRoot.remove(child); disposeTree(child); }
  }

  disposeVolume() {
    for (const child of [...this.root.children]) { this.root.remove(child); disposeTree(child); }
    if (this.volume?.texture) this.volume.texture.dispose();
    this.volume = null; this.stack = null; this.plane = null; this.shells = null;
    this.keepOutMesh = null; this.keepOutBuilt = false;
  }

  dispose() {
    this.disposeVolume();
    this.clearSections();
    this.colormapTexture.dispose();
    this.group.remove(this.root);
    this.group.remove(this.sectionRoot);
  }
}

export function smooth3(values, nx, ny, nz) {
  let src = Float32Array.from(values);
  let dst = new Float32Array(values.length);
  const strides = [1, nx, nx * ny];
  const counts = [nx, ny, nz];
  for (let axis = 0; axis < 3; axis += 1) {
    const stride = strides[axis]; const n = counts[axis];
    for (let index = 0; index < src.length; index += 1) {
      const c = Math.floor(index / stride) % n;
      const a = c > 0 ? src[index - stride] : src[index];
      const b = c < n - 1 ? src[index + stride] : src[index];
      dst[index] = 0.25 * a + 0.5 * src[index] + 0.25 * b;
    }
    [src, dst] = [dst, src];
  }
  return src;
}

function disposeTree(object) {
  object.traverse?.((child) => {
    child.geometry?.dispose?.();
    if (child.material) (Array.isArray(child.material) ? child.material : [child.material]).forEach((m) => m.dispose?.());
  });
}
