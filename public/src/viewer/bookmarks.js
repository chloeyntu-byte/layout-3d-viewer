// Saved views and view links.
import { S, app } from './state.js';
import { byId, fovScale, fovValue, pickInfo, zScale } from './dom.js';
import { clamp, copyText, round } from './util.js';
import { camera } from './scene-graph.js';
import { normalizedLayerName, updateZScaleLabel } from './layers.js';
import { controls } from './controls.js';
import { sectionState } from './shader-state.js';
import { selectionFilterActive, updateAllColors } from './colors.js';
import { requestRender } from './render-loop.js';
import { commitLayerTransforms, currentLayoutKey, updateLayerVisibility } from './scene-build.js';
import { cancelCameraFlight, rememberView } from './camera.js';
import { pinRenderRecord, rebuildPinMarkers } from './pins.js';
import { cancelPhysicalTrace, renderNetLegend, setNetRoots } from './selection.js';
import { sectionOffset, setSection } from './section.js';
import { updateExplodeControl } from './explode.js';

// ---- named view bookmarks -----------------------------------------------------------------------
const BOOKMARK_KEY = 'vl3d.viewBookmarks.v1';
export function readBookmarks() {
  try { const saved = JSON.parse(localStorage.getItem(BOOKMARK_KEY) || '{}'); return Array.isArray(saved?.[currentLayoutKey()]) ? saved[currentLayoutKey()] : []; } catch { return []; }
}

export function writeBookmarks(list) {
  try {
    const saved = JSON.parse(localStorage.getItem(BOOKMARK_KEY) || '{}') || {};
    saved[currentLayoutKey()] = list.slice(0, 30);
    localStorage.setItem(BOOKMARK_KEY, JSON.stringify(saved));
  } catch {}
}
export function captureViewState(name = '') {
  return {
    name,
    camera: { position: camera.position.toArray().map(round), target: controls.target.toArray().map(round), fov: camera.fov },
    zScale: Number(zScale?.value || 1),
    explode: S.explodeState.amount,
    hiddenLayers: S.currentData ? S.currentData.layers.map((layer) => normalizedLayerName(layer.name)).filter((layer) => S.layerVisibility.get(layer) === false) : [],
    nets: S.netRoots.length ? [...S.netRoots] : [...S.selectedNetKeys].slice(0, 64),
    modules: [...S.selectedHierarchyPaths].slice(0, 64),
    pin: S.selectedRenderRecord?.kind === 'pin' ? S.selectedRenderRecord.pin.figureIndex : null,
    section: sectionState.enabled ? { angleDeg: round(sectionState.angleDeg), offset: round(sectionOffset()), flip: sectionState.flip, ghost: sectionState.ghost } : null,
    isolate: S.isolateState ? { mode: S.isolateState.mode, path: S.isolateState.path } : null,
  };
}

export function applyViewState(state) {
  if (!state || !S.currentData || !S.currentIndex) return false;
  cancelCameraFlight();
  rememberView();
  if (Number.isFinite(Number(state.zScale)) && zScale && Number(zScale.value) !== Number(state.zScale)) { zScale.value = String(state.zScale); updateZScaleLabel(); }
  S.explodeState.amount = clamp(Number(state.explode) || 0, 0, 4);
  S.explodeOrder = null;
  S.stackHeightMemo = { layers: null, meta: null, z: NaN, value: 1 };
  updateExplodeControl();
  if (Array.isArray(state.hiddenLayers)) {
    const hidden = new Set(state.hiddenLayers.map(normalizedLayerName));
    S.layerSoloState = null;
    for (const layer of S.currentData.layers) {
      const name = normalizedLayerName(layer.name);
      if ((S.layerVisibility.get(name) === false) !== hidden.has(name)) updateLayerVisibility(name, !hidden.has(name));
    }
    app.updateLayerPanel();
  }
  cancelPhysicalTrace(true);
  S.selectedHierarchyPaths = new Set((state.modules || []).filter((path) => path === S.currentIndex.rootPath || S.currentIndex.instancesByPath.has(path)));
  S.selectedInstancePath = [...S.selectedHierarchyPaths].at(-1) || '';
  setNetRoots((state.nets || []).filter((key) => S.currentIndex.shapesByNet.has(key) || S.currentIndex.netGraph.has(key)));
  S.selectedRenderRecord = null;
  if (Number.isInteger(state.pin)) {
    const pin = S.currentIndex.pins.find((candidate) => candidate.figureIndex === state.pin);
    if (pin) { S.selectedInstancePath = pin.hierPath; S.selectedRenderRecord = pinRenderRecord(pin); }
  }
  S.isolateState = state.isolate?.path && S.currentIndex.instancesByPath.has(state.isolate.path)
    ? { mode: state.isolate.mode === 'hide' ? 'hide' : 'only', path: state.isolate.path, paths: new Set([state.isolate.path]) } : null;
  S.focusDim = selectionFilterActive();
  S.forceFullColorRefresh = true;
  if (state.section) setSection({ enabled: true, angleDeg: Number(state.section.angleDeg) || 0, offset: Number(state.section.offset), flip: Boolean(state.section.flip), ghost: state.section.ghost !== false }, { quiet: true });
  else setSection({ enabled: false }, { quiet: true });
  commitLayerTransforms();
  rebuildPinMarkers();
  renderNetLegend();
  updateAllColors();
  const position = state.camera?.position, target = state.camera?.target;
  if (Array.isArray(position) && Array.isArray(target) && position.length === 3 && target.length === 3) {
    if (Number.isFinite(Number(state.camera.fov)) && fovScale) { fovScale.value = String(state.camera.fov); camera.fov = Number(state.camera.fov); camera.updateProjectionMatrix(); if (fovValue) fovValue.textContent = `${camera.fov}°`; }
    camera.position.fromArray(position.map(Number));
    controls.target.fromArray(target.map(Number));
    controls.syncFromCamera();
    controls.update();
  }
  requestRender();
  return true;
}

function encodeViewState(state) {
  const json = JSON.stringify({ ...state, name: undefined });
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeViewState(text) {
  try {
    const base64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(base64 + '==='.slice((base64.length + 3) % 4)))));
  } catch { return null; }
}

export function renderBookmarkList() {
  const list = byId('bookmarkList');
  if (!list) return;
  list.textContent = '';
  const bookmarks = readBookmarks();
  if (!bookmarks.length) {
    const empty = document.createElement('p');
    empty.className = 'list-note';
    empty.textContent = S.currentData ? 'No saved views for this layout yet.' : 'Open a layout first.';
    list.append(empty);
  }
  bookmarks.forEach((bookmark, index) => {
    const row = document.createElement('div');
    row.className = 'bookmark-row';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'bookmark-open';
    open.textContent = bookmark.name || `View ${index + 1}`;
    open.title = 'Restore camera, selection, layer visibility and section';
    open.addEventListener('click', () => { applyViewState(bookmark); pickInfo.textContent = `Restored view ${bookmark.name}`; });
    const link = document.createElement('button');
    link.type = 'button';
    link.textContent = 'Link';
    link.title = 'Copy a URL that opens this layout in this view';
    link.addEventListener('click', () => copyText(viewUrl(bookmark)));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Delete view ${bookmark.name}`);
    remove.addEventListener('click', () => { writeBookmarks(readBookmarks().filter((_, other) => other !== index)); renderBookmarkList(); });
    row.append(open, link, remove);
    list.append(row);
  });
}

export function viewUrl(state) {
  const url = new URL(window.location.href);
  url.searchParams.set('viewState', encodeViewState(state));
  const key = currentLayoutKey();
  if (S.pendingExampleId || S.currentExampleId) url.searchParams.set('example', S.currentExampleId || S.pendingExampleId);
  else if (key && !S.currentSourceName.startsWith('local/') && S.currentData?.library && S.currentData?.cell && S.layoutCatalog.has(key)) {
    url.searchParams.set('library', S.currentData.library); url.searchParams.set('cell', S.currentData.cell); url.searchParams.set('view', S.currentData.view || 'layout');
  }
  return url.toString();
}
