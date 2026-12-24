// Motion preview ("fast mode"): draft layers while the camera moves.
import { S, app } from './state.js';
import { instancesToggle, pinsToggle, routingToggle } from './dom.js';
import { connectorRoot, instanceRoot, pinRoot, routingRoot } from './scene-graph.js';
import { layerSemantic, layerStackValue, normalizedLayerName } from './layers.js';
import { controls } from './controls.js';

function setRoutingSurfaceVisibility(visible) {
  for (const batch of S.surfaceBatches) batch.mesh.visible = visible;
  for (const batch of S.polygonBatches) batch.mesh.visible = visible;
}

// The `motionPreview` view option: true = draw a light draft (top layers' outlines) while the camera
// moves; false = keep the full scene while moving (only the pixel ratio drops).
let draftWhileMoving = true;
export function setMotionDraft(enabled) { draftWhileMoving = Boolean(enabled); }

export function beginFastMode() {
  window.clearTimeout(S.fastModeTimer);
  S.fastModeTimer = null;
  S.lastFastInteractionAt = performance.now();
  if (S.fastMode) return;
  S.fastMode = true;
  if (!draftWhileMoving) {
    S.fastDraftLayerCount = 0;
    app.syncRenderDPR();
    app.updatePerformanceInfo(true);
    app.requestRender();
    return;
  }
  const visibleMetals = [...S.routingLayerGroups.keys()]
    .filter((layer) => layerSemantic(S.layerMeta.get(layer) || { name: layer }) === 'metal' && S.layerVisibility.get(layer) !== false)
    .sort((first, second) => layerStackValue(S.layerMeta.get(second) || { name: second }) - layerStackValue(S.layerMeta.get(first) || { name: first }));
  const draftLayers = new Set(visibleMetals.slice(0, 3));
  const addVisibleDraftLayer = (layerName) => {
    const layer = normalizedLayerName(layerName);
    if (S.routingLayerGroups.has(layer) && S.layerVisibility.get(layer) !== false) draftLayers.add(layer);
  };
  if (S.selectedRenderRecord?.layer) addVisibleDraftLayer(S.selectedRenderRecord.layer);
  for (const netKey of S.selectedNetKeys) {
    let inspected = 0;
    for (const shape of S.currentIndex?.shapesByNet.get(netKey) || []) {
      addVisibleDraftLayer(shape.layer);
      inspected += 1;
      if (inspected >= 512 || draftLayers.size >= 6) break;
    }
  }
  if (!draftLayers.size) {
    const visibleLayers = [...S.routingLayerGroups.keys()]
      .filter((layer) => S.layerVisibility.get(layer) !== false)
      .sort((first, second) => layerStackValue(S.layerMeta.get(second)) - layerStackValue(S.layerMeta.get(first)));
    for (const layer of visibleLayers.slice(0, 3)) draftLayers.add(layer);
  }
  for (const [layer, group] of S.routingLayerGroups) group.visible = draftLayers.has(layer);
  setRoutingSurfaceVisibility(false);
  connectorRoot.visible = false;
  instanceRoot.visible = false;
  pinRoot.visible = false;
  S.fastDraftLayerCount = draftLayers.size;
  app.setEdgeOpacity(0.9);
  app.syncRenderDPR();
  // Draft outlines are the motion preview, so they show even when resting edges are off (Edges = None).
  for (const edgeObject of S.edgeObjects) edgeObject.visible = routingToggle?.checked !== false;
  app.updatePerformanceInfo(true);
  app.requestRender();
}

export function endFastModeSoon(delayMs = 180) {
  window.clearTimeout(S.fastModeTimer);
  const restoreFullMode = () => {
    const remaining = delayMs - (performance.now() - S.lastFastInteractionAt);
    if (remaining > 0 || controls.isInteracting() || controls.autoRotate || S.flightFrame != null) {
      S.fastModeTimer = window.setTimeout(restoreFullMode, Math.max(32, remaining));
      return;
    }
    S.fastMode = false;
    S.fastDraftLayerCount = 0;
    app.syncRenderDPR();
    routingRoot.visible = routingToggle?.checked !== false;
    setRoutingSurfaceVisibility(true);
    connectorRoot.visible = routingToggle?.checked !== false;
    instanceRoot.visible = instancesToggle?.checked === true;
    pinRoot.visible = pinsToggle?.checked !== false;
    for (const [layer, group] of S.routingLayerGroups) group.visible = S.layerVisibility.get(layer) !== false;
    for (const [layer, group] of S.connectorLayerGroups) group.visible = S.layerVisibility.get(layer) !== false;
    app.updateWireframeVisibility();
    pinRoot.traverse((object) => {
      if (object.userData.pinLabel) object.visible = pinsToggle?.checked !== false;
    });
    app.updatePerformanceInfo(true);
    app.requestRender();
  };
  S.fastModeTimer = window.setTimeout(restoreFullMode, delayMs);
}
