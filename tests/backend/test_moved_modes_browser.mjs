// Browser test of the engine without analysis of its own: links to the former built-in field view say where it
// went, the plugin manager explains the installation, colour bars place their labels. With VL3D_EMPROBE_PLUGIN=<dir
// of the EMprobe plugin> also: the same links open the plugin's mode. Screenshots: VL3D_MOVED_OUTPUT.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const directory = mkdtempSync(join(tmpdir(), 'vl3d-moved-'));
const outputDirectory = process.env.VL3D_MOVED_OUTPUT || join(directory, 'shots');
mkdirSync(outputDirectory, { recursive: true });
const emprobe = process.env.VL3D_EMPROBE_PLUGIN ? resolve(process.env.VL3D_EMPROBE_PLUGIN) : '';
const children = [];

async function startServer(name, plugins) {
  const base = join(directory, name);
  const child = spawn(process.execPath, [join(root, 'tools/server.mjs'), '--root', root, '--port', '0', '--data-dir', join(base, 'data'), '--state-dir', join(base, 'state'),
    ...plugins.flatMap((path) => ['--plugins', path])],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, VL3D_PLUGINS: '', VL3D_EXTENSIONS: '', XDG_DATA_HOME: join(base, 'xdg'), VL3D_CONFIG_DIR: join(base, 'config'), VL3D_CONFIG: join(base, 'none.json') } });
  children.push(child);
  let output = '';
  child.stdout.on('data', (value) => { output += value; }); child.stderr.on('data', (value) => { output += value; });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const line = output.split('\n').find((value) => value.startsWith('VL3D_READY '));
    if (line) return `http://127.0.0.1:${JSON.parse(line.slice(11)).port}/public/`;
    if (child.exitCode !== null) break;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(output || 'the server did not start');
}

let browser;
try {
  const executablePath = [process.env.CHROMIUM_BIN, '/usr/bin/chromium-browser', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']
    .filter(Boolean).find((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
  assert(executablePath, 'An existing Chromium executable is required');
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const errors = [];
  const open = async (url) => {
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    page.on('pageerror', (error) => { errors.push(error.message); console.error(`page error: ${error.message}`); });
    await page.goto(url);
    await page.waitForFunction(() => window.__VL3D_STATE?.cell && window.__VL3D_STATE.idleRender, undefined, { timeout: 90000 });
    await page.evaluate(() => window.VL3D.ready);
    return page;
  };
  const shot = async (page, name) => { await page.waitForFunction(() => window.__VL3D_STATE.idleRender); await new Promise((done) => setTimeout(done, 250)); await page.screenshot({ path: join(outputDirectory, `${name}.png`) }); };

  // ---- without the plugin ---------------------------------------------------------------------------------
  const plain = await startServer('plain', []);
  for (const query of ['em=1', 'mode=em-field']) {
    const page = await open(`${plain}?example=octagon-inductor&style=studio&theme=dark&${query}`);
    const toast = page.locator('.vl3d-ext-toast', { hasText: 'Skin depth & magnetic field moved to the EMprobe plugin' });
    await toast.waitFor();
    assert.equal(await page.evaluate(() => window.VL3D.modes.active()), null);
    if (query === 'em=1') {
      await shot(page, 'moved-notice');
      assert.equal(await page.locator('#vl3dExcitationButton').isVisible(), false, 'nothing uses an excitation yet');
      await toast.locator('button', { hasText: 'How to install' }).click();
      const dialog = page.locator('#vl3dPluginsDialog');
      await dialog.waitFor();
      assert.match(await dialog.textContent(), /No plugins installed[\s\S]*vl3d plugins add/);
      const guide = await dialog.locator('a', { hasText: 'Plugin guide' }).getAttribute('href');
      assert.match(await page.evaluate(async (url) => (await fetch(url)).text(), guide), /The official plugins/);
      await page.keyboard.press('Escape');

      // Colour bars: ends, round values in place, threshold lines.
      await page.evaluate(() => {
        window.VL3D.overlay.legend('narrow', { title: '|B|', unit: 'µT', min: 1.46, max: 92, log: true, colormap: 'inferno', marks: [{ value: 30, label: 'keep-out' }] });
        window.VL3D.overlay.legend('wide', { title: 'J / limit', unit: '', min: 2e-6, max: 40, log: true, colormap: 'viridis', marks: [{ value: 1, label: 'limit' }, { value: 1e9, label: 'outside' }] });
        window.VL3D.overlay.legend('linear', { title: '2δ/w', unit: '%', min: 0, max: 100, colormap: 'turbo' });
      });
      const bars = await page.locator('.vl3d-ext-legend').evaluateAll((nodes) => nodes.map((node) => {
        const box = node.querySelector('.vl3d-ext-legend-bar').getBoundingClientRect();
        const labels = [...node.querySelectorAll('.vl3d-ext-legend-ticks span')].map((span) => ({ text: span.textContent, box: span.getBoundingClientRect() }));
        return { texts: labels.map((label) => label.text), lines: [...node.querySelectorAll('.vl3d-ext-legend-bar i')].map((line) => (line.getBoundingClientRect().x + 1 - box.x) / box.width),
          marks: node.querySelector('.vl3d-ext-legend-marks')?.textContent || '', inside: labels.every((label) => label.box.left >= box.left - 1 && label.box.right <= box.right + 1),
          clear: labels.every((label, index) => !index || label.box.left > labels[index - 1].box.right + 2) };
      }));
      assert.deepEqual(bars.map((bar) => [bar.texts[0], bar.texts.at(-1)]), [['1.46', '92'], ['2e-6', '40'], ['0', '100']], 'the true ends are labelled');
      assert.ok(bars.every((bar) => bar.inside && bar.clear), `labels stay inside the bar and apart: ${JSON.stringify(bars)}`);
      assert.deepEqual(bars[0].texts, ['1.46', '10', '92']);
      assert.ok(Math.abs(bars[0].lines[0] - Math.log(30 / 1.46) / Math.log(92 / 1.46)) < 0.02, 'the line is at its value');
      assert.deepEqual(bars.map((bar) => bar.marks), ['keep-out', 'limit', ''], 'marks outside the range are left out');
      await shot(page, 'legends');
      // The deprecated `passives` service still answers plugins that have not moved to api.passives.
      const legacy = await page.evaluate(async () => { const service = await window.VL3D.services.get('passives'); const hit = await service.containing(0); return { has: window.VL3D.services.has('passives'), list: (await service.list()).length, ports: hit.ports.map((port) => port.name) }; });
      assert.deepEqual(legacy, { has: true, list: 1, ports: ['P1', 'P2'] });
    }
    await page.close();
  }

  // ---- with it ----------------------------------------------------------------------------------------------
  if (emprobe) {
    const withPlugin = await startServer('emprobe', [emprobe]);
    for (const query of ['mode=em-field', 'em=1']) {
      const page = await open(`${withPlugin}?example=octagon-inductor&style=studio&theme=dark&${query}`);
      await page.waitForFunction(() => window.VL3D.modes.active() === 'emprobe', undefined, { timeout: 60000 });
      assert.equal(await page.locator('.vl3d-ext-toast', { hasText: 'moved' }).count(), 0);
      if (query === 'mode=em-field') {
        await page.locator('.vl3d-ext-legend').waitFor({ timeout: 60000 });
        await shot(page, 'emprobe-from-old-link');
        assert.equal(await page.locator('#inspectorModeSlot details[data-mode="emprobe"]').count(), 1, 'the mode panel is at the top of the inspector');
        await page.evaluate(() => window.VL3D.plugins.open());
        await page.locator('#vl3dPluginsDialog .vl3d-plugin-place').waitFor();
        await shot(page, 'manager-source');
        // Switched off: the link says so.
        await page.evaluate(() => window.VL3D.plugins.setEnabled('emprobe', false));
        const off = await open(`${withPlugin}?example=octagon-inductor&em=1`);
        await off.locator('.vl3d-ext-toast', { hasText: 'in the EMprobe plugin, which is switched off' }).waitFor();
        await off.close();
        await page.evaluate(() => window.VL3D.plugins.setEnabled('emprobe', true));
      }
      await page.close();
    }
  }
  assert.deepEqual(errors, []);
  console.log(`Moved-mode browser tests passed: notice, installation help, colour bars${emprobe ? ', EMprobe opened by the old links' : ' (EMprobe part skipped: set VL3D_EMPROBE_PLUGIN to the plugin directory)'}`);
} finally {
  await browser?.close();
  await Promise.all(children.map((child) => (child.exitCode !== null ? null : new Promise((done) => { child.once('exit', done); child.kill('SIGTERM'); setTimeout(done, 4000); }))));
  rmSync(directory, { recursive: true, force: true });
}
