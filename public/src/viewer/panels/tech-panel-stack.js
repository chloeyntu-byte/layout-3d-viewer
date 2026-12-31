// Parts of the Technology window (tech-panel.js) beside the layer tables: how complete the data is for each plugin, the
// dielectrics and the substrate, what each drawn layer is, and resistivity over line width.
import { ROLES, missingWires } from '../../tech-stack.js';
import { el } from '../../kit/dom.js';

const rounded = (value) => (value == null ? null : Number(Number(value).toPrecision(4)));
const above = (value) => (value > 0 ? '' : 'Must be above 0');
const ORIGINS = { user: ['yours', 'info', 'Your value'], profile: ['profile', 'neutral', 'From the layer profile'], default: ['default', 'warn', 'Generic value, not your process'] };
const origin = (kit, source) => { const [text, kind, title] = ORIGINS[source] || ORIGINS.default; const node = kit.badge(text, { kind, title }); node.dataset.source = source; return node; };

// Data that takes work in a plugin's backend to follow, by view: [name in the manifest's `technology`, words, the plugins it
// matters to]. Said where it is edited as long as an installed one of them does not list it.
const FOLLOWED = Object.freeze({
  dielectric: [['dielectrics', 'The dielectric constants and the substrate', ['rcprobe']]],
  layers: [['roles', 'Layer roles, and layers counted as another one,', ['rcprobe', 'iprobe']]],
  cut: [['connections', 'The connected layers (From, To)', ['rcprobe', 'iprobe']]],
  metal: [['widths', 'Changes of the sheet resistance over line width', ['rcprobe', 'iprobe']]],
});
export function unusedNote(kit, view) {
  const installed = globalThis.VL3D?.plugins.list() || [];
  const lines = (FOLLOWED[view] || []).map(([name, what, ids]) => [what, installed.filter((plugin) => ids.includes(plugin.id) && plugin.enabled && !plugin.technology?.includes(name)).map((plugin) => plugin.name)]).filter(([, plugins]) => plugins.length);
  if (!lines.length) return null;
  const note = el('p', 'tech-unused');
  note.append(kit.badge('not used yet', { kind: 'warn' }), ` ${lines.map(([what, plugins]) => `${what} are not yet used by ${plugins.join(' and ')}.`).join(' ')} They are kept and exported.`);
  return note;
}

// ---- completeness ---------------------------------------------------------------------------------------------
/** One button per plugin; an opened one lists what its results rest on and leads to the missing values. */
export function createCompleteness(kit, { go, importProfile, draw }) {
  const element = el('div', 'tech-complete');
  const bar = el('div', 'tech-complete-bar');
  const heights = el('p', 'tech-heights');
  const list = el('div', 'tech-complete-list');
  list.id = 'techCompleteList';
  const undrawn = el('p', 'tech-heights tech-undrawn', el('span', '', 'The 3D view shows the layers at other heights than these.'));
  undrawn.append(kit.button('Draw at these heights', { title: 'Draws the layout again; the analysis uses these values already', onClick: () => draw() }));
  undrawn.hidden = true;
  const names = el('form', 'tech-names');
  names.hidden = true;
  element.append(heights, undrawn, names, bar, list);

  // Which layer of the layout is which layer of the file.
  function askNames({ name: fileName, pairs, drawn: layers, done }) {
    const open = Object.keys(pairs).filter((item) => !pairs[item]);
    const grid = el('div', 'tech-names-grid');
    const selects = Object.keys(pairs).map((item) => {
      const select = el('select'); select.setAttribute('aria-label', `${item} of the file is`);
      select.append(new Option('not in this layout', ''));
      for (const layer of layers) if (!layer.sameAs) select.append(new Option(layer.name, layer.name.toUpperCase()));
      select.value = pairs[item];
      const line = el('label', pairs[item] ? '' : 'is-open', el('span', '', item)); line.append(select); grid.append(line);
      return [item, select];
    });
    const close = () => { names.hidden = true; names.replaceChildren(); };
    const buttons = el('div', 'tech-names-buttons');
    const take = kit.button('Import', { primary: true }); take.type = 'submit';
    buttons.append(take, kit.button('Cancel', { quiet: true, onClick: close }));
    names.replaceChildren(el('p', '', `${fileName} names ${open.length === 1 ? 'one layer' : `${open.length} layers`} this layout does not have under that name. Say which layer is which.`), grid, buttons);
    names.onsubmit = (event) => { event.preventDefault(); const chosen = Object.fromEntries(selects.map(([item, select]) => [item, select.value])); close(); done(chosen); };
    names.hidden = false;
    (selects.find(([, select]) => !select.value) || selects[0])[1].focus();
  }
  let chosen = '';
  let drawn = '';
  function update(plugins, table, isDrawn = undrawn.hidden) {
    undrawn.hidden = isDrawn;
    const metals = table.layers.filter((layer) => layer.role === 'metal' && !layer.sameAs);
    const guessed = metals.filter((layer) => layer.sources.thicknessUm === 'assumed').length;
    const signature = JSON.stringify([plugins, chosen, table.problems, guessed]);
    element.hidden = false;
    if (signature === drawn) return;
    drawn = signature;
    const focused = bar.contains(document.activeElement) ? document.activeElement.dataset.plugin : null;
    heights.hidden = !guessed;
    heights.replaceChildren(el('strong', '', `${guessed === metals.length ? 'All' : `${guessed} of ${metals.length}`} metal thicknesses are placeholders. `),
      el('span', '', 'Type the real ones below or import a layer profile. The analysis uses them at once, the 3D view when you close this window.'),
      kit.button('Import profile…', { icon: 'folder', title: 'A layer profile or an exported technology file (JSON)', onClick: importProfile }));
    const installed = new Set((globalThis.VL3D?.plugins.list() || []).filter((plugin) => plugin.enabled && !plugin.builtin).map((plugin) => plugin.id));
    // What an absent plugin would need is of no interest; without any, all three are shown.
    if (plugins.some((entry) => installed.has(entry.plugin.toLowerCase()))) plugins = plugins.filter((entry) => installed.has(entry.plugin.toLowerCase()));
    const incomplete = plugins.some((entry) => !entry.complete);
    bar.replaceChildren(el('span', 'tech-complete-title', incomplete ? 'Results rest on placeholders:' : 'All values are given:'), ...plugins.map((entry) => {
      const missing = entry.results.filter((item) => !item.complete);
      const button = kit.button(entry.plugin, { quiet: true, title: missing.length ? `${entry.plugin}: ${missing.map((item) => item.result).join(', ')} rest on placeholders. Show what is missing` : `${entry.plugin} has all it needs`, onClick: () => { chosen = chosen === entry.plugin ? '' : entry.plugin; drawn = ''; update(plugins, table); } });
      button.dataset.plugin = entry.plugin;
      button.setAttribute('aria-expanded', String(chosen === entry.plugin));
      button.setAttribute('aria-controls', list.id);
      button.append(kit.badge(missing.length ? missing.map((item) => item.result).join(', ') : 'complete', { kind: missing.length ? 'warn' : 'ok' }));
      // Few gaps are named at once; the list has all of them.
      const names = missingWires(entry);
      if (names.length && names.length <= 3) button.append(el('span', 'tech-complete-names', names.join(', ')));
      return button;
    }));
    if (table.problems.length) {
      const button = kit.button(`${table.problems.length} to check`, { quiet: true, title: 'Entries that do not fit together', onClick: () => { chosen = chosen === '!' ? '' : '!'; drawn = ''; update(plugins, table); } });
      button.classList.add('tech-problems');
      button.dataset.plugin = '!';
      button.setAttribute('aria-expanded', String(chosen === '!'));
      button.setAttribute('aria-controls', list.id);
      bar.append(button);
    }
    const entry = plugins.find((item) => item.plugin === chosen);
    const problems = chosen === '!' ? table.problems : [];
    list.hidden = !entry && !problems.length;
    list.replaceChildren(...problems.map((problem) => { const line = el('p', 'tech-problem'); line.append(kit.badge('check', { kind: 'error' }), ` ${problem.message}`); return line; }));
    if (entry) {
      const rows = entry.results.flatMap((item) => item.checks.map((check, k) => {
        const row = el('div', 'tech-check');
        const ok = !check.layers.length;
        const names = check.layers.filter(Boolean);
        row.append(el('strong', '', k ? '' : item.result), el('span', '', check.what), kit.badge(ok ? 'given' : check.given ? `${check.given} of ${check.total}` : 'missing', { kind: ok ? 'ok' : 'warn' }),
          el('span', 'tech-check-names', names.length ? `${names.slice(0, 6).join(', ')}${names.length > 6 ? ` and ${names.length - 6} more` : ''}` : ''));
        if (!ok) row.append(kit.button('Fill in', { title: `Go to ${check.what.toLowerCase()}`, onClick: () => { chosen = ''; drawn = ''; update(plugins, table); go(check.view, names[0]); } }));
        return row;
      }));
      list.append(...rows, el('p', 'tech-complete-note', entry.complete ? `The results of ${entry.plugin} rest on values from your profile or from you.` : `Fill these in and the results of ${entry.plugin} rest on your process instead of placeholders.`));
    }
    if (focused) bar.querySelector(`[data-plugin="${focused}"]`)?.focus();
  }
  return { element, update, askNames };
}

// ---- dielectrics and substrate -----------------------------------------------------------------------------------
export function createDielectricsView(kit, tech, { commit }) {
  let root = null;
  let drawn = '';
  const slabsNow = () => tech.get().dielectrics.map(({ name, zBottomUm, zTopUm, epsilonR, assumed }) => ({ name, zBottomUm, zTopUm, epsilonR, ...(assumed ? { assumed } : {}) }));
  const store = (slabs, text) => commit(() => tech.set({ dielectrics: slabs }), text);
  // A slab that grows moves those above it.
  function resize(index, thickness) {
    const slabs = slabsNow();
    const change = thickness - (slabs[index].zTopUm - slabs[index].zBottomUm);
    slabs.forEach((slab, k) => { if (k > index) slab.zBottomUm += change; if (k >= index) slab.zTopUm += change; });
    store(slabs, `${slabs[index].name || 'Dielectric'}: ${thickness} µm thick; those above moved along`);
  }

  function render() {
    const table = tech.get();
    const user = table.dielectricsSource === 'user';
    const head = el('div', 'tech-stack-bar');
    head.append(el('span', 'tech-stack-text', table.dielectrics.length ? 'From the top down. Capacitance rests on these.' : 'No dielectrics are given: the same constant counts everywhere below.'),
      kit.button(table.dielectrics.length ? 'One per layer and gap' : 'Make one per layer and gap', { title: 'Begin again from the layers, with the constant used elsewhere: one dielectric beside each wire, one in each gap', onClick: () => store(tech.suggestDielectrics(), 'One dielectric beside each wire and one in each gap') }),
      kit.button('Add on top', { onClick: () => { const slabs = slabsNow(); const from = slabs.at(-1)?.zTopUm ?? table.substrate.zTopUm; store([...slabs, { name: `Dielectric ${slabs.length + 1}`, zBottomUm: from, zTopUm: from + 1, epsilonR: table.defaultEpsilonR }], 'Dielectric added on top'); } }));
    if (table.dielectrics.some((slab) => slab.assumed)) head.append(kit.button('Confirm constants', { title: 'The constants marked as default are right: take them as yours', onClick: () => store(slabsNow().map(({ assumed, ...slab }) => slab), 'Dielectric constants confirmed') }));
    if (user) head.append(kit.button('Undo all', { quiet: true, title: 'Back to the dielectrics of the profile, or none', onClick: () => commit(() => tech.set({ dielectrics: null }), 'Dielectrics back to the profile') }));
    const grid = el('div', 'tech-slabs');
    grid.setAttribute('role', 'table');
    grid.setAttribute('aria-label', 'Dielectrics, top first');
    if (table.dielectrics.length) {
      const titles = el('div', 'tech-slab is-head'); titles.setAttribute('role', 'row');
      for (const text of ['Name', 'From – to, µm', 'Thickness', 'εr', '', '']) { const cell = el('span', '', text); cell.setAttribute('role', 'columnheader'); titles.append(cell); }
      grid.append(titles);
    }
    table.dielectrics.map((slab, index) => ({ slab, index })).reverse().forEach(({ slab, index }) => {
      const row = el('div', 'tech-slab'); row.setAttribute('role', 'row'); row.dataset.slab = String(index);
      const title = slab.name || `Dielectric ${index + 1}`;
      const name = el('input', 'vl3d-kit-text'); Object.assign(name, { type: 'text', value: title }); name.setAttribute('aria-label', `Name of dielectric ${index + 1}`);
      name.addEventListener('change', () => { const slabs = slabsNow(); slabs[index].name = name.value.trim(); store(slabs, 'Name changed'); });
      const cell = (node) => { const box = el('span', '', node); box.setAttribute('role', 'cell'); row.append(box); return box; };
      cell(name);
      cell(`${rounded(slab.zBottomUm)} – ${rounded(slab.zTopUm)}`);
      kit.numberInput(cell(''), { value: rounded(slab.zTopUm - slab.zBottomUm), unit: 'µm', label: `Thickness of ${title}`, step: 0.1, validate: above, onChange: (value) => resize(index, value) });
      kit.numberInput(cell(''), { value: slab.epsilonR, label: `Dielectric constant of ${title}`, step: 0.1, validate: above, retype: () => slab.assumed === true, onChange: (value) => { const slabs = slabsNow(); slabs[index].epsilonR = value; delete slabs[index].assumed; store(slabs, `${title}: εr set to ${value}`); } });
      cell(origin(kit, slab.assumed ? 'default' : table.dielectricsSource));
      cell(kit.button('Remove', { icon: 'close', iconOnly: true, quiet: true, title: `Remove ${title}`, onClick: () => { const slabs = slabsNow(); slabs.splice(index, 1); store(slabs, `${title} removed`); } }));
      grid.append(row);
    });

    const more = el('div', 'tech-fields tech-ground');
    const field = (title, help, source, build, undo) => {
      const box = el('div', 'tech-field'); box.title = help;
      const caption = el('div', 'tech-field-head', el('span', '', title));
      const badge = el('span', 'tech-origin'); if (source) badge.append(origin(kit, source));
      if (source === 'user') badge.append(kit.button('Undo', { quiet: true, title: `Back to the profile or default ${title.toLowerCase()}`, onClick: undo }));
      caption.append(badge); box.append(caption); build(box); more.append(box);
    };
    const { substrate, substrateSources, epsilonSources } = table;
    const number = (title, help, source, value, unit, patch, options = {}) => field(title, help, source, (box) => kit.numberInput(box, { value, unit, label: title, required: false, placeholder: options.placeholder, validate: options.any ? undefined : above,
      onChange: (next) => commit(() => tech.set(patch(next)), next == null ? `${title}: back to the profile or default` : `${title} set to ${next}${unit ? ` ${unit}` : ''}`) }), () => commit(() => tech.set(patch(null)), `${title}: back to the profile or default`));
    number('εr elsewhere', 'Where no dielectric is given', epsilonSources.defaultEpsilonR, table.defaultEpsilonR, '', (value) => ({ defaultEpsilonR: value }));
    number('εr above the stack', 'Above the highest dielectric. Empty: air', epsilonSources.backgroundEpsilonR, table.backgroundEpsilonR, '', (value) => ({ backgroundEpsilonR: value }), { placeholder: 'air' });
    number('Substrate top', 'Height of the substrate surface in the stack', substrateSources.zTopUm, substrate.zTopUm, 'µm', (value) => ({ substrate: { zTopUm: value } }), { any: true });
    number('Substrate resistivity', 'Of the silicon below', substrateSources.resistivityOhmCm, substrate.resistivityOhmCm ?? null, 'Ω·cm', (value) => ({ substrate: { resistivityOhmCm: value } }), { placeholder: 'none' });
    number('Substrate εr', 'Of the silicon below: about 11.9', substrateSources.epsilonR, substrate.epsilonR ?? null, '', (value) => ({ substrate: { epsilonR: value } }), { placeholder: 'none' });
    field('Substrate is', 'Capacitance to the substrate counts as capacitance to ground, or to a node of its own', substrateSources.grounded, (box) => {
      const select = el('select'); select.setAttribute('aria-label', 'Substrate is');
      select.append(new Option('Ground', 'true'), new Option('A node of its own', 'false'));
      select.value = String(substrate.grounded !== false);
      select.addEventListener('change', () => commit(() => tech.set({ substrate: { grounded: select.value === 'true' ? null : false } }), 'Substrate changed'));
      box.append(select);
    }, () => commit(() => tech.set({ substrate: { grounded: null } }), 'Substrate counts as ground'));
    const unused = unusedNote(kit, 'dielectric');
    root.replaceChildren(head, ...(unused ? [unused] : []), grid, more);
  }
  function update() {
    if (!root) return;
    const table = tech.get();
    const now = JSON.stringify([table.dielectrics, table.dielectricsSource, table.defaultEpsilonR, table.backgroundEpsilonR, table.epsilonSources, table.substrate, table.substrateSources]);
    if (now === drawn) return;
    drawn = now;
    const label = root.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
    const { scrollTop } = root;
    render();
    root.scrollTop = scrollTop;
    if (label) [...root.querySelectorAll('[aria-label]')].find((node) => node.getAttribute('aria-label') === label)?.focus();
  }
  return { mount(panel) { root = el('div', 'tech-stack-view'); panel.append(root); drawn = ''; update(); }, update };
}

// ---- what the drawn layers are ---------------------------------------------------------------------------------------
export function createLayersView(kit, tech, { commit, saveProfile }) {
  let root = null;
  let rows = null;
  let drawn = '';
  let filter = '';
  const drawnLayers = () => globalThis.VL3D?.layout.data()?.layers || [];
  const upper = (name) => String(name).toUpperCase();

  function render() {
    const table = tech.get();
    const known = table.layers.some((layer) => layer.role === 'metal');
    const head = el('div', 'tech-stack-bar');
    const find = el('input', 'vl3d-kit-text tech-layer-find');
    Object.assign(find, { type: 'search', placeholder: 'Find layer', value: filter }); find.setAttribute('aria-label', 'Find layer');
    find.addEventListener('input', () => { filter = find.value; applyFilter(); });
    head.append(el('span', 'tech-stack-text', known ? 'What each layer of the drawing is. Values follow in the other tabs.'
      : 'No layer is known as a conductor. 1. Say what each layer is. 2. Metals: thickness and gap, from the lowest up. 3. Vias: the layers they connect. 4. Dielectrics.'), find,
    kit.button('Save as layer profile', { icon: 'download', title: 'Roles, heights and values as a layer profile (JSON): opened with it, layouts of this technology are drawn at these heights, too', onClick: saveProfile }));
    const grid = el('div', 'tech-slabs tech-layers');
    grid.setAttribute('role', 'table'); grid.setAttribute('aria-label', 'Layers of the drawing');
    const titles = el('div', 'tech-slab is-head'); titles.setAttribute('role', 'row');
    for (const text of ['Layer', 'Number', 'Shapes', 'Is', 'Counts as', '']) { const cell = el('span', '', text); cell.setAttribute('role', 'columnheader'); titles.append(cell); }
    grid.append(titles);
    const drawings = new Map(drawnLayers().map((layer) => [upper(layer.name), layer]));
    const main = table.layers.filter((layer) => !layer.sameAs && ['metal', 'via', 'contact', 'poly', 'active'].includes(layer.role));
    rows = table.layers.map((layer) => {
      const drawing = drawings.get(upper(layer.name)) || {};
      const row = el('div', 'tech-slab'); row.setAttribute('role', 'row'); row.dataset.layer = layer.name;
      const cell = (node, className) => { const box = el('span', className || '', node); box.setAttribute('role', 'cell'); row.append(box); return box; };
      cell(layer.name, 'tech-layer-name').title = layer.name;
      cell(drawing.layerNumber != null ? `${drawing.layerNumber}/${drawing.datatype ?? 0}` : '—', 'is-number');
      cell(drawing.shapeCount != null ? drawing.shapeCount.toLocaleString('en-US') : '—', 'is-number');
      const role = el('select'); role.setAttribute('aria-label', `${layer.name} is`);
      if (!ROLES[layer.role]) role.append(new Option('not known', ''));
      for (const [value, title] of Object.entries(ROLES)) role.append(new Option(title, value));
      role.value = ROLES[layer.role] ? layer.role : '';
      role.disabled = Boolean(layer.sameAs);
      role.addEventListener('change', () => commit(() => tech.set({ layers: { [layer.name]: { role: role.value } } }), `${layer.name} is ${ROLES[role.value].toLowerCase()} now`));
      cell(role);
      const same = el('select'); same.setAttribute('aria-label', `${layer.name} counts as`);
      same.append(new Option('itself', ''));
      for (const other of main) if (other.name !== layer.name) same.append(new Option(other.name, other.name));
      same.value = layer.sameAs || '';
      same.title = 'The same layer of the process under another number, for example a second purpose';
      same.addEventListener('change', () => commit(() => tech.set({ layers: { [layer.name]: { sameAs: same.value || null } } }), same.value ? `${layer.name} counts as ${same.value}` : `${layer.name} counts for itself`));
      cell(same);
      const mine = cell('', 'tech-origin');
      if (layer.sources.role === 'user' || layer.sameAs) mine.append(origin(kit, 'user'), kit.button('Undo', { quiet: true, title: `Back to what the layout says about ${layer.name}`, onClick: () => commit(() => tech.set({ layers: { [layer.name]: { role: null, sameAs: null } } }), `${layer.name}: back to the layout`) }));
      return row;
    });
    grid.append(...rows);
    const unused = unusedNote(kit, 'layers');
    root.replaceChildren(head, ...(unused ? [unused] : []), grid);
    applyFilter();
  }
  function applyFilter() { const wanted = filter.trim().toUpperCase(); for (const row of rows || []) row.hidden = Boolean(wanted) && !upper(row.dataset.layer).includes(wanted); }
  function update() {
    if (!root) return;
    const now = JSON.stringify(tech.get().layers.map((layer) => [layer.name, layer.role, layer.sameAs, layer.sources.role]));
    if (now === drawn) return;
    drawn = now;
    const label = root.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') : null;
    const { scrollTop } = root;
    render();
    root.scrollTop = scrollTop;
    if (label) [...root.querySelectorAll('[aria-label]')].find((node) => node.getAttribute('aria-label') === label)?.focus();
  }
  return { mount(panel) { root = el('div', 'tech-stack-view'); panel.append(root); drawn = ''; update(); }, update };
}

// ---- resistivity over line width ------------------------------------------------------------------------------------------
/** Sheet resistance of narrow lines of one layer: a small table, kept as resistivity. */
export function createWidthTable(kit, tech, { commit, name }) {
  const element = el('details', 'tech-widths');
  const summary = el('summary');
  const body = el('div', 'tech-width-rows');
  element.append(summary, body);
  let drawn = '';
  const layerNow = () => tech.get()?.layers.find((layer) => layer.name === name);
  function update() {
    const layer = layerNow();
    if (!layer) return;
    const list = layer.rhoVsWidth || [];
    const thickness = layer.thicknessUm;
    const now = JSON.stringify([list, thickness, layer.sources.rhoVsWidth]);
    if (now === drawn) return;
    drawn = now;
    const save = (next, text) => commit(() => tech.set({ layers: { [name]: { rhoVsWidth: next.length ? next : null } } }), text);
    summary.replaceChildren('Sheet resistance over line width ', ...(list.length ? [origin(kit, layer.sources.rhoVsWidth === 'derived' ? 'user' : layer.sources.rhoVsWidth)] : [el('span', 'tech-width-none', 'none: the same for every width')]));
    body.replaceChildren(...list.map(([width, rho], index) => {
      const row = el('div', 'tech-width-row');
      kit.numberInput(row, { value: width, unit: 'µm', label: `${name} line width ${index + 1}`, validate: above, onChange: (value) => save(list.map((pair, k) => (k === index ? [value, pair[1]] : pair)), `${name}: line width changed`) });
      kit.numberInput(row, { value: rounded(rho / thickness * 1e3), unit: 'mΩ/□', label: `${name} sheet resistance at ${width} µm`, validate: above, onChange: (value) => save(list.map((pair, k) => (k === index ? [pair[0], value * 1e-3 * thickness] : pair)), `${name}: ${value} mΩ/□ at ${width} µm`) });
      row.append(kit.button('Remove', { icon: 'close', iconOnly: true, quiet: true, title: `Remove the value at ${width} µm`, onClick: () => save(list.filter((pair, k) => k !== index), `${name}: value removed`) }));
      return row;
    }), kit.button(list.length ? 'Add a width' : 'Add a table', { onClick: () => {
      const wide = layer.sheetResistanceOhmSq ? layer.sheetResistanceOhmSq * thickness : 0.02;
      save(list.length ? [...list, [list.at(-1)[0] * 2, list.at(-1)[1]]] : [[rounded(Math.max(0.05, thickness / 2)), wide * 1.3], [rounded(Math.max(0.05, thickness / 2) * 10), wide]], `${name}: values over line width; enter yours`);
      element.open = true;
    } }), ...(layer.sources.rhoVsWidth === 'user' ? [kit.button('Undo', { quiet: true, title: 'Back to the profile', onClick: () => save([], `${name}: line widths back to the profile`) })] : []));
  }
  update();
  return { element, update };
}
