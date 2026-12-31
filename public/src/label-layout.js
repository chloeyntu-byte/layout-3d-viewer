// Screen-space label placement: level of detail, overlap removal and a count cap for the floating
// labels in the 3D view (module names, text labels, pin names). Pure functions, no DOM.

// candidates: [{ x, y, width, height, priority }] in CSS pixels; (x, y) is the anchor point the
// label points at. Labels sit above their anchor (centred), raised by one of `offsets` (leader line
// length) until a free slot is found. Higher priority places first; `boxes` ({ left, top, right, bottom }) are kept free.
// Returns [{ index, left, top, offset, count? }] for the placed labels (index into candidates).
export function placeLabels(candidates, viewport, options = {}) {
  const width = Math.max(1, viewport.width);
  const height = Math.max(1, viewport.height);
  const margin = options.margin ?? 4;
  const offsets = options.offsets ?? [0];
  const maxCount = options.maxCount ?? 40;
  const padding = options.padding ?? 3;
  const order = candidates.map((candidate, index) => index)
    .filter((index) => {
      const candidate = candidates[index];
      return Number.isFinite(candidate.x) && Number.isFinite(candidate.y)
        && candidate.x >= -margin && candidate.x <= width + margin && candidate.y >= -margin && candidate.y <= height + margin;
    })
    .sort((first, second) => (candidates[second].priority || 0) - (candidates[first].priority || 0) || first - second);
  // Coarse occupancy grid of placed rectangles; each rectangle is registered in every cell it covers.
  const cell = 64;
  const columns = Math.ceil(width / cell) + 1;
  const grid = new Map();
  const placed = [];
  const overlaps = (left, top, right, bottom) => {
    for (let column = Math.max(0, Math.floor(left / cell)); column <= Math.floor(right / cell); column += 1) {
      for (let row = Math.max(0, Math.floor(top / cell)); row <= Math.floor(bottom / cell); row += 1) {
        for (const box of grid.get(row * columns + column) || []) {
          if (left < box[2] && right > box[0] && top < box[3] && bottom > box[1]) return true;
        }
      }
    }
    return false;
  };
  const occupy = (box) => {
    for (let column = Math.max(0, Math.floor(box[0] / cell)); column <= Math.floor(box[2] / cell); column += 1) {
      for (let row = Math.max(0, Math.floor(box[1] / cell)); row <= Math.floor(box[3] / cell); row += 1) {
        const key = row * columns + column;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(box);
      }
    }
  };
  for (const box of options.boxes || []) occupy([Math.max(0, box.left), Math.max(0, box.top), Math.min(width, box.right), Math.min(height, box.bottom)]);
  // The same word several times within `sameApart` pixels says it once, with how many there are ("VSS × 4"). Where the
  // first has no room, the next one of them is tried.
  const groups = [], byWord = new Map();
  for (const index of order) {
    const candidate = candidates[index];
    const near = options.sameApart > 0 && candidate.text != null ? byWord.get(candidate.text) || [] : null;
    const group = near?.find(({ first }) => Math.hypot(first.x - candidate.x, first.y - candidate.y) < options.sameApart);
    if (group) { group.members.push(index); continue; }
    const made = { first: candidate, members: [index] };
    groups.push(made);
    if (near) { near.push(made); byWord.set(candidate.text, near); }
  }
  for (const { members } of groups) {
    if (placed.length >= maxCount) break;
    members.slice(0, 6).some((index) => place(index, members.length));
  }
  function place(index, count) {
    const candidate = candidates[index];
    const labelWidth = candidate.width + padding * 2 + (count > 1 ? estimateTextWidth(` × ${count}`, 11) : 0);
    const labelHeight = candidate.height + padding * 2;
    for (const offset of offsets) {
      let left = candidate.x - labelWidth / 2;
      let top = candidate.y - offset - labelHeight;
      if (options.center) top = candidate.y - labelHeight / 2;
      left = Math.min(Math.max(left, margin), width - margin - labelWidth);
      if (top < margin || top + labelHeight > height - margin) continue;
      const box = [left, top, left + labelWidth, top + labelHeight];
      if (overlaps(...box)) continue;
      occupy(box);
      placed.push({ index, left: left + padding, top: top + padding, offset, ...(count > 1 ? { count } : {}) });
      return true;
    }
    return false;
  }
  return placed;
}

// Anchors of centred labels moved just below or above the boxes ({ left, top, right, bottom }) they would lie under.
export function besideBoxes(candidates, boxes, gap = 4) {
  if (!boxes.length) return candidates;
  const hit = (left, right, top, bottom) => boxes.find((box) => left < box.right && right > box.left && top < box.bottom && bottom > box.top);
  return candidates.map((candidate) => {
    const left = candidate.x - candidate.width / 2 - 3; const right = candidate.x + candidate.width / 2 + 3; const half = candidate.height / 2 + 3;
    const covered = hit(left, right, candidate.y - half, candidate.y + half);
    if (!covered) return candidate;
    for (const y of [covered.bottom + half + gap, covered.top - half - gap]) if (!hit(left, right, y - half, y + half)) return { ...candidate, y };
    return candidate;
  });
}

// Approximate rendered width of a label (system-ui at `fontPx`) without measuring the DOM.
export function estimateTextWidth(text, fontPx = 11) {
  let width = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    width += code > 0x2e80 ? 1.0 : /[A-Z0-9_<>@#%&mwMW]/.test(char) ? 0.66 : /[il.,:;|!'1]/.test(char) ? 0.3 : 0.55;
  }
  return Math.ceil(width * fontPx) + 2;
}

// Where an arrow for an off-screen point should sit on the viewport border (CSS pixels), with the
// angle it points at. `point` is { x, y, behind } in viewport pixels (behind = behind the camera).
export function edgeArrow(point, viewport, inset = 26) {
  const width = viewport.width;
  const height = viewport.height;
  const cx = width / 2;
  const cy = height / 2;
  let dx = point.x - cx;
  let dy = point.y - cy;
  if (point.behind) { dx = -dx; dy = -dy; }
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) dy = 1;
  const halfWidth = Math.max(1, cx - inset);
  const halfHeight = Math.max(1, cy - inset);
  const scale = Math.min(halfWidth / Math.abs(dx || 1e-9), halfHeight / Math.abs(dy || 1e-9));
  return { x: cx + dx * scale, y: cy + dy * scale, angle: Math.atan2(dy, dx) };
}

// True when a projected point lies inside the viewport rectangle (with an inset margin).
export function onScreen(point, viewport, inset = 0) {
  return !point.behind && point.x >= inset && point.y >= inset && point.x <= viewport.width - inset && point.y <= viewport.height - inset;
}
