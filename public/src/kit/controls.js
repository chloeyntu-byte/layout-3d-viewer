// kit.form, tabs, progress, empty, badge, numberInput (docs/EXTENSION_API.md, "UI kit").
import { button, el, icon, uid } from './dom.js';

/** kit.badge(text, { kind: 'neutral'|'info'|'ok'|'warn'|'error', title }) -> element */
export function badge(text, options = {}) {
  const node = el('span', `vl3d-kit-badge is-${options.kind || 'neutral'}`, String(text));
  if (options.title) node.title = options.title;
  return node;
}

/** Reads what people type: 5.8e7, 1,200, "0.35 " … NaN when it is not a number. */
export function parseNumber(text) {
  const cleaned = String(text ?? '').trim().replace(/\s|,(?=\d{3}\b)/g, '').replace('µ', 'u');
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(cleaned) ? Number(cleaned) : Number.NaN;
}
/** Why a number is not acceptable, or '' (spec: { min, max, integer, required, validate }). */
export function numberProblem(value, spec = {}) {
  if (value == null) return spec.required === false ? '' : 'Enter a number';
  if (!Number.isFinite(value)) return 'Enter a number';
  if (spec.integer && !Number.isInteger(value)) return 'Enter a whole number';
  if (spec.min != null && value < spec.min) return `At least ${spec.min}`;
  if (spec.max != null && value > spec.max) return `At most ${spec.max}`;
  return spec.validate?.(value) || '';
}
const shownNumber = (value) => (value == null ? '' : Math.abs(value) >= 1e6 || (value !== 0 && Math.abs(value) < 1e-4) ? value.toExponential().replace('e+', 'e') : String(Number(value.toPrecision(12))));

/** kit.numberInput(container, { value, unit?, min?, max?, step?, integer?, required?, label?, placeholder?, validate?, retype?, onChange }).
 *  `retype()` true: typing the value that is shown already is an entry, too (it was only a suggestion). */
export function numberInput(container, options = {}) {
  const root = el('span', 'vl3d-kit vl3d-kit-number');
  const input = el('input');
  input.type = 'text';
  input.inputMode = 'decimal';
  input.autocomplete = 'off';
  input.spellcheck = false;
  if (options.id) input.id = options.id;
  if (options.label) input.setAttribute('aria-label', options.unit ? `${options.label} (${options.unit})` : options.label);
  if (options.placeholder) input.placeholder = options.placeholder;
  input.disabled = options.disabled === true;
  const problem = el('span', 'vl3d-kit-problem');
  problem.id = uid('problem');
  problem.setAttribute('role', 'alert');
  problem.hidden = true;
  root.append(input);
  if (options.unit) root.append(el('span', 'vl3d-kit-number-unit', options.unit));
  root.append(problem);
  container?.append(root);
  let value = options.value ?? null;
  const spec = { ...options, required: options.required ?? true };
  const report = (text) => {
    problem.textContent = text;
    problem.hidden = !text;
    if (text) { input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-describedby', problem.id); } else { input.removeAttribute('aria-invalid'); input.removeAttribute('aria-describedby'); }
  };
  const show = () => { input.value = shownNumber(value); report(''); };
  // Applies the typed text; an unusable entry stays visible with its reason and the old value stays in effect.
  let typed = false;
  input.addEventListener('input', () => { typed = true; });
  const commit = () => {
    const next = input.value.trim() === '' ? null : parseNumber(input.value);
    const reason = numberProblem(next, spec);
    if (reason) { report(reason); return; }
    const changed = next !== value || (typed && next != null && options.retype?.() === true);
    typed = false;
    value = next;
    show();
    if (changed) options.onChange?.(value);
  };
  input.addEventListener('change', commit);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); commit(); }
    else if (event.key === 'Escape' && (input.value !== shownNumber(value) || !problem.hidden)) { event.preventDefault(); event.stopPropagation(); show(); }
    else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const base = parseNumber(input.value);
      const step = (options.step || 1) * (event.shiftKey ? 10 : 1) * (event.key === 'ArrowUp' ? 1 : -1);
      const next = Number(((Number.isFinite(base) ? base : value ?? 0) + step).toPrecision(12));
      input.value = shownNumber(Math.min(options.max ?? Infinity, Math.max(options.min ?? -Infinity, next)));
      commit();
    }
  });
  show();
  return Object.freeze({
    element: root, input,
    get value() { return value; },
    set(next) { value = next ?? null; show(); },
    setDisabled(state) { input.disabled = Boolean(state); },
  });
}

/**
 * kit.form(container, { fields: [{ id, type, label, value, unit?, help?, options?, min?, max?, step?, visible?(values), … }], onChange(values, id) })
 * Types: number, range, select, segmented, checkbox, text, note, heading, buttons.
 */
export function form(container, spec = {}) {
  const root = el('div', 'vl3d-kit vl3d-kit-form');
  const fields = new Map();
  const values = {};
  const applyVisibility = () => { for (const field of fields.values()) if (field.spec.visible) field.row.hidden = !field.spec.visible({ ...values }); };
  const changed = (id, value) => { values[id] = value; applyVisibility(); spec.onChange?.({ ...values }, id); };

  const controls = {
    number(field, id) {
      const control = numberInput(null, { ...field, id, label: field.label, value: field.value, onChange: (value) => changed(field.id, value) });
      return { node: control.element, set: control.set, disable: control.setDisabled };
    },
    text(field, id) {
      const input = el('input', 'vl3d-kit-text');
      Object.assign(input, { type: 'text', id, value: field.value ?? '', placeholder: field.placeholder || '' });
      input.addEventListener('change', () => changed(field.id, input.value));
      return { node: input, set: (value) => { input.value = value ?? ''; }, disable: (state) => { input.disabled = state; } };
    },
    select(field, id) {
      const input = el('select');
      input.id = id;
      for (const option of field.options || []) { const [value, title] = Array.isArray(option) ? option : [option, option]; const item = el('option', '', String(title)); item.value = String(value); input.append(item); }
      input.value = String(field.value ?? '');
      const original = (text) => { const found = (field.options || []).map((option) => (Array.isArray(option) ? option[0] : option)).find((value) => String(value) === text); return found ?? text; };
      input.addEventListener('change', () => changed(field.id, original(input.value)));
      return { node: input, set: (value) => { input.value = String(value ?? ''); }, disable: (state) => { input.disabled = state; } };
    },
    segmented(field, id) {
      const group = el('div', 'vl3d-kit-segments');
      group.id = id;
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', field.label || '');
      const buttons = (field.options || []).map((option) => {
        const [value, title, hint] = Array.isArray(option) ? option : [option, option];
        const item = el('button', '', String(title));
        item.type = 'button';
        item.setAttribute('role', 'radio');
        if (hint) item.title = hint;
        item.addEventListener('click', () => { if (values[field.id] !== value) { mark(value); changed(field.id, value); } });
        group.append(item);
        return { item, value };
      });
      const mark = (value) => { for (const entry of buttons) { const on = entry.value === value; entry.item.setAttribute('aria-checked', String(on)); entry.item.tabIndex = on ? 0 : -1; } if (!buttons.some((entry) => entry.value === value) && buttons[0]) buttons[0].item.tabIndex = 0; };
      group.addEventListener('keydown', (event) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const next = buttons[(buttons.findIndex((entry) => entry.item === document.activeElement) + step + buttons.length) % buttons.length];
        next.item.focus();
        next.item.click();
      });
      mark(field.value);
      return { node: group, set: mark, disable: (state) => { for (const entry of buttons) entry.item.disabled = state; } };
    },
    range(field, id) {
      const holder = el('span', 'vl3d-kit-range');
      const input = el('input');
      Object.assign(input, { type: 'range', id, min: field.min ?? 0, max: field.max ?? 1, step: field.step ?? 'any', value: field.value ?? 0 });
      const output = el('output');
      output.htmlFor = id;
      const show = () => { output.textContent = field.format ? field.format(Number(input.value)) : `${Number(Number(input.value).toPrecision(3))}${field.unit ? ` ${field.unit}` : ''}`; };
      // One update per frame while dragging; the last position always arrives.
      let pending = 0;
      input.addEventListener('input', () => { show(); if (!pending) pending = requestAnimationFrame(() => { pending = 0; changed(field.id, Number(input.value)); }); });
      show();
      holder.append(input, output);
      return { node: holder, set: (value) => { input.value = value; show(); }, disable: (state) => { input.disabled = state; } };
    },
    checkbox(field, id) {
      const input = el('input');
      Object.assign(input, { type: 'checkbox', id, checked: Boolean(field.value) });
      input.addEventListener('change', () => changed(field.id, input.checked));
      return { node: input, set: (value) => { input.checked = Boolean(value); }, disable: (state) => { input.disabled = state; } };
    },
  };

  for (const field of spec.fields || []) {
    const row = el('div', `vl3d-kit-field is-${field.type || 'text'}`);
    if (field.type === 'heading' || field.type === 'note') {
      const text = el(field.type === 'heading' ? 'h4' : 'p', '', field.text ?? field.label ?? '');
      row.append(text);
      fields.set(field.id || uid('field'), { row, spec: field, set: (value) => { text.textContent = value; } });
    } else if (field.type === 'buttons') {
      for (const entry of field.buttons || []) row.append(button(entry.label, { ...entry, onClick: () => entry.run?.({ ...values }) }));
      fields.set(field.id || uid('field'), { row, spec: field, set: () => {}, disable: (state) => { for (const node of row.children) node.disabled = state; } });
    } else {
      const id = uid('field');
      const control = (controls[field.type] || controls.text)(field, id);
      const label = el('label', 'vl3d-kit-label', field.label ?? field.id);
      if (field.type !== 'segmented') label.htmlFor = id;
      if (field.type === 'checkbox') row.append(control.node, label); else row.append(label, control.node);
      if (field.help) { const help = el('p', 'vl3d-kit-help', field.help); row.append(help); }
      if (field.disabled) control.disable(true);
      if (field.type === 'segmented' || field.type === 'checkbox' || field.type === 'select' || field.type === 'number' || field.type === 'range' || field.type === 'text' || !field.type) values[field.id] = field.value ?? null;
      fields.set(field.id, { row, spec: field, ...control });
    }
    root.append(row);
  }
  applyVisibility();
  container.append(root);
  return Object.freeze({
    element: root,
    values: () => ({ ...values }),
    /** Sets values without calling onChange (note and heading fields: their text). */
    set(patch) { for (const [id, value] of Object.entries(patch || {})) { const field = fields.get(id); if (!field) continue; field.set(value); if (id in values) values[id] = value; } applyVisibility(); },
    setDisabled(id, state) { fields.get(id)?.disable?.(Boolean(state)); },
    destroy() { root.remove(); },
  });
}

/** kit.tabs(container, { tabs: [{ id, title, render(panel) }], active?, label?, onChange(id) }): panels are built on first view. */
export function tabs(container, spec = {}) {
  const root = el('div', 'vl3d-kit vl3d-kit-tabs');
  const list = el('div', 'vl3d-kit-tablist');
  list.setAttribute('role', 'tablist');
  if (spec.label) list.setAttribute('aria-label', spec.label);
  root.append(list);
  const entries = (spec.tabs || []).map((tab) => {
    const head = el('button', 'vl3d-kit-tab', el('span', '', tab.title));
    const panel = el('div', 'vl3d-kit-tabpanel');
    head.type = 'button';
    head.id = uid('tab');
    panel.id = uid('panel');
    head.setAttribute('role', 'tab');
    head.setAttribute('aria-controls', panel.id);
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', head.id);
    panel.hidden = true;
    head.addEventListener('click', () => select(tab.id));
    list.append(head);
    root.append(panel);
    return { tab, head, panel, built: false, note: null };
  });
  let active = null;
  function select(id, { notify = true } = {}) {
    const entry = entries.find((candidate) => candidate.tab.id === id) || entries[0];
    if (!entry || active === entry) return;
    active = entry;
    for (const other of entries) { const on = other === entry; other.head.setAttribute('aria-selected', String(on)); other.head.tabIndex = on ? 0 : -1; other.panel.hidden = !on; }
    if (!entry.built) { entry.built = true; entry.tab.render?.(entry.panel); }
    if (notify) spec.onChange?.(entry.tab.id);
  }
  list.addEventListener('keydown', (event) => {
    const at = entries.indexOf(active);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: entries.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const entry = entries[(next + entries.length) % entries.length];
    select(entry.tab.id);
    entry.head.focus();
  });
  select(spec.active ?? entries[0]?.tab.id, { notify: false });
  container.append(root);
  return Object.freeze({
    element: root,
    get active() { return active?.tab.id ?? null; },
    select,
    panel: (id) => entries.find((entry) => entry.tab.id === id)?.panel || null,
    /** A short note next to the title (a count, "!"); '' removes it. */
    setNote(id, text, kind) { const entry = entries.find((candidate) => candidate.tab.id === id); if (!entry) return; entry.note?.remove(); entry.note = text ? badge(text, { kind }) : null; if (entry.note) entry.head.append(entry.note); },
    destroy() { root.remove(); },
  });
}

/** kit.progress(container, { label, value?, max?, onCancel? }): without `value` the length is unknown. Never animated. */
export function progress(container, spec = {}) {
  const root = el('div', 'vl3d-kit vl3d-kit-progress');
  const label = el('span', 'vl3d-kit-progress-label');
  label.setAttribute('role', 'status');
  const amount = el('span', 'vl3d-kit-progress-amount');
  const track = el('div', 'vl3d-kit-progress-track');
  const bar = el('div', 'vl3d-kit-progress-bar');
  track.setAttribute('role', 'progressbar');
  track.append(bar);
  root.append(label, amount);
  if (spec.onCancel) root.append(button('Cancel', { quiet: true, onClick: () => spec.onCancel() }));
  root.append(track);
  const current = { ...spec };
  const update = (patch = {}) => {
    Object.assign(current, patch);
    const max = current.max || 1;
    const known = Number.isFinite(current.value);
    const share = known ? Math.min(1, Math.max(0, current.value / max)) : 1;
    label.textContent = current.label || '';
    track.setAttribute('aria-label', current.label || 'Progress');
    amount.textContent = known ? (current.max ? `${Math.round(current.value).toLocaleString('en-US')} / ${Math.round(max).toLocaleString('en-US')}` : `${Math.round(share * 100)}%`) : '';
    root.classList.toggle('is-unknown', !known);
    bar.style.transform = `scaleX(${share})`;
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    if (known) track.setAttribute('aria-valuenow', String(Math.round(share * 100))); else track.removeAttribute('aria-valuenow');
  };
  update();
  container.append(root);
  return Object.freeze({ element: root, update, remove() { root.remove(); } });
}

/** kit.empty(container, { title, text?, icon?, actions?: [{ label, onClick, primary? }] }): what is missing and what to do about it. */
export function empty(container, spec = {}) {
  const root = el('div', 'vl3d-kit vl3d-kit-empty');
  if (spec.icon) root.append(icon(spec.icon));
  root.append(el('strong', '', spec.title || 'Nothing to show'));
  for (const text of [spec.text ?? []].flat()) root.append(text instanceof Node ? text : el('p', '', text));
  if (spec.actions?.length) { const row = el('div', 'vl3d-kit-empty-actions'); for (const action of spec.actions) row.append(button(action.label, action)); root.append(row); }
  container.append(root);
  return Object.freeze({ element: root, remove() { root.remove(); } });
}
