// View options of the section plane (core in section.js):
//   section       the tool itself: toolbar button, panel, handle, keys S / [ / ];
//   sectionGhost  faint pass of the removed side (auto: layouts up to 50 000 shapes);
//   sectionCap    cut faces filled in the layer colour with a hatch (double-sided materials while cutting).
// Off: no listeners, no plane objects, no extra pass; an active cut is removed.
import { S } from '../state.js';
import { byId } from '../dom.js';
import { sectionState } from '../shader-state.js';
import { requestRender } from '../render-loop.js';
import { addKey, defineOption } from '../option-registry.js';
import { bindSectionControls, bindSectionHandle, nudgeSection, releaseSection, setSection, syncSectionControls } from '../section.js';

let listeners = null;
let keys = [];
function showUi(visible) {
  for (const id of ['sectionBtn', 'sectionPanel']) { const element = byId(id); if (element) element.hidden = !visible; }
}

defineOption({
  id: 'section', title: 'Section plane', group: 'Tools', cost: 'free', default: true,
  description: 'Cut the layout with a vertical plane (S, [ ], drag the handle); costs nothing until a cut is active',
  enable() {
    listeners = new AbortController();
    bindSectionControls(listeners.signal);
    bindSectionHandle(listeners.signal);
    keys = [
      addKey('KeyS', (event) => { if (event.altKey) return false; setSection({ enabled: !sectionState.enabled }); return true; }),
      addKey('BracketLeft', (event) => { nudgeSection(-1, event.shiftKey); return true; }),
      addKey('BracketRight', (event) => { nudgeSection(1, event.shiftKey); return true; }),
    ];
    showUi(true);
  },
  disable() {
    listeners?.abort();
    listeners = null;
    for (const remove of keys) remove();
    keys = [];
    releaseSection();
    showUi(false);
    requestRender();
  },
});

function ghostFor(value) {
  return value === 'on' || (value === 'auto' && (S.currentData?.shapes?.length || 0) <= 50000);
}
defineOption({
  id: 'sectionGhost', title: 'Section ghost', group: 'Tools', type: 'choice', default: 'auto', offValue: 'off', cost: 'frame',
  choices: [{ value: 'auto', label: 'Auto (up to 50 000 shapes)' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  description: 'While cutting, the removed side stays as a faint ghost (draws the layout once more on still frames)',
  control: 'sectionGhost',
  fromControl: (element) => (element.checked ? 'on' : 'off'),
  toControl: (element) => { element.checked = Boolean(sectionState.ghost); },
  presets: { low: 'off', off: 'off' },
  apply(value) { if (ghostFor(value) !== sectionState.ghost) setSection({ ghost: ghostFor(value) }, { quiet: true }); },
  disable() { if (sectionState.ghost) setSection({ ghost: false }, { quiet: true }); else syncSectionControls(); },
});

defineOption({
  id: 'sectionCap', title: 'Section cap', group: 'Tools', cost: 'frame', default: true,
  description: 'Fill the cut faces in the layer colour with a light hatch (materials become double sided while cutting)',
  enable() { if (sectionState.enabled) setSection({}, { quiet: true }); },
  disable() { if (sectionState.enabled) setSection({}, { quiet: true }); },
});
