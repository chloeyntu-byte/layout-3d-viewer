// Built-in extensions, loaded by public/src/extension-host.js after the viewer boots.
// Each entry is a module URL relative to this file, or { id, url, activation?, modes?, provides? }.
// activation "startup" (default) imports the module at boot and calls `activate(api)`;
// activation "lazy" only declares `modes` (listed in the Analysis switcher) and `provides` (services);
// the module is imported on the first activation of one of its modes or the first services.get().
// See docs/EXTENSION_API.md. A failing entry is reported with a toast and never stops the viewer.
export const builtinExtensions = [
  // Skin depth, magnetic field and keep-out check around inductors (docs/EM_OVERLAY.md). Lazy: nothing
  // is imported until the mode is switched on or another extension asks for the passives service.
  { id: 'em-field', url: './em-field/index.js', activation: 'lazy',
    modes: [{ id: 'em-field', title: 'Skin depth & magnetic field', order: 10, requires: { layout: true },
              description: 'Magnetostatic field, skin depth and keep-out check around inductors and transformers' }],
    provides: ['passives'] },
];
