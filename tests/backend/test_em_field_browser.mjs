// Browser test of the built-in EM field extension in the real viewer: coil recognition, solve
// results, the three display modes, skin labels, click probes (geometry and slice), "Use selection",
// device metadata and the twin-coil far-field cancellation. Screenshots go to VL3D_EM_OUTPUT
// (default: a temporary directory that is removed).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-em-browser-'));
const outputDirectory = process.env.VL3D_EM_OUTPUT || join(directory, 'screenshots');
mkdirSync(outputDirectory, { recursive: true });
const dataDirectory = join(directory, 'data');
mkdirSync(dataDirectory);
const octagon = JSON.parse(readFileSync(join(root, 'examples/octagon-inductor.json'), 'utf8'));
writeFileSync(join(dataDirectory, 'octagon.json'), JSON.stringify(octagon));
writeFileSync(join(dataDirectory, 'twin.json'), readFileSync(join(root, 'examples/twin-coils.json')));
// The same inductor with device metadata: the spiral instance is declared an inductor.
const declared = { ...octagon, cell: 'OCT_DEV', deviceScopes: { 'OCT_IND/SPIRAL': { kind: 'inductor', master: { library: 'EXAMPLE_LIB', cell: 'SPIRAL', view: 'layout' } } } };
writeFileSync(join(dataDirectory, 'declared.json'), JSON.stringify(declared));
// Twin coils pulled 2 mm apart: two independent field blocks, nothing in between.
const twin = JSON.parse(readFileSync(join(root, 'examples/twin-coils.json'), 'utf8'));
const shift = (points) => points.map(([x, y]) => [x + 2000, y]);
const apart = { ...twin, cell: 'TWIN_APART',
  shapes: twin.shapes.map((shape) => (shape.hierPath.endsWith('/COIL_B') ? { ...shape, points: shift(shape.points), bbox: { min: [shape.bbox.min[0] + 2000, shape.bbox.min[1]], max: [shape.bbox.max[0] + 2000, shape.bbox.max[1]] } } : shape)),
  pins: twin.pins.map((pin) => (pin.hierPath.endsWith('/COIL_B') ? { ...pin, points: shift(pin.points), worldBBox: { min: [pin.worldBBox.min[0] + 2000, pin.worldBBox.min[1]], max: [pin.worldBBox.max[0] + 2000, pin.worldBBox.max[1]] } } : pin)),
  bbox: { min: twin.bbox.min, max: [twin.bbox.max[0] + 2000, twin.bbox.max[1]] } };
writeFileSync(join(dataDirectory, 'apart.json'), JSON.stringify(apart));
writeFileSync(join(dataDirectory, 'xfmr.json'), readFileSync(join(root, 'examples/stacked-transformer.json')));
writeFileSync(join(dataDirectory, 'nocoil.json'), readFileSync(join(root, 'examples/hierarchy-demo.json')));
writeFileSync(join(dataDirectory, 'circuit.json'), readFileSync(join(root, 'examples/coil-in-circuit.json')));
// The octagon with no classified layers (a raw import without a profile).
const rawName = (name) => `L${octagon.layers.findIndex((l) => l.name === name) + 30}_D0`;
writeFileSync(join(dataDirectory, 'raw.json'), JSON.stringify({ ...octagon, cell: 'RAW_IND',
  layers: octagon.layers.map(({ lowerLayer, upperLayer, connectivitySource, ...l }) => ({ ...l, name: rawName(l.name), kind: 'unknown', semantic: 'unknown' })),
  shapes: octagon.shapes.map((shape) => ({ ...shape, layer: rawName(shape.layer) })),
  pins: octagon.pins.map((pin) => ({ ...pin, layer: rawName(pin.layer) })) }));
const nocoilCell = JSON.parse(readFileSync(join(root, 'examples/hierarchy-demo.json'), 'utf8'));
writeFileSync(join(dataDirectory, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [
  { library: 'EXAMPLE_LIB', cell: 'OCT_IND', view: 'layout', path: 'data/octagon.json' },
  { library: 'EXAMPLE_LIB', cell: 'TWIN_COILS', view: 'layout', path: 'data/twin.json' },
  { library: 'EXAMPLE_LIB', cell: 'OCT_DEV', view: 'layout', path: 'data/declared.json' },
  { library: 'EXAMPLE_LIB', cell: 'TWIN_APART', view: 'layout', path: 'data/apart.json' },
  { library: 'EXAMPLE_LIB', cell: 'RF_DEMO', view: 'layout', path: 'data/xfmr.json' },
  { library: 'EXAMPLE_LIB', cell: 'RX_DEMO', view: 'layout', path: 'data/circuit.json' },
  { library: 'EXAMPLE_LIB', cell: 'RAW_IND', view: 'layout', path: 'data/raw.json' },
  { library: nocoilCell.library, cell: nocoilCell.cell, view: nocoilCell.view || 'layout', path: 'data/nocoil.json' },
] }));

const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', dataDirectory, '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '';
let browser;
child.stdout.on('data', (value) => { output += value; });
child.stderr.on('data', (value) => { output += value; });
const evidence = { screenshots: [] };

// Screen position of a layout point, through the viewer's camera (test-only inspection).
const SCREEN = `window.__emTest = {
  screen(x, y, zUm) {
    const p = window.VL3D.stack.toWorld(x, y, zUm).project(window.VL3D.camera.object());
    const rect = document.querySelector('#scene').getBoundingClientRect();
    return { x: rect.left + (p.x + 1) * rect.width / 2, y: rect.top + (1 - p.y) * rect.height / 2 };
  },
};`;

async function openLayout(page, cell, extra = '', library = 'EXAMPLE_LIB') {
  await page.goto(`${base}?library=${library}&cell=${cell}&view=layout&style=studio&theme=dark${extra}`);
  await page.waitForFunction((name) => window.__VL3D_STATE?.cell === name && window.__VL3D_STATE.idleRender, cell, { timeout: 120000 });
  await page.evaluate(() => window.VL3D.ready);
  await page.evaluate(SCREEN);
}

// The EM extension is lazy: wait until its mode is active and the first computation is done.
async function emIdle(page) {
  await page.waitForFunction(() => window.VL3D.modes.active() === 'em-field' && window.VL3D.extensions.get('em-field')?.session.activation, null, { timeout: 120000 });
  return page.evaluate(() => window.VL3D.extensions.get('em-field').idle());
}

// Everything the mode created, found by walking the scene and the DOM (test-only inspection).
async function emLeftovers(page) {
  return page.evaluate(() => {
    let scene = window.VL3D.camera.object();
    while (scene.parent) scene = scene.parent;
    let objects = 0;
    scene.traverse((node) => { if (/^em-/.test(node.name || '')) objects += 1; });
    const em = window.VL3D.extensions.get('em-field');
    return {
      objects, panels: document.querySelectorAll('details[data-mode="em-field"], .vl3d-dock[data-mode="em-field"]').length, labels: document.querySelectorAll('.vl3d-ext-label').length,
      legends: document.querySelectorAll('.vl3d-ext-legend').length, shapeLayer: window.VL3D.overlay.shapeLayer(),
      live: em ? em.session.live : null, modeListeners: em ? em.session.modeListeners.length : 0, renderers: em ? em.session.renderers.length : 0,
    };
  });
}

async function frame(page) {
  await page.evaluate(() => window.VL3D.requestRender());
  await page.waitForFunction(() => window.__VL3D_STATE.idleRender, null, { timeout: 120000 });
}

async function shot(page, name) {
  const path = join(outputDirectory, `${name}.png`);
  await page.screenshot({ path });
  evidence.screenshots.push(path);
  return readFileSync(path);
}

let base;
try {
  let ready;
  for (let attempt = 0; attempt < 400 && !ready; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) ready = JSON.parse(line.slice(11)); else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  assert(ready, output);
  base = `http://127.0.0.1:${ready.port}/public/`;
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome'].filter(Boolean).find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

  // ---- octagon inductor: lazy mode, Off by default, switched on from the Analysis menu ----------------------
  await openLayout(page, 'OCT_IND');
  const modes = await page.evaluate(() => window.VL3D.modes.list());
  const entry = modes.find((mode) => mode.id === 'em-field');
  assert.ok(entry && entry.available && !entry.active, JSON.stringify(modes));
  assert.equal(await page.evaluate(() => window.VL3D.modes.active()), null, 'Off after loading');
  assert.equal(await page.evaluate(() => window.VL3D.extensions.get('em-field')), undefined, 'the lazy extension is not even imported');
  assert.deepEqual(await emLeftovers(page), { objects: 0, panels: 0, labels: 0, legends: 0, shapeLayer: null, live: null, modeListeners: 0, renderers: 0 });
  const started = Date.now();
  await page.locator('#vl3dModeButton').click();
  await page.locator('.vl3d-modes-item[data-mode="em-field"]').click();
  let state = await emIdle(page);
  evidence.octagonComputeMs = Date.now() - started;
  assert.equal(await page.locator('details[data-mode="em-field"]').count(), 1, 'mode panel present');
  assert.ok((await page.locator('#vl3dModeButton').textContent()).includes('Skin depth'));
  assert.equal(state.recognized, true);
  assert.equal(state.coils.length, 1, 'one coil (the M1 guard ring is not one)');
  assert.deepEqual(state.coils[0].ports.sort(), ['P1', 'P2']);
  assert.equal(await page.locator('#emfExcitation [data-source]').getAttribute('data-source'), 'default');
  evidence.octagonRecognition = state.recognition;
  const passives = await page.evaluate(async () => (await window.VL3D.services.get('passives')).list());
  assert.equal(passives.length, 1);
  assert.deepEqual(passives[0].ports.map((p) => p.name).sort(), ['P1', 'P2']);
  assert.equal(await page.evaluate(async (i) => (await (await window.VL3D.services.get('passives')).containing(i))?.id, passives[0].shapeIndices[0]), passives[0].id);
  const summary = state.coils[0].summary;
  assert.ok(summary.inductanceH > 0.40e-9 && summary.inductanceH < 0.52e-9, `L ${summary.inductanceH}`);
  assert.ok(summary.resistanceOhm > 1.4 && summary.resistanceOhm < 1.65, `R_dc ${summary.resistanceOhm}`);
  assert.equal(state.volume.level, 'fine');
  assert.ok(state.labels >= 1, 'skin label placed');
  assert.ok(await page.locator('.vl3d-ext-label').filter({ hasText: 't/δ' }).count() >= 1, 'skin label visible in the DOM');
  assert.ok(await page.locator('.vl3d-ext-legend').count() >= 1, 'legend shown');
  evidence.octagon = { L_nH: summary.inductanceH * 1e9, R_ohm: summary.resistanceOhm, timings: state.timings };

  // ---- three display modes, one frame each ---------------------------------------------------------
  const images = {};
  for (const mode of ['shells', 'volume', 'slice']) {
    await page.evaluate((value) => window.VL3D.extensions.get('em-field').setSetting('mode', value), mode);
    await frame(page);
    images[mode] = await shot(page, `test-octagon-${mode}`);
  }
  assert.notDeepEqual(images.shells, images.volume);
  assert.notDeepEqual(images.volume, images.slice);

  // ---- click probe on geometry (pin P1 sits on the M6 spiral) ----------------------------------------
  await page.evaluate(() => window.VL3D.extensions.get('em-field').setSetting('mode', 'shells'));
  await frame(page);
  const pin = octagon.pins.find((entry) => entry.name === 'P1').worldBBox;
  const m6 = octagon.layers.find((layer) => layer.name === 'M6');
  const target = await page.evaluate(({ x, y, z }) => window.__emTest.screen(x, y, z),
    { x: (pin.min[0] + pin.max[0]) / 2, y: (pin.min[1] + pin.max[1]) / 2, z: m6.zTopUm });
  await page.mouse.click(target.x, target.y);
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field').state().probe, null, { timeout: 30000 });
  state = await page.evaluate(() => window.VL3D.extensions.get('em-field').state());
  assert.ok(state.probe.valueT > 1e-3 && state.probe.valueT < 1, `geometry probe ${state.probe.valueT} T`);
  assert.ok(await page.locator('.vl3d-ext-label').filter({ hasText: '|B| =' }).count() === 1, 'probe label shown');
  evidence.geometryProbe = state.probe;

  // ---- click probe on the slice plane (empty space above the coil centre) -----------------------------
  await page.evaluate(() => {
    const em = window.VL3D.extensions.get('em-field');
    em.setSetting('sliceAxis', 'z'); em.setSetting('slicePosition', 0.75); em.setSetting('mode', 'slice');
  });
  await frame(page);
  const sliceTarget = await page.evaluate(() => {
    const v = window.VL3D.extensions.get('em-field').session.volume.blocks[0].geometry;
    const y = v.origin[1] + 0.75 * v.span[1];
    const p = new window.VL3D.THREE.Vector3(v.origin[0] + 0.5 * v.span[0], y, v.origin[2] + 0.5 * v.span[2]).project(window.VL3D.camera.object());
    const rect = document.querySelector('#scene').getBoundingClientRect();
    return { x: rect.left + (p.x + 1) * rect.width / 2, y: rect.top + (1 - p.y) * rect.height / 2 };
  });
  const before = state.probe.text;
  await page.mouse.click(sliceTarget.x, sliceTarget.y);
  await page.waitForFunction((text) => window.VL3D.extensions.get('em-field').state().probe?.text !== text, before, { timeout: 30000 });
  state = await page.evaluate(() => window.VL3D.extensions.get('em-field').state());
  assert.ok(state.probe.at.zUm > m6.zTopUm && Number.isFinite(state.probe.valueT) && state.probe.valueT > 0, `slice probe above the stack: ${JSON.stringify(state.probe)}`);
  evidence.sliceProbe = state.probe;

  // ---- excitation: a file document, then a simulation-style document with 2 A ---------------------------------------
  {
    await page.locator('#vl3dExcitationButton').click();
    await page.locator('#vl3dExcitationFile').setInputFiles(join(root, 'examples/excitation-octagon.json'));
    await page.waitForFunction(() => document.querySelector('#emfExcitation [data-source]')?.getAttribute('data-source') === 'file', null, { timeout: 60000 });
    await page.evaluate(() => document.querySelector('#vl3dExcitationDialog')?.close());
    state = await emIdle(page);
    const before = state.volume.peakT;
    assert.equal(state.coils[0].currentA, 1);
    await page.evaluate(() => window.VL3D.excitation.set({ schema: 'vl3d.excitation.v1', source: 'simulation', label: 'tb · tt',
      terminals: [{ id: 'IN', pin: { name: 'P2' }, currentA: 2, phaseDeg: 0 }, { id: 'OUT', pin: { name: 'P1' }, currentA: -2 }] }, { source: 'simulation' }));
    await page.waitForFunction(() => document.querySelector('#emfExcitation [data-source]')?.getAttribute('data-source') === 'simulation');
    state = await emIdle(page);
    assert.equal(state.coils[0].currentA, 2);
    assert.ok(Math.abs(state.volume.peakT / before - 2) < 0.02, `peak ${state.volume.peakT} vs ${before}`);
    const drive = await page.evaluate(() => { const s = window.VL3D.extensions.get('em-field').session; const d = s.drive.get(s.coils[0].key); return [d.portA.name, d.portB.name]; });
    assert.deepEqual(drive, ['P2', 'P1'], 'the terminal with positive current is the input port');
    // A change in the panel goes back to the shared document as source "user".
    await page.evaluate(() => { const s = window.VL3D.extensions.get('em-field').session; s.setDrive(s.coils[0], { currentA: 0.5 }); });
    const doc = await page.evaluate(() => window.VL3D.excitation.get());
    assert.equal(doc.source, 'user');
    assert.deepEqual(doc.terminals.map((t) => t.currentA).sort(), [-0.5, 0.5]);
    evidence.excitation = { fileDefaultPeakT: before, simulationPeakT: state.volume.peakT, written: doc.terminals };
    await page.evaluate(() => window.VL3D.excitation.clear());
    await page.waitForFunction(() => document.querySelector('#emfExcitation [data-source]')?.getAttribute('data-source') === 'default');
  }

  // ---- recognised by name: the top cell "OCT_IND" (word "ind") ----------------------------------------------
  assert.deepEqual(state.modules.map((m) => [m.hierPath, m.source, m.matched]), [['', 'name', 'ind']]);
  assert.equal(passives[0].source, 'name');

  // ---- "Add passive from selection": the spiral module replaces the name match, persists, exports ---------
  await page.evaluate(() => window.VL3D.selection.selectInstance('OCT_IND/SPIRAL'));
  await page.evaluate(() => { const details = document.querySelector('details[data-mode="em-field"]'); if (details) details.open = true; });
  await page.locator('#emfUseSelection').scrollIntoViewIfNeeded();
  await page.locator('#emfUseSelection').click();
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field').state().modules.some((m) => m.source === 'user'));
  state = await emIdle(page);
  assert.deepEqual(state.modules.map((m) => [m.hierPath, m.source]), [['OCT_IND/SPIRAL', 'user']]);
  assert.equal(state.coils[0].source, 'user');
  assert.ok(state.coils[0].portsGuessed, 'one pin on the module: ports guessed');
  assert.ok(state.coils[0].summary?.resistanceOhm > 0, 'selection coil solved');
  evidence.selection = { ports: state.coils[0].ports, R_ohm: state.coils[0].summary.resistanceOhm };
  const exported = JSON.parse(await page.evaluate(() => window.VL3D.extensions.get('em-field').session.exportManual()));
  assert.equal(exported.schema, 'vl3d.em-passives.v1');
  assert.deepEqual(exported.items, [{ type: 'module', hierPath: 'OCT_IND/SPIRAL', kind: 'inductor' }]);
  const downloadList = page.waitForEvent('download');
  await page.locator('#emfExportList').click();
  assert.equal((await downloadList).suggestedFilename(), 'em-passives.json');
  // Reopening the same layout restores the manual list.
  await openLayout(page, 'OCT_IND', '&mode=em-field');
  state = await emIdle(page);
  assert.deepEqual(state.modules.map((m) => [m.hierPath, m.source]), [['OCT_IND/SPIRAL', 'user']], 'manual list kept per layout');
  // Removing it brings the name match back; importing the exported list restores it.
  await page.evaluate(() => { const s = window.VL3D.extensions.get('em-field').session; s.removePassive(s.coils[0]); });
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field').state().modules[0]?.source === 'name');
  state = await emIdle(page);
  assert.deepEqual(state.modules.map((m) => [m.hierPath, m.source]), [['', 'name']]);
  await page.evaluate((text) => window.VL3D.extensions.get('em-field').session.importManual(text), JSON.stringify(exported));
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field').state().modules[0]?.source === 'user');
  await page.evaluate(() => { const s = window.VL3D.extensions.get('em-field').session; s.saveManual([]); });
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field').state().modules[0]?.source === 'name');
  state = await emIdle(page);

  // ---- Off again: nothing of the mode is left ------------------------------------------------------------------------
  await page.locator('#vl3dModeButton').click();
  await page.locator('.vl3d-modes-item[data-mode=""]').click();
  await page.waitForFunction(() => window.VL3D.modes.active() === null);
  await frame(page);
  assert.deepEqual(await emLeftovers(page), { objects: 0, panels: 0, labels: 0, legends: 0, shapeLayer: null, live: null, modeListeners: 0, renderers: 0 });

  // ---- deep link ?mode=em-field; device metadata wins over the heuristic -----------------------------------------------
  await openLayout(page, 'OCT_DEV', '&mode=em-field');
  state = await emIdle(page);
  assert.equal(state.showField, true, 'deep link activates the mode');
  assert.equal(state.coils[0].source, 'device');
  assert.ok(state.coils[0].label.startsWith('OCT_IND/SPIRAL'));

  // ---- twin coils: in-phase versus anti-phase far field ------------------------------------------------------------
  await openLayout(page, 'TWIN_COILS', '&em=1');   // alias of ?mode=em-field
  state = await emIdle(page);
  assert.equal(state.coils.length, 2);
  const farField = async (phase) => page.evaluate(async (value) => {
    const em = window.VL3D.extensions.get('em-field');
    const { session } = em;
    const coils = [...session.coils].sort((a, b) => a.center[0] - b.center[0]);
    coils.forEach((entry) => { session.drive.get(entry.key).enabled = true; });
    session.setDrive(coils[1], { phaseDeg: value });
    await em.idle();
    // Far field (physics check, outside the displayed region on purpose): exact |B| from the
    // solved current elements on a 400 um sphere around the pair. The display probe returns
    // nothing there, which is asserted too.
    const core = await import(new URL('src/analysis/em-core.js', location.href.split('?')[0]).href);
    const block = session.volume.blocks[0];
    const cx = (coils[0].center[0] + coils[1].center[0]) / 2;
    const cy = (coils[0].center[1] + coils[1].center[1]) / 2;
    const outside = session.fieldAtPoint(cx, cy + 400, 5.6);
    let sum = 0;
    for (let i = 0; i < 12; i += 1) for (let j = 1; j < 6; j += 1) {
      const theta = (Math.PI * j) / 6; const phi = (2 * Math.PI * i) / 12;
      const p = [cx + 400 * Math.sin(theta) * Math.cos(phi), cy + 400 * Math.sin(theta) * Math.sin(phi), 5.6 + 400 * Math.cos(theta)];
      const re = [0, 0, 0]; const im = [0, 0, 0];
      block.coils.forEach((coil, k) => {
        const d = session.drive.get(coil.key);
        const b = core.fieldAt(block.analyses[k].elements, ...p);
        const ph = (d.phaseDeg * Math.PI) / 180;
        for (let c = 0; c < 3; c += 1) { re[c] += d.currentA * Math.cos(ph) * b[c]; im[c] += d.currentA * Math.sin(ph) * b[c]; }
      });
      sum += Math.hypot(...re, ...im);
    }
    return { sum, outside, affected: em.state().affected };
  }, phase);
  const inPhase = await farField(0);
  const antiPhase = await farField(180);
  evidence.twin = { ratio: antiPhase.sum / inPhase.sum, inPhaseAffected: inPhase.affected, antiPhaseAffected: antiPhase.affected };
  assert.ok(antiPhase.sum < 0.5 * inPhase.sum, `far field anti/in ${antiPhase.sum / inPhase.sum}`);
  assert.equal(inPhase.outside, null, 'the probe shows nothing outside the coil region');

  // ---- keep-out check on the twin coils: list, locate, export ---------------------------------------------------------
  {
    const ko = await page.evaluate(async () => {
      const em = window.VL3D.extensions.get('em-field');
      em.setKeepOut({ kind: 'dB', value: 30, groupBy: 'module', ignoreCoilLeads: true });
      const result = em.keepOut();
      return { entries: result.entries.map((e) => ({ scope: e.scope, maxB: e.maxB, n: e.shapeCount, d: e.minDistanceUm, flags: e.flags })), thresholdT: result.thresholdT, csv: em.exportKeepOut('csv'), json: JSON.parse(em.exportKeepOut('json')) };
    });
    assert.ok(ko.entries.length >= 1 && ko.entries.every((e) => e.maxB >= ko.thresholdT), JSON.stringify(ko));
    assert.ok(ko.entries.some((e) => e.scope === 'TWIN_COILS/NEIGHBOURS'));
    assert.ok(ko.csv.includes('scope,kind,deviceKind,maxB_uT') && ko.json.schema === 'vl3d.em-keepout.v1');
    await page.evaluate(() => { const d = document.querySelector('details[data-mode="em-field"]'); if (d) d.open = true; });
    const rows = page.locator('#emfKeepOutList .emf-item');
    assert.equal(await rows.count(), ko.entries.length);
    await rows.first().locator('button').scrollIntoViewIfNeeded();
    await rows.first().locator('button').click();
    await page.waitForFunction(() => window.VL3D.overlay.shapeLayer()?.owner === 'em-field');
    assert.ok(await page.locator('.vl3d-ext-label').filter({ hasText: 'from the coil' }).count() === 1, 'locate label');
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#emfKeepOutCsv').click();
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), 'em-keepout.csv');
    evidence.keepOut = { entries: ko.entries, thresholdT: ko.thresholdT };
    await frame(page);
    await shot(page, 'test-twin-keepout');
  }

  // ---- distant coils: two field blocks, nothing drawn or probed in between ----------------------------------------------
  await openLayout(page, 'TWIN_APART', '&mode=em-field');
  state = await emIdle(page);
  assert.equal(state.coils.length, 2);
  assert.equal(state.volume.blocks.length, 2, 'isolated coils get separate field blocks');
  const between = await page.evaluate(() => {
    const em = window.VL3D.extensions.get('em-field');
    const blocks = em.state().volume.blocks;
    const gapX = (blocks[0].bbox.max[0] + blocks[1].bbox.min[0]) / 2;
    return { gapX, inGap: blocks.some((b) => b.bbox.min[0] <= gapX && gapX <= b.bbox.max[0]), value: em.session.fieldAtPoint(gapX, 0, 5.6) };
  });
  assert.equal(between.inGap, false);
  assert.equal(between.value, null, 'no field value outside the coil regions');
  evidence.apart = state.volume.blocks;

  // ---- unusual stack names + stacked transformer declared as 'xfmr' --------------------------------------------------------
  await openLayout(page, 'RF_DEMO', '&mode=em-field');
  state = await emIdle(page);
  assert.deepEqual(state.coils.map((c) => [c.source, c.ports.sort().join()]).sort(), [['device', 'P1,P2'], ['device', 'S1,S2']]);
  assert.equal(state.volume.blocks.length, 1, 'stacked windings share one block');
  const skin = await page.evaluate(() => window.VL3D.extensions.get('em-field').session.skinRows().map((r) => [r.name, r.sigmaSource]));
  assert.deepEqual(skin[0], ['TM2', 'material']);
  evidence.xfmr = { coils: state.coils.map((c) => ({ label: c.label, L: c.summary?.inductanceH, R: c.summary?.resistanceOhm })), skin };
  await frame(page);
  await shot(page, 'test-stacked-transformer');

  // ---- a layout without coils: skin table only, no field objects ---------------------------------------------------------
  await openLayout(page, nocoilCell.cell, '&mode=em-field', nocoilCell.library);
  state = await emIdle(page);
  assert.equal(state.recognized, true);
  assert.equal(state.coils.length, 0);
  assert.equal(state.volume, null);
  assert.equal(await page.evaluate(() => window.VL3D.extensions.get('em-field').session.renderers.length), 0, 'no 3D field objects');
  assert.equal(await page.locator('.vl3d-ext-legend').count(), 0);
  assert.ok((await page.locator('#emfNoPassive').textContent()).includes('No passive device found by name'));

  // ---- passives service with the mode off: containing() matches one hierarchy path, groups one module at most --------
  await openLayout(page, 'RX_DEMO');
  const service = await page.evaluate(async () => {
    const passives = await window.VL3D.services.get('passives');
    const { session } = window.VL3D.extensions.get('em-field');
    const data = window.VL3D.layout.viewData();
    const tank = data.shapes.findIndex((s) => s.hierPath === 'RX_DEMO/TANK0' && /^M6$/i.test(s.layer));
    const outside = data.shapes.findIndex((s) => !s.hierPath.startsWith('RX_DEMO/TANK0') && /^M\d$/i.test(s.layer));
    const out = {};
    out.miss = await passives.containing(outside);
    out.afterMiss = { jobs: session.moduleJobs.size, match: !!session.matchJob, recognition: session.recognition, scopes: !!session.scopeCache };
    const progress = [];
    const hit = await passives.containing(tank, { onProgress: (p) => progress.push(p.stage) });
    out.hit = hit && { id: hit.id, ports: hit.ports.map((q) => q.name).sort(), module: hit.module };
    out.afterHit = { jobs: session.moduleJobs.size, match: !!session.matchJob, recognized: window.VL3D.extensions.get('em-field').state().recognized };
    out.progress = [...new Set(progress)];
    const stopped = new AbortController(); stopped.abort();
    out.preAborted = await passives.list({ signal: stopped.signal }).then(() => 'resolved', (e) => e.name);
    const early = new AbortController();
    const pending = passives.list({ signal: early.signal });
    early.abort();
    out.aborted = await pending.then(() => 'resolved', (e) => e.name);
    const listProgress = [];
    const list = await passives.list({ onProgress: (p) => listProgress.push(p) });
    out.list = list.map((r) => r.id);
    out.listStages = [...new Set(listProgress.map((p) => p.stage))];
    out.lastFraction = listProgress.at(-1)?.fraction;
    out.again = (await passives.containing(tank))?.id;
    return out;
  });
  assert.equal(service.miss, null);
  assert.deepEqual(service.afterMiss, { jobs: 0, match: false, recognition: null, scopes: false }, 'a miss starts no recognition at all');
  assert.deepEqual(service.hit.ports, ['N', 'P', 'VDD'], 'ports, then the tap as an extra pin');
  assert.equal(service.hit.module, 'RX_DEMO/TANK0');
  assert.deepEqual(service.afterHit, { jobs: 1, match: false, recognized: false }, 'a hit groups its own module only');
  assert.ok(service.progress.includes('recognise'), JSON.stringify(service.progress));
  assert.equal(service.preAborted, 'AbortError');
  assert.equal(service.aborted, 'AbortError');
  assert.deepEqual(service.list, [service.hit.id], 'list() and containing() agree');
  assert.ok(service.listStages.includes('match'), JSON.stringify(service.listStages));
  assert.equal(service.lastFraction, 1);
  assert.equal(service.again, service.hit.id);
  evidence.passivesModeOff = service;

  // ---- a coil inside a circuit: windings from pins, shields and look-alike names left out; geometry guess on demand --
  await openLayout(page, 'RX_DEMO', '&mode=em-field');
  state = await emIdle(page);
  assert.deepEqual(state.modules.map((m) => [m.hierPath, m.matched]), [['RX_DEMO/TANK0', 'tank']]);
  assert.deepEqual(state.coils.map((c) => c.ports.sort().join()), ['N,P']);
  assert.equal(state.others.filter((o) => o.role === 'shield').length, 16);
  assert.ok(state.volume && state.volume.blocks.length === 1);
  const ko = await page.evaluate(() => window.VL3D.extensions.get('em-field').keepOut().entries.map((e) => [e.scope, e.flags]));
  assert.ok(!ko.some(([scope]) => scope === 'RX_DEMO/TANK0'), `module shields are left out of the keep-out list: ${JSON.stringify(ko)}`);
  await page.evaluate(() => { const d = document.querySelector('details[data-mode="em-field"]'); if (d) d.open = true; });
  await page.locator('#emfGuess').scrollIntoViewIfNeeded();
  await page.locator('#emfGuess').click();
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field').state().guesses !== null, null, { timeout: 60000 });
  evidence.circuit = { coils: state.coils.length, shields: state.others.length, keepOut: ko, guesses: await page.evaluate(() => window.VL3D.extensions.get('em-field').state().guesses) };
  await frame(page);
  await shot(page, 'test-coil-in-circuit');

  // ---- no classified metal layers: a clear hint instead of an empty panel ----------------------------------------------
  await openLayout(page, 'RAW_IND', '&mode=em-field');
  state = await emIdle(page);
  assert.equal(state.coils.length, 0);
  assert.ok((await page.locator('#emfNoMetal').textContent()).includes('No classified metal layers'));

  // ---- switched off: no overlay left ---------------------------------------------------------------------------------
  await page.evaluate(() => window.VL3D.extensions.get('em-field').setShowField(false));
  await page.waitForFunction(() => window.VL3D.modes.active() === null);
  await frame(page);
  assert.deepEqual(await emLeftovers(page), { objects: 0, panels: 0, labels: 0, legends: 0, shapeLayer: null, live: null, modeListeners: 0, renderers: 0 });

  assert.deepEqual(errors, [], 'no console errors');
  console.log(JSON.stringify({ ok: true, ...evidence }, null, 1));
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  rmSync(directory, { recursive: true, force: true });
}
