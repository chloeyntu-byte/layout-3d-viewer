// Layer panel and highlight options.
import { S } from '../state.js';
import { byId, highlightSelect, layerList, routingToggle } from '../dom.js';
import { fmt } from '../util.js';
import { displayLayerName, isAuxiliaryLayer, layerCountText, layerStackValue, masterIdentity, normalizedLayerName } from '../layers.js';
import { updateLayerVisibility } from '../scene-build.js';

export function updateLayerPanel() {
  if (!layerList || !S.currentData) return;
  layerList.textContent = '';
  const filter = byId('layerFilter')?.value || 'conductive';
  const layers = [...S.currentData.layers].filter((layer) => filter !== 'shown' || (S.layerVisibility.get(layer.name) !== false && routingToggle?.checked !== false))
    .sort((first, second) => (filter === 'conductive' ? Number(isAuxiliaryLayer(first)) - Number(isAuxiliaryLayer(second)) : 0)
      || layerStackValue(second) - layerStackValue(first));
  for (const layer of layers) {
    const row = document.createElement('label');
    row.className = 'layer-row';
    row.dataset.layer = layer.name;
    const layerStack = S.layerMeta.get(normalizedLayerName(layer.name));
    if (layerStack) {
      row.dataset.bottom = String(layerStack.base);
      row.dataset.thickness = String(layerStack.thickness);
      row.dataset.top = String(layerStack.base + layerStack.thickness);
      row.title = `${layer.name} · z ${fmt(layerStack.base)}–${fmt(layerStack.base + layerStack.thickness)} um`;
    }
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = S.layerVisibility.get(layer.name) !== false;
    input.addEventListener('change', () => updateLayerVisibility(layer.name, input.checked));
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = layerStack?.fillColor || layer.color;
    const name = document.createElement('span');
    name.className = 'layer-name';
    name.textContent = displayLayerName(layer);
    name.title = layer.name;
    const count = document.createElement('span');
    count.className = 'layer-count';
    count.textContent = layerCountText(layer);
    row.append(input, swatch, name, count);
    layerList.append(row);
  }
}

export function updateHighlightOptions() {
  if (!highlightSelect || !S.currentData) return;
  const counts = new Map();
  for (const instance of S.currentData.instances || []) {
    const key = masterIdentity(instance.master);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  highlightSelect.textContent = '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = 'All master cells';
  highlightSelect.append(all);
  for (const [key, count] of [...counts].sort((first, second) => second[1] - first[1] || first[0].localeCompare(second[0]))) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = `${key} (${count})`;
    highlightSelect.append(option);
  }
  S.highlightedMasterKey = '';
  S.highlightedMasterPaths = new Set();
  highlightSelect.value = '';
}
