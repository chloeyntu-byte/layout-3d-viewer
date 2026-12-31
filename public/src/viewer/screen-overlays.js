// Screen-space label layer: floating module names, text labels, pin labels of the selected nets,
// layer side labels, off-screen arrows, the find marker and the section handle. Each kind of label
// is a view option (options/*.js); a kind that is off computes no candidates.
import * as THREE from '../../vendor/three.module.min.js';
import { mergeBBoxes } from '../model.js';
import { besideBoxes, edgeArrow, estimateTextWidth, onScreen, placeLabels } from '../label-layout.js';
import { S, app } from './state.js';
import { byId, pinsToggle } from './dom.js';
import { boxCenter } from './util.js';
import { camera } from './scene-graph.js';
import { normalizedLayerName, stackHeight, worldX, worldZ } from './layers.js';
import { focusLayoutBBox } from './camera.js';
import { pinPosition } from './pins.js';
import { previewBBox, previewPoint, selectedNetShapes } from './selection.js';
import { labelWorldPosition, layoutLabels, traceFromLabel } from './labels.js';
import { getOption, on } from './option-registry.js';

const projectScratch = new THREE.Vector3();
export function projectToViewport(world) {
  projectScratch.copy(world).project(camera);
  const behind = projectScratch.z > 1;
  return { x: (projectScratch.x + 1) * S.viewportWidth / 2, y: (1 - projectScratch.y) * S.viewportHeight / 2, behind };
}

function syncLabelElements(container, items, className, render) {
  if (!container) return;
  const existing = container.querySelectorAll(`:scope > .${className}`);
  for (let index = 0; index < Math.max(existing.length, items.length); index += 1) {
    let element = existing[index];
    const item = items[index];
    if (!item) { element?.remove(); continue; }
    if (!element) { element = document.createElement(item.tag || 'div'); element.className = className; container.append(element); }
    render(element, item);
  }
}

// Module-name candidates: instances of depth 1-2 with a box, prepared once per layout. Each frame
// projects only the box centre and estimates its on-screen size from the view depth.
let moduleLabelSource = { data: null, list: [] };
const moduleLabelView = new THREE.Vector3();
function moduleLabelCandidates() {
  if (!S.currentIndex || !S.currentData || !on.moduleLabels) return [];
  if (moduleLabelSource.data !== S.currentData) {
    const list = [];
    for (const instance of S.currentData.instances || []) {
      if (!instance.bbox || (instance.depth || 1) > 2) continue;
      const cx = (instance.bbox.min[0] + instance.bbox.max[0]) / 2, cy = (instance.bbox.min[1] + instance.bbox.max[1]) / 2;
      list.push({ instance, cx, cy, diag: Math.hypot(instance.bbox.max[0] - instance.bbox.min[0], instance.bbox.max[1] - instance.bbox.min[1]), text: instance.hierPath.split('/').pop() });
    }
    list.sort((first, second) => second.diag - first.diag);
    moduleLabelSource = { data: S.currentData, list: list.slice(0, 4000) };
  }
  const result = [];
  const height = stackHeight();
  const focal = S.viewportHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  const largest = Math.max(S.viewportWidth, S.viewportHeight) * 0.85;
  camera.updateMatrixWorld();
  const inverse = camera.matrixWorldInverse;
  for (const entry of moduleLabelSource.list) {
    moduleLabelView.set(worldX(entry.cx), height, worldZ(entry.cy)).applyMatrix4(inverse);
    const depth = -moduleLabelView.z;
    if (depth <= 0) continue;
    // Level of detail: visible but not filling the view.
    const span = entry.diag * focal / depth;
    if (span < 70) continue;
    if (span > largest) continue;
    const center = projectToViewport(new THREE.Vector3(worldX(entry.cx), height, worldZ(entry.cy)));
    if (center.x < -40 || center.y < -20 || center.x > S.viewportWidth + 40 || center.y > S.viewportHeight + 20) continue;
    result.push({ x: center.x, y: center.y, width: estimateTextWidth(entry.text, 11) + 4, height: 15, priority: span / (entry.instance.depth || 1) + (S.selectedHierarchyPaths.has(entry.instance.hierPath) ? 1e6 : 0), text: entry.text, detail: entry.instance.master?.cell || '', path: entry.instance.hierPath });
  }
  return result;
}

function textLabelCandidates() {
  if (!S.showTextLabels) return [];
  const chosen = new Set([...S.selectedNetKeys].slice(0, 256).map((key) => netRowByKey(key)?.net).filter(Boolean)); // what is selected comes first
  const list = [];
  for (const label of layoutLabels()) {
    if (label.layer && S.layerVisibility.get(normalizedLayerName(label.layer)) === false) continue;
    const point = projectToViewport(labelWorldPosition(label));
    if (point.behind || point.x < -20 || point.y < -20 || point.x > S.viewportWidth + 20 || point.y > S.viewportHeight + 20) continue;
    const text = String(label.text);
    list.push({ x: point.x, y: point.y, width: estimateTextWidth(text, 10.5), height: 14, priority: 1 + (label.hierPath ? 0 : 1) + (chosen.has(text) ? 10 : 0), text, label });
    if (list.length > 20000) break;
  }
  return list;
}

function netPinLabelCandidates() {
  if (!on.pinLabels) return [];
  if (!S.currentIndex || !S.selectedNetKeys.size || pinsToggle?.checked === false) return [];
  const list = [];
  const seen = new Set();
  for (const pin of S.currentIndex.pins) {
    if (!pin.netKey || !S.selectedNetKeys.has(pin.netKey)) continue;
    const key = `${pin.hierPath}|${pin.terminal}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const point = projectToViewport(pinPosition(pin));
    if (point.behind) continue;
    const text = pin.terminal;
    list.push({ x: point.x, y: point.y, width: estimateTextWidth(text, 11), height: 15, priority: pin.hierPath === S.currentIndex.rootPath ? 3 : 2, text, detail: pin.hierPath.split('/').slice(-1)[0], pin });
    if (list.length > 400) break;
  }
  return list;
}

export function updateScreenOverlays(cameraMoved) {
  const labelLayer = byId('screenLabels');
  const arrows = byId('offscreenArrows');
  const marker = byId('findPreviewMarker');
  if (!labelLayer) return;
  if (!S.currentData) {
    labelLayer.textContent = ''; if (arrows) arrows.textContent = ''; if (marker) marker.hidden = true;
    return;
  }
  // The motion preview drops screen overlays; they come back with the next full frame.
  labelLayer.hidden = S.fastMode;
  if (arrows) arrows.hidden = S.fastMode;
  if (S.fastMode) { S.screenOverlayDirty = true; if (marker) marker.hidden = true; if (byId('sectionHandle')) byId('sectionHandle').hidden = true; return; }
  if (!cameraMoved && !S.screenOverlayDirty) return;
  S.screenOverlayDirty = false;
  const viewportSize = { width: S.viewportWidth, height: S.viewportHeight };
  // Pin names of the selected nets first (leader lines), then text labels, then module names.
  const theirs = S.extensionHooks.labelBoxes(); // of plugins: they lie on top, the names keep clear of them
  const pinCandidates = netPinLabelCandidates();
  const wide = (item, candidate) => candidate.width + (item.count > 1 ? estimateTextWidth(` × ${item.count}`, 11) : 0);
  const pinPlaced = placeLabels(pinCandidates, viewportSize, { offsets: [18, 34, 50, 66], maxCount: 30, sameApart: 120, boxes: theirs });
  const occupied = pinPlaced.map((item) => ({ ...pinCandidates[item.index], width: wide(item, pinCandidates[item.index]), x: item.left + wide(item, pinCandidates[item.index]) / 2, y: item.top + 15 + item.offset, priority: 1e9 }));
  const textCandidates = textLabelCandidates();
  const textPlaced = placeLabels([...occupied, ...textCandidates], viewportSize, { offsets: [10, 24], maxCount: occupied.length + 40, sameApart: 120, boxes: theirs })
    .filter((item) => item.index >= occupied.length).map((item) => ({ ...item, index: item.index - occupied.length }));
  const moduleCandidates = besideBoxes(moduleLabelCandidates(), theirs);
  const sideCandidates = app.layerSideLabelCandidates();
  const sidePlaced = placeLabels(sideCandidates, viewportSize, { center: true, maxCount: 24 });
  const blockers = [...occupied, ...textPlaced.map((item) => ({ ...textCandidates[item.index], width: wide(item, textCandidates[item.index]), priority: 1e9 })),
    ...sidePlaced.map((item) => ({ ...sideCandidates[item.index], priority: 1e9 })),
    ...theirs.map((box) => ({ x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2, width: box.right - box.left, height: box.bottom - box.top, priority: 1e9 }))];
  const modulePlaced = placeLabels([...blockers, ...moduleCandidates], viewportSize, { center: true, maxCount: blockers.length + getOption('moduleLabels') })
    .filter((item) => item.index >= blockers.length).map((item) => ({ ...item, index: item.index - blockers.length }));
  const items = [
    ...pinPlaced.map((item) => ({ kind: 'pin', ...item, candidate: pinCandidates[item.index] })),
    ...textPlaced.map((item) => ({ kind: 'text', ...item, candidate: textCandidates[item.index] })),
    ...modulePlaced.map((item) => ({ kind: 'module', ...item, candidate: moduleCandidates[item.index] })),
    ...sidePlaced.map((item) => ({ kind: 'layer', ...item, candidate: sideCandidates[item.index] })),
  ];
  S.screenLabelCount = items.length;
  syncLabelElements(labelLayer, items, 'screen-label', (element, item) => {
    element.dataset.kind = item.kind;
    element.style.transform = `translate(${Math.round(item.left)}px, ${Math.round(item.top)}px)`;
    element.style.setProperty('--leader', `${item.kind === 'module' ? 0 : item.offset}px`);
    const text = item.count > 1 ? `${item.candidate.text} × ${item.count}` : item.candidate.text;
    if (element.dataset.text !== text) {
      element.dataset.text = text;
      element.textContent = text;
      element.title = item.kind === 'module' ? `${item.candidate.path} · ${item.candidate.detail}` : item.kind === 'pin' ? `${item.candidate.pin.hierPath}::${item.candidate.text}`
        : item.kind === 'layer' ? text : `${text} · ${item.candidate.label.layer || ''}`;
    }
  });
  // The found text label: a clickable flag (trace from the geometry under it).
  let flag = labelLayer.querySelector(':scope > .label-flag');
  if (S.activeLabelFlag) {
    const point = projectToViewport(labelWorldPosition(S.activeLabelFlag));
    if (!flag) {
      flag = document.createElement('button');
      flag.type = 'button';
      flag.className = 'label-flag';
      flag.addEventListener('click', () => { if (S.activeLabelFlag) traceFromLabel(S.activeLabelFlag); });
      labelLayer.append(flag);
    }
    flag.textContent = String(S.activeLabelFlag.text);
    flag.title = `${S.activeLabelFlag.text} · ${S.activeLabelFlag.layer || ''}\nClick: physical trace from the geometry under this label`;
    flag.hidden = !onScreen(point, viewportSize, 0);
    flag.style.transform = `translate(${Math.round(point.x)}px, ${Math.round(point.y)}px)`;
  } else flag?.remove();
  // Preview marker (pin / label results).
  const anchor = previewPoint();
  if (marker) {
    const point = anchor ? projectToViewport(anchor) : null;
    marker.hidden = !point || !onScreen(point, viewportSize, 0);
    if (point) marker.style.transform = `translate(${Math.round(point.x)}px, ${Math.round(point.y)}px)`;
  }
  if (on.offscreenArrows) updateOffscreenArrows(arrows, viewportSize);
  app.placeSectionHandle(viewportSize);
}

// Arrows on the viewport border toward the selection (and the find preview) when it is off screen.
export function selectionFocusBBox() {
  if (S.selectedRenderRecord?.kind === 'pin') return S.selectedRenderRecord.pin.bbox;
  if (S.selectedRenderRecord?.bbox) return S.selectedRenderRecord.bbox;
  if (S.selectedNetKeys.size) {
    const rows = [];
    for (const key of S.selectedNetKeys) { const row = netRowByKey(key); if (row) rows.push(row); if (rows.length > 256) break; }
    return mergeBBoxes(rows);
  }
  if (S.selectedPhysicalShapeIndices.size) return mergeBBoxes(selectedNetShapes().slice(0, 4096));
  if (S.selectedHierarchyPaths.size && S.currentIndex) {
    return mergeBBoxes([...S.selectedHierarchyPaths].map((path) => S.currentIndex.instancesByPath.get(path)).filter(Boolean));
  }
  return null;
}
function netRowByKey(key) {
  if (!S.currentIndex) return null;
  if (!S.netRowIndex || S.netRowIndex.source !== S.currentIndex) S.netRowIndex = { source: S.currentIndex, map: new Map(S.currentIndex.netRows.map((row) => [row.key, row])) };
  return S.netRowIndex.map.get(key) || null;
}

function updateOffscreenArrows(container, viewportSize) {
  if (!container) return;
  const targets = [];
  const selection = selectionFocusBBox();
  if (selection) targets.push({ bbox: selection, kind: 'selection', title: 'Selection is outside the view · click to fly there' });
  const preview = S.previewTarget ? previewBBox() : null;
  if (preview) targets.push({ bbox: preview, kind: 'preview', title: 'Previewed result is outside the view' });
  const items = [];
  for (const target of targets) {
    const center = boxCenter(target.bbox);
    const world = new THREE.Vector3(worldX(center.x), stackHeight() * 0.5, worldZ(center.y));
    const point = projectToViewport(world);
    if (onScreen(point, viewportSize, 12)) continue;
    // Not when part of the box is on screen (a large net around the view).
    const corners = [[target.bbox.min[0], target.bbox.min[1]], [target.bbox.max[0], target.bbox.min[1]], [target.bbox.max[0], target.bbox.max[1]], [target.bbox.min[0], target.bbox.max[1]]]
      .map(([x, y]) => projectToViewport(new THREE.Vector3(worldX(x), stackHeight() * 0.5, worldZ(y))));
    if (corners.some((corner) => onScreen(corner, viewportSize, 0))) continue;
    items.push({ ...edgeArrow(point, viewportSize), target, tag: 'button' });
  }
  syncLabelElements(container, items, 'offscreen-arrow', (element, item) => {
    element.type = 'button';
    element.dataset.kind = item.target.kind;
    element.title = item.target.title;
    element.setAttribute('aria-label', item.target.title);
    element.style.transform = `translate(${Math.round(item.x)}px, ${Math.round(item.y)}px) rotate(${item.angle}rad)`;
    element.onclick = () => focusLayoutBBox(item.target.bbox, { animate: true });
  });
}
