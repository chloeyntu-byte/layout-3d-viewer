// View option `pinLabels`: names of the pins on the selected nets, with leader lines.
import { S } from '../state.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';

function refresh() { S.screenOverlayDirty = true; requestRender('overlay'); }

defineOption({
  id: 'pinLabels', title: 'Pin names of selected nets', group: 'Labels', cost: 'light', default: true,
  description: 'Pin names with leader lines on the selected nets (up to 30)',
  enable: refresh, disable: refresh,
});
