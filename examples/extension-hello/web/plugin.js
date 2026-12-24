// Example VL3D extension (docs/EXTENSION_API.md): colours the selected net (or physical trace) by shape
// area with a legend, labels the selected pin, and calls its echo backend through the server proxy.
export const id = 'extension-hello';

function polygonArea(ring) {
  let twice = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const [x1, y1] = ring[index];
    const [x2, y2] = ring[(index + 1) % ring.length];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

const shapeArea = (shape) => shape.footprints.reduce((sum, ring) => sum + polygonArea(ring), 0);

function button(text, title) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  element.title = title;
  return element;
}

export function activate(api) {
  const body = api.ui.panel({ id: 'hello', title: 'Hello extension', location: 'inspector', order: 10 });
  const status = document.createElement('p');
  status.className = 'list-note';
  status.textContent = 'Select a net or trace a pin to colour its shapes by area.';
  const labelButton = button('Label selected pin', 'Place a label above the selected pin');
  const pingButton = button('Ping backend', 'POST to the echo backend through /api/ext/extension-hello/echo');
  pingButton.disabled = !api.backend.available;
  const actions = document.createElement('div');
  actions.className = 'selection-actions';
  actions.append(labelButton, pingButton);
  body.append(status, actions);

  const colourSelection = ({ selection }) => {
    const shapes = selection.netKeys.length
      ? selection.netKeys.flatMap((netKey) => api.layout.shapes({ netKey }))
      : api.layout.shapes({ indices: selection.tracedShapeIndices });
    if (!shapes.length) {
      api.overlay.clearShapes('area');
      status.textContent = 'Select a net or trace a pin to colour its shapes by area.';
      return;
    }
    api.overlay.shapeScalars('area', { indices: shapes.map((shape) => shape.index), values: shapes.map(shapeArea) },
      { colormap: 'viridis', dimOthers: true, legend: { title: 'Shape area', unit: 'um²' } });
    status.textContent = `${shapes.length} shapes coloured by area.`;
  };
  api.on('selection:changed', colourSelection);

  const labelPin = () => {
    const { pin } = api.selection.get();
    if (!pin) { api.ui.toast('Select a pin first.', { kind: 'warn' }); return; }
    const layer = api.stack.layers().find((candidate) => candidate.name === pin.layer);
    api.overlay.label('pin', {
      at: { x: (pin.bbox.min[0] + pin.bbox.max[0]) / 2, y: (pin.bbox.min[1] + pin.bbox.max[1]) / 2, zUm: layer ? layer.zTopUm : 0 },
      text: `${pin.name} · ${pin.layer}`,
      kind: 'value',
    });
  };
  labelButton.addEventListener('click', labelPin);
  api.ui.selectionAction({ id: 'label-pin', label: 'Label pin', when: (selection) => Boolean(selection.pin), run: labelPin });

  pingButton.addEventListener('click', async () => {
    try {
      const reply = await api.backend.json('/echo', { cell: api.layout.info()?.cell || null });
      api.ui.toast(`Backend replied for ${reply.echo.cell ?? 'no layout'} via ${reply.prefix}`);
    } catch (error) {
      api.ui.toast(`Backend error ${error.code || ''}: ${error.message}`, { kind: 'error' });
    }
  });
}
