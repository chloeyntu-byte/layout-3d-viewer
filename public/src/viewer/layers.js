// Layer metadata: names, semantics, stack order, heights and world coordinates.
import * as THREE from '../../vendor/three.module.min.js';
import { excludedShape, nonConductiveLayerName, hardNonConductiveLayerName } from '../geometry.js';
import { S, app } from './state.js';
import { zScale, zScaleValue } from './dom.js';
import { LAYER_COLORS, currentPalette } from './theme.js';

export function layerThickness(layer, fallback = 0.2) {
  const raw = layer?.thickness;
  const thickness = raw === null || raw === '' || raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(thickness) && thickness >= 0 ? thickness : fallback;
}

export function normalizedLayerName(value) {
  return String(value ?? '').trim().toUpperCase();
}

export function explicitLayerSemantic(layer) {
  if (!layer || typeof layer !== 'object') return '';
  for (const candidate of [layer.semantic, layer.kind]) {
    const value = String(candidate || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (['active', 'diff', 'diffusion'].includes(value)) return 'active';
    if (['poly', 'polysilicon', 'gate'].includes(value)) return 'poly';
    if (['contact', 'cut'].includes(value)) return 'contact';
    if (['metal', 'routingmetal', 'interconnect'].includes(value)
      || /^(?:metal|topmetal|capacitortopmetal)[0-9]+$/.test(value)) return 'metal';
    if (['via', 'routingvia'].includes(value) || /^(?:via|topvia)[0-9]+$/.test(value)) return 'via';
  }
  return '';
}

export function declaredLayerSemantic(layer) {
  const semantic = String(layer?.semantic || '').trim();
  const normalized = semantic.toLowerCase().replace(/[\s_-]+/g, '');
  return semantic && !['unknown', 'other', 'substrate', 'auxiliary'].includes(normalized) ? semantic : '';
}

export function layerSemantic(layer) {
  const explicit = explicitLayerSemantic(layer);
  if (explicit) return explicit;
  const name = normalizedLayerName(typeof layer === 'object' ? layer?.name : layer);
  if (['DIFF', 'OD', 'ACTIVE', 'AA'].includes(name)) return 'active';
  if (name.startsWith('POLY') || ['PO', 'PO1', 'PO2', 'GT', 'GATE', 'PC'].includes(name)) return 'poly';
  if (['CONT', 'CONTACT', 'CO', 'CT', 'CA'].includes(name)) return 'contact';
  if (/^(?:METAL|MET|M)[_-]?[0-9]+$/.test(name)) return 'metal';
  if (viaPair(name)) return 'via';
  return '';
}

export function masterIdentity(master) {
  if (!master?.cell) return '';
  return `${master.library || ''}/${master.cell}/${master.view || 'layout'}`;
}

export function metalNumber(layer) {
  if (layer && typeof layer === 'object') {
    const explicit = Number(layer.metal);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
  }
  const normalized = normalizedLayerName(typeof layer === 'object' ? layer?.name : layer);
  const match = normalized.match(/^(?:METAL|MET|M)[_-]?([0-9]+)$/);
  return match ? Number(match[1]) : null;
}

export function viaPair(layer) {
  if (layer && typeof layer === 'object') {
    const lower = metalNumber(layer.lowerLayer);
    const upper = metalNumber(layer.upperLayer);
    if (lower != null && upper != null) return [lower, upper];
    if (explicitLayerSemantic(layer) === 'contact' && upper != null) return [0, upper];
    const numeric = (value) => value != null && value !== '' && Number.isFinite(Number(value));
    if (numeric(layer.lowerMetal) && numeric(layer.upperMetal)) {
      return [Number(layer.lowerMetal), Number(layer.upperMetal)];
    }
  }
  const normalized = normalizedLayerName(typeof layer === 'object' ? layer?.name : layer);
  if (['CONT', 'CONTACT', 'CO', 'CT', 'CA'].includes(normalized)) return [0, 1];
  // Match tools.pdk_profile.via_pair_from_name. These are display hints only;
  // physical tracing still requires endpoint evidence from the original input.
  const separated = normalized.match(/^(?:VIA|V)[_-]?([0-9]+)[_-]([0-9]+)$/);
  if (separated) return [Number(separated[1]), Number(separated[2])];
  const via = normalized.match(/^VIA[_-]?([0-9]+)$/);
  if (via) {
    const digits = via[1];
    const adjacent = [];
    for (let index = 1; index < digits.length; index += 1) {
      const lower = Number(digits.slice(0, index));
      const upper = Number(digits.slice(index));
      if (upper === lower + 1) adjacent.push([lower, upper]);
    }
    if (adjacent.length === 1) return adjacent[0];
    return digits.length <= 2 ? [Number(digits), Number(digits) + 1] : null;
  }
  const single = normalized.match(/^V[_-]?([0-9]+)$/);
  return single ? [Number(single[1]), Number(single[1]) + 1] : null;
}

export function layerFromLookup(lookup, name) {
  const normalized = normalizedLayerName(name);
  if (!normalized || !lookup) return null;
  return lookup instanceof Map ? lookup.get(normalized) : lookup[normalized];
}

export function connectorPair(layer, lookup = null) {
  if (layer && typeof layer === 'object' && layer.lowerLayer && layer.upperLayer) {
    const lower = metalNumber(layerFromLookup(lookup, layer.lowerLayer)) ?? metalNumber(layer.lowerLayer);
    const upper = metalNumber(layerFromLookup(lookup, layer.upperLayer)) ?? metalNumber(layer.upperLayer);
    if (lower != null && upper != null) return [lower, upper];
  }
  return viaPair(layer);
}

export function layerStackValue(layer) {
  const semantic = layerSemantic(layer);
  const explicit = Number(layer?.stackIndex);
  if (semantic && Number.isFinite(explicit) && explicit >= 0) return explicit;
  const metal = metalNumber(layer);
  const pair = viaPair(layer);
  if (metal != null) return metal * 2 + 1;
  if (pair) return pair[0] * 2 + 2;
  if (semantic === 'poly') return 1;
  if (semantic === 'active') return 0;
  if (Number.isFinite(explicit)) return explicit;
  return -1000;
}

export function isAuxiliaryLayer(layer) {
  if (!layer) return false;
  if (layer.routing === true) return false;
  if (layer.routing === false || layer.defaultVisible === false) return true;
  return ['other', 'substrate', 'auxiliary'].includes(String(layer.kind || '').toLowerCase());
}

export function defaultLayerVisibility(layer) {
  return layer?.stackSource !== 'unresolved' && layer?.defaultVisible !== false && !isAuxiliaryLayer(layer);
}

export function layerIsConnector(name, metaMap = S.layerMeta) {
  const normalized = normalizedLayerName(name);
  const meta = metaMap.get(normalized);
  const semantic = layerSemantic(meta || { name: normalized });
  return semantic === 'via' || semantic === 'contact';
}

export function inferConnectorLayerFromInstance(instance) {
  const cell = String(instance?.master?.cell ?? '').toLowerCase();
  if (/(^|[_-])(cont|contact|ct)($|[_-])/.test(cell) || /^co($|[_-])/.test(cell)) {
    return firstExistingLayer(['CONT', 'CONTACT', 'CO', 'CT']);
  }
  const metalPair = cell.match(/m([0-9]+)[_-]m([0-9]+)/);
  if (metalPair) {
    const first = Number(metalPair[1]);
    const second = Number(metalPair[2]);
    return existingConnectorLayer(Math.min(first, second), Math.max(first, second));
  }
  const topVia = cell.match(/(?:^|[_-])tv([0-9]+)(?:$|[_-])/);
  if (topVia) {
    const name = `TV${topVia[1]}`;
    return layerIsConnector(name) && S.layerMeta.has(name) ? name : '';
  }
  const via = cell.match(/(?:^|[_-])((?:via|v)[_-]?[0-9]+(?:[_-][0-9]+)?)(?:$|[_-])/);
  const pair = via ? viaPair(via[1]) : null;
  return pair ? existingConnectorLayer(pair[0], pair[1]) : '';
}

export function syntheticLayer(name, index, relationships = {}) {
  const normalized = normalizedLayerName(name);
  const pair = Array.isArray(relationships.pair) ? relationships.pair : viaPair({ name: normalized, ...relationships });
  const metal = metalNumber(normalized);
  const layer = {
    name: normalized,
    index,
    color: LAYER_COLORS[normalized] || '#8ecae6',
    shapeCount: 0,
    connectorCount: 0,
    kind: 'other',
    routing: true,
    stackIndex: layerStackValue({ name: normalized }),
    thickness: 0.2,
    inferred: true,
    connectivitySource: 'name-inference',
  };
  if (pair?.[0] === 0) {
    layer.kind = 'contact';
    layer.semantic = 'contact';
    layer.thickness = 0.1;
    layer.lowerLayers = ['DIFF', 'OD', 'ACTIVE', 'AA', 'POLY1', 'POLY', 'PO', 'GT'];
    layer.upperLayer = normalizedLayerName(relationships.upperLayer);
  } else if (pair) {
    layer.kind = 'via';
    layer.semantic = /^TV[12]$/.test(normalized) ? `top-via-${normalized.at(-1)}` : 'via';
    layer.stackIndex = pair[0] * 2 + 2;
    layer.thickness = 0.1;
    layer.lowerLayer = normalizedLayerName(relationships.lowerLayer);
    layer.upperLayer = normalizedLayerName(relationships.upperLayer);
    layer.lowerMetal = pair[0];
    layer.upperMetal = pair[1];
  } else if (metal != null) {
    layer.kind = 'metal';
    layer.semantic = 'metal';
    layer.metal = metal;
  } else if (layerSemantic({ name: normalized }) === 'poly') {
    layer.kind = 'poly';
    layer.semantic = 'poly';
  } else if (layerSemantic({ name: normalized }) === 'active') {
    layer.kind = 'active';
    layer.semantic = 'active';
  }
  return layer;
}

export function declaredLayerEndpoints(layer) {
  return ['lowerLayer', 'upperLayer', 'lowerLayers', 'upperLayers'].some((key) => (
    Array.isArray(layer?.[key]) ? layer[key].length > 0 : String(layer?.[key] || '').trim().length > 0
  ));
}

export function hasLayerStackEvidence(layer) {
  return !!explicitLayerSemantic(layer) || declaredLayerEndpoints(layer)
    || ['metal', 'stackIndex', 'zBottomUm', 'zTopUm'].some((key) => (
      layer?.[key] != null && layer[key] !== '' && Number.isFinite(Number(layer[key])) && Number(layer[key]) >= 0
    ));
}

// A layer may opt in to a parallel (non-stacking) position with an explicit `parallelStack: true`.
export function parallelStackLayer(layer) {
  return layer?.parallelStack === true;
}

export function normalizeLayerMetadata(layer) {
  const copy = { ...layer, name: normalizedLayerName(layer?.name) };
  const explicitlyDisabled = copy.routing === false;
  const explicitConductor = copy.routing === true
    && ['metal', 'poly', 'contact', 'via'].includes(String(copy.kind || '').toLowerCase());
  const specialMetal = parallelStackLayer(copy);
  const knownAuxiliary = ['HRI', 'RES_BLOCK', 'NTN'].includes(copy.name);
  const semantic = layerSemantic(copy);
  if (specialMetal) {
    copy.parallelStack = true;
    if (!declaredLayerSemantic(copy)) copy.semantic = 'metal';
    copy.kind = 'metal';
    copy.routing = true;
    copy.defaultVisible = true;
    if (!Number.isFinite(Number(copy.stackIndex)) || Number(copy.stackIndex) < 0) copy.stackIndex = 11.5;
  } else if (semantic) {
    if (!declaredLayerSemantic(copy)) copy.semantic = semantic;
    copy.kind = semantic;
    copy.routing = true;
    if (!Number.isFinite(Number(copy.stackIndex)) || Number(copy.stackIndex) < 0) {
      copy.stackIndex = layerStackValue({ ...copy, stackIndex: undefined });
    }
  }
  if (knownAuxiliary && copy.routing !== true) {
    copy.kind = 'auxiliary';
    copy.routing = false;
    copy.defaultVisible = false;
  }
  if (explicitlyDisabled || hardNonConductiveLayerName(copy.name)
    || (nonConductiveLayerName(copy.name) && !explicitConductor)
    || (!semantic && !specialMetal)) {
    copy.routing = false;
    copy.defaultVisible = false;
  }
  const metal = metalNumber(copy);
  if (metal != null) copy.metal = metal;
  if (copy.lowerLayer) copy.lowerLayer = normalizedLayerName(copy.lowerLayer);
  if (copy.upperLayer) copy.upperLayer = normalizedLayerName(copy.upperLayer);
  if (Array.isArray(copy.lowerLayers)) copy.lowerLayers = copy.lowerLayers.map(normalizedLayerName);
  if (Array.isArray(copy.upperLayers)) copy.upperLayers = copy.upperLayers.map(normalizedLayerName);
  return copy;
}

export function preferredMetalLayer(metalsByNumber, number) {
  return metalsByNumber.get(number)?.[0] || '';
}

export function inferredConnectorName(lowerLayer, upperLayer, lowerMetal, upperMetal) {
  if (/^M[0-9]+$/.test(lowerLayer) && /^M[0-9]+$/.test(upperLayer)) return `V${lowerMetal}`;
  return `VIA${lowerMetal}${upperMetal}`;
}

export function unclassifiedLayerWarning(data, layers) {
  const declared = Array.isArray(data?.technology?.unclassifiedLayers)
    ? data.technology.unclassifiedLayers
    : null;
  const requestedNames = declared
    ? declared.map((entry) => normalizedLayerName(typeof entry === 'object' ? entry?.name : entry))
    : layers
      .filter((layer) => {
        const semantic = String(layer?.semantic || '').trim().toLowerCase();
        return semantic === 'unknown' || (!declaredLayerSemantic(layer) && !layerSemantic(layer) && isAuxiliaryLayer(layer));
      })
      .map((layer) => layer.name);
  const byName = new Map(layers.map((layer) => [normalizedLayerName(layer.name), layer]));
  const names = [...new Set(requestedNames.filter(Boolean))]
    .filter((name) => isAuxiliaryLayer(byName.get(name)));
  if (!names.length) return '';
  const shapeCounts = Array.isArray(data?.shapes) ? new Map(names.map((name) => [name, 0])) : null;
  if (shapeCounts) {
    for (const shape of data.shapes) {
      const layerName = normalizedLayerName(shape?.layer);
      if (shapeCounts.has(layerName)) shapeCounts.set(layerName, shapeCounts.get(layerName) + 1);
    }
  }
  const countFor = (name) => {
    if (shapeCounts) return shapeCounts.get(name) || 0;
    const count = Number(byName.get(name)?.shapeCount);
    return Number.isFinite(count) && count >= 0 ? count : 0;
  };
  return `Unclassified layers hidden: ${names.map((name) => `${name} (${countFor(name)})`).join(', ')}`;
}

function stackProfileName(data) {
  const technology = data?.technology;
  return String((typeof technology === 'object' ? technology?.profile : technology) || data?.technologyProfile || '').trim();
}
function genericStackProfile(data) {
  const profile = stackProfileName(data).toLowerCase();
  return !profile || ['generic', 'unknown', 'geometry-only'].includes(profile) || profile.includes('generic-stream');
}

// How well the heights of the *conductors* are known: only classified metal/poly/via/contact layers
// count, so hidden implant, well, marker or unmapped layers never make a calibrated stack read as
// approximate. `approximate` when any of them has an approximate height, or when none is classified
// in a layout without a profile. Connectors the viewer adds for display (inferred) are not counted.
export function conductorStackAccuracy(data, layers) {
  const genericProfile = genericStackProfile(data);
  const technology = typeof data?.technology === 'object' ? data.technology : null;
  const conductors = (layers || []).filter((layer) => layer && layer.routing !== false && layer.inferred !== true);
  const known = (value) => value != null && value !== '' && Number.isFinite(Number(value));
  const names = new Set([...(technology?.approximateLayers || []), ...(technology?.approximateConductorLayers || [])]
    .map((entry) => String(entry?.name ?? entry)));
  let approximate = names.size > 0;
  for (const layer of conductors) {
    const marked = layer.approximate === true || layer.geometryApproximate === true || /fallback|approximation/i.test(String(layer.thicknessSource || ''));
    const unknown = genericProfile && layer.approximate !== false && !(known(layer.zBottomUm) && known(layer.zTopUm));
    if (!marked && !unknown) continue;
    approximate = true;
    if (layer.name) names.add(layer.name);
  }
  if (!conductors.length && genericProfile) approximate = true;
  return { accuracy: approximate ? 'approximate' : 'profile-or-layer-map', approximateLayers: [...names] };
}

export function approximateStackWarning(data, layers) {
  const technology = data?.technology;
  const profile = stackProfileName(data);
  const conductors = conductorStackAccuracy(data, layers);
  const notes = [];
  const label = profile || String(technology?.library || data?.techLibrary || 'unidentified PDK');
  if (conductors.accuracy === 'approximate') {
    const names = conductors.approximateLayers;
    const which = !names.length ? '' : ` for ${names.slice(0, 8).join(', ')}${names.length > 8 ? ` and ${names.length - 8} more conductor layers` : ''}`;
    notes.push(`Approximate PDK stack (${label}): Z heights/thicknesses are approximate${which}; XY dimensions match the original layout.`);
  }
  if (technology?.unresolvedStackLayers?.length) notes.push(`Layer position unconfirmed (hidden by default): ${technology.unresolvedStackLayers.join(', ')}.`);
  return notes.join(' ');
}

export function payloadWarningText(data) {
  if (!Array.isArray(data?.warnings)) return '';
  return data.warnings
    .map((warning) => typeof warning === 'string' ? warning : warning?.message || warning?.code || '')
    .map((warning) => String(warning).trim())
    .filter(Boolean)
    .join('; ');
}

export function completeRoutingStack(data) {
  const byName = new Map();
  for (const layer of data.layers || []) {
    const copy = normalizeLayerMetadata(layer);
    byName.set(copy.name, copy);
  }
  const metalsByNumber = new Map();
  for (const layer of byName.values()) {
    const metal = metalNumber(layer);
    if (metal == null) continue;
    if (!metalsByNumber.has(metal)) metalsByNumber.set(metal, []);
    metalsByNumber.get(metal).push(layer.name);
  }
  for (const layer of byName.values()) {
    const semantic = layerSemantic(layer);
    const pair = connectorPair(layer, byName);
    if (declaredLayerEndpoints(layer)) continue;
    if (semantic === 'contact') {
      const upperMetal = pair?.[1] || 1;
      if (!byName.has(layer.upperLayer)) layer.upperLayer = preferredMetalLayer(metalsByNumber, upperMetal);
      if (!layer.lowerLayers?.length) layer.lowerLayers = ['DIFF', 'OD', 'ACTIVE', 'AA', 'POLY1', 'POLY', 'PO', 'GT'];
      layer.connectivitySource = 'name-inference';
    } else if (semantic === 'via' && pair) {
      if (!byName.has(layer.lowerLayer)) layer.lowerLayer = preferredMetalLayer(metalsByNumber, pair[0]);
      if (!byName.has(layer.upperLayer)) layer.upperLayer = preferredMetalLayer(metalsByNumber, pair[1]);
      layer.lowerMetal = pair[0];
      layer.upperMetal = pair[1];
      layer.connectivitySource = 'name-inference';
      if (!Number.isFinite(Number(layer.stackIndex)) || Number(layer.stackIndex) < 0) layer.stackIndex = pair[0] * 2 + 2;
    }
  }
  const metalNumbers = [...metalsByNumber.keys()].sort((first, second) => first - second);
  if (metalNumbers.length) {
    for (let metal = metalNumbers[0]; metal < metalNumbers[metalNumbers.length - 1]; metal += 1) {
      const lowerLayer = preferredMetalLayer(metalsByNumber, metal);
      const upperLayer = preferredMetalLayer(metalsByNumber, metal + 1);
      if (!lowerLayer || !upperLayer) continue;
      const alreadyPresent = [...byName.values()].some((layer) => {
        const pair = connectorPair(layer, byName);
        return layerSemantic(layer) === 'via' && pair?.[0] === metal && pair?.[1] === metal + 1;
      });
      if (alreadyPresent) continue;
      const viaName = inferredConnectorName(lowerLayer, upperLayer, metal, metal + 1);
      if (!byName.has(viaName)) {
        byName.set(viaName, syntheticLayer(viaName, byName.size, {
          lowerLayer,
          upperLayer,
          pair: [metal, metal + 1],
        }));
      }
    }
  }
  const layers = [...byName.values()]
    .sort((first, second) => layerStackValue(first) - layerStackValue(second) || first.name.localeCompare(second.name))
    .map((layer, index) => ({ ...layer, index }));
  const conductorStack = conductorStackAccuracy(data, layers);
  return {
    ...data,
    layers,
    // The file's own technology object plus the conductor-only accuracy (older files do not carry it).
    technology: { ...(typeof data.technology === 'object' && data.technology ? data.technology : data.technology ? { profile: String(data.technology) } : {}),
      conductorStackAccuracy: conductorStack.accuracy, approximateConductorLayers: conductorStack.approximateLayers },
    unclassifiedLayerWarning: unclassifiedLayerWarning(data, layers),
    approximateStackWarning: approximateStackWarning(data, layers),
  };
}

/**
 * The layout as it is drawn: the layers of the file or, where the user has described them in the Technology window, as
 * described. `fileStack` then keeps those of the file, which the technology table goes on being made from.
 */
export function drawnStack(data) {
  const plain = completeRoutingStack(data);
  const described = S.extensionHooks?.describeLayers?.(plain, data.layers || [], computeLayerMeta(plain.layers).meta);
  if (!described) return plain;
  const known = new Set(described.layers.filter((layer) => layer.stackSource === 'user').map((layer) => normalizedLayerName(layer.name)));
  const without = (list) => (Array.isArray(list) ? list.filter((entry) => !known.has(normalizedLayerName(entry?.name ?? entry))) : list);
  const technology = typeof data.technology === 'object' && data.technology ? data.technology : {};
  const drawn = completeRoutingStack({ ...data, layers: described.layers, technology: { ...technology, ...(data.technology && typeof data.technology !== 'object' ? { profile: String(data.technology) } : {}),
    ...Object.fromEntries(['unclassifiedLayers', 'approximateLayers', 'approximateConductorLayers', 'unresolvedStackLayers'].filter((key) => technology[key]).map((key) => [key, without(technology[key])])) } });
  drawn.fileStack = { layers: plain.layers, technology: plain.technology, structure: described.structure, heights: described.heights };
  return drawn;
}

export function paletteLayerKey(layerName, layer = null) {
  const normalized = normalizedLayerName(layerName);
  const descriptor = layer || { name: normalized };
  const semantic = layerSemantic(descriptor);
  const metal = metalNumber(descriptor);
  if (metal != null) return `METAL${metal}`;
  const pair = viaPair(descriptor);
  if (pair?.[0] === 0) return 'CONT';
  if (pair) return `VIA${pair[0]}${pair[1]}`;
  if (semantic === 'poly') return 'POLY';
  if (semantic === 'active') return 'ACTIVE';
  return normalized;
}

export function resolvedFillColor(layerName, sourceColor = '', layer = null) {
  const normalized = normalizedLayerName(layerName);
  const key = paletteLayerKey(normalized, layer);
  const palette = currentPalette();
  const metal = metalNumber(key);
  if (metal != null) {
    const cycleKey = `METAL${((metal - 1) % 6) + 1}`;
    return palette[key] || palette[cycleKey] || sourceColor || LAYER_COLORS[key] || '#8ecae6';
  }
  const pair = viaPair(key);
  if (pair?.[0] > 0) {
    const lower = ((pair[0] - 1) % 5) + 1;
    return palette[key] || palette[`VIA${lower}${lower + 1}`] || sourceColor || LAYER_COLORS[key] || '#8ecae6';
  }
  return palette[key] || palette[normalized] || sourceColor || LAYER_COLORS[key] || '#8ecae6';
}

export function worldX(value) {
  return value - S.currentBounds.centerX;
}

export function worldZ(value) {
  return -(value - S.currentBounds.centerY);
}

export function verticalUnit() {
  return 10;
}

export function layerBaseY(layerName, metaMap = S.layerMeta) {
  const meta = metaMap.get(normalizedLayerName(layerName));
  // Layer explode (viewer only) adds a per-layer lift; absent in isolated evaluation of this function.
  const lift = typeof app.layerExplodeOffset === 'function' && metaMap === S.layerMeta ? app.layerExplodeOffset(meta) : 0;
  return (Number(meta?.base || 0) + lift) * Number(zScale?.value || 1) * verticalUnit();
}

export function layerVisualHeight(layerName, metaMap = S.layerMeta) {
  const meta = metaMap.get(normalizedLayerName(layerName));
  return Math.max(1e-9, layerThickness(meta) * Number(zScale?.value || 1) * verticalUnit());
}

export function updateZScaleLabel() {
  if (zScaleValue) zScaleValue.textContent = `${(Number(zScale?.value || 1) * verticalUnit()).toFixed(1).replace(/\.0$/, '')}×`;
}

// Called on every camera update (clipping planes), so memoised on its inputs.
S.stackHeightMemo = { layers: null, meta: null, z: NaN, value: 1 };
export function stackHeight() {
  if (!S.currentData?.layers?.length) return 1;
  const z = Number(zScale?.value || 1);
  if (S.stackHeightMemo.layers === S.currentData.layers && S.stackHeightMemo.meta === S.layerMeta && S.stackHeightMemo.z === z
    && S.stackHeightMemo.explode === S.explodeState.amount) return S.stackHeightMemo.value;
  let value = 1;
  for (const layer of S.currentData.layers) value = Math.max(value, layerBaseY(layer.name) + layerVisualHeight(layer.name));
  S.stackHeightMemo = { layers: S.currentData.layers, meta: S.layerMeta, z, explode: S.explodeState.amount, value };
  return value;
}

// Resolves the display stack for a layer list. With `assign` (the default) it becomes the live
// layer metadata; without, it is a pure computation used to prepare a layout before it is shown.
export function rebuildLayerMeta(layers = S.currentData.layers || [], assign = true) {
  const metaMap = new Map();
  const fillColors = new Map();
  let base = 0;
  let auxiliaryDepth = 0;
  for (const layer of layers) {
    const name = normalizedLayerName(layer.name);
    let thickness = layerThickness(layer);
    const unresolvedStack = layer.stackSource === 'unresolved';
    const auxiliary = unresolvedStack || (isAuxiliaryLayer(layer) && layerSemantic(layer) !== 'active');
    const explicitBottom = layer.zBottomUm == null ? NaN : Number(layer.zBottomUm);
    const explicitTop = layer.zTopUm == null ? NaN : Number(layer.zTopUm);
    const calibrated = Number.isFinite(explicitBottom) && Number.isFinite(explicitTop) && explicitTop > explicitBottom;
    if (calibrated) thickness = explicitTop - explicitBottom;
    const parallelSpecialMetal = parallelStackLayer(layer);
    const sourceColor = layer.color || LAYER_COLORS[name] || '#8ecae6';
    const copy = {
      ...layer,
      name,
      base: calibrated ? explicitBottom : auxiliary
        ? -(auxiliaryDepth + thickness)
        : parallelSpecialMetal
          ? Math.max(0, base - thickness)
          : base,
      thickness,
      color: sourceColor,
      fillColor: resolvedFillColor(name, sourceColor, layer),
    };
    metaMap.set(name, copy);
    fillColors.set(name, new THREE.Color(copy.fillColor));
    if (auxiliary) auxiliaryDepth += thickness * 0.14;
    else if (!parallelSpecialMetal) base = Math.max(base, copy.base + thickness);
    if (assign && !S.layerVisibility.has(name)) S.layerVisibility.set(name, defaultLayerVisibility(layer));
  }
  if (assign) {
    S.layerMeta = metaMap;
    S.layerFillColors = fillColors;
  }
  return { meta: metaMap, fillColors };
}

export function computeLayerMeta(layers) {
  return rebuildLayerMeta(layers, false);
}

export function firstExistingLayer(names, metaMap = S.layerMeta) {
  return (names || []).map(normalizedLayerName).find((name) => metaMap.has(name)) || '';
}

export function existingMetalLayer(number, metaMap = S.layerMeta) {
  for (const [name, meta] of metaMap) {
    if (layerSemantic(meta) === 'metal' && metalNumber(meta) === number) return name;
  }
  return '';
}

export function existingConnectorLayer(lower, upper) {
  for (const [name, meta] of S.layerMeta) {
    const pair = connectorPair(meta, S.layerMeta);
    if (layerSemantic(meta) === 'via' && pair?.[0] === lower && pair?.[1] === upper) return name;
  }
  const lowerLayer = existingMetalLayer(lower);
  const upperLayer = existingMetalLayer(upper);
  if (!lowerLayer || !upperLayer) return '';
  const inferred = inferredConnectorName(lowerLayer, upperLayer, lower, upper);
  return S.layerMeta.has(inferred) ? inferred : '';
}

export function connectorSpan(layerName, metaMap = S.layerMeta) {
  const normalized = normalizedLayerName(layerName);
  const meta = metaMap.get(normalized) || {};
  const ownHeight = layerVisualHeight(normalized, metaMap);
  if (meta.zBottomUm != null && meta.zTopUm != null && Number(meta.zTopUm) > Number(meta.zBottomUm)) {
    return { bottom: layerBaseY(normalized, metaMap), top: layerBaseY(normalized, metaMap) + ownHeight };
  }
  let bottom = layerBaseY(normalized, metaMap);
  let top = bottom + ownHeight;
  if (meta.kind === 'contact') {
    const lower = firstExistingLayer(meta.lowerLayers || ['DIFF', 'OD', 'ACTIVE', 'AA', 'POLY1', 'POLY', 'PO', 'GT'], metaMap);
    const upper = meta.upperLayer && metaMap.has(normalizedLayerName(meta.upperLayer))
      ? normalizedLayerName(meta.upperLayer)
      : existingMetalLayer(1, metaMap);
    if (lower) bottom = layerBaseY(lower, metaMap) + layerVisualHeight(lower, metaMap) * 0.96;
    if (upper) top = layerBaseY(upper, metaMap) + layerVisualHeight(upper, metaMap) * 0.04;
  } else if (meta.kind === 'via') {
    if (meta.lowerLayer && metaMap.has(meta.lowerLayer)) {
      bottom = layerBaseY(meta.lowerLayer, metaMap) + layerVisualHeight(meta.lowerLayer, metaMap) * 0.96;
    }
    if (meta.upperLayer && metaMap.has(meta.upperLayer)) {
      top = layerBaseY(meta.upperLayer, metaMap) + layerVisualHeight(meta.upperLayer, metaMap) * 0.04;
    }
  }
  const minimum = Math.min(bottom, top);
  return { bottom: minimum, top: Math.max(minimum + ownHeight * 0.7, Math.max(bottom, top)) };
}

export function isTextShape(shape) {
  return excludedShape(shape, S.layerMeta.get(normalizedLayerName(shape.layer)) || {});
}

export function setAllLayersVisible(visible) {
  if (!S.currentData) return;
  for (const layer of S.currentData.layers) app.updateLayerVisibility(layer.name, visible && layer.stackSource !== 'unresolved' && !isAuxiliaryLayer(layer));
  app.updateLayerPanel();
}

export function displayLayerName(layer) {
  return normalizedLayerName(layer?.name); // everywhere the name the layout uses
}

export function layerCountText(layer) {
  const shapes = Number(layer.shapeCount || 0);
  const connectors = Number(layer.connectorCount || 0);
  const count = connectors ? `${shapes}+${connectors}` : String(shapes);
  return `${layer.kind === 'contact' ? 'via' : (layer.kind || 'layer')} ${count}${layer.inferred ? ' inferred' : ''}`;
}

// Height rank of a metal layer in the stack: 0 = lowest metal, 1 = top metal; undefined for vias,
// contacts and auxiliary layers. Memoised per layer-metadata map (used by the ghost and depth shading).
let heightRanks = null;
export function layerHeightRank(layerName) {
  if (!heightRanks || heightRanks.meta !== S.layerMeta) {
    const metals = [...S.layerMeta.values()].filter((entry) => !isAuxiliaryLayer(entry) && !layerIsConnector(entry.name) && Number(entry.base) >= 0)
      .sort((first, second) => Number(first.base) - Number(second.base));
    heightRanks = { meta: S.layerMeta, rank: new Map(metals.map((entry, index) => [entry.name, metals.length > 1 ? index / (metals.length - 1) : 1])) };
  }
  return heightRanks.rank.get(normalizedLayerName(layerName || ''));
}
