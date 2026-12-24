// WebGL 2 context and the three.js renderer.
import * as THREE from '../../vendor/three.module.min.js';
import { canvas } from './dom.js';

let webgl2Context = null;
try {
  webgl2Context = canvas?.getContext('webgl2', {
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
  }) || null;
} catch (cause) {
  const error = new Error(`WebGL 2 context creation failed: ${cause.message}`);
  error.code = 'VL3D-E8001';
  throw error;
}
if (!webgl2Context) {
  const error = new Error('WebGL 2 is unavailable; use the native VL3D client');
  error.code = 'VL3D-E8001';
  throw error;
}

export const renderer = new THREE.WebGLRenderer({
  canvas,
  context: webgl2Context,
  antialias: true,
  alpha: false,
  powerPreference: 'high-performance',
  preserveDrawingBuffer: false,
});
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.04;
renderer.sortObjects = true;
