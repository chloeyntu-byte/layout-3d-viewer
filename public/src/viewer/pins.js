// Pin records, markers, beacons and the selected-pin annotation.
import * as THREE from '../../vendor/three.module.min.js';
import { shapeFootprints } from '../geometry.js';
import { S, app } from './state.js';
import { canvas, pinAnnotation, pinPulse, pinsToggle, routingToggle } from './dom.js';
import { boxCenter, boxSize, clamp, escapeHtml } from './util.js';
import { styleSpec } from './theme.js';
import { camera, pinRoot } from './scene-graph.js';
import { layerBaseY, layerVisualHeight, stackHeight, worldX, worldZ } from './layers.js';
import { pinMarkerGap } from './camera.js';
import { clearGroup } from './materials.js';
import { updateAllColors } from './colors.js';
import { requestRender } from './render-loop.js';

export function selectedPinRecords() {
  if (!S.currentIndex) return [];
  const paths = S.selectedHierarchyPaths.size ? [...S.selectedHierarchyPaths] : S.selectedInstancePath ? [S.selectedInstancePath] : [];
  return paths.flatMap((path) => S.currentIndex.pinsByPath.get(path) || []);
}

export function visiblePinRecords() {
  return selectedPinRecords();
}

export function pinPosition(pin) {
  const center = boxCenter(pin.bbox);
  const layer = S.layerMeta.has(pin.layer) ? pin.layer : S.currentData.layers.at(-1)?.name;
  return new THREE.Vector3(
    worldX(center.x),
    layerBaseY(layer) + layerVisualHeight(layer) + pinMarkerGap(),
    worldZ(center.y),
  );
}

export function pinRenderRecord(pin) {
  return {
    kind: 'pin',
    pin,
    source: pin,
    hierPath: pin.hierPath,
    layer: pin.layer,
    netKey: pin.netKey,
    bbox: pin.bbox,
    terminal: pin.terminal,
  };
}

export function selectPin(pin, additive = false) {
  if (!pin) return;
  app.cancelPhysicalTrace(true);
  S.selectedInstancePath = pin.hierPath;
  S.selectedRenderRecord = pinRenderRecord(pin);
  if (pin.netKey && !app.physicalMode()) {
    app.setNetRoots(additive ? [...(S.netRoots.length ? S.netRoots : [...S.selectedNetKeys].slice(0, 1)), pin.netKey] : [pin.netKey]);
  } else if (!additive) {
    S.selectedNetKeys.clear();
  }
  app.revealInspector();
  rebuildPinMarkers();
  updateAllColors();
  if (app.physicalMode()) app.startPhysicalTrace();
}

export function rebuildPinMarkers() {
  clearGroup(pinRoot);
  const pins = visiblePinRecords();
  S.renderedPinMarkerCount = pins.length;
  pinRoot.visible = pinsToggle?.checked !== false;
  if (pins.length && S.currentBounds) {
    const outlines = [];
    const activeOutlines = [];
    const centers = [];
    for (const pin of pins) {
      const active = S.selectedRenderRecord?.kind === 'pin' && S.selectedRenderRecord.pin === pin;
      const y = pinPosition(pin).y;
      const footprints = shapeFootprints({ ...pin, purpose: 'drawing' });
      for (const footprint of footprints) {
        for (const ring of [footprint, ...(pin.holes || [])]) {
          if (!Array.isArray(ring) || ring.length < 2) continue;
          for (let i = 0; i < ring.length; i += 1) {
            const first = ring[i], second = ring[(i + 1) % ring.length];
            (active ? activeOutlines : outlines).push(worldX(first[0]), y, worldZ(first[1]), worldX(second[0]), y, worldZ(second[1]));
          }
        }
      }
      const center = pinPosition(pin);
      centers.push(center.x, center.y, center.z);
    }
    for (const [vertices, color] of [[outlines, 0x5eead4], [activeOutlines, 0xffffff]]) {
      if (!vertices.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
      const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, depthTest: false, depthWrite: false }));
      lines.renderOrder = 1000;
      pinRoot.add(lines);
    }
    // These constant-screen-size dots locate pin figures; the lines above retain
    // their exact XY footprints. Neither changes the electrical pin geometry.
    const points = new THREE.BufferGeometry();
    points.setAttribute('position', new THREE.Float32BufferAttribute(centers, 3));
    const markers = new THREE.Points(points, new THREE.PointsMaterial({ color: 0xffd166, size: 5, sizeAttenuation: false, depthTest: false, depthWrite: false }));
    markers.renderOrder = 1001;
    pinRoot.add(markers);
  }
  addSelectedPinBeacon();
  addModuleFrames();
  app.updatePinAndConnectionLists();
  drawSelectedPinAnnotation();
  requestRender('overlay'); // markers are drawn over the layout, stored picture or not
}

// A light column over the selected pin: one static mesh, so it costs nothing per frame.
function addSelectedPinBeacon() {
  const pin = S.selectedRenderRecord?.kind === 'pin' ? S.selectedRenderRecord.pin : null;
  if (!pin || !S.currentBounds) return;
  const top = pinPosition(pin);
  const size = boxSize(pin.bbox);
  const radius = Math.max(Math.min(size.x, size.y) * 0.22, S.currentBounds.radius * 0.002);
  const height = Math.max(stackHeight() * 1.6, S.currentBounds.radius * 0.12);
  const color = new THREE.Color(styleSpec().pinBeacon);
  const column = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, height, 24, 1, true),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.24, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, toneMapped: false }),
  );
  column.position.set(top.x, top.y + height / 2, top.z);
  column.renderOrder = 998;
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(radius * 1.25, radius * 1.7, 40),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.copy(top);
  ring.renderOrder = 999;
  column.userData.pinBeacon = ring.userData.pinBeacon = true;
  pinRoot.add(column, ring);
}

// Outline boxes around selected modules (capped) so a found module stands out from the array around it.
function addModuleFrames() {
  if (!S.currentIndex || !S.selectedHierarchyPaths.size || !S.currentBounds) return;
  const vertices = [];
  const height = stackHeight();
  let count = 0;
  for (const path of S.selectedHierarchyPaths) {
    if (path === S.currentIndex.rootPath) continue;
    const instance = S.currentIndex.instancesByPath.get(path);
    if (!instance?.bbox || ++count > 24) continue;
    const x0 = worldX(instance.bbox.min[0]), x1 = worldX(instance.bbox.max[0]);
    const z0 = worldZ(instance.bbox.min[1]), z1 = worldZ(instance.bbox.max[1]);
    const corners = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
    for (const y of [0, height]) {
      for (let i = 0; i < 4; i += 1) {
        const a = corners[i], b = corners[(i + 1) % 4];
        vertices.push(a[0], y, a[1], b[0], y, b[1]);
      }
    }
    for (const c of corners) vertices.push(c[0], 0, c[1], c[0], height, c[1]);
  }
  if (!vertices.length) return;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  const frame = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: styleSpec().moduleFrame, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, toneMapped: false }));
  frame.renderOrder = 997;
  pinRoot.add(frame);
}

export function pinScreenPoint(pin, rect = canvas.getBoundingClientRect()) {
  const projected = pinPosition(pin).project(camera);
  if (Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1 || projected.z < -1 || projected.z > 1) return null;
  return { x: rect.left + (projected.x + 1) * rect.width / 2, y: rect.top + (1 - projected.y) * rect.height / 2 };
}

export function hitTestPin(clientX, clientY) {
  if (!S.currentData || pinsToggle?.checked === false) return null;
  let nearest = null, distance = 7;
  const rect = canvas.getBoundingClientRect();
  for (const pin of visiblePinRecords()) {
    const point = pinScreenPoint(pin, rect);
    if (!point) continue;
    const delta = Math.hypot(point.x - clientX, point.y - clientY);
    if (delta <= distance) { nearest = pin; distance = delta; }
  }
  return nearest;
}

export function drawSelectedPinAnnotation() {
  if (!pinAnnotation) return;
  const pin = S.selectedRenderRecord?.kind === 'pin' ? S.selectedRenderRecord.pin : null;
  pinAnnotation.hidden = !pin || pinsToggle?.checked === false;
  if (pinAnnotation.hidden) { if (pinPulse) pinPulse.hidden = true; S.pulsePinKey = ''; return; }
  const projected = pinPosition(pin).project(camera);
  const width = S.viewportWidth, height = S.viewportHeight;
  const offscreen = Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1 || projected.z < -1 || projected.z > 1;
  const layerHidden = S.layerVisibility.get(pin.layer) === false || routingToggle?.checked === false;
  pinAnnotation.title = `${pin.terminal}\n${pin.hierPath} · ${pin.layer}`;
  const annotationHtml = `<strong>Selected pin · ${escapeHtml(pin.terminal)}</strong><span>${escapeHtml(pin.hierPath)} · ${escapeHtml(pin.layer)}${layerHidden ? ' · layer hidden' : ''}${offscreen ? ' · outside view; use Locate pin' : ''}</span>${pin.terminal.length > 70 ? '<small>Long name shortened here · full name in Pins</small>' : ''}`;
  if (annotationHtml !== S.lastAnnotationHtml) { pinAnnotation.innerHTML = annotationHtml; S.lastAnnotationHtml = annotationHtml; }
  pinAnnotation.style.left = `${clamp((projected.x + 1) * width / 2 + 10, 8, Math.max(8, width - Math.min(340, width - 18) - 8))}px`;
  pinAnnotation.style.top = `${clamp((1 - projected.y) * height / 2 - 35, 8, Math.max(8, height - 154))}px`;
  if (pinPulse) {
    pinPulse.hidden = offscreen || S.fastMode;
    pinPulse.style.left = `${(projected.x + 1) * width / 2}px`;
    pinPulse.style.top = `${(1 - projected.y) * height / 2}px`;
    if (S.pulsePinKey !== pinKeyOf(pin)) {
      S.pulsePinKey = pinKeyOf(pin);
      pinPulse.classList.remove('run'); void pinPulse.offsetWidth; pinPulse.classList.add('run');
    }
  }
}

function pinKeyOf(pin) {
  return `${pin.hierPath}|${pin.terminal}|${pin.figureIndex ?? ''}`;
}
