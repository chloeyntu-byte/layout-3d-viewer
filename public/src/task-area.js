// The task area in the lower right of the picture: one row per wait of the viewer or a plugin (task-model.js).
// It imports nothing of the viewer, so every module can report to it; the element is made with the first
// task. Nothing runs while there is no task; with one, the texts are renewed twice a second.
import { createTaskBoard, duration, roughDuration } from './task-model.js';

const SHOW_AFTER_MS = 400; // shorter waits are not worth a row
const DONE_STAYS_MS = 1000;
const MAX_ROWS = 3;
const ROW_PX = 85; // about the height of a row with its gap
const SHARE_OF_VIEW = 0.35; // of the picture's height at most
const RECENT_KEPT = 10;
const RECENT_STAYS_MS = 10000; // the line about what has ended, after the last row has gone
const COLLAPSED_KEY = 'vl3d.tasks.collapsed.v1';
const DURATIONS_KEY = 'vl3d.tasks.durations.v1';
const hasDocument = typeof document !== 'undefined';
const storage = () => { try { return globalThis.localStorage || null; } catch { return null; } };

let area = null; // { root, badge, badgeText, list, more, recent, history, live, host }
let ticking = 0;
let collapsed = storage()?.getItem(COLLAPSED_KEY) === '1';
let drawQueued = false;
let recent = []; // what has ended and was on screen, the latest first
let recentUntil = 0;
let recentTimer = 0;
let historyOpen = false;
const rows = new Map(); // key -> { element, … }
let slots = []; // from the bottom up: a key, or the height of the gap a row has left under others
const listeners = new Set();

const el = (tag, className, content) => { const element = document.createElement(tag); if (className) element.className = className; if (content !== undefined) element.textContent = content; return element; };

/** Resolves after the browser has painted what was changed before the call (or shortly after in a hidden page). */
export function afterPaint() {
  if (!hasDocument || typeof requestAnimationFrame !== 'function' || document.hidden) return new Promise((resolve) => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    const settle = () => { clearTimeout(fallback); resolve(); };
    const fallback = setTimeout(settle, 250);
    requestAnimationFrame(() => setTimeout(settle, 0));
  });
}

export const tasks = createTaskBoard({
  frame: afterPaint,
  durations: {
    get: () => JSON.parse(storage()?.getItem(DURATIONS_KEY) || '{}'),
    set: (value) => storage()?.setItem(DURATIONS_KEY, JSON.stringify(value)),
  },
  onChange(task, what) {
    for (const listener of listeners) listener(task, what);
    if (!hasDocument) return;
    if (what === 'started') setTimeout(() => { if (tasks.records().includes(task) && !task.shown && task.endedAt === null) { task.shown = true; draw(); } }, SHOW_AFTER_MS);
    if (what === 'ended') {
      if (task.state === 'failed') task.shown = true; // told, however soon it came
      if (!task.shown) { tasks.remove(task.key); return; }
      if (task.state !== 'failed') setTimeout(() => { if (tasks.records().includes(task)) tasks.remove(task.key); }, task.state === 'cancelled' ? 1500 : DONE_STAYS_MS);
      recent = [{ title: task.title, state: task.state, message: task.message, seconds: (task.endedAt - task.startedAt) / 1000, at: new Date() }, ...recent].slice(0, RECENT_KEPT);
      keepRecent();
      announce(task);
    }
    if (what === 'paint') draw(); else schedule();
  },
});

/** `listener(task, what)`: see createTaskBoard. */
export function onTasksChanged(listener) { listeners.add(listener); return () => listeners.delete(listener); }

function announce(task) {
  if (!area) return;
  const said = { done: 'finished', failed: 'failed', cancelled: 'cancelled' }[task.state];
  area.live.textContent = `${task.title}: ${said}${task.message ? `, ${task.message}` : ''}`;
}

function keepRecent() {
  recentUntil = performance.now() + RECENT_STAYS_MS;
  clearTimeout(recentTimer);
  recentTimer = setTimeout(draw, RECENT_STAYS_MS + 20);
}

function schedule() {
  if (drawQueued) return;
  drawQueued = true;
  setTimeout(() => { drawQueued = false; draw(); }, 60);
}

function build() {
  const host = document.getElementById('viewport') || document.body;
  const root = el('section', 'vl3d-tasks');
  root.setAttribute('aria-label', 'Tasks');
  const list = el('div', 'vl3d-tasks-list');
  list.id = 'vl3dTaskList';
  const badge = el('button', 'vl3d-tasks-badge');
  badge.type = 'button';
  badge.setAttribute('aria-controls', list.id);
  const dot = el('i', 'vl3d-tasks-dot');
  dot.setAttribute('aria-hidden', 'true');
  const badgeText = el('span');
  const chevron = el('span', 'vl3d-tasks-chevron');
  chevron.setAttribute('aria-hidden', 'true');
  badge.append(dot, badgeText, chevron);
  badge.addEventListener('click', () => {
    collapsed = !collapsed;
    try { storage()?.setItem(COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* for this page only */ }
    draw();
  });
  const more = el('p', 'vl3d-tasks-more');
  const live = el('span', 'vl3d-tasks-live');
  live.setAttribute('role', 'status');
  // What has ended: one line, and the last few on demand.
  const history = el('ol', 'vl3d-tasks-history');
  history.id = 'vl3dTaskHistory';
  history.tabIndex = 0;
  history.setAttribute('aria-label', 'Recent tasks');
  const recentButton = el('button', 'vl3d-tasks-badge vl3d-tasks-recent');
  recentButton.type = 'button';
  recentButton.setAttribute('aria-controls', history.id);
  recentButton.append(el('i', 'vl3d-tasks-dot'), el('span'));
  recentButton.addEventListener('click', () => { historyOpen = !historyOpen; if (!historyOpen) keepRecent(); draw(); });
  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !historyOpen) return;
    event.stopPropagation(); historyOpen = false; keepRecent(); draw(); recentButton.focus();
  });
  const foot = el('div', 'vl3d-tasks-foot');
  foot.append(recentButton, badge);
  root.append(list, more, history, foot, live);
  root.hidden = true;
  host.append(root);
  // What else sits in that corner (legends) moves up by this much.
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => host.style.setProperty('--vl3d-tasks-height', `${root.hidden ? 0 : root.offsetHeight}px`)).observe(root);
  return { root, badge, badgeText, list, more, recent: recentButton, history, live, host };
}

function createRow(task) {
  const element = el('article', 'vl3d-task');
  const title = el('strong', 'vl3d-task-title');
  const amount = el('span', 'vl3d-task-amount');
  const close = el('button', 'vl3d-task-close');
  close.type = 'button';
  const track = el('div', 'vl3d-task-track');
  track.setAttribute('role', 'progressbar');
  const bar = el('i', 'vl3d-task-bar');
  const sweep = el('i', 'vl3d-task-sweep');
  track.append(bar, sweep);
  const step = el('span', 'vl3d-task-step');
  const time = el('span', 'vl3d-task-time');
  close.addEventListener('click', () => {
    const now = tasks.records().find((candidate) => candidate.key === task.key);
    if (!now) return;
    const next = element.nextElementSibling || element.previousElementSibling;
    if (now.endedAt !== null) { keepRecent(); tasks.remove(now.key); draw(); (next?.querySelector('.vl3d-task-close:not([hidden])') || area.recent).focus(); } else tasks.cancel(now.key);
  });
  element.append(title, amount, close, track, step, time);
  element.dataset.task = task.id;
  element.dataset.source = task.source;
  return { element, title, amount, close, track, bar, sweep, step, time };
}

const gaps = [];
function gapAt(index, height) {
  gaps[index] ||= el('div', 'vl3d-task-gap');
  gaps[index].style.height = `${height}px`;
  return gaps[index];
}

const set = (element, value) => { if (element.textContent !== value) element.textContent = value; };

function drawRow(row, task) {
  const view = tasks.snapshot(task);
  const running = view.state === 'running' || view.state === 'cancelling';
  row.element.dataset.state = view.state;
  set(row.title, view.title);
  row.title.title = view.title;
  // The share of the whole; without stage weights the bar shows the current stage, and the line below says so.
  const share = view.state === 'done' ? 1 : view.fraction ?? view.stageFraction;
  const known = view.state === 'done' || view.known || view.stageFraction !== null;
  const percent = share === null ? null : Math.min(running ? 99 : 100, Math.floor(share * 100 + 1e-6));
  const whole = view.fraction !== null;
  row.element.classList.toggle('is-unknown', running && !known);
  row.bar.style.transform = `scaleX(${share ?? 0})`;
  row.track.setAttribute('aria-label', view.title);
  if (known && percent !== null) row.track.setAttribute('aria-valuenow', String(percent)); else row.track.removeAttribute('aria-valuenow');
  const elapsed = duration(view.elapsedS);
  // Next to a count of something else ("222 of 224 nets") the share says what it is a share of.
  const counted = view.total > 1 && view.done !== null;
  const ofWork = whole && (counted ? Math.abs(view.done / view.total - view.fraction) > 0.005 : /\d/.test(view.detail));
  set(row.amount, !running || percent === null || !known || !whole ? '' : `${percent}%${ofWork ? ' of work' : ''}`);
  if (running) {
    const count = view.total > 1 && view.done !== null ? `${Math.round(view.done).toLocaleString('en-US')} of ${Math.round(view.total).toLocaleString('en-US')}` : '';
    const stage = [view.stageLabel, !whole && view.stageFraction !== null ? `${percent}%` : '', view.detail || count].filter(Boolean).join(' · ');
    set(row.step, view.state === 'cancelling' ? 'Cancelling…' : [view.stageCount > 1 && view.stageNumber ? `${view.stageNumber}/${view.stageCount}` : '', stage || 'Working'].filter(Boolean).join(' '));
    set(row.time, view.etaS !== null ? `${elapsed} · about ${roughDuration(view.etaS)} left` : view.lastS && view.elapsedS >= 1 && view.elapsedS < view.lastS * 1.5 ? `${elapsed} · last time ${roughDuration(view.lastS)}` : elapsed);
  } else {
    set(row.step, view.message || { done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }[view.state]);
    set(row.time, elapsed);
  }
  row.step.title = row.step.textContent;
  const closable = view.state === 'running' ? view.cancellable : view.state === 'failed';
  row.close.hidden = !closable;
  const label = running ? 'Cancel' : 'Dismiss';
  set(row.close, label);
  row.close.setAttribute('aria-label', `${label}: ${view.title}`);
}

const rank = (task) => (task.endedAt === null ? 0 : task.state === 'failed' ? 1 : 2); // what runs, then what went wrong

const WORD = { done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
function drawRecent(past, busy) {
  const { recent: line, history } = area;
  line.hidden = !past;
  history.hidden = !historyOpen;
  if (!past) return;
  const last = recent[0];
  line.dataset.state = busy ? '' : last.state;
  set(line.lastElementChild, busy ? 'Recent' : `${WORD[last.state]}: ${last.title}`);
  line.title = historyOpen ? 'Close the list' : 'What has ended lately';
  line.setAttribute('aria-expanded', String(historyOpen));
  if (!historyOpen || history.firstChild?.entry === last && history.children.length === recent.length) return;
  history.style.maxHeight = `${Math.round((area.host.clientHeight || 900) * SHARE_OF_VIEW)}px`;
  history.replaceChildren(...recent.map((entry) => {
    const item = el('li');
    item.entry = entry;
    item.dataset.state = entry.state;
    const name = el('strong', '', entry.title);
    name.title = entry.title;
    const words = el('span', '', [entry.state === 'done' && entry.message ? '' : WORD[entry.state], entry.message].filter(Boolean).join(' · '));
    words.title = words.textContent;
    item.append(name, el('time', '', `${entry.at.toTimeString().slice(0, 5)} · ${duration(entry.seconds)}`), words);
    return item;
  }));
}

function draw() {
  if (!hasDocument) return;
  const shown = tasks.records().filter((task) => task.shown).sort((first, second) => first.serial - second.serial);
  const past = recent.length > 0 && (historyOpen || performance.now() < recentUntil);
  if (!shown.length && !past && !area) return;
  area ||= build();
  const running = shown.filter((task) => task.endedAt === null).length;
  const failed = shown.filter((task) => task.state === 'failed').length;
  const cancelled = shown.filter((task) => task.state === 'cancelled').length;
  // Rows that still run or failed come before those about to leave; together they leave most of the picture free.
  const most = Math.max(1, Math.min(MAX_ROWS, Math.floor((area.host.clientHeight || 900) * SHARE_OF_VIEW / ROW_PX)));
  const visible = (shown.length > most ? [...shown].sort((first, second) => rank(first) - rank(second) || first.serial - second.serial) : shown).slice(0, most);
  // Rows stay where they are while they are read: a new one goes on top or into a gap, and one that leaves keeps its place
  // open until those above it have gone, too.
  for (const [key, row] of rows) {
    if (visible.some((task) => task.key === key)) continue;
    slots[slots.indexOf(key)] = row.element.offsetHeight || 80;
    row.element.remove(); rows.delete(key);
  }
  while (slots.length && typeof slots.at(-1) === 'number') slots.pop();
  if (!collapsed) {
    for (const task of visible) {
      let row = rows.get(task.key);
      if (!row) {
        row = createRow(task); rows.set(task.key, row);
        const gap = slots.findIndex((slot) => typeof slot === 'number');
        if (gap >= 0) slots[gap] = task.key; else slots.push(task.key);
      }
      drawRow(row, task);
    }
    const wanted = slots.map((slot, index) => (typeof slot === 'number' ? gapAt(index, slot) : rows.get(slot).element));
    if (wanted.length !== area.list.children.length || wanted.some((element, index) => element !== area.list.children[index])) {
      const focused = area.list.contains(document.activeElement) ? document.activeElement : null;
      area.list.replaceChildren(...wanted);
      focused?.isConnected && focused.focus({ preventScroll: true });
    }
  }
  area.root.hidden = !shown.length && !past;
  area.badge.hidden = !shown.length;
  if (!recent.length || area.root.hidden) historyOpen = false;
  drawRecent(past, shown.length > 0);
  area.root.classList.toggle('is-collapsed', collapsed);
  area.root.classList.toggle('has-failed', failed > 0);
  area.root.classList.toggle('is-running', running > 0);
  area.root.classList.toggle('has-cancelled', cancelled > 0 && !running && !failed);
  area.list.hidden = collapsed || historyOpen;
  area.more.hidden = area.list.hidden || shown.length <= visible.length;
  set(area.more, `${shown.length - visible.length} more`);
  set(area.badgeText, [running ? `${running} running` : '', failed ? `${failed} failed` : '', !running && cancelled ? `${cancelled} cancelled` : '', !running && !failed && !cancelled ? 'Done' : ''].filter(Boolean).join(' · '));
  area.badge.setAttribute('aria-expanded', String(!collapsed));
  area.badge.title = collapsed ? 'Show the tasks' : 'Show only their number';
  if (area.root.hidden) area.host.style.setProperty('--vl3d-tasks-height', '0px');
  if (running && !ticking) ticking = setInterval(draw, 500);
  if (!running && ticking) { clearInterval(ticking); ticking = 0; }
}
