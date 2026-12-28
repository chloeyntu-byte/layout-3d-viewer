// Records and batches: build plans, sliced preparation, commit, via LOD, layer transforms.
import * as THREE from '../../vendor/three.module.min.js';
import { excludedShape, shapeFootprints, footprintBBox, isAxisAlignedRectangle, prismBuffers, axisAlignedRectBBox } from '../geometry.js';
import { S, app } from './state.js';
import { byId, instancesToggle, loadingText, params, routingToggle, viaMerge, wireframeToggle } from './dom.js';
import { boxCenter, boxSize, clamp, niceStep } from './util.js';
import { currentTheme, styleSpec } from './theme.js';
import { axisRoot, connectorRoot, gridRoot, instanceRoot, pinRoot, routingRoot } from './scene-graph.js';
import { connectorSpan, inferConnectorLayerFromInstance, layerBaseY, layerIsConnector, layerVisualHeight, masterIdentity, normalizedLayerName, stackHeight, worldX, worldZ } from './layers.js';
import { beginFastMode, endFastModeSoon } from './motion.js';
import { baseLayerColor, clearGroup, createEdgeMaterial, createSurfaceMaterial, edgeAllowed, neverFades } from './materials.js';
import { BOX_EDGE_POSITIONS, BUILD_SLICE_MS, FALLBACK_RECORD_COLOR, INSTANCE_OVERLAY_COLOR, TILE_SPLIT_THRESHOLD, TILE_TARGET, allColorBatches, fillArrayWith, recordColorMemo } from './colors.js';
import { requestRender, updateCameraClipping } from './render-loop.js';

export const viaMergeOverrides = new Map();
let initialViaMergeOverride = params.has('viaMerge')
  ? clamp(Number(params.get('viaMerge')), 0, 5)
  : null;

export function clearLayoutScene() {
  clearGroup(routingRoot);
  clearGroup(connectorRoot);
  clearGroup(instanceRoot);
  clearGroup(pinRoot);
  clearGroup(gridRoot);
  clearGroup(axisRoot);
  S.routingLayerGroups = new Map();
  S.connectorLayerGroups = new Map();
  for (const batch of allColorBatches()) batch.disposed = true;
  recordColorMemo.batch = null;
  S.surfaceBatches = [];
  S.polygonBatches = [];
  S.connectorBatches = [];
  S.instanceBatch = null;
  S.edgeObjects = [];
  S.surfaceMaterials = new Set();
  S.shapeRecordIndex = [];
  S.routingRecordsByPath = new Map();
  S.connectorRecordsByPath = new Map();
  S.instanceRecordsByMaster = new Map();
  S.styledRecords = new Set();
  S.xrayRecords = new Set();
  S.pendingColorUploads = new Set();
  S.forceFullColorRefresh = true;
  S.lastColorBaseMode = 'normal';
  S.cachedVisibleRecords = -1;
  S.pickIndexSerial += 1;
  S.lastColorUpdateMs = 0;
  S.renderedPinMarkerCount = 0;
  S.selectedRenderRecord = null;
}

export function addRecordToPathIndex(index, path, record) {
  let list = index.get(path);
  if (!list) { list = []; index.set(path, list); }
  if (list[list.length - 1] !== record) list.push(record);
}

function setShapeRecord(index, shapeIndex, record) {
  if (!Number.isInteger(shapeIndex)) return;
  const current = index[shapeIndex];
  if (!current) index[shapeIndex] = record;
  else if (Array.isArray(current)) current.push(record);
  else index[shapeIndex] = [current, record];
}

// Box transforms, written straight into instanceMatrix arrays (column-major scale + translation).
function writeBoxMatrix(array, offset, sizeX, sizeY, sizeZ, x, y, z) {
  array[offset] = sizeX; array[offset + 1] = 0; array[offset + 2] = 0; array[offset + 3] = 0;
  array[offset + 4] = 0; array[offset + 5] = sizeY; array[offset + 6] = 0; array[offset + 7] = 0;
  array[offset + 8] = 0; array[offset + 9] = 0; array[offset + 10] = sizeZ; array[offset + 11] = 0;
  array[offset + 12] = x; array[offset + 13] = y; array[offset + 14] = z; array[offset + 15] = 1;
}

function shapeMatrix(record, target = new THREE.Matrix4()) {
  const size = boxSize(record.bbox);
  const center = boxCenter(record.bbox);
  writeBoxMatrix(target.elements, 0, size.x, 1, size.y, worldX(center.x), 0.5, worldZ(center.y));
  return target;
}

function connectorMatrix(record, target = new THREE.Matrix4()) {
  const span = connectorSpan(record.layer);
  const height = Math.max(0.01, span.top - span.bottom);
  const size = boxSize(record.bbox);
  const center = boxCenter(record.bbox);
  writeBoxMatrix(target.elements, 0, size.x, height, size.y, worldX(center.x), span.bottom + height / 2, worldZ(center.y));
  return target;
}

function instanceMatrix(record, target = new THREE.Matrix4()) {
  const height = stackHeight();
  const size = boxSize(record.bbox);
  const center = boxCenter(record.bbox);
  writeBoxMatrix(target.elements, 0, size.x, height, size.y, worldX(center.x), height / 2, worldZ(center.y));
  return target;
}

// Splits large record lists into spatially coherent tiles (frustum culling granularity).
export function tileRecords(records) {
  if (records.length <= TILE_SPLIT_THRESHOLD) return [records];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const record of records) {
    const x = (record.bbox.min[0] + record.bbox.max[0]) / 2;
    const y = (record.bbox.min[1] + record.bbox.max[1]) / 2;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const side = Math.ceil(Math.sqrt(records.length / TILE_TARGET));
  const spanX = Math.max(maxX - minX, 1e-9) / side;
  const spanY = Math.max(maxY - minY, 1e-9) / side;
  const tiles = Array.from({ length: side * side }, () => []);
  for (const record of records) {
    const x = (record.bbox.min[0] + record.bbox.max[0]) / 2;
    const y = (record.bbox.min[1] + record.bbox.max[1]) / 2;
    const column = Math.min(side - 1, Math.floor((x - minX) / spanX));
    const row = Math.min(side - 1, Math.floor((y - minY) / spanY));
    tiles[row * side + column].push(record);
  }
  return tiles.filter((tile) => tile.length);
}

// A batch object with its records' slots assigned and colour arrays painted in the plain mode, made
// while preparing so the commit only wraps finished arrays in GPU objects.
function preparedBatch(kind, layer, records, fillLength, edgeLength, fillBase, edgeBase) {
  const batch = {
    kind, layer, records, mesh: null, edgeObject: null, fill: null, edge: null,
    fillArray: new Float32Array(fillLength), edgeArray: edgeLength ? new Float32Array(edgeLength) : null,
    fillDirty: [Infinity, -Infinity], edgeDirty: [Infinity, -Infinity],
    // Outline mask, "styled" and transparency (see colors.js) per instance or per polygon vertex; polygon
    // outlines have vertices of their own and so a second array.
    flag: null, flagArray: kind === 'instance-batch' ? null : new Uint8Array(fillLength / 3), flagDirty: [Infinity, -Infinity],
    edgeFlag: null, edgeFlagArray: kind === 'polygon-batch' ? new Uint8Array(edgeLength / 3) : null, edgeFlagDirty: [Infinity, -Infinity],
  };
  fillArrayWith(batch.fillArray, fillBase || FALLBACK_RECORD_COLOR);
  if (batch.edgeArray) fillArrayWith(batch.edgeArray, edgeBase || FALLBACK_RECORD_COLOR);
  for (let slot = 0; slot < records.length; slot += 1) {
    records[slot].batch = batch;
    records[slot].slot = slot;
  }
  return batch;
}

export function boxTile(records, plan, span, kind, layer) {
  const matrices = new Float32Array(records.length * 16);
  const height = span ? Math.max(0.01, span.top - span.bottom) : 1;
  const y = span ? span.bottom + height / 2 : 0.5;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let index = 0; index < records.length; index += 1) {
    const bbox = records[index].bbox;
    writeBoxMatrix(matrices, index * 16, bbox.max[0] - bbox.min[0], height, bbox.max[1] - bbox.min[1],
      (bbox.min[0] + bbox.max[0]) / 2 - plan.centerX, y, -((bbox.min[1] + bbox.max[1]) / 2 - plan.centerY));
    if (bbox.min[0] < minX) minX = bbox.min[0]; if (bbox.max[0] > maxX) maxX = bbox.max[0];
    if (bbox.min[1] < minY) minY = bbox.min[1]; if (bbox.max[1] > maxY) maxY = bbox.max[1];
  }
  // World-space bounds of the unit boxes, so no per-instance bounding pass is needed at commit.
  const bounds = new THREE.Box3(
    new THREE.Vector3(minX - plan.centerX, y - height / 2, -(maxY - plan.centerY)),
    new THREE.Vector3(maxX - plan.centerX, y + height / 2, -(minY - plan.centerY)),
  );
  const base = records[0]?.baseColor;
  const batch = preparedBatch(kind, layer, records, records.length * 3, records.length * 3, plan.fillColors.get(layer) || base, base);
  return { records, matrices, bounds, batch };
}

function createInstancedEdges(mesh, records, connector, colorArray, flag, material) {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(BOX_EDGE_POSITIONS, 3));
  geometry.setAttribute('instanceMatrix', mesh.instanceMatrix);
  const colors = new THREE.InstancedBufferAttribute(colorArray, 3);
  colors.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('edgeColor', colors);
  geometry.setAttribute('vl3dFlag', flag);
  geometry.instanceCount = records.length;
  geometry.boundingSphere = mesh.boundingSphere ? mesh.boundingSphere.clone() : null;
  const edgeObject = new THREE.LineSegments(geometry, material);
  edgeObject.frustumCulled = Boolean(geometry.boundingSphere);
  edgeObject.userData.records = records;
  edgeObject.userData.edgeObject = true;
  edgeObject.userData.connector = connector;
  S.edgeObjects.push(edgeObject);
  return edgeObject;
}

// InstancedMesh with prepared matrices (created with count 0 so three does not allocate and fill
// an identity matrix buffer that would be replaced immediately).
function preparedInstancedMesh(geometry, material, matrices, count, bounds = null, colors = new Float32Array(count * 3)) {
  const mesh = new THREE.InstancedMesh(geometry, material, 0);
  mesh.instanceMatrix = new THREE.InstancedBufferAttribute(matrices, 16);
  mesh.count = count;
  mesh.instanceColor = new THREE.InstancedBufferAttribute(colors, 3);
  mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  if (bounds) {
    mesh.boundingBox = bounds.clone();
    mesh.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
  } else {
    mesh.computeBoundingSphere();
  }
  return mesh;
}

// `from`: a retired batch of the layer whose materials the new one goes on with (scene-patch.js).
export function createInstancedBatch(tile, layerName, kind, from = null) {
  const { batch, records } = tile;
  if (!records.length) return null;
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const material = from?.mesh.material || createSurfaceMaterial(layerName);
  const mesh = preparedInstancedMesh(geometry, material, tile.matrices, records.length, tile.bounds, batch.fillArray);
  mesh.userData = { kind, records };
  batch.flag = new THREE.InstancedBufferAttribute(batch.flagArray, 1, true);
  batch.flag.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('vl3dFlag', batch.flag);
  const edgeObject = createInstancedEdges(mesh, records, kind === 'connector-batch', batch.edgeArray, batch.flag, from?.edgeObject.material || createEdgeMaterial(true));
  batch.mesh = mesh;
  batch.edgeObject = edgeObject;
  batch.fill = mesh.instanceColor;
  batch.edge = edgeObject.geometry.getAttribute('edgeColor');
  return batch;
}

// One merged mesh (and one outline object) for every non-rectangular footprint on a layer.
export function createPolygonBatch(layerName, polygon, from = null) {
  const { batch, positions, normals, edges } = polygon;
  const records = batch.records;
  if (!records.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  const fill = new THREE.BufferAttribute(batch.fillArray, 3);
  fill.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('color', fill);
  batch.flag = new THREE.BufferAttribute(batch.flagArray, 1, true);
  batch.flag.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('vl3dFlag', batch.flag);
  geometry.computeBoundingSphere();
  const material = from?.mesh.material || createSurfaceMaterial(layerName);
  material.vertexColors = true;
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData = { kind: 'polygon-batch', records };
  const edgeGeometry = new THREE.BufferGeometry();
  edgeGeometry.setAttribute('position', new THREE.BufferAttribute(edges, 3));
  const edge = new THREE.BufferAttribute(batch.edgeArray, 3);
  edge.setUsage(THREE.DynamicDrawUsage);
  edgeGeometry.setAttribute('edgeColor', edge);
  batch.edgeFlag = new THREE.BufferAttribute(batch.edgeFlagArray, 1, true);
  batch.edgeFlag.setUsage(THREE.DynamicDrawUsage);
  edgeGeometry.setAttribute('vl3dFlag', batch.edgeFlag);
  edgeGeometry.computeBoundingSphere();
  const edgeObject = new THREE.LineSegments(edgeGeometry, from?.edgeObject.material || createEdgeMaterial(false));
  edgeObject.userData.edgeObject = true;
  edgeObject.userData.records = records;
  S.edgeObjects.push(edgeObject);
  Object.assign(batch, { mesh, edgeObject, fill, edge });
  return batch;
}

export function ensureLayerGroup(root, groups, layerName) {
  const normalized = normalizedLayerName(layerName);
  if (groups.has(normalized)) return groups.get(normalized);
  const group = new THREE.Group();
  group.name = normalized;
  group.userData.layer = normalized;
  group.visible = S.layerVisibility.get(normalized) !== false;
  root.add(group);
  groups.set(normalized, group);
  return group;
}

// A build plan holds everything derived from a layout that does not touch the live scene. It is
// filled by generator passes (so loading can yield to the UI between slices) and then committed.
export function createBuildPlan(data, bounds, metaMap, fillColors) {
  return {
    data,
    meta: metaMap,
    fillColors,
    centerX: bounds.centerX,
    centerY: bounds.centerY,
    layerClass: new Map(),
    shapeRecordIndex: new Array(Array.isArray(data.shapes) ? data.shapes.length : 0),
    routingRecordsByPath: new Map(),
    rectTiles: new Map(),
    polygons: new Map(),
    routingRecordCount: 0,
    connector: null,
  };
}

function planLayerClass(plan, rawLayer) {
  let value = plan.layerClass.get(rawLayer);
  if (value !== undefined) return value;
  const layer = normalizedLayerName(rawLayer);
  value = layerIsConnector(layer, plan.meta) ? 'connector' : (plan.meta.has(layer) ? 'routing' : '');
  plan.layerClass.set(rawLayer, value);
  return value;
}

// Records of `shapes` (indexed shapes of plan.data) by layer: { rects: layer -> records, polygons: layer -> [{ record, buffers }] };
// they are entered in plan.shapeRecordIndex and plan.routingRecordsByPath.
export function* collectRoutingRecords(plan, shapes) {
  const rects = new Map();
  const polygons = new Map();
  const wx = (value) => value - plan.centerX;
  const wz = (value) => -(value - plan.centerY);
  const addRecord = (record, shapeIndex) => {
    setShapeRecord(plan.shapeRecordIndex, shapeIndex, record);
    addRecordToPathIndex(plan.routingRecordsByPath, record.hierPath, record);
    plan.routingRecordCount += 1;
  };
  const newRecord = (shape, layer, partIndex, bbox, footprint) => ({
    kind: 'shape',
    shape,
    partIndex,
    bbox,
    footprint,
    layer,
    hierPath: shape.hierPath || '',
    ownerCell: shape.ownerCell || '',
    masterCell: '',
    masterKey: '',
    netKey: shape.netKey || '',
    baseColor: baseLayerColor(layer, plan.meta),
    batch: null,
    slot: -1,
  });
  for (let shapeIndex = 0; shapeIndex < shapes.length; shapeIndex += 1) {
    if ((shapeIndex & 4095) === 0) yield { label: 'Building routing geometry', done: shapeIndex, total: shapes.length };
    const shape = shapes[shapeIndex];
    if (planLayerClass(plan, shape.layer) !== 'routing') continue;
    const layer = normalizedLayerName(shape.layer);
    if (excludedShape(shape, plan.meta.get(layer) || {})) continue;
    const type = String(shape.type || '').toLowerCase();
    const holes = shape.holes?.length ? shape.holes : null;
    let fastBox = null;
    if (!holes && type !== 'path' && type !== 'pathseg') {
      const points = shape.points;
      if (Array.isArray(points) && points.length >= 3) fastBox = axisAlignedRectBBox(points);
      else if (shape.bbox && shape.bbox.max[0] > shape.bbox.min[0] && shape.bbox.max[1] > shape.bbox.min[1]) {
        fastBox = { min: [shape.bbox.min[0], shape.bbox.min[1]], max: [shape.bbox.max[0], shape.bbox.max[1]] };
      }
    }
    if (fastBox) {
      const known = shape.bbox;
      const bbox = known && known.min[0] === fastBox.min[0] && known.min[1] === fastBox.min[1]
        && known.max[0] === fastBox.max[0] && known.max[1] === fastBox.max[1] ? known : fastBox;
      const record = newRecord(shape, layer, 0, bbox, null);
      let list = rects.get(layer);
      if (!list) { list = []; rects.set(layer, list); }
      list.push(record);
      addRecord(record, shape.shapeIndex);
      continue;
    }
    shapeFootprints(shape).forEach((footprint, partIndex) => {
      const bbox = footprintBBox(footprint);
      if (!holes && isAxisAlignedRectangle(footprint)) {
        const record = newRecord(shape, layer, partIndex, bbox, null);
        let list = rects.get(layer);
        if (!list) { list = []; rects.set(layer, list); }
        list.push(record);
        addRecord(record, shape.shapeIndex);
        return;
      }
      const buffers = prismBuffers(footprint, shape.holes || [], wx, wz);
      if (!buffers) return;
      const record = newRecord(shape, layer, partIndex, bbox, footprint);
      let list = polygons.get(layer);
      if (!list) { list = []; polygons.set(layer, list); }
      list.push({ record, buffers });
      addRecord(record, shape.shapeIndex);
    });
  }
  return { rects, polygons };
}

export function* prepareRoutingRecords(plan) {
  const { rects, polygons } = yield* collectRoutingRecords(plan, plan.data.shapes || []);
  for (const [layer, records] of rects) {
    yield { label: 'Packing routing batches', done: 0, total: 1 };
    plan.rectTiles.set(layer, tileRecords(records).map((tile) => boxTile(tile, plan, null, 'shape-batch', layer)));
  }
  for (const [layer, entries] of polygons) {
    yield { label: 'Merging polygons', done: 0, total: 1 };
    plan.polygons.set(layer, mergedPolygons(entries, plan, layer));
  }
}

// One batch of `entries`, [{ record, buffers: { positions, normals, edges } }], with its vertex arrays.
export function mergedPolygons(entries, plan, layer) {
  let vertexTotal = 0;
  let edgeTotal = 0;
  for (const entry of entries) {
    vertexTotal += entry.buffers.positions.length;
    edgeTotal += entry.buffers.edges.length;
  }
  const records = entries.map((entry) => entry.record);
  const base = records[0]?.baseColor;
  const batch = preparedBatch('polygon-batch', layer, records, vertexTotal, edgeTotal, plan.fillColors.get(layer) || base, base);
  Object.assign(batch, {
    vertexStart: new Uint32Array(entries.length),
    vertexCount: new Uint32Array(entries.length),
    edgeStart: new Uint32Array(entries.length),
    edgeCount: new Uint32Array(entries.length),
  });
  const merged = {
    batch,
    positions: new Float32Array(vertexTotal),
    normals: new Float32Array(vertexTotal),
    edges: new Float32Array(edgeTotal),
    vertexStart: batch.vertexStart,
    vertexCount: batch.vertexCount,
    edgeStart: batch.edgeStart,
    edgeCount: batch.edgeCount,
  };
  let vertexOffset = 0;
  let edgeOffset = 0;
  entries.forEach((entry, slot) => {
    const { positions, normals, edges } = entry.buffers;
    merged.positions.set(positions, vertexOffset);
    merged.normals.set(normals, vertexOffset);
    merged.edges.set(edges, edgeOffset);
    merged.vertexStart[slot] = vertexOffset / 3;
    merged.vertexCount[slot] = positions.length / 3;
    merged.edgeStart[slot] = edgeOffset / 3;
    merged.edgeCount[slot] = edges.length / 3;
    vertexOffset += positions.length;
    edgeOffset += edges.length;
  });
  return merged;
}

export function commitRoutingPlan(plan) {
  for (const [layer, tiles] of plan.rectTiles) {
    for (const tile of tiles) {
      const batch = createInstancedBatch(tile, layer, 'shape-batch');
      if (!batch) continue;
      const group = ensureLayerGroup(routingRoot, S.routingLayerGroups, layer);
      group.add(batch.mesh, batch.edgeObject);
      S.surfaceBatches.push(batch);
    }
  }
  for (const [layer, polygon] of plan.polygons) {
    const batch = createPolygonBatch(layer, polygon);
    if (!batch) continue;
    const group = ensureLayerGroup(routingRoot, S.routingLayerGroups, layer);
    group.add(batch.mesh, batch.edgeObject);
    S.polygonBatches.push(batch);
  }
  S.shapeRecordIndex = plan.shapeRecordIndex;
  S.routingRecordsByPath = plan.routingRecordsByPath;
  updateRoutingLayerTransforms();
}

function connectorRecordFromShape(shape) {
  return {
    kind: 'connector',
    source: shape,
    bbox: shape.bbox,
    layer: normalizedLayerName(shape.layer),
    hierPath: shape.hierPath || '',
    ownerCell: shape.ownerCell || '',
    masterCell: '',
    masterKey: '',
    netKey: shape.netKey || '',
    baseColor: null,
    batch: null,
    slot: -1,
  };
}

function connectorRecordFromInstance(instance) {
  const layer = inferConnectorLayerFromInstance(instance);
  if (!layer || !instance.bbox) return null;
  return {
    kind: 'connector',
    source: instance,
    bbox: instance.bbox,
    layer,
    hierPath: instance.hierPath || '',
    ownerCell: '',
    masterCell: instance.master?.cell || '',
    masterKey: masterIdentity(instance.master),
    netKey: '',
    baseColor: null,
    batch: null,
    slot: -1,
  };
}

export function collectConnectorRecords(plan = null, shapes = (plan?.data || S.currentData).shapes || []) {
  const records = [];
  const metaMap = plan?.meta || S.layerMeta;
  for (const shape of shapes) {
    const connector = plan ? planLayerClass(plan, shape.layer) === 'connector' : layerIsConnector(shape.layer);
    if (!connector || !shape.bbox || excludedShape(shape, metaMap.get(normalizedLayerName(shape.layer)) || {})) continue;
    records.push(connectorRecordFromShape(shape));
  }
  return records;
}

export function viaMergeSize() {
  return clamp(Number(viaMerge?.value || 0), 0, 5);
}

export function currentLayoutKey() {
  if (!S.currentData) return '';
  return `${S.currentData.library || ''}/${S.currentData.cell || ''}/${S.currentData.view || 'layout'}`;
}

/** Which cluster a via belongs to: aggregateConnectorRecords() merges those with the same key. */
export function clusterKey(record, grid) {
  const { bbox } = record;
  return `${Math.floor(((bbox.min[0] + bbox.max[0]) / 2) / grid)}|${Math.floor(((bbox.min[1] + bbox.max[1]) / 2) / grid)}|${record.layer}|${record.netKey || record.masterCell || record.ownerCell || 'connector'}`;
}

function layoutKeyOf(data) {
  return `${data.library || ''}/${data.cell || ''}/${data.view || 'layout'}`;
}

// The via LOD grid applyAutomaticViaLod() will choose for `data`, without changing any state.
export function automaticViaLodFor(data, metaMap) {
  const key = layoutKeyOf(data);
  if (viaMergeOverrides.has(key)) return clamp(Number(viaMergeOverrides.get(key)), 0, 5);
  if (initialViaMergeOverride != null) return clamp(Number(initialViaMergeOverride), 0, 5);
  const connectorCount = data.layers.reduce((total, layer) => (
    total + (layerIsConnector(layer.name, metaMap)
      ? Number(layer.shapeCount || 0) + Number(layer.connectorCount || 0)
      : 0)
  ), 0);
  return connectorCount >= 300000 ? 5 : connectorCount >= 100000 ? 4 : 0;
}

export function applyAutomaticViaLod() {
  if (!viaMerge || !S.currentData) return;
  const key = currentLayoutKey();
  if (viaMergeOverrides.has(key)) {
    viaMerge.value = String(viaMergeOverrides.get(key));
    return;
  }
  if (initialViaMergeOverride != null) {
    viaMergeOverrides.set(key, initialViaMergeOverride);
    viaMerge.value = String(initialViaMergeOverride);
    initialViaMergeOverride = null;
    return;
  }
  viaMerge.value = String(automaticViaLodFor(S.currentData, S.layerMeta));
}

export function aggregateConnectorRecords(records, grid = viaMergeSize(), physical = app.physicalMode()) {
  if (physical) return records;
  if (grid <= 0) return records;
  // layer|semantic -> numeric grid cell -> cluster (no per-record key strings); see clusterKey().
  const scopes = new Map();
  const clusters = [];
  for (const record of records) {
    const gridX = Math.floor(((record.bbox.min[0] + record.bbox.max[0]) / 2) / grid);
    const gridY = Math.floor(((record.bbox.min[1] + record.bbox.max[1]) / 2) / grid);
    const semanticKey = record.netKey || record.masterCell || record.ownerCell || 'connector';
    const scopeKey = `${record.layer}|${semanticKey}`;
    let scope = scopes.get(scopeKey);
    if (!scope) { scope = new Map(); scopes.set(scopeKey, scope); }
    const cellKey = gridX * 4194304 + gridY;
    let group = scope.get(cellKey);
    if (!group) {
      group = {
        ...record,
        bbox: {
          min: [...record.bbox.min],
          max: [...record.bbox.max],
        },
        mergedCount: 0,
        records: [],
      };
      scope.set(cellKey, group);
      clusters.push(group);
    }
    group.bbox.min[0] = Math.min(group.bbox.min[0], record.bbox.min[0]);
    group.bbox.min[1] = Math.min(group.bbox.min[1], record.bbox.min[1]);
    group.bbox.max[0] = Math.max(group.bbox.max[0], record.bbox.max[0]);
    group.bbox.max[1] = Math.max(group.bbox.max[1], record.bbox.max[1]);
    group.mergedCount += 1;
    group.records.push(record);
  }
  return clusters;
}

export function* prepareConnectorRecords(plan, grid, physical) {
  yield { label: 'Building via and contact geometry', done: 0, total: 1 };
  const sourceRecords = collectConnectorRecords(plan);
  yield { label: 'Merging vias', done: 0, total: 1 };
  const displayRecords = aggregateConnectorRecords(sourceRecords, grid, physical);
  const byPath = new Map();
  const buckets = new Map();
  const index = plan.shapeRecordIndex;
  for (const record of displayRecords) {
    record.baseColor = baseLayerColor(record.layer, plan.meta);
    let list = buckets.get(record.layer);
    if (!list) { list = []; buckets.set(record.layer, list); }
    list.push(record);
    for (const member of record.records?.length ? record.records : [record]) {
      const shapeIndex = member.source?.shapeIndex;
      if (Number.isInteger(shapeIndex)) index[shapeIndex] = record;
      addRecordToPathIndex(byPath, member.hierPath, record);
    }
  }
  const layers = new Map();
  for (const [layer, records] of buckets) {
    yield { label: 'Packing via batches', done: 0, total: 1 };
    const span = connectorSpan(layer, plan.meta);
    layers.set(layer, { span, tiles: tileRecords(records).map((tile) => boxTile(tile, plan, span, 'connector-batch', layer)) });
  }
  plan.connector = { grid, physical, sourceCount: sourceRecords.length, displayCount: displayRecords.length, displayRecords, byPath, layers };
}

function clearConnectorGeometry() {
  const connectorEdges = new Set(S.connectorBatches.map((batch) => batch.edgeObject).filter(Boolean));
  for (const batch of S.connectorBatches) {
    S.surfaceMaterials.delete(batch.mesh?.material);
    batch.disposed = true;
    for (const record of batch.records) {
      for (const member of record.records?.length ? record.records : [record]) {
        const shapeIndex = member.source?.shapeIndex;
        if (Number.isInteger(shapeIndex) && S.shapeRecordIndex[shapeIndex] === record) S.shapeRecordIndex[shapeIndex] = undefined;
      }
    }
  }
  clearGroup(connectorRoot);
  S.edgeObjects = S.edgeObjects.filter((object) => !connectorEdges.has(object));
  S.connectorLayerGroups = new Map();
  S.connectorBatches = [];
  S.connectorRecordsByPath = new Map();
  S.styledRecords = new Set([...S.styledRecords].filter((record) => record.kind !== 'connector'));
  S.forceFullColorRefresh = true;
  S.cachedVisibleRecords = -1;
  S.pickIndexSerial += 1;
}

export function commitConnectorPlan(plan) {
  clearConnectorGeometry();
  const prepared = plan.connector;
  S.viaGrid = prepared.physical ? 0 : prepared.grid;
  // A full load adopts the plan's index (connector entries already in it); a connector-only
  // rebuild copies its entries into the live index.
  if (plan.shapeRecordIndex !== S.shapeRecordIndex) {
    for (const record of prepared.displayRecords) {
      for (const member of record.records?.length ? record.records : [record]) {
        const shapeIndex = member.source?.shapeIndex;
        if (Number.isInteger(shapeIndex)) S.shapeRecordIndex[shapeIndex] = record;
      }
    }
  }
  S.connectorRecordsByPath = prepared.byPath;
  for (const [layer, { span, tiles }] of prepared.layers) {
    const group = ensureLayerGroup(connectorRoot, S.connectorLayerGroups, layer);
    group.userData.baseSpan = span;
    for (const tile of tiles) {
      const batch = createInstancedBatch(tile, layer, 'connector-batch');
      if (!batch) continue;
      batch.span = span;
      group.add(batch.mesh, batch.edgeObject);
      S.connectorBatches.push(batch);
    }
  }
  app.updateViaMergeLabel(prepared.displayCount, prepared.sourceCount);
}

export function buildConnectorGeometry() {
  if (!S.currentData) return;
  const plan = createBuildPlan(S.currentData, S.currentBounds, S.layerMeta, S.layerFillColors);
  runBuildSync(prepareConnectorRecords(plan, viaMergeSize(), app.physicalMode()));
  commitConnectorPlan(plan);
  app.schedulePickIndexWarmup();
}

export function runBuildSync(generator) {
  while (!generator.next().done) { /* run to completion */ }
}

const nextMacrotask = (() => {
  const channel = new MessageChannel();
  const queue = [];
  channel.port1.onmessage = () => queue.shift()?.();
  return () => new Promise((resolve) => { queue.push(resolve); channel.port2.postMessage(0); });
})();

// Runs a build generator in slices of ~BUILD_SLICE_MS, yielding to the event loop in between so the
// page keeps painting the progress text and stays cancelable. Returns false when superseded.
export async function runBuildSliced(generator, generation, prefix = '') {
  let sliceStartedAt = performance.now();
  for (let step = generator.next(); !step.done; step = generator.next()) {
    if (performance.now() - sliceStartedAt < BUILD_SLICE_MS) continue;
    const progress = step.value;
    if (progress?.label && loadingText) {
      const percent = progress.total > 1 ? ` · ${Math.round((progress.done / progress.total) * 100)}%` : '';
      loadingText.textContent = `${prefix}${progress.label}${percent}`;
    }
    await nextMacrotask();
    if (generation !== S.loadGeneration) return false;
    sliceStartedAt = performance.now();
  }
  return generation === S.loadGeneration;
}

export function buildInstanceGeometry() {
  clearGroup(instanceRoot);
  instanceRoot.scale.set(1, 1, 1);
  S.instanceRecordsByMaster = new Map();
  const records = [];
  for (const instance of S.currentData.instances || []) {
    if (!instance.bbox || inferConnectorLayerFromInstance(instance)) continue;
    records.push({
      kind: 'instance',
      instance,
      bbox: instance.bbox,
      hierPath: instance.hierPath || '',
      ownerCell: '',
      masterCell: instance.master?.cell || '',
      masterKey: masterIdentity(instance.master),
      netKey: '',
      baseColor: INSTANCE_OVERLAY_COLOR,
      batch: null,
      slot: -1,
    });
  }
  if (!records.length) return;
  const height = stackHeight();
  const matrices = new Float32Array(records.length * 16);
  records.forEach((record, index) => {
    const bbox = record.bbox;
    writeBoxMatrix(matrices, index * 16, bbox.max[0] - bbox.min[0], height, bbox.max[1] - bbox.min[1],
      worldX((bbox.min[0] + bbox.max[0]) / 2), height / 2, worldZ((bbox.min[1] + bbox.max[1]) / 2));
    addRecordToPathIndex(S.routingRecordsByPath, record.hierPath, record);
    if (record.masterKey) addRecordToPathIndex(S.instanceRecordsByMaster, record.masterKey, record);
  });
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const material = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    vertexColors: true,
    wireframe: true,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });
  const batch = preparedBatch('instance-batch', '', records, records.length * 3, 0, INSTANCE_OVERLAY_COLOR, null);
  const mesh = preparedInstancedMesh(geometry, material, matrices, records.length, null, batch.fillArray);
  mesh.userData = { kind: 'instance-batch', records };
  instanceRoot.add(mesh);
  instanceRoot.visible = instancesToggle?.checked === true;
  S.instanceBatch = Object.assign(batch, {
    mesh,
    matrixForRecord: instanceMatrix,
    baseHeight: height,
    fill: mesh.instanceColor,
    edge: null,
  });
}

export function updateRoutingLayerTransforms() {
  for (const [layer, group] of S.routingLayerGroups) {
    group.position.y = layerBaseY(layer);
    group.scale.y = layerVisualHeight(layer);
    if (!S.fastMode) group.visible = S.layerVisibility.get(layer) !== false;
  }
}

export function commitLayerTransforms() {
  if (S.layerTransformFrame != null) cancelAnimationFrame(S.layerTransformFrame);
  if (S.layerTransformTimer != null) window.clearTimeout(S.layerTransformTimer);
  S.layerTransformFrame = null;
  S.layerTransformTimer = null;
  updateRoutingLayerTransforms();
  for (const [layer, group] of S.connectorLayerGroups) {
    if (!S.fastMode) group.visible = S.layerVisibility.get(layer) !== false;
    const baseSpan = group.userData.baseSpan;
    const span = connectorSpan(layer);
    if (baseSpan) {
      const baseHeight = Math.max(0.01, baseSpan.top - baseSpan.bottom);
      const height = Math.max(0.01, span.top - span.bottom);
      const scaleY = height / baseHeight;
      group.scale.y = scaleY;
      group.position.y = (span.bottom + height / 2)
        - (baseSpan.bottom + baseHeight / 2) * scaleY;
    }
  }
  if (S.instanceBatch) {
    instanceRoot.scale.y = stackHeight() / Math.max(0.01, S.instanceBatch.baseHeight || stackHeight());
  }
  app.rebuildPinMarkers();
  rebuildGridAndAxes();
  app.rebuildSectionOutline();
  updateCameraClipping();
  S.screenOverlayDirty = true;
  S.layerAdjusting = false;
  if (S.fastMode) endFastModeSoon(50);
  S.extensionHooks.viewChanged(); // extension-host hook: Z scale committed
  requestRender();
}

export function scheduleLayerTransformPreview() {
  S.layerAdjusting = true;
  beginFastMode();
  if (S.layerTransformFrame == null) {
    S.layerTransformFrame = requestAnimationFrame(() => {
      S.layerTransformFrame = null;
      updateRoutingLayerTransforms();
      updateCameraClipping();
      S.extensionHooks.viewChanged(); // extension-host hook: Z scale preview
      requestRender();
    });
  }
  if (S.layerTransformTimer != null) window.clearTimeout(S.layerTransformTimer);
  S.layerTransformTimer = window.setTimeout(commitLayerTransforms, 240);
}

export function updateWireframeVisibility() {
  const wireframe = wireframeToggle?.checked === true;
  for (const material of S.surfaceMaterials) {
    if (material.wireframe === wireframe) continue;
    material.wireframe = wireframe;
    material.needsUpdate = true;
  }
  for (const edgeObject of S.edgeObjects) {
    edgeObject.visible = (S.fastMode || (!wireframe && edgeAllowed(edgeObject))) && routingToggle?.checked !== false;
    if (edgeObject.material?.uniforms?.opacity) edgeObject.material.uniforms.opacity.value = styleSpec().edgeOpacity;
    else if (edgeObject.material && 'opacity' in edgeObject.material) edgeObject.material.opacity = styleSpec().edgeOpacity;
    if (edgeObject.material?.uniforms?.multiplier) {
      edgeObject.material.uniforms.multiplier.value = currentTheme().edgeMultiplier;
    }
  }
  requestRender();
}

export function rebuildGridAndAxes() {
  if (!S.currentBounds) return;
  clearGroup(gridRoot);
  clearGroup(axisRoot);
  const theme = currentTheme();
  const size = Math.max(S.currentBounds.sizeX, S.currentBounds.sizeY, 1);
  const divisions = clamp(Math.round(size / niceStep(size / 24)), 8, 100);
  const grid = new THREE.GridHelper(size * 1.35, divisions, theme.gridMajor, theme.gridMinor);
  grid.position.y = -0.025;
  gridRoot.add(grid);
  const framePoints = [
    new THREE.Vector3(worldX(S.currentBounds.minX), 0, worldZ(S.currentBounds.minY)),
    new THREE.Vector3(worldX(S.currentBounds.maxX), 0, worldZ(S.currentBounds.minY)),
    new THREE.Vector3(worldX(S.currentBounds.maxX), 0, worldZ(S.currentBounds.maxY)),
    new THREE.Vector3(worldX(S.currentBounds.minX), 0, worldZ(S.currentBounds.maxY)),
    new THREE.Vector3(worldX(S.currentBounds.minX), 0, worldZ(S.currentBounds.minY)),
  ];
  const frame = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(framePoints),
    new THREE.LineBasicMaterial({ color: theme.frame, transparent: true, opacity: 0.65 }),
  );
  gridRoot.add(frame);
  const axes = new THREE.AxesHelper(Math.max(size * 0.08, stackHeight() * 0.15, 1));
  axes.setColors(theme.axisX, theme.axisZ, theme.axisY);
  axes.position.set(worldX(S.currentBounds.minX), 0.02, worldZ(S.currentBounds.minY));
  axisRoot.add(axes);
  for (const line of [grid, frame, axes]) neverFades(line.material);
}

export function updateLayerVisibility(layerName, visible) {
  const normalized = normalizedLayerName(layerName);
  S.layerVisibility.set(normalized, visible);
  S.cachedVisibleRecords = -1;
  if (S.routingLayerGroups.has(normalized)) S.routingLayerGroups.get(normalized).visible = visible;
  if (S.connectorLayerGroups.has(normalized)) S.connectorLayerGroups.get(normalized).visible = visible;
  S.extensionHooks.layersChanged(); // extension-host hook (coalesced per task)
  S.screenOverlayDirty = true;
  app.updateStats();
  app.updateSelectionLegend();
  if (byId('layerFilter')?.value === 'shown') app.updateLayerPanel();
  requestRender();
}
