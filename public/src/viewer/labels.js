// Text labels, label flags and tracing from labels or shapes.
import { requestPhysicalTrace, traceResultSummary } from '../trace-client.js';
import * as THREE from '../../vendor/three.module.min.js';
import { S, app } from './state.js';
import { pickInfo, traceMode, traceScope } from './dom.js';
import { clamp, codedError, fmt } from './util.js';
import { layerBaseY, layerVisualHeight, normalizedLayerName, stackHeight, verticalUnit, worldX, worldZ } from './layers.js';
import { updateAllColors } from './colors.js';
import { requestRender } from './render-loop.js';
import { batchPickGrid, pointInRings } from './picking.js';
import { focusLayoutBBox } from './camera.js';
import { cancelPhysicalTrace, physicalMode, setPhysicalTraceStatus } from './selection.js';

let layoutLabelsMemo = { source: null, list: [] };
export function layoutLabels() {
  const list = S.currentElectricalData?.labels;
  if (!Array.isArray(list)) return [];
  if (layoutLabelsMemo.source !== list) {
    layoutLabelsMemo = { source: list, list: list.filter((label) => label && typeof label === 'object' && String(label.text ?? '').trim()
      && Number.isFinite(Number(label.x)) && Number.isFinite(Number(label.y))) };
  }
  return layoutLabelsMemo.list;
}

export function labelWorldPosition(label) {
  const layer = normalizedLayerName(label.layer);
  const y = S.layerMeta.has(layer) ? layerBaseY(layer) + layerVisualHeight(layer) : stackHeight();
  return new THREE.Vector3(worldX(Number(label.x)), y + Math.max(verticalUnit() * 0.04, 0.02), worldZ(Number(label.y)));
}

export function showLabelFlag(label, options = {}) {
  S.activeLabelFlag = label;
  S.screenOverlayDirty = true;
  if (options.fly && S.currentBounds) {
    const span = Math.max(S.currentBounds.radius * 0.04, 2);
    const x = Number(label.x), y = Number(label.y);
    focusLayoutBBox({ min: [x - span, y - span], max: [x + span, y + span] }, { animate: true });
  }
  pickInfo.textContent = `Label ${label.text} · ${label.layer || 'no layer'} @ ${fmt(Number(label.x))}, ${fmt(Number(label.y))} · click the flag to trace from the geometry under it`;
  requestRender();
}

// Shapes of a layer that contain a layout point, through the batch pick grids (no full scan).
function recordsAtPoint(x, y, layerName = '') {
  const layer = layerName ? normalizedLayerName(layerName) : '';
  const hits = [];
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    if (batch.disposed || (layer && batch.layer !== layer)) continue;
    const grid = batchPickGrid(batch);
    const check = (index) => {
      const record = batch.records[index];
      const bbox = record.bbox;
      if (x < bbox.min[0] || x > bbox.max[0] || y < bbox.min[1] || y > bbox.max[1]) return;
      if (record.footprint && !pointInRings(x, y, [record.footprint])) return;
      if (!hits.includes(record)) hits.push(record);
    };
    for (const index of grid.large) check(index);
    if (x < grid.minX || x > grid.maxX || y < grid.minY || y > grid.maxY) continue;
    const column = clamp(Math.floor((x - grid.minX) / grid.sx), 0, grid.nx - 1);
    const row = clamp(Math.floor((y - grid.minY) / grid.sy), 0, grid.ny - 1);
    const cell = row * grid.nx + column;
    for (let item = grid.offsets[cell]; item < grid.offsets[cell + 1]; item += 1) check(grid.items[item]);
  }
  return hits;
}

export function traceFromLabel(label) {
  const hits = recordsAtPoint(Number(label.x), Number(label.y), label.layer);
  const record = hits.find((candidate) => Number.isInteger((candidate.shape || candidate.source)?.shapeIndex))
    || recordsAtPoint(Number(label.x), Number(label.y)).find((candidate) => Number.isInteger((candidate.shape || candidate.source)?.shapeIndex));
  if (!record) {
    setPhysicalTraceStatus(`No traceable geometry under label ${label.text} on ${label.layer || 'its layer'}.`);
    app.revealInspector();
    return;
  }
  traceFromShape((record.shape || record.source).shapeIndex, `label ${label.text}`);
}

// Physical trace seeded by one shape's own geometry (same seed rule as api.trace.physical).
export async function traceFromShape(shapeIndex, description = `shape ${shapeIndex}`) {
  if (!S.currentData || !S.currentElectricalData) return;
  const shape = S.currentData.shapes?.[shapeIndex];
  if (!shape) return;
  cancelPhysicalTrace(true);
  S.selectedNetKeys.clear();
  if (traceMode && !physicalMode()) traceMode.value = 'physical';
  if (traceScope) traceScope.disabled = false;
  const source = S.currentElectricalData.shapes?.[shapeIndex] || shape;
  const pins = [{ ...source, terminal: `shape-${shapeIndex}`, name: `shape-${shapeIndex}`, layer: shape.layer, hierPath: shape.hierPath, purpose: 'pin', source: 'viewer-seed' }];
  const generation = S.physicalTraceGeneration;
  const data = S.currentData;
  const controller = new AbortController();
  S.physicalTraceController = controller;
  app.revealInspector();
  setPhysicalTraceStatus(`Tracing connected geometry from ${description}...`, true);
  updateAllColors();
  try {
    const result = await requestPhysicalTrace({ layout: S.currentElectricalData, pins, scopePaths: null, layoutKey: S.extensionHooks.serverLayoutKey() }, { signal: controller.signal });
    if (generation !== S.physicalTraceGeneration || data !== S.currentData || controller.signal.aborted) return;
    if (!result || !Array.isArray(result.shapeIndices)) throw codedError('E9003', 'Physical trace returned no shape indices');
    S.physicalTraceResult = result;
    S.selectedPhysicalShapeIndices = new Set(result.shapeIndices.filter((index) => Number.isInteger(index) && index >= 0 && index < data.shapes.length));
    setPhysicalTraceStatus(`${traceResultSummary(result)} · seed ${description}`);
    S.focusDim = true;
    updateAllColors();
  } catch (error) {
    if (generation !== S.physicalTraceGeneration || controller.signal.aborted) return;
    setPhysicalTraceStatus(`Physical trace failed: ${error.message}`);
  } finally {
    if (S.physicalTraceController === controller) S.physicalTraceController = null;
    requestRender();
  }
}
