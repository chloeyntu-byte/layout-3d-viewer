// Unified search over pins, hierarchy modules, named nets, text labels, layers and master cells.
// Pure functions: no DOM and no Three.js, so the ranking can be tested on its own.
//
// Query syntax (case-insensitive):
//   text        fuzzy: exact > prefix > substring > separator-insensitive (vdd_core ~ vddcore)
//               > path substring > subsequence with word-boundary bonus
//   a*b, a?c    wildcards on the name (`*` any run, `?` one character); matched on the full
//               "scope/name" path as a weaker fallback
//   p: m: n: t: l: c:   kind filter prefix: pin, module, net, text label, layer, master cell
//                       (e.g. `n:OUT*`, `p:clk`, `c:nmos`)

export const KIND_PREFIX = { p: 'pin', m: 'module', n: 'net', t: 'label', l: 'layer', c: 'master' };
export const SEARCH_KINDS = ['pin', 'module', 'net', 'label', 'master', 'layer'];
const BASE_KIND_ORDER = { pin: 0, module: 1, net: 2, label: 3, master: 4, layer: 5 };
const SEPARATORS = /[\s_\-./:<>[\]()|]+/g;

function lower(value) {
  return String(value ?? '').toLocaleLowerCase();
}

function leafName(path) {
  const text = String(path || '');
  const slash = text.lastIndexOf('/');
  return slash >= 0 ? text.slice(slash + 1) : text;
}

// 32-bit "which characters occur" mask: a-z -> bits 0..25, digits share bits 26..30, the rest bit 31.
// A query whose mask has a bit the entry lacks cannot be a subsequence of it.
function charMask(text) {
  let mask = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 97 && code <= 122) mask |= 1 << (code - 97);
    else if (code >= 48 && code <= 57) mask |= 1 << (26 + ((code - 48) % 5));
    else if (code !== 32 && code !== 95 && code !== 45 && code !== 46 && code !== 47) mask |= 1 << 31;
  }
  return mask;
}

function compact(text) {
  return text.replace(SEPARATORS, '');
}

function makeEntry(kind, name, scope, detail, topLevel, ref, extraHaystack = '') {
  const nameLower = lower(name);
  const scopeLower = lower(scope);
  const compactName = compact(nameLower);
  return {
    kind, name, scope, detail, topLevel, ref,
    nameLower,
    compactName,
    mask: charMask(nameLower),
    haystack: `${nameLower} ${scopeLower}${extraHaystack ? ` ${lower(extraHaystack)}` : ''}`,
    pathLower: scopeLower ? `${scopeLower}/${nameLower}` : nameLower,
  };
}

// `extras`: { labels?: [{text, layer, x, y, hierPath}], layers?: [{name, shapeCount?}],
//             masters?: [{key, cell, library, count}] }. All optional.
// `former`: the search index of the layout before; its rows of pins and modules go on when those are the same.
export function buildSearchIndex(index, extras = {}, former = null) {
  const entries = [];
  const counts = { pin: 0, module: 0, net: 0, label: 0, master: 0, layer: 0 };
  if (!index) return { entries, counts, hasPins: false };
  const rootPath = index.rootPath || '';
  const kept = former?.pins === index.pins && former?.instancesByPath === index.instancesByPath ? former.counts.pin + former.counts.module : 0;
  for (let position = 0; position < kept; position += 1) entries.push(former.entries[position]);
  const seenPins = new Set();
  if (!kept) for (const pin of index.pins || []) {
    const name = pin.terminal || pin.name || '';
    if (!name) continue;
    // One row per terminal and scope; extra figures of the same pin add nothing to the list.
    const pinKey = `${pin.hierPath || ''}|${name}`;
    if (seenPins.has(pinKey)) continue;
    seenPins.add(pinKey);
    entries.push(makeEntry('pin', name, pin.hierPath || '', pin.layer || '', (pin.hierPath || '') === rootPath, pin));
  }
  if (!kept) for (const [path, instance] of index.instancesByPath || []) {
    if (!path || path === rootPath) continue;
    const name = instance.name || leafName(path);
    const master = instance.master?.cell || '';
    entries.push(makeEntry('module', name, path, master, (instance.depth || 1) <= 1, path, master));
  }
  for (const row of index.netRows || []) {
    if (!row.net) continue;
    entries.push(makeEntry('net', row.net, row.path || '', `${row.shapeCount || 0}`, (row.path || '') === rootPath, row.key));
  }
  const seenLabels = new Set();
  for (const label of extras.labels || []) {
    const text = String(label?.text ?? '').trim();
    if (!text) continue;
    const key = `${text}|${label.layer}|${label.x}|${label.y}|${label.hierPath || ''}`;
    if (seenLabels.has(key)) continue;
    seenLabels.add(key);
    const scope = label.hierPath || '';
    entries.push(makeEntry('label', text, scope, String(label.layer || ''), !scope || scope === rootPath, label));
  }
  for (const master of extras.masters || []) {
    if (!master?.cell) continue;
    entries.push(makeEntry('master', master.cell, master.library || '', `${master.count || 0} instance${master.count === 1 ? '' : 's'}`, true, master.key));
  }
  for (const layer of extras.layers || []) {
    if (!layer?.name) continue;
    entries.push(makeEntry('layer', layer.name, '', layer.shapeCount != null ? `${layer.shapeCount} shapes` : '', true, layer.name, layer.alias || ''));
  }
  for (const entry of entries) counts[entry.kind] += 1;
  return { entries, counts, hasPins: counts.pin > 0, text: concatenated(entries, former, kept), pins: index.pins, instancesByPath: index.instancesByPath };
}

// One newline-joined string per searchable field: a substring query is a few native indexOf scans
// over these instead of one string test per entry, and a hit maps back to its entry by offset.
// The first `kept` entries are those of `former`.
function concatenated(entries, former, kept) {
  const join = (field, before) => {
    const offsets = new Uint32Array(entries.length + 1);
    let length = 0;
    if (kept) { offsets.set(before.offsets.subarray(0, kept)); length = before.offsets[kept]; }
    const parts = new Array(entries.length - kept), start = length;
    for (let position = kept; position < entries.length; position += 1) {
      offsets[position] = length;
      const value = entries[position][field].replace(/\n/g, ' ');
      parts[position - kept] = value;
      length += value.length + 1;
    }
    offsets[entries.length] = length;
    if (kept) parts.unshift(before.text.slice(0, start - 1));
    return { text: parts.join('\n'), offsets };
  };
  return { name: join('nameLower', former?.text?.name), compact: join('compactName', former?.text?.compact), haystack: join('haystack', former?.text?.haystack) };
}

function entryAt(offsets, position) {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (offsets[middle] <= position) low = middle; else high = middle - 1;
  }
  return low;
}

// Calls visit(entryPosition) once per entry whose field contains `needle` (needle has no newline).
function scanField(field, needle, visit) {
  if (!needle) return;
  const { text, offsets } = field;
  for (let found = text.indexOf(needle); found >= 0;) {
    const position = entryAt(offsets, found);
    visit(position);
    // Continue after this entry: one visit per entry.
    found = text.indexOf(needle, offsets[position + 1]);
  }
}

// Splits an optional kind prefix off the query.
export function parseQuery(text) {
  const raw = String(text ?? '').trim();
  const match = raw.match(/^([pmntlc]):\s*(.*)$/i);
  const kind = match ? KIND_PREFIX[match[1].toLowerCase()] : '';
  const body = lower(match ? match[2] : raw).trim();
  const wildcard = /[*?]/.test(body);
  return { kind, text: body, wildcard, raw };
}

const regexCache = new Map();
function wildcardRegex(text) {
  let regex = regexCache.get(text);
  if (!regex) {
    const source = text.split('').map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
    regex = new RegExp(`^${source}$`);
    if (regexCache.size > 64) regexCache.clear();
    regexCache.set(text, regex);
  }
  return regex;
}

// Subsequence score of `query` in `name` (both lower case): lower is better, Infinity = no match.
// Characters right after a separator / at a lowercase->digit boundary or at the start are cheap; gaps cost.
function isBoundary(name, position) {
  if (position === 0) return true;
  const previous = name.charCodeAt(position - 1);
  const current = name.charCodeAt(position);
  const previousAlnum = (previous >= 97 && previous <= 122) || (previous >= 48 && previous <= 57);
  if (!previousAlnum) return true;
  const previousDigit = previous >= 48 && previous <= 57;
  const currentDigit = current >= 48 && current <= 57;
  return previousDigit !== currentDigit;
}

function subsequenceCost(query, name) {
  let position = 0;
  let cost = 0;
  let last = -1;
  for (let index = 0; index < query.length; index += 1) {
    const char = query[index];
    if (char === ' ' || char === '_' || char === '-') continue;
    const found = name.indexOf(char, position);
    if (found < 0) return Infinity;
    if (last >= 0 && found !== last + 1) cost += isBoundary(name, found) ? 0.35 : 1;
    else if (last < 0 && found > 0) cost += isBoundary(name, found) ? 0.2 : 0.8;
    last = found;
    position = found + 1;
  }
  return cost / Math.max(1, query.length);
}

// Positions in `name` (original case, same length as its lower-case form) to highlight.
export function matchRanges(entry, parsed) {
  const query = typeof parsed === 'string' ? parseQuery(parsed) : parsed;
  const name = entry.nameLower;
  const text = query.text;
  if (!text) return [];
  if (query.wildcard) {
    const ranges = [];
    let position = 0;
    for (const part of text.split(/[*?]+/).filter(Boolean)) {
      const found = name.indexOf(part, position);
      if (found < 0) break;
      ranges.push([found, found + part.length]);
      position = found + part.length;
    }
    return ranges;
  }
  const direct = name.indexOf(text);
  if (direct >= 0) return [[direct, direct + text.length]];
  // Separator-insensitive or subsequence: mark each matched character, merge neighbours.
  const marks = [];
  let position = 0;
  for (const char of compact(text)) {
    let found = -1;
    // Prefer a word-boundary occurrence when one exists before the next plain occurrence.
    for (let probe = name.indexOf(char, position); probe >= 0; probe = name.indexOf(char, probe + 1)) {
      if (found < 0) found = probe;
      if (probe === position || isBoundary(name, probe)) { found = probe; break; }
      if (probe - position > 24) break;
    }
    if (found < 0) return [];
    marks.push(found);
    position = found + 1;
  }
  const ranges = [];
  for (const mark of marks) {
    const previous = ranges[ranges.length - 1];
    if (previous && previous[1] === mark) previous[1] = mark + 1;
    else ranges.push([mark, mark + 1]);
  }
  return ranges;
}

function scoreEntry(entry, query, queryCompact, queryMask) {
  const name = entry.nameLower;
  if (query.wildcard) {
    const regex = wildcardRegex(query.text);
    if (regex.test(name)) return query.text.replace(/[*?]/g, '') === name ? 0 : 1;
    if (regex.test(entry.pathLower)) return 3;
    return Infinity;
  }
  const text = query.text;
  if (name === text) return 0;
  if (name.startsWith(text)) return 1;
  if (name.includes(text)) return 2;
  if (queryCompact && entry.compactName.includes(queryCompact)) return entry.compactName.startsWith(queryCompact) ? 2.2 : 2.4;
  if (entry.haystack.includes(text)) return 3;
  if (queryCompact.length < 2 || (queryMask & ~entry.mask) !== 0) return Infinity;
  const cost = subsequenceCost(queryCompact, name);
  return cost === Infinity ? Infinity : 4 + cost;
}

// Full search: `{ items: [{ entry, score }], total, counts: { kind: matches } }`.
// `perKind`: rows per kind (default 6); `expanded`: kinds shown in full (up to `maxRows`).
export function searchEntries(searchIndex, text, options = {}) {
  const query = typeof text === 'object' && text ? text : parseQuery(text);
  const counts = { pin: 0, module: 0, net: 0, label: 0, master: 0, layer: 0 };
  if (!query.text || !searchIndex?.entries?.length) return { items: [], total: 0, counts, query };
  const perKind = options.perKind ?? 6;
  const maxRows = options.maxRows ?? 200;
  const expanded = options.expanded instanceof Set ? options.expanded : new Set(options.expanded || []);
  const kindOrder = { ...BASE_KIND_ORDER };
  // Without pins, text labels are the names users look for: rank them with pins.
  if (!searchIndex.hasPins) kindOrder.label = 0;
  const queryCompact = compact(query.text.replace(/[*?]/g, ''));
  const queryMask = charMask(queryCompact);
  // Matches are ranked through one packed numeric key per match (score, top level, kind, name length,
  // entry position) and a native typed-array sort: no comparator calls, so 10 000+ matches stay cheap.
  const entries = searchIndex.entries;
  const keys = [];
  const add = (position, score) => {
    const entry = entries[position];
    counts[entry.kind] += 1;
    const rank = ((Math.min(8191, Math.round(score * 1000)) * 2 + (entry.topLevel ? 0 : 1)) * 8 + kindOrder[entry.kind]) * 512
      + Math.min(511, entry.name.length);
    keys.push(rank * 2097152 + position);
  };
  let capped = false;
  const fast = searchIndex.text && !query.wildcard;
  if (fast) {
    // Substring tiers through the joined fields; `seen` keeps each entry in its best tier.
    const seen = new Uint8Array(entries.length);
    const text = query.text;
    const tier = (field, needle, scoreOf) => scanField(field, needle, (position) => {
      if (seen[position]) return;
      const entry = entries[position];
      if (query.kind && entry.kind !== query.kind) return;
      seen[position] = 1;
      add(position, scoreOf(entry));
    });
    if (!text.includes('\n')) {
      tier(searchIndex.text.name, text, (entry) => (entry.nameLower === text ? 0 : entry.nameLower.startsWith(text) ? 1 : 2));
      tier(searchIndex.text.compact, queryCompact, (entry) => (entry.compactName.startsWith(queryCompact) ? 2.2 : 2.4));
      tier(searchIndex.text.haystack, text, () => 3);
    }
    // Subsequence tier only while direct hits are scarce: with hundreds of substring matches the
    // loose tail adds noise, and it is the only per-entry pass.
    if (keys.length < (options.fuzzyBelow ?? 300) && queryCompact.length >= 2) {
      // Capped: a query that loosely matches most names cannot rank them usefully anyway.
      const cap = keys.length + (options.fuzzyCap ?? 2000);
      for (let position = 0; position < entries.length; position += 1) {
        if (keys.length >= cap) { capped = true; break; }
        if (seen[position]) continue;
        const entry = entries[position];
        if ((query.kind && entry.kind !== query.kind) || (queryMask & ~entry.mask) !== 0) continue;
        const cost = subsequenceCost(queryCompact, entry.nameLower);
        if (cost !== Infinity) add(position, 4 + cost);
      }
    }
  } else {
    for (let position = 0; position < entries.length; position += 1) {
      const entry = entries[position];
      if (query.kind && entry.kind !== query.kind) continue;
      const score = scoreEntry(entry, query, queryCompact, queryMask);
      if (score !== Infinity) add(position, score);
    }
  }
  const sorted = Float64Array.from(keys).sort();
  const shown = { pin: 0, module: 0, net: 0, label: 0, master: 0, layer: 0 };
  const items = [];
  for (let order = 0; order < sorted.length && items.length < maxRows; order += 1) {
    const key = sorted[order];
    const position = key % 2097152;
    const entry = entries[position];
    const kind = entry.kind;
    const limit = expanded.has(kind) || query.kind ? maxRows : perKind;
    if (shown[kind] >= limit) continue;
    shown[kind] += 1;
    items.push({ entry, score: Math.floor(key / 2097152 / 512 / 8 / 2) / 1000 });
  }
  return { items, total: keys.length, capped, counts, shown, query };
}

// Every matching entry of one kind (for "select all matches"), best first, capped.
export function allMatches(searchIndex, text, kind, cap = 1000) {
  const query = parseQuery(text);
  const result = searchEntries(searchIndex, { ...query, kind: query.kind || kind }, { maxRows: cap });
  return result.items.map((item) => item.entry).filter((entry) => entry.kind === kind);
}

// Backwards-compatible: a flat list of entries, `limitPerKind` per kind.
export function querySearchIndex(searchIndex, text, limitPerKind = 8) {
  return searchEntries(searchIndex, text, { perKind: limitPerKind }).items.map((item) => item.entry);
}

// ---- recently used ------------------------------------------------------------------------------
export function recentKey(entry) {
  return `${entry.kind}|${entry.scope || ''}|${entry.name}`;
}

// New list with `entry` first (stored as plain { kind, name, scope }), deduplicated, at most `max`.
export function pushRecent(list, entry, max = 8) {
  const item = { kind: entry.kind, name: entry.name, scope: entry.scope || '' };
  const key = recentKey(item);
  return [item, ...(Array.isArray(list) ? list : []).filter((other) => other && recentKey(other) !== key)].slice(0, max);
}

// Resolves stored recents against the current index (entries that no longer exist are dropped).
export function resolveRecents(searchIndex, list) {
  if (!Array.isArray(list) || !searchIndex?.entries?.length) return [];
  const wanted = new Map(list.map((item, order) => [recentKey(item), order]));
  const found = [];
  for (const entry of searchIndex.entries) {
    const order = wanted.get(recentKey(entry));
    if (order !== undefined) { found.push({ entry, order }); wanted.delete(recentKey(entry)); }
    if (!wanted.size) break;
  }
  return found.sort((a, b) => a.order - b.order).map((item) => item.entry);
}
