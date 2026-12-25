// On-demand rendering, pixel ratio, viewport size and the frame callback.
import { S, app } from './state.js';
import { attitudeCanvas, axisOverlay, qualitySelect, themeSelect, viewport } from './dom.js';
import { renderer } from './renderer.js';
import { camera, scene } from './scene-graph.js';
import { stackHeight } from './layers.js';
import { controls } from './controls.js';
import { beginFastMode, endFastModeSoon } from './motion.js';
import { attitudeContext, axisContext, drawAttitudeOverlay, drawScaleOverlay } from './overlays-2d.js';
import { uploadPendingColors } from './colors.js';
import { mainPass, overlayHooks, preHooks, prepareHooks, sceneHooks } from './option-registry.js';

// While moving: at most 1x. At rest: supersample a little (also on 1x screens) within a pixel
// budget, which is the cheapest anti-aliasing for thin edges because it costs one frame, not every frame.
const IDLE_PIXEL_BUDGET = 4.2e6;
function qualityPixelRatio(isFast = S.fastMode) {
  const deviceRatio = window.devicePixelRatio || 1;
  if (isFast) return Math.min(deviceRatio, 1);
  const quality = qualitySelect?.value || 'auto';
  if (quality === 'performance' || quality === 'fast') return Math.min(deviceRatio, 1);
  const width = Math.max(1, viewport?.clientWidth || window.innerWidth);
  const height = Math.max(1, viewport?.clientHeight || window.innerHeight);
  const budget = Math.sqrt(IDLE_PIXEL_BUDGET / (width * height));
  const wanted = quality === 'balanced' ? Math.max(deviceRatio, 1.25)
    : (quality === 'high' || quality === 'quality') ? Math.max(deviceRatio * 1.5, 2) : Math.max(deviceRatio, 1.5);
  return Math.max(1, Math.min(wanted, 2, budget));
}

export function syncRenderDPR() {
  const next = qualityPixelRatio(S.fastMode);
  if (Math.abs(renderer.getPixelRatio() - next) < 0.01) return;
  renderer.setPixelRatio(next);
  requestRender();
}

export function updateCameraClipping() {
  if (!S.currentBounds) return;
  const sceneRadius = Math.max(S.currentBounds.radius, stackHeight(), 1);
  const near = Math.max(sceneRadius / 8000, controls.distance / 2500, 0.005);
  const far = Math.max(controls.distance + sceneRadius * 12, sceneRadius * 20);
  if (Math.abs(camera.near - near) > near * 0.08 || Math.abs(camera.far - far) > far * 0.08) {
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
  }
}

// `scope` says what changed when it is less than everything: 'overlay' = only objects of extension
// overlay groups or screen labels, 'colors' = only record colours. Any other call may have changed the
// whole picture, so a cached still frame (options/base-cache.js) is not reused.
export function requestRender(scope) {
  if (scope === 'colors') S.frameColors = true; else if (scope !== 'overlay') S.frameBase = true;
  S.pickCache = null; // anything that re-renders may change what is under the cursor
  if (S.renderPending) return;
  S.renderPending = true;
  requestAnimationFrame(renderFrame);
}

function drawScene() {
  for (let index = 0; index < preHooks.length; index += 1) preHooks[index].run();
  uploadPendingColors();
  renderer.render(scene, camera);
  S.lastRenderCalls = renderer.info.render.calls;
  S.lastRenderTriangles = renderer.info.render.triangles;
  // Extra passes of enabled view options (section ghost, selection outline); none when they are off.
  for (let index = 0; index < sceneHooks.length; index += 1) sceneHooks[index].run();
}

function renderFrame() {
  const startedAt = performance.now();
  S.renderPending = false;
  if (controls.autoRotate) {
    if (!S.fastMode) beginFastMode();
    S.lastFastInteractionAt = performance.now();
    const now = performance.now();
    const dt = Math.min(50, S.lastAutoRotateAt ? now - S.lastAutoRotateAt : 16);
    S.lastAutoRotateAt = now;
    controls.theta -= controls.autoRotateSpeed * 0.0025 * (dt / 16.7);
    controls.update();
  } else if (S.lastAutoRotateAt) {
    S.lastAutoRotateAt = 0;
    if (S.fastMode) endFastModeSoon(180);
  }
  S.extensionHooks.beforeRender(S.fastMode); // extension-host hook: hides opted-in overlay groups in fast mode
  const baseDirty = S.frameBase, colorsTouched = S.frameColors;
  S.frameBase = S.frameColors = false;
  if (!mainPass.run || !mainPass.run(baseDirty, colorsTouched)) drawScene();
  // The 2D overlays depend only on the camera, the viewport and the theme: skip them on frames that
  // re-render for other reasons (selection, colours, visibility).
  const cameraMoved = overlayNeedsRedraw();
  if (cameraMoved) {
    drawScaleOverlay();
    drawAttitudeOverlay();
  }
  app.updateScreenOverlays(cameraMoved);
  for (let index = 0; index < overlayHooks.length; index += 1) overlayHooks[index].run(cameraMoved);
  app.drawSelectedPinAnnotation();
  S.extensionHooks.afterRender(); // extension-host hook: labels re-placed only when the camera moved
  S.lastRenderMs = performance.now() - startedAt;
  S.renderSerial += 1;
  const tailAt = performance.now();
  app.updatePerformanceInfo();
  const stateAt = performance.now();
  app.updatePublicState();
  S.frameTail = { perfInfoMs: stateAt - tailAt, publicStateMs: performance.now() - stateAt };
  if (controls.autoRotate) requestRender();
}
S.frameTail = { perfInfoMs: 0, publicStateMs: 0 };

const overlayCameraKey = new Float64Array(34);
let overlayThemeKey = '';
function overlayNeedsRedraw() {
  camera.updateMatrixWorld();
  const world = camera.matrixWorld.elements;
  const projection = camera.projectionMatrix.elements;
  let changed = S.overlayDirty;
  for (let index = 0; index < 16; index += 1) {
    if (overlayCameraKey[index] !== world[index]) { overlayCameraKey[index] = world[index]; changed = true; }
    if (overlayCameraKey[16 + index] !== projection[index]) { overlayCameraKey[16 + index] = projection[index]; changed = true; }
  }
  if (overlayCameraKey[32] !== S.viewportWidth || overlayCameraKey[33] !== S.viewportHeight) {
    overlayCameraKey[32] = S.viewportWidth; overlayCameraKey[33] = S.viewportHeight; changed = true;
  }
  const themeKey = `${themeSelect?.value || ''}|${Boolean(S.currentBounds)}`;
  if (themeKey !== overlayThemeKey) { overlayThemeKey = themeKey; changed = true; }
  S.overlayDirty = false;
  return changed;
}
function measureViewport() {
  S.viewportWidth = Math.max(1, viewport?.clientWidth || window.innerWidth);
  S.viewportHeight = Math.max(1, viewport?.clientHeight || window.innerHeight);
}

export function resizeRenderer() {
  if (S.currentData) for (const hook of prepareHooks) hook.run(); // e.g. re-size the outline target in idle time
  measureViewport();
  const width = S.viewportWidth;
  const height = S.viewportHeight;
  renderer.setPixelRatio(qualityPixelRatio());
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  resizeOverlayCanvases();
  requestRender();
}

function resizeOverlayCanvases() {
  S.viewportRectCache = null;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  measureViewport();
  S.overlayDirty = true;
  const width = S.viewportWidth;
  const height = S.viewportHeight;
  axisOverlay.width = Math.floor(width * ratio);
  axisOverlay.height = Math.floor(height * ratio);
  axisOverlay.style.width = `${width}px`;
  axisOverlay.style.height = `${height}px`;
  axisContext.setTransform(ratio, 0, 0, ratio, 0, 0);
  if (!attitudeCanvas || !attitudeContext) return;
  const size = Math.round(attitudeCanvas.getBoundingClientRect().width || 146);
  S.attitudeSize = size;
  attitudeCanvas.width = Math.floor(size * ratio);
  attitudeCanvas.height = Math.floor(size * ratio);
  attitudeContext.setTransform(ratio, 0, 0, ratio, 0, 0);
}
