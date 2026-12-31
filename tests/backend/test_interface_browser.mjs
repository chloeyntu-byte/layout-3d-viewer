// Browser test of the shared interface: the toolbar and the Analysis menu with several plugins, kit tables in a
// narrow panel (menus, column widths, columns without room, locate() during a refresh), thickness in the
// Technology window, and settings that follow the user to another browser. Screenshots: VL3D_INTERFACE_OUTPUT.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-interface-'));
const outputDirectory = process.env.VL3D_INTERFACE_OUTPUT || join(directory, 'shots');
mkdirSync(outputDirectory, { recursive: true });
function plugin(id, manifest, code) {
  const path = join(directory, 'plugins', id);
  mkdirSync(join(path, 'web'), { recursive: true });
  writeFileSync(join(path, 'vl3d-extension.json'), JSON.stringify({ id, version: '1.0.0', activation: 'lazy', ...manifest }));
  writeFileSync(join(path, 'web/plugin.js'), code);
}
const simple = (ids) => `export function activate(api) { for (const id of ${JSON.stringify(ids)}) api.modes.register({ id, activate(ctx) { window.__panel = ctx.panel; window.__api = api; } }); }\n`;
plugin('two-modes', { name: 'Parasitics tool', minViewerVersion: '1.3', modes: [
  { id: 'two-a', title: 'Parasitics', description: 'C and R of every net', order: 10 },
  { id: 'two-b', title: 'Coupling neighbours of the selected net', shortLabel: 'Coupling', description: 'Strongest neighbours in 3D', order: 11 }] }, simple(['two-a', 'two-b']));
plugin('one-mode', { name: 'Current tool', modes: [{ id: 'one-a', title: 'Current tool: current density & reliability of every net', description: 'Against each layer’s limits', order: 20 }] }, simple(['one-a']));
plugin('dock-tool', { name: 'Dock tool', modes: [{ id: 'with-dock', title: 'Dock tool', description: 'A table under the picture', order: 25 }] },
  `export function activate(api) { api.modes.register({ id: 'with-dock', activate(ctx) { api.ui.kit.table(ctx.dock({ size: 260 }), { noun: 'net', rowKey: 'key', rows: api.layout.nets(), columns: [{ key: 'name', title: 'Net', fixed: true, grow: true }, { key: 'shapeCount', title: 'Shapes', kind: 'count' }] }); } }); }\n`);
plugin('from-the-future', { name: 'Future tool', minViewerVersion: '99.1', modes: [{ id: 'future', title: 'Future', order: 30 }] }, 'throw new Error("must not be loaded");\n');

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--port', '0', '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state'), '--plugins', join(directory, 'plugins')],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VL3D_PLUGINS: '', VL3D_EXTENSIONS: '', XDG_DATA_HOME: join(directory, 'xdg'), VL3D_CONFIG_DIR: join(directory, 'config'), VL3D_CONFIG: join(directory, 'none.json') } });
let output = '', browser;
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

try {
  let port;
  for (let attempt = 0; attempt < 400 && !port; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) port = JSON.parse(line.slice(11)).port; else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']
    .filter(Boolean).find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const errors = [];
  const open = async ({ context = null, prepare = null, route = null, width = 1280, query = '' } = {}) => {
    const owner = context || await browser.newContext({ viewport: { width, height: 800 } });
    const page = await owner.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error(`page error: ${error.message}`); });
    if (prepare) await page.addInitScript(prepare);
    if (route) await route(page);
    await page.goto(`http://127.0.0.1:${port}/public/?example=octagon-inductor&theme=dark&style=studio&lowResource=0${query}`);
    await page.waitForFunction(() => window.__VL3D_STATE?.cell && window.__VL3D_STATE.idleRender, undefined, { timeout: 90000 });
    await page.evaluate(() => window.VL3D.ready);
    return page;
  };
  const shot = async (page, name) => { await page.waitForFunction(() => window.__VL3D_STATE.idleRender); await pause(250); await page.screenshot({ path: join(outputDirectory, `${name}.png`) }); };
  const toolbarRows = (page) => page.evaluate(() => {
    const boxes = [...document.querySelectorAll('.view-toolbar > *')].map((node) => node.getBoundingClientRect()).filter((box) => box.width > 0);
    return { rows: new Set(boxes.map((box) => Math.round((box.top + box.height / 2) / 12))).size, right: Math.max(...boxes.map((box) => box.right)), find: document.querySelector('.find-box').getBoundingClientRect().width };
  });

  // ---- toolbar and menu ----------------------------------------------------------------------------------------
  const page = await open();
  const button = page.locator('#vl3dModeButton');
  for (const [mode, label] of [[null, 'Analysis: Off'], ['two-a', 'Parasitics tool · Parasitics'], ['two-b', 'Parasitics tool · Coupling'], ['one-a', 'Current tool']]) {
    await page.evaluate((id) => (id ? window.VL3D.modes.activate(id) : window.VL3D.modes.deactivate()), mode);
    assert.equal(await button.textContent(), label);
    if (mode) assert.equal(await page.locator('#inspectorModeSlot summary').textContent(), { 'two-a': 'Parasitics tool · Parasitics', 'two-b': 'Parasitics tool · Coupling neighbours of the selected net', 'one-a': 'Current tool · Current density & reliability of every net' }[mode], 'the panel names the plugin and the mode');
    for (const width of [1280, 1440, 1700, 1920]) {
      await page.setViewportSize({ width, height: 800 });
      const bar = await toolbarRows(page);
      assert.equal(bar.rows, 1, `one toolbar row at ${width} px with “${label}”: ${JSON.stringify(bar)}`);
      assert.ok(bar.right <= width && bar.find >= 150);
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await button.click();
  const groups = await page.locator('#vl3dModeMenu [role="group"]').evaluateAll((nodes) => nodes.filter((node) => node.querySelector('.vl3d-modes-group')).map((node) => [node.querySelector('.vl3d-modes-group').textContent, [...node.querySelectorAll('.vl3d-modes-title')].map((title) => title.textContent)]));
  assert.deepEqual(groups, [['Parasitics tool', ['Parasitics', 'Coupling']], ['Current tool', ['Current density & reliability of every net']]], 'grouped, short, without the repeated plugin name, without the incompatible plugin');
  const menuBox = await page.locator('#vl3dModeMenu').boundingBox();
  assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= 1280, 'the menu stays in the window');
  await shot(page, 'toolbar-1280-menu');
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.VL3D.plugins.open());
  const future = page.locator('[data-plugin="from-the-future"]');
  assert.match(await future.textContent(), /Incompatible.*Needs Layout 3D Viewer 99\.1\.0 or newer; this is \d/s);
  await shot(page, 'plugin-incompatible');
  await page.keyboard.press('Escape');

  // ---- room for the picture -----------------------------------------------------------------------------------------
  await page.evaluate(() => window.VL3D.modes.deactivate());
  await page.setViewportSize({ width: 1600, height: 960 });
  await pause(200);
  const state = () => page.evaluate(() => ({ explorer: document.querySelector('.sidebar .workspace-drawer').open, pins: document.querySelector('#pinSection').open, trace: document.querySelector('#traceSection').open,
    scroll: document.querySelector('.inspector-scroll').scrollTop, view: [document.querySelector('#viewport').clientWidth, document.querySelector('#viewport').clientHeight], bar: document.querySelector('.topbar').getBoundingClientRect().height,
    wide: document.querySelector('#wideViewBtn').getAttribute('aria-pressed') }));
  const off = await state();
  assert.deepEqual([off.explorer, off.pins, off.trace, off.wide], [true, true, true, 'false']);
  assert.ok(off.bar <= 92, `two toolbar rows: ${off.bar}`);
  await page.evaluate(() => { document.querySelector('.inspector-scroll').scrollTop = 400; });
  await page.evaluate(async () => { await window.VL3D.modes.activate('two-a'); window.__api.modes.active(); });
  await page.waitForFunction(() => document.querySelector('#viewport').clientWidth > 1100);
  const running = await state();
  assert.deepEqual([running.explorer, running.pins, running.trace, running.scroll, running.wide], [false, false, false, 0, 'true']);
  await page.evaluate(() => { document.querySelector('.inspector-scroll').scrollTop = 200; });
  await page.evaluate(() => window.VL3D.modes.activate('with-dock'));
  await page.locator('.vl3d-dock').waitFor();
  await pause(200);
  const docked = await state();
  assert.ok(docked.view[0] >= 1100 && docked.view[1] >= 600, `the picture with a dock at 1600 x 960: ${docked.view}`);
  assert.equal(docked.scroll, 0, 'another mode starts at the top');
  await shot(page, 'analysis-1600x960');
  // The dock keeps the height the user gives it.
  const edge = await page.locator('.vl3d-dock-handle').boundingBox();
  await page.mouse.move(edge.x + 200, edge.y + 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + 200, edge.y - 78, { steps: 4 });
  await page.mouse.up();
  const dockHeight = () => page.locator('.vl3d-dock').evaluate((node) => Math.round(node.getBoundingClientRect().height));
  const taller = await dockHeight();
  await page.evaluate(async () => { await window.VL3D.modes.deactivate(); await window.VL3D.modes.activate('with-dock'); });
  assert.equal(await dockHeight(), taller);
  await page.evaluate(() => window.VL3D.modes.deactivate());
  await page.waitForFunction(() => document.querySelector('.sidebar .workspace-drawer').open && document.querySelector('#pinSection').open);
  // Opened by the user during a mode: respected now and next time.
  await page.evaluate(() => window.VL3D.modes.activate('two-a'));
  await page.locator('.sidebar .workspace-drawer > summary').click();
  await page.evaluate(async () => { await window.VL3D.modes.deactivate(); await window.VL3D.modes.activate('two-b'); });
  assert.equal((await state()).explorer, true);
  await page.locator('#wideViewBtn').click();
  assert.equal((await state()).explorer, false);
  await page.evaluate(() => window.VL3D.modes.deactivate());
  assert.equal((await state()).explorer, true, 'folded for the mode, back at Off');
  await page.locator('#wideViewBtn').click();
  await page.waitForFunction(() => document.querySelector('#viewport').clientWidth > 1450);
  await page.locator('#wideViewBtn').click();
  assert.equal((await state()).explorer, true);
  await page.waitForFunction((width) => document.querySelector('#viewport').clientWidth === width, off.view[0]);
  // Appearance floats.
  await page.locator('#appearanceToolbar > summary').click();
  assert.deepEqual((await state()).view, off.view, 'the picture keeps its size');
  const floating = await page.locator('.appearance-controls').boundingBox();
  assert.ok(floating.x >= 0 && floating.x + floating.width <= 1600 && floating.y + floating.height <= 960);
  const bar = await page.locator('.view-toolbar').boundingBox();
  assert.ok(floating.y >= bar.y + bar.height, 'the toolbar stays usable');
  await shot(page, 'appearance-1600x960');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.appearance-controls').isVisible(), false);
  assert.match(await page.locator('#cellStats').textContent(), /\d+ routes · 3 instances · 3 pins · .* · ⚠ approximate heights/);
  assert.match(await page.locator('#cellStats').getAttribute('title'), /Approximate/i);
  await page.setViewportSize({ width: 1280, height: 800 });

  // ---- a table in the inspector ------------------------------------------------------------------------------------
  const makeTable = () => page.evaluate(async () => {
    await window.VL3D.modes.activate('two-a');
    const host = document.createElement('div');
    host.style.height = '260px';
    window.__panel.replaceChildren(host);
    window.__served = { rows: 40, slow: 0 };
    window.__table = window.__api.ui.kit.table(host, {
      id: 'narrow', noun: 'net', rowKey: 'net', sort: { key: 'c', desc: true }, onSelect: (row) => { window.__chosen = row.net; }, exports: [{ label: 'CSV (spreadsheet)', run() {} }, { label: 'JSON', run() {} }], pollMs: 60,
      columns: [{ key: 'net', title: 'Net', fixed: true, width: 90, grow: true }, { key: 'c', title: 'C total', kind: 'cap' }, { key: 'r', title: 'R', kind: 'ohm', priority: 1 }, { key: 'layers', title: 'Layers', width: 150, priority: 2 }, { key: 'module', title: 'Module' }],
      source: { async page(request) {
        const total = window.__served.rows;
        if (window.__served.slow) await new Promise((done) => setTimeout(done, window.__served.slow));
        if (request.locate) await new Promise((done) => setTimeout(done, 220)); // several refreshes happen meanwhile
        const rows = Array.from({ length: total }, (_, index) => ({ net: `NET_WITH_A_LONG_NAME_${index}`, c: total - index, r: index, layers: 'M1 M2 M3', module: 'TOP' }));
        if (window.__served.turned) rows.reverse();
        const located = request.locate ? rows.findIndex((row) => row.net === request.locate.net) : undefined;
        return { total, rows, page: 0, located, pending: window.__served.pending ? 3 : 0 };
      } },
    });
  });
  await makeTable();
  const table = page.locator('#inspectorModeSlot .vl3d-kit-table');
  await table.locator('.vl3d-kit-tr[data-key]').first().waitFor();
  const titles = () => table.locator('.vl3d-kit-th-text').allTextContents();
  assert.deepEqual(await titles(), ['Net', 'C total'], 'what has no room gives way; the sorted column stays');
  assert.equal(await table.locator('.is-menu').first().getAttribute('data-crowded'), '3');
  // Menus stay inside the window, over the viewport.
  for (const name of ['Export', 'Columns']) {
    await table.locator(`.is-menu[aria-label="${name}"]`).click();
    const menu = table.locator('.vl3d-kit-popover');
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 1280 && box.y >= 0 && box.y + box.height <= 800, `${name}: ${JSON.stringify(box)}`);
    assert.equal(await menu.evaluate((node) => { const r = node.getBoundingClientRect(); return [[r.left + 6, r.top + 6], [r.right - 6, r.bottom - 6], [r.left + 6, r.bottom - 6]].every(([x, y]) => node.contains(document.elementFromPoint(x, y))); }), true, `${name} is not cut off`);
    await shot(page, `table-narrow-${name.toLowerCase()}`);
    if (name === 'Export') { await page.keyboard.press('Escape'); assert.equal(await menu.isVisible(), false); }
  }
  await table.locator('.vl3d-kit-popover-item', { hasText: 'Layers' }).locator('input').click();
  assert.deepEqual(await titles(), ['Net', 'C total', 'Layers'], 'asked for: shown, the table scrolls');
  // Width by dragging, by double click, remembered.
  await page.mouse.click(400, 400);
  const width = (index) => table.locator('.vl3d-kit-th').nth(index).evaluate((node) => Math.round(node.getBoundingClientRect().width));
  const grip = await table.locator('.vl3d-kit-resize').nth(1).boundingBox();
  const before = await width(1);
  await page.mouse.move(grip.x + 6, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 46, grip.y + 8, { steps: 4 });
  await page.mouse.up();
  assert.ok(Math.abs(await width(1) - before - 40) <= 2, `${before} -> ${await width(1)}`);
  assert.equal(await table.locator('.vl3d-kit-th').nth(1).getAttribute('aria-sort'), 'descending', 'dragging does not sort');
  await table.locator('.vl3d-kit-resize').first().dblclick();
  const fitted = await width(0);
  assert.equal(await table.locator('.vl3d-kit-tr[data-key] .vl3d-kit-td:first-child > span').first().evaluate((node) => node.scrollWidth <= node.clientWidth), true, 'a double click fits the longest name');
  await page.evaluate(() => window.__table.destroy());
  await makeTable();
  await table.locator('.vl3d-kit-tr[data-key]').first().waitFor();
  assert.equal(await width(0), fitted, 'widths are remembered per table');
  assert.ok((await titles()).includes('Layers'));
  await table.locator('.is-menu[aria-label="Columns"]').click();
  await table.locator('button', { hasText: 'Reset columns' }).click();
  assert.deepEqual(await titles(), ['Net', 'C total']);
  // locate() while results keep arriving.
  const found = await page.evaluate(async () => {
    window.__served.pending = true;
    window.__table.refresh();
    await new Promise((done) => setTimeout(done, 90));
    const grow = setInterval(() => { window.__served.rows += 1; }, 40);
    const answer = await window.__table.locate({ net: 'NET_WITH_A_LONG_NAME_30' });
    const chosen = window.__table.selectedRow()?.net;
    await new Promise((done) => setTimeout(done, 300));
    clearInterval(grow);
    window.__served.pending = false;
    return { answer, chosen, later: window.__table.selectedRow()?.net };
  });
  assert.deepEqual(found, { answer: true, chosen: 'NET_WITH_A_LONG_NAME_30', later: 'NET_WITH_A_LONG_NAME_30' });
  // Results arrive between press and release and put the rows in another order: the click is still for the row that was pressed.
  await page.evaluate(() => { window.__served.rows = 40; window.__table.refresh(); document.querySelector('#inspectorModeSlot .vl3d-kit-body').scrollTop = 0; });
  await page.waitForTimeout(300);
  const rowNames = () => table.locator('.vl3d-kit-tr[data-key]').evaluateAll((lines) => lines.map((line) => line.dataset.key));
  const pressedRow = table.locator('.vl3d-kit-tr[data-key]').nth(2), pressed = await pressedRow.getAttribute('data-key'), spot = await pressedRow.boundingBox();
  await page.mouse.move(spot.x + 30, spot.y + spot.height / 2); await page.mouse.down();
  await page.evaluate(() => { window.__chosen = ''; window.__served.turned = true; window.__table.refresh(); });
  await page.waitForTimeout(300); const during = await rowNames();
  await page.mouse.up(); await page.waitForTimeout(200);
  assert.equal(during[2], pressed, 'the pressed row stays where it is');
  assert.deepEqual(await page.evaluate(() => [window.__chosen, window.__table.selectedRow()?.net]), [pressed, pressed]);
  // The answer to another sort takes a while: the former rows stay, and a click on one of them counts, before and after it arrives.
  const slowly = (ms) => page.evaluate((wait) => { window.__served.slow = wait; window.__chosen = ''; }, ms);
  const nameOf = (index) => table.locator('.vl3d-kit-tr[data-key]').nth(index).getAttribute('data-key');
  await slowly(1500);
  await page.evaluate(() => { document.querySelector('#inspectorModeSlot .vl3d-kit-body').scrollTop = 120; }); await page.waitForTimeout(100);
  await table.locator('.vl3d-kit-th button[data-key="c"]').click();
  await page.waitForTimeout(100); // the list has jumped to its top and was drawn again
  assert.equal(await table.locator('.vl3d-kit-frame').getAttribute('aria-busy'), 'true');
  const old = await nameOf(3);
  await page.evaluate(() => { window.__served.turned = false; });
  await table.locator('.vl3d-kit-tr[data-key]').nth(3).click();
  assert.deepEqual(await page.evaluate(() => [window.__chosen, window.__table.selectedRow()?.net]), [old, old]);
  assert.equal(await table.locator('.vl3d-kit-tr[aria-selected="true"]').getAttribute('data-key'), old);
  await page.waitForFunction(() => !document.querySelector('#inspectorModeSlot .vl3d-kit-frame').hasAttribute('aria-busy'), undefined, { timeout: 5000 });
  assert.notEqual(await nameOf(3), old, 'the new order');
  assert.equal(await page.evaluate(() => window.__table.selectedRow()?.net), old, 'the choice went along to its new place');
  // The same with the keyboard, during a search.
  await table.locator('input[type="search"]').fill('NET'); await page.waitForTimeout(350);
  await table.locator('.vl3d-kit-body').focus(); await page.keyboard.press('ArrowDown'); await page.waitForTimeout(250);
  assert.ok((await page.evaluate(() => window.__chosen)).startsWith('NET_'));
  await page.waitForFunction(() => !document.querySelector('#inspectorModeSlot .vl3d-kit-frame').hasAttribute('aria-busy'), undefined, { timeout: 5000 });
  await slowly(0);
  await page.evaluate(async (net) => { window.__served.turned = true; window.__table.setSearch(''); await window.__table.locate({ net }); }, pressed);
  await page.waitForTimeout(100);
  assert.equal(await table.locator('.vl3d-kit-tr[aria-selected="true"]').getAttribute('data-key'), pressed);
  // Released elsewhere: no click, and the rows that arrived are drawn.
  await page.evaluate(() => { window.__chosen = ''; document.querySelector('#inspectorModeSlot .vl3d-kit-body').scrollTop = 0; }); await page.waitForTimeout(150);
  const topRow = await table.locator('.vl3d-kit-tr[data-key]').first().boundingBox(), order = await rowNames();
  await page.mouse.move(topRow.x + 30, topRow.y + topRow.height / 2); await page.mouse.down();
  await page.evaluate(() => { window.__served.turned = false; window.__table.refresh(); }); await page.waitForTimeout(200); assert.deepEqual(await rowNames(), order);
  await page.mouse.move(5, 5); await page.mouse.up(); await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.__chosen), ''); assert.notDeepEqual(await rowNames(), order);
  await page.evaluate(() => window.VL3D.modes.deactivate());

  // ---- Technology: placeholder stack, thickness, profile ---------------------------------------------------------------
  await page.evaluate(() => window.VL3D.tech.openPanel({ layer: 'M6' }));
  const panel = page.locator('#techPanel');
  assert.match(await panel.locator('.tech-heights:not(.tech-undrawn)').textContent(), /All metal thicknesses are placeholders.*the 3D view when you close this window/s);
  const windowBox = await panel.boundingBox();
  assert.ok(windowBox.x >= 0 && windowBox.x + windowBox.width <= 1280);
  await shot(page, 'technology-placeholder');
  const drawn = await page.evaluate(() => window.VL3D.stack.layers().find((layer) => layer.name === 'M6'));
  const input = panel.locator('.tech-editor [data-field="thicknessUm"] input');
  await page.evaluate(() => { window.__tech = []; window.VL3D.on('tech:changed', (event) => window.__tech.push(event.source)); });
  await input.fill('3.4');
  await page.keyboard.press('Enter');
  const edited = await page.evaluate(() => { const table = window.VL3D.tech.get(); return { layer: table.layers.find((layer) => layer.name === 'M6'), stack: window.VL3D.stack.layers().find((layer) => layer.name === 'M6'), events: window.__tech }; });
  assert.deepEqual([edited.layer.thicknessUm, edited.layer.sources.thicknessUm, edited.layer.thickClass, edited.events], [3.4, 'user', 'thick', ['user']]);
  assert.ok(Math.abs(edited.layer.zTopUm - edited.layer.zBottomUm - 3.4) < 1e-6);
  assert.deepEqual(edited.stack, drawn, 'the drawn stack does not change');
  assert.match(await panel.locator('.tech-heights:not(.tech-undrawn)').textContent(), /^2 of 3 metal thicknesses are placeholders/);
  await shot(page, 'technology-thickness');
  await pause(700); // saved on the server
  await panel.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => window.VL3D.tech.openPanel({ layer: 'M6' }));
  assert.equal(await panel.locator('.tech-foot').getByRole('button', { name: 'Undo' }).isEnabled(), true, 'Undo survives closing the window');
  const files = await page.evaluate(async () => (await (await fetch('/api/user-data', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [{ kind: 'tech', key: window.VL3D.tech.get().technologyId }] }) })).json()).entries[0].value);
  assert.equal(files.layers.M6.thicknessUm, 3.4);

  // ---- another browser, and the former field view's coil list --------------------------------------------------------------
  const second = await open({ prepare: () => {
    localStorage.setItem('vl3d.ext.em-field.manual:example/octagon-inductor', JSON.stringify([{ type: 'module', hierPath: 'OCT_IND/SPIRAL', kind: 'transformer' }, { type: 'module', hierPath: 'OCT_IND/GONE', kind: 'inductor' }]));
  } });
  await second.waitForFunction(() => window.VL3D.tech.get().layers.find((layer) => layer.name === 'M6').thicknessUm === 3.4);
  const key = await second.evaluate(() => window.VL3D.layout.info().key);
  if (key === 'example/octagon-inductor') {
    await second.locator('.vl3d-ext-toast', { hasText: '1 coil mark of the former field view moved' }).waitFor();
    await second.locator('.vl3d-ext-toast', { hasText: '1 coil mark of the former field view no longer fits' }).waitFor();
    assert.deepEqual(await second.evaluate(() => window.VL3D.passives.user().map((item) => [item.hierPath, item.kind])), [['OCT_IND/SPIRAL', 'transformer']]);
  } else throw new Error(`unexpected layout key ${key}`);
  assert.equal(await second.evaluate(() => Object.keys(localStorage).some((name) => name.startsWith('vl3d.ext.em-field.'))), false);
  await pause(700);
  const third = await open();
  await third.waitForFunction(() => window.VL3D.passives.user().length === 1, undefined, { timeout: 10000 });
  // A layer profile as the source.
  await third.evaluate(() => window.VL3D.tech.reset());
  await third.evaluate(() => window.VL3D.tech.openPanel());
  await third.locator('#techImportFile').setInputFiles({ name: 'process.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'fictional', streamLayers: { '1/0': { name: 'M5', thicknessUm: 0.9, electrical: { material: 'Cu' } }, '2/0': { name: 'M6', thicknessUm: 3 }, '3/0': { name: 'M9', thicknessUm: 1 }, '4/0': { name: 'M1', thicknessUm: 0.2 } } })) });
  await third.locator('.tech-status', { hasText: 'process.json: 3 of its 4 layers are in this layout' }).waitFor();
  assert.equal(await third.locator('.tech-heights:not(.tech-undrawn)').isVisible(), false, 'nothing is a placeholder any more');

  // ---- no plugins: what to do -----------------------------------------------------------------------------------------------
  const bare = await open({ route: async (target) => {
    await target.route('**/api/extensions', (route) => route.fulfill({ json: { apiVersion: 1, extensions: [], rejected: [] } }));
    await target.route('**/api/plugins', (route) => route.fulfill({ json: { apiVersion: 1, extensions: [], rejected: [], shadowed: [], directories: [{ path: '/users/me/.local/share/vl3d/plugins', source: 'default', default: true, exists: false }] } }));
  } });
  await bare.locator('#vl3dModeButton').click();
  assert.match(await bare.locator('#vl3dModeMenu').textContent(), /Analysis comes from plugins.*Install or switch on plugins…/);
  await shot(bare, 'no-plugins-menu');
  await bare.locator('.vl3d-modes-manage').click();
  await bare.locator('#vl3dPluginsDialog').waitFor();
  assert.match(await bare.locator('#vl3dPluginsDialog').textContent(), /No plugins installed[\s\S]*vl3d plugins add DIR/);
  await shot(bare, 'no-plugins-dialog');

  assert.deepEqual(errors, []);
  console.log('Interface browser tests passed: toolbar, Analysis menu, kit table in a side panel, thickness, settings across browsers, no plugins');
} finally {
  await browser?.close();
  if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((done) => { child.once('exit', done); setTimeout(done, 4000); }); }
  rmSync(directory, { recursive: true, force: true });
}
