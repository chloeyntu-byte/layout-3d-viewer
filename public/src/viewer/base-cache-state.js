// Pure rules of the cached still frame (options/base-cache.js); a leaf module, tested under node.
//
// Three ways to draw a still frame:
//   direct  the whole scene, as without the cache;
//   base    the layout without the focused shapes and overlays into a colour + depth target, then the
//           overlay pass on top of it (about the cost of a direct frame; leaves a cache behind);
//   cached  the stored target and a fresh overlay pass only.
// Anything the rules do not know falls back to `base` or `direct`: a wrong picture is never cheaper.

/** A focus larger than this share of all records leaves nothing worth caching. */
export const MAX_FOCUS_SHARE = 0.5;

/**
 * frame: { enabled, hasLayout, moving, wireframe, instanceBoxes, uncachedPass ('' or its name),
 *   transparentLayout, overlayVisible, overlayOpaque, focusCount, recordCount,
 *   baseDirty (someone asked for a frame without saying "overlay" or "colors"), overlayOnly }
 * cache: { valid, sameCamera, sameSize, sameFocus, sameColors: () => boolean }
 * Returns { path, reason, useFocus }.
 */
export function decideFrame(frame, cache) {
  const direct = (reason) => ({ path: 'direct', reason, useFocus: false });
  if (!frame.enabled) return direct('off');
  if (!frame.hasLayout) return direct('no layout');
  if (frame.moving) return direct('moving');
  if (frame.wireframe) return direct('wireframe');
  if (frame.instanceBoxes) return direct('instance boxes');
  if (frame.uncachedPass) return direct(frame.uncachedPass);
  // A see-through layout blends the focused shapes with what is around them in one sorted pass, so
  // they stay part of the base; overlays, which always draw after the layout, can still be split off.
  const focusFits = frame.focusCount > 0 && frame.focusCount <= frame.recordCount * MAX_FOCUS_SHARE;
  const useFocus = focusFits && !frame.transparentLayout;
  if (frame.transparentLayout && frame.overlayVisible && frame.overlayOpaque) return direct('opaque overlay in a see-through layout');
  if (!useFocus && !frame.overlayVisible && !frame.overlayOnly) {
    return direct(frame.focusCount ? (frame.transparentLayout ? 'see-through layout' : 'focus too large') : 'nothing to overlay');
  }
  const stale = frame.baseDirty ? 'view changed' : !cache.valid ? 'no cache' : !cache.sameCamera ? 'camera' : !cache.sameSize ? 'size'
    : !(cache.sameFocus || !useFocus) || cache.usedFocus !== useFocus ? 'focus' : !cache.sameColors() ? 'colours' : '';
  return { path: stale ? 'base' : 'cached', reason: stale, useFocus };
}

/** Can the shapes already split off serve a new request? (A subset keeps them unless far smaller.) */
export function focusCovers(current, wanted) {
  if (!current || current.size < wanted.size || current.size > Math.max(256, wanted.size * 8)) return false;
  for (const item of wanted) if (!current.has(item)) return false;
  return true;
}

/** Half-open word ranges [from, to) merged from sorted, non-overlapping pieces: [from0, to0, from1, to1, …]. */
export function mergeRanges(pieces) {
  const ranges = [];
  for (let index = 0; index < pieces.length; index += 2) {
    if (ranges.length && ranges[ranges.length - 1] === pieces[index]) ranges[ranges.length - 1] = pieces[index + 1];
    else ranges.push(pieces[index], pieces[index + 1]);
  }
  return ranges;
}

function mix(hash, words, from, to) {
  for (let index = from; index < to; index += 1) {
    hash = Math.imul(hash ^ words[index], 0x9e3779b1);
    hash ^= hash >>> 15;
  }
  return hash;
}

/** 32-bit hash of an array's words, leaving out the given ranges. */
export function hashExcept(words, ranges = []) {
  let hash = words.length | 0;
  let at = 0;
  for (let index = 0; index < ranges.length; index += 2) {
    hash = mix(hash, words, at, ranges[index]);
    at = ranges[index + 1];
  }
  return mix(hash, words, at, words.length) | 0;
}

/** Array memory seen as 32-bit words (Float32Array) or bytes (Uint8Array, hashed as it is). */
export function asWords(array) {
  return array.BYTES_PER_ELEMENT === 4 ? new Uint32Array(array.buffer, array.byteOffset, array.length) : array;
}
