// Technology table `vl3d.tech.v1` (docs/EXTENSION_API.md, "Technology"): the electrical data of every layer
// in one place, merged from the layer profile, the user's edits and generic defaults, with the origin of
// every value. Pure functions (no DOM); the service is public/src/viewer/tech.js.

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
const LAYER_FIELDS = new Set(['material', 'thickClass', 'cutSizeUm', 'limits', ...NUMBER_FIELDS]);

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
const cutPair = (value) => {
  const pair = Array.isArray(value) ? value.map(positive) : [positive(value), positive(value)];
  return pair.length === 2 && pair.every((side) => side != null) ? pair : null;
};
const tidy = (value) => Number(value.toPrecision(6));
const tidyHeight = (value) => Number(value.toFixed(6));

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
function profileConductivity(layer) {
  const electrical = layer.electrical || {};
  const sheet = positive(electrical.sheetResistanceOhmSq);
  const thickness = positive(layer.thicknessUm);
  const rho = (Array.isArray(electrical.rhoVsWidth) ? electrical.rhoVsWidth : []).map((pair) => positive(pair?.[1])).filter((value) => value != null);
  const unit = rho.length && Math.max(...rho) < 1e-4 ? 1 : 1e-6; // ohm um, or ohm m
  const known = [positive(electrical.conductivitySPerM) ?? (sheet && thickness ? 1 / (sheet * thickness * 1e-6) : null), rho.length ? 1 / (Math.min(...rho) * unit) : null];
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

// Heights after the user's thickness edits: a layer grows or shrinks upwards from its bottom face, and what lies
// above moves along, so the gaps (the dielectric between the layers) stay as they were. Returns z -> new z.
function heightMap(layers, thicknessOf) {
  const steps = [];
  for (const layer of layers) {
    const bottom = Number(layer.zBottomUm); const top = Number(layer.zTopUm);
    const change = thicknessOf(layer);
    if (change != null && Number.isFinite(bottom) && Number.isFinite(top)) steps.push({ bottom, height: Math.max(0, top - bottom), delta: change - Math.max(0, top - bottom) });
  }
  if (!steps.length) return (z) => z;
  const within = (z, step) => (step.height > 0 ? Math.min(1, Math.max(0, (z - step.bottom) / step.height)) : z > step.bottom ? 1 : 0);
  return (z) => (Number.isFinite(Number(z)) ? tidyHeight(steps.reduce((sum, step) => sum + step.delta * within(Number(z), step), Number(z))) : z);
}

// Metal above (preferred) or below a via or contact, among `metals` ({ layer, … } sorted bottom to top).
function metalNextTo(layer, metals) {
  const named = (name) => metals.find((entry) => upper(entry.name) === upper(name));
  return named(layer.upperLayer) || metals.find((entry) => entry.zBottomUm >= layer.zTopUm - 1e-3)
    || named(layer.lowerLayer) || metals.at(-1) || null;
}

// layers: api.stack.layers(); edits: { thickThresholdUm?, assumptions?, layers?: { NAME: {…} } } (mergeEdits);
// drawnCutUm(layerName) -> [w, h] | null: size of a drawn cut, used when the profile has none.
export function buildTechnology({ layers = [], edits = {}, dielectrics = [], substrate = null, technologyId = '', drawnCutUm = () => null } = {}) {
  let anyProfile = dielectrics.length > 0;
  const anyUser = edits.thickThresholdUm != null || Object.keys(edits.assumptions || {}).length > 0 || Object.keys(edits.layers || {}).length > 0;
  const assumptions = { ...LIMIT_ASSUMPTIONS, ...edits.assumptions };
  const substrateTopUm = Number(substrate?.zTopUm) || 0;
  const metals = [];
  const editsOf = (layer) => edits.layers?.[upper(layer.name)] || {};
  const EDITABLE = ['metal', 'poly', 'via', 'contact'];
  const ownThickness = (layer) => (EDITABLE.includes(roleOf(layer)) ? positive(editsOf(layer).thicknessUm) : null);
  const stackMetal = guessStackMetal(layers);
  const heightOf = heightMap(layers, ownThickness);
  const rule = thickRule(layers.filter((layer) => roleOf(layer) === 'metal').map((layer) => ownThickness(layer) ?? (Number(layer.thicknessUm) || 0)));
  const thickThresholdUm = positive(edits.thickThresholdUm) ?? rule.thresholdUm;

  const build = (layer) => {
    const role = roleOf(layer);
    const own = editsOf(layer);
    const electrical = layer.electrical || {};
    const set = ownThickness(layer);
    const thicknessUm = set ?? (Number(layer.thicknessUm) || 0);
    const sources = EDITABLE.includes(role) ? { thicknessUm: set != null ? 'user' : layer.approximate === true ? 'assumed' : 'profile' } : {};
    const zBottomUm = heightOf(layer.zBottomUm);
    const record = {
      name: layer.name, role, zBottomUm, zTopUm: set != null || zBottomUm !== layer.zBottomUm ? tidyHeight(zBottomUm + thicknessUm) : layer.zTopUm, thicknessUm,
      approximate: layer.approximate === true && set == null,
      ...(layer.lowerLayer ? { lowerLayer: layer.lowerLayer } : {}), ...(layer.upperLayer ? { upperLayer: layer.upperLayer } : {}),
      material: null, materialSource: 'assumed', conductivitySPerM: null, sheetResistanceOhmSq: null, resistancePerCutOhm: null, cutSizeUm: null,
      thickClass: null, limits: {}, limitsSource: 'default', sources,
    };
    const put = (key, value, source) => { record[key] = value; sources[key] = source; if (source === 'profile') anyProfile = true; };
    const isCut = role === 'via' || role === 'contact';
    if (!isCut && role !== 'metal' && role !== 'poly') return record;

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
      for (const [source, from] of [['user', own], ['profile', own.material ? {} : electrical], ['assumed', { conductivitySPerM: bulk, sheetResistanceOhmSq: bulk ? null : DEFAULT_POLY_OHM_SQ }]]) {
        const sigma = positive(from.conductivitySPerM);
        const sheet = positive(from.sheetResistanceOhmSq);
        if (sigma == null && sheet == null) continue;
        const derived = source === 'assumed' ? 'assumed' : 'derived';
        const t = thicknessUm * 1e-6;
        if (sigma != null) put('conductivitySPerM', sigma, source);
        else if (t > 0) put('conductivitySPerM', tidy(1 / (sheet * t)), derived);
        if (sheet != null) put('sheetResistanceOhmSq', sheet, source);
        else if (t > 0) put('sheetResistanceOhmSq', tidy(1 / (sigma * t)), derived);
        break;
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
  for (const layer of layers) if (roleOf(layer) === 'metal') { const record = build(layer); built.set(layer, record); metals.push(record); }
  metals.sort((a, b) => a.zBottomUm - b.zBottomUm);
  for (const layer of layers) if (!built.has(layer)) built.set(layer, build(layer));
  return {
    schema: TECH_SCHEMA, technologyId, source: anyUser ? (anyProfile ? 'mixed' : 'user') : (anyProfile ? 'profile' : 'default'),
    thickThresholdUm, thickThresholdSource: positive(edits.thickThresholdUm) != null ? 'user' : 'derived', routingThicknessUm: rule.routingUm,
    assumptions, assumptionSources: Object.fromEntries(Object.keys(assumptions).map((key) => [key, edits.assumptions?.[key] != null ? 'user' : 'default'])), layers: layers.map((layer) => built.get(layer)),
    dielectrics: dielectrics.map((entry) => ({ ...entry, zBottomUm: heightOf(entry.zBottomUm), zTopUm: heightOf(entry.zTopUm) })), substrate,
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

// edits + patch -> new edits (the input is not changed). patch: { thickThresholdUm?, assumptions?, layers?: { NAME: {…}|null } }
// or layers as [{ name, … }]. Setting one of conductivity / sheet resistance drops an earlier edit of the other.
export function mergeEdits(edits, patch) {
  if (!isObject(patch)) throw techError('(patch)', 'must be an object');
  for (const key of Object.keys(patch)) if (!['layers', 'thickThresholdUm', 'assumptions'].includes(key)) throw techError(key, 'cannot be edited (editable: thickThresholdUm, assumptions, layers)');
  const result = { ...edits, layers: { ...(edits.layers || {}) } };
  if (patch.thickThresholdUm !== undefined) {
    if (patch.thickThresholdUm === null) delete result.thickThresholdUm;
    else if (positive(patch.thickThresholdUm) == null) throw techError('thickThresholdUm', 'must be a positive number');
    else result.thickThresholdUm = positive(patch.thickThresholdUm);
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

// A layer profile (docs/LAYER_PROFILES.md) -> edits: electrical data, and thicknesses it does not call approximate.
function editsFromProfile(profile) {
  const found = new Map();
  const take = (name, properties) => { if (name && isObject(properties)) found.set(upper(name), { ...(found.get(upper(name)) || {}), ...properties }); };
  for (const rule of Array.isArray(profile.rules) ? profile.rules : []) for (const name of Array.isArray(rule?.layers) ? rule.layers : []) if (!/[*?]/.test(name)) take(name, rule.properties);
  for (const layer of Object.values(isObject(profile.streamLayers) ? profile.streamLayers : {})) take(layer?.name, layer);
  const layers = {};
  for (const [name, properties] of found) {
    const electrical = isObject(properties.electrical) ? properties.electrical : {};
    const value = (key) => positive(properties[key]) ?? positive(electrical[key]);
    const entry = {};
    const height = positive(properties.thicknessUm) ?? positive(Number(properties.zTopUm) - Number(properties.zBottomUm));
    if (height != null && properties.approximate !== true) entry.thicknessUm = tidy(height);
    if (materialName(electrical.material)) entry.material = materialName(electrical.material);
    for (const key of ['conductivitySPerM', 'sheetResistanceOhmSq', 'resistancePerCutOhm']) if (value(key) != null) entry[key] = value(key);
    const cut = cutPair(properties.cutSizeUm ?? electrical.cutSizeUm);
    if (cut) entry.cutSizeUm = cut;
    const limits = profileLimits(electrical, height);
    if (Object.keys(limits).length) entry.limits = limits;
    if (Object.keys(entry).length) layers[name] = entry;
  }
  if (!found.size) throw techError('layers', 'this layer profile names no layers');
  if (!Object.keys(layers).length) throw techError('layers', 'this layer profile has no electrical data and only approximate thicknesses');
  return mergeEdits({}, { layers });
}

// A JSON file -> edits: a layer profile (schemaVersion 1), or an exported file, which carries its `edits`; a
// hand-written vl3d.tech.v1 file is read by its layers: values marked as default, assumed, derived or taken from the layout are skipped, the rest are edits.
export function editsFromDocument(document) {
  if (isObject(document) && document.schema === undefined && document.schemaVersion === 1 && (document.streamLayers || document.rules)) return editsFromProfile(document);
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
    const limits = Object.fromEntries(Object.entries(layer.limits || {}).filter(([key, value]) => value != null && !generic.has(limitSource(key))));
    if (Object.keys(limits).length) entry.limits = limits;
    return entry;
  }).filter((entry) => Object.keys(entry).length > 1);
  const assumptions = Object.fromEntries(Object.entries(isObject(document.assumptions) ? document.assumptions : {})
    .filter(([key, value]) => (document.assumptionSources ? document.assumptionSources[key] === 'user' : value !== LIMIT_ASSUMPTIONS[key])));
  return mergeEdits({}, { layers, assumptions, ...(document.thickThresholdUm != null && (document.thickThresholdSource ? document.thickThresholdSource === 'user' : document.thickThresholdUm !== DEFAULT_THICK_THRESHOLD_UM) ? { thickThresholdUm: document.thickThresholdUm } : {}) });
}
