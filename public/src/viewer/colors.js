// Per-record colours: emphasis masks, typed-array colour slots, dirty-range uploads.
import * as THREE from '../../vendor/three.module.min.js';
import { pathUnderSelection } from '../model.js';
import { S, app } from './state.js';
import { alphaScale, byId, themeSelect, xrayToggle } from './dom.js';
import { clamp } from './util.js';
import { currentTheme } from './theme.js';
import { exactSelectionColor, focusBackgroundColor, selectionNetColor, selectionPathColor, temporaryColor } from './scene-graph.js';
import { normalizedLayerName } from './layers.js';
import { sectionState } from './shader-state.js';
import { on } from './option-registry.js';

// ---- Render records, batches and colour buffers -------------------------------------------------
//
// record  { kind:'shape'|'connector'|'instance', shape|source|instance, bbox, layer, hierPath, netKey,
//           masterKey, baseColor (shared per layer, read-only), batch, slot, records? (via cluster) }
// batch   { kind:'shape-batch'|'connector-batch'|'instance-batch'|'polygon-batch', layer, records,
//           mesh, edgeObject, fill/edge (colour BufferAttributes), vertexStart/vertexCount and
//           edgeStart/edgeCount (polygon batches: per-record vertex ranges) }
// shapeRecordIndex[shapeIndex] -> record | record[]  (O(1) colour override by data.shapes index)
// Box batches with more than TILE_SPLIT_THRESHOLD records are split into spatial tiles so the
// renderer's frustum culling can drop off-screen tiles.
//
// Colours: emphasis (selection, net, trace, module, master highlight) is resolved through indices
// (shapesByNet -> shapeRecordIndex, hierarchy path -> records), never by scanning all records.
// A full repaint (x-ray / focus fade switching, palette, theme) is a typed-array fill per batch.
export const BUILD_SLICE_MS = 40;
export const TILE_SPLIT_THRESHOLD = 65536;
export const TILE_TARGET = 32768;
export const INSTANCE_OVERLAY_COLOR = new THREE.Color(0xb9c2bd);
export const FALLBACK_RECORD_COLOR = new THREE.Color(0x8ecae6);
export const BOX_EDGE_POSITIONS = (() => {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const edges = new THREE.EdgesGeometry(box);
  const positions = Float32Array.from(edges.getAttribute('position').array);
  box.dispose();
  edges.dispose();
  return positions;
})();
const EMPHASIS_PATH = 1;
const EMPHASIS_NET = 2;
const EMPHASIS_MASTER = 4;
const EMPHASIS_EXACT = 8;
// Find-box preview (arrow keys / hover on a result): tinted, no selection change.
const EMPHASIS_PREVIEW = 16;
// Bits above this shift carry the 1-based colour group of a net when several nets are selected.
export const EMPHASIS_GROUP_SHIFT = 5;
// Emphasis that gets the screen-space selection outline (master highlights are too broad).
const OUTLINE_MASK = 1 | 2 | 8 | 16;
const fillScratchColor = new THREE.Color();
const fadedEdgeColor = new THREE.Color();
// vl3dFlag, one byte per record: bit 7 = inside the selection outline's mask, bits 0-6 = transparency
// (0 = opaque, 127 = almost gone), drawn by the surface shader as an ordered dither (materials.js).
const OUTLINE_BIT = 128;

// Transparency 0…255 of a record under api.overlay.shapeOpacity; a via cluster is as opaque as its most opaque member.
function recordTransparency(record) {
  const levels = S.shapeTransparency;
  const levelOf = (member) => levels[(member.shape || member.source)?.shapeIndex] || 0;
  return record.records?.length ? record.records.reduce((least, member) => Math.min(least, levelOf(member)), 255) : levelOf(record);
}
export const recordInvisible = (record) => S.shapeTransparency !== null && recordTransparency(record) === 255;

// Writes the records whose transparency changed; the rest of the scene is not touched.
export function setShapeTransparency(levels, indices) {
  const touched = new Set();
  for (const list of [S.transparentShapeIndices, indices]) for (const index of list || []) addIndexedRecords(touched, S.shapeRecordIndex[index]);
  S.shapeTransparency = levels;
  S.transparentShapeIndices = levels ? indices : null;
  recordColorMemo.batch = null;
  const mode = colorBaseMode();
  for (const record of touched) writeRecordColor(record, mode);
  app.requestRender();
}

// Hot per-record helpers (direct calls, no late binding): physical-trace membership and net groups.
export function physicalRecordMatch(record) {
  const shape = record.shape || record.source;
  return Number.isInteger(shape?.shapeIndex) && S.selectedPhysicalShapeIndices.has(shape.shapeIndex);
}

export const NET_GROUP_HEX = {
  dark: ['#eab532', '#ff948c', '#6ed889', '#6cc3ff', '#e89cf9', '#00dbdb', '#ffa156', '#b4aeff'],
  light: ['#a97600', '#ca5551', '#25984d', '#2784d5', '#a75fb7', '#009a9c', '#c26300', '#7970d5'],
};
// Multi-net colours (net groups); colours are read per emphasised record, so they live here.
const NET_GROUP_COLORS = Object.fromEntries(Object.entries(NET_GROUP_HEX).map(([theme, list]) => [theme, list.map((hex) => new THREE.Color(hex))]));

export function netGroupBits(netKey) {
  const group = S.netGroupOf.get(netKey);
  return group === undefined ? 0 : ((group % 8) + 1) << EMPHASIS_GROUP_SHIFT;
}

export function netGroupColor(code) {
  if (!code) return selectionNetColor;
  return NET_GROUP_COLORS[themeSelect?.value === 'light' ? 'light' : 'dark'][(code - 1) % 8];
}

function emphasisMask(record) {
  if (!record.records?.length) {
    // Single record (everything except via clusters): no member array or closures.
    let mask = 0;
    if (S.selectedHierarchyPaths.size > 0 && pathUnderSelection(record.hierPath, S.selectedHierarchyPaths)) mask |= EMPHASIS_PATH;
    if ((record.netKey && S.selectedNetKeys.has(record.netKey)) || physicalRecordMatch(record)) {
      mask |= EMPHASIS_NET;
      if (S.netGroupCount > 1) mask |= netGroupBits(record.netKey);
    }
    if (S.highlightedMasterKey && (record.masterKey === S.highlightedMasterKey
      || pathUnderSelection(record.hierPath, S.highlightedMasterPaths))) mask |= EMPHASIS_MASTER;
    if (S.selectedRenderRecord === record) mask |= EMPHASIS_EXACT;
    if (S.previewRecords.size && S.previewRecords.has(record)) mask |= EMPHASIS_PREVIEW;
    return mask;
  }
  const members = record.records;
  let mask = 0;
  if (S.selectedHierarchyPaths.size > 0 && members.some((member) => pathUnderSelection(member.hierPath, S.selectedHierarchyPaths))) mask |= EMPHASIS_PATH;
  const netMember = members.find((member) => (member.netKey && S.selectedNetKeys.has(member.netKey)) || physicalRecordMatch(member));
  if (netMember) {
    mask |= EMPHASIS_NET;
    if (S.netGroupCount > 1) mask |= netGroupBits(netMember.netKey);
  }
  if (S.highlightedMasterKey && members.some((member) => (
    member.masterKey === S.highlightedMasterKey
    || pathUnderSelection(member.hierPath, S.highlightedMasterPaths)
  ))) mask |= EMPHASIS_MASTER;
  if (S.selectedRenderRecord === record) mask |= EMPHASIS_EXACT;
  if (S.previewRecords.size && S.previewRecords.has(record)) mask |= EMPHASIS_PREVIEW;
  return mask;
}

export function selectionFilterActive() {
  return S.selectedHierarchyPaths.size > 0 || S.selectedNetKeys.size > 0 || S.selectedPhysicalShapeIndices.size > 0 || Boolean(S.highlightedMasterKey);
}

// The colour every non-emphasised record of a batch gets in the current mode.
export function colorBaseMode() {
  const activeFilter = selectionFilterActive();
  if (xrayToggle?.checked && activeFilter) return 'xray';
  if (S.focusDim && activeFilter) return 'dim';
  return 'normal';
}

function styleColor(baseColor, mask, mode, target, layer = null, fill = true) {
  target.copy(baseColor || FALLBACK_RECORD_COLOR);
  const emphasised = (mask & (EMPHASIS_PATH | EMPHASIS_NET | EMPHASIS_MASTER)) !== 0;
  if (!emphasised && mode === 'xray') target.multiplyScalar(0.2);
  else if (!emphasised && mode === 'dim') target.lerp(focusBackgroundColor.set(currentTheme().background), layer == null || !on.ghost ? 0.62 : app.ghostAmount(layer, fill));
  if (mask & EMPHASIS_MASTER) target.lerp(selectionPathColor, 0.46);
  if (mask & EMPHASIS_PATH) target.lerp(selectionPathColor, 0.72);
  if (mask & EMPHASIS_NET) target.lerp(netGroupColor(mask >>> EMPHASIS_GROUP_SHIFT), 0.82);
  if (mask & EMPHASIS_EXACT) target.lerp(exactSelectionColor, 0.86);
  if (mask & EMPHASIS_PREVIEW) target.lerp(previewColor, 0.78);
  return target;
}

function styledRecordColor(record, baseColor, fill = false) {
  if (S.shapeColorOverride) { // extension-host hook: heat-map / custom shape colours win over selection tints
    const override = S.shapeColorOverride(record, baseColor || record.baseColor, temporaryColor, fill);
    if (override === true) return temporaryColor;
    if (override) baseColor = override;
  }
  return styleColor(baseColor || record.baseColor, emphasisMask(record), colorBaseMode(), temporaryColor);
}

function recordFillBase(record) {
  return record.layer ? S.layerFillColors.get(normalizedLayerName(record.layer)) || record.baseColor : record.baseColor;
}

function recordStyleColor(record) {
  return styledRecordColor(record, record.baseColor);
}

function recordFillStyleColor(record) {
  return styledRecordColor(record, recordFillBase(record), true); // extension-host hook: `true` marks the fill (tinted) colour
}

function markColorDirty(batch, which, start, end) {
  const range = which === 'fill' ? batch.fillDirty : which === 'flag' ? batch.flagDirty : batch.edgeDirty;
  if (start < range[0]) range[0] = start;
  if (end > range[1]) range[1] = end;
  S.pendingColorUploads.add(batch);
}

export function writeBatchSlot(batch, slot, fill, edge, flag = -1) {
  const fillArray = batch.fill?.array;
  const edgeArray = batch.edge?.array;
  if (flag >= 0 && batch.flagArray) {
    const start = batch.vertexStart ? batch.vertexStart[slot] : slot;
    const end = batch.vertexStart ? start + batch.vertexCount[slot] : slot + 1;
    if (batch.flagArray[start] !== flag || batch.flagArray[end - 1] !== flag) {
      const previous = batch.flagArray[start];
      batch.flagCount = Math.max(0, (batch.flagCount || 0) + (flag ? 1 : 0) - (previous ? 1 : 0));
      batch.outlineCount = Math.max(0, (batch.outlineCount || 0) + (flag >> 7) - (previous >> 7));
      if (end - start === 1) batch.flagArray[start] = flag; else batch.flagArray.fill(flag, start, end);
      // The fill colour written with it registers the batch for upload; only widen the range here.
      const range = batch.flagDirty;
      if (start < range[0]) range[0] = start;
      if (end > range[1]) range[1] = end;
      S.pendingColorUploads.add(batch);
    }
  }
  if (batch.vertexStart) {
    if (fillArray && fill) {
      const start = batch.vertexStart[slot] * 3;
      const end = start + batch.vertexCount[slot] * 3;
      for (let offset = start; offset < end; offset += 3) {
        fillArray[offset] = fill.r; fillArray[offset + 1] = fill.g; fillArray[offset + 2] = fill.b;
      }
      markColorDirty(batch, 'fill', start, end);
    }
    if (edgeArray && edge) {
      const start = batch.edgeStart[slot] * 3;
      const end = start + batch.edgeCount[slot] * 3;
      for (let offset = start; offset < end; offset += 3) {
        edgeArray[offset] = edge.r; edgeArray[offset + 1] = edge.g; edgeArray[offset + 2] = edge.b;
      }
      markColorDirty(batch, 'edge', start, end);
    }
    return;
  }
  const offset = slot * 3;
  if (fillArray && fill) {
    fillArray[offset] = fill.r; fillArray[offset + 1] = fill.g; fillArray[offset + 2] = fill.b;
    markColorDirty(batch, 'fill', offset, offset + 3);
  }
  if (edgeArray && edge) {
    edgeArray[offset] = edge.r; edgeArray[offset + 1] = edge.g; edgeArray[offset + 2] = edge.b;
    markColorDirty(batch, 'edge', offset, offset + 3);
  }
}

// Colours one record from the current selection state (exactly the old per-record rule). Records of
// one batch share their base colours, so consecutive records with the same mask reuse the colours.
export const recordColorMemo = { batch: null, mask: -1, mode: '', fill: new THREE.Color(), edge: new THREE.Color() };
// Extension colour layer (shapeColorOverride, see styledRecordColor): `true` means the host wrote
// the final colour into target; a colour replaces the base before the selection styling.
const HIDDEN_RECORD_COLOR = Object.freeze({ r: -4, g: 0, b: 0 });
const NO_SHAPE_RECORD = Object.freeze({ kind: 'shape', shape: null, source: null, records: null });
function overrideStyledColor(record, baseColor, fill, mask, mode, target, layer = record.layer) {
  const override = S.shapeColorOverride(record, baseColor, target, fill);
  if (override === true) return target;
  return styleColor(override || baseColor, mask, mode, target, layer ?? null, fill);
}

export function writeRecordColor(record, mode = colorBaseMode()) {
  const batch = record.batch;
  if (!batch || batch.disposed) return;
  if (S.isolateState && app.isolationHides(record)) {
    writeBatchSlot(batch, record.slot, HIDDEN_RECORD_COLOR, batch.edge ? HIDDEN_RECORD_COLOR : null, on.outline ? 0 : -1);
    return;
  }
  const mask = emphasisMask(record);
  const transparency = S.shapeTransparency ? recordTransparency(record) : 0;
  if (transparency === 255) {
    writeBatchSlot(batch, record.slot, HIDDEN_RECORD_COLOR, batch.edge ? HIDDEN_RECORD_COLOR : null, batch.flagCount ? 0 : -1);
    return;
  }
  // Flags are maintained only while the outline option or a transparency needs them (-1 = leave as is).
  const flag = on.outline || S.shapeTransparency || batch.flagCount ? (on.outline && mask & OUTLINE_MASK ? OUTLINE_BIT : 0) | (transparency >> 1) : -1;
  // Outlines stay readable on a translucent shape: they fade towards the background by half as much.
  const fadeEdge = (color) => (transparency ? fadedEdgeColor.copy(color).lerp(focusBackgroundColor.set(currentTheme().background), transparency / 510) : color);
  if (S.shapeColorOverride) {
    const fill = overrideStyledColor(record, recordFillBase(record), true, mask, mode, fillScratchColor);
    const edge = batch.edge ? overrideStyledColor(record, record.baseColor, false, mask, mode, recordColorMemo.edge) : null;
    writeBatchSlot(batch, record.slot, fill, edge && fadeEdge(edge), flag);
    return;
  }
  const memo = recordColorMemo;
  if (memo.batch !== batch || memo.mask !== mask || memo.mode !== mode || batch.kind === 'instance-batch') {
    styleColor(recordFillBase(record), mask, mode, memo.fill, batch.layer, true);
    if (batch.edge) styleColor(record.baseColor, mask, mode, memo.edge, batch.layer, false);
    memo.batch = batch; memo.mask = mask; memo.mode = mode;
  }
  writeBatchSlot(batch, record.slot, memo.fill, batch.edge ? fadeEdge(memo.edge) : null, flag);
}

export function fillArrayWith(array, color) {
  if (!array) return;
  const { r, g, b } = color;
  for (let offset = 0; offset < array.length; offset += 3) {
    array[offset] = r; array[offset + 1] = g; array[offset + 2] = b;
  }
}

// Repaints a whole batch in the non-emphasised colour of the mode; emphasised records follow.
function paintBatchBase(batch, mode) {
  const sample = batch.records[0];
  if (!sample) return;
  if (batch.flagArray && batch.flag && batch.flagCount) { batch.flagArray.fill(0); batch.flagCount = 0; batch.outlineCount = 0; markColorDirty(batch, 'flag', 0, batch.flagArray.length); }
  if (S.isolateState?.mode === 'only' && batch.kind !== 'instance-batch') {
    // Isolation: everything starts hidden; the isolated module's records are rewritten after this.
    fillArrayWith(batch.fill?.array, HIDDEN_RECORD_COLOR);
    if (batch.edge) fillArrayWith(batch.edge.array, HIDDEN_RECORD_COLOR);
    if (batch.fill) markColorDirty(batch, 'fill', 0, batch.fill.array.length);
    if (batch.edge) markColorDirty(batch, 'edge', 0, batch.edge.array.length);
    return;
  }
  // With an extension colour layer, uncoloured shapes may be dimmed: ask it about a shapeless record.
  const base = (color, fill, target) => (S.shapeColorOverride
    ? overrideStyledColor(NO_SHAPE_RECORD, color, fill, 0, mode, target, batch.layer)
    : styleColor(color, 0, mode, target, batch.layer, fill));
  fillArrayWith(batch.fill?.array, base(recordFillBase(sample), true, fillScratchColor));
  if (batch.edge) fillArrayWith(batch.edge.array, base(sample.baseColor, false, temporaryColor));
  if (batch.fill) markColorDirty(batch, 'fill', 0, batch.fill.array.length);
  if (batch.edge) markColorDirty(batch, 'edge', 0, batch.edge.array.length);
}

// Uploads only the changed span of each colour buffer, once per frame.
export function uploadPendingColors() {
  for (const batch of S.pendingColorUploads) {
    if (batch.disposed) continue;
    for (const [attribute, range] of [[batch.fill, batch.fillDirty], [batch.edge, batch.edgeDirty], [batch.flag, batch.flagDirty]]) {
      if (!attribute || range[1] <= range[0]) continue;
      attribute.clearUpdateRanges();
      if (range[1] - range[0] < attribute.array.length) attribute.addUpdateRange(range[0], range[1] - range[0]);
      attribute.needsUpdate = true;
      range[0] = Infinity;
      range[1] = -Infinity;
    }
  }
  S.pendingColorUploads = new Set();
}

export function allColorBatches() {
  const batches = [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches];
  if (S.instanceBatch) batches.push(S.instanceBatch);
  return batches;
}

export function addIndexedRecords(target, value) {
  if (!value) return;
  if (Array.isArray(value)) for (const record of value) target.add(record);
  else target.add(value);
}

// Every record emphasisMask() could flag, found through the indices instead of a full scan.
function collectEmphasizedRecords() {
  app.rebuildNetGroups();
  const records = new Set();
  if (S.selectedRenderRecord?.batch) records.add(S.selectedRenderRecord);
  for (const key of S.selectedNetKeys) {
    for (const shape of S.currentIndex?.shapesByNet.get(key) || []) addIndexedRecords(records, S.shapeRecordIndex[shape.shapeIndex]);
  }
  for (const shapeIndex of S.selectedPhysicalShapeIndices) addIndexedRecords(records, S.shapeRecordIndex[shapeIndex]);
  const pathSets = [];
  if (S.selectedHierarchyPaths.size) pathSets.push(S.selectedHierarchyPaths);
  if (S.highlightedMasterKey && S.highlightedMasterPaths.size) pathSets.push(S.highlightedMasterPaths);
  if (pathSets.length) {
    for (const byPath of [S.routingRecordsByPath, S.connectorRecordsByPath]) {
      for (const [path, list] of byPath) {
        if (pathSets.some((paths) => pathUnderSelection(path, paths))) for (const record of list) records.add(record);
      }
    }
  }
  if (S.highlightedMasterKey) for (const record of S.instanceRecordsByMaster.get(S.highlightedMasterKey) || []) records.add(record);
  for (const record of S.previewRecords) records.add(record);
  if (S.isolateState) for (const record of app.isolationRecords()) records.add(record);
  return records;
}

// `scope` = 'colors' when the caller changed nothing but record colours (see requestRender).
export function updateAllColors(scope) {
  const startedAt = performance.now();
  recordColorMemo.batch = null; // theme, palette and selection colours may have changed
  // Base mode (plain / x-ray / focus fade) decides the colour of everything not emphasised. When it
  // changes, every batch is refilled (typed-array fill); otherwise only records whose emphasis may
  // have changed are rewritten: the previous and the new emphasised sets, found through indices.
  const mode = colorBaseMode();
  const next = collectEmphasizedRecords();
  if (S.forceFullColorRefresh || mode !== S.lastColorBaseMode) {
    const batches = allColorBatches();
    for (const batch of batches) paintBatchBase(batch, mode);
    if (S.shapeColorOverride && !S.shapeOverrideIndices) {
      for (const batch of batches) for (const record of batch.records) writeRecordColor(record, mode);
    } else if (S.shapeColorOverride) {
      const coloured = new Set();
      for (const shapeIndex of S.shapeOverrideIndices) addIndexedRecords(coloured, S.shapeRecordIndex[shapeIndex]);
      for (const record of coloured) if (!next.has(record)) writeRecordColor(record, mode);
    }
    if (S.shapeTransparency) {
      const faded = new Set();
      for (const shapeIndex of S.transparentShapeIndices) addIndexedRecords(faded, S.shapeRecordIndex[shapeIndex]);
      for (const record of faded) if (!next.has(record)) writeRecordColor(record, mode);
    }
    for (const record of next) writeRecordColor(record, mode);
    S.forceFullColorRefresh = false;
  } else {
    for (const record of S.emphasizedRecords) if (!next.has(record)) writeRecordColor(record, mode);
    for (const record of next) writeRecordColor(record, mode);
  }
  S.emphasizedRecords = next;
  S.lastColorBaseMode = mode;
  app.refreshSelectionPanelState();
  app.updateInspector();
  S.extensionHooks.inspectorUpdated(); // extension-host hook: 'selection:changed' + extension selection actions
  S.screenOverlayDirty = true;
  S.minimapState.dirty = true;
  const sectionAuto = byId('sectionAutoBtn');
  if (sectionAuto) sectionAuto.disabled = !(S.selectedNetKeys.size || S.selectedPhysicalShapeIndices.size || S.selectedRenderRecord || S.selectedHierarchyPaths.size);
  S.lastColorUpdateMs = performance.now() - startedAt;
  app.requestRender(scope);
}

export function updateMaterialState() {
  const requestedAlpha = clamp(Number(alphaScale?.value || 1), 0.15, 1);
  const xrayFactor = xrayToggle?.checked ? 0.46 : 1;
  const opacity = requestedAlpha * xrayFactor;
  for (const material of S.surfaceMaterials) {
    material.opacity = opacity;
    material.transparent = opacity < 0.995;
    material.depthWrite = opacity >= 0.72;
    material.side = opacity < 0.85 || (sectionState.enabled && on.sectionCap) ? THREE.DoubleSide : THREE.FrontSide;
    material.needsUpdate = true;
  }
  app.updateWireframeVisibility();
  app.requestRender();
}
const previewColor = new THREE.Color(0xff4fa3);
