// Manifest, library sessions and the load dialog.
import { SRC_URL } from './dom.js';
import { S, app } from './state.js';
import { recordBootFailure } from './boot.js';
import { advancedSettingsBtn, byId, cadenceEnvInput, cdsLibInput, cellSearch, cellSelect, cellStats, fileInput, libraryDialog, libraryDialogMessage, libraryLabel, libraryNameInput, libraryPathInput, loadLibraryBtn, loadSourceKind, openCellBtn, params, pickInfo, refreshCellBtn, rememberLibrarySettings, resolvedSettings, viewsInput } from './dom.js';
import { codedError, errorDetails, renderErrorMessage, responseError } from './util.js';
import { requestRender } from './render-loop.js';
import { cancelPhysicalTrace } from './selection.js';
import { updateStats } from './public-state.js';
import { beginLoadTask, endLoadTask, importStep } from './load-task.js';
import { tasks } from '../task-area.js';

const LIBRARY_SETTINGS_KEY = 'vl3d.librarySettings.v1';
const LIBRARY_SESSION_KEY = 'vl3d.librarySession.v1';

export function showError(error) {
  if (!errorDetails(error).code) error = codedError('E9001', errorDetails(error).message, error);
  console.error(error);
  endLoadTask(error);
  cellStats.textContent = 'Load failed';
  renderErrorMessage(pickInfo, error);
  if (window.__VL3D_APP_BOOTING) recordBootFailure(error);
  window.__VL3D_APP_BOOTING = false;
}

export function handleLoadError(error) {
  if (error?.name === 'AbortError') return;
  showError(error);
  if (S.librarySession && /E2003|E2008|E2009|E2023|E3009/.test(errorDetails(error).code)) {
    loadSourceKind.value = 'oa'; syncLoadSourceFields(); showLoadIssue(error);
  }
}

function syncLoadControls() {
  const pending = Boolean(S.pendingLoadKey);
  if (byId('applyLibraryBtn')) byId('applyLibraryBtn').disabled = pending || S.libraryRequestPending;
  if (cellSearch) cellSearch.disabled = pending || S.libraryRequestPending || !S.layoutCatalog.size;
  if (cellSelect) {
    const hasOptions = [...cellSelect.options].some((option) => Boolean(option.value));
    cellSelect.disabled = pending || S.libraryRequestPending || !hasOptions;
  }
  updateCellControlState();
}

export function beginLayoutLoad(key = '') {
  cancelImportOperation();
  cancelPhysicalTrace(true);
  S.loadGeneration += 1;
  if (S.layerTransformFrame != null) cancelAnimationFrame(S.layerTransformFrame);
  if (S.layerTransformTimer != null) window.clearTimeout(S.layerTransformTimer);
  S.layerTransformFrame = null;
  S.layerTransformTimer = null;
  S.layerAdjusting = false;
  S.prepareController?.abort();
  S.loadController?.abort();
  S.prepareController = null;
  S.loadController = null;
  S.pendingLoadKey = key;
  showGuide(false);
  app.noteLoadStart(key);
  syncLoadControls();
  requestRender('overlay');
  return S.loadGeneration;
}

// The start page makes room while something is opened, and comes back when nothing was.
function showGuide(wanted) {
  const guide = byId('sceneGuide');
  if (guide && !S.currentData) guide.hidden = !wanted;
}

export function finishLayoutLoad(generation, key) {
  if (generation !== S.loadGeneration || S.pendingLoadKey !== key) return;
  S.prepareController = null;
  S.loadController = null;
  S.pendingLoadKey = '';
  showGuide(true);
  syncLoadControls();
  requestRender('overlay');
}

export function cancelCurrentLoad() {
  cancelImportOperation();
  if (!S.pendingLoadKey) return;
  S.loadGeneration += 1;
  S.prepareController?.abort();
  S.loadController?.abort();
  S.prepareController = null;
  S.loadController = null;
  S.pendingLoadKey = '';
  showGuide(true);
  endLoadTask();
  if (S.layoutCatalog.size) renderCatalogOptions(cellSearch?.value || '', cellSelect?.value);
  syncLoadControls();
  if (S.currentData) {
    updateStats();
    pickInfo.textContent = 'Load canceled · current layout kept';
  } else {
    cellStats.textContent = 'Load canceled';
    pickInfo.textContent = 'Select a layout cell to continue';
  }
  requestRender();
}

export async function loadManifest() {
  let response;
  try {
    response = await fetch(new URL('../data/manifest.json', SRC_URL), { cache: 'no-store' });
  } catch (error) {
    throw codedError('E8006', `Layout manifest fetch failed: ${error.message}`, error);
  }
  if (!response.ok) throw codedError('E8006', `Layout manifest fetch failed (${response.status})`);
  try {
    S.manifest = await response.json();
  } catch (error) {
    throw codedError('E7002', `Layout manifest is not valid JSON: ${error.message}`, error);
  }
  if (!S.manifest || S.manifest.schemaVersion !== 2 || !Array.isArray(S.manifest.cells)) {
    throw codedError('E7002', 'Layout manifest must be a schema-v2 object with a cells array');
  }
}

export function entryKey(entry) {
  // Two files with the same library, cell and view: the later one has a `variant` (its file name).
  return `${entry?.library || ''}/${entry?.cell || ''}/${entry?.view || 'layout'}${entry?.variant ? `#${entry.variant}` : ''}`;
}

export function mergeManifestEntry(entry) {
  if (!entry) return;
  const cells = Array.isArray(S.manifest?.cells) ? S.manifest.cells : [];
  const key = entryKey(entry);
  const index = cells.findIndex((candidate) => entryKey(candidate) === key);
  if (index >= 0) cells[index] = entry;
  else cells.push(entry);
  S.manifest = { ...(S.manifest || {}), cells };
}

function cachedCatalog() {
  return (S.manifest?.cells || []).map((entry) => ({
    key: entryKey(entry),
    library: entry.library,
    cell: entry.cell,
    view: entry.view || 'layout',
    ...(entry.variant ? { variant: entry.variant } : {}),
    cacheState: 'ready',
    sourceType: entry.source?.type || 'cache',
    entry,
  }));
}

function sessionPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidate = payload.session || payload.current || payload;
  return candidate?.sessionId && candidate?.library ? candidate : null;
}

function rememberedLibrarySessionId() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(LIBRARY_SESSION_KEY) || 'null');
    return /^[a-f0-9]{48}$/.test(String(saved?.sessionId || '')) ? saved.sessionId : '';
  } catch {
    sessionStorage.removeItem(LIBRARY_SESSION_KEY);
    return '';
  }
}

function rememberLibrarySession(session) {
  if (!session?.sessionId) return;
  try {
    sessionStorage.setItem(LIBRARY_SESSION_KEY, JSON.stringify({
      sessionId: session.sessionId,
      library: session.library?.name || '',
      path: session.library?.path || '',
    }));
  } catch {}
}

function forgetLibrarySession() {
  try {
    sessionStorage.removeItem(LIBRARY_SESSION_KEY);
  } catch {}
}

function reportLibraryRecoveryError(error) {
  S.libraryRecoveryError = error;
  S.librarySession = null;
  S.oaApiAvailable = false;
  S.layoutCatalog = new Map();
  if (libraryLabel) {
    libraryLabel.textContent = 'Reload library';
    libraryLabel.title = errorDetails(error).message;
    libraryLabel.classList.remove('is-loaded');
  }
  renderErrorMessage(pickInfo, error, ' Use Change source / Load to restore the cell list.');
}

export function requestedLayoutKey() {
  const library = params.get('library') || params.get('lib') || '';
  const cell = params.get('cell') || '';
  const view = params.get('view') || 'layout';
  return library && cell ? entryKey({ library, cell, view, variant: params.get('variant') || '' }) : '';
}

const CELLS_ON_START_PAGE = 6;

// The cells that are ready in the data directory are the catalog while no OA library is loaded: in the
// cell list, in the Load window and, before anything is open, on the start page.
export function listCachedCells(preferredKey = cellSelect?.value || '') {
  if (S.librarySession) return;
  S.layoutCatalog = new Map(cachedCatalog().map((record) => [record.key, record]));
  renderCatalogOptions(cellSearch?.value || '', preferredKey);
  const guide = byId('sceneGuide');
  if (!guide || guide.hidden) return;
  guide.querySelector('.guide-cells')?.remove();
  const records = [...S.layoutCatalog.values()];
  if (!records.length) return;
  const box = document.createElement('span');
  box.className = 'guide-actions guide-cells';
  box.setAttribute('aria-label', 'Layouts in the data directory');
  for (const record of records.slice(0, CELLS_ON_START_PAGE)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = cellTitle(record);
    button.title = `Open ${record.key}`;
    button.addEventListener('click', () => {
      if (cellSearch) cellSearch.value = '';
      cellSelect.value = record.key;
      app.loadSelectedCell(false).catch(handleLoadError);
    });
    box.append(button);
  }
  if (records.length > CELLS_ON_START_PAGE) {
    const more = document.createElement('button');
    more.type = 'button';
    more.textContent = `All ${records.length} cells…`;
    more.addEventListener('click', () => openLibraryDialog());
    box.append(more);
  }
  guide.insertBefore(box, guide.querySelector('.guide-actions'));
}

const cellTitle = (record) => `${record.cell}${record.view && record.view !== 'layout' ? `/${record.view}` : ''}${record.variant ? ` · ${record.variant}` : ''}`;

export function exactCachedRecord(key) {
  return cachedCatalog().find((record) => record.key === key) || null;
}

export function restoreRememberedSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(LIBRARY_SETTINGS_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    if (libraryPathInput) libraryPathInput.value = saved.path || '';
    if (libraryNameInput) libraryNameInput.value = saved.libraryName || '';
    if (cdsLibInput) cdsLibInput.value = saved.cdsLib || '';
    if (cadenceEnvInput) cadenceEnvInput.value = saved.cadenceEnv || '';
    if (viewsInput) viewsInput.value = Array.isArray(saved.views) ? saved.views.join(', ') : '';
    if (byId('pdkProfileInput')) byId('pdkProfileInput').value = saved.pdkProfile || '';
    if (byId('pdkSearchDirsInput')) byId('pdkSearchDirsInput').value = (saved.pdkProfileDirs || []).join('; ');
    if (byId('loadResourceMode')) byId('loadResourceMode').value = saved.resourceMode || '';
    if (byId('loadStrictChecks')) byId('loadStrictChecks').value = typeof saved.strictSymlinks === 'boolean' ? String(saved.strictSymlinks) : '';
    if (rememberLibrarySettings) rememberLibrarySettings.checked = true;
  } catch {
    localStorage.removeItem(LIBRARY_SETTINGS_KEY);
  }
}

function currentLibraryOverrides() {
  const overrides = {};
  const cdsLib = cdsLibInput?.value.trim() || '';
  const cadenceEnv = cadenceEnvInput?.value.trim() || '';
  const libraryName = libraryNameInput?.value.trim() || '';
  const views = (viewsInput?.value || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (cdsLib) overrides.cdsLib = cdsLib;
  if (cadenceEnv) overrides.cadenceEnv = cadenceEnv;
  if (libraryName) overrides.libraryName = libraryName;
  if (views.length) overrides.views = views;
  if (S.temporaryLibraryName && loadSourceKind?.value === 'oa') overrides.libraryName = S.temporaryLibraryName;
  const profile = byId('pdkProfileInput')?.value.trim();
  const directories = (byId('pdkSearchDirsInput')?.value || '').split(';').map((value) => value.trim()).filter(Boolean);
  if (profile) overrides.pdkProfile = profile;
  if (directories.length) overrides.pdkProfileDirs = directories;
  if (byId('loadResourceMode')?.value) overrides.resourceMode = byId('loadResourceMode').value;
  if (byId('loadStrictChecks')?.value) overrides.strictSymlinks = byId('loadStrictChecks').value === 'true';
  return overrides;
}

function rememberCurrentSettings(path, overrides) {
  try {
    if (!rememberLibrarySettings?.checked) {
      localStorage.removeItem(LIBRARY_SETTINGS_KEY);
      return;
    }
    const saved = { path, ...overrides };
    if (S.temporaryLibraryName) { delete saved.libraryName; if (libraryNameInput.value.trim()) saved.libraryName = libraryNameInput.value.trim(); }
    localStorage.setItem(LIBRARY_SETTINGS_KEY, JSON.stringify(saved));
  } catch {}
}

function setLibraryDialogMessage(message, isError = false, suffix = '') {
  if (!libraryDialogMessage) return;
  if (isError) renderErrorMessage(libraryDialogMessage, message, suffix);
  else libraryDialogMessage.textContent = `${message}${suffix}`;
  libraryDialogMessage.classList.toggle('is-error', isError);
}

export function openLibraryDialog(message = '', isError = false, suffix = '') {
  syncLoadSourceFields();
  setLibraryDialogMessage(message || 'Choose a source. Required inputs appear here; Advanced contains optional overrides.', isError, suffix);
  if (libraryDialog && !libraryDialog.open) libraryDialog.showModal();
  // Cells may have been exported since the page was opened.
  if (!S.librarySession && !S.pendingLoadKey) loadManifest().then(() => { listCachedCells(); syncDialogCells(); }).catch(() => {});
  window.setTimeout(() => (loadSourceKind.value === 'oa' ? libraryPathInput : loadSourceKind.value === 'stream' ? byId('streamPathInput') : byId('chooseBrowserFileBtn'))?.focus(), 0);
}

export function closeLibraryDialog() {
  if (libraryDialog?.open) libraryDialog.close();
}

function describeResolvedSession(session) {
  const lines = [];
  if (session?.resolved?.cdsLib) lines.push(`cds.lib: ${session.resolved.cdsLib}`);
  if (session?.resolved?.cadenceEnv) lines.push(`Cadence environment script: ${session.resolved.cadenceEnv}`);
  if (session?.resolved?.pdkProfile) lines.push(`PDK profile (${session.resolved.pdkProfileSource || 'selected'}): ${session.resolved.pdkProfile}`);
  lines.push('Mapping completeness is checked in Layers and trace diagnostics after opening a cell.');
  updateLoadInputStatus(session);
  for (const warning of session?.warnings || []) {
    const message = typeof warning === 'string' ? warning : (warning?.message || warning?.code || JSON.stringify(warning));
    lines.push(`Warning: ${message}`);
  }
  if (resolvedSettings) {
    resolvedSettings.hidden = !lines.length;
    resolvedSettings.textContent = lines.join('\n');
  }
}

function applyLibrarySession(session) {
  S.libraryRecoveryError = null;
  S.librarySession = session;
  S.oaApiAvailable = Boolean(session?.sessionId);
  rememberLibrarySession(session);
  const libraryName = String(session?.library?.name || '');
  const records = (Array.isArray(session?.layouts) ? session.layouts : [])
    .filter((record) => !libraryName || record.library === libraryName)
    .map((record) => ({ ...record, key: record.key || entryKey(record) }));
  for (const record of records) mergeManifestEntry(record.entry);
  S.layoutCatalog = new Map(records.map((record) => [record.key, record]));
  if (libraryLabel) {
    libraryLabel.textContent = libraryName || 'No library';
    libraryLabel.title = session?.library?.path || libraryName || 'No library loaded';
    libraryLabel.classList.toggle('is-loaded', Boolean(libraryName));
  }
  if (libraryPathInput && session?.library?.path) libraryPathInput.value = session.library.path;
  // Resolved automatic values are status, not persistent manual overrides.
  describeResolvedSession(session);
  if (cellSearch) {
    cellSearch.value = '';
    cellSearch.disabled = !records.length;
  }
  renderCatalogOptions('', requestedLayoutKey());
  syncDialogCells();
  pickInfo.textContent = records.length
    ? `${records.length} layout cell${records.length === 1 ? '' : 's'} in ${libraryName}`
    : `No layout cells found in ${libraryName}`;
}

export async function restoreLibrarySession() {
  let stateError = null;
  try {
    const response = await fetch(new URL('../../api/libraries/state', SRC_URL), { cache: 'no-store' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) stateError = responseError(payload, `Library service state failed (${response.status})`);
    else {
      const session = sessionPayload(payload);
      if (session) {
        applyLibrarySession(session);
        return session;
      }
    }
  } catch (error) {
    stateError = codedError('E8006', `Library service is unavailable: ${error.message}`, error);
  }

  const sessionId = rememberedLibrarySessionId();
  if (!sessionId) {
    if (stateError) reportLibraryRecoveryError(stateError);
    return null;
  }
  try {
    const response = await fetch(new URL(`../../api/library-sessions/${sessionId}`, SRC_URL), { cache: 'no-store' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const failure = responseError(payload, `Library session recovery failed (${response.status})`);
      if (!errorDetails(failure).code) failure.code = 'VL3D-E2023';
      forgetLibrarySession();
      reportLibraryRecoveryError(failure);
      return null;
    }
    const session = sessionPayload(payload);
    if (!session) throw codedError('E2023', 'Library session recovery returned invalid data');
    applyLibrarySession(session);
    return session;
  } catch (error) {
    const failure = errorDetails(error).code
      ? error
      : codedError('E8006', `Library session recovery failed: ${error.message}`, error);
    if (errorDetails(failure).code === 'VL3D-E2023') forgetLibrarySession();
    reportLibraryRecoveryError(failure);
    return null;
  }
}

async function createLibrarySession(path) {
  const selectedPath = String(path || '').trim();
  if (!selectedPath) {
    openLibraryDialog(codedError('E2015', 'Enter an absolute library path.'), true);
    return null;
  }
  const overrides = currentLibraryOverrides();
  S.libraryRequestPending = true;
  syncLoadControls();
  setLibraryDialogMessage(`Loading ${selectedPath}…`);
  const task = tasks.start({ id: 'library', title: `Reading the library ${selectedPath.split('/').filter(Boolean).pop() || ''}` });
  try {
    const response = await fetch(new URL('../../api/library-sessions', SRC_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: selectedPath, overrides }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw responseError(payload, `Library load failed (${response.status})`);
    const session = sessionPayload(payload);
    if (!session) throw codedError('E9003', 'Library service returned an invalid session');
    rememberCurrentSettings(selectedPath, overrides);
    applyLibrarySession(session);
    task.done();
    const needsInput = (session.warnings || []).filter((warning) => /E2003|E2009/.test(errorDetails(warning).code));
    if (needsInput.length) {
      for (const warning of needsInput) showLoadIssue(warning);
      byId('continueLoadedLibraryBtn').hidden = false;
      setLibraryDialogMessage('Cell list is ready. Complete the highlighted input for a fresh OA export, or continue to cached cells.');
    } else {
      setLibraryDialogMessage('Library ready. Choose a cell below, then Open cell.');
      byId('loadCellSelect')?.focus();
    }
    return session;
  } catch (error) {
    const reported = errorDetails(error).code
      ? error
      : codedError('E8006', `Library service request failed: ${error.message}`, error);
    task.fail(errorDetails(reported).message);
    showLoadIssue(reported);
    return null;
  } finally {
    S.libraryRequestPending = false;
    syncLoadControls();
  }
}

export async function pickLibrary() {
  loadSourceKind.value = 'oa'; syncLoadSourceFields();
  setLibraryDialogMessage('Opening the Linux file chooser…');
  if (libraryDialog && !libraryDialog.open) libraryDialog.showModal();
  S.libraryRequestPending = true;
  syncLoadControls();
  try {
    const response = await fetch(new URL('../../api/libraries/pick', SRC_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw responseError(payload, `Native picker unavailable (${response.status})`);
    if (payload.canceled || !payload.path) {
      openLibraryDialog('No directory selected. Enter a library path manually.');
      return;
    }
    if (libraryPathInput) libraryPathInput.value = payload.path;
  } catch (error) {
    const reported = errorDetails(error).code
      ? error
      : codedError('E2019', `Native picker request failed: ${error.message}`, error);
    openLibraryDialog(reported, true, '. Enter a library path manually.');
    return;
  } finally {
    S.libraryRequestPending = false;
    syncLoadControls();
  }
  await createLibrarySession(libraryPathInput?.value || '');
}

function localSourceIsJson() {
  return /\.json(?:\.gz)?$/i.test(byId('streamPathInput')?.value.trim() || '');
}

export function syncStreamMappingFields() {
  const json = loadSourceKind?.value === 'stream' && localSourceIsJson();
  byId('layerMapRequirement').hidden = json;
  byId('pdkRequirement').hidden = loadSourceKind?.value === 'browser' || json;
  byId('jsonRulesNote').hidden = !json;
}

export function syncLoadSourceFields() {
  const mode = loadSourceKind?.value || 'browser';
  byId('browserLoadFields').hidden = mode !== 'browser';
  byId('oaLoadFields').hidden = mode !== 'oa';
  byId('streamLoadFields').hidden = mode !== 'stream';
  byId('pdkRequirement').hidden = mode === 'browser';
  byId('advancedSettings').hidden = mode === 'browser';
  byId('applyLibraryBtn').textContent = mode === 'browser' ? 'Choose JSON file' : mode === 'oa' ? 'Load library' : 'Import and open';
  byId('continueLoadedLibraryBtn').hidden = true;
  byId('loadCandidates').hidden = true;
  resolvedSettings.hidden = mode !== 'oa' || !S.librarySession;
  updateLoadInputStatus(mode === 'oa' ? S.librarySession : null);
  syncDialogCells();
  syncStreamMappingFields();
}

export function syncDialogCells() {
  // Of the library just loaded or, whatever the source, the cells that are ready to be opened.
  const available = S.librarySession?.sessionId ? loadSourceKind.value === 'oa' : S.layoutCatalog.size > 0;
  byId('loadCellFields').hidden = !available;
  if (!available) return;
  const select = byId('loadCellSelect');
  select.replaceChildren(...[...cellSelect.options].map((option) => option.cloneNode(true)));
  select.value = cellSelect.value;
  byId('loadChosenCellBtn').disabled = !select.value;
}

export function updateLoadInputStatus(session = null) {
  const status = (id, input, resolved, fallback = 'Automatic') => {
    const value = byId(input)?.value.trim();
    const element = byId(id);
    if (element) { element.textContent = value ? 'Selected' : resolved ? 'Automatic · found' : fallback; element.title = value || resolved || ''; }
  };
  status('cdsInputStatus', 'cdsLibInput', session?.resolved?.cdsLib);
  status('cadenceInputStatus', 'cadenceEnvInput', session?.resolved?.cadenceEnv);
  status('pdkInputStatus', 'pdkProfileInput', session?.resolved?.pdkProfile, 'From layout / automatic mapping; inspect Layers');
  status('layerMapInputStatus', 'streamLayerMapInput', '', 'Automatic mapping; inspect Layers');
}

export function showLoadIssue(error) {
  openLibraryDialog(error, true);
  const code = errorDetails(error).code;
  const fields = /E2003/.test(code) ? ['cdsRequirement', 'cdsLibInput', 'cdsInputStatus']
    : /E2009/.test(code) ? ['cadenceRequirement', 'cadenceEnvInput', 'cadenceInputStatus']
      : /E6006/.test(code) ? ['layerMapRequirement', 'streamLayerMapInput', 'layerMapInputStatus']
        : /E6009/.test(code) ? ['pinAnnotationsSettings', 'pinAnnotationsInput'] : null;
  if (/E6006/.test(code) && loadSourceKind.value === 'stream' && localSourceIsJson()) {
    byId('jsonRulesNote').hidden = false;
    setLibraryDialogMessage(error, true, ' JSON keeps its embedded layer rules. Re-import the original GDS/OAS with verified mapping, or correct and refresh the OA export.');
  } else if (fields) {
    byId(fields[0]).open = true;
    if (fields[2]) byId(fields[2]).textContent = 'Needs input';
    window.setTimeout(() => byId(fields[1])?.focus(), 0);
  }
  const candidates = error.details?.candidates || error.details?.topCells || error.details?.tops || [];
  if (Array.isArray(candidates) && candidates.length && /E2008|E6002/.test(code)) {
    S.loadCandidateKind = /E6002/.test(code) ? 'top' : typeof candidates[0] === 'string' ? 'cadence' : 'library';
    byId('loadCandidates').hidden = false;
    byId('loadCandidateLabel').textContent = S.loadCandidateKind === 'library' ? 'Choose the OA library' : S.loadCandidateKind === 'cadence' ? 'Choose the Cadence environment script' : 'Choose the top cell';
    byId('loadCandidateSelect').replaceChildren(...candidates.map((item) => {
      const option = document.createElement('option');
      option.value = typeof item === 'string' ? item : item.name || item.cell;
      option.textContent = typeof item === 'string' ? item : `${item.name || item.cell} · ${item.path || ''}`;
      return option;
    }));
    byId('loadCandidates').scrollIntoView({ block: 'nearest' });
  }
}

function cancelImportOperation() {
  if (!S.pendingImportOperation) return;
  const id = S.pendingImportOperation;
  S.pendingImportOperation = '';
  fetch(new URL(`../../api/operations/${encodeURIComponent(id)}`, SRC_URL), { method: 'DELETE' }).catch(() => {});
}

// Follows an import or export running on the server (its operation as returned by the POST) to its result; null
// when it was cancelled or `wanted()` turned false (the operation is then cancelled too).
export async function followOperation(state, wanted, { onProgress = null, name = 'Layout import', minutes = 10 } = {}) {
  const operationId = state.operationId || '';
  const drop = () => { if (S.pendingImportOperation === operationId) S.pendingImportOperation = ''; if (operationId) fetch(new URL(`../../api/operations/${encodeURIComponent(operationId)}`, SRC_URL), { method: 'DELETE' }).catch(() => {}); return null; };
  if (!wanted()) return drop();
  const gone = () => (S.pendingImportOperation === operationId ? drop() : null); // else it has been told already
  S.pendingImportOperation = operationId;
  const deadline = Date.now() + minutes * 60000;
  while (operationId && !['succeeded', 'failed', 'cancelled'].includes(state.state)) {
    if (!wanted()) return gone();
    if (Date.now() > deadline) { cancelImportOperation(); throw codedError('E6005', `${name} timed out and was canceled. Check the source or choose a smaller top cell.`); }
    const poll = await fetch(new URL(`../../api/operations/${encodeURIComponent(operationId)}`, SRC_URL), { cache: 'no-store' });
    state = await poll.json().catch(() => ({}));
    if (!wanted()) return gone();
    if (!poll.ok) throw responseError(state, `${name}: its state is unavailable`);
    if (state.progress) onProgress?.(state.progress);
    if (!['succeeded', 'failed', 'cancelled'].includes(state.state)) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (S.pendingImportOperation === operationId) S.pendingImportOperation = '';
  if (state.state === 'failed') throw responseError(state, `${name} failed`);
  if (state.state === 'cancelled') return null;
  return state.result || state;
}

/** The address opens the same layout again (F5, a copied link). */
export function rememberInAddress(entry) {
  const url = new URL(window.location.href);
  for (const key of ['example', 'viewState']) url.searchParams.delete(key);
  url.searchParams.set('library', entry.library || '');
  url.searchParams.set('cell', entry.cell || '');
  url.searchParams.set('view', entry.view || 'layout');
  if (entry.variant) url.searchParams.set('variant', entry.variant); else url.searchParams.delete('variant');
  window.history.replaceState(null, '', url);
}

async function loadServerFile() {
  const path = byId('streamPathInput').value.trim();
  if (!path.startsWith('/')) { showLoadIssue(codedError('E6001', 'Enter an absolute file path on the machine running VL3D.')); return false; }
  const overrides = currentLibraryOverrides();
  const payload = { path };
  for (const [field, input] of [['top', 'streamTopInput'], ['layerMapPath', 'streamLayerMapInput'], ['pinAnnotationsPath', 'pinAnnotationsInput']]) {
    const value = byId(input).value.trim(); if (value && !(field === 'layerMapPath' && localSourceIsJson())) payload[field] = value;
  }
  if (overrides.pdkProfile && !localSourceIsJson()) payload.pdkProfilePath = overrides.pdkProfile;
  if (overrides.pdkProfileDirs && !localSourceIsJson()) payload.pdkProfileDirs = overrides.pdkProfileDirs;
  if (overrides.resourceMode) payload.resourceMode = overrides.resourceMode;
  if (overrides.libraryName) payload.library = overrides.libraryName;
  let key = `stream/${path}`;
  const generation = beginLayoutLoad(key);
  const startedAt = performance.now();
  closeLibraryDialog();
  beginLoadTask(`Importing ${path.split('/').pop()}`, { key, cancel: cancelCurrentLoad });
  importStep({ stage: 'import' });
  try {
    // Retain the POST until its operation ID arrives so Cancel can stop the child.
    const response = await fetch(new URL('../../api/streams/import', SRC_URL), {
      method: 'POST', headers: { 'content-type': 'application/json', prefer: 'respond-async' }, body: JSON.stringify(payload),
    });
    const state = await response.json().catch(() => ({}));
    if (!response.ok) throw responseError(state, `Layout import failed (${response.status})`);
    const result = await followOperation(state, () => generation === S.loadGeneration, { onProgress: importStep });
    if (!result) return false;
    if (!result.entry?.path) throw codedError('E9003', 'Layout importer returned no layout entry');
    // From here on it is one of the server's layouts: the same key for reload, tracing and extensions.
    key = entryKey(result.entry);
    S.pendingLoadKey = key;
    mergeManifestEntry(result.entry);
    listCachedCells(key);
    const controller = new AbortController(); S.loadController = controller;
    const data = await app.fetchLayout(result.entry, controller.signal);
    if (generation !== S.loadGeneration) return false;
    const done = await app.activateLayout(data, path, generation, startedAt);
    if (done) rememberInAddress(result.entry);
    return done;
  } catch (error) {
    if (generation !== S.loadGeneration || error?.name === 'AbortError') return false;
    cancelImportOperation(); endLoadTask(error); showLoadIssue(errorDetails(error).code ? error : codedError('E8006', `Layout service request failed: ${error.message}`, error)); return false;
  } finally { finishLayoutLoad(generation, key); }
}

export async function loadPublicExample() {
  closeLibraryDialog();
  const key = 'example/physical-trace';
  const generation = beginLayoutLoad(key);
  const startedAt = performance.now();
  const controller = new AbortController(); S.loadController = controller;
  beginLoadTask('Opening the example “Physical trace demo”', { key, cancel: cancelCurrentLoad });
  try {
    const response = await fetch(new URL('../../api/examples/physical-trace', SRC_URL), { signal: controller.signal });
    if (!response.ok) throw responseError(await response.json().catch(() => ({})), 'The public example is unavailable');
    const raw = await response.json();
    if (generation !== S.loadGeneration || controller.signal.aborted) return false;
    return await app.activateLayout(raw, 'physical-trace-demo.json', generation, startedAt);
  } catch (error) {
    if (generation !== S.loadGeneration || error?.name === 'AbortError') return false;
    endLoadTask(error);
    showLoadIssue(errorDetails(error).code ? error : codedError('E8006', `Example request failed: ${error.message}`, error)); return false;
  } finally { finishLayoutLoad(generation, key); }
}

export async function submitLoadSource() {
  if (loadSourceKind.value === 'browser') { fileInput?.click(); return; }
  if (loadSourceKind.value === 'stream') return loadServerFile();
  return createLibrarySession(libraryPathInput?.value || '');
}

export function renderCatalogOptions(filter = '', preferredKey = cellSelect?.value) {
  if (!cellSelect) return;
  const query = filter.trim().toLocaleLowerCase();
  const records = [...S.layoutCatalog.values()]
    .filter((record) => !query || `${record.key} ${record.library} ${record.cell} ${record.view}`.toLocaleLowerCase().includes(query))
    .sort((first, second) => {
      const firstReady = first.cacheState === 'ready' ? 0 : 1;
      const secondReady = second.cacheState === 'ready' ? 0 : 1;
      return Number(Boolean(first.isBackup)) - Number(Boolean(second.isBackup))
        || firstReady - secondReady || first.key.localeCompare(second.key, undefined, { numeric: true });
    });
  cellSelect.textContent = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = records.length
    ? 'Select a cell'
    : (S.layoutCatalog.size ? 'No matching cell' : 'Load a library first');
  cellSelect.append(placeholder);
  for (const record of records) {
    const option = document.createElement('option');
    const count = record.entry?.shapeCount;
    const state = record.cacheState === 'ready' ? 'ready' : (record.cacheState === 'stale' ? 'refresh' : 'load');
    option.value = record.key;
    option.textContent = `${cellTitle(record)}${record.isBackup ? ' · Backup' : ''} · ${state}${Number.isFinite(count) ? ` · ${count}` : ''}`;
    option.dataset.cell = record.cell;
    cellSelect.append(option);
  }
  cellSelect.disabled = Boolean(S.pendingLoadKey || S.prepareController || S.libraryRequestPending || !records.length);
  if (preferredKey && records.some((record) => record.key === preferredKey)) cellSelect.value = preferredKey;
  else cellSelect.value = '';
  updateCellControlState();
}

function exactTypedRecord() {
  const query = cellSearch?.value.trim().toLocaleLowerCase() || '';
  if (!query) return S.layoutCatalog.get(cellSelect?.value) || null;
  const libraryName = String(S.librarySession?.library?.name || '').toLocaleLowerCase();
  return [...S.layoutCatalog.values()].find((record) => {
    const candidates = [record.cell, `${record.cell}/${record.view}`, record.key];
    if (libraryName) candidates.push(`${libraryName}/${record.cell}`);
    return candidates.some((candidate) => String(candidate || '').toLocaleLowerCase() === query);
  }) || null;
}

export function selectTypedRecord() {
  const record = exactTypedRecord();
  if (record && cellSelect) cellSelect.value = record.key;
  updateCellControlState();
  return record;
}

export function updateCellControlState() {
  const record = exactTypedRecord();
  const busy = Boolean(S.pendingLoadKey || S.libraryRequestPending);
  if (openCellBtn) openCellBtn.disabled = busy || !record;
  for (const element of [cellSearch, cellSelect?.closest('.source-control'), openCellBtn, refreshCellBtn]) {
    if (element) element.hidden = !S.layoutCatalog.size;
  }
  if (loadLibraryBtn) loadLibraryBtn.disabled = busy;
  if (advancedSettingsBtn) advancedSettingsBtn.disabled = busy;
  if (!refreshCellBtn) return;
  refreshCellBtn.disabled = busy || !record || record.sourceType !== 'oa' || !S.oaApiAvailable;
  const needsLoad = record?.cacheState === 'missing';
  refreshCellBtn.textContent = needsLoad ? 'Export' : 'Refresh';
  refreshCellBtn.title = !S.oaApiAvailable
    ? 'OA loading is unavailable; cached layouts remain usable'
    : needsLoad
      ? 'Export and open this OA layout'
      : 'Regenerate the selected OA layout cache';
}

function selectedManifestEntry() {
  const value = cellSelect.value;
  return S.manifest?.cells?.find((entry) => entryKey(entry) === value) || null;
}
