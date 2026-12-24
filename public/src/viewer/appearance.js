// Theme, palette and render style actions.
import * as THREE from '../../vendor/three.module.min.js';
import { S, app } from './state.js';
import { paletteSelect, themeSelect } from './dom.js';
import { RENDER_STYLES, STYLE_SETTINGS_KEY, currentTheme, persistPaletteName, selectedPaletteName, styleSpec } from './theme.js';
import { renderer } from './renderer.js';
import { ambientLight, defaultSelectionNetColor, defaultSelectionPathColor, headLight, hemiLight, keyLight, rimLight, selectionNetColor, selectionPathColor, surfaceTintColor } from './scene-graph.js';
import { rebuildLayerMeta } from './layers.js';
import { updateAllColors } from './colors.js';
import { requestRender } from './render-loop.js';
import { updateWireframeVisibility } from './scene-build.js';
import { rebuildPinMarkers } from './pins.js';
import { updateLayerPanel } from './panels/layers.js';

export function applyRenderStyle(name, persist = true) {
  S.renderStyle = Object.hasOwn(RENDER_STYLES, name) ? name : 'metal';
  const spec = styleSpec();
  for (const button of document.querySelectorAll('button[data-render-style]')) {
    button.setAttribute('aria-pressed', String(button.dataset.renderStyle === S.renderStyle));
  }
  if (paletteSelect) {
    paletteSelect.disabled = Boolean(spec.palette);
    paletteSelect.title = spec.palette ? 'Studio style uses its own colours; switch to Metal to choose a palette' : 'Change routing fill colors without changing the UI theme or fast-mode outlines';
  }
  headLight.intensity = spec.head; hemiLight.intensity = spec.hemi; ambientLight.intensity = spec.ambient;
  keyLight.intensity = spec.key; rimLight.intensity = spec.rim; rimLight.visible = spec.rim > 0;
  renderer.toneMappingExposure = spec.exposure;
  const toneMapping = spec.toneMapping === 'none' ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
  const toneChanged = renderer.toneMapping !== toneMapping;
  renderer.toneMapping = toneMapping;
  surfaceTintColor.set(spec.tint);
  // Highlight colours must contrast with the style's dominant layer colour (Studio's top metal is yellow).
  selectionPathColor.copy(spec.pathColor ? new THREE.Color(spec.pathColor) : defaultSelectionPathColor);
  selectionNetColor.copy(spec.netColor ? new THREE.Color(spec.netColor) : defaultSelectionNetColor);
  for (const material of S.surfaceMaterials) {
    material.color.copy(surfaceTintColor);
    material.roughness = material.userData.metal ? spec.roughnessMetal : spec.roughnessOther;
    material.metalness = material.userData.metal ? spec.metalnessMetal : spec.metalnessOther;
    if (toneChanged) material.needsUpdate = true;
  }
  // Per-layer tint (depth shading when that view option is on; options/depth-shading.js).
  for (const batch of [...S.surfaceBatches, ...S.polygonBatches, ...S.connectorBatches]) {
    const material = batch.mesh?.material;
    if (material && S.surfaceMaterials.has(material)) app.layerDepthTint(batch.layer, material.color);
  }
  requestRender();
  document.body.dataset.vl3dStyle = S.renderStyle;
  if (persist) {
    try { localStorage.setItem(STYLE_SETTINGS_KEY, S.renderStyle); } catch {}
    const url = new URL(window.location.href);
    url.searchParams.set('style', S.renderStyle);
    window.history.replaceState(null, '', url);
  }
  S.extensionHooks.viewChanged(); // extension-host hook: render style changed
  if (!S.currentData) { requestRender(); return; }
  rebuildLayerMeta();
  updateLayerPanel();
  S.forceFullColorRefresh = true;
  updateAllColors();
  updateWireframeVisibility();
  rebuildPinMarkers();
  requestRender();
}

export function applyTheme() {
  S.overlayDirty = true;
  // Outline brightness is a uniform on every outline material (it used to be refreshed only by the
  // next wireframe/edge-detail change, so instanced outlines kept the previous theme's multiplier).
  for (const edgeObject of S.edgeObjects) {
    if (edgeObject.material?.uniforms?.multiplier) edgeObject.material.uniforms.multiplier.value = currentTheme().edgeMultiplier;
  }
  const light = themeSelect?.value === 'light';
  document.body.classList.toggle('light-theme', light);
  renderer.setClearColor(currentTheme().background, 1);
}

export function applyPaletteSelection() {
  const name = selectedPaletteName();
  if (paletteSelect) paletteSelect.value = name;
  persistPaletteName(name);
  if (!S.currentData) return;
  rebuildLayerMeta();
  updateLayerPanel();
  S.forceFullColorRefresh = true;
  updateAllColors();
}
