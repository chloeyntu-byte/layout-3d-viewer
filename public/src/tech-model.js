// Technology table `vl3d.tech.v1` (docs/EXTENSION_API.md, "Technology"): the electrical data of every layer
// in one place, merged from the layer profile, the user's edits and generic defaults, with the origin of
// every value. Pure functions (no DOM); the service is public/src/viewer/tech.js.

import { DEFAULT_EPSILON_R, ROLES, STACKED, heightsAlong, isCutRole, isWireRole, restack, roleName, stackProblems } from './tech-stack.js';

export const TECH_SCHEMA = 'vl3d.tech.v1';
export const DEFAULT_THICK_THRESHOLD_UM = 1; // without any metal to compare with
// Thick metal is thick compared with the process's own routing metal: from 2.5 times the thinnest routing
// metals (everything within 1.5 times the thinnest one), but never below 0.5 um and never above 2 um.
const THICK_FACTOR = 2.5;
const THICK_RANGE = [0.5, 2];
export const THICK_RULE = 'at least 2.5 times the thinnest routing metals of the technology, between 0.5 and 2 um';
export function thickRule(thicknesses) {
  const sorted = thicknesses.filter((t) => t > 0).sort((a, b) => a - b);
  if (!sorted.length) return { thresholdUm: DEFAULT_THICK_THRESHOLD_UM, routingUm: null };
  const thinnest = sorted.filter((t) => t <= 1.5 * sorted[0]);
  const routingUm = thinnest[Math.floor((thinnest.length - 1) / 2)];
  return { thresholdUm: Number(Math.min(THICK_RANGE[1], Math.max(THICK_RANGE[0], THICK_FACTOR * routingUm)).toPrecision(3)), routingUm };
}
export const J_LIMITS = Object.freeze(['jAvgMaPerUm2', 'jRmsMaPerUm2', 'jPeakMaPerUm2']);
export const CUT_LIMITS = Object.freeze(['iAvgMaPerCut', 'iRmsMaPerCut', 'iPeakMaPerCut']);
const NUMBER_FIELDS = Object.freeze(['thicknessUm', 'conductivitySPerM', 'sheetResistanceOhmSq', 'resistancePerCutOhm']);
const LIMIT_FIELDS = Object.freeze([...J_LIMITS, ...CUT_LIMITS]);
const NAME_FIELDS = Object.freeze(['sameAs', 'lowerLayer', 'upperLayer']);
const LIST_FIELDS = Object.freeze({ lowerLayers: 'lowerLayer', upperLayers: 'upperLayer' }); // all of them, where a cut lands on several; the other names the first
const LAYER_FIELDS = new Set(['material', 'thickClass', 'cutSizeUm', 'limits', ...NUMBER_FIELDS, 'role', ...NAME_FIELDS, ...Object.keys(LIST_FIELDS), 'zBottomUm', 'gapBelowUm', 'moveAbove', 'rhoVsWidth']);
const TOP_FIELDS = Object.freeze(['thickThresholdUm', 'assumptions', 'layers', 'dielectrics', 'dielectricBasis', 'defaultEpsilonR', 'backgroundEpsilonR', 'substrate']);

// Textbook bulk conductivity at room temperature, S/m. Not process data.
export const MATERIALS = Object.freeze({
  Cu: Object.freeze({ title: 'copper', conductivitySPerM: 5.8e7 }),
  Al: Object.freeze({ title: 'aluminium', conductivitySPerM: 3.5e7 }),
  Au: Object.freeze({ title: 'gold', conductivitySPerM: 4.1e7 }),
  W: Object.freeze({ title: 'tungsten', conductivitySPerM: 1.8e7 }),
  poly: Object.freeze({ title: 'polysilicon', conductivitySPerM: null }),
});
const MATERIAL_NAMES = Object.freeze({
  cu: 'Cu', copper: 'Cu', al: 'Al', alcu: 'Al', aluminium: 'Al', aluminum: 'Al', au: 'Au', gold: 'Au', w: 'W', tungsten: 'W', poly: 'poly', polysilicon: 'poly',
});

// Default current limits: a generic estimate from the material, the layer's own thickness and its height above the
// substrate, with self-heating as the main effect. NOT the rules of any process. Model, sources and what it leaves
// out: docs/EXTENSION_API.md#default-limits. Backends that work without this table repeat the same arithmetic;
// tests/fixtures/limit-estimates.json holds the numbers both sides have to give.
export const LIMIT_ASSUMPTIONS = Object.freeze({
  temperatureRiseK: 10,        // allowed self-heating
  operatingTemperatureC: 105,  // of the chip, before self-heating
  dielectricWPerMK: 1.1,       // thermal conductivity of the oxide around the wires; low-k: 0.2 to 0.6
  referenceWidthUm: 10,        // rms limits are those of a line this wide; narrower lines run cooler
  pulseNs: 100,                // a single current pulse that heats the metal before any heat leaves it
});
// average: electromigration, order of magnitude (MIL-PRF-38535F, A.3.5.5), mA/um2; alpha: 1/K at 20 C;
// heat: heat capacity, J/(m3 K).
const LIMIT_MATERIALS = Object.freeze({
  Cu: Object.freeze({ averageMaPerUm2: 10, alphaPerK: 0.0039, heatJPerM3K: 3.45e6 }),
  Al: Object.freeze({ averageMaPerUm2: 5, alphaPerK: 0.0039, heatJPerM3K: 2.43e6 }),
  Au: Object.freeze({ averageMaPerUm2: 6, alphaPerK: 0.0034, heatJPerM3K: 2.49e6 }),
  W: Object.freeze({ averageMaPerUm2: 5, alphaPerK: 0.0045, heatJPerM3K: 2.55e6 }),
});
const HEAT_SPREAD = 0.88;      // Bilotti 1974: the heat of a line w wide leaves over w + 0.88 h
const MIN_HEIGHT_UM = 0.1;
const CUT_RESISTIVITY = 3;     // a filled cut with its liner and interfaces, relative to the bulk metal
const CUT_COVERAGE = 0.25;     // share of a cut array that is cut
const digits3 = (value) => Number(value.toPrecision(3));

// Limits in mA/um2 of cross-section: { avg, rms?, peak? }. Heights and thicknesses in um. cut: a via or contact
// filled with `material`, thicknessUm tall, under or over a metal that gives the average limit.
export function estimateLimits({ material, thicknessUm, heightUm, cut = false, metal = 'Cu' }, assumptions = {}) {
  const a = { ...LIMIT_ASSUMPTIONS, ...assumptions };
  const average = LIMIT_MATERIALS[cut ? metal : material]?.averageMaPerUm2;
  if (!average) return {};
  const data = LIMIT_MATERIALS[material];
  if (!data || !(thicknessUm > 0) || !Number.isFinite(heightUm)) return { avg: average };
  const hot = a.operatingTemperatureC + a.temperatureRiseK;
  const resistivity = (1 / MATERIALS[material].conductivitySPerM) * (1 + data.alphaPerK * (hot - 20)) * (cut ? CUT_RESISTIVITY : 1);
  const heated = thicknessUm * (cut ? CUT_COVERAGE : 1);
  const path = 1 / Math.max(MIN_HEIGHT_UM, heightUm) + HEAT_SPREAD / a.referenceWidthUm;
  const rms = Math.sqrt(a.temperatureRiseK * a.dielectricWPerMK * path / (resistivity * heated)) * 1e-3;
  const pulse = Math.sqrt(data.heatJPerM3K * a.temperatureRiseK / (resistivity * a.pulseNs * 1e-9)) * 1e-9;
  return { avg: average, rms: digits3(rms), peak: digits3(Math.max(pulse, rms)) }; // what may flow for ever may flow for a pulse
}
export const DEFAULT_CUT_OHM = Object.freeze({ via: 2, contact: 20 });
export const DEFAULT_POLY_OHM_SQ = 10;
export const ESTIMATE_NOTE = 'Generic estimate from material, thickness and self-heating, not process rules: edit it or enter your PDK\'s values.';

export function techError(field, message) {
  const error = new Error(`Technology ${field}: ${message}`);
  error.code = 'VL3D-E2026';
  error.field = field;
  return error;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const upper = (value) => String(value ?? '').trim().toUpperCase();
const positive = (value) => (typeof value !== 'boolean' && value !== '' && value != null && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
const finite = (value) => (typeof value !== 'boolean' && value !== '' && value != null && Number.isFinite(Number(value)) ? Number(value) : null);
const cutPair = (value) => {
  const pair = Array.isArray(value) ? value.map(positive) : [positive(value), positive(value)];
  return pair.length === 2 && pair.every((side) => side != null) ? pair : null;
};
const tidy = (value) => Number(value.toPrecision(6));

export function materialName(value) {
  return MATERIAL_NAMES[String(value ?? '').trim().toLowerCase()] || null;
}

export function roleOf(layer) {
  const semantic = String(layer?.semantic || '').toLowerCase();
  return semantic === 'cut' ? 'contact' : semantic || 'other';
}

// Last resort for metals without a material, always reported as assumed. Aluminium by name (a word starting with AL
// or AP, or containing RDL: pads, redistribution). The others are judged together, from the profile alone, because
// a thin copper line conducts no better than aluminium: a stack is copper unless every conductivity it gives for
// them, that of wide lines where known, is one of aluminium, on at least one metal too thick for that size effect.
const ALUMINIUM_BELOW = 3.8e7;
const NO_SIZE_EFFECT_UM = 0.25;
const aluminiumName = (name) => upper(name).split(/[^A-Z0-9]+/).some((word) => /^(AL|AP)/.test(word) || word.includes('RDL'));
// Resistivity over line width: [[width in um, ohm um], …], narrowest first; null without a usable table. Values below
// 1e-4 can only be ohm m (copper is 0.017 ohm um).
function widthTable(value) {
  if (!Array.isArray(value)) return null;
  const pairs = value.map((pair) => [positive(pair?.[0]), positive(pair?.[1])]);
  if (!pairs.length || pairs.some((pair) => pair.includes(null))) return null;
  const factor = Math.max(...pairs.map(([, rho]) => rho)) < 1e-4 ? 1e6 : 1;
  return pairs.map(([width, rho]) => [width, tidy(rho * factor)]).sort((a, b) => a[0] - b[0]);
}
function profileConductivity(layer) {
  const electrical = layer.electrical || {};
  const sheet = positive(electrical.sheetResistanceOhmSq);
  const thickness = positive(layer.thicknessUm);
  const rho = (widthTable(electrical.rhoVsWidth) || []).map((pair) => pair[1]);
  const known = [positive(electrical.conductivitySPerM) ?? (sheet && thickness ? 1 / (sheet * thickness * 1e-6) : null), rho.length ? 1 / (Math.min(...rho) * 1e-6) : null];
  return Math.max(...known.map((value) => value ?? 0)) || null;
}
function guessStackMetal(layers) {
  const metals = layers.filter((layer) => roleOf(layer) === 'metal' && !aluminiumName(layer.name));
  const declared = metals.map((layer) => materialName(layer.electrical?.material));
  if (declared.includes('Cu')) return 'Cu';
  const known = metals.filter((layer, k) => !declared[k] && profileConductivity(layer) != null);
  return known.every((layer) => profileConductivity(layer) < ALUMINIUM_BELOW) && known.some((layer) => layer.thicknessUm >= NO_SIZE_EFFECT_UM) ? 'Al' : 'Cu';
}

// Limits a layer profile declares: `electrical.limits`, or the older per-width / per-cut keys.
function profileLimits(electrical, thicknessUm) {
  const given = isObject(electrical?.limits) ? electrical.limits : {};
  const limits = {};
  for (const key of LIMIT_FIELDS) if (positive(given[key]) != null) limits[key] = positive(given[key]);
  const perWidth = positive(electrical?.jMaxMaPerUm);
  if (limits.jAvgMaPerUm2 == null && perWidth != null && thicknessUm > 0) limits.jAvgMaPerUm2 = tidy(perWidth / thicknessUm);
  const perCut = positive(electrical?.iMaxMaPerCut);
  if (limits.iAvgMaPerCut == null && perCut != null) limits.iAvgMaPerCut = perCut;
  return limits;
}

// Metal above (preferred) or below a via or contact, among `metals` ({ layer, … } sorted bottom to top).
function metalNextTo(layer, metals) {
  const named = (name) => metals.find((entry) => upper(entry.name) === upper(name));
  return named(layer.upperLayer) || metals.find((entry) => entry.zBottomUm >= layer.zTopUm - 1e-3)
    || named(layer.lowerLayer) || metals.at(-1) || null;
}

// layers: api.stack.layers(); edits: { thickThresholdUm?, assumptions?, layers?: { NAME: {…} }, dielectrics?, … } (mergeEdits);
// drawnCutUm(layerName) -> [w, h] | null: size of a drawn cut, used when the profile has none.
export function buildTechnology({ layers: given = [], edits = {}, dielectrics = [], substrate = null, technologyId = '', drawnCutUm = () => null } = {}) {
  let anyProfile = dielectrics.length > 0;
  const anyUser = Object.entries(edits).some(([key, value]) => value != null && key !== 'dielectricBasis' && (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 0));
  const assumptions = { ...LIMIT_ASSUMPTIONS, ...edits.assumptions };
  const editsOf = (layer) => edits.layers?.[upper(layer.name)] || {};
  // What a layer is, and which others a cut connects, may be the user's word.
  const names = new Set(given.map((layer) => upper(layer.name)));
  const aliasOf = (layer) => { const target = upper(editsOf(layer).sameAs); return target && target !== upper(layer.name) && names.has(target) && !edits.layers[target]?.sameAs ? target : ''; };
  const layers = given.map((layer) => {
    const own = editsOf(layer);
    const role = own.role || roleOf(layer);
    const cut = isCutRole(role);
    const ends = {};
    for (const [many, one] of Object.entries(LIST_FIELDS)) {
      const list = (own[many] || (own[one] ? [] : layer[many]) || []).filter((name) => names.has(upper(name)));
      ends[many] = cut && list.length > 1 ? list : undefined;
      ends[one] = !cut ? undefined : own[many] && list.length && !names.has(upper(own[one])) ? list[0] : own[one] || layer[one];
    }
    return { ...layer, semantic: role, ...ends, alias: aliasOf(layer) };
  });
  const real = layers.filter((layer) => !layer.alias);

  const ground = { zTopUm: 0, grounded: true, ...(substrate || {}), ...edits.substrate };
  const substrateSources = Object.fromEntries(['zTopUm', 'epsilonR', 'resistivityOhmCm', 'grounded'].filter((key) => ground[key] != null)
    .map((key) => [key, edits.substrate?.[key] != null ? 'user' : substrate?.[key] != null ? 'profile' : 'default']));
  const substrateTopUm = Number(ground.zTopUm) || 0;
  const metals = [];
  const ownThickness = (layer) => (STACKED.includes(roleOf(layer)) ? positive(editsOf(layer).thicknessUm) : null);
  const stackMetal = guessStackMetal(real);
  const stacked = real.filter((layer) => STACKED.includes(roleOf(layer)) && Number.isFinite(Number(layer.zBottomUm)) && Number.isFinite(Number(layer.zTopUm)));
  const heights = restack(stacked.map((layer) => {
    const own = editsOf(layer);
    return { name: layer.name, role: roleOf(layer), bottom: Number(layer.zBottomUm), top: Number(layer.zTopUm), own, lower: layer.lowerLayer, upper: layer.upperLayer, linked: Boolean(own.lowerLayer || own.upperLayer || own.role || layer.approximate), open: layer.approximate === true };
  }), Number(substrate?.zTopUm) || 0);
  const rule = thickRule(real.filter((layer) => roleOf(layer) === 'metal').map((layer) => ownThickness(layer) ?? (Number(layer.thicknessUm) || 0)));
  const thickThresholdUm = positive(edits.thickThresholdUm) ?? rule.thresholdUm;
  const setsHeight = (layer) => editsOf(layer).zBottomUm != null || editsOf(layer).gapBelowUm != null;
  // Between two layers whose place is known a cut is where it has to be, whatever the drawing heights said.
  const known = new Set(real.filter((layer) => isWireRole(roleOf(layer)) || roleOf(layer) === 'active').filter((layer) => layer.approximate !== true || (setsHeight(layer) && ownThickness(layer))).map((layer) => upper(layer.name)));

  const build = (layer) => {
    const role = roleOf(layer);
    const own = editsOf(layer);
    const electrical = layer.electrical || {};
    const set = ownThickness(layer);
    const [zBottomUm, zTopUm] = heights.of.get(upper(layer.name)) || [layer.zBottomUm, layer.zTopUm];
    const isCut = isCutRole(role);
    const between = isCut && layer.approximate === true && known.has(upper(layer.lowerLayer)) && known.has(upper(layer.upperLayer));
    const stretched = isCut && set == null && Math.abs((zTopUm - zBottomUm) - (Number(layer.thicknessUm) || 0)) > 1e-6;
    const thicknessUm = set ?? (stretched ? tidy(zTopUm - zBottomUm) : Number(layer.thicknessUm) || 0);
    const drawn = layer.approximate === true && !between ? 'assumed' : null;
    const sources = STACKED.includes(role) ? {
      thicknessUm: set != null ? 'user' : drawn || (between || stretched ? 'derived' : 'profile'),
      zBottomUm: setsHeight(layer) ? 'user' : drawn || (zBottomUm !== layer.zBottomUm || between ? 'derived' : 'profile'),
    } : {};
    if (own.role) sources.role = 'user';
    for (const key of ['lowerLayer', 'upperLayer']) if (layer[key] || layer[`${key}s`]) sources[key] = own[key] || own[`${key}s`] ? 'user' : 'profile';
    const record = {
      name: layer.name, role, zBottomUm, zTopUm, thicknessUm,
      approximate: layer.approximate === true && set == null && !between,
      ...(layer.lowerLayer ? { lowerLayer: layer.lowerLayer } : {}), ...(layer.upperLayer ? { upperLayer: layer.upperLayer } : {}),
      ...(layer.lowerLayers ? { lowerLayers: layer.lowerLayers } : {}), ...(layer.upperLayers ? { upperLayers: layer.upperLayers } : {}),
      ...(own.moveAbove === true ? { moveAbove: true } : {}),
      material: null, materialSource: 'assumed', conductivitySPerM: null, sheetResistanceOhmSq: null, resistancePerCutOhm: null, cutSizeUm: null,
      thickClass: null, limits: {}, limitsSource: 'default', sources,
    };
    const put = (key, value, source) => { record[key] = value; sources[key] = source; if (source === 'profile') anyProfile = true; };
    if (role === 'active') { // diffusion conducts, but nobody assumes how well
      for (const key of ['sheetResistanceOhmSq', 'conductivitySPerM']) { const value = positive(own[key]) ?? positive(electrical[key]); if (value) put(key, value, positive(own[key]) ? 'user' : 'profile'); }
    }
    if (!isCut && !isWireRole(role)) return record;

    // Material: user > profile > guess.
    const beside = isCut ? metalNextTo(layer, metals) : null;
    const declared = materialName(electrical.material);
    if (own.material) put('material', own.material, 'user');
    else if (declared) put('material', declared, 'profile');
    else put('material', role === 'poly' ? 'poly' : isCut ? (role === 'contact' || beside?.material !== 'Cu' ? 'W' : 'Cu') : aluminiumName(layer.name) ? 'Al' : stackMetal, 'assumed');
    record.materialSource = sources.material;

    if (isCut) {
      const cut = cutPair(electrical.cutSizeUm);
      const drawn = own.cutSizeUm || cut ? null : drawnCutUm(layer.name);
      if (own.cutSizeUm) put('cutSizeUm', [...own.cutSizeUm], 'user');
      else if (cut) put('cutSizeUm', cut, 'profile');
      else if (drawn) put('cutSizeUm', drawn, 'layout');
      const ohm = positive(electrical.resistancePerCutOhm);
      if (own.resistancePerCutOhm) put('resistancePerCutOhm', own.resistancePerCutOhm, 'user');
      else if (ohm) put('resistancePerCutOhm', ohm, 'profile');
      else put('resistancePerCutOhm', DEFAULT_CUT_OHM[role], 'default');
    } else {
      // Conductivity and sheet resistance describe the same thing: the best-ranked source that gives one of
      // them also gives the other through the thickness.
      const bulk = MATERIALS[record.material].conductivitySPerM;
      const ownTable = widthTable(own.rhoVsWidth);
      const profileTable = widthTable(electrical.rhoVsWidth);
      const ofWidest = (list) => (list ? { conductivitySPerM: tidy(1e6 / list.at(-1)[1]) } : {}); // wide lines
      for (const [source, from] of [['user', own], ['table', ofWidest(ownTable)], ['profile', own.material ? {} : electrical], ['table', own.material ? {} : ofWidest(profileTable)], ['assumed', { conductivitySPerM: bulk, sheetResistanceOhmSq: bulk ? null : DEFAULT_POLY_OHM_SQ }]]) {
        const sigma = positive(from.conductivitySPerM);
        const sheet = positive(from.sheetResistanceOhmSq);
        if (sigma == null && sheet == null) continue;
        const derived = source === 'assumed' ? 'assumed' : 'derived';
        const t = thicknessUm * 1e-6;
        if (sigma != null) put('conductivitySPerM', sigma, source === 'table' ? 'derived' : source);
        else if (t > 0) put('conductivitySPerM', tidy(1 / (sheet * t)), derived);
        if (sheet != null) put('sheetResistanceOhmSq', sheet, source);
        else if (t > 0) put('sheetResistanceOhmSq', tidy(1 / (sigma * t)), derived);
        break;
      }
      // A table over width keeps its shape: with another value for wide lines (or another material) all of it scales.
      if (ownTable || profileTable) {
        const list = ownTable || profileTable;
        const wide = record.conductivitySPerM ? 1e6 / record.conductivitySPerM : null;
        const factor = wide && ['user', 'assumed'].some((source) => [sources.conductivitySPerM, sources.sheetResistanceOhmSq].includes(source)) ? wide / list.at(-1)[1] : 1;
        const scaled = Math.abs(factor - 1) > 1e-3;
        put('rhoVsWidth', scaled ? list.map(([width, rho]) => [width, tidy(rho * factor)]) : list, ownTable ? 'user' : scaled ? 'derived' : 'profile');
      }
    }
    if (role === 'metal') put('thickClass', own.thickClass || (thicknessUm >= thickThresholdUm ? 'thick' : 'thin'), own.thickClass ? 'user' : 'derived');

    // Limits, field by field: user > profile > generic estimate.
    const fromProfile = profileLimits(electrical, thicknessUm);
    const defaults = {};
    if (role === 'metal' || (isCut && record.cutSizeUm)) {
      const heightUm = zBottomUm == null ? NaN : Number(zBottomUm) - substrateTopUm;
      const density = estimateLimits({ material: record.material, thicknessUm, heightUm, cut: isCut, metal: beside?.material || 'Cu' }, assumptions);
      const area = isCut ? record.cutSizeUm[0] * record.cutSizeUm[1] : 1;
      const keys = isCut ? CUT_LIMITS : J_LIMITS;
      ['avg', 'rms', 'peak'].forEach((metric, k) => { if (density[metric]) defaults[keys[k]] = Number((density[metric] * area).toPrecision(9)); });
    }
    const used = new Set();
    for (const key of role === 'metal' ? J_LIMITS : isCut ? CUT_LIMITS : []) {
      const source = own.limits?.[key] != null ? 'user' : fromProfile[key] != null ? 'profile' : defaults[key] != null ? 'default' : null;
      if (!source) continue;
      record.limits[key] = { user: own.limits, profile: fromProfile, default: defaults }[source][key];
      sources[key] = source;
      used.add(source);
      if (source === 'profile') anyProfile = true;
    }
    record.limitsSource = used.has('user') ? 'user' : used.has('profile') ? 'profile' : 'default';
    return record;
  };

  // Metals first (vias take the material of the metal above), then everything in stack order.
  const built = new Map();
  for (const layer of real) if (roleOf(layer) === 'metal') { const record = build(layer); built.set(upper(layer.name), record); metals.push(record); }
  metals.sort((a, b) => a.zBottomUm - b.zBottomUm);
  for (const layer of real) if (!built.has(upper(layer.name))) built.set(upper(layer.name), build(layer));
  // A layer of the drawing that is another one of the process has all of its values.
  for (const layer of layers) if (layer.alias) { const target = built.get(layer.alias); built.set(upper(layer.name), { ...target, name: layer.name, sameAs: target.name, sources: { ...target.sources, sameAs: 'user' } }); }

  // The dielectric below each wire, down to the next wire or the substrate.
  const wires = [...built.values()].filter((layer) => isWireRole(layer.role)).sort((a, b) => a.zBottomUm - b.zBottomUm);
  for (const wire of wires) {
    const below = wires.filter((other) => other !== wire && other.zBottomUm < wire.zBottomUm && other.zTopUm <= wire.zBottomUm + 1e-6).reduce((top, other) => Math.max(top, other.zTopUm), Math.min(substrateTopUm, wire.zBottomUm));
    wire.gapBelowUm = tidy(wire.zBottomUm - below);
    wire.sources.gapBelowUm = wire.sources.zBottomUm;
  }

  // Dielectrics move with the layers: those of the profile from the heights of the layout, the user's from the heights they were entered at.
  const table = layers.map((layer) => built.get(upper(layer.name)));
  // Whose place is known: real heights, or a role that comes from the layout and not from the user.
  const inOrder = stacked.filter((layer) => isWireRole(roleOf(layer)) && (layer.approximate !== true || !editsOf(layer).role)).sort((a, b) => a.zBottomUm - b.zBottomUm || a.zTopUm - b.zTopUm).map((layer) => layer.name);
  const slabs = Array.isArray(edits.dielectrics) ? edits.dielectrics : null;
  let place = heights.at;
  if (slabs) {
    const faces = Object.entries(edits.dielectricBasis || {}).flatMap(([name, [bottom, top]]) => { const now = built.get(name); return now ? [[bottom, now.zBottomUm], [top, now.zTopUm]] : []; });
    place = heightsAlong(faces);
  }
  const epsilonSources = { defaultEpsilonR: edits.defaultEpsilonR != null ? 'user' : 'default', backgroundEpsilonR: edits.backgroundEpsilonR != null ? 'user' : 'default' };
  return {
    schema: TECH_SCHEMA, technologyId, source: anyUser ? (anyProfile ? 'mixed' : 'user') : (anyProfile ? 'profile' : 'default'),
    thickThresholdUm, thickThresholdSource: positive(edits.thickThresholdUm) != null ? 'user' : 'derived', routingThicknessUm: rule.routingUm,
    assumptions, assumptionSources: Object.fromEntries(Object.keys(assumptions).map((key) => [key, edits.assumptions?.[key] != null ? 'user' : 'default'])), layers: table,
    aliases: Object.fromEntries(table.filter((layer) => layer.sameAs).map((layer) => [layer.name, layer.sameAs])),
    dielectrics: (slabs || dielectrics).map((entry) => ({ ...entry, zBottomUm: place(entry.zBottomUm), zTopUm: place(entry.zTopUm) })),
    dielectricsSource: slabs ? 'user' : dielectrics.length ? 'profile' : 'none',
    defaultEpsilonR: edits.defaultEpsilonR ?? DEFAULT_EPSILON_R, backgroundEpsilonR: edits.backgroundEpsilonR ?? null, epsilonSources,
    substrate: ground, substrateSources, problems: stackProblems(table, inOrder),
  };
}

// ---- edits -----------------------------------------------------------------------------------------------

// One layer's patch checked and normalised. `null` for a field means "back to the profile or default value".
function layerPatch(patch, path) {
  if (!isObject(patch)) throw techError(path, 'must be an object');
  const out = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!LAYER_FIELDS.has(key)) throw techError(`${path}.${key}`, `cannot be edited (editable: ${[...LAYER_FIELDS].join(', ')})`);
    if (value === null) { out[key] = null; continue; }
    if (key === 'material') {
      out.material = materialName(value);
      if (!out.material) throw techError(`${path}.material`, `must be one of ${Object.keys(MATERIALS).join(', ')}`);
    } else if (key === 'role') {
      out.role = roleName(value);
      if (!out.role) throw techError(`${path}.role`, 'must be metal, via, contact, poly, active, marker or ignore');
    } else if (NAME_FIELDS.includes(key)) {
      if (typeof value !== 'string' || !value.trim()) throw techError(`${path}.${key}`, 'must be the name of a layer');
      out[key] = upper(value);
    } else if (LIST_FIELDS[key]) {
      if (!Array.isArray(value) || !value.length || !value.every((name) => typeof name === 'string' && name.trim())) throw techError(`${path}.${key}`, 'must be a list of layer names');
      out[key] = [...new Set(value.map(upper))];
    } else if (key === 'moveAbove') {
      if (typeof value !== 'boolean') throw techError(`${path}.moveAbove`, 'must be true or false');
      out.moveAbove = value;
    } else if (key === 'zBottomUm' || key === 'gapBelowUm') {
      out[key] = finite(value);
      if (out[key] == null || (key === 'gapBelowUm' && out[key] < 0)) throw techError(`${path}.${key}`, key === 'zBottomUm' ? 'must be a number' : 'must be zero or more');
    } else if (key === 'rhoVsWidth') {
      out.rhoVsWidth = widthTable(value);
      if (!out.rhoVsWidth || new Set(out.rhoVsWidth.map(([width]) => width)).size < out.rhoVsWidth.length) throw techError(`${path}.rhoVsWidth`, 'must be [[width in um, resistivity in ohm um], …] with different widths');
    } else if (key === 'thickClass') {
      if (value !== 'thick' && value !== 'thin') throw techError(`${path}.thickClass`, 'must be "thick" or "thin"');
      out.thickClass = value;
    } else if (key === 'cutSizeUm') {
      out.cutSizeUm = cutPair(value);
      if (!out.cutSizeUm) throw techError(`${path}.cutSizeUm`, 'must be [width, height] in um');
    } else if (key === 'limits') {
      if (!isObject(value)) throw techError(`${path}.limits`, 'must be an object');
      out.limits = {};
      for (const [name, limit] of Object.entries(value)) {
        if (!LIMIT_FIELDS.includes(name)) throw techError(`${path}.limits.${name}`, `is not a limit (known: ${LIMIT_FIELDS.join(', ')})`);
        if (limit !== null && positive(limit) == null) throw techError(`${path}.limits.${name}`, 'must be a positive number');
        out.limits[name] = limit === null ? null : positive(limit);
      }
    } else {
      out[key] = positive(value);
      if (out[key] == null) throw techError(`${path}.${key}`, 'must be a positive number');
    }
  }
  return out;
}

// Slabs from the substrate up; they may leave gaps (defaultEpsilonR counts there) but not overlap.
function dielectricList(value) {
  if (!Array.isArray(value)) throw techError('dielectrics', 'must be an array of { name?, zBottomUm, zTopUm, epsilonR }');
  const slabs = value.map((entry, k) => {
    const [bottom, top, epsilonR] = [finite(entry?.zBottomUm), finite(entry?.zTopUm), positive(entry?.epsilonR)];
    if (bottom == null || top == null || !(top > bottom)) throw techError(`dielectrics[${k}]`, 'needs zBottomUm below zTopUm');
    if (epsilonR == null) throw techError(`dielectrics[${k}].epsilonR`, 'must be a positive number');
    return { ...(entry.name ? { name: String(entry.name) } : {}), zBottomUm: bottom, zTopUm: top, epsilonR, ...(entry.assumed === true ? { assumed: true } : {}) };
  }).sort((a, b) => a.zBottomUm - b.zBottomUm);
  for (let k = 1; k < slabs.length; k += 1) if (slabs[k].zBottomUm < slabs[k - 1].zTopUm - 1e-6) throw techError(`dielectrics[${k}]`, `overlaps the one below it at ${slabs[k].zBottomUm} um`);
  return slabs;
}

// edits + patch -> new edits (the input is not changed). patch: { thickThresholdUm?, assumptions?, layers?: { NAME: {…}|null } }
// or layers as [{ name, … }]. Setting one of conductivity / sheet resistance drops an earlier edit of the other.
export function mergeEdits(edits, patch) {
  if (!isObject(patch)) throw techError('(patch)', 'must be an object');
  for (const key of Object.keys(patch)) if (!TOP_FIELDS.includes(key)) throw techError(key, `cannot be edited (editable: ${TOP_FIELDS.filter((name) => name !== 'dielectricBasis').join(', ')})`);
  const result = { ...edits, layers: { ...(edits.layers || {}) } };
  if (patch.thickThresholdUm !== undefined) {
    if (patch.thickThresholdUm === null) delete result.thickThresholdUm;
    else if (positive(patch.thickThresholdUm) == null) throw techError('thickThresholdUm', 'must be a positive number');
    else result.thickThresholdUm = positive(patch.thickThresholdUm);
  }
  for (const key of ['defaultEpsilonR', 'backgroundEpsilonR']) {
    if (patch[key] === undefined) continue;
    if (patch[key] === null) delete result[key];
    else if (positive(patch[key]) == null) throw techError(key, 'must be a positive number');
    else result[key] = positive(patch[key]);
  }
  if (patch.dielectrics === null) { delete result.dielectrics; delete result.dielectricBasis; }
  else if (patch.dielectrics !== undefined) { result.dielectrics = dielectricList(patch.dielectrics); delete result.dielectricBasis; }
  if (patch.dielectricBasis && result.dielectrics) result.dielectricBasis = patch.dielectricBasis;
  if (patch.substrate === null) delete result.substrate;
  else if (patch.substrate !== undefined) {
    if (!isObject(patch.substrate)) throw techError('substrate', 'must be an object');
    const merged = { ...(result.substrate || {}) };
    for (const [key, value] of Object.entries(patch.substrate)) {
      const checked = key === 'grounded' ? (typeof value === 'boolean' ? value : null) : key === 'zTopUm' ? finite(value) : ['epsilonR', 'resistivityOhmCm'].includes(key) ? positive(value) : undefined;
      if (checked === undefined) throw techError(`substrate.${key}`, 'cannot be edited (editable: zTopUm, epsilonR, resistivityOhmCm, grounded)');
      if (value === null) delete merged[key];
      else if (checked === null) throw techError(`substrate.${key}`, key === 'grounded' ? 'must be true or false' : 'must be a number');
      else merged[key] = checked;
    }
    if (Object.keys(merged).length) result.substrate = merged; else delete result.substrate;
  }
  if (patch.assumptions === null) delete result.assumptions;
  else if (patch.assumptions !== undefined) {
    if (!isObject(patch.assumptions)) throw techError('assumptions', 'must be an object');
    const merged = { ...(result.assumptions || {}) };
    for (const [key, value] of Object.entries(patch.assumptions)) {
      if (!Object.hasOwn(LIMIT_ASSUMPTIONS, key)) throw techError(`assumptions.${key}`, `is not an assumption (known: ${Object.keys(LIMIT_ASSUMPTIONS).join(', ')})`);
      if (value === null) delete merged[key];
      else if (positive(value) == null) throw techError(`assumptions.${key}`, 'must be a positive number');
      else merged[key] = positive(value);
    }
    if (Object.keys(merged).length) result.assumptions = merged; else delete result.assumptions;
  }
  const entries = Array.isArray(patch.layers)
    ? patch.layers.map((entry, k) => { if (!entry?.name) throw techError(`layers[${k}].name`, 'is required'); const { name, ...rest } = entry; return [name, rest]; })
    : Object.entries(patch.layers || {});
  for (const [name, value] of entries) {
    const key = upper(name);
    if (value === null) { delete result.layers[key]; continue; }
    const change = layerPatch(value, `layers.${name}`);
    const merged = { ...(result.layers[key] || {}) };
    if (change.conductivitySPerM && change.sheetResistanceOhmSq === undefined) delete merged.sheetResistanceOhmSq;
    if (change.sheetResistanceOhmSq && change.conductivitySPerM === undefined) delete merged.conductivitySPerM;
    if (change.zBottomUm != null) delete merged.gapBelowUm;
    if (change.gapBelowUm != null) delete merged.zBottomUm;
    // One layer given on its own is the only one; a list also names its first.
    for (const [many, one] of Object.entries(LIST_FIELDS)) {
      if (change[many]) { change[one] = change[many].includes(change[one]) ? change[one] : change[many][0]; if (change[many].length < 2) change[many] = null; }
      else if (change[one] !== undefined || change[many] === null) { change[many] = null; if (change[one] === undefined) change[one] = null; }
    }
    if (change.role) delete merged.sameAs;
    if (change.sameAs) delete merged.role;
    if (change.sameAs === key) throw techError(`layers.${name}.sameAs`, 'must be another layer');
    for (const [field, next] of Object.entries(change)) {
      if (field === 'limits' && next) {
        merged.limits = { ...(merged.limits || {}), ...next };
        for (const limit of Object.keys(merged.limits)) if (merged.limits[limit] === null) delete merged.limits[limit];
        if (!Object.keys(merged.limits).length) delete merged.limits;
      } else if (next === null) delete merged[field];
      else merged[field] = next;
    }
    if (Object.keys(merged).length) result.layers[key] = merged; else delete result.layers[key];
  }
  if (!Object.keys(result.layers).length) delete result.layers;
  return result;
}

// A layer profile (docs/LAYER_PROFILES.md) -> edits: what the layers are, their heights unless it calls them approximate,
// electrical data, dielectrics and substrate. `drawn`: the layers of the layout ({ name, layerNumber, datatype }), so that
// numbers find the layers of a stream file that were imported without names.
function editsFromProfile(profile, drawn = []) {
  const found = new Map();
  const take = (name, properties) => { if (name && isObject(properties)) found.set(upper(name), { ...(found.get(upper(name)) || {}), ...properties }); };
  for (const rule of Array.isArray(profile.rules) ? profile.rules : []) for (const name of Array.isArray(rule?.layers) ? rule.layers : []) if (!/[*?]/.test(name)) take(name, rule.properties);
  const numbers = new Map(drawn.filter((layer) => layer.layerNumber != null).map((layer) => [`${layer.layerNumber}/${layer.datatype ?? 0}`, upper(layer.name)]));
  const present = new Set(drawn.map((layer) => upper(layer.name)));
  const local = new Map(); // name in the profile -> names in the layout
  for (const [key, layer] of Object.entries(isObject(profile.streamLayers) ? profile.streamLayers : {})) {
    take(layer?.name, layer);
    const here = numbers.get(key.trim()); const name = upper(layer?.name);
    if (name && here && here !== name) local.set(name, [...(local.get(name) || (present.has(name) ? [name] : [])), here]);
  }
  const here = (name) => local.get(upper(name))?.[0] || upper(name);
  const layers = {};
  for (const [name, properties] of found) {
    const electrical = isObject(properties.electrical) ? properties.electrical : {};
    const value = (key) => positive(properties[key]) ?? positive(electrical[key]);
    const entry = {};
    const role = roleName(properties.semantic) || roleName(properties.kind);
    if (role) entry.role = role;
    const height = positive(properties.thicknessUm) ?? positive(Number(properties.zTopUm) - Number(properties.zBottomUm));
    if (isCutRole(role)) for (const [many, one] of Object.entries(LIST_FIELDS)) {
      const list = [...new Set([properties[one], properties[many]].flat().filter((other) => typeof other === 'string' && other).map(here))];
      if (list.length) entry[one] = list[0];
      if (list.length > 1) entry[many] = list;
    }
    // A cut lies between the layers it connects; its own height is needed only when they are not named.
    if (properties.approximate !== true && !(entry.lowerLayer && entry.upperLayer)) {
      if (height != null) entry.thicknessUm = tidy(height);
      if (height != null && finite(properties.zBottomUm) != null && !isCutRole(role)) entry.zBottomUm = finite(properties.zBottomUm);
    }
    if (materialName(electrical.material)) entry.material = materialName(electrical.material);
    for (const key of ['conductivitySPerM', 'sheetResistanceOhmSq', 'resistancePerCutOhm']) if (value(key) != null) entry[key] = value(key);
    if (widthTable(electrical.rhoVsWidth)) entry.rhoVsWidth = widthTable(electrical.rhoVsWidth);
    const cut = cutPair(properties.cutSizeUm ?? electrical.cutSizeUm);
    if (cut) entry.cutSizeUm = cut;
    const limits = profileLimits(electrical, height);
    if (Object.keys(limits).length) entry.limits = limits;
    if (!Object.keys(entry).length) continue;
    const [first, ...others] = local.get(name) || [name];
    layers[first] = entry;
    for (const other of others) layers[other] = { sameAs: first };
  }
  if (!found.size) throw techError('layers', 'this layer profile names no layers');
  const more = {
    ...(Array.isArray(profile.dielectrics) && profile.dielectrics.length ? { dielectrics: profile.dielectrics } : {}),
    ...(isObject(profile.substrate) ? { substrate: Object.fromEntries(Object.entries(profile.substrate).filter(([key]) => ['zTopUm', 'epsilonR', 'resistivityOhmCm'].includes(key))) } : {}),
  };
  if (!Object.values(layers).some((entry) => Object.keys(entry).some((key) => key !== 'role')) && !Object.keys(more).length) throw techError('layers', 'this layer profile has no electrical data and only approximate thicknesses');
  return mergeEdits({}, { layers, ...more });
}

// ---- layers under another name ---------------------------------------------------------------------------------
// Two files may write the same layer as M6, MET6 and METAL6, or a via as VIA5 and VIA56.
function plainName(name) {
  const text = upper(name).replace(/[\s_-]+/g, '');
  const metal = text.match(/^(?:METAL|MET|ME|M)(\d{1,2})$/);
  if (metal) return `metal ${Number(metal[1])}`;
  const pair = text.match(/^(?:VIA|V)(\d)(\d)$/); const via = text.match(/^(?:VIA|V)(\d{1,2})$/);
  if (pair && Number(pair[2]) === Number(pair[1]) + 1) return `via ${Number(pair[1])}`;
  if (via) return `via ${Number(via[1])}`;
  if (/^(CONT|CONTACT|CO|CT|CA)$/.test(text)) return 'contact';
  if (/^(POLY|POLY1|PO|PO1|GT|GATE|PC)$/.test(text)) return 'poly';
  return '';
}

/**
 * Where the layers of imported edits are in this layout: { NAME: 'LAYER' | '' }, only for those it does not have under
 * their own name. `drawn`: names of the layout.
 */
export function matchNames(edits, drawn) {
  const here = new Map(drawn.map((name) => [upper(name), name]));
  const names = Object.keys(edits.layers || {});
  const taken = new Set(names.filter((name) => here.has(name)));
  const byPlain = new Map();
  for (const name of here.keys()) { const plain = plainName(name); if (plain) byPlain.set(plain, byPlain.has(plain) ? null : name); }
  const result = {};
  for (const name of names) {
    if (here.has(name)) continue;
    const found = byPlain.get(plainName(name));
    result[name] = found && !taken.has(found) ? found : '';
    if (result[name]) taken.add(found);
  }
  return result;
}

/**
 * Is there something to ask about which layer is which? Only when a layer of the layout could be one of those left over in
 * the file: a process file names many layers that one layout does not have.
 */
export function namesAreOpen(edits, pairs, layers) {
  const open = Object.keys(pairs).filter((name) => !pairs[name]);
  const used = new Set([...Object.keys(edits.layers || {}), ...Object.values(pairs)].map(upper));
  const kindOf = (name) => plainName(name).split(' ')[0]; // '' where the name says nothing
  return layers.some((layer) => !layer.sameAs && !used.has(upper(layer.name)) && !['active', 'marker', 'ignore'].includes(layer.role)
    && open.some((name) => !['metal', 'via', 'contact', 'poly'].includes(layer.role) || ['', layer.role].includes(kindOf(name))));
}

/** The edits with other layer names, also where one layer names another; '' leaves a layer out. */
export function renameLayers(edits, names) {
  if (!edits.layers) return edits;
  const to = (name) => (Object.hasOwn(names, upper(name)) ? upper(names[upper(name)]) : upper(name));
  const layers = {};
  for (const [name, entry] of Object.entries(edits.layers)) {
    const target = to(name);
    if (!target) continue;
    const copy = { ...entry };
    for (const key of NAME_FIELDS) if (copy[key]) { copy[key] = to(copy[key]); if (!copy[key]) delete copy[key]; }
    for (const [many, one] of Object.entries(LIST_FIELDS)) if (copy[many]) { copy[many] = [...new Set(copy[many].map(to).filter(Boolean))]; if (copy[many].length) copy[one] ||= copy[many][0]; if (copy[many].length < 2) delete copy[many]; }
    if (copy.sameAs === target) delete copy.sameAs;
    layers[target] = copy;
  }
  return { ...edits, layers };
}

/** Edits of an imported file without those that say what the layout says already: they would only look like the user's. */
export function onlyDifferences(edits, plain) {
  const layers = {};
  for (const [name, entry] of Object.entries(edits.layers || {})) {
    const known = plain.layers.find((layer) => upper(layer.name) === name);
    const kept = Object.fromEntries(Object.entries(entry).filter(([key, value]) => !known || known.sources?.[key] === 'assumed'
      || (key === 'role' ? known.role !== value : key === 'lowerLayer' || key === 'upperLayer' ? upper(known[key]) !== value
        : LIST_FIELDS[key] ? String((known[key] || []).map(upper).sort()) !== String([...value].sort())
        : key === 'thicknessUm' || key === 'zBottomUm' ? Math.abs((known[key] ?? NaN) - value) > 1e-6 || !Number.isFinite(known[key]) : true)));
    for (const [many, one] of Object.entries(LIST_FIELDS)) if (kept[many]) kept[one] = entry[one];
    if (Object.keys(kept).length) layers[name] = kept;
  }
  const slabs = (list) => JSON.stringify((list || []).map(({ zBottomUm, zTopUm, epsilonR }) => [zBottomUm, zTopUm, epsilonR]));
  const result = { ...edits, layers };
  if (!Object.keys(layers).length) delete result.layers;
  if (result.dielectrics && slabs(result.dielectrics) === slabs(plain.dielectrics)) { delete result.dielectrics; delete result.dielectricBasis; }
  if (result.substrate && Object.entries(result.substrate).every(([key, value]) => plain.substrate[key] === value)) delete result.substrate;
  return result;
}

/** The table as a layer profile: imported with it, a layout has these layers, heights and values from the start. */
export function profileFromTechnology(table, drawn = []) {
  const numberOf = new Map(drawn.filter((layer) => layer.layerNumber != null).map((layer) => [upper(layer.name), `${layer.layerNumber}/${layer.datatype ?? 0}`]));
  const streamLayers = {}; const rules = [];
  const ordered = table.layers.filter((layer) => ROLES[layer.role]).sort((a, b) => a.zBottomUm - b.zBottomUm || a.zTopUm - b.zTopUm);
  let metal = 0;
  const numbered = new Map();
  for (const [index, layer] of ordered.entries()) {
    const wired = STACKED.includes(layer.role) && layer.role !== 'active';
    const kind = layer.role === 'ignore' ? 'auxiliary' : layer.role;
    if (layer.role === 'metal' && !layer.sameAs) numbered.set(layer.name, metal += 1);
    const electrical = {
      ...(layer.material && layer.sources.material !== 'assumed' ? { material: layer.material } : {}),
      ...(layer.rhoVsWidth ? { rhoVsWidth: layer.rhoVsWidth } : {}),
      ...(() => { const own = Object.fromEntries(Object.entries(layer.limits || {}).filter(([key]) => layer.sources[key] !== 'default')); return Object.keys(own).length ? { limits: own } : {}; })(),
    };
    const real = (key) => layer[key] != null && ['user', 'profile'].includes(layer.sources[key]);
    const properties = {
      kind, semantic: kind, routing: wired, defaultVisible: wired, stackIndex: index,
      ...(layer.role === 'metal' ? { metal: numbered.get(layer.sameAs || layer.name) ?? metal } : {}),
      ...(STACKED.includes(layer.role) && layer.zTopUm > layer.zBottomUm ? { zBottomUm: layer.zBottomUm, zTopUm: layer.zTopUm, thicknessUm: tidy(layer.zTopUm - layer.zBottomUm), approximate: layer.sources.thicknessUm === 'assumed' || layer.sources.zBottomUm === 'assumed' } : {}),
      ...(layer.lowerLayer ? { lowerLayer: layer.lowerLayer } : {}), ...(layer.upperLayer ? { upperLayer: layer.upperLayer } : {}),
      ...Object.fromEntries(['conductivitySPerM', 'sheetResistanceOhmSq', 'resistancePerCutOhm', 'cutSizeUm'].filter(real).map((key) => [key, layer[key]])),
      ...(Object.keys(electrical).length ? { electrical } : {}),
    };
    for (const key of Object.keys(LIST_FIELDS)) if (layer[key]) properties[key] = layer[key];
    const number = numberOf.get(upper(layer.name));
    if (number) streamLayers[number] = { name: layer.sameAs || layer.name, ...properties };
    else rules.push({ layers: [layer.name], properties });
  }
  const id = `technology-${table.technologyId.replace(/^\w+:/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'edited'}`;
  return {
    schemaVersion: 1, id, version: 1, extends: 'generic', match: { technologyLibraries: [], aliases: [], designLibraries: [], layerSignatures: [] },
    streamLayers, rules,
    ...(table.dielectrics.length ? { dielectrics: table.dielectrics.map(({ name, zBottomUm, zTopUm, epsilonR }) => ({ ...(name ? { name } : {}), zBottomUm, zTopUm, epsilonR })) } : {}),
    substrate: Object.fromEntries(['zTopUm', 'epsilonR', 'resistivityOhmCm'].filter((key) => table.substrate[key] != null).map((key) => [key, table.substrate[key]])),
  };
}

/** Layers whose given sheet resistance did not follow a new thickness: [{ name, sheet, thickness, scaled }]. */
export function heldSheets(before, after) {
  return after.flatMap((layer) => {
    const old = before.find((entry) => entry.name === layer.name);
    if (!old || !['user', 'profile'].includes(layer.sources.sheetResistanceOhmSq) || layer.sheetResistanceOhmSq !== old.sheetResistanceOhmSq) return [];
    if (!(old.thicknessUm > 0 && layer.thicknessUm > 0) || Math.abs(old.thicknessUm - layer.thicknessUm) < 1e-9) return [];
    return [{ name: layer.name, sheet: layer.sheetResistanceOhmSq, thickness: layer.thicknessUm, scaled: Number((layer.sheetResistanceOhmSq * old.thicknessUm / layer.thicknessUm).toPrecision(6)) }];
  });
}

// A JSON file -> edits: a layer profile (schemaVersion 1), or an exported file, which carries its `edits`; a
// hand-written vl3d.tech.v1 file is read by its layers: values marked as default, assumed, derived or taken from the layout are skipped, the rest are edits.
export function editsFromDocument(document, drawn = []) {
  if (isObject(document) && document.schema === undefined && document.schemaVersion === 1 && (document.streamLayers || document.rules)) return editsFromProfile(document, drawn);
  if (!isObject(document) || document.schema !== TECH_SCHEMA) throw techError('schema', `must be "${TECH_SCHEMA}" (or choose a layer profile, schemaVersion 1)`);
  if (document.edits !== undefined) return mergeEdits({}, document.edits);
  if (!Array.isArray(document.layers)) throw techError('layers', 'must be an array');
  const generic = new Set(['default', 'assumed', 'derived', 'layout']);
  const layers = document.layers.map((layer, k) => {
    if (!isObject(layer) || !layer.name) throw techError(`layers[${k}].name`, 'is required');
    const sources = { material: layer.materialSource, ...(layer.sources || {}) };
    const limitSource = (key) => sources[key] ?? layer.limitsSource;
    const entry = { name: layer.name };
    for (const key of ['material', 'thickClass', 'cutSizeUm', ...NUMBER_FIELDS]) {
      // A stack thickness belongs to the layout it was exported from; only one that somebody typed is carried over.
      if (key === 'thicknessUm' && sources[key] === 'profile') continue;
      if (layer[key] != null && !generic.has(sources[key])) entry[key] = layer[key];
    }
    if (layer.sameAs) return { name: layer.name, sameAs: layer.sameAs };
    // Without origins somebody wrote the table by hand and means what it says; else only what was typed counts.
    const typed = (key) => layer[key] != null && (layer.sources ? layer.sources[key] === 'user' : true);
    if (typed('role') && roleName(layer.role)) entry.role = layer.role;
    for (const key of ['lowerLayer', 'upperLayer', 'zBottomUm', 'rhoVsWidth']) if (typed(key)) entry[key] = layer[key];
    for (const [many, one] of Object.entries(LIST_FIELDS)) if (Array.isArray(layer[many]) && (typed(one) || !layer.sources)) entry[many] = layer[many];
    if (layer.moveAbove === true) entry.moveAbove = true;
    const limits = Object.fromEntries(Object.entries(layer.limits || {}).filter(([key, value]) => value != null && !generic.has(limitSource(key))));
    if (Object.keys(limits).length) entry.limits = limits;
    return entry;
  }).filter((entry) => Object.keys(entry).length > 1);
  const assumptions = Object.fromEntries(Object.entries(isObject(document.assumptions) ? document.assumptions : {})
    .filter(([key, value]) => (document.assumptionSources ? document.assumptionSources[key] === 'user' : value !== LIMIT_ASSUMPTIONS[key])));
  const top = {};
  if (Array.isArray(document.dielectrics) && document.dielectrics.length && (document.dielectricsSource ?? 'user') === 'user') top.dielectrics = document.dielectrics;
  for (const key of ['defaultEpsilonR', 'backgroundEpsilonR']) if (document[key] != null && (document.epsilonSources?.[key] ?? 'user') === 'user') top[key] = document[key];
  if (isObject(document.substrate)) top.substrate = Object.fromEntries(Object.entries(document.substrate).filter(([key]) => (document.substrateSources ? document.substrateSources[key] === 'user' : ['zTopUm', 'epsilonR', 'resistivityOhmCm', 'grounded'].includes(key))));
  return mergeEdits({}, { layers, assumptions, ...top, ...(document.thickThresholdUm != null && (document.thickThresholdSource ? document.thickThresholdSource === 'user' : document.thickThresholdUm !== DEFAULT_THICK_THRESHOLD_UM) ? { thickThresholdUm: document.thickThresholdUm } : {}) });
}
