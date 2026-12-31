// Camera framing, flights, view presets and history.
import * as THREE from '../../vendor/three.module.min.js';
import { S } from './state.js';
import { viewHistory } from './state.js';
import { byId, demoMode } from './dom.js';
import { boxCenter, boxSize, niceStep, prefersReducedMotion } from './util.js';
import { camera } from './scene-graph.js';
import { layerBaseY, layerVisualHeight, stackHeight, verticalUnit, worldX, worldZ } from './layers.js';
import { controls } from './controls.js';
import { beginFastMode, endFastModeSoon } from './motion.js';
import { requestRender } from './render-loop.js';

export function rememberView() {
  if (!S.currentBounds) return;
  viewHistory.push({ position: camera.position.clone(), target: controls.target.clone() });
  if (viewHistory.length > 20) viewHistory.shift();
  if (byId('backViewBtn')) byId('backViewBtn').disabled = false;
}

export function cancelCameraFlight() {
  if (S.flightFrame == null) return;
  cancelAnimationFrame(S.flightFrame);
  S.flightFrame = null;
  S.lastPublicStateAt = 0;
  endFastModeSoon(0);
}

export function restorePreviousView() {
  cancelCameraFlight();
  const previous = viewHistory.pop();
  if (!previous) return;
  camera.position.copy(previous.position);
  controls.target.copy(previous.target);
  controls.syncFromCamera();
  controls.update();
  if (byId('backViewBtn')) byId('backViewBtn').disabled = !viewHistory.length;
  requestRender();
}

// The `cameraFlight` view option: off = the camera jumps, so that the next picture is already the new view.
let flightsOn = true;
export function setCameraFlights(enabled) { flightsOn = enabled; }

/** How far above its layer the marker of a pin floats, in world units. */
export const pinMarkerGap = () => Math.max(verticalUnit() * 0.06, 0.03);

// `animate`: false = jump, true = fly if the viewer does, 'always' = fly.
export function focusLayoutBBox(bbox, options = {}) {
  if (!bbox || !S.currentBounds) return;
  cancelCameraFlight();
  if (options.remember !== false) rememberView();
  const center = boxCenter(bbox), size = boxSize(bbox);
  // A pin is looked at where its marker is, on top of its layer: how thick the layer is drawn does not matter.
  const radius = options.pinLayer ? Math.max(Math.hypot(size.x, size.y) / 2, pinMarkerGap() * 1.6, S.currentBounds.radius * 0.07, 0.001)
    : Math.max(Math.hypot(size.x, size.y, stackHeight()) / 2, S.currentBounds.radius * 0.001, 0.001);
  const targetY = Number.isFinite(options.targetY) ? options.targetY : options.pinLayer ? layerBaseY(options.pinLayer) + layerVisualHeight(options.pinLayer) + pinMarkerGap() / 2 : stackHeight() * 0.5;
  const target = new THREE.Vector3(worldX(center.x), targetY, worldZ(center.y));
  const halfVertical = THREE.MathUtils.degToRad(camera.fov / 2);
  const halfHorizontal = Math.atan(Math.tan(halfVertical) * Math.max(camera.aspect, 0.01));
  const distance = radius / Math.sin(Math.min(halfVertical, halfHorizontal)) * 1.08;
  const direction = camera.position.clone().sub(controls.target);
  if (direction.lengthSq() < 0.000001) direction.set(1, 0.72, 1);
  direction.normalize();
  const finalDistance = Math.max(distance, radius * 1.2);
  if (options.animate && !prefersReducedMotion() && (options.animate === 'always' || flightsOn)) {
    flyCamera(target, finalDistance, direction);
    return;
  }
  controls.target.copy(target);
  controls.distance = finalDistance;
  camera.position.copy(direction.multiplyScalar(controls.distance).add(target));
  controls.syncFromCamera(); controls.update(); requestRender();
}
function flyCamera(target, distance, direction, durationMs = 520) {
  if (S.flightFrame != null) cancelAnimationFrame(S.flightFrame);
  const fromTarget = controls.target.clone();
  const fromDistance = controls.distance;
  const toTarget = target.clone();
  const startedAt = performance.now();
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const step = () => {
    const t = Math.min(1, (performance.now() - startedAt) / durationMs);
    const k = ease(t);
    controls.target.lerpVectors(fromTarget, toTarget, k);
    controls.distance = fromDistance * Math.pow(distance / fromDistance, k);
    camera.position.copy(direction.clone().multiplyScalar(controls.distance).add(controls.target));
    controls.syncFromCamera(); controls.update();
    if (t < 1) {
      beginFastMode();
      requestRender();
      S.flightFrame = requestAnimationFrame(step);
    } else {
      S.flightFrame = null;
      endFastModeSoon(60);
      requestRender();
    }
  };
  // The preview starts now: a frame that is already waiting would draw the old view in full first.
  beginFastMode();
  S.flightFrame = requestAnimationFrame(step);
}

export function fitCamera(remember = false) {
  if (!S.currentBounds) return;
  cancelCameraFlight();
  if (remember) rememberView();
  focusLayoutBBox({ min: [S.currentBounds.minX, S.currentBounds.minY], max: [S.currentBounds.maxX, S.currentBounds.maxY] }, { remember: false });
  const distance = controls.distance * (demoMode ? 0.88 : 1.08);
  controls.distance = distance;
  controls.theta = Math.PI / 4.2;
  controls.phi = Math.PI / 3.25;
  controls.target.y = stackHeight() * 0.34;
  controls.update();
  S.baseCamera = { position: camera.position.clone(), target: controls.target.clone() };
  requestRender();
}

export function resetCamera() {
  cancelCameraFlight();
  rememberView();
  if (!S.baseCamera) return fitCamera();
  camera.position.copy(S.baseCamera.position);
  controls.target.copy(S.baseCamera.target);
  controls.syncFromCamera();
  controls.update();
  requestRender();
}

export function setViewPreset(preset) {
  if (!S.currentBounds) return;
  cancelCameraFlight();
  rememberView();
  const target = controls.target.clone();
  const distance = Math.max(controls.distance, S.currentBounds.radius * 0.8);
  if (preset === 'top') {
    camera.position.set(target.x, target.y + distance, target.z + 0.001);
  } else if (preset === 'side') {
    camera.position.set(target.x + distance, target.y + stackHeight() * 0.08, target.z);
  } else {
    camera.position.set(target.x + distance * 0.72, target.y + distance * 0.54, target.z + distance * 0.72);
  }
  camera.lookAt(target);
  controls.syncFromCamera();
  controls.update();
  requestRender();
}

export function panAlongAxis(axis, sign, fast) {
  cancelCameraFlight();
  if (!S.currentBounds) return;
  const step = niceStep(S.currentBounds.radius / 24) * (fast ? 4 : 1);
  const delta = new THREE.Vector3(
    axis === 'x' ? sign * step : 0,
    axis === 'y' ? sign * Math.max(verticalUnit(), stackHeight() / 20) : 0,
    axis === 'z' ? sign * step : 0,
  );
  camera.position.add(delta);
  controls.target.add(delta);
  controls.update();
  requestRender();
}
