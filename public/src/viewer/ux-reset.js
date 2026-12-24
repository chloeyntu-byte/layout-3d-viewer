// Per-layout reset of view tools.
import { S } from './state.js';
import { byId } from './dom.js';
import { renderer } from './renderer.js';
import { sectionState, sectionUniforms } from './shader-state.js';
import { renderNetLegend } from './selection.js';
import { layoutLabels } from './labels.js';
import { clearSectionOutline, sectionListeners, syncSectionHooks } from './section.js';
import { closeContextMenu, hideHoverTip } from './pointing.js';
import { updateExplodeControl } from './explode.js';
import { getOption } from './option-registry.js';

// ---- Per-layout reset, isolation toggle, layer explode, view bookmarks, examples, key help --------
export function resetUxStateForLayout() {
  S.netRoots = [];
  S.netGroupSignature = '';
  S.netGroupOf = new Map();
  S.netGroupCount = 0;
  S.previewRecords = new Set();
  S.previewTarget = null;
  S.activeLabelFlag = null;
  S.layerSoloState = null;
  S.isolateState = null;
  S.netRowIndex = null;
  hideHoverTip();
  closeContextMenu();
  sectionState.enabled = false;
  sectionState.offset = null;
  sectionState.fraction = 0.5;
  sectionState.flip = false;
  // The ghost pass redraws every triangle once more (blended): on by default for small and medium
  // layouts only (up to 50 000 shapes; the checkbox turns it on for any size).
  const ghost = getOption('sectionGhost') ?? 'auto';
  sectionState.ghost = ghost === 'on' || (ghost === 'auto' && (S.currentData?.shapes?.length || 0) <= 50000);
  renderer.localClippingEnabled = false;
  sectionUniforms.capStrength.value = 0;
  clearSectionOutline();
  syncSectionHooks();
  for (const listener of sectionListeners) listener();
  S.explodeState.amount = 0;
  S.explodeOrder = null;
  updateExplodeControl();
  S.screenOverlayDirty = true;
  S.minimapState.dirty = true;
  const labelsToggle = byId('textLabelsToggle');
  const hasLabels = layoutLabels().length > 0;
  if (byId('textLabelsControl')) byId('textLabelsControl').hidden = !hasLabels || getOption('textLabels') === 'off';
  // Without pins, text labels are the only names on the layout: `auto` shows them (capped, LOD).
  const textLabels = getOption('textLabels') ?? 'auto';
  S.showTextLabels = hasLabels && (textLabels === 'on'
    || (textLabels === 'auto' && !(Array.isArray(S.currentElectricalData?.pins) && S.currentElectricalData.pins.length)));
  if (labelsToggle) labelsToggle.checked = S.showTextLabels;
  renderNetLegend();
}
