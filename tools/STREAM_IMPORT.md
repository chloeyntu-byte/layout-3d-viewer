# Importing GDSII and OASIS into VL3D

[中文](STREAM_IMPORT.zh-CN.md)

GDSII and OASIS files are read with `gdstk`. `./bin/vl3d setup --native --install` puts a suitable version into an environment of your own; `python -m pip install --only-binary :all: "gdstk<1"` adds it to a Python you use already. The system Python is not changed. A complete KLayout stays an optional fallback; this project does not install, repair or change a KLayout of the system.

KLayout is used only with `--parser klayout`, with `--klayout`, or automatically when there is no `gdstk`. It needs its database plugins in the same version as the program. If they are missing, have the installation completed, or choose a portable one with `KLAYOUT_BIN` or `--klayout /path/to/complete/klayout`.

In the native client **Open file** takes `.json`, `.json.gz`, `.gds`, `.gdsii`, `.oas` and `.oasis`. A stream file with several top cells offers them for a choice; no JSON has to be made beforehand.

## One file

```bash
python3 tools/import_stream_layout.py chip.gds \
  --output build/chip.json \
  --library STREAM \
  --top TOP
```

The output is compact JSON of schema v2, together with `chip.json.gz`. `--top` is required when the file has several top cells. `--parser auto`, the default, prefers `gdstk`; it can be fixed to `gdstk` or `klayout`.

## Into the viewer's manifest

```bash
DATA_DIR="${VL3D_DATA_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/vl3d/data}"
mkdir -p "$DATA_DIR"
python3 tools/import_stream_layout.py chip.oas \
  --output "$DATA_DIR/STREAM@TOP@layout.json" \
  --library STREAM \
  --top TOP \
  --manifest "$DATA_DIR/manifest.json" \
  --manifest-mode merge \
  --manifest-prefix data
```

The viewer reads its cache from `$XDG_CACHE_HOME/vl3d/data`, by default `~/.cache/vl3d/data`; `VL3D_DATA_DIR` overrides it. Data does not belong into the source directory.

A layout JSON that exists is not overwritten unless you give `--force`, and is then saved as `.bak-YYYYMMDD-HHMMSS` first. So is an existing manifest before it is merged or replaced; `--no-backup` switches that off.

Name new files `library@cell@view.json`, so that `__` in a library or cell name cannot be mistaken. Files named `library__cell__view.json` that an older manifest refers to are still read.

## Recognising the PDK, and layer maps

A stream file has layer and datatype numbers and no other technology information. A profile you name comes first, then the profile directories under *Advanced* (their number and size are limited), then the generic profile. A set of numbers alone does not identify a technology: a profile is applied by itself only when the technology name and the layers agree and there is one candidate. That is recorded in `technology.profileMatch` and as notice `VL3D-E5007`. Unknown layers keep their data, are hidden at first, and are never taken for confirmed metal or vias.

When candidates conflict or the evidence is not enough, choose the PDK profile or layer map under **Load / Load setup** and import again (`--pdk-profile` / `--layer-map` for the script). Further directories are given with `--pdk-profile-dir /absolute/real/path`, which can be repeated; the number of directories and files and their size are limited, and odd profiles are refused. No numbers of a real process come with this repository; supply your own. Purposes such as active, well, implant, marker, dummy and fill are not conductors; poly / GT and contact / CT are kept. An authoritative map takes heights from the complete stack. Without calibration heights are for display only, and nothing about the electrical ends of a via follows from them.

A map to the viewer's layer names and stack can also be written by hand:

```json
{
  "201/0": {"name":"METAL1","kind":"metal","stackIndex":3,"thickness":0.2},
  "202/0": {"name":"VIA12","kind":"via","stackIndex":4,"thickness":0.1,"lowerLayer":"METAL1","upperLayer":"METAL2"},
  "203/0": {"name":"METAL2","kind":"metal","stackIndex":5,"thickness":0.2}
}
```

Without a map, or when none can be identified, layers are called `L<layer>_D<datatype>`, and every shape and layer keeps its `layerNumber` and `datatype`. An entry may set `purpose`; shapes still keep the datatype of the file. Vias and contacts need a `lowerLayer` and `upperLayer` (or the plural forms) you have evidence for: the drawn position and the number of a metal do not replace that rule.

## What is in the data

- Boxes, polygons and paths are expanded through the hierarchy to world coordinates. Instances keep their hierarchy path, master, bounding box and transformation.
- Polygons with holes are cut into trapezoids without holes, so that the 3D side does not fill them. There can be more shapes than in the file.
- Text (GDSII TEXT, OASIS TEXT) makes no geometry. It goes into the optional top-level list `labels`: `{ text, layer, x, y, hierPath, mapped, layerNumber, datatype }`, in µm and world coordinates. `layer` is the name from the layer map or profile; a layer without one keeps `"<layer>/<datatype>"` and `mapped: false`. At most 200000 are kept; beyond that `exportStatus.labelsTruncated = true`, with `labelsEmitted` and `maxLabels`. gdstk and KLayout give the same; older readers ignore the field.
- Other objects, such as edges, are skipped and counted in `exportStatus.unsupportedShapesSkipped`.
- GDSII and OASIS do not have the nets, terminals and pins of OA, so `pins`, `connections` and the `net` of shapes are empty. An authoritative layer map can restore the display of a separate pin purpose, but terminals and nets cannot be rebuilt reliably from geometry. To trace from pins, use the OA exporter or give hierarchy path, layer and world coordinates as described in [PIN_ANNOTATION.md](../docs/PIN_ANNOTATION.md). Annotations guess no nets, change no shapes and add no device rules.
- `--resource-mode low|balanced|large` limits depth and shapes to `6/100000`, `8/200000` and `16/1000000`. `--max-depth` and `--max-shapes` set other limits; an unlimited number of shapes, or 0, is not accepted.
- At a limit the usable part is kept and `exportStatus.complete=false`, `truncationReasons` and the warning `VL3D-E4004` say so, instead of running out of memory.

## Tests

```bash
python3 tools/test_stream_import.py
# with the KLayout fallback as well:
KLAYOUT_BIN=/path/to/complete/klayout python3 tools/test_stream_import.py
```

They make a GDSII and an OASIS file with a box, a polygon, a path, an array and two levels of hierarchy in a temporary directory and check the JSON and gzip, layer numbers and datatypes, hierarchy paths, an optional layer map and the merging into a manifest.
