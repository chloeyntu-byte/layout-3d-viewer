// What long work on the server says while it runs (operations with progress), and why it failed: also when the
// child process was killed or could only say that the memory ran out.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asRoot, oaLibrary } from '../fixtures/oa_library.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const work = mkdtempSync(join(tmpdir(), 'vl3d-operations-'));
const python = process.env.VL3D_PYTHON || 'python3';
// Stands in for the interpreter: the importer behaves as the file `behaviour` says, all other tools run.
const wrapper = join(work, 'python');
writeFileSync(wrapper, `#!/bin/bash
for word in "$@"; do case "$word" in *import_stream_layout.py)
  echo 'VL3D_IMPORT_PROGRESS {"stage": "import", "message": "Reading"}'
  case "$(cat ${join(work, 'behaviour')})" in
    killed) kill -9 $$ ;;
    memory) exec ${python} -c 'import sys, runpy; sys.argv = sys.argv[1:]; sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0]); import json_files
def full(*_): raise MemoryError()
json_files.encode_json = full
runpy.run_path(sys.argv[0], run_name="__main__")' "$@" ;;
    slow) sleep 0.4; echo 'VL3D_IMPORT_PROGRESS {"stage": "shapes", "message": "Placing cells", "done": 30, "total": 120}'; sleep 0.6 ;;
  esac ;; esac; done
exec ${python} "$@"
`);
chmodSync(wrapper, 0o755);
const behave = (how) => writeFileSync(join(work, 'behaviour'), how);
behave('');
const server = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--port', '0', '--data-dir', join(work, 'data'), '--state-dir', join(work, 'state')],
  { env: { ...process.env, VL3D_PYTHON: wrapper, XDG_CONFIG_HOME: join(work, 'config'), VL3D_CONFIG_DIR: join(work, 'config') } });
let log = '';
const request = async (base, path, body) => {
  const response = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'respond-async' }, body: JSON.stringify(body) } : {});
  return { status: response.status, body: await response.json() };
};
/** The final state of an operation and the progress seen on the way. */
async function follow(base, operation) {
  const seen = [];
  for (;;) {
    const { body } = await request(base, `/api/operations/${operation.operationId}`);
    const text = JSON.stringify(body.progress || null);
    if (seen.at(-1) !== text) seen.push(text);
    if (!['running', 'cancelling'].includes(body.state)) return { ...body, seen: seen.map((item) => JSON.parse(item)) };
    await new Promise((done) => setTimeout(done, 40));
  }
}
try {
  const port = await new Promise((done, fail) => {
    server.stdout.on('data', (chunk) => { log += chunk; const line = log.split('\n').find((text) => text.startsWith('VL3D_READY ')); if (line) done(JSON.parse(line.slice(11)).port); });
    server.stderr.on('data', (chunk) => { log += chunk; });
    server.on('exit', () => fail(new Error(log)));
  });
  const base = `http://127.0.0.1:${port}`;
  const source = join(work, 'source.json');
  copyFileSync(join(root, 'examples/pin-annotation-layout.json'), source);
  const run = async (how) => {
    behave(how);
    const answer = await request(base, '/api/streams/import', { path: source });
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    return follow(base, answer.body);
  };

  const killed = await run('killed');
  assert.equal(killed.state, 'failed'); assert.equal(killed.error.code, 'VL3D-E6004');
  assert.match(killed.error.message, /killed by the system.*memory of this machine ran out.*GB.*smaller top cell/s);
  const memory = await run('memory');
  assert.equal(memory.error.code, 'VL3D-E6004');
  assert.match(memory.error.message, /ran out of memory/);
  const slow = await run('slow');
  assert.equal(slow.state, 'succeeded', JSON.stringify(slow.error));
  assert.ok(slow.seen.some((item) => item?.stage === 'import'));
  assert.ok(slow.seen.some((item) => item?.stage === 'shapes' && item.done === 30 && item.total === 120), JSON.stringify(slow.seen));
} finally {
  await new Promise((done) => { server.on('exit', done); server.kill(); });
  rmSync(work, { recursive: true, force: true });
}

// An export of an OA library, followed the same way (stand-in for Virtuoso).
const library = oaLibrary();
try {
  if (asRoot) library.giveAway();
  if (library.readable) {
    const started = await library.start('operations');
    try {
      const base = `http://127.0.0.1:${started.port}`, sessionId = await started.session();
      const body = { sessionId, library: 'SYNTH', cell: 'TOP', view: 'layout', refresh: false };
      const answer = await request(base, '/api/layouts/prepare', body);
      assert.equal(answer.status, 202, JSON.stringify(answer.body));
      assert.equal((await request(base, '/api/layouts/prepare', body)).status, 409, 'one export at a time');
      const done = await follow(base, answer.body);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error)); assert.equal(done.result.entry.shapeCount, 5);
      assert.ok(done.seen.some((item) => ['start', 'read', 'convert', 'write'].includes(item?.stage)), JSON.stringify(done.seen));
      assert.equal((await request(base, '/api/layouts/prepare', body)).body.cached, true, 'a ready layout is answered at once');
      writeFileSync(join(library.library, 'hang'), '');
      const hanging = await request(base, '/api/layouts/prepare', { ...body, refresh: true });
      // Nothing changed, so Virtuoso is not even asked: make it describe a cell.
      assert.equal((await follow(base, hanging.body)).state, 'succeeded');
      library.save('UNIT', { shapes: [] });
      const stuck = await request(base, '/api/layouts/prepare', { ...body, refresh: true });
      let stage = '';
      for (let look = 0; look < 100 && stage !== 'read'; look += 1) { await new Promise((next) => setTimeout(next, 100)); stage = (await request(base, `/api/operations/${stuck.body.operationId}`)).body.progress?.stage; }
      assert.equal(stage, 'read', 'Virtuoso is at work');
      assert.equal((await fetch(`${base}/api/operations/${stuck.body.operationId}`, { method: 'DELETE' })).status, 202);
      assert.equal((await follow(base, stuck.body)).state, 'cancelled');
      rmSync(join(library.library, 'hang'), { force: true });
    } finally { await started.stop(); }
  }
} finally { await library.remove(); }
console.log('PASS operations: progress, reasons, cancelling');
