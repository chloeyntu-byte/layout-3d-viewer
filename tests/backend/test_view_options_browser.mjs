// Browser regression for the view options registry: registry contents, the generated
// View options panel with the existing control ids, presets, "off = no hooks/listeners/DOM", the
// low-resource preset and persistence.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-view-options-'));
mkdirSync(join(directory, 'data'));
writeFileSync(join(directory, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [] }));
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '', browser;
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });

// Counts active listeners on live targets (window, document and connected nodes); listeners released by
// removeEventListener or an AbortSignal are dropped, listeners of removed DOM nodes do not count.
function countListeners() {
  const entries = new Set();
  const byListener = new WeakMap();
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  const capture = (options) => (typeof options === 'boolean' ? options : Boolean(options?.capture));
  const live = (target) => target === window || target === document || (target instanceof Node && target.isConnected);
  window.__LISTENERS = { get total() { let count = 0; for (const entry of entries) { const target = entry.target.deref(); if (target && live(target)) count += 1; } return count; } };
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (listener && !options?.signal?.aborted && !(this instanceof AbortSignal)) {
      let perTarget = byListener.get(this); if (!perTarget) byListener.set(this, perTarget = new Map());
      const key = `${type}|${capture(options)}`;
      let map = perTarget.get(listener); if (!map) perTarget.set(listener, map = new Map());
      if (!map.has(key)) {
        const entry = { target: new WeakRef(this), key };
        map.set(key, entry); entries.add(entry);
        options?.signal?.addEventListener?.('abort', () => { entries.delete(entry); map.delete(key); }, { once: true });
      }
    }
    return add.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    const map = byListener.get(this)?.get(listener);
    const key = `${type}|${capture(options)}`;
    if (map?.has(key)) { entries.delete(map.get(key)); map.delete(key); }
    return remove.call(this, type, listener, options);
  };
}

const REQUIRED = ['outline', 'ghost', 'hover', 'clickSelect', 'contextMenu', 'pinLabels', 'moduleLabels', 'textLabels', 'minimap',
  'lod.screen-size', 'lod.via-size', 'sectionRuler', 'offscreenArrows', 'depthShading', 'section', 'sectionGhost', 'sectionCap', 'explode', 'bookmarks', 'edges', 'quality', 'viaLod', 'motionPreview'];
const ADOPTED = { outline: 'outlineToggle', hover: 'hoverInfoToggle', clickSelect: 'clickSelectToggle', depthShading: 'depthShadingToggle',
  moduleLabels: 'moduleLabelsToggle', edges: 'edgeDetail', quality: 'qualitySelect' };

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
  const base = `http://127.0.0.1:${ready.port}/public/index.html?example=hierarchy-demo`;
  const open = async (context, query = '') => {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}${query}`);
    await page.waitForFunction(() => window.__VL3D_STATE?.idleRender === true && window.__VL3D_APP_BOOTING === false, undefined, { timeout: 120000 });
    page.errors = errors;
    return page;
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(countListeners);
  const page = await open(context);
  const options = await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.list());
  const ids = options.map((option) => option.id);
  for (const id of REQUIRED) assert(ids.includes(id), `view option ${id} is registered`);
  for (const option of options) {
    assert(option.title && option.group && option.description, `${option.id} has title, group and description`);
    assert(['free', 'light', 'frame'].includes(option.cost), `${option.id} has a cost class`);
    assert(Object.hasOwn(option, 'default') && Object.hasOwn(option, 'value'), `${option.id} has value and default`);
  }
  // Panel: one row per option; the existing controls keep their ids inside their option's row.
  assert.equal(await page.locator('#viewOptionsList .view-option').count(), options.length);
  for (const [id, element] of Object.entries(ADOPTED)) {
    assert.equal(await page.locator(`#viewOptionsList .view-option[data-option="${id}"] #${element}`).count(), 1, `#${element} sits in the ${id} row`);
  }
  await page.locator('#appearanceToolbar > summary').click();
  await page.fill('#viewOptionsSearch', 'minimap');
  assert.equal(await page.locator('#viewOptionsList .view-option:visible').count(), 1, 'search filters the rows');
  await page.fill('#viewOptionsSearch', '');
  // Defaults: the enabled features own their hooks and keys.
  const defaults = await page.evaluate(() => ({ hooks: window.__VL3D_VIEW_OPTIONS.hooks(), listeners: window.__LISTENERS.total }));
  assert.deepEqual(defaults.hooks.scene, ['outline']);
  assert.deepEqual(defaults.hooks.overlay, ['minimap']);
  for (const key of ['KeyS', 'KeyM', 'KeyE', 'BracketLeft', 'BracketRight']) assert(defaults.hooks.keys.includes(key), `${key} is bound by default`);
  // A legacy control drives its option (and its old storage key).
  await page.locator('#outlineToggle').uncheck();
  assert.equal(await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.get('outline')), false);
  assert.equal(await page.evaluate(() => localStorage.getItem('vl3d.outline.v1')), 'off');
  assert.deepEqual(await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.hooks().scene), []);
  // All off: no hooks, no keys, fewer listeners, no minimap / section / explode / saved-views UI.
  const events = [];
  await page.exposeFunction('__recordOption', (event) => events.push(event));
  await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.subscribe((event) => window.__recordOption(event)));
  await page.click('[data-view-preset="off"]');
  const off = await page.evaluate(() => ({ hooks: window.__VL3D_VIEW_OPTIONS.hooks(), listeners: window.__LISTENERS.total,
    active: window.__VL3D_VIEW_OPTIONS.active(),
    hidden: ['minimap', 'sectionBtn', 'explodeBtn', 'bookmarksPanel'].map((id) => document.getElementById(id)?.hidden) }));
  assert.deepEqual(off.hooks, { pre: [], scene: [], overlay: [], prepare: [], keys: [] });
  assert.deepEqual(off.hidden, [true, true, true, true]);
  assert(off.listeners < defaults.listeners, `all off releases listeners (${off.listeners} < ${defaults.listeners})`);
  assert(!off.active.includes('hover') && !off.active.includes('minimap'), 'feature options are inactive');
  assert(events.some((event) => event.id === 'minimap' && event.value === false), 'view:option events are delivered');
  await page.keyboard.press('s');
  assert.equal(await page.evaluate(() => window.__VL3D_STATE.section.enabled), false, 'S does nothing with the section option off');
  // Back to defaults: same hooks and the same listener count as before (nothing leaks).
  await page.click('[data-view-preset="defaults"]');
  const back = await page.evaluate(() => ({ hooks: window.__VL3D_VIEW_OPTIONS.hooks(), listeners: window.__LISTENERS.total }));
  assert.deepEqual(back.hooks, defaults.hooks);
  assert.equal(back.listeners, defaults.listeners, 'off -> on restores exactly the default listeners');
  await page.keyboard.press('s');
  await page.waitForFunction(() => window.__VL3D_STATE.section.enabled === true);
  assert.deepEqual(page.errors, []);
  // Persistence: a changed value survives a reload (and suppresses the automatic low-resource preset).
  await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.set('ghost', false));
  const reloaded = await open(context);
  assert.equal(await reloaded.evaluate(() => window.__VL3D_VIEW_OPTIONS.get('ghost')), false);
  // URL override (not persisted).
  const viaUrl = await open(context, '&viewOptions=off,minimap=1');
  assert.deepEqual(await viaUrl.evaluate(() => window.__VL3D_VIEW_OPTIONS.hooks().overlay), ['minimap']);
  assert.equal(await viaUrl.evaluate(() => window.__VL3D_VIEW_OPTIONS.get('outline')), false);
  await context.close();
  // Low resource (forced; automation otherwise keeps the documented defaults): preset values and a one-time notice.
  const fresh = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const low = await open(fresh, '&lowResource=1');
  assert.deepEqual(await low.evaluate(() => ['outline', 'ghost', 'sectionGhost', 'moduleLabels', 'quality'].map((id) => window.__VL3D_VIEW_OPTIONS.get(id))),
    [false, false, 'off', 8, 'fast']);
  assert.equal(await low.locator('#viewOptionsNotice').isVisible(), true, 'the low-resource notice is shown');
  assert.equal(await low.locator('#viewOption-moduleLabels').inputValue(), '8', 'panel inputs show startup values');
  assert.equal(await low.locator('#viewOption-sectionGhost').inputValue(), 'off');
  const again = await open(fresh, '&lowResource=1');
  assert.equal(await again.locator('#viewOptionsNotice').isVisible(), false, 'the notice is shown once');
  assert.deepEqual([...low.errors, ...again.errors], []);
  await fresh.close();
  console.log(`View options browser passed: ${options.length} options, panel with ${Object.keys(ADOPTED).length} adopted controls, presets, `
    + `listeners ${defaults.listeners} (defaults) / ${off.listeners} (all off), persistence, URL override, low resource`);
} finally {
  await browser?.close();
  child.kill();
  rmSync(directory, { recursive: true, force: true });
}
