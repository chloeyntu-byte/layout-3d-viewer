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
writeFileSync(join(dataDirectory, 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [
  { library: 'EXAMPLE_LIB', cell: 'OCT_IND', view: 'layout', path: 'data/octagon.json' },
  { library: 'EXAMPLE_LIB', cell: 'TWIN_COILS', view: 'layout', path: 'data/twin.json' },
  { library: 'EXAMPLE_LIB', cell: 'OCT_DEV', view: 'layout', path: 'data/declared.json' },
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

async function openLayout(page, cell, extra = '') {
  await page.goto(`${base}?library=EXAMPLE_LIB&cell=${cell}&view=layout&style=studio&theme=dark${extra}`);
  await page.waitForFunction((name) => window.__VL3D_STATE?.cell === name && window.__VL3D_STATE.idleRender, cell, { timeout: 120000 });
  await page.evaluate(() => window.VL3D.ready);
  await page.evaluate(SCREEN);
  await page.waitForFunction(() => window.VL3D.extensions.get('em-field')?.state().coils.length >= 0);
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

  // ---- octagon inductor: off by default, recognition, solve ---------------------------------------
  await openLayout(page, 'OCT_IND');
  assert.deepEqual(await page.evaluate(() => window.VL3D.extensions.list().map((entry) => entry.id)).then((ids) => ids.includes('em-field')), true);
  let state = await page.evaluate(() => window.VL3D.extensions.get('em-field').state());
  assert.equal(state.showField, false, 'EM starts switched off');
  assert.equal(state.recognition, null, 'no recognition while EM is off');
  assert.equal(await page.evaluate(() => window.VL3D.extensions.get('em-field').session.recognitionMs), undefined);
  assert.equal(state.coils.length, 0, 'coils are looked for only when EM is switched on');
  assert.equal(await page.locator('#vl3d-ext-em-field-panel').count(), 1, 'panel present');
  const started = Date.now();
  state = await page.evaluate(async () => { const em = window.VL3D.extensions.get('em-field'); em.setShowField(true); return em.idle(); });
  evidence.octagonComputeMs = Date.now() - started;
  assert.equal(state.recognized, true);
  assert.equal(state.coils.length, 1, 'one coil (the M1 guard ring is not one)');
  assert.deepEqual(state.coils[0].ports.sort(), ['P1', 'P2']);
  evidence.octagonRecognition = state.recognition;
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
    const v = window.VL3D.extensions.get('em-field').session.volume.geometry;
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

  // ---- "Use selection": the spiral module alone becomes the coil -------------------------------------------
  await page.evaluate(() => window.VL3D.selection.selectInstance('OCT_IND/SPIRAL'));
  await page.evaluate(() => { const details = document.querySelector('#vl3d-ext-em-field-panel'); if (details) details.open = true; });
  await page.locator('#emfUseSelection').scrollIntoViewIfNeeded();
  await page.locator('#emfUseSelection').click();
  state = await page.evaluate(async () => window.VL3D.extensions.get('em-field').idle());
  assert.equal(state.coils[0].source, 'selection');
  assert.ok(state.coils[0].enabled && !state.coils.slice(1).some((entry) => entry.enabled), 'only the selection is driven');
  assert.ok(state.coils[0].summary?.resistanceOhm > 0, 'selection coil solved');
  evidence.selection = { ports: state.coils[0].ports, R_ohm: state.coils[0].summary.resistanceOhm };

  // ---- device metadata wins over the heuristic -----------------------------------------------------------------
  await openLayout(page, 'OCT_DEV');
  state = await page.evaluate(() => window.VL3D.extensions.get('em-field').idle());
  assert.equal(state.showField, true, 'the on/off state is remembered in this browser');
  assert.equal(state.coils[0].source, 'device');
  assert.ok(state.coils[0].label.startsWith('OCT_IND/SPIRAL'));

  // ---- twin coils: in-phase versus anti-phase far field ------------------------------------------------------------
  await openLayout(page, 'TWIN_COILS', '&em=1');
  state = await page.evaluate(() => window.VL3D.extensions.get('em-field').idle());
  assert.equal(state.coils.length, 2);
  const farField = async (phase) => page.evaluate(async (value) => {
    const em = window.VL3D.extensions.get('em-field');
    const { session } = em;
    const coils = [...session.coils].sort((a, b) => a.center[0] - b.center[0]);
    coils.forEach((entry) => { session.drive.get(entry.key).enabled = true; });
    session.setDrive(coils[1], { phaseDeg: value });
    await em.idle();
    // Far field: exact |B| on a 400 um sphere around the pair (about 3x the coil spacing).
    const cx = (coils[0].center[0] + coils[1].center[0]) / 2;
    const cy = (coils[0].center[1] + coils[1].center[1]) / 2;
    let sum = 0;
    for (let i = 0; i < 12; i += 1) for (let j = 1; j < 6; j += 1) {
      const theta = (Math.PI * j) / 6; const phi = (2 * Math.PI * i) / 12;
      sum += session.fieldAtPoint(cx + 400 * Math.sin(theta) * Math.cos(phi), cy + 400 * Math.sin(theta) * Math.sin(phi), 5.6 + 400 * Math.cos(theta));
    }
    return { sum, affected: em.state().affected };
  }, phase);
  const inPhase = await farField(0);
  const antiPhase = await farField(180);
  evidence.twin = { ratio: antiPhase.sum / inPhase.sum, inPhaseAffected: inPhase.affected, antiPhaseAffected: antiPhase.affected };
  assert.ok(antiPhase.sum < 0.5 * inPhase.sum, `far field anti/in ${antiPhase.sum / inPhase.sum}`);

  // ---- switched off: no overlay left ---------------------------------------------------------------------------------
  await page.evaluate(() => window.VL3D.extensions.get('em-field').setShowField(false));
  await frame(page);
  state = await page.evaluate(() => window.VL3D.extensions.get('em-field').state());
  assert.equal(state.showField, false);
  assert.equal(await page.evaluate(() => window.VL3D.extensions.get('em-field').session.live), null, 'no pick/motion listeners while off');
  assert.equal(await page.locator('.vl3d-ext-legend').count(), 0);

  assert.deepEqual(errors, [], 'no console errors');
  console.log(JSON.stringify({ ok: true, ...evidence }, null, 1));
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  rmSync(directory, { recursive: true, force: true });
}
