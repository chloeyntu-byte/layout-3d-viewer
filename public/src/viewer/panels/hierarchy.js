// Hierarchy panel, hover preview and breadcrumb.
import { hierarchyMatches } from '../../model.js';
import { S } from '../state.js';
import { byId, hierarchyDepthInput, hierarchyDepthValue, hierarchyList, hierarchySearch, netList } from '../dom.js';
import { escapeHtml } from '../util.js';
import { masterIdentity } from '../layers.js';
import { focusLayoutBBox } from '../camera.js';
import { selectInstance, setPreview, toggleHierarchySelection } from '../selection.js';

export function refreshHighlightedMasterPaths() {
  S.highlightedMasterPaths = new Set();
  if (!S.highlightedMasterKey || !S.currentData) return;
  for (const instance of S.currentData.instances || []) {
    if (masterIdentity(instance.master) === S.highlightedMasterKey) S.highlightedMasterPaths.add(instance.hierPath);
  }
}

export function updateHierarchyPanel() {
  if (!hierarchyList || !S.currentIndex || !S.currentData) return;
  const search = hierarchySearch?.value || '';
  const maxDepth = Number(hierarchyDepthInput?.value || S.currentIndex.maxDepth);
  if (hierarchyDepthValue) hierarchyDepthValue.textContent = `0-${maxDepth}`;
  const matching = (S.currentData.instances || []).filter((instance) => hierarchyMatches(instance, search, maxDepth));
  const rows = matching.slice(0, S.hierarchyRowLimit);
  S.lastHierarchyRows = rows;
  hierarchyList.textContent = '';
  const rootPath = S.currentIndex.rootPath;
  const rootMatches = !search || `${S.currentData.library || ''}/${S.currentData.cell}/${S.currentData.view || 'layout'}`
    .toLocaleLowerCase().includes(search.toLocaleLowerCase());
  if (rootMatches) {
    const rootRow = document.createElement('div');
    rootRow.className = `hierarchy-row root-row${S.selectedHierarchyPaths.has(rootPath) ? ' selected' : ''}`;
    rootRow.dataset.path = rootPath;
    const rootInput = document.createElement('input');
    rootInput.type = 'checkbox';
    rootInput.checked = S.selectedHierarchyPaths.has(rootPath);
    rootInput.title = 'Highlight the complete top-level layout';
    rootInput.addEventListener('change', () => toggleHierarchySelection(rootPath, rootInput.checked, true));
    const rootButton = document.createElement('button');
    rootButton.type = 'button';
    rootButton.className = 'hierarchy-item';
    rootButton.style.setProperty('--depth', '0');
    rootButton.innerHTML = `<span class="hierarchy-path">${escapeHtml(S.currentData.cell)}</span><span class="hierarchy-master">top scope</span>`;
    rootButton.title = `${S.currentIndex.displayName}\nTop-level pins and nets`;
    rootButton.addEventListener('click', () => selectInstance(rootPath, true));
    rootRow.append(rootInput, rootButton);
    hierarchyList.append(rootRow);
  }
  for (const instance of rows) {
    const row = document.createElement('div');
    row.className = `hierarchy-row${S.selectedHierarchyPaths.has(instance.hierPath) ? ' selected' : ''}`;
    row.dataset.path = instance.hierPath;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = S.selectedHierarchyPaths.has(instance.hierPath);
    input.title = 'Highlight this exact occurrence and its subtree';
    input.addEventListener('change', () => toggleHierarchySelection(instance.hierPath, input.checked, true));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hierarchy-item';
    button.style.setProperty('--depth', String(Math.min(instance.depth, 8)));
    const leaf = instance.hierPath.split('/').pop();
    button.innerHTML = `<span class="hierarchy-path">${escapeHtml(leaf)}</span><span class="hierarchy-master">${escapeHtml(instance.master?.cell || 'unknown')}</span><span class="hierarchy-full-path">${escapeHtml(instance.hierPath)}</span>`;
    button.title = `${instance.hierPath}\n${instance.master?.library || ''}/${instance.master?.cell || ''}/${instance.master?.view || ''}`;
    button.addEventListener('click', () => selectInstance(instance.hierPath, true));
    row.append(input, button);
    hierarchyList.append(row);
  }
  if (matching.length > rows.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'list-note';
    more.textContent = `Show more instances (${rows.length}/${matching.length})`;
    more.addEventListener('click', () => { S.hierarchyRowLimit += 260; updateHierarchyPanel(); });
    hierarchyList.append(more);
  }
}

export function refreshSelectionPanelState() {
  for (const row of hierarchyList?.querySelectorAll('.hierarchy-row') || []) {
    const selected = S.selectedHierarchyPaths.has(row.dataset.path || '');
    row.classList.toggle('selected', selected);
    const input = row.querySelector('input[type="checkbox"]');
    if (input) input.checked = selected;
  }
  for (const button of netList?.querySelectorAll('.net-row') || []) {
    button.classList.toggle('selected', S.selectedNetKeys.has(button.dataset.netKey || ''));
  }
}

// ---- hierarchy hover preview and breadcrumb -------------------------------------------------------
let hierarchyHoverFrame = null;
export function bindHierarchyPreview() {
  if (!hierarchyList) return;
  hierarchyList.addEventListener('pointerover', (event) => {
    const row = event.target.closest?.('.hierarchy-row');
    const path = row?.dataset.path;
    if (!path || path === S.currentIndex?.rootPath) return;
    if (hierarchyHoverFrame) cancelAnimationFrame(hierarchyHoverFrame);
    hierarchyHoverFrame = requestAnimationFrame(() => { hierarchyHoverFrame = null; setPreview({ kind: 'module', paths: new Set([path]) }); });
  });
  hierarchyList.addEventListener('pointerleave', () => {
    if (hierarchyHoverFrame) cancelAnimationFrame(hierarchyHoverFrame);
    hierarchyHoverFrame = null;
    if (S.previewTarget?.kind === 'module') setPreview(null);
  });
  hierarchyList.addEventListener('focusin', (event) => {
    const path = event.target.closest?.('.hierarchy-row')?.dataset.path;
    if (path && path !== S.currentIndex?.rootPath) setPreview({ kind: 'module', paths: new Set([path]) });
  });
  hierarchyList.addEventListener('focusout', () => { if (S.previewTarget?.kind === 'module') setPreview(null); });
  hierarchyList.addEventListener('click', () => { if (S.previewTarget?.kind === 'module') setPreview(null); });
}

export function renderBreadcrumb() {
  const nav = byId('selectionBreadcrumb');
  if (!nav) return;
  const path = S.selectedRenderRecord?.kind === 'pin' ? S.selectedRenderRecord.pin.hierPath
    : S.selectedInstancePath || S.selectedRenderRecord?.hierPath || '';
  nav.textContent = '';
  nav.hidden = !path || !S.currentIndex;
  if (nav.hidden) return;
  const parts = path.split('/');
  parts.forEach((part, index) => {
    const prefix = parts.slice(0, index + 1).join('/');
    if (index) nav.append(Object.assign(document.createElement('span'), { className: 'crumb-sep', textContent: '›' }));
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = part;
    button.title = prefix === S.currentIndex.rootPath ? 'Top level' : prefix;
    const known = prefix === S.currentIndex.rootPath || S.currentIndex.instancesByPath.has(prefix);
    button.disabled = !known;
    if (index === parts.length - 1) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => {
      selectInstance(prefix, true);
      const bbox = S.currentIndex.instancesByPath.get(prefix)?.bbox;
      if (bbox) focusLayoutBBox(bbox, { animate: true });
    });
    button.addEventListener('pointerenter', () => { if (prefix !== S.currentIndex.rootPath) setPreview({ kind: 'module', paths: new Set([prefix]) }); });
    button.addEventListener('pointerleave', () => { if (S.previewTarget?.kind === 'module') setPreview(null); });
    nav.append(button);
  });
}
