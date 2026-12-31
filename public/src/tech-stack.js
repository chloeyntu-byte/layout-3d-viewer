// The build-up behind the technology table (tech-model.js): what each layer is, where it lies once the user has changed
// thicknesses and gaps, the dielectrics between the layers, the substrate, and what is still a placeholder.
// Pure functions; docs/EXTENSION_API.md, "Technology".

export const ROLES = Object.freeze({
  metal: 'Metal', via: 'Via', contact: 'Contact', poly: 'Poly', active: 'Diffusion', marker: 'Marker', ignore: 'Ignored',
});
const ROLE_NAMES = Object.freeze({ metal: 'metal', routing: 'metal', via: 'via', contact: 'contact', cut: 'contact', poly: 'poly', gate: 'poly', active: 'active', diffusion: 'active', diff: 'active', od: 'active', marker: 'marker', ignore: 'ignore', ignored: 'ignore' });
export const roleName = (value) => ROLE_NAMES[String(value ?? '').trim().toLowerCase()] || null;
export const isCutRole = (role) => role === 'via' || role === 'contact';
export const isWireRole = (role) => role === 'metal' || role === 'poly';
/** Roles with a thickness and a place in the stack. */
export const STACKED = Object.freeze(['metal', 'poly', 'via', 'contact', 'active']);

export const DEFAULT_EPSILON_R = 3.9; // silicon dioxide
const upper = (value) => String(value ?? '').trim().toUpperCase();
const tidy = (value) => Number(value.toFixed(6));
const EPS = 1e-6;

/**
 * Heights after the user's edits. entries: [{ name, role, bottom, top, own: { thicknessUm?, zBottomUm?, gapBelowUm?,
 * moveAbove? }, lower?, upper?, linked?, open? }] with the heights of the layout. A layer grows upwards from its bottom face, and
 * nothing else moves but its cuts; own.moveAbove === true: what is above moves along, a gap is stretched with what is in it.
 * `linked`: a cut that lies between the two layers it names, wherever they are. `open`: the layout has no height for it, only one for
 * drawing (placeOpen). Returns { of: Map name -> [bottom, top], at(z) }.
 */
export function restack(entries, floor = 0) {
  const steps = [];
  const within = (z, { bottom, height }, isBottom) => (height > EPS ? Math.min(1, Math.max(0, (z - bottom) / height)) : (isBottom ? z >= bottom - EPS : z > bottom + EPS) ? 1 : 0);
  const shifted = (z, isBottom = false) => (steps.length ? tidy(steps.reduce((sum, step) => sum + step.delta * within(z, step, isBottom), z)) : z);
  const wires = entries.filter((entry) => isWireRole(entry.role));
  const given = entries.filter((entry) => !entry.open);
  const sorted = [...given].sort((a, b) => a.bottom - b.bottom || a.top - b.top);
  const fixed = new Map();
  const moved = new Set(); // wires that moved alone: their cuts follow
  const bottomNow = (entry) => fixed.get(entry)?.start ?? shifted(entry.bottom, true);
  const topNow = (entry) => bottomNow(entry) + (entry.own.thicknessUm ?? entry.top - entry.bottom);
  for (const entry of sorted) {
    const { own, bottom, top } = entry;
    const follow = own.moveAbove === true;
    const height = Math.max(0, top - bottom);
    let start = null;
    if (own.zBottomUm != null || own.gapBelowUm != null) {
      const next = given.filter((wire) => isWireRole(wire.role) && wire !== entry && wire.top <= bottom + EPS).reduce((best, wire) => (best && best.top >= wire.top ? best : wire), null);
      const below = Math.max(next?.top ?? -Infinity, Math.min(floor, bottom));
      const target = own.zBottomUm ?? tidy((next && next.top >= below ? topNow(next) : below) + own.gapBelowUm);
      const delta = target - shifted(bottom, true);
      if (!follow) start = target;
      else if (Math.abs(delta) > EPS / 10) steps.push({ bottom: below, height: bottom - below, delta });
    }
    const thickness = own.thicknessUm ?? null;
    if (thickness != null && follow) { if (Math.abs(thickness - height) > EPS / 10) steps.push({ bottom, height, delta: thickness - height }); }
    if (!follow && (start != null || thickness != null)) { fixed.set(entry, { start, thickness }); if (isWireRole(entry.role)) moved.add(upper(entry.name)); }
  }
  const of = new Map();
  for (const entry of given) {
    const alone = fixed.get(entry);
    const bottom = alone?.start ?? shifted(entry.bottom, true);
    // Cuts fill the gap they are in; a wire keeps its thickness.
    const top = entry.own.thicknessUm != null ? bottom + entry.own.thicknessUm : isCutRole(entry.role) && !alone ? shifted(entry.top) : bottom + (entry.top - entry.bottom);
    of.set(upper(entry.name), [steps.length || alone ? tidy(bottom) : bottom, steps.length || alone ? tidy(top) : entry.top]);
  }
  placeOpen(wires, of, floor);
  // Anything else at a height of the layout goes with the wires around it.
  const alone = fixed.size > 0 || wires.some((wire) => wire.open);
  const along = alone && wires.some((wire) => { const [bottom, top] = of.get(upper(wire.name)); return Math.abs(bottom - wire.bottom) > EPS || Math.abs(top - wire.top) > EPS; })
    ? heightsAlong([[floor, floor], ...wires.flatMap((wire) => { const [bottom, top] = of.get(upper(wire.name)); return [[wire.bottom, bottom], [wire.top, top]]; })]) : null;
  const at = along || ((z) => shifted(z));
  for (const entry of entries) {
    if (!entry.open || isWireRole(entry.role)) continue;
    const { own } = entry; const bottom = own.zBottomUm ?? at(entry.bottom);
    of.set(upper(entry.name), [bottom, own.thicknessUm != null || own.zBottomUm != null ? tidy(bottom + (own.thicknessUm ?? entry.top - entry.bottom)) : at(entry.top)]);
  }
  for (const entry of entries) {
    if (!isCutRole(entry.role) || entry.own.thicknessUm != null) continue;
    const ends = [entry.lower, entry.upper].map(upper);
    if (!entry.linked && !ends.some((name) => moved.has(name))) continue;
    const [low, high] = ends.map((name) => of.get(name));
    if (low && high && high[0] > low[1]) of.set(upper(entry.name), [low[1], high[0]]);
  }
  return { of, at: (z) => (Number.isFinite(Number(z)) ? at(Number(z)) : z) };
}

/**
 * Wires without a height of their own. One with a height that was typed lies exactly there, one with a gap that far above the
 * wire below. The others stay at the height they are drawn at while that fits between those, else they are fitted in, in the order of the stack.
 */
function placeOpen(wires, of, floor) {
  if (!wires.some((wire) => wire.open)) return;
  const thicknessOf = (wire) => wire.own.thicknessUm ?? wire.top - wire.bottom;
  const anchor = (wire) => (wire.open ? wire.own.zBottomUm : of.get(upper(wire.name))[0]);
  const order = [...wires].sort((a, b) => a.bottom - b.bottom || a.top - b.top);
  const gapOf = new Map(order.map((wire, k) => [wire, Math.max(0, wire.bottom - (k ? order[k - 1].top : floor))]));
  // Heights that are known decide the order among each other.
  const known = order.filter((wire) => anchor(wire) != null);
  const ranked = [...known].sort((a, b) => anchor(a) - anchor(b) || order.indexOf(a) - order.indexOf(b));
  known.map((wire) => order.indexOf(wire)).forEach((slot, k) => { order[slot] = ranked[k]; });
  const put = (wire, bottom) => { of.set(upper(wire.name), [tidy(bottom), tidy(bottom + thicknessOf(wire))]); return bottom + thicknessOf(wire); };
  let low = floor; let waiting = [];
  const fit = (high) => {
    let top = low;
    const stays = waiting.every((wire) => { const from = wire.own.gapBelowUm != null ? top + wire.own.gapBelowUm : wire.bottom; const fits = from >= top - EPS; top = from + thicknessOf(wire); return fits; }) && top <= high + EPS;
    // Gaps nobody typed give way, down to nothing; what then still does not fit overlaps, and stackProblems() says so.
    const typed = waiting.reduce((sum, wire) => sum + thicknessOf(wire) + (wire.own.gapBelowUm ?? 0), 0);
    const loose = waiting.reduce((sum, wire) => sum + (wire.own.gapBelowUm != null ? 0 : gapOf.get(wire)), 0);
    const share = high === Infinity || !(loose > 0) ? 1 : Math.min(1, Math.max(0, (high - low - typed) / loose));
    for (const wire of waiting) low = put(wire, wire.own.gapBelowUm != null ? low + wire.own.gapBelowUm : stays ? wire.bottom : low + share * gapOf.get(wire));
    waiting = [];
  };
  for (const wire of order) {
    const bottom = anchor(wire);
    if (bottom == null) { waiting.push(wire); continue; }
    fit(bottom);
    low = wire.open ? put(wire, bottom) : of.get(upper(wire.name))[1];
  }
  fit(Infinity);
}

/** Heights [[from, to], …] -> z: straight between the pairs, shifted beyond them. */
export function heightsAlong(pairs) {
  const knots = [];
  for (const [from, to] of [...pairs].filter((pair) => pair.every(Number.isFinite)).sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = knots.at(-1);
    if (!last || (from > last[0] + EPS && to >= last[1])) knots.push([from, to]);
  }
  return (z) => {
    if (!knots.length) return z;
    if (z <= knots[0][0]) return tidy(z + knots[0][1] - knots[0][0]);
    const last = knots.at(-1);
    if (z >= last[0]) return tidy(z + last[1] - last[0]);
    let k = 1;
    while (knots[k][0] < z) k += 1;
    const [a, b] = [knots[k - 1], knots[k]];
    return tidy(a[1] + (b[1] - a[1]) * (z - a[0]) / (b[0] - a[0]));
  };
}

/** One slab beside every wire and one in every gap, from the substrate to the top of the stack: a start for a technology without any. */
// `assumed`: nobody has said that the constant is right.
export function slabsFromLayers(layers, { floor = 0, epsilonR = DEFAULT_EPSILON_R } = {}) {
  const wires = layers.filter((layer) => isWireRole(layer.role) && !layer.sameAs && layer.zTopUm > layer.zBottomUm).sort((a, b) => a.zBottomUm - b.zBottomUm);
  const slabs = [];
  let from = floor;
  let last = '';
  for (const wire of wires) {
    if (wire.zTopUm <= from + EPS) continue;
    if (wire.zBottomUm > from + EPS) slabs.push({ name: last ? `${last} to ${wire.name}` : `Below ${wire.name}`, zBottomUm: from, zTopUm: wire.zBottomUm, epsilonR, assumed: true });
    slabs.push({ name: `Beside ${wire.name}`, zBottomUm: Math.max(from, wire.zBottomUm), zTopUm: wire.zTopUm, epsilonR, assumed: true });
    from = wire.zTopUm; last = wire.name;
  }
  return slabs;
}

// ---- how complete is it ------------------------------------------------------------------------------------
const PLACEHOLDER = new Set(['assumed', 'default']);
const given = (layer, key) => layer.sources[key] !== undefined && !PLACEHOLDER.has(layer.sources[key]);
const resistance = (layer) => given(layer, 'sheetResistanceOhmSq') || given(layer, 'conductivitySPerM');
const placed = (layer) => given(layer, 'thicknessUm') && given(layer, 'zBottomUm');
const connected = (layer) => Boolean((layer.lowerLayer || layer.lowerLayers) && (layer.upperLayer || layer.upperLayers));

/**
 * What the results of the official plugins rest on: { plugin, results: [{ result, checks: [{ what, view, layers: missing,
 * total, given }], complete }], complete }. A value counts as given when it comes from the profile, the user or the
 * drawing, or was computed from such values.
 */
export function completeness(table) {
  if (!table) return [];
  const own = table.layers.filter((layer) => !layer.sameAs);
  const metals = own.filter((layer) => layer.role === 'metal');
  const thick = metals.filter((layer) => layer.thickClass === 'thick');
  const wires = own.filter((layer) => isWireRole(layer.role));
  const cuts = own.filter((layer) => isCutRole(layer.role));
  const check = (what, view, layers, test) => { const missing = layers.filter((layer) => !test(layer)).map((layer) => layer.name); return { what, view, layers: missing, total: layers.length, given: layers.length - missing.length }; };
  const single = (what, view, is) => ({ what, view, layers: is ? [] : [''], total: 1, given: is ? 1 : 0 });
  const needs = [
    ['RCprobe', 'R', [check('Sheet resistance', 'metal', wires, resistance), check('Resistance per cut', 'cut', cuts, (layer) => given(layer, 'resistancePerCutOhm')), check('Connected layers', 'cut', cuts, connected)]],
    ['RCprobe', 'C', [check('Thickness and height', 'metal', wires, placed), table.dielectricsSource === 'none' ? single('Dielectric constants', 'dielectric', table.epsilonSources.defaultEpsilonR === 'user')
      : { what: 'Dielectric constants', view: 'dielectric', layers: table.dielectrics.filter((slab) => slab.assumed).map((slab) => slab.name || ''), total: table.dielectrics.length, given: table.dielectrics.filter((slab) => !slab.assumed).length }]],
    ['EMprobe', 'Skin effect', [check('Thickness', 'metal', thick, (layer) => given(layer, 'thicknessUm')), check('Conductivity', 'metal', thick, resistance)]],
    ['EMprobe', 'Magnetic field', [check('Height', 'metal', thick, placed)]],
    ['Iprobe', 'Current split', [check('Sheet resistance', 'metal', wires, resistance), check('Resistance per cut', 'cut', cuts, (layer) => given(layer, 'resistancePerCutOhm'))]],
    ['Iprobe', 'Current density', [check('Thickness', 'metal', metals, (layer) => given(layer, 'thicknessUm')), check('Current limits', 'metal', metals, (layer) => ['jAvgMaPerUm2', 'jRmsMaPerUm2', 'jPeakMaPerUm2'].every((key) => given(layer, key))),
      check('Cut limits', 'cut', cuts, (layer) => ['iAvgMaPerCut', 'iRmsMaPerCut', 'iPeakMaPerCut'].every((key) => given(layer, key)))]],
  ];
  const plugins = new Map();
  for (const [plugin, result, checks] of needs) {
    if (!plugins.has(plugin)) plugins.set(plugin, { plugin, results: [] });
    const real = wires.length ? checks.filter((item) => item.total > 0) : [single('Known conductors', 'layers', false)];
    plugins.get(plugin).results.push({ result, checks: real, complete: real.length > 0 && real.every((item) => !item.layers.length) });
  }
  return [...plugins.values()].map((entry) => ({ ...entry, complete: entry.results.every((item) => item.complete) }));
}

/** The metals and poly whose thickness, height or resistance is still a placeholder for the results of a plugin (limits are told apart). */
export const missingWires = (entry) => [...new Set((entry?.results || []).flatMap((item) => item.checks.filter((check) => check.view === 'metal' && check.what !== 'Current limits').flatMap((check) => check.layers.filter(Boolean))))];

/** Layers that cannot be as they are entered: [{ layer, message }]. */
// `order`: names of the wires whose place among each other the layout knows, from below.
export function stackProblems(layers, order = []) {
  const problems = [];
  const wires = layers.filter((layer) => isWireRole(layer.role) && !layer.sameAs && layer.zTopUm > layer.zBottomUm).sort((a, b) => a.zBottomUm - b.zBottomUm || a.zTopUm - b.zTopUm);
  const edited = (layer) => layer.sources.zBottomUm === 'user' || layer.sources.thicknessUm === 'user';
  const guess = (layer) => (layer.sources.zBottomUm === 'assumed' ? ', whose height is not given yet' : '');
  for (let k = 1; k < wires.length; k += 1) {
    const high = wires[k];
    const low = wires.slice(0, k).filter((wire) => high.zBottomUm < wire.zTopUm - EPS && (edited(wire) || edited(high))).at(-1);
    if (low) problems.push({ layer: high.name, message: `${high.name} starts at ${high.zBottomUm} um, inside ${low.name} (up to ${low.zTopUm} um)${guess(low) || guess(high)}` });
  }
  const byName = new Map(layers.map((layer) => [upper(layer.name), layer]));
  const known = order.map((name) => byName.get(upper(name))).filter((layer) => wires.includes(layer));
  known.forEach((layer, k) => {
    const under = known.slice(k + 1).find((other) => other.zBottomUm < layer.zBottomUm - EPS && (edited(layer) || edited(other)));
    if (under) problems.push({ layer: layer.name, message: `${layer.name} (${layer.zBottomUm} um) lies above ${under.name} (${under.zBottomUm} um), but belongs below it${guess(under) || guess(layer)}` });
  });
  for (const layer of layers) {
    if (!isCutRole(layer.role) || layer.sameAs || !connected(layer)) continue;
    const [low, high] = [layer.lowerLayer, layer.upperLayer].map((name) => byName.get(upper(name)));
    if (low && high && low.zBottomUm > high.zBottomUm + EPS && (edited(low) || edited(high))) problems.push({ layer: layer.name, message: `${layer.name} goes from ${low.name} up to ${high.name}, but ${high.name} lies below` });
  }
  for (const layer of layers) {
    if (isCutRole(layer.role) && !layer.sameAs && layer.sources.role === 'user' && !connected(layer)) problems.push({ layer: layer.name, message: `${layer.name}: choose the two layers it connects` });
  }
  return problems;
}

// ---- the drawing ---------------------------------------------------------------------------------------------
const textOf = (list) => JSON.stringify(list.map((entry) => JSON.stringify(entry)).sort()); // whatever order the layers are in
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;
/**
 * The layers of the layout file as the user described them: roles, connections and heights. `rows`: table.layers; `before`:
 * the stack of the file (name, zBottomUm, zTopUm). -> { layers, structure, heights } with texts that tell whether something
 * else would have to be drawn, or null when nothing differs from the file.
 */
export function describedLayers(fileLayers, rows, before) {
  const byName = new Map(rows.map((row) => [upper(row.name), row]));
  const was = new Map(before.map((layer) => [upper(layer.name), layer]));
  const structure = []; const heights = [];
  const layers = fileLayers.map((layer) => {
    const name = upper(layer.name); const row = byName.get(name); const old = was.get(name);
    if (!row || !old) return layer;
    const roled = row.sources.role === 'user' || Boolean(row.sameAs);
    const linked = ['lowerLayer', 'upperLayer'].some((key) => row.sources[key] === 'user');
    const placed = STACKED.includes(row.role) && Number.isFinite(row.zBottomUm) && row.zTopUm > row.zBottomUm;
    const moved = placed && (!near(row.zBottomUm, old.zBottomUm) || !near(row.zTopUm, old.zTopUm));
    if (!roled && !linked && !moved) return layer;
    const wired = placed && row.role !== 'active';
    if (roled) structure.push([name, row.role]);
    if (linked) structure.push([name, row.lowerLayer, row.upperLayer, ...(row.lowerLayers || row.upperLayers ? [row.lowerLayers || [], row.upperLayers || []] : [])]);
    if (moved) heights.push([name, row.zBottomUm, row.zTopUm]);
    const kind = row.role === 'ignore' ? 'marker' : row.role;
    return {
      ...layer,
      ...(roled ? { kind, semantic: kind, routing: wired, defaultVisible: wired, stackSource: 'user' } : {}),
      ...(linked ? { lowerLayer: row.lowerLayer, upperLayer: row.upperLayer, lowerLayers: row.lowerLayers, upperLayers: row.upperLayers } : {}),
      ...(placed && (roled || moved) ? { zBottomUm: row.zBottomUm, zTopUm: row.zTopUm, thicknessUm: row.zTopUm - row.zBottomUm, thickness: row.zTopUm - row.zBottomUm,
        stackIndex: rows.filter((other) => other.zBottomUm < row.zBottomUm).length, approximate: row.sources.thicknessUm === 'assumed' || row.sources.zBottomUm === 'assumed', thicknessSource: 'user' } : {}),
    };
  });
  return structure.length || heights.length ? { layers, structure: textOf(structure), heights: textOf(heights) } : null;
}
