// Off-main-thread layout reader: fetches (or reads a dropped file), decompresses and parses the
// layout JSON here, then hands it to the page in pieces. The page only deserialises each piece, in
// separate tasks, so a large layout no longer freezes the UI for the whole JSON.parse.
//
// Messages to the page:
//   { type: 'header', data, shapeCount }   the layout object with `shapes: null` (or the whole value
//                                          when it is not an object with a shapes array)
//   { type: 'shapes', offset, items }      consecutive slices of `shapes`
//   { type: 'done' }
//   { type: 'error', stage, message, status? }   stage: 'fetch' | 'status' | 'decode' | 'read' | 'gzip' | 'format'
const CHUNK = 16384;

async function readSource(request) {
  if (request.url) {
    let response;
    try {
      response = await fetch(request.url, { cache: 'default' });
    } catch (error) {
      throw Object.assign(new Error(error.message), { stage: 'fetch' });
    }
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { stage: 'status', status: response.status });
    try {
      return await response.text();
    } catch (error) {
      throw Object.assign(new Error(error.message), { stage: 'decode' });
    }
  }
  const file = request.file;
  if (/\.gz$/i.test(file.name) && typeof DecompressionStream !== 'function') throw Object.assign(new Error('no gzip support'), { stage: 'gzip' });
  let text;
  try {
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (/\.gz$/i.test(file.name)) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    text = new TextDecoder().decode(bytes);
  } catch (error) {
    throw Object.assign(new Error(error.message), { stage: 'read' });
  }
  if (!/^\s*[[{]/.test(text)) throw Object.assign(new Error('not JSON'), { stage: 'format' });
  return text;
}

self.onmessage = async (event) => {
  const request = event.data || {};
  try {
    const text = await readSource(request);
    let value;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw Object.assign(new Error(error.message), { stage: 'decode' });
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.shapes)) {
      self.postMessage({ type: 'header', data: value, shapeCount: -1 });
      self.postMessage({ type: 'done' });
      return;
    }
    // Keep the key order of the original object (`shapes` stays in its slot as null until the page
    // fills it): the layout is later serialised again for the physical tracer, whose source digest
    // binds the exact JSON text.
    const shapes = value.shapes;
    const header = {};
    for (const key of Object.keys(value)) header[key] = key === 'shapes' ? null : value[key];
    self.postMessage({ type: 'header', data: header, shapeCount: shapes.length });
    for (let offset = 0; offset < shapes.length; offset += CHUNK) {
      self.postMessage({ type: 'shapes', offset, items: shapes.slice(offset, offset + CHUNK) });
      shapes.fill(null, offset, offset + CHUNK); // let the worker's copy go as the page takes over
    }
    self.postMessage({ type: 'done' });
  } catch (error) {
    self.postMessage({ type: 'error', stage: error.stage || 'decode', status: error.status || 0, message: String(error.message || error) });
  }
};
