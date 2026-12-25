// Example plugin: overlay.points, overlay.arrows and overlay.shapeOpacity with a kit.form. The field is a
// synthetic 1 A loop computed by the shared backend; it says nothing about the layout.
export function activate(api) {
  const { kit } = api.ui;
  api.modes.register({
    id: 'field-points',
    async activate(ctx) {
      const info = api.layout.info();
      const { bounds } = info;
      const range = api.stack.zRange();
      const radiusUm = Math.min(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * 0.3;
      const center = [(bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, (range.minUm + range.maxUm) / 2];
      const waiting = kit.progress(ctx.panel, { label: 'Computing the field' });
      const field = await api.backend.json('/loop', { center, radiusUm, zStepUm: (range.maxUm - range.minUm) * 0.4 });
      waiting.remove();
      if (ctx.signal.aborted) return;

      const values = Float32Array.from(field.values);
      const top = Math.max(...values);
      const look = { colormap: 'turbo', legend: { title: '|B| of the loop', unit: 'T' }, log: true, min: top / 100, max: top, sizePx: [3, 11], opacity: 0.85 };
      const cloud = api.overlay.points('field', { positions: Float32Array.from(field.positions), values }, look);

      // Direction of the field in the loop's plane level, one arrow per second point.
      const at = [], dir = [], strength = [];
      for (let index = 0; index < values.length; index += 2) {
        if (Math.abs(field.positions[index * 3 + 2] - center[2]) > 1e-6) continue;
        at.push(...field.positions.slice(index * 3, index * 3 + 3));
        dir.push(...field.vectors.slice(index * 3, index * 3 + 3));
        strength.push(values[index]);
      }
      const arrows = () => api.overlay.arrows('direction', { at, dir, values: strength }, { colormap: 'turbo', log: true, min: top / 100, max: top, lengthUm: radiusUm * 0.24 });

      const read = kit.form(ctx.panel, {
        fields: [
          { id: 'log', type: 'segmented', label: 'Scale', options: [[true, 'Log'], [false, 'Linear']], value: true },
          { id: 'threshold', type: 'range', label: 'Hide below', min: 0, max: 60, step: 1, value: 0, unit: '%' },
          { id: 'size', type: 'range', label: 'Point size', min: 3, max: 20, step: 1, value: 11, unit: 'px' },
          { id: 'arrows', type: 'checkbox', label: 'Direction arrows', value: false },
          { id: 'layout', type: 'range', label: 'Layout opacity', min: 0, max: 100, step: 5, value: 100, unit: '%' },
        ],
        onChange(next, changed) {
          if (changed === 'arrows') { if (next.arrows) arrows(); else api.overlay.remove('direction'); return; }
          if (changed === 'layout') {
            const indices = Array.from({ length: info.shapeCount }, (_, index) => index);
            if (next.layout < 100) api.overlay.shapeOpacity('layout', { indices, opacity: next.layout / 100 }); else api.overlay.clearShapes('layout');
            return;
          }
          cloud.update({ log: next.log, min: next.log ? top / 100 : 0, threshold: next.threshold > 0 ? (top * next.threshold) / 100 : null, sizePx: [3, next.size] });
        },
      });
      const probe = kit.form(ctx.panel, { fields: [{ id: 'probe', type: 'note', text: 'Click a point to read its value.' }] });
      api.on('pick', ({ clientX, clientY }) => {
        const hit = cloud.pick(clientX, clientY);
        probe.set({ probe: hit ? `${kit.format.text(kit.format.si(hit.value, 'T'))} at ${hit.at.x.toFixed(1)}, ${hit.at.y.toFixed(1)}, z ${hit.at.zUm.toFixed(1)} µm` : 'Click a point to read its value.' });
      });
      ctx.signal.addEventListener('abort', () => { read.destroy(); probe.destroy(); });
    },
  });
}
