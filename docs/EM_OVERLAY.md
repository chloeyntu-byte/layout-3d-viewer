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

Open the **EM field · skin depth** panel (or press the **EM** toolbar button).

* **Frequency** — number + unit, a log slider (1 MHz–200 GHz) and presets.
  Changing it updates the skin-depth table, labels and cross-sections at once;
  the field shape does not depend on frequency (magnetostatic) unless *Edge
  crowding* is on.
* **Passive devices** — detected coils with their source (`device`,
  `heuristic`, `selection`) and confidence (hover for the reasons). Each coil
  has two ports (pins on the coil, or the two ends of its longest conductor
  path), a current and a phase. **Use selection** turns the selected module,
  net or physical-trace result into a coil.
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
* **In the strong-field zone** — shapes that are not part of the coils and see
  more than the chosen level (dB below the peak), grouped by module/net.
  **Highlight all** colours them by |B| (dimming the rest), **Show** does that
  for one group and selects its module.
* Clicking geometry (or the slice plane in *Slice* mode) places a probe label
  with |B| at that point (computed exactly from the current elements).

The overlay starts switched off. The on/off state is remembered per browser
(`api.storage`); add `em=1` to the viewer URL to switch it on for that page
(`em=0` to keep it off). While it is off the extension does no work that
grows with the layout: no coil recognition on load, no pick or per-frame
listeners, nothing drawn.

Coil recognition runs the first time the overlay is switched on for a layout
(button, checkbox, `em=1` or the remembered state) and is cached per layout
key (**Re-detect** repeats it). The page collects candidate shapes from
`layout.viewData()` in slices of at most ~20 ms (top three metal layers and
the vias between them, plus every conductor under a device declared as an
inductor/transformer), packs them into typed arrays and recognises them in a
Web Worker; the panel shows progress, and switching the overlay off or
loading another layout cancels it. Groups are screened on a coarse raster and
only promising ones get the full analysis and port search. On the synthetic
one-million-shape stress layout recognition takes well under a second and no
main-thread slice exceeds the budget.

To try it, open `examples/octagon-inductor.json` (an inductor with a guard
ring) or `examples/twin-coils.json` (two coils; set one phase to 180° to see a
figure-8 cancel its far field) with **Load → Layout file · browser JSON**, or
`Local file path` on the machine that runs VL3D.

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

### Coil recognition

1. Devices whose kind is inductor/transformer/balun/coil come first; each
   connected conductor group inside the device that is at least 30 % of its
   size is one winding (confidence ≥ 0.95).
2. Otherwise connected components are built from the top three metal layers
   and the vias joining them (same-layer overlap and via–metal overlap, exact
   polygon tests). Each component is scored on a raster of its dominant layer:
   conductor around an open centre in ≥ 75 % of 72 directions (+0.3), open
   centre with din/dout ≥ 0.1 (+0.2), fill 3–60 % (+0.2), size ≥ 20 µm
   (+0.15), ≥ 0.9 turns (+0.15); a loop that is closed on one layer (guard
   ring, shield: −0.6), aspect ratio above 3 (−0.3), metal thinner than 40 %
   of the thickest (−0.3). Components scoring ≥ 0.5 are listed.
3. Turns = mean number of metal runs along the rays; din/dout = twice the
   median first/last hit radius.
4. Ports: pins that touch the coil's conductors. With more than two, the pair
   farthest apart along the conductor wins (a centre tap lies in the middle of
   the path). With none, the two ends of the longest conductor path (double
   breadth-first sweep) become ports.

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
* Recognition is heuristic when the layout has no device metadata; use
  **Use selection** when it misses or merges something.

## Host API used

`api.THREE`, `api.on` (`layout:loaded`, `layout:cleared`, `selection:changed`,
`view:changed`; `pick` and `camera:motion` only while the field is shown),
`api.layout.info/shapes/pins/devices`, `api.stack.layers/toWorld/zRange`,
`api.selection.get/selectInstance`, `api.camera.ray`,
`api.overlay.group/remove/shapeScalars/clearShapes/label/legend`,
`api.requestRender`, `api.ui.panel/toolbarButton/toast/theme`,
`api.storage.get/set`. Skin labels use multi-line text.

Inside the metal stack the field volume uses `stack.toWorld`; above and below
it the volume continues at one world unit per micrometre (true proportions)
rather than the host's extrapolation of the exaggerated stack scale.

For scripts and tests, `window.VL3D.extensions.get('em-field')` returns
`{ session, setShowField(on), setSetting(name, value), state(), idle() }`;
`idle()` resolves with `state()` after the current computation.
