// extension-host hook: the only bridge from viewer internals to extension-host.js.
import { traceScopedNets } from '../model.js';
import { searchEntries } from '../search-index.js';
import { attachViewer } from '../extension-host.js'; // extension-host hook: Extension API host (window.VL3D)
import { S, app } from './state.js';
import { byId, canvas, routingToggle, themeSelect, viewport, zScale } from './dom.js';
import { currentTheme } from './theme.js';
import { camera, connectorRoot, routingRoot, scene, surfaceTintColor } from './scene-graph.js';
import { computeLayerMeta, connectorSpan, isAuxiliaryLayer, layerBaseY, layerIsConnector, layerSemantic, layerVisualHeight, metalNumber, normalizedLayerName, verticalUnit, worldX, worldZ } from './layers.js';
import { controls } from './controls.js';
import { sectionState } from './shader-state.js';
import { setFocusShapes, setShapeTransparency, updateAllColors } from './colors.js';
import { requestRender, resizeRenderer } from './render-loop.js';
import { viewOptionsApi } from './option-registry.js';
import { currentLayoutKey } from './scene-build.js';
import { pickRecordAt } from './picking.js';
import { cancelCameraFlight, fitCamera, focusLayoutBBox, rememberView } from './camera.js';
import { rebuildPinMarkers, selectPin } from './pins.js';
import { cancelPhysicalTrace, clearAllSelection, netGroupHex, selectInstance, setNetRoots, setPreview, traceNet } from './selection.js';
import { endFoundLayer, restoreLayerSolo, setIsolation, soloLayer } from './isolation.js';
import { autoPlaceSection, sectionOffset, setSection } from './section.js';
import { setExplode } from './explode.js';
import { applyViewState, captureViewState } from './bookmarks.js';
import { NARROW, analysisMode } from './workspace.js';
import { searchIndex } from './find.js';
import { showWorkspacePanel } from './panels/inspector.js';
import { sectionReading } from './options/section-ruler.js';

// extension-host hook: the only bridge from viewer internals to public/src/extension-host.js. Getters and
// callbacks only, so the host always reads live state; keep member names stable when refactoring.
S.extensionHooks = attachViewer({
  scene, camera, controls, canvas, viewport,
  data: () => S.currentData,
  fileStack: () => S.currentData?.fileStack || null,
  layerMetaOf: (layers) => computeLayerMeta(layers).meta,
  redrawLayers: () => app.redrawLayers?.(),
  labelsChanged: () => { S.screenOverlayDirty = true; },
  electricalData: () => S.currentElectricalData,
  index: () => S.currentIndex,
  bounds: () => S.currentBounds,
  layoutKey: () => currentLayoutKey(),
  loadKey: () => S.pendingLoadKey,
  sourceName: () => S.currentSourceName,
  layerMeta: () => S.layerMeta,
  layerVisible: (name) => S.layerVisibility.get(normalizedLayerName(name)) !== false && routingToggle?.checked !== false,
  layerSemantic, metalNumber, isAuxiliaryLayer,
  isConnectorLayer: layerIsConnector,
  worldX, worldZ, layerBaseY, layerVisualHeight, connectorSpan,
  worldUnitsPerUm: () => Number(zScale?.value || 1) * verticalUnit(),
  style: () => S.renderStyle,
  theme: () => (themeSelect?.value === 'light' ? 'light' : 'dark'),
  themeBackground: () => currentTheme().background,
  surfaceTint: () => surfaceTintColor,
  selection: () => ({
    netKeys: S.selectedNetKeys, instancePaths: S.selectedHierarchyPaths, instancePath: S.selectedInstancePath,
    record: S.selectedRenderRecord, traceIndices: S.selectedPhysicalShapeIndices, traceResult: S.physicalTraceResult,
    tracePending: Boolean(S.physicalTraceController),
  }),
  selectNet: (key, additive) => traceNet(key, additive),
  selectPin: (pin) => selectPin(pin, false),
  selectInstance: (path) => selectInstance(path, true),
  clearSelection: () => clearAllSelection(),
  focusBBox: (bbox, options) => focusLayoutBBox(bbox, options),
  fit: () => fitCamera(true),
  setCameraView: (position, target) => {
    cancelCameraFlight(); rememberView();
    camera.position.copy(position); controls.target.copy(target);
    controls.syncFromCamera(); controls.update(); requestRender();
  },
  pickRoots: () => [routingRoot, connectorRoot],
  // `indices` (optional): the data.shapes indices the override colours. With it a colour layer costs
  // O(coloured shapes); without it every record is asked. `fade`: how the other shapes fade
  // ({ color, amount, gain }, linear), done by the shaders; null = not at all.
  setShapeColorOverride: (override, refresh = true, indices = null, fade = null) => {
    S.shapeColorOverride = override;
    S.shapeOverrideIndices = override && indices ? indices : null;
    S.shapeFade = override ? fade : null;
    if (refresh && S.currentData) updateAllColors();
  },
  // engine-platform: transparency per shape (0 opaque … 255 hidden) and the shapes it touches; null restores.
  setShapeTransparency: (levels, indices) => setShapeTransparency(levels, indices),
  // Grid-indexed nearest visible shape under a client position (see pickRecordAt), with the world
  // hit point so the host can convert it with its own fromWorld().
  pickAt: (clientX, clientY) => pickRecordAt(clientX, clientY),
  // Overlay groups, labels and legends are all the host draws itself (see requestRender's scope).
  requestRender: () => requestRender('overlay'),
  // api.overlay.focus: { indices, xray, fade } (S.focusShapes) or null to forget it.
  setFocusShapes: (key, focus) => setFocusShapes(key, focus),
  // Re-size the renderer and camera to #viewport now (the host calls it when a dock opens or is dragged).
  resize: () => resizeRenderer(),
  // Where the host puts the "Analysis" mode switcher: the view toolbar.
  toolbarSlot: () => document.querySelector('.view-toolbar'),
  // Empty container at the top of the inspector for the active analysis mode's panel (no height when empty).
  inspectorModeSlot: () => byId('inspectorModeSlot'),
  // An analysis mode runs (or not): room for the picture, see workspace.js.
  analysisMode: (active, options) => {
    analysisMode(active, options);
    if (!active || !options?.entered) return;
    endFoundLayer(); // an analysis is of all layers
    if (window.innerWidth <= NARROW) showWorkspacePanel('inspector'); // the panels are tabs there
  },
  // View options registry: { list(), get(id), set(id, value), subscribe(listener) -> unsubscribe,
  // presets(), applyPreset(name) }; the host forwards api.view.options and the 'view:option' event to it.
  viewOptions: viewOptionsApi,
  // Find / view tools for api.view (plain data in and out).
  view: {
    find: (text, options = {}) => searchEntries(searchIndex(), String(text ?? ''), { perKind: Number(options.perKind) || 6, maxRows: Math.min(1000, Number(options.limit) || 200) })
      .items.map(({ entry }) => ({ kind: entry.kind, name: entry.name, scope: entry.scope, detail: entry.detail,
        ref: entry.kind === 'pin' ? { name: entry.ref.terminal, hierPath: entry.ref.hierPath, figureIndex: entry.ref.figureIndex }
          : entry.kind === 'label' ? { text: entry.ref.text, layer: entry.ref.layer, x: entry.ref.x, y: entry.ref.y } : entry.ref })),
    preview: (target) => {
      if (!target || !S.currentIndex) { setPreview(null); return; }
      if (target.netKey) setPreview({ kind: 'net', netKeys: traceScopedNets(S.currentIndex, [String(target.netKey)]) });
      else if (target.hierPath) setPreview({ kind: 'module', paths: new Set([String(target.hierPath)]) });
      else if (target.layer) setPreview({ kind: 'layer', layer: normalizedLayerName(target.layer) });
      else setPreview(null);
    },
    selectNets: (keys) => { if (!S.currentIndex) return; cancelPhysicalTrace(true); S.selectedHierarchyPaths.clear(); setNetRoots([...keys].map(String)); S.selectedInstancePath = ''; S.selectedRenderRecord = null; S.focusDim = true; rebuildPinMarkers(); updateAllColors(); },
    netColors: () => (S.netGroupCount > 1 ? S.netRoots.map((key, group) => ({ netKey: key, color: netGroupHex(group) })) : []),
    section: () => ({ enabled: sectionState.enabled, angleDeg: sectionState.angleDeg, offset: S.currentBounds ? sectionOffset() : null, flip: sectionState.flip, ghost: sectionState.ghost }),
    setSection: (patch = {}) => {
      const next = {};
      for (const key of ['enabled', 'flip', 'ghost']) if (patch[key] != null) next[key] = Boolean(patch[key]);
      if (Number.isFinite(Number(patch.angleDeg))) next.angleDeg = ((Number(patch.angleDeg) % 180) + 180) % 180;
      if (Number.isFinite(Number(patch.offset))) next.offset = Number(patch.offset);
      setSection(next);
    },
    sectionAlongSelection: () => autoPlaceSection(),
    sectionRuler: () => sectionReading(),
    isolate: (hierPath, mode = 'only') => setIsolation(hierPath && S.currentIndex?.instancesByPath.has(String(hierPath))
      ? { mode: mode === 'hide' ? 'hide' : 'only', path: String(hierPath), paths: new Set([String(hierPath)]) } : null),
    explode: (amount) => { if (amount != null) setExplode(amount, true); return S.explodeState.amount; },
    soloLayer: (layer) => (layer ? soloLayer(normalizedLayerName(layer)) : restoreLayerSolo()),
    captureState: () => captureViewState(''),
    applyState: (state) => applyViewState(state),
  },
});
