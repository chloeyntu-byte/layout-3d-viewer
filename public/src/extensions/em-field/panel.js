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
.emf .emf-module { border-top: 1px solid var(--emf-border); padding-top: 4px; margin-top: 4px; }
.emf .emf-module .emf-title { font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 150px; }
.emf .emf-warn { color: #f59e0b; }
.emf textarea.emf-text { width: 100%; font: inherit; font-size: 11px; }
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
.emf input.emf-text { flex: 1 1 100px; min-width: 0; min-height: var(--control-height, 26px); color: var(--text); background: var(--surface-raised); border: 1px solid var(--line); border-radius: 5px; padding: 0 6px; }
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
  // In the analysis-mode host the mode switcher is the on/off control.
  root.append(el('div', { class: 'emf-row' }, session.inModeHost ? [status] : [el('label', {}, [showToggle, 'Show magnetic field']), status]));
  const excitation = el('div', { class: 'emf-note', id: 'emfExcitation' });

  // ---- devices (dynamic) ----------------------------------------------------------------------
  const devices = el('div', { id: 'emfDevices' });
  const guesses = el('div', { id: 'emfGuesses' });
  const importInput = el('input', { type: 'file', accept: '.json,application/json', class: 'visually-hidden', id: 'emfImportList', 'aria-label': 'Import passive list' });
  importInput.style.display = 'none';
  importInput.addEventListener('change', async () => {
    const file = importInput.files?.[0];
    if (!file) return;
    try { const n = session.importManual(await file.text()); api.ui.toast(`Imported ${n} passive list entries`); } catch (error) { api.ui.toast(`Import failed: ${error.message}`, { kind: 'error' }); }
    importInput.value = '';
  });
  const exportList = () => {
    const blob = new Blob([session.exportManual()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: 'em-passives.json' });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  // Name patterns (word tokens; globs; !exclusions; "transformer:" line) and participating layers.
  const patterns = el('textarea', { rows: '3', class: 'emf-text', 'aria-label': 'Passive name patterns', id: 'emfPatterns' });
  const patternSource = el('div', { class: 'emf-note' });
  const layerBox = el('div', { class: 'emf-row' });
  root.append(el('div', {}, [
    el('h4', { text: 'Passive devices' }),
    ...(session.inModeHost ? [excitation] : []),
    devices,
    el('div', { class: 'emf-row' }, [
      el('button', { text: 'Add passive from selection', title: 'Add the selected modules (or the selected net / trace result as a conductor) to the passive list', onclick: () => session.addSelectionAsPassive(), id: 'emfUseSelection' }),
      el('button', { text: 'Re-detect', onclick: () => session.redetect() }),
    ]),
    el('div', { class: 'emf-row' }, [
      el('button', { class: 'emf-chip', text: 'Export list', onclick: exportList, id: 'emfExportList' }),
      el('button', { class: 'emf-chip', text: 'Import list', onclick: () => importInput.click() }), importInput,
      el('button', { class: 'emf-chip', text: 'Guess from geometry (experimental)', id: 'emfGuess', title: 'Looks for winding-like conductors on the top metals; results are candidates to confirm', onclick: () => session.guessFromGeometry().catch((error) => { if (!error?.cancelled) api.ui.toast(`Guess failed: ${error.message}`, { kind: 'error' }); }) }),
    ]),
    guesses,
    el('details', {}, [
      el('summary', { class: 'emf-note', text: 'Name patterns and layers' }),
      el('div', { class: 'emf-note', text: 'Modules whose device kind, instance name, cell name or the top cell name contains one of these words are passives (words split at _, digits and camelCase; * ? globs match whole names; !word excludes). The outermost matching module is used.' }),
      patterns, patternSource,
      el('div', { class: 'emf-row' }, [
        el('button', { class: 'emf-chip', text: 'Apply', onclick: () => session.setPatterns(patterns.value), id: 'emfPatternsApply' }),
        el('button', { class: 'emf-chip', text: 'Reset', onclick: () => session.setPatterns(null) })]),
      el('div', { class: 'emf-note', text: 'Layers taken from matched modules:' }),
      layerBox,
    ]),
  ]));
  function renderPatterns() {
    if (document.activeElement !== patterns) patterns.value = session.patternsText();
    const info = session.patternsInfo();
    patternSource.textContent = `Source: ${info.source === 'user' ? 'edited here (this browser)' : info.source === 'profile' ? 'layer profile (electricalExtras.passivePatterns)' : 'built-in words'}`;
    layerBox.replaceChildren();
    const skip = new Set((s.excludeLayers || []).map((l) => String(l).toUpperCase()));
    for (const layer of session.layers().filter((l) => /^(metal|via|cut|contact)$/i.test(String(l.semantic || l.kind || '')))) {
      const box = el('input', { type: 'checkbox' });
      box.checked = !skip.has(String(layer.name).toUpperCase());
      box.addEventListener('change', () => {
        const next = new Set(skip);
        if (box.checked) next.delete(String(layer.name).toUpperCase()); else next.add(String(layer.name).toUpperCase());
        session.setSetting('excludeLayers', [...next]);
      });
      layerBox.append(el('label', {}, [box, layer.name]));
    }
  }
  function renderGuesses() {
    guesses.replaceChildren();
    if (session.guesses == null) return;
    if (!session.guesses.length) { guesses.append(el('div', { class: 'emf-note', text: 'Geometry guess: no further winding-like conductor.' })); return; }
    guesses.append(el('div', { class: 'emf-note', text: 'Geometry guesses (experimental) — add the ones that are passives:' }));
    for (const coil of session.guesses) {
      guesses.append(el('div', { class: 'emf-row emf-guess' }, [
        el('span', { text: `${coil.label} · ${Math.round(coil.confidence * 100)}%`, title: coil.reasons.join('\n') }),
        el('button', { class: 'emf-chip', text: 'Add', onclick: () => session.acceptGuess(coil) })]));
    }
  }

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
  const regionK = el('input', { type: 'range', min: '0.5', max: '2', step: '0.1', 'aria-label': 'Field region size around each coil (multiples of its size)' });
  const regionText = el('span', { class: 'emf-note' });
  regionK.addEventListener('change', () => session.setSetting('regionK', Number(regionK.value)));
  regionK.addEventListener('input', () => { regionText.textContent = `${Number(regionK.value).toFixed(1)}× size`; });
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
    el('div', { class: 'emf-row', title: 'The field is computed and drawn only this far around each coil' }, [el('span', { text: 'Region' }), regionK, regionText]),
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
    regionK.value = String(s.regionK); regionText.textContent = `${Number(s.regionK).toFixed(1)}× size`;

  };

  // ---- results, skin table, affected ------------------------------------------------------------
  const results = el('div', {});
  const skinTable = el('div', {});
  root.append(el('div', {}, [el('h4', { text: 'Results' }), results]));
  root.append(el('div', {}, [el('h4', { text: 'Skin depth by layer' }), skinTable]));

  // ---- keep-out check ------------------------------------------------------------------------------
  const ko = () => s.keepOut;
  const koKind = el('select', { 'aria-label': 'Keep-out threshold unit', id: 'emfKeepOutKind' }, [
    el('option', { value: 'dB', text: 'dB below peak' }), el('option', { value: 'uT', text: 'µT at the drive' }), el('option', { value: 'A/m', text: 'A/m at the drive' })]);
  const koValue = el('input', { type: 'number', step: 'any', min: '0', 'aria-label': 'Keep-out threshold', id: 'emfKeepOutValue' });
  const koText = el('span', { class: 'emf-note' });
  const koGroup = el('select', { 'aria-label': 'Group by' }, [
    el('option', { value: 'module', text: 'by module' }), el('option', { value: 'device', text: 'by device' }), el('option', { value: 'net', text: 'by net' })]);
  const koActive = el('input', { type: 'checkbox' });
  const koRings = el('input', { type: 'checkbox' });
  const koLeads = el('input', { type: 'checkbox' });
  const koShell = el('input', { type: 'checkbox' });
  const koShields = el('input', { type: 'checkbox' });
  koShields.addEventListener('change', () => session.setKeepOut({ ignoreShields: koShields.checked }));
  const koLayers = el('input', { type: 'text', placeholder: 'layers (all)', 'aria-label': 'Only these layers', class: 'emf-text' });
  const koSearch = el('input', { type: 'search', placeholder: 'Search module / net', 'aria-label': 'Search the keep-out list', class: 'emf-text', id: 'emfKeepOutSearch' });
  const koList = el('div', { class: 'emf-affected', id: 'emfKeepOutList' });
  const koCopyNote = el('span', { class: 'emf-note' });
  koKind.addEventListener('change', () => {
    const value = koKind.value === 'dB' ? 30 : koKind.value === 'uT' ? +formatValue(session.volume?.peakT, 1e6 / 30) : +formatValue(session.volume?.peakT, 1 / (4e-7 * Math.PI) / 30);
    session.setKeepOut({ kind: koKind.value, value: value || 30 });
  });
  koValue.addEventListener('change', () => session.setKeepOut({ value: Math.max(0, Number(koValue.value) || 0) }));
  koGroup.addEventListener('change', () => session.setKeepOut({ groupBy: koGroup.value }));
  koActive.addEventListener('change', () => session.setKeepOut({ activeOnly: koActive.checked }));
  koRings.addEventListener('change', () => session.setKeepOut({ ignoreGuardRings: koRings.checked }));
  koLeads.addEventListener('change', () => session.setKeepOut({ ignoreCoilLeads: koLeads.checked }));
  koShell.addEventListener('change', () => session.setKeepOut({ shell: koShell.checked }));
  koLayers.addEventListener('change', () => session.setKeepOut({ layers: koLayers.value }));
  koSearch.addEventListener('input', () => renderKeepOut());
  const download = (format) => {
    const text = session.exportKeepOut(format);
    if (!text) return;
    const blob = new Blob([text], { type: format === 'json' ? 'application/json' : 'text/csv' });
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: `em-keepout.${format}` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const copy = async () => {
    const text = session.exportKeepOut('csv');
    try { await navigator.clipboard.writeText(text); koCopyNote.textContent = 'copied'; } catch {
      const area = el('textarea', {}, [text]);
      document.body.append(area); area.select();
      try { document.execCommand('copy'); koCopyNote.textContent = 'copied'; } catch { koCopyNote.textContent = 'copy failed'; }
      area.remove();
    }
    setTimeout(() => { koCopyNote.textContent = ''; }, 2000);
  };
  root.append(el('div', {}, [
    el('h4', { text: 'Keep-out check' }),
    el('div', { class: 'emf-row' }, [el('span', { text: '|B| ≥' }), koValue, koKind]),
    el('div', { class: 'emf-row' }, [koText]),
    el('div', { class: 'emf-row' }, [koGroup, koLayers]),
    el('div', { class: 'emf-row' }, [el('label', {}, [koActive, 'active devices only']), el('label', {}, [koLeads, 'ignore coil leads'])]),
    el('div', { class: 'emf-row' }, [el('label', {}, [koRings, 'ignore guard rings']), el('label', {}, [koShell, 'show boundary'])]),
    el('div', { class: 'emf-row' }, [el('label', { title: 'Conductors of a passive module that are not windings (shields, guard rings)' }, [koShields, 'ignore module shields'])]),
    el('div', { class: 'emf-row' }, [koSearch]),
    el('div', { class: 'emf-row' }, [
      el('button', { text: 'Highlight all', onclick: () => session.highlightKeepOut(), id: 'emfKeepOutAll' }),
      el('button', { text: 'Clear', onclick: () => session.clearHighlight() }),
      el('button', { class: 'emf-chip', text: 'CSV', onclick: () => download('csv'), id: 'emfKeepOutCsv' }),
      el('button', { class: 'emf-chip', text: 'JSON', onclick: () => download('json'), id: 'emfKeepOutJson' }),
      el('button', { class: 'emf-chip', text: 'Copy', onclick: () => copy() }), koCopyNote]),
    koList,
  ]));

  root.append(el('p', {
    class: 'emf-note',
    text: 'Magnetostatic estimate from the DC current distribution of the selected coils (thin-sheet conductors, '
      + 'Biot–Savart). Not modelled: substrate eddy currents, proximity effect between turns, displacement current, '
      + 'shielding by other metal. Skin depth uses bulk conductivity; values marked "assumed" are textbook copper/aluminium.',
  }));

  function renderExcitation() {
    const info = session.excitationInfo || { source: 'default', notes: [] };
    const text = info.source === 'default'
      ? 'Excitation: default (1 A in at one port, out at the other; edit below or load one with Excitation…)'
      : `Excitation: ${info.source}${info.label ? ` — ${info.label}` : ''}`;
    excitation.replaceChildren(el('span', { 'data-source': info.source, text }), ...(info.notes || []).slice(0, 4).map((note) => el('div', { text: `· ${note}` })));
  }

  function renderDevices() {
    renderExcitation();
    renderPatterns();
    renderGuesses();
    devices.replaceChildren();
    const noMetal = !session.skinRows().length;
    if (noMetal && api.layout.info()) {
      devices.append(el('div', { class: 'emf-note emf-warn', id: 'emfNoMetal', text: 'No classified metal layers: choose a layer profile when loading (Load → layer profile) so that metals and vias are recognised.' }));
    }
    const others = session.passiveOthers || [];
    if (!session.coils.length) {
      const text = !api.layout.info() ? 'Load a layout.'
        : session.coilsKey !== session.layoutKey ? (session.recognizing ? 'Looking for passive modules…' : 'Switch the mode on to look for passive modules.')
          : `No passive device found by name (patterns: ${session.patternsInfo().table.include.join(', ')}). Select the module in the hierarchy and press “Add passive from selection”, or edit the name patterns below.`;
      devices.append(el('div', { class: 'emf-note', id: 'emfNoPassive', text }));
    }
    const modules = new Map();
    for (const coil of session.coils) {
      const key = coil.module == null ? `conductor:${coil.key}` : `module:${coil.module}`;
      if (!modules.has(key)) modules.set(key, []);
      modules.get(key).push(coil);
    }
    for (const [key, windings] of modules) {
      const first = windings[0];
      const path = first.module == null ? first.label : (first.module || '(top cell)');
      const kindSelect = el('select', { 'aria-label': 'Kind' }, ['inductor', 'transformer'].map((k) => el('option', { value: k, text: k })));
      kindSelect.value = first.kind === 'transformer' ? 'transformer' : 'inductor';
      kindSelect.addEventListener('change', () => { if (first.module != null) session.setModuleKind(first.module, kindSelect.value); });
      if (first.module == null) kindSelect.disabled = true;
      const moduleOthers = others.filter((o) => first.module != null && o.module === first.module);
      devices.append(el('div', { class: 'emf-module', 'data-module': key }, [
        el('div', { class: 'emf-row' }, [
          el('span', { class: 'emf-title', text: path, title: path }),
          el('span', { class: 'emf-note', text: `${first.source}${first.source === 'name' || first.source === 'device' ? ` (“${(session.modules || []).find((m) => m.hierPath === first.module)?.matched || ''}”)` : ''}${first.portsGuessed ? ', ports guessed' : ''}` }),
          kindSelect,
          el('button', { class: 'emf-chip', text: 'Remove', title: 'Remove from the passive list (remembered for this layout)', onclick: () => session.removePassive(first) }),
        ]),
        ...moduleOthers.map((o) => el('div', { class: 'emf-row emf-note' }, [
          el('span', { text: `${o.shapeIndices.length}-shape conductor ${o.role === 'shield' ? 'without pins: shield / guard ring, not driven' : 'with one pin: not driven'}` }),
          el('button', { class: 'emf-chip', text: 'Treat as coil', onclick: () => session.promoteOther(o) })])),
      ]));
      for (const coil of windings) renderCoil(coil);
    }
  }

  function renderCoil(coil) {
    {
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
    if (!v?.peakT) {
      const none = session.showField && session.coilsKey === session.layoutKey && !session.activeCoils().length;
      results.append(el('div', { class: 'emf-note', text: none ? 'No coil to compute: the field is shown only around recognised (or selected) inductors and transformers.' : session.showField ? 'Computing…' : 'Turn on “Show magnetic field”.' }));
      return;
    }
    const kv = el('div', { class: 'emf-kv' });
    const add = (k, val) => kv.append(el('span', { text: k }), el('span', { text: val }));
    add('Drive', session.currentSummary());
    add('Peak |B|', `${formatField(v.peakT, s.unit)} (99.5th pct.)`);
    for (const coil of v.coils) add(`Centre ${coil.label.split(' (')[0]}`, formatField(session.fieldAtPoint(coil.center[0], coil.center[1], centreZ(session, coil)), s.unit));
    add('Field regions', `${v.blocks.length} (${v.blocks.map((b) => b.dims.join('×')).join(', ')}, ${v.level})`);
    if (session.timings) add('Timing', Object.entries(session.timings).map(([k, ms]) => `${k.replace('Ms', '')} ${ms.toFixed(0)} ms`).join(', '));
    results.append(kv);
  }

  function renderSkin() {
    skinTable.replaceChildren();
    const rows = session.skinRows();
    const table = el('table', {}, [el('tr', {}, ['Layer', 't µm', 'σ MS/m', 'δ µm', 't/δ', 'Rac/Rdc'].map((h) => el('th', { text: h })))]);
    const tableBox = el('div', { class: 'emf-table' }, [table]);
    for (const row of rows) {
      const why = { material: `textbook ${row.material} (layer material)`, name: `textbook ${row.material}, guessed from the layer name`, assumed: 'textbook copper (no data)' }[row.sigmaSource];
      const sigma = el('input', { type: 'number', step: 'any', min: '0', value: String(+(row.sigma / 1e6).toPrecision(3)), title: why ? `Assumed: ${why} — edit to override` : `From ${row.sigmaSource}` });
      sigma.addEventListener('change', () => session.setSigma(row.name, Number(sigma.value) * 1e6));
      table.append(el('tr', { class: row.tOverDelta > 2 ? 'skin2' : row.tOverDelta > 1 ? 'skin' : '' }, [
        el('td', { text: row.name }), el('td', { text: row.tUm.toFixed(2) }),
        el('td', {}, [sigma, row.sigmaSource === 'name' ? '†' : row.assumed ? '*' : '']),
        el('td', { text: Number.isFinite(row.deltaUm) ? row.deltaUm.toFixed(2) : '∞' }),
        el('td', { text: row.tOverDelta.toFixed(2) }), el('td', { text: row.racOverRdc.toFixed(2) }),
      ]));
    }
    skinTable.append(el('div', { class: 'emf-note', text: `At ${formatFrequency(s.frequencyHz)}. Rac/Rdc ≈ (t/δ)/(1−e^(−t/δ)) for wide strips; * = assumed textbook σ (no profile data), † = material guessed from the layer name.` }), tableBox);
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

  function renderKeepOut() {
    koList.replaceChildren();
    const k = ko();
    koKind.value = k.kind; if (document.activeElement !== koValue) koValue.value = String(k.value);
    koGroup.value = k.groupBy; koActive.checked = !!k.activeOnly; koRings.checked = !!k.ignoreGuardRings;
    koLeads.checked = !!k.ignoreCoilLeads; koShell.checked = !!k.shell; koShields.checked = k.ignoreShields !== false;
    if (document.activeElement !== koLayers) koLayers.value = k.layers || '';
    const result = session.keepOut;
    const v = session.volume;
    koText.textContent = result ? `threshold ${formatField(result.thresholdT, s.unit)}${v?.peakT ? ` (${(20 * Math.log10(result.thresholdT / v.peakT)).toFixed(1)} dB re peak)` : ''}; ${result.checked} shapes inside the field regions checked` : 'Switch the field on to run the check.';
    if (!result) return;
    const needle = koSearch.value.trim().toLowerCase();
    const entries = result.entries.filter((e) => !needle || e.scope.toLowerCase().includes(needle) || e.nets.some((n) => n.toLowerCase().includes(needle)));
    if (!entries.length) { koList.append(el('div', { class: 'emf-note', text: result.entries.length ? 'No entry matches the search.' : 'Nothing above the threshold.' })); return; }
    for (const entry of entries.slice(0, 200)) {
      const flags = [entry.kind !== 'module' ? entry.kind : '', entry.deviceKind, entry.active ? 'active' : '', ...entry.flags].filter(Boolean).join(', ');
      koList.append(el('div', { class: 'emf-item', 'data-scope': entry.scope }, [
        el('span', { class: 'emf-name', text: entry.scope, title: `${entry.scope}\n${flags}\nlayers ${entry.layers.join(', ')}\nnets ${entry.nets.join(', ')}\n${entry.shapeCount} shapes, ${Number.isFinite(entry.minDistanceUm) ? entry.minDistanceUm.toFixed(1) : '?'} µm from the coil` }),
        el('span', { class: 'emf-note', text: formatField(entry.maxB, s.unit) }),
        el('button', { class: 'emf-chip', text: 'Locate', onclick: () => session.showKeepOutEntry(entry) }),
      ]));
    }
    if (entries.length > 200) koList.append(el('div', { class: 'emf-note', text: `${entries.length - 200} more (see the export)` }));
  }

  function refresh() {
    syncFrequency();
    syncDisplay();
    showToggle.checked = session.showField;
    renderDevices();
    renderResults();
    renderSkin();
    renderKeepOut();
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

function formatValue(peakT, factor) {
  return Number.isFinite(peakT) && peakT > 0 ? (peakT * factor).toPrecision(3) : '';
}
