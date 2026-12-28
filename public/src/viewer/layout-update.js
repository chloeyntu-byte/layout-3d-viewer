// The short way of a reload: a layout that differs from the one on screen in a few shapes is taken over in
// place. Index, records and batches are changed where shapes came or went (model.js, scene-patch.js); camera,
// layers, section, selection and panels simply stay. All of it is one step on the page, so there is never a
// half-changed scene. Whatever this does not cover goes the long way (loader.js, activateLayout).
import { buildLayoutIndexSteps, normalizeShape } from '../model.js';
import { stackChanged } from '../layout-delta.js';
import { S, app, loadPhases } from './state.js';
import { byId, highlightSelect } from './dom.js';
import { computeBounds } from './util.js';
import { completeRoutingStack, normalizedLayerName, rebuildLayerMeta } from './layers.js';
import { selectionFilterActive, updateAllColors, updateMaterialState } from './colors.js';
import { rebuildGridAndAxes } from './scene-build.js';
import { patchScene } from './scene-patch.js';
import { requestRender, updateCameraClipping } from './render-loop.js';
import { schedulePickIndexWarmup } from './picking.js';
import { pinRenderRecord, rebuildPinMarkers } from './pins.js';
import { setNetRoots } from './selection.js';
import { updateStats } from './public-state.js';
import { prepareHooks } from './option-registry.js';
import { rebuildSectionOutline } from './section.js';
import { hideHoverTip } from './pointing.js';
import { findSamePin, updateReason } from './reload-state.js';
import { scheduleSearchIndex } from './find.js';
import { updateHighlightOptions, updateLayerPanel } from './panels/layers.js';
import { refreshHighlightedMasterPaths, updateHierarchyPanel } from './panels/hierarchy.js';
import { updateNetPanel } from './panels/nets.js';

function completed(generator) {
  let step = generator.next();
  while (!step.done) step = generator.next();
  return step.value;
}

// Did the shapes that stayed keep their order? (-1: gone)
function ascending(idMap) {
  let last = -1;
  for (const now of idMap) { if (now < 0) continue; if (now < last) return false; last = now; }
  return true;
}

// The new layout with the records of the scene for all shapes that are as they were.
function takenOver(rawData, delta) {
  const { idMap, added, same } = delta, shown = S.currentData;
  const shapes = new Array(rawData.shapes.length);
  for (let old = 0; old < idMap.length; old += 1) if (idMap[old] >= 0) shapes[idMap[old]] = shown.shapes[old];
  for (const index of added) shapes[index] = { ...rawData.shapes[index] };
  return completeRoutingStack({
    ...rawData, shapes,
    instances: same.includes('instances') ? shown.instances : (rawData.instances || []).map((instance) => ({ ...instance })),
  });
}

// What is selected or hidden and still exists stays so.
function keepSelection(pinsKept) {
  const index = S.currentIndex;
  const known = (key) => index.shapesByNet.has(key) || index.netGraph.has(key);
  const existing = (path) => path === index.rootPath || index.instancesByPath.has(path);
  if (S.netRoots.length) setNetRoots(S.netRoots.filter(known)); else S.selectedNetKeys = new Set([...S.selectedNetKeys].filter(known));
  S.selectedHierarchyPaths = new Set([...S.selectedHierarchyPaths].filter(existing));
  if (!existing(S.selectedInstancePath)) S.selectedInstancePath = '';
  const record = S.selectedRenderRecord;
  if (record?.kind === 'pin') {
    const pin = pinsKept ? record.pin : findSamePin(index.pins, record.pin);
    if (pin !== record.pin) S.selectedRenderRecord = pin ? pinRenderRecord(pin) : null;
  } else if (record?.batch?.disposed) {
    // The record is gone; a merged via that only lost or gained a member has a new one.
    const member = record.records?.find(({ source }) => S.currentData.shapes[source.shapeIndex] === source);
    const next = member ? S.shapeRecordIndex[member.source.shapeIndex] : null;
    S.selectedRenderRecord = (Array.isArray(next) ? next[0] : next) || null;
  }
  S.previewRecords = new Set();
  S.previewTarget = null;
  S.netGroupSignature = '';
  if (S.isolateState) {
    if (!index.instancesByPath.has(S.isolateState.path)) S.isolateState = null;
    S.forceFullColorRefresh = true;
  }
  S.focusDim = S.focusDim && selectionFilterActive();
}

/**
 * Takes over `rawData` with its `delta` (loader.js, layoutDeltas) in place. `ready` resolves when the scene may
 * change, `current` says whether this reload still counts then. Returns null when the layout has to go the long
 * way, false when it was superseded, true when it is on screen.
 */
export async function updateLayout(rawData, delta, { startedAt, changed, phases, ready, current }) {
  let phaseAt = performance.now();
  const phase = (name) => { const now = performance.now(); phases[name] = now - phaseAt; phaseAt = now; };
  const shown = S.currentData;
  const next = takenOver(rawData, delta);
  const bounds = computeBounds(next);
  const reason = updateReason({ delta, shown, next, before: S.currentBounds, after: bounds, stack: stackChanged(delta.former, rawData) });
  if (reason) { phases.rebuilt = reason; return null; }
  phase('normalizeMs');
  await ready();
  if (!current()) return false;
  phaseAt = performance.now();

  // ---- from here to the end nothing else runs ----
  const { idMap, added, same } = delta;
  const removed = Array.from(delta.removed, (index) => ({ index, shape: shown.shapes[index] }));
  // The middle of the scene stays where it is, even if the layout grew on one side.
  const { centerX, centerY } = S.currentBounds;
  const grown = ['minX', 'minY', 'maxX', 'maxY'].some((side) => bounds[side] !== S.currentBounds[side]);
  const pending = S.frameBase; // everything asked for below is either in the changed boxes or drawn over the layout
  let patch;
  S.layoutBuilding = true;
  try {
    S.extensionHooks.layoutCleared(); // extension-host hook: overlays of the former layout
    const { shapes } = next;
    if (delta.ids) for (let index = 0; index < shapes.length; index += 1) { const id = delta.ids[index]; rawData.shapes[index].id = id; shapes[index].id = id; }
    for (let index = 0; index < shapes.length; index += 1) shapes[index].shapeIndex = index;
    for (const index of added) normalizeShape(shapes[index], index);
    const index = completed(buildLayoutIndexSteps(next, { index: S.currentIndex, added, removedShapes: removed.map(({ shape }) => shape), inPlace: true, reordered: !ascending(idMap), same }));
    phase('indexMs');
    delta.former = null; // its shapes live on under the numbers of the new file
    S.currentData = next;
    S.currentElectricalData = rawData;
    S.currentBounds = { ...bounds, centerX, centerY };
    S.currentIndex = index;
    rebuildLayerMeta();
    patch = patchScene(next, { idMap, added, removed, instancesChanged: !same.includes('instances') });
    phase('patchMs');
  } finally { S.layoutBuilding = false; }

  if (grown) { rebuildGridAndAxes(); updateCameraClipping(); rebuildSectionOutline(); }
  keepSelection(same.includes('pins'));
  rebuildPinMarkers();
  if (patch.materials) updateMaterialState();
  updateAllColors();
  phase('colorsMs');
  scheduleSearchIndex();
  app.closeFindResults(false);
  hideHoverTip();
  updateLayerPanel();
  updateNetPanel();
  if (!same.includes('instances')) {
    const master = S.highlightedMasterKey;
    updateHighlightOptions();
    if (master && [...highlightSelect.options].some((option) => option.value === master)) { highlightSelect.value = master; S.highlightedMasterKey = master; refreshHighlightedMasterPaths(); }
    const depth = byId('hierarchyDepth');
    if (depth) { depth.max = String(S.currentIndex.maxDepth); depth.value = String(Math.min(S.currentIndex.maxDepth, Number(depth.value))); }
    updateHierarchyPanel();
  }
  updateStats();
  S.minimapState.dirty = true;
  S.screenOverlayDirty = true;
  phase('panelsMs');
  schedulePickIndexWarmup();
  for (const hook of prepareHooks) hook.run();
  S.frameBase = pending || patch.materials || grown;
  requestRender({ boxes: patch.boxes });
  S.lastGeometryBuildMs = phases.patchMs;
  S.lastLoadMs = phases.totalMs = performance.now() - startedAt;
  Object.assign(phases, { startedAt, finishedAt: performance.now(), batches: patch.batches });
  for (const key of Object.keys(loadPhases)) delete loadPhases[key];
  Object.assign(loadPhases, phases);
  changed.recentred = false;
  S.extensionHooks.layoutLoaded(changed);
  return true;
}
