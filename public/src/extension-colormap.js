// Colour maps and scalar normalisation for the extension API (no DOM, no three.js; unit-tested in Node).
// Stops are sRGB hex values sampled from the published maps (matplotlib viridis/inferno, Google
// Turbo, Moreland cool-warm); linear interpolation between stops in sRGB is visually indistinguishable
// from the 256-entry originals at legend and heat-map scale.

export const COLORMAPS = Object.freeze({
  viridis: Object.freeze(['#440154', '#482878', '#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725']),
  inferno: Object.freeze(['#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60', '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4']),
  turbo: Object.freeze(['#30123b', '#4145ab', '#4675ed', '#39a2fc', '#1bcfd4', '#24eca6', '#61fc6c', '#a4fc3b', '#d1e834', '#f3c63a', '#fe9b2d', '#f36315', '#d93806', '#b11901', '#7a0402']),
  coolwarm: Object.freeze(['#3b4cc0', '#6788ee', '#9abbff', '#c9d7f0', '#edd1c2', '#f7a889', '#e26952', '#b40426']),
});

export const DEFAULT_COLORMAP = 'viridis';
export const LUT_SIZE = 256;

function parseHex(value) {
  const text = String(value || '').trim().replace(/^#/, '');
  const hex = text.length === 3 ? text.split('').map((digit) => digit + digit).join('') : text;
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) throw new TypeError(`Invalid colour stop: ${value}`);
  return [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
}

// Accepts a map name, an array of colours (evenly spaced) or an array of [t, colour] pairs.
export function resolveStops(nameOrStops = DEFAULT_COLORMAP) {
  if (typeof nameOrStops === 'string') {
    const stops = COLORMAPS[nameOrStops.trim().toLowerCase()];
    if (!stops) throw new RangeError(`Unknown colormap: ${nameOrStops}`);
    return resolveStops(stops);
  }
  if (!Array.isArray(nameOrStops) || nameOrStops.length < 2) throw new TypeError('A colormap needs at least two stops');
  const explicit = nameOrStops.every((stop) => Array.isArray(stop) && stop.length === 2);
  const stops = nameOrStops.map((stop, index) => {
    const t = explicit ? Number(stop[0]) : index / (nameOrStops.length - 1);
    const colour = explicit ? stop[1] : stop;
    if (!Number.isFinite(t)) throw new TypeError('Colormap stop positions must be numbers');
    return { t: Math.min(1, Math.max(0, t)), rgb: Array.isArray(colour) ? colour.map(Number) : parseHex(colour) };
  });
  stops.sort((first, second) => first.t - second.t);
  return stops;
}

// sRGB components in 0..1 for t in 0..1 (clamped; NaN maps to 0).
export function sampleStops(stops, t, target = [0, 0, 0]) {
  const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  let upper = 1;
  while (upper < stops.length - 1 && stops[upper].t < clamped) upper += 1;
  const a = stops[upper - 1];
  const b = stops[upper];
  const span = b.t - a.t;
  const k = span > 0 ? Math.min(1, Math.max(0, (clamped - a.t) / span)) : 0;
  target[0] = a.rgb[0] + (b.rgb[0] - a.rgb[0]) * k;
  target[1] = a.rgb[1] + (b.rgb[1] - a.rgb[1]) * k;
  target[2] = a.rgb[2] + (b.rgb[2] - a.rgb[2]) * k;
  return target;
}

// LUT_SIZE x RGBA bytes (sRGB), the layout of a 256x1 DataTexture.
export function colormapBytes(stops, size = LUT_SIZE) {
  const bytes = new Uint8Array(size * 4);
  const rgb = [0, 0, 0];
  for (let index = 0; index < size; index += 1) {
    sampleStops(stops, size === 1 ? 0 : index / (size - 1), rgb);
    bytes[index * 4] = Math.round(rgb[0] * 255);
    bytes[index * 4 + 1] = Math.round(rgb[1] * 255);
    bytes[index * 4 + 2] = Math.round(rgb[2] * 255);
    bytes[index * 4 + 3] = 255;
  }
  return bytes;
}

function cssHex(rgb) {
  return `#${rgb.map((value) => Math.round(Math.min(1, Math.max(0, value)) * 255).toString(16).padStart(2, '0')).join('')}`;
}

export function colormapCss(stops, direction = 'to right') {
  return `linear-gradient(${direction}, ${stops.map((stop) => `${cssHex(stop.rgb)} ${(stop.t * 100).toFixed(1)}%`).join(', ')})`;
}

// Range of finite values (positive only for log scales), overridden by explicit min/max.
export function scalarRange(values, options = {}) {
  const log = options.log === true;
  let minimum = Infinity;
  let maximum = -Infinity;
  const length = values?.length || 0;
  for (let index = 0; index < length; index += 1) {
    const value = Number(values[index]);
    if (!Number.isFinite(value) || (log && value <= 0)) continue;
    if (value < minimum) minimum = value;
    if (value > maximum) maximum = value;
  }
  const explicitMin = options.min != null && Number.isFinite(Number(options.min)) ? Number(options.min) : null;
  const explicitMax = options.max != null && Number.isFinite(Number(options.max)) ? Number(options.max) : null;
  let min = explicitMin ?? (Number.isFinite(minimum) ? minimum : (log ? 1 : 0));
  let max = explicitMax ?? (Number.isFinite(maximum) ? maximum : min + 1);
  if (log && min <= 0) min = Number.isFinite(minimum) ? minimum : Number.MIN_VALUE;
  if (log && max <= 0) max = min * 10;
  if (max < min) [min, max] = [max, min];
  return { min, max, log };
}

// Normalised position 0..1 of `value` inside `range`; NaN for values that cannot be placed.
export function scalarToUnit(value, range) {
  const number = Number(value);
  if (!Number.isFinite(number)) return Number.NaN;
  if (range.log) {
    if (number <= 0) return Number.NaN;
    const low = Math.log10(range.min);
    const high = Math.log10(range.max);
    return high > low ? Math.min(1, Math.max(0, (Math.log10(number) - low) / (high - low))) : 0.5;
  }
  return range.max > range.min ? Math.min(1, Math.max(0, (number - range.min) / (range.max - range.min))) : 0.5;
}

// Where a colour bar is labelled: always its two ends, and between them round values at their true place
// (decades on a log scale, else 2 or 5 times one; the middle on a linear scale). [{ value, share: 0..1 }].
const TICK_GAP = 0.24; // least distance between two labels, as a share of the bar
export function legendTicks(range) {
  const ends = [{ value: range.min, share: 0 }, { value: range.max, share: 1 }];
  if (!(range.max > range.min)) return ends.slice(0, 1);
  if (!range.log) return [ends[0], { value: (range.min + range.max) / 2, share: 0.5 }, ends[1]];
  const decades = Math.log10(range.max) - Math.log10(range.min);
  const between = (mantissas) => {
    const found = [];
    for (let exponent = Math.floor(Math.log10(range.min)); exponent <= Math.ceil(Math.log10(range.max)); exponent += 1) {
      for (const mantissa of mantissas) {
        const value = Number(`${mantissa}e${exponent}`);
        const share = value > 0 ? scalarToUnit(value, range) : 0;
        if (share >= TICK_GAP && share <= 1 - TICK_GAP) found.push({ value, share });
      }
    }
    return found;
  };
  let inner = between([1]);
  if (!inner.length) inner = between([2, 5]).sort((first, second) => Math.abs(first.share - 0.5) - Math.abs(second.share - 0.5)).slice(0, 1);
  const step = Math.max(1, Math.ceil(TICK_GAP * decades - 1e-9)); // too many decades: every second, third … one
  const first = Math.floor(((inner.length - 1) % step) / 2);
  return [ends[0], ...inner.filter((_, index) => index % step === first), ends[1]];
}

export function formatScalar(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '—';
  if (number === 0) return '0';
  const magnitude = Math.abs(number);
  if (magnitude >= 1e4 || magnitude < 1e-2) return number.toExponential(2).replace(/\.?0+e/, 'e');
  return String(Number(number.toPrecision(3)));
}
