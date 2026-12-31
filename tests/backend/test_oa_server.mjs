// OA layouts through the server, with a stand-in for Virtuoso: a refresh describes the edited cell only and hands
// its changes to the page; the page may refresh by itself while Virtuoso is ready; a server run as root exports
// with the account that owns the library, never as root.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asRoot, oaLibrary, other, rect } from '../fixtures/oa_library.mjs';

let key = '';
const { work, library, save, start, calls, giveAway, readable, ended, remove } = oaLibrary();
try {
  if (asRoot) {
    const server = await start('refused');
    try {
      const answer = await server.session();
      assert.equal(answer.status, 403, JSON.stringify(answer)); assert.equal(answer.body.error.code, 'VL3D-E3011');
      assert.match(answer.body.error.message, /belongs to root/);
      assert.equal(existsSync(join(library, 'site')), false, 'the site script was not run either');
    } finally { await server.stop(); }
    giveAway();
  }
  if (readable) {
    const server = await start('served');
    key = encodeURIComponent('SYNTH/TOP/layout');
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
    // A page opened by its address has no library session: it sees and exports the same changes, with a server that
    // was started again, and with one that is only configured with a cds.lib.
    await ended();
    for (const [name, environment] of [['served', {}], ['configured', { VL3D_CDS_LIB: join(work, 'cds.lib'), VL3D_CADENCE_ENV: join(work, 'site.sh') }]]) {
      save('UNIT', { shapes: [rect('M1', 0, 0, 330, 100)] });
      const again = await start(name, environment);
      try {
        const bare = (refresh) => again.call('/api/layouts/prepare', { library: 'SYNTH', cell: 'TOP', view: 'layout', refresh });
        if (name === 'configured') {
          // The settings of the server count beside those of the site script.
          assert.ok((await again.call('/api/layouts/catalog')).body.layouts.some((layout) => layout.key === 'SYNTH/TOP/layout' && layout.sourceType === 'oa'));
          const first = await bare(false); assert.equal(first.status, 200, JSON.stringify(first.body));
        }
        const look = async () => (await again.call(`/api/layouts/watch?key=${key}`)).body;
        const exportedBefore = JSON.stringify(await look());
        await new Promise((done) => setTimeout(done, 50));
        save('UNIT', { shapes: [rect('M1', 0, 0, 340, 100)] });
        const seen = await look();
        assert.deepEqual([seen.kind, seen.sourceChanged, Boolean(seen.sourceRevision)], ['oa', true, true], `${name} ${exportedBefore} ${JSON.stringify(seen)}`);
        const taken = await bare(true);
        assert.deepEqual([taken.status, taken.body.entry?.shapeCount], [200, 3], JSON.stringify(taken.body));
        assert.equal((await look()).sourceChanged, false, name);
        assert.equal((await again.call('/api/layouts/prepare', { sessionId: '0'.repeat(48), library: 'SYNTH', cell: 'TOP', view: 'layout', refresh: true })).status, 200, 'an expired session');
        assert.equal((await again.call('/api/layouts/prepare', { library: 'SYNTH', cell: 'NONE', view: 'layout' })).status, 404);
      } finally { await again.stop(); }
      await ended();
    }
    // A layer profile the account cannot read is named, with who cannot read it.
    if (asRoot) {
      const profile = join(work, 'private.profile.json');
      writeFileSync(profile, '{}', { mode: 0o600 });
      const closed = await start('unreadable', { VL3D_PDK_PROFILE: profile });
      try {
        const answer = await closed.call('/api/layouts/prepare', { sessionId: await closed.session(), library: 'SYNTH', cell: 'TOP', view: 'layout' });
        assert.equal(answer.body.error?.code, 'VL3D-E5008', JSON.stringify(answer.body));
        assert.ok(answer.body.error.message.includes(`cannot read the layer profile ${profile}.`), answer.body.error.message);
      } finally { await closed.stop(); }
      await ended();
    }
    // Virtuoso ends with the server, however that ends.
    await ended();
    save('UNIT', { shapes: [rect('M1', 0, 0, 320, 100)] });
    for (const signal of ['SIGINT', 'SIGKILL']) {
      const next = await start(`ends-${signal}`), sessionId = await next.session();
      const answer = await next.call('/api/layouts/prepare', { sessionId, library: 'SYNTH', cell: 'TOP', view: 'layout' });
      const from = Date.now(); await next.stop(signal);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      await ended();
      console.log(`${signal}: everything ended after ${Date.now() - from} ms`);
    }
  } else console.log('SKIP: the checkout is not readable for another account');
} finally { await remove(); }
console.log('PASS OA layouts through the server');
