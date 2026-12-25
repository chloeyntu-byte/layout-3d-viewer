// Example plugin: a kit.table whose pages come from a backend shared with the field-points plugin.
export function activate(api) {
  const { kit } = api.ui;

  // Opened from the plugin manager; `settings: true` in the manifest announces it before the plugin is loaded.
  api.ui.settings({
    render(container) {
      kit.form(container, {
        fields: [{ id: 'dim', type: 'checkbox', label: 'Fade the other nets while one is selected', value: api.storage.get('dim', true) }],
        onChange: ({ dim }) => api.storage.set('dim', dim),
      });
    },
  });

  api.modes.register({
    id: 'net-table',
    async activate(ctx) {
      kit.form(ctx.panel, { fields: [{ type: 'note', text: 'Choose a net in the table to colour its shapes. The rows are sorted and searched by the backend.' }] });
      const body = ctx.dock({ title: 'Nets by size', position: 'bottom', size: 240 });
      const nets = api.layout.nets().map(({ key, name, scope, shapeCount }) => ({ key, name, scope, shapeCount }));
      const waiting = kit.progress(body, { label: 'Starting the backend' });
      const { sessionId } = await api.backend.service.json('/session', { nets }); // the service root: shared by its plugins
      waiting.remove();
      if (ctx.signal.aborted) return;
      const most = Math.max(...nets.map((net) => net.shapeCount), 1);
      const table = kit.table(body, {
        id: 'nets', noun: 'net', rowKey: 'key', label: 'Nets by size', sort: { key: 'shapeCount', desc: true },
        columns: [
          { key: 'name', title: 'Net', fixed: true, width: 200, grow: true },
          { key: 'scope', title: 'Module', width: 180 },
          { key: 'shapeCount', title: 'Shapes', kind: 'count' },
          { key: 'share', title: 'Of largest', kind: 'percent', value: (row) => row.shapeCount / most, sortable: false },
        ],
        source: { page: (request) => api.backend.json('/rows', { sessionId, request }) },
        rowActions: [{ id: 'fly', title: 'Show in 3D', icon: 'target', run: (row) => api.selection.selectNet(row.key, { fly: true }) }],
        onSelect(row) {
          const shapes = api.layout.shapes({ netKey: row.key });
          api.overlay.shapeColors('net', { indices: shapes.map((shape) => shape.index), colors: shapes.map(() => '#33d1de') }, { dimOthers: api.storage.get('dim', true) });
        },
      });
      ctx.signal.addEventListener('abort', () => table.destroy());
    },
  });
}
