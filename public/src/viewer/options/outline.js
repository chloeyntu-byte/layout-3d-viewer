// View option `outline`: selection outline (mask pass + screen-space edge) on still frames.
import * as THREE from '../../../vendor/three.module.min.js';
import { S } from '../state.js';
import { themeSelect } from '../dom.js';
import { renderer } from '../renderer.js';
import { camera, instanceRoot, layoutRoot, pinRoot, scene } from '../scene-graph.js';
import { controls } from '../controls.js';
import { outlineUniforms } from '../shader-state.js';
import { addHook, defineOption, prepareHooks, removeHook, sceneHooks } from '../option-registry.js';
import { requestRender } from '../render-loop.js';
import { focusMask } from '../focus-layer.js';
import { updateAllColors } from '../colors.js';

// ---- Selection outline (static frames only) -----------------------------------------------------
// Selected / previewed records carry a mask flag next to their colour. On a still frame with a
// selection, the layout surfaces are drawn once more into a mask target (same materials, a uniform
// switches them to "write the flag") and a full-screen pass draws a crisp outline plus a short halo
// where the mask ends. Nothing runs while moving or without a selection.
let enabled = false;
let outlineTarget = null;
let outlineQuad = null;
const outlineSize = new THREE.Vector2();
const outlineClear = new THREE.Color();

function outlineWanted() {
  return enabled && !S.fastMode && Boolean(S.currentData)
    && (S.selectedNetKeys.size > 0 || S.selectedPhysicalShapeIndices.size > 0 || (S.selectedHierarchyPaths.size > 0 && !S.selectedHierarchyPaths.has(S.currentIndex?.rootPath))
      || (S.selectedRenderRecord && S.selectedRenderRecord.kind !== 'pin') || S.previewRecords.size > 0);
}

function outlineMaterial() {
  if (outlineQuad) return outlineQuad;
  const material = new THREE.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    uniforms: { tMask: { value: null }, fromAlpha: { value: 0 }, texel: { value: new THREE.Vector2() }, lineColor: { value: new THREE.Color() }, glow: { value: 0.55 } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      uniform sampler2D tMask; uniform float fromAlpha; uniform vec2 texel; uniform vec3 lineColor; uniform float glow; varying vec2 vUv;
      // x = selected, y = selected and not covered. The full pass knows only the first; the pass over the styled
      // shapes (focus-layer.js) tells both apart in its alpha, so that parts another shape separates stay apart.
      vec2 mask(vec2 at) { vec4 value = texture2D(tMask, at); return fromAlpha > 0.5 ? clamp(vec2((value.a - 0.3) / 0.6, (value.a - 0.93) / 0.07), 0.0, 1.0) : value.rr; }
      void main() {
        vec2 center = mask(vUv), nearMax = vec2(0.0);
        float farSum = 0.0;
        for (int i = 0; i < 8; i++) {
          float angle = float(i) * 0.7853982;
          vec2 direction = vec2(cos(angle), sin(angle));
          nearMax = max(nearMax, mask(vUv + direction * texel * 1.6));
          farSum += mask(vUv + direction * texel * 4.5).x;
        }
        vec2 edges = nearMax * (1.0 - center);
        float edge = max(edges.x, edges.y);
        float halo = farSum / 8.0 * (1.0 - center.x) * glow;
        float alpha = max(edge * 0.95, halo * 0.55);
        if (alpha < 0.01) discard;
        gl_FragColor = vec4(lineColor, alpha);
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(mesh);
  outlineQuad = { material, scene: quadScene, camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
  return outlineQuad;
}

function prepareTarget() {
  renderer.getDrawingBufferSize(outlineSize);
  const width = Math.max(1, Math.round(outlineSize.x)), height = Math.max(1, Math.round(outlineSize.y));
  if (!outlineTarget) outlineTarget = new THREE.WebGLRenderTarget(width, height, { depthBuffer: true });
  else if (outlineTarget.width !== width || outlineTarget.height !== height) outlineTarget.setSize(width, height);
}

function renderSelectionOutline() {
  if (!outlineWanted()) return;
  const startedAt = performance.now();
  prepareTarget();
  const { width, height } = outlineTarget;
  const hidden = [];
  for (const child of scene.children) {
    if (child !== layoutRoot && child.visible && !child.isLight && !child.isCamera) { child.visible = false; hidden.push(child); }
  }
  for (const object of [instanceRoot, pinRoot, ...S.edgeObjects]) if (object.visible) { object.visible = false; hidden.push(object); }
  // Only batches that hold selected records are drawn (no occluders), so the outline also traces
  // selected parts hidden behind other metal, and the pass costs a few draw calls.
  let flagged = 0;
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    if (!batch.mesh) continue;
    if (!batch.outlineCount) { if (batch.mesh.visible) { batch.mesh.visible = false; hidden.push(batch.mesh); } } else flagged += 1;
  }
  if (!flagged) { for (const object of hidden) object.visible = true; return; }
  renderer.getClearColor(outlineClear);
  const clearAlpha = renderer.getClearAlpha();
  outlineUniforms.maskPass.value = 1;
  try {
    renderer.setRenderTarget(outlineTarget);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);
    S.lastRenderCalls += renderer.info.render.calls;
  } finally {
    outlineUniforms.maskPass.value = 0;
    renderer.setRenderTarget(null);
    renderer.setClearColor(outlineClear, clearAlpha);
    for (const object of hidden) object.visible = true;
  }
  drawOutline(width, height);
  S.lastOutlineMs = performance.now() - startedAt;
}

// On a cached still frame (base-cache.js) the styled shapes are meshes of their own, and the pass that finds
// out which of them can be seen has left the mask.
function repeatOutline() {
  const mask = outlineWanted() ? focusMask() : null;
  if (mask?.outlined) drawOutline(mask.width, mask.height, mask.texture);
}

function drawOutline(width, height, focusTexture = null) {
  const autoClear = renderer.autoClear;
  const quad = outlineMaterial();
  const ratio = renderer.getPixelRatio();
  quad.material.uniforms.tMask.value = focusTexture || outlineTarget.texture;
  quad.material.uniforms.fromAlpha.value = focusTexture ? 1 : 0;
  quad.material.uniforms.texel.value.set(ratio / width, ratio / height);
  quad.material.uniforms.lineColor.value.set(themeSelect?.value === 'light' ? 0x1b2430 : 0xfff6d5);
  renderer.autoClear = false;
  try { renderer.render(quad.scene, quad.camera); } finally { renderer.autoClear = autoClear; }
}

// Compiles the outline shader and allocates its target in idle time after a load, so the first
// selection does not pay for them.
// Prepares the outline pass in idle time (after a load and after every resize or quality change):
// links its shader, sizes the mask target to the drawing buffer and binds it once, so the first
// selected frame does not pay for program linking or a target (re)allocation.
let outlineWarmupPending = false;
let warmupHandle = null;
function cancelWarmup() {
  if (warmupHandle == null) return;
  if (warmupHandle.idle) window.cancelIdleCallback?.(warmupHandle.id); else window.clearTimeout(warmupHandle.id);
  warmupHandle = null;
  outlineWarmupPending = false;
}
function scheduleOutlineWarmup() {
  if (!enabled || outlineWarmupPending) return;
  outlineWarmupPending = true;
  const run = () => {
    warmupHandle = null;
    outlineWarmupPending = false;
    if (!enabled || !S.currentData) return;
    // The motion preview renders at a lower pixel ratio: size the target for the resting frame.
    if (S.fastMode || controls.isInteracting()) { warmupHandle = { idle: false, id: window.setTimeout(scheduleOutlineWarmup, 400) }; return; }
    const quad = outlineMaterial();
    renderer.getDrawingBufferSize(outlineSize);
    const width = Math.max(1, Math.round(outlineSize.x)), height = Math.max(1, Math.round(outlineSize.y));
    const fresh = !outlineTarget || outlineTarget.width !== width || outlineTarget.height !== height || !outlineQuad.warmed;
    if (!fresh) return;
    if (!outlineTarget) outlineTarget = new THREE.WebGLRenderTarget(width, height, { depthBuffer: true });
    else if (outlineTarget.width !== width || outlineTarget.height !== height) outlineTarget.setSize(width, height);
    quad.material.uniforms.tMask.value = outlineTarget.texture;
    renderer.compile(quad.scene, quad.camera);
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(outlineTarget);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, true, false);
    // One real mask pass (nothing is flagged yet, so the mask stays empty) exercises the
    // render-to-target path of the layout materials.
    const hidden = [];
    for (const child of scene.children) if (child !== layoutRoot && child.visible && !child.isLight && !child.isCamera) { child.visible = false; hidden.push(child); }
    for (const object of [instanceRoot, pinRoot, ...S.edgeObjects]) if (object.visible) { object.visible = false; hidden.push(object); }
    outlineUniforms.maskPass.value = 1;
    try { renderer.render(scene, camera); } finally { outlineUniforms.maskPass.value = 0; for (const object of hidden) object.visible = true; }
    // One real draw of the outline pass (into a 1x1 scratch target; the empty mask discards every
    // fragment) links the program and binds the mask texture.
    const scratch = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
    renderer.setRenderTarget(scratch);
    renderer.render(quad.scene, quad.camera);
    renderer.setRenderTarget(null);
    scratch.dispose();
    renderer.setClearColor(clearColor, clearAlpha);
    quad.warmed = true;
  };
  warmupHandle = window.requestIdleCallback
    ? { idle: true, id: window.requestIdleCallback(run, { timeout: 3000 }) }
    : { idle: false, id: window.setTimeout(run, 200) };
}

function disposeOutline() {
  cancelWarmup();
  outlineTarget?.dispose();
  outlineTarget = null;
  if (outlineQuad) {
    outlineQuad.material.dispose();
    outlineQuad.scene.traverse((object) => object.geometry?.dispose());
    outlineQuad = null;
  }
}

// The colour pass writes the per-record mask flag only while the outline is on (colors.js reads
// on.outline), so turning it on repaints once to set the flags of the current selection.
defineOption({
  id: 'outline', title: 'Selection outline', group: 'Selection', cost: 'frame', default: true,
  description: 'Outline and halo around the selection on still frames (one extra mask pass of the selected batches)',
  legacyKey: ['vl3d.outline.v1', (value) => (value ? 'on' : 'off'), (raw) => raw !== 'off'],
  control: 'outlineToggle',
  presets: { low: false },
  enable() {
    enabled = true;
    addHook(sceneHooks, 'outline', 20, renderSelectionOutline, repeatOutline);
    addHook(prepareHooks, 'outline', 20, scheduleOutlineWarmup);
    if (S.currentData) { updateAllColors(); scheduleOutlineWarmup(); requestRender(); }
  },
  disable() {
    enabled = false;
    removeHook(sceneHooks, 'outline');
    removeHook(prepareHooks, 'outline');
    disposeOutline();
    requestRender();
  },
});
