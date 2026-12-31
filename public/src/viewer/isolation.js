// Layer solo and module isolation.
import { pathUnderSelection } from '../model.js';
import { S, app } from './state.js';
import { pickInfo, routingToggle } from './dom.js';
import { defaultLayerVisibility, displayLayerName, normalizedLayerName } from './layers.js';
import { updateAllColors } from './colors.js';
import { updateLayerVisibility } from './scene-build.js';
import { renderNetLegend } from './selection.js';

// `found`: shown by the find box, and only for as long as it is what was looked for.
export function soloLayer(layer, { found = false } = {}) {
  if (!S.currentData || !S.layerMeta.has(layer)) return;
  if (!S.layerSoloState) S.layerSoloState = { layer, previous: new Map(S.layerVisibility), found };
  else Object.assign(S.layerSoloState, { layer, found: found && S.layerSoloState.found });
  for (const entry of S.currentData.layers) {
    const name = normalizedLayerName(entry.name);
    if ((S.layerVisibility.get(name) !== false) !== (name === layer)) updateLayerVisibility(name, name === layer);
  }
  if (routingToggle && !routingToggle.checked) { routingToggle.checked = true; routingToggle.dispatchEvent(new Event('change')); }
  app.updateLayerPanel();
  renderNetLegend();
  pickInfo.textContent = `Showing only ${displayLayerName({ name: layer })} · ${S.layerSoloState.found ? 'the next search, an empty find box or the chip brings the others back' : 'remove the chip or press Escape twice to restore'}`;
}

export function restoreLayerSolo() {
  if (!S.layerSoloState || !S.currentData) { S.layerSoloState = null; renderNetLegend(); return; }
  const previous = S.layerSoloState.previous;
  S.layerSoloState = null;
  for (const entry of S.currentData.layers) {
    const name = normalizedLayerName(entry.name);
    const visible = previous.has(name) ? previous.get(name) !== false : defaultLayerVisibility(entry);
    if ((S.layerVisibility.get(name) !== false) !== visible) updateLayerVisibility(name, visible);
  }
  app.updateLayerPanel();
  renderNetLegend();
}
/** All layers are back when something else is looked for. */
export function endFoundLayer() { if (S.layerSoloState?.found) restoreLayerSolo(); }

export function setIsolation(state) {
  S.isolateState = state && S.currentIndex ? state : null;
  S.forceFullColorRefresh = true;
  renderNetLegend();
  updateAllColors();
  if (S.isolateState) pickInfo.textContent = `${S.isolateState.mode === 'hide' ? 'Hiding' : 'Showing only'} ${S.isolateState.path} · press I or remove the chip to restore`;
}

export function isolationHides(record) {
  if (!S.isolateState) return false;
  const inside = record.records?.length
    ? record.records.some((member) => pathUnderSelection(member.hierPath, S.isolateState.paths))
    : pathUnderSelection(record.hierPath, S.isolateState.paths);
  return S.isolateState.mode === 'hide' ? inside : !inside;
}

export function isolationRecords() {
  const records = new Set();
  if (!S.isolateState) return records;
  for (const byPath of [S.routingRecordsByPath, S.connectorRecordsByPath]) {
    for (const [path, list] of byPath) if (pathUnderSelection(path, S.isolateState.paths)) for (const record of list) records.add(record);
  }
  return records;
}

export function toggleIsolation(mode = 'only') {
  if (S.isolateState && S.isolateState.mode === mode) { setIsolation(null); return; }
  const path = S.selectedInstancePath && S.selectedInstancePath !== S.currentIndex?.rootPath ? S.selectedInstancePath
    : [...S.selectedHierarchyPaths].find((candidate) => candidate !== S.currentIndex?.rootPath);
  if (!path) { pickInfo.textContent = 'Select a module first: I shows only that module, Shift+I hides it'; return; }
  setIsolation({ mode, path, paths: new Set([path]) });
}
