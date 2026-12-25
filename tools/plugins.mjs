// Plugin directories: where plugins are found, which ones are switched off, and `vl3d plugins ...`.
// Every sub-directory of a plugin directory that holds a vl3d-extension.json is a plugin (docs/PLUGINS.md).
// Shared by tools/server.mjs and tools/vl3d.mjs; the mounting itself is ExtensionRegistry's.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { EXTENSION_MANIFEST, ExtensionError, ExtensionRegistry, extensionMountRequests, resolveExtensionPython } from './extensions.mjs';

export const PLUGIN_STATE_FILE = 'plugins.json';
const MAX_PLUGINS_PER_DIRECTORY = 256;

function expandDirectory(value, base, environment) {
  const text = String(value).trim().replace(/^~(?=\/|$)/, environment.HOME || '~');
  return resolve(isAbsolute(text) ? text : join(base, text));
}

// Ordered, de-duplicated: --plugins, VL3D_PLUGINS, config `plugins`, then <data dir>/plugins.
export function pluginDirectories({ cli = [], environment = process.env, config = {}, cwd = process.cwd(), root = cwd, dataRoot } = {}) {
  const list = [];
  for (const value of cli) if (String(value || '').trim()) list.push({ path: expandDirectory(value, cwd, environment), source: '--plugins' });
  for (const value of String(environment.VL3D_PLUGINS || '').split(delimiter)) if (value.trim()) list.push({ path: expandDirectory(value, cwd, environment), source: 'VL3D_PLUGINS' });
  const configured = Array.isArray(config?.plugins) ? config.plugins : config?.plugins == null ? [] : [config.plugins];
  for (const value of configured) if (typeof value === 'string' && value.trim()) list.push({ path: expandDirectory(value, root, environment), source: 'config' });
  if (dataRoot) list.push({ path: join(dataRoot, 'plugins'), source: 'default', default: true });
  const seen = new Set();
  return list.filter((entry) => !seen.has(entry.path) && seen.add(entry.path));
}

function isDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

// Mount requests of one plugin directory, by name. A directory that is itself a plugin counts as that one.
export function scanPluginDirectory({ path, source }) {
  if (!isDirectory(path)) return [];
  if (existsSync(join(path, EXTENSION_MANIFEST))) return [{ path, source, plugin: true, root: path }];
  let names = [];
  try { names = readdirSync(path).filter((name) => !name.startsWith('.')).sort(); } catch (error) {
    return [{ path, source, plugin: true, error: `Plugin directory cannot be read: ${error.message}` }];
  }
  return names.map((name) => join(path, name))
    .filter((directory) => isDirectory(directory) && existsSync(join(directory, EXTENSION_MANIFEST)))
    .slice(0, MAX_PLUGINS_PER_DIRECTORY)
    .map((directory) => ({ path: directory, source, plugin: true, root: path }));
}

// The registry's plugin source. New plugins are enabled; only the ids the user switched off are stored.
export class PluginSource {
  constructor(directories, stateFile) {
    this.list = directories;
    this.stateFile = stateFile;
  }

  scan() { return this.list.flatMap(scanPluginDirectory); }

  directories() { return this.list.map((entry) => ({ ...entry, exists: isDirectory(entry.path) })); }

  disabled() {
    try {
      const state = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      return new Set((Array.isArray(state?.disabled) ? state.disabled : []).map(String));
    } catch {
      return new Set(); // no file yet, or an unreadable one: everything is enabled
    }
  }

  setDisabled(id, value) {
    const disabled = this.disabled();
    if (value) disabled.add(id); else disabled.delete(id);
    const temporary = `${this.stateFile}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, disabled: [...disabled].sort() }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.stateFile);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* never written */ }
      throw new ExtensionError(500, 'E2014', `The plugin state could not be saved to ${this.stateFile}: ${error.message}`);
    }
  }
}

// One registry with the same mounts and plugin directories for the server and the command line.
export function createExtensionRegistry({ extensions = [], plugins = [], environment = process.env, config = {}, cwd = process.cwd(), root, dataRoot, configDirectory, ...options }) {
  return new ExtensionRegistry(extensionMountRequests({ cli: extensions, environment, config, cwd, root }), {
    python: resolveExtensionPython(environment, config),
    environment,
    plugins: new PluginSource(pluginDirectories({ cli: plugins, environment, config, cwd, root, dataRoot }), join(configDirectory, PLUGIN_STATE_FILE)),
    ...options,
  });
}

// `vl3d plugins list|enable|disable|doctor`; returns the exit code.
export async function runPluginsCommand(registry, { action = 'list', id = '', json = false, write = (text) => process.stdout.write(text) } = {}) {
  const line = (text = '') => write(`${text}\n`);
  if (action === 'enable' || action === 'disable') {
    const extension = registry.extensions.get(id);
    if (!extension) throw new ExtensionError(404, 'E2024', `No plugin ${id} was found; \`vl3d plugins list\` shows the installed ones`);
    if (!extension.plugin) throw new ExtensionError(409, 'E2024', `${id} is mounted by ${extension.source}, not installed in a plugin directory; remove that mount instead`);
    await registry.setEnabled(id, action === 'enable');
    if (json) line(JSON.stringify({ command: `plugins ${action}`, id, enabled: extension.enabled }, null, 2));
    else line(`${extension.name} ${extension.version} is ${extension.enabled ? 'enabled' : 'disabled'}. A running viewer follows when its page is reloaded.`);
    return 0;
  }
  if (action === 'doctor') {
    // Every enabled backend is started once and stopped again: the check that matters for "does it work".
    const started = new Set();
    for (const extension of registry.extensions.values()) {
      if (!extension.enabled || !extension.backend) continue;
      const key = extension.backend.service || extension.id;
      if (started.has(key)) continue;
      started.add(key);
      try { await registry.restartBackend(extension.id); } catch { /* reported by doctor() */ }
    }
    const checks = registry.doctor().map((check) => (check.level === 'error' && check.id ? { ...check, output: registry.managerList().extensions.find((entry) => entry.id === check.id)?.backend?.output || undefined } : check));
    for (const key of [...registry.backends.keys()]) await registry.stopBackend(key);
    const failed = checks.some((check) => check.level === 'error');
    if (json) line(JSON.stringify({ command: 'plugins doctor', ok: !failed, checks }, null, 2));
    else {
      const mark = { ok: 'OK', warning: 'WARN', error: 'FAIL' };
      for (const check of checks) {
        line(`[${mark[check.level]}] ${check.id ? `${check.id}: ` : ''}${check.message}`);
        if (check.hint && check.level !== 'ok') line(`       ${check.hint}`);
        if (check.output) line(check.output.split('\n').map((text) => `       | ${text}`).join('\n'));
      }
      if (!checks.length) line('No plugins are installed.');
    }
    return failed ? 1 : 0;
  }
  const list = registry.managerList();
  if (json) { line(JSON.stringify({ command: 'plugins list', ...list }, null, 2)); return 0; }
  const rows = list.extensions.map((entry) => [entry.id, entry.version, entry.enabled ? 'enabled' : 'disabled',
    entry.modes.map((mode) => mode.id).join(', ') || '-', entry.backend ? entry.backend.service || 'own backend' : '-', entry.directory]);
  if (rows.length) {
    const table = [['ID', 'VERSION', 'STATE', 'MODES', 'BACKEND', 'DIRECTORY'], ...rows];
    const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
    for (const row of table) line(row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join('  '));
  } else line('No plugins are installed.');
  for (const entry of list.rejected) line(`${entry.code}: ${entry.path || entry.source}: ${entry.message}`);
  for (const entry of list.shadowed) line(`Not used: ${entry.path} (${entry.by} has the same id)`);
  line();
  line('Plugin directories:');
  for (const entry of list.directories) line(`  ${entry.path}${entry.exists ? '' : ' (does not exist)'}  [${entry.source}]`);
  return 0;
}
