# Excitation documents (`vl3d.excitation.v1`, `vl3d.excitation.v2`)

Analysis modes that need currents or voltages (current density, electromigration, the magnetic field of a
coil) read one neutral description of *what is driven where*: an **excitation document**. It is optional.
Without one, every mode uses its own documented default — for an inductor or transformer 1 A flows in at
one end and out at the other; for a plain net 1 A flows between the two terminals the user picks — and says
so in its results ("default excitation").

Today the document is loaded by the user (*Excitation…* next to the *Analysis* switcher, or
`api.excitation.set()` from a script or extension). A simulator integration only has to write the same JSON:
per pin or location, the current, the voltage and optionally the AC phase. Nothing else in the viewer
changes.

## Schema

```jsonc
{
  "schema": "vl3d.excitation.v1",            // required, exactly this string
  "source": "file",                          // "default" | "user" | "file" | "simulation" (default "user")
  "label": "tb_vco · tt · 0.9 V",            // optional free text (corner, testbench, …)
  "frequencyHz": 5.0e9,                      // optional, positive
  "terminals": [                             // required array (may be empty), at most 4096 entries
    {
      "id": "P1",                            // required, unique within the document
      "pin":  { "name": "P1", "hierPath": "TOP/L0" },   // locate by pin (hierPath optional) …
      "net":  "OUTP",                        // … or by net name …
      "at":   { "x": 10.0, "y": 22.5, "layer": "M6" },  // … or by a point in um (layer optional) …
      "shapeIndex": 123,                     // … or by a shape index of the loaded layout
      "currentA": 1.0,                       // signed: positive = into the layout conductor here
      "currentRmsA": 0.7,                    // optional, positive; for electromigration checks
      "voltageV": 0.9,                       // optional; a terminal with only a voltage is a fixed-potential node
      "phaseDeg": 0                          // optional AC phase of the phasor
    }
  ],
  "limits": {                                // optional per-layer current limits (your own data)
    "M6": { "jMaxMaPerUm": 8.0 },            // current per width, mA/um
    "V5": { "iMaxMaPerCut": 0.4 }            // current per via cut, mA
  }
}
```

Rules

* Each terminal needs at least one locator (`pin`, `net`, `at` or `shapeIndex`). Several may be given; a
  consumer uses the most specific one it can resolve.
* Values that are not given are never invented. A terminal that cannot be located on the loaded layout is
  reported by the consuming mode (terminal id and reason) and skipped.
* Unknown terminal fields and unknown fields inside a `limits` entry are kept unchanged, so producers can
  carry extra data.
* Per-layer limits may also come from the layer profile (`electrical.jMaxMaPerUm`,
  `electrical.iMaxMaPerCut` in the free-form `electrical` object, see
  [LAYER_PROFILES.md](LAYER_PROFILES.md#optional-electrical-data)). When both exist, the excitation
  document wins.
* Units: amperes, volts, degrees, hertz; coordinates in layout micrometres.

Validation errors name the offending field (`VL3D-E2025`, for example
`Excitation terminals[1].at.x: must be a finite number (um)`); an invalid document never replaces the current
one.

## Version 2: statistics and waveforms

`"schema": "vl3d.excitation.v2"` is version 1 plus what a transient simulation knows about a terminal. Version 1
documents stay valid and keep their schema.

```jsonc
{
  "schema": "vl3d.excitation.v2",
  "source": "simulation",
  "waveforms": { "schema": "vl3d.waveforms.v1", "path": "tran.npz" },   // optional: the file the rows refer to
  "terminals": [
    { "id": "MN1.d", "at": { "x": 10.0, "y": 22.5, "layer": "M1" },
      "currentA": 0.012,         // as in v1: the amplitude (or DC value) a single-frequency analysis uses
      "currentAvgA": 0.001,      // time average, signed like currentA
      "currentRmsA": 0.0085,     // >= 0
      "currentPeakA": 0.0131,    // largest magnitude, >= 0
      "waveform": { "file": "other.npz", "index": 57 } }                // row of the matrix; file defaults to waveforms.path
  ]
}
```

* All statistics are optional; nothing is derived from one another. A terminal with statistics but no `currentA`
  has no amplitude for a field solve, and the consuming mode says so.
* `currentRmsA` may be 0 in version 2 (a gate terminal, for example); version 1 requires a positive value.
* A `waveform` needs an `index` and a file, its own or the document's. The viewer stores the reference and never
  opens the file: the plugin's backend reads it.
* Up to 65 536 terminals (version 1: 4 096).
* The *Excitation…* dialog shows the statistics columns, the waveform row of each terminal and a badge with the
  file name.

## API

```js
api.excitation.get()                     // the current document (a copy) or null
api.excitation.set(document, { source }) // validates; throws VL3D-E2025 with error.field
api.excitation.clear()
api.excitation.forNet('TOP::OUTP')       // terminals on that conductor (scoped net key) …
api.excitation.forNet([12, 13, 14])      // … or on these shapes; each result has locatedBy
api.on('excitation:changed', ({ source }) => …)   // source null after clear()
```

## Examples

[`examples/excitation-octagon.json`](../examples/excitation-octagon.json) drives the bundled octagon
inductor example with 1 A from `P1` to `P2` at 5 GHz:

```json
{ "schema": "vl3d.excitation.v1", "source": "file", "frequencyHz": 5.0e9,
  "terminals": [
    { "id": "P1", "pin": { "name": "P1", "hierPath": "OCT_IND/SPIRAL" }, "currentA": 1.0 },
    { "id": "P2", "pin": { "name": "P2", "hierPath": "OCT_IND/UNDERPASS" }, "currentA": -1.0 } ] }
```

[`examples/excitation-statistics.json`](../examples/excitation-statistics.json) is a fictional version 2 document for
the same example (the waveform file it names is not included).
