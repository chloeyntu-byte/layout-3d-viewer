// OA layouts through the server, with a stand-in for Virtuoso: a refresh describes the edited cell only and hands
// its changes to the page; the page may refresh by itself while Virtuoso is ready; a server run as root exports
// with the account that owns the library, never as root.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const python = process.env.VL3D_PYTHON || 'python3';
const asRoot = process.getuid?.() === 0;
const work = mkdtempSync(join(tmpdir(), 'vl3d-oa-server-'));
chmodSync(work, 0o755);
const library = join(work, 'SYNTH'), bin = join(work, 'bin'), other = 65534;
const rect = (layer, x1, y1, x2, y2) => ({ type: 'rect', layer, purpose: 'drawing', width: 0, net: '', points: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], path: null });
const save = (name, cell) => {
  mkdirSync(join(library, name, 'layout'), { recursive: true });
  for (const path of [join(library, name, 'layout', 'layout.oa'), join(library, `${name}.json`)]) writeFileSync(path, JSON.stringify({ cell: name, kind: 'cell', vias: [], pins: [], instances: [], shapes: [], ...cell }));
};
const calls = () => readFileSync(join(library, 'calls'), 'utf8').trim().split('\n');
const chownAll = (path, uid) => { chownSync(path, uid, uid); if (statSync(path).isDirectory()) for (const name of readdirSync(path)) chownAll(join(path, name), uid); };

async function start(state, environment = {}) {
  const server = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', join(work, state, 'data'), '--state-dir', join(work, state, 'state'), '--enable-oa'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VL3D_PYTHON: python, ...environment } });
  let log = '';
  const port = await new Promise((done, fail) => {
    server.stdout.on('data', (chunk) => { log += chunk; const line = log.split('\n').find((text) => text.startsWith('VL3D_READY ')); if (line) done(JSON.parse(line.slice(11)).port); });
    server.stderr.on('data', (chunk) => { log += chunk; });
    server.on('exit', () => fail(new Error(log)));
  });
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const session = async () => {
    const answer = await call('/api/library-sessions', { path: library, overrides: { cdsLib: join(work, 'cds.lib'), cadenceEnv: join(work, 'site.sh') } });
    return answer.body.sessionId ? answer.body.sessionId : answer;
  };
  return { call, session, stop: () => new Promise((done) => { server.on('exit', done); server.kill('SIGTERM'); }) };
}

try {
  mkdirSync(library); mkdirSync(bin);
  save('UNIT', { shapes: [rect('M1', 0, 0, 300, 100), rect('M2', 0, 0, 90, 90)] });
  save('TOP', { shapes: [rect('M1', 0, 0, 9000, 200)], instances: [['A', 'UNIT', 0, 500, 'R0'], ['B', 'UNIT', 700, 500, 'MX']] });
  writeFileSync(join(library, 'cdsinfo.tag'), 'CDSLIBRARY\n');
  writeFileSync(join(work, 'cds.lib'), `DEFINE SYNTH ${library}\n`);
  writeFileSync(join(work, 'site.sh'), `export PATH="${bin}:$PATH"\nid -u >> ${library}/site 2>/dev/null || true\n`);
  writeFileSync(join(bin, 'virtuoso'), `#!/bin/bash\nid -u >> ${library}/accounts\nexec python3 ${join(root, 'tests/fixtures/stand_in_virtuoso.py')} ${library} "$@"\n`);
  chmodSync(join(bin, 'virtuoso'), 0o755);
  const readable = !asRoot || spawnSync('/usr/bin/test', ['-r', join(root, 'tools/oa_session.py')], { uid: other, gid: other }).status === 0;

  if (asRoot) {
    const server = await start('refused');
    try {
      const answer = await server.session();
      assert.equal(answer.status, 403, JSON.stringify(answer)); assert.equal(answer.body.error.code, 'VL3D-E3011');
      assert.match(answer.body.error.message, /belongs to root/);
      assert.equal(existsSync(join(library, 'site')), false, 'the site script was not run either');
    } finally { await server.stop(); }
    chownAll(library, other);
  }
  if (readable) {
    const server = await start('served');
    const key = encodeURIComponent('SYNTH/TOP/layout');
    try {
      const sessionId = await server.session();
      assert.equal(typeof sessionId, 'string', JSON.stringify(sessionId));
      const prepare = (refresh) => server.call('/api/layouts/prepare', { sessionId, library: 'SYNTH', cell: 'TOP', view: 'layout', refresh });
      const watch = async () => (await server.call(`/api/layouts/watch?key=${key}&session=${sessionId}`)).body;
      const first = await prepare(false);
      assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.entry.shapeCount, 5);
      const served = async () => (await server.call(`/public/${first.body.entry.path}`)).body;
      const before = await served();
      assert.equal(before.exportId, first.body.entry.exportId);
      assert.deepEqual(calls(), ['start', 'TOP UNIT']);
      const accounts = readFileSync(join(library, 'accounts'), 'utf8').trim();
      assert.equal(accounts, String(asRoot ? other : process.getuid()));
      for (const name of readdirSync(join(work, 'served/data'))) assert.equal(statSync(join(work, 'served/data', name)).uid, process.getuid(), name);
      let state = await watch();
      assert.deepEqual([state.kind, state.sourceChanged, state.quick], ['oa', false, true]);

      await new Promise((done) => setTimeout(done, 1100)); // the time of an export is known to the second
      save('UNIT', { shapes: [rect('M1', 0, 0, 320, 100), rect('M2', 0, 0, 90, 90)] });
      state = await watch();
      assert.deepEqual([state.sourceChanged, state.quick], [true, true]);
      const second = await prepare(true);
      assert.equal(second.status, 200, JSON.stringify(second.body));
      assert.deepEqual(calls().slice(2), ['UNIT']);
      const after = await served();
      const changes = await server.call(`/api/layouts/delta?key=${key}&from=${before.exportId}`);
      assert.equal(changes.status, 200);
      assert.deepEqual([changes.body.vl3dDelta.to, changes.body.vl3dDelta.added.length, changes.body.vl3dDelta.removed.length], [after.exportId, 2, 2]);
      assert.deepEqual(changes.body.vl3dDelta.added.map((index) => after.shapes[index]), changes.body.shapes);
      for (const from of [after.exportId, 'x', '']) assert.equal((await server.call(`/api/layouts/delta?key=${key}&from=${from}`)).status, 204, from);
      assert.equal((await server.call(`/api/layouts/delta?key=none&from=${before.exportId}`)).status, 204);

      // Saved without a change of the picture: nothing new to read, and the source counts as seen.
      await new Promise((done) => setTimeout(done, 1100));
      save('UNIT', { shapes: [rect('M1', 0, 0, 320, 100), rect('M2', 0, 0, 90, 90)] });
      const revision = (await watch()).revision;
      assert.equal((await prepare(true)).status, 200);
      state = await watch();
      assert.deepEqual([state.sourceChanged, state.revision], [false, revision]);

      // Somebody else wrote the served file: the next refresh puts the exported one back.
      const path = join(work, 'served', first.body.entry.path);
      const manifest = join(work, 'served/data/manifest.json');
      const listed = JSON.parse(readFileSync(manifest, 'utf8')); listed.cells[0].exportId = '0'.repeat(20);
      writeFileSync(path, JSON.stringify({ ...after, exportId: '0'.repeat(20), shapes: [], shapeCount: 0 })); writeFileSync(manifest, JSON.stringify(listed)); rmSync(`${manifest}.gz`, { force: true });
      assert.equal((await prepare(true)).body.entry.exportId, after.exportId);
      assert.equal((await served()).shapes.length, 5);

      save('UNIT', { instances: [['X', 'NONE', 0, 0, 'R0']] });
      const failed = await prepare(true);
      assert.equal(failed.status, 500); assert.match(failed.body.error.message, /could not open NONE/);
      assert.equal((await served()).exportId, after.exportId);
      assert.equal(calls().filter((line) => line === 'start').length, 1);
    } finally { await server.stop(); }
    // Virtuoso ends with the server.
    const running = () => spawnSync('pgrep', ['-f', `stand_in_virtuoso.py ${library}`]).status === 0;
    for (let count = 0; count < 100 && running(); count += 1) await new Promise((done) => setTimeout(done, 100));
    assert.equal(running(), false);
  } else console.log('SKIP: the checkout is not readable for another account');
} finally {
  rmSync(work, { recursive: true, force: true });
  if (asRoot) rmSync(`/var/tmp/vl3d-${other}`, { recursive: true, force: true });
}
console.log('PASS OA layouts through the server');
