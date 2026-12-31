# Plugins

VL3D is an engine: it opens layouts, shows hierarchy, nets, layers and sections, and renders. Analysis comes from plugins.
A plugin is a directory with a manifest, a browser module and, if it needs one, a local backend. This page is
about installing, managing and packaging plugins; what the browser module can do is in
[EXTENSION_API.md](EXTENSION_API.md).

- [The official plugins](#the-official-plugins)
- [Install and manage](#install-and-manage)
- [Write a plugin](#write-a-plugin)
- [Manifest](#manifest)
- [Shared backend service](#shared-backend-service)
- [Server routes](#server-routes)
- [Security](#security)

## The official plugins

| Plugin | Modes | Backend |
|---|---|---|
| [**RCprobe**](https://github.com/chloeyntu-byte/vl3d-rcprobe) | parasitic C and R per net; coupling neighbours | Python, shared |
| [**EMprobe**](https://github.com/chloeyntu-byte/vl3d-emprobe) | magnetic field of coils, skin depth against line width, keep-out list | none, runs in the browser |
| [**Iprobe**](https://github.com/chloeyntu-byte/vl3d-iprobe) | simulated currents on the layout, current density against each layer's limits | Python, shared |

Each is in a repository of its own. RCprobe and Iprobe are Python packages that bring their plugin along; both need
[probecore](https://github.com/chloeyntu-byte/vl3d-probecore), the backend they share. EMprobe is a plugin folder and nothing else.

<!-- check: web rcprobe iprobe emprobe -->
```bash
git clone https://github.com/chloeyntu-byte/layout-3d-viewer
VL3D=$PWD/layout-3d-viewer/bin/vl3d
# a Python environment for the viewer and its plugins; any python3 from 3.6 on
python3 -m venv vl3d-python
PY=$PWD/vl3d-python/bin/python
$PY -m pip install --upgrade pip
$PY -m pip install --only-binary :all: numpy scipy "gdstk<1" ijson
$PY -m pip install git+https://github.com/chloeyntu-byte/vl3d-probecore git+https://github.com/chloeyntu-byte/vl3d-rcprobe git+https://github.com/chloeyntu-byte/vl3d-iprobe
$VL3D plugins add "$($PY -m probecore plugins)"
git clone https://github.com/chloeyntu-byte/vl3d-emprobe
$VL3D plugins add ./vl3d-emprobe
# remember this Python, then start
$VL3D setup --python $PY --write
$VL3D web
```

`probecore plugins` prints the folder pip put the plugins in; a plugin installed later into the same Python shows up there
by itself. `vl3d setup --python FILE --write` makes the viewer remember the interpreter; `vl3d plugins doctor` checks the plugins.

RCprobe and Iprobe share one Python process. It uses the interpreter the viewer uses (`VL3D_PYTHON`, else the configured
one, else `python3`), which needs `numpy`; `doctor` starts it once and says what is missing.

## Install and manage

Register the folder a plugin is in, wherever that is:

```
vl3d plugins add DIR            DIR is a plugin, or a folder of plugins; nothing is copied
vl3d plugins remove DIR         stop using it; its files stay
```

or copy or link the plugin's directory (the one that holds `vl3d-extension.json`) into your plugin folder,
`~/.local/share/vl3d/plugins`. Every sub-directory with a manifest is a plugin. All directories that are searched, in this order:

1. `vl3d web --plugins DIR` (repeatable)
2. `VL3D_PLUGINS=DIR1:DIR2`
3. `"plugins": ["DIR", ...]` in the configuration (relative paths resolve against the project root)
4. folders registered with `vl3d plugins add`
5. your plugin folder, `$XDG_DATA_HOME/vl3d/plugins`, by default `~/.local/share/vl3d/plugins`
6. `plugins` below the data cache (`~/.cache/vl3d/data/plugins`), only for compatibility: clearing the cache deletes it

A `--plugins` directory that holds a manifest itself counts as that one plugin. When two directories hold the same
id, the first one is used and the other is listed as *not used*. `--extension DIR`, `VL3D_EXTENSIONS` and the
`extensions` setting still mount single directories, and win over an installed plugin of the same id; that is
the way to run a development copy.

**In the viewer:** *Analysis ▾ → Manage plugins…* lists each plugin with its version, modes, where it was found,
backend state and last error. Switch it on or off, restart its backend, open its settings. *Rescan* finds new, changed and
removed plugins without restarting the server. Plugins load and unload in the open page.

**On the command line:**

```
vl3d plugins [list]            installed plugins, their state, where each comes from, and the directories searched
vl3d plugins disable ID        switch a plugin off (enable ID: on again)
vl3d plugins doctor            check every manifest and start every enabled backend once
```

All take `--plugins`, `--extension`, `--config` and `--json`. `doctor` exits with 1 when something is wrong and prints the
output of a backend that did not start. A running viewer follows `add`, `remove`, `enable` and `disable` when its page is reloaded.

New plugins are enabled. The ones you switch off and the folders you added are kept in `plugins.json` in the configuration directory
(`~/.config/vl3d`). A mount made with `--extension` can be switched off too, but only until the server restarts.

## Write a plugin

[`examples/plugins/`](../examples/plugins) holds two complete plugins that share one Python backend:

```
examples/plugins/
  shared-service/serve.py                     the backend (standard library only)
  net-table/vl3d-extension.json, web/plugin.js    a table served page by page, with a settings page
  field-points/vl3d-extension.json, web/plugin.js a point cloud, arrows and faded shapes
```

Try them with `vl3d web --plugins examples/plugins`. The smallest useful plugin is a manifest and one module:

```json
{
  "id": "wide-nets", "name": "Wide nets", "version": "0.1.0", "apiVersion": 1,
  "entry": "web/plugin.js", "activation": "lazy",
  "modes": [{ "id": "wide-nets", "title": "Wide nets", "requires": { "layout": true } }]
}
```

```js
export function activate(api) {
  api.modes.register({
    id: 'wide-nets',
    activate(ctx) {
      const { kit } = api.ui;
      const table = kit.table(ctx.dock({ title: 'Nets' }), {
        noun: 'net', rowKey: 'key', rows: api.layout.nets(), sort: { key: 'shapeCount', desc: true },
        columns: [{ key: 'name', title: 'Net', fixed: true, grow: true }, { key: 'shapeCount', title: 'Shapes', kind: 'count' }],
        onSelect: (row) => api.selection.selectNet(row.key, { fly: true }),
      });
      ctx.signal.addEventListener('abort', () => table.destroy());
    },
  });
}
```

Guidelines:

* Use `"activation": "lazy"`. Nothing of the plugin is imported until one of its modes is switched on.
* Do the work in a mode, not at start. The host removes whatever the mode created when it ends.
* Report everything that may take longer than a second with `api.ui.tasks` ([Tasks](EXTENSION_API.md#tasks)): stage, real counts, *Cancel*. Have long
  requests of the backend answer with a job that tells `{ stage, done, total, etaS }`. The start of the backend is reported by the viewer.
* Take tables, forms and states from `api.ui.kit`; they follow the theme, work with the keyboard and look like the
  rest of the viewer.
* Put things where users of the other plugins look for them. **Inspector panel** (`ctx.panel`): where the data comes from, the few
  controls that change the picture, headline numbers, and the details of the one thing that is selected; short, in that order, with
  rarely used options folded away. **Bottom dock** (`ctx.dock`): tables with many rows or more than four columns, plots over time.
  No dock when there is no such table: the picture needs the height. **3D view**: colours with a legend, labels only at the few places
  that matter. Do not repeat the plugin's name in titles; the engine puts it in front. Notes such as *estimate, not sign-off* belong in the panel, not in a
  title.
* Many users have no GPU. Draw static overlays, change values with `update()`, and do not animate.
* When data is missing, say so (*assumed*, *not available*) instead of failing.
* Release timers, workers and `document` listeners on `ctx.signal`. Export `deactivate()` when the module holds something of
  its own outside a mode; it is called when the plugin is switched off.

## Manifest

`vl3d-extension.json`, at most 64 KiB. Unknown fields are ignored.

| Field | Meaning |
|---|---|
| `id` | required; 1–64 characters `[A-Za-z0-9._-]`, starting with a letter or digit |
| `name`, `version`, `description` | shown in the manager; `description` is one line |
| `apiVersion` | `1` |
| `entry` | browser module inside the directory, default `web/plugin.js` |
| `activation` | `"lazy"` or `"startup"` (default) |
| `modes` | `[{ id, title, shortLabel?, description?, order?, requires?: { layout?, backend? } }]`; listed in the *Analysis* menu under the plugin's name, so leave that name out of `title`. `shortLabel` (at most 24 characters) is what the toolbar shows after the plugin's name; a plugin with one mode is shown by its name alone. `description` is one line in the menu |
| `minViewerVersion` | the oldest viewer the plugin works with, such as `"1.3.0"`. An older viewer lists the plugin as *Incompatible*, says which version it needs, and does not load it. Viewers before 1.3 ignore the field |
| `technology` | which of the data entered by hand in the *Technology* window the results follow, beyond values of single layers: `"dielectrics"` (with the substrate), `"roles"` (and `sameAs`), `"connections"` (`lowerLayer`, `upperLayer`), `"widths"` (`rhoVsWidth`). The window marks the rest as *not used yet* by the plugin |
| `examples` | layouts the plugin brings along: `[{ "id": "oscillator", "name", "description", "layout": "examples/oscillator.json", "mode"? }]`, see [Examples](#examples) |
| `provides` | names of services for other plugins |
| `settings` | `true` when the module registers a page with `api.ui.settings()`; shows *Settings* before the plugin is loaded |
| `backend` | see below; without it the plugin runs in the browser only |

## Examples

A plugin can put layouts into the *Examples* menu, where they are listed under its name while it is enabled:

```json
"examples": [
  { "id": "oscillator", "name": "LC oscillator with currents", "description": "A fictional oscillator with a simulated record",
    "layout": "examples/oscillator.json", "mode": "my-mode" }
]
```

`id` is 1 to 40 of `a-z`, `0-9` and `-`. `layout` is a layout JSON (`.json` or `.json.gz`, [LAYOUT_JSON.md](LAYOUT_JSON.md)) inside the plugin's
directory; links that lead out of it are refused. `mode` is started when somebody opens the example from the menu, or with
`?example=` and without `?mode=`. A wrong entry is left out and named in the plugin manager.

To the viewer it is the example `<plugin id>.<id>`: `?example=my-plugin.oscillator`, `GET /api/examples/my-plugin.oscillator`, layout
key `example/my-plugin.oscillator`. `api.layout.sourcePath()` gives the real file, so that a backend finds what lies next to it.

## Shared backend service

A backend is a program the viewer server starts on a free loopback port when the first request needs it. By
default each plugin has its own. Plugins that belong together can share one process, and with it one loaded
layout, one index and one cache, by naming the same `service`:

```json
"backend": {
  "service": "my-core",
  "command": ["{python}", "-m", "mycore.serve", "--port", "{port}"],
  "cwd": "{extensionDir}/../..",
  "healthPath": "/health",
  "env": { "MYCORE_THREADS": "4" }
}
```

* **One process per `service` id.** The first request of any enabled plugin starts it; simultaneous requests wait for the
  same start. It is ready when `healthPath` (default `/health` for a service) answers 2xx, within 30 seconds.
  The answer may name plugins it cannot serve, `{ "packs": { "<plugin>": { "state": "unavailable", "reason": "…" } } }`; the
  manager shows the reason for that plugin while the others keep working.
* **Paths.** A plugin's requests arrive below its id, so plugins cannot collide:

  | In the browser | Server route | The service sees |
  |---|---|---|
  | `api.backend.json('/table', body)` | `/api/ext/<plugin>/table` | `/<plugin>/table` |
  | `api.backend.service.json('/session', body)` | `/api/services/<service>/session` | `/session` |

  Keep what all plugins share (`/health`, `/session`, `/jobs`) at the root.
* **`cwd`** may point above the plugin directory (`{extensionDir}/../..`), so plugins of one repository can use the same
  package. It must stay inside the plugin's repository (the nearest directory above the plugin with a `.git`, or else with a
  `pyproject.toml`, `setup.py` or `package.json`) or inside the plugin directory you named with `--plugins`. Links are resolved
  first: a linked plugin finds its repository, a copied one does not.
* **Write the same `backend` block in every manifest.** The plugin that triggers the start decides how the process is
  started; `vl3d plugins doctor` warns when the blocks differ.
* **Environment**: `VL3D_SERVICE_ID`, `VL3D_EXTENSION_PORT`, `VL3D_SERVER_URL`, plus `env`. `{python}`, `{port}` and
  `{extensionDir}` are replaced in `command` and `env`. A `PYTHONPATH` in `env` is put before the user's own, not instead of it.
* **Request headers**: `X-Forwarded-Prefix` (the route's prefix above) and, for plugin requests, `X-VL3D-Extension: <plugin>`.
* **Errors**: answer with a non-2xx status and `{ "error": { "code", "message" } }`; `api.backend.json` throws it.
* **End of life.** A viewer that is killed cannot stop its backends: let yours end by itself when its parent process changes, as `examples/plugins/shared-service/serve.py` does. Disabling the last plugin that uses a service stops it, as does the end of the server (SIGTERM, then
  SIGKILL after 3 seconds). A service that exits is started again by the next request; until then its state is *Failed*
  with the exit code and the last output. Sessions are lost with the process: on an unknown session, create a new one.
* `"service"` with `"url": "http://127.0.0.1:PORT"` instead of `command` uses a program you started yourself, for example under a debugger.

Without `service`, `backend.command` and `backend.url` work as described in
[EXTENSION_API.md](EXTENSION_API.md#extension-module-and-manifest): the path after `/api/ext/<plugin>` is passed on unchanged and `cwd`
stays inside the plugin.

## Server routes

Loopback and same-origin only, like the rest of the local API.

| Route | Result |
|---|---|
| `GET /api/extensions` | what the page loads: every extension with `enabled`, `plugin` (installed in a plugin directory), `settings` and `backend: { service, state, detail?, external? } \| null` |
| `GET /api/plugins` | the same plus `directory`, `source`, the backend's last output, `directories`, `rejected` and `shadowed` |
| `POST /api/plugins` | `{ "action": "enable" \| "disable" \| "restart", "id" }` or `{ "action": "rescan" }`; answers with the new list. `restart` answers when the backend is ready, or with `VL3D-E8010` |
| `GET /api/plugins/doctor` | `{ checks: [{ id, level: "ok" \| "warning" \| "error", message, hint?, command? }] }`: which Python reads stream files, which traces nets and which runs the plugins, then each plugin; starts no backend |
| `ANY /api/services/<service>/<path>` | proxy to the root of a shared service, while an enabled plugin uses it |

`state` is `stopped`, `starting`, `ready` or `error`. A plugin made for a newer viewer has `incompatible` with the reason; the lists also give
`viewerVersion`.

## Security

A plugin is a program: its module runs in the viewer's page and its backend runs with your account. Install only what you
trust. The server helps with the rest: backends listen on loopback, commands come only from manifests in directories you
chose, plugin files are served only from inside their directory, cross-origin requests are refused, and credentials are not
forwarded to backends.
