// Side panel of the EM overlay (plain DOM, styled from the host theme).
import { formatField, formatFrequency } from './index.js';

const PRESETS_GHZ = [0.9, 2.4, 5, 10, 28, 60];
const STYLE_ID = 'em-field-style';
const CSS = `
.emf { font-size: 12px; line-height: 1.45; display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 2px 0 6px; }
.emf h4 { margin: 4px 0 4px; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--emf-muted); font-weight: 650; }
.emf .emf-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; min-width: 0; margin: 3px 0; }
.emf .emf-row > label { display: inline-flex; gap: 5px; align-items: center; }
.emf .emf-row select { width: auto; flex: 1 1 120px; }
.emf input[type=number] { width: 72px; min-height: var(--control-height, 26px); color: var(--text); background: var(--surface-raised); border: 1px solid var(--line); border-radius: 5px; padding: 0 6px; }
.emf input[type=range] { flex: 1 1 80px; min-width: 0; }
.emf button.emf-chip { min-width: 0; padding: 0 7px; min-height: 22px; font-size: 11px; }
.emf button.emf-chip.on { border-color: var(--emf-accent); color: var(--emf-accent); }
.emf .emf-note { color: var(--emf-muted); font-size: 11px; }
.emf .emf-status { color: var(--emf-accent); min-height: 1em; font-size: 11px; }
.emf .emf-coil { border: 1px solid var(--emf-border); border-radius: 6px; padding: 6px 8px; display: grid; gap: 2px; min-width: 0; }
.emf .emf-coil .emf-title { font-weight: 650; }
.emf .emf-table { overflow-x: auto; }
.emf table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; font-size: 11px; }
.emf th, .emf td { text-align: right; padding: 1px 3px; border-bottom: 1px solid var(--emf-border); white-space: nowrap; }
.emf th { color: var(--emf-muted); font-weight: 600; }
.emf th:first-child, .emf td:first-child { text-align: left; }
.emf td input[type=number] { width: 46px; min-height: 20px; text-align: right; padding: 0 3px; }
.emf tr.skin td { color: #f59e0b; }
.emf tr.skin2 td { color: #ef4444; }
.emf .emf-affected { display: grid; gap: 3px; max-height: 220px; overflow: auto; }
.emf .emf-affected .emf-item { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 6px; align-items: center; }
.emf .emf-affected .emf-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.emf .emf-kv { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 8px; }
.emf .emf-kv span:nth-child(odd) { color: var(--emf-muted); }
.emf svg { max-width: 100%; height: auto; }
`;

function theme(api) {
  try { return api.ui.theme()?.css || {}; } catch { return {}; }
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of [].concat(children)) if (child != null) node.append(child);
  return node;
}

export function buildPanel(session, body) {
  const { api } = session;
  if (!document.getElementById(STYLE_ID)) document.head.append(el('style', { id: STYLE_ID, text: CSS }));
  const root = el('div', { class: 'emf' });
  const applyTheme = () => {
    const css = theme(api);
    root.style.setProperty('--emf-muted', css.muted || '#8b93a1');
    root.style.setProperty('--emf-border', css.border || 'rgba(127,127,127,.35)');
    root.style.setProperty('--emf-accent', css.accent || '#f59e0b');
  };
  applyTheme();
  body.append(root);
  const s = session.settings;

  // ---- frequency ------------------------------------------------------------------------
  const freqInput = el('input', { type: 'number', min: '0.001', step: 'any', 'aria-label': 'Frequency' });
  const freqUnit = el('select', { 'aria-label': 'Frequency unit' }, [el('option', { value: '1e6', text: 'MHz' }), el('option', { value: '1e9', text: 'GHz' })]);
  const freqSlider = el('input', { type: 'range', min: '6', max: '11.3', step: '0.01', 'aria-label': 'Frequency (log scale)' });
  const chips = PRESETS_GHZ.map((ghz) => el('button', { class: 'emf-chip', text: `${ghz}`, title: `${ghz} GHz`, onclick: () => setFrequency(ghz * 1e9) }));
  const setFrequency = (hz) => {
    if (!(hz > 0)) return;
    session.setSetting('frequencyHz', hz);
    syncFrequency();
  };
  const syncFrequency = () => {
    const hz = s.frequencyHz;
    const unit = hz >= 1e9 ? 1e9 : 1e6;
    freqUnit.value = String(unit === 1e9 ? '1e9' : '1e6');
    if (document.activeElement !== freqInput) freqInput.value = String(+(hz / unit).toPrecision(5));
    freqSlider.value = String(Math.log10(hz));
    chips.forEach((chip, i) => chip.classList.toggle('on', Math.abs(PRESETS_GHZ[i] * 1e9 - hz) < 1));
  };
  freqInput.addEventListener('change', () => setFrequency(Number(freqInput.value) * Number(freqUnit.value)));
  freqUnit.addEventListener('change', () => setFrequency(Number(freqInput.value) * Number(freqUnit.value)));
  freqSlider.addEventListener('input', () => setFrequency(10 ** Number(freqSlider.value)));
  root.append(el('div', {}, [
    el('h4', { text: 'Frequency' }),
    el('div', { class: 'emf-row' }, [freqInput, freqUnit, freqSlider]),
    el('div', { class: 'emf-row' }, [el('span', { class: 'emf-note', text: 'GHz' }), ...chips]),
  ]));

  // ---- field toggle and status ------------------------------------------------------------
  const showToggle = el('input', { type: 'checkbox', id: 'emfShowField' });
  showToggle.addEventListener('change', () => session.setShowField(showToggle.checked));
  const status = el('div', { class: 'emf-status', role: 'status' });
  root.append(el('div', { class: 'emf-row' }, [el('label', {}, [showToggle, 'Show magnetic field']), status]));

  // ---- devices (dynamic) ----------------------------------------------------------------------
  const devices = el('div', {});
  root.append(el('div', {}, [
    el('h4', { text: 'Passive devices' }),
    devices,
    el('div', { class: 'emf-row' }, [
      el('button', { text: 'Use selection', title: 'Treat the selected module, net or trace result as a coil', onclick: () => session.useSelection(), id: 'emfUseSelection' }),
      el('button', { text: 'Re-detect', onclick: () => session.redetect() }),
    ]),
  ]));

  // ---- display ------------------------------------------------------------------------------
  const modes = [['shells', 'Shells'], ['volume', 'Volume'], ['slice', 'Slice']];
  const modeButtons = modes.map(([value, label]) => el('button', { class: 'emf-chip', text: label, onclick: () => { session.setSetting('mode', value); syncDisplay(); } }));
  const sliceAxis = el('select', { 'aria-label': 'Slice orientation' }, [
    el('option', { value: 'z', text: 'Horizontal' }), el('option', { value: 'x', text: 'Vertical (x)' }), el('option', { value: 'y', text: 'Vertical (y)' })]);
  const slicePos = el('input', { type: 'range', min: '0', max: '1', step: '0.005', 'aria-label': 'Slice position' });
  sliceAxis.addEventListener('change', () => session.setSetting('sliceAxis', sliceAxis.value));
  slicePos.addEventListener('input', () => session.setSetting('slicePosition', Number(slicePos.value)));
  const sliceRow = el('div', { class: 'emf-row' }, [sliceAxis, slicePos]);
  const threshold = el('input', { type: 'range', min: '10', max: '60', step: '1', 'aria-label': 'Display range below the peak (dB)' });
  const thresholdText = el('span', { class: 'emf-note' });
  threshold.addEventListener('input', () => { session.setSetting('thresholdDb', Number(threshold.value)); syncDisplay(); });
  const opacity = el('input', { type: 'range', min: '0.05', max: '1', step: '0.01', 'aria-label': 'Opacity' });
  opacity.addEventListener('input', () => session.setSetting('opacity', Number(opacity.value)));
  const colormap = el('select', { 'aria-label': 'Colour map' }, session.colormaps().map((name) => el('option', { value: name, text: name })));
  colormap.addEventListener('change', () => session.setSetting('colormap', colormap.value));
  const resolution = el('select', { 'aria-label': 'Volume resolution' }, [32, 48, 64, 96, 128].map((n) => el('option', { value: String(n), text: `${n}×${n}×${Math.max(16, n >> 1)}` })));
  resolution.addEventListener('change', () => session.setSetting('resolution', Number(resolution.value)));
  const unit = el('select', { 'aria-label': 'Field unit' }, [el('option', { value: 'T', text: '|B| (T)' }), el('option', { value: 'A/m', text: '|H| (A/m)' })]);
  unit.addEventListener('change', () => session.setSetting('unit', unit.value));
  const edge = el('input', { type: 'checkbox' });
  edge.addEventListener('change', () => session.setSetting('edgeWeighting', edge.checked));
  const skin = el('input', { type: 'checkbox' });
  skin.addEventListener('change', () => { session.setSetting('showSkin', skin.checked); session.updateSkin(); });
  root.append(el('div', {}, [
    el('h4', { text: 'Display' }),
    el('div', { class: 'emf-row' }, modeButtons),
    sliceRow,
    el('div', { class: 'emf-row' }, [el('span', { text: 'Range' }), threshold, thresholdText]),
    el('div', { class: 'emf-row' }, [el('span', { text: 'Opacity' }), opacity]),
    el('div', { class: 'emf-row' }, [colormap, unit, resolution]),
    el('div', { class: 'emf-row' }, [el('label', { title: 'Weight the current towards trace edges by exp(-d/δ) (first-order hint)' }, [edge, 'Edge crowding (δ)']),
      el('label', {}, [skin, 'Skin sections'])]),
  ]));
  const syncDisplay = () => {
    modeButtons.forEach((button, i) => button.classList.toggle('on', modes[i][0] === s.mode));
    sliceRow.style.display = s.mode === 'slice' ? '' : 'none';
    sliceAxis.value = s.sliceAxis; slicePos.value = String(s.slicePosition);
    threshold.value = String(s.thresholdDb);
    thresholdText.textContent = `${s.thresholdDb} dB`;
    opacity.value = String(s.opacity);
    colormap.value = s.colormap; resolution.value = String(s.resolution); unit.value = s.unit;
    edge.checked = !!s.edgeWeighting; skin.checked = !!s.showSkin;
  };

  // ---- results, skin table, affected ------------------------------------------------------------
  const results = el('div', {});
  const skinTable = el('div', {});
  const affectedDb = el('input', { type: 'range', min: '6', max: '50', step: '1', 'aria-label': 'Affected threshold below the peak (dB)' });
  const affectedText = el('span', { class: 'emf-note' });
  affectedDb.addEventListener('input', () => session.setSetting('affectedDb', Number(affectedDb.value)));
  const affectedList = el('div', { class: 'emf-affected' });
  root.append(el('div', {}, [el('h4', { text: 'Results' }), results]));
  root.append(el('div', {}, [el('h4', { text: 'Skin depth by layer' }), skinTable]));
  root.append(el('div', {}, [
    el('h4', { text: 'In the strong-field zone' }),
    el('div', { class: 'emf-row' }, [el('span', { text: 'Above' }), affectedDb, affectedText]),
    el('div', { class: 'emf-row' }, [
      el('button', { text: 'Highlight all', onclick: () => session.highlightAffected() }),
      el('button', { text: 'Clear', onclick: () => session.clearHighlight() })]),
    affectedList,
  ]));
  root.append(el('p', {
    class: 'emf-note',
    text: 'Magnetostatic estimate from the DC current distribution of the selected coils (thin-sheet conductors, '
      + 'Biot–Savart). Not modelled: substrate eddy currents, proximity effect between turns, displacement current, '
      + 'shielding by other metal. Skin depth uses bulk conductivity; values marked "assumed" are textbook copper/aluminium.',
  }));

  function renderDevices() {
    devices.replaceChildren();
    if (!session.coils.length) {
      const text = !api.layout.info() ? 'Load a layout.'
        : session.coilsKey !== session.layoutKey ? (session.recognizing ? 'Looking for inductors…' : 'Switch on “Show magnetic field” (or EM) to look for inductors, or select one and press “Use selection”.')
          : 'No inductor-like conductor found. Select one and press “Use selection”.';
      devices.append(el('div', { class: 'emf-note', text }));
      return;
    }
    for (const coil of session.coils) {
      const drive = session.drive.get(coil.key);
      const enable = el('input', { type: 'checkbox' });
      enable.checked = !!drive.enabled;
      enable.addEventListener('change', () => session.setDrive(coil, { enabled: enable.checked }));
      const choices = session.portChoices(coil);
      const portSelect = (current, which) => {
        const select = el('select', { 'aria-label': `Port ${which}` }, choices.map((p, i) => el('option', { value: String(i), text: `${p.name} (${p.layer}${p.source === 'auto' ? ', auto' : ''})` })));
        select.value = String(Math.max(0, choices.findIndex((p) => p === current || (current && p.name === current.name && p.layer === current.layer))));
        select.addEventListener('change', () => session.setDrive(coil, { [which === 'A' ? 'portA' : 'portB']: choices[Number(select.value)] }));
        return select;
      };
      const current = el('input', { type: 'number', min: '0', step: 'any', value: String(+(drive.currentA * 1e3).toPrecision(4)), 'aria-label': 'Current (mA)' });
      current.addEventListener('change', () => session.setDrive(coil, { currentA: Math.max(0, Number(current.value) || 0) / 1e3 }));
      const phase = el('select', { 'aria-label': 'Phase' }, [0, 90, 180, 270].map((deg) => el('option', { value: String(deg), text: `${deg}°` })));
      phase.value = String(drive.phaseDeg);
      phase.addEventListener('change', () => session.setDrive(coil, { phaseDeg: Number(phase.value) }));
      const { summary, mohanH } = session.coilSummary(coil);
      const kv = el('div', { class: 'emf-kv' });
      const add = (k, v) => kv.append(el('span', { text: k }), el('span', { text: v }));
      add('Geometry', `${coil.outerUm.toFixed(0)}/${coil.innerUm.toFixed(0)} µm (dout/din), ~${coil.turns.toFixed(1)} turns, ${coil.layers.join('+')}`);
      if (summary) {
        add('L', `${(summary.inductanceH * 1e9).toFixed(3)} nH (Neumann, sheet)`);
        add('R_dc', `${summary.resistanceOhm.toFixed(3)} Ω`);
        add('Solve', `${summary.unknowns} cells @ ${summary.cellUm.toFixed(2)} µm, ${summary.iterations} it`);
      }
      if (Number.isFinite(mohanH)) add('Mohan', `${(mohanH * 1e9).toFixed(3)} nH (current-sheet formula)`);
      devices.append(el('div', { class: 'emf-coil' }, [
        el('div', { class: 'emf-row' }, [el('label', { class: 'emf-title' }, [enable, coil.label]),
          el('span', { class: 'emf-note', text: `${coil.source}, ${Math.round(coil.confidence * 100)}%`, title: coil.reasons.join('\n') })]),
        el('div', { class: 'emf-row' }, [el('span', { text: 'Ports' }), portSelect(drive.portA, 'A'), '→', portSelect(drive.portB, 'B')]),
        el('div', { class: 'emf-row' }, [el('span', { text: 'I' }), current, el('span', { text: 'mA' }), el('span', { text: 'phase' }), phase]),
        kv,
      ]));
    }
  }

  function renderResults() {
    results.replaceChildren();
    const v = session.volume;
    if (!v?.magnitude) { results.append(el('div', { class: 'emf-note', text: session.showField ? 'Computing…' : 'Turn on “Show magnetic field”.' })); return; }
    const kv = el('div', { class: 'emf-kv' });
    const add = (k, val) => kv.append(el('span', { text: k }), el('span', { text: val }));
    add('Drive', session.currentSummary());
    add('Peak |B|', `${formatField(v.peakT, s.unit)} (99.5th pct.)`);
    for (const coil of v.coils) add(`Centre ${coil.label.split(' (')[0]}`, formatField(session.fieldAtPoint(coil.center[0], coil.center[1], centreZ(session, coil)), s.unit));
    add('Volume', `${v.dims.join('×')} (${v.level})`);
    if (session.timings) add('Timing', Object.entries(session.timings).map(([k, ms]) => `${k.replace('Ms', '')} ${ms.toFixed(0)} ms`).join(', '));
    results.append(kv);
  }

  function renderSkin() {
    skinTable.replaceChildren();
    const rows = session.skinRows();
    const table = el('table', {}, [el('tr', {}, ['Layer', 't µm', 'σ MS/m', 'δ µm', 't/δ', 'Rac/Rdc'].map((h) => el('th', { text: h })))]);
    const tableBox = el('div', { class: 'emf-table' }, [table]);
    for (const row of rows) {
      const sigma = el('input', { type: 'number', step: 'any', min: '0', value: String(+(row.sigma / 1e6).toPrecision(3)), title: row.assumed ? 'Assumed textbook value — edit to override' : `From ${row.sigmaSource}` });
      sigma.addEventListener('change', () => session.setSigma(row.name, Number(sigma.value) * 1e6));
      table.append(el('tr', { class: row.tOverDelta > 2 ? 'skin2' : row.tOverDelta > 1 ? 'skin' : '' }, [
        el('td', { text: row.name }), el('td', { text: row.tUm.toFixed(2) }),
        el('td', {}, [sigma, row.assumed ? '*' : '']),
        el('td', { text: Number.isFinite(row.deltaUm) ? row.deltaUm.toFixed(2) : '∞' }),
        el('td', { text: row.tOverDelta.toFixed(2) }), el('td', { text: row.racOverRdc.toFixed(2) }),
      ]));
    }
    skinTable.append(el('div', { class: 'emf-note', text: `At ${formatFrequency(s.frequencyHz)}. Rac/Rdc ≈ (t/δ)/(1−e^(−t/δ)) for wide strips; * = assumed σ.` }), tableBox);
    // One cross-section per distinct layer and trace width (identical coils repeat them).
    const seen = new Set();
    const sections = (session.crossSections || []).filter((item) => {
      const key = `${item.layer}|${item.widthUm.toFixed(2)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (sections.length) skinTable.append(crossSectionSvg(sections.slice(0, 4)));
  }

  function renderAffected() {
    affectedList.replaceChildren();
    affectedDb.value = String(s.affectedDb);
    const v = session.volume;
    affectedText.textContent = v?.peakT ? `−${s.affectedDb} dB (${formatField(v.peakT * 10 ** (-s.affectedDb / 20), s.unit)})` : `−${s.affectedDb} dB`;
    if (!v?.magnitude) return;
    if (!session.affected.length) { affectedList.append(el('div', { class: 'emf-note', text: 'No other geometry above the threshold.' })); return; }
    for (const group of session.affected.slice(0, 40)) {
      const name = group.hierPath || group.key;
      const nets = [...group.nets].slice(0, 3).join(', ');
      affectedList.append(el('div', { class: 'emf-item' }, [
        el('span', { class: 'emf-name', text: `${name}${nets ? ` · ${nets}` : ''}`, title: `${name}\nlayers ${[...group.layers].join(', ')}\n${group.indices.length} shapes` }),
        el('span', { class: 'emf-note', text: formatField(group.peakT, s.unit) }),
        el('button', { class: 'emf-chip', text: 'Show', onclick: () => { session.highlightAffected(group); if (group.hierPath) { try { api.selection.selectInstance(group.hierPath, { fly: true }); } catch { /* optional */ } } } }),
      ]));
    }
  }

  function refresh() {
    syncFrequency();
    syncDisplay();
    showToggle.checked = session.showField;
    renderDevices();
    renderResults();
    renderSkin();
    renderAffected();
  }

  refresh();
  return {
    refresh,
    applyTheme,
    setStatus(text) { status.textContent = text; },
    refreshSelection() {
      const selection = api.selection.get?.() || {};
      const any = selection.instancePaths?.length || selection.netKeys?.length || selection.tracedShapeIndices?.length;
      root.querySelector('#emfUseSelection')?.toggleAttribute('disabled', !any);
    },
  };
}

function centreZ(session, coil) {
  const layer = session.layerByName(coil.mainLayer);
  return layer ? 0.5 * (Number(layer.zBottomUm) + Number(layer.zTopUm)) : 0;
}

// True-aspect conductor cross-sections shaded by exp(-d/delta): bright = where
// the current flows at this frequency, dark = the unused core.
function crossSectionSvg(items) {
  const NS = 'http://www.w3.org/2000/svg';
  const make = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };
  const width = 300;
  const maxW = Math.max(...items.map((i) => i.widthUm));
  const scale = Math.min((width - 20) / maxW, 60 / Math.max(...items.map((i) => i.tUm)));
  const rowH = (item) => Math.max(14, item.tUm * scale) + 22;
  const height = items.reduce((sum, item) => sum + rowH(item), 6);
  const svg = make('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Conductor cross-sections with the skin layer' });
  let y = 4;
  const skin = [255, 184, 64]; const core = [18, 20, 30];
  for (const item of items) {
    const w = item.widthUm * scale; const t = item.tUm * scale; const x = 10;
    const text = make('text', { x, y: y + 11, fill: 'currentColor', 'font-size': 10 });
    text.textContent = `${item.layer}  ${item.widthUm.toFixed(1)} × ${item.tUm.toFixed(2)} µm   δ ${item.deltaUm.toFixed(2)} µm`;
    svg.append(text);
    const top = y + 16;
    const half = Math.min(item.widthUm, item.tUm) / 2;
    const steps = 24;
    for (let k = 0; k < steps; k += 1) {
      const d = half * k / steps; // um from the surface
      const f = Math.exp(-d / Math.max(item.deltaUm, 1e-9));
      const c = skin.map((v, i) => Math.round(core[i] + (v - core[i]) * f));
      svg.append(make('rect', { x: x + d * scale, y: top + d * scale, width: Math.max(0, w - 2 * d * scale), height: Math.max(0, t - 2 * d * scale), fill: `rgb(${c.join(',')})` }));
    }
    if (item.deltaUm < half) {
      const d = item.deltaUm * scale;
      svg.append(make('rect', { x: x + d, y: top + d, width: w - 2 * d, height: t - 2 * d, fill: 'none', stroke: '#fff', 'stroke-width': 0.8, 'stroke-dasharray': '3 2' }));
    }
    y += rowH(item);
  }
  const box = document.createElement('div');
  box.className = 'emf-note';
  box.append(svg, document.createTextNode('Cut through the selected coil, true aspect ratio: bright = skin layer carrying the current, dashed = depth δ.'));
  return box;
}
