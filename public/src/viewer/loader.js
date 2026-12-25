// Layout loading pipeline: worker read, decode, prepare, activate.
import { buildLayoutIndexSteps } from '../model.js';
import { buildSearchIndex } from '../search-index.js';
import { SRC_URL } from './dom.js';
import { S, app } from './state.js';
import { loadPhases, viewHistory } from './state.js';
import { byId, cellSearch, cellSelect, findInput, hierarchyDepthInput, libraryLabel, loadLibraryBtn, loadingText } from './dom.js';
import { codedError, computeBounds, errorDetails, responseError } from './util.js';
import { completeRoutingStack, computeLayerMeta, connectorSpan, defaultLayerVisibility, normalizedLayerName, rebuildLayerMeta } from './layers.js';
import { controls } from './controls.js';
import { beginFastMode } from './motion.js';
import { updateFade, updateMaterialState } from './colors.js';
import { requestRender } from './render-loop.js';
import { applyAutomaticViaLod, automaticViaLodFor, buildInstanceGeometry, clearLayoutScene, commitConnectorPlan, commitRoutingPlan, createBuildPlan, prepareConnectorRecords, prepareRoutingRecords, rebuildGridAndAxes, runBuildSliced, runBuildSync, viaMergeSize } from './scene-build.js';
import { schedulePickIndexWarmup } from './picking.js';
import { fitCamera } from './camera.js';
import { rebuildPinMarkers } from './pins.js';
import { cancelPhysicalTrace, physicalMode, setPhysicalTraceStatus } from './selection.js';
import { updateStats } from './public-state.js';
import { syncSectionControls } from './section.js';
import { prepareHooks } from './option-registry.js';
import { updateHighlightOptions, updateLayerPanel } from './panels/layers.js';
import { updateHierarchyPanel } from './panels/hierarchy.js';
import { updateNetPanel } from './panels/nets.js';
import { updateInspector } from './panels/inspector.js';
import { beginLayoutLoad, entryKey, finishLayoutLoad, hideLoading, mergeManifestEntry, renderCatalogOptions, selectTypedRecord, showLoading } from './load-ui.js';

let lastFetchTiming = null;

// Reads and parses a layout in a module worker (public/src/layout-worker.js); the page receives the
// shapes in slices, each deserialised in its own task, instead of one long JSON.parse. Resolves to
// the parsed value. Rejects with `workerUnavailable` when no worker could run, so callers fall back
// to reading on the page.
function readLayoutInWorker(request, signal, onProgress) {
  let worker;
  try {
    worker = new Worker(new URL('./layout-worker.js', SRC_URL), { type: 'module' });
  } catch (cause) {
    return Promise.reject(Object.assign(new Error(cause.message), { workerUnavailable: true }));
  }
  return new Promise((resolve, reject) => {
    let data = null;
    let shapes = null;
    let received = 0;
    let started = false;
    const finish = (settle, value) => {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
      settle(value);
    };
    const abort = () => finish(reject, new DOMException('Layout loading was canceled', 'AbortError'));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    worker.onerror = (event) => {
      event.preventDefault?.();
      finish(reject, Object.assign(new Error(event.message || 'Layout reader failed'), { workerUnavailable: !started }));
    };
    worker.onmessage = ({ data: message }) => {
      started = true;
      if (message.type === 'header') {
        data = message.data;
        if (message.shapeCount >= 0) {
          shapes = new Array(message.shapeCount);
          data.shapes = shapes;
        }
      } else if (message.type === 'shapes') {
        const { items, offset } = message;
        for (let index = 0; index < items.length; index += 1) shapes[offset + index] = items[index];
        received += items.length;
        onProgress?.(received, shapes.length);
      } else if (message.type === 'done') {
        finish(resolve, data);
      } else if (message.type === 'error') {
        finish(reject, Object.assign(new Error(message.message), { stage: message.stage, status: message.status }));
      }
    };
    worker.postMessage(request);
  });
}

function showReadProgress(label) {
  return (done, total) => {
    if (loadingText && total > 0) loadingText.textContent = `${label} · ${Math.round((done / total) * 100)}%`;
  };
}

export async function fetchLayout(entry, signal) {
  const requestedAt = performance.now();
  const url = new URL(`../${entry.path}`, SRC_URL);
  try {
    const data = await readLayoutInWorker({ url: url.href }, signal, showReadProgress(`Reading ${entry.cell || entry.path}`));
    lastFetchTiming = { readMs: performance.now() - requestedAt, reader: 'worker' };
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    if (error?.stage === 'status') throw codedError('E8006', `Layout fetch failed for ${entry.path} (${error.status})`);
    if (error?.stage === 'fetch') throw codedError('E8006', `Layout fetch failed for ${entry.path}: ${error.message}`, error);
    if (error?.stage === 'decode') throw codedError('E8006', `Layout JSON decode failed for ${entry.path}: ${error.message}`, error);
    if (!error?.workerUnavailable) throw codedError('E8006', `Layout fetch failed for ${entry.path}: ${error.message}`, error);
  }
  return fetchLayoutOnPage(entry, signal);
}

async function fetchLayoutOnPage(entry, signal) {
  let response;
  const requestedAt = performance.now();
  try {
    response = await fetch(new URL(`../${entry.path}`, SRC_URL), { cache: 'default', signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw codedError('E8006', `Layout fetch failed for ${entry.path}: ${error.message}`, error);
  }
  if (!response.ok) throw codedError('E8006', `Layout fetch failed for ${entry.path} (${response.status})`);
  try {
    const headersAt = performance.now();
    const data = await response.json();
    lastFetchTiming = { responseMs: headersAt - requestedAt, bodyAndParseMs: performance.now() - headersAt };
    return data;
  } catch (error) {
    throw codedError('E8006', `Layout JSON decode failed for ${entry.path}: ${error.message}`, error);
  }
}

export async function prepareSelectedLayout(record, refresh, generation, signal) {
  if (!record) throw codedError('E2015', 'Select a layout cell');
  if (record.entry && record.cacheState === 'ready' && !refresh) return record.entry;
  if (record.sourceType !== 'oa') {
    if (record.entry) return record.entry;
    throw codedError('E7002', `${record.key} has no usable cache`);
  }
  if (!S.oaApiAvailable) throw codedError('E3001', 'OA one-click loading is unavailable in this server mode');
  showLoading(`${refresh ? 'Refreshing' : 'Exporting'} ${record.key}`);
  let response;
  try {
    response = await fetch(new URL('../../api/layouts/prepare', SRC_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: S.librarySession?.sessionId || '',
        library: record.library,
        cell: record.cell,
        view: record.view,
        refresh,
      }),
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw codedError('E8006', `OA preparation request failed: ${error.message}`, error);
  }
  const payload = await response.json().catch(() => ({}));
  if (generation !== S.loadGeneration || S.pendingLoadKey !== record.key || signal.aborted) return null;
  if (!response.ok) throw responseError(payload, `OA preparation failed (${response.status})`);
  if (entryKey(payload.entry) !== record.key) throw codedError('E9003', 'OA preparation returned a different layout identity');
  record.entry = payload.entry;
  record.cacheState = 'ready';
  mergeManifestEntry(payload.entry);
  renderCatalogOptions(cellSearch?.value || '', record.key);
  return payload.entry;
}

export async function loadSelectedCell(refresh = false) {
  selectTypedRecord();
  const key = cellSelect?.value || '';
  const record = S.layoutCatalog.get(key);
  if (!record) throw codedError('E2015', 'Select a layout cell');
  const generation = beginLayoutLoad(key);
  const startedAt = performance.now();
  try {
    const prepareRequest = new AbortController();
    S.prepareController = prepareRequest;
    const entry = await prepareSelectedLayout(record, refresh, generation, prepareRequest.signal);
    if (S.prepareController === prepareRequest) S.prepareController = null;
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key || !entry) return false;
    const controller = new AbortController();
    S.loadController = controller;
    showLoading(`Loading ${entry.library || ''}/${entry.cell}/${entry.view || ''}`);
    const data = await fetchLayout(entry, controller.signal);
    if (S.loadController === controller) S.loadController = null;
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key) return false;
    const activated = await activateLayout(data, entry.path, generation, startedAt);
    if (!activated || generation !== S.loadGeneration || S.pendingLoadKey !== key) return false;
    const url = new URL(window.location.href);
    url.searchParams.set('library', data.library || entry.library || '');
    url.searchParams.set('cell', data.cell);
    url.searchParams.set('view', data.view || entry.view || 'layout');
    window.history.replaceState(null, '', url);
    return true;
  } catch (error) {
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key || error?.name === 'AbortError') return false;
    if (errorDetails(error).code) throw error;
    throw codedError('E9001', `Layout activation failed: ${error.message}`, error);
  } finally {
    finishLayoutLoad(generation, key);
  }
}

async function decodeLocalFile(file) {
  try {
    const data = await readLayoutInWorker({ file }, null, showReadProgress(`Opening ${file.name}`));
    lastFetchTiming = { reader: 'worker' };
    return data;
  } catch (error) {
    if (error?.stage === 'gzip') throw codedError('E8006', 'This browser cannot open gzip files directly');
    if (error?.stage === 'format') throw codedError('E8006', 'Expected VL3D JSON or JSON.GZ');
    if (error?.stage === 'decode') throw codedError('E8006', `Selected file is not valid JSON: ${error.message}`, error);
    if (!error?.workerUnavailable) throw error;
  }
  return decodeLocalFileOnPage(file);
}

async function decodeLocalFileOnPage(file) {
  const buffer = await file.arrayBuffer();
  let bytes = new Uint8Array(buffer);
  if (/\.gz$/i.test(file.name)) {
    if (typeof DecompressionStream !== 'function') throw codedError('E8006', 'This browser cannot open gzip files directly');
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const text = new TextDecoder().decode(bytes);
  if (!/^\s*[\[{]/.test(text)) throw codedError('E8006', 'Expected VL3D JSON or JSON.GZ');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw codedError('E8006', `Selected file is not valid JSON: ${error.message}`, error);
  }
}

export async function loadLocalFile(file) {
  if (!file) return false;
  const key = `local/${file.name}`;
  const generation = beginLayoutLoad(key);
  const startedAt = performance.now();
  showLoading(`Opening ${file.name}`);
  try {
    let data;
    try {
      data = await decodeLocalFile(file);
    } catch (error) {
      if (errorDetails(error).code) throw error;
      throw codedError('E8006', `Selected file could not be decoded: ${error.message}`, error);
    }
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key) return false;
    return await activateLayout(data, file.name, generation, startedAt);
  } catch (error) {
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key || error?.name === 'AbortError') return false;
    throw error;
  } finally {
    finishLayoutLoad(generation, key);
  }
}

// Copies each input record (the display index decorates records in place and the raw objects must
// stay intact for the physical tracer), yielding between slices on large layouts.
function* copyInputRecords(records, target) {
  for (let index = 0; index < records.length; index += 1) {
    if ((index & 8191) === 0) yield { label: 'Reading shapes', done: index, total: records.length };
    target[index] = { ...records[index] };
  }
}

// `options` (a reload of the layout on screen, viewer/reload.js): { quiet } keeps the scene in view
// instead of the loading card, { beforeCommit } is awaited right before the scene is swapped and
// { afterLoaded } runs right after it, before the first frame of the new scene.
export async function activateLayout(rawData, sourceName, generation, startedAt, options = {}) {
  if (Object.hasOwn(rawData || {}, 'units') && (typeof rawData.units !== 'string' || !['um', 'µm', 'μm'].includes(rawData.units.trim().toLowerCase()))) {
    throw codedError('E4003', "Viewer geometry requires micrometre units (um, µm or μm). Convert all XY coordinates, widths, extensions, bounding boxes and pin/instance geometry consistently; changing only the units label is insufficient. The current layout is kept.");
  }
  cancelPhysicalTrace(true);
  if (generation !== S.loadGeneration) return false;
  const phases = { beforeActivateMs: Math.max(0, performance.now() - startedAt), ...(lastFetchTiming || {}) };
  lastFetchTiming = null;
  let phaseAt = performance.now();
  const phase = (name) => { const now = performance.now(); phases[name] = (phases[name] || 0) + now - phaseAt; phaseAt = now; };
  // Everything up to the commit below is prepared off to the side: the live layout stays intact (and
  // is kept on cancel), and long passes run in slices so the page keeps painting and stays cancelable.
  S.layoutBuilding = true;
  try {
    let shapes = rawData.shapes;
    if (Array.isArray(rawData.shapes)) {
      shapes = new Array(rawData.shapes.length);
      if (!(await runBuildSliced(copyInputRecords(rawData.shapes, shapes), generation))) return false;
    }
    const normalized = completeRoutingStack({
      ...rawData,
      shapes,
      instances: Array.isArray(rawData.instances) ? rawData.instances.map((instance) => ({ ...instance })) : rawData.instances,
    });
    if (!normalized.cell || !Array.isArray(normalized.shapes) || !Array.isArray(normalized.instances)) {
      throw codedError('E9003', 'Unsupported layout JSON: expected cell, shapes, and instances');
    }
    phase('normalizeMs');
    const bounds = computeBounds(normalized);
    const indexSteps = buildLayoutIndexSteps(normalized);
    let index = null;
    const collectIndex = function* collectIndex() { index = yield* indexSteps; };
    if (!(await runBuildSliced(collectIndex(), generation, `${normalized.cell} · `))) return false;
    phase('indexMs');
    if (!options.quiet) showLoading(`Building GPU batches for ${normalized.cell}`);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (generation !== S.loadGeneration) return false;
    phaseAt = performance.now();
    const resolvedMeta = computeLayerMeta(normalized.layers || []);
    const plan = createBuildPlan(normalized, bounds, resolvedMeta.meta, resolvedMeta.fillColors);
    if (!(await runBuildSliced(prepareRoutingRecords(plan), generation, `${normalized.cell} · `))) return false;
    phase('prepareRoutingMs');
    const viaGrid = automaticViaLodFor(normalized, resolvedMeta.meta);
    const physical = physicalMode();
    if (!(await runBuildSliced(prepareConnectorRecords(plan, viaGrid, physical), generation, `${normalized.cell} · `))) return false;
    phase('prepareConnectorMs');
    if (options.beforeCommit) await options.beforeCommit();
    if (generation !== S.loadGeneration) return false;

    // ---- commit: swap the scene in one synchronous step ----
    S.currentData = normalized;
    S.currentElectricalData = rawData;
    viewHistory.length = 0;
    if (byId('backViewBtn')) byId('backViewBtn').disabled = true;
    if (byId('sceneGuide')) byId('sceneGuide').hidden = true;
    if (byId('pinSearch')) byId('pinSearch').value = '';
    S.currentSourceName = sourceName;
    S.currentExampleId = S.pendingLoadKey.startsWith('example/') ? S.pendingLoadKey.slice(8) : '';
    libraryLabel.textContent = `${rawData.cell} · ${rawData.library || 'layout file'}`;
    libraryLabel.title = sourceName;
    libraryLabel.classList.add('is-loaded');
    loadLibraryBtn.textContent = 'Change source';
    S.currentBounds = bounds;
    S.layerVisibility = new Map(S.currentData.layers.map((layer) => [
      normalizedLayerName(layer.name),
      defaultLayerVisibility(layer),
    ]));
    rebuildLayerMeta();
    S.currentIndex = index;
    S.searchIndex = buildSearchIndex(S.currentIndex, app.searchExtras());
    if (findInput) { findInput.disabled = false; findInput.value = ''; }
    app.closeFindResults();
    S.selectedHierarchyPaths = new Set();
    S.selectedNetKeys = new Set();
    S.selectedInstancePath = '';
    S.selectedRenderRecord = null;
    S.highlightedMasterKey = '';
    S.highlightedMasterPaths = new Set();
    app.resetUxStateForLayout();
    if (hierarchyDepthInput) {
      hierarchyDepthInput.max = String(S.currentIndex.maxDepth);
      hierarchyDepthInput.value = String(Math.min(S.currentIndex.maxDepth, 3));
    }
    phase('searchIndexMs');
    const buildStartedAt = performance.now();
    window.clearTimeout(S.fastModeTimer);
    S.fastMode = false;
    S.focusDim = false;
    S.extensionHooks.layoutCleared(); // extension-host hook: drop per-layout overlays before the scene is rebuilt
    clearLayoutScene();
    phase('clearSceneMs');
    commitRoutingPlan(plan);
    phase('commitRoutingMs');
    applyAutomaticViaLod();
    if (viaMergeSize() !== viaGrid || physicalMode() !== physical) {
      runBuildSync(prepareConnectorRecords(plan, viaMergeSize(), physicalMode()));
    }
    commitConnectorPlan(plan);
    phase('commitConnectorMs');
    buildInstanceGeometry();
    commitLayerTransformsQuietly();
    rebuildPinMarkers();
    S.forceFullColorRefresh = false;
    S.lastColorBaseMode = 'normal';
    S.styledRecords = new Set();
    updateFade();
    S.cachedVisibleRecords = -1;
    rebuildGridAndAxes();
    if (controls.autoRotate) beginFastMode();
    phase('commitMs');
    S.lastGeometryBuildMs = performance.now() - buildStartedAt + (phases.prepareRoutingMs || 0) + (phases.prepareConnectorMs || 0);
    S.lastLoadMs = performance.now() - startedAt;
    updateLayerPanel();
    updateHighlightOptions();
    updateHierarchyPanel();
    updateNetPanel();
    updateMaterialState();
    updateStats();
    updateInspector();
    fitCamera();
    hideLoading();
    phase('panelsMs');
    schedulePickIndexWarmup();
    for (const hook of prepareHooks) hook.run(); // idle-time preparation of enabled view options
    syncSectionControls();
    phases.totalMs = performance.now() - startedAt;
    phases.startedAt = startedAt;
    phases.finishedAt = performance.now();
    Object.keys(loadPhases).forEach((key) => delete loadPhases[key]);
    Object.assign(loadPhases, phases);
    window.__VL3D_APP_BOOTING = false;
    setPhysicalTraceStatus(physicalMode() ? 'Select a pin to trace connected geometry.' : 'Named nets follow exported electrical metadata.');
    S.extensionHooks.layoutLoaded(); // extension-host hook: 'layout:loaded'
    if (options.afterLoaded) options.afterLoaded(); else app.noteLoaded();
    requestRender();
    return true;
  } finally {
    S.layoutBuilding = false;
  }
}

// Connector groups were prepared at the Z scale of the moment; if the slider moved while a load was
// being prepared, bring their transforms to the current value (same rule as commitLayerTransforms).
function commitLayerTransformsQuietly() {
  for (const [layer, group] of S.connectorLayerGroups) {
    const baseSpan = group.userData.baseSpan;
    const span = connectorSpan(layer);
    if (!baseSpan) continue;
    const baseHeight = Math.max(0.01, baseSpan.top - baseSpan.bottom);
    const height = Math.max(0.01, span.top - span.bottom);
    const scaleY = height / baseHeight;
    group.scale.y = scaleY;
    group.position.y = (span.bottom + height / 2) - (baseSpan.bottom + baseHeight / 2) * scaleY;
  }
}
