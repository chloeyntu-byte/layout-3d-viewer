// View option `reload.auto`: what to do when the file behind the opened layout changes (viewer/reload.js).
import { defineOption } from '../option-registry.js';
import { resumeLooking, setReloadMode } from '../reload.js';

let listeners = null;
defineOption({
  id: 'reload.auto', title: 'When the file changes', group: 'Tools', type: 'choice', default: 'auto', offValue: 'off', cost: 'free',
  choices: [{ value: 'auto', label: 'Reload' }, { value: 'ask', label: 'Tell me' }, { value: 'off', label: 'Do not look' }],
  description: 'Watch the opened layout on the local server; a reload keeps camera, layers, selection, section and analysis mode',
  presets: { off: 'off' },
  enable() {
    listeners = new AbortController();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) resumeLooking(); }, { signal: listeners.signal });
  },
  apply: setReloadMode,
  disable() { listeners?.abort(); listeners = null; setReloadMode('off'); },
});
