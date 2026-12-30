// Browser test of the extension API with examples/extension-hello mounted: events, heat-map colouring
// in the record colour pass, legend, panel, labels, pick, toWorld against real mesh vertices, backend
// proxy, static deployment without /api/extensions, and the 100 000-shape shapeScalars timing.
// Screenshots go to VL3D_EXTENSION_OUTPUT (default: a temporary directory that is removed).
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-extension-browser-'));
const outputDirectory = process.env.VL3D_EXTENSION_OUTPUT || join(directory, 'screenshots');
mkdirSync(outputDirectory, { recursive: true });
const dataDirectory = join(directory, 'data');
mkdirSync(dataDirectory);
writeFileSync(join(dataDirectory, 'demo.json'), readFileSync(join(root, 'examples/hierarchy-demo.json')));

// Synthetic 100 000-rectangle layout (two metals, 500 nets) for the heat-map timing.
const STRESS_SHAPES = 100000;
const stress = {
  schemaVersion: 2, library: 'STRESS', cell: 'GRID', view: 'layout', units: 'um',
  bbox: { min: [0, 0], max: [1000, 400] }, instances: [], pins: [], connections: [],
  layers: [
    { name: 'M1', kind: 'metal', semantic: 'metal', routing: true, defaultVisible: true, metal: 1, zBottomUm: 0, zTopUm: 0.3, thickness: 0.3 },
    { name: 'M2', kind: 'metal', semantic: 'metal', routing: true, defaultVisible: true, metal: 2, zBottomUm: 0.6, zTopUm: 0.9, thickness: 0.3 },
  ],
  shapes: Array.from({ length: STRESS_SHAPES }, (_, index) => {
    const x = (index % 500) * 2;
    const y = Math.floor(index / 500) * 2;
    return { type: 'rect', layer: index % 2 ? 'M2' : 'M1', hierPath: 'GRID', net: `N${index % 500}`, bbox: { min: [x, y], max: [x + 1.5, y + 1.5] } };
  }),
};
writeFileSync(join(dataDirectory, 'stress.json'), JSON.stringify(stress));
writeFileSync(join(dataDirectory, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [
  { library: 'SYNTHETIC_DEMO', cell: 'DEMO', view: 'layout', path: 'data/demo.json' },
  { library: 'STRESS', cell: 'GRID', view: 'layout', path: 'data/stress.json' },
] }));

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', dataDirectory, '--state-dir', join(directory, 'state'), '--extension', join(root, 'examples/extension-hello'),
  '--extension', join(root, 'examples/extension-hello/lazy-mode')],
{ stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let evidenceModes = null;
let output = '';
let browser;
child.stdout.on('data', (value) => { output += value; });
child.stderr.on('data', (value) => { output += value; });

// Helpers evaluated in the page. They reach the scene only through an overlay group's parents, the way a
// test (never an extension) may inspect rendered meshes.
const PAGE_HELPERS = `
window.__extTest = {
  scene() { const group = window.VL3D.overlay.group('__probe'); let node = group; while (node.parent) node = node.parent; return node; },
  camera() { let camera = null; this.scene().traverse((node) => { if (node.isPerspectiveCamera) camera = node; }); return camera; },
  batchFor(shapeIndex) {
    let found = null;
    this.scene().traverse((node) => {
      if (found || !node.isInstancedMesh || !node.userData?.records) return;
      const position = node.userData.records.findIndex((record) => (record.shape || record.source)?.shapeIndex === shapeIndex);
      if (position >= 0) found = { mesh: node, position };
    });
    return found;
  },
  topCorner(shapeIndex) {
    const { mesh, position } = this.batchFor(shapeIndex);
    const THREE = window.VL3D.THREE;
    mesh.updateWorldMatrix(true, false);
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(position, matrix);
    return new THREE.Vector3(0.5, 0.5, 0.5).applyMatrix4(matrix).applyMatrix4(mesh.matrixWorld).toArray();
  },
  instanceColor(shapeIndex) {
    const { mesh, position } = this.batchFor(shapeIndex);
    return Array.from(mesh.instanceColor.array.slice(position * 3, position * 3 + 3));
  },
  screen(world) {
    const THREE = window.VL3D.THREE;
    const point = new THREE.Vector3(...world).project(this.camera());
    const rect = document.querySelector('#scene').getBoundingClientRect();
    return { x: rect.left + (point.x + 1) * rect.width / 2, y: rect.top + (1 - point.y) * rect.height / 2 };
  },
};`;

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
  const evidence = { screenshots: [] };
  const base = `http://127.0.0.1:${ready.port}/public/`;

  // ---- static deployment: no /api/extensions -> viewer and built-ins only ----------------------------
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/api/extensions', (route) => route.fulfill({ status: 404, body: 'not found' }));
    await page.goto(`${base}?library=SYNTHETIC_DEMO&cell=DEMO&view=layout`);
    await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'DEMO' && window.__VL3D_STATE.idleRender);
    await page.evaluate(() => window.VL3D.ready);
    assert.equal(await page.locator('[data-extension="extension-hello"]').count(), 0, 'no mounted extension without /api/extensions');
    assert.equal(await page.evaluate(() => window.VL3D.layout.info().cell), 'DEMO');
    assert.deepEqual(errors, []);
    await page.close();
  }

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  const modeModuleRequests = [];
  page.on('request', (request) => { if (request.url().includes('/ext/hello-mode/')) modeModuleRequests.push(request.url()); });
  await page.goto(`${base}?library=SYNTHETIC_DEMO&cell=DEMO&view=layout&style=studio&theme=dark`);
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'DEMO' && window.__VL3D_STATE.idleRender);
  await page.evaluate(() => window.VL3D.ready);
  await page.evaluate(PAGE_HELPERS);

  // ---- analysis modes: lazy declaration, switcher, dock, cleanup back to Off ---------------------------
  const cdp = await page.context().newCDPSession(page);
  const canvasListeners = async () => {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("#scene")' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    return listeners.map((entry) => entry.type).sort();
  };
  const listenersOff = await canvasListeners();
  assert.equal(await page.evaluate(() => window.VL3D.modes.active()), null, 'Off after load');
  assert.deepEqual(modeModuleRequests, [], 'a lazy extension is not imported before use');
  assert.ok(!(await page.evaluate(() => window.VL3D.extensions.list().map((entry) => entry.id))).includes('hello-mode'));
  const switcherButton = page.locator('#vl3dModeButton');
  assert.equal((await switcherButton.textContent()).trim(), 'Analysis: Off');
  await switcherButton.focus();
  await page.keyboard.press('Enter');
  await page.locator('#vl3dModeMenu').waitFor({ state: 'visible' });
  const menuItems = await page.locator('#vl3dModeMenu [role="menuitemradio"]').evaluateAll((items) => items.map((item) => [item.dataset.mode, item.getAttribute('aria-checked'), item.disabled]));
  assert.deepEqual(menuItems.slice(0, 1), [['', 'true', false]], 'Off first and checked');
  assert.ok(menuItems.some(([mode, , disabled]) => mode === 'hello-nets' && !disabled), JSON.stringify(menuItems));
  const viewportBefore = await page.evaluate(() => ({ height: document.querySelector('#viewport').clientHeight, width: document.querySelector('#viewport').clientWidth }));
  await page.locator('#vl3dModeMenu [data-mode="hello-nets"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.VL3D.modes.active() === 'hello-nets');
  assert.ok(modeModuleRequests.some((url) => url.endsWith('/ext/hello-mode/mode.js')), 'first activation imports the lazy module');
  assert.match(await switcherButton.textContent(), /^Hello analysis mode$/);
  const dock = page.locator('.vl3d-dock[data-mode="hello-nets"]');
  await dock.waitFor({ state: 'visible' });
  await page.waitForFunction((before) => document.querySelector('#viewport').clientHeight < before - 100, viewportBefore.height);
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  const docked = await page.evaluate(() => {
    const viewport = document.querySelector('#viewport');
    const camera = window.VL3D.camera.object();
    return { height: viewport.clientHeight, aspect: camera.aspect, expected: viewport.clientWidth / viewport.clientHeight,
      dockTop: document.querySelector('.vl3d-dock').getBoundingClientRect().top, viewportBottom: viewport.getBoundingClientRect().bottom,
      rows: document.querySelectorAll('.vl3d-dock .vl3d-kit-tr[data-key]').length };
  });
  assert.ok(Math.abs(docked.aspect - docked.expected) < 0.01, `renderer follows the smaller viewport (${docked.aspect} vs ${docked.expected})`);
  assert.ok(Math.abs(docked.dockTop - docked.viewportBottom) < 2, 'dock sits under the viewport');
  assert.ok(docked.rows > 0, 'dock table rendered');
  const handleBox = await page.locator('.vl3d-dock-handle').boundingBox();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y - 60, { steps: 4 });
  await page.mouse.up();
  await page.waitForFunction((height) => document.querySelector('#viewport').clientHeight < height - 40, docked.height);
  await page.locator('.vl3d-dock .vl3d-kit-tr[data-key]').first().click();
  await page.waitForFunction(() => window.VL3D.overlay.shapeLayer()?.owner === 'hello-mode');
  assert.equal(await page.locator('.vl3d-ext-legend[data-extension="hello-mode"]').count(), 1);
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  await pause(300);
  const modeShot = join(outputDirectory, 'mode-switcher-dock-studio-dark.png');
  await switcherButton.click();
  await page.locator('#vl3dModeMenu').waitFor({ state: 'visible' });
  await page.screenshot({ path: modeShot });
  await page.locator('#vl3dModeMenu [data-mode=""]').click();
  await page.waitForFunction(() => window.VL3D.modes.active() === null);
  await page.waitForFunction((before) => document.querySelector('#viewport').clientHeight === before, viewportBefore.height);
  assert.equal(await page.locator('.vl3d-dock').count(), 0, 'dock removed with the mode');
  assert.equal(await page.locator('details[data-mode="hello-nets"]').count(), 0, 'mode panel removed');
  assert.equal(await page.evaluate(() => window.VL3D.overlay.shapeLayer()), null, 'mode colours removed');
  assert.equal(await page.locator('.vl3d-ext-legend[data-extension="hello-mode"]').count(), 0, 'mode legend removed');
  assert.deepEqual(await canvasListeners(), listenersOff, 'Off again: no canvas listener left by the mode');
  const frameCost = await page.evaluate(() => {
    const before = window.__VL3D_STATE.renderSerial;
    return new Promise((done) => { window.VL3D.requestRender(); requestAnimationFrame(() => requestAnimationFrame(() => done({ rendered: window.__VL3D_STATE.renderSerial - before, renderMs: window.__VL3D_STATE.renderMs }))); });
  });
  // Excitation dialog: empty state, load a file, table, clear.
  await page.locator('#vl3dExcitationButton').click();
  const dialog = page.locator('#vl3dExcitationDialog');
  await dialog.waitFor({ state: 'visible' });
  assert.match(await dialog.locator('.vl3d-excitation-note').textContent(), /default/);
  await page.locator('#vl3dExcitationFile').setInputFiles(join(root, 'examples/excitation-octagon.json'));
  await page.waitForFunction(() => document.querySelectorAll('#vl3dExcitationDialog tr').length === 3);
  assert.equal(await page.evaluate(() => window.VL3D.excitation.get().terminals.length), 2);
  await page.locator('#vl3dExcitationFile').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{"schema":"vl3d.excitation.v1","terminals":[{"id":"A"}]}') });
  await page.waitForFunction(() => /E2025/.test(document.querySelector('.vl3d-excitation-message').textContent));
  assert.equal(await page.evaluate(() => window.VL3D.excitation.get().terminals.length), 2, 'a bad file keeps the previous document');
  await dialog.locator('button', { hasText: 'Clear' }).click();
  assert.equal(await page.evaluate(() => window.VL3D.excitation.get()), null);
  await dialog.locator('button', { hasText: 'Close' }).click();
  evidenceModes = { listenersOff, frameCost, viewportBefore, docked };
  // The mode's row click flew the camera; restore the default view for the checks below.
  await page.evaluate(() => { window.VL3D.selection.clear(); window.VL3D.camera.fit(); });
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  await pause(300);
  await page.evaluate(() => {
    window.__events = [];
    for (const type of ['selection:changed', 'pick', 'view:changed', 'layers:changed', 'camera:changed', 'layout:loaded', 'layout:cleared']) {
      window.VL3D.on(type, (payload) => window.__events.push({ type, payload: JSON.parse(JSON.stringify(payload)) }));
    }
  });
  const panel = page.locator('#vl3d-ext-extension-hello-hello');
  assert.equal(await panel.count(), 1, 'extension panel added');
  assert.equal(await panel.evaluate((element) => element.closest('.inspector-scroll') !== null && element.classList.contains('inspector-section')), true);

  // Heat map of the selected net through the viewer's record colour pass.
  const netKey = await page.evaluate(() => window.VL3D.layout.nets()[0].key);
  const netShapes = await page.evaluate((key) => window.VL3D.layout.shapes({ netKey: key }).map((shape) => shape.index), netKey);
  assert.ok(netShapes.length >= 2, `${netKey} has several shapes`);
  const before = await page.evaluate((index) => window.__extTest.instanceColor(index), netShapes[0]);
  await page.evaluate((key) => window.VL3D.selection.selectNet(key), netKey);
  await page.waitForFunction(() => window.VL3D.overlay.shapeLayer()?.owner === 'extension-hello');
  const selectionEvent = await page.evaluate(() => window.__events.filter((event) => event.type === 'selection:changed').at(-1));
  assert.ok(selectionEvent.payload.selection.netKeys.includes(netKey));
  assert.match(await panel.locator('.list-note').textContent(), /shapes coloured by area/);
  const after = await page.evaluate((index) => window.__extTest.instanceColor(index), netShapes[0]);
  assert.notDeepEqual(after, before, 'selected-net shapes take heat-map colours');
  const legend = page.locator('.vl3d-ext-legend[data-extension="extension-hello"]');
  assert.equal(await legend.isVisible(), true, 'legend shown');
  assert.match(await legend.textContent(), /Shape area \(um²\)/);
  // Every coloured instance equals a colormap entry (no selection tint on top of it).
  const lutCheck = await page.evaluate((indices) => {
    const lut = window.VL3D.overlay.colormap('viridis').lut;
    return indices.every((index) => {
      const [r, g, b] = window.__extTest.instanceColor(index);
      for (let entry = 0; entry < 256; entry += 1) {
        if (Math.abs(lut[entry * 3] - r) < 1e-6 && Math.abs(lut[entry * 3 + 1] - g) < 1e-6 && Math.abs(lut[entry * 3 + 2] - b) < 1e-6) return true;
      }
      return false;
    });
  }, netShapes);
  assert.equal(lutCheck, true, 'heat colours come straight from the colormap');

  // toWorld agrees with the rendered mesh, also after a Z-scale change.
  const checkCorner = async (label) => {
    const result = await page.evaluate((index) => {
      const shape = window.VL3D.layout.shapes({ indices: [index] })[0];
      const layer = window.VL3D.stack.layers().find((entry) => entry.name === shape.layer);
      return { mesh: window.__extTest.topCorner(index), api: window.VL3D.stack.toWorld(shape.bbox.max[0], shape.bbox.min[1], layer.zTopUm).toArray(), layer: shape.layer };
    }, netShapes[0]);
    result.mesh.forEach((value, axis) => assert.ok(Math.abs(value - result.api[axis]) < 1e-4, `${label}: toWorld corner ${result.api} != mesh vertex ${result.mesh}`));
    return result;
  };
  const cornerAtDefault = await checkCorner('default Z scale');
  await page.evaluate(() => {
    const slider = document.querySelector('#zScale');
    slider.value = String(Number(slider.max) || 3);
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => window.__events.some((event) => event.type === 'view:changed'));
  const cornerScaled = await checkCorner('maximum Z scale');
  assert.ok(cornerScaled.api[1] > cornerAtDefault.api[1], 'Z scale moves the face up');
  await page.evaluate(() => { const slider = document.querySelector('#zScale'); slider.value = '1'; slider.dispatchEvent(new Event('input')); slider.dispatchEvent(new Event('change')); });

  // Pick: click the projected top face of one coloured shape.
  const target = await page.evaluate((index) => {
    const shape = window.VL3D.layout.shapes({ indices: [index] })[0];
    const layer = window.VL3D.stack.layers().find((entry) => entry.name === shape.layer);
    const world = window.VL3D.stack.toWorld((shape.bbox.min[0] + shape.bbox.max[0]) / 2, (shape.bbox.min[1] + shape.bbox.max[1]) / 2, layer.zTopUm);
    return { ...window.__extTest.screen(world.toArray()), index };
  }, netShapes[0]);
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  await page.mouse.click(target.x, target.y);
  await page.waitForFunction(() => window.__events.some((event) => event.type === 'pick'));
  const pick = await page.evaluate(() => window.__events.find((event) => event.type === 'pick').payload);
  assert.equal(pick.button, 0);
  assert.equal(typeof pick.shapeIndex, 'number', `pick hit a shape: ${JSON.stringify(pick)}`);
  assert.ok(pick.point && Number.isFinite(pick.point.zUm), 'pick reports a layout point');

  // hover: payload over a shape, null once when leaving geometry.
  await page.evaluate(() => { window.__hover = []; window.__offHover = window.VL3D.on('hover', (payload) => window.__hover.push(payload)); });
  await page.mouse.move(target.x, target.y);
  await page.waitForFunction(() => window.__hover.some((entry) => entry && Number.isInteger(entry.shapeIndex)), undefined, { timeout: 10000 });
  const hovered = await page.evaluate(() => window.__hover.find((entry) => entry && Number.isInteger(entry.shapeIndex)));
  assert.equal(hovered.shapeIndex, pick.shapeIndex, 'hover reports the shape under the pointer');
  assert.ok(Number.isFinite(hovered.clientX) && hovered.button === null && hovered.pickMs < 50, JSON.stringify(hovered));
  const viewportBox = await page.locator('#viewport').boundingBox();
  await page.mouse.move(viewportBox.x + 6, viewportBox.y + 6);
  await page.waitForFunction(() => window.__hover.at(-1) === null, undefined, { timeout: 10000 });
  await page.evaluate(() => window.__offHover());

  // camera.ray through the clicked pixel meets the shape's top face inside its footprint; camera.object().
  const rayCheck = await page.evaluate(({ x, y, index }) => {
    const api = window.VL3D;
    const ray = api.camera.ray(x, y);
    const shape = api.layout.shapes({ indices: [index] })[0];
    const layer = api.stack.layers().find((entry) => entry.name === shape.layer);
    const faceY = api.stack.toWorld(0, 0, layer.zTopUm).y;
    const t = (faceY - ray.origin[1]) / ray.direction[1];
    const hit = api.stack.fromWorld([ray.origin[0] + ray.direction[0] * t, faceY, ray.origin[2] + ray.direction[2] * t]);
    const length = Math.hypot(...ray.direction);
    return { inside: hit.x >= shape.bbox.min[0] - 1e-3 && hit.x <= shape.bbox.max[0] + 1e-3 && hit.y >= shape.bbox.min[1] - 1e-3 && hit.y <= shape.bbox.max[1] + 1e-3,
      length, isCamera: api.camera.object()?.isPerspectiveCamera === true, overlayOrder: api.overlay.group('__probe').renderOrder };
  }, target);
  assert.equal(rayCheck.inside, true, 'camera.ray hits the shape under the pixel');
  assert.ok(Math.abs(rayCheck.length - 1) < 1e-6, 'ray direction is normalised');
  assert.equal(rayCheck.isCamera, true);
  assert.ok(rayCheck.overlayOrder > 0, 'overlay groups sort after the layout');

  // Pin label from the example's button and its selection action.
  await page.evaluate(() => window.VL3D.selection.selectPin({ name: 'IN', hierPath: 'DEMO' }));
  await page.waitForFunction(() => document.querySelector('[data-extension-action="extension-hello:label-pin"]'));
  await panel.locator('button', { hasText: 'Label selected pin' }).click();
  const label = page.locator('.vl3d-ext-label[data-extension="extension-hello"]');
  await label.waitFor({ state: 'visible' });
  assert.equal((await label.textContent()).trim(), 'IN · M2');
  const labelBox = async () => label.boundingBox();
  const pinPoint = await page.evaluate(() => window.__VL3D_PIN_SCREEN_POINTS().find((pin) => pin.terminal === 'IN'));
  const firstBox = await labelBox();
  assert.ok(Math.abs(firstBox.x + firstBox.width / 2 - pinPoint.x) < 12, `label centred over the pin (${firstBox.x + firstBox.width / 2} vs ${pinPoint.x})`);
  assert.ok(firstBox.y + firstBox.height < pinPoint.y + 4, `label sits above the pin (${JSON.stringify(firstBox)} vs ${JSON.stringify(pinPoint)})`);
  const cameraEventsBefore = await page.evaluate(() => window.__events.filter((event) => event.type === 'camera:changed').length);
  await page.evaluate(() => window.VL3D.camera.flyTo({ bbox: { min: [0, 0], max: [12, 10] } }, { animate: false }));
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  await pause(250);
  const movedBox = await labelBox();
  assert.notDeepEqual([Math.round(movedBox.x), Math.round(movedBox.y)], [Math.round(firstBox.x), Math.round(firstBox.y)], 'label follows the camera');
  assert.ok(await page.evaluate((count) => window.__events.filter((event) => event.type === 'camera:changed').length > count, cameraEventsBefore), 'camera:changed fired');

  // Multi-line label with a pixel offset, and camera:motion around an animated flight.
  await page.evaluate(() => {
    window.__labelA = window.VL3D.overlay.label('multi-a', { at: { x: 5, y: 5, zUm: 0.7 }, text: 'line one\nline two', anchor: 'center' });
    window.__labelB = window.VL3D.overlay.label('multi-b', { at: { x: 5, y: 5, zUm: 0.7 }, text: 'offset', anchor: 'center', offsetPx: [40, 25] });
  });
  await page.waitForFunction(() => ['multi-a', 'multi-b'].every((name) => document.querySelector(`.vl3d-ext-label[data-label="${name}"]`)?.style.transform));
  const multi = await page.evaluate(() => {
    const a = document.querySelector('.vl3d-ext-label[data-label="multi-a"]');
    const b = document.querySelector('.vl3d-ext-label[data-label="multi-b"]');
    const ra = a.getBoundingClientRect(); const rb = b.getBoundingClientRect();
    return { lines: a.querySelector('.vl3d-ext-label-text').getClientRects().length, height: ra.height, single: rb.height,
      dx: (rb.left + rb.width / 2) - (ra.left + ra.width / 2), dy: (rb.top + rb.height / 2) - (ra.top + ra.height / 2) };
  });
  assert.ok(multi.height > multi.single * 1.5, `multi-line label is taller (${multi.height} vs ${multi.single})`);
  assert.ok(Math.abs(multi.dx - 40) < 1.5 && Math.abs(multi.dy - 25) < 1.5, `offsetPx moves the label (${multi.dx}, ${multi.dy})`);
  await page.evaluate(() => { window.__labelA.remove(); window.__labelB.remove(); });
  await page.evaluate(() => { window.__motion = []; window.VL3D.on('camera:motion', (payload) => window.__motion.push(payload.moving)); });
  await page.evaluate(() => window.VL3D.camera.flyTo({ bbox: { min: [0, 0], max: [24, 14] } }, { animate: true }));
  await page.waitForFunction(() => window.__motion.length >= 2 && window.__motion.at(-1) === false, undefined, { timeout: 20000 });
  assert.deepEqual(await page.evaluate(() => window.__motion.slice(0, 2)), [true, false], 'camera:motion start/end');

  // Layer toggle, toolbar button, toast, backend proxy.
  await page.locator('#layerList .layer-row[data-layer="M1"] input').click();
  await page.waitForFunction(() => window.__events.some((event) => event.type === 'layers:changed'));
  assert.equal(await page.evaluate(() => window.VL3D.stack.layers().find((layer) => layer.name === 'M1').visible), false);
  await page.locator('#layerList .layer-row[data-layer="M1"] input').click();
  await page.evaluate(() => { window.__toolbar = 0; window.VL3D.ui.toolbarButton({ id: 'probe', label: 'Probe', toggle: true, onClick: (active) => { window.__toolbar = active ? 1 : 2; } }); });
  await page.locator('#vl3d-ext-global-probe').click();
  await page.waitForFunction(() => window.__toolbar === 1);
  assert.equal(await page.locator('#vl3d-ext-global-probe').getAttribute('aria-pressed'), 'true');
  await panel.locator('button', { hasText: 'Ping backend' }).click();
  await page.locator('.vl3d-ext-toast', { hasText: 'Backend replied for DEMO via /api/ext/extension-hello' }).waitFor();
  assert.equal(await page.evaluate(() => window.VL3D.layout.sourcePath()), join(dataDirectory, 'demo.json'));
  const theme = await page.evaluate(() => window.VL3D.ui.theme());
  assert.deepEqual([theme.name, theme.style], ['dark', 'studio']);
  assert.ok(theme.css.accent && theme.css.text && theme.css.panel && theme.css.border);

  // Screenshots: Studio dark (current) and Metal dark, both with the heat map, legend and pin label.
  await page.evaluate((key) => window.VL3D.selection.selectNet(key), netKey);
  await page.evaluate((index) => {
    const shape = window.VL3D.layout.shapes({ indices: [index] })[0];
    const layer = window.VL3D.stack.layers().find((entry) => entry.name === shape.layer);
    window.VL3D.overlay.label('net', { at: { x: (shape.bbox.min[0] + shape.bbox.max[0]) / 2, y: (shape.bbox.min[1] + shape.bbox.max[1]) / 2, zUm: layer.zTopUm }, text: 'heat map · shape area', kind: 'info' });
  }, netShapes.at(-1));
  await page.evaluate(() => window.VL3D.camera.fit());
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  await pause(400);
  const studio = join(outputDirectory, 'extension-hello-studio-dark.png');
  await page.screenshot({ path: studio });
  evidence.screenshots.push(studio);
  await page.locator('button[data-render-style="metal"]').click();
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender && document.body.dataset.vl3dStyle === 'metal');
  assert.ok(await page.evaluate(() => window.__events.some((event) => event.type === 'view:changed' && event.payload.style === 'metal')));
  await pause(400);
  const metal = join(outputDirectory, 'extension-hello-metal-dark.png');
  await page.screenshot({ path: metal });
  evidence.screenshots.push(metal);
  await page.locator('#appearanceToolbar > summary').click();
  await page.locator('#themeSelect').selectOption('light');
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender && window.__VL3D_STATE.theme === 'light');
  await pause(400);
  const metalLight = join(outputDirectory, 'extension-hello-metal-light.png');
  await page.screenshot({ path: metalLight });
  evidence.screenshots.push(metalLight);

  // Deep link: ?mode= with a prefixed parameter activates the lazy mode after the layout loads.
  {
    const deep = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    await deep.goto(`${base}?library=SYNTHETIC_DEMO&cell=DEMO&view=layout&mode=hello-nets&hello-nets.sort=area`);
    await deep.waitForFunction(() => window.VL3D?.modes?.active() === 'hello-nets', undefined, { timeout: 60000 });
    await deep.locator('.vl3d-dock[data-mode="hello-nets"]').waitFor({ state: 'visible' });
    await deep.close();
  }

  // 100 000-shape timing on a fresh page with the synthetic grid.
  await page.goto(`${base}?library=STRESS&cell=GRID&view=layout&style=studio`);
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'GRID' && window.__VL3D_STATE.idleRender, undefined, { timeout: 180000 });
  await page.evaluate(() => window.VL3D.ready);
  const timing = await page.evaluate((count) => {
    const indices = new Uint32Array(count);
    const values = new Float32Array(count);
    for (let index = 0; index < count; index += 1) { indices[index] = index; values[index] = 1 + (index % 977); }
    const runs = [];
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      window.VL3D.overlay.shapeScalars('timing', { indices, values }, { colormap: run % 2 ? 'turbo' : 'viridis', log: run === 2, legend: { title: 'Synthetic', unit: 'a.u.' } });
      runs.push(performance.now() - started);
    }
    const clearStarted = performance.now();
    window.VL3D.overlay.clearShapes('timing');
    const clearMs = performance.now() - clearStarted;
    return { runs, clearMs, colorMs: window.__VL3D_STATE.colorMs, shapes: window.VL3D.layout.info().shapeCount };
  }, STRESS_SHAPES);
  assert.equal(timing.shapes, STRESS_SHAPES);
  evidence.shapeScalars100k = timing;
  await page.evaluate((count) => {
    const indices = new Uint32Array(count); const values = new Float32Array(count);
    for (let index = 0; index < count; index += 1) { indices[index] = index; values[index] = (index % 500) + 1; }
    window.VL3D.overlay.shapeScalars('timing', { indices, values }, { colormap: 'turbo', legend: { title: 'Net number', unit: '' } });
  }, STRESS_SHAPES);
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender);
  await pause(400);
  const stressShot = join(outputDirectory, 'extension-100k-heatmap-studio.png');
  await page.screenshot({ path: stressShot });
  evidence.screenshots.push(stressShot);
  assert.deepEqual(errors.filter((text) => !/GPU stall|GL Driver/.test(text)), [], 'no page errors');
  evidence.screenshots.push(join(outputDirectory, 'mode-switcher-dock-studio-dark.png'));
  console.log(JSON.stringify({ ok: true, ...evidence, modes: evidenceModes }, null, 2));
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  if (!process.env.VL3D_EXTENSION_OUTPUT) rmSync(directory, { recursive: true, force: true });
  else rmSync(dataDirectory, { recursive: true, force: true });
}
