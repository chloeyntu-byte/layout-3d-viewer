# Layout 3D Viewer 1.2.0

The browser client gains analysis modes, much better finding and pointing, section and layer tools, and an extension API, and it handles large layouts far more smoothly.

## Highlights

- **Skin depth and magnetic field around coils.** Choose *Analysis ▾ → Skin depth & magnetic field*. Inductors and transformers are found by name (or added by hand); the field appears as shells, a volume or a contour slice, next to a per-layer table of δ, t/δ and R_ac/R_dc.
- **Magnetic keep-out check.** Set a |B| threshold and get the modules, devices or nets inside it, with locate and CSV/JSON export.
- **Find and point.** Fuzzy search with wildcards and prefixes over pins, modules, nets, text labels, layers and cells, previewed in 3D as you move through the results. Several nets at once in distinct colours. Hover, click, double click, Alt+click and a right-click menu on the geometry itself.
- **Section, ruler and explode.** Cut at any angle, read layer thickness, gaps, widths and spacings on the cut face, measure between two points, or pull the layers apart.
- **View options.** Every optional visual feature has one switch and a cost class; a feature that is off costs nothing. Without a GPU a low-resource preset is chosen automatically.
- **Faster on large layouts.** On a synthetic 123,000-shape layout, draw calls drop from 2,752 to 34 and CPU time per still frame from 34 to 2 ms; the automatic software-rendering geometry then cuts still-frame time by a further 59–70 %. Measured with software rendering, not on a GPU.
- **Extension API.** Mount your own tool with `vl3d web --extension DIR`: panels, heat maps on shapes, overlays, analysis modes and a local backend. See `docs/EXTENSION_API.md`.
- **Embeddable native preview.** `native/embed.py` puts a 3D layout preview with pin labels into another Tk program.

Try it without any EDA tools: `./bin/vl3d web --no-oa`, then *Examples → Octagon inductor* or *Twin coils*.

## Upgrading from 1.1

- **Layer names.** The generic fallback now uses the neutral name `RES_BLOCK` for the resistor-protection mask and no longer recognises the process-flavoured abbreviation it had before. Such a layer stays hidden and unrouted but is reported as `unknown`. Declare your process's own names in your layer profile; `docs/LAYER_PROFILES.md` has a snippet.
- Existing layout JSON files, layer profiles, URL parameters, command-line options, environment variables and error codes keep working.
- Files that imported `public/src/viewer-next.js` internals must follow the new modules in `public/src/viewer/` (`docs/ARCHITECTURE.md`).

## Known limitations

- The field view is a **magnetostatic estimate** from the DC current distribution. It has no substrate eddy currents and no proximity effect. Use an EM solver for sign-off.
- Performance was measured with software rendering only. Nothing has been verified on a machine with a GPU.
- Passive devices are recognised by name. A coil in a module with an unrelated name must be added by hand, and without pins its ports are guessed.
- The native client's *approximate stack* notice does not yet use the new conductor-layer accuracy fields.
- Text labels through the optional KLayout import path have not been tested with a KLayout build that reads GDS; the default gdstk path is tested.
- Developed and tested on Linux. Windows and macOS are untested.

See `CHANGELOG.md` for the full list.
