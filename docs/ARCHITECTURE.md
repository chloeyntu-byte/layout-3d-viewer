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
| `section.js`, `pointing.js`, `explode.js`, `bookmarks.js` | Cores of the section plane, pointing (hover/click/menu), explode, saved views |
| `panels/*.js` | Layer, hierarchy, net and inspector panels; the generated View options panel; the *Passives* section; the *Technology* window (imported when first opened); both are built with `src/kit/` |
| `load-ui.js`, `loader.js`, `examples.js`, `find.js` | Load dialog and library sessions; loading pipeline; examples and key help; find box |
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
| `src/tech-model.js` | Pure: the merged technology table, edits, generic defaults |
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
