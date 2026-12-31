// What is running and how far it is: the state behind the task area (task-area.js) and api.ui.tasks.
// No DOM and no timers here. Progress is only what callers report; the time left is measured from it and
// left out while it cannot be told. docs/EXTENSION_API.md, "Tasks".
const MIN_ELAPSED_S = 3; // before that, one step decides the speed
const MIN_FRACTION = 0.08;
const AGREE = 1.35; // the overall and the recent speed may differ by this factor
const KEPT_DURATIONS = 80;

const finite = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const unit = (value) => Math.min(1, Math.max(0, Number(value)));
const text = (value) => String(value ?? '').trim();

function readStages(stages) {
  if (!Array.isArray(stages)) return [];
  return stages.filter((stage) => stage && text(stage.id)).map((stage) => ({
    id: text(stage.id), label: text(stage.label) || text(stage.id), weight: finite(stage.weight) && Number(stage.weight) >= 0 ? Number(stage.weight) : null,
  }));
}

/** Share of the current stage (or of the whole task without stages) that is done; null when unknown. */
export function stageFraction(task) {
  if (finite(task.fraction)) return unit(task.fraction);
  if (finite(task.done) && finite(task.total) && Number(task.total) > 0) return unit(task.done / task.total);
  return null;
}

/** Share of the whole task: `known` is false where the current stage reports nothing (the share of what is behind it stays). */
export function overallFraction(task) {
  const own = stageFraction(task);
  if (!task.stages.length) return { value: own, known: own !== null };
  const at = task.stages.findIndex((stage) => stage.id === task.stage);
  const sum = task.stages.reduce((total, stage) => total + (stage.weight ?? 0), 0);
  // Without weights the stages say nothing about time: only their number is shown.
  if (at < 0 || !(sum > 0) || task.stages.some((stage) => stage.weight === null)) return { value: null, known: false };
  const before = task.stages.slice(0, at).reduce((total, stage) => total + stage.weight, 0);
  return { value: unit((before + task.stages[at].weight * (own ?? 0)) / sum), known: own !== null };
}

/** Seconds left, or null while that cannot be told. */
export function secondsLeft(task, now) {
  if (task.state !== 'running' || task.etaS === null) return null;
  if (finite(task.etaS)) {
    const left = Number(task.etaS) - (now - task.etaAt) / 1000;
    return left > 0 && settled(task, now, left) ? left : null; // overdue: the figure was wrong
  }
  return measuredLeft(task, now) ?? rememberedLeft(task, now);
}

// A caller's figure counts once it has held for a while: the moment of the end that its last reports named stays the
// same within a quarter of the time left. One that keeps moving would only mislead.
const HOLD_REPORTS = 3;
const HOLD_MS = 1500;
function settled(task, now, left) {
  const window = Math.max(6000, 0.4 * (now - task.startedAt));
  const recent = task.ends.filter((entry) => now - entry.at <= window);
  if (recent.length < HOLD_REPORTS || now - recent[0].at < HOLD_MS) return false;
  const moments = recent.map((entry) => entry.end);
  return Math.max(...moments) - Math.min(...moments) <= 1000 * (left / 4 + 1);
}

// By an earlier run of the same kind, where the current stage does not say how far it is. Only when the caller
// has said what is comparable; overdue means that this run is another one after all.
function rememberedLeft(task, now) {
  const { memory } = task;
  // A second into the run at the earliest: until then a warm run is not told from a cold one.
  if (!memory || !task.comparable || now - task.startedAt < 1000 || (stageFraction(task) ?? 0) >= MIN_FRACTION) return null;
  if (!task.stages.length) { const left = memory.t - (now - task.startedAt) / 1000; return left > 0 ? left : null; }
  const at = task.stages.findIndex((stage) => stage.id === task.stage);
  if (at < 0 || !memory.s) return null;
  const left = (memory.s[task.stage] ?? 0) - (now - task.stageAt) / 1000;
  return left > 0 ? left + task.stages.slice(at + 1).reduce((total, stage) => total + (memory.s[stage.id] ?? 0), 0) : null;
}

function measuredLeft(task, now) {
  // Speed of the current stage from its own reports: over all of it and over its last third.
  const share = stageFraction(task);
  const { samples } = task;
  const spent = (now - task.stageAt) / 1000;
  if (share === null || share < MIN_FRACTION || share >= 1 || (now - task.startedAt) / 1000 < MIN_ELAPSED_S || spent < 1 || samples.length < 3) return null;
  const last = samples[samples.length - 1];
  if ((now - last.at) / 1000 > Math.max(4, spent / 4)) return null; // it stands still
  let first = { at: task.stageAt, value: 0 };
  for (const sample of samples) { if (last.at - sample.at < Math.max(1000, spent * 1000 / 3)) break; first = sample; }
  if (!(last.value > first.value)) return null;
  const average = (last.at - task.stageAt) / 1000 / last.value;
  const recent = (last.at - first.at) / 1000 / (last.value - first.value);
  if (Math.max(average, recent) > AGREE * Math.min(average, recent)) return null;
  const whole = Math.sqrt(average * recent); // seconds for all of the stage
  const own = Math.max(0, whole * (1 - share) - (now - last.at) / 1000);
  if (!task.stages.length) return own;
  // The stages to come, by their weights and what a unit of weight took so far.
  const at = task.stages.findIndex((stage) => stage.id === task.stage);
  const coming = task.stages.slice(at + 1);
  if (at < 0) return null;
  if (!coming.length) return own;
  if (task.stages.some((stage) => stage.weight === null) || !(task.stages[at].weight > 0)) return null;
  const perUnit = whole / task.stages[at].weight;
  const rest = perUnit * coming.reduce((total, stage) => total + stage.weight, 0);
  if (rest > own) { // then the weights have to have been right until now
    const before = task.stages.slice(0, at).reduce((total, stage) => total + stage.weight, 0);
    const former = before > 0 ? (task.stageAt - task.startedAt) / 1000 / before : perUnit;
    if (Math.max(former, perUnit) > AGREE * AGREE * Math.min(former, perUnit)) return null;
  }
  return own + rest;
}

/** "3 s", "1 min 20 s", "1 h 5 min" */
export function duration(seconds) {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole} s`;
  if (whole < 3600) return `${Math.floor(whole / 60)} min${whole % 60 ? ` ${whole % 60} s` : ''}`;
  return `${Math.floor(whole / 3600)} h${Math.floor(whole % 3600 / 60) ? ` ${Math.floor(whole % 3600 / 60)} min` : ''}`;
}

/** An estimate is not told to the second: 7 s, 15 s, 40 s, 2 min 30 s. */
export function roughDuration(seconds) {
  const step = seconds < 10 ? 1 : seconds < 60 ? 5 : seconds < 300 ? 10 : 60;
  return duration(Math.max(1, Math.round(seconds / step) * step));
}

/**
 * The tasks, in the order they were started. `onChange(task, what)` hears 'started', 'updated', 'ended', 'removed'
 * and 'paint'; `durations` is a { get, set } for what earlier runs took.
 */
export function createTaskBoard({ now = () => performance.now(), onChange = () => {}, durations = null, frame = null } = {}) {
  const tasks = new Map(); // `${source}/${id}` -> record
  let serial = 0;

  const snapshot = (task) => {
    const at = task.stages.findIndex((stage) => stage.id === task.stage);
    const left = secondsLeft(task, now());
    const share = overallFraction(task);
    return Object.freeze({
      id: task.id, source: task.source, title: task.title, state: task.state, message: task.message,
      stage: task.stage, stageLabel: at >= 0 ? task.stages[at].label : text(task.stage), stageNumber: at + 1, stageCount: task.stages.length,
      fraction: share.value, stageFraction: stageFraction(task), known: share.known,
      done: finite(task.done) ? Number(task.done) : null, total: finite(task.total) ? Number(task.total) : null,
      detail: task.note || task.detail, elapsedS: ((task.endedAt ?? now()) - task.startedAt) / 1000, etaS: left, lastS: task.memory?.t ?? null,
      cancellable: task.state === 'running' && typeof task.cancel === 'function', serial: task.serial, shown: task.shown,
    });
  };

  const end = (task, state, message) => {
    if (task.endedAt !== null) return;
    task.state = state;
    task.message = text(message);
    task.endedAt = now();
    leaveStage(task);
    if (state === 'done') rememberDuration(task);
    onChange(task, 'ended');
  };
  const recalled = () => { try { return durations?.get() || {}; } catch { return {}; } };
  const tenths = (seconds) => Math.round(seconds * 10) / 10;
  // Kept as { t: seconds of the run, s: { stage: seconds } } under the kind of the task, the latest last.
  const rememberDuration = (task) => {
    const seconds = (task.endedAt - task.startedAt) / 1000;
    if (!durations || seconds < 1) return;
    const entry = { t: tenths(seconds), ...(task.stages.length ? { s: Object.fromEntries(Object.entries(task.stageTimes).map(([id, spent]) => [id, tenths(spent)])) } : {}) };
    const entries = [...Object.entries(recalled()).filter(([kind]) => kind !== task.kind), [task.kind, entry]].slice(-KEPT_DURATIONS);
    try { durations.set(Object.fromEntries(entries)); } catch { /* full or blocked storage: the figure is a convenience */ }
  };

  const leaveStage = (task) => { if (task.stage) task.stageTimes[task.stage] = (task.stageTimes[task.stage] || 0) + (now() - task.stageAt) / 1000; };
  // What the last run of this kind took; its stages also weigh the stages of this one.
  const remember = (task) => {
    const found = recalled()[task.kind];
    task.memory = finite(found?.t) ? found : null;
    if (task.memory?.s && (task.comparable || task.stages.some((stage) => stage.weight === null))) {
      for (const stage of task.stages) stage.weight = finite(task.memory.s[stage.id]) ? Number(task.memory.s[stage.id]) : 0;
    }
  };

  function start(spec = {}, owner = '') {
    const source = text(owner || spec.source) || 'viewer';
    const id = text(spec.id) || `task-${serial + 1}`;
    const key = `${source}/${id}`;
    const kind = `${source}/${text(spec.kind) || id}`;
    serial += 1;
    const at = now();
    const before = tasks.get(key);
    const task = {
      key, id, source, kind, serial, title: text(spec.title) || id, stages: readStages(spec.stages), cancel: spec.cancel || null,
      stage: null, done: null, total: null, fraction: null, etaS: undefined, etaAt: at, detail: '', note: '', state: 'running', message: '',
      startedAt: at - (finite(spec.elapsedS) ? Math.max(0, Number(spec.elapsedS)) * 1000 : 0), stageAt: at, endedAt: null, samples: [], ends: [], stageTimes: {}, memory: null, comparable: Boolean(text(spec.kind)),
      shown: Boolean(before?.shown), // the row on screen is taken over
    };
    if (task.stages.length) task.stage = task.stages[0].id;
    remember(task);
    const mine = () => tasks.get(key) === task && task.endedAt === null;
    tasks.set(key, task);
    onChange(task, 'started');

    const update = (patch = {}) => {
      if (!mine() || !patch) return handle;
      if (patch.title !== undefined) task.title = text(patch.title) || task.title;
      if (patch.stages !== undefined) task.stages = readStages(patch.stages);
      if (patch.kind !== undefined) { task.kind = `${source}/${text(patch.kind) || id}`; task.comparable = Boolean(text(patch.kind)); }
      if (patch.stages !== undefined || patch.kind !== undefined) remember(task);
      if (patch.cancel !== undefined) task.cancel = patch.cancel;
      if (patch.stage !== undefined && patch.stage !== task.stage) {
        leaveStage(task);
        task.stage = patch.stage === null ? null : text(patch.stage);
        // What was reported belonged to the former stage.
        Object.assign(task, { done: null, total: null, fraction: null, detail: '', etaS: undefined, stageAt: now(), samples: [] });
      }
      for (const field of ['done', 'total', 'fraction']) if (patch[field] !== undefined) task[field] = patch[field];
      // A share given on its own replaces a count, and the other way round.
      if (patch.fraction !== undefined && patch.done === undefined && patch.total === undefined) task.done = task.total = null;
      else if (patch.done !== undefined && patch.fraction === undefined) task.fraction = null;
      if (patch.detail !== undefined) task.detail = text(patch.detail);
      if (patch.etaS !== undefined) { task.etaS = finite(patch.etaS) ? Number(patch.etaS) : null; task.etaAt = now(); if (task.etaS === null) task.ends.length = 0; else { task.ends.push({ at: now(), end: now() + task.etaS * 1000 }); if (task.ends.length > 400) task.ends.splice(0, 200); } }
      const share = stageFraction(task);
      const { samples } = task;
      if (share !== null && (!samples.length || share !== samples[samples.length - 1].value)) {
        if (samples.length && share < samples[samples.length - 1].value) { samples.length = 0; task.stageAt = now(); } // it began again
        samples.push({ at: now(), value: share });
        if (samples.length > 240) samples.splice(1, 120);
      }
      onChange(task, 'updated');
      return handle;
    };
    const handle = Object.freeze({
      id,
      update,
      done(detail) { if (mine()) end(task, 'done', detail); },
      fail(message) { if (mine()) end(task, task.state === 'cancelling' ? 'cancelled' : 'failed', message instanceof Error ? message.message : message); },
      /** Ends without a result and without an error. */
      cancelled(detail) { if (mine()) end(task, 'cancelled', detail); },
      /** Shows the row now and resolves when it has been painted: await it before work that blocks the page. */
      paint() { if (mine()) { task.shown = true; onChange(task, 'paint'); } return frame ? frame() : Promise.resolve(); },
      get active() { return mine(); },
    });
    if (spec.signal) {
      const stop = () => { if (mine()) end(task, 'cancelled', ''); };
      if (spec.signal.aborted) stop(); else spec.signal.addEventListener?.('abort', stop, { once: true });
    }
    return handle;
  }

  /** The user's Cancel: the row ends when `cancel()` has returned or its promise has settled. */
  async function cancel(key) {
    const task = tasks.get(key);
    if (!task || task.state !== 'running' || typeof task.cancel !== 'function') return;
    task.state = 'cancelling';
    onChange(task, 'updated');
    try { await task.cancel(); } catch (error) { console.warn(`[VL3D] cancelling ${task.title} failed`, error); }
    if (tasks.get(key) === task) end(task, 'cancelled', '');
  }
  const remove = (key) => { const task = tasks.get(key); if (task) { tasks.delete(key); onChange(task, 'removed'); } };

  return Object.freeze({
    start, cancel, remove,
    /** Something the host knows about a row: shown in place of its detail until it is ''. */
    note(key, words) { const task = tasks.get(key); if (task && task.note !== words) { task.note = words; onChange(task, 'updated'); } },
    show(key) { const task = tasks.get(key); if (task) task.shown = true; },
    /** Ended well, and nothing to say about it: the row goes at once. Its duration is remembered. */
    finish(key) { const task = tasks.get(key); if (task?.endedAt === null) { leaveStage(task); task.state = 'done'; task.endedAt = now(); rememberDuration(task); } remove(key); },
    dropSource(source) { for (const task of [...tasks.values()]) if (task.source === source) remove(task.key); },
    records: () => [...tasks.values()],
    snapshot,
    list: () => [...tasks.values()].map(snapshot),
  });
}
