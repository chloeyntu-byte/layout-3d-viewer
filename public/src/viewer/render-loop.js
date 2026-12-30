// On-demand rendering, pixel ratio, viewport size and the frame callback.
import { S, app } from './state.js';
import { attitudeCanvas, axisOverlay, qualitySelect, themeSelect, viewport } from './dom.js';
import { renderer } from './renderer.js';
import { camera, gridRoot, instanceRoot, layoutRoot, pinRoot, scene } from './scene-graph.js';
import { fadeUniforms } from './shader-state.js';
import { stackHeight } from './layers.js';
import { controls } from './controls.js';
import { beginFastMode, endFastModeSoon } from './motion.js';
import { attitudeContext, axisContext, drawAttitudeOverlay, drawScaleOverlay } from './overlays-2d.js';
import { styledInFront, uploadPendingColors } from './colors.js';
import { tasks } from '../task-area.js';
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
// overlay groups or screen labels, 'colors' = only record colours, { boxes } = only what is in these world
// boxes. Any other call may have changed the whole picture, so a cached still frame (options/base-cache.js) is not reused.
export function requestRender(scope) {
  if (scope === 'colors') S.frameColors = true;
  else if (scope?.boxes) for (const box of scope.boxes) S.frameBoxes.push(box);
  else if (scope !== 'overlay') S.frameBase = true;
  S.pickCache = null; // anything that re-renders may change what is under the cursor
  if (S.renderPending) return;
  S.renderPending = true;
  requestAnimationFrame(renderFrame);
}

/** Overlay groups that metal hides even while styled shapes are drawn in front of it (`group.userData.xray = false`). */
export function coveredOverlays() {
  return scene.children.filter((child) => child.userData.extensionRoot === true)
    .flatMap((root) => root.children.filter((group) => group.visible && group.userData.xray === false && group.children.length));
}

// The layout, then its styled shapes over it with a fresh depth buffer, then everything else.
function drawInFront() {
  const covered = coveredOverlays();
  const others = scene.children.filter((child) => child !== layoutRoot && child !== gridRoot && !child.isLight && !child.isCamera);
  const early = others.flatMap((child) => (child.userData.extensionRoot === true ? child.children.filter((group) => !covered.includes(group)) : [child]));
  const draw = (hidden) => {
    const shown = hidden.filter((object) => object.visible);
    for (const object of shown) object.visible = false;
    try { renderer.render(scene, camera); } finally { for (const object of shown) object.visible = true; }
  };
  const { autoClear } = renderer;
  draw([...early, pinRoot]);
  renderer.clearDepth();
  renderer.autoClear = false;
  fadeUniforms.onlyStyled.value = 1;
  try { draw([...others, gridRoot, pinRoot, instanceRoot]); } finally { fadeUniforms.onlyStyled.value = 0; }
  scene.add(pinRoot); // pins live under the layout root
  try { draw([layoutRoot, gridRoot, ...covered]); } finally { layoutRoot.add(pinRoot); renderer.autoClear = autoClear; }
}

function drawScene() {
  for (let index = 0; index < preHooks.length; index += 1) preHooks[index].run();
  uploadPendingColors();
  if (styledInFront()) drawInFront(); else renderer.render(scene, camera);
  S.lastRenderCalls = renderer.info.render.calls;
  S.lastRenderTriangles = renderer.info.render.triangles;
  // Extra passes of enabled view options (section ghost, selection outline); none when they are off.
  for (let index = 0; index < sceneHooks.length; index += 1) sceneHooks[index].run();
}

// ---- when a picture is on screen -------------------------------------------------------------------------
// Without a GPU the drawing itself happens after render() has returned and may take seconds.
const SLOW_FRAME_MS = 900;
let announced = false; // the row that says so has been painted
function drawnNow() {
  const gl = renderer.getContext();
  const sync = typeof gl.fenceSync === 'function' ? gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) : null;
  if (!sync) return new Promise((resolve) => requestAnimationFrame(resolve));
  gl.flush();
  return new Promise((resolve) => {
    const look = () => {
      const state = gl.isContextLost() ? gl.WAIT_FAILED : gl.clientWaitSync(sync, 0, 0);
      if (state === gl.TIMEOUT_EXPIRED) setTimeout(look, 30); else { gl.deleteSync(sync); resolve(); }
    };
    setTimeout(look, 0);
  });
}
/** Resolves when everything asked for until now is drawn. */
S.frameDrawn = async () => {
  while (S.renderPending) await new Promise((resolve) => setTimeout(resolve, 16));
  await drawnNow();
};

// Drawing all of the layout again took long last time: say so and let the browser show it, then draw.
function announceSlowFrame() {
  if (announced || !S.frameBase || S.fullFrameMs < SLOW_FRAME_MS || S.fastMode || controls.autoRotate || S.layerAdjusting || !S.currentData || S.layoutBuilding || S.pendingLoadKey) return false;
  if (tasks.records().some((task) => task.endedAt === null && task.stage === 'draw')) return false; // somebody says so already
  announced = true;
  tasks.start({ id: 'draw', title: 'Drawing the layout' }).paint().then(() => requestAnimationFrame(renderFrame));
  return true;
}
function timeFullFrame(startedAt) {
  const whole = !S.fastMode && S.currentData && (S.lastFrame ? S.lastFrame.path === 'base' || S.lastFrame.path === 'direct' : S.frameWasBase);
  if (!whole && !announced) return;
  const mine = announced;
  announced = false;
  drawnNow().then(() => {
    if (whole) S.fullFrameMs = performance.now() - startedAt;
    if (mine) { tasks.finish('viewer/draw'); }
  });
}

function renderFrame() {
  if (announceSlowFrame()) return; // stays pending; continues when the row is on screen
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
  const baseDirty = S.frameBase, colorsTouched = S.frameColors, boxes = S.frameBoxes;
  S.frameWasBase = S.frameBase;
  S.frameBase = S.frameColors = false;
  S.frameBoxes = [];
  if (!mainPass.run || !mainPass.run(baseDirty, colorsTouched, boxes)) drawScene();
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
  timeFullFrame(startedAt);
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

let sized = false;
export function resizeRenderer() {
  if (S.currentData) for (const hook of prepareHooks) hook.run(); // e.g. re-size the outline target in idle time
  const before = [S.viewportWidth, S.viewportHeight];
  measureViewport();
  const width = S.viewportWidth;
  const height = S.viewportHeight;
  // Panels that open or refill report a size without changing it; resizing would clear the canvas.
  if (sized && before[0] === width && before[1] === height && Math.abs(renderer.getPixelRatio() - qualityPixelRatio()) < 0.01) return;
  sized = true;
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
