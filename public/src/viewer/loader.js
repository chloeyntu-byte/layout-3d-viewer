// Layout loading pipeline: worker read, decode, prepare, activate.
import { buildLayoutIndexSteps } from '../model.js';
import { SRC_URL } from './dom.js';
import { S, app } from './state.js';
import { loadPhases, viewHistory } from './state.js';
import { byId, cellSearch, cellSelect, findInput, hierarchyDepthInput, libraryLabel, loadLibraryBtn } from './dom.js';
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
import { scheduleSearchIndex } from './find.js';
import { updateLayout } from './layout-update.js';
import { beginLayoutLoad, cancelCurrentLoad, entryKey, finishLayoutLoad, followOperation, mergeManifestEntry, renderCatalogOptions, selectTypedRecord } from './load-ui.js';
import { announceDrawing, beginLoadTask, endLoadTask, exportStep, finishLoadTask, loadStep, sliceSteps } from './load-task.js';

let lastFetchTiming = null;
let workerTiming = null;
// Fingerprints of the readings of server files, for the next reading of the same file (layout-delta.js).
const printsOf = new WeakMap();
let idleReader = null; // the worker of the last reading: its code is compiled, which is most of the time of the next one

// Reads and parses a layout in a module worker (public/src/layout-worker.js); the page receives the
// shapes in slices, each deserialised in its own task, instead of one long JSON.parse. Resolves to
// the parsed value. Rejects with `workerUnavailable` when no worker could run, so callers fall back
// to reading on the page. With `former` (the raw layout on screen) only what changed is handed over: the
// result has the unchanged shapes and parts of `former` in it, and its delta is in `layoutDeltas`.
export const layoutDeltas = new WeakMap(); // raw layout -> { idMap, added, removed, ids, same, former }
function readLayoutInWorker(request, signal, onProgress, former = null) {
  let worker = idleReader;
  idleReader = null;
  try {
    worker ||= new Worker(new URL('./layout-worker.js', SRC_URL), { type: 'module' });
  } catch (cause) {
    return Promise.reject(Object.assign(new Error(cause.message), { workerUnavailable: true }));
  }
  return new Promise((resolve, reject) => {
    let data = null;
    let shapes = null;
    let received = 0;
    let started = false;
    let same = [];
    const finish = (settle, value, reuse = false) => {
      worker.onmessage = worker.onerror = null;
      if (reuse && !idleReader) idleReader = worker; else worker.terminate();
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
        same = message.same || [];
        for (const part of same) data[part] = former[part];
        if (message.shapeCount >= 0) {
          shapes = new Array(message.shapeCount);
          data.shapes = shapes;
        }
      } else if (message.type === 'delta') {
        const { idMap, added, removed, items, ids } = message;
        const old = former.shapes;
        for (let index = 0; index < idMap.length; index += 1) if (idMap[index] >= 0) shapes[idMap[index]] = old[index];
        added.forEach((target, index) => { shapes[target] = items[index]; });
        layoutDeltas.set(data, { idMap, added, removed, ids, same, former });
        onProgress?.(shapes.length, shapes.length);
      } else if (message.type === 'prints') {
        printsOf.set(data, message.prints);
        if (request.url) workerTiming = message.timing;
      } else if (message.type === 'shapes') {
        const { items, offset } = message;
        for (let index = 0; index < items.length; index += 1) shapes[offset + index] = items[index];
        received += items.length;
        onProgress?.(received, shapes.length);
      } else if (message.type === 'done') {
        finish(resolve, data, true);
      } else if (message.type === 'error') {
        finish(reject, Object.assign(new Error(message.message), { stage: message.stage, status: message.status }));
      }
    };
    const baseline = former && Array.isArray(former.shapes) ? printsOf.get(former) : null;
    worker.postMessage(baseline ? { ...request, baseline } : request);
  });
}

const showReadProgress = (done, total) => { if (total > 0) loadStep('parse', { done, total }); };

export async function fetchLayout(entry, signal, former = null) {
  const requestedAt = performance.now();
  loadStep('read');
  const url = new URL(`../${entry.path}`, SRC_URL);
  try {
    const data = await readLayoutInWorker({ url: url.href, ...(former?.exportId ? { deltaUrl: new URL(`../../api/layouts/delta?${new URLSearchParams({ key: entryKey(entry), from: former.exportId })}`, SRC_URL).href } : {}) }, signal, showReadProgress, former);
    lastFetchTiming = { readMs: performance.now() - requestedAt, reader: layoutDeltas.has(data) ? 'worker-delta' : 'worker', ...workerTiming };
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

/** Has the server export an OA layout, or find the export it has; returns the manifest entry. */
export async function requestExport(record, refresh, signal, wanted = () => true) {
  let response;
  try {
    response = await fetch(new URL('../../api/layouts/prepare', SRC_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json', prefer: 'respond-async' },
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
  const answer = await response.json().catch(() => ({}));
  if (!response.ok && wanted() && !signal.aborted) throw responseError(answer, `OA preparation failed (${response.status})`);
  // Virtuoso may take minutes: the server answers with an operation that tells how far it is.
  const payload = answer.operationId ? await followOperation(answer, () => wanted() && !signal.aborted, { onProgress: exportStep, name: 'Layout export', minutes: 20 }) : answer;
  if (!payload || !wanted() || signal.aborted) return null;
  if (entryKey(payload.entry) !== record.key) throw codedError('E9003', 'OA preparation returned a different layout identity');
  record.entry = payload.entry;
  record.cacheState = 'ready';
  mergeManifestEntry(payload.entry);
  return payload.entry;
}

export async function prepareSelectedLayout(record, refresh, generation, signal) {
  if (!record) throw codedError('E2015', 'Select a layout cell');
  if (record.entry && record.cacheState === 'ready' && !refresh) return record.entry;
  if (record.sourceType !== 'oa') {
    if (record.entry) return record.entry;
    throw codedError('E7002', `${record.key} has no usable cache`);
  }
  if (!S.oaApiAvailable) throw codedError('E3001', 'OA one-click loading is unavailable in this server mode');
  const entry = await requestExport(record, refresh, signal, () => generation === S.loadGeneration && S.pendingLoadKey === record.key);
  if (entry) renderCatalogOptions(cellSearch?.value || '', record.key);
  return entry;
}

export async function loadSelectedCell(refresh = false) {
  selectTypedRecord();
  const key = cellSelect?.value || '';
  const record = S.layoutCatalog.get(key);
  if (!record) throw codedError('E2015', 'Select a layout cell');
  const generation = beginLayoutLoad(key);
  const startedAt = performance.now();
  beginLoadTask(`${refresh ? 'Refreshing' : 'Opening'} ${record.cell}`, { key, cancel: cancelCurrentLoad });
  try {
    const prepareRequest = new AbortController();
    S.prepareController = prepareRequest;
    const entry = await prepareSelectedLayout(record, refresh, generation, prepareRequest.signal);
    if (S.prepareController === prepareRequest) S.prepareController = null;
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key || !entry) return false;
    if (record.sourceType === 'oa') app.noteLoadStart(key); // the file may be new since beginLayoutLoad()
    const controller = new AbortController();
    S.loadController = controller;
    const data = await fetchLayout(entry, controller.signal);
    if (S.loadController === controller) S.loadController = null;
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key) return false;
    const activated = await activateLayout(data, entry.path, generation, startedAt);
    if (!activated || generation !== S.loadGeneration || S.pendingLoadKey !== key) return false;
    const url = new URL(window.location.href);
    url.searchParams.set('library', data.library || entry.library || '');
    url.searchParams.set('cell', data.cell);
    url.searchParams.set('view', data.view || entry.view || 'layout');
    if (entry.variant) url.searchParams.set('variant', entry.variant); else url.searchParams.delete('variant');
    window.history.replaceState(null, '', url);
    return true;
  } catch (error) {
    if (generation !== S.loadGeneration || S.pendingLoadKey !== key || error?.name === 'AbortError') return false;
    endLoadTask(error);
    if (errorDetails(error).code) throw error;
    throw codedError('E9001', `Layout activation failed: ${error.message}`, error);
  } finally {
    finishLayoutLoad(generation, key);
  }
}

async function decodeLocalFile(file) {
  try {
    const data = await readLayoutInWorker({ file }, null, showReadProgress);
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
  beginLoadTask(`Opening ${file.name}`, { key, cancel: cancelCurrentLoad });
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
    endLoadTask(error);
    throw error;
  } finally {
    finishLayoutLoad(generation, key);
  }
}

// Copies each input record (the display index decorates records in place and the raw objects must
// stay intact for the physical tracer), yielding between slices on large layouts. After a reload a shape
// that is as it was keeps the indexed record the scene already uses, or a copy of it under its new number.
function* copyInputRecords(records, target, delta, shown) {
  if (delta) {
    const { idMap } = delta;
    for (let index = 0; index < idMap.length; index += 1) {
      const now = idMap[index];
      if (now === index) target[now] = shown[index];
      else if (now >= 0) target[now] = { ...shown[index], shapeIndex: now };
    }
  }
  for (let index = 0; index < records.length; index += 1) {
    if ((index & 8191) === 0) yield { label: 'Reading shapes', done: index, total: records.length };
    if (!target[index]) target[index] = { ...records[index] };
  }
}

// `options` (a reload of the layout on screen, viewer/reload.js): { beforeCommit } is awaited right before the scene is swapped and
// { afterLoaded } runs right after it, before the first frame of the new scene. { changed } says what is
// new (reload.js, describeChange); extensions get it with 'layout:loaded'.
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
  const delta = layoutDeltas.get(rawData)?.former === S.currentElectricalData ? layoutDeltas.get(rawData) : null;
  if (delta && options.changed) {
    const current = () => generation === S.loadGeneration;
    try {
      const updated = await updateLayout(rawData, delta, { startedAt, phases, changed: options.changed, ready: async () => { await options.beforeCommit?.(); await announceDrawing(); }, current });
      if (updated) { options.afterLoaded?.(true); finishLoadTask(); }
      if (updated !== null) return updated;
    } catch (error) { // half-way: the long way below replaces everything
      console.warn('The layout could not be updated in place; it is built anew', error);
      if (delta.ids) rawData.shapes.forEach((shape, index) => { shape.id = delta.ids[index]; });
      layoutDeltas.delete(rawData);
      return activateLayout(rawData, sourceName, generation, startedAt, options);
    }
    phaseAt = performance.now();
  }
  // Everything up to the commit below is prepared off to the side: the live layout stays intact (and
  // is kept on cancel), and long passes run in slices so the page keeps painting and stays cancelable.
  S.layoutBuilding = true;
  try {
    let shapes = rawData.shapes;
    if (Array.isArray(rawData.shapes)) {
      shapes = new Array(rawData.shapes.length);
      if (!(await runBuildSliced(copyInputRecords(rawData.shapes, shapes, delta, S.currentData?.shapes), generation, sliceSteps('index', 0, 0.2)))) return false;
    }
    const normalized = completeRoutingStack({
      ...rawData,
      shapes,
      instances: delta?.same.includes('instances') ? S.currentData.instances
        : Array.isArray(rawData.instances) ? rawData.instances.map((instance) => ({ ...instance })) : rawData.instances,
    });
    if (!normalized.cell || !Array.isArray(normalized.shapes) || !Array.isArray(normalized.instances)) {
      throw codedError('E9003', 'Unsupported layout JSON: expected cell, shapes, and instances');
    }
    phase('normalizeMs');
    const bounds = computeBounds(normalized);
    const indexSteps = buildLayoutIndexSteps(normalized, delta && {
      index: S.currentIndex, added: delta.added, removedShapes: Array.from(delta.removed, (old) => S.currentData.shapes[old]),
      inPlace: delta.idMap.length === shapes.length && delta.idMap.every((now, old) => now === old || now < 0),
    });
    let index = null;
    const collectIndex = function* collectIndex() { index = yield* indexSteps; };
    if (!(await runBuildSliced(collectIndex(), generation, sliceSteps('index', 0.2, 1)))) return false;
    phase('indexMs');
    loadStep('shapes');
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (generation !== S.loadGeneration) return false;
    phaseAt = performance.now();
    const resolvedMeta = computeLayerMeta(normalized.layers || []);
    const plan = createBuildPlan(normalized, bounds, resolvedMeta.meta, resolvedMeta.fillColors);
    if (!(await runBuildSliced(prepareRoutingRecords(plan), generation, sliceSteps('shapes')))) return false;
    phase('prepareRoutingMs');
    const viaGrid = automaticViaLodFor(normalized, resolvedMeta.meta);
    const physical = physicalMode();
    loadStep('vias');
    if (!(await runBuildSliced(prepareConnectorRecords(plan, viaGrid, physical), generation, sliceSteps('vias')))) return false;
    phase('prepareConnectorMs');
    if (options.beforeCommit) await options.beforeCommit();
    await announceDrawing();
    if (generation !== S.loadGeneration) return false;

    const moved = !S.currentBounds || bounds.centerX !== S.currentBounds.centerX || bounds.centerY !== S.currentBounds.centerY;

    // ---- commit: swap the scene in one synchronous step ----
    if (delta) {
      // The former raw layout is given up here; its shapes live on under the numbers of the new file.
      if (delta.ids) for (let index = 0; index < delta.ids.length; index += 1) { rawData.shapes[index].id = delta.ids[index]; shapes[index].id = delta.ids[index]; }
      delta.former = null;
    }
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
    scheduleSearchIndex();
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
    phase('stateMs');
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
    if (options.changed) options.changed.recentred = moved;
    S.extensionHooks.layoutLoaded(options.changed || null); // extension-host hook: 'layout:loaded'
    if (options.afterLoaded) options.afterLoaded(); else app.noteLoaded();
    requestRender();
    finishLoadTask(`${normalized.shapes.length.toLocaleString('en-US')} shapes`);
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
