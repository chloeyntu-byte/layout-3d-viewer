# Layout 3D Viewer 1.3.1

Fixes for what a run through complete designs brought up:

- OA libraries open with layer profiles that note where a connection comes from.
- A contact that lands on poly and diffusion keeps both after a layer profile was imported.
- *Technology* names the wires that are still placeholders, and says that a given sheet resistance does not follow a new thickness, with a button to scale it.
- In a narrow window the panel of an analysis comes to the front.
- A layer found with the find box no longer stays the only one shown.

The rest of these notes is about 1.3 as a whole.

VL3D becomes an engine with a plugin platform: the viewer opens, searches, cuts and renders layouts, and analysis comes from plugins that you switch on in the *Analysis* menu.

## Highlights

- **Plugins.** Three official ones: RCprobe (parasitic R and C, coupling neighbours), EMprobe (magnetic field of coils, skin depth, keep-out list) and Iprobe (simulated currents and current density against each layer's limits). Point the viewer at their folder with `vl3d web --plugins DIR`, or keep it with `vl3d plugins add DIR`. *Analysis ▾ → Manage plugins…* shows what is installed, where it comes from and why something does not start.
- **One technology table.** *Layers → Technology…* lists material, thickness, conductivity, resistance per cut and current limits of every layer, says where each value comes from, and lets you change it or load your layer profile. Everything a plugin computes uses it. Values nobody provided are marked as defaults, estimates or placeholders.
- **Inductors and transformers** are found by name or marked by hand (*Inspector → Passives*), with windings, ports and shields.
- **Fast updates without a GPU.** With a resting camera, heat maps, point clouds and time scrubbing redraw only what changed.
- **Reload on save.** A layout that was opened through the local server is read again when its file changes; camera, selection, section and analysis mode stay.
- **For plugin authors.** Tables, forms and tabs in the viewer's look (`api.ui.kit`), point clouds, arrows and per-shape opacity, and one shared backend process for several plugins. See `docs/PLUGINS.md` and `docs/EXTENSION_API.md`.

Try it without any EDA tools: `./bin/vl3d web --no-oa --plugins examples/plugins`, then *Examples → Octagon inductor*.

## Upgrading from 1.2

- **Skin depth & magnetic field moved to the EMprobe plugin.** Links with `?mode=em-field` or `?em=1` open it, or say how to install it. Coils you had marked by hand and your name words move to *Inspector → Passives* the first time a layout is opened.
- Technology edits and marked passives are now also kept on the computer that runs the viewer (`~/.config/vl3d/user-data`), not only in the browser.
- Three of the example layouts became test fixtures (`tests/fixtures/`); *Octagon inductor* and *Twin coils* stay in the *Examples* menu.
- Layout files, layer profiles, URL parameters, command-line options, environment variables, error codes and extensions written for 1.2 keep working. `api.services.get('passives')` is deprecated in favour of `api.passives`.

## Known limitations

- The default current limits are **a generic estimate from material, thickness and self-heating, not the rules of any process**. Enter your own before sign-off.
- Plugin results are quick engineering estimates, not sign-off.
- Performance was measured with software rendering only. Nothing has been verified on a machine with a GPU.
- Passive devices are recognised by name. A coil in a module with an unrelated name must be marked by hand, and without pins its ports are guessed.
- Developed and tested on Linux.
