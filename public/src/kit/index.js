// The shared look of plugin panels and docks: `api.ui.kit` (docs/EXTENSION_API.md, "UI kit").
// Plain functions that build DOM when called; importing this module creates nothing.
// A page of its own (a plugin's standalone window) can import it too, together with public/kit.css.
import { button } from './dom.js';
import { badge, empty, form, numberInput, progress, tabs } from './controls.js';
import * as format from './format.js';
import { icons } from './icons.js';
import { createTable } from './table.js';

/** `storage` ({ get, set }) keeps a table's columns and grouping per `opts.id`. */
export function createKit(storage = null) {
  return Object.freeze({
    table(container, options = {}) {
      const prefix = options.id ? `table.${options.id}.` : '';
      const scoped = options.storage || (storage && options.id ? { get: (key, fallback) => storage.get(prefix + key, fallback), set: (key, value) => storage.set(prefix + key, value) } : null);
      return createTable(container, { ...options, storage: scoped });
    },
    form, tabs, progress, empty, badge, numberInput, button, format, icons,
  });
}
