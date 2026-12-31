// Which Python does the viewer's own work, and which runs the plugins (tools/python_choice.mjs, tools/extensions.mjs).
import assert from 'node:assert/strict';
import { createPythonChoice, missingPackages } from '../../tools/python_choice.mjs';
import { resolveExtensionPython } from '../../tools/extensions.mjs';

const asked = [];
const has = { first: ['numpy'], second: ['numpy', 'gdstk'] };
const choose = createPythonChoice({ candidates: ['first', 'second'], test: async (python, packages) => { asked.push(python); return packages.every((name) => has[python].includes(name)); } });
assert.equal(await choose(['numpy', 'gdstk']), 'second', 'the one that has everything');
assert.equal(await choose(['numpy', 'gdstk']), 'second');
assert.deepEqual(asked, ['first', 'second'], 'found once');
assert.equal(await choose(['numpy']), 'first');
assert.equal(await choose(['ijson']), null);
has.first.push('ijson');
assert.equal(await choose(['ijson']), 'first', 'installed meanwhile');
const slow = createPythonChoice({ candidates: ['first'], test: () => new Promise((done) => setTimeout(done, 1000, true)) });
const operation = { cancelRequested: false };
const from = Date.now(); setTimeout(() => { operation.cancelRequested = true; }, 60);
await assert.rejects(slow(['numpy'], operation), (error) => error.cancelled === true);
assert.ok(Date.now() - from < 500, 'cancelling does not wait for the search');
assert.match(missingPackages('/p/python', 'Tracing', ['numpy', 'gdstk']), /^Tracing needs the Python packages numpy and gdstk, which \/p\/python does not have\. Install with: \/p\/python -m pip install --only-binary :all: numpy 'gdstk<1' \./);

const config = { tools: { python: '/tools', pluginPython: '/plugins' }, native: { nativePython: '/native' } };
assert.equal(resolveExtensionPython({ VL3D_PYTHON: '/env' }, config), '/plugins');
assert.equal(resolveExtensionPython({ VL3D_PYTHON: '/env', VL3D_PLUGIN_PYTHON: '/own' }, config), '/own');
assert.equal(resolveExtensionPython({ VL3D_PYTHON: '/env' }, { native: config.native }), '/env');
assert.equal(resolveExtensionPython({}, {}), 'python3');
console.log('Python choice tests passed');
