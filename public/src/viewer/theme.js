// Layer palettes, render styles and themes (data and lookups only).
import { S } from './state.js';
import { paletteSelect, params, themeSelect } from './dom.js';

export const LAYER_COLORS = {
  DIFF: '#4cc9a7',
  OD: '#4cc9a7',
  ACTIVE: '#4cc9a7',
  POLY1: '#f97316',
  POLY: '#f97316',
  CONT: '#f8f0d8',
  CO: '#f8f0d8',
  METAL1: '#4dabf7',
  METAL2: '#51cf66',
  METAL3: '#ffd43b',
  METAL4: '#f06595',
  METAL5: '#b197fc',
  METAL6: '#38d9a9',
  VIA12: '#ffd166',
  VIA23: '#80ed99',
  VIA34: '#56cfe1',
  VIA45: '#c77dff',
  VIA56: '#ff8fab',
};

const DEFAULT_PALETTE = 'classic';
const PALETTE_SETTINGS_KEY = 'vl3d.palette.v2';
const LAYER_PALETTES = {
  studio: {
    METAL9: '#f5c518', METAL8: '#e3a23f', METAL7: '#c98b4a',
    METAL6: '#7f9fbd', METAL5: '#7091ad', METAL4: '#62819c', METAL3: '#58738b', METAL2: '#50677b', METAL1: '#495c6c',
    VIA12: '#9aa6ae', VIA23: '#9aa6ae', VIA34: '#9aa6ae', VIA45: '#9aa6ae', VIA56: '#9aa6ae',
    VIA67: '#a9b2b8', VIA78: '#c3b08c', VIA89: '#d9b25a',
    CONT: '#8d979d', CO: '#8d979d', POLY: '#d9775c', POLY1: '#d9775c', ACTIVE: '#5aa58f', DIFF: '#5aa58f', OD: '#5aa58f',
    PAD: '#b9874a', VPAD: '#c99a55', MIM_TOP: '#f1e2b0', MIM_BOT: '#d6be86',
    NWELL: '#33423d', DNWELL: '#2d3a36', NIMP: '#3a4741', PIMP: '#3f4b44', SALBLK: '#4a4f45',
  },
  classic: {
    DIFF: '#4cc9a7', ACTIVE: '#4cc9a7', OD: '#4cc9a7',
    POLY: '#f97316', POLY1: '#f97316', CONT: '#f8f0d8', CO: '#f8f0d8',
    METAL1: '#4dabf7', METAL2: '#51cf66', METAL3: '#ffd43b',
    METAL4: '#f06595', METAL5: '#b197fc', METAL6: '#38d9a9',
    VIA12: '#ffd166', VIA23: '#80ed99', VIA34: '#56cfe1',
    VIA45: '#c77dff', VIA56: '#ff8fab',
  },
  cyberpunk: {
    DIFF: '#00b8d9', ACTIVE: '#00b8d9', OD: '#00b8d9',
    POLY: '#ff3d81', POLY1: '#ff3d81', CONT: '#f5e6b8', CO: '#f5e6b8',
    METAL1: '#247bff', METAL2: '#00f5d4', METAL3: '#ffe66d',
    METAL4: '#ff3cac', METAL5: '#9d4edd', METAL6: '#00e5ff',
    VIA12: '#59d8ff', VIA23: '#4dffd2', VIA34: '#fff19a',
    VIA45: '#e879f9', VIA56: '#7df9ff',
  },
  aurora: {
    DIFF: '#2dd4bf', ACTIVE: '#2dd4bf', OD: '#2dd4bf',
    POLY: '#fb7185', POLY1: '#fb7185', CONT: '#ecfccb', CO: '#ecfccb',
    METAL1: '#22c55e', METAL2: '#84cc16', METAL3: '#facc15',
    METAL4: '#fb923c', METAL5: '#f472b6', METAL6: '#b8ff3d',
    VIA12: '#5eead4', VIA23: '#bef264', VIA34: '#fde047',
    VIA45: '#fdba74', VIA56: '#f9a8d4',
  },
  plasma: {
    DIFF: '#7c3aed', ACTIVE: '#7c3aed', OD: '#7c3aed',
    POLY: '#ff006e', POLY1: '#ff006e', CONT: '#ffe4f3', CO: '#ffe4f3',
    METAL1: '#5b21b6', METAL2: '#7c3aed', METAL3: '#a855f7',
    METAL4: '#e11d48', METAL5: '#ff2f92', METAL6: '#ff4fd8',
    VIA12: '#8b5cf6', VIA23: '#c084fc', VIA34: '#f0abfc',
    VIA45: '#fb7185', VIA56: '#ff8ad8',
  },
  titanium: {
    DIFF: '#38bdf8', ACTIVE: '#38bdf8', OD: '#38bdf8',
    POLY: '#f97316', POLY1: '#f97316', CONT: '#e2e8f0', CO: '#e2e8f0',
    METAL1: '#64748b', METAL2: '#0ea5e9', METAL3: '#94a3b8',
    METAL4: '#f97316', METAL5: '#cbd5e1', METAL6: '#ffb020',
    VIA12: '#7dd3fc', VIA23: '#bae6fd', VIA34: '#cbd5e1',
    VIA45: '#fdba74', VIA56: '#fde68a',
  },
};

// Render styles. "metal" is the original look; "studio" is a flat, bright look modelled on the
// Flux cover: one luminous top metal, muted lower layers, faint edges. Both use the same meshes,
// so switching only touches material uniforms, light intensities and colours (no rebuild, no extra passes).
export const RENDER_STYLES = {
  metal: {
    label: 'Metal', palette: '', roughnessMetal: 0.46, roughnessOther: 0.66, metalnessMetal: 0.2, metalnessOther: 0.03,
    head: 0.66, hemi: 1.4, ambient: 0.14, key: 2.0, rim: 0.7, exposure: 1.04,
    edgeOpacity: 0.72, pinBeacon: '#ff4fa3', moduleFrame: '#5eead4', tint: 0x474d4b, pathColor: null, netColor: null,
  },
  studio: {
    label: 'Studio', palette: 'studio', roughnessMetal: 0.86, roughnessOther: 0.92, metalnessMetal: 0.0, metalnessOther: 0.0,
    head: 0.45, hemi: 1.05, ambient: 0.25, key: 0.75, rim: 0.0, exposure: 1.0, toneMapping: 'none',
    edgeOpacity: 0.26, pinBeacon: '#ff3d8b', moduleFrame: '#2ee6c8', tint: 0xffffff, pathColor: '#2ee6c8', netColor: '#3fd0ff',
  },
};
export const STYLE_SETTINGS_KEY = 'vl3d.style.v1';

const THEMES = {
  dark: {
    background: 0x0C0F0D,
    gridMajor: 0x5F6963,
    gridMinor: 0x26302B,
    frame: 0xEC5AA5,
    text: '#D8E0DA',
    muted: '#8C978F',
    edgeMultiplier: 1.44,
    axisX: '#b77d76',
    axisY: '#748fa6',
    axisZ: '#77a08c',
  },
  light: {
    background: 0xf6f4ee,
    gridMajor: 0x8f897d,
    gridMinor: 0xd6d0c5,
    frame: 0xC23A83,
    text: '#20221e',
    muted: '#5f655b',
    edgeMultiplier: 0.62,
    axisX: '#8d5752',
    axisY: '#55738c',
    axisZ: '#567b69',
  },
};

export function styleSpec() {
  return RENDER_STYLES[S.renderStyle] || RENDER_STYLES.metal;
}

export function selectedPaletteName() {
  if (styleSpec().palette) return styleSpec().palette;
  const requested = paletteSelect?.value || DEFAULT_PALETTE;
  return Object.hasOwn(LAYER_PALETTES, requested) ? requested : DEFAULT_PALETTE;
}

export function currentPalette() {
  return LAYER_PALETTES[selectedPaletteName()];
}

export function currentTheme() {
  return THEMES[themeSelect?.value === 'light' ? 'light' : 'dark'];
}

function rememberedPaletteName() {
  try {
    const saved = localStorage.getItem(PALETTE_SETTINGS_KEY) || '';
    return Object.hasOwn(LAYER_PALETTES, saved) ? saved : '';
  } catch {
    return '';
  }
}

export function initialPaletteName() {
  const requested = params.get('palette') || rememberedPaletteName() || DEFAULT_PALETTE;
  return Object.hasOwn(LAYER_PALETTES, requested) ? requested : DEFAULT_PALETTE;
}

export function persistPaletteName(name) {
  try {
    localStorage.setItem(PALETTE_SETTINGS_KEY, name);
  } catch {}
  const url = new URL(window.location.href);
  url.searchParams.set('palette', name);
  window.history.replaceState(null, '', url);
}
