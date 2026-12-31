// Engine service `api.tech` (docs/EXTENSION_API.md, "Technology"): one editable table of electrical layer
// data shared by all plugins. The table is built on the first get() of a layout and cached; the user's edits
// are stored per technology (the layer profile's id, or the layout library when there is no profile).
// No DOM and no viewer imports; the panel (panels/tech-panel.js) is imported when it is first opened.
import {
  DEFAULT_CUT_OHM, DEFAULT_POLY_OHM_SQ, DEFAULT_THICK_THRESHOLD_UM, ESTIMATE_NOTE, LIMIT_ASSUMPTIONS, MATERIALS, THICK_RULE,
  buildTechnology, editsFromDocument, estimateLimits, matchNames, mergeEdits, onlyDifferences, profileFromTechnology, renameLayers, techError,
} from '../tech-model.js';
import { ROLES, completeness, describedLayers, slabsFromLayers } from '../tech-stack.js';

const GENERIC_PROFILES = new Set(['', 'generic', 'generic-stream', 'stream-layer-map', 'synthetic', 'unknown', 'none']);
const UNNAMED_LIBRARY = 'STREAM'; // of a GDSII or OASIS file that was imported without one
const CUT_SAMPLES_PER_SCOPE = 8;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(deepFreeze); }
  return value;
}

// host: { data(), index(), layers(), dielectrics(), substrate(), storage: { get(key), set(key, value) }, emit(type, payload) }
export function createTechService(host) {
  let cache = null; // { data, table }
  let former = null; // the same of the layout before, until load() says what follows it
  let panel = null; // promise of the panel module, once opened

  function technologyId(data = host.data()) {
    if (!data) return '';
    const profile = String(data.technology?.profile ?? data.technology?.profileId ?? '').trim();
    if (!GENERIC_PROFILES.has(profile.toLowerCase())) return `profile:${profile}`;
    // Layer numbers of two stream files need not mean the same: without a library name each layout is a technology.
    return data.library && data.library !== UNNAMED_LIBRARY ? `library:${data.library}` : `layout:${data.cell || 'layout'}`;
  }

  const readEdits = (id = technologyId()) => { const edits = host.storage.get(id); return edits && typeof edits === 'object' && !Array.isArray(edits) ? edits : {}; };

  // Smallest drawn cut of a via or contact layer, from a few shapes per hierarchy scope.
  function drawnCuts() {
    let sizes = null;
    return (name) => {
      if (!sizes) {
        sizes = new Map();
        for (const [key, shapes] of host.index()?.shapesByScopeLayer || []) {
          const layer = key.slice(key.lastIndexOf('|') + 1).toUpperCase();
          for (let k = 0; k < Math.min(shapes.length, CUT_SAMPLES_PER_SCOPE); k += 1) {
            const box = shapes[k].bbox;
            if (!box) continue;
            const size = [Math.round((box.max[0] - box.min[0]) * 1e4) / 1e4, Math.round((box.max[1] - box.min[1]) * 1e4) / 1e4];
            const best = sizes.get(layer);
            if (size[0] > 0 && size[1] > 0 && (!best || size[0] * size[1] < best[0] * best[1])) sizes.set(layer, size);
          }
        }
      }
      return sizes.get(String(name).toUpperCase()) || null;
    };
  }

  const build = (edits) => buildTechnology({ layers: host.layers(), edits, dielectrics: host.dielectrics(), substrate: host.substrate(), technologyId: technologyId(), drawnCutUm: drawnCuts() });
  const drawnLayers = () => host.data()?.layers || [];
  // Dielectrics are entered at the heights of now; kept with them, they move when a layer does later.
  const withBasis = (edits, patch) => (patch.dielectrics && !patch.dielectricBasis
    ? { ...edits, dielectricBasis: Object.fromEntries(build(edits).layers.filter((layer) => ['metal', 'poly'].includes(layer.role) && !layer.sameAs).map((layer) => [String(layer.name).toUpperCase(), [layer.zBottomUm, layer.zTopUm]])) } : edits);

  function get() {
    const data = host.data();
    if (!data) { cache = null; return null; }
    if (cache?.data !== data) {
      cache = { data, table: deepFreeze(build(readEdits())) };
    }
    return cache.table;
  }

  function store(edits, source) {
    host.storage.set(technologyId(), Object.keys(edits).length ? edits : undefined);
    cache = null;
    host.emit('tech:changed', { technologyId: technologyId(), source });
    return get();
  }

  // What the picture shows against what is entered: 'same', 'structure' (roles, connections) or 'heights'.
  function drawing() {
    const data = host.data(); const drawn = host.drawn?.();
    if (!data || drawn === undefined) return 'same';
    const wanted = describedLayers(data.layers || [], get().layers, host.layers());
    if ((wanted?.structure || '[]') !== (drawn?.structure || '[]')) return 'structure';
    return (wanted?.heights || '[]') !== (drawn?.heights || '[]') ? 'heights' : 'same';
  }

  // Layers whose heights the layout does not know are placed by what is typed, one after the other. What a change of one of them
  // means for the others is therefore settled here, once, and kept as heights.
  function settle(before, edits, patch) {
    const list = Array.isArray(patch.layers) ? patch.layers.map((entry) => [entry?.name, entry]) : Object.entries(patch.layers || {});
    const typed = list.filter(([, entry]) => entry && ['thicknessUm', 'zBottomUm', 'gapBelowUm'].some((key) => entry[key] != null));
    if (typed.length !== 1) return edits;
    const [[given, change]] = typed; const name = String(given).toUpperCase();
    if (host.layers().find((layer) => String(layer.name).toUpperCase() === name)?.approximate !== true) return edits;
    const old = get(); const of = (table) => table.layers.find((layer) => layer.name.toUpperCase() === name);
    const own = edits.layers?.[name] || {}; const was = of(old);
    let result = edits;
    if (change.gapBelowUm != null && was.gapBelowUm != null) { // measured from the wire that lies below it now, whatever the file says
      const target = Number((was.zBottomUm - was.gapBelowUm + change.gapBelowUm).toFixed(6));
      if (Math.abs(of(build(edits)).zBottomUm - target) > 1e-6) result = mergeEdits(edits, { layers: { [name]: { zBottomUm: target } } });
    }
    const former = before.layers?.[name] || {};
    if (own.moveAbove !== true || (former.zBottomUm == null && former.gapBelowUm == null)) return result; // placed for the first time: nothing else moves
    const by = of(build(result)).zTopUm - was.zTopUm;
    const above = Object.keys(result.layers).filter((other) => other !== name && result.layers[other].zBottomUm != null
      && old.layers.some((layer) => layer.name.toUpperCase() === other && layer.zBottomUm >= was.zTopUm - 1e-6) && host.layers().some((layer) => String(layer.name).toUpperCase() === other && layer.approximate === true));
    return above.length && Math.abs(by) > 1e-9 ? mergeEdits(result, { layers: Object.fromEntries(above.map((other) => [other, { zBottomUm: Number((result.layers[other].zBottomUm + by).toFixed(6)) }])) }) : result;
  }

  const needLayout = () => { if (!host.data()) throw Object.assign(new Error('Open a layout first: technology edits belong to its technology'), { code: 'VL3D-E9003' }); };

  const api = Object.freeze({
    get,
    set(patch) { needLayout(); const before = readEdits(); return store(withBasis(settle(before, mergeEdits(before, patch), patch), patch), 'user'); },
    // The user's edits only, or null fields to undo them: reset() all, reset('M6') one layer.
    edits: () => JSON.parse(JSON.stringify(readEdits())),
    reset(layer) { needLayout(); return store(layer == null ? {} : mergeEdits(readEdits(), { layers: { [layer]: null } }), 'reset'); },
    // `names`: { NAME_IN_THE_FILE: 'LAYER' | '' } where match() found nothing or the wrong one.
    import(document, { names = null } = {}) {
      needLayout();
      let edits = editsFromDocument(document, drawnLayers());
      if (!document.edits || document.layers) {
        const drawn = get().layers.map((layer) => layer.name); const wanted = Object.keys(edits.layers || {});
        const pairs = { ...matchNames(edits, drawn), ...names };
        // Not found and nothing said about it: kept, another cell of the technology may have the layer.
        edits = renameLayers(edits, Object.fromEntries(Object.entries(pairs).filter(([name, target]) => target || Object.hasOwn(names || {}, name))));
        const here = new Set(drawn.map((name) => name.toUpperCase()));
        const others = Object.keys(edits).some((key) => key !== 'layers' && key !== 'dielectricBasis');
        if (wanted.length && !Object.keys(edits.layers || {}).some((name) => here.has(name)) && !(others && names)) {
          throw techError('layers', `none of the ${wanted.length} layers in the file (${wanted.slice(0, 5).join(', ')}${wanted.length > 5 ? ', …' : ''}) is in this layout (${drawn.slice(0, 5).join(', ')}${drawn.length > 5 ? ', …' : ''})`);
        }
      }
      return store(document.edits ? edits : withBasis(onlyDifferences(edits, build({})), edits), 'import');
    },
    // Is the 3D view drawn with the heights of the table? draw() does so; it takes as long as opening the layout.
    isDrawn: () => drawing() === 'same',
    async draw() { needLayout(); if (drawing() !== 'same') await host.redraw?.(); },
    // Before import(): { NAME_IN_THE_FILE: 'LAYER' | '' } for the layers the layout does not have under that name; '' was not found.
    // A file of this very technology has its names: a layer that is missing here belongs to another cell.
    match(document) { needLayout(); return document?.edits && (!document.layers || document.technologyId === get().technologyId) ? {} : matchNames(editsFromDocument(document, drawnLayers()), get().layers.map((layer) => layer.name)); },
    // What the results of each official plugin rest on, and what of it is still a placeholder.
    completeness: () => completeness(get()),
    // A start for a technology without dielectrics: one slab beside each wire and one in each gap.
    suggestDielectrics: () => { const table = get(); return table ? slabsFromLayers(table.layers, { floor: table.substrate.zTopUm, epsilonR: table.defaultEpsilonR }) : []; },
    // The table as a layer profile (docs/LAYER_PROFILES.md), for the next import of layouts of this technology.
    exportProfile() { const table = get(); return table ? JSON.parse(JSON.stringify(profileFromTechnology(table, drawnLayers()))) : null; },
    // limits({ material, thicknessUm, heightUm }): the estimate for a line, in mA/um2.
    defaults: () => ({
      note: ESTIMATE_NOTE, thickThresholdUm: DEFAULT_THICK_THRESHOLD_UM, thickRule: THICK_RULE, assumptions: LIMIT_ASSUMPTIONS, limits: (line) => estimateLimits(line, get()?.assumptions), materials: MATERIALS, roles: ROLES,
      resistancePerCutOhm: DEFAULT_CUT_OHM, polySheetResistanceOhmSq: DEFAULT_POLY_OHM_SQ,
    }),
    // What a backend needs, as plain JSON: the resolved table plus the edits it came from.
    export() { const table = get(); return table ? JSON.parse(JSON.stringify({ ...table, edits: readEdits() })) : null; },
    async openPanel(options = {}) {
      panel ||= import('./panels/tech-panel.js');
      return (await panel).openTechPanel(api, host.subscribe, options, () => host.emit('tech:closed', {}));
    },
  });
  return {
    api,
    clear() { former = cache; cache = null; },
    // After a reload the table goes on, unless heights or roles changed, or a cut came or went (their drawn size counts).
    load(changed = null) {
      const upper = (name) => String(name).toUpperCase();
      const isCut = (name) => { const layer = former.table.layers.find((item) => upper(item.name) === upper(name)); return !layer || ['via', 'contact'].includes(layer.role); };
      if (former && changed?.boxes && !changed.parts.stack && !changed.boxes.some(({ layer }) => isCut(layer))) cache = { data: host.data(), table: former.table };
      former = null;
    },
    technologyId,
    // Heights that are only drawing heights are replaced by entered ones without being asked.
    drawing: () => ({ state: drawing(), placeholder: Boolean(host.data()) && host.layers().some((layer) => layer.approximate && ['metal', 'poly'].includes(get().layers.find((row) => row.name === layer.name)?.role)) }),
    /** For a layout about to be drawn: its layers as described in the edits of its technology, or null. `stack`: heights of the file. */
    describe(plain, layers, stack) {
      const edits = readEdits(technologyId(plain));
      if (!edits.layers) return null;
      return describedLayers(layers, buildTechnology({ layers: stack, edits, drawnCutUm: () => null }).layers, stack);
    },
    // The stored edits were replaced from outside (user-store.js).
    reload() { cache = null; host.emit('tech:changed', { technologyId: technologyId(), source: 'sync' }); },
  };
}
