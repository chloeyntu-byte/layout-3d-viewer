// View option `render.base-cache`: still frames that only redraw what changes.
//
// While the camera rests and an analysis recolours a known set of shapes (api.overlay.focus(), or the
// shapes of the current heat map) or only changes its overlay objects, the rest of the layout is drawn
// once into a colour + depth target. Every further update copies that target to the screen and draws the
// focused shapes, pin markers and overlay groups on top, depth-tested against the stored depth. The
// rules are in base-cache-state.js; every state they do not cover is drawn as without this option.
import * as THREE from '../../../vendor/three.module.min.js';
import { S } from '../state.js';
import { alphaScale, wireframeToggle, xrayToggle } from '../dom.js';
import { renderer } from '../renderer.js';
import { axisRoot, camera, gridRoot, instanceRoot, layoutRoot, pinRoot, scene } from '../scene-graph.js';
import { addIndexedRecords, allColorBatches, uploadPendingColors } from '../colors.js';
import { buildFocus, disposeFocus, focusAlive, focusGroups, focusRoot, releaseFocus, syncFocusColors, syncFocusView, withoutFocus } from '../focus-layer.js';
import { asWords, decideFrame, focusCovers, hashExcept } from '../base-cache-state.js';
import { requestRender } from '../render-loop.js';
import { defineOption, mainPass, preHooks, sceneHooks, softwareRendererName } from '../option-registry.js';

const BASE_ROOTS = new Set([layoutRoot, gridRoot, axisRoot]);
const cache = { valid: false, usedFocus: false, width: 0, height: 0, camera: new Float64Array(32), hashes: new Map(), flags: new Map() };
let running = false;
let target = null;
let quad = null;
let focus = null;             // Set of records split off now
let focusKey = [];            // what `focus` was made for (focusSource)
const size = new THREE.Vector2();

// ---- what is asked to change ---------------------------------------------------------------------
const focusSource = () => [S.shapeOverrideIndices, S.focusSerial, S.shapeRecordIndex, S.connectorBatches];
function wantedFocus() {
  const source = focusSource();
  if (focus && source.every((item, index) => item === focusKey[index])) return focus;
  const wanted = new Set();
  const add = (indices) => { for (const index of indices) addIndexedRecords(wanted, S.shapeRecordIndex[index]); };
  for (const indices of S.focusShapes.values()) add(indices);
  if (S.shapeOverrideIndices) add(S.shapeOverrideIndices);
  focusKey = source;
  return focusCovers(focus, wanted) && focusAlive() ? focus : wanted;
}

let recordCount = { serial: -1, count: 0 };
function records() {
  if (recordCount.serial !== S.pickIndexSerial) recordCount = { serial: S.pickIndexSerial, count: allColorBatches().reduce((sum, batch) => sum + batch.records.length, 0) };
  return recordCount.count;
}

// Overlay groups of extensions: anything to draw, and does any of it draw before the see-through layout?
function overlayState() {
  const state = { visible: false, opaque: false };
  for (const child of scene.children) {
    if (child.userData.extensionRoot !== true) continue;
    child.traverseVisible((object) => {
      if (!object.material) return;
      state.visible = true;
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) if (material.transparent !== true) state.opaque = true;
    });
  }
  return state;
}

// ---- cache keys --------------------------------------------------------------------------------------
function cameraSame(store) {
  camera.updateMatrixWorld();
  let same = true;
  for (let index = 0; index < 16; index += 1) {
    const world = camera.matrixWorld.elements[index], projection = camera.projectionMatrix.elements[index];
    if (cache.camera[index] !== world || cache.camera[16 + index] !== projection) same = false;
    if (store) { cache.camera[index] = world; cache.camera[16 + index] = projection; }
  }
  return same;
}

function hashBatch(batch, group) {
  return [hashExcept(asWords(batch.fillArray), group?.fillRanges), batch.edge ? hashExcept(asWords(batch.edge.array), group?.edgeRanges) : 0];
}
function storeHashes() {
  cache.hashes.clear();
  cache.flags.clear();
  const byBatch = new Map(focusGroups().map((group) => [group.batch, group]));
  for (const batch of allColorBatches()) {
    if (batch.kind === 'instance-batch') continue;
    cache.hashes.set(batch, hashBatch(batch, byBatch.get(batch)));
    if (batch.flagArray) cache.flags.set(batch, batch.flagCount ? hashExcept(batch.flagArray) : 0);
  }
}
// Every batch written since the base was drawn is still in the pending list: cached frames upload nothing.
function colorsSame() {
  const byBatch = new Map(focusGroups().map((group) => [group.batch, group]));
  for (const batch of S.pendingColorUploads) {
    if (batch.disposed || batch.kind === 'instance-batch') continue;
    const stored = cache.hashes.get(batch);
    if (!stored) return false;
    const [fill, edge] = hashBatch(batch, byBatch.get(batch));
    if (fill !== stored[0] || edge !== stored[1]) return false;
    if (batch.flagArray && (batch.flagCount ? hashExcept(batch.flagArray) : 0) !== cache.flags.get(batch)) return false;
  }
  return true;
}

// ---- drawing ------------------------------------------------------------------------------------------
function ensureTarget() {
  renderer.getDrawingBufferSize(size);
  const width = Math.max(1, Math.round(size.x)), height = Math.max(1, Math.round(size.y));
  if (target && (target.width !== width || target.height !== height)) releaseTarget();
  if (!target) {
    const gl = renderer.getContext();
    target = new THREE.WebGLRenderTarget(width, height, {
      // As many samples as the canvas has, so edges are smoothed the same way.
      samples: Math.min(gl.getParameter(gl.SAMPLES) || 0, gl.getParameter(gl.MAX_SAMPLES) || 0),
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
      depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedIntType),
    });
    // three.js draws linear, untone-mapped colours into render targets, except into those of an XR
    // session: those get exactly the canvas's output. Same shaders, same bytes as on the canvas.
    target.isXRRenderTarget = true;
    target.texture.colorSpace = renderer.outputColorSpace;
    target.texture.internalFormat = 'RGBA8';
  }
  cache.width = width; cache.height = height;
}
// A target this size may not fit into memory: then every frame is drawn as without the cache.
function targetWorks() {
  const before = target;
  ensureTarget();
  if (target === before) return true;
  const gl = renderer.getContext();
  renderer.setRenderTarget(target);
  const works = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  renderer.setRenderTarget(null);
  if (!works) releaseTarget();
  return works;
}
function releaseTarget() {
  if (!target) return;
  target.depthTexture?.dispose();
  target.dispose();
  target = null;
}

function compositeQuad() {
  if (quad) return quad;
  const material = new THREE.ShaderMaterial({
    depthFunc: THREE.AlwaysDepth, depthTest: true, depthWrite: true, toneMapped: false,
    uniforms: { tColor: { value: null }, tDepth: { value: null }, unproject: { value: new THREE.Matrix4() } },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      uniform highp sampler2D tColor; uniform highp sampler2D tDepth; uniform mat4 unproject;
      void main() {
        ivec2 at = ivec2(gl_FragCoord.xy);
        vec2 size = vec2(textureSize(tDepth, 0));
        float depth = texelFetch(tDepth, at, 0).r;
        // One depth stands for all samples of the pixel. Shapes of one layer often overlap in the same
        // plane: move the depth back by what such a (level) plane changes between two samples, so a
        // focused shape wins all of the pixel instead of some samples of it.
        vec4 point = unproject * vec4(vec3((vec2(at) + 0.5) / size, depth) * 2.0 - 1.0, 1.0);
        vec4 plane = vec4(0.0, 1.0, 0.0, -point.y / point.w) * unproject;
        vec2 slope = abs(plane.xy / max(abs(plane.z), 1e-9)) / size;
        gl_FragColor = vec4(texelFetch(tColor, at, 0).rgb, 1.0);
        gl_FragDepth = depth < 1.0 ? min(depth + min(0.8 * (slope.x + slope.y), 1e-3) + 2e-7, 1.0) : 1.0;
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(mesh);
  quad = { material, scene: quadScene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
  return quad;
}

// Draws the scene with the given objects switched off.
function drawWithout(objects) {
  const hidden = objects.filter((object) => object.visible);
  for (const object of hidden) object.visible = false;
  try { renderer.render(scene, camera); } finally { for (const object of hidden) object.visible = true; }
  S.lastRenderCalls += renderer.info.render.calls;
  S.lastRenderTriangles += renderer.info.render.triangles;
}
const isRig = (object) => object.isLight || object.isCamera;

function drawBase() {
  const pixels = renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  cameraSame(true);
  storeHashes();
  withoutFocus(() => {
    for (let index = 0; index < preHooks.length; index += 1) preHooks[index].run();
    uploadPendingColors();
    renderer.setRenderTarget(target);
    try {
      drawWithout([...scene.children.filter((child) => !BASE_ROOTS.has(child) && !isRig(child)), pinRoot, instanceRoot]);
    } finally { renderer.setRenderTarget(null); }
  });
  syncFocusView(renderer, camera, pixels, () => { const { material } = stageQuad(); material.colorWrite = false; try { renderer.render(quad.scene, quad.camera); } finally { material.colorWrite = true; } });
}

// The stored picture, ready to be drawn into the bound framebuffer.
function stageQuad() {
  const stage = compositeQuad();
  stage.material.uniforms.tColor.value = target.texture;
  stage.material.uniforms.tDepth.value = target.depthTexture;
  stage.material.uniforms.unproject.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
  return stage;
}

function drawOverlay() {
  const { scene: quadScene, camera: quadCamera } = stageQuad();
  syncFocusColors();
  const autoClear = renderer.autoClear;
  renderer.autoClear = false;
  focusRoot.visible = focusGroups().length > 0;
  // Pins live under the layout root: lift them out for this pass.
  scene.add(pinRoot);
  try {
    renderer.render(quadScene, quadCamera);
    drawWithout([layoutRoot, gridRoot, axisRoot]);
  } finally {
    layoutRoot.add(pinRoot);
    focusRoot.visible = false;
    renderer.autoClear = autoClear;
  }
}

// The render loop's main pass (option-registry.js `mainPass`): true when the frame is on the canvas.
function drawFrame(baseDirty, colorsTouched) {
  const startedAt = performance.now();
  const opacity = Number(alphaScale?.value || 1) * (xrayToggle?.checked ? 0.46 : 1);
  const overlay = overlayState();
  const moving = S.fastMode || S.layerAdjusting;
  const wanted = S.currentData && !moving ? wantedFocus() : new Set();
  const uncached = sceneHooks.find((hook) => !hook.cached);
  renderer.getDrawingBufferSize(size);
  const plan = decideFrame({
    enabled: running, hasLayout: Boolean(S.currentData) && !S.layoutBuilding, moving,
    wireframe: wireframeToggle?.checked === true, instanceBoxes: Boolean(S.instanceBatch) && instanceRoot.visible, uncachedPass: uncached?.id || '',
    transparentLayout: opacity < 0.995, overlayVisible: overlay.visible, overlayOpaque: overlay.opaque,
    focusCount: wanted.size, recordCount: records(), baseDirty, overlayOnly: !baseDirty && !colorsTouched,
  }, {
    valid: cache.valid && Boolean(target), sameCamera: cameraSame(false), sameSize: cache.width === Math.round(size.x) && cache.height === Math.round(size.y),
    sameFocus: wanted === focus, usedFocus: cache.usedFocus, sameColors: () => !colorsTouched || colorsSame(),
  });
  if (plan.path === 'base' && !targetWorks()) Object.assign(plan, { path: 'direct', reason: 'no memory for the stored picture', useFocus: false });
  S.lastFrame = { path: plan.path, reason: plan.reason, focus: plan.useFocus ? wanted.size : 0, ms: 0 };
  if (plan.path === 'direct') {
    cache.valid = false;
    // Nothing to keep the target for: free it (moving and transient states keep it for the next still frame).
    if (!S.currentData || plan.reason === 'nothing to overlay' || plan.reason === 'focus too large') { releaseTarget(); setFocusRecords(null); }
    return false;
  }
  S.lastRenderCalls = 0;
  S.lastRenderTriangles = 0;
  if (plan.path === 'base') {
    if (!plan.useFocus) setFocusRecords(null);
    else if (wanted !== focus || !focusAlive()) setFocusRecords(wanted);
    cache.usedFocus = plan.useFocus;
    drawBase();
    cache.valid = true;
  }
  drawOverlay();
  if (sceneHooks.length && plan.path === 'base') {
    // Extra passes (selection outline) draw the batches themselves: give them their own colours back.
    for (let index = 0; index < preHooks.length; index += 1) preHooks[index].run();
    uploadPendingColors();
  }
  for (let index = 0; index < sceneHooks.length; index += 1) (plan.path === 'cached' ? sceneHooks[index].cached : sceneHooks[index].run)();
  S.lastFrame.ms = performance.now() - startedAt;
  return true;
}

function setFocusRecords(next) {
  focus = next;
  if (next) buildFocus(next); else disposeFocus();
}

function start() {
  if (running) return;
  running = true;
  scene.add(focusRoot);
  mainPass.run = drawFrame;
  requestRender();
}
function stop() {
  if (!running) return;
  running = false;
  mainPass.run = null;
  cache.valid = false;
  cache.hashes.clear();
  cache.flags.clear();
  setFocusRecords(null);
  releaseFocus();
  scene.remove(focusRoot);
  releaseTarget();
  if (quad) { quad.material.dispose(); quad.scene.children[0].geometry.dispose(); quad = null; }
  S.lastFrame = null;
  requestRender();
}

let software = null;
defineOption({
  id: 'render.base-cache', title: 'Fast analysis updates', group: 'Rendering', type: 'choice', default: 'auto', offValue: 'off', cost: 'free',
  choices: [{ value: 'auto', label: 'Auto (without a GPU)' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  description: 'Keep a drawn copy of the layout while the camera rests, so heat maps and overlays update without redrawing everything',
  presets: { off: 'off', low: 'on' },
  apply(value) {
    software ??= Boolean(softwareRendererName(renderer.getContext()));
    if (value === 'on' || (value === 'auto' && software)) start(); else stop();
  },
  disable: stop,
});
