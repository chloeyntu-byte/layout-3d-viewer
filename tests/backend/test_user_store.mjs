// Settings kept on the local server: tools/user_data.mjs (files), viewer/user-store.js (browser side, against
// that store) and the one-time move of the former field view's coil list (passives-migration.js).
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserDataStore } from '../../tools/user_data.mjs';
import { createUserStore } from '../../public/src/viewer/user-store.js';
import { emFieldLeftovers } from '../../public/src/passives-migration.js';

const directory = mkdtempSync(join(tmpdir(), 'vl3d-user-data-'));
try {
  const server = new UserDataStore(directory);
  assert.deepEqual(server.read('tech', 'profile:x'), { kind: 'tech', key: 'profile:x', value: null, revision: '', savedAt: 0 });
  const saved = server.write('tech', 'profile:x', { layers: { M1: { thicknessUm: 1 } } });
  assert.ok(saved.revision && saved.savedAt);
  assert.deepEqual(server.read('tech', 'profile:x').value, saved.value);
  assert.equal(statSync(join(directory, 'user-data/tech', readdirSync(join(directory, 'user-data/tech'))[0])).mode & 0o777, 0o600);
  assert.throws(() => server.read('../x', 'k'), /kind must be/);
  assert.throws(() => server.write('tech', '', {}), /key must be/);
  assert.throws(() => server.write('tech', 'k', 7), /object or array/);
  assert.throws(() => server.readMany([]), /1 to 16/);
  writeFileSync(server.file('tech', 'broken'), '{ nope');
  assert.equal(server.read('tech', 'broken').value, null);
  assert.equal(server.write('tech', 'profile:x', null).value, null);

  // Browsers: each with its own localStorage, one server.
  const browser = ({ full = false } = {}) => {
    const items = new Map();
    const timers = [];
    const errors = [];
    const state = { up: true, clock: Date.now(), requests: 0 };
    const local = { getItem: (name) => items.get(name) ?? null, setItem: (name, value) => { if (full) throw new Error('quota'); items.set(name, String(value)); }, removeItem: (name) => items.delete(name) };
    const store = createUserStore({
      local: () => local, now: () => state.clock, onError: (error) => errors.push(error.message), setTimer: (run) => timers.push(run), clearTimer: (id) => { if (id) timers[id - 1] = null; },
      async request(method, body) { state.requests += 1; if (!state.up) throw new Error('down'); return JSON.parse(JSON.stringify(method === 'PUT' ? { entry: server.write(body.kind, body.key, body.value) } : { entries: server.readMany(body.entries) })); },
    });
    const settle = async () => { for (let round = 0; round < 4; round += 1) { for (const run of timers.splice(0)) run?.(); await new Promise((done) => setImmediate(done)); } };
    return { store, tech: store.storage('tech'), items, state, errors, settle, pull: () => store.pull([{ kind: 'tech', key: 'T' }]) };
  };
  const first = browser();
  first.tech.set('T', { v: 1 }); // before the server is known
  assert.deepEqual(first.tech.get('T'), { v: 1 }, 'readable at once');
  assert.equal(first.state.requests, 0);
  assert.deepEqual(await first.pull(), []);
  await first.settle();
  assert.deepEqual(server.read('tech', 'T').value, { v: 1 }, 'what the browser had is sent');
  const second = browser();
  assert.deepEqual(await second.pull(), [{ kind: 'tech', key: 'T' }], 'another browser gets it');
  assert.deepEqual(second.tech.get('T'), { v: 1 });
  assert.deepEqual(await second.pull(), [], 'nothing new');
  second.tech.set('T', { v: 2 });
  second.tech.set('T', { v: 3 });
  await second.settle();
  assert.deepEqual(server.read('tech', 'T').value, { v: 3 });
  assert.equal(second.state.requests, 3, 'quick changes are sent once');
  await first.pull();
  assert.deepEqual(first.tech.get('T'), { v: 3 });
  // Without the server: kept, marked, sent later. A later change elsewhere wins over an earlier one here.
  first.state.up = false;
  first.tech.set('T', { v: 4 });
  await first.settle();
  assert.deepEqual([first.tech.get('T'), first.errors], [{ v: 4 }, ['down']]);
  first.state.up = true;
  await first.pull();
  await first.settle();
  assert.deepEqual(server.read('tech', 'T').value, { v: 4 });
  first.state.up = false;
  first.state.clock = Date.now() - 60000;
  first.tech.set('T', { v: 5 });
  await first.settle();
  await second.pull();
  second.tech.set('T', { v: 6 });
  await second.settle();
  first.state.up = true;
  await first.pull();
  assert.deepEqual(first.tech.get('T'), { v: 6 }, 'the later change wins');
  // Undone everywhere.
  second.tech.set('T', undefined);
  await second.settle();
  assert.equal(server.read('tech', 'T').value, null);
  await first.pull();
  assert.equal(first.tech.get('T'), null, 'a removed value does not come back from another browser');
  assert.equal([...first.items.keys()].length, 0, 'and leaves no bookkeeping');
  const blocked = browser({ full: true });
  blocked.tech.set('T', { v: 7 });
  assert.deepEqual(blocked.tech.get('T'), { v: 7 }, 'a browser that stores nothing keeps it for the session');
  await blocked.pull();
  await blocked.settle();
  assert.deepEqual(server.read('tech', 'T').value, { v: 7 }, 'and the server keeps it for good');

  // The former field view's list.
  const items = new Map([['vl3d.ext.em-field.patterns', JSON.stringify({ include: ['coil'], exclude: ['TEST*'], transformer: ['trafo'] })],
    ['vl3d.ext.em-field.manual:L/C/V', JSON.stringify([{ type: 'module', hierPath: 'C/A', kind: 'transformer' }, { type: 'module', hierPath: 'C/GONE', kind: 'inductor' }, { type: 'module', hierPath: 'C/KNOWN', kind: 'inductor' },
      { type: 'exclude', hierPath: 'C/IND' }, { type: 'conductor', shapeIndices: [3, 4], label: 'Net X' }])]]);
  const storage = { getItem: (name) => items.get(name) ?? null, removeItem: (name) => items.delete(name) };
  const calls = [];
  const passives = {
    patterns: () => ({ source: 'default' }), setPatterns: (value) => calls.push(['patterns', value]), user: () => [{ type: 'module', hierPath: 'C/KNOWN' }],
    add(target, kind, options) { if (target === 'C/GONE') throw new Error('no module'); calls.push(['add', target, kind, options?.label]); },
    moduleOf: (path) => (path === 'C/IND' ? { hierPath: 'C/IND' } : null), remove: (path) => { calls.push(['remove', path]); return true; },
  };
  assert.deepEqual(emFieldLeftovers(storage, 'L/C/V', passives), { carried: 3, lost: 1 });
  assert.deepEqual(calls, [['patterns', { words: ['coil'], exclude: ['TEST*'], transformer: ['trafo'] }], ['add', 'C/A', 'transformer', undefined], ['remove', 'C/IND'], ['add', [3, 4], 'inductor', 'Net X']]);
  assert.deepEqual(emFieldLeftovers(storage, 'L/C/V', passives), { carried: 0, lost: 0 }, 'once');
  assert.equal(items.size, 0);
  console.log('User settings tests passed: server files, two browsers, offline changes, former coil lists');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
