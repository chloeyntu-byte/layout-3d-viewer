# Layout JSON units

The viewer consumes schema-v2 geometry already normalized to **micrometres**.
Both OA export and GDSII/OASIS import produce `"units": "um"`. The source stream's
database precision may still be recorded in `dbuPerMicron`; it does **not** mean
that the JSON coordinates are database-unit integers.

An explicit `units` field must be a string equal to `um`, `µm` (micro sign), or
`μm` (Greek mu), ignoring surrounding whitespace and case. For compatibility,
older files with no `units` field retain the original micrometre interpretation.
An explicit null, empty string, non-string value, `nm`, `dbu`, or another unit is
rejected with **VL3D-E4003** before that geometry is rendered.

This applies to direct `.json` and `.json.gz` opening, the JSON import command,
and browser loading. There is no automatic unit conversion in those readers.
Validation preserves the original units text, pin names, individual pin figures,
coordinates and shape ordinals. Native caches created before this validation are
invalidated by compiler version `native-cache-v1.9` or later. Version
`native-cache-v1.10` also isolates unresolved layer positions from the known stack.

## Preparing a non-micrometre JSON input

Convert the geometry consistently before opening it. **Do not fix the error by
only replacing the `units` label.** For coordinates in nanometres, multiply all
geometric distances by `0.001`; for database-unit integers, multiply by
`1 / dbuPerMicron` using the source's valid database precision.

The conversion must include shape points and holes, path widths and end
extensions, bounding boxes, pin/world geometry, instance origins and transform
translations. Keep names, paths, layer identifiers and shape ordering unchanged.
Dimensionless rotation/mirror matrices must not be scaled. Layer-stack fields
such as `zBottomUm` and `zTopUm`, and layer thicknesses already expressed in
micrometres, must remain in micrometres. A mixed-unit input cannot be corrected by
a uniform numeric search-and-replace; use its documented source geometry contract
or re-import the original GDSII/OASIS / re-export OA.

The independent physical-trace engine additionally understands `nm` and `dbu`
inputs for its geometry API. That support is separate from the viewer input
contract; it does not make a non-micrometre JSON suitable for display.

## Stack accuracy

`technology.stackAccuracy` (stream import) is `approximate` as soon as any used layer is unmapped,
including hidden implant, well or marker layers. `technology.conductorStackAccuracy` looks only at the
classified metal, poly, via and contact layers: `profile-or-layer-map` when all of them have heights
from the profile or layer map, else `approximate`, with the layers in
`technology.approximateConductorLayers`. The viewer's *Approximate PDK stack* notice follows the
second field and names those layers. Both are optional; the browser derives them for older files.

## Fields of a shape

`type`, `layer`, `purpose`, `points`, `bbox`, `width`, `net`, `label`, `hierPath` and `ownerCell` are on every exported shape.
`pathStyle`, `beginStyle`, `endStyle`, `beginExt`, `endExt`, `sourceType` and `sourceWidth` are there only for shapes that
were drawn as a path; readers treat them as absent otherwise. Shapes and instances of OA exports carry no `id` since 1.3:
the place in the list is the number.

## The changes of an export

An OA export that follows another one of the same process writes `<name>.delta.json` beside `<name>.json`. A reader that
holds the former file (`exportId`, a random text at the top level of both) can apply it instead of reading the layout:

```
{ "vl3dDelta": { "schema": "vl3d.layout-delta.v1",
                 "from": exportId of the former file, "to": exportId of this one,
                 "shapeCount": n,                    shapes of the new layout
                 "runs": [[from, to, count], …],     former shapes from+i are the new shapes to+i
                 "removed": […], "added": […],       former indices that are gone; new indices that came; ascending
                 "keys": […], "same": […] },         all top-level fields; those that are as they were
  "<field>": …,                                      every field in neither `same` nor `shapes`, as in the layout
  "shapes": […] }                                    the added shapes, in the order of `added`
```

`runs`, `removed` and `added` are those of `changed` in [EXTENSION_API.md](EXTENSION_API.md#what-changed-in-a-reload).
The file is written before the layout. It describes one step only: with any other `from` the layout has to be read. The
server gives it out as `GET /api/layouts/delta?key=<library/cell/view>&from=<exportId>`, or answers 204.

## What an export left out

`exportStatus` of a layout: `truncated` (a size limit), `depthLimited` (a hierarchy depth limit), `levels` (how many the
design has) and, when something is missing, `omitted: { reason, fromLevel, toLevel, shapes, instances }` with the same in
words in `message`, which the status line shows. Limits that were not set explicitly are raised for a layout
that needs more, up to those of the `large` resource mode; `limitsRaised` and `note` say so.

## OA technology evidence

Schema-5 TSV (written by `tools/oa_dump.il` since 1.3) describes every master cell once, see the head of that file; the
evidence records are those of schema 4.

Schema-4 TSV may include `TECHLAYER <name> <material> <technologyLibrary>`
(tab-separated). Older schema-4 exports remain readable without these records.
The JSON `technology.layerDefinitions` retains this local evidence. Known material
roles override name guesses; unknown materials do not establish conductivity.
Layer `classificationSource`, `technologyMaterial`, and `stackSource` explain the
classification and approximate display order. `VIADEF` still provides electrical
endpoint evidence independently; a display stack index never establishes a net.
Conflicting materials stay hidden and produce `VL3D-E5010`.

## Optional text labels

GDSII/OASIS imports add an optional top-level array with the text labels of the stream:

```json
"labels": [ { "text": "VDD", "layer": "M1", "x": 20.5, "y": 30.5, "hierPath": "TOP/I1_LEAF", "mapped": true, "layerNumber": 1, "datatype": 0 } ]
```

Coordinates are world micrometres. `layer` is the name resolved through the layer map or
profile; a label on an unmapped layer keeps the raw `"<layer>/<datatype>"` string with
`mapped: false`. At most 200000 labels are written; `exportStatus.labelsTruncated`,
`labelsEmitted` and `maxLabels` report the bound. Labels are informational: they never create
pins or nets. Readers that do not know the field ignore it; in the browser it is available as
`api.layout.labels()` (see [EXTENSION_API.md](EXTENSION_API.md)).
