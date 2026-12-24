// The `passives` service: recognised inductors and
// transformer windings in a neutral form other modes can use.
// Pure functions; the EM extension wires them to its (lazy) recognition.

function upper(value) {
  return String(value || '').trim().toUpperCase();
}

const centre = (bbox) => ({ x: 0.5 * (bbox.min[0] + bbox.max[0]), y: 0.5 * (bbox.min[1] + bbox.max[1]) });

// One coil (as produced by recognizeCoils / describeCoil) -> service record.
export function passiveRecord(coil, layers, index = 0) {
  const byName = new Map((layers || []).map((layer) => [upper(layer.name), layer]));
  let z0 = Infinity; let z1 = -Infinity;
  for (const name of coil.layers || []) {
    const layer = byName.get(upper(name));
    if (!layer) continue;
    z0 = Math.min(z0, Number(layer.zBottomUm)); z1 = Math.max(z1, Number(layer.zTopUm));
  }
  const kind = coil.kind === 'transformer' ? 'transformer' : coil.kind === 'inductor' || coil.source === 'heuristic' ? 'inductor' : 'coil';
  const ports = [...(coil.ports || []), ...(coil.extraPins || [])].map((port) => ({
    name: port.name,
    layer: port.layer || '',
    at: port.bbox ? centre(port.bbox) : null,
    ...(port.bbox ? { bbox: { min: [...port.bbox.min], max: [...port.bbox.max] } } : {}),
    ...(port.source === 'pin' ? { pin: { name: port.name, hierPath: port.hierPath || '' } } : {}),
  }));
  return {
    id: coil.key || `coil-${index + 1}`,
    label: coil.label || '',
    kind,
    confidence: Number(coil.confidence) || 0,
    source: coil.source === 'selection' || coil.source === 'user' ? 'user' : coil.source === 'device' ? 'device' : coil.source === 'name' ? 'name' : 'heuristic',
    module: coil.module ?? null,
    portsGuessed: !!coil.portsGuessed,
    bbox: { min: [...coil.bbox.min], max: [...coil.bbox.max] },
    zUm: Number.isFinite(z0) ? [z0, z1] : null,
    shapeIndices: [...coil.shapeIndices],
    ports,
    layers: [...(coil.layers || [])],
    ...(Number.isFinite(coil.turns) ? { turns: coil.turns } : {}),
    ...(Number.isFinite(coil.outerUm) ? { outerUm: coil.outerUm } : {}),
    ...(Number.isFinite(coil.innerUm) ? { innerUm: coil.innerUm } : {}),
  };
}

// getCoils({ signal }) -> Promise<coils>; getLayers() -> stack layers.
export function createPassivesService(getCoils, getLayers) {
  const records = async (opts = {}) => {
    const coils = await getCoils(opts);
    if (opts.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const layers = getLayers();
    return coils.map((coil, index) => passiveRecord(coil, layers, index));
  };
  return Object.freeze({
    list: (opts) => records(opts),
    async containing(shapeIndex, opts) {
      const index = Number(shapeIndex);
      return (await records(opts)).find((record) => record.shapeIndices.includes(index)) || null;
    },
  });
}
