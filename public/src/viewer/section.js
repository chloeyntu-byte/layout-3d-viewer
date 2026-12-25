// Section plane core: plane, ghost pass, cap, handle and controls. The view options `section`,
// `sectionGhost` and `sectionCap` (options/section.js) make it available and tune it.
import * as THREE from '../../vendor/three.module.min.js';
import { mergeBBoxes } from '../model.js';
import { onScreen } from '../label-layout.js';
import { fractionFromOffset, longestRun, normalFromAngle, offsetFromFraction, offsetRange, offsetThrough, sectionSegment } from '../section-math.js';
import { S } from './state.js';
import { byId, canvas, pickInfo, themeSelect } from './dom.js';
import { clamp, fmt } from './util.js';
import { styleSpec } from './theme.js';
import { renderer } from './renderer.js';
import { camera, instanceRoot, layoutRoot, pinRoot, scene } from './scene-graph.js';
import { stackHeight, worldX, worldZ } from './layers.js';
import { NO_PLANES, fadeUniforms, sectionGhostPlane, sectionPlane, sectionState, sectionUniforms } from './shader-state.js';
import { clearGroup, patchFade } from './materials.js';
import { updateMaterialState } from './colors.js';
import { requestRender } from './render-loop.js';
import { cancelCameraFlight } from './camera.js';
import { selectedNetShapes } from './selection.js';
import { updatePublicState } from './public-state.js';
import { projectToViewport } from './screen-overlays.js';
import { addHook, on, removeHook, sceneHooks } from './option-registry.js';

// A drag handle on top of the section plane (pointer drag, or arrow keys when focused).
function sectionHandleAnchor() {
  if (!sectionState.enabled || !S.currentBounds) return null;
  const segment = sectionSegment(sectionBounds(), sectionState.angleDeg, sectionOffset());
  if (!segment) return null;
  const [[x0, y0], [x1, y1]] = segment;
  return new THREE.Vector3(worldX((x0 + x1) / 2), stackHeight() * 1.04, worldZ((y0 + y1) / 2));
}

export function placeSectionHandle(viewportSize) {
  const handle = byId('sectionHandle');
  if (!handle) return;
  const anchor = sectionHandleAnchor();
  const point = anchor ? projectToViewport(anchor) : null;
  handle.hidden = !point || !onScreen(point, viewportSize, 0);
  if (point) handle.style.transform = `translate(${Math.round(point.x)}px, ${Math.round(point.y)}px)`;
}

export function bindSectionHandle(signal) {
  const handle = byId('sectionHandle');
  if (!handle) return;
  let dragging = null;
  let frame = null;
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const raycaster = new THREE.Raycaster();
  const hit = new THREE.Vector3();
  const apply = (event) => {
    const rect = canvas.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1), camera);
    ground.constant = -dragging.height;
    if (!raycaster.ray.intersectPlane(ground, hit)) return;
    const x = hit.x + S.currentBounds.centerX;
    const y = S.currentBounds.centerY - hit.z;
    const range = offsetRange(sectionBounds(), sectionState.angleDeg);
    setSection({ offset: clamp(offsetThrough(x, y, sectionState.angleDeg), range.min, range.max) }, { quiet: true });
  };
  handle.addEventListener('pointerdown', (event) => {
    if (!sectionState.enabled || !S.currentBounds) return;
    event.preventDefault();
    event.stopPropagation();
    cancelCameraFlight();
    dragging = { height: sectionHandleAnchor()?.y ?? stackHeight() };
    handle.setPointerCapture?.(event.pointerId);
  }, { signal });
  handle.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const latest = event;
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = null; if (dragging) apply(latest); });
  }, { signal });
  const end = (event) => {
    if (!dragging) return;
    dragging = null;
    handle.releasePointerCapture?.(event.pointerId);
    S.extensionHooks.viewChanged(); // extension-host hook: section moved
  };
  handle.addEventListener('pointerup', end, { signal });
  handle.addEventListener('pointercancel', end, { signal });
  handle.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') { nudgeSection(-1, event.shiftKey); event.preventDefault(); }
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') { nudgeSection(1, event.shiftKey); event.preventDefault(); }
  }, { signal });
}
// The plane's outline/fill objects live in their own group, created with the first cut.
let sectionRoot = null;
function ensureSectionRoot() {
  if (!sectionRoot) { sectionRoot = new THREE.Group(); sectionRoot.name = 'vl3d-section'; scene.add(sectionRoot); }
  return sectionRoot;
}
export function clearSectionOutline() { if (sectionRoot) clearGroup(sectionRoot); }
let sectionGhostMaterial = null;

// The ghost pass is a scene hook only while a cut with ghost is active.
export function syncSectionHooks() {
  if (sectionState.enabled && sectionState.ghost && on.section) addHook(sceneHooks, 'section-ghost', 10, renderSectionGhost);
  else removeHook(sceneHooks, 'section-ghost');
}

/** Releases every object the section feature created (the view option turned off). */
export function releaseSection() {
  if (sectionState.enabled) setSection({ enabled: false }, { quiet: true });
  removeHook(sceneHooks, 'section-ghost');
  if (sectionRoot) { clearGroup(sectionRoot); scene.remove(sectionRoot); sectionRoot = null; }
  sectionGhostMaterial?.dispose();
  sectionGhostMaterial = null;
  const handle = byId('sectionHandle');
  if (handle) handle.hidden = true;
}

function sectionBounds() {
  return S.currentBounds ? { minX: S.currentBounds.minX, minY: S.currentBounds.minY, maxX: S.currentBounds.maxX, maxY: S.currentBounds.maxY } : null;
}

export function sectionOffset() {
  const bounds = sectionBounds();
  if (!bounds) return 0;
  if (sectionState.offset == null) sectionState.offset = offsetFromFraction(bounds, sectionState.angleDeg, sectionState.fraction);
  return sectionState.offset;
}

function updateSectionPlane() {
  if (!S.currentBounds) return;
  const [nx, ny] = normalFromAngle(sectionState.angleDeg);
  const offset = sectionOffset();
  // Layout (nx, ny)·(x, y) >= offset  ->  world normal (nx, 0, -ny), constant nx*cx + ny*cy - offset.
  const sign = sectionState.flip ? -1 : 1;
  sectionPlane.normal.set(nx * sign, 0, -ny * sign);
  sectionPlane.constant = (nx * S.currentBounds.centerX + ny * S.currentBounds.centerY - offset) * sign;
  sectionGhostPlane.copy(sectionPlane).negate();
}

export function sectionHidesPoint(worldPoint) {
  return Boolean(sectionState.enabled && S.currentBounds && worldPoint && sectionPlane.distanceToPoint(worldPoint) < -1e-6);
}

function applySectionToMaterials() {
  const planes = sectionState.enabled && S.currentBounds ? [sectionPlane] : NO_PLANES;
  renderer.localClippingEnabled = planes.length > 0;
  sectionUniforms.capStrength.value = planes.length && on.sectionCap ? 1 : 0;
  for (const material of S.surfaceMaterials) {
    if (material.clippingPlanes !== planes) { material.clippingPlanes = planes; material.needsUpdate = true; }
  }
  for (const edgeObject of S.edgeObjects) {
    const material = edgeObject.material;
    if (material && material.clippingPlanes !== planes) { material.clippingPlanes = planes; material.clipping = true; material.needsUpdate = true; }
  }
  updateMaterialState();
}

export function rebuildSectionOutline() {
  clearSectionOutline();
  if (!sectionState.enabled || !S.currentBounds) return;
  ensureSectionRoot();
  const segment = sectionSegment(sectionBounds(), sectionState.angleDeg, sectionOffset());
  if (!segment) return;
  const top = stackHeight() * 1.04;
  const bottom = Math.min(-0.02, -stackHeight() * 0.02);
  const [[x0, y0], [x1, y1]] = segment;
  const corners = [[x0, y0, bottom], [x1, y1, bottom], [x1, y1, top], [x0, y0, top]]
    .map(([x, y, h]) => new THREE.Vector3(worldX(x), h, worldZ(y)));
  const outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(corners),
    new THREE.LineBasicMaterial({ color: styleSpec().moduleFrame, transparent: true, opacity: 0.9, depthTest: true, toneMapped: false }));
  outline.renderOrder = 996;
  const fillGeometry = new THREE.BufferGeometry().setFromPoints([corners[0], corners[1], corners[2], corners[0], corners[2], corners[3]]);
  fillGeometry.computeVertexNormals();
  const fill = new THREE.Mesh(fillGeometry, new THREE.MeshBasicMaterial({ color: styleSpec().moduleFrame, transparent: true, opacity: 0.05, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
  fill.renderOrder = 995;
  outline.userData.section = fill.userData.section = true;
  sectionRoot.add(fill, outline);
}

export function syncSectionControls() {
  const toggle = byId('sectionToggle');
  if (toggle) toggle.checked = sectionState.enabled;
  byId('sectionBtn')?.setAttribute('aria-pressed', String(sectionState.enabled));
  const angle = byId('sectionAngle');
  if (angle) angle.value = String(Math.round(sectionState.angleDeg));
  const angleValue = byId('sectionAngleValue');
  if (angleValue) angleValue.textContent = `${Math.round(sectionState.angleDeg)}°`;
  const position = byId('sectionPosition');
  const bounds = sectionBounds();
  if (position && bounds) position.value = String(Math.round(1000 * fractionFromOffset(bounds, sectionState.angleDeg, sectionOffset())));
  const positionValue = byId('sectionPositionValue');
  if (positionValue && bounds) {
    const [nx, ny] = normalFromAngle(sectionState.angleDeg);
    const axis = Math.abs(nx) > 0.999 ? 'x' : Math.abs(ny) > 0.999 ? 'y' : 'd';
    positionValue.textContent = `${axis} = ${fmt(sectionOffset() * (axis === 'y' ? Math.sign(ny) : axis === 'x' ? Math.sign(nx) : 1))} um`;
  }
  const ghost = byId('sectionGhost');
  if (ghost) ghost.checked = sectionState.ghost;
  for (const element of document.querySelectorAll('[data-section-control]')) element.disabled = !sectionState.enabled || !S.currentData;
  if (byId('sectionAutoBtn')) byId('sectionAutoBtn').disabled = !S.currentData || !(S.selectedNetKeys.size || S.selectedPhysicalShapeIndices.size || S.selectedRenderRecord || S.selectedHierarchyPaths.size);
}

// Called after every change of the cut (view options that follow it, e.g. the section ruler).
export const sectionListeners = new Set();

export function setSection(patch = {}, { quiet = false } = {}) {
  if (patch.enabled && !on.section) return; // the section view option is off: no cut
  const angleChanged = patch.angleDeg != null && patch.angleDeg !== sectionState.angleDeg;
  Object.assign(sectionState, patch);
  if (angleChanged && patch.offset == null && patch.fraction == null) sectionState.offset = null;
  if (patch.fraction != null && patch.offset == null) sectionState.offset = null;
  updateSectionPlane();
  applySectionToMaterials();
  rebuildSectionOutline();
  syncSectionHooks();
  syncSectionControls();
  S.screenOverlayDirty = true;
  for (const listener of sectionListeners) listener();
  if (!quiet) S.extensionHooks.viewChanged(); // extension-host hook: overlays may depend on the cut
  requestRender();
  updatePublicState();
}

export function placeSectionAt(worldPoint, record) {
  const run = record ? longestRun([record.shape || record.source || { bbox: record.bbox }]) : null;
  const point = worldPoint ? { x: worldPoint.x + S.currentBounds.centerX, y: S.currentBounds.centerY - worldPoint.z }
    : run ? { x: run.center[0], y: run.center[1] } : null;
  if (!point) return;
  const angleDeg = run ? run.angleDeg : sectionState.angleDeg;
  setSection({ enabled: true, angleDeg, offset: offsetThrough(point.x, point.y, angleDeg) });
}

// Along the selected net: through the middle of its longest straight run, cutting straight across it.
export function autoPlaceSection() {
  if (!S.currentData) return;
  let shapes = selectedNetShapes();
  if (!shapes.length && S.selectedRenderRecord) shapes = [S.selectedRenderRecord.shape || S.selectedRenderRecord.source || { bbox: S.selectedRenderRecord.bbox }];
  if (!shapes.length && S.selectedHierarchyPaths.size && S.currentIndex) {
    const bbox = mergeBBoxes([...S.selectedHierarchyPaths].map((path) => S.currentIndex.instancesByPath.get(path)).filter(Boolean));
    if (bbox) shapes = [{ bbox }];
  }
  const run = longestRun(shapes.length > 20000 ? shapes.slice(0, 20000) : shapes);
  if (!run) { pickInfo.textContent = 'Select a net, shape or module to place the section along it'; return; }
  setSection({ enabled: true, angleDeg: run.angleDeg, offset: offsetThrough(run.center[0], run.center[1], run.angleDeg) });
  pickInfo.textContent = `Section across the longest run (${fmt(run.length)} um at ${Math.round(run.angleDeg)}°) through ${fmt(run.center[0])}, ${fmt(run.center[1])}`;
}

function renderSectionGhost() {
  if (!sectionState.enabled || !sectionState.ghost || S.fastMode || !S.currentData) return;
  if (!sectionGhostMaterial) {
    sectionGhostMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.08, depthWrite: false, side: THREE.FrontSide, toneMapped: false });
    sectionGhostMaterial.onBeforeCompile = (shader) => patchFade(shader, fadeUniforms.selection);
    sectionGhostMaterial.customProgramCacheKey = () => 'vl3d-section-ghost';
  }
  sectionGhostMaterial.color.set(themeSelect?.value === 'light' ? 0x5b6470 : 0xb8c4cc);
  sectionGhostMaterial.clippingPlanes = [sectionGhostPlane];
  const hidden = [];
  for (const child of scene.children) {
    if (child !== layoutRoot && child.visible && !child.isLight && !child.isCamera) { child.visible = false; hidden.push(child); }
  }
  for (const object of [instanceRoot, pinRoot, ...S.edgeObjects]) if (object.visible) { object.visible = false; hidden.push(object); }
  const autoClear = renderer.autoClear;
  scene.overrideMaterial = sectionGhostMaterial;
  renderer.autoClear = false;
  try {
    renderer.render(scene, camera);
  } finally {
    scene.overrideMaterial = null;
    renderer.autoClear = autoClear;
    for (const object of hidden) object.visible = true;
  }
  S.lastRenderCalls += renderer.info.render.calls;
}

export function bindSectionControls(signal) {
  const listen = (id, type, handler) => byId(id)?.addEventListener(type, handler, { signal });
  listen('sectionToggle', 'change', (event) => setSection({ enabled: event.target.checked }));
  listen('sectionBtn', 'click', () => setSection({ enabled: !sectionState.enabled }));
  listen('sectionAngle', 'input', (event) => setSection({ angleDeg: Number(event.target.value) || 0 }));
  listen('sectionPosition', 'input', (event) => setSection({ fraction: Number(event.target.value) / 1000 }));
  // #sectionGhost is the control of the `sectionGhost` view option (options/section.js).
  listen('sectionFlipBtn', 'click', () => setSection({ flip: !sectionState.flip }));
  listen('sectionAutoBtn', 'click', autoPlaceSection);
  for (const button of document.querySelectorAll('[data-section-axis]')) {
    button.addEventListener('click', () => setSection({ enabled: true, angleDeg: Number(button.dataset.sectionAxis) }), { signal });
  }
  syncSectionControls();
}

// [ and ] move the plane by 1/200 of the layout (Shift: 1/20).
export function nudgeSection(sign, coarse) {
  if (!sectionState.enabled || !S.currentBounds) return;
  const range = offsetRange(sectionBounds(), sectionState.angleDeg);
  setSection({ offset: clamp(sectionOffset() + sign * (range.max - range.min) / (coarse ? 20 : 200), range.min, range.max) });
}
