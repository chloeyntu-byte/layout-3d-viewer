// Extension mounts for tools/server.mjs: discovery, static files, reverse proxy and lazily started backends.
// Only directories the user mounts (--extension, VL3D_EXTENSIONS, config `extensions`) or keeps in a plugin
// directory (tools/plugins.mjs) are served; backend commands come only from those manifests and only ever
// listen on loopback. Plugins that name the same `backend.service` share one process.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, createReadStream } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findExecutable } from './runtime_paths.mjs';

export const EXTENSION_MANIFEST = 'vl3d-extension.json';
export const EXTENSION_API_VERSION = 1;
export const VIEWER_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const PROXY_BODY_LIMIT_BYTES = 256 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 64 * 1024;
const BACKEND_START_TIMEOUT_MS = 30 * 1000;
const PROXY_TIMEOUT_MS = 15 * 60 * 1000;
const BACKEND_STOP_GRACE_MS = 3000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers',
  'transfer-encoding', 'upgrade', 'host', 'authorization', 'cookie', 'set-cookie', 'origin', 'referer',
]);
const STATIC_TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.wasm', 'application/wasm'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/plain; charset=utf-8'],
  ['.bin', 'application/octet-stream'],
]);

// The interpreter substituted for `{python}` in extension backend commands.
export function resolveExtensionPython(environment = process.env, config = {}) {
  const candidates = [environment.VL3D_PLUGIN_PYTHON, config?.tools?.pluginPython, environment.VL3D_PYTHON, config?.native?.nativePython, config?.nativePython, config?.tools?.python, config?.python];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const value = candidate.trim();
      return value.startsWith('~/') && environment.HOME ? join(environment.HOME, value.slice(2)) : value;
    }
  }
  return 'python3';
}

export class ExtensionError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

function within(base, candidate) {
  const rel = relative(base, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function expand(value, base, environment) {
  let text = String(value ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
  text = text.replace(/^~(?=\/|$)/, environment.HOME || '');
  return resolve(isAbsolute(text) ? text : join(base, text));
}

// Ordered, de-duplicated mount requests: command line first, then environment, then configuration.
export function extensionMountRequests({ cli = [], environment = process.env, config = {}, cwd = process.cwd(), root = cwd } = {}) {
  const requests = [];
  for (const value of cli) if (String(value || '').trim()) requests.push({ path: expand(value, cwd, environment), source: 'command-line' });
  for (const value of String(environment.VL3D_EXTENSIONS || '').split(delimiter)) {
    if (value.trim()) requests.push({ path: expand(value, cwd, environment), source: 'environment:VL3D_EXTENSIONS' });
  }
  const configured = config?.extensions;
  if (configured != null && !Array.isArray(configured)) {
    requests.push({ path: '', source: 'config', error: 'config "extensions" must be an array of directory paths' });
  }
  for (const value of Array.isArray(configured) ? configured : []) {
    if (typeof value === 'string' && value.trim()) requests.push({ path: expand(value, root, environment), source: 'config' });
    else requests.push({ path: '', source: 'config', error: 'config "extensions" entries must be directory paths' });
  }
  const seen = new Set();
  return requests.filter((request) => {
    if (!request.path) return true;
    if (seen.has(request.path)) return false;
    seen.add(request.path);
    return true;
  });
}

// "1.3" or "1.3.0" -> [1, 3, 0]; null when it is not a version.
function versionParts(text) {
  const match = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(String(text ?? ''));
  return match ? match.slice(1).map((part) => Number(part || 0)) : null;
}

// Why this viewer cannot run a plugin that declares `minViewerVersion`, or ''.
export function incompatibility(wanted, viewer = VIEWER_VERSION) {
  if (wanted == null) return '';
  const least = versionParts(wanted);
  if (!least) throw new ExtensionError(400, 'E2024', 'minViewerVersion must be a version such as "1.3.0"');
  const own = versionParts(String(viewer).replace(/-.*$/, '')) || [0, 0, 0];
  const difference = least.map((part, index) => part - own[index]).find((value) => value !== 0) || 0;
  return difference > 0 ? `Needs Layout 3D Viewer ${least.join('.')} or newer; this is ${viewer}` : '';
}

function relativeInside(value, label) {
  const text = String(value ?? '').trim().replace(/\\/g, '/');
  if (!text || text.startsWith('/') || /^[A-Za-z]:/.test(text) || text.includes('\0')) {
    throw new ExtensionError(400, 'E2024', `${label} must be a relative path inside the extension directory`);
  }
  const parts = text.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.some((part) => part === '..')) {
    throw new ExtensionError(400, 'E2024', `${label} must stay inside the extension directory`);
  }
  return parts.join('/');
}

function validBackendUrl(value) {
  let parsed;
  try { parsed = new URL(String(value)); } catch { return null; }
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) || parsed.username || parsed.password) return null;
  return parsed;
}

// How far up a service of this plugin may start: its repository (the nearest directory above it with a .git, or
// else with a project file) or the directory the user named, whichever holds it.
const PROJECT_FILES = ['pyproject.toml', 'setup.py', 'package.json'];
function serviceBoundaries(directory, mountRoot) {
  const above = [];
  for (let parent = dirname(directory); parent !== dirname(parent); parent = dirname(parent)) above.push(parent);
  const repository = above.find((parent) => existsSync(join(parent, '.git')))
    || above.find((parent) => PROJECT_FILES.some((name) => existsSync(join(parent, name))));
  let mounted = null;
  try { mounted = mountRoot ? realpathSync(mountRoot) : null; } catch { /* the mount itself is reported elsewhere */ }
  return [directory, repository, mounted].filter(Boolean);
}

function normalizeBackend(backend, directory, mountRoot) {
  if (backend == null) return null;
  if (typeof backend !== 'object' || Array.isArray(backend)) throw new ExtensionError(400, 'E2024', 'backend must be an object');
  // A shared service: every plugin naming the same id is served by one process (docs/PLUGINS.md).
  const service = backend.service == null ? '' : String(backend.service);
  if (backend.service != null && !ID_PATTERN.test(service)) throw new ExtensionError(400, 'E2024', 'backend.service must be 1-64 characters [A-Za-z0-9._-], starting with a letter or digit');
  const healthPath = backend.healthPath == null ? (service ? '/health' : '') : String(backend.healthPath);
  if (healthPath && !healthPath.startsWith('/')) throw new ExtensionError(400, 'E2024', 'backend.healthPath must start with /');
  if (backend.url != null) {
    const url = validBackendUrl(backend.url);
    if (!url) throw new ExtensionError(400, 'E2024', 'backend.url must be an http:// URL on 127.0.0.1, localhost or [::1]');
    return { kind: 'url', url: url.href.replace(/\/$/, ''), healthPath, service };
  }
  if (!Array.isArray(backend.command) || !backend.command.length || backend.command.some((part) => typeof part !== 'string' || !part || part.includes('\0'))) {
    throw new ExtensionError(400, 'E2024', 'backend needs either url or a non-empty command array of strings');
  }
  // `{extensionDir}` may start cwd; the result must still be inside the extension directory.
  const cwdText = backend.cwd == null ? '.' : String(backend.cwd);
  const expandedCwd = cwdText.replace(/^\{extensionDir\}(?=\/|$)/, '.').replace(/^\.\/?$/, '.');
  if (/\{(?:python|port)\}/.test(expandedCwd)) throw new ExtensionError(400, 'E2024', 'backend.cwd may only use the {extensionDir} placeholder');
  // Several plugins of one repository share a service that lives above them ("{extensionDir}/../.."), so a
  // service may start in a parent directory of the same repository; a private backend stays inside its extension.
  const cwd = expandedCwd === '.' ? directory : service && !isAbsolute(expandedCwd) ? resolve(directory, expandedCwd)
    : join(directory, relativeInside(expandedCwd.replace(/^\.\//, ''), 'backend.cwd'));
  let realCwd;
  try { realCwd = realpathSync(cwd); } catch { throw new ExtensionError(400, 'E2024', 'backend.cwd does not exist'); }
  const allowed = service ? serviceBoundaries(directory, mountRoot) : [directory];
  if (!statSync(realCwd).isDirectory() || !allowed.some((base) => within(base, realCwd))) throw new ExtensionError(400, 'E2024', `backend.cwd must be a directory inside the ${service ? 'plugin\'s repository or the mounted directory' : 'extension'}`);
  const env = {};
  if (backend.env != null) {
    if (typeof backend.env !== 'object' || Array.isArray(backend.env)) throw new ExtensionError(400, 'E2024', 'backend.env must be an object of strings');
    for (const [key, value] of Object.entries(backend.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') throw new ExtensionError(400, 'E2024', `backend.env.${key} must be a string`);
      env[key] = value;
    }
  }
  return { kind: 'command', command: [...backend.command], cwd: realCwd, env, healthPath, service };
}

const MODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SERVICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Optional analysis-mode declaration (docs/EXTENSION_API.md, "Lazy extensions"). Unknown fields are ignored.
function normalizeModesDeclaration(manifest, id) {
  const activation = manifest.activation == null ? 'startup' : String(manifest.activation);
  if (!['startup', 'lazy'].includes(activation)) throw new ExtensionError(400, 'E2024', `Extension ${id}: activation must be "startup" or "lazy"`);
  if (manifest.modes != null && !Array.isArray(manifest.modes)) throw new ExtensionError(400, 'E2024', `Extension ${id}: modes must be an array`);
  const seen = new Set();
  const modes = (manifest.modes || []).slice(0, 32).map((mode, index) => {
    if (!mode || typeof mode !== 'object' || Array.isArray(mode)) throw new ExtensionError(400, 'E2024', `Extension ${id}: modes[${index}] must be an object`);
    const modeId = String(mode.id ?? '');
    if (!MODE_ID_PATTERN.test(modeId)) throw new ExtensionError(400, 'E2024', `Extension ${id}: modes[${index}].id must be 1-64 characters [a-z0-9-]`);
    if (seen.has(modeId)) throw new ExtensionError(400, 'E2024', `Extension ${id}: mode id ${modeId} is declared twice`);
    seen.add(modeId);
    const requires = mode.requires && typeof mode.requires === 'object' ? mode.requires : {};
    return {
      id: modeId,
      title: String(mode.title || modeId).slice(0, 120),
      ...(mode.shortLabel ? { shortLabel: String(mode.shortLabel).slice(0, 24) } : {}),
      ...(mode.description ? { description: String(mode.description).slice(0, 300) } : {}),
      ...(Number.isFinite(Number(mode.order)) ? { order: Number(mode.order) } : {}),
      requires: { backend: requires.backend === true, layout: requires.layout === true },
    };
  });
  if (manifest.provides != null && !Array.isArray(manifest.provides)) throw new ExtensionError(400, 'E2024', `Extension ${id}: provides must be an array of service names`);
  const provides = [...new Set((manifest.provides || []).map(String))];
  const badService = provides.find((name) => !SERVICE_PATTERN.test(name));
  if (badService) throw new ExtensionError(400, 'E2024', `Extension ${id}: service name "${badService}" must be [A-Za-z0-9._-]`);
  if (activation === 'lazy' && !modes.length && !provides.length) {
    throw new ExtensionError(400, 'E2024', `Extension ${id}: a lazy extension must declare modes or provides, or it would never load`);
  }
  return { activation, modes, provides };
}

// Layouts a plugin brings along: [{ id, name, description, layout, mode? }] -> { examples, problems }. A wrong entry is left
// out and named in the plugin manager; the plugin itself works. The file has to lie inside the plugin's directory.
const EXAMPLE_ID = /^[a-z0-9-]{1,40}$/;
const MAX_EXAMPLES = 20;
function exampleFile(directory, layout) {
  const file = relativeInside(layout, 'layout');
  if (!/\.json(\.gz)?$/i.test(file)) throw new Error('layout must be a .json or .json.gz file');
  let real;
  try { real = realpathSync(join(directory, file)); } catch { throw new Error(`${file} does not exist`); }
  if (!within(directory, real) || !statSync(real).isFile()) throw new Error(`${file} must be a file inside the plugin`);
  return real;
}
function normalizeExamples(manifest, directory) {
  const examples = []; const problems = [];
  if (manifest.examples == null) return { examples, problems };
  if (!Array.isArray(manifest.examples)) return { examples, problems: ['examples must be a list'] };
  if (manifest.examples.length > MAX_EXAMPLES) problems.push(`only the first ${MAX_EXAMPLES} examples are used`);
  for (const [index, entry] of manifest.examples.slice(0, MAX_EXAMPLES).entries()) {
    const id = String(entry?.id ?? '');
    try {
      if (!EXAMPLE_ID.test(id)) throw new Error('id must be 1 to 40 of a-z, 0-9 and "-"');
      if (examples.some((other) => other.id === id)) throw new Error('its id is used twice');
      exampleFile(directory, entry.layout);
      examples.push({ id, name: String(entry.name || id).slice(0, 80), description: String(entry.description || '').slice(0, 200), layout: relativeInside(entry.layout, 'layout'),
        ...(typeof entry.mode === 'string' && MODE_ID_PATTERN.test(entry.mode) ? { mode: entry.mode } : {}) });
    } catch (error) { problems.push(`example ${id || index + 1}: ${error.message}`); }
  }
  return { examples, problems };
}

export function loadExtensionManifest(path, { mountRoot = null } = {}) {
  let directory;
  try { directory = realpathSync(path); } catch { throw new ExtensionError(400, 'E2024', `Extension directory does not exist: ${path}`); }
  if (!statSync(directory).isDirectory()) throw new ExtensionError(400, 'E2024', `Extension path is not a directory: ${path}`);
  const manifestPath = join(directory, EXTENSION_MANIFEST);
  let metadata;
  try { metadata = lstatSync(manifestPath); } catch { throw new ExtensionError(400, 'E2024', `${EXTENSION_MANIFEST} is missing in ${directory}`); }
  if (!metadata.isFile() || metadata.size > MANIFEST_MAX_BYTES) throw new ExtensionError(400, 'E2024', `${EXTENSION_MANIFEST} must be a regular file below 64 KiB`);
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (error) {
    throw new ExtensionError(400, 'E2024', `${EXTENSION_MANIFEST} is not valid JSON: ${error.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new ExtensionError(400, 'E2024', `${EXTENSION_MANIFEST} must contain an object`);
  const id = String(manifest.id ?? '');
  if (!ID_PATTERN.test(id)) throw new ExtensionError(400, 'E2024', 'Extension id must be 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit');
  const apiVersion = manifest.apiVersion == null ? EXTENSION_API_VERSION : Number(manifest.apiVersion);
  if (!Number.isInteger(apiVersion) || apiVersion < 1 || apiVersion > EXTENSION_API_VERSION) {
    throw new ExtensionError(400, 'E2024', `Extension ${id} needs apiVersion ${EXTENSION_API_VERSION}`);
  }
  const entry = relativeInside(manifest.entry ?? 'web/plugin.js', 'entry');
  if (!/\.m?js$/i.test(entry)) throw new ExtensionError(400, 'E2024', 'entry must be a .js or .mjs module');
  let entryPath;
  try { entryPath = realpathSync(join(directory, entry)); } catch { throw new ExtensionError(400, 'E2024', `Extension entry ${entry} does not exist`); }
  if (!within(directory, entryPath) || !statSync(entryPath).isFile()) throw new ExtensionError(400, 'E2024', `Extension entry ${entry} must be a file inside the extension`);
  return {
    id,
    name: String(manifest.name || id).slice(0, 120),
    description: String(manifest.description || '').slice(0, 300),
    settings: manifest.settings === true,
    // Which entered technology data its results follow; the Technology window says so for the rest.
    technology: (Array.isArray(manifest.technology) ? manifest.technology : []).map(String).filter((name) => ID_PATTERN.test(name)).slice(0, 32),
    version: String(manifest.version || '0.0.0').slice(0, 40),
    apiVersion,
    incompatible: incompatibility(manifest.minViewerVersion),
    entry,
    directory,
    backend: normalizeBackend(manifest.backend, directory, mountRoot),
    backendText: JSON.stringify(manifest.backend ?? null), // as written: plugins of one service must agree on it
    ...normalizeModesDeclaration(manifest, id),
    ...(({ examples, problems }) => ({ examples, exampleProblems: problems }))(normalizeExamples(manifest, directory)),
  };
}

function freeLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

function probe(port, healthPath, timeoutMs = 1000, host = '127.0.0.1') {
  return new Promise((resolveProbe) => {
    if (!healthPath) {
      const socket = netConnect({ host, port });
      const done = (ok) => { socket.destroy(); resolveProbe(ok); };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      return;
    }
    const req = httpRequest({ host, port, path: healthPath, method: 'GET', timeout: timeoutMs }, (res) => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      let text = '';
      res.on('data', (chunk) => { if (text.length < MANIFEST_MAX_BYTES) text += chunk; });
      res.on('end', () => { let report = null; try { report = JSON.parse(text); } catch { /* a plain "ok" is fine */ } resolveProbe(ok && (report && typeof report === 'object' ? report : true)); });
      res.on('error', () => resolveProbe(false));
    });
    req.once('timeout', () => { req.destroy(); resolveProbe(false); });
    req.once('error', () => resolveProbe(false));
    req.end();
  });
}

function filteredHeaders(headers, extra = {}) {
  const result = {};
  for (const [name, value] of Object.entries(headers || {})) {
    if (value == null || HOP_BY_HOP.has(name.toLowerCase()) || name.toLowerCase().startsWith('proxy-')) continue;
    result[name] = value;
  }
  return { ...result, ...extra };
}

// Where a request for this extension goes: its own process, or the service it shares.
function backendKey(extension) {
  return extension.backend?.service ? `service:${extension.backend.service}` : `extension:${extension.id}`;
}

export class ExtensionRegistry {
  // options.plugins: { scan(), disabled(), setDisabled(id, value), directories() } from tools/plugins.mjs (optional).
  constructor(requests = [], options = {}) {
    // `{python}` in backend commands: VL3D_PLUGIN_PYTHON or tools.pluginPython, VL3D_PYTHON, then the configured native/tools Python, then python3.
    this.python = options.python || 'python3';
    this.extensions = new Map();
    this.rejected = [];
    this.shadowed = [];
    this.backends = new Map();
    this.failures = new Map(); // backend key -> { code, message, output, at }: why it is not running
    this.log = options.log || ((message) => process.stderr.write(`${message}\n`));
    this.environment = options.environment || process.env;
    this.contacted = new Set(); // `backend.url` programs that answered (the server does not start or watch them)
    this.serverUrl = options.serverUrl || (() => '');
    this.plugins = options.plugins || null;
    this.mountRequests = [...requests];
    this.stopping = false;
    for (const request of requests) this.mount(request);
    this.scanPlugins();
  }

  mount(request) {
    if (request.error) { this.reject(request, new ExtensionError(400, 'E2024', request.error)); return null; }
    try {
      const extension = loadExtensionManifest(request.path, { mountRoot: request.root });
      const sameId = this.extensions.get(extension.id);
      if (sameId && request.plugin) {
        // An explicit mount (a development copy) wins over the installed plugin of the same id.
        if (sameId.directory !== extension.directory) this.shadowed.push({ id: extension.id, path: extension.directory, by: sameId.directory, source: request.source });
        return null;
      }
      const clash = extension.modes.find((mode) => [...this.extensions.values()].some((other) => other.modes.some((entry) => entry.id === mode.id)));
      if (clash) throw new ExtensionError(409, 'E2024', `Mode id ${clash.id} is already declared by another mounted extension`);
      if (sameId) throw new ExtensionError(409, 'E2024', `Extension id ${extension.id} is already mounted from ${sameId.directory}`);
      const record = { ...extension, source: request.source, plugin: request.plugin === true, enabled: !(request.plugin && this.plugins?.disabled().has(extension.id)) };
      this.extensions.set(extension.id, record);
      return record;
    } catch (error) {
      this.reject(request, error);
      return null;
    }
  }

  reject(request, error) {
    const entry = { path: request.path, source: request.source, code: `VL3D-${String(error.code || 'E2024').replace(/^VL3D-/, '')}`, message: error.message };
    this.rejected.push(entry);
    this.log(`VL3D extension mount rejected (${entry.code}): ${entry.path || entry.source}: ${entry.message}`);
  }

  scanPlugins() {
    if (!this.plugins) return;
    for (const request of this.plugins.scan()) this.mount(request);
  }

  // Looks again at every mount and plugin directory: new, removed and edited manifests take effect. A
  // backend keeps running unless its command changed or nobody uses it any more.
  async rescan() {
    const previous = this.extensions;
    this.extensions = new Map();
    this.rejected = [];
    this.shadowed = [];
    for (const request of this.mountRequests) this.mount(request);
    this.scanPlugins();
    for (const [id, extension] of this.extensions) if (!extension.plugin && previous.has(id)) extension.enabled = previous.get(id).enabled;
    for (const [key, record] of [...this.backends]) {
      const user = this.usersOf(key)[0];
      if (!user || user.backendText !== record.backendText) await this.stopBackend(key);
    }
  }

  // The state file may have been changed by `vl3d plugins …` while this server runs.
  async syncEnabled() {
    if (!this.plugins) return;
    if (this.plugins.stale()) await this.rescan();
    const disabled = this.plugins.disabled();
    for (const extension of this.extensions.values()) {
      if (extension.plugin && extension.enabled === disabled.has(extension.id)) {
        extension.enabled = !extension.enabled;
        if (!extension.enabled) await this.reclaim(extension);
      }
    }
  }

  get size() { return this.extensions.size; }

  // A mounted and enabled extension, or an ExtensionError (404).
  require(id) {
    const extension = this.extensions.get(id);
    if (!extension) throw new ExtensionError(404, 'E2024', `No extension ${id} is mounted`);
    if (!extension.enabled) throw new ExtensionError(404, 'E2024', `Extension ${id} is disabled`);
    if (extension.incompatible) throw new ExtensionError(409, 'E2024', `Extension ${id} cannot run: ${extension.incompatible}`);
    return extension;
  }

  usersOf(key) {
    return [...this.extensions.values()].filter((extension) => extension.enabled && !extension.incompatible && extension.backend && backendKey(extension) === key);
  }

  // Plugins keep the choice across restarts; an explicit mount is switched for this server run only.
  async setEnabled(id, enabled) {
    const extension = this.extensions.get(id);
    if (!extension) throw new ExtensionError(404, 'E2024', `No extension ${id} is mounted`);
    if (extension.plugin) this.plugins?.setDisabled(id, !enabled);
    extension.enabled = Boolean(enabled);
    if (!extension.enabled) await this.reclaim(extension);
    return extension;
  }

  // Stops the backend of a disabled extension once no enabled one uses it.
  async reclaim(extension) {
    if (!extension.backend || this.usersOf(backendKey(extension)).length) return;
    await this.stopBackend(backendKey(extension));
    this.failures.delete(backendKey(extension));
  }

  // { service, state: 'stopped'|'starting'|'ready'|'error', detail?, external? } or null without a backend.
  backendState(extension) {
    if (!extension.backend) return null;
    const key = backendKey(extension);
    const record = this.backends.get(key);
    const failure = this.failures.get(key);
    const pack = record?.ready ? record.packs?.[extension.id] : null;
    if (pack?.state === 'unavailable') return { service: extension.backend.service || null, state: 'error', detail: `The backend runs, but cannot serve this plugin: ${pack.reason || 'no reason given'}` };
    const state = record?.ready || (this.contacted.has(key) && !failure) ? 'ready' : record?.starting ? 'starting' : failure ? 'error' : 'stopped';
    return {
      service: extension.backend.service || null,
      state,
      ...(extension.backend.kind === 'url' ? { external: true } : {}),
      ...(state === 'error' ? { detail: failure.message } : {}),
    };
  }

  publicList() {
    return {
      apiVersion: EXTENSION_API_VERSION,
      viewerVersion: VIEWER_VERSION,
      extensions: [...this.extensions.values()].map((extension) => ({
        id: extension.id,
        name: extension.name,
        description: extension.description,
        version: extension.version,
        apiVersion: extension.apiVersion,
        entry: `/ext/${encodeURIComponent(extension.id)}/${extension.entry.split('/').map(encodeURIComponent).join('/')}`,
        hasBackend: Boolean(extension.backend),
        activation: extension.activation,
        modes: extension.modes,
        provides: extension.provides,
        settings: extension.settings,
        technology: extension.technology,
        enabled: extension.enabled,
        plugin: extension.plugin,
        ...(extension.incompatible ? { incompatible: extension.incompatible } : {}),
        backend: this.backendState(extension),
      })),
      rejected: this.rejected.map(({ code, message, source }) => ({ code, message, source })),
    };
  }

  /** Examples of the enabled plugins, as in the Examples menu: `<plugin>.<example>`. */
  examples() {
    return [...this.extensions.values()].filter((extension) => extension.enabled && !extension.incompatible)
      .flatMap(({ id, name, examples }) => examples.map((example) => ({ id: `${id}.${example.id}`, name: example.name, description: example.description, plugin: { id, name }, ...(example.mode ? { mode: example.mode } : {}) })));
  }

  /** The real file of `<plugin>.<example>`, looked at again each time; null when there is none (any more). */
  exampleFile(fullId) {
    const at = String(fullId).lastIndexOf('.');
    const extension = at > 0 ? this.extensions.get(fullId.slice(0, at)) : null;
    const example = extension?.enabled && !extension.incompatible ? extension.examples.find((entry) => entry.id === fullId.slice(at + 1)) : null;
    try { return example ? exampleFile(extension.directory, example.layout) : null; } catch { return null; }
  }

  // The plugin manager's view (loopback only): the public list plus where things are and why they failed.
  managerList() {
    const list = this.publicList();
    return {
      ...list,
      extensions: list.extensions.map((entry) => {
        const extension = this.extensions.get(entry.id);
        const failure = extension.backend ? this.failures.get(backendKey(extension)) : null;
        return { ...entry, directory: extension.directory, source: extension.source, ...(extension.exampleProblems.length ? { notes: extension.exampleProblems } : {}),
          ...(entry.backend?.state === 'error' && failure?.output ? { backend: { ...entry.backend, output: failure.output } } : {}) };
      }),
      rejected: this.rejected.map(({ path, code, message, source }) => ({ path, code, message, source })),
      shadowed: this.shadowed,
      directories: this.plugins?.directories() || [],
    };
  }

  // Static checks, no process started: [{ id, level: 'ok'|'warning'|'error', message, hint? }].
  doctor() {
    const checks = [];
    const add = (id, level, message, hint) => checks.push({ id, level, message, ...(hint ? { hint } : {}) });
    for (const directory of this.plugins?.directories() || []) {
      if (directory.exists) continue;
      if (directory.default) checks.push({ id: '', level: 'ok', optional: true, message: `Not used: the plugin folder ${directory.path} has not been created`, hint: 'Create it to install plugins there.' });
      else add('', 'warning', `Plugin directory ${directory.path} does not exist`, `Named by ${directory.source}.`);
    }
    for (const entry of this.rejected) add('', 'error', `${entry.path || entry.source}: ${entry.message}`, 'Fix the manifest field or path, then rescan.');
    for (const entry of this.shadowed) add(entry.id, 'warning', `${entry.path} is not used: ${entry.by} has the same id and comes first`);
    const services = new Map();
    for (const extension of this.extensions.values()) {
      const { backend } = extension;
      if (!extension.enabled) { add(extension.id, 'ok', 'Disabled'); continue; }
      if (extension.incompatible) { add(extension.id, 'error', extension.incompatible, 'Update the viewer, or install a version of the plugin made for this one.'); continue; }
      if (!backend) { add(extension.id, 'ok', 'Ready (no backend)'); continue; }
      const state = this.backendState(extension);
      if (state.state === 'error') { add(extension.id, 'error', state.detail, 'Restart the backend after fixing the cause.'); continue; }
      if (backend.kind === 'command') {
        const program = this.expandValues(extension, 0)(backend.command[0]);
        if (!findExecutable(program, { ...this.environment, ...backend.env })) {
          add(extension.id, 'error', `Backend program ${program} was not found`, backend.command[0].includes('{python}') ? 'Choose the Python the plugins are installed in: vl3d setup --python FILE --write' : 'Check backend.command in its manifest.');
          continue;
        }
      }
      if (backend.service) {
        const first = services.get(backend.service);
        if (!first) services.set(backend.service, extension);
        else if (first.backendText !== extension.backendText) {
          add(extension.id, 'warning', `Declares service ${backend.service} differently from ${first.id}; whichever is used first decides how it starts`, 'Use the same backend block in both manifests.');
          continue;
        }
      }
      add(extension.id, 'ok', state.state === 'ready' ? 'Backend is running' : 'Ready (backend starts on first use)');
    }
    return checks;
  }

  // Resolves a static file of a mounted extension; throws ExtensionError (403/404) otherwise.
  staticFile(id, relativePath) {
    const extension = this.require(id);
    const text = String(relativePath || '');
    const parts = text.split('/');
    if (!text || text.includes('\0') || text.includes('\\') || parts.some((part) => part === '..' || part === '' || part.startsWith('.'))) {
      throw new ExtensionError(403, 'E2022', 'Extension file path is not allowed');
    }
    const candidate = resolve(extension.directory, ...parts);
    if (!within(extension.directory, candidate)) throw new ExtensionError(403, 'E2022', 'Extension file path escapes the extension');
    let real;
    try { real = realpathSync(candidate); } catch { throw new ExtensionError(404, 'E2024', 'Extension file was not found'); }
    if (!within(extension.directory, real)) throw new ExtensionError(403, 'E2022', 'Extension file resolves outside the extension');
    const metadata = statSync(real);
    if (!metadata.isFile()) throw new ExtensionError(404, 'E2024', 'Extension file was not found');
    return { path: real, metadata, contentType: STATIC_TYPES.get(extname(real).toLowerCase()) || 'application/octet-stream' };
  }

  serveStatic(req, res, id, relativePath, headers = {}) {
    const file = this.staticFile(id, relativePath);
    res.writeHead(200, {
      ...headers,
      'content-type': file.contentType,
      'content-length': file.metadata.size,
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = createReadStream(file.path);
    stream.on('error', (error) => res.destroy(error));
    stream.pipe(res);
  }

  expandValues(extension, port) {
    const values = { port: String(port), python: this.python, extensionDir: extension.directory };
    return (text) => String(text).replace(/\{(port|python|extensionDir)\}/g, (_, name) => values[name]);
  }

  fail(key, error) {
    this.failures.set(key, { code: `VL3D-${String(error.code || 'E8010').replace(/^VL3D-/, '')}`, message: error.message, output: error.details?.output || '', at: Date.now() });
  }

  async ensureBackend(extension) {
    const { backend } = extension;
    if (!backend) throw new ExtensionError(404, 'E8010', `Extension ${extension.id} declares no backend`);
    const key = backendKey(extension);
    if (backend.kind === 'url') {
      const url = new URL(backend.url);
      return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80), basePath: url.pathname.replace(/\/$/, '') };
    }
    const running = this.backends.get(key);
    if (running?.ready && running.child.exitCode == null && running.child.signalCode == null) return running.target;
    if (running?.starting) return running.starting;
    if (this.stopping) throw new ExtensionError(503, 'E8010', 'The server is stopping');
    const label = backend.service ? `Service ${backend.service}` : `Extension ${extension.id} backend`;
    const record = { child: null, ready: false, target: null, starting: null, cancelled: false, backendText: extension.backendText };
    this.failures.delete(key);
    record.starting = (async () => {
      const port = await freeLoopbackPort();
      if (record.cancelled) throw new ExtensionError(503, 'E8010', `${label} was stopped while starting`);
      const expandText = this.expandValues(extension, port);
      const argv = backend.command.map(expandText);
      const environment = {
        ...this.environment,
        ...Object.fromEntries(Object.entries(backend.env).map(([name, value]) => [name, expandText(value)])),
        ...(backend.service ? { VL3D_SERVICE_ID: backend.service } : { VL3D_EXTENSION_ID: extension.id }),
        VL3D_EXTENSION_PORT: String(port),
        VL3D_SERVER_URL: this.serverUrl(),
      };
      // The user's own module path stays usable: the manifest's comes first, it does not replace it.
      if (backend.env.PYTHONPATH && this.environment.PYTHONPATH) environment.PYTHONPATH = [environment.PYTHONPATH, this.environment.PYTHONPATH].join(delimiter);
      delete environment.VL3D_EXTENSIONS;
      delete environment.VL3D_PLUGINS;
      const child = spawn(argv[0], argv.slice(1), { cwd: backend.cwd, env: environment, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      record.child = child;
      let output = '';
      const capture = (chunk) => { output = `${output}${chunk}`.slice(-4000); };
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      const exited = new Promise((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
        child.once('error', (error) => resolveExit({ error }));
      });
      child.once('exit', (code, signal) => {
        if (this.backends.get(key) !== record || !record.ready) return;
        this.backends.delete(key);
        record.ready = false;
        this.fail(key, new ExtensionError(502, 'E8010', `${label} exited (code ${code ?? signal}); it starts again on the next request`, { output: output.trim().slice(-1200) }));
      });
      const deadline = Date.now() + BACKEND_START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const outcome = await Promise.race([exited, new Promise((resolveWait) => setTimeout(() => resolveWait(null), 150))]);
        if (record.cancelled) throw new ExtensionError(503, 'E8010', `${label} was stopped while starting`);
        if (outcome) {
          const absent = output.match(/No module named '?([\w.]+)/)?.[1];
          throw new ExtensionError(502, 'E8010', absent
            ? `${label} did not start: ${argv[0]} has no Python package ${absent}. Install the plugin for this Python, or choose the one it is installed in: vl3d setup --python FILE --write`
            : `${label} exited during startup (${outcome.error?.message || `code ${outcome.code ?? outcome.signal}`})`, { output: output.trim().slice(-1200) });
        }
        const health = await probe(port, backend.healthPath);
        if (health && !record.cancelled) {
          record.packs = health.packs || null; // a service may say which plugins it cannot serve
          record.ready = true;
          record.target = { host: '127.0.0.1', port, basePath: '' };
          return record.target;
        }
      }
      this.stopRecord(record);
      throw new ExtensionError(504, 'E8010', `${label} did not become ready within ${BACKEND_START_TIMEOUT_MS / 1000} s`, { output: output.trim().slice(-1200) });
    })();
    this.backends.set(key, record);
    try {
      return await record.starting;
    } catch (error) {
      if (this.backends.get(key) === record) this.backends.delete(key);
      if (!record.cancelled) this.fail(key, error);
      throw error;
    } finally {
      record.starting = null;
    }
  }

  // Restart entry of the plugin manager: stops the process (all plugins of a shared service) and starts it.
  async restartBackend(id) {
    const extension = this.require(id);
    if (!extension.backend) throw new ExtensionError(404, 'E8010', `Extension ${id} declares no backend`);
    const key = backendKey(extension);
    await this.stopBackend(key);
    this.require(id); // it may have been disabled meanwhile
    this.failures.delete(key);
    const target = await this.ensureBackend(extension);
    if (extension.backend.kind === 'url' && !(await probe(target.port, extension.backend.healthPath && `${target.basePath}${extension.backend.healthPath}`, 2000, target.host))) {
      const error = new ExtensionError(502, 'E8010', `${extension.backend.url} does not answer`);
      this.fail(key, error);
      throw error;
    }
    if (extension.backend.kind === 'url') this.contacted.add(key);
    return target;
  }

  async proxy(req, res, id, rest, search, headers = {}) {
    const extension = this.require(id);
    // On a shared service every plugin has its own path prefix (its id), so features cannot collide.
    await this.forward(req, res, extension, extension.backend?.service ? `${id}/${rest || ''}` : rest, search, headers, `/api/ext/${id}`, id);
  }

  // The root of a shared service (/health, /session, /jobs, …), for any enabled plugin that uses it.
  async proxyService(req, res, service, rest, search, headers = {}) {
    const extension = this.usersOf(`service:${service}`)[0];
    if (!extension) throw new ExtensionError(404, 'E2024', `No enabled plugin uses a service ${service}`);
    await this.forward(req, res, extension, rest, search, headers, `/api/services/${service}`, '');
  }

  async forward(req, res, extension, rest, search, headers, prefix, id) {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > PROXY_BODY_LIMIT_BYTES) throw new ExtensionError(413, 'E4004', 'Extension request body is too large');
    const label = extension.backend?.service ? `Service ${extension.backend.service}` : `Extension ${extension.id} backend`;
    const segments = String(rest || '').split('/');
    if (extension.backend?.service && segments.some((part) => part === '..' || part === '.')) throw new ExtensionError(403, 'E2022', 'Service path is not allowed');
    const target = await this.ensureBackend(extension);
    const path = `${target.basePath}/${segments.map(encodeURIComponent).join('/')}${search || ''}`;
    await new Promise((resolveProxy, rejectProxy) => {
      const external = extension.backend.kind === 'url' ? backendKey(extension) : '';
      const upstream = httpRequest({
        host: target.host,
        port: target.port,
        method: req.method,
        path,
        headers: filteredHeaders(req.headers, {
          host: `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`,
          'x-forwarded-prefix': prefix,
          ...(id ? { 'x-vl3d-extension': id } : {}),
        }),
        timeout: PROXY_TIMEOUT_MS,
      }, (response) => {
        if (external) { this.contacted.add(external); this.failures.delete(external); }
        res.writeHead(response.statusCode || 502, {
          ...headers,
          'cache-control': 'no-store',
          ...filteredHeaders(response.headers),
        });
        response.pipe(res);
        response.once('end', resolveProxy);
        response.once('error', rejectProxy);
      });
      upstream.once('timeout', () => upstream.destroy(new ExtensionError(504, 'E8010', `${label} timed out`)));
      upstream.once('error', (error) => {
        const reported = error instanceof ExtensionError ? error : new ExtensionError(502, 'E8010', `${label} is unavailable: ${error.message}`);
        if (external) this.fail(external, reported);
        rejectProxy(reported);
      });
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > PROXY_BODY_LIMIT_BYTES) {
          req.unpipe(upstream);
          upstream.destroy(new ExtensionError(413, 'E4004', 'Extension request body is too large'));
          req.resume();
        }
      });
      req.pipe(upstream);
    });
  }

  stopRecord(record, signal = 'SIGTERM') {
    const child = record?.child;
    if (!child || child.exitCode != null || child.signalCode != null) return;
    try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
  }

  // Ends one backend and waits until its process is gone.
  async stopBackend(key) {
    const record = this.backends.get(key);
    if (!record) return;
    record.cancelled = true;
    record.ready = false;
    this.backends.delete(key);
    const { child } = record;
    if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
    const gone = new Promise((resolveExit) => child.once('exit', resolveExit));
    this.stopRecord(record);
    const timer = setTimeout(() => this.stopRecord(record, 'SIGKILL'), BACKEND_STOP_GRACE_MS);
    await gone;
    clearTimeout(timer);
  }

  stopAll(signal = 'SIGTERM') {
    this.stopping = true;
    for (const record of this.backends.values()) this.stopRecord(record, signal);
  }
}
