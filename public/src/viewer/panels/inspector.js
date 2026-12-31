// Inspector: selection details, pin/connection lists, drawers.
import { traceResultSummary } from '../../trace-client.js';
import { splitScopedNetKey } from '../../model.js';
import { S } from '../state.js';
import { appElement, byId, connectionList, inspectorDrawer, pickInfo, pinList, routingToggle, selectionActions, selectionDetails, selectionTitle, stackPositionNotice, tracePhysicalBtn, workspaceDrawer } from '../dom.js';
import { escapeHtml, fmt } from '../util.js';
import { resizeRenderer } from '../render-loop.js';
import { selectPin, selectedPinRecords } from '../pins.js';
import { physicalMode, selectedNetShapes, traceNet } from '../selection.js';
import { renderBreadcrumb } from './hierarchy.js';

export function syncDrawerState(drawer) {
  drawer?.closest('.workspace-panel')?.classList.toggle('is-collapsed', !drawer.open);
  if (window.innerWidth > 900) {
    appElement?.style.setProperty('--explorer-width', workspaceDrawer?.open ? (window.innerWidth <= 1150 ? '220px' : '270px') : '42px');
    appElement?.style.setProperty('--inspector-width', inspectorDrawer?.open ? (window.innerWidth <= 1150 ? '286px' : '324px') : '42px');
  }
  requestAnimationFrame(resizeRenderer);
}

export function toggleWorkspacePanel(panel) {
  if (window.innerWidth <= 900 && appElement.dataset.panel === panel && !appElement.classList.contains('dock-collapsed')) {
    appElement.classList.add('dock-collapsed');
    byId('explorerTab').setAttribute('aria-pressed', 'false'); byId('pinsTab').setAttribute('aria-pressed', 'false');
    requestAnimationFrame(resizeRenderer); return;
  }
  showWorkspacePanel(panel);
}

export function showWorkspacePanel(panel) {
  const drawer = panel === 'inspector' ? inspectorDrawer : workspaceDrawer;
  if (drawer) drawer.open = true;
  if (appElement) appElement.dataset.panel = panel;
  appElement?.classList.remove('dock-collapsed');
  byId('explorerTab')?.setAttribute('aria-pressed', String(panel === 'explorer'));
  byId('pinsTab')?.setAttribute('aria-pressed', String(panel === 'inspector'));
  syncDrawerState(drawer);
}

export function revealInspector() {
  if (!inspectorDrawer) return;
  showWorkspacePanel('inspector');
}

function appendPagedRows(container, records, makeRow, emptyMessage, initialCount = 120) {
  container.textContent = '';
  if (!records.length) { container.textContent = emptyMessage; return; }
  let rendered = 0;
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'inspector-row';
  const appendPage = () => {
    more.remove();
    const end = Math.min(rendered ? rendered + 120 : initialCount, records.length);
    while (rendered < end) container.append(makeRow(records[rendered++]));
    if (rendered < records.length) {
      more.textContent = `Show more (${rendered}/${records.length})`;
      container.append(more);
    }
  };
  more.addEventListener('click', appendPage);
  appendPage();
}

export function updatePinAndConnectionLists() {
  const pins = selectedPinRecords();
  const layerFilter = byId('pinLayerFilter');
  const selectedLayer = layerFilter?.value || '';
  const layers = [...new Set(pins.map((pin) => pin.layer))].sort();
  if (layerFilter) {
    layerFilter.innerHTML = '<option value="">All pin layers</option>' + layers.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
    layerFilter.value = layers.includes(selectedLayer) ? selectedLayer : '';
  }
  const query = (byId('pinSearch')?.value || '').trim().toLocaleLowerCase();
  const filtered = pins.filter((pin) => (!layerFilter?.value || pin.layer === layerFilter.value)
    && (!query || `${pin.terminal} ${pin.hierPath} ${pin.net} ${pin.layer}`.toLocaleLowerCase().includes(query)));
  const groups = new Map();
  for (const pin of pins) {
    const key = `${pin.hierPath}::${pin.terminal}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pin);
  }
  if (byId('pinCountNote')) byId('pinCountNote').textContent = `${filtered.length}/${pins.length} figures · ${groups.size} ports`;
  if (pinList) {
    appendPagedRows(pinList, filtered, (pin) => {
      const button = document.createElement('button');
      button.type = 'button';
      const active = S.selectedRenderRecord?.kind === 'pin' && S.selectedRenderRecord.pin === pin;
      const figures = groups.get(`${pin.hierPath}::${pin.terminal}`) || [pin];
      const figure = figures.indexOf(pin) + 1;
      button.className = 'inspector-row pin-row';
      button.dataset.figureIndex = String(pin.figureIndex);
      button.setAttribute('aria-pressed', String(active));
      button.innerHTML = `${active ? '<span class="pin-selected-badge">◎ Selected</span>' : ''}<strong>${escapeHtml(pin.terminal)}</strong><span>${escapeHtml(pin.hierPath)}</span><span class="pin-figure">${escapeHtml(pin.layer)} · ${escapeHtml(pin.net || 'No net name')} · Figure ${figure}/${figures.length}</span>`;
      button.title = `${pin.hierPath}::${pin.terminal} · Figure ${figure}/${figures.length} · ${pin.layer}`;
      button.addEventListener('click', () => selectPin(pin, false));
      return button;
    }, pins.length ? 'No pins match these filters. Clear the search or choose All pin layers.' : S.selectedHierarchyPaths.size
      ? 'This module has no pin annotations. Select a child module with pins, or add pin annotations in Load.' : 'Select a module to inspect its own pins.',
    Math.max(120, Math.ceil((filtered.indexOf(S.selectedRenderRecord?.pin) + 1) / 120) * 120));
  }
  if (connectionList) {
    const connections = S.selectedInstancePath ? (S.currentIndex?.connectionsByOccurrence.get(S.selectedInstancePath) || []) : [];
    appendPagedRows(connectionList, connections, (connection) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'inspector-row';
      button.innerHTML = `<strong>${escapeHtml(connection.terminal || connection.childFormalNet)}</strong><span>${escapeHtml(connection.parentNet || 'unmapped')} · ${escapeHtml(connection.source)}</span>`;
      button.addEventListener('click', () => connection.parentNetKey && traceNet(connection.parentNetKey, false));
      return button;
    }, S.selectedInstancePath ? 'No external connection mapping' : 'Select an instance');
  }
}

export function updateInspector() {
  if (!selectionTitle || !selectionDetails || !selectionActions) return;
  if (stackPositionNotice) {
    const unresolved = S.currentData?.technology?.unresolvedStackLayers || [];
    stackPositionNotice.hidden = !unresolved.length;
    stackPositionNotice.textContent = unresolved.length ? `Layer position unconfirmed (hidden by default): ${unresolved.join(', ')}. Manual layer display uses a placeholder height.` : '';
  }
  updateSelectionLegend();
  renderBreadcrumb();
  if (tracePhysicalBtn) tracePhysicalBtn.textContent = S.selectedRenderRecord?.kind === 'pin' ? 'Trace selected pin' : 'Trace all module pins';
  if (S.selectedRenderRecord?.kind === 'pin') {
    const record = S.selectedRenderRecord;
    const pin = record.pin || record.source;
    selectionTitle.textContent = `Pin · ${pin.terminal || pin.net || 'unnamed'}`;
    selectionTitle.title = pin.terminal || pin.net || '';
    selectionDetails.innerHTML = `
      <dl>
        <dt>Original pin name</dt><dd>${escapeHtml(pin.terminal)}</dd><dt>Path</dt><dd>${escapeHtml(pin.hierPath || 'top')}</dd>
        <dt>Layer</dt><dd>${escapeHtml(pin.layer || '')}</dd>
        <dt>Net</dt><dd>${escapeHtml(pin.net || 'No net name')}</dd>
        <dt>Source</dt><dd>${escapeHtml(pin.source || S.currentIndex.pinMode)}</dd>
        <dt>Trace scope</dt><dd>${physicalMode() ? escapeHtml(S.physicalTraceResult ? traceResultSummary(S.physicalTraceResult) : 'Physical geometry trace uses actual conductor contact.') : 'Named nets follow exported electrical metadata. Unnamed shapes are excluded.'}</dd>
        <dt>Physical XY size</dt><dd>${pin.bbox?.max?.[0] - pin.bbox?.min?.[0]} × ${pin.bbox?.max?.[1] - pin.bbox?.min?.[1]} ${escapeHtml(S.currentData.units || 'um')}</dd><dt>Coordinates</dt><dd>${escapeHtml(JSON.stringify(pin.bbox))}</dd><dt>Figure</dt><dd>${pin.figureIndex + 1} in source pin list</dd>
      </dl>`;
    selectionActions.innerHTML = `
      <button type="button" data-action="fit-record">Locate pin</button>
      <button type="button" data-action="fit-nets" ${selectedNetShapes().length ? '' : 'disabled'}>Fit routes</button>
      <button type="button" data-action="fit-instance">Fit module</button>
      <button type="button" data-action="clear-trace">Clear trace</button>
      <button type="button" data-action="clear-selection">Clear all</button>`;
    updatePinAndConnectionLists();
    pickInfo.textContent = `${pin.terminal || 'pin'} · ${pin.layer || ''} · ${pin.net || 'No net name'}`;
    return;
  }
  const instance = S.selectedInstancePath ? S.currentIndex?.instancesByPath.get(S.selectedInstancePath) : null;
  if (S.selectedInstancePath && S.selectedInstancePath === S.currentIndex?.rootPath) {
    const pins = S.currentIndex.pinsByPath.get(S.selectedInstancePath) || [];
    const connections = S.currentIndex.connectionsByOccurrence.get(S.selectedInstancePath) || [];
    selectionTitle.textContent = `${S.currentData.cell} · top scope`;
    selectionDetails.innerHTML = `
      <dl>
        <dt>Path</dt><dd>${escapeHtml(S.selectedInstancePath)}</dd>
        <dt>Layout</dt><dd>${escapeHtml(S.currentIndex.displayName)}</dd>
        <dt>Pins</dt><dd>${pins.length} (${escapeHtml(S.currentIndex.pinMode)})</dd>
        <dt>External</dt><dd>${connections.length} (${escapeHtml(S.currentIndex.connectivityMode)})</dd>
      </dl>`;
    selectionActions.innerHTML = `
      ${connections.length ? `<button type="button" data-action="trace-external">${physicalMode() ? 'Trace module pins' : 'Trace external'}</button>` : ''}
      <button type="button" data-action="fit-instance">Fit layout</button>
      <button type="button" data-action="clear-selection">Clear</button>`;
    updatePinAndConnectionLists();
    pickInfo.textContent = `${S.currentIndex.displayName} · ${pins.length} top-level pins`;
    return;
  }
  if (instance) {
    const pins = S.currentIndex.pinsByPath.get(S.selectedInstancePath) || [];
    const connections = S.currentIndex.connectionsByOccurrence.get(S.selectedInstancePath) || [];
    selectionTitle.textContent = instance.hierPath.split('/').pop() || instance.name || 'Instance';
    selectionDetails.innerHTML = `
      <dl>
        <dt>Path</dt><dd>${escapeHtml(instance.hierPath)}</dd>
        <dt>Master</dt><dd>${escapeHtml(`${instance.master?.library || ''}/${instance.master?.cell || ''}/${instance.master?.view || ''}`)}</dd>
        <dt>Depth</dt><dd>${instance.depth}</dd>
        <dt>Pins</dt><dd>${pins.length} (${escapeHtml(S.currentIndex.pinMode)})</dd>
        <dt>External</dt><dd>${connections.length} (${escapeHtml(S.currentIndex.connectivityMode)})</dd>
      </dl>`;
    selectionActions.innerHTML = `
      <button type="button" data-action="trace-external">${physicalMode() ? 'Trace module pins' : 'Trace external'}</button>
      <button type="button" data-action="fit-instance">Fit module</button>
      <button type="button" data-action="isolate-module" title="Show only this module (I)" aria-pressed="${S.isolateState?.mode === 'only' && S.isolateState.path === S.selectedInstancePath}">Only</button>
      <button type="button" data-action="hide-module" title="Hide this module (Shift+I)" aria-pressed="${S.isolateState?.mode === 'hide' && S.isolateState.path === S.selectedInstancePath}">Hide</button>
      <button type="button" data-action="clear-selection">Clear</button>`;
    updatePinAndConnectionLists();
    pickInfo.textContent = `${instance.hierPath} · ${instance.master?.cell || 'unknown'} · ${pins.length} pins`;
    return;
  }
  if (S.selectedRenderRecord) {
    const record = S.selectedRenderRecord;
    const shape = record.shape || record.source;
    const memberCount = record.records?.length || 1;
    selectionTitle.textContent = record.kind === 'connector'
      ? `${memberCount > 1 ? 'Connector cluster' : 'Connector'} · ${record.layer}`
      : `${record.layer || 'Shape'} route`;
    selectionDetails.innerHTML = `
      <dl>
        <dt>Path</dt><dd>${memberCount > 1 ? `${memberCount} merged occurrences` : escapeHtml(record.hierPath || 'top')}</dd>
        <dt>Layer</dt><dd>${escapeHtml(record.layer || '')}</dd>
        <dt>Net</dt><dd>${escapeHtml(shape?.net || splitScopedNetKey(record.netKey).net || 'unmapped')}</dd>
        <dt>Type</dt><dd>${escapeHtml(shape?.type || record.kind)}</dd>
        <dt>BBox</dt><dd>${fmt(record.bbox?.max?.[0] - record.bbox?.min?.[0])} × ${fmt(record.bbox?.max?.[1] - record.bbox?.min?.[1])} um</dd>
      </dl>`;
    selectionActions.innerHTML = `
      <button type="button" data-action="fit-record">Fit</button>
      ${record.netKey ? '<button type="button" data-action="trace-record">Trace net</button>' : ''}
      ${!record.netKey && Number.isInteger(shape?.shapeIndex) ? '<button type="button" data-action="trace-shape" title="Physical trace of the geometry connected to this shape">Trace from shape</button>' : ''}
      <button type="button" data-action="section-record" title="Cut across this shape">Section</button>
      <button type="button" data-action="clear-selection">Clear</button>`;
    pinList.textContent = 'Select an instance to inspect pins';
    connectionList.textContent = 'Select an instance to inspect external routes';
    pickInfo.textContent = memberCount > 1
      ? `${record.layer || ''} · ${memberCount} merged connectors`
      : `${record.layer || ''} ${shape?.net || 'unmapped'} @ ${record.hierPath || 'top'}`;
    return;
  }
  const traced = [...S.selectedNetKeys];
  if (traced.length) {
    selectionTitle.textContent = `${traced.length} scoped net${traced.length === 1 ? '' : 's'}`;
    selectionDetails.textContent = traced.slice(0, 8).map((key) => {
      const parts = splitScopedNetKey(key);
      return `${parts.path}::${parts.net}`;
    }).join('\n');
    selectionActions.innerHTML = `<button type="button" data-action="fit-nets">Fit routes</button>${S.selectedPhysicalShapeIndices.size ? '' : '<button type="button" data-action="trace-net" title="All metal connected to the net, also shapes that carry no name">Trace whole net</button>'}<button type="button" data-action="clear-selection">Clear</button>`;
    return;
  }
  selectionTitle.textContent = S.currentData ? 'Ready · select a module' : 'Open a layout to begin';
  selectionDetails.textContent = S.currentData ? 'Select a hierarchy instance, then choose one of its own pins. Child modules have their own pins.' : 'Use Load to open a JSON layout, local GDS/OAS file or OA library.';
  selectionActions.textContent = '';
  pinList.textContent = 'Select an instance';
  connectionList.textContent = 'Select an instance';
  pickInfo.textContent = 'No selection';
}

export function updateSelectionLegend() {
  const note = byId('selectionScopeNote');
  const selected = [...S.selectedHierarchyPaths];
  if (note) note.textContent = selected.length
    ? `${selected.length} selected module${selected.length === 1 ? '' : 's'}; each module's own pins are listed. Search filters the list, not the selection or trace scope.`
    : 'Select an instance to inspect its own pins. Checkboxes add modules; Clear all removes selection and traces.';
  const routes = selectedNetShapes();
  const hidden = routes.filter((shape) => routingToggle?.checked === false || S.layerVisibility.get(shape.layer) === false).length;
  const legend = byId('selectionLegend');
  if (legend) legend.hidden = !S.currentData;
  if (byId('hiddenRoutesNote')) byId('hiddenRoutesNote').textContent = routes.length
    ? `${routes.length} route figures${hidden ? ` · ${hidden} hidden by layer/display controls` : ''}` : 'Dots are screen markers; pin outlines retain physical XY size';
}
