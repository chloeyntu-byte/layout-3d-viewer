# Using VL3D

[中文](USAGE.zh-CN.md)

## The first layout

After the installation run `./bin/vl3d gui --no-oa` and click **Load example**. It opens the entirely synthetic octagonal inductor `examples/octagon-inductor.json`; no Cadence, PDK or private data is needed. Select the module `UNDERPASS` and click **P2** in the pin list. The default mode, **Physical geometry**, follows the M5 underpass through the V5 via array into the M6 spiral: 6 shapes.

In the browser client **Examples** has a synthetic physical trace. Select `TRACE/ROUTE` and click pin **IN**: 8 shapes are selected through M1/V1/M2/V2/M3. Lines that cross without a via, real gaps and the hole in a polygon stay unconnected. The same layout is `examples/physical-trace-demo.json`.

## Loading your own layout

The native client has **Open file**, **OA library**, **Load example** and **Load setup**. Open file takes JSON / JSON.gz, GDS / GDSII and OAS / OASIS; OA library takes a library directory or a project with `cds.lib` or `lib.defs`. When there are several libraries or top cells, choose one and go on. Load setup shows what loading needs and what was found automatically.

In the browser click **Load** and choose one of three sources in the same window:

| Source | What you choose | What it needs |
|---|---|---|
| Layout file · browser JSON | a JSON or JSON.gz in the browser's file dialog | no Cadence; an annotated JSON with pins can be opened directly |
| OA library | absolute path of an OA library or project on the computer that runs the viewer | Virtuoso, the Cadence environment, the library definitions and the technology libraries they refer to |
| Local file path · GDS/OAS/JSON | absolute path of a file on the computer that runs the viewer | gdstk or a complete KLayout for GDS/OAS; nothing for JSON |

The cells of an OA library are listed in the Load window; choose one to go on. When you use the viewer from another computer, the paths of OA library and Local file path still belong to **the computer that runs VL3D**. Only browser JSON uses the file dialog of your browser.

`cds.lib`, the Cadence environment, the PDK profile, the layer map and an optional pin annotation file are in the main load settings, as far as the source needs them. Look at Automatic / Selected / Needs input: what was found can stay, what is missing is filled in at that field, and where there are several candidates you choose one. A configured profile says where the data comes from, not that the technology rules are complete. A GDS or OAS file without pins can still be viewed; to trace from ports, prepare a sidecar as described in [PIN_ANNOTATION.md](PIN_ANNOTATION.md).

**Advanced** has only the library name, views, further profile directories, the resource mode, strict and the like. Settings you saved earlier stay in force, so look at the values in the load window when you change projects. Choosing a library for once does not rewrite the site configuration. A normal OA export calls Virtuoso without its window. VL3D itself is MIT-licensed, without activation or account; OA exports use the Cadence environment you have.

**Cancel load** in the native client stops a file import or the compiling of the model and leaves the present model in place. Preparing and exporting OA is one step there and has to be waited for.

JSON has to be in micrometres already. When a notice about nm, dbu or other units appears, convert all of the geometry as described in the [unit contract](LAYOUT_JSON.md); changing the units field alone is not enough.

A JSON file is used with the layer rules it contains; loading does not apply a profile or map to it again. To change the meaning of layer numbers, import the GDS or OAS file again with another map, or use a correct OA export. When loading a new file is cancelled or fails, the old layout and its OA session stay.

### Reloading when a file changes

A layout opened through the local server (a cell of a library, **Local file path**, a bundled example) is read again when its file changes. The status bar says `reloaded 12:03:05`; point at it to see which cells changed. View, layers, the selected net, module or pin (found again by name), the section and the analysis mode with its settings stay. Nothing is reloaded while you turn the view. A file that is still being written is waited for. When it cannot be read (damaged, not valid JSON), the layout on the screen stays, the status bar says `reload failed`, and the next change is tried again.

| Source | Files that are watched | What happens |
|---|---|---|
| Layout JSON (data directory, examples) | the `.json` and its `.json.gz` | read again |
| GDS/OAS/JSON imported with Local file path | the file, and the layer map, PDK profile and pin sidecar used for it | imported with the same settings, then read |
| OA export | the OA files of the layout and its cells, and the exported JSON | while Virtuoso is ready (see below), exported and reloaded by itself; otherwise the status bar says `source changed — refresh`, and a click exports |
| Files chosen in the browser or dropped on it, static pages | cannot be watched | no button |

**View options → When the file changes** has **Reload** (default), **Tell me** (only says `file changed — reload`; a click reloads) and **Do not look**. The button in the status bar reloads at any time.

OA layouts follow the library whether they were opened with **Load → OA library**, by address or by bookmark: the server remembers, in its private state directory, which library and settings each layout was last exported with, and uses the configured `cds.lib` when it has no record. When the library is no longer on this computer, the button says `Read export again` and explains that changes in the library cannot be seen; it does not claim to have reloaded.

A reload reads and processes only the shapes that changed. Plugins get the list of these shapes ([EXTENSION_API.md](EXTENSION_API.md#what-changed-in-a-reload)) and work out again only what is affected.

### Exporting OA layouts from the command line

```
tools/export_layouts.sh --lib LIB --cells CELL --cds-lib /project/cds.lib --cadence-env /project/env.sh \
  --profile my-process.json --data-dir /project/vl3d-data
vl3d web --data-dir /project/vl3d-data
```

- Without `--data-dir` it is `~/.cache/vl3d/data`, the default of `vl3d web`. The manifest is always written there, and the cells in it are listed on the start page, in the cell menu and in the **Load** window.
- Run the same command again to update; open pages reload by themselves.
- Hierarchy depth and number of shapes are limited by the resource mode (`VL3D_RESOURCE_MODE`, default `balanced`). A layout that exceeds it is exported with the limits of `large`, with a notice. Limits you set with `--max-depth` and the like are kept; the result and the status bar say which levels and how many shapes are missing.
- The profile is checked before Virtuoso starts. A wrong field is reported at once, with the fields that are allowed.
- `--watch` keeps running and exports again whenever the layout or one of its cells is saved.

### Virtuoso that stays ready, and its license

The first export, in the browser or on the command line, starts a `virtuoso -nograph` that then stays ready: the next export reads only the cells saved since and takes seconds. **While it is ready it holds one Virtuoso license.** It ends after 10 minutes without an export. When `vl3d web` ends, normally or not, it ends a few seconds later, and so does an export in progress, unless the command line used it in that time or another viewer still does.

| To | Do |
|---|---|
| change the time | `oaSessionMinutes` in the configuration, `VL3D_OA_SESSION_MINUTES`, or `export_layouts.sh --session-minutes N` |
| not keep it | set the time to 0, or `export_layouts.sh --no-session` |
| look at it, end it now | `export_layouts.sh --status --cds-lib FILE`, `--stop` (with the same `--cds-lib` and `--cadence-env` as the export) |
| read everything again | `export_layouts.sh --full` |

There is one such process for each user and `cds.lib`, and it accepts requests of that user only. After a change of the technology library or of a PCell itself everything is read again.

### Sending from your own Virtuoso

If you do not want to use another license, or want to see changes that are **not saved yet**, in the CIW (or in `.cdsinit`):

```
load("<directory of VL3D>/tools/vl3d_push.il")
vl3dPush()                                the layout of the current window
vl3dPushSetup(?key "Ctrl<Key>F9")         on a key of the layout editor
vl3dPushSetup(?afterSave t)               after every save
```

The first time the whole layout is described, and Virtuoso does not respond meanwhile (about 6 s for 170 000 shapes). After that only changed cells are, in about 1 s. The layout goes to the viewer's data directory (`~/.cache/vl3d/data` by default), and open pages reload by themselves. Other settings: `?dataDir`, `?cdsLib` (default: `cds.lib` in the current directory), `?profile`, `?python`. The script only reads the layout; it neither saves nor changes it. A helper process (no license; it remembers the last layout) ends when the viewer or this Virtuoso ends, otherwise after 10 minutes without a push.

### OA layouts as root

Virtuoso is not started as root. A viewer that runs as root uses **the account that owns the library directory** for the environment script, Virtuoso and the conversion; the result is checked and then copied into its own data directory. The page works the same. Intermediate files of that account are in `/var/tmp/vl3d-<uid>` (`VL3D_OA_EXCHANGE_DIR` replaces `/var/tmp`), readable only by it and by root. The layout handed over is deleted when the waiting process ends.

`VL3D-E3011` means that the library directory belongs to root, or that its owner cannot read the directory VL3D is installed in (for example below `/root`). Then either

1. start the whole viewer as an ordinary user: `runuser -u OWNER -- vl3d web`, or
2. export as an ordinary user and only view as root (`export_layouts.sh` itself does not run as root): `runuser -u OWNER -- tools/export_layouts.sh … --data-dir DIR`, then choose **Local file path** under **Load** and give the `.json` in `DIR`. After another export the page is updated just the same.

### Layouts of the same name

When a file imported with **Local file path** has the name of a cell that is already in the data directory but is another file, both are kept. The later one gets its file name added, such as `TOP · edited.json`, and each follows its own file. Importing the same file again updates it; when nothing changed it is opened without another import.

## Hierarchy and pins

The tree on the left tells modules apart by their instance path, so two instances of one master can be selected separately. Selecting a module includes the shapes of everything below it; the pin list shows the ports of the selected level. With several modules selected the list keeps the full instance paths, so that pins of the same name can be told apart.

With a module selected you see its pin markers and can start a trace from the list. The default, Physical geometry, connects by the real shapes. To see the net names of the source data switch to **Named nets**: it uses nets within their instance and the port map between levels, and never joins nets of different modules because their names are equal.

To try Named nets open `examples/hierarchy-demo.json`, switch the mode and select A of `DEMO/U1`: it connects to IN at the top and to G of `DEMO/U1/M0`, and not to A of `DEMO/U2`. When you select the module `DEMO/U1/M0`, the pin list shows its own G.

### Physical tracing

The pin panel starts with **Physical geometry**, and selecting a pin starts the trace. It follows contact between the metal polygons and contacts / vias with known lower and upper layers, also through wires without a net name. It stops at device ports: it does not go through a MOS, resistor, capacitor or inductor and so does not join their ports. **Whole layout** traces across the hierarchy; **Selected modules** stays inside the selected modules and what is below them, and says that the result is incomplete when a wire leaves them. A trace can be cancelled at any time, and choosing another pin or layout cancels it, too.

All figures of a port are starting points. When they are not connected, the parts are listed separately with a notice. Trace details / diagnostics show the rules used, what is missing and the limits. Complete results are cached and become invalid when the file or the rules change.

Check it with `examples/physical-trace-demo.json`: IN of `TRACE/ROUTE` reaches 8 shapes on three metals. Lines that cross without a via, real gaps and polygon holes are not connected by mistake. The example is synthetic and needs neither Cadence nor a PDK.

**Limits of the data**: refresh older OA exports; that corrects the outlines of old pathSegs and adds device boundaries and the real via definitions. Without this evidence the result is marked incomplete and is no verified electrical net. GDS/OAS files usually have no pins and devices; add port figures as described in [PIN_ANNOTATION.md](PIN_ANNOTATION.md), or use an OA export. For a JSON of more than 64 MiB that would be sent from the browser, use Open file of the native client. The full contract and its checks are in [NET_TRACING_PLAN.md](NET_TRACING_PLAN.md).

## Finding things

The search field at the top (`/`) looks through pins, modules, nets, text labels, layers and master cells:

- Fuzzy: separators such as `_ - . /` do not matter (`vddcore` finds `VDD_CORE`), and first letters of words work (`bsn` → `bias_n`).
- Wildcards `*` and `?`, and prefixes for the kind: `p:` pin, `m:` module, `n:` net, `t:` text label, `l:` layer, `c:` master, for example `n:OUT*`.
- The head of the list has the total and the number of each kind. The first 6 of each kind are listed, “Show more” opens the rest; matching letters are underlined. An empty field lists what you looked for last in this layout (kept in this browser).
- ↑/↓ moves through the results and lights each one up in 3D at once, without selecting it or moving the camera; an arrow at the edge shows where it is when it is outside the picture. Enter selects it and flies there, Esc closes the list.
- Ctrl+Enter, or the “+” at the right of a row, adds the net or module to the selection. Every net gets a colour of its own, and the legend in the upper left removes them one by one. A query such as `n:OUT*` has “Select all” at the top, also Ctrl+Shift+Enter.
- Text labels (`labels` of GDS/OAS imports) can be found, too. In a layout without pins they rank like pins and are shown in the picture (Appearance → Text labels). A chosen label flies there and gets a flag; click the flag to trace from the shape at that place.

Pointing at things in the picture:

- Hover: layer · net · module path · size (switch: Appearance → Hover info).
- Click: selects the net of the shape. A shape without a net name is selected alone, and the inspector offers **Trace from shape** (it does not trace by itself). Double click selects the module of the shape; Alt+click goes down through the shapes under the pointer; Ctrl+click adds a net.
- Right click (or Shift+F10 with the picture focused): select or add the net, trace from this shape, select the module, show only this layer, hide it, cut here, copy the name.
- An arrow at the edge shows a selected object that is outside the picture; click it to fly there. The small map in the lower left (`M` folds it) shows the density of the layout, the top modules, the present view and the selection; click or drag to go somewhere.
- From far away large modules carry their names; they disappear when you come close. Pins on a selected net get their names on a line.
- Pointing at a row of the tree lights it up in 3D. The path at the top of the inspector selects the modules above. **Only** (`I`) shows just the selected module, **Hide** (Shift+`I`) hides it; `I` or the × in the legend brings everything back.
- **Examples** at the top opens the bundled layouts, and `?example=<id>` in the address goes there directly (`physical-trace`, `octagon-inductor`, `twin-coils`, `hierarchy-demo`, `pin-annotation-layout`).

## Section, explode and views

- **Section** (`S`): a vertical cut. Buttons for X and Y, any direction with Angle, moved with the Position slider or `[` / `]` (faster with Shift). Cut metal is filled in the colour of its layer with fine hatching; the other side stays as a faint ghost (can be switched off), **Flip** keeps that side instead. **Along selection** puts the cut across the middle of the longest straight piece of the selected net, shape or module, which is good for via stacks, layer distances and MOM fingers.
- **Section ruler** (View options → Section ruler, on while cutting): the column at the left has the thickness of each layer, its z range and the dielectric to the metal below, and the sheet resistance if the data has it or a conductivity; approximate heights have “≈”. Widths of the cut conductors and spacings on a layer are written on the cut; what is too small on the screen appears when you zoom in. **Measure on the cut**: click two points for the direct, horizontal and vertical distance (it snaps to edges and layer faces, Esc ends it). All numbers are physical µm; Z is drawn enlarged, by the factor in the label. Look at the cut from the side that was taken away, or press Flip, to see the labels.
- **Explode** (`E`) pulls the layers apart, with a short animation, or at once when your system asks for reduced motion. Tags at the left have the layer names and heights; the “Layer gap” slider adjusts it. Vias stretch between their layers. Only the display changes.
- The selection gets an outline and a glow in a resting picture (Appearance → Outline). When the rest is dimmed, the top metals keep more colour and outline; Depth shading makes lower layers a little darker. All of this is off while the view moves.
- **Saved views** keep the camera, selection, layers, section and isolation under a name; “Link” / “Copy link to this view” copies an address with `viewState`.
- `?` opens the complete list of keys and mouse actions.

## View options

**Appearance & visibility → View options** lists every optional display and interaction feature (outline, dimming, hover, click, right-click menu, names of pins and modules, text labels, small map, arrows at the edge, depth shading, section with its ghost and caps, explode, saved views, edges, quality, via detail, preview while moving). They are grouped, can be filtered by name, and each has a sentence and a mark for its cost: *free* (nothing while unused), *light* (a little while you interact), *frame* (more work for a resting picture). A feature that is off has no listeners, creates no elements or GL objects and takes no part in drawing. The settings are kept in this browser.

Without a GPU **Software-rendering geometry** (Auto by default) draws rectangles and vias in blocks, only the faces towards the camera and only what is in view. Resting pictures are several times faster and look the same except for fine differences at outlines. **Simplify small vias** draws only the top of vias narrower than a given number of pixels; that is a little faster from far away, but distant via columns disappear, so it is 0 (off) by default. With a GPU Auto does not switch this on.

**Fast selection and analysis updates** (Auto by default, only without a GPU): with a resting camera the layout is kept as a picture; selecting another net, changing a heat map, moving through time, dimming the rest or a threshold of a point cloud redraws only the shapes concerned. The picture is made again when the camera, layers or theme change. Transparency, X-ray, wire frame and section ghosts are always drawn completely. The result differs from a full redraw only at outlines and in dimmed shapes, slightly.

**Selection in front** (off by default) draws selected or coloured shapes in front of the metal that covers them, so an inner net below a supply ring or a coil can be seen; among themselves they still cover each other.

**Camera flights** (Auto by default): without a GPU the camera jumps to what you look for instead of flying; On brings the flight back.

- Presets: **Defaults**, **Low resource** (for software rendering without a GPU: no outline and ghosts, at most 8 module names, quality Fast), **All off**. Low resource is chosen, with one notice, the first time the viewer runs in a browser with software rendering; after you changed any option nothing is chosen for you again.
- Address: `?viewOptions=off,minimap=1` (a preset and `id=value` pairs, for this visit only), `?lowResource=1` / `0`.
- The older switches (`#outlineToggle`, `#hoverInfoToggle`, `#edgeDetail`, `#qualitySelect` and so on) keep their ids and are in the matching rows.

## Layers and the picture

Metals, vias, poly / GT and contact / CT are shown. Purposes such as active / DIFF / AA, well, implant, marker and dummy are not shown as conductors. The class follows from the layer name together with its purpose. “All layers” switches on the conductors only; it does not bring back active or wells.

OA layouts use the technology library and named layers first. The layer and datatype numbers of GDS/OAS files have no common meaning across PDKs: when they are not recognised, choose the right PDK profile or stream layer map under **Load / Load setup**. Unknown numbers keep their data, ask for a map and are not taken for metal. Only the generic and the fictional example-process profile come with this repository; use your own for a real process. A profile of yours can have further layer names, the ends of vias and the stack.

Without reliable technology data thickness and distance are approximate. Scaling Z is for looking only and does not change coordinates. The picture is drawn with Z 10× and says so; **Z 1×** in the native client restores true proportions. That only removes the enlargement; it does not turn approximate heights into calibrated ones. Drag with the left button to turn, with Shift, the middle or the right button to move, scroll to zoom; **Fit** shows everything. A fast preview is used while the view moves, details come back when it rests.

## Waits and progress (browser client)

Opening, importing, exporting and reloading a layout, starting the backend of a plugin, redrawing a large layout without a GPU and the calculations of the plugins each have a row in the lower right of the picture: what is being done, which step, how much of it is finished, the time so far, and the time left when it can be told. When it cannot, only the step and the time are shown; no percentage is made up. The small tab below folds the rows and leaves their number. What can be stopped has **Cancel**; a row that failed stays until you click **Dismiss**.

## Technology data and passive devices (browser client)

- **Technology…** (in *Layers* on the left): one table with the thickness, height, material, thick or thin class, conductivity, sheet resistance, resistance per via cut and current limits (average / RMS / peak) of every layer. Click a row and change it in the editor below; **Apply to** changes all layers of a kind at once (all thin copper, for example); an emptied field or **Undo** next to a value brings the original back. Every value says where it comes from: *profile* (layer profile), *yours* (you changed it), *estimate* (a limit estimated from material, thickness and self-heating), *default* (a general value), *assumed* / *derived*. Changes are kept for each technology (profile id) on the computer that runs the viewer and can be exported and imported as JSON. When a guessed value is right, **Confirm** makes it yours. **Limits marked estimate are general values from material and heating, not rules of your process**: change them, or change the assumptions in the notice (allowed heating, chip temperature, thermal conductivity of the dielectric, reference width, pulse length); estimates follow and your values stay. Use the values of your PDK before sign-off; they can also be in the profile under `electrical.limits` (see [LAYER_PROFILES.md](LAYER_PROFILES.md)).
- **Heights and gaps**: a change of *Thickness*, *Height* or *Gap below* (the dielectric to the next wiring layer below) moves only this layer and its vias; with *Layers above: Move along* what is above moves, too. Where the layout has no real heights, those of the layers can be typed in any order: each one that is typed holds, and layers still without one are drawn between them in the order of the stack. Layers that overlap or lie against that order are listed under *to check* at the top of the window. The picture is drawn at these heights as well: when the window is closed if the layout only had placeholder heights, and with **Draw at these heights** if it had real ones.
- **Dielectrics**: thickness and permittivity of every dielectric, and the substrate. Without data a set can be laid out automatically and then changed one by one.
- **Layer roles**: what each layer of the layout is (metal, via, contact, poly, diffusion, marker, ignore), or that it is the same as another. For a GDS without any technology data a stack can be made here by hand: first the role of every layer, then thickness and gap of the metals from the bottom up, then the two layers each via connects, and the dielectrics at the end. **Save as layer profile** makes a profile of it that later imports can use.
- The top of the window lists, for each plugin, which results still rest on placeholders; open an entry to see what is missing and go there.
- **Passives** (inspector on the right, folded at first): the inductors and transformers with their ports and taps; click to go there. They are found by name. To correct that, right-click in the picture or in the tree and choose **Mark … as inductor / transformer** or **Unmark …**; it is kept for the layout. **Export / Import…** carries the marks to another browser or computer.

## Analysis plugins (browser)

The viewer has no analysis of its own; the modes in the **Analysis ▾** menu come from plugins. The three official ones:

- **RCprobe**: parasitic C and R of every net, and the nets that couple most to the selected one;
- **EMprobe**: the magnetic field of coils (point cloud, shells, slice), skin depth against line width, a keep-out list;
- **Iprobe**: simulated currents on the layout, and the current density of every line width against the limits of its layer.

How to install them, all or some, is in [PLUGINS.md](PLUGINS.md). **Manage plugins…** at the bottom of the menu switches plugins on and off and shows where they are, the state of their backend and the last errors. One mode runs at a time; **Off** ends it. How to use a mode is in the documentation of its plugin.

**Excitation…** (next to the menu when there are analysis modes) loads a file of port currents; the format is in [EXCITATION.md](EXCITATION.md), and `examples/excitation-octagon.json` belongs to the bundled *Octagon inductor*. Without a file every mode uses its own defaults.

Old links with `?mode=em-field` or `?em=1` open EMprobe, or say how to install it.

## When a trace is incomplete

Open the trace details first and go by the actual reason:

| Notice, or what is missing | What to do |
|---|---|
| No pins | Enter the ports you know with the [pin annotation tool](PIN_ANNOTATION.md), or load an OA export with ports. Pins cannot be guessed from text labels. |
| Unknown layer numbers; ends of a via missing or not confirmed | Choose the right profile or layer map with confirmed lower and upper layers and import again. Refresh alone does not bring missing technology rules. |
| Old `pathSeg` or device data, export cut short | Export again with the present exporter. When it was cut short, change the depth or number of shapes, or use a smaller layout, and look at the new numbers in the details. |
| `trace-stop-layer-semantics-unconfirmed` | A limit of the contract: the meaning of layers this PDK derives to stop at is not proven. It can appear even when the real vias and device classes were exported, and refreshing does not help. Keep the limited mark and judge the confirmed routing as the document describes. |
| The route leaves the selected modules | Switch to **Whole layout** and trace again. |
| Limit of memory, shapes or time | See which one. Use a smaller layout or a suitable resource mode. Selecting a smaller module limits only how far the trace goes; the whole input is still indexed first. |

“Configured” next to a PDK profile says which source was used, not that the electrical rules are complete. An approximate 3D stack, missing connection rules and limits of derived device rules are different things; the reason in the details decides what to do.

## Development and public checks

With the web server running: `node tools/verify_viewer.mjs --url http://127.0.0.1:5177/`. It loads only the synthetic hierarchy and physical examples of this repository and checks the hierarchy, pins and the trace of 8 shapes, without private data or Cadence. It needs Node, Chromium and Python.

`python3 tools/build_stress_layout.py --dry-run` makes a synthetic stress layout of four copies of the public `hierarchy-demo.json`, called `VL3D_STRESS/DEMO_x4/layout`; without `--dry-run` it writes the data to your cache. The added buses and ports are test shapes, not the result of an extraction. `--input /absolute/layout.json` takes data you are allowed to use. Neither the source directory nor an OA library is changed.
