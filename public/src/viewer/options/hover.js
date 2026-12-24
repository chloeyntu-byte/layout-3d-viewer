// View option `hover`: tooltip with layer, net, module and size under the cursor. The viewer's
// pointer-move handler (events.js) runs its grid pick only while on.hover; off adds no work.
import { defineOption } from '../option-registry.js';
import { hideHoverTip } from '../pointing.js';

defineOption({
  id: 'hover', title: 'Hover info', group: 'Pointing', cost: 'light', default: true,
  description: 'Tooltip with layer, net, module and size under the cursor (one grid pick per pointer move)',
  legacyKey: ['vl3d.hoverInfo.v1', (value) => (value ? 'on' : 'off'), (raw) => raw !== 'off'],
  control: 'hoverInfoToggle',
  disable() { hideHoverTip(); },
});
