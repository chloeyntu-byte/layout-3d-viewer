// The server side of "reload when the file changes": which files are looked at and when a change counts.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { LayoutWatch, SETTLE_COMPLETE_MS, SETTLE_MS, looksComplete } from '../../tools/layout_watch.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const work = mkdtempSync(join(tmpdir(), 'vl3d-watch-'));
const old = (path, secondsAgo) => utimesSync(path, Date.now() / 1000 - secondsAgo, Date.now() / 1000 - secondsAgo);
try {
  // ---- the rules, with a clock of our own ----
  const json = join(work, 'a.json'), gds = join(work, 'a.gds');
  writeFileSync(json, '{}'); writeFileSync(gds, 'x'); old(json, 100); old(gds, 200);
  let now = Date.now();
  let entry = { source: { type: 'stream', file: 'a.gds' } };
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
  now += SETTLE_COMPLETE_MS; assert.equal((await watch.state('L/A/layout')).stable, true, 'a file with its end is settled soon');
  writeFileSync(json, '{"cell":"A",'); await watch.state('L/A/layout'); now += SETTLE_COMPLETE_MS;
  assert.equal((await watch.state('L/A/layout')).stable, false, 'one without waits'); writeFileSync(json, '{"cell":"A"}'); await watch.state('L/A/layout');
  now += SETTLE_MS; assert.equal((await watch.state('L/A/layout')).stable, true, 'settled');
  // a sidecar that belongs to another JSON is still being replaced
  assert.equal(looksComplete(json), true); writeFileSync(`${json}.gz`, gzipSync('{"cell":"AB"}')); assert.equal(looksComplete(json), false);
  writeFileSync(`${json}.gz`, gzipSync('{"cell":"A"}')); assert.equal(looksComplete(json), true); rmSync(`${json}.gz`);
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

    // ---- the same request again, and files that share a name ----
    const manifest = () => JSON.parse(readFileSync(join(data, 'manifest.json'), 'utf8')).cells;
    const keys = () => manifest().map((entry) => `${entry.library}/${entry.cell}/${entry.view}${entry.variant ? `#${entry.variant}` : ''}`);
    const plainKey = decodeURIComponent(key);
    const repeated = await call('/api/streams/import', { path: source });
    assert.equal(repeated.body.cached, true, 'nothing changed: not imported again'); assert.deepEqual(repeated.body.entry, operation.result.entry);
    assert.equal((await call('/api/streams/import', { path: source, force: true })).body.cached, false);
    assert.deepEqual(keys(), [plainKey], 'the same file takes its own place');
    mkdirSync(join(work, 'copy'));
    const edited = { ...layout, shapes: layout.shapes.slice(2), shapeCount: layout.shapes.length - 2 };
    for (const name of ['mine.json', 'copy/mine.json', 'other name.json']) if (name !== 'mine.json') writeFileSync(join(work, name), JSON.stringify(edited));
    const second = await call('/api/streams/import', { path: join(work, 'copy/mine.json') }), third = await call('/api/streams/import', { path: join(work, 'other name.json') });
    assert.equal(second.body.entry.variant, 'mine.json'); assert.equal(third.body.entry.variant, 'other_name.json');
    assert.deepEqual(keys(), [plainKey, `${plainKey}#mine.json`, `${plainKey}#other_name.json`], 'another file does not take the place of the first');
    assert.equal(new Set(manifest().map((entry) => entry.path)).size, 3);
    assert.equal(manifest()[0].shapeCount, layout.shapes.length - 1); assert.equal(manifest()[1].shapeCount, layout.shapes.length - 2);
    assert.ok(!JSON.stringify(manifest()).includes(work), 'no paths in the manifest');
    const sourceOf = async (name) => (await call(`/api/layouts/source?key=${encodeURIComponent(name)}`)).body.path;
    assert.notEqual(await sourceOf(plainKey), await sourceOf(`${plainKey}#mine.json`));
    // every one follows its own file
    writeFileSync(join(work, 'copy/mine.json'), JSON.stringify(layout));
    assert.equal((await call(`/api/layouts/watch?key=${encodeURIComponent(`${plainKey}#mine.json`)}`)).body.sourceChanged, true);
    assert.equal((await call(`/api/layouts/watch?key=${key}`)).body.sourceChanged, false);
    // a file the viewer already serves, by its .json or its .json.gz, is opened and not copied
    const exported = { ...layout, cell: 'EXPORTED' };
    writeFileSync(join(data, 'exported.json'), JSON.stringify(exported)); writeFileSync(join(data, 'exported.json.gz'), gzipSync(JSON.stringify(exported)));
    writeFileSync(join(data, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [...manifest(), { library: exported.library, cell: 'EXPORTED', view: exported.view, path: 'data/exported.json', shapeCount: exported.shapes.length }] }));
    for (const name of ['exported.json', 'exported.json.gz']) {
      const opened2 = await call('/api/streams/import', { path: join(data, name) });
      assert.equal(opened2.body.cached, true, name); assert.equal(opened2.body.entry.path, 'data/exported.json');
    }
    assert.equal(manifest().length, 4);
    // an export of that name imported from elsewhere: next to it
    writeFileSync(join(work, 'exported.json'), JSON.stringify(exported));
    assert.equal((await call('/api/streams/import', { path: join(work, 'exported.json') })).body.entry.variant, 'exported.json');
    // An imported cell whose place in the data directory an export takes: the import has nothing to say about
    // it any more, neither while its file rests nor when it changes, and its file is imported next to it.
    const replaced = { ...layout, cell: 'REPLACED' }, elsewhere = join(work, 'replaced.json'), replacedKey = `${layout.library}/REPLACED/${layout.view}`;
    writeFileSync(elsewhere, JSON.stringify(replaced)); await call('/api/streams/import', { path: elsewhere });
    const look = async () => (await call(`/api/layouts/watch?key=${encodeURIComponent(replacedKey)}`)).body;
    assert.equal((await look()).kind, 'stream');
    writeFileSync(join(data, 'replaced.json'), JSON.stringify({ ...replaced, shapes: layout.shapes.slice(3), shapeCount: layout.shapes.length - 3 }));
    const before = manifest().filter((item) => item.cell !== 'REPLACED');
    writeFileSync(join(data, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [...before, { library: layout.library, cell: 'REPLACED', view: layout.view, path: 'data/replaced.json', shapeCount: layout.shapes.length - 3 }] }));
    for (const touch of [() => {}, () => writeFileSync(elsewhere, `${JSON.stringify(replaced)} `)]) {
      touch();
      const state = await look(); assert.equal(state.kind, 'file'); assert.equal(state.sourceChanged, false);
      assert.equal((await call('/api/layouts/reimport', { key: replacedKey })).status, 404);
    }
    assert.equal((await call('/api/streams/import', { path: elsewhere })).body.entry.variant, 'replaced.json');
    assert.equal((await look()).sourceChanged, false);

    // the server answers while a layout is imported
    const large = { ...layout, cell: 'LARGE', shapes: Array.from({ length: 60000 }, (_, id) => ({ ...layout.shapes[0], id })), shapeCount: 60000 };
    writeFileSync(join(work, 'large.json'), JSON.stringify(large));
    const running = await fetch(`http://127.0.0.1:${port}/api/streams/import`, { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'respond-async' }, body: JSON.stringify({ path: join(work, 'large.json') }) }).then((response) => response.json());
    const messages = new Set(); let slowest = 0, state = running;
    while (state.state === 'running') {
      const asked = performance.now(); state = (await call(`/api/operations/${running.operationId}`)).body; slowest = Math.max(slowest, performance.now() - asked);
      if (state.progress) messages.add(state.progress.message);
      await new Promise((done) => setTimeout(done, 5));
    }
    assert.equal(state.state, 'succeeded', JSON.stringify(state)); assert.equal(state.result.entry.shapeCount, 60000);
    assert.ok([...messages].some((message) => /large\.json/.test(message)), [...messages].join(', '));
    // what is served is the file with its origin noted, shapes as they were written; odd ones go through the importer
    const served = JSON.parse(readFileSync(await sourceOf('LAYOUT/LARGE/layout'.replace('LAYOUT', large.library).replace('/layout', `/${large.view}`)), 'utf8'));
    assert.deepEqual(served.shapes, large.shapes); assert.equal(served.source.file, 'large.json'); assert.equal(served.exportStatus.parser, 'vl3d-json');
    assert.deepEqual(Object.keys(served).filter((name) => !Object.hasOwn(large, name)).sort(), ['exportStatus', 'source', 'sourceFile', 'sourceFormat'].filter((name) => !Object.hasOwn(large, name)));
    const refused = async (change) => { writeFileSync(join(work, 'odd.json'), typeof change === 'string' ? change : JSON.stringify({ ...layout, ...change })); const answer = await call('/api/streams/import', { path: join(work, 'odd.json') }); return [answer.status, answer.body.error?.code]; };
    assert.deepEqual(await refused({ units: 'nm' }), [422, 'VL3D-E4003']); assert.deepEqual(await refused({ schemaVersion: 3 }), [422, 'VL3D-E4001']); assert.deepEqual(await refused('{"shapes":['), [422, 'VL3D-E4002']);
    // the layout reader may ask for the packed sidecar as it is
    const url = `http://127.0.0.1:${port}/public/${(await call('/api/streams/import', { path: join(work, 'large.json') })).body.entry.path}`;
    const packed = await fetch(url, { headers: { 'x-vl3d-packed': '1', 'accept-encoding': 'gzip' } }), usual = await fetch(url, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(packed.headers.get('x-vl3d-packed'), 'gzip'); assert.equal(packed.headers.get('content-encoding'), null); assert.equal(usual.headers.get('content-encoding'), 'gzip');
    assert.equal(gunzipSync(Buffer.from(await packed.arrayBuffer())).toString(), await usual.text());
    console.log(`  slowest answer during an import of 60000 shapes: ${Math.round(slowest)} ms`);
  } finally { server.kill(); }
  console.log('layout watch passed');
} finally { rmSync(work, { recursive: true, force: true }); }
