# Layout 3D Viewer (VL3D)

[中文说明](README.zh-CN.md)

Hierarchy-aware 3D viewer for IC layouts: open JSON, GDSII or OASIS files (and, optionally, Virtuoso OA libraries), turn the layout to see metal hidden in plan view, split the stack by layer, find pins, submodules and nets from one search box, and see how far an inductor's magnetic field reaches. MIT licensed, runs locally. Product page: [rf-fieldwork.com/layout](https://rf-fieldwork.com/layout/).

![Magnetic field around an LC VCO's inductor as three translucent shells, and a contour slice through two coils driven in anti-phase](docs/screenshots/web-field.webp)

*Browser client. Left: estimated field shells around the inductor of an LC VCO layout (about 124k shapes; library, device and layer names made generic, layer stack made up). Right: a contour slice through the bundled `twin-coils` example. Two cropped captures side by side.*

## What it does

- Opens schema-v2 layout JSON (`.json` / `.json.gz`) and GDSII / OASIS stream files (gdstk first, KLayout as an optional fallback), with an optional layer-map / layer-profile file that you provide.
- Shows the layout as a rotatable 3D scene with a real perspective camera, a manual Z display scale and fast preview while dragging.
- Hierarchy explorer: search and highlight instances and masters, per-level pins, per-layer visibility and an Instances / Wires + vias switch.
- One find box for pins, modules, nets, text labels, layers and master cells: fuzzy matching (`vddcore` finds `VDD_CORE`), `*`/`?` wildcards and `p:` `m:` `n:` `t:` `l:` `c:` prefixes; arrow keys preview the result in 3D before you commit, Enter flies there, Ctrl+Enter adds nets in distinct colours with removable legend chips.
- Pointing: hover shows layer · net · module · size, a click selects the net (double click: the module, Alt+click: the next shape down), a right-click menu solos or hides the layer; off-screen arrows, a top-view minimap and floating module names keep you oriented.
- Section plane (`S`) at any angle with filled, layer-coloured cut faces, placed across the selected net with one click. The section ruler gives layer thickness, z range, gaps, conductor widths and spacings, and measures between two points, always in physical µm.
- Layer explode (`E`), module isolation (`I`), a still-frame selection outline, saved views and shareable view links.
- *View options*: one switch and a cost class for every optional visual feature. A feature that is off costs nothing; without a GPU a low-resource preset is chosen automatically.
- *Metal* and *Studio* render styles (Studio is flat and bright, for presentations and light backgrounds); vias draw no outlines by default to keep dense layouts clean.
- Pin tracing: **Physical geometry** follows touching conductors through declared via endpoints (no net names needed); **Named nets** follows hierarchy-scoped net names. Incomplete or truncated results are labelled as such.
- Pin labels keep the original name and show layer, figure number and instance path; *Locate pin*, *Fit routes*, *Module* and *Back* are separate view actions.
- Native Tk/OpenGL desktop client and a browser client (`public/`) that share the same colour palette; screenshots of the 3D view can be saved as PNG or copied to the clipboard (Linux: needs `wl-copy` or `xclip`).
- Embeddable 3D preview for other Tk programs (polygons, vias and pins in; 3D with pin labels out): see [docs/EMBEDDING.md](docs/EMBEDDING.md).
- Extension API for the browser client: other tools read the layout and layer stack, colour shapes by a value with a legend, add 3D overlays, labels, panels, buttons and analysis modes, and reach their own local backend through the server (`vl3d web --extension DIR`); see [docs/EXTENSION_API.md](docs/EXTENSION_API.md).
- Plugins: install analysis plugins in a directory, switch them on and off in the viewer, and let several share one local backend; see [docs/PLUGINS.md](docs/PLUGINS.md).
- *Analysis ▾ → Skin depth & magnetic field* (browser): finds inductors and transformers by name, or takes the ones you select; lists skin depth, t/δ and R_ac/R_dc per metal layer at a chosen frequency; shows a magnetostatic estimate of the field around the coils as 3D shells, a volume or a contour slice; and lists the modules, devices or nets inside a |B| keep-out threshold (CSV/JSON export). Currents can come from an excitation file. See [docs/EM_OVERLAY.md](docs/EM_OVERLAY.md) and [docs/EXCITATION.md](docs/EXCITATION.md).
- Optional OA workflow: choose an OA library and open a cell directly (needs your own Cadence environment, see below).

## Screenshots

| | |
|---|---|
| ![Keep-out list next to the located switch cell, and a skin-depth table next to the coil cross-section](docs/screenshots/web-keepout.webp) | ![Four nets selected in four colours with removable chips, outline, pin names and minimap](docs/screenshots/web-nets.webp) |
| **Keep-out check and skin depth**: what sits in the strong field, and δ per layer | **Several nets at once**: one colour each, legend chips, pin names, minimap |
| ![Cut face with layer heights, conductor widths, spacings and a two-point measurement](docs/screenshots/web-section.webp) | ![Layers pulled apart, each labelled with its name and z range](docs/screenshots/web-explode.webp) |
| **Section ruler** (`S`): thickness, gaps, widths, spacings and *Measure on the cut* | **Explode** (`E`): layers pulled apart with their z range |
| ![View options panel with cost classes, and the Analysis menu set to Off](docs/screenshots/web-options.webp) | ![Layout turning: outlines while it moves, solids when it stops](docs/screenshots/web-orbit.webp) |
| **View options and Analysis switcher**: everything optional can be off | **Fast motion preview**: outlines while moving, solids at rest |
| ![Typing N_G in the find box lists pins and nets by kind](docs/screenshots/web-find.webp) | ![N_GMD found: the camera flies to the inductor leg, a light column marks the pin and the rest fades](docs/screenshots/web-pin.webp) |
| **Find box** (`/`): pins, submodules and nets, grouped by kind | **Pin found**: camera flight, light column and ring, focus fade |
| ![SW3 found: the switch transistor is outlined and its own pins are listed](docs/screenshots/web-module.webp) | ![Physical-geometry trace from N_GMD highlights 3623 connected shapes](docs/screenshots/web-net.webp) |
| **Submodule found**: outline box, its own pins in the inspector | **Net / trace**: by net name, or by physical geometry from a pin |
| ![Layer list in stack order with the Z spacing stretched](docs/screenshots/web-layers.webp) | ![One view in three looks: Studio dark, Metal, Studio light](docs/screenshots/web-styles.webp) |
| **Layer stack**: list in process order, per-layer toggles, Z stretch | **Looks**: Studio (dark / light) and Metal |

The VCO layout in these pictures is not part of the repository; its names were made generic and the layer stack is made up. The section-ruler picture uses synthetic geometry. Some pictures are cropped captures placed side by side.

The native desktop client is shown in `docs/screenshots/01–06` with the bundled synthetic example.

## Requirements

- Node.js 18 or newer (launcher and local backend) and Python 3.6 or newer with Tk.
- Native client Python packages (installed into a private virtual environment by `vl3d setup --native --install`): `numpy`, `ijson`, `gdstk`, `PyOpenGL`, `pyopengltk` (pinned in `requirements-native.txt`).
- An X11/OpenGL desktop session for the native client; a WebGL 2 browser for the browser client.
- **Optional**: Cadence Virtuoso with its license and your own PDK for OA libraries; KLayout for the stream fallback parser. None of these are needed for JSON / GDS / OASIS files or for the bundled example. Cadence, PDKs, licenses and real layouts are **not** distributed with this repository.

## Install / Quick start

```bash
git clone <this repository> layout-3d-viewer && cd layout-3d-viewer
./bin/vl3d doctor                       # diagnose Node, Python, Tk, display
./bin/vl3d setup --native --install     # private Python environment under $XDG_DATA_HOME/vl3d
./bin/vl3d gui --no-oa                  # no Cadence needed
```

In the window click **Load example**. It opens `examples/octagon-inductor.json`, a fully synthetic octagonal inductor (regenerate it with `python3 tools/make_example_inductor.py`). Select the `UNDERPASS` module, then pin `P2`: the trace follows the M5 underpass through the V5 via array into the M6 spiral (6 shapes).

For the browser client run `./bin/vl3d web --no-oa` and open the printed address. *Examples* lists the bundled layouts; with *Octagon inductor* or *Twin coils* open, choose *Analysis ▾ → Skin depth & magnetic field*.

`node_modules` is not part of the repository and is not needed to run the viewer. Developers who want the browser regression tests run `npm ci` (this installs only `playwright-core` from `package-lock.json`; no browser is downloaded). Layout files can be opened with **Open file** or any `.json`, `.gds`, `.oas` path in *Load setup*. More install details are in [docs/INSTALL.md](docs/INSTALL.md), usage in [docs/USAGE.md](docs/USAGE.md).

### Your own layer profile

A layout file carries layer names or GDS layer/datatype numbers, not their meaning. The repository ships only a name-based `profiles/generic.json` and a **fictional** `profiles/example-process.json`. For a real technology, supply your own profile or layer map (field *PDK profile JSON* / *Layer map JSON* in *Load setup*, or `VL3D_PDK_PROFILE`, `VL3D_PDK_PROFILE_DIR`, `VL3D_STREAM_LAYER_MAP`). Format and behaviour: [docs/LAYER_PROFILES.md](docs/LAYER_PROFILES.md).

## Using with Cadence

OA loading is optional and needs your own environment. Provide, in *Load setup* / *Advanced*, in the config file (`vl3d.config.example.json` shows every key), or via environment variables:

- the OA library or the project directory containing `cds.lib` (`VL3D_LIBRARY`, `VL3D_CDS_LIB`),
- a Cadence environment script that puts `virtuoso` on `PATH` (`VL3D_CADENCE_ENV`, `VL3D_VIRTUOSO`),
- your license setting (`CDS_LIC_FILE` / `LM_LICENSE_FILE`, passed through unchanged),
- your technology profile as described above.

OA libraries are opened read-only; results are cached under `$XDG_CACHE_HOME/vl3d`. The OA mode refuses to run as root. Start with OA disabled using `--no-oa`.

## CLI for agents

```bash
./bin/vl3d doctor [--json] [--library PATH] [--cds-lib FILE] [--cadence-env FILE] [--virtuoso FILE] [--python FILE]
./bin/vl3d setup [--write] [--native --install] [--library PATH]
./bin/vl3d gui [--no-oa] [--root PATH] [--config FILE]     # native client
./bin/vl3d web [--no-oa] [--host HOST] [--port PORT]        # browser client
./bin/vl3d web --extension examples/extension-hello          # browser client with an extension mounted
./bin/vl3d web --plugins examples/plugins                    # with every plugin in a directory (docs/PLUGINS.md)
python3 tools/import_stream_layout.py chip.gds --output chip.json --library STREAM --top TOP
python3 tools/make_example_inductor.py [output.json]
npm test                                                     # unit and integration tests (no EDA tools)
```

`doctor --json` prints machine-readable diagnostics with stable `VL3D-E####` error codes (see [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)). Configuration priority: command line, `VL3D_*` environment, user XDG config, project config, auto-detection.

## Limitations

- Not a DRC, LVS, parasitic-extraction or sign-off tool. Physical tracing uses confirmed via endpoints and real planar contact; ambiguous, truncated or cancelled results are reported as incomplete.
- Layer stacks without calibrated Z/thickness data are drawn as approximations and the interface says so. Display Z scaling never changes the data.
- GDSII / OASIS carry no net, terminal or pin semantics; unless you supply a pin-annotation file only geometry and hierarchy are available ([docs/PIN_ANNOTATION.md](docs/PIN_ANNOTATION.md)).
- Layout JSON must already be in micrometres ([docs/LAYOUT_JSON.md](docs/LAYOUT_JSON.md)).
- The screenshot buttons capture the 3D scene without the pin label overlay. Clipboard copy is Linux-only and needs `wl-copy` or `xclip`; otherwise use *Save screenshot*.
- The magnetic field is a magnetostatic estimate from the DC current distribution, without substrate eddy currents or proximity effect. Use an EM solver for sign-off. Passive devices are recognised by name; others must be added by hand, and without pins their ports are guessed.
- Performance was measured with software rendering only and has not been verified on a machine with a GPU.
- The analysis, section, find and view tools of 1.2 are in the browser client. The native client's *approximate stack* notice does not use the conductor-layer accuracy fields yet.
- Text labels imported through the optional KLayout path have not been tested with a KLayout build that reads GDS.
- Developed and tested on Linux; Windows and macOS are untested.

## Not included in this repository

The following are not part of this repository:

- A layer profile or stream layer map for your process. Only `profiles/generic.json` and the fictional `profiles/example-process.json` ship; write your own as described in [docs/LAYER_PROFILES.md](docs/LAYER_PROFILES.md).
- Your Cadence Virtuoso environment, OA libraries and licences, needed only for OA loading.
- The VCO layout shown on the product page (`VCO_demo`). The repository's examples are synthetic.

If you need one of these, or an example for your setup, please open a [GitHub issue](https://github.com/chloeyntu-byte/layout-3d-viewer/issues); the maintainer will reply there.

## RF-FIELDWORK

- Lab home (all tools, narrated films and progress): https://rf-fieldwork.com/?lang=en
- This tool's page (with a narrated film): https://rf-fieldwork.com/layout/?lang=en

Other open-source tools:

- [Flux Studio](https://github.com/chloeyntu-byte/flux-studio): parametric RF passives, EMX sweeps, multi-objective search and SNPFit
- [Tank Scan Lab](https://github.com/chloeyntu-byte/tank-scan-lab): LC tank scans (f0, Rp, gm, startup margin, loss shares), capacitor-array C/Q and resonance
- [VCO ISF Explorer](https://github.com/chloeyntu-byte/vco-isf-explorer): ISF, flicker-noise up-conversion and phase-noise contributions
- [Crescendo](https://github.com/chloeyntu-byte/crescendo): automatic device-size optimization inside Cadence Maestro
- [VCO Design Studio](https://github.com/chloeyntu-byte/vco-design-studio): five literature LC VCO topology families, packaged schematics and native export

## License

MIT, see [LICENSE](LICENSE). The bundled Three.js build keeps its own MIT notice ([NOTICE](NOTICE)).

