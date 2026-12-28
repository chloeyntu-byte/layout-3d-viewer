// DOM for analysis modes (docs/EXTENSION_API.md, "Modes"): the "Analysis" switcher, the "Excitation…"
// dialog and resizable docks. Created only when a mode exists; no canvas listeners, no per-frame work.

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.append(text);
  return node;
}

// How a mode reads next to its plugin's name: its short label, else its title without the name it repeats
// ("EMprobe: field" -> "Field", "Current density (Iprobe)" -> "Current density").
export function modeLabel(mode) {
  if (mode.shortLabel) return mode.shortLabel;
  const title = String(mode.title || mode.id);
  const plugin = String(mode.plugin || '');
  if (!plugin) return title;
  const name = plugin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rest = title.replace(new RegExp(`^${name}\\s*[:·–—-]\\s*`, 'i'), '').replace(new RegExp(`\\s*\\(${name}\\)$`, 'i'), '').trim();
  return rest ? rest[0].toUpperCase() + rest.slice(1) : title;
}

// The toolbar button: "RCprobe · Coupling", or the plugin alone when it has one mode.
export function activeLabel(modes, activeId) {
  const active = modes.find((mode) => mode.id === activeId);
  if (!active) return 'Analysis: Off';
  if (!active.plugin) return active.title;
  return modes.filter((mode) => mode.extension === active.extension).length > 1 ? `${active.plugin} · ${modeLabel(active)}` : active.plugin;
}

// The toolbar control: a menu button listing modes by plugin with their availability, the way to the
// plugin manager, and "Excitation…".
export function createModeSwitcher({ toolbar, onSelect, onExcitation, onManage }) {
  const cluster = element('div', 'toolbar-cluster vl3d-modes');
  cluster.setAttribute('role', 'group');
  cluster.setAttribute('aria-label', 'Analysis modes');
  const button = element('button', 'vl3d-modes-button', element('span', '', 'Analysis: Off'));
  button.type = 'button';
  button.id = 'vl3dModeButton';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  const menu = element('div', 'vl3d-modes-menu');
  menu.id = 'vl3dModeMenu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  const excitation = element('button', 'vl3d-excitation-button', 'Excitation…');
  excitation.type = 'button';
  excitation.id = 'vl3dExcitationButton';
  excitation.title = 'Terminal currents and voltages used by analysis modes';
  cluster.append(button, menu, excitation);
  const help = toolbar.querySelector('.navigation-short-help');
  if (help) toolbar.insertBefore(cluster, help);
  else toolbar.append(cluster);

  let items = [];
  const close = (focusButton = false) => {
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    if (focusButton) button.focus();
  };
  const outside = (event) => { if (!cluster.contains(event.target)) close(); };
  const open = () => {
    menu.hidden = false;
    // The button may stand near the right edge: the menu then opens towards the left.
    menu.style.left = '0';
    const over = menu.getBoundingClientRect().right - (window.innerWidth - 8);
    if (over > 0) menu.style.left = `${-Math.ceil(over)}px`;
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    (items.find((item) => item.getAttribute('aria-checked') === 'true' && !item.disabled) || items.find((item) => !item.disabled))?.focus();
  };
  button.addEventListener('click', () => (menu.hidden ? open() : close()));
  button.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
  });
  menu.addEventListener('keydown', (event) => {
    const enabled = [...items, ...menu.querySelectorAll('.vl3d-modes-manage')].filter((item) => !item.disabled);
    const index = enabled.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); close(true); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      enabled[(index + step + enabled.length) % enabled.length]?.focus();
    } else if (event.key === 'Home') { event.preventDefault(); enabled[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); enabled.at(-1)?.focus(); }
  });
  excitation.addEventListener('click', () => onExcitation());

  return {
    element: cluster,
    render(modes, activeId, { managed = false } = {}) {
      const active = modes.find((mode) => mode.id === activeId);
      const label = activeLabel(modes, activeId);
      button.firstElementChild.textContent = label;
      button.title = active ? `Analysis: ${active.plugin ? `${active.plugin}, ` : ''}${active.title}. Switch it off or to another mode` : 'Switch an analysis mode on';
      button.setAttribute('aria-label', active ? `Analysis: ${label}` : label);
      button.classList.toggle('is-active', Boolean(active));
      menu.textContent = '';
      const entries = [{ id: null, title: 'Off', description: 'No analysis mode', available: true }, ...modes];
      let group = menu;
      let groupId = null;
      items = entries.map((mode) => {
        if (mode.id && mode.extension !== groupId) {
          groupId = mode.extension;
          group = element('div');
          group.setAttribute('role', 'group');
          group.setAttribute('aria-label', mode.plugin || groupId);
          const heading = element('div', 'vl3d-modes-group', mode.plugin || groupId);
          heading.setAttribute('aria-hidden', 'true');
          // A plugin whose only mode carries its name needs no heading above it.
          if (mode.plugin !== modeLabel(mode) || modes.filter((entry) => entry.extension === groupId).length > 1) group.append(heading);
          menu.append(group);
        }
        const item = element('button', 'vl3d-modes-item');
        item.type = 'button';
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', String((mode.id ?? null) === (activeId ?? null)));
        item.dataset.mode = mode.id ?? '';
        item.disabled = !mode.available;
        const title = element('span', 'vl3d-modes-title', mode.id ? modeLabel(mode) : mode.title);
        const detail = element('span', 'vl3d-modes-detail', mode.available ? (mode.description || '') : (mode.reason || 'Not available'));
        item.append(title, detail);
        item.title = mode.available ? (mode.description || mode.title) : `${mode.title}: ${mode.reason || 'not available'}`;
        item.addEventListener('click', () => { close(true); onSelect(mode.id ?? null); });
        group.append(item);
        return item;
      });
      excitation.hidden = !modes.length;
      if (!modes.length) menu.append(element('p', 'vl3d-modes-none', 'Analysis comes from plugins: parasitics, magnetic field, current density, or your own. None is switched on.'));
      if (managed && onManage) {
        const manage = element('button', 'vl3d-modes-manage', modes.length ? 'Manage plugins…' : 'Install or switch on plugins…');
        manage.type = 'button';
        manage.setAttribute('role', 'menuitem');
        manage.addEventListener('click', () => { close(true); onManage(); });
        menu.append(manage);
      }
    },
    close,
    remove() { close(); cluster.remove(); },
  };
}

// A resizable dock below or right of the 3D viewport. The viewport box shrinks by the dock size (margin on
// the grid item), so the viewer's own resize observer re-sizes the renderer; closing restores it.
const VIEW_HEIGHT = 600; // a dock opens low enough to leave the picture this much, where the window allows

export function createDock({ viewport, title = '', position = 'bottom', size, remembered, onResize, onClose }) {
  const side = position === 'right' ? 'right' : 'bottom';
  const dock = element('section', `vl3d-dock vl3d-dock-${side}`);
  dock.setAttribute('role', 'region');
  dock.setAttribute('aria-label', title || 'Analysis results');
  const handle = element('div', 'vl3d-dock-handle');
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', side === 'bottom' ? 'horizontal' : 'vertical');
  handle.tabIndex = 0;
  handle.title = 'Drag (or use arrow keys) to resize';
  const header = element('div', 'vl3d-dock-header');
  const heading = element('strong', 'vl3d-dock-title', title);
  const closeButton = element('button', 'vl3d-dock-close', '×');
  closeButton.type = 'button';
  closeButton.title = 'Close the dock (the mode stays active)';
  closeButton.setAttribute('aria-label', 'Close dock');
  header.append(heading, closeButton);
  let body = element('div', 'vl3d-dock-body');
  dock.append(handle, header, body);
  document.body.append(dock);
  const marginProperty = side === 'bottom' ? 'marginBottom' : 'marginRight';
  const previousMargin = viewport.style[marginProperty];
  const limits = () => (side === 'bottom'
    ? [120, Math.max(160, Math.round(window.innerHeight * 0.7))]
    : [220, Math.max(260, Math.round(window.innerWidth * 0.6))]);
  let current = 0;
  const preferred = (wanted, chosen) => {
    if (Number(chosen) > 0) return Number(chosen);
    const height = Number(wanted) > 0 ? Number(wanted) : (side === 'bottom' ? 260 : 380);
    return side === 'bottom' ? Math.max(200, Math.min(height, viewport.clientHeight + current - VIEW_HEIGHT)) : height;
  };
  current = preferred(size, remembered);
  const place = () => {
    const rect = viewport.getBoundingClientRect();
    if (side === 'bottom') Object.assign(dock.style, { left: `${rect.left}px`, top: `${rect.bottom}px`, width: `${rect.width}px`, height: `${current}px` });
    else Object.assign(dock.style, { left: `${rect.right}px`, top: `${rect.top}px`, width: `${current}px`, height: `${rect.height}px` });
  };
  const apply = (value) => {
    const [low, high] = limits();
    current = Math.round(Math.min(high, Math.max(low, value)));
    viewport.style[marginProperty] = `${current}px`;
    place();
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
  observer?.observe(viewport);
  window.addEventListener('resize', place);
  let drag = null;
  handle.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    drag = { pointerId: event.pointerId, start: side === 'bottom' ? event.clientY : event.clientX, size: current };
    handle.setPointerCapture?.(event.pointerId);
  });
  handle.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const delta = (side === 'bottom' ? event.clientY : event.clientX) - drag.start;
    apply(drag.size - delta);
  });
  const endDrag = (event) => { if (drag && event.pointerId === drag.pointerId) { handle.releasePointerCapture?.(event.pointerId); drag = null; onResize?.(current); } };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('keydown', (event) => {
    const grow = side === 'bottom' ? 'ArrowUp' : 'ArrowLeft';
    const shrink = side === 'bottom' ? 'ArrowDown' : 'ArrowRight';
    if (event.key !== grow && event.key !== shrink) return;
    event.preventDefault();
    apply(current + (event.key === grow ? 24 : -24));
    onResize?.(current);
  });
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    observer?.disconnect();
    window.removeEventListener('resize', place);
    viewport.style[marginProperty] = previousMargin;
    dock.remove();
  };
  closeButton.addEventListener('click', () => { remove(); onClose?.(); });
  apply(current);
  return {
    element: dock,
    side,
    get body() { return body; },
    /** An empty body in place of the present one and whatever listens on it. */
    renew() { const next = element('div', 'vl3d-dock-body'); body.replaceWith(next); body = next; },
    /** For another mode: the size its user chose, else room for what it asks for; never smaller without being asked. */
    fit(wanted, chosen) { const next = preferred(wanted, chosen); if (Number(chosen) > 0 ? next !== current : next > current) apply(next); },
    get size() { return current; },
    setTitle(value) { heading.textContent = value; dock.setAttribute('aria-label', value || 'Analysis results'); },
    resize: apply,
    remove,
    get removed() { return removed; },
  };
}

// "Excitation…" dialog: load a JSON file, show the terminal table, clear.
export function openExcitationDialog({ current, onLoad, onClear }) {
  document.getElementById('vl3dExcitationDialog')?.remove();
  const dialog = element('dialog', 'vl3d-excitation-dialog');
  dialog.id = 'vl3dExcitationDialog';
  dialog.setAttribute('aria-labelledby', 'vl3dExcitationTitle');
  const heading = element('h2', '', 'Excitation');
  heading.id = 'vl3dExcitationTitle';
  const note = element('p', 'vl3d-excitation-note');
  const table = element('table', 'vl3d-excitation-table');
  const message = element('p', 'vl3d-excitation-message');
  message.setAttribute('role', 'status');
  const actions = element('div', 'vl3d-excitation-actions');
  const input = element('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.id = 'vl3dExcitationFile';
  input.className = 'visually-hidden';
  const load = element('button', '', 'Load JSON…');
  load.type = 'button';
  const clear = element('button', '', 'Clear');
  clear.type = 'button';
  const done = element('button', 'button accent-button', 'Close');
  done.type = 'button';
  actions.append(input, load, clear, done);
  const scroll = element('div', 'vl3d-excitation-scroll');
  scroll.append(table);
  dialog.append(heading, note, scroll, message, actions);
  const render = (document) => {
    table.textContent = '';
    clear.disabled = !document;
    if (!document) {
      note.textContent = 'No excitation is set. Each analysis mode uses its own default (for an inductor or transformer: 1 A in at one end and out at the other). Load a vl3d.excitation.v1 or .v2 JSON file, for example one exported from a simulation.';
      return;
    }
    const { terminals } = document;
    const has = (key) => terminals.some((terminal) => terminal[key] != null);
    const waves = terminals.filter((terminal) => terminal.waveform).length;
    note.textContent = `${document.label ? `${document.label} · ` : ''}source: ${document.source}${document.frequencyHz ? ` · ${document.frequencyHz} Hz` : ''} · ${terminals.length} terminal(s)`;
    if (document.waveforms || waves) {
      const file = document.waveforms?.path || terminals.find((terminal) => terminal.waveform).waveform.file;
      const badge = element('span', 'vl3d-kit-badge is-info', `waveforms: ${String(file).split(/[\\/]/).pop()}`);
      badge.title = `${file} · ${waves} of ${terminals.length} terminals refer to it. The file is read by the analysis plugin, not here.`;
      note.append(' ', badge);
    }
    // Statistics columns only when some terminal carries them.
    const columns = [
      ['Terminal', (terminal) => terminal.id],
      ['Located by', (terminal) => (terminal.pin ? `pin ${terminal.pin.hierPath ? `${terminal.pin.hierPath}::` : ''}${terminal.pin.name}`
        : terminal.net != null ? `net ${terminal.net}` : terminal.at ? `at (${terminal.at.x}, ${terminal.at.y})${terminal.at.layer ? ` ${terminal.at.layer}` : ''}`
          : `shape ${terminal.shapeIndex}`)],
      ['Current (A)', (terminal) => terminal.currentA],
      ...[['currentAvgA', 'Avg (A)'], ['currentRmsA', 'RMS (A)'], ['currentPeakA', 'Peak (A)']].filter(([key]) => has(key)).map(([key, title]) => [title, (terminal) => terminal[key]]),
      ['Voltage (V)', (terminal) => terminal.voltageV],
      ['Phase (°)', (terminal) => terminal.phaseDeg],
      ...(waves ? [['Waveform', (terminal) => (terminal.waveform ? `row ${terminal.waveform.index}` : null)]] : []),
    ];
    const head = element('tr');
    for (const [title] of columns) head.append(element('th', '', title));
    table.append(head);
    let shown = 0;
    const more = element('button', '', '');
    more.type = 'button';
    const page = () => {
      for (const terminal of terminals.slice(shown, shown + 200)) {
        const row = element('tr');
        for (const [, read] of columns) { const value = read(terminal); row.append(element('td', '', typeof value === 'number' ? String(Number(value.toPrecision(5))) : value ?? '—')); }
        table.append(row);
      }
      shown = Math.min(terminals.length, shown + 200);
      more.textContent = `Show more (${shown} of ${terminals.length})`;
      if (shown >= terminals.length) moreRow.remove(); else table.append(moreRow);
    };
    const moreRow = element('tr');
    const moreCell = element('td');
    moreCell.colSpan = columns.length;
    moreCell.append(more);
    moreRow.append(moreCell);
    more.addEventListener('click', page);
    page();
  };
  render(current);
  load.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      render(await onLoad(JSON.parse(await file.text())));
      message.textContent = `Loaded ${file.name}`;
    } catch (error) {
      message.textContent = `${error.code ? `${error.code}: ` : ''}${error.message}`;
    }
    input.value = '';
  });
  clear.addEventListener('click', () => { onClear(); render(null); message.textContent = 'Excitation cleared'; });
  done.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  return dialog;
}
