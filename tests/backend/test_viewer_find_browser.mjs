// Browser test for finding and pointing: find -> preview -> select, multi-net legend, hover tooltip,
// click / context menu, section plane, minimap jump, saved views, examples menu and URL.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-find-browser-'));
const dataDirectory = join(directory, 'data');
mkdirSync(dataDirectory);
const outputDirectory = process.env.VL3D_UX_OUTPUT || join(directory, 'screenshots');
mkdirSync(outputDirectory, { recursive: true });
writeFileSync(join(dataDirectory, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [] }));
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', dataDirectory, '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '', browser;
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });
const state = (page) => page.evaluate(() => window.__VL3D_STATE);
const idle = (page) => page.waitForFunction(() => window.__VL3D_STATE?.idleRender && !window.__VL3D_STATE.fastMode);

// A screen point over some visible shape (scans a grid with the indexed pick).
async function shapePoint(page, predicate = 'true') {
  return page.evaluate((test) => {
    const rect = document.querySelector('#scene').getBoundingClientRect();
    const accept = new Function('hit', `return ${test};`);
    for (let row = 4; row < 28; row += 1) {
      for (let column = 4; column < 36; column += 1) {
        const x = rect.left + rect.width * column / 40, y = rect.top + rect.height * row / 32;
        const hit = window.__VL3D_PICK(x, y);
        if (hit && accept(hit)) return { x, y, hit };
      }
    }
    return null;
  }, predicate);
}

try {
  let ready;
  for (let attempt = 0; attempt < 400 && !ready; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) ready = JSON.parse(line.slice(11)); else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  assert(ready, output);
  const base = `http://127.0.0.1:${ready.port}`;
  const examples = await (await fetch(`${base}/api/examples`)).json();
  assert.deepEqual(examples.examples.map((example) => example.id).sort(),
    ['hierarchy-demo', 'octagon-inductor', 'physical-trace', 'pin-annotation-layout', 'twin-coils']);
  assert.equal((await fetch(`${base}/api/examples/not-an-example`)).status, 404);
  assert.equal((await fetch(`${base}/api/examples/..%2Fpackage.json`)).status, 404);
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome', '/opt/google/chrome/chrome'].filter(Boolean)
    .find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  // ?example= opens a bundled example directly.
  await page.goto(`${base}/?example=hierarchy-demo&style=studio`);
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'DEMO', null, { timeout: 60000 });
  await idle(page);

  // Find: counts, prefix filter, highlighted match, preview without selection or camera change.
  const cameraBefore = (await state(page)).camera;
  await page.locator('#findAll').fill('n:*');
  await page.waitForSelector('#findResults .find-row.kind-net');
  assert.match(await page.locator('#findResults .find-head').innerText(), /\d+ match(es)? · \d+ nets/);
  assert.equal(await page.locator('#findResults .find-row:not(.kind-net)').count(), 0, 'n: keeps nets only');
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => window.__VL3D_STATE.previewRecords > 0);
  let current = await state(page);
  assert.equal(current.selectedNets, 0, 'preview does not select');
  assert.equal(current.previewKind, 'net');
  assert.deepEqual(current.camera, cameraBefore, 'preview does not move the camera');
  await page.screenshot({ path: join(outputDirectory, 'find-preview.png') });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__VL3D_STATE.previewRecords === 0);
  assert.equal((await state(page)).selectedNets, 0, 'Escape drops the preview and keeps the selection');
  await page.locator('#findAll').fill('n:a');
  await page.waitForSelector('#findResults .find-row.kind-net mark');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__VL3D_STATE.selectedNets > 0);
  await idle(page);

  // Multi-net selection: Ctrl+Enter adds; distinct colours with a legend chip per net; chips remove.
  await page.locator('#findAll').fill('n:*');
  await page.waitForSelector('#findResults .find-row.kind-net');
  await page.keyboard.press('Escape');
  await page.locator('#findAll').focus();
  await page.locator('#findAll').fill('n:out');
  await page.waitForSelector('#findResults .find-row.kind-net');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(() => window.__VL3D_STATE.netGroups >= 2);
  assert.equal(await page.locator('#netLegend .net-chip').count(), (await state(page)).netGroups);
  await page.keyboard.press('Escape');
  await idle(page);
  await page.screenshot({ path: join(outputDirectory, 'find-multi-net.png') });
  const groups = (await state(page)).netGroups;
  await page.locator('#netLegend .net-chip button').last().click();
  await page.waitForFunction((count) => window.__VL3D_STATE.netRoots === count - 1, groups);
  // Select all matches.
  await page.locator('#findAll').fill('n:*');
  await page.waitForSelector('#findResults .find-select-all');
  await page.locator('#findResults .find-select-all[data-kind="net"]').click();
  await page.waitForFunction(() => window.__VL3D_STATE.netRoots >= 3);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.VL3D.selection.clear());
  await page.locator('#fitBtn').click();
  await idle(page);

  // Hover tooltip, click selects the net, context menu.
  const target = await shapePoint(page, "hit.netKey !== ''");
  assert(target, 'a shape with a net is on screen');
  await page.mouse.move(target.x, target.y);
  await page.waitForSelector('#hoverTip:not([hidden])');
  assert.match(await page.locator('#hoverTip').innerText(), new RegExp(target.hit.netKey.split('::').pop()));
  await page.screenshot({ path: join(outputDirectory, 'hover-tooltip.png') });
  await page.mouse.click(target.x, target.y);
  await page.waitForFunction(() => window.__VL3D_STATE.selectedNets > 0);
  await page.mouse.click(target.x, target.y, { button: 'right' });
  await page.waitForSelector('#contextMenu:not([hidden]) button');
  assert.match(await page.locator('#contextMenu').innerText(), /Select net[\s\S]*Show only[\s\S]*Copy name/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#contextMenu').isHidden(), true);
  // Double click selects the owning module.
  const moduleTarget = await shapePoint(page, "hit.hierPath.split('/').length > 1");
  if (moduleTarget) {
    await page.mouse.dblclick(moduleTarget.x, moduleTarget.y);
    await page.waitForFunction(() => window.__VL3D_STATE.selectedInstances === 1);
  }

  // Section plane: S toggles; along-selection places it; picks behind the plane are ignored.
  await page.keyboard.press('s');
  await page.waitForFunction(() => window.__VL3D_STATE.section.enabled);
  await page.locator('#sectionPanel > summary').click();
  await page.locator('#sectionAutoBtn').click();
  await idle(page);
  const section = (await state(page)).section;
  assert(Number.isFinite(section.offset), JSON.stringify(section));
  await page.screenshot({ path: join(outputDirectory, 'section.png') });
  await page.keyboard.press('BracketRight');
  assert.notEqual((await state(page)).section.offset, section.offset, '] moves the plane');
  await idle(page);
  const handle = await page.locator('#sectionHandle').boundingBox();
  assert(handle, 'the section plane has a drag handle');
  const beforeDrag = (await state(page)).section.offset;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 80, handle.y + handle.height / 2 + 10, { steps: 5 });
  await page.mouse.up();
  await idle(page);
  assert.notEqual((await state(page)).section.offset, beforeDrag, 'dragging the handle moves the plane');
  await page.keyboard.press('s');
  await page.waitForFunction(() => !window.__VL3D_STATE.section.enabled);

  // Minimap: a click moves the view target.
  const targetBefore = (await state(page)).camera.target;
  const map = await page.locator('#minimapCanvas').boundingBox();
  assert(map && map.width > 40, 'minimap is shown');
  await page.mouse.click(map.x + map.width * 0.15, map.y + map.height * 0.85);
  await idle(page);
  const targetAfter = (await state(page)).camera.target;
  assert(Math.hypot(targetAfter[0] - targetBefore[0], targetAfter[2] - targetBefore[2]) > 1e-3, 'minimap click moves the view');

  // Saved views: save, move, restore.
  await page.locator('#bookmarksPanel > summary').click();
  await page.locator('#bookmarkName').fill('probe');
  await page.locator('#saveBookmarkBtn').click();
  const saved = (await state(page)).camera;
  await page.locator('#viewTopBtn').click();
  await idle(page);
  await page.locator('#bookmarkList .bookmark-open', { hasText: 'probe' }).click();
  await idle(page);
  const restored = (await state(page)).camera;
  for (const key of ['position', 'target']) restored[key].forEach((value, index) => assert(Math.abs(value - saved[key][index]) < 1e-3, `${key} restored`));

  // Text labels of a pinless (stream-style) layout: shown by default, searchable with t:, the flag
  // starts a physical trace from the geometry under the label; an unnamed shape click offers a trace.
  const labelled = JSON.parse(readFileSync(join(root, 'examples/pin-annotation-layout.json')));
  labelled.labels = [
    { text: 'IN', layer: 'M1', x: 0.5, y: 0.5, hierPath: 'ANNOTATE/ROUTE' },
    { text: 'OUT', layer: 'M3', x: 14.5, y: 14.5, hierPath: 'ANNOTATE/ROUTE' },
    { text: 'VBIAS', layer: 'POLY', x: 12.5, y: -2.5, hierPath: 'ANNOTATE/CONTACT' },
  ];
  await page.locator('#fileInput').setInputFiles({ name: 'labelled.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(labelled)) });
  await page.waitForFunction(() => window.__VL3D_STATE?.source === 'labelled.json', null, { timeout: 60000 });
  await idle(page);
  await page.waitForFunction(() => window.__VL3D_STATE.screenLabels >= 2);
  assert.equal(await page.locator('#textLabelsToggle').isChecked(), true, 'labels show by default without pins');
  await page.locator('#findAll').fill('t:out');
  await page.waitForSelector('#findResults .find-row.kind-label');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#screenLabels .label-flag:not([hidden])');
  await idle(page);
  await page.screenshot({ path: join(outputDirectory, 'text-label-flag.png') });
  await page.locator('#screenLabels .label-flag').click();
  await page.waitForFunction(() => window.__VL3D_STATE.physicalTraceStatus && window.__VL3D_STATE.physicalTraceShapes > 0, null, { timeout: 120000 });
  assert(await page.evaluate(() => window.__VL3D_STATE.physicalTraceShapes) >= 3, 'the label flag traces the route under OUT');
  await page.keyboard.press('Escape');
  await page.locator('#fitBtn').click();
  await idle(page);
  const unnamed = await shapePoint(page, "hit.netKey === ''");
  assert(unnamed, 'an unnamed shape is on screen');
  await page.mouse.click(unnamed.x, unnamed.y);
  await page.waitForFunction(() => window.__VL3D_STATE.selectedShape !== null);
  assert.equal(await page.locator('[data-action="trace-shape"]').count(), 1, 'unnamed shape: trace is offered, not started');
  assert.equal((await state(page)).physicalTracePending, false);

  // A layer that was looked for is shown alone, until something else is looked for or the box is emptied.
  const alone = async () => (await state(page)).layerSolo;
  const find = async (text) => { await page.locator('#findAll').fill(text); await page.waitForSelector('#findResults .find-row'); await page.keyboard.press('Enter'); await idle(page); };
  await page.keyboard.press('Escape');
  await find('l:M3'); assert.equal(await alone(), 'M3');
  await page.locator('#findAll').fill(''); await idle(page); assert.equal(await alone(), '', 'an empty box');
  await find('l:M3'); await find('t:out'); assert.equal(await alone(), '', 'another search');
  await page.evaluate(() => window.VL3D.view.soloLayer('M3')); await find('t:out'); assert.equal(await alone(), 'M3', 'one that was chosen stays');
  await page.evaluate(() => window.VL3D.view.soloLayer(null)); await page.keyboard.press('Escape');

  // Examples menu opens another example.
  await page.locator('#examplesBtn').click();
  await page.locator('#toolbarExampleMenu button[data-example-id="octagon-inductor"]').click();
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'OCT_IND', null, { timeout: 60000 });
  await idle(page);
  await page.screenshot({ path: join(outputDirectory, 'example-octagon.png') });
  assert.deepEqual(errors, []);
  console.log('Viewer find/pointing browser passed: example list and URL, find preview/select/multi-net legend/select-all, hover, click, context menu, double click, section, minimap, saved views');
} catch (error) {
  console.error(output.slice(-3000));
  if (browser) {
    for (const context of browser.contexts()) for (const page of context.pages()) {
      console.error(JSON.stringify(await page.evaluate(() => window.__VL3D_STATE).catch(() => null)));
      await page.screenshot({ path: join(outputDirectory, 'find-failed.png') }).catch(() => {});
    }
  }
  throw error;
} finally {
  await browser?.close(); child.kill('SIGTERM'); await pause(150); if (child.exitCode === null) child.kill('SIGKILL'); rmSync(directory, { recursive: true, force: true });
}
