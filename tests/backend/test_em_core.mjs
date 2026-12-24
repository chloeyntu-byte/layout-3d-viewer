// Regression tests for the EM overlay core: analytic checks of skin depth,
// rasterisation, the current solve, Biot-Savart fields and the Neumann
// inductance, plus coil recognition on the two synthetic examples.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as em from '../../public/src/analysis/em-core.js';
import { extractIsosurface } from '../../public/src/analysis/isosurface.js';
import { keepOutCheck, keepOutCsv, keepOutJson, resolveThresholdT, shapeSamplePoints } from '../../public/src/analysis/keepout.js';
import { createPassivesService, passiveRecord } from '../../public/src/analysis/passives.js';
import * as pn from '../../public/src/analysis/passive-names.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const results = [];
const record = (name, value, reference, limit) => {
  const error = value / reference - 1;
  results.push({ name, value, reference, error, limit });
  assert.ok(Math.abs(error) < limit, `${name}: ${value} vs ${reference} (error ${(error * 100).toFixed(2)}%, limit ${limit * 100}%)`);
};

// Generic sheet layer with the textbook copper value (no profile conductivity).
const layers = [{ name: 'MT', semantic: 'metal', zBottomUm: 5, zTopUm: 7, thicknessUm: 2, electrical: {} }];
const shape = (index, layer, ring, holes) => {
  const xs = ring.map((p) => p[0]); const ys = ring.map((p) => p[1]);
  return { index, layer, footprints: [ring], holes, bbox: { min: [Math.min(...xs), Math.min(...ys)], max: [Math.max(...xs), Math.max(...ys)] } };
};
const box = (x0, y0, x1, y1) => ({ min: [x0, y0], max: [x1, y1] });

// ---- skin depth / materials ------------------------------------------------
{
  const delta = em.skinDepthUm(1e9, 5.8e7);
  record('skin depth Cu 1 GHz (um)', delta, 2.0897, 1e-3);
  assert.equal(em.racOverRdc(0), 1);
  assert.ok(Math.abs(em.racOverRdc(1e-3) - 1) < 1e-3);
  assert.ok(Math.abs(em.racOverRdc(20) / 20 - 1) < 1e-6);
  assert.equal(em.skinDepthUm(0, 5.8e7), Infinity);
  assert.equal(em.layerConductivity({ name: 'M9', electrical: { conductivitySPerM: 4e7 } }).source, 'profile');
  const sheet = em.layerConductivity({ name: 'M9', thicknessUm: 2, electrical: { sheetResistanceOhmSq: 0.01 } });
  assert.ok(Math.abs(sheet.sigma - 5e7) < 1);
  assert.equal(em.layerConductivity({ name: 'AP' }).material, 'aluminium');
  assert.equal(em.layerConductivity({ name: 'RDL_TOP' }).material, 'aluminium');
  assert.equal(em.layerConductivity({ name: 'METAL9' }).material, 'copper');
  assert.equal(em.layerConductivity({ name: 'M9' }, { M9: 3e7 }).source, 'user');
  const table = em.skinTable([
    { name: 'M1', semantic: 'metal', zBottomUm: 0, zTopUm: 0.2 },
    { name: 'M9', semantic: 'metal', zBottomUm: 6, zTopUm: 9.4 },
    { name: 'V1', semantic: 'via', zBottomUm: 0.2, zTopUm: 0.4 },
  ], 10e9);
  assert.deepEqual(table.map((row) => row.name), ['M9', 'M1']);
  assert.equal(table[0].regime, 'skin');
  assert.ok(table[0].tOverDelta > 4 && table[0].assumed);
}

// ---- rasterisation -----------------------------------------------------------
{
  const grid = { x0: 0, y0: 0, h: 0.5, nx: 40, ny: 40 };
  let count = 0;
  em.rasterizeShape(shape(0, 'MT', [[1, 1], [11, 1], [11, 6], [1, 6]]), grid, () => { count += 1; });
  assert.equal(count, 20 * 10, 'rectangle cell count');
  count = 0;
  const outer = [[0, 0], [20, 0], [20, 20], [0, 20]];
  const hole = [[5, 5], [15, 5], [15, 15], [5, 15]];
  em.rasterizeShape(shape(0, 'MT', outer, [hole]), grid, () => { count += 1; });
  assert.equal(count, 1600 - 400, 'polygon with a hole');
  assert.ok(em.pointInRings([outer, hole], 2, 2) && !em.pointInRings([outer, hole], 10, 10));
}

// ---- straight wire: R_dc and B = mu0 I / (2 pi r) -------------------------------
{
  const L = 2000; const W = 4;
  const wire = [shape(0, 'MT', [[-L / 2, -W / 2], [L / 2, -W / 2], [L / 2, W / 2], [-L / 2, W / 2]])];
  const ports = [{ name: 'A', layer: 'MT', bbox: box(-L / 2, -W / 2, -L / 2 + 0.01, W / 2) },
    { name: 'B', layer: 'MT', bbox: box(L / 2 - 0.01, -W / 2, L / 2, W / 2) }];
  const result = em.analyzeCoil(wire, layers, ports, { targetUnknowns: 30000, computeInductance: false });
  record('straight wire R_dc (ohm)', result.resistanceOhm, L * 1e-6 / (5.8e7 * W * 1e-6 * 2e-6), 0.01);
  for (const r of [10, 20, 50]) {
    const B = em.fieldAt(result.elements, 0, r, 6);
    record(`straight wire |B| at r=${r} um (T)`, Math.hypot(...B), em.MU0 / (2 * Math.PI * r * 1e-6), 0.03);
  }
  assert.ok(result.residual < 1e-7);
  // Binned sources for volumes keep the total moment and the field.
  const spec = em.volumeSpec({ min: [-200, -30], max: [200, 30] }, { nx: 40, ny: 12, nz: 8, zCenterUm: 6, expand: 0.2 });
  const binned = em.volumeElements(result.cells, spec);
  assert.ok(binned.length < result.cells.length / 20);
  const total = (rows) => { let px = 0; for (let o = 3; o < rows.length; o += 7) px += rows[o]; return px; };
  assert.ok(Math.abs(total(binned) / total(result.cells) - 1) < 1e-9);
  const near = Math.hypot(...em.fieldAt(binned, 0, 20, 6));
  record('straight wire |B| at r=20 um from volume sources (T)', near, em.MU0 / (2 * Math.PI * 20e-6), 0.03);
}

// ---- circular ring: centre field, inductance, CG convergence --------------------------
function ringShape(R, w, gapDeg = 4, segments = 256) {
  const g = gapDeg * Math.PI / 180;
  const points = [];
  for (let k = 0; k <= segments; k += 1) { const a = g / 2 + (2 * Math.PI - g) * k / segments; points.push([(R + w / 2) * Math.cos(a), (R + w / 2) * Math.sin(a)]); }
  for (let k = segments; k >= 0; k -= 1) { const a = g / 2 + (2 * Math.PI - g) * k / segments; points.push([(R - w / 2) * Math.cos(a), (R - w / 2) * Math.sin(a)]); }
  return points;
}
{
  const R = 50; const w = 4; const g = 2 * Math.PI / 180;
  const ring = [shape(0, 'MT', ringShape(R, w))];
  const ports = [
    { name: 'A', layer: 'MT', bbox: box(R * Math.cos(g) - w, R * Math.sin(g) - 0.6, R * Math.cos(g) + w, R * Math.sin(g) + 0.6) },
    { name: 'B', layer: 'MT', bbox: box(R * Math.cos(g) - w, -R * Math.sin(g) - 0.6, R * Math.cos(g) + w, -R * Math.sin(g) + 0.6) },
  ];
  const result = em.analyzeCoil(ring, layers, ports, { targetUnknowns: 20000 });
  assert.ok(result.iterations < 40, `multigrid CG took ${result.iterations} iterations`);
  assert.ok(result.residual < 1e-7);
  record('ring centre Bz (T)', em.fieldAt(result.elements, 0, 0, 6)[2], em.MU0 / (2 * R * 1e-6), 0.05);
  // Thin flat strip loop: L = mu0 R (ln(8R/GMD) - 2), GMD = 0.2235 w (sheet) or 0.2235 (w + t).
  const sheet = em.MU0 * R * 1e-6 * (Math.log(8 * R / (0.2235 * w)) - 2);
  const bar = em.MU0 * R * 1e-6 * (Math.log(8 * R / (0.2235 * (w + 2))) - 2);
  record('ring inductance vs sheet formula (H)', result.inductanceH, sheet, 0.1);
  record('ring inductance vs thick-strip formula (H)', result.inductanceH, bar, 0.2);
  // Annulus sector resistance: theta / (sigma t ln(ro/ri)).
  const theta = 2 * Math.PI * (1 - 4 / 360);
  record('ring R_dc (ohm)', result.resistanceOhm, theta / (5.8e7 * 2e-6 * Math.log((R + w / 2) / (R - w / 2))), 0.05);
  // The Jacobi path solves the same system.
  const net = em.buildConductorGrid(ring, layers, { h: 0.8 });
  const a = em.portCells(net, ports[0]); const b = em.portCells(net, ports[1]);
  const mg = em.solvePotential(net, a, b, { tolerance: 1e-9 });
  const jac = em.solvePotential(net, a, b, { tolerance: 1e-9, preconditioner: 'jacobi' });
  assert.ok(Math.abs(mg.resistanceOhm / jac.resistanceOhm - 1) < 1e-6);
  assert.ok(mg.iterations * 10 < jac.iterations, `multigrid ${mg.iterations} vs Jacobi ${jac.iterations}`);
  // Field volume: the node at the centre matches fieldAt.
  const spec = em.volumeSpec(result.net && { min: [-60, -60], max: [60, 60] }, { nx: 5, ny: 5, nz: 3, zCenterUm: 6, expand: 0 });
  const volume = em.fieldVolume(result.elements, spec);
  const centre = ((1 * 5 + 2) * 5 + 2) * 3;
  assert.ok(Math.abs(volume[centre + 2] / em.fieldAt(result.elements, 0, 0, 6)[2] - 1) < 1e-5);
}

// ---- recognition on the examples ----------------------------------------------------------
function loadExample(name) {
  const data = JSON.parse(readFileSync(join(root, 'examples', name), 'utf8'));
  const stack = data.layers.map((l) => ({ ...l, thicknessUm: l.zTopUm - l.zBottomUm, electrical: {} }));
  const shapes = data.shapes.map((s, index) => ({ index, layer: s.layer, net: s.net, hierPath: s.hierPath, bbox: s.bbox, footprints: [s.points] }));
  const pins = data.pins.map((p) => ({ name: p.name, layer: p.layer, bbox: p.worldBBox, hierPath: p.hierPath }));
  return { data, layers: stack, shapes, pins };
}
{
  const example = loadExample('octagon-inductor.json');
  const coils = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: example.pins });
  assert.equal(coils.length, 1, 'the M1 guard ring is not a coil');
  const coil = coils[0];
  assert.deepEqual(coil.ports.map((p) => p.name).sort(), ['P1', 'P2']);
  assert.deepEqual([...coil.layers].sort(), ['M5', 'M6']);
  assert.ok(Math.abs(coil.turns - 2.5) < 0.3, `turns ${coil.turns}`);
  assert.ok(coil.confidence >= 0.9);
  const own = example.shapes.filter((s) => coil.shapeIndices.includes(s.index));
  assert.equal(own.filter((s) => s.layer === 'V5').length, 4, 'underpass vias belong to the coil');
  const result = em.analyzeCoil(own, example.layers, coil.ports, { targetUnknowns: 20000 });
  const mohan = em.mohanInductanceH({ turns: coil.turns, outerUm: coil.outerUm, innerUm: coil.innerUm });
  assert.ok(result.inductanceH > 0.3e-9 && result.inductanceH < 0.7e-9, `L ${result.inductanceH}`);
  assert.ok(Math.abs(result.inductanceH / mohan - 1) < 0.35, `L ${result.inductanceH} vs current-sheet ${mohan}`);
  results.push({ name: 'octagon example L vs current-sheet formula (H, info)', value: result.inductanceH, reference: mohan, error: result.inductanceH / mohan - 1, limit: 0.35 });
  // Independent model: the generator's centreline as filaments with a GMD-regularised Neumann sum.
  const centre = [];
  for (let k = 0; k <= 20; k += 1) { const a = (22.5 + 45 * k) * Math.PI / 180; const r = 52 - 2 * k; centre.push([r * Math.cos(a), r * Math.sin(a), 5.6]); }
  const end = centre[centre.length - 1];
  const route = [...centre, [end[0], end[1], 4.3], [63, end[1], 4.3]];
  const pieces = [];
  route.slice(0, -1).forEach((a, i) => {
    const b = route[i + 1];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.5));
    const gmd = 0.2235 * (6 + (i < 20 ? 1.2 : 0.6));
    for (let k = 0; k < n; k += 1) {
      const t = (k + 0.5) / n;
      pieces.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, (b[0] - a[0]) / n, (b[1] - a[1]) / n, (b[2] - a[2]) / n, gmd]);
    }
  });
  let filament = 0;
  for (const p of pieces) for (const q of pieces) {
    const dot = p[3] * q[3] + p[4] * q[4] + p[5] * q[5];
    if (dot) filament += dot / Math.sqrt((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2 + Math.max(p[6], q[6]) ** 2);
  }
  record('octagon example L vs centreline filament model (H)', result.inductanceH, 1e-13 * filament, 0.1);
  // Without pins the two ends of the longest path become the ports.
  const auto = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: [] })[0];
  assert.deepEqual(auto.ports.map((p) => p.source), ['auto', 'auto']);
  const near = (port, pin) => {
    const pb = example.pins.find((p) => p.name === pin).bbox;
    const cx = 0.5 * (port.bbox.min[0] + port.bbox.max[0]); const cy = 0.5 * (port.bbox.min[1] + port.bbox.max[1]);
    return Math.hypot(cx - 0.5 * (pb.min[0] + pb.max[0]), cy - 0.5 * (pb.min[1] + pb.max[1])) < 8;
  };
  assert.ok((near(auto.ports[0], 'P1') && near(auto.ports[1], 'P2')) || (near(auto.ports[0], 'P2') && near(auto.ports[1], 'P1')), JSON.stringify(auto.ports));
  const autoResult = em.analyzeCoil(own, example.layers, auto.ports, { targetUnknowns: 20000 });
  assert.ok(Math.abs(autoResult.resistanceOhm / result.resistanceOhm - 1) < 0.05);
  // Packed transfer to the worker keeps the shapes and the recognition result.
  const packer = em.createShapePacker();
  for (const shape of example.shapes) packer.add({ ...shape, group: shape.layer === 'M1' ? 'X/GUARD' : '' });
  const packed = packer.finish();
  assert.ok(packed.meta instanceof Int32Array && packed.coords instanceof Float64Array);
  const unpacked = em.unpackShapes(packed);
  assert.equal(unpacked.length, example.shapes.length);
  assert.deepEqual(unpacked[0].footprints, example.shapes[0].footprints);
  assert.equal(unpacked.find((shape) => shape.layer === 'M1').hierPath, 'X/GUARD');
  const again = em.recognizeCoils({ shapes: unpacked, layers: example.layers, pins: example.pins });
  assert.deepEqual(again.map((c) => [c.shapeIndices.slice().sort(), c.ports.map((p) => p.name)]), coils.map((c) => [c.shapeIndices.slice().sort(), c.ports.map((p) => p.name)]));
  assert.ok(again.stats.groups >= 2 && again.stats.screened >= 1);
  // Device metadata wins over the heuristic.
  const devices = [{ hierPath: 'OCT_IND/SPIRAL', kind: 'inductor', cell: 'SPIRAL', bbox: null }];
  const fromDevice = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: example.pins, devices });
  assert.equal(fromDevice[0].source, 'device');
}
{
  const example = loadExample('twin-coils.json');
  const coils = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: example.pins });
  assert.equal(coils.length, 2, 'two windings, no victim wires');
  const portNames = coils.map((c) => c.ports.map((p) => p.name).sort().join(',')).sort();
  assert.deepEqual(portNames, ['A1,A2', 'B1,B2']);
  const fields = []; let spec = null;
  const bbox = { min: [-110, -45], max: [130, 50] };
  for (const coil of coils.sort((p, q) => p.center[0] - q.center[0])) {
    const own = example.shapes.filter((s) => coil.shapeIndices.includes(s.index));
    const result = em.analyzeCoil(own, example.layers, coil.ports, { targetUnknowns: 8000, computeInductance: false });
    spec = em.volumeSpec(bbox, { nx: 16, ny: 12, nz: 8, zCenterUm: 5.6, expand: 1 });
    fields.push(em.fieldVolume(result.elements, spec));
  }
  const inPhase = em.combineMagnitude(fields, [1, 1], [0, 0]);
  const antiPhase = em.combineMagnitude(fields, [1, 1], [0, Math.PI]);
  // Far field: the top plane of the volume, ~240 um above the coils.
  const plane = spec.xs.length * spec.ys.length;
  let sumIn = 0; let sumAnti = 0;
  for (let i = inPhase.length - plane; i < inPhase.length; i += 1) { sumIn += inPhase[i]; sumAnti += antiPhase[i]; }
  assert.ok(sumAnti < 0.5 * sumIn, `anti-phase far field ${sumAnti} vs in-phase ${sumIn}`);
  results.push({ name: 'twin coils far-field anti/in-phase (info)', value: sumAnti / sumIn, reference: 1, error: sumAnti / sumIn - 1, limit: 0.5 });
  const exclude = new Set(coils.flatMap((c) => c.shapeIndices));
  const affected = em.affectedShapes(spec, inPhase, example.shapes, example.layers, { exclude, thresholdT: 1e-4 });
  assert.ok(affected.length >= 3 && affected.every((row) => row.hierPath.endsWith('/NEIGHBOURS')));
}

// ---- iso-surface: sphere of radius 9 cells -------------------------------------------------
{
  const n = 25; const values = new Float32Array(n * n * n);
  for (let k = 0; k < n; k += 1) for (let j = 0; j < n; j += 1) for (let i = 0; i < n; i += 1) {
    values[(k * n + j) * n + i] = -Math.hypot(i - 12, j - 12, k - 12);
  }
  const surface = extractIsosurface(values, n, n, n, -9);
  assert.ok(surface.triangles > 500 && !surface.truncated);
  let area = 0; let worst = 0;
  const p = surface.positions;
  for (let t = 0; t < p.length; t += 9) {
    const ux = p[t + 3] - p[t]; const uy = p[t + 4] - p[t + 1]; const uz = p[t + 5] - p[t + 2];
    const vx = p[t + 6] - p[t]; const vy = p[t + 7] - p[t + 1]; const vz = p[t + 8] - p[t + 2];
    area += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  for (let v = 0; v < p.length; v += 3) worst = Math.max(worst, Math.abs(Math.hypot(p[v] - 12, p[v + 1] - 12, p[v + 2] - 12) - 9));
  assert.ok(worst < 0.1, `iso vertices off the sphere by ${worst}`);
  record('iso-surface sphere area (cells^2)', area, 4 * Math.PI * 81, 0.05);
}

// ---- generality: names never matter ---------------------------------------------------------------
{
  assert.equal(em.coilKindOf('xfmr'), 'transformer');
  assert.equal(em.coilKindOf('IND_SYM'), 'inductor');
  assert.equal(em.coilKindOf('mos'), null);
  assert.equal(em.coilKindOf('indexer'), null);
  assert.equal(em.coilKindOf('loop', { inductor: ['loop'] }), 'inductor');
  assert.equal(em.layerConductivity({ name: 'X1', electrical: { material: 'Al' } }).source, 'material');
  assert.equal(em.layerConductivity({ name: 'X1', electrical: { material: 'Al' } }).material, 'aluminium');
  assert.equal(em.layerConductivity({ name: 'AP' }).source, 'name', 'name guess is the last resort and flagged');
  assert.equal(em.layerConductivity({ name: 'AP', electrical: { material: 'copper' } }).material, 'copper');
  // The octagon example with every layer renamed recognises the same coil.
  const example = loadExample('octagon-inductor.json');
  const rename = new Map(example.layers.map((layer, i) => [layer.name, `Q${7 - i}X`]));
  const layers = example.layers.map((layer) => ({ ...layer, name: rename.get(layer.name),
    lowerLayer: layer.lowerLayer && rename.get(layer.lowerLayer), upperLayer: layer.upperLayer && rename.get(layer.upperLayer) }));
  const shapes = example.shapes.map((shape) => ({ ...shape, layer: rename.get(shape.layer) }));
  const pins = example.pins.map((pin) => ({ ...pin, layer: rename.get(pin.layer) }));
  const renamed = em.recognizeCoils({ shapes, layers, pins });
  const original = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: example.pins });
  assert.deepEqual(renamed.map((c) => c.shapeIndices.slice().sort()), original.map((c) => c.shapeIndices.slice().sort()));
  // Stacked transformer on an unusual stack: same windings from the heuristic and from the 'xfmr' device kind.
  const xf = loadExample('stacked-transformer.json');
  xf.layers.forEach((layer, i) => { layer.electrical = xf.data.layers[i].electrical || {}; });
  const devices = Object.entries(xf.data.deviceScopes).map(([hierPath, scope]) => ({ hierPath, kind: scope.kind }));
  const heuristic = em.recognizeCoils({ shapes: xf.shapes, layers: xf.layers, pins: xf.pins });
  const declared = em.recognizeCoils({ shapes: xf.shapes, layers: xf.layers, pins: xf.pins, devices });
  assert.equal(heuristic.length, 2);
  assert.deepEqual(declared.map((c) => [c.source, c.kind]), [['device', 'transformer'], ['device', 'transformer']]);
  assert.deepEqual(declared.map((c) => c.ports.map((p) => p.name).sort().join()).sort(), ['P1,P2', 'S1,S2']);
  assert.deepEqual(heuristic.map((c) => c.shapeIndices.slice().sort()).sort(), declared.map((c) => c.shapeIndices.slice().sort()).sort());
  assert.equal(em.skinTable(xf.layers, 5e9)[0].sigmaSource, 'material');

  // ---- field regions: isolated coils get their own block, coupled ones merge -----------------------
  const coil = (x, size = 100) => ({ bbox: { min: [x, 0], max: [x + size, size] }, outerUm: size });
  assert.equal(em.fieldRegions([coil(0), coil(150)]).length, 1, 'neighbours whose expanded boxes meet merge');
  assert.equal(em.fieldRegions([coil(0), coil(1000)]).length, 2, 'distant coils stay separate');
  assert.equal(em.fieldRegions([coil(0), coil(1000)], { k: 10 })[0].factor, 2, 'k is capped');
  const region = em.fieldRegions([coil(0)], { k: 0.5 })[0];
  assert.deepEqual(region.bbox, { min: [-50, -50], max: [150, 150] });

  // ---- passives service -------------------------------------------------------------------------
  const record = passiveRecord({ ...declared[0], key: 'k1' }, xf.layers);
  assert.equal(record.kind, 'transformer');
  assert.equal(record.source, 'device');
  assert.deepEqual(record.zUm, [2.0, 9.2]);
  assert.ok(record.ports.every((port) => port.at && Number.isFinite(port.at.x)));
  assert.ok(record.ports.some((port) => port.pin?.name === 'P1'));
  const service = createPassivesService(async () => declared, () => xf.layers);
  assert.equal((await service.list()).length, 2);
  assert.equal((await service.containing(declared[1].shapeIndices[0])).ports.map((p) => p.name).sort().join(), 'S1,S2');
  assert.equal(await service.containing(-5), null);
}

// ---- keep-out check (octagon: guard ring and lead flags; twin coils: neighbours) -------------------------
{
  for (const name of ['octagon-inductor.json', 'twin-coils.json']) {
    const example = loadExample(name);
    const coils = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: example.pins });
    const regions = em.fieldRegions(coils).map((block) => {
      const members = block.members.map((i) => coils[i]);
      const spec = em.volumeSpec(block.bbox, { nx: 24, ny: 24, nz: 12, zCenterUm: 5.6, zHalfUm: 60, expand: 0 });
      const fields = members.map((member) => {
        const own = example.shapes.filter((shape) => member.shapeIndices.includes(shape.index));
        const result = em.analyzeCoil(own, example.layers, member.ports, { targetUnknowns: 6000, computeInductance: false });
        return em.fieldVolume(em.volumeElements(result.cells, spec), spec);
      });
      return { spec, magnitude: em.combineMagnitude(fields, members.map(() => 1), members.map(() => 0)) };
    });
    const peak = Math.max(...regions.map((r) => em.percentile(r.magnitude, 0.995)));
    const coilShapes = example.shapes.filter((shape) => coils.some((c) => c.shapeIndices.includes(shape.index)));
    const thresholdT = resolveThresholdT({ kind: 'dB', value: 40 }, peak);
    assert.ok(Math.abs(thresholdT / peak - 0.01) < 1e-9);
    assert.ok(Math.abs(resolveThresholdT({ kind: 'A/m', value: 1000 }, peak) - 1000 * em.MU0) < 1e-15);
    const base = { regions, shapes: example.shapes, layers: example.layers, coilShapes, coils, thresholdT };
    const result = keepOutCheck(base);
    assert.ok(result.entries.length >= 1 && result.checked >= result.entries.length);
    assert.ok(result.entries.every((e) => e.maxB >= thresholdT && e.indices.every((i) => !coilShapes.some((c) => c.index === i))));
    assert.ok(result.entries.every((e, i, all) => i === 0 || all[i - 1].maxB >= e.maxB), 'sorted by |B|');
    if (name === 'octagon-inductor.json') {
      const guard = result.entries.find((e) => e.scope === 'OCT_IND/GUARD');
      assert.ok(guard && guard.flags.includes('guard-ring'), JSON.stringify(result.entries.map((e) => [e.scope, e.flags])));
      assert.equal(keepOutCheck({ ...base, filters: { ignoreGuardRings: true } }).entries.length, result.entries.length - 1);
    } else {
      const byNet = keepOutCheck({ ...base, groupBy: 'net' });
      assert.ok(byNet.entries.some((e) => e.kind === 'net' && e.scope === 'VBIAS'), JSON.stringify(byNet.entries.map((e) => e.scope)));
      const csv = keepOutCsv(byNet, { unit: 'uT', context: { layout: 'twin' } });
      assert.ok(csv.startsWith('# layout: twin\n# threshold_uT:') && csv.split('\n').length >= byNet.entries.length + 3);
      assert.equal(JSON.parse(keepOutJson(byNet)).entries.length, byNet.entries.length);
      assert.equal(keepOutCheck({ ...base, filters: { search: 'zzz' } }).entries.length, 0);
    }
  }
  // Active-device filter on the stacked transformer: the 'mos' block counts, the bias line does not.
  {
    const xf = loadExample('stacked-transformer.json');
    const devices = Object.entries(xf.data.deviceScopes).map(([hierPath, scope]) => ({ hierPath, kind: scope.kind }));
    const coils = em.recognizeCoils({ shapes: xf.shapes, layers: xf.layers, pins: xf.pins, devices });
    const block = em.fieldRegions(coils)[0];
    const spec = em.volumeSpec(block.bbox, { nx: 24, ny: 24, nz: 12, zCenterUm: 7, zHalfUm: 60, expand: 0 });
    const fields = coils.map((coil) => {
      const own = xf.shapes.filter((shape) => coil.shapeIndices.includes(shape.index));
      const result = em.analyzeCoil(own, xf.layers, coil.ports, { targetUnknowns: 6000, computeInductance: false });
      return em.fieldVolume(em.volumeElements(result.cells, spec), spec);
    });
    const magnitude = em.combineMagnitude(fields, [1, 1], [0, 0]);
    const coilShapes = xf.shapes.filter((shape) => coils.some((c) => c.shapeIndices.includes(shape.index)));
    const base = { regions: [{ spec, magnitude }], shapes: xf.shapes, layers: xf.layers, coilShapes, coils, devices, thresholdT: 0 };
    const all = keepOutCheck(base).entries;
    const active = keepOutCheck({ ...base, filters: { activeOnly: true } }).entries;
    assert.ok(all.some((e) => e.scope === 'RF_DEMO/BIAS') && all.some((e) => e.scope === 'RF_DEMO/AMP'), JSON.stringify(all.map((e) => e.scope)));
    assert.deepEqual(active.map((e) => e.scope), ['RF_DEMO/AMP']);
    assert.equal(keepOutCheck({ ...base, groupBy: 'device' }).entries.find((e) => e.kind === 'device')?.deviceKind, 'mos');
    assert.ok(keepOutCheck({ ...base, filters: { layers: ['GP'] } }).entries.every((e) => e.layers.join() === 'GP'));
  }
  const points = shapeSamplePoints({ bbox: { min: [0, 0], max: [10, 2] }, footprints: [[[0, 0], [10, 0], [10, 2], [0, 2]]] });
  assert.ok(points.length >= 9 && points.some(([x, y]) => x === 10 && y === 2), 'corners are sampled');
}

// ---- passives by name ---------------------------------------------------------------------------------------
{
  assert.deepEqual(pn.nameTokens('IND_TANK2'), ['ind', 'tank', '2']);
  assert.deepEqual(pn.nameTokens('XFMRCore'), ['xfmr', 'core']);
  assert.deepEqual(pn.nameTokens('octagonalInductor'), ['octagonal', 'inductor']);
  for (const name of ['inductor', 'IND_TANK', 'ind_tail3', 'SpiralInd', 'COIL_A', 'Stacked_Transformer', 'xfmer', 'BALUN2', 'Passive_TOP', 'L_TANK', 'octagonalInductor', 'differential_inductor', 'coplanar_transformer']) {
    assert.ok(pn.passiveNameMatch(name, pn.DEFAULT_PASSIVE_PATTERNS), `${name} should match`);
  }
  for (const name of ['index_reg', 'BIND_CELL', 'windmill', 'window', 'kind', 'Indicator', 'COILS', 'seal_ring', 'mos']) {
    assert.equal(pn.passiveNameMatch(name, pn.DEFAULT_PASSIVE_PATTERNS), null, `${name} must not match`);
  }
  assert.equal(pn.passiveKind(['RF_XFMR_1'], pn.DEFAULT_PASSIVE_PATTERNS), 'transformer');
  assert.equal(pn.passiveKind(['L_TANK'], pn.DEFAULT_PASSIVE_PATTERNS), 'inductor');
  const table = pn.parsePassivePatterns('coil LX_* !COIL_TEST*\ntransformer: trafo');
  assert.deepEqual(table, { include: ['coil', 'LX_*'], exclude: ['COIL_TEST*'], transformer: ['trafo'] });
  assert.ok(pn.passiveNameMatch('lx_main', table) && !pn.passiveNameMatch('COIL_TEST2', table) && pn.passiveNameMatch('my_coil', table));
  assert.deepEqual(pn.parsePassivePatterns(pn.formatPassivePatterns(table)), table);

  const run = (name, mutate = (d) => d, manual = []) => {
    const example = loadExample(name);
    mutate(example);
    example.layers.forEach((layer, i) => { layer.electrical = example.data.layers[i]?.electrical || {}; });
    const modules = pn.passiveModules({ instances: example.data.instances, deviceScopes: example.data.deviceScopes, topCell: example.data.cell, manual });
    const inside = (path, m) => m.hierPath === '' || path === m.hierPath || String(path || '').startsWith(`${m.hierPath}/`);
    const result = pn.passiveCoils(modules, (m) => example.shapes.filter((s) => inside(s.hierPath, m)), (m) => example.pins.filter((p) => inside(p.hierPath, m)), example.layers);
    return { modules, ...result };
  };
  const ports = (coil) => coil.ports.map((p) => p.name).sort().join();
  // Whole layout = one passive (top cell name); the guard ring is a shield.
  let r = run('octagon-inductor.json');
  assert.deepEqual(r.modules.map((m) => [m.hierPath, m.source]), [['', 'name']]);
  assert.deepEqual(r.coils.map(ports), ['P1,P2']);
  assert.equal(r.coils[0].shapeIndices.length, 6);
  assert.ok(r.others.length >= 1 && r.others.every((o) => o.role !== undefined));
  // Two modules by instance names; the look-alike NEIGHBOURS module is not one.
  r = run('twin-coils.json');
  assert.deepEqual(r.modules.map((m) => m.hierPath).sort(), ['TWIN_COILS/COIL_A', 'TWIN_COILS/COIL_B']);
  assert.deepEqual(r.coils.map(ports).sort(), ['A1,A2', 'B1,B2']);
  // Device kind 'xfmr': two windings of one transformer.
  r = run('stacked-transformer.json');
  assert.deepEqual(r.modules.map((m) => [m.hierPath, m.kind, m.source]), [['RF_DEMO/XF', 'transformer', 'device']]);
  assert.deepEqual(r.coils.map((c) => [c.kind, ports(c)]).sort(), [['transformer', 'P1,P2'], ['transformer', 'S1,S2']]);
  // Long leads: the leads belong to the winding, the tap pins at their ends are the ports.
  r = run('inductor-long-leads.json');
  assert.deepEqual(r.coils.map(ports), ['P1,P2']);
  assert.equal(r.coils[0].shapeIndices.length, 8);
  // Coil in a circuit: P/N are the ports (VDD is a tap), the guard ring has one pin, the shield fingers none;
  // the amplifier, the seal ring and the look-alike names are not passives.
  r = run('coil-in-circuit.json');
  assert.deepEqual(r.modules.map((m) => m.hierPath), ['RX_DEMO/TANK0']);
  assert.deepEqual(r.coils.map(ports), ['N,P']);
  assert.ok(r.coils[0].extraPins.some((p) => p.name === 'VDD'), 'the centre tap is listed as an extra pin');
  assert.equal(r.others.filter((o) => o.role === 'single-pin').length, 1);
  assert.equal(r.others.filter((o) => o.role === 'shield').length, 16);
  // No pins at all: the conductor on the module's thickest metal is the winding, its ports guessed.
  r = run('coil-in-circuit.json', (e) => { e.pins = []; });
  assert.equal(r.coils.length, 1);
  assert.ok(r.coils[0].portsGuessed && r.coils[0].ports.every((p) => p.source === 'auto'));
  assert.ok(r.coils[0].layers.includes('M6') && r.others.every((o) => o.role === 'shield'));
  // Nothing named like a passive: no module at all.
  r = run('hierarchy-demo.json');
  assert.equal(r.modules.length, 0);
  // Manual list: excluding a matched module, adding one, a user module inside a matched one replaces it.
  r = run('twin-coils.json', undefined, [{ type: 'exclude', hierPath: 'TWIN_COILS/COIL_B' }, { type: 'module', hierPath: 'TWIN_COILS/NEIGHBOURS', kind: 'inductor' }]);
  assert.deepEqual(r.modules.map((m) => [m.hierPath, m.source]).sort(), [['TWIN_COILS/COIL_A', 'name'], ['TWIN_COILS/NEIGHBOURS', 'user']]);
  r = run('octagon-inductor.json', undefined, [{ type: 'module', hierPath: 'OCT_IND/SPIRAL', kind: 'transformer' }]);
  assert.deepEqual(r.modules.map((m) => [m.hierPath, m.kind, m.source]), [['OCT_IND/SPIRAL', 'transformer', 'user']]);
  // Patterns from a profile-style table.
  const custom = pn.passiveModules({ instances: [{ hierPath: 'T/LX_MAIN', master: { cell: 'BLOCK7' } }, { hierPath: 'T/COIL_TEST1', master: { cell: 'X' } }], topCell: 'T', patterns: table });
  assert.deepEqual(custom.map((m) => m.hierPath), ['T/LX_MAIN']);
  // Passives record carries the 'name' source.
  assert.equal(passiveRecord({ ...run('twin-coils.json').coils[0], key: 'k' }, loadExample('twin-coils.json').layers).source, 'name');

  // One shape's module from its own ancestors only == the module the whole-layout match puts it in.
  assert.deepEqual(pn.ancestorPaths('A/B/C'), ['', 'A', 'A/B', 'A/B/C']);
  assert.deepEqual(pn.ancestorPaths(''), ['']);
  const lists = {
    'twin-coils.json': [[], [{ type: 'exclude', hierPath: 'TWIN_COILS/COIL_B' }, { type: 'module', hierPath: 'TWIN_COILS/NEIGHBOURS', kind: 'inductor' }]],
    'octagon-inductor.json': [[], [{ type: 'module', hierPath: 'OCT_IND/SPIRAL', kind: 'transformer' }], [{ type: 'exclude', hierPath: '' }]],
    'stacked-transformer.json': [[]], 'coil-in-circuit.json': [[]], 'hierarchy-demo.json': [[]],
  };
  let checked = 0;
  for (const [name, manuals] of Object.entries(lists)) {
    const { data } = loadExample(name);
    const byPath = new Map(data.instances.map((i) => [i.hierPath, i]));
    for (const manual of manuals) {
      const all = pn.passiveModules({ instances: data.instances, deviceScopes: data.deviceScopes, topCell: data.cell, manual });
      const index = new Map(all.map((m, k) => [m.hierPath, k]));
      const paths = new Set([...data.shapes.map((s) => String(s.hierPath || '')), ...data.instances.map((i) => i.hierPath)]);
      for (const path of paths) {
        const one = pn.passiveModuleOf(path, { instanceAt: (p) => byPath.get(p) || null, deviceScopes: data.deviceScopes, topCell: data.cell, manual });
        const k = pn.moduleIndexOf(path, index);
        assert.deepEqual(one && [one.hierPath, one.kind, one.source], k >= 0 ? [all[k].hierPath, all[k].kind, all[k].source] : null, `${name} ${path} ${JSON.stringify(manual)}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 20);
  assert.equal(pn.moduleIndexOf('A/B', new Map()), -1);
  assert.equal(pn.moduleIndexOf('A/B/C', new Map([['A/B', 3]])), 3);
  assert.equal(pn.moduleIndexOf('A/BC', new Map([['A/B', 3]])), -1);
  assert.equal(pn.moduleIndexOf('X', new Map([['', 0]])), 0);
}

// ---- a large pin-less module: no argument-spread limits, guessed windings capped ---------------------------------
{
  const big = [{ name: 'M1', semantic: 'metal', zBottomUm: 1, zTopUm: 2, thicknessUm: 1, electrical: {} }];
  const shapes = [];
  for (let k = 0; k < 150000; k += 1) {
    const x = (k % 500) * 4; const y = Math.floor(k / 500) * 4;
    shapes.push({ index: k, layer: 'M1', hierPath: '', bbox: { min: [x, y], max: [x + 1, y + 1] }, footprints: [[[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]]] });
  }
  const started = performance.now();
  const { windings, others } = pn.windingsOfModule({ hierPath: '', kind: 'inductor', source: 'name' }, shapes, big, []);
  assert.equal(windings.length, pn.MAX_GUESSED_WINDINGS);
  assert.equal(others.length, shapes.length - pn.MAX_GUESSED_WINDINGS);
  results.push({ name: 'pin-less module of 150k groups (ms, info)', value: performance.now() - started, reference: 1, error: 0, limit: 1 });
}

// ---- packing many shapes (buffers grow; finish() returns exact-length views) ----------------------------------
{
  const packer = em.createShapePacker();
  const ring = (k) => [[k, 0], [k + 1, 0], [k + 1, 1], [k, 1]];
  for (let k = 0; k < 5000; k += 1) packer.add({ index: k, layer: k % 2 ? 'm2' : 'M1', footprints: [ring(k)], holes: k % 7 ? [] : [ring(k + 0.25).map(([x, y]) => [x * 0.5, y * 0.5])], group: String(k % 3) });
  packer.add({ index: 9, layer: 'M1', footprints: [[[0, 0], [1, 1]]] }); // degenerate: skipped
  const packed = packer.finish();
  const shapes = em.unpackShapes(packed);
  assert.equal(shapes.length, 5000);
  assert.deepEqual(packed.layers, ['M1', 'M2']);
  assert.deepEqual(shapes[4999].footprints, [ring(4999)]);
  assert.equal(shapes[4999].hierPath, String(4999 % 3));
  assert.equal(shapes[7].holes.length, 1);
  assert.equal(packed.coords.length, 2 * shapes.reduce((n, s) => n + s.footprints[0].length + (s.holes?.[0]?.length || 0), 0));
}

// ---- module results cross to the page as typed arrays ---------------------------------------------------------
{
  const { packOthers, unpackOthers } = await import('../../public/src/extensions/em-field/compute.js');
  const modules = [{ hierPath: 'A' }, { hierPath: '' }];
  const others = [
    { shapeIndices: [3, 4, 9], pins: 0, role: 'shield', bbox: { min: [0, 1], max: [2, 3] }, module: 'A' },
    { shapeIndices: [], pins: 1, role: 'single-pin', bbox: { min: [-1, -1], max: [1, 1] }, module: '' },
    { shapeIndices: [7], pins: 0, role: 'shield', bbox: { min: [5, 5], max: [6, 6] }, module: 'A' },
  ];
  const packed = packOthers(others, modules);
  assert.ok(packed.indices instanceof Int32Array && packed.count === 3);
  assert.deepEqual(unpackOthers(packed, modules), others);
  assert.deepEqual(unpackOthers(packed, modules, 2, 3), [others[2]]);
}

// ---- passives service: containing() through a provider that does not list everything --------------------------
{
  const example = loadExample('twin-coils.json');
  const coils = em.recognizeCoils({ shapes: example.shapes, layers: example.layers, pins: example.pins });
  let listed = 0; const asked = [];
  const service = createPassivesService(async () => { listed += 1; return coils; }, () => example.layers,
    async (index) => { asked.push(index); return coils.find((c) => c.shapeIndices.includes(index)) || null; });
  assert.equal((await service.containing(coils[1].shapeIndices[0])).shapeIndices.length, coils[1].shapeIndices.length);
  assert.equal(await service.containing(-1), null);
  assert.equal(await service.containing(1e9), null);
  assert.equal(listed, 0, 'containing() does not list the whole layout');
  assert.deepEqual(asked, [coils[1].shapeIndices[0], 1e9]);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(service.list({ signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(service.containing(0, { signal: controller.signal }), { name: 'AbortError' });
}

// ---- the extension modules load without a DOM ---------------------------------------------
{
  const extension = await import('../../public/src/extensions/em-field/index.js');
  assert.equal(extension.id, 'em-field');
  assert.equal(typeof extension.activate, 'function');
  assert.equal(extension.formatField(2.5e-5), '25.0 µT');
  assert.equal(extension.formatField(1e3 * 4e-7 * Math.PI, 'A/m'), '1.00 kA/m');
  assert.equal(extension.formatFrequency(2.4e9), '2.4 GHz');
}

for (const row of results) {
  console.log(`  ${row.name.padEnd(52)} ${row.value.toExponential(4)}  ref ${row.reference.toExponential(4)}  error ${(row.error * 100).toFixed(2)}%`);
}
console.log('EM core regressions passed: skin depth, rasterisation, multigrid CG, R_dc, Biot-Savart, Neumann L, coil recognition');
