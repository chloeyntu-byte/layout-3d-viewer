// Pure rules of the cached still frame (options/base-cache.js); a leaf module, tested under node.
//
// Three ways to draw a still frame:
//   direct  the whole scene, as without the cache;
//   base    the layout in its plain colours into a colour + depth target, then the overlay pass on top
//           of it (about the cost of a direct frame; leaves a cache behind);
//   cached  the stored target and a fresh overlay pass only.
// Anything the rules do not know falls back to `base` or `direct`: a wrong picture is never cheaper.

/** Above this share of all records, drawing the styled ones on top costs as much as drawing everything. */
export const MAX_STYLED_SHARE = 0.5;

/**
 * frame: { enabled, hasLayout, moving, wireframe, instanceBoxes, uncachedPass ('' or its name),
 *   transparentLayout, overlayVisible, overlayOpaque, styledCount, recordCount,
 *   baseDirty (someone asked for a frame without saying "overlay" or "colors"), colorsTouched }
 * cache: { valid, sameCamera, sameSize, samePlain (colours of everything not styled), whole }
 * Returns { path, reason, whole }: `whole` = the stored picture holds the styled shapes too.
 */
export function decideFrame(frame, cache) {
  const direct = (reason) => ({ path: 'direct', reason, whole: false });
  if (!frame.enabled) return direct('off');
  if (!frame.hasLayout) return direct('no layout');
  if (frame.moving) return direct('moving');
  if (frame.wireframe) return direct('wireframe');
  if (frame.instanceBoxes) return direct('instance boxes');
  if (frame.uncachedPass) return direct(frame.uncachedPass);
  // A see-through layout blends the styled shapes with what is around them in one sorted pass, so they
  // stay part of the picture; overlays, which always draw after the layout, can still be split off.
  const whole = frame.transparentLayout;
  if (whole && !frame.overlayVisible) return direct('see-through layout');
  if (whole && frame.overlayOpaque) return direct('opaque overlay in a see-through layout');
  if (!whole && frame.styledCount > frame.recordCount * MAX_STYLED_SHARE) return direct('most shapes are styled');
  const stale = frame.baseDirty ? 'view changed' : !cache.valid ? 'no cache' : !cache.sameCamera ? 'camera' : !cache.sameSize ? 'size'
    : cache.whole !== whole ? 'see-through' : !cache.samePlain || (whole && frame.colorsTouched) ? 'colours' : '';
  return { path: stale ? 'base' : 'cached', reason: stale, whole };
}

/** Can the meshes made for `current` serve `wanted`? (A subset keeps them unless much smaller.) */
export function focusCovers(current, wanted) {
  if (!current || current.size < wanted.size || current.size > Math.max(256, wanted.size * 2)) return false;
  for (const item of wanted) if (!current.has(item)) return false;
  return true;
}
