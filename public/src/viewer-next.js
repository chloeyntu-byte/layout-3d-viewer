// Browser viewer entry (loaded by public/index.html): imports the modules under ./viewer/ (see
// docs/ARCHITECTURE.md), wires the late-bound `app` table and runs main().
import './viewer/boot.js'; // first: reports startup failures to the fallback page
import { S, app } from './viewer/state.js';
import { renderer } from './viewer/renderer.js';
import './viewer/layers.js';
import './viewer/overlays-2d.js';
import './viewer/shader-state.js';
import './viewer/colors.js';
import './viewer/bookmarks.js';
import './viewer/panels/nets.js';
import './viewer/host-bridge.js';
import { byId, canvas, cellSearch, cellStats, fovScale, fovValue, instancesToggle, libraryLabel, paletteSelect, params, pickInfo, pinsToggle, routingToggle, themeSelect, viaMerge, viewport } from './viewer/dom.js';
import { codedError, errorDetails, renderErrorMessage } from './viewer/util.js';
import { initialPaletteName } from './viewer/theme.js';
import { camera } from './viewer/scene-graph.js';
import { syncNavigationControls } from './viewer/controls.js';
import { beginFastMode, endFastModeSoon } from './viewer/motion.js';
import { initialRenderStyle, setEdgeOpacity } from './viewer/materials.js';
import { requestRender, resizeRenderer, syncRenderDPR, updateCameraClipping } from './viewer/render-loop.js';
import { updateLayerVisibility, updateWireframeVisibility } from './viewer/scene-build.js';
import { schedulePickIndexWarmup } from './viewer/picking.js';
import { cancelCameraFlight } from './viewer/camera.js';
import { drawSelectedPinAnnotation, hitTestPin, rebuildPinMarkers, selectPin } from './viewer/pins.js';
import { cancelPhysicalTrace, physicalMode, rebuildNetGroups, setNetRoots, startPhysicalTrace } from './viewer/selection.js';
import { updatePerformanceInfo, updatePublicState, updateStats, updateViaMergeLabel } from './viewer/public-state.js';
import { labelWorldPosition } from './viewer/labels.js';
import { isolationHides, isolationRecords, restoreLayerSolo, setIsolation } from './viewer/isolation.js';
import { updateScreenOverlays } from './viewer/screen-overlays.js';
import { placeSectionHandle, rebuildSectionOutline, sectionOffset } from './viewer/section.js';
import { handleCanvasClick, openContextMenu, visiblePickAt } from './viewer/pointing.js';
import { layerExplodeOffset, layerSideLabelCandidates } from './viewer/explode.js';
import { updateLayerPanel } from './viewer/panels/layers.js';
import { bindHierarchyPreview, refreshSelectionPanelState } from './viewer/panels/hierarchy.js';
import { revealInspector, showWorkspacePanel, updateInspector, updatePinAndConnectionLists, updateSelectionLegend } from './viewer/panels/inspector.js';
import { exactCachedRecord, listCachedCells, loadManifest, renderCatalogOptions, requestedLayoutKey, restoreLibrarySession, restoreRememberedSettings, showError, syncLoadSourceFields } from './viewer/load-ui.js';
import { activateLayout, fetchLayout, loadSelectedCell } from './viewer/loader.js';
import { applyRequestedViewState, bindViewTools, loadExample } from './viewer/examples.js';
import { bindFindBox, closeFindResults } from './viewer/find.js';
import { resetUxStateForLayout } from './viewer/ux-reset.js';
import { applyRenderStyle, applyTheme } from './viewer/appearance.js';
import { bindEvents, loadFileChosenDuringStartup } from './viewer/events.js';
import { bindReload } from './viewer/reload.js';
import { bindPassivesPanel, passiveMenuItems } from './viewer/panels/passives-panel.js';
import { startOptions, startupOverrides } from './viewer/option-registry.js';
import './viewer/options/index.js';
import { buildViewOptionsPanel, showLowResourceNotice } from './viewer/panels/view-options.js';

// Wiring: lower-level modules call these through `app` to avoid import cycles.
Object.assign(app, {
  syncRenderDPR,
  beginFastMode,
  endFastModeSoon,
  updateCameraClipping,
  requestRender,
  setEdgeOpacity,
  updateWireframeVisibility,
  updateLayerVisibility,
  updateLayerPanel,
  refreshSelectionPanelState,
  physicalMode,
  cancelPhysicalTrace,
  startPhysicalTrace,
  revealInspector,
  selectPin,
  rebuildPinMarkers,
  hitTestPin,
  schedulePickIndexWarmup,
  drawSelectedPinAnnotation,
  updatePinAndConnectionLists,
  updateInspector,
  updateSelectionLegend,
  cancelCameraFlight,
  updateViaMergeLabel,
  updateStats,
  updatePerformanceInfo,
  updatePublicState,
  fetchLayout,
  activateLayout,
  loadSelectedCell,
  setNetRoots,
  rebuildNetGroups,
  labelWorldPosition,
  restoreLayerSolo,
  setIsolation,
  isolationHides,
  isolationRecords,
  updateScreenOverlays,
  placeSectionHandle,
  visiblePickAt,
  handleCanvasClick,
  openContextMenu,
  sectionOffset,
  rebuildSectionOutline,
  resetUxStateForLayout,
  layerExplodeOffset,
  layerSideLabelCandidates,
  closeFindResults,
  passiveMenuItems,
});

async function main() {
  if (!canvas) throw codedError('E9001', 'Missing #scene canvas');
  if (themeSelect) themeSelect.value = params.get('theme') === 'light' ? 'light' : 'dark';
  if (paletteSelect) paletteSelect.value = initialPaletteName();
  if (routingToggle) routingToggle.checked = true;
  if (instancesToggle) instancesToggle.checked = false;
  if (pinsToggle) pinsToggle.checked = true;
  if (viaMerge) viaMerge.value = params.get('viaMerge') || '0';
  if (fovScale) {
    fovScale.value = params.get('fov') || '50';
    camera.fov = Number(fovScale.value);
    camera.updateProjectionMatrix();
    if (fovValue) fovValue.textContent = `${camera.fov}°`;
  }
  applyTheme();
  S.renderStyle = initialRenderStyle();
  applyRenderStyle(S.renderStyle, false);
  for (const button of document.querySelectorAll('button[data-render-style]')) {
    button.addEventListener('click', () => applyRenderStyle(button.dataset.renderStyle));
  }
  bindFindBox();
  bindViewTools();
  bindHierarchyPreview();
  syncNavigationControls();
  restoreRememberedSettings();
  bindEvents();
  bindReload();
  bindPassivesPanel();
  byId('technologyBtn')?.addEventListener('click', () => window.VL3D.tech.openPanel());
  // Values somebody entered earlier count in every analysis: visible without opening the window.
  const markTechnology = () => {
    const button = byId('technologyBtn'); if (!button) return;
    const edited = Object.keys(window.VL3D.tech.edits()).length > 0;
    button.classList.toggle('is-edited', edited);
    button.textContent = edited ? 'Technology… (edited)' : 'Technology…';
    button.title = `Materials, heights, conductivity and current limits of the layers${edited ? '. Values you saved for this technology are in effect' : ''}`;
  };
  for (const type of ['layout:loaded', 'tech:changed']) window.VL3D.on(type, markTechnology);
  // View options: build the panel (adopting the existing controls), then turn the enabled ones on.
  buildViewOptionsPanel();
  const viewOptionStart = startupOverrides({ params, gl: renderer.getContext() });
  startOptions({}, viewOptionStart.overrides, { automatic: viewOptionStart.automatic });
  if (viewOptionStart.notice) showLowResourceNotice(viewOptionStart.notice);
  S.extensionHooks.boot(); // extension-host hook: load built-in and mounted extensions (never blocks the viewer)
  new ResizeObserver(resizeRenderer).observe(viewport);
  showWorkspacePanel('explorer');
  syncLoadSourceFields();
  resizeRenderer();
  await loadManifest();
  const session = await restoreLibrarySession();
  const requestedKey = requestedLayoutKey();
  if (requestedKey && S.layoutCatalog.has(requestedKey)) {
    renderCatalogOptions('', requestedKey);
    await loadSelectedCell(false);
    applyRequestedViewState();
    return;
  }
  if (!session && requestedKey) {
    const cached = exactCachedRecord(requestedKey);
    if (cached) {
      listCachedCells(requestedKey);
      if (libraryLabel) {
        libraryLabel.textContent = `${cached.library} · cached`;
        libraryLabel.title = 'Cached layout selected from the URL';
        libraryLabel.classList.add('is-loaded');
      }
      if (cellSearch) cellSearch.disabled = false;
      renderCatalogOptions('', requestedKey);
      await loadSelectedCell(false);
      applyRequestedViewState();
      return;
    }
  }
  const requestedExample = params.get('example');
  if (requestedExample && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(requestedExample)) {
    await loadExample(requestedExample, { mode: !params.get('mode') });
    applyRequestedViewState();
    return;
  }
  if (!session) listCachedCells('');
  window.__VL3D_APP_BOOTING = false;
  if (S.libraryRecoveryError) {
    cellStats.textContent = errorDetails(S.libraryRecoveryError).code === 'VL3D-E2023'
      ? 'Library session expired · reload the library'
      : 'Library service unavailable · manual paths remain available';
    renderErrorMessage(pickInfo, S.libraryRecoveryError, ' Use Load to retry.');
  } else {
    cellStats.textContent = session ? 'Select a cell and press Open' : 'Open a layout or try the public example';
    pickInfo.textContent = session ? pickInfo.textContent : 'Next: choose a layout source, then select a module to inspect its pins.';
  }
  requestRender();
}

main().catch(showError).finally(() => {
  S.extensionHooks.viewerReady(); // extension-host hook: window.VL3D.ready
  loadFileChosenDuringStartup();
});
