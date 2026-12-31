// Browser test of the task area: the stages of opening a layout, cancelling, a backend that takes a while to start, rows
// that finish, fail, collapse and make room; then a technology built from nothing in the Technology window for a stream
// layout without layer names. Screenshots go to VL3D_TASKS_OUTPUT (default: removed afterwards).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-tasks-browser-'));
const shots = process.env.VL3D_TASKS_OUTPUT || join(directory, 'shots');
const plugin = join(directory, 'plugins/slow'), plugin2 = join(directory, 'plugins/slow2');
for (const path of [shots, join(directory, 'data'), join(plugin, 'web'), join(plugin2, 'web')]) mkdirSync(path, { recursive: true });
// A layout of unnamed stream layers, and one that is large enough to be watched while it opens.
const square = (id, layer, x, y, w, h) => ({ id, hierPath: 'TOP', ownerCell: 'TOP', layer, purpose: 'drawing', net: '', type: 'box', bbox: { min: [x, y], max: [x + w, y + h] }, points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] });
const layoutOf = (cell, layers, shapes) => ({ schemaVersion: 2, library: 'STREAM', cell, view: 'layout', units: 'um', technology: { profile: 'generic-stream' }, layers, shapes, instances: [], pins: [], connections: [], labels: [],
  shapeCount: shapes.length, instanceCount: 0, pinCount: 0, connectionCount: 0, bbox: { min: [0, 0], max: [40, 40] } });
const unnamed = [[17, 0], [30, 0], [31, 0], [31, 9], [51, 0], [32, 0]].map(([number, datatype], k) => ({ name: `L${number}_D${datatype}`, layerNumber: number, datatype, semantic: 'unknown', routing: false, approximate: true, stackIndex: k, zBottomUm: k * 0.25, zTopUm: k * 0.25 + 0.2, thicknessUm: 0.2, shapeCount: 1 }));
const blank = layoutOf('BLANK', unnamed, unnamed.map((layer, k) => square(k, layer.name, k, k, 4, 1)));
const metal = { name: 'M1', semantic: 'metal', routing: true, zBottomUm: 1, zTopUm: 1.5, thicknessUm: 0.5 };
const large = layoutOf('LARGE', [metal], Array.from({ length: 90000 }, (_, k) => square(k, 'M1', (k % 300) * 0.1, Math.floor(k / 300) * 0.1, 0.06, 0.06)));
for (const layout of [blank, large]) writeFileSync(join(directory, `data/${layout.cell}.json`), JSON.stringify(layout));
writeFileSync(join(directory, 'data/manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [blank, large].map(({ library, cell, shapeCount }) => ({ library, cell, view: 'layout', path: `data/${cell}.json`, shapeCount })) }));
// A backend that needs two seconds before it answers.
for (const [id, name, folder] of [['slow', 'Slow plugin', plugin], ['slow2', 'Second plugin', plugin2]]) {
  writeFileSync(join(folder, 'web/plugin.js'), 'export function activate(api) { window.' + id + ' = api; }\n');
  writeFileSync(join(folder, 'serve.py'), 'import http.server, sys, time\ntime.sleep(2)\nclass H(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b"{}")\n    def log_message(self, *_): pass\nhttp.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()\n');
  writeFileSync(join(folder, 'vl3d-extension.json'), JSON.stringify({ id, name, version: '0.1.0', entry: 'web/plugin.js', backend: { command: ['{python}', '{extensionDir}/serve.py', '{port}'] } }));
}

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state'), '--plugins', join(directory, 'plugins')],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VL3D_PLUGINS: '', VL3D_EXTENSIONS: '', XDG_DATA_HOME: join(directory, 'xdg'), VL3D_CONFIG_DIR: join(directory, 'config'), VL3D_CONFIG: join(directory, 'config/none.json') } });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '', browser;
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });

try {
  let port;
  for (let attempt = 0; attempt < 400 && !port; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) port = JSON.parse(line.slice(11)).port; else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  assert(port, output);
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']
    .filter(Boolean).find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  // What the task area said, from the first moment on.
  await context.addInitScript(() => {
    window.said = [];
    const wait = () => (window.VL3D ? window.VL3D.on('tasks:changed', ({ tasks }) => window.said.push(...tasks)) : setTimeout(wait, 5));
    wait();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error(`page error: ${error.message}`); });
  const open = async (cell) => {
    await page.goto(`http://127.0.0.1:${port}/public/?library=STREAM&cell=${cell}&view=layout&theme=dark&style=studio`);
    await page.waitForFunction((name) => window.__VL3D_STATE?.cell === name && window.__VL3D_STATE.idleRender && !window.VL3D.ui.tasks.list().some((task) => task.state === 'running'), cell, { timeout: 120000 });
    await page.evaluate(() => window.VL3D.ready);
  };
  const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
  const row = (id) => page.locator(`.vl3d-task[data-task="${id}"]`);

  // ---- opening a layout ----
  await open('LARGE');
  const told = await page.evaluate(() => window.said.filter((task) => task.id === 'layout'));
  const stages = [...new Set(told.map((task) => task.stage))];
  for (const stage of ['read', 'parse', 'draw']) assert.ok(stages.includes(stage), `${stage} was shown: ${stages}`);
  assert.deepEqual([...stages].sort((a, b) => ['read', 'parse', 'index', 'shapes', 'vias', 'draw'].indexOf(a) - ['read', 'parse', 'index', 'shapes', 'vias', 'draw'].indexOf(b)), stages, 'in order');
  const shares = told.filter((task) => task.state === 'running' && task.fraction !== null).map((task) => task.fraction);
  assert.ok(shares.every((share, k) => !k || share >= shares[k - 1] - 1e-9), 'the share never goes back');
  assert.match(told.at(-1).message, /90,000 shapes/);

  // ---- opening is cancelled: the layout on screen stays ----
  await page.route('**/data/BLANK.json', async (route) => { await pause(6000); await route.continue().catch(() => {}); });
  await page.evaluate(() => { const select = document.querySelector('#cellSelect'); select.value = 'STREAM/BLANK/layout'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  if (!(await page.evaluate(() => window.__VL3D_STATE.pendingLayoutKey))) await page.locator('#openCellBtn').click();
  await row('layout').waitFor();
  await row('layout').locator('.vl3d-task-close').click();
  await page.waitForFunction(() => window.__VL3D_STATE.pendingLayoutKey === '');
  assert.equal(await page.evaluate(() => window.VL3D.layout.info().cell), 'LARGE');
  await page.unroute('**/data/BLANK.json');

  // ---- a backend that starts ----
  await page.waitForFunction(() => window.slow);
  const answer = page.evaluate(() => window.slow.backend.json('/hello'));
  await page.locator('.vl3d-task[data-state="running"]', { hasText: 'Starting the backend of Slow plugin' }).waitFor({ timeout: 10000 });
  await answer;
  await page.locator('.vl3d-task[data-state="done"]', { hasText: 'Slow plugin' }).waitFor({ timeout: 5000 });
  assert.equal(await page.evaluate(async () => { window.said.length = 0; await window.slow.backend.json('/again'); return window.said.length; }), 0, 'a running backend is no news');

  // With a row of its own the plugin says it there; a search that somebody follows is that caller's row.
  await page.evaluate(() => { window.said.length = 0; const task = window.slow2.ui.tasks.start({ id: 'work', title: 'Working' }); window.working = window.slow2.backend.json('/hello').then(() => task.done()); });
  await page.waitForFunction(() => window.said.some((task) => task.source === 'slow2' && task.detail === 'Starting the backend'), undefined, { timeout: 10000 });
  await page.evaluate(() => window.working);
  assert.equal(await page.evaluate(() => window.said.some((task) => task.id === 'backend:slow2')), false);
  await page.evaluate(async () => { window.said.length = 0; await window.VL3D.passives.list({ onProgress() {} }); });
  assert.deepEqual(await page.evaluate(() => window.said.filter((task) => task.id === 'passives' && task.state === 'running').length), 0);

  // ---- rows ----
  await page.waitForFunction(() => !document.querySelector('.vl3d-task'), undefined, { timeout: 10000 });
  await page.evaluate(() => {
    const { tasks } = window.VL3D.ui;
    window.a = tasks.start({ id: 'a', title: 'Full extraction', cancel: () => { window.cancelled = true; } });
    window.b = tasks.start({ id: 'b', title: 'Exporting', stages: [{ id: 'x', label: 'Starting' }, { id: 'y', label: 'Writing' }] });
    window.a.update({ done: 30, total: 120 });
    window.quick = tasks.start({ id: 'quick', title: 'Quick' }); window.quick.done();
  });
  assert.equal(await page.locator('.vl3d-task').count(), 0, 'nothing is shown for short waits');
  await row('a').waitFor(); await row('b').waitFor();
  assert.equal(await row('quick').count(), 0);
  assert.equal(await row('a').locator('.vl3d-task-amount').textContent(), '25%');
  assert.equal(await row('a').locator('[role="progressbar"]').getAttribute('aria-valuenow'), '25');
  assert.equal(await row('b').locator('[role="progressbar"]').getAttribute('aria-valuenow'), null, 'an unknown length has no value');
  assert.match(await row('b').locator('.vl3d-task-step').textContent(), /^1\/2 Starting$/);
  // It leaves the scale bar and the legends free.
  await page.evaluate(() => window.VL3D.overlay.legend('test', { title: 'Legend', min: 0, max: 1 }));
  await pause(100);
  const boxes = await page.evaluate(() => ['.vl3d-tasks', '.vl3d-ext-legend', '#viewport'].map((name) => { const { top, bottom } = document.querySelector(name).getBoundingClientRect(); return [top, bottom]; }));
  assert.ok(boxes[1][1] <= boxes[0][0], 'the legend is above the rows'); assert.ok(boxes[2][1] - boxes[0][1] >= 80, 'the scale bar is below them');
  await shot('tasks-running');
  const badge = page.locator('.vl3d-tasks-badge:not(.vl3d-tasks-recent)');
  await badge.focus(); await page.keyboard.press('Enter');
  assert.deepEqual([await row('a').isVisible(), await badge.textContent(), await badge.getAttribute('aria-expanded')], [false, '2 running', 'false']);
  await page.evaluate(() => window.b.fail(new Error('The license server did not answer')));
  await page.waitForFunction(() => /1 running · 1 failed/.test(document.querySelector('.vl3d-tasks-badge:not(.vl3d-tasks-recent)').textContent));
  await page.keyboard.press('Enter');
  assert.match(await row('b').textContent(), /license server did not answer/);
  await row('a').locator('.vl3d-task-close').click();
  assert.equal(await page.evaluate(() => window.cancelled), true);
  await page.waitForFunction(() => !document.querySelector('.vl3d-task[data-task="a"]'), undefined, { timeout: 8000 });
  assert.equal(await row('b').getAttribute('data-state'), 'failed', 'an error stays until it is dismissed');
  await shot('tasks-failed');
  await row('b').locator('.vl3d-task-close').click();
  // What has ended goes into one line; the last few are listed on demand, the area stays below about a third of the picture.
  await page.waitForFunction(() => document.querySelector('.vl3d-tasks-badge:not(.vl3d-tasks-recent)').hidden && !document.querySelector('.vl3d-task'));
  const recent = page.locator('.vl3d-tasks-recent');
  assert.equal(await recent.textContent(), 'Cancelled: Full extraction', 'what ended last');
  assert.equal(await recent.evaluate((element) => element === document.activeElement), true, 'the keyboard goes on from there');
  await recent.press('Enter');
  const history = await page.locator('.vl3d-tasks-history > li').allTextContents();
  assert.match(history[1], /^Exporting.*Failed · The license server did not answer$/);
  assert.match(history[0], /^Full extraction.*Cancelled$/);
  await shot('tasks-recent');
  await recent.press('Escape');
  assert.equal(await page.locator('.vl3d-tasks-history').isVisible(), false);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(async () => {
    window.many = [1, 2, 3, 4, 5].map((k) => window.VL3D.ui.tasks.start({ id: `many${k}`, title: `Job ${k}` }));
    window.many[0].update({ fraction: 0.94, detail: '222 of 224 nets' }); window.many[1].update({ done: 0, total: 1 });
    for (const task of window.many) await task.paint();
  });
  const share = await page.evaluate(() => { const list = document.querySelector('.vl3d-tasks-list').getBoundingClientRect().height, picture = document.querySelector('#viewport').getBoundingClientRect().height; return list / picture; });
  assert.ok(share < 0.4, `the rows take ${share} of the height`);
  assert.match(await page.locator('.vl3d-tasks-more').textContent(), /^\d more$/);
  assert.equal(await row('many1').locator('.vl3d-task-amount').textContent(), '94% of work', 'the share is not the one of the nets');
  assert.doesNotMatch(await row('many2').locator('.vl3d-task-step').textContent(), /0 of 1/);
  await shot('tasks-many-1280');
  await page.evaluate(() => { for (const task of window.many) task.done(); });
  await page.waitForFunction(() => !document.querySelector('.vl3d-task'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await pause(1200); // the picture of the new size, which may take a row of its own
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender && !window.VL3D.ui.tasks.list().length);

  // Cancelled is not done, also when only the badge is seen.
  await page.evaluate(() => { const task = window.VL3D.ui.tasks.start({ id: 'only', title: 'Only' }); task.paint().then(() => task.cancelled()); });
  await page.waitForFunction(() => document.querySelector('.vl3d-tasks-badge:not(.vl3d-tasks-recent)').textContent === '1 cancelled', undefined, { timeout: 5000 });
  // Rows keep their place while others come and go.
  const topOf = (id) => page.evaluate((wanted) => Math.round(document.querySelector(`.vl3d-task[data-task="${wanted}"]`).getBoundingClientRect().top), id);
  await page.waitForFunction(() => !document.querySelector('.vl3d-task'));
  await page.evaluate(async () => { const { tasks } = window.VL3D.ui; window.row1 = tasks.start({ id: 'row1', title: 'One' }); window.row2 = tasks.start({ id: 'row2', title: 'Two' }); await window.row1.paint(); await window.row2.paint(); });
  const place = await topOf('row2');
  await page.evaluate(() => window.row1.done());
  await page.waitForFunction(() => !document.querySelector('.vl3d-task[data-task="row1"]'), undefined, { timeout: 5000 });
  assert.equal(await topOf('row2'), place, 'the row above stays when the one below leaves');
  await page.evaluate(async () => { window.row3 = window.VL3D.ui.tasks.start({ id: 'row3', title: 'Three' }); await window.row3.paint(); });
  assert.equal(await topOf('row2'), place, 'and when a new one comes');
  await page.evaluate(() => { window.row2.done(); window.row3.done(); });

  // ---- a technology from nothing ----
  await open('BLANK');
  await page.locator('#technologyBtn').click();
  const panel = page.locator('#techPanel');
  const tab = (name) => panel.getByRole('tab', { name }).click();
  const field = (key) => panel.locator(`.tech-editor [data-field="${key}"] :is(input, select)`);
  const type = async (key, value) => { await field(key).fill(String(value)); await field(key).press('Enter'); };
  const choose = (name) => panel.locator(`.vl3d-kit-tr[data-key="${name}"]`).click();
  const layerNow = (name) => page.evaluate((wanted) => window.VL3D.tech.get().layers.find((layer) => layer.name === wanted), name);
  assert.match(await panel.locator('.tech-stack-text').textContent(), /No layer is known as a conductor/);
  for (const [name, role] of [['L17_D0', 'poly'], ['L30_D0', 'contact'], ['L31_D0', 'metal'], ['L51_D0', 'via'], ['L32_D0', 'metal']]) await panel.getByLabel(`${name} is`, { exact: true }).selectOption(role);
  await panel.getByLabel('L31_D9 counts as').selectOption('L31_D0');
  assert.match(await panel.locator('.tech-problems').textContent(), /2 to check/);
  await panel.locator('[data-plugin="RCprobe"]').click();
  await shot('technology-missing');
  await panel.locator('.tech-check', { hasText: 'Thickness and height' }).getByRole('button', { name: 'Fill in' }).click();
  await choose('L31_D0');
  await type('thicknessUm', 0.2); // what the placeholder says as well: typed, it is the user's
  assert.equal((await layerNow('L31_D0')).sources.thicknessUm, 'user');
  await type('gapBelowUm', 0.4); await type('sheetResistanceOhmSq', 90);
  await choose('L32_D0'); await type('thicknessUm', 0.5); await type('gapBelowUm', 0.3); await type('sheetResistanceOhmSq', 40);
  await panel.locator('.tech-widths summary').click(); await panel.getByRole('button', { name: 'Add a table' }).click();
  assert.equal((await layerNow('L32_D0')).rhoVsWidth.length, 2);
  await shot('technology-metals');
  await tab(/Poly/); await type('thicknessUm', 0.1); await type('zBottomUm', 0.02); await type('sheetResistanceOhmSq', 8);
  await tab(/Vias/);
  for (const [name, from, to] of [['L30_D0', 'L17_D0', 'L31_D0'], ['L51_D0', 'L31_D0', 'L32_D0']]) { await choose(name); await field('lowerLayer').selectOption(from); await field('upperLayer').selectOption(to); await type('cutSizeUm', '0.1 x 0.12'); await type('resistancePerCutOhm', 2); }
  await shot('technology-vias');
  // A contact on poly and on diffusion: both, offered together.
  await page.evaluate(() => window.VL3D.tech.set({ layers: { L31_D9: { role: 'active' } } }));
  await choose('L51_D0'); await choose('L30_D0');
  await field('lowerLayer').selectOption('L17_D0 + L31_D9');
  assert.deepEqual(await page.evaluate(() => { const { lowerLayer, lowerLayers } = window.VL3D.tech.get().layers.find((layer) => layer.name === 'L30_D0'); return [lowerLayer, lowerLayers]; }), ['L17_D0', ['L17_D0', 'L31_D9']]);
  assert.equal(await field('lowerLayer').inputValue(), 'L17_D0 + L31_D9');
  await shot('technology-contact-on-two');
  await page.evaluate(() => window.VL3D.tech.set({ layers: { L31_D9: { sameAs: 'L31_D0' }, L30_D0: { lowerLayer: 'L17_D0' } } }));
  const via = await layerNow('L51_D0');
  assert.deepEqual([via.zBottomUm, via.zTopUm, via.cutSizeUm, via.sources.resistancePerCutOhm], [0.72, 1.02, [0.1, 0.12], 'user']);
  await tab(/Dielectrics/);
  await panel.getByRole('button', { name: 'Make one per layer and gap' }).click();
  const constant = panel.getByLabel('Dielectric constant of L31_D0 to L32_D0');
  await constant.fill('2.8'); await constant.press('Enter');
  await panel.getByRole('button', { name: 'Confirm constants' }).click();
  await panel.getByLabel('Substrate resistivity', { exact: false }).fill('10'); await panel.getByLabel('Substrate resistivity', { exact: false }).press('Enter');
  assert.deepEqual(await page.evaluate(() => { const { dielectrics, substrate } = window.VL3D.tech.get(); return [dielectrics.length, dielectrics.find((slab) => slab.name === 'L31_D0 to L32_D0').epsilonR, substrate.resistivityOhmCm]; }), [6, 2.8, 10]);
  await shot('technology-dielectrics');
  const rc = await page.evaluate(() => window.VL3D.tech.completeness().find((entry) => entry.plugin === 'RCprobe'));
  assert.equal(rc.complete, true, JSON.stringify(rc));
  assert.equal(await panel.locator('.tech-problems').count(), 0);
  // Undo, the file, the layer profile, and another visit.
  await panel.locator('.tech-foot').getByRole('button', { name: 'Undo' }).click();
  assert.equal(await page.evaluate(() => window.VL3D.tech.get().substrate.resistivityOhmCm), undefined);
  await tab(/Layer roles/);
  const [saved] = await Promise.all([page.waitForEvent('download'), panel.getByRole('button', { name: 'Save as layer profile' }).click()]);
  const profile = JSON.parse(readFileSync(await saved.path(), 'utf8'));
  assert.deepEqual([profile.schemaVersion, profile.streamLayers['51/0'].kind, profile.streamLayers['31/9'].name, profile.dielectrics.length], [1, 'via', 'L31_D0', 6]);
  await shot('technology-roles');
  const before = await page.evaluate(() => JSON.stringify(window.VL3D.tech.get().layers));
  await pause(600); // stored on the server a moment later
  await open('BLANK');
  assert.equal(await page.evaluate(() => JSON.stringify(window.VL3D.tech.get().layers)), before, 'kept');
  assert.equal(await page.locator('#technologyBtn').textContent(), 'Technology… (edited)', 'saved values are seen without opening the window');
  await page.evaluate(() => window.VL3D.tech.set({ layers: { M77: { thicknessUm: 1 } } }));
  await page.locator('#technologyBtn').click();
  assert.match(await panel.locator('.tech-status').textContent(), /^Your saved values are in effect: 7 layers and general values\. Not in this layout: M77\./);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.VL3D.tech.reset());
  await page.evaluate((file) => window.VL3D.tech.import(file), profile);
  assert.deepEqual(await page.evaluate(() => { const layers = window.VL3D.tech.get().layers; return layers.map((layer) => [layer.name, layer.zBottomUm]); }), JSON.parse(before).map((layer) => [layer.name, layer.zBottomUm]), 'the profile gives the same stack');
  await open('LARGE');
  assert.equal(await page.evaluate(() => Object.keys(window.VL3D.tech.edits()).length), 0, 'another unnamed stream file is another technology');
  assert.equal(await page.locator('#technologyBtn').textContent(), 'Technology…');
  assert.deepEqual(errors, []);
  console.log('Task area browser test passed: stages of opening, cancelling, backend start, rows, and a technology from nothing');
} catch (error) {
  console.error(output);
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: join(shots, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  child.kill();
  await new Promise((done) => (child.exitCode === null ? child.once('exit', done) : done()));
  rmSync(directory, { recursive: true, force: true });
}
