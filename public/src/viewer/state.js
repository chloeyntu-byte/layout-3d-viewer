// Shared mutable viewer state (S) and late-bound cross-module functions (app).

// Cross-module mutable state. Fields are created up front so the object keeps one shape.
export const S = {
  // declared by the viewer core (shared)
  pulsePinKey: '',
  lastAnnotationHtml: '',
  hierarchyRowLimit: 260,
  loadCandidateKind: '',
  pendingImportOperation: '',
  temporaryLibraryName: '',
  manifest: null,
  layoutCatalog: new Map(),
  oaApiAvailable: false,
  librarySession: null,
  libraryRequestPending: false,
  libraryRecoveryError: null,
  currentData: null,
  currentElectricalData: null,
  currentIndex: null,
  searchIndex: undefined,
  renderStyle: 'metal',
  focusDim: false,
  currentBounds: null,
  currentSourceName: '',
  layerMeta: new Map(),
  layerFillColors: new Map(),
  layerVisibility: new Map(),
  routingLayerGroups: new Map(),
  connectorLayerGroups: new Map(),
  // Render data model (see docs in the "Render records" section below):
  //   record  - one drawn footprint / connector (or merged connector cluster) / instance overlay box;
  //             record.batch + record.slot address its colour in that batch's typed colour buffers.
  //   batch   - one draw unit: an InstancedMesh tile of boxes (+ instanced outline sharing its matrices)
  //             or a merged per-layer polygon mesh (+ merged outline) with per-record vertex ranges.
  surfaceBatches: [],
  polygonBatches: [],
  connectorBatches: [],
  instanceBatch: null,
  edgeObjects: [],
  surfaceMaterials: new Set(),
  // data.shapes index -> record, or record[] when a shape renders as several footprints. Connector
  // shapes merged by the via LOD point at their cluster record. O(1) recolouring by shape index.
  shapeRecordIndex: [],
  routingRecordsByPath: new Map(),
  connectorRecordsByPath: new Map(),
  instanceRecordsByMaster: new Map(),
  // Records drawn in a colour of their own: selected, previewed or coloured by an extension.
  styledRecords: new Set(),
  styledSerial: 0,
  // Changes whenever something else than such a record gets another colour (options/base-cache.js).
  plainColorSerial: 0,
  forceFullColorRefresh: true,
  lastColorBaseMode: 'normal',
  pickIndexSerial: 0,
  pickCache: null,
  layoutBuilding: false,
  cachedVisibleRecords: -1,
  selectedHierarchyPaths: new Set(),
  selectedNetKeys: new Set(),
  selectedPhysicalShapeIndices: new Set(),
  physicalTraceResult: null,
  physicalTraceController: null,
  physicalTraceGeneration: 0,
  selectedInstancePath: '',
  selectedRenderRecord: null,
  highlightedMasterKey: '',
  highlightedMasterPaths: new Set(),
  baseCamera: null,
  renderPending: false,
  fastMode: false,
  fastModeTimer: null,
  lastFastInteractionAt: 0,
  resizePending: false,
  loadController: null,
  prepareController: null,
  loadGeneration: 0,
  pendingLoadKey: '',
  lastLoadMs: 0,
  lastGeometryBuildMs: 0,
  lastPickMs: 0,
  lastRenderCalls: 0,
  lastRenderTriangles: 0,
  lastRenderMs: 0,
  lastColorUpdateMs: 0,
  lastPerformanceUiAt: 0,
  lastAutoRotateAt: 0,
  renderSerial: 0,
  // What the requested frame changes (requestRender's scope) and how the last one was drawn
  // (options/base-cache.js: { path: 'direct'|'base'|'part'|'cached', reason, focus, ms }; null without the option).
  frameBase: true,
  frameColors: false,
  frameBoxes: [],
  viaGrid: 0, // the grid the vias on screen are merged on; 0 = one by one
  drawParts: null, // while only parts of the picture are drawn: { rect: [x0, y0, x1, y1] around them in clip space, cells } (pictureParts)
  lastFrame: null,
  fastDraftLayerCount: 0,
  lastHierarchyRows: [],
  layerTransformFrame: null,
  layerTransformTimer: null,
  layerAdjusting: false,
  renderedPinMarkerCount: 0,
  // declared by viewer/layers.js
  stackHeightMemo: undefined,
  // declared by viewer/controls.js
  navigationSettings: undefined,
  // declared by viewer/colors.js
  pointerTool: null, // (event) => void while a click tool is active
  pendingColorUploads: new Set(),
  // declared by viewer/render-loop.js
  frameTail: undefined,
  frameWasBase: false,
  frameDrawn: () => Promise.resolve(),
  fullFrameMs: 0, // what the last drawing of the whole layout took until it was on screen
  overlayDirty: true,
  // Viewport and overlay sizes are cached on resize: reading clientWidth/getBoundingClientRect inside
  // a frame forces a synchronous layout whenever the panels changed text since the last frame.
  viewportWidth: 1,
  viewportHeight: 1,
  attitudeSize: 146,
  // declared by viewer/camera.js
  // Short eased flight (target and distance interpolate together); fast mode keeps each frame light.
  flightFrame: null,
  // declared by viewer/selection.js
  netRoots: [],
  netGroupOf: new Map(),
  netGroupCount: 0,
  netGroupSignature: '',
  previewRecords: new Set(),
  previewTarget: null,
  lastFindMs: 0,
  // declared by viewer/public-state.js
  lastPublicStateAt: 0,
  // declared by viewer/labels.js
  // ---- text labels (layout JSON `labels`) --------------------------------------------------------
  activeLabelFlag: null,
  showTextLabels: false,
  // declared by viewer/isolation.js
  // ---- layer solo ---------------------------------------------------------------------------------
  layerSoloState: null,
  // ---- module isolation (I) / hide: discarded through the colour buffers ---------------------------
  // Hidden records get a negative red channel; the surface and outline shaders discard such fragments.
  isolateState: null,
  // declared by viewer/screen-overlays.js
  // ---- screen-space overlays: labels, off-screen arrows, preview marker -----------------------------
  screenOverlayDirty: true,
  screenLabelCount: 0,
  netRowIndex: null,
  // declared by viewer/pointing.js
  lastHoverHit: null,
  // Viewport position on the page, cached until the next resize or scroll (no layout read per move).
  viewportRectCache: null,
  // declared by viewer/minimap.js
  minimapState: undefined,
  // declared by viewer/explode.js
  explodeState: undefined,
  explodeOrder: null,
  // declared by viewer/options/outline.js
  lastOutlineMs: 0,
  // declared by viewer/examples.js
  currentExampleId: '',
  pendingExampleId: '',
  // declared by viewer/host-bridge.js
  // extension-host hook: per-shape colour override installed by api.overlay.shapeScalars/shapeColors.
  // (record, baseColor, target) => true (final colour written to target) | THREE.Color (dimmed base) | null.
  shapeColorOverride: null,
  // Shape indices the override colours (from the host); null = unknown, so every record is asked.
  shapeOverrideIndices: null,
  // Fades the shapes the override does not colour: { color (linear), amount, gain } or null.
  shapeFade: null,
  // api.overlay.shapeOpacity: Uint8Array of transparency per shape (0 = opaque … 255 = hidden) or null, and the shapes in it.
  shapeTransparency: null,
  transparentShapeIndices: null,
  // extension-host hook: api.overlay.focus() by owner and name: { indices, xray, fade }.
  focusShapes: new Map(),
  // Records of the focus entries with xray (always styled), and whether styled shapes show through the rest:
  // asked for by such an entry, or by the view option selectionInFront.
  xrayRecords: new Set(),
  selectionInFront: false,
  focusSerial: 0,
  extensionHooks: undefined,
};

// Late-bound functions owned by higher-level modules (wired once by the entry module before main()).
export const app = {};

export const viewHistory = [];
S.searchIndex = { entries: [] };
export const loadPhases = {};
