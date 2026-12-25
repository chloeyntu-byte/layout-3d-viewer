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
// never offered.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SETTLE_MS = 600;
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

export class LayoutWatch {
  /**
   * servedFile(key) -> path of the JSON behind a layout key or null; entryOf(key) -> manifest entry or null;
   * oaFiles(entry, sessionId) -> Promise<paths>; stateFile: where import requests are kept.
   */
  constructor({ servedFile, entryOf, oaFiles, stateFile, now = () => Date.now() }) {
    Object.assign(this, { servedFile, entryOf, oaFiles, stateFile, now });
    this.seen = new Map();     // key -> { signature, since }
    this.oaCache = new Map();  // key -> { generatedAt, files }
    this.imports = new Map();  // key -> { body, files, signature }
    try {
      const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (saved?.schema === 'vl3d.stream-imports.v1') for (const [key, record] of Object.entries(saved.imports || {})) this.imports.set(key, record);
    } catch { /* first start, or an unreadable file: imports are simply not known yet */ }
  }

  /** Remember how `key` was imported: request body, input files and their state when they were read. */
  remember(key, body, files, signature) {
    this.imports.delete(key);
    if (JSON.stringify(body).length > MAX_BODY_BYTES) return;
    this.imports.set(key, { body, files, signature });
    while (this.imports.size > MAX_RECORDS) this.imports.delete(this.imports.keys().next().value);
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ schema: 'vl3d.stream-imports.v1', imports: Object.fromEntries(this.imports) }), { mode: 0o600 });
      renameSync(temporary, this.stateFile);
    } catch { /* state directory not writable: works until the server stops */ }
  }

  importOf(key) { return this.imports.get(key) || null; }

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
   * revision: the layout JSON being served; sourceChanged: what it was made from is newer than it.
   */
  async state(key, sessionId = '') {
    const served = this.servedFile(key);
    if (!served) return null;
    const servedState = fileState([served, `${served}.gz`]);
    const entry = key.startsWith('example/') ? null : this.entryOf(key);
    let kind = 'file', sources = null, sourceChanged = false;
    const record = this.importOf(key);
    if (entry?.source?.type === 'oa') {
      kind = 'oa';
      const files = await this.oaSources(key, entry, sessionId);
      if (files.length) {
        sources = fileState(files);
        sourceChanged = !sources.missing && sources.newestMs > Date.parse(entry.source.generatedAt);
      }
    } else if (record && entry) {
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
    const stable = readable && !(sources?.missing) && now - this.seen.get(key).since >= SETTLE_MS;
    return { key, kind, revision: servedState.signature, sourceRevision: sources?.signature || '', sourceChanged, stable, reloadable: readable };
  }
}

export function importStateFile(stateRoot) { return join(stateRoot, 'stream-imports.json'); }
