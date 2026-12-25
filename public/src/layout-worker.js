// Off-main-thread layout reader: fetches (or reads a dropped file), decompresses and parses the
// layout JSON here, then hands it to the page in pieces. The page only deserialises each piece, in
// separate tasks, so a large layout no longer freezes the UI for the whole JSON.parse.
//
// When the page has a former reading of the file on screen it sends its fingerprints along, and gets only
// what is new (layout-delta.js): only that is parsed, too.
//
// Request: { url | file, baseline?: prints of the former reading }
// Messages to the page:
//   { type: 'header', data, shapeCount, same }   the layout object with `shapes: null` (or the whole value
//                                          when it is not an object with a shapes array); `same`: names of
//                                          the parts left out (null) because they are as before
//   { type: 'delta', idMap, added, removed, items, ids }   instead of 'shapes': the pairing, the added
//                                          shapes, and the `id` of every shape (null when they have none)
//   { type: 'shapes', offset, items }      consecutive slices of `shapes`
//   { type: 'prints', prints, timing }     fingerprints of this reading, for the next one; milliseconds
//                                          spent on fetching and on scanning
//   { type: 'done' }
//   { type: 'error', stage, message, status? }   stage: 'fetch' | 'status' | 'decode' | 'read' | 'gzip' | 'format'
import { alignShapes, scanLayout } from './layout-delta.js';

const CHUNK = 4096;
// Parts beside the shapes that are worth not reading and sending again.
const PARTS = ['instances', 'pins', 'connections', 'deviceScopes', 'labels', 'layers', 'technology', 'sourceViews', 'traceRules'];
// More than half of the shapes (of a layout of any size) is another layout, not a change.
const DELTA_LIMIT = 0.5;
const DELTA_ALWAYS = 2000;

async function readSource(request) {
  if (request.url) {
    let response;
    try {
      // The local server answers with the packed sidecar and says so; others ignore the header.
      response = await fetch(request.url, { cache: 'default', ...(typeof DecompressionStream === 'function' ? { headers: { 'x-vl3d-packed': '1' } } : {}) });
    } catch (error) {
      throw Object.assign(new Error(error.message), { stage: 'fetch' });
    }
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { stage: 'status', status: response.status });
    try {
      if (response.headers.get('x-vl3d-packed') === 'gzip') return new Uint8Array(await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw Object.assign(new Error(error.message), { stage: 'decode' });
    }
  }
  const file = request.file;
  if (/\.gz$/i.test(file.name) && typeof DecompressionStream !== 'function') throw Object.assign(new Error('no gzip support'), { stage: 'gzip' });
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    if (/\.gz$/i.test(file.name)) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
  } catch (error) {
    throw Object.assign(new Error(error.message), { stage: 'read' });
  }
  if (!/^\s*[[{]/.test(new TextDecoder().decode(bytes.subarray(0, 64)))) throw Object.assign(new Error('not JSON'), { stage: 'format' });
  return bytes;
}

// Reads a scanned layout piece by piece and sends it; see the messages above.
function sendScanned(bytes, scan, baseline, timing) {
  const decoder = new TextDecoder();
  const { shapes, parts } = scan;
  const prints = { first: shapes.first, second: shapes.second, parts: Object.fromEntries(parts.map((part) => [part.name, part.print])) };
  const text = (from, to) => decoder.decode(bytes.subarray(from, to));
  const parse = (from, to) => JSON.parse(`[${text(shapes.from[from], shapes.to[to - 1])}]`);
  let pairing = baseline ? alignShapes(baseline, prints) : null;
  if (pairing && pairing.added.length > Math.max(DELTA_ALWAYS, shapes.count * DELTA_LIMIT)) pairing = null;
  const same = pairing ? PARTS.filter((name) => prints.parts[name] && prints.parts[name] === baseline.parts[name]) : [];
  // Keep the key order of the original object (`shapes` stays in its slot as null until the page fills
  // it): the layout is later serialised again for the physical tracer, whose source digest binds the
  // exact JSON text.
  const data = {};
  for (const { name, from, to } of parts) data[name] = name === 'shapes' || same.includes(name) ? null : JSON.parse(text(from, to));
  self.postMessage({ type: 'header', data, shapeCount: shapes.count, same });
  if (pairing) {
    const { idMap, added, removed } = pairing;
    const items = [];
    for (let start = 0; start < added.length;) { // neighbours are read together
      let end = start + 1;
      while (end < added.length && added[end] === added[end - 1] + 1 && end - start < CHUNK) end += 1;
      for (const shape of parse(added[start], added[end - 1] + 1)) items.push(shape);
      start = end;
    }
    self.postMessage({ type: 'delta', idMap, added, removed, items, ids: shapes.ids },
      [idMap.buffer, added.buffer, removed.buffer, ...(shapes.ids ? [shapes.ids.buffer] : [])]);
  } else {
    for (let offset = 0; offset < shapes.count; offset += CHUNK) {
      self.postMessage({ type: 'shapes', offset, items: parse(offset, Math.min(shapes.count, offset + CHUNK)) });
    }
  }
  self.postMessage({ type: 'prints', prints, timing }, [prints.first.buffer, prints.second.buffer]);
}

self.onmessage = async (event) => {
  const request = event.data || {};
  try {
    const startedAt = performance.now();
    const bytes = await readSource(request);
    const readAt = performance.now();
    try {
      const scan = scanLayout(bytes);
      if (scan) sendScanned(bytes, scan, request.baseline, { fetchMs: readAt - startedAt, scanMs: performance.now() - readAt });
      else { // not a layout object, or damaged: the page says what is wrong with it
        const value = JSON.parse(new TextDecoder().decode(bytes));
        self.postMessage({ type: 'header', data: value, shapeCount: -1 });
      }
    } catch (error) {
      throw Object.assign(new Error(error.message), { stage: 'decode' });
    }
    self.postMessage({ type: 'done' });
  } catch (error) {
    self.postMessage({ type: 'error', stage: error.stage || 'decode', status: error.status || 0, message: String(error.message || error) });
  }
};
