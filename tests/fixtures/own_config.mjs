// Import this first in a test that starts a server: the server then reads and writes settings, technology edits, marked
// passives and plugin folders in a directory of the test, never in those of whoever runs it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const own = mkdtempSync(join(tmpdir(), 'vl3d-own-config-'));
Object.assign(process.env, { VL3D_CONFIG_DIR: join(own, 'config'), XDG_CONFIG_HOME: join(own, 'xdg-config'), XDG_DATA_HOME: join(own, 'data') });
for (const name of ['VL3D_CONFIG', 'VL3D_PLUGINS', 'VL3D_EXTENSIONS']) delete process.env[name];
process.on('exit', () => rmSync(own, { recursive: true, force: true }));
