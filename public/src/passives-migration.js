// One time per layout: the coil list and the word table that the former built-in field view kept in this
// browser (vl3d.ext.em-field.*) become entries of api.passives, and the old keys are removed.
const PREFIX = 'vl3d.ext.em-field.';

function take(storage, name) {
  let value = null;
  try {
    const text = storage?.getItem(PREFIX + name);
    if (text == null) return null;
    storage.removeItem(PREFIX + name);
    value = JSON.parse(text);
  } catch { /* unreadable: gone either way */ }
  return value;
}

// Returns how many marks were carried over and how many could not be.
export function emFieldLeftovers(storage, layoutKey, passives) {
  const words = take(storage, 'patterns');
  if (words && typeof words === 'object' && passives.patterns().source !== 'user') {
    try { passives.setPatterns({ words: words.include, exclude: words.exclude, transformer: words.transformer }); } catch { /* the built-in words stay */ }
  }
  const list = take(storage, `manual:${layoutKey}`);
  const result = { carried: 0, lost: 0 };
  if (!Array.isArray(list)) return result;
  const known = new Set(passives.user().filter((item) => item.type !== 'shapes').map((item) => item.hierPath));
  for (const item of list) {
    const kind = item?.kind === 'transformer' ? 'transformer' : 'inductor';
    try {
      if (item?.type === 'conductor') passives.add(item.shapeIndices || [], kind, { label: item.label });
      else if (item?.type === 'module' || item?.type === 'exclude') {
        if (known.has(item.hierPath)) continue; // marked again since
        if (item.type === 'module') passives.add(item.hierPath, kind);
        else if (passives.moduleOf(item.hierPath)?.hierPath !== item.hierPath || !passives.remove(item.hierPath)) continue; // nothing to exclude
      } else continue;
      result.carried += 1;
    } catch { result.lost += 1; }
  }
  return result;
}
