// Browser test of what somebody meets first: a found pin is in the picture; a stream file with unknown layers says what to
// do, and is drawn as soon as its layers are described; layers of a profile with other names are matched; an example of a
// plugin opens with its analysis; a selected net leads to the whole net. Screenshots go to VL3D_FIRST_OUTPUT.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-first-'));
const shots = process.env.VL3D_FIRST_OUTPUT || join(directory, 'shots');
const plugin = join(directory, 'plugins/demo');
for (const path of [shots, join(directory, 'data'), join(plugin, 'web'), join(plugin, 'examples')]) mkdirSync(path, { recursive: true });
const box = (layer, x, y, w, h, net = '') => ({ hierPath: 'TOP', ownerCell: 'TOP', layer, purpose: 'drawing', net, type: 'box', bbox: { min: [x, y], max: [x + w, y + h] }, points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] });
const layoutOf = (cell, layers, shapes, more = {}) => ({ schemaVersion: 2, library: 'STREAM', cell, view: 'layout', units: 'um', technology: { profile: 'generic-stream' }, layers, shapes, instances: [], pins: [], connections: [], labels: [],
  shapeCount: shapes.length, instanceCount: 0, pinCount: 0, connectionCount: 0, bbox: { min: [0, 0], max: [20, 20] }, ...more });
const numbers = [31, 51, 32];
const unknown = layoutOf('NUMBERS', numbers.map((number, k) => ({ name: `L${number}_D0`, layerNumber: number, datatype: 0, semantic: 'unknown', routing: false, defaultVisible: false, approximate: true, stackIndex: k, zBottomUm: k * 0.25, zTopUm: k * 0.25 + 0.2, thicknessUm: 0.2, shapeCount: 1 })),
  [box('L31_D0', 0, 0, 20, 4), box('L51_D0', 16, 1, 2, 2), box('L32_D0', 14, 0, 6, 20)]);
const metal = (name, k, more = {}) => ({ name, semantic: 'metal', kind: 'metal', routing: true, defaultVisible: true, metal: k, zBottomUm: k, zTopUm: k + 0.3, thicknessUm: 0.3, ...more });
const named = layoutOf('NAMED', [metal('METAL5', 5), { name: 'VIA56', semantic: 'via', kind: 'via', routing: true, defaultVisible: true, lowerLayer: 'METAL5', upperLayer: 'METAL6', zBottomUm: 5.3, zTopUm: 6, thicknessUm: 0.7 }, metal('METAL6', 6), metal('THICK', 8)],
  [box('METAL5', 0, 0, 20, 4, 'SIG'), box('VIA56', 16, 1, 2, 2), box('METAL6', 14, 0, 6, 20), box('THICK', 0, 10, 8, 8)]);
const empty = layoutOf('EMPTY', [metal('METAL5', 5)], []);
// A long name, one supply labelled many times, and counts of another file.
const crowded = layoutOf('A_CELL_WITH_A_RATHER_LONG_NAME_OF_A_TOP_LEVEL_BLOCK', named.layers, named.shapes, { shapeCount: 86, pinCount: 3,
  labels: [...[1, 2, 3, 4, 5].map((k) => ({ text: 'VSS', layer: 'METAL6', x: 15 + k * 0.2, y: 10 + k * 0.2 })), { text: 'SIG', layer: 'METAL5', x: 2, y: 2 }] });
const cells = [unknown, named, empty, crowded];
for (const layout of cells) writeFileSync(join(directory, `data/${layout.cell}.json`), JSON.stringify(layout));
writeFileSync(join(directory, 'data/manifest.json'), JSON.stringify({ schemaVersion: 2, cells: cells.map(({ library, cell, shapeCount }) => ({ library, cell, view: 'layout', path: `data/${cell}.json`, shapeCount })) }));
copyFileSync(join(directory, 'data/NAMED.json'), join(plugin, 'examples/named.json'));
symlinkSync(join(directory, 'data/NUMBERS.json'), join(plugin, 'examples/outside.json'));
writeFileSync(join(plugin, 'web/plugin.js'), 'export function activate(api) { window.demo = api; api.modes.register({ id: "demo-mode", activate() {} }); }\n');
writeFileSync(join(plugin, 'vl3d-extension.json'), JSON.stringify({ id: 'demo', name: 'Demo plugin', version: '0.1.0', modes: [{ id: 'demo-mode', title: 'Demo analysis' }], entry: 'web/plugin.js',
  examples: [{ id: 'named', name: 'A layout of the plugin', description: 'Two wires and a via', layout: 'examples/named.json', mode: 'demo-mode' }, { id: 'outside', name: 'x', layout: 'examples/outside.json' }, { id: 'up', layout: '../x.json' }] }));

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state'), '--plugins', join(directory, 'plugins')], { stdio: ['ignore', 'pipe', 'pipe'] });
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
  const base = `http://127.0.0.1:${port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN || '/usr/bin/chromium-browser', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error(`page error: ${error.message}`); });
  const idle = async () => { await pause(200); await page.waitForFunction(() => window.__VL3D_STATE?.idleRender && !window.VL3D.ui.tasks.list().some((task) => task.state === 'running'), undefined, { timeout: 60000 }); };
  const open = async (query) => { await page.goto(`${base}/public/?${query}&style=studio`); await page.waitForFunction(() => window.__VL3D_STATE?.cell, undefined, { timeout: 60000 }); await page.evaluate(() => window.VL3D.ready); await idle(); };
  const shot = (name) => page.screenshot({ path: join(shots, `${name}.png`) });
  const layers = () => page.evaluate(() => Object.fromEntries(window.VL3D.stack.layers().map((layer) => [layer.name, [layer.semantic, Number(layer.zBottomUm.toFixed(3)), Number(layer.zTopUm.toFixed(3)), layer.visible]])));

  // ---- a found pin is in the picture, also in a small layout ----
  for (const [example, pin] of [['physical-trace', 'IN'], ['physical-trace', 'UP'], ['hierarchy-demo', 'IN'], ['octagon-inductor', 'P1']]) {
    await open(`example=${example}`);
    await page.fill('#findAll', `p:${pin}`); await pause(400); await page.keyboard.press('Enter'); await idle();
    const note = page.locator('.pin-annotation');
    assert.match(await note.textContent(), new RegExp(`Selected pin · ${pin}`));
    assert.doesNotMatch(await note.textContent(), /outside view/, `${example} ${pin}`);
    await page.evaluate(() => window.VL3D.camera.set({ position: [900, 900, 900], target: [500, 500, 500] })); await idle();
    await page.locator('#selectionActions button, [data-action="fit-record"]').filter({ hasText: 'Locate pin' }).first().click(); await idle();
    assert.doesNotMatch(await note.textContent(), /outside view/, `Locate pin ${example} ${pin}`);
  }
  await shot('pin-in-view');

  // ---- layers nobody knows ----
  await open('library=STREAM&cell=NUMBERS&view=layout');
  const card = page.locator('#hiddenGuide');
  assert.match(await card.textContent(), /3 layers are hidden: their role is not known/);
  await shot('unknown-layers');
  await card.getByRole('button', { name: 'Show all' }).click(); await idle();
  assert.equal(await card.isVisible(), false);
  assert.ok(Object.values(await layers()).every((layer) => layer[3]));
  await page.reload(); await page.waitForFunction(() => window.__VL3D_STATE?.cell); await idle();
  await page.evaluate(() => { window.reloaded = []; window.VL3D.on('layout:reloaded', () => window.reloaded.push(1)); return window.VL3D.modes.activate('demo-mode'); });
  await card.getByRole('button', { name: 'Set layer roles…' }).click();
  const panel = page.locator('#techPanel');
  for (const [name, role] of [['L31_D0', 'metal'], ['L51_D0', 'via'], ['L32_D0', 'metal']]) await panel.getByLabel(`${name} is`, { exact: true }).selectOption(role);
  await page.waitForFunction(() => window.VL3D.stack.layers().every((layer) => layer.visible && layer.semantic !== 'unknown')); await idle();
  assert.equal(await card.isVisible(), false, 'drawn at once');
  assert.equal(await page.evaluate(() => window.VL3D.modes.active()?.id ?? window.VL3D.modes.active()), 'demo-mode', 'the analysis goes on');
  assert.ok(await page.evaluate(() => window.reloaded.length) >= 1, 'plugins hear of it');
  // Heights: used by the analysis at once, drawn on request or with closing the window.
  await page.evaluate(() => window.VL3D.tech.set({ layers: { L31_D0: { thicknessUm: 0.4, gapBelowUm: 1 }, L32_D0: { thicknessUm: 1, gapBelowUm: 0.5 }, L51_D0: { lowerLayer: 'L31_D0', upperLayer: 'L32_D0' } } }));
  await page.waitForFunction(() => window.VL3D.tech.isDrawn()); await idle();
  assert.deepEqual(await layers(), { L31_D0: ['metal', 1, 1.4, true], L51_D0: ['via', 1.4, 1.9, true], L32_D0: ['metal', 1.9, 2.9, true] });
  await page.evaluate(() => window.VL3D.tech.set({ layers: { L32_D0: { thicknessUm: 2 } } }));
  await panel.locator('.tech-undrawn').waitFor();
  await shot('roles-set');
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Escape');
  assert.equal(await panel.count(), 0, 'Escape closes the window wherever the focus is');
  await page.waitForFunction(() => window.VL3D.tech.isDrawn()); await idle();
  assert.equal((await layers()).L32_D0[2], 3.9);
  await shot('described-layers');
  await open('library=STREAM&cell=NUMBERS&view=layout');
  assert.equal((await layers()).L32_D0[2], 3.9, 'opened again: drawn as described');
  await page.evaluate(() => window.VL3D.tech.reset());
  await card.waitFor(); await idle();
  assert.equal((await layers()).L31_D0[0], 'unknown', 'the file is as it was');
  await open('library=STREAM&cell=EMPTY&view=layout');
  assert.match(await card.textContent(), /no shapes/);

  // ---- a profile that calls the layers otherwise ----
  await open('library=STREAM&cell=NAMED&view=layout');
  await page.locator('#technologyBtn').click();
  const file = (name, ...names) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'other', streamLayers: Object.fromEntries(names.map((layer, k) => [`${k}/0`, { name: layer, electrical: { sheetResistanceOhmSq: 0.1 + k } }])) })) });
  await page.locator('#techImportFile').setInputFiles(file('nothing.json', 'QX', 'QY'));
  const names = panel.locator('.tech-names');
  await names.filter({ hasText: /nothing\.json names 2 layers this layout does not have/ }).waitFor();
  await names.getByRole('button', { name: 'Import' }).click();
  await panel.locator('.tech-status.is-error', { hasText: 'none of the 2 layers' }).waitFor();
  assert.equal(await page.locator('#technologyBtn').textContent(), 'Technology…', 'nothing was taken over');
  await page.locator('#techImportFile').setInputFiles(file('foundry.json', 'M5', 'M6', 'AP'));
  await names.filter({ hasText: 'foundry.json' }).waitFor();
  assert.equal(await names.getByLabel('M6 of the file is').inputValue(), 'METAL6', 'the same name written otherwise');
  await names.getByLabel('AP of the file is').selectOption('THICK');
  await shot('match-layers');
  await names.getByRole('button', { name: 'Import' }).click();
  await panel.locator('.tech-status', { hasText: 'foundry.json: 3 of its 3 layers are in this layout' }).waitFor();
  assert.deepEqual(await page.evaluate(() => ['METAL5', 'METAL6', 'THICK'].map((name) => window.VL3D.tech.get().layers.find((layer) => layer.name === name).sheetResistanceOhmSq)), [0.1, 1.1, 2.1]);
  // Names can be read: as wide as they are, in the table and above the fields.
  assert.equal(await panel.evaluate((node) => [...node.querySelectorAll('.tech-field-head > span:first-child, .vl3d-kit-tr[data-key] > .vl3d-kit-td:first-child > span')].every((label) => label.scrollWidth <= label.clientWidth + 1)), true);
  assert.ok(await panel.locator('.vl3d-kit-body').first().evaluate((node) => node.clientHeight) >= 130, 'several rows are in view');
  await shot('technology-window');
  await page.setViewportSize({ width: 1280, height: 720 }); await pause(300);
  assert.equal(await panel.evaluate((node) => [...node.querySelectorAll('.tech-field-head > span:first-child')].every((label) => label.scrollWidth <= label.clientWidth + 1)), true, 'also in a small window');
  await shot('technology-1280x720');
  await page.setViewportSize({ width: 1600, height: 960 });
  // A thickness changes a sheet resistance that was given only when asked to.
  await panel.getByRole('tab', { name: /Metals/ }).click();
  await panel.locator('.vl3d-kit-tr[data-key="METAL6"]').click();
  const thickness = panel.locator('.tech-editor [data-field="thicknessUm"] input');
  await thickness.fill('0.6'); await thickness.press('Enter');
  const sheetNow = () => page.evaluate(() => window.VL3D.tech.get().layers.find((layer) => layer.name === 'METAL6').sheetResistanceOhmSq);
  assert.match(await panel.locator('.tech-follow').textContent(), /Sheet R stays at 1100 mΩ.*changes C, not R/);
  await shot('technology-sheet-stays');
  await panel.locator('.tech-follow button').click();
  assert.equal(await sheetNow(), 0.55); assert.equal(await panel.locator('.tech-follow').isVisible(), false);
  await panel.locator('.tech-foot').getByRole('button', { name: 'Undo' }).click(); await panel.locator('.tech-foot').getByRole('button', { name: 'Undo' }).click();
  assert.equal(await sheetNow(), 1.1);
  // A layer in the wrong place is said, and nothing else moves with it unless that is asked for.
  const heightsNow = () => page.evaluate(() => Object.fromEntries(window.VL3D.tech.get().layers.map((layer) => [layer.name, layer.zBottomUm])));
  const former = await heightsNow();
  await panel.getByRole('tab', { name: /Metals/ }).click();
  await panel.locator('.vl3d-kit-tr[data-key="METAL5"]').click();
  assert.equal(await panel.locator('[data-field="moveAbove"] select').evaluate((node) => node.selectedOptions[0].textContent), 'Stay where they are');
  const height = panel.locator('.tech-editor [data-field="zBottomUm"] input');
  await height.fill('9'); await height.press('Enter');
  assert.deepEqual(await heightsNow(), { ...former, METAL5: 9 });
  await panel.locator('.tech-problems').click();
  await panel.locator('.tech-problem', { hasText: 'METAL5 (9 um) lies above METAL6 (6 um), but belongs below it' }).waitFor();
  await shot('technology-order');
  await panel.locator('.tech-editor [data-field="zBottomUm"]').getByRole('button', { name: 'Undo' }).click();
  await page.keyboard.press('Escape');
  assert.ok((await page.locator('#layerList').textContent()).includes('METAL6'), 'one name everywhere');

  // ---- a selected net leads on to all of it ----
  await page.evaluate(() => window.VL3D.selection.selectNet(window.VL3D.layout.nets().find((net) => net.name === 'SIG').key)); await idle();
  await page.locator('[data-action="trace-net"]').click();
  await page.waitForFunction(() => window.VL3D.selection.get().tracedShapeIndices?.length === 3, undefined, { timeout: 30000 });

  // ---- in a small window: the bar keeps its rows, a word is said once, what is selected can be found again ----
  await page.setViewportSize({ width: 1280, height: 720 });
  const rowsOfBar = () => page.evaluate(() => new Set([...document.querySelectorAll('.source-group > :not(.visually-hidden)')].filter((node) => node.offsetWidth).map((node) => Math.round((node.getBoundingClientRect().top + node.getBoundingClientRect().bottom) / 20))).size);
  await open(`library=STREAM&cell=${crowded.cell}&view=layout`);
  assert.equal(await rowsOfBar(), 1, 'one row of controls for the file, also with a long name');
  assert.match(await page.locator('#cellStats').textContent(), /4 routes.*⚠.*counts differ/);
  assert.match(await page.locator('#cellStats').getAttribute('title'), /announces 86 routes, 3 pins, but holds 4 routes, 0 pins/);
  await page.evaluate(async () => { const { S } = await import('/public/src/viewer/state.js'); S.showTextLabels = true; S.screenOverlayDirty = true; const { requestRender } = await import('/public/src/viewer/render-loop.js'); requestRender(); });
  await page.locator('.screen-label', { hasText: 'VSS × 5' }).waitFor();
  assert.equal(await page.locator('.screen-label', { hasText: 'VSS' }).count(), 1);
  await shot('small-window');
  const distance = () => page.evaluate(async () => (await import('/public/src/viewer/controls.js')).controls.distance);
  await page.evaluate(() => window.VL3D.selection.selectShapes?.([1]) ?? window.VL3D.selection.selectNet(window.VL3D.layout.nets()[0].key)); await idle();
  await page.locator('#viewport').hover(); await page.keyboard.press('f'); await idle();
  const whole = await distance();
  await page.keyboard.press('Shift+F'); await idle();
  assert.ok(await distance() < whole, 'Shift+F goes to what is selected');
  await page.setViewportSize({ width: 1600, height: 960 });

  // ---- an example of a plugin ----
  await page.goto(`${base}/public/`); await page.waitForFunction(() => window.demo);
  const listed = await page.evaluate(async () => (await (await fetch('/api/examples')).json()).examples.filter((example) => example.plugin));
  assert.deepEqual(listed, [{ id: 'demo.named', name: 'A layout of the plugin', description: 'Two wires and a via', plugin: { id: 'demo', name: 'Demo plugin' }, mode: 'demo-mode', url: '/api/examples/demo.named' }]);
  await page.locator('[data-example-menu]').first().click();
  await page.locator('.example-group', { hasText: 'Demo plugin' }).first().waitFor();
  await shot('examples-menu');
  await page.locator('.example-menu:not([hidden]) [data-example-id="demo.named"]').click();
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'NAMED' && window.demo.modes.list().find((mode) => mode.id === 'demo-mode').active); await idle();
  assert.equal(await page.evaluate(() => window.VL3D.layout.sourcePath()), join(plugin, 'examples/named.json'), 'the real file, for what lies beside it');
  assert.match(page.url(), /example=demo\.named/);
  // In a narrow window the panels are tabs: the one of the analysis comes to the front.
  await page.evaluate(() => window.VL3D.modes.deactivate());
  await page.setViewportSize({ width: 720, height: 1100 }); await page.locator('#explorerTab').click(); await idle();
  assert.equal(await page.locator('.inspector-panel').isVisible(), false);
  await page.evaluate(() => window.VL3D.modes.activate('demo-mode')); await idle();
  assert.equal(await page.locator('#inspectorModeSlot summary').isVisible(), true, 'the panel is seen');
  assert.deepEqual([await page.locator('#pinsTab').textContent(), await page.locator('#pinsTab').getAttribute('aria-pressed')], ['Analysis', 'true']);
  await shot('narrow-analysis');
  await page.setViewportSize({ width: 1600, height: 960 });
  await page.reload(); await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'NAMED' && window.demo?.modes.list().find((mode) => mode.id === 'demo-mode').active, undefined, { timeout: 30000 });
  await page.evaluate(() => window.VL3D.plugins.open());
  assert.match(await page.locator('#vl3dPluginsDialog [data-plugin="demo"]').textContent(), /example outside: examples\/outside\.json must be a file inside the plugin.*example up: layout must stay inside/s);
  assert.equal(await page.evaluate(async () => (await fetch('/api/examples/demo.outside')).status), 404);
  await page.locator('#vl3dPluginsDialog').getByRole('button', { name: 'Check installation' }).click();
  await page.locator('.vl3d-plugins-checks', { hasText: /Reading GDS and OASIS.*Tracing nets/s }).waitFor({ timeout: 30000 });
  await shot('installation-check');
  await page.evaluate(() => window.VL3D.plugins.setEnabled('demo', false));
  assert.equal(await page.evaluate(async () => (await (await fetch('/api/examples')).json()).examples.some((example) => example.plugin)), false, 'gone with its plugin');
  assert.deepEqual(errors, []);
  console.log('First steps browser test passed: pins, unknown layers, layer names, whole net, examples of plugins');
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
