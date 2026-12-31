// Toolbar, panel, keyboard and pointer bindings.
import { mergeBBoxes } from '../model.js';
import { S } from './state.js';
import { advancedSettingsBtn, alphaScale, byId, cadenceEnvInput, cancelLibraryBtn, cancelPhysicalTraceBtn, canvas, cellSearch, cellSelect, clearHierarchyBtn, clearNetBtn, closeLibraryDialogBtn, dropOverlay, fileInput, fitBtn, fovScale, fovValue, hierarchyAllBtn, hierarchyDepthInput, hierarchyNoneBtn, hierarchySearch, highlightSelect, inspectorDrawer, instancesToggle, invertOrbitXToggle, invertOrbitYToggle, invertPanToggle, invertWheelToggle, legendAllBtn, legendNoneBtn, libraryDialog, libraryForm, libraryPathInput, loadLibraryBtn, loadSourceKind, navigationModeSelect, netSearch, openCellBtn, openFileBtn, paletteSelect, pickInfo, pinsToggle, refreshCellBtn, resetBtn, resolvedSettings, routingToggle, selectionActions, themeSelect, traceMode, tracePhysicalBtn, traceScope, viaMerge, viewIsoBtn, viewSideBtn, viewTopBtn, wireframeToggle, workspaceDrawer, xrayToggle, zScale } from './dom.js';
import { camera, connectorRoot, instanceRoot, pinRoot, routingRoot } from './scene-graph.js';
import { setAllLayersVisible, updateZScaleLabel } from './layers.js';
import { applyNavigationOverrides, applyNavigationPreset, controls } from './controls.js';
import { selectionFilterActive, updateAllColors, updateMaterialState } from './colors.js';
import { requestRender, resizeRenderer } from './render-loop.js';
import { buildConnectorGeometry, commitLayerTransforms, currentLayoutKey, rebuildGridAndAxes, scheduleLayerTransformPreview, updateWireframeVisibility, viaMergeOverrides, viaMergeSize } from './scene-build.js';
import { fitCamera, focusLayoutBBox, panAlongAxis, resetCamera, restorePreviousView, setViewPreset } from './camera.js';
import { hitTestPin, rebuildPinMarkers, selectPin } from './pins.js';
import { cancelPhysicalTrace, clearAllSelection, clearHierarchySelection, clearNetSelection, physicalMode, selectedNetShapes, startPhysicalTrace, traceExternalConnections, traceNet } from './selection.js';
import { updateStats, updateViaMergeLabel } from './public-state.js';
import { traceFromShape } from './labels.js';
import { restoreLayerSolo, setIsolation, toggleIsolation } from './isolation.js';
import { placeSectionAt } from './section.js';
import { closeContextMenu, hideHoverTip, showHoverTip, visiblePickAt } from './pointing.js';
import { updateLayerPanel } from './panels/layers.js';
import { refreshHighlightedMasterPaths, updateHierarchyPanel } from './panels/hierarchy.js';
import { updateNetPanel } from './panels/nets.js';
import { bindWorkspace } from './workspace.js';
import { syncDrawerState, toggleWorkspacePanel, updatePinAndConnectionLists, updateSelectionLegend } from './panels/inspector.js';
import { closeLibraryDialog, handleLoadError, loadPublicExample, openLibraryDialog, pickLibrary, renderCatalogOptions, selectTypedRecord, submitLoadSource, syncDialogCells, syncLoadSourceFields, syncStreamMappingFields, updateCellControlState, updateLoadInputStatus } from './load-ui.js';
import { loadLocalFile, loadSelectedCell } from './loader.js';
import { openKeyHelp } from './examples.js';
import { applyPaletteSelection, applyTheme } from './appearance.js';
import { keyHandlers, on } from './option-registry.js';
import { selectionFocusBBox } from './screen-overlays.js';

// The viewer module graph loads after the page (fallback.js imports it), so a file can be chosen in
// #fileInput before bindEvents() listens: such a file is loaded once start-up has finished.
let handledFile = null;
export function loadFileChosenDuringStartup() {
  const file = fileInput?.files?.[0];
  if (!file || file === handledFile) return;
  handledFile = file;
  closeLibraryDialog();
  loadLocalFile(file).catch(handleLoadError);
}

export function bindEvents() {
  let hoverFrame = null;
  let hoverPoint = null;
  canvas.addEventListener('pointermove', (event) => {
    hoverPoint = [event.clientX, event.clientY];
    if (hoverFrame !== null) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = null;
      const interacting = controls.isInteracting() || S.fastMode;
      const pin = !interacting && hitTestPin(...hoverPoint);
      canvas.title = pin ? `${pin.terminal}\n${pin.hierPath} · ${pin.layer} · source figure ${pin.figureIndex + 1}\nClick to select this pin; drag to orbit.` : '';
      canvas.style.cursor = pin ? 'pointer' : '';
      // Shape under the cursor (grid pick, well under a millisecond): layer · net · module · size.
      const hit = !pin && !interacting && on.hover && S.currentData ? visiblePickAt(...hoverPoint) : null;
      S.lastHoverHit = hit;
      showHoverTip(hit, ...hoverPoint);
    });
  });
  canvas.addEventListener('pointerleave', () => { canvas.title = ''; canvas.style.cursor = ''; hideHoverTip(); });
  canvas.addEventListener('pointerdown', hideHoverTip);
  // A click into the picture leaves the text box: the keys belong to the view again.
  canvas.addEventListener('pointerdown', () => { if (document.activeElement?.matches?.('input, textarea, select')) document.activeElement.blur(); });
  canvas.addEventListener('wheel', hideHoverTip, { passive: true });
  traceMode?.addEventListener('change', () => {
    cancelPhysicalTrace(true);
    if (traceScope) traceScope.disabled = !physicalMode();
    if (S.currentData) { buildConnectorGeometry(); updateMaterialState(); } // new vias: outlines and opacity as chosen
    S.selectedNetKeys.clear();
    if (S.selectedRenderRecord?.kind === 'pin') selectPin(S.selectedRenderRecord.pin, false);
    else updateAllColors();
  });
  traceScope?.addEventListener('change', () => { cancelPhysicalTrace(true); if (physicalMode()) startPhysicalTrace(); });
  tracePhysicalBtn?.addEventListener('click', startPhysicalTrace);
  cancelPhysicalTraceBtn?.addEventListener('click', () => { cancelPhysicalTrace(false); updateAllColors(); });
  window.addEventListener('beforeunload', () => cancelPhysicalTrace(true));

  bindWorkspace();
  for (const drawer of [workspaceDrawer, inspectorDrawer]) {
    if (!drawer) continue;
    syncDrawerState(drawer);
    drawer.addEventListener('toggle', () => syncDrawerState(drawer));
  }
  window.addEventListener('resize', () => {
    if (S.resizePending) return;
    S.resizePending = true;
    requestAnimationFrame(() => {
      S.resizePending = false;
      syncDrawerState(workspaceDrawer);
      syncDrawerState(inspectorDrawer);
      resizeRenderer();
    });
  });
  cellSelect?.addEventListener('change', () => {
    if (cellSearch) cellSearch.value = '';
    renderCatalogOptions('', cellSelect.value);
    updateCellControlState();
  });
  cellSearch?.addEventListener('input', () => {
    renderCatalogOptions(cellSearch.value, S.pendingLoadKey ? currentLayoutKey() : cellSelect?.value);
    selectTypedRecord();
  });
  cellSearch?.addEventListener('keydown', (event) => {
    if (S.pendingLoadKey) {
      if (event.key === 'Enter' || event.key === 'Escape') event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && cellSearch.value) {
      cellSearch.value = '';
      renderCatalogOptions('', cellSelect?.value);
      event.preventDefault();
    } else if (event.key === 'Enter') {
      if (selectTypedRecord()) loadSelectedCell(false).catch(handleLoadError);
      else pickInfo.textContent = 'No exact cell match in the loaded library';
      event.preventDefault();
    }
  });
  loadLibraryBtn?.addEventListener('click', () => openLibraryDialog());
  byId('browseLibraryBtn')?.addEventListener('click', () => pickLibrary().catch(handleLoadError));
  advancedSettingsBtn?.addEventListener('click', () => { if (loadSourceKind.value === 'browser') loadSourceKind.value = S.librarySession ? 'oa' : 'stream'; openLibraryDialog(); byId('advancedSettings').open = true; });
  openCellBtn?.addEventListener('click', () => {
    if (selectTypedRecord()) loadSelectedCell(false).catch(handleLoadError);
  });
  libraryForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    submitLoadSource().catch(handleLoadError);
  });
  loadSourceKind?.addEventListener('change', syncLoadSourceFields);
  byId('chooseBrowserFileBtn')?.addEventListener('click', () => fileInput?.click());
  byId('openExampleBtn')?.addEventListener('click', () => { S.currentExampleId = 'physical-trace'; loadPublicExample(); });
  byId('loadExampleBtn')?.addEventListener('click', () => { S.currentExampleId = 'physical-trace'; loadPublicExample(); });
  byId('continueLoadedLibraryBtn')?.addEventListener('click', () => { syncDialogCells(); byId('loadCellFields').scrollIntoView({ block: 'nearest' }); byId('loadCellSelect').focus(); });
  byId('loadCellSelect')?.addEventListener('change', () => { cellSelect.value = byId('loadCellSelect').value; byId('loadChosenCellBtn').disabled = !cellSelect.value; updateCellControlState(); });
  byId('loadChosenCellBtn')?.addEventListener('click', () => { cellSelect.value = byId('loadCellSelect').value; if (cellSearch) cellSearch.value = ''; closeLibraryDialog(); loadSelectedCell(false).catch(handleLoadError); });
  byId('applyLoadCandidateBtn')?.addEventListener('click', () => {
    const selected = byId('loadCandidateSelect').value;
    if (S.loadCandidateKind === 'library') S.temporaryLibraryName = selected;
    else if (S.loadCandidateKind === 'cadence') cadenceEnvInput.value = selected;
    else byId('streamTopInput').value = selected;
    submitLoadSource().catch(handleLoadError);
  });
  libraryPathInput?.addEventListener('input', () => { S.temporaryLibraryName = ''; updateLoadInputStatus(); resolvedSettings.hidden = true; byId('loadCellFields').hidden = true; });
  byId('streamPathInput')?.addEventListener('input', syncStreamMappingFields);
  for (const id of ['cdsLibInput', 'cadenceEnvInput', 'pdkProfileInput', 'streamLayerMapInput']) byId(id)?.addEventListener('input', () => updateLoadInputStatus());
  closeLibraryDialogBtn?.addEventListener('click', closeLibraryDialog);
  cancelLibraryBtn?.addEventListener('click', closeLibraryDialog);
  libraryDialog?.addEventListener('click', (event) => {
    if (event.target === libraryDialog) closeLibraryDialog();
  });
  refreshCellBtn?.addEventListener('click', () => loadSelectedCell(true).catch(handleLoadError));
  highlightSelect?.addEventListener('change', () => {
    S.highlightedMasterKey = highlightSelect.value;
    refreshHighlightedMasterPaths();
    updateAllColors();
  });
  fitBtn?.addEventListener('click', () => fitCamera(true));
  byId('backViewBtn')?.addEventListener('click', restorePreviousView);
  byId('pinSearch')?.addEventListener('input', updatePinAndConnectionLists);
  byId('pinLayerFilter')?.addEventListener('change', updatePinAndConnectionLists);
  byId('layerFilter')?.addEventListener('change', updateLayerPanel);
  byId('explorerTab')?.addEventListener('click', () => toggleWorkspacePanel('explorer'));
  byId('pinsTab')?.addEventListener('click', () => toggleWorkspacePanel('inspector'));
  byId('physicalZBtn')?.addEventListener('click', () => { if (zScale) { zScale.value = '0.1'; zScale.dispatchEvent(new Event('input')); zScale.dispatchEvent(new Event('change')); } });
  resetBtn?.addEventListener('click', resetCamera);
  viewIsoBtn?.addEventListener('click', () => setViewPreset('iso'));
  viewTopBtn?.addEventListener('click', () => setViewPreset('top'));
  viewSideBtn?.addEventListener('click', () => setViewPreset('side'));
  legendAllBtn?.addEventListener('click', () => setAllLayersVisible(true));
  legendNoneBtn?.addEventListener('click', () => setAllLayersVisible(false));
  instancesToggle?.addEventListener('change', () => {
    S.cachedVisibleRecords = -1;
    instanceRoot.visible = instancesToggle.checked;
    requestRender();
  });
  routingToggle?.addEventListener('change', () => {
    S.cachedVisibleRecords = -1;
    routingRoot.visible = routingToggle.checked;
    connectorRoot.visible = routingToggle.checked;
    S.extensionHooks.layersChanged(); // extension-host hook
    updateWireframeVisibility();
    updateSelectionLegend();
    if (byId('layerFilter')?.value === 'shown') updateLayerPanel();
    requestRender();
  });
  pinsToggle?.addEventListener('change', () => {
    pinRoot.visible = pinsToggle.checked;
    requestRender();
  });
  wireframeToggle?.addEventListener('change', updateWireframeVisibility);
  xrayToggle?.addEventListener('change', () => {
    updateMaterialState();
    updateAllColors();
  });
  themeSelect?.addEventListener('change', () => {
    S.forceFullColorRefresh = true;
    applyTheme();
    rebuildGridAndAxes();
    S.netGroupSignature = '';
    S.minimapState.dirty = true;
    updateAllColors();
    requestRender();
    S.extensionHooks.viewChanged(); // extension-host hook: theme changed
  });
  paletteSelect?.addEventListener('change', applyPaletteSelection);
  zScale?.addEventListener('input', () => {
    updateZScaleLabel();
    scheduleLayerTransformPreview();
  });
  zScale?.addEventListener('change', commitLayerTransforms);
  alphaScale?.addEventListener('input', updateMaterialState);
  viaMerge?.addEventListener('input', () => {
    if (S.currentData) viaMergeOverrides.set(currentLayoutKey(), viaMergeSize());
    updateViaMergeLabel();
  });
  viaMerge?.addEventListener('change', () => {
    buildConnectorGeometry();
    updateMaterialState();
    updateAllColors();
  });
  fovScale?.addEventListener('input', () => {
    camera.fov = Number(fovScale.value || 50);
    camera.updateProjectionMatrix();
    if (fovValue) fovValue.textContent = `${camera.fov}°`;
    updateStats();
    requestRender();
  });
  // #qualitySelect and #edgeDetail are the controls of the `quality` / `edges` view options.
  navigationModeSelect?.addEventListener('change', () => applyNavigationPreset(navigationModeSelect.value));
  for (const toggle of [invertOrbitXToggle, invertOrbitYToggle, invertPanToggle, invertWheelToggle]) {
    toggle?.addEventListener('change', applyNavigationOverrides);
  }
  hierarchySearch?.addEventListener('input', () => { S.hierarchyRowLimit = 260; updateHierarchyPanel(); });
  hierarchyDepthInput?.addEventListener('input', () => { S.hierarchyRowLimit = 260; updateHierarchyPanel(); });
  hierarchyAllBtn?.addEventListener('click', () => {
    cancelPhysicalTrace(true);
    for (const instance of S.lastHierarchyRows) S.selectedHierarchyPaths.add(instance.hierPath);
    if (!S.selectedHierarchyPaths.has(S.selectedInstancePath)) S.selectedInstancePath = S.lastHierarchyRows[0]?.hierPath || '';
    S.selectedRenderRecord = null;
    rebuildPinMarkers();
    updateAllColors();
  });
  hierarchyNoneBtn?.addEventListener('click', clearHierarchySelection);
  clearHierarchyBtn?.addEventListener('click', clearAllSelection);
  netSearch?.addEventListener('input', updateNetPanel);
  clearNetBtn?.addEventListener('click', clearNetSelection);
  selectionActions?.addEventListener('click', (event) => {
    const action = event.target.closest('button')?.dataset.action;
    if (action === 'trace-external') traceExternalConnections();
    else if (action === 'clear-trace') clearNetSelection();
    else if (action === 'fit-instance') {
      const bbox = S.currentIndex.instancesByPath.get(S.selectedInstancePath)?.bbox
        || (S.selectedInstancePath === S.currentIndex.rootPath ? S.currentData.bbox : null);
      focusLayoutBBox(bbox);
    }
    else if (action === 'fit-record') focusLayoutBBox(S.selectedRenderRecord?.bbox, { pinLayer: S.selectedRenderRecord?.kind === 'pin' ? S.selectedRenderRecord.layer : null, animate: true });
    else if (action === 'trace-record' && physicalMode()) startPhysicalTrace();
    else if (action === 'trace-record' && S.selectedRenderRecord?.netKey) {
      traceNet(S.selectedRenderRecord.netKey, false, S.selectedRenderRecord);
    }
    else if (action === 'fit-nets') focusLayoutBBox(mergeBBoxes(selectedNetShapes()), { animate: true });
    else if (action === 'trace-net') { const shape = selectedNetShapes().find((entry) => Number.isInteger(entry.shapeIndex)); if (shape) traceFromShape(shape.shapeIndex, `net ${shape.net || shape.netKey || ''}`); }
    else if (action === 'isolate-module') toggleIsolation('only');
    else if (action === 'hide-module') toggleIsolation('hide');
    else if (action === 'trace-shape') { const shape = S.selectedRenderRecord?.shape || S.selectedRenderRecord?.source; if (Number.isInteger(shape?.shapeIndex)) traceFromShape(shape.shapeIndex); }
    else if (action === 'section-record' && S.selectedRenderRecord) placeSectionAt(null, S.selectedRenderRecord);
    else if (action === 'clear-selection') clearAllSelection();
  });
  openFileBtn?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => { handledFile = fileInput.files?.[0] || null; closeLibraryDialog(); loadLocalFile(fileInput.files?.[0]).catch(handleLoadError); });
  window.addEventListener('dragenter', (event) => {
    event.preventDefault();
    if (dropOverlay) dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('dragleave', (event) => {
    if (event.relatedTarget === null && dropOverlay) dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (event) => {
    event.preventDefault();
    if (dropOverlay) dropOverlay.hidden = true;
    loadLocalFile(event.dataTransfer?.files?.[0]).catch(handleLoadError);
  });
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(event.target?.tagName || '') || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
    if (event.code === 'Escape') {
      closeContextMenu();
      if (!selectionFilterActive() && !S.selectedRenderRecord && (S.layerSoloState || S.isolateState)) {
        if (S.isolateState) setIsolation(null); else restoreLayerSolo();
        return;
      }
      clearAllSelection();
      return;
    }
    const plain = !(event.ctrlKey || event.metaKey);
    if (plain && event.code === 'KeyI') { toggleIsolation(event.shiftKey ? 'hide' : 'only'); event.preventDefault(); return; }
    // Keys of enabled view options (S / [ ] section, M minimap, E explode); a handler returns true when it acted.
    const optionKey = plain ? keyHandlers.get(event.code) : null;
    if (optionKey && optionKey(event)) { event.preventDefault(); return; }
    if (plain && event.key === '?') { openKeyHelp(); event.preventDefault(); return; }
    if (event.code === 'Digit1') setViewPreset('iso');
    else if (event.code === 'Digit2') setViewPreset('top');
    else if (event.code === 'Digit3') setViewPreset('side');
    else if (event.code === 'KeyF') { const selected = event.shiftKey ? selectionFocusBBox() : null; if (selected) focusLayoutBBox(selected, { pinLayer: S.selectedRenderRecord?.kind === 'pin' ? S.selectedRenderRecord.layer : null, animate: true }); else fitCamera(true); }
    else if (event.code === 'KeyX') panAlongAxis('x', event.shiftKey ? -1 : 1, event.altKey);
    else if (event.code === 'KeyY') panAlongAxis('y', event.shiftKey ? -1 : 1, event.altKey);
    else if (event.code === 'KeyZ') panAlongAxis('z', event.shiftKey ? -1 : 1, event.altKey);
    else if (event.code === 'ArrowLeft') panAlongAxis('x', -1, event.shiftKey);
    else if (event.code === 'ArrowRight') panAlongAxis('x', 1, event.shiftKey);
    else if (event.code === 'ArrowUp') panAlongAxis('z', 1, event.shiftKey);
    else if (event.code === 'ArrowDown') panAlongAxis('z', -1, event.shiftKey);
    else if (event.code === 'PageUp') panAlongAxis('y', 1, event.shiftKey);
    else if (event.code === 'PageDown') panAlongAxis('y', -1, event.shiftKey);
    else return;
    event.preventDefault();
  });
}
