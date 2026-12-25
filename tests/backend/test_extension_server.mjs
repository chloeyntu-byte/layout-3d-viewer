// Server side of the extension API: mounts, static files (traversal/symlink guards), reverse proxy with
// lazily started backends, coded errors, /api/layouts/source and backend shutdown.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionMountRequests, loadExtensionManifest, ExtensionRegistry, resolveExtensionPython } from '../../tools/extensions.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-extension-server-'));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function extension(name, manifest, files = {}) {
  const path = join(directory, name);
  mkdirSync(join(path, 'web'), { recursive: true });
  writeFileSync(join(path, 'vl3d-extension.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  for (const [file, text] of Object.entries({ 'web/plugin.js': 'export function activate() {}\n', ...files })) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  return path;
}

const backendSource = `import { createServer } from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    if (req.url === '/health') { res.end('ok'); return; }
    if (req.url.startsWith('/binary')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(body); return; }
    res.writeHead(req.url.startsWith('/teapot') ? 418 : 200, { 'content-type': 'application/json', 'x-backend': 'yes', connection: 'close' });
    res.end(JSON.stringify({ method: req.method, url: req.url, length: body.length, prefix: req.headers['x-forwarded-prefix'] || null,
      extension: req.headers['x-vl3d-extension'] || null, auth: req.headers.authorization || null, cookie: req.headers.cookie || null,
      env: process.env.FIXTURE_FLAG || null, dir: process.env.FIXTURE_DIR || null, python: process.env.FIXTURE_PY || null,
      cwd: process.cwd(), pid: process.pid }));
  });
}).listen(port, '127.0.0.1');
`;

const outside = join(directory, 'outside-secret.js');
writeFileSync(outside, 'export const secret = 1;\n');
const good = extension('good', {
  id: 'good-ext', name: 'Good', version: '0.1.0', apiVersion: 1, entry: 'web/plugin.js',
  backend: { command: [process.execPath, '{extensionDir}/backend.mjs', '--port', '{port}'], cwd: '{extensionDir}', healthPath: '/health',
    env: { FIXTURE_FLAG: 'on', FIXTURE_DIR: '{extensionDir}', FIXTURE_PY: '{python}' } },
}, { 'backend.mjs': backendSource, '.hidden.js': 'secret', 'web/style.css': 'body{}' });
symlinkSync(outside, join(good, 'web', 'escape.js'));
const dead = extension('dead', { id: 'dead-ext', entry: 'web/plugin.js', backend: { url: 'http://127.0.0.1:9' } });
const duplicate = extension('duplicate', { id: 'good-ext', entry: 'web/plugin.js' });
const broken = extension('broken', '{ not json');
const escaping = extension('escaping', { id: 'escaping', entry: '../outside-secret.js' });
const remote = extension('remote', { id: 'remote', backend: { url: 'http://192.0.2.1:80' } });
const viaEnvironment = extension('env', { id: 'env-ext' });

// Manifest and mount-order unit checks.
assert.equal(loadExtensionManifest(good).backend.kind, 'command');
assert.throws(() => loadExtensionManifest(escaping), /inside the extension/);
assert.throws(() => loadExtensionManifest(remote), /127\.0\.0\.1/);
assert.throws(() => loadExtensionManifest(broken), /not valid JSON/);
assert.throws(() => loadExtensionManifest(extension('badcwd', { id: 'badcwd', backend: { command: ['x'], cwd: '{python}' } })), /extensionDir/);
assert.throws(() => loadExtensionManifest(extension('escapecwd', { id: 'escapecwd', backend: { command: ['x'], cwd: '{extensionDir}/../..' } })), /inside the extension/);
assert.equal(resolveExtensionPython({ VL3D_PYTHON: '/env/python' }, { tools: { python: '/tools/python' } }), '/env/python');
assert.equal(resolveExtensionPython({}, { native: { nativePython: '/native/python' }, tools: { python: '/tools/python' } }), '/native/python');
assert.equal(resolveExtensionPython({}, { tools: { python: '/tools/python' } }), '/tools/python');
assert.equal(resolveExtensionPython({}, {}), 'python3');
const requests = extensionMountRequests({
  cli: ['good', good], environment: { VL3D_EXTENSIONS: [dead, '', good].join(delimiter), HOME: directory },
  config: { extensions: [viaEnvironment, 7] }, cwd: directory, root: directory,
});
assert.deepEqual(requests.map((entry) => [entry.path, entry.source]), [
  [good, 'command-line'], [dead, 'environment:VL3D_EXTENSIONS'], [viaEnvironment, 'config'], ['', 'config'],
], 'command line first, duplicates dropped, invalid config entries reported');
// Analysis-mode declarations (lazy extensions).
const lazyA = extension('lazy-a', { id: 'lazy-a', activation: 'lazy', modes: [{ id: 'mode-a', title: 'Mode A', requires: { layout: true, extra: 1 }, unknownField: 1 }], provides: ['svc.a'], futureField: true });
const lazyClash = extension('lazy-clash', { id: 'lazy-clash', activation: 'lazy', modes: [{ id: 'mode-a', title: 'Again' }] });
assert.deepEqual(loadExtensionManifest(lazyA).modes, [{ id: 'mode-a', title: 'Mode A', requires: { backend: false, layout: true } }]);
assert.equal(loadExtensionManifest(lazyA).activation, 'lazy');
assert.equal(loadExtensionManifest(good).activation, 'startup', 'old manifests default to startup');
assert.deepEqual(loadExtensionManifest(good).modes, []);
for (const [name, manifest, pattern] of [
  ['bad-activation', { id: 'bad-activation', activation: 'eager' }, /activation/],
  ['bad-mode-id', { id: 'bad-mode-id', modes: [{ id: 'Bad Mode' }] }, /modes\[0\]\.id/],
  ['dup-mode', { id: 'dup-mode', modes: [{ id: 'x' }, { id: 'x' }] }, /declared twice/],
  ['lazy-empty', { id: 'lazy-empty', activation: 'lazy' }, /never load/],
  ['bad-service', { id: 'bad-service', provides: ['no spaces'] }, /service name/],
]) assert.throws(() => loadExtensionManifest(extension(name, manifest)), pattern, name);
const modeRegistry = new ExtensionRegistry([{ path: lazyA, source: 'command-line' }, { path: lazyClash, source: 'command-line' }], { log: () => {} });
assert.deepEqual(modeRegistry.publicList().extensions.map((entry) => [entry.id, entry.activation, entry.modes.map((mode) => mode.id), entry.provides]),
  [['lazy-a', 'lazy', ['mode-a'], ['svc.a']]]);
assert.match(modeRegistry.publicList().rejected[0].message, /Mode id mode-a is already declared/);
const registry = new ExtensionRegistry(requests, { log: () => {} });
assert.deepEqual([...registry.extensions.keys()], ['good-ext', 'dead-ext', 'env-ext']);
assert.equal(registry.rejected.length, 1);

const dataDirectory = join(directory, 'data');
mkdirSync(dataDirectory);
writeFileSync(join(dataDirectory, 'demo.json'), '{"cell":"DEMO","shapes":[],"instances":[]}');
writeFileSync(join(dataDirectory, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [{ library: 'LIB', cell: 'DEMO', view: 'layout', path: 'data/demo.json' }] }));
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', dataDirectory, '--state-dir', join(directory, 'state'),
  '--extension', good, '--extension', dead, '--extension', duplicate, '--extension', broken, '--extension', join(directory, 'missing')], {
  stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VL3D_EXTENSIONS: viaEnvironment, XDG_DATA_HOME: join(directory, 'xdg'), VL3D_CONFIG_DIR: join(directory, 'config'), VL3D_PYTHON: '/opt/fixture/python3' },
});
let output = '';
child.stdout.on('data', (value) => { output += value; });
child.stderr.on('data', (value) => { output += value; });

function call(path, options = {}) {
  return new Promise((resolveCall, rejectCall) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method || 'GET', headers: { host: `127.0.0.1:${port}`, ...(options.headers || {}) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(body.toString('utf8')); } catch { json = null; }
        resolveCall({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on('error', rejectCall);
    req.end(options.body);
  });
}

let port;
try {
  for (let attempt = 0; attempt < 400 && !port; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) port = JSON.parse(line.slice(11)).port;
    else if (child.exitCode !== null) throw new Error(output);
    else await pause(25);
  }
  assert.ok(port, output);
  assert.match(output, /VL3D-E2024/, 'rejected mounts are logged with their code');

  const listing = await call('/api/extensions');
  assert.equal(listing.status, 200);
  assert.deepEqual(listing.json.extensions.map((entry) => [entry.id, entry.entry, entry.hasBackend]), [
    ['good-ext', '/ext/good-ext/web/plugin.js', true],
    ['dead-ext', '/ext/dead-ext/web/plugin.js', true],
    ['env-ext', '/ext/env-ext/web/plugin.js', false],
  ], 'command line before VL3D_EXTENSIONS; duplicate ids and invalid mounts rejected');
  assert.equal(listing.json.rejected.length, 3);
  assert.ok(listing.json.rejected.every((entry) => entry.code === 'VL3D-E2024'));

  const script = await call('/ext/good-ext/web/plugin.js');
  assert.equal(script.status, 200);
  assert.match(script.headers['content-type'], /^text\/javascript/);
  assert.match(script.headers['content-security-policy'], /default-src 'self'/);
  assert.equal((await call('/ext/good-ext/web/style.css')).headers['content-type'], 'text/css; charset=utf-8');
  for (const [path, status] of [
    ['/ext/good-ext/web/../../outside-secret.js', 404], // URL normalisation leaves /ext/ entirely
    ['/ext/good-ext/web/%2e%2e/%2e%2e/outside-secret.js', 404], // %2e%2e segments are normalised too
    ['/ext/good-ext/..%2f..%2foutside-secret.js', 403],
    ['/ext/good-ext/web/escape.js', 403],
    ['/ext/good-ext/.hidden.js', 403],
    ['/ext/good-ext/web/missing.js', 404],
    ['/ext/unknown/web/plugin.js', 404],
    ['/ext/good-ext/', 404],
  ]) {
    const response = await call(path);
    assert.equal(response.status, status, `${path} -> ${response.status}`);
    assert.ok(!response.body.toString('utf8').includes('secret = 1'), `${path} must not leak outside files`);
  }
  assert.equal((await call('/ext/good-ext/web/plugin.js', { method: 'POST' })).status, 405);

  assert.equal(output.includes('backend.mjs'), false);
  const echoed = await call('/api/ext/good-ext/echo/a%20b?x=1&y=2', {
    method: 'POST', body: JSON.stringify({ hello: 'world' }),
    headers: { 'content-type': 'application/json', authorization: 'Bearer leak', cookie: 'a=b' },
  });
  assert.equal(echoed.status, 200, echoed.body.toString());
  assert.equal(echoed.headers['x-backend'], 'yes');
  assert.equal(echoed.headers['cache-control'], 'no-store');
  assert.deepEqual({ ...echoed.json, pid: 0 }, {
    method: 'POST', url: '/echo/a%20b?x=1&y=2', length: 17, prefix: '/api/ext/good-ext', extension: 'good-ext',
    auth: null, cookie: null, env: 'on', dir: good, python: '/opt/fixture/python3', cwd: good, pid: 0,
  }, 'method, path, query and body pass through; credentials do not; {extensionDir}/{python} expand');
  const backendPid = echoed.json.pid;
  const again = await call('/api/ext/good-ext/echo', { method: 'GET' });
  assert.equal(again.json.pid, backendPid, 'the backend is started once and reused');
  assert.equal((await call('/api/ext/good-ext/teapot')).status, 418, 'backend status codes are preserved');
  const bytes = Buffer.alloc(256);
  for (let value = 0; value < 256; value += 1) bytes[value] = value;
  const binary = await call('/api/ext/good-ext/binary', { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
  assert.deepEqual(binary.body, bytes, 'binary bodies round-trip');
  const large = Buffer.alloc(65 * 1024 * 1024, 7);
  const big = await call('/api/ext/good-ext/large', { method: 'POST', body: large, headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(big.json.length, large.length, 'bodies above 64 MiB are proxied');

  const down = await call('/api/ext/dead-ext/anything');
  assert.equal(down.status, 502);
  assert.equal(down.json.error.code, 'VL3D-E8010');
  const none = await call('/api/ext/env-ext/anything');
  assert.equal(none.status, 404);
  assert.equal(none.json.error.code, 'VL3D-E8010');
  assert.equal((await call('/api/ext/unknown/anything')).json.error.code, 'VL3D-E2024');
  const crossOrigin = await call('/api/ext/good-ext/echo', { headers: { origin: 'http://attacker.example' } });
  assert.equal(crossOrigin.status, 403, 'cross-origin requests never reach a backend');

  const source = await call(`/api/layouts/source?key=${encodeURIComponent('LIB/DEMO/layout')}`);
  assert.equal(source.status, 200);
  assert.equal(source.json.path, join(dataDirectory, 'demo.json'));
  assert.equal((await call('/api/layouts/source?key=example%2Fphysical-trace')).json.path, join(root, 'examples', 'physical-trace-demo.json'));
  const profile = await call('/api/profiles/source?id=example-process');
  assert.equal(profile.status, 200);
  assert.equal(profile.json.path, join(root, 'profiles', 'example-process.json'));
  const missingProfile = await call('/api/profiles/source?id=no-such-profile');
  assert.equal(missingProfile.status, 404);
  assert.equal(missingProfile.json.error.code, 'VL3D-E5008');
  assert.equal((await call('/api/profiles/source?id=..%2Fetc')).status, 404);
  const unknown = await call('/api/layouts/source?key=LIB%2FNOPE%2Flayout');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, 'VL3D-E8006');

  child.kill('SIGTERM');
  await new Promise((done) => child.once('exit', done));
  let alive = true;
  for (let attempt = 0; attempt < 40 && alive; attempt += 1) {
    try { process.kill(backendPid, 0); await pause(50); } catch { alive = false; }
  }
  assert.equal(alive, false, 'the server stops extension backends on exit');
  console.log('Extension server tests passed: mounts, static guards, proxy, lazy backends, coded errors, layout source');
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(directory, { recursive: true, force: true });
}
