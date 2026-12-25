// Settings of the engine services (technology edits, marked passives): read and written at once in the browser,
// and kept on the local server so that they survive another browser, a cleared profile or a remote desktop.
// localStorage is the cache and works alone without a server. No viewer imports; tested in node.
//
// Per value the browser remembers which server revision it holds and whether it changed since (`dirty`):
//   server has nothing            the browser's value is sent (also values from before the server kept any)
//   browser unchanged             the server's value is taken
//   both changed                  the later one wins
const META = 'vl3d.sync.v1';

export function createUserStore({ local, request, now = () => Date.now(), delayMs = 300, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const memory = new Map(); // values the browser refused to store
  let online = false;
  const pending = new Map(); // id -> { kind, key, timer }
  const nameOf = (kind, key) => `vl3d.${kind}.${key}`;

  function readLocal(name) {
    if (memory.has(name)) return memory.get(name);
    try { return JSON.parse(local()?.getItem(name) ?? 'null'); } catch { return null; }
  }
  function writeLocal(name, value) {
    memory.delete(name);
    try {
      const target = local();
      if (value == null) target.removeItem(name); else target.setItem(name, JSON.stringify(value));
    } catch { memory.set(name, value ?? null); }
  }
  const metaOf = (name) => readLocal(META)?.[name] || null;
  function setMeta(name, value) {
    const all = { ...(readLocal(META) || {}) };
    if (value) all[name] = value; else delete all[name];
    writeLocal(META, Object.keys(all).length ? all : null);
  }

  async function push(kind, key) {
    const name = nameOf(kind, key);
    const value = readLocal(name);
    const sent = JSON.stringify(value);
    try {
      const { entry } = await request('PUT', { kind, key, value });
      // Changed again while it was on its way: that change has its own request.
      if (JSON.stringify(readLocal(name)) === sent) setMeta(name, entry.revision ? { revision: entry.revision } : null);
    } catch (error) { onError(error); }
  }

  function schedule(kind, key) {
    const id = nameOf(kind, key);
    clearTimer(pending.get(id)?.timer);
    pending.set(id, { kind, key, timer: setTimer(() => { pending.delete(id); push(kind, key); }, delayMs) });
  }

  return {
    storage(kind) {
      return {
        get: (key) => readLocal(nameOf(kind, key)),
        set(key, value) {
          const name = nameOf(kind, key);
          writeLocal(name, value ?? null);
          setMeta(name, { revision: metaOf(name)?.revision || '', dirty: true, at: now() });
          if (online) schedule(kind, key);
        },
      };
    },

    // Brings [{ kind, key }] up to date; resolves with the entries whose value in the browser changed.
    async pull(entries) {
      let answer;
      try { answer = await request('POST', { entries }); } catch (error) { onError(error); return []; }
      online = true;
      const changed = [];
      for (const { kind, key, value, revision, savedAt } of answer.entries) {
        const name = nameOf(kind, key);
        const mine = readLocal(name);
        const meta = metaOf(name);
        const newer = meta?.dirty && (meta.revision === revision || meta.at > savedAt);
        if (newer || (value == null && mine != null && !meta?.revision)) { push(kind, key); continue; }
        if (JSON.stringify(value) !== JSON.stringify(mine)) { writeLocal(name, value); changed.push({ kind, key }); }
        setMeta(name, revision ? { revision } : null);
      }
      return changed;
    },

    // The page goes away: what still waits is sent now.
    flush() { for (const [id, { kind, key, timer }] of [...pending]) { clearTimer(timer); pending.delete(id); push(kind, key); } },
  };
}
