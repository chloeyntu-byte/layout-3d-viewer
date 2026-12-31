# Giving pins to a GDS/OAS or JSON layout

[中文](PIN_ANNOTATION.zh-CN.md)

GDS and OAS files usually have no OA terminals or nets. VL3D does not guess pins from text labels, from the nearest wire or from equal names. This procedure adds the port figures you name to a **new JSON file** and keeps the shapes, pins, hierarchy, names, sizes and world coordinates that are there. It needs no Cadence; the tool uses only the standard library of Python 3.6 or later. It extracts no devices, and it does not use the terminal name as the net name when you give no net.

## Try it with the example

In the project directory; the output file must not exist yet:

```bash
python3 tools/annotate_pins.py examples/pin-annotation-layout.json \
  --annotations examples/pin-annotations.json \
  --output /tmp/vl3d-annotated-example.json
```

Open the output in VL3D as a JSON file. Under `ANNOTATE/ROUTE` select **A**: Physical geometry starts from the two port figures on M1 and M3, which belong to one terminal, and finds 8 shapes. `ANNOTATE/CROSSING` has an **A**, too, but it belongs to another instance and connects only to its own M2 line. Two names are not joined because they are equal. The example is entirely synthetic, without PDK or private layout data.

## A sidecar for your own layout

1. Import the GDS or OAS file as VL3D JSON and check the top cell, the hierarchy paths and the layer map. Use the file import of the window, or the script:

   ```bash
   python3 tools/import_stream_layout.py /absolute/chip.gds \
     --top TOP --library STREAM --layer-map /absolute/layers.json \
     --output /absolute/new-chip.json
   ```

   It writes a JSON file and a gzip copy. Reading GDS needs gdstk or a complete KLayout; see the [stream import notes](../tools/STREAM_IMPORT.md). The annotation tool itself does not read GDS.

2. Make a template with the identity of this JSON and the paths to choose from. Use a new file name:

   ```bash
   python3 tools/annotate_pins.py /absolute/new-chip.json --inspect \
     > /absolute/chip-pins-template.json
   ```

   The template lists `availableHierarchyPaths`, `availableLayers` and the number of pin figures there are. Keep its `source` and `units`, and edit only `pins`, from what you know about the layout. `source.geometryDigest` ties the sidecar to the geometry, the hierarchy and the identity of the source; do not make one up.

3. Write one record for each pin figure. This shows the **format only**; path, layer and coordinates have to be your own:

   ```json
   {
     "hierPath": "TOP/U1",
     "terminal": "A",
     "name": "A",
     "layer": "METAL1",
     "worldBBox": {"min": [10.25, 20.5], "max": [11.25, 21.0]}
   }
   ```

   Coordinates are world coordinates of the top layout, in exactly the `units` given. The source JSON has to follow the viewer's [micrometre contract](LAYOUT_JSON.md); changing the word in `units` is no conversion. The tool does not rotate, move, scale or convert anything. `worldBBox` is for a rectangular pin you declare, not for the outline of a wire. `points: [[x,y], ...]` gives a simple polygon instead; with both, the box has to be the exact outline of the points. Concave polygons are fine; self-intersections, zero area and values that are not finite are refused. A sidecar takes no pins with holes and no centre-line paths: give the polygon of the port.

   Several figures of one terminal repeat `hierPath` and `terminal`, each with its own layer and figure. Terminals of the same name in different instances have different full paths. `name` may be left out and is then the terminal; Unicode, case and spaces are kept. `net` is optional and stays empty when it is left out; physical tracing needs no net name. Existing pins are not replaced, and duplicate figures or conflicting ids are errors.

4. Write another new JSON file and open it:

   ```bash
   python3 tools/annotate_pins.py /absolute/new-chip.json \
     --annotations /absolute/chip-pins-template.json \
     --output /absolute/new-chip-with-pins.json
   ```

   Only pin records, `pinCount` and a summary of where the annotation came from are added. The source and files that exist are never overwritten, and a failure leaves no half-written file. Choose a new name to do it again. The input may be `.json` or `.json.gz`; the output of the script is `.json`.

## While loading a layout

The import of a local JSON, GDS or OAS file under **Load** has an optional field for a pin annotation file: the **absolute path** of a `.json` file on the computer that runs the viewer. The request behind it:

```json
POST /api/streams/import
{"path":"/absolute/chip.gds","top":"TOP","library":"STREAM","layerMapPath":"/absolute/layers.json","pinAnnotationsPath":"/absolute/chip-pins-template.json"}
```

Import the layout once with the same top cell, library and layer map, check the JSON, and then make the sidecar. When the GDS file is imported again, these settings and the geometry must be the same. The server converts first, then checks the annotations, and then publishes a new cached JSON and gzip. When the check fails it shows E6009 and keeps the input and the last valid cache. The digest and the time of the annotations are part of the result, so changed annotations do not reuse an old trace. An annotated JSON that has all its pins can be opened as it is; do not apply the sidecar to it again.

## Errors and limits

| Error or symptom | What to do |
|---|---|
| Source identity / geometryDigest does not match | Run `--inspect` again on the JSON of the present conversion. See whether the top cell, library, layer names or geometry changed, and check the old annotations before you carry them over. |
| Different units | Give the coordinates in the units of the source JSON; the tool converts nothing. |
| Hierarchy path or layer does not exist | Copy the exact path or layer from the template. Correct the layer map first, then make a new template. |
| Invalid polygon / bbox | Use the real outline of the port and remove self-intersections, zero area or a box that differs from the points. The tool does not enlarge a port to make it connect. |
| Several components / missing seed | Do the figures belong to one terminal, do they touch a conductor, are the via end points right? Nothing is connected across a gap. |
| Output exists / duplicate pin | Choose a new output name; do not apply annotations that are already in the file. |

Annotations establish the identity and the geometry of pins. They **do not prove that device boundaries and technology rules are complete**. Without device information in the GDS, a physical trace may still be marked limited; that is another matter and needs evidence from the technology. See the [tracing contract](NET_TRACING_PLAN.md#interpreting-incomplete-rules) and the [table of what to do](USAGE.md#when-a-trace-is-incomplete). Do not declare a layout complete just to make the notice go away.
