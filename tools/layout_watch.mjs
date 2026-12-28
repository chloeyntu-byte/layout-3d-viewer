// Which files stand behind an opened layout, and have they changed? Used by GET /api/layouts/watch
// and POST /api/layouts/reimport (docs/USAGE.md "Reload when the file changes").
//   file    a layout JSON the server serves as it is (manifest entry or bundled example): the .json and
//           its .json.gz sidecar;
//   stream  a GDSII/OASIS/JSON import: additionally the imported file, its layer map, layer profile and
//           pin sidecar. The import request is remembered in the private state directory, so the watch
//           works after a server restart too;
//   oa      an OpenAccess export: additionally the exported OA views.
// Files are looked at only when a viewer asks (no watcher threads or timers in the server), and a
// change counts as settled once size and time stayed the same for a moment: half-written files are
// never offered. The moment is short when the JSON has its end and the sidecar belongs to it, which is so
// for every file put in place by a rename (the viewer's own exports).
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export const SETTLE_MS = 600;
export const SETTLE_COMPLETE_MS = 120;
// An OA file that Virtuoso cannot read yet is only an export that failed, tried again when the file changes.
export const SETTLE_OA_MS = 250;
const MAX_RECORDS = 64;
const MAX_BODY_BYTES = 64 * 1024;

/** Identity of a set of files: { signature, newestMs, missing }. A missing file is part of the identity. */
export function fileState(paths) {
  const hash = createHash('sha256');
  let newestMs = 0, missing = false;
  for (const path of [...new Set(paths)].sort()) {
    try {
      const { size, mtimeMs, ino } = statSync(path);
      hash.update(`${path}\0${size}\0${mtimeMs}\0${ino}\n`);
      if (mtimeMs > newestMs) newestMs = mtimeMs;
    } catch { hash.update(`${path}\0-\n`); missing = true; }
  }
  return { signature: hash.digest('hex').slice(0, 24), newestMs, missing };
}

function lastBytes(path, count) {
  const descriptor = openSync(path, 'r');
  try {
    const { size } = statSync(path);
    const buffer = Buffer.alloc(Math.min(count, size));
    readSync(descriptor, buffer, 0, buffer.length, size - buffer.length);
    return { size, buffer };
  } finally { closeSync(descriptor); }
}

/** The JSON ends like one and a newer gzip sidecar says it holds as many bytes. */
export function looksComplete(path) {
  try {
    const json = lastBytes(path, 16);
    if (!json.buffer.toString('latin1').trimEnd().endsWith('}')) return false;
    let sidecar;
    try { sidecar = statSync(`${path}.gz`); } catch { return true; }
    if (sidecar.mtimeMs < statSync(path).mtimeMs) return true; // not served
    return lastBytes(`${path}.gz`, 4).buffer.readUInt32LE(0) === json.size % 2 ** 32;
  } catch { return false; }
}

const sorted = (value) => (value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);

/** Which file an imported layout came from, without naming the path in the manifest (entry.origin). */
export const pathDigest = (path) => createHash('sha256').update(path).digest('hex').slice(0, 16);

// Did the import in `record` make this manifest entry? The key alone does not tell: an export into the data
// directory may have taken the place of the imported file since.
function madeBy(entry, record) {
  const path = record.files?.[0];
  if (!entry || !path) return false;
  if (entry.origin) return entry.origin === pathDigest(path);
  return ['stream', 'vl3d-json'].includes(entry.source?.type) && entry.source.file === basename(path); // imports before 1.3
}

export class LayoutWatch {
  /**
   * servedFile(key) -> path of the JSON behind a layout key or null; entryOf(key) -> manifest entry or null;
   * oaFiles(entry, sessionId) -> Promise<paths>; oaReady() -> is Virtuoso ready; stateFile: where import requests are kept.
   */
  constructor({ servedFile, entryOf, oaFiles, stateFile, oaReady = () => false, now = () => Date.now() }) {
    Object.assign(this, { servedFile, entryOf, oaFiles, stateFile, oaReady, now });
    this.seen = new Map();     // key -> { signature, since }
    this.oaCache = new Map();  // key -> { generatedAt, files }
    this.imports = new Map();  // key -> { body, files, signature }
    try {
      const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (saved?.schema === 'vl3d.stream-imports.v1') for (const [key, record] of Object.entries(saved.imports || {})) this.imports.set(key, record);
    } catch { /* first start, or an unreadable file: imports are simply not known yet */ }
  }

  /** Remember how `key` was imported: request body, input files and their state when they were read. */
  remember(key, body, files, signature, importer = '') {
    this.imports.delete(key);
    if (JSON.stringify(body).length > MAX_BODY_BYTES) return;
    this.imports.set(key, { body, files, signature, importer });
    while (this.imports.size > MAX_RECORDS) this.imports.delete(this.imports.keys().next().value);
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ schema: 'vl3d.stream-imports.v1', imports: Object.fromEntries(this.imports) }), { mode: 0o600 });
      renameSync(temporary, this.stateFile);
    } catch { /* state directory not writable: works until the server stops */ }
  }

  /** Key of an import made by the same request from files that are all as they were then; '' when there is none. */
  unchangedImport(body, importer) {
    const wanted = JSON.stringify(sorted(body));
    for (const [key, record] of this.imports) {
      if (record.importer === importer && this.importOf(key) === record && JSON.stringify(sorted(record.body)) === wanted && fileState(record.files).signature === record.signature) return key;
    }
    return '';
  }

  /** How the layout now listed under `key` was imported; null when it was not, or no longer comes from that import. */
  importOf(key) {
    const record = this.imports.get(key);
    return record && madeBy(this.entryOf(key), record) ? record : null;
  }

  async oaSources(key, entry, sessionId) {
    const cached = this.oaCache.get(key);
    if (cached && cached.generatedAt === entry.source.generatedAt && cached.files.length) return cached.files;
    let files = [];
    try { files = await this.oaFiles(entry, sessionId); } catch { /* library not available: only the export itself is watched */ }
    this.oaCache.set(key, { generatedAt: entry.source.generatedAt, files });
    return files;
  }

  /**
   * { key, kind, revision, sourceRevision, sourceChanged, stable, reloadable } or null for an unknown key.
   * revision: the layout JSON being served; sourceChanged: what it was made from is newer than it; quick (OA):
   * Virtuoso is ready from the last export, another one takes a moment.
   */
  async state(key, sessionId = '') {
    const served = this.servedFile(key);
    if (!served) return null;
    const servedState = fileState([served, `${served}.gz`]);
    const entry = key.startsWith('example/') ? null : this.entryOf(key);
    let kind = 'file', sources = null, sourceChanged = false;
    const record = entry ? this.importOf(key) : null;
    if (entry?.source?.type === 'oa') {
      kind = 'oa';
      const files = await this.oaSources(key, entry, sessionId);
      if (files.length) {
        sources = fileState(files);
        sourceChanged = !sources.missing && sources.newestMs > Date.parse(entry.source.readAt || entry.source.generatedAt);
      }
    } else if (record) {
      kind = 'stream';
      sources = fileState(record.files);
      sourceChanged = sources.signature !== record.signature;
    }
    let readable = true;
    try { statSync(served); } catch { readable = false; }
    const signature = `${servedState.signature}:${sources?.signature || ''}`;
    const newestMs = Math.max(servedState.newestMs, sources?.newestMs || 0);
    const now = this.now();
    const before = this.seen.get(key);
    // First look: trust the file times. Afterwards: the state must have been seen unchanged for a while.
    if (!before || before.signature !== signature) this.seen.set(key, { signature, since: before ? now : Math.min(now, newestMs) });
    const waited = now - this.seen.get(key).since;
    const stable = readable && !(sources?.missing)
      && (waited >= (kind === 'oa' && sourceChanged ? SETTLE_OA_MS : SETTLE_MS) || (!sourceChanged && waited >= SETTLE_COMPLETE_MS && looksComplete(served)));
    return { key, kind, revision: servedState.signature, sourceRevision: sources?.signature || '', sourceChanged, stable, reloadable: readable, ...(kind === 'oa' ? { quick: this.oaReady() } : {}) };
  }
}

/** The library request (path and settings) each OA layout was last exported with, so that a page opened later by its
 *  address, or after a restart of the server, exports it in the same way. Private state, as the imports above. */
export class ExportRequests {
  constructor(stateRoot) {
    this.file = join(stateRoot, 'oa-exports.json');
    this.requests = new Map();
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      if (saved?.schema === 'vl3d.oa-exports.v1') this.requests = new Map(Object.entries(saved.requests || {}));
    } catch { /* first start */ }
  }

  get(key) { return this.requests.get(key) || null; }

  set(key, body) {
    if (!body || JSON.stringify(sorted(body)) === JSON.stringify(sorted(this.get(key)))) return;
    this.requests.delete(key);
    this.requests.set(key, body);
    while (this.requests.size > MAX_RECORDS) this.requests.delete(this.requests.keys().next().value);
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ schema: 'vl3d.oa-exports.v1', requests: Object.fromEntries(this.requests) }), { mode: 0o600 });
      renameSync(temporary, this.file);
    } catch { /* state directory not writable: works until the server stops */ }
  }
}

export function importStateFile(stateRoot) { return join(stateRoot, 'stream-imports.json'); }
