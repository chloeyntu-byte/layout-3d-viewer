// View option `minimap`: top-view minimap (density raster, module boxes, camera footprint, selection).
// Off: no element, no listeners, no density raster and nothing per frame.
import * as THREE from '../../../vendor/three.module.min.js';
import { S } from '../state.js';
import { byId, themeSelect } from '../dom.js';
import { clamp } from '../util.js';
import { currentTheme, styleSpec } from '../theme.js';
import { camera } from '../scene-graph.js';
import { isAuxiliaryLayer, normalizedLayerName, worldX, worldZ } from '../layers.js';
import { controls } from '../controls.js';
import { requestRender } from '../render-loop.js';
import { cancelCameraFlight, rememberView } from '../camera.js';
import { selectionFocusBBox } from '../screen-overlays.js';
import { updatePublicState } from '../public-state.js';
import { addHook, addKey, defineOption, overlayHooks, prepareHooks, removeHook } from '../option-registry.js';

// ---- Top-view minimap ---------------------------------------------------------------------------
// A small 2D canvas: shape density (rasterised once per layout, in idle time), top-level module
// boxes, the camera's ground footprint and the selection. Redrawn only when the camera, the
// selection or the theme changed; click or drag moves the view there.
const MINIMAP_KEY = 'vl3d.minimap.v1';
S.minimapState = {
  open: (() => { try { return localStorage.getItem(MINIMAP_KEY) !== 'closed'; } catch { return true; } })(),
  density: null, densityFor: null, dirty: true, transform: null, dragging: false, pending: null,
};

function minimapElements() {
  return { root: byId('minimap'), canvas: byId('minimapCanvas'), toggle: byId('minimapToggle') };
}

function minimapLayout(canvasWidth, canvasHeight) {
  const pad = 6;
  const sizeX = Math.max(S.currentBounds.sizeX, 1e-6);
  const sizeY = Math.max(S.currentBounds.sizeY, 1e-6);
  const scale = Math.min((canvasWidth - pad * 2) / sizeX, (canvasHeight - pad * 2) / sizeY);
  const offsetX = (canvasWidth - sizeX * scale) / 2;
  const offsetY = (canvasHeight - sizeY * scale) / 2;
  return {
    scale,
    toCanvas: (x, y) => [offsetX + (x - S.currentBounds.minX) * scale, canvasHeight - offsetY - (y - S.currentBounds.minY) * scale],
    toLayout: (px, py) => [S.currentBounds.minX + (px - offsetX) / scale, S.currentBounds.minY + (canvasHeight - offsetY - py) / scale],
  };
}

let densityHandle = null;
function scheduleMinimapDensity() {
  if (S.minimapState.densityFor === S.currentData && (S.minimapState.density || densityHandle)) return;
  S.minimapState.density = null;
  S.minimapState.densityFor = S.currentData;
  S.minimapState.dirty = true;
  const data = S.currentData;
  const idle = window.requestIdleCallback ? (callback) => window.requestIdleCallback(callback, { timeout: 1500 }) : (callback) => window.setTimeout(callback, 80);
  densityHandle = idle(() => {
    densityHandle = null;
    if (data !== S.currentData || !S.currentBounds) return;
    const { canvas: element } = minimapElements();
    if (!element) return;
    const width = 200, height = Math.max(60, Math.round(200 * Math.min(1.4, Math.max(0.4, S.currentBounds.sizeY / Math.max(S.currentBounds.sizeX, 1e-6)))));
    const counts = new Float32Array(width * height);
    const layout = minimapLayout(width, height);
    const shapes = data.shapes || [];
    const auxiliary = new Map();
    // Every shape adds its area to the cells it covers (capped per shape, so big plates do not swamp).
    for (const shape of shapes) {
      const bbox = shape.bbox;
      if (!bbox) continue;
      let skip = auxiliary.get(shape.layer);
      if (skip === undefined) { skip = isAuxiliaryLayer(S.layerMeta.get(normalizedLayerName(shape.layer)) || { name: shape.layer }); auxiliary.set(shape.layer, skip); }
      if (skip) continue;
      const [x0, y1] = layout.toCanvas(bbox.min[0], bbox.min[1]);
      const [x1, y0] = layout.toCanvas(bbox.max[0], bbox.max[1]);
      const c0 = clamp(Math.floor(x0), 0, width - 1), c1 = clamp(Math.floor(x1), 0, width - 1);
      const r0 = clamp(Math.floor(y0), 0, height - 1), r1 = clamp(Math.floor(y1), 0, height - 1);
      if ((c1 - c0 + 1) * (r1 - r0 + 1) > 400) { counts[Math.floor((r0 + r1) / 2) * width + Math.floor((c0 + c1) / 2)] += 1; continue; }
      for (let row = r0; row <= r1; row += 1) for (let column = c0; column <= c1; column += 1) counts[row * width + column] += 1;
    }
    let maximum = 0;
    for (const value of counts) if (value > maximum) maximum = value;
    const image = new ImageData(width, height);
    const logMax = Math.log1p(maximum || 1);
    for (let index = 0; index < counts.length; index += 1) {
      const value = counts[index] ? 0.18 + 0.82 * Math.log1p(counts[index]) / logMax : 0;
      image.data[index * 4] = 255; image.data[index * 4 + 1] = 255; image.data[index * 4 + 2] = 255;
      image.data[index * 4 + 3] = Math.round(value * 255);
    }
    const offscreen = document.createElement('canvas');
    offscreen.width = width; offscreen.height = height;
    offscreen.getContext('2d').putImageData(image, 0, 0);
    S.minimapState.density = offscreen;
    S.minimapState.dirty = true;
    requestRender('overlay');
  });
}

// Where the four viewport corners' rays meet the ground (y = 0), in layout coordinates.
function cameraGroundFootprint() {
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const points = [];
  const raycaster = new THREE.Raycaster();
  const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  const reach = Math.max(S.currentBounds.radius * 6, controls.distance * 4);
  for (const [x, y] of corners) {
    raycaster.setFromCamera(new THREE.Vector2(x, y), camera);
    let point = raycaster.ray.intersectPlane(ground, hit) ? hit.clone() : null;
    if (!point || point.distanceTo(camera.position) > reach) {
      const flat = raycaster.ray.direction.clone().setY(0);
      if (flat.lengthSq() < 1e-12) flat.set(0, 0, 1);
      point = new THREE.Vector3(camera.position.x, 0, camera.position.z).addScaledVector(flat.normalize(), reach);
    }
    points.push([point.x + S.currentBounds.centerX, S.currentBounds.centerY - point.z]);
  }
  return points;
}

function drawMinimap(cameraMoved) {
  const { root, canvas: element } = minimapElements();
  if (!root || !element) return;
  root.hidden = !S.currentData;
  root.classList.toggle('collapsed', !S.minimapState.open);
  if (!S.currentData || !S.minimapState.open) return;
  if (!cameraMoved && !S.minimapState.dirty) return;
  S.minimapState.dirty = false;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  // At most about a quarter of the viewport width and 30 % of its height, so it never covers the
  // middle of the view (the density raster has the same aspect, so it scales without distortion).
  const aspect = Math.min(1.4, Math.max(0.4, S.currentBounds.sizeY / Math.max(S.currentBounds.sizeX, 1e-6)));
  let cssWidth = clamp(Math.round(S.viewportWidth * 0.24), 96, 200);
  let cssHeight = Math.round(cssWidth * aspect);
  if (cssHeight > S.viewportHeight * 0.3) { cssHeight = Math.max(40, Math.round(S.viewportHeight * 0.3)); cssWidth = Math.round(cssHeight / aspect); }
  if (element.width !== Math.round(cssWidth * ratio) || element.height !== Math.round(cssHeight * ratio)) {
    element.width = Math.round(cssWidth * ratio); element.height = Math.round(cssHeight * ratio);
    element.style.width = `${cssWidth}px`; element.style.height = `${cssHeight}px`;
  }
  const context = element.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, cssWidth, cssHeight);
  const theme = currentTheme();
  const layout = minimapLayout(cssWidth, cssHeight);
  S.minimapState.transform = layout;
  // Static part (density, outline, top-level modules) is drawn once per layout, theme and size.
  const staticKey = `${themeSelect?.value}|${cssWidth}x${cssHeight}|${ratio}|${Boolean(S.minimapState.density)}`;
  if (S.minimapState.staticFor !== S.currentData || S.minimapState.staticKey !== staticKey) {
    const layer = S.minimapState.staticCanvas || document.createElement('canvas');
    layer.width = Math.round(cssWidth * ratio); layer.height = Math.round(cssHeight * ratio);
    const staticContext = layer.getContext('2d');
    staticContext.setTransform(ratio, 0, 0, ratio, 0, 0);
    staticContext.clearRect(0, 0, cssWidth, cssHeight);
    const [bx0, by0] = layout.toCanvas(S.currentBounds.minX, S.currentBounds.maxY);
    const [bx1, by1] = layout.toCanvas(S.currentBounds.maxX, S.currentBounds.minY);
    if (S.minimapState.density) {
      staticContext.save();
      staticContext.globalAlpha = themeSelect?.value === 'light' ? 0.5 : 0.42;
      staticContext.filter = themeSelect?.value === 'light' ? 'invert(1)' : 'none';
      staticContext.drawImage(S.minimapState.density, 0, 0, cssWidth, cssHeight);
      staticContext.restore();
    }
    staticContext.strokeStyle = theme.muted;
    staticContext.lineWidth = 1;
    staticContext.strokeRect(bx0 + 0.5, by0 + 0.5, bx1 - bx0 - 1, by1 - by0 - 1);
    staticContext.save();
    staticContext.strokeStyle = theme.text;
    staticContext.globalAlpha = 0.35;
    let modules = 0;
    for (const instance of S.currentData.instances || []) {
      if ((instance.depth || 1) > 1 || !instance.bbox || ++modules > 400) continue;
      const [x0, y0] = layout.toCanvas(instance.bbox.min[0], instance.bbox.max[1]);
      const [x1, y1] = layout.toCanvas(instance.bbox.max[0], instance.bbox.min[1]);
      if (x1 - x0 >= 2 && y1 - y0 >= 2) staticContext.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
    }
    staticContext.restore();
    Object.assign(S.minimapState, { staticCanvas: layer, staticFor: S.currentData, staticKey });
  }
  context.drawImage(S.minimapState.staticCanvas, 0, 0, cssWidth, cssHeight);
  // Selection.
  const selection = selectionFocusBBox();
  if (selection) {
    const [x0, y0] = layout.toCanvas(selection.min[0], selection.max[1]);
    const [x1, y1] = layout.toCanvas(selection.max[0], selection.min[1]);
    context.save();
    context.strokeStyle = styleSpec().pinBeacon;
    context.fillStyle = styleSpec().pinBeacon;
    context.lineWidth = 1.5;
    if (x1 - x0 < 4 && y1 - y0 < 4) { context.beginPath(); context.arc((x0 + x1) / 2, (y0 + y1) / 2, 3.5, 0, Math.PI * 2); context.fill(); }
    else context.strokeRect(x0, y0, Math.max(2, x1 - x0), Math.max(2, y1 - y0));
    context.restore();
  }
  // Camera footprint and target.
  const footprint = cameraGroundFootprint().map(([x, y]) => layout.toCanvas(x, y));
  context.save();
  context.strokeStyle = styleSpec().moduleFrame;
  context.fillStyle = styleSpec().moduleFrame;
  context.globalAlpha = 0.18;
  context.beginPath();
  footprint.forEach(([x, y], index) => (index ? context.lineTo(x, y) : context.moveTo(x, y)));
  context.closePath();
  context.fill();
  context.globalAlpha = 0.95;
  context.lineWidth = 1.5;
  context.stroke();
  const [tx, ty] = layout.toCanvas(controls.target.x + S.currentBounds.centerX, S.currentBounds.centerY - controls.target.z);
  context.beginPath(); context.arc(tx, ty, 2.5, 0, Math.PI * 2); context.fill();
  context.restore();
}

function moveViewToLayout(x, y) {
  if (!S.currentBounds) return;
  cancelCameraFlight();
  const target = new THREE.Vector3(worldX(clamp(x, S.currentBounds.minX, S.currentBounds.maxX)), controls.target.y, worldZ(clamp(y, S.currentBounds.minY, S.currentBounds.maxY)));
  const delta = target.clone().sub(controls.target);
  controls.target.add(delta);
  camera.position.add(delta);
  controls.update();
  requestRender();
  updatePublicState(); // __VL3D_STATE shows the new target (and a pending render) right away
}

function bindMinimap(signal) {
  const { canvas: element, toggle } = minimapElements();
  toggle?.addEventListener('click', () => {
    S.minimapState.open = !S.minimapState.open;
    toggle.setAttribute('aria-expanded', String(S.minimapState.open));
    try { localStorage.setItem(MINIMAP_KEY, S.minimapState.open ? 'open' : 'closed'); } catch {}
    S.minimapState.dirty = true;
    drawMinimap(true);
  }, { signal });
  toggle?.setAttribute('aria-expanded', String(S.minimapState.open));
  if (!element) return;
  const moveTo = (event) => {
    const layout = S.minimapState.transform;
    if (!layout) return;
    const rect = element.getBoundingClientRect();
    const [x, y] = layout.toLayout(event.clientX - rect.left, event.clientY - rect.top);
    moveViewToLayout(x, y);
  };
  element.addEventListener('pointerdown', (event) => {
    if (!S.currentData) return;
    event.preventDefault();
    S.minimapState.dragging = true;
    element.setPointerCapture?.(event.pointerId);
    rememberView();
    moveTo(event);
  }, { signal });
  element.addEventListener('pointermove', (event) => {
    if (!S.minimapState.dragging) return;
    S.minimapState.pending = event;
    if (S.minimapState.frame) return;
    S.minimapState.frame = requestAnimationFrame(() => { S.minimapState.frame = null; if (S.minimapState.pending) moveTo(S.minimapState.pending); });
  }, { signal });
  const end = (event) => { if (!S.minimapState.dragging) return; S.minimapState.dragging = false; element.releasePointerCapture?.(event.pointerId); };
  element.addEventListener('pointerup', end, { signal });
  element.addEventListener('pointercancel', end, { signal });
  element.addEventListener('keydown', (event) => {
    if (!S.currentBounds) return;
    const step = Math.max(S.currentBounds.sizeX, S.currentBounds.sizeY) * (event.shiftKey ? 0.2 : 0.05);
    const target = [controls.target.x + S.currentBounds.centerX, S.currentBounds.centerY - controls.target.z];
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (!moves[event.key]) return;
    event.preventDefault();
    event.stopPropagation();
    moveViewToLayout(target[0] + moves[event.key][0], target[1] + moves[event.key][1]);
  }, { signal });
}

let listeners = null;
let removeKey = null;
defineOption({
  id: 'minimap', title: 'Minimap', group: 'Navigation', cost: 'frame', default: true,
  description: 'Top-view map in the corner (M collapses it): click or drag to move the view; redrawn when the camera moves',
  enable() {
    listeners = new AbortController();
    bindMinimap(listeners.signal);
    addHook(overlayHooks, 'minimap', 10, drawMinimap);
    addHook(prepareHooks, 'minimap', 10, () => { if (S.currentData) scheduleMinimapDensity(); });
    removeKey = addKey('KeyM', (event) => { if (event.altKey) return false; byId('minimapToggle')?.click(); return true; });
    S.minimapState.dirty = true;
    if (S.currentData) { scheduleMinimapDensity(); requestRender(); }
  },
  disable() {
    listeners?.abort();
    listeners = null;
    removeKey?.();
    removeHook(overlayHooks, 'minimap');
    removeHook(prepareHooks, 'minimap');
    if (densityHandle != null) { window.cancelIdleCallback?.(densityHandle); window.clearTimeout(densityHandle); densityHandle = null; }
    Object.assign(S.minimapState, { density: null, densityFor: null, staticCanvas: null, staticFor: null, staticKey: '', transform: null, dragging: false });
    const { root } = minimapElements();
    if (root) root.hidden = true;
  },
});
