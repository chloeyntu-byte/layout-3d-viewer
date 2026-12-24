// View option `textLabels`: text labels of the layout (stream import) as screen labels.
// auto = shown when the layout has no pins (they are then the only names), on, off. The per-layout
// checkbox #textLabelsToggle (shown when the layout has labels) switches them for the current layout.
import { S } from '../state.js';
import { byId } from '../dom.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';
import { layoutLabels } from '../labels.js';

function refresh(value) {
  if (S.currentData) {
    const hasLabels = layoutLabels().length > 0;
    const hasPins = Array.isArray(S.currentElectricalData?.pins) && S.currentElectricalData.pins.length > 0;
    S.showTextLabels = hasLabels && (value === 'on' || (value === 'auto' && !hasPins));
    const toggle = byId('textLabelsToggle');
    if (toggle) toggle.checked = S.showTextLabels;
  }
  S.screenOverlayDirty = true;
  requestRender();
}

let listeners = null;
defineOption({
  id: 'textLabels', title: 'Text labels', group: 'Labels', type: 'choice', default: 'auto', offValue: 'off', cost: 'light',
  choices: [{ value: 'auto', label: 'Auto (layouts without pins)' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  description: 'Text labels from the layout as screen labels (capped, level of detail)',
  presets: { low: 'auto', off: 'off' },
  enable() {
    listeners = new AbortController();
    const control = byId('textLabelsControl');
    if (control) control.hidden = !(S.currentData && layoutLabels().length);
    const toggle = byId('textLabelsToggle');
    toggle?.addEventListener('change', () => { S.showTextLabels = toggle.checked; S.screenOverlayDirty = true; requestRender(); }, { signal: listeners.signal });
  },
  apply(value) { refresh(value); },
  disable() {
    listeners?.abort();
    listeners = null;
    S.showTextLabels = false;
    const toggle = byId('textLabelsToggle');
    if (toggle) toggle.checked = false;
    const control = byId('textLabelsControl');
    if (control) control.hidden = true;
    S.screenOverlayDirty = true;
    requestRender();
  },
});
