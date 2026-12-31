// "Technology" window: the layer tables of api.tech (kit.table) with the origin of every value, an editor for the chosen
// layer or its whole class, and the views of tech-panel-stack.js: dielectrics, and what each drawn layer is. Not a modal: the 3D view stays usable, so a changed limit can be
// judged on the layout at once. Imported on first use.
import { createKit } from '../../kit/index.js';
import { el } from '../../kit/dom.js';
import { missingWires } from '../../tech-stack.js';
import { editsFromDocument, heldSheets, namesAreOpen } from '../../tech-model.js';
import { parseJson, saveJson } from './json-file.js';
import { createCompleteness, createDielectricsView, createLayersView, createWidthTable, unusedNote } from './tech-panel-stack.js';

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
const limit = (key, title, unit, help) => ({ key, title, unit, help, limit: true, scale: 1, width: title === 'Average' ? 118 : 106 });
const MATERIAL = { key: 'material', title: 'Material', width: 126, options: [['Cu', 'Copper'], ['Al', 'Aluminium'], ['Au', 'Gold'], ['W', 'Tungsten']] };
const SHEET = { key: 'sheetResistanceOhmSq', title: 'Sheet R', unit: 'mΩ/□', scale: 1e-3, width: 108 };
const THICKNESS = { key: 'thicknessUm', title: 'Thickness', short: 't', unit: 'µm', scale: 1, width: 116, thickness: true, help: 'thickness; sets sheet resistance, skin depth share and current density' };
const HEIGHT = { key: 'zBottomUm', title: 'Height', unit: 'µm', scale: 1, width: 108, any: true, single: true, thickness: true, help: 'height of the bottom face in the stack' };
const GAP = { key: 'gapBelowUm', title: 'Gap below', unit: 'µm', scale: 1, any: true, thickness: true, editorOnly: true, help: 'dielectric down to the next wire or the substrate' };
const MOVE = { key: 'moveAbove', title: 'Layers above', editorOnly: true, plain: true, options: [[false, 'Stay where they are'], [true, 'Move along']], help: 'What happens to the layers above when the thickness, height or gap of this one changes. Only for a layer that has a height already: giving it one moves nothing else' };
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
    title: 'Metals', roles: ['metal'], groupTitle: 'Thickness and material', widths: true,
    fields: [
      THICKNESS, HEIGHT, GAP, MOVE, MATERIAL,
      { key: 'thickClass', title: 'Class', options: [['thick', 'Thick'], ['thin', 'Thin']], editorOnly: true },
      { key: 'conductivitySPerM', title: 'Conductivity', short: 'σ', unit: 'MS/m', scale: 1e6, width: 100, help: 'conductivity' },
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
      { key: 'lowerLayer', title: 'From', width: 104, layers: true, help: 'the layer it stands on' },
      { key: 'upperLayer', title: 'To', width: 104, layers: true, help: 'the layer above it' },
      { key: 'cutSizeUm', title: 'Cut size', unit: 'µm', width: 142, pair: true },
      { ...THICKNESS, title: 'Height', short: 'Height', help: 'from the metal below to the metal above' },
      { ...MATERIAL, title: 'Fill' },
      { key: 'resistancePerCutOhm', title: 'R per cut', unit: 'Ω', scale: 1, width: 124 },
      limit('iAvgMaPerCut', 'Average', 'mA', 'average (DC) current limit of one cut'),
      limit('iRmsMaPerCut', 'RMS', 'mA', 'RMS current limit of one cut'),
      limit('iPeakMaPerCut', 'Peak', 'mA', 'peak current limit of one cut'),
    ],
    group: (layer) => (layer.role === 'via' ? 'Vias' : 'Contacts'),
  },
  poly: { title: 'Poly and diffusion', roles: ['poly', 'active'], fields: [THICKNESS, HEIGHT, GAP, MOVE, { ...SHEET, unit: 'Ω/□', scale: 1 }], group: (layer) => (layer.role === 'poly' ? 'Poly' : 'Diffusion') },
};

const GUESSED = new Set(['assumed', 'default']);
const JOIN = ' + '; // several layers of one end of a cut
const readValue = (layer, field) => (field.layers && layer[`${field.key}s`] ? layer[`${field.key}s`].join(JOIN) : field === MOVE ? layer.moveAbove === true : field.limit ? layer.limits[field.key] : layer[field.key]) ?? null;
const rounded = (value) => (value == null ? null : Number(Number(value).toPrecision(4)));
const shown = (value, field) => (Array.isArray(value) ? value.map(rounded).join(' × ') : field.options || field.layers ? (field.options?.find(([option]) => option === value)?.[1] ?? String(value)) : String(rounded(value / field.scale)));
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

export function openTechPanel(tech, subscribe, options = {}, closed = null) {
  if (!open) open = createPanel(tech, subscribe, closed);
  open.show(options);
  return open.handle;
}

function createPanel(tech, subscribe, closed) {
  const returnFocus = document.activeElement;
  let history = [];          // of the open technology
  let signature = '';        // the layers the tables were built for
  let technology = '';       // technology the history belongs to
  let tabs = null;
  let view = 'metal';
  const tables = new Map();  // view id -> kit table
  const chosen = {};         // view id -> layer name
  let wholeClass = false;
  let held = null; // heldSheets() of the last change of a thickness
  let editor = null;         // { key, update }
  let estimated = false;     // some limits are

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
  const assumptions = kit.button('Assumptions', { quiet: true, title: 'What the estimate starts from', onClick: () => { assumed.hidden = !assumed.hidden; assumptions.setAttribute('aria-expanded', String(!assumed.hidden)); } });
  assumed.id = 'techAssumptions'; assumed.hidden = true;
  assumptions.setAttribute('aria-expanded', 'false'); assumptions.setAttribute('aria-controls', assumed.id);
  notice.append(noticeText, assumptions, assumed);
  const assumptionInputs = ASSUMPTIONS.map(([key, name, unit, help, step]) => {
    const box = el('label', 'tech-assumption', el('span', '', name));
    box.title = help;
    const input = kit.numberInput(box, { value: null, unit, label: name, step, required: false, validate: aboveZero,
      onChange: (value) => commit(() => tech.set({ assumptions: { [key]: value } }), value == null ? `${name} back to its default` : `${name} set to ${value} ${unit}: estimated limits follow`) });
    assumed.append(box);
    return { key, box, input };
  });
  const go = (id, layer) => { tabs?.select(id); if (layer && VIEWS[id]) { chosen[id] = layer; wholeClass = false; tables.get(id)?.locate(layer); showEditor(); } };
  const summary = createCompleteness(kit, { go, importProfile: () => chooseFile(), draw: () => tech.draw() });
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
  root.append(head, summary.element, notice, body, form, foot);

  function aboveZero(value) { return value > 0 ? '' : 'Must be above 0'; }
  const special = { dielectric: createDielectricsView(kit, tech, { commit }), layers: createLayersView(kit, tech, { commit, saveProfile }) };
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

  const layersOf = (id) => tech.get().layers.filter((layer) => VIEWS[id]?.roles.includes(layer.role) && !layer.sameAs).sort((a, b) => b.zTopUm - a.zTopUm);

  // ---- tables -------------------------------------------------------------------------------------------
  function cell(row, field) {
    const value = readValue(row.layer, field);
    if (value == null) return el('span', 'vl3d-kit-na', '—');
    const node = el('span', 'tech-cell', el('span', 'vl3d-kit-num', shown(value, field)));
    node.append(originBadge(row.layer.sources[field.key], field));
    return node;
  }

  const rowsOf = (id) => layersOf(id).map((layer) => ({ name: layer.name, group: VIEWS[id].group(layer), layer,
    ...Object.fromEntries(VIEWS[id].fields.map((field) => { const value = readValue(layer, field); return [field.key, Array.isArray(value) ? value[0] * value[1] : value]; })) }));

  function buildTable(id, container) {
    const spec = VIEWS[id];
    const table = kit.table(container, {
      id: `technology-${id}`, label: `${spec.title} of the technology`, noun: 'layer', rowKey: 'name', search: false, exports: false, columnMenu: false,
      groupings: id === 'metal' || id === 'cut' ? [['group', spec.groupTitle]] : [], groupBy: id === 'metal' ? 'group' : '',
      columns: [{ key: 'name', title: 'Layer', width: 92, grow: true, fixed: true },
        ...spec.fields.filter((field) => !field.editorOnly).map((field) => ({
          key: field.key, title: field.unit ? `${field.short || field.title}, ${field.unit}` : field.title, width: field.width, align: 'left', numeric: !field.options && !field.layers, help: field.help,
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
    const all = tech.get() && VIEWS[view] ? layersOf(view) : [];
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
    const setValue = (field, value) => {
      const former = field === THICKNESS ? layers() : [];
      commit(() => tech.set({ layers: Object.fromEntries(names.map((name) => [name, field.limit ? { limits: { [field.key]: value } } : field.layers && value?.includes(JOIN) ? { [`${field.key}s`]: value.split(JOIN) } : { [field.key]: value }])) }),
        value == null ? `${label}: ${field.title} back to profile or default` : `${label}: ${field.title} set to ${shown(value, field)}${field.unit ? ` ${field.unit}` : ''}`);
      if (field !== THICKNESS) return;
      held = heldSheets(former, layers());
      editor.update();
    };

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
        if (field.help) box.title = field.help;
        const options = field.options || (field.layers ? tech.get().layers.filter((layer) => ['metal', 'poly', 'active'].includes(layer.role) && !layer.sameAs)
          .map((layer) => [layer.name, layer.name]) : null);
        // A contact usually lands on poly and on diffusion: offered together.
        const under = field.key === 'lowerLayer' && layers().every((layer) => layer.role === 'contact') ? tech.get().layers.filter((layer) => ['poly', 'active'].includes(layer.role) && !layer.sameAs).map((layer) => layer.name) : [];
        if (under.length > 1) options.push([under.join(JOIN), under.join(JOIN)]);
        if (options) {
          control = el('select');
          control.setAttribute('aria-label', `${label} ${field.title}`);
          for (const [value, text] of [['', field.layers ? 'choose' : 'mixed'], ...options]) control.append(new Option(text, value));
          control.addEventListener('change', () => { const found = options.find(([value]) => String(value) === control.value); if (found) setValue(field, field.key === 'moveAbove' && !found[0] ? null : found[0]); });
          box.append(control);
        } else if (field.pair) {
          control = el('input', 'vl3d-kit-text');
          Object.assign(control, { type: 'text', inputMode: 'decimal', placeholder: 'width × height' });
          control.setAttribute('aria-label', `${label} ${field.title} (${field.unit})`);
          control.addEventListener('change', () => {
            const sides = control.value.split(/[x×*,;]|\s+/).map((part) => part.trim()).filter(Boolean).map(Number);
            if (!sides.length) setValue(field, null);
            else setValue(field, sides.length === 1 ? [sides[0], sides[0]] : sides);
          });
          control.addEventListener('keydown', (event) => { if (event.key === 'Enter') control.blur(); });
          box.append(control);
        } else {
          control = kit.numberInput(box, { value: null, unit: field.unit, label: `${label} ${field.title}`, required: false, validate: field.any ? undefined : aboveZero, retype: () => layers().some((layer) => GUESSED.has(layer.sources[field.key])),
            onChange: (value) => setValue(field, value == null ? null : value * field.scale) });
        }
        holder.append(box);
        updates.push(() => {
          const now = layers();
          const values = now.map((layer) => readValue(layer, field));
          const equal = same(values);
          if (field === MOVE) control.disabled = now.every((layer) => layer.sources.zBottomUm === 'assumed');
          if (field.layers && equal && values[0] && !options.some(([value]) => value === values[0])) { options.push([values[0], values[0]]); control.append(new Option(values[0], values[0])); }
          if (options) { control.value = equal ? String(values[0] ?? '') : ''; control.options[0].hidden = equal && values[0] != null; }
          else if (field.pair) { const text = equal && values[0] ? shown(values[0], field) : ''; if (document.activeElement !== control || control.value === box.dataset.shown) control.value = text; box.dataset.shown = text; }
          else {
            // A number being typed stays when something else refreshes the window (a reloaded layout file).
            const next = equal && values[0] != null ? rounded(values[0] / field.scale) : null;
            const typing = document.activeElement === control.input && control.input.value !== box.dataset.shown;
            if (!typing || next !== control.value) control.set(next);
            if (!typing) box.dataset.shown = control.input.value;
            control.input.placeholder = equal ? 'none' : 'mixed';
          }
          const sources = field.plain ? [] : [...new Set(now.map((layer) => layer.sources[field.key]).filter(Boolean))];
          const hadFocus = origin.contains(document.activeElement);
          origin.replaceChildren(...sources.map((source) => originBadge(source, field)));
          if (sources.includes('user')) {
            const revert = kit.button('Undo', { quiet: true, title: `Back to the profile or default ${field.title.toLowerCase()}`, onClick: () => setValue(field, null) });
            origin.append(revert);
          } else if (sources.some((source) => GUESSED.has(source)) && now.every((layer) => readValue(layer, field) != null)) {
            origin.append(kit.button('Confirm', { quiet: true, title: `The ${field.title.toLowerCase()} is right: take it as yours`, onClick: () => {
              const patch = Object.fromEntries(layers().map((layer) => [layer.name, field.limit ? { limits: { [field.key]: readValue(layer, field) } } : { [field.key]: readValue(layer, field) }]));
              commit(() => tech.set({ layers: patch }), `${label}: ${field.title.toLowerCase()} confirmed`);
            } }));
          }
          if (hadFocus) (control.input || control).focus();
        });
      }
      return holder;
    };
    const editable = spec.fields.filter((field) => !(field.single && names.length > 1));
    const limits = editable.filter((field) => field.limit);
    if (limits.length) form.append(grid(limits, 'is-limits'));
    form.append(grid(editable.filter((field) => !field.limit), ''));
    if (spec.widths && names.length === 1) {
      const widths = createWidthTable(kit, tech, { commit, name: names[0] });
      form.append(widths.element);
      updates.push(widths.update);
    }
    // A sheet resistance that was given stays when the thickness changes: said, with the other choice beside it.
    const follow = el('p', 'tech-follow');
    form.append(follow);
    updates.push(() => {
      const now = layers();
      const mine = (held || []).filter((entry) => now.some((layer) => layer.name === entry.name && layer.sheetResistanceOhmSq === entry.sheet && layer.thicknessUm === entry.thickness));
      follow.hidden = !mine.length;
      follow.replaceChildren();
      if (!mine.length) return;
      const what = (value) => `${shown(value, SHEET)} ${SHEET.unit}`;
      follow.append(`Sheet R ${mine.length === 1 ? `stays at ${what(mine[0].sheet)}, as it was given` : `of ${mine.length} layers stays as it was given`}: the new thickness changes C, not R. `,
        kit.button(mine.length === 1 ? `Scale to ${what(mine[0].scaled)}` : 'Scale with the thickness', { title: 'The same metal, thicker or thinner: sheet resistance times thickness stays', onClick: () => {
          commit(() => tech.set({ layers: Object.fromEntries(mine.map((entry) => [entry.name, { sheetResistanceOhmSq: entry.scaled }])) }), `${label}: Sheet R scaled with the thickness`);
        } }));
    });
    const unused = unusedNote(kit, view);
    if (unused) form.append(unused);
    editor = { key, update: () => updates.forEach((update) => update()) };
    if (focused) form.querySelector(`[data-field="${focused}"] :is(input, select)`)?.focus();
  }

  // ---- everything -------------------------------------------------------------------------------------------
  // Values from an earlier visit: said when the window opens, also those that no tab shows because the layer is not drawn here.
  function sayEdits() {
    const { layers = {}, dielectricBasis, ...rest } = tech.edits();
    void dielectricBasis;
    const own = Object.keys(layers).length; const others = Object.keys(rest).length;
    if (!tech.get() || !own && !others) return;
    const here = new Set(tech.get().layers.map((layer) => layer.name.toUpperCase()));
    const absent = Object.keys(layers).filter((name) => !here.has(name));
    say(`Your saved values are in effect: ${[own ? `${own} ${own === 1 ? 'layer' : 'layers'}` : '', others ? 'general values' : ''].filter(Boolean).join(' and ')}.${absent.length ? ` Not in this layout: ${absent.slice(0, 4).join(', ')}${absent.length > 4 ? ', …' : ''}.` : ''} “Reset all” drops them`);
  }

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
    if (!table?.layers.length) {
      destroyTables();
      signature = '';
      identity.textContent = ''; notice.hidden = true; summary.element.hidden = true; form.hidden = true;
      body.replaceChildren();
      kit.empty(body, { icon: 'cube', title: 'No layout', text: 'Open a layout to see its layers.' });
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
    identity.textContent = `${{ profile: 'Layer profile', layout: 'No layer profile, layout' }[kind] || 'No layer profile, library'} ${rest.join(':')}`;
    thresholdInput.set(table.thickThresholdUm);
    const automatic = table.thickThresholdSource === 'derived';
    threshold.title = automatic ? `Metals at least this thick are "Thick" unless you set their class. ${table.routingThicknessUm ? `Chosen from the layers: 2.5 × ${rounded(table.routingThicknessUm)} µm, the thinnest routing metals (at least 0.5, at most 2 µm).` : ''}`
      : 'Metals at least this thick are "Thick" unless you set their class. Your value; clear the box to go back to the automatic one.';
    thresholdNote.replaceChildren(automatic ? kit.badge('auto', { title: threshold.title }) : originBadge('user'));

    summary.update(tech.completeness(), table, tech.isDrawn());
    const limits = { profile: 0, user: 0, default: 0 };
    for (const layer of table.layers) for (const key of Object.keys(layer.limits)) limits[layer.sources[key]] += 1;
    notice.hidden = !limits.default || !['metal', 'cut'].includes(view);
    estimated = limits.default > 0;
    noticeText.replaceChildren(el('strong', '', `${limits.default} of ${limits.default + limits.user + limits.profile} current limits are estimated from material and self-heating. `),
      'They are not process rules.');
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
      // Nothing is known as a conductor yet: begin with what each layer is.
      if (!special[view] && !present.some(([id]) => id === view)) view = present[0]?.[0] || 'layers';
      tabs = kit.tabs(body, { label: 'Layers shown', active: view,
        tabs: [...present.map(([id, spec]) => ({ id, title: spec.title, render: (panel) => buildTable(id, panel) })),
          { id: 'dielectric', title: 'Dielectrics', render: (panel) => special.dielectric.mount(panel) }, { id: 'layers', title: 'Layer roles', render: (panel) => special.layers.mount(panel) }],
        onChange: (id) => { view = id; wholeClass = false; notice.hidden = !estimated || !['metal', 'cut'].includes(view); placeThreshold(); showEditor(); } });
      for (const [id] of present) tabs.setNote(id, String(layersOf(id).length));
      placeThreshold();
    } else {
      for (const other of Object.values(special)) other.update();
      for (const [id, tableView] of tables) { tableView.setRows(rowsOf(id)); if (chosen[id]) tableView.locate(chosen[id]); }
    }
    showEditor();
  }

  // The thick/thin threshold concerns metals only: it sits in the bar of their table.
  function placeThreshold() { if (view === 'metal') tables.get('metal')?.element.querySelector('.vl3d-kit-table-bar').append(threshold); }

  function saveProfile() {
    const profile = tech.exportProfile();
    say(`Saved ${saveJson(`${profile.id}-layer-profile`, profile)}. Give it as PDK profile when you open the file again: then the 3D view uses these heights, too`);
  }

  function exportFile() {
    const content = { note: 'VL3D technology table. "edits" are the values to import; "layers" is the resulting table, for reading. Limits with source "default" are estimated from material, thickness and the assumptions; they are not process rules.', ...tech.export() };
    say(`Saved ${saveJson(`technology-${content.technologyId}`, content)}`);
  }

  file.addEventListener('change', async () => {
    const chosenFile = file.files?.[0];
    if (!chosenFile) return;
    const text = await chosenFile.text();
    file.value = '';
    let document = null;
    say('');
    try {
      document = parseJson(text, chosenFile.name, 'E2026');
      const pairs = tech.match(document);
      const drawn = tech.get().layers;
      if (Object.keys(pairs).length && namesAreOpen(editsFromDocument(document, drawn), pairs, drawn)) {
        summary.askNames({ name: chosenFile.name, pairs, drawn, done: (names) => apply(document, chosenFile.name, names) });
        return;
      }
    } catch (error) { say(error.message, true); return; }
    apply(document, chosenFile.name);
  });
  function apply(document, fileName, names = null) {
    commit(() => tech.import(document, { names }), `Imported ${fileName}`);
    const table = tech.get();
    const given = Object.keys(tech.edits().layers || {});
    const here = given.filter((name) => table?.layers.some((layer) => layer.name.toUpperCase() === name)).length;
    if (status.classList.contains('is-error') || !given.length) return;
    // Which wires of the layout the file says nothing about: the results stay marked because of them.
    const open = missingWires(tech.completeness().find((entry) => entry.plugin === 'RCprobe'));
    say(`Imported ${fileName}: ${here} of its ${given.length} layers are in this layout${here && open.length ? `. Still placeholders: ${open.slice(0, 5).join(', ')}${open.length > 5 ? ` and ${open.length - 5} more` : ''}` : ''}`, !here);
  }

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
    closed?.();
  }

  // Drawing the window anew may leave the focus nowhere: Escape still means this window.
  const onEscape = (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || document.activeElement !== document.body || document.querySelector('dialog[open]')) return;
    event.preventDefault(); event.stopPropagation(); close();
  };
  document.addEventListener('keydown', onEscape, true);
  listeners.push(() => document.removeEventListener('keydown', onEscape, true));

  document.body.append(root);
  return {
    handle: Object.freeze({ element: root, close }),
    show({ role, layer } = {}) {
      const name = layer ? String(layer).toUpperCase() : '';
      const wanted = name ? tech.get()?.layers.find((entry) => entry.name === name)?.role : role;
      const id = special[wanted] ? wanted : Object.keys(VIEWS).find((key) => key === wanted || VIEWS[key].roles.includes(wanted));
      if (id && !tabs) view = id;
      refresh();
      sayEdits();
      if (id) tabs?.select(id);
      if (name && VIEWS[view] && layersOf(view).some((entry) => entry.name === name)) {
        chosen[view] = name; wholeClass = false;
        tables.get(view)?.locate(name);
        showEditor();
        (form.querySelector('.is-limit input') || form.querySelector('input'))?.focus();
      } else (tables.get(view) || head.querySelector('button')).focus();
    },
  };
}
