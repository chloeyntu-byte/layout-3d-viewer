// View option `explode`: extra space between stacked layers (E animates, slider in 3D appearance).
// Off: no button, no slider, no key, layers at their physical heights.
import { S } from '../state.js';
import { byId } from '../dom.js';
import { addKey, defineOption } from '../option-registry.js';
import { setExplode, toggleExplode } from '../explode.js';

let listeners = null;
let removeKey = null;
function showUi(visible) {
  const button = byId('explodeBtn');
  if (button) button.hidden = !visible;
  const row = byId('explodeScale')?.closest('label');
  if (row) row.hidden = !visible;
}

defineOption({
  id: 'explode', title: 'Layer gap (explode)', group: 'Tools', cost: 'free', default: true,
  description: 'Extra space between stacked layers (E animates); layer transforms only',
  enable() {
    listeners = new AbortController();
    const { signal } = listeners;
    byId('explodeScale')?.addEventListener('input', (event) => setExplode(event.target.value, false), { signal });
    byId('explodeScale')?.addEventListener('change', (event) => setExplode(event.target.value, true), { signal });
    byId('explodeBtn')?.addEventListener('click', toggleExplode, { signal });
    removeKey = addKey('KeyE', (event) => { if (event.altKey) return false; toggleExplode(); return true; });
    showUi(true);
  },
  disable() {
    listeners?.abort();
    listeners = null;
    removeKey?.();
    if (S.explodeState.animation) { cancelAnimationFrame(S.explodeState.animation); S.explodeState.animation = null; }
    if (S.explodeState.amount) setExplode(0, true);
    showUi(false);
  },
});
