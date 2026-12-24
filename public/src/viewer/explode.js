// Exploded layer view.
import * as THREE from '../../vendor/three.module.min.js';
import { estimateTextWidth } from '../label-layout.js';
import { S } from './state.js';
import { byId } from './dom.js';
import { clamp, fmt, prefersReducedMotion } from './util.js';
import { camera } from './scene-graph.js';
import { displayLayerName, isAuxiliaryLayer, layerBaseY, layerIsConnector, layerThickness, layerVisualHeight, stackHeight, worldX, worldZ } from './layers.js';
import { controls } from './controls.js';
import { requestRender } from './render-loop.js';
import { commitLayerTransforms, scheduleLayerTransformPreview } from './scene-build.js';
import { projectToViewport } from './screen-overlays.js';

// Explode: extra height between stacked layers (in units of the average layer pitch), on top of the
// Z scale. Layer transforms only; vias stretch between their metals.
S.explodeState = { amount: 0, animation: null };
export function layerExplodeOffset(meta) {
  if (!S.explodeState.amount || !meta || Number(meta.base) < 0) return 0;
  if (!S.explodeOrder) {
    const layers = [...S.layerMeta.values()].filter((entry) => Number(entry.base) >= 0 && !isAuxiliaryLayer(entry) && !layerIsConnector(entry.name))
      .sort((first, second) => Number(first.base) - Number(second.base));
    const top = layers.reduce((maximum, entry) => Math.max(maximum, Number(entry.base) + layerThickness(entry)), 0);
    const pitch = layers.length ? top / layers.length : 1;
    S.explodeOrder = { pitch, index: new Map() };
    let rank = 0;
    let previousBase = -Infinity;
    for (const entry of layers) {
      if (Number(entry.base) > previousBase + 1e-9) { rank += 1; previousBase = Number(entry.base); }
      S.explodeOrder.index.set(entry.name, rank);
    }
  }
  let rank = S.explodeOrder.index.get(meta.name);
  if (rank === undefined) {
    // A via / contact sits between metals: half a step above the metal below it.
    let below = 0;
    for (const [name, value] of S.explodeOrder.index) if (Number(S.layerMeta.get(name)?.base) <= Number(meta.base) + 1e-9) below = Math.max(below, value);
    rank = below + 0.5;
    S.explodeOrder.index.set(meta.name, rank);
  }
  return rank * S.explodeOrder.pitch * S.explodeState.amount;
}

export function updateExplodeControl() {
  const input = byId('explodeScale');
  if (input && Number(input.value) !== S.explodeState.amount) input.value = String(S.explodeState.amount);
  const value = byId('explodeValue');
  if (value) value.textContent = S.explodeState.amount ? `${S.explodeState.amount.toFixed(1)}×` : 'Off';
  byId('explodeBtn')?.setAttribute('aria-pressed', String(S.explodeState.amount > 0));
}

export function setExplode(amount, commit = true) {
  S.explodeState.amount = clamp(Number(amount) || 0, 0, 4);
  S.explodeOrder = null;
  S.stackHeightMemo = { layers: null, meta: null, z: NaN, value: 1 };
  updateExplodeControl();
  S.screenOverlayDirty = true;
  if (!S.currentData) return;
  if (commit) commitLayerTransforms();
  else scheduleLayerTransformPreview();
}

// One-shot animation (≤ 0.6 s, none with reduced motion), then a normal commit.
export function toggleExplode() {
  if (!S.currentData) return;
  const from = S.explodeState.amount;
  const to = from > 0 ? 0 : 1.6;
  if (S.explodeState.animation) cancelAnimationFrame(S.explodeState.animation);
  if (prefersReducedMotion()) {
    const relative = controls.target.y / Math.max(1e-9, stackHeight());
    setExplode(to, true);
    const delta = relative * stackHeight() - controls.target.y;
    controls.target.y += delta; camera.position.y += delta; controls.update(); requestRender();
    return;
  }
  const startedAt = performance.now();
  // Keep the framing: the orbit target (and camera) rise with the stack.
  const relativeTarget = controls.target.y / Math.max(1e-9, stackHeight());
  const follow = () => {
    const delta = relativeTarget * stackHeight() - controls.target.y;
    controls.target.y += delta;
    camera.position.y += delta;
    controls.update();
  };
  const step = () => {
    const t = Math.min(1, (performance.now() - startedAt) / 600);
    const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    S.explodeState.animation = t < 1 ? requestAnimationFrame(step) : null;
    setExplode(from + (to - from) * eased, t >= 1);
    follow();
  };
  S.explodeState.animation = requestAnimationFrame(step);
}

// Layer side labels (name + height span) at the left edge of the layout while exploded.
export function layerSideLabelCandidates() {
  if (!S.explodeState.amount || !S.currentData || !S.currentBounds) return [];
  const list = [];
  for (const [name, meta] of S.layerMeta) {
    if (S.layerVisibility.get(name) === false || isAuxiliaryLayer(meta) || Number(meta.base) < 0) continue;
    if (!S.routingLayerGroups.has(name) && !S.connectorLayerGroups.has(name)) continue;
    const y = layerBaseY(name) + layerVisualHeight(name) / 2;
    const point = projectToViewport(new THREE.Vector3(worldX(S.currentBounds.minX) - S.currentBounds.sizeX * 0.04, y, worldZ(S.currentBounds.centerY)));
    if (point.behind) continue;
    const text = `${displayLayerName(meta)} · ${fmt(Number(meta.base))}–${fmt(Number(meta.base) + layerThickness(meta))} um`;
    list.push({ x: point.x - estimateTextWidth(text, 10.5) / 2 - 8, y: point.y, width: estimateTextWidth(text, 10.5), height: 14, priority: 100 - Number(meta.base), text, layer: name });
  }
  return list;
}
