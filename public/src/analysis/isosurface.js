// Iso-surface extraction on a regular scalar grid by marching tetrahedra
// (six tetrahedra per cube around the 0-6 diagonal, so no case tables).
// Pure computation: positions and gradients are returned in grid-index space
// (i along x, j along y, k along z); the caller maps them to world space.

const CORNERS = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
const TETS = [[0, 5, 1, 6], [0, 1, 2, 6], [0, 2, 3, 6], [0, 3, 7, 6], [0, 7, 4, 6], [0, 4, 5, 6]];

// values: Float32Array nx*ny*nz (x fastest). Returns { positions, gradients,
// triangles } with Float32Array xyz triples per vertex (three per triangle).
export function extractIsosurface(values, nx, ny, nz, level, { maxTriangles = 400000 } = {}) {
  const at = (i, j, k) => values[(k * ny + j) * nx + i];
  const grad = (i, j, k, out, o) => {
    const i0 = Math.max(0, i - 1); const i1 = Math.min(nx - 1, i + 1);
    const j0 = Math.max(0, j - 1); const j1 = Math.min(ny - 1, j + 1);
    const k0 = Math.max(0, k - 1); const k1 = Math.min(nz - 1, k + 1);
    out[o] = (at(i1, j, k) - at(i0, j, k)) / Math.max(1, i1 - i0);
    out[o + 1] = (at(i, j1, k) - at(i, j0, k)) / Math.max(1, j1 - j0);
    out[o + 2] = (at(i, j, k1) - at(i, j, k0)) / Math.max(1, k1 - k0);
  };
  const positions = [];
  const gradients = [];
  const cornerValue = new Float64Array(8);
  const cornerPos = new Int32Array(24);
  const cornerGrad = new Float64Array(24);
  const inside = new Uint8Array(4);
  const emit = (a, b) => {
    // Interpolated vertex on the edge between tetrahedron corners a and b.
    const va = cornerValue[a]; const vb = cornerValue[b];
    const t = Math.abs(vb - va) > 1e-30 ? (level - va) / (vb - va) : 0.5;
    for (let c = 0; c < 3; c += 1) {
      positions.push(cornerPos[a * 3 + c] + t * (cornerPos[b * 3 + c] - cornerPos[a * 3 + c]));
      gradients.push(cornerGrad[a * 3 + c] + t * (cornerGrad[b * 3 + c] - cornerGrad[a * 3 + c]));
    }
  };
  let triangles = 0;
  for (let k = 0; k + 1 < nz; k += 1) {
    for (let j = 0; j + 1 < ny; j += 1) {
      for (let i = 0; i + 1 < nx; i += 1) {
        let any = 0; let all = 1;
        for (let c = 0; c < 8; c += 1) {
          const [di, dj, dk] = CORNERS[c];
          const v = at(i + di, j + dj, k + dk);
          cornerValue[c] = v;
          if (v >= level) any = 1; else all = 0;
        }
        if (!any || all) continue;
        for (let c = 0; c < 8; c += 1) {
          const [di, dj, dk] = CORNERS[c];
          cornerPos[c * 3] = i + di; cornerPos[c * 3 + 1] = j + dj; cornerPos[c * 3 + 2] = k + dk;
          grad(i + di, j + dj, k + dk, cornerGrad, c * 3);
        }
        for (const tet of TETS) {
          let count = 0;
          for (let q = 0; q < 4; q += 1) { inside[q] = cornerValue[tet[q]] >= level ? 1 : 0; count += inside[q]; }
          if (count === 0 || count === 4) continue;
          if (count === 1 || count === 3) {
            const lone = inside.indexOf(count === 1 ? 1 : 0);
            const others = [0, 1, 2, 3].filter((q) => q !== lone);
            for (const q of others) emit(tet[lone], tet[q]);
            triangles += 1;
          } else {
            const ins = [0, 1, 2, 3].filter((q) => inside[q]);
            const outs = [0, 1, 2, 3].filter((q) => !inside[q]);
            const [a, b] = ins.map((q) => tet[q]);
            const [c, d] = outs.map((q) => tet[q]);
            emit(a, c); emit(a, d); emit(b, d);
            emit(a, c); emit(b, d); emit(b, c);
            triangles += 2;
          }
          if (triangles >= maxTriangles) return finish(positions, gradients, triangles, true);
        }
      }
    }
  }
  return finish(positions, gradients, triangles, false);
}

function finish(positions, gradients, triangles, truncated) {
  return { positions: Float32Array.from(positions), gradients: Float32Array.from(gradients), triangles, truncated };
}
