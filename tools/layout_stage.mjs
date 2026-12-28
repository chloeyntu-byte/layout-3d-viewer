// Checks a freshly made layout JSON (and its gzip sidecar) and writes it next to its destination, in a
// worker thread: reading, unpacking and parsing a hundred megabytes would otherwise stop the server from
// answering anything for seconds. What is checked is what is written. The server renames the files.
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, openSync, readFileSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { scanLayout } from '../public/src/layout-delta.js';

const LISTS = ['shapes', 'instances', 'pins', 'connections'];
const LARGE = [...LISTS, 'labels', 'deviceScopes'];

export function regularFileBuffer(path, maximumBytes, label) {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink !== 1) {
    throw new Error(`${label} must be one regular, non-linked file`);
  }
  if (metadata.size <= 0 || metadata.size > maximumBytes) {
    throw new Error(`${label} has an invalid size: ${metadata.size}`);
  }
  const buffer = readFileSync(path);
  if (buffer.length !== metadata.size) throw new Error(`${label} changed while being read`);
  return buffer;
}

export function parseJsonBuffer(buffer, label) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

/** Writes `buffer` to a new private file beside `destination`; returns its name. */
export function createExclusiveTemporary(destination, buffer) {
  const temporary = `${destination}.tmp-${randomBytes(12).toString('hex')}`;
  let descriptor;
  try {
    descriptor = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(descriptor, buffer, offset, buffer.length - offset);
    closeSync(descriptor);
    descriptor = undefined;
    return temporary;
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try { unlinkSync(temporary); } catch { /* Nothing to clean. */ }
    throw error;
  }
}

function readPair({ json, gzip, maxJsonBytes, maxGzipBytes }) {
  const jsonBuffer = regularFileBuffer(json, maxJsonBytes, 'layout JSON');
  const gzipBuffer = regularFileBuffer(gzip, maxGzipBytes, 'layout gzip');
  if (!gunzipSync(gzipBuffer, { maxOutputLength: maxJsonBytes }).equals(jsonBuffer)) throw new Error('Layout JSON and gzip outputs differ');
  return { jsonBuffer, gzipBuffer };
}

// The sidecar is written last: it is served only when it is not older than the JSON.
function writePair(directory, json, gzip) {
  const files = [];
  try {
    for (const [buffer, suffix] of [[json, ''], [gzip, '.gz']]) files.push([createExclusiveTemporary(`${directory}/.layout${suffix}`, buffer), suffix]);
  } catch (error) {
    for (const [temporary] of files) try { unlinkSync(temporary); } catch { /* gone */ }
    throw error;
  }
  return files;
}

/** The layout without its long lists, with their real lengths in `lengths`; the server judges the rest. */
function summary(layout) {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) throw new Error('Layout JSON must be an object');
  for (const field of [...LISTS, 'layers']) if (!Array.isArray(layout[field])) throw new Error(`Layout JSON ${field} must be an array`);
  for (const field of LISTS) if (layout[`${field.slice(0, -1)}Count`] !== layout[field].length) throw new Error(`Layout JSON ${field.slice(0, -1)}Count is invalid`);
  return Object.fromEntries(Object.entries(layout).filter(([key]) => !LARGE.includes(key)));
}

const tasks = {
  // { json, gzip, maxJsonBytes, maxGzipBytes, directory } -> { layout, files: [[temporary, suffix], ...] }
  check(job) {
    const { jsonBuffer, gzipBuffer } = readPair(job);
    const layout = summary(parseJsonBuffer(jsonBuffer, 'layout JSON'));
    return { layout, files: writePair(job.directory, jsonBuffer, gzipBuffer) };
  },
  // Files another account may have written: { files: [{ path, maxBytes, suffix, json, optional }], uid, directory }
  // -> { files: [[temporary, suffix], ...] }. Only regular files of that account; JSON has to look complete.
  // The kernel copies: a hundred megabytes need not pass through here.
  copy(job) {
    const files = [];
    try {
      for (const { path, maxBytes, suffix, json, optional } of job.files) {
        let descriptor;
        try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) { if (optional && error.code === 'ENOENT') continue; throw error; }
        try {
          const metadata = fstatSync(descriptor);
          if (!metadata.isFile() || metadata.nlink !== 1 || metadata.uid !== job.uid || metadata.size <= 0 || metadata.size > maxBytes) throw new Error(`Exported file${suffix ? ` ${suffix}` : ''} is not usable`);
          const temporary = createExclusiveTemporary(`${job.directory}/.layout${suffix}`, Buffer.alloc(0));
          files.push([temporary, suffix]);
          copyFileSync(`/proc/self/fd/${descriptor}`, temporary);
          if (metadata.uid !== process.getuid()) chownSync(temporary, process.getuid(), process.getgid()); // copyFile takes over the owner
          chmodSync(temporary, 0o600);
          const copy = openSync(temporary, constants.O_RDONLY);
          try {
            const { size } = fstatSync(copy), first = Buffer.alloc(1), last = Buffer.alloc(8);
            readSync(copy, first, 0, 1, 0); readSync(copy, last, 0, 8, Math.max(0, size - 8));
            if (size !== metadata.size) throw new Error('Exported file changed while being copied');
            if (json && !(first[0] === 0x7b && last.toString('latin1').trimEnd().endsWith('}'))) throw new Error('Exported layout is not a complete JSON object');
          } finally { closeSync(copy); }
        } finally { closeSync(descriptor); }
      }
    } catch (error) {
      for (const [temporary] of files) try { unlinkSync(temporary); } catch { /* gone */ }
      throw error;
    }
    return { files };
  },
  // A layout JSON as input: { source, file, maxJsonBytes, directory } -> as check(), or { refused: true } when
  // anything about it is unusual; tools/import_stream_layout.py then finds the words for it. The file is
  // parsed to check it, but its shapes are copied as they are written instead of being written again.
  adopt(job) {
    const original = readFileSync(job.source);
    let bytes, layout, scan;
    try {
      bytes = original[0] === 0x1f && original[1] === 0x8b ? gunzipSync(original, { maxOutputLength: job.maxJsonBytes }) : original;
      if (bytes.length > job.maxJsonBytes) return { refused: true };
      layout = JSON.parse(bytes.toString('utf8'));
      scan = scanLayout(bytes);
      if (!scan || layout.schemaVersion !== 2 || !['library', 'cell', 'view'].every((field) => typeof layout[field] === 'string' && layout[field])) return { refused: true };
      if (Object.hasOwn(layout, 'units') && !(typeof layout.units === 'string' && ['um', '\u00b5m', '\u03bcm'].includes(layout.units.trim().toLowerCase()))) return { refused: true };
      if (layout.exportStatus !== undefined && (!layout.exportStatus || typeof layout.exportStatus !== 'object' || Array.isArray(layout.exportStatus))) return { refused: true };
      summary(layout);
    } catch { return { refused: true }; }
    const own = {
      sourceFormat: layout.sourceFormat || 'VL3D-JSON', sourceFile: job.file,
      source: { type: 'vl3d-json', file: job.file, sha256: createHash('sha256').update(original).digest('hex'), size: original.length },
      exportStatus: { ...layout.exportStatus, parser: 'vl3d-json' },
    };
    Object.assign(layout, own);
    const pieces = [];
    for (const { name, from, to } of scan.parts) pieces.push(Buffer.from(`${pieces.length ? ',' : '{'}${JSON.stringify(name)}:`), own[name] ? Buffer.from(JSON.stringify(own[name])) : bytes.subarray(from, to));
    for (const name of Object.keys(own)) if (!scan.parts.some((part) => part.name === name)) pieces.push(Buffer.from(`,${JSON.stringify(name)}:${JSON.stringify(own[name])}`));
    pieces.push(Buffer.from('}\n'));
    const json = Buffer.concat(pieces);
    return { layout: summary(layout), files: writePair(job.directory, json, gzipSync(json, { level: 1 })) };
  },
  // Binds pin annotations to the file they came from: { json, maxJsonBytes, pinAnnotations, output, outputGzip }
  annotate(job) {
    const payload = parseJsonBuffer(regularFileBuffer(job.json, job.maxJsonBytes, 'annotated layout JSON'), 'annotated layout JSON');
    payload.pinAnnotations = { ...payload.pinAnnotations, ...job.pinAnnotations };
    delete payload.pinAnnotations.mtimeNs; // Staging file time is not the user's sidecar time.
    const bytes = Buffer.from(`${JSON.stringify(payload)}\n`);
    return { files: [[createExclusiveTemporary(job.output, bytes), ''], [createExclusiveTemporary(job.output, gzipSync(bytes)), '.gz']] };
  },
};

/** Runs one of the tasks above on a thread of its own. */
export function runStageTask(name, job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { vl3dStageTask: name, job } });
    let answer = null;
    worker.on('message', (message) => { answer = message; });
    worker.on('error', (error) => { answer = { error: { message: error.message, code: error.code } }; });
    worker.on('exit', (code) => {
      if (answer?.result) resolve(answer.result);
      else reject(Object.assign(new Error(answer?.error?.message || `Layout check stopped (${code})`), answer?.error?.code ? { code: answer.error.code } : {}));
    });
  });
}

if (!isMainThread && workerData?.vl3dStageTask) {
  try {
    parentPort.postMessage({ result: tasks[workerData.vl3dStageTask](workerData.job) });
  } catch (error) {
    parentPort.postMessage({ error: { message: error.message, code: error.code } });
  }
}
