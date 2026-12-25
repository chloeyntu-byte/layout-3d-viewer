// Per-record colours: emphasis masks, typed-array colour slots, dirty-range uploads.
import * as THREE from '../../vendor/three.module.min.js';
import { pathUnderSelection } from '../model.js';
import { S, app } from './state.js';
import { alphaScale, byId, themeSelect, xrayToggle } from './dom.js';
import { clamp } from './util.js';
import { currentTheme } from './theme.js';
import { exactSelectionColor, focusBackgroundColor, selectionNetColor, selectionPathColor, temporaryColor } from './scene-graph.js';
import { normalizedLayerName } from './layers.js';
import { fadeUniforms, sectionState } from './shader-state.js';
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
// The buffers of all other records hold their plain colours. Fading them around a selection or a shape
// colouring is done by the shaders (updateFade), so switching it on or off rewrites nothing; a full
// repaint (palette, module isolation) is a typed-array fill per batch.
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
// vl3dFlag, one byte per record: bit 7 = inside the selection outline's mask, bit 6 = "styled": the colour is
// final and never faded (selected, previewed or coloured records), bits 0-5 = transparency (0 = opaque,
// 63 = almost gone), drawn by the surface shader as an ordered dither (materials.js).
const OUTLINE_BIT = 128;
const STYLED_BIT = 64;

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
  S.plainColorSerial += 1;
  const mode = colorBaseMode();
  for (const record of touched) writeRecordColor(record, mode);
  app.requestRender();
}

// api.overlay.focus(): meshes kept ready for `indices` (options/base-cache.js); with `xray` they are drawn in
// front of everything else, `fade` fades the rest as a shape colouring does.
export function setFocusShapes(key, focus) {
  const before = S.focusShapes.get(key);
  if (focus) S.focusShapes.set(key, focus); else if (!S.focusShapes.delete(key)) return;
  S.focusSerial += 1;
  if (S.layoutBuilding) return; // the layout is being replaced
  if (before?.xray || before?.fade || focus?.xray || focus?.fade) updateAllColors(); else app.requestRender('overlay');
}
/** Are the styled shapes drawn in front of the rest of the layout, whatever covers them? */
export const styledInFront = () => S.styledRecords.size > 0 && (S.xrayRecords.size > 0 || S.selectionInFront);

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

// How far a record of a layer fades towards the background around a selection.
export function selectionFade(layer, fill) { return layer == null || !on.ghost ? 0.62 : app.ghostAmount(layer, fill); }

function styleColor(baseColor, mask, mode, target, layer = null, fill = true) {
  target.copy(baseColor || FALLBACK_RECORD_COLOR);
  const emphasised = (mask & (EMPHASIS_PATH | EMPHASIS_NET | EMPHASIS_MASTER)) !== 0;
  if (!emphasised && mode === 'xray') target.multiplyScalar(0.2);
  else if (!emphasised && mode === 'dim') target.lerp(focusBackgroundColor.set(currentTheme().background), selectionFade(layer, fill));
  if (mask & EMPHASIS_MASTER) target.lerp(selectionPathColor, 0.46);
  if (mask & EMPHASIS_PATH) target.lerp(selectionPathColor, 0.72);
  if (mask & EMPHASIS_NET) target.lerp(netGroupColor(mask >>> EMPHASIS_GROUP_SHIFT), 0.82);
  if (mask & EMPHASIS_EXACT) target.lerp(exactSelectionColor, 0.86);
  if (mask & EMPHASIS_PREVIEW) target.lerp(previewColor, 0.78);
  return target;
}

function recordFillBase(record) {
  return record.layer ? S.layerFillColors.get(normalizedLayerName(record.layer)) || record.baseColor : record.baseColor;
}

function markColorDirty(batch, which, start, end) {
  const range = batch[which];
  if (start < range[0]) range[0] = start;
  if (end > range[1]) range[1] = end;
  S.pendingColorUploads.add(batch);
}

// Writes one record's colours and flag (-1 = leave it). What is already there is not uploaded again.
export function writeBatchSlot(batch, slot, fill, edge, flag = -1) {
  const polygon = Boolean(batch.vertexStart);
  const first = polygon ? batch.vertexStart[slot] : slot, count = polygon ? batch.vertexCount[slot] : 1;
  const edgeFirst = polygon ? batch.edgeStart[slot] : slot, edgeCount = polygon ? batch.edgeCount[slot] : 1;
  if (flag >= 0 && batch.flagArray && batch.flagArray[first] !== flag) {
    const previous = batch.flagArray[first];
    batch.flagCount = Math.max(0, (batch.flagCount || 0) + (flag ? 1 : 0) - (previous ? 1 : 0));
    batch.outlineCount = Math.max(0, (batch.outlineCount || 0) + (flag >> 7) - (previous >> 7));
    batch.flagArray.fill(flag, first, first + count);
    markColorDirty(batch, 'flagDirty', first, first + count);
    if (batch.edgeFlagArray) { batch.edgeFlagArray.fill(flag, edgeFirst, edgeFirst + edgeCount); markColorDirty(batch, 'edgeFlagDirty', edgeFirst, edgeFirst + edgeCount); }
  }
  if (fill && batch.fill) writeColor(batch, 'fillDirty', batch.fill.array, first, count, fill);
  if (edge && batch.edge) writeColor(batch, 'edgeDirty', batch.edge.array, edgeFirst, edgeCount, edge);
}
function writeColor(batch, which, array, first, count, { r, g, b }) {
  const start = first * 3, end = start + count * 3;
  if (array[start] === Math.fround(r) && array[start + 1] === Math.fround(g) && array[start + 2] === Math.fround(b)) return;
  for (let offset = start; offset < end; offset += 3) { array[offset] = r; array[offset + 1] = g; array[offset + 2] = b; }
  markColorDirty(batch, which, start, end);
}

// Colours one record from the current selection state (exactly the old per-record rule). Records of
// one batch share their base colours, so consecutive records with the same mask reuse the colours.
export const recordColorMemo = { batch: null, mask: -1, mode: '', fill: new THREE.Color(), edge: new THREE.Color() };
// Extension colour layer (S.shapeColorOverride): `true` means the host wrote the final colour into
// target; a colour replaces the base before the selection styling.
const HIDDEN_RECORD_COLOR = Object.freeze({ r: -4, g: 0, b: 0 });
const overrideColor = new THREE.Color();

export function writeRecordColor(record, mode = colorBaseMode()) {
  const { batch } = record;
  if (!batch || batch.disposed) return;
  const mask = emphasisMask(record);
  const memo = recordColorMemo;
  if (batch.kind === 'instance-batch') { // module boxes: no flags, faded here
    writeBatchSlot(batch, record.slot, styleColor(record.baseColor, mask, mode, memo.fill, null, true), null);
    memo.batch = null;
    return;
  }
  if (writeUnstyled(record, false)) return;
  const shaded = S.shapeColorOverride && S.shapeColorOverride(record, recordFillBase(record), overrideColor, true) === true;
  if (!mask && !shaded && !S.xrayRecords.has(record)) { writeUnstyled(record, true); return; }
  const transparency = S.shapeTransparency ? recordTransparency(record) : 0;
  const flag = STYLED_BIT | (on.outline && mask & OUTLINE_MASK ? OUTLINE_BIT : 0) | (transparency >> 2);
  if (S.shapeColorOverride) {
    const fill = shaded ? fillScratchColor.copy(overrideColor) : !mask ? recordFillBase(record) : styleColor(S.shapeColorOverride(record, recordFillBase(record), overrideColor, true) || recordFillBase(record), mask, mode, fillScratchColor, batch.layer, true);
    let edge = null;
    if (batch.edge) {
      const own = S.shapeColorOverride(record, record.baseColor, overrideColor, false);
      edge = own === true ? memo.edge.copy(overrideColor) : !mask ? record.baseColor : styleColor(own || record.baseColor, mask, mode, memo.edge, batch.layer, false);
    }
    memo.batch = null;
    writeBatchSlot(batch, record.slot, fill, edge && fadeEdge(edge, transparency), flag);
    return;
  }
  if (memo.batch !== batch || memo.mask !== mask || memo.mode !== mode) {
    styleColor(recordFillBase(record), mask, mask ? mode : 'normal', memo.fill, batch.layer, true);
    if (batch.edge) styleColor(record.baseColor, mask, mask ? mode : 'normal', memo.edge, batch.layer, false);
    memo.batch = batch; memo.mask = mask; memo.mode = mode;
  }
  writeBatchSlot(batch, record.slot, memo.fill, batch.edge ? fadeEdge(memo.edge, transparency) : null, flag);
}

// Outlines stay readable on a translucent shape: they fade towards the background by half as much.
function fadeEdge(color, transparency) {
  return transparency ? fadedEdgeColor.copy(color).lerp(focusBackgroundColor.set(currentTheme().background), transparency / 510) : color;
}

/** Writes what a record looks like without selection or colouring. With `always` = false only when it is hidden; returns whether it was written. */
export function writeUnstyled(record, always = true) {
  const { batch } = record;
  const transparency = S.shapeTransparency ? recordTransparency(record) : 0;
  if (transparency === 255 || (S.isolateState && app.isolationHides(record))) {
    writeBatchSlot(batch, record.slot, HIDDEN_RECORD_COLOR, batch.edge ? HIDDEN_RECORD_COLOR : null, 0);
    return true;
  }
  if (always) writeBatchSlot(batch, record.slot, recordFillBase(record), batch.edge ? fadeEdge(record.baseColor, transparency) : null, transparency >> 2);
  return always;
}

export function fillArrayWith(array, color) {
  if (!array) return;
  const { r, g, b } = color;
  for (let offset = 0; offset < array.length; offset += 3) {
    array[offset] = r; array[offset + 1] = g; array[offset + 2] = b;
  }
}

// Repaints a whole batch in its plain colour; styled, translucent and isolated records follow.
function paintBatchBase(batch, mode) {
  const sample = batch.records[0];
  if (!sample) return;
  if (batch.flagArray && batch.flagCount) {
    batch.flagArray.fill(0); batch.flagCount = 0; batch.outlineCount = 0;
    if (batch.flag) markColorDirty(batch, 'flagDirty', 0, batch.flagArray.length);
    if (batch.edgeFlagArray) { batch.edgeFlagArray.fill(0); markColorDirty(batch, 'edgeFlagDirty', 0, batch.edgeFlagArray.length); }
  }
  const instances = batch.kind === 'instance-batch';
  // Isolation: everything starts hidden; the isolated module's records are rewritten after this.
  const hidden = S.isolateState?.mode === 'only' && !instances;
  if (batch.fill) {
    fillArrayWith(batch.fill.array, hidden ? HIDDEN_RECORD_COLOR : instances ? styleColor(sample.baseColor, 0, mode, fillScratchColor) : recordFillBase(sample));
    markColorDirty(batch, 'fillDirty', 0, batch.fill.array.length);
  }
  if (batch.edge) {
    fillArrayWith(batch.edge.array, hidden ? HIDDEN_RECORD_COLOR : sample.baseColor);
    markColorDirty(batch, 'edgeDirty', 0, batch.edge.array.length);
  }
}

const fadeColor = new THREE.Color();
/**
 * What fades records without a style of their own: { selection: null | { color, amount(layer, fill) },
 * shape: null | { color, amount, gain } }, linear colours. The shaders follow it (updateFade).
 */
export function currentFade() {
  const mode = colorBaseMode();
  return {
    selection: mode === 'xray' ? { color: fadeColor.setRGB(0, 0, 0), amount: () => 0.8 }
      : mode === 'dim' ? { color: fadeColor.set(currentTheme().background), amount: selectionFade } : null,
    shape: (S.shapeColorOverride && S.shapeFade) || [...S.focusShapes.values()].map((focus) => focus.fade).findLast(Boolean) || null,
  };
}
export function updateFade() {
  const { selection, shape } = currentFade();
  const write = (target, color, amount, gain = 1) => (color ? target.set(color.r * gain, color.g * gain, color.b * gain, amount) : target.set(0, 0, 0, 0));
  write(fadeUniforms.shape.value, shape?.color, shape?.amount, shape?.gain);
  write(fadeUniforms.shapeEdge.value, shape?.color, shape?.amount);
  write(fadeUniforms.selection.value, selection?.color, selection?.amount(null, true));
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    const { userData } = batch.mesh.material;
    userData.fadeShare.value = selectionFade(batch.layer, true);
    write(userData.fade.value, selection?.color, selection?.amount(batch.layer, true));
    if (!batch.edgeObject) continue;
    const { uniforms } = batch.edgeObject.material;
    uniforms.fadeShare.value = selectionFade(batch.layer, false);
    write(uniforms.fade.value, selection?.color, selection?.amount(batch.layer, false));
  }
}

// Uploads only the changed span of each colour buffer, once per frame.
export function uploadPendingColors() {
  for (const batch of S.pendingColorUploads) {
    if (batch.disposed) continue;
    for (const [attribute, range] of [[batch.fill, batch.fillDirty], [batch.edge, batch.edgeDirty], [batch.flag, batch.flagDirty], [batch.edgeFlag, batch.edgeFlagDirty]]) {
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
  return records;
}

/**
 * Brings the colour buffers and the fade to the current selection, preview and shape colouring. Costs the
 * records that are or were styled; S.forceFullColorRefresh repaints everything first. Callers that
 * change more than this (theme, geometry, visibility) request their own full frame.
 */
export function updateAllColors() {
  const startedAt = performance.now();
  recordColorMemo.batch = null; // theme, palette and selection colours may have changed
  const mode = colorBaseMode();
  const next = collectEmphasizedRecords();
  if (S.shapeColorOverride) {
    if (S.shapeOverrideIndices) for (const shapeIndex of S.shapeOverrideIndices) addIndexedRecords(next, S.shapeRecordIndex[shapeIndex]);
    else for (const batch of allColorBatches()) for (const record of batch.records) next.add(record);
  }
  S.xrayRecords = new Set();
  for (const { indices, xray } of S.focusShapes.values()) if (xray) for (const index of indices) addIndexedRecords(S.xrayRecords, S.shapeRecordIndex[index]);
  for (const record of S.xrayRecords) next.add(record);
  if (S.forceFullColorRefresh) {
    for (const batch of allColorBatches()) paintBatchBase(batch, mode);
    S.plainColorSerial += 1;
    const others = new Set(S.isolateState ? app.isolationRecords() : []);
    for (const shapeIndex of S.transparentShapeIndices || []) addIndexedRecords(others, S.shapeRecordIndex[shapeIndex]);
    for (const record of others) if (!next.has(record)) writeUnstyled(record);
    S.forceFullColorRefresh = false;
  } else {
    if (S.instanceBatch && mode !== S.lastColorBaseMode) for (const record of S.instanceBatch.records) if (!next.has(record)) writeRecordColor(record, mode);
    for (const record of S.styledRecords) if (!next.has(record)) writeRecordColor(record, mode);
  }
  for (const record of next) writeRecordColor(record, mode);
  S.styledRecords = next;
  S.styledSerial += 1;
  S.lastColorBaseMode = mode;
  updateFade();
  app.refreshSelectionPanelState();
  app.updateInspector();
  S.extensionHooks.inspectorUpdated(); // extension-host hook: 'selection:changed' + extension selection actions
  S.screenOverlayDirty = true;
  S.minimapState.dirty = true;
  const sectionAuto = byId('sectionAutoBtn');
  if (sectionAuto) sectionAuto.disabled = !(S.selectedNetKeys.size || S.selectedPhysicalShapeIndices.size || S.selectedRenderRecord || S.selectedHierarchyPaths.size);
  S.lastColorUpdateMs = performance.now() - startedAt;
  app.requestRender('colors');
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
