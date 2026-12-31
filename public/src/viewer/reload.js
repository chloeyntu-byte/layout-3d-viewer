// Reload when the file behind the opened layout changes: asks the local server now and then, reads
// the new data beside the running scene and swaps it in with the camera, layers, selection, section and
// analysis mode as they were. A file that cannot be read leaves the scene alone. The view option
// `reload.auto` (options/reload.js) decides between reloading, telling and not looking at all.
import { S, app, viewHistory } from './state.js';
import { SRC_URL, byId, highlightSelect } from './dom.js';
import { codedError, errorDetails, responseError } from './util.js';
import { camera } from './scene-graph.js';
import { defaultLayerVisibility, normalizedLayerName } from './layers.js';
import { controls } from './controls.js';
import { updateAllColors } from './colors.js';
import { runBuildSliced } from './scene-build.js';
import { applyViewState, captureViewState } from './bookmarks.js';
import { layoutLabels } from './labels.js';
import { refreshHighlightedMasterPaths, updateHierarchyPanel } from './panels/hierarchy.js';
import { changedNames, mapRuns, stackChanged } from '../layout-delta.js';
import { scopedNetKey } from '../model.js';
import { activateLayout, fetchLayout, layoutDeltas, requestExport } from './loader.js';
import { beginLayoutLoad, cancelCurrentLoad, exactCachedRecord, finishLayoutLoad, followOperation, mergeManifestEntry } from './load-ui.js';
import { beginLoadTask, endLoadTask, importStep } from './load-task.js';
import { compareLayouts, findSamePin, findSameShape, hiddenAfterReload, recentred, reloadStep, stateId } from './reload-state.js';

const LOOK_MS = 500;
const LOOK_AGAIN_MS = 100;
const watched = { key: '', known: '', failed: '', kind: '', loading: false };
let mode = 'off';
let timer = null;
let early = null; // { key, state } requested when a load began: its revision is the one being loaded

async function lookAt(key) {
  try {
    const query = new URLSearchParams({ key, ...(S.librarySession?.sessionId ? { session: S.librarySession.sessionId } : {}) });
    const response = await fetch(new URL(`../../api/layouts/watch?${query}`, SRC_URL), { cache: 'no-store' });
    return response.ok ? await response.json() : null;
  } catch { return null; } // static deployment, or the server is gone for the moment
}

// ---- status button -------------------------------------------------------------------------------------
function show(state, text = 'Reload', title = 'Read the layout file again; view, selection and analysis mode stay') {
  const button = byId('reloadStatus');
  if (!button) return;
  const visible = Boolean(watched.key);
  button.hidden = !visible;
  button.closest('.statusbar')?.classList.toggle('has-reload', visible);
  button.dataset.state = state;
  button.textContent = text;
  button.title = title;
  button.disabled = state === 'loading';
}
// An OA export whose library the server cannot look at: what is on screen may be older than the library.
const unseen = (state) => state?.kind === 'oa' && !state.sourceRevision;
const UNSEEN = 'The OA library of this export is not available here: changes saved in it are not seen. Open it with Load, OA library, to export it again';
const clock = () => new Date().toLocaleTimeString('en-GB');

// ---- looking -------------------------------------------------------------------------------------------
const busy = () => controls.isInteracting() || S.flightFrame != null || S.layerAdjusting || (S.fastMode && !controls.autoRotate) || Boolean(S.pendingLoadKey);

function schedule(delay = LOOK_MS) {
  window.clearTimeout(timer);
  timer = null;
  if (mode !== 'off' && watched.key && !document.hidden) timer = window.setTimeout(look, delay);
}

async function look() {
  timer = null;
  const { key } = watched;
  if (watched.loading || S.pendingLoadKey) { schedule(LOOK_AGAIN_MS); return; }
  const state = await lookAt(key);
  if (key !== watched.key || watched.loading || mode === 'off') return;
  const step = reloadStep({ mode, state, known: watched.known, failed: watched.failed, busy: busy() });
  if (step.action === 'reload') { await reloadLayout(state); return; }
  if (step.action === 'ask') {
    show('changed', state.kind === 'oa' && step.reason === 'source' ? 'source changed — refresh' : 'file changed — reload',
      state.kind === 'oa' ? 'The OA layout is newer than this export. Click to export and reload it' : undefined);
  }
  schedule(step.action === 'wait' ? LOOK_AGAIN_MS : LOOK_MS);
}

/** Called by beginLayoutLoad() with the key being loaded. */
export function noteLoadStart(key) {
  early = watched.loading || !key || /^(local|stream)\//.test(key) ? null : { key, state: lookAt(key) };
}

/** Called after every activated layout. */
async function noteLoaded() {
  const key = S.extensionHooks.serverLayoutKey() || '';
  Object.assign(watched, { key: '', known: '', failed: '', kind: '' });
  schedule();
  show('hidden');
  if (!key) return;
  const data = S.currentData;
  const state = (early?.key === key && await early.state) || await lookAt(key);
  early = null;
  if (!state || data !== S.currentData) return;
  Object.assign(watched, { key, known: state.revision, kind: state.kind });
  show('idle', unseen(state) ? 'Read export again' : undefined, unseen(state) ? UNSEEN : undefined);
  schedule();
}

// ---- keeping the view -------------------------------------------------------------------------------------
function captureForReload() {
  const record = S.selectedRenderRecord;
  const shape = record && record.kind !== 'pin' ? record.shape || record.source : null;
  return {
    view: captureViewState(''), bounds: S.currentBounds, visibility: new Map(S.layerVisibility), solo: S.layerSoloState, focusDim: S.focusDim,
    position: camera.position.toArray(), target: controls.target.toArray(), history: viewHistory.map((entry) => ({ position: entry.position.clone(), target: entry.target.clone() })),
    pin: record?.kind === 'pin' ? { ...record.pin } : null,
    shape: shape ? { layer: shape.layer, netKey: shape.netKey, hierPath: shape.hierPath, bbox: shape.bbox } : null,
    instancePath: S.selectedInstancePath, textLabels: S.showTextLabels, master: S.highlightedMasterKey, depth: byId('hierarchyDepth')?.value,
  };
}

function restoreAfterReload(saved, traced) {
  const move = (position) => recentred(position, saved.bounds, S.currentBounds);
  const pin = findSamePin(S.currentIndex.pins, saved.pin);
  const visibleNow = S.currentData.layers.map((layer) => [normalizedLayerName(layer.name), S.layerVisibility.get(normalizedLayerName(layer.name)) !== false]);
  applyViewState({
    ...saved.view, pin: pin ? pin.figureIndex : null, hiddenLayers: hiddenAfterReload(saved.visibility, visibleNow),
    camera: { ...saved.view.camera, position: move(saved.position), target: move(saved.target) },
  });
  viewHistory.length = 0;
  for (const entry of saved.history) viewHistory.push({ position: entry.position.fromArray(move(entry.position.toArray())), target: entry.target.fromArray(move(entry.target.toArray())) });
  if (byId('backViewBtn')) byId('backViewBtn').disabled = !viewHistory.length;
  S.layerSoloState = saved.solo && S.layerMeta.has(saved.solo.layer) ? saved.solo : null;
  if (S.currentIndex.instancesByPath.has(saved.instancePath)) S.selectedInstancePath = saved.instancePath;
  const shape = findSameShape(S.currentData.shapes, saved.shape);
  const record = shape ? S.shapeRecordIndex[shape.shapeIndex] : null;
  if (record) S.selectedRenderRecord = Array.isArray(record) ? record[0] : record;
  if (saved.master && highlightSelect && [...highlightSelect.options].some((option) => option.value === saved.master)) {
    highlightSelect.value = saved.master;
    S.highlightedMasterKey = saved.master;
    refreshHighlightedMasterPaths();
  }
  if (S.showTextLabels !== saved.textLabels && layoutLabels().length) {
    S.showTextLabels = saved.textLabels;
    if (byId('textLabelsToggle')) byId('textLabelsToggle').checked = saved.textLabels;
  }
  const depth = byId('hierarchyDepth');
  if (depth && saved.depth) { depth.value = String(Math.min(Number(depth.max) || 0, Number(saved.depth))); updateHierarchyPanel(); }
  S.focusDim = saved.focusDim && S.focusDim;
  S.forceFullColorRefresh = true;
  S.screenOverlayDirty = true;
  updateAllColors();
  // A physical trace belongs to the old geometry: trace the same pin again.
  if (traced && pin) app.startPhysicalTrace();
}

// ---- reloading ----------------------------------------------------------------------------------------------
async function readNew(state, signal) {
  const { key } = watched;
  if (key.startsWith('example/')) {
    const response = await fetch(new URL(`../../api/examples/${encodeURIComponent(key.slice(8))}`, SRC_URL), { cache: 'no-store', signal });
    if (!response.ok) throw responseError(await response.json().catch(() => ({})), 'The example is unavailable');
    return { data: await response.json(), entry: null };
  }
  const record = S.layoutCatalog.get(key) || exactCachedRecord(key);
  let entry = record?.entry;
  if (state.sourceChanged && state.kind === 'stream') {
    const response = await fetch(new URL('../../api/layouts/reimport', SRC_URL), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }), signal });
    const operation = await response.json().catch(() => ({}));
    if (!response.ok) throw responseError(operation, `Layout import failed (${response.status})`);
    entry = (await followOperation(operation, () => !signal.aborted, { onProgress: importStep }))?.entry;
  } else if (state.sourceChanged && state.kind === 'oa') {
    if (!record) throw codedError('E2015', 'Load the library again: this page no longer has its cell list');
    // Also in a page opened by its address, without a library: the server knows how the layout was exported.
    show('loading', 'exporting…'); // the scene stays usable
    entry = await requestExport(record, true, signal);
  }
  if (signal.aborted) throw new DOMException('Reload was cancelled', 'AbortError');
  if (!entry?.path) throw codedError('E8006', 'The layout is no longer listed by the server');
  mergeManifestEntry(entry);
  return { data: await fetchLayout(entry, signal, S.currentElectricalData), entry };
}

// What the 'layout:reloaded' event says (docs/EXTENSION_API.md, "What changed in a reload").
function* describeChange(before, after) {
  const delta = layoutDeltas.get(after);
  // Read without a delta (first reading was not in a worker, or most of the layout is new): names only.
  if (!delta) return { ...(yield* compareLayouts(before, after)), nets: null, shapes: null, idMap: null, runs: null, parts: null };
  const cellOf = (layout) => {
    let cells = null;
    return (shape) => String(shape.ownerCell || (cells ||= new Map((layout.instances || []).map((instance) => [instance.hierPath, instance.master?.cell || '']))).get(shape.hierPath) || layout.cell || '');
  };
  const gone = Array.from(delta.removed, (index) => before.shapes[index]), fresh = Array.from(delta.added, (index) => after.shapes[index]);
  const old = changedNames(gone, cellOf(before)), now = changedNames(fresh, cellOf(after));
  const netsOf = (shapes) => new Set(shapes.map((shape) => scopedNetKey(shape.hierPath, shape.net)).filter(Boolean));
  const both = (first, second) => [...new Set([...first, ...second])].sort();
  const other = (part) => !delta.same.includes(part) && Boolean(before[part] || after[part]);
  return {
    cells: both(old.cells, now.cells), layers: both(old.layers, now.layers), nets: both(netsOf(gone), netsOf(fresh)),
    // for api.layout.changedSince() (layout-changes.js) and api.passives
    boxes: [...gone, ...fresh].filter((shape) => shape.bbox).map(({ layer, hierPath, bbox: { min, max } }) => ({ layer: normalizedLayerName(layer), path: String(hierPath || '').trim(), box: [min[0], min[1], max[0], max[1]] })),
    shapes: { added: delta.added, removed: delta.removed }, idMap: delta.idMap, runs: mapRuns(delta.idMap),
    parts: { stack: (other('layers') || other('technology')) && stackChanged(before, after), instances: other('instances') || other('deviceScopes'), pins: other('pins'), connections: other('connections') },
  };
}

const quiet = () => new Promise((resolve) => { const check = () => (controls.isInteracting() || S.flightFrame != null ? window.setTimeout(check, 100) : resolve()); check(); });

/** Reads the layout again and swaps it in; resolves to true when the new one is on screen. */
export async function reloadLayout(known = null) {
  if (!watched.key || watched.loading) return false;
  const startedAt = performance.now(), before = S.currentElectricalData, sourceName = S.currentSourceName, { key } = watched;
  watched.loading = true;
  show('loading', 'reloading…');
  const controller = new AbortController();
  const superseded = () => S.currentElectricalData !== before || Boolean(S.pendingLoadKey) || controller.signal.aborted;
  let state = known, shown = false, task = null;
  try {
    state ||= await lookAt(key);
    if (!state) throw codedError('E8006', 'The local server does not answer');
    task = beginLoadTask(`Reloading ${S.currentData.cell}`, { key, what: 'reload', cancel: () => { controller.abort(); if (S.pendingLoadKey === key) cancelCurrentLoad(); } });
    const { data, entry } = await readNew(state, controller.signal);
    if (!data?.cell || !Array.isArray(data.shapes) || !Array.isArray(data.instances)) throw codedError('E9003', 'Unsupported layout JSON: expected cell, shapes, and instances');
    if (superseded()) return false;
    let changed = { cells: [], layers: [] };
    const comparing = function* comparing() { changed = yield* describeChange(before, data); };
    if (!(await runBuildSliced(comparing(), S.loadGeneration)) || superseded()) return false;
    const traced = Boolean(S.physicalTraceResult || S.physicalTraceController);
    const generation = beginLayoutLoad(key);
    let saved = null, done = false;
    try {
      done = await activateLayout(data, entry?.path || sourceName, generation, startedAt, {
        changed,
        beforeCommit: async () => { await quiet(); saved ||= captureForReload(); },
        afterLoaded: (inPlace) => {
          if (!inPlace) restoreAfterReload(saved, traced);
          else if (traced && S.selectedRenderRecord?.kind === 'pin') app.startPhysicalTrace(); // a trace belongs to the old geometry
          S.extensionHooks.layoutReloaded({ changed });
        },
      });
    } finally { finishLayoutLoad(generation, key); }
    if (!done) return false;
    shown = true;
    // The state asked for before reading: a change while reading is found by the next look.
    const after = state.sourceChanged ? await lookAt(key) : state;
    watched.known = after?.revision || state.revision;
    // An import that leaves the source as changed as it was is not repeated until the files change again.
    watched.failed = after?.sourceChanged && after.sourceRevision === state.sourceRevision ? stateId(after) : '';
    const cells = changed.cells.length;
    if (unseen(state)) show('reloaded', `export read again ${clock()}`, UNSEEN);
    else show('reloaded', `reloaded ${clock()}`, `${cells ? `${cells} cell${cells === 1 ? '' : 's'} changed: ${changed.cells.slice(0, 8).join(', ')}${cells > 8 ? ', …' : ''}` : 'No shape changed'}. Click to reload again`);
    return true;
  } catch (error) {
    watched.failed = stateId(state);
    if (controller.signal.aborted) return false;
    endLoadTask(error, task);
    const { code, message } = errorDetails(error);
    show('failed', 'reload failed', `${code ? `${code}: ` : ''}${message}. The layout on screen is the last one that could be read; click to try again`);
    console.warn('Layout reload failed', error);
    return false;
  } finally {
    watched.loading = false;
    if (!shown && task) endLoadTask(null, task);
    // Not again by itself until the file changes once more.
    if (controller.signal.aborted) { watched.failed = stateId(state); show('changed', 'file changed — reload'); }
    if (byId('reloadStatus')?.dataset.state === 'loading') show('idle');
    schedule();
  }
}

// ---- the same layout, its layers as described in the Technology window --------------------------------------------
let redrawing = null;
let redrawAgain = false;
/** Draws the opened layout again after its layers were described otherwise; view, selection and mode stay. */
export function redrawLayers() {
  redrawAgain = Boolean(redrawing);
  redrawing ||= (async () => {
    do { redrawAgain = false; await redrawOnce(); } while (redrawAgain);
  })().catch((error) => console.warn('The layers could not be drawn again', error)).finally(() => { redrawing = null; });
  return redrawing;
}
async function redrawOnce() {
  while (S.pendingLoadKey || watched.loading) await new Promise((resolve) => window.setTimeout(resolve, 100));
  const data = S.currentElectricalData;
  const key = window.VL3D.layout.info()?.key;
  if (!data || !key || S.extensionHooks.technologyDrawing().state === 'same') return;
  watched.loading = true;
  const shownBefore = new Map(S.currentData.layers.map((layer) => [normalizedLayerName(layer.name), defaultLayerVisibility(layer)]));
  const traced = Boolean(S.physicalTraceResult || S.physicalTraceController);
  const generation = beginLayoutLoad(key);
  const task = beginLoadTask(`Drawing the layers of ${S.currentData.cell} as described`, { key, what: 'describe', cancel: cancelCurrentLoad });
  const changed = { cells: [], layers: S.currentData.layers.map((layer) => layer.name), nets: null, shapes: null, idMap: null, runs: null, parts: null };
  let saved = null;
  try {
    await activateLayout(data, S.currentSourceName, generation, performance.now(), {
      changed,
      beforeCommit: async () => { await quiet(); saved ||= captureForReload(); },
      afterLoaded: () => {
        // A layer that has become a conductor is shown, one that is none any more is not.
        for (const layer of S.currentData.layers) { const name = normalizedLayerName(layer.name); if (shownBefore.get(name) !== defaultLayerVisibility(layer)) saved.visibility.delete(name); }
        restoreAfterReload(saved, traced);
        S.extensionHooks.layoutReloaded({ changed });
      },
    });
  } finally { finishLayoutLoad(generation, key); watched.loading = false; endLoadTask(null, task); schedule(); }
}
let redrawTimer = null;
/** After an edit in the Technology window: roles and connections at once; heights when the file has only drawing heights and the window is closed. */
function followTechnology() {
  window.clearTimeout(redrawTimer);
  redrawTimer = window.setTimeout(() => {
    const { state, placeholder } = S.extensionHooks.technologyDrawing();
    if (state === 'structure' || (state === 'heights' && placeholder && !byId('techPanel'))) redrawLayers();
  }, 500);
}

export function setReloadMode(next) {
  mode = next;
  schedule(0);
}
export function resumeLooking() { schedule(0); }

export function bindReload() {
  byId('reloadStatus')?.addEventListener('click', () => reloadLayout());
  Object.assign(app, { noteLoadStart, noteLoaded, reloadLayout, redrawLayers });
  window.VL3D.on('tech:changed', followTechnology);
  window.VL3D.on('tech:closed', followTechnology);
}
/** For tests and automation. */
window.__VL3D_RELOAD = Object.freeze({ state: () => ({ ...watched, mode }), now: () => reloadLayout() });
