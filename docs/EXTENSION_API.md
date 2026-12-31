# Extension API (browser client)

Analysis tools can drive the 3D view without touching the viewer source: read the loaded layout
and layer stack, colour shapes by a value, add 3D objects and screen labels, add panels and
buttons, and talk to their own local backend through the VL3D server. The same object serves three
kinds of caller:

* **built-in extensions** in `public/src/extensions/`, loaded after the viewer boots;
* **mounted extensions** in their own directory, served by the local server (`vl3d web --extension DIR`), and
  **plugins**, the same thing installed in a plugin directory with a switch in the viewer ([PLUGINS.md](PLUGINS.md));
* **automation**: the API is also `window.VL3D` (scripts, Playwright, an embedding page).

API version: **1** (`api.version`). Additions keep the version; a breaking change would raise it.

- [Minimal extension](#minimal-extension)
- [Extension module and manifest](#extension-module-and-manifest)
- [Mounting and server routes](#mounting-and-server-routes)
- [API reference](#api-reference)
- [UI kit](#ui-kit)
- [Plugins](#plugins)
- [Modes](#modes)
- [Services](#services)
- [Passives](#passives)
- [Technology](#technology)
- [Excitation](#excitation)
- [Deep links](#deep-links)
- [Coordinates](#coordinates)
- [Performance notes](#performance-notes)
- [Electrical technology data](#electrical-technology-data)
- [Behaviour notes](#behaviour-notes)
- [Viewer integration](#viewer-integration)

## Minimal extension

`my-ext/vl3d-extension.json`:

```json
{ "id": "my-ext", "name": "My extension", "version": "0.1.0", "apiVersion": 1, "entry": "web/plugin.js" }
```

`my-ext/web/plugin.js` (colours the selected net by shape area and labels its first shape):

```js
export function activate(api) {
  const body = api.ui.panel({ id: 'main', title: 'My extension' });
  body.textContent = 'Select a net.';
  api.on('selection:changed', ({ selection }) => {
    const shapes = selection.netKeys.flatMap((netKey) => api.layout.shapes({ netKey }));
    if (!shapes.length) {
      api.overlay.clearShapes('area');
      api.overlay.remove('first');
      return;
    }
    const area = (shape) => (shape.bbox.max[0] - shape.bbox.min[0]) * (shape.bbox.max[1] - shape.bbox.min[1]);
    api.overlay.shapeScalars('area',
      { indices: shapes.map((shape) => shape.index), values: shapes.map(area) },
      { colormap: 'viridis', dimOthers: true, legend: { title: 'Bounding-box area', unit: 'um²' } });
    const first = shapes[0];
    const layer = api.stack.layers().find((entry) => entry.name === first.layer);
    api.overlay.label('first', {
      at: { x: first.bbox.max[0], y: first.bbox.max[1], zUm: layer?.zTopUm ?? 0 },
      text: `${shapes.length} shapes`, kind: 'value',
    });
    body.textContent = `${selection.netKeys.length} net(s), ${shapes.length} shapes`;
  });
}
```

Run it with `./bin/vl3d web --extension ./my-ext`. A fuller example with a backend is in
[`examples/extension-hello/`](../examples/extension-hello): a panel, an area heat map with a
legend for the selected net or physical trace, a pin label (button and selection action), and a
small standard-library Python echo backend called through the proxy.

## Extension module and manifest

An extension is an ES module:

```js
export const id = 'my-ext';             // optional when the manifest or built-in list gives it
export async function activate(api) {}  // required; may be async; its return value is the extension's handle
export const handle = {};               // optional alternative to returning a handle from activate()
export function deactivate() {}         // optional; called when the user switches the plugin off
```

Other code reaches the handle with `window.VL3D.extensions.get('my-ext')`.

`api` is scoped to the extension id: overlays, panels, storage keys and backend calls are
namespaced by it. Import three.js only through `api.THREE`; a second copy of three.js does not
share classes with the viewer.

A failing import or `activate` never stops the viewer: the error goes to the console, a toast
reports `VL3D-E8011`, and everything the extension registered is removed. If a layout is already
loaded when an extension activates, the host replays `layout:loaded` to that extension only.

The engine ships no **built-in** extension. A build that wants one lists it in `public/src/extensions/index.js`:

```js
export const builtinExtensions = [ './my-view/plugin.js', { id: 'x', url: './x/plugin.js' } ];
```

**Mounted** extensions are directories with `vl3d-extension.json`:

| Field | Meaning |
|---|---|
| `id` | 1–64 characters `[A-Za-z0-9._-]`, starting with a letter or digit; unique across mounts |
| `name`, `version`, `description` | display strings |
| `apiVersion` | `1` (omitted = 1; a newer value is rejected) |
| `entry` | module path inside the directory, default `web/plugin.js` (`.js`/`.mjs`) |
| `backend` | optional, one of the two forms below |

```json
"backend": { "url": "http://127.0.0.1:5188", "healthPath": "/health" }
"backend": { "command": ["{python}", "-m", "pkg.serve", "--port", "{port}"], "cwd": "{extensionDir}", "healthPath": "/health", "env": { "PKG_HOME": "{extensionDir}/data" } }
```

Placeholders in `command`, `env` values and `cwd`:

| Placeholder | Value |
|---|---|
| `{port}` | the free loopback port chosen for this start (`command`, `env`) |
| `{python}` | the Python of the plugins: `VL3D_PLUGIN_PYTHON`, `tools.pluginPython` of the configuration (`vl3d setup --python FILE --write`), `VL3D_PYTHON`, the native Python (`native.nativePython`), `tools.python`, `python3` (`command`, `env`) |
| `{extensionDir}` | absolute path of the extension directory (`command`, `env`; `cwd` may start with it and must stay inside the directory) |

* `url` must be `http://` on `127.0.0.1`, `localhost` or `[::1]`.
* `command` is started lazily on the first proxied request, in its own process group, with
  `{port}` replaced by a free loopback port. It must listen on `127.0.0.1:{port}`. The server
  waits up to 30 s for `healthPath` to answer 2xx (or, without `healthPath`, for the port to
  accept a connection), restarts it on the next request after it exits, and stops it when the
  server stops. `cwd` must stay inside the extension directory. The process gets the server's
  environment plus `env`, `VL3D_EXTENSION_ID`, `VL3D_EXTENSION_PORT` and `VL3D_SERVER_URL`.
* Commands come only from manifests in directories the user mounted or installed plugins in; nothing is
  run before a request needs it.
* `"service": "<id>"` shares one process between plugins; paths, `cwd` and the health check differ slightly, see
  [PLUGINS.md](PLUGINS.md#shared-backend-service).

Analysis-mode fields (optional; unknown fields are ignored):

| Field | Meaning |
|---|---|
| `activation` | `"startup"` (default): import the entry at boot and call `activate(api)`. `"lazy"`: import it only on the first activation of one of its `modes` or the first `api.services.get()` of something it `provides`; until then none of its code runs |
| `modes` | `[{ id, title, shortLabel?, description?, order?, requires?: { layout?, backend? } }]`, listed in the *Analysis* switcher without loading the extension. `id` is `[a-z0-9-]`, unique across all extensions (a duplicate is rejected with `VL3D-E2024`). The module registers the implementation with `api.modes.register({ id, activate, deactivate })` when it is loaded |
| `examples` | layouts for the *Examples* menu, see [PLUGINS.md](PLUGINS.md#examples) |
| `technology` | technology data the results follow, see [PLUGINS.md](PLUGINS.md#manifest) |
| `provides` | service names (`[A-Za-z0-9._-]`) the extension provides with `api.services.provide()` |
| `settings` | `true` when the module registers a settings page (`api.ui.settings()`) |

A lazy manifest must declare at least one mode or service. Built-in entries in
`public/src/extensions/index.js` take the same fields (`{ id, url, activation, modes, provides }`).
[`examples/extension-hello/lazy-mode/`](../examples/extension-hello/lazy-mode) is a complete lazy
extension: one mode with a dock table, one service.

## Mounting and server routes

Mount with any of (in this priority order; duplicates are dropped, the first id wins):

1. `vl3d web --extension DIR` / `node tools/server.mjs --extension DIR` (repeatable);
2. `VL3D_EXTENSIONS=DIR1:DIR2` (the platform path-list separator);
3. `"extensions": ["DIR", ...]` in the configuration file (relative paths resolve against the
   project root).

An invalid mount (missing directory or manifest, bad JSON, path escape, unsupported apiVersion,
duplicate id) is skipped with `VL3D-E2024`; the viewer and the other extensions keep working,
and the browser shows a toast for each rejected mount.

New routes (all loopback-only and same-origin, like the rest of the local API):

| Route | Result |
|---|---|
| `GET /api/extensions` | `{ apiVersion: 1, extensions: [{ id, name, version, apiVersion, entry: "/ext/<id>/<entry>", hasBackend, activation, modes, provides, enabled, plugin, settings, backend }], rejected: [{ code, message, source }] }` |
| `GET /ext/<id>/<file>` | a file inside the extension directory; `..`, dot-files and symlinks that leave the directory are refused (403); JS is `text/javascript` |
| `POST /api/user-data`, `PUT /api/user-data` | read `{ entries: [{ kind, key }] }` and write `{ kind, key, value }` the user's technology edits (`kind: "tech"`) and marked passives (`"passives"`); `value: null` removes. Used by the engine, not meant for extensions |
| `/api/plugins`, `/api/services/<service>/<rest>` | plugin manager and shared services, see [PLUGINS.md](PLUGINS.md#server-routes) |
| `ANY /api/ext/<id>/<rest>` | reverse proxy to the backend: method, path, query, JSON and binary bodies (up to 256 MiB), status and headers. `Authorization`, `Cookie`, `Origin` and `Referer` are not forwarded; `X-Forwarded-Prefix: /api/ext/<id>` and `X-VL3D-Extension: <id>` are added. Backend down or not starting: 502/504 with `VL3D-E8010` |
| `GET /api/profiles/source?id=<profileId>` | `{ id, path }` of the layer profile file with that id among the profiles the server uses, or 404 `VL3D-E5008` |
| `GET /api/layouts/source?key=<layoutKey>` | `{ key, path }`: absolute path of the JSON file the server serves for that key (manifest entries and the public example), or 404 `VL3D-E8006` |

The static demo deployment has no `/api/extensions`; the viewer then loads built-ins only.

## API reference

All coordinates are layout micrometres `(x, y)` plus a physical height `zUm`, unless a member
says *world*. See [Coordinates](#coordinates). Every method returns `null` / `[]` while no layout
is loaded. API objects are frozen; event handlers run inside `try/catch`.

### Identity and lifecycle

| Member | Notes |
|---|---|
| `api.version` | `1` |
| `api.id` | extension id; `''` for `window.VL3D` |
| `api.THREE` | the viewer's three.js module (r179) |
| `api.ready` | promise: resolves after the viewer's startup (including a layout requested in the URL) and after every extension has activated or failed. `window.VL3D` exists as soon as the viewer module loads |
| `api.on(type, handler)` | returns `unsubscribe()`; unknown types throw |
| `api.requestRender()` | the viewer renders on demand; call after changing your own 3D objects |

### Events

| Type | Payload | When |
|---|---|---|
| `layout:loaded` | `{ info, changed }` | after a layout is built (see `layout.info()`). `changed` is `null` when a layout was opened, and says [what changed](#what-changed-in-a-reload) when the file of the opened one was read again (1.3.0) |
| `layout:reloaded` | `{ info, changed }` | the file of the opened layout changed and its new content is on screen, with camera, layers, selection and section as before. Follows `layout:cleared` and `layout:loaded` at once: the viewer waits for no plugin, and an active mode is activated again right after it. The same [`changed`](#what-changed-in-a-reload). Added in 1.3.0 |
| `layout:cleared` | `{}` | before the next layout replaces the current one; per-layout overlays are already gone |
| `selection:changed` | `{ selection }` | nets, modules, pin or physical-trace result changed (same object as `selection.get()`) |
| `pick` | `{ shapeIndex, layer, netKey, hierPath, point:{x,y,zUm}, button, shiftKey, altKey, ctrlKey, pin, clientX, clientY, pickMs }` | click without drag on the canvas (left or right button). Hit fields are `null` on empty space; `pin` is set when the click selected a pin marker; `clientX/clientY` are the pointer position (pass them to `camera.ray()` to hit your own 3D objects) |
| `hover` | same as `pick` (`button: null`, `pin: null`), or `null` | the pointer moves over geometry (at most 30 per second, latest position wins); `null` once when it leaves geometry or the canvas, or when the motion preview starts. Not emitted while dragging or during camera flights. The canvas `pointermove` listener exists only while somebody subscribes, so the event costs nothing otherwise; each update is one grid-indexed pick (well under a millisecond) |
| `layers:changed` | `{}` | layer visibility or the Wires switch changed (coalesced per task) |
| `view:changed` | `{ zScale, style, theme }` | Z scale (also during slider preview), render style or theme changed; re-place your 3D objects. `zScale` is world units per µm (the `×` value shown next to the slider) |
| `camera:changed` | `{}` | camera moved; at most every 100 ms plus a trailing call |
| `camera:motion` | `{ moving }` | the fast motion preview (orbit, pan, zoom, flight, Z-scale drag, auto-rotate) started (`true`) or ended (`false`); once per transition |
| `mode:changed` | `{ id, previous }` | the active analysis mode changed (`id: null` = Off) |
| `excitation:changed` | `{ source }` | the excitation document was set (`source` of the document) or cleared (`null`) |
| `plugins:changed` | `{ plugins }` | a plugin was switched, found or lost, or a backend state seen by the page changed (`plugins.list()`) |
| `tasks:changed` | `{ tasks, running }` | a [task](#tasks) started, advanced or ended |
| `passives:changed` | `{ reason, layout }` | the user's list (`reason: 'user'` or `'import'`) or the word table (`'patterns'`) of `api.passives` changed; call `list()` again. Not sent when a layout is loaded or reloaded: use `layout:loaded` |
| `tech:changed` | `{ technologyId, source }` | a technology value was edited (`source: 'user'`), imported (`'import'`) or reset (`'reset'`). Not sent when a layout loads: use `layout:loaded` |

### `api.layout`

| Member | Returns |
|---|---|
| `info()` | `{ key, library, cell, view, source, units:'um', bounds:{minX,minY,maxX,maxY}, shapeCount }`. `key` is `library/cell/view` for server layouts, `local/<file>` for files opened in the browser, `example/physical-trace` for the bundled example |
| `data()` | the raw schema-v2 layout object as loaded (do not modify) |
| `viewData()` | the viewer's normalised copy (layer names upper-cased, stack completed, `shapeIndex`/`netKey` on shapes). Same shape order as `data()` |
| `index()` | the `public/src/model.js` index (`pins`, `pinsByPath`, `shapesByNet`, `instancesByPath`, `connectionsByOccurrence`, `netRows`, …) |
| `nets()` | `[{ key, name, scope, shapeCount }]`, largest first |
| `pins(filter?)` | `[{ name, netKey, hierPath, layer, bbox:{min,max}, figureIndex }]`; filter by `netKey`, `hierPath`, `name` |
| `shapes(query)` | `[{ index, layer, net, netKey, hierPath, type, bbox:{min:[x,y],max:[x,y]}, footprints:[[[x,y],…],…], holes? }]`. Query by `netKey`, `layer`, `hierPath`, `indices`, `bbox` (intersecting), combined with AND. `hierPath` includes the whole subtree (`A/B` matches `A/B` and `A/B/...`); add `hierPathExact: true` for that occurrence only. `index` is the stable shape id everywhere in the API; paths are expanded to polygons |
| `instances(filter?)` | `[{ hierPath, name, masterCell, masterLibrary, bbox, depth }]` from the layout index. `filter.hierPath` selects that occurrence and its subtree (`hierPathExact: true` for the occurrence only); `filter.master` matches the master cell or `library/cell` |
| `labels(filter?)` | text labels of stream imports (`labels` in the layout JSON, see [LAYOUT_JSON.md](LAYOUT_JSON.md#optional-text-labels)): `[{ text, layer, x, y, hierPath, mapped, … }]`, `[]` when the layout has none. `filter.layer` (case-insensitive name, or `"<layer>/<datatype>"` for unmapped ones), `filter.text` (exact string or a `RegExp`) |
| `devices()` | `[{ hierPath, kind, cell, bbox }]`; `kind` from `deviceScopes` (`mos`, `bipolar`, `diode`, `capacitor`, `resistor`, `inductor`) or `unknown`; module/geometry scopes are left out |
| `revision()` | number of the reading on screen; keep it with a result (1.3.0) |
| `changedSince(revision)` | what the reloads since then changed, or `null`: see [What changed in a reload](#what-changed-in-a-reload) (1.3.0) |
| `sourcePath()` | promise of the server-side file path, or `null` (browser file, static demo) |

### `api.stack`

| Member | Returns |
|---|---|
| `layers()` | `[{ name, semantic, metal?, lowerLayer?, upperLayer?, lowerLayers?, upperLayers?, zBottomUm, zTopUm, thicknessUm, approximate, visible, electrical }]` in stack order. Heights are the values the viewer resolved (calibrated profile heights, or placeholders flagged `approximate`). `electrical` holds `conductivitySPerM`, `sheetResistanceOhmSq`, `resistancePerCutOhm`, `cutSizeUm` when the profile provides them, plus every key of the layer's free-form `electrical` object (explicit properties win on conflict); `{}` otherwise. Label results that fall back to defaults as *assumed* |
| `dielectrics()` | `[{ name?, zBottomUm, zTopUm, epsilonR }]`, `[]` when unknown |
| `substrate()` | `{ zTopUm, epsilonR?, resistivityOhmCm? }` or `null` |
| `toWorld(x, y, zUm, target?)` | world `THREE.Vector3`; heights map piecewise-linearly through the rendered layer faces, so a point on a face lands on the drawn face for any Z scale. Outside `zRange()` the nearest segment is extrapolated linearly (no clamping) |
| `fromWorld(point)` | inverse of `toWorld` for a `Vector3`, `{x,y,z}` or `[x, y, z]`: `{ x, y, zUm }` (same linear extrapolation outside the stack) |
| `worldSpan(layerName)` | `{ y0, y1 }` world bottom/top of the layer as drawn (vias span between their metals) or `null` |
| `zRange()` | `{ minUm, maxUm }` of the non-auxiliary stack |
| `extras()` | the profile's free-form `electricalExtras` object (`layout.technology.electricalExtras`) or `null` |
| `profileSource()` | promise of `{ id, path }`: the layer profile file with the layout's `technology.profile` id among the profiles the server uses (configured profile, configured profile directories, built-in `profiles/`). `null` in the static deployment, for unknown ids, or for a profile that was only passed to a single import |

### `api.selection`, `api.trace`, `api.camera`

| Member | Notes |
|---|---|
| `selection.get()` | `{ netKeys, instancePaths, pin:{name,netKey,hierPath,layer,bbox,figureIndex}|null, tracedShapeIndices, traceStatus }`; `traceStatus` is `''`, `'running'`, `'complete'`, `'incomplete'` or the backend status (`'no_seed'`, …) |
| `selection.selectNet(netKey, { additive?, fly? })` | named-net selection (switches the trace mode to Named nets) |
| `selection.selectPin(pinRef, { fly? })` | `pinRef` is a `pins()` record, a figure index or `{ name, hierPath }`; returns `false` when not found |
| `selection.selectInstance(hierPath, { fly? })`, `selection.clear()` | |
| `extensions.list()` | `[{ id, name, version, builtin, hasBackend }]` of active extensions (also on `window.VL3D`) |
| `extensions.get(id)` | what that extension's `activate(api)` returned, or its exported `handle` when `activate` returned nothing; `undefined` for unknown or failed extensions. This is how extensions and scripts talk to each other |
| `trace.physical({ pin?, shapeIndex?, scope?, signal? })` | promise of `{ status, shapeIndices, diagnostics:{ reason, warnings, seedComponentCount } }` from the local trace engine. Does not change the viewer's selection. `scope: 'selection'` limits it to the selected modules. For layouts served by the local server the request carries only the layout key and the server traces its own copy of the file, so the layout size is not limited by the 64 MiB request body; files opened in the browser are sent inline as before |
| `camera.get()` | `{ position:[x,y,z], target:[x,y,z] }` (world) |
| `camera.set({ position, target }, { animate? })` | instant; remembered for *Back view* |
| `camera.flyTo({ bbox?, zUm? }, { padding?, animate? })` | `padding` is the fraction of the box added in total (0.2 = 10 % each side). Without `animate` the camera flies if the viewer does: with a GPU, unless the view option *Camera flights* says otherwise; without one it jumps, which shows the target several frames sooner. `animate: true` always flies (except with reduced motion), `false` always jumps |
| | `zUm` (honoured since 1.3.0) is the height the view turns around; without it the middle of the stack |
| `camera.fit()` | same as *Fit layout* |
| `camera.ray(clientX, clientY)` | `{ origin:[x,y,z], direction:[x,y,z] }` in world space through a viewport pixel (pointer-event client coordinates; `direction` normalised), for probes and section planes |
| `camera.object()` | the viewer's `THREE.PerspectiveCamera`. Read-only by contract: use `camera.set` / `flyTo` to move it |
| `selection.selectNets(netKeys)` | several named nets at once; each picked net gets its own colour and a removable chip in the viewport (switches the trace mode to Named nets). Added in 1.2.0 |

### `api.view` (added in 1.2.0)

The find box and the view tools of the viewer. Plain data in and out.

| Member | Notes |
|---|---|
| `view.find(query, { limit?, perKind? })` | the viewer's search (fuzzy, `*`/`?` wildcards, `p:`/`m:`/`n:`/`t:`/`l:`/`c:` prefixes, see USAGE.md): `[{ kind, name, scope, detail, ref }]`, best first; `kind` is `pin`, `module`, `net`, `label`, `master` or `layer`. `ref` is the net key, module path, master key, layer name, `{ name, hierPath, figureIndex }` for pins or `{ text, layer, x, y }` for text labels |
| `view.preview({ netKey } \| { hierPath } \| { layer } \| null)` | tints that net, module subtree or layer without changing the selection or the camera (the find box's preview); `null` removes it |
| `view.netColors()` | `[{ netKey, color:'#rrggbb' }]` of a multi-net selection (empty for one net) |
| `view.section()` / `view.setSection({ enabled?, angleDeg?, offset?, flip?, ghost? })` | the section plane: a vertical plane whose normal makes `angleDeg` with +x in the layout plane; the kept side is `cos·x + sin·y >= offset` (µm), the other side when `flip`; `ghost` draws the removed side faintly. `view.sectionAlongSelection()` places it across the longest straight run of the selected net, shape or module |
| `view.sectionRuler()` | what the active section cuts, in physical µm, or `null` without one: `{ angleDeg, offsetUm, zDisplayScale, layers: [{ name, zBottomUm, zTopUm, thicknessUm, approximate, sheetResistanceOhmSq?, gapBelowUm?, layerBelow?, dimensions: [{ kind: 'width'|'space', um, from: [x, y], to: [x, y] }] }] }` (visible layers, bottom to top; abutting shapes of a layer count as one conductor) |
| `view.isolate(hierPath \| null, { mode? })` | `mode: 'only'` (default) shows only that module's subtree, `'hide'` hides it; `null` restores |
| `view.explode(amount?)` | extra gap between stacked layers (0–4, in average layer pitches); returns the current value |
| `view.options.list()` / `.get(id)` / `.set(id, value)` | the viewer's own optional features (outline, minimap, hover tooltip, section, …), one switch each: `list()` returns `[{ id, title, group, description, value, default, cost }]`. A feature that is off holds no listeners, DOM or GL objects. Event `view:option` `{ id, value, source }` |
| `view.soloLayer(layer \| null)` | show only one layer; `null` restores the previous layer visibility |
| `view.captureState()` / `view.applyState(state)` | the saved-view object (camera, Z scale, explode, hidden layers, selected nets/modules/pin, section, isolation) the *Saved views* panel stores and `?viewState=` carries; `applyState` returns `false` without a layout |

Picks behind the section plane or inside a hidden module are skipped by the viewer's own pointing
(tooltip, click, context menu); `pick` and `hover` events report the nearest drawn shape as before.

### `api.overlay`

| Member | Notes |
|---|---|
| `group(name, { persist? })` | a `THREE.Group` under the extension overlay root in **world** space; idempotent per (extension, name). Removed and disposed on the next layout unless `persist`. Not affected by the viewer's colour, visibility or xray passes. Set `group.userData.hideWhileMoving = true` to hide it during the fast motion preview. The root and every group have `renderOrder` 10, so overlays are drawn after the opaque layout: give translucent overlay materials `transparent: true, depthTest: true, depthWrite: false` and metal in front of them occludes them correctly (keep the group's `renderOrder` above 0 if you change it; three.js sorts by the nearest group's order first) |
| `remove(name)` | removes the group, label, legend and shape colouring of that name |
| `shapeScalars(name, { indices, values }, { colormap?, min?, max?, log?, dimOthers?, legend?:{ title, unit } })` | heat-map colours for existing shapes in the viewer's own colour buffers (no extra meshes). One active shape colouring at a time across all extensions; the last call wins. Coloured shapes ignore selection tints; `dimOthers` fades the rest: `true` towards the background (by 0.72), a number from 0 to 1 for another strength, or `{ color?, strength? }` for another colour, for example `{ color: 0x808080, strength: 0.85 }` for neutral grey when layer colours could be mistaken for the colormap (added in 1.3.0). Fading costs nothing extra and may change with every call. Non-finite values (and non-positive ones with `log`) are left uncoloured. Returns `{ applied, min, max }` |
| `shapeColors(name, { indices, colors }, { dimOthers? })` | explicit colours (`0xRRGGBB`, `'#rrggbb'` or any `THREE.Color` input). Returns `{ applied }` |
| `clearShapes(name?)` | restores normal colours if the caller owns the active colouring (and the name matches when given), and removes the caller's `shapeOpacity` of that name (all of them without a name) |
| `shapeOpacity(name, { indices, opacity })` | opacity of existing shapes, 0–1, one number or one per index; `0` hides a shape and takes it out of picking. Independent of the shape colouring. Several names add up: the lowest opacity wins. In-between values are drawn as an ordered pixel pattern (63 steps), so there is no blending order to care about and overlays inside a faded shape stay visible. A merged via cluster is as opaque as its most opaque via. Returns `{ applied }` |
| `points(name, { positions, values }, opts?)` | one point per `x, y, zUm` triple, coloured and sized by value, one draw call, hidden by metal in front of it. `opts`: `colormap`, `min`, `max`, `log`, `sizePx` (number or `[min, max]` from the lowest to the highest value), `opacity`, `threshold` (points below it are not drawn), `legend: { title, unit }`, `hideWhileMoving`, `xray` (`true`: not hidden by metal while a `focus` with `xray` is shown). Returns `{ update(patch), remove(), pick(clientX, clientY, radiusPx?), count, range }`. `update` takes new `positions`, `values` or any option; options alone only change uniforms, so sliders are cheap. `pick` returns `{ index, value, at: { x, y, zUm }, distancePx }` of the nearest drawn point or `null` (metal in front is not considered) |
| `arrows(name, { at, dir, values? }, opts?)` | one arrow per triple in `at`, one instanced draw call. `dir` is the arrow in µm; with `opts.lengthUm` only its direction counts and all arrows are equally long, whatever the Z scale. `opts`: `lengthUm`, `widthUm` (head width, default a third of the length), `anchor` (`'center'`, `'tail'`, `'tip'`), `color` or with `values` `colormap`, `min`, `max`, `log`, `legend`; `opacity`, `hideWhileMoving`. Returns `{ update(patch), remove(), count, range }`; new `values` only rewrite colours. Without a GPU every arrow costs about as much as a via: keep it to a few thousand |
| `focus(name, { indices, xray?, others?: { color?, dim? \| opacity? } } \| null)` | the shapes an analysis is about. `xray: true` draws them in front of whatever covers them, coloured or in their layer colours, so an inner net stays visible under supply metal or a coil; among themselves they still hide each other, and so do several names. `others` fades the rest as `dimOthers` does (`dim` 0–1, or `opacity` = 1 − `dim`; a `dimOthers` of the active colouring wins). Neither sorts nor blends anything, so both are cheap without a GPU. The meshes are kept ready for shapes that are coloured in turns; for speed alone a focus is not needed. Returns `{ update(patch), remove() }`; several names add up. Forgotten when the mode ends and on layout changes. Overlay groups drawn while a focus shows through are not hidden by the layout either, except point clouds and groups with `userData.xray = false`. Added in 1.3.0 |
| `shapeLayer()` | `{ owner, name, count }` of the active shape colouring, or `null` |
| `label(name, { at:{x,y,zUm}, text, kind?, anchor?, offsetPx? })` | screen-space HTML label that follows the 3D point; `text` may contain `\n` for several lines; `kind` `info`/`value`/`warn`, `anchor` `top` (above the point, with a pointer) or `center`; `offsetPx: [dx, dy]` shifts it on screen (pixels, +y down). One label per name; returns `{ update(patch), remove() }`. Labels are re-placed only when the camera, viewport or Z mapping changes |
| `legend(name, { title, unit, min, max, colormap, log?, marks? } \| null)` | colour bar in the lower-right corner of the viewport, labelled at both ends and at round values between them. `marks: [{ value, label? }]` draws a line across the bar for each threshold inside the range, with its label above. The `legend` option of `shapeScalars`, `points` and `arrows` takes `marks` too. `null` removes it |
| `colormap(nameOrStops)` | `viridis`, `inferno`, `turbo`, `coolwarm`, an array of colours or of `[t, colour]` pairs. Returns `{ sample(t, target?) → THREE.Color, texture() → 256×1 sRGB DataTexture, css(direction?) → CSS gradient, lut }` (`lut`: `Float32Array` of 256 linear RGB triples) |

### `api.ui`

| Member | Notes |
|---|---|
| `panel({ id, title, location?, order?, open? })` | collapsible section styled like the built-in ones; `location` `'inspector'` (default, above *External connections*) or `'sidebar'` (end of the explorer); lower `order` first (default 100). Returns the body element; idempotent per id. DOM id `vl3d-ext-<extension>-<id>` |
| `toolbarButton({ id, label, title?, toggle?, onClick(active) })` | button in an *Extensions* group of the view toolbar; returns `{ setActive, setDisabled, remove }` |
| `selectionAction({ id, label, title?, when(selection), run(selection) })` | button in the inspector's selection actions while `when` returns true; returns `{ remove }` |
| `toast(message, { kind?, ms?, action? })` | `info`, `warn` or `error`; `action: { label, run }` adds a button |
| `kit` | tables, forms, tabs and states in the viewer's look, see [UI kit](#ui-kit) |
| `tasks` | `start(spec)`, `list()`: progress of everything that takes longer, see [Tasks](#tasks) |
| `settings({ title?, render(container) })` | the plugin's page in the plugin manager. `render` builds it each time it is opened and may return a clean-up function. Declare `"settings": true` in the manifest of a lazy plugin |
| `theme()` | `{ name:'dark'|'light', style:'metal'|'studio', css:{ accent, text, muted, panel, border } }` (current CSS custom properties) |

Use the existing CSS classes for content (`list-note`, `selection-actions`, buttons) and the
custom properties (`var(--text)`, `var(--muted)`, `var(--accent-2)`, …) so both themes and both
render styles work.

### `api.backend`, `api.storage`

| Member | Notes |
|---|---|
| `backend.available` | `true` when the manifest declares a backend |
| `backend.fetch(path, init?)` | `fetch('/api/ext/<id>' + path, init)` |
| `backend.json(path, body?)` | POST JSON (`GET` when `body` is omitted) and parse the reply; a non-2xx reply throws an `Error` whose `code` is the backend's `error.code` or `VL3D-E8010` |
| `backend.service` | `{ id, fetch(path, init?), json(path, body?) }` at the root of the shared service named in the manifest, or `null` |
| `storage.get(key, fallback?)`, `storage.set(key, value)` | JSON in `localStorage` under `vl3d.ext.<id>.<key>`; `set(key, undefined)` deletes. Fails soft (private mode) |

### Not in v1

* Animated `camera.set`.
* A scene depth texture or render-pass hook for extensions (use depth-tested overlay materials).

### What changed in a reload

`layout:loaded` and `layout:reloaded` carry the same `changed` object after the file was read again, so an analysis can
keep what is still right and work out only the rest:

```ts
changed = {
  cells: string[], layers: string[],   // master cells and layers that have a shape that came or went
  nets: string[] | null,               // keys of the nets that have one
  shapes: { added: Int32Array, removed: Int32Array } | null,   // new indices; indices of the former layout
  idMap: Int32Array | null,            // former shape index -> index now, -1 when the shape is gone
  runs: [from, to, count][] | null,    // idMap as stretches: from+i -> to+i for i < count
  parts: { stack, instances, pins, connections } | null,       // true: that part of the file differs, too
  recentred: boolean,                  // the middle of the layout moved, and with it all *world* coordinates
}
```

* A shape is the same when everything the file says about it is (layer, net, path, geometry, …). A widened, moved
  or renamed one is in `removed` under its old index and in `added` under its new one.
* `added` and `removed` are in ascending order; both empty means that no shape changed. Indices not in `idMap`'s
  values are exactly those in `added`.
* `parts.stack`: the layer stack is different (height, role or electrical data of a layer, dielectrics, the profile).
  Results that use it are then out of date even if no shape changed. Shape counts do not matter, and neither does a
  new layer as long as the file gives all heights.
* `nets`, `shapes`, `idMap`, `runs` and `parts` are `null` together when the pairing is not known: more than half of a
  large layout is new, or the page could not read the file in a worker. Then start over, as for another layout.
* The arrays are shared by all listeners: read them, do not write.
* For OA exports the list may come from the exporter instead of a comparison of the two files. It has the same form and
  meaning; two shapes that say the same are then told apart by the instance they came with.
* `runs` is short after an ordinary edit (two or three stretches for a hundred thousand shapes) and is the form to
  send to a backend, together with `added` and `removed`.

```js
let results = new Map();                       // netKey -> { shapes: Int32Array, value }
api.on('layout:loaded', ({ changed }) => {
  if (!changed?.idMap || changed.parts.stack) { results.clear(); return; }
  for (const [key, result] of results) {
    const now = result.shapes.map((index) => changed.idMap[index]);
    if (now.includes(-1)) results.delete(key);  // it lost a shape: solve it again
    else result.shapes = now;
  }
  // changed.shapes.added may touch other results: test them against the new shapes.
});
```

An analysis that is switched off keeps its results and asks when it is used again, however many reloads later:

```js
const kept = { revision: api.layout.revision(), net, shapes: indices, bbox, value };   // when it was worked out
// later
const since = api.layout.changedSince(kept.revision);   // null: another layout, or too long ago: start over
if (since && !since.touches({ nets: [kept.net], bbox: kept.bbox, margin: 5 })) {
  kept.shapes = since.map(kept.shapes);                 // still right; its shapes under their present numbers
  kept.revision = since.revision;
}
```

| `changedSince(revision)` | |
|---|---|
| `same` | nothing at all changed |
| `touches({ nets?, shapes?, bbox?, margin?, layers? })` | `true` if one of these nets has a shape that came or went, one of these shapes (numbers as of `revision`) is gone, or a shape came or went within `margin` µm of `bbox` (on `layers`, if given). Always `true` when the layer stack changed |
| `map(indices)` | `Int32Array` of the present numbers, `-1` for a shape that is gone |
| `nets` | `Set` of the net keys with a changed shape |
| `parts` | as above |

It covers the last 12 reloads. Nothing is computed until it is asked.

## UI kit

`api.ui.kit` builds the parts most plugins need. The functions make plain DOM, colours come from the viewer's custom
properties, and nothing exists until you call one. A page of your own (a separate window of the plugin) can use the same
parts: import `/public/src/kit/index.js` (`createKit()`) and link `/public/kit.css`.

**`kit.table(container, options)`**: a table for ten or a million rows; only the visible ones exist in the DOM.

```js
const table = kit.table(dock, {
  id: 'nets', noun: 'net', rowKey: 'net',                    // id: remember columns and grouping
  rows,                                                       // or source: { page(request) }
  columns: [
    { key: 'net', title: 'Net', fixed: true, width: 180, grow: true },
    { key: 'cTotalFF', title: 'C total', kind: 'cap', sum: true, help: 'to every other net' },
    { key: 'verdict', title: 'Limit', kind: 'badge', value: (row) => (row.ratio > 1 ? { text: 'over', kind: 'error' } : { text: 'ok', kind: 'ok' }) },
  ],
  sort: { key: 'cTotalFF', desc: true }, groupings: [['module', 'Module']],
  rowActions: [{ title: 'Show in 3D', icon: 'cube', run: (row) => fly(row) }],
  onSelect: (row) => show(row), onActivate: (row) => open(row),
});
```

| Option | Meaning |
|---|---|
| `columns` | `{ key, title, kind?, width?, grow?, priority?, align?, fixed?, hidden?, sortable?, help?, sum?, value?(row), format?(value, row), render?(row), note?(row), pending?(row), unit?, digits?, extra?, search? }`. Kinds: `text`, `list`, `badge`, `status`, and the numbers `count`, `number`, `percent` (0–1), `cap` (fF), `ohm`, `um`, `amp`, `volt`, `hertz`, `si` (with `unit`). `note` is a tooltip, `pending` shows *computing…* for a missing value, `extra` asks the source again when the column is switched on. `priority` says which columns give way when the table is too narrow: the highest number first; without one a column gives way only below 480 px, from the right. The user finds them under *Columns* |
| `rows` or `source` | rows in memory, or `source.page({ page, pageSize, sort, search, groupBy, columns, locate? })` returning (a promise of) `{ total, rows, groups?: [{ key, count, offset, sums? }], pending?, located?, page? }`. While `pending` is above 0 the visible rows are fetched again every `pollMs` (800) |
| `groupings`, `groupBy` | `[[key, title]]` for the *Group* menu, and the first choice |
| `search` | `false`, or `{ placeholder, label, value }`. In memory: every text column, `*` and `?` as wildcards |
| `rowState(row)` | `done`, `pending` or `error` for a `status` column |
| `exports` | `false`, or `[{ label, run({ rows, columns, request, name }) }]`; tables in memory export CSV and JSON by themselves |
| `onSelect`, `onActivate`, `onRowUpdate`, `onStatus` | a row was chosen (arrow keys report once they settle), double-clicked or Enter; the selected row came back with new values; `{ total, pending, meta, error }` changed |

Returns `{ element, setRows, setColumns, reload, refresh, setSearch, setGroup, selectedRow, locate(target, { notify }), clearSelection, focus, destroy }`.
Keys: arrows, Page Up / Down, Home, End, Enter, ← → on groups, `/` for the search box, Shift ← → on a column title for its width. Columns are
resized by dragging their right edge and fitted by a double click on it; with an `id` the widths are remembered (`resizable: false` turns it off).
`locate()` also works while new results are arriving. Give the container a height; a table that is alone in a dock fills it.

**`kit.form(container, { fields, onChange(values, id) })`**: labelled rows.

```js
const form = kit.form(ctx.panel, {
  fields: [
    { id: 'metric', type: 'segmented', label: 'Metric', options: [['avg', 'Average'], ['rms', 'RMS']], value: 'rms' },
    { id: 'freq', type: 'number', label: 'Frequency', unit: 'GHz', min: 0.001, value: 5, help: 'Used for the skin depth' },
    { id: 'log', type: 'checkbox', label: 'Log scale', value: true },
    { id: 'floor', type: 'range', label: 'Hide below', min: 0, max: 100, unit: '%', visible: (values) => values.log },
  ],
  onChange: (values, changed) => redraw(values),
});
form.set({ freq: 10 });   // without onChange
```

Types: `number`, `range`, `select`, `segmented`, `checkbox`, `text`, `note` (`text`), `heading`, `buttons` (`buttons: [{ label, run(values), primary? }]`).
Returns `{ element, values(), set(patch), setDisabled(id, state), destroy() }`.

**The small ones**

```js
kit.numberInput(container, { value: 5.8e7, unit: 'S/m', min: 0, label: 'Conductivity', onChange: (value) => save(value) });
const tabs = kit.tabs(container, { tabs: [{ id: 'nets', title: 'Nets', render: (panel) => fill(panel) }], onChange: (id) => {} });
tabs.setNote('nets', '3', 'error');
const progress = kit.progress(container, { label: 'Solving', value: 0, max: 120, onCancel: () => stop() });
progress.update({ value: 40 });   // leave out value while the length is unknown
kit.empty(container, { title: 'No waveforms', text: 'Run the testbench first.', actions: [{ label: 'Choose file…', onClick: pick }] });
heading.append(kit.badge('assumed', { kind: 'warn', title: 'No value in the layer profile' }));
actions.append(kit.button('Recompute', { icon: 'refresh', onClick: run }));
kit.format.text(kit.format.amp(1.2e-3));   // "1.200 mA"
```

`numberInput` accepts `5.8e7` and `1,200`, checks `min`, `max`, `integer`, `required` and `validate(value) → reason`, keeps the old value while the entry is
wrong and says why; ↑ ↓ step (Shift ×10), Escape restores. Badge kinds: `neutral`, `info`, `ok`, `warn`, `error`. Icons: the keys of `kit.icons`.

## Tasks

Everything that may take longer than about a second is a task: a row in the lower right of the picture with its stage,
its share, the time so far and, when it can be told, the time left. The viewer reports loading, exporting, importing
and reloading there; plugins report theirs.

```js
const task = api.ui.tasks.start({
  id: 'full-extraction',            // stable; starting the same id again takes the row over
  title: 'Full extraction',
  stages: [{ id: 'index', label: 'Indexing', weight: 1 }, { id: 'pairs', label: 'Coupled pairs', weight: 4 }],
  cancel: () => api.backend.json(`jobs/${job}/cancel`, {}),
});
task.update({ stage: 'pairs', done: 1200, total: 5400 });
task.done('412 nets');              // or task.fail(error), task.cancelled()
```

`start(spec)`:

| Field | Meaning |
|---|---|
| `id` | Belongs to the plugin; two plugins may use the same. A second `start` with it replaces the row, and the former handle has no effect any more |
| `title` | What is running, for a reader: *Full extraction* |
| `stages` | `[{ id, label, weight? }]`. `weight` is the usual share of the time. With a weight on every stage the bar shows the whole task; otherwise it shows the current stage and its number (`2/4`). The first stage is current until `update({ stage })` |
| `cancel` | Shows a *Cancel* button. The row ends as cancelled when the function has returned or its promise has settled |
| `signal` | An `AbortSignal` (a mode's `ctx.signal`): the row ends when it fires |
| `elapsedS` | The work has been running this long already, for example a job of the backend found again |
| `kind` | Names runs that take equally long, for example `extract:LIB/CELL`. The times of the last finished run then weigh the stages and tell the time left while a stage says nothing about itself. Without `kind` the row only says *last time 30 s* |
| `source` | Set by the host: the plugin's id, or `viewer` |

The handle:

* `update({ stage, done, total, fraction, etaS, detail, title, cancel, stages, kind })`: every field may be left out and
  keeps its value. `done`, `total` and `fraction` (0 to 1) are those **of the current stage**; a new stage clears them, `detail`
  and `etaS`. With neither a count nor a fraction the length is unknown: the bar sweeps and only stage and time are shown.
* `stages` (the whole list again, with new weights if they are known better) and `kind` may change while the task runs, when it turns out what
  the work consists of; the current stage stays when its `id` is still in the list.
* `etaS`: seconds left according to the caller, as often as it is known; it counts down and disappears when overdue. It is shown once a few reports
  in a row name about the same end, and hidden while they do not: report what you have, the task area decides. `null` says that it cannot be told. Without `etaS` the viewer measures the speed and shows the time left only while the speed is steady.
* `done(detail?)`, `fail(message)`, `cancelled(detail?)`: a failed row stays until it is dismissed, the others leave after
  a moment and can be read in the list *Recent* below the rows, with `detail`. A `fail` after the user cancelled counts as cancelled. All later calls have no effect.
* `await task.paint()`: shows the row at once and resolves when it has been painted. Use it before work that blocks the page.
* `active`: `false` when it has ended or was taken over.

At most three rows are shown, fewer in a low window. A share next to a count of something else (`fraction: 0.94, detail: '222 of 224 nets'`) reads
“94% of work”; a count of one (`total: 1`) is not shown. A script that keeps the page busy stops the texts, so split long work or `await` between parts.

Report progress only from work that was done or from a stage that was reached, never from a timer. Rows appear after
0.4 s, so short work may be reported too. One wait is one row: a caller that passes `onProgress` to
`api.passives.list()` shows that search itself; the start of a backend is told in the plugin's own row when it has one running; and while a task is at a
stage with the id `draw`, the viewer adds no row of its own for the redraw. `api.ui.tasks.list()` returns
`{ id, source, title, state, stage, stageLabel, stageNumber, stageCount, fraction, stageFraction, known, done, total, detail, message, elapsedS, etaS, cancellable }`
per task (`state`: `running`, `cancelling`, `done`, `failed`, `cancelled`); `tasks:changed` hands over `{ tasks, running }`,
at most ten times a second. Rows of a plugin disappear when it is switched off; leaving a mode does not end them.

## Plugins

```js
api.plugins.list()                     // [{ id, name, version, description, enabled, builtin, installed, modes: [{ id, title }],
                                       //    backend: { service, state, detail?, external? } | null, loaded, error, … }]
await api.plugins.refresh()            // asks the server first (list() is the last known state)
await api.plugins.setEnabled(id, on)
await api.plugins.restart(id)          // resolves when the backend is ready
api.plugins.open({ id, settings })     // the manager, optionally at a plugin's settings page
```

Switching a plugin off ends its mode, removes its panels, overlays, listeners, modes and services, and calls its module's
`deactivate()`; switching it on calls `activate(api)` again, without a page reload. See [PLUGINS.md](PLUGINS.md).

## Modes

A *mode* is a named analysis view (skin depth & field, a results table, a heat map of your own data, …). At most one is active; the default after loading is **Off** and the last mode is not
restored (software rendering is slow; switching a mode on is the user's choice or a deep link).

```js
const handle = api.modes.register({
  id: 'my-mode', title: 'My analysis', description: 'one line for the menu', order: 50,
  requires: { layout: true, backend: false },
  async activate(ctx) {
    ctx.panel.textContent = '…';                                      // inspector section made for this activation
    const body = ctx.dock({ title: 'Results', position: 'bottom', size: 260 });   // resizable dock, on demand
    const rows = await fetchRows({ signal: ctx.signal });            // aborted on deactivate / layout change
    api.overlay.shapeScalars('mine', …);                             // removed by the host when the mode ends
  },
  deactivate() { /* stop own timers or workers; the host removes the rest */ },
  capture() { return { metric }; },   // optional: parameters as they are now, used after a reload
});
api.modes.list()        // [{ id, title, description, available, reason?, active, extension }]
api.modes.active()      // id or null
await api.modes.activate('my-mode', { net: 'OUTP' })   // deactivates the previous mode; loads a lazy extension
await api.modes.deactivate()
handle.remove()
```

* **Switcher.** When any mode is registered or declared, the view toolbar shows *Analysis: Off*, or the active mode as
  *Plugin · short label*
  (`#vl3dModeButton`, a menu of radio items grouped by plugin, with availability and the reason when unavailable,
  Off first, arrow keys / Enter / Escape) and *Excitation…* (`#vl3dExcitationButton`). With the local server the menu ends
  with *Manage plugins…* and is there even without modes; in a static deployment without modes neither control exists.
* **Room for the picture.** Switching from Off to a mode folds the explorer to its rail and closes the inspector sections that do
  not belong to the mode (*Pins*, *Connectivity trace*); the mode's panel is on top of the inspector and in view. What the user did not touch
  comes back at Off, and a user who opens the explorer during a mode has it open next time. *Wide view* does the same by hand.
* **`ctx`.** `panel` is an inspector section (`data-mode="<id>"`) headed *Plugin · mode title*, as is a dock without a `title`; `dock()` creates a dock under or right
  of the 3D view (`.vl3d-dock`, `data-mode`), resizable with the mouse or the arrow keys on its edge; the 3D
  viewport shrinks by the dock size, so the renderer resizes, and returns to full size when the dock
  closes. A bottom dock opens at `size`, or lower where the picture would get less than 600 px; the size the user drags
  it to is remembered per mode. The dock's × closes only the dock. `params` come from `activate(id, params)` or the URL;
  `signal` aborts on deactivation and on a layout change.
* **Host cleanup.** Everything the mode's extension creates while the mode is active is tracked and removed
  when it ends: event listeners, `overlay.group`s (also `persist` ones), labels, legends, the shape colour
  layer, panels, toolbar buttons, selection actions and docks. Things the extension created before the
  activation (for example at startup) are left alone.
* **Requirements.** `requires.layout`: unavailable until a layout is open. `requires.backend`: needs the
  local server and a `backend` in the extension's manifest. Unavailable entries are disabled in the menu
  with the reason; `activate()` rejects.
* **Layout change.** The active mode is deactivated (signal aborted, everything removed, `mode:changed`
  with `id: null`) and, when the new layout is loaded and the requirements are still met, activated again
  with the same params.
  With `capture()` (added in 1.3.0) the values it returns replace those of the last activation.
* **Cost when Off.** No mode, no mode listener, timer, DOM or GL object. The host adds no canvas
  listener for modes; the per-frame hooks are unchanged.

## Services

```js
api.services.provide('passives', impl)   // → { remove() }
await api.services.get('passives')       // impl, or null (unknown, failed to load, timed out after 20 s)
api.services.has('passives')             // provided now, or declared by a lazy extension
```

`get()` of a name declared in a lazy extension's `provides` imports and activates that extension first.
Failures return `null` and log a console warning; nothing throws. Service contracts are documented by
their providers.

**Deprecated:** `api.services.get('passives')`. Before 1.3 the built-in field view provided the recognised coils under that
name, one record per winding. The engine still answers in that shape (`list()`, `containing(shapeIndex)`), without
`turns`, `outerUm` and `innerUm`, and warns once in the console. Use [`api.passives`](#passives), one record per device.

## Passives

`api.passives` tells every extension which modules are inductors or transformers, with their windings, ports,
taps and shields. Recognition is by name (device kinds, instance, cell and top-cell names against a word
table) plus the user's own list; it never guesses a coil from geometry, and it computes nothing
electromagnetic. The service is part of the engine and needs no extension.

```js
const controller = new AbortController();
for (const passive of await api.passives.list({ signal: controller.signal, onProgress: ({ stage, fraction }) => {} })) {
  for (const winding of passive.windings) {
    const [a, b] = winding.ports;                 // drive 1 A from a.at to b.at when nothing better is known
    if (winding.portsGuessed) say('ports guessed at the conductor ends');
  }
}
const passive = await api.passives.containing(shapeIndex);   // null for a shape outside every passive
```

| Member | Notes |
|---|---|
| `list({ signal?, onProgress? })` | all passives of the layout, computed once and shared by all callers. `progress.stage` is `'match'`, `'collect'` or `'recognise'`. Aborting one caller does not stop the others; a rejected promise is an `AbortError` |
| `containing(shapeIndex, { signal? })` | the passive whose windings or shields include the shape, or `null`. A miss costs the shape's hierarchy depth (microseconds on any layout); a hit groups that one module's conductors and is cached. After a reload results go on, under the new shape numbers, for every module without a changed conductor or pin |
| `moduleOf(hierPath)` | synchronous, name rules only: `{ id, hierPath, kind, source, matched }` or `null` |
| `add(hierPath \| shapeIndices, kind, { label? })` | marks a module, or a set of shapes (a net, a trace result), as `'inductor'` or `'transformer'`; returns its id. Overrides the name rules |
| `remove(id)` | not a passive any more. A module that still matches by name is excluded; `remove('exclude:<path>')` lifts that. Returns whether anything changed |
| `user()` | the user's entries for this layout: `{ id, type: 'module'\|'exclude'\|'shapes', kind?, hierPath?, shapeIndices?, stale? }`. `stale` is a reason (`'the marked shapes changed'` or `'not in this layout'`) and means that the entry has no effect |
| `export()` | the user's entries as JSON: `{ schema: 'vl3d.passives.v1', layout, items, patterns? }`; `patterns` only when the user changed the words |
| `import(document)` | replaces the user's entries for this layout (and the words, when the file has them); all or nothing, an invalid file throws `VL3D-E2027` with `error.field`. Returns `{ items, stale }`: how many entries, and how many have no effect on this layout |
| `patterns()` / `setPatterns(p)` | the word table `{ words, exclude, transformer, source }`. A plain word matches a whole part of a name (`ind` matches `IND_2`, not `INDEX`); `*` and `?` make a pattern over the whole name. `setPatterns` takes any subset; `null` goes back to the profile's `electricalExtras.passivePatterns` or the built-in words |

A passive:

```ts
{ id, label, kind: 'inductor'|'transformer', source: 'device'|'name'|'user', matched,   // matched: the word that decided
  hierPath, bbox: { min, max }, zUm: [z0, z1],          // of the windings; bbox/zUm may be null without any metal
  shapeIndices: number[],                               // every conductor below: windings and shields
  windings: [{ shapeIndices, ports: [port, port], taps: port[], portsGuessed, layers, bbox }],
  shields:  [{ shapeIndices, role: 'shield'|'single-pin', bbox }] }
port = { name, layer, at: { x, y }, bbox, pin?: { name, hierPath } }                     // pin: only for real pins
```

* `hierPath` is what `selection.selectInstance()` takes; for a layout that is one device as a whole it is the
  top cell.
* A conductor with two or more pins is a winding: the two pins farthest apart along it are the ports, the rest
  are taps. When no conductor of the module carries two pins, the large conductors on its thickest metal are the
  windings and their ports are guessed at the two ends (`portsGuessed`).
* Everything else in the module is in `shields`: no pin (`'shield'`: guard rings, patterned ground) or one pin
  (`'single-pin'`).
* Several windings make a transformer unless the user set the kind.
* A module the user marked is listed even when it holds no metal; `windings` is then empty.
* Records are shared between callers: do not modify them.

In the viewer: *Inspector → Passives* (list, kind, unmark, mark the selection, word table) and the right-click
menus of the 3D view and of the hierarchy rows. Both are kept on the computer that runs the viewer, the list per layout key (without the local server: in this
browser); *Import…* and *Export* move them to another machine.

## Technology

`api.tech` is the one table of technology data for all extensions: what each layer is, its thickness and height, material,
thick/thin class, conductivity, sheet resistance (also over line width), resistance per cut, connected layers and current
limits, and the dielectrics and the substrate. It merges, field by field, **the user's
edits > the layer profile > generic defaults**, and says for every value where it came from.

```js
const tech = api.tech.get();                       // read-only, cached; null without a layout
const layer = tech.layers.find((entry) => entry.name === 'M6');
if (layer.thickClass === 'thick') …
const limit = layer.limits.jRmsMaPerUm2;           // undefined: no limit known
if (layer.sources.jRmsMaPerUm2 === 'default') say('estimated limit, not a process rule');
await api.backend.json('/session', { …, tech: api.tech.export() });
api.on('tech:changed', recompute);
```

| Member | Notes |
|---|---|
| `get()` | the table (`vl3d.tech.v1`, below), frozen |
| `set(patch)` | user edits: `{ thickThresholdUm?, assumptions?, layers?: { M6: { … } }, dielectrics?, defaultEpsilonR?, backgroundEpsilonR?, substrate? }` (or `layers` as an array with `name`). Fields of a layer: `thicknessUm`, `zBottomUm` or `gapBelowUm`, `moveAbove`, `material`, `thickClass`, `conductivitySPerM`, `sheetResistanceOhmSq`, `rhoVsWidth`, `resistancePerCutOhm`, `cutSizeUm`, `limits: { … }`, `role`, `sameAs`, `lowerLayer`, `upperLayer`. `null` for a field, or for a layer, undoes the edit. All or nothing: an invalid value throws `VL3D-E2026` with `error.field`. Returns the new table |
| `reset(layerName?)` | drops all edits, or those of one layer |
| `edits()` | the user's edits only |
| `export()` | plain JSON for a backend or a file: the table plus `edits` |
| `import(document)` | replaces the edits by those of an exported file, by the non-generic values of a hand-written `vl3d.tech.v1` table, or by a [layer profile](LAYER_PROFILES.md): roles, connections, electrical data, dielectrics, substrate, and every height it does not mark `approximate`. Layers of a stream file without names are found by their numbers. What the layout says already is not taken as an edit |
| `exportProfile()` | the table as a [layer profile](LAYER_PROFILES.md), for the next import of layouts of this technology |
| `completeness()` | what the results of the official plugins rest on: `[{ plugin, complete, results: [{ result, complete, checks: [{ what, view, layers, total, given }] }] }]`; `layers` are those without a real value |
| `match(document)` | before `import()`: `{ NAME_IN_THE_FILE: 'LAYER' \| '' }` for the layers this layout does not have under that name; `M6`, `MET6` and `METAL6` are taken for the same. Pass a completed one as `import(document, { names })` |
| `isDrawn()`, `draw()` | is the 3D view drawn with the heights and roles of the table; draw it so |
| `suggestDielectrics()` | one slab beside each wire and one in each gap, with `defaultEpsilonR`, marked `assumed` until somebody confirms the constant |
| `defaults()` | the generic values, with a `note` that says what they are; `limits({ material, thicknessUm, heightUm })` is the [estimated limit](#default-limits) of a line in mA/µm² (`{ avg, rms, peak }`) with the assumptions in use, `assumptions` their defaults |
| `openPanel({ role?, layer? })` | opens the *Technology* window, optionally at a layer: use it where a result depends on a placeholder |

```ts
{ schema: 'vl3d.tech.v1', technologyId, source: 'profile'|'user'|'mixed'|'default',
  thickThresholdUm, thickThresholdSource: 'derived'|'user', routingThicknessUm,
  assumptions: { temperatureRiseK, operatingTemperatureC, dielectricWPerMK, referenceWidthUm, pulseNs },  // of the estimated limits
  assumptionSources: { <assumption>: 'default'|'user' },
  layers: [{ name, role: 'metal'|'via'|'contact'|'poly'|'active'|'marker'|'ignore'|…, zBottomUm, zTopUm, thicknessUm, approximate,
    gapBelowUm,                                                                            // wires: down to the next wire or the substrate
    sameAs?, lowerLayer?, upperLayer?, lowerLayers?: [names], upperLayers?: [names], moveAbove?: true, rhoVsWidth?: [[widthUm, ohmUm], …],
    material: 'Cu'|'Al'|'Au'|'W'|'poly'|null, materialSource: 'profile'|'user'|'assumed',
    conductivitySPerM, sheetResistanceOhmSq, resistancePerCutOhm, cutSizeUm: [w, h],       // null when not applicable
    thickClass: 'thick'|'thin'|null,                                                       // metals only
    limits: { jAvgMaPerUm2?, jRmsMaPerUm2?, jPeakMaPerUm2?, iAvgMaPerCut?, iRmsMaPerCut?, iPeakMaPerCut? },
    limitsSource: 'profile'|'user'|'default',                                              // best source among the limits; 'default': estimated from the material
    sources: { <field or limit>: 'profile'|'user'|'default'|'assumed'|'derived'|'layout' } }],
  aliases: { L31_D9: 'L31_D0' },                                                           // layers with `sameAs`
  dielectrics: [{ name?, zBottomUm, zTopUm, epsilonR }], dielectricsSource: 'profile'|'user'|'none',
  defaultEpsilonR, backgroundEpsilonR, epsilonSources,                                     // where no slab is; above the highest (null: air)
  substrate: { zTopUm, epsilonR?, resistivityOhmCm?, grounded }, substrateSources,
  problems: [{ layer, message }] }                                                         // entries that do not fit together
```

* **Material**: user, `electrical.material` of the profile, else assumed. Aluminium for names starting with `AL`/`AP` or
  containing `RDL` (pads, redistribution). The other metals are judged together, because thin copper lines conduct no better than aluminium:
  they are aluminium only when the technology gives conductivities, all of them (for the widest line where it has a table over width) are below
  3.8×10⁷ S/m, and at least one of these metals is 0.25 µm thick or more. Otherwise, also without any data, they are copper.
  Only the profile and the layers of the layout count, so an edit of one layer never changes the guess for another. Tungsten for contacts and for vias under a metal
  that is not copper. The *Technology* window marks these values *assumed*; *Apply to* in its editor changes a whole class at once.
* **Conductivity and sheet resistance** describe the same thing. The best source that gives one also gives the
  other through the thickness (`derived`). Changing the material drops the profile's conductivity for that layer.
* **Thick or thin**: a metal is thick compared with the process's own routing metal, or as the user says. The threshold
  `thickThresholdUm` is 2.5 times the thinnest routing metals (the middle one of all metals within 1.5 times the thinnest),
  but at least 0.5 and at most 2 µm; `routingThicknessUm` is the thickness it was taken from. So with 0.2 µm routing, a 0.9 µm metal
  below the top one is thick as well. The user can set the threshold (`thickThresholdSource: 'user'`) or the class of one layer.
* **Heights**: the layer stack's, or the user's. `sources.thicknessUm` and `sources.zBottomUm` are `'assumed'` when the layout has no real layer
  data and the height is only what the drawing uses: say so next to every result that depends on it; `'derived'` when an edit
  below moved the layer. A layer grows upwards from its bottom face. The place of a wire is set by `gapBelowUm`, the dielectric down to the next wire, or by `zBottomUm`, which holds
  whatever changes below. Only the layer and its vias move; with `moveAbove: true` everything above moves along, with the vias and dielectrics in a gap that is stretched.
  Where the layout has no real heights, each one that is typed holds, in whatever order they are entered. Giving a layer its first height moves no other that has one;
  layers still without a height are drawn between them in the order of the stack. `problems` names layers that overlap, or lie against that order.
* **What is drawn**: `get()` has a new value at once, `api.stack` and the 3D view follow when the layout is drawn again. That happens by itself after
  a change of roles or connections, and for heights when the window is closed, provided the file had only drawing heights. Where it had real
  ones the user decides (*Draw at these heights*, `draw()`). To plugins it is a reload of the layout: `layout:loaded` and `layout:reloaded` with
  `changed.shapes: null`. For physics take heights from `api.tech`, for placing objects in the scene take them from `api.stack`.
* **Roles**: a layer the importer does not know (a stream file without a layer map) gets its `role` from the user, or counts as another layer (`sameAs`).
  A via or contact lies between `lowerLayer` and `upperLayer` when these are given. Where a cut lands on several layers
  (a contact on poly and diffusion, a via on a wire and a capacitor plate), `lowerLayers` / `upperLayers` have all of them and `lowerLayer` / `upperLayer` the first (since 1.3.1): use the list where there is one.
  Setting `lowerLayer` alone makes it the only one. That is enough to build a stack from nothing; `exportProfile()`
  keeps it for the next import, which then also draws it.
* **Dielectrics**: the profile's, or a list of the user, which replaces it. The user's list is entered at the heights of that moment and moves with later
  edits of the layers.
* **Resistance over line width**: `rhoVsWidth` in Ω·µm, narrowest line first; its last entry gives the conductivity when nothing else does. With another conductivity or
  material the whole table scales.
* **Cut size**: the profile's, else the smallest drawn cut of the layer (`layout`).
* **Persistence**: per technology, that is the layout's `technology.profile` id, or the layout library when the
  layout has no profile of its own, or the layout itself for a stream file without either. All cells of a technology share the edits. They are kept on the computer that runs the viewer
  (`<config directory>/user-data/`), so another browser finds them; the browser holds a copy that works without a server. After a change made
  elsewhere is loaded, `tech:changed` has `source: 'sync'`.

In the viewer: *Layers → Technology…*. The table shows every value with its origin; the editor below changes the
chosen layer or, with *Apply to*, its whole class (thick/thin × material). *Dielectrics* and *Layer roles* have views of their
own. The bar on top names, per plugin, the results that still rest on placeholders and leads to the missing values. *Confirm* takes a guessed value as the user's.

### Default limits

**A generic estimate from the material, the layer's thickness and self-heating, not a process's rules.** It is good for
seeing which wires run hot while a layout changes. Enter your PDK's values before you sign anything off.

Every layer gets its own numbers, from its material, its thickness t and the height h of its bottom above the substrate:

```
rms   J² = ΔT · k · (1/h + 0.88/w) / (ρ · t)       steady self-heating of a line of width w and thickness t
peak  J² = C · ΔT / (ρ · τ)                         one pulse of length τ, no heat leaves the metal; never below rms
ρ = ρ20 · (1 + α · (T + ΔT − 20 °C))
```

| Assumption (`assumptions`) | Default | |
|---|---|---|
| `temperatureRiseK` ΔT | 10 K | allowed self-heating |
| `operatingTemperatureC` T | 105 °C | chip temperature, for the resistivity |
| `dielectricWPerMK` k | 1.1 W/(m·K) | oxide between the wires and the substrate; low-k 0.2 to 0.6 |
| `referenceWidthUm` w | 10 µm | one limit per layer, that of a line this wide |
| `pulseNs` τ | 100 ns | the single pulse behind the peak limit |

They are edited in the *Technology* window or with `set({ assumptions: { temperatureRiseK: 5 } })`. The estimated limits
follow; values from the profile or the user stay. Material data (ρ20 from the conductivity in `materials`):

| | average, mA/µm² | α, 1/K | C, J/(cm³·K) |
|---|---|---|---|
| Cu | 10 | 0.0039 | 3.45 |
| Al | 5 | 0.0039 | 2.43 |
| Au | 6 | 0.0034 | 2.49 |
| W | 5 | 0.0045 | 2.55 |

* *average* (electromigration) depends on the material only: MIL-PRF-38535F (1 December 2002), appendix A, paragraph
  A.3.5.5 "Internal conductors": copper 1×10⁶ A/cm² (= 10 mA/µm²), glassivated aluminium and refractory metals 5×10⁵,
  gold 6×10⁵. A general limit at worst-case operating conditions; later revisions were not checked.
* *rms*: heat goes down through the dielectric to the substrate, over a strip 0.88 h wider than the line (A. A. Bilotti,
  *Static temperature distribution in IC chips with isothermal heat sources*, IEEE Trans. Electron Devices, 1974, for
  w/h > 0.4). Thick metal makes more heat per area and sits higher, so its limit is lower.
* *peak*: a wire has no time to cool during a pulse this short. What is allowed for ever is allowed for a pulse.
* *vias and contacts*, per cut: density times the area of the cut. The average is that of the metal above, because that is
  where voids form next to a plug. Rms and peak use the formulas above with the fill material at three times its bulk
  resistivity (liner, interfaces) and a cut array that is one quarter cut. Without a known cut size there is no default.

What comes out, in mA/µm²:

| Example | t, µm | h, µm | average | rms | peak |
|---|---|---|---|---|---|
| Cu, lowest routing | 0.2 | 0.8 | 10 | 56 | 121 |
| Cu, upper routing | 0.4 | 3.1 | 10 | 22 | 121 |
| Cu, thick | 0.9 | 4.1 | 10 | 13 | 121 |
| Cu, thick top | 3 | 6 | 10 | 6.3 | 121 |
| Al, lowest routing | 0.4 | 0.8 | 5 | 31 | 79 |
| Al, thick top | 2 | 5 | 5 | 6.4 | 79 |

Against published numbers:

* Field conditions for electromigration in aluminium lines are given as 4 to 6×10⁵ A/cm², accelerated tests as 1 to 3×10⁶
  (K. Banerjee, EOS/ESD Symposium 2001): the averages lie in the first range for Al and at the lower end of the second for Cu.
* The same formula with the same oxide (1.15 W/(m·K)) is used by K. Banerjee et al., *On Thermal Effects in Deep Sub-Micron
  VLSI Interconnects*, DAC 1999. Rms densities of delay-optimised global wires, 6×10⁵ A/cm² (Banerjee and Mehrotra,
  ICCAD 2001), are about the 6 mA/µm² allowed here on thick top copper.
* AlCu lines open at about 6×10⁷ A/cm² (600 mA/µm², DAC 1999) at a rise of 1000 K. A published rule for damage by short
  pulses, j²t = 10⁸ A²s/cm⁴, gives 320 mA/µm² for 100 ns. The peak limits stay a factor of 2.6 and more below both.

Sensitivity: the rms limit goes with √ΔT, √k and roughly 1/√(t·h); the peak limit with √ΔT and 1/√τ. The dielectric
matters most: 0.3 instead of 1.1 W/(m·K) halves the rms limits. 20 °C more chip temperature costs 3 %. A line much wider than
the reference gets a limit up to a quarter too high on thick top metal, a tenth in the middle and a few per cent at the bottom; one of 2 µm could carry 1.3 to 1.5 times more.

Not included: lifetime (activation energy, current exponent, short-line effects, temperature dependence of the average limit),
heating by neighbouring lines and by devices, heat spreading along the wire into wider metal, and the smaller effective cross-section of thick
metal at high frequency (skin and proximity effect). Heights that are only drawing heights (`sources.thicknessUm: 'assumed'`)
give limits that are only as good as they are.

Resistance defaults are 2 Ω per via cut, 20 Ω per contact cut and 10 Ω/□ for poly. A bulk conductivity is a
textbook value; thin damascene lines conduct less.

## Excitation

One shared description of terminal currents and voltages for all modes, schema `vl3d.excitation.v1` or
`vl3d.excitation.v2` (v1 plus average/rms/peak currents per terminal and references to a waveform file),
documented in [EXCITATION.md](EXCITATION.md): `api.excitation.get() / set(doc, { source }) / clear() /
forNet(netKeyOrShapeIndices)` and the `excitation:changed` event. Nothing may block on it: without a
document every mode uses its own default. The *Excitation…* dialog loads a JSON file, shows the terminal
table and clears it.

## Deep links

* `?mode=<id>` activates that mode once the layout from the URL has loaded and the extensions have
  booted.
* Mode parameters use the mode id as prefix: `?mode=net-report&net-report.net=OUTP` gives
  `ctx.params = { net: 'OUTP' }` (values are strings).
* An unknown `?mode=` shows a warning toast.
* `?mode=em-field` and `?em=1` are links from before the skin depth and field view became the EMprobe plugin. They open its
  mode `emprobe` (`em-field.<name>` parameters are passed on), or say that it moved and how to install it.

## Coordinates

* Layout: micrometres, the coordinates of `data().shapes`.
* World: `X = x − centerX`, `Y` = visual height, `Z = −(y − centerY)`, where `center` is the
  middle of the layout bounding box when it was opened (a reload may keep it although the box grew). `Y` is exaggerated by the Z-scale slider and is not linear
  in `zUm` in general. Always convert with `api.stack.toWorld` and listen to `view:changed`.
* Physical heights (`zUm`) are the viewer's resolved stack: calibrated profile heights when the
  layout carries them, otherwise an approximate stack (`approximate: true`).

## Performance notes

* With no extension listening, hooks return immediately: event payloads are built only when a
  listener exists, label placement runs only when labels exist and the camera moved, and `pick`
  runs only when somebody listens to it. It uses the viewer's per-layer grid index (cost follows
  the cells under the cursor, well under a millisecond on 100 000+ shapes) and reports the same
  shape, layer, net, hierarchy path and point as an exact ray cast against the drawn geometry.
* A colour layer recolours only the shapes it names (plus the viewer's own highlighted shapes);
  all other shapes keep their colours in the buffers and are faded while drawing when `dimOthers` is set.
* On a resting camera without a GPU, a new selection, heat map or `dimOthers` redraws only the shapes concerned
  over a stored picture of the layout. Colour the shapes that carry a value and let `dimOthers` treat the rest:
  colouring everything turns this off. `window.__VL3D_STATE.idleRender` is false while the camera flies, a
  frame is waiting or the motion preview is shown.
* `shapeScalars` fills two typed arrays and asks the viewer for one colour pass. On a software
  renderer (SwiftShader, no GPU) colouring 100 000 shapes takes about 35–60 ms including the
  viewer's colour pass; the host part alone is about 10–30 ms in Node.
* Overlay groups are ordinary three.js objects; batch them (instancing, merged geometry) for large
  counts and call `api.requestRender()` after changes.

## Electrical technology data

Layer profiles may carry optional `conductivitySPerM`, `sheetResistanceOhmSq`,
`resistancePerCutOhm`, `cutSizeUm` and a free-form `electrical` object per layer, and
`dielectrics` / `substrate` / `electricalExtras` at the top level; `kind: "marker"` layers are
accepted, hidden and never traced. See
[LAYER_PROFILES.md](LAYER_PROFILES.md#optional-electrical-data). They reach
`api.stack.layers()[].electrical`, `api.stack.dielectrics()`, `api.stack.substrate()` and
`api.stack.extras()`; `api.stack.profileSource()` gives a local backend the profile file itself.

## Behaviour notes

Details worth knowing when you write an extension:

1. `layout.data()` returns the raw layout as loaded; the viewer's normalised copy is the new
   `layout.viewData()`. Shape indices are the same in both.
2. `hover` is emitted with the `pick` payload and `null` on leaving geometry.
3. `pick` adds `ctrlKey` (also true for Meta), `pin` and `pickMs`; hit fields are `null` on empty
   space; it fires for left and right clicks without drag.
4. `selection.get()` adds `shapeIndex` when a single shape record is selected; `traceStatus` also
   reports `'running'`.
5. `trace.physical` does not change the viewer's selection; it accepts `signal`; a `shapeIndex`
   seed uses the shape's own geometry as a synthetic pin figure; `diagnostics` is
   `{ reason, warnings, seedComponentCount }`.
6. `camera.set(..., { animate })` is always instant; in `camera.flyTo`, `padding` is
   a total fraction of the box and `animate` defaults to `true`.
7. `overlay.label(name, …)` keeps one label per name (a second call replaces the first).
8. `shapeScalars` / `shapeColors` return `{ applied, … }`; `clearShapes` only clears the
   caller's own colouring; `overlay.shapeLayer()` is new. In the Metal style heat-map fills are
   brightened to offset that style's dark surface tint (edges are not), so a map reads similarly
   in Metal and Studio.
9. `overlay.colormap()` also returns `lut`; `css()` takes an optional direction.
10. `stack.fromWorld()` is new.
11. `ui.panel` defaults to the inspector; `ui.selectionAction` returns `{ remove }`.
12. `api.ready` exists on every API object, not only `window.VL3D`.
13. `backend.json(path)` without a body issues `GET`.
14. `/api/extensions` adds `apiVersion` and `rejected`; `/api/layouts/source` returns
    `{ key, path }` and also knows the bundled example. The proxy limit is 256 MiB; credentials
    and origin headers are not forwarded; static routes refuse dot-files.
15. The manifest `entry` defaults to `web/plugin.js`; `apiVersion` defaults to 1;
    `backend.healthPath` is optional.
16. A module's `deactivate()` is called when its plugin is switched off; otherwise extensions live as long as the page.
17. Also available: `camera.ray()`, `camera.object()`,
    the `camera:motion` event, `extensions.list()/get()`, `hierPathExact` (and `hierPath`
    defined as subtree), multi-line labels and `offsetPx`, array input to `fromWorld`, and the
    overlay draw order (`renderOrder` 10).
18. `pick` carries the pointer's `clientX`/`clientY` (added for probes on overlay objects such as
    field slices, which the host's raycast does not see).
19. Added later for backend-driven extensions: `layout.instances()`, `layout.labels()`,
    `stack.extras()`, `stack.profileSource()` and `GET /api/profiles/source`, the `{python}` and
    `{extensionDir}` backend placeholders, and free-form `electrical` objects in
    `stack.layers()[].electrical`.
20. Added in 1.2.0 with the find and view tools: `selection.selectNets()` and the `view`
    namespace. The viewer's hover tooltip and the `hover` event share one pick per pointer position.
21. Modes, services, excitation and deep links: `api.services.has()` is also
    true for names a lazy extension declares; `excitation.forNet()` results carry `locatedBy`; the
    excitation error code is `VL3D-E2025` with `error.field`; mode panels live in the inspector; the
    reference lazy example is `examples/extension-hello/lazy-mode/` (a separate mount, so the startup
    example keeps working unchanged).
22. Added in 1.3.0: `overlay.shapeOpacity`, `overlay.points`, `overlay.arrows`, `ui.kit`, `ui.settings`, `ui.tasks`, `plugins`,
    `backend.service` and the event `plugins:changed`. `modes.list()` entries carry the plugin's name in `plugin`, and
    modes of one plugin are listed together.
23. Engine services: `api.passives` and `api.tech` are the same objects for every extension and for
    `window.VL3D` (their data is not namespaced by extension). `api.passives` is independent of the older
    `passives` *service* of the built-in EM extension, whose records are one per winding.

## Viewer integration

`public/src/extension-host.js` implements the API. `public/src/viewer-next.js` hands it one
bridge object (getters and callbacks over its live state) and calls a few hooks, each marked
`// extension-host hook`:

| Hook | Where | Purpose |
|---|---|---|
| `attachViewer({...})` | after the orbit controls are created | the bridge (layout, layer meta, coordinate helpers, selection, camera, colour override) |
| `setShapeTransparency(levels, indices)` (bridge) | `viewer/colors.js` | per-shape opacity in the byte the selection outline's mask uses; the surface shader drops that share of the pixels |
| `shapeColorOverride(record, base, target, fill)` | top of `styledRecordColor` | heat-map / explicit shape colours in the normal record colour pass |
| `hooks.layoutCleared()` / `hooks.layoutLoaded()` | `activateLayout`, before `clearLayoutScene` / before returning | `layout:cleared` / `layout:loaded` |
| `hooks.layoutLoaded(changed)`, `hooks.layoutReloaded({ changed })` | `viewer/reload.js`, after the view was restored | `layout:reloaded` |
| `hooks.inspectorUpdated()` | `updateAllColors`, after `updateInspector` | `selection:changed`, extension selection actions |
| `hooks.pick(event, pin)` | `SimpleOrbitControls.onPointerUp` (click without drag) | `pick` |
| `hooks.layersChanged()` | `updateLayerVisibility`, Wires switch | `layers:changed` |
| `hooks.viewChanged()` | Z-scale preview and commit, `applyRenderStyle`, theme change | `view:changed`, label re-placement |
| `hooks.afterRender()` | `renderFrame` | label placement, `camera:changed` |
| `hooks.beforeRender(fastMode)` | `renderFrame`, before `renderer.render` | `hideWhileMoving` groups follow the fast motion preview; `camera:motion` |
| `hooks.boot()` / `hooks.viewerReady()` | `main()` | extension loading, `api.ready` |
