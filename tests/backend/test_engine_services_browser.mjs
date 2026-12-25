// Browser test of the engine services in the real viewer: the Passives section and mark/unmark menus, the
// Technology window (edit, class edit, undo, persistence, import), v2 excitation documents, and the cost of
// the services on a 120 000-shape layout before and after their first use. Screenshots go to
// VL3D_SERVICES_OUTPUT (default: a temporary directory that is removed).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-services-browser-'));
const outputDirectory = process.env.VL3D_SERVICES_OUTPUT || join(directory, 'screenshots');
mkdirSync(outputDirectory, { recursive: true });
const dataDirectory = join(directory, 'data');
mkdirSync(dataDirectory);

// The bundled circuit example with a full six-metal stack from the fictional example profile, so that the
// Technology window shows profile values next to defaults.
const profile = JSON.parse(readFileSync(join(root, 'profiles/example-process.json'), 'utf8'));
const circuit = JSON.parse(readFileSync(join(root, 'examples/coil-in-circuit.json'), 'utf8'));
const drawn = new Map(circuit.layers.map((layer) => [layer.name, layer]));
const top = circuit.layers.find((layer) => layer.name === 'M1');
let z = Number(top.zTopUm);
const extra = ['V1', 'M2', 'V2', 'M3', 'V3', 'M4', 'V4'].map((name) => {
  const entry = Object.values(profile.streamLayers).find((layer) => layer.name === name);
  const layer = { ...entry, thickness: 0.05, thicknessUm: 0.05, zBottomUm: z, zTopUm: z + 0.05 };
  z += 0.05;
  return layer;
});
const layers = [...circuit.layers.map((layer) => ({ ...layer, electrical: Object.values(profile.streamLayers).find((entry) => entry.name === layer.name)?.electrical })), ...extra];
assert.ok(drawn.has('M6'));
writeFileSync(join(dataDirectory, 'circuit.json'), JSON.stringify({ ...circuit, layers }));
writeFileSync(join(dataDirectory, 'octagon.json'), readFileSync(join(root, 'examples/octagon-inductor.json')));
execFileSync(process.env.VL3D_PYTHON || 'python3', [join(root, 'tools/make_stress_layout.py'), '--shapes', '120000', '--cell', 'BIG', '--output', join(dataDirectory, 'big.json')], { stdio: 'ignore' });
const big = JSON.parse(readFileSync(join(dataDirectory, 'big.json'), 'utf8'));
const cells = [['EXAMPLE_LIB', 'RX_DEMO', 'circuit'], ['EXAMPLE_LIB', 'OCT_IND', 'octagon'], [big.library, big.cell, 'big']]
  .map(([library, cell, file]) => ({ library, cell, view: 'layout', path: `data/${file}.json` }));
writeFileSync(join(dataDirectory, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells }));

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', dataDirectory, '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '';
let browser;
child.stdout.on('data', (value) => { output += value; });
child.stderr.on('data', (value) => { output += value; });
const evidence = { screenshots: [] };

try {
  let ready;
  for (let attempt = 0; attempt < 400 && !ready; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) ready = JSON.parse(line.slice(11)); else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  assert(ready, output);
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome'].filter(Boolean).find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const base = `http://127.0.0.1:${ready.port}/public/`;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  const requested = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => requested.push(request.url()));
  const openLayout = async (library, cell, query = '') => {
    await page.goto(`${base}?library=${library}&cell=${cell}&view=layout&style=studio&theme=dark${query}`);
    await page.waitForFunction((name) => window.__VL3D_STATE?.cell === name && window.__VL3D_STATE.idleRender, cell, { timeout: 300000 });
    await page.evaluate(() => window.VL3D.ready);
  };
  const shot = async (name, clip) => {
    await page.waitForFunction(() => window.__VL3D_STATE.idleRender, null, { timeout: 120000 });
    const path = join(outputDirectory, `${name}.png`);
    await page.screenshot({ path, ...(clip ? { clip } : {}) });
    evidence.screenshots.push(path);
  };
  const theme = (value) => page.evaluate((name) => { const select = document.querySelector('#themeSelect'); select.value = name; select.dispatchEvent(new Event('change', { bubbles: true })); }, value);
  const loaded = (pattern) => requested.some((url) => pattern.test(url));

  // ---- passives: nothing before the section is opened, list, locate, unmark, restore, mark ------------------------
  await openLayout('EXAMPLE_LIB', 'RX_DEMO');
  assert.equal(loaded(/passives-worker|tech-panel/), false, 'no worker and no panel module before first use');
  assert.equal(await page.locator('#passivesPanel').evaluate((node) => node.open), false);
  assert.equal(await page.locator('#passivesBody > *').count(), 0, 'the closed section is empty');
  await page.locator('#passivesPanel > summary').click();
  const rows = page.locator('.passives-row');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().textContent(), /TANK0.*ports P–N|TANK0.*ports N–P/);
  assert.match(await rows.first().textContent(), /tap VDD/);
  await page.locator('.passives-main').click();
  await page.waitForFunction(() => window.VL3D.selection.get().instancePaths.includes('RX_DEMO/TANK0'));
  await page.locator('#passivesPanel').scrollIntoViewIfNeeded();
  await shot('passives-list-dark');

  // Hierarchy row menu, with the keyboard way back.
  await page.locator('.hierarchy-row[data-path="RX_DEMO/TANK0"] .hierarchy-item').click({ button: 'right' });
  const menu = page.locator('#hierarchyMenu');
  await menu.waitFor();
  assert.ok((await menu.locator('button').allTextContents()).includes('Unmark TANK0 as inductor'));
  await shot('passives-menu-unmark');
  await menu.locator('button', { hasText: 'Unmark TANK0' }).click();
  await page.locator('.passives-hidden').waitFor();
  assert.equal(await rows.count(), 0);
  assert.deepEqual(await page.evaluate(async () => (await window.VL3D.passives.list()).length), 0);
  const other = await page.evaluate(() => window.VL3D.layout.instances().map((entry) => entry.hierPath).find((path) => /AMP/.test(path)));
  await page.locator(`.hierarchy-row[data-path="${other}"] .hierarchy-item`).click({ button: 'right' });
  const labels = await menu.locator('button').allTextContents();
  assert.equal(labels.filter((label) => /^Mark .* as (inductor|transformer)$/.test(label)).length, 2);
  await shot('passives-menu-mark');
  await menu.locator('button', { hasText: 'as transformer' }).click();
  await rows.first().waitFor();
  assert.deepEqual(await page.evaluate(async () => (await window.VL3D.passives.list()).map((entry) => [entry.hierPath, entry.kind, entry.source])), [[other, 'transformer', 'user']]);
  // The user's list survives a reload of the page.
  await openLayout('EXAMPLE_LIB', 'RX_DEMO');
  assert.deepEqual(await page.evaluate(() => window.VL3D.passives.user().map((item) => item.type).sort()), ['exclude', 'module']);
  await page.locator('#passivesPanel > summary').click();
  await rows.first().waitFor();
  await page.locator('.passives-hidden button').click();
  await page.waitForFunction(() => document.querySelectorAll('.passives-row').length === 2);
  await rows.filter({ hasText: other.split('/').pop() }).getByRole('button', { name: 'Unmark' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.passives-row').length === 1);
  // The canvas menu offers the same entries.
  await page.evaluate(() => { window.VL3D.camera.fit(); window.VL3D.selection.clear(); });
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  const point = await page.evaluate(async () => {
    const [passive] = await window.VL3D.passives.list();
    const shape = window.VL3D.layout.shapes({ indices: passive.windings[0].shapeIndices }).find((entry) => entry.layer === 'M6');
    const [x, y] = shape.footprints[0].reduce((sum, p, _, all) => [sum[0] + p[0] / all.length, sum[1] + p[1] / all.length], [0, 0]);
    const layer = window.VL3D.stack.layers().find((entry) => entry.name === 'M6');
    const rect = document.querySelector('#scene').getBoundingClientRect();
    // A vertex average can fall off the metal; walk along the outline until a pick hits the winding.
    for (const [px, py] of [[x, y], ...shape.footprints[0].map((p, k, all) => { const q = all[(k + 1) % all.length]; return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; })]) {
      const at = window.VL3D.stack.toWorld(px, py, layer.zTopUm).project(window.VL3D.camera.object());
      const client = { x: rect.left + (at.x + 1) * rect.width / 2, y: rect.top + (1 - at.y) * rect.height / 2 };
      if (document.elementFromPoint(client.x, client.y)?.id === 'scene') return client;
    }
    return null;
  });
  if (point) {
    await page.mouse.click(point.x, point.y, { button: 'right' });
    if (await page.locator('#contextMenu').isVisible()) {
      evidence.canvasMenu = await page.locator('#contextMenu button').allTextContents();
      assert.ok(evidence.canvasMenu.some((label) => /ark .* as |Mark this net/.test(label)));
      await page.keyboard.press('Escape');
    }
  }

  // ---- technology window --------------------------------------------------------------------------------------------
  assert.equal(loaded(/tech-panel/), false);
  await page.locator('#technologyBtn').click();
  const panel = page.locator('#techPanel');
  await panel.waitFor();
  assert.match(await panel.locator('.tech-notice').textContent(), /generic placeholders.*not your process/s);
  assert.equal(await panel.locator('tbody tr[data-layer]').count(), 6, 'six metals');
  const cell = (layer, column) => panel.locator(`tr[data-layer="${layer}"] [data-column="${column}"]`);
  assert.equal(await cell('M6', 'jAvgMaPerUm2').locator('input').inputValue(), '4.5');
  assert.equal(await cell('M6', 'jAvgMaPerUm2').locator('.source-tag').textContent(), 'profile');
  assert.equal(await cell('M1', 'jAvgMaPerUm2').locator('.source-tag').textContent(), 'default');
  await page.evaluate(() => { window.__techEvents = []; window.VL3D.on('tech:changed', (event) => window.__techEvents.push(event)); });
  await shot('technology-dark');
  // Type a limit; Enter goes to the next row like in a spreadsheet.
  await cell('M6', 'jAvgMaPerUm2').locator('input').fill('3.2');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.closest('tr').dataset.layer || document.activeElement.closest('tr').className), 'M5');
  const limitOf = (layer) => page.evaluate((name) => window.VL3D.tech.get().layers.find((entry) => entry.name === name), layer);
  assert.equal((await limitOf('M6')).limits.jAvgMaPerUm2, 3.2);
  assert.equal((await limitOf('M6')).sources.jAvgMaPerUm2, 'user');
  assert.deepEqual(await page.evaluate(() => window.__techEvents), [{ technologyId: await page.evaluate(() => window.VL3D.tech.get().technologyId), source: 'user' }]);
  // Invalid input is refused, explained, and Escape restores the value.
  await cell('M5', 'jAvgMaPerUm2').locator('input').fill('-4');
  await page.keyboard.press('Tab');
  assert.match(await panel.locator('.tech-status.is-error').textContent(), /positive number/);
  assert.equal((await limitOf('M5')).limits.jAvgMaPerUm2, 9);
  await cell('M5', 'jAvgMaPerUm2').locator('input').focus();
  await page.keyboard.press('Escape');
  assert.equal(await cell('M5', 'jAvgMaPerUm2').locator('input').inputValue(), '9');
  assert.ok(await panel.isVisible());
  // One value for a whole class of layers.
  const group = panel.locator('.tech-group').filter({ hasText: 'Thin Cu' });
  await group.locator('[data-column="jRmsMaPerUm2"] input').fill('25');
  await page.keyboard.press('Tab');
  assert.deepEqual(await page.evaluate(() => window.VL3D.tech.get().layers.filter((entry) => entry.thickClass === 'thin').map((entry) => entry.limits.jRmsMaPerUm2)), [25, 25, 25, 25, 25].slice(0, await page.evaluate(() => window.VL3D.tech.get().layers.filter((entry) => entry.thickClass === 'thin').length)));
  await shot('technology-edited-dark');
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.equal((await limitOf('M1')).limits.jRmsMaPerUm2, 30);
  assert.equal((await limitOf('M6')).limits.jAvgMaPerUm2, 3.2);
  // Material and class are selects; the row moves to its new class and keeps the focus.
  await cell('M4', 'material').locator('select').focus();
  await cell('M4', 'material').locator('select').selectOption('Al');
  assert.equal((await limitOf('M4')).limits.jAvgMaPerUm2, 5);
  assert.equal(await page.evaluate(() => document.activeElement.closest('tr')?.dataset.layer), 'M4');
  // The value and the edit survive a page reload.
  await theme('light');
  await shot('technology-light');
  await panel.locator('.tech-tabs button', { hasText: 'Vias' }).click();
  assert.ok(await panel.locator('tbody tr[data-layer]').count() >= 5);
  await shot('technology-vias-light');
  await page.keyboard.press('Escape');
  assert.equal(await panel.count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'technologyBtn', 'focus returns to the button');
  await openLayout('EXAMPLE_LIB', 'RX_DEMO');
  assert.equal((await limitOf('M6')).limits.jAvgMaPerUm2, 3.2);
  assert.equal((await limitOf('M4')).material, 'Al');
  // Same technology (profile id), other cell: same values. A plugin can open the window at a layer.
  await openLayout('EXAMPLE_LIB', 'OCT_IND');
  assert.equal((await limitOf('M6')).limits.jAvgMaPerUm2, 3.2);
  await page.evaluate(() => window.VL3D.tech.openPanel({ layer: 'V5' }));
  assert.equal(await page.evaluate(() => document.activeElement.closest('tr').dataset.layer), 'V5');
  const exported = await page.evaluate(() => window.VL3D.tech.export());
  await panel.getByRole('button', { name: 'Reset all' }).click();
  assert.equal(await page.evaluate(() => Object.keys(window.VL3D.tech.edits()).length), 0);
  await page.locator('#techImportFile').setInputFiles({ name: 'tech.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exported)) });
  await page.waitForFunction(() => window.VL3D.tech.edits().layers?.M6?.limits.jAvgMaPerUm2 === 3.2);
  await page.locator('#techImportFile').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{') });
  await panel.locator('.tech-status.is-error').waitFor();
  await page.setViewportSize({ width: 700, height: 800 });
  await shot('technology-narrow');
  const box = await panel.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 700, 'the window fits a narrow screen');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => window.VL3D.tech.reset());
  await panel.locator('.tech-close').click();

  // ---- excitation v2 ---------------------------------------------------------------------------------------------------
  await page.locator('#vl3dExcitationButton').click();
  await page.locator('#vl3dExcitationFile').setInputFiles(join(root, 'examples/excitation-statistics.json'));
  const dialog = page.locator('#vl3dExcitationDialog');
  await page.waitForFunction(() => window.VL3D.excitation.get()?.schema === 'vl3d.excitation.v2');
  assert.deepEqual((await dialog.locator('th').allTextContents()).slice(3, 6), ['Avg (A)', 'RMS (A)', 'Peak (A)']);
  assert.match(await dialog.locator('.vl3d-excitation-note').textContent(), /waveforms: octagon-tran\.npz/);
  assert.match(await dialog.locator('tr').nth(1).textContent(), /row 0/);
  await shot('excitation-v2');
  await page.locator('#vl3dExcitationFile').setInputFiles(join(root, 'examples/excitation-octagon.json'));
  await page.waitForFunction(() => window.VL3D.excitation.get()?.schema === 'vl3d.excitation.v1');
  assert.equal((await dialog.locator('th').allTextContents()).length, 5, 'a v1 document shows no statistics columns');
  await page.keyboard.press('Escape');

  // ---- 120 000 shapes: no cost until used, misses in microseconds -----------------------------------------------------------
  requested.length = 0;
  await page.addInitScript(() => { window.__workers = 0; const Native = window.Worker; window.Worker = class extends Native { constructor(...args) { if (/passives/.test(String(args[0]))) window.__workers += 1; super(...args); } }; });
  await openLayout(big.library, big.cell, '&lowResource=1');
  assert.equal(await page.evaluate(() => window.__workers), 0);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some((key) => /^vl3d\.(passives|tech)\./.test(key))), false);
  assert.equal(await page.locator('#passivesBody > *').count(), 0);
  evidence.big = await page.evaluate(async () => {
    const { passives, layout, tech } = window.VL3D;
    const count = layout.info().shapeCount;
    const time = async (run) => { const start = performance.now(); const value = await run(); return [performance.now() - start, value]; };
    const [firstMs, first] = await time(() => passives.containing(Math.floor(count / 2)));
    const samples = []; let hitMs = 0; let hits = 0;
    for (let k = 0; k < 400; k += 1) {
      const [ms, found] = await time(() => passives.containing(Math.floor((k * count) / 400)));
      if (found) { hits += 1; hitMs = Math.max(hitMs, ms); } else samples.push(ms);
    }
    samples.sort((a, b) => a - b);
    const [techMs] = await time(() => tech.get());
    const [techAgainMs] = await time(() => tech.get());
    // Longest main-thread block while the whole layout is searched.
    let longest = 0; let last = performance.now(); let running = true;
    const watch = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (running) setTimeout(watch, 0); };
    setTimeout(watch, 0);
    const [listMs, list] = await time(() => passives.list());
    running = false;
    return { shapes: count, instances: layout.instances().length, firstMs, firstHit: first?.id ?? null, misses: samples.length, missMedianMs: samples[samples.length >> 1], missMaxMs: samples.at(-1), hits, hitMaxMs: hitMs, techMs, techAgainMs, listMs, listCount: list.length, longestBlockMs: longest };
  });
  assert.equal(evidence.big.firstHit, null);
  assert.ok(evidence.big.shapes >= 100000);
  assert.ok(evidence.big.missMaxMs < 20 && evidence.big.missMedianMs < 1, `containing() miss ${evidence.big.missMaxMs} ms`);
  assert.ok(evidence.big.techAgainMs < 1);

  assert.deepEqual(errors, []);
  console.log(JSON.stringify(evidence, null, 1));
  console.log('Engine services browser test passed');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  rmSync(directory, { recursive: true, force: true });
}
