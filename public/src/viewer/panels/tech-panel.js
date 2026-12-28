// "Technology" window: the layer table of api.tech (kit.table) with the origin of every value, and an editor
// for the chosen layer or its whole class. Not a modal: the 3D view stays usable, so a changed limit can be
// judged on the layout at once. Imported on first use.
import { createKit } from '../../kit/index.js';
import { el } from '../../kit/dom.js';
import { parseJson, saveJson } from './json-file.js';

const kit = createKit();
// Origin of a value -> [badge text, badge kind, explanation].
const ORIGIN = {
  profile: ['profile', 'neutral', 'From the layer profile'],
  user: ['yours', 'info', 'Your value'],
  default: ['default', 'warn', 'Generic value, not your process'],
  assumed: ['assumed', 'neutral', 'Not given by the profile: textbook value or guess'],
  derived: ['derived', 'neutral', 'Computed from other values of the layer'],
  layout: ['drawn', 'neutral', 'Measured on the drawn cuts'],
};
const limit = (key, title, unit, help) => ({ key, title, unit, help, limit: true, scale: 1, width: title === 'Average' ? 122 : 112 });
const MATERIAL = { key: 'material', title: 'Material', width: 110, options: [['Cu', 'Copper'], ['Al', 'Aluminium'], ['Au', 'Gold'], ['W', 'Tungsten']] };
const SHEET = { key: 'sheetResistanceOhmSq', title: 'Sheet R', unit: 'mΩ/□', scale: 1e-3, width: 120 };
const THICKNESS = { key: 'thicknessUm', title: 'Thickness', short: 't', unit: 'µm', scale: 1, width: 128, thickness: true, help: 'thickness; sets sheet resistance, skin depth share and current density' };
// A thickness nobody measured: the drawing's placeholder height.
const PLACEHOLDER = ['placeholder', 'warn', 'The layout has no real layer data: a drawing height, not your process'];
// Default limits are an estimate, not process rules (docs/EXTENSION_API.md, "Default limits").
const ESTIMATE = ['estimate', 'warn', 'Generic estimate from material, thickness and self-heating, not a process rule'];
const ASSUMPTIONS = [
  ['temperatureRiseK', 'Heating', 'K', 'Allowed temperature rise by self-heating. Sets the RMS and peak limits', 1],
  ['operatingTemperatureC', 'Chip', '°C', 'Chip temperature the metal resistivity is taken at. The average limits do not follow it', 5],
  ['dielectricWPerMK', 'Oxide', 'W/(m·K)', 'Thermal conductivity between the wires and the substrate: about 1.1 for oxide, 0.2 to 0.6 for low-k', 0.1],
  ['referenceWidthUm', 'Line width', 'µm', 'RMS limits are those of a line this wide; narrower lines run cooler', 1],
  ['pulseNs', 'Pulse', 'ns', 'Length of the single pulse behind the peak limits', 10],
];
const VIEWS = {
  metal: {
    title: 'Metals', roles: ['metal'], groupTitle: 'Thickness and material',
    fields: [
      THICKNESS, MATERIAL,
      { key: 'thickClass', title: 'Class', options: [['thick', 'Thick'], ['thin', 'Thin']], editorOnly: true },
      { key: 'conductivitySPerM', title: 'Conductivity', short: 'σ', unit: 'MS/m', scale: 1e6, width: 108, help: 'conductivity' },
      SHEET,
      limit('jAvgMaPerUm2', 'Average', 'mA/µm²', 'average (DC) current density limit, electromigration'),
      limit('jRmsMaPerUm2', 'RMS', 'mA/µm²', 'RMS current density limit, self-heating'),
      limit('jPeakMaPerUm2', 'Peak', 'mA/µm²', 'peak current density limit'),
    ],
    group: (layer) => `${layer.thickClass === 'thick' ? 'Thick' : 'Thin'} ${layer.material}`,
  },
  cut: {
    title: 'Vias and contacts', roles: ['via', 'contact'], groupTitle: 'Kind',
    fields: [
      { key: 'cutSizeUm', title: 'Cut size', unit: 'µm', width: 142, fixed: true },
      { ...THICKNESS, title: 'Height', short: 'Height', help: 'from the metal below to the metal above' },
      { ...MATERIAL, title: 'Fill' },
      { key: 'resistancePerCutOhm', title: 'R per cut', unit: 'Ω', scale: 1, width: 124 },
      limit('iAvgMaPerCut', 'Average', 'mA', 'average (DC) current limit of one cut'),
      limit('iRmsMaPerCut', 'RMS', 'mA', 'RMS current limit of one cut'),
      limit('iPeakMaPerCut', 'Peak', 'mA', 'peak current limit of one cut'),
    ],
    group: (layer) => (layer.role === 'via' ? 'Vias' : 'Contacts'),
  },
  poly: { title: 'Poly', roles: ['poly'], fields: [THICKNESS, { ...SHEET, unit: 'Ω/□', scale: 1 }], group: () => 'Poly' },
};

const readValue = (layer, field) => (field.limit ? layer.limits[field.key] : layer[field.key]) ?? null;
const rounded = (value) => (value == null ? null : Number(Number(value).toPrecision(4)));
const shown = (value, field) => (Array.isArray(value) ? value.map(rounded).join(' × ') : field.options ? value : String(rounded(value / field.scale)));
const same = (list) => list.every((value) => value === list[0]);

const originOf = (source, field) => (field?.thickness && source === 'assumed' ? PLACEHOLDER : field?.limit && source === 'default' ? ESTIMATE : ORIGIN[source]) || [];

function originBadge(source, field) {
  const [text, kind, title] = originOf(source, field);
  const node = kit.badge(text, { kind, title });
  node.dataset.source = source;
  return node;
}

let open = null;
const histories = new Map(); // technology id -> edits before each change; Undo works after closing the window, too

export function openTechPanel(tech, subscribe, options = {}) {
  if (!open) open = createPanel(tech, subscribe);
  open.show(options);
  return open.handle;
}

function createPanel(tech, subscribe) {
  const returnFocus = document.activeElement;
  let history = [];          // of the open technology
  let signature = '';        // the layers the tables were built for
  let technology = '';       // technology the history belongs to
  let tabs = null;
  let view = 'metal';
  const tables = new Map();  // view id -> kit table
  const chosen = {};         // view id -> layer name
  let wholeClass = false;
  let editor = null;         // { key, update }

  const root = el('section', 'vl3d-kit tech-panel');
  root.id = 'techPanel';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-labelledby', 'techPanelTitle');
  const head = el('header', 'tech-head');
  const title = el('h2', '', 'Technology');
  title.id = 'techPanelTitle';
  const identity = el('span', 'tech-identity');
  head.append(title, identity, kit.button('Close', { icon: 'close', iconOnly: true, quiet: true, title: 'Close (Esc)', onClick: () => close() }));

  const notice = el('div', 'tech-notice');
  notice.setAttribute('role', 'note');
  const noticeText = el('span');
  const assumed = el('div', 'tech-assumptions');
  assumed.setAttribute('role', 'group');
  assumed.setAttribute('aria-label', 'Assumptions of the estimated limits');
  notice.append(noticeText, assumed);
  const assumptionInputs = ASSUMPTIONS.map(([key, name, unit, help, step]) => {
    const box = el('label', 'tech-assumption', el('span', '', name));
    box.title = help;
    const input = kit.numberInput(box, { value: null, unit, label: name, step, required: false, validate: aboveZero,
      onChange: (value) => commit(() => tech.set({ assumptions: { [key]: value } }), value == null ? `${name} back to its default` : `${name} set to ${value} ${unit}: estimated limits follow`) });
    assumed.append(box);
    return { key, box, input };
  });
  const heights = el('div', 'tech-notice tech-heights');
  heights.setAttribute('role', 'note');
  const body = el('div', 'tech-body');
  const form = el('section', 'tech-editor');
  const status = el('p', 'tech-status');
  status.setAttribute('role', 'status');
  const foot = el('footer', 'tech-foot');
  const threshold = el('label', 'tech-threshold', el('span', '', 'Thick from'));
  const thresholdNote = el('span', 'tech-origin');
  const thresholdInput = kit.numberInput(threshold, { value: 1, unit: 'µm', label: 'Metals are thick from', step: 0.1, required: false, validate: aboveZero,
    onChange: (value) => commit(() => tech.set({ thickThresholdUm: value }), 'Thickness threshold changed') });
  threshold.append(thresholdNote);
  const undo = kit.button('Undo', { title: 'Undo the last change', onClick: () => {
    const edits = history.pop();
    if (edits) commit(() => tech.import({ schema: 'vl3d.tech.v1', edits }), 'Change undone', false);
  } });
  const reset = kit.button('Reset all', { title: 'Drop all your values for this technology', onClick: () => commit(() => tech.reset(), 'Back to profile and default values') });
  const file = el('input', 'visually-hidden');
  Object.assign(file, { type: 'file', accept: '.json,application/json', id: 'techImportFile', tabIndex: -1 });
  file.setAttribute('aria-label', 'Technology JSON file');
  const chooseFile = () => file.click();
  const importButton = kit.button('Import…', { icon: 'folder', title: 'Replace your values by those of a layer profile or an exported technology file (JSON)', onClick: chooseFile });
  const exportButton = kit.button('Export', { icon: 'download', title: 'Save the table and your values as JSON', onClick: exportFile });
  foot.append(status, undo, reset, importButton, exportButton, file);
  root.append(head, heights, notice, body, form, foot);

  function aboveZero(value) { return value > 0 ? '' : 'Must be above 0'; }
  function say(text, isError = false) { status.textContent = text; status.classList.toggle('is-error', isError); }

  function commit(change, text, remember = true) {
    const before = tech.edits();
    try {
      change();
      if (remember) history.push(before);
      if (history.length > 50) history.shift();
      say(text);
    } catch (error) {
      say(error.message, true);
      refresh(); // a refused value leaves the inputs at what is in effect
    } finally {
      undo.disabled = !history.length;
    }
  }

  const layersOf = (id) => tech.get().layers.filter((layer) => VIEWS[id].roles.includes(layer.role)).sort((a, b) => b.zTopUm - a.zTopUm);

  // ---- tables -------------------------------------------------------------------------------------------
  function cell(row, field) {
    const value = readValue(row.layer, field);
    if (value == null) return el('span', 'vl3d-kit-na', '—');
    const node = el('span', 'tech-cell', el('span', 'vl3d-kit-num', shown(value, field)));
    if (!field.fixed || Array.isArray(value)) node.append(originBadge(row.layer.sources[field.key], field));
    return node;
  }

  const rowsOf = (id) => layersOf(id).map((layer) => ({ name: layer.name, group: VIEWS[id].group(layer), layer,
    ...Object.fromEntries(VIEWS[id].fields.map((field) => { const value = readValue(layer, field); return [field.key, Array.isArray(value) ? value[0] * value[1] : value]; })) }));

  function buildTable(id, container) {
    const spec = VIEWS[id];
    const table = kit.table(container, {
      id: `technology-${id}`, label: `${spec.title} of the technology`, noun: 'layer', rowKey: 'name', search: false, exports: false, columnMenu: false,
      groupings: id === 'metal' || id === 'cut' ? [['group', spec.groupTitle]] : [], groupBy: id === 'metal' ? 'group' : '',
      columns: [{ key: 'name', title: 'Layer', width: 70, grow: true, fixed: true },
        ...spec.fields.filter((field) => !field.editorOnly).map((field) => ({
          key: field.key, title: field.unit ? `${field.short || field.title}, ${field.unit}` : field.title, width: field.width, align: 'left', numeric: !field.options, help: field.help,
          render: (row) => cell(row, field), note: (row) => originOf(row.layer.sources[field.key], field)[2] || '',
        }))],
      rows: rowsOf(id),
      onSelect: (row) => { chosen[id] = row.name; wholeClass = false; showEditor(); },
      onActivate: (row) => { chosen[id] = row.name; showEditor(); (form.querySelector('.is-limit input') || form.querySelector('input'))?.focus(); },
    });
    tables.set(id, table);
    const names = rowsOf(id).map((row) => row.name);
    if (!names.includes(chosen[id])) [chosen[id]] = names;
    table.locate(chosen[id]);
    return table;
  }

  // ---- editor: the chosen layer, or every layer of its class -------------------------------------------------
  function showEditor() {
    const all = tech.get() ? layersOf(view) : [];
    const current = all.find((layer) => layer.name === chosen[view]);
    form.hidden = !current;
    if (!current) { editor = null; return; }
    const spec = VIEWS[view];
    const members = all.filter((layer) => spec.group(layer) === spec.group(current)).map((layer) => layer.name);
    if (members.length < 2) wholeClass = false;
    const names = wholeClass ? members : [current.name];
    // The same layers: update in place, so that the focus and the Tab order survive a change.
    const key = JSON.stringify([view, names, members.length, spec.group(current)]);
    if (editor?.key !== key) buildEditor(key, current, members, names);
    editor.update();
  }

  function buildEditor(key, current, members, names) {
    const spec = VIEWS[view];
    const focused = form.contains(document.activeElement) ? document.activeElement.closest('[data-field]')?.dataset.field : null;
    const updates = [];
    form.replaceChildren();
    const layers = () => { const all = tech.get().layers; return names.map((name) => all.find((layer) => layer.name === name)); };
    const label = names.length === 1 ? names[0] : `${names.length} layers`;
    const setValue = (field, value) => commit(() => tech.set({ layers: Object.fromEntries(names.map((name) => [name, field.limit ? { limits: { [field.key]: value } } : { [field.key]: value }])) }),
      value == null ? `${label}: ${field.title} back to profile or default` : `${label}: ${field.title} set to ${shown(value, field)}${field.unit ? ` ${field.unit}` : ''}`);

    const top = el('div', 'tech-editor-head');
    top.append(el('h3', '', wholeClass ? `${spec.group(current)} · ${members.length} layers` : current.name));
    if (members.length > 1) {
      kit.form(top, { fields: [{ id: 'scope', type: 'segmented', label: 'Apply to', value: wholeClass ? 'class' : 'layer',
        options: [['layer', current.name, 'Change this layer only'], ['class', `All ${spec.group(current)} (${members.length})`, `Change ${members.join(', ')}`]] }],
      onChange: ({ scope }) => { wholeClass = scope === 'class'; showEditor(); form.querySelector('[aria-checked="true"]')?.focus(); } });
    }
    form.append(top);

    const grid = (fields, className) => {
      const holder = el('div', `tech-fields ${className}`);
      for (const field of fields) {
        const box = el('div', `tech-field${field.limit ? ' is-limit' : ''}`);
        box.dataset.field = field.key;
        const origin = el('span', 'tech-origin');
        const caption = el('div', 'tech-field-head', el('span', '', field.limit ? `${field.title} limit` : field.title));
        caption.append(origin);
        box.append(caption);
        let control;
        if (field.options) {
          control = el('select');
          control.setAttribute('aria-label', `${label} ${field.title}`);
          for (const [value, text] of [['', 'mixed'], ...field.options]) control.append(new Option(text, value));
          control.addEventListener('change', () => { if (control.value) setValue(field, control.value); });
          box.append(control);
        } else {
          control = kit.numberInput(box, { value: null, unit: field.unit, label: `${label} ${field.title}`, required: false, validate: aboveZero,
            onChange: (value) => setValue(field, value == null ? null : value * field.scale) });
        }
        holder.append(box);
        updates.push(() => {
          const now = layers();
          const values = now.map((layer) => readValue(layer, field));
          const equal = same(values);
          if (field.options) { control.value = equal ? values[0] ?? '' : ''; control.options[0].hidden = equal; }
          else {
            // A number being typed stays when something else refreshes the window (a reloaded layout file).
            const next = equal && values[0] != null ? rounded(values[0] / field.scale) : null;
            const typing = document.activeElement === control.input && control.input.value !== box.dataset.shown;
            if (!typing || next !== control.value) control.set(next);
            if (!typing) box.dataset.shown = control.input.value;
            control.input.placeholder = equal ? 'none' : 'mixed';
          }
          const sources = [...new Set(now.map((layer) => layer.sources[field.key]).filter(Boolean))];
          const hadFocus = origin.contains(document.activeElement);
          origin.replaceChildren(...sources.map((source) => originBadge(source, field)));
          if (sources.includes('user')) {
            const revert = kit.button('Undo', { quiet: true, title: `Back to the profile or default ${field.title.toLowerCase()}`, onClick: () => setValue(field, null) });
            origin.append(revert);
          }
          if (hadFocus) (field.options ? control : control.input).focus();
        });
      }
      return holder;
    };
    const editable = spec.fields.filter((field) => !field.fixed);
    const limits = editable.filter((field) => field.limit);
    if (limits.length) form.append(grid(limits, 'is-limits'));
    form.append(grid(editable.filter((field) => !field.limit), ''));
    editor = { key, update: () => updates.forEach((update) => update()) };
    if (focused) form.querySelector(`[data-field="${focused}"] :is(input, select)`)?.focus();
  }

  // ---- everything -------------------------------------------------------------------------------------------
  function destroyTables() {
    for (const table of tables.values()) table.destroy();
    tables.clear();
    tabs?.destroy();
    tabs = null;
    editor = null;
  }

  function refresh() {
    const table = tech.get();
    for (const node of [exportButton, importButton]) node.disabled = !table;
    thresholdInput.setDisabled(!table);
    reset.disabled = !table || !Object.keys(tech.edits()).length;
    undo.disabled = !history.length;
    const layerCount = table ? table.layers.filter((layer) => Object.values(VIEWS).some((spec) => spec.roles.includes(layer.role))).length : 0;
    if (!layerCount) {
      destroyTables();
      signature = '';
      identity.textContent = ''; notice.hidden = true; heights.hidden = true; form.hidden = true;
      body.replaceChildren();
      kit.empty(body, table ? { icon: 'cube', title: 'No conductor layers', text: 'This layout has no layer known as metal, via, contact or poly. Open it with a layer profile.' }
        : { icon: 'cube', title: 'No layout', text: 'Open a layout to see its layers.' });
      return;
    }
    // Undo reaches back within one technology, also across cells, reloads of the file and closing this window.
    if (technology !== table.technologyId) {
      technology = table.technologyId;
      if (!histories.has(technology)) histories.set(technology, []);
      history = histories.get(technology);
      undo.disabled = !history.length;
    }
    const [kind, ...rest] = table.technologyId.split(':');
    identity.textContent = `${kind === 'profile' ? 'Layer profile' : 'No layer profile, library'} ${rest.join(':')}`;
    thresholdInput.set(table.thickThresholdUm);
    const automatic = table.thickThresholdSource === 'derived';
    threshold.title = automatic ? `Metals at least this thick are "Thick" unless you set their class. ${table.routingThicknessUm ? `Chosen from the layers: 2.5 × ${rounded(table.routingThicknessUm)} µm, the thinnest routing metals (at least 0.5, at most 2 µm).` : ''}`
      : 'Metals at least this thick are "Thick" unless you set their class. Your value; clear the box to go back to the automatic one.';
    thresholdNote.replaceChildren(automatic ? kit.badge('auto', { title: threshold.title }) : originBadge('user'));

    // Without a real stack every result that uses a thickness is only as good as the placeholder.
    const metals = table.layers.filter((layer) => layer.role === 'metal');
    const guessed = metals.filter((layer) => layer.sources.thicknessUm === 'assumed');
    heights.hidden = !guessed.length;
    if (guessed.length) {
      const text = el('p', '', el('strong', '', `${guessed.length === metals.length ? 'All' : `${guessed.length} of ${metals.length}`} metal thicknesses are placeholders. `));
      text.append('Skin depth, sheet resistance and current density need the real ones: type them below or load your process\'s layer profile. They change the analysis only, not the heights drawn in 3D.');
      heights.replaceChildren(text, kit.button('Import profile…', { icon: 'folder', title: 'A layer profile or an exported technology file (JSON)', onClick: chooseFile }));
    }

    const limits = { profile: 0, user: 0, default: 0 };
    for (const layer of table.layers) for (const key of Object.keys(layer.limits)) limits[layer.sources[key]] += 1;
    notice.hidden = !limits.default;
    noticeText.replaceChildren(el('strong', '', `${limits.default} of ${limits.default + limits.user + limits.profile} current limits are estimated from material and self-heating. `),
      'They are not process rules: type your own over them, or change the assumptions:');
    for (const { key, box, input } of assumptionInputs) {
      const typing = document.activeElement === input.input && input.input.value !== box.dataset.shown;
      if (!typing || input.value !== table.assumptions[key]) input.set(table.assumptions[key]);
      if (!typing) box.dataset.shown = input.input.value;
      box.classList.toggle('is-user', table.assumptionSources[key] === 'user');
    }

    const next = JSON.stringify([table.technologyId, table.layers.map((layer) => [layer.name, layer.role])]);
    if (next !== signature) {
      signature = next;
      destroyTables();
      body.replaceChildren();
      const present = Object.entries(VIEWS).filter(([id]) => layersOf(id).length);
      if (!present.some(([id]) => id === view)) view = present[0][0];
      tabs = kit.tabs(body, { label: 'Layers shown', active: view, tabs: present.map(([id, spec]) => ({ id, title: spec.title, render: (panel) => buildTable(id, panel) })),
        onChange: (id) => { view = id; wholeClass = false; placeThreshold(); showEditor(); } });
      for (const [id] of present) tabs.setNote(id, String(layersOf(id).length));
      placeThreshold();
    } else {
      for (const [id, tableView] of tables) { tableView.setRows(rowsOf(id)); if (chosen[id]) tableView.locate(chosen[id]); }
    }
    showEditor();
  }

  // The thick/thin threshold concerns metals only: it sits in the bar of their table.
  function placeThreshold() { if (view === 'metal') tables.get('metal')?.element.querySelector('.vl3d-kit-table-bar').append(threshold); }

  function exportFile() {
    const content = { note: 'VL3D technology table. "edits" are the values to import; "layers" is the resulting table, for reading. Limits with source "default" are estimated from material, thickness and the assumptions; they are not process rules.', ...tech.export() };
    say(`Saved ${saveJson(`technology-${content.technologyId}`, content)}`);
  }

  file.addEventListener('change', async () => {
    const chosenFile = file.files?.[0];
    if (!chosenFile) return;
    const text = await chosenFile.text();
    file.value = '';
    commit(() => tech.import(parseJson(text, chosenFile.name, 'E2026')), `Imported ${chosenFile.name}`);
    const table = tech.get();
    const given = Object.keys(tech.edits().layers || {});
    const here = given.filter((name) => table?.layers.some((layer) => layer.name.toUpperCase() === name)).length;
    if (!status.classList.contains('is-error') && given.length) say(`Imported ${chosenFile.name}: ${here} of its ${given.length} layers are in this layout`, !here);
  });

  // Drag by the header (pointer only; the window also resizes from its corner).
  head.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    const box = root.getBoundingClientRect();
    const dx = event.clientX - box.left; const dy = event.clientY - box.top;
    const move = (e) => {
      root.style.left = `${Math.min(window.innerWidth - 80, Math.max(80 - box.width, e.clientX - dx))}px`;
      root.style.top = `${Math.min(window.innerHeight - 40, Math.max(0, e.clientY - dy))}px`;
      root.style.right = 'auto'; root.style.bottom = 'auto';
    };
    const stop = () => { for (const [type, handler] of [['pointermove', move], ['pointerup', stop], ['pointercancel', stop]]) head.removeEventListener(type, handler); };
    head.setPointerCapture(event.pointerId);
    for (const [type, handler] of [['pointermove', move], ['pointerup', stop], ['pointercancel', stop]]) head.addEventListener(type, handler);
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close(); }
    event.stopPropagation(); // viewer shortcuts stay out of the table
  });

  const listeners = [subscribe('tech:changed', refresh), subscribe('layout:loaded', refresh)];

  function close() {
    listeners.forEach((off) => off());
    destroyTables();
    root.remove();
    open = null;
    if (returnFocus?.isConnected) returnFocus.focus();
  }

  document.body.append(root);
  return {
    handle: Object.freeze({ element: root, close }),
    show({ role, layer } = {}) {
      const name = layer ? String(layer).toUpperCase() : '';
      const wanted = name ? tech.get()?.layers.find((entry) => entry.name === name)?.role : role;
      const id = Object.keys(VIEWS).find((key) => key === wanted || VIEWS[key].roles.includes(wanted));
      if (id && !tabs) view = id;
      refresh();
      if (id) tabs?.select(id);
      if (name && layersOf(view).some((entry) => entry.name === name)) {
        chosen[view] = name; wholeClass = false;
        tables.get(view)?.locate(name);
        showEditor();
        (form.querySelector('.is-limit input') || form.querySelector('input'))?.focus();
      } else (tables.get(view) || head.querySelector('button')).focus();
    },
  };
}
