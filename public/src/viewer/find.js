// Find box.
import { mergeBBoxes, traceScopedNets } from '../model.js';
import { allMatches, buildSearchIndex, matchRanges, pushRecent, resolveRecents, searchEntries, SEARCH_KINDS } from '../search-index.js';
import { S } from './state.js';
import { findInput, findResults, highlightSelect, pickInfo } from './dom.js';
import { escapeHtml } from './util.js';
import { displayLayerName, masterIdentity, normalizedLayerName } from './layers.js';
import { updateAllColors } from './colors.js';
import { currentLayoutKey } from './scene-build.js';
import { focusLayoutBBox } from './camera.js';
import { rebuildPinMarkers, selectPin } from './pins.js';
import { cancelPhysicalTrace, selectInstance, setNetRoots, setPreview, traceNet } from './selection.js';
import { layoutLabels, showLabelFlag } from './labels.js';
import { endFoundLayer, soloLayer } from './isolation.js';
import { refreshHighlightedMasterPaths } from './panels/hierarchy.js';
import { revealInspector } from './panels/inspector.js';

// ---- Unified find: pins, modules, nets, text labels, layers and masters from one box ----------
// Rows are entries from search-index.js. Arrow keys / pointer hover preview the active row in 3D
// (no selection change, no camera move); Enter selects and flies; Ctrl/Cmd+Enter or the row's "+"
// adds a net or module to the selection; Escape removes the preview and closes the list.
let findMatches = [];
let findActive = -1;
let findExpanded = new Set();
let findLastResult = null;
let findShowingRecents = false;
const FIND_KIND_LABEL = { pin: 'Pin', module: 'Module', net: 'Net', label: 'Text', layer: 'Layer', master: 'Master' };
const FIND_KIND_PLURAL = { pin: 'pins', module: 'modules', net: 'nets', label: 'labels', layer: 'layers', master: 'masters' };
const FIND_RECENT_KEY = 'vl3d.findRecent.v1';

function readFindRecents() {
  try {
    const saved = JSON.parse(localStorage.getItem(FIND_RECENT_KEY) || '{}');
    const list = saved?.[currentLayoutKey()];
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function rememberFindEntry(entry) {
  try {
    const saved = JSON.parse(localStorage.getItem(FIND_RECENT_KEY) || '{}') || {};
    const key = currentLayoutKey();
    saved[key] = pushRecent(saved[key], entry, 8);
    // Keep the store small: at most 24 layouts.
    const keys = Object.keys(saved);
    if (keys.length > 24) for (const old of keys.slice(0, keys.length - 24)) delete saved[old];
    localStorage.setItem(FIND_RECENT_KEY, JSON.stringify(saved));
  } catch {}
}

// The search index is made when it is first asked for, or before that when the page is idle.
export function searchIndex() {
  if (S.searchIndex.source !== S.currentIndex) S.searchIndex = Object.assign(buildSearchIndex(S.currentIndex, searchExtras(), S.searchIndex), { source: S.currentIndex });
  return S.searchIndex;
}
export function scheduleSearchIndex() {
  const run = () => { if (S.currentIndex) searchIndex(); };
  if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 4000 }); else window.setTimeout(run, 400);
}

export function searchExtras() {
  const masters = new Map();
  for (const instance of S.currentData?.instances || []) {
    const key = masterIdentity(instance.master);
    if (!key) continue;
    const record = masters.get(key) || { key, cell: instance.master.cell, library: instance.master.library || '', count: 0 };
    record.count += 1;
    masters.set(key, record);
  }
  return {
    labels: layoutLabels(),
    layers: (S.currentData?.layers || []).map((layer) => ({ name: layer.name, shapeCount: (layer.shapeCount || 0) + (layer.connectorCount || 0), alias: displayLayerName(layer) })),
    masters: [...masters.values()],
  };
}

export function closeFindResults(restorePreview = true) {
  findMatches = [];
  findActive = -1;
  findShowingRecents = false;
  if (findResults) { findResults.hidden = true; findResults.textContent = ''; }
  findInput?.setAttribute('aria-expanded', 'false');
  findInput?.removeAttribute('aria-activedescendant');
  if (restorePreview) setPreview(null);
}

function highlightedName(entry, query) {
  const name = String(entry.name);
  const ranges = query ? matchRanges(entry, query) : [];
  if (!ranges.length) return escapeHtml(name);
  let html = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    html += escapeHtml(name.slice(cursor, start)) + `<mark>${escapeHtml(name.slice(start, end))}</mark>`;
    cursor = end;
  }
  return html + escapeHtml(name.slice(cursor));
}

function findEntryDetail(entry) {
  if (!entry.detail) return '';
  if (entry.kind === 'net') return ` · ${entry.detail} shape${Number(entry.detail) === 1 ? '' : 's'}`;
  if (entry.kind === 'label') return ` · ${entry.detail}`;
  return ` · ${entry.detail}`;
}

function renderFindResults() {
  if (!findResults) return;
  findResults.textContent = '';
  const result = findLastResult;
  const query = result?.query;
  if (findShowingRecents) {
    const head = document.createElement('div');
    head.className = 'find-head';
    head.textContent = 'Recent';
    findResults.append(head);
  } else if (result) {
    const head = document.createElement('div');
    head.className = 'find-head';
    const parts = SEARCH_KINDS.filter((kind) => result.counts[kind]).map((kind) => `${result.counts[kind]} ${result.counts[kind] === 1 ? FIND_KIND_PLURAL[kind].replace(/s$/, '') : FIND_KIND_PLURAL[kind]}`);
    head.innerHTML = `<span>${result.total ? `${result.total}${result.capped ? '+' : ''} match${result.total === 1 ? '' : 'es'}` : 'No match'}${parts.length ? ` · ${escapeHtml(parts.join(' · '))}` : ''}</span>`;
    // "Select all": every matching net (or module) at once, e.g. n:OUT*.
    for (const kind of ['net', 'module']) {
      const count = result.counts[kind];
      if (count < 2 || (result.query.kind && result.query.kind !== kind)) continue;
      if (!result.query.kind && !result.query.wildcard) continue;
      const all = document.createElement('button');
      all.type = 'button';
      all.className = 'find-select-all';
      all.dataset.kind = kind;
      all.textContent = `Select all ${Math.min(count, FIND_SELECT_ALL_CAP)} ${FIND_KIND_PLURAL[kind]}`;
      all.title = `Add every matching ${kind} to the selection (Ctrl+Shift+Enter)`;
      all.addEventListener('mousedown', (event) => event.preventDefault());
      all.addEventListener('click', () => selectAllFindMatches(kind));
      head.append(all);
    }
    findResults.append(head);
  }
  if (!findMatches.length) {
    const empty = document.createElement('div');
    empty.className = 'find-empty';
    empty.textContent = findShowingRecents ? 'No recent finds for this layout' : 'No pin, module, net or label matches. Try fewer letters, * wildcards or a prefix (p: m: n: t: l: c:).';
    findResults.append(empty);
  }
  let previousKind = '';
  findMatches.forEach((entry, index) => {
    if (!findShowingRecents && result && entry.kind !== previousKind && previousKind) appendFindMore(previousKind);
    previousKind = entry.kind;
    const row = document.createElement('div');
    row.className = `find-row kind-${entry.kind}${index === findActive ? ' active' : ''}`;
    row.id = `find-option-${index}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(index === findActive));
    const scope = escapeHtml(entry.scope + findEntryDetail(entry));
    row.innerHTML = `<span class="find-kind">${FIND_KIND_LABEL[entry.kind]}</span><span class="find-name">${highlightedName(entry, query)}</span><span class="find-scope">${scope}</span>`;
    if (entry.kind === 'net' || entry.kind === 'module') {
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'find-add';
      add.tabIndex = -1;
      add.textContent = '+';
      add.title = `Add this ${entry.kind} to the selection (Ctrl+Enter)`;
      add.setAttribute('aria-label', `Add ${entry.name} to the selection`);
      add.addEventListener('mousedown', (event) => event.preventDefault());
      add.addEventListener('click', (event) => { event.stopPropagation(); activateFindEntry(entry, { additive: true, keepOpen: true }); });
      row.append(add);
    }
    row.addEventListener('mousedown', (event) => event.preventDefault()); // keep focus in the input
    row.addEventListener('click', (event) => activateFindEntry(entry, { additive: event.ctrlKey || event.metaKey }));
    row.addEventListener('pointerenter', () => setPreviewFromEntry(entry));
    findResults.append(row);
  });
  if (!findShowingRecents && result && previousKind) appendFindMore(previousKind);
  findResults.hidden = false;
  findInput?.setAttribute('aria-expanded', 'true');
  if (findActive >= 0) findInput?.setAttribute('aria-activedescendant', `find-option-${findActive}`);
  else findInput?.removeAttribute('aria-activedescendant');
  findResults.querySelector('.find-row.active')?.scrollIntoView({ block: 'nearest' });
}

function appendFindMore(kind) {
  const result = findLastResult;
  if (!result || findExpanded.has(kind) || result.query.kind) return;
  const hidden = result.counts[kind] - (result.shown?.[kind] || 0);
  if (hidden <= 0) return;
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'find-more';
  more.textContent = `Show ${Math.min(hidden, 194)} more ${FIND_KIND_PLURAL[kind]}`;
  more.addEventListener('mousedown', (event) => event.preventDefault());
  more.addEventListener('click', () => { findExpanded.add(kind); updateFindResults(false); });
  findResults.append(more);
}

const FIND_SELECT_ALL_CAP = 500;
let findInputFrame = null;
function scheduleFindResults() {
  // Coalesce fast typing to one search per frame.
  if (findInputFrame != null) return;
  findInputFrame = requestAnimationFrame(() => { findInputFrame = null; updateFindResults(true); });
}

function updateFindResults(resetExpansion = true) {
  const text = (findInput?.value || '').trim();
  if (resetExpansion) findExpanded = new Set();
  if (!text) {
    // An empty, focused box lists the recent finds of this layout.
    const recents = resolveRecents(searchIndex(), readFindRecents());
    findLastResult = null;
    findShowingRecents = true;
    findMatches = recents;
    findActive = recents.length ? 0 : -1;
    if (document.activeElement === findInput && S.currentData) renderFindResults();
    else closeFindResults();
    return;
  }
  findShowingRecents = false;
  const startedAt = performance.now();
  findLastResult = searchEntries(searchIndex(), text, { perKind: 6, expanded: findExpanded, maxRows: 200 });
  S.lastFindMs = performance.now() - startedAt;
  findMatches = findLastResult.items.map((item) => item.entry);
  findActive = findMatches.length ? 0 : -1;
  renderFindResults();
}

function setPreviewFromEntry(entry) {
  if (!entry || !S.currentIndex) { setPreview(null); return; }
  if (entry.kind === 'net') setPreview({ kind: 'net', netKeys: traceScopedNets(S.currentIndex, [entry.ref]), entry });
  else if (entry.kind === 'module') setPreview({ kind: 'module', paths: new Set([entry.ref]), entry });
  else if (entry.kind === 'pin') setPreview({ kind: 'pin', netKeys: entry.ref.netKey ? traceScopedNets(S.currentIndex, [entry.ref.netKey]) : new Set(), pin: entry.ref, entry });
  else if (entry.kind === 'master') setPreview({ kind: 'master', paths: masterPaths(entry.ref), entry });
  else if (entry.kind === 'layer') setPreview({ kind: 'layer', layer: normalizedLayerName(entry.ref), entry });
  else if (entry.kind === 'label') setPreview({ kind: 'label', label: entry.ref, entry });
  else setPreview(null);
}

function masterPaths(key) {
  const paths = new Set();
  for (const instance of S.currentData?.instances || []) if (masterIdentity(instance.master) === key) paths.add(instance.hierPath);
  return paths;
}

function moveFindActive(step) {
  if (!findMatches.length) return;
  findActive = (findActive + step + findMatches.length) % findMatches.length;
  renderFindResults();
  setPreviewFromEntry(findMatches[findActive]);
}

function activateFindEntry(entry, options = {}) {
  if (!entry || !S.currentIndex) return;
  const additive = options.additive === true && (entry.kind === 'net' || entry.kind === 'module');
  rememberFindEntry(entry);
  if (entry.kind !== 'layer') endFoundLayer();
  if (!options.keepOpen) closeFindResults(false);
  setPreview(null);
  if (!additive && findInput && !options.keepOpen) findInput.value = entry.name;
  S.focusDim = true;
  if (additive) {
    if (entry.kind === 'net') traceNet(entry.ref, true);
    else selectInstance(entry.ref, false);
    if (options.keepOpen) renderFindResults();
    return;
  }
  // A find result is a new focus: drop the previous module/net scope so lists, frames and fades agree.
  cancelPhysicalTrace(true);
  S.selectedNetKeys.clear();
  if (entry.kind === 'pin') {
    // Pins are listed from selectedInstancePath (set by selectPin); an empty module set avoids tinting the
    // whole layout when the pin sits at the top level.
    S.selectedHierarchyPaths = new Set();
    selectPin(entry.ref);
    focusLayoutBBox(entry.ref.bbox, { pinLayer: entry.ref.layer, animate: true });
  } else if (entry.kind === 'module') {
    selectInstance(entry.ref, true);
    const instance = S.currentIndex.instancesByPath.get(entry.ref);
    if (instance?.bbox) focusLayoutBBox(instance.bbox, { animate: true });
  } else if (entry.kind === 'net') {
    S.selectedHierarchyPaths.clear();
    traceNet(entry.ref);
    const shapes = S.currentIndex.shapesByNet.get(entry.ref) || [];
    if (shapes.length) focusLayoutBBox(mergeBBoxes(shapes), { animate: true });
  } else if (entry.kind === 'label') {
    S.focusDim = false;
    showLabelFlag(entry.ref, { fly: true });
  } else if (entry.kind === 'master') {
    S.highlightedMasterKey = entry.ref;
    if (highlightSelect) highlightSelect.value = entry.ref;
    refreshHighlightedMasterPaths();
    updateAllColors();
    const boxes = [...S.highlightedMasterPaths].map((path) => S.currentIndex.instancesByPath.get(path)).filter(Boolean);
    const bbox = mergeBBoxes(boxes);
    if (bbox) focusLayoutBBox(bbox, { animate: true });
  } else if (entry.kind === 'layer') {
    S.focusDim = false;
    soloLayer(normalizedLayerName(entry.ref), { found: true });
  }
}

function selectAllFindMatches(kind) {
  const text = (findInput?.value || '').trim();
  if (!text || !S.currentIndex) return;
  const entries = allMatches(searchIndex(), text, kind, FIND_SELECT_ALL_CAP);
  if (!entries.length) return;
  endFoundLayer();
  closeFindResults(false);
  setPreview(null);
  S.focusDim = true;
  cancelPhysicalTrace(true);
  if (kind === 'net') {
    S.selectedHierarchyPaths.clear();
    setNetRoots(entries.map((entry) => entry.ref));
    S.selectedInstancePath = '';
    S.selectedRenderRecord = null;
    rebuildPinMarkers();
    revealInspector();
    updateAllColors();
    const shapes = [];
    for (const entry of entries) for (const shape of S.currentIndex.shapesByNet.get(entry.ref) || []) shapes.push(shape);
    const bbox = mergeBBoxes(shapes);
    if (bbox) focusLayoutBBox(bbox, { animate: true });
  } else {
    S.selectedHierarchyPaths = new Set(entries.map((entry) => entry.ref));
    S.selectedInstancePath = entries[0].ref;
    S.selectedRenderRecord = null;
    rebuildPinMarkers();
    revealInspector();
    updateAllColors();
    const bbox = mergeBBoxes(entries.map((entry) => S.currentIndex.instancesByPath.get(entry.ref)).filter(Boolean));
    if (bbox) focusLayoutBBox(bbox, { animate: true });
  }
  pickInfo.textContent = `Selected ${entries.length} matching ${FIND_KIND_PLURAL[kind]}`;
}

export function bindFindBox() {
  if (!findInput) return;
  findInput.addEventListener('input', () => { if (!findInput.value.trim()) endFoundLayer(); scheduleFindResults(); });
  findInput.addEventListener('focus', () => updateFindResults(false));
  findInput.addEventListener('blur', () => window.setTimeout(() => { if (document.activeElement !== findInput) closeFindResults(); }, 120));
  findInput.addEventListener('keydown', (event) => {
    if (findInputFrame != null && (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      cancelAnimationFrame(findInputFrame);
      findInputFrame = null;
      updateFindResults(true);
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!findMatches.length) return;
      event.preventDefault();
      moveFindActive(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if ((event.ctrlKey || event.metaKey) && event.shiftKey) {
        const kind = findLastResult?.counts.net ? 'net' : 'module';
        selectAllFindMatches(kind);
        return;
      }
      activateFindEntry(findMatches[Math.max(0, findActive)], { additive: event.ctrlKey || event.metaKey, keepOpen: event.ctrlKey || event.metaKey });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFindResults();
      findInput.blur();
    }
  });
  window.addEventListener('keydown', (event) => {
    const tag = document.activeElement?.tagName;
    if (event.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      event.preventDefault();
      findInput.focus();
    }
  });
}
