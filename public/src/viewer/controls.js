// Orbit/pan/zoom controller and navigation presets.
import * as THREE from '../../vendor/three.module.min.js';
import { S, app } from './state.js';
import { on } from './option-registry.js';
import { canvas, demoMode, invertOrbitXToggle, invertOrbitYToggle, invertPanToggle, invertWheelToggle, navigationModeSelect, navigationSummary } from './dom.js';
import { clamp } from './util.js';
import { camera } from './scene-graph.js';

const NAVIGATION_SETTINGS_KEY = 'vl3d.navigation.v2';
const NAVIGATION_PRESETS = {
  natural: {
    mode: 'natural',
    invertOrbitX: true,
    invertOrbitY: true,
    invertPan: false,
    invertWheel: false,
  },
  cad: {
    mode: 'cad',
    invertOrbitX: false,
    invertOrbitY: false,
    invertPan: false,
    invertWheel: false,
  },
};
S.navigationSettings = readNavigationSettings();

function readNavigationSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(NAVIGATION_SETTINGS_KEY) || 'null');
    const mode = saved?.mode === 'cad' ? 'cad' : 'natural';
    const preset = NAVIGATION_PRESETS[mode];
    return {
      mode,
      invertOrbitX: typeof saved?.invertOrbitX === 'boolean' ? saved.invertOrbitX : preset.invertOrbitX,
      invertOrbitY: typeof saved?.invertOrbitY === 'boolean' ? saved.invertOrbitY : preset.invertOrbitY,
      invertPan: typeof saved?.invertPan === 'boolean' ? saved.invertPan : preset.invertPan,
      invertWheel: typeof saved?.invertWheel === 'boolean' ? saved.invertWheel : preset.invertWheel,
    };
  } catch {
    return { ...NAVIGATION_PRESETS.natural };
  }
}

function persistNavigationSettings() {
  try {
    localStorage.setItem(NAVIGATION_SETTINGS_KEY, JSON.stringify(S.navigationSettings));
  } catch {}
}

export function syncNavigationControls() {
  if (navigationModeSelect) navigationModeSelect.value = S.navigationSettings.mode;
  if (invertOrbitXToggle) invertOrbitXToggle.checked = S.navigationSettings.invertOrbitX;
  if (invertOrbitYToggle) invertOrbitYToggle.checked = S.navigationSettings.invertOrbitY;
  if (invertPanToggle) invertPanToggle.checked = S.navigationSettings.invertPan;
  if (invertWheelToggle) invertWheelToggle.checked = S.navigationSettings.invertWheel;
  if (navigationSummary) navigationSummary.textContent = S.navigationSettings.mode === 'cad' ? 'CAD' : 'Natural';
}

export function applyNavigationPreset(mode) {
  S.navigationSettings = { ...(NAVIGATION_PRESETS[mode] || NAVIGATION_PRESETS.natural) };
  syncNavigationControls();
  persistNavigationSettings();
  app.updatePublicState();
}

export function applyNavigationOverrides() {
  S.navigationSettings = {
    mode: navigationModeSelect?.value === 'cad' ? 'cad' : 'natural',
    invertOrbitX: invertOrbitXToggle?.checked === true,
    invertOrbitY: invertOrbitYToggle?.checked === true,
    invertPan: invertPanToggle?.checked === true,
    invertWheel: invertWheelToggle?.checked === true,
  };
  syncNavigationControls();
  persistNavigationSettings();
  app.updatePublicState();
}

class SimpleOrbitControls {
  constructor(object, domElement) {
    this.object = object;
    this.domElement = domElement;
    this.target = new THREE.Vector3();
    this.distance = 80;
    this.theta = Math.PI / 4;
    this.phi = Math.PI / 3;
    this.drag = null;
    this.inputFrame = null;
    this.pendingOrbitX = 0;
    this.pendingOrbitY = 0;
    this.pendingPanX = 0;
    this.pendingPanY = 0;
    this.pendingZoomLog = 0;
    this.restoreAfterFrame = false;
    this.autoRotate = demoMode;
    this.autoRotateSpeed = 0.65;
    domElement.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    domElement.addEventListener('wheel', (event) => this.onWheel(event), { passive: false });
    domElement.addEventListener('contextmenu', (event) => event.preventDefault());
    window.addEventListener('pointermove', (event) => this.onPointerMove(event));
    window.addEventListener('pointerup', (event) => this.onPointerUp(event));
    window.addEventListener('pointercancel', (event) => this.onPointerCancel(event));
  }

  syncFromCamera() {
    const offset = this.object.position.clone().sub(this.target);
    this.distance = Math.max(0.001, offset.length());
    const spherical = new THREE.Spherical().setFromVector3(offset);
    this.theta = spherical.theta;
    this.phi = spherical.phi;
  }

  onPointerDown(event) {
    app.cancelCameraFlight();
    if (event.button !== 0 && event.button !== 2) return;
    if (this.drag) return;
    event.preventDefault();
    this.autoRotate = false;
    this.drag = {
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      button: event.button,
      pan: event.button === 2 || event.shiftKey,
      pointerId: event.pointerId,
    };
    this.domElement.setPointerCapture?.(event.pointerId);
  }

  onPointerMove(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    let deltaX = event.clientX - this.drag.x;
    let deltaY = event.clientY - this.drag.y;
    const dragThreshold = event.pointerType === 'touch' ? 6 : 2;
    if (!this.drag.moved && Math.hypot(
      event.clientX - this.drag.startX,
      event.clientY - this.drag.startY,
    ) > dragThreshold) {
      this.drag.moved = true;
      deltaX = event.clientX - this.drag.startX;
      deltaY = event.clientY - this.drag.startY;
    }
    if (!this.drag.moved) return;
    this.drag.x = event.clientX;
    this.drag.y = event.clientY;
    if (this.drag.pan) {
      this.pendingPanX += deltaX;
      this.pendingPanY += deltaY;
    } else {
      this.pendingOrbitX += deltaX;
      this.pendingOrbitY += deltaY;
    }
    this.scheduleInputFrame();
  }

  onPointerUp(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    this.domElement.releasePointerCapture?.(this.drag.pointerId);
    const moved = this.drag.moved;
    const pickPin = !moved && !this.drag.pan;
    const rightClick = !moved && this.drag.button === 2;
    this.drag = null;
    if (moved) this.finishInteraction();
    else if (pickPin && S.pointerTool) S.pointerTool(event); // an active tool (section Measure) takes plain clicks
    else if (pickPin) { const pin = app.hitTestPin(event.clientX, event.clientY); if (pin && !event.altKey) app.selectPin(pin); else app.handleCanvasClick(event); S.extensionHooks.pick(event, pin); }
    else {
      if (rightClick && on.contextMenu) { const hit = app.visiblePickAt(event.clientX, event.clientY); if (hit) app.openContextMenu(event.clientX, event.clientY, hit); }
      S.extensionHooks.pick(event, null); // extension-host hook: 'pick' (raycasts only when an extension listens)
    }
  }

  onPointerCancel(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    const moved = this.drag.moved;
    this.domElement.releasePointerCapture?.(this.drag.pointerId);
    this.drag = null;
    if (moved) this.finishInteraction();
  }

  onWheel(event) {
    app.cancelCameraFlight();
    event.preventDefault();
    this.autoRotate = false;
    const unit = event.deltaMode === 1 ? 16 : (event.deltaMode === 2 ? window.innerHeight : 1);
    const direction = S.navigationSettings.invertWheel ? -1 : 1;
    this.pendingZoomLog += clamp(event.deltaY * unit, -240, 240) * 0.001 * direction;
    this.restoreAfterFrame = true;
    this.scheduleInputFrame();
  }

  scheduleInputFrame() {
    if (this.inputFrame != null) return;
    this.inputFrame = requestAnimationFrame(() => this.flushInputFrame());
  }

  flushInputFrame() {
    this.inputFrame = null;
    const orbitX = this.pendingOrbitX;
    const orbitY = this.pendingOrbitY;
    const panX = this.pendingPanX;
    const panY = this.pendingPanY;
    const zoomLog = this.pendingZoomLog;
    const restore = this.restoreAfterFrame;
    this.pendingOrbitX = 0;
    this.pendingOrbitY = 0;
    this.pendingPanX = 0;
    this.pendingPanY = 0;
    this.pendingZoomLog = 0;
    this.restoreAfterFrame = false;
    if (!orbitX && !orbitY && !panX && !panY && !zoomLog) return;
    const orbitXDirection = S.navigationSettings.invertOrbitX ? -1 : 1;
    const orbitYDirection = S.navigationSettings.invertOrbitY ? 1 : -1;
    this.theta += orbitX * 0.006 * orbitXDirection;
    this.phi = clamp(this.phi + orbitY * 0.006 * orbitYDirection, 0.002, Math.PI - 0.002);
    if (panX || panY) {
      const scale = this.distance * 0.0018;
      const panDirection = S.navigationSettings.invertPan ? -1 : 1;
      const right = new THREE.Vector3().setFromMatrixColumn(this.object.matrix, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(this.object.matrix, 1);
      this.target.addScaledVector(right, -panX * scale * panDirection);
      this.target.addScaledVector(up, panY * scale * panDirection);
    }
    if (zoomLog) this.distance = clamp(this.distance * Math.exp(zoomLog), 0.01, 100000);
    this.update();
    app.beginFastMode();
    app.requestRender();
    if (restore && !this.drag) app.endFastModeSoon(180);
  }

  finishInteraction() {
    if (this.inputFrame != null) {
      this.restoreAfterFrame = true;
      return;
    }
    app.endFastModeSoon(180);
  }

  isInteracting() {
    return Boolean(this.drag || this.inputFrame != null);
  }

  update() {
    const spherical = new THREE.Spherical(this.distance, this.phi, this.theta);
    this.object.position.copy(new THREE.Vector3().setFromSpherical(spherical).add(this.target));
    this.object.lookAt(this.target);
    app.updateCameraClipping();
  }
}

export const controls = new SimpleOrbitControls(camera, canvas);
