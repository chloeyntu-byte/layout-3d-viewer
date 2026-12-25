// What a user entered in the viewer and would not want to lose with a browser profile: technology edits and
// marked passives. One small JSON file per key below <config directory>/user-data/<kind>/ (docs/EXTENSION_API.md).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const USER_DATA_KINDS = Object.freeze(['tech', 'passives']);
export const USER_DATA_MAX_BYTES = 4 * 1024 * 1024;
const MAX_KEYS = 16;

function usage(message, status = 400) {
  return Object.assign(new Error(message), { status, code: 'E9003' });
}

export class UserDataStore {
  constructor(directory) { this.directory = join(directory, 'user-data'); }

  file(kind, key) {
    if (!USER_DATA_KINDS.includes(kind)) throw usage(`kind must be ${USER_DATA_KINDS.join(' or ')}`);
    if (typeof key !== 'string' || !key || key.length > 1024) throw usage('key must be a text of 1 to 1024 characters');
    return join(this.directory, kind, `${createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`);
  }

  // { kind, key, value, revision, savedAt }; value null and revision '' when nothing is stored.
  read(kind, key) {
    let stored = null;
    try { stored = JSON.parse(readFileSync(this.file(kind, key), 'utf8')); } catch (error) { if (error.status) throw error; /* none, or unreadable */ }
    if (!stored || stored.schemaVersion !== 1 || stored.key !== key || stored.value == null) return { kind, key, value: null, revision: '', savedAt: 0 };
    return { kind, key, value: stored.value, revision: String(stored.revision || ''), savedAt: Number(stored.savedAt) || 0 };
  }

  readMany(entries) {
    if (!Array.isArray(entries) || !entries.length || entries.length > MAX_KEYS) throw usage(`entries must be 1 to ${MAX_KEYS} { kind, key } pairs`);
    return entries.map((entry) => this.read(entry?.kind, entry?.key));
  }

  // A null value removes the entry.
  write(kind, key, value) {
    const path = this.file(kind, key);
    if (value == null) {
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw this.failure(error); }
      return this.read(kind, key);
    }
    if (typeof value !== 'object') throw usage('value must be an object or array, or null');
    const savedAt = Date.now();
    const revision = createHash('sha256').update(JSON.stringify(value)).update(String(savedAt)).digest('hex').slice(0, 16);
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(join(this.directory, kind), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, key, savedAt, revision, value }, null, 1)}\n`, { mode: 0o600 });
      renameSync(temporary, path);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* never written */ }
      throw this.failure(error);
    }
    return { kind, key, value, revision, savedAt };
  }

  failure(error) { return Object.assign(new Error(`Could not write to ${this.directory}: ${error.message}`), { status: 500, code: 'E2014' }); }
}
