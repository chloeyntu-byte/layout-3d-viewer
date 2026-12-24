// Minimal lazily loaded analysis mode (docs/EXTENSION_API.md, "Modes"). This module is imported only when
// "Net table (example)" is chosen in the Analysis switcher or when hello.netTable is requested.
export const id = 'hello-mode';

const area = (shape) => shape.footprints.reduce((sum, ring) => {
  let twice = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const [x1, y1] = ring[index];
    const [x2, y2] = ring[(index + 1) % ring.length];
    twice += x1 * y2 - x2 * y1;
  }
  return sum + Math.abs(twice) / 2;
}, 0);

function netRows(api) {
  return api.layout.nets().slice(0, 500).map((net) => {
    const shapes = api.layout.shapes({ netKey: net.key });
    return { key: net.key, name: net.name, scope: net.scope, shapes: shapes.length, areaUm2: shapes.reduce((sum, shape) => sum + area(shape), 0) };
  });
}

export function activate(api) {
  api.services.provide('hello.netTable', Object.freeze({ rows: () => netRows(api) }));
  api.modes.register({
    id: 'hello-nets',
    activate(ctx) {
      ctx.panel.textContent = 'Click a net in the table below to colour its shapes by area.';
      const dock = ctx.dock({ title: 'Nets (example mode)', position: 'bottom', size: 220 });
      const table = document.createElement('table');
      table.className = 'vl3d-table';
      table.innerHTML = '<thead><tr><th>Net</th><th>Scope</th><th>Shapes</th><th>Area (um²)</th></tr></thead>';
      const body = document.createElement('tbody');
      for (const row of netRows(api)) {
        const line = document.createElement('tr');
        line.tabIndex = 0;
        line.dataset.net = row.key;
        for (const value of [row.name, row.scope, row.shapes, row.areaUm2.toFixed(2)]) {
          const cell = document.createElement('td');
          cell.textContent = String(value);
          line.append(cell);
        }
        const choose = () => {
          const shapes = api.layout.shapes({ netKey: row.key });
          api.overlay.shapeScalars('net-area', { indices: shapes.map((shape) => shape.index), values: shapes.map(area) },
            { colormap: 'viridis', dimOthers: true, legend: { title: `${row.name} shape area`, unit: 'um²' } });
          api.camera.flyTo({ bbox: shapes.reduce((box, shape) => ({
            min: [Math.min(box.min[0], shape.bbox.min[0]), Math.min(box.min[1], shape.bbox.min[1])],
            max: [Math.max(box.max[0], shape.bbox.max[0]), Math.max(box.max[1], shape.bbox.max[1])],
          }), { min: [Infinity, Infinity], max: [-Infinity, -Infinity] }) }, { padding: 0.4 });
        };
        line.addEventListener('click', choose);
        line.addEventListener('keydown', (event) => { if (event.key === 'Enter') choose(); });
        body.append(line);
      }
      table.append(body);
      dock.append(table);
    },
    // Nothing to undo: the host removes the dock, panel, colour layer and legend when the mode ends.
    deactivate() {},
  });
}
