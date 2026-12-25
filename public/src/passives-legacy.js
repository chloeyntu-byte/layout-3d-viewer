// Deprecated: `api.services.get('passives')` as extensions knew it before `api.passives` (one record per
// winding instead of one per device). Kept for one release so that plugins can move; new code uses api.passives.
const portRecord = (port) => ({
  name: port.name, layer: port.layer, at: port.at,
  ...(port.bbox ? { bbox: port.bbox } : {}), ...(port.pin ? { pin: port.pin } : {}),
});

export function legacyWinding(passive, position) {
  const winding = passive.windings[position];
  return {
    id: passive.windings.length > 1 ? `${passive.id}#${position + 1}` : passive.id,
    label: passive.label, kind: passive.kind, confidence: 1, source: passive.source, module: passive.hierPath || null,
    portsGuessed: winding.portsGuessed, bbox: winding.bbox, zUm: passive.zUm, shapeIndices: [...winding.shapeIndices],
    ports: [...winding.ports, ...winding.taps].map(portRecord), layers: [...(winding.layers || [])],
  };
}

export function createLegacyPassives(passives, warn = () => {}) {
  let warned = false;
  const notice = () => { if (!warned) { warned = true; warn(); } };
  return Object.freeze({
    deprecated: true,
    async list(options) { notice(); return (await passives.list(options)).flatMap((passive) => passive.windings.map((_, position) => legacyWinding(passive, position))); },
    async containing(shapeIndex, options) {
      notice();
      const passive = await passives.containing(Number(shapeIndex), options);
      const position = passive ? passive.windings.findIndex((winding) => winding.shapeIndices.includes(Number(shapeIndex))) : -1;
      return position < 0 ? null : legacyWinding(passive, position); // shields were never coils
    },
  });
}
