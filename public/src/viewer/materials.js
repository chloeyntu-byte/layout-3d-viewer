// Surface/edge materials, shader patches and GPU resource disposal.
import * as THREE from '../../vendor/three.module.min.js';
import { S, app } from './state.js';
import { edgeDetailSelect, params } from './dom.js';
import { LAYER_COLORS, RENDER_STYLES, STYLE_SETTINGS_KEY, currentTheme, styleSpec } from './theme.js';
import { surfaceTintColor } from './scene-graph.js';
import { normalizedLayerName } from './layers.js';
import { NO_PLANES, fadeUniforms, outlineUniforms, sectionPlane, sectionState, sectionUniforms } from './shader-state.js';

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
  material.userData.fade = { value: new THREE.Vector4(0, 0, 0, 0) };
  material.userData.fadeShare = { value: 0 };
  app.layerDepthTint(layerName, material.color);
  material.clippingPlanes = sectionState.enabled && S.currentBounds ? [sectionPlane] : NO_PLANES;
  material.onBeforeCompile = patchSurfaceShader;
  material.customProgramCacheKey = () => 'vl3d-surface-v4';
  S.surfaceMaterials.add(material);
  return material;
}

// Shared by every layout surface material:
// * a record whose colour has a negative red channel (HIDDEN_RECORD_COLOR) is discarded: module
//   isolation hides records through the same colour buffers as highlighting;
// * with a section plane on, back faces seen through the cut are painted flat in the layer colour
//   with a faint hatch, which reads as the cut face of the solid (the prisms are closed);
// * a record with transparency in its flag (api.overlay.shapeOpacity) drops that share of its pixels in an
//   ordered pattern: no blending, sorting or second material, and overlays inside it show through;
// * a record without the "styled" flag is faded by fadeUniforms and the material's own `fade`.
export const FADE_VERTEX = `
float vl3dStyled( float flag ) { return step( 64.0, mod( floor( flag * 255.0 + 0.5 ), 128.0 ) ); }
vec3 vl3dFade( vec3 color, float flag, vec4 first, vec4 second, float on ) {
  if ( on < 0.5 || color.r < -1.0 || vl3dStyled( flag ) > 0.5 ) return color;
  return mix( mix( color, first.rgb, first.a ), second.rgb, second.a );
}`;
export function patchFade(shader, fade) {
  Object.assign(shader.uniforms, { vl3dFadeOn: fadeUniforms.on, vl3dFadeShape: fadeUniforms.shape, vl3dFadeLayer: fade });
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\nattribute float vl3dFlag;\nuniform float vl3dFadeOn;\nuniform vec4 vl3dFadeShape;\nuniform vec4 vl3dFadeLayer;${FADE_VERTEX}`)
    .replace('#include <begin_vertex>', `#include <begin_vertex>
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  vColor = vl3dFade( vColor, vl3dFlag, vl3dFadeShape, vl3dFadeLayer, vl3dFadeOn );
#endif`);
}
// Second output while the stored picture of a still frame is drawn (options/base-cache.js), for fading it
// later: r = how brightly the surface is lit relative to its colour (root of half of it), g = share of outlines,
// b = how far a selection fades it, a = share of the layout. All blended and smoothed like the colour.
export const SHADE_OUT = 'layout(location = 1) out highp vec4 vl3dShadeOut;';
/** For lines around the layout that never fade: a material drawn into both outputs must write both. */
export function neverFades(material) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>\n${SHADE_OUT}`)
      .replace('#include <opaque_fragment>', '#include <opaque_fragment>\n  vl3dShadeOut = vec4( 0.0 );');
  };
  material.customProgramCacheKey = () => 'vl3d-never-fades';
}
function patchSurfaceShader(shader) {
  patchFade(shader, this.userData.fade);
  shader.uniforms.vl3dFadeShare = this.userData.fadeShare;
  shader.uniforms.vl3dOnlyStyled = fadeUniforms.onlyStyled;
  shader.uniforms.vl3dCapStrength = sectionUniforms.capStrength;
  shader.uniforms.vl3dMaskPass = outlineUniforms.maskPass;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying float vVl3dFlag;')
    // Shapes of one layer may overlap in one plane, where rounding would decide pixel by pixel: styled ones win.
    .replace('#include <project_vertex>', '#include <project_vertex>\n  if ( vl3dStyled( vl3dFlag ) > 0.5 ) gl_Position.z -= 1e-6 * gl_Position.w;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vVl3dFlag = vl3dFlag;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>
${SHADE_OUT}
uniform float vl3dCapStrength;
uniform float vl3dMaskPass;
uniform float vl3dFadeShare;
uniform float vl3dOnlyStyled;
varying float vVl3dFlag;
float vl3dDither( vec2 pixel ) {
  vec2 a = floor( pixel ), b = floor( pixel * 0.5 );
  return fract( b.x * 0.5 + b.y * b.y * 0.75 ) * 0.25 + fract( a.x * 0.5 + a.y * a.y * 0.75 ) + 0.03125;
}`)
    .replace('#include <color_fragment>', `#include <color_fragment>
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  if ( vColor.r < -1.0 ) discard;
#endif
  float vl3dByte = floor( vVl3dFlag * 255.0 + 0.5 );
  if ( vl3dMaskPass < 0.5 && vl3dByte > 0.5 && vl3dDither( gl_FragCoord.xy ) < mod( vl3dByte, 64.0 ) / 63.0 ) discard;
  if ( vl3dOnlyStyled > 0.5 && mod( vl3dByte, 128.0 ) < 64.0 ) discard;`)
    .replace('#include <dithering_fragment>', `#include <dithering_fragment>
#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  if ( vl3dCapStrength > 0.0 && !gl_FrontFacing ) {
    float hatch = step( 0.5, fract( ( gl_FragCoord.x + gl_FragCoord.y ) / 7.0 ) );
    vec3 cap = mix( vColor * diffuse, vec3( 1.0 ), 0.12 ) * mix( 0.86, 1.0, hatch );
    gl_FragColor = linearToOutputTexel( vec4( cap, 1.0 ) );
    outgoingLight = cap;
  }
  const vec3 weight = vec3( 0.2126, 0.7152, 0.0722 );
  float brightness = dot( outgoingLight, weight ) / max( dot( vColor, weight ), 1e-4 );
  vl3dShadeOut = vec4( sqrt( clamp( brightness * 0.5, 0.0, 1.0 ) ), 0.0, vl3dFadeShare, 1.0 );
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
      fadeOn: fadeUniforms.on,
      fadeShape: fadeUniforms.shapeEdge,
      fade: { value: new THREE.Vector4(0, 0, 0, 0) },
      fadeShare: { value: 0 },
      onlyStyled: fadeUniforms.onlyStyled,
    },
    vertexShader: `
      #include <common>
      #include <clipping_planes_pars_vertex>
      ${instanced ? 'attribute mat4 instanceMatrix;' : ''}
      attribute vec3 edgeColor;
      attribute float vl3dFlag;
      uniform float fadeOn;
      uniform vec4 fadeShape;
      uniform vec4 fade;
      uniform float onlyStyled;
      varying vec3 vEdgeColor;
      ${FADE_VERTEX}
      void main() {
        vEdgeColor = vl3dFade(edgeColor, vl3dFlag, fadeShape, fade, fadeOn);
        if (onlyStyled > 0.5 && vl3dStyled(vl3dFlag) < 0.5) vEdgeColor = vec3(-4.0, 0.0, 0.0);
        vec4 mvPosition = modelViewMatrix * (${instanced ? 'instanceMatrix * ' : ''}vec4(position, 1.0));
        gl_Position = projectionMatrix * mvPosition;
        #include <clipping_planes_vertex>
      }
    `,
    fragmentShader: `
      #include <clipping_planes_pars_fragment>
      ${SHADE_OUT}
      uniform float fadeShare;
      uniform float opacity;
      uniform float multiplier;
      varying vec3 vEdgeColor;
      void main() {
        #include <clipping_planes_fragment>
        if (vEdgeColor.r < -1.0) discard;
        gl_FragColor = vec4(clamp(vEdgeColor * multiplier, 0.0, 1.0), opacity);
        #include <colorspace_fragment>
        vl3dShadeOut = vec4(0.0, 1.0, fadeShare, opacity);
      }
    `,
  });
  material.clippingPlanes = sectionState.enabled && S.currentBounds ? [sectionPlane] : NO_PLANES;
  return material;
}
