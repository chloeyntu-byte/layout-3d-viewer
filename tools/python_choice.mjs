// The Python of the viewer's own work (stream files, tracing) and the one of the plugins may be two. This finds, among the
// interpreters that are configured, one with the packages a task needs, and says how to get them when none has.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findExecutable } from './runtime_paths.mjs';

export const STREAM_PACKAGES = Object.freeze(['gdstk']);
export const TRACE_PACKAGES = Object.freeze(['numpy', 'gdstk']);

/** The interpreters to look at, best first: the one asked for, the configured or managed native one, `python3`. */
export function pythonCandidates(environment = process.env, config = {}) {
  const home = environment.HOME || homedir();
  const managed = join(environment.XDG_DATA_HOME || join(home, '.local', 'share'), 'vl3d', 'native-venv', 'bin', 'python');
  const names = [environment.VL3D_PYTHON, config?.native?.nativePython, config?.nativePython, managed, config?.tools?.python, 'python3'];
  return [...new Set(names.filter((name) => typeof name === 'string' && name.trim()).map((name) => findExecutable(name.trim().replace(/^~\//, `${home}/`), environment)).filter(Boolean))];
}

const imports = (python, packages, environment) => new Promise((resolve) => {
  execFile(python, ['-c', packages.map((name) => `import ${name}`).join('\n')], { timeout: 20000, env: { ...environment, PYTHONDONTWRITEBYTECODE: '1' } }, (error) => resolve(!error));
});

/** `find(packages)` -> the first candidate that has them all, or null; found once. */
export function createPythonChoice({ candidates, environment = process.env, test = imports }) {
  const found = new Map();
  return async (packages, operation = null) => {
    const running = look(packages);
    if (!operation) return running;
    // Looking takes a second the first time; a cancelled operation does not wait for it.
    let timer;
    const stopped = new Promise((resolve, reject) => { timer = setInterval(() => { if (operation.cancelRequested) reject(Object.assign(new Error('Operation was cancelled'), { cancelled: true })); }, 40); });
    try { return await Promise.race([running, stopped]); } finally { clearInterval(timer); running.catch(() => {}); }
  };
  async function look(packages) {
    const key = packages.join();
    if (found.has(key)) return found.get(key);
    for (const python of candidates) if (await test(python, packages, environment)) { found.set(key, python); return python; }
    return null; // not kept: the packages may be installed while the server runs
  }
}

/** What to type in a terminal to get the packages. */
export const installCommand = (python, packages) => `${/\s/.test(python || '') ? `'${python}'` : python || 'python3'} -m pip install --only-binary :all: ${packages.map((name) => (name === 'gdstk' ? "'gdstk<1'" : name)).join(' ')}`;

/** One sentence and one command. */
export function missingPackages(python, purpose, packages) {
  return `${purpose} needs the Python package${packages.length > 1 ? 's' : ''} ${packages.join(' and ')}, which ${python || 'the configured Python'} does not have. Install with: ${installCommand(python, packages)} . Or let the viewer make an environment of its own: vl3d setup --native --install`;
}
