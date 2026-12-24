// "View options" panel, generated from the option registry: one row per option (grouped, filterable),
// each with its switch, a one-line description and a cost badge. Existing controls with stable DOM
// ids (#outlineToggle, #edgeDetail, …) are moved into their option's row and keep working.
import { byId } from '../dom.js';
import { escapeHtml } from '../util.js';
import { applyPreset, bindControl, getOption, optionDefinitions, setOption, subscribeOptions } from '../option-registry.js';

const COST_TEXT = {
  free: ['free', 'No cost until it is used'],
  light: ['light', 'Small cost on interaction (pointer moves, camera moves)'],
  frame: ['frame', 'Adds work to still frames while active'],
};

function rowControl(option) {
  const existing = option.control ? byId(option.control) : null;
  // Adopt an existing checkbox/select (with its label) when it lives in the appearance toolbar.
  if (existing && existing.closest('#appearanceToolbar') && !existing.closest('#textLabelsControl')) {
    bindControl(option.id, existing);
    const label = existing.closest('label') || existing;
    label.querySelector('.control-label, span')?.setAttribute('hidden', '');
    return { element: label, adopted: true };
  }
  if (existing) bindControl(option.id, existing); // e.g. #sectionGhost, #textLabelsToggle stay where they are
  let input;
  if (option.type === 'boolean') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(getOption(option.id));
    input.addEventListener('change', () => setOption(option.id, input.checked, { source: 'user' }));
  } else if (option.type === 'choice') {
    input = document.createElement('select');
    input.innerHTML = option.choices.map((choice) => `<option value="${escapeHtml(choice.value)}">${escapeHtml(choice.label)}</option>`).join('');
    input.value = String(getOption(option.id));
    input.addEventListener('change', () => setOption(option.id, input.value, { source: 'user' }));
  } else {
    input = document.createElement('input');
    input.type = 'number';
    Object.assign(input, { min: option.min ?? 0, max: option.max ?? 100, step: option.step ?? 1 });
    input.value = String(getOption(option.id));
    input.addEventListener('change', () => setOption(option.id, input.value, { source: 'user' }));
  }
  input.id = `viewOption-${option.id}`;
  input.dataset.viewOption = option.id;
  return { element: input, adopted: false, input };
}

export function buildViewOptionsPanel() {
  const list = byId('viewOptionsList');
  if (!list) return;
  const groups = new Map();
  const rows = [];
  for (const option of optionDefinitions()) {
    if (!groups.has(option.group)) {
      const group = document.createElement('fieldset');
      group.className = 'view-options-group';
      group.innerHTML = `<legend>${escapeHtml(option.group)}</legend>`;
      groups.set(option.group, group);
      list.append(group);
    }
    const row = document.createElement('div');
    row.className = 'view-option';
    row.dataset.option = option.id;
    const control = rowControl(option);
    const [costLabel, costTitle] = COST_TEXT[option.cost] || COST_TEXT.light;
    const text = document.createElement('label');
    text.className = 'view-option-text';
    if (control.input) text.htmlFor = control.input.id;
    text.innerHTML = `<span class="view-option-title">${escapeHtml(option.title)}</span><span class="view-option-cost" data-cost="${escapeHtml(option.cost)}" title="${escapeHtml(costTitle)}">${escapeHtml(costLabel)}</span><span class="view-option-description">${escapeHtml(option.description || '')}</span>`;
    // A number option with an adopted checkbox (module names) also gets its count field.
    row.append(control.element, text);
    if (option.type === 'number' && control.adopted) {
      const count = document.createElement('input');
      Object.assign(count, { type: 'number', min: option.min ?? 0, max: option.max ?? 100, step: option.step ?? 1, value: String(getOption(option.id)) });
      count.id = `viewOption-${option.id}`;
      count.dataset.viewOption = option.id;
      count.setAttribute('aria-label', `${option.title}: most shown`);
      count.addEventListener('change', () => setOption(option.id, count.value, { source: 'user' }));
      row.append(count);
    }
    row.title = option.description || '';
    groups.get(option.group).append(row);
    rows.push({ row, haystack: `${option.title} ${option.group} ${option.description || ''} ${option.id}`.toLowerCase() });
  }
  // Keep generated inputs in step with changes from presets, the API or the adopted controls.
  subscribeOptions(({ id, value }) => {
    for (const input of list.querySelectorAll(`[data-view-option="${id}"]`)) {
      if (input.type === 'checkbox') input.checked = Boolean(value);
      else if (String(input.value) !== String(value)) input.value = String(value);
    }
  });
  byId('viewOptionsSearch')?.addEventListener('input', (event) => {
    const words = String(event.target.value || '').toLowerCase().split(/\s+/).filter(Boolean);
    for (const { row, haystack } of rows) row.hidden = words.some((word) => !haystack.includes(word));
    for (const group of groups.values()) group.hidden = ![...group.querySelectorAll('.view-option')].some((row) => !row.hidden);
  });
  for (const button of document.querySelectorAll('[data-view-preset]')) {
    button.addEventListener('click', () => applyPreset(button.dataset.viewPreset, { source: 'user' }));
  }
}

/** One-time notice: software rendering detected, low-resource options chosen. */
export function showLowResourceNotice(rendererName) {
  const notice = byId('viewOptionsNotice');
  if (!notice) return;
  notice.innerHTML = `Software rendering (${escapeHtml(rendererName)}): using the <strong>Low resource</strong> view options. <button type="button" data-open-view-options>View options</button> <button type="button" data-dismiss aria-label="Dismiss">×</button>`;
  notice.hidden = false;
  const close = () => { notice.hidden = true; };
  notice.querySelector('[data-dismiss]')?.addEventListener('click', close);
  notice.querySelector('[data-open-view-options]')?.addEventListener('click', () => {
    const details = byId('appearanceToolbar');
    if (details) details.open = true;
    byId('viewOptionsSearch')?.focus();
    close();
  });
  window.setTimeout(close, 15000);
}
