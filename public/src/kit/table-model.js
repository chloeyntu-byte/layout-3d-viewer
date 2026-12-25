// Pure rules of kit.table: columns, sorting, grouping, the virtual window, search and the in-memory
// source. No DOM, so node tests drive every rule (tests/backend/test_kit.mjs).
import { NUMERIC_KINDS, formatterFor, text } from './format.js';

export const PAGE_SIZE = 200;
export const ROW_HEIGHT = 24;

/** Fills in a column's defaults: numbers right-aligned, everything sortable except the status dot. */
export function normalizeColumn(column) {
  const kind = column.kind || 'text';
  const numeric = column.numeric ?? NUMERIC_KINDS.has(kind);
  return {
    ...column, kind, numeric, title: column.title ?? column.key,
    width: column.width || (kind === 'status' ? 28 : numeric ? 92 : 140),
    align: column.align || (numeric ? 'right' : kind === 'status' ? 'center' : 'left'),
    sortable: column.sortable ?? kind !== 'status',
  };
}

export const defaultHidden = (columns) => new Set(columns.filter((column) => column.hidden).map((column) => column.key));
export const visibleColumns = (columns, hidden) => columns.filter((column) => column.fixed || !hidden.has(column.key));

export const MIN_COLUMN_WIDTH = 36;
const NARROW = 480; // below this, columns without a priority give way too
/**
 * Columns that do not fit `available` pixels, as a Set of keys. Those with a `priority` go first, the highest
 * number before lower ones; in a narrow container (a side panel) the others follow from the right. Kept in any
 * case: fixed columns, the sorted one, those the user asked for, and at least two.
 */
export function crowdedOut(columns, available, { widthOf = (column) => column.width, keep = new Set(), sortKey = null } = {}) {
  const out = new Set();
  let total = columns.reduce((sum, column) => sum + widthOf(column), 0);
  const candidates = columns.map((column, position) => ({ column, position }))
    .filter(({ column }) => !column.fixed && column.key !== sortKey && !keep.has(column.key) && (column.priority != null || (available < NARROW && column.kind !== 'status')))
    .sort((a, b) => (b.column.priority ?? -1) - (a.column.priority ?? -1) || b.position - a.position);
  for (const { column } of candidates) {
    if (total <= available || columns.length - out.size <= 2) break;
    out.add(column.key);
    total -= widthOf(column);
  }
  return out;
}

/** Where a menu of `size` goes next to its button (`owner` rectangle), inside the window: below, else above. */
export function placeMenu(owner, size, view, gap = 4, margin = 8) {
  const below = view.height - margin - owner.bottom - gap;
  const above = owner.top - gap - margin;
  const down = size.height <= below || below >= above;
  const maxHeight = Math.max(80, down ? below : above);
  const height = Math.min(size.height, maxHeight);
  return {
    left: Math.max(margin, Math.min(owner.right - size.width, view.width - margin - size.width)),
    top: down ? owner.bottom + gap : owner.top - gap - height,
    maxHeight,
  };
}

/** Header click: numbers start descending, text ascending; the second click flips, the third restores the default. */
export function nextSort(current, column, defaultSort = null) {
  if (column.sortable === false) return current;
  const first = { key: column.key, desc: Boolean(column.numeric) };
  if (!current || current.key !== column.key) return first;
  if (current.desc === first.desc) return { key: column.key, desc: !first.desc };
  return defaultSort ? { ...defaultSort } : null;
}

/** Visual rows of `total` source rows in `groups` ([{ key, count, offset }]), `collapsed` = Set of group keys. */
export function flatten(total, groups, collapsed) {
  if (!groups?.length) return { count: total, grouped: false, at: (index) => (index >= 0 && index < total ? { type: 'row', index } : null), indexOfRow: (row) => (row < total ? row : -1), groupOfRow: () => null };
  const starts = new Array(groups.length);
  let count = 0;
  for (let index = 0; index < groups.length; index += 1) {
    starts[index] = count;
    count += 1 + (collapsed?.has(groups[index].key) ? 0 : groups[index].count);
  }
  const groupOfRow = (row) => groups.find((group) => row >= group.offset && row < group.offset + group.count) || null;
  return {
    count,
    grouped: true,
    at(index) {
      if (index < 0 || index >= count) return null;
      let low = 0;
      let high = groups.length - 1;
      while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= index) low = middle; else high = middle - 1; }
      const local = index - starts[low];
      return local === 0 ? { type: 'group', group: groups[low] } : { type: 'row', index: groups[low].offset + local - 1, group: groups[low] };
    },
    indexOfRow(row) { // -1 while its group is collapsed
      const group = groupOfRow(row);
      if (!group || collapsed?.has(group.key)) return -1;
      return starts[groups.indexOf(group)] + 1 + (row - group.offset);
    },
    groupOfRow,
  };
}

/** Rows to render for a scroll position, with overscan. */
export function virtualWindow(scrollTop, viewportHeight, count, rowHeight = ROW_HEIGHT, overscan = 8) {
  const start = Math.max(0, Math.min(count, Math.floor(scrollTop / rowHeight) - overscan));
  const end = Math.min(count, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);
  return { start, end: Math.max(start, end), top: start * rowHeight };
}

export function pagesFor(indices, pageSize = PAGE_SIZE) {
  return [...new Set([...indices].filter((index) => index >= 0).map((index) => Math.floor(index / pageSize)))].sort((a, b) => a - b);
}

/** Search rule of the find boxes: `*` / `?` make a whole-value glob, anything else is a substring. Case-insensitive. */
export function matches(value, pattern) {
  const wanted = String(pattern || '').trim().toUpperCase();
  if (!wanted) return true;
  const subject = String(value ?? '').toUpperCase();
  if (!/[*?]/.test(wanted)) return subject.includes(wanted);
  return new RegExp(`^${wanted.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's').test(subject);
}

export const cellValue = (row, column) => (column.value ? column.value(row) : row[column.key]);

/** What a cell reads as: used for export, search and tooltips. */
export function cellText(row, column) {
  const value = cellValue(row, column);
  if (value == null) return '';
  if (column.format) { const result = column.format(value, row); return typeof result === 'object' && result ? text(result) : String(result ?? ''); }
  const formatter = formatterFor(column);
  if (formatter) return text(formatter(value));
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'object' ? String(value.text ?? '') : String(value);
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
function sortKey(row, column) {
  const value = cellValue(row, column);
  if (column.numeric) return typeof value === 'number' && Number.isFinite(value) ? value : null;
  const shown = cellText(row, column);
  return shown === '' ? null : shown;
}

/** Serves rows held in memory through the same page() interface as a backend. */
export function localSource(getRows, getColumns) {
  let cache = null;
  const arrange = ({ search, sort, groupBy }) => {
    const rows = getRows();
    const key = JSON.stringify([search, sort, groupBy]);
    if (cache?.rows === rows && cache.key === key) return cache;
    const columns = getColumns();
    const searchable = columns.filter((column) => column.search ?? !column.numeric);
    let list = search ? rows.filter((row) => searchable.some((column) => matches(cellText(row, column), search))) : [...rows];
    const column = sort && columns.find((entry) => entry.key === sort.key);
    if (column) {
      const direction = sort.desc ? -1 : 1;
      const keyed = list.map((row) => [sortKey(row, column), row]);
      // Rows without a value stay last in both directions.
      keyed.sort(([a], [b]) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : direction * (typeof a === 'number' ? a - b : collator.compare(a, b))));
      list = keyed.map((entry) => entry[1]);
    }
    let groups = null;
    if (groupBy) {
      const by = columns.find((entry) => entry.key === groupBy) || { key: groupBy };
      const buckets = new Map();
      for (const row of list) {
        const name = cellText(row, by) || '—';
        if (!buckets.has(name)) buckets.set(name, []);
        buckets.get(name).push(row);
      }
      const summed = columns.filter((entry) => entry.sum);
      let offset = 0;
      groups = [...buckets].sort(([a], [b]) => collator.compare(a, b)).map(([name, members]) => {
        const group = { key: name, count: members.length, offset, sums: Object.fromEntries(summed.map((entry) => [entry.key,
          members.reduce((total, row) => { const value = cellValue(row, entry); return typeof value === 'number' && Number.isFinite(value) ? total + value : total; }, 0)])) };
        offset += members.length;
        return group;
      });
      list = [...buckets].sort(([a], [b]) => collator.compare(a, b)).flatMap((entry) => entry[1]);
    }
    cache = { rows, key, list, groups };
    return cache;
  };
  return {
    page(request) {
      const { list, groups } = arrange(request);
      const pageSize = request.pageSize || PAGE_SIZE;
      let { page } = request;
      let located;
      if (request.locate) { located = list.findIndex(request.locate); page = located < 0 ? 0 : Math.floor(located / pageSize); }
      return { total: list.length, groups, rows: list.slice(page * pageSize, (page + 1) * pageSize), page, located };
    },
    all: (request) => arrange(request).list,
  };
}

const csvCell = (value) => {
  let shown = value == null ? '' : Array.isArray(value) ? value.join(' ') : typeof value === 'object' ? String(value.text ?? JSON.stringify(value)) : String(value);
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(shown)) shown = `'${shown}`; // never a spreadsheet formula
  return /[",\n\r]/.test(shown) ? `"${shown.replace(/"/g, '""')}"` : shown;
};
/** CSV of all rows: raw values (full precision) with the unit in the header. */
export function toCsv(rows, columns) {
  const kept = columns.filter((column) => column.kind !== 'status');
  const units = { cap: 'fF', ohm: 'ohm', um: 'um', amp: 'A', volt: 'V', hertz: 'Hz' };
  const head = kept.map((column) => { const unit = column.unit || units[column.kind]; return csvCell(unit ? `${column.title} (${unit})` : column.title); });
  return `${[head, ...rows.map((row) => kept.map((column) => csvCell(cellValue(row, column))))].map((line) => line.join(',')).join('\n')}\n`;
}
