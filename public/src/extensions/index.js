// Built-in extensions, activated by public/src/extension-host.js after the viewer boots.
// Each entry is a module URL relative to this file, or { id, url }. A module exports
// `activate(api)` (and optionally `id` and `deactivate()`); see docs/EXTENSION_API.md.
// A failing entry is reported with a toast and never stops the viewer or the other entries.
export const builtinExtensions = [
  { id: 'em-field', url: './em-field/index.js' },   // skin depth and magnetic field of inductors (docs/EM_OVERLAY.md)
];
