// View option `depthShading`: lower layers slightly darker than upper ones (a material tint per layer
// batch, set once; nothing per frame).
import { S, app } from '../state.js';
import { surfaceTintColor } from '../scene-graph.js';
import { layerHeightRank } from '../layers.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';

let enabled = false;
function layerDepthTint(layerName, target) {
  target.copy(surfaceTintColor);
  if (!enabled) return target;
  const rank = layerHeightRank(layerName);
  const factor = rank === undefined ? 0.9 : 0.8 + 0.2 * rank;
  return target.multiplyScalar(factor);
}
app.layerDepthTint = layerDepthTint; // materials.js tints new layer materials with it

function applyDepthShading() {
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    const material = batch.mesh?.material;
    if (material && S.surfaceMaterials.has(material)) layerDepthTint(batch.layer, material.color);
  }
  requestRender();
}

defineOption({
  id: 'depthShading', title: 'Depth shading', group: 'Shading', cost: 'free', default: true,
  description: 'Lower layers slightly darker than upper ones (one tint per layer material)',
  legacyKey: ['vl3d.depthShading.v1', (value) => (value ? 'on' : 'off'), (raw) => raw !== 'off'],
  control: 'depthShadingToggle',
  enable() { enabled = true; applyDepthShading(); },
  disable() { enabled = false; applyDepthShading(); },
});
