// The server side of "reload when the file changes": which files are looked at and when a change counts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LayoutWatch, SETTLE_MS } from '../../tools/layout_watch.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const work = mkdtempSync(join(tmpdir(), 'vl3d-watch-'));
const old = (path, secondsAgo) => utimesSync(path, Date.now() / 1000 - secondsAgo, Date.now() / 1000 - secondsAgo);
try {
  // ---- the rules, with a clock of our own ----
  const json = join(work, 'a.json'), gds = join(work, 'a.gds');
  writeFileSync(json, '{}'); writeFileSync(gds, 'x'); old(json, 100); old(gds, 200);
  let now = Date.now();
  let entry = { source: {} };
  const options = { servedFile: (key) => (key === 'L/A/layout' ? json : null), entryOf: () => entry, oaFiles: async () => [gds], stateFile: join(work, 'imports.json'), now: () => now };
  const watch = new LayoutWatch(options);
  assert.equal(await watch.state('L/B/layout'), null);
  const first = await watch.state('L/A/layout');
  assert.equal(first.kind, 'file'); assert.equal(first.stable, true); assert.equal(first.sourceChanged, false);
  writeFileSync(json, '{"cell":');
  const half = await watch.state('L/A/layout');
  assert.notEqual(half.revision, first.revision); assert.equal(half.stable, false, 'just written');
  now += SETTLE_MS - 100; writeFileSync(json, '{"cell":"A"}');
  assert.equal((await watch.state('L/A/layout')).stable, false, 'still growing');
  now += SETTLE_MS; assert.equal((await watch.state('L/A/layout')).stable, true, 'settled');
  // stream import: the input files count, and are remembered over a restart
  const { fileState } = await import('../../tools/layout_watch.mjs');
  watch.remember('L/A/layout', { path: gds }, [gds], fileState([gds]).signature);
  assert.equal(statSync(join(work, 'imports.json')).mode & 0o077, 0, 'private file');
  const again = new LayoutWatch(options);
  const imported = await again.state('L/A/layout');
  assert.equal(imported.kind, 'stream'); assert.equal(imported.sourceChanged, false);
  writeFileSync(gds, 'xy');
  const changed = await again.state('L/A/layout');
  assert.equal(changed.sourceChanged, true); assert.equal(changed.revision, imported.revision); assert.equal(changed.stable, false);
  // OA export: a view newer than the export
  entry = { source: { type: 'oa', generatedAt: new Date(Date.now() - 1000).toISOString() } };
  assert.equal((await again.state('L/A/layout')).kind, 'oa'); assert.equal((await again.state('L/A/layout')).sourceChanged, true);
  old(gds, 50); assert.equal((await again.state('L/A/layout')).sourceChanged, false);
  rmSync(json); assert.equal((await again.state('L/A/layout')).stable, false, 'a missing file is never offered');

  // ---- the routes of the real server ----
  const data = join(work, 'data'); mkdirSync(data);
  const layout = JSON.parse(readFileSync(join(root, 'examples/hierarchy-demo.json'), 'utf8'));
  const source = join(work, 'mine.json');
  writeFileSync(source, JSON.stringify(layout));
  const server = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', data, '--state-dir', join(work, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let log = '';
    const port = await new Promise((done, fail) => {
      server.stdout.on('data', (chunk) => { log += chunk; const line = log.split('\n').find((text) => text.startsWith('VL3D_READY ')); if (line) done(JSON.parse(line.slice(11)).port); });
      server.stderr.on('data', (chunk) => { log += chunk; });
      server.on('exit', () => fail(new Error(log)));
    });
    const call = async (path, body) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: response.status, body: await response.json() }; };
    assert.equal((await call('/api/layouts/watch?key=none/none/layout')).status, 404);
    assert.equal((await call('/api/layouts/watch?key=example/hierarchy-demo')).body.kind, 'file');
    assert.equal((await call('/api/layouts/reimport', { key: 'none/none/layout' })).status, 404);
    const opened = await call('/api/streams/import', { path: source });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const { library, cell, view } = opened.body.entry;
    const key = encodeURIComponent(`${library}/${cell}/${view}`);
    const fresh = (await call(`/api/layouts/watch?key=${key}`)).body;
    assert.equal(fresh.kind, 'stream'); assert.equal(fresh.sourceChanged, false);
    assert.ok(!JSON.stringify(fresh).includes(work), 'no paths in the answer');
    writeFileSync(`${source}.new`, JSON.stringify({ ...layout, shapes: layout.shapes.slice(1), shapeCount: layout.shapes.length - 1 }));
    renameSync(`${source}.new`, source);
    assert.equal((await call(`/api/layouts/watch?key=${key}`)).body.sourceChanged, true);
    let operation = (await call('/api/layouts/reimport', { key: decodeURIComponent(key) })).body;
    while (operation.state === 'running') { await new Promise((done) => setTimeout(done, 100)); operation = (await call(`/api/operations/${operation.operationId}`)).body; }
    assert.equal(operation.state, 'succeeded', JSON.stringify(operation));
    assert.equal(operation.result.entry.shapeCount, layout.shapes.length - 1);
    const after = (await call(`/api/layouts/watch?key=${key}`)).body;
    assert.equal(after.sourceChanged, false); assert.notEqual(after.revision, fresh.revision);
  } finally { server.kill(); }
  console.log('layout watch passed');
} finally { rmSync(work, { recursive: true, force: true }); }
