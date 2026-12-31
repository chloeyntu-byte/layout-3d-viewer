// Browser regression of a reload that is taken over in place (viewer/layout-update.js, scene-patch.js): after every
// kind of edit the scene is the one a full build of the same file gives, record by record; the parts of the picture
// that were drawn again are those of a full redraw; batches without a change, the camera, the selection and the dock
// of an active mode are the same objects as before; and layouts it does not cover go the long way.
import '../fixtures/own_config.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-in-place-'));
mkdirSync(join(directory, 'data'));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// ---- a synthetic layout: rows of cells with rectangles, polygons, a ring with a hole, a path and via arrays ----
const metal = (name, number, z0, z1) => ({ name, kind: 'metal', semantic: 'metal', routing: true, metal: number, stackIndex: number * 2, zBottomUm: z0, zTopUm: z1, thickness: z1 - z0, thicknessSource: 'layer-map', approximate: false });
const cut = { name: 'V1', kind: 'via', semantic: 'via', stackIndex: 3, lowerLayer: 'M1', upperLayer: 'M2', zBottomUm: 0.8, zTopUm: 1.4, thickness: 0.6, thicknessSource: 'layer-map', approximate: false };
const rect = (layer, net, hierPath, x0, y0, x1, y1) => ({ type: 'rect', layer, net, hierPath, bbox: { min: [x0, y0], max: [x1, y1] } });
const polygon = (layer, net, hierPath, points, more = {}) => {
  const xs = points.map((point) => point[0]), ys = points.map((point) => point[1]);
  return { type: 'polygon', layer, net, hierPath, points, bbox: { min: [Math.min(...xs), Math.min(...ys)], max: [Math.max(...xs), Math.max(...ys)] }, ...more };
};
const shapes = [], instances = [];
for (let row = 0; row < 12; row += 1) for (let column = 0; column < 12; column += 1) {
  const x = column * 20, y = row * 20, path = `TOP/I${row}_${column}`;
  instances.push({ name: `I${row}_${column}`, hierPath: path, master: { library: 'SYNTH', cell: 'UNIT', view: 'layout' }, bbox: { min: [x, y], max: [x + 16, y + 16] } });
  shapes.push(rect('M1', 'a', path, x, y, x + 16, y + 3), rect('M2', 'b', path, x + 2, y, x + 5, y + 16));
  shapes.push(polygon('M2', 'b', path, [[x + 6, y], [x + 16, y], [x + 16, y + 4], [x + 10, y + 4], [x + 10, y + 12], [x + 6, y + 12]]));
  for (let via = 0; via < 9; via += 1) { const vx = x + 2.2 + (via % 3), vy = y + 0.2 + Math.floor(via / 3); shapes.push(rect('V1', 'b', path, vx, vy, vx + 0.4, vy + 0.4)); }
}
shapes.push(polygon('M1', 'ring', 'TOP', [[-10, -10], [250, -10], [250, -4], [-4, -4], [-4, 250], [-10, 250]]));
shapes.push({ type: 'path', layer: 'M2', net: 'wire', hierPath: 'TOP', width: 2, points: [[0, 245], [100, 245], [100, 238]], bbox: { min: [0, 238], max: [101, 246] } });
shapes.push(polygon('M3', 'cap', 'TOP', [[40, 40], [80, 40], [80, 80], [40, 80]], { holes: [[[50, 50], [70, 50], [70, 70], [50, 70]]] }));
const base = { schemaVersion: 2, library: 'SYNTH', cell: 'TOP', view: 'layout', units: 'um', technology: { profile: 'synthetic' }, layers: [metal('M1', 1, 0.5, 0.8), cut, metal('M2', 2, 1.4, 1.8), metal('M3', 3, 2.6, 3.6)],
  shapes, instances, pins: [{ terminal: 'P', net: 'a', layer: 'M1', hierPath: 'TOP/I0_0', bbox: { min: [0, 0], max: [2, 2] } }], connections: [], bbox: { min: [-10, -10], max: [250, 250] } };

const moved = (shape, dx) => ({ ...shape, bbox: { min: [shape.bbox.min[0] + dx, shape.bbox.min[1]], max: [shape.bbox.max[0] + dx, shape.bbox.max[1]] }, ...(shape.points ? { points: shape.points.map(([x, y]) => [x + dx, y]) } : {}) });
const find = (list, layer, type, path) => list.findIndex((shape) => shape.layer === layer && shape.type === type && shape.hierPath === path);
const change = (layout, edit) => { const list = layout.shapes.slice(); const more = edit(list) || {}; return { ...layout, shapes: list, ...more }; };
const steps = [];
const step = (name, edit) => steps.push([name, change(steps.length ? steps.at(-1)[1] : base, edit)]);
step('one wire wider', (list) => { const at = find(list, 'M1', 'rect', 'TOP/I5_5'); list[at] = rect('M1', 'a', 'TOP/I5_5', 100, 100, 116, 105); });
step('a new wire in the middle of the file', (list) => { list.splice(200, 0, rect('M2', 'wire', 'TOP', 101, 100, 104, 238)); });
step('vias come and go', (list) => { list.splice(find(list, 'V1', 'rect', 'TOP/I3_3'), 2); list.push(rect('V1', 'b', 'TOP/I3_4', 90, 70, 90.4, 70.4), rect('V1', 'wire', 'TOP', 102, 200, 102.4, 200.4)); });
step('a polygon moves, one with a hole goes, one comes', (list) => { const at = find(list, 'M2', 'polygon', 'TOP/I7_2'); list[at] = moved(list[at], 1); list.splice(list.findIndex((shape) => shape.holes), 1); list.push(polygon('M1', 'odd', 'TOP', [[0, 252], [30, 252], [15, 249]])); });
step('a net gets another name', (list) => { const at = list.findIndex((shape) => shape.net === 'wire' && shape.type === 'path'); list[at] = { ...list[at], net: 'renamed' }; });
step('a module moves', (list) => {
  list.forEach((shape, index) => { if (shape.hierPath === 'TOP/I2_9') list[index] = moved(shape, 1.5); });
  return { instances: base.instances.map((instance) => (instance.hierPath === 'TOP/I2_9' ? { ...instance, bbox: { min: [181.5, 40], max: [197.5, 56] } } : instance)) };
});
step('the layout grows a little on one side', (list) => { list.push(rect('M2', 'wire', 'TOP', 240, 100, 260, 104)); return { bbox: { min: [-10, -10], max: [260, 250] } }; });
step('the first shape of a layer again, the pins differ', (list) => { list.unshift(rect('M3', 'cap', 'TOP', 120, 120, 140, 140)); return { pins: [...base.pins, { terminal: 'Q', net: 'b', layer: 'M2', hierPath: 'TOP/I0_0', bbox: { min: [2, 0], max: [5, 2] } }] }; });
step('nothing but the order', (list) => { const [first] = list.splice(300, 1); list.splice(900, 0, first); });

const file = join(directory, 'data', 'top.json');
const write = (layout) => { writeFileSync(`${file}.new`, JSON.stringify({ ...layout, shapes: layout.shapes.map((shape, id) => ({ id, ...shape })) })); renameSync(`${file}.new`, file); };
write(base);
writeFileSync(join(directory, 'data', 'manifest.json'), JSON.stringify({ schemaVersion: 2, cells: [{ library: 'SYNTH', cell: 'TOP', view: 'layout', path: 'data/top.json', shapeCount: shapes.length }] }));
const extension = join(directory, 'probe'); mkdirSync(extension);
writeFileSync(join(extension, 'vl3d-extension.json'), JSON.stringify({ id: 'probe', name: 'Probe', version: '1.0.0', apiVersion: 1, entry: 'index.js' }));
writeFileSync(join(extension, 'index.js'), `export function activate(api) {
  for (const id of ['slow', 'other']) api.modes.register({ id, title: id, async activate(ctx) {
    window.starts = (window.starts || 0) + 1;
    if (window.hold) await new Promise((done) => { window.release = done; });
    ctx.dock({ title: 'Table of ' + id, size: 240 }).append(id + ' ' + window.starts);
  } });
}`);

let output = '', browser;
const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--host', '127.0.0.1', '--port', '0', '--data-dir', join(directory, 'data'), '--state-dir', join(directory, 'state'), '--extension', extension], { stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });
try {
  let ready;
  for (let attempt = 0; attempt < 1200 && !ready; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) ready = JSON.parse(line.slice(11)); else if (child.exitCode !== null) throw new Error(output); else await pause(25);
  }
  assert(ready, output);
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome'].filter(Boolean)
    .find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const errors = [];
  const open = async (more = '') => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    page.setDefaultTimeout(120000);
    page.on('pageerror', (error) => errors.push(error.message)); page.on('console', (message) => { if (message.type() === 'warning' && /in place/.test(message.text())) errors.push(message.text()); });
    await page.goto(`http://127.0.0.1:${ready.port}/public/index.html?library=SYNTH&cell=TOP&view=layout&viewOptions=render.base-cache=on${more}`);
    await page.waitForFunction(() => window.__VL3D_STATE?.cell === 'TOP' && document.querySelector('#reloadStatus')?.hidden === false && window.__VL3D_STATE.idleRender && !window.__VL3D_STATE.fastMode);
    await page.evaluate(async () => {
      await window.VL3D.ready;
      const from = performance.getEntriesByType('resource').map((entry) => entry.name).find((name) => name.endsWith('/viewer/state.js')).slice(0, -'state.js'.length);
      const [{ S }, { requestRender }, { renderer }, loader] = await Promise.all(['state', 'render-loop', 'renderer', 'loader'].map((name) => import(`${from}${name}.js`)));
      const round = (value) => Math.round(value * 1e4) / 1e4;
      const text = (record) => [record.kind, record.layer, record.netKey, record.hierPath, record.partIndex ?? '', record.mergedCount ?? '', ...[...record.bbox.min, ...record.bbox.max].map(round)].join('|');
      const list = (value) => (Array.isArray(value) ? value : value ? [value] : []);
      Object.defineProperty(S, 'fullFrameMs', { get: () => 0, set() {} }); // on a slow computer a frame would wait for its row in the task area
      window.inside = { S, requestRender,
        // Everything the scene consists of, without its order: records with their place, box and colour, and all lists of them.
        scene() {
          const out = {};
          for (const name of ['surfaceBatches', 'polygonBatches', 'connectorBatches']) out[name] = S[name].flatMap((batch) => batch.records.map((record, slot) => {
            const at = batch.vertexStart ? batch.vertexStart[slot] : slot, edge = batch.edgeStart ? batch.edgeStart[slot] : slot;
            const place = batch.vertexStart ? batch.mesh.geometry.getAttribute('position').array.subarray(at * 3, (at + batch.vertexCount[slot]) * 3) : batch.mesh.instanceMatrix.array.subarray(slot * 16, slot * 16 + 16);
            return [record.batch === batch && record.slot === slot && !batch.disposed, text(record), ...[...place].map((value) => Math.round(value * 100)), ...[...batch.fill.array.subarray(at * 3, at * 3 + 3), ...batch.edge.array.subarray(edge * 3, edge * 3 + 3)].map(round), batch.flagArray[at]].join();
          })).sort();
          out.index = S.currentData.shapes.map((shape, index) => `${shape.shapeIndex === index} ${shape.netKey} ${list(S.shapeRecordIndex[index]).map(text)}`);
          for (const name of ['routingRecordsByPath', 'connectorRecordsByPath']) out[name] = [...S[name]].flatMap(([path, records]) => [...new Set(records)].map((record) => `${path} ${text(record)}`)).sort();
          for (const name of ['shapesByNet', 'shapesByScopeLayer']) out[name] = [...S.currentIndex[name]].map(([key, records]) => `${key} ${records.map((shape) => shape.shapeIndex)}`).sort();
          out.netRows = S.currentIndex.netRows.map((row) => JSON.stringify(row)); out.pins = S.currentIndex.pins.map((pin) => pin.terminal);
          out.objects = [S.edgeObjects.length, S.surfaceMaterials.size, S.edgeObjects.every((object) => object.parent), S.edgeObjects.filter((object) => object.visible).length];
          return out;
        },
        // The pixels on the canvas; with `anew` after the whole picture was drawn again.
        async pixels(anew) {
          const frame = (scope) => new Promise((done) => { requestRender(scope); requestAnimationFrame(() => {
            const gl = renderer.getContext(), pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
            gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels); done(pixels); }); });
          if (anew) await frame();
          return frame('overlay');
        },
        // The same layout built from nothing, as if it had been opened; the view stays.
        async rebuild() {
          const key = window.__VL3D_RELOAD.state().key, view = window.VL3D.camera.get();
          S.loadGeneration += 1; S.pendingLoadKey = key;
          await loader.activateLayout(JSON.parse(JSON.stringify(S.currentElectricalData)), S.currentSourceName, S.loadGeneration, performance.now(), { quiet: true, afterLoaded() {} });
          S.pendingLoadKey = ''; return view;
        } };
      const trace = document.querySelector('#traceMode'); trace.value = 'named'; trace.dispatchEvent(new Event('change', { bubbles: true })); // vias are merged only then
      window.reloads = []; window.VL3D.on('layout:reloaded', ({ changed }) => window.reloads.push({ changed, mode: window.VL3D.modes.active(), starts: window.starts || 0 }));
    });
    return page;
  };
  const still = async (page) => { await pause(200); await page.waitForFunction(() => window.__VL3D_STATE.idleRender && !window.__VL3D_STATE.fastMode); };
  const reload = async (page, layout) => {
    const before = await page.evaluate(() => window.reloads.length);
    write(layout); await page.waitForFunction((count) => window.reloads.length > count, before); await still(page);
    return page.evaluate(() => { const { S } = window.inside; const { rebuilt, batches } = window.__VL3D_PERF.load; return { rebuilt, batches, frame: S.lastFrame.path }; });
  };

  for (const grid of [0, 4]) { // single vias, and merged ones
    write(base);
    const page = await open(`&viaMerge=${grid}`), fresh = await open(`&viaMerge=${grid}`);
    await fresh.evaluate(() => window.__VL3D_VIEW_OPTIONS.set('reload.auto', 'off'));
    // without a selection, so that both scenes have plain colours
    await page.evaluate(() => { window.VL3D.camera.flyTo({ bbox: { min: [60, 60], max: [150, 130] } }, { animate: false }); }); await still(page);
    const camera = await page.evaluate(() => JSON.stringify(window.VL3D.camera.get()));
    for (const [name, layout] of steps) {
      await page.evaluate(() => { const { S } = window.inside; window.before = { batches: new Set([...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches].filter((batch) => batch.records.length)), frames: [], serial: S.renderSerial };
        const mine = window.before, watch = () => { if (S.renderSerial !== mine.serial) { mine.serial = S.renderSerial; mine.frames.push(S.lastFrame.path); } if (mine === window.before) requestAnimationFrame(watch); }; watch(); });
      const how = await reload(page, layout);
      assert.equal(how.rebuilt, undefined, `${name}: in place`);
      const seen = await page.evaluate(() => { const { S } = window.inside; const now = [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]; return { kept: now.filter((batch) => window.before.batches.has(batch)).length, all: now.length, paths: [...new Set(window.before.frames)] }; });
      if (name === 'one wire wider') { assert.equal(seen.kept, seen.all - 1, 'the other batches are the same objects'); assert.ok(seen.paths.includes('part') && !seen.paths.includes('base'), `drawn: ${seen.paths}`); }
      const differ = await page.evaluate(async () => { const shown = await window.inside.pixels(false), whole = await window.inside.pixels(true); let count = 0; for (let at = 0; at < shown.length; at += 1) if (Math.abs(shown[at] - whole[at]) > 1) count += 1; return count; });
      assert.equal(differ, 0, `${name}, via grid ${grid}: the picture is the one of a full redraw (to one step of 255: the rasteriser rounds differently in a clipped area)`);
      const patched = await page.evaluate(() => window.inside.scene());
      await fresh.evaluate(() => window.__VL3D_RELOAD.now()); await fresh.evaluate(() => window.inside.rebuild());
      // The other scene has its middle where this layout has it: compare without the offset.
      const offset = await fresh.evaluate(() => { const { S } = window.inside; return [S.currentBounds.centerX, S.currentBounds.centerY]; });
      const mine = await page.evaluate(() => { const { S } = window.inside; return [S.currentBounds.centerX, S.currentBounds.centerY]; });
      const built = await fresh.evaluate(() => window.inside.scene());
      const same = offset[0] === mine[0] && offset[1] === mine[1];
      for (const part of Object.keys(built)) if (same || !/Batches$/.test(part)) assert.deepEqual(patched[part], built[part], `${name}, via grid ${grid}: ${part}`);
      assert.deepEqual(['surfaceBatches', 'polygonBatches', 'connectorBatches'].map((part) => patched[part].length), ['surfaceBatches', 'polygonBatches', 'connectorBatches'].map((part) => built[part].length));
    }
    assert.equal(await page.evaluate(() => JSON.stringify(window.VL3D.camera.get())), camera, 'the camera did not move');

    // ---- what goes the long way ----
    const last = steps.at(-1)[1];
    const heights = { ...last, layers: last.layers.map((layer) => (layer.name === 'M3' ? { ...layer, zTopUm: 4, thickness: 1.4 } : layer)) };
    assert.equal((await reload(page, heights)).rebuilt, 'layer stack');
    assert.equal((await reload(page, last)).rebuilt, 'layer stack');
    assert.equal((await reload(page, change(last, (list) => { list.push(rect('M1', 'far', 'TOP', 400, 0, 410, 3)); return { bbox: { min: [-10, -10], max: [410, 250] } }; }))).rebuilt, 'the middle moved');
    await page.close(); await fresh.close();
  }

  // ---- selection, isolation, dock and events ----
  write(base);
  const page = await open();
  const nets = await page.evaluate(() => { const row = window.VL3D.layout.nets().find((net) => net.key === 'TOP/I5_5::a'); window.VL3D.selection.selectNet(row.key); return window.VL3D.selection.get().netKeys; });
  await page.evaluate(() => window.VL3D.modes.activate('slow')); await still(page);
  const token = await page.evaluate(() => window.VL3D.layout.revision());
  const dockSize = () => page.evaluate(() => [document.querySelectorAll('.vl3d-dock').length, document.querySelector('.vl3d-dock')?.offsetHeight, document.querySelector('#scene').height]);
  const size = await dockSize();
  await page.evaluate(() => { window.hold = true; window.dock = document.querySelector('.vl3d-dock'); });
  await reload(page, steps[0][1]);
  let state = await page.evaluate(() => ({ event: window.reloads.at(-1), dimmed: window.dock.isConnected && window.dock.classList.contains('is-outdated'), nets: window.VL3D.selection.get().netKeys, styled: window.inside.S.styledRecords.size }));
  assert.deepEqual([state.event.mode, state.event.starts], [null, 1], 'the event does not wait for the mode');
  assert.deepEqual([state.event.changed.nets, state.nets, state.styled], [['TOP/I5_5::a'], nets, 1], 'the wider wire is still selected');
  assert.equal(state.dimmed, true); assert.deepEqual(await dockSize(), size, 'the picture keeps its size meanwhile');
  await page.evaluate(() => { window.hold = false; window.release(); }); await page.waitForFunction(() => window.VL3D.modes.active() === 'slow'); await still(page);
  assert.deepEqual(await page.evaluate(() => [window.dock.isConnected, window.dock.className, window.dock.querySelector('.vl3d-dock-body').textContent]), [true, 'vl3d-dock vl3d-dock-bottom', 'slow 2']);
  await page.evaluate(() => window.VL3D.modes.activate('other')); await still(page);
  assert.deepEqual(await page.evaluate(() => [window.dock.isConnected, window.dock.dataset.mode, window.dock.querySelector('.vl3d-dock-title').textContent]), [true, 'other', 'Table of other']); assert.deepEqual(await dockSize(), size);
  await page.evaluate(() => window.VL3D.modes.deactivate()); assert.equal((await dockSize())[0], 0);

  await reload(page, steps[1][1]); await reload(page, steps[2][1]);
  state = await page.evaluate((from) => { const since = window.VL3D.layout.changedSince(from); return { nets: [...since.nets].sort(), revision: since.revision === window.VL3D.layout.revision(), far: since.touches({ nets: ['TOP/I9_9::a'], bbox: { min: [180, 180], max: [196, 183] }, margin: 3 }), near: since.touches({ bbox: { min: [100, 107], max: [101, 108] }, margin: 3, layers: ['M1'] }), moved: [...since.map([0, 500])], unknown: window.VL3D.layout.changedSince(from - 1) }; }, token);
  assert.deepEqual(state, { nets: ['TOP/I3_3::b', 'TOP/I3_4::b', 'TOP/I5_5::a', 'TOP::wire'], revision: true, far: false, near: true, moved: [0, 499], unknown: null });

  await page.evaluate(() => window.VL3D.view.isolate('TOP/I7_2')); await still(page);
  await reload(page, steps[3][1]);
  assert.equal(await page.evaluate(() => { const { S } = window.inside; const shown = [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches].flatMap((batch) => batch.records.filter((record, slot) => batch.fill.array[(batch.vertexStart ? batch.vertexStart[slot] : slot) * 3] > -1)); return shown.every((record) => record.hierPath === 'TOP/I7_2') && shown.length; }), 12, 'only the isolated module, its new polygon included');
  const found = await page.evaluate(() => window.VL3D.view.find('n:odd').map((entry) => entry.name)); assert.deepEqual(found, ['odd'], 'a new net can be searched for');
  assert.deepEqual(errors, []);
  console.log('Reload in place browser regression passed');
} finally {
  await browser?.close().catch(() => {});
  child.kill();
  rmSync(directory, { recursive: true, force: true });
}
