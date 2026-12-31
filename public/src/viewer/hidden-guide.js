// The card in the middle of an empty picture: a layout of which no layer is shown because nobody knows what the layers
// are (a stream file without a layer map), or one without shapes. Says so and leads on.
import { S, app } from './state.js';
import { viewport } from './dom.js';
import { defaultLayerVisibility } from './layers.js';

let card = null;
let dismissedFor = null; // the layout for which "Show all" or a layer switch was used

function build() {
  const root = document.createElement('div');
  root.className = 'hidden-guide';
  root.id = 'hiddenGuide';
  root.setAttribute('role', 'note');
  root.hidden = true;
  viewport.append(root);
  return root;
}
const button = (label, onClick) => { const node = document.createElement('button'); node.type = 'button'; node.textContent = label; node.addEventListener('click', onClick); return node; };

/** Called with every change of the layer list or its switches (updateStats). */
export function updateHiddenGuide() {
  const data = S.currentData;
  const drawn = data?.layers.filter((layer) => !layer.inferred) || [];
  const empty = Boolean(data) && !data.shapes.length && !data.instances.length;
  const shown = drawn.some((layer) => S.layerVisibility.get(layer.name) !== false);
  if (shown && data) dismissedFor = data;
  const unknown = Boolean(data) && !empty && !shown && drawn.length > 0 && !drawn.some(defaultLayerVisibility) && dismissedFor !== data;
  if (!empty && !unknown) { if (card) card.hidden = true; return; }
  card ||= build();
  const title = document.createElement('strong'); const text = document.createElement('p'); const actions = document.createElement('div');
  if (empty) {
    title.textContent = 'This layout has no shapes';
    text.textContent = `${data.cell} was read, but there is nothing in it to draw.`;
    card.replaceChildren(title, text);
  } else {
    title.textContent = `${drawn.length} ${drawn.length === 1 ? 'layer is' : 'layers are'} hidden: their role is not known`;
    text.textContent = 'The file has layer numbers but no names. Say which are metal, via or poly, or open it with a layer profile.';
    actions.append(button('Set layer roles…', () => window.VL3D.tech.openPanel({ role: 'layers' })), button('Show all', () => { for (const layer of drawn) app.updateLayerVisibility(layer.name, true); app.updateLayerPanel(); }));
    actions.firstChild.className = 'primary';
    card.replaceChildren(title, text, actions);
  }
  card.hidden = false;
}
