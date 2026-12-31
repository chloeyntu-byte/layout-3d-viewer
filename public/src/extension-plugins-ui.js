// The plugin manager dialog (docs/PLUGINS.md): installed plugins with their switch, modes, backend state,
// settings page and last error, a check of the installation, and how to install one. Imported on first use.
import { badge, empty } from './kit/controls.js';
import { button, el } from './kit/dom.js';

const BACKEND_TEXT = {
  ready: ['Running', 'ok'], starting: ['Starting', 'warn'], stopped: ['Starts on first use', 'neutral'], error: ['Failed', 'error'],
};

// Where a plugin was found, in the words of the manager.
const SOURCE_TEXT = {
  default: 'Plugin folder', added: 'Added folder', cache: 'Old location in the cache', config: 'Configuration', '--plugins': 'Command line', VL3D_PLUGINS: 'VL3D_PLUGINS',
  'command-line': 'Command line', 'environment:VL3D_EXTENSIONS': 'VL3D_EXTENSIONS',
};

function switchButton(label, checked, onToggle) {
  const node = el('button', 'vl3d-switch');
  node.type = 'button';
  node.setAttribute('role', 'switch');
  node.setAttribute('aria-checked', String(checked));
  node.setAttribute('aria-label', label);
  node.addEventListener('click', () => onToggle(node.getAttribute('aria-checked') !== 'true', node));
  return node;
}

export function openPluginDialog({ kit, list, details, manage, doctor, available, onChange, settingsPage, select = '', settings = false, help = false, guideUrl = '' }) {
  const dialog = el('dialog', 'vl3d-kit vl3d-plugins');
  dialog.id = 'vl3dPluginsDialog';
  dialog.setAttribute('aria-labelledby', 'vl3dPluginsTitle');
  const head = el('div', 'vl3d-plugins-head');
  const back = button('Back to plugins', { icon: 'back', iconOnly: true, quiet: true, onClick: () => showList() });
  const title = el('h2', '', 'Plugins');
  title.id = 'vl3dPluginsTitle';
  head.append(back, title, button('Close', { icon: 'close', iconOnly: true, quiet: true, onClick: () => dialog.close() }));
  const body = el('div', 'vl3d-plugins-body');
  const foot = el('div', 'vl3d-plugins-foot');
  const status = el('p', 'vl3d-plugins-status');
  status.setAttribute('role', 'status');
  const check = button('Check installation', { onClick: () => showChecks() });
  const rescan = button('Rescan', { icon: 'refresh', title: 'Look for new, changed and removed plugins', onClick: () => act({ action: 'rescan' }, 'Looking for plugins…', () => `${list().filter((entry) => !entry.builtin).length} found`) });
  foot.append(status, check, rescan);
  dialog.append(head, body, foot);

  let view = 'list';
  let leaveSettings = null;
  let poll = 0;
  const say = (text, error = false) => { status.textContent = text; status.classList.toggle('is-error', error); };
  const reason = (error) => `${error.code ? `${error.code}: ` : ''}${error.message}`;

  async function act(change, pending, done) {
    say(pending);
    dialog.setAttribute('aria-busy', 'true');
    try {
      await manage(change);
      say(done());
    } catch (error) {
      say(reason(error), true);
      if (change.action === 'restart') await manage().catch(() => {}); // shows the new failure
    } finally {
      dialog.removeAttribute('aria-busy');
      if (view === 'list') renderList();
    }
  }

  function backendLine(plugin) {
    const { backend } = plugin;
    const line = el('div', 'vl3d-plugin-backend');
    if (!backend) { line.append(el('p', '', 'Runs in the browser')); return line; }
    const [text, kind] = !plugin.enabled ? ['Off', 'neutral'] : plugin.incompatible ? ['Not started', 'neutral'] : backend.external && backend.state === 'stopped' ? ['Not contacted yet', 'neutral'] : BACKEND_TEXT[backend.state] || [backend.state, 'neutral'];
    const sharing = backend.service ? list().filter((entry) => entry.enabled && entry.backend?.service === backend.service && entry.id !== plugin.id).map((entry) => entry.name) : [];
    line.append(badge(text, { kind }), el('p', '', backend.service ? `Service ${backend.service}${sharing.length ? `, shared with ${sharing.join(' and ')}` : ''}` : backend.external ? 'External backend' : 'Own backend'));
    if (plugin.enabled && !plugin.incompatible && backend.state !== 'starting') {
      const label = backend.external ? 'Test' : backend.state === 'ready' ? 'Restart' : 'Start now';
      const restart = button(label, { title: `${label} the backend${sharing.length ? ` (also used by ${sharing.join(' and ')})` : ''}`,
        onClick: () => { restart.disabled = true; act({ action: 'restart', id: plugin.id }, `Starting the backend of ${plugin.name}…`, () => `The backend of ${plugin.name} is running`); } });
      restart.dataset.action = 'restart';
      line.append(restart);
    }
    return line;
  }

  function pluginRow(plugin) {
    const row = el('section', `vl3d-plugin${plugin.enabled ? '' : ' is-off'}`);
    row.dataset.plugin = plugin.id;
    const heading = el('div', 'vl3d-plugin-title');
    heading.append(el('h3', '', plugin.name));
    if (plugin.version) heading.append(el('span', 'vl3d-plugin-version', plugin.version));
    if (plugin.enabled && plugin.incompatible) heading.append(badge('Incompatible', { kind: 'error' }));
    if (plugin.builtin) heading.append(badge('Built in'));
    else if (!plugin.installed) heading.append(badge('Mounted', { title: 'Mounted with --extension, VL3D_EXTENSIONS or the configuration: it is on again after a restart of the server' }));
    const side = el('div', 'vl3d-plugin-side');
    if (!plugin.builtin) {
      side.append(switchButton(`${plugin.name} enabled`, plugin.enabled, (on, node) => {
        node.setAttribute('aria-checked', String(on));
        act({ action: on ? 'enable' : 'disable', id: plugin.id }, `${on ? 'Enabling' : 'Disabling'} ${plugin.name}…`, () => `${plugin.name} is ${on ? 'enabled' : 'disabled'}`).then(() => body.querySelector(`[data-plugin="${CSS.escape(plugin.id)}"] .vl3d-switch`)?.focus());
      }));
    }
    if (plugin.hasSettings && plugin.enabled && !plugin.incompatible) side.append(button('Settings', { icon: 'settings', onClick: () => showSettings(plugin) }));
    const modes = plugin.modes.map((mode) => mode.title);
    row.append(heading, side);
    if (plugin.description) row.append(el('p', '', plugin.description));
    const facts = el('div', 'vl3d-plugin-backend');
    if (modes.length) facts.append(el('p', '', `${modes.length === 1 ? 'Mode' : 'Modes'}: ${modes.join(', ')}`));
    if (modes.length) row.append(facts);
    if (!plugin.builtin) row.append(backendLine(plugin));
    if (plugin.directory) {
      const place = el('p', 'vl3d-plugin-place', `${SOURCE_TEXT[plugin.source] || plugin.source || 'Folder'}: ${plugin.directory}`);
      place.title = plugin.directory;
      row.append(place);
    }
    const problem = plugin.enabled ? plugin.incompatible || plugin.error || (plugin.backend?.state === 'error' ? plugin.backend.detail : '') : '';
    for (const note of plugin.notes || []) row.append(el('p', 'vl3d-plugin-note', note));
    if (problem) {
      const box = el('div', 'vl3d-plugin-error', problem);
      if (plugin.backend?.output) { const output = el('pre', '', plugin.backend.output); output.tabIndex = 0; box.append(output); }
      row.append(box);
    }
    return row;
  }

  const copyButton = (command) => button('Copy', { title: `Copy: ${command}`, onClick: async () => {
    try { await navigator.clipboard.writeText(command); say('Copied'); } catch { say('This page may not use the clipboard; select the text instead', true); }
  } });

  function installHelp(open) {
    const section = el('details');
    section.open = open;
    section.append(el('summary', '', 'Install a plugin'));
    const steps = el('ol', 'vl3d-plugins-help');
    const { directories } = details();
    const target = directories.find((entry) => entry.default) || directories[0];
    const step = (...parts) => { const item = el('li'); item.append(...parts); steps.append(item); };
    step('Copy or link the plugin’s folder (the one with ', el('code', '', 'vl3d-extension.json'), ') into ', el('code', '', target?.path || '~/.local/share/vl3d/plugins'), ', then press Rescan.');
    step('Or keep it where it is and register its folder in a terminal: ', el('code', '', 'vl3d plugins add DIR'), ', then reload this page.');
    step('Or use a folder of plugins just once: ', el('code', '', 'vl3d web --plugins DIR'), '.');
    section.append(steps);
    const others = directories.filter((entry) => entry !== target);
    if (others.length) { const line = el('p', 'vl3d-plugins-help'); line.append('Also searched: '); others.forEach((entry, index) => line.append(index ? ', ' : '', el('code', '', entry.path), entry.exists ? '' : ' (missing)')); section.append(line); }
    if (guideUrl) { const line = el('p', 'vl3d-plugins-help'); const link = el('a', '', 'Plugin guide'); link.href = guideUrl; link.target = '_blank'; link.rel = 'noopener'; line.append(link, ' (docs/PLUGINS.md)'); section.append(line); }
    section.append(el('p', 'vl3d-plugins-help', 'A plugin runs its own code in this page and, when it has a backend, programs on this computer. Install only what you trust.'));
    return section;
  }

  function renderList() {
    const focused = document.activeElement?.closest?.('[data-plugin]')?.dataset.plugin;
    const plugins = list();
    const { rejected, shadowed } = details();
    const helpOpen = body.querySelector('details')?.open;
    const scroll = body.scrollTop;
    body.replaceChildren();
    if (!plugins.some((entry) => !entry.builtin) && !rejected.length) {
      empty(body, { icon: 'plug', title: available() ? 'No plugins installed' : 'Plugins need the local server',
        text: available() ? 'Plugins add analysis modes to the viewer: parasitics, currents, fields, or your own.' : 'This page is a static copy of the viewer. Start it with “vl3d web” to use plugins.' });
    }
    for (const plugin of plugins) body.append(pluginRow(plugin));
    for (const entry of rejected) body.append(el('div', 'vl3d-plugin-error', `${entry.path || entry.source}: ${entry.message}`));
    for (const entry of shadowed) body.append(el('p', 'vl3d-plugins-help', `Not used: ${entry.path} (another plugin with the id ${entry.id} comes first)`));
    if (available()) body.append(installHelp(helpOpen ?? (help || !plugins.some((entry) => !entry.builtin))));
    for (const node of [check, rescan]) node.disabled = !available();
    body.scrollTop = scroll;
    if (focused) body.querySelector(`[data-plugin="${CSS.escape(focused)}"] button`)?.focus();
    clearTimeout(poll);
    if (plugins.some((entry) => entry.backend?.state === 'starting')) poll = setTimeout(() => { if (view === 'list') manage().then(renderList, () => {}); }, 1000);
  }

  function enter(name, heading) {
    leaveSettings?.();
    leaveSettings = null;
    clearTimeout(poll);
    view = name;
    title.textContent = heading;
    back.hidden = name === 'list';
    foot.hidden = name === 'settings';
    check.hidden = name === 'checks';
    body.replaceChildren();
    body.scrollTop = 0;
  }
  function showList() { enter('list', 'Plugins'); renderList(); }

  async function showSettings(plugin) {
    enter('settings', `${plugin.name} settings`);
    back.focus();
    try {
      const page = await settingsPage(plugin.id);
      if (view !== 'settings') return;
      if (!page) { empty(body, { title: 'No settings page', text: `${plugin.name} did not provide one.` }); return; }
      const holder = el('div', 'vl3d-plugin-settings');
      body.append(holder);
      const cleanup = page.render(holder, { kit });
      leaveSettings = typeof cleanup === 'function' ? cleanup : null;
    } catch (error) {
      body.append(el('div', 'vl3d-plugin-error', reason(error)));
    }
  }

  async function showChecks() {
    enter('checks', 'Installation check');
    say('Checking…');
    try {
      const checks = await doctor();
      if (view !== 'checks') return;
      const bad = checks.filter((entry) => entry.level !== 'ok').length;
      const items = el('ul', 'vl3d-plugins-checks');
      const names = Object.fromEntries(list().map((entry) => [entry.id, entry.name]));
      for (const entry of [...checks].sort((first, second) => (first.level === 'ok') - (second.level === 'ok'))) {
        const item = el('li', '', badge({ ok: 'OK', warning: 'Warning', error: 'Problem' }[entry.level], { kind: { ok: 'ok', warning: 'warn', error: 'error' }[entry.level] }));
        const text = el('div', '', `${entry.id ? `${names[entry.id] || entry.id}: ` : ''}${entry.message}`);
        if (entry.hint) text.append(el('small', '', entry.hint));
        if (entry.command) text.append(copyButton(entry.command));
        item.append(text);
        items.append(item);
      }
      body.append(items);
      const note = el('p', 'vl3d-plugins-help');
      note.append('This does not start anything. ', el('code', '', 'vl3d plugins doctor'), ' in a terminal also starts every backend once.');
      body.append(note);
      say(bad ? `${bad} to look at` : 'No problems found');
    } catch (error) { say(reason(error), true); }
  }

  const unsubscribe = onChange(() => { if (view === 'list' && !dialog.hasAttribute('aria-busy')) renderList(); });
  dialog.addEventListener('close', () => { leaveSettings?.(); leaveSettings = null; clearTimeout(poll); unsubscribe(); dialog.remove(); });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); }); // the backdrop
  // Escape inside a control that uses it (a search box, a number) stays there.
  document.body.append(dialog);
  const wanted = select ? list().find((entry) => entry.id === select) : null;
  if (settings && wanted) { dialog.showModal(); showSettings(wanted); } else { showList(); dialog.showModal(); }
  manage().then(() => { if (view === 'list') renderList(); }, (error) => { if (available()) say(reason(error), true); });
  return dialog;
}
