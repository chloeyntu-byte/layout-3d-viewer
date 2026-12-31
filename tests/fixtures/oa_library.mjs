// A small OA library with a stand-in for Virtuoso, for tests of the server and of the page.
import './own_config.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const asRoot = process.getuid?.() === 0;
export const other = 65534; // the account that owns the library when the tests run as root
const python = process.env.VL3D_PYTHON || 'python3';

export const rect = (layer, x1, y1, x2, y2) => ({ type: 'rect', layer, purpose: 'drawing', width: 0, net: '', points: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]], path: null });

export function oaLibrary() {
  const work = mkdtempSync(join(tmpdir(), 'vl3d-oa-'));
  chmodSync(work, 0o755);
  const library = join(work, 'SYNTH'), bin = join(work, 'bin');
  const chownAll = (path) => { chownSync(path, other, other); if (statSync(path).isDirectory()) for (const name of readdirSync(path)) chownAll(join(path, name)); };
  const save = (name, cell) => {
    mkdirSync(join(library, name, 'layout'), { recursive: true });
    for (const path of [join(library, name, 'layout', 'layout.oa'), join(library, `${name}.json`)]) writeFileSync(path, JSON.stringify({ cell: name, kind: 'cell', vias: [], pins: [], instances: [], shapes: [], ...cell }));
  };
  const exchange = join(work, 'exchange'); // not /var/tmp: other tests may be running with the same account
  mkdirSync(exchange); if (asRoot) chownSync(exchange, other, other);
  mkdirSync(library); mkdirSync(bin);
  save('UNIT', { shapes: [rect('M1', 0, 0, 300, 100), rect('M2', 0, 0, 90, 90)] });
  save('TOP', { shapes: [rect('M1', 0, 0, 9000, 200)], instances: [['A', 'UNIT', 0, 500, 'R0'], ['B', 'UNIT', 700, 500, 'MX']] });
  writeFileSync(join(library, 'cdsinfo.tag'), 'CDSLIBRARY\n');
  writeFileSync(join(work, 'cds.lib'), `DEFINE SYNTH ${library}\n`);
  writeFileSync(join(work, 'site.sh'), `export PATH="${bin}:$PATH"\nid -u >> ${library}/site 2>/dev/null || true\n`);
  writeFileSync(join(bin, 'virtuoso'), `#!/bin/bash\nid -u >> ${library}/accounts\nexec python3 ${join(root, 'tests/fixtures/stand_in_virtuoso.py')} ${library} "$@"\n`);
  chmodSync(join(bin, 'virtuoso'), 0o755);

  /** A server with its own data directory: { call, session, port, stop }. `more`: environment; oa: false without OA. */
  async function start(name, { oa = true, ...more } = {}) {
    const server = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', join(work, name, 'data'), '--state-dir', join(work, name, 'state'), ...(oa ? ['--enable-oa'] : [])],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VL3D_PYTHON: python, VL3D_OA_EXCHANGE_DIR: exchange, ...more } });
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
    return { call, session, port, stop: (signal = 'SIGTERM') => new Promise((done) => { server.on('exit', done); server.kill(signal); }) };
  }
  return {
    work, library, save, start,
    calls: () => readFileSync(join(library, 'calls'), 'utf8').trim().split('\n'),
    // The site script as well: root then runs it in a clean environment, as every other account does.
    giveAway: () => { chownAll(library); chownAll(join(work, 'site.sh')); },
    readable: !asRoot || spawnSync('/usr/bin/test', ['-r', join(root, 'tools/oa_session.py')], { uid: other, gid: other }).status === 0,
    ended,
    /** Cleans up; a test that leaves a process behind has failed, but does not hide why it failed before. */
    async remove() {
      try { await ended(); } catch (error) { console.error(error.message); process.exitCode = 1; }
      rmSync(work, { recursive: true, force: true });
    },
  };

  /** Nothing works for this library any more: no server, no export process, no Virtuoso, no lock of theirs. */
  async function ended(ms = 15000) {
    const running = () => readdirSync('/proc').filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid).map((pid) => {
      try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' '); } catch { return ''; }
    }).filter((command) => command.includes(work));
    const limit = Date.now() + ms;
    while (running().length && Date.now() < limit) await new Promise((done) => setTimeout(done, 100));
    if (running().length) throw new Error(`Still running:\n${running().join('\n')}`);
    const left = readdirSync(work, { recursive: true }).filter((name) => /(^|\/)oa-sessions\/.*(\/lock|\/socket|\.cdslck)$/.test(name));
    left.push(...readdirSync(work, { recursive: true }).filter((name) => /(^|\/)oa-stage\/.*\.json/.test(name)));
    if (left.length) throw new Error(`Left behind: ${left.join(', ')}`);
  }
}
