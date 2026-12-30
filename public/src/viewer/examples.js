// Bundled examples menu and view tools.
import { SRC_URL } from './dom.js';
import { S } from './state.js';
import { byId, params } from './dom.js';
import { codedError, errorDetails, escapeHtml, responseError } from './util.js';
import { applyViewState, decodeViewState } from './bookmarks.js';
import { beginLayoutLoad, closeLibraryDialog, cancelCurrentLoad, finishLayoutLoad, loadPublicExample, showLoadIssue } from './load-ui.js';
import { beginLoadTask, endLoadTask } from './load-task.js';
import { activateLayout } from './loader.js';

// ---- examples menu ------------------------------------------------------------------------------
// The local server lists the bundled examples (GET /api/examples); a static deployment falls back to
// this list. `?example=<id>` opens one directly (the old Open example button keeps its behaviour).
const BUILTIN_EXAMPLES = [
  { id: 'physical-trace', name: 'Physical trace demo', description: 'Two-level routing with pins; physical tracing through vias' },
  { id: 'octagon-inductor', name: 'Octagon inductor', description: 'Spiral inductor with an underpass, for sections, passives and field plugins' },
  { id: 'twin-coils', name: 'Twin coils', description: 'Two coupled coils (transformer-like)' },
  { id: 'hierarchy-demo', name: 'Hierarchy demo', description: 'Repeated masters, scoped nets and external connections' },
  { id: 'pin-annotation-layout', name: 'Pin annotation layout', description: 'Stream-style layout without pins (annotate pins to trace)' },
];
let exampleList = null;

async function loadExampleList() {
  if (exampleList) return exampleList;
  try {
    const response = await fetch(new URL('../../api/examples', SRC_URL), { cache: 'no-store' });
    if (!response.ok) throw codedError('E8006', `Example list unavailable (${response.status})`);
    const payload = await response.json();
    exampleList = Array.isArray(payload?.examples) && payload.examples.length ? payload.examples : BUILTIN_EXAMPLES;
  } catch {
    exampleList = BUILTIN_EXAMPLES;
  }
  return exampleList;
}

async function renderExampleMenu(menu) {
  const list = await loadExampleList();
  menu.textContent = '';
  for (const example of list) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.dataset.exampleId = example.id;
    button.innerHTML = `<strong>${escapeHtml(example.name || example.id)}</strong><span>${escapeHtml(example.description || '')}</span>`;
    button.addEventListener('click', () => { closeExampleMenus(); loadExample(example.id); });
    menu.append(button);
  }
}

function closeExampleMenus() {
  for (const menu of document.querySelectorAll('.example-menu')) menu.hidden = true;
  for (const button of document.querySelectorAll('[data-example-menu]')) button.setAttribute('aria-expanded', 'false');
}

export async function loadExample(id) {
  if (id === 'physical-trace') { S.currentExampleId = id; return loadPublicExample(); }
  closeLibraryDialog();
  const key = `example/${id}`;
  const generation = beginLayoutLoad(key);
  const startedAt = performance.now();
  const controller = new AbortController(); S.loadController = controller;
  S.pendingExampleId = id;
  beginLoadTask(`Opening the example ${id}`, { key, cancel: cancelCurrentLoad });
  try {
    const response = await fetch(new URL(`../../api/examples/${encodeURIComponent(id)}`, SRC_URL), { signal: controller.signal });
    if (!response.ok) throw responseError(await response.json().catch(() => ({})), `Example ${id} is unavailable`);
    const raw = await response.json();
    if (generation !== S.loadGeneration || controller.signal.aborted) return false;
    const done = await activateLayout(raw, `${id}.json`, generation, startedAt);
    if (done) S.currentExampleId = id;
    return done;
  } catch (error) {
    if (generation !== S.loadGeneration || error?.name === 'AbortError') return false;
    endLoadTask(error); showLoadIssue(errorDetails(error).code ? error : codedError('E8006', `Example request failed: ${error.message}`, error)); return false;
  } finally { S.pendingExampleId = ''; finishLayoutLoad(generation, key); }
}

// `?viewState=` (a copied view link): applied once, after the first layout of the page loaded.
let requestedViewStateApplied = false;
export function applyRequestedViewState() {
  if (requestedViewStateApplied || !params.get('viewState') || !S.currentData) return;
  requestedViewStateApplied = true;
  const state = decodeViewState(params.get('viewState'));
  if (state) applyViewState(state);
}

// ---- keyboard help ------------------------------------------------------------------------------
export function openKeyHelp() {
  const dialog = byId('keyHelpDialog');
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.hidden = false;
  dialog.querySelector('button')?.focus();
}

export function bindViewTools() {
  byId('keyHelpBtn')?.addEventListener('click', openKeyHelp);
  byId('closeKeyHelpBtn')?.addEventListener('click', () => byId('keyHelpDialog')?.close?.());
  for (const button of document.querySelectorAll('[data-example-menu]')) {
    const menu = byId(button.dataset.exampleMenu);
    if (!menu) continue;
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      const open = menu.hidden;
      closeExampleMenus();
      if (!open) return;
      await renderExampleMenu(menu);
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      menu.querySelector('button')?.focus();
    });
    menu.addEventListener('keydown', (event) => {
      const buttons = [...menu.querySelectorAll('button')];
      const index = buttons.indexOf(document.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeExampleMenus(); button.focus(); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }
    });
  }
  window.addEventListener('click', (event) => { if (!event.target.closest?.('.example-menu, [data-example-menu]')) closeExampleMenus(); });
}
