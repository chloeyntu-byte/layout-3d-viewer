// View option `selectionInFront`: the selected shapes are drawn over whatever covers them, so an inner net is
// visible under supply metal or a coil. Extensions ask for the same with api.overlay.focus({ xray: true }).
import { S } from '../state.js';
import { requestRender } from '../render-loop.js';
import { defineOption } from '../option-registry.js';

function set(value) { S.selectionInFront = value; requestRender('overlay'); }
defineOption({
  id: 'selectionInFront', title: 'Selection in front', group: 'Selection', cost: 'free', default: false,
  description: 'Draw selected and coloured shapes over the metal that covers them',
  enable: () => set(true),
  disable: () => set(false),
});
