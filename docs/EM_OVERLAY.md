# EM overlay: skin depth and magnetic field of passive devices

The `em-field` built-in extension finds inductors and transformer windings in a
layout, labels the skin depth of the metal they are drawn in, and renders an
estimate of their magnetic field in 3-D. It answers two quick questions an RF
designer has when looking at a layout:

1. At this frequency, how deep does the current go into each metal layer, and
   which layers already have t/δ above 2?
2. Where does the inductor's magnetic field reach: are neighbouring wires,
   active devices or another inductor inside the strong-field zone?

It is an **estimate**: magnetostatic, from the DC current distribution, with no
substrate eddy currents and no proximity effect. Use an EM solver for sign-off.

Code: `public/src/analysis/em-core.js` (pure computation, runs in node and in a
Web Worker), `public/src/analysis/isosurface.js`, and
`public/src/extensions/em-field/` (extension entry, worker, renderer, panel).
Tests: `tests/backend/test_em_core.mjs`.

## Using it

Choose **Analysis ▾ → Skin depth & magnetic field** in the view toolbar (or
open the viewer with `?mode=em-field`; `?em=1` is an alias). It is one of the
analysis modes: at most one is active, **Off** returns to the plain view. Its
panel appears in the inspector while the mode is on.

* **Frequency** — number + unit, a log slider (1 MHz–200 GHz) and presets.
  Changing it updates the skin-depth table, labels and cross-sections at once;
  the field shape does not depend on frequency (magnetostatic) unless *Edge
  crowding* is on.
* **Passive devices** — the passive modules found by name (see *Recognition*)
  and those added by hand, each with its source (`name`, `device`, `user`),
  kind (inductor/transformer, editable) and **Remove**; under each module its
  windings with two ports, a current and a phase, and its conductors without
  pins (shields, guard rings; **Treat as coil** promotes one). **Add passive
  from selection** adds the selected modules (or the selected net / trace
  result as a coil conductor). **Export list** / **Import list** save and load
  the manual list; **Guess from geometry (experimental)** lists winding-like
  conductors to confirm. The line above the list shows where the drive comes
  from (see *Excitation* below).
* **Display** — *Shells* (default: three translucent iso-surfaces spread over
  the display range below the peak), *Volume* (a 3-D texture drawn as a stack
  of depth-tested slices, colour and opacity by log |B|) or *Slice* (a
  horizontal or vertical plane with 10 dB contour lines; click it to read
  |B|). Range, opacity, colour map, |B| or |H| units and the volume resolution
  are adjustable.
* **Results** — L (partial-element Neumann sum) and the current-sheet formula
  for comparison, R_dc, peak and centre |B|, timings.
* **Skin depth by layer** — t, σ (editable; `*` marks textbook values), δ,
  t/δ and R_ac/R_dc for every metal layer, plus true-aspect cross-sections of
  the coil's traces with the skin layer shaded.
* **Keep-out check** — modules, devices or nets inside the field regions above a
  |B| threshold (see below), with locate and export.
* **Region** — how far around each coil the field is computed and shown.
* Clicking geometry (or the slice plane in *Slice* mode) places a probe label
  with |B| at that point (computed exactly from the current elements).

The mode is Off after every load (the last mode is not restored). The
extension is declared *lazy* in `public/src/extensions/index.js`: its module
is not even imported until the mode is switched on or another extension asks
for the `passives` service. While the mode is off it has no listeners, no
objects and does no work that grows with the layout; switching it off
removes everything it created.

### Excitation

The coil currents come from the shared excitation document
(`api.excitation`, schema `vl3d.excitation.v1`, see
[EXCITATION.md](EXCITATION.md)): terminals that sit on a coil's conductors
(found with `excitation.forNet(coil shapes)`) and are located by `pin`, `at` or
`shapeIndex` are mapped to the nearest coil port; the terminal with positive
current is the input, its |current| and phase drive the coil. A terminal known
only by its net, or one with a voltage but no current, is listed as a note and
the coil keeps its ports. Without a document each coil gets the default: 1 A
in at one port and out at the other, phase 0 (in phase for the windings of a
transformer; change the phase in the panel). The panel shows the source
(*default*, *file*, *simulation* or *user*); currents, phases and ports
changed in the panel are written back to the document with source *user*
(terminals of other conductors are kept), and every `excitation:changed`
recomputes. A `frequencyHz` in the document sets the skin-depth frequency.

### Recognition

Passives are found **by name**, not by guessing from geometry:

1. **Which modules.** A module is a passive when its `deviceScopes` kind, its
   instance name or its master cell name matches the name table; the top cell
   name counts too (a layout that *is* one inductor). Names are split into
   word tokens at underscores, digits and camelCase boundaries and compared
   case-insensitively, so `IND_TANK2`, `SpiralInd`, `octagonalInductor` and
   `Stacked_Transformer` match while `index_reg`, `BIND_CELL`, `windmill` or
   `Indicator` do not. The outermost matching module is used (a matched module
   covers its sub-modules).
2. **The name table** — built-in generic words `inductor ind spiral coil xfmr
   xfmer transformer balun passive tank`; a match is a *transformer* when a
   name contains `xfmr`, `xfmer`, `transformer` or `balun`, otherwise an
   *inductor* (editable per module). The table can be replaced: in the panel
   (*Name patterns and layers*, remembered in this browser) or in the layer
   profile as `electricalExtras.passivePatterns` (a string in the panel's
   syntax or `{ include, exclude, transformer }`); the panel wins over the
   profile, the profile over the built-in words. Syntax: plain words match
   whole tokens; patterns with `*`, `?` or other punctuation are globs over
   the whole name (`L_TANK*`); `!pattern` excludes; a line
   `transformer: …` lists the transformer words.
3. **Windings.** Inside a matched module, its shapes on metal and via layers
   (all of them by default; untick layers in the panel) are split into
   connected conductor groups. A group touching two or more of the module's
   pins is a winding; its ports are the two pins farthest apart along the
   conductor, the others are taps (pick other ports in the panel). Groups
   without pins are treated as shields or guard rings (not driven, left out of
   the keep-out list by default), groups with one pin are listed but not
   driven. Two or more windings make the module a transformer. When no group
   carries two pins (typically a stream import without pins), each group of
   at least 30 % of the largest size that uses the module's thickest metal is
   a winding with its ports *guessed* at the two ends of its longest
   conductor path (marked "ports guessed"); at most the 32 largest such groups
   per module are windings, the rest are listed as shields.
4. **Manual list** (per layout key, in this browser): modules added with **Add
   passive from selection** (they replace any name match around them), removed
   matches, kind changes, nets / trace results / promoted groups used as coil
   conductors. Manual entries win over the name rules for the same module.
   **Export list** writes `vl3d.em-passives.v1` JSON (`items`, plus the edited
   name table when there is one); **Import list** loads it back.
5. **Geometry guess (experimental)** runs the old winding-shape heuristic over
   the top three metals only when asked, and lists candidates that are not
   already passives; **Add** puts one on the manual list.

Name matching runs in a Web Worker (the instance list is copied to it in
slices). The conductor grouping runs only inside the matched modules, also in
the worker; their shapes come from the host's per-(hierarchy path, layer) index
(`layout.index().shapesByScopeLayer`, no pass over the whole layout) and are
footprinted and packed in slices of at most ~20 ms of main-thread time, so a
whole layout whose top cell is named like a passive does not block the page
either. Nothing is scanned when no module matches, and nothing runs at all
until the mode is switched on (or the `passives` service is asked). Results are
cached per layout key and per module; **Re-detect** repeats them. The mode, the
panel and the `passives` service share the same recognition.

When the layer stack has no classified metal layers (a raw import without a
layer profile) the panel says so and asks for a profile.

To try it, open with **Load → Layout file · browser JSON** (or `Local file
path` on the machine that runs VL3D): `examples/octagon-inductor.json` (the
top cell is the inductor; its guard ring is a shield), `examples/twin-coils.json`
(two coil modules; set one phase to 180° to see a figure-8 cancel its far
field), `examples/stacked-transformer.json` (device kind `xfmr`, two windings),
`examples/inductor-long-leads.json` (long leads to tap pins) or
`examples/coil-in-circuit.json` (a coil with a centre tap on a supply line, a
patterned shield and a guard ring in one module, next to circuitry and
look-alike names); the last two are generated by
`tools/make_example_coil_fixtures.py`.

### Only around the coils

The field is computed, drawn, probed and checked only inside the *field
regions*: each recognised (or selected) coil's bounding box grown by k times
its size (k = 1 by default, 0.5–2 with the **Region** slider). Coils whose
regions overlap (neighbours, stacked transformer windings) share one region
and their fields are added as phasors; distant coils get separate blocks, so
the layout between them is never covered. Outside every region the probe
shows nothing and the keep-out check does not look. A layout without coils
shows only the skin-depth table and a note; no 3D field object is created.

### Keep-out check

Set a |B| threshold (dB below the peak, µT or A/m at the current drive). Every
shape inside the field regions that is not part of a coil is sampled at its
corners, edge midpoints and outline vertices on the bottom, middle and top of
its layer; shapes whose maximum reaches the threshold are grouped by module
(instance path), device (`deviceScopes`) or net. Each entry lists the maximum
|B|, the shape count, the shortest distance to a coil conductor, layers, nets
and flags (`active` for transistor-like devices or poly/active layers,
`coil-lead` for conductors touching a coil, `guard-ring` for groups that
surround a coil centre without covering it). Filters: active devices only,
ignore coil leads (default), ignore guard rings, only some layers, and a text
search. **Locate** colours the entry's shapes by |B|, flies to them and labels
the worst point; **CSV**/**JSON** download the list (schema
`vl3d.em-keepout.v1`), **Copy** puts the CSV on the clipboard. The threshold is
drawn in 3D as a red boundary shell and named in the colour-bar title.

### Stack data

Layers are used by role, never by name: metals and vias from the profile's
classification, heights and thicknesses from the resolved stack.
Conductivity comes from the profile (`conductivitySPerM`, or
`sheetResistanceOhmSq`) or, when absent, from the textbook value of
`electrical.material` (copper, aluminium, tungsten, gold, silver, cobalt,
ruthenium); only then is aluminium guessed from a layer name token
(`AL…`/`AP…`/`…RDL…`, shown with †), otherwise copper (shown with *).

### `passives` service

The extension provides the recognised coils to other extensions as
`passives.list({ signal })` and `passives.containing(shapeIndex)` (records with
`id, kind, confidence, source, module, portsGuessed, bbox, zUm, shapeIndices,
ports[{ name, layer, at, bbox, pin }], layers, turns, outerUm, innerUm`).
`source` is `name` (matched by the name table), `device` (a `deviceScopes`
kind matched it), `user` (manual list) or `heuristic` (an accepted geometry
guess is stored as `user`). Recognition runs on the first call if it has not
run yet.

Both calls take `{ signal, onProgress }`. `signal` (an `AbortSignal`) rejects
the call with an `AbortError`; the shared recognition behind it stops when no
other caller (the mode, another `list()`) still waits for it. `onProgress`
receives `{ stage: 'match' | 'collect' | 'recognise', fraction }`.

`containing(shapeIndex)` does not recognise the whole layout: it matches only
the hierarchy path of that shape (each ancestor's instance name, master cell
name and device kind, the top cell name, the manual list) against the name
table. A shape outside every passive module (or not on a conductor layer)
answers `null` at once, without reading any other shape; a shape inside one
groups that module's conductors only and caches the result, which a later
`list()` reuses. A tool that wants a default excitation for the shape under the
cursor can therefore call it on any layout size; only a layout whose top cell
itself matches makes it group the whole layout (in slices and the worker, as
above).

## Model

### Skin depth

    δ = sqrt( 2 / (ω μ0 μr σ) ),        ω = 2π f,  μr = 1

    R_ac / R_dc ≈ (t/δ) / (1 − e^(−t/δ))

The resistance ratio is the one-sided thick-conductor approximation (current
in an exponential layer under one face). It tends to 1 for t ≪ δ and to t/δ
for t ≫ δ. It assumes a wide strip (w ≫ t) and ignores edge crowding and the
proximity effect between turns, so for tightly wound spirals at high frequency
the real ratio is larger.

Conductivity per layer, in order of precedence: a value typed in the panel;
`electrical.conductivitySPerM` from the layer profile; `1 / (R_sheet · t)` from
`electrical.sheetResistanceOhmSq`; otherwise a generic textbook value — copper
5.8e7 S/m, or aluminium 3.5e7 S/m when a name token starts with `AL`/`AP` or
contains `RDL` — shown as *assumed*.

### Geometry guess (experimental)

The optional **Guess from geometry** scores connected components of the top
three metals and their vias on a raster of the dominant layer: conductor
around an open centre in ≥ 75 % of 72 directions (+0.3), open centre with
din/dout ≥ 0.1 (+0.2), fill 3–60 % (+0.2), size ≥ 20 µm (+0.15), ≥ 0.9 turns
(+0.15); a loop closed on one layer (−0.6), aspect ratio above 3 (−0.3), metal
thinner than 40 % of the thickest (−0.3). Components scoring ≥ 0.5 are offered
as candidates; nothing is added without confirmation.

### Current distribution

Each coil is rasterised into thin conductive sheets: one 2-D grid per metal
layer (cell centre inside the polygon, even-odd fill, holes supported), with
sheet conductance σ·t between neighbouring cells. Via shapes join the cells of
their lower and upper layers with σ_via·A_cut / t_via spread over the cells the
cut covers (at least one cell per cut). Each layer's conductance is rescaled
by drawn area / rasterised area so that staircase edges do not bias R.

The cell size targets about 40 000 unknowns (20 000–60 000) with at least four
cells across the typical trace width (area / half-perimeter). The Laplace
problem with V = 1 on port A and V = 0 on port B is solved by conjugate
gradients preconditioned with an aggregation multigrid V-cycle (2×2 cells per
layer per level, Galerkin coarse operators, symmetric Gauss–Seidel smoothing,
dense Cholesky on the coarsest level), started from the hop-distance
interpolation between the ports. Typical convergence: 10–20 iterations to a
relative residual of 1e-7. R_dc = 1 / I(V = 1).

Cell currents are face-averaged into moments p = I·dl (A·µm) at the layer
mid-plane; vias contribute vertical moments between the two mid-planes.

*Edge crowding (optional)* multiplies each cell's current by exp(−d/δ), d being
the in-plane distance to the trace edge, renormalised inside equipotential
bands so the current through every cross-section is unchanged. It is a
first-order hint of high-frequency crowding, not a solution of it.

### Field

Biot–Savart sum of the current moments with a softening of half the element
size, B = μ0/4π Σ p × r / (r² + a²)^{3/2}. For a volume the cell moments are
binned to half the node spacing, with at most ~3e8 / nodes sources, which keeps
every resolution within a few seconds of JS while staying within 0.5 % (95th
percentile) of the unbinned sum. Coils are computed at 1 A each and combined
as phasors: |B| = |Σ_k I_k e^{jφ_k} B_k| (in-phase coils with the same winding
sense add, anti-phase coils behave like a figure-8 and their far field
cancels). The volume spans the coil bounding box plus one outer diameter in
each lateral direction and ± one outer diameter vertically (into the
substrate as well). Nodes are spaced uniformly in *world* height: inside the
metal stack the viewer's vertical exaggeration applies, above and below it one
world unit per micrometre, so the field keeps its true proportions outside the
chip. A coarse volume (half resolution) is shown first, then the full one.

### Inductance

Partial-element Neumann sum over the same cell moments,

    L = μ0 / (4π I²) Σ_i Σ_j (p_i · p_j) / sqrt(r_ij² + c²),   c = h / 2.9732,

where c reproduces the mean inverse distance of a square sheet cell for i = j.
Block pairs closer than two blocks are summed cell by cell, farther pairs with
block moments. The sheet model ignores conductor thickness, so it reads a few
per cent high for thick metal (t ~ w/2). The panel also shows the
current-sheet expression of Mohan et al. (1999) for comparison; it has no
leads or underpasses and is typically quoted at ±10–20 %.

## Validation (`tests/backend/test_em_core.mjs`)

| Check | Error |
|---|---|
| Skin depth of copper at 1 GHz vs 2.0897 µm | 0.01 % |
| Straight strip R_dc vs ρL/(Wt) | −0.02 % |
| Straight strip \|B\| at r = 10 / 20 / 50 µm vs μ0I/(2πr) | 1.3 / 0.5 / 0.03 % |
| Ring (R = 50 µm, w = 4 µm) centre Bz vs μ0I/(2R) | −1.4 % |
| Ring L vs μ0R(ln(8R/GMD) − 2), sheet GMD 0.2235w / thick 0.2235(w+t) | −2.9 % / +7.8 % |
| Ring R_dc vs annulus-sector formula | +3.1 % |
| Octagon example L vs independent centre-line filament model | +2.1 % |
| Octagon example L vs current-sheet formula (no leads) | +26 % (informative) |
| Twin coils, far-field anti-phase / in-phase | 0.34 |
| Iso-surface area of a sphere | −0.3 % |

## Display notes

* The volume mode draws the 3-D texture on up to 192 axis-aligned slices that
  take part in the normal depth test, so metal in front hides the field behind
  it and field in front of metal blends over it. The slice axis and drawing
  order follow the camera every frame; during camera motion every third slice
  is drawn.
* Shell levels are −R/3, −2R/3 and −R dB below the peak (99.5th percentile of
  |B| in the volume), R being the display range.
* Skin-depth cross-sections are drawn on the radial cut from the coil centre
  that crosses the most layers, always on top (X-ray) so they stay visible
  inside the metal.

## Limitations

* Magnetostatic: no displacement current, no retardation; fine for structures
  much smaller than a wavelength.
* No eddy currents in the substrate, shields or neighbouring metal, and no
  proximity effect: real fields are lower close to lossy substrate and shields.
* Current distribution from the DC solution (plus the optional edge hint); at
  high frequency current crowds towards inner edges of spiral turns.
* Port injection is distributed over the port cells; external leads are not
  part of the model.
* Recognition relies on names: a passive drawn in a module whose names carry
  none of the table's words is not found until it is added with **Add passive
  from selection** or the table is edited. Without pins the ports are guessed.

## Host API used

`api.modes.register` (mode `em-field`, `ctx.panel`, `ctx.signal`),
`api.services.provide('passives')`, `api.excitation.get/set/forNet` and
`excitation:changed`, `api.THREE`, `api.on` (`view:changed`,
`selection:changed`, `pick`, `camera:motion`, all only while the mode is on),
`api.layout.info/viewData/shapes/pins/devices`, `api.stack.layers/toWorld/zRange`,
`api.selection.get/selectInstance`, `api.camera.ray/flyTo`,
`api.overlay.group/remove/shapeScalars/clearShapes/shapeLayer/label/legend`,
`api.requestRender`, `api.ui.toast/theme`, `api.storage.get/set`. On a host
without `api.modes` the extension falls back to a toolbar button and its own
panel.

Inside the metal stack the field volume uses `stack.toWorld`; above and below
it the volume continues at one world unit per micrometre (true proportions)
rather than the host's extrapolation of the exaggerated stack scale.

For scripts and tests, once the extension is loaded,
`window.VL3D.extensions.get('em-field')` returns `{ session, setShowField(on)
(switches the mode), setSetting(name, value), setKeepOut(patch), keepOut(),
exportKeepOut('csv'|'json'), passives, state(), idle() }`; `idle()` resolves
with `state()` after the current computation.
