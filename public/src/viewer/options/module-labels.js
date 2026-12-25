// View option `moduleLabels`: floating names of large modules (hierarchy depth 1-2) when zoomed out.
// The value is the most names placed at once; 0 = off (no candidates are computed).
import { S } from '../state.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';

function refresh() { S.screenOverlayDirty = true; requestRender('overlay'); }

defineOption({
  id: 'moduleLabels', title: 'Module names', group: 'Labels', type: 'number', min: 0, max: 48, step: 4, default: 24, cost: 'light',
  description: 'Floating names of large modules when zoomed out; the number is the most shown at once (0 = off)',
  control: 'moduleLabelsToggle',
  presets: { low: 8, off: 0 },
  enable: refresh, apply: refresh, disable: refresh,
});
