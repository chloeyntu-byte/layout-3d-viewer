// Section (cut) plane geometry in layout micrometres. Pure functions, no Three.js.
//
// A section is a vertical plane given by its normal direction in the layout plane (angle in degrees,
// 0 = +x, 90 = +y) and an offset `d`: the kept side is { (x, y) : nx*x + ny*y >= d } (or the other
// side when flipped).

export function normalFromAngle(angleDeg) {
  const radians = (Number(angleDeg) || 0) * Math.PI / 180;
  return [Math.cos(radians), Math.sin(radians)];
}

// Range of nx*x + ny*y over a bounding box { minX, minY, maxX, maxY }.
export function offsetRange(bounds, angleDeg) {
  const [nx, ny] = normalFromAngle(angleDeg);
  const values = [
    nx * bounds.minX + ny * bounds.minY, nx * bounds.maxX + ny * bounds.minY,
    nx * bounds.maxX + ny * bounds.maxY, nx * bounds.minX + ny * bounds.maxY,
  ];
  return { min: Math.min(...values), max: Math.max(...values) };
}

export function offsetFromFraction(bounds, angleDeg, fraction) {
  const range = offsetRange(bounds, angleDeg);
  return range.min + (range.max - range.min) * Math.min(1, Math.max(0, Number(fraction) || 0));
}

export function fractionFromOffset(bounds, angleDeg, offset) {
  const range = offsetRange(bounds, angleDeg);
  return range.max > range.min ? (offset - range.min) / (range.max - range.min) : 0.5;
}

// Plane for a point and an angle.
export function offsetThrough(x, y, angleDeg) {
  const [nx, ny] = normalFromAngle(angleDeg);
  return nx * x + ny * y;
}

// The longest straight run among shapes (path centre lines, polygon edges, else the long side of the
// bounding box): { angleDeg (0..180, along the run), center: [x, y], length }. A section through
// `center` with its normal along the run cuts the conductor straight across.
export function longestRun(shapes) {
  let best = null;
  const consider = (ax, ay, bx, by) => {
    const length = Math.hypot(bx - ax, by - ay);
    if (!(length > 0) || (best && length <= best.length)) return;
    let angle = Math.atan2(by - ay, bx - ax) * 180 / Math.PI;
    if (angle < 0) angle += 180;
    if (angle >= 180) angle -= 180;
    best = { angleDeg: angle, center: [(ax + bx) / 2, (ay + by) / 2], length };
  };
  for (const shape of shapes || []) {
    const points = Array.isArray(shape?.points) ? shape.points : null;
    const type = String(shape?.type || '').toLowerCase();
    if (points && points.length >= 2 && (type === 'path' || type === 'pathseg')) {
      for (let index = 1; index < points.length; index += 1) consider(points[index - 1][0], points[index - 1][1], points[index][0], points[index][1]);
      continue;
    }
    if (points && points.length >= 3) {
      // Polygon: its long edge is the conductor direction for a trace segment; for a rectangle the
      // long side.
      for (let index = 0; index < points.length; index += 1) {
        const a = points[index];
        const b = points[(index + 1) % points.length];
        consider(a[0], a[1], b[0], b[1]);
      }
      continue;
    }
    const bbox = shape?.bbox;
    if (!bbox) continue;
    const width = bbox.max[0] - bbox.min[0];
    const height = bbox.max[1] - bbox.min[1];
    const cy = (bbox.min[1] + bbox.max[1]) / 2;
    const cx = (bbox.min[0] + bbox.max[0]) / 2;
    if (width >= height) consider(bbox.min[0], cy, bbox.max[0], cy);
    else consider(cx, bbox.min[1], cx, bbox.max[1]);
  }
  return best;
}

// Segment of the section line inside a bounding box, for drawing the plane outline:
// [[x0, y0], [x1, y1]] or null when the line misses the box.
export function sectionSegment(bounds, angleDeg, offset) {
  const [nx, ny] = normalFromAngle(angleDeg);
  const points = [];
  const add = (x, y) => {
    if (x < bounds.minX - 1e-9 || x > bounds.maxX + 1e-9 || y < bounds.minY - 1e-9 || y > bounds.maxY + 1e-9) return;
    if (points.some((point) => Math.abs(point[0] - x) < 1e-9 && Math.abs(point[1] - y) < 1e-9)) return;
    points.push([x, y]);
  };
  if (Math.abs(ny) > 1e-12) {
    add(bounds.minX, (offset - nx * bounds.minX) / ny);
    add(bounds.maxX, (offset - nx * bounds.maxX) / ny);
  }
  if (Math.abs(nx) > 1e-12) {
    add((offset - ny * bounds.minY) / nx, bounds.minY);
    add((offset - ny * bounds.maxY) / nx, bounds.maxY);
  }
  return points.length >= 2 ? [points[0], points[1]] : null;
}
