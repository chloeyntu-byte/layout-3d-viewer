// View option `offscreenArrows`: arrows at the viewport edge pointing at selected nets or modules that
// are out of view (click to fly there).
import { S } from '../state.js';
import { byId } from '../dom.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';

defineOption({
  id: 'offscreenArrows', title: 'Off-screen arrows', group: 'Navigation', cost: 'light', default: true,
  description: 'Arrows at the edge of the view towards selected nets or modules that are out of view',
  enable() { S.screenOverlayDirty = true; requestRender('overlay'); },
  disable() { const arrows = byId('offscreenArrows'); if (arrows) arrows.textContent = ''; },
});
