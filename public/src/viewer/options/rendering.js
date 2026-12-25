// Rendering view options. Each existing control keeps its DOM id and mirrors its option.
//   edges          which outlines a still frame draws (#edgeDetail);
//   quality        resting-frame pixel ratio / supersampling (#qualitySelect);
//   viaLod         via merge grid in um, 0 = exact vias (#viaMerge; per layout, not persisted);
//   cameraFlight   fly to a target or jump (auto = jump without a GPU);
//   motionPreview  draft of the top layers while the camera moves, or the full scene.
import { S } from '../state.js';
import { edgeDetailSelect, qualitySelect, viaMerge } from '../dom.js';
import { requestRender, resizeRenderer } from '../render-loop.js';
import { setMotionDraft } from '../motion.js';
import { updateWireframeVisibility } from '../scene-build.js';
import { defineOption, softwareRendererName } from '../option-registry.js';
import { renderer } from '../renderer.js';
import { setCameraFlights } from '../camera.js';

defineOption({
  id: 'edges', title: 'Edges', group: 'Rendering', type: 'choice', default: 'conductors', offValue: 'none', cost: 'frame',
  choices: [{ value: 'conductors', label: 'Conductors' }, { value: 'all', label: 'All, incl. vias' }, { value: 'none', label: 'None' }],
  description: 'Outlines on still frames; vias and contacts are the densest (All costs the most draw time)',
  control: 'edgeDetail',
  // (The drawing code reads the control, which a change through the API has not reached yet.)
  apply(value) { if (edgeDetailSelect) edgeDetailSelect.value = value; updateWireframeVisibility(); },
  disable() { if (edgeDetailSelect) edgeDetailSelect.value = 'none'; updateWireframeVisibility(); },
});

defineOption({
  id: 'quality', title: 'Quality', group: 'Rendering', type: 'choice', default: 'auto', cost: 'frame', keepInPresets: true,
  choices: [{ value: 'auto', label: 'Auto' }, { value: 'quality', label: 'Quality' }, { value: 'balanced', label: 'Balanced' }, { value: 'fast', label: 'Fast' }],
  description: 'Supersampling of still frames (Fast = 1 pixel per screen pixel, recommended for software rendering)',
  control: 'qualitySelect',
  presets: { low: 'fast' },
  apply(value) { if (qualitySelect) qualitySelect.value = value; if (S.currentData) resizeRenderer(); },
});

defineOption({
  id: 'viaLod', title: 'Via LOD', group: 'Rendering', type: 'number', min: 0, max: 5, step: 0.5, default: 0, cost: 'free', persist: false,
  description: 'Merge vias on a grid of this size in um (0 = exact); set per layout, automatic on large layouts',
  control: 'viaMerge', // the slider in 3D appearance; per-layout automatic values are read back live
  read: () => Number(viaMerge?.value || 0),
  apply(value) {
    if (!viaMerge || Number(viaMerge.value) === value) return;
    viaMerge.value = String(value);
    viaMerge.dispatchEvent(new Event('input'));
    viaMerge.dispatchEvent(new Event('change'));
  },
  disable() { if (viaMerge && Number(viaMerge.value) !== 0) { viaMerge.value = '0'; viaMerge.dispatchEvent(new Event('input')); viaMerge.dispatchEvent(new Event('change')); } },
});

defineOption({
  id: 'motionPreview', title: 'Motion preview', group: 'Rendering', cost: 'free', default: true, keepInPresets: true,
  description: 'While the camera moves, draw a light draft of the top layers; off draws the full scene (needs a GPU)',
  enable() { setMotionDraft(true); },
  disable() { setMotionDraft(false); requestRender(); },
});

defineOption({
  id: 'cameraFlight', title: 'Camera flights', group: 'Rendering', type: 'choice', default: 'auto', offValue: 'off', cost: 'free',
  choices: [{ value: 'auto', label: 'Auto (with a GPU)' }, { value: 'on', label: 'On' }, { value: 'off', label: 'Off' }],
  description: 'Fly to a found or selected item; off jumps there at once, which shows it sooner when the browser renders in software',
  presets: { off: 'off', low: 'off' },
  apply(value) { setCameraFlights(value === 'on' || !softwareRendererName(renderer.getContext())); },
  disable() { setCameraFlights(false); },
});
