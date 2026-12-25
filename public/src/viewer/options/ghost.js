// View option `ghost`: layered ghost. When the rest of the layout is faded around a selection, upper
// metals keep more of their colour and their outlines than lower layers and vias, so the frame of the
// layout stays. Off: every faded record uses the same 0.62 blend towards the background.
import { S, app } from '../state.js';
import { layerHeightRank } from '../layers.js';
import { updateAllColors } from '../colors.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';

function ghostAmount(layer, fill) {
  const rank = layerHeightRank(layer);
  // Vias/contacts/aux layers fade most; the top metal least. Outlines fade less than fills.
  const base = rank === undefined ? 0.8 : 0.74 - 0.22 * rank;
  return fill ? base : base - 0.18;
}
app.ghostAmount = ghostAmount; // colors.js calls it only while on.ghost

function repaint() {
  if (!S.currentData) return;
  updateAllColors();
  requestRender(); // the amounts are part of the stored picture (base-cache.js)
}

defineOption({
  id: 'ghost', title: 'Layered ghost', group: 'Selection', cost: 'free', default: true,
  description: 'When the layout is dimmed around a selection, upper metals stay more visible than lower layers and vias',
  presets: { low: false },
  enable: repaint,
  disable: repaint,
});
