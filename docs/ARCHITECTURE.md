# Browser viewer architecture

`public/index.html` loads one ES module, `public/src/viewer-next.js`. It only imports the viewer
modules under `public/src/viewer/`, wires the late-bound `app` table and runs `main()`. Everything
else lives in small modules with explicit imports and exports.

## Rules

* **Layered imports, no cycles.** A module imports only from modules below it (list below, top to
  bottom). The few calls that go *up* (for example colours → inspector refresh) go through the
  `app` table in `viewer/state.js`, filled once by the entry before `main()`. They are still direct
  function calls (a property load), never events.
* **Shared state is one object.** `S` in `viewer/state.js` holds every top-level variable that more
  than one module reads or writes (current layout, selection sets, batches, timers…). Its fields are
  created up front, so the object keeps one shape. Module-private state stays a module `let`.
* **Hot paths stay direct.** Per-frame work, recolouring, picking and load slices call imported
  functions directly. Optional features add work only through the hook lists of the option registry
  while they are on.
* URLs that used to be relative to `viewer-next.js` (`../data/…`, `../../api/…`, the worker) are
  resolved against `SRC_URL` (= `public/src/`, exported by `viewer/dom.js`).
* `// extension-host hook` comments mark every call into `extension-host.js`; the bridge object is
  built in `viewer/host-bridge.js` (keep member names stable).

## Modules (low to high)

| Module | Responsibility |
|---|---|
| `boot.js` | Startup failure reporting for the fallback page (evaluated first) |
| `state.js` | `S` (shared state) and `app` (late-bound functions) |
| `dom.js` | Element references, URL parameters, `SRC_URL` |
| `util.js` | Numbers, coded errors, HTML escaping, bounds |
| `option-registry.js` | (leaf, no imports) View options: registry, `on` flags, scene/overlay/prepare hooks, key table, presets, persistence |
| `theme.js` | Layer palettes, render styles, themes (data and lookups) |
| `renderer.js` / `scene-graph.js` | WebGL 2 renderer; scene, camera, root groups, lights, scratch objects |
| `layers.js` | Layer metadata: names, semantics, stack order, heights, world coordinates (node-testable) |
| `controls.js` / `motion.js` | Orbit/pan/zoom controller and navigation presets; motion preview ("fast mode") |
| `overlays-2d.js` | Scale bar and attitude gizmo |
| `shader-state.js`, `materials.js` | Uniforms/planes shared with the surface shader patch; materials and disposal |
| `colors.js` | Emphasis masks, per-shape transparency, typed-array colour slots, dirty-range uploads, `updateAllColors()` |
| `render-loop.js` | On-demand rendering, pixel ratio, viewport size, the frame callback |
| `scene-build.js` | Records and batches: build plans, sliced preparation, commit, via LOD, layer transforms |
| `picking.js`, `camera.js`, `pins.js` | Grid picking; framing, flights, presets; pin records and markers |
| `selection.js`, `public-state.js` | Nets, instances, physical trace, net groups, find preview; `window.__VL3D_STATE` |
| `labels.js`, `isolation.js`, `screen-overlays.js` | Text labels; layer solo / module isolation; the screen label layer |
| `base-cache-state.js`, `focus-layer.js` | Cached still frame: its rules (a leaf, node-testable) and the meshes of the focused shapes |
| `section.js`, `pointing.js`, `explode.js`, `bookmarks.js` | Cores of the section plane, pointing (hover/click/menu), explode, saved views |
| `panels/*.js` | Layer, hierarchy, net and inspector panels; the generated View options panel; the *Passives* section; the *Technology* window (imported when first opened); both are built with `src/kit/` |
| `hidden-guide.js` | The card over an empty picture: unknown layers, no shapes |
| `load-task.js` | The row in the task area for the layout being opened or reloaded: stages of the exporter, the importer, the reader and the scene builder |
| `load-ui.js`, `loader.js`, `examples.js`, `find.js` | Load dialog and library sessions; loading pipeline; examples and key help; find box |
| `reload-state.js`, `reload.js` | Reload when the file changes: its rules (a leaf, node-testable); looking, reading, keeping the view |
| `ux-reset.js`, `appearance.js`, `events.js` | Per-layout reset; theme/palette/style; toolbar, keyboard and pointer bindings |
| `options/*.js` | One module per view option (below) |
| `host-bridge.js` | The `attachViewer({...})` bridge to `extension-host.js` |

## Extension host and plugins

| Module (`public/src/`) | Responsibility |
|---|---|
| `extension-host.js` | The API objects, overlays, modes, services; loads and unloads extensions as the server's list says |
| `extension-primitives.js` | GL objects behind `overlay.points` / `overlay.arrows`, combination of `overlay.shapeOpacity` layers |
| `extension-modes-ui.js` | Analysis switcher, docks, excitation dialog |
| `extension-plugins-ui.js` | The plugin manager dialog; imported when it is opened |
| `kit/*.js`, `public/kit.css` | `api.ui.kit`; no imports from the viewer, so a plugin's own page can use it |

On the server `tools/extensions.mjs` mounts directories, serves their files, starts backends (one per shared service)
and proxies to them; `tools/plugins.mjs` finds plugin directories, stores which plugins are off and implements `vl3d plugins`.
## Engine services

`api.passives` and `api.tech` ([EXTENSION_API.md](EXTENSION_API.md#passives)) are created by `extension-host.js` and
belong to the engine, not to an extension. They import nothing from the viewer: the host passes the few
readers they need, so they run under node.

| Module | Responsibility |
|---|---|
| `src/passives-geometry.js` | Pure: touching conductors, the path along a conductor, its two ends, packing for the worker |
| `src/passives-model.js` | Pure: name rules, modules, splitting a module into windings and shields |
| `src/passives-worker.js` | Worker around the model; started on demand, stopped when idle |
| `viewer/passives.js` | The service: caching per layout, shared jobs, the user's list and words |
| `src/task-model.js`, `src/task-area.js` | What is running: shares, stages and the time left (pure); the rows in the lower right. A leaf that every module may import |
| `src/tech-model.js` | Pure: the merged technology table, edits, generic defaults, layer profiles in and out |
| `src/tech-stack.js` | Pure: roles, heights and gaps after edits, dielectrics, completeness per plugin |
| `viewer/tech.js` | The service: caching, persistence per technology, the panel on demand |

Both are inert before their first call and drop their caches when the layout is cleared.

## View options

Every optional visual or interaction feature is one module in `viewer/options/` that calls
`defineOption({ id, title, group, description, default, cost, enable(ctx), disable(), apply?(value) })`.
`cost` is `free` (nothing until used), `light` (small cost on interaction) or `frame` (work on still
frames while active). Rules for a feature module:

* `enable()` creates what the feature needs: listeners (bind them with an `AbortController` signal),
  DOM, GL objects, and its entries in `preHooks` / `sceneHooks` / `overlayHooks` / `prepareHooks` / the key table.
* `disable()` releases all of it. When off, the feature holds no listeners, timers, DOM or GL objects
  and adds nothing to a frame. Core code that has to branch on a feature reads `on.<id>`.
* Existing controls keep their DOM ids: `control: '<id>'` mirrors the option both ways, and the View
  options panel moves the control into the option's row.

Values persist per browser (`vl3d.viewOptions.v1`; older per-feature keys are still read and written).
Presets: *Defaults*, *Low resource* (recommended for software rendering; chosen automatically on the
first visit of a software-rendered browser unless an option was changed, not under automation) and
*All off*. URL: `?viewOptions=off,minimap=1` (not persisted), `?lowResource=1|0`. Automation:
`window.__VL3D_VIEW_OPTIONS` (`list/get/set/subscribe/presets/applyPreset`, plus `active()` and
`hooks()`); extensions reach the same object through the bridge's `viewOptions`.

### Software-rendering geometry (`options/screen-lod.js`)

Rectangular shapes, vias and contacts are `InstancedMesh` batches. Without a GPU the browser rasterises
in software (SwiftShader), which sets up one internal draw per *instance*: that, not shading or the
number of triangles, dominates a still frame. `lod.screen-size` (auto = only when the renderer is a
software one) draws each batch through merged meshes of ~4 000 boxes instead, picks per tile only the
faces that can face the camera, skips tiles outside the view, and leaves out sides that would be under
a pixel high (optionally also those of vias narrower than `lod.via-size` px, default off). The merged meshes are children of
the original objects, whose own drawing is disabled through their `layers` mask, so every feature that
shows, hides or transforms a batch keeps working on the originals. Records, picking, colours and
`userData` are unchanged.

Adding an option: create `viewer/options/<name>.js`, import it from `viewer/options/index.js` (the
order there is the panel order), and make the core feature start from nothing in `enable()`.

## How a frame is drawn

```
requestRender(scope)          scope: 'overlay' | 'colors' | { boxes } | none (= anything may have changed)
      |
  renderFrame ---- moving? --------------> motion preview   draft outlines of the top layers, 1x pixels
      |
      | still
      v
  mainPass.run  (options/base-cache.js; absent while the option is off)
      |
      |-- direct --> preHooks -> colour upload -> whole scene -> sceneHooks          the full frame
      |
      |-- base ----> layout in its plain colours --> colour + depth target           about one full frame,
      |                                                      |                        leaves the target behind
      |-- part ----> the same, only in the rectangles where    --->|
      |              shapes came or went (after a reload)     |
      '-- cached --------------------------------------------+
                                                             v
                 target -> canvas (colour and depth), faded there around a selection or a heat map;
                 then the overlay pass on top, depth-tested: styled shapes (selected, previewed,
                 coloured), pin markers, section plane, extension overlay groups; then the sceneHooks
```

### Colours and fading

The colour buffers hold the plain colour of every record except the *styled* ones: selected, previewed or
coloured by an extension (`S.styledRecords`, bit 6 of `vl3dFlag`). Everything else is faded by the shaders
(`fadeUniforms`, `updateFade()` in `colors.js`): around a selection, per layer, and around a heat map with
`dimOthers`. Another selection therefore rewrites the records that are or were styled, nothing else.

### Cached still frame (`render.base-cache`)

Without a GPU a full still frame of a large layout takes from a second up. While the camera rests, most of it
does not change: another net is selected, a heat map gets new values, a slider filters a point cloud. The option
(auto = only with a software renderer) draws the layout once in its plain colours and then only what is new.

* **Styled shapes** are drawn over the stored picture by `focus-layer.js`, from copies of their geometry; the
  colour arrays of the batches stay the only source of truth. As the camera stands still, the index buffers
  hold only faces towards it and inside the view. One flat pass per new selection (`inspectFocus`) finds the
  records without an uncovered pixel, which are left out as well, and gives the mask of the selection outline.
  `api.overlay.focus()` keeps meshes ready for shapes that are coloured in turns.
* **Fading** happens while the target is copied to the canvas. A second colour attachment says for each pixel how
  brightly its surface is lit, how much of it is outline and how far a selection fades it (`SHADE_OUT` in
  `materials.js`), so the copy can mix in the target colour as the shaders would have lit it. Only the tone
  mapping makes a small difference.
* **In front.** With `focus({ xray })` or *Selection in front* the stored depth is left out: the copy writes
  the far plane, so the overlay pass covers the layout and only its own parts hide each other. Overlay groups with
  `userData.xray = false` (point clouds by default) are drawn before that, against the stored depth.
* **Same bytes.** Without fading, the target gives what the canvas would show: it has the canvas's sample count
  and is flagged like an XR target, for which three.js uses the canvas's tone mapping and colour space.
* **Parts of it.** After a reload `requestRender({ boxes })` names the world boxes in which shapes came or went.
  `pictureParts()` makes small rectangles of them (a long wire is taken in pieces). They are cleared and marked in the
  stencil buffer of the target, and one pass draws what reaches into them (`S.drawParts`). The result is that of a new base, to one step of 255.
* **When the target is reused.** Every caller of `requestRender()` that does not state a scope invalidates it.
  With a scope, camera, drawing-buffer size and `S.plainColorSerial` must match.

| State | Cached? |
|---|---|
| Selection, find preview, heat map, `dimOthers`, overlay groups, labels, legends, pins | yes |
| Selection outline, software-rendering geometry, supersampling, section plane and cap, `shapeOpacity` in effect | yes |
| Camera, layer visibility, theme, style, palette, Z scale, layer gap, edges, quality, viewport size, via LOD, module isolation, a change of `shapeOpacity` | a new base with the next still frame |
| Opacity below 1, X-ray | overlay groups with only `transparent` materials: yes; selecting and colouring: full frames |
| Section ghost, wireframe, instance boxes, a scene hook without `cached` | full frames |
| More than half of all records styled | full frames |
| Moving, layout being swapped | motion preview / full frames |

Compared with a full frame, pixels differ along outlines (the stored depth has one sample per pixel) and
slightly where shapes are faded. Where a styled and an unstyled shape of one layer overlap in the same plane, the
styled one is on top. `window.__VL3D_PERF.frame` tells how the last frame was drawn and why.

A module that adds a pass to `sceneHooks` may pass a `cached` function to `addHook()` that repeats its
result without drawing the layout; otherwise every frame is a full one while the hook is registered. Code that changes how the layout looks, other than
through `updateAllColors()`, must call `requestRender()` without a scope.

## Reload when the file changes

`viewer/reload.js` asks `GET /api/layouts/watch?key=` every half second while the page is visible (0.1 s while a
change settles). The server only looks at size, time and inode of the files behind the layout
(`tools/layout_watch.mjs`), so nothing runs when no viewer asks. New data is read and compared beside
the running scene. A layout that differs in a few shapes is then taken over in place by `updateLayout()`
(`viewer/layout-update.js`); any other goes through `activateLayout()`, which builds the scene anew off to the side,
swaps it in and restores view and selection before the first new frame.

```
file changed -> layout-worker.js     bytes, scanLayout(): place and 64-bit print of every shape and part
                    |                alignShapes(prints of the reading on screen, new prints) -> idMap, added, removed
                    v                parse and send only the added shapes and the parts that differ
                    |                (an OA export writes this pairing down itself; then the layout file is not read)
             loader.js               new raw layout = former shapes by reference + added ones  (layoutDeltas)
                    |
                    v                in place, one short step on the page
             layout-update.js        the former shape objects under their new numbers
             model.js                buildLayoutIndexSteps(data, former): only touched nets and scopes are listed again
             scene-patch.js          only the batches with a shape that came or went are packed again
             base-cache.js           only those rectangles of the stored picture are drawn again
                    |
                    v
             extension-host.js       'layout:loaded' { changed }, 'layout:reloaded' { changed }; then the active mode starts
                                     again, for which nothing above waits
```

The first reading of a layout uses the same scan: the worker parses and sends the shapes in pieces and keeps no
copy, and the page stores the prints (`printsOf`, 8 bytes per shape) for the next reading. The worker stays for that
reading, too: with its code compiled the scan takes a fraction of the time.

What `scene-patch.js` keeps and what it makes again:

| Kept as it is | Made again |
|---|---|
| records, GPU buffers, merged tiles and pick grid of every batch without a change | batches (one layer, at most 65 536 boxes) with a changed shape: matrices, colours, tiles, pick grid; their materials go on |
| vertices of the unchanged polygons (copied into the new batch) | prisms of new polygons |
| merged vias without a changed member | merged vias that lost or gained one |
| camera, section, layer visibility, selection, hierarchy panel | layer counts, net list, statistics |

A new shape joins the batch whose tile it lies in. The middle of the scene stays where it was when the layout was
opened, so nothing moves when the layout grows a little on one side. `updateReason()` (`viewer/reload-state.js`) lists
what goes the long way: more than a fifth of all shapes (and 4000) changed, heights or roles of layers differ, a layer
more or less, another cell, or the middle of the layout moved by more than 5 %. The same way is taken when something in
the short one fails. `window.__VL3D_PERF.load` has the times; `rebuilt` there says why a reload took the long way.

`tests/backend/test_reload_in_place_browser.mjs` compares every kind of edit with a scene built from the same file,
record by record, and the picture with a full redraw.

## Export and import

```
Virtuoso  tools/oa_dump.il              the masters asked for, once each, in database units (TSV v5)
              |                         driven by tools/oa_session.py, or in your own Virtuoso by tools/vl3d_push.il
Python    tools/oa_session.py           a process that keeps Virtuoso and the masters; which cells were saved since?
              |                         tools/layout_assembly.py: Design (masters) -> Assembly (JSON text in pieces)
              |                         tools/convert_layout_tsv.py: reads dumps, layers, limits, manifest
data dir  <LIB>@<CELL>@<VIEW>.json(.gz) + .delta.json + manifest.json
              |
server    tools/server.mjs              imports of GDSII/OASIS/JSON files; tools/layout_stage.mjs checks and copies
                                        results on a thread, so requests are answered meanwhile
```

A drawing (one master in one orientation) is worked out once; an occurrence adds its offset, path and numbers to the
prepared JSON text. Three things are kept from one export to the next, each found by the identity of the objects it was
made from and never by comparing geometry: the occurrences under a master (`Subtree`), the text of one occurrence
(`Piece`), and some pieces with their deflated bytes (`Block`; the gzip file is joined from them). The pieces that are not
the same are the change: `Assembly.changes()` gives `runs`, `added` and `removed`.

After an edit, with Virtuoso ready:

```
oa_session.py   times of the OA files -> vl3dExport(?roots edited ?known all others) -> Design.merge -> Assembly
                writes .delta.json, then .json and .json.gz, then the manifest
server          copies them into the data directory (tools/layout_stage.mjs `copy`); GET /api/layouts/delta
layout-worker   applies the list of changes to its prints; the layout itself is not read
page            idMap, added, removed -> `changed`, the same object as after a comparison of the whole file
```

What the scene needs for an update in place is `layoutDeltas.get(data)` in `viewer/loader.js`; it does not depend on where
the changes came from. `data.shapes[to + i]` is the very object `former.shapes[from + i]` for every run.
The server names its own process with every request. The export process looks once a second whether that one still runs and
ends with it, Virtuoso and its log lock included, so no signal or goodbye has to arrive.
For a push it is the Virtuoso above it and the servers that have a note in the data directory (`.viewer-<pid>`).
Layouts written for a server lie in the state directory (`oa-stage/`) and are removed when the process ends.
A layout is always exported through a library session: the one of the page or, for a page opened by its address,
one made from the request it was last exported with (`sessionForLayout()` in `tools/server.mjs`).
The process answers one user (peer credentials of a Unix socket in a private directory) and runs nothing but
`oa_dump.il`. A server run as root starts it as the owner of the library directory; only regular files of that account
are copied, and nothing is executed or written as root on the way.

`plan_limits()` knows the size of every hierarchy level beforehand: limits leave out whole
levels, are raised for layouts that need it, and `exportStatus.message` says what is missing.
A manifest entry is identified by library, cell and view, plus `variant` when a second file with the same three was
imported (`entryKey()` in `tools/layout_catalog.mjs` and `viewer/load-ui.js`).
