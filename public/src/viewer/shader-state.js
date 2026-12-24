// Uniforms and planes shared by the surface shader patch and the features that drive it.
import * as THREE from '../../vendor/three.module.min.js';

// ---- Section (cut) plane ------------------------------------------------------------------------
// A vertical clipping plane on the layout materials. The cut faces are drawn by the surface shader:
// with the plane on, materials are double sided and a back face seen through the cut is painted
// flat in its layer colour with a light hatch (closed prisms, so the back faces fill the cut). The
// other side can stay as a faint ghost: a second, static-frame-only pass with the opposite plane.
export const sectionPlane = new THREE.Plane(new THREE.Vector3(1, 0, 0), 0);
export const sectionGhostPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
export const sectionUniforms = { capStrength: { value: 0 } };
export const sectionState = { enabled: false, angleDeg: 0, fraction: 0.5, offset: null, flip: false, ghost: true };
export const NO_PLANES = [];
export const outlineUniforms = { maskPass: { value: 0 } };
