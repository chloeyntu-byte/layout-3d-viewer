// Inspector section "Passives" (inductors and transformers) and the mark/unmark menu entries. Closed by
// default; while it is closed it holds no event listener and nothing is recognised. Built on the public
// api.passives only. (List and buttons can move to api.ui.kit.table / kit.form when the UI kit is there.)
import { byId } from '../dom.js';

const viewerApi = () => globalThis.VL3D;
const KIND_TITLE = { inductor: 'Inductor', transformer: 'Transformer' };
const SOURCE = {
  user: ['you', 'Marked by you'],
  device: ['device', 'The layout\'s device data says so'],
  name: ['name', 'Its instance, cell or layout name matches the word list'],
};
const leafOf = (path) => path.slice(path.lastIndexOf('/') + 1);

function element(tag, className, text, attributes = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function button(label, title, run, className = '') {
  const node = element('button', className, label, { type: 'button', title });
  node.addEventListener('click', run);
  return node;
}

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
    return Object.entries(KIND_TITLE).map(([kind, title]) => (
      { label: `Mark ${leafOf(hierPath)} as ${title.toLowerCase()}`, run: () => attempt(() => api.passives.add(hierPath, kind)) }));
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
  if (!passive.windings.length) return 'No metal found in this module';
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

  function build() {
    const note = element('p', 'passives-note', 'Inductors and transformers that analysis tools work on, found by name. Click one to locate it.');
    const status = element('p', 'passives-status', '', { role: 'status' });
    const rows = element('ul', 'passives-list', null, { 'aria-label': 'Inductors and transformers' });
    const excluded = element('div', 'passives-excluded');

    const target = element('span', 'passives-target');
    const marks = Object.entries(KIND_TITLE).map(([kind, title]) => button(title, `Mark the selection as ${title.toLowerCase()}`,
      () => attempt(() => { selectionTarget()?.mark(kind); }), 'passives-mark-button'));
    const mark = element('div', 'passives-mark');
    mark.append(target, ...marks);

    const words = element('details', 'passives-words');
    words.append(element('summary', '', 'Names that count as passives'));
    const field = (label, hint) => {
      const wrap = element('label', 'passives-field');
      const input = element('textarea', '', null, { rows: 2, spellcheck: 'false' });
      wrap.append(element('span', '', label), input, element('small', '', hint));
      words.append(wrap);
      return input;
    };
    const inputs = {
      words: field('Passive words', 'A word matches a whole part of a name: ind matches IND_2, not INDEX. * and ? match anything.'),
      exclude: field('Never', 'Names or patterns to leave out, for example *_dummy'),
      transformer: field('Transformer words', 'A match with one of these is a transformer'),
    };
    const wordActions = element('div', 'selection-actions');
    const split = (input) => input.value.split(/[\s,;]+/).filter(Boolean);
    const reset = button('Use default words', 'Back to the profile\'s or the built-in words', () => viewerApi().passives.setPatterns(null));
    wordActions.append(button('Apply', 'Search again with these words', () => viewerApi().passives.setPatterns(
      { words: split(inputs.words), exclude: split(inputs.exclude), transformer: split(inputs.transformer) })), reset);
    words.append(wordActions);

    body.replaceChildren(note, status, rows, excluded, mark, words);
    parts = { status, rows, excluded, target, marks, inputs, reset };
  }

  function row(passive) {
    const item = element('li', 'passives-row');
    const main = button('', `Select and show ${passive.hierPath || passive.label}`, () => locate(passive), 'passives-main');
    const [tag, why] = SOURCE[passive.source];
    main.append(element('strong', '', passive.label), element('span', 'passives-detail', describe(passive)));
    const kind = element('select', 'passives-kind', null, { 'aria-label': `Kind of ${passive.label}` });
    for (const [value, title] of Object.entries(KIND_TITLE)) kind.append(new Option(title, value, false, value === passive.kind));
    const onShapes = passive.id.startsWith('shapes:');
    kind.addEventListener('change', () => attempt(() => viewerApi().passives.add(onShapes ? passive.shapeIndices : passive.id, kind.value, { label: passive.label })));
    const foot = element('div', 'passives-foot');
    foot.append(kind, element('span', 'source-tag', tag, { title: passive.source === 'user' ? why : `${why}: ${passive.matched}`, 'data-source': passive.source }),
      button('Unmark', 'Not a passive device', () => attempt(() => viewerApi().passives.remove(passive.id)), 'text-button'));
    item.append(main, foot);
    return item;
  }

  function renderSelection() {
    const target = viewerApi().layout.info() ? selectionTarget() : null;
    parts.target.textContent = target ? `Mark ${target.text} as` : 'Select a module or net to mark it';
    for (const node of parts.marks) node.disabled = !target;
  }

  function renderWords() {
    const patterns = viewerApi().passives.patterns();
    for (const name of ['words', 'exclude', 'transformer']) parts.inputs[name].value = patterns[name].join(' ');
    parts.reset.disabled = patterns.source !== 'user';
  }

  async function refresh() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const api = viewerApi();
    renderSelection();
    if (!api.layout.info()) {
      parts.rows.replaceChildren(); parts.excluded.replaceChildren(); count.textContent = '';
      parts.status.textContent = 'Open a layout first.';
      return;
    }
    parts.status.textContent = 'Searching…';
    let list;
    try {
      list = await api.passives.list({ signal, onProgress: ({ fraction }) => { if (!signal.aborted) parts.status.textContent = `Searching… ${Math.round(100 * fraction)}%`; } });
    } catch (error) {
      if (!signal.aborted) parts.status.textContent = error.name === 'AbortError' ? 'Search stopped.' : `Search failed: ${error.message}`;
      return;
    }
    if (signal.aborted) return;
    count.textContent = list.length ? String(list.length) : '';
    parts.status.textContent = list.length ? '' : 'None found by name. Select the module of an inductor or transformer and mark it below.';
    parts.rows.replaceChildren(...list.map(row));
    const hidden = api.passives.user().filter((item) => item.type === 'exclude' || item.stale);
    parts.excluded.replaceChildren(...hidden.map((item) => {
      const line = element('p', 'passives-hidden', item.stale ? `${item.label || 'Marked shapes'}: the layout changed, mark it again` : `Unmarked: ${leafOf(item.hierPath)}`);
      line.append(button(item.stale ? 'Remove' : 'Restore', item.stale ? 'Forget this entry' : 'Count it as a passive again', () => api.passives.remove(item.id), 'text-button'));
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
    listeners = [on('passives:changed', () => { renderWords(); refresh(); }), on('layout:loaded', refresh), on('layout:cleared', () => { controller?.abort(); parts.rows.replaceChildren(); }),
      on('selection:changed', renderSelection)];
    renderWords();
    refresh();
  });
}
