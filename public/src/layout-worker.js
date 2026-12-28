// Off-main-thread layout reader: fetches (or reads a dropped file), decompresses and parses the
// layout JSON here, then hands it to the page in pieces. The page only deserialises each piece, in
// separate tasks, so a large layout no longer freezes the UI for the whole JSON.parse.
//
// When the page has a former reading of the file on screen it sends its fingerprints along, and gets only
// what is new (layout-delta.js): only that is parsed, too.
//
// The exporter of OA layouts even writes down what it changed: with `deltaUrl` that is asked for first, and the
// layout itself is not read at all (tools/oa_session.py, docs/LAYOUT_JSON.md).
//
// Request: { url | file, baseline?: prints of the former reading, deltaUrl? }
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

// The browser drops the compiled scan when a few collections of memory pass without using it, and a reading of a large
// file is just that; compiling it again takes longer than the scan. So some shapes of the last reading are scanned
// now and then while the next one arrives.
const SAMPLE_BYTES = 1 << 18, SAMPLE_EVERY_MS = 20;
let sample = null;
function keepSample(bytes, shapes) {
  let count = 0;
  while (count < shapes.count && shapes.to[count] - shapes.from[0] < SAMPLE_BYTES) count += 1;
  if (!count) return;
  const part = bytes.subarray(shapes.from[0], shapes.to[count - 1]), head = new TextEncoder().encode('{"shapes":[');
  sample = new Uint8Array(head.length + part.length + 2);
  sample.set(head);
  sample.set(part, head.length);
  sample.set([93, 125], head.length + part.length); // ]}
}
async function readSource(request) {
  const timer = sample && setInterval(() => scanLayout(sample), SAMPLE_EVERY_MS);
  try { return await readBytes(request); } finally { clearInterval(timer); }
}

async function readBytes(request) {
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
  keepSample(bytes, shapes);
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

// Applies the changes an export wrote down; false when there are none that fit the former reading.
async function sendWrittenDelta(request) {
  const { baseline } = request;
  let bytes;
  const startedAt = performance.now();
  try {
    const response = await fetch(request.deltaUrl, { cache: 'no-store' });
    if (response.status !== 200) return false;
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch { return false; }
  const readAt = performance.now();
  const scan = scanLayout(bytes);
  const part = scan?.parts.find(({ name }) => name === 'vl3dDelta');
  if (!part) return false;
  const text = (from, to) => new TextDecoder().decode(bytes.subarray(from, to));
  const { schema, shapeCount, runs, removed, added, same, keys } = JSON.parse(text(part.from, part.to));
  const kept = runs.reduce((sum, run) => sum + run[2], 0);
  if (schema !== 'vl3d.layout-delta.v1' || kept + removed.length !== baseline.first.length || kept + added.length !== shapeCount || scan.shapes.count !== added.length) return false;
  const idMap = new Int32Array(baseline.first.length).fill(-1);
  const prints = { first: new Int32Array(shapeCount), second: new Int32Array(shapeCount), parts: {} };
  for (const [from, to, count] of runs) {
    for (let index = 0; index < count; index += 1) idMap[from + index] = to + index;
    prints.first.set(baseline.first.subarray(from, from + count), to);
    prints.second.set(baseline.second.subarray(from, from + count), to);
  }
  added.forEach((index, order) => { prints.first[index] = scan.shapes.first[order]; prints.second[index] = scan.shapes.second[order]; });
  const parts = new Map(scan.parts.map((item) => [item.name, item]));
  const data = {};
  for (const name of keys) {
    const item = name === 'shapes' ? null : parts.get(name);
    if (!item && name !== 'shapes' && !same.includes(name)) return false;
    data[name] = item ? JSON.parse(text(item.from, item.to)) : null;
    if (name !== 'shapes') prints.parts[name] = item ? item.print : baseline.parts[name];
  }
  const items = added.length ? JSON.parse(`[${text(scan.shapes.from[0], scan.shapes.to[added.length - 1])}]`) : [];
  const timing = { fetchMs: readAt - startedAt, scanMs: performance.now() - readAt, written: true };
  self.postMessage({ type: 'header', data, shapeCount, same });
  self.postMessage({ type: 'delta', idMap, added: Int32Array.from(added), removed: Int32Array.from(removed), items, ids: null }, [idMap.buffer]);
  self.postMessage({ type: 'prints', prints, timing }, [prints.first.buffer, prints.second.buffer]);
  return true;
}

self.onmessage = async (event) => {
  const request = event.data || {};
  try {
    if (request.deltaUrl && request.baseline && await sendWrittenDelta(request)) {
      self.postMessage({ type: 'done' });
      return;
    }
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
