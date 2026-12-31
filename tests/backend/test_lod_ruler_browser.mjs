// Browser regression of two view options:
//  * lod.screen-size: merged geometry for software rendering shows the same picture, follows colours,
//    layer visibility and the motion preview, and leaves nothing behind when it is turned off;
//  * sectionRuler: layer column, physical widths on the cut face, the Measure tool, clean removal.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-lod-ruler-'));
const shots = process.env.VL3D_UX_OUTPUT || join(directory, 'screenshots');
mkdirSync(shots, { recursive: true });
mkdirSync(join(directory, 'data'));
writeFileSync(join(directory, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [] }));
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '', browser;
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });

// A synthetic stack with known numbers: M1 fingers 0.4 wide every 1.0, M2 plate, V1 cuts, heights given.
const fingers = 12, length = 10;
const shapes = [];
for (let i = 0; i < fingers; i += 1) {
  shapes.push({ type: 'rect', layer: 'M1', net: i % 2 ? 'A' : 'B', bbox: { min: [i, 0], max: [i + 0.4, length] } });
  for (let j = 0; j < 20; j += 1) shapes.push({ type: 'rect', layer: 'V1', net: i % 2 ? 'A' : 'B', bbox: { min: [i + 0.1, j * 0.5 + 0.1], max: [i + 0.3, j * 0.5 + 0.3] } });
}
shapes.push({ type: 'rect', layer: 'M2', net: 'A', bbox: { min: [0, 0], max: [5, length] } });
const layout = { schemaVersion: 2, library: 'SYNTH', cell: 'RULER', view: 'layout', units: 'um', technology: { profile: 'synthetic' },
  layers: [
    { name: 'M1', kind: 'metal', semantic: 'metal', routing: true, metal: 1, stackIndex: 1, zBottomUm: 0.5, zTopUm: 0.7, thickness: 0.2, thicknessSource: 'layer-map', approximate: false, conductivitySPerM: 5.8e7 },
    { name: 'V1', kind: 'via', semantic: 'via', routing: true, stackIndex: 2, zBottomUm: 0.7, zTopUm: 1.2, thickness: 0.5, lowerLayer: 'M1', upperLayer: 'M2', thicknessSource: 'layer-map', approximate: false },
    { name: 'M2', kind: 'metal', semantic: 'metal', routing: true, metal: 2, stackIndex: 3, zBottomUm: 1.2, zTopUm: 1.7, thickness: 0.5, thicknessSource: 'layer-map', approximate: false },
  ],
  shapes, instances: [], pins: [], connections: [], bbox: { min: [0, 0], max: [fingers, length] } };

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
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${ready.port}/public/index.html?viewOptions=lod.screen-size=off,quality=fast`);
  await page.waitForFunction(() => window.__VL3D_APP_BOOTING === false, undefined, { timeout: 120000 });
  await page.locator('#fileInput').setInputFiles({ name: 'ruler.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(layout)) });
  const idle = async () => { await pause(120); await page.waitForFunction(() => window.__VL3D_STATE?.idleRender && !window.__VL3D_STATE.fastMode, undefined, { timeout: 120000 }); };
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'RULER', undefined, { timeout: 120000 });
  await idle();
  assert.equal(await page.locator('#technologyNotice').isHidden(), true, 'a fully specified conductor stack shows no approximate-stack notice');
  const option = async (id, value) => { await page.evaluate(([key, next]) => window.__VL3D_VIEW_OPTIONS.set(key, next), [id, value]); await idle(); };
  await page.addStyleTag({ content: '.vl3d-tasks { visibility: hidden; }' }); // it comes and goes by the clock
  const picture = async () => (await page.locator('#scene').screenshot()).toString('base64');
  const different = (first, second) => page.evaluate(async ([a, b]) => {
    const read = async (data) => { const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: 'image/png' })); const canvas = new OffscreenCanvas(image.width, image.height); const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return context.getImageData(0, 0, image.width, image.height).data; };
    const [x, y] = [await read(a), await read(b)]; let count = 0;
    for (let i = 0; i < x.length; i += 4) if (Math.max(Math.abs(x[i] - y[i]), Math.abs(x[i + 1] - y[i + 1]), Math.abs(x[i + 2] - y[i + 2])) > 16) count += 1;
    return count / (x.length / 4);
  }, [first, second]);
  const stats = () => page.evaluate(() => ({ triangles: window.__VL3D_STATE.triangles, drawCalls: window.__VL3D_STATE.drawCalls, hooks: window.__VL3D_VIEW_OPTIONS.hooks() }));

  // ---- software geometry ----
  const plainStats = await stats(), plain = await picture();
  assert.deepEqual(plainStats.hooks.pre, []);
  await option('lod.via-size', 0);
  await option('lod.screen-size', 'on');
  const lodStats = await stats();
  assert.deepEqual(lodStats.hooks.pre, ['lod.screen-size']);
  assert(lodStats.triangles <= plainStats.triangles * 0.6, `only camera-facing faces are drawn (${lodStats.triangles} of ${plainStats.triangles})`);
  assert(await different(plain, await picture()) < 0.001, 'same picture with merged geometry');
  await page.locator('#netList .net-row').first().click();
  await idle();
  const lodSelected = await picture();
  await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.set('lod.screen-size', 'off')); await idle();
  const plainSelected = await picture();
  assert(await different(plain, plainSelected) > 0.01, 'the selection changes the picture');
  assert(await different(plainSelected, lodSelected) < 0.002, 'selection colours, ghost and outline look the same');
  await option('lod.screen-size', 'on');
  await page.locator('#layerList .layer-row[data-layer="M2"] input').uncheck(); await idle();
  const lodHidden = await picture();
  await option('lod.screen-size', 'off');
  assert(await different(lodHidden, await picture()) < 0.002, 'hidden layers stay hidden');
  await page.locator('#layerList .layer-row[data-layer="M2"] input').check();
  await page.evaluate(() => document.activeElement?.blur()); // shortcuts are ignored while an input has focus
  await page.keyboard.press('Escape'); await idle();
  const after = await stats();
  assert.equal(after.triangles, plainStats.triangles); assert.equal(after.drawCalls, plainStats.drawCalls);
  assert(await different(plain, await picture()) < 0.0005, 'turning it off restores the original picture');
  assert.deepEqual(after.hooks.pre, []);

  // ---- section ruler ----
  await option('lod.screen-size', 'on');
  await page.evaluate(() => { window.VL3D.view.setSection({ enabled: true, angleDeg: 90, offset: 5.2 }); });
  await idle();
  await page.waitForSelector('#sectionRuler .ruler-label');
  const labels = () => page.locator('#sectionRuler .ruler-label').allInnerTexts();
  let faced = await labels();
  if (!faced.some((text) => text.startsWith('M1'))) { await page.evaluate(() => window.VL3D.view.setSection({ flip: true })); await idle(); faced = await labels(); }
  await page.screenshot({ path: join(shots, 'section-ruler.png') });
  const m1 = faced.find((text) => text.startsWith('M1')), m2 = faced.find((text) => text.startsWith('M2'));
  assert.match(m1, /t 0\.2 · z 0\.5–0\.7 · 86\.21 mΩ\/□/);
  assert.match(m2, /t 0\.5 · z 1\.2–1\.7$/);
  assert(faced.includes('5'), `M2 width 5 um is dimensioned: ${faced.join(' | ')}`);
  assert(faced.some((text) => /Z drawn 10×/.test(text)), 'the Z exaggeration is stated');
  // Zooming in shows the fine dimensions: fingers 0.4 wide, 0.6 apart.
  await page.evaluate(() => window.VL3D.camera.flyTo({ bbox: { min: [5.5, 5], max: [7, 5.4] } }, { animate: false })); await idle();
  const close = await labels();
  assert(close.includes('0.4') && close.includes('↔ 0.6'), `finger width and spacing: ${close.join(' | ')}`);
  await page.screenshot({ path: join(shots, 'section-ruler-close.png') });
  // Measure: from an M1 finger's lower-left to the next finger's top, snapped to the edges.
  assert.equal(await page.locator('#sectionMeasureBtn').isEnabled(), true);
  await page.evaluate(() => document.querySelector('#sectionMeasureBtn').click());
  const points = await page.evaluate(() => {
    const world = (x, z) => window.VL3D.stack.toWorld(x, 5.2, z);
    const camera = window.VL3D.camera.object(), box = document.querySelector('#scene').getBoundingClientRect();
    return [[6, 0.5], [7, 0.7]].map(([x, z]) => { const p = world(x, z); const v = camera.position.clone().set(p.x, p.y, p.z).project(camera); return [box.left + (v.x + 1) / 2 * box.width, box.top + (1 - v.y) / 2 * box.height]; });
  });
  for (const [x, y] of points) { await page.mouse.click(x + 2, y + 1); await idle(); }
  const measured = (await labels()).find((text) => /µm\s+\(↔/.test(text));
  assert.match(measured || '', /1\.02 µm\s+\(↔ 1 · ↕ 0\.2\)/, measured);
  await page.screenshot({ path: join(shots, 'section-measure.png') });
  await page.keyboard.press('Escape'); await idle();
  assert.equal(await page.locator('#sectionMeasureBtn').getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => window.__VL3D_STATE.section.enabled), true, 'Escape ended only the tool');
  await option('sectionRuler', false);
  assert.equal(await page.locator('#sectionRuler').count(), 0);
  assert.equal((await stats()).hooks.overlay.includes('section-ruler'), false);
  await option('sectionRuler', true);
  assert.equal(await page.locator('#sectionRuler').count(), 1);
  await page.keyboard.press('s'); await idle();
  assert.equal(await page.locator('#sectionRuler').count(), 0, 'no cut, no ruler');
  assert.deepEqual(errors, []);
  console.log(`LOD and section ruler browser passed: triangles ${plainStats.triangles} -> ${lodStats.triangles}, ruler labels ${faced.length} (far) / ${close.length} (close), measured ${measured}`);
} finally {
  await browser?.close();
  child.kill();
  rmSync(directory, { recursive: true, force: true });
}
