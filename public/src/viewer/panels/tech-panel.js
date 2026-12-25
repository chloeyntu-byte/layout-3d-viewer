// "Technology" window: the layer table of api.tech with the origin of every value, edited in place. Not a
// modal: the 3D view stays usable, so a changed limit can be judged on the layout at once. Imported on first
// use. (The table can move to api.ui.kit.table, the cells to kit.numberInput, when the UI kit is there.)
import { codedError } from '../util.js';

const TAGS = {
  profile: ['profile', 'From the layer profile'],
  user: ['yours', 'Your value. Click to undo it'],
  default: ['default', 'Generic placeholder, not your process'],
  assumed: ['assumed', 'Not given by the profile: textbook value or guess'],
  derived: ['derived', 'Computed from other values of the layer'],
  layout: ['layout', 'Measured on the drawn cuts'],
};
const MATERIAL_OPTIONS = [['Cu', 'Cu'], ['Al', 'Al'], ['Au', 'Au'], ['W', 'W']];
const LIMIT = (key, label, unit, title) => ({ key, label, unit, title, limit: true, scale: 1 });
const MATERIAL = { key: 'material', label: 'Material', options: MATERIAL_OPTIONS };
const SHEET = { key: 'sheetResistanceOhmSq', label: 'Sheet R', unit: 'mΩ/□', scale: 1e-3 };
const VIEWS = {
  metal: {
    title: 'Metals', roles: ['metal'],
    columns: [
      { key: 'thicknessUm', label: 'Thickness', unit: 'µm', fixed: true },
      MATERIAL,
      { key: 'thickClass', label: 'Class', options: [['thick', 'Thick'], ['thin', 'Thin']] },
      { key: 'conductivitySPerM', label: 'Conductivity', unit: 'MS/m', scale: 1e6 },
      SHEET,
      LIMIT('jAvgMaPerUm2', 'Average', 'mA/µm²', 'Average (DC) current density limit: electromigration'),
      LIMIT('jRmsMaPerUm2', 'RMS', 'mA/µm²', 'RMS current density limit: self-heating'),
      LIMIT('jPeakMaPerUm2', 'Peak', 'mA/µm²', 'Peak current density limit'),
    ],
    group: (layer) => [`${layer.thickClass}-${layer.material}`, `${layer.thickClass === 'thick' ? 'Thick' : 'Thin'} ${layer.material}`],
  },
  cut: {
    title: 'Vias & contacts', roles: ['via', 'contact'],
    columns: [
      { key: 'cutSizeUm', label: 'Cut size', unit: 'µm', fixed: true },
      { ...MATERIAL, label: 'Fill' },
      { key: 'resistancePerCutOhm', label: 'R per cut', unit: 'Ω', scale: 1 },
      LIMIT('iAvgMaPerCut', 'Average', 'mA/cut', 'Average (DC) current limit of one cut'),
      LIMIT('iRmsMaPerCut', 'RMS', 'mA/cut', 'RMS current limit of one cut'),
      LIMIT('iPeakMaPerCut', 'Peak', 'mA/cut', 'Peak current limit of one cut'),
    ],
    group: (layer) => [layer.role, layer.role === 'via' ? 'All vias' : 'All contacts'],
  },
  poly: {
    title: 'Poly', roles: ['poly'],
    columns: [{ key: 'thicknessUm', label: 'Thickness', unit: 'µm', fixed: true }, { ...SHEET, unit: 'Ω/□', scale: 1 }],
    group: () => ['poly', 'All poly'],
  },
};

function element(tag, className, text, attributes = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  for (const [name, value] of Object.entries(attributes)) if (value != null) node.setAttribute(name, value);
  return node;
}

function button(label, title, run, className = '') {
  const node = element('button', className, label, { type: 'button', title });
  node.addEventListener('click', run);
  return node;
}

const readValue = (layer, column) => (column.limit ? layer.limits[column.key] : layer[column.key]) ?? null;
const show = (value) => (value == null ? '' : String(Number(Number(value).toPrecision(4))));
const same = (list) => list.every((value) => value === list[0]);

let open = null;

export function openTechPanel(tech, subscribe, options = {}) {
  if (!open) open = createPanel(tech, subscribe);
  open.show(options);
  return open.handle;
}

function createPanel(tech, subscribe) {
  const returnFocus = document.activeElement;
  let view = 'metal';
  let cells = [];       // update functions of the cells on screen
  let structure = '';   // grouping the table was built for
  const history = [];   // edits before each change, for Undo

  const root = element('section', 'tech-panel', null, { id: 'techPanel', role: 'dialog', 'aria-labelledby': 'techPanelTitle' });
  const header = element('header', 'tech-head');
  const title = element('h2', '', 'Technology', { id: 'techPanelTitle' });
  const identity = element('span', 'tech-identity');
  header.append(title, identity, button('×', 'Close (Esc)', () => close(), 'tech-close'));
  header.lastChild.setAttribute('aria-label', 'Close');

  const notice = element('p', 'tech-notice', null, { role: 'note' });
  const bar = element('div', 'tech-bar');
  const tabs = element('div', 'tech-tabs', null, { role: 'group', 'aria-label': 'Layers shown' });
  const threshold = element('label', 'tech-threshold', null, { title: 'Metals at least this thick are "Thick" unless you set their class' });
  const thresholdInput = element('input', 'tech-input', null, { type: 'text', inputmode: 'decimal', id: 'techThreshold' });
  threshold.append('Thick from', thresholdInput, 'µm');
  bar.append(tabs, threshold);
  const scroll = element('div', 'tech-scroll');
  const status = element('p', 'tech-status', '', { role: 'status' });
  const footer = element('footer', 'tech-foot');
  const undo = button('Undo', 'Undo the last change', () => {
    const edits = history.pop();
    if (edits) commit(() => tech.import({ schema: 'vl3d.tech.v1', edits }), 'Change undone', false);
  });
  const file = element('input', 'visually-hidden', null, { type: 'file', accept: '.json,application/json', id: 'techImportFile', tabindex: '-1', 'aria-label': 'Technology JSON file' });
  const reset = button('Reset all', 'Drop all your values for this technology', () => commit(() => tech.reset(), 'Back to profile and default values'));
  const exportButton = button('Export JSON', 'Save the table and your values', exportFile);
  const importButton = button('Import JSON…', 'Replace your values by those of a file', () => file.click());
  footer.append(status, undo, reset, importButton, exportButton, file);
  root.append(header, notice, bar, scroll, footer);

  function say(text, isError = false) { status.textContent = text; status.classList.toggle('is-error', isError); }

  function commit(change, text, remember = true) {
    const before = tech.edits();
    try {
      change();
      if (remember) history.push(before);
      if (history.length > 50) history.shift();
      say(text);
      return true;
    } catch (error) {
      say(error.message, true);
      return false;
    } finally {
      undo.disabled = !history.length;
    }
  }

  // Set one column of one or more layers; null goes back to the profile or default value.
  function setValue(layers, column, value) {
    const patch = column.limit ? { limits: { [column.key]: value } } : { [column.key]: value };
    const names = layers.length === 1 ? layers[0].name : `${layers.length} layers`;
    return commit(() => tech.set({ layers: Object.fromEntries(layers.map((layer) => [layer.name, patch])) }),
      value == null ? `${names}: ${column.label} back to profile or default` : `${names}: ${column.label} set to ${column.options ? value : `${show(value / column.scale)} ${column.unit}`}`);
  }

  // One editable cell for a layer, or for a whole class (then `names` has several entries).
  function editableCell(names, column, groupTitle = '') {
    const cell = element('td', column.limit ? 'is-limit' : '');
    const label = `${groupTitle || names[0]} ${column.label}${column.unit ? ` in ${column.unit}` : ''}`;
    let input;
    let shown = '';
    const layers = () => names.map((name) => tech.get().layers.find((layer) => layer.name === name));
    if (column.options) {
      input = element('select', 'tech-input', null, { 'aria-label': label });
      input.append(new Option('mixed', '', false, false));
      for (const [value, text] of column.options) input.append(new Option(text, value));
      input.addEventListener('change', () => { if (input.value) setValue(layers(), column, input.value); });
    } else {
      input = element('input', 'tech-input', null, { type: 'text', inputmode: 'decimal', 'aria-label': label, autocomplete: 'off' });
      input.addEventListener('focus', () => input.select());
      input.addEventListener('input', () => input.classList.remove('is-invalid'));
      input.addEventListener('change', () => {
        const text = input.value.trim().replace(',', '.');
        if (text === shown) return;
        const value = text === '' ? null : Number(text);
        if (value !== null && !(Number.isFinite(value) && value > 0)) {
          input.classList.add('is-invalid');
          say(`${label}: enter a positive number, or clear the field to undo your value`, true);
          return;
        }
        setValue(layers(), column, value === null ? null : value * column.scale);
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && input.value !== shown) { event.stopPropagation(); input.value = shown; input.classList.remove('is-invalid'); }
        if (event.key !== 'Enter' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        // Down or up the column like a spreadsheet, past the class rows.
        const inputs = [...scroll.querySelectorAll(`[data-column="${column.key}"] input`)].filter((other) => other === input || !other.closest('.tech-group'));
        const next = inputs[inputs.indexOf(input) + (event.key === 'ArrowUp' ? -1 : 1)];
        if (next) next.focus(); else { input.blur(); input.focus(); }
      });
    }
    cell.dataset.column = column.key;
    cell.append(input);
    let tag = null;
    if (!groupTitle) { tag = button('', '', () => { if (tag.dataset.source === 'user') setValue(layers(), column, null); }, 'source-tag'); cell.append(tag); }
    cells.push(() => {
      const now = layers();
      const values = now.map((layer) => readValue(layer, column));
      if (column.options) { input.value = same(values) ? values[0] ?? '' : ''; input.options[0].hidden = same(values); }
      else {
        shown = same(values) && values[0] != null ? show(values[0] / column.scale) : '';
        if (document.activeElement !== input || !input.classList.contains('is-invalid')) input.value = shown;
        input.placeholder = same(values) ? '–' : 'mixed';
      }
      if (!tag) return;
      const source = now[0].sources[column.key] || (values[0] == null ? '' : 'default');
      tag.hidden = !source;
      tag.dataset.source = source;
      tag.textContent = TAGS[source]?.[0] || '';
      tag.title = TAGS[source]?.[1] || '';
      tag.disabled = source !== 'user';
    });
    return cell;
  }

  function fixedCell(name, column) {
    const cell = element('td', 'is-fixed');
    cells.push(() => {
      const layer = tech.get().layers.find((entry) => entry.name === name);
      const value = layer[column.key];
      cell.textContent = value == null ? 'none drawn' : Array.isArray(value) ? value.map(show).join(' × ') : show(value);
      if (column.key === 'thicknessUm' && layer.approximate) { cell.textContent = `≈ ${cell.textContent}`; cell.title = 'Approximate: the profile marks this stack as not calibrated'; }
    });
    return cell;
  }

  function groupsOf(table) {
    const spec = VIEWS[view];
    const groups = new Map();
    for (const layer of table.layers.filter((entry) => spec.roles.includes(entry.role)).sort((a, b) => b.zTopUm - a.zTopUm)) {
      const [key, text] = spec.group(layer);
      if (!groups.has(key)) groups.set(key, { key, text, names: [] });
      groups.get(key).names.push(layer.name);
    }
    return [...groups.values()];
  }

  function buildTable(groups) {
    const spec = VIEWS[view];
    cells = [];
    const table = element('table', 'tech-table');
    const head = element('thead');
    const top = element('tr'); const units = element('tr', 'tech-units');
    top.append(element('th', '', 'Layer', { scope: 'col' })); units.append(element('td'));
    const limitCount = spec.columns.filter((column) => column.limit).length;
    for (const column of spec.columns) {
      top.append(element('th', column.limit ? 'is-limit' : '', column.label, { scope: 'col', title: column.title }));
      units.append(element('td', column.limit ? 'is-limit' : '', column.unit || ''));
    }
    if (limitCount) {
      const over = element('tr', 'tech-over');
      over.append(element('td', '', null, { colspan: 1 + spec.columns.length - limitCount }), element('th', 'is-limit', 'Current limits', { scope: 'colgroup', colspan: limitCount }));
      head.append(over);
    }
    head.append(top, units);
    table.append(head);
    for (const group of groups) {
      const body = element('tbody');
      if (group.names.length > 1) {
        const all = element('tr', 'tech-group');
        const name = element('th', '', group.text, { scope: 'row' });
        name.append(element('small', '', `set all ${group.names.length}`));
        all.append(name);
        for (const column of spec.columns) all.append(column.fixed ? element('td') : editableCell(group.names, column, group.text));
        body.append(all);
      }
      for (const layerName of group.names) {
        const row = element('tr', '', null, { 'data-layer': layerName });
        row.append(element('th', '', layerName, { scope: 'row' }));
        for (const column of spec.columns) row.append(column.fixed ? fixedCell(layerName, column) : editableCell([layerName], column));
        body.append(row);
      }
      table.append(body);
    }
    return table;
  }

  function refresh() {
    const table = tech.get();
    for (const node of [reset, exportButton, importButton, thresholdInput]) node.disabled = !table;
    if (!table) {
      identity.textContent = ''; notice.hidden = true; structure = ''; tabs.replaceChildren();
      scroll.replaceChildren(element('p', 'tech-empty', 'Open a layout to see its layers.'));
      return;
    }
    const [kind, ...rest] = table.technologyId.split(':');
    identity.textContent = `${kind === 'profile' ? 'Layer profile' : 'No layer profile, library'} ${rest.join(':')}`;
    thresholdInput.value = show(table.thickThresholdUm);
    reset.disabled = !Object.keys(tech.edits()).length;
    undo.disabled = !history.length;
    threshold.hidden = view !== 'metal';

    const limits = { profile: 0, user: 0, default: 0 };
    for (const layer of table.layers) for (const key of Object.keys(layer.limits)) limits[layer.sources[key]] += 1;
    notice.hidden = !limits.default;
    notice.replaceChildren(element('strong', '', `${limits.default} of ${limits.default + limits.user + limits.profile} current limits are generic placeholders. `),
      'They are not your process: replace the values tagged “default” with your PDK\'s before you judge reliability.');

    const counts = Object.entries(VIEWS).map(([id, spec]) => [id, spec, table.layers.filter((layer) => spec.roles.includes(layer.role)).length]);
    if (!counts.find(([id]) => id === view)[2]) view = counts.find(([, , n]) => n)?.[0] || view;
    const focusedTab = tabs.contains(document.activeElement);
    tabs.replaceChildren(...counts.filter(([, , n]) => n).map(([id, spec, n]) => {
      const tab = button(`${spec.title} ${n}`, `Show ${spec.title.toLowerCase()}`, () => { view = id; refresh(); });
      tab.dataset.view = id;
      tab.setAttribute('aria-pressed', String(id === view));
      return tab;
    }));
    if (focusedTab) tabs.querySelector('[aria-pressed="true"]')?.focus();

    // Rebuild only when rows move between classes; otherwise update in place, so focus and Tab order survive.
    const groups = groupsOf(table);
    const next = JSON.stringify([view, table.technologyId, groups]);
    if (next !== structure) {
      const focused = document.activeElement?.closest?.('td[data-column]');
      const at = focused && scroll.contains(focused) ? [focused.parentElement.dataset.layer, focused.dataset.column] : null;
      const offset = scroll.scrollTop;
      scroll.replaceChildren(groups.length ? buildTable(groups) : element('p', 'tech-empty', 'This layout has no conductor layers.'));
      structure = next;
      scroll.scrollTop = offset;
      if (at?.[0]) scroll.querySelector(`tr[data-layer="${CSS.escape(at[0])}"] [data-column="${at[1]}"] .tech-input`)?.focus();
    }
    for (const update of cells) update();
  }

  function exportFile() {
    const document_ = { note: 'VL3D technology table. "edits" are the values to import; "layers" is the resulting table, for reading. Limits with source "default" are generic placeholders.', ...tech.export() };
    const link = element('a', '', null, { download: `technology-${document_.technologyId.replace(/[^A-Za-z0-9._-]+/g, '-')}.json` });
    link.href = URL.createObjectURL(new Blob([`${JSON.stringify(document_, null, 2)}\n`], { type: 'application/json' }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    say(`Saved ${link.download}`);
  }

  thresholdInput.addEventListener('change', () => {
    const text = thresholdInput.value.trim().replace(',', '.');
    if (!commit(() => tech.set({ thickThresholdUm: text === '' ? null : Number(text) }), 'Thickness threshold changed')) thresholdInput.value = show(tech.get().thickThresholdUm);
  });
  file.addEventListener('change', async () => {
    const chosen = file.files?.[0];
    file.value = '';
    if (!chosen) return;
    const text = await chosen.text();
    commit(() => {
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw codedError('E2026', `${chosen.name} is not valid JSON`); }
      tech.import(parsed);
    }, `Imported ${chosen.name}`);
  });

  // Drag by the header (pointer only; the window also resizes from its corner).
  header.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    const box = root.getBoundingClientRect();
    const dx = event.clientX - box.left; const dy = event.clientY - box.top;
    const move = (e) => {
      root.style.left = `${Math.min(window.innerWidth - 80, Math.max(80 - box.width, e.clientX - dx))}px`;
      root.style.top = `${Math.min(window.innerHeight - 40, Math.max(0, e.clientY - dy))}px`;
      root.style.right = 'auto'; root.style.bottom = 'auto';
    };
    const stop = () => { header.removeEventListener('pointermove', move); header.removeEventListener('pointerup', stop); header.removeEventListener('pointercancel', stop); };
    header.setPointerCapture(event.pointerId);
    header.addEventListener('pointermove', move);
    header.addEventListener('pointerup', stop);
    header.addEventListener('pointercancel', stop);
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    event.stopPropagation(); // viewer shortcuts stay out of the table
  });

  const listeners = [subscribe('tech:changed', refresh), subscribe('layout:loaded', () => { history.length = 0; refresh(); })];

  function close() {
    listeners.forEach((off) => off());
    root.remove();
    open = null;
    if (returnFocus?.isConnected) returnFocus.focus();
  }

  document.body.append(root);
  return {
    handle: Object.freeze({ element: root, close }),
    show({ role, layer } = {}) {
      const wanted = layer ? tech.get()?.layers.find((entry) => entry.name === String(layer).toUpperCase())?.role : role;
      view = Object.keys(VIEWS).find((id) => id === wanted || VIEWS[id].roles.includes(wanted)) || view;
      refresh();
      const row = layer && scroll.querySelector(`tr[data-layer="${CSS.escape(String(layer).toUpperCase())}"]`);
      row?.scrollIntoView({ block: 'nearest' });
      (row?.querySelector('.is-limit .tech-input') || tabs.querySelector('[aria-pressed="true"]') || root.querySelector('.tech-close')).focus();
    },
  };
}
