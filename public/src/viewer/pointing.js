// Pointing core: hover tooltip, click/double-click/Alt picking and the context menu. The view options
// `hover`, `clickSelect` and `contextMenu` (options/*.js) switch them on and off.
import * as THREE from '../../vendor/three.module.min.js';
import { parentHierarchyPath, splitScopedNetKey } from '../model.js';
import { S, app } from './state.js';
import { byId, canvas, pickInfo, routingToggle, viewport } from './dom.js';
import { clamp, copyText, escapeHtml, fmt } from './util.js';
import { camera } from './scene-graph.js';
import { displayLayerName, normalizedLayerName } from './layers.js';
import { updateAllColors } from './colors.js';
import { updateLayerVisibility } from './scene-build.js';
import { pickBatch, pickNdc, pickRaycaster, pickRecordAt } from './picking.js';
import { rebuildPinMarkers } from './pins.js';
import { cancelPhysicalTrace, physicalMode, selectInstance, traceNet } from './selection.js';
import { traceFromShape } from './labels.js';
import { isolationHides, soloLayer } from './isolation.js';
import { placeSectionAt, sectionHidesPoint } from './section.js';
import { on } from './option-registry.js';

// ---- hover tooltip, click / double click / Alt+click, context menu -------------------------------
let altCycle = { x: -1, y: -1, index: 0 };

function shapeDescription(hit) {
  const record = hit.record;
  const shape = record.shape || record.source;
  const net = shape?.net || splitScopedNetKey(record.netKey).net || '';
  const size = `${fmt(record.bbox.max[0] - record.bbox.min[0])} × ${fmt(record.bbox.max[1] - record.bbox.min[1])} um`;
  const members = record.records?.length > 1 ? ` · ${record.records.length} merged` : '';
  return { layer: displayLayerName({ name: record.layer }), net, path: record.hierPath || S.currentIndex?.rootPath || '', size, members };
}

export function showHoverTip(hit, clientX, clientY) {
  const tip = byId('hoverTip');
  if (!tip) return;
  if (!hit) { tip.hidden = true; return; }
  if (tip.dataset.record !== String(hit.record.slot) + (hit.record.batch?.layer || '') || tip.hidden) {
  tip.dataset.record = String(hit.record.slot) + (hit.record.batch?.layer || '');
  const info = shapeDescription(hit);
  tip.innerHTML = `<strong>${escapeHtml(info.layer)}</strong> · ${info.net ? `<span class="tip-net">${escapeHtml(info.net)}</span>` : '<span class="tip-muted">no net name</span>'}<br><span class="tip-muted">${escapeHtml(info.path)} · ${escapeHtml(info.size)}${escapeHtml(info.members)}</span>`;
  }
  const rect = viewportClientRect();
  tip.hidden = false;
  const x = clamp(clientX - rect.left + 14, 4, Math.max(4, rect.width - 260));
  const y = clamp(clientY - rect.top + 16, 4, Math.max(4, rect.height - 60));
  tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}
function viewportClientRect() {
  if (!S.viewportRectCache) {
    const rect = viewport.getBoundingClientRect();
    S.viewportRectCache = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }
  return S.viewportRectCache;
}
window.addEventListener('scroll', () => { S.viewportRectCache = null; }, true);

export function hideHoverTip() {
  const tip = byId('hoverTip');
  if (tip) tip.hidden = true;
  S.lastHoverHit = null;
}

// Every visible routing/connector record under a client position, nearest first, one per batch.
function pickStackAt(clientX, clientY) {
  if (!S.currentData || !S.currentBounds || routingToggle?.checked === false) return [];
  const rect = canvas.getBoundingClientRect();
  pickNdc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  camera.updateMatrixWorld();
  pickRaycaster.setFromCamera(pickNdc, camera);
  const hits = [];
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    if (batch.disposed || S.layerVisibility.get(batch.layer) === false) continue;
    const best = pickBatch(batch, pickRaycaster.ray, { t: Infinity, record: null, batch: null });
    if (best.record && !(S.isolateState && isolationHides(best.record)) && !sectionHidesPoint(pickRaycaster.ray.at(best.t, new THREE.Vector3()))) hits.push(best);
  }
  hits.sort((first, second) => first.t - second.t);
  const seen = new Set();
  return hits.filter((hit) => !seen.has(hit.record) && seen.add(hit.record)).map((hit) => ({ record: hit.record, t: hit.t }));
}

export function visiblePickAt(clientX, clientY) {
  const hit = pickRecordAt(clientX, clientY);
  if (!hit) return null;
  if ((S.isolateState && isolationHides(hit.record)) || sectionHidesPoint(hit.worldPoint)) return pickStackAt(clientX, clientY)[0] || null;
  return hit;
}

function selectShapeRecord(record, options = {}) {
  if (!record) return;
  const shape = record.shape || record.source;
  if (record.netKey && !physicalMode()) {
    S.selectedHierarchyPaths.clear();
    traceNet(record.netKey, options.additive === true, record);
    pickInfo.textContent = `${displayLayerName({ name: record.layer })} · net ${splitScopedNetKey(record.netKey).net} @ ${record.hierPath || 'top'}`;
    return;
  }
  if (record.netKey && physicalMode() && options.additive !== true) {
    // Named net exists: select it (switches to Named nets like the net list does).
    S.selectedHierarchyPaths.clear();
    traceNet(record.netKey, false, record);
    return;
  }
  // No net name: select the shape; the inspector offers a physical trace from it (never automatic).
  cancelPhysicalTrace(true);
  if (!options.additive) { S.selectedNetKeys.clear(); S.selectedHierarchyPaths.clear(); }
  S.selectedInstancePath = '';
  S.selectedRenderRecord = record;
  rebuildPinMarkers();
  app.revealInspector();
  updateAllColors();
  pickInfo.textContent = `${displayLayerName({ name: record.layer })} shape without a net name${Number.isInteger(shape?.shapeIndex) ? ' · use Trace from shape' : ''}`;
}

function owningModulePath(record) {
  let path = record.hierPath || '';
  if (!S.currentIndex) return '';
  while (path && path !== S.currentIndex.rootPath && !S.currentIndex.instancesByPath.has(path)) path = parentHierarchyPath(path);
  return path;
}

export function handleCanvasClick(event) {
  if (!S.currentData) return;
  if (event.altKey) {
    // Alt+click: walk down through the shapes stacked under the cursor.
    const stack = pickStackAt(event.clientX, event.clientY);
    if (!stack.length) return;
    const same = Math.hypot(event.clientX - altCycle.x, event.clientY - altCycle.y) < 4;
    altCycle = { x: event.clientX, y: event.clientY, index: same ? (altCycle.index + 1) % stack.length : 0 };
    const record = stack[altCycle.index].record;
    cancelPhysicalTrace(true);
    S.selectedRenderRecord = record;
    S.selectedInstancePath = '';
    rebuildPinMarkers();
    app.revealInspector();
    updateAllColors();
    pickInfo.textContent = `Layer ${altCycle.index + 1}/${stack.length} under the cursor · ${displayLayerName({ name: record.layer })}${record.netKey ? ` · ${splitScopedNetKey(record.netKey).net}` : ''} · Alt+click again for the next one`;
    return;
  }
  if (!on.clickSelect) return;
  const hit = visiblePickAt(event.clientX, event.clientY);
  if (!hit) return;
  selectShapeRecord(hit.record, { additive: event.ctrlKey || event.metaKey });
}

export function handleCanvasDoubleClick(event) {
  const hit = visiblePickAt(event.clientX, event.clientY);
  if (!hit) return;
  const path = owningModulePath(hit.record);
  if (!path) return;
  selectInstance(path, !(event.ctrlKey || event.metaKey));
  const instance = S.currentIndex.instancesByPath.get(path);
  pickInfo.textContent = `Module ${path}${instance?.master?.cell ? ` · ${instance.master.cell}` : ''}`;
}


export function closeContextMenu() {
  for (const menu of [byId('contextMenu'), byId('hierarchyMenu')]) {
    if (menu && !menu.hidden) { menu.hidden = true; menu.textContent = ''; }
  }
}

// Fills and places a menu ([{ label, run, disabled? }]) at a client position inside `rect`.
function showMenu(menu, items, clientX, clientY, rect) {
  menu.textContent = '';
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.textContent = item.label;
    button.disabled = item.disabled === true;
    button.addEventListener('click', () => { closeContextMenu(); item.run(); });
    menu.append(button);
  }
  menu.hidden = false;
  const width = menu.offsetWidth || 220;
  const height = menu.offsetHeight || 240;
  menu.style.left = `${clamp(clientX - rect.left, 4, Math.max(4, rect.width - width - 4))}px`;
  menu.style.top = `${clamp(clientY - rect.top, 4, Math.max(4, rect.height - height - 4))}px`;
  menu.querySelector('button:not(:disabled)')?.focus();
}

// Menu of a hierarchy row (a separate element: the row lies outside the viewport).
export function openHierarchyMenu(menu, clientX, clientY, path) {
  const name = path.split('/').pop();
  const isRoot = path === S.currentIndex?.rootPath;
  const items = [{ label: `Select module ${name}`, run: () => selectInstance(path, true) }];
  if (!isRoot) items.push({ label: `Show only ${name}`, run: () => app.setIsolation({ mode: 'only', path, paths: new Set([path]) }) });
  items.push(...app.passiveMenuItems(path), { label: 'Copy path', run: () => copyText(path) });
  showMenu(menu, items, clientX, clientY, { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight });
}

export function openContextMenu(clientX, clientY, hit) {
  const menu = byId('contextMenu');
  if (!menu || !hit) return;
  const record = hit.record;
  const layer = normalizedLayerName(record.layer);
  const net = splitScopedNetKey(record.netKey).net;
  const module = owningModulePath(record);
  const shape = record.shape || record.source;
  const items = [
    { label: net ? `Select net ${net}` : 'Select net (no net name)', disabled: !record.netKey, run: () => { S.selectedHierarchyPaths.clear(); traceNet(record.netKey, false, record); } },
    { label: 'Add net to selection', disabled: !record.netKey, run: () => traceNet(record.netKey, true, record) },
    { label: 'Trace from this shape', disabled: !Number.isInteger(shape?.shapeIndex), run: () => traceFromShape(shape.shapeIndex) },
    { label: module && module !== S.currentIndex.rootPath ? `Select module ${module.split('/').pop()}` : 'Select module (top level)', disabled: !module, run: () => selectInstance(module, true) },
    ...app.passiveMenuItems(module, record.netKey),
    { label: `Show only ${displayLayerName({ name: layer })}`, run: () => soloLayer(layer) },
    { label: `Hide ${displayLayerName({ name: layer })}`, run: () => { updateLayerVisibility(layer, false); app.updateLayerPanel(); } },
    { label: 'Section here', run: () => placeSectionAt(hit.point || null, record) },
    { label: `Copy name${net ? ` (${net})` : ''}`, disabled: !net && !module, run: () => copyText(net || module) },
  ];
  showMenu(menu, items, clientX, clientY, viewport.getBoundingClientRect());
}
