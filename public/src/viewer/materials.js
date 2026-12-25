// Surface/edge materials, shader patches and GPU resource disposal.
import * as THREE from '../../vendor/three.module.min.js';
import { S, app } from './state.js';
import { edgeDetailSelect, params } from './dom.js';
import { LAYER_COLORS, RENDER_STYLES, STYLE_SETTINGS_KEY, currentTheme, styleSpec } from './theme.js';
import { surfaceTintColor } from './scene-graph.js';
import { normalizedLayerName } from './layers.js';
import { NO_PLANES, outlineUniforms, sectionPlane, sectionState, sectionUniforms } from './shader-state.js';

function disposeMaterial(material) {
  if (!material) return;
  if (Array.isArray(material)) {
    for (const entry of material) disposeMaterial(entry);
    return;
  }
  material.map?.dispose?.();
  material.dispose?.();
}

function disposeObject(object) {
  object.traverse((child) => {
    child.geometry?.dispose?.();
    disposeMaterial(child.material);
    // Frees instanceMatrix/instanceColor GPU buffers, which geometry.dispose() does not cover.
    if (child.isInstancedMesh) child.dispose();
  });
}

export function clearGroup(group) {
  for (const child of [...group.children]) disposeObject(child);
  group.clear();
}

// One shared, read-only colour per layer colour value (records used to own a THREE.Color each).
const layerBaseColorCache = new Map();
export function baseLayerColor(layerName, metaMap = S.layerMeta) {
  const name = normalizedLayerName(layerName);
  const hex = metaMap.get(name)?.color || LAYER_COLORS[name] || '#8ecae6';
  let color = layerBaseColorCache.get(hex);
  if (!color) {
    color = new THREE.Color(hex);
    layerBaseColorCache.set(hex, color);
  }
  return color;
}

export function createSurfaceMaterial(layerName) {
  const meta = S.layerMeta.get(normalizedLayerName(layerName)) || {};
  const spec = styleSpec();
  const material = new THREE.MeshStandardMaterial({
    color: surfaceTintColor,
    vertexColors: false,
    roughness: meta.kind === 'metal' ? spec.roughnessMetal : spec.roughnessOther,
    metalness: meta.kind === 'metal' ? spec.metalnessMetal : spec.metalnessOther,
    flatShading: true,
    side: THREE.FrontSide,
    transparent: false,
    opacity: 1,
    depthWrite: true,
    polygonOffset: true,
    polygonOffsetFactor: 0.45,
    polygonOffsetUnits: 0.45,
  });
  material.userData.metal = meta.kind === 'metal';
  app.layerDepthTint(layerName, material.color);
  material.clippingPlanes = sectionState.enabled && S.currentBounds ? [sectionPlane] : NO_PLANES;
  material.onBeforeCompile = patchSurfaceShader;
  material.customProgramCacheKey = () => 'vl3d-surface-v3';
  S.surfaceMaterials.add(material);
  return material;
}

// Shared by every layout surface material:
// * a record whose colour has a negative red channel (HIDDEN_RECORD_COLOR) is discarded: module
//   isolation hides records through the same colour buffers as highlighting;
// * with a section plane on, back faces seen through the cut are painted flat in the layer colour
//   with a faint hatch, which reads as the cut face of the solid (the prisms are closed);
// * a record with transparency in its flag (api.overlay.shapeOpacity) drops that share of its pixels in an
//   ordered pattern: no blending, sorting or second material, and overlays inside it show through.
function patchSurfaceShader(shader) {
  shader.uniforms.vl3dCapStrength = sectionUniforms.capStrength;
  shader.uniforms.vl3dMaskPass = outlineUniforms.maskPass;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nattribute float vl3dFlag;\nvarying float vVl3dFlag;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vVl3dFlag = vl3dFlag;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform float vl3dCapStrength;\nuniform float vl3dMaskPass;\nvarying float vVl3dFlag;
float vl3dDither( vec2 pixel ) {
  vec2 a = floor( pixel ), b = floor( pixel * 0.5 );
  return fract( b.x * 0.5 + b.y * b.y * 0.75 ) * 0.25 + fract( a.x * 0.5 + a.y * a.y * 0.75 ) + 0.03125;
}')
    .replace('#include <color_fragment>', `#include <color_fragment>
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  if ( vColor.r < -1.0 ) discard;
#endif
  if ( vVl3dFlag > 0.002 && vl3dMaskPass < 0.5 ) {
    float vl3dByte = floor( vVl3dFlag * 255.0 + 0.5 );
    if ( vl3dDither( gl_FragCoord.xy ) < mod( vl3dByte, 128.0 ) / 127.0 ) discard;
  }`)
    .replace('#include <dithering_fragment>', `#include <dithering_fragment>
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  if ( vl3dCapStrength > 0.0 && !gl_FrontFacing ) {
    float hatch = step( 0.5, fract( ( gl_FragCoord.x + gl_FragCoord.y ) / 7.0 ) );
    vec3 cap = mix( vColor * diffuse, vec3( 1.0 ), 0.12 ) * mix( 0.86, 1.0, hatch );
    gl_FragColor = linearToOutputTexel( vec4( cap, 1.0 ) );
  }
#endif
  if ( vl3dMaskPass > 0.5 ) gl_FragColor = vec4( step( 0.5, vVl3dFlag ), 0.0, 0.0, 1.0 );`);
}

// Draft outlines must read clearly while moving, even in styles whose resting edges are faint.
export function setEdgeOpacity(value) {
  for (const edgeObject of S.edgeObjects) {
    if (edgeObject.material?.uniforms?.opacity) edgeObject.material.uniforms.opacity.value = value;
    else if (edgeObject.material && 'opacity' in edgeObject.material) edgeObject.material.opacity = value;
  }
}

export function edgeAllowed(edgeObject) {
  const detail = edgeDetailSelect?.value || 'conductors';
  if (detail === 'none') return false;
  if (detail === 'all') return true;
  return edgeObject.userData.connector !== true;
}

export function initialRenderStyle() {
  const requested = params.get('style') || (() => { try { return localStorage.getItem(STYLE_SETTINGS_KEY) || ''; } catch { return ''; } })();
  return Object.hasOwn(RENDER_STYLES, requested) ? requested : 'metal';
}

// Outline material. Instanced outlines read the box batch's own instanceMatrix attribute (shared
// with the InstancedMesh, so there is no second per-instance transform copy); merged polygon
// outlines are plain line lists. Both take a per-vertex/per-instance `edgeColor`.
export function createEdgeMaterial(instanced = true) {
  const material = new THREE.ShaderMaterial({
    transparent: true,
    toneMapped: false,
    depthWrite: false,
    depthTest: true,
    clipping: true,
    uniforms: {
      opacity: { value: 0.72 },
      multiplier: { value: currentTheme().edgeMultiplier },
    },
    vertexShader: `
      #include <common>
      #include <clipping_planes_pars_vertex>
      ${instanced ? 'attribute mat4 instanceMatrix;' : ''}
      attribute vec3 edgeColor;
      varying vec3 vEdgeColor;
      void main() {
        vEdgeColor = edgeColor;
        vec4 mvPosition = modelViewMatrix * (${instanced ? 'instanceMatrix * ' : ''}vec4(position, 1.0));
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: `
      #include <clipping_planes_pars_fragment>
      uniform float opacity;
      uniform float multiplier;
      varying vec3 vEdgeColor;
      void main() {
        #include <clipping_planes_fragment>
        if (vEdgeColor.r < -1.0) discard;
        gl_FragColor = vec4(clamp(vEdgeColor * multiplier, 0.0, 1.0), opacity);
        #include <colorspace_fragment>
      }
    `,
  });
  material.clippingPlanes = sectionState.enabled && S.currentBounds ? [sectionPlane] : NO_PLANES;
  return material;
}
