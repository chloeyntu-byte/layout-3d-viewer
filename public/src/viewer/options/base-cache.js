// View option `render.base-cache`: still frames that only redraw what changes.
//
// While the camera rests, the layout is drawn once in its plain colours into a colour + depth target. Every
// further update copies that target to the screen, fading it there when something is selected or an analysis
// asks for it, and draws on top, depth-tested against the stored depth: the styled shapes (selected,
// previewed, coloured), pin markers and overlay groups. Selecting another net, a new heat map or dimming
// therefore costs the shapes concerned, not the layout. The rules are in base-cache-state.js; every state
// they do not cover is drawn as without this option.
import * as THREE from '../../../vendor/three.module.min.js';
import { S } from '../state.js';
import { alphaScale, wireframeToggle, xrayToggle } from '../dom.js';
import { currentTheme } from '../theme.js';
import { stackHeight } from '../layers.js';
import { renderer } from '../renderer.js';
import { axisRoot, camera, gridRoot, instanceRoot, layoutRoot, pinRoot, scene } from '../scene-graph.js';
import { addIndexedRecords, allColorBatches, currentFade, styledInFront, uploadPendingColors, writeRecordColor, writeUnstyled } from '../colors.js';
import { fadeUniforms } from '../shader-state.js';
import { buildFocus, disposeFocus, focusAlive, focusGroups, focusRoot, inspectFocus, releaseFocus, syncFocusColors, syncFocusView } from '../focus-layer.js';
import { decideFrame, focusCovers, pictureParts } from '../base-cache-state.js';
import { coveredOverlays, requestRender } from '../render-loop.js';
import { defineOption, mainPass, on, preHooks, sceneHooks, softwareRendererName } from '../option-registry.js';

const BASE_ROOTS = new Set([layoutRoot, gridRoot, axisRoot]);
const cache = { valid: false, whole: false, plain: -1, width: 0, height: 0, camera: new Float64Array(32) };
let running = false;
let target = null;
let quad = null;
let focus = null;             // Set of records the overlay pass has meshes for
let focusKey = [];            // what `focus` was made for (focusSource)
let inFront = false;          // did the last frame draw the styled shapes in front of everything?
const size = new THREE.Vector2();
const viewProjection = new THREE.Matrix4();

// ---- what is drawn on top ------------------------------------------------------------------------------
const focusSource = () => [S.styledSerial, S.focusSerial, S.shapeRecordIndex, S.connectorBatches];
function wantedFocus() {
  const source = focusSource();
  if (focus && source.every((item, index) => item === focusKey[index])) return focus;
  let wanted = S.styledRecords;
  if (S.focusShapes.size) {
    wanted = new Set(wanted);
    for (const { indices } of S.focusShapes.values()) for (const index of indices) addIndexedRecords(wanted, S.shapeRecordIndex[index]);
  }
  if (focus && focusAlive() && focusCovers(focus, wanted)) { focusKey = source; return focus; }
  return wanted;
}

let recordCount = { serial: -1, source: null, count: 0 };
function records() {
  if (recordCount.serial !== S.pickIndexSerial || recordCount.source !== S.shapeRecordIndex) recordCount = { serial: S.pickIndexSerial, source: S.shapeRecordIndex, count: allColorBatches().reduce((sum, batch) => sum + batch.records.length, 0) };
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

// ---- drawing ------------------------------------------------------------------------------------------
function ensureTarget() {
  renderer.getDrawingBufferSize(size);
  const width = Math.max(1, Math.round(size.x)), height = Math.max(1, Math.round(size.y));
  if (target && (target.width !== width || target.height !== height)) releaseTarget();
  if (!target) {
    const gl = renderer.getContext();
    target = new THREE.WebGLRenderTarget(width, height, {
      count: 2, // the picture, and what it takes to fade it (materials.js, SHADE_OUT)
      // As many samples as the canvas has, so edges are smoothed the same way.
      samples: Math.min(gl.getParameter(gl.SAMPLES) || 0, gl.getParameter(gl.MAX_SAMPLES) || 0),
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
      // With a stencil buffer, which marks the parts that are drawn again.
      stencilBuffer: true, depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedInt248Type, undefined, undefined, undefined, undefined, undefined, undefined, THREE.DepthStencilFormat),
    });
    // three.js draws linear, untone-mapped colours into render targets, except into those of an XR
    // session: those get exactly the canvas's output. Same shaders, same bytes as on the canvas.
    target.isXRRenderTarget = true;
    target.texture.colorSpace = renderer.outputColorSpace;
    for (const texture of target.textures) texture.internalFormat = 'RGBA8';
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

// ---- copying the stored picture, faded -------------------------------------------------------------------
// The shaders of the layout fade a surface colour before it is lit. Here the lit colour c is known, and how
// brightly the pixel is lit (tShade, materials.js): fading towards t by a gives mix(c, t lit alike, a).
function compositeQuad() {
  if (quad) return quad;
  const material = new THREE.ShaderMaterial({
    depthFunc: THREE.AlwaysDepth, depthTest: true, depthWrite: true,
    uniforms: {
      tColor: { value: null }, tShade: { value: null }, tDepth: { value: null }, unproject: { value: new THREE.Matrix4() }, inFront: { value: 0 },
      shape: { value: new THREE.Vector4() }, shapeGain: { value: 1 }, selection: { value: new THREE.Vector4() }, edgeMultiplier: { value: 1 },
    },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      uniform highp sampler2D tColor; uniform highp sampler2D tShade; uniform highp sampler2D tDepth; uniform mat4 unproject;
      uniform float inFront; uniform vec4 shape; uniform float shapeGain; uniform vec4 selection; uniform float edgeMultiplier;
      // A colour as this pixel would show it: lit as its surfaces are, flat where outlines cover it.
      vec3 shown(vec3 color, float gain, vec4 shade) {
        float surface = max(shade.a - shade.g, 1e-3), root = min(shade.r / surface, 1.0);
        vec3 lit = color * gain * 2.0 * root * root;
        #if defined(TONE_MAPPING)
          lit = toneMapping(lit);
        #endif
        return mix(clamp(lit, 0.0, 1.0), clamp(color * edgeMultiplier, 0.0, 1.0), clamp(shade.g / shade.a, 0.0, 1.0));
      }
      void main() {
        ivec2 at = ivec2(gl_FragCoord.xy);
        vec3 stored = texelFetch(tColor, at, 0).rgb;
        float depth = texelFetch(tDepth, at, 0).r;
        if (inFront > 0.5 || depth >= 1.0) gl_FragDepth = 1.0; // in front: only the overlay pass hides parts of itself
        else {
          // One depth stands for all samples of the pixel. Shapes of one layer often overlap in the same
          // plane: move the depth back by what such a (level) plane changes between two samples, so a
          // styled shape wins all of the pixel instead of some samples of it.
          vec2 size = vec2(textureSize(tDepth, 0));
          vec4 point = unproject * vec4(vec3((vec2(at) + 0.5) / size, depth) * 2.0 - 1.0, 1.0);
          vec4 plane = vec4(0.0, 1.0, 0.0, -point.y / point.w) * unproject;
          vec2 slope = abs(plane.xy / max(abs(plane.z), 1e-9)) / size;
          gl_FragDepth = min(depth + min(0.8 * (slope.x + slope.y), 1e-3) + 2e-7, 1.0);
        }
        if (shape.a + selection.a > 0.0) {
          vec4 shade = texelFetch(tShade, at, 0);
          if (shade.a > 0.0) {
            vec3 color = sRGBTransferEOTF(vec4(stored, 1.0)).rgb;
            if (shape.a > 0.0) color = mix(color, shown(shape.rgb, shapeGain, shade), shape.a * shade.a);
            if (selection.a > 0.0) color = mix(color, shown(selection.rgb, 1.0, shade), shade.b);
            stored = sRGBTransferOETF(vec4(color, 1.0)).rgb;
          }
        }
        gl_FragColor = vec4(stored, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(mesh);
  quad = { material, scene: quadScene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
  return quad;
}

// The stored picture, ready to be drawn into the bound framebuffer. `flat`: without its depth.
function stageQuad(flat) {
  const stage = compositeQuad(), { uniforms } = stage.material;
  [uniforms.tColor.value, uniforms.tShade.value] = target.textures;
  uniforms.tDepth.value = target.depthTexture;
  uniforms.unproject.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
  uniforms.inFront.value = flat ? 1 : 0;
  const { selection, shape } = cache.whole ? {} : currentFade();
  uniforms.shape.value.set(...(shape ? [shape.color.r, shape.color.g, shape.color.b, shape.amount] : [0, 0, 0, 0]));
  uniforms.shapeGain.value = shape?.gain ?? 1;
  uniforms.selection.value.set(...(selection ? [selection.color.r, selection.color.g, selection.color.b, 1] : [0, 0, 0, 0]));
  uniforms.edgeMultiplier.value = currentTheme().edgeMultiplier;
  return stage;
}

// ---- drawing the parts -----------------------------------------------------------------------------------
// Draws the scene with the given objects switched off.
function drawWithout(objects) {
  const hidden = objects.filter((object) => object.visible);
  for (const object of hidden) object.visible = false;
  try { renderer.render(scene, camera); } finally { for (const object of hidden) object.visible = true; }
  S.lastRenderCalls += renderer.info.render.calls;
  S.lastRenderTriangles += renderer.info.render.triangles;
}
function layoutBox() {
  const { minX, minY, maxX, maxY, centerX, centerY } = S.currentBounds;
  return { min: { x: minX - centerX, y: 0, z: centerY - maxY }, max: { x: maxX - centerX, y: stackHeight(), z: centerY - minY } };
}
const isRig = (object) => object.isLight || object.isCamera;
const pixelScale = () => renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));

// `whole`: the picture as it is, for overlays over a see-through layout; else every shape in its plain colour.
// `parts` (pictureParts): only these rectangles of it; the rest of the stored picture stays.
function drawBase(whole, parts = null) {
  cameraSame(true);
  cache.whole = whole;
  cache.plain = S.plainColorSerial;
  if (!whole) for (const record of S.styledRecords) if (record.batch?.flagArray && !record.batch.disposed) writeUnstyled(record);
  const gl = renderer.getContext(), { width, height } = target;
  // Clears a rectangle of the target, or all of it, and marks it in the stencil buffer.
  const clear = (rect) => {
    target.scissorTest = Boolean(rect);
    if (rect) target.scissor.set(rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]);
    renderer.setRenderTarget(target);
    renderer.clear(true, true, false);
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
    gl.clearBufferiv(gl.STENCIL, 0, [1]);
  };
  if (parts) {
    // Two pixels more than is drawn: the outline of a box just outside reaches in.
    const [x0, y0, x1, y1] = parts.bounds;
    S.drawParts = { rect: [(x0 - 2) / width * 2 - 1, (y0 - 2) / height * 2 - 1, (x1 + 2) / width * 2 - 1, (y1 + 2) / height * 2 - 1], cells: parts.cells };
  }
  for (let index = 0; index < preHooks.length; index += 1) preHooks[index].run();
  uploadPendingColors();
  fadeUniforms.on.value = whole ? 1 : 0;
  const { autoClear } = renderer;
  renderer.autoClear = false;
  renderer.state.buffers.stencil.setMask(0xff);
  renderer.state.disable(gl.STENCIL_TEST);
  try {
    if (parts) {
      const [x0, y0, x1, y1] = parts.bounds;
      target.scissorTest = true;
      target.scissor.set(x0, y0, x1 - x0, y1 - y0);
      renderer.setRenderTarget(target);
      gl.clearBufferiv(gl.STENCIL, 0, [0]);
      for (const rect of parts.rects) clear(rect);
      target.scissor.set(x0, y0, x1 - x0, y1 - y0);
      renderer.setRenderTarget(target);
      // Behind the back of three.js, which knows no such test and would switch it off with every material.
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.EQUAL, 1, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    } else clear(null);
    drawWithout([...scene.children.filter((child) => !BASE_ROOTS.has(child) && !isRig(child)), pinRoot, instanceRoot]);
  } finally {
    gl.disable(gl.STENCIL_TEST);
    S.drawParts = null;
    target.scissorTest = false;
    renderer.autoClear = autoClear;
    renderer.setRenderTarget(null);
    fadeUniforms.on.value = 1;
    if (!whole) for (const record of S.styledRecords) writeRecordColor(record);
  }
}

function drawOverlay() {
  const showThrough = !cache.whole && styledInFront(), covered = showThrough ? coveredOverlays() : [];
  const { scene: quadScene, camera: quadCamera } = stageQuad(showThrough && !covered.length);
  const autoClear = renderer.autoClear;
  renderer.autoClear = false;
  focusRoot.visible = !cache.whole && focusGroups().length > 0;
  fadeUniforms.onlyStyled.value = 1;
  // Pins live under the layout root: lift them out for this pass.
  scene.add(pinRoot);
  try {
    renderer.render(quadScene, quadCamera);
    if (covered.length) { // against the depth of the layout, before the styled shapes come over it
      drawWithout(scene.children.filter((child) => !isRig(child)).flatMap((child) => (child.userData.extensionRoot === true ? child.children.filter((group) => !covered.includes(group)) : [child])));
      renderer.clearDepth();
    }
    drawWithout([layoutRoot, gridRoot, axisRoot, ...covered]);
  } finally {
    layoutRoot.add(pinRoot);
    focusRoot.visible = false;
    fadeUniforms.onlyStyled.value = 0;
    renderer.autoClear = autoClear;
  }
}

// The render loop's main pass (option-registry.js `mainPass`): true when the frame is on the canvas.
function drawFrame(baseDirty, colorsTouched, boxes) {
  const startedAt = performance.now();
  const opacity = Number(alphaScale?.value || 1) * (xrayToggle?.checked ? 0.46 : 1);
  const overlay = overlayState();
  const moving = S.fastMode || S.layerAdjusting;
  const uncached = sceneHooks.find((hook) => !hook.cached);
  renderer.getDrawingBufferSize(size);
  const plan = decideFrame({
    enabled: running, hasLayout: Boolean(S.currentData) && !S.layoutBuilding, moving,
    wireframe: wireframeToggle?.checked === true, instanceBoxes: Boolean(S.instanceBatch) && instanceRoot.visible, uncachedPass: uncached?.id || '',
    transparentLayout: opacity < 0.995, overlayVisible: overlay.visible, overlayOpaque: overlay.opaque,
    styledCount: S.styledRecords.size, recordCount: records(), baseDirty, colorsTouched, boxesTouched: boxes.length > 0,
  }, {
    valid: cache.valid && Boolean(target), sameCamera: cameraSame(false), sameSize: cache.width === Math.round(size.x) && cache.height === Math.round(size.y),
    samePlain: cache.plain === S.plainColorSerial, whole: cache.whole,
  });
  let parts = null;
  if (plan.path === 'part') {
    parts = pictureParts(boxes, viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements, cache.width, cache.height, layoutBox());
    if (!parts) plan.path = 'base';
  }
  if (plan.path === 'base' && !targetWorks()) Object.assign(plan, { path: 'direct', reason: 'no memory for the stored picture' });
  S.lastFrame = { path: plan.path, reason: plan.reason, parts: parts?.rects || [], styled: S.styledRecords.size, meshes: 0, ms: 0 };
  if (plan.path === 'direct') {
    cache.valid = false;
    if (!S.currentData) { releaseTarget(); setFocusRecords(null); }
    return false;
  }
  S.lastRenderCalls = 0;
  S.lastRenderTriangles = 0;
  let changed = plan.path !== 'cached'; // are the meshes, their flags or the view others than last time?
  if (plan.path === 'base') {
    drawBase(plan.whole);
    Object.assign(cache, { valid: true, calls: S.lastRenderCalls, triangles: S.lastRenderTriangles });
    S.lastRenderCalls = S.lastRenderTriangles = 0;
  }
  if (parts?.rects.length) {
    drawBase(false, parts);
    S.lastRenderCalls = S.lastRenderTriangles = 0; // the counters keep describing the whole picture
  }
  if (!plan.whole) {
    const wanted = wantedFocus();
    if (wanted !== focus) { setFocusRecords(new Set(wanted)); changed = true; } // a copy: S.styledRecords grows in place while previewing
    if (inFront !== styledInFront()) { inFront = !inFront; changed = true; }
    if (changed) syncFocusView(camera, pixelScale());
    if (syncFocusColors() && !changed) { changed = true; syncFocusView(camera, pixelScale()); } // other flags: outlined, styled, translucent
    if (changed && focusGroups().length) inspectFocus(renderer, camera, pixelScale(), { depth: inFront ? null : target.depthTexture, mask: on.outline });
  }
  drawOverlay();
  for (let index = 0; index < sceneHooks.length; index += 1) sceneHooks[index].cached();
  Object.assign(S.lastFrame, { meshes: focus?.size || 0, calls: S.lastRenderCalls, triangles: S.lastRenderTriangles }); // of the overlay pass
  // The viewer's own counters describe the picture on screen: its stored part included.
  S.lastRenderCalls += cache.calls;
  S.lastRenderTriangles += cache.triangles;
  S.lastFrame.ms = performance.now() - startedAt;
  return true;
}

function setFocusRecords(next) {
  focus = next;
  focusKey = next ? focusSource() : [];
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
  id: 'render.base-cache', title: 'Fast selection and analysis updates', group: 'Rendering', type: 'choice', default: 'auto', offValue: 'off', cost: 'free',
  choices: [{ value: 'auto', label: 'Auto (without a GPU)' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  description: 'Keep a drawn copy of the layout while the camera rests, so selections, heat maps and overlays update without redrawing everything',
  presets: { off: 'off', low: 'on' },
  apply(value) {
    software ??= Boolean(softwareRendererName(renderer.getContext()));
    if (value === 'on' || (value === 'auto' && software)) start(); else stop();
  },
  disable: stop,
});
