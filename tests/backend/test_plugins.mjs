// Plugin directories, enabled state, shared backend services (one process per id), their proxy routes, the
// manager API and `vl3d plugins`. Uses examples/plugins for the real Python service and a fake Node one.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VIEWER_VERSION, incompatibility, loadExtensionManifest } from '../../tools/extensions.mjs';
import { createExtensionRegistry, pluginDirectories, pluginHome, scanPluginDirectory } from '../../tools/plugins.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'vl3d-plugins-')));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid) => { for (let attempt = 0; attempt < 80 && alive(pid); attempt += 1) await pause(50); return !alive(pid); };

const serviceSource = `import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.STARTS, process.pid + '\\n');
if (process.env.FAIL_FLAG && (await import('node:fs')).existsSync(process.env.FAIL_FLAG)) { console.error('fixture: refusing to start'); process.exit(3); }
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') { setTimeout(() => res.end('{"ok":true,"packs":{"alpha":{"state":"ready"},"twin":{"state":"unavailable","reason":"numpy is missing"}}}'), 60); return; }
    if (req.url === '/crash') { res.end('{}', () => process.exit(7)); return; }
    res.end(JSON.stringify({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString(), pid: process.pid, cwd: process.cwd(),
      prefix: req.headers['x-forwarded-prefix'] || null, plugin: req.headers['x-vl3d-extension'] || null, service: process.env.VL3D_SERVICE_ID || null, pythonPath: process.env.PYTHONPATH }));
  });
}).listen(port, '127.0.0.1');
`;
const suite = join(directory, 'suite');
mkdirSync(suite, { recursive: true });
writeFileSync(join(suite, 'service.mjs'), serviceSource);
function plugin(base, name, manifest = {}) {
  const path = join(base, name);
  mkdirSync(join(path, 'web'), { recursive: true });
  writeFileSync(join(path, 'web/plugin.js'), 'export function activate() {}\n');
  writeFileSync(join(path, 'vl3d-extension.json'), typeof manifest === 'string' ? manifest : JSON.stringify({ id: name, name: `Plugin ${name}`, version: '1.2.3', ...manifest }));
  return path;
}
const starts = join(directory, 'starts.log');
const failFlag = join(directory, 'fail');
const backend = { service: 'fake-core', command: [process.execPath, 'service.mjs', '--port', '{port}'], cwd: '{extensionDir}/..', env: { STARTS: starts, FAIL_FLAG: failFlag, PYTHONPATH: '{extensionDir}/..' } };
const alpha = plugin(suite, 'alpha', { backend, activation: 'lazy', modes: [{ id: 'alpha-mode', title: 'Alpha', shortLabel: 'A mode' }], settings: true, technology: ['roles', 'not/a name'], description: 'First' });
plugin(suite, 'beta', { backend });
plugin(suite, 'gamma');
mkdirSync(join(suite, 'not-a-plugin'));
plugin(suite, '.hidden-plugin');
const startCount = () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').length : 0);

// ---- directories and manifests -----------------------------------------------------------------------
assert.equal(pluginHome({ HOME: '/users/me' }), '/users/me/.local/share/vl3d/plugins');
assert.equal(pluginHome({ HOME: '/users/me', XDG_DATA_HOME: '/xdg' }), '/xdg/vl3d/plugins');
assert.deepEqual(pluginDirectories({ added: ['/added'], cli: ['suite'], environment: { VL3D_PLUGINS: ['/env/a', suite, ''].join(delimiter), HOME: '/users/me' }, config: { plugins: ['~/mine', 'rel'] }, cwd: directory, root: '/project', dataRoot: '/data' })
  .map((entry) => [entry.path, entry.source]), [
  [suite, '--plugins'], ['/env/a', 'VL3D_PLUGINS'], ['/users/me/mine', 'config'], ['/project/rel', 'config'], ['/added', 'added'], ['/users/me/.local/share/vl3d/plugins', 'default'], ['/data/plugins', 'cache'],
], 'command line, environment, configuration, added folders, the plugin folder, the old place; duplicates dropped');
assert.deepEqual(scanPluginDirectory({ path: suite, source: 'x' }).map((entry) => entry.path.slice(suite.length + 1)), ['alpha', 'beta', 'gamma'], 'sub-directories with a manifest, by name');
assert.deepEqual(scanPluginDirectory({ path: alpha, source: 'x' }).map((entry) => entry.path), [alpha], 'a plugin given directly');
assert.deepEqual(scanPluginDirectory({ path: join(directory, 'missing'), source: 'x' }), []);
const loaded = loadExtensionManifest(alpha, { mountRoot: suite });
assert.equal(loaded.backend.service, 'fake-core');
assert.equal(loaded.backend.cwd, suite, 'a service may start above its plugin');
assert.throws(() => loadExtensionManifest(alpha), /repository or the mounted directory/, 'but not anywhere: neither a repository nor a named directory');
writeFileSync(join(suite, 'pyproject.toml'), '');
assert.equal(loadExtensionManifest(alpha).backend.cwd, suite, 'a project file above the plugin marks its repository');
rmSync(join(suite, 'pyproject.toml'));
assert.throws(() => loadExtensionManifest(plugin(suite, 'too-far', { backend: { ...backend, cwd: '{extensionDir}/../..' } }), { mountRoot: suite }), /repository/);
rmSync(join(suite, 'too-far'), { recursive: true });
assert.equal(loaded.backend.healthPath, '/health', 'services default to /health');
assert.throws(() => loadExtensionManifest(plugin(directory, 'badservice', { backend: { ...backend, service: 'a b' } })), /backend\.service/);
assert.throws(() => loadExtensionManifest(plugin(directory, 'legacy-escape', { backend: { ...backend, service: undefined } })), /inside the extension/, 'without a service, cwd stays inside');

// Plugins made for a newer viewer.
assert.equal(incompatibility(undefined), '');
for (const [wanted, viewer, ok] of [['1.3', '1.3.0', true], ['1.3.1', '1.3.0', false], ['1.2.9', '1.3.0', true], ['2', '1.9.9', false], ['1.3.0', '1.3.0-rc1', true], ['1.10', '1.9.0', false]]) assert.equal(incompatibility(wanted, viewer) === '', ok, `${wanted} on ${viewer}`);
assert.throws(() => incompatibility('new'), /minViewerVersion/);
assert.equal(loaded.modes[0].shortLabel, 'A mode');

// ---- registry: state, one process, failures, reclaim ---------------------------------------------------------
const development = plugin(join(directory, 'dev'), 'gamma', { version: '9.9.9' });
const make = (extra = {}) => createExtensionRegistry({ plugins: [suite], environment: { ...process.env, VL3D_PLUGINS: '', VL3D_EXTENSIONS: '', XDG_DATA_HOME: join(directory, 'xdg') }, root: directory, dataRoot: join(directory, 'data'), configDirectory: join(directory, 'config'), log: () => {}, ...extra });
const registry = make({ extensions: [development] });
assert.deepEqual(registry.publicList().extensions.map((entry) => [entry.id, entry.version, entry.enabled, entry.plugin]), [['gamma', '9.9.9', true, false], ['alpha', '1.2.3', true, true], ['beta', '1.2.3', true, true]]);
assert.equal(registry.rejected.length, 0, 'an installed copy of an explicit mount is not an error');
assert.equal(registry.shadowed[0].id, 'gamma');
assert.deepEqual(registry.publicList().extensions[1].backend, { service: 'fake-core', state: 'stopped' });
assert.equal(registry.publicList().extensions[0].backend, null);
assert.deepEqual(registry.publicList().extensions.map((entry) => entry.technology), [[], ['roles'], []]);
const [first, second] = await Promise.all(['alpha', 'beta'].map((id) => registry.ensureBackend(registry.require(id))));
assert.equal(first.port, second.port, 'two plugins, one service process');
assert.equal(startCount(), 1);
assert.equal(registry.publicList().extensions[2].backend.state, 'ready', 'the state is the service state for both');
const servicePid = registry.backends.get('service:fake-core').child.pid;
await registry.setEnabled('alpha', false);
assert.ok(alive(servicePid), 'still used by beta');
assert.throws(() => registry.require('alpha'), /disabled/);
assert.deepEqual(JSON.parse(readFileSync(join(directory, 'config/plugins.json'), 'utf8')), { schemaVersion: 1, disabled: ['alpha'], directories: [] });
await registry.setEnabled('beta', false);
assert.ok(await gone(servicePid), 'reclaimed when nobody uses it');
assert.equal(registry.backends.size, 0);
assert.deepEqual(make().publicList().extensions.map((entry) => [entry.id, entry.enabled]), [['alpha', false], ['beta', false], ['gamma', true]], 'the choice survives a restart');
await registry.setEnabled('gamma', false);
assert.equal(make({ extensions: [development] }).extensions.get('gamma').enabled, true, 'an explicit mount is switched off for this run only');
await registry.setEnabled('alpha', true);
await registry.setEnabled('beta', true);
writeFileSync(failFlag, '');
await assert.rejects(registry.ensureBackend(registry.require('beta')), (error) => /exited during startup \(code 3\)/.test(error.message) && /refusing to start/.test(error.details.output));
assert.equal(registry.publicList().extensions[1].backend.state, 'error');
assert.match(registry.managerList().extensions[1].backend.output, /refusing to start/);
assert.equal(registry.doctor().find((entry) => entry.id === 'alpha').level, 'error');
rmSync(failFlag);
await registry.restartBackend('alpha');
assert.equal(registry.publicList().extensions[1].backend.state, 'ready', 'restart clears the failure');
const switchedOff = assert.rejects(registry.restartBackend('alpha'), /disabled/, 'switching off during a restart ends it');
await registry.setEnabled('alpha', false);
await registry.setEnabled('beta', false);
await switchedOff;
await registry.setEnabled('beta', true);
const starting = assert.rejects(registry.ensureBackend(registry.require('beta')), /stopped while starting/, 'switching off during a start ends it');
await registry.setEnabled('beta', false);
await starting;
assert.equal(registry.backends.size, 0);
await registry.setEnabled('alpha', true);
await registry.setEnabled('beta', true);
// Rescan: new, removed and edited plugins.
plugin(suite, 'delta', { modes: [{ id: 'alpha-mode', title: 'Clash' }] });
plugin(suite, 'broken', '{ nope');
rmSync(join(suite, 'gamma'), { recursive: true });
await registry.rescan();
assert.deepEqual([...registry.extensions.keys()], ['gamma', 'alpha', 'beta']);
assert.equal(registry.extensions.get('gamma').enabled, false, 'a rescan keeps the switch of an explicit mount');
assert.deepEqual(registry.rejected.map((entry) => /not valid JSON|already declared/.test(entry.message)), [true, true]);
assert.ok(registry.doctor().filter((entry) => entry.level === 'error').length >= 2);
rmSync(join(suite, 'delta'), { recursive: true });
rmSync(join(suite, 'broken'), { recursive: true });
const future = plugin(suite, 'future', { backend, minViewerVersion: '99.0', activation: 'lazy', modes: [{ id: 'future-mode', title: 'Future' }] });
await registry.rescan();
const early = registry.publicList().extensions.find((entry) => entry.id === 'future');
assert.equal(early.incompatible, `Needs Layout 3D Viewer 99.0.0 or newer; this is ${VIEWER_VERSION}`);
assert.equal(early.enabled, true, 'the user\'s switch is a separate matter');
assert.throws(() => registry.require('future'), /cannot run: Needs/);
assert.match(registry.doctor().find((entry) => entry.id === 'future').message, /Needs Layout 3D Viewer/);
rmSync(future, { recursive: true });
const twin = plugin(suite, 'twin', { backend: { ...backend, env: { STARTS: starts, OTHER: '1' } } });
await registry.rescan();
assert.match(registry.doctor().find((entry) => entry.id === 'twin').message, /differently from alpha/);
await registry.ensureBackend(registry.require('alpha'));
const states = Object.fromEntries(registry.publicList().extensions.map((entry) => [entry.id, entry.backend]));
assert.deepEqual([states.alpha.state, states.twin.state], ['ready', 'error'], 'one service may serve some plugins and not others');
assert.match(states.twin.detail, /numpy is missing/);
rmSync(twin, { recursive: true });
registry.stopAll();

// ---- server routes ----------------------------------------------------------------------------------------
rmSync(starts, { force: true });
const dataDirectory = join(directory, 'data');
mkdirSync(join(dataDirectory, 'plugins'), { recursive: true });
symlinkSync(join(root, 'examples/plugins/net-table'), join(dataDirectory, 'plugins/net-table'));
const environment = { ...process.env, VL3D_EXTENSIONS: '', VL3D_PLUGINS: suite, PYTHONPATH: '/users/me/lib', XDG_DATA_HOME: join(directory, 'xdg'), VL3D_CONFIG_DIR: join(directory, 'config'), VL3D_CONFIG: join(directory, 'config/none.json') };
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--port', '0', '--data-dir', dataDirectory, '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'], env: environment });
let output = '';
child.stdout.on('data', (value) => { output += value; });
child.stderr.on('data', (value) => { output += value; });
let port;
function call(path, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolveCall, rejectCall) => {
    const req = request({ agent: false, host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let json = null; try { json = JSON.parse(text); } catch { json = null; } resolveCall({ status: res.statusCode, text, json }); });
    });
    req.on('error', rejectCall);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const manage = (body, headers) => call('/api/plugins', { method: 'POST', body, headers });
const cli = (...args) => spawnSync(process.execPath, [join(root, 'tools/vl3d.mjs'), 'plugins', ...args], { encoding: 'utf8', cwd: directory, env: { ...environment, VL3D_DATA_DIR: dataDirectory } });
try {
  for (let attempt = 0; attempt < 400 && !port; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) port = JSON.parse(line.slice(11)).port; else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  const listing = (await call('/api/extensions')).json;
  assert.deepEqual(listing.extensions.map((entry) => [entry.id, entry.enabled, entry.hasBackend, entry.backend]), [
    ['alpha', true, true, { service: 'fake-core', state: 'stopped' }], ['beta', true, true, { service: 'fake-core', state: 'stopped' }],
    ['net-table', true, true, { service: 'example-service', state: 'stopped' }],
  ], 'VL3D_PLUGINS and the old place in the cache (links included)');
  assert.ok(!JSON.stringify(listing).includes(directory), 'the public list holds no paths');
  assert.equal((await call('/public/data/plugins/net-table/vl3d-extension.json')).status, 403, 'plugins are not public data');
  assert.equal((await call('/ext/net-table/web/plugin.js')).status, 200);
  const [a, b, c] = await Promise.all([call('/api/ext/alpha/x/y?q=1', { method: 'POST', body: { n: 1 } }), call('/api/ext/beta'), call('/api/services/fake-core/session', { method: 'POST', body: { s: 1 } })]);
  assert.deepEqual([a.json.url, a.json.prefix, a.json.plugin, a.json.body, a.json.cwd, a.json.service], ['/alpha/x/y?q=1', '/api/ext/alpha', 'alpha', '{"n":1}', suite, 'fake-core']);
  assert.equal(b.json.url, '/beta/');
  assert.match(a.json.pythonPath, /suite\/(alpha|beta)\/\.\.:\/users\/me\/lib$/, 'PYTHONPATH is extended, not replaced');
  assert.deepEqual([c.json.url, c.json.prefix, c.json.plugin], ['/session', '/api/services/fake-core', null]);
  assert.equal(new Set([a.json.pid, b.json.pid, c.json.pid]).size, 1);
  assert.equal(startCount(), 1, 'three simultaneous first requests start one process');
  assert.equal((await call('/api/services/fake-core/health')).json.ok, true);
  assert.equal((await call('/api/services/unknown/health')).status, 404);
  assert.equal((await call('/api/services/fake-core/..%2fx')).status, 403);
  assert.equal((await call('/api/services/fake-core/health', { headers: { origin: 'http://attacker.example' } })).status, 403);
  assert.equal((await manage({ action: 'disable', id: 'beta' }, { origin: 'http://attacker.example' })).status, 403);
  const manager = (await call('/api/plugins')).json;
  assert.equal(manager.extensions[0].directory, alpha);
  assert.equal(manager.extensions[0].settings, true);
  assert.deepEqual(manager.directories.map((entry) => [entry.path, entry.exists]), [[suite, true], [join(directory, 'xdg/vl3d/plugins'), false], [join(dataDirectory, 'plugins'), true]]);
  assert.deepEqual(manager.extensions.map((entry) => entry.source), ['VL3D_PLUGINS', 'VL3D_PLUGINS', 'cache']);
  assert.match((await call('/api/guides/plugins')).text, /^# Plugins/);
  const restarted = await manage({ action: 'restart', id: 'beta' });
  assert.equal(restarted.status, 200, restarted.text);
  assert.ok(await gone(a.json.pid));
  assert.equal(startCount(), 2);
  await call('/api/services/fake-core/crash');
  await pause(200);
  assert.match((await call('/api/plugins')).json.extensions[0].backend.detail, /exited \(code 7\)/);
  assert.equal((await call('/api/ext/alpha/again')).status, 200, 'a crashed service starts again on the next request');
  const disabled = await manage({ action: 'disable', id: 'alpha' });
  assert.equal(disabled.json.extensions[0].enabled, false);
  assert.equal((await call('/api/ext/alpha/x')).status, 404);
  assert.equal((await call('/ext/alpha/web/plugin.js')).status, 404);
  assert.equal((await manage({ action: 'explode' })).status, 400);
  assert.equal((await manage({ action: 'enable', id: 'nope' })).status, 404);
  // The real Python example service, reached through a link in the data directory.
  const session = await call('/api/services/example-service/session', { method: 'POST', body: { nets: [{ name: 'A', shapeCount: 1 }, { name: 'B', shapeCount: 5 }] } });
  assert.equal(session.status, 200, session.text);
  const rows = await call('/api/ext/net-table/rows', { method: 'POST', body: { sessionId: session.json.sessionId, request: { page: 0, pageSize: 10 } } });
  assert.deepEqual(rows.json.rows.map((row) => row.name), ['B', 'A']);

  // ---- command line, against the same state file --------------------------------------------------------
  const list = cli('list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /alpha\s+1\.2\.3\s+disabled\s+alpha-mode\s+fake-core/);
  assert.equal(cli('enable', 'alpha').status, 0);
  assert.equal((await call('/api/extensions')).json.extensions[0].enabled, true, 'a running server follows the command line');
  // Folders registered in place.
  const elsewhere = join(directory, 'elsewhere');
  plugin(elsewhere, 'omega');
  const add = cli('add', 'elsewhere');
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /Added .*elsewhere \(1 plugin: omega\)/);
  assert.equal(cli('add', 'elsewhere').status, 0, 'adding twice is harmless');
  assert.match(cli('list').stdout, /omega\s+1\.2\.3\s+enabled\s+-\s+-\s+added\s+\S+elsewhere\/omega/);
  assert.deepEqual((await call('/api/extensions')).json.extensions.map((entry) => entry.id), ['alpha', 'beta', 'omega', 'net-table'], 'a running server finds them on the next look');
  assert.equal(cli('disable', 'omega').status, 0);
  assert.equal(cli('remove', elsewhere).status, 0);
  assert.equal((await call('/api/extensions')).json.extensions.length, 3);
  assert.ok(existsSync(join(elsewhere, 'omega/vl3d-extension.json')), 'the files are untouched');
  assert.match(cli('remove', elsewhere).stderr, /was not added/);
  assert.match(cli('add', join(directory, 'data')).stderr, /holds no plugin/);
  assert.equal(cli('add').status, 2);
  assert.equal(cli('disable', 'nope').status, 2);
  assert.equal(cli('disable').status, 2);
  assert.equal(cli('frobnicate').status, 2);
  assert.equal(JSON.parse(cli('list', '--json').stdout).extensions.length, 3);
  const doctor = cli('doctor', '--json');
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  assert.match(JSON.parse(doctor.stdout).checks.find((entry) => entry.id === 'beta').message, /running/);
  const folder = JSON.parse(cli('list', '--json').stdout).directories.find((entry) => entry.default);
  if (folder && !folder.exists) {
    assert.match(cli('doctor').stdout, /^\[--\] Not used: the plugin folder .* has not been created$/m);
    assert.doesNotMatch(cli('doctor').stdout, /OK\].*(does not exist|not been created)/);
  } else assert.doesNotMatch(cli('doctor').stdout, /has not been created/);
  writeFileSync(failFlag, '');
  const failing = cli('doctor');
  assert.equal(failing.status, 1);
  assert.match(failing.stdout, /FAIL\] alpha: Service fake-core exited[\s\S]*refusing to start/);
  assert.equal((await call('/favicon.ico')).status, 204, 'what a browser asks for by itself is no error');
  // The backend of the example plugins ends also when its viewer was killed and could not stop it.
  const viewer = spawn(process.execPath, ['-e', `const { pid } = require('node:child_process').spawn(process.argv[1], [process.argv[2], '--port', '0'], { detached: true, stdio: 'ignore' }); console.log(pid); setInterval(() => {}, 1000);`,
    process.env.VL3D_PYTHON || 'python3', join(root, 'examples/plugins/shared-service/serve.py')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const orphan = Number(await new Promise((done) => viewer.stdout.once('data', (value) => done(String(value)))));
  try {
    await new Promise((done) => setTimeout(done, 1500));
    assert.ok(alive(orphan), 'it runs as long as the viewer');
    viewer.kill('SIGKILL');
    for (let attempt = 0; attempt < 100 && alive(orphan); attempt += 1) await new Promise((done) => setTimeout(done, 50));
    assert.ok(!alive(orphan), 'and no longer');
  } finally { viewer.kill('SIGKILL'); if (alive(orphan)) process.kill(orphan, 'SIGKILL'); }
  const pid = (await call('/api/ext/beta/x')).json.pid;
  child.kill('SIGTERM');
  await new Promise((done) => child.once('exit', done));
  assert.ok(await gone(pid), 'the server stops services on exit');
  console.log('Plugin tests passed: directories, state, shared services, proxy routes, manager API, command line');
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
  rmSync(directory, { recursive: true, force: true });
}
