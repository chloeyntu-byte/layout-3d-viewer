# Layer profiles (user-provided technology data)

A layout file only carries layer names or GDS layer/datatype numbers. What those layers
*mean* (metal, via, contact, poly, auxiliary) and how they stack is technology data that this
repository does not ship. VL3D reads it from **layer profiles that you provide**.

## What is included

| File | Purpose |
|---|---|
| `profiles/generic.json` | Name-based fallback (`M1..Mn`, `VIA..`, `CONT`, `POLY`, ...). Always loaded. Thicknesses are rough placeholders and are reported as approximate. |
| `profiles/example-process.json` | A **fictional** example (made-up layer numbers, names and thicknesses) that shows every supported field. Copy it and edit it for your own process. |

Neither file describes a real foundry process.

**Names the generic fallback knows.** `generic` recognises only neutral auxiliary names, for example
`MIM` (capacitor marker) and `RES_BLOCK` (resistor block / silicide protection). Process-specific
names for the same masks are not built in; declare them in your own profile.

*Migrating from 1.1:* the generic fallback used to know one process-flavoured abbreviation for the
resistor-protection mask. A layer with a name the fallback does not know is still hidden and never
routed, but it is reported as `unknown` instead of `auxiliary`. To get the old classification back,
name the layer in your profile (put your own layer names in the lists):

```json
"rules": [
  { "layers": ["YOUR_RES_PROTECT_LAYER"],
    "properties": { "kind": "auxiliary", "semantic": "auxiliary", "routing": false, "defaultVisible": false } },
  { "layers": ["YOUR_CAP_TOP_PLATE"],
    "properties": { "kind": "metal", "semantic": "capacitor-top-metal", "routing": true, "defaultVisible": true,
                    "zBottomUm": 5.6, "zTopUm": 5.7, "thicknessUm": 0.1 } }
]
```

## How to provide your own profile

* One profile: `VL3D_PDK_PROFILE=/path/to/my-process.json`, or the **PDK profile JSON** field in
  *Load setup*, or `pdkProfile` in the config file.
* A directory of profiles: `VL3D_PDK_PROFILE_DIR` / `VL3D_PDK_PROFILE_DIRS` or `pdkProfileDirs`.
  The number of files and their total size are bounded; malformed profiles are rejected with
  `VL3D-E5005`.
* GDSII/OASIS numeric layers: put a `streamLayers` table in the profile, or pass a layer-map JSON
  (`--layer-map`, the *Layer map JSON* field, or `streamLayerMap` in the config file).
  Numeric layer numbers are not portable between technologies, so unmapped layers stay hidden.

**One profile for both sources.** `streamLayers` describes the layers of a process once: a GDSII/OASIS import finds
them by layer/datatype number, an OA export by their `name` (and `purpose`; an entry without one means drawing).
Everything in the entry counts for both, heights included. A rule that matches the layer has the last word, and
when it gives any height, the heights of the entry are not mixed in. Conductor layers the profile describes under a
name the technology does not have are listed after the export and in `technology.diagnostics`: usually the name in
the profile is not the OA name.

**Check a profile** without exporting anything:

```
python3 tools/pdk_profile.py --check my-process.json
```

It lists all unknown fields with the allowed ones and a likely spelling. `tools/export_layouts.sh` and the viewer do the
same before they start Virtuoso.

An explicitly selected profile always wins over automatic matching. A profile may match a
technology library name (`match.technologyLibraries`), aliases, design libraries or layer-name
signatures; ambiguous matches fall back to `generic` and report a diagnostic.

## Profile format (schemaVersion 1)

```json
{
  "schemaVersion": 1,
  "id": "my-process",
  "version": 1,
  "extends": "generic",
  "match": { "technologyLibraries": ["my_tech_lib"], "aliases": [], "designLibraries": [], "layerSignatures": [] },
  "streamLayers": {
    "16/0": { "name": "M1", "kind": "metal", "semantic": "metal", "routing": true,
               "defaultVisible": true, "metal": 1, "stackIndex": 3, "thicknessUm": 0.3 }
  },
  "rules": [
    { "layers": ["M2", "MET2"], "properties": { "thicknessUm": 0.3, "approximate": true } }
  ]
}
```

See `profiles/example-process.json` for a complete file. Properties accepted for layers and rules:
`kind`, `semantic`, `routing`, `defaultVisible`, `metal`, `lowerMetal`, `upperMetal`, `lowerLayer`,
`upperLayer`, `lowerLayers`, `upperLayers`, `stackIndex`, `thicknessUm`, `thicknessSource`, `connectivitySource`, `zBottomUm`, `zTopUm`,
`approximate`. Units are micrometres.

### Optional electrical data

Analysis extensions (RC estimation, field overlays; see [EXTENSION_API.md](EXTENSION_API.md)) can
use electrical values when a profile provides them. All of them are optional; profiles without
them behave exactly as before, and consumers must label results based on missing values as
*assumed*. They are additional properties, so `schemaVersion` stays 1.

Per layer (inside `streamLayers` entries and `rules[].properties`; a value given on a
`streamLayers` entry also applies to an OA layer of the same name):

| Property | Meaning | Validation |
|---|---|---|
| `conductivitySPerM` | Bulk conductivity of the conductor, S/m | positive number |
| `sheetResistanceOhmSq` | Sheet resistance, Ω/□ (use instead of, or in addition to, conductivity) | positive number |
| `resistancePerCutOhm` | Resistance of one via/contact cut, Ω | positive number |
| `cutSizeUm` | Nominal cut size `[width, height]`, µm | two positive numbers |

A layer may also carry a free-form `electrical` object (any JSON values, at most 64 KiB), for
example width-dependent resistivity or the name of a cutting layer:

```json
"12/0": { "name": "M2", "kind": "metal", "conductivitySPerM": 5.8e7,
          "electrical": { "rhoVsWidth": [[0.1, 2.2e-8], [1.0, 1.8e-8]], "cutBy": "M2_SLOT" } }
```

Two keys of `electrical` have a defined meaning (`api.tech`, *Layers → Technology…*); values of the wrong type are
ignored:

| Key | Meaning |
|---|---|
| `electrical.material` | `"Cu"`, `"Al"`, `"Au"`, `"W"` or `"poly"` (also `"copper"`, `"aluminum"`, …). Sets the default conductivity and current limits; without it the viewer guesses from the layer name and the conductivities of the whole stack and marks the value *assumed* |
| `electrical.limits` | current limits. Metals, in mA/µm² of cross-section: `jAvgMaPerUm2`, `jRmsMaPerUm2`, `jPeakMaPerUm2`. Vias and contacts, in mA per cut: `iAvgMaPerCut`, `iRmsMaPerCut`, `iPeakMaPerCut`. Give any subset |

```json
"16/0": { "name": "M6", "kind": "metal", "thicknessUm": 2.0,
          "electrical": { "material": "Al", "limits": { "jAvgMaPerUm2": 4.5, "jRmsMaPerUm2": 9, "jPeakMaPerUm2": 45 } } }
```

(Fictional numbers.) The older `electrical.jMaxMaPerUm` (current per width, divided by the thickness here) and
`electrical.iMaxMaPerCut` are read as the average limits when `limits` does not give them. Limits missing in the
profile are filled with a [generic estimate from material, thickness and self-heating](EXTENSION_API.md#default-limits), marked as such: put your
process's own values into your profile, and every layout imported with it has them.

The `electrical` object is copied unchanged into the layout layer and merged into `api.stack.layers()[].electrical`;
when the same key is given both inside `electrical` and as one of the four properties above, the
explicit property wins.

Top level:

```json
"dielectrics": [ { "name": "IMD1", "zBottomUm": 0.9, "zTopUm": 1.25, "epsilonR": 3.9 } ],
"substrate":   { "zTopUm": 0.0, "epsilonR": 11.9, "resistivityOhmCm": 10 }
```

A free-form top-level `electricalExtras` object (JSON, at most 64 KiB) is copied to
`layout.technology.electricalExtras` and returned by `api.stack.extras()`. One key in it is also read by
the stream importer: `textLayers` (`{"250/0": "M6"}`) names the drawn layer whose nets the text
labels on an otherwise unmapped text/pin layer belong to, so those labels are imported as mapped
(the layer's own shapes stay unmapped and hidden). A local backend that
needs the complete profile can ask the server for the file in use with
`api.stack.profileSource()` (`GET /api/profiles/source?id=<profile id>`).

`dielectrics` entries need `zTopUm > zBottomUm` and a positive `epsilonR` (`name` optional);
`substrate` accepts `zTopUm`, `epsilonR` and `resistivityOhmCm`. The importers copy the per-layer
values onto the layout JSON `layers[]` records and the two top-level blocks into
`layout.technology`; the browser exposes them through `api.stack.layers()[].electrical`,
`api.stack.dielectrics()` and `api.stack.substrate()`. `profiles/example-process.json` carries
**fictional** values (textbook copper/aluminium conductivity and SiO2/Si permittivity on a made-up
stack) so the examples work. Real values are your own technology data and stay outside this
repository.

Give `zBottomUm` and `zTopUm` for every metal, poly, via and contact layer you use: then
`technology.conductorStackAccuracy` is `profile-or-layer-map` and the viewer shows no *Approximate PDK
stack* notice, even when other (hidden) layers stay unmapped. See `docs/LAYOUT_JSON.md`.

## Behaviour to know about

* OA exports (schema 4) may carry technology material and VIA endpoint evidence from your own
  Cadence environment. Known materials take precedence over name guesses.
* Layers that are not confirmed conductors (active, well, implant, dummy/fill, marker purposes)
  are hidden and never used for tracing. `"kind": "marker"` declares such a layer explicitly
  (for example a slot or cut marker): it is accepted, hidden by default and never routed, even if
  `routing: true` is also given.
* If no calibrated Z/thickness is available, the stack is drawn as an **approximation** and the UI
  says so. Stack order is not a thickness measurement and never establishes electrical connectivity.
* Physical tracing uses confirmed VIA endpoints and real planar contact. It does not replace LVS,
  parasitic extraction or any sign-off check.
* Display Z scaling does not change the physical data.
