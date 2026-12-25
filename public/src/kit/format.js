// Numbers with units for tables and panels. Every formatter returns { num, unit } so a cell can right-align
// the number in tabular figures and keep the unit in its own narrow column; text() joins them.
const DIGITS = 4;
const MISSING = Object.freeze({ num: '—', unit: '', missing: true });

export function significant(value, digits = DIGITS) {
  if (value === 0) return '0';
  const magnitude = Math.abs(value);
  if (magnitude >= 1e5 || magnitude < 1e-3) return value.toExponential(digits - 1);
  if (magnitude >= 10 ** digits) return value.toFixed(0); // 12345 stays 12345, never 1.235e+4
  return value.toPrecision(digits);
}

// steps: [smallest value shown in this unit, scale, unit], largest first.
function ladder(value, steps, digits) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return MISSING;
  if (value === 0) return { num: '0', unit: (steps.find((step) => step[1] === 1) || steps[0])[2] };
  const magnitude = Math.abs(value);
  const [, scale, unit] = steps.find(([limit]) => magnitude >= limit) || steps.at(-1);
  return { num: significant(value / scale, digits), unit };
}

const CAP = [[1e3, 1e3, 'pF'], [1, 1, 'fF'], [0, 1e-3, 'aF']];
const OHM = [[1e6, 1e6, 'MΩ'], [1e3, 1e3, 'kΩ'], [1, 1, 'Ω'], [0, 1e-3, 'mΩ']];
const UM = [[1e3, 1e3, 'mm'], [1, 1, 'µm'], [0, 1e-3, 'nm']];
const PREFIXES = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f'], [1e-18, 'a']];

/** Capacitance given in fF. */
export const cap = (value, digits) => ladder(value, CAP, digits);
/** Resistance given in ohm. */
export const ohm = (value, digits) => ladder(value, OHM, digits);
/** Length given in µm. */
export const um = (value, digits) => ladder(value, UM, digits);
/** Any SI base unit with a metric prefix: si(1.2e-3, 'A') -> 1.200 mA. */
export const si = (value, unit = '', digits) => ladder(value, PREFIXES.map(([scale, prefix], index) => [index === PREFIXES.length - 1 ? 0 : scale, scale, prefix + unit]), digits);
export const amp = (value, digits) => si(value, 'A', digits);
export const volt = (value, digits) => si(value, 'V', digits);
export const hertz = (value, digits) => si(value, 'Hz', digits);
/** Share 0..1 as a percentage. */
export const percent = (value) => (typeof value === 'number' && Number.isFinite(value) ? { num: (100 * value).toFixed(Math.abs(value) >= 0.1 ? 1 : 2), unit: '%' } : MISSING);
export const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? { num: Math.round(value).toLocaleString('en-US'), unit: '' } : MISSING);
export const number = (value, digits) => (typeof value === 'number' && Number.isFinite(value) ? { num: significant(value, digits), unit: '' } : MISSING);

export const text = (formatted) => (formatted.missing ? '—' : formatted.unit === '%' ? `${formatted.num}%` : formatted.unit ? `${formatted.num} ${formatted.unit}` : formatted.num);

const BY_KIND = { cap, ohm, um, amp, volt, hertz, percent, count, number };
export const NUMERIC_KINDS = new Set([...Object.keys(BY_KIND), 'si']);
/** Formatter of a table column ({ kind, unit?, digits? }), or null for text-like kinds. */
export function formatterFor(column) {
  if (column.kind === 'si') return (value) => si(value, column.unit || '', column.digits);
  const formatter = BY_KIND[column.kind];
  if (!formatter) return null;
  return column.unit && column.kind === 'number' ? (value) => { const result = formatter(value, column.digits); return result.missing ? result : { ...result, unit: column.unit }; }
    : (value) => formatter(value, column.digits);
}
