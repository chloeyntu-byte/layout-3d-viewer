// Small pure helpers: numbers, errors, HTML escaping, bounds.
import { pickInfo } from './dom.js';

export function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

export function errorDetails(value, fallback = 'Operation failed') {
  const nested = value?.error && typeof value.error === 'object' ? value.error : null;
  const message = String(
    nested?.message
      || (typeof value?.error === 'string' ? value.error : '')
      || value?.message
      || (typeof value === 'string' ? value : '')
      || fallback,
  );
  const explicitCode = nested?.code || value?.code || value?.errorCode || value?.error_code || '';
  const embeddedCode = message.match(/\b(?:VL3D-)?E[0-9]{3,5}\b/i)?.[0] || '';
  const rawCode = String(explicitCode || embeddedCode).trim().toUpperCase();
  const code = /^E[0-9]{3,5}$/.test(rawCode) ? `VL3D-${rawCode}` : rawCode;
  return { message, code: /^VL3D-E[0-9]{3,5}$/.test(code) ? code : '' };
}

export function responseError(payload, fallback) {
  const details = errorDetails(payload, fallback);
  const error = new Error(details.message);
  error.code = details.code || 'VL3D-E9003';
  error.details = payload?.error?.details || payload?.details || {};
  return error;
}

export function codedError(code, message, cause = null) {
  const error = new Error(message);
  error.code = /^VL3D-E/.test(code) ? code : `VL3D-${code}`;
  if (cause) error.cause = cause;
  return error;
}

export function renderErrorMessage(element, value, suffix = '') {
  if (!element) return;
  const details = errorDetails(value);
  element.replaceChildren(document.createTextNode(`${details.message}${suffix}`));
  if (!details.code) return;
  const link = document.createElement('a');
  link.className = 'error-help-link';
  link.href = `/public/errors.html#${encodeURIComponent(details.code)}`;
  link.textContent = `${details.code} help`;
  link.target = '_blank';
  link.rel = 'noopener';
  element.append(document.createTextNode(' '), link);
}

export function fmt(value) {
  if (!Number.isFinite(Number(value))) return '0';
  const number = Number(value);
  if (Math.abs(number) >= 100) return number.toFixed(1);
  if (Math.abs(number) >= 10) return number.toFixed(2);
  return number.toFixed(3);
}

export function niceStep(target) {
  const safe = Math.max(0.001, Math.abs(target));
  const base = 10 ** Math.floor(Math.log10(safe));
  const normalized = safe / base;
  const multiple = normalized < 1.5 ? 1 : (normalized < 3 ? 2 : (normalized < 7 ? 5 : 10));
  return base * multiple;
}

export function boxSize(bbox) {
  return {
    x: Math.max(0.001, bbox.max[0] - bbox.min[0]),
    y: Math.max(0.001, bbox.max[1] - bbox.min[1]),
  };
}

export function boxCenter(bbox) {
  return {
    x: (bbox.min[0] + bbox.max[0]) / 2,
    y: (bbox.min[1] + bbox.max[1]) / 2,
  };
}

export function computeBounds(data) {
  const bbox = data.bbox || { min: [0, 0], max: [1, 1] };
  const sizeX = Math.max(1, bbox.max[0] - bbox.min[0]);
  const sizeY = Math.max(1, bbox.max[1] - bbox.min[1]);
  return {
    minX: bbox.min[0],
    minY: bbox.min[1],
    maxX: bbox.max[0],
    maxY: bbox.max[1],
    sizeX,
    sizeY,
    centerX: (bbox.min[0] + bbox.max[0]) / 2,
    centerY: (bbox.min[1] + bbox.max[1]) / 2,
    radius: Math.max(sizeX, sizeY, 2),
  };
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

export async function copyText(text) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); pickInfo.textContent = `Copied ${text}`; } catch { pickInfo.textContent = text; }
}

export const round = (value) => Math.round(Number(value) * 1e4) / 1e4;
