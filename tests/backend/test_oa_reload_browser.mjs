// The whole way of an edit, with a stand-in for Virtuoso: open a cell of an OA library, save a change in the
// library, and the page exports, reads the changes and shows them by itself, without covering the scene.
import assert from 'node:assert/strict';
import { accessSync, constants } from 'node:fs';
import { chromium } from 'playwright-core';
import { asRoot, oaLibrary, rect } from '../fixtures/oa_library.mjs';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const { save, start, calls, giveAway, readable, remove } = oaLibrary();
let browser, server;
try {
  if (readable) {
    if (asRoot) giveAway();
    server = await start('page');
    const sessionId = await server.session();
    assert.equal(typeof sessionId, 'string', JSON.stringify(sessionId));
    const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].filter(Boolean)
      .find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
    assert(executablePath, 'An existing Chromium executable is required');
    browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript((id) => sessionStorage.setItem('vl3d.librarySession.v1', JSON.stringify({ sessionId: id })), sessionId);
    await page.goto(`http://127.0.0.1:${server.port}/public/index.html?library=SYNTH&cell=TOP&view=layout`);
    await page.waitForFunction(() => window.VL3D?.layout.info()?.shapeCount === 5 && document.querySelector('#reloadStatus')?.hidden === false, undefined, { timeout: 120000 });
    await page.evaluate(() => {
      window.changes = []; window.stages = new Set(); window.told = new Set();
      window.VL3D.on('layout:reloaded', ({ changed }) => window.changes.push({ added: [...changed.shapes.added], removed: [...changed.shapes.removed], cells: changed.cells }));
      window.VL3D.on('tasks:changed', ({ tasks }) => { for (const task of tasks) window.stages.add(`${task.id} ${task.stage}`); });
      new MutationObserver(() => window.told.add(document.querySelector('#reloadStatus').textContent)).observe(document.querySelector('#reloadStatus'), { childList: true, characterData: true, subtree: true });
    });
    await pause(1200); // the time of an export is known to the millisecond, that of a file may be rounded
    const next = async (count) => page.waitForFunction((wanted) => window.changes.length === wanted, count, { timeout: 60000 }).catch(async () => { throw new Error(`no reload ${count}: ${await page.evaluate(() => document.querySelector('#reloadStatus').outerHTML)} ${calls()}`); });
    save('UNIT', { shapes: [rect('M1', 0, 0, 340, 100), rect('M2', 0, 0, 90, 90)] });
    await next(1);
    assert.deepEqual(await page.evaluate(() => window.changes[0]), { added: [1, 3], removed: [1, 3], cells: ['UNIT'] });
    assert.deepEqual(await page.evaluate(() => [window.__VL3D_PERF.load.reader, window.__VL3D_PERF.load.written]), ['worker-delta', true]);
    // The changes the export wrote down are taken over in place (viewer/layout-update.js), and give what a fresh page reads.
    const inPlace = () => page.evaluate(() => { const { batches, rebuilt } = window.__VL3D_PERF.load; return [batches > 0, rebuilt || '']; });
    assert.deepEqual(await inPlace(), [true, '']);
    const contentOf = (view) => view.evaluate(() => JSON.stringify([window.VL3D.layout.nets(), window.VL3D.layout.shapes().map(({ index, layer, netKey, hierPath, bbox }) => [index, layer, netKey, hierPath, bbox]), window.VL3D.layout.pins(), window.VL3D.layout.instances()]));
    const asFresh = async () => {
      const fresh = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await fresh.addInitScript((id) => sessionStorage.setItem('vl3d.librarySession.v1', JSON.stringify({ sessionId: id })), sessionId);
      await fresh.goto(page.url()); await fresh.waitForFunction(() => window.VL3D?.layout.info(), undefined, { timeout: 120000 });
      const same = await contentOf(fresh) === await contentOf(page); await fresh.close(); return same;
    };
    assert.equal(await asFresh(), true, 'the layout in place is the exported one');
    assert.deepEqual(await page.evaluate(() => ['read', 'draw'].filter((stage) => !window.stages.has(`layout ${stage}`)).concat(window.told.has('exporting…') ? [] : ['status'])), [], 'what is shown');
    await pause(500);
    save('TOP', { shapes: [rect('M1', 0, 0, 9000, 200), rect('M3', 0, 0, 500, 500)], instances: [['A', 'UNIT', 0, 500, 'R0']] });
    await next(2);
    assert.equal(await page.evaluate(() => window.VL3D.layout.info().shapeCount), 4);
    assert.equal(await page.evaluate(() => window.__VL3D_PERF.load.written), true); assert.equal(await asFresh(), true, 'fewer instances');
    await pause(2000);
    assert.equal(await page.evaluate(() => window.changes.length), 2, 'and no more than that');
    assert.deepEqual(calls(), ['start', 'TOP UNIT', 'UNIT', 'TOP']);

    // Opened by its address, without a library: the same way.
    await page.close(); await server.stop();
    server = await start('page');
    const open = async () => {
      const context = await browser.newContext({ viewport: { width: 1000, height: 700 } }), opened = await context.newPage();
      opened.on('pageerror', (error) => errors.push(error.message));
      await opened.goto(`http://127.0.0.1:${server.port}/public/index.html?library=SYNTH&cell=TOP&view=layout`);
      await opened.waitForFunction(() => window.VL3D?.layout.info() && document.querySelector('#reloadStatus')?.hidden === false, undefined, { timeout: 120000 });
      await opened.evaluate(() => { window.changes = []; window.VL3D.on('layout:reloaded', ({ changed }) => window.changes.push({ added: [...changed.shapes.added], removed: [...changed.shapes.removed] })); });
      return opened;
    };
    const status = (view) => view.evaluate(() => { const { state } = document.querySelector('#reloadStatus').dataset, { textContent, title } = document.querySelector('#reloadStatus'); return { state, text: textContent, title }; });
    const reached = (view, state) => view.waitForFunction((wanted) => document.querySelector('#reloadStatus').dataset.state === wanted, state, { timeout: 60000 }).catch(async () => { throw new Error(`${state}: ${JSON.stringify(await status(view))} ${calls()}`); });
    const direct = await open();
    save('UNIT', { shapes: [rect('M1', 0, 0, 350, 100), rect('M2', 0, 0, 90, 90)] });
    await reached(direct, 'changed'); // Virtuoso does not run yet: starting it is left to the user
    assert.equal((await status(direct)).text, 'source changed — refresh');
    await direct.locator('#reloadStatus').click(); await reached(direct, 'reloaded');
    assert.deepEqual(await direct.evaluate(() => window.changes), [{ added: [2], removed: [2] }]);
    save('UNIT', { shapes: [rect('M1', 0, 0, 360, 100), rect('M2', 0, 0, 90, 90)] });
    await direct.waitForFunction(() => window.changes.length === 2, undefined, { timeout: 60000 });
    assert.deepEqual(await direct.evaluate(() => [window.changes[1], window.__VL3D_PERF.load.written, window.__VL3D_PERF.load.batches > 0]), [{ added: [2], removed: [2] }, true, true]);

    // A server that cannot look at the library does not claim to be up to date.
    await direct.close(); await server.stop();
    server = await start('page', { oa: false });
    const blind = await open();
    assert.equal((await status(blind)).text, 'Read export again');
    await blind.locator('#reloadStatus').click(); await reached(blind, 'reloaded');
    assert.match((await status(blind)).text, /^export read again /); assert.match((await status(blind)).title, /changes saved in it are not seen/);
    assert.deepEqual(errors, []);
  } else console.log('SKIP: the checkout is not readable for another account');
} finally {
  await browser?.close();
  await server?.stop();
  await remove(); // fails when an export process or a Virtuoso is left
}
console.log('PASS OA reload in the page');
