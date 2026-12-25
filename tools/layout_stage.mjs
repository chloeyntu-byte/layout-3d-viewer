// Checks a freshly made layout JSON (and its gzip sidecar) and writes it next to its destination, in a
// worker thread: reading, unpacking and parsing a hundred megabytes would otherwise stop the server from
// answering anything for seconds. What is checked is what is written. The server renames the files.
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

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
    const files = [];
    try {
      for (const [buffer, suffix] of [[gzipBuffer, '.gz'], [jsonBuffer, '']]) files.push([createExclusiveTemporary(`${job.directory}/.layout${suffix}`, buffer), suffix]);
    } catch (error) {
      for (const [temporary] of files) try { unlinkSync(temporary); } catch { /* gone */ }
      throw error;
    }
    return { layout, files };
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
