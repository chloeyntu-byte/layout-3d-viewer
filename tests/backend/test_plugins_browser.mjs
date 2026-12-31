// Browser test of the plugin platform with examples/plugins: two plugins on one backend process, the plugin
// manager and the Analysis switcher, api.ui.kit in a dock and a panel, overlay.points / arrows / shapeOpacity,
// and a clean page once modes are off. Screenshots go to VL3D_PLUGINS_OUTPUT (default: removed afterwards).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-plugins-browser-'));
const outputDirectory = process.env.VL3D_PLUGINS_OUTPUT || join(directory, 'shots');
for (const path of [outputDirectory, join(directory, 'data')]) mkdirSync(path, { recursive: true });
writeFileSync(join(directory, 'data/manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [] }));
// A third plugin whose backend cannot start.
const broken = join(directory, 'more/broken-backend');
mkdirSync(join(broken, 'web'), { recursive: true });
writeFileSync(join(broken, 'web/plugin.js'), 'export function activate(api) { api.modes.register({ id: "broken-mode", activate: () => api.backend.json("/x") }); }\n');
writeFileSync(join(broken, 'vl3d-extension.json'), JSON.stringify({ id: 'broken-backend', name: 'Broken backend', version: '0.1.0', activation: 'lazy',
  modes: [{ id: 'broken-mode', title: 'Never works', requires: { backend: true } }], backend: { command: ['{python}', '-c', 'import sys; sys.exit("No module named example")', '{port}'] } }));

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', join(directory, 'data'),
  '--state-dir', join(directory, 'state'), '--plugins', join(root, 'examples/plugins'), '--plugins', join(directory, 'more')],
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => { errors.push(error.message); console.error(`page error: ${error.message}`); });
  const requests = [];
  page.on('request', (entry) => requests.push(entry.url()));
  await page.goto(`http://127.0.0.1:${port}/public/?example=octagon-inductor&theme=dark&style=studio&lowResource=0`);
  await page.waitForFunction(() => window.__VL3D_STATE?.cell && window.__VL3D_STATE.idleRender, undefined, { timeout: 60000 });
  await page.evaluate(() => window.VL3D.ready);
  const idle = async () => { await pause(120); await page.waitForFunction(() => window.__VL3D_STATE.idleRender); await pause(120); };
  const shot = async (name) => { await idle(); await page.screenshot({ path: join(outputDirectory, `${name}.png`) }); };
  const theme = async (name) => { await page.evaluate((value) => { const select = document.querySelector('#themeSelect') || document.querySelector('#theme'); select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }, name); await idle(); };
  const cdp = await page.context().newCDPSession(page);
  const listeners = async () => {
    const count = {};
    for (const expression of ['document.querySelector("#scene")', 'window', 'document']) {
      const { result } = await cdp.send('Runtime.evaluate', { expression });
      count[expression] = (await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })).listeners.map((entry) => entry.type).sort().join();
    }
    return count;
  };
  const scene = () => page.evaluate(() => {
    const count = { groups: 0, primitives: 0 };
    let node = window.VL3D.overlay.group('probe');
    while (node.parent) node = node.parent;
    node.traverse((object) => { if (object.userData?.extension) count.groups += 1; if (object.userData?.vl3dPrimitive) count.primitives += 1; });
    window.VL3D.overlay.remove('probe');
    return count;
  });
  // A backend that did not start is told in the task area until somebody has read it.
  const dismissTasks = async () => { for (const button of await page.locator('.vl3d-task[data-state="failed"] .vl3d-task-close').all()) await button.click(); await page.waitForFunction(() => !document.querySelector('.vl3d-task')); };
  // Without the line about what has ended: it leaves by the clock.
  const canvas = async () => {
    await dismissTasks(); await idle();
    const style = await page.addStyleTag({ content: '.vl3d-tasks { visibility: hidden; }' });
    try { return await page.locator('#scene').screenshot(); } finally { await style.evaluate((node) => node.remove()); }
  };
  const activate = (id) => page.evaluate((mode) => window.VL3D.modes.activate(mode), id);

  // ---- before any mode: declarations only -----------------------------------------------------------------
  assert.ok(!requests.some((url) => /\/ext\/|extension-plugins-ui|\/api\/(plugins|services)/.test(url)), 'no plugin code, dialog or backend call at start');
  await idle();
  const quiet = await listeners();
  const camera = await page.evaluate(() => window.VL3D.camera.get());
  const plain = await canvas();
  assert.deepEqual(await scene(), { groups: 0, primitives: 0 });

  // ---- switcher groups and the manager ------------------------------------------------------------------------
  await page.locator('#vl3dModeButton').click();
  const groups = () => page.locator('#vl3dModeMenu [role="group"]').evaluateAll((nodes) => nodes.map((node) => [node.getAttribute('aria-label'), node.querySelectorAll('[role="menuitemradio"]').length]));
  assert.deepEqual((await groups()).filter(([name]) => /example|Broken/.test(name)), [['Net table example', 1], ['Field points example', 1], ['Broken backend', 1]]);
  await shot('switcher-dark');
  await page.locator('.vl3d-modes-manage').click();
  const dialog = page.locator('#vl3dPluginsDialog');
  await dialog.waitFor({ state: 'visible' });
  const row = (id) => dialog.locator(`[data-plugin="${id}"]`);
  assert.match(await row('net-table').textContent(), /Command line: .*examples\/plugins\/net-table/);
  assert.match(await row('net-table').textContent(), /Net table example.*1\.0\.0.*Nets by size.*Starts on first use.*Service example-service, shared with Field points example/s);
  await row('broken-backend').locator('[data-action="restart"]').click();
  await row('broken-backend').locator('.vl3d-plugin-error pre').waitFor();
  assert.match(await row('broken-backend').textContent(), /Failed.*has no Python package example\. Install the plugin for this Python.*No module named example/s);
  await row('net-table').locator('[data-action="restart"]').click();
  await page.waitForFunction(() => ['net-table', 'field-points'].every((id) => window.VL3D.plugins.list().find((entry) => entry.id === id).backend.state === 'ready'));
  assert.match(await row('field-points').textContent(), /Running/, 'both plugins show the state of the service they share');
  await shot('manager-dark');
  await theme('light');
  await shot('manager-light');
  await theme('dark');
  await dialog.locator('button', { hasText: 'Check installation' }).click();
  await dialog.locator('.vl3d-plugins-checks li').first().waitFor();
  assert.match(await dialog.locator('.vl3d-plugins-checks').textContent(), /Problem\s*Broken backend/);
  await shot('manager-check-dark');
  await dialog.locator('button[aria-label="Back to plugins"]').click();
  await row('net-table').locator('button', { hasText: 'Settings' }).click();
  await dialog.locator('.vl3d-kit-form input[type="checkbox"]').waitFor();
  await dialog.locator('button[aria-label="Back to plugins"]').click();
  // Off and on again, without a reload.
  const toggle = row('broken-backend').locator('[role="switch"]');
  await toggle.focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(() => !window.VL3D.modes.list().some((mode) => mode.id === 'broken-mode'));
  await page.waitForFunction(() => document.activeElement?.closest('[data-plugin]')?.dataset.plugin === 'broken-backend');
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#vl3dPluginsDialog'), undefined, { timeout: 5000 });
  await page.locator('#vl3dModeButton').click();
  assert.ok(!(await groups()).some(([name]) => name === 'Broken backend'), 'a disabled plugin is not in the switcher');
  await page.keyboard.press('Escape');

  // ---- kit.table from the backend ---------------------------------------------------------------------------------
  await activate('net-table');
  const dock = page.locator('.vl3d-dock[data-mode="net-table"]');
  await dock.locator('.vl3d-kit-tr[data-key]').first().waitFor();
  const total = await page.evaluate(() => window.VL3D.layout.nets().length);
  assert.equal(await dock.locator('.vl3d-kit-frame').getAttribute('aria-rowcount'), String(total));
  const pids = await page.evaluate(async () => { const root = await (await fetch('/api/services/example-service/health')).json(); const field = await (await fetch('/api/ext/field-points/loop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ center: [0, 0, 0], radiusUm: 1, zStepUm: 0.1, steps: 3 }) })).json(); return [root.pid, field.pid]; });
  assert.equal(pids[0], pids[1], 'one backend process for both plugins');
  await dock.locator('.vl3d-kit-tr[data-key]').first().click();
  await page.waitForFunction(() => window.VL3D.overlay.shapeLayer()?.owner === 'net-table');
  await dock.locator('.vl3d-kit-th button', { hasText: 'Net' }).first().click();
  assert.equal(await dock.locator('.vl3d-kit-th').first().getAttribute('aria-sort'), 'ascending');
  await dock.locator('.vl3d-kit-find input').fill('no-such-net');
  await dock.locator('.vl3d-kit-table-message', { hasText: 'No net matches' }).waitFor();
  await dock.locator('button', { hasText: 'Clear search' }).click();
  await dock.locator('.vl3d-kit-tr[data-key]').first().waitFor();

  // The same component with many rows in memory, every column kind, groups and row states.
  await page.evaluate(() => {
    const body = document.querySelector('.vl3d-dock-body');
    body.querySelector('.vl3d-kit-table').style.display = 'none';
    const rows = Array.from({ length: 20000 }, (_, index) => ({ id: `NET_${index}`, module: `CORE/BLOCK_${index % 12}`, cap: index % 41 === 3 ? null : 0.04 * (1 + (index * 7919) % 90000), res: 0.02 * (1 + (index * 104729) % 5000), share: (index % 100) / 100,
      margin: index % 17 === 0 ? { text: 'over limit', kind: 'error' } : index % 5 === 0 ? { text: 'near limit', kind: 'warn' } : { text: 'ok', kind: 'ok' }, state: index % 23 === 0 ? 'pending' : 'done' }));
    const host = document.createElement('div');
    host.style.height = '100%';
    body.append(host);
    window.__kitSelected = [];
    window.__kitTable = window.VL3D.ui.kit.table(host, { rows, noun: 'net', groupings: [['module', 'Module']], sort: { key: 'cap', desc: true }, onSelect: (row) => window.__kitSelected.push(row.id),
      rowActions: [{ id: 'fly', title: 'Show in 3D', icon: 'target', run: () => {} }],
      columns: [{ key: 'id', title: 'Net', fixed: true, width: 170, grow: true }, { key: 'module', title: 'Module', width: 150 }, { key: 'cap', title: 'C total', kind: 'cap', sum: true, help: 'to everything else' }, { key: 'res', title: 'R', kind: 'ohm' },
        { key: 'share', title: 'Coupled', kind: 'percent' }, { key: 'margin', title: 'Current', kind: 'badge', width: 100 }, { key: 'state', title: '', kind: 'status' }] });
  });
  const local = dock.locator('.vl3d-kit-table').nth(1);
  await local.locator('.vl3d-kit-tr[data-key]').first().waitFor();
  assert.ok(await local.locator('.vl3d-kit-tr').count() < 60, 'only the rows on screen exist');
  assert.match(await local.locator('.vl3d-kit-count').textContent(), /20,000 nets/);
  await local.locator('.vl3d-kit-body').focus();
  for (const key of ['ArrowDown', 'ArrowDown', 'PageDown', 'End', 'Home']) await page.keyboard.press(key);
  await page.waitForFunction(() => window.__kitSelected.length === 1, undefined, { timeout: 5000 });
  await pause(250);
  assert.equal(await page.evaluate(() => window.__kitSelected.length), 1, 'listeners hear the row the cursor settles on');
  assert.equal(await page.evaluate(() => window.__kitTable.locate('NET_12345')), true);
  assert.equal(await local.locator('.vl3d-kit-tr[aria-selected="true"]').getAttribute('data-key'), 'NET_12345');
  await local.locator('select').selectOption('module');
  await local.locator('.vl3d-kit-tr.is-group').first().waitFor();
  assert.match(await local.locator('.vl3d-kit-tr.is-group').first().textContent(), /CORE\/BLOCK_01,667/);
  await local.locator('.vl3d-kit-tr[data-key]').nth(3).click();
  await shot('kit-table-dark');
  await local.locator('button', { hasText: 'Columns' }).click();
  await local.locator('.vl3d-kit-popover-item', { hasText: 'Coupled' }).click();
  assert.equal(await local.locator('.vl3d-kit-th', { hasText: 'Coupled' }).count(), 0);
  await theme('light');
  await shot('kit-table-light');
  await theme('dark');
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__kitTable.destroy());

  // ---- points, arrows, opacity -----------------------------------------------------------------------------------------
  await activate('field-points');
  assert.equal(await page.locator('.vl3d-dock').count(), 0, 'the previous mode is gone');
  const panel = page.locator('details[data-mode="field-points"]');
  await panel.locator('.vl3d-kit-form').first().waitFor();
  assert.deepEqual(await scene(), { groups: 1, primitives: 1 });
  assert.match(await page.locator('.vl3d-ext-legend').textContent(), /\|B\| of the loop \(T\).*log scale/);
  assert.notDeepEqual(await canvas(), plain, 'points are drawn');
  await page.evaluate(() => { const camera = window.VL3D.camera.get(); window.VL3D.camera.set({ position: [camera.position[0], camera.position[1] * 0.8, camera.position[2]], target: camera.target }); });
  await panel.locator('label', { hasText: 'Direction arrows' }).click();
  await page.waitForFunction(() => { let node = window.VL3D.overlay.group('probe'); while (node.parent) node = node.parent; let count = 0; node.traverse((object) => { if (object.userData?.vl3dPrimitive) count += 1; }); window.VL3D.overlay.remove('probe'); return count === 2; });
  await shot('points-arrows-dark');
  await panel.locator('[role="radio"]', { hasText: 'Linear' }).click();
  assert.doesNotMatch(await page.locator('.vl3d-ext-legend').textContent(), /log scale/);
  const fade = panel.locator('.vl3d-kit-field', { hasText: 'Layout opacity' }).locator('input');
  await fade.evaluate((input) => { input.value = '35'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  await shot('points-faded-layout-dark');
  await theme('light');
  await shot('points-faded-layout-light');
  await theme('dark');
  // Hidden shapes are neither drawn nor picked.
  const target = await page.evaluate(() => {
    const api = window.VL3D; const shape = api.layout.shapes({}).filter((entry) => entry.netKey).sort((a, b) => b.bbox.max[0] - b.bbox.min[0] - (a.bbox.max[0] - a.bbox.min[0]))[0];
    return shape.index;
  });
  const flagged = await page.evaluate((index) => {
    let node = window.VL3D.overlay.group('probe'); while (node.parent) node = node.parent; window.VL3D.overlay.remove('probe');
    let found = null;
    node.traverse((object) => { const records = object.userData?.records; const flag = object.geometry?.getAttribute?.('vl3dFlag'); if (records && flag && !found) { const slot = records.findIndex((record) => (record.shape || record.source)?.shapeIndex === index); if (slot >= 0) found = flag.array.some((value) => value === 41); } });
    return found;
  }, target);
  assert.equal(flagged, true, 'opacity 0.35 is stored in the shape flags');

  // ---- off: nothing left -------------------------------------------------------------------------------------------------
  await page.evaluate(async (view) => { await window.VL3D.modes.deactivate(); window.VL3D.camera.set(view); }, camera);
  await idle();
  assert.deepEqual(await scene(), { groups: 0, primitives: 0 }, 'groups, points and arrows removed');
  for (const selector of ['.vl3d-ext-legend', '.vl3d-dock', 'details[data-mode]', '.vl3d-kit']) assert.equal(await page.locator(selector).count(), 0, `${selector} removed`);
  assert.deepEqual(await listeners(), quiet, 'no canvas, window or document listener left');
  await page.mouse.move(5, 5);
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  const opacityLeft = await page.evaluate(() => { let node = window.VL3D.overlay.group('probe'); while (node.parent) node = node.parent; window.VL3D.overlay.remove('probe'); let left = 0; node.traverse((object) => { const flag = object.geometry?.getAttribute?.('vl3dFlag'); if (flag && object.userData?.records) left += flag.array.filter((value) => value & 63).length; }); return left; });
  assert.equal(opacityLeft, 0, 'shape opacity restored');
  // (decoded in the page; the camera went through its controller, so a stray edge pixel may round differently)
  const differing = await page.evaluate(async (images) => {
    const [first, second] = await Promise.all(images.map(async (data) => {
      const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
      const surface = document.createElement('canvas'); surface.width = image.width; surface.height = image.height;
      const context = surface.getContext('2d'); context.drawImage(image, 0, 0); return context.getImageData(0, 0, image.width, image.height).data;
    }));
    let count = 0;
    for (let index = 0; index < first.length; index += 4) if (Math.abs(first[index] - second[index]) + Math.abs(first[index + 1] - second[index + 1]) + Math.abs(first[index + 2] - second[index + 2]) > 24) count += 1;
    return count / (first.length / 4);
  }, [plain.toString('base64'), (await (async () => { const last = await canvas(); writeFileSync(join(outputDirectory, 'frame-before.png'), plain); writeFileSync(join(outputDirectory, 'frame-after.png'), last); return last; })()).toString('base64')]);
  assert.ok(differing < 0.0005, `the frame is the one before any mode (${(differing * 100).toFixed(3)} % of the pixels differ)`);

  // Opacity 0 hides a shape from pointing too.
  const hidden = await page.evaluate(() => {
    const api = window.VL3D; const all = Array.from({ length: api.layout.info().shapeCount }, (_, index) => index);
    const rect = document.querySelector('#scene').getBoundingClientRect(); const hits = [];
    for (let x = 0.2; x < 0.8 && hits.length < 1; x += 0.01) for (let y = 0.2; y < 0.8 && hits.length < 1; y += 0.02) { const at = [rect.left + rect.width * x, rect.top + rect.height * y]; if (window.__VL3D_PICK(...at)) hits.push(at); }
    api.overlay.shapeOpacity('gone', { indices: all, opacity: 0 });
    const after = window.__VL3D_PICK(...hits[0]);
    api.overlay.clearShapes('gone');
    return { found: hits.length, after, again: Boolean(window.__VL3D_PICK(...hits[0])) };
  });
  assert.deepEqual(hidden, { found: 1, after: null, again: true });

  // Disabling the plugin of the active mode ends the mode; the last user of the service stops it.
  await activate('field-points');
  await page.evaluate(() => window.VL3D.plugins.setEnabled('field-points', false));
  assert.equal(await page.evaluate(() => window.VL3D.modes.active()), null);
  await page.evaluate(() => window.VL3D.plugins.setEnabled('net-table', false));
  let stopped = false;
  for (let attempt = 0; attempt < 60 && !stopped; attempt += 1) { try { process.kill(pids[0], 0); await pause(50); } catch { stopped = true; } }
  assert.ok(stopped, 'the shared backend is stopped with its last plugin');
  await page.evaluate(() => window.VL3D.plugins.setEnabled('net-table', true));
  await page.setViewportSize({ width: 480, height: 800 });
  await page.evaluate(() => window.VL3D.plugins.open());
  await dialog.waitFor({ state: 'visible' });
  assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth), 'the manager fits a narrow window');
  await shot('manager-narrow-dark');

  // ---- a server without plugins ------------------------------------------------------------------------------------------
  const bare = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  bare.on('pageerror', (error) => errors.push(error.message));
  await bare.route('**/api/extensions', (route) => route.fulfill({ json: { apiVersion: 1, extensions: [], rejected: [] } }));
  await bare.route('**/api/plugins', (route) => route.fulfill({ json: { apiVersion: 1, extensions: [], rejected: [], shadowed: [], directories: [{ path: '/data/plugins', source: 'default', default: true, exists: false }] } }));
  await bare.goto(`http://127.0.0.1:${port}/public/?theme=dark&style=studio`);
  await bare.waitForFunction(() => window.VL3D);
  await bare.evaluate(() => window.VL3D.ready);
  await bare.evaluate(() => window.VL3D.plugins.open());
  assert.match(await bare.locator('#vl3dPluginsDialog').textContent(), /No plugins installed[\s\S]*Copy or link[\s\S]*\/data\/plugins/);
  await pause(300);
  await bare.screenshot({ path: join(outputDirectory, 'manager-empty-dark.png') });
  await bare.close();
  assert.deepEqual(errors, []);
  console.log('Plugin browser tests passed: shared backend, manager, switcher groups, kit table and form, points, arrows, opacity, clean-up');
} finally {
  await browser?.close();
  if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((done) => { child.once('exit', done); setTimeout(done, 4000); }); }
  rmSync(directory, { recursive: true, force: true });
}
