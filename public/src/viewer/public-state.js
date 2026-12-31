// Stats line, performance line and window.__VL3D_STATE / __VL3D_PERF.
import { updateHiddenGuide } from './hidden-guide.js';
import { S, app } from './state.js';
import { loadPhases } from './state.js';
import { cellStats, instancesToggle, performanceInfo, pinsToggle, routingToggle, rulerInfo, technologyNotice, themeSelect, viaMergeValue } from './dom.js';
import { fmt } from './util.js';
import { selectedPaletteName } from './theme.js';
import { renderer } from './renderer.js';
import { camera, pinRoot } from './scene-graph.js';
import { payloadWarningText } from './layers.js';
import { controls } from './controls.js';
import { sectionState } from './shader-state.js';
import { currentLayoutKey, viaMergeSize } from './scene-build.js';
import { pinScreenPoint, visiblePinRecords } from './pins.js';
import { physicalMode } from './selection.js';

// Load-phase timings and renderer counters for benchmarks (additive, read-only snapshot).
window.__VL3D_PERF = {
  get load() { return { ...loadPhases }; },
  get find() { return { lastSearchMs: S.lastFindMs, lastOutlineMs: S.lastOutlineMs, ...S.frameTail }; },
  // How the last frame was drawn (view option render.base-cache); null while that option is off.
  get frame() { return S.lastFrame ? { ...S.lastFrame } : null; },
  renderer() {
    return { calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures, programs: renderer.info.programs?.length || 0,
      batches: { shape: S.surfaceBatches.length, polygon: S.polygonBatches.length, connector: S.connectorBatches.length, instance: S.instanceBatch ? 1 : 0 } };
  },
};

// Inspection hook returns screen coordinates only; tracing still uses raw figures.
window.__VL3D_PIN_SCREEN_POINTS = () => visiblePinRecords().map((pin) => ({ figureIndex: pin.figureIndex, terminal: pin.terminal, hierPath: pin.hierPath, ...pinScreenPoint(pin) }));

export function updateViaMergeLabel(rendered = null, source = null) {
  if (!viaMergeValue) return;
  const size = viaMergeSize();
  // The physical trace keeps exact vias (connector merging does not apply in that mode).
  const mode = physicalMode() ? 'Exact vias (physical trace)' : size <= 0 ? 'Exact vias' : `${fmt(size)} um LOD grid`;
  viaMergeValue.textContent = rendered != null && source != null && rendered !== source
    ? `${mode} · ${rendered}/${source}`
    : mode;
}

export function updateStats() {
  if (!S.currentData || !S.currentIndex) return;
  const exportStatus = S.currentData.exportStatus || {};
  const incomplete = exportStatus.truncated || exportStatus.depthLimited ? ' · incomplete export' : '';
  const warnings = [
    S.currentData.approximateStackWarning,
    S.currentData.unclassifiedLayerWarning,
    payloadWarningText(S.currentData),
  ].filter(Boolean);
  // One word each in the line; the full sentences are in its tooltip.
  const brief = [S.currentData.approximateStackWarning && 'approximate heights', S.currentData.unclassifiedLayerWarning && 'unknown layers hidden', payloadWarningText(S.currentData) && 'import notes'].filter(Boolean);
  const counted = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const stated = [['shapes', 'route'], ['instances', 'instance'], ['pins', 'pin']]
    .map(([list, noun]) => ({ noun, there: (S.currentData[list] || []).length, said: S.currentData[`${noun === 'route' ? 'shape' : noun}Count`] }))
    .filter(({ there, said }) => Number.isInteger(said) && said !== there);
  if (stated.length) {
    brief.push('counts differ');
    warnings.push(`The file announces ${stated.map(({ noun, said }) => counted(said, noun)).join(', ')}, but holds ${stated.map(({ noun, there }) => counted(there, noun)).join(', ')}. What it holds is shown.`);
  }
  const warningText = brief.length ? ` · ⚠ ${brief.join(', ')}` : '';
  const visibleLayers = S.currentData.layers.filter((layer) => S.layerVisibility.get(layer.name) !== false).length;
  cellStats.textContent = `${S.currentIndex.displayName} · ${counted(S.currentData.shapes.length, 'route')} · ${counted(S.currentData.instances.length, 'instance')} · ${counted(S.currentIndex.pins.length, 'pin')} · ${visibleLayers}/${S.currentData.layers.length} layers${incomplete}${warningText}`;
  cellStats.title = [cellStats.textContent, ...warnings].join('\n');
  updateHiddenGuide();
  rulerInfo.textContent = `${fmt(S.currentBounds.sizeX)} × ${fmt(S.currentBounds.sizeY)} um · FOV ${fmt(camera.fov)}° · ${{ oa: 'connections from OA', none: 'no connection data' }[S.currentIndex.connectivityMode] || 'estimated connections'}`;
  if (technologyNotice) {
    technologyNotice.hidden = !S.currentData.approximateStackWarning;
    technologyNotice.textContent = S.currentData.approximateStackWarning || '';
  }
}

export function updatePerformanceInfo(force = false) {
  if (!performanceInfo) return;
  const now = performance.now();
  if (!force && S.fastMode && now - S.lastPerformanceUiAt < 120) return;
  S.lastPerformanceUiAt = now;
  const mode = S.fastMode ? 'FAST' : 'FULL';
  performanceInfo.textContent = `${mode} · load ${Math.round(S.lastLoadMs)} ms · build ${Math.round(S.lastGeometryBuildMs)} ms · render ${fmt(S.lastRenderMs)} ms · ${S.lastRenderCalls} calls · ${S.lastRenderTriangles.toLocaleString()} tris${S.lastColorUpdateMs ? ` · color ${fmt(S.lastColorUpdateMs)} ms` : ''}${S.lastPickMs ? ` · pick ${fmt(S.lastPickMs)} ms` : ''}`;
}

// Cached: invalidated (cachedVisibleRecords = -1) by builds and visibility / display toggles.
function visibleRecordCount() {
  if (S.cachedVisibleRecords >= 0) return S.cachedVisibleRecords;
  let total = 0;
  if (routingToggle?.checked !== false) {
    for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
      if (S.layerVisibility.get(batch.layer) !== false) total += batch.records.length;
    }
  }
  if (instancesToggle?.checked === true) total += S.instanceBatch?.records.length || 0;
  S.cachedVisibleRecords = total;
  return total;
}

function recordCount(batches) {
  let total = 0;
  for (const batch of batches) total += batch.records.length;
  return total;
}
let cachedTraceIndexSource = null;
let cachedTraceIndexSize = -1;
let cachedTraceIndices = [];
function tracedIndexSample() {
  if (cachedTraceIndexSource !== S.selectedPhysicalShapeIndices || cachedTraceIndexSize !== S.selectedPhysicalShapeIndices.size) {
    cachedTraceIndexSource = S.selectedPhysicalShapeIndices;
    cachedTraceIndexSize = S.selectedPhysicalShapeIndices.size;
    cachedTraceIndices = [...S.selectedPhysicalShapeIndices].slice(0, 500);
  }
  return cachedTraceIndices;
}

// Nothing is moving and no frame is waiting: what is on screen is the final picture.
function pictureSettled() {
  return !S.renderPending && !controls.autoRotate && S.flightFrame == null && !S.fastMode && !S.layerAdjusting;
}

export function updatePublicState() {
  if (!S.currentData || !S.currentIndex) return;
  // During orbit/zoom the state object is rebuilt at most ~7 times a second instead of every frame.
  const now = performance.now();
  if (S.fastMode && now - S.lastPublicStateAt < 150) return;
  S.lastPublicStateAt = now;
  window.__VL3D_STATE = {
    library: S.currentData.library,
    cell: S.currentData.cell,
    view: S.currentData.view,
    source: S.currentSourceName,
    shapeMeshes: recordCount(S.surfaceBatches) + recordCount(S.polygonBatches),
    connectorMeshes: recordCount(S.connectorBatches),
    totalShapes: S.currentData.shapes.length,
    sourceShapeCount: S.currentData.sourceShapeCount ?? S.currentData.shapeCount ?? S.currentData.shapes.length,
    layers: S.currentData.layers.length,
    pins: S.currentIndex.pins.length,
    globalPinMarkers: S.currentIndex.pins.length,
    visiblePinMarkers: pinsToggle?.checked !== false && pinRoot.visible ? S.renderedPinMarkerCount : 0,
    pinsVisible: pinsToggle?.checked !== false && pinRoot.visible && S.renderedPinMarkerCount > 0,
    connections: S.currentIndex.connections.length,
    connectivityMode: S.currentIndex.connectivityMode,
    selectedInstances: S.selectedHierarchyPaths.size,
    selectedNets: S.selectedNetKeys.size,
    physicalTraceMode: physicalMode(),
    physicalTracePending: Boolean(S.physicalTraceController),
    physicalTraceStatus: S.physicalTraceResult?.status || '',
    physicalTraceShapes: S.selectedPhysicalShapeIndices.size,
    physicalTraceShapeIndices: tracedIndexSample(),
    camera: { position: camera.position.toArray(), target: controls.target.toArray() },
    viewport: { width: S.viewportWidth, height: S.viewportHeight },
    selectedPin: S.selectedRenderRecord?.kind === 'pin' ? { terminal: S.selectedRenderRecord.pin.terminal, hierPath: S.selectedRenderRecord.pin.hierPath, figureIndex: S.selectedRenderRecord.pin.figureIndex, bbox: S.selectedRenderRecord.pin.bbox } : null,
    instanceOverlays: S.instanceBatch?.records.length || 0,
    drawCalls: S.lastRenderCalls,
    triangles: S.lastRenderTriangles,
    renderMs: S.lastRenderMs,
    colorMs: S.lastColorUpdateMs,
    palette: selectedPaletteName(),
    theme: themeSelect?.value === 'light' ? 'light' : 'dark',
    navigation: { ...S.navigationSettings },
    renderSerial: S.renderSerial,
    fastMode: S.fastMode,
    fastDraftLayers: S.fastDraftLayerCount,
    viaMerge: viaMergeSize(),
    layerAdjusting: S.layerAdjusting,
    preparePending: Boolean(S.prepareController),
    pendingLayoutKey: S.pendingLoadKey,
    selectedLayoutKey: currentLayoutKey(),
    highlightedMasterKey: S.highlightedMasterKey,
    highlightedMasterInstances: S.highlightedMasterPaths.size,
    loadMs: S.lastLoadMs,
    buildMs: S.lastGeometryBuildMs,
    get idleRender() { return pictureSettled(); }, // a getter: also right between a request and its frame
    visibleRecords: visibleRecordCount(),
    // Find / pointing / view tools (additive).
    previewRecords: S.previewRecords.size,
    previewKind: S.previewTarget?.kind || '',
    netGroups: S.netGroupCount,
    netRoots: S.netRoots.length,
    selectedShape: S.selectedRenderRecord && S.selectedRenderRecord.kind !== 'pin' ? { layer: S.selectedRenderRecord.layer, netKey: S.selectedRenderRecord.netKey || '', hierPath: S.selectedRenderRecord.hierPath || '' } : null,
    section: { enabled: sectionState.enabled, angleDeg: sectionState.angleDeg, offset: sectionState.enabled ? app.sectionOffset() : null, flip: sectionState.flip, ghost: sectionState.ghost },
    isolate: S.isolateState ? { mode: S.isolateState.mode, path: S.isolateState.path } : null,
    layerSolo: S.layerSoloState?.layer || '',
    explode: S.explodeState.amount,
    screenLabels: S.screenLabelCount,
    findMs: S.lastFindMs,
  };
}
