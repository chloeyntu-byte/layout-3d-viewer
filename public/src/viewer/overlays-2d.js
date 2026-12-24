// Scale bar and attitude gizmo drawn on 2D canvases.
import * as THREE from '../../vendor/three.module.min.js';
import { S } from './state.js';
import { attitudeCanvas, axisOverlay } from './dom.js';
import { fmt, niceStep } from './util.js';
import { currentTheme } from './theme.js';
import { camera } from './scene-graph.js';
import { controls } from './controls.js';

export const axisContext = axisOverlay.getContext('2d');
export const attitudeContext = attitudeCanvas?.getContext('2d');

export function drawScaleOverlay() {
  const width = S.viewportWidth, height = S.viewportHeight;
  axisContext.clearRect(0, 0, width, height);
  if (!S.currentBounds) return;
  const theme = currentTheme();
  const step = niceStep(Math.max(0.001, controls.distance / 7));
  const origin = controls.target.clone().project(camera);
  const end = controls.target.clone().add(new THREE.Vector3(step, 0, 0)).project(camera);
  const pixelLength = Math.abs(end.x - origin.x) * width * 0.5;
  if (!Number.isFinite(pixelLength) || pixelLength < 12 || pixelLength > width * 0.45) return;
  const startX = Math.max(12, width - pixelLength - 18);
  const endX = startX + pixelLength;
  const y = height - 60;
  axisContext.save();
  axisContext.strokeStyle = theme.text;
  axisContext.fillStyle = theme.text;
  axisContext.globalAlpha = 0.82;
  axisContext.lineWidth = 2;
  axisContext.beginPath();
  axisContext.moveTo(startX, y);
  axisContext.lineTo(endX, y);
  axisContext.moveTo(startX, y - 5);
  axisContext.lineTo(startX, y + 5);
  axisContext.moveTo(endX, y - 5);
  axisContext.lineTo(endX, y + 5);
  axisContext.stroke();
  axisContext.font = '600 11px system-ui, sans-serif';
  axisContext.textAlign = 'center';
  axisContext.fillText(`${fmt(step)} um`, (startX + endX) / 2, y - 9);
  axisContext.restore();
}

function attitudePoint(direction, radius, center) {
  const local = direction.clone().normalize().applyQuaternion(camera.quaternion.clone().invert());
  return {
    x: center.x + local.x * radius,
    y: center.y - local.y * radius,
    z: local.z,
  };
}

export function drawAttitudeOverlay() {
  if (!attitudeCanvas || !attitudeContext) return;
  const width = S.attitudeSize || 146;
  const height = S.attitudeSize || 146;
  const center = { x: width / 2, y: height / 2 };
  const radius = Math.min(width, height) * 0.35;
  const context = attitudeContext;
  context.clearRect(0, 0, width, height);
  context.save();
  context.strokeStyle = currentTheme().muted;
  context.globalAlpha = 0.45;
  context.beginPath();
  context.arc(center.x, center.y, radius, 0, Math.PI * 2);
  context.stroke();
  context.restore();
  const axes = [
    { label: 'X', color: currentTheme().axisX, point: attitudePoint(new THREE.Vector3(1, 0, 0), radius, center) },
    { label: 'Y', color: currentTheme().axisY, point: attitudePoint(new THREE.Vector3(0, 0, -1), radius, center) },
    { label: 'Z', color: currentTheme().axisZ, point: attitudePoint(new THREE.Vector3(0, 1, 0), radius, center) },
  ].sort((first, second) => second.point.z - first.point.z);
  for (const axis of axes) {
    context.save();
    context.strokeStyle = axis.color;
    context.fillStyle = axis.color;
    context.globalAlpha = axis.point.z > 0 ? 0.48 : 0.98;
    context.lineWidth = axis.point.z > 0 ? 1.4 : 2.2;
    context.beginPath();
    context.moveTo(center.x, center.y);
    context.lineTo(axis.point.x, axis.point.y);
    context.stroke();
    context.beginPath();
    context.arc(axis.point.x, axis.point.y, 3.5, 0, Math.PI * 2);
    context.fill();
    context.font = '700 12px system-ui, sans-serif';
    context.fillText(axis.label, axis.point.x + 6, axis.point.y - 5);
    context.restore();
  }
}
