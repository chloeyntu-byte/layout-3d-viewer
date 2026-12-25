// Inspector section "Passives" (inductors and transformers) and the mark/unmark menu entries. Closed by
// default; while it is closed it holds no event listener and nothing is recognised. Built on the public
// api.passives and the UI kit.
import { createKit } from '../../kit/index.js';
import { el } from '../../kit/dom.js';
import { byId } from '../dom.js';
import { parseJson, saveJson } from './json-file.js';

const kit = createKit();
const viewerApi = () => globalThis.VL3D;
const KINDS = [['inductor', 'Inductor'], ['transformer', 'Transformer']];
const SOURCE = {
  user: ['yours', 'info', 'Marked by you'],
  device: ['device', 'neutral', 'The layout\'s device data says so'],
  name: ['name', 'neutral', 'Its instance, cell or layout name matches the word list'],
};
const ROW = 24; // of kit.table
const leafOf = (path) => path.slice(path.lastIndexOf('/') + 1);

function attempt(run) {
  try { return run(); } catch (error) { viewerApi().ui.toast(error.message, { kind: 'warn' }); return undefined; }
}

// Entries for a module's (or, at the top level, a net's) context menu. Name rules only: O(hierarchy depth).
export function passiveMenuItems(hierPath, netKey = '') {
  const api = viewerApi();
  if (!api?.layout.info()) return [];
  const root = api.layout.index()?.rootPath;
  const found = api.passives.moduleOf(hierPath || root);
  if (found) return [{ label: `Unmark ${leafOf(found.hierPath)} as ${found.kind}`, run: () => attempt(() => api.passives.remove(found.id)) }];
  if (hierPath && hierPath !== root) {
    return KINDS.map(([kind, title]) => ({ label: `Mark ${leafOf(hierPath)} as ${title.toLowerCase()}`, run: () => attempt(() => api.passives.add(hierPath, kind)) }));
  }
  if (!netKey) return [];
  return [{ label: 'Mark this net as inductor', run: () => attempt(() => markNets([netKey], 'inductor')) }];
}

function markNets(netKeys, kind) {
  const api = viewerApi();
  const byNet = api.layout.index()?.shapesByNet;
  const indices = netKeys.flatMap((key) => (byNet?.get(key) || []).map((shape) => shape.shapeIndex));
  api.passives.add(indices, kind, { label: `Net ${netKeys.map((key) => key.slice(key.lastIndexOf('::') + 2)).join(', ')}` });
}

// What "Mark selection" would mark: modules, else the traced shapes, else the selected nets.
function selectionTarget() {
  const api = viewerApi();
  const selection = api.selection.get();
  if (selection.instancePaths?.length) {
    const paths = [...selection.instancePaths];
    return { text: paths.length === 1 ? leafOf(paths[0]) : `${paths.length} modules`, mark: (kind) => paths.forEach((path) => api.passives.add(path, kind)) };
  }
  if (selection.tracedShapeIndices?.length) {
    const indices = selection.tracedShapeIndices;
    return { text: `traced conductor (${indices.length} shapes)`, mark: (kind) => api.passives.add(indices, kind, { label: 'Traced conductor' }) };
  }
  if (selection.netKeys?.length) {
    const keys = [...selection.netKeys];
    return { text: keys.length === 1 ? `net ${keys[0].slice(keys[0].lastIndexOf('::') + 2)}` : `${keys.length} nets`, mark: (kind) => markNets(keys, kind) };
  }
  return null;
}

function describe(passive) {
  if (!passive.windings.length) return 'No metal found in this module.';
  const parts = [];
  if (passive.windings.length > 1) parts.push(`${passive.windings.length} windings`);
  parts.push(`ports ${passive.windings.map((winding) => (winding.portsGuessed ? 'guessed at the ends' : winding.ports.map((port) => port.name).join('–'))).join(', ')}`);
  const taps = passive.windings.flatMap((winding) => winding.taps.map((tap) => tap.name));
  if (taps.length) parts.push(`tap ${taps.join(', ')}`);
  if (passive.shields.length) parts.push(`${passive.shields.length} other conductor${passive.shields.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function locate(passive) {
  const api = viewerApi();
  if (!passive.id.startsWith('shapes:')) api.selection.selectInstance(passive.hierPath);
  if (passive.bbox) api.camera.flyTo({ bbox: passive.bbox }, { padding: 0.6 });
}

export function bindPassivesPanel() {
  const details = byId('passivesPanel');
  const body = byId('passivesBody');
  const count = byId('passivesCount');
  if (!details || !body) return;
  let listeners = [];
  let controller = null;
  let parts = null;

  function setKind(passive, kind) {
    const onShapes = passive.id.startsWith('shapes:');
    attempt(() => viewerApi().passives.add(onShapes ? passive.shapeIndices : passive.id, kind, { label: passive.label }));
  }

  function build() {
    body.classList.add('vl3d-kit');
    const status = el('div', 'passives-status');
    const list = el('div', 'passives-table');
    const table = kit.table(list, {
      label: 'Inductors and transformers', noun: 'passive', rowKey: 'id', search: false, exports: false, columnMenu: false,
      columns: [
        { key: 'label', title: 'Name', width: 76, grow: true, note: (passive) => passive.hierPath },
        { key: 'kind', title: 'Kind', width: 100, format: (kind) => KINDS.find(([value]) => value === kind)[1] },
        { key: 'source', title: 'Found by', width: 76, note: (passive) => (passive.source === 'user' ? SOURCE.user[2] : `${SOURCE[passive.source][2]}: ${passive.matched}`),
          render: (passive) => kit.badge(SOURCE[passive.source][0], { kind: SOURCE[passive.source][1] }) },
      ],
      onSelect: (passive) => { showDetail(passive); locate(passive); },
    });
    const detail = el('div', 'passives-detail');
    const hidden = el('div', 'passives-hidden');

    const target = el('p', 'passives-target');
    const marks = KINDS.map(([kind, title]) => kit.button(title, { title: `Mark the selection as ${title.toLowerCase()}`, onClick: () => attempt(() => selectionTarget()?.mark(kind)) }));
    const mark = el('div', 'passives-actions');
    mark.append(target, ...marks);

    const file = el('input', 'visually-hidden');
    Object.assign(file, { type: 'file', accept: '.json,application/json', id: 'passivesImportFile', tabIndex: -1 });
    file.setAttribute('aria-label', 'Passives JSON file');
    file.addEventListener('change', async () => {
      const chosen = file.files?.[0];
      if (!chosen) return;
      const text = await chosen.text();
      file.value = '';
      attempt(() => {
        const { items, stale } = viewerApi().passives.import(parseJson(text, chosen.name, 'E2027'));
        viewerApi().ui.toast(`Imported ${items} mark${items === 1 ? '' : 's'}${stale ? `, ${stale} without effect on this layout` : ''}`, { kind: stale ? 'warn' : 'info' });
      });
    });
    const importButton = kit.button('Import…', { icon: 'folder', title: 'Replace your marks for this layout by those of a JSON file', onClick: () => file.click() });
    const exportButton = kit.button('Export', { icon: 'download', title: 'Save your marks and words as JSON', onClick: () => {
      const content = viewerApi().passives.export();
      viewerApi().ui.toast(`Saved ${saveJson(`passives-${content.layout}`, content)}`);
    } });
    const files = el('div', 'passives-actions');
    files.append(importButton, exportButton, file);

    const words = el('details', 'passives-words', el('summary', '', 'Names that count as passives'));
    const split = (text) => String(text || '').split(/[\s,;]+/).filter(Boolean);
    const form = kit.form(words, { fields: [
      { id: 'words', type: 'text', label: 'Words', help: 'A word matches a whole part of a name: ind matches IND_2, not INDEX. * and ? match anything.' },
      { id: 'exclude', type: 'text', label: 'Never', placeholder: '*_dummy', help: 'Names or patterns to leave out' },
      { id: 'transformer', type: 'text', label: 'Transformers', help: 'A match with one of these is a transformer' },
      { id: 'actions', type: 'buttons', buttons: [
        { label: 'Apply', title: 'Search again with these words', run: (values) => viewerApi().passives.setPatterns({ words: split(values.words), exclude: split(values.exclude), transformer: split(values.transformer) }) },
        { label: 'Use default words', quiet: true, title: 'Back to the profile\'s or the built-in words', run: () => viewerApi().passives.setPatterns(null) },
      ] },
    ] });
    body.replaceChildren(status, list, detail, hidden, mark, files, words);
    parts = { status, list, table, detail, hidden, target, marks, files: [importButton, exportButton], form, selected: null };
  }

  function showDetail(passive) {
    if (passive) parts.selected = passive.id; // kept while a reloaded layout is searched again
    parts.detail.replaceChildren();
    if (!passive) { parts.table.clearSelection(); return; }
    parts.detail.append(el('strong', '', passive.label), el('p', '', describe(passive)));
    kit.form(parts.detail, { fields: [{ id: 'kind', type: 'segmented', label: 'Kind', value: passive.kind, options: KINDS }], onChange: ({ kind }) => setKind(passive, kind) });
    const row = el('div', 'passives-actions');
    row.append(kit.button('Show', { icon: 'target', title: `Select and show ${passive.hierPath || passive.label}`, onClick: () => locate(passive) }),
      kit.button('Unmark', { title: 'Not a passive device', onClick: () => attempt(() => viewerApi().passives.remove(passive.id)) }));
    parts.detail.append(row);
  }

  function renderSelection() {
    const target = viewerApi().layout.info() ? selectionTarget() : null;
    parts.target.textContent = target ? `Mark ${target.text} as` : 'Select a module or net to mark it';
    for (const node of parts.marks) node.disabled = !target;
  }

  function renderWords() {
    const { words, exclude, transformer, source } = viewerApi().passives.patterns();
    parts.form.set({ words: words.join(' '), exclude: exclude.join(' '), transformer: transformer.join(' ') });
    parts.form.element.querySelector('.vl3d-kit-btn.is-quiet').disabled = source !== 'user';
  }

  function show(list) {
    count.textContent = list.length ? String(list.length) : '';
    parts.list.hidden = !list.length;
    parts.list.style.height = `${Math.min(300, 66 + ROW * Math.max(2, list.length))}px`;
    parts.table.setRows(list);
    showDetail(list.find((passive) => passive.id === parts.selected) || null);
  }

  async function refresh() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const api = viewerApi();
    renderSelection();
    parts.status.replaceChildren();
    const loaded = Boolean(api.layout.info());
    for (const node of parts.files) node.disabled = !loaded;
    if (!loaded) {
      show([]); parts.hidden.replaceChildren();
      kit.empty(parts.status, { title: 'No layout', text: 'Open a layout first.' });
      return;
    }
    const progress = kit.progress(parts.status, { label: 'Searching', value: 0 });
    let list;
    try {
      list = await api.passives.list({ signal, onProgress: ({ fraction }) => { if (!signal.aborted) progress.update({ value: fraction }); } });
    } catch (error) {
      if (!signal.aborted) { parts.status.replaceChildren(); kit.empty(parts.status, { title: 'Search failed', text: error.message, actions: [{ label: 'Try again', onClick: refresh }] }); }
      return;
    }
    if (signal.aborted) return;
    parts.status.replaceChildren();
    if (!list.length) kit.empty(parts.status, { title: 'None found', text: 'No module is named like an inductor or transformer. Select one and mark it below.' });
    show(list);
    const idle = api.passives.user().filter((item) => item.type === 'exclude' || item.stale);
    parts.hidden.replaceChildren(...idle.map((item) => {
      const name = item.label || (item.hierPath ? leafOf(item.hierPath) : 'Marked shapes');
      const line = el('p', '', item.stale ? `${name}: ${item.stale}` : `Unmarked: ${name}`);
      line.append(kit.button(item.stale ? 'Remove' : 'Restore', { quiet: true, title: item.stale ? 'Forget this mark' : 'Count it as a passive again', onClick: () => api.passives.remove(item.id) }));
      return line;
    }));
  }

  details.addEventListener('toggle', () => {
    listeners.forEach((off) => off());
    listeners = [];
    controller?.abort();
    if (!details.open) return;
    if (!parts) build();
    const { on } = viewerApi();
    listeners = [on('passives:changed', () => { renderWords(); refresh(); }), on('layout:loaded', refresh), on('layout:cleared', () => { controller?.abort(); show([]); }),
      on('selection:changed', renderSelection)];
    renderWords();
    refresh();
  });
}
