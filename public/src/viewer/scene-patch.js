// Brings the scene on screen to a layout that differs from it in a few shapes: only the batches with a shape
// that came or went are packed again, from the records they have. All other records, GPU buffers, merged tiles
// and pick grids stay as they are. Used by layout-update.js; scene-build.js makes the scene in the first place.
import * as THREE from '../../vendor/three.module.min.js';
import { S } from './state.js';
import { connectorRoot, routingRoot } from './scene-graph.js';
import { connectorSpan, worldX, worldZ } from './layers.js';
import { baseLayerColor } from './materials.js';
import { recordColorMemo } from './colors.js';
import {
  addRecordToPathIndex, aggregateConnectorRecords, boxTile, buildInstanceGeometry, clusterKey, collectConnectorRecords, collectRoutingRecords,
  createBuildPlan, createInstancedBatch, createPolygonBatch, ensureLayerGroup, mergedPolygons, tileRecords, updateRoutingLayerTransforms,
} from './scene-build.js';

function completed(generator) {
  let step = generator.next();
  while (!step.done) step = generator.next();
  return step.value;
}
const recordsOf = (value) => (Array.isArray(value) ? value : value ? [value] : []);
const membersOf = (record) => (record.records?.length ? record.records : [record]);
function collect(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

// Takes a batch off the scene. Its two materials go on in the batch that follows it, if one does.
function retire(batch, followed) {
  const { mesh, edgeObject } = batch;
  const kept = new Set(followed ? [mesh.material, edgeObject.material] : []);
  if (batch.softLod && mesh.isInstancedMesh) mesh.material.vertexColors = false; // options/screen-lod.js set it for its tiles
  batch.disposed = true;
  S.pendingColorUploads.delete(batch);
  if (!followed) S.surfaceMaterials.delete(mesh.material);
  for (const object of [mesh, edgeObject]) {
    object.removeFromParent();
    object.traverse((child) => {
      child.geometry?.dispose();
      if (!kept.has(child.material)) child.material?.dispose();
      if (child.isInstancedMesh) child.dispose();
    });
  }
}

// three.js draws blended outlines in the order of their bounding spheres' centres. The batch goes on with the centre
// of the one before it, so the order, and with it the picture around the changed shapes, stays as it is.
function keepOrder(object, former) {
  const before = former.boundingSphere || former.geometry.boundingSphere;
  const spheres = new Set([object.boundingSphere, object.geometry.boundingSphere].filter(Boolean));
  if (before) for (const sphere of spheres) { sphere.radius += sphere.center.distanceTo(before.center); sphere.center.copy(before.center); }
}

// Puts `made` (batches) where `batch` was; without `batch` they are the first ones of their layer.
function replaceBatch(list, group, batch, made, edges) {
  if (batch) { edges.add(batch.edgeObject); list.splice(list.indexOf(batch), 1, ...made); } else list.push(...made);
  for (const next of made) {
    group.add(next.mesh, next.edgeObject);
    if (!batch) continue;
    next.mesh.visible = batch.mesh.visible;
    next.edgeObject.visible = batch.edgeObject.visible;
    keepOrder(next.mesh, batch.mesh); keepOrder(next.edgeObject, batch.edgeObject);
  }
}

// The batch of a layer whose tile a new box lies in, or the nearest one.
function nearestBatch(batches, bbox) {
  if (batches.length < 2) return batches[0] || null;
  const x = worldX((bbox.min[0] + bbox.max[0]) / 2), z = worldZ((bbox.min[1] + bbox.max[1]) / 2);
  let best = null, least = Infinity;
  for (const batch of batches) {
    const { min, max } = batch.mesh.boundingBox;
    const distance = Math.hypot(Math.max(min.x - x, 0, x - max.x), Math.max(min.z - z, 0, z - max.z));
    if (distance < least) { least = distance; best = batch; }
  }
  return best;
}

/**
 * `data`: the new layout, with indexed shapes that carry their present shapeIndex. `added`: new indices, `removed`:
 * the former shapes that are gone, with the index they had; `idMap`: former index -> new index or -1.
 * Heights, colours and the middle of the scene (S.currentBounds) must be those of the scene.
 * Returns { boxes, batches, materials }: world boxes of what came and went, how many batches were packed, and whether
 * there are new materials (updateMaterialState() then).
 */
export function patchScene(data, { idMap, added, removed, instancesChanged }) {
  const plan = createBuildPlan(data, S.currentBounds, S.layerMeta, S.layerFillColors);
  const before = S.shapeRecordIndex, index = plan.shapeRecordIndex;
  for (let old = 0; old < idMap.length; old += 1) if (idMap[old] >= 0) index[idMap[old]] = before[old];
  const freshShapes = Array.from(added, (shapeIndex) => data.shapes[shapeIndex]);
  const removedShapes = new Set(removed.map(({ shape }) => shape));
  const grid = S.viaGrid, clustered = grid > 0;

  const gone = new Set();     // records
  const clusters = new Set(); // merged vias that lose or gain a member
  for (const { index: old } of removed) for (const record of recordsOf(before[old])) (record.records?.length ? clusters : gone).add(record);

  // ---- vias and contacts ----
  let freshVias = collectConnectorRecords(plan, freshShapes);
  if (clustered && (freshVias.length || clusters.size)) {
    const wanted = new Set(freshVias.map((record) => clusterKey(record, grid)));
    const layers = new Set(freshVias.map((record) => record.layer));
    if (wanted.size) for (const batch of S.connectorBatches) if (layers.has(batch.layer)) for (const record of batch.records) if (wanted.has(clusterKey(membersOf(record)[0], grid))) clusters.add(record);
    const members = [...clusters].flatMap((record) => record.records).filter((member) => !removedShapes.has(member.source)).concat(freshVias);
    members.sort((first, second) => first.source.shapeIndex - second.source.shapeIndex);
    freshVias = aggregateConnectorRecords(members, grid, false);
    for (const record of clusters) gone.add(record);
  }
  for (const record of freshVias) {
    record.baseColor = baseLayerColor(record.layer, plan.meta);
    for (const member of membersOf(record)) index[member.source.shapeIndex] = record;
  }

  // ---- everything else ----
  const { rects, polygons } = completed(collectRoutingRecords(plan, freshShapes));

  // ---- records by module ----
  const goneFrom = new Map([[S.routingRecordsByPath, new Set()], [S.connectorRecordsByPath, new Set()]]);
  for (const record of gone) for (const member of membersOf(record)) goneFrom.get(record.kind === 'connector' ? S.connectorRecordsByPath : S.routingRecordsByPath).add(member.hierPath);
  if (instancesChanged) for (const record of S.instanceBatch?.records || []) { gone.add(record); goneFrom.get(S.routingRecordsByPath).add(record.hierPath); }
  for (const [byPath, paths] of goneFrom) {
    for (const path of paths) {
      const left = (byPath.get(path) || []).filter((record) => !gone.has(record));
      if (left.length) byPath.set(path, left); else byPath.delete(path);
    }
  }
  for (const [path, records] of plan.routingRecordsByPath) for (const record of records) addRecordToPathIndex(S.routingRecordsByPath, path, record);
  for (const record of freshVias) for (const member of membersOf(record)) addRecordToPathIndex(S.connectorRecordsByPath, member.hierPath, record);
  S.shapeRecordIndex = index;

  // ---- batches ----
  const work = new Map(); // batch -> { gone: records, fresh: records or polygon entries }
  const workOf = (batch) => { let entry = work.get(batch); if (!entry) { entry = { gone: new Set(), fresh: [] }; work.set(batch, entry); } return entry; };
  for (const record of gone) if (record.kind !== 'instance' && record.batch && !record.batch.disposed) workOf(record.batch).gone.add(record);
  const firstOfLayer = { shape: new Map(), polygon: new Map(), connector: new Map() };
  const assign = (list, layer, item, bbox, kind) => {
    const batch = nearestBatch(list.filter((candidate) => candidate.layer === layer), bbox);
    if (batch) workOf(batch).fresh.push(item); else collect(firstOfLayer[kind], layer, item);
  };
  for (const [layer, records] of rects) for (const record of records) assign(S.surfaceBatches, layer, record, record.bbox, 'shape');
  for (const [layer, entries] of polygons) for (const entry of entries) assign(S.polygonBatches, layer, entry, entry.record.bbox, 'polygon');
  for (const record of freshVias) assign(S.connectorBatches, record.layer, record, record.bbox, 'connector');

  const edges = new Set(); // outline objects that are gone
  let materials = false;
  const packBoxes = (layer, records, batch, connector) => {
    const root = connector ? connectorRoot : routingRoot, groups = connector ? S.connectorLayerGroups : S.routingLayerGroups;
    const group = ensureLayerGroup(root, groups, layer);
    if (connector) group.userData.baseSpan ||= connectorSpan(layer, plan.meta);
    const span = connector ? group.userData.baseSpan : null;
    const kind = connector ? 'connector-batch' : 'shape-batch';
    const made = records.length ? tileRecords(records).map((tile, number) => {
      if (!batch || number) materials = true;
      const next = createInstancedBatch(boxTile(tile, plan, span, kind, layer), layer, kind, number ? null : batch);
      if (connector) next.span = span;
      return next;
    }) : [];
    replaceBatch(connector ? S.connectorBatches : S.surfaceBatches, group, batch, made, edges);
    if (batch) retire(batch, made.length > 0);
  };
  const packPolygons = (layer, entries, batch) => {
    const made = entries.length ? [createPolygonBatch(layer, mergedPolygons(entries, plan, layer), batch)] : [];
    if (!batch) materials = true;
    replaceBatch(S.polygonBatches, ensureLayerGroup(routingRoot, S.routingLayerGroups, layer), batch, made, edges);
    if (batch) retire(batch, made.length > 0);
  };
  for (const [batch, { gone: lost, fresh }] of work) {
    if (batch.kind !== 'polygon-batch') { packBoxes(batch.layer, batch.records.filter((record) => !lost.has(record)).concat(fresh), batch, batch.kind === 'connector-batch'); continue; }
    // The vertices of the polygons that stay are copied, not made again.
    const [positions, normals, lines] = [batch.mesh.geometry.getAttribute('position').array, batch.mesh.geometry.getAttribute('normal').array, batch.edgeObject.geometry.getAttribute('position').array];
    const piece = (array, starts, counts, slot) => array.subarray(starts[slot] * 3, (starts[slot] + counts[slot]) * 3);
    const entries = [];
    batch.records.forEach((record, slot) => {
      if (lost.has(record)) return;
      entries.push({ record, buffers: { positions: piece(positions, batch.vertexStart, batch.vertexCount, slot), normals: piece(normals, batch.vertexStart, batch.vertexCount, slot), edges: piece(lines, batch.edgeStart, batch.edgeCount, slot) } });
    });
    packPolygons(batch.layer, entries.concat(fresh), batch);
  }
  for (const [layer, records] of firstOfLayer.shape) packBoxes(layer, records, null, false);
  for (const [layer, entries] of firstOfLayer.polygon) packPolygons(layer, entries, null);
  for (const [layer, records] of firstOfLayer.connector) packBoxes(layer, records, null, true);
  if (edges.size) S.edgeObjects = S.edgeObjects.filter((object) => !edges.has(object));
  updateRoutingLayerTransforms();
  if (instancesChanged) {
    if (S.instanceBatch) S.instanceBatch.disposed = true;
    S.instanceBatch = null;
    buildInstanceGeometry();
  }
  recordColorMemo.batch = null;
  S.cachedVisibleRecords = -1;

  const fresh = [...[...rects.values()].flat(), ...[...polygons.values()].flat().map((entry) => entry.record), ...freshVias];
  return { boxes: [...gone, ...fresh].filter((record) => record.kind !== 'instance').map(recordWorldBox).filter(Boolean), batches: work.size, materials };
}

// Where a record is drawn, or null when its layer is switched off.
function recordWorldBox(record) {
  const connector = record.kind === 'connector';
  const group = (connector ? S.connectorLayerGroups : S.routingLayerGroups).get(record.layer);
  if (!group?.visible) return null;
  const { bottom, top } = connector ? group.userData.baseSpan : { bottom: 0, top: 1 };
  const { min, max } = record.bbox;
  return new THREE.Box3(
    new THREE.Vector3(worldX(min[0]), group.position.y + bottom * group.scale.y, worldZ(max[1])),
    new THREE.Vector3(worldX(max[0]), group.position.y + top * group.scale.y, worldZ(min[1])),
  );
}
