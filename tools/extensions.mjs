// Extension mounts for tools/server.mjs: discovery, static files, reverse proxy and lazily started backends.
// Only directories the user mounts explicitly (--extension, VL3D_EXTENSIONS, config `extensions`) are
// served; backend commands come only from those manifests and only ever listen on loopback.
import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync, createReadStream } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const EXTENSION_MANIFEST = 'vl3d-extension.json';
export const EXTENSION_API_VERSION = 1;
export const PROXY_BODY_LIMIT_BYTES = 256 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 64 * 1024;
const BACKEND_START_TIMEOUT_MS = 30 * 1000;
const PROXY_TIMEOUT_MS = 15 * 60 * 1000;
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
  const candidates = [environment.VL3D_PYTHON, config?.native?.nativePython, config?.nativePython, config?.tools?.python, config?.python];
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

function normalizeBackend(backend, directory) {
  if (backend == null) return null;
  if (typeof backend !== 'object' || Array.isArray(backend)) throw new ExtensionError(400, 'E2024', 'backend must be an object');
  const healthPath = backend.healthPath == null ? '' : String(backend.healthPath);
  if (healthPath && !healthPath.startsWith('/')) throw new ExtensionError(400, 'E2024', 'backend.healthPath must start with /');
  if (backend.url != null) {
    const url = validBackendUrl(backend.url);
    if (!url) throw new ExtensionError(400, 'E2024', 'backend.url must be an http:// URL on 127.0.0.1, localhost or [::1]');
    return { kind: 'url', url: url.href.replace(/\/$/, ''), healthPath };
  }
  if (!Array.isArray(backend.command) || !backend.command.length || backend.command.some((part) => typeof part !== 'string' || !part || part.includes('\0'))) {
    throw new ExtensionError(400, 'E2024', 'backend needs either url or a non-empty command array of strings');
  }
  // `{extensionDir}` may start cwd; the result must still be inside the extension directory.
  const cwdText = backend.cwd == null ? '.' : String(backend.cwd);
  const expandedCwd = cwdText.replace(/^\{extensionDir\}(?=\/|$)/, '.').replace(/^\.\/?$/, '.');
  if (/\{(?:python|port)\}/.test(expandedCwd)) throw new ExtensionError(400, 'E2024', 'backend.cwd may only use the {extensionDir} placeholder');
  const cwd = expandedCwd === '.' ? directory : join(directory, relativeInside(expandedCwd.replace(/^\.\//, ''), 'backend.cwd'));
  let realCwd;
  try { realCwd = realpathSync(cwd); } catch { throw new ExtensionError(400, 'E2024', 'backend.cwd does not exist'); }
  if (!within(directory, realCwd) || !statSync(realCwd).isDirectory()) throw new ExtensionError(400, 'E2024', 'backend.cwd must be a directory inside the extension');
  const env = {};
  if (backend.env != null) {
    if (typeof backend.env !== 'object' || Array.isArray(backend.env)) throw new ExtensionError(400, 'E2024', 'backend.env must be an object of strings');
    for (const [key, value] of Object.entries(backend.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') throw new ExtensionError(400, 'E2024', `backend.env.${key} must be a string`);
      env[key] = value;
    }
  }
  return { kind: 'command', command: [...backend.command], cwd: realCwd, env, healthPath };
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

export function loadExtensionManifest(path) {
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
    version: String(manifest.version || '0.0.0').slice(0, 40),
    apiVersion,
    entry,
    directory,
    backend: normalizeBackend(manifest.backend, directory),
    ...normalizeModesDeclaration(manifest, id),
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

function probe(port, healthPath, timeoutMs = 1000) {
  return new Promise((resolveProbe) => {
    if (!healthPath) {
      const socket = netConnect({ host: '127.0.0.1', port });
      const done = (ok) => { socket.destroy(); resolveProbe(ok); };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      return;
    }
    const req = httpRequest({ host: '127.0.0.1', port, path: healthPath, method: 'GET', timeout: timeoutMs }, (res) => {
      res.resume();
      resolveProbe(res.statusCode >= 200 && res.statusCode < 300);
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

export class ExtensionRegistry {
  constructor(requests = [], options = {}) {
    // `{python}` in backend commands: VL3D_PYTHON, then the configured native/tools Python, then python3.
    this.python = options.python || 'python3';
    this.extensions = new Map();
    this.rejected = [];
    this.backends = new Map();
    this.log = options.log || ((message) => process.stderr.write(`${message}\n`));
    this.environment = options.environment || process.env;
    this.serverUrl = options.serverUrl || (() => '');
    for (const request of requests) {
      if (request.error) { this.reject(request, new ExtensionError(400, 'E2024', request.error)); continue; }
      try {
        const extension = loadExtensionManifest(request.path);
        const clash = extension.modes.find((mode) => [...this.extensions.values()].some((other) => other.modes.some((entry) => entry.id === mode.id)));
        if (clash) throw new ExtensionError(409, 'E2024', `Mode id ${clash.id} is already declared by another mounted extension`);
        if (this.extensions.has(extension.id)) {
          throw new ExtensionError(409, 'E2024', `Extension id ${extension.id} is already mounted from ${this.extensions.get(extension.id).directory}`);
        }
        this.extensions.set(extension.id, { ...extension, source: request.source });
      } catch (error) {
        this.reject(request, error);
      }
    }
  }

  reject(request, error) {
    const entry = { path: request.path, source: request.source, code: `VL3D-${String(error.code || 'E2024').replace(/^VL3D-/, '')}`, message: error.message };
    this.rejected.push(entry);
    this.log(`VL3D extension mount rejected (${entry.code}): ${entry.path || entry.source}: ${entry.message}`);
  }

  get size() { return this.extensions.size; }

  publicList() {
    return {
      apiVersion: EXTENSION_API_VERSION,
      extensions: [...this.extensions.values()].map((extension) => ({
        id: extension.id,
        name: extension.name,
        version: extension.version,
        apiVersion: extension.apiVersion,
        entry: `/ext/${encodeURIComponent(extension.id)}/${extension.entry.split('/').map(encodeURIComponent).join('/')}`,
        hasBackend: Boolean(extension.backend),
        activation: extension.activation,
        modes: extension.modes,
        provides: extension.provides,
      })),
      rejected: this.rejected.map(({ code, message, source }) => ({ code, message, source })),
    };
  }

  // Resolves a static file of a mounted extension; throws ExtensionError (403/404) otherwise.
  staticFile(id, relativePath) {
    const extension = this.extensions.get(id);
    if (!extension) throw new ExtensionError(404, 'E2024', `No extension ${id} is mounted`);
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

  async ensureBackend(extension) {
    const backend = extension.backend;
    if (!backend) throw new ExtensionError(404, 'E8010', `Extension ${extension.id} declares no backend`);
    if (backend.kind === 'url') {
      const url = new URL(backend.url);
      return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 80), basePath: url.pathname.replace(/\/$/, '') };
    }
    const running = this.backends.get(extension.id);
    if (running?.ready && running.child.exitCode == null && running.child.signalCode == null) return running.target;
    if (running?.starting) return running.starting;
    const record = { child: null, ready: false, target: null, starting: null };
    record.starting = (async () => {
      const port = await freeLoopbackPort();
      const values = { port: String(port), python: this.python, extensionDir: extension.directory };
      const expand = (text) => String(text).replace(/\{(port|python|extensionDir)\}/g, (_, name) => values[name]);
      const argv = backend.command.map(expand);
      const environment = {
        ...this.environment,
        ...Object.fromEntries(Object.entries(backend.env).map(([key, value]) => [key, expand(value)])),
        VL3D_EXTENSION_ID: extension.id,
        VL3D_EXTENSION_PORT: String(port),
        VL3D_SERVER_URL: this.serverUrl(),
      };
      delete environment.VL3D_EXTENSIONS;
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
      child.once('exit', () => { if (this.backends.get(extension.id) === record) this.backends.delete(extension.id); });
      const deadline = Date.now() + BACKEND_START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        const outcome = await Promise.race([exited, new Promise((resolveWait) => setTimeout(() => resolveWait(null), 150))]);
        if (outcome) {
          throw new ExtensionError(502, 'E8010', `Extension ${extension.id} backend exited during startup (${outcome.error?.message || `code ${outcome.code ?? outcome.signal}`})`, { output: output.trim().slice(-1200) });
        }
        if (await probe(port, backend.healthPath)) {
          record.ready = true;
          record.target = { host: '127.0.0.1', port, basePath: '' };
          return record.target;
        }
      }
      this.stopRecord(record);
      throw new ExtensionError(504, 'E8010', `Extension ${extension.id} backend did not become ready within ${BACKEND_START_TIMEOUT_MS / 1000} s`, { output: output.trim().slice(-1200) });
    })();
    this.backends.set(extension.id, record);
    try {
      return await record.starting;
    } catch (error) {
      if (this.backends.get(extension.id) === record) this.backends.delete(extension.id);
      throw error;
    } finally {
      record.starting = null;
    }
  }

  async proxy(req, res, id, rest, search, headers = {}) {
    const extension = this.extensions.get(id);
    if (!extension) throw new ExtensionError(404, 'E2024', `No extension ${id} is mounted`);
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > PROXY_BODY_LIMIT_BYTES) throw new ExtensionError(413, 'E4004', 'Extension request body is too large');
    const target = await this.ensureBackend(extension);
    const path = `${target.basePath}/${String(rest || '').split('/').map(encodeURIComponent).join('/')}${search || ''}`;
    await new Promise((resolveProxy, rejectProxy) => {
      const upstream = httpRequest({
        host: target.host,
        port: target.port,
        method: req.method,
        path,
        headers: filteredHeaders(req.headers, {
          host: `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`,
          'x-forwarded-prefix': `/api/ext/${id}`,
          'x-vl3d-extension': id,
        }),
        timeout: PROXY_TIMEOUT_MS,
      }, (response) => {
        res.writeHead(response.statusCode || 502, {
          ...headers,
          'cache-control': 'no-store',
          ...filteredHeaders(response.headers),
        });
        response.pipe(res);
        response.once('end', resolveProxy);
        response.once('error', rejectProxy);
      });
      upstream.once('timeout', () => upstream.destroy(new ExtensionError(504, 'E8010', `Extension ${id} backend timed out`)));
      upstream.once('error', (error) => rejectProxy(error instanceof ExtensionError ? error
        : new ExtensionError(502, 'E8010', `Extension ${id} backend is unavailable: ${error.message}`)));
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

  stopAll(signal = 'SIGTERM') {
    for (const record of this.backends.values()) this.stopRecord(record, signal);
  }
}
