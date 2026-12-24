// View option `clickSelect`: a click on a shape selects its net (or the shape), Alt+click walks down
// the stack, a double click selects the module. Off: clicks only orbit/pan and emit extension picks.
import { canvas } from '../dom.js';
import { defineOption } from '../option-registry.js';
import { handleCanvasDoubleClick } from '../pointing.js';

defineOption({
  id: 'clickSelect', title: 'Click selects', group: 'Pointing', cost: 'free', default: true,
  description: 'Click selects the net or shape under the cursor, Alt+click the next one below, double click the module',
  legacyKey: ['vl3d.clickSelect.v1', (value) => (value ? 'on' : 'off'), (raw) => raw !== 'off'],
  control: 'clickSelectToggle',
  enable() { canvas?.addEventListener('dblclick', handleCanvasDoubleClick); },
  disable() { canvas?.removeEventListener('dblclick', handleCanvasDoubleClick); },
});
