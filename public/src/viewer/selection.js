// Selection and tracing: nets, instances, physical trace, net groups and find preview.
import { requestPhysicalTrace, traceResultSummary, traceDiagnostics } from '../trace-client.js';
import { mergeBBoxes, pathUnderSelection, splitScopedNetKey, traceScopedNets } from '../model.js';
import { S, app } from './state.js';
import { tasks } from '../task-area.js';
import { byId, cancelPhysicalTraceBtn, highlightSelect, physicalTraceDiagnosticBox, physicalTraceDiagnosticText, physicalTraceStatus, themeSelect, traceMode, tracePhysicalBtn, traceScope } from './dom.js';
import { codedError, escapeHtml } from './util.js';
import { styleSpec } from './theme.js';
import { displayLayerName } from './layers.js';
import { NET_GROUP_HEX, addIndexedRecords, allColorBatches, colorBaseMode, recordColorMemo, updateAllColors, writeRecordColor } from './colors.js';
import { requestRender } from './render-loop.js';
import { pinPosition, rebuildPinMarkers, selectedPinRecords } from './pins.js';

export function toggleHierarchySelection(path, selected, showPins = false) {
  cancelPhysicalTrace(true);
  if (selected) S.selectedHierarchyPaths.add(path);
  else S.selectedHierarchyPaths.delete(path);
  S.selectedInstancePath = selected ? (showPins || !S.selectedInstancePath ? path : S.selectedInstancePath)
    : S.selectedInstancePath === path ? [...S.selectedHierarchyPaths].at(-1) || '' : S.selectedInstancePath;
  S.selectedRenderRecord = null;
  rebuildPinMarkers();
  updateAllColors();
}


export function physicalMode() { return traceMode?.value === 'physical'; }

export function setPhysicalTraceStatus(message, running = false) {
  if (physicalTraceStatus) physicalTraceStatus.textContent = message;
  if (cancelPhysicalTraceBtn) cancelPhysicalTraceBtn.disabled = !running;
  if (tracePhysicalBtn) tracePhysicalBtn.disabled = !physicalMode() || !S.currentData || running;
}

export function cancelPhysicalTrace(quiet = false) {
  S.physicalTraceGeneration += 1;
  S.physicalTraceController?.abort();
  S.physicalTraceController = null;
  S.selectedPhysicalShapeIndices.clear();
  S.physicalTraceResult = null;
  if (physicalTraceDiagnosticBox) physicalTraceDiagnosticBox.hidden = true;
  setPhysicalTraceStatus(quiet ? (physicalMode() ? 'Select a pin, then trace its connected geometry.'
    : 'Named nets follow exported electrical metadata.') : 'Trace canceled. Select a pin to start again.');
}

function physicalSeedPins() {
  const pins = S.selectedRenderRecord?.kind === 'pin'
    ? S.currentIndex.pins.filter((candidate) => candidate.hierPath === S.selectedRenderRecord.pin.hierPath && candidate.terminal === S.selectedRenderRecord.pin.terminal)
    : selectedPinRecords();
  // Figure indices address the original pin array, preserving path extensions,
  // holes and all source geometry as well as the original terminal spelling.
  return pins.map((pin) => S.currentElectricalData?.pins?.[pin.figureIndex] || pin);
}

export async function startPhysicalTrace() {
  if (!S.currentData || !S.currentElectricalData || !S.currentIndex) return;
  const pins = physicalSeedPins();
  cancelPhysicalTrace(true);
  if (!pins.length) { setPhysicalTraceStatus('This module has no pin figures. Select a module with pins; an unannotated GDS file needs pin annotations.'); return; }
  if (pins.length > 256) { setPhysicalTraceStatus('More than 256 pin figures are selected. Choose one pin or a smaller module for geometry tracing.'); return; }
  const scopePaths = traceScope?.value === 'module' ? [...S.selectedHierarchyPaths] : null;
  if (scopePaths && !scopePaths.length) { setPhysicalTraceStatus('Select a module for the requested trace scope.'); return; }
  S.selectedNetKeys.clear();
  const generation = S.physicalTraceGeneration;
  const data = S.currentData;
  const electricalData = S.currentElectricalData;
  const controller = new AbortController();
  S.physicalTraceController = controller;
  setPhysicalTraceStatus('Tracing…', true);
  const task = tasks.start({ id: 'trace', title: 'Tracing connected geometry', cancel: () => cancelPhysicalTrace() });
  updateAllColors();
  try {
    // Send the actual in-memory layout, including local drag/drop files. A local
    // filename is never interpreted as a server filesystem path.
    // extension-host hook: layoutKey lets the server trace its own copy of a served layout (no size limit).
    const result = await requestPhysicalTrace({ layout: electricalData, pins, scopePaths, layoutKey: S.extensionHooks.serverLayoutKey() }, {
      signal: controller.signal,
      onProgress: (progress) => {
        if (generation === S.physicalTraceGeneration) {
          task.update({ detail: progress.message || progress.phase || progress.stage || '', done: progress.total ? progress.done || 0 : null, total: progress.total || null });
        }
      },
    });
    if (generation !== S.physicalTraceGeneration || data !== S.currentData
      || electricalData !== S.currentElectricalData || controller.signal.aborted) return;
    if (!result || !Array.isArray(result.shapeIndices) || result.shapeIndices.some((index) => !Number.isInteger(index) || index < 0 || index >= data.shapes.length)) {
      throw codedError('E9003', 'Physical trace returned invalid shape indices');
    }
    S.physicalTraceResult = result;
    S.selectedPhysicalShapeIndices = new Set(result.shapeIndices);
    setPhysicalTraceStatus(traceResultSummary(result));
    const diagnostics = traceDiagnostics(result);
    if (physicalTraceDiagnosticBox) { physicalTraceDiagnosticBox.hidden = !diagnostics; physicalTraceDiagnosticBox.open = result.complete !== true; }
    if (physicalTraceDiagnosticText) physicalTraceDiagnosticText.textContent = diagnostics;
    updateAllColors();
    task.done(`${result.shapeIndices.length.toLocaleString('en-US')} shapes`);
  } catch (error) {
    if (generation !== S.physicalTraceGeneration || controller.signal.aborted) return;
    task.fail(error);
    setPhysicalTraceStatus(`Physical trace failed: ${error.message}`);
  } finally {
    task.cancelled(); // superseded; without effect after done or fail
    if (S.physicalTraceController === controller) S.physicalTraceController = null;
    requestRender('overlay');
  }
}

export function selectInstance(path, replaceSelection = true) {
  cancelPhysicalTrace(true);
  if (!S.currentIndex || (path !== S.currentIndex.rootPath && !S.currentIndex.instancesByPath.has(path))) return;
  if (replaceSelection) S.selectedHierarchyPaths = new Set([path]);
  else S.selectedHierarchyPaths.add(path);
  S.selectedInstancePath = path;
  S.selectedRenderRecord = null;
  app.revealInspector();
  rebuildPinMarkers();
  updateAllColors();
}

export function clearHierarchySelection() {
  cancelPhysicalTrace(true);
  S.selectedHierarchyPaths.clear();
  S.selectedInstancePath = '';
  S.selectedRenderRecord = null;
  rebuildPinMarkers();
  updateAllColors();
}

export function traceNet(key, additive = false, renderRecord = null) {
  cancelPhysicalTrace(true);
  if (traceMode) traceMode.value = 'named';
  if (traceScope) traceScope.disabled = true;
  setPhysicalTraceStatus('Named nets follow exported electrical metadata.');
  const roots = additive ? [...(S.netRoots.length ? S.netRoots : [...S.selectedNetKeys].slice(0, 1)), key] : [key];
  setNetRoots(roots);
  S.selectedInstancePath = '';
  S.selectedRenderRecord = renderRecord;
  rebuildPinMarkers();
  app.revealInspector();
  updateAllColors();
}

export function clearNetSelection() {
  cancelPhysicalTrace(true);
  S.selectedNetKeys.clear();
  updateAllColors();
}

export function traceExternalConnections() {
  if (physicalMode()) { startPhysicalTrace(); return; }
  cancelPhysicalTrace(true);
  if (!S.selectedInstancePath || !S.currentIndex) return;
  const connections = S.currentIndex.connectionsByOccurrence.get(S.selectedInstancePath) || [];
  const parentKeys = connections.map((connection) => connection.parentNetKey).filter(Boolean);
  S.selectedNetKeys = traceScopedNets(S.currentIndex, parentKeys);
  updateAllColors();
}

export function clearAllSelection() {
  S.focusDim = false;
  cancelPhysicalTrace(true);
  S.selectedHierarchyPaths.clear(); S.selectedNetKeys.clear(); S.netRoots = [];
  S.selectedInstancePath = ''; S.selectedRenderRecord = null; S.activeLabelFlag = null; S.screenOverlayDirty = true;
  S.highlightedMasterKey = ''; S.highlightedMasterPaths.clear();
  if (highlightSelect) highlightSelect.value = '';
  rebuildPinMarkers(); updateAllColors();
}

export function selectedNetShapes() {
  // Indexed lookup (was a filter over every shape on each inspector refresh).
  const shapes = [...S.selectedPhysicalShapeIndices].sort((first, second) => first - second)
    .map((index) => S.currentData?.shapes?.[index]).filter((shape) => shape && shape.shapeIndex != null);
  // A loop, not push(...list): a net with ~100k+ shapes overflows the argument limit.
  for (const key of S.selectedNetKeys) for (const shape of S.currentIndex?.shapesByNet.get(key) || []) shapes.push(shape);
  return shapes;
}

// ---- Net colour groups, find preview, screen labels and pointing ---------------------------------
// Several selected nets get distinct, perceptually even colours (OKLCH L≈0.80 / 0.60, C 0.15) and a
// chip legend in the viewport. Colours ride on the normal record colour pass: the group number is
// carried in the emphasis mask, so only the selected records are rewritten.
export function netGroupHex(group) {
  return NET_GROUP_HEX[themeSelect?.value === 'light' ? 'light' : 'dark'][group % 8];
}

// Root nets as the user picked them (in order); selectedNetKeys stays their connected union.
export function setNetRoots(keys) {
  S.netRoots = [...new Set(keys.filter(Boolean))];
  S.selectedNetKeys = S.currentIndex ? traceScopedNets(S.currentIndex, S.netRoots) : new Set(S.netRoots);
}

export function rebuildNetGroups() {
  S.netRoots = S.netRoots.filter((key) => S.selectedNetKeys.has(key));
  const signature = `${S.selectedNetKeys.size}|${S.netRoots.join('\n')}|${themeSelect?.value}`;
  if (signature === S.netGroupSignature) return;
  S.netGroupSignature = signature;
  S.netGroupOf = new Map();
  S.netGroupCount = 0;
  if (S.netRoots.length >= 2 && S.currentIndex) {
    // A root net keeps its own colour even when it is connected to an earlier root; the nets
    // reached only through connections take the colour of the first root that reaches them.
    S.netRoots.forEach((root, group) => { if (!S.netGroupOf.has(root)) S.netGroupOf.set(root, group); });
    S.netRoots.forEach((root, group) => {
      for (const key of traceScopedNets(S.currentIndex, [root])) if (!S.netGroupOf.has(key)) S.netGroupOf.set(key, group);
    });
    S.netGroupCount = S.netRoots.length;
  }
  renderNetLegend();
}

export function renderNetLegend() {
  const legend = byId('netLegend');
  if (!legend) return;
  legend.textContent = '';
  const chips = [];
  if (S.netGroupCount > 1) {
    S.netRoots.forEach((key, group) => {
      const { net, path } = splitScopedNetKey(key);
      chips.push({ color: netGroupHex(group), text: net || key, title: `${path}::${net}`, remove: () => removeNetRoot(key), label: `net ${net}` });
    });
  }
  if (S.layerSoloState) {
    chips.push({ color: S.layerMeta.get(S.layerSoloState.layer)?.fillColor || '#8ecae6', text: `Only ${displayLayerName({ name: S.layerSoloState.layer })}`, title: 'Showing one layer; remove to restore the previous layer visibility', remove: () => app.restoreLayerSolo(), label: 'layer solo' });
  }
  if (S.isolateState) {
    chips.push({ color: styleSpec().moduleFrame, text: `${S.isolateState.mode === 'hide' ? 'Hidden' : 'Only'} ${S.isolateState.path.split('/').pop()}`, title: `${S.isolateState.mode === 'hide' ? 'Hidden module' : 'Isolated module'} ${S.isolateState.path} (I toggles)`, remove: () => app.setIsolation(null), label: 'module isolation' });
  }
  for (const chip of chips) {
    const element = document.createElement('span');
    element.className = 'net-chip';
    element.title = chip.title;
    element.innerHTML = `<i style="background:${chip.color}"></i><span>${escapeHtml(chip.text)}</span>`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${chip.label}`);
    remove.addEventListener('click', chip.remove);
    element.append(remove);
    legend.append(element);
  }
  legend.hidden = !chips.length;
}

function removeNetRoot(key) {
  setNetRoots(S.netRoots.filter((candidate) => candidate !== key));
  if (!S.selectedNetKeys.size) S.focusDim = false;
  rebuildPinMarkers();
  updateAllColors();
}

// Preview: tints the records of a find result without touching the selection.
export function setPreview(target) {
  const next = new Set();
  if (target && S.currentData && S.currentIndex) {
    if (target.netKeys) {
      for (const key of target.netKeys) for (const shape of S.currentIndex.shapesByNet.get(key) || []) addIndexedRecords(next, S.shapeRecordIndex[shape.shapeIndex]);
    }
    if (target.paths?.size) {
      for (const byPath of [S.routingRecordsByPath, S.connectorRecordsByPath]) {
        for (const [path, list] of byPath) if (pathUnderSelection(path, target.paths)) for (const record of list) next.add(record);
      }
    }
    if (target.layer) for (const batch of allColorBatches()) if (batch.layer === target.layer) for (const record of batch.records) next.add(record);
  }
  const previous = S.previewRecords;
  S.previewRecords = next;
  S.previewTarget = target && S.currentData ? target : null;
  S.screenOverlayDirty = true;
  if (previous.size || next.size) {
    const mode = colorBaseMode();
    recordColorMemo.batch = null;
    for (const record of previous) if (!next.has(record)) writeRecordColor(record, mode);
    for (const record of next) { writeRecordColor(record, mode); S.styledRecords.add(record); }
    S.styledSerial += 1;
  }
  requestRender('colors');
}

export function previewPoint() {
  const target = S.previewTarget;
  if (!target || !S.currentBounds) return null;
  if (target.kind === 'pin') return pinPosition(target.pin);
  if (target.kind === 'label') return app.labelWorldPosition(target.label);
  return null;
}

export function previewBBox() {
  const target = S.previewTarget;
  if (!target || !S.currentIndex) return null;
  if (target.kind === 'pin') return target.pin.bbox;
  if (target.kind === 'label') return { min: [Number(target.label.x), Number(target.label.y)], max: [Number(target.label.x), Number(target.label.y)] };
  if (target.kind === 'net') return mergeBBoxes([...target.netKeys].map((key) => S.currentIndex.netRows.find((row) => row.key === key)).filter(Boolean));
  if (target.kind === 'module' || target.kind === 'master') return mergeBBoxes([...target.paths].map((path) => S.currentIndex.instancesByPath.get(path)).filter(Boolean));
  return null;
}
