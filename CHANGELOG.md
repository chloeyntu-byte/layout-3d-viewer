# Changelog

## 1.3.1 (2026-12-31)

- OA libraries open with a layer profile that says where its connections come from (`connectivitySource`), as stream files and the *Technology* window did already.
- *Technology* names the wires whose values are still placeholders when only a few are left, and says so after an import. After a new thickness it says that a given sheet resistance stays, and offers to scale it.
- Contacts and vias keep all layers they land on, such as poly and diffusion, when a layer profile is imported (`lowerLayers`, `upperLayers` in `api.tech` and `api.stack`); before, only the first was kept and the others lost their connection. *Vias and contacts → From* offers poly and diffusion together.
- In a narrow window, choosing an analysis brings its panel to the front; the tab is called *Analysis* meanwhile.
- A layer found with the find box is shown alone only until something else is looked for, the box is emptied or an analysis starts.
- `/favicon.ico` is answered without an error.
- The backend of the example plugins ends when its viewer was killed; plugin authors: see *End of life* in `docs/PLUGINS.md`.

## 1.3.0 (2026-12-31)

VL3D is now an engine with a plugin platform. It opens, searches, cuts and renders layouts; analysis lives in plugins,
three of them official: RCprobe, EMprobe and Iprobe.

### Moved

- **Moved: skin depth & magnetic field → EMprobe plugin**, together with the keep-out check and `docs/EM_OVERLAY.md`. Links with `?mode=em-field` or `?em=1` open the plugin's mode, or say how to install it. Coils marked by hand and name words saved by the old view move to *Inspector → Passives* when a layout is first opened.
- The examples `stacked-transformer`, `inductor-long-leads` and `coil-in-circuit` are now test fixtures (`tests/fixtures/`). `octagon-inductor` and `twin-coils` stay.

### Added

Plugins (`docs/PLUGINS.md`)
- Plugin folders: `~/.local/share/vl3d/plugins`, folders registered with `vl3d plugins add DIR`, `vl3d web --plugins DIR`, `VL3D_PLUGINS` and config `plugins`; every sub-directory with a `vl3d-extension.json` is a plugin. `--extension` works as before.
- *Analysis ▾ → Manage plugins…*: switch plugins on and off without a reload, where each one comes from, backend state with a restart button, settings pages, last errors, installation check, rescan. The *Analysis* menu groups modes by plugin.
- `vl3d plugins list | add | remove | enable | disable | doctor`.
- The plugins and the viewer may use two Pythons: `vl3d setup --python FILE --write` keeps the one of the plugins (`--plugin-python`, `VL3D_PLUGIN_PYTHON`).
- Plugins can bring layouts for the *Examples* menu (`examples` in the manifest).
- `backend.service`: plugins that name the same service share one backend process, with `/api/services/<service>/…` for its root. New routes `/api/plugins`, `/api/plugins/doctor` and `/api/guides/plugins`; `/api/extensions` entries carry `enabled` and `backend`.
- `examples/plugins/`: two plugins on one Python backend.
- `minViewerVersion` in a manifest: a plugin made for a newer viewer is listed as *Incompatible* with the reason instead of failing.
- The *Analysis* button names the plugin and a short mode label (`shortLabel`), and the toolbar fits one row from 1280 px.

Progress
- **Every wait has a row in the lower right of the picture**: what is running, its stage, its share, the time so far and the time left when it can be told. Opening, importing and exporting a layout, reloading, tracing, finding inductors, starting a plugin's backend and redrawing a large layout without a GPU report there; so do plugins (`api.ui.tasks`, event `tasks:changed`). The rows fold into a small badge, can cancel their work, and keep errors until they are dismissed; they take about a third of the picture's height at most, and *Recent* lists what has ended. The loading card over the picture is gone: the layout on screen stays usable while the next one loads.
- Shares come from the work itself: cells and records Virtuoso has written, bytes packed, cells placed, shapes read and built. No timers.
- `POST /api/layouts/prepare` accepts `Prefer: respond-async`; `/api/operations/<id>` then tells the stage, `done` and `total` of the export, as it does for imports.

Engine services
- `api.passives`: inductors and transformers of a layout with their windings, ports, taps and shields, found by name, device data or marked by the user. *Inspector → Passives* lists them; the right-click menus of the 3D view and of the hierarchy rows mark and unmark modules, and the marks can be exported and imported as JSON. Nothing runs before the first use.
- `api.tech` and the *Technology* window (*Layers → Technology…*): one table of material, thick/thin class, conductivity, sheet resistance, resistance per cut and current limits, editable per layer or per class, stored per technology, with JSON import/export. Every value shows whether it comes from the profile, from you or is a generic default.
- Default current limits are estimated per layer from its material, thickness and height above the substrate, with self-heating as the main effect; the assumptions (allowed heating, chip temperature, oxide, line width, pulse) can be edited in the same window. **They are a generic estimate, not a process's rules** ([model](docs/EXTENSION_API.md#default-limits)).
- **All technology data can be entered by hand** in the *Technology* window: thickness, height or gap to the layer below (the layers above stay, or move along when asked to; heights can be typed in any order, and overlaps or a wrong order are listed), material, conductivity or sheet resistance, also over line width, vias with their connected layers, cut size and resistance, current limits, the dielectrics between the layers, the substrate, and what each drawn layer is. A stream file without any layer data can be given a complete stack this way and saved as a layer profile. The 3D view and the analyses follow without opening the file again.
- Layers a profile names otherwise are matched (`M6`, `MET6`, `METAL6`) or asked for; a file that fits no layer changes nothing.
- The window says, per plugin, which results rest on placeholders and what to fill in (`api.tech.completeness()`).
- Technology edits and marked passives are kept on the computer that runs the viewer (`user-data/` in the configuration directory), so they survive another browser.
- `vl3d.excitation.v2`: average, rms and peak current per terminal and references to a waveform file. Version 1 documents stay valid.
- Layer profiles: `electrical.material` and `electrical.limits` (optional; the schema version is unchanged).
- Error codes `VL3D-E2026` (invalid technology data) and `VL3D-E2027` (invalid passives list).

Extension API (`docs/EXTENSION_API.md`)
- `api.ui.kit`: virtual-scrolling table (resizable columns; columns without room move to the *Columns* menu), form, tabs, progress, empty state, badge, number input, and `kit.css` for a plugin's own windows.
- `api.overlay.shapeOpacity`, `api.overlay.points` (point clouds, linear or log), `api.overlay.arrows`, and `marks` (threshold lines) on colour bars.
- `api.plugins`, `api.ui.settings`, `api.backend.service`, `action` buttons on toasts and the `plugins:changed` event.

Performance and reload (browser)
- *Fast selection and analysis updates* (view option `render.base-cache`, automatic without a GPU): on a resting camera, selections, heat maps, dimming and overlay objects are drawn over a stored picture of the layout instead of redrawing everything. `api.overlay.focus()` keeps shapes ready that are coloured in turns.
- `dimOthers` of `api.overlay.shapeScalars` and `shapeColors` takes a colour and a strength.
- See an inner net through the metal above it: `api.overlay.focus(name, { indices, xray: true, others: { color, dim } })` for plugins, *Selection in front* (view option `selectionInFront`) for the viewer's own selection.
- *Camera flights* (view option `cameraFlight`): without a GPU the camera jumps to a found or selected item instead of flying; `api.camera.flyTo({ … }, { animate: true })` still flies.
- Reload when the file changes (view option `reload.auto`): layouts opened through the local server are read again when their file, or the stream file and profile they were imported from, changes. Camera, layers, selection, section and analysis mode stay; a file that cannot be read leaves the scene alone. Status-bar button, event `layout:reloaded`, optional `capture()` of analysis modes. Routes `GET /api/layouts/watch` and `POST /api/layouts/reimport`.
- A reload that changes a few shapes updates the scene in place: only the batches and the parts of the picture with a changed shape are made again. With 180 000 shapes the page is busy for a tenth of the time it was. Docks stay open while the active mode starts again, and between two modes with a dock.
- After a reload `api.passives`, `api.tech` and the search index keep what the change does not touch: only coils and transformers with a changed conductor or pin are recognised again.
- `api.layout.revision()` and `api.layout.changedSince(revision)`: does what an analysis worked out still hold after the reloads since then? `changed.nets` in the reload events. `layout:reloaded` no longer waits for the active mode.
- Point clouds stay behind metal while a `focus` with `xray` is shown; `xray: true` for the old way, and `group.userData.xray = false` for a plugin's own overlay groups.
- `tools/bench_viewer.mjs`: time of a focused recolour against a full frame.

Looking at a layout
- Text and pin labels of one name close together are drawn once with their number (`VSS × 4`), keep clear of the labels of plugins, and the selected net's come first. Shift+F fits the selection.

Export and import
- OA exports are several times faster: the dump writes every master cell once and the converter puts the hierarchy together. On a layout with 180 000 shapes the conversion went from 26 s to 5 s of CPU time and the time in Virtuoso from 33 s to 16 s.
- **After an edit, an OA export takes seconds.** The first export keeps a `virtuoso -nograph` ready; the next ones describe only the cells saved since, and hand the page a list of what changed. While it is ready, the page exports and reloads by itself after a save. It holds one Virtuoso license and ends after 10 minutes without an export: `oaSessionMinutes`, `VL3D_OA_SESSION_MINUTES`, `export_layouts.sh --session-minutes N | --no-session | --stop | --status`.
- `tools/vl3d_push.il`: send a layout from your own Virtuoso to the open viewer with a command, a key or after every save, unsaved edits included. No second license.
- `export_layouts.sh --watch` exports whenever a cell of the layout is saved; `--full` reads every cell again.
- A viewer run as root opens OA libraries: it exports with the account that owns the library directory. Virtuoso still never runs as root.
- `<layout>.delta.json` and `GET /api/layouts/delta` (`docs/LAYOUT_JSON.md`, *The changes of an export*); `exportId` in OA exports and their manifest entries; `quick` in the answer of `/api/layouts/watch`; `timing` in that of `/api/layouts/prepare`.
- A reload reads, parses and indexes only the shapes that changed. `layout:loaded` and `layout:reloaded` say which: `changed.shapes`, `changed.idMap`, `changed.runs`, `changed.parts` (`docs/EXTENSION_API.md`, *What changed in a reload*). Layouts open faster, too.
- One layer profile serves GDSII/OASIS and OA: heights and roles in `streamLayers` now reach OA layers of the same name. Layers the technology has under no such name are listed.
- `python3 tools/pdk_profile.py --check` validates profiles; exports do so before they start Virtuoso. All unknown fields are reported at once, with the allowed ones.
- Exports that need more than the selected limits raise them and say so. A layout that is cut names the missing levels and shapes and the option that brings them back.
- The start page, the cell list and the *Load* window list the layouts in the data directory. `vl3d web --data-dir DIR`; `export_layouts.sh --profile FILE`.
- Error code `VL3D-E3011` (an OA library that only root owns, or whose owner cannot read the VL3D installation).

### Changed

- Importing a file whose library, cell and view are already taken by another file adds an entry named after the file instead of replacing the other one. Importing the same unchanged file again opens the existing entry.
- `export_layouts.sh --data-dir DIR` keeps its manifest in `DIR`.
- Layout JSON from OA exports carries path fields only on shapes drawn as paths, and no device scopes for plain via cells: about 30 % smaller. Shapes and instances have no `id`; their place in the list is the number.
- *Excitation…* appears only when an analysis mode is available.
- An extension module's `deactivate()` is called when its plugin is switched off.
- A `PYTHONPATH` in a manifest's `backend.env` is put before the user's own instead of replacing it.

- A running analysis mode has more room: the explorer folds away, unrelated inspector sections close, the mode's panel comes into view, and docks remember their height. *Wide view* folds the side panels by hand.
- *Appearance* floats over the view instead of pushing it down, and the toolbar takes two rows.
- Metals count as thick relative to the process's routing metal (2.5 times, between 0.5 and 2 µm) instead of from a fixed 1 µm.
- The status line is shorter: warnings as keywords, their text in the tooltip.

### Deprecated

- `api.services.get('passives')` (one record per winding): use `api.passives`. The engine answers in the old shape for now.

### Fixed

- `VL3D_CDS_LIB` and the other `VL3D_*` settings count for the OA cell list when a Cadence environment script is configured as well.
- A found pin is in the picture in small layouts, too, and *Locate pin* finds it.
- A GDSII file whose layers nobody knows no longer opens as an empty picture: a card leads to *Layer roles* or shows all layers.
- `vl3d setup --write` stores what the command line gives and nothing it only detected. It used to store `"enableOa": false` on a computer without Cadence, which kept OA libraries closed for good; `vl3d doctor` and `vl3d web` name such a file and the command that corrects it.
- Without gdstk, reading GDSII and tracing say which package is missing and how to install it, instead of showing a log. The viewer looks for a Python that has it; ijson is no longer needed.
- One layout in the data directory that is missing, damaged or readable by others no longer keeps the viewer from starting; a missing `.gz` is no problem at all.
- An OA export with a layer profile the owner of the library cannot read names the file and the account.
- An import that ran out of memory, or whose process was killed, says so instead of failing with `VL3D-E6004` and no reason.
- Module names move out from under the labels of plugins.
- `kit.table`: while the answer to another sort, search or grouping is on its way, the rows on screen stay usable instead of ignoring clicks.
- *Technology… (edited)*: values saved earlier are visible without opening the window, which says on opening which layers they concern.
- The *Analysis* menu stays inside the window.
- `kit.table`: a click is no longer lost, or given to another row, when results arrive between press and release.
- Shapes that are only kept ready (`overlay.focus`), or left over from the last selection, are neither drawn nor looked at while nothing is selected or coloured.
- *Undo* in the Technology window works after the window was closed.
- Large point clouds and arrow fields no longer block the page while their coordinates are converted.
- `window.__VL3D_STATE.idleRender` is false from the start of a camera flight until its final frame.
- `VL3D_PDK_PROFILE`, `VL3D_RESOURCE_MODE` and the other settings the viewer was started with now also count for OA libraries opened from the browser.
- Imports no longer block the server (and with it every open page) while the result is checked.
- `vl3d web` says which check failed and why it does not start; unsafe permissions are reported with the path, the mode and the command that corrects them. A `dataDir` in the configuration is used by `vl3d web`.
- `vl3d plugins doctor` no longer calls a missing plugin folder *OK*.
- OA coordinates are exported as whole database units: no rounding of coordinates beyond a millimetre, no `4.4e-16`.
- Colour bars label both ends and place round values where they belong; on a log scale the labels used to be spread evenly.
- `api.camera.flyTo({ zUm })` now looks at that height.

## 1.2.0 (2026-12-24)

Mostly a browser-client release. Performance figures were measured with software rendering (no GPU) on synthetic
layouts from `tools/make_stress_layout.py`; they have not been verified on a machine with a GPU.

### Added

Analysis (browser)
- *Analysis: Off ▾* switcher in the view toolbar. One analysis mode is active at a time, Off is the default, and a mode that is off costs nothing.
- *Skin depth & magnetic field* mode (`docs/EM_OVERLAY.md`): finds inductors and transformers by name (editable word list, device metadata, or *Add passive from selection*), solves the DC current distribution in the windings and shows a magnetostatic estimate of the field around the coils as 3D shells, a volume or a contour slice. Per-layer table of skin depth, t/δ and R_ac/R_dc with editable conductivity; inductance and R_dc estimates; click probes.
- *Keep-out check*: modules, devices or nets inside a chosen |B| threshold around the coils, with search, locate and CSV/JSON export.
- *Excitation…* dialog and `vl3d.excitation.v1` documents (`docs/EXCITATION.md`): currents, voltages and phases per pin, net or point. Optional; without one each coil gets 1 A by default.
- Synthetic examples for all of this: `twin-coils`, `stacked-transformer`, `inductor-long-leads`, `coil-in-circuit`, `excitation-octagon`.

Finding and pointing (browser)
- Find box: fuzzy matching, `*`/`?` wildcards, `p:` `m:` `n:` `t:` `l:` `c:` prefixes, text labels, layers and master cells as results, totals with *Show more*, recent finds, live 3D preview with the arrow keys, Ctrl+Enter / `+` to add, *Select all*.
- Several selected nets get distinct colours and removable legend chips.
- Hover tooltip (layer · net · module · size); click selects the net, double click the module, Alt+click the next shape down; right-click / Shift+F10 menu.
- Off-screen arrows, top-view minimap, floating module names, pin names of the selected nets, text-label flags that start a physical trace, breadcrumb, *Only* / *Hide* module (`I`, Shift+`I`).

View tools (browser)
- Section plane (`S`, `[` `]`) at any angle with layer-coloured cut faces, placement across the selected net, and a *Section ruler*: layer thickness, z range, dielectric gaps, sheet resistance when known, conductor widths and spacings, and a two-click *Measure on the cut*. All readings are physical µm.
- Layer explode (`E`, *Layer gap*) with layer labels; selection outline; depth shading.
- Saved views per layout, view links (`?viewState=`), an *Examples* menu (`?example=<id>`) and keyboard help (`?`).
- *View options* panel: one switch, a one-line description and a cost class for every optional visual feature. A feature that is off holds no listeners, DOM or GL objects. Presets *Defaults*, *Low resource* (chosen automatically once for software rendering) and *All off*; `?viewOptions=` and `?lowResource=`.

Extensions
- Browser extension API (`docs/EXTENSION_API.md`): layout and stack readers, selection, trace and camera control, events, overlays, shape heat maps with a legend, labels, panels, analysis modes, services, excitation, storage and a proxy to the extension's own local backend. `examples/extension-hello/` shows a panel, a heat map, a lazy mode and a backend.
- Server: `--extension DIR` (also `vl3d web --extension`, `VL3D_EXTENSIONS`, config key `extensions`), `/api/extensions`, `/ext/<id>/…`, `/api/ext/<id>/…`, `/api/layouts/source`, `/api/profiles/source`, `/api/examples`. New codes `VL3D-E2024`, `VL3D-E2025`, `VL3D-E8010`, `VL3D-E8011`.

Data and import
- Layer profiles accept optional electrical data (`conductivitySPerM`, `sheetResistanceOhmSq`, `resistancePerCutOhm`, `cutSizeUm`, `dielectrics`, `substrate`, free-form `electrical` / `electricalExtras`) and `kind: "marker"`. The schema version is unchanged.
- GDSII/OASIS imports keep text labels in an optional top-level `labels` array.
- `technology.conductorStackAccuracy` and `approximateConductorLayers` judge the stack on the conductor layers only.

Native client and embedding
- Embeddable 3D preview for other Tk programs (`native/embed.py`, `docs/EMBEDDING.md`, `examples/embed_preview.py`); `compile_scene()` compiles an in-memory layout; `embed.prepare_runtime()` / `available()` handle Pythons that bundle their own libX11.
- *Studio (flat, bright)* render style, matching the browser client.

Tools
- `tools/bench_viewer.mjs` (`npm run bench:viewer`), `tools/bench_native.py` and `tools/make_stress_layout.py` for reproducible measurements.

### Changed
- **Generic layer names.** The generic fallback no longer recognises one process-flavoured abbreviation of the resistor-protection mask; the neutral name `RES_BLOCK` replaces it. A layer that used the old name is still hidden and not routed, but is reported as `unknown` instead of `auxiliary`. Declare your process's own names in your layer profile (`docs/LAYER_PROFILES.md`, *Migrating from 1.1*).
- `public/src/viewer-next.js` is split into modules under `public/src/viewer/` (`docs/ARCHITECTURE.md`). The entry file name, URL parameters and existing control ids are unchanged.
- The *Approximate PDK stack* notice names the approximate conductor layers and no longer reacts to unmapped hidden layers. Layers whose `zBottomUm`/`zTopUm` come from a layer map are no longer marked approximate.
- Physical tracing of a layout served by the local server sends only its key, so large layouts no longer fail with "too large for browser tracing". A server file that no longer matches the displayed layout fails with `VL3D-E7003`. Files opened in the browser are still sent inline (64 MiB limit).
- The *Via LOD* label reads *Exact vias (physical trace)* in the physical trace mode, where connector merging does not apply.
- Embedded previews and the Studio palette repeat metal colours every six layers instead of falling back to grey above M6.
- Native GL view: `load_layout(..., fit=False)` keeps the camera; `set_pin_scope()` shows pins independently of the module selection; compact pin labels for previews.

### Performance (browser, software rendering)
- Polygons and paths are merged per layer: a 123,000-shape layout goes from 2,752 to 34 draw calls. CPU time per still frame drops from 34 to 2 ms, per motion frame from 9.6 to 0.9 ms, and selecting a module from 51 to 7 ms.
- *Software-rendering geometry* (`lod.screen-size`, automatic without a GPU) draws boxes as merged tiles with camera-facing faces only: still frames of the same layout take 59–70 % less time (for example 4.6 s to 1.9 s zoomed out). It uses more draw calls (34 to 86) and GPU buffer memory (14 to 25 MB). Edge lines can differ slightly.
- Layout files are read, unpacked and parsed in a worker and the scene is prepared in slices, so the page keeps responding and *Cancel* keeps the current layout. The total load time is about the same as before.
- Selection, trace and highlight changes recolour only the affected shapes; picking uses a grid index.

### Fixed
- GPU buffers of instanced shapes are released when a layout is replaced.
- Outline brightness follows a theme change immediately.
- Selecting a net with a very large number of shapes no longer risks a call-stack error.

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
