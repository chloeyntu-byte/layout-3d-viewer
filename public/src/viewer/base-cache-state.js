// Pure rules of the cached still frame (options/base-cache.js); a leaf module, tested under node.
//
// Ways to draw a still frame:
//   direct  the whole scene, as without the cache;
//   base    the layout in its plain colours into a colour + depth target, then the overlay pass on top
//           of it (about the cost of a direct frame; leaves a cache behind);
//   part    as base, but only the rectangles of the target in which shapes came or went (a reload);
//   cached  the stored target and a fresh overlay pass only.
// Anything the rules do not know falls back to `base` or `direct`: a wrong picture is never cheaper.

/** Above this share of all records, drawing the styled ones on top costs as much as drawing everything. */
export const MAX_STYLED_SHARE = 0.5;

/**
 * frame: { enabled, hasLayout, moving, wireframe, instanceBoxes, uncachedPass ('' or its name),
 *   transparentLayout, overlayVisible, overlayOpaque, styledCount, recordCount,
 *   baseDirty (someone asked for a frame without saying "overlay" or "colors"), colorsTouched,
 *   boxesTouched (the layout differs from the stored picture in some boxes) }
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
  if (stale) return { path: 'base', reason: stale, whole };
  if (frame.boxesTouched) return whole ? { path: 'base', reason: 'shapes changed', whole } : { path: 'part', reason: 'shapes changed', whole };
  return { path: 'cached', reason: '', whole };
}

/** Can the meshes made for `current` serve `wanted`? (A subset keeps them unless much smaller.) */
export function focusCovers(current, wanted) {
  if (!current || current.size < wanted.size || current.size > Math.max(256, wanted.size * 2)) return false;
  for (const item of wanted) if (!current.has(item)) return false;
  return true;
}

const PAD = 3;              // pixels around a box: outlines and smoothed edges reach over it
const CELLS = 64;           // the picture as a grid, for sorting out what is worth drawing
const FEW = 200;            // rectangles; each one is cleared by itself
const MAX_SHARE = 0.6;      // of the layout in the picture: then all of it is drawn

/**
 * The parts of a width x height picture that `boxes` ({ min: { x, y, z }, max }) cover. `matrix`: projection x view,
 * column by column; `layout`: the box around everything.
 * Returns { rects, bounds, cells }: rectangles [x0, y0, x1, y1] in pixels from the lower left, the one around them, and
 * a CELLS x CELLS grid with 1 where one of them is; no rects when nothing is in view; null when the whole picture has to be drawn.
 */
export function pictureParts(boxes, matrix, width, height, layout = null) {
  const project = (min, max) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let corner = 0; corner < 8; corner += 1) {
      const x = corner & 1 ? max.x : min.x, y = corner & 2 ? max.y : min.y, z = corner & 4 ? max.z : min.z;
      const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
      if (!(w > 1e-9)) return null; // reaches behind the camera
      const px = (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) / w, py = (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) / w;
      x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py);
    }
    return [Math.max(0, Math.floor((x0 + 1) / 2 * width) - PAD), Math.max(0, Math.floor((y0 + 1) / 2 * height) - PAD),
      Math.min(width, Math.ceil((x1 + 1) / 2 * width) + PAD), Math.min(height, Math.ceil((y1 + 1) / 2 * height) + PAD)];
  };
  const empty = (part) => part[0] >= part[2] || part[1] >= part[3];
  const cellsOf = ([x0, y0, x1, y1], visit) => {
    for (let row = Math.floor(y0 / height * CELLS); row <= Math.min(CELLS - 1, Math.floor((y1 - 1) / height * CELLS)); row += 1) {
      for (let column = Math.floor(x0 / width * CELLS); column <= Math.min(CELLS - 1, Math.floor((x1 - 1) / width * CELLS)); column += 1) visit(row * CELLS + column);
    }
  };
  let rects = [];
  // A long wire lies across the picture and covers little of the rectangle around it: it is taken in pieces.
  const add = (min, max, cuts) => {
    const part = project(min, max);
    if (!part) return false;
    if (empty(part)) return true;
    const alongX = max.x - min.x > max.z - min.z, long = alongX ? max.x - min.x : max.z - min.z, short = alongX ? max.z - min.z : max.x - min.x;
    if (!cuts || long < 2 * short || Math.min(part[2] - part[0], part[3] - part[1]) < 8 * PAD) { rects.push(part); return true; }
    const middle = alongX ? (min.x + max.x) / 2 : (min.z + max.z) / 2, axis = alongX ? 'x' : 'z';
    const cut = (point) => ({ x: point.x, y: point.y, z: point.z, [axis]: middle });
    return add(min, cut(max), cuts - 1) && add(cut(min), max, cuts - 1);
  };
  for (const { min, max } of boxes) if (!add(min, max, 5)) return null;
  const joined = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  for (let grid = 32; rects.length > FEW; grid /= 2) { // what lies close together belongs together
    const near = new Map();
    for (const part of rects) {
      const key = Math.floor((part[0] + part[2]) / 2 / width * grid) * grid + Math.floor((part[1] + part[3]) / 2 / height * grid);
      near.set(key, near.has(key) ? joined(near.get(key), part) : part);
    }
    rects = [...near.values()];
  }
  const cells = new Uint8Array(CELLS * CELLS);
  if (!rects.length) return { rects, bounds: [0, 0, 0, 0], cells };
  for (const part of rects) cellsOf(part, (cell) => { cells[cell] = 1; });
  // Most of the work is where the layout is, so that is what the parts are measured by.
  let all = CELLS * CELLS;
  const shown = layout && project(layout.min, layout.max);
  if (shown && !empty(shown)) { all = 0; cellsOf(shown, () => { all += 1; }); }
  return cells.reduce((sum, cell) => sum + cell, 0) > MAX_SHARE * all ? null : { rects, bounds: rects.reduce(joined), cells };
}

/** Does a box with these corners in clip space (x0, y0, x1, y1, from -1 to 1) reach into a marked cell? */
export function reachesParts(cells, x0, y0, x1, y1) {
  const at = (value) => Math.min(CELLS - 1, Math.max(0, Math.floor((value + 1) / 2 * CELLS)));
  for (let row = at(y0), last = at(y1), first = at(x0), end = at(x1); row <= last; row += 1) for (let column = first; column <= end; column += 1) if (cells[row * CELLS + column]) return true;
  return false;
}
