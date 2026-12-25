// What changed between two readings of a layout file. Pure functions without imports: the layout worker
// runs them off the page, tests run them under node.
//
// scanLayout() walks over the bytes of the JSON once, without parsing it: where every part and every shape
// is, and a 64-bit fingerprint of its text. Parsing costs ten times as much, so the worker then parses the
// shapes in pieces, or after a reload only those that are new. Two shapes are the same when their text is,
// except for the value of `id` (their place in the file); a moved, widened or renamed shape is a removed and
// an added one. Another writer that formats numbers differently makes every shape new: slower, not wrong.

const QUOTE = 34, BACKSLASH = 92, OPEN = 123, CLOSE = 125, LIST = 91, LIST_END = 93, COMMA = 44, COLON = 58;
const SEED_A = 0x811c9dc5 | 0, SEED_B = 0x2545f491 | 0;
const PRIME = 0x01000193, FACTOR = 0x08088405;

const isSpace = (byte) => byte === 32 || byte === 10 || byte === 13 || byte === 9;
class Unexpected extends Error {}

// Walks over one value from `position`; returns the position behind it, its fingerprint in walk.a / walk.b.
const walk = { a: 0, b: 0 };
function skipValue(bytes, position) {
  let a = SEED_A, b = SEED_B, depth = 0, index = position;
  for (; index < bytes.length; index += 1) {
    const byte = bytes[index];
    if (depth === 0 && (byte === COMMA || byte === CLOSE || byte === LIST_END)) break;
    a = Math.imul(a ^ byte, PRIME); b = (Math.imul(b, FACTOR) + byte) | 0;
    if (byte === QUOTE) {
      for (index += 1; bytes[index] !== QUOTE; index += 1) {
        if (index >= bytes.length) throw new Unexpected();
        if (bytes[index] === BACKSLASH) { a = Math.imul(a ^ BACKSLASH, PRIME); index += 1; }
        a = Math.imul(a ^ bytes[index], PRIME); b = (Math.imul(b, FACTOR) + bytes[index]) | 0;
      }
      a = Math.imul(a ^ QUOTE, PRIME);
    } else if (byte === OPEN || byte === LIST) depth += 1;
    else if (byte === CLOSE || byte === LIST_END) depth -= 1;
  }
  if (index >= bytes.length) throw new Unexpected();
  walk.a = a; walk.b = b;
  return index;
}

const BLOCK = 1024;

// Walks over up to BLOCK shapes from `index` (between two of them) into the lists of `found`; returns where it
// stopped: behind the last one, or at the "]". Same walk as above, with the value of `id` left out and noted.
// One flat loop, called again and again: that is what the browser compiles best and soonest, and the time of
// a reload goes here.
function scanBlock(bytes, index, found) {
  const { length } = bytes;
  const { from, to, first, second, ids } = found;
  const stop = found.count + BLOCK;
  let { count } = found;
  let depth = 0, start = 0, id = -1, a = 0, b = 0, key = false;
  for (; index < length; index += 1) {
    const byte = bytes[index];
    if (depth === 0) {
      if (byte === OPEN) { start = index; depth = 1; id = -1; key = true; a = SEED_A; b = SEED_B; } else if (byte === LIST_END) break;
      else if (byte !== COMMA && !isSpace(byte)) throw new Unexpected();
      continue;
    }
    if (byte === QUOTE) {
      if (key && depth === 1) {
        key = false;
        if (bytes[index + 1] === 105 && bytes[index + 2] === 100 && bytes[index + 3] === QUOTE) { // "id"
          let digit = index + 4;
          while (bytes[digit] === COLON || isSpace(bytes[digit])) digit += 1;
          const begin = digit;
          let value = 0;
          while (bytes[digit] >= 48 && bytes[digit] <= 57) { value = value * 10 + bytes[digit] - 48; digit += 1; }
          if (digit > begin && value < 0x7fffffff && (bytes[digit] === COMMA || bytes[digit] === CLOSE || isSpace(bytes[digit]))) {
            id = value;
            index = digit - 1;
            continue;
          }
        }
      }
      index += 1;
      for (let letter = bytes[index]; letter !== QUOTE; index += 1, letter = bytes[index]) {
        if (letter === BACKSLASH) { a = Math.imul(a ^ BACKSLASH, PRIME); index += 1; letter = bytes[index]; }
        if (index >= length) throw new Unexpected();
        a = Math.imul(a ^ letter, PRIME); b = (Math.imul(b, FACTOR) + letter) | 0;
      }
      a = Math.imul(a ^ QUOTE, PRIME);
      continue;
    }
    a = Math.imul(a ^ byte, PRIME); b = (Math.imul(b, FACTOR) + byte) | 0;
    if (byte < COLON) { // digits, points, commas: most of a layout
      if (byte === COMMA && depth === 1) key = true;
    } else if (byte === OPEN || byte === LIST) depth += 1;
    else if (byte === CLOSE || byte === LIST_END) {
      depth -= 1;
      if (depth === 0) {
        from[count] = start; to[count] = index + 1; first[count] = a; second[count] = b; ids[count] = id;
        if (id < 0) found.numbered = false;
        count += 1;
        if (count === stop) { index += 1; break; }
      }
    }
  }
  if (index >= length) throw new Unexpected();
  found.count = count;
  return index;
}

// The list of shapes from its "[" on.
function scanShapes(bytes, position) {
  const names = ['from', 'to', 'first', 'second', 'ids'];
  const found = { count: 0, numbered: true };
  let room = 8 * BLOCK;
  for (const name of names) found[name] = new Int32Array(room);
  let index = position + 1;
  do {
    if (found.count + BLOCK > room) {
      room *= 2;
      for (const name of names) { const larger = new Int32Array(room); larger.set(found[name]); found[name] = larger; }
    }
    index = scanBlock(bytes, index, found);
  } while (bytes[index] !== LIST_END);
  const { count } = found;
  for (const name of names) found[name] = found[name].slice(0, count);
  return { end: index + 1, count, from: found.from, to: found.to, first: found.first, second: found.second, ids: found.numbered && count ? found.ids : null };
}

/**
 * { parts: [{ name, from, to, print }], shapes: { from, to, first, second, ids, count } } of the bytes of a
 * layout JSON, or null when they are not an object with a list of `shapes` (or not JSON): parse it as a
 * whole then. Not a validator: what is parsed later is still checked by JSON.parse.
 */
export function scanLayout(bytes) {
  const decoder = new TextDecoder();
  try {
    let index = bytes[0] === 0xef ? 3 : 0;
    const space = () => { while (isSpace(bytes[index])) index += 1; };
    space();
    if (bytes[index] !== OPEN) return null;
    index += 1;
    const parts = [];
    let shapes = null;
    for (;;) {
      space();
      if (bytes[index] === COMMA) { index += 1; space(); }
      if (bytes[index] === CLOSE) break;
      if (bytes[index] !== QUOTE) return null;
      const nameFrom = index + 1;
      index = bytes.indexOf(QUOTE, nameFrom);
      if (index < 0) return null;
      const name = decoder.decode(bytes.subarray(nameFrom, index));
      if (name.includes('\\') || name === '__proto__') return null;
      index += 1; space();
      if (bytes[index] !== COLON) return null;
      index += 1; space();
      const from = index;
      if (name === 'shapes') {
        if (shapes || bytes[index] !== LIST) return null;
        shapes = scanShapes(bytes, index);
        index = shapes.end;
        parts.push({ name, from, to: index, print: '' });
      } else {
        index = skipValue(bytes, index);
        parts.push({ name, from, to: index, print: `${index - from}:${walk.a >>> 0}:${walk.b >>> 0}` });
      }
    }
    index += 1; space();
    return shapes && index === bytes.length ? { parts, shapes } : null;
  } catch (error) {
    if (error instanceof Unexpected) return null;
    throw error;
  }
}

/**
 * Pairs the shapes of two readings: the unchanged beginning and end of the file first, equal shapes in
 * between in the order of the file.
 * Returns { idMap: Int32Array old index -> new index or -1, added: Int32Array new indices, removed: Int32Array old
 * indices }. before/after: { first, second }, the two halves of the fingerprints.
 */
export function alignShapes(before, after) {
  const oldCount = before.first.length, newCount = after.first.length;
  const same = (first, second) => before.first[first] === after.first[second] && before.second[first] === after.second[second];
  const idMap = new Int32Array(oldCount).fill(-1);
  let start = 0;
  while (start < oldCount && start < newCount && same(start, start)) { idMap[start] = start; start += 1; }
  let oldEnd = oldCount, newEnd = newCount;
  while (oldEnd > start && newEnd > start && same(oldEnd - 1, newEnd - 1)) { oldEnd -= 1; newEnd -= 1; idMap[oldEnd] = newEnd; }
  // The rest by fingerprint: chains of old indices in file order.
  const heads = new Map();
  const next = new Int32Array(oldEnd - start).fill(-1);
  const keyOf = (prints, index) => prints.first[index] * 0x200000 + (prints.second[index] & 0x1fffff);
  for (let index = oldEnd - 1; index >= start; index -= 1) {
    const key = keyOf(before, index);
    const head = heads.get(key);
    if (head !== undefined) next[index - start] = head;
    heads.set(key, index);
  }
  const added = [];
  for (let index = start; index < newEnd; index += 1) {
    const key = keyOf(after, index);
    const old = heads.get(key);
    if (old === undefined || old < 0 || !same(old, index)) { added.push(index); continue; }
    idMap[old] = index;
    heads.set(key, next[old - start]);
  }
  const removed = [];
  for (let index = start; index < oldEnd; index += 1) if (idMap[index] < 0) removed.push(index);
  return { idMap, added: Int32Array.from(added), removed: Int32Array.from(removed) };
}

/**
 * The same map as [first old index, first new index, number of shapes] stretches, in order of the old
 * index. A few numbers after an ordinary edit: this is the form to send to a backend.
 */
export function mapRuns(idMap) {
  const runs = [];
  let current = null;
  for (let index = 0; index < idMap.length; index += 1) {
    const target = idMap[index];
    if (target < 0) { current = null; continue; }
    if (current && target === current[1] + current[2]) current[2] += 1;
    else { current = [index, target, 1]; runs.push(current); }
  }
  return runs;
}

/** Cells and layers of the shapes that came or went: { cells: [...], layers: [...] }, sorted. */
export function changedNames(shapes, cellOf) {
  const cells = new Set(), layers = new Set();
  for (const shape of shapes) { cells.add(cellOf(shape)); layers.add(String(shape.layer || '')); }
  return { cells: [...cells].sort(), layers: [...layers].sort() };
}

// How many shapes a layer has, and its place in the list, say nothing about the stack.
const COUNTS = new Set(['shapeCount', 'connectorCount', 'pinCount', 'purposes', 'index', 'z', 'viaDefinitions']);
const STACK_DATA = ['library', 'profile', 'profileHash', 'dielectrics', 'substrate', 'electricalExtras'];

/**
 * Is anything different that results on unchanged shapes depend on: heights, roles or electrical data of a
 * layer both readings have, dielectrics, the profile? A layer more or less counts only while the heights are
 * not given, because the viewer then spreads the layers itself.
 */
export function stackChanged(before, after) {
  const facts = (value) => JSON.stringify(value, (key, item) => (COUNTS.has(key) ? undefined : item));
  const layersOf = (layout) => new Map((Array.isArray(layout.layers) ? layout.layers : []).map((layer) => [String(layer?.name ?? ''), layer]));
  const technologyOf = (layout) => STACK_DATA.map((name) => layout.technology?.[name] ?? null);
  if (facts(technologyOf(before)) !== facts(technologyOf(after))) return true;
  const old = layersOf(before), now = layersOf(after);
  let given = true, sameSet = old.size === now.size;
  for (const [name, layer] of now) {
    if (!(layer?.zBottomUm != null && layer?.zTopUm != null)) given = false;
    if (!old.has(name)) sameSet = false;
    else if (facts(old.get(name)) !== facts(layer)) return true;
  }
  return !given && !sameSet;
}
