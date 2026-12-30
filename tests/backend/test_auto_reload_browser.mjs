// Browser regression of reload.auto: rewriting the opened layout file updates the scene and keeps
// camera, layers, selection, section and analysis mode; a half-written or broken file leaves the scene
// alone; the option can ask instead, or not look at all.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-reload-'));
const shots = process.env.VL3D_UX_OUTPUT || join(directory, 'screenshots');
mkdirSync(shots, { recursive: true });
mkdirSync(join(directory, 'data'));
writeFileSync(join(directory, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [] }));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '', browser;


const layoutOf = (moved = 0, extra = false) => {
  const rect = (layer, net, hierPath, x0, y0, x1, y1) => ({ type: 'rect', layer, net, hierPath, bbox: { min: [x0, y0], max: [x1, y1] } });
  const metal = (name, number, z0, z1) => ({ name, kind: 'metal', semantic: 'metal', routing: true, metal: number, stackIndex: number, zBottomUm: z0, zTopUm: z1, thickness: z1 - z0, thicknessSource: 'layer-map', approximate: false });
  const shapes = [rect('M1', 'SIG', 'TOP', 0, 0, 40, 2), rect('M2', 'SUP', 'TOP', 0, 6, 40, 9), rect('M1', 'in', 'TOP/I1', 4 + moved, 12, 10 + moved, 16), rect('M2', 'in', 'TOP/I1', 4 + moved, 18, 10 + moved, 20)];
  if (extra) shapes.push(rect('M3', 'NEW', 'TOP', 0, 30, 60, 34));
  return { schemaVersion: 2, library: 'SYNTH', cell: 'TOP', view: 'layout', units: 'um', technology: { profile: 'synthetic' },
    layers: [metal('M1', 1, 0.5, 0.8), metal('M2', 2, 1.4, 1.8), ...(extra ? [metal('M3', 3, 2.6, 3.6)] : [])],
    shapes, instances: [{ name: 'I1', hierPath: 'TOP/I1', master: { library: 'SYNTH', cell: 'UNIT', view: 'layout' }, bbox: { min: [4 + moved, 12], max: [10 + moved, 20] } }],
    pins: [{ terminal: 'P', net: 'SIG', layer: 'M1', hierPath: 'TOP', bbox: { min: [0, 0], max: [2, 2] } }], connections: [], bbox: { min: [0, 0], max: [extra ? 60 : 40, extra ? 34 : 20] } };
};
const file = join(directory, 'data', 'top.json');
const write = (text) => { writeFileSync(`${file}.new`, text); renameSync(`${file}.new`, file); };
write(JSON.stringify(layoutOf()));
writeFileSync(join(directory, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [{ library: 'SYNTH', cell: 'TOP', view: 'layout', path: 'data/top.json', shapeCount: 4, instanceCount: 1, pinCount: 1, connectionCount: 0 }] }));
// A mode with a parameter of its own.
const extension = join(directory, 'probe'); mkdirSync(extension);
writeFileSync(join(extension, 'vl3d-extension.json'), JSON.stringify({ id: 'probe', name: 'Probe', version: '1.0.0', apiVersion: 1, entry: 'index.js' }));
writeFileSync(join(extension, 'index.js'), `export const id = 'probe';
export function activate(api) {
  const log = window.probeLog = [];
  let metric = '';
  api.modes.register({ id: 'probe', title: 'Probe', activate(ctx) { metric = ctx.params.metric || 'rms'; log.push(['activate', metric, api.selection.get().netKeys.length]); window.setMetric = (value) => { metric = value; }; }, deactivate() { log.push(['deactivate']); }, capture: () => ({ metric }) });
  api.on('layout:loaded', (event) => { window.loadedWith = event.changed; });
  api.on('layout:reloaded', (event) => { window.change = event.changed; log.push(['reloaded', api.modes.active(), { cells: event.changed.cells, layers: event.changed.layers }]); });
}
`);

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state'), '--extension', join(directory, 'probe')], { stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });

try {
  let ready;
  for (let attempt = 0; attempt < 1200 && !ready; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) ready = JSON.parse(line.slice(11)); else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  assert(ready, output);
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome', '/opt/google/chrome/chrome'].filter(Boolean)
    .find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${ready.port}/public/index.html?library=SYNTH&cell=TOP&view=layout`);
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'TOP' && document.querySelector('#reloadStatus')?.hidden === false, undefined, { timeout: 120000 });
  const idle = async () => { await pause(250); await page.waitForFunction(() => window.__VL3D_STATE?.idleRender && !window.__VL3D_STATE.fastMode, undefined, { timeout: 120000 }); };
  const status = () => page.evaluate(() => ({ state: document.querySelector('#reloadStatus').dataset.state, text: document.querySelector('#reloadStatus').textContent, title: document.querySelector('#reloadStatus').title }));
  const until = async (state, label) => page.waitForFunction((wanted) => document.querySelector('#reloadStatus').dataset.state === wanted, state, { timeout: 60000 }).catch(async () => { throw new Error(`${label}: ${JSON.stringify(await status())}`); });
  const shapeCount = () => page.evaluate(() => window.VL3D.layout.info().shapeCount);
  await idle();
  assert.equal((await status()).text, 'Reload');

  // ---- set up a view worth keeping ----
  await page.evaluate(async () => {
    await window.VL3D.ready;
    const key = window.VL3D.layout.nets().find((net) => net.name === 'SUP').key;
    window.VL3D.selection.selectNet(key);
    window.VL3D.camera.flyTo({ bbox: { min: [2, 5], max: [14, 21] } }, { animate: false });
    window.VL3D.view.setSection({ enabled: true, angleDeg: 0, offset: 20 });
    const row = document.querySelector('#layerList [data-layer="M1"] input'); row.checked = false; row.dispatchEvent(new Event('change', { bubbles: true }));
    await window.VL3D.modes.activate('probe', { metric: 'avg' });
    window.setMetric('peak');
  });
  await idle();
  // Camera in layout coordinates: the new file has another extent, so its centre moves.
  const view = () => page.evaluate(() => {
    const { position, target } = window.VL3D.camera.get(), { minX, minY, maxX, maxY } = window.VL3D.layout.info().bounds, x = (minX + maxX) / 2, y = (minY + maxY) / 2;
    const numbers = [position[0] + x, position[1], y - position[2], target[0] + x, target[1], y - target[2]];
    const section = window.VL3D.view.section();
    return { numbers: numbers.map((value) => Math.round(value * 1e4) / 1e4), nets: window.VL3D.selection.get().netKeys, hidden: window.VL3D.stack.layers().filter((layer) => !layer.visible).map((layer) => layer.name), mode: window.VL3D.modes.active(), section: [section.enabled, section.offset] };
  });
  const before = await view();
  assert.deepEqual(before.hidden, ['M1']); assert.equal(before.nets.length, 1); assert.equal(before.mode, 'probe');

  // ---- the file changes ----
  write(JSON.stringify(layoutOf(3, true)));
  await until('reloaded', 'automatic reload'); await idle();
  assert.equal(await shapeCount(), 5);
  assert.match((await status()).text, /^reloaded \d\d:\d\d:\d\d$/); assert.match((await status()).title, /2 cells changed: TOP, UNIT/);
  assert.deepEqual(await view(), before, 'camera, selection, layers, section and mode as before');
  assert.equal(await page.evaluate(() => document.querySelector('#sceneGuide').hidden), true);
  assert.deepEqual(await page.evaluate(() => window.probeLog), [['activate', 'avg', 1], ['deactivate'], ['reloaded', null, { cells: ['TOP', 'UNIT'], layers: ['M1', 'M2', 'M3'] }], ['activate', 'peak', 1]]);

  // what changed, in numbers: both shapes of I1 moved, one came
  const changeNow = () => page.evaluate(() => { const { shapes, idMap, runs, parts, recentred } = window.change; return { added: [...shapes.added], removed: [...shapes.removed], idMap: [...idMap], runs, parts, recentred, early: window.loadedWith?.idMap === idMap }; });
  assert.deepEqual(await changeNow(), { added: [2, 3, 4], removed: [2, 3], idMap: [0, 1, -1, -1], runs: [[0, 0, 2]], parts: { stack: false, instances: true, pins: false, connections: false }, recentred: true, early: true });
  assert.equal(await page.evaluate(() => window.__VL3D_PERF.load.reader), 'worker-delta');
  const contentOf = (view) => view.evaluate(() => JSON.stringify([window.VL3D.layout.nets().map((net) => [net.key, net.shapeCount, net.bbox]), window.VL3D.layout.shapes().map(({ index, layer, netKey, bbox }) => [index, layer, netKey, bbox]), window.VL3D.layout.data().shapes.map((shape) => shape.shapeIndex)]));
  const second = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await second.goto(page.url()); await second.waitForFunction(() => window.VL3D?.layout.info()?.shapeCount === 5, undefined, { timeout: 60000 });
  assert.equal(await contentOf(page), await contentOf(second), 'a reloaded layout is the layout a fresh page reads'); await second.close();

  // ---- a pin and a module, found again by name ----
  await page.evaluate(() => window.VL3D.selection.selectPin({ name: 'P' })); await idle();
  write(JSON.stringify(layoutOf(1, true))); await page.waitForFunction(() => window.probeLog.filter((entry) => entry[0] === 'reloaded').length === 2, undefined, { timeout: 60000 }); await idle();
  assert.equal(await page.evaluate(() => window.VL3D.selection.get().pin?.name), 'P');
  await page.evaluate(() => window.VL3D.selection.selectInstance('TOP/I1')); await idle();

  // ---- a file being written, then broken, then right again ----
  const whole = JSON.stringify(layoutOf(2, false));
  writeFileSync(file, whole.slice(0, 200));
  await until('failed', 'broken file');
  assert.match((await status()).title, /last one that could be read/);
  assert.equal(await shapeCount(), 5, 'the scene stays'); assert.deepEqual(await page.evaluate(() => window.VL3D.selection.get().instancePaths), ['TOP/I1']);
  await pause(2500); assert.equal((await status()).state, 'failed', 'the same broken file is not tried again and again');
  write(whole); await until('reloaded', 'repaired file'); await idle();
  assert.equal(await shapeCount(), 4); assert.deepEqual(await page.evaluate(() => window.VL3D.selection.get().instancePaths), ['TOP/I1']);

  // ---- not while the view is dragged ----
  const box = await page.locator('#scene').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 10);
  write(JSON.stringify(layoutOf(2, true))); await pause(4000);
  assert.equal(await shapeCount(), 4, 'no reload during a drag');
  await page.mouse.up(); await page.waitForFunction(() => window.VL3D.layout.info().shapeCount === 5, undefined, { timeout: 60000 }); await idle();

  // ---- an exporter that writes down what it changed: only that file is read ----
  const exported = (exportId, x) => { const layout = layoutOf(2, true); layout.shapes[2] = { ...layout.shapes[2], bbox: { min: [x, 12], max: [x + 6, 16] } }; return { ...layout, exportId, shapeCount: 5 }; };
  const loadCount = () => page.evaluate(() => window.probeLog.filter((entry) => entry[0] === 'reloaded').length);
  const next = async (text) => { const count = await loadCount(); write(text); await page.waitForFunction((seen) => window.probeLog.filter((entry) => entry[0] === 'reloaded').length > seen, count, { timeout: 60000 }); await idle(); };
  const written = () => page.evaluate(() => [window.__VL3D_PERF.load.reader, Boolean(window.__VL3D_PERF.load.written)]);
  const ids = ['a', 'b', 'c'].map((letter) => letter.repeat(20));
  await next(JSON.stringify(exported(ids[0], 7)));
  assert.deepEqual(await written(), ['worker-delta', false]);
  const target = exported(ids[1], 8);
  writeFileSync(join(directory, 'data', 'top.delta.json'), JSON.stringify({ vl3dDelta: { schema: 'vl3d.layout-delta.v1', from: ids[0], to: ids[1], shapeCount: 5, runs: [[0, 0, 2], [3, 3, 2]], removed: [2], added: [2], keys: Object.keys(target), same: Object.keys(target).filter((name) => !['shapes', 'exportId'].includes(name)) }, exportId: ids[1], shapes: [target.shapes[2]] }));
  await next(JSON.stringify(target));
  assert.deepEqual(await written(), ['worker-delta', true]);
  const { recentred: _, early: __, ...change } = await changeNow();
  assert.deepEqual(change, { added: [2], removed: [2], idMap: [0, 1, -1, 3, 4], runs: [[0, 0, 2], [3, 3, 2]], parts: { stack: false, instances: false, pins: false, connections: false } });
  const fresh = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await fresh.goto(page.url()); await fresh.waitForFunction(() => window.VL3D?.layout.info()?.shapeCount === 5, undefined, { timeout: 60000 });
  assert.equal(await contentOf(page), await contentOf(fresh)); await fresh.close();
  await next(JSON.stringify(exported(ids[2], 9))); // the list of changes is the one before
  assert.deepEqual(await written(), ['worker-delta', false]);
  assert.deepEqual((await changeNow()).added, [2]);

  // ---- ask, and off ----
  await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.set('reload.auto', 'ask'));
  write(JSON.stringify(layoutOf(2, false))); await until('changed', 'ask');
  assert.equal((await status()).text, 'file changed — reload'); assert.equal(await shapeCount(), 5);
  await page.locator('#reloadStatus').click(); await until('reloaded', 'manual reload'); await idle(); assert.equal(await shapeCount(), 4);
  await page.evaluate(() => { window.__VL3D_VIEW_OPTIONS.set('reload.auto', 'off'); const plain = window.fetch; window.looked = 0; window.fetch = (url, ...rest) => { if (String(url).includes('/layouts/watch')) window.looked += 1; return plain(url, ...rest); }; });
  write(JSON.stringify(layoutOf(2, true))); await pause(2500);
  assert.equal(await page.evaluate(() => window.looked), 0, 'off: the file is not looked at'); assert.equal(await shapeCount(), 4);
  await page.locator('#reloadStatus').click(); await until('reloaded', 'manual reload while off'); await idle(); assert.equal(await shapeCount(), 5);

  // ---- the start page and the Load window list what is in the data directory ----
  const start = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  start.on('pageerror', (error) => errors.push(error.message));
  await start.goto(`http://127.0.0.1:${ready.port}/public/index.html`);
  await start.locator('.guide-cells button', { hasText: 'TOP' }).waitFor({ timeout: 60000 });
  await start.locator('#loadLibraryBtn').click(); await start.locator('#loadCellFields').waitFor({ state: 'visible' });
  assert.deepEqual(await start.locator('#loadCellSelect option').allTextContents(), ['Select a cell', 'TOP · ready · 4']);
  // a file of the same name from elsewhere is added, not put in its place
  writeFileSync(join(directory, 'edited top.json'), JSON.stringify({ ...layoutOf(3, true), shapes: layoutOf(3, true).shapes.map((shape, id) => ({ id, ...shape })), shapeCount: 5, instanceCount: 1, pinCount: 1, connectionCount: 0 }));
  await start.locator('#loadSourceKind').selectOption('stream'); await start.locator('#streamPathInput').fill(join(directory, 'edited top.json')); await start.locator('#applyLibraryBtn').click();
  await start.waitForFunction(() => window.VL3D?.layout.info()?.shapeCount === 5 && document.querySelector('#reloadStatus')?.hidden === false, undefined, { timeout: 60000 });
  assert.equal(await start.evaluate(() => window.VL3D.layout.info().key), 'SYNTH/TOP/layout#edited_top.json');
  assert.deepEqual((await start.locator('#cellSelect option').allTextContents()).slice(1), ['TOP · ready · 4', 'TOP · edited_top.json · ready · 5']);
  assert.equal(await start.evaluate(() => window.VL3D.layout.data().shapes.map((shape) => shape.id).join()), '0,1,2,3,4');
  await start.close();

  // ---- a cell that was imported, then exported into the data directory: nothing is read again while nothing changes ----
  const imported = join(directory, 'twice.json'), twice = (...change) => JSON.stringify({ ...layoutOf(...change), cell: 'TWICE', shapeCount: layoutOf(...change).shapes.length, instanceCount: 1, pinCount: 1, connectionCount: 0 });
  writeFileSync(imported, twice());
  const api = (path, body) => fetch(`http://127.0.0.1:${ready.port}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((response) => response.json());
  assert.equal((await api('streams/import', { path: imported })).entry.cell, 'TWICE');
  const manifestFile = join(directory, 'data', 'manifest.json'), listed = JSON.parse(readFileSync(manifestFile, 'utf8'));
  writeFileSync(join(directory, 'data', 'twice.json'), twice(2, true));
  writeFileSync(manifestFile, JSON.stringify({ ...listed, cells: [...listed.cells.filter((cell) => cell.cell !== 'TWICE'), { library: 'SYNTH', cell: 'TWICE', view: 'layout', path: 'data/twice.json', shapeCount: 5 }] }));
  writeFileSync(imported, twice(1));
  const rest = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  rest.on('pageerror', (error) => errors.push(error.message));
  await rest.goto(`http://127.0.0.1:${ready.port}/public/index.html?library=SYNTH&cell=TWICE&view=layout`);
  await rest.waitForFunction(() => window.VL3D?.layout.info()?.shapeCount === 5 && document.querySelector('#reloadStatus')?.hidden === false, undefined, { timeout: 60000 });
  await rest.evaluate(() => { window.reloads = 0; window.VL3D.on('layout:reloaded', () => { window.reloads += 1; }); });
  await pause(8000);
  assert.deepEqual(await rest.evaluate(() => [window.reloads, document.querySelector('#reloadStatus').dataset.state, window.VL3D.layout.info().shapeCount]), [0, 'idle', 5]);
  writeFileSync(join(directory, 'data', 'twice.json'), twice(3));
  await rest.waitForFunction(() => window.reloads === 1 && window.VL3D.layout.info().shapeCount === 4, undefined, { timeout: 60000 });
  await pause(3000); assert.equal(await rest.evaluate(() => window.reloads), 1, 'a real change once');
  await rest.close();

  // ---- a file opened in the browser has no path to look at ----
  await page.locator('#fileInput').setInputFiles({ name: 'mine.json', mimeType: 'application/json', buffer: Buffer.from(whole) });
  await page.waitForFunction(() => window.VL3D.layout.info()?.shapeCount === 4, undefined, { timeout: 60000 }); await idle();
  assert.equal(await page.locator('#reloadStatus').isHidden(), true);
  assert.deepEqual(errors, []);
  console.log('auto reload browser regression passed');
} finally {
  await browser?.close().catch(() => {});
  child.kill();
  rmSync(directory, { recursive: true, force: true });
}
