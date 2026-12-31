#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import {
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { createServer } from 'node:http';
import {
  accessSync,
  chmodSync,
  chownSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { freemem, tmpdir, totalmem } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  buildCatalog,
  configuredPdkProfiles,
  configuredViews,
  decorateOaCacheEntry,
  expandPath,
  entryKey,
  layoutKey,
  loadProjectConfig,
  OA_RESOURCE_PRESETS,
  resolveCdsLib,
  parseCdsLibraries,
  resolveCadenceEnvironment,
  resolveOaExportPolicy,
  resolveOaViewSource,
  validOaName,
  writeManifest,
} from './layout_catalog.mjs';
import {
  LibrarySessionStore,
  resolveSessionCadenceEnvironment,
} from './library_sessions.mjs';
import {
  ensurePrivateDirectory,
  findExecutable,
  resolveRuntimePaths,
} from './runtime_paths.mjs';
import { errorPayload, getErrorDefinition } from './error_catalog.mjs';
import { TraceService, TRACE_REQUEST_MAX_BYTES } from './trace_service.mjs';
import { createExtensionRegistry } from './plugins.mjs';
import { USER_DATA_MAX_BYTES, UserDataStore } from './user_data.mjs';
import { ExportRequests, LayoutWatch, fileState, importStateFile, pathDigest } from './layout_watch.mjs';
import { parseJsonBuffer, regularFileBuffer, runStageTask } from './layout_stage.mjs';
import { STREAM_PACKAGES, TRACE_PACKAGES, createPythonChoice, installCommand, missingPackages, pythonCandidates } from './python_choice.mjs';

const JSON_MAX_BYTES = 384 * 1024 * 1024;
const GZIP_MAX_BYTES = 128 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const STREAM_INPUT_MAX_BYTES = 1024 * 1024 * 1024;
const ADOPT_MIN_BYTES = 1024 * 1024;
const STREAM_REQUEST_MAX_BYTES = 128 * 1024;
const LOCK_TIMEOUT_SECONDS = 60;
const EXPORT_TIMEOUT_MS = 15 * 60 * 1000;
const PICKER_TIMEOUT_MS = 30 * 60 * 1000;
const STREAM_TIMEOUT_MS = 15 * 60 * 1000;
const CONTROL_LINE_MAX_BYTES = 1024;
const OPERATION_TTL_MS = 30 * 60 * 1000;
const MAX_OPERATIONS = 32;
const STREAM_PROFILE_MAX_DIRECTORIES = 16;
const STREAM_PROFILE_MAX_DIRECTORY_ENTRIES = 256;
const STREAM_PROFILE_MAX_FILES = 64;
const STREAM_PROFILE_MAX_FILE_BYTES = 1024 * 1024;
const STREAM_PROFILE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const STREAM_RESOURCE_PRESETS = Object.freeze({
  low: Object.freeze({ maxDepth: 6, maxShapes: 100000 }),
  balanced: Object.freeze({ maxDepth: 8, maxShapes: 200000 }),
  large: Object.freeze({ maxDepth: 16, maxShapes: 1000000 }),
});
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function optionValue(args, index, option) {
  if (index + 1 >= args.length) throw new Error(`Missing value for ${option}`);
  return args[index + 1];
}

const args = process.argv.slice(2);
const opts = {
  root: '.',
  host: '127.0.0.1',
  port: 5177,
  enableOa: false,
  dataDir: null,
  stateDir: null,
  strictSymlinks: null,
  resourceMode: null,
  nativePrivate: false,
  authFd: null,
  parentFd: null,
  extensions: [],
  plugins: [],
};
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--root') opts.root = optionValue(args, index++, arg);
  else if (arg === '--host') opts.host = optionValue(args, index++, arg);
  else if (arg === '--port') opts.port = Number(optionValue(args, index++, arg));
  else if (arg === '--enable-oa') opts.enableOa = true;
  else if (arg === '--data-dir') opts.dataDir = optionValue(args, index++, arg);
  else if (arg === '--state-dir') opts.stateDir = optionValue(args, index++, arg);
  else if (arg === '--strict-symlinks') opts.strictSymlinks = true;
  else if (arg === '--allow-safe-symlinks') opts.strictSymlinks = false;
  else if (arg === '--resource-mode') opts.resourceMode = optionValue(args, index++, arg);
  else if (arg === '--native-private') opts.nativePrivate = true;
  else if (arg === '--auth-fd') opts.authFd = Number(optionValue(args, index++, arg));
  else if (arg === '--parent-fd') opts.parentFd = Number(optionValue(args, index++, arg));
  else if (arg === '--extension') opts.extensions.push(optionValue(args, index++, arg));
  else if (arg === '--plugins') opts.plugins.push(optionValue(args, index++, arg));
  else throw new Error(`Unknown option: ${arg}`);
}
if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
  throw new Error('--port must be an integer from 0 through 65535');
}

function isLoopbackBind(host) {
  return ['127.0.0.1', '::1', 'localhost'].includes(String(host).toLowerCase());
}

if (opts.enableOa && !isLoopbackBind(opts.host)) {
  throw new Error('Refusing to enable OA loading on a non-loopback bind address');
}
if (opts.nativePrivate && !isLoopbackBind(opts.host)) {
  throw new Error('Refusing native private mode on a non-loopback bind address');
}
if (opts.nativePrivate && (
  !Number.isInteger(opts.authFd) || opts.authFd < 3
  || !Number.isInteger(opts.parentFd) || opts.parentFd < 3
)) {
  throw new Error('--native-private requires --auth-fd and --parent-fd values of 3 or greater');
}
if (!opts.nativePrivate && (opts.authFd != null || opts.parentFd != null)) {
  throw new Error('--auth-fd and --parent-fd require --native-private');
}
const root = realpathSync(resolve(opts.root));
const publicRoot = realpathSync(resolve(root, 'public'));
const { config: startupConfig } = loadProjectConfig(root);
const startupCadenceEnv = resolveCadenceEnvironment(root, startupConfig);
const runtimePaths = resolveRuntimePaths(root, process.env, {
  dataRoot: opts.dataDir || process.env.VL3D_DATA_DIR || startupConfig.dataDir,
  stateDirectory: opts.stateDir || process.env.VL3D_STATE_DIR || startupConfig.stateDir,
});
const dataRoot = ensurePrivateDirectory(runtimePaths.dataRoot);
const stateRoot = ensurePrivateDirectory(runtimePaths.stateDirectory);
const exportPolicy = resolveOaExportPolicy(
  startupConfig, process.env, opts.resourceMode ? { resourceMode: opts.resourceMode } : {},
);
const startupPdkProfiles = configuredPdkProfiles(root, startupConfig, process.env);
const startupStreamLayerMapValue = process.env.VL3D_STREAM_LAYER_MAP || startupConfig.streamLayerMap;
const startupStreamLayerMap = startupStreamLayerMapValue
  ? expandPath(startupStreamLayerMapValue, root, process.env) : null;
const pythonExecutable = findExecutable(process.env.VL3D_PYTHON || 'python3');
const pythonWith = createPythonChoice({ candidates: pythonCandidates(process.env, startupConfig) });
if (opts.enableOa && !pythonExecutable) {
  throw new Error('Python 3 is required for OA loading; set VL3D_PYTHON to an executable path');
}
const manifestPath = join(dataRoot, 'manifest.json');
const manifestLockPath = `${manifestPath}.lock`;
const strictSymlinks = opts.strictSymlinks ?? startupConfig.strictSymlinks === true;
const startupAdvancedSettings = Object.freeze({
  libraryName: startupConfig.libraryName || '',
  cdsLib: process.env.VL3D_CDS_LIB || startupConfig.cdsLib || '',
  cadenceEnv: startupCadenceEnv || '',
  views: [...configuredViews(startupConfig)],
  pdkProfile: startupPdkProfiles.profile || '',
  pdkProfileDirs: startupPdkProfiles.directories,
  streamLayerMap: startupStreamLayerMap || '',
  strictSymlinks,
  resourceMode: exportPolicy.resourceMode,
});
const librarySessions = new LibrarySessionStore(root, {
  dataRoot,
  exportPolicy,
  pdkProfiles: startupPdkProfiles,
  strictSymlinks,
});
// Extension mounts: --extension (repeatable) > VL3D_EXTENSIONS > config `extensions` (docs/EXTENSION_API.md), then
// plugin directories: --plugins (repeatable) > VL3D_PLUGINS > config `plugins` >
// `vl3d plugins add` > the user's plugin folder > <data dir>/plugins (docs/PLUGINS.md).
const extensionRegistry = createExtensionRegistry({
  extensions: opts.extensions, plugins: opts.plugins, config: startupConfig, root, dataRoot,
  configDirectory: runtimePaths.configDirectory,
  serverUrl: () => (listeningPort ? `http://127.0.0.1:${listeningPort}` : ''),
});
const userData = new UserDataStore(runtimePaths.configDirectory);
const acceptedHosts = new Set();
const types = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.svg', 'image/svg+xml'],
  ['.wasm', 'application/wasm'],
]);
const compressible = new Set(['.html', '.js', '.mjs', '.css', '.json', '.map', '.svg']);
let activeExportKey = '';
let activeStreamImport = '';
const activeProcessGroups = new Set();
const cadenceEnvironmentCache = new Map();
const operations = new Map();
let shutdownState = null;
let server;
let serverListening = false;
let listeningPort = null;
let privateBearerToken = null;
let parentPipeEnded = false;
const controlStreams = [];
const traceService = new TraceService({
  root, stateRoot, pythonExecutable, pythonWith, runBuffered, sourceRecord: streamSourceRecord,
  assertSnapshot: assertStreamSourceSnapshot, readRegular: regularFileBuffer, codedError,
  environment: () => cleanEnvironment(accountForUid(typeof process.getuid === 'function' ? process.getuid() : 0), false),
});

function acceptedHostValues(port) {
  return [
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ];
}

function updateAcceptedHosts(port) {
  acceptedHosts.clear();
  for (const host of acceptedHostValues(port)) acceptedHosts.add(host);
}

function controlStream(fd) {
  const stream = createReadStream(null, { fd, autoClose: false });
  controlStreams.push(stream);
  return stream;
}

function readControlToken(stream) {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffered = Buffer.alloc(0);
    let settled = false;
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('error', onError);
      stream.off('end', onEnd);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };
    const onError = (error) => fail(new Error(`Cannot read native control pipe: ${error.message}`));
    const onEnd = () => fail(new Error('Native control pipe ended before the bearer token was received'));
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > CONTROL_LINE_MAX_BYTES) {
        fail(new Error('Native control token exceeds the protocol limit'));
        return;
      }
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) return;
      const remainder = buffered.subarray(newline + 1);
      if (remainder.toString('utf8').trim()) {
        fail(new Error('Native control pipe contains unexpected startup data'));
        return;
      }
      const token = buffered.subarray(0, newline).toString('utf8').replace(/\r$/, '');
      if (token.length < 32 || token.length > 512 || /[\s\0]/.test(token)) {
        fail(new Error('Native control token is invalid'));
        return;
      }
      settled = true;
      cleanup();
      stream.pause();
      resolvePromise(token);
    };
    stream.on('data', onData);
    stream.once('error', onError);
    stream.once('end', onEnd);
  });
}

function parentControlEnded() {
  if (parentPipeEnded) return;
  parentPipeEnded = true;
  if (serverListening && !shutdownState) beginShutdown('PARENT_EOF');
}

function watchParentControl(stream) {
  stream.once('end', parentControlEnded);
  stream.once('close', parentControlEnded);
  stream.once('error', parentControlEnded);
  stream.resume();
}

async function initializeNativeControl() {
  if (!opts.nativePrivate) return;
  const authStream = controlStream(opts.authFd);
  privateBearerToken = await readControlToken(authStream);
  if (opts.parentFd === opts.authFd) {
    watchParentControl(authStream);
  } else {
    watchParentControl(controlStream(opts.parentFd));
  }
}

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* The child already exited. */ }
  }
}

function finishShutdownIfReady() {
  if (!shutdownState || !shutdownState.serverClosed || activeProcessGroups.size) return;
  clearTimeout(shutdownState.timer);
  process.exit(shutdownState.code);
}

function securityHeaders(extraHeaders = {}) {
  return {
    'content-security-policy': CSP,
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    ...extraHeaders,
  };
}

function send(res, code, text, extraHeaders = {}) {
  res.writeHead(code, securityHeaders({
    'content-type': 'text/plain; charset=utf-8',
    ...extraHeaders,
  }));
  res.end(text);
}

function sendJson(res, code, payload, extraHeaders = {}) {
  const encoded = JSON.stringify(payload);
  res.writeHead(code, securityHeaders({
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(encoded),
    'cache-control': 'no-store',
    ...extraHeaders,
  }));
  res.end(encoded);
}

function sendEmpty(res, code, extraHeaders = {}) {
  res.writeHead(code, securityHeaders({
    'cache-control': 'no-store',
    'content-length': 0,
    ...extraHeaders,
  }));
  res.end();
}

function codedError(status, code, message, details = null) {
  const error = new Error(message);
  error.status = status;
  error.code = getErrorDefinition(code).code;
  if (details) error.details = details;
  return error;
}

function sendApiError(res, status, error, fallbackCode = 'E9001') {
  sendJson(res, status, errorPayload(error, fallbackCode));
}

function redirect(res, location) {
  res.writeHead(302, securityHeaders({
    location,
    'cache-control': 'no-store',
    'content-length': 0,
  }));
  res.end();
}

function isWithin(base, filePath) {
  const rel = relative(base, filePath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isWithinRoot(filePath) {
  return isWithin(root, filePath);
}

function isAllowedPublicFile(filePath) {
  return isWithin(publicRoot, filePath)
    || isWithin(dataRoot, filePath);
}

function acceptsGzip(headerValue) {
  let wildcardQuality = null;
  let gzipQuality = null;
  String(headerValue || '').split(',').forEach((entry) => {
    const parts = entry.trim().split(';');
    const encoding = parts.shift().trim().toLowerCase();
    let quality = 1;
    parts.forEach((parameter) => {
      const match = parameter.trim().match(/^q=([0-9.]+)$/i);
      if (match) quality = Number(match[1]);
    });
    if (encoding === 'gzip') gzipQuality = quality;
    else if (encoding === '*') wildcardQuality = quality;
  });
  if (gzipQuality != null) return gzipQuality > 0;
  return wildcardQuality != null && wildcardQuality > 0;
}

function cacheControl(pathname) {
  if (pathname.endsWith('/public/data/manifest.json')) return 'no-store';
  if (pathname.includes('/public/vendor/')) return 'public, max-age=86400, immutable';
  if (pathname.includes('/public/data/')) return 'public, max-age=0, must-revalidate';
  return 'public, max-age=0, must-revalidate';
}

function weakEtag(metadata) {
  return `W/"${metadata.size.toString(16)}-${Math.trunc(metadata.mtimeMs).toString(16)}"`;
}

function isLoopback(address) {
  const normalized = String(address || '').replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1';
}

function validHostRequest(req) {
  return acceptedHosts.has(String(req.headers.host || '').toLowerCase());
}

function validFetchSite(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  return !site || ['none', 'same-origin', 'same-site'].includes(site);
}

function sameOriginRequest(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:'
      && parsed.host.toLowerCase() === String(req.headers.host || '').toLowerCase()
      && acceptedHosts.has(parsed.host.toLowerCase());
  } catch {
    return false;
  }
}

function privateRoute(pathname) {
  return pathname.startsWith('/api/')
    || pathname === '/public/data'
    || pathname.startsWith('/public/data/');
}

function validBearerRequest(req) {
  if (!opts.nativePrivate || !privateBearerToken) return true;
  const match = String(req.headers.authorization || '').match(/^Bearer ([^\s]+)$/i);
  if (!match) return false;
  const supplied = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(privateBearerToken, 'utf8');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readJsonBody(req, maximumBytes = 4096) {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim();
  if (contentType !== 'application/json') {
    throw codedError(415, 'E9003', 'Expected application/json');
  }
  const declaredLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw codedError(413, 'E4004', 'Request body is too large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maximumBytes) {
      throw codedError(413, 'E4004', 'Request body is too large');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw codedError(400, 'E9003', 'Invalid JSON request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw codedError(400, 'E9003', 'JSON request must be an object');
  }
  return body;
}

function publicCatalog(catalog) {
  return {
    apiVersion: 1,
    oaEnabled: opts.enableOa,
    oaAvailable: Boolean(opts.enableOa && catalog.cadenceEnv && catalog.libraries.size),
    activeExportKey,
    exportPolicy: catalog.exportPolicy || exportPolicy,
    layouts: catalog.layouts.map((layout) => ({
      key: layout.key,
      library: layout.library,
      cell: layout.cell,
      view: layout.view,
      cacheState: layout.cacheState,
      sourceType: layout.sourceType,
      entry: layout.entry,
    })),
  };
}

async function currentCatalog(overrides = {}) {
  const cadenceEnv = overrides.cadenceEnv || startupCadenceEnv;
  const environment = overrides.environment || withOwnSettings(await captureCadenceEnvironment(cadenceEnv));
  return buildCatalog(root, { ...overrides, cadenceEnv, environment }, { dataRoot, exportPolicy });
}

function accountForUid(uid) {
  try {
    for (const line of readFileSync('/etc/passwd', 'utf8').split(/\r?\n/)) {
      const fields = line.split(':');
      if (Number(fields[2]) === uid) return { name: fields[0], gid: Number(fields[3]), home: fields[5] || tmpdir() };
    }
  } catch {
    // Minimal containers may not expose a conventional passwd file.
  }
  return { name: String(uid), home: tmpdir() };
}

function cleanEnvironment(account, includeLicense = false) {
  const environment = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: account.home,
    USER: account.name,
    LOGNAME: account.name,
    LANG: process.env.LANG || 'C',
    LC_ALL: process.env.LC_ALL || process.env.LANG || 'C',
  };
  if (process.env.LC_CTYPE) environment.LC_CTYPE = process.env.LC_CTYPE;
  if (includeLicense) {
    for (const name of ['CDS_LIC_FILE', 'LM_LICENSE_FILE']) {
      if (process.env[name]) environment[name] = process.env[name];
    }
  }
  for (const [name, value] of Object.entries(environment)) {
    if (String(value).includes('\0') || /[\r\n]/.test(String(value))) {
      throw new Error(`Unsafe child environment value: ${name}`);
    }
  }
  return environment;
}

function localDisplaySocket(display) {
  const match = String(display || '').match(/^:(\d+)(?:\.\d+)?$/);
  if (!match) return null;
  const path = `/tmp/.X11-unix/X${match[1]}`;
  try {
    return lstatSync(path).isSocket() ? path : null;
  } catch {
    return null;
  }
}

function readableXauthority(candidate, uid) {
  if (!candidate || !isAbsolute(candidate)) return null;
  try {
    const canonical = realpathSync(candidate);
    const metadata = statSync(canonical);
    if (!metadata.isFile() || metadata.uid !== uid || metadata.size > 1024 * 1024) return null;
    accessSync(canonical, constants.R_OK);
    return canonical;
  } catch {
    return null;
  }
}

function procGuiCandidates(uid) {
  const candidates = [];
  let processIds = [];
  try {
    processIds = readdirSync('/proc').filter((name) => /^\d+$/.test(name)).slice(0, 4096);
  } catch {
    return candidates;
  }
  for (const processId of processIds) {
    const environmentPath = `/proc/${processId}/environ`;
    try {
      const processMetadata = statSync(`/proc/${processId}`);
      const environmentMetadata = statSync(environmentPath);
      if (processMetadata.uid !== uid || environmentMetadata.size > 256 * 1024) continue;
      const environment = Object.fromEntries(readFileSync(environmentPath)
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .map((entry) => {
          const separator = entry.indexOf('=');
          return separator > 0 ? [entry.slice(0, separator), entry.slice(separator + 1)] : ['', ''];
        })
        .filter(([name]) => name));
      if (!localDisplaySocket(environment.DISPLAY)) continue;
      candidates.push(environment);
      if (candidates.length >= 16) break;
    } catch {
      // Processes may exit or hide their environment while being inspected.
    }
  }
  return candidates;
}

function discoverPickerExecutable() {
  const configured = process.env.VL3D_PICKER || process.env.VL3D_FILE_PICKER;
  const candidates = configured ? [configured] : ['zenity', 'yad', 'kdialog'];
  for (const candidate of candidates) {
    const executable = findExecutable(candidate);
    if (!executable) continue;
    const provider = executable.includes('kdialog')
      ? 'kdialog'
      : executable.includes('yad') ? 'yad' : 'zenity';
    return { executable, provider };
  }
  return null;
}

function discoverPickerEnvironment() {
  if (typeof process.getuid !== 'function' || process.getuid() === 0) {
    return { available: false, reason: 'The native picker requires a non-root server process' };
  }
  const pickerCommand = discoverPickerExecutable();
  if (!pickerCommand) return {
    available: false,
    reason: 'No supported graphical picker was found (zenity, yad, or kdialog)',
  };
  const uid = process.getuid();
  const account = accountForUid(uid);
  const candidates = [process.env, ...procGuiCandidates(uid)];
  try {
    for (const name of readdirSync('/tmp/.X11-unix').filter((entry) => /^X\d+$/.test(entry)).sort()) {
      candidates.push({ DISPLAY: `:${name.slice(1)}` });
    }
  } catch {
    // A headless host has no X11 socket directory.
  }
  for (const candidate of candidates) {
    if (!localDisplaySocket(candidate.DISPLAY)) continue;
    const xauthority = readableXauthority(candidate.XAUTHORITY, uid)
      || readableXauthority(join(account.home, '.Xauthority'), uid);
    const environment = cleanEnvironment(account, false);
    environment.DISPLAY = candidate.DISPLAY;
    if (xauthority) environment.XAUTHORITY = xauthority;
    const expectedBus = `/run/user/${uid}/bus`;
    if (candidate.DBUS_SESSION_BUS_ADDRESS === `unix:path=${expectedBus}`) {
      try {
        if (lstatSync(expectedBus).isSocket()) {
          environment.DBUS_SESSION_BUS_ADDRESS = candidate.DBUS_SESSION_BUS_ADDRESS;
        }
      } catch {
        // Zenity can operate without the session bus.
      }
    }
    return {
      available: true,
      provider: pickerCommand.provider,
      executable: pickerCommand.executable,
      display: candidate.DISPLAY,
      environment,
    };
  }
  return { available: false, reason: 'No usable same-user X11 graphical session was found' };
}

function runNativePicker(mode) {
  const picker = discoverPickerEnvironment();
  if (!picker.available) throw codedError(409, 'E2019', picker.reason);
  picker.environment.LANG = 'C';
  picker.environment.LC_ALL = 'C';
  let activeWindow = '';
  const xpropExecutable = findExecutable(process.env.VL3D_XPROP || 'xprop', picker.environment);
  try {
    const result = spawnSync(xpropExecutable, ['-root', '_NET_ACTIVE_WINDOW'], {
      encoding: 'utf8',
      env: picker.environment,
      timeout: 1000,
    });
    const windowHex = result.stdout.match(/window id # (0x[0-9a-f]+)/i)?.[1] || '';
    activeWindow = windowHex && windowHex !== '0x0' ? BigInt(windowHex).toString(10) : '';
  } catch {
    activeWindow = '';
  }
  const parentArgs = activeWindow ? [`--attach=${activeWindow}`, '--modal'] : [];
  const pickerArgs = picker.provider === 'kdialog'
    ? mode === 'cdsLib'
      ? ['--getopenfilename', picker.environment.HOME, 'cds.lib lib.defs', 'Select cds.lib or lib.defs']
      : ['--getexistingdirectory', picker.environment.HOME, 'Select OA library or project directory']
    : mode === 'cdsLib'
      ? ['--file-selection', ...parentArgs, '--title=Select cds.lib or lib.defs', '--file-filter=Cadence library files | cds.lib lib.defs']
      : ['--file-selection', '--directory', ...parentArgs, '--title=Select OA library or project directory'];
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(picker.executable, pickerArgs, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: picker.environment,
    });
    activeProcessGroups.add(child.pid);
    let stdout = '';
    let stderr = '';
    let oversized = false;
    const append = (current, chunk) => `${current}${chunk}`.slice(-8192);
    child.stdout.on('data', (chunk) => {
      stdout = append(stdout, chunk);
      if (Buffer.byteLength(stdout) >= 8192) oversized = true;
    });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => signalProcessGroup(child.pid, 'SIGTERM'), PICKER_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      activeProcessGroups.delete(child.pid);
      rejectPromise(codedError(502, 'E2019', `Native picker could not start: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      activeProcessGroups.delete(child.pid);
      finishShutdownIfReady();
      if (code === 1) {
        resolvePromise({ canceled: true, path: null });
        return;
      }
      if (code !== 0 || oversized) {
        rejectPromise(codedError(502, 'E2019', `Native picker failed: ${stderr.trim() || `exit ${code}`}`));
        return;
      }
      const selected = stdout.trim();
      if (!isAbsolute(selected) || /[\0\r\n]/.test(selected)) {
        rejectPromise(codedError(502, 'E2019', 'Native picker returned an invalid path'));
        return;
      }
      resolvePromise({ canceled: false, path: selected });
    });
  });
}

function childIdentity(owner) {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return { uid: owner.uid, gid: owner.gid };
  }
  return {};
}

// Bytes that a new process could still get.
function availableMemory() {
  try { return Number(readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB/m)[1]) * 1024; } catch { return freemem(); }
}

function killedText(lowest, said) {
  const gigabytes = (bytes) => `${(bytes / 2 ** 30).toFixed(1)} GB`;
  return `The process was killed by the system${lowest < totalmem() * 0.1 ? ', very likely because the memory of this machine ran out' : ', which usually means that the memory of this machine ran out'} (at the lowest ${gigabytes(lowest)} of ${gigabytes(totalmem())} was free). Close other programs, choose a smaller top cell or use a machine with more memory.${said ? ` Its last words: ${said.slice(-400)}` : ''}`;
}

function runBuffered(command, commandArgs, options = {}, timeoutMs = EXPORT_TIMEOUT_MS, operation = null) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (operation?.cancelRequested) {
      const cancelled = new Error('Operation was cancelled before its child process started');
      cancelled.cancelled = true;
      rejectPromise(cancelled);
      return;
    }
    const child = spawn(command, commandArgs, {
      ...options,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeProcessGroups.add(child.pid);
    if (operation) operation.childPids.add(child.pid);
    let output = '';
    let timedOut = false;
    let killTimer = null;
    let settled = false;
    let progressBuffer = '';
    let lowestMemory = Infinity;
    const memoryTimer = setInterval(() => { lowestMemory = Math.min(lowestMemory, availableMemory()); }, 500);
    memoryTimer.unref?.();
    const append = (chunk) => {
      output = `${output}${chunk}`.slice(-1024 * 1024);
      if (operation) {
        progressBuffer = `${progressBuffer}${chunk}`.slice(-8192);
        const lines = progressBuffer.split(/\r?\n/);
        progressBuffer = lines.pop();
        for (const line of lines) {
          const progress = line.match(/^VL3D_(?:TRACE|IMPORT|EXPORT)_PROGRESS (.*)$/);
          if (!progress) continue;
          try { operation.progress = JSON.parse(progress[1]); operation.updatedAt = Date.now(); }
          catch { /* Partial diagnostic output does not affect the result file. */ }
        }
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        signalProcessGroup(child.pid, 'SIGKILL');
      }, 3000);
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearInterval(memoryTimer);
      activeProcessGroups.delete(child.pid);
      if (operation) operation.childPids.delete(child.pid);
      finishShutdownIfReady();
      if (error.code === 'ENOMEM') error.message = `The memory of this machine does not suffice to start ${basename(command)}: ${error.message}`;
      if (!settled) {
        settled = true;
        rejectPromise(error);
      }
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearInterval(memoryTimer);
      activeProcessGroups.delete(child.pid);
      if (operation) operation.childPids.delete(child.pid);
      finishShutdownIfReady();
      if (settled) return;
      settled = true;
      if (operation?.cancelRequested) {
        const cancelled = new Error('Operation was cancelled');
        cancelled.cancelled = true;
        rejectPromise(cancelled);
      } else if (timedOut) {
        rejectPromise(new Error(`Child process timed out after ${Math.round(timeoutMs / 60000)} minutes`));
      } else if (code !== 0) {
        const said = output.replace(/^VL3D_\w+_PROGRESS .*\n?/gm, '').trim().slice(-4000);
        // A process killed from outside says nothing: 137 is what a shell reports for one.
        const killed = signal === 'SIGKILL' || code === 137;
        rejectPromise(new Error(killed && !said.includes('VL3D_IMPORT_ERROR') ? killedText(Math.min(lowestMemory, availableMemory()), said) : `Child process failed (${code ?? signal}): ${said || 'it gave no reason'}`));
      } else {
        resolvePromise(output);
      }
    });
  });
}

function embeddedErrorCode(error) {
  const match = String(error?.message || error || '').match(/\b(?:VL3D-)?E[1-9][0-9]{3}\b/i);
  if (!match) return null;
  const definition = getErrorDefinition(match[0]);
  return definition.code === 'VL3D-E9001' && !/E9001$/i.test(match[0]) ? null : definition.code;
}

function classifyExporterError(error) {
  if (/^VL3D-E[1-9][0-9]{3}$/.test(String(error?.code || ''))) return error;
  const message = error?.message || String(error);
  const code = /timed out/i.test(message) ? 'E3007'
    : /(license|checkout|flexlm|lmgrd)/i.test(message) ? 'E3008'
      : /(pcell|supermaster|callback)/i.test(message) ? 'E3005'
        : /(openaccess|dbopencellview|cannot open|failed to open)/i.test(message) ? 'E3004'
          : 'E3003';
  return codedError(code === 'E3007' ? 504 : 500, code, message, { phase: 'oa-export' });
}

const LOCK_HELPER = String.raw`
import fcntl, os, stat, sys, time
path = sys.argv[1]
timeout = float(sys.argv[2])
flags = os.O_RDWR | os.O_CREAT
if hasattr(os, "O_NOFOLLOW"):
    flags |= os.O_NOFOLLOW
fd = os.open(path, flags, 0o600)
metadata = os.fstat(fd)
if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
    sys.stderr.write("unsafe lock file\n")
    sys.exit(74)
deadline = time.time() + timeout
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except OSError:
        if time.time() >= deadline:
            sys.stderr.write("lock timeout\n")
            sys.exit(75)
        time.sleep(0.1)
os.write(1, b"READY\n")
while os.read(0, 4096):
    pass
`;

async function withManifestLock(operation) {
  const child = spawn(pythonExecutable, [
    '-c', LOCK_HELPER, manifestLockPath, String(LOCK_TIMEOUT_SECONDS),
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4096); });
  await new Promise((resolvePromise, rejectPromise) => {
    let output = '';
    let ready = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(codedError(409, 'E7004', `Timed out waiting for ${manifestLockPath}`));
    }, (LOCK_TIMEOUT_SECONDS + 5) * 1000);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString('utf8');
      if (!ready && output.includes('READY\n')) {
        ready = true;
        clearTimeout(timer);
        resolvePromise();
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (!ready) rejectPromise(codedError(500, 'E7004', `Cannot start cache lock helper: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!ready) rejectPromise(codedError(409, 'E7004', `Cannot acquire manifest lock (${code}): ${stderr.trim()}`));
    });
  });
  try {
    return await operation();
  } finally {
    child.stdin.end();
    await new Promise((resolvePromise) => {
      if (child.exitCode != null) resolvePromise();
      else child.once('close', resolvePromise);
    });
  }
}

function exactIdentity(value, expected) {
  return value?.library === expected.library
    && value?.cell === expected.cell
    && value?.view === expected.view;
}

function layoutFileName(identity, extension = '.json') {
  return `${identity.library}@${identity.cell}@${identity.view}${extension}`;
}

const discardStage = (stage) => { for (const [temporary] of stage?.files || []) { try { unlinkSync(temporary); } catch { /* published or gone */ } } };

function checkedStageEntry(entry, expected, safeName, limits) {
  if (!exactIdentity(entry, expected) || entry.path !== `data/${safeName}`) throw new Error('Layout identity mismatch');
  if (!Array.isArray(entry.sourceViews)) throw new Error('Layout sourceViews must be an array');
  const highest = (name) => (limits.raisable?.includes(name) ? Math.max(limits[name], OA_RESOURCE_PRESETS.large[name]) : limits[name]);
  const countChecks = [
    ['shapeCount', highest('shapeLimit')],
    ['instanceCount', highest('instanceLimit')],
    ['pinCount', highest('pinLimit')],
    ['connectionCount', highest('connectionLimit')],
  ];
  for (const [countName, limit] of countChecks) {
    if (!Number.isInteger(entry[countName]) || entry[countName] > limit) throw new Error(`Layout ${countName} is invalid`);
  }
  if (!entry.sourceViews.length || !entry.sourceViews.every((source) => (
    source && [source.library, source.cell, source.view].every(validOaName)
  ))) throw new Error('Layout has unsafe source views');
  if (!entry.sourceViews.some((source) => exactIdentity(source, expected))) {
    throw new Error('Layout omits the requested OA source');
  }
}

const deltaName = (safeName) => safeName.replace(/\.json$/, '.delta.json');

// Puts the checked files of a stage in place; the JSON last, so a reader never sees a new JSON with an old sidecar.
function publishLayoutPair(safeName, stage) {
  if (!stage.files.length) return;
  if (!stage.files.some(([, suffix]) => suffix === '.delta')) rmSync(join(dataRoot, deltaName(safeName)), { force: true });
  for (const [temporary, suffix] of [...stage.files].reverse()) renameSync(temporary, join(dataRoot, suffix === '.delta' ? deltaName(safeName) : `${safeName}${suffix}`));
}

function strictPublicManifest() {
  const buffer = regularFileBuffer(manifestPath, MANIFEST_MAX_BYTES, 'public manifest');
  const manifest = parseJsonBuffer(buffer, 'public manifest');
  if (!manifest || manifest.schemaVersion !== 2 || !Array.isArray(manifest.cells)) {
    throw new Error('Public manifest is not valid schema v2');
  }
  return manifest;
}

// Files a stage left behind when the server was stopped in the middle of it.
function removeAbandonedStages() {
  for (const name of readdirSync(dataRoot)) {
    const server = name.match(/^\.viewer-(\d+)$/);
    if (server && !existsSync(`/proc/${server[1]}`)) try { unlinkSync(join(dataRoot, name)); } catch { /* gone */ }
    if (!/^\.layout(?:\.gz|\.delta)?\.tmp-[a-f0-9]{24}$/.test(name)) continue;
    try { if (Date.now() - statSync(join(dataRoot, name)).mtimeMs > 60 * 60 * 1000) unlinkSync(join(dataRoot, name)); } catch { /* gone */ }
  }
}

function ensureInitialManifest() {
  try {
    strictPublicManifest();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    writeManifest(root, {
      schemaVersion: 2,
      generatedAt: new Date(0).toISOString(),
      cells: [],
    }, dataRoot);
    strictPublicManifest();
  }
}

function mergeAndPublish(catalog, expected, stage) {
  const entry = decorateOaCacheEntry(
    root, catalog.libraries, stage.entry, expected.library, expected.cell, expected.view,
    catalog.exportPolicy || exportPolicy,
    catalog.pdkProfiles,
  );
  if (stage.readAt) entry.source.readAt = stage.readAt;
  const manifest = strictPublicManifest();
  const key = layoutKey(expected.library, expected.cell, expected.view);
  manifest.cells = manifest.cells.filter((candidate) => entryKey(candidate) !== key);
  manifest.cells.push(entry);
  manifest.cells.sort((first, second) => entryKey(first).localeCompare(entryKey(second)));
  manifest.generatedAt = new Date().toISOString();
  publishLayoutPair(stage.safeName, stage);
  writeManifest(root, manifest, dataRoot);
  return entry;
}

function streamInputKind(path) {
  const normalized = String(path || '').toLowerCase().replace(/\.gz$/, '');
  if (normalized.endsWith('.json')) return 'json';
  if (normalized.endsWith('.gds') || normalized.endsWith('.gdsii')) return 'gds';
  if (normalized.endsWith('.oas') || normalized.endsWith('.oasis')) return 'oas';
  return null;
}

function streamSourceRecord(requestedPath) {
  if (!isAbsolute(String(requestedPath || '')) || /\0|[\r\n]/.test(String(requestedPath || ''))) {
    throw codedError(400, 'E6001', 'Stream input path must be an absolute local path');
  }
  let canonical;
  let metadata;
  try {
    canonical = realpathSync(requestedPath);
    metadata = statSync(canonical);
    accessSync(canonical, constants.R_OK);
  } catch {
    throw codedError(404, 'E6001', 'Selected stream input is missing or unreadable');
  }
  const kind = streamInputKind(requestedPath) || streamInputKind(canonical);
  if (!kind || !metadata.isFile() || metadata.size <= 0 || metadata.size > STREAM_INPUT_MAX_BYTES) {
    throw codedError(
      400, 'E6001',
      'Input must be a readable JSON/GDSII/OASIS file within the configured size limit',
    );
  }
  return {
    path: canonical,
    kind,
    metadata,
    snapshot: {
      dev: metadata.dev,
      ino: metadata.ino,
      size: metadata.size,
      mtimeMs: metadata.mtimeMs,
    },
  };
}

function assertStreamSourceSnapshot(source) {
  let canonical;
  let metadata;
  try {
    canonical = realpathSync(source.path);
    metadata = statSync(canonical);
  } catch {
    throw codedError(409, 'E6008', 'Stream source became unavailable during import');
  }
  const expected = source.snapshot;
  if (canonical !== source.path || !metadata.isFile()
      || metadata.dev !== expected.dev || metadata.ino !== expected.ino
      || metadata.size !== expected.size || metadata.mtimeMs !== expected.mtimeMs) {
    throw codedError(409, 'E6008', 'Stream source changed during import');
  }
}

function genericIdentity(value, label, fallback = null) {
  const text = value == null || value === '' ? fallback : String(value);
  if (!text || text.length > 255 || /[\/\0\r\n]/.test(text)) {
    throw codedError(400, 'E3010', `${label} must be 1-255 characters without slashes or controls`);
  }
  return text;
}

function optionalInteger(value, label, fallback, minimum, maximum) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw codedError(400, 'E4004', `${label} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

function normalizeStreamImportBody(body) {
  const normalized = { ...body };
  const overrides = body.overrides;
  if (overrides != null) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw codedError(400, 'E9003', 'stream import overrides must be a JSON object');
    }
    const supported = new Set([
      'layerMapPath', 'pdkProfilePath', 'pdkProfileDirs', 'resourceMode', 'pinAnnotationsPath',
    ]);
    for (const [key, value] of Object.entries(overrides)) {
      if (!supported.has(key)) {
        throw codedError(400, 'E9003', `Unsupported stream import override: ${key}`);
      }
      if (normalized[key] != null && normalized[key] !== value) {
        throw codedError(400, 'E9003', `Conflicting stream import value: ${key}`);
      }
      normalized[key] = value;
    }
    delete normalized.overrides;
  }
  if (normalized.topCell != null) {
    if (normalized.top != null && normalized.top !== normalized.topCell) {
      throw codedError(400, 'E9003', 'Conflicting stream import value: top/topCell');
    }
    normalized.top = normalized.topCell;
    delete normalized.topCell;
  }
  return normalized;
}

function copyJsonInputToStage(value, pathValue, label, stageDirectory, owner, filename) {
  if (value != null && pathValue) {
    throw codedError(400, 'E6003', `${label} and ${label}Path are mutually exclusive`);
  }
  let buffer = null;
  if (value != null) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw codedError(400, 'E6003', `${label} must be a JSON object`);
    }
    buffer = Buffer.from(`${JSON.stringify(value)}\n`);
  } else if (pathValue) {
    if (!isAbsolute(String(pathValue)) || /\0|[\r\n]/.test(String(pathValue))) {
      throw codedError(400, 'E6003', `${label}Path must be an absolute local path`);
    }
    try {
      const canonical = realpathSync(pathValue);
      buffer = regularFileBuffer(canonical, 4 * 1024 * 1024, label);
      JSON.parse(buffer.toString('utf8'));
    } catch (error) {
      throw codedError(400, 'E6003', `${label}Path is not a readable JSON object: ${error.message}`);
    }
  }
  if (!buffer) return null;
  const destination = join(stageDirectory, filename);
  const descriptor = openSync(destination, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(descriptor, buffer, offset, buffer.length - offset);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0 && owner.uid > 0) {
    chownSync(destination, owner.uid, owner.gid);
  }
  return destination;
}

function copyPdkProfileDirectoriesToStage(values, stageDirectory, owner) {
  if (values == null || values === '') return [];
  if (!Array.isArray(values) || values.length > STREAM_PROFILE_MAX_DIRECTORIES) {
    throw codedError(400, 'E5008', `pdkProfileDirs must contain at most ${STREAM_PROFILE_MAX_DIRECTORIES} paths`);
  }
  const staged = [];
  const seen = new Set();
  let fileCount = 0;
  let totalBytes = 0;
  for (const [directoryIndex, value] of values.entries()) {
    if (typeof value !== 'string' || !isAbsolute(value) || /\0|[\r\n]/.test(value)) {
      throw codedError(400, 'E5008', 'Each pdkProfileDirs entry must be an absolute local path');
    }
    let canonical;
    let metadata;
    let entries;
    try {
      metadata = lstatSync(value);
      canonical = realpathSync(value);
      if (metadata.isSymbolicLink() || !metadata.isDirectory() || canonical !== resolve(value)) {
        throw new Error('directory must be real, not a symlink');
      }
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      entries = readdirSync(canonical, { withFileTypes: true });
    } catch (error) {
      throw codedError(400, 'E5008', `PDK profile directory is unavailable or unsafe: ${error.message}`);
    }
    if (entries.length > STREAM_PROFILE_MAX_DIRECTORY_ENTRIES) {
      throw codedError(400, 'E5008', `PDK profile directory exceeds ${STREAM_PROFILE_MAX_DIRECTORY_ENTRIES} entries`);
    }
    const destinationDirectory = join(stageDirectory, `pdk-profiles-${directoryIndex}`);
    mkdirSync(destinationDirectory, { mode: 0o700 });
    if (typeof process.getuid === 'function' && process.getuid() === 0 && owner.uid > 0) {
      chownSync(destinationDirectory, owner.uid, owner.gid);
    }
    for (const entry of entries.sort((first, second) => first.name.localeCompare(second.name))) {
      if (entry.isSymbolicLink()) {
        throw codedError(400, 'E5008', `PDK profile directories must not contain symlinks: ${entry.name}`);
      }
      if (!entry.name.toLowerCase().endsWith('.json')) continue;
      if (!entry.isFile()) {
        throw codedError(400, 'E5008', `PDK profile JSON must be a regular file: ${entry.name}`);
      }
      fileCount += 1;
      if (fileCount > STREAM_PROFILE_MAX_FILES) {
        throw codedError(400, 'E5008', `At most ${STREAM_PROFILE_MAX_FILES} external PDK profiles are allowed`);
      }
      let buffer;
      try {
        buffer = regularFileBuffer(
          join(canonical, entry.name), STREAM_PROFILE_MAX_FILE_BYTES, `PDK profile ${entry.name}`,
        );
        const parsed = JSON.parse(buffer.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('profile root must be a JSON object');
        }
      } catch (error) {
        throw codedError(400, 'E5008', `PDK profile ${entry.name} is invalid: ${error.message}`);
      }
      totalBytes += buffer.length;
      if (totalBytes > STREAM_PROFILE_MAX_TOTAL_BYTES) {
        throw codedError(400, 'E5008', 'External PDK profiles exceed the total byte limit');
      }
      const destination = join(destinationDirectory, entry.name);
      const descriptor = openSync(
        destination, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600,
      );
      try {
        let offset = 0;
        while (offset < buffer.length) {
          offset += writeSync(descriptor, buffer, offset, buffer.length - offset);
        }
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      if (typeof process.getuid === 'function' && process.getuid() === 0 && owner.uid > 0) {
        chownSync(destination, owner.uid, owner.gid);
      }
    }
    staged.push(destinationDirectory);
  }
  return staged;
}

function streamImportMarker(error) {
  const lines = String(error?.message || error || '').split(/\r?\n/).reverse();
  const line = lines.find((candidate) => candidate.includes('VL3D_IMPORT_ERROR '));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(line.indexOf('VL3D_IMPORT_ERROR ') + 'VL3D_IMPORT_ERROR '.length));
  } catch {
    return null;
  }
}

function classifyStreamImporterError(error) {
  if (error?.cancelled) return error;
  const marker = streamImportMarker(error);
  const message = marker?.message || error?.message || String(error);
  const embedded = marker?.code || embeddedErrorCode(error);
  const code = embedded || (/timed out/i.test(message) ? 'E6005' : 'E6004');
  const status = /E6002$|E6008$/.test(code) ? 409
    : /E6001$|E6003$/.test(code) ? 400
      : /E6005$/.test(code) ? 504
        : /E6007$/.test(code) ? 503
          : /E4004$/.test(code) ? 413 : 422;
  if (/E6007$/.test(code) && !/klayoutPath|must be/.test(message)) return codedError(status, code, missingPackages(pythonExecutable, 'Reading GDSII and OASIS files', ['gdstk']), marker?.details || { phase: 'stream-import' });
  return codedError(status, code, message, marker?.details || { phase: 'stream-import' });
}

function safeStreamFileName(identity, variant = '') {
  const safe = (value) => String(value).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 72) || 'unnamed';
  const digest = createHash('sha256')
    .update(`${identity.library}\0${identity.cell}\0${identity.view}${variant ? `\0${variant}` : ''}`)
    .digest('hex').slice(0, 12);
  return `${safe(identity.library)}@${safe(identity.cell)}@${safe(identity.view)}-${digest}.json`;
}

async function validateStreamStage(stageDirectory) {
  const json = join(stageDirectory, 'layout.json');
  return checkedStreamStage(await runStageTask('check', {
    json, gzip: `${json}.gz`, maxJsonBytes: JSON_MAX_BYTES, maxGzipBytes: GZIP_MAX_BYTES, directory: dataRoot,
  }));
}

function checkedStreamStage({ layout: payload, files }) {
  try {
    if (payload.schemaVersion !== 2) throw new Error('Stream output is not schema v2');
    if (!/^[a-f0-9]{64}$/.test(String(payload.source?.sha256 || ''))) throw new Error('Stream output source fingerprint is missing');
    const identity = {
      library: genericIdentity(payload.library, 'library'),
      cell: genericIdentity(payload.cell, 'cell'),
      view: genericIdentity(payload.view, 'view', 'layout'),
    };
    return { payload, identity, files };
  } catch (error) {
    discardStage({ files });
    throw error;
  }
}

// Two different files can hold the same library/cell/view: a second export, an edited copy, a GDS of an OA
// cell. Importing one must not take the place of the other (a viewer that has it open would then follow the
// wrong file), so the later one becomes a variant named after its file. The same file again replaces itself.
function streamVariant(cells, identity, source) {
  const same = cells.filter((entry) => entry.library === identity.library && entry.cell === identity.cell && (entry.view || 'layout') === identity.view);
  const own = same.find((entry) => entry.origin === pathDigest(source.path))
    // Imports of earlier versions did not record where they came from.
    || same.find((entry) => !entry.origin && ['stream', 'vl3d-json'].includes(entry.source?.type) && entry.source.file === basename(source.path));
  if (own) return own.variant || '';
  if (!same.some((entry) => !entry.variant)) return '';
  const name = basename(source.path).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 48);
  const taken = new Set(same.map((entry) => entry.variant));
  let variant = name;
  for (let number = 2; taken.has(variant); number += 1) variant = `${name}~${number}`;
  return variant;
}

function streamManifestEntry(stage) {
  const payload = stage.payload;
  return {
    library: stage.identity.library,
    cell: stage.identity.cell,
    view: stage.identity.view,
    path: `data/${stage.safeName}`,
    sourceFormat: payload.sourceFormat || 'STREAM',
    shapeCount: payload.shapeCount,
    sourceShapeCount: payload.sourceShapeCount ?? payload.shapeCount,
    instanceCount: payload.instanceCount,
    pinCount: payload.pinCount,
    connectionCount: payload.connectionCount,
    layerCount: payload.layers.length,
    maxShapeDepth: payload.maxShapeDepth || 0,
    maxInstanceDepth: payload.maxInstanceDepth || 0,
    ownerCellCount: payload.ownerCellCount || 0,
    bbox: payload.bbox,
    exportStatus: payload.exportStatus || {},
    technology: payload.technology || {},
    warnings: payload.warnings || [],
    source: payload.source,
    origin: stage.origin,
    ...(stage.variant ? { variant: stage.variant } : {}),
    ...(payload.pinAnnotations ? { pinAnnotations: payload.pinAnnotations } : {}),
  };
}

function publishStreamStage(stage, source) {
  const manifest = strictPublicManifest();
  stage.origin = pathDigest(source.path);
  stage.variant = streamVariant(manifest.cells, stage.identity, source);
  stage.safeName = safeStreamFileName(stage.identity, stage.variant);
  const entry = streamManifestEntry(stage);
  const key = entryKey(entry);
  manifest.cells = manifest.cells.filter((candidate) => entryKey(candidate) !== key);
  manifest.cells.push(entry);
  manifest.cells.sort((first, second) => entryKey(first).localeCompare(entryKey(second)));
  manifest.generatedAt = new Date().toISOString();
  publishLayoutPair(stage.safeName, stage);
  writeManifest(root, manifest, dataRoot);
  return entry;
}

function streamChildOwner(source) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0 || source.metadata.uid <= 0) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : source.metadata.uid;
    const gid = typeof process.getgid === 'function' ? process.getgid() : source.metadata.gid;
    return { ...accountForUid(uid), uid, gid };
  }
  return { ...accountForUid(source.metadata.uid), uid: source.metadata.uid, gid: source.metadata.gid };
}

function annotationSourceRecord(path) {
  try {
    const record = streamSourceRecord(path);
    if (record.kind !== 'json' || !String(path).toLowerCase().endsWith('.json')) {
      throw new Error('Pin annotations must be a readable .json sidecar');
    }
    const bytes = regularFileBuffer(record.path, 4 * 1024 * 1024, 'pin annotations');
    record.sha256 = createHash('sha256').update(bytes).digest('hex');
    return record;
  } catch (error) {
    throw codedError(400, 'E6009', error.message, { phase: 'pin-annotations' });
  }
}

function assertAnnotationSource(record) {
  if (!record) return;
  const current = annotationSourceRecord(record.path);
  if (current.sha256 !== record.sha256 || current.metadata.mtimeMs !== record.metadata.mtimeMs
      || current.metadata.ino !== record.metadata.ino || current.metadata.dev !== record.metadata.dev) {
    throw codedError(409, 'E6009', 'Pin sidecar changed during import; retry the stable file. No result was published');
  }
}

async function applyPinAnnotations(source, stagedSidecar, outputPath, temporaryRoot, owner, operation) {
  const annotatedPath = join(temporaryRoot, 'pin-annotated.json');
  try {
    await runBuffered(pythonExecutable, [join(root, 'tools/annotate_pins.py'), outputPath,
      '--annotations', stagedSidecar, '--output', annotatedPath], {
      cwd: root, ...childIdentity(owner), env: cleanEnvironment(owner, false),
    }, STREAM_TIMEOUT_MS, operation);
  } catch (error) {
    if (error?.cancelled) throw error;
    const line = String(error?.message || error).split(/\r?\n/).find((item) => item.includes('VL3D_PIN_ANNOTATION_ERROR '));
    let message = 'Pin annotation validation failed';
    if (line) {
      try { message = JSON.parse(line.slice(line.indexOf('VL3D_PIN_ANNOTATION_ERROR ') + 'VL3D_PIN_ANNOTATION_ERROR '.length)).message || message; } catch {}
    }
    throw codedError(422, 'E6009', message, { phase: 'pin-annotations' });
  }
  if (operation?.cancelRequested) {
    const cancelled = new Error('Operation was cancelled before pin publication'); cancelled.cancelled = true; throw cancelled;
  }
  assertAnnotationSource(source);
  if (typeof process.getuid === 'function' && process.getuid() === 0) sealTemporaryRoot(temporaryRoot);
  const { files } = await runStageTask('annotate', {
    json: annotatedPath, maxJsonBytes: JSON_MAX_BYTES, output: outputPath,
    pinAnnotations: { sha256: source.sha256, mtimeMs: source.metadata.mtimeMs, sizeBytes: source.metadata.size },
  });
  for (const [temporary, suffix] of files) renameSync(temporary, `${outputPath}${suffix}`);
}

// A profile picked from the profile directories is an input file too, known only after the import.
function rememberStreamImport(entry, body, files, signature, fromDirectories) {
  const profile = fromDirectories ? profileSourceFile(String(entry.technology?.profile || '')) : null;
  const inputs = profile ? [...files, profile] : files;
  layoutWatch.remember(entryKey(entry), body, inputs, profile ? fileState(inputs).signature : signature, importerDigest);
}

// Changes when the importer does: what an older one made is then not reused.
const importerDigest = (() => {
  const digest = createHash('sha256');
  for (const name of ['import_stream_layout.py', 'pdk_profile.py', 'annotate_pins.py']) digest.update(readFileSync(join(root, 'tools', name)));
  return digest.digest('hex').slice(0, 16);
})();

// The entry a request would only make again: the file is one the viewer already serves (the .json or the
// .json.gz of an exported cell), or nothing it is made from has changed since the same request was served.
function existingImport(body, source) {
  if (body.force === true) return null;
  const cells = strictPublicManifest().cells;
  const plain = !body.top && !body.library && !body.pinAnnotationsPath;
  if (source.kind === 'json' && plain && isWithin(dataRoot, source.path)) {
    const served = source.path.replace(/\.gz$/i, '');
    const entry = cells.find((candidate) => layoutSourceFile(entryKey(candidate)) === served);
    if (entry) return entry;
  }
  const key = layoutWatch.unchangedImport(body, importerDigest);
  const entry = key ? cells.find((candidate) => entryKey(candidate) === key) : null;
  return entry && layoutSourceFile(key) ? entry : null;
}

function tellProgress(operation, progress) {
  if (!operation) return;
  operation.progress = progress;
  operation.updatedAt = Date.now();
}

async function importStreamLayout(body, operation = null) {
  if (!pythonExecutable) throw codedError(503, 'E6007', 'Python 3 is required for stream import');
  const source = streamSourceRecord(body.path);
  const existing = existingImport(body, source);
  if (existing) return { cached: true, entry: existing, elapsedMs: 0, parser: existing.exportStatus?.parser || 'unknown' };
  if (activeStreamImport) {
    throw codedError(409, 'E7004', `Another stream import is active: ${activeStreamImport}`);
  }
  const say = (stage, message) => tellProgress(operation, { stage, message });
  say('import', `Reading ${basename(source.path)}`);
  const annotationSource = body.pinAnnotationsPath ? annotationSourceRecord(body.pinAnnotationsPath) : null;
  const library = body.library == null || body.library === ''
    ? null : genericIdentity(body.library, 'library');
  const top = body.top == null || body.top === '' ? null : genericIdentity(body.top, 'top cell');
  const parserName = String(body.parser || 'auto');
  if (!['auto', 'gdstk', 'klayout'].includes(parserName)) {
    throw codedError(400, 'E6007', 'parser must be auto, gdstk, or klayout');
  }
  const resourceMode = String(body.resourceMode || exportPolicy.resourceMode || 'balanced').toLowerCase();
  const resourcePreset = STREAM_RESOURCE_PRESETS[resourceMode];
  if (!resourcePreset) {
    throw codedError(400, 'E4004', 'resourceMode must be low, balanced, or large');
  }
  const maxDepth = optionalInteger(body.maxDepth, 'maxDepth', resourcePreset.maxDepth, 0, 256);
  const maxShapes = optionalInteger(
    body.maxShapes, 'maxShapes', resourcePreset.maxShapes, 1, 20_000_000,
  );
  // Limits the user did not set may be raised for a layout that needs more.
  const raisable = resourceMode !== 'balanced' ? [] : [['maxDepth', 'depth'], ['maxShapes', 'shapes']]
    .filter(([name]) => body[name] == null || body[name] === '').map(([, name]) => name);
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'vl3d-stream-import-'));
  const owner = streamChildOwner(source);
  if (typeof process.getuid === 'function' && process.getuid() === 0 && owner.uid > 0) {
    chownSync(temporaryRoot, owner.uid, owner.gid);
    chmodSync(temporaryRoot, 0o700);
  }
  activeStreamImport = `${source.kind}:${source.metadata.size}`;
  const startedAt = Date.now();
  try {
    let stagedAnnotations = null;
    if (annotationSource) {
      try { stagedAnnotations = copyJsonInputToStage(null, annotationSource.path, 'pinAnnotations', temporaryRoot, owner, 'pin-annotations.json'); }
      catch (error) { throw codedError(400, 'E6009', error.message); }
      const copied = regularFileBuffer(stagedAnnotations, 4 * 1024 * 1024, 'pin annotations');
      if (createHash('sha256').update(copied).digest('hex') !== annotationSource.sha256) {
        throw codedError(409, 'E6009', 'Pin sidecar changed while being copied; retry the stable file');
      }
    }
    const hasRequestLayerMap = Object.hasOwn(body, 'layerMap') || Object.hasOwn(body, 'layerMapPath');
    const effectiveLayerMapValue = hasRequestLayerMap
      ? (body.layerMap || body.layerMapPath) : startupStreamLayerMap;
    const hasRequestPdkProfile = Object.hasOwn(body, 'pdkProfilePath');
    const hasRequestPdkProfileDirs = Object.hasOwn(body, 'pdkProfileDirs');
    const effectivePdkProfilePath = hasRequestPdkProfile
      ? body.pdkProfilePath
      : (hasRequestPdkProfileDirs || effectiveLayerMapValue ? null : startupPdkProfiles.profile);
    const effectivePdkProfileDirs = hasRequestPdkProfileDirs
      ? body.pdkProfileDirs
      : (hasRequestPdkProfile || effectiveLayerMapValue || startupPdkProfiles.profile
        ? [] : startupPdkProfiles.directories);
    const layerMapPath = copyJsonInputToStage(
      hasRequestLayerMap ? body.layerMap : null,
      hasRequestLayerMap ? body.layerMapPath : startupStreamLayerMap,
      'layerMap', temporaryRoot, owner, 'layer-map.json',
    );
    const pdkProfilePath = copyJsonInputToStage(
      null, effectivePdkProfilePath, 'pdkProfile', temporaryRoot, owner, 'pdk-profile.json',
    );
    const pdkProfileDirectories = (pdkProfilePath || layerMapPath) ? []
      : copyPdkProfileDirectoriesToStage(effectivePdkProfileDirs, temporaryRoot, owner);
    // What this import is made from, as it is now: GET /api/layouts/watch compares with it later.
    const inputFiles = [source.path, annotationSource?.path, hasRequestLayerMap ? body.layerMapPath : startupStreamLayerMap, effectivePdkProfilePath]
      .filter((path) => typeof path === 'string' && isAbsolute(path));
    const inputState = fileState(inputFiles).signature;
    const outputPath = join(temporaryRoot, 'layout.json');
    const importerArgs = [
      join(root, 'tools', 'import_stream_layout.py'),
      source.path,
      '--output', outputPath,
      '--parser', parserName,
      '--resource-mode', resourceMode,
      '--max-depth', String(maxDepth),
      '--max-shapes', String(maxShapes),
      '--no-backup',
    ];
    if (raisable.length) importerArgs.push('--raise-limits', raisable.join(','));
    if (library) importerArgs.push('--library', library);
    if (top) importerArgs.push('--top', top);
    if (layerMapPath) importerArgs.push('--layer-map', layerMapPath);
    if (pdkProfilePath) importerArgs.push('--pdk-profile', pdkProfilePath);
    for (const directory of pdkProfileDirectories) {
      importerArgs.push('--pdk-profile-dir', directory);
    }
    if (body.klayoutPath) {
      if (!isAbsolute(String(body.klayoutPath)) || /\0|[\r\n]/.test(String(body.klayoutPath))) {
        throw codedError(400, 'E6007', 'klayoutPath must be an absolute executable path');
      }
      importerArgs.push('--klayout', String(body.klayoutPath));
    }
    let stage = null;
    if (source.kind === 'json' && source.metadata.size >= ADOPT_MIN_BYTES && !annotationSource && !library && !top) {
      // Already a layout, and large enough for the importer to take seconds: checked and copied without it.
      const adopted = await runStageTask('adopt', { source: source.path, file: basename(source.path), maxJsonBytes: JSON_MAX_BYTES, directory: dataRoot });
      if (!adopted.refused) stage = checkedStreamStage(adopted);
    }
    if (!stage) {
      try {
        const reader = source.kind === 'json' ? pythonExecutable : await pythonWith(STREAM_PACKAGES, operation) || pythonExecutable;
        await runBuffered(reader, importerArgs, {
          cwd: root,
          ...childIdentity(owner),
          env: cleanEnvironment(owner, false),
        }, STREAM_TIMEOUT_MS, operation);
      } catch (error) {
        throw classifyStreamImporterError(error);
      }
      if (operation?.cancelRequested) {
        const cancelled = new Error('Operation was cancelled before publish');
        cancelled.cancelled = true;
        throw cancelled;
      }
      assertStreamSourceSnapshot(source);
      if (annotationSource) await applyPinAnnotations(annotationSource, stagedAnnotations, outputPath, temporaryRoot, owner, operation);
      say('check', 'Checking the imported layout');
      try {
        if (typeof process.getuid === 'function' && process.getuid() === 0) {
          sealTemporaryRoot(temporaryRoot);
        }
        stage = await validateStreamStage(temporaryRoot);
      } catch (error) {
        throw codedError(500, 'E4002', error.message, { phase: 'stream-validation' });
      }
    }
    let entry;
    try {
      if (operation?.cancelRequested) {
        const cancelled = new Error('Operation was cancelled before publish');
        cancelled.cancelled = true;
        throw cancelled;
      }
      entry = await withManifestLock(async () => {
        assertStreamSourceSnapshot(source);
        assertAnnotationSource(annotationSource);
        return publishStreamStage(stage, source);
      });
    } finally { discardStage(stage); }
    rememberStreamImport(entry, body, inputFiles, inputState, pdkProfileDirectories.length > 0);
    return {
      cached: false,
      entry,
      elapsedMs: Date.now() - startedAt,
      parser: stage.payload.exportStatus?.parser || 'unknown',
    };
  } finally {
    activeStreamImport = '';
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function pruneOperations(now = Date.now()) {
  for (const [id, operation] of operations) {
    if (operation.finishedAt && now - operation.finishedAt > OPERATION_TTL_MS) operations.delete(id);
  }
  while (operations.size >= MAX_OPERATIONS) {
    const oldestFinished = [...operations.values()]
      .filter((operation) => operation.finishedAt)
      .sort((first, second) => first.finishedAt - second.finishedAt)[0];
    if (!oldestFinished) break;
    operations.delete(oldestFinished.id);
  }
}

function publicOperation(operation) {
  return {
    operationId: operation.id,
    type: operation.type,
    state: operation.state,
    createdAt: new Date(operation.createdAt).toISOString(),
    updatedAt: new Date(operation.updatedAt).toISOString(),
    ...(operation.result ? { result: operation.result } : {}),
    ...(operation.progress ? { progress: operation.progress } : {}),
    ...(operation.error ? { error: operation.error } : {}),
  };
}

function createOperation(type, task) {
  pruneOperations();
  if (operations.size >= MAX_OPERATIONS) {
    throw codedError(429, 'E4004', 'Too many retained operations; clear completed operations first');
  }
  const now = Date.now();
  const operation = {
    id: randomBytes(20).toString('hex'),
    type,
    state: 'running',
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    result: null,
    error: null,
    cancelRequested: false,
    childPids: new Set(),
  };
  operations.set(operation.id, operation);
  Promise.resolve().then(() => task(operation)).then((result) => {
    if (operation.cancelRequested) {
      operation.state = 'cancelled';
    } else {
      operation.state = 'succeeded';
      operation.result = result;
    }
    operation.updatedAt = Date.now();
    operation.finishedAt = operation.updatedAt;
  }, (error) => {
    operation.state = operation.cancelRequested || error?.cancelled ? 'cancelled' : 'failed';
    if (operation.state === 'failed') operation.error = errorPayload(error, { 'physical-trace': 'E4004', 'oa-export': 'E9001' }[type] || 'E6004').error;
    operation.updatedAt = Date.now();
    operation.finishedAt = operation.updatedAt;
  });
  return operation;
}

function cancelOperation(operation) {
  if (!['running', 'cancelling'].includes(operation.state)) return false;
  operation.cancelRequested = true;
  operation.state = 'cancelling';
  operation.updatedAt = Date.now();
  for (const pid of operation.childPids) signalProcessGroup(pid, 'SIGTERM');
  const timer = setTimeout(() => {
    if (!operation.cancelRequested || operation.finishedAt) return;
    for (const pid of operation.childPids) signalProcessGroup(pid, 'SIGKILL');
  }, 3000);
  timer.unref?.();
  return true;
}

// Who opens an OA library: the account the server runs as or, when that is root, the owner of the library
// directory. Neither Virtuoso nor a site script is ever run as root, and no other file decides who that is.
function libraryAccount(libraryPath) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (uid > 0) return { ...accountForUid(uid), uid, gid: process.getgid() };
  const metadata = statSync(libraryPath);
  const directory = metadata.isDirectory() ? metadata : statSync(dirname(libraryPath));
  if (!(directory.uid > 0)) throw codedError(403, 'E3011', `${libraryPath} belongs to root`);
  // Its own group; the group of the directory may be one it is not in.
  return { gid: directory.uid, ...accountForUid(directory.uid), uid: directory.uid };
}

function sealTemporaryRoot(temporaryRoot) {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    chownSync(temporaryRoot, 0, 0);
    chmodSync(temporaryRoot, 0o700);
  } else {
    chmodSync(temporaryRoot, 0o700);
  }
}

function parseEnvironmentBuffer(buffer) {
  const environment = {};
  for (const record of buffer.toString('utf8').split('\0')) {
    if (!record) continue;
    const separator = record.indexOf('=');
    if (separator <= 0) continue;
    const name = record.slice(0, separator);
    const value = record.slice(separator + 1);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/[\0\r\n]/.test(value)) environment[name] = value;
  }
  return environment;
}

// The site script runs in a clean environment. It has the last word, but does not hide the settings (VL3D_*) this
// server was started with.
function withOwnSettings(environment) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('VL3D_'))), ...environment };
}

// The variables a site script sets. As root it runs with the account of the library it is needed for.
async function captureCadenceEnvironment(cadenceEnv, account = null) {
  if (!cadenceEnv) return process.env;
  if (!account && process.getuid?.() === 0) {
    const script = statSync(cadenceEnv);
    if (!(script.uid > 0)) return process.env;
    account = { gid: script.uid, ...accountForUid(script.uid), uid: script.uid };
  }
  const metadata = statSync(cadenceEnv);
  const cacheKey = `${account?.uid ?? ''}:${cadenceEnv}:${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}`;
  if (cadenceEnvironmentCache.has(cacheKey)) return cadenceEnvironmentCache.get(cacheKey);
  account ||= accountForUid(typeof process.getuid === 'function' ? process.getuid() : metadata.uid);
  const output = await runBuffered('/bin/bash', [
    '--noprofile', '--norc', '-c',
    'set -e; source "$1" >/dev/null 2>&1; /usr/bin/env -0',
    'vl3d-load-environment', cadenceEnv,
  ], {
    cwd: '/',
    ...childIdentity(account),
    env: cleanEnvironment(account, true),
  }, 30 * 1000);
  const environment = parseEnvironmentBuffer(Buffer.from(output, 'utf8'));
  if (!environment.PATH) environment.PATH = '/usr/local/bin:/usr/bin:/bin';
  cadenceEnvironmentCache.clear();
  cadenceEnvironmentCache.set(cacheKey, environment);
  return environment;
}

function validateSessionLayoutSource(catalog, layout) {
  if (!catalog.sessionScoped) return;
  const snapshot = layout.sourceSnapshot;
  if (!snapshot) throw new Error('Session layout source snapshot is missing');
  const libraryPath = catalog.selectedLibrary.path;
  try {
    const source = resolveOaViewSource(
      libraryPath, layout.cell, layout.view,
      { requireRealEntries: catalog.strictSymlinks === true },
    );
    if (!source) throw new Error('source not found');
    const metadata = source.oaMetadata;
    if (!isWithin(libraryPath, source.oaPath) || source.oaPath !== snapshot.path
        || metadata.dev !== snapshot.dev || metadata.ino !== snapshot.ino
        || metadata.size !== snapshot.size || metadata.mtimeMs !== snapshot.mtimeMs) {
      throw new Error('source identity mismatch');
    }
    const tag = snapshot.masterTag;
    if (Boolean(tag) !== Boolean(source.masterTagPath)) throw new Error('master.tag identity mismatch');
    if (tag && (source.masterTagPath !== tag.path
        || source.masterTagMetadata.dev !== tag.dev || source.masterTagMetadata.ino !== tag.ino
        || source.masterTagMetadata.size !== tag.size
        || source.masterTagMetadata.mtimeMs !== tag.mtimeMs)) {
      throw new Error('master.tag identity mismatch');
    }
  } catch {
    throw codedError(409, 'E3009', 'OA layout changed after selection; reload the library and try again');
  }
}

const RAISE_NAMES = Object.freeze({ maxDepth: 'depth', shapeLimit: 'shapes', instanceLimit: 'instances', pinLimit: 'pins', connectionLimit: 'connections' });

const OA_SESSION_MINUTES = (() => {
  const minutes = Number(process.env.VL3D_OA_SESSION_MINUTES || startupConfig.oaSessionMinutes || 10);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : 10;
})();
let oaReadyUntil = 0;

function sessionCommand(catalog, account) {
  const define = catalog.sessionScoped && (catalog.needsOverlay || !catalog.cdsLib) ? catalog.selectedLibrary : null;
  if (define && !validOaName(define.name)) throw codedError(400, 'E3010', 'Session library identity is invalid');
  const common = ['--cds-lib', catalog.cdsLib || '', '--define', define ? `${define.name}=${define.path}` : '', '--cadence-env', catalog.cadenceEnv || ''];
  // Homes may be closed to root (NFS), so what is exchanged with another account lies on this machine.
  const state = process.getuid?.() === 0 ? join(process.env.VL3D_OA_EXCHANGE_DIR || '/var/tmp', `vl3d-${account.uid}`) : stateRoot;
  return {
    common,
    options: {
      cwd: '/',
      ...childIdentity(account),
      env: {
        ...cleanEnvironment(account, true),
        PYTHONDONTWRITEBYTECODE: '1',
        // Its files belong to the account that runs it: beside ours, or in a directory of that account.
        VL3D_STATE_DIR: state,
        ...(catalog.pdkProfiles?.profile ? { VL3D_PDK_PROFILE: catalog.pdkProfiles.profile } : {}),
        VL3D_PDK_PROFILE_DIRS: (catalog.pdkProfiles?.directories || []).join(delimiter),
      },
    },
    stage: join(state, 'oa-stage',
      createHash('sha256').update([dataRoot, ...common].join('\0')).digest('hex').slice(0, 12)),
  };
}

async function exportOaLayout(catalog, layout, operation = null) {
  validateSessionLayoutSource(catalog, layout);
  const account = libraryAccount(catalog.libraries.get(layout.library));
  const { common, options, stage } = sessionCommand(catalog, account);
  const identity = { library: layout.library, cell: layout.cell, view: layout.view };
  const policy = catalog.exportPolicy;
  const startedAt = Date.now();
  let answer;
  try {
    const output = await runBuffered(pythonExecutable, [join(root, 'tools', 'oa_session.py'), 'export', ...common, '--json',
      '--owner', String(process.pid), // it ends with this server, however that ends
      '--minutes', String(OA_SESSION_MINUTES), '--lib', layout.library, '--cells', layout.cell, '--view', layout.view, '--data-dir', stage,
      '--max-depth', String(policy.maxDepth), '--max-shapes', String(policy.shapeLimit), '--max-instances', String(policy.instanceLimit),
      '--max-pins', String(policy.pinLimit), '--max-connections', String(policy.connectionLimit), '--max-records', String(policy.recordLimit),
      '--raise-limits', (policy.raisable || []).map((name) => RAISE_NAMES[name]).filter(Boolean).join(',')], options, EXPORT_TIMEOUT_MS, operation);
    answer = JSON.parse(output.split('\n').find((line) => line.startsWith('{')));
  } catch (error) {
    if (error?.cancelled) throw error;
    const line = String(error?.message || '').split('\n').map((text) => text.replace(/^Child process failed \([^)]*\): /, '')).find((text) => text.startsWith('{"error"'));
    const text = line ? JSON.parse(line).error : String(error?.message || error).replace(/^Child process failed \([^)]*\): /, '');
    // A profile the account may not read: the line that names it, not the last one.
    const unreadable = text.split('\n').find((entry) => /Cannot (?:read|parse) profile .*(?:Permission denied|Errno 13)/.test(entry));
    if (unreadable) {
      const file = unreadable.match(/profile (.+?): \[?Errno/)?.[1] || unreadable.match(/profile (.+?): /)?.[1];
      throw codedError(403, 'E5008', `${account?.name || 'This account'}${process.getuid?.() === 0 ? ', the owner of the library,' : ''} cannot read the layer profile ${file}. The export runs with that account: make the file and its directories readable for it`, { phase: 'oa-export' });
    }
    if (process.getuid?.() === 0 && /can't open file|Permission denied/.test(text)) {
      throw codedError(403, 'E3011', `${account.name}, the owner of the library, cannot run ${join(root, 'tools', 'oa_session.py')}: ${text.split('\n').pop()}`, { phase: 'oa-export' });
    }
    const code = embeddedErrorCode(text);
    if (code) throw codedError(/E5\d{3}$/.test(code) ? 400 : 500, code, text.replace(/^VL3D-E\d{4}: /, ''), { phase: 'oa-export' });
    throw classifyExporterError(Object.assign(new Error(text), { code: undefined }));
  }
  oaReadyUntil = Date.now() + OA_SESSION_MINUTES * 60 * 1000;
  if (catalog.sessionScoped) {
    const dependencyLibraries = catalog.cdsLib
      ? parseCdsLibraries(catalog.cdsLib, { environment: await captureCadenceEnvironment(catalog.cadenceEnv, account) })
      : new Map();
    dependencyLibraries.set(catalog.selectedLibrary.name, catalog.selectedLibrary.path);
    catalog.libraries = dependencyLibraries;
  }
  tellProgress(operation, { stage: 'publish', message: 'Checking and storing the layout' });
  const safeName = layoutFileName(identity);
  const [result] = answer.cells || [];
  const exportedAt = Date.now();
  let copied = { files: [] };
  try {
    if (!result?.entry || result.name !== safeName) throw new Error('Exporter returned no layout');
    checkedStageEntry(result.entry, identity, safeName, policy);
    // Somebody else may have written the served file since: tools/vl3d_push.il, or an export into the data directory.
    const served = strictPublicManifest().cells.find((entry) => entryKey(entry) === layoutKey(identity.library, identity.cell, identity.view));
    if (!result.entry.exportId || served?.exportId !== result.entry.exportId || !existsSync(join(dataRoot, safeName))) {
      copied = await runStageTask('copy', { directory: dataRoot, uid: account.uid, files: [
        { path: join(stage, safeName), maxBytes: JSON_MAX_BYTES, suffix: '', json: true },
        { path: join(stage, `${safeName}.gz`), maxBytes: GZIP_MAX_BYTES, suffix: '.gz' },
        { path: join(stage, deltaName(safeName)), maxBytes: JSON_MAX_BYTES, suffix: '.delta', json: true, optional: true },
      ] });
    }
  } catch (error) {
    throw codedError(500, 'E4002', error.message, { phase: 'conversion-validation' });
  }
  try {
    const copiedAt = Date.now();
    // readAt: a cell saved while Virtuoso was reading counts as newer than this export.
    const entry = mergeAndPublish(catalog, identity, { readAt: new Date(startedAt).toISOString(), entry: result.entry, safeName, files: copied.files });
    // Where the time went: Virtuoso, the layout put together and written, everything of the export, the copy, the manifest.
    const timing = { describeMs: result.describeMs, writeMs: result.writeMs, exportMs: exportedAt - startedAt, copyMs: copiedAt - exportedAt, publishMs: Date.now() - copiedAt };
    return { entry, timing, state: result.state };
  } catch (error) {
    const code = error?.code === 'ENOSPC' ? 'E7005' : 'E4005';
    throw codedError(500, code, error.message, { phase: 'cache-publish' });
  } finally {
    discardStage(copied);
    // The process that stays ready needs its files for the next changes and removes them when it ends.
    if (!OA_SESSION_MINUTES) await runBuffered(pythonExecutable, [join(root, 'tools', 'oa_session.py'), 'clean', ...common, '--data-dir', stage], options, 60 * 1000).catch(() => {});
  }
}

// Example layouts bundled in examples/ (read-only; served by id, never by a client path).
const BUNDLED_EXAMPLES = Object.freeze([
  { id: 'physical-trace', file: 'physical-trace-demo.json', name: 'Physical trace demo', description: 'Two-level routing with pins; physical tracing through vias' },
  { id: 'octagon-inductor', file: 'octagon-inductor.json', name: 'Octagon inductor', description: 'Spiral inductor with an underpass, for sections, passives and field plugins' },
  { id: 'twin-coils', file: 'twin-coils.json', name: 'Twin coils', description: 'Two coupled coils (transformer-like)' },
  { id: 'hierarchy-demo', file: 'hierarchy-demo.json', name: 'Hierarchy demo', description: 'Repeated masters, scoped nets and external connections' },
  { id: 'pin-annotation-layout', file: 'pin-annotation-layout.json', name: 'Pin annotation layout', description: 'Stream-style layout without pins (annotate pins to trace)' },
]);

// Absolute path of the JSON file served for a layout key (manifest entries and the public example).
function layoutSourceFile(key) {
  const candidates = [];
  const bundled = key.startsWith('example/') ? BUNDLED_EXAMPLES.find((example) => `example/${example.id}` === key) : null;
  if (!bundled && key.startsWith('example/')) return extensionRegistry.exampleFile(key.slice(8));
  if (bundled) candidates.push(join(root, 'examples', bundled.file));
  else {
    const entry = strictPublicManifest().cells.find((candidate) => entryKey(candidate) === key);
    const entryPath = String(entry?.path || '').replace(/^\.?\/+/, '');
    if (!entryPath || entryPath.includes('\0')) return null;
    candidates.push(entryPath.startsWith('data/') ? resolve(dataRoot, entryPath.slice(5)) : resolve(publicRoot, entryPath));
  }
  for (const candidate of candidates) {
    try {
      const real = realpathSync(candidate);
      if ((isAllowedPublicFile(real) || (bundled && real === realpathSync(join(root, 'examples', bundled.file))))
          && statSync(real).isFile()) return real;
    } catch {
      // Missing or unreadable: reported as 404 below.
    }
  }
  return null;
}

// Absolute path of the layer profile file with this id among the profiles the server itself uses:
// the configured profile, configured profile directories, then the built-in profiles/ directory.
function profileSourceFile(id) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return null;
  const files = [];
  if (startupPdkProfiles.profile) files.push(startupPdkProfiles.profile);
  for (const directory of [...startupPdkProfiles.directories, join(root, 'profiles')]) {
    try {
      for (const name of readdirSync(directory).sort()) if (name.toLowerCase().endsWith('.json')) files.push(join(directory, name));
    } catch {
      // Unreadable directories are skipped; the importers report them.
    }
  }
  for (const file of files.slice(0, 512)) {
    try {
      const real = realpathSync(file);
      const metadata = statSync(real);
      if (!metadata.isFile() || metadata.size > 1024 * 1024) continue;
      const profile = JSON.parse(readFileSync(real, 'utf8'));
      if (profile && profile.schemaVersion === 1 && profile.id === id) return real;
    } catch {
      // Not a readable profile; keep looking.
    }
  }
  return null;
}

// Plugin manager: GET lists plugins, directories and backend states; POST { action, id } changes them.
async function handlePluginManager(req, res) {
  if (req.method === 'GET') {
    await extensionRegistry.syncEnabled();
    sendJson(res, 200, extensionRegistry.managerList());
    return;
  }
  if (req.method !== 'POST') { sendApiError(res, 405, new Error('Use GET or POST'), 'E9003'); return; }
  try {
    const { action, id } = await readJsonBody(req);
    if (action === 'enable' || action === 'disable') await extensionRegistry.setEnabled(String(id ?? ''), action === 'enable');
    else if (action === 'restart') await extensionRegistry.restartBackend(String(id ?? ''));
    else if (action === 'rescan') await extensionRegistry.rescan();
    else throw codedError(400, 'E9003', 'action must be enable, disable, restart or rescan');
    sendJson(res, 200, extensionRegistry.managerList());
  } catch (error) {
    sendApiError(res, error.status || 500, error, 'E9001');
  }
}

// ---- library sessions ----
const exportRequests = new ExportRequests(stateRoot);
const sessionRequests = new Map(); // session id -> the request it was made from
const keySessions = new Map();     // layout key -> { id } or, after a failure, { retryAt }

async function openLibrarySession(body) {
  const cadenceEnv = resolveSessionCadenceEnvironment(root, body);
  const environment = await captureCadenceEnvironment(cadenceEnv, process.getuid?.() === 0 && existsSync(expandPath(body.path, root)) ? libraryAccount(expandPath(body.path, root)) : null);
  const settings = withOwnSettings(environment);
  const pdkProfiles = configuredPdkProfiles(root, startupConfig, settings, body.overrides);
  let sessionExportPolicy;
  try {
    sessionExportPolicy = resolveOaExportPolicy(startupConfig, settings, body.overrides);
  } catch (error) {
    throw codedError(400, 'E2015', error.message);
  }
  const session = librarySessions.create(body, { cadenceEnv, environment, pdkProfiles, exportPolicy: sessionExportPolicy });
  for (const id of sessionRequests.keys()) if (!librarySessions.sessions.has(id)) sessionRequests.delete(id);
  sessionRequests.set(session.sessionId, { path: body.path, ...(body.overrides ? { overrides: body.overrides } : {}) });
  return session;
}

// The library request for a layout nobody has exported here yet: from the cds.lib the server is configured with.
async function configuredRequest(library) {
  const environment = withOwnSettings(await captureCadenceEnvironment(startupCadenceEnv));
  const cdsLib = resolveCdsLib(root, startupConfig, null, environment);
  const path = existsSync(cdsLib) ? parseCdsLibraries(cdsLib, { environment }).get(library) : null;
  return path ? { path, overrides: { cdsLib, ...(startupCadenceEnv ? { cadenceEnv: startupCadenceEnv } : {}) } } : null;
}

/**
 * The library session a layout is exported with, or null. The page's own one when it has one; a page opened by its
 * address has none, and gets the one the layout was exported with last. Both see and export the same changes.
 */
async function sessionForLayout({ library, cell, view }, sessionId = '') {
  const usable = (id) => { try { const session = librarySessions.get(id); return session.library.name === library ? session : null; } catch { return null; } };
  const own = sessionId ? usable(sessionId) : null;
  if (own || !opts.enableOa) return own;
  const key = layoutKey(library, cell, view);
  const known = keySessions.get(key);
  if (known?.opening) return known.opening;
  const session = known?.id ? usable(known.id) : null;
  if (session) return session;
  if (known?.retryAt > Date.now()) return null;
  const opening = (async () => {
    try {
      const request = exportRequests.get(key) || await configuredRequest(library);
      const opened = request && usable((await openLibrarySession(request)).sessionId);
      keySessions.set(key, opened ? { id: opened.id } : { retryAt: Date.now() + 10 * 1000 });
      return opened || null;
    } catch {
      keySessions.set(key, { retryAt: Date.now() + 10 * 1000 }); // library or site script not there now
      return null;
    }
  })();
  keySessions.set(key, { opening });
  return opening;
}

const layoutWatch = new LayoutWatch({
  servedFile: layoutSourceFile,
  entryOf: (key) => strictPublicManifest().cells.find((entry) => entryKey(entry) === key) || null,
  oaFiles: async (entry, sessionId) => {
    const session = await sessionForLayout(entry, sessionId);
    if (!session) return [];
    const libraries = new Map(session.libraries);
    const views = Array.isArray(entry.sourceViews) ? entry.sourceViews : [{ library: entry.library, cell: entry.cell, view: entry.view }];
    return views.slice(0, 512).map((view) => (libraries.get(view.library) ? resolveOaViewSource(libraries.get(view.library), view.cell, view.view)?.oaPath : null)).filter(Boolean);
  },
  oaReady: () => Date.now() < oaReadyUntil,
  stateFile: importStateFile(stateRoot),
});

// The changes an export wrote beside a layout, when they start from the reading the page has.
function layoutDeltaFile(key, from) {
  const served = /^[a-f0-9]{8,64}$/.test(from) ? layoutSourceFile(key) : null;
  if (!served) return null;
  const path = served.replace(/\.json$/, '.delta.json');
  try {
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const head = Buffer.alloc(1 << 20);
      const length = readSync(descriptor, head, 0, head.length, 0);
      return head.subarray(0, length).includes(`"from":"${from}"`) ? path : null;
    } finally { closeSync(descriptor); }
  } catch { return null; }
}

// Reload support: has the file behind an opened layout changed, and import a changed stream file again.
// `Prefer: respond-async`: answer with an operation to follow under /api/operations/<id>.
function wantsOperation(req) {
  return String(req.headers.prefer || '').split(',').some((preference) => preference.trim().toLowerCase().split(';')[0] === 'respond-async');
}

async function handleReloadApi(req, res, pathname, search) {
  if (pathname === '/api/layouts/watch' && req.method === 'GET') {
    const query = new URLSearchParams(search || '');
    const key = query.get('key') || '';
    const state = key ? await layoutWatch.state(key, query.get('session') || '') : null;
    if (!state) sendApiError(res, 404, new Error(`No server-side layout file is known for ${key || 'an empty key'}`), 'E8006');
    else sendJson(res, 200, state);
    return true;
  }
  if (pathname === '/api/layouts/delta' && req.method === 'GET') {
    const query = new URLSearchParams(search || '');
    const path = layoutDeltaFile(query.get('key') || '', query.get('from') || '');
    if (path) send(res, 200, regularFileBuffer(path, JSON_MAX_BYTES, 'layout changes'), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    else sendEmpty(res, 204);
    return true;
  }
  if (pathname === '/api/layouts/reimport' && req.method === 'POST') {
    try {
      const { key } = await readJsonBody(req);
      const record = layoutWatch.importOf(String(key || ''));
      if (!record) throw codedError(404, 'E8006', `The server does not know how ${key || 'this layout'} was imported; open the file again`);
      const operation = createOperation('stream-import', (current) => importStreamLayout(record.body, current));
      sendJson(res, 202, publicOperation(operation), { location: `/api/operations/${operation.id}` });
    } catch (error) { sendApiError(res, error.status || 500, error, 'E6004'); }
    return true;
  }
  return false;
}

async function handleExtensionApi(req, res, pathname, search) {
  if (pathname === '/api/profiles/source' && req.method === 'GET') {
    const id = new URLSearchParams(search || '').get('id') || '';
    const path = id ? profileSourceFile(id) : null;
    if (!path) sendApiError(res, 404, new Error(`No layer profile file with id ${id || '(empty)'} is in use by this server`), 'E5008');
    else sendJson(res, 200, { id, path });
    return true;
  }
  if (pathname === '/api/extensions' && (req.method === 'GET' || req.method === 'HEAD')) {
    await extensionRegistry.syncEnabled();
    sendJson(res, 200, extensionRegistry.publicList());
    return true;
  }
  // Technology edits and marked passives: POST { entries: [{ kind, key }] } reads, PUT { kind, key, value } writes.
  if (pathname === '/api/user-data' && (req.method === 'POST' || req.method === 'PUT')) {
    try {
      const body = await readJsonBody(req, USER_DATA_MAX_BYTES);
      sendJson(res, 200, req.method === 'PUT' ? { entry: userData.write(body.kind, body.key, body.value) } : { entries: userData.readMany(body.entries) });
    } catch (error) { sendApiError(res, error.status || 500, error, 'E9001'); }
    return true;
  }
  if (pathname === '/api/plugins') { await handlePluginManager(req, res); return true; }
  if (pathname === '/api/plugins/doctor' && req.method === 'GET') {
    // What the viewer itself does with Python, then the plugins.
    const own = [];
    for (const [purpose, packages] of [['Reading GDS and OASIS', STREAM_PACKAGES], ['Tracing nets', TRACE_PACKAGES]]) {
      const python = await pythonWith(packages);
      own.push({ id: '', ...(python ? { level: 'ok', message: `${purpose}: ${python}` }
        : { level: 'warning', message: `${purpose} needs a Python with ${packages.join(' and ')}`, hint: missingPackages(pythonExecutable, purpose, packages), command: installCommand(pythonExecutable, packages) }) });
    }
    if ([...extensionRegistry.extensions.values()].some((entry) => entry.backend?.kind === 'command')) own.push({ id: '', level: 'ok', message: `Plugins run with ${extensionRegistry.python}`, hint: 'Another one: vl3d setup --python FILE --write' });
    sendJson(res, 200, { checks: [...own, ...extensionRegistry.doctor()] });
    return true;
  }
  if (pathname === '/api/layouts/source' && req.method === 'GET') {
    const key = new URLSearchParams(search || '').get('key') || '';
    let path = null;
    try { path = key ? layoutSourceFile(key) : null; } catch (error) { sendApiError(res, 500, error, 'E7002'); return true; }
    if (!path) sendApiError(res, 404, new Error(`No server-side layout file is known for ${key || 'an empty key'}`), 'E8006');
    else sendJson(res, 200, { key, path });
    return true;
  }
  const match = pathname.match(/^\/api\/(ext|services)\/([^/]+)(?:\/(.*))?$/);
  if (!match) return false;
  try {
    if (match[1] === 'services') await extensionRegistry.proxyService(req, res, match[2], match[3] || '', search, securityHeaders());
    else await extensionRegistry.proxy(req, res, match[2], match[3] || '', search, securityHeaders());
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendApiError(res, error.status || 502, error, 'E8010');
  }
  return true;
}

const oaDisabled = () => new Error('OA loading is disabled; start the server with --enable-oa');

async function handleApi(req, res, pathname, search = '') {
  if (!pathname.startsWith('/api/')) return false;
  if (!isLoopback(req.socket.remoteAddress)) {
    sendApiError(res, 403, new Error('The OA loader is available only from the local machine'), 'E2022');
    return true;
  }
  if (!sameOriginRequest(req)) {
    sendApiError(res, 403, new Error('Cross-origin OA requests are not allowed'), 'E2022');
    return true;
  }
  if (await handleExtensionApi(req, res, pathname, search)) return true;
  if (await handleReloadApi(req, res, pathname, search)) return true;
  const guide = req.method === 'GET' ? { '/api/guides/pin-annotation': 'PIN_ANNOTATION.md', '/api/guides/plugins': 'PLUGINS.md' }[pathname] : null;
  if (guide) {
    try {
      const bytes = regularFileBuffer(join(root, 'docs', guide), 1024 * 1024, `public guide ${guide}`);
      send(res, 200, bytes, { 'cache-control': 'no-cache' });
    } catch (error) { sendApiError(res, 500, error, 'E4002'); }
    return true;
  }
  if (pathname === '/api/examples' && req.method === 'GET') {
    // Read-only list of the bundled example layouts that exist in this installation, and those of the enabled plugins.
    await extensionRegistry.syncEnabled();
    const examples = BUNDLED_EXAMPLES.filter((example) => { try { return statSync(join(root, 'examples', example.file)).isFile(); } catch { return false; } })
      .map(({ id, name, description }) => ({ id, name, description, url: `/api/examples/${id}` }));
    sendJson(res, 200, { examples: [...examples, ...extensionRegistry.examples().map((example) => ({ ...example, url: `/api/examples/${example.id}` }))] });
    return true;
  }
  const exampleMatch = pathname.match(/^\/api\/examples\/([A-Za-z0-9._-]{1,120})$/);
  if (exampleMatch && exampleMatch[1] !== 'physical-trace' && req.method === 'GET') {
    const example = BUNDLED_EXAMPLES.find((candidate) => candidate.id === exampleMatch[1]);
    const file = example ? join(root, 'examples', example.file) : extensionRegistry.exampleFile(exampleMatch[1]);
    if (!file) { sendApiError(res, 404, codedError(404, 'E8006', `Unknown example ${exampleMatch[1]}`), 'E8006'); return true; }
    try {
      const bytes = regularFileBuffer(file, JSON_MAX_BYTES, `example ${exampleMatch[1]}`);
      sendJson(res, 200, parseJsonBuffer(/\.gz$/i.test(file) ? gunzipSync(bytes, { maxOutputLength: JSON_MAX_BYTES }) : bytes, `example ${exampleMatch[1]}`));
    } catch (error) { sendApiError(res, 500, error, 'E4002'); }
    return true;
  }
  if (pathname === '/api/examples/physical-trace' && req.method === 'GET') {
    try {
      const bytes = regularFileBuffer(join(root, 'examples/physical-trace-demo.json'), JSON_MAX_BYTES, 'public physical trace example');
      sendJson(res, 200, parseJsonBuffer(bytes, 'public physical trace example'));
    } catch (error) { sendApiError(res, 500, error, 'E4002'); }
    return true;
  }
  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, {
      apiVersion: 3,
      status: shutdownState ? 'stopping' : 'ok',
      mode: opts.nativePrivate ? 'native-private' : 'web',
      host: opts.host,
      port: listeningPort,
      oaEnabled: opts.enableOa,
      streamImportAvailable: Boolean(pythonExecutable),
      physicalTraceAvailable: Boolean(pythonExecutable),
      active: {
        oaExport: activeExportKey || null,
        streamImport: activeStreamImport || null,
        operations: [...operations.values()].filter((operation) => (
          operation.state === 'running' || operation.state === 'cancelling'
        )).length,
      },
    });
    return true;
  }
  const operationMatch = pathname.match(/^\/api\/operations\/([a-f0-9]{40})$/);
  if (operationMatch && req.method === 'GET') {
    pruneOperations();
    const operation = operations.get(operationMatch[1]);
    if (!operation) {
      sendApiError(res, 404, new Error('Operation was not found or has expired'), 'E9003');
      return true;
    }
    sendJson(res, 200, publicOperation(operation));
    return true;
  }
  if (operationMatch && req.method === 'DELETE') {
    pruneOperations();
    const operation = operations.get(operationMatch[1]);
    if (!operation) {
      sendApiError(res, 404, new Error('Operation was not found or has expired'), 'E9003');
      return true;
    }
    if (cancelOperation(operation)) {
      sendJson(res, 202, publicOperation(operation));
    } else {
      operations.delete(operation.id);
      sendEmpty(res, 204);
    }
    return true;
  }
  if (pathname === '/api/traces' && req.method === 'POST') {
    try {
      const request = await readJsonBody(req, TRACE_REQUEST_MAX_BYTES);
      let keyMode = false;
      if (request.layoutKey != null) {
        // Server-provided layout: trace the file the server serves for this key instead of a copy in the
        // request body (large layouts exceed the request limit). Same key->path rules as /api/layouts/source.
        if (request.layout != null || request.path != null) throw codedError(400, 'E9003', 'Provide a layoutKey, a layout object or a path, not several');
        const key = typeof request.layoutKey === 'string' ? request.layoutKey : '';
        const path = key && key.length <= 1024 && !/[\x00-\x1f]/.test(key) ? layoutSourceFile(key) : null;
        if (!path) throw codedError(404, 'E8006', `No server-side layout file is known for ${key || 'an empty key'}`);
        delete request.layoutKey;
        request.path = path;
        keyMode = true;
      } else if (request.expectedShapeCount != null) {
        delete request.expectedShapeCount;
      }
      const body = traceService.normalize(request, { keyMode, resourceMode: exportPolicy.resourceMode });
      const operation = createOperation('physical-trace', (record) => traceService.run(body, record));
      sendJson(res, 202, publicOperation(operation), { location: `/api/operations/${operation.id}` });
    } catch (error) {
      sendApiError(res, error.status || 500, error, 'E4004');
    }
    return true;
  }
  if (pathname === '/api/streams/import' && req.method === 'POST') {
    try {
      const body = normalizeStreamImportBody(await readJsonBody(req, STREAM_REQUEST_MAX_BYTES));
      if (wantsOperation(req)) {
        const operation = createOperation('stream-import', (record) => importStreamLayout(body, record));
        sendJson(res, 202, publicOperation(operation), {
          location: `/api/operations/${operation.id}`,
          'preference-applied': 'respond-async',
        });
      } else {
        sendJson(res, 201, await importStreamLayout(body));
      }
    } catch (error) {
      sendApiError(res, error.status || 500, error, 'E6004');
    }
    return true;
  }
  if (pathname === '/api/libraries/state' && req.method === 'GET') {
    const picker = discoverPickerEnvironment();
    sendJson(res, 200, {
      apiVersion: 2,
      oaEnabled: opts.enableOa,
      activeExportKey,
      runtime: {
        dataRoot,
        stateRoot,
        strictSymlinks,
        exportPolicy,
      },
      picker: picker.available
        ? { available: true, provider: picker.provider, display: picker.display }
        : { available: false, reason: picker.reason },
    });
    return true;
  }
  if (pathname === '/api/libraries/pick' && req.method === 'POST') {
    if (!opts.enableOa) {
      sendApiError(res, 503, oaDisabled(), 'E3001');
      return true;
    }
    try {
      const body = await readJsonBody(req, 1024);
      const mode = String(body.mode || 'directory');
      if (!['directory', 'cdsLib'].includes(mode)) {
        throw codedError(400, 'E9003', 'mode must be directory or cdsLib');
      }
      sendJson(res, 200, await runNativePicker(mode));
    } catch (error) {
      sendApiError(res, error.status || 500, error, 'E2019');
    }
    return true;
  }
  if (pathname === '/api/library-sessions' && req.method === 'POST') {
    if (!opts.enableOa) {
      sendApiError(res, 503, oaDisabled(), 'E3001');
      return true;
    }
    try {
      const body = await readJsonBody(req, 16 * 1024);
      sendJson(res, 201, await openLibrarySession(body));
    } catch (error) {
      sendApiError(res, error.status || 500, error, 'E3002');
    }
    return true;
  }
  const librarySessionMatch = pathname.match(/^\/api\/library-sessions\/([a-f0-9]{48})$/);
  if (librarySessionMatch && req.method === 'GET') {
    try {
      sendJson(res, 200, librarySessions.describe(librarySessionMatch[1]));
    } catch (error) {
      sendApiError(res, error.status || 500, error, 'E2023');
    }
    return true;
  }
  if (librarySessionMatch && req.method === 'DELETE') {
    librarySessions.prune();
    if (!librarySessions.sessions.delete(librarySessionMatch[1])) {
      sendApiError(res, 404, new Error('Library session expired or was not found'), 'E2023');
      return true;
    }
    sendEmpty(res, 204);
    return true;
  }
  if (pathname === '/api/layouts/catalog' && req.method === 'GET') {
    sendJson(res, 200, publicCatalog(await currentCatalog()));
    return true;
  }
  if (pathname === '/api/layouts/prepare' && req.method === 'POST') {
    if (!opts.enableOa) {
      sendApiError(res, 503, oaDisabled(), 'E3001');
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const library = String(body.library || '');
      const cell = String(body.cell || '');
      const view = String(body.view || 'layout');
      const sessionId = String(body.sessionId || '');
      if (![library, cell, view].every(validOaName)) {
        throw codedError(400, 'E3010', 'Invalid OA identity');
      }
      const key = layoutKey(library, cell, view);
      let librarySession = await sessionForLayout({ library, cell, view }, sessionId);
      if (!librarySession && sessionId) librarySession = librarySessions.get(sessionId); // says why not
      const usedSession = librarySession?.id;
      let catalog = librarySession ? librarySessions.catalog(librarySession) : await currentCatalog();
      let layout = catalog.layouts.find((candidate) => (
        candidate.key === key && candidate.sourceType === 'oa'
      ));
      if (!layout) {
        throw codedError(404, 'E2017', `OA layout is not registered in cds.lib: ${key}`);
      }
      validateSessionLayoutSource(catalog, layout);
      if (layout.cacheState === 'ready' && body.refresh !== true) {
        sendJson(res, 200, { cached: true, entry: layout.entry });
        return true;
      }
      if (!catalog.cadenceEnv) {
        throw codedError(503, 'E3002', 'No readable Cadence environment is configured');
      }
      if (activeExportKey) {
        throw codedError(409, 'E7004', `Another layout is being prepared: ${activeExportKey}`);
      }
      const prepare = async (operation = null) => {
        activeExportKey = key;
        const startedAt = Date.now();
        try {
          const result = await withManifestLock(async () => {
            librarySession = usedSession ? librarySessions.get(usedSession) : null;
            catalog = librarySession ? librarySessions.catalog(librarySession) : await currentCatalog();
            layout = catalog.layouts.find((candidate) => (
              candidate.key === key && candidate.sourceType === 'oa'
            ));
            if (!layout) throw codedError(404, 'E3009', `OA layout disappeared: ${key}`);
            validateSessionLayoutSource(catalog, layout);
            if (layout.cacheState === 'ready' && body.refresh !== true) {
              return { cached: true, entry: layout.entry };
            }
            return { cached: false, ...await exportOaLayout(catalog, layout, operation) };
          });
          if (usedSession && !result.cached) exportRequests.set(key, sessionRequests.get(usedSession));
          return { ...result, elapsedMs: Date.now() - startedAt };
        } finally {
          activeExportKey = '';
        }
      };
      if (wantsOperation(req)) {
        const operation = createOperation('oa-export', prepare);
        sendJson(res, 202, publicOperation(operation), { location: `/api/operations/${operation.id}`, 'preference-applied': 'respond-async' });
      } else {
        sendJson(res, 200, await prepare());
      }
    } catch (error) {
      sendApiError(res, error.status || 500, error, 'E9001');
    }
    return true;
  }
  sendApiError(res, 404, new Error('Unknown API endpoint'), 'E9003');
  return true;
}

// Static files of explicitly mounted extensions: loopback clients only, no traversal or symlink escape.
function handleExtensionStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
    return;
  }
  if (!isLoopback(req.socket.remoteAddress)) {
    sendApiError(res, 403, new Error('Extension files are available only from the local machine'), 'E2022');
    return;
  }
  const match = pathname.match(/^\/ext\/([^/]+)\/(.+)$/);
  try {
    if (!match) throw Object.assign(new Error('Extension file path is not allowed'), { status: 404, code: 'E2024' });
    extensionRegistry.serveStatic(req, res, match[1], match[2], securityHeaders());
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendApiError(res, error.status || 404, error, 'E2024');
  }
}

async function handleStatic(req, res, pathname, search) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
    return;
  }
  if (pathname.includes('\0')) {
    send(res, 400, 'Bad request');
    return;
  }
  if (pathname === '/favicon.ico') { // browsers ask for it by themselves
    res.writeHead(204, { 'cache-control': 'max-age=86400' });
    res.end();
    return;
  }
  if (pathname === '/') {
    redirect(res, `/public/${search}`);
    return;
  }
  if (pathname === '/public') {
    redirect(res, `/public/${search}`);
    return;
  }
  const dataRoute = pathname === '/public/data' || pathname.startsWith('/public/data/');
  const boundary = dataRoute ? dataRoot : root;
  const relativePath = dataRoute
    ? pathname.replace(/^\/public\/data\/?/, '')
    : pathname.replace(/^\/+/, '');
  let filePath = resolve(boundary, relativePath);
  if (!isWithin(boundary, filePath)) {
    send(res, 403, 'Forbidden');
    return;
  }
  try {
    let metadata = statSync(filePath);
    if (metadata.isDirectory()) {
      filePath = join(filePath, 'index.html');
      metadata = statSync(filePath);
    }
    filePath = realpathSync(filePath);
    // Installed plugins live under the data directory but are served only through /ext/<id>/.
    if (!isWithin(boundary, filePath) || !isAllowedPublicFile(filePath) || (dataRoute && isWithin(join(dataRoot, 'plugins'), filePath))) {
      send(res, 403, 'Forbidden');
      return;
    }
    metadata = statSync(filePath);
    if (!metadata.isFile()) {
      send(res, 404, 'Not found');
      return;
    }
    const extension = extname(filePath).toLowerCase();
    const canUseGzip = compressible.has(extension) && acceptsGzip(req.headers['accept-encoding']);
    let servedPath = filePath;
    let servedMetadata = metadata;
    let contentEncoding = null;
    if (canUseGzip) {
      try {
        const gzipPath = `${filePath}.gz`;
        const gzipMetadata = statSync(gzipPath);
        const realGzipPath = realpathSync(gzipPath);
        if (gzipMetadata.isFile() && gzipMetadata.mtimeMs >= metadata.mtimeMs
            && isAllowedPublicFile(realGzipPath)) {
          servedPath = realGzipPath;
          servedMetadata = gzipMetadata;
          contentEncoding = 'gzip';
        }
      } catch {
        // Precompressed sidecars are optional.
      }
    }
    const etag = weakEtag(servedMetadata);
    // The layout reader unpacks the sidecar itself: the browser then hands over a few megabytes, not a hundred.
    const packed = contentEncoding && dataRoute && req.headers['x-vl3d-packed'] === '1';
    const headers = securityHeaders({
      'content-type': packed ? 'application/gzip' : types.get(extension) || 'application/octet-stream',
      'content-length': servedMetadata.size,
      'cache-control': cacheControl(pathname),
      etag,
      'last-modified': servedMetadata.mtime.toUTCString(),
      vary: 'Accept-Encoding, X-VL3D-Packed',
    });
    if (packed) headers['x-vl3d-packed'] = 'gzip';
    else if (contentEncoding) headers['content-encoding'] = contentEncoding;
    if (!pathname.endsWith('/public/data/manifest.json') && req.headers['if-none-match'] === etag) {
      delete headers['content-length'];
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(servedPath);
    stream.on('error', (error) => res.destroy(error));
    stream.pipe(res);
  } catch {
    send(res, 404, 'Not found');
  }
}

try {
  await initializeNativeControl();
} catch (error) {
  process.stderr.write(`${JSON.stringify(errorPayload(error, 'E8009'))}\n`);
  process.exit(1);
}

if (parentPipeEnded) process.exit(0);

ensureInitialManifest();
removeAbandonedStages();

server = createServer(async (req, res) => {
  if (!validHostRequest(req)) {
    send(res, 421, 'Invalid Host header');
    return;
  }
  if (!validFetchSite(req)) {
    send(res, 403, 'Cross-site requests are not allowed');
    return;
  }
  let url;
  let pathname;
  try {
    url = new URL(req.url || '/', `http://127.0.0.1:${listeningPort || opts.port || 80}`);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    send(res, 400, 'Bad request');
    return;
  }
  if (privateRoute(pathname) && !validBearerRequest(req)) {
    sendJson(res, 401, errorPayload(new Error('Native backend bearer authentication failed'), 'E8009'), {
      'www-authenticate': 'Bearer realm="VL3D native backend"',
    });
    return;
  }
  try {
    if (await handleApi(req, res, pathname, url.search)) return;
    if (pathname.startsWith('/ext/')) {
      handleExtensionStatic(req, res, pathname);
      return;
    }
    await handleStatic(req, res, pathname, url.search);
  } catch (error) {
    sendApiError(res, error.status || 500, error, 'E9001');
  }
});

function beginShutdown(signal) {
  const code = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 0;
  if (shutdownState) {
    for (const pid of activeProcessGroups) signalProcessGroup(pid, 'SIGKILL');
    process.exit(code);
  }
  shutdownState = { code, serverClosed: false, timer: null };
  extensionRegistry.stopAll();
  if (serverListening) {
    server.close(() => {
      serverListening = false;
      shutdownState.serverClosed = true;
      finishShutdownIfReady();
    });
    server.closeIdleConnections?.();
  } else {
    shutdownState.serverClosed = true;
  }
  for (const pid of activeProcessGroups) signalProcessGroup(pid, 'SIGTERM');
  shutdownState.timer = setTimeout(() => {
    for (const pid of activeProcessGroups) signalProcessGroup(pid, 'SIGKILL');
    process.exit(code);
  }, 3000);
  finishShutdownIfReady();
}

// A push from another Virtuoso (tools/vl3d_push.il) keeps its helper process as long as a viewer shows the directory.
const serverNote = join(dataRoot, `.viewer-${process.pid}`);
function noteServerInDataDirectory() {
  try {
    const start = readFileSync('/proc/self/stat', 'utf8').split(')').pop().trim().split(/\s+/)[19];
    writeFileSync(serverNote, `${process.pid} ${start}\n`, { mode: 0o600 });
  } catch { /* a directory that is only read, or no /proc */ }
}

process.on('exit', () => {
  extensionRegistry.stopAll();
  try { unlinkSync(serverNote); } catch { /* was not written */ }
});
process.on('SIGINT', () => beginShutdown('SIGINT'));
process.on('SIGTERM', () => beginShutdown('SIGTERM'));

server.listen(opts.port, opts.host, () => {
  const address = server.address();
  listeningPort = typeof address === 'object' && address ? address.port : opts.port;
  updateAcceptedHosts(listeningPort);
  serverListening = true;
  noteServerInDataDirectory();
  const displayHost = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  console.log(`VL3D_READY ${JSON.stringify({
    host: opts.host,
    port: listeningPort,
    ...(opts.nativePrivate ? { advancedSettings: startupAdvancedSettings } : {}),
  })}`);
  console.log(`Serving ${root} at http://${displayHost}:${listeningPort} (OA ${opts.enableOa ? 'enabled' : 'disabled'})`);
  if (parentPipeEnded) beginShutdown('PARENT_EOF');
});
