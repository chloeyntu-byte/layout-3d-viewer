// Browser regression of the view option render.base-cache: a still frame put together from the stored
// layout and a fresh overlay pass shows what a full frame shows (except the smoothing of outlines), is
// given up in every state it cannot represent, and costs a fraction of a full frame.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-base-cache-'));
const shots = process.env.VL3D_UX_OUTPUT || join(directory, 'screenshots');
mkdirSync(shots, { recursive: true });
mkdirSync(join(directory, 'data'));
writeFileSync(join(directory, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [] }));
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0',
  '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state')], { stdio: ['ignore', 'pipe', 'pipe'] });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let output = '', browser;
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });


// A dense synthetic block: three metals of crossing strips, via arrays between them, octagonal pads.
const shapes = [];
const rect = (layer, net, x0, y0, x1, y1) => shapes.push({ type: 'rect', layer, net, bbox: { min: [x0, y0], max: [x1, y1] } });
const octagon = (layer, net, x, y, r) => { const points = Array.from({ length: 8 }, (_, i) => [x + r * Math.cos((i + 0.5) * Math.PI / 4), y + r * Math.sin((i + 0.5) * Math.PI / 4)]); shapes.push({ type: 'polygon', layer, net, points, bbox: { min: [x - r, y - r], max: [x + r, y + r] } }); };
for (let i = 0; i < 100; i += 1) {
  rect('M1', `x${i}`, 0, i, 100, i + 0.5);
  rect('M2', `y${i}`, i, 0, i + 0.5, 100);
  if (i % 4 === 0) rect('M3', i % 8 ? 'A' : 'B', 0, i + 0.2, 100, i + 2);
}
for (let i = 0; i < 100; i += 1) for (let j = 0; j < 100; j += 1) { rect('V1', `x${j}`, i + 0.1, j + 0.1, i + 0.4, j + 0.4); if (j % 2) rect('V1', `x${j}`, i + 0.6, j + 0.1, i + 0.9, j + 0.4); }
for (let i = 0; i < 10; i += 1) octagon('M3', 'PAD', 5 + i * 10, 95, 2.5);
const metal = (name, metalNumber, stackIndex, z0, z1) => ({ name, kind: 'metal', semantic: 'metal', routing: true, metal: metalNumber, stackIndex, zBottomUm: z0, zTopUm: z1, thickness: z1 - z0, thicknessSource: 'layer-map', approximate: false });
const layout = { schemaVersion: 2, library: 'SYNTH', cell: 'BLOCK', view: 'layout', units: 'um', technology: { profile: 'synthetic' },
  layers: [metal('M1', 1, 1, 0.5, 0.8), { name: 'V1', kind: 'via', semantic: 'via', routing: true, stackIndex: 2, zBottomUm: 0.8, zTopUm: 1.4, thickness: 0.6, lowerLayer: 'M1', upperLayer: 'M2', thicknessSource: 'layer-map', approximate: false },
    metal('M2', 2, 3, 1.4, 1.8), metal('M3', 3, 4, 2.6, 3.6)],
  shapes, instances: [], pins: [], connections: [], bbox: { min: [0, 0], max: [100, 100] } };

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
  await page.goto(`http://127.0.0.1:${ready.port}/public/index.html?viewOptions=render.base-cache=on,quality=fast,lod.screen-size=on,sectionGhost=off`);
  await page.waitForFunction(() => window.__VL3D_APP_BOOTING === false, undefined, { timeout: 120000 });
  await page.locator('#fileInput').setInputFiles({ name: 'block.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(layout)) });
  const idle = async () => { await pause(250); await page.waitForFunction(() => window.__VL3D_STATE?.idleRender && !window.__VL3D_STATE.fastMode && !window.__VL3D_STATE.layerAdjusting, undefined, { timeout: 180000 }); };
  await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'BLOCK', undefined, { timeout: 120000 });
  await idle();
  await page.evaluate(async () => {
    const { S: state } = await import(performance.getEntriesByType('resource').map((entry) => entry.name).find((name) => name.endsWith('/viewer/state.js')));
    Object.defineProperty(state, 'fullFrameMs', { get: () => 0, set() {} }); // on a slow computer a frame would wait for its row in the task area
    const gl = document.querySelector('#scene').getContext('webgl2');
    // Runs `change`, waits for the frame it asked for and for the rasteriser; optionally keeps the pixels.
    window.update = (change, keep) => new Promise((done) => {
      const started = performance.now(); change();
      requestAnimationFrame(() => {
        const width = keep ? gl.drawingBufferWidth : 1, height = keep ? gl.drawingBufferHeight : 1, pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        done({ ms: performance.now() - started, frame: window.__VL3D_PERF.frame, pixels, width, height });
      });
    });
    window.nets = (...names) => { const list = []; window.VL3D.layout.viewData().shapes.forEach((shape, index) => { if (names.includes(shape.net)) list.push(index); }); return list; };
    window.heat = (indices, phase, options = {}) => window.VL3D.overlay.shapeScalars('heat', { indices, values: indices.map((_, i) => 0.5 + 0.5 * Math.sin(i + phase)) }, { min: 0, max: 1, ...options });
    // Share of clearly different pixels, and how many of them are not at an outline of either picture.
    window.compare = (a, b) => {
      const level = (p, x, y, c) => p.pixels[(y * p.width + x) * 4 + c];
      const flat = (p, x, y) => { for (let c = 0; c < 3; c += 1) { let low = 255, high = 0; for (let j = -1; j <= 1; j += 1) for (let i = -1; i <= 1; i += 1) { const v = level(p, x + i, y + j, c); low = Math.min(low, v); high = Math.max(high, v); } if (high - low > 16) return false; } return true; };
      let different = 0, any = 0; const inside = [];
      for (let y = 1; y < a.height - 1; y += 1) for (let x = 1; x < a.width - 1; x += 1) {
        const d = Math.max(Math.abs(level(a, x, y, 0) - level(b, x, y, 0)), Math.abs(level(a, x, y, 1) - level(b, x, y, 1)), Math.abs(level(a, x, y, 2) - level(b, x, y, 2)));
        if (d) any += 1;
        if (d > 16) { different += 1; if (flat(a, x, y) && flat(b, x, y)) inside.push([x, a.height - y, [0, 1, 2].map((c) => level(a, x, y, c)), [0, 1, 2].map((c) => level(b, x, y, c))]); }
      }
      return { share: different / (a.width * a.height), inside: inside.length, where: inside.slice(0, 12), any };
    };
    window.cache = (value) => window.__VL3D_VIEW_OPTIONS.set('render.base-cache', value);
  });
  const view = (box) => page.evaluate((bbox) => window.VL3D.camera.flyTo({ bbox }, { animate: false }), box);
  // Recolours the focused shapes: the cached frame against the full frame of the same state.
  const check = async (label, { path = 'cached', limit = 0.03, pixels = true, stray = 0 } = {}) => {
    const result = await page.evaluate(async () => {
      const shown = window.nets('A', 'PAD', 'y40', 'x41');
      window.cache('on'); await window.update(() => window.heat(shown, 0));
      const second = await window.update(() => window.heat(shown, 1), true);
      window.cache('off'); await window.update(() => window.VL3D.requestRender());
      const full = await window.update(() => window.heat(shown, 1), true);
      window.cache('on'); await window.update(() => {});
      return { frame: second.frame, off: full.frame, ...window.compare(second, full) };
    });
    assert.equal(result.frame.path, path, `${label}: ${JSON.stringify(result.frame)}`);
    assert.equal(result.off, null);
    if (!pixels) return;
    if (path === 'direct') assert.equal(result.any, 0, `${label}: a direct frame is the full frame, bit for bit`);
    assert.ok(result.inside <= stray, `${label}: differences only at outlines (${JSON.stringify(result)})`);
    assert.ok(result.share < limit, `${label}: ${JSON.stringify(result)}`);
    console.log(`  ${label}: ${result.frame.path}${result.frame.reason ? ` (${result.frame.reason})` : ''}, ${(result.share * 100).toFixed(2)} % of the pixels at outlines`);
  };

  // ---- the same picture, state by state ----
  await view({ min: [30, 60], max: [70, 100] });
  await idle();
  await check('heat map');
  await page.evaluate(() => window.VL3D.camera.fit()); await idle();
  await check('whole layout');
  await view({ min: [30, 60], max: [70, 100] }); await idle();
  const set = async (selector, value) => { await page.evaluate(([id, next]) => { const input = document.querySelector(id); if (input.type === 'checkbox') input.checked = next; else input.value = next; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); }, [selector, value]); await idle(); };
  const option = async (id, value) => { await page.evaluate(([key, next]) => window.__VL3D_VIEW_OPTIONS.set(key, next), [id, value]); await idle(); };
  await option('lod.screen-size', 'off'); await check('instanced boxes'); await option('lod.screen-size', 'on');
  await option('edges', 'all'); await check('all edges', { limit: 0.05 }); await option('edges', 'none'); await check('no edges'); await option('edges', 'conductors');
  await page.evaluate(() => window.VL3D.view.setSection({ enabled: true, angleDeg: 0, offset: 50 })); await idle();
  await check('section plane');
  await option('sectionGhost', 'on'); await page.evaluate(() => window.VL3D.view.setSection({ ghost: true })); await idle();
  await check('section ghost', { path: 'direct' });
  await page.evaluate(() => window.VL3D.view.setSection({ enabled: false })); await idle(); await option('sectionGhost', 'off');
  await set('#alphaScale', '0.5'); await check('see-through layout', { path: 'direct' }); await set('#alphaScale', '1');
  // (Overlapping wireframes differ from frame to frame in a software renderer: only the path counts.)
  await set('#wireframeToggle', true); await check('wireframe', { path: 'direct', pixels: false }); await set('#wireframeToggle', false);
  await page.evaluate(() => window.VL3D.selection.selectNet(window.VL3D.layout.nets().find((net) => net.name === 'x60').key)); await idle();
  await check('selection with outline', { limit: 0.05, stray: 20 }); // faded shapes are only nearly the same
  await page.evaluate(() => window.VL3D.selection.clear()); await idle();
  await page.evaluate(() => window.VL3D.overlay.shapeOpacity('thin', { indices: window.nets('A', 'x60', 'y42'), opacity: 0.4 })); await idle();
  await check('translucent shapes', { limit: 0.04 });
  await page.evaluate(() => window.VL3D.overlay.clearShapes('thin')); await idle();
  await page.evaluate(() => window.VL3D.view.explode(1)); await idle(); await check('exploded'); await page.evaluate(() => window.VL3D.view.explode(0)); await idle();

  // ---- what ends the stored picture ----
  const camera = await page.evaluate(async () => {
    const frame = async (phase) => (await window.update(() => window.heat(window.nets('A'), phase))).frame;
    const list = [await frame(5), await frame(6)];
    list.push((await window.update(() => window.VL3D.camera.set({ position: window.VL3D.camera.get().position.map((v) => v * 1.05) }))).frame, await frame(7));
    return list.slice(1).map((entry) => entry.path);
  });
  assert.deepEqual(camera, ['cached', 'base', 'cached'], 'the frame of a camera change stores the new view');
  const layerOff = await page.evaluate(async () => { await window.update(() => window.heat(window.nets('A'), 1)); const row = document.querySelector('#layerList [data-layer="M2"] input'); const hidden = await window.update(() => { row.checked = false; row.dispatchEvent(new Event('change', { bubbles: true })); }); const shown = await window.update(() => { row.checked = true; row.dispatchEvent(new Event('change', { bubbles: true })); }); return [hidden.frame, shown.frame]; });
  for (const frame of layerOff) assert.deepEqual([frame.path, frame.reason], ['base', 'view changed']);
  const isolated = await page.evaluate(async () => (await window.update(() => window.VL3D.overlay.shapeOpacity('thin', { indices: window.nets('B'), opacity: 0.4 }))).frame);
  assert.equal(isolated.path, 'base', 'opacity is part of the stored picture');
  await page.evaluate(() => window.VL3D.overlay.clearShapes('thin')); await idle();
  for (const [width, height] of [[1280, 839], [1280, 860], [1280, 886], [1279, 877], [1100, 800]]) {
    await page.setViewportSize({ width, height }); await idle();
    await check(`window ${width} x ${height}`);
    await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.set('edges', 'none')); await idle();
    await check(`window ${width} x ${height}, no edges`); // no outline hides what happens where shapes overlap
    await page.evaluate(() => window.__VL3D_VIEW_OPTIONS.set('edges', 'conductors')); await idle();
  }
  const everything = await page.evaluate(async () => (await window.update(() => window.heat(window.VL3D.layout.viewData().shapes.map((_, i) => i), 1))).frame);
  assert.deepEqual([everything.path, everything.reason], ['direct', 'most shapes are styled']);
  await page.evaluate(() => window.VL3D.overlay.clearShapes('heat')); await idle();

  // ---- selecting, dimming, previewing: only the overlay pass, and what a redraw from scratch shows ----
  await view({ min: [30, 60], max: [70, 100] }); await idle();
  const steps = await page.evaluate(async () => {
    const { selection, overlay, view: tools, layout } = window.VL3D;
    const key = (name) => layout.nets().find((net) => net.name === name).key;
    // Asks for a full frame of the same state without changing it.
    const redraw = () => window.VL3D.camera.set(window.VL3D.camera.get());
    const list = [];
    const step = async (label, change) => {
      const quick = await window.update(change, true), full = await window.update(redraw, true);
      window.cache('off'); const plain = await window.update(() => window.VL3D.requestRender(), true);
      window.cache('on'); await window.update(() => {});
      let sum = 0; for (let i = 0; i < full.pixels.length; i += 1) sum += Math.abs(full.pixels[i] - plain.pixels[i]);
      list.push({ label, grey: /grey|other shapes/.test(label), path: quick.frame.path, meshes: quick.frame.meshes, redrawn: full.frame.path, again: window.compare(quick, full), plain: sum / full.pixels.length });
    };
    await step('select a net', () => selection.selectNet(key('A')));
    await step('select another', () => selection.selectNet(key('x60')));
    await step('two nets', () => selection.selectNets([key('A'), key('y42')]));
    await step('preview', () => tools.preview({ netKey: key('B') }));
    await step('preview off', () => tools.preview(null));
    await step('clear', () => selection.clear());
    await step('heat map', () => window.heat(window.nets('A'), 1));
    await step('dimmed', () => window.heat(window.nets('A'), 1, { dimOthers: true }));
    await step('dimmed grey', () => window.heat(window.nets('A'), 1, { dimOthers: { color: 0x808080, strength: 0.9 } }));
    await step('other shapes', () => window.heat(window.nets('B', 'y42'), 1, { dimOthers: { color: 0x808080, strength: 0.9 } }));
    await step('heat map off', () => overlay.clearShapes('heat'));
    return list;
  });
  for (const step of steps) {
    assert.deepEqual([step.path, step.redrawn], ['cached', 'base'], step.label);
    assert.equal(step.again.any, 0, `${step.label}: the same picture as drawn from scratch (${JSON.stringify(step.again)})`);
    // (Grey others: the stored picture fades to a neutral grey, the shaders to one tinted by the lights.)
    assert.ok(step.plain < (step.grey ? 12 : 6), `${step.label}: close to the picture without the option (mean ${step.plain.toFixed(2)} of 255)`);
    console.log(`  ${step.label}: ${step.path}, mean difference without the option ${step.plain.toFixed(2)} of 255`);
  }

  // ---- a net under other metal, drawn in front of it ----
  const through = await page.evaluate(async () => {
    const { overlay } = window.VL3D, indices = window.nets('x60');
    const pink = (frame) => { let count = 0; for (let i = 0; i < frame.pixels.length; i += 4) if (frame.pixels[i] > frame.pixels[i + 1] * 2 + 20 && frame.pixels[i + 2] > frame.pixels[i + 1] * 2 + 20) count += 1; return count; };
    const covered = await window.update(() => overlay.shapeColors('net', { indices, colors: indices.map(() => 0xff00ff) }), true);
    let focus;
    const front = await window.update(() => { focus = overlay.focus('net', { indices, xray: true, others: { color: 0x808080, dim: 0.85 } }); }, true);
    window.cache('off'); const plain = await window.update(() => window.VL3D.requestRender(), true); window.cache('on'); await window.update(() => {});
    const plainOnly = await window.update(() => overlay.clearShapes('net'), true); // the net keeps its layer colours and stays in front
    const back = await window.update(() => focus.update({ xray: false, others: null }), true);
    focus.remove(); await window.update(() => window.VL3D.requestRender());
    return { covered: pink(covered), front: pink(front), plain: pink(plain), paths: [front, plainOnly, back].map((frame) => frame.frame.path), styled: [front.frame.styled, plainOnly.frame.styled, back.frame.styled] };
  });
  assert.deepEqual(through.paths, ['cached', 'cached', 'cached']);
  assert.ok(through.front > through.covered * 2, `the covered net shows: ${JSON.stringify(through)}`);
  assert.ok(Math.abs(through.plain / through.front - 1) < 0.05, `also without the stored picture: ${JSON.stringify(through)}`);
  assert.ok(through.styled[1] > 0 && through.styled[2] === 0, 'a focus with xray needs no colouring of its own');
  console.log(`  net in front: ${through.covered} -> ${through.front} pixels of it visible`);

  // ---- points under metal stay hidden there while the net in front shows through it, unless asked otherwise ----
  const under = await page.evaluate(async () => {
    const { overlay } = window.VL3D, orange = (frame) => { let count = 0; for (let i = 0; i < frame.pixels.length; i += 4) if (frame.pixels[i] > 150 && frame.pixels[i + 1] > 60 && frame.pixels[i + 1] < frame.pixels[i] * 0.75 && frame.pixels[i + 2] < 60) count += 1; return count; };
    const { minX, minY, maxX, maxY } = window.VL3D.layout.info().bounds, positions = [], values = [];
    for (let i = 0; i < 900; i += 1) { positions.push(minX + (i % 30 + 0.5) * (maxX - minX) / 30, minY + (Math.floor(i / 30) + 0.5) * (maxY - minY) / 30, 0.05); values.push(1); }
    const cloud = overlay.points('under', { positions, values }, { sizePx: 6, colormap: ['#ff8800', '#ff8800'], min: 0, max: 1 });
    const alone = await window.update(() => window.VL3D.requestRender(), true);
    const focus = overlay.focus('net', { indices: window.nets('x60'), xray: true });
    const covered = await window.update(() => window.VL3D.requestRender(), true);
    const asked = await window.update(() => cloud.update({ xray: true }), true);
    window.cache('off'); const plainAsked = await window.update(() => window.VL3D.requestRender(), true); const plain = await window.update(() => cloud.update({ xray: false }), true);
    window.cache('on'); await window.update(() => {}); cloud.remove(); focus.remove(); await window.update(() => window.VL3D.requestRender());
    return { alone: orange(alone), covered: orange(covered), asked: orange(asked), plain: orange(plain), plainAsked: orange(plainAsked), path: covered.frame.path };
  });
  assert.equal(under.path, 'cached');
  assert.ok(under.covered <= under.alone * 1.02 && under.asked > under.covered * 1.2, `points and metal: ${JSON.stringify(under)}`);
  assert.ok(Math.abs(under.plain - under.covered) <= under.asked * 0.03 && Math.abs(under.plainAsked - under.asked) <= under.asked * 0.03, `also without the stored picture: ${JSON.stringify(under)}`);
  console.log(`  points under metal: ${under.alone} px alone, ${under.covered} beside a net in front, ${under.asked} when asked to show through`);

  // ---- declared focus and overlay objects ----
  const declared = await page.evaluate(async () => {
    const focus = window.VL3D.overlay.focus('net', { indices: window.nets('A', 'B') });
    const first = (await window.update(() => window.VL3D.requestRender())).frame;
    await window.update(() => window.heat(window.nets('A', 'B'), 1)); const coloured = (await window.update(() => window.VL3D.requestRender())).frame.triangles;
    window.VL3D.overlay.clearShapes('heat'); const idle = (await window.update(() => window.VL3D.requestRender())).frame;
    await window.update(() => window.heat(window.nets('A'), 1));
    const subset = (await window.update(() => window.heat(window.nets('B'), 2))).frame;
    focus.remove(); window.VL3D.overlay.clearShapes('heat'); await window.update(() => window.VL3D.requestRender());
    return { first, subset, meshes: [first.meshes, subset.meshes], triangles: [first.triangles, coloured, idle.triangles], kept: idle.meshes };
  });
  assert.equal(declared.first.path, 'cached'); assert.equal(declared.subset.path, 'cached', 'any part of the declared shapes');
  assert.equal(declared.meshes[0], declared.meshes[1], 'the declared shapes keep their meshes');
  assert.ok(declared.kept === declared.meshes[0] && declared.triangles[0] === declared.triangles[2] && declared.triangles[1] > declared.triangles[0], `kept ready, but not drawn before they are coloured: ${JSON.stringify(declared.triangles)}`);
  const cloud = await page.evaluate(async () => {
    const { THREE } = window.VL3D, group = window.VL3D.overlay.group('cloud');
    const points = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(Array.from({ length: 3000 }, (_, i) => [((i * 37) % 80) - 40, (i % 9) * 0.6, ((i * 61) % 80) - 40]).flat(), 3)),
      new THREE.PointsMaterial({ size: 4, sizeAttenuation: false, transparent: true, depthWrite: false, color: 0xff8800 }));
    group.add(points);
    await window.update(() => window.VL3D.requestRender());
    const cached = await window.update(() => { points.geometry.setDrawRange(0, 2000); window.VL3D.requestRender(); }, true);
    window.cache('off'); const full = await window.update(() => window.VL3D.requestRender(), true); window.cache('on');
    await window.update(() => {}); window.VL3D.overlay.remove('cloud'); await window.update(() => {});
    return { frame: cached.frame, ...window.compare(cached, full) };
  });
  assert.equal(cloud.frame.path, 'cached'); assert.equal(cloud.inside, 0); assert.ok(cloud.share < 0.01, JSON.stringify(cloud));

  // ---- cost, as a ratio on this machine ----
  await page.evaluate(() => window.VL3D.camera.fit()); await idle();
  const cost = await page.evaluate(async () => {
    const shown = window.nets('A', 'PAD'), middle = (list) => list.sort((a, b) => a - b)[list.length >> 1], cached = [], full = [];
    for (let round = 0; round < 5; round += 1) {
      window.cache('on'); await window.update(() => {}); await window.update(() => window.heat(shown, round));
      for (let i = 0; i < 2; i += 1) { const one = await window.update(() => window.heat(shown, round + 9 + i)); if (one.frame.path !== 'cached') throw new Error(JSON.stringify(one.frame)); cached.push(one.ms); }
      window.cache('off'); await window.update(() => {}); full.push((await window.update(() => window.heat(shown, round + 20))).ms);
    }
    window.cache('on'); window.VL3D.overlay.clearShapes('heat');
    return { cached: middle(cached), full: middle(full) };
  });
  console.log(`  recolouring ${(cost.full / cost.cached).toFixed(1)} times faster than a full frame`);
  assert.ok(cost.full > cost.cached * 3, JSON.stringify(cost));
  await option('render.base-cache', 'off');
  assert.equal(await page.evaluate(() => window.__VL3D_PERF.frame), null);
  assert.deepEqual(errors, []);
  console.log('base cache browser regression passed');
} finally {
  await browser?.close().catch(() => {});
  child.kill();
  rmSync(directory, { recursive: true, force: true });
}
