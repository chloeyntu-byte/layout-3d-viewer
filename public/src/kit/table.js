// kit.table: virtual scrolling over rows in memory or pages from a backend, sorting, grouping with
// totals, column visibility, search, row states, keyboard navigation and export (docs/EXTENSION_API.md).
import { button, el, icon, uid } from './dom.js';
import { formatterFor } from './format.js';
import {
  MIN_COLUMN_WIDTH, PAGE_SIZE, ROW_HEIGHT, cellText, cellValue, crowdedOut, defaultHidden, flatten, localSource, nextSort, normalizeColumn, pagesFor, placeMenu, toCsv, virtualWindow, visibleColumns,
} from './table-model.js';

const NO_STORE = { get: (_key, fallback) => fallback, set: () => {} };

function download(name, type, content) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

function valueNode(formatted) {
  const fragment = document.createDocumentFragment();
  fragment.append(el('span', formatted.missing ? 'vl3d-kit-na' : 'vl3d-kit-num', formatted.num));
  if (formatted.unit) fragment.append(el('span', 'vl3d-kit-unit', formatted.unit));
  return fragment;
}

export function createTable(container, options = {}) {
  const store = options.storage || NO_STORE;
  const [noun, nouns] = Array.isArray(options.noun) ? options.noun : [options.noun || 'row', `${options.noun || 'row'}s`];
  const rowKey = typeof options.rowKey === 'function' ? options.rowKey : (row) => row[options.rowKey || 'id'];
  let columns = (options.columns || []).map(normalizeColumn);
  const remote = Boolean(options.source);
  let localRows = options.rows || [];
  const source = options.source || localSource(() => localRows, () => columns);
  const groupings = options.groupings || [];
  const defaultSort = options.sort || null;
  const hidden = new Set(store.get('hidden', null) || defaultHidden(columns));
  const widths = { ...(store.get('widths', null) || {}) }; // px, set by the user
  const keep = new Set(store.get('shown', null) || []);    // columns the user wants even when they do not fit
  const actions = options.rowActions || [];
  const state = {
    search: options.search?.value || '', groupBy: options.groupBy ?? store.get('group', ''), sort: defaultSort, collapsed: new Set(),
    pages: new Map(), former: null, // the pages of the last view, shown and usable until the first of the next one is there
    loading: new Set(), generation: 0, view: 0, meta: null, flat: flatten(0, null, null),
    cursor: -1, selected: null, selectedSignature: null, error: null, destroyed: false,
  };
  if (!groupings.some(([value]) => value === state.groupBy)) state.groupBy = '';
  state.collapsed = new Set(store.get(`collapsed.${state.groupBy}`, []) || []);

  // ---- DOM ------------------------------------------------------------------------------------------
  const id = uid('table');
  const root = el('div', 'vl3d-kit vl3d-kit-table');
  const bar = el('div', 'vl3d-kit-table-bar');
  const find = el('label', 'vl3d-kit-find');
  const search = el('input');
  search.type = 'search';
  search.value = state.search;
  search.placeholder = options.search?.placeholder || `Find ${noun}  (* and ? allowed)`;
  search.setAttribute('aria-label', options.search?.label || `Find ${noun}`);
  find.append(icon('search'), search);
  const groupLabel = el('label', 'vl3d-kit-inline');
  const groupSelect = el('select');
  for (const [value, title] of [['', 'No grouping'], ...groupings.filter(([value]) => value)]) { const item = el('option', '', title); item.value = value; groupSelect.append(item); }
  groupSelect.value = state.groupBy;
  groupLabel.append(el('span', '', 'Group'), groupSelect);
  const expandAll = button('Expand all', { quiet: true });
  const collapseAll = button('Collapse all', { quiet: true });
  const count = el('span', 'vl3d-kit-count');
  count.setAttribute('role', 'status');
  const columnsButton = button('Columns', { quiet: true, icon: 'columns' });
  const exportButton = button('Export', { quiet: true, icon: 'download' });
  for (const menuButton of [columnsButton, exportButton]) { menuButton.classList.add('is-menu'); menuButton.title = menuButton.textContent; menuButton.setAttribute('aria-label', menuButton.textContent); menuButton.setAttribute('aria-haspopup', 'true'); menuButton.setAttribute('aria-expanded', 'false'); }
  const exports = options.exports === false ? [] : options.exports || (remote ? [] : [
    { label: 'CSV (spreadsheet)', run: ({ rows, columns: shown, name }) => download(`${name}.csv`, 'text/csv', toCsv(rows, shown)) },
    { label: 'JSON', run: ({ rows, name }) => download(`${name}.json`, 'application/json', `${JSON.stringify(rows, null, 2)}\n`) },
  ]);
  if (options.search !== false) bar.append(find);
  if (groupings.length) bar.append(groupLabel, expandAll, collapseAll);
  bar.append(el('span', 'vl3d-kit-spring'), count);
  const columnMenu = options.columnMenu !== false;
  if (columnMenu) bar.append(columnsButton);
  if (exports.length) bar.append(exportButton);

  const frame = el('div', 'vl3d-kit-frame');
  frame.setAttribute('role', 'grid');
  frame.setAttribute('aria-label', options.label || nouns);
  const head = el('div', 'vl3d-kit-head');
  head.setAttribute('role', 'row');
  const body = el('div', 'vl3d-kit-body');
  body.tabIndex = 0;
  body.setAttribute('role', 'rowgroup');
  const spacer = el('div', 'vl3d-kit-spacer');
  const rowsElement = el('div', 'vl3d-kit-rows');
  spacer.append(rowsElement);
  const message = el('div', 'vl3d-kit-table-message');
  message.hidden = true;
  body.append(spacer);
  frame.append(head, body, message);
  const popover = el('div', 'vl3d-kit-popover');
  popover.hidden = true;
  // In the top layer no scrolling panel can cut the menu off; older browsers place it like any other box.
  if (typeof popover.showPopover === 'function') popover.popover = 'manual';
  root.append(bar, frame, popover);
  container.append(root);

  // ---- columns --------------------------------------------------------------------------------------
  let shown = [];
  let crowded = new Set();
  const widthOf = (column) => widths[column.key] || column.width;
  const track = (column) => (column.grow && !widths[column.key] ? `minmax(${column.width}px, ${column.grow === true ? 1 : column.grow}fr)` : `${widthOf(column)}px`);
  function layoutTracks(measured = null) {
    root.style.setProperty('--kit-columns', shown.map((column) => (column.key === measured ? 'max-content' : track(column))).join(' '));
    root.style.setProperty('--kit-width', `${shown.reduce((sum, column) => sum + widthOf(column), 0)}px`);
  }
  function fitting() {
    const wanted = visibleColumns(columns, hidden);
    return columnMenu && body.clientWidth ? crowdedOut(wanted, body.clientWidth, { widthOf, keep, sortKey: state.sort?.key }) : new Set();
  }
  const setWidth = (column, value) => { widths[column.key] = Math.round(Math.min(900, Math.max(MIN_COLUMN_WIDTH, value))); layoutTracks(); };
  const saveWidths = () => { store.set('widths', Object.keys(widths).length ? { ...widths } : undefined); refit(); };
  // As wide as the title and the rows on screen need.
  function autosize(column) {
    const position = shown.indexOf(column);
    layoutTracks(column.key);
    const cells = [head, ...rowsElement.querySelectorAll('.vl3d-kit-tr:not(.is-group)')].map((line) => line.children[position]).filter(Boolean);
    const widest = Math.max(0, ...cells.map((cell) => cell.getBoundingClientRect().width));
    setWidth(column, Math.min(600, Math.ceil(widest) + 2));
    saveWidths();
  }
  function resizer(column) {
    const grip = el('span', 'vl3d-kit-resize');
    grip.title = 'Drag to resize, double-click to fit';
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const from = event.clientX;
      const width = grip.parentElement.getBoundingClientRect().width;
      const move = (next) => setWidth(column, width + next.clientX - from);
      const stop = (last) => {
        for (const [type, handler] of [['pointermove', move], ['pointerup', stop], ['pointercancel', stop]]) grip.removeEventListener(type, handler);
        grip.classList.remove('is-dragging');
        if (Math.abs(last.clientX - from) > 1) saveWidths();
      };
      grip.setPointerCapture(event.pointerId);
      grip.classList.add('is-dragging');
      for (const [type, handler] of [['pointermove', move], ['pointerup', stop], ['pointercancel', stop]]) grip.addEventListener(type, handler);
    });
    grip.addEventListener('click', (event) => event.stopPropagation());
    grip.addEventListener('dblclick', (event) => { event.stopPropagation(); autosize(column); });
    return grip;
  }
  // The container or a width changed: other columns may fit now.
  function refit() {
    const next = fitting();
    if (next.size === crowded.size && [...next].every((key) => crowded.has(key))) return false;
    layoutHead();
    return true;
  }
  function layoutHead() {
    crowded = fitting();
    shown = visibleColumns(columns, hidden).filter((column) => !crowded.has(column.key));
    layoutTracks();
    columnsButton.dataset.crowded = crowded.size ? String(crowded.size) : '';
    columnsButton.title = crowded.size ? `Columns: ${crowded.size} without room here` : 'Columns';
    columnsButton.hidden = columns.length <= 3 && !crowded.size && !Object.keys(widths).length;
    const focused = head.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    head.textContent = '';
    for (const column of shown) {
      const cell = el('div', `vl3d-kit-th is-${column.align}`);
      cell.setAttribute('role', 'columnheader');
      const title = el(column.sortable ? 'button' : 'span', '', el('span', 'vl3d-kit-th-text', column.title));
      if (column.sortable) {
        title.type = 'button';
        title.dataset.key = column.key;
        title.addEventListener('click', () => { state.sort = nextSort(state.sort, column, defaultSort); restart(); });
        const active = state.sort?.key === column.key;
        cell.setAttribute('aria-sort', active ? (state.sort.desc ? 'descending' : 'ascending') : 'none');
        if (active) title.append(el('span', 'vl3d-kit-th-sort', state.sort.desc ? '↓' : '↑'));
      }
      cell.title = column.help ? `${column.title}: ${column.help}` : column.title || 'State';
      cell.append(title);
      if (options.resizable !== false && column.kind !== 'status') {
        cell.append(resizer(column));
        title.addEventListener('keydown', (event) => {
          if (!event.shiftKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
          event.preventDefault();
          setWidth(column, cell.getBoundingClientRect().width + (event.key === 'ArrowRight' ? 8 : -8));
          saveWidths();
        });
      }
      head.append(cell);
    }
    if (focused) head.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }

  // ---- data ------------------------------------------------------------------------------------------
  const request = (page, extra = {}) => ({
    page, pageSize: PAGE_SIZE, sort: state.sort, search: state.search.trim() || null, groupBy: state.groupBy || null,
    columns: shown.map((column) => column.key), ...extra,
  });
  const rowAt = (index) => (state.pages.get(Math.floor(index / PAGE_SIZE)) || state.former?.pages.get(Math.floor(index / PAGE_SIZE)))?.[index % PAGE_SIZE] || null;

  function applyMeta(result) {
    state.meta = result;
    state.flat = flatten(result.total, result.groups, state.collapsed);
    spacer.style.height = `${state.flat.count * ROW_HEIGHT}px`;
    frame.setAttribute('aria-rowcount', String(result.total));
    count.textContent = `${result.total.toLocaleString('en-US')} ${result.total === 1 ? noun : nouns}${result.pending ? ` · ${result.pending} computing` : ''}`;
    expandAll.hidden = collapseAll.hidden = !state.flat.grouped;
    showMessage();
    schedulePoll();
    options.onStatus?.({ total: result.total, pending: result.pending || 0, meta: result, error: null });
  }
  function showMessage() {
    const failed = state.error;
    message.hidden = !failed && state.meta?.total !== 0;
    message.classList.toggle('is-error', Boolean(failed));
    message.textContent = '';
    if (failed) {
      message.append(el('p', '', `${failed.code ? `${failed.code}: ` : ''}${failed.message}`), button('Try again', { onClick: () => restart(true) }));
    } else if (!message.hidden) {
      message.append(el('p', '', state.search ? `No ${noun} matches “${state.search}”.` : options.emptyText || `No ${nouns}.`));
      if (state.search) message.append(button('Clear search', { onClick: () => api.setSearch('') }));
    }
  }
  function keepPage(result, page) {
    // Another order: a row chosen meanwhile is found again below by its key, not by the place it had.
    const moved = Boolean(state.former?.moved && state.cursor >= 0);
    if (moved) state.cursor = -1;
    state.former = null;
    frame.removeAttribute('aria-busy');
    state.pages.set(page, result.rows);
    state.error = null;
    applyMeta(result);
    // New results may have moved the chosen row: the cursor stays on it, not on its old place.
    if (state.selected != null && (state.cursor >= 0 || moved)) {
      const at = result.rows.findIndex((row) => rowKey(row) === state.selected);
      const index = at < 0 ? -1 : state.flat.indexOfRow(page * PAGE_SIZE + at);
      if (index >= 0) state.cursor = index;
    }
    noticeSelected(result.rows);
  }
  function failed(error) {
    frame.removeAttribute('aria-busy');
    state.error = error;
    showMessage();
    options.onStatus?.({ total: state.meta?.total || 0, pending: 0, meta: state.meta, error });
  }
  async function loadPage(page) {
    if (state.loading.has(page) || state.pages.has(page)) return;
    const { generation } = state;
    state.loading.add(page);
    try {
      const answer = source.page(request(page));
      const result = typeof answer?.then === 'function' ? await answer : answer; // rows in memory draw at once
      if (generation !== state.generation || state.destroyed) return;
      keepPage(result, page);
      render();
    } catch (error) {
      if (generation === state.generation && !state.destroyed) failed(error);
    } finally {
      if (generation === state.generation) state.loading.delete(page);
    }
  }
  function restart(keepScroll = false) {
    state.generation += 1;
    state.view += 1;
    if (state.pages.size) state.former = { pages: state.pages, moved: false };
    if (state.former) { state.former.moved ||= !keepScroll; frame.setAttribute('aria-busy', 'true'); }
    state.pages = new Map();
    state.loading.clear();
    state.error = null;
    if (!keepScroll) { body.scrollTop = 0; state.cursor = -1; }
    layoutHead();
    loadPage(0);
  }
  function visiblePages() {
    const range = virtualWindow(body.scrollTop, body.clientHeight || 400, state.flat.count);
    const indices = [];
    for (let index = range.start; index < range.end; index += 1) { const item = state.flat.at(index); if (item?.type === 'row') indices.push(item.index); }
    return pagesFor(indices.length ? indices : [0]);
  }
  // Fetches the rows on screen again (new results arrived); the old rows stay visible meanwhile.
  function refresh() {
    if (state.destroyed) return;
    state.generation += 1;
    state.loading.clear();
    const { generation } = state;
    const wanted = visiblePages();
    for (const page of [...state.pages.keys()]) if (!wanted.includes(page)) state.pages.delete(page);
    for (const page of wanted) {
      Promise.resolve().then(() => source.page(request(page))).then((result) => {
        if (generation !== state.generation || state.destroyed) return;
        keepPage(result, page);
        render();
      }).catch((error) => { if (generation === state.generation && !state.destroyed) failed(error); });
    }
  }
  let pollTimer = 0;
  function schedulePoll() {
    if (pollTimer || state.destroyed || !remote || !(state.meta?.pending > 0)) return;
    pollTimer = setTimeout(() => { pollTimer = 0; refresh(); }, options.pollMs || 800);
  }
  // The selected row came back with other values: tell the detail view once per change.
  function noticeSelected(rows) {
    if (state.selected == null || !options.onRowUpdate) return;
    const row = rows.find((entry) => rowKey(entry) === state.selected);
    if (!row) return;
    const signature = JSON.stringify(row);
    if (state.selectedSignature != null && signature !== state.selectedSignature) options.onRowUpdate(row);
    state.selectedSignature = signature;
  }

  // ---- rows ------------------------------------------------------------------------------------------
  function cellNode(row, column) {
    if (column.render) { const made = column.render(row); return made instanceof Node ? made : document.createTextNode(made ?? ''); }
    const value = cellValue(row, column);
    if (column.kind === 'status') {
      const status = options.rowState?.(row) || value || 'done';
      const dot = el('span', `vl3d-kit-dot is-${status}`);
      dot.title = { done: 'Done', pending: 'Computing', error: 'Error' }[status] || String(status);
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', dot.title);
      return dot;
    }
    if (value == null || value === '') return el('span', 'vl3d-kit-na', column.pending?.(row) ? 'computing…' : '—');
    if (column.kind === 'badge') { const spec = typeof value === 'object' ? value : { text: value }; return el('span', `vl3d-kit-badge is-${spec.kind || 'neutral'}`, String(spec.text)); }
    const formatted = column.format ? column.format(value, row) : formatterFor(column)?.(value);
    if (formatted && typeof formatted === 'object') return valueNode(formatted);
    return el('span', '', formatted ?? cellText(row, column));
  }
  function groupRow(item, index) {
    const { group } = item;
    const open = !state.collapsed.has(group.key);
    const line = el('div', 'vl3d-kit-tr is-group');
    line.dataset.group = String(group.key);
    line.setAttribute('aria-expanded', String(open));
    const label = el('div', 'vl3d-kit-td is-left');
    label.setAttribute('role', 'gridcell');
    const chevron = icon('chevron');
    chevron.classList.add('vl3d-kit-chevron');
    label.append(chevron, el('span', 'vl3d-kit-group-name', group.key), el('span', 'vl3d-kit-group-count', group.count.toLocaleString('en-US')));
    label.title = `${group.key}: ${group.count} ${group.count === 1 ? noun : nouns}`;
    // The name spans the columns up to the first total.
    let span = shown.findIndex((column, position) => position > 0 && group.sums?.[column.key] != null);
    if (span < 0) span = shown.length;
    label.style.gridColumn = `span ${span}`;
    line.append(label);
    for (const column of shown.slice(span)) {
      const cell = el('div', `vl3d-kit-td is-${column.align}`);
      const sum = group.sums?.[column.key];
      if (sum != null) { cell.append(valueNode((formatterFor(column) || ((value) => ({ num: String(value), unit: '' })))(sum))); cell.title = `Sum of ${column.title}`; }
      line.append(cell);
    }
    return finishRow(line, index);
  }
  function dataRow(item, index) {
    const row = rowAt(item.index);
    const line = el('div', `vl3d-kit-tr${item.group ? ' is-in-group' : ''}`);
    line.setAttribute('aria-rowindex', String(item.index + 1));
    if (!row) {
      const cell = el('div', 'vl3d-kit-td is-loading');
      cell.style.gridColumn = `span ${shown.length}`;
      line.append(cell);
      return finishRow(line, index);
    }
    const key = rowKey(row);
    line.dataset.key = String(key);
    line.setAttribute('aria-selected', String(state.selected === key));
    for (const column of shown) {
      const cell = el('div', `vl3d-kit-td is-${column.align}`, cellNode(row, column));
      cell.setAttribute('role', 'gridcell');
      const note = column.note?.(row);
      if (note) cell.title = note; else if (column.align === 'left' && column.kind !== 'status') cell.title = column.render ? cell.textContent : cellText(row, column);
      line.append(cell);
    }
    if (actions.length) {
      const holder = el('span', 'vl3d-kit-actions');
      for (const action of actions) {
        const reason = action.disabled?.(row);
        const actionButton = button(action.title, { icon: action.icon, iconOnly: true, quiet: true, disabled: Boolean(reason), title: typeof reason === 'string' ? reason : action.title,
          onClick: (event) => { event.stopPropagation(); action.run(row); } });
        actionButton.tabIndex = -1;
        holder.append(actionButton);
      }
      line.firstElementChild?.append(holder);
    }
    return finishRow(line, index);
  }
  // A click needs the same element under press and release. While a row is pressed the rows are not drawn anew, whatever
  // arrives; letGo() makes up for it once the click has been handled.
  let held = null; // { row, pending }
  const RELEASES = ['pointerup', 'pointercancel', 'blur'];
  const CLICK_MS = 60; // from the release to its click (touch: not in the same task)
  function letGo(event) {
    if (event?.type === 'blur' && event.target !== window) return; // an element lost the focus, not the window
    for (const type of RELEASES) window.removeEventListener(type, letGo, true);
    const mine = held;
    setTimeout(() => { if (mine && held === mine) drawHeld(); }, CLICK_MS);
  }
  function drawHeld() {
    const pending = held?.pending;
    held = null;
    if (pending) render();
  }
  function finishRow(line, index) {
    line.setAttribute('role', 'row');
    line.id = `${id}-${index}`;
    line.dataset.index = String(index);
    line.classList.toggle('is-cursor', state.cursor === index);
    return line;
  }
  function render() {
    if (state.destroyed) return;
    if (held) { held.pending = true; return; }
    const range = virtualWindow(body.scrollTop, body.clientHeight || 400, state.flat.count);
    const lines = document.createDocumentFragment();
    const missing = [];
    for (let index = range.start; index < range.end; index += 1) {
      const item = state.flat.at(index);
      if (item.type === 'row' && !rowAt(item.index)) missing.push(item.index);
      lines.append(item.type === 'group' ? groupRow(item, index) : dataRow(item, index));
    }
    rowsElement.style.transform = `translateY(${range.top}px)`;
    rowsElement.replaceChildren(lines);
    root.style.setProperty('--kit-gutter', `${body.offsetWidth - body.clientWidth}px`);
    if (state.cursor >= 0) body.setAttribute('aria-activedescendant', `${id}-${state.cursor}`); else body.removeAttribute('aria-activedescendant');
    head.scrollLeft = body.scrollLeft;
    for (const page of pagesFor(missing)) loadPage(page);
  }
  let frameRequest = 0;
  const schedule = () => { if (!frameRequest) frameRequest = requestAnimationFrame(() => { frameRequest = 0; render(); }); };

  // ---- selection and keyboard -----------------------------------------------------------------------
  function reveal(index) {
    const top = index * ROW_HEIGHT;
    if (top < body.scrollTop) body.scrollTop = top;
    else if (top + ROW_HEIGHT > body.scrollTop + body.clientHeight) body.scrollTop = top + ROW_HEIGHT - body.clientHeight;
  }
  function moveCursor(index) {
    state.cursor = index;
    const item = state.flat.at(index);
    const row = item?.type === 'row' ? rowAt(item.index) : null;
    if (row) { state.selected = rowKey(row); state.selectedSignature = JSON.stringify(row); }
    reveal(index);
    render();
    return row;
  }
  function toggleGroup(key, open = state.collapsed.has(key)) {
    if (open) state.collapsed.delete(key); else state.collapsed.add(key);
    store.set(`collapsed.${state.groupBy}`, [...state.collapsed]);
    if (state.meta) applyMeta(state.meta);
    render();
  }
  let keyTimer = 0;
  body.addEventListener('keydown', (event) => {
    if (event.target !== body || !state.flat.count) return;
    const last = state.flat.count - 1;
    const page = Math.max(1, Math.floor(body.clientHeight / ROW_HEIGHT) - 1);
    const item = state.flat.at(state.cursor);
    let next = state.cursor;
    if (event.key === 'ArrowDown') next = Math.min(last, next + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, next - 1);
    else if (event.key === 'PageDown') next = Math.min(last, next + page);
    else if (event.key === 'PageUp') next = Math.max(0, next - page);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    else if (event.key === 'ArrowRight' && item?.type === 'group') toggleGroup(item.group.key, true);
    else if (event.key === 'ArrowLeft' && item?.type === 'group') toggleGroup(item.group.key, false);
    else if (event.key === 'ArrowLeft' && item?.group) next = state.flat.indexOfRow(item.group.offset) - 1;
    else if (event.key === 'Enter' || event.key === ' ') {
      if (item?.type === 'group') toggleGroup(item.group.key);
      else if (item && rowAt(item.index)) options.onActivate?.(rowAt(item.index));
    } else return;
    event.preventDefault();
    if (next === state.cursor) return;
    moveCursor(next);
    // Listeners may fly the camera: tell them when the key settles, not on every repeat.
    clearTimeout(keyTimer);
    keyTimer = setTimeout(() => { const row = api.selectedRow(); if (row) options.onSelect?.(row); }, 160);
  });
  // What the row element under an event stands for: { index, row } or { index, group }. The rows may have been sorted
  // again since it was drawn, so its key counts, not its place; index -1: not among the loaded rows any more.
  function hitOf(event) {
    const line = event.target.closest('.vl3d-kit-tr');
    if (!line) return null;
    const index = Number(line.dataset.index), item = state.flat.at(index), { key, group } = line.dataset;
    if (group !== undefined) return { group, index: item?.type === 'group' && String(item.group.key) === group ? index : -1 };
    if (key === undefined) return null;
    const known = (row) => row != null && String(rowKey(row)) === key;
    if (item?.type === 'row' && known(rowAt(item.index))) return { index, row: rowAt(item.index) };
    for (const [page, rows] of [...state.pages, ...(state.former?.pages || [])]) {
      const at = rows.findIndex(known);
      if (at >= 0) return { index: state.flat.indexOfRow(page * PAGE_SIZE + at), row: rows[at] };
    }
    return { index: -1, row: known(held?.row) ? held.row : null };
  }
  rowsElement.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const pending = Boolean(held?.pending);
    held = null;
    held = { row: hitOf(event)?.row || null, pending };
    for (const type of RELEASES) window.addEventListener(type, letGo, true);
  });
  rowsElement.addEventListener('click', (event) => {
    const hit = hitOf(event);
    if (!hit || event.target.closest('button, a, input')) { drawHeld(); return; }
    const pending = held?.pending;
    held = null;
    body.focus({ preventScroll: true });
    if (hit.group !== undefined) { state.cursor = hit.index; toggleGroup(state.flat.at(hit.index)?.group?.key ?? hit.group); return; }
    if (hit.index >= 0) moveCursor(hit.index);
    else if (hit.row) { state.cursor = -1; state.selected = rowKey(hit.row); state.selectedSignature = JSON.stringify(hit.row); render(); } else if (pending) render();
    if (hit.row) options.onSelect?.(hit.row);
  });
  rowsElement.addEventListener('dblclick', (event) => {
    const row = hitOf(event)?.row;
    if (row && !event.target.closest('button')) options.onActivate?.(row);
  });
  body.addEventListener('scroll', () => { head.scrollLeft = body.scrollLeft; schedule(); }, { passive: true });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { refit(); schedule(); }) : null;
  resize?.observe(body);

  // ---- toolbar ----------------------------------------------------------------------------------------
  let searchTimer = 0;
  search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.search = search.value; restart(); }, remote ? 220 : 60); });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'Enter') { event.preventDefault(); body.focus(); if (state.cursor < 0 && state.flat.count) { const row = moveCursor(state.flat.grouped ? 1 : 0); if (row) options.onSelect?.(row); } }
    else if (event.key === 'Escape' && search.value) { event.preventDefault(); event.stopPropagation(); api.setSearch(''); }
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === '/' && options.search !== false && !event.target.matches('input, select, textarea')) { event.preventDefault(); event.stopPropagation(); search.focus(); search.select(); }
  });
  groupSelect.addEventListener('change', () => api.setGroup(groupSelect.value));
  expandAll.addEventListener('click', () => { state.collapsed.clear(); store.set(`collapsed.${state.groupBy}`, []); if (state.meta) applyMeta(state.meta); render(); });
  collapseAll.addEventListener('click', () => {
    for (const group of state.meta?.groups || []) state.collapsed.add(group.key);
    store.set(`collapsed.${state.groupBy}`, [...state.collapsed]);
    if (state.meta) applyMeta(state.meta);
    body.scrollTop = 0;
    render();
  });

  let popoverOwner = null;
  const closePopover = (refocus = false) => {
    if (!popoverOwner) return;
    if (popover.popover) popover.hidePopover();
    popover.hidden = true;
    popoverOwner.setAttribute('aria-expanded', 'false');
    if (refocus) popoverOwner.focus();
    popoverOwner = null;
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('scroll', onScroll, true);
  };
  const onResize = () => closePopover();
  const onScroll = (event) => { if (!popover.contains(event.target)) closePopover(); };
  function outside(event) { if (!popover.contains(event.target) && !popoverOwner?.contains(event.target)) closePopover(); }
  function openPopover(owner, title, fill) {
    if (popoverOwner === owner) { closePopover(); return; }
    closePopover();
    popover.replaceChildren(el('div', 'vl3d-kit-popover-title', title));
    fill();
    popover.hidden = false;
    if (popover.popover) {
      Object.assign(popover.style, { left: '0', top: '0', maxHeight: '' });
      popover.showPopover();
      const place = placeMenu(owner.getBoundingClientRect(), { width: popover.offsetWidth, height: popover.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
      Object.assign(popover.style, { left: `${place.left}px`, top: `${place.top}px`, maxHeight: `${place.maxHeight}px` });
    } else {
      popover.style.top = `${owner.offsetTop + owner.offsetHeight + 4}px`;
      popover.style.right = `${Math.max(0, root.clientWidth - owner.offsetLeft - owner.offsetWidth)}px`;
    }
    owner.setAttribute('aria-expanded', 'true');
    popoverOwner = owner;
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', onResize);
    popover.querySelector('input, button')?.focus({ preventScroll: true });
    document.addEventListener('scroll', onScroll, true);
  }
  popover.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePopover(true); } });
  columnsButton.addEventListener('click', () => openPopover(columnsButton, 'Columns', () => {
    for (const column of columns) {
      if (column.fixed || column.kind === 'status') continue;
      const item = el('label', 'vl3d-kit-popover-item');
      const box = el('input');
      box.type = 'checkbox';
      const noRoom = crowded.has(column.key);
      box.checked = !hidden.has(column.key) && !noRoom;
      box.addEventListener('change', () => {
        if (box.checked) { hidden.delete(column.key); if (noRoom) keep.add(column.key); } else { hidden.add(column.key); keep.delete(column.key); }
        store.set('hidden', [...hidden]);
        store.set('shown', keep.size ? [...keep] : undefined);
        if (remote && column.extra) restart(true); else { layoutHead(); render(); }
      });
      item.append(box, el('span', '', column.title));
      if (noRoom || column.help) item.append(el('small', '', noRoom ? 'No room at this width' : column.help));
      popover.append(item);
    }
    if (Object.keys(widths).length || keep.size || columns.some((column) => Boolean(column.hidden) !== hidden.has(column.key))) {
      const reset = button('Reset columns', { quiet: true, onClick: () => {
        closePopover(true);
        for (const key of Object.keys(widths)) delete widths[key];
        keep.clear();
        hidden.clear();
        for (const key of defaultHidden(columns)) hidden.add(key);
        for (const key of ['widths', 'shown', 'hidden']) store.set(key, undefined);
        if (remote && columns.some((column) => column.extra)) restart(true); else { layoutHead(); render(); }
      } });
      reset.classList.add('vl3d-kit-popover-item');
      popover.append(reset);
    }
  }));
  exportButton.addEventListener('click', () => openPopover(exportButton, `Export ${state.search ? `matching ${nouns}` : `all ${nouns}`}`, () => {
    for (const entry of exports) {
      const item = button(entry.label, { quiet: true, onClick: async () => {
        closePopover(true);
        const wanted = request(0);
        try {
          await entry.run({ rows: remote ? null : source.all(wanted), columns: shown, request: wanted, name: options.exportName || nouns.replace(/\s+/g, '-') });
        } catch (error) { options.onStatus?.({ total: state.meta?.total || 0, pending: 0, meta: state.meta, error }); }
      } });
      item.classList.add('vl3d-kit-popover-item');
      popover.append(item);
    }
  }));

  const api = Object.freeze({
    element: root,
    /** New rows (tables without a source); keeps scroll position, sort, search and selection. */
    setRows(rows) { localRows = rows || []; restart(true); },
    setColumns(next) { columns = next.map(normalizeColumn); restart(true); },
    /** Start over: same view, everything fetched again. */
    reload() { restart(true); },
    refresh,
    setSearch(value) { clearTimeout(searchTimer); search.value = value || ''; state.search = search.value; restart(); },
    setGroup(value) {
      state.groupBy = groupings.some(([name]) => name === value) ? value : '';
      groupSelect.value = state.groupBy;
      store.set('group', state.groupBy);
      state.collapsed = new Set(store.get(`collapsed.${state.groupBy}`, []) || []);
      restart();
    },
    selectedRow() { const item = state.flat.at(state.cursor); return item?.type === 'row' ? rowAt(item.index) : null; },
    /** Scrolls to a row and selects it. In-memory tables take a row key or a predicate; a source gets `target` as request.locate and answers { located, page }. */
    async locate(target, { notify = false } = {}) {
      const locate = remote || typeof target === 'function' ? target : (row) => rowKey(row) === target;
      // Results that arrive meanwhile (refresh) do not matter; another search, sort or grouping means asking again.
      let result;
      for (let view = null; view !== state.view;) {
        view = state.view;
        result = await source.page(request(0, { locate }));
        if (state.destroyed) return false;
      }
      if (!(result.located >= 0)) return false;
      keepPage(result, result.page || 0);
      const group = state.flat.groupOfRow(result.located);
      if (group && state.collapsed.has(group.key)) toggleGroup(group.key, true);
      const index = state.flat.indexOfRow(result.located);
      body.scrollTop = Math.max(0, index * ROW_HEIGHT - body.clientHeight / 2);
      const row = moveCursor(index);
      if (notify && row) options.onSelect?.(row);
      return Boolean(row);
    },
    clearSelection() { state.cursor = -1; state.selected = null; render(); },
    focus() { body.focus(); },
    destroy() {
      state.destroyed = true;
      letGo();
      for (const timer of [pollTimer, searchTimer, keyTimer]) clearTimeout(timer);
      if (frameRequest) cancelAnimationFrame(frameRequest);
      resize?.disconnect();
      closePopover();
      root.remove();
    },
  });
  restart();
  return api;
}
