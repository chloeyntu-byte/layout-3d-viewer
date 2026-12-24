// View option `sectionRuler`: dimensions on the cut face while a section plane is active.
//   * layer column at the left end of the cut: name, thickness, z range, dielectric gap to the metal
//     below, sheet resistance when the layout's technology data gives it;
//   * widths of the cut conductors and spacings between neighbours on a layer (those large enough on
//     screen; zooming in shows more);
//   * Measure: two clicks on the cut face give horizontal, vertical and straight distances.
// All numbers are physical micrometres; the picture's Z is exaggerated and the labels say so. The cut is
// recomputed when the section, the layers or the Z scale change; the labels when the camera moves. They
// are SVG and DOM on top of the canvas, so they add nothing to the rendered frame. Off, or without an
// active cut: no hook, no listeners, no elements.
import * as THREE from '../../../vendor/three.module.min.js';
import { S } from '../state.js';
import { byId, canvas, pickInfo, viewport, zScale } from '../dom.js';
import { camera } from '../scene-graph.js';
import { connectorSpan, isAuxiliaryLayer, layerBaseY, layerIsConnector, layerSemantic, layerVisualHeight, verticalUnit, worldX, worldZ } from '../layers.js';
import { isolationHides } from '../isolation.js';
import { projectToViewport } from '../screen-overlays.js';
import { requestRender } from '../render-loop.js';
import { sectionOffset, sectionListeners } from '../section.js';
import { sectionPlane, sectionState } from '../shader-state.js';
import { estimateTextWidth, placeLabels } from '../../label-layout.js';
import { sectionSegment } from '../../section-math.js';
import { buildZMap, electricalProperties, yToZ } from '../../extension-stack.js';
import { cutRing, dimensionsOf, layerColumn, lineMeetsBox, measureOnSection, mergeIntervals, pointOnSection, selectDimensions, spreadColumn, uOf } from '../../section-ruler-math.js';
import { addHook, defineOption, on, overlayHooks, removeHook } from '../option-registry.js';

const MAX_DIMENSIONS = 40;
const MIN_SPACE_PX = 18;
const MIN_WIDTH_PX = 11; // width labels sit above the conductor, so they may be wider than it
const SNAP_PX = 7;

let cut = null;       // { key, rows, layers: Map(name -> { row, merged }), range: [u0, u1] }
let root = null;      // overlay element while a cut is shown
let measuring = null; // { first, second, listeners } while the Measure tool is on
let drawnKey = '';

const um = (value) => String(Number(value.toPrecision(4))); // four significant digits, no padding zeros

function layerSpanY(name) {
  if (layerIsConnector(name)) { const span = connectorSpan(name); return [span.bottom, span.top]; }
  const bottom = layerBaseY(name);
  return [bottom, bottom + layerVisualHeight(name)];
}

// Everything the cut depends on; equal key = nothing to recompute.
function cutKey() {
  let hidden = '';
  for (const [layer, visible] of S.layerVisibility) if (visible === false) hidden += `${layer},`;
  return `${S.loadGeneration}|${sectionState.angleDeg}|${sectionOffset()}|${hidden}|${S.isolateState ? `${S.isolateState.mode}:${S.isolateState.path}` : ''}|${zScale?.value}|${S.explodeState?.amount || 0}|${S.connectorBatches.length}`;
}

/** The current cut as data, or null without an active section (also used by the extension bridge). */
export function computeCut() {
  if (!sectionState.enabled || !S.currentData || !S.currentBounds) return null;
  const angle = sectionState.angleDeg, offset = sectionOffset();
  const technology = S.currentData.technology || {};
  const approximate = new Set([...(technology.approximateConductorLayers || []), ...(technology.approximateLayers || [])].map((entry) => String(entry?.name ?? entry)));
  const pieces = new Map();
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    if (S.layerVisibility.get(batch.layer) === false) continue;
    for (const record of batch.records) {
      if (!lineMeetsBox(record.bbox, angle, offset) || (S.isolateState && isolationHides(record))) continue;
      const { min, max } = record.bbox;
      const ring = record.footprint || [[min[0], min[1]], [max[0], min[1]], [max[0], max[1]], [min[0], max[1]]];
      const intervals = cutRing(ring, angle, offset);
      if (!intervals.length) continue;
      if (!pieces.has(batch.layer)) pieces.set(batch.layer, []);
      pieces.get(batch.layer).push(...intervals);
    }
  }
  const stack = [];
  for (const [name, meta] of S.layerMeta) {
    if (S.layerVisibility.get(name) === false || isAuxiliaryLayer(meta) || !(Number(meta.base) >= 0)) continue;
    const electrical = electricalProperties(meta);
    const semantic = layerSemantic(meta);
    stack.push({ name, z0: Number(meta.base), z1: Number(meta.base) + Number(meta.thickness), metal: semantic === 'metal', connector: layerIsConnector(name),
      approximate: approximate.has(name) || meta.approximate === true || meta.geometryApproximate === true,
      sheetResistance: electrical.sheetResistanceOhmSq, conductivity: semantic === 'metal' || semantic === 'poly' ? electrical.conductivitySPerM : undefined });
  }
  const rows = layerColumn(stack).filter((row) => pieces.has(row.name));
  const layers = new Map(rows.map((row) => [row.name, { row, merged: mergeIntervals(pieces.get(row.name)) }]));
  const segment = sectionSegment(S.currentBounds, angle, offset);
  const range = segment ? segment.map(([x, y]) => uOf(x, y, angle)).sort((a, b) => a - b) : [0, 0];
  return { angleDeg: angle, offsetUm: offset, range, layers };
}

/** Plain-data reading of the current cut for scripts and extensions (null without an active section). */
export function sectionReading() {
  const data = computeCut();
  if (!data) return null;
  const at = (u) => pointOnSection(u, data.angleDeg, data.offsetUm);
  return {
    angleDeg: data.angleDeg, offsetUm: data.offsetUm, zDisplayScale: Number(zScale?.value || 1) * verticalUnit(),
    layers: [...data.layers.values()].map(({ row, merged }) => ({
      name: row.name, zBottomUm: row.z0, zTopUm: row.z1, thicknessUm: row.thickness, approximate: row.approximate,
      ...(row.sheetResistance ? { sheetResistanceOhmSq: row.sheetResistance } : {}),
      ...(row.gapBelow != null ? { gapBelowUm: row.gapBelow, layerBelow: row.below } : {}),
      dimensions: dimensionsOf(merged).map((item) => ({ kind: item.kind, um: item.um, from: at(item.u0), to: at(item.u1) })),
    })),
  };
}

function worldPoint(u, y) {
  const [x, layoutY] = pointOnSection(u, sectionState.angleDeg, sectionOffset());
  return new THREE.Vector3(worldX(x), y, worldZ(layoutY));
}

// The cut face shows only from the removed side.
function faceVisible() { return sectionPlane.distanceToPoint(camera.position) < 0; }

const zoomNote = () => `Z drawn ${um(Number(zScale?.value || 1) * verticalUnit())}×`;
const svgLine = (a, b, kind) => `<line class="ruler-${kind}" x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}"/>`;
const escape = (text) => String(text).replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
const label = (left, top, kind, text, title = '') => `<span class="ruler-label" data-kind="${kind}" style="left:${Math.round(left)}px;top:${Math.round(top)}px"${title ? ` title="${escape(title)}"` : ''}>${escape(text)}</span>`;

function layerText(row) {
  const approx = row.approximate ? '≈' : '';
  const rs = row.sheetResistance ? ` · ${row.sheetResistance < 1 ? `${um(row.sheetResistance * 1000)} mΩ/□` : `${um(row.sheetResistance)} Ω/□`}` : '';
  return `${row.name}  t ${approx}${um(row.thickness)} · z ${approx}${um(row.z0)}–${um(row.z1)}${rs}`;
}

function draw() {
  const size = { width: S.viewportWidth, height: S.viewportHeight };
  const lines = [], labels = [], boxes = [];
  const [u0, u1] = cut.range;
  // Layer column: at the leftmost point of the cut that is in view (either end may be off screen or
  // behind the camera when zoomed in).
  const bottomY = cut.layers.size ? layerSpanY(cut.layers.keys().next().value)[0] : 0;
  let leftU = null, leftX = Infinity;
  for (let step = 0; step <= 60; step += 1) {
    const u = u0 + (u1 - u0) * step / 60, point = projectToViewport(worldPoint(u, bottomY));
    if (!point.behind && point.x >= 0 && point.x < leftX && point.x <= size.width && point.y > -size.height && point.y < size.height * 2) { leftX = point.x; leftU = u; }
  }
  const entries = [...cut.layers.values()];
  const ticks = (leftU == null ? [] : entries).map(({ row }) => {
    const [y0, y1] = layerSpanY(row.name);
    const point = projectToViewport(worldPoint(leftU, (y0 + y1) / 2));
    return { row, point };
  });
  const widths = ticks.map(({ row }) => estimateTextWidth(layerText(row), 10.5) + 14);
  const columnWidth = Math.max(0, ...widths);
  const anchorX = Math.min(...ticks.map(({ point }) => point.x), size.width);
  const columnLeft = Math.min(Math.max(6, anchorX - columnWidth - 26), Math.max(6, size.width - columnWidth - 6));
  const order = ticks.map((tick, index) => index).filter((index) => !ticks[index].point.behind);
  const rowYs = spreadColumn(order.map((index) => ticks[index].point.y), { gap: 17, top: 14, bottom: size.height - 40, priority: order.map((index) => (ticks[index].row.metal ? 2 : 0) + ticks[index].row.thickness) });
  order.forEach((index, at) => {
    const y = rowYs[at];
    if (y == null) return;
    const { row, point } = ticks[index];
    labels.push(label(columnLeft, y - 8, row.metal ? 'metal' : 'layer', layerText(row), row.approximate ? 'Approximate height: not from a calibrated profile' : ''));
    lines.push(svgLine({ x: columnLeft + widths[index], y }, point, 'leader'));
    boxes.push({ x: columnLeft + widths[index] / 2, y, width: widths[index], height: 14, priority: 1e9 });
    // Dielectric gap to the metal below, on the face just inside the cut's end.
    if (row.gapBelow > 0) {
      const lower = projectToViewport(worldPoint(leftU, layerSpanY(row.below)[1])), upper = projectToViewport(worldPoint(leftU, layerSpanY(row.name)[0]));
      const height = Math.abs(lower.y - upper.y);
      if (height >= 12) { lines.push(svgLine(lower, upper, 'gap')); boxes.push({ x: (lower.x + upper.x) / 2 + 24, y: (lower.y + upper.y) / 2, width: estimateTextWidth(`↕ ${um(row.gapBelow)}`, 10.5), height: 13, priority: 1e6, gap: row.gapBelow, title: `Dielectric between ${row.below} and ${row.name}: ${um(row.gapBelow)} µm` }); }
    }
  });
  const handle = byId('sectionHandle');
  if (handle && !handle.hidden) {
    const rect = handle.getBoundingClientRect(), view = viewport.getBoundingClientRect();
    boxes.push({ x: rect.left - view.left + rect.width / 2, y: rect.top - view.top + rect.height / 2, width: rect.width, height: rect.height, priority: 1e9 });
  }
  // Widths are labelled above the conductor, spacings below their dashed line.
  const items = [];
  for (const { row, merged } of entries) {
    const [y0, y1] = layerSpanY(row.name);
    const y = (y0 + y1) / 2;
    const project = (item) => {
      const a = projectToViewport(worldPoint(item.u0, y)), b = projectToViewport(worldPoint(item.u1, y));
      if (a.behind || b.behind || Math.max(a.x, b.x) < 0 || Math.min(a.x, b.x) > size.width || Math.min(a.y, b.y) < 0 || Math.max(a.y, b.y) > size.height) return 0;
      item.a = a; item.b = b;
      item.top = projectToViewport(worldPoint((item.u0 + item.u1) / 2, y1));
      item.bottom = projectToViewport(worldPoint((item.u0 + item.u1) / 2, y0));
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const all = dimensionsOf(merged);
    for (const [kind, minPx] of [['width', MIN_WIDTH_PX], ['space', MIN_SPACE_PX]]) {
      for (const item of selectDimensions(all.filter((entry) => entry.kind === kind), { minPx, limit: MAX_DIMENSIONS, pixels: project })) {
        items.push({ ...item, layer: row.name, length: Math.hypot(item.a.x - item.b.x, item.a.y - item.b.y) });
      }
    }
  }
  const candidates = [...boxes, ...items.map((item) => {
    const text = item.kind === 'space' ? `↔ ${um(item.um)}` : um(item.um);
    return { x: (item.a.x + item.b.x) / 2, y: item.kind === 'width' ? item.top.y - 9 : item.bottom.y + 9, width: estimateTextWidth(text, 10.5), height: 13, priority: item.length + (item.kind === 'width' ? 40 : 0), text, item };
  })];
  const placed = placeLabels(candidates, size, { center: true, maxCount: boxes.length + MAX_DIMENSIONS, padding: 2 });
  let dimensions = 0;
  for (const spot of placed) {
    const candidate = candidates[spot.index];
    if (candidate.gap) labels.push(label(spot.left, spot.top, 'gap', `↕ ${um(candidate.gap)}`, candidate.title));
    if (!candidate.item) continue;
    dimensions += 1;
    lines.push(svgLine(candidate.item.a, candidate.item.b, candidate.item.kind));
    labels.push(label(spot.left, spot.top, candidate.item.kind, candidate.text, `${candidate.item.layer} ${candidate.item.kind === 'space' ? 'spacing' : 'width'}: ${um(candidate.item.um)} µm along the cut`));
  }
  drawMeasure(lines, labels);
  labels.push(label(8, 8, 'note', `Section ruler · µm · ${zoomNote()}`));
  root.innerHTML = `<svg width="${size.width}" height="${size.height}">${lines.join('')}</svg>${labels.join('')}`;
  root.dataset.dimensions = String(dimensions);
  root.dataset.layers = String(order.length);
}

function drawMeasure(lines, labels) {
  if (!measuring?.first) return;
  const toScreen = (point) => projectToViewport(worldPoint(point.u, point.worldY));
  const a = toScreen(measuring.first);
  lines.push(`<circle class="ruler-point" cx="${a.x.toFixed(1)}" cy="${a.y.toFixed(1)}" r="4"/>`);
  if (!measuring.second) return;
  const b = toScreen(measuring.second), corner = toScreen({ u: measuring.second.u, worldY: measuring.first.worldY });
  const result = measureOnSection(measuring.first, measuring.second);
  lines.push(svgLine(a, b, 'measure'), svgLine(a, corner, 'measure-leg'), svgLine(corner, b, 'measure-leg'), `<circle class="ruler-point" cx="${b.x.toFixed(1)}" cy="${b.y.toFixed(1)}" r="4"/>`);
  labels.push(label((a.x + b.x) / 2 + 10, (a.y + b.y) / 2 - 22, 'measure', `${um(result.distanceUm)} µm  (↔ ${um(result.horizontalUm)} · ↕ ${um(result.verticalUm)}) · ${zoomNote()}`));
}

function hideOverlay() { if (root) { root.hidden = true; root.innerHTML = ''; } drawnKey = ''; }

function frame(cameraMoved) {
  if (S.fastMode || !faceVisible()) { if (root && !root.hidden) hideOverlay(); return; }
  const key = cutKey();
  if (!cut || cut.key !== key) { cut = computeCut(); if (cut) cut.key = key; drawnKey = ''; }
  if (!cut || !root) return;
  const state = `${key}|${S.viewportWidth}x${S.viewportHeight}|${measuring ? JSON.stringify([measuring.first, measuring.second]) : ''}`;
  if (!cameraMoved && drawnKey === state) return;
  drawnKey = state;
  root.hidden = false;
  draw();
}

// ---- measuring -----------------------------------------------------------------------------------
function zMap() {
  const faces = [];
  for (const [name, meta] of S.layerMeta) {
    if (isAuxiliaryLayer(meta) || !(Number(meta.base) >= 0) || layerIsConnector(name)) continue;
    const y0 = layerBaseY(name);
    faces.push({ zBottomUm: Number(meta.base), zTopUm: Number(meta.base) + Number(meta.thickness), y0, y1: y0 + layerVisualHeight(name) });
  }
  return buildZMap(faces, Number(zScale?.value || 1) * verticalUnit());
}

const raycaster = new THREE.Raycaster();
function pointAt(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), camera);
  const hit = raycaster.ray.intersectPlane(sectionPlane, new THREE.Vector3());
  if (!hit) return null;
  const point = { u: uOf(hit.x + S.currentBounds.centerX, S.currentBounds.centerY - hit.z, sectionState.angleDeg), worldY: hit.y };
  // Snap to the nearest cut conductor edge and layer face within a few pixels.
  const screen = { x: clientX - rect.left, y: clientY - rect.top };
  const distance = (u, y) => { const p = projectToViewport(worldPoint(u, y)); return Math.hypot(p.x - screen.x, p.y - screen.y); };
  let bestU = null, bestY = null, bestZ = null;
  for (const { row, merged } of cut?.layers.values() || []) {
    const [y0, y1] = layerSpanY(row.name);
    for (const [y, z] of [[y0, row.z0], [y1, row.z1]]) { const d = distance(point.u, y); if (d <= SNAP_PX && (!bestY || d < bestY[0])) { bestY = [d, y]; bestZ = z; } }
    if (point.worldY < y0 - (y1 - y0) || point.worldY > y1 + (y1 - y0)) continue;
    for (const interval of merged) for (const u of interval) { const d = distance(u, point.worldY); if (d <= SNAP_PX && (!bestU || d < bestU[0])) bestU = [d, u]; }
  }
  if (bestU) point.u = bestU[1];
  if (bestY) point.worldY = bestY[1];
  point.zUm = bestZ ?? yToZ(zMap(), point.worldY);
  return point;
}

function setMeasuring(active) {
  measuring?.listeners.abort();
  measuring = null;
  S.pointerTool = null;
  byId('sectionMeasureBtn')?.setAttribute('aria-pressed', String(Boolean(active)));
  if (active) {
    measuring = { first: null, second: null, listeners: new AbortController() };
    S.pointerTool = (event) => {
      const point = pointAt(event.clientX, event.clientY);
      if (!point) return;
      if (!measuring.first || measuring.second) { measuring.first = point; measuring.second = null; pickInfo.textContent = 'Measure: click the second point (Esc ends)'; } else {
        measuring.second = point;
        const result = measureOnSection(measuring.first, point);
        pickInfo.textContent = `Distance ${um(result.distanceUm)} µm · horizontal ${um(result.horizontalUm)} · vertical ${um(result.verticalUm)} (physical; ${zoomNote()})`;
      }
      requestRender();
    };
    window.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); setMeasuring(false); } }, { capture: true, signal: measuring.listeners.signal });
    pickInfo.textContent = faceVisible() ? 'Measure: click two points on the cut face' : 'Measure: look at the cut face first (Flip, or turn the view)';
  }
  requestRender();
}

// ---- lifecycle -----------------------------------------------------------------------------------
let listeners = null;
function sync() {
  const active = on.sectionRuler && sectionState.enabled && Boolean(S.currentData);
  const button = byId('sectionMeasureBtn');
  if (button) button.disabled = !active;
  if (active && !root) {
    root = document.createElement('div');
    root.id = 'sectionRuler';
    root.className = 'section-ruler';
    root.setAttribute('aria-hidden', 'true');
    viewport.append(root);
    addHook(overlayHooks, 'section-ruler', 20, frame);
  } else if (!active && root) {
    if (measuring) setMeasuring(false);
    removeHook(overlayHooks, 'section-ruler');
    root.remove();
    root = null;
    cut = null;
    drawnKey = '';
  }
}

defineOption({
  id: 'sectionRuler', title: 'Section ruler', group: 'Tools', cost: 'light', default: true,
  description: 'While cutting: layer thickness, z and gaps, conductor widths and spacings on the cut face, and a Measure tool (physical µm)',
  enable() {
    sectionListeners.add(sync);
    listeners = new AbortController();
    const button = byId('sectionMeasureBtn');
    if (button) button.hidden = false;
    button?.addEventListener('click', () => setMeasuring(!measuring), { signal: listeners.signal });
    sync();
    requestRender();
  },
  disable() {
    sectionListeners.delete(sync);
    listeners?.abort();
    listeners = null;
    sync();
    const button = byId('sectionMeasureBtn');
    if (button) button.hidden = true;
  },
});
