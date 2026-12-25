// Built-in extensions: none. Analysis features are plugins (docs/PLUGINS.md). The list stays for builds that
// ship their own; it is read by public/src/extension-host.js after the viewer boots.
// Each entry is a module URL relative to this file, or { id, url, activation?, modes?, provides? }.
// activation "startup" (default) imports the module at boot and calls `activate(api)`;
// activation "lazy" only declares `modes` (listed in the Analysis switcher) and `provides` (services);
// the module is imported on the first activation of one of its modes or the first services.get().
// See docs/EXTENSION_API.md. A failing entry is reported with a toast and never stops the viewer.
export const builtinExtensions = [];
