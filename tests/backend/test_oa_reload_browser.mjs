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
      window.changes = []; window.covered = 0; window.told = new Set();
      window.VL3D.on('layout:reloaded', ({ changed }) => window.changes.push({ added: [...changed.shapes.added], removed: [...changed.shapes.removed], cells: changed.cells }));
      new MutationObserver(() => { if (!document.querySelector('#loadingOverlay').hidden) window.covered += 1; }).observe(document.querySelector('#loadingOverlay'), { attributes: true });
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
    assert.deepEqual(await page.evaluate(() => [window.covered, window.told.has('exporting…')]), [0, true], 'the scene is not covered');
    await pause(500);
    save('TOP', { shapes: [rect('M1', 0, 0, 9000, 200), rect('M3', 0, 0, 500, 500)], instances: [['A', 'UNIT', 0, 500, 'R0']] });
    await next(2);
    assert.equal(await page.evaluate(() => window.VL3D.layout.info().shapeCount), 4);
    assert.equal(await page.evaluate(() => window.__VL3D_PERF.load.written), true); assert.equal(await asFresh(), true, 'fewer instances');
    await pause(2000);
    assert.equal(await page.evaluate(() => window.changes.length), 2, 'and no more than that');
    assert.deepEqual(calls(), ['start', 'TOP UNIT', 'UNIT', 'TOP']);
    assert.deepEqual(errors, []);
  } else console.log('SKIP: the checkout is not readable for another account');
} finally {
  await browser?.close();
  await server?.stop();
  await remove(); // fails when an export process or a Virtuoso is left
}
console.log('PASS OA reload in the page');
