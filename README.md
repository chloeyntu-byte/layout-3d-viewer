# Layout 3D Viewer (VL3D)

[中文说明](README.zh-CN.md)

A 3D engine for IC layouts. Open JSON, GDSII or OASIS files (and, optionally, Virtuoso OA libraries), turn the layout to see metal hidden in plan view, find pins, submodules and nets from one search box, cut it, pull the layers apart, and trace a net through its vias. Analysis comes from [plugins](#plugins): parasitics, currents, magnetic fields, or your own. MIT licensed, runs locally. Product page: [rf-fieldwork.com/layout](https://rf-fieldwork.com/layout/).

![An oscillator layout in 3D with four nets in four colours: the coil, the supply line around it and the bank below; hierarchy and nets on the left, inspector on the right](docs/screenshots/web-overview.webp)

*Browser client with the example "LC oscillator with currents", which comes with the Iprobe plugin. Four nets are selected, each in its own colour.*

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
- Engine services every plugin shares: inductors and transformers with their windings and ports (*Inspector → Passives*), one technology table with materials, conductivity and current limits (*Layers → Technology…*), and terminal currents from a file or a simulation ([docs/EXCITATION.md](docs/EXCITATION.md)).
- Plugin platform: install analysis plugins in a folder, switch them on and off in the viewer, and let several share one local backend ([docs/PLUGINS.md](docs/PLUGINS.md)). Plugins and scripts use the same API: read the layout and layer stack, colour shapes by a value, draw point clouds, arrows and labels, add tables, forms and analysis modes ([docs/EXTENSION_API.md](docs/EXTENSION_API.md)).
- Optional OA workflow: choose an OA library and open a cell directly (needs your own Cadence environment, see below).

## Plugins

The viewer has no analysis of its own. Three official plugins add it, each as entries of the *Analysis ▾* menu:

![Layout 3D Viewer is the engine; RCprobe, Iprobe and EMprobe add analysis to it; RCprobe and Iprobe share the Python backend probecore; EMprobe runs in the browser only](docs/suite.svg)

| Plugin | What it does |
|---|---|
| [**RCprobe**](https://github.com/chloeyntu-byte/vl3d-rcprobe) | parasitic capacitance and resistance: a table per net, and the strongest coupling neighbours of the selected net in 3D |
| [**EMprobe**](https://github.com/chloeyntu-byte/vl3d-emprobe) | the magnetic field around inductors and transformers as a point cloud, shells or a slice; how much of each line's width the skin depth uses; a keep-out list |
| [**Iprobe**](https://github.com/chloeyntu-byte/vl3d-iprobe) | currents from a transient simulation mapped onto the layout, and current density per line width against each layer's limits |

They are quick engineering estimates for layout iterations, not sign-off tools. Each has a repository of its own, so take the ones you need; RCprobe and Iprobe share a small Python package, [probecore](https://github.com/chloeyntu-byte/vl3d-probecore). The commands below put the viewer, a Python environment and all three into the current folder and start the viewer. They need git, Node.js 18 and Python 3.6 or later. Paste them into `bash` (type `bash` first if you use csh or tcsh); leave out the first line and set `VL3D` to your `bin/vl3d` if you have the viewer already.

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

Later, start it with `layout-3d-viewer/bin/vl3d web`. RCprobe and Iprobe run in one Python process; EMprobe runs in the browser alone. scipy is optional: without it the resistance of the largest supply nets takes a second or two longer, and the very largest get a reason instead of a value. For computers without internet access see the [README of probecore](https://github.com/chloeyntu-byte/vl3d-probecore#everything-at-once). *Analysis ▾ → Manage plugins…* shows what is installed and why something does not start.

| RCprobe | Iprobe | EMprobe |
|---|---|---|
| ![One net with its capacitance, resistance and five strongest couplings, each labelled in 3D](docs/screenshots/web-rcprobe.webp) | ![The whole layout coloured by share of the current limit, with a table of all nets below](docs/screenshots/web-iprobe.webp) | ![The magnetic field around the coil as a cloud of coloured points](docs/screenshots/web-emprobe.webp) |

*The three official plugins on the same example.*

## Screenshots

| | |
|---|---|
| ![Left: the Examples menu with an example that comes with the Iprobe plugin. Right: the Analysis menu with the modes of EMprobe, RCprobe and Iprobe](docs/screenshots/web-menus.webp) | ![Two rows in the lower right of the picture: a full extraction at 50 % and a testbench simulation at 50 %, each with a Cancel button](docs/screenshots/web-tasks.webp) |
| **Examples and Analysis menus**: plugins bring their own examples and modes | **Tasks**: everything that takes time has a row with its real progress |
| ![Technology window: per plugin, which results rest on placeholders; for RCprobe a list of the values that are missing, each with a Fill in button](docs/screenshots/web-technology.webp) | ![View options panel, each option with a sentence and a cost mark](docs/screenshots/web-options.webp) |
| **Technology window**: what is missing for which result, and where to fill it in | **View options**: everything optional can be off, with what it costs |
| ![Typing out in the find box lists pins, nets and modules by kind](docs/screenshots/web-find.webp) | ![Trace from pin IN: eight connected shapes on three metals, the rest dimmed](docs/screenshots/web-trace.webp) |
| **Find box** (`/`): pins, modules, nets, labels, layers and master cells | **Physical trace** from a pin through its vias, in the bundled `physical-trace` example |
| ![Section through the oscillator with layer thicknesses, heights and sheet resistances on the left and widths and spacings on the cut](docs/screenshots/web-section.webp) | ![Layers pulled apart, each labelled with its name and z range](docs/screenshots/web-explode.webp) |
| **Section ruler** (`S`): thickness, gaps, widths, spacings and *Measure on the cut* | **Explode** (`E`): layers pulled apart with their z range |
| ![Four nets selected in four colours with removable chips, outline, pin names and minimap](docs/screenshots/web-nets.webp) | ![One view in three looks: Studio dark, Metal, Studio light](docs/screenshots/web-styles.webp) |
| **Several nets at once**: one colour each, legend chips, pin names, minimap | **Looks**: Studio (dark / light) and Metal |

Most pictures show the synthetic examples of the viewer and of the Iprobe plugin. The testbench in the task picture ran with a stand-in for the simulator. The VCO layout in the last three (explode, several nets, looks) is not part of the repository; its names were made generic and the layer stack is made up. Some pictures are cropped captures.

The native desktop client is shown in `docs/screenshots/01–05` with the bundled synthetic example.

## Requirements

- Node.js 18 or newer (launcher and local backend) and Python 3.6 or newer with Tk.
- Reading GDSII / OASIS and tracing connections: the Python packages `gdstk`, `numpy` and `ijson`. The commands above and the native environment below have them.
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

For the browser client run `./bin/vl3d web --no-oa` and open the printed address; the environment made above also reads GDS files for it. *Examples* lists the bundled layouts. To see what a plugin looks like, start it with `--plugins examples/plugins` and choose one of the two example modes under *Analysis ▾*.

`node_modules` is not part of the repository and is not needed to run the viewer. Developers who want the browser regression tests run `npm ci` (this installs only `playwright-core` from `package-lock.json`; no browser is downloaded). Layout files can be opened with **Open file** or any `.json`, `.gds`, `.oas` path in *Load setup*. More install details are in [docs/INSTALL.md](docs/INSTALL.md), usage in [docs/USAGE.md](docs/USAGE.md).

### Your own layer profile

A layout file carries layer names or GDS layer/datatype numbers, not their meaning. The repository ships only a name-based `profiles/generic.json` and a **fictional** `profiles/example-process.json`. For a real technology, supply your own profile or layer map (field *PDK profile JSON* / *Layer map JSON* in *Load setup*, or `VL3D_PDK_PROFILE`, `VL3D_PDK_PROFILE_DIR`, `VL3D_STREAM_LAYER_MAP`). Format and behaviour: [docs/LAYER_PROFILES.md](docs/LAYER_PROFILES.md).

## Using with Cadence

OA loading is optional and needs your own environment. Provide, in *Load setup* / *Advanced*, in the config file (`vl3d.config.example.json` shows every key), or via environment variables:

- the OA library or the project directory containing `cds.lib` (`VL3D_LIBRARY`, `VL3D_CDS_LIB`),
- a Cadence environment script that puts `virtuoso` on `PATH` (`VL3D_CADENCE_ENV`, `VL3D_VIRTUOSO`),
- your license setting (`CDS_LIC_FILE` / `LM_LICENSE_FILE`, passed through unchanged),
- your technology profile as described above.

OA libraries are opened read-only; results are cached under `$XDG_CACHE_HOME/vl3d`. After an export a `virtuoso -nograph` stays ready for 10 minutes, so that the next one takes seconds; it holds one license and can be switched off, and `tools/vl3d_push.il` sends layouts from your own Virtuoso instead. Virtuoso is never started as root ([docs/USAGE.md](docs/USAGE.md)). Start with OA disabled using `--no-oa`.

## CLI for agents

```bash
./bin/vl3d doctor [--json] [--library PATH] [--cds-lib FILE] [--cadence-env FILE] [--virtuoso FILE] [--python FILE]
./bin/vl3d setup [--write] [--native --install] [--library PATH]
./bin/vl3d gui [--no-oa] [--root PATH] [--config FILE]     # native client
./bin/vl3d web [--no-oa] [--host HOST] [--port PORT]        # browser client
./bin/vl3d web --extension examples/extension-hello          # browser client with an extension mounted
./bin/vl3d web --plugins examples/plugins                    # with every plugin in a directory
./bin/vl3d plugins [list|add DIR|remove DIR|enable ID|disable ID|doctor]   # installed plugins (docs/PLUGINS.md)
python3 tools/import_stream_layout.py chip.gds --output chip.json --library STREAM --top TOP
python3 tools/make_example_inductor.py [output.json]
npm test                                                     # unit and integration tests (no EDA tools)
```

`doctor --json` prints machine-readable diagnostics with stable `VL3D-E####` error codes (see [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)). Configuration priority: command line, `VL3D_*` environment, user XDG config, project config, auto-detection.

## Limitations

- Not a DRC, LVS, parasitic-extraction or sign-off tool, with or without plugins. Physical tracing uses confirmed via endpoints and real planar contact; ambiguous, truncated or cancelled results are reported as incomplete.
- Layer stacks without calibrated Z/thickness data are drawn as approximations and the interface says so. Display Z scaling never changes the data.
- GDSII / OASIS carry no net, terminal or pin semantics; unless you supply a pin-annotation file only geometry and hierarchy are available ([docs/PIN_ANNOTATION.md](docs/PIN_ANNOTATION.md)).
- Layout JSON must already be in micrometres ([docs/LAYOUT_JSON.md](docs/LAYOUT_JSON.md)).
- The screenshot buttons capture the 3D scene without the pin label overlay. Clipboard copy is Linux-only and needs `wl-copy` or `xclip`; otherwise use *Save screenshot*.
- Passive devices are recognised by name; others must be marked by hand, and without pins their ports are guessed. The limits of each plugin's estimates are in its own documentation.
- Performance was measured with software rendering only and has not been verified on a machine with a GPU.
- Without a GPU, drawing a large layout anew blocks the page for as long as that one picture takes (seconds for some 100,000 shapes and more): after a turn of the view, a change of the window size or *Wide view*, and after a reload that changed too much to be updated in place. A row in the lower right says so before. Selections, heat maps and small reloads are drawn over the stored picture and are not affected.
- Plugins and the section, find and view tools are in the browser client. The native client's *approximate stack* notice does not use the conductor-layer accuracy fields yet.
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

