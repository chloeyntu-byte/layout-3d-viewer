# Changelog

## 1.2.0 (unreleased)

### Added
- Analysis modes for extensions: `api.modes` (one active mode, host cleanup, inspector panel and resizable dock per activation, re-activation across layout changes), an *Analysis: Off ▾* switcher and an *Excitation…* dialog in the view toolbar, `api.services`, `api.excitation` (`vl3d.excitation.v1`, `docs/EXCITATION.md`, `examples/excitation-octagon.json`, `VL3D-E2025`), lazy extensions (`activation`, `modes`, `provides` in manifests and the built-in list) and deep links (`?mode=`, prefixed mode parameters, `?em=1` alias). Example: `examples/extension-hello/lazy-mode/`.
- Embeddable 3D preview for other Tk programs (`native/embed.py`, `docs/EMBEDDING.md`, `examples/embed_preview.py`): polygons, vias and pins in, a 3D view with pin labels out. Debounced scene updates keep the user's camera; Metal/Studio styles and Dark/Light themes; `flux_scene()` adapter for generator results.
- `compile_scene()` compiles an in-memory layout dict without files or cache.
- Native client: *Studio (flat, bright)* render style in the palette list, matching the browser client.
- `embed.prepare_runtime()` / `available()`: Pythons that bundle their own libX11 (conda) are made to share the system X11/GL stack, and an unsafe mix is reported instead of crashing.
- Browser extension API (`docs/EXTENSION_API.md`): `window.VL3D` and per-extension `api` objects with layout/stack readers, `stack.toWorld`, selection/trace/camera control, events, world-space overlay groups, shape heat maps in the existing colour pass with a legend, screen labels, colormaps, panels, toolbar buttons, selection actions, toasts, a backend proxy and namespaced storage. Built-in extensions load from `public/src/extensions/index.js`.
- Server: `--extension DIR` (also `vl3d web --extension`, `VL3D_EXTENSIONS`, config `extensions`), `GET /api/extensions`, `GET /ext/<id>/<file>`, `ANY /api/ext/<id>/<rest>` (loopback reverse proxy with lazily started backends) and `GET /api/layouts/source`. New codes `VL3D-E2024`, `VL3D-E8010`, `VL3D-E8011`.
- Layer profiles: optional electrical data (`conductivitySPerM`, `sheetResistanceOhmSq`, `resistancePerCutOhm`, `cutSizeUm`, top-level `dielectrics` and `substrate`), copied into layout JSON by the OA and stream importers. The fictional example profile carries example values.
- `examples/extension-hello/`: panel, area heat map with legend, pin label and an echo backend.
- Built-in *EM field* extension (`public/src/extensions/em-field/`, `public/src/analysis/em-core.js`, `docs/EM_OVERLAY.md`): coil recognition (device metadata or a winding heuristic, pins or path ends as ports), per-layer skin depth, t/δ and R_ac/R_dc with editable conductivity, a thin-sheet DC current solve (multigrid-preconditioned CG) with R_dc and a Neumann inductance estimate, magnetostatic Biot–Savart field volumes in a Web Worker shown as iso-shells, a depth-tested volume or a contour slice, skin-depth cross-sections, a strong-field neighbour list with heat-map highlighting, and click probes. Off by default; the on/off state is remembered per browser and `?em=1` switches it on. New synthetic example `examples/twin-coils.json` (generator `tools/make_example_twin_coils.py`): two coils for in-phase versus figure-8 drive.
- Extension API: `pick` events carry `clientX`/`clientY`.
- Extension API additions: `layout.instances()`, `layout.labels()`, `stack.extras()`, `stack.profileSource()` (`GET /api/profiles/source`), `{python}`/`{extensionDir}` placeholders in extension backends.
- Physical tracing of layouts served by the local server sends only the layout key (`POST /api/traces` with `layoutKey`); the server traces its own copy of the file, so large layouts (hundreds of MB of JSON) no longer fail with "too large for browser tracing". Files opened in the browser are sent inline as before. A server file that no longer matches the displayed layout fails with `VL3D-E7003`.
- Extension API: `hover` event on the indexed pick (throttled, only while subscribed).
- GDSII/OASIS imports keep text labels in an optional top-level `labels` array; layer profiles accept `kind: "marker"`, a free-form per-layer `electrical` object and top-level `electricalExtras`.

### Added (browser client: finding and 3D view)
- Find box: fuzzy matching (separator-insensitive, word-boundary subsequences), `*`/`?` wildcards, `p:` `m:` `n:` `t:` `l:` `c:` kind prefixes, text labels / layers / master cells as results, totals per kind with *Show more*, match highlighting, recent finds per layout, arrow-key and hover preview in 3D (no selection change, no camera move), Ctrl+Enter / `+` to add, *Select all* matches. 100 000 entries search in a few milliseconds per keystroke (`public/src/search-index.js`).
- Several selected nets get distinct perceptually even colours and removable legend chips.
- Pointing: hover tooltip (layer · net · module · size), click selects the net or the unnamed shape (*Trace from shape*), double click selects the module, Alt+click walks down the shapes under the cursor, right-click / Shift+F10 menu (net, module, trace, layer solo/hide, section, copy).
- Orientation: off-screen arrows to the selection, a top-view minimap (density, top-level modules, view footprint, selection; click/drag to move), floating module names by screen size, pin names of selected nets with leader lines, text-label flags that start a physical trace.
- Hierarchy: hover preview, breadcrumb, *Only* / *Hide* module (`I`, Shift+`I`).
- Section plane (`S`, `[` `]`): any angle, layer-coloured hatched cut faces, a ghost of the removed side, placement across the selected net's longest run.
- Layer explode (`E`, *Layer gap*) with layer side labels; selection outline and halo on still frames; layered ghost fade; depth shading.
- Saved views (camera, selection, layers, section, isolation) per layout, view links (`?viewState=`), examples menu with `GET /api/examples`, `GET /api/examples/<id>` and `?example=<id>`, keyboard help (`?`).
- Extension API: `api.view` (find, preview, section, isolate, explode, layer solo, view state) and `selection.selectNets()`.

### Added (browser client: view options)
- *View options* panel (Appearance & visibility): every optional visual or interaction feature is a module with one switch, grouped, filterable, with a one-line description and a cost class. A feature that is off holds no listeners, DOM or GL objects and adds no per-frame work. Presets *Defaults*, *Low resource* (chosen automatically once for software rendering) and *All off*; `?viewOptions=` and `?lowResource=` URL parameters; `window.__VL3D_VIEW_OPTIONS` for automation. Existing controls keep their ids.

### Added (browser client: software rendering and section ruler)
- *Software-rendering geometry* (`lod.screen-size`, auto without a GPU): boxes are drawn as merged spatial tiles instead of instances, with only camera-facing faces and nothing outside the view; the picture stays the same. *Simplify small vias* (`lod.via-size`, default 0 = off) also flattens vias below a pixel size. Off or on a GPU nothing changes.
- *Section ruler*: layer thickness, z range, dielectric gaps, sheet resistance (when given), conductor widths and spacings on the cut face, and a two-click *Measure on the cut* tool; physical µm throughout. `api.view.sectionRuler()` returns the same readings.

### Added (stack accuracy)
- `technology.conductorStackAccuracy` and `approximateConductorLayers` (stream and OA imports, derived in the browser for older files): judged on the classified metal/poly/via/contact layers only. The *Approximate PDK stack* notice follows it and names the approximate layers; unmapped hidden layers no longer trigger it. `stackAccuracy` keeps its meaning.
- Stream layer maps: `zBottomUm`/`zTopUm` given for a layer are no longer marked approximate.

### Changed (browser client)
- `public/src/viewer-next.js` is split into modules under `public/src/viewer/` (see `docs/ARCHITECTURE.md`); the entry file name is unchanged.
- The *Via LOD* label reads *Exact vias (physical trace)* in the physical trace mode, where connector merging does not apply.

### Performance (browser client)
- Non-rectangular polygons and paths are merged into one mesh and one outline object per layer instead of one mesh, one material and one `EdgesGeometry` each (a 120 k-shape layout drops from ~2 750 to ~35 draw calls).
- Selection, net, trace, module and master highlighting recolour only the records whose emphasis changes, found through net/shape/hierarchy indices; x-ray and focus fade repaint with typed-array fills. Colour uploads are limited to the changed span.
- Layout files are fetched (or read when dropped), gunzipped and parsed in a module worker (`public/src/layout-worker.js`) and handed to the page in slices, so the page no longer stalls for the whole `JSON.parse`; browsers without module workers use the previous reader.
- Loading prepares the index and all GPU batches (record slots and colour arrays included) in slices next to the current layout (the page keeps painting, Cancel still keeps the current layout) and then swaps the scene in one short step; rectangles take an allocation-free fast path and records share per-layer colours.
- Instanced outlines read the box batch's own transform buffer (no second per-instance copy); very large box batches are split into spatial tiles so off-screen tiles are culled.
- Static frames no longer redraw the scale bar and orientation gizmo, read layout sizes or recount records.
- `window.__VL3D_PICK(x, y)`: grid-indexed nearest-shape picking (exact for polygons), and `window.__VL3D_PERF` (load phases, renderer counters). `tools/bench_viewer.mjs` and `tools/make_stress_layout.py` measure all of this reproducibly.

### Fixed
- Instanced meshes' transform/colour GPU buffers are released when a layout is replaced; outline brightness follows a theme change immediately.

### Changed
- Embedded previews (and the Studio palette) repeat metal colours every six layers instead of falling back to one grey above M6; the native client's metal palettes resolve exactly as before.
- Native GL view: shading constants are per style (uniforms); `load_layout(..., fit=False)` keeps the camera; `set_pin_scope()` shows pins independently of module selection; compact pin labels for previews.

## 1.1.0 (2026-11-14)

Browser client.

### Added
- One find box for pins, modules and nets (`/` to focus, arrow keys and Enter). Results are grouped by kind; choosing one selects it, flies the camera there and fades everything else toward the background.
- Selected pin: a light column and ring in the scene plus a CSS pulse on screen (three pulses, then a static ring; no extra WebGL frames).
- Selected modules get an outline box.
- *Metal / Studio* render style switch. Studio is flat and bright (one luminous top metal, muted lower layers, faint edges) and works with the Dark and Light themes. Switching changes materials, lights and colours only; no geometry is rebuilt.
- *Edges* control: conductors (default), all including vias, or none.

### Changed
- Vias and contacts no longer draw outlines by default; they were most of the line aliasing on dense layouts.
- Fast preview also runs during auto-rotation and camera flights; the drawing buffer drops to 1× while moving and supersamples up to 1.5× (within a pixel budget) when still.
- The status object and pin label are updated less often while moving; the label HTML is rewritten only when its text changes.
- *Locate pin* and *Fit routes* animate the camera (reduced-motion users get a jump); Back, Fit and any drag or wheel cancel a flight.
- Module and net searches in the explorer are labelled "Find submodule" and "Find net by name".

## 1.0.0

First public release.

### Changed
- Native client: shared RF-FIELDWORK theme (`native/fieldwork_tk.py`), unified header, one primary action per panel, status chip with progress bar, Hierarchy / Layers tabs in the explorer, 4/8/12/16 px spacing, larger 3D viewport.
- Pin labels are larger, bordered and use the product accent for the current pin.
- Added *Save screenshot* (PNG) and *Copy screenshot* (clipboard via `wl-copy` or `xclip`) for the 3D view.
- Empty state with a *Load example* button.
- Browser client uses the same colour values as the native client, plus the accent stripe.
- Window and page titles are now "Layout 3D Viewer".

### Added
- Synthetic octagonal-inductor example (`examples/octagon-inductor.json`) and its generator `tools/make_example_inductor.py`.
- Fictional `profiles/example-process.json` and `docs/LAYER_PROFILES.md`: layer meaning for a real technology comes from profiles you provide.
- `tests/test_ui_smoke.py`.

### Removed
- All built-in foundry layer profiles, their stream layer tables and the foundry-specific name fallbacks (top-layer and capacitor-top-metal special cases) in the Python and JavaScript code and tests.
- Legacy renderer script, handoff/agent notes and private-design verification profiles.
- The standalone KLayout macro file; it is now embedded in `tools/klayout_macro.py` and written to a temporary file at run time.
